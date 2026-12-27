// Async browser-safe WASM runtime for upstream shortlist reranking.
// Never uses synchronous WebAssembly.Module on the main thread (browsers cap sync compile at 4 KB).
import wasm from './rerank-wasm.mjs';
import { packGroup } from './rerank.mjs';

export const RERANK_VERSION = 2;

let instance = null;
let ready = false;
let pending = null;

function decodeWasmBytes(base64) {
  if (typeof atob === 'function') {
    return Uint8Array.from(atob(base64), ch => ch.charCodeAt(0));
  }
  return Uint8Array.from(Buffer.from(base64, 'base64'));
}

function validKernel(exports) {
  return Boolean(
    exports &&
    exports.memory instanceof WebAssembly.Memory &&
    typeof exports.allocate === 'function' &&
    typeof exports.adjust === 'function' &&
    typeof exports.adjust_v2 === 'function'
  );
}

/**
 * Asynchronously compiles and instantiates the shortlist rerank WASM kernel once.
 * Returns true when ready; falls back gracefully to false when WebAssembly is unavailable
 * or blocked (for example, by a restrictive environment), so base ranking still succeeds.
 */
export async function prepareRerank({ instantiate } = {}) {
  if (instantiate) {
    try {
      const result = await instantiate(decodeWasmBytes(wasm));
      const exports = result?.instance?.exports ?? result?.exports ?? result;
      if (!validKernel(exports)) return false;
      instance = exports;
      ready = true;
      return true;
    } catch {
      return false;
    }
  }
  if (ready && instance) return true;
  if (pending) return pending;
  pending = (async () => {
    try {
      if (typeof WebAssembly !== 'object' || typeof WebAssembly.instantiate !== 'function') {
        ready = false;
        return false;
      }
      const bytes = decodeWasmBytes(wasm);
      const { instance: compiled } = await WebAssembly.instantiate(bytes);
      if (!validKernel(compiled?.exports)) {
        ready = false;
        return false;
      }
      instance = compiled.exports;
      ready = true;
      return true;
    } catch {
      ready = false;
      return false;
    } finally {
      pending = null;
    }
  })();
  return pending;
}

export function isRerankReady() {
  return Boolean(ready && instance);
}

// Test-only helper to verify graceful fallback when WebAssembly is unavailable.
export function resetRerankRuntimeForTest() {
  instance = null;
  ready = false;
  pending = null;
}

/**
 * Matches upstream shared/rerank.ts numerically when the async WASM kernel is ready.
 * Falls back to the base ranking scores when the kernel has not been compiled or WASM is unavailable.
 */
export function rerank(scores, answers, references, version = 1) {
  if (answers.length !== 3 || answers.some(x => x.length < 80)) return scores;
  if (!ready || !instance) return scores;
  const top = scores.map((_, i) => i).sort((a, b) => scores[b] - scores[a]).slice(0, 4);
  const query = packGroup(answers);
  const size = 1 + top.reduce((n, i) => n + references[i].length, 0) + query.length;
  const api = instance;
  const offset = api.allocate(size);
  const input = new Uint32Array(api.memory.buffer, offset, size);
  input[0] = top.length;
  let pos = 1;
  for (const i of top) {
    input.set(references[i], pos);
    pos += references[i].length;
  }
  input.set(query, pos);
  const output = version === 2 ? api.adjust_v2() : api.adjust();
  if (!output) throw new Error('Invalid reference groups for shortlist ranking.');
  const delta = new Float64Array(api.memory.buffer, output, top.length);
  const ranking = scores.slice();
  top.forEach((i, j) => { ranking[i] += delta[j]; });
  if (!ranking.every(Number.isFinite)) throw new Error('Invalid shortlist ranking.');
  return ranking;
}
