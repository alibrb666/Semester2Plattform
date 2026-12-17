/**
 * Sign-in UI: login, registration, password reset request and setting a new
 * password after following the reset link. All dynamic text is inserted with
 * textContent; the markup only contains static, translated strings.
 */
import { Auth, validateEmail, passwordProblem, MIN_PASSWORD_LENGTH } from './auth.js';
import { t, setLanguage, getLanguage, LANGUAGES } from './i18n.js';
import { renderIcons, escapeHtml } from './util.js';

let _onSignedIn = null;

export function initAuthScreen({ onSignedIn }) {
  _onSignedIn = onSignedIn;
}

function screenEl() {
  return document.getElementById('name-screen');
}

export function hideAuthScreen() {
  const screen = screenEl();
  if (!screen) return;
  screen.setAttribute('hidden', '');
  screen.innerHTML = '';   // drop credential inputs (no password-manager prompts later)
}

export function showAuthScreen(mode = 'login', { notice = '' } = {}) {
  const screen = screenEl();
  if (!screen) return;
  document.getElementById('app')?.removeAttribute('aria-busy');
  screen.removeAttribute('hidden');

  const configError = Auth.configError();
  const langOptions = LANGUAGES.map(l =>
    `<option value="${escapeHtml(l.code)}" ${getLanguage() === l.code ? 'selected' : ''}>${escapeHtml(t(l.labelKey))}</option>`).join('');

  const titles = {
    login: t('authLoginTitle'), register: t('authRegisterTitle'),
    forgot: t('authForgotTitle'), reset: t('authResetTitle'), 'check-email': t('authCheckEmailTitle')
  };

  const emailField = `
    <div class="field">
      <label for="auth-email">${escapeHtml(t('email'))}</label>
      <input class="input" id="auth-email" type="email" autocomplete="email" maxlength="254" required />
    </div>`;
  const pwField = (id, label, autocomplete) => `
    <div class="field">
      <label for="${id}">${escapeHtml(label)}</label>
      <input class="input" id="${id}" type="password" autocomplete="${autocomplete}" minlength="${MIN_PASSWORD_LENGTH}" maxlength="72" required />
    </div>`;

  let form = '';
  if (mode === 'login') {
    form = `<form class="auth-form" id="auth-form" novalidate>
      ${emailField}
      ${pwField('auth-password', t('password'), 'current-password')}
      <button class="btn btn-primary" type="submit">${escapeHtml(t('authLogin'))}</button>
      <button class="btn btn-ghost" type="button" data-mode="forgot">${escapeHtml(t('authForgot'))}</button>
      <button class="btn btn-secondary" type="button" data-mode="register">${escapeHtml(t('authCreateAccount'))}</button>
    </form>`;
  } else if (mode === 'register') {
    form = `<form class="auth-form" id="auth-form" novalidate>
      <div class="field">
        <label for="auth-name">${escapeHtml(t('displayName'))}</label>
        <input class="input" id="auth-name" type="text" autocomplete="nickname" maxlength="80" />
      </div>
      ${emailField}
      ${pwField('auth-password', t('password'), 'new-password')}
      ${pwField('auth-password2', t('passwordRepeat'), 'new-password')}
      <p class="auth-hint">${escapeHtml(t('passwordRules'))}</p>
      <button class="btn btn-primary" type="submit">${escapeHtml(t('authCreateAccount'))}</button>
      <button class="btn btn-ghost" type="button" data-mode="login">${escapeHtml(t('authHaveAccount'))}</button>
    </form>`;
  } else if (mode === 'forgot') {
    form = `<form class="auth-form" id="auth-form" novalidate>
      ${emailField}
      <button class="btn btn-primary" type="submit">${escapeHtml(t('authSendReset'))}</button>
      <button class="btn btn-ghost" type="button" data-mode="login">${escapeHtml(t('back'))}</button>
    </form>`;
  } else if (mode === 'reset') {
    form = `<form class="auth-form" id="auth-form" novalidate>
      ${pwField('auth-password', t('passwordNew'), 'new-password')}
      ${pwField('auth-password2', t('passwordRepeat'), 'new-password')}
      <p class="auth-hint">${escapeHtml(t('passwordRules'))}</p>
      <button class="btn btn-primary" type="submit">${escapeHtml(t('authSetPassword'))}</button>
    </form>`;
  } else {
    form = `<div class="auth-form">
      <button class="btn btn-secondary" type="button" data-mode="login">${escapeHtml(t('authLogin'))}</button>
    </div>`;
  }

  screen.innerHTML = `
    <div class="name-card profile-card">
      <div class="auth-logo"><span class="brand-mark">1.0</span></div>
      <h1 class="auth-title">${escapeHtml(titles[mode] || titles.login)}</h1>
      <p class="auth-sub" id="auth-notice"></p>
      <div class="profile-lang-row">
        <label for="profile-lang">${escapeHtml(t('language'))}</label>
        <select class="select" id="profile-lang">${langOptions}</select>
      </div>
      ${form}
      <div class="auth-error" id="auth-error" role="alert" hidden></div>
    </div>`;
  renderIcons(screen);

  const noticeEl = screen.querySelector('#auth-notice');
  noticeEl.textContent = notice || (mode === 'check-email' ? t('authCheckEmail') : t('welcomeSub'));

  const errEl = screen.querySelector('#auth-error');
  const showError = msg => { errEl.textContent = msg || ''; errEl.hidden = !msg; };
  if (configError) showError(`${t('authConfigError')} ${configError}`);

  screen.querySelector('#profile-lang')?.addEventListener('change', e => {
    setLanguage(e.target.value);
    showAuthScreen(mode, { notice });
  });
  screen.querySelectorAll('[data-mode]').forEach(btn =>
    btn.addEventListener('click', () => showAuthScreen(btn.dataset.mode)));

  const formEl = screen.querySelector('#auth-form');
  formEl?.addEventListener('submit', async e => {
    e.preventDefault();
    if (configError) return;
    const submit = formEl.querySelector('button[type="submit"]');
    const label = submit.textContent;
    const val = id => formEl.querySelector(id)?.value ?? '';
    showError('');
    submit.disabled = true;
    submit.textContent = t('opening');
    try {
      if (mode === 'login') {
        if (!validateEmail(val('#auth-email'))) throw keyError('authInvalidEmail');
        const user = await Auth.signIn(val('#auth-email'), val('#auth-password'));
        hideAuthScreen();
        await _onSignedIn?.(user, { fresh: true });
      } else if (mode === 'register') {
        if (!validateEmail(val('#auth-email'))) throw keyError('authInvalidEmail');
        const problem = passwordProblem(val('#auth-password'));
        if (problem) throw keyError(problem);
        if (val('#auth-password') !== val('#auth-password2')) throw keyError('passwordMismatch');
        const { user, needsConfirmation } = await Auth.signUp(val('#auth-email'), val('#auth-password'), val('#auth-name'));
        if (needsConfirmation || !user) { showAuthScreen('check-email'); return; }
        hideAuthScreen();
        await _onSignedIn?.(user, { fresh: true });
      } else if (mode === 'forgot') {
        if (!validateEmail(val('#auth-email'))) throw keyError('authInvalidEmail');
        await Auth.requestPasswordReset(val('#auth-email'));
        showAuthScreen('check-email', { notice: t('authResetSent') });
        return;
      } else if (mode === 'reset') {
        const problem = passwordProblem(val('#auth-password'));
        if (problem) throw keyError(problem);
        if (val('#auth-password') !== val('#auth-password2')) throw keyError('passwordMismatch');
        await Auth.updatePassword(val('#auth-password'));
        history.replaceState(null, '', location.pathname);
        const user = await Auth.getUser();
        hideAuthScreen();
        if (user) await _onSignedIn?.(user, { fresh: true });
        else showAuthScreen('login', { notice: t('authPasswordChanged') });
      }
    } catch (err) {
      showError(t(err?.i18nKey || 'authGeneric'));
    } finally {
      if (submit.isConnected) { submit.disabled = false; submit.textContent = label; }
    }
  });

  setTimeout(() => screen.querySelector('input')?.focus(), 50);
}

function keyError(key) {
  return Object.assign(new Error(key), { i18nKey: key });
}
