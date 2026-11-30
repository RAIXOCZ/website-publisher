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

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const alert = $('.alert', form);
  alert.hidden = true;
  if (form.url.value.trim() && !(await checkSite())) return form.url.focus();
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
