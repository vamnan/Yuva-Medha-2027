'use strict';
// Scoring, ranking, integrity flags and item analysis. Everything is computed from the stored
// responses at query time, so a key correction or a withdrawn item re-scores every student at once.
const { db, num } = require('./db');

function itemMap() {
  const m = new Map();
  for (const it of db.prepare('SELECT * FROM items').all()) {
    it.options = JSON.parse(it.options);
    it.acceptedList = it.accepted ? JSON.parse(it.accepted) : [it.answer];
    m.set(it.id, it);
  }
  return m;
}

function markResponse(r, it, neg) {
  if (it.dropped) return { mark: 1, outcome: 'dropped' };
  if (r.chosen === null || r.chosen === undefined) return { mark: 0, outcome: 'unanswered' };
  if (it.acceptedList.includes(r.chosen)) return { mark: 1, outcome: 'correct' };
  return { mark: -neg, outcome: 'wrong' };
}

function computeResults() {
  const items = itemMap();
  const neg = num('negative_mark');
  const attempts = db.prepare(`
    SELECT a.*, s.reg_no, s.name, s.college, s.category, s.district, s.email, s.mobile, s.consent_research
    FROM attempts a JOIN students s ON s.id = a.student_id`).all();
  const byAttempt = new Map();
  for (const r of db.prepare('SELECT * FROM responses ORDER BY attempt_id, q_index').all()) {
    if (!byAttempt.has(r.attempt_id)) byAttempt.set(r.attempt_id, []);
    byAttempt.get(r.attempt_id).push(r);
  }
  const rows = attempts.map(a => {
    const resp = byAttempt.get(a.id) || [];
    let score = 0, correct = 0, wrong = 0, unanswered = 0, timeMs = 0;
    const sections = {};
    for (const r of resp) {
      const it = items.get(r.item_id);
      const { mark, outcome } = markResponse(r, it, neg);
      score += mark;
      if (outcome === 'correct' || outcome === 'dropped') correct++;
      else if (outcome === 'wrong') wrong++;
      else unanswered++;
      timeMs += (r.time_ms != null ? r.time_ms : r.time_limit * 1000);
      const sec = it.section || '-';
      sections[sec] = (sections[sec] || 0) + mark;
    }
    return { ...a, score: Math.round(score * 100) / 100, correct, wrong, unanswered, timeMs, sections, responses: resp };
  });

  // Rank: eligible = not disqualified. Score desc, then total time asc; exact ties share a position.
  const eligible = rows.filter(r => !r.dq).sort((x, y) => (y.score - x.score) || (x.timeMs - y.timeMs));
  let prev = null, rank = 0;
  eligible.forEach((r, i) => {
    if (!prev || prev.score !== r.score || prev.timeMs !== r.timeMs) rank = i + 1;
    r.rank = rank; prev = r;
  });
  rows.filter(r => r.dq).forEach(r => { r.rank = null; });
  return { rows, items, eligible };
}

function computeFlags(rows, items) {
  const fastSec = num('fast_answer_seconds');
  const focusThreshold = num('focus_flag_threshold');
  const identThreshold = num('identical_wrong_threshold');
  const neg = num('negative_mark');

  // Empirical item difficulty, so "hard" also means "few students got it right".
  const itemStats = new Map();
  for (const r of rows) for (const resp of r.responses) {
    const it = items.get(resp.item_id);
    const s = itemStats.get(it.id) || { n: 0, c: 0 };
    s.n++; if (markResponse(resp, it, neg).outcome === 'correct') s.c++;
    itemStats.set(it.id, s);
  }
  const isHard = it => {
    const s = itemStats.get(it.id);
    return (it.difficulty || '').toLowerCase() === 'hard' || (s && s.n >= 10 && s.c / s.n < 0.3);
  };

  const evCounts = new Map();
  for (const e of db.prepare('SELECT attempt_id, type, COUNT(*) c FROM events WHERE attempt_id IS NOT NULL GROUP BY attempt_id, type').all()) {
    if (!evCounts.has(e.attempt_id)) evCounts.set(e.attempt_id, {});
    evCounts.get(e.attempt_id)[e.type] = e.c;
  }
  // IPs per student (sessions + attempt start) to find shared networks/devices.
  const ipsByStudent = new Map();
  for (const s of db.prepare('SELECT DISTINCT student_id, ip FROM sessions WHERE ip IS NOT NULL').all()) {
    if (!ipsByStudent.has(s.student_id)) ipsByStudent.set(s.student_id, new Set());
    ipsByStudent.get(s.student_id).add(s.ip);
  }
  const studentsByIp = new Map();
  for (const r of rows) for (const ip of (ipsByStudent.get(r.student_id) || [])) {
    if (!studentsByIp.has(ip)) studentsByIp.set(ip, new Set());
    studentsByIp.get(ip).add(r.reg_no);
  }
  // Identical wrong answers: same item, same wrong option.
  const wrongBuckets = new Map();
  for (const r of rows) for (const resp of r.responses) {
    const it = items.get(resp.item_id);
    if (markResponse(resp, it, neg).outcome !== 'wrong') continue;
    const key = resp.item_id + ':' + resp.chosen;
    if (!wrongBuckets.has(key)) wrongBuckets.set(key, []);
    wrongBuckets.get(key).push(r.reg_no);
  }
  const pairCounts = new Map();
  for (const list of wrongBuckets.values()) {
    if (list.length > 60) continue; // a popular distractor is evidence of a bad item, not collusion
    for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
      const k = list[i] < list[j] ? list[i] + '|' + list[j] : list[j] + '|' + list[i];
      pairCounts.set(k, (pairCounts.get(k) || 0) + 1);
    }
  }
  const identPartners = new Map();
  for (const [k, c] of pairCounts) if (c >= identThreshold) {
    const [a, b] = k.split('|');
    (identPartners.get(a) || identPartners.set(a, []).get(a)).push(`${b} (${c})`);
    (identPartners.get(b) || identPartners.set(b, []).get(b)).push(`${a} (${c})`);
  }

  for (const r of rows) {
    const flags = [], notes = [];
    const ev = evCounts.get(r.id) || {};
    const focus = (ev.hidden || 0) + (ev.blur || 0) + (ev.fs_exit || 0);
    if (focus >= focusThreshold) flags.push(`Left the quiz screen ${focus}×`);
    const tamper = (ev.copy || 0) + (ev.paste || 0) + (ev.contextmenu || 0) + (ev.devtools_key || 0) + (ev.print_key || 0);
    if (tamper) flags.push(`Blocked copy/paste/shortcut attempts ${tamper}×`);
    if (ev.multi_tab) flags.push(`Quiz opened in a second tab ${ev.multi_tab}×`);
    if (ev.session_takeover) flags.push(`Logged in from another device during the quiz ${ev.session_takeover}×`);
    const ips = ipsByStudent.get(r.student_id) || new Set();
    // Hostel Wi-Fi and mobile carriers put many students behind one IP, so a shared or changing IP is
    // only a note — unless the same pair also shares identical wrong answers.
    if (ips.size > 2) notes.push(`${ips.size} different IP addresses`);
    const shared = new Set();
    for (const ip of ips) for (const other of (studentsByIp.get(ip) || [])) if (other !== r.reg_no) shared.add(other);
    const partners = new Set((identPartners.get(r.reg_no) || []).map(x => x.split(' ')[0]));
    const both = [...shared].filter(x => partners.has(x));
    if (both.length) flags.push(`Same IP AND identical wrong answers with ${both.slice(0, 4).join(', ')}`);
    if (shared.size) notes.push(`Shared IP with ${shared.size} other${shared.size > 1 ? 's' : ''}: ${[...shared].slice(0, 4).join(', ')}${shared.size > 4 ? '…' : ''}`);
    let fastHard = 0;
    for (const resp of r.responses) {
      const it = items.get(resp.item_id);
      if (resp.time_ms != null && resp.time_ms < fastSec * 1000 && isHard(it) &&
          markResponse(resp, it, neg).outcome === 'correct') fastHard++;
    }
    if (fastHard >= 2) flags.push(`${fastHard} hard items answered correctly in under ${fastSec}s`);
    if (identPartners.has(r.reg_no)) flags.push(`Identical wrong answers with ${identPartners.get(r.reg_no).slice(0, 4).join(', ')}`);
    r.flags = flags;
    r.notes = notes;
    r.events = ev;
  }
  return rows;
}

// Classical item analysis: difficulty (p), discrimination index (upper vs lower 27%), point-biserial,
// distractor counts and mean response time, per item variant.
function itemAnalysis() {
  const { rows, items } = computeResults();
  const neg = num('negative_mark');
  const scored = rows.filter(r => r.responses.length).sort((a, b) => b.score - a.score);
  const n = scored.length;
  const k = Math.max(1, Math.round(n * 0.27));
  const upper = new Set(scored.slice(0, k).map(r => r.id));
  const lower = new Set(scored.slice(n - k).map(r => r.id));
  const totals = new Map(scored.map(r => [r.id, r.score]));
  const out = [];
  for (const it of items.values()) {
    const recs = [];
    for (const r of scored) for (const resp of r.responses) if (resp.item_id === it.id) recs.push({ a: r.id, resp });
    const cnt = recs.length;
    const correctFlags = recs.map(x => markResponse(x.resp, it, neg).outcome === 'correct' ? 1 : 0);
    const c = correctFlags.reduce((s, v) => s + v, 0);
    const uRecs = recs.filter(x => upper.has(x.a)), lRecs = recs.filter(x => lower.has(x.a));
    const uc = uRecs.filter(x => markResponse(x.resp, it, neg).outcome === 'correct').length;
    const lc = lRecs.filter(x => markResponse(x.resp, it, neg).outcome === 'correct').length;
    const groupN = Math.max(uRecs.length, lRecs.length);
    const di = groupN ? (uc / Math.max(1, uRecs.length)) - (lc / Math.max(1, lRecs.length)) : null;
    // point-biserial with total score
    let rpb = null;
    if (cnt > 2 && c > 0 && c < cnt) {
      const xs = recs.map(x => totals.get(x.a));
      const mean = xs.reduce((s, v) => s + v, 0) / cnt;
      const sd = Math.sqrt(xs.reduce((s, v) => s + (v - mean) ** 2, 0) / cnt);
      const m1 = xs.filter((_, i) => correctFlags[i]).reduce((s, v) => s + v, 0) / c;
      const m0 = xs.filter((_, i) => !correctFlags[i]).reduce((s, v) => s + v, 0) / (cnt - c);
      const p = c / cnt;
      rpb = sd ? ((m1 - m0) / sd) * Math.sqrt(p * (1 - p)) : null;
    }
    const choiceCounts = it.options.map((_, i) => recs.filter(x => x.resp.chosen === i).length);
    const unanswered = recs.filter(x => x.resp.chosen === null).length;
    const answeredTimes = recs.filter(x => x.resp.time_ms != null).map(x => x.resp.time_ms);
    out.push({
      id: it.id, slot: it.slot, variant: it.variant, section: it.section, difficulty: it.difficulty,
      stem: it.stem, key: it.acceptedList, dropped: it.dropped, n: cnt,
      p: cnt ? c / cnt : null, di, rpb, choiceCounts, unanswered,
      meanTimeS: answeredTimes.length ? answeredTimes.reduce((s, v) => s + v, 0) / answeredTimes.length / 1000 : null,
      nonFunctionalDistractors: cnt ? it.options.filter((_, i) => !it.acceptedList.includes(i) && choiceCounts[i] / cnt < 0.05).length : null,
    });
  }
  out.sort((a, b) => a.slot - b.slot || String(a.variant).localeCompare(String(b.variant)));
  return { n, groupSize: k, items: out };
}

module.exports = { computeResults, computeFlags, itemAnalysis, markResponse, itemMap };
