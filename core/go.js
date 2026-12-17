// 围棋基础规则与坐标转换（后端使用）

export const GTP_COLS = 'ABCDEFGHJKLMNOPQRST';

export function colorToNum(c) {
  if (c === 1 || c === 'B' || c === 'b' || c === 'black') return 1;
  if (c === 2 || c === 'W' || c === 'w' || c === 'white') return 2;
  return 0;
}

export function numToColor(n) {
  return n === 1 ? 'B' : n === 2 ? 'W' : '';
}

/** GTP 坐标（如 Q16）→ 内部坐标（x 从左到右，y 从上到下，0 起） */
export function gtpToXY(s, size) {
  if (!s || String(s).toLowerCase() === 'pass') return null;
  const str = String(s).trim().toUpperCase();
  const x = GTP_COLS.indexOf(str[0]);
  const num = parseInt(str.slice(1), 10);
  const y = size - num;
  if (x < 0 || x >= size || !Number.isFinite(y) || y < 0 || y >= size) {
    throw new Error(`无效坐标: ${s}`);
  }
  return { x, y };
}

export function xyToGtp(x, y, size) {
  return GTP_COLS[x] + String(size - y);
}

export function normalizeGtp(s, size) {
  if (!s || String(s).toLowerCase() === 'pass') return 'pass';
  const xy = gtpToXY(s, size);
  return xyToGtp(xy.x, xy.y, size);
}

/** SGF 坐标（如 qd）→ 内部坐标；空值或 tt 视为停一手 */
export function sgfToXY(s, size) {
  if (!s || s === 'tt' || s === 'TT') return null;
  const x = s.charCodeAt(0) - 97;
  const y = s.charCodeAt(1) - 97;
  if (!(x >= 0 && x < size && y >= 0 && y < size)) return null;
  return { x, y };
}

export class Board {
  constructor(size = 19) {
    this.size = size;
    this.grid = new Uint8Array(size * size);
    this.ko = null;
    this.last = null;
  }

  clone() {
    const b = new Board(this.size);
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
    if (x === null || x === undefined) return true; // 停一手
    if (!(x >= 0 && y >= 0 && x < this.size && y < this.size)) return false;
    if (this.grid[y * this.size + x]) return false;
    if (this.ko && this.ko.x === x && this.ko.y === y) return false;
    const b = this.clone();
    return b.play(color, x, y, { ignoreKo: true }).ok;
  }

  play(color, x, y, opts = {}) {
    if (x === null || x === undefined || x === -1) {
      this.ko = null;
      this.last = { color, x: null, y: null };
      return { ok: true, captured: [], pass: true };
    }
    const size = this.size;
    if (!(x >= 0 && y >= 0 && x < size && y < size)) return { ok: false, reason: 'out-of-bounds' };
    const idx = y * size + x;
    if (this.grid[idx]) return { ok: false, reason: 'occupied' };
    if (!opts.ignoreKo && this.ko && this.ko.x === x && this.ko.y === y) return { ok: false, reason: 'ko' };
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
    return { ok: true, captured: captured.map((ci) => ({ x: ci % size, y: Math.floor(ci / size) })) };
  }

  /** 局面哈希串：棋盘 + 轮到谁 + 劫 */
  key(side) {
    let s = '';
    for (let i = 0; i < this.grid.length; i++) s += this.grid[i];
    return s + '|' + side + '|' + (this.ko ? this.ko.x + ',' + this.ko.y : '-');
  }
}
