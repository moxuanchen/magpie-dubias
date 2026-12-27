import { createChallengeGenerator } from './challenge-modeldial-browser.mjs';
import { EXTRA_LANGUAGES } from './challenge-languages.mjs';

export const FIVE_LANGUAGE_SCHEMA = 'modeldial-lm-challenge-set-v1';
export const CHALLENGE_SCHEMA = 'modeldial-lm-challenge-set-v2';
export const FIVE_LANGUAGE_IDENTITY = Object.freeze({
  protocol: 'lm-detector-random-multilingual-v1', rulesVersion: 'multilingual-20261101',
  rulesHash: '297fd2bd8a8342d6dfd11b8641555583da32f70b64002972be24959011d2093b',
});
export const RANDOM_IDENTITY = Object.freeze({
  protocol: FIVE_LANGUAGE_IDENTITY.protocol, rulesVersion: 'multilingual-eight-20261101',
  rulesHash: '2217ce244e589b89f602037025c478f5135989cbb5bea570489f1235782fb43a',
});
export const RANDOM_IDENTITIES = Object.freeze([FIVE_LANGUAGE_IDENTITY, RANDOM_IDENTITY]);
const hex = bytes => [...new Uint8Array(bytes)].map(n => n.toString(16).padStart(2, '0')).join('');
const exact = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).sort().join('|') === keys.sort().join('|');
export function validateChallenge(value) {
  if (!exact(value, ['schema', 'seed']) || ![FIVE_LANGUAGE_SCHEMA, CHALLENGE_SCHEMA].includes(value.schema) || typeof value.seed !== 'string' || !/^[a-f0-9]{64}$/.test(value.seed)) throw new Error('challenge-invalid');
  return Object.freeze({ schema: value.schema, seed: value.seed });
}
export function newChallenge() {
  return validateChallenge({ schema: CHALLENGE_SCHEMA, seed: hex(crypto.getRandomValues(new Uint8Array(32))) });
}

// The upstream generator expects synchronous crypto methods. A bounded, deterministic
// Web Crypto stream gives each run its own entropy without changing global crypto.
// The seed is public probe metadata; it never derives from a key or model answer.
export async function challengeEntropy(challenge) {
  const { seed } = validateChallenge(challenge);
  const key = await crypto.subtle.importKey('raw', Uint8Array.from(seed.match(/../g), byte => parseInt(byte, 16)), 'AES-CTR', false, ['encrypt']);
  const bytes = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-CTR', counter: new Uint8Array(16), length: 64 }, key, new Uint8Array(4096)));
  let offset = 0;
  const take = length => {
    if (offset + length > bytes.length) throw new Error('challenge-entropy');
    const result = bytes.slice(offset, offset + length); offset += length; return result;
  };
  return {
    getRandomValues(target) {
      if (!(target instanceof Uint32Array)) throw new Error('challenge-entropy');
      const source = take(target.byteLength), view = new DataView(source.buffer);
      for (let i = 0; i < target.length; i++) target[i] = view.getUint32(i * 4, true);
      return target;
    },
    randomUUID() {
      const source = take(16); source[6] = source[6] & 15 | 64; source[8] = source[8] & 63 | 128;
      const value = hex(source);
      return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`;
    },
  };
}
export async function generateChallengeSet(value = newChallenge()) {
  const challenge = validateChallenge(value);
  const legacy = challenge.schema === FIVE_LANGUAGE_SCHEMA;
  const identity = legacy ? FIVE_LANGUAGE_IDENTITY : RANDOM_IDENTITY;
  const questions = createChallengeGenerator(await challengeEntropy(challenge), legacy ? {} : EXTRA_LANGUAGES).generateChallenges();
  const challengeHash = hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${identity.rulesHash}:${challenge.seed}`)));
  return Object.freeze({ challenge, challengeHash, identity, questions: Object.freeze(questions.map(Object.freeze)) });
}

// Personal connectors accept only complete members of the finite upstream template
// grammar. Matching the number task or a prefix alone would permit arbitrary prompts.
const languages = Object.values(createChallengeGenerator(null, EXTRA_LANGUAGES).languages).map(language => ({
  ...language,
  requests: language.actions.flatMap(action => Array.from({ length: 41 }, (_, i) => language.request(action, i + 292))),
  tails: new Set(language.endings.flatMap(ending => language.separators.map(separator => [language.rules, ending, separator, language.start].join(language.space)))),
}));
export function isChallengePrompt(prompt) {
  if (typeof prompt !== 'string' || prompt.length > 4096) return false;
  for (const language of languages) {
    for (const opening of language.openings) {
      const prefix = opening + language.space;
      if (!prompt.startsWith(prefix)) continue;
      const rest = prompt.slice(prefix.length);
      for (const request of language.requests) {
        const start = request + language.space;
        if (rest.startsWith(start) && language.tails.has(rest.slice(start.length))) return true;
      }
    }
  }
  return false;
}
