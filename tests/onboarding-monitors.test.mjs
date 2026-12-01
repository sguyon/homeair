import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createContext, runInContext } from 'node:vm';

const script = name => readFileSync(new URL('../static/' + name + '.js', import.meta.url), 'utf8');
const flush = () => new Promise(resolve => setImmediate(resolve));
const response = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });

function setup(answer, initialRows = [], capabilities = { edit:true, token:true, manual_monitor:true }) {
  const doc = { activeElement: null }, elements = new Map(), timers = new Map();
  class Element {
    attributes = new Map(); listeners = new Map(); children = []; dataset = {};
    style = {}; value = ''; textContent = ''; hidden = false; open = false;
    addEventListener(type, fn) { this.listeners.set(type, fn); }
    trigger(type, props = {}) { return this.listeners.get(type)?.({ preventDefault() {}, target:this, ...props }); }
    append(...children) { this.children.push(...children); }
    replaceChildren(...children) { this.children = children; }
    contains(target) { return target === this || this.children.some(node => node.contains?.(target)); }
    setAttribute(name, value) { this.attributes.set(name, value); }
    removeAttribute(name) { this.attributes.delete(name); }
    focus() { doc.activeElement = this; }
  }
  const $ = id => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id);
  };
  const dialog = new Element();
  $('setup-token-entry').append($('setup-api-token'));
  $('manual-address-help').hidden = true;
  $('manual-address-help').append(new Element());
  $('manual-ip').open = true;
  $('setup-icon-indoor').content = $('setup-icon-outdoor').content = { cloneNode() { return new Element(); } };
  doc.body = new Element();
  doc.createElement = () => new Element();
  doc.querySelector = () => dialog;
  doc.querySelectorAll = () => [];
  const events = new Element(), windowEvents = new Element();
  doc.addEventListener = events.addEventListener.bind(events);
  const requests = [], visits = [];
  const state = {
    progress: { last_step:'monitors' }, steps: {}, place: { timezone:'UTC' },
    limits: { pm:5 }, temp_unit:'C', monitors: initialRows,
    token: { configured:false, matching:'not_added', pending_load:false },
    revision:'r1', nonce:'n1', capabilities,
  };
  let timerId = 0;
  const context = createContext({
    $, document:doc, APP:state, URLSearchParams, PM_FINE:5,
    location: { search:'?step=monitors', assign: path => visits.push(path) },
    history: { replaceState() {} }, addEventListener: windowEvents.addEventListener.bind(windowEvents),
    matchMedia: () => ({ addEventListener() {} }),
    TokenHelp: { bind() {} },
    monitorRow: () => ({ text:'Just now on Wi-Fi', title:'' }), freshness: () => ({ tone:'good' }),
    monitorCo2Level: () => ({ word:'Good', tone:'good' }), monitorBarPercent: () => 30,
    setTimeout(fn) { timers.set(++timerId, fn); return timerId; },
    clearTimeout(id) { timers.delete(id); },
    fetch: async (path, options) => {
      const request = { path, body: options?.body ? JSON.parse(options.body) : null };
      requests.push(request);
      const result = answer?.(request, state);
      if (result) return result;
      if (path === '/api/current') return response({});
      if (path === '/api/onboarding') return response({ ...state });
      if (path === '/api/onboarding/progress') return response({ ...state });
      throw new Error('Unexpected request: ' + path);
    },
  });
  context.window = context;
  runInContext(script('onboarding'), context);
  runInContext(script('onboarding-monitors'), context);
  events.trigger('DOMContentLoaded');
  return { $, state, requests, visits, doc, events, timers, windowEvents };
}

const indoor = {
  kind:'indoor', name:'Living room', model:'I-9PSL', id:null, detected:true,
  local_configured:true, via:'local', timestamp:new Date().toISOString(), metric:{ key:'co2', value:624, unit:'ppm' },
  stale:false, offline:false, history:{ mode:'stored', coverage:null, fill:{ state:'not_started' } }, recording:true,
};
const outdoor = { ...indoor, kind:'outdoor', name:'Porch', model:'O-1PST', metric:null };
const writes = app => app.requests.filter(request => request.body);
const names = app => app.$('setup-monitors').children[0]?.children.map(row => row.children[1].children[0].textContent);

test('account recovery offers both supported commands when the kind is unknown', async () => {
  const candidates = [{ name:'Portable', kind:null, id:42 }, { name:'Porch', kind:'outdoor', id:43 }];
  const app = setup(({ path }, state) => path === '/api/token' && response({
    ...state, token:{ configured:true, candidates },
  }));
  app.$('setup-api-token').value = 'synthetic';
  await app.$('setup-token-form').trigger('submit');
  assert.equal(app.$('setup-token-recovery').hidden, false);
  const [, portable, porch] = app.$('setup-token-candidates').children;
  assert.deepEqual(portable.children.map(el => el.textContent), ['./homeair setup --indoor-id 42', './homeair setup --outdoor-id 42']);
  assert.match(portable.textContent, /where you use this monitor, indoors or outdoors/);
  assert.doesNotMatch(portable.textContent, /null|undefined/i);
  assert.deepEqual(porch.children.map(el => el.textContent), ['./homeair setup --outdoor-id 43']);
});

test('manual add sends a trimmed address with the current save guards and renders actual rows', async () => {
  const app = setup(({ path }, state) => path === '/api/onboarding/monitor' && response({
    ...state, revision:'r2', nonce:'n2', monitors: state.monitors.length ? [indoor, outdoor] : [indoor],
  }));
  const { $, doc } = app;
  $('setup-api-token').value = 'unsaved';
  $('monitor-ip').value = '  room.local  ';
  await $('manual-form').trigger('submit');
  assert.deepEqual(writes(app), [{ path:'/api/onboarding/monitor', body:{ address:'room.local', revision:'r1', setup_nonce:'n1' } }]);
  assert.deepEqual(names(app), ['Living room']);
  assert.equal($('monitor-ip').value, '');
  assert.equal($('setup-api-token').value, 'unsaved');
  assert.equal($('manual-ip').open, false);
  assert.equal($('manual-ip').hidden, false);
  assert.equal(doc.activeElement, $('monitors-title'));
  $('manual-ip').open = true;
  $('monitor-ip').value = '192.168.1.42';
  await $('manual-form').trigger('submit');
  assert.deepEqual(writes(app)[1].body, { address:'192.168.1.42', revision:'r2', setup_nonce:'n2' });
  assert.deepEqual(names(app), ['Living room', 'Porch']);
  assert.equal($('manual-ip').hidden, true);
});

test('a rejected manual add keeps the address and saved rows, and retry uses the updated nonce', async () => {
  const app = setup(({path}) => path === '/api/onboarding/monitor' && response({
    nonce:'n2', error:'Could not reach a monitor at that address.',
  }, 422), [indoor]);
  const { $, doc } = app;
  $('monitor-ip').value = 'porch.local';
  doc.activeElement = doc.body; // Disabling the keyboard-submitted Connect button drops browser focus.
  await $('manual-form').trigger('submit');
  assert.equal($('manual-error').hidden, false);
  assert.match($('manual-error').textContent, /Could not reach/);
  assert.equal($('monitor-ip').attributes.get('aria-invalid'), 'true');
  assert.equal($('monitor-ip').value, 'porch.local');
  assert.equal($('manual-ip').open, true);
  assert.deepEqual(names(app), ['Living room']);
  assert.equal(doc.activeElement, $('monitor-ip'));
  $('monitor-ip').trigger('input');
  assert.equal($('manual-error').hidden, true);
  $('setup-skip').focus();
  await $('manual-form').trigger('submit');
  assert.equal(writes(app)[1].body.setup_nonce, 'n2');
  assert.equal(doc.activeElement, $('setup-skip')); // Retain a deliberate move elsewhere while waiting.
});

test('status updates keep the manual draft and help open, and Escape returns focus to the help button', async () => {
  const { $, doc, events, timers } = setup();
  $('monitor-ip').value = 'porch.local';
  $('manual-help-toggle').trigger('click');
  const guide = $('manual-address-help').children[0];
  events.trigger('focusin', { target:guide });
  await flush();
  for (const poll of [...timers.values()]) poll();
  await flush();
  assert.equal($('manual-ip').open, true);
  assert.equal($('monitor-ip').value, 'porch.local');
  assert.equal($('manual-address-help').hidden, false);
  assert.equal($('manual-help-toggle').attributes.get('aria-expanded'), 'true');
  events.trigger('keydown', { key:'Escape', target:guide });
  assert.equal($('manual-address-help').hidden, true);
  assert.equal($('manual-help-toggle').attributes.get('aria-expanded'), 'false');
  assert.equal(doc.activeElement, $('manual-help-toggle'));
  $('manual-help-toggle').trigger('click');
  events.trigger('click', { target:$('monitor-ip') });
  assert.equal($('manual-address-help').hidden, true);
});

test('an unavailable manual route has no disclosure and cannot submit', async () => {
  const app = setup(undefined, [], { edit:true, token:true, manual_monitor:false });
  assert.equal(app.$('manual-ip').hidden, true);
  app.$('monitor-ip').value = 'room.local';
  await app.$('manual-form').trigger('submit');
  assert.deepEqual(writes(app), []);
  assert.equal(app.$('setup-token-entry').hidden, false);
});

test('saved room names do not occupy a monitor slot without a local serial or cloud ID', () => {
  const namesOnly = [indoor, outdoor].map(row => ({
    ...row, local_configured:false, detected:false, via:null, timestamp:null, metric:null,
  }));
  const connectedToCloud = { ...namesOnly[1], id:42 };
  for (const rows of [namesOnly, [indoor, namesOnly[1]], [{ ...indoor, id:41 }, namesOnly[1]]]) {
    assert.equal(setup(undefined, rows).$('manual-ip').hidden, false);
  }
  assert.equal(setup(undefined, [indoor, connectedToCloud]).$('manual-ip').hidden, true);
});

test('Finish setup is available with zero monitors and never submits draft fields', async () => {
  const app = setup();
  assert.equal(app.$('setup-monitors-finish').hidden, false);
  app.$('monitor-ip').value = 'room.local';
  app.$('setup-api-token').value = 'draft';
  await app.$('setup-monitors-finish').trigger('click');
  assert.deepEqual(writes(app), [{ path:'/api/onboarding/progress', body:{ step:'monitors', action:'finish', revision:'r1', setup_nonce:'n1' } }]);
  assert.deepEqual(app.visits, ['/']);
});

test('Finish setup can be used again on a browser-restored setup page', async () => {
  const app = setup();
  const finish = app.$('setup-monitors-finish');
  await finish.trigger('click');
  app.windowEvents.trigger('pageshow', { persisted:true });
  assert.equal(finish.disabled, false);
  await finish.trigger('click');
  assert.deepEqual(app.visits, ['/', '/']);
});

for (const [kind, form, path] of [
  ['manual', 'manual-form', '/api/onboarding/monitor'],
  ['token', 'setup-token-form', '/api/token'],
]) {
  test('Finish setup waits for an explicit ' + kind + ' save and only finishes once', async () => {
    let release;
    const saving = new Promise(resolve => { release = resolve; });
    const app = setup(request => request.path === path && saving);
    const { $, state } = app;
    $('monitor-ip').value = 'room.local';
    $('setup-api-token').value = 'explicit';
    const save = $(form).trigger('submit');
    const finish = $('setup-monitors-finish').trigger('click');
    $('setup-monitors-finish').trigger('click');
    await $(kind === 'manual' ? 'setup-token-form' : 'manual-form').trigger('submit');
    await flush();
    assert.deepEqual(writes(app).map(request => request.path), [path]);
    assert.deepEqual(app.visits, []);
    release(response({ ...state, revision:'r2', nonce:'n2', monitors:[indoor] }));
    await Promise.all([save, finish]);
    assert.deepEqual(writes(app).map(request => request.path), [path, '/api/onboarding/progress']);
    assert.equal(writes(app)[1].body.setup_nonce, 'n2');
    assert.deepEqual(app.visits, ['/']);
  });
}
