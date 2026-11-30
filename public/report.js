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
contactRules();
prepareTurnstile().catch(() => {});

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const alert = $('.alert', form);
  alert.hidden = true;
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
