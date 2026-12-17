// 解析 LZ（Lizzie / LizzieYzy）写入 SGF 的分析数据：根节点 LZOP[...]、每手节点 LZ[...]。
// 输出结构与本地 KataGo analysis 模式一致：analysis[turn] = { wr, sl, cp, mi }，
// 其中 turn=0 为初始局面，turn=i 为第 i 手落子之后的局面（行棋方视角）。
//
// LZ 值的格式（实测 Lizzie 2.5.x / 智子云）：
//   [引擎名] <对手胜率%> <visits> <行棋方目差> <不确定度>
//   move Q16 visits 649 winrate 3761 prior 1102 scoreMean -1.03 pv Q16 D4 ...
//   info move Q4 visits 649 winrate 3761 ... pv ... info move ...
// 其中候选着法按优劣排列，winrate 是 0-10000（或更老的 0-100 / 0-1 量纲），
// 视角与 LZ 一致：候选的 winrate/scoreMean 是当前行棋方视角；头部前 4 个数字里的
// 第一个是「对手」胜率百分比，第三个是行棋方目差。

import { tokenizeSgf } from './sgf.js';

function parseNumberToken(t, allowK = false) {
  if (t === undefined) return NaN;
  if (allowK) {
    const m = /^(-?[\d.]+)k$/i.exec(t);
    if (m) return Number(m[1]) * 1000;
  }
  return Number(t);
}

function parseLzValue(value) {
  if (!value) return null;
  const text = String(value).replace(/\r/g, '');
  const blocks = text.split(/\s+info\s+/);
  const raws = [];
  let headerTokens = null;

  for (let bi = 0; bi < blocks.length; bi++) {
    const toks = blocks[bi].trim().split(/\s+/).filter(Boolean);
    // 找到候选块的起点 "move <coordinate>"；第一块前面是头部
    let mi = -1;
    for (let j = 0; j + 1 < toks.length; j++) {
      if (toks[j] === 'move' && /^(pass|[a-t]\d{1,2})$/i.test(toks[j + 1])) {
        mi = j;
        break;
      }
    }
    if (mi < 0) continue;
    if (headerTokens === null) headerTokens = toks.slice(0, mi);

    const m = toks[mi + 1].toUpperCase();
    const c = { m: m === 'PASS' ? 'pass' : m, pv: [] };
    let k = mi + 2;
    while (k < toks.length) {
      const key = toks[k];
      if (key === 'pv') {
        c.pv = toks.slice(k + 1);
        break;
      }
      const val = toks[k + 1];
      if (val === undefined) break;
      if (key === 'visits' || key === 'edgeVisits' || key === 'order') c[key] = Number.parseInt(val, 10);
      else if (key === 'winrate') c.rawWinrate = Number(val);
      else if (key === 'scoreMean' || key === 'scoreLead') c.sl = Number(val);
      else if (key === 'prior') c.prior = Number(val);
      k += 2;
    }
    if (Number.isFinite(c.rawWinrate)) raws.push(c);
  }
  if (!raws.length) return null;

  let sideWr = null;
  let sideSl = null;
  let engine = null;
  let visits = null;

  if (headerTokens && headerTokens.length >= 4) {
    const tail = headerTokens.slice(-4);
    const oppPct = parseNumberToken(tail[0]);
    const v = parseNumberToken(tail[1], true);
    const sl = parseNumberToken(tail[2]);
    const unc = parseNumberToken(tail[3]);
    if (Number.isFinite(oppPct) && oppPct >= 0 && oppPct <= 100 && Number.isFinite(sl) && Number.isFinite(unc)) {
      sideWr = 1 - oppPct / 100;
      sideSl = sl;
      visits = Number.isFinite(v) ? Math.round(v) : null;
      const label = headerTokens.slice(0, -4).join(' ').trim();
      engine = label || null;
    }
  }

  const rawBest = Math.max(...raws.map((c) => c.rawWinrate));
  let divisor = 10000;
  if (sideWr !== null && sideWr > 0.0005 && rawBest > 0) {
    const ratio = rawBest / sideWr;
    divisor = ratio > 1000 ? 10000 : ratio > 10 ? 100 : 1;
  } else {
    divisor = rawBest > 1 ? 10000 : 1;
  }
  if (raws.some((c) => c.rawWinrate / divisor > 1)) divisor = 10000;

  const mi = raws.map((c, i) => ({
    m: c.m,
    wr: c.rawWinrate / divisor,
    sl: Number.isFinite(c.sl) ? c.sl : 0,
    v: Number.isFinite(c.visits) ? c.visits : Number.isFinite(c.edgeVisits) ? c.edgeVisits : 0,
    o: Number.isFinite(c.order) ? c.order : i,
    pv: (c.pv || []).slice(0, 15)
  }));

  if (sideWr === null) sideWr = mi[0]?.wr ?? null;
  if (sideSl === null) sideSl = mi[0]?.sl ?? null;

  return { wr: sideWr, sl: sideSl, mi, engine, visits };
}

function parseSgfTrees(sgfText) {
  const tokens = tokenizeSgf(sgfText);
  let pos = 0;
  const expect = (t) => {
    if (tokens[pos]?.t !== t) throw new Error(`SGF 格式错误：缺少 ${t}`);
    pos++;
  };
  function readNodes() {
    const nodes = [];
    while (tokens[pos]?.t === ';') {
      pos++;
      const props = {};
      while (tokens[pos]?.t === 'prop') {
        const { ident, values } = tokens[pos];
        (props[ident] ||= []).push(...values);
        pos++;
      }
      nodes.push(props);
    }
    return nodes;
  }
  function parseTree() {
    expect('(');
    const nodes = readNodes();
    const children = [];
    while (tokens[pos]?.t === '(') children.push(parseTree());
    expect(')');
    return { nodes, children };
  }
  const trees = [];
  while (pos < tokens.length) {
    if (tokens[pos]?.t !== '(') {
      pos++;
      continue;
    }
    trees.push(parseTree());
  }
  return trees;
}

function analyzeTree(tree) {
  const mainline = [...tree.nodes];
  let cur = tree;
  while (cur.children.length) {
    cur = cur.children[0];
    mainline.push(...cur.nodes);
  }
  if (!mainline.length) return null;

  const root = mainline[0];
  const moveColors = [];
  for (const node of mainline) {
    for (const color of ['B', 'W']) {
      if (node[color] && node[color].length) moveColors.push(color);
    }
  }
  const initialPlayer =
    root.PL?.[0] === 'W' ? 'W' : root.PL?.[0] === 'B' ? 'B' : moveColors[0] || 'B';

  const analysis = new Array(moveColors.length + 1).fill(null);
  let engine = null;
  let visits = null;
  let turn = 0;

  for (const node of mainline) {
    const movesHere =
      (node.B && node.B.length ? 1 : 0) + (node.W && node.W.length ? 1 : 0);
    const nextTurn = turn + movesHere;
    const raw = node.LZ?.[0] ?? node.LZOP?.[0];
    if (raw) {
      const parsed = parseLzValue(raw);
      if (parsed) {
        const cp =
          nextTurn === 0
            ? initialPlayer
            : moveColors[nextTurn - 1] === 'B'
              ? 'W'
              : 'B';
        analysis[nextTurn] = { t: nextTurn, wr: parsed.wr, sl: parsed.sl, cp, mi: parsed.mi };
        if (!engine && parsed.engine) engine = parsed.engine;
        if (Number.isFinite(parsed.visits)) visits = Math.max(visits ?? 0, parsed.visits);
      }
    }
    turn = nextTurn;
  }

  return {
    analysis,
    engine,
    visits,
    moveCount: moveColors.length,
    coverage: analysis.filter((a) => a && a.mi && a.mi.length).length
  };
}

/**
 * 解析一个 SGF 文本（可能是多局集合），返回与顶层树顺序对应的 LZ 分析信息数组。
 * 没有 LZ 数据的对局返回 { analysis: null, coverage: 0 }。
 */
export function parseLzCollection(sgfText) {
  if (typeof sgfText !== 'string' || !sgfText.trim()) return [];
  const trees = parseSgfTrees(sgfText);
  return trees.map((tree) => {
    try {
      return analyzeTree(tree) || { analysis: null, engine: null, visits: null, moveCount: 0, coverage: 0 };
    } catch {
      return { analysis: null, engine: null, visits: null, moveCount: 0, coverage: 0 };
    }
  });
}
