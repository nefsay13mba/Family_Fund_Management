const { money } = require('./services');
const { monthLabel } = require('./ledger');

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// Tagged template: interpolations are escaped unless wrapped with raw().
class Raw { constructor(s) { this.s = s; } toString() { return this.s; } }
const raw = (s) => new Raw(s);
function html(strings, ...vals) {
  let out = '';
  strings.forEach((s, i) => {
    out += s;
    if (i < vals.length) {
      const v = vals[i];
      if (v instanceof Raw) out += v.s;
      else if (Array.isArray(v)) out += v.map((x) => (x instanceof Raw ? x.s : esc(x))).join('');
      else if (v === false || v === null || v === undefined) out += '';
      else out += esc(v);
    }
  });
  return raw(out);
}

const ICONS = {
  home: '<path d="M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6h-6v6H4a1 1 0 0 1-1-1z"/>',
  gift: '<path d="M20 12v9H4v-9M2 7h20v5H2zM12 21V7M12 7H7.5a2.5 2.5 0 1 1 0-5C11 2 12 7 12 7zM12 7h4.5a2.5 2.5 0 1 0 0-5C13 2 12 7 12 7z"/>',
  users: '<path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM23 21v-2a4 4 0 0 0-3-3.9M16 3.1a4 4 0 0 1 0 7.8"/>',
  mail: '<path d="M4 4h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z"/><path d="m22 6-10 7L2 6"/>',
  gear: '<path d="M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>',
  out: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9"/>',
};
const icon = (name) => `<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name]}</svg>`;
const LOGO = '<svg class="logo" viewBox="0 0 32 32" aria-hidden="true"><circle cx="16" cy="16" r="15" fill="rgba(255,255,255,.16)"/><path d="M16 24.5s-7.5-4.6-7.5-10.1A4.1 4.1 0 0 1 16 12a4.1 4.1 0 0 1 7.5 2.4c0 5.5-7.5 10.1-7.5 10.1z" fill="#f4c26b"/></svg>';
const initials = (name) => String(name).split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join('');

function layout({ title, user, body, flash, csrf, fundName, path = '' }) {
  const links = [];
  if (user) {
    links.push(['/', user.pays_dues ? 'My status' : 'Home', 'home']);
    links.push(['/payouts', 'Payouts', 'gift']);
    if (user.role === 'manager' || user.is_admin) links.push(['/manage', 'Members', 'users'], ['/manage/emails', 'Emails', 'mail']);
    if (user.is_admin) links.push(['/manage/settings', 'Settings', 'gear']);
  }
  const isActive = (href) => (href === '/' ? path === '/' : path === href || path.startsWith(href + '/')) || (href === '/manage' && path.startsWith('/manage/members'));
  const nav = user ? `<nav class="tabs">${links.map(([href, label, ic]) => `<a href="${href}" class="${isActive(href) && !(href === '/manage' && /^\/manage\/(emails|settings)/.test(path)) ? 'on' : ''}">${icon(ic)}<span>${esc(label)}</span></a>`).join('')}</nav>` : '';
  const role = user ? [user.role === 'manager' ? 'Fund manager' : '', user.is_admin ? 'Administrator' : ''].filter(Boolean).join(' · ') || 'Member' : '';
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#0f4c3a">
<title>${esc(title)} · ${esc(fundName)}</title>
<link rel="stylesheet" href="/style.css">
</head><body class="${user ? 'app' : 'auth'}">
<header class="top"><div class="top-inner">
  <a class="brand" href="/">${LOGO}<span>${esc(fundName)}</span></a>
  ${user ? `<div class="me"><div class="me-text"><b>${esc(user.name)}</b><small>${esc(role)}</small></div><span class="avatar">${esc(initials(user.name))}</span>
  <form method="post" action="/logout" class="inline"><input type="hidden" name="_csrf" value="${esc(csrf)}"><button class="icon-btn" title="Sign out" aria-label="Sign out">${icon('out')}</button></form></div>` : ''}
</div>${nav}</header>
<main>
${flash ? `<div class="flash ${esc(flash.type)}">${esc(flash.text)}</div>` : ''}
${body}
<p class="version">Version ${require('../package.json').version}</p>
</main>
</body></html>`;
}

const csrfField = (csrf) => html`<input type="hidden" name="_csrf" value="${csrf}">`;

function statusBadge(ledger) {
  if (ledger.overdueTotalCents > 0) {
    return html`<span class="badge bad">Behind ${ledger.streakMonths} mo</span>`;
  }
  if (!ledger.currentMonthPaid) return html`<span class="badge warn">This month due</span>`;
  return html`<span class="badge good">Up to date</span>`;
}

function ledgerSummary(ledger, settings) {
  const next = ledger.nextTier;
  let tone = 'good'; let headline = 'You are up to date'; let sub = 'Thank you for keeping your contributions current.';
  if (ledger.overdueTotalCents > 0) {
    tone = 'bad'; headline = `Behind ${ledger.streakMonths} month${ledger.streakMonths === 1 ? '' : 's'}`;
    sub = next ? `Pay everything owed by the end of ${monthLabel(ledger.currentMonth - 1 + next.months - ledger.streakMonths)} to stop the penalty rising to ${money(next.cents)}.` : 'The penalty is at its highest level.';
  } else if (!ledger.currentMonthPaid) {
    tone = 'warn'; headline = 'This month is due'; sub = `${money(settings.dueCents)} is due by the end of ${monthLabel(ledger.currentMonth)}.`;
  }
  return html`
  <section class="status ${tone}">
    <div><div class="status-head">${headline}</div><div class="status-sub">${sub}</div></div>
    <div class="status-amount"><small>Owed now</small><b>${money(ledger.totalOwedCents)}</b></div>
  </section>
  <div class="stats">
    <div class="stat"><span>Late contributions</span><b>${money(ledger.overdueDuesCents)}</b></div>
    <div class="stat"><span>Penalty owed</span><b>${money(ledger.penaltyOwedCents)}</b></div>
    <div class="stat"><span>This month</span><b>${ledger.currentMonthPaid ? 'Paid' : money(ledger.currentDueCents || settings.dueCents)}</b></div>
    <div class="stat"><span>Total paid in</span><b>${money(ledger.totalPaidCents)}</b></div>
  </div>
  ${ledger.creditCents > 0 ? html`<p class="note good">${money(ledger.creditCents)} is paid in advance and will cover coming months.</p>` : ''}
  ${ledger.unpaid.length ? html`
    <h3>What is owed</h3>
    <div class="panel"><table><tbody>
    ${ledger.unpaid.map((u) => html`<tr><td><span class="dot ${u.kind === 'penalty' ? 'bad' : u.label.includes('due this month') ? 'muted' : 'warn'}"></span>${u.label}${u.partial ? ' (part paid)' : ''}</td><td class="num">${money(u.owedCents)}</td></tr>`)}
    </tbody></table></div>
    <p class="hint">Payments clear the oldest item first.</p>` : ''}`;
}

const fmtDate = (d) => { const [y, m, day] = String(d).split('-').map(Number); return `${['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][m - 1]} ${day}, ${y}`; };

module.exports = { fmtDate, esc, html, raw, layout, csrfField, statusBadge, ledgerSummary, money };
