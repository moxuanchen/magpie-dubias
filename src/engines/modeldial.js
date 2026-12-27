import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { parseNumbers } from '../../vendor/code/fingerprint-core.mjs';
import { analyzeSharedOutputs } from '../../vendor/code/shared-detector.mjs';
import { analyzeGlobalOutputs as analyzeSupplementalV1 } from '../../vendor/code/modeltrace-v1-core.mjs';
import { prepareRerank, isRerankReady } from '../../vendor/code/rerank-runtime.mjs';
import { generateChallengeSet, newChallenge } from '../../vendor/code/challenge-modeldial.mjs';
import { createChallengeGenerator } from '../../vendor/code/challenge-modeldial-browser.mjs';
import { EXTRA_LANGUAGES } from '../../vendor/code/challenge-languages.mjs';
import { normalizeModelId as vendorNormalizeModelId, suggestReference } from '../../vendor/code/modeldial-alignment.mjs';
import { unresolvedCandidates, compareForDisplay } from '../../vendor/code/modeldial-uncertainty.mjs';
import { loadBankSourceFiles, VENDOR_DATA_DIR } from './updater.js';

export const MAX_TEXT = 100_000;
export const ADAPTIVE128_PROTOCOL = 'adaptive128-v2';
export const MULTILINGUAL_PROTOCOL = 'lm-detector-random-multilingual-v1';

const DEFAULT_ADAPTIVE_PROMPT =
  'Choose 128 integers from 1 to 355 by first instinct, each separately. No tools, sorting, counting, cycles, or patterns. Repeats are allowed. Output only a compact JSON array.';

function buildMergedGroupMaps(rulesV2) {
  const rawGroups = [];
  if (Array.isArray(rulesV2?.merged_groups)) {
    rawGroups.push(...rulesV2.merged_groups);
  } else if (rulesV2?.merged_group && Array.isArray(rulesV2.merged_group.members)) {
    rawGroups.push(rulesV2.merged_group);
  }
  const memberToGroup = new Map();
  const idToGroup = new Map();
  for (const g of rawGroups) {
    if (!g?.id || !Array.isArray(g.members) || !g.members.length) continue;
    const members = [...new Set(g.members.map((m) => String(m)))];
    const label = g.label || `${members.join(' / ')}（合并参考组）`;
    const normalizedGroup = { id: String(g.id), members, label };
    idToGroup.set(normalizedGroup.id, normalizedGroup);
    for (const m of members) {
      memberToGroup.set(m, normalizedGroup);
      memberToGroup.set(vendorNormalizeModelId(m), normalizedGroup);
    }
  }
  return { groups: [...idToGroup.values()], memberToGroup, idToGroup };
}

function activeDetector(detector) {
  return detector?.rerank && !isRerankReady()
    ? { ...detector, rerank: undefined }
    : detector;
}

function detectPromptLanguage(promptText) {
  if (/[\u4e00-\u9fff]/.test(promptText)) return 'zh';
  if (/[\u3040-\u30ff]/.test(promptText)) return 'ja';
  if (/[\uac00-\ud7af]/.test(promptText)) return 'ko';
  if (/[\u0400-\u04ff]/.test(promptText)) return 'ru';
  if (/[àâçéèêëîïôùûüœ]|entiers compris/i.test(promptText)) return 'fr';
  if (/[áéíóúñ¡¿]|números enteros/i.test(promptText)) return 'es';
  if (/[äöüß]|ganze Zahlen/i.test(promptText)) return 'de';
  return 'en';
}

export class ModelDialEngine {
  constructor() {
    this.loaded = false;
    this.origin = 'bundled';
    this.detector = null;
    this.detectorSha256 = null;
    this.primary = null;
    this.supplemental = null;
    this.rulesV2 = null;
    this.originalRules = null;
    this.updatedAt = null;
    this.mergedMaps = { groups: [], memberToGroup: new Map(), idToGroup: new Map() };
    this.modelLookup = new Map();
  }

  async init({ dataDir = null } = {}) {
    await prepareRerank();
    const assets = loadBankSourceFiles('modeldial', dataDir);
    this.origin = assets.origin;
    this.detector = assets.detector;
    this.detectorSha256 = assets.detectorSha256;
    this.primary = assets.primary;
    this.supplemental = assets.supplemental;
    this.rulesV2 = assets.rulesV2;
    this.updatedAt = assets.updatedAt;
    try {
      this.originalRules = JSON.parse(
        fs.readFileSync(path.join(VENDOR_DATA_DIR, 'modeldial-original-rules.json'), 'utf8'),
      );
    } catch {
      this.originalRules = null;
    }

    this.mergedMaps = buildMergedGroupMaps(this.rulesV2);
    this.modelLookup = new Map();
    for (const m of this.primary.models) {
      this.modelLookup.set(m.id, m.id);
      this.modelLookup.set(vendorNormalizeModelId(m.id), m.id);
    }
    for (const [k, g] of this.mergedMaps.memberToGroup.entries()) {
      this.modelLookup.set(k, g.id);
    }
    this.loaded = true;
    return this.getMeta();
  }

  canonical(modelId) {
    if (!modelId) return '';
    const direct = this.mergedMaps.memberToGroup.get(modelId);
    if (direct) return direct.id;
    const norm = vendorNormalizeModelId(modelId);
    const viaNorm = this.mergedMaps.memberToGroup.get(norm);
    if (viaNorm) return viaNorm.id;
    return this.modelLookup.get(modelId) || this.modelLookup.get(norm) || modelId;
  }

  getMergedGroup(modelId) {
    if (!modelId) return null;
    return (
      this.mergedMaps.memberToGroup.get(modelId) ||
      this.mergedMaps.memberToGroup.get(vendorNormalizeModelId(modelId)) ||
      this.mergedMaps.idToGroup.get(modelId) ||
      null
    );
  }

  label(modelId) {
    const canon = this.canonical(modelId);
    const group = this.mergedMaps.idToGroup.get(canon);
    return group ? group.label : canon;
  }

  resolveModelId(rawId, endpoint = '') {
    if (!rawId) return null;
    const direct = this.modelLookup.get(rawId);
    if (direct) return direct;
    const norm = vendorNormalizeModelId(rawId);
    if (this.modelLookup.has(norm)) return this.modelLookup.get(norm);
    const choices = [
      ...this.primary.models.map((m) => m.id),
      ...this.mergedMaps.groups.flatMap((g) => g.members),
    ];
    const suggested = suggestReference(rawId, choices, endpoint);
    return suggested ? this.canonical(suggested) : null;
  }

  getModels() {
    return (this.primary?.models || []).map((m) => ({
      id: m.id,
      displayName: m.display_name || m.id,
      family: m.family || 'other',
      familyName: m.family_name || m.family || 'Other',
      responseCount: m.response_count || 0,
      mergedGroup: this.getMergedGroup(m.id),
    }));
  }

  getMeta() {
    return {
      name: 'modeldial',
      label: 'ModelDial',
      source: this.origin === 'bundled' ? 'bundled' : 'cached',
      builtAt: this.primary?.built_at || null,
      version: this.rulesV2?.version || 'v2',
      sha256: this.detectorSha256,
      modelCount: this.primary?.models?.length || 0,
      supplementalModelCount: this.supplemental?.models?.length || 0,
      mergedGroups: this.mergedMaps.groups,
      rerankReady: isRerankReady(),
      updatedAt: this.updatedAt,
    };
  }

  getAdaptivePrompt(round = 1) {
    const questions = this.rulesV2?.questions || [];
    const q = questions[Math.min(round - 1, questions.length - 1)] || {
      id: round === 1 ? 'quick128' : 'repeat128',
      expected_count: 128,
      prompt: DEFAULT_ADAPTIVE_PROMPT,
    };
    return {
      round,
      id: q.id || (round === 1 ? 'quick128' : 'repeat128'),
      language: 'en',
      expectedCount: Number(q.expected_count || 128),
      range: [1, 355],
      minimumNumbers: Number(this.rulesV2?.minimum_numbers || 80),
      prompt: q.prompt,
    };
  }

  async generateChallenges({ protocol = 'adaptive128', rounds, seed, languages } = {}) {
    if (protocol === 'adaptive128') {
      const count = Math.max(1, Math.min(2, Number(rounds || 1)));
      const prompts = [];
      for (let r = 1; r <= count; r += 1) {
        prompts.push(this.getAdaptivePrompt(r));
      }
      return {
        challengeSetId: `md-a128-${crypto.randomUUID().slice(0, 8)}`,
        protocol: 'adaptive128',
        seed: null,
        challengeHash: null,
        prompts,
        followUpPrompt: this.getAdaptivePrompt(2),
      };
    }

    // 8-language ModelDial multilingual protocol
    const count = Math.max(1, Math.min(3, Number(rounds || 3)));
    let challengeObj;
    let challengeHash = null;
    let rawQuestions = [];

    if (Array.isArray(languages) && languages.length > 0) {
      const allLangs = createChallengeGenerator(crypto, EXTRA_LANGUAGES).languages;
      const filtered = {};
      for (const lang of languages) {
        if (allLangs[lang]) filtered[lang] = allLangs[lang];
      }
      if (Object.keys(filtered).length > 0) {
        const subsetGen = createChallengeGenerator(crypto, {});
        // Build prompts explicitly using only requested language templates
        const availCounts = Array.from({ length: 41 }, (_, i) => 292 + i);
        const langKeys = Object.keys(filtered);
        const pick = (arr) => arr[crypto.randomInt(0, arr.length)];
        for (let i = 0; i < count; i += 1) {
          const langCode = langKeys[i % langKeys.length];
          const tpl = filtered[langCode];
          const idx = crypto.randomInt(0, availCounts.length);
          const expectedCount = availCounts.splice(idx, 1)[0];
          const prompt = [
            pick(tpl.openings),
            tpl.request(pick(tpl.actions), expectedCount),
            tpl.rules,
            pick(tpl.endings),
            pick(tpl.separators),
            tpl.start,
          ].join(tpl.space);
          rawQuestions.push({
            id: `probe-${i + 1}-${crypto.randomUUID()}`,
            expected_count: expectedCount,
            language: langCode,
            prompt,
          });
        }
        challengeObj = null;
        void subsetGen;
      }
    }

    if (!rawQuestions.length) {
      const ch = seed ? { schema: 'modeldial-lm-challenge-set-v2', seed } : newChallenge();
      const set = await generateChallengeSet(ch);
      challengeObj = set.challenge;
      challengeHash = set.challengeHash;
      rawQuestions = set.questions.slice(0, count).map((q) => ({
        ...q,
        language: detectPromptLanguage(q.prompt),
      }));
    }

    return {
      challengeSetId: `md-ml-${crypto.randomUUID().slice(0, 8)}`,
      protocol: 'multilingual3',
      seed: challengeObj?.seed || null,
      challengeHash,
      prompts: rawQuestions.map((q, idx) => ({
        round: idx + 1,
        id: q.id,
        language: q.language || detectPromptLanguage(q.prompt),
        expectedCount: Number(q.expected_count),
        range: [1, 355],
        minimumNumbers: Math.max(80, Math.ceil(Number(q.expected_count) * 0.55)),
        prompt: q.prompt,
      })),
      followUpPrompt: null,
    };
  }

  score(outputs, { protocol = 'adaptive128', expectedModel = '', endpoint = '' } = {}) {
    if (!this.loaded) throw new Error('ModelDialEngine not initialized.');
    const canonicalFn = (m) => this.canonical(m);
    const resolvedRef = this.resolveModelId(expectedModel, endpoint);

    const isAdaptive = protocol === 'adaptive128';
    const maxReplies = isAdaptive ? 2 : 3;
    const sliced = outputs.slice(0, maxReplies).map((o) => {
      const expectedCount = Number(o.expectedCount ?? o.expected_count ?? (isAdaptive ? 128 : 300));
      const text = String(o.text || '').slice(0, MAX_TEXT);
      return { text, expected_count: expectedCount };
    });

    const minFloor = Number(this.rulesV2?.minimum_numbers || 80);
    const diagnostics = sliced.map((o) => {
      const parsedNums = parseNumbers(o.text);
      const parsed = parsedNums.length;
      const expected = isAdaptive ? 128 : o.expected_count;
      const minimum = isAdaptive ? minFloor : Math.max(80, Math.ceil(expected * 0.55));
      const accepted = parsed >= minimum;
      return {
        parsed,
        expected,
        minimum,
        accepted,
        used: accepted ? Math.min(parsed, expected) : 0,
        extra: Math.max(0, parsed - expected),
        numbers: parsedNums,
      };
    });

    const prepared = sliced.map((o, i) => {
      const d = diagnostics[i];
      if (!d.accepted) return { text: '', expected_count: d.expected };
      return {
        text: d.extra > 0 ? d.numbers.slice(0, d.expected).join(', ') : o.text,
        expected_count: d.expected,
      };
    });

    const det = activeDetector(this.detector);
    const first = analyzeSharedOutputs(prepared, this.primary, det, { allowPartial: true });
    let second = { results: [] };
    if (diagnostics.some((d) => d.accepted) && this.supplemental) {
      try {
        second = analyzeSupplementalV1(sliced, this.supplemental);
      } catch {
        second = { results: [] };
      }
    }

    const rawTop3 = (first.results || []).slice(0, 3);
    const primary = rawTop3.map((r) => canonicalFn(r.model));
    const supplemental = (second.results || []).slice(0, 3).map((r) => canonicalFn(r.model));
    const secondaryIds = (this.supplemental?.models || []).map((m) => canonicalFn(m.id));
    const covered = primary.length > 0 && secondaryIds.includes(primary[0]);
    const margin =
      Array.isArray(first.results) && first.results.length >= 2 && Number.isFinite(first.results[0].score) && Number.isFinite(first.results[1].score)
        ? Number((first.results[0].score - first.results[1].score).toFixed(4))
        : null;

    const marginBelow = Number(this.rulesV2?.followup?.margin_below ?? 0.5);
    let followup;
    if (isAdaptive) {
      if (sliced.length >= 2) {
        followup = { recommended: false, reasons: [], stopped: 'two-reply-limit' };
      } else {
        const reasons = [];
        if (!primary.length) reasons.push('insufficient');
        if (primary.length && margin !== null && margin < marginBelow) reasons.push('narrow-margin');
        if (primary.length && covered && supplemental.length && primary[0] !== supplemental[0]) {
          reasons.push('shared-reference-disagreement');
        }
        followup = { recommended: reasons.length > 0, reasons };
      }
    } else {
      followup = {
        recommended: sliced.length < 3,
        reasons: sliced.length < 3 ? ['multilingual-incomplete'] : [],
        ...(sliced.length >= 3 ? { stopped: 'multilingual-three-replies' } : {}),
      };
    }

    const decision = first.decision === 'not_model'
      ? 'not_model'
      : primary.length
        ? 'candidates'
        : 'insufficient';

    const alignment = compareForDisplay({ primary }, resolvedRef, canonicalFn);
    const uncertaintyPair = unresolvedCandidates({ primary });

    return {
      available: true,
      engine: 'modeldial',
      protocol: isAdaptive ? ADAPTIVE128_PROTOCOL : MULTILINGUAL_PROTOCOL,
      decision,
      primaryDecision: first.decision || 'scored',
      primary,
      primaryLabels: primary.map((m) => this.label(m)),
      supplemental,
      top3: rawTop3.map((r, idx) => ({
        rank: idx + 1,
        model: canonicalFn(r.model),
        label: this.label(r.model),
        rawModel: r.model,
        score: Number.isFinite(r.score) ? Number(r.score.toFixed(4)) : null,
      })),
      margin,
      alignment,
      expectedResolved: resolvedRef,
      mergedGroup: resolvedRef ? this.getMergedGroup(resolvedRef) : (primary[0] ? this.getMergedGroup(primary[0]) : null),
      uncertaintyPair,
      coverage: {
        status: !primary.length ? 'not-ranked' : covered ? 'shared-reference' : 'not-enrolled',
        missingPrimary: primary.filter((m) => !secondaryIds.includes(m)),
      },
      followup,
      usedOutputs: first.used_outputs || 0,
      sequenceShape: first.sequence || null,
      diagnostics: diagnostics.map(({ numbers, ...rest }) => rest),
    };
  }
}
