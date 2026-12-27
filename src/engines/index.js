import crypto from 'node:crypto';

import { parseNumbers } from '../../vendor/code/fingerprint-core.mjs';
import { normalizeModelId as vendorNormalizeModelId } from '../../vendor/code/modeldial-alignment.mjs';
import { isRerankReady } from '../../vendor/code/rerank-runtime.mjs';

import { ModelDialEngine } from './modeldial.js';
import { DubiasEngine, extractInputTokensFromUsage } from './dubias.js';
import { ModelTraceEngine } from './modeltrace.js';
import { synthesizeEnsemble, isLunaModelId, VERDICTS } from './ensemble.js';
import {
  checkBankUpdates,
  syncBankFiles,
  resetCachedBankFiles,
  sha256Hex,
  inferFamilyFromModelId,
} from './updater.js';

export const ENGINE_MODES = Object.freeze([
  'ensemble',
  'modeldial_quick',
  'modeldial_multilingual',
  'dubias',
  'modeltrace',
]);

export const PROTOCOLS = Object.freeze(['adaptive128', 'multilingual3']);
export { VERDICTS, extractInputTokensFromUsage };

const state = {
  ready: false,
  dataDir: null,
  proxyUrl: null,
  lastLoadedAt: null,
  modeldial: new ModelDialEngine(),
  dubias: new DubiasEngine(),
  modeltrace: new ModelTraceEngine(),
  catalog: [],
  catalogByNorm: new Map(),
};

function ensureInitialized() {
  if (!state.ready) {
    throw new Error('Engines not initialized. Call await initEngines({ dataDir }) first.');
  }
}

export function normalizeModelId(modelId) {
  if (typeof modelId !== 'string') return '';
  let value = modelId.trim();
  // Strip optional `:tag` suffix (e.g., `:latest`, `:free`) before vendor normalization
  value = value.replace(/:[^/]+$/, '');
  return vendorNormalizeModelId(value);
}

export function parseIntegers(text) {
  return parseNumbers(String(text || ''));
}

function buildDynamicCatalog() {
  const byNorm = new Map();
  const mergedGroups = state.modeldial.mergedMaps?.groups || [];

  const upsert = (engineCode, rawEntry) => {
    const norm = normalizeModelId(rawEntry.id);
    if (!norm) return;
    let item = byNorm.get(norm);
    if (!item) {
      const inferred = inferFamilyFromModelId(rawEntry.id);
      item = {
        id: norm,
        displayName: rawEntry.displayName || rawEntry.id,
        family: rawEntry.family || inferred.family,
        familyName: rawEntry.familyName || inferred.family_name,
        engines: [],
        engineIds: { modeldial: null, dubias: null, modeltrace: null },
        mergedGroup: state.modeldial.getMergedGroup(rawEntry.id) || null,
        aliases: [],
        tokenizerExpected: null,
      };
      byNorm.set(norm, item);
    }
    if (!item.engines.includes(engineCode)) item.engines.push(engineCode);
    if (engineCode === 'MD') item.engineIds.modeldial = rawEntry.id;
    if (engineCode === 'DB') item.engineIds.dubias = rawEntry.id;
    if (engineCode === 'MT') item.engineIds.modeltrace = rawEntry.id;
    if (rawEntry.id !== item.id && !item.aliases.includes(rawEntry.id)) {
      item.aliases.push(rawEntry.id);
    }
    if (!item.mergedGroup) {
      item.mergedGroup = state.modeldial.getMergedGroup(rawEntry.id) || null;
    }
  };

  for (const m of state.modeldial.getModels()) upsert('MD', m);
  for (const m of state.dubias.getModels()) upsert('DB', m);
  for (const m of state.modeltrace.getModels()) upsert('MT', m);

  // Ensure every member of every dynamic merged group (e.g. gpt-6.1-sol) is represented cleanly in the catalog.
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
          engines: [...parent.engines],
          engineIds: { ...parent.engineIds },
          mergedGroup: g,
          aliases: [g.id],
          tokenizerExpected: null,
        };
        byNorm.set(memberNorm, entry);
      } else if (entry && parent) {
        for (const code of parent.engines) {
          if (!entry.engines.includes(code)) entry.engines.push(code);
        }
        entry.engineIds.modeldial ??= parent.engineIds.modeldial;
        entry.engineIds.dubias ??= parent.engineIds.dubias;
        entry.mergedGroup = g;
      }
    }
  }

  // Attach tokenizer expectation metadata dynamically from Dubias tokenizer bank
  const order = { MD: 0, DB: 1, MT: 2 };
  for (const item of byNorm.values()) {
    item.engines.sort((a, b) => order[a] - order[b]);
    item.tokenizerExpected = state.dubias.expectedTokenizerForModel(item.id);
  }

  const list = [...byNorm.values()].sort((a, b) => {
    if (a.family !== b.family) return a.family.localeCompare(b.family);
    return a.id.localeCompare(b.id);
  });

  state.catalog = list;
  state.catalogByNorm = byNorm;
}

export async function initEngines(options = {}) {
  const dataDir = options.dataDir !== undefined ? options.dataDir : state.dataDir;
  if (options.proxyUrl !== undefined) state.proxyUrl = options.proxyUrl;
  state.dataDir = dataDir || null;

  const nextModelDial = new ModelDialEngine();
  const nextDubias = new DubiasEngine();
  const nextModelTrace = new ModelTraceEngine();

  await nextModelDial.init({ dataDir: state.dataDir });
  await nextDubias.init({
    dataDir: state.dataDir,
    fallbackModelDialAssets: {
      detector: nextModelDial.detector,
      detectorSha256: nextModelDial.detectorSha256,
      primary: nextModelDial.primary,
    },
  });
  await nextModelTrace.init({ dataDir: state.dataDir });

  // Atomic in-memory swap after all three engines loaded cleanly
  state.modeldial = nextModelDial;
  state.dubias = nextDubias;
  state.modeltrace = nextModelTrace;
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
  const md = state.ready ? state.modeldial.getMeta() : null;
  const db = state.ready ? state.dubias.getMeta() : null;
  const mt = state.ready ? state.modeltrace.getMeta() : null;

  const combinedSeed = [md?.sha256 || '', db?.sha256 || '', mt?.sha256 || ''].join(':');
  const combinedVersion = state.ready ? sha256Hex(Buffer.from(combinedSeed, 'utf8')).slice(0, 12) : 'uninitialized';
  const families = [...new Set(state.catalog.map((c) => c.family))];

  return {
    ready: state.ready,
    rerankReady: isRerankReady(),
    combinedVersion,
    dataDir: state.dataDir,
    lastLoadedAt: state.lastLoadedAt,
    engines: {
      modeldial: md,
      dubias: db,
      modeltrace: mt,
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

export function resolveExpectedModel(modelId, options = {}) {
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
      engineIds: { modeldial: null, dubias: null, modeltrace: null },
      mergedGroup: null,
      family: null,
      isLunaFamily: false,
    };
  }

  const endpoint = options.endpoint || '';
  const mdId = state.modeldial.resolveModelId(raw, endpoint);
  const dbId = state.dubias.resolveModelId(raw);
  const mtId = state.modeltrace.resolveModelId(raw);

  // Also check catalog direct lookup (handles normalized aliases & merged groups cleanly)
  const catEntry =
    state.catalogByNorm.get(normalized) ||
    (mdId ? state.catalogByNorm.get(normalizeModelId(mdId)) : null) ||
    (dbId ? state.catalogByNorm.get(normalizeModelId(dbId)) : null) ||
    (mtId ? state.catalogByNorm.get(normalizeModelId(mtId)) : null) ||
    null;

  const finalMdId = mdId || catEntry?.engineIds?.modeldial || null;
  const finalDbId = dbId || catEntry?.engineIds?.dubias || null;
  const finalMtId = mtId || catEntry?.engineIds?.modeltrace || null;

  const engines = [];
  if (finalMdId) engines.push('MD');
  if (finalDbId) engines.push('DB');
  if (finalMtId) engines.push('MT');

  const supported = engines.length > 0;
  // Prefer exact normalized model id when present in catalog (keeps gpt-6.1-sol distinct from gpt-6-astra while marking mergedGroup)
  const expected = supported
    ? (state.catalogByNorm.has(normalized) ? normalized : (catEntry?.id || normalizeModelId(finalMtId || finalDbId || finalMdId)))
    : null;
  const mergedGroup = state.modeldial.getMergedGroup(raw) || (expected ? state.modeldial.getMergedGroup(expected) : null);
  const family = catEntry?.family || inferFamilyFromModelId(expected || normalized).family;

  return {
    raw,
    normalized,
    expected,
    supported,
    engines,
    engineIds: {
      modeldial: finalMdId,
      dubias: finalDbId,
      modeltrace: finalMtId,
    },
    mergedGroup,
    family,
    isLunaFamily: isLunaModelId(expected || normalized),
  };
}

export function isModelSupported(modelId, engineMode = 'ensemble') {
  ensureInitialized();
  const res = resolveExpectedModel(modelId);
  if (!res.supported) return false;
  if (engineMode === 'modeldial_quick' || engineMode === 'modeldial_multilingual') {
    return Boolean(res.engineIds.modeldial);
  }
  if (engineMode === 'dubias') {
    return Boolean(res.engineIds.dubias);
  }
  if (engineMode === 'modeltrace') {
    return Boolean(res.engineIds.modeltrace);
  }
  return true;
}

function resolveDefaultProtocol(engineMode, explicitProtocol) {
  if (explicitProtocol === 'adaptive128' || explicitProtocol === 'multilingual3') {
    return explicitProtocol;
  }
  if (engineMode === 'modeldial_quick') return 'adaptive128';
  if (engineMode === 'modeldial_multilingual' || engineMode === 'dubias' || engineMode === 'modeltrace') {
    return 'multilingual3';
  }
  return 'adaptive128';
}

export async function generateChallenges(options = {}) {
  ensureInitialized();
  const engineMode = ENGINE_MODES.includes(options.engineMode) ? options.engineMode : 'ensemble';
  const protocol = resolveDefaultProtocol(engineMode, options.protocol);

  let challenge;
  if (protocol === 'adaptive128') {
    challenge = await state.modeldial.generateChallenges({
      protocol: 'adaptive128',
      rounds: options.rounds ?? 1,
    });
  } else if (engineMode === 'modeltrace' && (!options.languages || !options.languages.length)) {
    challenge = state.modeltrace.generateChallenges({ rounds: options.rounds ?? 3 });
  } else if (engineMode === 'dubias' && (!options.languages || !options.languages.length) && !options.seed) {
    challenge = state.dubias.generateChallenges({ rounds: options.rounds ?? 3 });
  } else {
    challenge = await state.modeldial.generateChallenges({
      protocol: 'multilingual3',
      rounds: options.rounds ?? 3,
      seed: options.seed,
      languages: options.languages,
    });
  }

  const instructions = protocol === 'adaptive128'
    ? '关闭工具直接发给模型，粘贴完整回复；若提示加测，开新会话补第 2 轮。'
    : '开 3 个新会话依次发送探针（勿用工具），按顺序粘贴回答即可评分。';

  return {
    ...challenge,
    engineMode,
    instructions,
  };
}

export function scoreReplies(input = {}) {
  ensureInitialized();
  const engineMode = ENGINE_MODES.includes(input.engineMode) ? input.engineMode : 'ensemble';
  const rawReplies = Array.isArray(input.replies) ? input.replies : [];

  // Infer protocol from expectedCount if caller omitted it
  let protocol = input.protocol;
  if (protocol !== 'adaptive128' && protocol !== 'multilingual3') {
    const firstExp = Number(rawReplies[0]?.expectedCount ?? rawReplies[0]?.expected_count ?? 0);
    if (firstExp > 0 && firstExp <= 160 && rawReplies.length <= 2) {
      protocol = 'adaptive128';
    } else if (firstExp > 160 || rawReplies.length >= 3) {
      protocol = 'multilingual3';
    } else {
      protocol = resolveDefaultProtocol(engineMode, null);
    }
  }

  const normalizedReplies = rawReplies.map((r, idx) => {
    const expectedCount = Number(r?.expectedCount ?? r?.expected_count ?? (protocol === 'adaptive128' ? 128 : 300));
    const text = String(r?.text ?? '');
    const parsedCount = parseNumbers(text).length;
    const minimumNumbers = protocol === 'adaptive128' ? 80 : Math.max(80, Math.ceil(expectedCount * 0.55));
    return {
      round: Number(r?.round ?? idx + 1),
      language: r?.language || (protocol === 'adaptive128' ? 'en' : 'multi'),
      expectedCount,
      expected_count: expectedCount,
      text,
      parsedCount,
      minimumNumbers,
      accepted: parsedCount >= minimumNumbers,
    };
  });

  const expectedResolution = resolveExpectedModel(input.expectedModel || '', { endpoint: input.endpoint });

  const runModelDial = engineMode === 'ensemble' || engineMode === 'modeldial_quick' || engineMode === 'modeldial_multilingual';
  const runDubias = engineMode === 'ensemble' || engineMode === 'dubias';
  const runModelTrace = engineMode === 'ensemble' || engineMode === 'modeltrace';

  let modeldialRes = null;
  let dubiasRes = null;
  let modeltraceRes = null;

  if (runModelDial) {
    try {
      modeldialRes = state.modeldial.score(normalizedReplies, {
        protocol,
        expectedModel: input.expectedModel || '',
        endpoint: input.endpoint || '',
      });
    } catch (err) {
      modeldialRes = { available: false, engine: 'modeldial', decision: 'error', error: err?.message || String(err) };
    }
  }

  if (runDubias) {
    try {
      dubiasRes = state.dubias.score(normalizedReplies, {
        expectedModel: input.expectedModel || '',
      });
    } catch (err) {
      dubiasRes = { available: false, engine: 'dubias', decision: 'error', error: err?.message || String(err) };
    }
  }

  if (runModelTrace) {
    try {
      modeltraceRes = state.modeltrace.score(normalizedReplies, {
        expectedModel: input.expectedModel || '',
        operatingPoint: input.modeltraceOperatingPoint || 'default',
      });
    } catch (err) {
      modeltraceRes = { available: false, engine: 'modeltrace', decision: 'error', error: err?.message || String(err) };
    }
  }

  const tokenizerRes = input.tokenizerResult || null;
  const ensemble = synthesizeEnsemble({
    engineMode,
    protocol,
    expectedResolution,
    modeldial: modeldialRes,
    dubias: dubiasRes,
    modeltrace: modeltraceRes,
    tokenizer: tokenizerRes,
    mergedGroups: state.modeldial.mergedMaps?.groups || [],
  });

  const needsFollowUp = Boolean(
    protocol === 'adaptive128' &&
    normalizedReplies.length < 2 &&
    modeldialRes?.followup?.recommended,
  );
  const followUpReasons = needsFollowUp ? (modeldialRes?.followup?.reasons || []) : [];
  const followUpPrompt = needsFollowUp ? state.modeldial.getAdaptivePrompt(2) : null;

  return {
    engineMode,
    protocol,
    expected: expectedResolution.expected,
    expectedResolution,
    status: ensemble.verdict,
    reason: ensemble.reason,
    summaryZh: ensemble.summaryZh,
    needsFollowUp,
    followUpReasons,
    followUpPrompt,
    agreementRate: ensemble.agreementRate,
    rounds: normalizedReplies.map(({ round, language, expectedCount, parsedCount, minimumNumbers, accepted }) => ({
      round,
      language,
      expectedCount,
      parsedCount,
      minimumNumbers,
      accepted,
    })),
    modeldial: modeldialRes,
    dubias: dubiasRes,
    modeltrace: modeltraceRes,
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
  const res = resetCachedBankFiles({ dataDir, sources: options.sources });
  if (autoReload) {
    await initEngines({ dataDir, proxyUrl: state.proxyUrl });
  }
  return {
    ...res,
    banks: getEngineStatus(),
  };
}
