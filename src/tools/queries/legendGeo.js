/**
 * Legend Geo: search aerial and satellite imagery by words, by example or for
 * change, then check each match against its own image. A match is a lead until
 * that check says yes, so every row carries the check's answer.
 */

import { defineTool, ToolError } from '../catalog.js';
import {
  AREA_SCHEMA,
  POINT_SCHEMA,
  resolveArea,
  resolvePoint,
} from '../area.js';
import { countNoun } from '../results.js';

export const LEGEND_MAX_MATCHES = 30;
const DEFAULT_MATCHES = 12;
const ATTRIBUTION = 'Legend Geo';

const LIMIT = Object.freeze({
  type: 'integer',
  minimum: 1,
  maximum: LEGEND_MAX_MATCHES,
  description: `Most matches (default ${DEFAULT_MATCHES}, at most ${LEGEND_MAX_MATCHES}).`,
});
const SINCE = Object.freeze({
  type: 'string',
  pattern: '^[0-9]{4}(-[0-9]{2}(-[0-9]{2})?)?$',
  description:
    'Only images on or after this date: YYYY, YYYY-MM or YYYY-MM-DD.',
});
const CHECK = Object.freeze({
  type: 'boolean',
  description:
    'Check each match against its own image (default true; one more call).',
});
const RING = Object.freeze({
  type: 'array',
  description:
    'An outline inside the area to search instead of its box: [lon, lat] corners in order.',
  items: {
    type: 'array',
    items: { type: 'number' },
    minItems: 2,
    maxItems: 2,
  },
  minItems: 3,
  maxItems: 200,
});
const words = (description) => ({
  type: 'string',
  minLength: 1,
  maxLength: 160,
  description,
});

/** The route's failures as the catalog's. */
const ERROR_CODES = {
  invalid_request: 'invalid_arguments',
  refused: 'invalid_arguments',
  no_key: 'unavailable',
  key_rejected: 'unavailable',
  limited: 'retry_later',
  malformed: 'malformed',
};
const ERROR_TEXT = {
  no_key:
    'Legend Geo needs an API key. Add LGND_GEO_API_KEY in Provider Settings.',
  key_rejected:
    'Legend Geo refused the API key. Check LGND_GEO_API_KEY in Provider Settings.',
};

function toolError(error) {
  if (error?.name !== 'LegendGeoSourceError') return error;
  return new ToolError(
    ERROR_CODES[error.code] ?? 'unavailable',
    ERROR_TEXT[error.code] ?? error.message,
    { retryAfterSeconds: error.retryAfterSeconds },
  );
}

/** The area as the route takes it: an outline, a circle or a box. */
async function searchArea(args, context) {
  const area = await resolveArea(args.area, context);
  if (args.ring)
    return {
      label: area.label,
      area: { ring: args.ring.map(([lon, lat]) => ({ lat, lon })) },
    };
  if (area.center) {
    const { lat, lon, radiusKm } = area.center;
    return { label: area.label, area: { lat, lon, radius_km: radiusKm } };
  }
  if (area.west >= area.east)
    throw new ToolError(
      'invalid_arguments',
      'The area must not cross the antimeridian; search each side on its own',
    );
  const { south, north, west, east } = area;
  return { label: area.label, area: { south, north, west, east } };
}

/** Confirmed first, then unsure, then not judged, then ruled out. */
const CHECK_ORDER = ['yes', 'maybe', null, 'no'];

/**
 * Search, then check. A check that fails leaves the matches unchecked and
 * says why, rather than losing the search.
 */
async function searchAndCheck({ request, kind, claim }, { services, signal }) {
  const { legendGeo } = services;
  let found;
  try {
    found = await legendGeo.search(request, { signal });
  } catch (error) {
    throw toolError(error);
  }
  let calls = found.calls ?? 0;
  const answers = new Map();
  let checkError = null;
  if (claim && found.matches.length) {
    try {
      const checked = await legendGeo.check(
        { kind, claim, nodes: found.matches.map((row) => row.node) },
        { signal },
      );
      calls += checked.calls ?? 0;
      for (const place of checked.places) answers.set(place.node, place);
    } catch (error) {
      if (signal?.aborted) throw error;
      calls += error?.calls ?? 0;
      checkError = toolError(error)?.message || 'The check failed';
    }
  }
  const rows = found.matches
    .map((row) => ({
      ...row,
      check: answers.get(row.node)?.answer ?? null,
      reason: answers.get(row.node)?.reason || null,
    }))
    .sort(
      (a, b) => CHECK_ORDER.indexOf(a.check) - CHECK_ORDER.indexOf(b.check),
    );
  const count = (answer) => rows.filter((row) => row.check === answer).length;
  return {
    total: rows.length,
    confirmed: count('yes'),
    unsure: count('maybe'),
    ruled_out: count('no'),
    not_checked: count(null),
    checked: Boolean(claim) && !checkError,
    check_error: checkError,
    ...(found.example ? { example: found.example } : {}),
    rows,
    calls,
    index: request.index,
    attribution: ATTRIBUTION,
  };
}

/** What the check found, as the end of a summary sentence. */
function checkedPhrase(data) {
  if (!data.total) return '.';
  if (!data.checked) return '; none checked against its image.';
  return (
    `: ${data.confirmed} confirmed against their images, ${data.unsure} unsure, ` +
    `${data.ruled_out} ruled out, ${data.not_checked} not judged.`
  );
}

export const legendFindPlaces = defineTool({
  name: 'legend_find_places',
  title: 'Find places by how they look',
  description:
    'Places in the contiguous US whose 1 m aerial photo looks like the words ' +
    'given ("solar farm", "center pivot field"), best first, each checked ' +
    'against its own photo. It returns the best matches, never all of them, so ' +
    'do not count them as a total. Photos date from 2010 on; none is live.',
  inputSchema: {
    type: 'object',
    properties: {
      text: words('What an aerial photo of the thing shows, as a common noun.'),
      area: AREA_SCHEMA,
      ring: RING,
      since: SINCE,
      limit: LIMIT,
      check: CHECK,
    },
    required: ['text', 'area'],
    additionalProperties: false,
  },
  requires: ['legendGeo'],
  async run(args, context) {
    const { label, area } = await searchArea(args, context);
    const data = await searchAndCheck(
      {
        request: {
          mode: 'places',
          index: 'naip',
          text: args.text,
          area,
          limit: args.limit ?? DEFAULT_MATCHES,
          ...(args.since ? { since: args.since } : {}),
        },
        kind: 'place',
        claim: args.check === false ? null : `This place shows: ${args.text}.`,
      },
      context,
    );
    return {
      summary:
        `${countNoun(data.total, 'match', 'matches')} for "${args.text}" in ${label}` +
        checkedPhrase(data),
      data,
    };
  },
});

export const legendFindChanges = defineTool({
  name: 'legend_find_changes',
  title: 'Find places that became something',
  description:
    'Places in the contiguous US that became what the words say ("solar farm", ' +
    '"warehouse") between two aerial photos, with both dates, best first, each ' +
    'checked against its before and after photos. It returns the best matches, ' +
    'never all of them.',
  inputSchema: {
    type: 'object',
    properties: {
      text: words('What the places became, as a common noun.'),
      area: AREA_SCHEMA,
      ring: RING,
      since: SINCE,
      limit: LIMIT,
      check: CHECK,
    },
    required: ['text', 'area'],
    additionalProperties: false,
  },
  requires: ['legendGeo'],
  async run(args, context) {
    const { label, area } = await searchArea(args, context);
    const data = await searchAndCheck(
      {
        request: {
          mode: 'changes',
          index: 'naip',
          text: args.text,
          area,
          limit: args.limit ?? DEFAULT_MATCHES,
          ...(args.since ? { since: args.since } : {}),
        },
        kind: 'change',
        claim: args.check === false ? null : `This place became: ${args.text}.`,
      },
      context,
    );
    return {
      summary:
        `${countNoun(data.total, 'place')} that may have become "${args.text}" in ${label}` +
        checkedPhrase(data),
      data,
    };
  },
});

export const legendFindSimilar = defineTool({
  name: 'legend_find_similar',
  title: 'Find places that look like this one',
  description:
    'Places near a point that look like the point does, best first: worldwide ' +
    'from 10 m satellite images (index s2, monthly) or in the contiguous US ' +
    'from 1 m aerial photos (index naip). Say what the example is in `what` to ' +
    'have each match checked against its image.',
  inputSchema: {
    type: 'object',
    properties: {
      location: POINT_SCHEMA,
      radius_km: { type: 'number', minimum: 1, maximum: 2000 },
      index: { type: 'string', enum: ['s2', 'naip'] },
      what: words('What the example is, as a common noun, for the check.'),
      since: SINCE,
      limit: LIMIT,
    },
    required: ['location'],
    additionalProperties: false,
  },
  requires: ['legendGeo'],
  async run(args, context) {
    const at = await resolvePoint(args.location, context);
    const radius = args.radius_km ?? 50;
    const data = await searchAndCheck(
      {
        request: {
          mode: 'similar',
          index: args.index ?? 's2',
          at: { lat: at.lat, lon: at.lon },
          area: { lat: at.lat, lon: at.lon, radius_km: radius },
          limit: args.limit ?? DEFAULT_MATCHES,
          ...(args.since ? { since: args.since } : {}),
        },
        kind: 'place',
        claim: args.what ? `This place shows: ${args.what}.` : null,
      },
      context,
    );
    return {
      summary:
        `${countNoun(data.total, 'place')} within ${radius} km that look like ${at.label}` +
        checkedPhrase(data),
      data,
    };
  },
});

/** Legend Geo's tools, for a host to add to `coreTools`. */
export const legendGeoTools = Object.freeze([
  legendFindPlaces,
  legendFindSimilar,
  legendFindChanges,
]);
