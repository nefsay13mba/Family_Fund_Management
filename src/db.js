const path = require('node:path');
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');

const DEFAULT_SETTINGS = {
  fund_name: 'Family Fund',
  monthly_due_cents: '2500',
  // Streak length in months -> total penalty for that streak (cents).
  // 6 and 9 month values are ASSUMPTIONS (x, 2x, 3x pattern). Confirm with the family.
  penalty_tiers: JSON.stringify([
    { months: 3, cents: 2500 },
    { months: 6, cents: 5000 },
    { months: 9, cents: 7500 },
    { months: 12, cents: 30000 },
  ]),
  opening_balance_cents: '0',
  approvals_needed: '2',
  // Day of the month to send a friendly reminder to anyone who has not paid yet (0 = off).
  reminder_day: '25',
  // Day of the next month when missed-payment and 3/6/9/12 month notices go out (1 = right after the month ends).
  notice_day: '1',
  max_managers: '1',
  // Earliest month anyone owes a contribution. Member start months before this are moved up to it.
  fund_start_month: '',
  // Emails are only created for months from this one on, so turning the app
  // on does not flood everyone with notices about old history.
  notify_from_month: '',
};

// Payout amounts are PLACEHOLDERS until the family decides. Editable in Settings.
const DEFAULT_EVENTS = [
  ['Death in family', 50000],
  ['Wedding', 30000],
  ['Graduation', 20000],
  ['New house', 30000],
  ['Birth', 30000],
];

function open(file) {
  const dbFile = file || process.env.FUND_DB || path.join(__dirname, '..', 'data', 'fund.db');
  if (dbFile !== ':memory:') fs.mkdirSync(path.dirname(dbFile), { recursive: true });
  const db = new DatabaseSync(dbFile);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS members (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE COLLATE NOCASE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('manager','member')),
      is_voter INTEGER NOT NULL DEFAULT 0,
      start_month TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      must_change_password INTEGER NOT NULL DEFAULT 1,
      is_admin INTEGER NOT NULL DEFAULT 0,
      pays_dues INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS payments (
      id INTEGER PRIMARY KEY,
      member_id INTEGER NOT NULL REFERENCES members(id),
      amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
      paid_on TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      recorded_by INTEGER REFERENCES members(id),
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS event_types (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      payout_cents INTEGER NOT NULL,
      active INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE IF NOT EXISTS payout_requests (
      id INTEGER PRIMARY KEY,
      member_id INTEGER NOT NULL REFERENCES members(id),
      event_type_id INTEGER NOT NULL REFERENCES event_types(id),
      amount_cents INTEGER NOT NULL,
      details TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','paid')),
      requested_by INTEGER NOT NULL REFERENCES members(id),
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      decided_at TEXT,
      paid_on TEXT
    );
    CREATE TABLE IF NOT EXISTS votes (
      request_id INTEGER NOT NULL REFERENCES payout_requests(id),
      voter_id INTEGER NOT NULL REFERENCES members(id),
      vote TEXT NOT NULL CHECK (vote IN ('approve','reject')),
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (request_id, voter_id)
    );
    CREATE TABLE IF NOT EXISTS emails (
      id INTEGER PRIMARY KEY,
      member_id INTEGER REFERENCES members(id),
      to_address TEXT NOT NULL,
      subject TEXT NOT NULL,
      body TEXT NOT NULL,
      kind TEXT NOT NULL,
      dedupe_key TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL DEFAULT 'preview',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS sessions (sid TEXT PRIMARY KEY, data TEXT NOT NULL, expires INTEGER NOT NULL);
  `);

  // Migrations for databases made by older versions.
  const cols = db.prepare('PRAGMA table_info(members)').all().map((c) => c.name);
  if (!cols.includes('is_admin')) db.exec('ALTER TABLE members ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0');
  const pcols = db.prepare('PRAGMA table_info(payments)').all().map((c) => c.name);
  if (!pcols.includes('edited_by')) db.exec('ALTER TABLE payments ADD COLUMN edited_by INTEGER REFERENCES members(id)');
  if (!pcols.includes('edited_at')) db.exec('ALTER TABLE payments ADD COLUMN edited_at TEXT');
  if (!cols.includes('joined_on')) db.exec('ALTER TABLE members ADD COLUMN joined_on TEXT');
  if (!cols.includes('pays_dues')) db.exec('ALTER TABLE members ADD COLUMN pays_dues INTEGER NOT NULL DEFAULT 1');

  const insSetting = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
  for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) insSetting.run(k, v);
  if (db.prepare('SELECT COUNT(*) AS n FROM event_types').get().n === 0) {
    const ins = db.prepare('INSERT INTO event_types (name, payout_cents) VALUES (?, ?)');
    for (const [name, cents] of DEFAULT_EVENTS) ins.run(name, cents);
  }
  return db;
}

function getSettings(db) {
  const s = {};
  for (const r of db.prepare('SELECT key, value FROM settings').all()) s[r.key] = r.value;
  return {
    fundName: s.fund_name,
    dueCents: Number(s.monthly_due_cents),
    tiers: JSON.parse(s.penalty_tiers),
    openingBalanceCents: Number(s.opening_balance_cents),
    approvalsNeeded: Number(s.approvals_needed),
    reminderDay: Number(s.reminder_day),
    noticeDay: Math.min(28, Math.max(1, Number(s.notice_day) || 1)),
    maxManagers: Number(s.max_managers) || 1,
    fundStartMonth: s.fund_start_month || '',
    notifyFromMonth: s.notify_from_month,
  };
}

function setSetting(db, key, value) {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, String(value));
}

module.exports = { open, getSettings, setSetting };
