// 智子云 3x 档位按连接时长计费（2.4 元/小时，按秒），按本地自然日累计。
export const ZHIZI_RATE_PER_HOUR = 2.4;
export const ZHIZI_RATE_PER_SECOND = ZHIZI_RATE_PER_HOUR / 3600;

/** 本地自然日 key，如 2026-12-17（按机器本地时区） */
export function localDayKey(ts = Date.now()) {
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export class CloudUsage {
  constructor(db) {
    this.db = db;
  }

  today(ts = Date.now()) {
    const day = localDayKey(ts);
    const row = this.db.prepare('SELECT seconds FROM cloud_usage WHERE day=?').get(day);
    const seconds = Number(row?.seconds) || 0;
    return { day, seconds, cost: seconds * ZHIZI_RATE_PER_SECOND };
  }

  addSeconds(seconds, ts = Date.now()) {
    const s = Number(seconds);
    if (!Number.isFinite(s) || s <= 0) return;
    const day = localDayKey(ts);
    this.db
      .prepare(
        `INSERT INTO cloud_usage (day, seconds, updated_at) VALUES (?,?,?)
         ON CONFLICT(day) DO UPDATE SET seconds = seconds + excluded.seconds, updated_at = excluded.updated_at`
      )
      .run(day, s, ts);
  }
}
