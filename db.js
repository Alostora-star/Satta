// طبقة قاعدة البيانات: Turso (مجانية وسحابية) عند ضبط TURSO_DATABASE_URL، وإلا ملف SQLite محلي.
const path = require('path');
const os = require('os');

const DATA = process.env.DATA_DIR || path.join(os.homedir(), 'satta-data');
const REMOTE = !!process.env.TURSO_DATABASE_URL;

const num = v => (typeof v === 'bigint' ? Number(v) : v);
let db;

if (REMOTE) {
  const { createClient } = require('@libsql/client/web');
  const c = createClient({ url: process.env.TURSO_DATABASE_URL, authToken: process.env.TURSO_AUTH_TOKEN });
  const rows = r => r.rows.map(row => { const o = {}; r.columns.forEach((col, i) => { o[col] = num(row[i]); }); return o; });
  db = {
    remote: true,
    all: async (sql, ...a) => rows(await c.execute({ sql, args: a })),
    get: async (sql, ...a) => rows(await c.execute({ sql, args: a }))[0],
    run: async (sql, ...a) => { const r = await c.execute({ sql, args: a }); return { lastInsertRowid: num(r.lastInsertRowid), changes: r.rowsAffected }; },
    exec: async sql => { await c.executeMultiple(sql); }
  };
} else {
  const Database = require('better-sqlite3');
  const fs = require('fs');
  fs.mkdirSync(DATA, { recursive: true });
  // نقل بيانات النسخة القديمة (مجلد data داخل المشروع) إن وُجدت
  const legacy = path.join(__dirname, 'data');
  if (!process.env.DATA_DIR && !fs.existsSync(path.join(DATA, 'satta.db')) && fs.existsSync(path.join(legacy, 'satta.db'))) {
    fs.cpSync(legacy, DATA, { recursive: true });
    console.log('تم نقل البيانات القديمة إلى', DATA);
  }
  const l = new Database(path.join(DATA, 'satta.db'));
  l.pragma('journal_mode = WAL');
  db = {
    remote: false,
    all: async (sql, ...a) => l.prepare(sql).all(...a),
    get: async (sql, ...a) => l.prepare(sql).get(...a),
    run: async (sql, ...a) => { const r = l.prepare(sql).run(...a); return { lastInsertRowid: Number(r.lastInsertRowid), changes: r.changes }; },
    exec: async sql => { l.exec(sql); },
    backup: f => l.backup(f)
  };
}

db.init = async () => {
  await db.exec(`
CREATE TABLE IF NOT EXISTS users(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT UNIQUE NOT NULL,
  pass_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'member',
  full_name TEXT, father_name TEXT, mother_name TEXT, national_id TEXT,
  phone TEXT, email TEXT, city TEXT,
  job_title TEXT, years_experience INTEGER, certificates TEXT,
  workplace TEXT, workplace_address TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS courses(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL, description TEXT, starts_at TEXT, cost TEXT,
  meet_link TEXT, image TEXT, capacity INTEGER,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS registrations(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  course_id INTEGER NOT NULL, user_id INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'approved',
  payment_ref TEXT, proof TEXT, admin_note TEXT,
  approved_by INTEGER, approved_at TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(course_id, user_id)
);
CREATE TABLE IF NOT EXISTS logs(
  id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, action TEXT, detail TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS sessions(
  token TEXT PRIMARY KEY, user_id INTEGER NOT NULL, expires INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS files(name TEXT PRIMARY KEY, mime TEXT, data BLOB);
`);
  for (const col of ["status TEXT NOT NULL DEFAULT 'approved'", 'payment_ref TEXT', 'proof TEXT', 'admin_note TEXT', 'approved_by INTEGER', 'approved_at TEXT',
    'attended INTEGER DEFAULT 0', 'cert_code TEXT', 'cert_issued_at TEXT', 'rating INTEGER', 'review TEXT', 'rated_at TEXT']) {
    try { await db.exec('ALTER TABLE registrations ADD COLUMN ' + col); } catch {}
  }
};

module.exports = { db, DATA, REMOTE };
