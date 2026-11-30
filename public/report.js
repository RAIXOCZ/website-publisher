'use strict';

// The public form for reporting illegal content (DSA art. 16). ?site=name or
// ?url=… fills in the address.
const form = $('#report-form');
const params = new URLSearchParams(location.search);
const prefill = params.get('url') || params.get('site') || '';
if (prefill) form.url.value = prefill;

// Reports of child sexual abuse material may be anonymous.
function contactRules() {
  const anonymous = form.category.value === 'csam';
  form.name.required = !anonymous;
  form.email.required = !anonymous;
  $('#report-contact-hint').textContent = t(anonymous ? 'report.contactHintOptional' : 'report.contactHint');
}
form.category.addEventListener('change', contactRules);

// Only published sites can be reported: the address is checked as it is typed.
async function checkSite() {
  const box = $('#report-site');
  const url = form.url.value.trim();
  if (!url) {
    box.hidden = true;
    return false;
  }
  const result = await api(`/reports/site?${new URLSearchParams({ url })}`).catch(() => null);
  if (form.url.value.trim() !== url) return false; // typed on meanwhile; a newer check follows
  box.hidden = !result;
  if (!result) return true; // let the server decide
  box.className = `report-site ${result.exists ? 'ok' : 'bad'}`;
  box.textContent = result.exists ? t('report.siteFound', { name: result.name }) : result.error;
  return result.exists;
}
form.url.addEventListener('input', debounce(checkSite, 400));
form.url.addEventListener('change', checkSite);
if (form.url.value) checkSite();
contactRules();
prepareTurnstile().catch(() => {});

// The same checks as the server, before a Turnstile token is spent on a
// form that would come back. Returns [message, field] or null.
function formError() {
  const anonymous = form.category.value === 'csam';
  const email = form.email.value.trim();
  if (!form.url.value.trim()) return [t('report.err.url'), form.url];
  if (!form.category.value) return [t('report.err.category'), form.category];
  if (form.explanation.value.trim().length < 10) return [t('report.err.explanation'), form.explanation];
  if (!anonymous && !form.name.value.trim()) return [t('report.err.contact'), form.name];
  if (!anonymous && !email) return [t('report.err.contact'), form.email];
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return [t('report.err.email'), form.email];
  if (!form.goodFaith.checked) return [t('report.err.goodFaith'), form.goodFaith];
  return null;
}

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const alert = $('.alert', form);
  alert.hidden = true;
  const invalid = formError();
  if (invalid) {
    alert.textContent = invalid[0];
    alert.hidden = false;
    return invalid[1].focus();
  }
  if (!(await checkSite())) return form.url.focus();
  const button = $('button[type=submit]', form);
  button.disabled = true;
  try {
    const result = await api('/reports', {
      method: 'POST',
      captcha: true,
      json: {
        url: form.url.value,
        category: form.category.value,
        explanation: form.explanation.value,
        name: form.name.value,
        email: form.email.value,
        goodFaith: form.goodFaith.checked,
      },
    });
    $('#report').hidden = true;
    $('#report-sent').hidden = false;
    $('#report-sent-text').textContent = t(result.email ? 'report.sentText' : 'report.sentTextAnonymous', { id: result.id, email: result.email });
    window.scrollTo({ top: 0 });
  } catch (err) {
    alert.textContent = err.message;
    alert.hidden = false;
  } finally {
    button.disabled = false;
  }
});
