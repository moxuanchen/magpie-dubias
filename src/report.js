import { formatBeijingTime } from './cron.js';
import { STATUS_LABELS } from './store.js';

const SECRET_PATTERNS = [
  /\bsk-ant-[a-z0-9_-]{10,}\b/gi,
  /\bsk-[a-z0-9_-]{12,}\b/gi,
  /\blocal-[0-9a-f]{24,}\b/gi,
  /\bBearer\s+[a-z0-9._-]{12,}\b/gi,
  /\b(api[_-]?key|x-api-key|authorization|cookie|set-cookie)\s*[:=]\s*[^\s,;'"}\]]+/gi,
];

export function redactSecrets(input) {
  if (typeof input !== 'string' || !input) return input ?? '';
  let text = input;
  for (const pattern of SECRET_PATTERNS) {
    text = text.replace(pattern, '[REDACTED]');
  }
  return text;
}

export function maskAccountText(label, kind) {
  if (kind === 'key') return label && label.startsWith('API Key') ? label : 'API Key · ••••';
  if (typeof label !== 'string' || !label.trim()) return '未命名账号';
  const clean = redactSecrets(label.trim());
  const at = clean.indexOf('@');
  if (at > 0) {
    const user = clean.slice(0, at);
    const domain = clean.slice(at + 1);
    const u0 = Array.from(user)[0] ?? '•';
    const d0 = Array.from(domain)[0] ?? '•';
    return `${u0}••@${d0}••`;
  }
  if (clean.length <= 4) return `${clean[0]}••`;
  return `${clean.slice(0, 2)}••${clean.slice(-2)}`;
}

function rowLabel(row, maskAccounts) {
  const safe = redactSecrets(row.label ?? '');
  if (!maskAccounts) return safe;
  return maskAccountText(safe, row.kind);
}

const ANOMALY_STATUSES = new Set(['luna', 'mismatch']);
const HEALTHY_STATUSES = new Set(['match', 'close']);

function pairKey(row) {
  return JSON.stringify([row.accountId, row.model]);
}

function unwrapPrimary(value) {
  if (Array.isArray(value)) return typeof value[0] === 'string' && value[0] ? value[0] : null;
  return typeof value === 'string' && value ? value : null;
}

function topCandidateOf(row) {
  const ev = row?.evidence;
  if (!ev) return null;
  return (
    ev.ensemble?.topModel ??
    ev.ensemble?.topCandidate ??
    unwrapPrimary(ev.modeldial?.primary) ??
    ev.modeldial?.predictedModel ??
    ev.modeldial?.top3?.[0]?.model ??
    ev.dubias?.prediction ??
    ev.dubias?.top5?.[0]?.model ??
    ev.modeltrace?.acceptedModel ??
    ev.modeltrace?.prediction ??
    null
  );
}

export function computeBatchDiff(run, rows, baselineRun, baselineRows = [], { maskAccounts = false } = {}) {
  const emptyCounts = { newLuna: 0, newMismatch: 0, recovered: 0, persistentAnomaly: 0, changed: 0 };
  if (!run) {
    return { baselineRunId: null, baselineStartedAt: null, comparison: 'no_run', counts: emptyCounts, items: [] };
  }
  if (run.status !== 'completed') {
    return {
      baselineRunId: baselineRun?.id ?? null,
      baselineStartedAt: baselineRun?.startedAt ?? null,
      comparison: 'unfinished',
      counts: emptyCounts,
      items: [],
    };
  }
  if (!rows.length) {
    return {
      baselineRunId: baselineRun?.id ?? null,
      baselineStartedAt: baselineRun?.startedAt ?? null,
      comparison: 'no_targets',
      counts: emptyCounts,
      items: [],
    };
  }
  if (!baselineRun) {
    return { baselineRunId: null, baselineStartedAt: null, comparison: 'no_baseline', counts: emptyCounts, items: [] };
  }

  const prevMap = new Map(baselineRows.map(r => [pairKey(r), r]));
  const currMap = new Map(rows.map(r => [pairKey(r), r]));
  const counts = { ...emptyCounts };
  const items = [];

  for (const [key, curr] of currMap.entries()) {
    const prev = prevMap.get(key);
    if (!prev) continue;
    let kind = null;
    if (curr.status === 'luna' && prev.status !== 'luna') {
      kind = 'newLuna';
    } else if (curr.status === 'mismatch' && !ANOMALY_STATUSES.has(prev.status)) {
      kind = 'newMismatch';
    } else if (HEALTHY_STATUSES.has(curr.status) && (ANOMALY_STATUSES.has(prev.status) || prev.status === 'failed')) {
      kind = 'recovered';
    } else if (ANOMALY_STATUSES.has(curr.status) && ANOMALY_STATUSES.has(prev.status)) {
      kind = 'persistentAnomaly';
    } else if (curr.status !== prev.status) {
      kind = 'changed';
    }
    if (!kind) continue;
    counts[kind] += 1;
    items.push({
      kind,
      accountId: curr.accountId,
      provider: curr.provider,
      label: rowLabel(curr, maskAccounts),
      model: curr.model,
      from: { status: prev.status, candidate: topCandidateOf(prev) },
      to: { status: curr.status, candidate: topCandidateOf(curr) },
    });
  }

  const order = ['newLuna', 'newMismatch', 'persistentAnomaly', 'recovered', 'changed'];
  items.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind) || a.label.localeCompare(b.label) || a.model.localeCompare(b.model));

  return {
    baselineRunId: baselineRun.id,
    baselineStartedAt: baselineRun.startedAt,
    comparison: 'compared',
    counts,
    items,
  };
}

const ENGINE_DECISION_LABELS = {
  not_model: '非模型特征',
  model: '模型特征',
  match: '一致',
  close: '相近',
  mismatch: '不符',
  review: '待复核',
  uncertain: '待确认',
  insufficient: '样本不足',
  out_of_library: '库外',
  abstain: '弃判',
};

function summarizeEngineCell(engineResult) {
  if (!engineResult) return '-';
  if (engineResult.skipped || engineResult.available === false) return '跳过';
  if (engineResult.error) return `错误(${redactSecrets(String(engineResult.error)).slice(0, 24)})`;
  const cand =
    unwrapPrimary(engineResult.primary) ??
    engineResult.predictedModel ??
    engineResult.acceptedModel ??
    engineResult.prediction ??
    engineResult.top3?.[0]?.model ??
    engineResult.top5?.[0]?.model ??
    '-';
  const score =
    engineResult.probability ??
    engineResult.confidence ??
    engineResult.top3?.[0]?.score ??
    engineResult.top5?.[0]?.probability ??
    engineResult.score;
  const pct = typeof score === 'number' && Number.isFinite(score) ? ` (${Math.round(score * 100)}%)` : '';
  const verdict = engineResult.decision || engineResult.verdict || engineResult.status || '';
  const verdictText = ENGINE_DECISION_LABELS[verdict] || verdict;
  return `${cand}${pct}${verdictText && verdict !== cand ? ` [${verdictText}]` : ''}`;
}

function isBlindIdentifiedRow(row) {
  return Boolean(row && (row.reason === 'blind_identified' || (!row.expected && row.status === 'match')));
}

function effectiveStatusLabel(row) {
  if (isBlindIdentifiedRow(row)) return '已识别';
  return STATUS_LABELS[row?.status] ?? row?.status ?? '';
}

function effectiveSummaryZh(row, topCand) {
  const raw = row.summaryZh ? redactSecrets(row.summaryZh) : '';
  if (isBlindIdentifiedRow(row)) {
    if (!raw) return topCand ? `已识别 · ${topCand}` : '已识别';
    if (raw.startsWith('识别为 ')) return `已识别 · ${raw.slice(4)}`;
    if (raw.startsWith('一致')) return `已识别${raw.slice(2)}`;
    return raw.startsWith('已识别') ? raw : `已识别 · ${raw}`;
  }
  return raw;
}

function sanitizeRowForExport(row, maskAccounts) {
  const ev = row.evidence ?? {};
  const label = rowLabel(row, maskAccounts);
  const topCandidate = topCandidateOf(row);
  return {
    id: row.id,
    source: row.source,
    provider: row.provider,
    kind: row.kind,
    accountId: row.accountId,
    label,
    manualNote: row.manualNote ? redactSecrets(row.manualNote) : '',
    autoNote: row.autoNote ? redactSecrets(row.autoNote) : '',
    model: row.model,
    expected: row.expected,
    responseModel: row.responseModel ?? null,
    modelNameMismatch: Boolean(row.modelNameMismatch),
    detectedProtocol: row.detectedProtocol ?? null,
    httpStatus: row.httpStatus ?? null,
    status: row.status,
    statusLabel: effectiveStatusLabel(row),
    reason: row.reason ? redactSecrets(row.reason) : null,
    routeVerified: row.routeVerified,
    latencyMs: row.latencyMs,
    ttftMs: row.ttftMs,
    promptTokens: row.promptTokens,
    completionTokens: row.completionTokens,
    totalTokens: row.totalTokens,
    tokensPerSec: row.tokensPerSec,
    summaryZh: effectiveSummaryZh(row, topCandidate),
    topCandidate,
    engines: {
      dubias: ev.dubias
        ? {
            decision: ev.dubias.decision ?? null,
            prediction: ev.dubias.prediction ?? ev.dubias.top5?.[0]?.model ?? null,
            probability: ev.dubias.probability ?? ev.dubias.top5?.[0]?.probability ?? null,
            rerankUsed: Boolean(ev.dubias.rerankUsed),
            top3: Array.isArray(ev.dubias.top5) ? ev.dubias.top5.slice(0, 3) : [],
          }
        : null,
      tokenizer: ev.tokenizer
        ? {
            kind: ev.tokenizer.kind ?? null,
            topClass: ev.tokenizer.topClass ?? null,
            confidence: ev.tokenizer.confidence ?? null,
            claimStatus: ev.tokenizer.claim?.status ?? null,
            summaryZh: ev.tokenizer.summaryZh ? redactSecrets(ev.tokenizer.summaryZh) : null,
          }
        : null,
      ensemble: ev.ensemble
        ? {
            verdict: ev.ensemble.verdict ?? row.status,
            confidence: ev.ensemble.confidence ?? null,
            topModel: ev.ensemble.topModel ?? ev.ensemble.topCandidate ?? null,
            lunaSuspected: Boolean(ev.ensemble.lunaSuspected),
            summaryZh: ev.ensemble.summaryZh ? redactSecrets(ev.ensemble.summaryZh) : null,
          }
        : null,
    },
  };
}

function escapeMd(val) {
  return redactSecrets(String(val ?? '-')).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

function csvCell(val) {
  let s = redactSecrets(String(val ?? ''));
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

const SOURCE_LABELS = {
  magpie: 'Magpie 账号批检',
  external: '外部 API / 中转站检测',
  manual: '手动免 Key 盲测',
};

const ENGINE_MODE_LABELS = {
  dubias: 'Dubias 共享指纹引擎',
};

const DIFF_LABELS = {
  newLuna: '新增 Luna 降智',
  newMismatch: '新增型号不符',
  persistentAnomaly: '持续异常',
  recovered: '已恢复正常',
  changed: '状态变化',
};

function renderMarkdown(run, exportRows, diff, generatedAt) {
  const c = run.counts ?? {};
  const m = run.metrics ?? {};
  const lines = [];
  lines.push('# Dubias 模型指纹检测汇报');
  lines.push('');
  lines.push(`- **批次 ID**: \`${run.id}\``);
  lines.push(`- **检测来源**: ${SOURCE_LABELS[run.source] ?? run.source}`);
  lines.push(`- **引擎模式**: ${ENGINE_MODE_LABELS[run.engineMode] ?? run.engineMode} (${run.protocol})`);
  lines.push(`- **指纹库版本**: \`${run.bank}\``);
  lines.push(`- **检测时间**: ${formatBeijingTime(run.startedAt)}${run.finishedAt ? ` ~ ${formatBeijingTime(run.finishedAt)}` : ' (进行中)'}`);
  lines.push(`- **生成时间**: ${generatedAt}`);
  lines.push('');
  const blindIdentifiedCount = exportRows.filter(r => r.statusLabel === '已识别').length;
  const matchColTitle = blindIdentifiedCount > 0 && blindIdentifiedCount === (c.match ?? 0) ? '已识别' : '一致';
  lines.push('## 核心汇总指标');
  lines.push('');
  lines.push(`| 总计 | ${matchColTitle} | 相近 | Luna 降智 | 型号不符 | 待复核 | 已跳过 | 失败 | 未收录 | 平均耗时 | 累计 Token |`);
  lines.push('| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  lines.push(
    `| ${run.total} | ${c.match ?? 0} | ${c.close ?? 0} | ${c.luna ?? 0} | ${c.mismatch ?? 0} | ${c.review ?? 0} | ${c.skipped ?? 0} | ${c.failed ?? 0} | ${c.unsupported ?? 0} | ${m.avgLatencyMs ? `${m.avgLatencyMs}ms` : '-'} | ${m.totalTokens || 0} |`,
  );
  lines.push('');

  const anomalies = exportRows.filter(r => ['luna', 'mismatch'].includes(r.status) || r.modelNameMismatch);
  if (anomalies.length) {
    lines.push('## 异常与重点告警');
    lines.push('');
    for (const r of anomalies) {
      const mismatchTag = r.modelNameMismatch ? `（响应模型虚标: \`${r.responseModel}\`）` : '';
      lines.push(`- **[${r.statusLabel}]** \`${escapeMd(r.label)}\` · \`${r.model}\`${mismatchTag} — ${escapeMd(r.summaryZh || r.reason || '检测到异常')}`);
    }
    lines.push('');
  }

  if (diff?.comparison === 'compared') {
    lines.push('## 与上一已完成批次对比');
    lines.push('');
    lines.push(
      `基线批次 \`${diff.baselineRunId}\` (${formatBeijingTime(diff.baselineStartedAt)})：新增 Luna **${diff.counts.newLuna}** · 新增不符 **${diff.counts.newMismatch}** · 已恢复 **${diff.counts.recovered}** · 持续异常 **${diff.counts.persistentAnomaly}**`,
    );
    if (diff.items.length) {
      lines.push('');
      for (const item of diff.items.slice(0, 50)) {
        lines.push(
          `- **${DIFF_LABELS[item.kind] ?? item.kind}**: \`${escapeMd(item.label)}\` · \`${item.model}\` (${STATUS_LABELS[item.from?.status] ?? item.from?.status} → ${STATUS_LABELS[item.to?.status] ?? item.to?.status})`,
        );
      }
    }
    lines.push('');
  }

  lines.push('## 逐项检测明细');
  lines.push('');
  if (run.source === 'external') {
    lines.push('| 目标/中转站 | 预期模型 | 响应模型 | 结论 | Dubias | 分词探针 | 耗时 / 速度 | 说明 |');
    lines.push('| --- | --- | --- | --- | --- | --- | --- | --- |');
    for (const r of exportRows) {
      const perf = `${r.latencyMs ? `${r.latencyMs}ms` : '-'}${r.tokensPerSec ? ` / ${r.tokensPerSec} tok/s` : ''}`;
      const respM = r.responseModel ? `${r.responseModel}${r.modelNameMismatch ? ' ⚠' : ''}` : '-';
      const tokText = r.engines.tokenizer?.summaryZh || r.engines.tokenizer?.claimStatus || '-';
      lines.push(
        `| ${escapeMd(r.label)} | \`${escapeMd(r.model)}\` | ${escapeMd(respM)} | ${escapeMd(r.statusLabel)} | ${escapeMd(summarizeEngineCell(r.engines.dubias))} | ${escapeMd(tokText)} | ${escapeMd(perf)} | ${escapeMd(r.summaryZh || r.reason || '-')} |`,
      );
    }
  } else {
    lines.push('| 账号/标识 | 供应商 | 预期模型 | 结论 | Dubias | 分词探针 | 路由/耗时 | 说明 |');
    lines.push('| --- | --- | --- | --- | --- | --- | --- | --- |');
    for (const r of exportRows) {
      const routeStr = r.routeVerified === true ? '✓' : r.routeVerified === false ? '✗' : '-';
      const perf = `${routeStr} ${r.latencyMs ? `${r.latencyMs}ms` : ''}`.trim();
      const tokText = r.engines.tokenizer?.summaryZh || r.engines.tokenizer?.claimStatus || '-';
      lines.push(
        `| ${escapeMd(r.label)} | ${escapeMd(r.provider)} | \`${escapeMd(r.model)}\` | ${escapeMd(r.statusLabel)} | ${escapeMd(summarizeEngineCell(r.engines.dubias))} | ${escapeMd(tokText)} | ${escapeMd(perf)} | ${escapeMd(r.summaryZh || r.reason || '-')} |`,
      );
    }
  }
  lines.push('');
  return redactSecrets(lines.join('\n'));
}

function renderPlainText(run, exportRows, diff, generatedAt) {
  const c = run.counts ?? {};
  const m = run.metrics ?? {};
  const blindIdentifiedCount = exportRows.filter(r => r.statusLabel === '已识别').length;
  const matchColTitle = blindIdentifiedCount > 0 && blindIdentifiedCount === (c.match ?? 0) ? '已识别' : '一致';
  const lines = [
    `[模型指纹检测汇报] ${SOURCE_LABELS[run.source] ?? run.source}`,
    `时间: ${formatBeijingTime(run.startedAt)} | 模式: ${run.engineMode} (${run.protocol}) | 生成: ${generatedAt}`,
    `汇总: 共 ${run.total} 项 | ${matchColTitle} ${c.match ?? 0} | 相近 ${c.close ?? 0} | Luna 降智 ${c.luna ?? 0} | 不符 ${c.mismatch ?? 0} | 待复核 ${c.review ?? 0} | 已跳过 ${c.skipped ?? 0} | 失败 ${c.failed ?? 0} | 未收录 ${c.unsupported ?? 0}`,
    `性能: 平均耗时 ${m.avgLatencyMs ? `${m.avgLatencyMs}ms` : '-'} | 累计 Token ${m.totalTokens || 0}`,
  ];
  if (diff?.comparison === 'compared') {
    lines.push(
      `对比上批: 新增Luna ${diff.counts.newLuna} / 新增不符 ${diff.counts.newMismatch} / 已恢复 ${diff.counts.recovered} / 持续异常 ${diff.counts.persistentAnomaly}`,
    );
  }
  lines.push('--- 明细 ---');
  for (const r of exportRows) {
    const respTag = r.modelNameMismatch ? ` [返回模型虚标:${r.responseModel}]` : '';
    const cand = r.topCandidate ? ` -> ${r.topCandidate}` : '';
    const perf = r.latencyMs ? ` (${r.latencyMs}ms${r.tokensPerSec ? `, ${r.tokensPerSec}tok/s` : ''})` : '';
    lines.push(`[${r.statusLabel}] ${r.label} | ${r.model}${cand}${respTag}${perf}${r.summaryZh ? ` - ${r.summaryZh}` : ''}`);
  }
  return redactSecrets(lines.join('\n'));
}

function renderCsv(exportRows) {
  const headers = [
    'id',
    'source',
    'provider',
    'kind',
    'label',
    'manual_note',
    'auto_note',
    'model',
    'expected',
    'response_model',
    'model_name_mismatch',
    'protocol',
    'http_status',
    'status',
    'status_label',
    'top_candidate',
    'dubias_top1',
    'dubias_probability',
    'tokenizer_claim',
    'route_verified',
    'latency_ms',
    'ttft_ms',
    'prompt_tokens',
    'completion_tokens',
    'total_tokens',
    'tokens_per_sec',
    'reason',
    'summary_zh',
  ];
  const rows = [headers.map(csvCell).join(',')];
  for (const r of exportRows) {
    rows.push(
      [
        r.id,
        r.source,
        r.provider,
        r.kind,
        r.label,
        r.manualNote ?? '',
        r.autoNote ?? '',
        r.model,
        r.expected ?? '',
        r.responseModel ?? '',
        r.modelNameMismatch ? 'true' : 'false',
        r.detectedProtocol ?? '',
        r.httpStatus ?? '',
        r.status,
        r.statusLabel,
        r.topCandidate ?? '',
        r.engines.dubias?.prediction ?? '',
        r.engines.dubias?.probability ?? '',
        r.engines.tokenizer?.claimStatus ?? '',
        r.routeVerified === null ? '' : String(r.routeVerified),
        r.latencyMs ?? '',
        r.ttftMs ?? '',
        r.promptTokens ?? '',
        r.completionTokens ?? '',
        r.totalTokens ?? '',
        r.tokensPerSec ?? '',
        r.reason ?? '',
        r.summaryZh ?? '',
      ]
        .map(csvCell)
        .join(','),
    );
  }
  return `\uFEFF${redactSecrets(rows.join('\r\n'))}\r\n`;
}

export function buildReport({ run, rows, baselineRun = null, baselineRows = [], format = 'markdown', maskAccounts = false, nowMs = Date.now() }) {
  const generatedAt = formatBeijingTime(nowMs);
  const diff = computeBatchDiff(run, rows, baselineRun, baselineRows, { maskAccounts });
  const exportRows = rows.map(r => sanitizeRowForExport(r, maskAccounts));
  const summary = {
    runId: run.id,
    source: run.source,
    origin: run.origin,
    engineMode: run.engineMode,
    protocol: run.protocol,
    bank: run.bank,
    status: run.status,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    total: run.total,
    counts: run.counts,
    metrics: run.metrics,
  };

  const markdown = renderMarkdown(run, exportRows, diff, generatedAt);
  const text = renderPlainText(run, exportRows, diff, generatedAt);
  const jsonObj = {
    version: 1,
    generatedAt,
    summary,
    diff,
    rows: exportRows,
  };
  const json = redactSecrets(JSON.stringify(jsonObj, null, 2));
  const csv = renderCsv(exportRows);

  const stamp = generatedAt.slice(0, 16).replace(/[-:T]/g, '');
  const metaByFormat = {
    markdown: { ext: 'md', mimeType: 'text/markdown; charset=utf-8', content: markdown },
    text: { ext: 'txt', mimeType: 'text/plain; charset=utf-8', content: text },
    json: { ext: 'json', mimeType: 'application/json; charset=utf-8', content: json },
    csv: { ext: 'csv', mimeType: 'text/csv; charset=utf-8', content: csv },
  };
  const chosen = format === 'all' ? 'markdown' : (metaByFormat[format] ? format : 'markdown');
  const chosenMeta = metaByFormat[chosen];

  return {
    runId: run.id,
    generatedAt,
    summary,
    diff,
    format,
    filename: `dubias-report-${stamp}.${chosenMeta.ext}`,
    mimeType: chosenMeta.mimeType,
    content: chosenMeta.content,
    ...(format === 'all' ? { formats: { markdown, text, json, csv } } : {}),
  };
}
