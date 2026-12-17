// 从棋谱分析结果中识别“恶手”，生成题目并去重入库

import { Board, colorToNum, gtpToXY } from './go.js';
import { parseSgf } from './sgf.js';
import { sha1Hex } from './sha1.js';

const round = (v, d = 4) => (typeof v === 'number' && Number.isFinite(v) ? Number(v.toFixed(d)) : 0);

function evaluateCandidate({ parsed, mv, i, key, aBefore, aAfter, setupPairs, pcfg }) {
  const mover = mv.color;
  const best = aBefore.mi[0];
  if (!best) return null;
  if (best.m === 'pass') return null;
  // 只信任“轮到该方”的局面
  if (aBefore.cp && aBefore.cp !== mover) return null;

  const playedInfo = aBefore.mi.find((m) => m.m === mv.gtp);
  if (playedInfo && playedInfo.m === best.m) return null;
  if (!Number.isFinite(aBefore.wr) || !Number.isFinite(aBefore.sl) || !aAfter || !Number.isFinite(aAfter.wr) || !Number.isFinite(aAfter.sl)) {
    return null;
  }

  // 对齐 LZ 鹰眼「差异手」口径：用落子前后的局面（根节点）评估差，而不是候选着法列表里
  // 实战着与首选着的差。aBefore 与 aAfter 的 wr/sl 都是「当前行棋方」视角，
  // 落子后行棋方交换，因此先把 aAfter 取负/取补回到落子方视角。
  const bestWr = best.wr;
  const bestSl = best.sl;
  const beforeWr = aBefore.wr;
  const playedWr = 1 - aAfter.wr;
  const playedSl = -(aAfter.sl);

  const lossWr = Math.max(0, beforeWr - playedWr);
  const lossSl = Math.max(0, aBefore.sl - playedSl);

  if (lossWr <= 0 && lossSl <= 0) return null;
  // 损失在“可接受答案”容差内：这手棋仍算正确，不应出成错题
  if (lossWr <= pcfg.acceptWinrateLoss && lossSl <= pcfg.acceptScoreLoss) return null;
  if (lossWr < pcfg.minWinrateLoss && lossSl < pcfg.minScoreLoss) return null;
  if (pcfg.skipHopeless && beforeWr < 0.05) return null;

  let severity = 'inaccuracy';
  if (lossWr >= 0.15 || lossSl >= 5) severity = 'blunder';
  else if (lossWr >= 0.08 || lossSl >= 2) severity = 'mistake';

  // 可接受答案：与 AI 首选在容差内的候选着法
  const answers = [];
  const seen = new Set();
  const add = (m) => {
    if (m && !seen.has(m)) {
      seen.add(m);
      answers.push(m);
    }
  };
  add(best.m);
  for (const m of aBefore.mi) {
    if (answers.length >= 5) break;
    // 实战着本身不能出现在可接受答案里
    if (m.m === mv.gtp) continue;
    if (m.v < Math.max(8, best.v * 0.1)) continue;
    if (bestWr - m.wr <= pcfg.acceptWinrateLoss && bestSl - m.sl <= pcfg.acceptScoreLoss) add(m.m);
  }

  const pv = (best.pv && best.pv.length ? best.pv : [best.m]).slice(0, 15);
  if (pv[0] !== best.m) pv.unshift(best.m);

  const moveNumber = i + 1;
  const phase = moveNumber <= 50 ? '布局' : moveNumber <= 200 ? '中盘' : '官子';
  const tags = [phase, severity === 'blunder' ? '恶手' : severity === 'mistake' ? '失误' : '小错'];
  if (beforeWr >= 0.5 && playedWr < 0.5) tags.push('痛失好局');

  const xy = gtpToXY(best.m, parsed.size);
  if (xy) {
    const edgeX = Math.min(xy.x, parsed.size - 1 - xy.x);
    const edgeY = Math.min(xy.y, parsed.size - 1 - xy.y);
    if (edgeX <= 3 && edgeY <= 3) tags.push('角部');
    else if (edgeX <= 3 || edgeY <= 3) tags.push('边上');
    else tags.push('中腹');
  }

  let difficulty = 2;
  if (answers.length <= 1) difficulty++;
  if (phase === '中盘') difficulty++;
  if (lossSl >= 8) difficulty--;
  if (moveNumber <= 40) difficulty--;
  difficulty = Math.max(1, Math.min(5, difficulty));

  return {
    key,
    side: mover,
    size: parsed.size,
    komi: parsed.komi,
    rules: parsed.rules,
    setup: setupPairs,
    prefix: parsed.moves.slice(0, i).map((m) => [m.color, m.gtp]),
    best_move: best.m,
    answers,
    pv,
    played_move: mv.gtp,
    loss_wr: round(lossWr),
    loss_score: round(lossSl, 2),
    winrate_before: round(beforeWr),
    winrate_after: round(playedWr),
    score_before: round(aBefore.sl, 2),
    score_after: round(playedSl, 2),
    severity,
    phase,
    tags,
    difficulty,
    move_number: moveNumber
  };
}

/** 移除某局对题目的引用：仍被其他对局引用的题目保留，孤题删除 */
export function detachGameSources(db, gameId) {
  const rows = db.prepare('SELECT id FROM puzzles WHERE game_id=?').all(gameId);
  for (const p of rows) {
    const alt = db
      .prepare('SELECT game_id FROM puzzle_sources WHERE puzzle_id=? AND game_id != ? LIMIT 1')
      .get(p.id, gameId);
    if (alt) db.prepare('UPDATE puzzles SET game_id=? WHERE id=?').run(alt.game_id, p.id);
  }
  db.prepare('DELETE FROM puzzle_sources WHERE game_id=?').run(gameId);
  db.prepare('DELETE FROM puzzles WHERE NOT EXISTS (SELECT 1 FROM puzzle_sources ps WHERE ps.puzzle_id = puzzles.id)').run();
}

/** 从已存的分析结果重新生成某局题目（会先清掉该局旧来源） */
export function regeneratePuzzlesForGame(db, gameId, cfg) {
  const game = db.prepare('SELECT * FROM games WHERE id=?').get(gameId);
  if (!game || !game.analysis) return { created: 0, merged: 0, candidates: 0 };
  detachGameSources(db, gameId);
  return generatePuzzlesForGame(db, gameId, cfg);
}

export function generatePuzzlesForGame(db, gameId, cfg) {
  const game = db.prepare('SELECT * FROM games WHERE id=?').get(gameId);
  if (!game || !game.analysis) return { created: 0, merged: 0, candidates: 0 };

  let parsed;
  try {
    parsed = parseSgf(game.sgf);
  } catch {
    return { created: 0, merged: 0, candidates: 0 };
  }
  let analysis;
  try {
    analysis = JSON.parse(game.analysis);
  } catch {
    return { created: 0, merged: 0, candidates: 0 };
  }

  const pcfg = cfg.puzzle;
  const board = new Board(parsed.size);
  for (const s of parsed.initialStones) board.set(s.x, s.y, colorToNum(s.color));
  const setupPairs = parsed.initialStones.map((s) => [s.color, s.gtp]);
  const candidates = [];
  const N = parsed.moves.length;

  for (let i = 0; i < N; i++) {
    const mv = parsed.moves[i];
    const mover = mv.color;
    const key = sha1Hex(board.key(mover) + '|' + parsed.size + '|' + parsed.komi + '|' + parsed.rules);

    const aBefore = analysis[i];
    const aAfter = analysis[i + 1];
    const want =
      (!game.user_color || game.user_color === mover) &&
      !mv.pass &&
      aBefore &&
      aAfter &&
      Array.isArray(aBefore.mi) &&
      aBefore.mi.length > 0;

    if (want) {
      const cand = evaluateCandidate({ parsed, mv, i, key, aBefore, aAfter, setupPairs, pcfg });
      if (cand) candidates.push(cand);
    }

    // 推进棋盘（包含停一手）
    board.play(colorToNum(mover), mv.x, mv.y);
  }

  // 对齐 LZ 鹰眼：按整盘胜率波动（差异手）从大到小取前 maxPerGame 手；同分再看目数损失。
  candidates.sort((a, b) => b.loss_wr - a.loss_wr || b.loss_score - a.loss_score || a.move_number - b.move_number);
  const picked = candidates.slice(0, Math.max(0, pcfg.maxPerGame || 10));

  const now = Date.now();
  let created = 0;
  let merged = 0;

  for (const c of picked) {
    const existing = db.prepare('SELECT id, loss_score, loss_wr, severity FROM puzzles WHERE key=?').get(c.key);
    if (existing) {
      const r = db
        .prepare(
          'INSERT OR IGNORE INTO puzzle_sources (puzzle_id, game_id, move_number, played_move, loss_wr, loss_score) VALUES (?,?,?,?,?,?)'
        )
        .run(existing.id, gameId, c.move_number, c.played_move, c.loss_wr, c.loss_score);
      if (r.changes) merged++;
      if (c.loss_score > existing.loss_score) {
        db.prepare('UPDATE puzzles SET loss_score=?, loss_wr=?, severity=?, updated_at=? WHERE id=?').run(
          c.loss_score,
          c.loss_wr,
          c.severity,
          now,
          existing.id
        );
      }
      continue;
    }

    const info = db
      .prepare(
        `INSERT INTO puzzles
          (key, game_id, move_number, side, size, komi, rules, setup_json, prefix_json,
           best_move, answers_json, pv_json, played_move, loss_wr, loss_score,
           winrate_before, winrate_after, score_before, score_after,
           severity, phase, tags_json, difficulty, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      )
      .run(
        c.key,
        gameId,
        c.move_number,
        c.side,
        c.size,
        c.komi,
        c.rules,
        JSON.stringify(c.setup),
        JSON.stringify(c.prefix),
        c.best_move,
        JSON.stringify(c.answers),
        JSON.stringify(c.pv),
        c.played_move,
        c.loss_wr,
        c.loss_score,
        c.winrate_before,
        c.winrate_after,
        c.score_before,
        c.score_after,
        c.severity,
        c.phase,
        JSON.stringify(c.tags),
        c.difficulty,
        now,
        now
      );
    const pid = Number(info.lastInsertRowid);
    db.prepare('INSERT OR IGNORE INTO srs (puzzle_id, due_at) VALUES (?, ?)').run(pid, now);
    db.prepare(
      'INSERT OR IGNORE INTO puzzle_sources (puzzle_id, game_id, move_number, played_move, loss_wr, loss_score) VALUES (?,?,?,?,?,?)'
    ).run(pid, gameId, c.move_number, c.played_move, c.loss_wr, c.loss_score);
    created++;
  }

  db.prepare('UPDATE games SET updated_at=? WHERE id=?').run(now, gameId);
  return { created, merged, candidates: candidates.length };
}
