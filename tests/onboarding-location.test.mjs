import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createContext, runInContext } from 'node:vm';

const flush = () => new Promise(resolve => setImmediate(resolve));
const suggestion = { id:'public-fixture', label:'Union Square, Manhattan, New York, US' };
const response = () => ({ ok:true, json:async () => ({ suggestions:[suggestion] }) });

function setup(answer, edit = true) {
  let now = 0, timerId = 0;
  const timers = new Map(), elements = new Map(), requests = [];
  const doc = { activeElement:null, hidden:false, addEventListener() {} };
  class Element {
    attributes = new Map(); listeners = new Map(); children = []; dataset = {};
    value = ''; textContent = ''; hidden = false;
    classList = { toggle() {} };
    addEventListener(type, fn) { this.listeners.set(type, fn); }
    trigger(type, extra = {}) { return this.listeners.get(type)?.({ preventDefault() {}, ...extra }); }
    setAttribute(name, value) { this.attributes.set(name, String(value)); }
    getAttribute(name) { return this.attributes.get(name) ?? null; }
    removeAttribute(name) { this.attributes.delete(name); }
    replaceChildren(...children) { this.children = children; }
    append(...children) { this.children.push(...children); }
    focus() {
      if (doc.activeElement === this) return;
      const previous = doc.activeElement;
      doc.activeElement = this; previous?.trigger('blur'); this.trigger('focus');
    }
    contains(node) { return node === this; }
    scrollIntoView() {}
  }
  const $ = id => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id);
  };
  doc.body = new Element(); doc.createElement = () => new Element();
  const S = { state:{ place:{}, lookup:{ min_chars:3, pause_ms:350, interval_ms:1000 }, capabilities:{ edit } }, step:'location' };
  const context = createContext({
    $, HomeAirSetup:S, document:doc, navigator:{}, NBMAP:{},
    matchMedia:() => ({ matches:false, addEventListener() {} }),
    MutationObserver:class { observe() {} }, performance:{ now:() => now },
    setTimeout(fn, delay) { timers.set(++timerId, { fn, at:now + delay }); return timerId; },
    clearTimeout(id) { timers.delete(id); },
    fetch(path, options) {
      requests.push({ path, query:JSON.parse(options.body).query, at:now });
      return Promise.resolve(answer?.(requests.length) || response());
    },
  });
  runInContext(readFileSync(new URL('../static/onboarding-location.js', import.meta.url), 'utf8'), context);
  S.location.init();
  async function advance(ms) {
    const end = now + ms;
    while (true) {
      const next = [...timers].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      const [id, timer] = next; timers.delete(id); now = timer.at; timer.fn(); await flush();
    }
    now = end; await flush();
  }
  function type(value) { $('location-query').focus(); $('location-query').value = value; $('location-query').trigger('input'); }
  return { $, requests, advance, type };
}

test('refocusing an unfinished query restores suggestions after blur cancelled the debounce', async () => {
  const { $, requests, advance, type } = setup();
  type('Union Square, New York');
  $('location-title').focus(); await advance(500);
  assert.equal(requests.length, 0);
  $('location-query').focus(); await advance(350);
  assert.equal($('location-query').value, 'Union Square, New York');
  assert.equal($('location-options').hidden, false);
  assert.equal($('location-options').children[0].textContent, suggestion.label);
});

test('refocusing during a pending lookup ignores its abandoned result and spaces the retry', async () => {
  let finishFirst;
  const first = new Promise(resolve => { finishFirst = resolve; });
  const { $, requests, advance, type } = setup(count => count === 1 ? first : response());
  type('Union Square, New York'); await advance(350);
  assert.equal(requests.length, 1);
  $('location-title').focus(); $('location-query').focus(); await advance(350);
  assert.equal(requests.length, 1);
  finishFirst(response()); await flush();
  assert.equal($('location-options').hidden, true);
  await advance(999); assert.equal(requests.length, 1);
  await advance(1);
  assert.equal(requests.length, 2);
  assert.equal($('location-options').hidden, false);
});

test('refocusing a selected suggestion keeps the selection without another lookup', async () => {
  const { $, requests, advance, type } = setup();
  type('Union Square, New York'); await advance(350);
  $('location-options').children[0].trigger('pointerdown');
  $('location-title').focus(); $('location-query').focus(); await advance(2000);
  assert.equal(requests.length, 1);
  assert.equal($('location-query').value, suggestion.label);
});

test('refocusing an empty or read-only field sends no lookup', async () => {
  const empty = setup(); empty.$('location-query').focus(); await empty.advance(2000);
  assert.equal(empty.requests.length, 0);
  const readonly = setup(undefined, false);
  readonly.$('location-query').value = 'Union Square, New York';
  readonly.$('location-query').focus(); await readonly.advance(2000);
  assert.equal(readonly.requests.length, 0);
});

test('suggestion recovery preserves the geolocation error when focus returns to the query', async () => {
  const { $, type } = setup();
  type('Union Square, New York');
  $('location-device').focus(); $('location-device').trigger('click');
  assert.equal($('location-error').hidden, false);
  assert.match($('location-error').textContent, /This browser cannot find your location/);
});
