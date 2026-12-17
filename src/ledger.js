// Pure fund rules. No database access here, so the rules are easy to test.
//
// How the rules work (see README "Fund rules" for the plain-English version):
// - Every month from the member's start month creates a dues obligation.
// - Payments clear obligations oldest first (dues and penalties, in the order
//   they were created). Extra money is kept as credit for future months.
// - At the end of each month, if anything created so far is still unpaid, the
//   member is "behind". A run of months behind is a "late streak". The streak
//   only ends when EVERYTHING owed (dues and penalties) is paid, so partial
//   payments do not stop the penalty from growing.
// - When a streak reaches a tier (3, 6, 9, 12 months by default) the streak's
//   penalty rises to that tier's amount. Only the increase is added as a new
//   obligation, so the totals are $25, $50, $75, then $300 at 12 months.

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function monthIndex(dateOrYm) {
  // Accepts 'YYYY-MM' or 'YYYY-MM-DD'.
  const [y, m] = String(dateOrYm).split('-').map(Number);
  return y * 12 + (m - 1);
}

function monthKey(idx) {
  const y = Math.floor(idx / 12);
  const m = (idx % 12) + 1;
  return `${y}-${String(m).padStart(2, '0')}`;
}

function monthLabel(idx) {
  return `${MONTHS[idx % 12]} ${Math.floor(idx / 12)}`;
}

function tierFor(streakMonths, tiers) {
  let value = 0;
  for (const t of tiers) if (streakMonths >= t.months) value = Math.max(value, t.cents);
  return value;
}

/**
 * @param {object} p
 * @param {string} p.startMonth   'YYYY-MM' first month the member owes dues
 * @param {{amount_cents:number, paid_on:string}[]} p.payments
 * @param {number} p.dueCents     monthly contribution in cents
 * @param {{months:number, cents:number}[]} p.tiers penalty tiers (streak length -> total penalty)
 * @param {string} p.today        'YYYY-MM-DD'
 */
function computeLedger({ startMonth, payments, dueCents, tiers, today }) {
  const start = monthIndex(startMonth);
  const current = monthIndex(today);
  const lastClosed = current - 1;
  const sortedTiers = [...tiers].sort((a, b) => a.months - b.months);
  const milestoneMonths = new Set(sortedTiers.map((t) => t.months));

  // Total paid by the end of each month index.
  const paidByMonth = new Map();
  let paidBeforeStart = 0;
  let totalPaid = 0;
  for (const pay of payments) {
    const idx = monthIndex(pay.paid_on);
    if (idx > current) continue; // ignore future-dated entries
    totalPaid += pay.amount_cents;
    if (idx < start) paidBeforeStart += pay.amount_cents;
    else paidByMonth.set(idx, (paidByMonth.get(idx) || 0) + pay.amount_cents);
  }

  const obligations = []; // in creation order: { kind, month, cents, label }
  let obligationTotal = 0;
  const addObligation = (o) => { obligations.push(o); obligationTotal += o.cents; };

  const events = []; // notification-worthy events, one per closed month at most
  const months = []; // per-month history for display
  let paidSoFar = paidBeforeStart;
  let streak = null; // { start, penalty }
  let penaltyAssessed = 0;

  for (let m = start; m <= lastClosed; m++) {
    addObligation({ kind: 'dues', month: m, cents: dueCents, label: `Dues ${monthLabel(m)}` });
    paidSoFar += paidByMonth.get(m) || 0;
    const outstanding = obligationTotal - paidSoFar;

    if (outstanding <= 0) {
      streak = null;
      months.push({ month: m, behind: false, streakMonths: 0 });
      continue;
    }
    if (!streak) streak = { start: m, penalty: 0 };
    const streakMonths = m - streak.start + 1;
    const newPenalty = tierFor(streakMonths, sortedTiers);
    let penaltyAdded = 0;
    if (newPenalty > streak.penalty) {
      penaltyAdded = newPenalty - streak.penalty;
      streak.penalty = newPenalty;
      penaltyAssessed += penaltyAdded;
      addObligation({
        kind: 'penalty', month: m, cents: penaltyAdded,
        label: `Penalty: ${streakMonths} months late (end of ${monthLabel(m)})`,
      });
    }
    months.push({ month: m, behind: true, streakMonths });
    const snapshot = describeOwed(obligations, paidSoFar, null);
    events.push({
      type: milestoneMonths.has(streakMonths) ? 'milestone' : 'missed',
      month: m,
      streakMonths,
      penaltyAdded,
      streakPenalty: streak.penalty,
      ...snapshot,
    });
  }

  // The current month's dues exist but are not late until the month ends.
  if (current >= start) {
    addObligation({ kind: 'dues', month: current, cents: dueCents, label: `Dues ${monthLabel(current)} (due this month)`, current: true });
  }
  const now = describeOwed(obligations, totalPaid, current);
  const duesMonthsPaid = obligations.filter((o) => o.kind === 'dues' && o.paidCents >= o.cents).length;

  return {
    startMonth: start,
    currentMonth: current,
    totalPaidCents: totalPaid,
    penaltyAssessedCents: penaltyAssessed,
    creditCents: Math.max(0, totalPaid - obligationTotal),
    streakMonths: streak ? lastClosed - streak.start + 1 : 0,
    streakPenaltyCents: streak ? streak.penalty : 0,
    nextTier: streak ? sortedTiers.find((t) => t.months > lastClosed - streak.start + 1) || null : null,
    currentMonthPaid: current >= start ? obligations[obligations.length - 1].paidCents >= dueCents : true,
    duesMonthsPaid,
    obligations,
    months,
    events,
    ...now,
  };
}

// Mark each obligation paid/partial/unpaid given a cumulative paid amount, and
// summarise what is still owed. Mutates paidCents on the obligation objects
// only when called for "now" (month === current), otherwise works on copies.
function describeOwed(obligations, paid, currentMonth) {
  let left = paid;
  let overdueDues = 0;
  let penaltyOwed = 0;
  let currentDue = 0;
  const unpaid = [];
  for (const o of obligations) {
    const applied = Math.min(o.cents, Math.max(0, left));
    left -= applied;
    if (currentMonth !== null) o.paidCents = applied;
    const owed = o.cents - applied;
    if (owed <= 0) continue;
    unpaid.push({ label: o.label, kind: o.kind, month: o.month, owedCents: owed, partial: applied > 0 });
    if (o.kind === 'penalty') penaltyOwed += owed;
    else if (o.current) currentDue += owed;
    else overdueDues += owed;
  }
  return {
    overdueDuesCents: overdueDues,
    penaltyOwedCents: penaltyOwed,
    currentDueCents: currentDue,
    totalOwedCents: overdueDues + penaltyOwed + currentDue,
    overdueTotalCents: overdueDues + penaltyOwed,
    unpaid,
  };
}

module.exports = { computeLedger, monthIndex, monthKey, monthLabel, tierFor };
