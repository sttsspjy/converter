/* Icons: 16 px grid, 1.5 px stroke, round caps and joins, no fills except the play triangle and the grip dots.
   Each entry is a complete <svg class="i"> string, so templates can drop them in as they are. Other files may add
   their own at runtime (Icons.wipe = '…'). */
'use strict';
(() => {
  const svg = (body) => `<svg class="i" viewBox="0 0 16 16" aria-hidden="true">${body}</svg>`;
  const FOLDER = '<path d="M2.5 4.25h3.6l1.4 1.5h6v6.75a.75.75 0 0 1-.75.75H3.25a.75.75 0 0 1-.75-.75z"/>';

  window.Icons = {
    plus: svg('<path d="M8 3.5v9M3.5 8h9"/>'),
    folder: svg(FOLDER),
    album: svg(FOLDER + '<path d="M7.5 11.25V8.5l3-.75v2.75"/><circle cx="6.75" cy="11.25" r=".75"/><circle cx="9.75" cy="10.5" r=".75"/>'),
    reveal: svg(FOLDER + '<path d="M6.5 10.5l3-3M7 7.5h2.5V10"/>'),
    file: svg('<path d="M4.25 2.5h4.5l3 3v7.25a.75.75 0 0 1-.75.75h-6.75a.75.75 0 0 1-.75-.75v-9.5a.75.75 0 0 1 .75-.75z"/><path d="M8.5 2.75V5.75h3"/>'),
    video: svg('<rect x="2" y="3.5" width="12" height="9" rx="1.75"/><path d="M6.75 6.1v3.8L10 8z"/>'),
    gif: svg('<rect x="2" y="5.5" width="9.5" height="8" rx="1.5"/><path d="M5 5.5V4a1.5 1.5 0 0 1 1.5-1.5h6A1.5 1.5 0 0 1 14 4v5.5a1.5 1.5 0 0 1-1.5 1.5h-1"/>'),
    audio: svg('<path d="M6 11.5V4.25l7-1.5V10"/><circle cx="4.5" cy="11.5" r="1.5"/><circle cx="11.5" cy="10" r="1.5"/>'),
    image: svg('<rect x="2" y="3" width="12" height="10" rx="1.75"/><circle cx="6" cy="6.5" r="1"/><path d="M3 12l3.5-3.5 2.5 2.5 2-2 2.5 2.5"/>'),
    x: svg('<path d="M4.5 4.5l7 7M11.5 4.5l-7 7"/>'),
    trim: svg('<circle cx="4.5" cy="4.5" r="1.75"/><circle cx="4.5" cy="11.5" r="1.75"/><path d="M6 5.6l7 5.4M6 10.4l7-5.4"/>'),
    stop: svg('<rect x="4.5" y="4.5" width="7" height="7" rx="1.25"/>'),
    unqueue: svg('<circle cx="8" cy="8" r="5.5"/><path d="M5.75 8h4.5"/>'),
    retry: svg('<path d="M3 8a5 5 0 1 0 1.5-3.5M3 2.5V5h2.5"/>'),
    compare: svg('<rect x="2" y="3" width="12" height="10" rx="1.75"/><path d="M8 1.5v13"/><path d="M4.5 10.5l2-2.5M9.5 10.5l3-4" opacity=".6"/>'),
    copy: svg('<rect x="5.25" y="5.25" width="8.25" height="8.25" rx="1.5"/><path d="M10.75 5.25V4A1.5 1.5 0 0 0 9.25 2.5H4A1.5 1.5 0 0 0 2.5 4v5.25a1.5 1.5 0 0 0 1.5 1.5h1.25"/>'),
    chev: svg('<path d="M4 6l4 4 4-4"/>'),
    chevR: svg('<path d="M6 4l4 4-4 4"/>'),
    wipe: svg('<path d="M6 5L3 8l3 3M10 5l3 3-3 3"/>'),
    back: svg('<path d="M10 4L6 8l4 4"/>'),
    fwd: svg('<path d="M6 4l4 4-4 4"/>'),
    play: svg('<path d="M5 3.5v9l7.5-4.5z" fill="currentColor" stroke="none"/>'),
    update: svg('<path d="M8 2.5v8M4.75 7.25L8 10.5l3.25-3.25M3 13.5h10"/>'),
    check: svg('<path d="M3.5 8.5l3 3 6-7"/>'),
    cpu: svg('<rect x="4" y="4" width="8" height="8" rx="1.5"/><path d="M6.5 2v2M9.5 2v2M6.5 12v2M9.5 12v2M2 6.5h2M2 9.5h2M12 6.5h2M12 9.5h2"/>'),
    alert: svg('<circle cx="8" cy="8" r="5.75"/><path d="M8 5v3.5"/><circle cx="8" cy="11" r=".4" fill="currentColor"/>'),
    grip: '<svg class="grip-i" viewBox="0 0 12 22" aria-hidden="true"><circle cx="3.5" cy="6" r="1.25"/><circle cx="8.5" cy="6" r="1.25"/><circle cx="3.5" cy="11" r="1.25"/><circle cx="8.5" cy="11" r="1.25"/><circle cx="3.5" cy="16" r="1.25"/><circle cx="8.5" cy="16" r="1.25"/></svg>',
  };
})();
