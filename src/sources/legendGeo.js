/**
 * The app's Legend Geo routes (server/providers/legendGeo.js): a search over
 * aerial and satellite imagery, and a check of its matches against their
 * images. Failures carry the route's own `code` and message.
 */
import { readResponseJsonCapped } from './httpBody.js';

const MAX_BYTES = 1024 * 1024;

/** A route's failure: `code` is its error name, such as `no_key`. */
export class LegendGeoSourceError extends Error {
  constructor(code, message, { calls = 0, retryAfterSeconds = null } = {}) {
    super(message);
    this.name = 'LegendGeoSourceError';
    this.code = code;
    this.calls = calls;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export function createLegendGeoSource({
  fetchImpl = (...args) => globalThis.fetch(...args),
} = {}) {
  async function post(route, body, signal) {
    signal?.throwIfAborted();
    const response = await fetchImpl(`/api/legend-geo/${route}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      cache: 'no-store',
      signal,
    });
    const payload = await readResponseJsonCapped(
      response,
      MAX_BYTES,
      signal,
    ).catch(() => null);
    signal?.throwIfAborted();
    if (response.ok && payload) return payload;
    const wait = Number(response.headers.get('retry-after'));
    throw new LegendGeoSourceError(
      typeof payload?.error === 'string' ? payload.error : 'unavailable',
      typeof payload?.message === 'string'
        ? payload.message
        : `Legend Geo HTTP ${response.status}`,
      {
        calls: Number(payload?.calls) || 0,
        retryAfterSeconds: wait > 0 ? wait : null,
      },
    );
  }

  return {
    /** `{matches, example?, calls}`; see `searchPlan` in the route. */
    search: (request, { signal } = {}) => post('search', request, signal),
    /** `{places: [{node, answer, reason}], calls}`. */
    check: (request, { signal } = {}) => post('check', request, signal),
  };
}
