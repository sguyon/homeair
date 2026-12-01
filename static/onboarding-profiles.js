// Registry-backed profile/equipment choices. Thresholds and rule effects stay on the server.
(() => {
  'use strict';
  const S = HomeAirSetup, state = S.state;
  const icons = { toddler: 'child', asthma: 'asthma', sinus: 'sinus', over65: 'heat', runner: 'runner', dehumidifier: 'drop', ac_dry: 'ac', gas: 'gas' };
  const equipment = [['dehumidifier', 'Dehumidifier', 'When to dry the room.'], ['ac_dry', 'AC dry mode', 'Dry mode without a dehumidifier.'], ['gas', 'Gas stove', 'Cooking as a possible particle source.']];
  const focusEquipment = location.hash === '#equipment-choices';
  let bound = false;
  function choice(key, title, description, group, selected) {
    const label = document.createElement('label'); label.className = 'setup-choice';
    const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); icon.classList.add('i'); icon.setAttribute('aria-hidden', 'true');
    const use = document.createElementNS(icon.namespaceURI, 'use'); use.setAttribute('href', '/static/icons/profiles.svg#i-' + icons[key]); icon.append(use);
    const text = document.createElement('span'), name = document.createElement('strong'), help = document.createElement('span');
    name.textContent = title; help.textContent = description; help.id = 'choice-' + key; text.append(name, help);
    const input = document.createElement('input'); input.type = 'checkbox'; input.name = group; input.value = key; input.checked = selected;
    input.setAttribute('aria-label', title); input.setAttribute('aria-describedby', help.id); input.disabled = !state.capabilities.edit;
    label.append(icon, text, input); return label;
  }
  S.renderProfiles = () => {
    const people = $('profile-choices'), devices = $('equipment-choices'); people.replaceChildren(); devices.replaceChildren();
    for (const spec of state.profile_choices) people.append(choice(spec.id, spec.label, spec.description, 'profiles', !!state.profiles[spec.id]));
    for (const [key, title, description] of equipment) devices.append(choice(key, title, description, 'equipment', key === 'gas' ? state.stove === 'gas' : state.appliances.includes(key)));
    $('profiles-error').hidden = true;
    if (bound) return; bound = true;
    $('profiles-form').addEventListener('submit', async event => {
      event.preventDefault(); if (S.pendingSave || !state.capabilities.edit || S.conflict) return;
      const form = event.currentTarget, selected = name => [...form.querySelectorAll('input[name="' + name + '"]:checked')].map(input => input.value);
      const profiles = selected('profiles'), all = selected('equipment');
      const task = S.post('home', { profiles, appliances: all.filter(key => key !== 'gas'), stove: all.includes('gas') ? 'gas' : null });
      S.pendingSave = task;
      form.setAttribute('aria-busy', 'true'); form.querySelectorAll('input,button').forEach(node => { node.disabled = true; });
      try { await task; S.pendingSave = null; await S.afterSave('monitors'); }
      catch (error) { $('profiles-error').textContent = error.message; $('profiles-error').hidden = false; }
      finally { S.pendingSave = null; form.removeAttribute('aria-busy'); form.querySelectorAll('input,button').forEach(node => { node.disabled = !state.capabilities.edit || S.conflict; }); }
    });
  };
  S.profiles = { enter(step) { if (step === 'profiles') S.renderProfiles(); } };
  document.addEventListener('DOMContentLoaded', () => {
    if (!focusEquipment || S.step !== 'profiles') return;
    const section = document.querySelector('.setup-equipment');
    section.tabIndex = -1;
    section.scrollIntoView({ block: 'center', behavior: 'instant' });
    section.focus({ preventScroll: true });
  });
})();
