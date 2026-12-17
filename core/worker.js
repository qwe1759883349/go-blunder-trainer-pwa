// 后台批量分析队列：逐局调用本地 KataGo 或智子云，分析完成后自动生成题目

import { parseSgf } from './sgf.js';
import { generatePuzzlesForGame } from './puzzles.js';

const baseName = (p) => String(p || '').split(/[\\/]/).pop();

export class AnalysisWorker {
  constructor(db, katago, getConfig, { zhizi = null, usage = null } = {}) {
    this.db = db;
    this.katago = katago;
    this.getConfig = getConfig;
    this.zhizi = zhizi;
    this.usage = usage;
    this.running = false;
    this.kickRequested = false;
    this.paused = false;
    this.current = null;
    this.lastError = null;
    this.consecutiveErrors = 0;
    this.interruptGameId = null;
    this.interruptReason = null;
  }

  getStatus() {
    const one = (sql) => this.db.prepare(sql).get()?.c ?? 0;
    return {
      running: this.running,
      paused: this.paused,
      current: this.current,
      pending: one("SELECT COUNT(*) c FROM games WHERE status='pending'"),
      analyzing: one("SELECT COUNT(*) c FROM games WHERE status='analyzing'"),
      lastError: this.lastError
    };
  }

  isBusyWith(mode) {
    return !!(this.running && this.current && this.current.mode === mode);
  }

  /**
   * 中断当前正在分析的棋局，并把它退回“待分析”。
   * 用于切换引擎：worker 循环随后会按新配置重新取这局。
   */
  interrupt(reason = 'interrupted') {
    if (!this.running || !this.current) return false;
    const mode = this.current.mode || 'local';
    this.interruptGameId = this.current.gameId;
    this.interruptReason = reason;
    try {
      if (mode === 'zhizi') {
        const msg =
          reason === 'mode-switch'
            ? '切换引擎，分析已中断'
            : reason === 'paused'
              ? '已暂停分析'
              : reason;
        this.zhizi?.abort(msg);
      } else {
        this.katago.reset();
      }
    } catch {
      /* ignore */
    }
    return true;
  }

  /**
   * 暂停队列：标记暂停，并中断当前局（当前局退回 pending），
   * 暂停后自动触发的 kick() 不会启动队列。
   */
  pause() {
    this.paused = true;
    this.kickRequested = false;
    return this.interrupt('paused');
  }

  /** 继续队列：清除暂停状态并启动 worker。 */
  resume() {
    this.paused = false;
    this.kick();
  }

  kick() {
    if (this.paused) return;
    if (this.running) {
      this.kickRequested = true;
      return;
    }
    this.running = true;
    this.kickRequested = false;
    this.consecutiveErrors = 0;
    this.lastError = null;
    this.run()
      .catch((e) => {
        this.lastError = e?.message || String(e);
      })
      .finally(() => {
        this.running = false;
        this.current = null;
        // 队列为空（或已失败暂停）时断开智子云会话
        try {
          this.zhizi?.closeSession();
        } catch {
          /* ignore */
        }
        if (this.kickRequested) {
          this.kickRequested = false;
          this.kick();
        }
      });
  }

  async run() {
    for (;;) {
      // 暂停后不再取下一局；当前局已在 interrupt('paused') 中退回 pending
      if (this.paused) break;
      const cfg = this.getConfig();
      const mode = cfg.engine?.mode === 'zhizi' ? 'zhizi' : 'local';
      const game = this.db.prepare("SELECT * FROM games WHERE status='pending' ORDER BY id ASC LIMIT 1").get();
      if (!game) break;

      if (mode !== 'zhizi') {
        // 切回本地后，不要把旧云端会话留在后台计费
        try {
          this.zhizi?.closeSession();
        } catch {
          /* ignore */
        }
      } else {
        const cap = Number(cfg.zhizi?.dailyCapYuan);
        const today = this.usage?.today() || { cost: 0 };
        if (Number.isFinite(cap) && today.cost >= cap) {
          this.lastError = `今日智子云费用已达上限（约 ${today.cost.toFixed(2)} / ${cap.toFixed(2)} 元），已停止；剩余棋局保持待分析`;
          break;
        }
      }

      const isZhizi = mode === 'zhizi';
      const visits = isZhizi
        ? Number(cfg.zhizi?.visits) || 1000
        : Number(cfg.katago?.visits) || 500;
      const weight = isZhizi
        ? String(cfg.zhizi?.weight || '11b768t')
        : baseName(cfg.katago?.model);
      const engine = isZhizi ? this.zhizi : this.katago;

      this.current = {
        gameId: game.id,
        label: `${game.black || '黑'} vs ${game.white || '白'}`,
        progress: 0,
        total: 0,
        mode
      };
      this.interruptGameId = null;
      this.interruptReason = null;
      this.db.prepare("UPDATE games SET status='analyzing', updated_at=? WHERE id=?").run(Date.now(), game.id);

      try {
        if (!engine) throw new Error(isZhizi ? '智子云引擎未初始化' : '本地引擎未初始化');
        const parsed = parseSgf(game.sgf);
        this.current.total = parsed.moves.length + 1;
        let analysis;
        if (!parsed.moves.length) {
          analysis = [{ t: 0, wr: 0.5, sl: 0, cp: parsed.initialPlayer, mi: [] }];
        } else {
          analysis = await engine.analyze({
            moves: parsed.moves,
            setup: parsed.initialStones,
            size: parsed.size,
            komi: parsed.komi,
            rules: parsed.rules,
            initialPlayer: parsed.initialPlayer,
            visits,
            onProgress: (got, exp) => {
              if (this.current) {
                this.current.progress = got;
                this.current.total = exp;
              }
            }
          });
        }

        const now = Date.now();
        this.db
          .prepare(
            `UPDATE games SET status='analyzed', analysis=?, analysis_visits=?, analysis_engine=?,
               analysis_weight=?, analyzed_at=?, analysis_error=NULL, updated_at=? WHERE id=?`
          )
          .run(JSON.stringify(analysis), visits, mode, weight || null, now, now, game.id);

        const res = generatePuzzlesForGame(this.db, game.id, cfg);
        if (this.current) {
          this.current.progress = this.current.total;
          this.current.puzzles = res.created + (res.merged || 0);
        }
        this.consecutiveErrors = 0;
        this.lastError = null;
      } catch (e) {
        // 因切换引擎被主动中断：放回待分析，由新引擎重跑
        if (this.interruptGameId === game.id) {
          this.db
            .prepare("UPDATE games SET status='pending', analysis_error=NULL, updated_at=? WHERE id=?")
            .run(Date.now(), game.id);
          this.interruptGameId = null;
          this.interruptReason = null;
          continue;
        }
        // 智子云到当日上限：当前局也放回待分析，队列暂停
        if (e?.code === 'CAP_REACHED') {
          this.db
            .prepare("UPDATE games SET status='pending', analysis_error=NULL, updated_at=? WHERE id=?")
            .run(Date.now(), game.id);
          this.lastError = e.message || '智子云每日费用已达上限';
          break;
        }
        const msg = e?.message || String(e);
        this.db
          .prepare("UPDATE games SET status='error', analysis_error=?, updated_at=? WHERE id=?")
          .run(msg, Date.now(), game.id);
        this.lastError = msg;
        this.consecutiveErrors++;
        if (isZhizi) break; // 智子云：一次失败即暂停并提示，不自动回退本地
        if (this.consecutiveErrors >= 3) {
          this.lastError = `连续 3 局分析失败，已暂停：${msg}`;
          break;
        }
      }
    }
  }
}
