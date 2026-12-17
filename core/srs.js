// 题目查询、做题判分、间隔复习（简化 SM-2）

import { Board, colorToNum, gtpToXY, xyToGtp } from './go.js';

// 一个局面中最高 candidates 的 visits 低于此值时，视为分析置信度低
export const LOW_CONFIDENCE_VISITS = 100;

export function dayStart(ts = Date.now()) {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function fmtDate(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

export function getCounts(db, cfg) {
  const now = Date.now();
  const ds = dayStart(now);
  const one = (sql, ...params) => db.prepare(sql).get(...params)?.c ?? 0;
  return {
    dueTotal: one('SELECT COUNT(*) c FROM srs WHERE last_reviewed_at IS NOT NULL AND due_at <= ?', now),
    newTotal: one('SELECT COUNT(*) c FROM srs WHERE last_reviewed_at IS NULL'),
    newDoneToday: one('SELECT COUNT(*) c FROM srs WHERE first_reviewed_at >= ?', ds),
    reviewDoneToday: one("SELECT COUNT(*) c FROM reviews WHERE ts >= ? AND mode='train'", ds),
    newLimit: cfg.training.newPerDay,
    reviewLimit: cfg.training.reviewLimit
  };
}

export function puzzleForClient(db, row, { reveal = false } = {}) {
  const sources = db
    .prepare(
      `SELECT ps.game_id, ps.move_number, ps.played_move, ps.loss_wr, ps.loss_score,
              g.black, g.white, g.date, g.result, g.event
       FROM puzzle_sources ps JOIN games g ON g.id = ps.game_id
       WHERE ps.puzzle_id = ? ORDER BY ps.loss_score DESC`
    )
    .all(row.id);
  const meta = puzzleAnalysisMeta(db, row);
  const out = {
    id: row.id,
    move_number: row.move_number,
    side: row.side,
    size: row.size,
    komi: row.komi,
    rules: row.rules,
    setup: JSON.parse(row.setup_json || '[]'),
    prefix: JSON.parse(row.prefix_json || '[]'),
    severity: row.severity,
    phase: row.phase,
    tags: JSON.parse(row.tags_json || '[]'),
    difficulty: row.difficulty,
    sources,
    // A/B/C/D 候选字母提示用的着法集合：AI 候选（按 visits 取前 3）+ 实战着
    options: meta.options,
    analysis_visits: meta.analysisVisits,
    low_confidence: meta.analysisVisits < LOW_CONFIDENCE_VISITS
  };
  if (row.ease !== undefined) {
    out.srs = {
      ease: row.ease,
      interval_days: row.interval_days,
      reps: row.reps,
      lapses: row.lapses,
      due_at: row.due_at,
      last_reviewed_at: row.last_reviewed_at,
      first_reviewed_at: row.first_reviewed_at,
      last_result: row.last_result
    };
  }
  if (reveal) {
    out.best_move = row.best_move;
    out.answers = JSON.parse(row.answers_json || '[]').filter((m) => m !== row.played_move);
    out.pv = JSON.parse(row.pv_json || '[]');
    out.played_move = row.played_move;
    out.loss_wr = row.loss_wr;
    out.loss_score = row.loss_score;
    out.winrate_before = row.winrate_before;
    out.winrate_after = row.winrate_after;
    out.score_before = row.score_before;
    out.score_after = row.score_after;
  }
  return out;
}

function puzzleAnalysisMeta(db, row) {
  try {
    const game = db.prepare('SELECT analysis FROM games WHERE id=?').get(row.game_id);
    if (!game?.analysis) return { options: [], analysisVisits: 0 };
    const analysis = JSON.parse(game.analysis);
    const turn = Array.isArray(analysis) ? analysis[row.move_number - 1] : null;
    if (!turn || !Array.isArray(turn.mi)) return { options: [], analysisVisits: 0 };
    const analysisVisits = turn.mi.reduce((max, m) => Math.max(max, Number(m?.v) || 0), 0);
    const seen = new Set();
    const candidates = turn.mi
      .filter((m) => m && m.m && m.m !== 'pass' && m.m !== row.played_move)
      .slice()
      .sort(
        (a, b) =>
          (Number(b.v) || 0) - (Number(a.v) || 0) ||
          (Number(b.wr) || 0) - (Number(a.wr) || 0) ||
          (Number(a.o) || 0) - (Number(b.o) || 0)
      );
    const picks = [];
    for (const c of candidates) {
      if (seen.has(c.m)) continue;
      seen.add(c.m);
      picks.push(c.m);
      if (picks.length >= 3) break;
    }
    if (row.played_move && row.played_move !== 'pass' && !seen.has(row.played_move)) picks.push(row.played_move);
    return { options: picks, analysisVisits };
  } catch {
    return { options: [], analysisVisits: 0 };
  }
}

export function getPuzzleDetail(db, id, opts = {}) {
  const row = db
    .prepare(
      `SELECT p.*, s.ease, s.interval_days, s.reps, s.lapses, s.due_at,
              s.last_reviewed_at, s.first_reviewed_at, s.last_result
       FROM puzzles p JOIN srs s ON s.puzzle_id = p.id WHERE p.id = ?`
    )
    .get(id);
  if (!row) throw httpError(404, '题目不存在');
  return puzzleForClient(db, row, opts);
}

export function getTodayPlan(db, cfg) {
  const now = Date.now();
  const counts = getCounts(db, cfg);
  const reviewRemaining = Math.max(0, counts.reviewLimit - counts.reviewDoneToday);
  const newRemaining = Math.max(0, counts.newLimit - counts.newDoneToday);
  const cols = `p.*, s.ease, s.interval_days, s.reps, s.lapses, s.due_at,
                s.last_reviewed_at, s.first_reviewed_at, s.last_result`;
  const due = db
    .prepare(
      `SELECT ${cols} FROM puzzles p JOIN srs s ON s.puzzle_id = p.id
       WHERE s.last_reviewed_at IS NOT NULL AND s.due_at <= ?
       ORDER BY s.due_at ASC, p.id ASC LIMIT ?`
    )
    .all(now, reviewRemaining);
  const fresh = db
    .prepare(
      `SELECT ${cols} FROM puzzles p JOIN srs s ON s.puzzle_id = p.id
       WHERE s.last_reviewed_at IS NULL ORDER BY p.id ASC LIMIT ?`
    )
    .all(newRemaining);
  return {
    counts,
    due: due.map((r) => puzzleForClient(db, r)),
    fresh: fresh.map((r) => puzzleForClient(db, r))
  };
}

export function answerPuzzle(db, cfg, puzzleId, { move, elapsed_ms, give_up, mode } = {}) {
  const row = db
    .prepare(
      `SELECT p.*, s.ease, s.interval_days, s.reps, s.lapses, s.due_at,
              s.last_reviewed_at, s.first_reviewed_at, s.last_result
       FROM puzzles p JOIN srs s ON s.puzzle_id = p.id WHERE p.id = ?`
    )
    .get(puzzleId);
  if (!row) throw httpError(404, '题目不存在');

  // 实战着不能作为正确答案（旧题数据里可能包含，判分时统一排除）
  const answers = JSON.parse(row.answers_json || '[]').filter((m) => m !== row.played_move);
  const train = mode !== 'free';
  const meta = puzzleAnalysisMeta(db, row);
  const lowConfidence = meta.analysisVisits < LOW_CONFIDENCE_VISITS;
  let normMove = null;
  let correct = false;

  if (!give_up) {
    if (!move || typeof move !== 'string') throw httpError(400, '缺少落子');
    const setup = JSON.parse(row.setup_json || '[]');
    const prefix = JSON.parse(row.prefix_json || '[]');
    const board = new Board(row.size);
    for (const [c, g] of setup) {
      const xy = gtpToXY(g, row.size);
      if (xy) board.set(xy.x, xy.y, colorToNum(c));
    }
    for (const [c, g] of prefix) {
      const xy = gtpToXY(g, row.size);
      board.play(colorToNum(c), xy ? xy.x : null, xy ? xy.y : null);
    }
    if (String(move).toLowerCase() === 'pass') {
      normMove = 'pass';
    } else {
      let xy;
      try {
        xy = gtpToXY(move, row.size);
      } catch {
        throw httpError(400, '坐标无效');
      }
      if (!board.isLegal(colorToNum(row.side), xy.x, xy.y)) throw httpError(400, '非法着手');
      normMove = xyToGtp(xy.x, xy.y, row.size);
    }
    correct = answers.includes(normMove);
  }

  const now = Date.now();
  let srs = {
    ease: row.ease,
    interval_days: row.interval_days,
    reps: row.reps,
    lapses: row.lapses,
    due_at: row.due_at
  };

  if (train && !lowConfidence) {
    let { ease, interval_days: interval, reps, lapses } = row;
    if (correct) {
      ease = Math.min(3.0, ease + 0.05);
      if (reps === 0) interval = 1;
      else if (reps === 1) interval = 3;
      else interval = Math.min(365, Math.round(interval * ease));
      reps += 1;
    } else {
      ease = Math.max(1.3, ease - 0.2);
      interval = 0;
      reps = 0;
      lapses += 1;
    }
    const due = correct ? now + interval * 86400000 : now + 60000;
    db.prepare(
      `UPDATE srs SET ease=?, interval_days=?, reps=?, lapses=?, due_at=?,
        last_reviewed_at=?, first_reviewed_at=COALESCE(first_reviewed_at, ?),
        last_result=?, total_reviews=total_reviews+1, correct_reviews=correct_reviews+?
       WHERE puzzle_id=?`
    ).run(ease, interval, reps, lapses, due, now, now, correct ? 'correct' : 'wrong', correct ? 1 : 0, puzzleId);
    srs = { ease, interval_days: interval, reps, lapses, due_at: due };
  }

  // 低置信度题不写复习记录，不影响 SRS 和今日统计
  if (!lowConfidence) {
    db.prepare('INSERT INTO reviews (puzzle_id, ts, result, user_move, elapsed_ms, mode) VALUES (?,?,?,?,?,?)').run(
      puzzleId,
      now,
      correct ? 'correct' : 'wrong',
      normMove,
      Number.isFinite(elapsed_ms) ? Math.round(elapsed_ms) : null,
      train ? 'train' : 'free'
    );
  }

  return {
    correct,
    user_move: normMove,
    give_up: !!give_up,
    best_move: row.best_move,
    answers,
    pv: JSON.parse(row.pv_json || '[]'),
    played_move: row.played_move,
    loss_wr: row.loss_wr,
    loss_score: row.loss_score,
    severity: row.severity,
    mode: train ? 'train' : 'free',
    low_confidence: lowConfidence,
    analysis_visits: meta.analysisVisits,
    srs_applied: train && !lowConfidence,
    srs,
    counts: getCounts(db, cfg)
  };
}

export function listPuzzles(db, cfg, query = {}) {
  const where = ['1=1'];
  const params = [];
  const severity = query.severity;
  const phase = query.phase;
  const status = query.status;
  if (severity) {
    where.push('p.severity = ?');
    params.push(severity);
  }
  if (phase) {
    where.push('p.phase = ?');
    params.push(phase);
  }
  if (status === 'new') where.push('s.last_reviewed_at IS NULL');
  else if (status === 'learning') where.push('s.last_reviewed_at IS NOT NULL AND s.interval_days < 21');
  else if (status === 'mastered') where.push('s.interval_days >= 21');

  const limit = Math.max(1, Math.min(200, parseInt(query.limit, 10) || 50));
  const offset = Math.max(0, parseInt(query.offset, 10) || 0);
  const whereSql = where.join(' AND ');
  const total = db.prepare(`SELECT COUNT(*) c FROM puzzles p JOIN srs s ON s.puzzle_id=p.id WHERE ${whereSql}`).get(...params).c;
  const rows = db
    .prepare(
      `SELECT p.id, p.move_number, p.side, p.severity, p.phase, p.tags_json, p.difficulty,
              p.loss_wr, p.loss_score, p.created_at, p.size,
              s.interval_days, s.reps, s.lapses, s.due_at, s.last_reviewed_at,
              (SELECT COUNT(*) FROM puzzle_sources ps WHERE ps.puzzle_id=p.id) source_count
       FROM puzzles p JOIN srs s ON s.puzzle_id=p.id
       WHERE ${whereSql} ORDER BY p.id DESC LIMIT ? OFFSET ?`
    )
    .all(...params, limit, offset);

  const ids = rows.map((r) => r.id);
  const sourcesByPuzzle = new Map();
  if (ids.length) {
    const ph = ids.map(() => '?').join(',');
    const srows = db
      .prepare(
        `SELECT ps.puzzle_id, ps.game_id, ps.move_number, ps.played_move, ps.loss_wr, ps.loss_score,
                g.black, g.white, g.date, g.result
         FROM puzzle_sources ps JOIN games g ON g.id = ps.game_id
         WHERE ps.puzzle_id IN (${ph}) ORDER BY ps.loss_score DESC`
      )
      .all(...ids);
    for (const s of srows) {
      if (!sourcesByPuzzle.has(s.puzzle_id)) sourcesByPuzzle.set(s.puzzle_id, []);
      sourcesByPuzzle.get(s.puzzle_id).push(s);
    }
  }

  return {
    total,
    items: rows.map((r) => ({
      id: r.id,
      move_number: r.move_number,
      side: r.side,
      size: r.size,
      severity: r.severity,
      phase: r.phase,
      tags: JSON.parse(r.tags_json || '[]'),
      difficulty: r.difficulty,
      loss_wr: r.loss_wr,
      loss_score: r.loss_score,
      created_at: r.created_at,
      source_count: r.source_count,
      sources: sourcesByPuzzle.get(r.id) || [],
      srs: {
        interval_days: r.interval_days,
        reps: r.reps,
        lapses: r.lapses,
        due_at: r.due_at,
        last_reviewed_at: r.last_reviewed_at
      }
    }))
  };
}

export function getStats(db, cfg) {
  const now = Date.now();
  const ds = dayStart(now);
  const counts = getCounts(db, cfg);
  const total = db.prepare('SELECT COUNT(*) c FROM puzzles').get().c;
  const mastered = db
    .prepare('SELECT COUNT(*) c FROM srs WHERE interval_days >= 21 AND last_reviewed_at IS NOT NULL')
    .get().c;
  const learning = db
    .prepare('SELECT COUNT(*) c FROM srs WHERE last_reviewed_at IS NOT NULL AND interval_days < 21')
    .get().c;
  const today = db
    .prepare("SELECT COUNT(*) c, COALESCE(SUM(result='correct'),0) ok FROM reviews WHERE ts >= ? AND mode='train'")
    .get(ds);
  const all = db.prepare("SELECT COUNT(*) c, COALESCE(SUM(result='correct'),0) ok FROM reviews WHERE mode='train'").get();

  const severity = { blunder: 0, mistake: 0, inaccuracy: 0 };
  for (const r of db.prepare('SELECT severity, COUNT(*) c FROM puzzles GROUP BY severity').all()) severity[r.severity] = r.c;

  const tagCounts = {};
  for (const r of db.prepare('SELECT tags_json FROM puzzles').all()) {
    for (const t of JSON.parse(r.tags_json || '[]')) tagCounts[t] = (tagCounts[t] || 0) + 1;
  }

  const dayRows = db
    .prepare(
      "SELECT date(ts/1000,'unixepoch','localtime') d, COUNT(*) c, SUM(result='correct') ok FROM reviews WHERE mode='train' GROUP BY d ORDER BY d DESC LIMIT 400"
    )
    .all();
  const dayMap = new Map(dayRows.map((r) => [r.d, r]));

  let streak = 0;
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  while (dayMap.has(fmtDate(d))) {
    streak++;
    d.setDate(d.getDate() - 1);
  }

  const last7 = [];
  for (let i = 6; i >= 0; i--) {
    const dd = new Date();
    dd.setHours(0, 0, 0, 0);
    dd.setDate(dd.getDate() - i);
    const key = fmtDate(dd);
    const r = dayMap.get(key);
    last7.push({ date: key, count: r ? r.c : 0, correct: r ? r.ok : 0 });
  }

  return {
    counts,
    total,
    mastered,
    learning,
    newCount: counts.newTotal,
    todayTotal: today.c,
    todayCorrect: today.ok,
    accuracy: all.c ? all.ok / all.c : null,
    severity,
    tags: tagCounts,
    streak,
    last7
  };
}
