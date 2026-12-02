// Location form, bounded autocomplete and interruptible real-map reveal.
(() => {
  'use strict';
  const S = HomeAirSetup, state = S.state, timing = state.lookup;
  const PHASE_MS = [3300, 2500, 6200]; // milliseconds: buildings rise → roads → moving exhaust and flat-map landing.
  const SAVED_ZOOM = 13, REVEAL_ZOOM = [SAVED_ZOOM, 14.15, SAVED_ZOOM], WORLD_ZOOM = 0;
  let field, options, selected = null, choices = [], active = -1;
  let debounce = null, pendingText = null, requestPromise = null, lastRequest = -Infinity, searchVersion = 0;
  let savedLabel = '', dirty = false, busy = false, viewVersion = 0, reveal = null;
  let editing = false, locationIntent = 0, roadSignature = '';
  let mapThreeD = false, mapMotionPaused = false, mapSwitching = false, mapControlsReady = false, mapControlVersion = 0;
  const located = () => state.place.lat != null;
  const center = () => [state.place.lon, state.place.lat];
  const flatZoom = () => NBMAP.flatZoom?.() ?? SAVED_ZOOM;
  const writable = () => state.capabilities.edit && !S.conflict;
  const error = message => { $('location-error').textContent = message || ''; $('location-error').hidden = !message; };
  function updateEditor() {
    const confirmed = located() && !editing;
    $('step-location').classList.toggle('setup-location-confirmed', confirmed);
    $('location-heading').classList.toggle('is-confirmed', confirmed);
    $('location-title').textContent = confirmed ? savedLabel : 'Where is your home located?';
    $('location-description').hidden = confirmed;
    $('location-form').hidden = confirmed;
    $('location-ways').hidden = confirmed;
    $('location-change').hidden = !confirmed;
    $('location-change').disabled = !writable() || busy || !!reveal;
  }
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
    $('location-next').hidden = !located() || !!reveal || editing;
    $('location-next').disabled = dirty || busy;
    $('location-restore').hidden = !located() || !editing;
    $('location-replay').disabled = dirty || busy || editing || document.body.dataset.mapReady === 'none';
    updateEditor();
    updateMapControls();
  }
  function updateMapControls() {
    $('location-map-controls').hidden = !located() || !!reveal || S.step !== 'location' || !mapControlsReady;
    for (const [id, pressed] of [['location-view-2d', !mapThreeD], ['location-view-3d', mapThreeD]]) {
      $(id).setAttribute('aria-pressed', String(pressed)); $(id).disabled = mapSwitching || dirty || busy;
    }
    const motion = $('location-map-motion'), reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
    motion.hidden = reduced || !['wind', 'near'].includes(NBMAP.exhaustKind?.());
    motion.disabled = mapSwitching || dirty || busy;
    motion.setAttribute('aria-pressed', String(mapMotionPaused));
    motion.setAttribute('aria-label', mapMotionPaused ? 'Resume map animation' : 'Pause map animation');
    motion.title = motion.getAttribute('aria-label');
  }
  function resetMapControls() {
    mapControlVersion++; mapThreeD = false; mapMotionPaused = false; mapSwitching = false; mapControlsReady = false;
    document.body.dataset.mapThreeD = 'false'; updateMapControls();
  }
  async function showMapControls() {
    const version = ++mapControlVersion;
    const ready = await NBMAP.ready?.();
    if (version !== mapControlVersion || reveal || S.step !== 'location') return;
    mapControlsReady = !!ready;
    if (ready) { NBMAP.endReveal?.(); NBMAP.resultMotion?.(!mapMotionPaused && !document.hidden); }
    updateMapControls();
  }
  async function setMapView(threeD) {
    if (!mapControlsReady || reveal || mapSwitching || dirty || busy || threeD === mapThreeD) return;
    const version = ++mapControlVersion;
    const button = $(threeD ? 'location-view-3d' : 'location-view-2d'), restoreFocus = document.activeElement === button;
    mapSwitching = true; updateMapControls();
    try {
      const result = await NBMAP.set3D(threeD);
      if (version !== mapControlVersion || S.step !== 'location' || reveal) return;
      mapThreeD = !!result; document.body.dataset.mapThreeD = String(mapThreeD);
      NBMAP.resultMotion?.(!mapMotionPaused && !document.hidden);
    } catch (_) {
      if (version !== mapControlVersion) return;
      mapThreeD = false; document.body.dataset.mapThreeD = 'false'; NBMAP.clearView?.();
      $('location-map-note').textContent = 'The 3D view is unavailable. You can still use the 2D map and continue.';
    } finally {
      if (version === mapControlVersion) {
        mapSwitching = false; updateMapControls(); NBMAP.resize();
        if (restoreFocus) button.focus({ preventScroll: true });
      }
    }
  }
  function choose(index) {
    const choice = choices[index]; if (!choice) return;
    locationIntent++;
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
  function scheduleSearch() {
    clearTimeout(debounce); pendingText = null;
    const query = field.value.trim();
    if (query.length < timing.min_chars || !writable() || busy) return;
    const job = { query: field.value, version: searchVersion };
    debounce = setTimeout(() => { if (document.activeElement === field) { pendingText = job; pumpSearch(); } }, timing.pause_ms);
  }
  function typed() {
    locationIntent++;
    if (reveal) finishReveal();
    selected = null; dirty = field.value !== savedLabel; searchVersion++; closeOptions(); searchStatus(); error(''); updateNext();
    scheduleSearch();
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
    locationIntent++;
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
      editing = false; updateEditor();
      $('location-title').focus({ preventScroll: true });
      updateMap(); startReveal(); // Saved settings and navigation never wait for visual tile preparation.
      return answer;
    })();
    S.pendingSave = task;
    try { await task; }
    catch (failure) { error(failure.message); $('location-map-note').textContent = located() ? 'Your saved location is kept.' : 'Choose a place to see your neighborhood.'; }
    finally { S.pendingSave = null; setBusy(false); }
  }
  function updateMap() {
    NBMAP.update(null, [], null, [], { located: located(), center: located() ? center() : [0, 0], zoom: located() ? SAVED_ZOOM : (NBMAP.worldZoom?.() ?? WORLD_ZOOM),
      point: state._private_point, rings: state.distance_rings_m });
    if (located()) NBMAP.roadsChanged();
    document.body.dataset.located = String(located());
  }
  const illustrationCopy = scene => scene.mode === 'calm' ? 'Illustration: calm air before sunrise.' : 'Illustration: wind toward your location during busy hours.';
  function roadSummary() {
    const roads = state.roads || [];
    if (roads.length) {
      const scene = document.body.dataset.mapReady === 'none' ? null : NBMAP.illustration?.();
      return { title: 'Mapped roads near your location', copy: scene ? illustrationCopy(scene) : '', hidden: !scene, replay: !!scene };
    }
    if (state.roads_status === 'not_built') return { title: 'Road data is not available for this area yet', copy: 'Your location is saved. Weather and other available sources can still be used.' };
    if (state.road_lookup === 'failed' || ['failed', 'unavailable'].includes(state.roads_status)) return { title: 'Road data could not be loaded', copy: 'Your location is saved. Home Air can retry the road download at its next start.' };
    return { title: 'No mapped major roads nearby', copy: 'Home Air found no mapped major road within 1 km. Other traffic may be nearby.' };
  }
  function renderResult() {
    const result = roadSummary(); $('location-result-title').textContent = result.title; $('location-result-copy').textContent = result.copy;
    $('location-result').hidden = !located() || !!reveal || !!result.hidden;
    $('location-replay').hidden = !result.replay;
  }
  function mapCaption() {
    if (document.body.dataset.mapReady === 'none') return located() ? 'The map is unavailable. Your saved location and road list are still available.' : 'The map is unavailable. You can still choose a place.';
    if (!located()) return 'Choose a place to see your neighborhood.';
    if (!state._private_point) return 'The map shows your approximate area.';
    const values = (state.distance_rings_m || []).map(value => value >= 1000 ? value / 1000 + ' km' : value + ' m');
    return 'Rings from your selected location: ' + values.slice(0, -1).join(', ') + ' and ' + values.at(-1) + '.';
  }
  function renderRoads() {
    const roads = state.roads || [], sourceIndex = NBMAP.illustration?.()?.sourceIndex;
    const ready = document.body.dataset.mapReady === '1';
    const signature = JSON.stringify([roads, sourceIndex, ready]);
    const list = $('location-roads'), more = $('location-other-roads'), others = $('location-other-list');
    if (signature === roadSignature) {
      list.hidden = !!reveal || !list.children.length; more.hidden = !!reveal || !others.children.length; return;
    }
    roadSignature = signature; list.replaceChildren(); others.replaceChildren();
    for (const [index, road] of roads.entries()) {
      const item = document.createElement('li'), title = document.createElement('b'), swatch = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      swatch.setAttribute('viewBox', '0 0 28 12'); swatch.setAttribute('aria-hidden', 'true'); swatch.classList.add('setup-road-key'); swatch.dataset.followed = String(road.on);
      const line = document.createElementNS('http://www.w3.org/2000/svg', 'path'); line.setAttribute('d', 'M2 6h24'); swatch.append(line);
      const button = document.createElement('button'); button.type = 'button'; button.className = 'setup-road-item'; button.setAttribute('aria-controls', 'nb-map');
      button.disabled = !ready;
      button.addEventListener('click', () => NBMAP.selectRoad?.(index));
      title.append(swatch, document.createTextNode(road.name)); button.append(title);
      const detail = document.createElement('span'); detail.textContent = [road.band, road.reason].filter(Boolean).join(' · '); button.append(detail); item.append(button);
      (index === sourceIndex ? list : others).append(item);
    }
    $('location-other-label').textContent = (list.children.length ? 'Other mapped roads' : 'Mapped roads') + ' (' + others.children.length + ')';
    list.hidden = !!reveal || !list.children.length; more.hidden = !!reveal || !others.children.length;
  }
  function finishReveal() {
    const restoreFocus = $('location-reveal').contains(document.activeElement);
    if (reveal) clearTimeout(reveal.timer);
    reveal = null; document.body.dataset.revealing = 'false'; NBMAP.stop(); NBMAP.detail?.(2); resetMapControls();
    $('nb-map').setAttribute('aria-busy', 'false'); delete document.body.dataset.revealPhase;
    if (located()) NBMAP.camera(center(), flatZoom(), 0);
    $('location-reveal').hidden = true;
    renderResult();
    $('location-map-note').textContent = mapCaption();
    renderRoads(); updateNext(); NBMAP.resize();
    if (restoreFocus && S.step === 'location') $('location-title').focus({ preventScroll: true });
    if (located()) showMapControls();
  }
  function revealText() {
    if (!reveal) return;
    const road = roadSummary(), scene = NBMAP.illustration?.();
    const phases = [
      ['Location saved', ''],
      [road.title, scene ? 'The label names the road used in this example.' : 'The map shows nearby roads.'],
      [scene ? 'How road exhaust can drift' : 'Road exhaust illustration unavailable',
        scene ? illustrationCopy(scene) :
        'The map shows nearby roads without a directional illustration. You can still continue.']
    ];
    $('location-phase').textContent = phases[reveal.phase][0]; $('location-fact').textContent = phases[reveal.phase][1];
  }
  function runPhase() {
    if (!reveal || reveal.paused || reveal.waiting) return;
    document.body.dataset.revealPhase = String(reveal.phase);
    revealText();
    NBMAP.detail?.(reveal.phase);
    if (NBMAP.playReveal) NBMAP.playReveal(reveal.phase, PHASE_MS[reveal.phase]-reveal.remaining, PHASE_MS[reveal.phase], PHASE_MS.slice(0,reveal.phase).reduce((a,b)=>a+b,0));
    else NBMAP.camera(center(), reveal.phase === 1 ? REVEAL_ZOOM[1] : flatZoom(), reveal.remaining);
    reveal.started = performance.now();
    reveal.timer = setTimeout(() => {
      if (!reveal) return;
      if (++reveal.phase === PHASE_MS.length) { finishReveal(); return; }
      reveal.remaining = PHASE_MS[reveal.phase]; runPhase();
    }, reveal.remaining);
  }
  async function startReveal() {
    viewVersion++; const version = viewVersion;
    resetMapControls(); NBMAP.clearView?.();
    $('location-result').hidden = true; $('location-roads').hidden = true; $('location-other-roads').hidden = true;
    if (matchMedia('(prefers-reduced-motion: reduce)').matches || !(state.roads || []).some(road=>road.on)) { finishReveal(); return; }
    document.body.dataset.revealing = 'true'; $('location-reveal').hidden = false;
    $('location-pause').textContent = 'Pause'; $('location-pause').setAttribute('aria-pressed', 'false');
    const animation = { phase: 0, remaining: PHASE_MS[0], started: 0, paused: false, waiting: true, timer: null };
    reveal = animation; updateNext();
    $('nb-map').setAttribute('aria-busy', 'true');
    $('location-phase').textContent = 'Location saved';
    $('location-fact').textContent = '';
    // Start in the selected neighborhood; the reveal introduces roads, rather than flying across the world.
    NBMAP.detail?.(0); NBMAP.resize();
    $('location-map-note').textContent = 'Preparing the neighborhood view…';
    try {
      await NBMAP.roadsChanged();
      if (NBMAP.ready && !await NBMAP.ready()) { if(reveal===animation)finishReveal(); return; }
      if (reveal!==animation || version!==viewVersion) return;
      NBMAP.camera(center(), flatZoom(), 0);
      if (NBMAP.prepareReveal && !await NBMAP.prepareReveal()) { if(reveal===animation)finishReveal(); return; }
    } catch (_) { if(reveal===animation)finishReveal(); return; }
    if (reveal !== animation || version !== viewVersion || S.step !== 'location') return;
    animation.waiting = false; $('nb-map').setAttribute('aria-busy', 'false'); $('location-map-note').textContent = mapCaption(); runPhase();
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
      field.addEventListener('focus', () => {
        if (!busy && !selected && field.value !== savedLabel) scheduleSearch();
      });
      $('location-change').addEventListener('click', () => {
        if (busy || reveal || !writable()) return;
        locationIntent++; editing = true; updateNext(); field.focus({ preventScroll: true });
      });
      $('location-form').addEventListener('submit', event => { event.preventDefault(); if (!field.value.trim()) { error('Enter an address or landmark with its city.'); field.focus(); return; } confirm({ query: field.value }); });
      $('location-device').addEventListener('click', () => {
        if (busy || !writable()) return;
        abandonSearch(); error('');
        if (!navigator.geolocation) { error('This browser cannot find your location. Enter an address or landmark instead.'); field.focus(); return; }
        const requestedView = viewVersion, requestedIntent = ++locationIntent;
        navigator.geolocation.getCurrentPosition(point => { if (requestedView === viewVersion && requestedIntent === locationIntent && S.step === 'location') confirm({ coordinates: { latitude: point.coords.latitude, longitude: point.coords.longitude } }); },
          () => { if (requestedView !== viewVersion || requestedIntent !== locationIntent || S.step !== 'location') return; error('Your location was not available. Enter an address or landmark instead.'); field.focus(); }, { timeout: 10000, maximumAge: 0 });
      });
      $('location-restore').addEventListener('click', () => { locationIntent++; field.value = savedLabel; selected = null; dirty = false; editing = false; abandonSearch(); error(''); updateNext(); $('location-title').focus({ preventScroll: true }); });
      $('location-next').addEventListener('click', () => { if (!dirty && !busy) S.afterSave('profiles'); });
      $('location-pause').addEventListener('click', togglePause);
      $('location-animation-skip').addEventListener('click', finishReveal);
      $('location-replay').addEventListener('click', () => { if (!dirty && !busy) startReveal(); });
      $('location-view-2d').addEventListener('click', () => setMapView(false));
      $('location-view-3d').addEventListener('click', () => setMapView(true));
      $('location-map-motion').addEventListener('click', () => {
        if (mapSwitching || dirty || busy) return;
        mapMotionPaused = !mapMotionPaused; NBMAP.resultMotion?.(!mapMotionPaused && !document.hidden); updateMapControls();
      });
      $('nb-map').addEventListener('transitionend', () => NBMAP.resize());
      document.addEventListener('homeair-map-reveal-reset', () => {
        if (reveal) finishReveal();
        else { resetMapControls(); if (located() && S.step === 'location') queueMicrotask(showMapControls); }
      });
      document.addEventListener('homeair-map-illustration', () => {
        revealText(); updateMapControls();
        if (!reveal && located()) { renderResult(); renderRoads(); }
      });
      matchMedia('(prefers-reduced-motion: reduce)').addEventListener('change', event => {
        if (event.matches && reveal) finishReveal();
        else updateMapControls();
      });
      document.addEventListener('visibilitychange', () => {
        if (document.hidden) { abandonSearch(); if (reveal && !reveal.paused) togglePause(); }
      });
      const updateMapNote = () => {
        if (busy || reveal?.waiting) return;
        updateNext();
        if (document.body.dataset.mapReady === 'none') { $('location-map-note').textContent = mapCaption(); renderResult(); renderRoads(); }
        else if (document.body.dataset.mapReady === '1') {
          $('location-map-note').textContent = mapCaption();
          renderResult();
          renderRoads();
          if (located() && !reveal && !mapControlsReady && S.step === 'location') showMapControls();
        }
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
      updateMap(); if (located()) finishReveal(); else updateNext();
    },
    leave() {
      locationIntent++;
      viewVersion++; if (!field) return;
      resetMapControls(); NBMAP.clearView?.();
      abandonSearch(); if (reveal) { clearTimeout(reveal.timer); reveal = null; NBMAP.stop(); }
      field.value = savedLabel; selected = null; dirty = false; error(''); updateNext();
      document.body.dataset.revealing = 'false';
    }
  };
})();
