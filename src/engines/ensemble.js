import { normalizeModelId } from './dubias.js';
import { inferFamilyFromModelId } from './updater.js';

export const VERDICTS = Object.freeze([
  'match',
  'close',
  'luna',
  'mismatch',
  'review',
  'unsupported',
  'failed',
]);

export function isLunaModelId(modelId) {
  return /(?:^|[-_./])luna(?:$|[-_./\d])/i.test(String(modelId || ''));
}

function canonicalKey(modelId, mergedGroups = []) {
  if (!modelId) return '';
  const norm = normalizeModelId(modelId);
  for (const g of mergedGroups) {
    if (normalizeModelId(g.id) === norm || (g.members || []).some((m) => normalizeModelId(m) === norm)) {
      return normalizeModelId(g.id);
    }
  }
  return norm;
}

function sameIdentity(a, b, mergedGroups = []) {
  if (!a || !b) return false;
  const na = normalizeModelId(a);
  const nb = normalizeModelId(b);
  if (na === nb) return true;
  return canonicalKey(a, mergedGroups) === canonicalKey(b, mergedGroups);
}

function isMergedMatch(a, b, mergedGroups = []) {
  if (!a || !b) return false;
  const na = normalizeModelId(a);
  const nb = normalizeModelId(b);
  if (na === nb) return false;
  return canonicalKey(a, mergedGroups) === canonicalKey(b, mergedGroups);
}

function sameFamily(a, b) {
  if (!a || !b) return false;
  return inferFamilyFromModelId(a).family === inferFamilyFromModelId(b).family;
}

function formatPct(value) {
  return typeof value === 'number' && Number.isFinite(value) ? `${(value * 100).toFixed(1)}%` : '—';
}

/**
 * Synthesizes a verdict solely from Dubias (shared-detector-v2 + optional WASM rerank)
 * and optional Bayesian Tokenizer Probe observations.
 */
export function synthesizeEnsemble({
  expectedResolution,
  dubias = null,
  tokenizer = null,
  mergedGroups = [],
} = {}) {
  const detailsZh = [];
  const enginesRun = dubias?.available ? ['DB'] : [];

  const expected = expectedResolution?.expected || null;
  const rawExpected = expectedResolution?.raw || '';
  const hasExpected = Boolean(String(rawExpected || '').trim());
  const expectedIsLuna = Boolean(expectedResolution?.isLunaFamily || isLunaModelId(expected || rawExpected));

  const dbValid = Boolean(dubias?.available && ['scored', 'partial'].includes(dubias.decision) && dubias.top5?.length);
  const dbNotModel = dubias?.decision === 'not_model';
  const dbTop = dbValid ? dubias.prediction : null;

  const dbRank = dbValid && expected
    ? (dubias.expectedRank ?? (() => {
        const idx = dubias.top5.findIndex((r) => sameIdentity(r.model, expected, mergedGroups));
        return idx >= 0 ? idx + 1 : null;
      })())
    : null;

  const expectedRank = { dubias: dbRank };

  if (dubias?.available) {
    if (dbValid) {
      const pStr = dubias.probability != null ? `（闭集概率 ${formatPct(dubias.probability)}）` : '（部分样本排名）';
      const rw = dubias.rerankUsed ? ' · WASM 重排' : '';
      detailsZh.push(`Dubias 首选：${dubias.predictionName || dubias.prediction}${pStr}${rw}`);
    } else if (dbNotModel) {
      detailsZh.push('Dubias：序列形态不像语言模型输出。');
    } else {
      detailsZh.push('Dubias：有效样本不足，暂不可评分。');
    }
  }
  if (tokenizer?.available && tokenizer.answered > 0) {
    detailsZh.push(tokenizer.summaryZh);
  }

  const baseMeta = {
    topModel: dbTop,
    topModelLabel: dbTop || null,
    expectedRank,
    enginesRun,
    enginesSupportingExpected: [],
    enginesAgreed: true,
    agreementRate: null,
    lunaSuspected: false,
    lunaSignals: [],
    openSetRejected: false,
    mergedGroupMatched: false,
    ambiguityPair: [],
    detailsZh,
  };

  // 1. Sequence failed / not model-like / insufficient valid numbers
  if (!dbValid) {
    const reason = dbNotModel ? 'sequence_not_model_like' : 'no_valid_replies';
    const summaryZh = dbNotModel
      ? '失败 · 序列形态异常（疑似规律或脚本生成）'
      : '失败 · 有效整数不足（每轮需 ≥ 80 个）';
    return {
      ...baseMeta,
      verdict: 'failed',
      reason,
      confidence: 'none',
      summaryZh,
    };
  }

  // 2. Expected model provided, but unsupported by Dubias bank
  if (hasExpected && !expectedResolution?.engineIds?.dubias) {
    return {
      ...baseMeta,
      verdict: 'unsupported',
      reason: 'model_not_in_bank',
      confidence: 'none',
      summaryZh: `未收录 · ${rawExpected}（最接近 ${dbTop || '未知'}）`,
    };
  }

  // 3. Blind mode (no expected model provided — e.g. manual blind test)
  if (!hasExpected) {
    const strongBlind =
      dubias.margin == null ||
      dubias.margin >= 0.5 ||
      (dubias.probability ?? 0) >= 0.55;
    if (strongBlind && dbTop) {
      return {
        ...baseMeta,
        verdict: 'match',
        reason: 'blind_identified',
        confidence: (dubias.probability ?? 0) >= 0.55 || (dubias.margin ?? 0) >= 0.5 ? 'high' : 'medium',
        summaryZh: `识别为 ${dbTop}`,
      };
    }
    return {
      ...baseMeta,
      verdict: 'review',
      reason: 'blind_uncertain',
      confidence: 'low',
      summaryZh: `待复核 · 倾向 ${dbTop || '未知'}（置信不足，建议复测）`,
    };
  }

  // 4. Known expected model supported by Dubias
  const tokenizerInconsistent = tokenizer?.available && tokenizer.claim?.status === 'inconsistent';
  const tokenizerConsistent = tokenizer?.available && tokenizer.claim?.status === 'consistent';
  const matchesExpected = sameIdentity(dbTop, expected, mergedGroups);
  const mergedGroupMatched = isMergedMatch(dbTop, expected, mergedGroups);
  const supporting = matchesExpected ? ['DB'] : [];
  const expectedInTop3 = dbRank !== null && dbRank <= 3;
  const strongMargin =
    (dubias.margin != null && dubias.margin >= 0.5) ||
    (dubias.probability != null && dubias.probability >= 0.65);

  // 4a. LUNA downgrade detection
  if (!expectedIsLuna && isLunaModelId(dbTop) && !matchesExpected) {
    return {
      ...baseMeta,
      topModel: dbTop,
      topModelLabel: dbTop,
      enginesSupportingExpected: supporting,
      lunaSuspected: true,
      lunaSignals: [`Dubias 首选 ${dbTop}`],
      mergedGroupMatched,
      verdict: 'luna',
      reason: 'luna_downgrade_detected',
      confidence: strongMargin ? 'high' : 'medium',
      summaryZh: `疑似 Luna 降智 → ${dbTop}（预期 ${expected}）`,
    };
  }

  // 4b. MATCH
  if (matchesExpected) {
    if (tokenizerInconsistent) {
      return {
        ...baseMeta,
        enginesSupportingExpected: supporting,
        mergedGroupMatched,
        verdict: 'review',
        reason: 'tokenizer_contradiction',
        confidence: 'low',
        summaryZh: `待复核 · 指纹偏 ${expected}，但词表不符（${tokenizer.topClass?.labName || '未知'}）`,
      };
    }
    const mergedNote = mergedGroupMatched ? ' · 合并组' : '';
    const tokNote = tokenizerConsistent ? ' · 词表一致' : '';
    const confidence =
      (dubias.probability ?? 0) >= 0.55 || (dubias.margin ?? 0) >= 0.4
        ? 'high'
        : 'medium';
    return {
      ...baseMeta,
      topModel: expected,
      topModelLabel: mergedGroupMatched ? `${expected}（合并组）` : expected,
      enginesSupportingExpected: supporting,
      mergedGroupMatched,
      verdict: 'match',
      reason: mergedGroupMatched ? 'merged_group_match' : 'engines_match',
      confidence,
      summaryZh: `一致 · ${expected}${mergedNote}（DB 首位${tokNote}）`,
    };
  }

  // 4c. MISMATCH
  const decisiveMismatch =
    (!expectedInTop3 && (strongMargin || tokenizerInconsistent)) ||
    tokenizerInconsistent ||
    (!sameFamily(dbTop, expected) && strongMargin);

  if (decisiveMismatch) {
    const suffix = tokenizerInconsistent ? '（词表不符）' : '';
    return {
      ...baseMeta,
      enginesSupportingExpected: supporting,
      mergedGroupMatched,
      verdict: 'mismatch',
      reason: 'dubias_mismatch',
      confidence: strongMargin || tokenizerInconsistent ? 'high' : 'medium',
      summaryZh: `不符 → ${dbTop}${suffix}`,
    };
  }

  // 4d. CLOSE
  const adjacentSameFamily = Boolean(dbTop && sameFamily(dbTop, expected));
  if ((expectedInTop3 || adjacentSameFamily) && !tokenizerInconsistent) {
    const rankTag = dbRank ? `（预期 DB#${dbRank}）` : '';
    return {
      ...baseMeta,
      enginesSupportingExpected: supporting,
      mergedGroupMatched,
      verdict: 'close',
      reason: expectedInTop3 ? 'expected_in_top3' : 'adjacent_variant_close',
      confidence: 'medium',
      summaryZh: `相近 · 首位 ${dbTop}${rankTag}`,
    };
  }

  // 4e. REVIEW fallback
  return {
    ...baseMeta,
    enginesSupportingExpected: supporting,
    mergedGroupMatched,
    verdict: 'review',
    reason: 'inconclusive_review',
    confidence: 'low',
    summaryZh: `待复核 · 区分度不足（首位 ${dbTop || '未知'}）`,
  };
}
