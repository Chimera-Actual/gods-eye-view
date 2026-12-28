import { createTextChatHandler } from '../common/textChat.js';
import { invalidCalls } from '../common/textTools.js';
import { textInstructions } from '../common/textInstructions.js';
import { chatSchema } from '../openai/chat.js';
import { GEV_REALTIME_TOOLS, offeredTools } from '../openai/tools.js';
import { resolveOverpassUpstreams } from '../overpass/constants.js';

export const CLAUDE_DEFAULT_PER_MIN = 30;

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
// Covers Claude's reasoning as well as its reply.
const MAX_TOKENS = 8192;

const object = (value) =>
  value && typeof value === 'object' && !Array.isArray(value);
const keys = (value, allowed) =>
  Object.keys(value).every((key) => allowed.includes(key));
const string = (value, max = Infinity) =>
  typeof value === 'string' && value.length <= max;
const textBlock = (block) =>
  keys(block, ['type', 'text']) && string(block.text) && block.text.length > 0;

function assistantBlock(block) {
  if (!object(block)) return false;
  switch (block.type) {
    case 'text':
      return textBlock(block);
    case 'thinking':
      return (
        keys(block, ['type', 'thinking', 'signature']) &&
        string(block.thinking) &&
        string(block.signature)
      );
    case 'redacted_thinking':
      return keys(block, ['type', 'data']) && string(block.data);
    // Where another model took over a declined request; its place matters.
    case 'fallback':
      return (
        keys(block, ['type', 'from', 'to']) &&
        [block.from, block.to].every(
          (side) =>
            object(side) && keys(side, ['model']) && string(side.model, 128),
        )
      );
    case 'tool_use':
      return (
        keys(block, ['type', 'id', 'name', 'input']) &&
        string(block.id, 1024) &&
        block.id.length > 0 &&
        string(block.name, 128) &&
        object(block.input)
      );
    default:
      return false;
  }
}

function assistantShape(message) {
  if (
    !object(message) ||
    !keys(message, ['role', 'content']) ||
    message.role !== 'assistant' ||
    !Array.isArray(message.content) ||
    !message.content.length ||
    message.content.length > 64 ||
    !message.content.every(assistantBlock)
  )
    return false;
  const ids = toolUses(message).map((block) => block.id);
  return ids.length <= 32 && new Set(ids).size === ids.length;
}

const toolUses = (message) =>
  message.content.filter((block) => block.type === 'tool_use');

// Only text and paired tool exchanges may cross this route, never media,
// system messages or configuration.
function validMessages(messages) {
  if (!Array.isArray(messages) || !messages.length || messages.length > 96)
    return false;
  let pending = [];
  for (const message of messages) {
    if (!object(message)) return false;
    if (message.role === 'assistant') {
      if (pending.length || !assistantShape(message)) return false;
      pending = toolUses(message).map((block) => block.id);
      continue;
    }
    if (
      message.role !== 'user' ||
      !keys(message, ['role', 'content']) ||
      !Array.isArray(message.content) ||
      !message.content.length ||
      message.content.length > 32 ||
      !message.content.every(object)
    )
      return false;
    if (!pending.length) {
      if (
        !message.content.every(
          (block) => block.type === 'text' && textBlock(block),
        )
      )
        return false;
      continue;
    }
    if (
      message.content.length !== pending.length ||
      !message.content.every(
        (block, index) =>
          keys(block, ['type', 'tool_use_id', 'content']) &&
          block.type === 'tool_result' &&
          block.tool_use_id === pending[index] &&
          string(block.content),
      )
    )
      return false;
    pending = [];
  }
  return !pending.length && messages[0].role === 'user';
}

/** Typed chat through the Claude Messages API. Claude has no live voice. */
export function createClaudeChatHandler({
  annotationGuidance,
  tools = GEV_REALTIME_TOOLS,
  // osm_query is offered, and the prompt names it, only with Overpass, as
  // for voice.
  overpassConfigured = () => resolveOverpassUpstreams().length > 0,
  resolveApiKey = () => process.env.ANTHROPIC_API_KEY,
  resolveChatModel = () => process.env.CLAUDE_CHAT_MODEL || 'claude-sonnet-5-6',
  resolveEffort = () => process.env.CLAUDE_CHAT_EFFORT || 'low',
  ...options
} = {}) {
  return createTextChatHandler({
    ...options,
    provider: 'claude',
    resolveApiKey,
    providerPerMin: CLAUDE_DEFAULT_PER_MIN,
    prepare(input) {
      const model = String(resolveChatModel()).trim();
      const effort = String(resolveEffort()).trim().toLowerCase();
      if (
        !/^claude-[a-z0-9][a-z0-9.-]{0,111}$/.test(model) ||
        !EFFORTS.includes(effort)
      )
        return { errorStatus: 503 };
      if (
        !object(input) ||
        !keys(input, ['messages', 'final']) ||
        (input.final !== undefined && input.final !== true) ||
        !validMessages(input.messages)
      )
        return null;
      const overpass = overpassConfigured();
      // A request Claude's safety classifiers decline is retried by Anthropic
      // on the model it recommends. Haiku has no such fallback.
      const fallback = !model.includes('haiku');
      return {
        endpoint: 'https://api.anthropic.com/v1/messages',
        headers: (key) => ({
          'x-api-key': key,
          'anthropic-version': '2026-10-21',
          ...(fallback
            ? { 'anthropic-beta': 'server-side-fallback-2026-07-01' }
            : {}),
        }),
        body: {
          model,
          max_tokens: MAX_TOKENS,
          thinking: { type: 'adaptive' },
          output_config: { effort },
          ...(fallback ? { fallbacks: 'default' } : {}),
          // The tools and prompt are most of every request and never change
          // within a conversation, so they are cached on their own; the
          // top-level marker caches the conversation as it grows.
          cache_control: { type: 'ephemeral' },
          system: [
            {
              type: 'text',
              text: textInstructions(annotationGuidance, { overpass }),
              cache_control: { type: 'ephemeral' },
            },
          ],
          messages: input.messages,
          tools: offeredTools(tools, { overpass }).map(
            ({ name, description, parameters }) => ({
              name,
              description,
              input_schema: chatSchema(parameters),
            }),
          ),
          // A turn's last request, past its tool limit, answers with no tools.
          ...(input.final ? { tool_choice: { type: 'none' } } : {}),
        },
      };
    },
    parse(data) {
      if (data?.type !== 'message' || !Array.isArray(data.content)) return null;
      if (data.stop_reason === 'refusal')
        return { refusal: 'REQUEST_DECLINED' };
      const content = {
        role: data.role,
        content: data.content
          // A call in a reply that was cut short can have incomplete arguments.
          .filter(
            (block) =>
              block?.type !== 'tool_use' || data.stop_reason === 'tool_use',
          )
          .filter((block) => block?.type !== 'text' || block.text)
          .map(replayable),
      };
      if (
        !assistantShape(content) ||
        !content.content.some((block) =>
          ['text', 'tool_use'].includes(block.type),
        )
      )
        return null;
      return {
        content,
        finishReason: data.stop_reason,
        invalidCalls: invalidCalls(
          toolUses(content).map(({ name, input }) => ({ name, args: input })),
          offeredTools(tools, { overpass: overpassConfigured() }),
        ),
      };
    },
  });
}

// Response-only fields (`citations`, `caller`) are left out of what the browser
// sends back. Reasoning blocks are signed, so they pass through unchanged.
function replayable(block) {
  if (block?.type === 'text') return { type: 'text', text: block.text };
  if (block?.type === 'tool_use')
    return {
      type: 'tool_use',
      id: block.id,
      name: block.name,
      input: block.input,
    };
  return block;
}
