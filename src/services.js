const crypto = require('node:crypto');
const { computeLedger, monthKey, monthLabel, monthIndex } = require('./ledger');
const { getSettings, setSetting } = require('./db');

function today() {
  // FUND_TODAY lets you preview the app "as of" another date (testing/demo).
  if (process.env.FUND_TODAY) return process.env.FUND_TODAY;
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

const money = (cents) => {
  const sign = cents < 0 ? '-' : '';
  return `${sign}$${(Math.abs(cents) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
};

// ---------- passwords ----------
function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(pw, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}
function checkPassword(pw, stored) {
  const [salt, hash] = String(stored).split(':');
  if (!salt || !hash) return false;
  const test = crypto.scryptSync(pw, salt, 64);
  return crypto.timingSafeEqual(test, Buffer.from(hash, 'hex'));
}
function tempPassword() {
  // Easy to read out loud or text: e.g. "maple-7341-river"
  const words = ['maple', 'river', 'cedar', 'stone', 'sunny', 'olive', 'amber', 'coral', 'misty', 'piano', 'lemon', 'tiger'];
  const w = () => words[crypto.randomInt(words.length)];
  return `${w()}-${crypto.randomInt(1000, 10000)}-${w()}`;
}

// ---------- ledger ----------
function memberLedger(db, member, onDate = today()) {
  const s = getSettings(db);
  const payments = db.prepare('SELECT amount_cents, paid_on FROM payments WHERE member_id = ? ORDER BY paid_on, id').all(member.id);
  const startMonth = s.fundStartMonth && s.fundStartMonth > member.start_month ? s.fundStartMonth : member.start_month;
  return computeLedger({ startMonth, payments, dueCents: s.dueCents, tiers: s.tiers, today: onDate });
}

function fundBalance(db) {
  const s = getSettings(db);
  const t = today();
  const paidIn = db.prepare('SELECT COALESCE(SUM(amount_cents),0) AS n FROM payments WHERE paid_on <= ?').get(t).n;
  const paidOut = db.prepare("SELECT COALESCE(SUM(amount_cents),0) AS n FROM payout_requests WHERE status = 'paid'").get().n;
  return { balanceCents: s.openingBalanceCents + paidIn - paidOut, paidInCents: paidIn, paidOutCents: paidOut, openingCents: s.openingBalanceCents };
}

// ---------- payouts ----------
function tallyVotes(db, requestId) {
  const rows = db.prepare('SELECT vote, COUNT(*) AS n FROM votes WHERE request_id = ? GROUP BY vote').all(requestId);
  const t = { approve: 0, reject: 0 };
  for (const r of rows) t[r.vote] = r.n;
  return t;
}

function castVote(db, requestId, voter, vote) {
  const req = db.prepare('SELECT * FROM payout_requests WHERE id = ?').get(requestId);
  if (!req) throw new Error('Request not found.');
  if (req.status !== 'pending') throw new Error('This request has already been decided.');
  if (!voter.is_voter) throw new Error('Only voting members can vote.');
  if (req.member_id === voter.id) throw new Error('You cannot vote on a payout for yourself.');
  db.prepare(`INSERT INTO votes (request_id, voter_id, vote) VALUES (?, ?, ?)
    ON CONFLICT(request_id, voter_id) DO UPDATE SET vote = excluded.vote, created_at = datetime('now')`).run(requestId, voter.id, vote);
  const needed = getSettings(db).approvalsNeeded;
  const t = tallyVotes(db, requestId);
  let status = 'pending';
  if (t.approve >= needed) status = 'approved';
  else if (t.reject >= needed) status = 'rejected';
  if (status !== 'pending') {
    db.prepare("UPDATE payout_requests SET status = ?, decided_at = datetime('now') WHERE id = ?").run(status, requestId);
  }
  return status;
}

// ---------- email notices ----------
function emailFor(member, event, settings) {
  const lines = [];
  const name = member.name.split(' ')[0];
  const month = monthLabel(event.month);
  let subject;
  if (event.type === 'milestone') {
    subject = `${settings.fundName}: ${event.streakMonths} months of contributions missed`;
    lines.push(`Hi ${name},`, '',
      `As of the end of ${month}, you have been behind on your ${settings.fundName} contributions for ${event.streakMonths} months.`, '');
  } else {
    subject = `${settings.fundName}: ${month} contribution missed`;
    lines.push(`Hi ${name},`, '',
      `We did not receive your ${money(settings.dueCents)} contribution for ${month}.`, '');
  }
  lines.push('What you owe:');
  for (const u of event.unpaid) lines.push(`  - ${u.label}: ${money(u.owedCents)}${u.partial ? ' (part paid)' : ''}`);
  lines.push('',
    `Contributions owed: ${money(event.overdueDuesCents)}`,
    `Penalty owed: ${money(event.penaltyOwedCents)}`,
    `Total owed: ${money(event.overdueTotalCents)}`, '');
  const next = settings.tiers.slice().sort((a, b) => a.months - b.months).find((t) => t.months > event.streakMonths);
  if (next) {
    lines.push(`If everything is not paid by the end of ${monthLabel(event.month + (next.months - event.streakMonths))}, the penalty for this late period rises to ${money(next.cents)}.`, '');
  }
  lines.push('Partial payments are applied to your oldest months first. The penalty stops growing once everything owed is paid.', '',
    'Please contact the fund manager to make a payment.', '', `${settings.fundName}`);
  return { subject, body: lines.join('\n') };
}

/**
 * Create notice emails for every member event (missed month, 3/6/9/12 month
 * milestones) from the notify-from month on. Safe to run any number of times:
 * each notice is created once.
 */
function runNotifications(db) {
  const settings = getSettings(db);
  const t = today();
  if (!settings.notifyFromMonth) {
    setSetting(db, 'notify_from_month', monthKey(monthIndex(t)));
    settings.notifyFromMonth = monthKey(monthIndex(t));
  }
  const from = monthIndex(settings.notifyFromMonth);
  const ins = db.prepare(`INSERT OR IGNORE INTO emails (member_id, to_address, subject, body, kind, dedupe_key, status)
    VALUES (?, ?, ?, ?, ?, ?, ?)`);
  let created = 0;
  for (const m of db.prepare('SELECT * FROM members WHERE active = 1 AND pays_dues = 1').all()) {
    const ledger = memberLedger(db, m, t);
    const curIdx = monthIndex(t);
    const day = Number(t.slice(8, 10));
    for (const ev of ledger.events) {
      if (ev.month < from) continue;
      // Notices for last month wait until the notice day; anyone fully paid up by then gets none.
      if (ev.month === curIdx - 1 && day < settings.noticeDay) continue;
      if (ledger.overdueTotalCents === 0) continue;
      const { subject, body } = emailFor(m, ev, settings);
      const key = `${m.id}:${ev.type}:${monthKey(ev.month)}`;
      const r = ins.run(m.id, m.email, subject, body, ev.type, key, require('./mail').configured() ? 'queued' : 'preview');
      created += Number(r.changes);
    }
    // Friendly reminder on the reminder day for anyone who has not paid this month yet.
    const cur = monthIndex(t);
    if (settings.reminderDay > 0 && Number(t.slice(8, 10)) >= settings.reminderDay && cur >= from && !ledger.currentMonthPaid) {
      const { subject, body } = reminderFor(m, ledger, settings);
      const r = ins.run(m.id, m.email, subject, body, 'reminder', `${m.id}:reminder:${monthKey(cur)}`, require('./mail').configured() ? 'queued' : 'preview');
      created += Number(r.changes);
    }
  }
  return created;
}

function reminderFor(member, ledger, settings) {
  const name = member.name.split(' ')[0];
  const month = monthLabel(ledger.currentMonth);
  const lines = [`Hi ${name},`, '',
    `Just a friendly reminder that your ${money(ledger.currentDueCents || settings.dueCents)} ${settings.fundName} contribution for ${month} is due by the end of the month.`, ''];
  if (ledger.overdueTotalCents > 0) {
    lines.push(`You also have ${money(ledger.overdueTotalCents)} outstanding from earlier months (${money(ledger.overdueDuesCents)} in contributions and ${money(ledger.penaltyOwedCents)} in penalties). Paying everything owed ends the late period, so the penalty stops growing.`, '');
  }
  lines.push(`Total to be fully up to date: ${money(ledger.totalOwedCents)}.`, '',
    'If you have already paid, thank you, and please ignore this note. The fund manager may not have recorded it yet.', '',
    'Thank you for supporting the family fund!', '', settings.fundName);
  return { subject: `${settings.fundName}: friendly reminder, ${month} contribution due soon`, body: lines.join('\n') };
}

/**
 * Preview, without sending or saving anything, every email one member would get
 * from their first month up to `untilDate`, using the payments recorded so far.
 * Emails for months before the "notices start" month are listed but marked skipped.
 */
function simulateEmails(db, member, untilDate) {
  const settings = getSettings(db);
  const out = [];
  const fromIdx = settings.notifyFromMonth ? monthIndex(settings.notifyFromMonth) : monthIndex(today());
  const startIdx = memberLedger(db, member, untilDate).startMonth;
  const endIdx = monthIndex(untilDate);
  const dateFor = (idx, day) => `${monthKey(idx)}-${String(day).padStart(2, '0')}`;
  for (let m = startIdx; m <= endIdx; m++) {
    // Late notice about the month before m, sent on the notice day of m.
    const nDate = dateFor(m, settings.noticeDay);
    if (m - 1 >= startIdx && nDate <= untilDate) {
      const l = memberLedger(db, member, nDate);
      const ev = l.events.find((e) => e.month === m - 1);
      if (ev && l.overdueTotalCents > 0) {
        out.push({ date: nDate, kind: ev.type, skipped: ev.month < fromIdx, ...emailFor(member, ev, settings) });
      }
    }
    // Friendly reminder on the reminder day of m.
    if (settings.reminderDay > 0) {
      const rDate = dateFor(m, settings.reminderDay);
      if (rDate <= untilDate) {
        const l = memberLedger(db, member, rDate);
        if (!l.currentMonthPaid) out.push({ date: rDate, kind: 'reminder', skipped: m < fromIdx, ...reminderFor(member, l, settings) });
      }
    }
  }
  return out.sort((a, b) => a.date.localeCompare(b.date));
}

module.exports = {
  simulateEmails,
  today, money, hashPassword, checkPassword, tempPassword,
  memberLedger, fundBalance, tallyVotes, castVote, runNotifications, emailFor, reminderFor,
};
