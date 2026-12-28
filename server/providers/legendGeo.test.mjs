import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import {
  checkPlan,
  LEGEND_GEO_URL,
  legendGeoProxy,
  legendGeoUrl,
  searchPlan,
} from './legendGeo.js';
import {
  startLegendGeoStub,
  STUB_KEY,
} from '../../src/testSupport/legendGeoServer.mjs';

const BOX = { south: 33, north: 34, west: -113, east: -112 };
const PLACES = { mode: 'places', text: 'solar farm', area: BOX, limit: 4 };

/** The routes on a real server, in front of the stand-in. */
async function serve(t, { key = STUB_KEY, ...options } = {}) {
  const stub = await startLegendGeoStub();
  const routes = new Map();
  legendGeoProxy({
    getKey: () => key,
    getUrl: () => stub.url,
    ...options,
  }).configureServer({
    middlewares: { use: (path, handler) => routes.set(path, handler) },
  });
  const server = createServer((req, res) => routes.get(req.url)(req, res));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await stub.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    stub,
    async post(route, body, init = {}) {
      const response = await fetch(`${base}/api/legend-geo/${route}`, {
        method: 'POST',
        body: JSON.stringify(body),
        ...init,
      });
      return { status: response.status, body: await response.json() };
    },
  };
}

test('a words search opens a session and returns only the fields the app reads', async (t) => {
  const { stub, post } = await serve(t);
  const { status, body } = await post('search', PLACES);
  assert.equal(status, 200);
  assert.equal(body.calls, 1);
  assert.equal(body.matches.length, 4);
  assert.deepEqual(body.matches[0], {
    node: `naip/obs:${'1'.padStart(32, '0')}`,
    lat: 33.5,
    lon: -112.5,
    observed: '2020-06-01',
    before: null,
    similarity: 0.4,
  });
  assert.deepEqual(stub.calls, [
    {
      name: 'index_search_places',
      args: { text: 'solar farm', limit: 4, scope: { index: 'naip', area: BOX } },
    },
  ]);
});

test('a look-alike search uses the newest image at the point as its example', async (t) => {
  const { stub, post } = await serve(t);
  const area = { lat: 10, lon: 20, radius_km: 50 };
  const { body } = await post('search', {
    mode: 'similar',
    index: 's2',
    at: { lat: 10, lon: 20 },
    area,
    since: '2026',
  });
  assert.equal(body.calls, 2);
  assert.equal(body.example.observed, '2026-12-20');
  assert.equal(stub.calls[1].args.like, body.example.node);
  assert.deepEqual(stub.calls[1].args.scope, { index: 's2', area, start: '2026' });
});

test('a change search keeps both dates, and its ids can be checked', async (t) => {
  const { stub, post } = await serve(t);
  const { body } = await post('search', { ...PLACES, mode: 'changes' });
  const [change] = body.matches;
  assert.equal(change.before, '2019-06-14');
  assert.equal(change.observed, '2021-11-14');
  const checked = await post('check', {
    kind: 'change',
    claim: 'This place became: solar farm.',
    nodes: [change.node],
  });
  assert.equal(checked.body.places[0].answer, 'yes');
  assert.deepEqual(stub.calls[1].args, {
    kind: 'change',
    claims: ['This place became: solar farm.'],
    nodes: [change.node],
  });
});

test('an ended session is opened again, once', async (t) => {
  const { stub, post } = await serve(t);
  await post('search', PLACES);
  stub.state.endSession = true;
  assert.equal((await post('search', PLACES)).status, 200);
  assert.equal(stub.calls.length, 2);
});

test('no key, a refused key, a limit and a refusal each say so', async (t) => {
  const none = await serve(t, { key: '' });
  assert.deepEqual((await none.post('search', PLACES)).body.error, 'no_key');
  assert.equal(none.stub.calls.length, 0);
  const wrong = await serve(t, { key: 'wrong-key' });
  const refused = await wrong.post('search', PLACES);
  assert.equal(refused.body.error, 'key_rejected');
  assert.doesNotMatch(JSON.stringify(refused.body), /wrong-key/);
  const { stub, post } = await serve(t);
  stub.state.toolError = 'REQUEST_REFUSED: no observation\nwithin 3 km';
  const outside = await post('search', PLACES);
  assert.equal(outside.status, 422);
  assert.equal(outside.body.message, 'REQUEST_REFUSED: no observation within 3 km');
  stub.state.status = 429;
  assert.equal((await post('search', PLACES)).status, 429);
});

test('a key that cannot be a header is never quoted back', async (t) => {
  const { post } = await serve(t, { key: 'secret\nvalue' });
  const { status, body } = await post('search', PLACES);
  assert.equal(status, 502);
  assert.doesNotMatch(JSON.stringify(body), /secret/);
});

test('a slow server times out, and one client is limited to a few a minute', async (t) => {
  const slow = await serve(t, {
    timeoutMs: 30,
    fetchImpl: (_url, { signal }) =>
      new Promise((_resolve, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason)),
      ),
  });
  assert.equal((await slow.post('search', PLACES)).status, 504);
  const { stub, post } = await serve(t);
  const statuses = [];
  for (let i = 0; i < 13; i += 1)
    statuses.push((await post('search', PLACES)).status);
  assert.equal(statuses.filter((status) => status === 200).length, 12);
  assert.equal(statuses.at(-1), 429);
  assert.equal(stub.calls.length, 12);
});

test('another site and other methods are refused before any call', async (t) => {
  const { stub, post } = await serve(t);
  const foreign = await post('search', PLACES, {
    headers: { Origin: 'https://example.com' },
  });
  assert.equal(foreign.status, 403);
  const get = await post('search', undefined, { method: 'GET', body: undefined });
  assert.equal(get.status, 405);
  assert.equal(stub.calls.length, 0);
});

test('requests are checked and rebuilt', () => {
  const bad = (plan, body) =>
    assert.throws(() => plan(body), { code: 'invalid_request' });
  bad(searchPlan, null);
  bad(searchPlan, { ...PLACES, text: ' ' });
  bad(searchPlan, { ...PLACES, index: 's2' });
  bad(searchPlan, { ...PLACES, limit: 31 });
  bad(searchPlan, { ...PLACES, since: 'last year' });
  bad(searchPlan, { ...PLACES, mode: 'other' });
  bad(searchPlan, { ...PLACES, area: { ...BOX, west: 170, east: -170 } });
  bad(searchPlan, { ...PLACES, area: { ring: [{ lat: 1, lon: 1 }] } });
  bad(checkPlan, { kind: 'place', claim: 'x', nodes: ['../etc'] });
  bad(checkPlan, { kind: 'place', claim: 'x', nodes: [] });
  const plan = searchPlan({ ...PLACES, extra: 1, area: { ...BOX, extra: 1 } });
  assert.deepEqual(plan.scope, { index: 'naip', area: BOX });
  assert.equal(plan.extra, undefined);
});

test('the key goes only to Legend Geo, an https address or this machine', () => {
  assert.equal(legendGeoUrl(''), LEGEND_GEO_URL);
  assert.equal(legendGeoUrl('http://127.0.0.1:9/mcp'), 'http://127.0.0.1:9/mcp');
  assert.throws(() => legendGeoUrl('http://example.com/mcp'));
  assert.throws(() => legendGeoUrl('https://user:pass@example.com/mcp'));
});
