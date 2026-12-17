const db = require('./src/db').open();
const { createApp } = require('./src/app');
const { runNotifications } = require('./src/services');
const mail = require('./src/mail');

const app = createApp(db);
const port = Number(process.env.PORT) || 3000;
app.listen(port, () => console.log(`Family fund running at http://localhost:${port}`));

// Write missed-month and milestone notices. Runs at start and every 6 hours;
// each notice is only ever written once, so repeats are harmless.
const check = async () => {
  try {
    if (db.prepare('SELECT COUNT(*) AS n FROM members').get().n === 0) return;
    const n = runNotifications(db);
    if (n) console.log(`${n} new email notice(s) written`);
    const r = await mail.sendQueued(db);
    if (r.sent || r.failed) console.log(`Emails sent: ${r.sent}, failed: ${r.failed} ${r.lastError}`);
  } catch (e) { console.error('Notice check failed:', e); }
};
console.log(mail.configured() ? `Email sending is on (from ${mail.fromAddress()})` : 'Email preview mode: notices are not sent');
check();
setInterval(check, 6 * 3600 * 1000).unref();
