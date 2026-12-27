import { compareReference } from './modeldial-alignment.mjs';

const GEMINI4_PAIR = Object.freeze(['gemini-4-carbon', 'gemini-4-argon']);

// Fresh live controls still confuse these identities across prompts and settings.
// Keep numeric rankings and stored statistics intact; surface their known limit.
export function unresolvedCandidates(result) {
  const ranked = result?.primary;
  return Array.isArray(ranked) && GEMINI4_PAIR.includes(ranked[0]) &&
    GEMINI4_PAIR.every(id => ranked.slice(0, 3).includes(id)) ? GEMINI4_PAIR : [];
}

export function compareForDisplay(result, reference, canonical) {
  const comparison = compareReference(result, reference, canonical);
  const unresolved = unresolvedCandidates(result);
  return unresolved.length && (!reference || reference === 'unknown' || unresolved.includes(canonical(reference)))
    ? { ...comparison, state: 'ambiguous' } : comparison;
}
