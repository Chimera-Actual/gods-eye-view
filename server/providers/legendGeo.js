/**
 * Legend Geo (/api/legend-geo/*): place, look-alike and change search over
 * aerial and satellite imagery, and a check of the matches against their
 * imagery, through Legend Geo's MCP server with the server's own key.
 *
 *   POST /api/legend-geo/search  one of three searches, see `searchPlan`
 *   POST /api/legend-geo/check   { kind, claim, nodes }
 *
 * The browser picks a search and its values; which Legend tools run, and with
 * which arguments, is decided here. Every upstream call counts against the
 * account's daily allowance, so the routes sit behind the cross-site gate and
 * a per-client limit, and each answer says how many calls it made.
 */
import {
  isLoopbackPeer,
  clientKey,
  makeCostRateLimiter,
} from './common/rate-limit.js';
import { sameSiteGated } from './common/same-site.js';
import { createMcpClient, LegendGeoError } from './legendGeo/mcpClient.js';

export const LEGEND_GEO_URL = 'https://geo.legend.earth/mcp';
/** Matches a search may ask for: as many as one check judges. */
export const LEGEND_GEO_MAX_MATCHES = 30;
/** Requests a minute from one client: a run makes two. */
const DEFAULT_PER_MIN = 12;
const TIMEOUT_MS = 150_000;
const MAX_REQUEST_BYTES = 64 * 1024;
const MAX_RING_POINTS = 200;
const MAX_WORDS = 200;
const INDEXES = new Set(['naip', 's2']);
/** An observation, or a change: two observations joined by `>`. */
const NODE = /^[a-z][a-z0-9-]{0,31}\/obs:[0-9a-f]{32}(?:>obs:[0-9a-f]{32})?$/;
const DATE = /^\d{4}(?:-\d{2}(?:-\d{2})?)?$/;

const STATUS = {
  invalid_request: 400,
  no_key: 503,
  key_rejected: 503,
  limited: 429,
  refused: 422,
  malformed: 502,
  unavailable: 502,
  timeout: 504,
};

const invalid = (message) => new LegendGeoError('invalid_request', message);

/** The server address: Legend Geo's, or LGND_GEO_MCP_URL (https, or this machine). */
export function legendGeoUrl(raw = process.env.LGND_GEO_MCP_URL) {
  const text = String(raw ?? '').trim();
  if (!text) return LEGEND_GEO_URL;
  try {
    const url = new URL(text);
    const local = url.hostname === 'localhost' || isLoopbackPeer(url.hostname);
    if (
      !url.username &&
      !url.password &&
      (url.protocol === 'https:' || (url.protocol === 'http:' && local))
    )
      return url.href;
  } catch {
    // Refused below.
  }
  throw new LegendGeoError(
    'unavailable',
    'LGND_GEO_MCP_URL is not an https address',
  );
}

const number = (value, min, max) =>
  typeof value === 'number' && value >= min && value <= max;

function words(value, what) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) throw invalid(`${what} is required`);
  if (text.length > MAX_WORDS) throw invalid(`${what} is too long`);
  return text;
}

const point = (value) =>
  number(value?.lat, -90, 90) && number(value?.lon, -180, 180)
    ? { lat: value.lat, lon: value.lon }
    : null;

/** A box, a circle or a ring, rebuilt from its own fields. */
function areaOf(area) {
  if (Array.isArray(area?.ring)) {
    const ring = area.ring.map(point);
    if (ring.length < 3 || ring.length > MAX_RING_POINTS || ring.includes(null))
      throw invalid('area.ring is not a usable outline');
    return { ring };
  }
  if (area?.radius_km !== undefined) {
    const centre = point(area);
    if (!centre || !number(area.radius_km, 0.1, 2000))
      throw invalid('area is not a usable circle');
    return { ...centre, radius_km: area.radius_km };
  }
  const { south, north, west, east } = area ?? {};
  if (
    !number(south, -90, 90) ||
    !number(north, -90, 90) ||
    !number(west, -180, 180) ||
    !number(east, -180, 180) ||
    south >= north
  )
    throw invalid('area must be a box, a circle or an outline');
  if (west >= east) throw invalid('area must not cross the antimeridian');
  return { south, north, west, east };
}

/** A search request checked and rebuilt; throws `invalid_request`. */
export function searchPlan(body) {
  const { mode, index = 'naip', limit = 12, since } = body ?? {};
  if (!INDEXES.has(index)) throw invalid('index must be naip or s2');
  if (!Number.isInteger(limit) || limit < 1 || limit > LEGEND_GEO_MAX_MATCHES)
    throw invalid(`limit must be 1 to ${LEGEND_GEO_MAX_MATCHES}`);
  if (since !== undefined && !DATE.test(String(since)))
    throw invalid('since must be YYYY, YYYY-MM or YYYY-MM-DD');
  const scope = {
    index,
    area: areaOf(body?.area),
    ...(since === undefined ? {} : { start: String(since) }),
  };
  if (mode === 'similar') {
    const at = point(body.at);
    if (!at) throw invalid('at must be a lat and lon');
    return { mode, at, limit, scope };
  }
  if (index !== 'naip') throw invalid('A search in words needs the naip index');
  if (mode === 'places')
    return { mode, text: words(body.text, 'text'), limit, scope };
  if (mode === 'changes')
    return { mode, text: words(body.text, 'text'), limit, scope };
  throw invalid('mode must be places, similar or changes');
}

/** A check request checked and rebuilt; throws `invalid_request`. */
export function checkPlan(body) {
  const { kind, nodes } = body ?? {};
  if (kind !== 'place' && kind !== 'change')
    throw invalid('kind must be place or change');
  if (
    !Array.isArray(nodes) ||
    !nodes.length ||
    nodes.length > LEGEND_GEO_MAX_MATCHES ||
    nodes.some((node) => typeof node !== 'string' || !NODE.test(node))
  )
    throw invalid(`nodes must be 1 to ${LEGEND_GEO_MAX_MATCHES} result ids`);
  return { kind, claims: [words(body.claim, 'claim')], nodes };
}

/** `{columns, rows}` as a list of objects. */
function tableRows(table) {
  if (!Array.isArray(table?.columns) || !Array.isArray(table?.rows))
    throw new LegendGeoError(
      'malformed',
      'Legend Geo sent an answer that could not be read',
    );
  return table.rows
    .filter(Array.isArray)
    .map((row) =>
      Object.fromEntries(table.columns.map((name, i) => [name, row[i]])),
    );
}

const dateOf = (value) =>
  typeof value === 'string' && DATE.test(value) ? value : null;

/** The matches a search found, each with only the fields the app reads. */
function matchesOf(answer) {
  return tableRows(answer?.matches).flatMap((row) => {
    const node = row.change ?? row.node;
    const at = point(row);
    if (typeof node !== 'string' || !NODE.test(node) || !at) return [];
    return [
      {
        node,
        ...at,
        observed: dateOf(row.after ?? row.observed),
        before: dateOf(row.before),
        similarity: number(row.similarity, -1, 1) ? row.similarity : null,
      },
    ];
  });
}

async function runSearch(plan, callTool) {
  const { mode, limit, scope } = plan;
  if (mode === 'places')
    return {
      matches: matchesOf(
        await callTool('index_search_places', {
          text: plan.text,
          limit,
          scope,
        }),
      ),
    };
  if (mode === 'changes')
    return {
      matches: matchesOf(
        await callTool('index_search_changes', {
          text: plan.text,
          limit,
          scope,
        }),
      ),
    };
  // The newest image at the point is the example the others are compared to.
  const example = await callTool('imagery_get', {
    index: scope.index,
    ...plan.at,
  });
  if (typeof example?.node !== 'string' || !NODE.test(example.node))
    throw new LegendGeoError(
      'malformed',
      'Legend Geo sent an answer that could not be read',
    );
  const answer = await callTool('index_search_places', {
    like: example.node,
    level: 'observations',
    limit,
    scope,
  });
  return {
    example: {
      node: example.node,
      observed: dateOf(example.observed),
      cloudy: Number(example.cloud) > 0,
      ...point(example),
    },
    matches: matchesOf(answer).filter((row) => row.node !== example.node),
  };
}

async function runCheck(plan, callTool) {
  const answer = await callTool('imagery_check', plan);
  const asked = new Set(plan.nodes);
  return {
    places: (Array.isArray(answer?.places) ? answer.places : [])
      .filter(
        (place) =>
          asked.has(place?.node) &&
          ['yes', 'maybe', 'no'].includes(place.answer),
      )
      .map((place) => ({
        node: place.node,
        answer: place.answer,
        reason: String(place.reason ?? '').slice(0, 500),
      })),
  };
}

/** The request body as JSON, refused past the size limit. */
async function readBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_REQUEST_BYTES) throw invalid('The request is too large');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw invalid('The request is not JSON');
  }
}

/**
 * @param {{getKey?: () => string, getUrl?: () => string, fetchImpl?: typeof fetch, timeoutMs?: number}} [options]
 * @returns {import('vite').Plugin}
 */
export function legendGeoProxy({
  getKey = () => process.env.LGND_GEO_API_KEY || '',
  getUrl = legendGeoUrl,
  fetchImpl,
  timeoutMs = TIMEOUT_MS,
} = {}) {
  // Built on first use, once the environment files are loaded.
  let limiter;
  let client = null;
  let clientFor = '';

  function clientNow() {
    const key = String(getKey()).trim();
    if (!key) throw new LegendGeoError('no_key', 'Legend Geo needs an API key');
    const url = getUrl();
    const id = `${url}\n${key}`;
    if (clientFor !== id) {
      client = createMcpClient({ url, key, fetchImpl });
      clientFor = id;
    }
    return client;
  }

  const route = (plan, run) =>
    sameSiteGated(async (req, res) => {
      const reply = (status, value, headers = {}) => {
        if (res.destroyed) return;
        res.writeHead(status, {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
          ...headers,
        });
        res.end(JSON.stringify(value));
      };
      if (req.method !== 'POST')
        return reply(405, { error: 'method_not_allowed' }, { Allow: 'POST' });
      const gone = new AbortController();
      res.once('close', () => gone.abort());
      const deadline = AbortSignal.timeout(timeoutMs);
      const signal = AbortSignal.any([gone.signal, deadline]);
      let calls = 0;
      try {
        const planned = plan(await readBody(req));
        const upstream = clientNow();
        limiter ??= {
          allow: makeCostRateLimiter(
            process.env.GEV_RATELIMIT_LEGEND_GEO_PER_MIN,
            DEFAULT_PER_MIN,
          ),
        };
        if (limiter.allow && !limiter.allow(clientKey(req)))
          throw new LegendGeoError(
            'limited',
            'Too many Legend Geo searches in a minute; wait and try again',
            { retryAfterSeconds: 60 },
          );
        const answer = await run(planned, (name, args) => {
          calls += 1;
          return upstream.callTool(name, args, { signal });
        });
        return reply(200, { ...answer, calls });
      } catch (error) {
        if (gone.signal.aborted) return undefined;
        const failure = deadline.aborted
          ? new LegendGeoError('timeout', 'Legend Geo took too long to answer')
          : error instanceof LegendGeoError
            ? error
            : new LegendGeoError('unavailable', 'The Legend Geo search failed');
        const wait = failure.retryAfterSeconds;
        return reply(
          STATUS[failure.code] ?? 502,
          { error: failure.code, message: failure.message, calls },
          wait ? { 'Retry-After': String(wait) } : {},
        );
      }
    });

  const search = route(searchPlan, runSearch);
  const check = route(checkPlan, runCheck);
  const install = ({ middlewares }) => {
    middlewares.use('/api/legend-geo/search', search);
    middlewares.use('/api/legend-geo/check', check);
  };
  return {
    name: 'legend-geo',
    configureServer: install,
    configurePreviewServer: install,
  };
}
