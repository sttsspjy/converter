/* Drag to reorder. Ready and queued rows can be picked up by the grip or anywhere on the row (after a few pixels of
   travel). The row lifts and follows the pointer 1:1; the others slide to open a slot. Slots only open next to rows
   that can move: running and finished rows stay put and the slot skips over them. Group lines stay whole: a group's
   own rows reorder only within it, and other rows drop only at a group's edges. A multi-selection travels as a
   stack with a count (rows from different groups can't travel together; the row under the pointer goes alone). Dropping springs the row into its slot with the velocity it was released at, then
   api.reorder() gets the new order. Esc springs everything back. */
'use strict';
(() => {
  const THRESHOLD = 5;      // px of travel before a press becomes a drag
  const EDGE = 44;          // px from the queue's top or bottom edge where it scrolls by itself
  let ctx;                  // { list, scroller, rows, selected, select, arrange }
  let press = null;         // pointer down on a movable row, not yet a drag
  let drag = null;
  let droppedAt = -1e9;

  // Each list item gets its own springs: a vertical offset and (for the lifted row) a scale.
  const springs = new WeakMap();
  function sp(el) {
    let s = springs.get(el);
    if (!s) {
      s = { y: Motion.value(0), k: Motion.value(1) };
      const apply = () => {
        const y = s.y.x;
        const k = s.k.x;
        el.style.transform = y || k !== 1 ? `translateY(${y.toFixed(2)}px)${k !== 1 ? ` scale(${k.toFixed(4)})` : ''}` : '';
      };
      s.y.on(apply);
      s.k.on(apply);
      springs.set(el, s);
    }
    return s;
  }

  const isRow = (n) => !!n && n.classList.contains('row');
  const isMovable = (n) => isRow(n) && Model.canMove(Model.job(n.dataset.id) || {});
  const geo = (n) => drag.geo.get(n);

  function onDown(e) {
    if (e.button !== 0 || drag) return;
    const el = e.target.closest('.row');
    if (!el || e.target.closest('button, .log-wrap, input') || !isMovable(el)) return;
    press = { el, x: e.clientX, y: e.clientY, id: e.pointerId };
  }

  function onMove(e) {
    if (press && !drag) {
      if (e.pointerId !== press.id) return;
      if (Math.abs(e.clientY - press.y) < THRESHOLD) return;
      begin(e);
    }
    if (!drag) return;
    drag.lastY = e.clientY;
    drag.tracker.add(e.clientX, e.clientY);
    follow(e.clientY);
  }

  function onUp() {
    press = null;
    if (drag) end(true);
  }

  function begin(e) {
    const { el } = press;
    press = null;
    const id = el.dataset.id;
    const items = [...ctx.list.children].filter((n) => !n.classList.contains('leaving') && !n.classList.contains('ghost'));
    const groupOf = new Map();       // row id → the group line it sits under
    for (const n of items) if (n.classList.contains('group')) for (const m of n._members || []) groupOf.set(m, n);
    const home = groupOf.get(id) || null;
    const picked = ctx.selected();
    const stack = picked.length > 1 && picked.includes(id) &&
      picked.every((x) => isMovable(ctx.rows.get(x)?.el || el) && (groupOf.get(x) || null) === home);
    if (!stack) ctx.select([id], { focus: false });
    const ids = stack ? picked : [id];

    const g = new Map(items.map((n) => [n, { top: n.offsetTop, h: n.offsetHeight }]));
    const dragged = ids.map((x) => ctx.rows.get(x).el);
    const listTop = ctx.list.getBoundingClientRect().top;
    const remaining = items.filter((n) => !dragged.includes(n));
    drag = {
      primary: el, dragged, items, geo: g, groupOf, home, remaining,
      origin: items.slice(0, items.indexOf(dragged[0])).filter((n) => !dragged.includes(n)).length,
      H: dragged.reduce((a, n) => a + g.get(n).h, 0),
      base: g.get(items[0]).top,
      grab: e.clientY - listTop - g.get(el).top,
      slot: -1, lastY: e.clientY, tracker: Motion.tracker(), raf: 0,
    };
    drag.tracker.add(e.clientX, e.clientY);
    try { el.setPointerCapture(e.pointerId); } catch { /* the pointer may already be gone */ }

    ctx.scroller.classList.add('reordering');
    document.body.style.cursor = 'grabbing';
    el.classList.add('lifted');
    sp(el).k.to(1.02, 'snappy');
    dragged.filter((n) => n !== el).forEach((n) => n.classList.add('stacked'));
    if (dragged.length > 1) el.appendChild(U.el(`<span class="stack-n" aria-hidden="true">${dragged.length}</span>`));
    follow(e.clientY);
    drag.raf = requestAnimationFrame(autoScroll);
  }

  /** The lifted row follows the pointer; a stack gathers under it; the slot moves to the nearest allowed place. */
  function follow(clientY) {
    const top = clientY - ctx.list.getBoundingClientRect().top - drag.grab;
    const { primary } = drag;
    sp(primary).y.follow(top - geo(primary).top);
    let depth = 0;
    for (const n of drag.dragged) {
      if (n === primary) continue;
      depth++;
      sp(n).y.to(top - geo(n).top + Math.min(depth, 3) * 4, 'snappy');
      sp(n).k.to(0.98, 'snappy');
    }
    const slot = nearestSlot(top + geo(primary).h / 2);
    if (slot !== drag.slot) { drag.slot = slot; openSlot(); }
  }

  function nearestSlot(center) {
    const R = drag.remaining;
    const hp = geo(drag.primary).h;
    let best = drag.slot;
    let bestD = Infinity;
    let y = drag.base;
    for (let s = 0; s <= R.length; s++) {
      if (allowed(s)) {
        const d = Math.abs(y + hp / 2 - center);
        if (d < bestD) { bestD = d; best = s; }
      }
      if (s < R.length) y += geo(R[s]).h;
    }
    return best;
  }

  /** May the dragged rows go in slot s (before remaining[s])? A group's own rows only between its line and its end;
      other rows anywhere but inside a group. The slot also needs a movable row beside it (looking past group lines),
      and where the rows came from is always allowed. */
  function allowed(s) {
    if (s === drag.origin) return true;
    const R = drag.remaining;
    const prev = R[s - 1];
    const next = R[s];
    const groupOf = (n) => (!n ? null : n.classList.contains('group') ? n : drag.groupOf.get(n.dataset.id) || null);
    if (drag.home) {
      if (groupOf(prev) !== drag.home) return false;
      return isMovable(prev) || (groupOf(next) === drag.home && isMovable(next));
    }
    if (isRow(next) && groupOf(next) && groupOf(prev) === groupOf(next)) return false;
    let a = s - 1;
    while (a >= 0 && !isRow(R[a])) a--;
    let b = s;
    while (b < R.length && !isRow(R[b])) b++;
    return (a >= 0 && isMovable(R[a])) || (b < R.length && isMovable(R[b]));
  }

  /** Everything after the slot moves down by the dragged rows' height; everything before closes up. */
  function openSlot() {
    let y = drag.base;
    drag.remaining.forEach((n, i) => {
      if (i === drag.slot) y += drag.H;
      sp(n).y.to(y - geo(n).top, 'smooth');
      y += geo(n).h;
    });
  }

  function autoScroll() {
    if (!drag) return;
    const sc = ctx.scroller;
    const r = sc.getBoundingClientRect();
    const y = drag.lastY;
    let v = 0;
    if (y < r.top + EDGE) v = -Math.ceil(((r.top + EDGE - y) / EDGE) * 14);
    else if (y > r.bottom - EDGE) v = Math.ceil(((y - (r.bottom - EDGE)) / EDGE) * 14);
    if (v) {
      const before = sc.scrollTop;
      sc.scrollTop += v;
      if (sc.scrollTop !== before) follow(y);
    }
    drag.raf = requestAnimationFrame(autoScroll);
  }

  function release() {
    const d = drag;
    drag = null;
    cancelAnimationFrame(d.raf);
    droppedAt = performance.now();
    ctx.scroller.classList.remove('reordering');
    document.body.style.cursor = '';
    d.primary.querySelector('.stack-n')?.remove();
    for (const n of d.dragged) { n.classList.remove('stacked'); sp(n).k.to(1, 'snappy'); }
    return d;
  }

  /** The lifted row keeps its shadow until it has landed. */
  function land(el) {
    sp(el).y.done().then(() => { if (drag?.primary !== el) el.classList.remove('lifted'); });
  }

  /** commit: drop into the slot. Otherwise spring everything home. */
  function end(commit, instant = false) {
    const d = release();
    const R = d.remaining;
    const order = [...R.slice(0, d.slot), ...d.dragged, ...R.slice(d.slot)];
    const ids = order.filter((n) => n.classList.contains('row')).map((n) => n.dataset.id);
    const S = Model.S;
    if (!commit || d.slot < 0 || ids.join() === S.order.join()) {
      for (const n of d.items) {
        if (instant) sp(n).y.set(0); else sp(n).y.to(0, 'smooth');
      }
      land(d.primary);
      return;
    }
    const v = d.tracker.velocity().y;
    const visual = new Map(d.items.map((n) => [n, d.geo.get(n).top + sp(n).y.x]));
    d.items.forEach((n) => sp(n).y.set(0));
    S.order = ids;
    S.pendingOrder = { ids, until: Date.now() + 2000 };
    Model.call('reorder', ids);
    ctx.arrange();
    for (const n of d.items) {
      if (!n.isConnected) continue;
      const from = visual.get(n) - n.offsetTop;
      if (Math.abs(from) > 0.5) sp(n).y.follow(from, n === d.primary ? v : 0).to(0, 'smooth');
    }
    land(d.primary);
  }

  function init(c) {
    ctx = c;
    ctx.list.addEventListener('pointerdown', onDown);
    addEventListener('pointermove', onMove);
    addEventListener('pointerup', onUp);
    addEventListener('pointercancel', () => { press = null; if (drag) end(false); });
    addEventListener('keydown', (e) => {
      if (drag && e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); end(false); }
    }, true);
  }

  window.Reorder = {
    init,
    get active() { return !!drag; },
    /** The list changed under the drag (files added or removed): put everything back at once. */
    cancel() { if (drag) end(false, true); },
    justDropped: () => performance.now() - droppedAt < 250,
  };
})();
