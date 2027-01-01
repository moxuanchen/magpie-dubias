import { syncDropdown } from './fl-dropdown.js';

export function createToastManager(regionEl) {
  const timers = new Map();

  function clearToastTimers(node) {
    const pair = timers.get(node);
    if (pair) {
      if (pair.t1) clearTimeout(pair.t1);
      if (pair.t2) clearTimeout(pair.t2);
      timers.delete(node);
    }
  }

  function removeToast(node) {
    clearToastTimers(node);
    node.remove();
  }

  return function showToast(message, tone = 'info', durationMs = 2800) {
    if (!regionEl || !message) return;
    const text = String(message);
    let toast = [...(regionEl.children || [])].find(
      node => node.dataset?.toastMessage === text && node.dataset?.tone === tone && node.dataset?.leaving !== 'true',
    );

    if (toast) {
      clearToastTimers(toast);
      toast.dataset.leaving = 'false';
      regionEl.append(toast);
    } else {
      toast = document.createElement('div');
      toast.className = 'toast';
      toast.dataset.tone = tone;
      toast.dataset.toastMessage = text;
      toast.dataset.leaving = 'false';
      toast.textContent = text;
      toast.setAttribute('role', 'status');
      regionEl.append(toast);
    }

    const siblings = [...(regionEl.children || [])].filter(n => n !== toast);
    while (siblings.length >= 3) {
      removeToast(siblings.shift());
    }

    const t1 = setTimeout(() => {
      toast.dataset.leaving = 'true';
      const t2 = setTimeout(() => removeToast(toast), 220);
      timers.set(toast, { t1, t2 });
    }, Math.max(400, durationMs));
    timers.set(toast, { t1, t2: null });
  };
}

export async function copyTextSafe(text) {
  const value = String(text ?? '');
  if (!value) throw new Error('没有可复制的内容。');
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(value);
      return;
    } catch {
      // Fallback for sandboxed iframes without clipboard-write permission.
    }
  }
  const area = document.createElement('textarea');
  area.value = value;
  area.setAttribute('readonly', '');
  area.className = 'sr-copy-area';
  document.body.append(area);
  area.select();
  area.setSelectionRange(0, value.length);
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } finally {
    area.remove();
  }
  if (!ok) throw new Error('浏览器限制剪贴板写入，请在预览区域手动全选复制。');
}

export function downloadFileSafe(filename, content, mimeType = 'text/plain;charset=utf-8') {
  const blob = new Blob([String(content ?? '')], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename || 'dubias-report.txt';
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function formatQuickResultSummary(row, statusLabel) {
  if (!row) return '';
  const ev = row.evidence || {};
  const db = ev.dubias || {};
  const ens = ev.ensemble || {};
  const target = row.expected || row.model || '盲测';
  const label = row.baseLabel || row.label || row.accountId || '目标';
  const top = db.predictionName || ens.topModelLabel || ens.topModel || db.prediction || '未知';
  const prob = typeof db.probability === 'number' ? ` (${(db.probability * 100).toFixed(1)}%)` : '';
  const statusText = typeof statusLabel === 'function' ? statusLabel(row.displayStatus || row.status) : (row.status || '');
  const lines = [
    `目标：${label} · ${target}`,
    `结论：${statusText}`,
    `最可能模型：${top}${prob}`,
  ];
  if (row.summaryZh) lines.push(`说明：${row.summaryZh}`);
  return lines.join('\n');
}

const DIFF_KIND_LABELS = {
  newLuna: '新增 Luna 降智',
  new_luna: '新增 Luna 降智',
  newMismatch: '新增型号不符',
  new_mismatch: '新增型号不符',
  recovered: '已恢复正常',
  restored: '已恢复正常',
  persistentAnomaly: '持续异常',
  persistent_anomaly: '持续异常',
  continuing: '持续异常',
  changed: '状态变化',
};

const DIFF_KIND_TONE = {
  newLuna: 'luna',
  new_luna: 'luna',
  newMismatch: 'mismatch',
  new_mismatch: 'mismatch',
  recovered: 'match',
  restored: 'match',
  persistentAnomaly: 'review',
  persistent_anomaly: 'review',
  continuing: 'review',
  changed: 'close',
};

const COMPARISON_LABELS = {
  compared: '已完成批次对比',
  no_baseline: '暂无更早的已完成批次可供对比',
  unfinished: '当前批次尚未结束',
  no_targets: '本批次无检测目标',
  bank_changed: '指纹库版本已更新（结果仅供参考）',
};

function makePill(text, status) {
  const span = document.createElement('span');
  span.className = 'pill';
  if (status) span.dataset.status = status;
  span.textContent = text;
  return span;
}

export function createReportController({ el, send, formatTime, statusLabel, batchLabel, showToast, onError }) {
  let activeRunId = '';
  let cachedFull = null;
  let cachedKey = '';
  let activeTab = 'markdown';
  let historyList = [];

  function cacheKey(runId, compareWithRunId, maskAccounts) {
    return `${runId}|${compareWithRunId || ''}|${maskAccounts ? '1' : '0'}`;
  }

  async function fetchExport(runId, format, { compareWithRunId = '', maskAccounts = false } = {}) {
    if (!runId) throw new Error('请先选择一个检测批次。');
    const params = { runId, format, maskAccounts };
    if (compareWithRunId) params.compareWithRunId = compareWithRunId;
    return send('exportReport', params, 60_000);
  }

  async function ensureFullReport(runId) {
    const compareWithRunId = el('diffBaselineSelect').value || '';
    const maskAccounts = el('reportMaskAccounts').checked;
    const key = cacheKey(runId, compareWithRunId, maskAccounts);
    if (cachedFull && cachedKey === key) return cachedFull;
    const data = await fetchExport(runId, 'all', { compareWithRunId, maskAccounts });
    cachedFull = data;
    cachedKey = key;
    return data;
  }

  function extractFormatContent(data, format) {
    if (!data) return '';
    if (data.formats && typeof data.formats[format] === 'string') return data.formats[format];
    if (data.formats && data.formats[format] && typeof data.formats[format].content === 'string') {
      return data.formats[format].content;
    }
    if (typeof data.content === 'string') return data.content;
    if (format === 'json') return JSON.stringify(data.content ?? data, null, 2);
    return '';
  }

  function renderDiffPane(diff) {
    const summaryBar = el('diffSummaryBar');
    const list = el('diffChangeList');
    const empty = el('diffEmpty');
    summaryBar.replaceChildren();
    list.replaceChildren();
    empty.hidden = true;

    if (!diff) {
      empty.textContent = '当前批次暂无对比数据。';
      empty.hidden = false;
      return;
    }

    const compText = COMPARISON_LABELS[diff.comparison] || diff.comparison || '';
    if (compText) {
      const compSpan = document.createElement('span');
      compSpan.className = 'tag-soft';
      compSpan.textContent = diff.baselineStartedAt
        ? `${compText}（基线：${formatTime(diff.baselineStartedAt)}）`
        : compText;
      summaryBar.append(compSpan);
    }

    const c = diff.counts || {};
    const stats = [
      ['新增 Luna 降智', c.newLuna ?? 0, 'luna'],
      ['新增型号不符', c.newMismatch ?? 0, 'mismatch'],
      ['已恢复', c.recovered ?? 0, 'match'],
      ['持续异常', c.persistentAnomaly ?? 0, 'review'],
      ['其他变化', c.changed ?? 0, 'close'],
    ];
    for (const [label, count, tone] of stats) {
      summaryBar.append(makePill(`${label} ${count}`, count > 0 ? tone : 'unsupported'));
    }

    const items = Array.isArray(diff.items) ? diff.items : [];
    if (!items.length) {
      empty.textContent = diff.comparison === 'no_baseline'
        ? '暂无更早的已完成批次，完成至少两轮检测后将自动对比新增降智、已恢复与持续异常项。'
        : '本批次与基线批次相比无明显状态差异。';
      empty.hidden = false;
      return;
    }

    for (const item of items) {
      const li = document.createElement('li');
      li.className = 'diff-item';

      const head = document.createElement('div');
      head.className = 'diff-item-head';
      const kind = item.kind || 'changed';
      head.append(makePill(DIFF_KIND_LABELS[kind] || kind, DIFF_KIND_TONE[kind] || 'close'));

      const title = document.createElement('strong');
      title.textContent = item.label || item.accountId || '未知账号';
      head.append(title);

      if (item.model || item.expected) {
        const modelTag = document.createElement('code');
        modelTag.className = 'mono';
        modelTag.textContent = item.expected || item.model;
        head.append(modelTag);
      }

      const detail = document.createElement('p');
      detail.className = 'muted';
      const fromStatus = item.from?.status ? statusLabel(item.from.status) : (item.previousStatus ? statusLabel(item.previousStatus) : '未覆盖');
      const toStatus = item.to?.status ? statusLabel(item.to.status) : (item.currentStatus ? statusLabel(item.currentStatus) : '—');
      const extra = item.summaryZh || item.to?.summaryZh || item.reason || '';
      detail.textContent = `上轮：${fromStatus} → 本轮：${toStatus}${extra ? ` · ${extra}` : ''}`;

      li.append(head, detail);
      list.append(li);
    }
  }

  function setSubTab(tab) {
    activeTab = tab;
    for (const btn of el('reportSubTabs').querySelectorAll('.modal-tab')) {
      btn.setAttribute('aria-selected', String(btn.dataset.tab === tab));
    }
    el('reportTabMarkdown').hidden = tab !== 'markdown';
    el('reportTabText').hidden = tab !== 'text';
    el('reportTabDiff').hidden = tab !== 'diff';
  }

  function setExportButtonsDisabled(disabled) {
    for (const id of ['dialogCopyTextBtn', 'dialogDownloadJsonBtn', 'dialogDownloadCsvBtn', 'dialogCopyMdBtn']) {
      el(id).disabled = disabled;
    }
  }

  async function renderPreviewData() {
    if (!activeRunId) {
      setExportButtonsDisabled(true);
      el('reportDialogSub').textContent = '完成至少一次检测后可在此预览并导出汇报。';
      el('reportMarkdownPre').textContent = '暂无检测批次。';
      el('reportTextPre').textContent = '暂无检测批次。';
      renderDiffPane(null);
      return;
    }
    setExportButtonsDisabled(false);
    el('reportMarkdownPre').textContent = '正在生成汇报…';
    el('reportTextPre').textContent = '正在生成摘要…';
    try {
      const data = await ensureFullReport(activeRunId);
      el('reportDialogSub').textContent = `批次 ${activeRunId.slice(0, 8)} · 生成时间 ${formatTime(data.generatedAt || Date.now())} · 严格脱敏零密钥`;
      el('reportMarkdownPre').textContent = extractFormatContent(data, 'markdown') || '暂无 Markdown 汇报内容。';
      el('reportTextPre').textContent = extractFormatContent(data, 'text') || '暂无纯文本摘要内容。';
      renderDiffPane(data.diff);
    } catch (error) {
      el('reportMarkdownPre').textContent = `汇报加载失败：${error.message}`;
      el('reportTextPre').textContent = `摘要加载失败：${error.message}`;
      onError?.(error.message);
    }
  }

  function populateReportBatchOptions(runId, runs) {
    const select = el('reportBatchSelect');
    const list = (runs || []).filter(r => r && r.id);
    const items = list.length ? list.map(r => [r.id, batchLabel(r)]) : [['', '暂无批次']];
    select.replaceChildren(...items.map(([v, t]) => new Option(t, v)));
    const effectiveId = runId || list[0]?.id || '';
    select.value = effectiveId;
    syncDropdown(select);
    return effectiveId;
  }

  function populateBaselineOptions(runId, runs) {
    const select = el('diffBaselineSelect');
    const prevVal = select.value;
    const candidates = (runs || []).filter(r => r.id !== runId && r.status !== 'running');
    select.replaceChildren(new Option('自动选择上一已完成批次', ''));
    for (const r of candidates) {
      select.append(new Option(batchLabel(r), r.id));
    }
    if (candidates.some(r => r.id === prevVal)) select.value = prevVal;
    syncDropdown(select);
  }

  async function copyFormat(runId, format, label) {
    try {
      const maskAccounts = el('reportMaskAccounts').checked;
      const data = await fetchExport(runId, format, { maskAccounts });
      const text = extractFormatContent(data, format);
      await copyTextSafe(text);
      showToast(`已复制${label}到剪贴板`, 'success');
    } catch (error) {
      showToast(error.message || `复制${label}失败`, 'error', 3600);
    }
  }

  async function downloadFormat(runId, format) {
    try {
      const maskAccounts = el('reportMaskAccounts').checked;
      const data = await fetchExport(runId, format, { maskAccounts });
      const text = extractFormatContent(data, format);
      const ext = format === 'csv' ? 'csv' : 'json';
      const mime = data.mimeType || (format === 'csv' ? 'text/csv;charset=utf-8' : 'application/json;charset=utf-8');
      const filename = data.filename || `dubias-report-${runId.slice(0, 8)}.${ext}`;
      downloadFileSafe(filename, text, mime);
      showToast(`已导出 ${filename}`, 'success');
    } catch (error) {
      showToast(error.message || '导出失败', 'error', 3600);
    }
  }

  for (const btn of el('reportSubTabs').querySelectorAll('.modal-tab')) {
    btn.addEventListener('click', () => setSubTab(btn.dataset.tab));
  }
  el('reportMaskAccounts').addEventListener('change', () => {
    cachedFull = null;
    void renderPreviewData();
  });
  el('diffBaselineSelect').addEventListener('change', () => {
    cachedFull = null;
    void renderPreviewData();
  });
  el('reportBatchSelect').addEventListener('change', () => {
    activeRunId = el('reportBatchSelect').value || '';
    cachedFull = null;
    cachedKey = '';
    populateBaselineOptions(activeRunId, historyList);
    void renderPreviewData();
  });
  el('dialogCopyMdBtn').addEventListener('click', () => void copyFormat(activeRunId, 'markdown', 'Markdown 汇报'));
  el('dialogCopyTextBtn').addEventListener('click', () => void copyFormat(activeRunId, 'text', '纯文本摘要'));
  el('dialogDownloadJsonBtn').addEventListener('click', () => void downloadFormat(activeRunId, 'json'));
  el('dialogDownloadCsvBtn').addEventListener('click', () => void downloadFormat(activeRunId, 'csv'));

  return {
    copyMarkdown: runId => copyFormat(runId, 'markdown', 'Markdown 汇报'),
    copyText: runId => copyFormat(runId, 'text', '纯文本摘要'),
    exportJson: runId => downloadFormat(runId, 'json'),
    exportCsv: runId => downloadFormat(runId, 'csv'),
    invalidateCache() {
      cachedFull = null;
      cachedKey = '';
    },
    async loadForSettings(runId, runs = [], initialTab = null) {
      historyList = runs;
      activeRunId = populateReportBatchOptions(runId, historyList);
      cachedFull = null;
      cachedKey = '';
      populateBaselineOptions(activeRunId, historyList);
      if (initialTab) setSubTab(initialTab);
      await renderPreviewData();
    },
  };
}
