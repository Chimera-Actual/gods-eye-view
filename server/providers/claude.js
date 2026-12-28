import { createClaudeChatHandler } from './claude/chat.js';

/** Typed chat with Claude; the API key stays on Node. */
function claudeChatProxy({ annotationGuidance, chat = {} } = {}) {
  function install(middlewares) {
    middlewares.use(
      '/api/claude/chat',
      createClaudeChatHandler({ ...chat, annotationGuidance }),
    );
  }
  return {
    name: 'claude-chat-proxy',
    configureServer(server) {
      install(server.middlewares);
    },
    configurePreviewServer(server) {
      install(server.middlewares);
    },
  };
}

export { claudeChatProxy };
