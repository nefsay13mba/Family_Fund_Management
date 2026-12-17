const test = require('node:test');
const assert = require('node:assert');
const { computeLedger } = require('../src/ledger');

const tiers = [
  { months: 3, cents: 2500 },
  { months: 6, cents: 5000 },
  { months: 9, cents: 7500 },
  { months: 12, cents: 30000 },
];
const base = { startMonth: '2026-01', dueCents: 2500, tiers };
const pay = (paid_on, dollars) => ({ paid_on, amount_cents: dollars * 100 });

test('member who pays every month owes nothing and has no events', () => {
  const payments = Array.from({ length: 6 }, (_, i) => pay(`2026-0${i + 1}-05`, 25));
  const l = computeLedger({ ...base, payments, today: '2026-06-20' });
  assert.equal(l.totalOwedCents, 0);
  assert.equal(l.penaltyAssessedCents, 0);
  assert.equal(l.events.length, 0);
  assert.equal(l.currentMonthPaid, true);
});

test('current month is due but not late', () => {
  const l = computeLedger({ ...base, startMonth: '2026-06', payments: [], today: '2026-06-20' });
  assert.equal(l.currentDueCents, 2500);
  assert.equal(l.overdueTotalCents, 0);
  assert.equal(l.events.length, 0);
});

test('penalty ladder: $25 at 3, $50 at 6, $75 at 9, $300 at 12 months', () => {
  const at = (today) => computeLedger({ ...base, payments: [], today });
  assert.equal(at('2026-03-15').penaltyAssessedCents, 0); // only Jan, Feb closed
  assert.equal(at('2026-04-01').penaltyAssessedCents, 2500);
  assert.equal(at('2026-07-01').penaltyAssessedCents, 5000);
  assert.equal(at('2026-10-01').penaltyAssessedCents, 7500);
  const year = at('2027-01-01');
  assert.equal(year.penaltyAssessedCents, 30000);
  assert.equal(year.overdueDuesCents, 12 * 2500);
  assert.deepEqual(year.events.map((e) => e.type), [
    'missed', 'missed', 'milestone', 'missed', 'missed', 'milestone',
    'missed', 'missed', 'milestone', 'missed', 'missed', 'milestone',
  ]);
  const m12 = year.events[11];
  assert.equal(m12.streakMonths, 12);
  assert.equal(m12.overdueDuesCents, 30000);
  assert.equal(m12.penaltyOwedCents, 30000);
});

test('partial payments clear oldest months first but do not stop the penalty growing', () => {
  // Misses Jan-Mar, then pays $25 in each of Apr, May, Jun (never catches up).
  const payments = [pay('2026-04-10', 25), pay('2026-05-10', 25), pay('2026-06-10', 25)];
  const l = computeLedger({ ...base, payments, today: '2026-07-02' });
  assert.equal(l.streakMonths, 6);
  assert.equal(l.penaltyAssessedCents, 5000);
  // Paid $75: Jan, Feb, Mar dues cleared; everything after is unpaid.
  assert.equal(l.unpaid[0].label, 'Penalty: 3 months late (end of Mar 2026)');
});

test('streak ends only when everything including penalty is paid', () => {
  // Misses Jan-Mar ($25 penalty), pays $100 in April = 3 months + penalty, then current.
  const payments = [pay('2026-04-10', 125), pay('2026-05-10', 25), pay('2026-06-10', 25)];
  const l = computeLedger({ ...base, payments, today: '2026-08-02' });
  assert.equal(l.penaltyAssessedCents, 2500);
  assert.equal(l.streakMonths, 1); // July unpaid: new streak
  assert.equal(l.overdueDuesCents, 2500);
});

test('paying dues but not the penalty keeps the streak going', () => {
  const payments = [pay('2026-04-10', 100), pay('2026-05-10', 25), pay('2026-06-10', 25)];
  const l = computeLedger({ ...base, payments, today: '2026-07-02' });
  assert.equal(l.streakMonths, 6);
  assert.equal(l.penaltyAssessedCents, 5000);
});

test('advance payment is credit for later months', () => {
  const l = computeLedger({ ...base, payments: [pay('2026-01-02', 75)], today: '2026-03-10' });
  assert.equal(l.totalOwedCents, 0);
  assert.equal(l.currentMonthPaid, true);
  const later = computeLedger({ ...base, payments: [pay('2026-01-02', 100)], today: '2026-03-10' });
  assert.equal(later.creditCents, 2500);
});
