import { Storage }  from './storage.js';
import { State }    from './state.js';
import { Router }   from './router.js';
import { Theme }    from './theme.js';
import { Keyboard } from './keyboard.js';
import { TopBar }   from './components/topbar.js';
import { Sidebar }  from './components/sidebar.js';
import { SessionTracker } from './components/sessionTracker.js';
import { CommandPalette } from './components/commandPalette.js';
import { QuickCapture }   from './components/quickCapture.js';
import { FocusMode }      from './components/focusMode.js';
import { Modal }   from './components/modal.js';
import { Toast }   from './components/toast.js';
import { renderDashboard } from './views/dashboard.js';
import { renderSchedule }  from './views/schedule.js';
import { renderSessions }  from './views/sessions.js';
import { renderStatistics }from './views/statistics.js';
import { renderErrors }    from './views/errors.js';
import { renderMocks }     from './views/mocks.js';
import { renderSettings }  from './views/settings.js';
import { renderTodos }     from './views/todos.js';
import { renderIcons, setPhases, applySubjectColors, escapeHtml } from './util.js';
import { Auth } from './auth.js';
import { initAuthScreen, showAuthScreen } from './authScreen.js';
import { findLegacyStates } from './legacyData.js';
import * as Sync from './sync.js';
import * as ScheduleSync from './scheduleSync.js';
import { t, setLanguage, setLanguageSilent, getLanguage, initialLanguage, LANGUAGES, translateDom } from './i18n.js';

let _currentUserId = null;

let _launchAppStarted = false;
let _routerVisualListener = false;
let _shortcutsDocBound = false;
let _sessionSavedDocBound = false;
let _actionDelegationBound = false;
let _persistenceGuardsBound = false;

function setActiveUser(userId) {
  State.setUserId(userId);
  Storage.setUserId(userId);
  ScheduleSync.setUserId(userId);
}

function refreshCurrentView() {
  const route = Router.current() || 'dashboard';
  const view = document.getElementById('view-root');
  if (!view) return;
  const renders = {
    dashboard: renderDashboard,
    schedule: renderSchedule,
    sessions: renderSessions,
    todos: renderTodos,
    statistics: renderStatistics,
    errors: renderErrors,
    mocks: renderMocks,
    settings: renderSettings
  };
  const fn = renders[route] || renderDashboard;
  try {
    view.innerHTML = '';
    fn(view);
    translateDom(view);
    renderIcons(view);
  } catch (e) {
    console.error('[refreshCurrentView]', route, e);
    view.innerHTML = `<div class="view" style="padding:24px;max-width:520px">
      <div style="color:var(--danger);font-weight:600">Ansicht "${escapeHtml(route)}" fehlgeschlagen</div>
      <p style="color:var(--text-secondary);font-size:14px;margin-top:12px">${escapeHtml(String(e?.message || e))}</p>
    </div>`;
  }
  renderIcons(document.querySelector('.topbar'));
  renderIcons(document.getElementById('sidebar-nav'));
  renderIcons(document.querySelector('.sidebar-foot'));
  renderIcons(document.getElementById('mobile-tabs'));
  renderIcons(document.getElementById('session-widget'));
}

function applyShellLanguage() {
  const nav = [
    ['dashboard', t('dashboard')],
    ['schedule', t('schedule')],
    ['sessions', t('sessions')],
    ['todos', t('todos')],
    ['statistics', t('statistics')],
    ['errors', t('errors')],
    ['mocks', t('mocks')],
    ['settings', t('settings')]
  ];
  document.querySelector('.brand-name') && (document.querySelector('.brand-name').textContent = t('appName'));
  document.querySelector('.sidebar-quick-capture span') && (document.querySelector('.sidebar-quick-capture span').textContent = t('quickCapture'));
  // Only target sidebar nav items — not .sidebar-brand which also has data-route="dashboard"
  nav.forEach(([route, label]) => {
    document.querySelectorAll(`#sidebar-nav [data-route="${route}"] span`).forEach(el => { el.textContent = label; });
  });
  const mobile = { dashboard: t('today'), schedule: t('plan'), statistics: t('stats'), settings: t('more') };
  Object.entries(mobile).forEach(([route, label]) => {
    const el = document.querySelector(`.mobile-tabs [data-route="${route}"] span`);
    if (el) el.textContent = label;
  });
  const avatar = document.getElementById('user-avatar');
  if (avatar) {
    avatar.setAttribute('aria-label', t('account'));
    avatar.dataset.tooltip = State.getSettings()?.name || t('account');
  }
}

/* ── Default state ─────────────────────────────────────────── */
const DEFAULT_STATE = {
  version: 2,
  settings: {
    name: 'Nutzer', theme: 'light', sidebarCollapsed: false,
    dailyGoalMinutes: 240,
    weeklyGoals: {},
    soundEnabled: true, notificationsEnabled: false, streakFreezeUsed: false,
    language: 'de',
    timezoneOffset: ''
  },
  subjects: [],
  archivedSubjects: [],
  sessions: [],
  scheduleBlocks: [],
  errorLog: [],
  mocks: [],
  weeklyReviews: [],
  achievements: { longestStreak:0, totalHours:0 },
  todos: [],
  materials: [],
  schedulePrefs: {
    source: 'manual',
    icsUrl: '',
    icsFileName: null,
    lastSyncedAt: null,
    lastError: null,
    eventCount: 0,
    syncIntervalMinutes: 60
  }
};

/* ── Boot ───────────────────────────────────────────────────── */
function cloneDefaultState() {
  return JSON.parse(JSON.stringify(DEFAULT_STATE));
}

async function boot() {
  initAuthScreen({ onSignedIn: (user, opts) => startApp(user, opts) });
  Auth.onAuthStateChange(event => {
    if (event === 'PASSWORD_RECOVERY') showAuthScreen('reset');
    // signed out in another tab / token revoked: drop in-memory state
    if (event === 'SIGNED_OUT' && _currentUserId) location.reload();
  });

  if (Auth.configError()) { showAuthScreen('login'); return; }

  let session = null;
  try { session = await Auth.getSession(); } catch (e) { console.warn('[Boot] session', e?.message); }

  if (location.hash === '#reset-password' && session) { showAuthScreen('reset'); return; }
  if (!session?.user) { showAuthScreen('login'); return; }
  await startApp(session.user, { fresh: false });
}

/**
 * Starts the app for an authenticated Supabase user. The auth uid is the only key
 * for local storage, sync and RLS. Works offline from the local cache.
 * fresh = true right after an interactive sign-in.
 */
async function startApp(user, { fresh = false } = {}) {
  _currentUserId = user.id;
  setActiveUser(user.id);
  const languageChosenOnScreen = fresh && getLanguage() !== initialLanguage;

  const cached = Storage.load({ allowLegacy: false });
  const base = cached || cloneDefaultState();
  if (!cached) {
    base.settings = {
      ...base.settings,
      name: user.user_metadata?.name || base.settings.name,
      language: getLanguage() || base.settings.language || 'de'
    };
  }
  if (languageChosenOnScreen) base.settings.language = getLanguage();
  setLanguageSilent(base.settings.language || 'de');
  State.init(base);
  localStorage.setItem('learn.tz_offset', base.settings?.timezoneOffset || '');
  Storage.saveNow(base);

  launchApp();
  applyShellLanguage();
  updateUserAvatar(user);
  Router.navigate(window.location.hash.replace('#', '') || 'dashboard');
  if (navigator.onLine) document.getElementById('offline-banner')?.setAttribute('hidden', '');
  Sync.initOfflineHandling(user.id);

  if (!navigator.onLine) return;
  try {
    // 1) send what was recorded offline BEFORE reading the server state
    await Sync.flushQueue(user.id);
    if (fresh && cached) await Sync.migrateLocalData(base, user.id);
    // 2) load and re-apply anything still pending so offline edits never disappear
    const loaded = await Sync.loadAllData(user.id, State.get());
    const stateData = Sync.applyPendingToState(loaded, user.id);
    stateData.settings.language = languageChosenOnScreen
      ? getLanguage()
      : (stateData.settings.language || base.settings.language || 'de');
    State.init(stateData);
    localStorage.setItem('learn.tz_offset', stateData.settings?.timezoneOffset || '');
    Storage.saveNow(stateData);
    Sync.pushProfileState(State.get(), user.id);
    setLanguageSilent(stateData.settings.language);
    applyShellLanguage();
    applySubjectColors(State.getSubjects());
    refreshCurrentView();
  } catch (e) {
    console.warn('[Sync] initial load failed:', e?.message || e);
  }
}

function launchApp() {
  if (_launchAppStarted) return;
  _launchAppStarted = true;

  const app = document.getElementById('app');
  app?.removeAttribute('aria-busy');
  applyShellLanguage();

  const settings = State.getSettings();
  if (settings.sidebarCollapsed) document.documentElement.dataset.sidebar = 'collapsed';

  setPhases(settings.phases || null);
  applySubjectColors(State.getSubjects());

  Router.register('dashboard',  renderDashboard);
  Router.register('schedule',   renderSchedule);
  Router.register('sessions',   renderSessions);
  Router.register('todos',      renderTodos);
  Router.register('statistics', renderStatistics);
  Router.register('errors',     renderErrors);
  Router.register('mocks',      renderMocks);
  Router.register('settings',   renderSettings);

  TopBar.init();
  Sidebar.init();
  SessionTracker.init();
  CommandPalette.init();
  QuickCapture.init();
  FocusMode.init();
  initKeyboard();
  initActionDelegation();
  initPersistenceGuards();

  if (!_shortcutsDocBound) {
    _shortcutsDocBound = true;
    document.addEventListener('app:shortcuts', () => showShortcuts());
  }

  Router.init();

  if (!_routerVisualListener) {
    _routerVisualListener = true;
    Router.onChange(() => {
      const vr = document.getElementById('view-root');
      if (vr) renderIcons(vr);
      renderIcons(document.querySelector('.topbar'));
      renderIcons(document.getElementById('sidebar-nav'));
      renderIcons(document.querySelector('.sidebar-foot'));
      renderIcons(document.getElementById('mobile-tabs'));
      renderIcons(document.getElementById('session-widget'));
    });
  }

  if (!_sessionSavedDocBound) {
    _sessionSavedDocBound = true;
    document.addEventListener('session:saved', () => {
      const route = Router.current();
      if (route === 'dashboard') {
        const root = document.getElementById('view-root');
        if (root) renderDashboard(root);
      }
    });
  }

  maybeRefreshIcsSchedule();

  void waitForLucide(15000).then(() => {
    const vr = document.getElementById('view-root');
    if (vr) renderIcons(vr);
    renderIcons(document.querySelector('.topbar'));
    renderIcons(document.getElementById('sidebar-nav'));
    renderIcons(document.querySelector('.sidebar-foot'));
    renderIcons(document.getElementById('mobile-tabs'));
    renderIcons(document.getElementById('session-widget'));
  });
}

function initPersistenceGuards() {
  if (_persistenceGuardsBound) return;
  _persistenceGuardsBound = true;
  const flush = () => {
    const state = State.get();
    Storage.saveNow(state);
    const uid = State.getUserId();
    if (uid) {
      Sync.pushProfileState(state, uid);
      Sync.flushQueue(uid);
    }
  };
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flush();
  });
  window.addEventListener('pagehide', flush);
  window.addEventListener('beforeunload', flush);
}

async function syncBeforeSignOut() {
  const uid = State.getUserId();
  const state = State.get();
  Storage.saveNow(state);
  if (!uid || !navigator.onLine) return;
  await Sync.flushQueue(uid);
  await Sync.migrateLocalData(state, uid);
}

async function maybeRefreshIcsSchedule() {
  try {
    const prefs = State.get().schedulePrefs;
    if (!prefs || prefs.source !== 'ics-url' || !prefs.icsUrl?.trim()) return;

    const cache = ScheduleSync.loadCache();
    const cacheEmpty = !cache.events || cache.events.length === 0;
    const intervalMinutes = prefs.syncIntervalMinutes || 60;

    if (!cacheEmpty && !ScheduleSync.shouldAutoSync(prefs.lastSyncedAt, intervalMinutes)) return;

    const txt = await ScheduleSync.fetchIcsText(prefs.icsUrl.trim());
    const evs = ScheduleSync.parseIcsToEvents(txt, 'ics-url');
    ScheduleSync.saveCache(evs, new Date().toISOString());
    State.patchSchedulePrefs({
      lastSyncedAt: new Date().toISOString(),
      lastError: null,
      eventCount: evs.length
    });
    Storage.saveNow(State.get());
  } catch (err) {
    console.warn('[App] Auto-sync fehlgeschlagen:', err.message);
    State.patchSchedulePrefs({ lastError: err.code || 'SYNC' });
    Storage.saveNow(State.get());
  }
}

function waitForLucide(ms = 5000) {
  return new Promise(resolve => {
    if (window.lucide) { resolve(); return; }
    const interval = setInterval(() => {
      if (window.lucide) { clearInterval(interval); resolve(); }
    }, 50);
    setTimeout(() => { clearInterval(interval); resolve(); }, ms);
  });
}

function initKeyboard() {
  Keyboard.init();
  const ROUTES = ['dashboard','schedule','sessions','todos','statistics','errors','mocks','settings'];

  Keyboard.on('palette',        () => document.dispatchEvent(new CustomEvent('app:palette')));
  Keyboard.on('theme',          () => Theme.toggle());
  Keyboard.on('session-toggle', () => SessionTracker.toggle());
  Keyboard.on('focus',          () => document.dispatchEvent(new CustomEvent('app:focus')));
  Keyboard.on('quick-capture',  () => document.dispatchEvent(new CustomEvent('app:quick-capture')));
  Keyboard.on('escape',         () => { Modal.closeTop(); });
  Keyboard.on('shortcuts',      () => showShortcuts());

  ROUTES.forEach((r, i) => {
    Keyboard.on(`nav-${i+1}`, () => Router.navigate(r));
  });
}

function initActionDelegation() {
  if (_actionDelegationBound) return;
  _actionDelegationBound = true;
  document.addEventListener('click', e => {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    switch (btn.dataset.action) {
      case 'toggle-sidebar': TopBar.toggleSidebar(); break;
      case 'toggle-theme':   Theme.toggle(); break;
      case 'open-palette':   document.dispatchEvent(new CustomEvent('app:palette')); break;
      case 'open-shortcuts': showShortcuts(); break;
      case 'quick-capture':  document.dispatchEvent(new CustomEvent('app:quick-capture')); break;
      case 'open-account':   showAccountModal(); break;
      default: break;
    }
  });
}

document.addEventListener('i18n:changed', () => {
  applyShellLanguage();
  if (_launchAppStarted) refreshCurrentView();
});

function showAccountModal() {
  const modal = Modal.open({
    title: t('account'),
    body: `
      <div style="display:flex;flex-direction:column;gap:12px">
        <div class="settings-row" style="border:none;padding:0">
          <div>
            <div class="settings-row-label">${escapeHtml(t('accountEmail'))}</div>
            <div class="settings-row-sub" id="account-email">…</div>
          </div>
        </div>
        <div class="settings-row" style="border:none;padding:0">
          <div>
            <div class="settings-row-label">User-ID</div>
            <div class="settings-row-sub" id="account-uid" style="font-family:var(--font-mono);font-size:11px;word-break:break-all">…</div>
          </div>
        </div>
      </div>`,
    footer: `<button class="btn btn-danger btn-sm" id="btn-logout">${escapeHtml(t('logout'))}</button>
             <button class="btn btn-secondary btn-sm" id="btn-logout-all">${escapeHtml(t('logoutAllDevices'))}</button>
             <button class="btn btn-secondary btn-sm" id="btn-device-reset">${escapeHtml(t('deviceReset'))}</button>
             <button class="btn btn-ghost btn-sm" id="btn-account-close">${escapeHtml(t('close'))}</button>`
  });
  Auth.getUser().then(u => {
    const uid = document.getElementById('account-uid');
    const email = document.getElementById('account-email');
    if (uid && u) uid.textContent = u.id;
    if (email && u) email.textContent = u.email || '—';
  });
  modal.el.querySelector('#btn-account-close')?.addEventListener('click', () => modal.close());
  modal.el.querySelector('#btn-logout')?.addEventListener('click', () => { modal.close(); logout('local'); });
  modal.el.querySelector('#btn-logout-all')?.addEventListener('click', () => { modal.close(); logout('global'); });
  modal.el.querySelector('#btn-device-reset')?.addEventListener('click', () => {
    modal.close();
    const legacyCount = findLegacyStates(State.getUserId()).length;
    const confirmModal = Modal.open({
      title: t('Gerät zurücksetzen?'),
      size: 'sm',
      body: `<p style="color:var(--text-secondary);font-size:14px;line-height:1.55">${escapeHtml(t('Alle lokalen Daten werden gelöscht. Beim nächsten Start erscheint der Name-Screen wieder.'))}<br><br>${escapeHtml(t('Daten in der Cloud bleiben erhalten — du kannst dich auf einem anderen Gerät wieder einloggen.'))}</p>
        ${legacyCount ? `<p style="color:var(--danger);font-size:14px;margin-top:8px">${escapeHtml(t('legacyDataTitle'))}: ${legacyCount}. ${escapeHtml(t('legacyDataSub'))}</p>` : ''}`,
      footer: `<button class="btn btn-ghost" id="device-reset-cancel">${escapeHtml(t('Abbrechen'))}</button>
               <button class="btn btn-danger" id="device-reset-confirm">${escapeHtml(t('Zurücksetzen'))}</button>`
    });
    confirmModal.el.querySelector('#device-reset-cancel')?.addEventListener('click', () => confirmModal.close());
    confirmModal.el.querySelector('#device-reset-confirm')?.addEventListener('click', async () => {
      confirmModal.close();
      _currentUserId = null;
      try { await Auth.signOut('local'); } catch {}
      Storage.clear();
      location.reload();
    });
  });
}

async function logout(scope) {
  const uid = State.getUserId();
  try { await syncBeforeSignOut(); } catch (e) { console.warn('[Logout] sync', e?.message || e); }
  const finish = async () => {
    _currentUserId = null;   // the SIGNED_OUT listener must not reload twice
    try { await Auth.signOut(scope); } catch (e) { console.warn('[Logout]', e?.message || e); }
    location.reload();
  };
  if (Sync.pendingCount(uid) === 0) return finish();
  const m = Modal.open({
    title: t('logout'),
    size: 'sm',
    body: `<p style="color:var(--text-secondary);font-size:14px;line-height:1.55">${escapeHtml(t('pendingSyncWarning'))}</p>`,
    footer: `<button class="btn btn-ghost" id="logout-cancel">${escapeHtml(t('cancel'))}</button>
             <button class="btn btn-danger" id="logout-confirm">${escapeHtml(t('logout'))}</button>`
  });
  m.el.querySelector('#logout-cancel')?.addEventListener('click', () => m.close());
  m.el.querySelector('#logout-confirm')?.addEventListener('click', () => { m.close(); finish(); });
}

function showShortcuts() {
  Modal.open({
    title: t('Tastatur-Shortcuts'),
    size: 'lg',
    body: `
      <div class="shortcuts-grid">
        <div>
          <div class="shortcut-section-title">${t('Navigation')}</div>
          ${[
            ['1–9', t('Zwischen Views wechseln')],
            ['⌘K', t('Befehlspalette öffnen')],
            ['T', t('Theme umschalten')],
            ['?', t('Shortcuts anzeigen')],
          ].map(([k,d]) => `<div class="shortcut-row">
            <span class="shortcut-desc">${d}</span>
            <span class="shortcut-keys"><kbd>${k}</kbd></span>
          </div>`).join('')}
        </div>
        <div>
          <div class="shortcut-section-title">${t('Session & Capture')}</div>
          ${[
            ['S', t('Session starten / stoppen')],
            ['F', 'Focus Mode'],
            ['N', t('Schnell erfassen')],
            ['Esc', t('Modal schließen / Focus beenden')],
          ].map(([k,d]) => `<div class="shortcut-row">
            <span class="shortcut-desc">${d}</span>
            <span class="shortcut-keys"><kbd>${k}</kbd></span>
          </div>`).join('')}
        </div>
      </div>`
  });
  renderIcons(document.querySelector('.modal'));
}

function updateUserAvatar(user) {
  const avatar  = document.getElementById('user-avatar');
  const initial = document.getElementById('user-initial');
  if (!avatar || !initial) return;
  const name = State.getSettings()?.name || user.user_metadata?.name || '?';
  initial.textContent = name.charAt(0).toUpperCase();
  avatar.dataset.tooltip = name;
}

boot();
