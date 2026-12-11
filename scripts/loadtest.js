#!/usr/bin/env node
'use strict';
// Load test / dry run: registers N simulated students, approves them, opens the quiz now,
// and has every student take it at the same moment through the real API.
//
// Run it ONLY against a test copy (it changes the start time and adds students):
//   Server:  OTP_CHANNEL=off TRUST_PROXY=1 ADMIN_PASSWORD=test123 npm start
//   Test:    BASE=http://localhost:3000 ADMIN_PASSWORD=test123 N=300 node scripts/loadtest.js
// Options: N (students, default 100), THINK_MS (max pause before answering, default 1500),
//          SKIP_SETUP=1 (reuse students already registered by a previous run; they must not have attempted yet)

const BASE = process.env.BASE || 'http://localhost:3000';
const N = Number(process.env.N || 100);
const THINK = Number(process.env.THINK_MS || 1500);
const ADMIN = process.env.ADMIN_PASSWORD;
if (!ADMIN) { console.error('Set ADMIN_PASSWORD'); process.exit(1); }

const lat = [], byPath = {}, errors = {};
const sleep = ms => new Promise(r => setTimeout(r, ms));
function pct(arr, p) { if (!arr.length) return 0; const a = arr.slice().sort((x, y) => x - y); return a[Math.min(a.length - 1, Math.floor(p / 100 * a.length))]; }

class Client {
  constructor(i) { this.i = i; this.cookie = ''; this.ip = `10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}`; }
  async req(path, { body, form, method } = {}) {
    const headers = { 'X-Forwarded-For': this.ip, Cookie: this.cookie };
    let payload;
    if (form) payload = form; else if (body !== undefined) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
    const t0 = performance.now();
    const res = await fetch(BASE + path, { method: method || (payload ? 'POST' : 'GET'), headers, body: payload });
    const ms = performance.now() - t0;
    if (path.startsWith('/api/quiz')) { lat.push(ms); (byPath[path] = byPath[path] || []).push(ms); }
    const sc = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
    for (const c of sc) { const kv = c.split(';')[0]; if (kv.trim()) this.cookie = this.cookie.split('; ').filter(x => x && !x.startsWith(kv.split('=')[0] + '=')).concat(kv).join('; '); }
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.ok === false) { const k = `${path} ${res.status} ${data.error || ''}`.slice(0, 120); errors[k] = (errors[k] || 0) + 1; }
    return data;
  }
}

async function main() {
  const adm = new Client(0);
  let r = await adm.req('/api/admin/login', { body: { password: ADMIN } });
  if (!r.ok) throw new Error('Admin login failed: ' + r.error);
  const cfg = await adm.req('/api/config');
  if (cfg.otp) throw new Error('Start the server with OTP_CHANNEL=off for load testing.');
  const stamp = Date.now().toString(36);
  const png = new Blob([Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082', 'hex')], { type: 'image/png' });
  const students = [];

  if (!process.env.SKIP_SETUP) {
    await adm.req('/api/admin/settings', { body: { registration_open: '1', require_approval: '1' } });
    console.log(`Registering ${N} students…`);
    const t0 = Date.now();
    await Promise.all(Array.from({ length: N }, async (_, k) => {
      const c = new Client(k + 1);
      const mobile = '9' + String(100000000 + Math.floor(Math.random() * 899999999)).slice(0, 9);
      const fd = new FormData();
      Object.entries({ name: `Test Student ${stamp}-${k}`, email: `lt-${stamp}-${k}@example.test`, mobile, nmo_id: `LT${stamp}${k}`.toUpperCase(),
        college: `Test Medical College ${k % 12}`, category: cfg.categories[k % cfg.categories.length], district: 'Test', password: 'loadtest123', consent_data: '1', consent_research: '1' })
        .forEach(([key, v]) => fd.append(key, v));
      fd.append('id_doc', png, 'id.png');
      const res = await c.req('/api/register', { form: fd });
      if (res.ok) { c.regNo = res.regNo; students.push(c); }
    }));
    console.log(`  ${students.length} registered in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
    const list = await adm.req('/api/admin/students?status=pending');
    await adm.req('/api/admin/students/status', { body: { ids: list.rows.map(x => x.id), status: 'approved' } });
  } else {
    const list = await adm.req('/api/admin/students?status=approved');
    list.rows.slice(0, N).forEach((s, k) => { const c = new Client(k + 1); c.regNo = s.reg_no; students.push(c); });
  }

  // Open the quiz now.
  const startIST = new Date(Date.now() + 5.5 * 3600e3 - 1000).toISOString().slice(0, 19);
  await adm.req('/api/admin/settings', { body: { start_at_ist: startIST, results_status: 'hidden' } });
  console.log('Logging everyone in…');
  await Promise.all(students.map(c => c.req('/api/login', { body: { id: c.regNo, password: 'loadtest123' } })));

  console.log(`All ${students.length} students start together…`);
  const t1 = Date.now();
  let finished = 0, answered = 0;
  await Promise.all(students.map(async (c, k) => {
    let q = await c.req('/api/quiz/start', { body: { pledge: true } });
    if (k % 10 === 0) await c.req('/api/quiz/event', { body: { type: 'hidden', detail: 'loadtest' } });
    while (q && q.ok && !q.done) {
      await sleep(Math.random() * THINK);
      const skip = Math.random() < 0.1;
      const choice = skip ? null : Math.floor(Math.random() * q.options.length);
      q = await c.req('/api/quiz/answer', { body: { qIndex: q.qIndex, choice } });
      if (!skip) answered++;
    }
    if (q && q.done) finished++;
  }));
  const secs = (Date.now() - t1) / 1000;
  console.log(`\nDone in ${secs.toFixed(1)} s: ${finished}/${students.length} finished, ${answered} answers.`);
  console.log(`Quiz API latency (ms): median ${pct(lat, 50).toFixed(0)}, p95 ${pct(lat, 95).toFixed(0)}, p99 ${pct(lat, 99).toFixed(0)}, max ${Math.max(...lat).toFixed(0)}  (${lat.length} requests, ${(lat.length / secs).toFixed(0)} req/s)`);
  for (const [p, a] of Object.entries(byPath)) console.log(`  ${p.padEnd(18)} median ${pct(a, 50).toFixed(0)}  p95 ${pct(a, 95).toFixed(0)}  p99 ${pct(a, 99).toFixed(0)}  (n=${a.length})`);
  const e = Object.entries(errors);
  console.log(e.length ? 'Errors:\n' + e.map(([k, v]) => `  ${v}× ${k}`).join('\n') : 'No errors.');
  const res = await adm.req('/api/admin/results');
  console.log(`Results computed for ${res.rows.length} attempts; top score ${res.rows[0] && res.rows[0].score}.`);
  console.log('\nRemember: Exports & reset → "Clear all attempts" (or "everything") before the real quiz.');
}
main().catch(e => { console.error(e); process.exit(1); });
