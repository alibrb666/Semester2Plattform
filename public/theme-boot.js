// Theme bootstrap — runs BEFORE paint to prevent a flash of the wrong theme.
// External file (not inline) so the Content-Security-Policy can forbid inline scripts.
(function () {
  try {
    var uid = null;
    for (var i = 0; i < localStorage.length; i++) {
      var k = localStorage.key(i);
      if (k && /^sb-.+-auth-token$/.test(k)) {
        var s = JSON.parse(localStorage.getItem(k) || 'null');
        uid = (s && s.user && s.user.id) || null;
        break;
      }
    }
    var raw = uid ? localStorage.getItem('learn.v1:' + uid) : null;
    var stored = raw ? JSON.parse(raw) : null;
    var theme = (stored && stored.settings && stored.settings.theme) || 'dark';
    if (theme !== 'light' && theme !== 'dark') theme = 'dark';
    document.documentElement.setAttribute('data-theme', theme);
    if (stored && stored.settings && stored.settings.sidebarCollapsed) document.documentElement.dataset.sidebar = 'collapsed';
  } catch (_) {}
})();
