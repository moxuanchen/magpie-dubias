// Service presets configure the connection, not the model's identity. Except
// for the existing Kimi fallback, model IDs come from the user's live catalog.
export const KIMI_CODING_PRESET = {
  id: 'kimi-coding',
  name: 'Kimi Coding（订阅）',
  endpoint: 'https://api.kimi.com/coding/v1',
  format: 'anthropic',
  description: '订阅',
  checkedAt: '2026-10-28',
  source: 'https://www.kimi.com/code/docs/en/kimi-code/models',
  models: ['k3.1-pro', 'k3.1-pro-highspeed', 'k3', 'k3-256k', 'kimi-for-coding', 'kimi-for-coding-highspeed'],
};
// A preset fills the address only; the protocol is detected automatically (each preset's `format`
// is the protocol its official address speaks, used when a person picks a protocol by hand).
export const API_PRESETS = [
  { id: 'openai', name: 'OpenAI', endpoint: 'https://api.openai.com/v1', format: 'responses', description: '官方', source: 'https://developers.openai.com/api/reference/overview', models: [] },
  { id: 'anthropic', name: 'Anthropic', endpoint: 'https://api.anthropic.com/v1', format: 'anthropic', description: '官方', source: 'https://platform.claude.com/docs/en/api/overview', models: [] },
  // DeepSeek serves Chat Completions under /v1 and Anthropic Messages under /anthropic.
  { id: 'deepseek', name: 'DeepSeek', endpoint: 'https://api.deepseek.com/v1', format: 'chat', description: '官方', source: 'https://api-docs.deepseek.com/', models: [], paths: /^\/anthropic(?:\/v1)?(?:\/(?:models|messages))?\/?$/,
    // Official routing documented on 2026-10-30; suggestions only, never an identity claim.
    // These aliases do not apply to third-party services, which choose their own versions.
    referenceAliases: { 'deepseek-flash': 'deepseek-v4.1-flash-1017', 'deepseek-v4-flash': 'deepseek-v4.1-flash-1017', 'deepseek-v4-flash-vision-exp': 'deepseek-v4.1-flash-1017' },
  },
  { id: 'xai', name: 'xAI（Grok）', endpoint: 'https://api.x.ai/v1', format: 'chat', description: '官方', source: 'https://docs.x.ai/developers/model-capabilities/legacy/chat-completions', models: [] },
  KIMI_CODING_PRESET,
];

export function presetForEndpoint(endpoint) {
  let url;
  try { url = new URL(endpoint); } catch { return null; }
  if (url.protocol !== 'https:' || url.port || url.username || url.password || url.search || url.hash) return null;
  if (['api.kimi.com', 'api.kimi.ai'].includes(url.hostname)) {
    return /^\/coding(?:\/v1)?(?:\/(?:models|messages|responses|chat\/completions))?\/?$/.test(url.pathname) ? KIMI_CODING_PRESET : null;
  }
  const preset = API_PRESETS.find(item => new URL(item.endpoint).hostname === url.hostname);
  return preset && (/^(?:\/v1)?(?:\/(?:models|messages|responses|chat\/completions))?\/?$/.test(url.pathname) || preset.paths?.test(url.pathname)) ? preset : null;
}
