import assert from 'node:assert/strict';
import test from 'node:test';
import { composeCatalog } from '../tools/index.js';
import { legendGeoTools } from '../tools/queries/legendGeo.js';
import { LegendGeoSourceError } from '../sources/legendGeo.js';
import { createWorkflowRegistry } from './registry.js';
import {
  LEGEND_WORKFLOWS,
  legendChangesWorkflow,
  legendFindWorkflow,
  legendSimilarWorkflow,
} from './legendGeo.js';

const node = (n) => `naip/obs:${String(n).padStart(32, '0')}`;
const match = (n) => ({
  node: node(n),
  lat: 33 + n / 100,
  lon: -112,
  observed: '2025-06-10',
  before: null,
  similarity: 0.3,
});
const VIEW = {
  kind: 'scene',
  bounds: { west: -113, south: 33, east: -112, north: 34 },
};

/** Run a workflow as a run does, with a stand-in for the app's routes. */
async function run(def, params, scope, legendGeo) {
  const requests = [];
  const catalog = composeCatalog({
    tools: legendGeoTools,
    services: {
      legendGeo: {
        search: async (request) => {
          requests.push(request);
          return legendGeo.search(request);
        },
        check: async (request) => {
          requests.push(request);
          return legendGeo.check(request);
        },
      },
    },
  });
  const result = await catalog.call(def.tool, def.toArgs(params, scope));
  return { requests, result, found: def.collect(result, { params, scope }) };
}

const FOUR = { matches: [1, 2, 3, 4].map(match), calls: 1 };
const CHECKED = {
  places: [
    { node: node(1), answer: 'no', reason: 'A parking lot.' },
    { node: node(2), answer: 'yes', reason: 'Panels.' },
    { node: node(3), answer: 'maybe', reason: 'Unclear.' },
  ],
  calls: 1,
};

test('matches are ordered by the check, and a ruled-out one is not drawn', async () => {
  const { found, result, requests } = await run(
    legendFindWorkflow,
    { text: 'solar farm', limit: 4, check: true, since: '' },
    VIEW,
    { search: () => FOUR, check: () => CHECKED },
  );
  assert.equal(requests[1].claim, 'This place shows: solar farm.');
  assert.deepEqual(
    result.data.rows.map((row) => row.check),
    ['yes', 'maybe', null, 'no'],
  );
  assert.equal(found.summary, '1 of 4 matches confirmed');
  assert.deepEqual(
    found.evidence.map((item) => item.label),
    ['solar farm', 'Unsure: solar farm', 'Unchecked: solar farm'],
  );
  assert.equal(found.artifacts.length, 3);
  assert.ok(
    found.fallbacks.some((note) => /^Ruled out at .*parking lot/.test(note)),
  );
  assert.ok(found.fallbacks.includes('Legend Geo calls used: 2'));
});

test('a failed check keeps the matches and says they are unchecked', async () => {
  const { found, result } = await run(
    legendFindWorkflow,
    { text: 'quarry' },
    VIEW,
    {
      search: () => FOUR,
      check: () => {
        throw new LegendGeoSourceError('timeout', 'Too slow', { calls: 1 });
      },
    },
  );
  assert.equal(result.data.calls, 2);
  assert.equal(found.summary, '4 unchecked matches');
  assert.match(found.fallbacks[0].text, /not checked: Too slow/);
});

test('a missing key names the setting to add', async () => {
  await assert.rejects(
    run(legendFindWorkflow, { text: 'quarry' }, VIEW, {
      search: () => {
        throw new LegendGeoSourceError('no_key', 'x');
      },
    }),
    { code: 'unavailable', message: /LGND_GEO_API_KEY in Provider Settings/ },
  );
});

test('a drawn shape is searched by its outline, a pin by its radius', async () => {
  const none = { search: () => ({ matches: [], calls: 1 }) };
  const ring = [
    [-112, 33],
    [-111, 33],
    [-111, 34],
    [-112, 33],
  ];
  const shape = {
    kind: 'aoi',
    geometry: 'polygon',
    positions: ring.slice(0, -1).map(([lon, lat]) => ({ lat, lon })),
    outline: { type: 'Polygon', coordinates: [ring] },
  };
  const drawn = await run(legendChangesWorkflow, { text: 'mine' }, shape, none);
  assert.deepEqual(drawn.requests[0].area, { ring: shape.positions });
  assert.equal(drawn.requests.length, 1);
  assert.equal(drawn.found.summary, 'No matches');
  const pin = {
    kind: 'aoi',
    geometry: 'point',
    positions: [{ lat: 33, lon: -112 }],
  };
  const near = await run(
    legendFindWorkflow,
    { text: 'mine', radiusKm: 8, since: '2024' },
    pin,
    none,
  );
  assert.deepEqual(near.requests[0].area, { lat: 33, lon: -112, radius_km: 8 });
  assert.equal(near.requests[0].since, '2024');
});

test('look-alikes are checked only when the example is named', async () => {
  const answers = {
    search: () => ({
      ...FOUR,
      example: { node: node(9), observed: '2026-12-27', cloudy: true },
    }),
    check: () => CHECKED,
  };
  const plain = await run(legendSimilarWorkflow, {}, VIEW, answers);
  assert.equal(plain.requests.length, 1);
  assert.equal(plain.requests[0].index, 's2');
  assert.deepEqual(plain.requests[0].at, { lat: 33.5, lon: -112.5 });
  assert.ok(plain.found.fallbacks.some((note) => /cloudy/.test(note.text)));
  const named = await run(
    legendSimilarWorkflow,
    { what: 'open-pit mine' },
    VIEW,
    answers,
  );
  assert.equal(named.requests[1].claim, 'This place shows: open-pit mine.');
});

test('empty words and a bad date are refused before a search', () => {
  assert.throws(() => legendFindWorkflow.toArgs({ text: ' ' }, VIEW), {
    code: 'invalid_arguments',
  });
  assert.throws(
    () => legendFindWorkflow.toArgs({ text: 'x', since: 'June' }, VIEW),
    { code: 'invalid_arguments' },
  );
});

test('the workflows register beside each other', () => {
  const registry = createWorkflowRegistry();
  for (const def of LEGEND_WORKFLOWS) registry.register(def);
  assert.equal(registry.list().length, 3);
});
