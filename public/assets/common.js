// Shared helpers for every page.
const YM = (() => {
  let offset = 0; // server clock minus local clock
  async function api(path, opts = {}) {
    const o = { method: opts.method || (opts.body !== undefined ? 'POST' : 'GET'), headers: {}, credentials: 'same-origin' };
    if (opts.form) o.body = opts.form;
    else if (opts.body !== undefined) { o.headers['Content-Type'] = 'application/json'; o.body = JSON.stringify(opts.body); }
    let res;
    try { res = await fetch(path, o); }
    catch (e) { return { ok: false, network: true, error: 'No connection. Check your internet and try again.' }; }
    let data;
    try { data = await res.json(); } catch (e) { data = { ok: false, error: 'Unexpected server response (' + res.status + ').' }; }
    data.status = res.status;
    return data;
  }
  const istFmt = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: 'numeric', minute: '2-digit' });
  const istTime = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', hour: 'numeric', minute: '2-digit' });
  const ist = ms => istFmt.format(new Date(ms)) + ' IST';
  const istT = ms => istTime.format(new Date(ms));
  const syncClock = serverNow => { if (serverNow) offset = serverNow - Date.now(); };
  const now = () => Date.now() + offset;
  function split(ms) {
    ms = Math.max(0, ms);
    const s = Math.floor(ms / 1000);
    return { d: Math.floor(s / 86400), h: Math.floor(s / 3600) % 24, m: Math.floor(s / 60) % 60, s: s % 60 };
  }
  function countdownHTML(ms) {
    const p = split(ms);
    return ['d', 'h', 'm', 's'].map(k => `<div><b>${String(p[k]).padStart(2, '0')}</b><span>${{ d: 'days', h: 'hours', m: 'min', s: 'sec' }[k]}</span></div>`).join('');
  }
  const $ = s => document.querySelector(s);
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  function msg(el, text, kind = 'bad') { el.className = 'msg ' + kind; el.innerHTML = text; el.classList.remove('hidden'); }
  async function config() { const c = await api('/api/config'); if (c.timeline) syncClock(c.timeline.now); return c; }
  function header(cfg) {
    const h = document.querySelector('header.top .brand');
    if (h && cfg && cfg.title) h.innerHTML = `${esc(cfg.title)}<small>${esc(cfg.org || '')}</small>`;
    if (cfg && cfg.title) document.title = document.title.replace('Yuva Medha 2027', cfg.title);
  }
  return { api, ist, istT, syncClock, now, split, countdownHTML, $, esc, msg, config, header };
})();
