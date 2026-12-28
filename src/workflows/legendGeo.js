/**
 * Legend Geo's searches as workflows, which this app registers beside Core's.
 * Their own text is English only: it has no entries in the translation
 * catalogs, so other languages show it as written.
 */
import { msg } from '../i18n/index.js';
import { ToolError } from '../tools/catalog.js';
import { LEGEND_MAX_MATCHES } from '../tools/queries/legendGeo.js';
import { defineWorkflow } from './registry.js';
import { scopeBox, scopePoint } from './coreWorkflows.js';

/** Longest words shown on a pin. */
const PIN_WORDS_MAX = 40;
/** Outline corners a search takes; a finer shape is searched by its box. */
const RING_MAX = 200;
const SINCE = /^\d{4}(-\d{2}(-\d{2})?)?$/;

const CONTROLS = Object.freeze({
  since: {
    param: 'since',
    kind: 'text',
    label: 'Images since', // i18n-ignore: English only
    placeholder: 'optional: 2023 or 2023-06-15', // i18n-ignore: English only
    maxLength: 10,
    default: '',
  },
  limit: {
    param: 'limit',
    kind: 'number',
    label: 'Most matches', // i18n-ignore: English only
    min: 1,
    max: LEGEND_MAX_MATCHES,
    step: 1,
    default: 12,
  },
  check: {
    param: 'check',
    kind: 'toggle',
    label: 'Check each match against its image', // i18n-ignore: English only
    default: true,
  },
});

const textOf = (value) => String(value ?? '').trim();

/** The words a search needs, or a refusal that says so. */
function wordsOf(params) {
  const text = textOf(params.text);
  if (!text)
    throw new ToolError('invalid_arguments', 'Say what to look for first.');
  if (text.length > 160)
    throw new ToolError(
      'invalid_arguments',
      'That is too long: use 160 characters or fewer.',
    );
  return text;
}

function sinceOf(params) {
  const since = textOf(params.since);
  if (!since) return {};
  if (!SINCE.test(since))
    throw new ToolError(
      'invalid_arguments',
      'Write the date as 2023, 2023-06 or 2023-06-15.',
    );
  return { since };
}

const limitOf = (params) =>
  Number.isFinite(params.limit) ? Math.round(params.limit) : 12;

/** Where to search: a drawn shape's outline, a box, or round a point. */
function areaArgs(params, scope) {
  // A buffered pin is a disc: its buffer is the radius.
  const { km, original } = scope?.buffer ?? {};
  if (original?.type === 'Point') {
    const [lon, lat] = original.coordinates;
    return { area: { lat, lon, radius_km: km } };
  }
  const box = scopeBox(scope);
  if (box) {
    const { type, coordinates } = scope.outline ?? {};
    // The ring repeats its first corner at the end.
    const ring = type === 'Polygon' ? coordinates[0].slice(0, -1) : null;
    return {
      area: { bbox: [box.west, box.south, box.east, box.north] },
      ...(ring && ring.length >= 3 && ring.length <= RING_MAX
        ? { ring: ring.map(([lon, lat]) => [lon, lat]) }
        : {}),
    };
  }
  const { lat, lon } = pointOf(scope);
  return {
    area: {
      lat,
      lon,
      radius_km: Number.isFinite(params.radiusKm) ? params.radiusKm : 25,
    },
  };
}

function pointOf(scope) {
  const point = scopePoint(scope);
  if (!point)
    throw new ToolError(
      'invalid_arguments',
      'This item has no position to search around.',
    );
  return point;
}

const CHECK_WORDS = { yes: 'Confirmed', maybe: 'Unsure' };
const coordinates = ({ lat, lon }) => `${lat.toFixed(4)}, ${lon.toFixed(4)}`;
const datesOf = (row) =>
  row.before ? `${row.before} to ${row.observed}` : row.observed;

/**
 * A run's answer: confirmed, unsure and unjudged matches as evidence and
 * pins; ruled-out ones only as notes, so nothing the check refused is drawn.
 */
function collectMatches(result, name) {
  const data = result?.data ?? {};
  const rows = Array.isArray(data.rows) ? data.rows : [];
  const candidates = rows.filter((row) => row.check !== 'no');
  const short =
    name.length > PIN_WORDS_MAX ? `${name.slice(0, PIN_WORDS_MAX - 1)}…` : name;
  const fallbacks = [];
  const warn = (text) => fallbacks.push({ text, tone: 'warning' });
  if (!rows.length)
    warn(
      'No match here. Words search only the contiguous US; try a wider area or other words.',
    );
  else if (data.check_error)
    warn(`The matches are not checked: ${data.check_error}`);
  else if (!data.checked)
    warn(
      'These matches are not checked against their images. Treat them as leads.',
    );
  else if (data.not_checked)
    warn(
      `${data.not_checked} of ${data.total} matches could not be judged; they are marked Unchecked.`,
    );
  if (data.example?.cloudy)
    warn('The newest image of the example is cloudy, so matches may be poor.');
  if (rows.length)
    fallbacks.push(
      'These are the best matches, not every one. A large site can match more than once.',
    );
  if (data.example)
    fallbacks.push(
      `Example image: ${data.example.observed ?? 'undated'}, ${data.example.node}`,
    );
  for (const row of rows)
    if (row.check === 'no')
      fallbacks.push(
        `Ruled out at ${coordinates(row)}: ${row.reason ?? 'its image does not show it'}`,
      );
  fallbacks.push(`Legend Geo calls used: ${data.calls ?? 0}`);
  const label = (row) =>
    row.check === 'yes'
      ? short
      : `${CHECK_WORDS[row.check] ?? 'Unchecked'}: ${short}`;
  return {
    summary: !rows.length
      ? 'No matches'
      : data.checked
        ? `${data.confirmed} of ${data.total} matches confirmed`
        : `${data.total} unchecked matches`,
    evidence: candidates.map((row) => ({
      label: label(row),
      detail: [
        row.check === 'yes' ? CHECK_WORDS.yes : null,
        `image ${datesOf(row) ?? 'undated'}`,
        coordinates(row),
        row.reason,
        row.node,
      ]
        .filter(Boolean)
        .join(' · '),
      at: { lat: row.lat, lon: row.lon },
    })),
    fallbacks,
    artifacts: candidates.map((row) => ({
      kind: 'marker',
      position: { lat: row.lat, lon: row.lon },
      label: [label(row), row.observed].filter(Boolean).join(' · '),
    })),
  };
}

const RADIUS = Object.freeze({
  param: 'radiusKm',
  kind: 'number',
  label: msg('Radius around a point (km)'),
  unbuffered: true,
  min: 1,
  max: 500,
  step: 1,
  default: 25,
});

export const legendFindWorkflow = defineWorkflow({
  workflowId: 'legend_find_places',
  frame: 'place',
  tool: 'legend_find_places',
  title: 'Find by look', // i18n-ignore: English only
  summary:
    'Places whose aerial photo looks like your words, each checked against its photo. Contiguous US, photos from 2010 on.',
  icon: 'travel_explore',
  phrases: ['legend search', 'find by look', 'search imagery'],
  group: 'detect',
  section: 'imagery',
  appliesTo: { scopes: ['entity', 'aoi', 'scene'] },
  controls: [
    {
      param: 'text',
      kind: 'text',
      label: 'Look for', // i18n-ignore: English only
      placeholder: 'solar farm, quarry', // i18n-ignore: English only
      maxLength: 160,
      default: '',
      head: true,
    },
    RADIUS,
    CONTROLS.since,
    CONTROLS.limit,
    CONTROLS.check,
  ],
  toArgs: (params, scope) => ({
    text: wordsOf(params),
    ...areaArgs(params, scope),
    ...sinceOf(params),
    limit: limitOf(params),
    check: params.check !== false,
  }),
  collect: (result, { params }) => collectMatches(result, textOf(params.text)),
});

export const legendChangesWorkflow = defineWorkflow({
  workflowId: 'legend_find_changes',
  frame: 'place',
  tool: 'legend_find_changes',
  title: 'Find what changed', // i18n-ignore: English only
  summary:
    'Places that became what you name between two aerial photos, each checked against both. Contiguous US.',
  icon: 'history',
  phrases: ['legend changes', 'what changed', 'find changes'],
  group: 'detect',
  section: 'imagery',
  appliesTo: { scopes: ['entity', 'aoi', 'scene'] },
  controls: [
    {
      param: 'text',
      kind: 'text',
      label: 'Became', // i18n-ignore: English only
      placeholder: 'solar farm, warehouse', // i18n-ignore: English only
      maxLength: 160,
      default: '',
      head: true,
    },
    RADIUS,
    CONTROLS.since,
    CONTROLS.limit,
    CONTROLS.check,
  ],
  toArgs: (params, scope) => ({
    text: wordsOf(params),
    ...areaArgs(params, scope),
    ...sinceOf(params),
    limit: limitOf(params),
    check: params.check !== false,
  }),
  collect: (result, { params }) => collectMatches(result, textOf(params.text)),
});

export const legendSimilarWorkflow = defineWorkflow({
  workflowId: 'legend_find_similar',
  frame: 'place',
  // The example is one spot; the radius says how far to look from it.
  buffer: false,
  tool: 'legend_find_similar',
  title: 'Find places like this', // i18n-ignore: English only
  summary:
    'Places that look like the selected spot, a pin, or the centre of a shape or the view. Worldwide by satellite, or by aerial photo in the US.',
  icon: 'grid_view',
  phrases: ['places like this', 'find similar places', 'looks like this'],
  group: 'detect',
  section: 'imagery',
  appliesTo: { scopes: ['entity', 'aoi', 'scene'], moving: false },
  controls: [
    {
      param: 'index',
      kind: 'segmented',
      label: 'Images', // i18n-ignore: English only
      options: [
        { value: 's2', label: 'World, 10 m' }, // i18n-ignore: English only
        { value: 'naip', label: 'US, 1 m' }, // i18n-ignore: English only
      ],
      default: 's2',
    },
    {
      param: 'what',
      kind: 'text',
      label: 'What it is', // i18n-ignore: English only
      placeholder: 'optional; checks each match', // i18n-ignore: English only
      maxLength: 160,
      default: '',
      head: true,
    },
    {
      param: 'radiusKm',
      kind: 'number',
      label: 'How far to look (km)', // i18n-ignore: English only
      min: 1,
      max: 500,
      step: 1,
      default: 50,
    },
    CONTROLS.since,
    CONTROLS.limit,
  ],
  toArgs(params, scope) {
    const { lat, lon } = pointOf(scope);
    const what = textOf(params.what);
    if (what.length > 160)
      throw new ToolError(
        'invalid_arguments',
        'That is too long: use 160 characters or fewer.',
      );
    return {
      location: { lat, lon },
      radius_km: Number.isFinite(params.radiusKm) ? params.radiusKm : 50,
      index: params.index === 'naip' ? 'naip' : 's2',
      ...(what ? { what } : {}),
      ...sinceOf(params),
      limit: limitOf(params),
    };
  },
  collect: (result, { params }) =>
    collectMatches(result, textOf(params.what) || 'Looks alike'),
});

/** Legend Geo's workflows, in the order the panel lists them. */
export const LEGEND_WORKFLOWS = Object.freeze([
  legendFindWorkflow,
  legendSimilarWorkflow,
  legendChangesWorkflow,
]);
