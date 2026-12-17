// Sends queued notices through Brevo's free email API (300 emails a day).
// Until BREVO_API_KEY and MAIL_FROM_EMAIL are set, notices stay as previews.
const configured = () => Boolean(process.env.BREVO_API_KEY && process.env.MAIL_FROM_EMAIL);
const fromAddress = () => process.env.MAIL_FROM_EMAIL || '';

async function sendOne(email) {
  const res = await fetch(process.env.BREVO_API_URL || 'https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: { 'api-key': process.env.BREVO_API_KEY, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      sender: { email: process.env.MAIL_FROM_EMAIL, name: process.env.MAIL_FROM_NAME || 'Family Fund' },
      to: [{ email: email.to_address }],
      subject: email.subject,
      textContent: email.body,
    }),
  });
  if (!res.ok) throw new Error(`Brevo said ${res.status}: ${(await res.text()).slice(0, 200)}`);
}

// Sends notices waiting in the outbox. Failed ones are retried next time, up to a day old.
async function sendQueued(db, { limit = 250 } = {}) {
  const out = { sent: 0, failed: 0, lastError: '' };
  if (!configured()) return out;
  const rows = db.prepare(`SELECT * FROM emails WHERE status = 'queued'
    OR (status = 'failed' AND created_at > datetime('now', '-1 day')) ORDER BY id LIMIT ?`).all(limit);
  for (const e of rows) {
    try {
      await sendOne(e);
      db.prepare("UPDATE emails SET status = 'sent', body = ? WHERE id = ?").run(redact(e.body), e.id);
      out.sent += 1;
    } catch (err) {
      db.prepare("UPDATE emails SET status = 'failed' WHERE id = ?").run(e.id);
      out.failed += 1; out.lastError = err.message;
    }
  }
  // Never keep old temporary passwords around once they can no longer be retried.
  for (const e of db.prepare(`SELECT id, body FROM emails WHERE kind IN ('welcome','password')
    AND status = 'failed' AND created_at <= datetime('now', '-1 day') AND body LIKE '%Temporary password: %'`).all()) {
    db.prepare('UPDATE emails SET body = ? WHERE id = ?').run(redact(e.body), e.id);
  }
  return out;
}

// Temporary passwords are stored only until the email is sent, then hidden.
const redact = (body) => String(body).replace(/^Temporary password: .*$/m, 'Temporary password: (hidden after sending)');

module.exports = { configured, fromAddress, sendQueued, redact };
