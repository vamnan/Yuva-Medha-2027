'use strict';
// SQLite storage using Node's built-in driver (Node >= 22.13). WAL mode for concurrent reads.
const path = require('path');
const fs = require('fs');
const { DatabaseSync } = require('node:sqlite');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(path.join(DATA_DIR, 'iddocs'), { recursive: true });
fs.mkdirSync(path.join(DATA_DIR, 'media'), { recursive: true });

const db = new DatabaseSync(path.join(DATA_DIR, 'quiz.db'));
db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);

CREATE TABLE IF NOT EXISTS students (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  reg_no TEXT UNIQUE,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  mobile TEXT NOT NULL UNIQUE,
  nmo_id TEXT NOT NULL UNIQUE COLLATE NOCASE,
  college TEXT NOT NULL,
  category TEXT NOT NULL,
  district TEXT,
  id_doc TEXT,
  pw_hash TEXT NOT NULL,
  consent_data INTEGER NOT NULL DEFAULT 0,
  consent_research INTEGER NOT NULL DEFAULT 0,
  otp_verified INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending',      -- pending | approved | rejected
  status_note TEXT,
  reg_ip TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS otps (
  target TEXT NOT NULL,
  purpose TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  sent_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  verified_until INTEGER,
  PRIMARY KEY (target, purpose)
);

CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  student_id INTEGER NOT NULL REFERENCES students(id),
  ip TEXT, ua TEXT,
  created_at INTEGER NOT NULL,
  revoked INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS ix_sessions_student ON sessions(student_id);

CREATE TABLE IF NOT EXISTS admin_sessions (token TEXT PRIMARY KEY, created_at INTEGER NOT NULL);

CREATE TABLE IF NOT EXISTS items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slot INTEGER NOT NULL,
  variant TEXT NOT NULL,
  section TEXT,
  difficulty TEXT,
  time_limit INTEGER NOT NULL DEFAULT 30,
  stem TEXT NOT NULL,
  options TEXT NOT NULL,          -- JSON array of strings (2-5)
  answer INTEGER NOT NULL,        -- original index of the keyed option
  accepted TEXT,                  -- JSON array of accepted indices after a key correction (null = [answer])
  dropped INTEGER NOT NULL DEFAULT 0,  -- 1 = item withdrawn; everyone who received it gets +1
  explanation TEXT,
  image TEXT,
  UNIQUE (slot, variant)
);

CREATE TABLE IF NOT EXISTS attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  student_id INTEGER NOT NULL UNIQUE REFERENCES students(id),
  pledge_at INTEGER,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  status TEXT NOT NULL DEFAULT 'in_progress',   -- in_progress | completed | closed
  current_index INTEGER NOT NULL DEFAULT 0,
  total INTEGER NOT NULL,
  ip_start TEXT, ua_start TEXT,
  dq INTEGER NOT NULL DEFAULT 0,
  dq_reason TEXT,
  review_note TEXT
);

CREATE TABLE IF NOT EXISTS responses (
  attempt_id INTEGER NOT NULL REFERENCES attempts(id),
  q_index INTEGER NOT NULL,
  item_id INTEGER NOT NULL REFERENCES items(id),
  perm TEXT NOT NULL,          -- JSON: display position -> original option index
  time_limit INTEGER NOT NULL,
  served_at INTEGER,
  deadline INTEGER,
  answered_at INTEGER,
  chosen INTEGER,              -- original option index, NULL = no answer
  time_ms INTEGER,
  PRIMARY KEY (attempt_id, q_index)
);
CREATE INDEX IF NOT EXISTS ix_responses_item ON responses(item_id);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  student_id INTEGER,
  attempt_id INTEGER,
  type TEXT NOT NULL,
  detail TEXT,
  q_index INTEGER,
  ip TEXT, ua TEXT,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_events_attempt ON events(attempt_id);

CREATE TABLE IF NOT EXISTS challenges (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  student_id INTEGER NOT NULL REFERENCES students(id),
  item_id INTEGER NOT NULL REFERENCES items(id),
  q_index INTEGER,
  text TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',   -- open | upheld | rejected
  response TEXT,
  created_at INTEGER NOT NULL
);
`);

const DEFAULTS = {
  quiz_title: 'Yuva Medha 2027',
  quiz_subtitle: 'NMO Research Wing Statewide Quiz · National Youth Day',
  org_name: 'NMO Research Wing',
  // 12 Jan 2027, 7:00 PM IST
  start_at: String(Date.parse('2027-01-12T19:00:00+05:30')),
  login_open_minutes: '30',
  late_join_minutes: '10',
  close_minutes: '35',          // all attempts close this many minutes after start
  negative_mark: '0.25',
  grace_seconds: '2',           // network allowance after each question's deadline
  shuffle_questions: '0',       // 0 = keep slot order (sections stay together)
  registration_open: '1',
  require_approval: '1',
  require_fullscreen: '1',
  categories: 'MBBS Phase I|MBBS Phase II|MBBS Phase III Part I|MBBS Phase III Part II|Intern (CRMI)',
  results_status: 'hidden',     // hidden | provisional | final
  challenge_open: '0',
  public_ranklist_size: '50',
  fast_answer_seconds: '3',
  focus_flag_threshold: '3',
  identical_wrong_threshold: '4',
  cert_sign1_name: 'Dr. K. Vamsi Chakradhar',
  cert_sign1_title: 'Convener, Yuva Medha 2027',
  cert_sign2_name: '',
  cert_sign2_title: 'Chairperson, NMO Research Wing',
  support_contact: '',
};

const insDefault = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
for (const [k, v] of Object.entries(DEFAULTS)) insDefault.run(k, v);

let cache = null;
function settings() {
  if (!cache) {
    cache = {};
    for (const r of db.prepare('SELECT key, value FROM settings').all()) cache[r.key] = r.value;
  }
  return cache;
}
function setSetting(key, value) {
  if (!(key in DEFAULTS)) throw new Error('Unknown setting ' + key);
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, String(value));
  cache = null;
}
function num(key) { return Number(settings()[key]); }

function tx(fn) {
  db.exec('BEGIN IMMEDIATE');
  try { const r = fn(); db.exec('COMMIT'); return r; }
  catch (e) { try { db.exec('ROLLBACK'); } catch (_) {} throw e; }
}

module.exports = { db, DATA_DIR, settings, setSetting, num, tx, DEFAULTS };
