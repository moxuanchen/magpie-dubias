import { parseNumbers } from '../../vendor/code/fingerprint-core.mjs';
import { isRerankReady } from '../../vendor/code/rerank-runtime.mjs';

import {
  DubiasEngine,
  extractInputTokensFromUsage,
  normalizeModelId as dubiasNormalizeModelId,
} from './dubias.js';
import { synthesizeEnsemble, isLunaModelId, VERDICTS } from './ensemble.js';
import {
  checkBankUpdates,
  syncBankFiles,
  resetCachedBankFiles,
  sha256Hex,
  inferFamilyFromModelId,
} from './updater.js';

export const ENGINE_MODES = Object.freeze(['dubias']);
export const PROTOCOLS = Object.freeze(['multilingual3']);
export { VERDICTS, extractInputTokensFromUsage };

const state = {
  ready: false,
  dataDir: null,
  proxyUrl: null,
  lastLoadedAt: null,
  dubias: new DubiasEngine(),
  catalog: [],
  catalogByNorm: new Map(),
};

function ensureInitialized() {
  if (!state.ready) {
    throw new Error('Engines not initialized. Call await initEngines({ dataDir }) first.');
  }
}

export function normalizeModelId(modelId) {
  return dubiasNormalizeModelId(modelId);
}

export function parseIntegers(text) {
  return parseNumbers(String(text || ''));
}

function buildDynamicCatalog() {
  const byNorm = new Map();
  const mergedGroups = state.dubias.getMergedGroups();

  for (const rawEntry of state.dubias.getModels()) {
    const norm = normalizeModelId(rawEntry.id);
    if (!norm) continue;
    let item = byNorm.get(norm);
    if (!item) {
      const inferred = inferFamilyFromModelId(rawEntry.id);
      item = {
        id: norm,
        displayName: rawEntry.displayName || rawEntry.id,
        family: rawEntry.family || inferred.family,
        familyName: rawEntry.familyName || inferred.family_name,
        engines: ['DB'],
        engineIds: { dubias: rawEntry.id },
        mergedGroup: state.dubias.getMergedGroup(rawEntry.id) || null,
        aliases: [],
        tokenizerExpected: null,
      };
      byNorm.set(norm, item);
    }
    if (rawEntry.id !== item.id && !item.aliases.includes(rawEntry.id)) {
      item.aliases.push(rawEntry.id);
    }
  }

  for (const g of mergedGroups) {
    const groupCanonNorm = normalizeModelId(g.id);
    const parent = byNorm.get(groupCanonNorm);
    for (const member of g.members || []) {
      const memberNorm = normalizeModelId(member);
      let entry = byNorm.get(memberNorm);
      if (!entry && parent) {
        const inferred = inferFamilyFromModelId(member);
        entry = {
          id: memberNorm,
          displayName: member,
          family: parent.family || inferred.family,
          familyName: parent.familyName || inferred.family_name,
          engines: ['DB'],
          engineIds: { ...parent.engineIds },
          mergedGroup: g,
          aliases: [g.id],
          tokenizerExpected: null,
        };
        byNorm.set(memberNorm, entry);
      } else if (entry && parent) {
        entry.engineIds.dubias ??= parent.engineIds.dubias;
        entry.mergedGroup = g;
      }
    }
  }

  for (const item of byNorm.values()) {
    item.tokenizerExpected = state.dubias.expectedTokenizerForModel(item.id);
  }

  state.catalog = [...byNorm.values()].sort((a, b) => {
    if (a.family !== b.family) return a.family.localeCompare(b.family);
    return a.id.localeCompare(b.id);
  });
  state.catalogByNorm = byNorm;
}

export async function initEngines(options = {}) {
  const dataDir = options.dataDir !== undefined ? options.dataDir : state.dataDir;
  if (options.proxyUrl !== undefined) state.proxyUrl = options.proxyUrl;
  state.dataDir = dataDir || null;

  const nextDubias = new DubiasEngine();
  await nextDubias.init({ dataDir: state.dataDir });

  state.dubias = nextDubias;
  state.lastLoadedAt = new Date().toISOString();
  state.ready = true;
  buildDynamicCatalog();

  return getEngineStatus();
}

export async function reloadEngines(options = {}) {
  return initEngines({
    dataDir: options.dataDir !== undefined ? options.dataDir : state.dataDir,
    proxyUrl: options.proxyUrl !== undefined ? options.proxyUrl : state.proxyUrl,
  });
}

export function getEngineStatus() {
  const db = state.ready ? state.dubias.getMeta() : null;
  const combinedVersion = state.ready
    ? sha256Hex(Buffer.from(db?.sha256 || '', 'utf8')).slice(0, 12)
    : 'uninitialized';
  const families = [...new Set(state.catalog.map((c) => c.family))];

  return {
    ready: state.ready,
    rerankReady: isRerankReady(),
    combinedVersion,
    dataDir: state.dataDir,
    lastLoadedAt: state.lastLoadedAt,
    engines: {
      dubias: db,
    },
    catalogSummary: {
      totalUniqueModels: state.catalog.length,
      families,
    },
  };
}

export function getSupportedModels() {
  ensureInitialized();
  return state.catalog.map((item) => ({
    ...item,
    engines: [...item.engines],
    engineIds: { ...item.engineIds },
    aliases: [...item.aliases],
  }));
}

export function resolveExpectedModel(modelId) {
  ensureInitialized();
  const raw = typeof modelId === 'string' ? modelId.trim() : '';
  const normalized = normalizeModelId(raw);
  if (!raw) {
    return {
      raw: '',
      normalized: '',
      expected: null,
      supported: false,
      engines: [],
      engineIds: { dubias: null },
      mergedGroup: null,
      family: null,
      isLunaFamily: false,
    };
  }

  const dbId = state.dubias.resolveModelId(raw);
  const catEntry =
    state.catalogByNorm.get(normalized) ||
    (dbId ? state.catalogByNorm.get(normalizeModelId(dbId)) : null) ||
    null;

  const finalDbId = dbId || catEntry?.engineIds?.dubias || null;
  const supported = Boolean(finalDbId);
  const expected = supported
    ? (state.catalogByNorm.has(normalized) ? normalized : (catEntry?.id || normalizeModelId(finalDbId)))
    : null;
  const mergedGroup = state.dubias.getMergedGroup(raw) || (expected ? state.dubias.getMergedGroup(expected) : null);
  const family = catEntry?.family || inferFamilyFromModelId(expected || normalized).family;

  return {
    raw,
    normalized,
    expected,
    supported,
    engines: supported ? ['DB'] : [],
    engineIds: {
      dubias: finalDbId,
    },
    mergedGroup,
    family,
    isLunaFamily: isLunaModelId(expected || normalized),
  };
}

export function isModelSupported(modelId) {
  ensureInitialized();
  return resolveExpectedModel(modelId).supported;
}

export async function generateChallenges(options = {}) {
  ensureInitialized();
  const challenge = state.dubias.generateChallenges({ rounds: options.rounds ?? 3 });
  return {
    ...challenge,
    engineMode: 'dubias',
    protocol: 'multilingual3',
    followUpPrompt: null,
    instructions: '开 3 个新会话依次发送探针（勿用工具），按顺序粘贴回答即可评分。',
  };
}

export function scoreReplies(input = {}) {
  ensureInitialized();
  const rawReplies = Array.isArray(input.replies) ? input.replies : [];

  const normalizedReplies = rawReplies.map((r, idx) => {
    const expectedCount = Number(r?.expectedCount ?? r?.expected_count ?? 300);
    const text = String(r?.text ?? '');
    const parsedCount = parseNumbers(text).length;
    const minimumNumbers = Math.max(80, Math.ceil(expectedCount * 0.55));
    return {
      round: Number(r?.round ?? idx + 1),
      language: r?.language || 'multi',
      expectedCount,
      expected_count: expectedCount,
      text,
      parsedCount,
      minimumNumbers,
      accepted: parsedCount >= minimumNumbers,
    };
  });

  const expectedResolution = resolveExpectedModel(input.expectedModel || '');

  let dubiasRes = null;
  try {
    dubiasRes = state.dubias.score(normalizedReplies, {
      expectedModel: input.expectedModel || '',
    });
  } catch (err) {
    dubiasRes = { available: false, engine: 'dubias', decision: 'error', error: err?.message || String(err) };
  }

  const tokenizerRes = input.tokenizerResult || null;
  const ensemble = synthesizeEnsemble({
    expectedResolution,
    dubias: dubiasRes,
    tokenizer: tokenizerRes,
    mergedGroups: state.dubias.getMergedGroups(),
  });

  return {
    engineMode: 'dubias',
    protocol: 'multilingual3',
    expected: expectedResolution.expected,
    expectedResolution,
    status: ensemble.verdict,
    reason: ensemble.reason,
    summaryZh: ensemble.summaryZh,
    needsFollowUp: false,
    followUpReasons: [],
    followUpPrompt: null,
    agreementRate: null,
    rounds: normalizedReplies.map(({ round, language, expectedCount, parsedCount, minimumNumbers, accepted }) => ({
      round,
      language,
      expectedCount,
      parsedCount,
      minimumNumbers,
      accepted,
    })),
    dubias: dubiasRes,
    tokenizer: tokenizerRes,
    ensemble,
  };
}

export function getTokenizerProbePlan(options = {}) {
  ensureInitialized();
  return state.dubias.getTokenizerProbePlan(options);
}

export function analyzeTokenizerObservations(observations, expectedModel = '') {
  ensureInitialized();
  return state.dubias.analyzeTokenizerObservations(observations, expectedModel);
}

export { checkBankUpdates };

export async function syncBanks(options = {}) {
  const dataDir = options.dataDir !== undefined ? options.dataDir : state.dataDir;
  const proxyUrl = options.proxyUrl !== undefined ? options.proxyUrl : state.proxyUrl;
  const autoReload = options.autoReload !== false;

  const syncRes = await syncBankFiles({
    ...options,
    dataDir,
    proxyUrl,
  });

  let reloaded = false;
  if (autoReload && (syncRes.updated || !state.ready)) {
    await initEngines({ dataDir, proxyUrl });
    reloaded = true;
  }

  return {
    ...syncRes,
    reloaded,
    banks: getEngineStatus(),
  };
}

export async function resetBanks(options = {}) {
  const dataDir = options.dataDir !== undefined ? options.dataDir : state.dataDir;
  const autoReload = options.autoReload !== false;
  const res = resetCachedBankFiles({ dataDir });
  if (autoReload) {
    await initEngines({ dataDir, proxyUrl: state.proxyUrl });
  }
  return {
    ...res,
    banks: getEngineStatus(),
  };
}
