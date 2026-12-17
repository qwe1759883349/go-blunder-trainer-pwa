// 智子云 provider：账号登录 / Socket.IO 会话 / GTP 逐手分析 / 按秒计费。
//
// 协议要点（2026-12 实测）：
// - POST /api/cluster/account/login {phone|email, password} → {token}
// - POST /api/cluster/account/fetch-socketio-token {args}（Bearer）→ {token, socketIOURL, args}
// - Socket.IO v4：path=/socket.io.v4，query.zz-socketio-token，事件 ready/stdout/stderr/disconnect，发 stdin
// - kata-analyze <color> <interval>：立即回 "="，随后持续输出以 "info " 开头的整行更新；
//   发送任意下一条 GTP 命令（或空行）会终止当前分析并输出空行。
// - 每条 info 行含多个 "info move ..." 候选块，字段 winrate/scoreMean/visits/order/pv 等。
// - 不依赖 rootInfo；根局面评估用首选候选近似。
import { loadEncryptedJson, saveEncryptedJson, clearEncryptedJson, CREDS_KEY } from './secure-store.js';

const DEFAULT_BASE_URL = 'https://www.zhizigo.com';
const ANALYZE_INTERVAL = 20; // kata-analyze 的 interval（实测 50 约 0.5 秒）
const TOP_CANDIDATES = 15;
const TURN_TIMEOUT_MS = 180000;
const READY_TIMEOUT_MS = 60000;

const round = (v, d = 4) => (typeof v === 'number' && Number.isFinite(v) ? Number(v.toFixed(d)) : null);

function chunkToString(chunk) {
  if (typeof chunk === 'string') return chunk;
  if (chunk instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(chunk));
  if (ArrayBuffer.isView(chunk)) return new TextDecoder().decode(chunk);
  return String(chunk);
}

export class ZhiziError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ZhiziError';
    this.code = code;
  }
}

function sanitize(text) {
  return String(text ?? '')
    .replace(/[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/g, '***')
    .replace(/\d{5,}/g, '***')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

export function maskAccount(account) {
  const s = String(account || '');
  if (!s) return '';
  if (s.includes('@')) {
    const [user, domain] = s.split('@');
    const shown = user.length <= 2 ? (user[0] || '') + '*' : user.slice(0, 2) + '***';
    return `${shown}@${domain || ''}`;
  }
  if (s.length <= 4) return (s[0] || '') + '***';
  return s.slice(0, 3) + '****' + s.slice(-2);
}

function ruleNameForGtp(rules) {
  const r = String(rules || '').toLowerCase();
  const allowed = ['chinese', 'japanese', 'korean', 'aga', 'new-zealand', 'tromp-taylor'];
  return allowed.includes(r) ? r : 'chinese';
}

function sideToMoveAt(t, moves, initialPlayer) {
  if (t <= 0) return initialPlayer === 'W' ? 'W' : 'B';
  if (t < moves.length) {
    const c = moves[t]?.color;
    return c === 'W' ? 'W' : 'B';
  }
  const prev = moves[t - 1];
  return prev && prev.color === 'B' ? 'W' : 'B';
}

/**
 * 解析一行 GTP kata-analyze 输出（以 "info " 开头，可含多个 "info move ..." 候选块）。
 * 返回 { candidates, maxVisits, winrateScale } 或 null。
 */
export function parseInfoLine(line) {
  const text = String(line || '').replace(/\r/g, '').trim();
  if (!text.startsWith('info ')) return null;
  const body = text.slice(5);
  const blocks = body.split(/\s+info\s+/);
  const raw = [];
  for (const block of blocks) {
    const toks = block.trim().split(/\s+/).filter(Boolean);
    if (toks[0] !== 'move' || !toks[1]) continue;
    const c = { m: toks[1].toUpperCase(), pv: [], rawWinrate: NaN, sl: NaN, v: 0, o: NaN };
    let k = 2;
    while (k < toks.length) {
      const key = toks[k];
      if (key === 'pv') {
        c.pv = toks.slice(k + 1).map((x) => x.toUpperCase());
        break;
      }
      const val = toks[k + 1];
      if (val === undefined) break;
      if (key === 'visits') c.v = Number.parseInt(val, 10);
      else if (key === 'order') c.o = Number.parseInt(val, 10);
      else if (key === 'winrate') c.rawWinrate = Number(val);
      else if (key === 'scoreMean' || key === 'scoreLead') c.sl = Number(val);
      k += 2;
    }
    if (!Number.isFinite(c.rawWinrate)) continue;
    raw.push(c);
  }
  if (!raw.length) return null;

  const maxRaw = Math.max(...raw.map((c) => c.rawWinrate));
  const winrateScale = maxRaw > 1.5 ? (maxRaw <= 100 ? 100 : 10000) : 1;
  const hasOrder = raw.every((c) => Number.isFinite(c.o));
  if (hasOrder) raw.sort((a, b) => a.o - b.o);

  const candidates = raw.map((c, i) => ({
    m: c.m === 'PASS' ? 'pass' : c.m,
    wr: round(c.rawWinrate / winrateScale, 4) ?? 0,
    sl: Number.isFinite(c.sl) ? round(c.sl, 3) : 0,
    v: Number.isFinite(c.v) ? c.v : 0,
    o: Number.isFinite(c.o) ? c.o : i,
    pv: (c.pv || []).slice(0, 15)
  }));
  return {
    candidates,
    maxVisits: Math.max(...candidates.map((c) => c.v)),
    winrateScale
  };
}

/* ------------------------------------------------------------------ */
/* 账号与凭据                                                          */
/* ------------------------------------------------------------------ */

export class ZhiziAuth {
  constructor({ getBaseUrl }) {
    this.getBaseUrl = typeof getBaseUrl === 'function' ? getBaseUrl : () => DEFAULT_BASE_URL;
    this.loaded = false;
    this.creds = null;
  }

  async _load() {
    if (this.loaded) return this.creds;
    this.loaded = true;
    try {
      const obj = await loadEncryptedJson(CREDS_KEY);
      if (obj) {
        this.creds = {
          account: String(obj.account || ''),
          password: String(obj.password || ''),
          token: String(obj.token || '')
        };
      }
    } catch (e) {
      console.error('读取智子云凭据失败：' + sanitize(e.message));
      this.creds = null;
    }
    return this.creds;
  }

  async save(creds) {
    this.creds = {
      account: String(creds.account || ''),
      password: String(creds.password || ''),
      token: String(creds.token || '')
    };
    this.loaded = true;
    await saveEncryptedJson(CREDS_KEY, {
      account: this.creds.account,
      password: this.creds.password,
      token: this.creds.token,
      savedAt: Date.now()
    });
  }

  async clear() {
    this.loaded = true;
    this.creds = null;
    try {
      clearEncryptedJson(CREDS_KEY);
    } catch {
      /* ignore */
    }
  }

  async status() {
    const c = await this._load();
    return {
      hasCredentials: !!(c && c.account && c.password),
      hasToken: !!(c && c.token),
      account: maskAccount(c?.account || '')
    };
  }

  async _request(urlPath, { method = 'GET', body, token, timeoutMs = 30000 } = {}) {
    const base = String(this.getBaseUrl() || DEFAULT_BASE_URL).replace(/\/+$/, '');
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const headers = { Accept: 'application/json' };
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      if (token) headers.Authorization = 'Bearer ' + token;
      const res = await fetch(base + urlPath, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: ctrl.signal
      });
      const text = await res.text();
      let data = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = { raw: text.slice(0, 300) };
      }
      if (!res.ok) {
        const e = new Error(data?.key || data?.message || data?.error || `HTTP ${res.status}`);
        e.status = res.status;
        throw e;
      }
      return data;
    } finally {
      clearTimeout(timer);
    }
  }

  async login(account, password) {
    const acc = String(account || '').trim();
    const pass = String(password || '');
    if (!acc || !pass) throw new Error('请输入智子云账号和密码');
    const body = acc.includes('@') ? { email: acc, password: pass } : { phone: acc, password: pass };
    const data = await this._request('/api/cluster/account/login', { method: 'POST', body });
    if (!data || !data.token) throw new Error('智子云登录未返回 token');
    await this.save({ account: acc, password: pass, token: String(data.token) });
    return { ok: true, account: maskAccount(acc) };
  }

  async relogin() {
    const c = await this._load();
    if (!c || !c.account || !c.password) throw new Error('请先在设置页登录智子云账号');
    return this.login(c.account, c.password);
  }

  async _ensureToken() {
    const c = await this._load();
    if (c && c.token) return c.token;
    if (!c || !c.account || !c.password) throw new Error('请先在设置页登录智子云账号');
    await this.login(c.account, c.password);
    const c2 = await this._load();
    if (!c2?.token) throw new Error('智子云登录未返回 token');
    return c2.token;
  }

  async fetchSocketToken({ weight, gpuType = '3x', kataName = 'katago-TENSORRT' } = {}) {
    const args = `--platform all --engine-type go --gpu-type ${gpuType} --kata-name ${kataName} --kata-weight ${weight}`;
    let token = await this._ensureToken();
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const data = await this._request('/api/cluster/account/fetch-socketio-token', {
          method: 'POST',
          body: { args },
          token
        });
        if (!data || !data.token || !data.socketIOURL) throw new Error('智子云未返回 Socket 令牌或地址');
        return { ...data, args };
      } catch (e) {
        if (attempt === 0 && (e.status === 401 || e.status === 403)) {
          await this.relogin();
          token = await this._ensureToken();
          continue;
        }
        throw e;
      }
    }
    throw new Error('获取智子云 Socket 令牌失败');
  }
}

/* ------------------------------------------------------------------ */
/* GTP 会话与分析                                                      */
/* ------------------------------------------------------------------ */

export class ZhiziEngine {
  constructor({ getConfig, auth, usage, socketFactory = null }) {
    this.getConfig = getConfig;
    this.auth = auth;
    this.usage = usage;
    // 测试可注入假的 Socket 工厂；生产环境走 socket.io-client
    this.socketFactory = socketFactory;
    this.session = null;
    this.creating = null;
    this.epoch = 0;
  }

  get sessionActive() {
    return !!(this.session && !this.session.closed);
  }

  _cloudConfig() {
    const z = this.getConfig().zhizi || {};
    const cap = Number(z.dailyCapYuan);
    return {
      baseUrl: String(z.baseUrl || DEFAULT_BASE_URL),
      gpuType: String(z.gpuType || '3x'),
      kataName: String(z.kataName || 'katago-TENSORRT'),
      weight: String(z.weight || '11b768t').trim() || '11b768t',
      visits: Math.max(1, Math.round(Number(z.visits) || 1000)),
      dailyCapYuan: Number.isFinite(cap) ? Math.max(0, cap) : 5
    };
  }

  _capStatus(now = Date.now()) {
    const { dailyCapYuan } = this._cloudConfig();
    const today = this.usage.today(now);
    return { cap: dailyCapYuan, today, reached: today.cost >= dailyCapYuan };
  }

  async _loadSocketLib() {
    try {
      return await import('../vendor/socket.io.esm.min.js');
    } catch {
      throw new ZhiziError('DEP_MISSING', '缺少 Socket.IO 浏览器依赖');
    }
  }

  async _ensureSession(weight, epoch) {
    if (epoch !== this.epoch) throw new ZhiziError('ABORTED', '分析已中断');
    if (this.creating) {
      const s = await this.creating;
      if (epoch !== this.epoch) throw new ZhiziError('ABORTED', '分析已中断');
      return s;
    }
    const existing = this.session;
    if (existing && !existing.closed && existing.ready && existing.weight === weight) return existing;
    if (existing) this._endSession(existing, new ZhiziError('ABORTED', '智子云会话已重建'), { sendStop: true });
    if (epoch !== this.epoch) throw new ZhiziError('ABORTED', '分析已中断');
    this.creating = this._createSession(weight, epoch).finally(() => {
      this.creating = null;
    });
    return this.creating;
  }

  async _createSession(weight, epoch) {
    const cloud = this._cloudConfig();
    const cap = this._capStatus();
    if (cap.reached) {
      throw new ZhiziError(
        'CAP_REACHED',
        `今日智子云费用已达上限（约 ${cap.today.cost.toFixed(2)} / ${cap.cap.toFixed(2)} 元），已停止`
      );
    }
    const tokenInfo = await this.auth.fetchSocketToken({
      weight,
      gpuType: cloud.gpuType,
      kataName: cloud.kataName
    });
    if (epoch !== this.epoch) throw new ZhiziError('ABORTED', '分析已中断');

    const session = {
      weight,
      args: tokenInfo.args,
      socket: null,
      ready: false,
      closed: false,
      closing: false,
      buffer: '',
      waiters: [],
      activeTurn: null,
      usageTimer: null,
      connectedAt: 0,
      lastUsageAt: 0,
      abortController: new AbortController(),
      readyPromise: null,
      resolveReady: null,
      rejectReady: null,
      lastStderr: ''
    };
    session.readyPromise = new Promise((resolve, reject) => {
      session.resolveReady = resolve;
      session.rejectReady = reject;
    });

    let socket;
    if (this.socketFactory) {
      socket = this.socketFactory({
        url: tokenInfo.socketIOURL,
        token: tokenInfo.token,
        args: tokenInfo.args
      });
    } else {
      const { io } = await this._loadSocketLib();
      socket = io(tokenInfo.socketIOURL, {
        path: '/socket.io.v4',
        query: { 'zz-socketio-token': tokenInfo.token },
        transports: ['websocket'],
        reconnection: false,
        timeout: 20000,
        forceNew: true
      });
    }
    if (epoch !== this.epoch) {
      try {
        socket.disconnect();
      } catch {
        /* ignore */
      }
      throw new ZhiziError('ABORTED', '分析已中断');
    }
    session.socket = socket;
    this.session = session;

    socket.on('connect', () => this._startUsage(session));
    socket.on('ready', () => {
      if (session.closed) return;
      session.ready = true;
      session.resolveReady?.();
    });
    socket.on('connect_error', (e) => {
      this._endSession(session, new ZhiziError('CONNECT', '智子云连接失败: ' + sanitize(e?.message || '连接错误')), {
        sendStop: true
      });
    });
    socket.on('disconnect', (reason) => {
      if (session.closing) return;
      this._endSession(
        session,
        new ZhiziError('DISCONNECT', '智子云会话断开' + (reason ? `: ${sanitize(reason)}` : '')),
        { sendStop: true }
      );
    });
    socket.on('stdout', (chunk) => this._onStdout(session, chunk));
    socket.on('stderr', (chunk) => {
      const s = chunkToString(chunk);
      session.lastStderr = sanitize(s);
      if (globalThis.__GBT_ZHIZI_DEBUG__) console.error('[zhizi stderr]', session.lastStderr);
    });

    let readyTimer = null;
    try {
      await Promise.race([
        session.readyPromise,
        new Promise((_, reject) => {
          readyTimer = setTimeout(
            () => reject(new ZhiziError('TIMEOUT', '等待智子云引擎 ready 超时')),
            READY_TIMEOUT_MS
          );
        })
      ]);
      if (epoch !== this.epoch || session.closed) throw new ZhiziError('ABORTED', '分析已中断');
      return session;
    } catch (e) {
      this._endSession(
        session,
        e instanceof ZhiziError ? e : new ZhiziError('CONNECT', e?.message || String(e)),
        { sendStop: true }
      );
      throw e;
    } finally {
      if (readyTimer) clearTimeout(readyTimer);
    }
  }

  /* -------- 计费（从 Socket connect 到 disconnect 的秒数） -------- */

  _startUsage(session) {
    if (session.usageTimer || session.closed) return;
    const now = Date.now();
    session.connectedAt = now;
    session.lastUsageAt = now;
    const tick = () => {
      if (session.closed) return;
      const t = Date.now();
      const delta = Math.max(0, (t - session.lastUsageAt) / 1000);
      session.lastUsageAt = t;
      if (delta > 0) this.usage.addSeconds(delta, t);
      const { cap, today } = this._capStatus(t);
      if (today.cost >= cap) {
        this._endSession(
          session,
          new ZhiziError(
            'CAP_REACHED',
            `今日智子云费用已达上限（约 ${today.cost.toFixed(2)} / ${cap.toFixed(2)} 元），已停止`
          ),
          { sendStop: true }
        );
      }
    };
    session.usageTimer = setInterval(tick, 500);
    tick();
  }

  _stopUsage(session) {
    if (session.usageTimer) {
      clearInterval(session.usageTimer);
      session.usageTimer = null;
    }
    if (session.lastUsageAt) {
      const now = Date.now();
      const delta = Math.max(0, (now - session.lastUsageAt) / 1000);
      session.lastUsageAt = 0;
      if (delta > 0) this.usage.addSeconds(delta, now);
    }
  }

  _endSession(session, err, { sendStop = false } = {}) {
    if (!session || session.closed) return;
    const error = err || new ZhiziError('ABORTED', '智子云会话已关闭');
    session.closed = true;
    session.closing = true;
    this._stopUsage(session);
    const waiters = session.waiters.splice(0);
    for (const w of waiters) {
      clearTimeout(w.timer);
      w.reject(error);
    }
    try {
      session.abortController.abort(error);
    } catch {
      /* ignore */
    }
    try {
      session.rejectReady?.(error);
    } catch {
      /* ignore */
    }
    if (sendStop) {
      try {
        session.socket.emit('stdin', 'stop\n');
      } catch {
        /* ignore */
      }
    }
    try {
      session.socket.disconnect();
    } catch {
      /* ignore */
    }
    session.activeTurn = null;
    if (this.session === session) this.session = null;
  }

  _sendCommand(session, cmd, timeoutMs = 20000) {
    return new Promise((resolve, reject) => {
      if (!session || session.closed) {
        reject(new ZhiziError('DISCONNECT', '智子云会话已关闭'));
        return;
      }
      const entry = { resolve, reject, timer: null, cmd };
      entry.timer = setTimeout(() => {
        const err = new ZhiziError('TIMEOUT', `智子云 GTP 命令超时: ${String(cmd).split(/\s+/)[0]}`);
        this._endSession(session, err, { sendStop: true });
      }, timeoutMs);
      session.waiters.push(entry);
      try {
        session.socket.emit('stdin', String(cmd).trim() + '\n');
      } catch (e) {
        clearTimeout(entry.timer);
        const idx = session.waiters.indexOf(entry);
        if (idx >= 0) session.waiters.splice(idx, 1);
        reject(new ZhiziError('SEND', '发送 GTP 命令失败: ' + sanitize(e?.message || e)));
      }
    });
  }

  _onStdout(session, chunk) {
    const s = chunkToString(chunk);
    session.buffer += s;
    let nl;
    while ((nl = session.buffer.indexOf('\n')) >= 0) {
      let line = session.buffer.slice(0, nl);
      session.buffer = session.buffer.slice(nl + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      this._handleLine(session, line);
    }
  }

  _handleLine(session, line) {
    const trimmed = line.trim();
    if (!trimmed) return;

    if (trimmed.startsWith('info ')) {
      const turn = session.activeTurn;
      if (!turn) return;
      const parsed = parseInfoLine(trimmed);
      if (!parsed) return;
      turn.lastUpdate = parsed.candidates;
      turn.maxVisits = Math.max(turn.maxVisits || 0, parsed.maxVisits);
      turn.updates = (turn.updates || 0) + 1;
      if (parsed.maxVisits >= turn.targetVisits) {
        turn.targetReached = true;
        turn.notify?.();
      }
      return;
    }

    if (trimmed.startsWith('=') || trimmed.startsWith('?')) {
      const entry = session.waiters.shift();
      if (!entry) return; // 没有等待者时忽略（例如分析响应尾部的残留行）
      clearTimeout(entry.timer);
      if (trimmed.startsWith('?')) {
        entry.reject(new ZhiziError('GTP_ERROR', `智子云返回错误: ${sanitize(trimmed.slice(1).trim()) || '未知错误'}`));
      } else {
        entry.resolve(trimmed.slice(1).trim());
      }
    }
  }

  _waitTurn(session, turn, timeoutMs) {
    return new Promise((resolve, reject) => {
      const signal = session.abortController.signal;
      let timer = null;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        timer = null;
        signal.removeEventListener('abort', onAbort);
        if (turn.notify === onTarget) turn.notify = null;
      };
      const onTarget = () => {
        if (turn.targetReached) {
          cleanup();
          resolve();
        }
      };
      const onAbort = () => {
        cleanup();
        reject(signal.reason || new ZhiziError('ABORTED', '分析已中断'));
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      if (turn.targetReached) {
        cleanup();
        resolve();
        return;
      }
      turn.notify = onTarget;
      timer = setTimeout(() => {
        cleanup();
        reject(new ZhiziError('TIMEOUT', `智子云分析超时（第 ${turn.t + 1} 个局面）`));
      }, Math.max(1000, timeoutMs));
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  /**
   * 分析整盘棋，返回与本地 KataGo 相同的 analysis 结构：
   * [{ t, wr, sl, cp, mi: [{m,wr,sl,v,o,pv}] }]，长度 = moves.length + 1。
   */
  async analyze({ moves = [], setup = [], size = 19, komi = 7.5, rules = 'chinese', initialPlayer = 'B', visits, onProgress } = {}) {
    const epoch = this.epoch;
    const cloud = this._cloudConfig();
    const cap = this._capStatus();
    if (cap.reached) {
      throw new ZhiziError(
        'CAP_REACHED',
        `今日智子云费用已达上限（约 ${cap.today.cost.toFixed(2)} / ${cap.cap.toFixed(2)} 元），已停止`
      );
    }
    const session = await this._ensureSession(cloud.weight, epoch);
    try {
      await this._sendCommand(session, `boardsize ${size}`, 15000);
      await this._sendCommand(session, 'clear_board', 15000);
      await this._sendCommand(session, `komi ${Number(komi)}`, 15000);
      await this._sendCommand(session, `kata-set-rules ${ruleNameForGtp(rules)}`, 15000);
      for (const s of setup) {
        await this._sendCommand(session, `play ${s.color} ${s.gtp}`, 15000);
      }

      const total = moves.length + 1;
      const deadline =
        Date.now() +
        Math.max(60, Number(this.getConfig().katago?.timeoutSec) || 3600) * 1000;
      const targetVisits = Math.max(1, Math.round(Number(visits) || cloud.visits));
      const result = new Array(total);

      for (let t = 0; t < total; t++) {
        if (this.epoch !== epoch) throw new ZhiziError('ABORTED', '分析已中断');
        if (session.closed) throw new ZhiziError('DISCONNECT', '智子云会话已断开');
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new ZhiziError('TIMEOUT', '智子云分析总超时');
        const turnMs = Math.min(TURN_TIMEOUT_MS, remaining);
        const side = sideToMoveAt(t, moves, initialPlayer);
        const turn = {
          t,
          side,
          targetVisits,
          lastUpdate: null,
          maxVisits: 0,
          updates: 0,
          targetReached: false,
          notify: null
        };
        session.activeTurn = turn;
        try {
          await this._sendCommand(session, `kata-analyze ${side} ${ANALYZE_INTERVAL}`, 20000);
          await this._waitTurn(session, turn, turnMs);
          if (t < moves.length) {
            const mv = moves[t];
            await this._sendCommand(session, `play ${mv.color} ${mv.gtp}`, 20000);
          } else {
            await this._sendCommand(session, 'stop', 20000);
          }
        } finally {
          if (session.activeTurn === turn) session.activeTurn = null;
        }
        if (!turn.lastUpdate || !turn.lastUpdate.length) {
          throw new ZhiziError('NO_RESULT', `智子云未返回第 ${t + 1} 个局面的分析结果`);
        }
        const mi = turn.lastUpdate.slice(0, TOP_CANDIDATES);
        const best = mi[0];
        result[t] = { t, wr: best.wr, sl: best.sl, cp: side, mi };
        onProgress?.(t + 1, total);
      }
      return result;
    } catch (e) {
      if (!session.closed) {
        this._endSession(
          session,
          e instanceof ZhiziError ? e : new ZhiziError('ERROR', e?.message || String(e)),
          { sendStop: true }
        );
      }
      throw e;
    }
  }

  /** 只测试登录/令牌/Socket ready/GTP 通道，随后立刻断开会话。 */
  async testConnection() {
    const cloud = this._cloudConfig();
    const epoch = this.epoch;
    const cap = this._capStatus();
    if (cap.reached) {
      throw new ZhiziError(
        'CAP_REACHED',
        `今日智子云费用已达上限（约 ${cap.today.cost.toFixed(2)} / ${cap.cap.toFixed(2)} 元），已停止`
      );
    }
    const t0 = Date.now();
    const session = await this._ensureSession(cloud.weight, epoch);
    try {
      const version = await this._sendCommand(session, 'version', 15000);
      return { ok: true, ms: Date.now() - t0, weight: cloud.weight, version: sanitize(version) };
    } finally {
      this._endSession(session, new ZhiziError('ABORTED', '测试完成，会话已关闭'), { sendStop: false });
    }
  }

  /** 放弃当前会话/分析（模式切换、退出登录等）；正在等待的 analyze 会以 ABORTED 失败。 */
  abort(reason = 'interrupted') {
    this.epoch++;
    const err = new ZhiziError('ABORTED', typeof reason === 'string' ? reason : '分析已中断');
    const s = this.session;
    if (s) this._endSession(s, err, { sendStop: true });
  }

  /** 正常关闭当前会话（例如队列为空）。 */
  closeSession() {
    const s = this.session;
    if (s) this._endSession(s, new ZhiziError('ABORTED', '智子云会话已关闭'), { sendStop: true });
  }
}
