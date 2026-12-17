// Builds a demo database with made-up members so you can click around.
// Usage: npm run demo   (then npm start). Every demo login uses password "demo1234".
const fs = require('node:fs');
const path = require('node:path');
const file = process.env.FUND_DB || path.join(__dirname, '..', 'data', 'fund.db');
for (const f of [file, `${file}-wal`, `${file}-shm`]) fs.rmSync(f, { force: true });
const db = require('../src/db').open(file);
const { setSetting } = require('../src/db');
const svc = require('../src/services');
const { monthIndex, monthKey } = require('../src/ledger');

const today = svc.today();
const cur = monthIndex(today);
const start = cur - 12; // a year of history
setSetting(db, 'fund_name', 'Family Fund (demo)');
setSetting(db, 'opening_balance_cents', 150000);
setSetting(db, 'notify_from_month', monthKey(start));

const pw = svc.hashPassword('demo1234');
const add = (name, email, role, voter, admin = 0, dues = 1) => Number(db.prepare(
  'INSERT INTO members (name, email, password_hash, role, is_voter, is_admin, pays_dues, start_month, joined_on, must_change_password) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)',
).run(name, email, pw, role, voter, admin, dues, monthKey(start), `${monthKey(start)}-01`).lastInsertRowid);
const pay = (id, mIdx, dollars, note = '') => {
  const day = mIdx === cur ? Math.min(5, Number(today.slice(8))) : 5;
  db.prepare('INSERT INTO payments (member_id, amount_cents, paid_on, note, recorded_by) VALUES (?, ?, ?, ?, 1)')
    .run(id, dollars * 100, `${monthKey(mIdx)}-${String(day).padStart(2, '0')}`, note);
};

const manager = add('Manager Demo', 'manager@example.com', 'manager', 1);
add('Admin Demo', 'admin@example.com', 'member', 0, 1, 0); // system administrator, pays no dues
const onTime = add('Abebe On-Time', 'abebe@example.com', 'member', 1);
const voter2 = add('Hanna Voter', 'hanna@example.com', 'member', 1);
const late3 = add('Dawit Three-Months', 'dawit@example.com', 'member', 0);
const partial = add('Selam Partial', 'selam@example.com', 'member', 0);
const yearLate = add('Yonas Year-Behind', 'yonas@example.com', 'member', 0);
add('Meron New', 'meron@example.com', 'member', 0);

for (let m = start; m <= cur; m++) { pay(manager, m, 25, 'Cash'); pay(onTime, m, 25, 'Zelle'); pay(voter2, m, 25, 'Zelle'); }
for (let m = start; m <= cur - 4; m++) pay(late3, m, 25); // stopped paying 3 months ago
for (let m = start; m <= start + 3; m++) pay(partial, m, 25); // paid 4 months...
for (let m = start + 7; m <= cur; m++) pay(partial, m, 25, 'Part catch-up'); // ...then $25/mo, never catching up
// Meron joined this month and has not paid yet. Yonas has never paid.
db.prepare("UPDATE members SET start_month = ? WHERE email = 'meron@example.com'").run(monthKey(cur));

const ev = (name) => db.prepare('SELECT * FROM event_types WHERE name = ?').get(name);
const reqPaid = db.prepare('INSERT INTO payout_requests (member_id, event_type_id, amount_cents, details, requested_by, status, paid_on) VALUES (?, ?, ?, ?, ?, ?, ?)')
  .run(onTime, ev('Wedding').id, ev('Wedding').payout_cents, 'Wedding on the 14th of last spring.', onTime, 'paid', `${monthKey(start + 4)}-20`);
for (const v of [manager, voter2]) db.prepare("INSERT INTO votes (request_id, voter_id, vote) VALUES (?, ?, 'approve')").run(reqPaid.lastInsertRowid, v);
const pending = db.prepare('INSERT INTO payout_requests (member_id, event_type_id, amount_cents, details, requested_by) VALUES (?, ?, ?, ?, ?)')
  .run(late3, ev('Birth').id, ev('Birth').payout_cents, 'Our daughter was born last week.', late3);
db.prepare("INSERT INTO votes (request_id, voter_id, vote) VALUES (?, ?, 'approve')").run(pending.lastInsertRowid, voter2);

const n = svc.runNotifications(db);
console.log(`Demo data written to ${file}: 7 members + 1 administrator, ${n} sample notices.`);
console.log('Sign in as admin@example.com (system administrator), manager@example.com (or abebe@, hanna@, dawit@, selam@, yonas@, meron@example.com) with password demo1234');
