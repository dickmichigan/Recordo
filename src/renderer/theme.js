'use strict';
/** Applies a session theme to <body>; "done" restarts its flash animation every time. */
function applyTheme(theme) {
  document.body.className = `theme-${theme}`;
  if (theme === 'done') {
    void document.body.offsetWidth; // reflow so the animation restarts
    document.body.classList.add('flash');
  }
}
