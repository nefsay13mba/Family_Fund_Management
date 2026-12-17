const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');
const session = require('express-session');
const { getSettings, setSetting } = require('./db');
const svc = require('./services');
const mail = require('./mail');
const { fmtDate, html, layout, csrfField, statusBadge, ledgerSummary, money } = require('./views');
const { monthLabel, monthIndex, monthKey } = require('./ledger');

// ---------- session store kept in SQLite so logins survive restarts ----------
class SqliteStore extends session.Store {
  constructor(db) { super(); this.db = db; }
  get(sid, cb) {
    const r = this.db.prepare('SELECT data, expires FROM sessions WHERE sid = ?').get(sid);
    if (!r || r.expires < Date.now()) return cb(null, null);
    cb(null, JSON.parse(r.data));
  }
  set(sid, sess, cb) {
    const exp = sess.cookie?.expires ? new Date(sess.cookie.expires).getTime() : Date.now() + 86400000;
    this.db.prepare('INSERT INTO sessions (sid, data, expires) VALUES (?, ?, ?) ON CONFLICT(sid) DO UPDATE SET data = excluded.data, expires = excluded.expires')
      .run(sid, JSON.stringify(sess), exp);
    cb && cb(null);
  }
  destroy(sid, cb) { this.db.prepare('DELETE FROM sessions WHERE sid = ?').run(sid); cb && cb(null); }
  touch(sid, sess, cb) { this.set(sid, sess, cb); }
}

const dollarsToCents = (v) => {
  const n = Number(String(v).replace(/[$,\s]/g, ''));
  if (!Number.isFinite(n)) return NaN;
  return Math.round(n * 100);
};
const validMonth = (v) => /^\d{4}-(0[1-9]|1[0-2])$/.test(String(v));
const validDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v)) && !Number.isNaN(Date.parse(v));

function createApp(db) {
  const app = express();
  app.disable('x-powered-by');
  // Hosts like Railway end HTTPS at their proxy; trust it so secure cookies work.
  app.set('trust proxy', 1);
  app.use(express.urlencoded({ extended: false }));
  app.use(express.static(path.join(__dirname, '..', 'public')));
  app.use(session({
    store: new SqliteStore(db),
    secret: process.env.SESSION_SECRET || getOrCreateSecret(db),
    resave: false,
    saveUninitialized: false,
    cookie: { httpOnly: true, sameSite: 'lax', secure: process.env.COOKIE_SECURE === '1', maxAge: 30 * 86400000 },
  }));

  // Current user, CSRF token, flash messages, render helper.
  app.use((req, res, next) => {
    const s = getSettings(db);
    req.settings = s;
    req.user = req.session.userId ? db.prepare('SELECT * FROM members WHERE id = ? AND active = 1').get(req.session.userId) : null;
    if (req.session.userId && !req.user) delete req.session.userId;
    if (!req.session.csrf) req.session.csrf = crypto.randomBytes(18).toString('hex');
    const flash = req.session.flash; delete req.session.flash;
    res.flash = (type, text) => { req.session.flash = { type, text }; };
    res.page = (title, body) => res.send(layout({ title, user: req.user, body: String(body), flash, csrf: req.session.csrf, fundName: s.fundName, path: req.path }));
    if (req.method === 'POST' && req.body._csrf !== req.session.csrf) {
      return res.status(403).send('Form expired. Go back, reload the page and try again.');
    }
    next();
  });

  const needLogin = (req, res, next) => {
    if (!req.user) return res.redirect('/login');
    if (req.user.must_change_password && req.path !== '/password') return res.redirect('/password');
    next();
  };
  const needManager = (req, res, next) => (req.user?.role === 'manager' ? next() : res.status(403).send('Only the fund manager can do this.'));
  const needAdmin = (req, res, next) => (req.user?.is_admin ? next() : res.status(403).send('Only the system administrator can do this.'));
  const needStaff = (req, res, next) => (req.user?.is_admin || req.user?.role === 'manager' ? next() : res.status(403).send('Only the fund manager or system administrator can see this.'));
  const csrf = (req) => csrfField(req.session.csrf);
  // Active fund managers other than `exceptId`, and whether one more fits under the limit.
  const managerSlots = (exceptId = 0) => {
    const n = db.prepare("SELECT COUNT(*) AS n FROM members WHERE role = 'manager' AND active = 1 AND id != ?").get(exceptId).n;
    return { count: n, max: getSettings(db).maxManagers, free: n < getSettings(db).maxManagers };
  };
  const limitMsg = (slots) => `The fund already has ${slots.count} active fund manager${slots.count === 1 ? '' : 's'}, the most allowed (${slots.max}). Remove or deactivate one first, or raise the limit in Settings.`;
  // Emails a member their sign-in link and temporary password. Returns a short note for the admin.
  const sendAccountEmail = async (req, member, pw, kind) => {
    const fund = getSettings(db).fundName;
    const url = process.env.APP_URL || `${req.protocol}://${req.get('host')}`;
    const first = member.name.split(' ')[0];
    const subject = kind === 'welcome' ? `Welcome to ${fund}: your sign-in details` : `${fund}: your password was reset`;
    const body = [`Hi ${first},`, '',
      kind === 'welcome' ? `You have been added to ${fund}. You can now see your contributions, any late payments or penalties, and the fund balance online.` : `Your ${fund} password was reset by the system administrator.`, '',
      `Sign in here: ${url}/login`,
      `Email: ${member.email}`,
      `Temporary password: ${pw}`, '',
      'You will be asked to choose your own password the first time you sign in.', '',
      'If you were not expecting this email, please contact the fund administrator.', '', fund].join('\n');
    const live = mail.configured();
    const r = db.prepare(`INSERT INTO emails (member_id, to_address, subject, body, kind, dedupe_key, status) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(member.id, member.email, subject, live ? body : mail.redact(body), kind, `${member.id}:${kind}:${Date.now()}`, live ? 'queued' : 'preview');
    if (!live) return ' No email was sent because email is not connected yet, so share the password yourself.';
    await mail.sendQueued(db);
    const st = db.prepare('SELECT status FROM emails WHERE id = ?').get(r.lastInsertRowid).status;
    return st === 'sent' ? ` A sign-in email was sent to ${member.email}.` : ' The sign-in email could not be sent (see the Emails page), so share the password yourself.';
  };
  const memberCount = () => db.prepare('SELECT COUNT(*) AS n FROM members').get().n;

  // ---------- first-run setup ----------
  app.get('/setup', (req, res) => {
    if (memberCount() > 0) return res.redirect('/login');
    res.page('Set up', html`
      <h1>Set up the fund</h1>
      <p>Create the system administrator's account. The administrator adds members, chooses the fund manager and the voting members, and sets the amounts.</p>
      <form method="post" action="/setup" class="stack">${csrf(req)}
        <label>Fund name <input name="fund_name" value="Family Fund" required></label>
        <label>Your name <input name="name" required></label>
        <label>Your email <input type="email" name="email" required></label>
        <label>Password (at least 8 characters) <input type="password" name="password" minlength="8" required></label>
        <label>Date you joined the fund <input type="date" name="joined_on" required oninput="const s=this.form.start_month; if (this.value && !s.dataset.touched) s.value=this.value.slice(0,7)"></label>
        <label>First month of contributions <input type="month" name="start_month" required oninput="this.dataset.touched=1"></label>
        <label class="check"><input type="checkbox" name="pays_dues" value="1" checked> I am also a fund member who pays contributions</label>
        <button>Create administrator account</button>
      </form>`);
  });
  app.post('/setup', (req, res) => {
    if (memberCount() > 0) return res.redirect('/login');
    const { name, email, password, start_month, fund_name } = req.body;
    if (!name || !email || !password || password.length < 8 || !validMonth(start_month) || !validDate(req.body.joined_on)) {
      res.flash('error', 'Please fill in every field. Password needs 8 or more characters.');
      return res.redirect('/setup');
    }
    setSetting(db, 'fund_name', fund_name || 'Family Fund');
    setSetting(db, 'fund_start_month', start_month);
    const r = db.prepare(`INSERT INTO members (name, email, password_hash, role, is_admin, pays_dues, is_voter, start_month, joined_on, must_change_password)
      VALUES (?, ?, ?, 'member', 1, ?, 0, ?, ?, 0)`).run(name.trim(), email.trim(), svc.hashPassword(password), req.body.pays_dues ? 1 : 0, start_month, req.body.joined_on);
    req.session.userId = Number(r.lastInsertRowid);
    res.flash('ok', 'Fund created. Next, add the members, then choose the fund manager and voting members.');
    res.redirect('/manage');
  });

  // ---------- login ----------
  app.get('/login', (req, res) => {
    if (memberCount() === 0) return res.redirect('/setup');
    if (req.user) return res.redirect('/');
    res.page('Sign in', html`
      <h1>Sign in</h1>
      <form method="post" action="/login" class="stack">${csrf(req)}
        <label>Email <input type="email" name="email" autocomplete="username" required></label>
        <label>Password <input type="password" name="password" autocomplete="current-password" required></label>
        <button>Sign in</button>
      </form>
      <p class="hint">Forgot your password? Ask the system administrator to reset it.</p>`);
  });
  const attempts = new Map();
  app.post('/login', (req, res) => {
    const key = `${req.ip}:${String(req.body.email).toLowerCase()}`;
    const a = attempts.get(key) || { n: 0, until: 0 };
    if (a.until > Date.now()) {
      res.flash('error', 'Too many tries. Wait 5 minutes and try again.');
      return res.redirect('/login');
    }
    const m = db.prepare('SELECT * FROM members WHERE email = ? AND active = 1').get(String(req.body.email || '').trim());
    if (!m || !svc.checkPassword(String(req.body.password || ''), m.password_hash)) {
      a.n += 1; if (a.n >= 5) { a.until = Date.now() + 5 * 60000; a.n = 0; }
      attempts.set(key, a);
      res.flash('error', 'Email or password is not right.');
      return res.redirect('/login');
    }
    attempts.delete(key);
    req.session.regenerate(() => {
      req.session.userId = m.id;
      req.session.csrf = crypto.randomBytes(18).toString('hex');
      res.redirect(m.must_change_password ? '/password' : '/');
    });
  });
  app.post('/logout', (req, res) => req.session.destroy(() => res.redirect('/login')));

  app.get('/password', needLogin, (req, res) => {
    res.page('Change password', html`
      <h1>${req.user.must_change_password ? 'Choose your own password' : 'Change password'}</h1>
      ${req.user.must_change_password ? html`<p>You signed in with a temporary password. Please choose a new one.</p>` : ''}
      <form method="post" action="/password" class="stack">${csrf(req)}
        <label>Current password <input type="password" name="current" required></label>
        <label>New password (at least 8 characters) <input type="password" name="password" minlength="8" required></label>
        <label>New password again <input type="password" name="password2" minlength="8" required></label>
        <button>Save password</button>
      </form>`);
  });
  app.post('/password', needLogin, (req, res) => {
    const { current, password, password2 } = req.body;
    if (!svc.checkPassword(String(current || ''), req.user.password_hash)) { res.flash('error', 'Current password is not right.'); return res.redirect('/password'); }
    if (!password || password.length < 8 || password !== password2) { res.flash('error', 'New passwords must match and have 8 or more characters.'); return res.redirect('/password'); }
    db.prepare('UPDATE members SET password_hash = ?, must_change_password = 0 WHERE id = ?').run(svc.hashPassword(password), req.user.id);
    res.flash('ok', 'Password saved.');
    res.redirect('/');
  });

  // ---------- member dashboard ----------
  app.get('/', needLogin, (req, res) => {
    if (!req.user.pays_dues) {
      const fund = svc.fundBalance(db);
      return res.page('Home', html`<div class="balance"><div class="label">Total fund balance</div><div class="big">${money(fund.balanceCents)}</div></div>
        <p>This is an administrator account that does not pay contributions.</p>
        <p><a class="button" href="/manage">Members</a> <a class="button secondary" href="/manage/settings">Settings</a></p>
        <p><a href="/password">Change my password</a></p>`);
    }
    const ledger = svc.memberLedger(db, req.user);
    const fund = svc.fundBalance(db);
    const payments = db.prepare('SELECT * FROM payments WHERE member_id = ? ORDER BY paid_on DESC, id DESC').all(req.user.id);
    const notices = db.prepare('SELECT id, subject, created_at FROM emails WHERE member_id = ? ORDER BY id DESC LIMIT 10').all(req.user.id);
    res.page('My status', html`
      <p class="greet">Hi ${req.user.name.split(' ')[0]}</p>
      <div class="balance"><div class="label">Total fund balance</div><div class="big">${money(fund.balanceCents)}</div>
        <div class="balance-foot">${money(req.settings.dueCents)} a month · ${req.user.joined_on ? `joined ${fmtDate(req.user.joined_on)}` : `member since ${monthLabel(ledger.startMonth)}`}</div></div>
      ${ledgerSummary(ledger, req.settings)}
      ${monthGrid(ledger)}
      <h3>My payments</h3>
      ${payments.length ? html`<table><thead><tr><th>Date</th><th class="num">Amount</th><th>Note</th></tr></thead><tbody>
        ${payments.map((p) => html`<tr><td>${fmtDate(p.paid_on)}</td><td class="num">${money(p.amount_cents)}</td><td>${p.note}</td></tr>`)}
      </tbody></table>` : html`<p class="hint">No payments recorded yet.</p>`}
      <h3>Notices sent to me</h3>
      ${notices.length ? html`<div class="panel links">${notices.map((n) => html`<a href="/notices/${n.id}"><span>${n.subject.replace(/^.*?:\s*/, '')}</span><small>${fmtDate(n.created_at.slice(0, 10))}</small></a>`)}</div>` : html`<p class="hint">None.</p>`}
      <p class="center"><a class="button secondary" href="/password">Change my password</a></p>`);
  });

  app.get('/notices/:id', needLogin, (req, res) => {
    const e = db.prepare('SELECT * FROM emails WHERE id = ?').get(req.params.id);
    const staff = req.user.is_admin || req.user.role === 'manager';
    if (!e || (e.member_id !== req.user.id && !staff)) return res.status(404).send('Not found');
    res.page(e.subject, html`<p><a href="${staff ? '/manage/emails' : '/'}">← Back</a></p>
      <div class="email"><div><b>To:</b> ${e.to_address}</div><div><b>Subject:</b> ${e.subject}</div>
      <div class="hint">${e.status === 'preview' ? 'Preview only, not sent (no email service connected yet)' : e.status} · ${e.created_at}</div>
      <pre>${e.body}</pre></div>`);
  });

  // ---------- manager: members ----------
  app.get('/manage', needLogin, needStaff, (req, res) => {
    const members = db.prepare('SELECT * FROM members ORDER BY active DESC, name').all();
    const activeDues = members.filter((m) => m.active && m.pays_dues).length;
    const fund = svc.fundBalance(db);
    let totalOwed = 0; let behind = 0;
    const isAdmin = !!req.user.is_admin; const isMgr = req.user.role === 'manager';
    const rows = members.map((m) => {
      if (!m.pays_dues) {
        return html`<tr class="${m.active ? '' : 'muted'}"><td>${isAdmin ? html`<a href="/manage/members/${m.id}">${m.name}</a>` : m.name}${m.is_admin ? html` <span class="tag">admin</span>` : ''}${m.role === 'manager' ? html` <span class="tag">manager</span>` : ''}${m.is_voter ? html` <span class="tag">voter</span>` : ''}</td><td class="hint">Does not pay dues</td><td></td><td></td></tr>`;
      }
      const l = svc.memberLedger(db, m);
      if (m.active) { totalOwed += l.overdueTotalCents; if (l.overdueTotalCents > 0) behind += 1; }
      return html`<tr class="${m.active ? '' : 'muted'}">
        <td><a href="/manage/members/${m.id}">${m.name}</a>${m.is_admin ? html` <span class="tag">admin</span>` : ''}${m.role === 'manager' ? html` <span class="tag">manager</span>` : ''}${m.is_voter ? html` <span class="tag">voter</span>` : ''}${m.active ? '' : ' (inactive)'}</td>
        <td>${statusBadge(l)}</td>
        <td class="num">${money(l.overdueTotalCents)}</td>
        <td class="num">${isMgr && m.active ? html`<a class="button small" href="/manage/payments/new?member=${m.id}">+ Payment</a>` : ''}</td></tr>`;
    });
    res.page('Members', html`
      <div class="balance"><div class="label">Total fund balance</div><div class="big">${money(fund.balanceCents)}</div>
        <div class="balance-foot">Paid in ${money(fund.paidInCents)} · Paid out ${money(fund.paidOutCents)}${fund.openingCents ? ` · Opening ${money(fund.openingCents)}` : ''}</div></div>
      <div class="row"><h1>Members (${activeDues})</h1>
        <div>${isMgr ? html`<a class="button" href="/manage/payments/new">Record payment</a>` : ''} ${isAdmin ? html`<a class="button secondary" href="/manage/members/new">Add member</a>` : ''}</div></div>
      ${members.filter((m) => m.role === 'manager' && m.active).length > req.settings.maxManagers ? html`<p class="note warn">There are more active fund managers than the limit of ${req.settings.maxManagers}. ${isAdmin ? 'Untick Fund manager on one of them, or raise the limit in Settings.' : ''}</p>` : ''}
      ${!members.some((m) => m.role === 'manager' && m.active) ? html`<p class="note warn">No fund manager is chosen yet. ${isAdmin ? 'Open a member and set them as the fund manager.' : ''}</p>` : ''}
      <p class="hint">${behind} member${behind === 1 ? ' is' : 's are'} behind, owing ${money(totalOwed)} in late contributions and penalties.</p>
      <table class="members"><thead><tr><th>Name</th><th>Status</th><th class="num">Late + penalty</th><th></th></tr></thead><tbody>${rows}</tbody></table>`);
  });

  const memberForm = (req, m, action, submit) => html`
    <form method="post" action="${action}" class="stack">${csrf(req)}
      <label>Full name <input name="name" value="${m.name}" required></label>
      <label>Email (used to sign in and for notices) <input type="email" name="email" value="${m.email}" required></label>
      <label>Date joined <input type="date" name="joined_on" value="${m.joined_on || ''}" required oninput="const s=this.form.start_month; if (this.value && !s.dataset.touched) s.value=this.value.slice(0,7)"></label>
      <label>First month they owe a contribution <input type="month" name="start_month" value="${m.start_month}" required oninput="this.dataset.touched=1"></label>
      <p class="hint">Filled in from the join date; change it if their contributions start in a different month.</p>
      ${req.settings.fundStartMonth && m.start_month && req.settings.fundStartMonth > m.start_month ? html`<p class="hint">The fund's contributions start in ${monthLabel(monthIndex(req.settings.fundStartMonth))}, so they owe from then.</p>` : ''}
      <label class="check"><input type="checkbox" name="is_voter" value="1" ${m.is_voter ? 'checked' : ''}> Voting member (can approve payouts)</label>
      <label class="check"><input type="checkbox" name="is_manager" value="1" ${m.role === 'manager' ? 'checked' : ''}> Fund manager (records payments; up to ${req.settings.maxManagers} at a time)</label>
      <label class="check"><input type="checkbox" name="pays_dues" value="1" ${m.pays_dues !== 0 ? 'checked' : ''}> Pays monthly contributions</label>
      <label class="check"><input type="checkbox" name="is_admin" value="1" ${m.is_admin ? 'checked' : ''}> System administrator</label>
      ${m.id ? html`<label class="check"><input type="checkbox" name="active" value="1" ${m.active ? 'checked' : ''}> Active (can sign in, owes contributions)</label>` : ''}
      <button>${submit}</button>
    </form>`;

  app.get('/manage/members/new', needLogin, needAdmin, (req, res) => {
    res.page('Add member', html`<p><a href="/manage">← Members</a></p><h1>Add member</h1>
      ${memberForm(req, { name: '', email: '', start_month: '', joined_on: '', is_voter: 0, pays_dues: 1, is_admin: 0, role: 'member' }, '/manage/members', 'Add member')}`);
  });
  app.post('/manage/members', needLogin, needAdmin, async (req, res) => {
    const { name, email, start_month, joined_on } = req.body;
    if (!name || !email || !validMonth(start_month) || !validDate(joined_on)) { res.flash('error', 'Name, email, date joined and start month are needed.'); return res.redirect('/manage/members/new'); }
    const pw = svc.tempPassword();
    try {
      const r = db.prepare('INSERT INTO members (name, email, password_hash, is_voter, pays_dues, is_admin, start_month, joined_on) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(name.trim(), email.trim(), svc.hashPassword(pw), req.body.is_voter ? 1 : 0, req.body.pays_dues ? 1 : 0, req.body.is_admin ? 1 : 0, start_month, joined_on);
      let extra = '';
      if (req.body.is_manager) {
        const slots = managerSlots();
        if (slots.free) db.prepare("UPDATE members SET role = 'manager' WHERE id = ?").run(r.lastInsertRowid);
        else extra = ` They were added as a regular member: ${limitMsg(slots)}`;
      }
      const sentNote = await sendAccountEmail(req, db.prepare('SELECT * FROM members WHERE id = ?').get(r.lastInsertRowid), pw, 'welcome');
      req.session.flash = { type: extra ? 'error' : 'ok', text: `${name} added. Temporary password: ${pw}.${sentNote}${extra}` };
      res.redirect(`/manage/members/${r.lastInsertRowid}`);
    } catch (e) {
      res.flash('error', /UNIQUE/.test(e.message) ? 'Someone already uses that email.' : e.message);
      res.redirect('/manage/members/new');
    }
  });

  app.get('/manage/members/:id', needLogin, needStaff, (req, res) => {
    const m = db.prepare('SELECT * FROM members WHERE id = ?').get(req.params.id);
    if (!m) return res.status(404).send('Not found');
    const isAdmin = !!req.user.is_admin; const isMgr = req.user.role === 'manager';
    const ledger = svc.memberLedger(db, m);
    const paidTotal = db.prepare('SELECT COALESCE(SUM(amount_cents),0) AS n FROM payments WHERE member_id = ?').get(m.id).n;
    const deleteWarning = `Permanently delete ${m.name}? This also deletes their payments (${money(paidTotal)}), payout requests, votes and notices. It cannot be undone.`;
    const payments = db.prepare('SELECT p.*, r.name AS recorder, e.name AS editor FROM payments p LEFT JOIN members r ON r.id = p.recorded_by LEFT JOIN members e ON e.id = p.edited_by WHERE member_id = ? ORDER BY paid_on DESC, p.id DESC').all(m.id);
    res.page(m.name, html`<p><a href="/manage">← Members</a></p>
      <div class="row"><h1>${m.name}</h1>${isMgr && m.pays_dues ? html`<a class="button" href="/manage/payments/new?member=${m.id}">Record payment</a>` : ''}</div>
      ${m.pays_dues ? ledgerSummary(ledger, req.settings) : html`<p class="hint">This account does not pay contributions.</p>`}
      ${monthGrid(ledger)}
      <h3>Payments</h3>
      ${payments.length ? html`<table><thead><tr><th>Date</th><th class="num">Amount</th><th>Note</th><th></th></tr></thead><tbody>
        ${payments.map((p) => html`<tr><td>${fmtDate(p.paid_on)}</td><td class="num">${money(p.amount_cents)}</td><td>${p.note}<div class="hint">by ${p.recorder || '?'}${p.editor ? ` · edited by ${p.editor} ${fmtDate(p.edited_at.slice(0, 10))}` : ''}</div></td>
        <td class="num">${isMgr || isAdmin ? html`<a class="button small secondary" href="/manage/payments/${p.id}/edit">Edit</a>` : ''}</td></tr>`)}
      </tbody></table>` : html`<p class="hint">No payments yet.</p>`}
      ${isAdmin ? html`<h3>Details and roles</h3>
      ${memberForm(req, m, `/manage/members/${m.id}`, 'Save changes')}
      <h3>Sign-in</h3>
      <form method="post" action="/manage/members/${m.id}/reset-password">${csrf(req)}<button class="secondary">Reset password</button></form>
      ${m.id !== req.user.id ? html`<h3>Account</h3>
      <div class="card">
        <p>${m.active ? 'This account is active.' : 'This account is deactivated: they cannot sign in and get no emails. Their records are kept.'}</p>
        <div class="row" style="justify-content:flex-start">
          <form method="post" action="/manage/members/${m.id}/active" class="inline">${csrf(req)}<input type="hidden" name="active" value="${m.active ? 0 : 1}">
            <button class="secondary">${m.active ? 'Deactivate account' : 'Activate account'}</button></form>
          <form method="post" action="/manage/members/${m.id}/delete" class="inline" onsubmit="return confirm(${JSON.stringify(deleteWarning)})">${csrf(req)}<button class="link danger">Delete permanently</button></form>
        </div>
        <p class="hint">Deleting also removes ${payments.length} payment${payments.length === 1 ? '' : 's'}, their payout requests, votes and notices, and the fund balance changes to match. Deactivate instead to keep the records.</p>
      </div>` : ''}` : ''}`);
  });
  app.post('/manage/members/:id', needLogin, needAdmin, (req, res) => {
    const m = db.prepare('SELECT * FROM members WHERE id = ?').get(req.params.id);
    if (!m) return res.status(404).send('Not found');
    const { name, email, start_month, joined_on } = req.body;
    if (!name || !email || !validMonth(start_month) || !validDate(joined_on)) { res.flash('error', 'Name, email, date joined and start month are needed.'); return res.redirect(`/manage/members/${m.id}`); }
    const self = m.id === req.user.id;
    const active = self ? 1 : (req.body.active ? 1 : 0);
    const isAdmin = self ? 1 : (req.body.is_admin ? 1 : 0); // you cannot remove your own admin rights
    try {
      db.prepare('UPDATE members SET name = ?, email = ?, start_month = ?, joined_on = ?, is_voter = ?, pays_dues = ?, is_admin = ?, active = ? WHERE id = ?')
        .run(name.trim(), email.trim(), start_month, joined_on, req.body.is_voter ? 1 : 0, req.body.pays_dues ? 1 : 0, isAdmin, active, m.id);
      let note = '';
      if (req.body.is_manager && m.role !== 'manager') {
        const slots = managerSlots(m.id);
        if (!active || slots.free) db.prepare("UPDATE members SET role = 'manager' WHERE id = ?").run(m.id);
        else note = ` They were not made a fund manager. ${limitMsg(slots)}`;
      } else if (!req.body.is_manager && m.role === 'manager') {
        db.prepare("UPDATE members SET role = 'member' WHERE id = ?").run(m.id);
        note = ' They are now a regular member.';
      } else if (m.role === 'manager' && active && !m.active && !managerSlots(m.id).free) {
        db.prepare("UPDATE members SET role = 'member' WHERE id = ?").run(m.id);
        note = ` They were reactivated as a regular member. ${limitMsg(managerSlots(m.id))}`;
      }
      res.flash(note.includes('not made') || note.includes('reactivated') ? 'error' : 'ok', `Saved.${note}`);
    } catch (e) { res.flash('error', /UNIQUE/.test(e.message) ? 'Someone already uses that email.' : e.message); }
    res.redirect(`/manage/members/${m.id}`);
  });
  app.post('/manage/members/:id/active', needLogin, needAdmin, (req, res) => {
    const m = db.prepare('SELECT * FROM members WHERE id = ?').get(req.params.id);
    if (!m || m.id === req.user.id) return res.status(404).send('Not found');
    const active = req.body.active === '1' ? 1 : 0;
    let note = '';
    if (active && m.role === 'manager' && !managerSlots(m.id).free) {
      db.prepare("UPDATE members SET role = 'member' WHERE id = ?").run(m.id);
      note = ` They were reactivated as a regular member. ${limitMsg(managerSlots(m.id))}`;
    }
    db.prepare('UPDATE members SET active = ? WHERE id = ?').run(active, m.id);
    if (!active) {
      db.prepare('DELETE FROM sessions WHERE data LIKE ?').run(`%"userId":${m.id}%`);
      if (m.role === 'manager') note = ' They keep the fund manager role but cannot sign in until reactivated.';
    }
    res.flash(note.includes('reactivated as') ? 'error' : 'ok', `${m.name} is now ${active ? 'active' : 'deactivated'}.${note}`);
    res.redirect(`/manage/members/${m.id}`);
  });
  app.post('/manage/members/:id/delete', needLogin, needAdmin, (req, res) => {
    const m = db.prepare('SELECT * FROM members WHERE id = ?').get(req.params.id);
    if (!m || m.id === req.user.id) return res.status(404).send('Not found');
    db.exec('BEGIN');
    try {
      const reqIds = db.prepare('SELECT id FROM payout_requests WHERE member_id = ? OR requested_by = ?').all(m.id, m.id).map((r) => r.id);
      for (const id of reqIds) { db.prepare('DELETE FROM votes WHERE request_id = ?').run(id); db.prepare('DELETE FROM payout_requests WHERE id = ?').run(id); }
      db.prepare('DELETE FROM votes WHERE voter_id = ?').run(m.id);
      db.prepare('DELETE FROM payments WHERE member_id = ?').run(m.id);
      db.prepare('UPDATE payments SET recorded_by = NULL WHERE recorded_by = ?').run(m.id);
      db.prepare('DELETE FROM emails WHERE member_id = ?').run(m.id);
      db.prepare('DELETE FROM sessions WHERE data LIKE ?').run(`%"userId":${m.id}%`);
      db.prepare('DELETE FROM members WHERE id = ?').run(m.id);
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    res.flash('ok', `${m.name} was deleted.`);
    res.redirect('/manage');
  });
  app.post('/manage/members/:id/reset-password', needLogin, needAdmin, async (req, res) => {
    const m = db.prepare('SELECT * FROM members WHERE id = ?').get(req.params.id);
    if (!m) return res.status(404).send('Not found');
    const pw = svc.tempPassword();
    db.prepare('UPDATE members SET password_hash = ?, must_change_password = 1 WHERE id = ?').run(svc.hashPassword(pw), m.id);
    db.prepare("DELETE FROM sessions WHERE data LIKE ?").run(`%"userId":${m.id}%`);
    const sentNote = await sendAccountEmail(req, m, pw, 'password');
    res.flash('ok', `New temporary password for ${m.name}: ${pw}.${sentNote}`);
    res.redirect(`/manage/members/${m.id}`);
  });

  // ---------- manager: payments ----------
  app.get('/manage/payments/new', needLogin, needManager, (req, res) => {
    const members = db.prepare('SELECT id, name FROM members WHERE active = 1 AND pays_dues = 1 ORDER BY name').all();
    const sel = Number(req.query.member) || 0;
    res.page('Record payment', html`<p><a href="/manage">← Members</a></p><h1>Record a payment</h1>
      <form method="post" action="/manage/payments" class="stack">${csrf(req)}
        <label>Member <select name="member_id" required><option value="">Choose…</option>
          ${members.map((m) => html`<option value="${m.id}" ${m.id === sel ? 'selected' : ''}>${m.name}${m.id === req.user.id ? ' (me)' : ''}</option>`)}</select></label>
        <label>Amount in dollars <input name="amount" inputmode="decimal" value="${(req.settings.dueCents / 100).toFixed(2)}" required></label>
        <label>Date received <input type="date" name="paid_on" value="${svc.today()}" max="${svc.today()}" required></label>
        <label>Note (optional) <input name="note" placeholder="e.g. Zelle, cash"></label>
        <button>Save payment</button>
      </form>
      <p class="hint">Payments clear the member's oldest unpaid month first, then penalties, in the order they were owed. Extra money is kept as credit for future months.</p>`);
  });
  app.post('/manage/payments', needLogin, needManager, (req, res) => {
    const m = db.prepare('SELECT * FROM members WHERE id = ?').get(req.body.member_id);
    const cents = dollarsToCents(req.body.amount);
    if (!m || !(cents > 0) || !validDate(req.body.paid_on) || req.body.paid_on > svc.today()) {
      res.flash('error', 'Choose a member, a positive amount and a date that is not in the future.');
      return res.redirect('/manage/payments/new');
    }
    db.prepare('INSERT INTO payments (member_id, amount_cents, paid_on, note, recorded_by) VALUES (?, ?, ?, ?, ?)')
      .run(m.id, cents, req.body.paid_on, String(req.body.note || '').slice(0, 200), req.user.id);
    res.flash('ok', `Saved ${money(cents)} from ${m.name}.`);
    res.redirect(`/manage/members/${m.id}`);
  });
  app.get('/manage/payments/:id/edit', needLogin, needStaff, (req, res) => {
    const p = db.prepare('SELECT p.*, m.name FROM payments p JOIN members m ON m.id = p.member_id WHERE p.id = ?').get(req.params.id);
    if (!p) return res.status(404).send('Not found');
    res.page('Edit payment', html`<p><a href="/manage/members/${p.member_id}">← ${p.name}</a></p><h1>Edit payment</h1>
      <form method="post" action="/manage/payments/${p.id}/edit" class="stack">${csrf(req)}
        <label>Member <input value="${p.name}" disabled></label>
        <label>Amount in dollars <input name="amount" inputmode="decimal" value="${(p.amount_cents / 100).toFixed(2)}" required></label>
        <label>Date received <input type="date" name="paid_on" value="${p.paid_on}" max="${svc.today()}" required></label>
        <label>Note (optional) <input name="note" value="${p.note}"></label>
        <button>Save changes</button>
      </form>
      <h3>Delete</h3>
      <div class="card"><p class="hint">Deleting removes this payment from ${p.name}'s record and from the fund balance. Their status and any penalties are worked out again.</p>
        <form method="post" action="/manage/payments/${p.id}/delete" onsubmit="return confirm('Delete this ${money(p.amount_cents)} payment from ${fmtDate(p.paid_on)}?')">${csrf(req)}<button class="secondary danger">Delete this payment</button></form></div>`);
  });
  app.post('/manage/payments/:id/edit', needLogin, needStaff, (req, res) => {
    const p = db.prepare('SELECT * FROM payments WHERE id = ?').get(req.params.id);
    if (!p) return res.status(404).send('Not found');
    const cents = dollarsToCents(req.body.amount);
    if (!(cents > 0) || !validDate(req.body.paid_on) || req.body.paid_on > svc.today()) {
      res.flash('error', 'Use a positive amount and a date that is not in the future.');
      return res.redirect(`/manage/payments/${p.id}/edit`);
    }
    db.prepare("UPDATE payments SET amount_cents = ?, paid_on = ?, note = ?, edited_by = ?, edited_at = datetime('now') WHERE id = ?")
      .run(cents, req.body.paid_on, String(req.body.note || '').slice(0, 200), req.user.id, p.id);
    res.flash('ok', `Payment updated to ${money(cents)} on ${fmtDate(req.body.paid_on)}.`);
    res.redirect(`/manage/members/${p.member_id}`);
  });
  app.post('/manage/payments/:id/delete', needLogin, needStaff, (req, res) => {
    const p = db.prepare('SELECT * FROM payments WHERE id = ?').get(req.params.id);
    if (!p) return res.status(404).send('Not found');
    db.prepare('DELETE FROM payments WHERE id = ?').run(p.id);
    res.flash('ok', `Deleted the ${money(p.amount_cents)} payment from ${fmtDate(p.paid_on)}.`);
    res.redirect(`/manage/members/${p.member_id}`);
  });

  // ---------- payouts ----------
  app.get('/payouts', needLogin, (req, res) => {
    const u = req.user;
    const isMgr = u.role === 'manager';
    const events = db.prepare('SELECT * FROM event_types WHERE active = 1 ORDER BY id').all();
    // Members see their own requests. Voters also see requests waiting for votes. The manager sees all.
    const where = isMgr ? '? > 0' : u.is_voter ? "(r.member_id = ? OR r.status IN ('pending','approved'))" : 'r.member_id = ?';
    const reqs = db.prepare(`SELECT r.*, m.name AS member_name, e.name AS event_name, q.name AS requester
      FROM payout_requests r JOIN members m ON m.id = r.member_id JOIN event_types e ON e.id = r.event_type_id
      JOIN members q ON q.id = r.requested_by WHERE ${where} ORDER BY r.id DESC`).all(u.id);
    const myVotes = new Map(db.prepare('SELECT request_id, vote FROM votes WHERE voter_id = ?').all(u.id).map((v) => [v.request_id, v.vote]));
    const members = isMgr ? db.prepare('SELECT id, name FROM members WHERE active = 1 ORDER BY name').all() : [];
    const needed = req.settings.approvalsNeeded;
    res.page('Payouts', html`
      <h1>Life-event payouts</h1>
      <p class="hint">A payout needs ${needed} approvals from voting members. Nobody votes on their own payout. Once paid, it comes out of the fund balance everyone sees.</p>
      <p class="note warn">Payout amounts below are placeholders until the family decides. The system administrator can change them in Settings.</p>
      <table><thead><tr><th>Event</th><th class="num">Payout</th></tr></thead><tbody>
        ${events.map((e) => html`<tr><td>${e.name}</td><td class="num">${money(e.payout_cents)}</td></tr>`)}</tbody></table>
      <h3>Request a payout</h3>
      <form method="post" action="/payouts" class="stack">${csrf(req)}
        ${isMgr ? html`<label>For member <select name="member_id">${members.map((m) => html`<option value="${m.id}" ${m.id === u.id ? 'selected' : ''}>${m.name}</option>`)}</select></label>` : ''}
        <label>Life event <select name="event_type_id" required>${events.map((e) => html`<option value="${e.id}">${e.name} (${money(e.payout_cents)})</option>`)}</select></label>
        <label>Details (date, who, anything voters should know) <textarea name="details" rows="3" required></textarea></label>
        <button>Send request</button>
      </form>
      <h3>Requests</h3>
      ${reqs.length ? html`<div class="requests">${reqs.map((r) => {
        const t = svc.tallyVotes(db, r.id);
        const mine = myVotes.get(r.id);
        const canVote = u.is_voter && r.status === 'pending' && r.member_id !== u.id;
        return html`<div class="request card">
          <div class="row"><b>${r.event_name} · ${r.member_name}</b><span class="badge ${r.status === 'paid' ? 'good' : r.status === 'rejected' ? 'bad' : 'warn'}">${r.status}</span></div>
          <div>${money(r.amount_cents)} · requested ${r.created_at.slice(0, 10)} by ${r.requester}</div>
          <div class="details">${r.details}</div>
          <div class="hint">Approvals ${t.approve} of ${needed} · Rejections ${t.reject}${mine ? ` · You voted ${mine}` : ''}${r.paid_on ? ` · Paid ${r.paid_on}` : ''}</div>
          ${canVote ? html`<div class="actions">
            <form method="post" action="/payouts/${r.id}/vote" class="inline">${csrf(req)}<input type="hidden" name="vote" value="approve"><button class="small">Approve</button></form>
            <form method="post" action="/payouts/${r.id}/vote" class="inline">${csrf(req)}<input type="hidden" name="vote" value="reject"><button class="small secondary">Reject</button></form></div>` : ''}
          ${isMgr && r.status === 'approved' ? html`<form method="post" action="/payouts/${r.id}/paid" class="inline">${csrf(req)}
            <input type="date" name="paid_on" value="${svc.today()}" max="${svc.today()}"> <button class="small">Mark as paid out</button></form>` : ''}
          ${r.status === 'pending' && (r.requested_by === u.id || isMgr) ? html`<form method="post" action="/payouts/${r.id}/cancel" class="inline" onsubmit="return confirm('Withdraw this request?')">${csrf(req)}<button class="link danger">Withdraw</button></form>` : ''}
        </div>`;
      })}</div>` : html`<p class="hint">No requests yet.</p>`}`);
  });
  app.post('/payouts', needLogin, (req, res) => {
    const e = db.prepare('SELECT * FROM event_types WHERE id = ? AND active = 1').get(req.body.event_type_id);
    const memberId = req.user.role === 'manager' && req.body.member_id ? Number(req.body.member_id) : req.user.id;
    const m = db.prepare('SELECT * FROM members WHERE id = ? AND active = 1').get(memberId);
    if (!e || !m || !String(req.body.details || '').trim()) { res.flash('error', 'Choose an event and add some details.'); return res.redirect('/payouts'); }
    db.prepare('INSERT INTO payout_requests (member_id, event_type_id, amount_cents, details, requested_by) VALUES (?, ?, ?, ?, ?)')
      .run(m.id, e.id, e.payout_cents, String(req.body.details).slice(0, 1000), req.user.id);
    res.flash('ok', 'Request sent to the voting members.');
    res.redirect('/payouts');
  });
  app.post('/payouts/:id/vote', needLogin, (req, res) => {
    try {
      const vote = req.body.vote === 'approve' ? 'approve' : 'reject';
      const status = svc.castVote(db, Number(req.params.id), req.user, vote);
      res.flash('ok', status === 'pending' ? 'Vote saved.' : `Vote saved. The request is now ${status}.`);
    } catch (e) { res.flash('error', e.message); }
    res.redirect('/payouts');
  });
  app.post('/payouts/:id/paid', needLogin, needManager, (req, res) => {
    const r = db.prepare("SELECT * FROM payout_requests WHERE id = ? AND status = 'approved'").get(req.params.id);
    if (!r || !validDate(req.body.paid_on)) { res.flash('error', 'Only approved requests can be paid out.'); return res.redirect('/payouts'); }
    db.prepare("UPDATE payout_requests SET status = 'paid', paid_on = ? WHERE id = ?").run(req.body.paid_on, r.id);
    res.flash('ok', `Paid out ${money(r.amount_cents)}. The fund balance is updated.`);
    res.redirect('/payouts');
  });
  app.post('/payouts/:id/cancel', needLogin, (req, res) => {
    const r = db.prepare("SELECT * FROM payout_requests WHERE id = ? AND status = 'pending'").get(req.params.id);
    if (!r || (r.requested_by !== req.user.id && req.user.role !== 'manager')) return res.status(404).send('Not found');
    db.prepare('DELETE FROM votes WHERE request_id = ?').run(r.id);
    db.prepare('DELETE FROM payout_requests WHERE id = ?').run(r.id);
    res.flash('ok', 'Request withdrawn.');
    res.redirect('/payouts');
  });

  // ---------- manager: emails ----------
  app.get('/manage/emails', needLogin, needStaff, (req, res) => {
    const emails = db.prepare('SELECT e.*, m.name FROM emails e LEFT JOIN members m ON m.id = e.member_id ORDER BY e.id DESC LIMIT 200').all();
    res.page('Emails', html`
      <h1>Email notices</h1>
      ${mail.configured() ? html`<p class="note good">Email sending is on (Brevo). New notices are sent from ${mail.fromAddress()}.</p>` : html`<p class="note warn">Preview mode: notices are written here but not sent, because no email service is connected yet. See the README to connect Brevo.</p>`}
      <p class="hint">On day ${req.settings.reminderDay || '(off)'} of each month the app sends a friendly reminder to members who have not paid that month yet. On day ${req.settings.noticeDay} of the next month it writes a notice to every member who is still behind: a "missed month" notice, or a milestone notice at 3, 6, 9 and 12 months late with everything owed and the penalty. It checks every few hours; you can also run it now. Notices start from ${req.settings.notifyFromMonth ? monthLabel(monthIndex(req.settings.notifyFromMonth)) : 'this month'} on.</p>
      <form method="post" action="/manage/emails/run" class="inline">${csrf(req)}<button>Check for new notices now</button></form>
      ${req.user.is_admin ? html` <a class="button secondary" href="/manage/simulate">Test email scenarios</a>` : ''}
      ${emails.length ? html`<table><thead><tr><th>Member</th><th>Notice</th><th>Created</th></tr></thead><tbody>
        ${emails.map((e) => html`<tr><td>${e.name}</td><td><a href="/notices/${e.id}">${e.subject}</a> <span class="badge ${e.status === 'sent' ? 'good' : e.status === 'failed' ? 'bad' : 'warn'}">${e.status}</span></td><td>${e.created_at.slice(0, 10)}</td></tr>`)}
      </tbody></table>` : html`<p class="hint">No notices yet.</p>`}`);
  });
  app.get('/manage/simulate', needLogin, needAdmin, (req, res) => {
    const members = db.prepare('SELECT * FROM members WHERE pays_dues = 1 ORDER BY active DESC, name').all();
    const m = members.find((x) => x.id === Number(req.query.member)) || null;
    const until = validDate(req.query.date) ? req.query.date : '';
    const results = m && until ? svc.simulateEmails(db, m, until) : null;
    const kindLabel = { reminder: 'Friendly reminder', missed: 'Missed contribution', milestone: 'Late milestone' };
    const s = req.settings;
    res.page('Test email scenarios', html`<p><a href="/manage/emails">← Emails</a></p>
      <h1>Test email scenarios</h1>
      <p class="hint">Pick a member and a date. The app lists every email that member would get up to that date, using the payments recorded so far. Nothing is sent and nothing is saved.</p>
      <p class="hint">Tip: to try a "what if", add a test member (for example "Test Member", joined Nov 13), record the payments you want to try, run it here, then delete the test member. Deleting removes their payments, so the fund balance is unaffected.</p>
      <form method="get" action="/manage/simulate" class="stack">
        <label>Member <select name="member" required><option value="">Choose…</option>
          ${members.map((x) => html`<option value="${x.id}" ${m && x.id === m.id ? 'selected' : ''}>${x.name}${x.active ? '' : ' (inactive)'}</option>`)}</select></label>
        <label>Show emails up to this date <input type="date" name="date" value="${until}" required></label>
        <button>Show emails</button>
      </form>
      <p class="hint">Current settings: reminder on day ${s.reminderDay || '(off)'}, late notices on day ${s.noticeDay} of the next month, notices start from ${s.notifyFromMonth ? monthLabel(monthIndex(s.notifyFromMonth)) : 'this month'}.</p>
      ${results ? html`<h3>${m.name}: ${results.filter((r) => !r.skipped).length} email${results.filter((r) => !r.skipped).length === 1 ? '' : 's'} up to ${fmtDate(until)}</h3>
        ${results.length ? html`<div class="requests">${results.map((r) => html`<details class="card sim ${r.skipped ? 'muted' : ''}">
          <summary><b>${fmtDate(r.date)}</b> · ${kindLabel[r.kind]} ${r.skipped ? html`<span class="badge warn">not sent: before notices start</span>` : ''}<div class="hint">${r.subject}</div></summary>
          <pre class="simbody">${r.body}</pre></details>`)}</div>` : html`<p class="hint">No emails: this member is paid up for the whole period.</p>`}` : ''}`);
  });
  app.post('/manage/emails/run', needLogin, needStaff, async (req, res) => {
    const n = svc.runNotifications(db);
    const r = await mail.sendQueued(db);
    res.flash(r.failed ? 'error' : 'ok', `${n ? `${n} new notice${n === 1 ? '' : 's'} written.` : 'No new notices.'}${r.sent ? ` ${r.sent} sent.` : ''}${r.failed ? ` ${r.failed} failed to send: ${r.lastError}` : ''}`);
    res.redirect('/manage/emails');
  });

  // ---------- manager: settings ----------
  app.get('/manage/settings', needLogin, needAdmin, (req, res) => {
    const s = req.settings;
    const events = db.prepare('SELECT * FROM event_types ORDER BY id').all();
    const managers = db.prepare("SELECT id, name, active FROM members WHERE role = 'manager' ORDER BY active DESC, name").all();
    const tierByMonths = Object.fromEntries(s.tiers.map((t) => [t.months, t.cents]));
    res.page('Settings', html`<h1>Settings</h1>
      <form method="post" action="/manage/settings" class="stack">${csrf(req)}
        <label>Fund name <input name="fund_name" value="${s.fundName}" required></label>
        <label>Monthly contribution ($) <input name="due" inputmode="decimal" value="${(s.dueCents / 100).toFixed(2)}" required></label>
        <label>First month contributions start <input type="month" name="fund_start_month" value="${s.fundStartMonth}"></label>
        <p class="hint">Nobody owes contributions before this month. A member whose own start month is earlier starts here instead.</p>
        <fieldset><legend>Penalty for a late period (total, not added up)</legend>
          ${[3, 6, 9, 12].map((mo) => html`<label>${mo} months late ($) <input name="tier_${mo}" inputmode="decimal" value="${((tierByMonths[mo] || 0) / 100).toFixed(2)}"></label>`)}
          <p class="hint">Default: $25, $50, $75, then $300 at 12 months.</p>
        </fieldset>
        <label>Opening fund balance ($), money held before this app <input name="opening" inputmode="decimal" value="${(s.openingBalanceCents / 100).toFixed(2)}"></label>
        <label>Approvals needed for a payout <input type="number" min="1" name="approvals" value="${s.approvalsNeeded}"></label>
        <label>Most fund managers allowed at once <input type="number" min="1" max="10" name="max_managers" value="${s.maxManagers}"></label>
        <label>Friendly reminder day (1 to 28, or 0 for no reminder) <input type="number" min="0" max="28" name="reminder_day" value="${s.reminderDay}"></label>
        <label>Send emails starting from this month <input type="month" name="notify_from_month" value="${s.notifyFromMonth}"></label>
        <p class="hint">Reminders and late notices are only sent for this month and later, so turning the app on does not email people about older months.</p>
        <label>Late notice day (1 to 28): day of the next month when missed-payment and 3/6/9/12 month notices go out <input type="number" min="1" max="28" name="notice_day" value="${s.noticeDay}"></label>
        <p class="hint">Example: 5 means a member who missed November gets the notice on December 5, unless they have paid everything by then. Penalties are still counted from the end of the month.</p>
        <fieldset><legend>Life events and payouts</legend>
          ${events.map((e) => html`<div class="event-row ${e.active ? '' : 'muted'}">
            <label>Name <input name="event_name_${e.id}" value="${e.name}" required></label>
            <label>Payout ($) <input name="event_${e.id}" inputmode="decimal" value="${(e.payout_cents / 100).toFixed(2)}"></label>
            <label class="check"><input type="checkbox" name="event_active_${e.id}" value="1" ${e.active ? 'checked' : ''}> Active (members can request it)</label></div>`)}
          <label>Add another event (optional) <input name="new_event" placeholder="Event name"></label>
          <label>Its payout ($) <input name="new_event_amount" inputmode="decimal"></label>
        </fieldset>
        <button>Save settings</button>
      </form>
      <h3>Fund managers (${managers.filter((m) => m.active).length} active of ${s.maxManagers} allowed)</h3>
      <div class="panel">${managers.length ? managers.map((m) => html`<div class="event-del"><a href="/manage/members/${m.id}">${m.name}</a><span class="badge ${m.active ? 'good' : 'warn'}">${m.active ? 'Active' : 'Inactive'}</span></div>`) : html`<div class="event-del"><span class="hint">No fund manager yet.</span></div>`}</div>
      <p class="hint">To add a manager, open a member and tick Fund manager. Untick it to make them a regular member again. Deactivate or delete a manager from their member page.</p>
      <h3>Delete a life event</h3>
      <div class="panel">${events.map((e) => {
        const used = db.prepare('SELECT COUNT(*) AS n FROM payout_requests WHERE event_type_id = ?').get(e.id).n;
        return html`<div class="event-del"><span>${e.name}${e.active ? '' : ' (inactive)'}</span>${used
          ? html`<small class="hint">Used by ${used} request${used === 1 ? '' : 's'}; deactivate it instead</small>`
          : html`<form method="post" action="/manage/events/${e.id}/delete" class="inline" onsubmit="return confirm('Delete ${e.name}?')">${csrf(req)}<button class="link danger">Delete</button></form>`}</div>`;
      })}</div>`);
  });
  app.post('/manage/events/:id/delete', needLogin, needAdmin, (req, res) => {
    const e = db.prepare('SELECT * FROM event_types WHERE id = ?').get(req.params.id);
    if (!e) return res.status(404).send('Not found');
    const used = db.prepare('SELECT COUNT(*) AS n FROM payout_requests WHERE event_type_id = ?').get(e.id).n;
    if (used) { res.flash('error', `${e.name} is used by past payout requests, so it can only be deactivated.`); return res.redirect('/manage/settings'); }
    db.prepare('DELETE FROM event_types WHERE id = ?').run(e.id);
    res.flash('ok', `${e.name} was deleted.`);
    res.redirect('/manage/settings');
  });
  app.post('/manage/settings', needLogin, needAdmin, (req, res) => {
    const b = req.body;
    const due = dollarsToCents(b.due);
    if (!(due > 0)) { res.flash('error', 'Monthly contribution must be more than $0.'); return res.redirect('/manage/settings'); }
    const tiers = [3, 6, 9, 12].map((mo) => ({ months: mo, cents: dollarsToCents(b[`tier_${mo}`] || 0) })).filter((t) => t.cents > 0);
    if (tiers.some((t) => !Number.isFinite(t.cents))) { res.flash('error', 'Penalty amounts must be numbers.'); return res.redirect('/manage/settings'); }
    setSetting(db, 'fund_name', String(b.fund_name || 'Family Fund').slice(0, 80));
    setSetting(db, 'monthly_due_cents', due);
    setSetting(db, 'penalty_tiers', JSON.stringify(tiers));
    setSetting(db, 'opening_balance_cents', dollarsToCents(b.opening || 0) || 0);
    setSetting(db, 'approvals_needed', Math.max(1, Number(b.approvals) || 2));
    setSetting(db, 'max_managers', Math.min(10, Math.max(1, Math.floor(Number(b.max_managers) || 1))));
    if (validMonth(b.notify_from_month)) setSetting(db, 'notify_from_month', b.notify_from_month);
    setSetting(db, 'notice_day', Math.min(28, Math.max(1, Math.floor(Number(b.notice_day) || 1))));
    setSetting(db, 'reminder_day', Math.min(28, Math.max(0, Math.floor(Number(b.reminder_day) || 0))));
    if (b.fund_start_month === '' || validMonth(b.fund_start_month)) setSetting(db, 'fund_start_month', b.fund_start_month || '');
    for (const e of db.prepare('SELECT id, name FROM event_types').all()) {
      const c = dollarsToCents(b[`event_${e.id}`]);
      const name = String(b[`event_name_${e.id}`] || '').trim().slice(0, 60) || e.name;
      try {
        db.prepare('UPDATE event_types SET payout_cents = ?, name = ?, active = ? WHERE id = ?')
          .run(c >= 0 ? c : 0, name, b[`event_active_${e.id}`] ? 1 : 0, e.id);
      } catch { /* duplicate name: keep the old one */ }
    }
    if (String(b.new_event || '').trim()) {
      const c = dollarsToCents(b.new_event_amount || 0);
      try { db.prepare('INSERT INTO event_types (name, payout_cents) VALUES (?, ?)').run(b.new_event.trim(), c >= 0 ? c : 0); } catch { /* duplicate name */ }
    }
    res.flash('ok', 'Settings saved.');
    res.redirect('/manage/settings');
  });

  app.use((err, req, res, _next) => {
    console.error(err);
    res.status(500).send('Something went wrong. Go back and try again.');
  });

  return app;
}

function monthGrid(ledger) {
  // Last 12 months (or since start), oldest to newest.
  const from = Math.max(ledger.startMonth, ledger.currentMonth - 11);
  const cells = [];
  const byMonth = new Map(ledger.obligations.filter((o) => o.kind === 'dues').map((o) => [o.month, o]));
  for (let m = from; m <= ledger.currentMonth; m++) {
    const o = byMonth.get(m);
    let cls = 'unpaid'; let text = 'Unpaid';
    if (o && o.paidCents >= o.cents) { cls = 'paid'; text = 'Paid'; }
    else if (o && o.paidCents > 0) { cls = 'partial'; text = 'Part paid'; }
    else if (m === ledger.currentMonth) { cls = 'due'; text = 'Due'; }
    const [mon, yr] = monthLabel(m).split(' ');
    cells.push(html`<div class="m ${cls}" title="${monthLabel(m)}: ${text}"><span class="pip"></span><b>${mon}</b><small>${m % 12 === 0 || m === from ? `${text} · ${yr}` : text}</small></div>`);
  }
  return html`<h3>Last 12 months</h3><div class="panel pad"><div class="grid">${cells}</div>
    <div class="legend"><span class="m paid"><span class="pip"></span>Paid</span><span class="m partial"><span class="pip"></span>Part paid</span><span class="m unpaid"><span class="pip"></span>Unpaid</span><span class="m due"><span class="pip"></span>Due</span></div></div>`;
}

function getOrCreateSecret(db) {
  const r = db.prepare("SELECT value FROM settings WHERE key = 'session_secret'").get();
  if (r) return r.value;
  const s = crypto.randomBytes(32).toString('hex');
  setSetting(db, 'session_secret', s);
  return s;
}

module.exports = { createApp };
