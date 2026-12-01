// Non-modal location information: opening it never changes the page's layout.
(() => {
  'use strict';
  const EDGE_PX = 12, GAP_PX = 8; // viewport clearance and space from the invoking control.
  const PHONE_MAX_PX = 540; // match the setup page's single-column phone breakpoint.
  const trigger = document.getElementById('location-privacy');
  const panel = document.getElementById('location-privacy-panel');
  if (!trigger || !panel) return;
  const native = typeof panel.showPopover === 'function';
  if (native) {
    panel.setAttribute('popover', 'auto'); panel.hidden = false;
    trigger.setAttribute('popovertarget', panel.id);
    trigger.setAttribute('popovertargetaction', 'toggle');
  }
  const isOpen = () => native ? panel.matches(':popover-open') : !panel.hidden;
  function close(focus = false) {
    if (isOpen()) {
      if (native) panel.hidePopover(); else panel.hidden = true;
    }
    trigger.setAttribute('aria-expanded', 'false');
    if (focus) trigger.focus({ preventScroll:true });
  }
  function position() {
    if (!isOpen()) return;
    const anchor = trigger.getBoundingClientRect(), viewport = window.visualViewport;
    const left = (viewport?.offsetLeft || 0) + EDGE_PX, top = (viewport?.offsetTop || 0) + EDGE_PX;
    const right = left + (viewport?.width || innerWidth) - EDGE_PX * 2;
    const bottom = top + (viewport?.height || innerHeight) - EDGE_PX * 2;
    if (anchor.bottom < top || anchor.top > bottom) { close(); return; }
    panel.style.maxHeight = Math.max(0, bottom - top) + 'px';
    panel.style.maxWidth = Math.max(0, right - left) + 'px';
    const bounds = panel.getBoundingClientRect();
    panel.style.left = Math.max(left, Math.min(anchor.left, right - bounds.width)) + 'px';
    const below = anchor.bottom + GAP_PX;
    const above = anchor.top - GAP_PX - bounds.height;
    const y = innerWidth <= PHONE_MAX_PX && above >= top ? above : below + bounds.height <= bottom ? below : above;
    panel.style.top = Math.max(top, Math.min(y, bottom - bounds.height)) + 'px';
  }
  trigger.addEventListener('click', () => {
    if (native) return; // The native invoker toggles without light-dismiss reopening it.
    if (isOpen()) { close(true); return; }
    panel.hidden = false;
    trigger.setAttribute('aria-expanded', 'true');
    position(); panel.focus({ preventScroll:true });
  });
  panel.addEventListener('toggle', event => {
    trigger.setAttribute('aria-expanded', String(event.newState === 'open'));
    if (event.newState === 'open') { position(); panel.focus({ preventScroll:true }); }
    if (event.newState === 'closed' && panel.contains(document.activeElement)) trigger.focus({ preventScroll:true });
  });
  document.getElementById('location-privacy-close').addEventListener('click', () => close(true));
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && isOpen()) { event.preventDefault(); close(true); }
  });
  if (!native) document.addEventListener('pointerdown', event => {
    if (isOpen() && !panel.contains(event.target) && !trigger.contains(event.target)) close();
  });
  window.addEventListener('resize', position);
  window.addEventListener('scroll', position, { capture:true, passive:true });
  window.visualViewport?.addEventListener('resize', position);
  window.visualViewport?.addEventListener('scroll', position);
  window.HomeAirSetup.privacy = { close };
})();
