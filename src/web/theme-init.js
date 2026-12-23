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
    // Store main/line independently of brightness and apply to both html and body. Default missing or unknown values to main.
    var style = 'main';
    try { if (localStorage.getItem(STYLE_KEY) === 'line') style = 'line'; } catch (e) { /* Storage blocked. */ }
    document.documentElement.dataset.uiStyle = style;
    if (document.body) document.body.dataset.uiStyle = style;
    // Always apply conversation color style and strength, defaulting to header and medium. bridge.ts saves JSON under CONV_COLOR_KEY.
    var convStyle = 'header';
    var convStrength = 'medium';
    try {
      var saved = JSON.parse(localStorage.getItem(CONV_COLOR_KEY) || 'null');
      // This file ships unbundled, so keep the allowlist in bridge.ts for startup validation. Accept only short lowercase strings here.
      if (saved && typeof saved.style === 'string' && /^[a-z]{1,16}$/.test(saved.style)) convStyle = saved.style;
      if (saved && typeof saved.strength === 'string' && /^[a-z]{1,16}$/.test(saved.strength)) convStrength = saved.strength;
    } catch (e) { /* Storage blocked or value corrupt. */ }
    document.documentElement.dataset.convColorStyle = convStyle;
    document.documentElement.dataset.convColorStrength = convStrength;
  }
  apply();
  document.addEventListener('DOMContentLoaded', apply);
  query.addEventListener('change', function () { if (preference() === 'system') apply(); });
})();
