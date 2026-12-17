'use strict';

const GTP_COLS = 'ABCDEFGHJKLMNOPQRST';

function $(id) {
  return document.getElementById(id);
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function gtpToXY(s, size) {
  if (!s || String(s).toLowerCase() === 'pass') return null;
  const col = String(s)[0].toUpperCase();
  const n = parseInt(String(s).slice(1), 10);
  const x = GTP_COLS.indexOf(col);
  const y = size - n;
  if (x < 0 || x >= size || y < 0 || y >= size) return null;
  return { x, y };
}

function xyToGtp(x, y, size) {
  return GTP_COLS[x] + String(size - y);
}

function colorNum(c) {
  return c === 'B' ? 1 : c === 'W' ? 2 : 0;
}

/* ------------------------------------------------------------------ */
/* 前端棋盘规则（用于摆谱、落子合法性、提子、劫）                        */
/* ------------------------------------------------------------------ */

class GoBoard {
  constructor(size) {
    this.size = size;
    this.grid = new Uint8Array(size * size);
    this.ko = null;
    this.last = null;
  }

  clone() {
    const b = new GoBoard(this.size);
    b.grid.set(this.grid);
    b.ko = this.ko ? { ...this.ko } : null;
    b.last = this.last ? { ...this.last } : null;
    return b;
  }

  get(x, y) {
    return this.grid[y * this.size + x];
  }

  set(x, y, c) {
    this.grid[y * this.size + x] = c;
  }

  neighbors(x, y) {
    const out = [];
    if (x > 0) out.push([x - 1, y]);
    if (x < this.size - 1) out.push([x + 1, y]);
    if (y > 0) out.push([x, y - 1]);
    if (y < this.size - 1) out.push([x, y + 1]);
    return out;
  }

  group(x, y) {
    const color = this.get(x, y);
    if (!color) return { stones: [], liberties: 0 };
    const size = this.size;
    const seen = new Uint8Array(size * size);
    const stack = [[x, y]];
    const stones = [];
    const libs = new Set();
    seen[y * size + x] = 1;
    while (stack.length) {
      const [cx, cy] = stack.pop();
      stones.push(cy * size + cx);
      for (const [nx, ny] of this.neighbors(cx, cy)) {
        const idx = ny * size + nx;
        const v = this.grid[idx];
        if (!v) libs.add(idx);
        else if (v === color && !seen[idx]) {
          seen[idx] = 1;
          stack.push([nx, ny]);
        }
      }
    }
    return { stones, liberties: libs.size };
  }

  isLegal(color, x, y) {
    if (x === null || x === undefined) return true;
    if (!(x >= 0 && y >= 0 && x < this.size && y < this.size)) return false;
    if (this.grid[y * this.size + x]) return false;
    if (this.ko && this.ko.x === x && this.ko.y === y) return false;
    const b = this.clone();
    return b.play(color, x, y, true).ok;
  }

  play(color, x, y, ignoreKo = false) {
    if (x === null || x === undefined || x === -1) {
      this.ko = null;
      this.last = { color, x: null, y: null };
      return { ok: true, pass: true };
    }
    const size = this.size;
    if (!(x >= 0 && y >= 0 && x < size && y < size)) return { ok: false, reason: 'out-of-bounds' };
    const idx = y * size + x;
    if (this.grid[idx]) return { ok: false, reason: 'occupied' };
    if (!ignoreKo && this.ko && this.ko.x === x && this.ko.y === y) return { ok: false, reason: 'ko' };
    this.grid[idx] = color;
    const opp = 3 - color;
    const captured = [];
    for (const [nx, ny] of this.neighbors(x, y)) {
      if (this.grid[ny * size + nx] === opp) {
        const g = this.group(nx, ny);
        if (g.liberties === 0) {
          for (const si of g.stones) {
            this.grid[si] = 0;
            captured.push(si);
          }
        }
      }
    }
    const own = this.group(x, y);
    if (own.liberties === 0) {
      this.grid[idx] = 0;
      return { ok: false, reason: 'suicide' };
    }
    if (captured.length === 1 && own.stones.length === 1 && own.liberties === 1) {
      const ci = captured[0];
      this.ko = { x: ci % size, y: Math.floor(ci / size) };
    } else {
      this.ko = null;
    }
    this.last = { color, x, y };
    return { ok: true };
  }
}

/* ------------------------------------------------------------------ */
/* 棋盘视图                                                            */
/* ------------------------------------------------------------------ */

class GoBoardView {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.size = 19;
    this.base = null;
    this.board = null;
    this.markers = [];
    this.pvNumbers = new Map();
    this.letterHints = new Map();
    this.locked = true;
    this.onClick = null;
    this.geom = null;
    this.puzzle = null;

    this.resizeObserver = new ResizeObserver(() => this.draw());
    this.resizeObserver.observe(canvas.parentElement);
    canvas.addEventListener('click', (e) => this.handleClick(e));
  }

  setPosition(p) {
    this.puzzle = p;
    this.size = p.size || 19;
    this.base = new GoBoard(this.size);
    for (const [c, g] of p.setup || []) {
      const xy = gtpToXY(g, this.size);
      if (xy) this.base.set(xy.x, xy.y, colorNum(c));
    }
    for (const [c, g] of p.prefix || []) {
      const xy = gtpToXY(g, this.size);
      this.base.play(colorNum(c), xy ? xy.x : null, xy ? xy.y : null);
    }
    this.board = this.base.clone();
    this.markers = [];
    this.pvNumbers = new Map();
    this.letterHints = new Map();
    this.locked = false;
    this.draw();
  }

  isLegal(color, x, y) {
    return this.board.isLegal(color, x, y);
  }

  applyMove(color, x, y) {
    const r = this.board.play(color, x, y);
    if (r.ok) this.draw();
    return r;
  }

  setMarkers(markers) {
    this.markers = markers || [];
    this.draw();
  }

  setLetterHints(map) {
    this.letterHints = map || new Map();
    this.draw();
  }

  lock() {
    this.locked = true;
  }

  unlock() {
    this.locked = false;
  }

  showPV(pv) {
    if (!this.base) return;
    this.locked = true;
    this.letterHints = new Map();
    const board = this.base.clone();
    this.pvNumbers = new Map();
    let c = colorNum(this.puzzle.side);
    for (let i = 0; i < pv.length; i++) {
      const xy = gtpToXY(pv[i], this.size);
      if (!xy) {
        c = 3 - c;
        continue;
      }
      const r = board.play(c, xy.x, xy.y);
      if (r.ok) this.pvNumbers.set(xy.x + ',' + xy.y, i + 1);
      c = 3 - c;
    }
    this.board = board;
    this.markers = [];
    this.draw();
  }

  restore(state) {
    if (!state) return;
    this.board = state.board.clone();
    this.markers = state.markers.slice();
    this.pvNumbers = new Map();
    this.letterHints = new Map();
    this.draw();
  }

  handleClick(e) {
    if (this.locked || !this.onClick || !this.geom) return;
    const rect = this.canvas.getBoundingClientRect();
    const px = e.clientX - rect.left;
    const py = e.clientY - rect.top;
    const { pad, cell } = this.geom;
    const n = this.size;
    const x = Math.round((px - pad) / cell);
    const y = Math.round((py - pad) / cell);
    if (x < 0 || x >= n || y < 0 || y >= n) return;
    const cx = pad + x * cell;
    const cy = pad + y * cell;
    if (Math.hypot(px - cx, py - cy) > cell * 0.68) return;
    this.onClick(x, y);
  }

  draw() {
    const canvas = this.canvas;
    const parent = canvas.parentElement;
    const cssW = parent.clientWidth || canvas.clientWidth || 600;
    if (cssW < 20) return;
    const dpr = window.devicePixelRatio || 1;
    const W = Math.floor(cssW);
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(W * dpr);
    canvas.style.height = W + 'px';
    const ctx = this.ctx;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const n = this.size;
    const pad = W * 0.07;
    const cell = (W - 2 * pad) / (n - 1);
    this.geom = { pad, cell, W };

    ctx.clearRect(0, 0, W, W);
    const bg = ctx.createLinearGradient(0, 0, W, W);
    bg.addColorStop(0, '#e9c98e');
    bg.addColorStop(0.5, '#e2bc78');
    bg.addColorStop(1, '#d8aa62');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, W, W);

    ctx.globalAlpha = 0.05;
    ctx.strokeStyle = '#6b4a1f';
    ctx.lineWidth = 1;
    for (let i = 0; i < 14; i++) {
      const y = ((i * 97) % 100) / 100 * W;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.bezierCurveTo(W * 0.3, y + 6, W * 0.7, y - 6, W, y + 2);
      ctx.stroke();
    }
    ctx.globalAlpha = 1;

    ctx.strokeStyle = 'rgba(55,32,8,0.85)';
    ctx.lineWidth = Math.max(1, W / 650);
    for (let i = 0; i < n; i++) {
      const p = pad + i * cell;
      ctx.beginPath();
      ctx.moveTo(pad, p);
      ctx.lineTo(pad + (n - 1) * cell, p);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(p, pad);
      ctx.lineTo(p, pad + (n - 1) * cell);
      ctx.stroke();
    }
    ctx.lineWidth = Math.max(1.6, W / 380);
    ctx.strokeRect(pad, pad, (n - 1) * cell, (n - 1) * cell);

    const stars =
      n === 19
        ? [[3, 3], [3, 9], [3, 15], [9, 3], [9, 9], [9, 15], [15, 3], [15, 9], [15, 15]]
        : n === 13
          ? [[3, 3], [3, 9], [9, 3], [9, 9], [6, 6]]
          : n === 9
            ? [[2, 2], [2, 6], [6, 2], [6, 6], [4, 4]]
            : [];
    ctx.fillStyle = '#3a2410';
    for (const [sx, sy] of stars) {
      ctx.beginPath();
      ctx.arc(pad + sx * cell, pad + sy * cell, Math.max(2, cell * 0.07), 0, Math.PI * 2);
      ctx.fill();
    }

    ctx.fillStyle = 'rgba(50,30,10,0.8)';
    ctx.font = `600 ${Math.max(9, Math.floor(cell * 0.3))}px system-ui, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (let i = 0; i < n; i++) {
      ctx.fillText(GTP_COLS[i], pad + i * cell, W - pad * 0.45);
      ctx.fillText(String(n - i), pad * 0.42, pad + i * cell);
    }

    const b = this.board || new GoBoard(n);
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        const c = b.grid[y * n + x];
        if (c) this.drawStone(pad + x * cell, pad + y * cell, cell * 0.475, c);
      }
    }

    if (b.last && b.last.x !== null && b.last.x !== undefined) {
      const c = b.grid[b.last.y * n + b.last.x];
      if (c) {
        const p = pad + b.last.x * cell;
        const q = pad + b.last.y * cell;
        ctx.beginPath();
        ctx.arc(p, q, cell * 0.14, 0, Math.PI * 2);
        ctx.fillStyle = c === 1 ? '#f5f5f5' : '#1c1c1c';
        ctx.fill();
      }
    }

    for (const [k, letter] of this.letterHints) {
      const [x, y] = k.split(',').map(Number);
      if (b.grid[y * n + x]) continue;
      const cx = pad + x * cell;
      const cy = pad + y * cell;
      ctx.beginPath();
      ctx.arc(cx, cy, cell * 0.31, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(37, 99, 235, 0.92)';
      ctx.fill();
      ctx.lineWidth = Math.max(1, cell * 0.04);
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.85)';
      ctx.stroke();
      ctx.fillStyle = '#ffffff';
      ctx.font = `800 ${Math.floor(cell * 0.38)}px system-ui, sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(letter, cx, cy + 1);
    }

    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (const [k, num] of this.pvNumbers) {
      const [x, y] = k.split(',').map(Number);
      const c = b.grid[y * n + x];
      ctx.font = `700 ${Math.floor(cell * 0.42)}px system-ui, sans-serif`;
      ctx.fillStyle = c === 1 ? '#ffffff' : '#111111';
      ctx.fillText(String(num), pad + x * cell, pad + y * cell + 1);
    }

    for (const mk of this.markers) {
      this.drawMarker(pad + mk.x * cell, pad + mk.y * cell, cell, mk.type);
    }
  }

  drawStone(cx, cy, r, color) {
    const ctx = this.ctx;
    ctx.save();
    ctx.shadowColor = 'rgba(0,0,0,0.4)';
    ctx.shadowBlur = r * 0.35;
    ctx.shadowOffsetY = r * 0.18;
    const g = ctx.createRadialGradient(cx - r * 0.35, cy - r * 0.4, r * 0.08, cx, cy, r * 1.15);
    if (color === 1) {
      g.addColorStop(0, '#6f6f6f');
      g.addColorStop(0.35, '#2c2c2c');
      g.addColorStop(1, '#050505');
    } else {
      g.addColorStop(0, '#ffffff');
      g.addColorStop(0.55, '#f2f2f2');
      g.addColorStop(1, '#c4c4c4');
    }
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
    ctx.lineWidth = Math.max(0.6, r * 0.05);
    ctx.strokeStyle = color === 1 ? 'rgba(0,0,0,0.65)' : 'rgba(110,110,110,0.55)';
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.stroke();
  }

  drawMarker(cx, cy, cell, type) {
    const ctx = this.ctx;
    const r = cell * 0.475;
    ctx.save();
    if (type === 'correct') {
      ctx.strokeStyle = '#16a34a';
      ctx.lineWidth = Math.max(2, r * 0.16);
      ctx.beginPath();
      ctx.arc(cx, cy, r * 1.12, 0, Math.PI * 2);
      ctx.stroke();
      ctx.lineWidth = Math.max(2, r * 0.18);
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(cx - r * 0.42, cy);
      ctx.lineTo(cx - r * 0.08, cy + r * 0.36);
      ctx.lineTo(cx + r * 0.5, cy - r * 0.38);
      ctx.stroke();
    } else if (type === 'wrong') {
      ctx.strokeStyle = '#dc2626';
      ctx.lineWidth = Math.max(2, r * 0.2);
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(cx - r * 0.5, cy - r * 0.5);
      ctx.lineTo(cx + r * 0.5, cy + r * 0.5);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(cx + r * 0.5, cy - r * 0.5);
      ctx.lineTo(cx - r * 0.5, cy + r * 0.5);
      ctx.stroke();
    } else if (type === 'best') {
      ctx.strokeStyle = '#2563eb';
      ctx.lineWidth = Math.max(2, r * 0.16);
      ctx.beginPath();
      ctx.arc(cx, cy, r * 1.12, 0, Math.PI * 2);
      ctx.stroke();
      ctx.fillStyle = '#2563eb';
      ctx.beginPath();
      ctx.arc(cx, cy, r * 0.18, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }
}

/* ------------------------------------------------------------------ */
/* 应用状态与通用工具                                                  */
/* ------------------------------------------------------------------ */

const state = {
  config: null,
  board: null,
  plan: null,
  queue: [],
  idx: 0,
  mode: 'train',
  current: null,
  answered: false,
  session: { done: 0, correct: 0 },
  retryAdded: new Set(),
  pvVisible: false,
  startTime: 0,
  lastAnswer: null,
  answeredState: null,
  trial: null,
  hintLetters: true,
  optionLetters: new Map(),
  paused: false,
  systemInfo: null,
  wasRunning: false,
  library: { offset: 0, limit: 50, filters: {}, items: [], total: 0 }
};

let toastTimer = null;
function toast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 3200);
}

async function api(path, { method = 'GET', body } = {}) {
  const opts = { method, headers: {} };
  if (body !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(path, opts);
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = {};
  }
  if (!res.ok) throw new Error(data?.error || `请求失败 (${res.status})`);
  return data;
}

/* ------------------------------------------------------------------ */
/* 训练视图                                                            */
/* ------------------------------------------------------------------ */

async function loadPlan() {
  try {
    const plan = await api('/api/training/today');
    state.plan = plan;
    state.queue = [...plan.due, ...plan.fresh];
    state.idx = 0;
    state.mode = 'train';
    state.session = { done: 0, correct: 0 };
    state.retryAdded = new Set();
    renderCounts();
    if (state.queue.length) showPuzzle(state.queue[0], 'train');
    else if (!plan.counts.newTotal && !plan.counts.dueTotal) showEmptyLibrary();
    else showCompletion('今日没有待做的题目');
  } catch (e) {
    toast(e.message);
  }
}

async function refreshCountsOnly() {
  try {
    const stats = await api('/api/stats');
    if (state.plan) {
      state.plan.counts = stats.counts;
      renderCounts();
    }
  } catch {
    /* ignore */
  }
}

function renderCounts() {
  const c = state.plan?.counts;
  if (!c) {
    $('plan-stats').textContent = '';
    return;
  }
  $('plan-stats').innerHTML =
    `新题 <b>${c.newDoneToday}/${c.newLimit}</b> · 复习 <b>${c.reviewDoneToday}/${c.reviewLimit}</b> · 待复习 <b>${c.dueTotal}</b> · 新题库存 <b>${c.newTotal}</b>`;
}

function updateProgress() {
  $('session-progress').textContent = `本轮 ${Math.min(state.session.done, state.queue.length)}/${state.queue.length} · 正确 ${state.session.correct}`;
}

function renderPuzzleCard(p) {
  const src = (p.sources && p.sources[0]) || {};
  const sideLabel = p.side === 'B' ? '● 黑先' : '○ 白先';
  const stars = '★'.repeat(p.difficulty || 2) + '☆'.repeat(Math.max(0, 5 - (p.difficulty || 2)));
  $('puzzle-card').innerHTML = `
    <div class="pz-row">
      <span class="badge strong">第 ${p.move_number} 手</span>
      <span class="badge side ${p.side === 'B' ? 'b' : 'w'}">${sideLabel}</span>
      <span class="badge">难度 ${stars}</span>
      ${p.low_confidence ? '<span class="badge warn" title="该局面分析访问量偏低，结果仅供参考">低置信度</span>' : ''}
    </div>
    <div class="pz-source">${esc(src.black || '黑')} vs ${esc(src.white || '白')}${src.date ? ' · ' + esc(src.date) : ''}${p.sources && p.sources.length > 1 ? ` · 共 ${p.sources.length} 次出现` : ''}</div>
    <div class="pz-tags">${(p.tags || []).map((t) => `<span class="tag">${esc(t)}</span>`).join('')}</div>
    <p class="pz-hint">${p.low_confidence ? '此局面分析访问量偏低，AI 判断仅供参考，不计入对错。' : '找出比实战更好的下一手。'}</p>
  `;
}

function renderFeedback(res) {
  const fb = $('feedback');
  if (!res) {
    fb.className = 'feedback';
    fb.innerHTML = '';
    return;
  }
  if (res.low_confidence) {
    const played = res.give_up ? '' : `<p>你下的是 <b>${esc(res.user_move)}</b>。</p>`;
    fb.className = 'feedback warn';
    fb.innerHTML = `<div class="fb-title">⚠ 低置信度参考</div><p>此局面分析访问量偏低（最高候选约 ${Number(res.analysis_visits) || 0} visits），暂不判对错，结果仅供参考，不计入复习。</p>${played}<p>AI 推荐 <b>${esc(res.best_move)}</b>${res.answers.length > 1 ? `；可接受：${res.answers.slice(1).map(esc).join('、')}` : ''}</p><p class="pv-line">参考变化：${res.pv.map(esc).join(' → ')}</p>`;
    return;
  }
  const lossTxt = `亏损约 <b>${Number(res.loss_score).toFixed(1)} 目</b> / 胜率 <b>${(Number(res.loss_wr) * 100).toFixed(1)}%</b>`;
  if (res.correct) {
    const extra = res.user_move === res.best_move ? '与 AI 首选一致' : `与 AI 首选等效（AI 首选 ${esc(res.best_move)}）`;
    fb.className = 'feedback good';
    fb.innerHTML = `<div class="fb-title">✓ 正确</div><p>${extra}。</p><p class="pv-line">参考变化：${res.pv.map(esc).join(' → ')}</p>`;
  } else {
    const played = res.give_up
      ? ''
      : `<p>你下的是 <b>${esc(res.user_move)}</b>${res.user_move === res.played_move ? '（这正是实战的恶手）' : ''}，${lossTxt}。</p>`;
    fb.className = 'feedback bad';
    fb.innerHTML = `<div class="fb-title">✗ 不对</div>${played}<p>AI 首选 <b>${esc(res.best_move)}</b>${res.answers.length > 1 ? `；可接受：${res.answers.slice(1).map(esc).join('、')}` : ''}</p><p class="pv-line">参考变化：${res.pv.map(esc).join(' → ')}</p>`;
  }
}

function setButtons({ answer, pv, next, tryIt = false }) {
  $('btn-answer').disabled = !answer;
  $('btn-pv').disabled = !pv;
  $('btn-next').disabled = !next;
  $('btn-try').disabled = !tryIt;
}

function updateTrialUi() {
  const trial = state.trial;
  $('btn-try').textContent = trial ? '结束试下' : '试下';
  const undo = $('btn-undo');
  const reset = $('btn-trial-reset');
  if (undo) {
    undo.style.display = trial ? '' : 'none';
    undo.disabled = !trial || !trial.undo.length;
  }
  if (reset) {
    reset.style.display = trial ? '' : 'none';
    reset.disabled = !trial;
  }
}

function updateTrialNote() {
  if (!state.trial || !state.current) return;
  const turn = state.trial.turn === 1 ? '黑' : '白';
  $('board-note').textContent = `试下模式：轮到${turn}，点击棋盘落子（可悔棋/重来，不计入作答）`;
}

function buildOptionLetters(p) {
  const options = Array.isArray(p?.options) ? p.options.filter(Boolean).slice(0, 4) : [];
  // Fisher-Yates 打乱，A/B/C/D 不固定对应 AI 或实战着
  for (let i = options.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [options[i], options[j]] = [options[j], options[i]];
  }
  const letters = 'ABCD';
  return new Map(options.map((move, i) => [move, letters[i]]));
}

function applyLetterHints() {
  if (!state.board) return;
  const map = new Map();
  if (state.hintLetters && !state.answered && !state.trial && state.current) {
    for (const [move, letter] of state.optionLetters) {
      const xy = gtpToXY(move, state.current.size);
      if (xy) map.set(xy.x + ',' + xy.y, letter);
    }
  }
  state.board.setLetterHints(map);
}

function showPuzzle(p, mode) {
  state.current = p;
  state.mode = mode;
  state.answered = false;
  state.pvVisible = false;
  state.trial = null;
  state.lastAnswer = null;
  state.answeredState = null;
  state.optionLetters = buildOptionLetters(p);
  state.board.setPosition(p);
  applyLetterHints();
  state.startTime = Date.now();
  $('puzzle-title').textContent = mode === 'free' ? '自由练习' : '今日训练';
  $('board-note').textContent = mode === 'free' ? '自由练习（不计入复习计划）' : '点击棋盘落子作答';
  renderPuzzleCard(p);
  renderFeedback(null);
  setButtons({ answer: true, pv: false, next: false, tryIt: false });
  $('btn-pv').textContent = '演示变化';
  updateTrialUi();
  updateProgress();
  requestAnimationFrame(() => state.board.draw());
}

function showCompletion(msg) {
  state.current = null;
  state.answered = true;
  state.trial = null;
  state.optionLetters = new Map();
  state.board.lock();
  $('puzzle-card').innerHTML = `<div class="empty"><h3>${esc(msg)}</h3><p>本轮完成 ${state.session.done} 题，答对 ${state.session.correct} 题。</p><button class="btn primary" id="btn-reload">再来一组</button></div>`;
  renderFeedback(null);
  setButtons({ answer: false, pv: false, next: false, tryIt: false });
  updateTrialUi();
  $('board-note').textContent = '';
  const btn = $('btn-reload');
  if (btn) btn.onclick = () => loadPlan();
}

function showEmptyLibrary() {
  state.current = null;
  state.answered = true;
  state.trial = null;
  state.optionLetters = new Map();
  state.board.lock();
  $('puzzle-card').innerHTML =
    '<div class="empty"><h3>题库还是空的</h3><p>先去「棋谱」页导入野狐棋谱或上传 SGF，分析完成后这里就会出现你的恶手题目。</p><button class="btn primary" id="btn-go-games">去导入棋谱</button></div>';
  renderFeedback(null);
  setButtons({ answer: false, pv: false, next: false, tryIt: false });
  updateTrialUi();
  $('board-note').textContent = '';
  const btn = $('btn-go-games');
  if (btn) btn.onclick = () => switchView('games');
}

function startTrial() {
  if (!state.current || !state.answered || !state.lastAnswer) return;
  const p = state.current;
  state.pvVisible = false;
  $('btn-pv').textContent = '演示变化';
  state.trial = { undo: [], turn: colorNum(p.side) };
  // 回到题面（AI 推荐前的局面），允许自己摆变化
  state.board.setPosition(p);
  state.board.setMarkers([]);
  state.board.unlock();
  setButtons({ answer: false, pv: false, next: false, tryIt: true });
  updateTrialUi();
  updateTrialNote();
  state.board.draw();
}

function exitTrial() {
  if (!state.trial) return;
  state.trial = null;
  state.pvVisible = false;
  $('btn-pv').textContent = '演示变化';
  if (state.answeredState) state.board.restore(state.answeredState);
  state.board.lock();
  const pvOk = !!(state.lastAnswer && Array.isArray(state.lastAnswer.pv) && state.lastAnswer.pv.length > 1);
  setButtons({ answer: false, pv: pvOk, next: !!state.current, tryIt: !!state.current && !!state.lastAnswer });
  updateTrialUi();
  $('board-note').textContent = state.mode === 'free' ? '自由练习（不计入复习计划）' : '点击棋盘落子作答';
  state.board.draw();
}

function handleTrialClick(x, y) {
  const trial = state.trial;
  if (!trial) return;
  const color = trial.turn;
  if (!state.board.isLegal(color, x, y)) {
    toast('这里不能落子');
    return;
  }
  trial.undo.push({ board: state.board.board.clone(), turn: color });
  const r = state.board.applyMove(color, x, y);
  if (!r.ok) {
    trial.undo.pop();
    toast('这里不能落子');
    return;
  }
  trial.turn = 3 - color;
  updateTrialUi();
  updateTrialNote();
}

function trialUndo() {
  const trial = state.trial;
  if (!trial || !trial.undo.length) return;
  const snap = trial.undo.pop();
  trial.turn = snap.turn;
  state.board.restore({ board: snap.board, markers: [] });
  state.board.unlock();
  updateTrialUi();
  updateTrialNote();
  state.board.draw();
}

function trialReset() {
  const trial = state.trial;
  if (!trial || !state.current) return;
  trial.undo = [];
  trial.turn = colorNum(state.current.side);
  state.board.setPosition(state.current);
  state.board.setMarkers([]);
  state.board.unlock();
  updateTrialUi();
  updateTrialNote();
  state.board.draw();
}

async function onBoardClick(x, y) {
  if (state.trial) {
    handleTrialClick(x, y);
    return;
  }
  if (!state.current || state.answered) return;
  const p = state.current;
  const color = colorNum(p.side);
  if (!state.board.isLegal(color, x, y)) {
    toast('这里不能落子');
    return;
  }
  state.board.applyMove(color, x, y);
  state.board.lock();
  await submitAnswer({ move: xyToGtp(x, y, p.size) });
}

async function submitAnswer(payload) {
  const p = state.current;
  if (!p) return;
  const elapsed = Date.now() - state.startTime;
  try {
    const res = await api(`/api/puzzles/${p.id}/answer`, {
      method: 'POST',
      body: { ...payload, elapsed_ms: elapsed, mode: state.mode }
    });
    state.answered = true;
    applyLetterHints();
    state.lastAnswer = res;
    if (state.mode === 'train') state.plan.counts = res.counts;
    const lowConf = !!res.low_confidence;
    state.session.done++;
    if (res.correct && !lowConf) state.session.correct++;

    const markers = [];
    const last = state.board.board.last;
    const moved = !res.give_up && last && last.x !== null && last.x !== undefined;
    if (lowConf) {
      const bxy = gtpToXY(res.best_move, p.size);
      if (bxy) markers.push({ x: bxy.x, y: bxy.y, type: 'best' });
    } else if (res.correct) {
      if (moved) markers.push({ x: last.x, y: last.y, type: 'correct' });
      if (res.user_move !== res.best_move) {
        const bxy = gtpToXY(res.best_move, p.size);
        if (bxy) markers.push({ x: bxy.x, y: bxy.y, type: 'best' });
      }
    } else {
      if (moved) markers.push({ x: last.x, y: last.y, type: 'wrong' });
      const bxy = gtpToXY(res.best_move, p.size);
      if (bxy) markers.push({ x: bxy.x, y: bxy.y, type: 'best' });
    }
    state.board.setMarkers(markers);
    state.board.lock();
    state.answeredState = { board: state.board.board.clone(), markers: markers.slice() };
    renderFeedback(res);
    state.trial = null;
    setButtons({ answer: false, pv: Array.isArray(res.pv) && res.pv.length > 1, next: true, tryIt: true });
    updateTrialUi();

    if (!lowConf && !res.correct && state.mode === 'train' && !state.retryAdded.has(p.id)) {
      state.retryAdded.add(p.id);
      state.queue.push(p);
    }
    renderCounts();
    updateProgress();
  } catch (e) {
    toast(e.message);
    if (!state.answered) {
      state.board.setPosition(p);
      state.board.unlock();
      applyLetterHints();
    }
  }
}

function bindTrain() {
  $('plan-refresh').addEventListener('click', () => loadPlan());

  $('chk-letter-hint').addEventListener('change', (e) => {
    state.hintLetters = !!e.target.checked;
    try {
      localStorage.setItem('gbt-letter-hints', state.hintLetters ? '1' : '0');
    } catch {
      /* ignore */
    }
    applyLetterHints();
  });

  $('btn-answer').addEventListener('click', () => {
    if (!state.current || state.answered) return;
    state.board.lock();
    submitAnswer({ give_up: true });
  });

  $('btn-pv').addEventListener('click', () => {
    if (!state.lastAnswer) return;
    if (!state.pvVisible) {
      state.pvVisible = true;
      state.board.showPV(state.lastAnswer.pv || []);
      $('btn-pv').textContent = '返回题目';
    } else {
      state.pvVisible = false;
      state.board.restore(state.answeredState);
      $('btn-pv').textContent = '演示变化';
    }
  });

  $('btn-try').addEventListener('click', () => {
    if (!state.lastAnswer) return;
    if (state.trial) exitTrial();
    else startTrial();
  });

  $('btn-undo').addEventListener('click', trialUndo);
  $('btn-trial-reset').addEventListener('click', trialReset);

  $('btn-next').addEventListener('click', () => {
    if (state.mode === 'free') {
      switchView('library');
      return;
    }
    state.idx++;
    if (state.idx < state.queue.length) {
      showPuzzle(state.queue[state.idx], 'train');
    } else {
      showCompletion('本轮训练完成');
    }
  });
}

/* ------------------------------------------------------------------ */
/* 题库视图                                                            */
/* ------------------------------------------------------------------ */

async function loadLibrary(reset = false) {
  const f = state.library.filters;
  if (reset) state.library.offset = 0;
  const q = new URLSearchParams({ limit: state.library.limit, offset: state.library.offset });
  if (f.severity) q.set('severity', f.severity);
  if (f.phase) q.set('phase', f.phase);
  if (f.status) q.set('status', f.status);
  try {
    const data = await api('/api/puzzles?' + q.toString());
    if (reset) state.library.items = [];
    state.library.items = state.library.items.concat(data.items);
    state.library.total = data.total;
    state.library.offset += data.items.length;
    renderLibrary();
  } catch (e) {
    toast(e.message);
  }
}

function statusLabel(s) {
  if (!s.last_reviewed_at) return '<span class="status">未做过</span>';
  if (s.interval_days >= 21) return `<span class="status ok">已掌握 · ${Math.round(s.interval_days)}天</span>`;
  return `<span class="status busy">复习中 · ${Math.round(s.interval_days)}天</span>`;
}

function severityLabel(sev) {
  if (sev === 'blunder') return '<span class="status err">恶手</span>';
  if (sev === 'mistake') return '<span class="status busy">失误</span>';
  return '<span class="status">小错</span>';
}

function renderLibrary() {
  $('lib-total').textContent = `共 ${state.library.total} 题`;
  const tbody = $('lib-table').querySelector('tbody');
  if (!state.library.items.length) {
    tbody.innerHTML = '<tr><td colspan="9" class="empty-cell">题库还是空的。先到“棋谱”页导入并分析棋谱。</td></tr>';
  } else {
    tbody.innerHTML = state.library.items
      .map((p) => {
        const src = (p.sources && p.sources[0]) || {};
        return `<tr>
          <td>#${p.id}</td>
          <td>第 ${p.move_number} 手 · ${p.side === 'B' ? '黑' : '白'}</td>
          <td>${severityLabel(p.severity)}</td>
          <td>${'★'.repeat(p.difficulty || 2)}</td>
          <td>${Number(p.loss_score).toFixed(1)} 目<br><span class="muted small">胜率 ${(Number(p.loss_wr) * 100).toFixed(1)}%</span></td>
          <td>${(p.tags || []).map((t) => `<span class="tag">${esc(t)}</span>`).join(' ')}</td>
          <td>${esc(src.black || '黑')} vs ${esc(src.white || '白')}<br><span class="muted small">${esc(src.date || '')}${p.source_count > 1 ? ` · ${p.source_count} 个来源` : ''}</span></td>
          <td>${statusLabel(p.srs)}</td>
          <td><button class="btn small" data-action="practice" data-id="${p.id}">练习</button></td>
        </tr>`;
      })
      .join('');
  }
  $('lib-more').style.display = state.library.items.length < state.library.total ? '' : 'none';
}

async function startFreePractice(id) {
  try {
    const p = await api('/api/puzzles/' + id);
    state.queue = [p];
    state.idx = 0;
    state.mode = 'free';
    state.session = { done: 0, correct: 0 };
    state.retryAdded = new Set();
    switchView('train');
    showPuzzle(p, 'free');
  } catch (e) {
    toast(e.message);
  }
}

function bindLibrary() {
  $('lib-severity').addEventListener('change', (e) => {
    state.library.filters.severity = e.target.value;
    loadLibrary(true);
  });
  $('lib-phase').addEventListener('change', (e) => {
    state.library.filters.phase = e.target.value;
    loadLibrary(true);
  });
  $('lib-status').addEventListener('change', (e) => {
    state.library.filters.status = e.target.value;
    loadLibrary(true);
  });
  $('lib-refresh').addEventListener('click', () => loadLibrary(true));
  $('lib-more').addEventListener('click', () => loadLibrary(false));
  $('lib-table').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-action="practice"]');
    if (!btn) return;
    startFreePractice(Number(btn.dataset.id));
  });
}

/* ------------------------------------------------------------------ */
/* 棋谱视图                                                            */
/* ------------------------------------------------------------------ */

async function loadGames() {
  try {
    const data = await api('/api/games?limit=300');
    state.games = data.items;
    renderGames();
  } catch (e) {
    toast(e.message);
  }
}

function renderGames() {
  const tbody = $('games-table').querySelector('tbody');
  if (!state.games || !state.games.length) {
    tbody.innerHTML = '<tr><td colspan="8" class="empty-cell">还没有棋谱。输入野狐昵称导入，或上传 SGF 文件。</td></tr>';
    return;
  }
  tbody.innerHTML = state.games
    .map((g) => {
      const status =
        g.status === 'analyzed'
          ? '<span class="status ok">已分析</span>'
          : g.status === 'analyzing'
            ? '<span class="status busy">分析中</span>'
            : g.status === 'error'
              ? `<span class="status err" title="${esc(g.analysis_error || '')}">失败</span>`
              : '<span class="status">待分析</span>';
      const colorSel = `<select class="mini" data-action="color" data-id="${g.id}">
        <option value="" ${!g.user_color ? 'selected' : ''}>未指定</option>
        <option value="B" ${g.user_color === 'B' ? 'selected' : ''}>我执黑</option>
        <option value="W" ${g.user_color === 'W' ? 'selected' : ''}>我执白</option>
      </select>`;
      const title = [g.event, g.result].filter(Boolean).join(' · ');
      const engineName =
        g.analysis_engine === 'zhizi'
          ? '智子云'
          : g.analysis_engine === 'lz'
            ? 'LZ'
            : g.analysis_engine === 'local'
              ? '本地'
              : '';
      const metaParts = [];
      if (engineName) metaParts.push(engineName);
      if (g.analysis_weight) metaParts.push(g.analysis_weight);
      if (g.analysis_visits) metaParts.push(`${g.analysis_visits} visits`);
      const metaLine = metaParts.length
        ? `<div class="muted small" title="${esc(metaParts.join(' · '))}">${esc(metaParts.join(' · '))}</div>`
        : '';
      return `<tr>
        <td>${esc(g.date || '-')}</td>
        <td><div class="players">${esc(g.black || '黑')} <span class="vs">vs</span> ${esc(g.white || '白')}</div><div class="muted small">${esc(title)}</div></td>
        <td>${esc(g.result || '-')}</td>
        <td>${g.moves_count}</td>
        <td>${colorSel}</td>
        <td>${status}${g.has_analysis ? metaLine : ''}</td>
        <td>${g.puzzle_count}</td>
        <td class="actions">
          <button class="btn small" data-action="analyze" data-id="${g.id}">${g.status === 'analyzed' ? '重分析' : '分析'}</button>
          ${g.has_analysis ? `<button class="btn small ghost" data-action="puzzles" data-id="${g.id}">生成题目</button>` : ''}
          <button class="btn small danger" data-action="delete" data-id="${g.id}">删除</button>
        </td>
      </tr>`;
    })
    .join('');
}

function bindGames() {
  $('fox-import').addEventListener('click', async () => {
    const query = $('fox-query').value.trim();
    if (!query) return toast('请输入野狐昵称或 UID');
    const limit = parseInt($('fox-limit').value, 10) || 50;
    const autoAnalyze = $('fox-auto').checked;
    const btn = $('fox-import');
    const old = btn.textContent;
    btn.disabled = true;
    btn.textContent = '导入中…';
    try {
      const r = await api('/api/fox/import', { method: 'POST', body: { query, limit, autoAnalyze } });
      $('fox-info').textContent = `用户：${r.user.username}（UID ${r.user.uid}） · 列表 ${r.total} 局 · 新增 ${r.imported} · 跳过 ${r.skipped} · 失败 ${r.failed}${r.lastError ? ' · ' + r.lastError : ''}`;
      const pausedNote = autoAnalyze && state.paused && r.imported > 0 ? '（队列已暂停，请点“继续分析”）' : '';
      toast(`导入完成：新增 ${r.imported} 局${pausedNote}`);
      await loadGames();
    } catch (e) {
      toast(e.message);
    } finally {
      btn.disabled = false;
      btn.textContent = old;
    }
  });

  $('sgf-file').addEventListener('change', async (e) => {
    const files = Array.from(e.target.files || []);
    if (!files.length) return;
    let imported = 0;
    let analyzed = 0;
    let failed = 0;
    for (const f of files) {
      try {
        const text = await f.text();
        const r = await api('/api/games/upload', { method: 'POST', body: { name: f.name.replace(/\.sgf$/i, ''), sgf: text } });
        imported += r.imported;
        analyzed += r.analyzed || 0;
      } catch (err) {
        failed++;
        toast(`${f.name}: ${err.message}`);
      }
    }
    e.target.value = '';
    toast(`上传完成：${imported} 局${analyzed ? `（其中 ${analyzed} 局含 LZ 分析，已生成题目）` : ''}${failed ? `，${failed} 个文件失败` : ''}`);
    await loadGames();
  });

  $('sgf-paste-btn').addEventListener('click', async () => {
    const sgf = $('sgf-text').value.trim();
    if (!sgf) return toast('请先粘贴 SGF');
    try {
      const r = await api('/api/games/upload', { method: 'POST', body: { name: '粘贴的棋谱', sgf } });
      toast(`导入 ${r.imported} 局${r.analyzed ? `，其中 ${r.analyzed} 局含 LZ 分析并已出题` : ''}`);
      $('sgf-text').value = '';
      await loadGames();
    } catch (e) {
      toast(e.message);
    }
  });

  $('analyze-all').addEventListener('click', async () => {
    try {
      const r = await api('/api/analyze', { method: 'POST', body: { all: true } });
      toast(`已加入分析队列 ${r.queued} 局`);
      await loadGames();
    } catch (e) {
      toast(e.message);
    }
  });

  $('games-refresh').addEventListener('click', () => loadGames());

  $('analysis-toggle').addEventListener('click', async () => {
    try {
      if (state.paused) {
        await api('/api/analyze/resume', { method: 'POST' });
        toast('已继续分析');
      } else {
        await api('/api/analyze/pause', { method: 'POST' });
        toast('正在停止当前分析并暂停队列');
      }
      await pollStatus();
      if (state.view === 'games') await loadGames();
    } catch (e) {
      toast(e.message);
    }
  });

  $('games-table').addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-action]');
    if (!btn) return;
    const id = Number(btn.dataset.id);
    const action = btn.dataset.action;
    try {
      if (action === 'analyze') {
        btn.disabled = true;
        await api(`/api/games/${id}/analyze`, { method: 'POST' });
        toast('已加入分析队列');
        await loadGames();
      } else if (action === 'puzzles') {
        const r = await api(`/api/games/${id}/puzzles`, { method: 'POST' });
        toast(`生成 ${r.created} 题，合并 ${r.merged || 0} 题`);
        await loadGames();
      } else if (action === 'delete') {
        if (!confirm('删除这局棋谱及其生成的题目？')) return;
        await api(`/api/games/${id}`, { method: 'DELETE' });
        toast('已删除');
        await loadGames();
      }
    } catch (err) {
      toast(err.message);
    }
  });

  $('games-table').addEventListener('change', async (e) => {
    const sel = e.target.closest('select[data-action="color"]');
    if (!sel) return;
    const id = Number(sel.dataset.id);
    try {
      await api(`/api/games/${id}`, { method: 'PATCH', body: { user_color: sel.value } });
      toast(sel.value ? '已设置执子，并重新生成题目' : '已清除执子');
      await loadGames();
    } catch (err) {
      toast(err.message);
    }
  });
}

/* ------------------------------------------------------------------ */
/* 设置视图                                                            */
/* ------------------------------------------------------------------ */

function zhiziWeightValue() {
  const sel = $('set-zhizi-weight');
  if (!sel) return '11b768t';
  if (sel.value === '__custom__') return $('set-zhizi-weight-custom').value.trim() || '11b768t';
  return sel.value;
}

function syncZhiziWeightInput() {
  const sel = $('set-zhizi-weight');
  const wrap = $('set-zhizi-weight-custom-wrap');
  if (!sel || !wrap) return;
  wrap.style.display = sel.value === '__custom__' ? '' : 'none';
}

function renderZhiziStatus(z) {
  if (!z) return;
  const auth = $('zhizi-auth-status');
  const usage = $('zhizi-usage');
  if (auth) {
    const credential = z.hasCredentials
      ? `已保存凭据${z.account ? `（${z.account}）` : ''}`
      : '未保存凭据（请先登录）';
    auth.textContent = credential + (z.sessionActive ? ' · 云端会话已连接' : '');
  }
  if (usage) {
    const cap = Number(z.dailyCapYuan);
    const cost = Number(z.todayCost) || 0;
    const secs = Math.round(Number(z.todaySeconds) || 0);
    const parts = [
      `今日云端估算 ¥${cost.toFixed(2)} / 上限 ¥${(Number.isFinite(cap) ? cap : 5).toFixed(2)}`,
      `已连接 ${secs} 秒`
    ];
    if (z.capReached) parts.push('今日已达上限');
    usage.textContent = parts.join(' · ');
  }
}

function fillSettings() {
  const c = state.config;
  if (!c) return;
  $('set-katago-exe').value = c.katago.exe || '';
  $('set-katago-model').value = c.katago.model || '';
  $('set-katago-config').value = c.katago.config || '';
  $('set-visits').value = c.katago.visits;
  $('set-threads').value = c.katago.searchThreads;
  $('set-timeout').value = c.katago.timeoutSec;
  $('set-min-wr').value = +(c.puzzle.minWinrateLoss * 100).toFixed(1);
  $('set-min-score').value = c.puzzle.minScoreLoss;
  $('set-max-per-game').value = c.puzzle.maxPerGame;
  $('set-accept-wr').value = +(c.puzzle.acceptWinrateLoss * 100).toFixed(1);
  $('set-accept-score').value = c.puzzle.acceptScoreLoss;
  $('set-skip-hopeless').checked = !!c.puzzle.skipHopeless;
  $('set-new-per-day').value = c.training.newPerDay;
  $('set-review-limit').value = c.training.reviewLimit;
  $('set-fox-nick').value = c.fox.nickname || '';
  $('set-fox-uid').value = c.fox.uid || '';
  $('set-fox-aliases').value = (c.fox.aliases || []).join(', ');
  $('set-fox-proxy').value = c.fox.proxyUrl || '';
  $('set-engine-mode').value = c.engine?.mode === 'zhizi' ? 'zhizi' : 'local';
  updateEngineUi();
  if (state.systemInfo) {
    $('data-location-hint').textContent = `配置：${state.systemInfo.configPath} · 数据：${state.systemInfo.dataDir}`;
  }
  const z = c.zhizi || {};
  $('set-zhizi-visits').value = z.visits ?? 1000;
  $('set-zhizi-cap').value = z.dailyCapYuan ?? 5;
  const w = z.weight || '11b768t';
  if (w === '11b768t' || w === '28bnbt') {
    $('set-zhizi-weight').value = w;
    $('set-zhizi-weight-custom').value = '';
  } else {
    $('set-zhizi-weight').value = '__custom__';
    $('set-zhizi-weight-custom').value = w;
  }
  syncZhiziWeightInput();
}

function updateEngineUi() {
  const card = $('katago-card');
  if (!card) return;
  card.style.display = $('set-engine-mode').value === 'zhizi' ? 'none' : '';
}

function renderKataGoScanResult(r) {
  const box = $('katago-scan-result');
  if (!box) return;
  box.textContent = '';
  const summary = document.createElement('div');
  summary.textContent = `扫描目录：${r.root} · 找到 katago.exe ${r.exe.length} 个、模型 ${r.models.length} 个、配置文件 ${r.configs.length} 个`;
  box.appendChild(summary);
  const groups = [
    ['可执行文件', r.exe, 'set-katago-exe'],
    ['模型', r.models, 'set-katago-model'],
    ['配置文件', r.configs, 'set-katago-config']
  ];
  for (const [label, items, inputId] of groups) {
    if (!items || items.length <= 1) continue;
    const row = document.createElement('div');
    row.className = 'row';
    row.style.marginTop = '6px';
    const lab = document.createElement('span');
    lab.className = 'muted small';
    lab.textContent = `选择${label}：`;
    const sel = document.createElement('select');
    sel.className = 'mini';
    for (const item of items) {
      const opt = document.createElement('option');
      opt.value = item;
      opt.textContent = item;
      sel.appendChild(opt);
    }
    if (items.includes($(inputId).value)) sel.value = $(inputId).value;
    sel.addEventListener('change', () => {
      $(inputId).value = sel.value;
    });
    row.appendChild(lab);
    row.appendChild(sel);
    box.appendChild(row);
  }
  if (r.warnings && r.warnings.length) {
    const warn = document.createElement('div');
    warn.textContent = '提示：' + r.warnings.join('；');
    box.appendChild(warn);
  }
  const note = document.createElement('div');
  note.textContent = '已把最匹配的路径填入上面输入框；确认后请点“保存设置”。';
  box.appendChild(note);
}

function bindSettings() {
  $('set-engine-mode').addEventListener('change', updateEngineUi);

  $('export-backup').addEventListener('click', async () => {
    try {
      const data = await api('/api/backup/export');
      const blob = new Blob([JSON.stringify(data)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `go-blunder-trainer-backup-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
      $('backup-result').textContent = '已导出备份文件。';
      toast('已导出备份');
    } catch (e) {
      toast(e.message);
    }
  });

  $('import-backup').addEventListener('change', async (e) => {
    const f = e.target.files && e.target.files[0];
    if (!f) return;
    if (!confirm('导入备份会覆盖当前浏览器中的所有棋谱、题目、复习记录和设置，确定继续？')) {
      e.target.value = '';
      return;
    }
    try {
      const text = await f.text();
      const data = JSON.parse(text);
      await api('/api/backup/import', { method: 'POST', body: data });
      $('backup-result').textContent = '导入成功，页面即将刷新…';
      toast('导入成功，页面即将刷新');
      setTimeout(() => location.reload(), 800);
    } catch (err) {
      toast(err.message);
    } finally {
      e.target.value = '';
    }
  });

  $('katago-scan').addEventListener('click', async () => {
    const btn = $('katago-scan');
    const box = $('katago-scan-result');
    let scanPath = $('set-katago-scan-path').value.trim();
    if (!scanPath) scanPath = $('set-katago-exe').value.trim();
    if (!scanPath) {
      toast('请填写 KataGo 安装目录或 katago.exe 路径');
      return;
    }
    const old = btn.textContent;
    btn.disabled = true;
    btn.textContent = '扫描中…';
    try {
      const r = await api('/api/katago/scan', { method: 'POST', body: { path: scanPath } });
      if (r.recommended?.exe) $('set-katago-exe').value = r.recommended.exe;
      if (r.recommended?.model) $('set-katago-model').value = r.recommended.model;
      if (r.recommended?.config) $('set-katago-config').value = r.recommended.config;
      renderKataGoScanResult(r);
      toast('扫描完成，已自动填入路径');
    } catch (e) {
      if (box) box.textContent = '扫描失败：' + e.message;
      toast(e.message);
    } finally {
      btn.disabled = false;
      btn.textContent = old;
    }
  });

  $('save-settings').addEventListener('click', async () => {
    const body = {
      engine: {
        mode: $('set-engine-mode').value === 'zhizi' ? 'zhizi' : 'local'
      },
      katago: {
        exe: $('set-katago-exe').value.trim(),
        model: $('set-katago-model').value.trim(),
        config: $('set-katago-config').value.trim(),
        visits: Number($('set-visits').value),
        searchThreads: Number($('set-threads').value),
        timeoutSec: Number($('set-timeout').value)
      },
      puzzle: {
        minWinrateLoss: Number($('set-min-wr').value) / 100,
        minScoreLoss: Number($('set-min-score').value),
        maxPerGame: Number($('set-max-per-game').value),
        acceptWinrateLoss: Number($('set-accept-wr').value) / 100,
        acceptScoreLoss: Number($('set-accept-score').value),
        skipHopeless: $('set-skip-hopeless').checked
      },
      training: {
        newPerDay: Number($('set-new-per-day').value),
        reviewLimit: Number($('set-review-limit').value)
      },
      fox: {
        nickname: $('set-fox-nick').value.trim(),
        uid: $('set-fox-uid').value.trim(),
        aliases: $('set-fox-aliases').value.split(/[,，]/).map((s) => s.trim()).filter(Boolean),
        proxyUrl: $('set-fox-proxy').value.trim()
      },
      zhizi: {
        weight: zhiziWeightValue(),
        visits: Number($('set-zhizi-visits').value),
        dailyCapYuan: Number($('set-zhizi-cap').value)
      }
    };
    try {
      state.config = await api('/api/config', { method: 'PUT', body });
      toast('设置已保存');
      fillSettings();
      await pollStatus();
    } catch (e) {
      toast(e.message);
    }
  });

  $('test-engine').addEventListener('click', async () => {
    const el = $('engine-test-result');
    el.textContent = '测试中（首次加载模型可能需要几十秒）…';
    try {
      const r = await api('/api/engine/test', { method: 'POST' });
      el.textContent = r.ok ? `✓ 引擎可用，耗时 ${(r.ms / 1000).toFixed(1)} 秒，首选 ${r.best}` : `✗ ${r.error}`;
    } catch (e) {
      el.textContent = '✗ ' + e.message;
    }
  });

  $('set-zhizi-weight').addEventListener('change', syncZhiziWeightInput);

  $('zhizi-login').addEventListener('click', async () => {
    const account = $('set-zhizi-account').value.trim();
    const password = $('set-zhizi-password').value;
    if (!account || !password) return toast('请输入智子云账号和密码');
    const btn = $('zhizi-login');
    const old = btn.textContent;
    btn.disabled = true;
    btn.textContent = '登录中…';
    try {
      const r = await api('/api/zhizi/login', { method: 'POST', body: { account, password } });
      $('set-zhizi-account').value = '';
      $('set-zhizi-password').value = '';
      renderZhiziStatus(r.zhizi);
      toast('智子云登录成功，凭据已加密保存');
    } catch (e) {
      toast(e.message);
    } finally {
      btn.disabled = false;
      btn.textContent = old;
    }
  });

  $('zhizi-logout').addEventListener('click', async () => {
    if (!confirm('退出并清除本机保存的智子云账号、密码和 token？')) return;
    try {
      const r = await api('/api/zhizi/logout', { method: 'POST' });
      renderZhiziStatus(r.zhizi);
      toast('已清除智子云凭据');
    } catch (e) {
      toast(e.message);
    }
  });

  $('zhizi-test').addEventListener('click', async () => {
    const el = $('zhizi-test-result');
    el.textContent = '测试中（会建立云端会话随后立即断开，按秒计费）…';
    try {
      const r = await api('/api/zhizi/test', { method: 'POST' });
      if (r.ok) {
        el.textContent = `✓ 云端可用，耗时 ${(r.ms / 1000).toFixed(1)} 秒，权重 ${r.weight}${r.version ? '，GTP ' + r.version : ''}`;
      } else {
        el.textContent = '✗ ' + (r.error || '云端不可用');
      }
    } catch (e) {
      el.textContent = '✗ ' + e.message;
    }
    try {
      renderZhiziStatus(await api('/api/zhizi/status'));
    } catch {
      /* ignore */
    }
  });
}

/* ------------------------------------------------------------------ */
/* 视图切换与后台状态轮询                                              */
/* ------------------------------------------------------------------ */

function switchView(name) {
  const changed = state.view !== name;
  document.querySelectorAll('.view').forEach((v) => v.classList.toggle('active', v.id === 'view-' + name));
  document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b.dataset.view === name));
  state.view = name;
  if (location.hash !== '#' + name) history.replaceState(null, '', '#' + name);
  if (name === 'library') loadLibrary(true);
  else if (name === 'games') loadGames();
  else if (name === 'settings') fillSettings();
  else if (name === 'train') {
    requestAnimationFrame(() => state.board && state.board.draw());
    if (changed && !state.current && state.mode === 'train') loadPlan();
  }
}

function bindNav() {
  document.querySelectorAll('.tab').forEach((b) => {
    b.addEventListener('click', () => switchView(b.dataset.view));
  });
}

async function pollStatus() {
  try {
    const s = await api('/api/status');
    state.paused = !!s.paused;
    const pill = $('engine-pill');
    const toggle = $('analysis-toggle');
    const modeLabel = s.engineMode === 'zhizi' ? '智子云' : '本地';
    if (s.paused) {
      pill.textContent = `${modeLabel} · 已暂停 · 待分析 ${s.pending}`;
      pill.className = 'engine-pill paused';
      pill.title = s.lastError || '';
      $('analysis-box').classList.remove('hidden');
      toggle.textContent = '继续分析';
      toggle.disabled = false;
      $('analysis-text').textContent = s.running
        ? `正在停止当前分析…（待分析 ${s.pending} 局）`
        : `已暂停分析，剩余 ${s.pending} 局待分析`;
      if (!s.running) $('analysis-bar').style.width = '0%';
    } else if (s.running && s.current) {
      const p = s.current;
      const pct = p.total ? Math.round((p.progress / p.total) * 100) : 0;
      pill.textContent = `${modeLabel} · 分析中 ${p.progress}/${p.total} · 待分析 ${s.pending}`;
      pill.className = 'engine-pill busy';
      $('analysis-box').classList.remove('hidden');
      toggle.textContent = '停止分析';
      toggle.disabled = false;
      $('analysis-text').textContent = `正在分析：${p.label}（${pct}%）${s.pending ? `，队列还有 ${s.pending} 局` : ''}`;
      $('analysis-bar').style.width = pct + '%';
    } else if (s.running) {
      pill.textContent = `${modeLabel} · 分析中 · 待分析 ${s.pending}`;
      pill.className = 'engine-pill busy';
      $('analysis-box').classList.remove('hidden');
      toggle.textContent = '停止分析';
      toggle.disabled = false;
      $('analysis-text').textContent = `正在准备下一局，待分析 ${s.pending} 局`;
    } else {
      pill.textContent = `${modeLabel} · ${s.pending ? `空闲 · 待分析 ${s.pending}` : '空闲'}`;
      pill.className = 'engine-pill';
      pill.title =
        s.lastError ||
        (s.engineMode === 'zhizi' && s.zhizi
          ? `今日云端估算 ¥${Number(s.zhizi.todayCost).toFixed(2)} / 上限 ¥${Number(s.zhizi.dailyCapYuan).toFixed(2)}`
          : '');
      $('analysis-box').classList.add('hidden');
    }
    if (state.view === 'settings' && s.zhizi) renderZhiziStatus(s.zhizi);
    if (state.wasRunning && !s.running) {
      if (state.view === 'games') loadGames();
      if (state.view === 'library') loadLibrary(true);
      if (state.view === 'train' && !state.current && state.mode === 'train') loadPlan();
      refreshCountsOnly();
      if (s.lastError) toast('分析出错：' + s.lastError);
    }
    state.wasRunning = s.running;
  } catch {
    /* ignore */
  }
}

async function init() {
  state.config = await api('/api/config');
  try {
    state.hintLetters = localStorage.getItem('gbt-letter-hints') !== '0';
  } catch {
    /* ignore */
  }
  const hintChk = $('chk-letter-hint');
  if (hintChk) hintChk.checked = state.hintLetters;
  try {
    state.systemInfo = await api('/api/system/info');
  } catch {
    /* 旧版服务端可能没有该接口 */
  }
  state.board = new GoBoardView($('board'));
  state.board.onClick = onBoardClick;
  bindNav();
  bindTrain();
  bindLibrary();
  bindGames();
  bindSettings();
  window.addEventListener('hashchange', () => {
    const n = location.hash.slice(1);
    if (['train', 'library', 'games', 'settings'].includes(n) && n !== state.view) switchView(n);
  });
  const initial = (location.hash || '#train').slice(1);
  switchView(['train', 'library', 'games', 'settings'].includes(initial) ? initial : 'train');
  await pollStatus();
  setInterval(pollStatus, 1500);
}

init().catch((e) => {
  document.body.insertAdjacentHTML('beforeend', `<pre style="color:#b3261e;padding:20px">初始化失败：${esc(e.message)}</pre>`);
});
