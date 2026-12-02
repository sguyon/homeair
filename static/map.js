// Home Air: the Neighborhood map. Loaded only when the section nears the screen.
// MapLibre (open source) draws OpenFreeMap tiles: free, no key. Each followed road uses /api/road/route?i=.
// OpenStreetMap routes are drawn when available. Each followed road has a plume (mock 114): its likely exhaust when
// /api/context says it reaches home, else the same shape carried away, paler and greyer.
// Uses $, APP, apiUrl, state, has, PM_FINE, TZ and the table rows (data-id) from app.js, and bearingIn, selfWords, nbPm and plumeKind from home.js.
var NBMAP = (() => {
  // Setup can show private settings, so only execute the pinned npm distribution. Update both hashes with the version.
  const MAPLIBRE = 'https://cdn.jsdelivr.net/npm/maplibre-gl@4.7.1/dist/maplibre-gl';
  const MAPLIBRE_JS_SRI = 'sha384-SYKAG6cglRMN0RVvhNeBY0r3FYKNOJtznwA0v7B5Vp9tr31xAHsZC0DqkQ/pZDmj';
  const MAPLIBRE_CSS_SRI = 'sha384-MinO0mNliZ3vwppuPOUnGa+iq619pfMhLVUXfC4LHwSCvF9H+6P/KO4Q7qBOYV5V';
  const STYLE = { light: 'https://tiles.openfreemap.org/styles/positron', dark: 'https://tiles.openfreemap.org/styles/dark' };
  // the first view: the nearest FIT_NEAREST neighbors in view (the server sends them nearest first), FIT_PAD px inside
  // the map's edge, never wider than FIT_MIN_ZOOM (about the 15 km radius the server searches) and never closer than
  // the neighborhood scale the map always opened at (ZOOM_PHONE under 600 px wide, ZOOM_WIDE above)
  const FIT_NEAREST = 6, FIT_PAD = 40, FIT_MIN_ZOOM = 10.5;
  const ZOOM_PHONE = 12.1, ZOOM_WIDE = 12.7, PHONE_PX = 600;
  // Geodesic display rings: metres on a spherical Earth; rule distances come from the server.
  const EARTH_RADIUS_M = 6371000, RING_SEGMENTS = 96;
  const READY_MS = 10000; // maximum wait for a setup map style; saved location remains usable without it.
  const VIEW_MS = 1000; // milliseconds for the result's 2D/3D rotation; reduced motion changes the view immediately.
  const SETUP_FLAT_ZOOM = 13, SETUP_MAP_PAD_PX = 56; // flat overview maximum and interior room for road names/controls.
  const SETUP_FRAME_M = 1000, WORLD_TILE_PX = 512; // frame listed roads within the declared 1 km discovery area, not distant route tails.
  const SETUP_FLAT_HEIGHT = { phone: 280, wide: 360 }; // CSS-height fallback before setup styles are available.
  const SETUP_LABEL_HOME_PX = 64, SETUP_LABEL_OFFSET = { near: 2, other: .8 }; // marker protection in px; label separation in em.
  const SETUP_RING_WIDTH = { guide: 1.75, other: .8 }, SETUP_RING_OPACITY = { guide: .75, other: .3 }; // px/alpha: distinguish the tinted distance guide from the other two rings.
  const WORLD_MIN_ZOOM = -2, WORLD_ASPECT = 2.4; // a whole world on narrow maps, with a bounded crop on wide screens.
  const ROAD_HIT_PX = 9, CALLOUT_GAP = 18, EDGE_PX = 6; // touch tolerance, leader length, and map-edge clearance.
  const ROAD_SELECTION_WIDTH = { followed: 8, listed: 6 }; // px: outline outside either existing road stroke.
  const ROAD_SELECTION_MS = 350; // milliseconds: gently fit an off-screen selected road without changing the view angle.
  const REVEAL_CALLOUT_GAP = 48; // px of clear ground around the source while the wind example plays.
  // the shown monitor's label: "You", or "This monitor" on a public monitor's page (not on an unknown monitor's, {id, error},
  // which shows the default sample instead)
  const YOU = selfWords(!!(APP.public && !APP.public.error)).map;
  // Setup lists every road with a matching map key. The dashboard keeps its followed-road view.
  // Config order is the shared identity for each row, route and exhaust flag on both pages.
  const roadList = () => APP.public && !APP.public.error ? [] : APP.roads?.length ? APP.roads : (APP.road ? [{ ...APP.road, on: true }] : []);
  const routeKey = (road, i) => `${APP.place.lat},${APP.place.lon}:${i}:${road.key || road.name}`;
  const roadFlags = index => data.roads?.find(row => row.index === index);
  const routes = new Map();
  const pendingRoutes = new Map();
  let routePlace = '';
  let routeRevision = 0, flatFrame = null, labelFeatures = null;
  // The plume image: FRAME_KM around home, CANVAS_PX square (half on a phone: 8 m a pixel is enough at its zoom, and it
  // keeps the three working canvases near 4 MB each). Each road's exhaust is STEPS areas from the road to 1/STEPS,
  // 2/STEPS … of its reach (/api/context's reach_m: 500 m by day, 2 km in calm air before sunrise), each at STEP_ALPHA,
  // then TAIL areas out to TAIL_TO × the reach at TAIL_ALPHA, each blurred by BLUR_SHARE of the reach: a smooth fade,
  // about 0.74 at the road and 0.30 at the reach, then a tail that fades out (exhaust thins out rather than stopping at a
  // line: Karner 2010; 3 km before sunrise is near Hu 2009's 2.6 km). Carried away: the same fade at AWAY of the
  // strength, AWAY_GREY toward grey, AWAY_BLUR × softer.
  const FRAME_KM = 8, CANVAS_PX = { wide: 2048, phone: 1024 }, STEPS = 10, STEP_ALPHA = .105, TAIL = 6, TAIL_ALPHA = .04, BLUR_SHARE = .07;
  // On the dark map the carried-away haze mixes toward a lighter grey, a little stronger: grey 150 at 0.55 nearly vanishes on near-black.
  // NEAR_KM: in light wind the exhaust stays near the road: a haze this far on each side, blurred like a plume.
  const NEAR_KM = .1;
  const EMPTY_PLUME_PX = 1; // A transparent placeholder needs no full-size canvases before wind is available.
  const TAIL_TO = { day: 1.6, calm: 1.5 }, AWAY = { light: .55, dark: .8 }, AWAY_GREY = .55, AWAY_BLUR = 2, GREY = { light: 150, dark: 200 };
  // The map's exhaust colour, from the live sky's (--air-exhaust-map): the same hue, saturation × MAP_SAT_X (at most
  // MAP_SAT_MAX, bolder without turning neon), lightness per theme for contrast on the base map (MAP_LIGHT: about 2.5:1
  // on the light map's land at the road, 4.5:1 on the dark one). PLUME_FALLBACK: LA's tan, before the sky sets a colour.
  const MAP_SAT_X = 2.2, MAP_SAT_MAX = .75, MAP_LIGHT = { light: .42, dark: .6 }, PLUME_FALLBACK = 'rgb(179 159 129)';
  const KM_PER_DEG = 111.1; // km per latitude degree, sufficient for a neighborhood drawing.
  let map = null, data = null, hoverId = null, loading = null, setupView = null, detailPhase = 2, revealRenderer = null;
  let actualData = null, illustration = null, illustrationKey = null, illustrationSignature = 'null';
  let forecastFrames = [], forecastTime = null, dashboard3D = false, dashboardSwitch = 0;
  // The timeline can show intermediate wind. Readings and advice use the nearest supplied hour.
  const HOUR_MS = 3600000, MAX_HOUR_GAP_MS = HOUR_MS + 60000; // Do not draw across a missing hour.
  const PLAY_PER_HOUR_MS = 1750; // 12 forecast hours play in roughly 21 seconds.
  const SNAP_MS = 200; // Short ease-out to the nearest supplied timestamp.
  const RASTER_PX = { phone: 640, wide: 896 }; // Bounded preview textures, reused for every fractional frame.
  const RASTER_CACHE_SIZE = 6; // Adjacent snapshots plus recent hours at predictable memory cost.
  const WIND_SPEED_REFERENCE_KMH = 12; // Reference for a gentle qualitative particle speed, not a scale.
  const WIND_SPEED_RANGE = [.65, 1.4]; // Keep the illustrative drift visible at both light and strong winds.
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  let originTime = 0, cursorTime = 0, selectedIndex = 0, windVisual = null, railPoints = [];
  let animation = 0, playing = false, mapInView = true, pointer = null, scaleKey = '', blockNativeUntil = 0;
  let previousForecast = null, visualRange = null, renderedPins = null;
  const snapshotCache = new Map();
  let rasterEpoch = '', rasterKeys = ['', ''];
  let callout = null, anchorCache = null, setupFailureTimer;
  let replacingStyle = false;
  let roadProgress = 1;
  const roadColours = new Map(); // constant layer colours keep gradient updates independent of feature data.
  const fc = f => ({ type: 'FeatureCollection', features: f });
  const pmLabel = v => (Math.round(v * 10) / 10 >= 10 ? String(Math.round(v)) : v.toFixed(1));   // as the table writes it (app.js pmNum)
  // the nearby monitors' dots, on the corrected PM2.5 like the table (nbPm, home.js)
  const monitors = () => fc(data.others.map(n => ({ type: 'Feature', id: n.id, properties: { pm: nbPm(n), label: pmLabel(nbPm(n)) }, geometry: { type: 'Point', coordinates: [n.longitude, n.latitude] } })));
  const ownMonitor = () => fc(data.you ? [{ type: 'Feature', properties: { label: YOU + ' · ' + pmLabel(nbPm(data.you)) },
    geometry: { type: 'Point', coordinates: [data.you.longitude, data.you.latitude] } }] : []);
  const theme = () => document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
  const illustrative = () => !!(setupView && setupView.located !== false);

  function updateIllustration() {
    if (!actualData) return;
    const enabled = illustrative(), home = setupView?.point || setupView?.center;
    const key = enabled ? JSON.stringify([routeRevision, home, roadList().map((road, i) => [routeKey(road, i), road.on, road.illustration])]) : '';
    if (key !== illustrationKey) {
      illustrationKey = key;
      illustration = enabled ? window.HomeAirMapReveal?.illustrativeScenario?.(home, roadList().map((road, i) => ({
        name: road.name, on: road.on, illustration: road.illustration, lines: routes.get(routeKey(road, i)) || []
      }))) || null : null;
    }
    // Only this map's render data changes; the page's actual context and saved settings remain untouched.
    const hour = forecastFrames.find(row => row.time === forecastTime);
    data = setupView ? { ...actualData, wind: illustration?.wind ?? null, roads: illustration?.roads || [] }
      : hour ? { ...actualData, roads: hour.roads, wind: Number.isFinite(hour.wind_speed) && Number.isFinite(hour.wind_direction) ? hour.wind_direction : null } : actualData;
    const signature = JSON.stringify(illustration);
    if (signature !== illustrationSignature) {
      illustrationSignature = signature;
      document.dispatchEvent(new Event('homeair-map-illustration'));
    }
  }

  function load() {
    if (loading) return loading;
    loading = Promise.all([
      new Promise((ok, no) => {
        const css = document.createElement('link'); css.rel = 'stylesheet';
        css.integrity = MAPLIBRE_CSS_SRI; css.crossOrigin = 'anonymous';
        css.href = MAPLIBRE + '.css'; css.onload = ok; css.onerror = no;
        document.head.appendChild(css);
      }),
      new Promise((ok, no) => {
        const s = document.createElement('script'); s.integrity = MAPLIBRE_JS_SRI; s.crossOrigin = 'anonymous';
        s.src = MAPLIBRE + '.js'; s.onload = ok; s.onerror = no;
        document.head.appendChild(s);
      }),
      loadRoutes(),
    ]);
    return loading;
  }

  function hsl(rgbText) {
    const [r, g, b] = (rgbText.match(/[\d.]+/g) || [179, 159, 129]).slice(0, 3).map(v => v / 255), max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min, l = (max + min) / 2;
    let h = 0;
    if (d) h = max === r ? 60 * (((g - b) / d) % 6) : max === g ? 60 * ((b - r) / d + 2) : 60 * ((r - g) / d + 4);
    return [(h + 360) % 360, d ? d / (1 - Math.abs(2 * l - 1)) : 0, l];
  }
  function hslToRgb(text) {   // "hsl(36 54% 42%)" → [r, g, b] 0–255
    const [h, s, l] = text.match(/[\d.]+/g).map(Number), S = s / 100, L = l / 100, a = S * Math.min(L, 1 - L);
    const f = n => { const k = (n + h / 30) % 12; return 255 * (L - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))); };
    return [f(0), f(8), f(4)];
  }
  function mapExhaust(skyColour, mode) {
    const [h, s] = hsl(skyColour);
    return `hsl(${h.toFixed(0)} ${(Math.min(MAP_SAT_MAX, s * MAP_SAT_X) * 100).toFixed(0)}% ${(MAP_LIGHT[mode] * 100).toFixed(0)}%)`;
  }
  const skyColour = () => (getComputedStyle(document.documentElement).getPropertyValue('--air-exhaust-map') || '').trim() || PLUME_FALLBACK;
  async function loadRoutes() {
    const place = `${APP.place.lat},${APP.place.lon}`;
    if (place !== routePlace) { routes.clear(); routePlace = place; routeRevision++; }
    await Promise.all(roadList().map(async (road, i) => {
      const key = routeKey(road, i);
      if ((!setupView && !road.on) || routes.has(key)) return;
      if (pendingRoutes.has(key)) return pendingRoutes.get(key);
      const job = (async () => {
        try {
          const response = await fetch(apiUrl(`/api/road/route?i=${i}`));
          if (!response.ok) return;
          const points = await response.json();
          if (!Array.isArray(points) || !points.length) return;
          const lines = typeof points[0][0] === 'number' ? [points] : points;
          if (place === routePlace) { routes.set(key, lines.filter(line => line.length > 1)); routeRevision++; }
        } catch { /* A missing route leaves the road named in Around you. */ }
        finally { pendingRoutes.delete(key); }
      })();
      pendingRoutes.set(key, job);
      return job;
    }));
    updateIllustration();
  }
  function roadDrawLines(lines) {
    // Render-only paths join exact ends at degree-two nodes, never a gap or a branching junction.
    // The original route source and the road rules keep every unchanged piece.
    const key = point => point.join(','), ends = new Map(), used = new Set(), paths = [];
    lines.forEach((line, i) => {
      for (const point of [line[0], line[line.length - 1]]) {
        const node = key(point);
        if (!ends.has(node)) ends.set(node, []);
        ends.get(node).push(i);
      }
    });
    const walk = (first, start) => {
      let i = first, node = start, path = [];
      while (!used.has(i)) {
        used.add(i);
        const line = key(lines[i][0]) === node ? lines[i] : [...lines[i]].reverse();
        path.push(...(path.length ? line.slice(1) : line));
        node = key(line[line.length - 1]);
        const next = ends.get(node);
        if (next.length !== 2) break;
        i = next.find(index => !used.has(index));
        if (i == null) break;
      }
      paths.push(path);
    };
    for (const [node, indices] of ends) if (indices.length !== 2) {
      for (const i of indices) if (!used.has(i)) walk(i, node);
    }
    lines.forEach((line, i) => { if (!used.has(i)) walk(i, key(line[0])); }); // closed loops
    return paths;
  }
  function roadFeatures(draw = false) {
    return fc(roadList().flatMap((road, i) => {
      if (!setupView && !road.on) return [];
      const pieces = routes.get(routeKey(road, i)) || [];
      return (draw ? roadDrawLines(pieces) : pieces).map(line => ({
      type: 'Feature', properties: { name: road.name.replace(/^the /, ''), index: i, followed: !!road.on }, geometry: { type: 'LineString', coordinates: line }
      }));
    }));
  }
  function nearbyRoadPoints() {
    if (setupView?.located === false) return [];
    // Discovery's 1 km distance is from the selected dot; the camera still keeps its existing rounded centre.
    const [lon, lat] = setupView?.point || setupView?.center || [APP.place.lon, APP.place.lat];
    if (anchorCache?.revision === routeRevision && anchorCache.lat === lat && anchorCache.lon === lon && anchorCache.roads === APP.roads) return anchorCache.points;
    const metres = KM_PER_DEG * 1000, eastScale = metres * Math.cos(lat * Math.PI / 180);
    const points = roadList().flatMap((road, i) => {
      let closest = null;
      for (const line of routes.get(routeKey(road, i)) || []) for (let j = 1; j < line.length; j++) {
        const a = line[j - 1], b = line[j], x = (a[0] - lon) * eastScale, y = (a[1] - lat) * metres;
        const dx = (b[0] - a[0]) * eastScale, dy = (b[1] - a[1]) * metres, length = dx * dx + dy * dy;
        const t = length ? Math.max(0, Math.min(1, -(x * dx + y * dy) / length)) : 0;
        const distance = Math.hypot(x + t * dx, y + t * dy);
        if (!closest || distance < closest.distance) closest = { road, index: i, distance, point: [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])] };
      }
      return closest && (!setupView || closest.distance <= SETUP_FRAME_M) ? [closest] : [];
    });
    anchorCache = { revision: routeRevision, lat, lon, roads: APP.roads, points };
    return points;
  }
  function worldZoom() {
    const box = $('nb-map');
    if (!box?.clientWidth || !box.clientHeight) return 0;
    return Math.max(WORLD_MIN_ZOOM, Math.log2(Math.min(box.clientWidth, box.clientHeight * WORLD_ASPECT) / WORLD_TILE_PX));
  }
  function inspectionZoom() {
    const box = map.getContainer();
    const center = setupView?.center || map.getCenter().toArray();
    const home = setupView?.point || [APP.place.lon, APP.place.lat];
    const roads = nearbyRoadPoints();
    const source = setupView ? roads.find(r => r.index === illustration?.sourceIndex) : roads.find(r => r.road.on);
    const points = [home, source?.point].filter(Boolean);
    if (!setupView && !map.getBounds().contains(home)) return map.getZoom(); // Keep a neighborhood the viewer panned to.
    const fit = window.HomeAirMapReveal.inspectionZoom(center, points, box.clientWidth, box.clientHeight);
    return setupView ? fit : Math.min(fit, map.getZoom() + 1);
  }
  function flatZoom() {
    if (!setupView) return SETUP_FLAT_ZOOM;
    if (setupView.located === false) return setupView.zoom ?? worldZoom();
    const box = $('nb-map'), width = box?.clientWidth;
    if (!width) return SETUP_FLAT_ZOOM;
    const cssHeight = typeof getComputedStyle === 'function' ? parseFloat(getComputedStyle(box).getPropertyValue('--setup-map-flat-height')) : 0;
    const height = cssHeight || SETUP_FLAT_HEIGHT[width < PHONE_PX ? 'phone' : 'wide'];
    const key = JSON.stringify([setupView.center, setupView.point, routeRevision, width, height, roadList().map(routeKey)]);
    // Reveal frames read this pose repeatedly; scan route vertices only when actual framing inputs change.
    if (flatFrame?.key === key) return flatFrame.zoom;
    const [lon, lat] = setupView.center;
    const mercatorY = latitude => Math.log(Math.tan(Math.PI / 4 + latitude * Math.PI / 360)) / (2 * Math.PI);
    let zoom = SETUP_FLAT_ZOOM;
    const points = nearbyRoadPoints().map(row => row.point);
    if (setupView.point) points.push(setupView.point);
    for (const point of points) {
      const x = Math.abs(point[0] - lon) / 360, y = Math.abs(mercatorY(point[1]) - mercatorY(lat));
      if (x) zoom = Math.min(zoom, Math.log2(Math.max(1, width / 2 - SETUP_MAP_PAD_PX) / (WORLD_TILE_PX * x)));
      if (y) zoom = Math.min(zoom, Math.log2(Math.max(1, height / 2 - SETUP_MAP_PAD_PX) / (WORLD_TILE_PX * y)));
    }
    flatFrame = { key, zoom };
    return zoom;
  }
  function labelPlacement(point, home) {
    const pixel = map.project(point), near = Math.abs(pixel.x - home.x) < SETUP_LABEL_HOME_PX && Math.abs(pixel.y - home.y) < SETUP_LABEL_HOME_PX;
    return { anchor: pixel.x < map.getContainer().clientWidth / 2 ? 'top-left' : 'top-right',
      offset: SETUP_LABEL_OFFSET[near ? 'near' : 'other'] };
  }
  function roadLabelFeatures() {
    const home = map.project(setupView.point || setupView.center);
    labelFeatures = fc(nearbyRoadPoints().map(({ road, index, point }) => ({ type: 'Feature',
      properties: { name: road.name.replace(/^the /, ''), index, followed: !!road.on, ...labelPlacement(point, home) },
      geometry: { type: 'Point', coordinates: point } })));
    return labelFeatures;
  }
  function updateLabelAnchors() {
    if (!setupView || !map || !labelFeatures) return;
    let changed = false;
    const home = map.project(setupView.point || setupView.center);
    for (const feature of labelFeatures.features) {
      const placement = labelPlacement(feature.geometry.coordinates, home);
      if (feature.properties.anchor !== placement.anchor || feature.properties.offset !== placement.offset) {
        Object.assign(feature.properties, placement); changed = true;
      }
    }
    // Project only cached points; update the source only when a name changes sides or marker separation.
    if (changed && map.getSource('setup-road-labels')) map.getSource('setup-road-labels').setData(labelFeatures);
  }
  function dismissRoad() {
    if (!callout) return;
    callout.root.remove(); callout = null;
    if (map?.getLayer('bqe-label')) map.setFilter('bqe-label', null);
    outlineRoad();
  }
  const selectionFilter = (index = -1) => ['==', ['get', 'index'], index];
  function outlineRoad(index) {
    if (map?.getLayer('setup-road-selection')) map.setFilter('setup-road-selection', selectionFilter(index));
  }
  function positionCallout() {
    if (!callout) return;
    const { root, label, leader, point } = callout, box = map.getContainer();
    const { x, y } = map.project(point), w = box.clientWidth, h = box.clientHeight;
    root.hidden = x < 0 || y < 0 || x > w || y > h;
    if (root.hidden) return;
    root.style.transform = `translate(${x}px, ${y}px)`;
    const lw = label.offsetWidth, lh = label.offsetHeight;
    const home = map.project(setupView.point || setupView.center);
    const avoid = [[home.x - 45, home.y - 9, home.x + 45, home.y + 35], [0, 0, 44, 76]];
    if (document.body.dataset.revealing !== 'true') avoid.push([w - 155, 0, w, 60]);
    const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
    const offsets = [-lw - CALLOUT_GAP, CALLOUT_GAP].flatMap(dx => [-lh - CALLOUT_GAP, CALLOUT_GAP].map(dy => [dx, dy]));
    if (callout.automatic && illustration) {
      // Leave room to see the example grow from the source toward the selected point.
      const pad = REVEAL_CALLOUT_GAP;
      avoid.push([Math.min(x,home.x)-pad, Math.min(y,home.y)-pad, Math.max(x,home.x)+pad, Math.max(y,home.y)+pad]);
      offsets.push([-lw/2, -lh-pad], [-lw/2, pad], [-lw-pad, -lh/2], [pad, -lh/2]);
    }
    let best;
    for (const [dx, dy] of offsets) {
      const left = clamp(x + dx, EDGE_PX, w - lw - EDGE_PX), top = clamp(y + dy, EDGE_PX, h - lh - EDGE_PX);
      const endX = clamp(x, left, left + lw) - x, endY = clamp(y, top, top + lh) - y;
      const overlap = avoid.reduce((sum, [l,t,r,b]) => sum + Math.max(0, Math.min(r,left+lw)-Math.max(l,left))*Math.max(0, Math.min(b,top+lh)-Math.max(t,top)), 0);
      const score = overlap + (callout.automatic ? Math.hypot(endX, endY) : Math.abs(left - x - dx) + Math.abs(top - y - dy));
      if (!best || score < best.score) best = { left, top, endX, endY, score };
    }
    label.style.transform = `translate(${best.left-x}px, ${best.top-y}px)`;
    leader.style.width = Math.hypot(best.endX, best.endY) + 'px';
    leader.style.transform = `rotate(${Math.atan2(best.endY, best.endX)}rad)`;
  }
  function selectRoad(index, automatic = false) {
    if (!map || document.body.dataset.mapReady !== '1') { dismissRoad(); return; }
    const row = setupView && nearbyRoadPoints().find(r => r.index === index);
    if (!row) { dismissRoad(); return; }
    if (!automatic && window.HomeAirMapReveal?.inspectionZoom) {
      const box = map.getContainer(), pixel = map.project(row.point);
      if (pixel.x < EDGE_PX || pixel.y < EDGE_PX || pixel.x > box.clientWidth - EDGE_PX || pixel.y > box.clientHeight - EDGE_PX) {
        const zoom = window.HomeAirMapReveal.inspectionZoom(map.getCenter().toArray(),
          [setupView.point || setupView.center, row.point], box.clientWidth, box.clientHeight, map.getPitch(), map.getBearing());
        if (Number.isFinite(zoom)) map.easeTo({ zoom: Math.min(map.getZoom(), zoom),
          duration: matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : ROAD_SELECTION_MS, essential: false });
      }
    }
    if (callout?.index === index && callout.automatic === automatic) return;
    dismissRoad();
    const root = document.createElement('div'), label = document.createElement('div'), leader = document.createElement('i');
    const title = document.createElement('strong'), details = document.createElement('span');
    root.className = 'map-road-anchor'; root.dataset.followed = String(row.road.on);
    label.className = 'map-road-callout'; leader.className = 'map-road-leader';
    title.textContent = row.road.name; details.textContent = automatic ? row.road.band || '' : [row.road.band, row.road.reason].filter(Boolean).join(' · ');
    label.append(title, details); root.append(leader, label); map.getContainer().append(root);
    callout = { root, label, leader, index, automatic, point: row.point };
    if (map.getLayer('bqe-label')) map.setFilter('bqe-label', ['!=', ['get', 'index'], index]);
    if (!automatic) outlineRoad(index);
    positionCallout();
  }
  function setupRoadInteraction() {
    map.on('move', () => { updateLabelAnchors(); positionCallout(); });
    map.on('resize', () => { updateLabelAnchors(); positionCallout(); });
    const roadAt = point => {
      if (!map.getLayer('bqe-label')) return null;
      const region = [[point.x-ROAD_HIT_PX, point.y-ROAD_HIT_PX], [point.x+ROAD_HIT_PX, point.y+ROAD_HIT_PX]];
      const hit = map.queryRenderedFeatures(region, { layers: ['bqe-label', 'bqe', 'roads-listed'] })[0];
      return hit?.properties.index;
    };
    map.on('click', event => {
      if (document.body.dataset.revealing !== 'true') selectRoad(roadAt(event.point));
    });
    if (window.matchMedia?.('(hover: hover)').matches) {
      map.on('mousemove', event => {
        if (document.body.dataset.revealing === 'true') return;
        const index = roadAt(event.point);
        map.getCanvas().style.cursor = index != null ? 'pointer' : '';
        if (index != null) selectRoad(index);
      });
    }
    document.addEventListener('keydown', event => { if (event.key === 'Escape') dismissRoad(); });
  }
  // Paint every followed road's plume into one canvas, placed on the map as an image: overlapping pieces of a road (two
  // carriageways, clipped ways) never stack into darker stripes, and the edge is soft. Painted again only when the wind,
  // the roads' flags, the colour or the theme change.
  let canvas = null, work = null, frame = null, painted = '';
  function paintPlume(scene = data, compact = false) {
    const colour = mapExhaust(skyColour(), theme());
    document.documentElement.style.setProperty('--map-exhaust', colour);   // the key's swatches
    const roads = roadList();
    const flags = (scene.roads || []).map(r => [r.index, plumeKind(r), r.reach_m, r.why, roads[r.index]?.on]);
    const hasField = Number.isFinite(scene.wind) && flags.some(([,kind,reach]) => kind && reach > 0) && routes.size;
    const widths = compact ? RASTER_PX : CANVAS_PX;
    const px_ = !hasField ? EMPTY_PLUME_PX : $('nb-map').clientWidth < PHONE_PX ? widths.phone : widths.wide;
    const sig = JSON.stringify([scene.wind, flags, colour, routePlace, routeRevision, px_]);
    if (sig === painted && canvas) return false;
    painted = sig;
    if (!canvas || canvas.width !== px_) {
      const make = () => Object.assign(document.createElement('canvas'), { width: px_, height: px_ });
      canvas = make(); work = { band: make(), acc: make(), tint: make() };
    }
    const N = canvas.width, ctx = canvas.getContext('2d'), b = work.band.getContext('2d'), A = work.acc.getContext('2d'), t = work.tint.getContext('2d');
    ctx.clearRect(0, 0, N, N);
    const lat = setupView ? setupView.center[1] : APP.place.lat, lon = setupView ? setupView.center[0] : APP.place.lon;
    const kLat = 1 / KM_PER_DEG, kLon = kLat / Math.cos(lat * Math.PI / 180), half = FRAME_KM / 2;
    frame = { w: lon - half * kLon, e: lon + half * kLon, n: lat + half * kLat, s: lat - half * kLat };
    if (!hasField) return true;
    const px = ([lo, la]) => [(lo - frame.w) / (frame.e - frame.w) * N, (frame.n - la) / (frame.n - frame.s) * N];
    const mPerPx = FRAME_KM * 1000 / N, to = (scene.wind + 180) * Math.PI / 180;
    const greyed = `rgb(${hslToRgb(colour).map(v => Math.round(v + (GREY[theme()] - v) * AWAY_GREY)).join(' ')})`;   // carried away: toward grey
    const sweep = (pieces, km) => pieces.forEach(line => {   // one piece of the road swept km downwind, as a closed path
      const moved = line.map(([lo, la]) => [lo + Math.sin(to) * km * kLon, la + Math.cos(to) * km * kLat]);
      b.beginPath(); [...line, ...moved.reverse()].map(px).forEach(([x, y], i) => i ? b.lineTo(x, y) : b.moveTo(x, y)); b.closePath();
      b.fill(); b.stroke();   // the swept shape leaves gaps where a line bends: a stroke of its outline closes them
    });
    (scene.roads || []).forEach(r => {
      const road = roads[r.index], pieces = road?.on ? routes.get(routeKey(road, r.index)) || [] : [], reach = r.reach_m / 1000;
      const kind = plumeKind(r);
      const toward = r.reaching;
      if (!pieces.length || !kind || !(reach > 0)) return;
      A.clearRect(0, 0, N, N);
      if (kind === 'near') {   // light wind: one band along the road, NEAR_KM each side
        b.clearRect(0, 0, N, N); b.strokeStyle = '#000'; b.lineWidth = 2 * NEAR_KM * 1000 / mPerPx; b.lineCap = b.lineJoin = 'round';
        pieces.forEach(line => { b.beginPath(); line.map(px).forEach(([x, y], i) => i ? b.lineTo(x, y) : b.moveTo(x, y)); b.stroke(); });
        A.save(); A.filter = `blur(${NEAR_KM * 1000 * AWAY_BLUR * BLUR_SHARE * 4 / mPerPx}px)`; A.globalAlpha = STEPS * STEP_ALPHA * .6; A.drawImage(work.band, 0, 0); A.restore();
      } else {
        const blur = reach * 1000 * BLUR_SHARE * (toward ? 1 : AWAY_BLUR) / mPerPx, tail = TAIL_TO[r.why === 'calm' ? 'calm' : 'day'];
        const steps = [...Array(STEPS).keys()].map(k => [reach * (k + 1) / STEPS, STEP_ALPHA])
          .concat(kind === 'far' || illustrative() ? [] : [...Array(TAIL).keys()].map(k => [reach * (1 + (tail - 1) * (k + 1) / TAIL), TAIL_ALPHA]));   // illustrations stop at their declared model reach
        steps.forEach(([km, alpha]) => {
          b.clearRect(0, 0, N, N); b.fillStyle = b.strokeStyle = '#000'; b.lineWidth = 2;
          sweep(pieces, km);
          A.save(); A.filter = `blur(${blur}px)`; A.globalAlpha = alpha; A.drawImage(work.band, 0, 0); A.restore();   // each step once: the pieces' union
        });
      }
      t.clearRect(0, 0, N, N); t.globalCompositeOperation = 'source-over'; t.drawImage(work.acc, 0, 0);
      t.globalCompositeOperation = 'source-in'; t.fillStyle = toward ? colour : greyed;
      t.fillRect(0, 0, N, N); t.globalCompositeOperation = 'source-over';
      ctx.save(); ctx.globalAlpha = toward ? 1 : AWAY[theme()]; ctx.drawImage(work.tint, 0, 0); ctx.restore();
    });
    return true;
  }
  const plumeCorners = () => [[frame.w, frame.n], [frame.e, frame.n], [frame.e, frame.s], [frame.w, frame.s]];
  function setPlume() {   // paint, then hand the image to the map's source (or add the source the first time)
    if (!setupView && $('nb-deck')) return applyDashboardRaster();
    if (!paintPlume() && map.getSource('plume')) return;
    const url = canvas.toDataURL('image/png');
    if (map.getSource('plume')) map.getSource('plume').updateImage({ url, coordinates: plumeCorners() });
    else map.addSource('plume', { type: 'image', url, coordinates: plumeCorners() });
  }
  const recolourPlume = () => { if (map && map.getSource && map.getSource('plume')) setPlume(); };

  function addLayers() {
    const dark = theme() === 'dark', ink = dark ? '#ececef' : '#18181b', halo = dark ? '#17181c' : '#ffffff';
    const css = name => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    const sourceColour = css(setupView ? detailPhase >= 2 ? '--setup-road-source' : '--accent' : '--muted');
    const otherColour = css(setupView ? '--setup-road-other' : '--soft');
    // The plume above every base-map layer that draws ground, water and roads, below the labels after them: roads never
    // cut through the exhaust, and street names stay on top (the styles put a few labels, such as water names, early).
    painted = ''; rasterKeys = ['', '']; setPlume();
    const base = map.getStyle().layers || [], lastGround = base.reduce((k, l, i) => l.type !== 'symbol' ? i : k, -1);
    const firstLabel = base.slice(lastGround + 1).find(l => l.type === 'symbol');
    map.addLayer({ id: 'plume', type: 'raster', source: 'plume', paint: { 'raster-fade-duration': 0,
      'raster-opacity-transition': { duration: 0 } } }, firstLabel && firstLabel.id);
    if (!setupView && $('nb-deck')) map.addLayer({ id:'plume-next', type:'raster', source:'plume-next',
      paint: { 'raster-fade-duration': 0, 'raster-opacity': 0, 'raster-opacity-transition': { duration: 0 } } }, firstLabel && firstLabel.id);
    map.addSource('bqe', { type: 'geojson', data: roadFeatures() });
    if (setupView) map.addSource('setup-road-draw', { type: 'geojson', data: roadFeatures(true), lineMetrics: true });
    const roadSource = setupView ? 'setup-road-draw' : 'bqe';
    map.addLayer({ id: 'bqe-case', type: 'line', source: roadSource, paint: { 'line-color': halo,
      'line-width': setupView ? ['case', ['get', 'followed'], 8, 4] : 8 }, layout: { 'line-cap': 'round', 'line-join': 'round' } });
    if (setupView) map.addLayer({ id: 'setup-road-selection', type: 'line', source: 'bqe', filter: selectionFilter(), paint: {
      'line-color': css('--accent'), 'line-width': ['case', ['get', 'followed'], ROAD_SELECTION_WIDTH.followed, ROAD_SELECTION_WIDTH.listed]
    }, layout: { 'line-cap': 'round', 'line-join': 'round' } });
    map.addLayer({ id: 'roads-listed', type: 'line', source: roadSource, filter: ['==', ['get', 'followed'], false],
      paint: { 'line-color': otherColour, 'line-width': setupView ? 2.25 : 2.5,
        ...(setupView ? { 'line-opacity': .65 } : { 'line-dasharray': [2, 2] }) }, layout: { 'line-cap': 'round', 'line-join': 'round' } });
    map.addLayer({ id: 'bqe', type: 'line', source: roadSource, filter: ['==', ['get', 'followed'], true],
      paint: { 'line-color': sourceColour, 'line-width': 4,
        ...(setupView ? { 'line-color-transition': { duration: 0 } } : {}) }, layout: { 'line-cap': 'round', 'line-join': 'round' } });
    map.addSource('mons', { type: 'geojson', data: monitors() });
    map.addLayer({ id: 'mons', type: 'circle', source: 'mons', paint: {
      'circle-radius': ['+', 6, ['min', 10, ['*', ['get', 'pm'], .9]]],
      // over the limit as the server counts it: the rounded reading (home.js pmOver)
      'circle-color': ['case', ['>', ['round', ['get', 'pm']], PM_FINE], '#f59e0b', '#22a55a'], 'circle-opacity': .9,
      'circle-stroke-color': ['case', ['boolean', ['feature-state', 'hl'], false], ink, halo],
      'circle-stroke-width': ['case', ['boolean', ['feature-state', 'hl'], false], 3, 2] } });
    map.addLayer({ id: 'mons-label', type: 'symbol', source: 'mons', layout: { 'text-field': ['get', 'label'], 'text-size': 11, 'text-font': ['Noto Sans Bold'], 'text-offset': [0, -1.6], 'text-allow-overlap': true },
      paint: { 'text-color': ink, 'text-halo-color': halo, 'text-halo-width': 2 } });
    if (!setupView) {
      map.addSource('you', { type: 'geojson', data: ownMonitor() });
      map.addLayer({ id: 'you', type: 'circle', source: 'you', paint: { 'circle-radius': 9, 'circle-color': dark ? '#7fd3e6' : '#1c7488', 'circle-stroke-color': halo, 'circle-stroke-width': 3 } });
      map.addLayer({ id: 'you-label', type: 'symbol', source: 'you', layout: { 'text-field': ['get', 'label'], 'text-size': 12, 'text-font': ['Noto Sans Bold'], 'text-offset': [0, 1.5], 'text-allow-overlap': true },
        paint: { 'text-color': dark ? '#7fd3e6' : '#1c7488', 'text-halo-color': halo, 'text-halo-width': 2.5 } });
    }
    // each road's short name ("BQE"), above the monitors' dots so they never cover it
    if (setupView) map.addSource('setup-road-labels', { type: 'geojson', data: roadLabelFeatures() });
    map.addLayer({ id: 'bqe-label', type: 'symbol', source: setupView ? 'setup-road-labels' : 'bqe', layout: {
      'text-field': ['get', 'name'], 'text-size': 12, 'text-font': ['Noto Sans Bold'],
      ...(setupView ? { 'symbol-placement': 'point', 'text-max-width': 10, 'text-anchor': ['get', 'anchor'],
        'text-radial-offset': ['get', 'offset'], 'text-line-height': 1.1, 'text-padding': 0,
        'symbol-sort-key': ['case', ['get', 'followed'], 0, 1] } : { 'symbol-placement': 'line', 'symbol-spacing': 500 }) },
      paint: { 'text-color': setupView ? ['case', ['get', 'followed'], css('--soft'), css('--muted')] : css('--soft'), 'text-halo-color': halo, 'text-halo-width': 2 } });
    setupArea();
    // Road names take collision priority over distance annotations; the selected point keeps first priority.
    if (setupView && map.getLayer('setup-area-label')) map.moveLayer('bqe-label', 'setup-area-label');
    roadColours.set('bqe-case', halo);
    roadColours.set('roads-listed', otherColour);
    roadColours.set('bqe', sourceColour);
    setRoadProgress(roadProgress, true);
    showDetail(detailPhase);
  }

  const areaPoint = () => setupView ? setupView.point : [APP.place.lon, APP.place.lat];
  const areaFeature = () => fc(areaPoint() ? [{ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: areaPoint() } }] : []);
  function distanceRings() {
    if (!areaPoint()) return fc([]);
    const [lon, lat] = areaPoint().map(value => value * Math.PI / 180);
    const pointAt = (radius, bearing) => {
      const arc = radius / EARTH_RADIUS_M;
      const y = Math.asin(Math.sin(lat) * Math.cos(arc) + Math.cos(lat) * Math.sin(arc) * Math.cos(bearing));
      const x = lon + Math.atan2(Math.sin(bearing) * Math.sin(arc) * Math.cos(lat), Math.cos(arc) - Math.sin(lat) * Math.sin(y));
      return [x * 180 / Math.PI, y * 180 / Math.PI];
    };
    return fc((setupView?.rings || APP.distance_rings_m || []).flatMap(radius => [
      { type: 'Feature', properties: { guide: radius === illustration?.reach_m }, geometry: { type: 'LineString', coordinates: Array.from({ length: RING_SEGMENTS + 1 }, (_, i) => pointAt(radius, i / RING_SEGMENTS * 2 * Math.PI)) } },
      { type: 'Feature', properties: { label: radius >= 1000 ? radius / 1000 + ' km' : radius + ' m' }, geometry: { type: 'Point', coordinates: pointAt(radius, Math.PI / 4) } }
    ]));
  }
  function setupArea() {
    if (APP.place.lat == null || (!setupView && APP.public && !APP.public.error)) return;
    const rings = distanceRings(), ring = rings.features.find(feature => feature.properties.guide);
    const fill = fc(ring ? [{ type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [ring.geometry.coordinates] } }] : []);
    if (map.getSource('setup-area')) {
      map.getSource('setup-area').setData(areaFeature());
      map.getSource('setup-rings').setData(rings);
      map.getSource('setup-area-fill').setData(fill); return;
    }
    const css = name => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    // The light wash marks the existing distance ring; it is not an exposure boundary.
    map.addSource('setup-area-fill', { type: 'geojson', data: fill });
    map.addLayer({ id: 'setup-area-fill', type: 'fill', source: 'setup-area-fill', paint: {
      'fill-color': css('--setup-map-area') || css('--accent'), 'fill-opacity': Number(css('--setup-map-area-opacity')) } }, 'plume');
    map.addSource('setup-rings', { type: 'geojson', data: rings });
    map.addLayer({ id: 'setup-rings', type: 'line', source: 'setup-rings', filter: ['==', '$type', 'LineString'], paint: {
      'line-color': css('--accent'),
      'line-width': ['case', ['get', 'guide'], SETUP_RING_WIDTH.guide, SETUP_RING_WIDTH.other],
      'line-opacity': ['case', ['get', 'guide'], SETUP_RING_OPACITY.guide, SETUP_RING_OPACITY.other] } }, 'bqe-case');
    map.addLayer({ id: 'setup-ring-labels', type: 'symbol', source: 'setup-rings', filter: ['==', '$type', 'Point'], layout: {
      'text-field': ['get', 'label'], 'text-size': 11, 'text-font': ['Noto Sans Regular'], 'text-allow-overlap': false },
      paint: { 'text-color': css('--soft'), 'text-halo-color': css('--card'), 'text-halo-width': 2 } });
    map.addSource('setup-area', { type: 'geojson', data: areaFeature() });
    map.addLayer({ id: 'setup-area', type: 'circle', source: 'setup-area', paint: {
      'circle-radius': 6, 'circle-color': css('--accent'),
      'circle-stroke-color': css('--card'), 'circle-stroke-width': 2 } });
    map.addLayer({ id: 'setup-area-label', type: 'symbol', source: 'setup-area', layout: {
      'text-field': setupView ? 'Selected location' : 'Approximate home area', 'text-size': 12, 'text-font': ['Noto Sans Bold'], 'text-offset': [0, setupView ? 1.7 : -1.7], 'text-allow-overlap': !!setupView },
      paint: { 'text-color': css('--ink'), 'text-halo-color': css('--card'), 'text-halo-width': 2 } });
  }


  function create() {
    const box = $('nb-map');
    // centered on the block, at a neighborhood scale: the nearby road and the closest monitors in view
    const home = setupView ? setupView.center : [APP.place.lon, APP.place.lat];
    const zoom = setupView ? flatZoom() : box.clientWidth < PHONE_PX ? ZOOM_PHONE : ZOOM_WIDE;
    try {
      map = new maplibregl.Map({ container: box, style: STYLE[theme()], center: home, zoom, minZoom: WORLD_MIN_ZOOM, attributionControl: false, dragRotate: false });
      if (window.HomeAirMapReveal) revealRenderer = window.HomeAirMapReveal.create(map, {
        dashboard: !setupView, center: () => setupView?.center || [APP.place.lon, APP.place.lat],
        flatZoom, inspectionZoom,
        roadProgress: setRoadProgress,
        buildingColor: () => getComputedStyle(document.documentElement).getPropertyValue('--line-strong').trim(),
        reset: () => { if (setupView) document.dispatchEvent(new Event('homeair-map-reveal-reset')); },
        color: () => hslToRgb(mapExhaust(skyColour(), theme())),
        windColor: () => (getComputedStyle(box).color.match(/[\d.]+/g)||[]).slice(0,3).map(Number),
        plume: () => !setupView && $('nb-deck') ? forecastRaster(railPoints[selectedIndex]) :
          canvas && frame ? {image:canvas,corners:plumeCorners(),signature:painted} : null,
        visualWind: () => !setupView && $('nb-deck') ? windVisual?.from ?? data.wind : data.wind,
        visualSpeed: () => !setupView && windVisual ? Math.max(WIND_SPEED_RANGE[0], Math.min(WIND_SPEED_RANGE[1], windVisual.kmh / WIND_SPEED_REFERENCE_KMH)) : 1,
        air: () => ({ wind:data.wind, sources:roadList().map((road,i) => {
          const current=roadFlags(i);
          const kind=current ? plumeKind(current) : null;
          return { on:road.on, lines:routes.get(routeKey(road,i)) || [],
            kind, reach_m:current?.reach_m,
            extent_m:illustrative()?(current?.reach_m||0):kind==='near'?NEAR_KM*1000:(current?.reach_m||0)*(kind==='far'?1:TAIL_TO[current?.why==='calm'?'calm':'day']) };
        }) })
      });
      document.addEventListener('sky-exhaust-colour', recolourPlume);   // the sky's exhaust colour changes with the weather and the hour
    } catch (e) {
      box.innerHTML = '<p class="nb-map-msg" id="nb-map-msg">' + (setupView ? 'The map needs WebGL. You can still save a location and use the road list.' : 'The map needs WebGL, which this browser has turned off. The table below has every monitor.') + '</p>';
      document.body.dataset.mapReady = 'none'; map = null; updateDashboardControls(); return;
    }
    if (!setupView) fitNearest(home, zoom);
    map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-left');
    map.addControl(new maplibregl.AttributionControl({ compact: true, customAttribution: !setupView && roadList().length ? 'Wind: Open-Meteo' : undefined }), 'bottom-right');
    map.on('load', () => box.querySelectorAll('.maplibregl-compact-show').forEach(el => el.classList.remove('maplibregl-compact-show')));   // credits folded into the ⓘ
    map.scrollZoom.disable();
    map.on('style.load', () => {
      clearTimeout(setupFailureTimer);
      addLayers(); revealRenderer?.style(); replacingStyle = false;
      if (setupView) document.body.dataset.mapReady = '1';
      if (!setupView) {
        // A slow style can still arrive after the timeout. The idle event confirms its tiles have settled.
        document.body.dataset.mapReady = 'loading';
        map.once('idle', () => { if (map.getLayer('bqe')) document.body.dataset.mapReady = '1'; });
        revealRenderer?.finish();
        if (!playing) revealRenderer?.suspend();
        renderedPins = null; applyDashboardRaster(); updateDashboardControls();
      }
    });
    if (!setupView) {
      map.on('error', event => {
        if (!map.getStyle()?.layers?.length && !event.tile && !event.sourceId) dashboardFailure();
      });
    }
    if (setupView) {
      setupRoadInteraction();
      map.on('error', event => {
        if (!map.getStyle()?.layers?.length && !event.tile && !event.sourceId) document.body.dataset.mapReady = 'none';
      });
    }
    map.on('mousemove', 'mons', e => { const id = e.features[0].id; if (hoverId !== id) highlight(id); });
    map.on('mouseleave', 'mons', () => highlight(null));
  }

  // zoom out until the nearest neighbors are in view, still centered on the block: each one's mirror through home goes
  // in the box too, so the box stays centered. Only create() sets the camera; refresh() and a theme switch keep it.
  function fitNearest(home, zoom) {
    const near = data.others.slice(0, FIT_NEAREST).filter(n => Number.isFinite(n.longitude) && Number.isFinite(n.latitude));
    if (!near.length) return;
    const b = new maplibregl.LngLatBounds(home, home);
    near.forEach(n => { b.extend([n.longitude, n.latitude]); b.extend([2 * home[0] - n.longitude, 2 * home[1] - n.latitude]); });
    const cam = map.cameraForBounds(b, { padding: FIT_PAD, maxZoom: zoom });
    if (cam) map.jumpTo({ center: home, zoom: Math.max(FIT_MIN_ZOOM, cam.zoom) });
  }

  function highlight(id) {
    if (hoverId != null && map && map.getSource('mons')) map.setFeatureState({ source: 'mons', id: hoverId }, { hl: false });   // before the style loads there is no source
    document.querySelectorAll('#nb tr.hl').forEach(r => r.classList.remove('hl'));
    hoverId = id;
    if (id == null) return;
    if (map && map.getSource('mons')) map.setFeatureState({ source: 'mons', id }, { hl: true });
    const row = document.querySelector(`#nb tr[data-id="${id}"]`); if (row) row.classList.add('hl');
  }
  const plumeSourceId = slot => slot ? 'plume-next' : 'plume';
  const timesEqual = (a, b) => Math.abs(a - b) < 1;
  const windAt = row => row && Number.isFinite(row.wind) && Number.isFinite(row.speed) ? { from: row.wind, kmh: row.speed } : null;
  const clock = kind => new Intl.DateTimeFormat('en-US', { timeZone: APP.place?.timezone || 'UTC', ...kind });
  const hourClock = clock({hour:'numeric'}), timeClock = clock({weekday:'short',hour:'numeric',minute:'2-digit'}),
    dayClock = clock({month:'short',day:'numeric'}), hour24 = clock({hour:'numeric',hourCycle:'h23'});
  const hourLabel = date => hourClock.format(date);
  const timeLabel = date => timeClock.format(date).replace(',', '');
  const sameDay = (a,b) => dayClock.format(a) === dayClock.format(b);
  const duration = () => (railPoints.at(-1)?.at || originTime) - originTime;
  const clampTime = at => Math.min(originTime + duration(), Math.max(originTime, at));
  const nearestIndex = at => railPoints.reduce((best, row, i) =>
    Math.abs(row.at - at) < Math.abs(railPoints[best].at - at) ? i : best, 0);

  function railContext(at, nearest) {
    if (timesEqual(railPoints[nearest].at, at) || reducedMotion.matches) return {lo:nearest, hi:nearest, blend:0};
    const hi = railPoints.findIndex(row => row.at > at), lo = hi - 1;
    const a = railPoints[lo], b = railPoints[hi];
    if (!a || !b || !windAt(a.scene) || !windAt(b.scene) || b.at - a.at > MAX_HOUR_GAP_MS) return {lo:nearest, hi:nearest, blend:0};
    return {lo, hi, blend:(at-a.at)/(b.at-a.at)};
  }
  function forecastRaster(row) {
    if (!row) return null;
    const colour = mapExhaust(skyColour(), theme());
    const epoch = JSON.stringify([colour, routeRevision, routePlace, $('nb-map').clientWidth < PHONE_PX, APP.roads]);
    if (epoch !== rasterEpoch) { rasterEpoch = epoch; snapshotCache.clear(); }
    const key = JSON.stringify([row.scene.wind, row.scene.roads?.map(road => [road.index, plumeKind(road), road.reach_m, road.why])]);
    if (snapshotCache.has(key)) {
      const result = snapshotCache.get(key); snapshotCache.delete(key); snapshotCache.set(key, result); return result;
    }
    paintPlume(row.scene, true);
    const image = Object.assign(document.createElement('canvas'), { width:canvas.width, height:canvas.height });
    image.getContext('2d').drawImage(canvas, 0, 0);
    const result = {image, url:image.toDataURL('image/png'), corners:plumeCorners(), signature:rasterEpoch + key};
    snapshotCache.set(key, result);
    if (snapshotCache.size > RASTER_CACHE_SIZE) snapshotCache.delete(snapshotCache.keys().next().value);
    return result;
  }
  function applyDashboardRaster() {
    if (!map || !railPoints.length) return;
    const {lo, hi, blend} = visualRange || {lo:0,hi:0,blend:0};
    // Reuse one slot at every adjacent boundary. Only the offscreen slot needs an image swap.
    const opacity = [0,0];
    const rasters = [null,null];
    for (const [index, alpha] of [[lo,1-blend],[hi,blend]]) {
      if (index === hi && lo === hi && alpha === 0) continue;
      const slot = index % 2;
      rasters[slot] = forecastRaster(railPoints[index]);
      opacity[slot] = alpha;
    }
    for (let slot = 0; slot < 2; slot++) {
      const id = plumeSourceId(slot), snapshot = rasters[slot] || (!map.getSource(id) ? rasters.find(Boolean) : null);
      if (snapshot && snapshot.signature !== rasterKeys[slot]) {
        const data = {url:snapshot.url, coordinates:snapshot.corners};
        const source = map.getSource(id);
        if (source) source.updateImage(data); else map.addSource(id, {type:'image', ...data});
        rasterKeys[slot] = snapshot.signature;
      }
      if (map.getLayer(id)) map.setPaintProperty(id, 'raster-opacity', opacity[slot]);
    }
    map.triggerRepaint();
  }
  function drawTicks() {
    const ruler = $('nb-ruler');
    if (!duration() || ruler.offsetWidth < 1) return;
    const width = ruler.offsetWidth;
    const signature = width + ':' + railPoints.map(row => row.at).join(',');
    if (signature === scaleKey) return;
    scaleKey = signature;
    const ticks = $('nb-ticks'); ticks.replaceChildren();
    const last = railPoints.at(-1), endText = sameDay(originTime,last.at) ? hourLabel(last.at) : timeLabel(last.at);
    const endGuard = (endText.length * 7 + 14) / width;
    let nearestLabel = 0;
    const majorHours = width > 730 ? 3 : 6;
    const minGap = width > 730 ? 104 : 65; // px between readable time labels.
    for (const [i, row] of railPoints.entries()) {
      const tick = document.createElement('i');
      tick.className = 'nb-tick';
      const ratio = (row.at-originTime)/duration();
      const rollover = i && !sameDay(railPoints[i-1].at,row.at);
      const label = i === 0 ? 'Now' : i === railPoints.length - 1 ? endText :
        (ratio < 1-endGuard && (ratio-nearestLabel)*width > minGap && (rollover || Number(hour24.format(row.at)) % majorHours === 0)
          ? (rollover ? timeLabel(row.at) : hourLabel(row.at)) : '');
      tick.style.left = ratio * 100 + '%';
      if (label) {
        nearestLabel = ratio; tick.classList.add('major');
        if (!i || i === railPoints.length-1) tick.dataset.edge = i ? 'end' : 'start';
        const caption = document.createElement('span'); caption.textContent = label; tick.append(caption);
      }
      ticks.append(tick);
    }
  }
  function updateDashboardControls() {
    const deck = $('nb-deck'), actual = actualData;
    if (!deck || !actual || setupView) return;
    const controls = $('nb-map-controls'), timeline = $('nb-timeline'), play = $('nb-map-motion'), slider = $('nb-forecast');
    const unavailable = document.body.dataset.mapReady === 'none';
    const loaded = !unavailable && !!map?.getLayer('bqe');
    controls.hidden = !revealRenderer || !loaded;
    $('nb-view-2d').setAttribute('aria-pressed', String(!dashboard3D));
    $('nb-view-3d').setAttribute('aria-pressed', String(dashboard3D));
    const hasFrames = duration() > 0;
    const future = cursorTime > originTime + 1;
    // Both exact-hour and fractional future positions must hide all measured pins.
    if (loaded && renderedPins !== future) {
      renderedPins = future;
      for (const id of ['mons','mons-label','you','you-label']) {
        if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', future ? 'none' : 'visible');
      }
    }
    const keyRoad = $('nb-key-road'), keyPlume = $('nb-key-exhaust');
    keyRoad.hidden = !loaded || !roadList().some(r => r.on);
    keyPlume.hidden = !loaded || !data?.roads?.some(row => Number.isFinite(data.wind) && row.reach_m > 0 && plumeKind(row));
    keyPlume.querySelector('i').classList.toggle('away', !data?.roads?.some(row => plumeKind(row) === 'reach'));
    $('nb-key-public').hidden = !loaded || future || !actual.others.length;
    $('nb-key-you').hidden = !loaded || future || !actual.you;
    $('nb-key-units').hidden = $('nb-key-public').hidden && $('nb-key-you').hidden;
    $('nb-key-current-only').hidden = !loaded || !future || (!actual.others.length && !actual.you);
    $('nb-key').hidden = [...$('nb-key').children].every(node => node.hidden);
    $('nb-readings-time').hidden = !future || (!actual.you && !actual.others.length);

    timeline.hidden = !hasFrames;
    play.disabled = !hasFrames || reducedMotion.matches || !loaded;
    play.hidden = !hasFrames;
    $('nb-now').hidden = !hasFrames;
    $('nb-now').disabled = !future;
    play.dataset.playing = String(playing);
    const playLabel = playing ? 'Pause forecast' : 'Play forecast';
    if ($('nb-play-label').textContent !== playLabel) $('nb-play-label').textContent = playLabel;
    $('nb-motion-note').hidden = !reducedMotion.matches || !hasFrames;
    $('nb-deck').dataset.time = timeline.dataset.time = future ? 'forecast' : 'now';
    const note = $('nb-timeline-note');
    const between = hasFrames && !timesEqual(cursorTime, railPoints[selectedIndex]?.at);
    const arrival = between ? 'Using the ' + (selectedIndex ? hourLabel(railPoints[selectedIndex].at) : 'current') + ' estimate.' : '';
    const motionTime = between ? 'Preview · ' : '';
    // Keep fractional labels honest without inserting a new row and shifting the card.
    $('nb-forecast-time').dataset.source = arrival;
    note.hidden = hasFrames || !roadList().some(row => row.on);
    if (!note.textContent) note.textContent = 'Forecast hours unavailable.';
    if (!hasFrames) return;
    slider.max = duration();
    slider.value = cursorTime - originTime;
    const label = (future ? motionTime : 'Now · ') + timeLabel(cursorTime);
    const output = $('nb-forecast-time');
    if (label !== output.textContent) output.textContent = label;
    slider.setAttribute('aria-valuetext', label + (arrival ? '. ' + arrival : ''));
    slider.dataset.sourceHour = railPoints[selectedIndex]?.iso || 'now';
    const ruler = $('nb-ruler');
    ruler.style.setProperty('--nb-position', (100 * (cursorTime-originTime) / duration()) + '%');
    ruler.style.setProperty('--nb-bubble', (label.length * 7.25 + 13) + 'px');
  }
  function dashboardWords() {
    const source = railPoints[selectedIndex];
    if (source && typeof renderRoadWords === 'function') renderRoadWords(data.roads, windAt(source.scene), forecastTime);
  }
  function selectCursor(at, force = false) {
    if (!railPoints.length) return;
    cursorTime = clampTime(at);
    const next = nearestIndex(cursorTime), chosen = railPoints[next], changed = selectedIndex !== next || force;
    selectedIndex = next;
    visualRange = railContext(cursorTime, next);
    const {lo,hi,blend} = visualRange, a = windAt(railPoints[lo].scene), b = windAt(railPoints[hi].scene);
    // Only the moving illustration sees intermediate wind. The copy and all advice keep the chosen frame.
    const turn = a && b ? ((b.from - a.from + 540) % 360) - 180 : 0;
    windVisual = a && b ? {from:(a.from + turn*blend + 360)%360, kmh:a.kmh+(b.kmh-a.kmh)*blend} : windAt(chosen.scene);
    if (changed) {
      forecastTime = chosen.iso;
      updateIllustration(); dashboardWords();
    }
    if (map?.getLayer('plume-next')) applyDashboardRaster();
    if (changed) revealRenderer?.refresh();
    updateDashboardControls();
  }
  function stopPlay(settle = false) {
    if (animation) cancelAnimationFrame(animation);
    const wasPlaying = playing;
    animation = 0; playing = false;
    if (wasPlaying) revealRenderer?.suspend();
    if (settle && railPoints.length) settleTo(railPoints[nearestIndex(cursorTime)].at, false);
    else updateDashboardControls();
  }
  function settleTo(to, animate = true) {
    const from = cursorTime;
    if (!animate || timesEqual(from,to) || reducedMotion.matches || !mapInView || document.hidden) return selectCursor(to);
    const started = performance.now();
    const tick = now => {
      const t = Math.max(0, Math.min(1,(now-started)/SNAP_MS));
      const ease = 1 - Math.pow(1-t,3);
      selectCursor(t === 1 ? to : from + (to-from)*ease);
      animation = t < 1 ? requestAnimationFrame(tick) : 0;
    };
    animation = requestAnimationFrame(tick);
  }
  function startPlay() {
    if (reducedMotion.matches || !duration() || !mapInView || document.hidden) return;
    stopPlay();
    const end = railPoints.at(-1).at;
    if (timesEqual(cursorTime,end)) selectCursor(originTime);
    const from = cursorTime, started = performance.now();
    playing = true;
    revealRenderer?.resume(); updateDashboardControls();
    const tick = now => {
      const at = Math.min(end,from + (now-started)*HOUR_MS/PLAY_PER_HOUR_MS);
      selectCursor(at);
      if (at < end) animation = requestAnimationFrame(tick); else stopPlay();
    };
    animation = requestAnimationFrame(tick);
  }
  function resetForecast(frames) {
    const wasNow = !originTime || timesEqual(cursorTime, originTime);
    originTime = +appNow();
    if (wasNow) cursorTime = originTime;
    forecastFrames = frames.slice().sort((a,b)=>Date.parse(a.time)-Date.parse(b.time))
      .filter((row,i,all) => Date.parse(row.time) > originTime && row.time !== all[i-1]?.time);
    const stamp = forecastFrames.map(row => row.time).join('|');
    if (previousForecast !== stamp && (playing || animation)) stopPlay();
    previousForecast = stamp;
    railPoints = [{at:originTime, iso:null, scene:actualData}, ...forecastFrames.map(row => ({
      at:Date.parse(row.time), iso:row.time, scene:{
        ...actualData, wind:Number.isFinite(row.wind_speed) && Number.isFinite(row.wind_direction) ? row.wind_direction : null,
        speed:row.wind_speed, roads:row.roads || []
      }
    }))];
    selectCursor(cursorTime, true); drawTicks();
  }
  function bindDashboardControls() {
    if (!$('nb-deck') || bindDashboardControls.done) return;
    bindDashboardControls.done = true;
    for (const threeD of [false, true]) $('nb-view-' + (threeD ? '3d' : '2d')).addEventListener('click', async () => {
      if (dashboard3D === threeD) return;
      const version = ++dashboardSwitch;
      dashboard3D = threeD; updateDashboardControls();
      try { const result = await set3D(threeD); if (version === dashboardSwitch) dashboard3D = result; }
      catch (_) { if (version === dashboardSwitch) dashboard3D = false; }
      finally { if (version === dashboardSwitch) { applyDashboardRaster(); updateDashboardControls(); } }
    });
    const slider = $('nb-forecast');
    const position = e => {
      const rect = $('nb-ruler').getBoundingClientRect();
      return originTime + duration() * Math.max(0,Math.min(1,(e.clientX-rect.left)/rect.width));
    };
    slider.addEventListener('pointerdown', e => {
      if (!e.isPrimary || e.button !== 0 || !duration()) return;
      e.preventDefault(); stopPlay();
      slider.focus({preventScroll:true});
      slider.setPointerCapture(e.pointerId);
      pointer = {id:e.pointerId, from:cursorTime}; selectCursor(position(e));
    });
    slider.addEventListener('pointermove', e => { if (pointer?.id === e.pointerId) selectCursor(position(e)); });
    const release = (e, cancelled) => {
      if (pointer?.id !== e.pointerId) return;
      const to = cancelled ? pointer.from : railPoints[nearestIndex(position(e))].at;
      pointer = null;
      blockNativeUntil = performance.now() + SNAP_MS;
      if (slider.hasPointerCapture(e.pointerId)) slider.releasePointerCapture(e.pointerId);
      settleTo(to);
    };
    slider.addEventListener('pointerup', e => release(e,false));
    slider.addEventListener('pointercancel', e => release(e,true));
    slider.addEventListener('lostpointercapture', e => release(e,true));
    slider.addEventListener('keydown', e => {
      const step = {ArrowLeft:-1,ArrowDown:-1,ArrowRight:1,ArrowUp:1,PageDown:-3,PageUp:3,Home:-Infinity,End:Infinity}[e.key];
      if (step == null || !duration()) return;
      e.preventDefault(); stopPlay();
      const i = Math.min(railPoints.length-1, Math.max(0,nearestIndex(cursorTime)+step));
      selectCursor(railPoints[i].at);
    });
    slider.addEventListener('input', () => {
      if (pointer || performance.now() < blockNativeUntil) {
        // Chromium touch can still emit trusted native range input after our pointer handler.
        // Restore that event's property change without snapping the painted cursor.
        slider.value = cursorTime - originTime;
        return;
      }
      const at = Number(slider.value) + originTime;
      stopPlay(); selectCursor(railPoints[nearestIndex(at)].at);
    });
    $('nb-map-motion').addEventListener('click', () => playing ? stopPlay(true) : startPlay());
    $('nb-now').addEventListener('click', () => { stopPlay(); selectCursor(originTime); slider.focus({preventScroll:true}); });
    document.addEventListener('visibilitychange', () => { if (document.hidden) stopPlay(true); });
    window.addEventListener('pagehide', () => stopPlay(true));
    reducedMotion.addEventListener('change', () => stopPlay(true));
    new ResizeObserver(drawTicks).observe($('nb-ruler'));
    if ('IntersectionObserver' in window) new IntersectionObserver(([entry]) => {
      mapInView = entry.isIntersecting;
      if (!mapInView && (animation || playing)) stopPlay(true);
    }).observe($('nb-map'));
  }
  function dashboardFailure() {
    if (setupView || document.body.dataset.mapReady === 'none') return;
    document.body.dataset.mapReady = 'none';
    $('nb-map-msg')?.replaceChildren('The map did not load. Roads and monitor readings are still available below.');
    stopPlay(true);
  }

  // called by renderNeighborhood with the monitors on the table and the wind
  function update(you, others, wind, roads = [], view = null, frames = []) {
    if (view) setupView = view;   // Setup owns its initial camera; the dashboard keeps its existing defaults.
    if (APP.place.lat == null && !setupView) return;   // no place on the dashboard: no map
    const direction = Number.isFinite(wind?.kmh) ? wind.from : wind;
    actualData = { you, others: others.map(n => ({ ...n, id: n.locationId })), wind: Number.isFinite(direction) ? direction : null, speed: wind?.kmh, roads };
    if (setupView || !$('nb-deck')) updateIllustration();
    else {
      bindDashboardControls();
      resetForecast(roadList().some(road => road.on) ? frames : []);
    }
    const box = $('nb-map'); if (!box) return;
    if (!('IntersectionObserver' in window)) return draw();
    if (!update.watching) { update.watching = true; onVisible(box, draw); }
    else if (map) refresh();
  }
  function draw() {
    if (typeof setTimeout === 'function') setupFailureTimer = setTimeout(() => {
      if (!map?.getLayer('bqe')) {
        if (setupView) document.body.dataset.mapReady = 'none'; else dashboardFailure();
      }
    }, READY_MS);
    load().then(() => { if (!map) create(); else refresh(); }).catch(() => {
      $('nb-map').innerHTML = '<p class="nb-map-msg">' + (setupView ? 'The map did not load. Your location and road list are still available.' : 'The map did not load. The table below has every monitor.') + '</p>';
      if (setupView) document.body.dataset.mapReady = 'none'; else dashboardFailure();
    });
  }
  // every minute: new readings and wind, same map (no reload, no flash)
  function refresh() {
    updateIllustration();
    if (!map || !map.getSource('mons')) return;
    if (map.getSource('plume')) setPlume();
    if (map.getSource('bqe')) map.getSource('bqe').setData(roadFeatures());
    if (map.getSource('setup-road-draw')) map.getSource('setup-road-draw').setData(roadFeatures(true));
    if (map.getSource('setup-road-labels')) map.getSource('setup-road-labels').setData(roadLabelFeatures());
    map.getSource('mons').setData(monitors());
    map.getSource('you')?.setData(ownMonitor());
    setupArea();
    revealRenderer?.refresh();
    if (!setupView) updateDashboardControls();
  }
  function theme_() {
    if (!map) return;
    dismissRoad();
    if (setupView) {
      replacingStyle = true; document.body.dataset.mapReady = 'loading';
      document.dispatchEvent(new Event('homeair-map-reveal-reset'));
      // A style diff removes custom overlays without style.load; a full swap reinstalls them through that event.
      map.setStyle(STYLE[theme()], { diff: false });
    } else {
      dashboardSwitch++; revealRenderer?.style();
      map.setStyle(STYLE[theme()], { diff: false });
    }
  }
  function roadsChanged() { if (!loading) return Promise.resolve(); if (map) refresh(); return loadRoutes().then(() => { if (map) refresh(); }); }
  function camera(center, zoom, duration = 0) {
    if (setupView) setupView = { ...setupView, center, zoom };
    if (map) {
      if (!map.getLayer('bqe') && document.body.dataset.mapReady !== 'none') {
        document.body.dataset.mapReady = 'loading';
        map.once('idle', () => { if (map.getLayer('bqe')) document.body.dataset.mapReady = '1'; });
      }
      map.easeTo({ center, zoom, duration, pitch:0, bearing:0, essential: false });
    }
  }
  function showDetail(phase) {
    detailPhase = phase;
    if (!setupView || !map) return;
    if (phase >= 1 && illustration && document.body.dataset.revealing === 'true') selectRoad(illustration.sourceIndex, true);
    else if (callout?.automatic) dismissRoad();
    // Discovery is teal; the source becomes copper as exhaust appears, without blending role colours.
    const sourceColour = getComputedStyle(document.documentElement).getPropertyValue(phase >= 2 ? '--setup-road-source' : '--accent').trim();
    if (roadColours.get('bqe') !== sourceColour) {
      roadColours.set('bqe', sourceColour);
      if (map.getLayer('bqe')) map.setPaintProperty('bqe', 'line-color', sourceColour);
      setRoadProgress(roadProgress, true);
    }
    for (const id of ['bqe-case', 'setup-road-selection', 'bqe', 'roads-listed', 'bqe-label']) {
      if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', phase >= 1 && (id !== 'bqe-label' || roadProgress === 1) ? 'visible' : 'none');
    }
    if (map.getLayer('plume')) map.setLayoutProperty('plume', 'visibility', phase >= 2 ? 'visible' : 'none');
  }
  function setRoadProgress(progress, force = false) {
    const next = Math.max(0, Math.min(1, progress));
    if (!force && next === roadProgress) return;
    roadProgress = next;
    if (!setupView || !map) return;
    for (const [id, colour] of roadColours) {
      if (!map.getLayer(id)) continue;
      // A single GPU cutoff advances along each original LineString; source geometry never changes per frame.
      const gradient = next === 1 ? null : next === 0
        ? ['interpolate', ['linear'], ['line-progress'], 0, 'transparent', 1, 'transparent']
        : ['step', ['line-progress'], colour, next, 'transparent'];
      map.setPaintProperty(id, 'line-gradient', gradient);
    }
    if (map.getLayer('bqe-label')) map.setLayoutProperty('bqe-label', 'visibility', detailPhase >= 1 && next === 1 ? 'visible' : 'none');
  }
  function set3D(threeD) {
    if (!map || !revealRenderer?.view || !map.getLayer('bqe')) return Promise.resolve(false);
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    return Promise.resolve(revealRenderer.view(!!threeD, reduced ? 0 : VIEW_MS));
  }
  function ready() {
    if (document.body.dataset.mapReady === 'none') return Promise.resolve(false);
    if (!replacingStyle && map?.getLayer('bqe')) return Promise.resolve(true);
    return new Promise(resolve => {
      let finished = false;
      const done = result => {
        finished = true; clearTimeout(timer); map?.off('style.load', loaded);
        if (!result && setupView) document.body.dataset.mapReady = 'none';
        resolve(result);
      };
      const loaded = () => done(true);
      const timer = setTimeout(() => done(false), READY_MS);
      load().then(() => {
        if (finished) return;
        if (!map) done(false);
        else if (!replacingStyle && map.getLayer('bqe')) done(true);
        else map.once('style.load', loaded);
      }, () => done(false));
    });
  }
  function exhaustKind() {
      if (!data || !Number.isFinite(data.wind)) return 'missing';
      const kinds=roadList().flatMap((road,i)=>{
        if(!road.on || !routes.get(routeKey(road,i))?.length)return [];
        const row=roadFlags(i);return row?.reach_m>0 && plumeKind(row)?[plumeKind(row)]:[];
      });
      return kinds.length ? kinds.every(kind=>kind==='near')?'near':'wind' : 'none';
  }
  return { update, highlight, theme: theme_, roadsChanged, refreshRoadWords: dashboardWords, mapExhaust, hslToRgb, ready, worldZoom, selectRoad, exhaustKind,
    prepareReveal: () => revealRenderer ? revealRenderer.prepare() : Promise.resolve(false),
    playReveal: (phase, elapsed, total, offset) => revealRenderer?.play(phase, elapsed, total, offset),
    endReveal: () => revealRenderer?.finish(),
    set3D, flatZoom, illustration: () => illustration,
    clearView: () => { dismissRoad(); revealRenderer?.destroy(); if (map) map.stop(); },
    resultMotion: playing => playing ? revealRenderer?.resume() : revealRenderer?.suspend(),
    camera, detail: showDetail, resize: () => map && map.resize(), stop: () => { revealRenderer?.pause(); if (map) map.stop(); } };
})();
