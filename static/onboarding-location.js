// Location form, bounded autocomplete and interruptible real-map reveal.
(() => {
  'use strict';
  const S = HomeAirSetup, state = S.state, timing = state.lookup;
  const PHASE_MS = [3400, 4400, 4200]; // milliseconds: deliberate area → roads → wind introduction.
  const REVEAL_ZOOM = [11.7, 12.7, 13], SAVED_ZOOM = 13, WORLD_ZOOM = 1.8;
  let field, options, selected = null, choices = [], active = -1;
  let debounce = null, pendingText = null, requestPromise = null, lastRequest = -Infinity, searchVersion = 0;
  let savedLabel = '', dirty = false, busy = false, viewVersion = 0, context = null, reveal = null;
  const located = () => state.place.lat != null;
  const center = () => [state.place.lon, state.place.lat];
  const writable = () => state.capabilities.edit && !S.conflict;
  const error = message => { $('location-error').textContent = message || ''; $('location-error').hidden = !message; };
  function searchStatus(message = '', visible = false) {
    const node = $('location-search-status'); node.textContent = message; node.classList.toggle('vh', !visible);
  }

  function closeOptions() {
    options.hidden = true; field.setAttribute('aria-expanded', 'false'); field.removeAttribute('aria-activedescendant'); active = -1;
  }
  function abandonSearch() {
    clearTimeout(debounce); pendingText = null; searchVersion++; closeOptions();
    choices = []; options.replaceChildren(); searchStatus();
  }
  function setBusy(value) {
    busy = value;
    field.disabled = !writable(); field.readOnly = value;
    for (const id of ['location-find', 'location-device']) { $(id).disabled = !writable(); $(id).setAttribute('aria-disabled', String(value || !writable())); }
    $('location-form').setAttribute('aria-busy', String(value));
    $('location-find').textContent = value ? 'Finding…' : 'Find';
    updateNext();
  }
  function updateNext() {
    $('location-next').hidden = !located() || !!reveal;
    $('location-next').disabled = dirty || busy;
    $('location-restore').hidden = !located() || !dirty;
    $('location-replay').disabled = dirty || busy;
  }
  function choose(index) {
    const choice = choices[index]; if (!choice) return;
    selected = choice; field.value = choice.label; dirty = true;
    abandonSearch(); error(''); updateNext();
    searchStatus('Place selected. Choose Find to save the location.');
  }
  function showOptions(results, version, query) {
    if (version !== searchVersion || S.step !== 'location' || document.activeElement !== field || field.value !== query || busy) return;
    choices = results; options.replaceChildren(); active = -1;
    results.forEach((choice, index) => {
      const item = document.createElement('li'); item.id = 'location-option-' + index; item.role = 'option'; item.setAttribute('aria-selected', 'false'); item.textContent = choice.label;
      item.addEventListener('pointerdown', event => { event.preventDefault(); choose(index); }); options.append(item);
    });
    options.hidden = !results.length; field.setAttribute('aria-expanded', String(!!results.length));
    searchStatus(results.length ? results.length + ' place suggestions. Use the arrow keys to choose.' : 'No place suggestions. Add the city or choose a nearby landmark.', !results.length);
  }
  async function pumpSearch() {
    if (requestPromise || !pendingText) return;
    const job = pendingText; pendingText = null;
    if (job.version !== searchVersion || document.activeElement !== field || S.step !== 'location' || busy) return;
    const wait = timing.interval_ms - (performance.now() - lastRequest);
    if (wait > 0) { pendingText = job; debounce = setTimeout(pumpSearch, wait); return; }
    lastRequest = performance.now();
    requestPromise = fetch('/api/onboarding/location/suggestions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ query: job.query }) })
      .then(async response => { const body = await response.json(); if (!response.ok) throw new Error(body.error || 'Suggestions are unavailable.'); return body.suggestions || []; });
    try { showOptions(await requestPromise, job.version, job.query); }
    catch (_) {
      if (job.version === searchVersion && S.step === 'location' && document.activeElement === field) {
        closeOptions(); choices = []; options.replaceChildren();
        searchStatus('Place suggestions are unavailable. Try searching again shortly.', true);
      }
    } finally {
      // Space from completion: server arrival can be later than the browser's send timestamp.
      lastRequest = performance.now(); requestPromise = null; if (pendingText) pumpSearch();
    }
  }
  function typed() {
    if (reveal) finishReveal();
    selected = null; dirty = field.value !== savedLabel; searchVersion++; closeOptions(); searchStatus(); error(''); updateNext();
    clearTimeout(debounce); pendingText = null;
    const query = field.value.trim();
    if (query.length < timing.min_chars || !writable() || busy) return;
    const job = { query: field.value, version: searchVersion };
    debounce = setTimeout(() => { if (document.activeElement === field) { pendingText = job; pumpSearch(); } }, timing.pause_ms);
  }
  function keyboard(event) {
    if (event.key === 'Escape') { abandonSearch(); return; }
    if (event.key === 'Tab') { abandonSearch(); return; }
    if (options.hidden || !choices.length) return;
    if (event.key === 'Enter' && active >= 0) { event.preventDefault(); choose(active); return; }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    active = event.key === 'ArrowDown' ? (active + 1) % choices.length : (active <= 0 ? choices.length - 1 : active - 1);
    [...options.children].forEach((node, index) => node.setAttribute('aria-selected', String(index === active)));
    field.setAttribute('aria-activedescendant', 'location-option-' + active);
    options.children[active].scrollIntoView({ block: 'nearest' });
  }
  async function confirm(values) {
    if (busy || !writable()) return;
    abandonSearch(); error(''); setBusy(true);
    $('location-map-note').textContent = 'Saving your location and finding nearby roads…';
    const selectedBeforeSave = selected;
    const task = (async () => {
      // Let the one active suggestion call finish. Cancelling HTTP would not cancel its upstream request.
      if (requestPromise) try { await requestPromise; } catch (_) {}
      const wait = timing.interval_ms - (performance.now() - lastRequest);
      if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
      const answer = await S.post('location', { ...values, ...(selectedBeforeSave && !values.coordinates ? { suggestion_id: selectedBeforeSave.id, query: selectedBeforeSave.label } : {}) });
      S.pendingSave = null;
      savedLabel = [state.place.name, state.place.region].filter((value, index, all) => value && all.indexOf(value) === index).join(', ');
      field.value = savedLabel; dirty = false; selected = null;
      if (S.returnTo) { await S.afterSave('profiles'); return; }
      context = null; updateMap(); await startReveal();
      return answer;
    })();
    S.pendingSave = task;
    try { await task; }
    catch (failure) { error(failure.message); $('location-map-note').textContent = located() ? 'Your saved location is kept.' : 'Choose a place to see your neighborhood.'; }
    finally { S.pendingSave = null; setBusy(false); }
  }
  function updateMap() {
    const weather = context?.weather;
    const direction = weather?.wind_direction;
    const wind = typeof direction === 'number' && Number.isFinite(direction) ? direction : null;
    NBMAP.update(null, [], wind, context?.roads || [], { center: located() ? center() : [0, 20], zoom: located() ? SAVED_ZOOM : WORLD_ZOOM,
      point: state._private_point, rings: state.distance_rings_m });
    if (located()) NBMAP.roadsChanged();
    document.body.dataset.located = String(located());
  }
  async function loadContext() {
    if (!located()) return;
    const version = viewVersion, point = JSON.stringify(center());
    try {
      const response = await fetch('/api/context'); if (!response.ok) return;
      const value = await response.json();
      if (version !== viewVersion || point !== JSON.stringify(center()) || S.step !== 'location') return;
      context = value; updateMap();
    } catch (_) { /* Missing conditions never become a fabricated plume. */ }
  }
  function roadSummary() {
    const roads = state.roads || [];
    if (roads.length) return { title: roads.length + (roads.length === 1 ? ' nearby road' : ' nearby roads'), copy: 'Solid lines show roads used to estimate exhaust. Dotted lines show other nearby roads.' };
    if (state.roads_status === 'not_built') return { title: 'Road data is not available for this area yet', copy: 'Your location is saved. Weather and other available sources can still be used.' };
    if (state.road_lookup === 'failed' || ['failed', 'unavailable'].includes(state.roads_status)) return { title: 'Road data could not be loaded', copy: 'Your location is saved. Home Air can retry the road download at its next start.' };
    return { title: 'No main road within 1 km', copy: 'Your location is saved.' };
  }
  function mapCaption() {
    if (!located()) return 'Choose a place to see your neighborhood.';
    if (!state._private_point) return 'The map shows your approximate area.';
    const values = (state.distance_rings_m || []).map(value => value >= 1000 ? value / 1000 + ' km' : value + ' m');
    return 'The dot marks your selected location; rings show ' + values.slice(0, -1).join(', ') + ' and ' + values.at(-1) + '.';
  }
  function renderRoads() {
    const list = $('location-roads'); list.replaceChildren();
    for (const road of state.roads || []) {
      const item = document.createElement('li'), title = document.createElement('b'), swatch = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      swatch.setAttribute('viewBox', '0 0 28 12'); swatch.setAttribute('aria-hidden', 'true'); swatch.classList.add('setup-road-key'); swatch.dataset.followed = String(road.on);
      const line = document.createElementNS('http://www.w3.org/2000/svg', 'path'); line.setAttribute('d', 'M2 6h24'); swatch.append(line);
      title.append(swatch, document.createTextNode(road.name)); item.append(title);
      const detail = document.createElement('span'); detail.textContent = [road.band, road.reason].filter(Boolean).join(' · '); item.append(detail); list.append(item);
    }
    list.hidden = !list.children.length;
  }
  function finishReveal() {
    if (reveal) clearTimeout(reveal.timer);
    reveal = null; document.body.dataset.revealing = 'false'; NBMAP.stop(); NBMAP.detail?.(2);
    if (located()) NBMAP.camera(center(), SAVED_ZOOM, 0);
    $('location-reveal').hidden = true; $('location-result').hidden = !located();
    const result = roadSummary(); $('location-result-title').textContent = result.title; $('location-result-copy').textContent = result.copy;
    $('location-map-note').textContent = mapCaption();
    renderRoads(); updateNext(); NBMAP.resize();
  }
  function runPhase() {
    if (!reveal || reveal.paused || reveal.waiting) return;
    const road = roadSummary(), weather = context?.weather;
    const wind = weather && typeof weather.wind_direction === 'number' ? { from: weather.wind_direction, kmh: weather.wind_speed } : null;
    const phases = [
      [state.place.name, 'Your location is saved. Rings show distances from the selected point.'],
      [road.title, (state.roads || []).map(item => item.name).join(' · ') || road.copy],
      [wind ? windKey(wind) : 'Wind data is not available yet', wind ? 'Exhaust estimates use the solid roads, current wind and traffic hours.' : 'No exhaust plume is drawn without wind data.']
    ];
    $('location-phase').textContent = phases[reveal.phase][0]; $('location-fact').textContent = phases[reveal.phase][1];
    NBMAP.detail?.(reveal.phase); NBMAP.camera(center(), REVEAL_ZOOM[reveal.phase], reveal.remaining);
    reveal.started = performance.now();
    reveal.timer = setTimeout(() => {
      if (!reveal) return;
      if (++reveal.phase === PHASE_MS.length) { finishReveal(); return; }
      reveal.remaining = PHASE_MS[reveal.phase]; runPhase();
    }, reveal.remaining);
  }
  async function startReveal() {
    viewVersion++; const version = viewVersion; loadContext();
    $('location-result').hidden = true; $('location-roads').hidden = true;
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) { finishReveal(); return; }
    document.body.dataset.revealing = 'true'; $('location-reveal').hidden = false;
    $('location-pause').textContent = 'Pause'; $('location-pause').setAttribute('aria-pressed', 'false');
    const animation = { phase: 0, remaining: PHASE_MS[0], started: 0, paused: false, waiting: true, timer: null };
    reveal = animation; updateNext();
    $('location-phase').textContent = state.place.name;
    $('location-fact').textContent = 'Your location is saved. Rings show distances from the selected point.';
    // Start in the selected neighborhood; the reveal introduces roads, rather than flying across the world.
    NBMAP.detail?.(0); NBMAP.camera(center(), REVEAL_ZOOM[0], 0); NBMAP.resize();
    await NBMAP.roadsChanged();
    if (reveal !== animation || version !== viewVersion || S.step !== 'location') return;
    animation.waiting = false; runPhase();
  }

  function togglePause() {
    if (!reveal) return;
    reveal.paused = !reveal.paused;
    $('location-pause').textContent = reveal.paused ? 'Resume' : 'Pause'; $('location-pause').setAttribute('aria-pressed', String(reveal.paused));
    if (reveal.paused) { clearTimeout(reveal.timer); if (!reveal.waiting) reveal.remaining = Math.max(0, reveal.remaining - (performance.now() - reveal.started)); NBMAP.stop(); }
    else runPhase();
  }
  S.location = {
    init() {
      field = $('location-query'); options = $('location-options');
      savedLabel = located() ? [state.place.name, state.place.region].filter((value, index, all) => value && all.indexOf(value) === index).join(', ') : '';
      field.value = savedLabel;
      field.addEventListener('input', typed); field.addEventListener('keydown', keyboard);
      field.addEventListener('blur', abandonSearch);
      $('location-form').addEventListener('submit', event => { event.preventDefault(); if (!field.value.trim()) { error('Enter an address or landmark with its city.'); field.focus(); return; } confirm({ query: field.value }); });
      $('location-device').addEventListener('click', () => {
        if (busy || !writable()) return;
        abandonSearch(); error('');
        if (!navigator.geolocation) { error('This browser cannot find your location. Enter an address or landmark instead.'); field.focus(); return; }
        const requestedView = viewVersion;
        navigator.geolocation.getCurrentPosition(point => { if (requestedView === viewVersion && S.step === 'location') confirm({ coordinates: { latitude: point.coords.latitude, longitude: point.coords.longitude } }); },
          () => { if (requestedView !== viewVersion || S.step !== 'location') return; error('Your location was not available. Enter an address or landmark instead.'); field.focus(); }, { timeout: 10000, maximumAge: 0 });
      });
      $('location-restore').addEventListener('click', () => { field.value = savedLabel; selected = null; dirty = false; abandonSearch(); error(''); updateNext(); });
      $('location-next').addEventListener('click', () => { if (!dirty && !busy) S.afterSave('profiles'); });
      $('location-pause').addEventListener('click', togglePause);
      $('location-animation-skip').addEventListener('click', finishReveal);
      $('location-replay').addEventListener('click', () => { if (!dirty && !busy) startReveal(); });
      $('nb-map').addEventListener('transitionend', () => NBMAP.resize());
      document.addEventListener('visibilitychange', () => { if (document.hidden) { abandonSearch(); if (reveal && !reveal.paused) togglePause(); } });
      const updateMapNote = () => {
        if (busy) return;
        if (document.body.dataset.mapReady === 'none') $('location-map-note').textContent = 'The map is unavailable. You can still save a location and continue.';
        else if (document.body.dataset.mapReady === '1') $('location-map-note').textContent = mapCaption();
      };
      new MutationObserver(updateMapNote).observe(document.body, { attributes: true, attributeFilter: ['data-map-ready'] });
      $('location-map-note').textContent = 'Loading the map…';
      setBusy(false);
    },
    enter(next) {
      if (next !== 'location') return;
      if (state._point_needs_reload && state.capabilities.edit) {
        const query = new URLSearchParams({ step: 'location' }); if (S.returnTo) query.set('return', S.returnTo);
        location.assign('/setup?' + query); return;
      }
      updateMap(); if (located()) { finishReveal(); loadContext(); } else updateNext();
    },
    leave() {
      viewVersion++; if (!field) return;
      abandonSearch(); if (reveal) { clearTimeout(reveal.timer); reveal = null; NBMAP.stop(); }
      field.value = savedLabel; selected = null; dirty = false; error(''); updateNext();
      document.body.dataset.revealing = 'false';
    }
  };
})();
