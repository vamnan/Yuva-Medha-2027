'use strict';
// One-time passwords for registration and password reset.
// OTP_CHANNEL: console (default; prints the code in the server log, for testing)
//              sms     (GET request to OTP_SMS_URL with {mobile} and {otp} placeholders — works with most
//                       Indian SMS gateways' HTTP APIs; check DLT template rules with your provider)
//              email   (sends to the student's email over SMTP_* settings)
//              off     (no OTP step)
const crypto = require('crypto');
const { db } = require('./db');
const { sha } = require('./util');

const CHANNEL = (process.env.OTP_CHANNEL || 'console').toLowerCase();
const TTL = 10 * 60 * 1000, RESEND = 60 * 1000, MAX_TRIES = 5, VERIFIED_FOR = 30 * 60 * 1000;

let mailer = null;
function getMailer() {
  if (!mailer) {
    const nodemailer = require('nodemailer');
    mailer = nodemailer.createTransport({
      host: process.env.SMTP_HOST, port: Number(process.env.SMTP_PORT || 587),
      secure: process.env.SMTP_SECURE === '1',
      auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } : undefined,
    });
  }
  return mailer;
}

const enabled = () => CHANNEL !== 'off';
// Which field the OTP goes to.
const targetField = () => (CHANNEL === 'email' ? 'email' : 'mobile');

async function send(target, purpose, title) {
  if (!enabled()) return { ok: true, skipped: true };
  const now = Date.now();
  const prev = db.prepare('SELECT sent_at FROM otps WHERE target = ? AND purpose = ?').get(target, purpose);
  if (prev && now - prev.sent_at < RESEND) {
    return { ok: false, error: `Please wait ${Math.ceil((RESEND - (now - prev.sent_at)) / 1000)} s before asking for another code.` };
  }
  const code = String(crypto.randomInt(100000, 1000000));
  db.prepare(`INSERT INTO otps (target, purpose, code_hash, expires_at, sent_at, attempts, verified_until)
              VALUES (?, ?, ?, ?, ?, 0, NULL)
              ON CONFLICT(target, purpose) DO UPDATE SET code_hash = excluded.code_hash, expires_at = excluded.expires_at,
              sent_at = excluded.sent_at, attempts = 0, verified_until = NULL`)
    .run(target, purpose, sha(code + target), now + TTL, now);
  const text = `${code} is your ${title} verification code. It is valid for 10 minutes. Do not share it.`;
  try {
    if (CHANNEL === 'console') console.log(`[OTP] ${purpose} ${target}: ${code}`);
    else if (CHANNEL === 'sms') {
      const url = String(process.env.OTP_SMS_URL || '')
        .replace('{mobile}', encodeURIComponent(target)).replace('{otp}', encodeURIComponent(code))
        .replace('{message}', encodeURIComponent(text));
      const r = await fetch(url);
      if (!r.ok) throw new Error('SMS gateway returned ' + r.status);
    } else if (CHANNEL === 'email') {
      await getMailer().sendMail({ from: process.env.SMTP_FROM || process.env.SMTP_USER, to: target, subject: `${title} verification code`, text });
    }
  } catch (e) {
    console.error('[OTP] send failed', e.message);
    return { ok: false, error: 'Could not send the code just now. Please try again in a minute.' };
  }
  return { ok: true };
}

// Check a code; on success the target stays "verified" for 30 minutes for that purpose.
function verify(target, purpose, code) {
  if (!enabled()) return true;
  const row = db.prepare('SELECT * FROM otps WHERE target = ? AND purpose = ?').get(target, purpose);
  const now = Date.now();
  if (!row) return false;
  if (row.verified_until && row.verified_until > now && !code) return true;
  if (row.expires_at < now || row.attempts >= MAX_TRIES) return false;
  db.prepare('UPDATE otps SET attempts = attempts + 1 WHERE target = ? AND purpose = ?').run(target, purpose);
  if (sha(String(code || '').trim() + target) !== row.code_hash) return false;
  db.prepare('UPDATE otps SET verified_until = ?, expires_at = 0 WHERE target = ? AND purpose = ?').run(now + VERIFIED_FOR, target, purpose);
  return true;
}
function consume(target, purpose) { db.prepare('DELETE FROM otps WHERE target = ? AND purpose = ?').run(target, purpose); }

module.exports = { send, verify, consume, enabled, targetField, CHANNEL };
