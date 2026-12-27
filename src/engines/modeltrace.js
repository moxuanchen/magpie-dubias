import crypto from 'node:crypto';

import {
  analyzeGlobalOutputs as analyzeV6,
  OPERATING_POINTS,
  ACCEPT_TAU_ABS,
  ACCEPT_DOM_RIVAL,
  ACCEPT_DOM_U,
  parseNumbers,
} from '../../vendor/code/modeltrace-v6-core.mjs';
import { analyzeGlobalOutputs as analyzeV1 } from '../../vendor/code/modeltrace-v1-core.mjs';
import { generateChallenges as generateModelTraceChallenges } from '../../vendor/code/challenge-modeltrace.mjs';
import { normalizeModelId as vendorNormalizeModelId } from '../../vendor/code/modeldial-alignment.mjs';
import { loadBankSourceFiles } from './updater.js';

export { OPERATING_POINTS, ACCEPT_TAU_ABS, ACCEPT_DOM_RIVAL, ACCEPT_DOM_U };

function safeRound(value, digits) {
  return typeof value === 'number' && Number.isFinite(value) ? Number(value.toFixed(digits)) : null;
}

export class ModelTraceEngine {
  constructor() {
    this.loaded = false;
    this.origin = 'bundled';
    this.bank = null;
    this.bankSha256 = null;
    this.updatedAt = null;
    this.modelLookup = new Map();
  }

  async init({ dataDir = null } = {}) {
    const assets = loadBankSourceFiles('modeltrace', dataDir);
    this.origin = assets.origin;
    this.bank = assets.bank;
    this.bankSha256 = assets.bankSha256;
    this.updatedAt = assets.updatedAt;

    this.modelLookup = new Map();
    for (const m of this.bank?.models || []) {
      this.modelLookup.set(m.id, m.id);
      this.modelLookup.set(vendorNormalizeModelId(m.id), m.id);
    }
    this.loaded = true;
    return this.getMeta();
  }

  resolveModelId(rawId) {
    if (!rawId) return null;
    if (this.modelLookup.has(rawId)) return this.modelLookup.get(rawId);
    const norm = vendorNormalizeModelId(rawId);
    if (this.modelLookup.has(norm)) return this.modelLookup.get(norm);
    return null;
  }

  getModels() {
    return (this.bank?.models || []).map((m) => ({
      id: m.id,
      displayName: m.display_name || m.id,
      family: m.family || 'other',
      familyName: m.family_name || m.family || 'Other',
      responseCount: m.response_count || 0,
    }));
  }

  getMeta() {
    return {
      name: 'modeltrace',
      label: 'ModelTrace',
      source: this.origin === 'bundled' ? 'bundled' : 'cached',
      builtAt: this.bank?.built_at || null,
      version: this.bank?.schema || 'absolute-dominance-v6-bank',
      schema: this.bank?.schema || 'absolute-dominance-v6-bank',
      sha256: this.bankSha256,
      modelCount: this.bank?.models?.length || 0,
      operatingPoints: OPERATING_POINTS,
      updatedAt: this.updatedAt,
    };
  }

  generateChallenges({ rounds = 3 } = {}) {
    const count = Math.max(1, Math.min(3, Number(rounds || 3)));
    const items = generateModelTraceChallenges(count);
    return {
      challengeSetId: `mt-zh-${crypto.randomUUID().slice(0, 8)}`,
      protocol: 'multilingual3',
      seed: null,
      challengeHash: null,
      prompts: items.map((q, idx) => ({
        round: idx + 1,
        id: q.id,
        language: 'zh',
        expectedCount: Number(q.expected_count),
        range: [1, 355],
        minimumNumbers: Math.max(80, Math.ceil(Number(q.expected_count) * 0.55)),
        prompt: q.prompt,
      })),
      followUpPrompt: null,
    };
  }

  score(outputs, { expectedModel = '', operatingPoint = 'default' } = {}) {
    if (!this.loaded || !this.bank) throw new Error('ModelTraceEngine not initialized.');

    const opKey = OPERATING_POINTS[operatingPoint] ? operatingPoint : 'default';
    const preset = OPERATING_POINTS[opKey];
    const resolvedExpected = this.resolveModelId(expectedModel);
    const prepared = outputs.slice(0, 3).map((o) => ({
      text: String(o.text || ''),
      expected_count: Number(o.expectedCount ?? o.expected_count ?? 300),
    }));

    const diagnostics = prepared.map((o, idx) => {
      const parsed = parseNumbers(o.text).length;
      const minimum = Math.max(80, Math.ceil(o.expected_count * 0.55));
      return { index: idx, parsed_numbers: parsed, minimum_numbers: minimum, accepted: parsed >= minimum };
    });

    if (!diagnostics.some((d) => d.accepted)) {
      return {
        available: true,
        engine: 'modeltrace',
        decision: 'unscorable',
        operatingPoint: opKey,
        prediction: null,
        predictionName: null,
        acceptedModel: null,
        acceptedModelName: null,
        probability: null,
        inLibraryProbability: null,
        unknownProbability: null,
        knownTotalProbability: null,
        runnerUp: null,
        runnerUpProbability: null,
        rivalDominanceRatio: null,
        unknownDominanceRatio: null,
        rejectReason: 'no_valid_replies',
        rejectReasonZh: '没有可用回答：解析出的有效整数不足最低要求（至少 80 个）。',
        thresholds: { tau_abs: preset.tau_abs, dom_rival: preset.dom_rival, dom_u: preset.dom_u },
        decisionChecks: {
          absoluteProbability: { actual: null, threshold: preset.tau_abs, pass: false },
          rivalRatio: { actual: null, threshold: preset.dom_rival, pass: false },
          unknownRatio: { actual: null, threshold: preset.dom_u, pass: false },
        },
        top5: [],
        expectedResolved: resolvedExpected,
        expectedSupported: Boolean(resolvedExpected),
        expectedRank: null,
        expectedProbability: null,
        usedOutputs: 0,
        shortSequenceMode: prepared.every((o) => o.expected_count <= 160),
        diagnostics,
      };
    }

    const isV6 = Boolean(this.bank.v6_portable);
    const raw = isV6
      ? analyzeV6(prepared, this.bank, { operating_point: opKey })
      : analyzeV1(prepared, this.bank);

    const results = raw.results || [];
    let expectedRank = null;
    let expectedProbability = null;
    if (resolvedExpected && results.length) {
      const idx = results.findIndex((r) => r.model === resolvedExpected);
      if (idx >= 0) {
        expectedRank = idx + 1;
        expectedProbability = safeRound(results[idx].probability, 6);
      }
    }

    const thresholds = raw.thresholds || { tau_abs: preset.tau_abs, dom_rival: preset.dom_rival, dom_u: preset.dom_u };
    const p1 = typeof raw.probability === 'number' && Number.isFinite(raw.probability)
      ? raw.probability
      : (typeof results[0]?.probability === 'number' && Number.isFinite(results[0].probability) ? results[0].probability : null);
    const p2Fallback = typeof results[1]?.probability === 'number' && Number.isFinite(results[1].probability)
      ? results[1].probability
      : null;
    const rivalRatio = typeof raw.rival_dominance_ratio === 'number' && Number.isFinite(raw.rival_dominance_ratio)
      ? raw.rival_dominance_ratio
      : (p1 != null && p2Fallback != null ? p1 / Math.max(p2Fallback, 1e-12) : null);
    const unknownProb = typeof raw.unknown_probability === 'number' && Number.isFinite(raw.unknown_probability)
      ? raw.unknown_probability
      : null;
    const uRatio = typeof raw.unknown_dominance_ratio === 'number' && Number.isFinite(raw.unknown_dominance_ratio)
      ? raw.unknown_dominance_ratio
      : (p1 != null && unknownProb != null ? p1 / Math.max(unknownProb, 1e-12) : null);

    const rawChecks = raw.decision_checks || {
      tau_abs: p1 != null && p1 >= thresholds.tau_abs,
      dom_rival: rivalRatio != null && rivalRatio >= thresholds.dom_rival,
      dom_u: uRatio != null ? uRatio >= thresholds.dom_u : true,
    };

    const decision = isV6 ? raw.decision : (rawChecks.tau_abs && rawChecks.dom_rival ? 'accept' : 'reject');
    const acceptedModel = isV6 ? (raw.accepted_model || null) : (decision === 'accept' ? raw.prediction : null);
    const acceptedModelName = isV6
      ? (raw.accepted_model_name || null)
      : (decision === 'accept' ? raw.prediction_name : '拒绝归因（未达显著优势阈值）');

    return {
      available: true,
      engine: 'modeltrace',
      decision,
      operatingPoint: opKey,
      prediction: raw.prediction || null,
      predictionName: raw.prediction_name || null,
      acceptedModel,
      acceptedModelName,
      probability: safeRound(p1, 6),
      inLibraryProbability: safeRound(raw.in_library_probability, 6),
      unknownProbability: safeRound(unknownProb, 6),
      knownTotalProbability: safeRound(raw.known_total_probability, 6),
      runnerUp: raw.runner_up_candidate || results[1]?.model || null,
      runnerUpProbability: safeRound(raw.runner_up_probability, 6) ?? safeRound(results[1]?.probability, 6),
      rivalDominanceRatio: safeRound(rivalRatio, 4),
      unknownDominanceRatio: safeRound(uRatio, 4),
      rejectReason: raw.reject_reason || null,
      rejectReasonZh: raw.reject_reason_zh || null,
      thresholds,
      decisionChecks: {
        absoluteProbability: {
          actual: safeRound(p1, 6),
          threshold: thresholds.tau_abs,
          pass: Boolean(rawChecks.tau_abs),
        },
        rivalRatio: {
          actual: safeRound(rivalRatio, 4),
          threshold: thresholds.dom_rival,
          pass: Boolean(rawChecks.dom_rival),
        },
        unknownRatio: {
          actual: safeRound(uRatio, 4),
          threshold: thresholds.dom_u,
          pass: Boolean(rawChecks.dom_u),
        },
      },
      top5: results.slice(0, 5).map((r, idx) => ({
        rank: idx + 1,
        model: r.model,
        displayName: r.display_name || r.model,
        family: r.family || 'other',
        familyName: r.family_name || r.family || 'Other',
        probability: safeRound(r.probability, 6),
        inLibraryProbability: safeRound(r.in_library_probability, 6),
        profileSimilarity: safeRound(r.profile_similarity, 4),
        score: safeRound(r.score, 4),
      })),
      familyPrediction: raw.family_prediction || null,
      familyPredictionName: raw.family_prediction_name || null,
      familyProbability: safeRound(raw.family_probability, 6),
      expectedResolved: resolvedExpected,
      expectedSupported: Boolean(resolvedExpected),
      expectedRank,
      expectedProbability,
      usedOutputs: raw.used_outputs || 0,
      shortSequenceMode: prepared.every((o) => o.expected_count <= 160),
      diagnostics: raw.diagnostics || diagnostics,
    };
  }
}
