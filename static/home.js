// Home Air: the home's profiles and road in words, and compass bearings. app.js, sky.js and map.js use these; the home itself
// comes from the server as window.APP (config.public_view). Twin of config.bearing_in in Python: change both together.
(function (root) {
  // Shared monitor display scales; household action thresholds still come from APP.limits.
  const MONITOR_PM_MAX = 55, MONITOR_CO2_MAX = 2000;
  const CO2_EXCELLENT = 600, CO2_FAIR = 1000, CO2_POOR = 1500;
  const monitorPmText = value => {
    if (value == null || !Number.isFinite(value)) return '—';
    const rounded = Math.round(value * 10) / 10;
    return Math.abs(rounded) >= 10 ? String(Math.round(value)) : rounded.toFixed(1);
  };
  const monitorBarPercent = (key, value) => Math.max(0, Math.min(100, value / (key === 'co2' ? MONITOR_CO2_MAX : MONITOR_PM_MAX) * 100));
  function monitorCo2Level(value, limits) {
    if (value == null || !Number.isFinite(value)) return { word: '', tone: 'muted' };
    if (value <= CO2_EXCELLENT) return { word: 'Excellent', tone: 'good' };
    if (value <= limits.co2) return { word: 'Good', tone: 'good' };
    if (value <= CO2_FAIR) return { word: 'Fair — open a window soon', tone: 'warn' };
    if (value <= CO2_POOR) return { word: 'Poor — ventilate', tone: 'warn' };
    return { word: 'Bad — ventilate now', tone: 'bad' };
  }
  const COUNT_ROUND = 1000; // vehicles/day: show traffic counts to the nearest thousand.
  // True if a compass bearing lies in the arc [lo, hi]; lo > hi means the arc crosses north.
  function bearingIn(deg, [lo, hi]) {
    const d = ((deg % 360) + 360) % 360;
    return lo <= hi ? d >= lo && d <= hi : d >= lo || d <= hi;
  }

  const POINTS = [['north', 0], ['north-east', 45], ['east', 90], ['south-east', 135], ['south', 180], ['south-west', 225], ['west', 270], ['north-west', 315]];
  const cw = (from, deg) => ((deg - from) % 360 + 360) % 360;   // degrees clockwise from `from` to `deg`
  // The eight compass points inside the arc, clockwise from its start; an arc too narrow for any gets the nearest one.
  function compassIn([lo, hi]) {
    const inside = POINTS.filter(([, d]) => bearingIn(d, [lo, hi])).sort((a, b) => cw(lo, a[1]) - cw(lo, b[1]));
    if (inside.length) return inside.map(([n]) => n);
    const mid = (lo + cw(lo, hi) / 2) % 360, off = d => Math.min(cw(mid, d), cw(d, mid));
    return [POINTS.reduce((a, b) => off(b[1]) < off(a[1]) ? b : a)[0]];
  }
  // The four main points outside the arc, clockwise from its end: where the wind carries the exhaust away.
  function compassAway([lo, hi]) {
    return POINTS.filter(([, d]) => d % 90 === 0 && !bearingIn(d, [lo, hi])).sort((a, b) => cw(hi, a[1]) - cw(hi, b[1])).map(([n]) => n);
  }
  const list = (xs, word) => xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} ${word} ${xs[xs.length - 1]}`;

  // 7, 10 → "7 to 10 AM"; 11, 13 → "11 AM to 1 PM"; sep "–" → "7–10 AM"
  function hourRange(a, b, sep = ' to ') {
    const h = x => (x % 24) % 12 || 12, m = x => (x % 24) < 12 ? 'AM' : 'PM';
    return m(a) === m(b) ? `${h(a)}${sep}${h(b)} ${m(b)}` : `${h(a)} ${m(a)}${sep}${h(b)} ${m(b)}`;
  }
  const cap = s => s.charAt(0).toUpperCase() + s.slice(1);

  // "BQE expressway": the name alone means little outside the city
  function roadLabel(road) {
    return `${road.name} ${road.kind || 'highway'}`;
  }
  const SIDES = { N: 'north', NE: 'north-east', E: 'east', SE: 'south-east', S: 'south', SW: 'south-west', W: 'west', NW: 'north-west' };
  function aroundLine(road) {
    const side = road.several ? 'on several sides' : SIDES[road.side] ? `to the ${SIDES[road.side]}` : '';
    const where = [road.band, side].filter(Boolean).join(', ');
    const parts = [road.name, road.kind, where].filter(Boolean);
    if (Number.isFinite(road.aadt)) {
      parts.push(`about ${(Math.round(road.aadt / COUNT_ROUND) * COUNT_ROUND).toLocaleString('en-US')} vehicles a day` +
        (Number.isFinite(road.trucks_pct) ? `, ${road.trucks_pct}% trucks` : ''));
    }
    if (road.band === '500 m to 1 km') parts.push('counted only on calm mornings');
    return parts.join(' · ');
  }
  function aroundStatus(status) {
    return ({ none: 'Traffic · no main road within 1 km', not_built: "Traffic · road data isn't built for your area yet",
      unavailable: "Traffic · road data couldn't be checked",
      failed: "Traffic · couldn't get the road data · tried again when Home Air next starts" })[status] || null;
  }
  // "The BQE expressway runs about 1 km east to south of here"
  function roadRuns(road) {
    const pts = compassIn(road.toward), span = pts.length > 1 ? `${pts[0]} to ${pts[pts.length - 1]}` : pts[0];
    return `The ${roadLabel(road)} runs ${road.distance_km ? `about ${road.distance_km} km ` : ''}${span} of here`;
  }
  function roadClockText(road) {
    const rush = road.rush || [];
    if (!rush.length) return 'Traffic is only the clock: no rush hours are set, so it reads low all day.';
    return `Traffic is only the clock. Low most of the day, peak ${rush.map(([a, b]) => 'from ' + hourRange(a, b)).join(' and ')}, and a step higher in the hours next to those.`;
  }
  function roadWindText(road) {
    const away = compassAway(road.toward);
    return `Wind is Open-Meteo’s direction. ${roadRuns(road)}, so wind from the ${list(compassIn(road.toward), 'or')} blows its exhaust toward the block` +
      (away.length ? `, and wind from the ${list(away, 'or')} blows it away.` : '.');
  }
  // The Outside data list's Roads row: the roads followed (Around you's switches on) and when their exhaust is likely.
  function roadsFollowedText(followed) {
    const names = (followed || []).map(r => r.name);
    return names.length ? `Roads followed: ${list(names, 'and')}.` : 'No road followed.';
  }
  function roadsWhenText(count) {
    return count > 1
      ? 'Their exhaust is likely to reach your home when the wind blows from a road toward it in that road’s busy hours, or in calm air before sunrise.'
      : 'Its exhaust is likely to reach your home when the wind blows from the road toward it in the road’s busy hours, or in calm air before sunrise.';
  }
  function roadWhyText(road) {
    return `${roadRuns(road)}, so it matters on ${list(compassIn(road.toward), 'and')} winds.`;
  }

  // The summary's "For:" line: the household's profiles that are on, in the page's words ("" when none).
  function profilesFor(profiles) {
    const words = { toddler: 'toddler', sinus: 'sinus & allergy', runner: 'running' };
    return Object.keys(words).filter(k => profiles && profiles[k]).map(k => words[k]).join(', ');
  }

  // Sentences that name the home's region (config place.region) when it has one, else read neutrally.
  const smokeText = region => `Wildfire smoke over ${region || 'this area'}. When it is detected, outdoor PM2.5 is the risk.`;
  const smokeMapText = region => `NOAA Hazard Mapping: wildfire smoke over ${region || 'this area'}.`;
  const pollenBarsTitle = region => `Bars: the usual ${region ? region + ' ' : ''}season, peak in amber. Right: today's level from Google.`;

  // What each optional source adds, for its card and menu row when it's off (the page never mentions the config).
  const ADDS = {
    pollen: 'Adds daily pollen levels from Google.',
    smoke: 'Adds wildfire smoke from NOAA\u2019s satellite map.',
    nearby: 'Adds readings from public AirGradient monitors nearby.',
  };
  // A source that is off, or on but not set up: its card and status word, and one line on what it adds.
  // null when it is on and set up (its card then shows the reading, or an error). `pub`: a public monitor's page, where
  // pollen has no key, smoke is off outside North America and there is no road.
  // calendar: the card keeps its season calendar, greyed (pollen without a key).
  // needs_place: the home has no place yet, so the source can't look at anywhere ("Add your place").
  const NEEDS_PLACE = { wx: 'the weather', pollen: 'daily pollen levels', smoke: 'wildfire smoke', nearby: 'public monitors nearby' };
  function sourceOff(id, state, pub = false) {
    if (state === 'needs_place' && NEEDS_PLACE[id]) return { word: 'Off', line: `Add your place to see ${NEEDS_PLACE[id]}.`, calendar: id === 'pollen' };
    if (id === 'pollen' && (state === 'not_set_up' || (state === 'off' && pub))) return { word: 'Off', line: 'Needs a Google Pollen key', calendar: true };
    if (id === 'smoke' && state === 'off' && pub) return { word: 'Off', line: 'NOAA\u2019s smoke map covers North America only.' };
    if (id === 'road' && state === 'off' && pub) return { word: 'Off', line: 'Not available for public monitors yet.' };
    if (state === 'off') return { word: 'Off', line: id === 'road' ? 'No road set up.' : ADDS[id] || '' };
    return null;
  }

  // The sources this home uses, by id: pollen and smoke follow the config, the road follows the road, the indoor monitor
  // whether the view has one (a public monitor's page doesn't).
  function sourcesOn(sources, hasRoad, hasIndoor = true) {
    const s = sources || {};
    return [...(hasIndoor ? ['one'] : []), 'openair', 'wx', ...(s.pollen !== false ? ['pollen'] : []), ...(s.smoke !== false ? ['smoke'] : []), ...(hasRoad ? ['bqe'] : [])];
  }

  // hasIndoor/hasOutdoor: the monitors the view has; pub: a public monitor's page ("this monitor"), by default one
  // without an indoor monitor, as before homes could have one monitor.
  function sourcesLabel(sources, hasRoad, hasIndoor = true, hasOutdoor = true, pub = !hasIndoor) {
    const s = sources || {};
    const names = ['weather', ...(s.pollen !== false ? ['pollen'] : []), ...(s.smoke !== false ? ['smoke'] : []), ...(hasRoad ? ['traffic'] : [])];
    const list = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names[0];
    const mine = pub ? 'this monitor' : hasIndoor && hasOutdoor ? 'your 2 monitors' : 'your monitor';
    return `Sources: ${mine}${names.length > 1 ? ', ' : ' and '}${list}. Open to see them.`;
  }

  // The minutes without a reading after which a monitor is Offline: the server's (alert_rules.OFFLINE_AFTER, as APP.offline_after_min), so the dot and the Offline alert agree.
  const OFFLINE_FALLBACK_MIN = 60;   // a page without APP (a test, the token card): the same hour
  const offlineAfter = () => (typeof APP !== 'undefined' && APP && APP.offline_after_min) || OFFLINE_FALLBACK_MIN;

  // How fresh a monitor's latest reading is at `now`: Online up to 10 min, Late up to the Offline point (an hour), then Offline.
  // absent: the view has no such monitor (a public monitor's page has no indoor one): disabled, "Not set up", never red.
  function freshness(m, now, absent = false) {
    if (absent) return { tone: 'off', label: 'Not set up' };
    if (!m || !m.timestamp) return { tone: 'bad', label: 'Offline' };
    const mins = Math.round((now - new Date(m.timestamp)) / 60000);
    if (mins <= 10) return { tone: 'good', label: 'Online' };
    if (mins <= offlineAfter()) return { tone: 'warn', label: `Late · ${mins} min` };
    return { tone: 'bad', label: 'Offline' };
  }

  // The Home pill's two monitor pictures, each with its freshness dot. `place` is APP.place (indoor null: the view has
  // no indoor monitor, drawn disabled); `icons` the pictures by id ('one', 'openair'). An indoor-only home (outdoor null)
  // greys the outdoor picture too and names where its outdoor PM2.5 comes from (`outWords`, sourceLine's menu words).
  function monitorPill(place, indoor, outdoor, now, icons, outWords) {
    const noOut = place.outdoor === null;
    // an indoor-only home's outdoor slot is its source: live when a chosen public monitor reports, greyed for an estimate
    return [['one', 'Indoor · AirGradient ONE', indoor, place.indoor === null], ['openair', noOut ? 'Outdoor PM2.5' : 'Outdoor · AirGradient Open Air', outdoor, noOut && !(outdoor && outdoor.timestamp)]]
      .map(([id, name, m, absent]) => { const f = freshness(m, now, absent), label = id === 'openair' && noOut && outWords ? outWords : f.label;
        return `<span class="vhw${f.tone === 'off' ? ' off' : ''}" data-tip="${name}: ${label}">${(icons && icons[id]) || ''}<i class="${f.tone}"></i></span>`; }).join('');
  }

  // How many of the view's monitors are live, in words and as a tone for the avatar's dot: "2 monitors live" (good),
  // "1 of 2 monitors live" (warn), "1 monitor, not live" (bad). A disabled monitor (tone off) isn't counted.
  function monitorsLive(states) {
    const have = states.filter(f => f.tone !== 'off'), ok = have.filter(f => f.tone === 'good').length, n = have.length;
    const tone = ok === n ? 'good' : ok ? 'warn' : 'bad';
    if (ok === n) return { text: `${n} monitor${n === 1 ? '' : 's'} live`, tone };
    return { text: n === 1 ? '1 monitor, not live' : `${ok} of ${n} monitors live`, tone };
  }

  // Where a monitor's reading comes from, the same words as localnet.WHERE, `setup.py --live` and `--status`.
  const WHERE_LOCAL = 'on your Wi-Fi', WHERE_CLOUD = 'cloud', WHERE_STALE = 'Not answering';
  const HOME_SERVER_FIX = "Run ./homeair home-server again on your computer";   // a stale row whose copy can't reach the monitors

  // A monitor's row in the open Home menu: its status words and tooltip, and whether the row is greyed (`off`: the view
  // has no such monitor). `tz` is the home's timezone for the tooltip's time.
  function monitorRow(m, now, absent, tz) {
    const f = freshness(m, now, absent);
    if (f.tone === 'off') return { tone: 'off', text: f.label, title: f.label, off: true };
    const mins = m && m.timestamp ? Math.max(0, Math.round((now - new Date(m.timestamp)) / 60000)) : null;
    const ago = mins === null ? '' : mins < 1 ? 'just now' : mins < MIN_PER_H ? `${mins} min ago` : `${Math.floor(mins / MIN_PER_H)} h ago`;
    const stale = !!(m && m.stale);
    // where it was read and how old it is, both on the row: a number is only as good as its source and age
    let text = f.tone === 'good' ? `Live · ${m && m.via === 'local' ? WHERE_LOCAL : WHERE_CLOUD}${ago ? ' · ' + ago : ''}` : f.label;
    if (stale) text = `${WHERE_STALE} · ${ago || 'no reading'}`;   // keeps the numbers: the page still shows the last reading
    const title0 = m && m.timestamp ? 'Last reading ' + new Date(m.timestamp).toLocaleString('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit', month: 'short', day: 'numeric' }) : 'No reading';
    const title = stale && m.fix === 'home_server' ? `${title0}. ${HOME_SERVER_FIX}` : title0;
    return { tone: stale && f.tone === 'good' ? 'warn' : f.tone, text, title, off: false };
  }

  // ── A home with one monitor ──
  const NO_OUT_YET = 'No outdoor reading yet';   // an indoor-only home's outdoor card before its source arrives
  const NB_USED = 'used for your outdoor PM2.5';   // the tag on the public monitor an indoor-only home reads
  const ESTIMATE_NOW_MIN = 90;   // minutes: how old the summary's last model hour may be and still read as now (the model is hourly)
  const NEEDS_INDOOR = 'Needs an indoor monitor';   // the summary's state for Toddler on an outdoor-only home (summary.py)

  // "2", "1.1": a distance in km with at most one decimal and no trailing ".0", as the summary's sentences print it.
  const kmText = d => String(Math.round(d * 10) / 10);

  // Where an indoor-only home's outdoor PM2.5 comes from, in the page's words: `source` is /api/current's outdoor entry's
  // "source" ({kind: monitor|area|model, name, distance_km, area_count, fallback}). name/sub: the outdoor card's name line;
  // menu: the Home menu's words; estimate: the card shows an estimate, not a monitor's readings; down: the card's status
  // when the chosen monitor's reading isn't used (fallback: kind is then the estimate, name and distance still the
  // monitor's): "monitor" (or true), it isn't reporting; "list", AirGradient didn't answer, so the monitor isn't blamed.
  // Plain text: the public monitor's name is its owner's, so whoever puts it in HTML escapes it. null without a source.
  function sourceLine(source) {
    if (!source || !source.kind) return null;
    const name = typeof source.name === 'string' ? source.name.trim() : '';
    const d = typeof source.distance_km === 'number' && Number.isFinite(source.distance_km) ? `${kmText(source.distance_km)} km` : '';
    const chosen = ['Nearby public monitor', d].filter(Boolean).join(', ');
    if (source.kind === 'monitor' && !source.fallback) return { name: 'Nearby public monitor', sub: [name, d].filter(Boolean).join(', '), menu: chosen, estimate: false, down: null };
    const n = source.area_count;
    return {
      name: source.kind === 'model' ? 'Estimate for your area (Open‑Meteo)' : 'Estimate for your area',   // a non-breaking hyphen: one word on a phone
      sub: source.kind === 'area' && n > 0 ? `from ${n} public monitor${n === 1 ? '' : 's'}` : '',
      menu: source.fallback ? chosen : 'Estimate for your area', estimate: true,
      down: source.fallback === 'list' ? "AirGradient didn't answer · showing an estimate for your area"
        : source.fallback ? `${name || 'The nearby public monitor'} isn't reporting · showing an estimate for your area` : null,
    };
  }

  // The source's status on the outdoor card (`card`, like freshness()) and in the Home menu (`row`, like monitorRow()):
  // a public monitor's freshness; an estimate in grey ("Estimate"); a chosen monitor that isn't reporting (or AirGradient
  // not answering for it) in amber, never red.
  // No source entry (/api/current didn't send one): grey, "No outdoor reading yet", never red.
  function sourceStatus(source, m, now, tz) {
    if (!source) return { card: { tone: 'off', label: NO_OUT_YET }, row: { tone: 'neutral', text: 'No reading yet', title: NO_OUT_YET, off: false } };
    const w = sourceLine(source);
    if (w && w.down) return { card: { tone: 'warn', label: w.down }, row: { tone: 'warn', text: source.fallback === 'list' ? 'No answer' : 'Not reporting', title: w.down, off: false } };
    if (w && w.estimate) return { card: { tone: 'neutral', label: 'Estimate' }, row: { tone: 'neutral', text: 'Estimate', title: w.name, off: false } };
    return { card: freshness(m, now), row: monitorRow(m, now, false, tz) };
  }

  // A monitor's History request, or null for an outdoor entry with no history of its own (an estimate has no locationId).
  function histUrl(m, from, to) {
    if (!m || m.locationId === null || m.locationId === undefined) return null;
    return `/api/history/${m.locationId}?from=${from.toISOString()}&to=${to.toISOString()}`;
  }

  // An estimate's PM2.5 now: the summary's last model hour (its day chart's past, `tl` = summary.timeline) when it is
  // this hour's, as {pm, at: that hour}; null otherwise (the card then shows "—"). The page never makes up a number.
  function estimateNow(tl, now) {
    const past = tl && tl.pm && tl.pm.source === 'model' && Array.isArray(tl.pm.past) ? tl.pm.past : [];
    const last = past[past.length - 1];
    if (!last) return null;
    const mins = (now - Date.parse(last[0])) / 60000;
    return mins >= 0 && mins <= ESTIMATE_NOW_MIN && typeof last[1] === 'number' ? { pm: last[1], at: last[0] } : null;
  }

  // The one line under an estimate's card: what it covers, so the greyed rows read as expected (rule 11).
  const estimateNote = weather => 'The estimate covers PM2.5 only.' + (weather ? ' Temperature and humidity are Open‑Meteo’s weather.' : '');

  // The page's two entries from /api/current: the home's indoor and outdoor ones. A view without an indoor monitor takes
  // none (whatever the token sees); an indoor-only home takes the source entry the server added, not a monitor's row.
  function pickEntries(current, noIndoor, noOutdoor) {
    const rows = Array.isArray(current) ? current : [];
    return { indoor: noIndoor ? null : rows.find(m => m && m.locationType === 'indoor') || null,
      outdoor: (noOutdoor ? rows.find(m => m && m.source) : rows.find(m => m && m.locationType === 'outdoor')) || null };
  }

  // Whether a Home menu row is greyed: a monitor the view doesn't have (tone off), or a source that is off or not set up.
  function rowOff(tone, text) {
    return tone === 'off' || (tone === 'neutral' && /^(Off|Not set up)$/.test(text));
  }

  // The neighborhood's rows: `you` is the home's own outdoor monitor (its ids in `ownIds`; an indoor-only home has none,
  // so no You row), `others` the rest. The public monitor an indoor-only home uses (`usedId`) stays among the others,
  // marked `used` so its row and its map label say so.
  function nbSplit(live, ownIds, usedId) {
    const own = new Set((ownIds || []).filter(id => id !== null && id !== undefined));
    return { you: live.find(n => own.has(n.locationId)) || null,
      others: live.filter(n => !own.has(n.locationId)).map(n => usedId !== null && usedId !== undefined && n.locationId === usedId ? { ...n, used: true } : n) };
  }

  // A profile the home picked that can't work with its monitors: its reason (the Home menu's tip), else null.
  function profileOff(id, hasIndoor) {
    return ['toddler', 'asthma', 'over65'].includes(id) && !hasIndoor ? NEEDS_INDOOR : null;
  }

  // The greyed indoor card's status line and label: a home without an indoor monitor, or a public monitor's page.
  function ghostWords(pub) {
    return pub ? { status: 'Public monitors are outdoor only', aria: 'Indoor: none, this is a public outdoor monitor' }
      : { status: 'Not set up', aria: 'Indoor: no indoor monitor' };
  }

  // A link from AirGradient's data, made safe to put in an href: https:// added when it has no scheme; '' unless http(s).
  function safeUrl(raw) {
    let url = raw ? String(raw).trim() : '';
    if (url && !/^[a-z][a-z0-9+.-]*:/i.test(url)) url = 'https://' + url.replace(/^\/\//, '');
    return /^https?:\/\/[^\s"'<>]+$/i.test(url) ? url : '';
  }

  // The credit AirGradient's public data (CC-BY-SA 4.0) asks for, under the neighborhood table. A monitor's owner is
  // named in its open row (nbDetailHTML) when the map gives one, and every row links to it on AirGradient's map. The
  // demo's monitors are made up.
  function creditHtml(isDemo) {
    if (isDemo) return 'Made-up monitors for the demo';
    const a = (href, text) => `<a href="${href}" target="_blank" rel="noopener">${text}</a>`;
    return `Data provided by ${a('https://www.airgradient.com', 'AirGradient')} · Licensed under ${a('https://creativecommons.org/licenses/by-sa/4.0/', 'CC-BY-SA 4.0')}`;
  }

  // ── A public monitor's page (the demo's ?monitor=<id>) ──
  const MAP_PAGE = 'https://www.airgradient.com/map/';
  const icon = d => `<svg class="i" viewBox="0 0 24 24" aria-hidden="true">${d}</svg>`;

  // The monitor card's last line: its owner (linked to their page when they have one), the map, the licence (CC BY-SA).
  function monitorCredit(pub, esc) {
    const name = pub && typeof pub.contributor === 'string' ? pub.contributor.trim() : '', url = safeUrl(pub && pub.url);
    const who = !name ? '' : url ? `<a href="${esc(url)}" target="_blank" rel="noopener"><b>${esc(name)}</b></a>` : `<b>${esc(name)}</b>`;
    return `Shared ${who ? `by ${who} ` : ''}on <a href="${MAP_PAGE}" target="_blank" rel="noopener">AirGradient's public map</a> · CC BY-SA`;
  }

  // The indoor monitor's slot when the view has none: what would go there, and how to get it.

  // History for a public monitor that AirGradient's map has no past readings for: one line instead of empty charts.
  function noHistoryHTML() {
    return `<span class="mc-ph-ic">${icon('<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l3 2"/>')}</span>` +
      `<div><b>No past readings for this monitor</b><span>AirGradient's map has none for it right now. Today's forecast is in the summary.</span></div>`;
  }

  // The neighborhood's words for the monitor the page shows: "This" on a public monitor's page, "You" at home.
  function selfWords(pub) {
    return pub ? { row: 'This', map: 'This monitor', legend: 'This monitor', block: 'this monitor', near: 'this monitor' }
      : { row: 'You', map: 'You', legend: 'Your monitor', block: 'your block', near: 'home' };
  }

  // A neighbor's PM2.5: AirGradient's corrected reading (the server adds it, server._fetch_nearby), else the raw one.
  // The same basis as the home's own monitors (app.js reads pm02_corrected first), so the table compares like with like.
  function nbPm(n) {
    const has = v => v !== null && v !== undefined && !Number.isNaN(v);
    return n && has(n.pm02_corrected) ? n.pm02_corrected : n && has(n.pm02) ? n.pm02 : null;
  }

  // The shown monitor's row reads what its card reads: when it is the view's outdoor monitor, the card's PM2.5 (`cardPm`,
  // app.js reading()), so the row, the lead and the map label match the card. Any other row comes back as it came.
  function nbYou(you, outdoor, cardPm) {
    return you && outdoor && you.locationId === outdoor.locationId ? { ...you, pm02_corrected: cardPm } : you;
  }

  // The neighborhood's lead: said only when the comparison changes a decision ('' otherwise). `you` is the shown
  // monitor's row (or null), `others` the nearby ones, `limit` the PM2.5 limit, `self` selfWords(), f.esc/pm/num formatters.
  function nbLead(you, others, limit, self, f) {
    const vals = others.map(nbPm).sort((x, y) => x - y);
    const median = vals.length ? vals[Math.floor(vals.length / 2)] : null;
    const over = others.filter(n => pmOver(nbPm(n), limit)).sort((x, y) => x.distance_km - y.distance_km);
    const mine = you ? nbPm(you) : null;
    if (median != null && pmOver(median, limit)) {
      return `<b class="warn">The whole area is elevated</b> (typical nearby reading ${f.num(median)} µg/m³). That points to something regional, such as wildfire smoke, not a source near ${self.near}.`;
    }
    if (you && median != null && pmOver(mine, limit) && mine > median * 2) {
      return `<b class="warn">${cap(self.block)} reads well above the area</b> (${f.pm(mine)} against a typical ${f.pm(median)}). That points to a source close to ${self.near}, such as construction or a neighbor's smoke; road exhaust barely changes PM2.5.`;
    }
    if (over.length) {
      const n0 = over[0];
      return `<b class="warn">${over.length === 1 ? 'One nearby monitor is' : over.length + ' nearby monitors are'} over the ${limit} µg/m³ limit</b>: the nearest is ${f.esc(n0.locationName)}, ${f.pm(n0.distance_km)} km away.${you && mine <= limit ? ` ${cap(self.block)} is still clean.` : ''}`;
    }
    return '';
  }

  const NB_RADIUS_KM = 15;   // how far the public monitors are listed (the server's nearby radius)
  // The table's "Show more" button, collapsed: how many more rows, and how many public monitors there are in all.
  function nbMoreText(extra, total) {
    return `Show ${extra} more of ${total} within ${NB_RADIUS_KM} km`;
  }
  // Without a "Show more" button (8 monitors or fewer), the count goes in front of the credit line under the table
  function nbCountText(total) {
    return total > 0 ? `${total} public monitor${total === 1 ? '' : 's'} within ${NB_RADIUS_KM} km` : '';
  }

  const NB_COLS = 8;   // the neighborhood table's columns (dot, dist, location, PM2.5, temp, humidity, bar, toggle): the open band spans them
  const MIN_PER_H = 60;   // minutes in an hour: a last reading over an hour old reads "1 h 25 min ago"
  const ARROW = icon('<path d="M7 17 17 7"/><path d="M8 7h9v9"/>'), CHEVRON = icon('<path d="m6 9 6 6 6-6"/>');

  // One neighborhood row. `isYou`: the shown monitor's own row (named `name`, labelled self.row); `scale` has the
  // PM2.5 limit, the bar's full scale (barMax) and the limit's place on it (limPct); f.esc/pm/num/temp format values.
  // A real monitor (one with the server's map_url) gets a small link to it on AirGradient's map, and a chevron that opens
  // it in place (`open`: the band follows the row, nbDetailHTML). The shown monitor and the demo's made-up ones don't open.
  function nbRowHTML(n, isYou, self, name, scale, f, open = false) {
    const pm = nbPm(n);
    const tone = pmOver(pm, scale.limit) ? 'warn' : 'good';
    const has = v => v !== null && v !== undefined && !Number.isNaN(v);
    const url = safeUrl(n.map_url), can = !isYou && !!url;
    const ext = url ? ` <a class="nb-ext" href="${f.esc(url)}" target="_blank" rel="noopener" title="Open on AirGradient's map" aria-label="Open ${f.esc(n.locationName)} on AirGradient's map">${ARROW}</a>` : '';
    const cls = [isYou ? 'you' : '', can ? 'nb-can' : '', can && open ? 'nb-open' : ''].filter(Boolean).join(' ');
    const toggle = can ? `<button type="button" class="nb-tgb" aria-expanded="${!!open}" aria-controls="${nbDetailId(n)}" aria-label="Details: ${f.esc(n.locationName)}">${CHEVRON}</button>` : '';
    return `<tr class="${cls}" data-id="${Number(n.locationId)}"><td class="dot"><i></i></td><td class="dist">${isYou ? self.row : f.num(n.distance_km) + ' km'}</td>` +
      `<td class="loc" title="${f.esc(n.locationName)}">${f.esc(isYou ? name : n.locationName)}${n.used ? `<span class="nb-used"> · ${NB_USED}</span>` : ''}${ext}</td>` +
      `<td class="r pm ${tone}">${f.pm(pm)}</td><td class="r">${has(n.atmp) ? f.temp(n.atmp) : '—'}</td><td class="r">${has(n.rhum) ? Math.round(n.rhum) + '%' : '—'}</td>` +
      `<td class="nbbar"><span style="--lim:${scale.limPct}%"><i style="width:${Math.max(1.5, pm / scale.barMax * 100).toFixed(1)}%" class="${tone}"></i></span></td>` +
      `<td class="nb-tg">${toggle}</td></tr>` + (can && open ? nbDetailHTML(n, scale, f) : '');
  }

  // The open band's id, which its row's toggle names in aria-controls. locationId is AirGradient's number.
  const nbDetailId = n => `nbd-${Number(n.locationId)}`;

  // An open neighbor row's band. On a phone: PM2.5 now with its word, humidity and temperature (the columns a phone
  // hides), the owner and the last reading, then the action full width. On a wide screen (app.css) one line: the word,
  // the owner, the last reading, the action at the right. One action: the monitor on AirGradient's map.
  // `scale.limit`/`scale.high` are the home's PM2.5 limits; f.when(timestamp) is lastReadingText at the page's clock.
  function nbDetailHTML(n, scale, f) {
    const has = v => v !== null && v !== undefined && !Number.isNaN(v);
    const pm = nbPm(n), lvl = pmLevel(pm, { pm: scale.limit, pm_high: scale.high });
    const owner = typeof n.publicContributorName === 'string' ? n.publicContributorName.trim() : '';
    const when = f.when ? f.when(n.timestamp) : '';
    const meta = [owner && `Shared by ${f.esc(owner)}`, when && `${owner ? 'last' : 'Last'} reading ${f.esc(when)}`].filter(Boolean).join(' · ');
    return `<tr class="nb-detail" id="${nbDetailId(n)}"><td colspan="${NB_COLS}"><div class="nbd">` +
      `<dl class="nbd-kv"><div><dt>PM2.5 now</dt><dd class="${lvl.tone}">${f.pm(pm)} <small>µg/m³</small> · ${lvl.word}</dd></div>` +
      `<div><dt>Humidity</dt><dd>${has(n.rhum) ? Math.round(n.rhum) + '%' : '—'}</dd></div>` +
      `<div><dt>Temperature</dt><dd>${has(n.atmp) ? f.temp(n.atmp) : '—'}</dd></div></dl>` +
      `<p class="nbd-meta"><b class="nbd-band ${lvl.tone}">${lvl.word}</b>${meta ? `<span class="nbd-sep"> · </span>${meta}` : ''}</p>` +
      `<a class="nbd-q" href="${f.esc(safeUrl(n.map_url))}" target="_blank" rel="noopener">${ARROW}Open on AirGradient's map</a></div></td></tr>`;
  }

  // A neighbor's last reading for its open row: "7:38 AM, 7 min ago" in the home's timezone `tz`, at `now`. '' without one.
  function lastReadingText(ts, now, tz) {
    const t = ts ? new Date(ts) : null;
    if (!t || Number.isNaN(t.getTime())) return '';
    const mins = Math.max(0, Math.round((now - t) / 60000)), h = Math.floor(mins / MIN_PER_H), m = mins % MIN_PER_H;
    const ago = mins < 1 ? 'just now' : !h ? `${mins} min ago` : m ? `${h} h ${m} min ago` : `${h} h ago`;
    return `${t.toLocaleTimeString('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit' })}, ${ago}`;
  }

  // The pollen card's season calendar: the home's usual seasons (config dates, [month, day]) across the year, today's
  // mark, today's level per type from Google (`levels`; "—" without one) and a line on what's in season and what's next.
  // `now` is the home's local date and time. '' when there are no seasons.
  function pollenSeasonHTML(seasons, levels, now, limits, region, esc) {
    if (!seasons || !seasons.length) return '';
    const y = now.getFullYear();
    const doy = d => Math.round((d - new Date(y, 0, 1)) / 864e5), at = ([m, dd], yr = y) => new Date(yr, m - 1, dd);
    const today = doy(now), pct = n => (n / 365 * 100).toFixed(2);
    const fmt = d => { const m = d.toLocaleDateString('en-US', { month: 'long' }), n = d.getDate(); return n <= 10 ? `early ${m}` : n <= 20 ? `mid-${m}` : `late ${m}`; };
    const active = seasons.filter(p => now >= at(p.start) && now <= at(p.end));
    // the next season to start (this year or next)
    const next = seasons.map(p => { const st = at(p.start), s2 = st > now ? st : at(p.start, y + 1); return { ...p, when: s2 }; }).sort((a, b) => a.when - b.when)[0];
    const weeks = Math.round((next.when - now) / 6048e5), months = Math.round((next.when - now) / (30.4 * 864e5));
    const inTime = weeks <= 6 ? `in about ${weeks} week${weeks === 1 ? '' : 's'}` : `in about ${months} months`;
    let line;
    if (active.length) {
      const p = active[0], inPeak = now >= at(p.peak[0]) && now <= at(p.peak[1]);
      line = `<b>Now: ${p.name.toLowerCase()} season</b>${inPeak ? ', at its peak' : now < at(p.peak[0]) ? `, peaks in ${at(p.peak[0]).toLocaleDateString('en-US', { month: 'long' })}` : ', easing off'}, until ${fmt(at(p.end))}. Next: ${next.name.toLowerCase()} from ${fmt(next.when)}.`;
    } else line = `<b>Next: ${next.name.toLowerCase()} pollen</b>, usually from ${fmt(next.when)} (${inTime}).`;
    const lvl = i => ['None', 'Very low', 'Low', 'Moderate', 'High', 'Very high'][i] || '—';
    const level = name => { const t = (levels || []).find(x => x.name === name), i = t ? (t.index || 0) : null; return i == null ? '—' : `<b class="${pollenHigh(i, limits) ? 'warn' : i ? 'good' : ''}">${lvl(i)}</b>`; };
    return `<div class="ps-grid" title="${esc(pollenBarsTitle(region))}">${seasons.map(p => `<div class="ps-row"><span>${p.name}</span><div class="ps-track">
      <i class="ps-season" style="left:${pct(doy(at(p.start)))}%;width:${pct(doy(at(p.end)) - doy(at(p.start)))}%"></i>
      <i class="ps-peak" style="left:${pct(doy(at(p.peak[0])))}%;width:${pct(doy(at(p.peak[1])) - doy(at(p.peak[0])))}%"></i></div>${level(p.name)}</div>`).join('')}
      <div class="ps-row ps-months"><span></span><div class="ps-track">${[0, 3, 6, 9].map(i => `<em style="left:${pct(doy(new Date(y, i, 1)))}%">${new Date(y, i, 1).toLocaleDateString('en-US', { month: 'short' })}</em>`).join('')}</div><span></span></div>
      <div class="ps-today" style="--x:${pct(today)}" title="Today"></div></div>
    <p class="ps-line">${line}</p>`;
  }

  // Whether a pollen level (0 to 5) reaches the home's pollen limit (APP.limits.pollen, [limits] pollen in the config).
  function pollenHigh(index, limits) {
    return index != null && index >= limits.pollen;
  }

  // PM2.5 against a limit as the server does it (summary.py: round(v) > limit): the page shows the reading rounded,
  // so 15.3 reads "15", which isn't over 15.
  function pmOver(v, limit) {
    return Math.round(v) > limit;
  }

  const SKY_KINDS = ['smoke', 'exhaust', 'particles', 'pollen', 'damp'];   // the sky's condition kinds, strongest first
  const SKY_LABELS = { smoke: 'Smoke', particles: 'Fine particles', pollen: 'Pollen high', damp: 'Damp inside' };   // their words in the sky line (exhaust names its road)

  // All current sky conditions, in stable order (smoke, exhaust, fine particles, pollen, damp). Optional context never
  // substitutes for a measured PM/RH reading. Outdoor PM2.5 over the home's limit is one kind only: smoke, else a
  // reaching road's exhaust, else fine particles (no source named).
  function skyConditions({ pm, rh, ctx, limits, road }) {
    const context = ctx || {}, status = context.status || {};
    const available = id => !['off', 'error', 'not_set_up'].includes(status[id]);
    const conditions = [];
    const smoke = Number.isFinite(pm) && (pmOver(pm, limits.pm_high) ||
      (available('smoke') && context.smoke && context.smoke.detected === true && pmOver(pm, limits.pm)));
    if (smoke) conditions.push({ kind: 'smoke', label: SKY_LABELS.smoke, road: null });

    let roadNow = null;
    if (available('road')) {
      if ('roads' in context) {
        const first = Array.isArray(context.roads) ? context.roads[0] : null;
        if (first && first.reaching === true) {
          const { name, short, side, reaching, strength } = first;
          roadNow = { name, short, side, reaching, strength };
        }
      } else if (road && context.road && context.road.toward && context.bqe && typeof context.bqe.traffic === 'string' && /^(PEAK|HIGH)/.test(context.bqe.traffic)) {
        roadNow = { name: road.name, short: road.name, side: null, reaching: true,
          strength: context.bqe.traffic.startsWith('PEAK') ? 'peak' : 'high' };
      }
    }
    if (roadNow) conditions.push({ kind: 'exhaust', label: `${roadNow.short} exhaust`, road: roadNow });
    if (!smoke && !roadNow && Number.isFinite(pm) && pmOver(pm, limits.pm)) conditions.push({ kind: 'particles', label: SKY_LABELS.particles, road: null });
    if (available('pollen') && Array.isArray(context.pollen) &&
        context.pollen.some(p => p && Number.isFinite(p.index) && pollenHigh(p.index, limits))) {
      conditions.push({ kind: 'pollen', label: SKY_LABELS.pollen, road: null });
    }
    if (Number.isFinite(rh) && rh > limits.rh_damp) conditions.push({ kind: 'damp', label: SKY_LABELS.damp, road: null });
    return conditions;
  }

  // The display menu's air preview on a home (Smoke, Exhaust, Fine particles, Pollen, Damp): the home's conditions with
  // that kind added in its place in skyConditions' order, or kept if it's already there. The home's readings and Summary
  // don't change; the sky shows the previewed kind (one outdoor kind in the sky, damp on the glass).
  function previewConditions(conditions, kind, { ctx, road } = {}) {
    if (!SKY_KINDS.includes(kind)) return conditions;
    if (conditions.some(c => c.kind === kind)) return conditions;
    let added = { kind, label: SKY_LABELS[kind], road: null };
    if (kind === 'exhaust') {
      // The home's nearest road (the first one in the context, else the configured one), named as the page names it.
      const first = ctx && Array.isArray(ctx.roads) ? ctx.roads[0] : null;
      const name = first ? first.short || first.name : road ? road.name : null;
      added = { kind, label: name ? `${name} exhaust` : 'Road exhaust',
        road: { name: first ? first.name : name, short: name, side: first ? first.side || null : null, reaching: true, strength: 'peak' } };
    }
    const rank = c => SKY_KINDS.indexOf(c.kind), at = SKY_KINDS.indexOf(kind);
    return [...conditions.filter(c => rank(c) < at), added, ...conditions.filter(c => rank(c) > at)];
  }

  // Only the first Summary item's action can lead a pass; unrelated actions leave every condition settled.
  function skyLeader(conditions, summary) {
    const first = summary && Array.isArray(summary.items) && summary.items[0];
    if (!first || !first.action || typeof first.action.text !== 'string' || !first.action.text.trim()) return null;   // the server sends action {text: null} for a row with nothing to do
    const active = kind => conditions.some(c => c.kind === kind);
    if (first.id === 'pm') return ['smoke', 'exhaust', 'particles'].find(active) || null;
    const kind = first.id === 'pollen' ? 'pollen' : first.id === 'traffic' ? 'exhaust'
      : first.id === 'rh' && first.facts && first.facts.dry === false ? 'damp' : null;
    return kind && active(kind) ? kind : null;
  }

  const PM_AQI_UNHEALTHY = 55.4;   // µg/m³: top of the US AQI band "Unhealthy for sensitive groups"; a display scale, not a limit
  // The outdoor card's word for a PM2.5 reading: the home's limits (APP.limits pm and pm_high), then the AQI band.
  function pmLevel(pm, limits) {
    if (pm == null || Number.isNaN(pm)) return { word: 'No reading', tone: 'muted' };
    if (!pmOver(pm, limits.pm)) return { word: 'Good', tone: 'good' };
    if (!pmOver(pm, limits.pm_high)) return { word: 'Moderate', tone: 'warn' };
    if (!pmOver(pm, PM_AQI_UNHEALTHY)) return { word: 'Unhealthy for sensitive groups', tone: 'warn' };
    return { word: 'Unhealthy', tone: 'bad' };
  }

  const READINGS_FRESH_MIN = 10;   // minutes: readings at most this old count as live (the logo's dot is green)
  // Whether the home's readings are fresh, for the logo (its dot, its name and hover: `status`) and the summary's age line
  // (`meta`). `stamp` is the last reading's time (null before any loaded), `now` the readings' clock, `tz` the home's timezone.
  function readingsState(stamp, now, { offline = false, failed = false, tz } = {}) {
    if (stamp == null) {
      if (offline) return { fresh: false, status: 'Offline', meta: failed ? 'Readings did not load' : 'Offline' };
      return failed ? { fresh: false, status: 'Readings did not load', meta: 'Readings did not load' } : { fresh: false, status: 'Loading readings', meta: '' };
    }
    const d = new Date(stamp), day = t => new Date(t).toLocaleDateString('en-US', { timeZone: tz });
    const at = day(d) === day(now) ? d.toLocaleTimeString('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit' })
      : d.toLocaleString('en-US', { timeZone: tz, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    const mins = Math.round((now - d) / 60000);
    const age = mins < MIN_PER_H ? `${mins} min old` : mins < 48 * MIN_PER_H ? `${Math.round(mins / MIN_PER_H)} h old` : `${Math.round(mins / 1440)} days old`;
    if (offline) return { fresh: false, status: `Offline · last reading ${at}`, meta: `Last reading ${at}` };
    if (mins > READINGS_FRESH_MIN) return { fresh: false, status: `Readings as of ${at}`, meta: age };
    return { fresh: true, status: 'Live readings', meta: '' };
  }

  // ── When the page asks the server again ──
  // The server fetches AirGradient at most every 5 minutes (sources.REFRESH_SECONDS) whatever the number of tabs. The
  // page asks it again when someone comes back to it (the tab shown again, the window focused, the network back) and
  // what it shows is older than that, when the Refresh button is pressed, and every 5 minutes while the tab is on
  // screen (recheckDue: a wall tablet stays current). A hidden tab never asks.
  const REFRESH_STALE_MS = 5 * 60 * 1000;
  function refreshDue({ hidden, last, now, staleMs = REFRESH_STALE_MS }) {
    return !hidden && now - last >= staleMs;
  }
  // The one timer: every REFRESH_STALE_MS a tab on screen asks the server again (its cache answers); hidden, never.
  function recheckDue({ visibility }) {
    return visibility === 'visible';
  }
  // A request that never answers must not stop the page: each fetch gives up after FETCH_TIMEOUT_MS, a whole refresh
  // after REFRESH_TIMEOUT_MS, and the next refresh then starts afresh.
  const FETCH_TIMEOUT_MS = 20 * 1000, REFRESH_TIMEOUT_MS = 60 * 1000;
  // The re-check comes 10 s after the server's 5 minutes, so it meets a cache that's due rather than one a moment short.
  const RECHECK_MS = REFRESH_STALE_MS + 10 * 1000;
  // One run of `run` at a time: a call while one is running gets that run. A run not settled after timeoutMs is
  // dropped (its promise rejects), so a stuck run never blocks the next call.
  function singleFlight(run, { timeoutMs = REFRESH_TIMEOUT_MS, timers = globalThis } = {}) {
    let current = null;
    return (...args) => {
      if (current) return current;
      let timer;
      const p = Promise.race([
        Promise.resolve().then(() => run(...args)),
        new Promise((_, reject) => { timer = timers.setTimeout(() => reject(new Error('timed out')), timeoutMs); }),
      ]).finally(() => { timers.clearTimeout(timer); if (current === p) current = null; });
      current = p;
      return p;
    };
  }
  // The re-check timer: armed while the tab is on screen, stopped while it's hidden. Each tick arms the next one
  // before it asks, so a refresh that hangs can't stop the timer.
  function recheckTimer({ refresh, visibility, ms = RECHECK_MS, timers = globalThis }) {
    let t = null;
    const stop = () => { if (t !== null) timers.clearTimeout(t); t = null; };
    const arm = () => { stop(); if (recheckDue({ visibility: visibility() })) t = timers.setTimeout(tick, ms); };
    function tick() {
      t = null;
      arm();
      if (recheckDue({ visibility: visibility() })) Promise.resolve().then(refresh).catch(() => {});
    }
    return { arm, stop, armed: () => t !== null };
  }

  // ---- The Neighborhood map's words for the roads (mock 114): a headline, then one line per followed road ----
  // `roads`: /api/context's rows (reaching first), `wind`: {from, kmh} or null, `tz`: the home's timezone.
  const point = deg => POINTS[Math.round(((deg % 360) + 360) % 360 / 45) % 8][0];   // the nearest of the eight points
  const goesTo = from => point(from + 180);   // where the exhaust goes: away from where the wind comes from
  const SUNRISE_ROUND_MIN = 15;   // minutes: a sunrise "until" is rounded, as the actions write it ("until about 6:45 AM")
  function clockAt(iso, tz, round = 0) {   // "11 AM", "6:45 AM", "noon", "midnight"
    let t = new Date(iso);
    if (round) t = new Date(Math.round(t / (round * 60e3)) * round * 60e3);
    const [h, m] = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: tz }).format(t).split(':').map(Number);
    if (!m && (h === 12 || h === 0)) return h ? 'noon' : 'midnight';
    return `${h % 12 || 12}${m ? ':' + String(m).padStart(2, '0') : ''} ${h < 12 ? 'AM' : 'PM'}`;
  }
  const possessive = name => cap(name) + (name.endsWith('s') ? '’' : '’s');
  function roadsHeadline(roads, wind, tz) {
    if (!roads.length || !wind) return '';
    const r = roads.find(x => x.reaching);
    if (!r) return 'Road exhaust is unlikely to reach you now.';
    const until = !r.until ? (r.until_why === 'steady' ? `for the next ${r.horizon_h} hours or more` : 'now') : r.why === 'calm' ? `until sunrise, about ${clockAt(r.until, tz, SUNRISE_ROUND_MIN)}` : `until ${clockAt(r.until, tz)}`;
    return `${possessive(r.name)} exhaust is likely to reach you ${until}.`;
  }
  function roadLine(r, wind, tz) {
    if (!wind) return '';
    const goes = goesTo(wind.from);
    if (r.reaching && r.why === 'calm') return `its exhaust stays low in the calm air before sunrise and drifts ${goes}, toward your home.`;
    if (r.reaching) {
      const then = r.until_why === 'wind' && r.wind_after != null ? ` At ${clockAt(r.until, tz)} the wind turns and carries it ${goesTo(r.wind_after)}, away from you.`
        : r.until_why === 'busy_end' ? ` After ${clockAt(r.until, tz)} the road is no longer busy.` : '';
      return `its exhaust blows ${goes}, toward your home.${then}`;
    }
    if (r.light_wind) return 'the wind is light, so its exhaust stays near the road.';
    if (r.toward_home) return `its exhaust blows ${goes}, toward your home, but ${r.busy_source === 'slow' ? 'there is no traffic jam on it now' : 'it’s outside its busy hours now'}.`;
    if (r.far_toward) return `its exhaust blows ${goes}. It is ${r.band || 'more than 500 m'} away, so its exhaust thins out before it reaches you.`;
    return `its exhaust blows ${goes}, away from you.`;
  }
  // the key's road entry: short names, street types shortened, at most two, then "+n"
  const KEY_ABBR = [[/ Boulevard$/, ' Blvd'], [/ Street$/, ' St'], [/ Avenue$/, ' Ave'], [/ Expressway$/, ' Expwy'], [/ Parkway$/, ' Pkwy'], [/ Drive$/, ' Dr']];
  function roadKeyNames(roads) {
    const names = roads.map(r => KEY_ABBR.reduce((n, [a, b]) => n.replace(a, b), r.short || r.name));
    return names.slice(0, 2).join(', ') + (names.length > 2 ? ` +${names.length - 2}` : '');
  }
  // What the map draws for a road, from the same flags as its line: 'reach' (likely exhaust), and in the grey "doesn't
  // reach you" style: 'away' (carried away), 'far' (toward home from 500 m or more: drawn to its reach only, so it
  // stops short of the home), 'near' (light wind: a thin haze along the road). A quiet road blowing toward the home
  // gets none: its plume would cover the home while the headline says unlikely.
  const plumeKind = r => r.reaching ? 'reach' : r.light_wind ? 'near' : r.far_toward ? 'far' : r.toward_home ? null : 'away';
  const windKey = wind => wind ? `Wind from the ${point(wind.from)} · ${Math.round(wind.kmh)} km/h` : '';

  const api = { MONITOR_PM_MAX, monitorPmText, monitorBarPercent, monitorCo2Level, roadsFollowedText, roadsWhenText, aroundLine, aroundStatus, refreshDue, recheckDue, singleFlight, recheckTimer, FETCH_TIMEOUT_MS, REFRESH_TIMEOUT_MS, RECHECK_MS, REFRESH_STALE_MS, readingsState, nbCountText, MAP_PAGE, NB_USED, NO_OUT_YET, pickEntries, rowOff, nbSplit, sourceLine, sourceStatus, histUrl, estimateNow, estimateNote, profileOff, ghostWords, pmOver, pmLevel, pollenHigh, skyConditions, skyLeader, previewConditions, creditHtml, freshness, monitorPill, monitorsLive, monitorRow, safeUrl, monitorCredit, noHistoryHTML, selfWords, nbPm, nbYou, nbLead, nbMoreText, nbRowHTML, nbDetailHTML, lastReadingText, pollenSeasonHTML, sourceOff, sourcesOn, sourcesLabel, smokeText, smokeMapText, pollenBarsTitle, profilesFor, bearingIn, compassIn, compassAway, hourRange, cap, roadClockText, roadWindText, roadWhyText, roadLabel, clockAt, roadsHeadline, roadLine, roadKeyNames, windKey, plumeKind };
  if (typeof module !== 'undefined' && module.exports) { module.exports = api; return; }
  Object.assign(root, api);
})(typeof window !== 'undefined' ? window : globalThis);
