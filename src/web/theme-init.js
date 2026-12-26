/* Apply the theme before first paint. This runs first in index.html as CSP blocks inline scripts.
   applyTheme in bridge.ts saves the same key. System mode follows prefers-color-scheme and listens for changes. */
(function () {
  var KEY = 'lair-web-theme';
  var STYLE_KEY = 'lair-web-style';
  var CONV_COLOR_KEY = 'lair-web-conv-color';
  var query = matchMedia('(prefers-color-scheme: dark)');
  function preference() {
    try { var value = localStorage.getItem(KEY); if (value === 'light' || value === 'dark') return value; } catch (e) { /* Storage blocked. */ }
    return 'system';
  }
  function apply() {
    var pref = preference();
    var effective = pref === 'system' ? (query.matches ? 'dark' : 'light') : pref;
    document.documentElement.dataset.theme = effective;
    if (document.body) document.body.dataset.theme = effective;
    // A missing style key means main, including for older clients.
    try { if (localStorage.getItem(STYLE_KEY) === 'line') localStorage.removeItem(STYLE_KEY); } catch (e) { /* Storage blocked. */ }
    document.documentElement.dataset.uiStyle = 'main';
    if (document.body) document.body.dataset.uiStyle = 'main';
    // Always apply conversation color style and strength, defaulting to header and medium. bridge.ts saves JSON under CONV_COLOR_KEY.
    var convStyle = 'header';
    var convStrength = 'medium';
    try {
      var saved = JSON.parse(localStorage.getItem(CONV_COLOR_KEY) || 'null');
      if (saved && saved.style === 'background') convStyle = 'background';
      if (saved && (saved.strength === 'mild' || saved.strength === 'strong')) convStrength = saved.strength;
      if (saved && (saved.style === 'accent' || saved.style === 'gradient')) {
        saved.style = convStyle;
        localStorage.setItem(CONV_COLOR_KEY, JSON.stringify(saved));
      }
    } catch (e) { /* Storage blocked or value corrupt. */ }
    document.documentElement.dataset.convColorStyle = convStyle;
    document.documentElement.dataset.convColorStrength = convStrength;
  }
  apply();
  document.addEventListener('DOMContentLoaded', apply);
  query.addEventListener('change', function () { if (preference() === 'system') apply(); });
})();
