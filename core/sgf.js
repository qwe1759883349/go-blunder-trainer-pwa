// 轻量 SGF 解析：只取主线（第一个分支），支持 AB/AW 让子、停一手、常见元数据

import { sgfToXY, xyToGtp } from './go.js';

export function tokenizeSgf(text) {
  const tokens = [];
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i];
    if (c === '(' || c === ')' || c === ';') {
      tokens.push({ t: c });
      i++;
      continue;
    }
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (/[A-Za-z]/.test(c)) {
      const start = i;
      while (i < n && /[A-Za-z]/.test(text[i])) i++;
      const ident = text.slice(start, i).toUpperCase();
      const values = [];
      while (i < n && text[i] === '[') {
        i++;
        let val = '';
        while (i < n) {
          const ch = text[i];
          if (ch === '\\') {
            const nx = text[i + 1];
            if (nx === undefined) {
              i++;
              break;
            }
            if (nx === '\n' || nx === '\r') {
              i += 2;
              continue;
            }
            val += nx;
            i += 2;
            continue;
          }
          if (ch === ']') {
            i++;
            break;
          }
          val += ch;
          i++;
        }
        values.push(val);
      }
      tokens.push({ t: 'prop', ident, values });
      continue;
    }
    i++;
  }
  return tokens;
}

function parseTree(tokens, pos) {
  if (tokens[pos]?.t !== '(') throw new Error('SGF 格式错误：缺少 (');
  pos++;
  const nodes = [];
  while (pos < tokens.length && tokens[pos].t === ';') {
    pos++;
    const props = {};
    while (pos < tokens.length && tokens[pos].t === 'prop') {
      const { ident, values } = tokens[pos];
      if (!props[ident]) props[ident] = [];
      props[ident].push(...values);
      pos++;
    }
    nodes.push(props);
  }
  const children = [];
  while (pos < tokens.length && tokens[pos].t === '(') {
    const [child, np] = parseTree(tokens, pos);
    children.push(child);
    pos = np;
  }
  if (tokens[pos]?.t === ')') pos++;
  return [{ nodes, children }, pos];
}

function mainLine(tree) {
  const nodes = [...tree.nodes];
  let cur = tree;
  while (cur.children && cur.children.length) {
    cur = cur.children[0];
    nodes.push(...cur.nodes);
  }
  return nodes;
}

export function mapRules(ru) {
  const r = String(ru || '').toLowerCase();
  if (r.includes('japanese') || r.includes('日本')) return 'japanese';
  if (r.includes('korean') || r.includes('韩国')) return 'korean';
  if (r.includes('aga')) return 'aga';
  if (r.includes('new zealand')) return 'new-zealand';
  if (r.includes('tromp')) return 'tromp-taylor';
  return 'chinese';
}

/**
 * 野狐 SGF 的贴目写法：中国规则 3.75 子写作 KM[375]，日韩 6.5 目写作 KM[650]。
 * 普通 SGF 则直接是 KM[7.5]。这里做兼容转换。
 */
export function normalizeKomi(raw, rulesRaw) {
  let km = Number(raw);
  if (!Number.isFinite(km)) return 7.5;
  const r = String(rulesRaw || '').toLowerCase();
  if (Math.abs(km) >= 100) {
    if (r.includes('chinese') || r.includes('中国')) return km / 50;
    return km / 100;
  }
  return km;
}

function treeToGame(tree) {
  const nodes = mainLine(tree);
  if (!nodes.length) return null;
  const root = nodes[0];
  const get = (key) => (root[key] && root[key][0]) || '';

  const size = parseInt(String(get('SZ') || '19').split(',')[0], 10) || 19;
  const komiRaw = get('KM');
  const rulesRaw = get('RU');
  const rules = mapRules(rulesRaw);
  const komi = normalizeKomi(komiRaw, rulesRaw);

  const initialStones = [];
  const moves = [];
  let seenMove = false;

  for (const node of nodes) {
    if (!seenMove) {
      for (const v of node.AB || []) {
        const xy = sgfToXY(v, size);
        if (xy) initialStones.push({ color: 'B', ...xy, gtp: xyToGtp(xy.x, xy.y, size) });
      }
      for (const v of node.AW || []) {
        const xy = sgfToXY(v, size);
        if (xy) initialStones.push({ color: 'W', ...xy, gtp: xyToGtp(xy.x, xy.y, size) });
      }
    }
    for (const color of ['B', 'W']) {
      if (node[color] && node[color].length) {
        const v = node[color][0];
        seenMove = true;
        const xy = sgfToXY(v, size);
        if (xy) moves.push({ color, x: xy.x, y: xy.y, gtp: xyToGtp(xy.x, xy.y, size), pass: false });
        else moves.push({ color, x: null, y: null, gtp: 'pass', pass: true });
      }
    }
  }

  const meta = {
    PB: get('PB'),
    PW: get('PW'),
    BR: get('BR'),
    WR: get('WR'),
    RE: get('RE'),
    DT: get('DT'),
    GN: get('GN'),
    HA: get('HA'),
    PL: get('PL'),
    EV: get('EV')
  };
  const initialPlayer = meta.PL === 'W' ? 'W' : meta.PL === 'B' ? 'B' : moves[0]?.color || 'B';

  return {
    size,
    komi,
    rules,
    rulesRaw,
    komiRaw,
    initialStones,
    moves,
    meta,
    initialPlayer
  };
}

export function parseSgfCollection(text) {
  if (typeof text !== 'string' || !text.trim()) throw new Error('SGF 内容为空');
  const tokens = tokenizeSgf(text);
  const trees = [];
  let pos = 0;
  while (pos < tokens.length) {
    if (tokens[pos].t !== '(') {
      pos++;
      continue;
    }
    const [tree, np] = parseTree(tokens, pos);
    trees.push(tree);
    pos = np;
  }
  return trees.map(treeToGame).filter(Boolean);
}

export function parseSgf(text) {
  const games = parseSgfCollection(text);
  if (!games.length) throw new Error('未找到有效棋谱');
  return games[0];
}

function sgfCoord(x, y) {
  return String.fromCharCode(97 + x) + String.fromCharCode(97 + y);
}

/** 把解析后的主线重新序列化为干净的单局 SGF（不含分支/解说），用于落库与 KataGo 查询 */
export function gameToSgf(g) {
  const esc = (s) => String(s ?? '').replace(/\\/g, '\\\\').replace(/\]/g, '\\]');
  const root = ['GM[1]', 'FF[4]', 'CA[UTF-8]', `SZ[${g.size}]`, `KM[${g.komi}]`, `RU[${g.rulesRaw || g.rules}]`];
  for (const key of ['PB', 'PW', 'BR', 'WR', 'RE', 'DT', 'GN']) {
    const v = g.meta?.[key];
    if (v) root.push(`${key}[${esc(v)}]`);
  }
  const setup = g.initialStones || [];
  const ab = setup.filter((s) => s.color === 'B').map((s) => `[${sgfCoord(s.x, s.y)}]`).join('');
  const aw = setup.filter((s) => s.color === 'W').map((s) => `[${sgfCoord(s.x, s.y)}]`).join('');
  if (ab) root.push('AB' + ab);
  if (aw) root.push('AW' + aw);
  if (g.meta?.PL === 'B' || g.meta?.PL === 'W') root.push(`PL[${g.meta.PL}]`);
  let out = '(;' + root.join('');
  for (const m of g.moves) {
    out += `;${m.color}[${m.pass ? '' : sgfCoord(m.x, m.y)}]`;
  }
  out += ')';
  return out;
}
