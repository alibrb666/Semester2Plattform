// @vitest-environment jsdom
/**
 * DOM-XSS regression test: renders every view and the main modals/components with
 * a state in which every user-controllable string carries an HTML/attribute payload.
 * None of the payloads may turn into a real element, attribute or executed handler.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';

vi.mock('../../js/supabase.js', () => {
  const res = Promise.resolve({ data: [], error: null });
  const query = new Proxy({}, {
    get: (_, prop) => (prop === 'then' ? res.then.bind(res) : () => query)
  });
  const auth = {
    getSession: async () => ({ data: { session: null }, error: null }),
    getUser: async () => ({ data: { user: null }, error: null }),
    onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
    signOut: async () => ({ error: null })
  };
  const storage = { from: () => ({ upload: () => res, createSignedUrl: () => res, remove: () => res }) };
  const supabase = new Proxy({ auth, storage, from: () => query }, {
    get: (target, prop) => (prop in target ? target[prop] : () => query)
  });
  return {
    supabase,
    isSupabaseFallback: false,
    supabaseUrlForCsp: 'https://p.supabase.co',
    supabaseConfigError: null,
    isPrivilegedKey: () => false
  };
});

const EVIL = `<img src=x id=pwn1 onerror="window.__xss=1">"><svg id=pwn2 onload=window.__xss=1>'><b id=pwn3>`;
const EVIL_COLOR = `red;background:url(javascript:alert(1))"><i id=pwn4>`;
const EVIL_ID = `x"><i id=pwn5>`;
const UID = 'user-xss-test';

function localIso(daysFromToday = 0, hour = 12) {
  const d = new Date();
  d.setDate(d.getDate() + daysFromToday);
  d.setHours(hour, 0, 0, 0);
  return d.toISOString();
}
const todayStr = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

function evilState() {
  const now = new Date().toISOString();
  const task = { id: EVIL_ID, title: EVIL, durationSeconds: 120, status: 'done',
    segments: [{ startedAt: localIso(0, 9), endedAt: localIso(0, 10), seconds: 120 }] };
  const session = (id, subjectId) => ({
    id, subjectId, startedAt: localIso(0, 9), endedAt: localIso(0, 10), durationSeconds: 3600,
    note: EVIL, tags: [EVIL, 'Theorie'], rating: 3, tasks: [task, { ...task, id: 't2' }]
  });
  return {
    version: 2,
    settings: {
      name: EVIL, dailyGoalMinutes: 240, weeklyGoals: { math: 600 }, timezoneOffset: EVIL,
      phases: { p1Start: EVIL, p1End: '2099-01-01' }, language: 'de', theme: 'dark'
    },
    subjects: [
      { id: 'math', name: EVIL, colorHex: EVIL_COLOR, color: EVIL_COLOR, examDate: todayStr(),
        pdfs: [{ name: EVIL, dataUrl: 'javascript:window.__xss=1' }] },
      { id: EVIL_ID, name: EVIL, colorHex: EVIL_COLOR, examDate: EVIL, pdfs: [] }
    ],
    archivedSubjects: [{ id: 'old', name: EVIL, colorHex: EVIL_COLOR }],
    sessions: [session('s1', 'math'), session(EVIL_ID, EVIL_ID), session('s3', 'old')],
    errorLog: [{
      id: EVIL_ID, subjectId: 'math', topic: EVIL, description: `${EVIL}\nline2`, resolution: `${EVIL}\nx`,
      category: EVIL, createdAt: now, reviewedAt: [now], repeated: EVIL
    }],
    mocks: [{
      id: EVIL_ID, subjectId: 'math', date: now, score: EVIL, maxScore: EVIL, note: EVIL,
      pdfAttachment: { name: EVIL, dataUrl: 'javascript:window.__xss=1' }
    }],
    todos: [
      { id: EVIL_ID, title: EVIL, note: EVIL, subjectId: 'math', priority: EVIL, dueDate: '2020-01-01', done: false, createdAt: now },
      { id: 't-today', title: EVIL, note: EVIL, subjectId: EVIL_ID, priority: 'high', dueDate: todayStr(), done: false, createdAt: now }
    ],
    scheduleBlocks: [
      { id: EVIL_ID, subjectId: 'math', label: EVIL, startTime: '09:00', endTime: '11:00', day: 'monday', locked: false },
      { id: 'b2', subjectId: EVIL_ID, label: EVIL, startTime: '13:00', endTime: '14:00', date: todayStr(), locked: false }
    ],
    schedulePrefs: { source: 'ics-url', icsUrl: 'https://calendar.example/x.ics', lastSyncedAt: now, eventCount: EVIL, lastError: null },
    materials: [],
    weeklyReviews: [],
    achievements: {}
  };
}

const SKELETON = `
  <div id="app">
    <header><div id="topbar-countdowns"></div><span id="sync-dot"></span>
      <div id="user-avatar"><span id="user-initial"></span></div></header>
    <div id="offline-banner"></div>
    <nav id="sidebar-nav"></nav><div id="phase-pill"><span class="phase-label"></span></div>
    <button id="fab-quick-capture"></button><div id="sidebar-streak"></div><div id="sidebar-today"></div>
    <main id="main"><div id="view-root"></div></main>
    <nav id="mobile-tabs"></nav>
    <div id="session-widget"></div>
  </div>
  <div id="toast-stack"></div>
  <div id="modal-root"></div>
  <canvas id="confetti"></canvas>`;

function assertNoInjection() {
  const injected = document.querySelectorAll('[id^="pwn"]');
  expect([...injected].map(e => e.outerHTML)).toEqual([]);
  const handlers = [...document.querySelectorAll('*')].filter(el =>
    [...el.attributes].some(a => /^on/i.test(a.name)));
  expect(handlers.map(e => e.outerHTML.slice(0, 120))).toEqual([]);
  const jsUrls = [...document.querySelectorAll('[src],[href]')].filter(el =>
    /^\s*javascript:/i.test(el.getAttribute('src') || el.getAttribute('href') || ''));
  expect(jsUrls.length).toBe(0);
  // Payload colour must never reach a style attribute
  const styled = [...document.querySelectorAll('[style]')].filter(el => /javascript:/i.test(el.getAttribute('style')));
  expect(styled.length).toBe(0);
  expect(window.__xss).toBeUndefined();
}

const CLICK_TARGETS = [
  '.session-item', '.session-row', '.error-list-item', '.mock-item', '[data-mock-pdf]',
  '[data-edit-subject]', '[data-pdf-open]', '.countdown-pill', '.schedule-block', '.dash-todo-item',
  '.todo-item .todo-body', '[data-todo-menu]', '[data-start-subject]', '.heatmap-cell'
];

function clickAll(root = document) {
  for (const sel of CLICK_TARGETS) {
    root.querySelectorAll(sel).forEach(el => el.dispatchEvent(new MouseEvent('click', { bubbles: true })));
  }
}

let mod;
const uncaught = [];
const onError = e => uncaught.push(e.error || e.message);

beforeAll(async () => {
  window.lucide = { createIcons() {} };
  window.Chart = class { constructor() {} destroy() {} update() {} };
  globalThis.Chart = window.Chart;
  window.matchMedia ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
  window.scrollTo = () => {};
  Element.prototype.scrollIntoView ??= function () {};
  HTMLCanvasElement.prototype.getContext = () => null;

  mod = {
    State: (await import('../../js/state.js')).State,
    Storage: (await import('../../js/storage.js')).Storage,
    ScheduleSync: await import('../../js/scheduleSync.js'),
    util: await import('../../js/util.js'),
    Modal: (await import('../../js/components/modal.js')).Modal,
    Toast: (await import('../../js/components/toast.js')).Toast,
    TopBar: (await import('../../js/components/topbar.js')).TopBar,
    SessionTracker: (await import('../../js/components/sessionTracker.js')).SessionTracker,
    FocusMode: (await import('../../js/components/focusMode.js')).FocusMode,
    CommandPalette: (await import('../../js/components/commandPalette.js')).CommandPalette,
    QuickCapture: (await import('../../js/components/quickCapture.js')).QuickCapture,
    Router: (await import('../../js/router.js')).Router,
    views: {
      dashboard: (await import('../../js/views/dashboard.js')).renderDashboard,
      schedule: (await import('../../js/views/schedule.js')).renderSchedule,
      sessions: (await import('../../js/views/sessions.js')).renderSessions,
      todos: (await import('../../js/views/todos.js')).renderTodos,
      statistics: (await import('../../js/views/statistics.js')).renderStatistics,
      errors: (await import('../../js/views/errors.js')).renderErrors,
      mocks: (await import('../../js/views/mocks.js')).renderMocks,
      settings: (await import('../../js/views/settings.js')).renderSettings,
      materials: (await import('../../js/views/materials.js')).renderMaterials
    }
  };
});

beforeEach(() => {
  delete window.__xss;
  uncaught.length = 0;
  window.addEventListener('error', onError);
  document.body.innerHTML = SKELETON;
  localStorage.clear();
  const { State, Storage, ScheduleSync, util } = mod;
  Storage.setUserId(UID);
  State.setUserId(UID);
  const st = evilState();
  State.init(st);
  util.setPhases(st.settings.phases);
  util.applySubjectColors(st.subjects);
  ScheduleSync.setUserId(UID);
  ScheduleSync.saveCache([
    { id: EVIL_ID, title: EVIL, location: EVIL, description: EVIL, startsAt: localIso(0, 10), endsAt: localIso(0, 12) },
    { id: 'ev2', title: EVIL, location: EVIL, description: EVIL, startsAt: localIso(0, 14), endsAt: localIso(0, 15) }
  ], new Date().toISOString());
});

afterEach(() => {
  window.removeEventListener('error', onError);
  mod.Modal.closeAll();
});

describe('XSS: views render hostile data as text', () => {
  for (const name of ['dashboard', 'schedule', 'sessions', 'todos', 'statistics', 'errors', 'mocks', 'settings', 'materials']) {
    it(`${name}: no injected elements/handlers (incl. detail modals)`, async () => {
      if (name === 'materials') mod.State.init({ ...mod.State.get(), materials: [
        { id: EVIL_ID, subjectId: 'math', kind: 'task', title: EVIL, note: EVIL, dueDate: todayStr(),
          pdfAttachment: { name: EVIL, dataUrl: 'javascript:window.__xss=1' }, createdAt: new Date().toISOString() }
      ] });
      const root = document.getElementById('view-root');
      mod.views[name](root);
      assertNoInjection();
      // payload must still be visible as text (escaping, not stripping)
      if (!['statistics'].includes(name)) expect(document.body.textContent).toContain('id=pwn1');
      clickAll(root);
      await new Promise(r => setTimeout(r, 0));
      clickAll(document.getElementById('modal-root'));
      await new Promise(r => setTimeout(r, 0));
      assertNoInjection();
      expect(uncaught).toEqual([]);
    });
  }

  it('errors: detail pane and edit modal escape all fields', async () => {
    const root = document.getElementById('view-root');
    mod.views.errors(root);
    root.querySelector('.error-list-item').click();
    expect(root.querySelector('.detail-topic').textContent).toContain('<img');
    root.querySelectorAll('button').forEach(b => { if (/bearbeiten/i.test(b.textContent)) b.click(); });
    assertNoInjection();
  });

  it('sessions: edit mode (textarea/inputs) escapes values', () => {
    const root = document.getElementById('view-root');
    mod.views.sessions(root);
    root.querySelector('.session-row')?.click();
    document.querySelector('#detail-edit')?.click();
    expect(document.querySelector('#edit-note')?.value).toBe(EVIL);
    expect(document.querySelector('.task-title-input')?.value).toBe(EVIL);
    assertNoInjection();
  });

  it('schedule: ICS detail + subject modal and block modal escape ICS/block data', () => {
    const root = document.getElementById('view-root');
    mod.views.schedule(root);
    expect(root.querySelectorAll('.ics-sync').length).toBeGreaterThan(0);
    root.querySelectorAll('.schedule-block').forEach(b => b.click());
    document.querySelector('#ics-d-map')?.click();
    assertNoInjection();
  });

  it('mocks: PDF preview rejects javascript: URLs instead of building an iframe', () => {
    const root = document.getElementById('view-root');
    mod.views.mocks(root);
    root.querySelector('[data-mock-pdf]')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(document.querySelectorAll('iframe').length).toBe(0);
    assertNoInjection();
  });
});

describe('XSS: components', () => {
  it('topbar countdowns and subject detail modal', () => {
    mod.TopBar._renderCountdowns();
    mod.TopBar._showSubjectDetail('math');
    mod.TopBar._showSubjectDetail(EVIL_ID);
    assertNoInjection();
  });

  it('session widget, stop modal and focus mode', () => {
    const active = {
      id: 'act', subjectId: 'math', status: 'running', startedAt: localIso(0, 9), note: EVIL,
      tasks: [{ id: EVIL_ID, title: EVIL, status: 'active', durationSeconds: 5, activeStartedAt: new Date().toISOString(), segments: [] },
              { id: 'done1', title: EVIL, status: 'done', durationSeconds: 5, segments: [] }]
    };
    localStorage.setItem(`learn.active_session:${UID}`, JSON.stringify(active));
    mod.SessionTracker.init();
    assertNoInjection();
    mod.FocusMode.open();
    expect(document.querySelector('.focus-note')?.value).toBe(EVIL);
    assertNoInjection();
    mod.FocusMode.close();
    mod.SessionTracker.stop();
    expect(document.querySelector('#stop-note')?.value).toBe(EVIL);
    assertNoInjection();
    mod.SessionTracker._session = null;
    mod.SessionTracker.openNewSession('math');
    assertNoInjection();
    localStorage.removeItem(`learn.active_session:${UID}`);
    mod.SessionTracker._session = null;
  });

  it('command palette (subject labels + search query) and quick capture', () => {
    mod.CommandPalette.open();
    mod.CommandPalette._filter('');
    assertNoInjection();
    mod.CommandPalette._filter(EVIL);
    expect(document.body.textContent).toContain('id=pwn1');
    assertNoInjection();
    mod.CommandPalette.close();
    mod.QuickCapture.open('error');
    assertNoInjection();
  });

  it('router error page escapes route name and error message', () => {
    mod.Router.register('boom', () => { throw new Error(EVIL); });
    window.location.hash = 'boom';
    mod.Router._handle(true);
    expect(document.getElementById('view-root').textContent).toContain('id=pwn1');
    assertNoInjection();
  });

  it('Modal title and Toast texts are plain text', () => {
    mod.Modal.open({ title: '<b id=pwn9>x</b>', body: '' });
    mod.Toast.error('<b id=pwn10>t</b>', '<i id=pwn11>m</i>');
    expect(document.querySelector('.modal-title').textContent).toBe('<b id=pwn9>x</b>');
    assertNoInjection();
  });
});

describe('escaping helpers', () => {
  it('escapeHtml/safeColor/subjectVar neutralise payloads', () => {
    const { escapeHtml, safeColor, subjectVar } = mod.util;
    expect(escapeHtml(`<a href="x" onclick='y'>\``)).toBe('&lt;a href=&quot;x&quot; onclick=&#39;y&#39;&gt;&#96;');
    expect(safeColor(EVIL_COLOR)).toBe('#8B5CF6');
    expect(safeColor('#10b981')).toBe('#10b981');
    expect(subjectVar(EVIL_ID)).toBe('var(--subject-none)');
    expect(subjectVar('math')).toBe('var(--subject-math)');
  });
});
