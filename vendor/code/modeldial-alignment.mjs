// Display-only alignment between a provider's model ID and a reference identity.
// A suggestion is an exact match after normalizing separators, vendor prefixes and
// release dates, or a documented alias on the official host. The person confirms it. It never changes
// scoring, rankings, reports' protocol fields or the reference bank.
import { presetForEndpoint } from './provider-catalog.mjs';
const RELEASE_DATE = /[-_.]?20\d{2}[-_.]?\d{2}[-_.]?\d{2}$/;
const TAG_PREFIX = /^(?:\[[^\]]*\]|【[^】]*】)\s*/u;

export function normalizeModelId(id) {
  if (typeof id !== 'string') return '';
  let value = id.trim().toLowerCase().replace(TAG_PREFIX, '');
  value = value.slice(value.lastIndexOf('/') + 1).replace(/_/g, '-').replace(RELEASE_DATE, '');
  while (/\d-\d/.test(value)) value = value.replace(/(\d)-(\d)/g, '$1.$2');
  return value;
}

export function suggestReference(modelId, choices, endpoint = '') {
  const key = normalizeModelId(modelId);
  if (!key) return null;
  const alias = presetForEndpoint(endpoint)?.referenceAliases?.[key];
  if (alias) return choices.includes(alias) ? alias : null;
  return choices.find(id => id !== 'unknown' && normalizeModelId(id) === key) ?? null;
}

// Compares the confirmed reference with the primary top-three ranking only.
export function compareReference(result, reference, canonical) {
  if (!reference || reference === 'unknown') return { state: 'unset', rank: 0 };
  const ranked = result?.primary ?? [];
  if (!ranked.length) return { state: 'undetermined', rank: 0 };
  const rank = ranked.indexOf(canonical(reference)) + 1;
  return { state: rank === 1 ? 'match' : rank > 1 ? 'near' : 'mismatch', rank };
}
