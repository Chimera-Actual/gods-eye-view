/**
 * A stand-in for Legend Geo's MCP server, for tests and the browser gate. Its
 * answers have the real server's shape with made-up places and ids. It keeps
 * a session, answers tool calls as an event stream that it leaves open, and
 * wants one key.
 */
import { createServer } from 'node:http';

export const STUB_KEY = 'stub-legend-key';
const id = (n) => String(n).padStart(32, '0');
const table = (rows) => ({
  columns: Object.keys(rows[0] ?? { node: 0 }),
  rows: rows.map(Object.values),
});

/** Where the stand-in puts its matches: round the middle of the area asked. */
function middle({ ring, radius_km: radius, ...area }) {
  if (ring) return ring[0];
  if (radius !== undefined) return { lat: area.lat, lon: area.lon };
  return {
    lat: (area.south + area.north) / 2,
    lon: (area.west + area.east) / 2,
  };
}

const ANSWERS = {
  imagery_get: ({ index, lat, lon }) => ({
    node: `${index}/obs:${id(99)}`,
    observed: '2026-12-20',
    lat,
    lon,
  }),
  index_search_places: ({ limit, scope, like }) => {
    const at = middle(scope.area);
    return {
      index: scope.index,
      matches: table(
        Array.from({ length: Math.min(limit, 4) }, (_, i) => ({
          node: `${scope.index}/obs:${id(i + 1)}`,
          place: id(50 + i),
          observed: `202${i}-06-0${i + 1}`,
          lat: at.lat + i * 0.01,
          lon: at.lon + i * 0.01,
          bbox: [0, 0, 1, 1],
          similarity: 0.4 - i * 0.01,
        })),
      ),
      evidence: { status: like ? 'unresolved' : 'ok', rows: [] },
    };
  },
  index_search_changes: ({ scope }) => {
    const at = middle(scope.area);
    return {
      matches: table([
        {
          change: `naip/obs:${id(1)}>obs:${id(2)}`,
          place: id(50),
          before: '2019-06-14',
          after: '2021-11-14',
          lat: at.lat,
          lon: at.lon,
          before_bbox: [0, 0, 1, 1],
          after_bbox: [0, 0, 1, 1],
          similarity: 0.2,
        },
      ]),
    };
  },
  // The first is ruled out, the second confirmed, the third unsure and the
  // fourth left out, as the real check leaves out a place it did not judge.
  imagery_check: ({ nodes, claims }) => ({
    places: nodes.slice(0, 3).map((node, i) => {
      const answer = nodes.length === 1 ? 'yes' : ['no', 'yes', 'maybe'][i];
      return {
        node,
        fits: answer === 'no' ? null : claims[0],
        answer,
        reason: `Stand-in reason ${i + 1}.`,
      };
    }),
  }),
};

/**
 * @param {{port?: number}} [options]
 * @returns {Promise<{url: string, calls: {name: string, args: object}[], state: object, close: () => Promise<void>}>}
 *   `state.toolError` makes the next tool call fail with that text;
 *   `state.status` answers every request with that HTTP status;
 *   `state.endSession` forgets the open session once.
 */
export async function startLegendGeoStub({ port = 0 } = {}) {
  const calls = [];
  const state = { toolError: null, status: null, endSession: false };
  let sessions = 0;
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    if (state.status) return res.writeHead(state.status).end();
    if (req.headers.authorization !== `Bearer ${STUB_KEY}`)
      return res.writeHead(401).end();
    const message = JSON.parse(body);
    if (message.method === 'initialize') {
      sessions += 1;
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Mcp-Session-Id': `session-${sessions}`,
      });
      return res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: message.id,
          result: {
            protocolVersion: message.params.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: 'stub', version: '1' },
          },
        }),
      );
    }
    if (state.endSession) {
      state.endSession = false;
      sessions += 1;
    }
    if (req.headers['mcp-session-id'] !== `session-${sessions}`)
      return res.writeHead(404).end();
    if (message.id === undefined) return res.writeHead(202).end();
    const { name, arguments: args } = message.params;
    calls.push({ name, args });
    const text = state.toolError ?? JSON.stringify(ANSWERS[name](args));
    const answer = {
      jsonrpc: '2.0',
      id: message.id,
      result: {
        content: [{ type: 'text', text }],
        isError: state.toolError !== null,
      },
    };
    state.toolError = null;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    // A notification first; the stream then stays open.
    res.write(
      'data: {"jsonrpc":"2.0","method":"notifications/progress"}\r\n\r\n',
    );
    return res.write(`event: message\ndata: ${JSON.stringify(answer)}\n\n`);
  });
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}/mcp`,
    calls,
    state,
    close: () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      }),
  };
}
