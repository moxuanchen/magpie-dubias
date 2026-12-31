import crypto from 'node:crypto';

import { parseNumbers } from '../../vendor/code/fingerprint-core.mjs';
import { analyzeSharedOutputs } from '../../vendor/code/shared-detector.mjs';
import { prepareRerank, isRerankReady } from '../../vendor/code/rerank-runtime.mjs';
import { generateChallenges as generateDubiasChallenges } from '../../vendor/code/challenge-dubias.mjs';
import { loadBankSourceFiles } from './updater.js';

const RELEASE_DATE = /[-_.]?20\d{2}[-_.]?\d{2}[-_.]?\d{2}$/;
const TAG_PREFIX = /^(?:\[[^\]]*\]|【[^】]*】)\s*/u;

export function normalizeModelId(id) {
  if (typeof id !== 'string') return '';
  let value = id.trim().toLowerCase().replace(TAG_PREFIX, '');
  value = value.replace(/:[^/]+$/, '');
  value = value.slice(value.lastIndexOf('/') + 1).replace(/_/g, '-').replace(RELEASE_DATE, '');
  while (/\d-\d/.test(value)) value = value.replace(/(\d)-(\d)/g, '$1.$2');
  return value;
}

function buildMergedGroupMaps(primary) {
  const memberToGroup = new Map();
  const idToGroup = new Map();
  for (const m of primary?.models || []) {
    if (m.id === 'gpt-6-astra' || String(m.display_name || '').includes('6.1-sol')) {
      const members = [...new Set([m.id, 'gpt-6.1-sol'])];
      const group = {
        id: String(m.id),
        members,
        label: m.display_name || `${members.join(' / ')}（合并参考组）`,
      };
      idToGroup.set(group.id, group);
      for (const member of members) {
        memberToGroup.set(member, group);
        memberToGroup.set(normalizeModelId(member), group);
      }
    }
  }
  return { groups: [...idToGroup.values()], memberToGroup, idToGroup };
}

// ============================================================================
// Dubias Bayesian Open-Set Tokenizer Probe (faithful JS port of Ikaleio/dubias
// shared/tokenizer-posterior.ts + shared/tokenizer-usage.ts, MIT License)
// ============================================================================

export const TOKENIZER_MODEL = Object.freeze({
  prior: Object.freeze({ known: 0.8, relative: 0.1, alien: 0.1 }),
  knownRates: Object.freeze([[0.02, 0.4], [0.06, 0.4], [0.15, 0.2]]),
  relativeRates: Object.freeze([[0.2, 0.3], [0.4, 0.4], [0.7, 0.3]]),
  narrow: 0.02,
  wide: 0.85,
  floor: 1e-6,
  offsetWindow: 3,
  alienSpread: 0.15,
  minimumProbes: 4,
  maximumProbes: 20,
  stopAt: 0.99,
  minimumGain: 1e-4,
  planned: 24,
});

const BASELINE_RATE = TOKENIZER_MODEL.knownRates[0][0];
const PLAN_RATE = Object.freeze({ known: 0.06, relative: 0.4 });
const PLAN_WINDOW = 24;

const preparedCache = new WeakMap();
const plansCache = new WeakMap();
const initialPlansCache = new WeakMap();
const densityTables = new Map();

function logSumExp(values) {
  const top = Math.max(...values);
  if (top === -Infinity) return top;
  let sum = 0;
  for (let i = 0; i < values.length; i += 1) sum += Math.exp(values[i] - top);
  return top + Math.log(sum);
}

function logGeometric(distance, p) {
  return Math.log((1 - p) / (1 + p)) + Math.abs(distance) * Math.log(p);
}

function logResidual(distance, rate) {
  return logSumExp([
    Math.log(1 - rate) + logGeometric(distance, TOKENIZER_MODEL.narrow),
    Math.log(rate) + logGeometric(distance, TOKENIZER_MODEL.wide),
    Math.log(TOKENIZER_MODEL.floor),
  ]);
}

function nearest(delta, allowed) {
  let best = Infinity;
  for (let i = 0; i < allowed.length; i += 1) {
    const diff = delta - allowed[i];
    if (Math.abs(diff) < Math.abs(best)) best = diff;
  }
  return best;
}

function prepareTokenizerBank(bank) {
  let cached = preparedCache.get(bank);
  if (!cached) {
    const index = new Map(bank.probes.map((probe, j) => [probe.id, j]));
    const values = bank.classes.map((item) =>
      item.counts.map((value, j) => item.alternatives?.[j] ?? [value]),
    );
    const alienScale = bank.probes.map((_, j) => {
      const sorted = bank.classes.map((item) => item.counts[j]).sort((a, b) => a - b);
      return Math.exp(-1 / Math.max(1.5, TOKENIZER_MODEL.alienSpread * sorted[Math.floor(sorted.length / 2)]));
    });
    cached = { index, values, alienScale };
    preparedCache.set(bank, cached);
  }
  return cached;
}

function toObservationRows(bank, observations) {
  const { index } = prepareTokenizerBank(bank);
  return observations.map((obs) => {
    if (obs.probe === null || obs.probe === undefined) return { j: -1, tokens: Number(obs.tokens) };
    const j = index.get(obs.probe);
    if (j === undefined) throw new Error(`Probe text ${obs.probe} is not in the tokenizer bank.`);
    return { j, tokens: Number(obs.tokens) };
  });
}

function offsetsAround(baseline) {
  const w = TOKENIZER_MODEL.offsetWindow;
  return Array.from({ length: 2 * w + 1 }, (_, i) => baseline - w + i);
}

function allowedOf(state, c, j) {
  return j === -1 ? [0] : state.values[c][j];
}

function classEvidence(state, rows, c, grid, baseline) {
  const terms = [];
  let best = { log: -Infinity, offset: baseline };
  const prior = -Math.log(2 * TOKENIZER_MODEL.offsetWindow + 1);
  for (const offset of offsetsAround(baseline)) {
    const residuals = rows.map((row) => nearest(row.tokens - offset, allowedOf(state, c, row.j)));
    for (const [rate, weight] of grid) {
      let log = 0;
      for (let i = 0; i < residuals.length; i += 1) {
        log += logResidual(residuals[i], rows[i].j === -1 ? BASELINE_RATE : rate);
      }
      terms.push(prior + Math.log(weight) + log);
      if (log > best.log) best = { log, offset };
    }
  }
  return { log: logSumExp(terms), offset: best.offset };
}

function alienEvidence(state, rows, size, baseline) {
  const prior = -Math.log(2 * TOKENIZER_MODEL.offsetWindow + 1);
  return logSumExp(
    offsetsAround(baseline).map((offset) => {
      let total = prior;
      for (const row of rows) {
        if (row.j === -1) {
          total += logResidual(row.tokens - offset, BASELINE_RATE);
        } else {
          let density = 0;
          for (let c = 0; c < size; c += 1) {
            density += Math.exp(logGeometric(nearest(row.tokens - offset, state.values[c][row.j]), state.alienScale[row.j]));
          }
          total += Math.log(density / size + TOKENIZER_MODEL.floor);
        }
      }
      return total;
    }),
  );
}

export function tokenizerPosterior(bank, observations) {
  const rows = toObservationRows(bank, observations);
  const first = rows.find((row) => row.j === -1);
  if (!first) return null;
  const state = prepareTokenizerBank(bank);
  const size = bank.classes.length;
  const prior = TOKENIZER_MODEL.prior;
  const known = bank.classes.map((_, c) => classEvidence(state, rows, c, TOKENIZER_MODEL.knownRates, first.tokens));
  const relative = bank.classes.map((_, c) => classEvidence(state, rows, c, TOKENIZER_MODEL.relativeRates, first.tokens));
  const logs = {
    known: known.map((item) => Math.log(prior.known / size) + item.log),
    relative: relative.map((item) => Math.log(prior.relative / size) + item.log),
    alien: Math.log(prior.alien) + alienEvidence(state, rows, size, first.tokens),
  };
  const evidence = logSumExp([...logs.known, ...logs.relative, logs.alien]);
  const probes = rows.filter((row) => row.j !== -1);
  const classes = bank.classes
    .map((item, c) => ({
      id: item.id,
      exact: Math.exp(logs.known[c] - evidence),
      related: Math.exp(logs.relative[c] - evidence),
      matched: probes.filter((row) => nearest(row.tokens - known[c].offset, state.values[c][row.j]) === 0).length,
      compared: probes.length,
      overhead: known[c].offset,
    }))
    .sort((a, b) => b.exact + b.related - (a.exact + a.related));

  const labs = new Map();
  for (let c = 0; c < bank.classes.length; c += 1) {
    const item = bank.classes[c];
    const lab = labs.get(item.lab) ?? { lab: item.lab, lab_name: item.lab_name, total: 0 };
    lab.total += Math.exp(logs.known[c] - evidence) + Math.exp(logs.relative[c] - evidence);
    labs.set(item.lab, lab);
  }
  const alien = Math.exp(logs.alien - evidence);
  return {
    classes,
    alien,
    answered: probes.length,
    unknown: alien + classes.reduce((sum, s) => sum + s.related, 0),
    labs: [...labs.values()].sort((a, b) => b.total - a.total),
  };
}

function densityOf(distance, rate) {
  let table = densityTables.get(rate);
  if (!table) {
    table = Float64Array.from({ length: 2048 }, (_, d) => Math.exp(logResidual(d, rate)));
    densityTables.set(rate, table);
  }
  return table[Math.min(Math.abs(distance), 2047)];
}

function rootsOf(bank, state, atom, j) {
  let tables = plansCache.get(bank);
  if (!tables) {
    tables = bank.probes.map((_, p) => {
      const vals = state.values.map((item) => item[p][0]);
      const low = Math.min(...vals) - PLAN_WINDOW;
      return { low, size: Math.max(...vals) + PLAN_WINDOW - low + 1, roots: new Map() };
    });
    plansCache.set(bank, tables);
  }
  const plan = tables[j];
  const key = `${atom.kind}:${atom.c}`;
  let roots = plan.roots.get(key);
  if (!roots) {
    const raw = Float64Array.from({ length: plan.size }, (_, i) => {
      const y = plan.low + i;
      if (atom.kind !== 'alien') return densityOf(y - state.values[atom.c][j][0], PLAN_RATE[atom.kind]);
      let sum = 0;
      for (let c = 0; c < state.values.length; c += 1) {
        sum += Math.exp(logGeometric(y - state.values[c][j][0], state.alienScale[j]));
      }
      return sum;
    });
    let normSum = 0;
    for (let i = 0; i < raw.length; i += 1) normSum += raw[i];
    roots = Float64Array.from(raw, (v) => Math.sqrt(v / (normSum || 1)));
    plan.roots.set(key, roots);
  }
  return roots;
}

function dotF64(a, b) {
  let sum = 0;
  for (let i = 0; i < a.length; i += 1) sum += a[i] * b[i];
  return sum;
}

export function nextTokenizerProbes(bank, posterior, askedSet, count) {
  const asked = askedSet instanceof Set ? askedSet : new Set(askedSet || []);
  const initial = !posterior && asked.size === 0 ? initialPlansCache.get(bank)?.get(count) : undefined;
  if (initial) return [...initial];

  const state = prepareTokenizerBank(bank);
  const position = new Map(bank.classes.map((item, c) => [item.id, c]));
  const scores = posterior?.classes.slice(0, TOKENIZER_MODEL.planned) ??
    bank.classes.map((item) => ({ id: item.id, exact: 1, related: 0 }));

  const atoms = [];
  for (const s of scores) {
    const c = position.get(s.id);
    atoms.push({ group: s.id, weight: s.exact, kind: 'known', c });
    if (s.related > 0) atoms.push({ group: 'unknown', weight: s.related, kind: 'relative', c });
  }
  if (posterior && posterior.alien > 0) {
    atoms.push({ group: 'unknown', weight: posterior.alien, kind: 'alien', c: -1 });
  }

  const total = atoms.reduce((sum, a) => sum + a.weight, 0) || 1;
  const pairs = [];
  for (let a = 0; a < atoms.length; a += 1) {
    for (let b = a + 1; b < atoms.length; b += 1) {
      if (atoms[a].group !== atoms[b].group) {
        pairs.push({ a, b, weight: Math.sqrt(atoms[a].weight * atoms[b].weight) / total });
      }
    }
  }

  const candidates = bank.probes
    .map((probe, j) => ({ id: probe.id, j }))
    .filter((cand) => !asked.has(cand.id));
  const coefficients = new Map(
    candidates.map(({ id, j }) => {
      const roots = atoms.map((atom) => rootsOf(bank, state, atom, j));
      return [id, pairs.map(({ a, b }) => dotF64(roots[a], roots[b]))];
    }),
  );

  const remaining = pairs.map(() => 1);
  const chosen = [];
  while (chosen.length < count) {
    let best = null;
    for (const { id } of candidates) {
      if (chosen.includes(id)) continue;
      const bc = coefficients.get(id);
      let gain = 0;
      for (let t = 0; t < pairs.length; t += 1) {
        gain += pairs[t].weight * remaining[t] * (1 - bc[t]);
      }
      if (!best || gain > best.gain) best = { id, gain };
    }
    if (!best || best.gain < TOKENIZER_MODEL.minimumGain) break;
    chosen.push(best.id);
    const bc = coefficients.get(best.id);
    for (let t = 0; t < remaining.length; t += 1) remaining[t] *= bc[t];
  }

  if (!posterior && asked.size === 0) {
    const cache = initialPlansCache.get(bank) ?? new Map();
    cache.set(count, [...chosen]);
    initialPlansCache.set(bank, cache);
  }
  return chosen;
}

export function probingDone(posterior, maximum = TOKENIZER_MODEL.maximumProbes) {
  if (!posterior) return false;
  if (posterior.answered >= maximum) return true;
  if (posterior.answered < TOKENIZER_MODEL.minimumProbes) return false;
  const top = posterior.classes[0];
  return Math.max(top.exact, posterior.unknown) >= TOKENIZER_MODEL.stopAt;
}

function normalizeTokenizerModel(model) {
  return String(model || '').trim().toLowerCase().replace(/^.*\//, '').replace(/:.*$/, '');
}

export function expectedTokenizerClasses(bank, model) {
  const id = normalizeTokenizerModel(model);
  if (!id || !bank) return null;
  const vendor = bank.api_models.find((entry) => new RegExp(entry.pattern, 'i').test(id));
  if (vendor) return { expected: vendor.class ? [vendor.class] : [], vendor: vendor.vendor, firstParty: true };
  const classes = bank.classes.filter((item) => item.aliases.some((alias) => new RegExp(alias, 'i').test(id)));
  return classes.length ? { expected: classes.map((item) => item.id), vendor: classes[0].lab_name, firstParty: false } : null;
}

export function tokenizerVerdict(bank, posterior, model = '') {
  const byExact = posterior.classes.reduce((best, s) => (s.exact > best.exact ? s : best));
  const byRelated = posterior.classes.reduce((best, s) => (s.related > best.related ? s : best));
  let kind;
  let top;
  let confidence;
  if (byExact.exact >= posterior.unknown) {
    kind = 'exact';
    top = byExact;
    confidence = byExact.exact;
  } else if (byRelated.related >= posterior.alien) {
    kind = 'related';
    top = byRelated;
    confidence = byRelated.related;
  } else {
    kind = 'unknown';
    top = posterior.classes[0];
    confidence = posterior.unknown;
  }
  const expected = model ? expectedTokenizerClasses(bank, model) : null;
  let claim = null;
  if (expected) {
    const probability = expected.expected.length
      ? posterior.classes
          .filter((s) => expected.expected.includes(s.id))
          .reduce((sum, s) => sum + s.exact + (!expected.firstParty ? s.related : 0), 0)
      : posterior.unknown;
    claim = {
      ...expected,
      probability,
      status: probability >= 0.9 ? 'consistent' : probability <= 0.1 ? 'inconsistent' : 'uncertain',
    };
  }
  return { kind, top, confidence, claim };
}

function safeInt(v) {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null;
}

export function extractInputTokensFromUsage(usage, format = 'auto') {
  if (!usage || typeof usage !== 'object') return null;
  if (format === 'openai' || (format === 'auto' && safeInt(usage.prompt_tokens) !== null)) {
    return safeInt(usage.prompt_tokens);
  }
  if (format === 'gemini' || (format === 'auto' && safeInt(usage.promptTokenCount) !== null)) {
    return safeInt(usage.promptTokenCount);
  }
  const base = safeInt(usage.input_tokens);
  if (base === null) return null;
  if (format === 'responses') return base;
  if (
    format === 'anthropic' ||
    safeInt(usage.cache_creation_input_tokens) !== null ||
    safeInt(usage.cache_read_input_tokens) !== null
  ) {
    return base + (safeInt(usage.cache_creation_input_tokens) ?? 0) + (safeInt(usage.cache_read_input_tokens) ?? 0);
  }
  return base;
}

function activeDetector(detector) {
  return detector?.rerank && !isRerankReady()
    ? { ...detector, rerank: undefined }
    : detector;
}

// ============================================================================
// Dubias Engine Class (Shared Detector v2 + WASM Rerank + Tokenizer Probe)
// ============================================================================

export class DubiasEngine {
  constructor() {
    this.loaded = false;
    this.origin = 'bundled';
    this.detector = null;
    this.detectorSha256 = null;
    this.primary = null;
    this.tokenizerBank = null;
    this.updatedAt = null;
    this.modelLookup = new Map();
    this.mergedMaps = { groups: [], memberToGroup: new Map(), idToGroup: new Map() };
    this.classById = new Map();
    this.probeById = new Map();
  }

  async init({ dataDir = null } = {}) {
    await prepareRerank();
    const assets = loadBankSourceFiles('dubias', dataDir);
    this.origin = assets.origin;
    this.detector = assets.detector || null;
    this.detectorSha256 = assets.detectorSha256 || null;
    this.primary = assets.primary || null;
    this.tokenizerBank = assets.tokenizerBank;
    this.updatedAt = assets.updatedAt;

    this.mergedMaps = buildMergedGroupMaps(this.primary);
    this.modelLookup = new Map();
    for (const m of this.primary?.models || []) {
      this.modelLookup.set(m.id, m.id);
      this.modelLookup.set(normalizeModelId(m.id), m.id);
      if (m.id === 'gpt-6-astra' || String(m.display_name || '').includes('6.1-sol')) {
        this.modelLookup.set('gpt-6.1-sol', m.id);
      }
    }

    this.classById = new Map((this.tokenizerBank?.classes || []).map((c) => [c.id, c]));
    this.probeById = new Map((this.tokenizerBank?.probes || []).map((p) => [p.id, p]));
    this.loaded = true;
    return this.getMeta();
  }

  getMergedGroups() {
    return this.mergedMaps.groups;
  }

  getMergedGroup(modelId) {
    if (!modelId) return null;
    return (
      this.mergedMaps.memberToGroup.get(modelId) ||
      this.mergedMaps.memberToGroup.get(normalizeModelId(modelId)) ||
      this.mergedMaps.idToGroup.get(modelId) ||
      null
    );
  }

  resolveModelId(rawId) {
    if (!rawId) return null;
    if (this.modelLookup.has(rawId)) return this.modelLookup.get(rawId);
    const norm = normalizeModelId(rawId);
    if (this.modelLookup.has(norm)) return this.modelLookup.get(norm);
    return null;
  }

  getModels() {
    return (this.primary?.models || []).map((m) => ({
      id: m.id,
      displayName: m.display_name || m.id,
      family: m.family || 'other',
      familyName: m.family_name || m.family || 'Other',
      responseCount: m.response_count || 0,
    }));
  }

  getMeta() {
    return {
      name: 'dubias',
      label: 'Dubias',
      source: this.origin === 'bundled' ? 'bundled' : 'cached',
      builtAt: this.primary?.built_at || null,
      version: this.detector?.schema || 'shared-detector-v2',
      sha256: this.detectorSha256,
      modelCount: this.primary?.models?.length || 0,
      rerankReady: isRerankReady(),
      tokenizerClasses: this.tokenizerBank?.classes?.length || 0,
      tokenizerProbes: this.tokenizerBank?.probes?.length || 0,
      tokenizerGeneratedAt: this.tokenizerBank?.generated_at || null,
      updatedAt: this.updatedAt,
    };
  }

  generateChallenges({ rounds = 3 } = {}) {
    const count = Math.max(1, Math.min(3, Number(rounds || 3)));
    const items = generateDubiasChallenges(count);
    return {
      challengeSetId: `db-ml-${crypto.randomUUID().slice(0, 8)}`,
      protocol: 'multilingual3',
      seed: null,
      challengeHash: null,
      prompts: items.map((q, idx) => ({
        round: idx + 1,
        id: q.id,
        language: 'multi',
        expectedCount: Number(q.expected_count),
        range: [1, 355],
        minimumNumbers: Math.max(80, Math.ceil(Number(q.expected_count) * 0.55)),
        prompt: q.prompt,
      })),
      followUpPrompt: null,
    };
  }

  score(outputs, { expectedModel = '' } = {}) {
    if (!this.loaded || !this.detector || !this.primary) {
      throw new Error('DubiasEngine not initialized.');
    }
    const prepared = outputs.slice(0, 3).map((o) => ({
      text: String(o.text || ''),
      expected_count: Number(o.expectedCount ?? o.expected_count ?? 300),
    }));

    const det = activeDetector(this.detector);
    const rerankUsed = Boolean(det.rerank && prepared.length === 3);
    const raw = analyzeSharedOutputs(prepared, this.primary, det, { allowPartial: true });
    const results = raw.results || [];
    const decision = raw.decision || (results.length ? 'scored' : 'unscorable');
    const margin =
      results.length >= 2 && Number.isFinite(results[0].score) && Number.isFinite(results[1].score)
        ? Number((results[0].score - results[1].score).toFixed(4))
        : null;

    const resolvedExpected = this.resolveModelId(expectedModel);
    let expectedRank = null;
    let expectedScore = null;
    let expectedProbability = null;
    if (resolvedExpected && results.length) {
      const idx = results.findIndex((r) => r.model === resolvedExpected);
      if (idx >= 0) {
        expectedRank = idx + 1;
        expectedScore = Number(results[idx].score.toFixed(4));
        expectedProbability = results[idx].probability != null ? Number(results[idx].probability.toFixed(6)) : null;
      }
    }

    return {
      available: true,
      engine: 'dubias',
      decision,
      rerankUsed: Boolean(rerankUsed && raw.used_outputs === 3 && decision === 'scored'),
      prediction: raw.prediction || null,
      predictionName: raw.prediction_name || null,
      familyPrediction: raw.family_prediction || null,
      familyPredictionName: raw.family_prediction_name || null,
      probability: raw.probability != null ? Number(raw.probability.toFixed(6)) : null,
      probabilityStatus: raw.probability_status || 'unavailable',
      margin,
      top5: results.slice(0, 5).map((r, idx) => ({
        rank: idx + 1,
        model: r.model,
        displayName: r.display_name || r.model,
        family: r.family || 'other',
        familyName: r.family_name || r.family || 'Other',
        score: Number.isFinite(r.score) ? Number(r.score.toFixed(4)) : null,
        probability: r.probability != null ? Number(r.probability.toFixed(6)) : null,
      })),
      expectedResolved: resolvedExpected,
      expectedRank,
      expectedScore,
      expectedProbability,
      usedOutputs: raw.used_outputs || 0,
      sequenceShape: raw.sequence || null,
      evidence: raw.evidence || null,
      diagnostics: raw.diagnostics || [],
      parsedCounts: prepared.map((o) => parseNumbers(o.text).length),
    };
  }

  wrapTokenizerProbe(text) {
    return `${this.tokenizerBank.wrapper.prefix}${text}${this.tokenizerBank.wrapper.suffix}`;
  }

  getTokenizerProbePlan({
    observations = [],
    asked = [],
    count = 4,
    maximumProbes = 12,
    expectedModel = '',
    includeClosingBaseline = true,
  } = {}) {
    if (!this.tokenizerBank) throw new Error('Tokenizer bank not loaded.');
    const bank = this.tokenizerBank;
    const askedSet = new Set(asked instanceof Set ? [...asked] : asked);
    for (const obs of observations) {
      if (obs.probe) askedSet.add(obs.probe);
    }

    const baselines = observations.filter((o) => o.probe === null || o.probe === undefined);
    const batchSize = Math.max(1, Math.min(8, Number(count || 4)));
    const maxP = Math.max(TOKENIZER_MODEL.minimumProbes, Math.min(TOKENIZER_MODEL.maximumProbes, Number(maximumProbes || 12)));

    const makeProbeItem = (probeId) => {
      if (probeId === null) {
        return { probe: null, text: '', wrappedPrompt: this.wrapTokenizerProbe('') };
      }
      const p = this.probeById.get(probeId);
      return { probe: probeId, text: p.text, wrappedPrompt: this.wrapTokenizerProbe(p.text) };
    };

    if (baselines.length === 0) {
      const initialIds = nextTokenizerProbes(bank, null, askedSet, Math.min(batchSize - 1, maxP));
      return {
        done: false,
        nextProbes: [makeProbeItem(null), ...initialIds.map(makeProbeItem)],
        posterior: null,
        verdict: null,
        wrapper: bank.wrapper,
      };
    }

    const posterior = tokenizerPosterior(bank, observations);
    const verdict = posterior && posterior.answered > 0 ? tokenizerVerdict(bank, posterior, expectedModel) : null;

    if (probingDone(posterior, maxP)) {
      if (includeClosingBaseline && baselines.length < 2) {
        return {
          done: false,
          nextProbes: [makeProbeItem(null)],
          posterior,
          verdict,
          wrapper: bank.wrapper,
        };
      }
      return { done: true, nextProbes: [], posterior, verdict, wrapper: bank.wrapper };
    }

    const remainingBudget = Math.max(0, maxP - posterior.answered);
    const nextIds = remainingBudget > 0
      ? nextTokenizerProbes(bank, posterior, askedSet, Math.min(batchSize, remainingBudget))
      : [];

    if (!nextIds.length) {
      if (includeClosingBaseline && baselines.length < 2) {
        return { done: false, nextProbes: [makeProbeItem(null)], posterior, verdict, wrapper: bank.wrapper };
      }
      return { done: true, nextProbes: [], posterior, verdict, wrapper: bank.wrapper };
    }

    return {
      done: false,
      nextProbes: nextIds.map(makeProbeItem),
      posterior,
      verdict,
      wrapper: bank.wrapper,
    };
  }

  analyzeTokenizerObservations(observations = [], expectedModel = '') {
    if (!this.tokenizerBank) {
      return {
        available: false,
        answered: 0,
        baselineDrift: false,
        kind: 'insufficient',
        topClass: null,
        confidence: null,
        unknownProbability: null,
        claim: null,
        labs: [],
        topClasses: [],
        summaryZh: '分词器参考库未加载。',
      };
    }

    const baselines = observations.filter((o) => o.probe === null || o.probe === undefined).map((o) => Number(o.tokens));
    const baselineDrift = new Set(baselines).size > 1;
    const posterior = tokenizerPosterior(this.tokenizerBank, observations);
    if (!posterior || posterior.answered === 0) {
      return {
        available: true,
        answered: posterior?.answered || 0,
        baselineDrift,
        kind: 'insufficient',
        topClass: null,
        confidence: null,
        unknownProbability: null,
        claim: null,
        labs: [],
        topClasses: [],
        summaryZh: '分词器探针有效观测不足（需要基线与探针的 input token 计数）。',
      };
    }

    const verdict = tokenizerVerdict(this.tokenizerBank, posterior, expectedModel);
    const topMeta = this.classById.get(verdict.top.id);
    const topClass = {
      id: verdict.top.id,
      lab: topMeta?.lab || 'unknown',
      labName: topMeta?.lab_name || 'Unknown',
      series: topMeta?.series || verdict.top.id,
      seriesZh: topMeta?.series_zh || topMeta?.series || verdict.top.id,
      exact: Number(verdict.top.exact.toFixed(6)),
      related: Number(verdict.top.related.toFixed(6)),
      matched: verdict.top.matched,
      compared: verdict.top.compared,
      overhead: verdict.top.overhead,
    };

    const pct = `${(verdict.confidence * 100).toFixed(1)}%`;
    let summaryZh;
    if (verdict.kind === 'exact') {
      summaryZh = `词表一致 · ${topClass.labName} ${topClass.seriesZh}（${pct}）`;
    } else if (verdict.kind === 'related') {
      summaryZh = `词表相近 · ${topClass.labName} ${topClass.seriesZh}（${pct}）`;
    } else {
      summaryZh = `词表未收录（未知 ${(posterior.unknown * 100).toFixed(1)}%）`;
    }
    if (verdict.claim) {
      if (verdict.claim.status === 'consistent') summaryZh += ' · 与声明一致';
      else if (verdict.claim.status === 'inconsistent') summaryZh += ` · 与声明不符(${(verdict.claim.probability * 100).toFixed(1)}%)`;
      else summaryZh += ' · 待确认';
    }
    if (baselineDrift) {
      summaryZh += ' · 基线漂移';
    }

    return {
      available: true,
      answered: posterior.answered,
      baselineDrift,
      kind: verdict.kind,
      topClass,
      confidence: Number(verdict.confidence.toFixed(6)),
      unknownProbability: Number(posterior.unknown.toFixed(6)),
      claim: verdict.claim
        ? {
            expected: verdict.claim.expected,
            vendor: verdict.claim.vendor,
            firstParty: verdict.claim.firstParty,
            probability: Number(verdict.claim.probability.toFixed(6)),
            status: verdict.claim.status,
          }
        : null,
      labs: posterior.labs.slice(0, 5).map((l) => ({
        lab: l.lab,
        lab_name: l.lab_name,
        total: Number(l.total.toFixed(6)),
      })),
      topClasses: posterior.classes.slice(0, 8).map((c) => ({
        id: c.id,
        exact: Number(c.exact.toFixed(6)),
        related: Number(c.related.toFixed(6)),
        matched: c.matched,
        compared: c.compared,
        overhead: c.overhead,
      })),
      summaryZh,
    };
  }

  expectedTokenizerForModel(modelId) {
    return expectedTokenizerClasses(this.tokenizerBank, modelId);
  }
}
