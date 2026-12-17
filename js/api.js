// 浏览器版本地 API：实现与原 server.js 相同的 /api/* 接口（只走智子云云端分析）。

import { BrowserDb } from './db.js';
import { loadConfig, saveConfig } from './config.js';
import { parseSgf, parseSgfCollection, gameToSgf } from '../core/sgf.js';
import { parseLzCollection } from '../core/lz.js';
import { resolveUser, listGames, fetchSgf, sleep } from './fox.js';
import { generatePuzzlesForGame, regeneratePuzzlesForGame, detachGameSources } from '../core/puzzles.js';
import { getTodayPlan, answerPuzzle, listPuzzles, getStats, getPuzzleDetail } from '../core/srs.js';
import { AnalysisWorker } from '../core/worker.js';
import { ZhiziAuth, ZhiziEngine } from './zhizi.js';
import { CloudUsage } from '../core/zhizi-usage.js';

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const httpError = (status, message) => new ApiError(status, message);

function bytesToBase64(bytes) {
  let s = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    s += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(s);
}

function base64ToBytes(b64) {
  const s = atob(String(b64 || ''));
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

export async function createRuntime() {
  const db = await BrowserDb.open();
  let config = loadConfig();
  const usage = new CloudUsage(db);
  const zhiziAuth = new ZhiziAuth({
    getBaseUrl: () => config.zhizi?.baseUrl || 'https://www.zhizigo.com'
  });
  const zhizi = new ZhiziEngine({ getConfig: () => config, auth: zhiziAuth, usage });
  const fakeKatago = {
    reset() {},
    analyze() {
      throw new Error('浏览器版只支持智子云，不能使用本地 KataGo');
    }
  };
  const worker = new AnalysisWorker(db, fakeKatago, () => config, { zhizi, usage });

  // 上次异常关闭时处于 analyzing 的棋局恢复为待分析（不自动启动，避免误触发云端计费）
  const stuck = db.prepare("SELECT COUNT(*) c FROM games WHERE status='analyzing'").get().c;
  if (stuck) {
    db.prepare("UPDATE games SET status='pending' WHERE status='analyzing'").run();
  }

  async function zhiziStatusPayload() {
    const zs = await zhiziAuth.status();
    const today = usage.today();
    const cap = Number(config.zhizi?.dailyCapYuan);
    return {
      ...zs,
      weight: config.zhizi?.weight || '',
      visits: config.zhizi?.visits ?? null,
      dailyCapYuan: Number.isFinite(cap) ? cap : 5,
      todaySeconds: today.seconds,
      todayCost: today.cost,
      capReached: Number.isFinite(cap) && today.cost >= cap,
      sessionActive: zhizi.sessionActive
    };
  }

  function foxNicknames() {
    const list = [config.fox?.nickname, ...(Array.isArray(config.fox?.aliases) ? config.fox.aliases : [])]
      .map((s) => String(s || '').trim())
      .filter(Boolean);
    return [...new Set(list)];
  }

  function detectUserColor(meta, extraNames = []) {
    const names = new Set([...foxNicknames(), ...extraNames.filter(Boolean)]);
    if (names.has(meta.PB)) return 'B';
    if (names.has(meta.PW)) return 'W';
    return null;
  }

  async function importFoxGames({ query, limit, autoAnalyze }) {
    const user = await resolveUser(query, config.fox?.proxyUrl || '');
    const max = Math.max(1, Math.min(100, parseInt(limit, 10) || 50));
    const games = await listGames(user.uid, max);
    let imported = 0;
    let skipped = 0;
    let failed = 0;
    let lastError = null;

    for (const g of games) {
      const chessid = String(g.chessid);
      if (db.prepare('SELECT id FROM games WHERE source_id=?').get(chessid)) {
        skipped++;
        continue;
      }
      try {
        const rawSgf = await fetchSgf(chessid);
        const parsed = parseSgf(rawSgf);
        let userColor = null;
        if (String(g.blackuid) === String(user.uid)) userColor = 'B';
        else if (String(g.whiteuid) === String(user.uid)) userColor = 'W';
        else userColor = detectUserColor(parsed.meta, [user.username]);

        const now = Date.now();
        db.prepare(
          `INSERT INTO games (source, source_id, black, white, black_rank, white_rank, result, date, event,
                              sgf, moves_count, size, komi, rules, user_color, user_name, status, created_at, updated_at)
           VALUES ('fox', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`
        ).run(
          chessid,
          parsed.meta.PB || g.blacknick || '',
          parsed.meta.PW || g.whitenick || '',
          parsed.meta.BR || '',
          parsed.meta.WR || '',
          parsed.meta.RE || (g.winner === 1 ? 'B+' : g.winner === 2 ? 'W+' : ''),
          parsed.meta.DT || String(g.starttime || '').slice(0, 10),
          parsed.meta.GN || g.title || '',
          gameToSgf(parsed),
          parsed.moves.length,
          parsed.size,
          parsed.komi,
          parsed.rules,
          userColor,
          userColor ? (userColor === 'B' ? parsed.meta.PB || user.username : parsed.meta.PW || user.username) : user.username,
          now,
          now
        );
        imported++;
        await sleep(120);
      } catch (e) {
        failed++;
        lastError = e.message || String(e);
      }
    }

    // 暂停状态下不自动启动（与桌面/浏览器服务端一致）
    if (imported > 0 && autoAnalyze !== false) worker.kick();
    return { user, total: games.length, imported, skipped, failed, lastError };
  }

  async function handleApi(method, pathname, url, body) {
    const searchParams = url.searchParams;

    if (pathname === '/api/config' && method === 'GET') return config;
    if (pathname === '/api/config' && method === 'PUT') {
      config = saveConfig(body || {});
      return config;
    }

    if (pathname === '/api/status' && method === 'GET') {
      return {
        ...worker.getStatus(),
        engineMode: 'zhizi',
        zhizi: await zhiziStatusPayload()
      };
    }

    if (pathname === '/api/system/info' && method === 'GET') {
      return {
        dataDir: '浏览器本地存储（IndexedDB + sql.js）',
        configPath: '浏览器本地存储（localStorage）',
        desktop: false,
        pwa: true
      };
    }

    if (pathname === '/api/backup/export' && method === 'GET') {
      return {
        format: 'go-blunder-trainer-backup',
        version: 1,
        exportedAt: Date.now(),
        config,
        db: bytesToBase64(db.exportBytes())
      };
    }

    if (pathname === '/api/backup/import' && method === 'POST') {
      if (worker.getStatus().running) throw httpError(409, '分析进行中，请先停止分析再导入备份');
      const b = body || {};
      if (!b.db) throw httpError(400, '备份文件缺少 db 数据');
      let bytes;
      try {
        bytes = base64ToBytes(b.db);
      } catch {
        throw httpError(400, '备份数据解析失败');
      }
      const header = new TextDecoder().decode(bytes.subarray(0, 16));
      if (!header.startsWith('SQLite format 3')) throw httpError(400, '不是有效的备份数据库');
      db.replaceWith(bytes);
      if (b.config && typeof b.config === 'object') config = saveConfig(b.config);
      return { ok: true };
    }

    if (pathname === '/api/engine/test' && method === 'POST') {
      return { ok: false, error: '浏览器版只支持智子云，不支持本地 KataGo 引擎' };
    }

    if (pathname === '/api/katago/scan' && method === 'POST') {
      throw httpError(400, '浏览器版不支持本地 KataGo');
    }

    if (pathname === '/api/zhizi/login' && method === 'POST') {
      const b = body || {};
      const account = b.account ?? b.phone ?? b.email;
      try {
        await zhiziAuth.login(account, b.password);
        worker.lastError = null;
        return { ok: true, zhizi: await zhiziStatusPayload() };
      } catch (e) {
        throw httpError(400, e?.message || String(e));
      }
    }

    if (pathname === '/api/zhizi/logout' && method === 'POST') {
      if (worker.isBusyWith('zhizi')) {
        throw httpError(409, '智子云分析进行中，请先等待完成或停止分析后再退出登录');
      }
      await zhiziAuth.clear();
      try {
        zhizi.closeSession();
      } catch {
        /* ignore */
      }
      return { ok: true, zhizi: await zhiziStatusPayload() };
    }

    if (pathname === '/api/zhizi/test' && method === 'POST') {
      try {
        if (worker.getStatus().running) {
          return { ok: false, error: '分析任务进行中，请稍后再测试云端连接' };
        }
        return await zhizi.testConnection();
      } catch (e) {
        return { ok: false, error: e?.message || String(e) };
      }
    }

    if (pathname === '/api/zhizi/status' && method === 'GET') {
      return zhiziStatusPayload();
    }

    if (pathname === '/api/fox/resolve' && method === 'POST') {
      const { query } = body || {};
      return resolveUser(query, config.fox?.proxyUrl || '');
    }

    if (pathname === '/api/fox/import' && method === 'POST') {
      const { query, limit, autoAnalyze } = body || {};
      return importFoxGames({ query, limit, autoAnalyze });
    }

    if (pathname === '/api/games/upload' && method === 'POST') {
      const { name, sgf } = body || {};
      if (!sgf || typeof sgf !== 'string') throw httpError(400, '缺少 SGF 内容');
      let games;
      try {
        games = parseSgfCollection(sgf);
      } catch (e) {
        throw httpError(400, `SGF 解析失败: ${e.message}`);
      }
      if (!games.length) throw httpError(400, '没有找到有效棋谱');

      const lzList = parseLzCollection(sgf);
      const ids = [];
      let analyzed = 0;
      let puzzles = 0;
      for (let gi = 0; gi < games.length; gi++) {
        const parsed = games[gi];
        const lz = lzList[gi];
        const lzUsable = !!(lz && lz.analysis && lz.coverage > 0 && lz.moveCount === parsed.moves.length);
        const userColor = detectUserColor(parsed.meta);
        const now = Date.now();
        const info = db
          .prepare(
            `INSERT INTO games (source, source_id, black, white, black_rank, white_rank, result, date, event,
                                sgf, moves_count, size, komi, rules, user_color, user_name, status, analysis,
                                analysis_visits, analysis_engine, analysis_weight, analyzed_at,
                                created_at, updated_at)
             VALUES ('upload', NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            parsed.meta.PB || '',
            parsed.meta.PW || '',
            parsed.meta.BR || '',
            parsed.meta.WR || '',
            parsed.meta.RE || '',
            parsed.meta.DT || '',
            parsed.meta.GN || name || '',
            gameToSgf(parsed),
            parsed.moves.length,
            parsed.size,
            parsed.komi,
            parsed.rules,
            userColor,
            userColor ? (userColor === 'B' ? parsed.meta.PB : parsed.meta.PW) : foxNicknames()[0] || null,
            lzUsable ? 'analyzed' : 'pending',
            lzUsable ? JSON.stringify(lz.analysis) : null,
            lzUsable ? (Number.isFinite(lz.visits) ? lz.visits : null) : null,
            lzUsable ? 'lz' : null,
            lzUsable ? lz.engine || null : null,
            lzUsable ? now : null,
            now,
            now
          );
        const id = Number(info.lastInsertRowid);
        ids.push(id);
        if (lzUsable) {
          analyzed++;
          puzzles += generatePuzzlesForGame(db, id, config).created;
        }
      }
      return { imported: ids.length, ids, analyzed, puzzles };
    }

    if (pathname === '/api/games' && method === 'GET') {
      const limit = Math.max(1, Math.min(500, parseInt(searchParams.get('limit'), 10) || 200));
      const rows = db
        .prepare(
          `SELECT g.id, g.source, g.source_id, g.black, g.white, g.black_rank, g.white_rank, g.result,
                  g.date, g.event, g.moves_count, g.size, g.komi, g.rules, g.user_color, g.user_name,
                  g.status, g.analysis_visits, g.analysis_engine, g.analysis_weight, g.analysis_error,
                  g.analyzed_at, g.created_at,
                  (g.analysis IS NOT NULL) AS has_analysis,
                  (SELECT COUNT(*) FROM puzzle_sources ps WHERE ps.game_id = g.id) AS puzzle_count
           FROM games g ORDER BY g.id DESC LIMIT ?`
        )
        .all(limit);
      return { items: rows };
    }

    let m;
    if ((m = pathname.match(/^\/api\/games\/(\d+)$/))) {
      const id = Number(m[1]);
      if (method === 'DELETE') {
        if (!db.prepare('SELECT id FROM games WHERE id=?').get(id)) throw httpError(404, '棋谱不存在');
        detachGameSources(db, id);
        const info = db.prepare('DELETE FROM games WHERE id=?').run(id);
        if (!info.changes) throw httpError(404, '棋谱不存在');
        return { ok: true };
      }
      if (method === 'PATCH') {
        const color = body?.user_color === 'B' || body?.user_color === 'W' ? body.user_color : null;
        const info = db.prepare('UPDATE games SET user_color=?, updated_at=? WHERE id=?').run(color, Date.now(), id);
        if (!info.changes) throw httpError(404, '棋谱不存在');
        const game = db.prepare('SELECT analysis FROM games WHERE id=?').get(id);
        let puzzles = null;
        if (game?.analysis) puzzles = regeneratePuzzlesForGame(db, id, config);
        return { ok: true, user_color: color, puzzles };
      }
    }

    if ((m = pathname.match(/^\/api\/games\/(\d+)\/analyze$/)) && method === 'POST') {
      const id = Number(m[1]);
      const game = db.prepare('SELECT id, status FROM games WHERE id=?').get(id);
      if (!game) throw httpError(404, '棋谱不存在');
      if (game.status !== 'analyzing') {
        db.prepare("UPDATE games SET status='pending', analysis_error=NULL, updated_at=? WHERE id=?").run(Date.now(), id);
      }
      worker.resume();
      return { ok: true };
    }

    if ((m = pathname.match(/^\/api\/games\/(\d+)\/puzzles$/)) && method === 'POST') {
      const id = Number(m[1]);
      const game = db.prepare('SELECT id, analysis FROM games WHERE id=?').get(id);
      if (!game) throw httpError(404, '棋谱不存在');
      if (!game.analysis) throw httpError(400, '该棋谱尚未分析');
      return regeneratePuzzlesForGame(db, id, config);
    }

    if (pathname === '/api/analyze' && method === 'POST') {
      const b = body || {};
      let queued = 0;
      if (b.all) {
        const info = db
          .prepare("UPDATE games SET status='pending', analysis_error=NULL, updated_at=? WHERE status IN ('pending','error')")
          .run(Date.now());
        queued = Number(info.changes);
      } else if (Array.isArray(b.ids)) {
        const stmt = db.prepare(
          "UPDATE games SET status='pending', analysis_error=NULL, updated_at=? WHERE id=? AND status != 'analyzing'"
        );
        for (const id of b.ids) {
          const info = stmt.run(Date.now(), Number(id));
          queued += Number(info.changes);
        }
      }
      worker.resume();
      return { ok: true, queued };
    }

    if (pathname === '/api/analyze/pause' && method === 'POST') {
      const stopping = worker.pause();
      return { ok: true, stopping, ...worker.getStatus() };
    }

    if (pathname === '/api/analyze/resume' && method === 'POST') {
      worker.resume();
      return { ok: true, ...worker.getStatus() };
    }

    if (pathname === '/api/puzzles' && method === 'GET') {
      const q = Object.fromEntries(searchParams.entries());
      return listPuzzles(db, config, q);
    }

    if ((m = pathname.match(/^\/api\/puzzles\/(\d+)$/)) && method === 'GET') {
      return getPuzzleDetail(db, Number(m[1]), { reveal: false });
    }

    if ((m = pathname.match(/^\/api\/puzzles\/(\d+)\/answer$/)) && method === 'POST') {
      return answerPuzzle(db, config, Number(m[1]), body || {});
    }

    if (pathname === '/api/training/today' && method === 'GET') {
      return getTodayPlan(db, config);
    }

    if (pathname === '/api/stats' && method === 'GET') {
      return getStats(db, config);
    }

    throw httpError(404, '接口不存在');
  }

  // 供调试/测试使用的最小导出
  return {
    db,
    handleApi,
    getConfig: () => config,
    worker,
    zhizi,
    zhiziAuth,
    usage,
    async flush() {
      await db.flush();
    }
  };
}
