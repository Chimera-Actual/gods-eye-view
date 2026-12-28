import test from 'node:test';
import assert from 'node:assert/strict';
import { createTextChat } from './textChat.js';
import {
  claudeMicProvider,
  createClaudeSession,
  saveClaudeMicProvider,
} from './claudeSession.js';
import { createGeminiTextChat } from './geminiTextChat.js';

const settle = async () => {
  for (let i = 0; i < 12; i++)
    await new Promise((resolve) => setImmediate(resolve));
};
const thinking = (signature) => ({ type: 'thinking', thinking: '', signature });
const reply = (content, finishReason) =>
  Response.json({ content: { role: 'assistant', content }, finishReason });
const kinds = (message) => message.content.map((block) => block.type);

function chat(script, options = {}) {
  const requests = [];
  const events = [];
  const session = createTextChat({
    provider: 'claude',
    emit: (event) => events.push(event),
    runAction: async () => ({ ok: true, say: 'Moved', big: 'x'.repeat(5000) }),
    fetchImpl: async (url, init) => {
      requests.push({ url, body: JSON.parse(init.body) });
      return script[requests.length - 1]();
    },
    ...options,
  });
  session.start();
  return { session, requests, events };
}

test('Claude reasoning is replayed within a turn and dropped after it', async () => {
  const call = (id) => ({
    type: 'tool_use',
    id,
    name: 'fly_to',
    input: { lat: 1 },
  });
  const { session, requests, events } = chat([
    () => reply([thinking('one'), call('a')], 'tool_use'),
    () => reply([thinking('two'), { type: 'text', text: 'There' }], 'end_turn'),
    () => reply([{ type: 'text', text: 'Again' }], 'end_turn'),
    () => reply([{ type: 'text', text: 'Third' }], 'end_turn'),
  ]);
  session.sendText('Go');
  await settle();
  assert.equal(requests[0].url, '/api/claude/chat');
  const second = requests[1].body.messages;
  assert.deepEqual(second[0], requests[0].body.messages[0]);
  assert.deepEqual(second[1].content, [thinking('one'), call('a')]);
  assert.equal(second[2].content[0].tool_use_id, 'a');
  assert.equal(JSON.parse(second[2].content[0].content).say, 'Moved');

  session.sendText('Next');
  await settle();
  const third = requests[2].body.messages;
  assert.deepEqual(third.map(kinds), [
    ['text'],
    ['tool_use'],
    ['tool_result'],
    ['text'],
    ['text'],
  ]);

  // Older results shrink once their turn is no longer the latest.
  session.sendText('And again');
  await settle();
  const older = requests[3].body.messages[2].content[0];
  assert.equal(older.tool_use_id, 'a');
  assert.ok(older.content.length < 1600);
  assert.equal(JSON.parse(older.content).ok, true);
  assert.equal(events.filter((event) => event.type === 'completion').length, 3);
});

test('history shortened inside a turn is sent without reasoning', async () => {
  let id = 0;
  const step = () =>
    reply(
      [
        thinking(`s${id}`),
        ...Array.from({ length: 2 }, () => ({
          type: 'tool_use',
          id: `c${id++}`,
          name: 'fly_to',
          input: { padding: 'p'.repeat(60_000) },
        })),
      ],
      'tool_use',
    );
  const { session, requests } = chat([
    step,
    step,
    step,
    step,
    () => reply([{ type: 'text', text: 'Done' }], 'end_turn'),
  ]);
  session.sendText('Many steps');
  await settle();
  assert.equal(requests.length, 5);
  assert.ok(kinds(requests[3].body.messages[1]).includes('thinking'));
  assert.ok(
    !requests[4].body.messages.flatMap(kinds).includes('thinking'),
    'edited history must not carry reasoning blocks',
  );
});

test('a declined request says so and leaves the chat usable', async () => {
  const { session, requests, events } = chat([
    () =>
      Response.json(
        { error: 'Could not connect.', code: 'REQUEST_DECLINED' },
        { status: 502 },
      ),
    () => reply([{ type: 'text', text: 'Fine' }], 'end_turn'),
  ]);
  session.sendText('No');
  await settle();
  assert.match(
    events.find((event) => event.state === 'error').detail,
    /declined to answer/,
  );
  assert.equal(session.sendText('Yes'), true);
  await settle();
  assert.equal(requests[1].body.messages.length, 1);
});

test('a Claude session chats with Claude and keeps OpenAI voice', async () => {
  const started = [];
  const urls = [];
  const session = createClaudeSession({
    micProvider: 'openai',
    emit() {},
    runAction: async () => ({ ok: true }),
    createController: () => ({
      start: (settings) => started.push(settings),
      stop() {},
      isActive: () => false,
    }),
    fetchImpl: async (url) => {
      urls.push(url);
      return reply([{ type: 'text', text: 'Hi' }], 'end_turn');
    },
  });
  assert.match(session.capabilities.advisoryLimit, /OpenAI/);
  assert.equal(session.capabilities.pushToTalk, true);
  session.start({ textOnly: true });
  assert.equal(session.sendText('Hello'), true);
  await settle();
  assert.deepEqual(urls, ['/api/claude/chat']);
  session.start({ pushToTalk: true });
  assert.deepEqual(started, [{ pushToTalk: true }]);
});

test('Claude keeps the voice provider used before it', async () => {
  const saved = new Map();
  const storage = {
    getItem: (key) => saved.get(key) ?? null,
    setItem: (key, value) => saved.set(key, value),
  };
  assert.equal(claudeMicProvider(storage), 'openai');
  saveClaudeMicProvider('gemini', storage);
  assert.equal(claudeMicProvider(storage), 'gemini');
  // Gemini's session builds its chat here; Claude still answers it.
  const urls = [];
  const session = createGeminiTextChat({
    textProvider: 'claude',
    emit() {},
    fetchImpl: async (url) => {
      urls.push(url);
      return reply([{ type: 'text', text: 'Hi' }], 'end_turn');
    },
  });
  session.start();
  session.sendText('Hello');
  await settle();
  assert.deepEqual(urls, ['/api/claude/chat']);
});
