// Runs in the Toggl web app's own pages, in the main window. Tells the shell which theme colours
// the app uses (so the panels match it) and where the user is (so reopening the window returns
// there after the page was unloaded). It never touches the timer.
(() => {
  if (window.top !== window || window.__togglDesktopPage) return;
  window.__togglDesktopPage = true;

  const send = (message) => {
    try { window.ipc.postMessage(JSON.stringify(message)); } catch (_) { /* shell not attached */ }
  };
  // Keys the panels understand -> the web app's theme tokens.
  const THEME_TOKENS = {
    background: 'background-regular', hover: 'background-hover', text: 'ui-regular',
    muted: 'ui_050-regular', faint: 'ui_060-regular', stroke: 'stroke_primary-regular',
    stroke2: 'stroke_secondary-regular', accent: 'accent-regular', accentHover: 'accent-hover',
    stop: 'orange-regular', stopHover: 'orange-hover', onAccent: 'ui_000-regular', error: 'error-regular',
    success: 'success-regular', navBackground: 'sidenav_bg-regular', navText: 'sidenav_fg-regular',
    navSelectedBackground: 'sidenav_selected_bg-regular', navSelectedText: 'sidenav_selected_fg-regular',
  };
  let reportedTheme = '';
  let reportedAddress = '';

  function report() {
    if (location.hostname === 'track.toggl.com' && location.href !== reportedAddress) {
      reportedAddress = location.href;
      send({ type: 'location', href: reportedAddress });
    }
    if (!document.body) return;
    const styles = getComputedStyle(document.body);
    const theme = {};
    for (const [key, token] of Object.entries(THEME_TOKENS)) {
      const value = styles.getPropertyValue(`--theme-colors-${token}`).trim();
      if (value) theme[key] = value;
    }
    if (!theme.background) return; // the app has not rendered yet
    const serialized = JSON.stringify(theme);
    if (serialized !== reportedTheme) {
      reportedTheme = serialized;
      send({ type: 'theme', theme });
    }
  }

  window.addEventListener('load', report);
  setInterval(report, 2000);
})();
