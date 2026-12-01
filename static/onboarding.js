// Setup navigation and saved-state coordination. Location and Monitors own their own UI.
(() => {
  'use strict';
  const STEPS = ['location', 'profiles', 'monitors'];
  const state = APP;
  const params = new URLSearchParams(location.search);
  const returnTo = ['home', 'profiles', 'monitors'].includes(params.get('return')) ? params.get('return') : null;
  let step = STEPS.includes(params.get('step')) ? params.get('step') : state.progress.last_step || 'location';
  let navigation = false;
  const S = window.HomeAirSetup = { state, returnTo, step, pendingSave: null, conflict: false };

  S.notice = message => {
    const node = $('setup-notice'); node.hidden = !message; node.textContent = message || '';
    if (S.conflict) {
      const reload = document.createElement('a'); reload.href = '/setup?step=' + step;
      reload.textContent = ' Reload saved choices'; node.append(reload);
    }
  };
  S.post = async (action, values) => {
    let response, result;
    try {
      response = await fetch('/api/onboarding/' + action, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...values, revision: state.revision, setup_nonce: state.nonce }) });
      result = await response.json();
    } catch (_) { throw new Error('The app did not answer. Your saved settings are kept; try again.'); }
    if (result.nonce) state.nonce = result.nonce;
    if (!response.ok) {
      if (response.status === 409) { S.conflict = true; S.notice('Settings changed in another tab or command. Reload to review them before saving again.'); }
      const error = new Error(result.error || 'The change could not be saved. Try again.'); error.status = response.status; throw error;
    }
    Object.assign(state, result);
    if (state.limits) PM_FINE = state.limits.pm;
    S.progress();
    if (result.notice) S.notice(result.notice);
    return result;
  };
  S.progress = () => {
    document.querySelectorAll('.setup-progress li').forEach(node => {
      const current = node.dataset.step === step;
      node.dataset.complete = !!state.steps[node.dataset.step];
      const button = node.querySelector('button');
      if (current) button.setAttribute('aria-current', 'step'); else button.removeAttribute('aria-current');
    });
  };
  S.go = async (next, { focus = true, remember = true } = {}) => {
    if (!STEPS.includes(next)) return;
    S.location?.leave(); S.monitors?.leave();
    step = S.step = next;
    document.querySelectorAll('.setup-step').forEach(node => { node.hidden = node.id !== 'step-' + next; });
    document.body.dataset.step = next;
    const query = new URLSearchParams({ step: next }); if (returnTo) query.set('return', returnTo);
    history.replaceState(null, '', '/setup?' + query);
    S.progress();
    S.location?.enter(next); S.profiles?.enter(next); S.monitors?.enter(next);
    if (focus) { window.scrollTo({ top: 0, behavior: 'instant' }); $('step-' + next).querySelector('h1').focus({ preventScroll: true }); }
    if (remember && state.capabilities.edit && !S.pendingSave) {
      try { await S.post('progress', { step: next, action: 'visit' }); } catch (_) { /* Settings are authoritative; navigation still works. */ }
    }
  };
  S.finish = async () => {
    if (state.capabilities.edit) {
      try { await S.post('progress', { step: 'monitors', action: 'finish' }); } catch (_) { /* Optional progress cannot prevent opening the home. */ }
    }
    location.assign('/');
  };
  S.afterSave = next => navigation ? Promise.resolve() : returnTo === 'home' ? location.assign('/') : S.go(returnTo || next);

  async function skip() {
    if (navigation) return;
    navigation = true;
    try {
      if (S.pendingSave) { S.notice('Finishing the saved change…'); try { await S.pendingSave; } catch (_) {} }
      S.location?.leave();
      if (returnTo) { if (returnTo === 'home') location.assign('/'); else await S.go(returnTo); return; }
      if (state.capabilities.edit) {
        try { await S.post('progress', { step, action: 'skip' }); } catch (_) { /* An expired optional form must not trap the person in setup. */ }
      }
      if (step === 'monitors') location.assign('/'); else await S.go(STEPS[STEPS.indexOf(step) + 1], { remember: false });
    } finally { navigation = false; }
  }
  document.addEventListener('DOMContentLoaded', () => {
    $('setup-skip').addEventListener('click', skip);
    if (returnTo) $('setup-skip').textContent = 'Cancel';
    document.querySelectorAll('[data-open-step]').forEach(button => button.addEventListener('click', async () => {
      if (S.pendingSave) return;
      await S.go(button.dataset.openStep);
    }));
    S.location?.init(); S.monitors?.init(); S.renderProfiles?.();
    S.go(step, { focus: false, remember: false });
    window.addEventListener('popstate', () => {
      const requested = new URLSearchParams(location.search).get('step');
      if (STEPS.includes(requested)) S.go(requested, { remember: false });
    });
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change', event => {
      let saved; try { saved = localStorage.getItem('aq-theme'); } catch (_) {}
      if (!saved) { document.documentElement.dataset.theme = event.matches ? 'dark' : 'light'; NBMAP.theme(); }
    });
  });
})();
