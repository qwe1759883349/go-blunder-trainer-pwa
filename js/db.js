// 浏览器版 SQLite 适配：sql.js（内存 SQLite）+ IndexedDB 持久化。
// 对外保持与原 node:sqlite 类似的同步 prepare().get/all/run 接口。

const IDB_NAME = 'go-blunder-trainer';
const IDB_STORE = 'kv';
const DB_KEY = 'trainer.db';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS games (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL DEFAULT 'upload',
  source_id TEXT UNIQUE,
  black TEXT,
  white TEXT,
  black_rank TEXT,
  white_rank TEXT,
  result TEXT,
  date TEXT,
  event TEXT,
  sgf TEXT NOT NULL,
  moves_count INTEGER NOT NULL DEFAULT 0,
  size INTEGER NOT NULL DEFAULT 19,
  komi REAL NOT NULL DEFAULT 7.5,
  rules TEXT NOT NULL DEFAULT 'chinese',
  user_color TEXT,
  user_name TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  analysis TEXT,
  analysis_visits INTEGER,
  analysis_engine TEXT,
  analysis_weight TEXT,
  analysis_error TEXT,
  analyzed_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_games_status ON games(status);

CREATE TABLE IF NOT EXISTS puzzles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  key TEXT NOT NULL UNIQUE,
  game_id INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  move_number INTEGER NOT NULL,
  side TEXT NOT NULL,
  size INTEGER NOT NULL,
  komi REAL NOT NULL,
  rules TEXT NOT NULL,
  setup_json TEXT NOT NULL DEFAULT '[]',
  prefix_json TEXT NOT NULL DEFAULT '[]',
  best_move TEXT NOT NULL,
  answers_json TEXT NOT NULL DEFAULT '[]',
  pv_json TEXT NOT NULL DEFAULT '[]',
  played_move TEXT NOT NULL,
  loss_wr REAL NOT NULL DEFAULT 0,
  loss_score REAL NOT NULL DEFAULT 0,
  winrate_before REAL,
  winrate_after REAL,
  score_before REAL,
  score_after REAL,
  severity TEXT NOT NULL,
  phase TEXT,
  tags_json TEXT NOT NULL DEFAULT '[]',
  difficulty INTEGER NOT NULL DEFAULT 2,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_puzzles_game ON puzzles(game_id);

CREATE TABLE IF NOT EXISTS puzzle_sources (
  puzzle_id INTEGER NOT NULL REFERENCES puzzles(id) ON DELETE CASCADE,
  game_id INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  move_number INTEGER NOT NULL,
  played_move TEXT,
  loss_wr REAL,
  loss_score REAL,
  PRIMARY KEY (puzzle_id, game_id, move_number)
);
CREATE INDEX IF NOT EXISTS idx_sources_game ON puzzle_sources(game_id);

CREATE TABLE IF NOT EXISTS srs (
  puzzle_id INTEGER PRIMARY KEY REFERENCES puzzles(id) ON DELETE CASCADE,
  ease REAL NOT NULL DEFAULT 2.5,
  interval_days REAL NOT NULL DEFAULT 0,
  reps INTEGER NOT NULL DEFAULT 0,
  lapses INTEGER NOT NULL DEFAULT 0,
  due_at INTEGER,
  last_reviewed_at INTEGER,
  first_reviewed_at INTEGER,
  last_result TEXT,
  total_reviews INTEGER NOT NULL DEFAULT 0,
  correct_reviews INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_srs_due ON srs(due_at);

CREATE TABLE IF NOT EXISTS reviews (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  puzzle_id INTEGER NOT NULL REFERENCES puzzles(id) ON DELETE CASCADE,
  ts INTEGER NOT NULL,
  result TEXT NOT NULL,
  user_move TEXT,
  elapsed_ms INTEGER,
  mode TEXT NOT NULL DEFAULT 'train'
);
CREATE INDEX IF NOT EXISTS idx_reviews_ts ON reviews(ts);

CREATE TABLE IF NOT EXISTS cloud_usage (
  day TEXT PRIMARY KEY,
  seconds REAL NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
`;

function openIdb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(IDB_STORE)) db.createObjectStore(IDB_STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB 打开失败'));
  });
}

async function idbGet(key) {
  const idb = await openIdb();
  try {
    return await new Promise((resolve, reject) => {
      const tx = idb.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).get(key);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('读取 IndexedDB 失败'));
    });
  } finally {
    idb.close();
  }
}

async function idbPut(key, value) {
  const idb = await openIdb();
  try {
    await new Promise((resolve, reject) => {
      const tx = idb.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('写入 IndexedDB 失败'));
      tx.onabort = () => reject(tx.error || new Error('写入 IndexedDB 被中止'));
    });
  } finally {
    idb.close();
  }
}

function migrate(db) {
  const cols = db.exec('PRAGMA table_info(games)')[0]?.values?.map((r) => r[1]) || [];
  if (!cols.includes('analysis_engine')) db.exec('ALTER TABLE games ADD COLUMN analysis_engine TEXT');
  if (!cols.includes('analysis_weight')) db.exec('ALTER TABLE games ADD COLUMN analysis_weight TEXT');
}

export class BrowserDb {
  constructor(SQL, db) {
    this.SQL = SQL;
    this.raw = db;
    this.saveTimer = null;
    this.saving = null;
    this.dirty = false;
  }

  static async open() {
    if (typeof window.initSqlJs !== 'function') throw new Error('sql.js 尚未加载');
    const SQL = await window.initSqlJs({
      locateFile: (file) => new URL('../vendor/' + file, import.meta.url).href
    });
    let bytes = null;
    try {
      bytes = await idbGet(DB_KEY);
    } catch {
      bytes = null;
    }
    const raw = bytes && bytes.length ? new SQL.Database(new Uint8Array(bytes)) : new SQL.Database();
    raw.exec('PRAGMA foreign_keys = ON;');
    raw.exec(SCHEMA);
    migrate(raw);
    const db = new BrowserDb(SQL, raw);
    if (!bytes || !bytes.length) db.scheduleSave();
    window.addEventListener('pagehide', () => {
      db.flushSync?.();
    });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') db.scheduleSave();
    });
    return db;
  }

  prepare(sql) {
    const db = this;
    const runWithParams = (method, params) => {
      const stmt = db.raw.prepare(sql);
      const vals = params.map((v) => {
        if (v === undefined) return null;
        if (typeof v === 'boolean') return v ? 1 : 0;
        return v;
      });
      try {
        if (vals.length) stmt.bind(vals);
        if (method === 'get') {
          if (!stmt.step()) return undefined;
          return stmt.getAsObject();
        }
        if (method === 'all') {
          const rows = [];
          while (stmt.step()) rows.push(stmt.getAsObject());
          return rows;
        }
        stmt.run(vals);
        const changes = db.raw.getRowsModified();
        const idRes = db.raw.exec('SELECT last_insert_rowid() AS id');
        const lastInsertRowid = idRes?.[0]?.values?.[0]?.[0] ?? 0;
        db.scheduleSave();
        return { changes, lastInsertRowid };
      } finally {
        stmt.free();
      }
    };
    return {
      get: (...params) => runWithParams('get', params),
      all: (...params) => runWithParams('all', params),
      run: (...params) => runWithParams('run', params)
    };
  }

  exec(sql) {
    this.raw.exec(sql);
    this.scheduleSave();
  }

  exportBytes() {
    return this.raw.export();
  }

  replaceWith(bytes) {
    const next = new this.SQL.Database(new Uint8Array(bytes));
    next.exec('PRAGMA foreign_keys = ON;');
    const tables = next.exec("SELECT name FROM sqlite_master WHERE type='table'")[0]?.values?.map((r) => r[0]) || [];
    for (const need of ['games', 'puzzles', 'srs', 'reviews']) {
      if (!tables.includes(need)) {
        next.close();
        throw new Error(`备份数据库缺少必要数据表: ${need}`);
      }
    }
    next.exec(SCHEMA);
    migrate(next);
    const old = this.raw;
    this.raw = next;
    try {
      old.close();
    } catch {
      /* ignore */
    }
    this.scheduleSave();
  }

  scheduleSave() {
    this.dirty = true;
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.flush().catch((e) => console.error('保存数据库失败', e));
    }, 200);
  }

  flush() {
    if (this.saving) return this.saving.then(() => this.flush());
    this.saving = (async () => {
      if (!this.dirty) return;
      this.dirty = false;
      const bytes = this.raw.export();
      await idbPut(DB_KEY, bytes);
    })().finally(() => {
      this.saving = null;
    });
    return this.saving;
  }

  flushSync() {
    // 页面关闭时尽量触发一次异步保存（IndexedDB 不支持同步写）
    if (this.dirty) {
      this.flush().catch(() => {});
    }
  }

  close() {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    this.raw.close();
  }
}
