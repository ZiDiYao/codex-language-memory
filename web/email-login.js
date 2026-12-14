import { EmailAuthError, validEmail } from './email-auth.js';
import { CloudAuthError } from './cloud-auth.js';
import { emailAuthText } from './email-auth-i18n.js';

export function emailLoginMarkup() {
  return `<div id="cloud-email-login" class="cloud-email-login" hidden>
    <form data-email-form novalidate>
      <label for="cloud-email-address" data-email-copy="emailLabel">Email address</label>
      <input id="cloud-email-address" data-email-address type="email" name="email" autocomplete="email" inputmode="email" maxlength="254" required aria-describedby="cloud-email-help cloud-email-error" />
      <button type="submit" class="cloud-signin" data-email-continue data-email-copy="continueEmail">Continue with email</button>
      <p id="cloud-email-help" class="cloud-email-help" data-email-copy="emailHelp"></p>
    </form>
    <form data-code-form novalidate hidden>
      <p data-email-sent class="cloud-email-sent"></p>
      <label for="cloud-email-code" data-email-code-label data-email-copy="codeLabel">Verification code</label>
      <input id="cloud-email-code" data-email-code type="text" name="code" autocomplete="one-time-code" inputmode="numeric" pattern="[0-9]*" maxlength="12" required aria-describedby="cloud-email-error" />
      <button type="submit" class="cloud-signin" data-email-verify data-email-copy="verifyCode">Verify and sign in</button>
      <div class="cloud-email-secondary">
        <button type="button" class="subtle" data-email-resend></button>
        <button type="button" class="subtle" data-email-change data-email-copy="changeEmail">Use another email</button>
      </div>
    </form>
    <p id="cloud-email-error" class="cloud-email-error" role="alert" hidden></p>
    <p data-email-status class="cloud-email-status" role="status" aria-live="polite" aria-atomic="true"></p>
  </div>`;
}

export function createEmailLogin({ root, client, locale = 'en', onAuthenticated = async () => {},
  now = Date.now, setTimer = globalThis.setTimeout.bind(globalThis), clearTimer = globalThis.clearTimeout.bind(globalThis) }) {
  const get = selector => root.querySelector(selector);
  const form = get('[data-email-form]'), codeForm = get('[data-code-form]');
  const emailInput = get('[data-email-address]'), codeInput = get('[data-email-code]');
  const continueButton = get('[data-email-continue]'), verifyButton = get('[data-email-verify]');
  const codeLabel = get('[data-email-code-label]');
  const resendButton = get('[data-email-resend]'), changeButton = get('[data-email-change]');
  const errorNode = get('#cloud-email-error'), statusNode = get('[data-email-status]'), sent = get('[data-email-sent]');
  const t = (key, values) => emailAuthText(locale, key, values);
  let stage = 'email', busy = false, disposed = false, epoch = 0, email = '', codeLength = 0, resendAt = 0, timer;
  for (const node of root.querySelectorAll('[data-email-copy]')) node.textContent = t(node.dataset.emailCopy);
  function update() {
    root.setAttribute('aria-busy', String(busy)); form.hidden = stage !== 'email'; codeForm.hidden = stage === 'email';
    const verified = ['library', 'restart'].includes(stage);
    codeInput.hidden = codeLabel.hidden = resendButton.hidden = changeButton.hidden = verified;
    verifyButton.textContent = t(stage === 'library' ? 'retryLibrary' : stage === 'restart' ? 'signInAgain' : 'verifyCode');
    if (verified) sent.textContent = t('signedIn');
    emailInput.disabled = busy;
    continueButton.disabled = busy || (stage === 'email' && resendAt > now());
    codeInput.disabled = verifyButton.disabled = busy;
    const seconds = Math.max(0, Math.ceil((resendAt - now()) / 1000));
    resendButton.disabled = busy || seconds > 0;
    resendButton.textContent = seconds ? t('resendIn', { seconds }) : t('resendCode');
    clearTimer(timer); timer = undefined;
    if (!disposed && seconds > 0) timer = setTimer(update, Math.min(1000, seconds * 1000));
  }
  function showError(error) {
    const code = error?.code;
    if (stage === 'library' && error instanceof CloudAuthError) stage = 'restart';
    const key = stage === 'restart' ? 'sessionExpired' : stage === 'library' ? 'libraryUnavailable' : code === 'invalid_email' ? 'invalidEmail' : code === 'invalid_code' ? 'invalidCode' :
      ['expired_code', 'expired_transaction', 'challenge_expired'].includes(code) ? 'expiredCode' :
      code === 'rate_limited' ? 'rateLimited' : 'unavailable';
    errorNode.textContent = t(key); errorNode.hidden = false; statusNode.textContent = '';
    if (error?.retryAfter) resendAt = now() + error.retryAfter * 1000;
    if (['expired_transaction', 'challenge_expired'].includes(code)) {
      client.cancelEmailFlow(); stage = 'email'; emailInput.focus();
    } else if (code === 'invalid_code') { codeInput.setAttribute('aria-invalid', 'true'); codeInput.focus(); }
  }
  function challenge(value, resent = false) {
    stage = 'code'; codeLength = value.codeLength; codeInput.maxLength = codeLength; codeInput.value = '';
    codeInput.removeAttribute('aria-invalid'); resendAt = now() + value.resendAfter * 1000;
    sent.textContent = t('codeSent', { email }); statusNode.textContent = resent ? t('codeResent') : '';
  }
  async function action(status, operation, completed) {
    if (busy || disposed) return;
    busy = true; const version = epoch; errorNode.hidden = true; statusNode.textContent = t(status); update();
    try {
      const result = await operation();
      if (disposed || epoch !== version) return;
      await completed(result);
    } catch (error) { if (!disposed && epoch === version) showError(error); }
    finally { if (!disposed && epoch === version) { busy = false; update(); (stage === 'code' ? codeInput : stage === 'email' ? emailInput : verifyButton).focus(); } }
  }
  const start = event => {
    event.preventDefault(); if (busy || disposed) return;
    email = emailInput.value.trim();
    if (!validEmail(email)) { showError(new EmailAuthError('invalid_email')); emailInput.setAttribute('aria-invalid', 'true'); emailInput.focus(); return; }
    emailInput.removeAttribute('aria-invalid');
    return action('sendingCode', () => client.startEmail(email), result => challenge(result));
  };
  const verify = event => {
    event.preventDefault(); if (busy || disposed) return;
    if (stage === 'restart') return action('checkingCode', () => client.logout(), () => {});
    if (stage === 'library') return action('loadingLibrary', () => onAuthenticated(), () => dispose());
    const code = codeInput.value.trim();
    if (!/^\d+$/.test(code) || code.length !== codeLength) { showError(new EmailAuthError('invalid_code')); return; }
    return action('checkingCode', () => client.verifyEmail(code), async () => {
      stage = 'library'; codeInput.value = ''; statusNode.textContent = t('loadingLibrary'); update();
      await onAuthenticated(); dispose();
    });
  };
  const resend = () => {
    if (now() < resendAt) return;
    return action('sendingCode', () => client.resendEmail(), result => challenge(result, true));
  };
  const change = () => {
    if (disposed || ['library', 'restart'].includes(stage)) return;
    ++epoch; client.cancelEmailFlow(); busy = false; stage = 'email'; codeInput.value = ''; resendAt = 0;
    errorNode.hidden = true; statusNode.textContent = ''; update(); emailInput.focus();
  };
  form.addEventListener('submit', start); codeForm.addEventListener('submit', verify);
  resendButton.addEventListener('click', resend); changeButton.addEventListener('click', change);
  function dispose() {
    if (disposed) return;
    disposed = true; ++epoch; clearTimer(timer);
    form.removeEventListener('submit', start); codeForm.removeEventListener('submit', verify);
    resendButton.removeEventListener('click', resend); changeButton.removeEventListener('click', change);
  }
  root.hidden = false; update();
  return { dispose, focus() { if (!disposed) (stage === 'code' ? codeInput : stage === 'email' ? emailInput : verifyButton).focus(); } };
}
