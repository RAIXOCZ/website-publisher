'use strict';

const data = { whitelist: [], yourIp: '', activeSites: 0 };
let config;

// The server only serves this page to the signed-in admin.
async function init() {
  config = await api('/config');
  await load();
}

async function load() {
  try {
    const whitelist = await api('/admin/whitelist');
    data.whitelist = whitelist.ips;
    data.yourIp = whitelist.yourIp;
  } catch (err) {
    if (err.status === 404) return location.reload(); // signed out meanwhile
    throw err;
  }
  renderWhitelist();
  await Promise.all([siteList.reset(), userList.reset(), reportList.reset(), emailList.reset()]);
}

const cell = (tr, i) => tr.children[i];
const query = (tab) => $(`.filter[data-for="${tab}"]`).value.trim();
// The lists ask the server for one page at a time; search and filters too.
const pageUrl = (path, tab, cursor) =>
  `${path}?${new URLSearchParams({
    q: query(tab),
    deleted: tab === 'sites' ? (siteView === 'deleted' ? 'deleted' : 'active') : $(`#show-deleted-${tab}`).checked ? 'all' : 'active',
    ...(tab === 'sites' && ['review', 'hidden'].includes(siteView) ? { only: siteView } : {}),
    ...(cursor ? { cursor } : {}),
  })}`;

function button(label, action, extra = '') {
  return `<button class="btn btn-sm${extra ? ` ${extra}` : ''}" data-action="${action}">${label}</button>`;
}

// A name that looks made up: a mark with why (the name itself in the tooltip).
function nameChip(person) {
  const name = `${person.firstName} ${person.lastName}`.trim().replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
  const fake = person.nameFlag.level === 'fake';
  return `<span class="chip${fake ? ' chip-danger' : ''}" title="${name}: ${t(`admin.nameWhy.${person.nameFlag.why}`)}">${t(fake ? 'admin.nameFake' : 'admin.nameSuspicious')}</span>`;
}

function statusChip(item) {
  if (!item.deletedAt) return '';
  const by = t(item.deletedBy === 'admin' ? 'admin.byAdmin' : 'admin.byUser');
  return `<span class="chip chip-danger" title="${t('admin.purgeAfter', { date: formatDateTime(item.purgeAfter) })}">${t('admin.deletedChip')} ${by}</span>`;
}

/* ---------- sites ---------- */

// Which sites the list shows: active, waiting for review, hidden or deleted.
let siteView = 'active';
function setSiteView(view) {
  siteView = view;
  for (const b of $('#site-view').children) b.setAttribute('aria-pressed', String(b.dataset.view === view));
  siteList.reset();
  if (currentTab === 'sites') savePath();
}

const siteList = infiniteList({
  list: $('#site-rows'),
  after: $('#site-rows').closest('.table-wrap'),
  empty: $('#sites-empty'),
  load: (cursor) => api(pageUrl('/admin/sites', 'sites', cursor)),
  render: siteRow,
  onPage: (page) => {
    data.activeSites = page.active;
    const { used, limit, admin } = page.storage;
    // The limit counts the users' sites; the admin's own are outside it.
    $('#storage-text').textContent = `${formatBytes(used)} / ${formatBytes(limit)}, ${t('admin.storageMine', { size: formatBytes(admin || 0) })}`;
    $('#storage-text').classList.toggle('warn', limit > 0 && used / limit >= 0.8);
    $('#stats').textContent = sitesLabel(page.total);
    claudeOn = page.claude;
    setCount('review', page.review);
  },
});

// Whether Claude reviews sites (ANTHROPIC_API_KEY is set on the server).
let claudeOn = false;

// The verdict in one line, with the details under "Podrobnosti".
function siteFlag(site) {
  const box = document.createElement('div');
  box.className = 'site-flag small';
  box.innerHTML = '<p class="flag-line"><span class="flag-text"></span> <button type="button" class="link-button flag-more" aria-expanded="false"></button></p><div class="flag-details" hidden></div>';
  const { ai } = site;
  $('.flag-text', box).textContent = ai
    ? `Claude: ${t(`admin.verdict.${ai.verdict}`)}${ai.categoryLabel ? `, ${ai.categoryLabel.toLowerCase()}` : ''}`
    : `${t('admin.rules')}: ${t('admin.verdict.spamRules')}`;
  if (ai?.verdict === 'spam') $('.flag-text', box).classList.add('flag-spam');
  $('.flag-more', box).textContent = t('admin.details');
  const lines = [];
  if (ai) lines.push([`Claude: ${ai.reason || ''}`, 'ai-why']);
  if (site.spam) lines.push([`${t('admin.rules')}: ${site.spamText}`, 'spam-why']);
  if (ai?.ownerReason && !site.hidden) lines.push([`${t('admin.ownerWouldGet')}: ${ai.ownerReason.cs}`, 'owner-why']);
  for (const [text, cls] of lines) {
    const p = document.createElement('p');
    p.className = cls;
    p.textContent = text;
    $('.flag-details', box).append(p);
  }
  return box;
}

$('#site-rows').addEventListener('click', (e) => {
  const more = e.target.closest('.flag-more');
  if (!more) return;
  const details = more.closest('.site-flag').querySelector('.flag-details');
  details.hidden = !details.hidden;
  more.setAttribute('aria-expanded', String(!details.hidden));
});

function siteRow(site) {
  const tr = document.createElement('tr');
  tr.dataset.id = site.id;
  if (site.deletedAt) tr.classList.add('dim');
  tr.innerHTML = '<td><div class="site-name"><a class="site-link" target="_blank" rel="noopener"><span></span></a> </div><p class="site-size muted small"><span></span>, <span></span></p></td><td></td><td class="actions"></td>';
  // The name opens the site (a deleted one has no address).
  $('.site-name span', tr).textContent = site.name;
  $('.site-name', tr).insertAdjacentHTML('beforeend', statusChip(site));
  if (site.deletedAt) $('.site-link', tr).removeAttribute('href');
  else $('.site-link', tr).href = site.url;
  if (site.owner) {
    cell(tr, 1).innerHTML = '<span class="owner-email"></span>';
    $('span', cell(tr, 1)).textContent = site.owner.email;
    $('span', cell(tr, 1)).title = `${site.owner.firstName} ${site.owner.lastName}`.trim();
    if (site.owner.nameFlag) cell(tr, 1).insertAdjacentHTML('beforeend', ` ${nameChip(site.owner)}`);
  } else {
    cell(tr, 1).innerHTML = `<span class="chip">${t('admin.passwordSite')}</span>`;
  }
  // Size, and below it when the site last changed.
  const size = $('.site-size', tr).children;
  size[0].textContent = `${filesLabel(site.files)}, ${formatBytes(site.bytes)}${site.via ? `, ${site.via === 'unknown' ? t('admin.viaUnknown') : t('admin.createdVia', { via: t(`admin.via.${site.via}`) })}` : ''}`;
  size[1].textContent = timeAgo(site.updatedAt);
  size[1].title = formatDateTime(site.updatedAt);
  // An edit button and history; the rest is under "⋯", delete last.
  // "Delete permanently" is offered only once a site is deleted.
  let actions;
  if (site.takenDown) $('.site-name', tr).insertAdjacentHTML('beforeend', `<span class="chip">${t('admin.takenDownChip')}</span>`);
  if (site.toReview) $('.site-name', tr).insertAdjacentHTML('beforeend', `<span class="chip chip-danger spam-chip">${t('admin.reviewChip')}</span>`);
  if (site.locked && !site.deletedAt) $('.site-name', tr).insertAdjacentHTML('beforeend', `<span class="chip lock-chip" title="${t('admin.lockTip')}">${t('admin.lockChip')}</span>`);
  if (site.hidden) $('.site-name', tr).insertAdjacentHTML('beforeend', `<span class="chip hidden-chip" title="${t(site.hiddenAuto ? 'admin.hiddenAutoTip' : 'admin.hiddenTip')}">${t(site.hiddenAuto ? 'admin.hiddenAutoChip' : 'admin.hiddenChip')}</span>`);
  // Sites waiting for review or hidden: one short line with the verdict, the
  // rest (Claude's words, the rules, what the owner would get) on a click.
  if ((site.toReview || site.hidden) && !site.deletedAt && (site.ai || site.spam)) $('.site-size', tr).after(siteFlag(site));
  if (site.deletedAt) {
    const more = [[t('admin.files'), 'files'], [t('admin.history'), 'audit'], '-'];
    if (site.takenDown) more.push([t('admin.liftTakedown'), 'lift'], '-');
    more.push([t('admin.purge'), 'purge', 'btn-danger']);
    actions = [button(t('preview.button'), 'preview', 'btn-accent'), moreMenu(more)];
  }
  else {
    const more = [[t('admin.files'), 'files'], [t('admin.history'), 'audit'], '-'];
    if (claudeOn) more.push([t('admin.askClaude'), 'review']);
    if (!site.toReview && !site.hidden) more.push([t('admin.hide'), 'hide']);
    more.push([t('row.rename'), 'rename']);
    if (!site.owner) more.push([t('row.newPw'), 'password']);
    // The admin's own sites can have a password (only those, for now).
    if (site.owner?.isAdmin) {
      more.push('-');
      if (site.locked) more.push([t('admin.lockCopy'), 'lock-copy'], [t('admin.lockChange'), 'lock'], [t('admin.lockRandom'), 'lock-random'], [t('admin.lockRemove'), 'unlock']);
      else more.push([t('admin.lockSet'), 'lock'], [t('admin.lockRandom'), 'lock-random']);
    }
    more.push('-', [t('row.delete'), 'delete', 'btn-danger']);
    // A site waiting for review: the two decisions come first.
    // A site the check already hid: keep it hidden, or it was not spam.
    // Claude's suggestion is the highlighted button.
    const hideFirst = site.hidden || site.ai?.suggest === 'hide';
    actions = site.toReview
      ? [
          button(t('admin.notSpam'), 'not-spam', hideFirst ? '' : 'btn-accent'),
          site.hidden ? button(t('admin.keepHidden'), 'keep-hidden', 'btn-accent') : button(t('admin.hide'), 'hide', hideFirst ? 'btn-accent' : ''),
          moreMenu(more),
        ]
      : site.hidden
        ? [button(t('admin.unhide'), 'unhide'), moreMenu([[t('row.edit'), 'edit'], ...more])]
        : [`<a class="btn btn-sm" href="/?edit=${encodeURIComponent(site.name)}">${t('row.edit')}</a>`, moreMenu(more)];
  }
  cell(tr, 2).innerHTML = `<div class="actions-wrap">${actions.join('')}</div>`;
  return tr;
}

$('#site-rows').addEventListener('click', async (e) => {
  const el = e.target.closest('button[data-action]');
  if (!el) return;
  const site = siteList.find((s) => s.id === Number(el.closest('tr').dataset.id));
  const { name } = site;
  try {
    if (el.dataset.action === 'preview') {
      // A deleted site, as a temporary preview in a new tab. The tab opens
      // right away (inside the click), so pop-up blockers let it through.
      const tab = window.open('', '_blank');
      try {
        const { preview } = await api(`/admin/sites/${site.id}/preview`, { method: 'POST' });
        if (tab) tab.location.href = preview.url;
        toast(t('admin.previewReady', { minutes: preview.minutes }));
      } catch (err) {
        tab?.close();
        throw err;
      }
      return;
    }
    if (el.dataset.action === 'files') return await showFiles(site);
    if (el.dataset.action === 'audit') {
      return showAudit(t('admin.siteHistory', { name }), site.owner ? site.owner.email : t('admin.passwordSite'), `/admin/sites/${site.id}/audit`);
    }
    if (el.dataset.action === 'rename') {
      const next = await uiPrompt(t('rename.label', { name }), name, { title: t('rename.title'), ok: t('rename.ok') });
      if (!next || slugify(next) === name) return;
      const result = await api(`/admin/sites/${site.id}/rename`, { method: 'POST', json: { name: next } });
      toast(t('admin.renamed', { name: result.name }));
    } else if (el.dataset.action === 'lock-copy') {
      return await copy(site.lockUrl);
    } else if (el.dataset.action === 'lock' || el.dataset.action === 'lock-random') {
      let json = { random: true };
      if (el.dataset.action === 'lock') {
        const password = await uiPrompt(t('admin.lockPrompt', { name }), '', { title: t('admin.lockTitle', { name }), ok: t('admin.lockOk'), placeholder: t('admin.lockPlaceholder') });
        if (password === null) return;
        json = { password };
      }
      const result = await api(`/admin/sites/${site.id}/lock`, { method: 'POST', json });
      await uiAlert(t('admin.lockDone', { name, password: result.password }), { title: t('admin.lockTitle', { name }), value: result.url });
    } else if (el.dataset.action === 'unlock') {
      if (!(await uiConfirm(t('admin.lockRemoveConfirm', { name }), { title: t('admin.lockTitle', { name }), ok: t('admin.lockRemove') }))) return;
      await api(`/admin/sites/${site.id}/lock`, { method: 'POST', json: { password: null } });
      toast(t('admin.lockRemoved', { name }));
    } else if (el.dataset.action === 'password') {
      if (!(await uiConfirm(t('admin.resetConfirm', { name }), { title: t('admin.resetTitle'), ok: t('row.newPw') }))) return;
      const result = await api(`/admin/sites/${site.id}/reset-password`, { method: 'POST' });
      await uiAlert(t('admin.resetPrompt', { name }), { title: t('admin.resetTitle'), value: result.password });
    } else if (el.dataset.action === 'delete') {
      const reason = await askReason(t('admin.deleteConfirm', { name, days: config.retentionDays }), Boolean(site.owner), { title: t('delete.title', { name }), ok: t('delete.ok') });
      if (reason === null) return;
      await api(`/admin/sites/${site.id}/delete`, { method: 'POST', json: reason });
      toast(t('admin.deleted', { name }));
    } else if (el.dataset.action === 'not-spam') {
      await api(`/admin/sites/${site.id}/not-spam`, { method: 'POST' });
      toast(t('admin.notSpamDone', { name }));
    } else if (el.dataset.action === 'hide') {
      // Claude's prepared reason is filled in; the admin can change it.
      const reason = await askReason(t('admin.hideConfirm', { name }), Boolean(site.owner), { title: t('admin.hideTitle', { name }), ok: t('admin.hide'), input: site.ai?.ownerReason });
      if (reason === null) return;
      await api(`/admin/sites/${site.id}/hide`, { method: 'POST', json: reason });
      toast(t('admin.hidden', { name }));
    } else if (el.dataset.action === 'edit') {
      location.href = `/?edit=${encodeURIComponent(name)}`;
    } else if (el.dataset.action === 'keep-hidden') {
      await api(`/admin/sites/${site.id}/hide`, { method: 'POST', json: {} });
      toast(t('admin.keptHidden', { name }));
    } else if (el.dataset.action === 'unhide') {
      await api(`/admin/sites/${site.id}/unhide`, { method: 'POST' });
      toast(t('admin.unhidden', { name }));
    } else if (el.dataset.action === 'review') {
      toast(t('admin.reviewing', { name }));
      const result = await api(`/admin/sites/${site.id}/review`, { method: 'POST' });
      toast(`Claude: ${t(`admin.verdict.${result.verdict}`)}. ${result.reason}`);
    } else if (el.dataset.action === 'lift') {
      if (!(await uiConfirm(t('admin.liftConfirm', { name }), { title: t('admin.liftTakedown'), ok: t('admin.liftTakedown') }))) return;
      await api(`/admin/sites/${site.id}/lift-takedown`, { method: 'POST' });
      toast(t('admin.lifted', { name }));
    } else if (el.dataset.action === 'purge') {
      if (!(await uiConfirm(t('admin.purgeSiteConfirm'), { title: t('admin.purgeTitle', { name }), ok: t('admin.purge'), danger: true }))) return;
      await api(`/admin/sites/${site.id}/purge`, { method: 'POST' });
      toast(t('admin.purged', { name }));
    }
    await load();
  } catch (err) {
    uiError(err);
  }
});

// Confirms a measure; when the owner has an e-mail, optional reasons in
// Czech and English are sent to them. Resolves with { reason, reasonEn }
// (both may be empty) or null (cancelled). `input` prefills them ({ cs, en }).
async function askReason(text, hasOwner, { title, ok, input = null }) {
  if (!hasOwner) return (await uiConfirm(text, { title, ok, danger: true })) ? {} : null;
  const dialog = $('#reason-dialog');
  const form = $('#reason-form');
  $('#reason-title').textContent = title;
  $('#reason-text').textContent = text;
  $('#reason-ok').textContent = ok;
  form.reasonCs.value = input?.cs || '';
  form.reasonEn.value = input?.en || '';
  dialog.returnValue = '';
  dialog.showModal();
  form.reasonCs.focus();
  return new Promise((resolve) => {
    dialog.addEventListener('close', () => {
      resolve(dialog.returnValue === 'ok' ? { reason: form.reasonCs.value.trim(), reasonEn: form.reasonEn.value.trim() } : null);
    }, { once: true });
  });
}

/* ---------- reports ---------- */

const reportList = infiniteList({
  list: $('#report-rows'),
  after: $('#report-rows').closest('.table-wrap'),
  empty: $('#reports-empty'),
  load: (cursor) => api(`/admin/reports?${new URLSearchParams({ status: $('#show-closed-reports').checked ? 'all' : 'open', ...(cursor ? { cursor } : {}) })}`),
  render: reportRow,
  onPage: (page) => {
    setCount('reports', page.open);
  },
});

function reportRow(report) {
  const tr = document.createElement('tr');
  tr.dataset.id = report.id;
  if (report.status === 'closed') tr.classList.add('dim');
  // The reported site (a link to it), what for, then the reporter's words.
  tr.innerHTML = '<td><div class="site-name"><a class="site-link" target="_blank" rel="noopener noreferrer"><span></span></a> <span class="chip"></span></div><p class="muted small report-when"></p><p class="report-text"></p></td><td></td><td class="actions"></td>';
  $('.site-name span', tr).textContent = report.site?.name || report.siteName || report.url || t('admin.noSite');
  // Only web addresses become links; anything else stays text.
  if (/^https?:\/\//i.test(report.url) && !report.site?.deletedAt) $('.site-link', tr).href = report.url;
  $('.site-link', tr).title = report.url || '';
  $('.site-name .chip', tr).textContent = t(`report.cat.${report.category}`);
  if (report.category === 'csam' || report.category === 'phishing' || report.category === 'malware') $('.site-name .chip', tr).classList.add('chip-danger');
  if (report.site?.deletedAt) $('.site-name', tr).insertAdjacentHTML('beforeend', `<span class="chip chip-danger">${t('admin.deletedChip')}</span>`);
  if (report.status === 'closed') $('.site-name', tr).insertAdjacentHTML('beforeend', `<span class="chip">${t('admin.reportClosed')}</span>`);
  $('.report-when', tr).textContent = `#${report.id}, ${formatDateTime(report.createdAt)}`;
  $('.report-text', tr).textContent = report.explanation + (report.resolution ? `\n\n→ ${report.resolution}` : '');
  if (report.reporterEmail) {
    cell(tr, 1).innerHTML = '<div class="owner"><b></b><span class="muted small"></span><code class="muted small"></code></div>';
    $('b', cell(tr, 1)).textContent = report.reporterName || '';
    $('span', cell(tr, 1)).textContent = report.reporterEmail;
  } else {
    cell(tr, 1).innerHTML = `<div class="owner"><span class="muted">${t('admin.anonymous')}</span><code class="muted small"></code></div>`;
  }
  $('code', cell(tr, 1)).textContent = report.ip || '';
  // One button to handle the report; the rest, the deleting ones last, under "⋯".
  const actions = [];
  if (report.site?.takenDown) $('.site-name', tr).insertAdjacentHTML('beforeend', `<span class="chip">${t('admin.takenDownChip')}</span>`);
  if (report.status === 'open') actions.push(button(t('admin.reportClose'), 'close', 'btn-accent'));
  const more = [];
  if (report.site) more.push([t('admin.files'), 'files']);
  if (report.status === 'closed') more.push([t('admin.reportReopen'), 'reopen']);
  if (report.site && !report.site.deletedAt) more.push('-', [t('admin.takedown'), 'take-down', 'btn-danger'], [t('admin.deleteOnly'), 'delete-site', 'btn-danger']);
  if (more.length) actions.push(moreMenu(more));
  cell(tr, 2).innerHTML = `<div class="actions-wrap">${actions.join('')}</div>`;
  return tr;
}

$('#report-rows').addEventListener('click', async (e) => {
  const el = e.target.closest('button[data-action]');
  if (!el) return;
  const report = reportList.find((r) => r.id === Number(el.closest('tr').dataset.id));
  try {
    if (el.dataset.action === 'files') return await showFiles(report.site);
    if (el.dataset.action === 'close') {
      const text = `${t('admin.reportCloseText')}${report.reporterEmail ? `\n\n${t('admin.reportCloseMail', { email: report.reporterEmail })}` : ''}`;
      const resolution = await uiDialog({ title: t('admin.reportCloseTitle'), ok: t('admin.reportClose'), multiline: true, optional: !report.reporterEmail, input: '', text });
      if (resolution === null) return;
      await api(`/admin/reports/${report.id}/close`, { method: 'POST', json: { resolution } });
      toast(t('admin.reportClosedToast'));
    } else if (el.dataset.action === 'take-down') {
      const reasons = await askTakedown(report.site.name);
      if (!reasons) return;
      await api(`/admin/reports/${report.id}/take-down`, { method: 'POST', json: reasons });
      toast(t('admin.takenDown', { name: report.site.name }));
    } else if (el.dataset.action === 'reopen') {
      await api(`/admin/reports/${report.id}/reopen`, { method: 'POST' });
    } else if (el.dataset.action === 'delete-site') {
      const { name, id } = report.site;
      const reason = await askReason(t('admin.deleteConfirm', { name, days: config.retentionDays }), Boolean(report.site.ownerId), { title: t('delete.title', { name }), ok: t('delete.ok') });
      if (reason === null) return;
      await api(`/admin/sites/${id}/delete`, { method: 'POST', json: reason });
      toast(t('admin.deleted', { name }));
    }
    await load();
  } catch (err) {
    uiError(err);
  }
});

// The reasons (Czech, optional English) for removing a site, or null.
function askTakedown(name) {
  const dialog = $('#takedown-dialog');
  const form = $('#takedown-form');
  form.reset();
  $('#takedown-title').textContent = t('admin.takedownTitle', { name });
  dialog.returnValue = '';
  dialog.showModal();
  form.reasonCs.focus();
  return new Promise((resolve) => {
    dialog.addEventListener('close', () => {
      const reasonCs = form.reasonCs.value.trim();
      resolve(dialog.returnValue === 'ok' && reasonCs ? { reasonCs, reasonEn: form.reasonEn.value.trim() } : null);
    }, { once: true });
  });
}

/* ---------- e-mails ---------- */

let emailView = 'all';
const emailList = infiniteList({
  list: $('#email-rows'),
  after: $('#email-rows').closest('.table-wrap'),
  empty: $('#emails-empty'),
  load: (cursor) => api(`/admin/emails?${new URLSearchParams({ q: query('emails'), status: emailView, ...(cursor ? { cursor } : {}) })}`),
  render: emailRow,
  onPage: (page) => {
    $('#count-emails').textContent = page.queued;
    $('#count-emails').hidden = !page.queued;
    $('#count-email-queued').textContent = page.queued;
    $('#count-email-queued').hidden = !page.queued;
    $('#emails-total').textContent = t('emails.total', { n: page.total.toLocaleString(LANG) });
    $('#emails-paused').hidden = !page.pausedUntil;
    if (page.pausedUntil) $('#emails-paused').textContent = t('emails.paused', { time: formatDateTime(page.pausedUntil) });
  },
});

function emailRow(email) {
  const tr = document.createElement('tr');
  tr.dataset.id = email.id;
  tr.innerHTML = '<td><div class="site-name"><b></b> <span class="chip"></span></div><p class="muted small email-subject"></p></td><td class="num"><span></span><p class="muted small email-note"></p></td><td class="actions"></td>';
  $('b', tr).textContent = email.to;
  $('.chip', tr).textContent = t(`emails.kind.${email.kind}`);
  if (email.status !== 'sent') {
    $('.site-name', tr).insertAdjacentHTML('beforeend', `<span class="chip${email.status === 'queued' ? '' : ' chip-danger'}"></span>`);
    $('.site-name .chip:last-child', tr).textContent = t(`emails.status.${email.status}`);
  }
  $('.email-subject', tr).textContent = email.subject;
  $('td:nth-child(2) span', tr).textContent = formatDateTime(email.sentAt || email.createdAt);
  const note = email.status === 'queued' && email.nextAt ? t('emails.nextTry', { time: formatDateTime(email.nextAt) })
    : email.status !== 'sent' && email.error ? email.error
      : !email.viewable ? t('emails.noText') : '';
  $('.email-note', tr).textContent = note;
  const actions = [];
  if (email.viewable) actions.push(button(t('emails.view'), 'view'));
  if (['queued', 'failed'].includes(email.status) && email.viewable && email.kind !== 'announcement') actions.push(button(t('emails.retry'), 'retry', 'btn-accent'));
  cell(tr, 2).innerHTML = `<div class="actions-wrap">${actions.join('')}</div>`;
  return tr;
}

$('#email-rows').addEventListener('click', async (e) => {
  const el = e.target.closest('button[data-action]');
  if (!el) return;
  const id = Number(el.closest('tr').dataset.id);
  if (el.dataset.action === 'view') return window.open(`/api/admin/emails/${id}/view`, '_blank');
  try {
    const { status } = await api(`/admin/emails/${id}/retry`, { method: 'POST' });
    toast(t(`emails.retried.${status}`));
    await emailList.reset();
  } catch (err) {
    uiError(err);
  }
});
for (const b of $('#email-view').children) {
  b.addEventListener('click', () => {
    emailView = b.dataset.view;
    for (const x of $('#email-view').children) x.setAttribute('aria-pressed', String(x === b));
    emailList.reset();
  });
}

/* ---------- users ---------- */

const userList = infiniteList({
  list: $('#user-rows'),
  after: $('#user-rows').closest('.table-wrap'),
  empty: $('#users-empty'),
  load: (cursor) => api(pageUrl('/admin/users', 'users', cursor)),
  render: userRow,
  onPage: (page) => {
  },
});

function userRow(user) {
  const tr = document.createElement('tr');
  tr.dataset.id = user.id;
  if (user.deletedAt) tr.classList.add('dim');
  tr.innerHTML = '<td><div class="owner"><div class="owner-name"><b></b></div><span class="muted small"></span></div></td><td class="num"><span></span><br><code class="muted small"></code></td><td class="num hide-sm"></td><td class="actions"></td>';
  $('b', tr).textContent = `${user.firstName} ${user.lastName}`.trim() || '';
  $('.owner-name', tr).insertAdjacentHTML('beforeend', statusChip(user));
  if (user.nameFlag) $('.owner-name', tr).insertAdjacentHTML('beforeend', nameChip(user));
  $('.owner .muted', tr).textContent = user.email;
  $('td:nth-child(2) span', tr).textContent = formatDateTime(user.createdAt);
  $('td:nth-child(2) code', tr).textContent = user.createdIp || '';
  cell(tr, 2).textContent = user.deletedSites ? `${user.sites} (+${user.deletedSites} ${t('admin.deletedShort')})` : String(user.sites);
  const actions = [button(t('admin.sites'), 'sites')];
  const more = [[t('admin.history'), 'audit']];
  if (user.isAdmin) {
    $('.owner-name', tr).insertAdjacentHTML('beforeend', `<span class="chip">${t('admin.adminChip')}</span>`);
  } else {
    if (user.blockedAt) $('.owner-name', tr).insertAdjacentHTML('beforeend', `<span class="chip chip-danger">${t('admin.blockedChip')}</span>`);
    if (user.deletedAt) more.push('-', [t('admin.purge'), 'purge', 'btn-danger']);
    else more.push(user.blockedAt ? [t('admin.unblock'), 'unblock'] : [t('admin.block'), 'block'], '-', [t('row.delete'), 'delete', 'btn-danger']);
  }
  actions.push(moreMenu(more));
  cell(tr, 3).innerHTML = `<div class="actions-wrap">${actions.join('')}</div>`;
  return tr;
}

$('#user-rows').addEventListener('click', async (e) => {
  const el = e.target.closest('button[data-action]');
  if (!el) return;
  const user = userList.find((u) => u.id === Number(el.closest('tr').dataset.id));
  const label = user.email;
  try {
    if (el.dataset.action === 'audit') {
      return showAudit(t('admin.userHistory', { name: `${user.firstName} ${user.lastName}`.trim() || label }), label, `/admin/users/${user.id}/audit`);
    }
    if (el.dataset.action === 'sites') {
      $('.filter[data-for="sites"]').value = user.email;
      setSiteView(user.deletedAt ? 'deleted' : 'active');
      return showTab('sites');
    }
    if (el.dataset.action === 'block' || el.dataset.action === 'unblock') {
      const blocked = el.dataset.action === 'block';
      const reason = blocked ? await askReason(t('admin.blockConfirm', { email: label }), true, { title: t('admin.blockTitle'), ok: t('admin.block') }) : {};
      if (reason === null) return;
      await api(`/admin/users/${user.id}/block`, { method: 'POST', json: { blocked, ...reason } });
      toast(t(blocked ? 'admin.blocked' : 'admin.unblocked', { email: label }));
    } else if (el.dataset.action === 'delete') {
      const reason = await askReason(t('admin.deleteUserConfirm', { email: label, days: config.retentionDays }), true, { title: t('admin.deleteUserTitle', { email: label }), ok: t('delete.ok') });
      if (reason === null) return;
      await api(`/admin/users/${user.id}/delete`, { method: 'POST', json: reason });
      toast(t('admin.userDeleted', { email: label }));
    } else if (el.dataset.action === 'purge') {
      if (!(await uiConfirm(t('admin.purgeUserConfirm'), { title: t('admin.purgeTitle', { name: label }), ok: t('admin.purge'), danger: true }))) return;
      await api(`/admin/users/${user.id}/purge`, { method: 'POST' });
      toast(t('admin.purged', { name: label }));
    }
    await load();
  } catch (err) {
    uiError(err);
  }
});

/* ---------- audit dialog ---------- */

// The history of a site or user, loaded a page at a time as it is scrolled.
let auditSource = '';
const auditDialogList = infiniteList({
  list: $('#audit-rows'),
  after: $('#audit-rows').closest('.table-wrap') || $('#audit-rows').closest('table'),
  load: async (cursor) => {
    const page = await api(`${auditSource}${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`);
    return { items: page.events, next: page.next };
  },
  render: (event) => {
    const tr = document.createElement('tr');
    tr.innerHTML = '<td class="num"></td><td></td><td></td><td class="num"><code></code></td><td class="detail"></td>';
    cell(tr, 0).textContent = formatDateTime(event.at);
    cell(tr, 1).textContent = actionLabel(event.action);
    cell(tr, 2).textContent = event.site || '';
    $('code', tr).textContent = event.ip || '';
    const detail = event.detail || {};
    cell(tr, 4).textContent = Object.entries(detail)
      .filter(([, v]) => v != null && v !== '')
      .map(([k, v]) => (k === 'via' ? `${t('admin.viaLabel')}: ${t(`admin.via.${v}`)}` : `${k}: ${k === 'bytes' ? formatBytes(v) : v}`))
      .join(', ');
    return tr;
  },
  onPage: (page, items) => {
    if (items.length) return;
    const tr = document.createElement('tr');
    tr.innerHTML = `<td colspan="5" class="muted">${t('admin.noHistory')}</td>`;
    $('#audit-rows').append(tr);
  },
});

function showAudit(title, subtitle, source) {
  $('#audit-title').textContent = title;
  $('#audit-sub').textContent = subtitle;
  auditSource = source;
  $('#audit-dialog').showModal();
  return auditDialogList.reset();
}
$('#audit-close').addEventListener('click', () => $('#audit-dialog').close());
$('#audit-dialog').addEventListener('click', (e) => {
  if (e.target === e.currentTarget) e.currentTarget.close();
});

/* ---------- files dialog ---------- */

// Browses the files of a site: a list on the left, the picked file on the right
// (text as text, images as images, anything else to download).
const IMAGE_EXT = /\.(png|jpe?g|gif|webp|avif|ico|bmp)$/i;
const PREVIEW_MAX = 1024 * 1024;
const files = { site: null, list: [], picked: '' };
const fileUrl = (path, download = false) =>
  `/api/admin/sites/${files.site.id}/file?${new URLSearchParams({ path, ...(download ? { download: '1' } : {}) })}`;

async function showFiles(site) {
  files.site = site;
  files.list = [];
  files.picked = '';
  $('#files-title').textContent = t('admin.filesTitle', { name: site.name });
  $('#files-sub').textContent = `${filesLabel(site.files)}, ${formatBytes(site.bytes)}`;
  $('#files-filter').value = '';
  $('#files-list').replaceChildren();
  $('.files-view-head').hidden = true;
  $('#files-content').innerHTML = `<p class="muted">${t('admin.filesPick')}</p>`;
  $('#files-dialog').showModal();
  const data = await api(`/admin/sites/${site.id}/files`);
  files.list = data.files;
  renderFileList();
  const index = files.list.find((f) => f.path === 'index.html');
  if (index) openFile(index);
}

function renderFileList() {
  const q = $('#files-filter').value.trim().toLowerCase();
  const shown = files.list.filter((f) => !q || f.path.toLowerCase().includes(q));
  $('#files-list').replaceChildren(
    ...shown.map((f) => {
      const li = document.createElement('li');
      li.innerHTML = '<button type="button"><span class="files-name"><span class="muted"></span><b></b></span><span class="muted small"></span></button>';
      const slash = f.path.lastIndexOf('/');
      $('.files-name .muted', li).textContent = slash >= 0 ? f.path.slice(0, slash + 1) : '';
      $('.files-name b', li).textContent = f.path.slice(slash + 1);
      $('button > .small', li).textContent = formatBytes(f.size);
      $('button', li).dataset.path = f.path;
      $('button', li).setAttribute('aria-current', String(f.path === files.picked));
      return li;
    }),
  );
  if (!files.list.length) $('#files-list').innerHTML = `<li class="muted small">${t('admin.filesEmpty')}</li>`;
}

async function openFile(file) {
  files.picked = file.path;
  for (const b of document.querySelectorAll('#files-list button')) b.setAttribute('aria-current', String(b.dataset.path === file.path));
  $('.files-view-head').hidden = false;
  $('#files-path').textContent = file.path;
  $('#files-size').textContent = formatBytes(file.size);
  $('#files-download').href = fileUrl(file.path, true);
  const box = $('#files-content');
  if (IMAGE_EXT.test(file.path)) {
    const img = document.createElement('img');
    img.alt = file.path;
    img.src = fileUrl(file.path);
    return box.replaceChildren(img);
  }
  const note = (text) => box.replaceChildren(Object.assign(document.createElement('p'), { className: 'muted', textContent: text }));
  if (file.size > PREVIEW_MAX) return note(t('admin.filesTooBig', { size: formatBytes(file.size) }));
  box.replaceChildren();
  const res = await fetch(fileUrl(file.path));
  if (files.picked !== file.path) return; // another file was picked meanwhile
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (!res.ok) return note(t('err.load', { message: res.status }));
  if (bytes.includes(0)) return note(t('admin.filesBinary'));
  const pre = document.createElement('pre');
  pre.textContent = new TextDecoder().decode(bytes);
  box.replaceChildren(pre);
}

$('#files-list').addEventListener('click', (e) => {
  const el = e.target.closest('button[data-path]');
  const file = el && files.list.find((f) => f.path === el.dataset.path);
  if (file) openFile(file).catch(uiError);
});
$('#files-filter').addEventListener('input', renderFileList);
$('#files-close').addEventListener('click', () => $('#files-dialog').close());
$('#files-dialog').addEventListener('click', (e) => {
  if (e.target === e.currentTarget) e.currentTarget.close();
});

/* ---------- IP whitelist ---------- */

function renderWhitelist() {
  // The address this browser comes from, with a one-click way to allow it.
  const listed = data.whitelist.some((entry) => entry.ip === data.yourIp);
  $('#your-ip').textContent = t(listed ? 'admin.myIpListed' : 'admin.yourIp', { ip: data.yourIp });
  $('#add-my-ip').textContent = t('admin.myIp', { ip: data.yourIp });
  $('#add-my-ip').hidden = listed || !data.yourIp;
  $('#whitelist-rows').replaceChildren(
    ...data.whitelist.map((entry) => {
      const tr = document.createElement('tr');
      tr.innerHTML = `<td><code></code></td><td></td><td class="num"></td><td class="actions">${button(t('admin.ipRemove'), 'remove', 'btn-danger')}</td>`;
      $('code', tr).textContent = entry.ip;
      cell(tr, 1).textContent = entry.note;
      cell(tr, 2).textContent = formatDateTime(entry.createdAt);
      tr.dataset.ip = entry.ip;
      return tr;
    }),
  );
  $('#whitelist-empty').hidden = data.whitelist.length > 0;
}

$('#whitelist-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.target;
  try {
    await api('/admin/whitelist', { method: 'POST', json: { ip: form.ip.value.trim(), note: form.note.value.trim() } });
    form.reset();
    await load();
  } catch (err) {
    uiError(err);
  }
});

$('#add-my-ip').addEventListener('click', async () => {
  const note = $('#whitelist-form').note.value.trim() || t('admin.myIpNote');
  try {
    await api('/admin/whitelist', { method: 'POST', json: { ip: data.yourIp, note } });
    $('#whitelist-form').reset();
    await load();
  } catch (err) {
    uiError(err);
  }
});

$('#whitelist-rows').addEventListener('click', async (e) => {
  const el = e.target.closest('button[data-action=remove]');
  if (!el) return;
  await api('/admin/whitelist/remove', { method: 'POST', json: { ip: el.closest('tr').dataset.ip } });
  await load();
});

/* ---------- export ---------- */

// A plain download: the browser streams the file to disk, so a .zip of every site works too.
for (const item of document.querySelectorAll('[data-export]')) {
  item.addEventListener('click', () => {
    closeRowMenus();
    const link = document.createElement('a');
    link.href = `/api/admin/export/${item.dataset.export}`;
    link.download = '';
    document.body.append(link);
    link.click();
    link.remove();
    toast(t('export.started'));
  });
}

/* ---------- spam statistics ---------- */

const spamState = { days: 30, data: null };
const percent = (part, whole) => (whole ? `${Math.round((part / whole) * 100)} %` : '0 %');

// Rows of "label … number"; `onClick` makes the label a button.
function statRows(list, rows, { onClick = null } = {}) {
  list.replaceChildren(
    ...(rows.length ? rows : [{ label: t('spam.none') }]).map((row) => {
      const li = document.createElement('li');
      li.innerHTML = '<span class="stat-name"><b></b><span class="muted small"></span></span><span class="num"></span>';
      const name = $('b', li);
      if (onClick && row.count != null) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'link-btn';
        button.textContent = row.label;
        button.addEventListener('click', () => onClick(row));
        name.replaceWith(button);
      } else name.textContent = row.label;
      if (!row.count && row.count !== 0) li.classList.add('muted');
      $('.muted.small', li).textContent = row.note || '';
      $('.num', li).textContent = row.count == null ? '' : row.count.toLocaleString(LANG);
      return li;
    }),
  );
}

// How many sites Claude has checked, and a button to check the rest. While
// it works through them, the numbers refresh every few seconds.
let claudePoll = null;
function showClaudeStatus(c) {
  const box = $('#claude-status');
  box.hidden = !c?.enabled;
  if (!c?.enabled) return;
  const n = (x) => x.toLocaleString(LANG);
  $('#claude-text').textContent = c.due
    ? t('spam.claudeRunning', { queued: n(c.due), checked: n(c.checked) })
    : t(c.unchecked ? 'spam.claudeChecked' : 'spam.claudeAll', { checked: n(c.checked), unchecked: n(c.unchecked) });
  // Sites waiting for later, and why.
  const waiting = c.waiting || [];
  $('#claude-waiting').hidden = !waiting.length;
  $('#claude-waiting').replaceChildren(...waiting.map((w) => {
    const li = document.createElement('li');
    const at = formatDateTime(w.due);
    li.textContent = w.error
      ? t('spam.claudeWaitError', { name: w.name, at, error: w.error, tries: w.tries })
      : t('spam.claudeWaitChanged', { name: w.name, at });
    return li;
  }));
  $('#review-now').hidden = !waiting.length;
  $('#review-all').hidden = !c.unchecked || Boolean(c.due);
  $('#review-all').textContent = t('spam.claudeCheckAll', { n: n(c.unchecked) });
  clearTimeout(claudePoll);
  // While Claude works, the numbers and the list refresh every few seconds;
  // while sites only wait for later, now and then.
  if (c.queued) {
    claudePoll = setTimeout(() => {
      if (currentTab === 'review') loadClaude().then(() => reviewSub === 'sites' && siteList.reset()).catch(() => {});
    }, c.due ? 5000 : 30_000);
  }
}

$('#review-now').addEventListener('click', async () => {
  try {
    await api('/admin/review-now', { method: 'POST' });
    toast(t('spam.claudeNowStarted'));
    await loadClaude();
  } catch (err) {
    uiError(err);
  }
});

let claudeState = null;
async function loadClaude() {
  claudeState = await api('/admin/claude');
  showClaudeStatus(claudeState);
}

$('#review-all').addEventListener('click', async () => {
  const n = (claudeState?.unchecked || 0).toLocaleString(LANG);
  if (!(await uiConfirm(t('spam.claudeConfirm', { n }), { title: t('spam.claudeCheckAll', { n }), ok: t('spam.claudeStart') }))) return;
  try {
    const { queued } = await api('/admin/review-all', { method: 'POST' });
    toast(t('spam.claudeStarted', { n: queued.toLocaleString(LANG) }));
    await loadClaude();
  } catch (err) {
    uiError(err);
  }
});

async function loadSpam() {
  const root = $('#spam-stats');
  root.classList.add('loading');
  try {
    spamState.data = await api(`/admin/spam?days=${spamState.days}`);
  } finally {
    root.classList.remove('loading');
  }
  const d = spamState.data;
  setCount('review', d.now);
  $('[data-stat=now]', root).textContent = d.now.toLocaleString(LANG);
  $('[data-stat=sites]', root).textContent = d.totals.sites.toLocaleString(LANG);
  $('[data-stat=spam]', root).textContent = `${d.totals.spam.toLocaleString(LANG)} (${percent(d.totals.spam, d.totals.sites)})`;
  drawSpamChart();

  statRows($('#spam-channels'), d.channels.map((c) => ({
    label: t(`spam.via.${c.via}`) === `spam.via.${c.via}` ? c.via : t(`spam.via.${c.via}`),
    note: t('spam.ofSites', { spam: c.spam, sites: c.sites, share: percent(c.spam, c.sites) }),
    count: c.spam,
  })));
  // An account opens its flagged sites in the Sites tab.
  statRows($('#spam-accounts'), d.accounts.map((a) => ({
    label: a.email,
    note: [
      t('spam.ofSites', { spam: a.spam, sites: a.sites, share: percent(a.spam, a.sites) }),
      t('spam.since', { date: formatDateTime(a.createdAt) }),
      a.createdIp,
      a.blocked ? t('spam.blocked') : '',
      a.deleted ? t('spam.accountDeleted') : '',
    ].filter(Boolean).join(', '),
    count: a.spam,
    email: a.email,
  })), {
    onClick: (row) => {
      $('.filter[data-for="sites"]').value = row.email;
      showTab('review', 'sites');
    },
  });
  if (d.accountCount > d.accounts.length) $('#spam-accounts').insertAdjacentHTML('beforeend', `<li class="muted small">${t('spam.moreAccounts', { n: d.accountCount })}</li>`);
  statRows($('#spam-targets'), d.targets.map((r) => ({ label: r.value, count: r.count })));
}

function drawSpamChart() {
  if (!spamState.data || $('#spam-stats').closest('[hidden]')) return;
  drawChart($('#spam-stats .chart'), spamState.data.buckets, 'day', {
    part: 'spam',
    tip: (b) => t('spam.tip', { sites: b.views, spam: b.spam }),
    empty: 'spam.noSites',
    aria: 'spam.aria',
  });
}

for (const days of [7, 30, 90]) {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = t('spam.days', { n: days });
  button.setAttribute('aria-pressed', String(days === spamState.days));
  button.addEventListener('click', () => {
    spamState.days = days;
    for (const b of $('#spam-days').children) b.setAttribute('aria-pressed', String(b === button));
    loadSpam().catch(uiError);
  });
  $('#spam-days').append(button);
}
$('#spam-days').setAttribute('aria-label', t('stats.range'));
new ResizeObserver(drawSpamChart).observe($('#spam-stats .chart'));

/* ---------- tabs and filters ---------- */

// Built when the tab is first opened, over the active sites.
let visits = null;
/* ---------- announcements ---------- */

const announceForm = $('#announce-form');
const announceState = { kind: 'terms', items: [], recipients: 0, versions: [], timer: null };
const field = (name) => announceForm.elements[name];
const formatDay = (day) => new Date(`${day}T12:00:00Z`).toLocaleDateString(LANG, { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
const isoDay = (days) => new Date(Date.now() + days * 86400_000).toISOString().slice(0, 10);
const TERMS_DEFAULTS = { subjectCs: 'Změna podmínek použití freepages.dev', subjectEn: 'Changes to the freepages.dev terms of use' };

function setAnnounceKind(kind) {
  announceState.kind = kind;
  for (const b of $('#announce-kind').children) b.setAttribute('aria-pressed', String(b.dataset.kind === kind));
  for (const el of announceForm.querySelectorAll('.terms-only')) el.hidden = kind !== 'terms';
  $('#announce-text-cs-label').textContent = t(kind === 'terms' ? 'announce.changesCs' : 'announce.textCs');
  $('#announce-text-en-label').textContent = t(kind === 'terms' ? 'announce.changesEn' : 'announce.textEn');
  // The usual subject of a terms change; a notice starts empty.
  for (const [name, value] of Object.entries(TERMS_DEFAULTS)) {
    if (kind === 'terms' && !field(name).value) field(name).value = value;
    if (kind === 'notice' && field(name).value === value) field(name).value = '';
  }
  // The texts belong to the kind: a terms change starts from its version's changes.
  if (announceState.kind !== announceForm.dataset.kind) {
    field('textCs').value = '';
    field('textEn').value = '';
    announceForm.dataset.kind = kind;
    if (kind === 'terms') fillVersion();
  }
  // A terms change always links to the version's own page.
  field('link').closest('label').hidden = kind === 'terms';
  checkAnnounce();
}

const announceInput = () => ({
  kind: announceState.kind,
  ...Object.fromEntries(['effectiveOn', 'subjectCs', 'subjectEn', 'textCs', 'textEn', 'link'].map((n) => [n, field(n).value.trim()])),
});

// Warns when the same announcement went out before, and about the 30 days.
function checkAnnounce() {
  const a = announceInput();
  const days = a.effectiveOn ? Math.round((Date.parse(a.effectiveOn) - Date.parse(isoDay(0))) / 86400_000) : null;
  $('#announce-date-hint').textContent = !announceState.versions.length
    ? t('announce.noVersion')
    : days != null && days < 30 ? t('announce.dateShort', { days }) : t('announce.dateHint', { url: `${location.origin}/podminky/${a.effectiveOn}` });
  $('#announce-date-hint').classList.toggle('warn-text', !announceState.versions.length || (days != null && days < 30));
  const same = announceState.items.filter((b) =>
    b.kind === a.kind && (a.kind === 'terms' ? b.effectiveOn === a.effectiveOn : b.subjectCs.trim().toLowerCase() === a.subjectCs.toLowerCase()));
  const last = same[0];
  $('#announce-earlier').hidden = !last;
  if (last) $('#announce-earlier').textContent = t('announce.sentBefore', { date: formatDateTime(last.createdAt), n: last.sent, times: same.length });
  $('#announce-send').textContent = t('announce.send', { n: announceState.recipients });
}

function announceStatus(a) {
  if (a.status === 'done') return t(a.failed ? 'announce.doneFailed' : 'announce.done', { sent: a.sent, total: a.total, failed: a.failed });
  if (a.status === 'paused') {
    const why = a.lastError === 'daily_quota_exceeded' ? t('announce.dailyQuota') : a.lastError === 'monthly_quota_exceeded' ? t('announce.monthlyQuota') : a.lastError;
    return t('announce.paused', { sent: a.sent, total: a.total, why, at: formatDateTime(a.nextTryAt) });
  }
  return t('announce.sending', { sent: a.sent, total: a.total });
}

async function loadAnnouncements() {
  const data = await api('/admin/announcements');
  announceState.items = data.items;
  announceState.recipients = data.recipients;
  // Versions of the terms that do not apply yet: picking one fills in its changes.
  const picked = field('effectiveOn').value;
  announceState.versions = data.termsVersions;
  field('effectiveOn').replaceChildren(...data.termsVersions.map((v) => new Option(t('announce.versionFrom', { date: formatDay(v.effective) }), v.effective)));
  if (data.termsVersions.some((v) => v.effective === picked)) field('effectiveOn').value = picked;
  else fillVersion();
  $('#announce-rows').replaceChildren(...data.items.map((a) => {
    const tr = document.createElement('tr');
    tr.innerHTML = '<td></td><td><b></b><p class="small muted"></p></td><td></td>';
    tr.children[0].textContent = formatDateTime(a.createdAt);
    $('b', tr).textContent = a.subjectCs;
    $('p', tr).textContent = a.kind === 'terms' ? t('announce.termsFrom', { date: formatDay(a.effectiveOn) }) : t('announce.kindNotice');
    tr.children[2].textContent = announceStatus(a);
    return tr;
  }));
  $('#announce-empty').hidden = data.items.length > 0;
  checkAnnounce();
  // While something is being sent, keep the progress fresh.
  clearTimeout(announceState.timer);
  if (data.items.some((a) => a.status !== 'done') && !$('[data-panel=announce]').hidden) {
    announceState.timer = setTimeout(() => loadAnnouncements().catch(() => {}), 3000);
  }
}

function fillVersion() {
  const v = announceState.versions.find((x) => x.effective === field('effectiveOn').value);
  if (!v) return;
  field('textCs').value = v.changes.cs.map((c) => `- ${c}`).join('\n');
  field('textEn').value = v.changes.en.map((c) => `- ${c}`).join('\n');
  checkAnnounce();
}
field('effectiveOn').addEventListener('change', fillVersion);
for (const b of $('#announce-kind').children) b.addEventListener('click', () => setAnnounceKind(b.dataset.kind));
announceForm.addEventListener('input', debounce(checkAnnounce, 150));
$('#announce-preview').addEventListener('click', async () => {
  const tab = window.open('', '_blank');
  try {
    const { url } = await api('/admin/announcements/preview', { method: 'POST', json: announceInput() });
    if (tab) tab.location.href = url;
  } catch (err) {
    tab?.close();
    uiError(err);
  }
});
announceForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = announceInput();
  try {
    if (!(await uiConfirm(t('announce.confirm', { n: announceState.recipients }), { title: input.subjectCs, ok: t('announce.sendOk') }))) return;
    try {
      await api('/admin/announcements', { method: 'POST', json: input });
    } catch (err) {
      if (err.data?.code !== 'announceSentBefore') throw err;
      // Sent before: only to accounts that did not get it, or not at all.
      const last = err.data.earlier.at(-1);
      const text = t('announce.againText', { date: formatDateTime(last.createdAt), n: last.sent });
      if (!err.data.newRecipients) return await uiAlert(`${text}

${t('announce.nobodyNew')}`, { title: t('announce.againTitle') });
      if (!(await uiConfirm(`${text}

${t('announce.onlyNewText', { n: err.data.newRecipients })}`, { title: t('announce.againTitle'), ok: t('announce.onlyNew', { n: err.data.newRecipients }) }))) return;
      await api('/admin/announcements', { method: 'POST', json: { ...input, onlyNew: true } });
    }
    toast(t('announce.started'));
    await loadAnnouncements();
  } catch (err) {
    uiError(err);
  }
});
setAnnounceKind('terms');

// The badges: sites to review and open reports, and both on the Kontrola tab.
const counts = { review: 0, reports: 0 };
function setCount(name, n) {
  counts[name] = n;
  $(`#count-${name}`).textContent = n;
  $(`#count-${name}`).hidden = !n;
  $(`#count-${name}`).classList.toggle('count-alert', n > 0);
  const all = counts.review + counts.reports;
  $('#count-moderation').textContent = all;
  $('#count-moderation').hidden = !all;
}

// Tabs across the top. "Kontrola" has its own parts: sites to review (the
// same list as Weby, filtered), reports, and the spam statistics.
let currentTab = 'sites';
let reviewSub = 'sites';
function showTab(tab, sub = tab === 'review' ? reviewSub : null) {
  const was = siteView;
  currentTab = tab;
  if (tab === 'review') reviewSub = sub;
  if (tab === 'announce') loadAnnouncements().catch(uiError);
  if (tab === 'emails') emailList.reset();
  if (tab === 'visits') {
    if (visits) visits.reload();
    else visits = statsPanel($('#visits'), { endpoint: '/admin/stats', sites: '/admin/sites', siteCount: data.activeSites });
  }
  if (tab === 'review') {
    loadClaude().catch(() => {});
    if (sub === 'stats') loadSpam().catch(uiError);
    for (const b of $('#review-view').children) b.setAttribute('aria-pressed', String(b.dataset.sub === sub));
  }
  // The sites list serves both tabs: Weby without the review filter, Kontrola with it.
  const onReview = tab === 'review' && sub === 'sites';
  $('#site-view').hidden = onReview;
  if (onReview) siteView = 'review';
  else if (siteView === 'review') siteView = 'active';
  for (const b of $('#site-view').children) b.setAttribute('aria-pressed', String(b.dataset.view === siteView));
  if (siteView !== was) siteList.reset();
  for (const el of document.querySelectorAll('[role=tab]')) el.setAttribute('aria-selected', String(el.dataset.tab === tab));
  for (const el of document.querySelectorAll('[data-panel]')) {
    el.hidden = !(el.dataset.panel === tab || (tab === 'review' && el.dataset.sub === sub));
  }
  savePath();
}
for (const el of document.querySelectorAll('[role=tab]')) el.addEventListener('click', () => showTab(el.dataset.tab));
for (const b of $('#review-view').children) b.addEventListener('click', () => showTab('review', b.dataset.sub));
const lists = { sites: siteList, users: userList, emails: emailList };
for (const el of document.querySelectorAll('.filter')) el.addEventListener('input', debounce(() => lists[el.dataset.for].reset()));
for (const b of $('#site-view').children) b.addEventListener('click', () => setSiteView(b.dataset.view));
$('#show-deleted-users').addEventListener('change', () => userList.reset());
$('#show-closed-reports').addEventListener('change', () => reportList.reset());
// The link in the e-mail about a new report opens its tab.
/* Each tab has its own address, so reloading or going back lands on the same
   place: /admin (sites), /admin/sites/hidden, /admin/review/reports,
   /admin/emails, … Old links with #reports or #review still work. */
const TABS = ['sites', 'review', 'users', 'visits', 'emails', 'announce', 'whitelist'];
function adminPath() {
  if (currentTab === 'review') return reviewSub === 'sites' ? '/admin/review' : `/admin/review/${reviewSub}`;
  if (currentTab === 'sites') return siteView === 'active' ? '/admin' : `/admin/sites/${siteView}`;
  return `/admin/${currentTab}`;
}
let routing = false;
// After a tab or view changes: a new history entry, unless it came from the address.
function savePath() {
  if (routing) return;
  const path = adminPath();
  if (location.pathname !== path || location.hash) history.pushState(null, '', path);
}
function route() {
  const legacy = { '#reports': '/admin/review/reports', '#review': '/admin/review', '#emails': '/admin/emails' }[location.hash];
  const [tab = 'sites', sub] = (legacy || location.pathname).replace(/^\/admin\/?/, '').split('/').filter(Boolean);
  routing = true;
  try {
    if (!TABS.includes(tab)) return showTab('sites');
    if (tab === 'review') return showTab('review', ['sites', 'reports', 'stats'].includes(sub) ? sub : 'sites');
    if (tab === 'sites' && ['hidden', 'deleted'].includes(sub) && siteView !== sub) setSiteView(sub);
    else if (tab === 'sites' && !sub && !['active', 'review'].includes(siteView)) setSiteView('active');
    showTab(tab);
  } finally {
    routing = false;
    if (legacy) history.replaceState(null, '', adminPath());
  }
}
window.addEventListener('popstate', route);
route();

$('#logout').addEventListener('click', async () => {
  await api('/auth/logout', { method: 'POST' });
  location.href = '/';
});

init().catch((err) => {
  document.querySelector('main').textContent = t('err.load', { message: err.message });
});
