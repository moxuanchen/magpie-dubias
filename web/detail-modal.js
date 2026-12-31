import { copyTextSafe } from './report-view.js';
import { syncDropdown } from './fl-dropdown.js';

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

function makeCandidateBars(candidates, { isProbability = false } = {}) {
  const wrap = elTag('div', 'candidate-list');
  if (!Array.isArray(candidates) || !candidates.length) {
    wrap.append(elTag('p', 'muted', '暂无候选排序数据。'));
    return wrap;
  }
  const scores = candidates.map(c => Number(c.probability ?? c.score ?? 0));
  const maxVal = isProbability ? 1 : Math.max(1, ...scores.map(v => Math.abs(v)));

  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i];
    const row = elTag('div', 'candidate-row');
    const top = elTag('div', 'candidate-top');
    const left = elTag('span', 'mono');
    const name = c.displayName || c.label || c.model || c.rawModel || '未知';
    const extra = c.model && c.displayName && c.displayName !== c.model ? ` (${c.model})` : '';
    left.textContent = `#${c.rank ?? (i + 1)} ${name}${extra}`;

    const right = elTag('span', 'mono muted');
    if (typeof c.probability === 'number') {
      right.textContent = pct(c.probability) + (typeof c.score === 'number' ? ` · 分数 ${numFmt(c.score, 3)}` : '');
    } else if (typeof c.score === 'number') {
      right.textContent = `分数 ${numFmt(c.score, 3)}`;
    } else {
      right.textContent = '—';
    }
    top.append(left, right);

    const bar = document.createElement('progress');
    const rawNum = Number(c.probability ?? c.score ?? 0);
    bar.max = maxVal;
    bar.value = Math.max(0, Math.min(maxVal, isProbability ? rawNum : Math.max(0, rawNum)));
    bar.setAttribute('aria-label', `${name} 得分`);

    row.append(top, bar);
    wrap.append(row);
  }
  return wrap;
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
  external: '外部 API / 中转站',
  manual: '手动盲测（免 Key）',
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

  function renderDubias(db, tokenizer) {
    const statusBadge = !db?.available
      ? makePill('未运行', 'unsupported')
      : makePill(db.rerankUsed ? 'WASM 重排已启用' : zhEnum(db.decision || '已评分'), db.rerankUsed ? 'match' : 'close');
    const sec = sectionCard('Dubias 89+ 引擎与 Tokenizer 探针', statusBadge);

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

      sec.append(elTag('div', 'subsection-label', 'Dubias Top-5 候选'));
      sec.append(makeCandidateBars((db.top5 || []).slice(0, 5), { isProbability: typeof db.top5?.[0]?.probability === 'number' }));
    }

    const tokHead = elTag('div', 'subsection-label', 'Dubias Tokenizer 分词器探针结果');
    sec.append(tokHead);
    if (!tokenizer || !tokenizer.available) {
      sec.append(elTag('p', 'muted', '未启用 Tokenizer 分词器探针，或目标接口未返回有效 usage token 计数。'));
    } else {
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
        ['预期厂商 / 一方', tokenizer.claim ? `${tokenizer.claim.vendor || '—'}${tokenizer.claim.firstParty ? ' · First-Party' : ''}` : '', false],
      ]));
      if (tokenizer.summaryZh) sec.append(elTag('p', 'muted', tokenizer.summaryZh));
    }
    return sec;
  }

  function renderRounds(rounds) {
    const sec = sectionCard('每轮响应与整数样本解析', makePill(`${Array.isArray(rounds) ? rounds.length : 0} 轮`, 'unsupported'));
    if (!Array.isArray(rounds) || !rounds.length) {
      sec.append(elTag('p', 'muted', '暂无逐轮样本统计。'));
      return sec;
    }
    const table = elTag('table', 'mini-table');
    const thead = document.createElement('thead');
    const hrow = thead.insertRow();
    for (const col of ['轮次', '语种/协议', '目标数量', '实测解析整数', '最低门槛', '样本判定']) {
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

    const sec = sectionCard('路由核验与性能 Trace 信息', routeBadge);
    const providerLabel = row.provider === 'manual' ? '手动盲测' : (row.provider || '—');
    const kindLabel = row.source === 'manual' ? '' : (row.kind ? ` (${row.kind === 'key' ? 'API Key' : '订阅'})` : '');
    const reasonLabel = row.reason ? (describeReason(row.reason) || zhEnum(row.reason)) : '无';
    sec.append(makeKvGrid([
      ['检测来源', SOURCE_LABELS[row.source] || row.source || '—', false],
      ['供应商 / 类型', `${providerLabel}${kindLabel}`, false],
      ['请求模型', row.model || '未指定（开集盲测）', true],
      ['预期标准模型', row.expected || '未指定（开集盲测）', true],
      ['接口返回模型 (response.model)', row.responseModel || '—', true],
      ['模型名虚标检测', row.modelNameMismatch ? '异常：响应 model 与请求不一致' : (row.responseModel ? '正常一致' : '—'), false],
      ['探测协议', PROTOCOL_LABELS[row.detectedProtocol] || row.detectedProtocol || '—', false],
      ['HTTP 状态', row.httpStatus ? String(row.httpStatus) : '—', true],
      ['总耗时 / 首字 TTFT', `${row.latencyMs ? `${Math.round(row.latencyMs)} ms` : '—'} / ${row.ttftMs ? `${Math.round(row.ttftMs)} ms` : '—'}`, true],
      ['输出速度', typeof row.tokensPerSec === 'number' && row.tokensPerSec > 0 ? `${row.tokensPerSec.toFixed(1)} tok/s` : '—', true],
      ['Token 消耗 (入/出/总)', row.totalTokens ? `${row.promptTokens ?? 0} / ${row.completionTokens ?? 0} / ${row.totalTokens}` : '—', true],
      ['状态说明 / 错误码', reasonLabel, false],
    ]));
    return sec;
  }

  function open(row, { canRerun = false } = {}) {
    currentRow = row;
    const rawStatus = row.displayStatus || row.status || 'pending';
    const isBlindIdentified = row.reason === 'blind_identified' || (!row.expected && rawStatus === 'match');
    const status = isBlindIdentified ? 'identified' : rawStatus;
    const targetModelText = row.expected || row.model || '未指定（开集盲测）';
    const cleanLabel = row.baseLabel || row.label || row.accountId || '检测项';
    el('detailDialogTitle').textContent = `${cleanLabel} · ${targetModelText}`;
    const pill = el('detailVerdictPill');
    pill.textContent = isBlindIdentified ? '已识别' : statusLabel(status);
    pill.dataset.status = status;

    const ev = row.evidence || {};
    el('detailSubtitle').textContent = [
      SOURCE_LABELS[row.source] || row.source,
      ev.engineMode && `方案: ${zhEnum(ev.engineMode)}`,
      ev.protocol && `协议: ${PROTOCOL_LABELS[ev.protocol] || ev.protocol}`,
      row.latencyMs && `${Math.round(row.latencyMs)} ms`,
    ].filter(Boolean).join(' · ');

    const body = el('detailContent');
    body.replaceChildren();
    if (typeof body.scrollTop === 'number') body.scrollTop = 0;

    const ens = ev.ensemble || {};
    const banner = elTag('div', 'detail-banner');
    const summaryLine = elTag('strong', '', row.summaryZh || ens.summaryZh || statusLabel(status));
    banner.append(summaryLine);
    const manualNote = row.manualNote || row.note?.manualNote || '';
    const autoNote = row.autoNote || row.note?.autoNote || '';
    if (manualNote || autoNote) {
      const noteRow = elTag('div', 'cell-tags');
      if (manualNote) noteRow.append(elTag('span', 'note-pill note-pill-manual', `手动备注：${manualNote}`));
      if (autoNote) noteRow.append(elTag('span', 'note-pill note-pill-auto', `自动备注：${autoNote}`));
      banner.append(noteRow);
    }
    if (Array.isArray(ens.detailsZh)) {
      for (const line of ens.detailsZh) {
        if (line && line !== summaryLine.textContent) banner.append(elTag('p', 'muted', line));
      }
    } else if (ens.detailsZh && ens.detailsZh !== summaryLine.textContent) {
      banner.append(elTag('p', 'muted', ens.detailsZh));
    }
    if (row.modelNameMismatch) {
      banner.append(makePill(`警告：接口返回模型为 ${row.responseModel}，与预期 ${row.expected || row.model} 不一致`, 'mismatch'));
    }
    if (ens.lunaSuspected) {
      const sig = Array.isArray(ens.lunaSignals) && ens.lunaSignals.length ? `（${ens.lunaSignals.join('、')}）` : '';
      banner.append(makePill(`检测到 Luna 降智信号${sig}`, 'luna'));
    }
    if (ens.topModelLabel || ens.topModel) {
      banner.append(elTag('span', 'muted mono', `综合归因：${ens.topModelLabel || ens.topModel} · 置信度：${zhEnum(ens.confidence)}`));
    }
    body.append(banner);

    const hasEngineEvidence = Boolean(ev.dubias?.available || ev.tokenizer?.available);
    if (row.status === 'skipped' && !hasEngineEvidence) {
      body.append(renderTelemetry(row));
    } else {
      body.append(
        renderDubias(ev.dubias, ev.tokenizer),
        renderRounds(ev.rounds),
        renderTelemetry(row),
      );
    }

    const rerunBtn = el('rerunDetailBtn');
    rerunBtn.hidden = !canRerun;
    el('detailDialog').showModal();
  }

  el('closeDetailDialogBtn').addEventListener('click', () => el('detailDialog').close());
  el('doneDetailDialogBtn').addEventListener('click', () => el('detailDialog').close());
  el('copyRowJsonBtn').addEventListener('click', async () => {
    if (!currentRow) return;
    try {
      await copyTextSafe(JSON.stringify(currentRow, null, 2));
      showToast('已复制该检测项完整诊断 JSON', 'success');
    } catch (error) {
      showToast(error.message || '复制失败', 'error');
    }
  });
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
    el('bankBtnLabel').textContent = displayCount ? `指纹库 ${displayCount}` : '指纹库';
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

  async function open() {
    setStatusMessage('');
    el('bankDialog').showModal();
    await refresh();
  }

  el('openBanksBtn').addEventListener('click', () => void open());
  el('closeBankDialogBtn').addEventListener('click', () => el('bankDialog').close());
  el('doneBankDialogBtn').addEventListener('click', () => el('bankDialog').close());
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
    open,
    getData: () => lastBankData,
  };
}
