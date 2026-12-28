import { createRealtimeSession } from './realtimeSession.js';
import { createGeminiSession } from './geminiSession.js';
import { VOICE_PROVIDERS } from './providerCapabilities.js';
import { browserStorage } from '../browserStorage.js';
import { t } from '../i18n/index.js';

const MIC_KEY = 'gev.voice.claudeMic';

/** Claude has no live voice, so the mic keeps the provider used before it. */
export function claudeMicProvider(storage) {
  try {
    return (storage ?? browserStorage())?.getItem(MIC_KEY) === 'gemini'
      ? 'gemini'
      : 'openai';
  } catch {
    return 'openai';
  }
}

/** Remember which provider's voice to keep when Claude is chosen. */
export function saveClaudeMicProvider(provider, storage) {
  try {
    (storage ?? browserStorage())?.setItem(MIC_KEY, provider);
  } catch {
    /* Storage is optional. */
  }
}

/** Claude answers typed chat; the mic runs OpenAI or Gemini voice as before. */
export function createClaudeSession({
  micProvider = claudeMicProvider(),
  ...options
}) {
  const createVoice =
    micProvider === 'gemini' ? createGeminiSession : createRealtimeSession;
  const session = createVoice({ ...options, textProvider: 'claude' });
  return {
    ...session,
    capabilities: {
      ...session.capabilities,
      advisoryLimit: [
        t('Claude answers typed chat. Voice uses {provider}.', {
          provider: VOICE_PROVIDERS[micProvider].label,
        }),
        session.capabilities.advisoryLimit,
      ]
        .filter(Boolean)
        .join(' '),
    },
  };
}
