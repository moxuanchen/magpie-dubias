import { normalizeModelId } from '../../vendor/code/modeldial-alignment.mjs';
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

function engineLabel(code) {
  if (code === 'MD') return 'ModelDial';
  if (code === 'DB') return 'Dubias';
  if (code === 'MT') return 'ModelTrace';
  return code;
}

/**
 * Synthesizes a cross-engine verdict from any combination of ModelDial, Dubias, ModelTrace, and optional Tokenizer Probe.
 */
export function synthesizeEnsemble({
  engineMode = 'ensemble',
  protocol = 'adaptive128',
  expectedResolution,
  modeldial = null,
  dubias = null,
  modeltrace = null,
  tokenizer = null,
  mergedGroups = [],
} = {}) {
  const detailsZh = [];
  const enginesRun = [];
  if (modeldial?.available) enginesRun.push('MD');
  if (dubias?.available) enginesRun.push('DB');
  if (modeltrace?.available) enginesRun.push('MT');

  const expected = expectedResolution?.expected || null;
  const rawExpected = expectedResolution?.raw || '';
  const hasExpected = Boolean(String(rawExpected || '').trim());
  const expectedIsLuna = Boolean(expectedResolution?.isLunaFamily || isLunaModelId(expected || rawExpected));

  // Extract normalized top-1 predictions and expected ranks from each ran engine
  const mdValid = Boolean(modeldial?.available && modeldial.decision === 'candidates' && modeldial.primary?.length);
  const dbValid = Boolean(dubias?.available && ['scored', 'partial'].includes(dubias.decision) && dubias.top5?.length);
  const mtValid = Boolean(modeltrace?.available && ['accept', 'reject'].includes(modeltrace.decision) && modeltrace.top5?.length);

  const mdNotModel = modeldial?.decision === 'not_model';
  const dbNotModel = dubias?.decision === 'not_model';

  const mdTop = mdValid ? modeldial.primary[0] : null;
  const dbTop = dbValid ? dubias.prediction : null;
  const mtTop = mtValid ? (modeltrace.acceptedModel || modeltrace.prediction) : null;

  const mdRank = mdValid && expected
    ? (() => {
        const idx = modeldial.primary.findIndex((m) => sameIdentity(m, expected, mergedGroups));
        return idx >= 0 ? idx + 1 : null;
      })()
    : null;
  const dbRank = dbValid && expected
    ? (dubias.expectedRank ?? (() => {
        const idx = dubias.top5.findIndex((r) => sameIdentity(r.model, expected, mergedGroups));
        return idx >= 0 ? idx + 1 : null;
      })())
    : null;
  const mtRank = mtValid && expected
    ? (modeltrace.expectedRank ?? (() => {
        const idx = modeltrace.top5.findIndex((r) => sameIdentity(r.model, expected, mergedGroups));
        return idx >= 0 ? idx + 1 : null;
      })())
    : null;

  const expectedRank = { modeldial: mdRank, dubias: dbRank, modeltrace: mtRank };

  // Compute cross-engine agreement among engines that actually produced a top prediction
  const activeTops = [];
  if (mdTop) activeTops.push({ code: 'MD', model: mdTop, key: canonicalKey(mdTop, mergedGroups) });
  if (dbTop) activeTops.push({ code: 'DB', model: dbTop, key: canonicalKey(dbTop, mergedGroups) });
  if (mtTop) activeTops.push({ code: 'MT', model: mtTop, key: canonicalKey(mtTop, mergedGroups) });

  let agreementRate = null;
  let enginesAgreed = false;
  let consensusTop = null;
  if (activeTops.length >= 2) {
    const freq = new Map();
    for (const item of activeTops) {
      const entry = freq.get(item.key) || { count: 0, model: item.model, codes: [] };
      entry.count += 1;
      entry.codes.push(item.code);
      freq.set(item.key, entry);
    }
    const sorted = [...freq.values()].sort((a, b) => b.count - a.count);
    agreementRate = Number((sorted[0].count / activeTops.length).toFixed(4));
    enginesAgreed = sorted[0].count === activeTops.length;
    consensusTop = sorted[0].model;
  } else if (activeTops.length === 1) {
    consensusTop = activeTops[0].model;
    enginesAgreed = true;
  }

  // Build per-engine Chinese diagnostic lines
  if (modeldial?.available) {
    if (mdValid) {
      const mStr = modeldial.margin != null ? `，差值 ${modeldial.margin.toFixed(2)}` : '';
      detailsZh.push(`ModelDial Top-3：${modeldial.primaryLabels.join(' > ')}${mStr}`);
    } else if (mdNotModel) {
      detailsZh.push('ModelDial：序列形态异常（不像语言模型自然生成）。');
    } else {
      detailsZh.push('ModelDial：有效整数不足，未能生成排名。');
    }
  }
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
  if (modeltrace?.available) {
    if (mtValid) {
      const p1Str = formatPct(modeltrace.probability);
      const uStr = formatPct(modeltrace.unknownProbability);
      if (modeltrace.decision === 'accept') {
        detailsZh.push(`ModelTrace 归因通过：${modeltrace.acceptedModelName || modeltrace.acceptedModel}（概率 ${p1Str}，未知 ${uStr}）`);
      } else {
        detailsZh.push(`ModelTrace 拒判暂不归因：首位 ${modeltrace.predictionName || modeltrace.prediction}（${p1Str}，未知 ${uStr}；${modeltrace.rejectReasonZh || modeltrace.rejectReason}）`);
      }
    } else {
      detailsZh.push('ModelTrace：有效整数不足，暂不可评分。');
    }
  }
  if (tokenizer?.available && tokenizer.answered > 0) {
    detailsZh.push(tokenizer.summaryZh);
  }

  const baseMeta = {
    topModel: consensusTop,
    topModelLabel: consensusTop || null,
    expectedRank,
    enginesRun,
    enginesSupportingExpected: [],
    enginesAgreed,
    agreementRate,
    lunaSuspected: false,
    lunaSignals: [],
    openSetRejected: Boolean(modeltrace?.available && modeltrace.decision === 'reject'),
    mergedGroupMatched: false,
    ambiguityPair: modeldial?.uncertaintyPair || [],
    detailsZh,
  };

  // 1. Sequence failed / no usable replies across all ran engines
  if (!mdValid && !dbValid && !mtValid) {
    const notModel = mdNotModel || dbNotModel;
    const reason = notModel ? 'sequence_not_model_like' : 'no_valid_replies';
    const summaryZh = notModel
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

  // 2. Expected model provided, but unsupported by every active engine in this run
  if (hasExpected) {
    const supportedByActive =
      (modeldial?.available && Boolean(expectedResolution?.engineIds?.modeldial)) ||
      (dubias?.available && Boolean(expectedResolution?.engineIds?.dubias)) ||
      (modeltrace?.available && Boolean(expectedResolution?.engineIds?.modeltrace));

    if (!supportedByActive) {
      const otherEngines = expectedResolution?.engines || [];
      const hint = otherEngines.length
        ? `未收录 · 当前引擎不含 ${rawExpected}（${otherEngines.map(engineLabel).join('/')} 已收录）`
        : `未收录 · ${rawExpected}（最接近 ${consensusTop || '未知'}）`;
      return {
        ...baseMeta,
        verdict: 'unsupported',
        reason: 'model_not_in_bank',
        confidence: 'none',
        summaryZh: hint,
      };
    }
  }

  // 3. Blind mode (no expected model provided — e.g. manual blind test)
  if (!hasExpected) {
    const mtAccepted = modeltrace?.decision === 'accept';
    const strongConsensus =
      (activeTops.length >= 2 && agreementRate >= 0.66) ||
      mtAccepted ||
      (activeTops.length === 1 && (modeldial?.margin == null || modeldial.margin >= 0.5) && (dubias?.margin == null || dubias.margin >= 0.5));

    if (strongConsensus && consensusTop) {
      return {
        ...baseMeta,
        verdict: 'match',
        reason: 'blind_identified',
        confidence: enginesAgreed && (mtAccepted || activeTops.length >= 2) ? 'high' : 'medium',
        summaryZh: `识别为 ${consensusTop}${activeTops.length >= 2 ? `（${Math.round(agreementRate * 100)}% 引擎一致）` : ''}`,
      };
    }
    return {
      ...baseMeta,
      verdict: 'review',
      reason: 'blind_uncertain',
      confidence: 'low',
      summaryZh: `待复核 · 倾向 ${consensusTop || '未知'}（置信不足，建议 3 轮复测）`,
    };
  }

  // 4. Expected model is known & supported by at least one active engine
  const supporting = [];
  let mergedGroupMatched = false;
  if (mdValid && sameIdentity(mdTop, expected, mergedGroups)) {
    supporting.push('MD');
    if (isMergedMatch(mdTop, expected, mergedGroups)) mergedGroupMatched = true;
  }
  if (dbValid && sameIdentity(dbTop, expected, mergedGroups)) {
    supporting.push('DB');
    if (isMergedMatch(dbTop, expected, mergedGroups)) mergedGroupMatched = true;
  }
  if (mtValid && sameIdentity(mtTop, expected, mergedGroups) && (modeltrace.decision === 'accept' || mtRank === 1)) {
    supporting.push('MT');
    if (isMergedMatch(mtTop, expected, mergedGroups)) mergedGroupMatched = true;
  }

  // Track Luna downgrade signals (only when expected itself is NOT a luna model)
  const lunaSignals = [];
  if (!expectedIsLuna) {
    if (mdValid && isLunaModelId(mdTop)) lunaSignals.push(`ModelDial 首选 ${mdTop}`);
    if (dbValid && isLunaModelId(dbTop)) lunaSignals.push(`Dubias 首选 ${dbTop}`);
    if (mtValid && isLunaModelId(mtTop) && (modeltrace.decision === 'accept' || (modeltrace.probability ?? 0) >= 0.35)) {
      lunaSignals.push(`ModelTrace 指向 ${mtTop}（${formatPct(modeltrace.probability)}）`);
    }
  }

  const tokenizerInconsistent = tokenizer?.available && tokenizer.claim?.status === 'inconsistent';
  const tokenizerConsistent = tokenizer?.available && tokenizer.claim?.status === 'consistent';

  // Count engines that cover `expected` AND produced a valid ranking
  const coveringActive = [];
  if (mdValid && expectedResolution?.engineIds?.modeldial) coveringActive.push('MD');
  if (dbValid && expectedResolution?.engineIds?.dubias) coveringActive.push('DB');
  if (mtValid && expectedResolution?.engineIds?.modeltrace) coveringActive.push('MT');

  const mtAcceptsExpected = Boolean(mtValid && modeltrace.decision === 'accept' && sameIdentity(modeltrace.acceptedModel, expected, mergedGroups));
  const mtAcceptsOther = Boolean(mtValid && modeltrace.decision === 'accept' && !sameIdentity(modeltrace.acceptedModel, expected, mergedGroups));
  const mtAcceptsLuna = Boolean(!expectedIsLuna && mtValid && modeltrace.decision === 'accept' && isLunaModelId(modeltrace.acceptedModel));

  const mdExpectedInTop3 = mdRank !== null && mdRank <= 3;
  const dbExpectedInTop3 = dbRank !== null && dbRank <= 3;
  const mtExpectedInTop3 = mtRank !== null && mtRank <= 3;
  const expectedInAnyTop3 = mdExpectedInTop3 || dbExpectedInTop3 || mtExpectedInTop3;

  // 4a. LUNA downgrade detection
  const lunaStrong =
    !expectedIsLuna &&
    !mtAcceptsExpected &&
    (mtAcceptsLuna ||
      (lunaSignals.length >= Math.max(1, Math.ceil(activeTops.length / 2)) && supporting.length === 0));

  if (lunaStrong) {
    const lunaTarget = (mtAcceptsLuna && modeltrace.acceptedModel) || (mdValid && isLunaModelId(mdTop) && mdTop) || (dbValid && isLunaModelId(dbTop) && dbTop) || 'gpt-6-luna';
    return {
      ...baseMeta,
      topModel: lunaTarget,
      topModelLabel: lunaTarget,
      enginesSupportingExpected: supporting,
      lunaSuspected: true,
      lunaSignals,
      mergedGroupMatched,
      verdict: 'luna',
      reason: 'luna_downgrade_detected',
      confidence: lunaSignals.length >= 2 || mtAcceptsLuna ? 'high' : 'medium',
      summaryZh: `疑似 Luna 降智 → ${lunaTarget}（预期 ${expected}）`,
    };
  }

  // 4b. Known ModelDial unresolved pair (e.g. gemini-4-carbon / gemini-4-argon)
  if (
    modeldial?.uncertaintyPair?.length &&
    modeldial.uncertaintyPair.some((id) => sameIdentity(id, expected, mergedGroups)) &&
    !mtAcceptsOther &&
    !tokenizerInconsistent
  ) {
    return {
      ...baseMeta,
      enginesSupportingExpected: supporting,
      mergedGroupMatched,
      verdict: 'close',
      reason: 'known_ambiguous_pair',
      confidence: 'medium',
      summaryZh: `相近 · ${modeldial.uncertaintyPair.join(' / ')} 难以单凭指纹区分`,
    };
  }

  // 4c. MATCH — strong agreement supporting expected
  const primaryAgreeExpected =
    (coveringActive.length > 0 && supporting.length === coveringActive.length && (!mtValid || modeltrace.decision === 'accept' || mtRank === 1)) ||
    (mtAcceptsExpected && (mdExpectedInTop3 || dbExpectedInTop3 || coveringActive.length === 1)) ||
    (supporting.includes('MD') && supporting.includes('DB') && (!mtValid || !mtAcceptsOther) && (mtRank == null || mtRank <= 2 || modeltrace.shortSequenceMode));

  if (primaryAgreeExpected && !tokenizerInconsistent) {
    const mergedNote = mergedGroupMatched ? ' · 合并组' : '';
    const tokNote = tokenizerConsistent ? ' · 词表一致' : '';
    const confidence =
      (mtAcceptsExpected || (supporting.length >= 2 && (modeldial?.margin == null || modeldial.margin >= 0.4)))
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
      summaryZh: `一致 · ${expected}${mergedNote}（${supporting.join('+')} 首位${tokNote}）`,
    };
  }

  // Special case: fingerprint matched expected, EXCEPT tokenizer probe explicitly contradicted!
  if (primaryAgreeExpected && tokenizerInconsistent) {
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

  // 4d. MISMATCH — clear evidence pointing to a different model
  const nonExpectedCount = activeTops.filter((t) => !sameIdentity(t.model, expected, mergedGroups)).length;
  const consensusIsOther = Boolean(consensusTop && !sameIdentity(consensusTop, expected, mergedGroups));
  const strongPrimaryMargin =
    (mdValid && modeldial.margin != null && modeldial.margin >= 0.5) ||
    (dbValid && dubias.margin != null && dubias.margin >= 0.5);

  const decisiveMismatch =
    (mtAcceptsOther && nonExpectedCount >= Math.max(1, Math.ceil(activeTops.length / 2))) ||
    (consensusIsOther && activeTops.length >= 2 && agreementRate >= 0.66 && !expectedInAnyTop3) ||
    (consensusIsOther && activeTops.length >= 2 && enginesAgreed && strongPrimaryMargin && (!sameFamily(consensusTop, expected) || mtAcceptsOther)) ||
    (consensusIsOther && tokenizerInconsistent && supporting.length === 0) ||
    (activeTops.length === 1 && consensusIsOther && !expectedInAnyTop3 && (mtAcceptsOther || strongPrimaryMargin));

  if (decisiveMismatch) {
    const extraTags = [];
    if (mtAcceptsOther) extraTags.push(`MT ${formatPct(modeltrace.probability)}`);
    if (tokenizerInconsistent) extraTags.push('词表不符');
    const suffix = extraTags.length ? `（${extraTags.join(' · ')}）` : '';
    return {
      ...baseMeta,
      enginesSupportingExpected: supporting,
      mergedGroupMatched,
      verdict: 'mismatch',
      reason: mtAcceptsOther ? 'accepted_different_model' : 'cross_engine_mismatch',
      confidence: mtAcceptsOther || (enginesAgreed && activeTops.length >= 2) || tokenizerInconsistent ? 'high' : 'medium',
      summaryZh: `不符 → ${consensusTop}${suffix}`,
    };
  }

  // 4e. CLOSE — expected is competitive (top-3 or adjacent same-family variant), no decisive mismatch
  const adjacentSameFamily = Boolean(consensusTop && sameFamily(consensusTop, expected));
  if (
    (expectedInAnyTop3 && !mtAcceptsOther && !tokenizerInconsistent) ||
    (supporting.length >= 1 && adjacentSameFamily && !tokenizerInconsistent)
  ) {
    const rankParts = [];
    if (mdRank) rankParts.push(`MD#${mdRank}`);
    if (dbRank) rankParts.push(`DB#${dbRank}`);
    if (mtRank) rankParts.push(`MT#${mtRank}`);
    return {
      ...baseMeta,
      enginesSupportingExpected: supporting,
      mergedGroupMatched,
      verdict: 'close',
      reason: adjacentSameFamily ? 'adjacent_variant_close' : 'expected_in_top3',
      confidence: 'medium',
      summaryZh: `相近 · 首位 ${consensusTop}（预期 ${rankParts.join('/')}）`,
    };
  }

  // 4f. REVIEW — open-set rejection, narrow margin, or unresolved cross-engine disagreement
  const reviewReasons = [];
  if (modeltrace?.available && modeltrace.decision === 'reject') {
    reviewReasons.push('开集拒判');
  }
  if (activeTops.length >= 2 && !enginesAgreed) {
    reviewReasons.push('引擎分歧');
  }
  if (!reviewReasons.length) {
    reviewReasons.push('区分度不足');
  }

  return {
    ...baseMeta,
    enginesSupportingExpected: supporting,
    mergedGroupMatched,
    verdict: 'review',
    reason: modeltrace?.decision === 'reject' ? 'open_set_rejected' : 'inconclusive_review',
    confidence: 'low',
    summaryZh: `待复核 · ${reviewReasons.join('/')}（首位 ${consensusTop || '未知'}）`,
  };
}
