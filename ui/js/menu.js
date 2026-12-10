/* Menu: a small plate of choices that opens under a key (the task chooser on a row, "If the name is taken").
   Arrow keys move, Enter or Space picks, Esc or a click elsewhere closes. One menu at a time. */
'use strict';
(() => {
  let open = null;   // { el, anchor, onPick, onClose, spring }

  function close(restoreFocus = true) {
    if (!open) return;
    const { el, anchor, spring, onClose } = open;
    open = null;
    anchor.setAttribute('aria-expanded', 'false');
    spring.to(0, 'snappy');
    spring.done().then(() => el.remove());
    el.style.pointerEvents = 'none';
    if (restoreFocus && anchor.isConnected) anchor.focus({ preventScroll: true });
    onClose?.();
  }

  /** Opens a menu under `anchor`. items: [{value, label, icon?}]. Calls onPick(value) with the chosen one. */
  function show(anchor, { items, value, onPick, onClose, label }) {
    if (open?.anchor === anchor) { close(); return; }
    close(false);
    const el = U.el(`<div class="menu" role="menu" aria-label="${U.esc(label || '')}">${items.map((it) =>
      `<button class="menu-item" role="menuitemradio" aria-checked="${it.value === value}" data-v="${U.esc(JSON.stringify(it.value))}">
        ${it.icon ? Icons[it.icon] : ''}<span>${U.esc(it.label)}</span>${it.value === value ? Icons.check.replace('class="i"', 'class="i tick"') : ''}</button>`).join('')}</div>`);
    document.body.appendChild(el);

    // Place it under the anchor's left edge, or above when there's no room below.
    const a = anchor.getBoundingClientRect();
    const h = el.offsetHeight;
    const w = el.offsetWidth;
    const below = a.bottom + 6 + h < innerHeight - 8;
    el.style.left = `${Math.max(8, Math.min(a.left - 4, innerWidth - w - 8))}px`;
    el.style.top = `${below ? a.bottom + 6 : a.top - 6 - h}px`;
    el.style.transformOrigin = below ? '20% 0' : '20% 100%';

    const spring = Motion.value(0).on((p) => {
      el.style.opacity = Math.min(1, p * 1.6);
      el.style.transform = `translateY(${(1 - p) * (below ? -4 : 4)}px) scale(${0.97 + 0.03 * p})`;
    });
    spring.to(1, 'snappy');
    open = { el, anchor, onPick, onClose, spring };
    anchor.setAttribute('aria-expanded', 'true');
    (el.querySelector('[aria-checked="true"]') || el.querySelector('.menu-item')).focus({ preventScroll: true });

    el.addEventListener('click', (e) => {
      const b = e.target.closest('.menu-item');
      if (!b) return;
      const pick = open?.onPick;
      close();
      pick?.(JSON.parse(b.dataset.v));
    });
    el.addEventListener('keydown', (e) => {
      const keys = [...el.querySelectorAll('.menu-item')];
      const i = keys.indexOf(document.activeElement);
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        keys[(i + (e.key === 'ArrowDown' ? 1 : keys.length - 1)) % keys.length].focus();
      } else if (e.key === 'Home' || e.key === 'End') {
        e.preventDefault();
        keys[e.key === 'Home' ? 0 : keys.length - 1].focus();
      } else if (e.key === 'Escape' || e.key === 'Tab') {
        e.preventDefault();
        e.stopPropagation();
        close();
      }
    });
  }

  addEventListener('pointerdown', (e) => {
    if (open && !open.el.contains(e.target) && !open.anchor.contains(e.target)) close(false);
  }, true);
  addEventListener('resize', () => close(false));
  addEventListener('blur', () => close(false));
  addEventListener('scroll', (e) => { if (open && !open.el.contains(e.target)) close(false); }, true);

  window.Menu = { show, close, get isOpen() { return !!open; } };
})();
