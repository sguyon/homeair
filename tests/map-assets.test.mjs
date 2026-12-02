import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../static/map.js', import.meta.url), 'utf8');

function requestSetupMap() {
  const assets = [];
  const body = { dataset: {} };
  const map = {};
  const { NBMAP } = runInNewContext(`${source}\n;({ NBMAP });`, {
    APP: { place: { lat: null, lon: null } },
    selfWords: () => ({}),
    matchMedia: () => ({ matches: false }),
    window: {},
    $: id => id === 'nb-map' ? map : null,
    document: {
      body,
      createElement: tag => ({ tag }),
      head: { appendChild(node) { assets.push({ ...node }); } },
    },
  });
  NBMAP.update(null, [], null, [], { located: false });
  return { assets, body, map, NBMAP };
}

test('setup requests MapLibre JavaScript and CSS with integrity and anonymous CORS already set', () => {
  const { assets } = requestSetupMap();
  const published = 'https://cdn.jsdelivr.net/npm/maplibre-gl@4.7.1/dist/maplibre-gl';
  // Hashes of the original dist files in the independently verified npm tarball.
  assert.deepEqual(assets.map(({ tag, src, href, integrity, crossOrigin }) => [tag, src || href, integrity, crossOrigin]), [
    ['link', published + '.css', 'sha384-MinO0mNliZ3vwppuPOUnGa+iq619pfMhLVUXfC4LHwSCvF9H+6P/KO4Q7qBOYV5V', 'anonymous'],
    ['script', published + '.js', 'sha384-SYKAG6cglRMN0RVvhNeBY0r3FYKNOJtznwA0v7B5Vp9tr31xAHsZC0DqkQ/pZDmj', 'anonymous'],
  ]);
});

for (const [tag, name] of [['script', 'script'], ['link', 'stylesheet']]) {
  test(`a rejected MapLibre ${name} reaches the no-map fallback in setup`, async () => {
    const { assets, body, map, NBMAP } = requestSetupMap();
    assets.find(node => node.tag === tag).onerror?.(new Error('Asset unavailable'));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(body.dataset.mapReady, 'none');
    assert.match(map.innerHTML, /Your location and road list are still available/);
    assert.equal(await NBMAP.ready(), false);
  });
}
