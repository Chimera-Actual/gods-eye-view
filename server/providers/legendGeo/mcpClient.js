/**
 * A minimal client for one MCP server over Streamable HTTP: it opens a
 * session, calls a tool and returns the tool's JSON answer. Only what the
 * Legend Geo routes need; it lists no tools and handles no server requests.
 */

/** The protocol revision asked for; the server's own answer is then used. */
const PROTOCOL_VERSION = '2025-06-18';
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_MESSAGE_CHARS = 300;

/** A failure with a stable code. Its message never carries the key. */
export class LegendGeoError extends Error {
  constructor(code, message, { retryAfterSeconds = null } = {}) {
    super(message);
    this.name = 'LegendGeoError';
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

const malformed = () =>
  new LegendGeoError(
    'malformed',
    'Legend Geo sent an answer that could not be read',
  );

/** Each `data` payload of a server-sent event stream, as it completes. */
async function* sseMessages(chunks) {
  let text = '';
  for await (const chunk of chunks) {
    text += chunk;
    for (;;) {
      const end = /\r?\n\r?\n/.exec(text);
      if (!end) break;
      const event = text.slice(0, end.index);
      text = text.slice(end.index + end[0].length);
      const data = event
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).replace(/^ /, ''))
        .join('\n');
      if (data) yield data;
    }
  }
}

/** The body as text chunks, refused once it passes the size limit. */
async function* textChunks(response) {
  const decoder = new TextDecoder();
  let total = 0;
  for await (const chunk of response.body ?? []) {
    total += chunk.byteLength;
    if (total > MAX_RESPONSE_BYTES) throw malformed();
    yield decoder.decode(chunk, { stream: true });
  }
}

/** The JSON-RPC answer to request `id`, from a JSON or an event-stream body. */
async function readAnswer(response, id) {
  const type = response.headers.get('content-type') || '';
  const parse = (text) => {
    try {
      return JSON.parse(text);
    } catch {
      throw malformed();
    }
  };
  if (/^text\/event-stream\b/i.test(type)) {
    // Leaving the loop cancels the body: a server may hold the stream open.
    for await (const data of sseMessages(textChunks(response))) {
      const message = parse(data);
      if (message?.id === id) return message;
    }
    throw malformed();
  }
  let text = '';
  for await (const chunk of textChunks(response)) text += chunk;
  const message = parse(text);
  if (message?.id !== id) throw malformed();
  return message;
}

const oneLine = (text) =>
  String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_MESSAGE_CHARS);

/** A tool result's text blocks joined. */
const resultText = (result) =>
  (Array.isArray(result?.content) ? result.content : [])
    .filter((block) => block?.type === 'text')
    .map((block) => block.text)
    .join('\n');

function retryAfter(response) {
  const seconds = Number(response.headers.get('retry-after'));
  return Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds) : null;
}

/**
 * @param {{url: string, key: string, fetchImpl?: typeof fetch}} options
 * @returns {{callTool: (name: string, args: object, options?: {signal?: AbortSignal}) => Promise<object>}}
 */
export function createMcpClient({
  url,
  key,
  fetchImpl = (...args) => globalThis.fetch(...args),
}) {
  let session = null;
  let nextId = 0;

  async function post(message, { signal, using }) {
    let response;
    try {
      response = await fetchImpl(url, {
        method: 'POST',
        headers: {
          Accept: 'application/json, text/event-stream',
          'Content-Type': 'application/json',
          Authorization: `Bearer ${key}`,
          ...(using ? { 'MCP-Protocol-Version': using.version } : {}),
          ...(using?.id ? { 'Mcp-Session-Id': using.id } : {}),
        },
        body: JSON.stringify({ jsonrpc: '2.0', ...message }),
        redirect: 'error',
        signal,
      });
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      // Not the cause: an invalid header error quotes the key.
      throw new LegendGeoError(
        'unavailable',
        'Legend Geo could not be reached',
      );
    }
    if (response.ok) return response;
    await response.body?.cancel().catch(() => {});
    if (response.status === 401 || response.status === 403)
      throw new LegendGeoError(
        'key_rejected',
        'Legend Geo refused the API key',
      );
    if (response.status === 429)
      throw new LegendGeoError(
        'limited',
        'Legend Geo is limiting requests; try again later',
        { retryAfterSeconds: retryAfter(response) },
      );
    if (response.status === 404 && using?.id)
      throw new LegendGeoError('session_ended', 'The session has ended');
    throw new LegendGeoError(
      'unavailable',
      `Legend Geo answered with HTTP ${response.status}`,
    );
  }

  async function request(method, params, options) {
    const id = (nextId += 1);
    const response = await post({ id, method, params }, options);
    let message;
    try {
      message = await readAnswer(response, id);
    } catch (error) {
      if (options.signal?.aborted) throw options.signal.reason;
      if (error instanceof LegendGeoError) throw error;
      throw new LegendGeoError(
        'unavailable',
        'The connection to Legend Geo was lost',
      );
    }
    if (message.error)
      throw new LegendGeoError(
        'refused',
        oneLine(message.error.message) || 'Legend Geo refused the request',
      );
    return { result: message.result, response };
  }

  async function open(signal) {
    const { result, response } = await request(
      'initialize',
      {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'gods-eye-view', version: '1' },
      },
      { signal },
    );
    const opened = {
      id: response.headers.get('mcp-session-id'),
      version: String(result?.protocolVersion || PROTOCOL_VERSION),
    };
    const ready = await post(
      { method: 'notifications/initialized' },
      { signal, using: opened },
    );
    await ready.body?.cancel().catch(() => {});
    return opened;
  }

  async function callOnce(name, args, signal) {
    // Kept only once open, so a failed or cancelled start is not reused.
    session ??= await open(signal);
    return request(
      'tools/call',
      { name, arguments: args },
      { signal, using: session },
    );
  }

  return {
    async callTool(name, args, { signal } = {}) {
      let answer;
      try {
        answer = await callOnce(name, args, signal);
      } catch (error) {
        if (error?.code !== 'session_ended') throw error;
        session = null;
        answer = await callOnce(name, args, signal);
      }
      const { result } = answer;
      const text = resultText(result);
      if (result?.isError)
        throw new LegendGeoError(
          'refused',
          oneLine(text) || 'Legend Geo refused the request',
        );
      if (result?.structuredContent) return result.structuredContent;
      try {
        return JSON.parse(text);
      } catch {
        throw malformed();
      }
    },
  };
}
