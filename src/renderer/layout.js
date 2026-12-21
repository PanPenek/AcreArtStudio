/* layout.js — which layout the UI wears: 'v4' (2026-12-21) or 'classic' (V3.9 and earlier).
 *
 * Loaded from <head> next to theme.js and for the same reason: v4.css and v4.js both key off
 * <html data-ui>, so the attribute has to exist before the first paint. settings.ui.layout is
 * the authority; the localStorage value is only its mirror.
 *
 * Unlike a theme, a layout cannot be swapped in place: v4.js moves the panes' own controls
 * into new places once, before app.js wires them. Switching therefore reloads the window
 * (see pickLayout in app.js).
 */
window.Layout = (function () {
  const KEY = 'ala.layout';
  const DEFAULT = 'v4';
  const known = (id) => id === 'v4' || id === 'classic';

  function remembered() {
    try { const v = localStorage.getItem(KEY); return known(v) ? v : null; } catch { return null; }
  }
  /** Remember a layout for the next load. The page on screen keeps the one it was built with. */
  function remember(id) {
    try { localStorage.setItem(KEY, known(id) ? id : DEFAULT); } catch { /* private mode */ }
  }

  const current = remembered() || DEFAULT;
  document.documentElement.setAttribute('data-ui', current);
  return { DEFAULT, known, remember, remembered, current: () => current };
})();
