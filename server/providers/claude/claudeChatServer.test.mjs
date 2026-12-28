import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { EventEmitter } from 'node:events';
import { createClaudeChatHandler } from './chat.js';
import { standaloneVoiceTools } from '../../standalone/voiceTools.js';

const user = (text) => ({ role: 'user', content: [{ type: 'text', text }] });
const messages = [user('Hello')];
const answer = (extra = {}) => ({
  type: 'message',
  role: 'assistant',
  content: [{ type: 'text', text: 'Hi', citations: null }],
  stop_reason: 'end_turn',
  usage: { input_tokens: 1, output_tokens: 1 },
  ...extra,
});

async function request(input, { upstream = answer(), status, ...rest } = {}) {
  const calls = [];
  const handler = createClaudeChatHandler({
    resolveApiKey: () => 'fixture-key',
    resolveRateLimit: () => '0',
    resolveHost: () => '',
    resolveAllowedHosts: () => '',
    tools: [
      { name: 'fly_to', description: 'Fly', parameters: { type: 'object' } },
    ],
    fetchImpl: async (url, options) => {
      calls.push({
        url,
        headers: options.headers,
        body: JSON.parse(options.body),
      });
      return Response.json(upstream, { status: status ?? 200 });
    },
    ...rest,
  });
  const req = new PassThrough();
  req.method = 'POST';
  req.headers = {
    host: 'localhost:4190',
    origin: 'http://localhost:4190',
    'content-type': 'application/json',
  };
  req.socket = { remoteAddress: '127.0.0.1' };
  const res = new EventEmitter();
  res.setHeader = () => {};
  res.end = (body) => {
    res.body = JSON.parse(body);
    res.writableEnded = true;
  };
  const done = handler(req, res);
  req.end(JSON.stringify(input));
  await done;
  return { calls, res };
}

test('Claude chat pins its endpoint, model, effort and cached prompt', async () => {
  const { calls, res } = await request({ messages });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body.content.content, [{ type: 'text', text: 'Hi' }]);
  assert.equal(res.body.finishReason, 'end_turn');
  const [{ url, headers, body }] = calls;
  assert.equal(url, 'https://api.anthropic.com/v1/messages');
  assert.equal(headers['x-api-key'], 'fixture-key');
  assert.equal(headers['anthropic-version'], '2026-10-21');
  assert.equal(body.model, 'claude-sonnet-5-6');
  assert.deepEqual(body.output_config, { effort: 'low' });
  assert.deepEqual(body.system[0].cache_control, { type: 'ephemeral' });
  assert.equal(body.fallbacks, 'default');
  assert.match(headers['anthropic-beta'], /server-side-fallback/);
  assert.equal(body.tool_choice, undefined);
  for (const removed of ['temperature', 'top_p', 'top_k'])
    assert.equal(body[removed], undefined);
});

test('the whole action catalog is sent under names Claude accepts, without Unicode patterns', async () => {
  const { calls } = await request(
    { messages },
    { tools: standaloneVoiceTools() },
  );
  const { tools } = calls[0].body;
  assert.ok(tools.length > 50);
  for (const tool of tools) {
    assert.match(tool.name, /^[a-zA-Z0-9_-]{1,128}$/);
    assert.equal(tool.input_schema.type, 'object');
  }
  assert.doesNotMatch(JSON.stringify(tools), /"pattern":"[^"]*\\\\[pP]\{/);
});

test('the model and effort are server settings; Haiku asks for no fallback', async () => {
  const haiku = await request(
    { messages },
    {
      resolveChatModel: () => 'claude-haiku-5-5',
      resolveEffort: () => 'medium',
    },
  );
  assert.equal(haiku.calls[0].body.model, 'claude-haiku-5-5');
  assert.equal(haiku.calls[0].body.output_config.effort, 'medium');
  assert.equal(haiku.calls[0].body.fallbacks, undefined);
  assert.equal(haiku.calls[0].headers['anthropic-beta'], undefined);
  for (const bad of [
    { resolveChatModel: () => 'gpt-4.1-mini' },
    { resolveEffort: () => 'most' },
  ]) {
    const { calls, res } = await request({ messages }, bad);
    assert.equal(res.statusCode, 503);
    assert.equal(calls.length, 0);
  }
});

test('Claude chat rejects media, system messages, configuration and unpaired results', async () => {
  const use = {
    role: 'assistant',
    content: [{ type: 'tool_use', id: 'a', name: 'fly_to', input: {} }],
  };
  const result = (id) => ({
    role: 'user',
    content: [{ type: 'tool_result', tool_use_id: id, content: '{}' }],
  });
  for (const input of [
    { messages, model: 'other' },
    { messages: [{ role: 'user', content: 'Hello' }] },
    { messages: [{ role: 'system', content: messages[0].content }] },
    { messages: [{ role: 'user', content: [{ type: 'image', source: {} }] }] },
    { messages: [...messages, use] },
    { messages: [...messages, use, result('b')] },
    { messages: [...messages, result('a')] },
    { messages: [use, result('a')] },
    {
      messages: [
        { ...messages[0], content: [{ ...messages[0].content[0], x: 1 }] },
      ],
    },
  ]) {
    const { calls, res } = await request(input);
    assert.equal(res.statusCode, 400, JSON.stringify(input));
    assert.equal(calls.length, 0);
  }
  const paired = await request({ messages: [...messages, use, result('a')] });
  assert.equal(paired.res.statusCode, 200);
});

test('a declined request is named, never passed off as a connection failure', async () => {
  const { res } = await request(
    { messages },
    { upstream: answer({ content: [], stop_reason: 'refusal' }) },
  );
  assert.equal(res.statusCode, 502);
  assert.equal(res.body.code, 'REQUEST_DECLINED');
  assert.equal(res.body.usage.totalTokens, 2);
});

test('a call cut off by the token limit never runs', async () => {
  const cut = { type: 'tool_use', id: 'a', name: 'fly_to', input: {} };
  const { res } = await request(
    { messages },
    {
      upstream: answer({
        content: [{ type: 'text', text: 'Going' }, cut],
        stop_reason: 'max_tokens',
      }),
    },
  );
  assert.deepEqual(res.body.content.content, [{ type: 'text', text: 'Going' }]);
  assert.equal(res.body.finishReason, 'max_tokens');
  const alone = await request(
    { messages },
    { upstream: answer({ content: [cut], stop_reason: 'max_tokens' }) },
  );
  assert.equal(alone.res.statusCode, 502);
});

test('reasoning and fallback blocks come back unchanged and are accepted again', async () => {
  const content = [
    { type: 'fallback', from: { model: 'a' }, to: { model: 'b' } },
    { type: 'thinking', thinking: '', signature: 'signed' },
    { type: 'redacted_thinking', data: 'sealed' },
    { type: 'text', text: 'Hi' },
  ];
  const { res } = await request(
    { messages },
    { upstream: answer({ content }) },
  );
  assert.deepEqual(res.body.content.content, content);
  const next = await request({
    messages: [...messages, res.body.content, user('More')],
  });
  assert.equal(next.res.statusCode, 200);
  assert.deepEqual(next.calls[0].body.messages[1].content, content);
});

test('billing and overload answers keep their meaning', async () => {
  for (const [status, upstream, expected, code] of [
    [402, { error: { type: 'billing_error' } }, 502, 'QUOTA_EXCEEDED'],
    [
      429,
      { error: { details: { error_code: 'enforced_spend_limit_reached' } } },
      502,
      'QUOTA_EXCEEDED',
    ],
    [429, { error: { type: 'rate_limit_error' } }, 429, 'RATE_LIMITED'],
    [529, { error: { type: 'overloaded_error' } }, 503, undefined],
  ]) {
    const { res } = await request({ messages }, { status, upstream });
    assert.equal(res.statusCode, expected);
    assert.equal(res.body.code, code);
  }
});
