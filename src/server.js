'use strict';
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');
const multer = require('multer');
const { db, DATA_DIR, settings, setSetting, num, tx, DEFAULTS } = require('./db');
const U = require('./util');
const otp = require('./otp');
const { computeResults, computeFlags, itemAnalysis, markResponse, itemMap } = require('./scoring');

const app = express();
// Route errors from async handlers to the error middleware (Express 4 does not do this itself).
const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
process.on('unhandledRejection', e => console.error('[unhandledRejection]', e));
process.on('uncaughtException', e => console.error('[uncaughtException]', e));
if (process.env.TRUST_PROXY === '1') app.set('trust proxy', true);
app.disable('x-powered-by');
app.use(express.json({ limit: '2mb' }));

// ---------- secrets ----------
const secretFile = path.join(DATA_DIR, '.secret');
if (!fs.existsSync(secretFile)) fs.writeFileSync(secretFile, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
const APP_SECRET = process.env.APP_SECRET || fs.readFileSync(secretFile, 'utf8').trim();
let ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
if (!ADMIN_PASSWORD) {
  ADMIN_PASSWORD = crypto.randomBytes(9).toString('base64url');
  console.warn(`\n[!] ADMIN_PASSWORD not set. Temporary admin password for this run: ${ADMIN_PASSWORD}\n`);
}
const SECURE_COOKIE = process.env.COOKIE_SECURE === '1';

// ---------- helpers ----------
const ip = req => req.ip || req.socket.remoteAddress;
const ua = req => String(req.headers['user-agent'] || '').slice(0, 300);
const bad = (res, code, error, extra) => res.status(code).json({ ok: false, error, ...extra });
function setCookie(res, name, value, maxAgeSec) {
  res.append('Set-Cookie', `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSec}${SECURE_COOKIE ? '; Secure' : ''}`);
}
function logEvent(studentId, attemptId, type, detail, req, qIndex) {
  db.prepare('INSERT INTO events (student_id, attempt_id, type, detail, q_index, ip, ua, at) VALUES (?,?,?,?,?,?,?,?)')
    .run(studentId ?? null, attemptId ?? null, type, detail ? String(detail).slice(0, 500) : null, qIndex ?? null,
      req ? ip(req) : null, req ? ua(req) : null, Date.now());
}

function timeline(now = Date.now()) {
  const s = num('start_at');
  const t = {
    now, start: s,
    loginOpen: s - num('login_open_minutes') * 60000,
    lateCutoff: s + num('late_join_minutes') * 60000,
    close: s + num('close_minutes') * 60000,
  };
  t.phase = now < t.loginOpen ? 'upcoming' : now < s ? 'lobby' : now < t.lateCutoff ? 'live' : now < t.close ? 'running' : 'closed';
  return t;
}

app.use((req, res, next) => {
  res.set('X-Frame-Options', 'DENY');
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Referrer-Policy', 'no-referrer');
  if (req.path.startsWith('/api/')) res.set('Cache-Control', 'no-store');
  next();
});

// ---------- auth middleware ----------
function student(req, res, next) {
  const tok = U.parseCookies(req.headers.cookie).ym_s;
  if (!tok) return bad(res, 401, 'Please log in.', { reason: 'no_session' });
  const s = db.prepare('SELECT * FROM sessions WHERE token = ?').get(U.sha(tok));
  if (!s) return bad(res, 401, 'Please log in.', { reason: 'no_session' });
  if (s.revoked) return bad(res, 401, 'You were logged out because your account was opened on another device.', { reason: 'session_replaced' });
  req.student = db.prepare('SELECT * FROM students WHERE id = ?').get(s.student_id);
  req.session = s;
  if (!req.student) return bad(res, 401, 'Please log in.');
  next();
}
function admin(req, res, next) {
  const tok = U.parseCookies(req.headers.cookie).ym_a;
  if (!tok || !db.prepare('SELECT 1 FROM admin_sessions WHERE token = ? AND created_at > ?').get(U.sha(tok), Date.now() - 12 * 3600e3))
    return bad(res, 401, 'Admin login required.');
  next();
}
const limited = (name, max, windowMs) => (req, res, next) =>
  U.rateLimit(name + ':' + ip(req), max, windowMs) ? next() : bad(res, 429, 'Too many requests. Please wait a minute and try again.');

// ---------- uploads ----------
const idUpload = multer({
  storage: multer.diskStorage({
    destination: path.join(DATA_DIR, 'iddocs'),
    filename: (req, file, cb) => cb(null, crypto.randomBytes(12).toString('hex') + (path.extname(file.originalname).toLowerCase().match(/^\.(jpe?g|png|pdf|webp)$/) ? path.extname(file.originalname).toLowerCase() : '.bin')),
  }),
  limits: { fileSize: 3 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) => cb(null, /^(image\/(jpeg|png|webp)|application\/pdf)$/.test(file.mimetype)),
});
const memUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024, files: 50 } });

// =====================================================================
// Public
// =====================================================================
app.get('/api/config', (req, res) => {
  const S = settings();
  res.json({
    ok: true, title: S.quiz_title, subtitle: S.quiz_subtitle, org: S.org_name,
    timeline: timeline(), registrationOpen: S.registration_open === '1',
    categories: S.categories.split('|').map(s => s.trim()).filter(Boolean),
    otp: otp.enabled() ? otp.targetField() : null,
    resultsStatus: S.results_status, challengeOpen: S.challenge_open === '1',
    negativeMark: num('negative_mark'), requireFullscreen: S.require_fullscreen === '1',
    totalQuestions: db.prepare('SELECT COUNT(DISTINCT slot) c FROM items').get().c,
    support: S.support_contact,
  });
});

const normMobile = m => String(m || '').replace(/\D/g, '').replace(/^(91|0)(?=\d{10}$)/, '');
const validMobile = m => /^[6-9]\d{9}$/.test(m);
const validEmail = e => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(e || ''));

app.post('/api/otp/send', limited('otp', 6, 10 * 60000), wrap(async (req, res) => {
  const purpose = req.body.purpose === 'reset' ? 'reset' : 'register';
  let target;
  if (otp.targetField() === 'email') { target = String(req.body.email || '').trim().toLowerCase(); if (!validEmail(target)) return bad(res, 400, 'Enter a valid email address.'); }
  else { target = normMobile(req.body.mobile); if (!validMobile(target)) return bad(res, 400, 'Enter a valid 10-digit mobile number.'); }
  if (purpose === 'register') {
    if (settings().registration_open !== '1') return bad(res, 403, 'Registration is closed.');
    const exists = db.prepare(`SELECT 1 FROM students WHERE ${otp.targetField()} = ?`).get(target);
    if (exists) return bad(res, 409, `This ${otp.targetField()} is already registered. Log in instead.`);
  } else if (!db.prepare(`SELECT 1 FROM students WHERE ${otp.targetField()} = ?`).get(target)) {
    return res.json({ ok: true }); // do not reveal whether an account exists
  }
  const r = await otp.send(target, purpose, settings().quiz_title);
  r.ok ? res.json({ ok: true }) : bad(res, 429, r.error);
}));

app.post('/api/otp/verify', limited('otpv', 20, 10 * 60000), (req, res) => {
  const target = otp.targetField() === 'email' ? String(req.body.email || '').trim().toLowerCase() : normMobile(req.body.mobile);
  otp.verify(target, req.body.purpose === 'reset' ? 'reset' : 'register', req.body.code)
    ? res.json({ ok: true }) : bad(res, 400, 'That code is wrong or has expired.');
});

app.post('/api/register', limited('reg', 10, 10 * 60000), (req, res, next) => {
  idUpload.single('id_doc')(req, res, err => {
    if (err) return bad(res, 400, err.code === 'LIMIT_FILE_SIZE' ? 'The ID file must be under 3 MB.' : 'Could not read the ID file.');
    next();
  });
}, wrap(async (req, res) => {
  const cleanup = () => { if (req.file) fs.unlink(req.file.path, () => {}); };
  const S = settings();
  if (S.registration_open !== '1') { cleanup(); return bad(res, 403, 'Registration is closed.'); }
  const b = req.body;
  const f = {
    name: String(b.name || '').trim().replace(/\s+/g, ' '),
    email: String(b.email || '').trim().toLowerCase(),
    mobile: normMobile(b.mobile),
    nmo_id: String(b.nmo_id || '').trim().toUpperCase(),
    college: String(b.college || '').trim(),
    category: String(b.category || '').trim(),
    district: String(b.district || '').trim(),
  };
  const cats = S.categories.split('|').map(s => s.trim());
  const errs = [];
  if (f.name.length < 3) errs.push('full name');
  if (!validEmail(f.email)) errs.push('a valid email');
  if (!validMobile(f.mobile)) errs.push('a valid 10-digit mobile number');
  if (f.nmo_id.length < 3) errs.push('your NMO membership ID');
  if (f.college.length < 3) errs.push('your college');
  if (!cats.includes(f.category)) errs.push('your category');
  if (!req.file) errs.push('a photo or PDF of your college ID card');
  if (String(b.password || '').length < 8) errs.push('a password of at least 8 characters');
  if (b.consent_data !== '1') errs.push('agreement to the data notice');
  if (errs.length) { cleanup(); return bad(res, 400, 'Please provide ' + errs.join(', ') + '.'); }
  const otpTarget = otp.targetField() === 'email' ? f.email : f.mobile;
  if (otp.enabled() && !otp.verify(otpTarget, 'register', b.otp || null)) { cleanup(); return bad(res, 400, 'Please verify your ' + otp.targetField() + ' with the OTP first.'); }
  const dup = db.prepare('SELECT email, mobile, nmo_id FROM students WHERE email = ? OR mobile = ? OR nmo_id = ?').get(f.email, f.mobile, f.nmo_id);
  if (dup) {
    cleanup();
    const which = dup.email === f.email ? 'email' : dup.mobile === f.mobile ? 'mobile number' : 'NMO membership ID';
    return bad(res, 409, `This ${which} is already registered. Each student can register only once.`);
  }
  const status = S.require_approval === '1' ? 'pending' : 'approved';
  const pwHash = await U.hashPassword(String(b.password));
  let regNo;
  try { regNo = tx(() => {
    const r = db.prepare(`INSERT INTO students (name, email, mobile, nmo_id, college, category, district, id_doc, pw_hash,
      consent_data, consent_research, otp_verified, status, reg_ip, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(f.name, f.email, f.mobile, f.nmo_id, f.college, f.category, f.district, path.basename(req.file.path),
        pwHash, 1, b.consent_research === '1' ? 1 : 0, otp.enabled() ? 1 : 0, status, ip(req), Date.now());
    const rn = 'YM27-' + String(r.lastInsertRowid).padStart(5, '0');
    db.prepare('UPDATE students SET reg_no = ? WHERE id = ?').run(rn, r.lastInsertRowid);
    return rn;
  }); } catch (e) {
    cleanup();
    if (/UNIQUE/.test(e.message)) return bad(res, 409, 'This email, mobile number or NMO membership ID is already registered.');
    throw e;
  }
  if (otp.enabled()) otp.consume(otpTarget, 'register');
  res.json({ ok: true, regNo, regStatus: status });
}));

app.post('/api/login', limited('login', 15, 10 * 60000), wrap(async (req, res) => {
  const id = String(req.body.id || '').trim();
  const m = normMobile(id);
  const s = db.prepare('SELECT * FROM students WHERE reg_no = ? COLLATE NOCASE OR email = ? OR mobile = ?').get(id, id.toLowerCase(), m || '-');
  if (!s || !(await U.checkPassword(String(req.body.password || ''), s.pw_hash))) return bad(res, 401, 'Wrong registration number / mobile or password.');
  const active = db.prepare('SELECT COUNT(*) c FROM sessions WHERE student_id = ? AND revoked = 0').get(s.id).c;
  const attempt = db.prepare("SELECT * FROM attempts WHERE student_id = ?").get(s.id);
  // One active device: a new login ends every older session for this student.
  db.prepare('UPDATE sessions SET revoked = 1 WHERE student_id = ? AND revoked = 0').run(s.id);
  if (active && attempt && attempt.status === 'in_progress') logEvent(s.id, attempt.id, 'session_takeover', `${active} earlier session(s) ended`, req);
  const tok = U.token();
  db.prepare('INSERT INTO sessions (token, student_id, ip, ua, created_at) VALUES (?,?,?,?,?)').run(U.sha(tok), s.id, ip(req), ua(req), Date.now());
  logEvent(s.id, attempt ? attempt.id : null, 'login', null, req);
  setCookie(res, 'ym_s', tok, 7 * 86400);
  res.json({ ok: true });
}));

app.post('/api/logout', student, (req, res) => {
  db.prepare('UPDATE sessions SET revoked = 1 WHERE token = ?').run(req.session.token);
  setCookie(res, 'ym_s', '', 0);
  res.json({ ok: true });
});

app.post('/api/password/reset', limited('reset', 10, 10 * 60000), wrap(async (req, res) => {
  const field = otp.targetField();
  const target = field === 'email' ? String(req.body.email || '').trim().toLowerCase() : normMobile(req.body.mobile);
  if (!otp.enabled()) return bad(res, 400, 'Password reset by OTP is not enabled. Contact the organisers.');
  if (String(req.body.password || '').length < 8) return bad(res, 400, 'Choose a password of at least 8 characters.');
  if (!otp.verify(target, 'reset', req.body.code || null)) return bad(res, 400, 'That code is wrong or has expired.');
  const s = db.prepare(`SELECT id FROM students WHERE ${field} = ?`).get(target);
  if (!s) return bad(res, 400, 'Account not found.');
  db.prepare('UPDATE students SET pw_hash = ? WHERE id = ?').run(await U.hashPassword(String(req.body.password)), s.id);
  db.prepare('UPDATE sessions SET revoked = 1 WHERE student_id = ?').run(s.id);
  otp.consume(target, 'reset');
  res.json({ ok: true });
}));

app.get('/api/me', student, (req, res) => {
  const s = req.student;
  const a = db.prepare('SELECT * FROM attempts WHERE student_id = ?').get(s.id);
  res.json({
    ok: true,
    student: { regNo: s.reg_no, name: s.name, college: s.college, category: s.category, status: s.status, statusNote: s.status_note },
    approvalRequired: settings().require_approval === '1',
    attempt: a ? { status: a.status, current: a.current_index, total: a.total, pledged: !!a.pledge_at, dq: !!a.dq } : null,
    timeline: timeline(),
  });
});

// =====================================================================
// Quiz engine — questions leave the server one at a time; deadlines live on the server.
// =====================================================================
function buildPaper() {
  const items = db.prepare('SELECT id, slot, options, time_limit FROM items ORDER BY slot, variant').all();
  const bySlot = new Map();
  for (const it of items) { if (!bySlot.has(it.slot)) bySlot.set(it.slot, []); bySlot.get(it.slot).push(it); }
  let slots = [...bySlot.keys()].sort((a, b) => a - b);
  if (settings().shuffle_questions === '1') slots = U.shuffle(slots);
  return slots.map(slot => {
    const variants = bySlot.get(slot);
    const it = variants[crypto.randomInt(variants.length)];
    const n = JSON.parse(it.options).length;
    return { item_id: it.id, perm: U.shuffle([...Array(n).keys()]), time_limit: it.time_limit };
  });
}

// Advance past expired questions, serve the next one, close the attempt at the hard close time.
function advance(attemptId, now) {
  const grace = num('grace_seconds') * 1000;
  const t = timeline(now);
  return tx(() => {
    for (;;) {
      const a = db.prepare('SELECT * FROM attempts WHERE id = ?').get(attemptId);
      if (a.status !== 'in_progress') return { attempt: a };
      if (now >= t.close) {
        db.prepare("UPDATE attempts SET status = 'closed', finished_at = ? WHERE id = ?").run(t.close, a.id);
        continue;
      }
      if (a.current_index >= a.total) {
        db.prepare("UPDATE attempts SET status = 'completed', finished_at = ? WHERE id = ?").run(now, a.id);
        continue;
      }
      const r = db.prepare('SELECT * FROM responses WHERE attempt_id = ? AND q_index = ?').get(a.id, a.current_index);
      if (r.served_at == null) {
        const deadline = Math.min(now + r.time_limit * 1000, t.close);
        db.prepare('UPDATE responses SET served_at = ?, deadline = ? WHERE attempt_id = ? AND q_index = ?').run(now, deadline, a.id, r.q_index);
        return { attempt: a, response: { ...r, served_at: now, deadline } };
      }
      if (now > r.deadline + grace) {
        db.prepare('UPDATE responses SET time_ms = ? WHERE attempt_id = ? AND q_index = ?').run(r.time_limit * 1000, a.id, r.q_index);
        db.prepare('UPDATE attempts SET current_index = current_index + 1 WHERE id = ?').run(a.id);
        continue;
      }
      return { attempt: a, response: r };
    }
  });
}

function questionPayload(state, now) {
  const a = state.attempt;
  if (!state.response) return { ok: true, done: true, attemptStatus: a.status, answered: db.prepare('SELECT COUNT(*) c FROM responses WHERE attempt_id = ? AND chosen IS NOT NULL').get(a.id).c, total: a.total };
  const r = state.response;
  const it = db.prepare('SELECT section, stem, options, image FROM items WHERE id = ?').get(r.item_id);
  const opts = JSON.parse(it.options);
  const perm = JSON.parse(r.perm);
  return {
    ok: true, done: false, qIndex: r.q_index, total: a.total, section: it.section,
    stem: it.stem, options: perm.map(i => opts[i]), image: !!it.image,
    timeLimit: r.time_limit, deadline: r.deadline, serverNow: now, remainingMs: Math.max(0, r.deadline - now),
  };
}

app.post('/api/quiz/start', student, limited('start', 30, 60000), (req, res) => {
  const s = req.student, now = Date.now(), t = timeline(now);
  if (settings().require_approval === '1' && s.status !== 'approved')
    return bad(res, 403, s.status === 'rejected' ? 'Your registration was not approved.' : 'Your registration is still awaiting verification.');
  let a = db.prepare('SELECT * FROM attempts WHERE student_id = ?').get(s.id);
  if (!a) {
    if (now < t.start) return bad(res, 403, 'The quiz has not started yet.', { timeline: t });
    if (now >= t.lateCutoff) return bad(res, 403, 'Entry closed ' + num('late_join_minutes') + ' minutes after the start.', { timeline: t });
    if (req.body.pledge !== true) return bad(res, 400, 'Please tick the integrity pledge.');
    const paper = buildPaper();
    if (!paper.length) return bad(res, 503, 'The question paper is not loaded yet.');
    try {
      tx(() => {
        const r = db.prepare('INSERT INTO attempts (student_id, pledge_at, started_at, total, ip_start, ua_start) VALUES (?,?,?,?,?,?)')
          .run(s.id, now, now, paper.length, ip(req), ua(req));
        const ins = db.prepare('INSERT INTO responses (attempt_id, q_index, item_id, perm, time_limit) VALUES (?,?,?,?,?)');
        paper.forEach((p, i) => ins.run(r.lastInsertRowid, i, p.item_id, JSON.stringify(p.perm), p.time_limit));
      });
    } catch (e) { if (!/UNIQUE/.test(e.message)) throw e; } // double click: the attempt already exists
    a = db.prepare('SELECT * FROM attempts WHERE student_id = ?').get(s.id);
    logEvent(s.id, a.id, 'start', null, req);
  } else if (a.status === 'in_progress') {
    logEvent(s.id, a.id, 'resume', 'at question ' + (a.current_index + 1), req);
  }
  res.json(questionPayload(advance(a.id, now), now));
});

app.get('/api/quiz/current', student, (req, res) => {
  const a = db.prepare('SELECT * FROM attempts WHERE student_id = ?').get(req.student.id);
  if (!a) return bad(res, 404, 'No attempt yet.');
  const now = Date.now();
  res.json(questionPayload(advance(a.id, now), now));
});

app.post('/api/quiz/answer', student, (req, res) => {
  const now = Date.now();
  const a = db.prepare('SELECT * FROM attempts WHERE student_id = ?').get(req.student.id);
  if (!a) return bad(res, 404, 'No attempt yet.');
  const qIndex = Number(req.body.qIndex);
  const choice = req.body.choice === null || req.body.choice === undefined ? null : Number(req.body.choice);
  const grace = num('grace_seconds') * 1000;
  let note = null;
  tx(() => {
    const cur = db.prepare('SELECT * FROM attempts WHERE id = ?').get(a.id);
    if (cur.status !== 'in_progress' || cur.current_index !== qIndex) { note = 'stale'; return; }
    const r = db.prepare('SELECT * FROM responses WHERE attempt_id = ? AND q_index = ?').get(a.id, qIndex);
    if (r.served_at == null || now > r.deadline + grace) { note = 'late'; return; }
    const perm = JSON.parse(r.perm);
    const chosen = choice === null || !(choice >= 0 && choice < perm.length) ? null : perm[choice];
    const timeMs = Math.min(now - r.served_at, r.time_limit * 1000);
    db.prepare('UPDATE responses SET answered_at = ?, chosen = ?, time_ms = ? WHERE attempt_id = ? AND q_index = ?')
      .run(now, chosen, chosen === null ? r.time_limit * 1000 : timeMs, a.id, qIndex);
    db.prepare('UPDATE attempts SET current_index = current_index + 1 WHERE id = ?').run(a.id);
  });
  if (note === 'late') logEvent(req.student.id, a.id, 'late_answer', null, req, qIndex);
  const payload = questionPayload(advance(a.id, now), now);
  payload.accepted = note === null;
  res.json(payload);
});

app.get('/api/quiz/image', student, (req, res) => {
  const a = db.prepare("SELECT * FROM attempts WHERE student_id = ? AND status = 'in_progress'").get(req.student.id);
  if (!a || Number(req.query.q) !== a.current_index) return res.status(404).end();
  const r = db.prepare('SELECT item_id, served_at FROM responses WHERE attempt_id = ? AND q_index = ?').get(a.id, a.current_index);
  if (!r || r.served_at == null) return res.status(404).end();
  const it = db.prepare('SELECT image FROM items WHERE id = ?').get(r.item_id);
  if (!it || !it.image) return res.status(404).end();
  const file = path.join(DATA_DIR, 'media', path.basename(it.image));
  if (!fs.existsSync(file)) return res.status(404).end();
  res.set('Cache-Control', 'no-store');
  res.sendFile(file);
});

const EVENT_TYPES = new Set(['hidden', 'blur', 'fs_exit', 'fs_unsupported', 'copy', 'paste', 'contextmenu', 'devtools_key', 'print_key', 'multi_tab', 'resize', 'offline', 'online', 'unload']);
app.post('/api/quiz/event', student, (req, res) => {
  const type = String(req.body.type || '');
  if (!EVENT_TYPES.has(type)) return bad(res, 400, 'Unknown event');
  if (!U.rateLimit('ev:' + req.student.id, 120, 60000)) return res.json({ ok: true });
  const a = db.prepare('SELECT id, current_index FROM attempts WHERE student_id = ?').get(req.student.id);
  logEvent(req.student.id, a ? a.id : null, type, req.body.detail, req, a ? a.current_index : null);
  res.json({ ok: true });
});

// =====================================================================
// Results, review, challenges, certificates
// =====================================================================
function certCode(regNo) { return 'YM27-' + crypto.createHmac('sha256', APP_SECRET).update(regNo).digest('hex').slice(0, 10).toUpperCase(); }
function awardFor(rank) { return rank === 1 ? 'First Position' : rank === 2 ? 'Second Position' : null; }

app.get('/api/results/me', student, (req, res) => {
  const S = settings();
  const a = db.prepare('SELECT * FROM attempts WHERE student_id = ?').get(req.student.id);
  if (S.results_status === 'hidden') return res.json({ ok: true, published: false, attempted: !!a });
  if (!a) return res.json({ ok: true, published: true, attempted: false });
  const { rows, items, eligible } = computeResults();
  const me = rows.find(r => r.student_id === req.student.id);
  const neg = num('negative_mark');
  const review = me.responses.map(r => {
    const it = items.get(r.item_id);
    const perm = JSON.parse(r.perm);
    const disp = perm.map(i => it.options[i]);
    const { mark, outcome } = markResponse(r, it, neg);
    return {
      qIndex: r.q_index, section: it.section, stem: it.stem, options: disp,
      yours: r.chosen === null ? null : perm.indexOf(r.chosen),
      correct: it.acceptedList.map(i => perm.indexOf(i)), dropped: !!it.dropped,
      explanation: it.explanation, mark, outcome, timeS: r.time_ms != null ? r.time_ms / 1000 : null,
      itemId: it.id,
    };
  });
  const mine = db.prepare('SELECT item_id, status, response FROM challenges WHERE student_id = ?').all(req.student.id);
  res.json({
    ok: true, published: true, resultsStatus: S.results_status, attempted: true,
    score: me.score, correct: me.correct, wrong: me.wrong, unanswered: me.unanswered, timeS: me.timeMs / 1000,
    rank: me.rank, of: eligible.length, dq: !!me.dq, sections: me.sections, review,
    challengeOpen: S.challenge_open === '1', challenges: mine,
    certificate: S.results_status === 'final' && !me.dq,
  });
});

app.post('/api/challenge', student, (req, res) => {
  if (settings().challenge_open !== '1') return bad(res, 403, 'The challenge window is closed.');
  const a = db.prepare('SELECT id FROM attempts WHERE student_id = ?').get(req.student.id);
  const r = a && db.prepare('SELECT item_id FROM responses WHERE attempt_id = ? AND q_index = ?').get(a.id, Number(req.body.qIndex));
  if (!r) return bad(res, 400, 'Question not found in your paper.');
  const text = String(req.body.text || '').trim();
  if (text.length < 10) return bad(res, 400, 'Please explain the challenge, with a reference if you have one.');
  if (db.prepare('SELECT 1 FROM challenges WHERE student_id = ? AND item_id = ?').get(req.student.id, r.item_id)) return bad(res, 409, 'You have already challenged this question.');
  db.prepare('INSERT INTO challenges (student_id, item_id, q_index, text, created_at) VALUES (?,?,?,?,?)').run(req.student.id, r.item_id, Number(req.body.qIndex), text.slice(0, 2000), Date.now());
  res.json({ ok: true });
});

app.get('/api/ranklist', (req, res) => {
  const S = settings();
  if (S.results_status === 'hidden') return res.json({ ok: true, published: false });
  const { eligible } = computeResults();
  const size = num('public_ranklist_size');
  res.json({
    ok: true, published: true, resultsStatus: S.results_status, participants: eligible.length,
    rows: eligible.filter(r => r.rank <= size).map(r => ({ rank: r.rank, name: r.name, college: r.college, score: r.score, timeS: Math.round(r.timeMs / 100) / 10 })),
  });
});

app.get('/api/certificate', student, (req, res) => {
  const S = settings();
  if (S.results_status !== 'final') return bad(res, 403, 'Certificates are issued after the final rank list.');
  const { rows } = computeResults();
  const me = rows.find(r => r.student_id === req.student.id);
  if (!me) return bad(res, 404, 'Certificates go to students who took the quiz.');
  if (me.dq) return bad(res, 403, 'No certificate is available for this attempt.');
  res.json({
    ok: true, name: me.name, college: me.college, category: me.category, regNo: me.reg_no,
    award: awardFor(me.rank), rank: me.rank, code: certCode(me.reg_no),
    title: S.quiz_title, subtitle: S.quiz_subtitle, org: S.org_name, date: num('start_at'),
    sign1: { name: S.cert_sign1_name, title: S.cert_sign1_title }, sign2: { name: S.cert_sign2_name, title: S.cert_sign2_title },
  });
});

app.get('/api/verify/:code', limited('verify', 60, 60000), (req, res) => {
  const S = settings();
  if (S.results_status !== 'final') return res.json({ ok: true, valid: false });
  const { rows } = computeResults();
  const hit = rows.find(r => !r.dq && certCode(r.reg_no) === String(req.params.code).toUpperCase());
  if (!hit) return res.json({ ok: true, valid: false });
  res.json({ ok: true, valid: true, name: hit.name, college: hit.college, award: awardFor(hit.rank) || 'Participation', title: S.quiz_title });
});

// =====================================================================
// Admin
// =====================================================================
app.post('/api/admin/login', limited('alogin', 10, 10 * 60000), (req, res) => {
  const given = Buffer.from(String(req.body.password || ''));
  const want = Buffer.from(ADMIN_PASSWORD);
  if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) return bad(res, 401, 'Wrong password.');
  const tok = U.token();
  db.prepare('INSERT INTO admin_sessions (token, created_at) VALUES (?, ?)').run(U.sha(tok), Date.now());
  setCookie(res, 'ym_a', tok, 12 * 3600);
  res.json({ ok: true });
});
app.post('/api/admin/logout', admin, (req, res) => { setCookie(res, 'ym_a', '', 0); res.json({ ok: true }); });

app.get('/api/admin/stats', admin, (req, res) => {
  const t = timeline();
  const reg = Object.fromEntries(db.prepare('SELECT status, COUNT(*) c FROM students GROUP BY status').all().map(r => [r.status, r.c]));
  const att = Object.fromEntries(db.prepare('SELECT status, COUNT(*) c FROM attempts GROUP BY status').all().map(r => [r.status, r.c]));
  const progress = db.prepare("SELECT current_index q, COUNT(*) c FROM attempts WHERE status = 'in_progress' GROUP BY current_index ORDER BY q").all();
  const recent = db.prepare('SELECT type, COUNT(*) c FROM events WHERE at > ? GROUP BY type ORDER BY c DESC').all(Date.now() - 5 * 60000);
  const items = db.prepare('SELECT COUNT(*) n, COUNT(DISTINCT slot) slots FROM items').get();
  const challenges = db.prepare("SELECT COUNT(*) c FROM challenges WHERE status = 'open'").get().c;
  res.json({ ok: true, timeline: t, reg, att, progress, recent, items, challenges, otpChannel: otp.CHANNEL });
});

app.get('/api/admin/settings', admin, (req, res) => res.json({ ok: true, settings: settings(), keys: Object.keys(DEFAULTS) }));
app.post('/api/admin/settings', admin, (req, res) => {
  const body = req.body || {};
  try {
    for (const [k, v] of Object.entries(body)) {
      if (k === 'start_at_ist') {
        const ms = Date.parse(String(v) + (String(v).length === 16 ? ':00' : '') + '+05:30');
        if (!Number.isFinite(ms)) throw new Error('Start time is not a valid date');
        setSetting('start_at', ms);
      } else if (k in DEFAULTS) setSetting(k, v);
    }
  } catch (e) { return bad(res, 400, e.message); }
  res.json({ ok: true, settings: settings() });
});

app.get('/api/admin/students', admin, (req, res) => {
  const st = req.query.status;
  const rows = db.prepare(`SELECT id, reg_no, name, email, mobile, nmo_id, college, category, district, status, status_note,
    consent_research, otp_verified, created_at, id_doc IS NOT NULL has_doc FROM students ${st ? 'WHERE status = ?' : ''} ORDER BY id`).all(...(st ? [st] : []));
  // Help spot duplicates under different identifiers: same name + college.
  const key = r => (r.name + '|' + r.college).toLowerCase().replace(/\s+/g, ' ');
  const counts = {}; for (const r of db.prepare('SELECT name, college FROM students').all()) counts[key(r)] = (counts[key(r)] || 0) + 1;
  for (const r of rows) r.possible_duplicate = counts[key(r)] > 1;
  res.json({ ok: true, rows });
});
app.post('/api/admin/students/status', admin, (req, res) => {
  const ids = (req.body.ids || []).map(Number).filter(Boolean);
  const status = req.body.status;
  if (!['approved', 'rejected', 'pending'].includes(status) || !ids.length) return bad(res, 400, 'Bad request');
  const up = db.prepare('UPDATE students SET status = ?, status_note = ? WHERE id = ?');
  tx(() => ids.forEach(id => up.run(status, req.body.note || null, id)));
  res.json({ ok: true, updated: ids.length });
});
app.get('/api/admin/students/:id/iddoc', admin, (req, res) => {
  const s = db.prepare('SELECT id_doc FROM students WHERE id = ?').get(Number(req.params.id));
  if (!s || !s.id_doc) return res.status(404).end();
  res.sendFile(path.join(DATA_DIR, 'iddocs', path.basename(s.id_doc)));
});

const ITEM_COLS = ['slot', 'variant', 'section', 'difficulty', 'time_limit', 'stem', 'option_a', 'option_b', 'option_c', 'option_d', 'option_e', 'answer', 'explanation', 'image'];
app.post('/api/admin/items/import', admin, memUpload.single('file'), (req, res) => {
  if (db.prepare('SELECT COUNT(*) c FROM attempts').get().c)
    return bad(res, 409, 'Attempts already exist. Use Danger zone → "Clear all attempts" (dry runs only) before replacing the bank.');
  const text = req.file ? req.file.buffer.toString('utf8') : String(req.body.csv || '');
  const rows = U.parseCSV(text);
  if (rows.length < 2) return bad(res, 400, 'The CSV has no question rows.');
  const head = rows[0].map(h => h.trim().toLowerCase());
  const idx = Object.fromEntries(ITEM_COLS.map(c => [c, head.indexOf(c)]));
  for (const c of ['slot', 'variant', 'stem', 'option_a', 'option_b', 'answer']) if (idx[c] < 0) return bad(res, 400, `Missing column "${c}". Use the template.`);
  const errors = [], items = [];
  rows.slice(1).forEach((r, n) => {
    const g = c => (idx[c] >= 0 ? String(r[idx[c]] ?? '').trim() : '');
    const line = n + 2;
    const opts = ['option_a', 'option_b', 'option_c', 'option_d', 'option_e'].map(g).filter(Boolean);
    const ans = g('answer').toUpperCase();
    const ansIdx = 'ABCDE'.indexOf(ans);
    const slot = parseInt(g('slot'), 10);
    const tl = g('time_limit') ? parseInt(g('time_limit'), 10) : (g('image') ? 45 : 30);
    if (!Number.isInteger(slot) || slot < 1) errors.push(`Row ${line}: slot must be a whole number ≥ 1`);
    if (!g('variant')) errors.push(`Row ${line}: variant is empty`);
    if (!g('stem')) errors.push(`Row ${line}: question text is empty`);
    if (opts.length < 2) errors.push(`Row ${line}: needs at least two options`);
    if (ansIdx < 0 || ansIdx >= opts.length) errors.push(`Row ${line}: answer "${ans}" does not match a filled option`);
    if (!(tl >= 5 && tl <= 300)) errors.push(`Row ${line}: time_limit should be 5–300 seconds`);
    if (g('image') && !fs.existsSync(path.join(DATA_DIR, 'media', path.basename(g('image'))))) errors.push(`Row ${line}: image "${g('image')}" not uploaded yet (upload images first)`);
    items.push({ slot, variant: g('variant'), section: g('section'), difficulty: g('difficulty').toLowerCase(), time_limit: tl, stem: g('stem'), options: opts, answer: ansIdx, explanation: g('explanation'), image: g('image') ? path.basename(g('image')) : null });
  });
  const seen = new Set();
  for (const it of items) { const k = it.slot + '/' + it.variant; if (seen.has(k)) errors.push(`Duplicate slot ${it.slot} variant ${it.variant}`); seen.add(k); }
  if (errors.length) return bad(res, 400, 'Fix these rows and upload again.', { errors: errors.slice(0, 50) });
  tx(() => {
    db.exec('DELETE FROM challenges; DELETE FROM items;');
    const ins = db.prepare('INSERT INTO items (slot, variant, section, difficulty, time_limit, stem, options, answer, explanation, image) VALUES (?,?,?,?,?,?,?,?,?,?)');
    for (const it of items) ins.run(it.slot, it.variant, it.section, it.difficulty, it.time_limit, it.stem, JSON.stringify(it.options), it.answer, it.explanation, it.image);
  });
  const slots = new Set(items.map(i => i.slot)).size;
  const perSlot = {}; items.forEach(i => perSlot[i.slot] = (perSlot[i.slot] || 0) + 1);
  const uneven = Object.entries(perSlot).filter(([, c]) => c !== perSlot[items[0].slot]).map(([s]) => s);
  const totalTime = Object.keys(perSlot).reduce((s, slot) => s + Math.max(...items.filter(i => String(i.slot) === slot).map(i => i.time_limit)), 0);
  res.json({ ok: true, imported: items.length, slots, uneven, maxPaperMinutes: Math.round(totalTime / 6) / 10 });
});
app.get('/api/admin/items', admin, (req, res) => {
  const rows = db.prepare('SELECT * FROM items ORDER BY slot, variant').all().map(i => ({ ...i, options: JSON.parse(i.options), accepted: i.accepted ? JSON.parse(i.accepted) : null }));
  res.json({ ok: true, rows });
});
app.get('/api/admin/items/template.csv', admin, (req, res) => {
  res.type('text/csv').attachment('question_bank_template.csv').send(fs.readFileSync(path.join(__dirname, '..', 'sample', 'question_bank_template.csv')));
});
app.post('/api/admin/items/:id/key', admin, (req, res) => {
  const it = db.prepare('SELECT * FROM items WHERE id = ?').get(Number(req.params.id));
  if (!it) return bad(res, 404, 'Item not found');
  const n = JSON.parse(it.options).length;
  const accepted = Array.isArray(req.body.accepted) ? [...new Set(req.body.accepted.map(Number))].filter(i => i >= 0 && i < n) : null;
  if (accepted && !accepted.length) return bad(res, 400, 'Keep at least one accepted option, or withdraw the item.');
  db.prepare('UPDATE items SET accepted = ?, dropped = ? WHERE id = ?').run(accepted ? JSON.stringify(accepted) : null, req.body.dropped ? 1 : 0, it.id);
  res.json({ ok: true });
});
app.post('/api/admin/media', admin, memUpload.array('files', 50), (req, res) => {
  const saved = [];
  for (const f of req.files || []) {
    if (!/^image\/(png|jpeg|webp|gif)$/.test(f.mimetype)) continue;
    const name = path.basename(f.originalname).replace(/[^A-Za-z0-9._-]/g, '_');
    fs.writeFileSync(path.join(DATA_DIR, 'media', name), f.buffer);
    saved.push(name);
  }
  res.json({ ok: true, saved });
});
app.get('/api/admin/media/:name', admin, (req, res) => {
  const file = path.join(DATA_DIR, 'media', path.basename(req.params.name));
  fs.existsSync(file) ? res.sendFile(file) : res.status(404).end();
});

app.get('/api/admin/results', admin, (req, res) => {
  const { rows, items } = computeResults();
  computeFlags(rows, items);
  rows.sort((a, b) => (a.rank ?? 1e9) - (b.rank ?? 1e9));
  res.json({
    ok: true, rows: rows.map(r => ({
      attemptId: r.id, regNo: r.reg_no, name: r.name, college: r.college, category: r.category, status: r.status,
      rank: r.rank, score: r.score, correct: r.correct, wrong: r.wrong, unanswered: r.unanswered,
      timeS: Math.round(r.timeMs / 100) / 10, dq: !!r.dq, dqReason: r.dq_reason, reviewNote: r.review_note, flags: r.flags, notes: r.notes,
    })),
  });
});
app.get('/api/admin/attempt/:id', admin, (req, res) => {
  const a = db.prepare('SELECT a.*, s.reg_no, s.name, s.college FROM attempts a JOIN students s ON s.id = a.student_id WHERE a.id = ?').get(Number(req.params.id));
  if (!a) return bad(res, 404, 'Not found');
  const items = itemMap();
  const neg = num('negative_mark');
  const responses = db.prepare('SELECT * FROM responses WHERE attempt_id = ? ORDER BY q_index').all(a.id).map(r => {
    const it = items.get(r.item_id);
    return { q: r.q_index + 1, slot: it.slot, variant: it.variant, difficulty: it.difficulty, stem: it.stem.slice(0, 120),
      chosen: r.chosen == null ? null : 'ABCDE'[r.chosen], key: it.acceptedList.map(i => 'ABCDE'[i]).join('/'),
      outcome: markResponse(r, it, neg).outcome, timeS: r.time_ms != null ? r.time_ms / 1000 : null, servedAt: r.served_at };
  });
  const events = db.prepare('SELECT type, detail, q_index, ip, ua, at FROM events WHERE student_id = ? ORDER BY at').all(a.student_id);
  const sessions = db.prepare('SELECT ip, ua, created_at, revoked FROM sessions WHERE student_id = ? ORDER BY created_at').all(a.student_id);
  res.json({ ok: true, attempt: a, responses, events, sessions });
});
app.post('/api/admin/attempt/:id/review', admin, (req, res) => {
  db.prepare('UPDATE attempts SET dq = ?, dq_reason = ?, review_note = ? WHERE id = ?')
    .run(req.body.dq ? 1 : 0, req.body.dq ? String(req.body.reason || '') : null, req.body.note ? String(req.body.note) : null, Number(req.params.id));
  res.json({ ok: true });
});

app.get('/api/admin/item-analysis', admin, (req, res) => res.json({ ok: true, ...itemAnalysis() }));

app.get('/api/admin/challenges', admin, (req, res) => {
  res.json({ ok: true, rows: db.prepare(`SELECT c.*, s.reg_no, s.name, i.slot, i.variant, i.stem, i.options, i.answer, i.accepted, i.dropped
    FROM challenges c JOIN students s ON s.id = c.student_id JOIN items i ON i.id = c.item_id ORDER BY c.item_id, c.created_at`).all()
    .map(r => ({ ...r, options: JSON.parse(r.options), accepted: r.accepted ? JSON.parse(r.accepted) : null })) });
});
app.post('/api/admin/challenges/:id', admin, (req, res) => {
  if (!['open', 'upheld', 'rejected'].includes(req.body.status)) return bad(res, 400, 'Bad status');
  db.prepare('UPDATE challenges SET status = ?, response = ? WHERE id = ?').run(req.body.status, String(req.body.response || ''), Number(req.params.id));
  res.json({ ok: true });
});

function sendCSV(res, name, rows) { res.type('text/csv').attachment(name).send('﻿' + U.toCSV(rows)); }
const ist = ms => ms ? new Date(ms).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }) : '';
app.get('/api/admin/export/:what', admin, (req, res) => {
  const w = req.params.what;
  if (w === 'registrations.csv') {
    const rows = db.prepare('SELECT * FROM students ORDER BY id').all();
    return sendCSV(res, w, [['reg_no', 'name', 'email', 'mobile', 'nmo_id', 'college', 'category', 'district', 'status', 'consent_research', 'registered_at'],
      ...rows.map(r => [r.reg_no, r.name, r.email, r.mobile, r.nmo_id, r.college, r.category, r.district, r.status, r.consent_research, ist(r.created_at)])]);
  }
  if (w === 'results.csv') {
    const { rows, items } = computeResults(); computeFlags(rows, items);
    rows.sort((a, b) => (a.rank ?? 1e9) - (b.rank ?? 1e9));
    const secs = [...new Set([...items.values()].map(i => i.section || '-'))].sort();
    return sendCSV(res, w, [['rank', 'reg_no', 'name', 'college', 'category', 'district', 'score', 'correct', 'wrong', 'unanswered', 'total_time_s', ...secs.map(s => 'section_' + s), 'status', 'disqualified', 'dq_reason', 'flags', 'notes'],
      ...rows.map(r => [r.rank ?? '', r.reg_no, r.name, r.college, r.category, r.district, r.score, r.correct, r.wrong, r.unanswered, (r.timeMs / 1000).toFixed(1), ...secs.map(s => r.sections[s] ?? 0), r.status, r.dq ? 'yes' : '', r.dq_reason || '', r.flags.join(' | '), r.notes.join(' | ')])]);
  }
  if (w === 'responses.csv') {
    // Anonymised unless the student consented to research use? Organisers need full data for audit; consent column included.
    const rows = db.prepare(`SELECT s.reg_no, s.consent_research, r.q_index, i.slot, i.variant, i.section, r.chosen, i.answer, i.accepted, i.dropped, r.time_ms, r.served_at, r.answered_at
      FROM responses r JOIN attempts a ON a.id = r.attempt_id JOIN students s ON s.id = a.student_id JOIN items i ON i.id = r.item_id ORDER BY s.reg_no, r.q_index`).all();
    return sendCSV(res, w, [['reg_no', 'consent_research', 'q_no', 'slot', 'variant', 'section', 'chosen', 'key', 'withdrawn', 'time_ms', 'served_at', 'answered_at'],
      ...rows.map(r => [r.reg_no, r.consent_research, r.q_index + 1, r.slot, r.variant, r.section, r.chosen == null ? '' : 'ABCDE'[r.chosen], (r.accepted ? JSON.parse(r.accepted) : [r.answer]).map(i => 'ABCDE'[i]).join('/'), r.dropped ? 'yes' : '', r.time_ms ?? '', ist(r.served_at), ist(r.answered_at)])]);
  }
  if (w === 'events.csv') {
    const rows = db.prepare('SELECT s.reg_no, e.* FROM events e LEFT JOIN students s ON s.id = e.student_id ORDER BY e.at').all();
    return sendCSV(res, w, [['reg_no', 'type', 'detail', 'question', 'ip', 'user_agent', 'time'], ...rows.map(r => [r.reg_no, r.type, r.detail, r.q_index == null ? '' : r.q_index + 1, r.ip, r.ua, ist(r.at)])]);
  }
  if (w === 'item_analysis.csv') {
    const ia = itemAnalysis();
    return sendCSV(res, w, [['slot', 'variant', 'section', 'difficulty_label', 'n', 'p_value', 'discrimination_index', 'point_biserial', 'A', 'B', 'C', 'D', 'E', 'unanswered', 'key', 'non_functional_distractors', 'mean_time_s', 'withdrawn', 'stem'],
      ...ia.items.map(i => [i.slot, i.variant, i.section, i.difficulty, i.n, i.p?.toFixed(3) ?? '', i.di?.toFixed(3) ?? '', i.rpb?.toFixed(3) ?? '', ...[0, 1, 2, 3, 4].map(k => i.choiceCounts[k] ?? ''), i.unanswered, i.key.map(k => 'ABCDE'[k]).join('/'), i.nonFunctionalDistractors ?? '', i.meanTimeS?.toFixed(1) ?? '', i.dropped ? 'yes' : '', i.stem])]);
  }
  bad(res, 404, 'Unknown export');
});

app.post('/api/admin/reset', admin, (req, res) => {
  if (req.body.confirm !== 'RESET') return bad(res, 400, 'Type RESET to confirm.');
  tx(() => {
    db.exec('DELETE FROM challenges; DELETE FROM responses; DELETE FROM events; DELETE FROM attempts;');
    if (req.body.what === 'everything') db.exec("DELETE FROM sessions; DELETE FROM otps; DELETE FROM students; DELETE FROM sqlite_sequence WHERE name = 'students';");
  });
  res.json({ ok: true });
});

app.get('/favicon.ico', (req, res) => res.status(204).end());
// ---------- static ----------
app.use(express.static(path.join(__dirname, '..', 'public'), { extensions: ['html'], maxAge: '5m' }));
app.use('/api', (req, res) => bad(res, 404, 'Not found'));
app.use((err, req, res, next) => { console.error(err); bad(res, 500, 'Something went wrong on the server. Please try again.'); });

const PORT = Number(process.env.PORT || 3000);
if (require.main === module) app.listen(PORT, () => console.log(`Yuva Medha quiz running on http://localhost:${PORT}  (OTP: ${otp.CHANNEL})`));
module.exports = app;
