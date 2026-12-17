# Family Fund app (first version)

A phone-friendly web app for a family contribution fund: monthly dues, late penalties,
life-event payouts with voting, a login for every member, and email notices.

## Try it on your computer

Needs Node.js 22.13 or newer (https://nodejs.org).

```
npm install
npm run demo     # optional: fills in 7 made-up members and a year of history
npm start        # then open http://localhost:3000
```

Demo logins (password `demo1234`): `admin@example.com` (system administrator),
`manager@example.com` (fund manager), or any of `abebe@`, `hanna@`, `dawit@`, `selam@`,
`yonas@`, `meron@example.com`.

Without the demo, the first visit asks you to create the system administrator's account.
The administrator then adds members and picks the fund manager and voting members. Each new member gets a temporary password to share with them;
they pick their own the first time they sign in.

`npm test` runs the checks for the penalty and payment rules.

## Fund rules as built

- **Contribution:** $25 a month, due by the end of the month.
- **Payments:** the manager records every payment, including their own. A payment clears
  the oldest thing owed first (old months and penalties in the order they came due).
  Extra money is credit for coming months.
- **Late period:** at each month end, a member who still owes anything is "behind". The late
  period only ends when *everything* owed, including penalties, is paid, so partial
  payments do not stop the penalty from growing.
- **Penalty for one late period:** $25 at 3 months, $50 at 6, $75 at 9, $300 at 12.
  These are totals, not added together (12 months late = $300 penalty, plus the $300 of
  missed dues). The 6 and 9 month amounts are **assumptions**. After 12 months the penalty
  stays at $300 (**assumption**). All amounts are editable in Settings.
- **Payouts:** any member can request a payout for a life event (death in family, wedding,
  graduation, new house, birth). It needs 2 approvals from voting members; nobody votes on
  their own. The manager marks it paid, and it comes out of the fund balance.
  Payout amounts are **placeholders** ($500/$300/$200/$300/$300) until the family decides.
- **Roles:**
  - *System administrator*: adds and edits members, chooses the one fund manager and the
    voting members, resets passwords, and changes every amount in Settings (contribution,
    penalties, payout amounts, approvals needed). Can be an account that pays no dues.
  - *Fund manager*: records payments for everyone, including themselves, and marks approved
    payouts as paid. Sees every member's status.
  - *Voting member*: approves or rejects payout requests.
- **Who sees what:** members see only their own status, payments and notices, plus the
  total fund balance. Voting members also see payout requests waiting for a vote (they need
  to know who and why). The manager and administrator see everyone's status.
- **Friendly reminder:** on the 25th (adjustable in Settings, or off), members who have not paid that month get a polite reminder with what is due.
- **Email notices:** after each month end, members who are behind get a "missed month"
  notice, or at 3, 6, 9 and 12 months a milestone notice listing each unpaid month, the
  penalty and the total owed. Until email is connected, notices are only kept on the Emails page
  and in each member's "Notices" list.

## Connecting email (Brevo, free)

Brevo's free plan sends 300 emails a day with no time limit, far more than a 30-member
fund needs.

1. Create a free account at https://www.brevo.com.
2. Add and verify the sender address the notices should come from (Senders & IP page).
   A family domain address works best; a Gmail address may land in spam.
3. Create an API key (SMTP & API page).
4. Set `BREVO_API_KEY`, `MAIL_FROM_EMAIL` and optionally `MAIL_FROM_NAME`, then restart.

Only notices written after email is turned on are sent; older previews stay unsent.

## Hosting (cheapest reliable option)

The app keeps its data in one SQLite file, so it needs a host with a disk that survives
restarts. Free hosting tiers erase or sleep the disk, so they are not safe for money records.

- **Railway, Hobby plan, $5/month:** connect the code (GitHub or `railway up`), add a
  Volume mounted at `/data`, set `FUND_DB=/data/fund.db` and `COOKIE_SECURE=1`, plus the
  email settings above. Start command: `npm start`.
- **Cheaper, more hands-on:** a $4/month DigitalOcean server running `npm start` behind Caddy.

## Settings for hosting

| Variable | Meaning |
|---|---|
| `PORT` | Web port (default 3000) |
| `FUND_DB` | Database file (default `data/fund.db`) |
| `COOKIE_SECURE=1` | Set when served over HTTPS |
| `SESSION_SECRET` | Optional; otherwise one is generated and stored |
| `BREVO_API_KEY`, `MAIL_FROM_EMAIL`, `MAIL_FROM_NAME` | Turn on email sending |
| `APP_URL` | Optional: the address used in welcome emails (defaults to the address the admin is using) |
| `FUND_TODAY` | Testing only: pretend today is this date (YYYY-MM-DD) |

Data is a single SQLite file; back up `data/fund.db`.
