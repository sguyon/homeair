// Your home: selected equipment, monitor names, and help outside the scrollable panel.
window.HomeAirPanel = (() => {
  const EQUIPMENT = [
    ['dehumidifier', 'Dehumidifier', 'drop', 'Home Air uses this choice when suggesting how to dry the room when indoor humidity is high.'],
    ['ac_dry', 'AC dry mode', 'ac', 'Home Air can suggest AC dry mode for high indoor humidity when no dehumidifier is selected.'],
    ['gas', 'Gas stove', 'gas', 'Home Air treats gas cooking as a possible particle source when indoor particle levels rise.'],
  ];
  const PANEL_INSET = 12; // px: keep the panel and its help clear of the viewport edges.
  const PANEL_GAP = 10; // px: space between the Home trigger and the panel.
  const HELP_GAP = 8; // px: space between a row and its help.
  function init(app) {
    const home = document.querySelector('.bar details.custom'), panel = document.getElementById('home-panel');
    if (!home || !panel) return;
    const publicView = !!(app.public && !app.public.error);
    const diagnostics = document.getElementById('home-source-state');
    const profiles = panel.querySelector('.view.profiles');
    panel.querySelectorAll('.home-edit').forEach(link => { link.hidden = publicView; });
    if (!profiles.querySelector('.chip:not([hidden])')) {
      const empty = document.createElement('p'); empty.className = 'home-empty'; empty.textContent = 'No profiles selected.';
      profiles.append(empty);
    }
    profiles.querySelectorAll('.chip').forEach(chip => { chip.tabIndex = 0; chip.setAttribute('role', 'button'); });
    const equipment = document.getElementById('home-equipment');
    equipment.hidden = publicView;
    if (!publicView) {
      const list = equipment.querySelector('.home-equipment-list');
      for (const [key, label, icon, description] of EQUIPMENT) {
        if (key === 'gas' ? app.stove !== 'gas' : !(app.appliances || []).includes(key)) continue;
        const item = document.createElement('li'), badge = document.createElement('button');
        badge.type = 'button'; badge.className = 'chip'; badge.dataset.tip = description;
        badge.innerHTML = '<svg class="i" viewBox="0 0 24 24" aria-hidden="true"><use href="/static/icons/profiles.svg#i-' + icon + '"></use></svg>';
        badge.append(document.createTextNode(label)); item.append(badge); list.append(item);
      }
      if (!list.children.length) {
        const empty = document.createElement('p'); empty.className = 'home-empty'; empty.textContent = 'None selected';
        list.replaceWith(empty);
      }
    }
    const monitors = document.getElementById('home-monitors'), list = monitors.querySelector('.plist');
    const one = document.getElementById('st-one')?.closest('.pr'), outdoor = document.getElementById('st-openair')?.closest('.pr');
    if (one && (app.place.indoor === null || publicView)) diagnostics.append(one);
    if (outdoor && app.place.outdoor === null && !publicView) panel.querySelector('.home-sources .plist').prepend(outdoor);
    if (!publicView) for (const [row, kind] of [[one, 'indoor'], [outdoor, 'outdoor']]) {
      const room = app.place[kind]?.trim();
      if (!row || row.parentElement !== list || !room || [kind, kind + ' monitor'].includes(room.toLowerCase())) continue;
      const words = row.querySelector('.pr-t'), model = words.querySelector('b'), descriptor = words.querySelector('em');
      const name = document.createElement('span'); name.className = 'home-monitor-name';
      name.textContent = room.charAt(0).toUpperCase() + room.slice(1);
      descriptor.replaceChildren(kind.charAt(0).toUpperCase() + kind.slice(1) + ' · ', model);
      words.prepend(name);
    }
    if (!list.children.length) {
      list.hidden = true;
      const empty = document.createElement('p'); empty.className = 'home-empty'; empty.textContent = 'No monitors added.';
      list.before(empty);
    }
    const roads = document.getElementById('around-you'), roadDetails = document.getElementById('nb-road-details');
    if (roads && roadDetails) { roads.classList.add('nb-road-controls'); roads.querySelector('h4').hidden = true; roadDetails.append(roads); }
    const trigger = home.querySelector('summary');
    function fit() {
      if (!home.open) return;
      const viewport = window.visualViewport?.height || innerHeight, anchor = trigger.getBoundingClientRect();
      const above = anchor.top - PANEL_INSET - PANEL_GAP, below = viewport - anchor.bottom - PANEL_INSET - PANEL_GAP;
      const flip = below < panel.scrollHeight && above > below;
      panel.dataset.side = flip ? 'above' : 'below';
      panel.style.setProperty('--home-panel-height', Math.max(1, Math.floor(flip ? above : below)) + 'px');
    }
    const tip = document.createElement('div'); tip.className = 'home-tooltip'; tip.id = 'home-tooltip';
    tip.role = 'tooltip'; tip.hidden = true; document.body.append(tip);
    let owner = null;
    const tipRow = target => target instanceof Element ? target.closest('.pr.has-tip,[data-tip]') : null;
    function hideTip() {
      if (owner) {
        const ids = (owner.getAttribute('aria-describedby') || '').split(/\s+/).filter(id => id && id !== tip.id);
        if (ids.length) owner.setAttribute('aria-describedby', ids.join(' ')); else owner.removeAttribute('aria-describedby');
      }
      tip.hidden = true; owner = null;
    }
    function showTip(row) {
      const content = row.querySelector('.pr-tip'), words = row.dataset.tip;
      if (!content && !words) return;
      if (owner && owner !== row) hideTip();
      owner = row;
      tip.replaceChildren(...(content ? [...content.childNodes].map(node => node.cloneNode(true)) : [document.createTextNode(words)]));
      tip.hidden = false;
      const box = row.getBoundingClientRect(), width = tip.offsetWidth, height = tip.offsetHeight;
      tip.style.left = Math.max(PANEL_INSET, Math.min(innerWidth - width - PANEL_INSET, box.left)) + 'px';
      const above = box.top - height - HELP_GAP;
      tip.style.top = Math.max(PANEL_INSET, Math.min(innerHeight - height - PANEL_INSET, above >= PANEL_INSET ? above : box.bottom + HELP_GAP)) + 'px';
      const ids = new Set((row.getAttribute('aria-describedby') || '').split(/\s+/).filter(Boolean));
      if (![...ids].some(id => id !== tip.id)) row.setAttribute('aria-describedby', tip.id);
    }
    function updateTip() {
      if (!owner) return;
      const row = owner.getBoundingClientRect(), bounds = panel.getBoundingClientRect();
      const top = Math.max(0, bounds.top), bottom = Math.min(innerHeight, bounds.bottom);
      const left = Math.max(0, bounds.left), right = Math.min(innerWidth, bounds.right);
      if (row.bottom <= top || row.top >= bottom || row.right <= left || row.left >= right) hideTip();
      else showTip(owner);
    }
    panel.addEventListener('pointerover', event => { const row = tipRow(event.target); if (row && !row.contains(event.relatedTarget)) showTip(row); });
    panel.addEventListener('pointerout', event => { if (owner && !owner.contains(event.relatedTarget) && !tip.contains(event.relatedTarget) && !owner.contains(document.activeElement)) hideTip(); });
    panel.addEventListener('focusin', event => { const row = tipRow(event.target); if (row) showTip(row); else hideTip(); });
    panel.addEventListener('focusout', event => { if (owner && !owner.contains(event.relatedTarget)) hideTip(); });
    panel.addEventListener('click', event => { const row = tipRow(event.target); if (row) showTip(row); });
    panel.addEventListener('keydown', event => {
      const row = tipRow(event.target);
      if (row?.matches('.chip') && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); showTip(row); }
    });
    panel.addEventListener('scroll', updateTip, { passive: true });
    tip.addEventListener('pointerout', event => { if (owner && !tip.contains(event.relatedTarget) && !owner.contains(event.relatedTarget) && !owner.contains(document.activeElement)) hideTip(); });
    tip.addEventListener('click', event => event.stopPropagation());
    home.addEventListener('toggle', () => { fit(); if (!home.open) hideTip(); });
    window.addEventListener('resize', () => { fit(); updateTip(); });
    window.addEventListener('scroll', () => { fit(); updateTip(); }, { passive: true });
    document.addEventListener('keydown', event => { if (event.key === 'Escape' && !tip.hidden) { hideTip(); event.stopImmediatePropagation(); } }, true);
  }
  return { init };
})();
