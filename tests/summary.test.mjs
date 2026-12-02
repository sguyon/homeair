import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
const require = createRequire(import.meta.url);
const { staleWhen, lerp, tipSide, hoursOf, fmtClock, shareOfLimit } = require('../static/summary.js');

function summaryPage(setupEdit) {
  const chart = {
    addEventListener() {},
    querySelector: selector => selector === 'svg' ? { querySelector() {} } : { classList: { toggle() {} } },
  };
  const card = {
    querySelector(selector) { return selector === '.sx-tl' && this.innerHTML.includes('class="sx-tl"') ? chart : null; },
    querySelectorAll: () => [],
  };
  const window = { APP: { setup_edit: setupEdit } };
  runInNewContext(readFileSync(new URL('../static/summary.js', import.meta.url), 'utf8'), {
    window, AbortController, cancelAnimationFrame() {}, matchMedia: () => ({ matches: false }), document: { addEventListener() {} },
  });
  return { card, chart, render: summary => window.SummaryCard.renderSummary(card, summary) };
}

const emptySummary = {
  empty_home: true, items: [], profiles: [],
  timeline: {
    t0: '2026-11-29T12:00:00Z', now: '2026-11-29T15:00:00Z', t1: '2026-11-30T00:00:00Z',
    co2: null, rh: null, pm: { past: [], fc: [] }, hours: [], sun: [], uv: [], night: [],
    limits: { co2: 800, rh: 60, pm: 9 },
  },
};

test('an empty Summary drops its blank chart and offers Monitors only when setup is editable', () => {
  const { card, render } = summaryPage(true);
  render({ ...emptySummary, empty_home: false, all_clear: true });
  assert.match(card.innerHTML, /All clear/);
  assert.equal(typeof card.__redraw, 'function');
  const priorChart = card.__ac.signal;

  render(emptySummary);
  assert.doesNotMatch(card.innerHTML, /class="sx-tl"/);
  assert.match(card.innerHTML, /href="\/setup\?step=monitors&amp;return=home"/);
  assert.equal(card.__redraw, undefined);
  assert.equal(priorChart.aborted, true);

  const readOnly = summaryPage(false);
  readOnly.render(emptySummary);
  assert.doesNotMatch(readOnly.card.innerHTML, /href="\/setup/);
});

test('an empty-home Summary still plots a temperature forecast when one is available', () => {
  const { chart, render } = summaryPage(true);
  render({ ...emptySummary, timeline: {
    ...emptySummary.timeline, hours: [{ t: '2026-11-29T18:00:00Z', temp: 11, pop: null, mm: null }],
  } });
  assert.match(chart.innerHTML, /11°C/);
});

test('the chart draws measured particles across a zero household limit', () => {
  const { chart, render } = summaryPage(true);
  render({ ...emptySummary, empty_home: false, timeline: {
    ...emptySummary.timeline, limits: { co2: 800, rh: 60, pm: 0 },
    pm: { past: [['2026-11-29T13:00:00Z', 0], ['2026-11-29T14:00:00Z', 4]], fc: [] },
  } });
  assert.match(chart.innerHTML, /PM2.5 outside/);
  assert.doesNotMatch(chart.innerHTML, /NaN|Infinity/);
});

test('a saved summary expires on the server deadline or changed household, regardless of JSON key order', () => {
  const { summaryCurrent } = require('../static/summary.js');
  const app = { profiles: { asthma: true, runner: false }, limits: { pm: 9, co2: 800 }, appliances: ['dehumidifier'], stove: null };
  const summary = { valid_until: '2026-11-29T18:10:00Z', settings: { profiles: { runner: false, asthma: true }, limits: { co2: 800, pm: 9 }, appliances: ['dehumidifier'], stove: null } };
  assert.equal(summaryCurrent(summary, app, new Date('2026-11-29T18:09:59Z')), true);
  assert.equal(summaryCurrent(summary, app, new Date('2026-11-29T18:10:00Z')), false);
  assert.equal(summaryCurrent(summary, { ...app, stove: 'gas' }, new Date('2026-11-29T18:09:59Z')), false);
  assert.equal(summaryCurrent(summary, { ...app, limits: { ...app.limits, pm: 15 } }, new Date('2026-11-29T18:09:59Z')), false);
  const beforeExpiry = new Date('2026-11-29T18:09:59Z');
  assert.equal(summaryCurrent(summary, { ...app, appliances: [] }, beforeExpiry), false);
  assert.equal(summaryCurrent(summary, { ...app, appliances: ['ac_dry'] }, beforeExpiry), false);
  assert.equal(summaryCurrent({ ...summary, settings: { ...summary.settings, appliances: undefined } }, { ...app, appliances: [] }, beforeExpiry), false);
  assert.equal(summaryCurrent(summary, { ...app, state: 'empty' }, beforeExpiry), false);
  assert.equal(summaryCurrent({ ...summary, empty_home: true }, app, beforeExpiry), false);
});

test('when passed is dropped', () => {
  assert.equal(staleWhen({ when: 'before 4 PM', when_end: '2026-11-08T16:00:00-05:00' }, new Date('2026-11-08T16:05:00-05:00')), null);
  assert.equal(staleWhen({ when: 'before 4 PM', when_end: '2026-11-08T16:00:00-05:00' }, new Date('2026-11-08T15:40:00-05:00')), 'before 4 PM');
  assert.equal(staleWhen({ when: 'until under 55%', when_end: null }, new Date()), 'until under 55%');
  assert.equal(staleWhen({ text: 'x', when: null }, new Date()), null);
});

test('server expiry snapshots advance one canonical read and cannot resurrect earlier airing on redraw', () => {
  const initial={valid_until:'2026-11-29T18:00:01Z',items:[{id:'indoor_temp',why:'Air to cool'}],profiles:[]};
  const current={valid_until:'2026-11-29T18:10:00Z',items:[{id:'indoor_temp',why:'Outdoor reading is no longer current'}],profiles:[]};
  const read={summary:initial,status:'warn',summary_updates:[{at:'2026-11-29T18:00:01Z',summary:current,status:'warn'}]};
  const {advanceRead}=require('../static/summary.js');
  advanceRead(read,new Date('2026-11-29T18:00:02Z'));
  assert.equal(read.summary,current);assert.equal(read.status,'warn');assert.equal(read.summary_updates.length,0);
  advanceRead(read,new Date('2026-11-29T18:00:03Z'));
  assert.equal(read.summary,current);
  advanceRead(read,new Date('2026-11-29T18:10:01Z'));
  assert.equal(read.summary.expired,true);assert.equal(read.summary.all_clear,false);assert.equal(read.status,'muted');
  assert.deepEqual(read.summary.items,[]);
});

test('lerp outside range is null', () => {
  assert.equal(lerp([[1, 10], [2, 20]], 3), null);
  assert.equal(lerp([[1, 10], [2, 20]], 1.5), 15);
  assert.equal(lerp([], 1), null);
});

test('tip flips near the right edge', () => {
  assert.equal(tipSide(380, 400, 196), 'left');
  assert.equal(tipSide(40, 400, 196), 'right');
});

test('axis hours run past midnight', () => {
  const t0 = '2026-11-08T18:00:00-05:00';
  assert.equal(hoursOf(t0, t0), 18);
  assert.equal(hoursOf('2026-11-09T06:30:00-05:00', t0), 30.5);
});

test('clock to ten minutes', () => {
  assert.equal(fmtClock(15.5), '3:30 PM');
  assert.equal(fmtClock(24.99), '1:00 AM');
  assert.equal(shareOfLimit(1240, 800), 1.55);
});

const { profilesHeadHtml, itemProfileHtml } = require('../static/summary.js');
const PROFILES = [
  { id: 'toddler', name: 'Toddler', ok: false, state: 'Stale indoors', why: 'Stale air can make sleep lighter.' },
  { id: 'sinus', name: 'Sinus & allergy', ok: true, state: 'All fine', why: 'Humidity is fine.' },
  { id: 'runner', name: 'Runner', ok: null, state: 'No reading', why: 'No reading.' },
];

test('header shows the three profiles as icons, amber when not met', () => {
  const h = profilesHeadHtml(PROFILES);
  assert.equal((h.match(/<summary/g) || []).length, 3);
  assert.match(h, /sx-nh-i warn/); assert.match(h, /sx-nh-i ok/); assert.match(h, /sx-nh-i muted/);
  assert.match(h, /<strong>Sinus &amp; allergy: Humidity within range\.<\/strong> Humidity is fine\./);
  assert.doesNotMatch(h, /Stale indoors<\/summary>/);   // icons only up top
  // each icon names its profile and state for screen readers and on hover
  assert.match(h, /aria-label="Toddler: Indoor CO₂ above limit" title="Toddler: Indoor CO₂ above limit"/);
  assert.match(h, /aria-label="Sinus &amp; allergy: Humidity within range"/);
  const {profileView}=require('../static/summary.js');
  for(const [id,state,label] of [
    ['toddler','Needs an indoor monitor','Indoor monitor needed'],['toddler','Dirty outside','Outdoor PM2.5 peak above limit'],
    ['toddler','No reading','No CO₂ reading'],['toddler','Stale indoors','Indoor CO₂ above limit'],
    ['toddler','Stale last night','CO₂ above limit last night'],['toddler','Fresh indoors','Indoor CO₂ within limit'],
    ['sinus','Damp + pollen','High humidity and pollen at limit'],['sinus','Too damp','Humidity above range'],
    ['sinus','Too dry','Humidity below range'],['sinus','Pollen high','Pollen at limit'],['sinus','Pollen at 2','Pollen at limit'],
    ['sinus','Pollen low','Pollen below limit'],['sinus','All fine','Humidity within range'],['sinus','No reading','Reading unavailable'],
    ['runner','Skip for now','Skip the run for now'],['runner','Go easy','Keep the run light'],
    ['runner','Avoid 8–11 AM','Avoid running 8–11 AM'],['runner','Clean air','Outdoor PM2.5 within limit'],['runner','No reading','No outdoor PM2.5 data'],
    ['asthma','Over 9 outside','Outdoor PM2.5 above limit'],['asthma','Above ideal inside','Humidity above limit'],
    ['asthma','Particles high indoors','Indoor PM2.5 above limit'],['asthma','No current indoor particle reading','No current indoor PM2.5 reading'],
    ['asthma','No current reading','Current readings needed'],['asthma','Clear for now','Particles and humidity within limits'],
    ['over65','Room too cold','Room temperature below range'],['over65','Room too warm','Room temperature above range'],
    ['over65','No temperature warning','Room temperature within range'],['over65','No current indoor temperature','No current room temperature'],
  ]) assert.equal(profileView({id,state,facts:{pollen_index:2},limits:{pollen:{value:2}}}).label,label,state);
  assert.equal(profileView({id:'sinus',state:'Damp + pollen',facts:{pollen_index:3},limits:{pollen:{value:2}}}).label,'High humidity and pollen above limit');
  assert.match(profileView({id:'toddler',state:'Dirty outside',limits:{pm_high:{value:25}}}).why,/Current or forecast.*25/);
  assert.match(profileView({id:'runner',state:'Avoid 8–11 AM',facts:{pm_smoothed:13.5},limits:{pm:{value:15}}}).why,/forecast above the running limit of 15.*8–11 AM/);
  assert.match(profileView({id:'toddler',state:'Dirty outside',limits:{pm_high:{value:40,source:'household'}}}).why,/alert level you set.*40/);
  assert.match(profileView({id:'sinus',state:'Pollen at 1',facts:{pollen_index:2},limits:{pollen:{value:1,source:'household'}}}).why,/above the limit you set of 1/);
  assert.match(profileView({id:'sinus',state:'Pollen low',facts:{pollen_index:3,rh:47},limits:{pollen:{value:5}}}).why,/below the Allergies limit of 5/);
});

test('an item names its own condition and keeps the overall profile explanation in the header', () => {
  const h = itemProfileHtml({ id:'co2', profile: 'toddler', why: 'Above 800 the air feels stale.' }, PROFILES);
  assert.match(h, /sx-nchip warn/); assert.match(h, /Toddler · Above limit/);
  assert.match(h, /Above 800 the air feels stale\./);assert.doesNotMatch(h,/sleep lighter|sx-nl/);
  assert.doesNotMatch(h, /r="6\.5"/);
  // A chip describes its own reading, independent of another warning on that profile.
  const people = [{ id:'toddler', name:'Kids', state:'Dirty outside', ok:false, why:'Forecast warning.' },
    { id:'sinus', name:'Allergies', state:'Damp + pollen', ok:false, why:'Two conditions.' },
    { id:'runner', name:'Runner', state:'Clean air', ok:true, why:'Current particles are low.' },
    { id:'asthma', name:'Asthma', state:'Clear for now', ok:true, why:'Other readings are within limits.' },
    { id:'over65', name:'Over 65', state:'Room too warm', ok:false, why:'Room temperature.' }];
  for (const [id, profile, facts, label] of [
    ['pm','toddler',{},'Kids · Above limit'],['co2','toddler',{},'Kids · Above limit'],
    ['pollen','sinus',{pollen_index:2,limit:2},'Allergies · At limit'],
    ['pollen','sinus',{pollen_index:3,limit:2},'Allergies · Above limit'],
    ['rh','sinus',{dry:true},'Allergies · Below range'],['rh','sinus',{dry:false},'Allergies · Above range'],
    ['indoor_pm','asthma',{},'Asthma · Above limit'],
    ['indoor_temp','over65',{state:'cold'},'Over 65 · Below range'],['indoor_temp','over65',{state:'warm'},'Over 65 · Above range'],
    ['traffic','runner',{},'Runner · Possible exhaust'],
  ]) {
    const html=itemProfileHtml({id,profile,facts,why:'Actual item explanation.'},people);
    assert.ok(html.includes(label),html);assert.doesNotMatch(html,/Dirty outside|Pollen at \d/);
    assert.ok(html.includes('aria-label="'+label+', '),html);
    assert.match(html,/sx-nchip warn/);assert.doesNotMatch(html,/Current particles are low|Other readings are within/);
  }
});

test('an item without a profile keeps the (i)', () => {
  assert.match(itemProfileHtml({ why: 'Why.' }, PROFILES), /r="6\.5"/);
  assert.equal(itemProfileHtml({ profile: 'toddler' }, PROFILES), '');
});

const { fitLabel, rhLabelY, peakAhead, rewire } = require('../static/summary.js');

test('a label that would run past the chart flips to end before its point', () => {
  assert.deepEqual(fitLabel(100, 'PM2.5 outside 22', 368), { x: 108, anchor: 'start' });
  const f = fitLabel(300, 'PM2.5 outside 22 · BQE rush', 368);
  assert.equal(f.anchor, 'end'); assert.equal(f.x, 292);
  // Near the left, neither side of the point has room: keep the label inside the plot.
  assert.deepEqual(fitLabel(90, 'PM2.5 outside 33 · the BQE’s traffic', 294), { x: 0, anchor: 'start' });
  assert.deepEqual(fitLabel(65, 'CO₂ inside 1,250', 294, 10.5, true), { x: 73, anchor: 'start' });
  assert.deepEqual(fitLabel(300, 'CO₂ inside 1,250', 368, 10.5, true), { x: 292, anchor: 'end' });
});

test('the humidity label moves clear of the CO2 label', () => {
  assert.equal(rhLabelY(null, 50), 64);            // no CO2 label above its dot: under the humidity dot
  assert.equal(rhLabelY(20, 80), 94);              // far apart: unchanged
  const y = rhLabelY(43, 36);                      // humidity dot just above the CO2 label: would overlap
  assert.ok(Math.abs(y - 43) >= 12);
});

test('the PM2.5 peak label only looks at the outlook hours', () => {
  const past = [[10, 3]], fc = [[11, 5], [14, 12], [19, 30]];
  assert.deepEqual(peakAhead(past, fc, 10.5, 8), [14, 12]);   // 19 is past now + 8
  assert.deepEqual(peakAhead(past, fc, 10.5, 9), [19, 30]);
  assert.equal(peakAhead([], [], 10, 8), null);
});

test('each redraw drops the previous listeners', () => {
  const card = {};
  const a = rewire(card), b = rewire(card);
  assert.equal(a.aborted, true); assert.equal(b.aborted, false);
});

const { kickHtml } = require('../static/summary.js');
test('the card header can leave its label to the page', () => {
  assert.match(kickHtml('Today', PROFILES), /<span>Today<\/span>/);
  const h = kickHtml('Today', PROFILES, false);
  assert.doesNotMatch(h, /Today/); assert.match(h, /sx-nh/);
});

test('demo clock advances from the moment', () => {
  const { appNow } = require('../static/summary.js');
  const realNow = Date.now;
  try {
    delete globalThis.APP;
    assert.ok(Math.abs(appNow() - realNow()) < 1000);   // a real home: the real clock
    globalThis.APP = { now: { at: '2026-04-21T07:45:00-04:00', moment: 'rush', moments: [] } };
    const start = realNow();
    Date.now = () => start + 3 * 3600e3;   // the tab has been open three hours
    const now = appNow();
    assert.ok(Math.abs(now - Date.parse('2026-04-21T10:45:00-04:00')) < 5000);
    // a "when" that passed meanwhile is dropped, as it is live
    assert.equal(staleWhen({ when: 'after 10:30 AM', when_end: '2026-04-21T10:30:00-04:00' }, now), null);
    assert.equal(staleWhen({ when: 'until 11 AM', when_end: '2026-04-21T11:00:00-04:00' }, now), 'until 11 AM');
  } finally {
    Date.now = realNow;
    delete globalThis.APP;
  }
});

test('demo readings stay fresh while the tab stays open', () => {
  const { readingsNow, appNow } = require('../static/summary.js');
  const { freshness } = require('../static/home.js');
  const realNow = Date.now;
  try {
    delete globalThis.APP;
    assert.ok(Math.abs(readingsNow() - realNow()) < 1000);   // a real home: readings age with the real clock
    assert.equal(freshness({ timestamp: new Date(realNow() - 30 * 60e3).toISOString() }, readingsNow()).label, 'Late · 30 min');
    globalThis.APP = { now: { at: '2026-04-21T07:45:00-04:00', moment: 'rush', moments: [] } };
    const start = realNow();
    Date.now = () => start + 3 * 3600e3;   // three hours later
    assert.equal(+readingsNow(), Date.parse('2026-04-21T07:45:00-04:00'));   // the demo's readings are from its moment
    assert.ok(appNow() > readingsNow());                                       // while its clock moves on
    assert.equal(freshness({ timestamp: '2026-04-21T11:45:00.000Z' }, readingsNow()).label, 'Online');
    assert.equal(freshness(null, readingsNow()).label, 'Offline');
  } finally {
    Date.now = realNow;
    delete globalThis.APP;
  }
});

test('the summary chart writes temperatures in the page\'s unit (°C alone, the page\'s fmtTemp when it is there)', () => {
  const { tempText } = require('../static/summary.js');
  assert.equal(tempText(14.4), '14°C');   // without the page (a test, or before app.js): °C, as the readings arrive
  globalThis.fmtTemp = (c, o) => `${Math.round(c * 9 / 5 + 32)}°F${o && o.tight ? '' : ''}`;
  try { assert.equal(tempText(14), '57°F'); } finally { delete globalThis.fmtTemp; }
  const src = require('node:fs').readFileSync(new URL('../static/summary.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /°C<\/text>|\+ '°C', u:/);   // no °C written by hand (Sacha's demo showed 59°F above a chart in °C)
});


test('Today item views retain source, timing and relevant limits without changing the read', () => {
  const { itemView, itemProfileHtml } = require('../static/summary.js');
  const now = new Date('2026-04-21T07:45:00-04:00');
  const people = [{ id:'toddler', name:'Kids', state:'Dirty outside', ok:false, why:'Outdoor particles are high.' },
    { id:'sinus', name:'Allergies', state:'Too damp', ok:false, why:'Pollen limit 2.' }];
  const pm = {id:'pm',label:'PM2.5 outside',num:'33',unit:'µg/m³',profile:'toddler',limit_source:'profile:toddler',forecast:true,
    action:{text:'Keep windows shut',when:'until 11 AM'},facts:{pm_now:22,pm:33,limit:25,peak_at:'9 AM'},why:'Full original explanation'};
  const before = JSON.stringify(pm);
  const nearby = itemView(pm,people,{kind:'monitor',name:'Larkspur Yard',distance_km:1.1},now);
  assert.match(nearby.why,/Larkspur Yard.*1\.1 km/);assert.match(nearby.why,/22.*33.*25/);
  const model = itemView({...pm,facts:{pm:33,limit:25,peak_at:'9 AM'}},people,{kind:'model'},now);
  assert.match(model.why,/model estimate/);assert.doesNotMatch(model.why,/22|current reading/);
  const co2 = {id:'co2',label:'CO₂ inside',num:'1,250',profile:'toddler',facts:{limit:800,since:'yesterday 9 PM',clean_at:'11 AM'},action:{text:'Air out',when:'after 11 AM'}};
  const indoor = itemView(co2,people,null,now);
  assert.match(itemProfileHtml(co2,people,indoor),/Kids · Above limit/);assert.equal(indoor.action,'Open a window for 10 min');assert.match(indoor.why,/forecast to drop/);
  const rh = {id:'rh',label:'Humidity inside',num:'66',profile:'sinus',facts:{rh:66,limit:60,drier_out:false},action:{text:'Run the dehumidifier',when:'until under 55%'}};
  const damp = itemView(rh,people,null,now), html=itemProfileHtml(rh,people,damp);
  assert.match(html,/66.*60.*55/);assert.doesNotMatch(html,/Pollen limit/);
  const pollen = itemView({id:'pollen',label:'Pollen today',num:'2',facts:{pollen_index:2,limit:2,pollen_type:'tree',airing_when:'when CO₂ is high'},action:{text:'Keep windows shut',when:'today'}},people,null,now);
  assert.equal(pollen.label,'Tree pollen');assert.equal(pollen.unit,'/5');assert.equal(pollen.action,'After airing, keep windows shut');
  assert.equal(JSON.stringify(pm),before);
});
