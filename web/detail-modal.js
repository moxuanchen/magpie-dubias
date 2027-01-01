import { copyTextSafe, formatQuickResultSummary } from './report-view.js';
import { syncDropdown } from './fl-dropdown.js';
import { extractRowSamples, renderResultHero, renderSampleStrip } from './sample-cards.js';

function elTag(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function makePill(text, status) {
  const pill = elTag('span', 'pill', text);
  if (status) pill.dataset.status = status;
  return pill;
}

function pct(val) {
  if (typeof val !== 'number' || Number.isNaN(val)) return '—';
  const normalized = val <= 1 && val >= 0 ? val * 100 : val;
  return `${normalized.toFixed(1)}%`;
}

function numFmt(val, digits = 2) {
  if (typeof val !== 'number' || Number.isNaN(val)) return '—';
  return val.toFixed(digits);
}

function makeKvGrid(pairs) {
  const grid = elTag('div', 'kv-grid');
  for (const [label, value, isMono] of pairs) {
    if (value === undefined || value === null || value === '') continue;
    const item = elTag('div', 'kv-item');
    item.append(elTag('span', 'kv-item-label', label));
    item.append(elTag('span', isMono ? 'kv-item-value mono' : 'kv-item-value', value));
    grid.append(item);
  }
  return grid;
}

function sectionCard(title, badgeEl) {
  const sec = elTag('section', 'detail-section');
  const head = elTag('div', 'detail-section-head');
  head.append(elTag('h3', '', title));
  if (badgeEl) head.append(badgeEl);
  sec.append(head);
  return sec;
}

const SOURCE_LABELS = {
  magpie: 'Magpie 账号',
  external: '外部 API',
  manual: '手动盲测',
};

const PROTOCOL_LABELS = {
  multilingual3: '多语种 3 轮',
  openai_chat: 'OpenAI Chat (/v1/chat/completions)',
  openai_responses: 'OpenAI Responses (/v1/responses)',
  anthropic_messages: 'Anthropic Messages (/v1/messages)',
};

const ENUM_ZH = {
  candidates: '有候选',
  unset: '未指定（开集盲测）',
  partial: '部分样本',
  unavailable: '暂不可用',
  scored: '已评分',
  dubias: 'Dubias',
  blind_identified: '开集盲测识别',
  manual: '手动盲测',
  match: '一致',
  near: '相近',
  exact: '精确',
  close: '相近',
  mismatch: '不符',
  single: '单候选',
  ambiguous: '候选接近',
  related: '相关',
  unknown: '未知',
  insufficient: '样本不足',
  high: '高',
  medium: '中',
  low: '低',
  none: '无',
  unscorable: '不可评分',
  ok: '正常',
  calibrated: '已校准',
  reference_calibrated: '闭集已校准',
  ready: '已就绪',
  skipped: '已跳过',
  review: '待复核',
  failed: '失败',
  unsupported: '未收录',
  updated: '已同步',
  up_to_date: '已是最新',
  updated_pending_reload: '已下载待热切换',
  reset_to_bundled: '已恢复内置库',
  unchanged: '已是最新',
  idle: '未同步',
  error: '同步失败',
  checking: '检查中',
  syncing: '同步中',
};

function zhEnum(val) {
  if (val === undefined || val === null || val === '') return '—';
  const key = String(val);
  return ENUM_ZH[key] ?? key;
}

function formatTokenizerClass(tc) {
  if (!tc) return '—';
  if (typeof tc === 'string') return tc;
  if (typeof tc === 'object') {
    const parts = [tc.labName, tc.seriesZh || tc.id].filter(Boolean);
    return parts.length ? parts.join(' ') : (tc.id || '—');
  }
  return String(tc);
}

export function createDetailController({ el, statusLabel, describeReason, onRerunRow, showToast }) {
  let currentRow = null;

  function renderDubiasTech(db, tokenizer) {
    const statusBadge = !db?.available
      ? makePill('未运行', 'unsupported')
      : makePill(db.rerankUsed ? 'WASM 重排已启用' : zhEnum(db.decision || '已评分'), db.rerankUsed ? 'match' : 'close');
    const sec = sectionCard('Dubias 引擎与分词探针参数', statusBadge);

    if (!db || !db.available) {
      sec.append(elTag('p', 'muted', db?.reason || '本次检测未产生 Dubias 评分。'));
    } else {
      const probStatZh = db.probabilityStatus ? zhEnum(db.probabilityStatus) : '';
      sec.append(makeKvGrid([
        ['最佳预测', db.predictionName || db.prediction || '—', true],
        ['预测家族', db.familyPredictionName || db.familyPrediction || '—', false],
        ['置信度 / 概率', typeof db.probability === 'number' ? `${pct(db.probability)}${probStatZh ? ` (${probStatZh})` : ''}` : (probStatZh || '—'), true],
        ['边际差值 (Margin)', typeof db.margin === 'number' ? numFmt(db.margin, 4) : '—', true],
        ['预期模型排名', db.expectedRank ? `第 ${db.expectedRank} 位` : '未入榜', true],
        ['预期模型得分 / 概率', db.expectedScore !== undefined ? `${numFmt(db.expectedScore, 3)}${typeof db.expectedProbability === 'number' ? ` (${pct(db.expectedProbability)})` : ''}` : '—', true],
      ]));
    }

    if (tokenizer && tokenizer.available) {
      sec.append(elTag('div', 'subsection-label', 'Tokenizer 分词器探针'));
      const claimStatusMap = { consistent: ['分词器一致', 'match'], inconsistent: ['分词器不符', 'mismatch'], uncertain: ['分词器待确认', 'review'] };
      const claimInfo = tokenizer.claim?.status ? claimStatusMap[tokenizer.claim.status] : null;
      if (claimInfo) sec.append(makePill(claimInfo[0], claimInfo[1]));
      sec.append(makeKvGrid([
        ['归类类型', zhEnum(tokenizer.kind), false],
        ['最匹配分词器', formatTokenizerClass(tokenizer.topClass), false],
        ['置信度', typeof tokenizer.confidence === 'number' ? pct(tokenizer.confidence) : '—', true],
        ['未知概率', typeof tokenizer.unknownProbability === 'number' ? pct(tokenizer.unknownProbability) : '—', true],
        ['探针应答数', tokenizer.answered !== undefined ? String(tokenizer.answered) : '—', true],
        ['基线偏移 (Drift)', tokenizer.baselineDrift !== undefined ? String(tokenizer.baselineDrift) : '—', true],
      ]));
      if (tokenizer.summaryZh) sec.append(elTag('p', 'muted', tokenizer.summaryZh));
    }
    return sec;
  }

  function renderRoundsTable(rounds) {
    const sec = sectionCard('逐轮统计表', makePill(`${Array.isArray(rounds) ? rounds.length : 0} 轮`, 'unsupported'));
    if (!Array.isArray(rounds) || !rounds.length) {
      sec.append(elTag('p', 'muted', '暂无逐轮样本统计。'));
      return sec;
    }
    const table = elTag('table', 'mini-table');
    const thead = document.createElement('thead');
    const hrow = thead.insertRow();
    for (const col of ['轮次', '语种/协议', '目标数量', '实测整数', '最低门槛', '判定']) {
      const th = document.createElement('th');
      th.textContent = col;
      hrow.append(th);
    }
    const tbody = document.createElement('tbody');
    for (const r of rounds) {
      const tr = tbody.insertRow();
      tr.insertCell().textContent = `第 ${r.round ?? '—'} 轮`;
      tr.insertCell().textContent = r.language || r.protocol || '—';
      const cExp = tr.insertCell();
      cExp.className = 'mono';
      cExp.textContent = r.expectedCount ?? '—';
      const cParsed = tr.insertCell();
      cParsed.className = 'mono';
      cParsed.textContent = r.parsedCount ?? '—';
      const cMin = tr.insertCell();
      cMin.className = 'mono';
      cMin.textContent = r.minimumNumbers ?? '—';
      const cAcc = tr.insertCell();
      cAcc.append(makePill(r.accepted === false ? '样本不足' : '有效', r.accepted === false ? 'mismatch' : 'match'));
    }
    table.append(thead, tbody);
    const wrap = elTag('div', 'detail-table-wrap');
    wrap.append(table);
    sec.append(wrap);
    return sec;
  }

  function renderTelemetry(row) {
    const routeBadge = row.source === 'manual'
      ? makePill('本地手动盲测', 'unsupported')
      : row.source === 'external'
        ? makePill(row.httpStatus ? `HTTP ${row.httpStatus}` : '外部直连', row.httpStatus && row.httpStatus >= 400 ? 'mismatch' : 'verified')
        : makePill(row.routeVerified === true ? '路由已核验' : row.routeVerified === false ? '路由未确认' : '—',
          row.routeVerified === true ? 'verified' : row.routeVerified === false ? 'unverified' : 'unsupported');

    const sec = sectionCard('路由核验与性能 Trace', routeBadge);
    const providerLabel = row.provider === 'manual' ? '手动盲测' : (row.provider || '—');
    const kindLabel = row.source === 'manual' ? '' : (row.kind ? ` (${row.kind === 'key' ? 'API Key' : '订阅'})` : '');
    const reasonLabel = row.reason ? (describeReason(row.reason) || zhEnum(row.reason)) : '无';
    sec.append(makeKvGrid([
      ['检测来源', SOURCE_LABELS[row.source] || row.source || '—', false],
      ['供应商 / 类型', `${providerLabel}${kindLabel}`, false],
      ['请求模型', row.model || '未指定（开集盲测）', true],
      ['预期标准模型', row.expected || '未指定（开集盲测）', true],
      ['接口返回模型', row.responseModel || '—', true],
      ['探测协议', PROTOCOL_LABELS[row.detectedProtocol] || row.detectedProtocol || '—', false],
      ['HTTP 状态', row.httpStatus ? String(row.httpStatus) : '—', true],
      ['耗时 / 首字 TTFT', `${row.latencyMs ? `${Math.round(row.latencyMs)} ms` : '—'} / ${row.ttftMs ? `${Math.round(row.ttftMs)} ms` : '—'}`, true],
      ['输出速度', typeof row.tokensPerSec === 'number' && row.tokensPerSec > 0 ? `${row.tokensPerSec.toFixed(1)} tok/s` : '—', true],
      ['Token (入/出/总)', row.totalTokens ? `${row.promptTokens ?? 0} / ${row.completionTokens ?? 0} / ${row.totalTokens}` : '—', true],
      ['状态说明', reasonLabel, false],
    ]));
    return sec;
  }

  function open(row, { canRerun = false, openTech = false } = {}) {
    currentRow = row;
    const rawStatus = row.displayStatus || row.status || 'pending';
    const isBlindIdentified = row.reason === 'blind_identified' || (!row.expected && rawStatus === 'match');
    const status = isBlindIdentified ? 'identified' : rawStatus;
    const statusText = isBlindIdentified ? '已识别' : statusLabel(status);
    const targetModelText = row.expected || row.model || '自动识别';
    const cleanLabel = row.baseLabel || row.label || row.accountId || '检测项';
    el('detailDialogTitle').textContent = `${cleanLabel} · ${targetModelText}`;
    const pill = el('detailVerdictPill');
    pill.textContent = statusText;
    pill.dataset.status = status;

    el('detailSubtitle').textContent = [
      SOURCE_LABELS[row.source] || row.source,
      row.latencyMs && `${(row.latencyMs / 1000).toFixed(1)}s`,
      typeof row.tokensPerSec === 'number' && row.tokensPerSec > 0 && `${Math.round(row.tokensPerSec)} tok/s`,
    ].filter(Boolean).join(' · ');

    const body = el('detailContent');
    body.replaceChildren();
    if (typeof body.scrollTop === 'number') body.scrollTop = 0;

    // 1. Primary Novice-Friendly View: ResultHero first (verdict at a glance), then SampleStrip
    const heroWrap = elTag('div', 'result-hero-wrap');
    renderResultHero(heroWrap, row, {
      verdictInfo: { status, label: statusText },
      onCopyResult: async r => {
        try {
          await copyTextSafe(formatQuickResultSummary(r, statusLabel));
          showToast('已复制检测结果', 'success');
        } catch (err) {
          showToast(err.message || '复制失败', 'error');
        }
      },
    });
    body.append(heroWrap);

    const samples = extractRowSamples(row);
    if (samples.length) {
      const stripWrap = elTag('div', 'sample-strip-wrap');
      renderSampleStrip(stripWrap, samples, { expandedIndex: 0, showToast });
      body.append(stripWrap);
    }

    // 2. Collapsed Technical Diagnostics Fold (Zero feature loss, zero novice clutter)
    const ev = row.evidence || {};
    const fold = document.createElement('details');
    fold.className = 'tech-details-fold';
    if (openTech) fold.open = true;
    const summary = elTag('summary', '', '查看技术诊断详情（引擎参数 / 路由 Trace / 原始 JSON）');
    const techBody = elTag('div', 'tech-details-body');

    const hasEngineEvidence = Boolean(ev.dubias?.available || ev.tokenizer?.available);
    if (hasEngineEvidence) {
      techBody.append(renderDubiasTech(ev.dubias, ev.tokenizer), renderRoundsTable(ev.rounds));
    }
    techBody.append(renderTelemetry(row));

    const jsonActionRow = elTag('div', 'settings-section-actions');
    const copyJsonBtn = elTag('button', 'compact-btn', '复制诊断 JSON');
    copyJsonBtn.type = 'button';
    copyJsonBtn.addEventListener('click', async () => {
      try {
        await copyTextSafe(JSON.stringify(row, null, 2));
        showToast('已复制完整诊断 JSON', 'success');
      } catch (error) {
        showToast(error.message || '复制失败', 'error');
      }
    });
    jsonActionRow.append(copyJsonBtn);
    techBody.append(jsonActionRow);

    fold.append(summary, techBody);
    body.append(fold);

    const rerunBtn = el('rerunDetailBtn');
    rerunBtn.hidden = !canRerun;
    el('detailDialog').showModal();
  }

  el('closeDetailDialogBtn').addEventListener('click', () => el('detailDialog').close());
  el('doneDetailDialogBtn').addEventListener('click', () => el('detailDialog').close());
  el('rerunDetailBtn').addEventListener('click', () => {
    if (!currentRow) return;
    const row = currentRow;
    el('detailDialog').close();
    onRerunRow?.(row);
  });

  return { open };
}

export function createBankController({ el, send, formatTime, showToast, onBanksUpdated }) {
  let busy = false;
  let lastBankData = null;
  let lastBankSig = '';

  function setStatusMessage(text, isError = false) {
    const box = el('bankUpdateStatus');
    box.textContent = text || '';
    box.hidden = !text;
    box.dataset.tone = isError ? 'error' : 'info';
  }

  function renderBanks(data, { force = false } = {}) {
    lastBankData = data;
    if (!data) return;
    const sig = JSON.stringify(data);
    if (!force && sig === lastBankSig) return;
    lastBankSig = sig;

    const engs = data.engines || {};
    const totalUnique = data.catalogSummary?.totalUniqueModels;
    const dbCount = engs.dubias?.modelCount;
    const displayCount = typeof totalUnique === 'number' && totalUnique > 0
      ? `${totalUnique}`
      : (typeof dbCount === 'number' ? `${dbCount}` : '');
    el('bankBtnLabel').textContent = displayCount ? `指纹库（${displayCount} 模型）` : '指纹库与自动同步';
    const dot = el('bankStatusDot');
    dot.dataset.status = data.lastSyncError ? 'error' : data.pendingReload ? 'stale' : 'ok';

    const metaBar = el('bankSummaryMeta');
    metaBar.replaceChildren();
    const metaItems = [
      `版本：${data.combinedVersion || '—'}`,
      `最近检查：${data.lastCheckedAt ? formatTime(data.lastCheckedAt) : '尚未检查'}`,
      `最近同步：${data.lastSyncAt ? formatTime(data.lastSyncAt) : '使用内置库'}`,
      data.lastSyncStatus ? `同步状态：${zhEnum(data.lastSyncStatus)}` : '',
    ].filter(Boolean);
    for (const txt of metaItems) {
      metaBar.append(elTag('span', 'mono', txt));
    }
    el('bankPendingBadge').hidden = !data.pendingReload;

    const cfg = data.syncConfig || {};
    el('bankSyncEnabled').checked = cfg.enabled !== false;
    const interval = String(cfg.intervalHours ?? 12);
    const select = el('bankSyncInterval');
    if ([...select.options].some(o => o.value === interval)) select.value = interval;
    syncDropdown(select);

    const cards = el('bankCards');
    cards.replaceChildren();
    const info = engs.dubias || {};
    const card = elTag('div', 'bank-card');
    const head = elTag('div', 'bank-card-head');
    const left = elTag('div', 'detail-title-row');
    left.append(elTag('span', 'eng-badge eng-db', 'DB'), elTag('strong', '', info.label || 'Dubias'));
    const srcPill = makePill(info.source === 'cached' ? '热更新缓存' : '内置离线库', info.source === 'cached' ? 'match' : 'unsupported');
    head.append(left, srcPill);

    const kv = elTag('div', 'bank-kv');
    const rows = [
      ['动态收录模型', typeof info.modelCount === 'number' ? `${info.modelCount} 个` : '—'],
      ['版本', info.version || info.builtAt || '—'],
      ['SHA-256', info.sha256 ? String(info.sha256).slice(0, 12) + '…' : '—'],
      ['更新时间', info.updatedAt ? formatTime(info.updatedAt) : (info.builtAt || '内置')],
      ['WASM 重排', info.rerankReady ? '已就绪' : 'JS 回退'],
    ];
    if (info.tokenizerProbes) {
      rows.push(['分词探针库', `${info.tokenizerProbes} 探针 / ${info.tokenizerClasses ?? '—'} 类`]);
    }
    for (const [k, v] of rows) {
      const r = elTag('div', 'bank-kv-row');
      r.append(elTag('span', '', k), elTag('span', 'mono', v));
      kv.append(r);
    }

    card.append(head, kv);
    cards.append(card);

    if (data.lastSyncError) {
      setStatusMessage(`最近同步提示：${data.lastSyncError}`, true);
    }
  }

  function setBusy(next) {
    busy = next;
    for (const id of ['refreshBanksBtn', 'updateBanksBtn', 'resetBanksBtn', 'saveBankSyncBtn']) {
      el(id).disabled = next;
    }
  }

  async function refresh() {
    setBusy(true);
    try {
      const data = await send('bankStatus');
      renderBanks(data, { force: true });
      return data;
    } catch (error) {
      setStatusMessage(`读取指纹库状态失败：${error.message}`, true);
      return null;
    } finally {
      setBusy(false);
    }
  }

  el('refreshBanksBtn').addEventListener('click', () => void refresh());

  el('saveBankSyncBtn').addEventListener('click', async () => {
    setBusy(true);
    try {
      const enabled = el('bankSyncEnabled').checked;
      const intervalHours = Number(el('bankSyncInterval').value);
      await send('bankSyncConfig', { enabled, intervalHours, sources: ['dubias'] });
      await refresh();
      showToast('指纹库自动同步策略已保存', 'success');
    } catch (error) {
      setStatusMessage(`保存失败：${error.message}`, true);
    } finally {
      setBusy(false);
    }
  });

  el('updateBanksBtn').addEventListener('click', async () => {
    setBusy(true);
    setStatusMessage('正在连接 Ikaleio/dubias 检查最新指纹库并校验 SHA-256…');
    try {
      const res = await send('syncBanks', { sources: ['dubias'], force: true }, 90_000);
      if (res.banks) renderBanks(res.banks);
      else await refresh();
      const msg = res.deferredReload
        ? '新指纹库已下载并校验通过，将在当前检测批次结束后自动热切换。'
        : res.updated
          ? 'Dubias 指纹库已成功热更新并加载最新模型目录！'
          : '当前已是最新指纹库，无需更新。';
      setStatusMessage(msg, false);
      showToast(msg, 'success');
      onBanksUpdated?.();
    } catch (error) {
      setStatusMessage(`同步失败（已保持原可用库不变）：${error.message}`, true);
      showToast('指纹库同步失败，已安全回退', 'error');
    } finally {
      setBusy(false);
    }
  });

  el('resetBanksBtn').addEventListener('click', async () => {
    setBusy(true);
    setStatusMessage('正在恢复插件内置 Dubias 指纹库…');
    try {
      const res = await send('resetBanks', {}, 30_000);
      if (res.banks) renderBanks(res.banks);
      else await refresh();
      setStatusMessage('已恢复为插件内置离线 Dubias 指纹库。', false);
      showToast('已恢复内置指纹库', 'success');
      onBanksUpdated?.();
    } catch (error) {
      setStatusMessage(`恢复内置库失败：${error.message}`, true);
    } finally {
      setBusy(false);
    }
  });

  return {
    renderBanks,
    refresh,
    getData: () => lastBankData,
  };
}
