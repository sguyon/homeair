// Selected devices and optional cloud access. Polling reads cached evidence only.
(() => {
  'use strict';
  const S = HomeAirSetup, state = S.state;
  const STATUS_INTERVAL_MS = 3000; // local status/coverage, without upstream reads
  let active = false, generation = 0, timer, submitting = false;
  const node = (tag, text, cls) => { const el = document.createElement(tag); if (text != null) el.textContent = text; if (cls) el.className = cls; return el; };
  const modelName = row => row.model.startsWith('I-') ? 'AirGradient ONE' : row.model.startsWith('O-') ? 'AirGradient Open Air' : row.model || 'AirGradient';
  function device(row) {
    const li = node('li', null, 'setup-monitor');
    li.dataset.kind = row.kind;
    const icon = node('span', null, 'setup-monitor-picture');
    icon.append($('setup-icon-' + row.kind).content.cloneNode(true));
    const detail = node('div', null, 'setup-monitor-detail');
    detail.append(node('strong', row.name), node('span', `${row.kind === 'indoor' ? 'Indoor' : 'Outdoor'} · ${modelName(row)}`));
    const age = Date.now() - Date.parse(row.timestamp), validTime = Number.isFinite(age) && age >= 0;
    const status = validTime ? monitorRow(row, new Date(), false, state.place.timezone) : { text:'Waiting for a current reading', title:'' };
    const live = validTime && freshness(row, new Date()).tone === 'good' && !row.stale && !row.offline && row.via !== 'stale';
    const statusNode = node('span', status.text, 'setup-monitor-source');
    statusNode.dataset.tone = live ? 'good' : 'muted'; statusNode.title = status.title; detail.append(statusNode);
    const reading = node('div', null, 'setup-monitor-reading'), metric = row.metric;
    if (metric) {
      const level = live ? metric.key === 'co2' ? monitorCo2Level(metric.value, state.limits) : metric.key === 'pm' ? pmLevel(metric.value, state.limits) : { word: '', tone: 'muted' } : { word: 'Last reading', tone: 'muted' };
      reading.dataset.tone = level.tone;
      const valueLine = node('div', null, 'setup-monitor-value');
      valueLine.append(node('span', metric.key === 'co2' ? 'CO₂' : metric.key === 'pm' ? 'PM2.5' : 'Temp'));
      let value = metric.key === 'pm' ? monitorPmText(metric.value) : Math.round(metric.value).toLocaleString('en-US'), unit = metric.unit;
      if (metric.key === 'temp' && state.temp_unit === 'F') { value = String(Math.round(metric.value * 9 / 5 + 32)); unit = '°F'; }
      valueLine.append(node('b', value), node('span', unit)); reading.append(valueLine);
      if (metric.key !== 'temp') {
        const meter = node('span', null, 'setup-monitor-meter'), fill = node('i');
        fill.style.width = monitorBarPercent(metric.key, metric.value) + '%'; meter.append(fill); reading.append(meter);
      }
      reading.append(node('span', level.word.split(' — ')[0], 'setup-monitor-verdict')); reading.title = level.word;
    } else reading.append(node('span', 'No reading yet'));
    li.append(icon, detail, reading); return li;
  }
  function historyText(row) {
    const h = row.history || {}, coverage = h.coverage;
    const parts = [];
    if (h.unavailable) parts.push(`${row.name}: saved history could not be checked.`);
    else if (coverage?.count) {
      const date = stamp => new Date(stamp).toLocaleString('en-US', { timeZone: state.place.timezone, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
      parts.push(`${row.name}: ${coverage.count.toLocaleString()} saved readings, ${date(coverage.from)}–${date(coverage.to)}.`);
    } else if (h.mode === 'cloud') parts.push(`${row.name}: charts can read AirGradient history. No local import is available for this cloud-only monitor.`);
    else parts.push(`${row.name}: no saved history yet.`);
    if (h.fill?.state === 'running') parts.push('Loading available earlier readings…');
    if (h.fill?.state === 'failed') parts.push('Earlier readings did not finish loading. Saved readings are kept.');
    return parts.join(' ');
  }
  function introduction(rows, detected, token) {
    if (detected) return rows.some(row => row.recording) ? 'Local API readings are saved on this computer every minute.' : 'Readings come directly from the monitors on your Wi-Fi.';
    if (!rows.length) return token.configured ? 'No monitors are selected yet. Your AirGradient token is saved.' : 'No monitors are selected yet. Add your AirGradient token to find monitors in your account.';
    if (token.configured && rows.every(row => row.via === 'cloud')) return 'These monitors match your AirGradient account.';
    return 'Home Air uses the selected monitors below. Their latest available readings are shown.';
  }
  function render() {
    const rows = state.monitors || [], detected = rows.filter(row => row.detected).length;
    const token = state.token || {}, configured = token.configured;
    $('monitors-title').textContent = rows.length && detected === rows.length ? `Found ${rows.length} monitor${rows.length === 1 ? '' : 's'} on your Wi‑Fi` : rows.length ? 'Your monitors' : 'Connect your monitors';
    $('monitors-introduction').textContent = introduction(rows, detected, token);
    const list = node('ul', null, 'setup-monitor-list'); rows.forEach(row => list.append(device(row)));
    const listHost = $('setup-monitors'); listHost.replaceChildren();
    if (rows.length) listHost.append(list);
    const extra = Object.values(state.also_found || {}).reduce((a,b) => a+b, 0);
    if (extra) listHost.append(node('p', `${extra} other monitor${extra === 1 ? '' : 's'} found on Wi-Fi. Use ./homeair monitors to list them.`, 'setup-monitor-extra'));
    $('setup-cloud-description').textContent = rows.some(row => row.local_configured || row.detected) ? 'Optional: up to 7 days of history, plus monitor access from a hosted server.' : 'Up to 7 days of history, plus monitor access from a hosted server.';
    // Keep the input/help nodes mounted: a background update never destroys a draft or focus.
    const editing = $('setup-api-token').value || $('setup-token-entry').contains(document.activeElement);
    $('setup-token-entry').hidden = configured ? !editing : !state.capabilities.token;
    $('setup-cloud-title').textContent = configured ? 'AirGradient access' : rows.length ? 'Add AirGradient history' : 'Connect AirGradient';
    $('setup-cloud-description').hidden = configured;
    $('setup-token-time').hidden = configured;
    $('setup-token-later').hidden = configured;
    const status = $('setup-token-status'); status.replaceChildren();
    if (configured) {
      status.append(node('p', token.notice || (token.pending_load ? 'A token is saved. Restart Home Air to use it.' : 'Token saved. Home Air can read your monitors through the AirGradient API.')));
      if (!token.pending_load) rows.forEach(row => status.append(node('p', historyText(row), 'setup-history')));
      if (!rows.length && !token.notice && !token.pending_load) status.append(node('p', 'No monitor with readings was found in this account. Your token is kept.'));
    }
    const candidates = token.candidates || [], recovery = $('setup-token-recovery');
    recovery.hidden = !configured || !candidates.length;
    if (candidates.length) {
      const content = $('setup-token-candidates'); content.replaceChildren(node('p', 'Ask your agent to select one of these account monitors:'));
      candidates.forEach(row => { const p = node('p', `${row.name} · ${row.kind} · ID ${row.id}`); p.append(node('code', `./homeair setup --${row.kind}-id ${row.id}`)); content.append(p); });
    }
    const fills = rows.map(row => row.history?.fill?.state);
    $('setup-history-retry').hidden = !configured || !state.capabilities.edit || fills.includes('running') || !fills.includes('failed');
    $('setup-monitors-finish').hidden = !configured;
  }
  async function refresh(version) {
    try {
      const response = await fetch('/api/onboarding', { cache: 'no-store' }), result = await response.json();
      if (!active || version !== generation || submitting || S.pendingSave || !response.ok) return;
      if (result.revision !== state.revision) { S.conflict = true; S.notice('Settings changed in another tab or command. Reload to review them.'); return; }
      S.applyResult(result); render();
    } catch (_) { /* A status failure cannot erase the saved token or an input draft. */ }
    finally { if (active && version === generation) timer = setTimeout(() => refresh(version), STATUS_INTERVAL_MS); }
  }
  async function save(event) {
    event.preventDefault(); if (submitting || S.conflict) return;
    const input = $('setup-api-token'), button = event.target.querySelector('button'), error = $('setup-token-error');
    submitting = true; generation++; clearTimeout(timer); error.hidden = true; button.disabled = true;
    S.pendingSave = (async () => {
      try {
        await S.waitForWrites(); // a preceding visit may still be replacing the form value
        let response, result;
        try { response = await fetch('/api/token', { method: 'POST', headers: { 'Content-Type':'application/json', 'Accept':'application/json' }, body: JSON.stringify({ token:input.value, setup_nonce:state.nonce }) }); result = await response.json(); }
        catch (_) { throw new Error('The app did not answer. Your token may have been saved; try again to check.'); }
        if (result.nonce) state.nonce = result.nonce;
        if (!response.ok) throw new Error(result.error || 'The token could not be added. Try again.');
        input.value = ''; S.applyResult(result);
        const dialog = document.querySelector('.token-help-big'); if (dialog.open) dialog.close();
        $('setup-monitors-finish').hidden = false; $('setup-monitors-finish').focus({ preventScroll:true });
        render();
      } catch (e) { error.textContent = e.message; error.hidden = false; }
      finally { submitting = false; button.disabled = false; S.pendingSave = null; if (active) refresh(++generation); }
    })();
    await S.pendingSave;
  }
  S.monitors = {
    init() {
      TokenHelp.bind($('step-monitors')); $('setup-token-form').addEventListener('submit', save);
      $('setup-monitors-finish').addEventListener('click', S.finish);
      $('setup-history-retry').addEventListener('click', async () => {
        if (S.pendingSave || S.conflict) return;
        try { await S.post('history', {}); render(); } catch (e) { S.notice(e.message); }
      });
    },
    enter(step) {
      if (step !== 'monitors') return;
      active = true; const version = ++generation; render();
      // One normal current read on entry; subsequent local status polls never fetch upstreams.
      fetch('/api/current', { cache:'no-store' }).catch(() => {}).finally(() => { if (active && version === generation) refresh(version); });
    },
    leave() { active = false; generation++; clearTimeout(timer); }
  };
})();
