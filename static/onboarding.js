// Setup navigation and saved-state coordination. Location and Monitors own their own UI.
(() => {
  'use strict';
  const STEPS = ['location', 'profiles', 'monitors'];
  const state = APP;
  const params = new URLSearchParams(location.search);
  let returnTo = ['home', 'profiles', 'monitors'].includes(params.get('return')) ? params.get('return') : null;
  let step = STEPS.includes(params.get('step')) ? params.get('step') : state.progress.last_step || 'location';
  let navigation = false;
  const S = window.HomeAirSetup = { state, returnTo, step, pendingSave: null, conflict: false };
  let writes = Promise.resolve(); // visit metadata and forms share one-use values; send them in order
  S.waitForWrites = () => writes;
  S.isNavigating = () => navigation;
  const setReturn = target => { returnTo = S.returnTo = target; $('setup-skip').textContent = target ? 'Cancel' : 'Skip'; };
  const setupUrl = next => {
    const query = new URLSearchParams({ step: next });
    if (returnTo) query.set('return', returnTo);
    return '/setup?' + query;
  };

  S.notice = message => {
    const node = $('setup-notice'); node.hidden = !message; node.textContent = message || '';
    if (S.conflict) {
      const reload = document.createElement('a'); reload.href = setupUrl(step);
      reload.textContent = ' Reload saved choices'; node.append(reload);
    }
  };
  S.applyResult = result => {
    if (result.revision && result.revision !== state.revision && !result._private_point && state._private_point) {
      delete state._private_point; state._point_needs_reload = true;
    }
    if (result._private_point) state._point_needs_reload = false;
    Object.assign(state, result);
    if (state.limits) PM_FINE = state.limits.pm;
    S.progress();
    if (result.notice) S.notice(result.notice);
  };
  async function post(action, values) {
    if (S.conflict) throw new Error('Reload to review the saved choices.');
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
    if (action === 'progress' && result.revision !== state.revision) {
      S.conflict = true; S.notice('Settings changed in another tab or command. Reload to review them before saving again.');
      throw new Error('Reload to review the saved choices.');
    }
    S.applyResult(result);
    return result;
  }
  S.post = (action, values) => {
    const task = writes.then(() => post(action, values));
    writes = task.catch(() => {});
    return task;
  };
  S.progress = () => {
    document.querySelectorAll('.setup-progress li').forEach(node => {
      const current = node.dataset.step === step;
      node.dataset.complete = !!state.steps[node.dataset.step];
      const button = node.querySelector('button');
      if (current) button.setAttribute('aria-current', 'step'); else button.removeAttribute('aria-current');
    });
  };
  S.go = async (next, { focus = true, remember = true, push = true } = {}) => {
    if (!STEPS.includes(next)) return;
    S.privacy?.close();
    S.location?.leave(); S.monitors?.leave();
    step = S.step = next;
    document.querySelectorAll('.setup-step').forEach(node => { node.hidden = node.id !== 'step-' + next; });
    document.body.dataset.step = next;
    history[push ? 'pushState' : 'replaceState'](null, '', setupUrl(next));
    S.progress();
    S.location?.enter(next); S.profiles?.enter(next); S.monitors?.enter(next);
    if (focus) { window.scrollTo({ top: 0, behavior: 'instant' }); $('step-' + next).querySelector('h1').focus({ preventScroll: true }); }
    if (remember && state.capabilities.edit) {
      try { await S.post('progress', { step: next, action: 'visit' }); } catch (_) { /* Settings are authoritative; navigation still works. */ }
    }
  };
  async function waitForSave(announce = false) {
    if (!S.pendingSave) return;
    if (announce) S.notice('Finishing the saved change…');
    try { await S.pendingSave; } catch (_) { /* The explicit save shows its own error. */ }
  }
  S.finish = async () => {
    if (navigation) return;
    navigation = true;
    $('setup-monitors-finish').disabled = true;
    await waitForSave();
    if (state.capabilities.edit) {
      try { await S.post('progress', { step: 'monitors', action: 'finish' }); } catch (_) { /* Optional progress cannot prevent opening the home. */ }
    }
    location.assign('/');
  };
  function returnFromEdit() {
    const target = returnTo; setReturn(null);
    return target === 'home' ? location.assign('/') : S.go(target, { push:false });
  }
  S.afterSave = next => navigation ? Promise.resolve() : returnTo ? returnFromEdit() : S.go(next);

  async function skip() {
    if (navigation) return;
    navigation = true;
    try {
      await waitForSave(true);
      S.location?.leave();
      if (returnTo) { await returnFromEdit(); return; }
      if (state.capabilities.edit) {
        try { await S.post('progress', { step, action: 'skip' }); } catch (_) { /* An expired optional form must not trap the person in setup. */ }
      }
      if (step === 'monitors') location.assign('/'); else await S.go(STEPS[STEPS.indexOf(step) + 1], { remember: false });
    } finally { navigation = false; }
  }
  document.addEventListener('DOMContentLoaded', () => {
    $('setup-skip').addEventListener('click', skip);
    setReturn(returnTo);
    document.querySelectorAll('[data-open-step]').forEach(button => button.addEventListener('click', async () => {
      if (navigation || S.pendingSave) return;
      const target = button.dataset.openStep;
      if (target === step) return;
      if (!returnTo && STEPS.indexOf(target) < STEPS.indexOf(step)) setReturn(step);
      await S.go(target);
    }));
    S.location?.init(); S.monitors?.init(); S.renderProfiles?.();
    S.go(step, { focus: false, remember: false, push:false });
    window.addEventListener('pageshow', event => {
      if (!event.persisted) return;
      navigation = false;
      $('setup-monitors-finish').disabled = false;
    });
    window.addEventListener('popstate', async () => {
      if (navigation) return;
      const query = new URLSearchParams(location.search), requested = query.get('step'), target = query.get('return');
      navigation = true;
      if (S.pendingSave) try { await S.pendingSave; } catch (_) {}
      navigation = false;
      setReturn(['home', 'profiles', 'monitors'].includes(target) ? target : null);
      if (STEPS.includes(requested)) S.go(requested, { push:false });
    });
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change', event => {
      let saved; try { saved = localStorage.getItem('aq-theme'); } catch (_) {}
      if (!saved) { document.documentElement.dataset.theme = event.matches ? 'dark' : 'light'; NBMAP.theme(); }
    });
  });
})();
