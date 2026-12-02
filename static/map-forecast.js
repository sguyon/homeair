// The dashboard's forecast ruler and playback. Labels and advice use the supplied
// nearest hour; the map can interpolate its drawing between two available hours.
const createMapForecast = ({ now, timeZone, reducedMotion, onCursor, onPlayback, redraw }) => {
  const HOUR_MS = 3600000, MAX_HOUR_GAP_MS = HOUR_MS + 60000; // Do not draw across a missing hour.
  const PLAY_PER_HOUR_MS = 1750; // 12 forecast hours play in roughly 21 seconds.
  const SNAP_MS = 200; // Short ease-out to the nearest supplied timestamp.
  let originTime = 0, cursorTime = 0, railPoints = [], selection = null;
  let animation = 0, playing = false, mapInView = true, pointer = null, scaleKey = '', blockNativeUntil = 0;
  let previousForecast = null;

  const timesEqual = (a, b) => Math.abs(a - b) < 1;
  const windAt = row => row && Number.isFinite(row.wind) && Number.isFinite(row.speed) ? { from: row.wind, kmh: row.speed } : null;
  const clock = kind => new Intl.DateTimeFormat('en-US', { timeZone, ...kind });
  const hourClock = clock({hour:'numeric'}), timeClock = clock({weekday:'short',hour:'numeric',minute:'2-digit'}),
    dayClock = clock({month:'short',day:'numeric'}), hour24 = clock({hour:'numeric',hourCycle:'h23'});
  const hourLabel = date => hourClock.format(date);
  const timeLabel = date => timeClock.format(date).replace(',', '');
  const sameDay = (a,b) => dayClock.format(a) === dayClock.format(b);
  const duration = () => (railPoints.at(-1)?.at || originTime) - originTime;
  const isFuture = () => cursorTime > originTime + 1;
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

  function render({ loaded, followed }) {
    const timeline = $('nb-timeline'), play = $('nb-map-motion'), slider = $('nb-forecast');
    const hasFrames = duration() > 0, future = isFuture(), chosen = selection?.chosen;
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
    const between = hasFrames && !timesEqual(cursorTime, chosen?.at);
    const arrival = between ? 'Using the ' + (chosen.iso ? hourLabel(chosen.at) : 'current') + ' estimate.' : '';
    const motionTime = between ? 'Preview · ' : '';
    // Keep fractional labels honest without inserting a new row and shifting the card.
    $('nb-forecast-time').dataset.source = arrival;
    note.hidden = hasFrames || !followed;
    if (!note.textContent) note.textContent = 'Forecast hours unavailable.';
    if (!hasFrames) return;
    slider.max = duration();
    slider.value = cursorTime - originTime;
    const label = (future ? motionTime : 'Now · ') + timeLabel(cursorTime);
    const output = $('nb-forecast-time');
    if (label !== output.textContent) output.textContent = label;
    slider.setAttribute('aria-valuetext', label + (arrival ? '. ' + arrival : ''));
    slider.dataset.sourceHour = chosen?.iso || 'now';
    const ruler = $('nb-ruler');
    ruler.style.setProperty('--nb-position', (100 * (cursorTime-originTime) / duration()) + '%');
    ruler.style.setProperty('--nb-bubble', (label.length * 7.25 + 13) + 'px');
  }

  function selectCursor(at, force = false) {
    if (!railPoints.length) return;
    cursorTime = clampTime(at);
    const next = nearestIndex(cursorTime), chosen = railPoints[next], changed = selection?.chosen !== chosen || force;
    const {lo,hi,blend} = railContext(cursorTime, next);
    const lower = railPoints[lo], upper = railPoints[hi], a = windAt(lower.scene), b = windAt(upper.scene);
    // Only the moving illustration sees intermediate wind. The copy and all advice keep the chosen frame.
    const turn = a && b ? ((b.from - a.from + 540) % 360) - 180 : 0;
    const chosenWind = chosen === lower ? a : b;
    const wind = a && b ? {from:(a.from + turn*blend + 360)%360, kmh:a.kmh+(b.kmh-a.kmh)*blend} : chosenWind;
    selection = { chosen, lower, upper, blend, wind, chosenWind };
    onCursor(changed);
  }
  function stopPlay(settle = false) {
    if (animation) cancelAnimationFrame(animation);
    const wasPlaying = playing;
    animation = 0; playing = false;
    if (wasPlaying) onPlayback(false);
    if (settle && railPoints.length) settleTo(railPoints[nearestIndex(cursorTime)].at, false);
    else redraw();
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
    onPlayback(true); redraw();
    const tick = now => {
      const at = Math.min(end,from + (now-started)*HOUR_MS/PLAY_PER_HOUR_MS);
      selectCursor(at);
      if (at < end) animation = requestAnimationFrame(tick); else stopPlay();
    };
    animation = requestAnimationFrame(tick);
  }
  function reset(frames, actual) {
    const wasNow = !originTime || timesEqual(cursorTime, originTime);
    originTime = +now();
    if (wasNow) cursorTime = originTime;
    const forecastFrames = frames.slice().sort((a,b)=>Date.parse(a.time)-Date.parse(b.time))
      .filter((row,i,all) => Date.parse(row.time) > originTime && row.time !== all[i-1]?.time);
    const stamp = forecastFrames.map(row => row.time).join('|');
    if (previousForecast !== stamp && (playing || animation)) stopPlay();
    previousForecast = stamp;
    railPoints = [{at:originTime, iso:null, index:0, scene:actual}, ...forecastFrames.map((row, i) => ({
      at:Date.parse(row.time), iso:row.time, index:i+1, scene:{
        ...actual, wind:Number.isFinite(row.wind_speed) && Number.isFinite(row.wind_direction) ? row.wind_direction : null,
        speed:row.wind_speed, roads:row.roads || []
      }
    }))];
    selectCursor(cursorTime, true); drawTicks();
  }
  function bind() {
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

  bind();
  return { reset, render, stopPlay, get selection() { return selection; },
    get playing() { return playing; }, get future() { return isFuture(); } };
};
