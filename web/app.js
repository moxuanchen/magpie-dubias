import { createToastManager, copyTextSafe, createReportController, formatQuickResultSummary } from './report-view.js';
import { createDetailController, createBankController } from './detail-modal.js';
import { initLiquidGlass } from './liquid-glass.js';
import { initDropdowns, syncDropdown } from './fl-dropdown.js';
import {
  createSampleCard,
  patchSampleCard,
  renderSampleStrip,
  renderResultHero,
  extractRowSamples,
} from './sample-cards.js';

const el = id => document.getElementById(id);
const pageKey = document.querySelector('meta[name="magpie-dubias-page"]')?.content || '';

const STATUS_LABELS = {
  pending: '排队中',
  running: '检测中',
  match: '一致',
  identified: '已识别',
  close: '相近',
  luna: 'Luna 降智',
  mismatch: '建议屏蔽',
  skipped: '已跳过',
  review: '待复核',
  failed: '失败',
  unsupported: '未收录',
  cancelled: '已停止',
  interrupted: '已中断',
  completed: '已完成',
  blocked: '已屏蔽',
};

const PHASE_LABELS = {
  queued: '排队',
  requesting: '请求中',
  streaming: '生成中',
  retrying: '重试中',
  verifying_route: '核验中',
  scoring: '计算中',
  tokenizer_probe: '分词探针',
  done: '已完成',
  stopped: '已停止',
};

const ENGINE_MODE_LABELS = {
  dubias: 'Dubias',
};

const SOURCE_TAGS = {
  magpie: 'Magpie',
  external: '中转站',
  manual: '手动',
};

const REASON_MESSAGES = {
  page_expired: '服务已重启，正在重连…',
  forbidden: '权限受限',
  admin_required: '只读模式，需配置 admin-key',
  gateway_unavailable: 'Magpie 网关未连接',
  run_busy: '已有检测运行中',
  write_busy: '正在执行账号操作',
  invalid_cron: 'Cron 格式无效',
  invalid_concurrency: '并发须为 1–6',
  invalid_selection: '检测范围无效',
  invalid_request: '参数有误',
  no_targets: '无可检测目标',
  blind_identified: '开集盲测识别',
  quota_exhausted: '额度已用完',
  rate_limited: '429 限流',
  timeout: '请求超时',
  route_unverified: '路由未确认',
  invalid_sample: '有效样本不足',
  outside_library_or_incompatible: '库外/拒判',
  insufficient_margin_over_rival: '候选接近',
  below_absolute_probability_floor: '置信度不足',
  cancelled: '已手动停止',
  host_restarted: '服务重启中断',
};

const timeFormatter = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Shanghai',
  dateStyle: 'short',
  timeStyle: 'medium',
});

function formatTime(value) {
  if (!value) return '—';
  const date = typeof value === 'number' ? new Date(value) : new Date(String(value));
  if (Number.isNaN(date.getTime())) return String(value);
  return timeFormatter.format(date);
}

const statusLabel = status => STATUS_LABELS[status] || status || '—';
const describeReason = code => (code ? (REASON_MESSAGES[code] || code) : '');

function rowVerdictInfo(row) {
  const raw = row?.displayStatus || row?.status || 'pending';
  if (row?.reason === 'blind_identified' || (!row?.expected && raw === 'match')) {
    return { status: 'identified', label: '已识别' };
  }
  return { status: raw, label: statusLabel(raw) };
}

function pct(val) {
  if (typeof val !== 'number' || Number.isNaN(val)) return '—';
  const normalized = val <= 1 && val >= 0 ? val * 100 : val;
  return `${normalized.toFixed(1)}%`;
}

function getNotes(item) {
  return {
    manualNote: item?.manualNote || item?.note?.manualNote || '',
    autoNote: item?.autoNote || item?.note?.autoNote || '',
    autoTag: item?.autoTag || item?.note?.autoTag || '',
  };
}

function getSyncedAlias(item) {
  const recorded = item?.magpieSyncedAlias || item?.note?.magpieSyncedAlias || '';
  if (recorded) return recorded;
  if (item?.baseLabel && item?.label && item.baseLabel !== item.label) {
    return item.label;
  }
  return '';
}

function displayAccountLabel(item) {
  if (!item) return '—';
  return item.baseLabel || item.label || item.accountId || item.id || '—';
}

function makeTag(text, tone) {
  const span = document.createElement('span');
  span.className = 'mini-tag';
  if (tone) span.dataset.tone = tone;
  span.textContent = text;
  return span;
}

const ENGINE_CODE_NAMES = {
  DB: 'Dubias',
};

function formatEngineTooltip(engines) {
  const names = (Array.isArray(engines) ? engines : [])
    .map(code => ENGINE_CODE_NAMES[code] || code)
    .filter(Boolean);
  return names.length ? `支持：${names.join(' / ')}` : '暂未收录指纹';
}

const showToast = createToastManager(el('toastRegion'));

function showNotice(text, tone = 'info') {
  const bar = el('noticeBar');
  el('noticeText').textContent = text || '';
  bar.dataset.tone = tone;
  bar.hidden = !text;
}

async function send(op, params = {}, timeout = 45_000) {
  const response = await fetch('v1/page', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Magpie-Dubias-Page': pageKey,
    },
    body: JSON.stringify({ op, ...params }),
    signal: AbortSignal.timeout(timeout),
  });
  let data = {};
  try {
    data = await response.json();
  } catch {
    data = {};
  }
  if (response.status === 403 && data.error === 'page_expired') {
    showNotice(REASON_MESSAGES.page_expired, 'error');
    setTimeout(() => location.reload(), 600);
    throw new Error(REASON_MESSAGES.page_expired);
  }
  if (!response.ok) {
    const rawMsg = typeof data.message === 'string' && data.message.trim() ? data.message.trim() : '';
    const rawIsCode = !rawMsg || rawMsg === data.error || Boolean(REASON_MESSAGES[rawMsg]);
    const mapped = REASON_MESSAGES[rawMsg] || REASON_MESSAGES[data.error] || '';
    const msg = rawIsCode
      ? (mapped || rawMsg || `请求失败（HTTP ${response.status}）`)
      : rawMsg;
    throw new Error(msg);
  }
  return data;
}

const safe = fn => void Promise.resolve().then(fn).catch(err => showNotice(err.message || '操作失败', 'error'));

// =========================================================================
// FlClash Appearance & Liquid Glass Shader Controller
// =========================================================================
const appearance = initLiquidGlass({
  onThemeLabel(label) {
    const node = el('themeLabel');
    if (node) node.textContent = label;
  },
});
initDropdowns(document);

function syncAppearanceUi() {
  const st = appearance.getState();
  for (const btn of el('liquidGlassModes').querySelectorAll('button[role="radio"]')) {
    btn.setAttribute('aria-checked', String(btn.dataset.glass === st.liquidGlass));
  }
  for (const btn of el('themeModeGroup').querySelectorAll('button[role="radio"]')) {
    btn.setAttribute('aria-checked', String(btn.dataset.themeMode === st.themeMode));
  }
  for (const btn of el('accentSwatches').querySelectorAll('button[role="radio"]')) {
    btn.setAttribute('aria-checked', String(btn.dataset.accent === st.accent));
  }
  for (const btn of el('colorStyleGroup').querySelectorAll('button[role="radio"]')) {
    btn.setAttribute('aria-checked', String(btn.dataset.colorStyle === st.style));
  }
  el('pureBlackToggle').checked = Boolean(st.pureBlack);
  const themeBtn = el('themeToggle');
  themeBtn.dataset.themeMode = st.themeMode || 'auto';
  const modeLabel = st.themeMode === 'light' ? '浅色' : st.themeMode === 'dark' ? '深色' : '自动';
  themeBtn.title = `主题明暗：${modeLabel}（点击切换）`;
  themeBtn.setAttribute('aria-label', `当前主题：${modeLabel}，点击切换`);
}

syncAppearanceUi();

el('themeToggle').addEventListener('click', () => {
  appearance.cycleThemeMode();
  syncAppearanceUi();
});

el('liquidGlassModes').addEventListener('click', event => {
  const btn = event.target.closest('button[role="radio"]');
  if (!btn?.dataset.glass) return;
  appearance.setLiquidGlass(btn.dataset.glass);
  syncAppearanceUi();
  appearance.updateWorkTabsLens(false);
});

el('themeModeGroup').addEventListener('click', event => {
  const btn = event.target.closest('button[role="radio"]');
  if (!btn?.dataset.themeMode) return;
  appearance.setThemeMode(btn.dataset.themeMode);
  syncAppearanceUi();
});

el('accentSwatches').addEventListener('click', event => {
  const btn = event.target.closest('button[role="radio"]');
  if (!btn?.dataset.accent) return;
  appearance.setAccent(btn.dataset.accent);
  syncAppearanceUi();
});

el('colorStyleGroup').addEventListener('click', event => {
  const btn = event.target.closest('button[role="radio"]');
  if (!btn?.dataset.colorStyle) return;
  appearance.setStyle(btn.dataset.colorStyle);
  syncAppearanceUi();
});

el('pureBlackToggle').addEventListener('change', () => {
  appearance.setPureBlack(el('pureBlackToggle').checked);
  syncAppearanceUi();
});

// =========================================================================
// Application State
// =========================================================================
let appState = null;
let busy = false;
let polling = false;
let loadingMore = false;
let stoppingRunId = '';

// Tab 1 (Magpie) state
let activeProvider = 'codex';
let providersList = [];
let accountOptions = [];
let selectedAccounts = null;
let accountStatusFilter = 'all';
let accountPage = 1;
const ACCOUNTS_PER_PAGE = 20;
let accountsLoaded = false;
let lastAnomalyAccountIds = [];

// Quick groups
let accountGroups = [];
let modelGroups = [];
let activeAccountGroupKey = 'available';
let activeModelGroupKey = 'all';
let pendingGroupKind = 'account';

// Models
let modelOptions = [];
let chosenModels = null; // null => all supported models
let lastEstimate = null;

// Settings
let engineMode = 'dubias';
let protocol = 'multilingual3';
let tokenizerProbe = false;
let includeExhausted = false;
let skipExhausted = true;
let skipRateLimited = true;
let autoNote = true;
let syncMagpieAlias = true;

// Note editing state
let editingNoteAccountId = '';
let editingNoteIsMagpieSub = false;

// Tab 2 (External API / Relay) state
let externalProfiles = [];
let editingProfileId = '';
let editingProfileHasSavedKey = false;
let editingProfileKeyMask = '';
let clearSavedKeyFlag = false;
let probedExternalModels = [];
const chosenExternalModels = new Set();
let externalQueue = [];

// Tab 3 (Manual Blind Test) state
let lastManualScore = null;
let manualPromptsLoaded = false;

// Live Streaming Stage state
let focusedLaneRowId = null;
let latestLiveProgress = null;
let livePollTimer = null;
let livePollInFlight = false;
let activeSettingsTab = 'general';

// Results state
let selectedRunId = '';
let shownRun = null;
let shownRows = [];
let statusFilter = 'all';
let nextAfter = null;
let loadedPages = 1;
const selectedRowIds = new Set();
let detailsError = '';
let lastTableRenderSig = '';
let lastBlockedSig = '';
let previewRev = 0;
let stateRev = 0;
let detailsRev = 0;

function batchLabel(run) {
  if (!run) return '未知批次';
  const src = SOURCE_TAGS[run.source] || run.source || 'Magpie';
  const origin = run.mode === 'disabled' ? '未启用复检' : run.origin === 'scheduled' ? '巡检' : '手动';
  return `[${src}] ${formatTime(run.startedAt)} · ${origin} · ${statusLabel(run.status)}`;
}

// =========================================================================
// Controllers
// =========================================================================
const reportCtrl = createReportController({
  el,
  send,
  formatTime,
  statusLabel,
  batchLabel,
  showToast,
  onError: msg => showNotice(msg, 'error'),
});

const detailCtrl = createDetailController({
  el,
  statusLabel,
  describeReason,
  showToast,
  onRerunRow: row => rerunRows([row]),
});

const bankCtrl = createBankController({
  el,
  send,
  formatTime,
  showToast,
  onBanksUpdated: () => {
    safe(async () => {
      await loadPreview();
      await refreshState();
    });
  },
});

// =========================================================================
// Header Modals, Settings Tabs & Status
// =========================================================================
function bindTablistArrowKeys(container, buttonSelector, onPick) {
  container.addEventListener('keydown', event => {
    if (!['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(event.key)) return;
    const buttons = [...container.querySelectorAll(buttonSelector)].filter(b => !b.disabled && !b.hidden);
    const currentIdx = buttons.indexOf(event.target.closest?.(buttonSelector));
    if (currentIdx < 0 || !buttons.length) return;
    event.preventDefault();
    let nextIdx = currentIdx;
    if (event.key === 'ArrowRight') nextIdx = (currentIdx + 1) % buttons.length;
    else if (event.key === 'ArrowLeft') nextIdx = (currentIdx - 1 + buttons.length) % buttons.length;
    else if (event.key === 'Home') nextIdx = 0;
    else if (event.key === 'End') nextIdx = buttons.length - 1;
    const target = buttons[nextIdx];
    onPick(target);
    if (typeof target.focus === 'function') target.focus();
  });
}

function setSettingsTab(tab) {
  activeSettingsTab = tab;
  for (const btn of el('settingsTabs').querySelectorAll('.modal-tab')) {
    const selected = btn.dataset.settingsTab === tab;
    btn.setAttribute('aria-selected', String(selected));
    btn.tabIndex = selected ? 0 : -1;
  }
  el('settingsPaneGeneral').hidden = tab !== 'general';
  el('settingsPaneAppearance').hidden = tab !== 'appearance';
  el('settingsPaneSchedule').hidden = tab !== 'schedule';
  el('settingsPaneMaintenance').hidden = tab !== 'maintenance';
  const dlgBody = el('settingsDialog').querySelector?.('.modal-body');
  if (dlgBody && typeof dlgBody.scrollTop === 'number') dlgBody.scrollTop = 0;
  if (tab === 'schedule') void bankCtrl.refresh();
  if (tab === 'maintenance') void reportCtrl.loadForSettings(selectedRunId, appState?.history || []);
}

el('settingsTabs').addEventListener('click', event => {
  const btn = event.target.closest('.modal-tab');
  if (!btn?.dataset.settingsTab) return;
  setSettingsTab(btn.dataset.settingsTab);
});

bindTablistArrowKeys(el('settingsTabs'), '.modal-tab', btn => setSettingsTab(btn.dataset.settingsTab));
setSettingsTab(activeSettingsTab);

function applySettingsToLocalVars(s) {
  if (!s) return;
  tokenizerProbe = Boolean(s.tokenizerProbe);
  includeExhausted = Boolean(s.includeExhausted);
  skipExhausted = s.skipExhausted !== false;
  skipRateLimited = s.skipRateLimited !== false;
  autoNote = s.autoNote !== false;
  syncMagpieAlias = s.syncMagpieAlias !== false;
  el('concurrency').value = s.concurrency ?? 3;
  el('staggerSeconds').value = Math.round((s.staggerMs ?? 1000) / 1000);
  syncEngineUi();
}

function syncSettingsFormFromState() {
  if (appState?.settings) applySettingsToLocalVars(appState.settings);
  el('saveSettingsBtn').dataset.dirty = 'false';
}

el('dismissNoticeBtn').addEventListener('click', () => showNotice(''));
el('openSettingsBtn').addEventListener('click', () => {
  syncSettingsFormFromState();
  el('settingsDialog').showModal();
  if (activeSettingsTab === 'schedule') void bankCtrl.refresh();
  if (activeSettingsTab === 'maintenance') void reportCtrl.loadForSettings(selectedRunId, appState?.history || []);
});
el('closeSettingsDialogBtn').addEventListener('click', () => el('settingsDialog').close());
el('settingsDialog').addEventListener('close', () => {
  syncSettingsFormFromState();
});
for (const id of ['tokenizerProbe', 'includeExhausted', 'skipExhausted', 'skipRateLimited', 'autoNote', 'syncMagpieAlias', 'concurrency', 'staggerSeconds']) {
  el(id).addEventListener('change', () => {
    el('saveSettingsBtn').dataset.dirty = 'true';
  });
}
el('concurrency').addEventListener('input', () => { el('saveSettingsBtn').dataset.dirty = 'true'; });
el('staggerSeconds').addEventListener('input', () => { el('saveSettingsBtn').dataset.dirty = 'true'; });

el('copyAdminKeyHintBtn').addEventListener('click', async () => {
  const hint = el('adminKeyPathHint').textContent || 'magpie-dubias/admin-key';
  try {
    await copyTextSafe(hint);
    showToast('已复制路径提示', 'success');
  } catch (err) {
    showToast(err.message || '复制失败', 'error');
  }
});

function renderHeaderStatus(state) {
  const conn = el('connectionBadge');
  const gw = el('gatewayBadge');

  if (!state) {
    conn.hidden = false;
    conn.dataset.status = 'unavailable';
    conn.textContent = '连接断开';
    gw.hidden = true;
    return;
  }

  conn.hidden = true;
  conn.dataset.status = 'connected';
  conn.textContent = '已连接';

  const reachable = Boolean(state?.gateway?.reachable);
  gw.hidden = false;
  gw.dataset.status = reachable ? 'connected' : 'unavailable';
  gw.textContent = reachable ? '已连接' : '网关断开';
  gw.title = state?.gateway?.error || state?.gateway?.url || '插件与 Magpie 网关已连接';

  const canManage = Boolean(state?.manage);
  const settingsAdminPill = el('settingsAdminPill');
  settingsAdminPill.textContent = canManage ? '可管理启停' : '只读检测模式';
  settingsAdminPill.dataset.status = canManage ? 'match' : 'review';
  el('adminKeyPathHint').textContent = state?.adminKeyPath || '~/.config/magpie/magpie-dubias/admin-key';
}

// =========================================================================
// Workbench 3-Tab Switcher
// =========================================================================
function selectWorkTab(tab) {
  for (const item of el('workTabs').querySelectorAll('.work-tab')) {
    const selected = item.dataset.worktab === tab;
    item.setAttribute('aria-selected', String(selected));
    item.tabIndex = selected ? 0 : -1;
  }
  el('panelMagpie').hidden = tab !== 'magpie';
  el('panelExternal').hidden = tab !== 'external';
  el('panelManual').hidden = tab !== 'manual';
  appearance.updateWorkTabsLens(true);
  if (tab === 'external' && !externalProfiles.length) safe(loadExternalProfiles);
  if (tab === 'manual' && !manualPromptsLoaded) safe(() => loadManualChallenge(false));
}

el('workTabs').addEventListener('click', event => {
  const btn = event.target.closest('.work-tab');
  if (!btn || btn.getAttribute('aria-selected') === 'true') return;
  selectWorkTab(btn.dataset.worktab);
});
bindTablistArrowKeys(el('workTabs'), '.work-tab', btn => selectWorkTab(btn.dataset.worktab));
for (const item of el('workTabs').querySelectorAll('.work-tab')) {
  item.tabIndex = item.getAttribute('aria-selected') === 'true' ? 0 : -1;
}

// =========================================================================
// Engine & Settings Sync
// =========================================================================
function syncEngineUi() {
  el('tokenizerProbe').checked = tokenizerProbe;
  el('includeExhausted').checked = includeExhausted;
  el('skipExhausted').checked = skipExhausted;
  el('skipRateLimited').checked = skipRateLimited;
  el('autoNote').checked = autoNote;
  el('syncMagpieAlias').checked = syncMagpieAlias;
}

el('saveSettingsBtn').addEventListener('click', () => {
  perform(async () => {
    const concEl = el('concurrency');
    const stagEl = el('staggerSeconds');
    if (!concEl.reportValidity() || !stagEl.reportValidity()) return;
    const concurrency = Math.max(1, Math.min(6, Math.round(concEl.valueAsNumber || 3)));
    const staggerMs = Math.max(0, Math.min(60_000, Math.round((stagEl.valueAsNumber || 0) * 1000)));
    tokenizerProbe = el('tokenizerProbe').checked;
    includeExhausted = el('includeExhausted').checked;
    skipExhausted = el('skipExhausted').checked;
    skipRateLimited = el('skipRateLimited').checked;
    autoNote = el('autoNote').checked;
    syncMagpieAlias = el('syncMagpieAlias').checked;

    const updated = await send('settings', {
      concurrency,
      staggerMs,
      engineMode,
      protocol,
      tokenizerProbe,
      includeExhausted,
      skipExhausted,
      skipRateLimited,
      autoNote,
      syncMagpieAlias,
    });
    const mergedSettings = {
      tokenizerProbe,
      includeExhausted,
      skipExhausted,
      skipRateLimited,
      autoNote,
      syncMagpieAlias: updated.syncMagpieAlias !== undefined ? Boolean(updated.syncMagpieAlias) : syncMagpieAlias,
      concurrency: updated.concurrency ?? concurrency,
      staggerMs: updated.staggerMs ?? staggerMs,
    };
    if (appState) appState.settings = { ...(appState.settings || {}), ...mergedSettings };
    applySettingsToLocalVars(mergedSettings);
    el('saveSettingsBtn').dataset.dirty = 'false';
    renderAccounts();
    await loadPreview();
    el('settingsDialog').close();
    showToast('设置已保存', 'success');
  });
});

function renderMagpieAliasUi(info = appState?.magpieAlias) {
  const statusEl = el('magpieAliasStatus');
  const clearBtn = el('clearMagpieAliasesBtn');
  if (!info) {
    statusEl.textContent = '正在检测 Magpie CLI…';
    statusEl.dataset.status = 'pending';
    clearBtn.disabled = true;
    return;
  }
  const available = Boolean(info.available);
  const syncedCount = Number(info.syncedCount || 0);
  if (available) {
    statusEl.textContent = `Magpie 别名同步可用 · 已同步 ${syncedCount} 个`;
    statusEl.dataset.status = 'connected';
  } else {
    statusEl.textContent = '未检测到 Magpie CLI';
    statusEl.dataset.status = 'unavailable';
  }
  clearBtn.disabled = busy || !available || syncedCount <= 0;
  const singleClearBtn = el('clearSingleMagpieAliasBtn');
  if (singleClearBtn) singleClearBtn.disabled = busy || singleClearBtn.hidden || !available;
}

function applyMagpieAliasState(info) {
  if (!info) return;
  if (appState) appState.magpieAlias = info;
  renderMagpieAliasUi(info);
}

function confirmClearAliasesModal(syncedCount) {
  const dialog = el('confirmClearAliasesDialog');
  el('confirmClearAliasesSummary').textContent = `确认还原全部 ${syncedCount} 个已同步账号的 Magpie 原别名？`;
  return new Promise(resolve => {
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'confirm'), { once: true });
    dialog.returnValue = '';
    dialog.showModal();
  });
}
el('cancelClearAliasesBtn').addEventListener('click', () => el('confirmClearAliasesDialog').close('cancel'));
el('applyClearAliasesBtn').addEventListener('click', () => el('confirmClearAliasesDialog').close('confirm'));

el('clearMagpieAliasesBtn').addEventListener('click', () => {
  const info = appState?.magpieAlias;
  if (!info?.available || !(info.syncedCount > 0)) return;
  perform(async () => {
    if (!await confirmClearAliasesModal(info.syncedCount)) return;
    const res = await send('clearMagpieAliases', {}, 60_000);
    if (res.magpieAlias) applyMagpieAliasState(res.magpieAlias);
    const reverted = res.reverted ?? 0;
    const failed = res.failed ?? 0;
    if (failed > 0) {
      showToast(`已还原 ${reverted} 个 Magpie 别名，失败 ${failed} 个`, 'error');
    } else {
      showToast(`已还原 ${reverted} 个 Magpie 账号原别名`, 'success');
    }
    await Promise.all([loadPreview(), refreshState()]);
    if (selectedRunId) await loadDetails();
  });
});

// =========================================================================
// Quick Groups (Account Groups & Model Groups)
// =========================================================================
function syncGroupsFromData(groupsObj) {
  if (!groupsObj) return;
  if (Array.isArray(groupsObj.accountGroups)) accountGroups = groupsObj.accountGroups;
  if (Array.isArray(groupsObj.modelGroups)) modelGroups = groupsObj.modelGroups;
  renderAccountGroupBar();
  renderModelGroupBar();
}

function makeCustomGroupChip(group, isActive, onApply, onDelete) {
  const wrap = document.createElement('span');
  wrap.className = 'group-chip-wrap';
  wrap.dataset.active = String(isActive);
  wrap.dataset.groupKey = `custom:${group.id}:${group.name}:${group.items?.length || 0}`;

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'group-chip';
  btn.setAttribute('aria-pressed', String(isActive));
  btn.textContent = `${group.name} (${group.items?.length || 0})`;
  btn.addEventListener('click', onApply);

  const del = document.createElement('button');
  del.type = 'button';
  del.className = 'group-chip-del';
  del.setAttribute('aria-label', `删除分组 ${group.name}`);
  del.textContent = '×';
  del.addEventListener('click', onDelete);

  wrap.append(btn, del);
  return wrap;
}

function renderAccountGroupBar() {
  const bar = el('accountGroupBar');
  const builtins = [
    ['available', '全部可用'],
    ['anomaly', lastAnomalyAccountIds.length ? `上次异常 (${lastAnomalyAccountIds.length})` : '上次异常'],
  ];
  const expectedKeys = [
    ...builtins.map(([key]) => `builtin:${key}`),
    ...accountGroups.map(grp => `custom:${grp.id}:${grp.name}:${grp.items?.length || 0}`),
  ];

  const existing = bar.children;
  if (existing.length === expectedKeys.length && expectedKeys.every((k, i) => existing[i]?.dataset?.groupKey === k)) {
    builtins.forEach(([key, label], i) => {
      const btn = existing[i];
      btn.setAttribute('aria-pressed', String(activeAccountGroupKey === key));
      if (btn.textContent !== label) btn.textContent = label;
    });
    accountGroups.forEach((grp, idx) => {
      const wrap = existing[builtins.length + idx];
      const isActive = activeAccountGroupKey === `custom:${grp.id}`;
      wrap.dataset.active = String(isActive);
      const btn = wrap.querySelector('.group-chip');
      if (btn) btn.setAttribute('aria-pressed', String(isActive));
    });
    return;
  }

  const nodes = builtins.map(([key, label]) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'group-chip';
    btn.dataset.builtin = key;
    btn.dataset.groupKey = `builtin:${key}`;
    btn.setAttribute('aria-pressed', String(activeAccountGroupKey === key));
    btn.textContent = label;
    btn.addEventListener('click', () => applyBuiltinAccountGroup(key));
    return btn;
  });

  for (const grp of accountGroups) {
    const gKey = `custom:${grp.id}`;
    const gid = grp.id;
    nodes.push(makeCustomGroupChip(
      grp,
      activeAccountGroupKey === gKey,
      () => applyCustomAccountGroup(accountGroups.find(g => g.id === gid) || grp),
      () => deleteSavedGroup(gid),
    ));
  }
  bar.replaceChildren(...nodes);
}

function applyBuiltinAccountGroup(key) {
  activeAccountGroupKey = key;
  accountPage = 1;
  if (key === 'codex') {
    activeProvider = 'codex';
    accountStatusFilter = 'all';
    selectedAccounts = null;
    renderProviderTabs();
    renderAccountGroupBar();
    safe(loadPreview);
    return;
  }
  if (key === 'available') {
    accountStatusFilter = 'all';
    selectedAccounts = new Set(accountOptions.filter(isAccountSelectable).map(a => a.id));
  } else if (key === 'enabled') {
    accountStatusFilter = 'enabled';
    selectedAccounts = new Set(accountOptions.filter(a => a.enabled && isAccountSelectable(a)).map(a => a.id));
  } else if (key === 'disabled') {
    accountStatusFilter = 'disabled';
    selectedAccounts = new Set(accountOptions.filter(a => !a.enabled && isAccountSelectable(a)).map(a => a.id));
  } else if (key === 'anomaly') {
    if (!lastAnomalyAccountIds.length) {
      showToast('暂无上次异常账号记录', 'info');
      renderAccountGroupBar();
      return;
    }
    accountStatusFilter = 'all';
    selectedAccounts = new Set(lastAnomalyAccountIds);
    // Ensure all anomaly accounts are reachable if outside current provider
    const visibleIds = new Set(accountOptions.map(a => a.id));
    if (lastAnomalyAccountIds.some(id => !visibleIds.has(id)) && activeProvider !== 'all') {
      activeProvider = 'all';
      renderProviderTabs();
    }
  }
  renderAccountGroupBar();
  renderAccounts();
  safe(loadPreview);
}

function applyCustomAccountGroup(grp) {
  activeAccountGroupKey = `custom:${grp.id}`;
  accountStatusFilter = 'all';
  accountPage = 1;
  selectedAccounts = new Set(Array.isArray(grp.items) ? grp.items : []);
  if (grp.provider && grp.provider !== activeProvider) {
    activeProvider = grp.provider;
    renderProviderTabs();
  }
  renderAccountGroupBar();
  renderAccounts();
  safe(loadPreview);
}

function matchModelBuiltin(key, model) {
  const id = String(model.id || '').toLowerCase();
  const base = id.includes('/') ? id.split('/').pop() : id;
  if (key === 'gpt_main') return model.supported !== false && (/^gpt-[56789]/.test(base) || /^o[34]/.test(base));
  if (key === 'gpt_all') return /^(gpt-|o[134]|chatgpt)/.test(base);
  if (key === 'claude') return base.includes('claude');
  if (key === 'gemini') return base.includes('gemini');
  return true;
}

function renderModelGroupBar() {
  const bar = el('modelGroupBar');
  const familySpecs = [
    ['gpt_main', 'GPT 主力'],
    ['gpt_all', 'GPT 全系'],
    ['claude', 'Claude'],
    ['gemini', 'Gemini'],
  ];
  const builtins = [];
  if (accountsLoaded) {
    for (const [key, label] of familySpecs) {
      if (modelOptions.some(m => matchModelBuiltin(key, m))) {
        builtins.push([key, label]);
      }
    }
  }
  builtins.push(['all', '全部']);

  const expectedKeys = [
    ...builtins.map(([key]) => `builtin:${key}`),
    ...modelGroups.map(grp => `custom:${grp.id}:${grp.name}:${grp.items?.length || 0}`),
  ];
  const existing = bar.children;
  if (existing.length === expectedKeys.length && expectedKeys.every((k, i) => existing[i]?.dataset?.groupKey === k)) {
    builtins.forEach(([key], i) => {
      existing[i].setAttribute('aria-pressed', String(activeModelGroupKey === key));
    });
    modelGroups.forEach((grp, idx) => {
      const wrap = existing[builtins.length + idx];
      const isActive = activeModelGroupKey === `custom:${grp.id}`;
      wrap.dataset.active = String(isActive);
      const btn = wrap.querySelector('.group-chip');
      if (btn) btn.setAttribute('aria-pressed', String(isActive));
    });
    return;
  }

  const nodes = builtins.map(([key, label]) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'group-chip';
    btn.dataset.builtin = key;
    btn.dataset.groupKey = `builtin:${key}`;
    btn.setAttribute('aria-pressed', String(activeModelGroupKey === key));
    btn.textContent = label;
    btn.addEventListener('click', () => applyBuiltinModelGroup(key));
    return btn;
  });

  for (const grp of modelGroups) {
    const gKey = `custom:${grp.id}`;
    const gid = grp.id;
    nodes.push(makeCustomGroupChip(
      grp,
      activeModelGroupKey === gKey,
      () => applyCustomModelGroup(modelGroups.find(g => g.id === gid) || grp),
      () => deleteSavedGroup(gid),
    ));
  }
  bar.replaceChildren(...nodes);
}

function applyBuiltinModelGroup(key) {
  activeModelGroupKey = key;
  if (key === 'all') {
    chosenModels = null;
  } else {
    const matched = modelOptions.filter(m => m.supported !== false && matchModelBuiltin(key, m));
    if (!matched.length) {
      showToast('当前账号下无该系列模型', 'info');
      chosenModels = new Set();
    } else {
      chosenModels = new Set(matched.map(m => m.id));
    }
  }
  renderModelGroupBar();
  renderModels();
  if (hasNoSelectedModels()) {
    ++previewRev;
    updateEstimateDisplay();
    updateButtons();
  } else {
    safe(loadPreview);
  }
}

function applyCustomModelGroup(grp) {
  activeModelGroupKey = `custom:${grp.id}`;
  chosenModels = new Set(Array.isArray(grp.items) ? grp.items : []);
  renderModelGroupBar();
  renderModels();
  if (hasNoSelectedModels()) {
    ++previewRev;
    updateEstimateDisplay();
    updateButtons();
  } else {
    safe(loadPreview);
  }
}

function isModelChecked(model) {
  if (model?.supported === false) return false;
  if (chosenModels === null) return true;
  return chosenModels.has(model.id);
}

function hasNoSelectedModels() {
  if (chosenModels === null) return false;
  if (chosenModels.size === 0) return true;
  return accountsLoaded && !modelOptions.some(m => chosenModels.has(m.id));
}

function selectedModelIdsForApi() {
  if (chosenModels === null) return [];
  if (chosenModels.size === 0) return null;
  return [...chosenModels].sort();
}

function openSaveGroupDialog(kind) {
  pendingGroupKind = kind;
  const items = kind === 'account'
    ? (currentAccountIdsForApi() ?? accountOptions.filter(isAccountSelectable).map(a => a.id))
    : (chosenModels === null ? modelOptions.filter(m => m.supported !== false).map(m => m.id) : [...chosenModels]);
  if (!items.length) {
    showToast(kind === 'account' ? '请先勾选至少 1 个账号' : '请先勾选至少 1 个模型', 'info');
    return;
  }
  el('groupDialogTitle').textContent = kind === 'account' ? '保存账号分组' : '保存模型分组';
  el('groupDialogSummary').textContent = `已选 ${items.length} 项`;
  el('groupNameInput').value = '';
  el('groupDialog').showModal();
  el('groupNameInput').focus();
}

function deleteSavedGroup(id) {
  perform(async () => {
    const res = await send('deleteGroup', { id });
    syncGroupsFromData(res.groups);
    showToast('分组已删除', 'info');
  });
}

el('saveAccountGroupBtn').addEventListener('click', () => {
  if (el('settingsDialog').open) el('settingsDialog').close();
  openSaveGroupDialog('account');
});
el('saveModelGroupBtn').addEventListener('click', () => {
  if (el('settingsDialog').open) el('settingsDialog').close();
  openSaveGroupDialog('model');
});
el('closeGroupDialogBtn').addEventListener('click', () => el('groupDialog').close());
el('cancelGroupBtn').addEventListener('click', () => el('groupDialog').close());
el('groupNameInput').addEventListener('keydown', e => {
  if (e.key === 'Enter' && !e.isComposing) el('confirmGroupBtn').click();
});
el('confirmGroupBtn').addEventListener('click', () => {
  const name = el('groupNameInput').value.trim();
  if (!name) { showToast('请输入分组名称', 'error'); return; }
  const items = pendingGroupKind === 'account'
    ? (currentAccountIdsForApi() ?? accountOptions.filter(isAccountSelectable).map(a => a.id))
    : (chosenModels === null ? modelOptions.filter(m => m.supported !== false).map(m => m.id) : [...chosenModels]);
  perform(async () => {
    const res = await send('saveGroup', {
      kind: pendingGroupKind,
      name,
      items,
      provider: pendingGroupKind === 'account' ? activeProvider : undefined,
    });
    syncGroupsFromData(res.groups);
    if (res.group?.id) {
      if (pendingGroupKind === 'account') activeAccountGroupKey = `custom:${res.group.id}`;
      else activeModelGroupKey = `custom:${res.group.id}`;
      renderAccountGroupBar();
      renderModelGroupBar();
    }
    el('groupDialog').close();
    showToast(`已保存分组「${name}」`, 'success');
  });
});

// =========================================================================
// Account Note Editor (Inline Pencil)
// =========================================================================
function openNoteEditor(accountId, label, item) {
  editingNoteAccountId = accountId;
  const liveAcc = accountOptions.find(a => a.id === accountId);
  const kind = item?.kind || liveAcc?.kind || '';
  const syncedAlias = getSyncedAlias(item) || getSyncedAlias(liveAcc);
  editingNoteIsMagpieSub = kind === 'account' && Boolean(appState?.magpieAlias?.available);

  const { manualNote, autoNote: aNote } = getNotes(item);
  el('noteAccountLabel').textContent = label || displayAccountLabel(item || liveAcc) || accountId;
  el('manualNoteInput').value = manualNote;
  el('clearAutoNoteChk').checked = false;
  el('autoNotePreviewBox').hidden = !aNote;
  el('autoNotePreviewText').textContent = aNote;

  el('magpieAliasNoteBox').hidden = !editingNoteIsMagpieSub;
  el('magpieSyncedAliasRow').hidden = !editingNoteIsMagpieSub || !syncedAlias;
  el('magpieSyncedAliasPreview').textContent = syncedAlias;
  el('clearSingleMagpieAliasBtn').hidden = !editingNoteIsMagpieSub || !syncedAlias;
  el('clearSingleMagpieAliasBtn').disabled = busy || !editingNoteIsMagpieSub || !syncedAlias;
  el('syncNoteToMagpieChk').checked = false;

  el('noteDialog').showModal();
  el('manualNoteInput').focus();
  if (typeof el('manualNoteInput').select === 'function') el('manualNoteInput').select();
}

el('closeNoteDialogBtn').addEventListener('click', () => el('noteDialog').close());
el('cancelNoteBtn').addEventListener('click', () => el('noteDialog').close());
el('manualNoteInput').addEventListener('keydown', e => {
  if (e.key === 'Enter' && !e.isComposing) el('saveNoteBtn').click();
});
el('saveNoteBtn').addEventListener('click', () => {
  if (!editingNoteAccountId) return;
  const accountId = editingNoteAccountId;
  const manualNote = el('manualNoteInput').value.trim();
  const clearAutoNote = el('clearAutoNoteChk').checked;
  const syncToMagpie = editingNoteIsMagpieSub && el('syncNoteToMagpieChk').checked;
  perform(async () => {
    const payload = {
      accountId,
      manualNote,
      clearAutoNote,
    };
    if (syncToMagpie) payload.syncToMagpie = true;
    const res = await send('saveAccountNote', payload);
    if (res.magpieAlias) applyMagpieAliasState(res.magpieAlias);
    const updatedNote = res.note || { manualNote, autoNote: clearAutoNote ? '' : undefined };
    const applyNoteUpdate = target => {
      target.manualNote = updatedNote.manualNote ?? manualNote;
      if (updatedNote.autoNote !== undefined) target.autoNote = updatedNote.autoNote;
      if (updatedNote.magpieSyncedAlias !== undefined) target.magpieSyncedAlias = updatedNote.magpieSyncedAlias;
      if (updatedNote.magpieBaseAlias !== undefined) target.magpieBaseAlias = updatedNote.magpieBaseAlias;
      if (updatedNote.magpieSyncedAt !== undefined) target.magpieSyncedAt = updatedNote.magpieSyncedAt;
      if (res.magpieSync?.ok && res.magpieSync.alias) {
        target.label = res.magpieSync.alias;
        target.magpieSyncedAlias = res.magpieSync.alias;
      } else if (res.magpieSync?.ok && (res.magpieSync.mode === 'clear' || res.magpieSync.mode === 'restore')) {
        target.magpieSyncedAlias = '';
        if (target.baseLabel) target.label = target.baseLabel;
      }
      if (target.note) {
        target.note.manualNote = target.manualNote;
        if (updatedNote.autoNote !== undefined) target.note.autoNote = target.autoNote;
        if (updatedNote.magpieSyncedAlias !== undefined) target.note.magpieSyncedAlias = target.magpieSyncedAlias;
        if (updatedNote.magpieBaseAlias !== undefined) target.note.magpieBaseAlias = target.magpieBaseAlias;
        if (updatedNote.magpieSyncedAt !== undefined) target.note.magpieSyncedAt = target.magpieSyncedAt;
      }
    };
    for (const acc of accountOptions) {
      if (acc.id === accountId) applyNoteUpdate(acc);
    }
    for (const row of shownRows) {
      if (row.accountId === accountId) applyNoteUpdate(row);
    }
    el('noteDialog').close();
    renderAccounts();
    renderTable();
    if (syncToMagpie) {
      if (res.magpieSync?.ok) {
        const reverted = res.magpieSync.mode === 'clear' || res.magpieSync.mode === 'restore';
        showToast(reverted ? '备注已保存并还原 Magpie 别名' : '备注已保存并同步到 Magpie', 'success');
      } else if (res.magpieSync?.error) {
        showToast(`备注已保存，同步到 Magpie 失败：${res.magpieSync.error}`, 'error');
      } else {
        showToast('备注已保存', 'success');
      }
      await Promise.all([loadPreview(), refreshState()]);
      if (selectedRunId) await loadDetails();
    } else {
      showToast('备注已保存', 'success');
    }
  });
});

el('clearSingleMagpieAliasBtn').addEventListener('click', () => {
  if (!editingNoteAccountId || !editingNoteIsMagpieSub) return;
  const accountId = editingNoteAccountId;
  perform(async () => {
    const res = await send('clearMagpieAliases', { accountIds: [accountId] });
    if (res.magpieAlias) applyMagpieAliasState(res.magpieAlias);
    if ((res.failed ?? 0) > 0) {
      showToast('还原该账号 Magpie 别名失败', 'error');
      return;
    }
    for (const acc of accountOptions) {
      if (acc.id === accountId) {
        acc.magpieSyncedAlias = '';
        if (acc.baseLabel) acc.label = acc.baseLabel;
        if (acc.note) acc.note.magpieSyncedAlias = '';
      }
    }
    for (const row of shownRows) {
      if (row.accountId === accountId) {
        row.magpieSyncedAlias = '';
        if (row.baseLabel) row.label = row.baseLabel;
        if (row.note) row.note.magpieSyncedAlias = '';
      }
    }
    el('magpieSyncedAliasRow').hidden = true;
    el('magpieSyncedAliasPreview').textContent = '';
    el('clearSingleMagpieAliasBtn').hidden = true;
    el('clearSingleMagpieAliasBtn').disabled = true;
    renderAccounts();
    renderTable();
    showToast(
      (res.reverted ?? 0) > 0 ? '已还原该账号 Magpie 别名' : '该账号当前无已同步 Magpie 别名',
      (res.reverted ?? 0) > 0 ? 'success' : 'info',
    );
    await Promise.all([loadPreview(), refreshState()]);
    if (selectedRunId) await loadDetails();
  });
});

el('applyBatchNotesBtn').addEventListener('click', () => {
  if (!selectedRunId) return;
  perform(async () => {
    const res = await send('applyBatchNotes', { runId: selectedRunId });
    if (res.magpieAlias) applyMagpieAliasState(res.magpieAlias);
    const updated = res.updated ?? 0;
    const synced = res.magpieSynced ?? 0;
    const failed = res.magpieFailed ?? 0;
    let msg = `已更新 ${updated} 个账号自动备注`;
    if (synced > 0 && failed > 0) {
      msg = `已更新 ${updated} 个备注，同步 ${synced} 个到 Magpie（${failed} 个失败）`;
    } else if (synced > 0) {
      msg = `已更新 ${updated} 个备注，同步 ${synced} 个到 Magpie`;
    } else if (failed > 0) {
      msg = `已更新 ${updated} 个备注，Magpie 别名同步失败 ${failed} 个`;
    }
    showToast(msg, failed > 0 && synced === 0 ? 'error' : 'success');
    await Promise.all([loadPreview(), refreshState()]);
    await loadDetails();
  });
});

// =========================================================================
// Tab 1: Provider Tabs & Accounts Grid
// =========================================================================
function isAccountSelectable(account) {
  return includeExhausted || !skipExhausted || !account.quotaExhausted;
}

function isAccountSelected(account) {
  if (!isAccountSelectable(account)) return false;
  return selectedAccounts === null || selectedAccounts.has(account.id);
}

function currentAccountIdsForApi() {
  if (selectedAccounts === null) return null;
  const allowed = new Set(accountOptions.filter(isAccountSelectable).map(a => a.id));
  return [...selectedAccounts].filter(id => allowed.has(id)).sort();
}

function renderProviderTabs() {
  const container = el('providerTabs');
  const map = new Map(providersList.map(p => [p.id, p]));
  const totalAll = providersList.reduce((acc, p) => acc + (p.total || 0), 0);

  const tabs = [
    { id: 'codex', label: 'Codex', count: map.get('codex')?.total ?? null },
    { id: 'all', label: '全部', count: totalAll || null },
  ];
  for (const p of providersList) {
    if (p.id === 'codex') continue;
    tabs.push({ id: p.id, label: p.name || p.id, count: p.total });
  }

  const existing = container.children;
  const canPatchInPlace = existing.length === tabs.length && tabs.every((t, i) => {
    const btn = existing[i];
    if (btn?.dataset?.provider !== t.id) return false;
    const hasCount = t.count !== null && t.count !== undefined;
    return Boolean(btn.querySelector('.tab-count')) === hasCount;
  });

  if (canPatchInPlace) {
    tabs.forEach((t, i) => {
      const btn = existing[i];
      btn.setAttribute('aria-selected', String(t.id === activeProvider));
      const cnt = btn.querySelector('.tab-count');
      if (cnt && cnt.textContent !== String(t.count)) cnt.textContent = String(t.count);
    });
    return;
  }

  container.replaceChildren(...tabs.map(t => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.setAttribute('role', 'tab');
    btn.className = 'tab-pill';
    btn.dataset.provider = t.id;
    btn.setAttribute('aria-selected', String(t.id === activeProvider));
    btn.textContent = t.label + ' ';
    if (t.count !== null && t.count !== undefined) {
      const cnt = document.createElement('span');
      cnt.className = 'tab-count mono';
      cnt.textContent = String(t.count);
      btn.append(cnt);
    }
    return btn;
  }));
}

el('providerTabs').addEventListener('click', event => {
  const btn = event.target.closest('.tab-pill');
  if (!btn || btn.dataset.provider === activeProvider) return;
  activeProvider = btn.dataset.provider;
  selectedAccounts = null;
  activeAccountGroupKey = 'available';
  accountPage = 1;
  el('modelQuery').value = '';
  renderProviderTabs();
  renderAccountGroupBar();
  safe(loadPreview);
});

function matchingAccounts() {
  const kw = el('accountQuery').value.trim().toLowerCase();
  return accountOptions.filter(acc => {
    if (accountStatusFilter === 'enabled' && !acc.enabled) return false;
    if (accountStatusFilter === 'disabled' && acc.enabled) return false;
    if (!kw) return true;
    const { manualNote, autoNote: aNote } = getNotes(acc);
    const syncedAlias = getSyncedAlias(acc);
    const hay = `${acc.baseLabel || ''} ${acc.label || ''} ${acc.safeLabel || ''} ${syncedAlias} ${acc.id || ''} ${acc.providerName || ''} ${acc.provider || ''} ${manualNote} ${aNote}`.toLowerCase();
    return hay.includes(kw);
  });
}

function renderAccounts() {
  const matches = matchingAccounts();
  const pageCount = Math.max(1, Math.ceil(matches.length / ACCOUNTS_PER_PAGE));
  accountPage = Math.max(1, Math.min(accountPage, pageCount));
  const offset = (accountPage - 1) * ACCOUNTS_PER_PAGE;
  const visible = matches.slice(offset, offset + ACCOUNTS_PER_PAGE);

  const grid = el('accountOptions');
  const cardMeta = visible.map(acc => {
    const selectable = isAccountSelectable(acc);
    const checked = isAccountSelected(acc);
    const { manualNote, autoNote: aNote } = getNotes(acc);
    const cleanLabel = displayAccountLabel(acc);
    const fullAlias = getSyncedAlias(acc);
    const renderKey = [
      acc.id,
      cleanLabel,
      fullAlias,
      activeProvider === 'all' ? (acc.providerName || acc.provider || '') : '',
      acc.kind || '',
      acc.enabled ? '1' : '0',
      acc.quotaExhausted ? '1' : '0',
      acc.quotaSummary || '',
      manualNote,
      aNote,
    ].join('\0');
    const title = [
      fullAlias || cleanLabel,
      acc.providerName || acc.provider,
      acc.quotaSummary,
      manualNote && `备注: ${manualNote}`,
      aNote && `自动: ${aNote}`,
    ].filter(Boolean).join(' · ');
    return { acc, selectable, checked, manualNote, aNote, cleanLabel, fullAlias, renderKey, title };
  });

  const existingCards = grid.children;
  const canPatchAccountsInPlace = existingCards.length === cardMeta.length
    && cardMeta.every((m, i) => existingCards[i]?.dataset?.renderKey === m.renderKey);

  if (canPatchAccountsInPlace) {
    cardMeta.forEach((m, i) => {
      const card = existingCards[i];
      card.dataset.selected = String(m.checked);
      card.dataset.exhausted = String(Boolean(m.acc.quotaExhausted));
      card.dataset.locked = String(!m.selectable);
      card.title = m.title;
      const chk = card.querySelector('input[type="checkbox"]');
      if (chk) {
        chk.checked = m.checked;
        chk.disabled = busy || !m.selectable;
      }
    });
  } else {
    grid.replaceChildren(...cardMeta.map(({ acc, selectable, checked, manualNote, aNote, cleanLabel, fullAlias, renderKey, title }) => {
      const card = document.createElement('label');
      card.className = 'account-card';
      card.dataset.id = acc.id;
      card.dataset.renderKey = renderKey;
      card.dataset.selected = String(checked);
      card.dataset.exhausted = String(Boolean(acc.quotaExhausted));
      card.dataset.locked = String(!selectable);
      card.title = title;

      const chk = document.createElement('input');
      chk.type = 'checkbox';
      chk.value = acc.id;
      chk.checked = checked;
      chk.disabled = busy || !selectable;

      const body = document.createElement('span');
      body.className = 'account-body';

      const nameRow = document.createElement('span');
      nameRow.className = 'account-name-row';
      const name = document.createElement('span');
      name.className = 'account-name';
      name.textContent = cleanLabel;
      if (fullAlias) name.title = fullAlias;

      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'note-edit-btn';
      editBtn.textContent = '✎';
      editBtn.title = '编辑手动备注';
      editBtn.setAttribute('aria-label', `编辑 ${cleanLabel} 备注`);
      editBtn.addEventListener('click', e => {
        e.preventDefault();
        e.stopPropagation();
        const live = accountOptions.find(a => a.id === acc.id) || acc;
        openNoteEditor(acc.id, displayAccountLabel(live), live);
      });
      nameRow.append(name, editBtn);

      const badgeNodes = [];
      if (activeProvider === 'all') badgeNodes.push(makeTag(acc.providerName || acc.provider, 'provider'));
      if (acc.kind === 'key') badgeNodes.push(makeTag('Key', 'key'));
      if (!acc.enabled) badgeNodes.push(makeTag('停用', 'disabled'));
      if (acc.quotaExhausted) badgeNodes.push(makeTag('额度已用完', 'exhausted'));

      body.append(nameRow);
      if (badgeNodes.length) {
        const badges = document.createElement('span');
        badges.className = 'account-badges';
        badges.append(...badgeNodes);
        body.append(badges);
      }
      if (acc.quotaSummary) {
        const quotaEl = document.createElement('span');
        quotaEl.className = 'account-quota';
        quotaEl.textContent = acc.quotaSummary;
        quotaEl.title = acc.quotaSummary;
        body.append(quotaEl);
      }
      if (manualNote || aNote) {
        const noteWrap = document.createElement('span');
        noteWrap.className = 'account-badges';
        if (manualNote) {
          const np = document.createElement('span');
          np.className = 'note-pill note-pill-manual';
          np.textContent = manualNote;
          np.title = `手动备注：${manualNote}`;
          noteWrap.append(np);
        }
        if (aNote) {
          const ap = document.createElement('span');
          ap.className = 'note-pill note-pill-auto';
          ap.textContent = aNote;
          ap.title = `自动备注：${aNote}`;
          noteWrap.append(ap);
        }
        body.append(noteWrap);
      }

      card.append(chk, body);
      return card;
    }));
  }

  const selectableAll = accountOptions.filter(isAccountSelectable);
  const selectableMatches = matches.filter(isAccountSelectable);
  const exhaustedCount = accountOptions.filter(a => a.quotaExhausted).length;
  const selectedTotal = selectableAll.filter(isAccountSelected).length;
  const selectedMatched = selectableMatches.filter(isAccountSelected).length;

  const selectAllChk = el('selectAllAccounts');
  selectAllChk.checked = selectableMatches.length > 0 && selectedMatched === selectableMatches.length;
  selectAllChk.indeterminate = selectedMatched > 0 && !selectAllChk.checked;
  selectAllChk.disabled = busy || !selectableMatches.length;

  el('clearAccountSelection').disabled = busy || !accountsLoaded || selectedTotal === 0;
  el('accountCount').textContent = !accountsLoaded ? '读取中…' : `已选 ${selectedTotal}/${accountOptions.length}`;
  const skipHintText = exhaustedCount
    ? `${exhaustedCount} 个额度已用完${skipExhausted ? '（自动跳过）' : ''}`
    : '';
  el('accountSkipHint').textContent = skipHintText;
  el('accountSkipHint').hidden = !skipHintText;

  const hasKeyword = el('accountQuery').value.length > 0;
  const hasFilter = accountStatusFilter !== 'all' || hasKeyword;
  el('clearAccountQuery').hidden = !hasKeyword;
  el('resetAccountFilters').hidden = !hasFilter;
  el('resetAccountFilters').disabled = !hasFilter;
  for (const btn of el('accountStatus').children) {
    btn.setAttribute('aria-pressed', String(btn.value === accountStatusFilter));
  }
  const statusCounts = {
    all: accountOptions.length,
    enabled: accountOptions.filter(a => a.enabled).length,
    disabled: accountOptions.filter(a => !a.enabled).length,
  };
  for (const span of el('accountStatus').querySelectorAll('[data-status-count]')) {
    span.textContent = accountsLoaded ? String(statusCounts[span.dataset.statusCount] ?? 0) : '';
  }

  el('accountEmpty').hidden = !accountsLoaded || matches.length > 0;
  el('accountEmpty').textContent = accountOptions.length ? '无匹配账号' : '暂无可用账号';
  el('accountPageInfo').textContent = `${accountPage} / ${pageCount}`;
  el('prevAccountsPage').disabled = accountPage <= 1;
  el('nextAccountsPage').disabled = accountPage >= pageCount;
  el('accountPager').hidden = pageCount <= 1;
  el('accountPagerFooter').hidden = pageCount <= 1 && !skipHintText;
}

el('accountStatus').addEventListener('click', event => {
  const btn = event.target.closest('button');
  if (!btn) return;
  accountStatusFilter = btn.value;
  accountPage = 1;
  renderAccounts();
});
el('accountQuery').addEventListener('input', () => { accountPage = 1; renderAccounts(); });
el('clearAccountQuery').addEventListener('click', () => { el('accountQuery').value = ''; accountPage = 1; renderAccounts(); });
el('resetAccountFilters').addEventListener('click', () => { accountStatusFilter = 'all'; el('accountQuery').value = ''; accountPage = 1; renderAccounts(); });
el('prevAccountsPage').addEventListener('click', () => { accountPage--; renderAccounts(); });
el('nextAccountsPage').addEventListener('click', () => { accountPage++; renderAccounts(); });

el('selectAllAccounts').addEventListener('change', () => {
  const checked = el('selectAllAccounts').checked;
  const matches = matchingAccounts().filter(isAccountSelectable);
  if (selectedAccounts === null) selectedAccounts = new Set(accountOptions.filter(isAccountSelectable).map(a => a.id));
  for (const acc of matches) {
    if (checked) selectedAccounts.add(acc.id);
    else selectedAccounts.delete(acc.id);
  }
  activeAccountGroupKey = '';
  renderAccountGroupBar();
  renderAccounts();
  safe(loadPreview);
});

el('clearAccountSelection').addEventListener('click', () => {
  selectedAccounts = new Set();
  activeAccountGroupKey = '';
  renderAccountGroupBar();
  renderAccounts();
  safe(loadPreview);
});

el('accountOptions').addEventListener('change', event => {
  const chk = event.target;
  if (chk.type !== 'checkbox') return;
  const acc = accountOptions.find(a => a.id === chk.value);
  if (!acc || !isAccountSelectable(acc)) return;
  if (selectedAccounts === null) selectedAccounts = new Set(accountOptions.filter(isAccountSelectable).map(a => a.id));
  if (chk.checked) selectedAccounts.add(acc.id);
  else selectedAccounts.delete(acc.id);
  activeAccountGroupKey = '';
  renderAccountGroupBar();
  renderAccounts();
  safe(loadPreview);
});

// =========================================================================
// Tab 1: Dynamic Model Grid
// =========================================================================
function visibleModels() {
  const kw = el('modelQuery').value.trim().toLowerCase();
  return modelOptions.filter(m => !kw || `${m.id || ''} ${m.family || ''}`.toLowerCase().includes(kw));
}

function renderModels() {
  el('knownModelsDatalist').replaceChildren(...modelOptions.map(m => {
    const opt = document.createElement('option');
    opt.value = m.id;
    return opt;
  }));

  const shownM = visibleModels();
  const allMode = chosenModels === null;
  const grid = el('modelOptions');
  const existingModels = grid.children;
  const canPatchModelsInPlace = existingModels.length === shownM.length
    && shownM.every((m, i) =>
      existingModels[i]?.dataset?.modelId === m.id
      && (existingModels[i]?.dataset?.unsupported === 'true') === (m.supported === false));

  if (canPatchModelsInPlace) {
    shownM.forEach((m, i) => {
      const label = existingModels[i];
      const checked = isModelChecked(m);
      label.dataset.selected = String(checked);
      if (m.supported === false) label.dataset.unsupported = 'true';
      else delete label.dataset.unsupported;
      label.title = [
        m.id,
        m.accountCount ? `${m.accountCount} 个账号` : '',
        formatEngineTooltip(m.engines),
      ].filter(Boolean).join(' · ');
      const chk = label.querySelector('input[type="checkbox"]');
      if (chk) {
        chk.checked = checked;
        chk.disabled = busy || m.supported === false;
      }
    });
  } else {
    const prevScrollTop = typeof grid.scrollTop === 'number' ? grid.scrollTop : null;
    grid.replaceChildren(...shownM.map(m => {
      const unsupported = m.supported === false;
      const checked = isModelChecked(m);
      const label = document.createElement('label');
      label.className = 'model-item';
      label.dataset.modelId = m.id;
      label.dataset.selected = String(checked);
      if (unsupported) label.dataset.unsupported = 'true';
      label.title = [
        m.id,
        m.accountCount ? `${m.accountCount} 个账号` : '',
        formatEngineTooltip(m.engines),
      ].filter(Boolean).join(' · ');

      const chk = document.createElement('input');
      chk.type = 'checkbox';
      chk.value = m.id;
      chk.checked = checked;
      chk.disabled = busy || unsupported;

      const idSpan = document.createElement('span');
      idSpan.className = 'model-id mono';
      idSpan.textContent = m.id;

      label.append(chk, idSpan);
      if (unsupported) {
        const tag = document.createElement('span');
        tag.className = 'model-unsupported-tag';
        tag.textContent = '未收录';
        label.append(tag);
      }
      return label;
    }));
    if (prevScrollTop !== null) grid.scrollTop = prevScrollTop;
  }

  const hasModelKw = el('modelQuery').value.length > 0;
  el('modelSearchWrap').hidden = modelOptions.length <= 12 && !hasModelKw;
  el('clearModelQuery').hidden = !hasModelKw;

  const shownSupported = shownM.filter(m => m.supported !== false);
  const selectTargets = shownSupported;
  const allShownChecked = selectTargets.length > 0 && selectTargets.every(isModelChecked);
  const supportedModels = modelOptions.filter(m => m.supported !== false);
  const checkedCount = modelOptions.filter(isModelChecked).length;

  el('selectFilteredModels').disabled = busy || !accountsLoaded || !selectTargets.length || allShownChecked;
  el('clearModelSelection').disabled = busy || !accountsLoaded || checkedCount === 0;
  el('modelEmpty').hidden = shownM.length > 0 || !accountsLoaded;
  el('modelEmpty').textContent = modelOptions.length ? '无匹配模型' : '暂无可用模型';

  if (!accountsLoaded) {
    el('modelSummary').textContent = '读取中…';
  } else if (checkedCount === 0) {
    el('modelSummary').textContent = '未选模型';
  } else if (allMode || (supportedModels.length > 0 && checkedCount === supportedModels.length && supportedModels.every(isModelChecked))) {
    el('modelSummary').textContent = `已选全部 ${checkedCount} 个`;
  } else {
    el('modelSummary').textContent = `已选 ${checkedCount} 个`;
  }
}

function collapseModelsIfAllSupported() {
  const supportedIds = modelOptions.filter(m => m.supported !== false).map(m => m.id);
  if (chosenModels !== null && supportedIds.length > 0 && chosenModels.size === supportedIds.length && supportedIds.every(id => chosenModels.has(id))) {
    chosenModels = null;
    activeModelGroupKey = 'all';
    return true;
  }
  return false;
}

el('modelQuery').addEventListener('input', () => {
  const grid = el('modelOptions');
  if (typeof grid.scrollTop === 'number') grid.scrollTop = 0;
  renderModels();
});
el('clearModelQuery').addEventListener('click', () => {
  el('modelQuery').value = '';
  const grid = el('modelOptions');
  if (typeof grid.scrollTop === 'number') grid.scrollTop = 0;
  renderModels();
});
el('modelOptions').addEventListener('change', event => {
  const chk = event.target;
  if (chk.type !== 'checkbox') return;
  const meta = modelOptions.find(m => m.id === chk.value);
  if (meta?.supported === false || chk.disabled) {
    chk.checked = false;
    return;
  }
  if (chosenModels === null) {
    chosenModels = new Set(modelOptions.filter(m => m.supported !== false).map(m => m.id));
  }
  if (chk.checked) chosenModels.add(chk.value);
  else chosenModels.delete(chk.value);
  if (!collapseModelsIfAllSupported()) activeModelGroupKey = '';
  renderModelGroupBar();
  renderModels();
  if (hasNoSelectedModels()) {
    ++previewRev;
    updateEstimateDisplay();
    updateButtons();
  } else {
    safe(loadPreview);
  }
});
el('selectFilteredModels').addEventListener('click', () => {
  if (chosenModels === null) chosenModels = new Set(modelOptions.filter(m => m.supported !== false).map(m => m.id));
  const visible = visibleModels();
  const supportedVisible = visible.filter(m => m.supported !== false);
  for (const m of supportedVisible) chosenModels.add(m.id);
  if (!collapseModelsIfAllSupported()) activeModelGroupKey = '';
  renderModelGroupBar();
  renderModels();
  safe(loadPreview);
});
el('clearModelSelection').addEventListener('click', () => {
  chosenModels = new Set();
  activeModelGroupKey = '';
  ++previewRev;
  renderModelGroupBar();
  renderModels();
  updateEstimateDisplay();
  updateButtons();
});

// =========================================================================
// Preview & Scan Launch
// =========================================================================
function buildMagpieScope({ forPreview = false } = {}) {
  const models = selectedModelIdsForApi();
  return {
    provider: activeProvider,
    accountIds: currentAccountIdsForApi(),
    models: models === null ? (forPreview ? [] : null) : models,
    engineMode,
    protocol,
    tokenizerProbe,
    includeExhausted: includeExhausted || !skipExhausted,
    skipExhausted,
    skipRateLimited,
    includeDisabled: true,
  };
}

function updateEstimateDisplay() {
  const estEl = el('estimateText');
  if (hasNoSelectedModels()) {
    estEl.textContent = '请选择至少 1 个模型';
    return;
  }
  const selectedAccCount = accountOptions.filter(isAccountSelected).length;
  if (accountsLoaded && selectedAccCount === 0) {
    estEl.textContent = '请选择至少 1 个账号';
    return;
  }
  if (!lastEstimate) {
    estEl.textContent = accountsLoaded ? '准备就绪…' : '读取范围中…';
    return;
  }
  const est = lastEstimate;
  const modelCnt = chosenModels === null
    ? modelOptions.filter(m => m.supported !== false).length
    : modelOptions.filter(m => m.supported !== false && chosenModels.has(m.id)).length;
  const skippedExhaustedAccs = accountOptions.filter(
    a => a.quotaExhausted && !isAccountSelectable(a) && (selectedAccounts === null || selectedAccounts.has(a.id)),
  ).length;
  const skipTxt = skippedExhaustedAccs ? ` · 跳过 ${skippedExhaustedAccs} 个额度已用完账号` : '';
  const reqTxt = typeof est.estimatedRequests === 'number' && est.estimatedRequests > 0
    ? ` · 约 ${est.estimatedRequests} 次请求`
    : '';
  estEl.textContent = `已选 ${est.accounts} 个账号 · ${modelCnt} 个模型${skipTxt}${reqTxt}`;
}

async function loadPreview() {
  const rev = ++previewRev;
  el('estimateText').dataset.refreshing = 'true';
  updateButtons();
  try {
    const data = await send('preview', buildMagpieScope({ forPreview: true }));
    if (rev !== previewRev) return;
    providersList = Array.isArray(data.providers) ? data.providers : [];
    accountOptions = Array.isArray(data.accountOptions) ? data.accountOptions : [];
    modelOptions = Array.isArray(data.modelOptions) ? data.modelOptions : [];
    lastAnomalyAccountIds = Array.isArray(data.lastAnomalyAccountIds) ? data.lastAnomalyAccountIds : [];
    if (data.groups) syncGroupsFromData(data.groups);
    accountsLoaded = true;
    lastEstimate = hasNoSelectedModels()
      ? { accounts: accountOptions.filter(isAccountSelected).length, supported: 0, estimatedRequests: 0, skippedExhausted: 0 }
      : (data.estimate || null);

    if (selectedAccounts === null) {
      selectedAccounts = new Set(accountOptions.filter(isAccountSelectable).map(a => a.id));
    }

    if (['gpt_main', 'gpt_all', 'claude', 'gemini'].includes(activeModelGroupKey)
      && !modelOptions.some(m => matchModelBuiltin(activeModelGroupKey, m))) {
      activeModelGroupKey = '';
    }

    renderProviderTabs();
    renderAccountGroupBar();
    renderModelGroupBar();
    renderAccounts();
    renderModels();
    updateEstimateDisplay();
    if (appState) renderBlockedList();
  } catch (err) {
    if (rev !== previewRev) return;
    el('estimateText').textContent = `无法获取范围：${err.message}`;
  } finally {
    if (rev === previewRev) {
      delete el('estimateText').dataset.refreshing;
      updateButtons();
    }
  }
}

let scopeRefreshing = false;
el('refreshScopeBtn').addEventListener('click', () => {
  if (scopeRefreshing) return;
  scopeRefreshing = true;
  el('refreshScopeBtn').dataset.loading = 'true';
  el('refreshScopeBtn').setAttribute('aria-busy', 'true');
  el('refreshScopeBtn').disabled = true;
  safe(async () => {
    try {
      await Promise.all([refreshState(), loadPreview()]);
      if (selectedRunId) await loadDetails();
      showToast('已刷新', 'info', 1400);
    } finally {
      scopeRefreshing = false;
      el('refreshScopeBtn').dataset.loading = 'false';
      el('refreshScopeBtn').setAttribute('aria-busy', 'false');
      el('refreshScopeBtn').disabled = false;
    }
  });
});

let spotlightTimer = null;
function scrollToLiveStage() {
  setTimeout(() => {
    const stage = el('liveSampleStage');
    if (!stage || stage.hidden) return;
    if (typeof stage.scrollIntoView === 'function') {
      stage.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
    stage.dataset.spotlight = 'true';
    if (spotlightTimer) clearTimeout(spotlightTimer);
    spotlightTimer = setTimeout(() => { delete stage.dataset.spotlight; }, 1400);
  }, 120);
}

el('startScanBtn').addEventListener('click', () => {
  if (hasNoSelectedModels()) {
    showToast('请选择至少 1 个模型', 'info');
    return;
  }
  perform(async () => {
    const res = await send('start', { ...buildMagpieScope(), mode: 'normal' });
    showToast(res.reused ? '已切换到运行中批次' : '开始检测', 'success');
    await openRun(res.runId);
    scrollToLiveStage();
  });
});
el('recheckDisabledBtn').addEventListener('click', () => {
  if (hasNoSelectedModels()) {
    showToast('请选择至少 1 个模型', 'info');
    return;
  }
  perform(async () => {
    const res = await send('start', {
      mode: 'disabled',
      provider: activeProvider,
      models: selectedModelIdsForApi(),
      engineMode,
      protocol,
      tokenizerProbe,
      includeExhausted,
    });
    showToast('已启动未启用账号复检', 'success');
    if (el('settingsDialog').open) el('settingsDialog').close();
    await openRun(res.runId);
    scrollToLiveStage();
  });
});

function cancelActiveRun() {
  const runId = appState?.active;
  if (!runId) return;
  perform(async () => {
    await send('cancel', { runId });
    stoppingRunId = runId;
    showToast('正在停止…', 'info');
    await refreshState();
  });
}
el('cancelScanBtn').addEventListener('click', cancelActiveRun);
el('extCancelBtn').addEventListener('click', cancelActiveRun);
el('liveStopBtn').addEventListener('click', cancelActiveRun);

// =========================================================================
// Tab 2: External API / Relay Detection
// =========================================================================
function parseHeadersText(text) {
  const headers = {};
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    const idx = line.indexOf(':');
    if (idx > 0) {
      const k = line.slice(0, idx).trim();
      const v = line.slice(idx + 1).trim();
      if (k && v) headers[k] = v;
    }
  }
  return headers;
}

function formatHeadersText(headers) {
  if (!headers || typeof headers !== 'object') return '';
  return Object.entries(headers).map(([k, v]) => `${k}: ${v}`).join('\n');
}

function parseManualModelsInput(text) {
  return String(text || '').split(/[\n,，]+/).map(s => s.trim()).filter(Boolean);
}

function collectCurrentExternalModels() {
  return [...new Set([...chosenExternalModels, ...parseManualModelsInput(el('extManualModels').value)])];
}

function updateExternalKeyUi() {
  const badge = el('extSavedKeyBadge');
  const clearBtn = el('extClearSavedKeyBtn');
  if (editingProfileHasSavedKey && !clearSavedKeyFlag) {
    badge.textContent = `已存 ${editingProfileKeyMask || '••••'}`;
    badge.dataset.tone = 'enabled';
    badge.hidden = false;
    clearBtn.hidden = false;
  } else if (clearSavedKeyFlag) {
    badge.textContent = '待清除 Key';
    badge.dataset.tone = 'exhausted';
    badge.hidden = false;
    clearBtn.hidden = true;
  } else {
    badge.hidden = true;
    clearBtn.hidden = true;
  }
}

function resetExternalForm() {
  editingProfileId = '';
  editingProfileHasSavedKey = false;
  editingProfileKeyMask = '';
  clearSavedKeyFlag = false;
  el('extName').value = '';
  el('extBaseUrl').value = '';
  el('extProtocol').value = 'auto';
  syncDropdown(el('extProtocol'));
  el('extApiKey').value = '';
  el('extSaveKey').checked = false;
  el('extHeaders').value = '';
  el('extManualModels').value = '';
  el('extProbeStatus').textContent = '';
  probedExternalModels = [];
  chosenExternalModels.clear();
  updateExternalKeyUi();
  renderExternalProfiles();
  renderExternalModels();
}

function loadProfileIntoForm(profile) {
  editingProfileId = profile.id;
  editingProfileHasSavedKey = Boolean(profile.hasSavedKey);
  editingProfileKeyMask = profile.keyMask || '';
  clearSavedKeyFlag = false;
  el('extName').value = profile.name || '';
  el('extBaseUrl').value = profile.baseUrl || '';
  el('extProtocol').value = profile.protocol || 'auto';
  syncDropdown(el('extProtocol'));
  el('extApiKey').value = '';
  el('extSaveKey').checked = Boolean(profile.hasSavedKey);
  el('extHeaders').value = formatHeadersText(profile.headers);
  chosenExternalModels.clear();
  for (const m of (profile.defaultModels || [])) chosenExternalModels.add(m);
  el('extManualModels').value = (profile.defaultModels || []).join(', ');
  el('extProbeStatus').textContent = `已载入 ${profile.name}`;
  updateExternalKeyUi();
  renderExternalProfiles();
  renderExternalModels();
}

function renderExternalProfiles() {
  const list = el('extProfileList');
  list.replaceChildren(...externalProfiles.map(p => {
    const card = document.createElement('div');
    card.className = 'profile-card';
    card.dataset.active = String(p.id === editingProfileId);

    const head = document.createElement('div');
    head.className = 'profile-card-head';
    const name = document.createElement('span');
    name.className = 'profile-card-name';
    name.textContent = p.name || '未命名';
    head.append(name, makeTag(p.protocol || 'auto', 'provider'));

    const url = document.createElement('div');
    url.className = 'profile-card-url mono';
    url.textContent = p.baseUrl || '';

    const actions = document.createElement('div');
    actions.className = 'profile-card-actions';
    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'compact-btn';
    editBtn.textContent = '载入';
    editBtn.addEventListener('click', () => loadProfileIntoForm(p));

    const addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.className = 'compact-btn accent';
    addBtn.textContent = '+ 队列';
    addBtn.disabled = !p.defaultModels?.length;
    addBtn.addEventListener('click', () => {
      externalQueue.push({
        profileId: p.id,
        name: p.name,
        baseUrl: p.baseUrl,
        protocol: p.protocol || 'auto',
        headers: p.headers || {},
        models: [...(p.defaultModels || [])],
        hasSavedKey: Boolean(p.hasSavedKey),
        keyMask: p.keyMask || '',
      });
      renderExternalQueue();
      showToast(`已加入队列：${p.name}`, 'success');
    });

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'compact-btn danger';
    delBtn.textContent = '删除';
    delBtn.addEventListener('click', () => {
      perform(async () => {
        await send('deleteExternalProfile', { id: p.id });
        if (editingProfileId === p.id) resetExternalForm();
        await loadExternalProfiles();
        showToast('配置已删除', 'info');
      });
    });

    actions.append(editBtn, addBtn, delBtn);
    card.append(head, url, actions);
    return card;
  }));
}

function renderExternalModels() {
  const grid = el('extModelGrid');
  const kw = el('extModelSearch').value.trim().toLowerCase();
  const filtered = probedExternalModels.filter(m => !kw || String(m.id || '').toLowerCase().includes(kw));
  const existing = grid.children;
  const canPatchInPlace = existing.length === filtered.length
    && filtered.every((m, i) => existing[i]?.dataset?.modelId === m.id);

  if (canPatchInPlace) {
    filtered.forEach((m, i) => {
      const label = existing[i];
      const checked = chosenExternalModels.has(m.id);
      label.dataset.selected = String(checked);
      if (m.supported === false) label.dataset.unsupported = 'true';
      else delete label.dataset.unsupported;
      const chk = label.querySelector('input[type="checkbox"]');
      if (chk) chk.checked = checked;
    });
  } else {
    const prevScrollTop = typeof grid.scrollTop === 'number' ? grid.scrollTop : null;
    grid.replaceChildren(...filtered.map(m => {
      const checked = chosenExternalModels.has(m.id);
      const label = document.createElement('label');
      label.className = 'model-item';
      label.dataset.modelId = m.id;
      label.dataset.selected = String(checked);
      if (m.supported === false) label.dataset.unsupported = 'true';
      label.title = `${m.id} · ${formatEngineTooltip(m.engines)}`;

      const chk = document.createElement('input');
      chk.type = 'checkbox';
      chk.value = m.id;
      chk.checked = checked;
      chk.addEventListener('change', () => {
        if (chk.checked) chosenExternalModels.add(m.id);
        else chosenExternalModels.delete(m.id);
        label.dataset.selected = String(chk.checked);
        el('extClearModelsBtn').disabled = chosenExternalModels.size === 0;
      });

      const idSpan = document.createElement('span');
      idSpan.className = 'model-id mono';
      idSpan.textContent = m.id;

      label.append(chk, idSpan);
      return label;
    }));
    if (prevScrollTop !== null) grid.scrollTop = prevScrollTop;
  }
  el('extModelTools').hidden = probedExternalModels.length === 0;
  el('extSelectSupportedBtn').disabled = !probedExternalModels.some(m => m.supported);
  el('extClearModelsBtn').disabled = chosenExternalModels.size === 0;
}

function renderExternalQueue() {
  const list = el('extQueueList');
  el('extQueueCount').textContent = `(${externalQueue.length})`;
  el('extClearQueueBtn').disabled = externalQueue.length === 0;
  list.replaceChildren(...externalQueue.map((item, idx) => {
    const li = document.createElement('li');
    li.className = 'queue-item';
    const info = document.createElement('div');
    info.className = 'queue-item-info';
    const title = document.createElement('strong');
    title.textContent = `${item.name || item.baseUrl} · ${item.models.length} 模型`;
    const sub = document.createElement('span');
    sub.className = 'muted mono';
    sub.textContent = `${item.protocol} · ${item.models.slice(0, 4).join(', ')}${item.models.length > 4 ? '…' : ''}`;
    info.append(title, sub);
    const rmBtn = document.createElement('button');
    rmBtn.type = 'button';
    rmBtn.className = 'compact-btn danger';
    rmBtn.textContent = '移除';
    rmBtn.addEventListener('click', () => { externalQueue.splice(idx, 1); renderExternalQueue(); });
    li.append(info, rmBtn);
    return li;
  }));
  updateButtons();
}

async function loadExternalProfiles() {
  try {
    const data = await send('externalProfiles');
    externalProfiles = Array.isArray(data.profiles) ? data.profiles : [];
    renderExternalProfiles();
  } catch (err) {
    showNotice(err.message, 'error');
  }
}

function buildCurrentExternalTarget() {
  const baseUrl = el('extBaseUrl').value.trim();
  if (!baseUrl) throw new Error('请填写 Base URL');
  const models = collectCurrentExternalModels();
  if (!models.length) throw new Error('请至少选择或输入 1 个模型');
  const apiKey = el('extApiKey').value.trim();
  const target = {
    name: el('extName').value.trim() || baseUrl,
    baseUrl,
    protocol: el('extProtocol').value || 'auto',
    headers: parseHeadersText(el('extHeaders').value),
    models,
  };
  if (editingProfileId) target.profileId = editingProfileId;
  if (apiKey) target.apiKey = apiKey;
  return target;
}

el('extModelSearch').addEventListener('input', () => renderExternalModels());
el('extSelectSupportedBtn').addEventListener('click', () => {
  chosenExternalModels.clear();
  for (const m of probedExternalModels) if (m.supported) chosenExternalModels.add(m.id);
  renderExternalModels();
});
el('extClearModelsBtn').addEventListener('click', () => { chosenExternalModels.clear(); renderExternalModels(); });
el('extResetFormBtn').addEventListener('click', () => resetExternalForm());
el('extClearSavedKeyBtn').addEventListener('click', () => { clearSavedKeyFlag = true; el('extSaveKey').checked = false; updateExternalKeyUi(); });

el('extToggleKeyBtn').addEventListener('click', () => {
  const input = el('extApiKey');
  const reveal = input.type === 'password';
  input.type = reveal ? 'text' : 'password';
  const btn = el('extToggleKeyBtn');
  btn.textContent = reveal ? '隐藏' : '显示';
  btn.setAttribute('aria-pressed', String(reveal));
});

el('extProbeBtn').addEventListener('click', () => {
  if (busy || el('extProbeBtn').disabled) return;
  const probeBtn = el('extProbeBtn');
  probeBtn.disabled = true;
  perform(async () => {
    try {
      const baseUrl = el('extBaseUrl').value.trim();
      if (!baseUrl) throw new Error('请填写 Base URL');
      el('extProbeStatus').textContent = '拉取中…';
      const params = {
        baseUrl,
        protocol: el('extProtocol').value || 'auto',
        headers: parseHeadersText(el('extHeaders').value),
      };
      if (editingProfileId) params.profileId = editingProfileId;
      const key = el('extApiKey').value.trim();
      if (key) params.apiKey = key;
      const data = await send('probeExternalModels', params, 30_000);
      probedExternalModels = Array.isArray(data.models) ? data.models : [];
      const sup = probedExternalModels.filter(m => m.supported).length;
      el('extProbeStatus').textContent = `${probedExternalModels.length} 模型（${sup} 有指纹）· ${Math.round(data.latencyMs || 0)}ms`;
      renderExternalModels();
    } catch (err) {
      const friendly = err.message === REASON_MESSAGES.gateway_unavailable
        ? '无法连接目标接口，请检查 Base URL、端口或代理设置'
        : (err.message || '网络异常');
      el('extProbeStatus').textContent = `拉取失败：${friendly}`;
      showToast(friendly, 'error', 3600);
    } finally {
      probeBtn.disabled = false;
    }
  });
});

el('extSaveProfileBtn').addEventListener('click', () => {
  perform(async () => {
    const baseUrl = el('extBaseUrl').value.trim();
    const name = el('extName').value.trim();
    if (!name || !baseUrl) throw new Error('请填写名称与 Base URL');
    const apiKey = el('extApiKey').value.trim();
    const saveKey = el('extSaveKey').checked;
    const payload = {
      id: editingProfileId || undefined,
      name,
      baseUrl,
      protocol: el('extProtocol').value || 'auto',
      headers: parseHeadersText(el('extHeaders').value),
      defaultModels: collectCurrentExternalModels(),
      saveKey,
      clearSavedKey: clearSavedKeyFlag,
    };
    if (saveKey && apiKey) payload.apiKey = apiKey;
    const res = await send('saveExternalProfile', payload);
    el('extApiKey').value = '';
    await loadExternalProfiles();
    if (res.profile) loadProfileIntoForm(res.profile);
    showToast('配置已保存', 'success');
  });
});

el('extAddQueueBtn').addEventListener('click', () => {
  try {
    const target = buildCurrentExternalTarget();
    externalQueue.push(target);
    renderExternalQueue();
    showToast(`已加入队列：${target.name}`, 'success');
  } catch (err) {
    showToast(err.message, 'error');
  }
});
el('extClearQueueBtn').addEventListener('click', () => { externalQueue = []; renderExternalQueue(); });

async function dispatchExternalTargets(targets, clearFormKey) {
  const payload = targets.map(t => ({
    profileId: t.profileId,
    name: t.name,
    baseUrl: t.baseUrl,
    protocol: t.protocol,
    apiKey: t.apiKey,
    headers: t.headers,
    models: t.models,
  }));
  const res = await send('startExternal', { targets: payload, engineMode, protocol, tokenizerProbe });
  if (clearFormKey) el('extApiKey').value = '';
  for (const t of targets) delete t.apiKey;
  showToast('已启动外部检测', 'success');
  await openRun(res.runId);
  scrollToLiveStage();
}

el('extQuickRunBtn').addEventListener('click', () => perform(async () => dispatchExternalTargets([buildCurrentExternalTarget()], true)));
el('extRunQueueBtn').addEventListener('click', () => {
  perform(async () => {
    if (!externalQueue.length) throw new Error('队列为空');
    const targets = [...externalQueue];
    externalQueue = [];
    renderExternalQueue();
    await dispatchExternalTargets(targets, false);
  });
});

// =========================================================================
// Tab 3: Manual Blind Test (Dubias 3-Column SampleCard Grid)
// =========================================================================
const manualConfirmTimers = { generate: null, clear: null };

function manualFilledCount() {
  return [...document.querySelectorAll('.manual-reply-input')].filter(a => a.value.trim().length > 0).length;
}

function updateManualFilledHint() {
  const hint = el('manualFilledHint');
  if (!hint) return;
  const count = manualFilledCount();
  hint.textContent = `已粘贴 ${count}/3 条回答`;
  hint.dataset.complete = String(count === 3);
}

function resetManualConfirmButton(key) {
  const btn = el(key === 'clear' ? 'clearManualRepliesBtn' : 'generateChallengeBtn');
  btn.dataset.confirming = 'false';
  btn.textContent = key === 'clear' ? '清空回答' : '换一批提示词';
  if (manualConfirmTimers[key]) {
    clearTimeout(manualConfirmTimers[key]);
    manualConfirmTimers[key] = null;
  }
}

function confirmManualDestructive(key, hasContent) {
  const btn = el(key === 'clear' ? 'clearManualRepliesBtn' : 'generateChallengeBtn');
  if (!hasContent || btn.dataset.confirming === 'true') {
    resetManualConfirmButton(key);
    return true;
  }
  btn.dataset.confirming = 'true';
  btn.textContent = key === 'clear' ? '再点一次确认清空' : '再点一次覆盖已填内容';
  if (manualConfirmTimers[key]) clearTimeout(manualConfirmTimers[key]);
  manualConfirmTimers[key] = setTimeout(() => resetManualConfirmButton(key), 3500);
  return false;
}

function renderManualPrompts(challenge) {
  const container = el('manualPromptsContainer');
  container.replaceChildren();
  el('manualResultCard').hidden = true;
  resetManualConfirmButton('generate');
  if (!challenge?.prompts?.length) {
    updateManualFilledHint();
    return;
  }
  manualPromptsLoaded = true;

  challenge.prompts.forEach((p, idx) => {
    const sampleObj = {
      round: p.round ?? (idx + 1),
      language: p.language || 'multi',
      expectedCount: p.expectedCount || 300,
      minimumNumbers: p.minimumNumbers || Math.max(80, Math.ceil((p.expectedCount || 300) * 0.55)),
      range: p.range || [1, 355],
      prompt: p.prompt || '',
      text: '',
      state: 'idle',
    };
    const card = createSampleCard(sampleObj, {
      index: idx,
      mode: 'manual',
      editable: true,
      showToast,
      onInput: () => updateManualFilledHint(),
    });
    container.append(card);
  });
  updateManualFilledHint();
}

async function loadManualChallenge(notify = true) {
  const data = await send('manualChallenge', {
    engineMode: 'dubias',
    protocol: 'multilingual3',
    expectedModel: el('manualExpectedModel').value.trim() || undefined,
  });
  renderManualPrompts(data);
  if (notify) showToast('已更换 3 条提示词', 'success');
}

el('generateChallengeBtn').addEventListener('click', () => {
  if (!confirmManualDestructive('generate', manualFilledCount() > 0)) return;
  perform(() => loadManualChallenge(true));
});

el('clearManualRepliesBtn').addEventListener('click', () => {
  if (!confirmManualDestructive('clear', manualFilledCount() > 0)) return;
  for (const area of document.querySelectorAll('.manual-reply-input')) {
    area.value = '';
    area.dispatchEvent(new Event('input'));
  }
  el('manualResultCard').hidden = true;
  updateManualFilledHint();
});

function renderInstantManualResult(res) {
  lastManualScore = res;
  const row = res.row || {};
  const verdict = rowVerdictInfo(row);
  const samples = extractRowSamples(row);
  renderSampleStrip(el('manualResultStrip'), samples, { expandedIndex: null, showToast });
  renderResultHero(el('manualResultHero'), row, {
    verdictInfo: verdict,
    onCopyResult: async r => {
      try {
        await copyTextSafe(formatQuickResultSummary(r, statusLabel));
        showToast('已复制检测结果', 'success');
      } catch (err) {
        showToast(err.message || '复制失败', 'error');
      }
    },
  });
  el('manualResultCard').hidden = false;
}

async function submitManualReplies() {
  const replies = [...document.querySelectorAll('.manual-reply-input')]
    .map(a => ({
      round: Number(a.dataset.round),
      language: a.dataset.language || undefined,
      expectedCount: Number(a.dataset.expectedCount) || 300,
      prompt: a.dataset.prompt || undefined,
      text: a.value.trim(),
    }))
    .filter(r => r.text.length > 0);
  if (!replies.length) throw new Error('请至少粘贴 1 条模型回答');
  const saveToHistory = el('manualSaveHistory').checked;
  const res = await send('manualScore', {
    label: el('manualLabel').value.trim() || '手动盲测',
    expectedModel: el('manualExpectedModel').value.trim() || undefined,
    engineMode: 'dubias',
    protocol: 'multilingual3',
    replies,
    saveToHistory,
  });
  renderInstantManualResult(res);
  showToast('识别完成', 'success');
  setTimeout(() => {
    const resultCard = el('manualResultCard');
    if (resultCard && !resultCard.hidden && typeof resultCard.scrollIntoView === 'function') {
      resultCard.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }, 80);
  if (saveToHistory && res.runId) await openRun(res.runId);
}

el('scoreManualBtn').addEventListener('click', () => perform(() => submitManualReplies()));
el('openManualDetailBtn').addEventListener('click', () => {
  if (lastManualScore?.row) detailCtrl.open(lastManualScore.row, { canRerun: false });
});

// =========================================================================
// Live Sampling Stage (Dubias API Mode: 3-Column Prompts + Live Replies)
// =========================================================================
function buildPlaceholderSamples() {
  return [1, 2, 3].map(round => ({
    round,
    expectedCount: 300,
    minimumNumbers: 165,
    prompt: '',
    text: '',
    parsedCount: 0,
    state: 'pending',
  }));
}

function renderLiveProgress(progress) {
  latestLiveProgress = progress || null;
  const stage = el('liveSampleStage');
  stage.hidden = !progress;
  if (!progress) {
    focusedLaneRowId = null;
    el('liveSampleGrid').replaceChildren();
    el('liveLaneTabs').replaceChildren();
    el('liveLaneTabs').hidden = true;
    return;
  }

  const { total = 0, completed = 0, running = 0, lanes = [], recentLanes = [] } = progress;
  el('liveTitle').textContent = total > 1 ? `正在批量检测` : '正在检测';
  el('liveSummary').textContent = total
    ? `已完成 ${completed}/${total}${running ? ` · 进行中 ${running}` : ''}`
    : '准备中…';
  const bar = el('liveBar');
  bar.max = total || 1;
  bar.value = completed;

  // Combine active lanes + recently finished lanes so multi-target tabs never vanish mid-watch
  const laneMap = new Map();
  for (const lane of recentLanes) laneMap.set(lane.rowId, lane);
  for (const lane of lanes) laneMap.set(lane.rowId, lane);
  const allLanes = [...laneMap.values()];

  if (!allLanes.some(l => l.rowId === focusedLaneRowId)) {
    const firstActive = lanes[0] || allLanes[0] || null;
    focusedLaneRowId = firstActive?.rowId ?? null;
  }
  const activeLane = allLanes.find(l => l.rowId === focusedLaneRowId) || allLanes[0] || null;

  const tabsEl = el('liveLaneTabs');
  if (allLanes.length > 1) {
    tabsEl.hidden = false;
    const existingTabs = tabsEl.children;
    const sameLaneOrder = existingTabs.length === allLanes.length
      && allLanes.every((lane, i) => existingTabs[i]?.dataset?.rowId === String(lane.rowId));

    if (!sameLaneOrder) {
      tabsEl.replaceChildren(...allLanes.map(lane => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'live-lane-tab';
        btn.setAttribute('role', 'tab');
        btn.dataset.rowId = String(lane.rowId);
        const labelSpan = document.createElement('span');
        labelSpan.className = 'live-lane-label';
        btn.append(labelSpan);
        btn.addEventListener('click', () => {
          focusedLaneRowId = lane.rowId;
          renderLiveProgress(latestLiveProgress);
        });
        return btn;
      }));
    }

    allLanes.forEach((lane, i) => {
      const btn = tabsEl.children[i];
      const selected = lane.rowId === activeLane?.rowId;
      btn.setAttribute('aria-selected', String(selected));
      btn.tabIndex = selected ? 0 : -1;
      btn.dataset.done = String(Boolean(lane.done));
      const labelTxt = lane.baseLabel || lane.label || lane.accountId || '目标';
      const phaseTxt = PHASE_LABELS[lane.phase] || lane.phase || '';
      const fullText = `${labelTxt} · ${lane.model || '—'}${phaseTxt ? ` (${phaseTxt})` : ''}`;
      const labelSpan = btn.querySelector('.live-lane-label');
      if (labelSpan) {
        if (labelSpan.textContent !== fullText) labelSpan.textContent = fullText;
      } else {
        btn.textContent = fullText;
      }
      btn.title = fullText;
    });
  } else {
    tabsEl.hidden = true;
    if (tabsEl.children.length) tabsEl.replaceChildren();
  }

  const samples = Array.isArray(activeLane?.samples) && activeLane.samples.length
    ? activeLane.samples
    : buildPlaceholderSamples();
  const grid = el('liveSampleGrid');
  const currentKey = String(activeLane?.rowId ?? 'init');
  const canPatch = grid.dataset.laneKey === currentKey && grid.children.length === samples.length;

  if (canPatch) {
    samples.forEach((sample, idx) => {
      patchSampleCard(grid.children[idx], sample);
    });
  } else {
    grid.dataset.laneKey = currentKey;
    grid.replaceChildren(...samples.map((sample, idx) =>
      createSampleCard(sample, { index: idx, mode: 'api', editable: false, showToast }),
    ));
  }
}

function syncLivePolling(activeId) {
  if (!activeId) {
    if (livePollTimer) {
      clearInterval(livePollTimer);
      livePollTimer = null;
    }
    return;
  }
  if (livePollTimer) return;
  livePollTimer = setInterval(() => {
    if (document.hidden || livePollInFlight) return;
    livePollInFlight = true;
    safe(async () => {
      try {
        const res = await send('live', {}, 8_000);
        if (res.active && res.progress) {
          renderLiveProgress(res.progress);
        } else {
          syncLivePolling(null);
          await refreshState();
        }
      } catch {
        // Fallback to regular state poll
      } finally {
        livePollInFlight = false;
      }
    });
  }, 260);
}

bindTablistArrowKeys(el('liveLaneTabs'), '.live-lane-tab', btn => btn.click());

// =========================================================================
// Results Workbench (Single Direct Dubias View / Multi-Item Clean Table)
// =========================================================================
function renderKpis(run) {
  const metaEl = el('runMetaSummary');
  if (run) {
    const c = run.counts || {};
    const total = run.total || 0;
    const done = total - (c.pending || 0);
    metaEl.textContent = [
      statusLabel(run.status),
      total > 1 ? `${done}/${total}` : '',
      run.reason ? describeReason(run.reason) : '',
    ].filter(Boolean).join(' · ');
    metaEl.hidden = false;
  } else if (detailsError) {
    metaEl.textContent = detailsError;
    metaEl.hidden = false;
  } else {
    metaEl.textContent = '';
    metaEl.hidden = true;
  }
}

function updateFilterPillCounts(run, statusOptions) {
  const isBatch = Boolean(run && (run.total || 0) > 1);
  el('statusFilterPills').hidden = !isBatch;
  el('filterActionBar').hidden = !isBatch;

  const countsMap = {};
  if (Array.isArray(statusOptions)) {
    for (const opt of statusOptions) countsMap[opt.status] = opt.count;
  } else if (run?.counts) {
    countsMap.all = run.total || 0;
    Object.assign(countsMap, run.counts);
  }
  for (const btn of el('statusFilterPills').querySelectorAll('.filter-pill')) {
    const st = btn.dataset.status;
    const count = Number(countsMap[st] ?? 0);
    btn.hidden = st !== 'all' && count === 0 && st !== statusFilter;
    btn.setAttribute('aria-pressed', String(st === statusFilter));
    const span = btn.querySelector('.pill-count');
    if (span) span.textContent = String(count);
  }
}

const isMagpieRow = row => row.source === 'magpie' || (!row.source && Boolean(row.accountId));
const canRerunRow = row => isMagpieRow(row) && shownRun?.status !== 'running' && row.status !== 'pending';
const canBlockRow = row => isMagpieRow(row) && shownRun?.status !== 'running' && ['luna', 'mismatch'].includes(row.status) && !row.blocked && Boolean(appState?.manage);
const canEnableRow = row => isMagpieRow(row) && shownRun?.status !== 'running' && ['match', 'close'].includes(row.status) && Boolean(appState?.manage);
const canSelectRow = row => canRerunRow(row) || canBlockRow(row) || canEnableRow(row);

function summarizePrimaryCandidate(row) {
  const ev = row.evidence || {};
  const ens = ev.ensemble || {};
  const db = ev.dubias;

  let model = ens.topModel || '';
  let probText = '';
  if (db?.available && db.prediction) {
    if (!model) model = db.prediction;
    if (typeof db.probability === 'number') probText = pct(db.probability);
  } else if (!model && Array.isArray(ev.modeldial?.primary)) {
    model = ev.modeldial.primary[0] || '';
  }

  const tags = [];
  if (db?.rerankUsed) tags.push('WASM 重排');
  if (ev.tokenizer?.claim?.status === 'inconsistent') tags.push('分词不符');
  else if (ev.tokenizer?.claim?.status === 'consistent') tags.push('分词一致');
  if (row.source === 'magpie' && row.routeVerified === false) tags.push('路由未确认');
  if (typeof row.tokensPerSec === 'number' && row.tokensPerSec > 0) tags.push(`${row.tokensPerSec.toFixed(0)}t/s`);

  return { model: model || '—', probText, tags };
}

function buildTableRenderSig(hasRun) {
  const head = [
    selectedRunId,
    hasRun ? '1' : '0',
    shownRun?.status || '',
    detailsError,
    busy ? '1' : '0',
    appState?.active || '',
    appState?.manage ? '1' : '0',
    shownRows.length,
  ].join('|');
  if (!shownRows.length) return head;
  const rowsSig = shownRows.map(row => {
    const { manualNote, autoNote: aNote } = getNotes(row);
    const cand = summarizePrimaryCandidate(row);
    return [
      row.id,
      selectedRowIds.has(row.id) ? '1' : '0',
      displayAccountLabel(row),
      getSyncedAlias(row),
      row.source || '',
      row.provider || '',
      row.blocked ? '1' : '0',
      manualNote,
      aNote,
      row.expected || row.model || '',
      row.responseModel || '',
      row.modelNameMismatch ? '1' : '0',
      row.displayStatus || '',
      row.status || '',
      row.reason || '',
      row.summaryZh || '',
      cand.model,
      cand.probText,
      cand.tags.join(','),
    ].join('\0');
  }).join('\x1f');
  return `${head}#${rowsSig}`;
}

function normalizeModelName(name) {
  return String(name || '').trim().toLowerCase().split('/').pop();
}

function conciseVerdictSubtext(row, verdictLabel) {
  const raw = String(row.summaryZh || describeReason(row.reason) || '').trim();
  if (!raw) return '';
  const prefixes = [verdictLabel, '一致', '待复核', '建议屏蔽', '相近', '不符', '已跳过', 'Luna 降智', '已识别', '已停止', '失败'];
  let text = raw;
  for (const p of prefixes) {
    if (p && text.startsWith(p)) {
      text = text.slice(p.length).replace(/^[\s·:：→\-]+/, '');
      break;
    }
  }
  if (!text || text === verdictLabel) {
    const fallback = describeReason(row.reason);
    return fallback && fallback !== verdictLabel ? fallback : '';
  }
  return text;
}

function renderSingleDirectResult(row) {
  const singleView = el('singleResultView');
  const batchView = el('batchResultView');
  singleView.hidden = false;
  batchView.hidden = true;

  const verdict = rowVerdictInfo(row);
  const samples = extractRowSamples(row);
  renderSampleStrip(el('singleSampleStrip'), samples, { expandedIndex: null, showToast });
  renderResultHero(el('singleResultHero'), row, {
    verdictInfo: verdict,
    canRerun: canRerunRow(row),
    onRerun: r => rerunRows([r]),
    onCopyResult: async r => {
      try {
        await copyTextSafe(formatQuickResultSummary(r, statusLabel));
        showToast('已复制检测结果', 'success');
      } catch (err) {
        showToast(err.message || '复制失败', 'error');
      }
    },
  });
  el('openSingleDetailBtn').onclick = () => detailCtrl.open(row, { canRerun: canRerunRow(row), openTech: true });
}

function renderTable() {
  const tableRegion = el('tableRegion');
  const tbody = el('resultRows');
  const hasRun = Boolean(selectedRunId && shownRun);
  const showDirectSingle = Boolean(
    hasRun &&
    shownRun.status !== 'running' &&
    (shownRun.total || shownRows.length) === 1 &&
    shownRows.length === 1 &&
    statusFilter === 'all' &&
    shownRows[0].status !== 'pending',
  );

  const sig = `${showDirectSingle ? 'single' : 'batch'}|` + buildTableRenderSig(hasRun);
  if (sig === lastTableRenderSig && (showDirectSingle || tbody.children.length > 0)) {
    updateButtons();
    return;
  }
  lastTableRenderSig = sig;

  if (showDirectSingle) {
    renderSingleDirectResult(shownRows[0]);
    updateButtons();
    return;
  }

  el('singleResultView').hidden = true;
  el('batchResultView').hidden = false;

  const prevScrollLeft = typeof tableRegion.scrollLeft === 'number' ? tableRegion.scrollLeft : null;
  tbody.replaceChildren();
  const thead = tableRegion.querySelector('thead');

  if (!shownRows.length) {
    if (thead) thead.hidden = !hasRun;
    tableRegion.dataset.empty = String(!hasRun);
    const td = tbody.insertRow().insertCell();
    td.colSpan = 6;
    td.className = 'empty-table-cell';
    td.textContent = !selectedRunId
      ? '暂无检测记录 — 选好上方账号与模型后点击「开始检测」'
      : detailsError || (shownRun ? '无符合条件的结果' : '加载中…');
    el('tableCountHint').textContent = '';
    el('tableFooter').hidden = true;
    updateButtons();
    return;
  }

  if (thead) thead.hidden = false;
  tableRegion.dataset.empty = 'false';

  for (const row of shownRows) {
    const tr = tbody.insertRow();
    const checked = selectedRowIds.has(row.id);
    tr.dataset.rowId = row.id;
    tr.dataset.selected = String(checked);
    tr.addEventListener('click', event => {
      if (event.target.closest('button, input, label, a')) return;
      detailCtrl.open(row, { canRerun: canRerunRow(row) });
    });

    const cleanLabel = displayAccountLabel(row);
    const fullAlias = getSyncedAlias(row);

    // 1. Checkbox
    const cCheck = tr.insertCell();
    cCheck.className = 'col-check';
    if (canSelectRow(row)) {
      const chk = document.createElement('input');
      chk.type = 'checkbox';
      chk.checked = checked;
      chk.setAttribute('aria-label', `选择 ${cleanLabel}`);
      chk.addEventListener('change', () => {
        if (chk.checked) selectedRowIds.add(row.id);
        else selectedRowIds.delete(row.id);
        tr.dataset.selected = String(chk.checked);
        lastTableRenderSig = buildTableRenderSig(Boolean(selectedRunId && shownRun));
        updateButtons();
      });
      cCheck.append(chk);
    }

    // 2. Account + Notes + inline pencil
    const cAcc = tr.insertCell();
    cAcc.className = 'col-account';
    const topRow = document.createElement('div');
    topRow.className = 'account-name-row';
    const accMain = document.createElement('span');
    accMain.className = 'cell-main';
    accMain.textContent = cleanLabel;
    if (fullAlias) accMain.title = fullAlias;
    topRow.append(accMain);
    if (isMagpieRow(row) && row.accountId) {
      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'note-edit-btn';
      editBtn.textContent = '✎';
      editBtn.title = '编辑手动备注';
      editBtn.addEventListener('click', () => openNoteEditor(row.accountId, cleanLabel, row));
      topRow.append(editBtn);
    }
    cAcc.append(topRow);

    const accTags = document.createElement('div');
    accTags.className = 'cell-tags';
    if (row.source && row.source !== 'magpie') accTags.append(makeTag(SOURCE_TAGS[row.source] || row.source, 'provider'));
    else if (row.provider) accTags.append(makeTag(row.provider, 'provider'));
    if (row.blocked) accTags.append(makeTag('已屏蔽', 'exhausted'));
    const { manualNote, autoNote: aNote } = getNotes(row);
    if (manualNote) {
      const mp = document.createElement('span');
      mp.className = 'note-pill note-pill-manual';
      mp.textContent = manualNote;
      mp.title = `手动备注：${manualNote}`;
      accTags.append(mp);
    }
    if (aNote) {
      const ap = document.createElement('span');
      ap.className = 'note-pill note-pill-auto';
      ap.textContent = aNote;
      ap.title = `自动备注：${aNote}`;
      accTags.append(ap);
    }
    cAcc.append(accTags);

    // 3. Model (+ responseModel mismatch)
    const cMod = tr.insertCell();
    cMod.className = 'col-model';
    const modMain = document.createElement('div');
    modMain.className = 'cell-main mono';
    modMain.textContent = row.expected || row.model || '—';
    cMod.append(modMain);
    if (row.modelNameMismatch && row.responseModel) {
      const warn = document.createElement('span');
      warn.className = 'warn-inline-tag mono';
      warn.textContent = `虚标: ${row.responseModel}`;
      cMod.append(warn);
    } else if (row.responseModel && normalizeModelName(row.responseModel) !== normalizeModelName(row.expected || row.model)) {
      const sub = document.createElement('span');
      sub.className = 'cell-sub mono';
      sub.textContent = `返回: ${row.responseModel}`;
      cMod.append(sub);
    }

    // 4. Verdict Badge + concise short reason
    const cVer = tr.insertCell();
    cVer.className = 'col-verdict';
    const verdict = rowVerdictInfo(row);
    const pill = document.createElement('span');
    pill.className = 'pill';
    pill.dataset.status = verdict.status;
    pill.textContent = verdict.label;
    cVer.append(pill);
    const shortInfo = conciseVerdictSubtext(row, verdict.label);
    if (shortInfo && shortInfo !== verdict.label) {
      const sub = document.createElement('span');
      sub.className = 'cell-sub';
      sub.textContent = shortInfo;
      cVer.append(sub);
    }

    // 5. Primary Candidate + confidence
    const cCand = tr.insertCell();
    cCand.className = 'col-candidate';
    const cand = summarizePrimaryCandidate(row);
    const candMain = document.createElement('div');
    candMain.className = 'cell-main mono';
    candMain.textContent = cand.probText ? `${cand.model} ${cand.probText}` : cand.model;
    cCand.append(candMain);
    if (cand.tags.length) {
      const sub = document.createElement('span');
      sub.className = 'cell-sub';
      sub.textContent = cand.tags.join(' · ');
      cCand.append(sub);
    }

    // 6. Actions
    const cOps = tr.insertCell();
    cOps.className = 'col-ops';
    const ops = document.createElement('div');
    ops.className = 'row-ops';
    const detailBtn = document.createElement('button');
    detailBtn.type = 'button';
    detailBtn.textContent = '查看回答';
    detailBtn.addEventListener('click', () => detailCtrl.open(row, { canRerun: canRerunRow(row) }));
    ops.append(detailBtn);
    if (canRerunRow(row)) {
      const rerunBtn = document.createElement('button');
      rerunBtn.type = 'button';
      rerunBtn.className = 'accent';
      rerunBtn.textContent = '复测';
      rerunBtn.disabled = busy || Boolean(appState?.active);
      rerunBtn.addEventListener('click', () => rerunRows([row]));
      ops.append(rerunBtn);
    }
    cOps.append(ops);
  }

  if (prevScrollLeft !== null) tableRegion.scrollLeft = prevScrollLeft;
  el('tableCountHint').textContent = `已加载 ${shownRows.length} 条`;
  el('tableFooter').hidden = false;
  updateButtons();
}

function localSelectedSupportedCount() {
  if (!accountsLoaded) return 0;
  if (chosenModels === null) return modelOptions.filter(m => m.supported !== false).length;
  let n = 0;
  for (const m of modelOptions) if (m.supported !== false && chosenModels.has(m.id)) n++;
  return n;
}

function updateButtons() {
  const active = appState?.active;
  const noModelsPicked = hasNoSelectedModels();
  const noAccountsPicked = accountsLoaded && accountOptions.filter(isAccountSelected).length === 0;
  const hasSupported = !noModelsPicked && !noAccountsPicked && (accountsLoaded ? localSelectedSupportedCount() > 0 : Boolean(lastEstimate?.supported));
  el('startScanBtn').disabled = busy || Boolean(active) || !hasSupported;

  const disabledAccountCount = accountOptions.filter(a => !a.enabled).length;
  const showRecheck = accountsLoaded && disabledAccountCount > 0;
  el('recheckDisabledBtn').disabled = !showRecheck || busy || Boolean(active) || !appState?.gateway?.reachable || noModelsPicked;
  el('recheckDisabledBtn').textContent = disabledAccountCount > 0 ? `复检未启用 (${disabledAccountCount})` : '复检未启用';

  el('cancelScanBtn').hidden = !active;
  el('cancelScanBtn').disabled = !active || busy || stoppingRunId === active;
  el('cancelScanBtn').textContent = active && stoppingRunId === active ? '停止中…' : '停止';
  el('extCancelBtn').hidden = !active;
  el('extCancelBtn').disabled = el('cancelScanBtn').disabled;
  el('liveStopBtn').disabled = el('cancelScanBtn').disabled;
  el('liveStopBtn').textContent = el('cancelScanBtn').textContent;
  el('extRunQueueBtn').disabled = busy || Boolean(active) || externalQueue.length === 0;
  el('extQuickRunBtn').disabled = busy || Boolean(active);

  const hasRun = Boolean(selectedRunId && shownRun);
  const hasHistory = (appState?.history?.length || 0) > 0;
  const isMagpieBatch = !shownRun?.source || shownRun.source === 'magpie';
  el('batchSelectShell').hidden = !hasHistory && !hasRun;
  el('applyBatchNotesBtn').disabled = !hasRun || busy || !isMagpieBatch;

  const canManage = Boolean(appState?.manage);
  const eligible = shownRows.filter(canSelectRow);
  const checked = eligible.filter(r => selectedRowIds.has(r.id));
  const enables = checked.filter(canEnableRow);
  const reruns = checked.filter(canRerunRow);
  const blocks = checked.filter(canBlockRow);
  const enCnt = new Set(enables.map(r => r.accountId)).size;
  const bkCnt = new Set(blocks.map(r => r.accountId)).size;

  const allChk = el('selectAllRows');
  allChk.checked = eligible.length > 0 && checked.length === eligible.length;
  allChk.indeterminate = checked.length > 0 && !allChk.checked;
  allChk.disabled = busy || !eligible.length;
  allChk.hidden = !eligible.length;

  el('bulkActionsBar').hidden = !hasRun || checked.length === 0;
  el('bulkEnableBtn').hidden = !canManage;
  el('bulkEnableOnlyBtn').hidden = !canManage;
  el('bulkBlockBtn').hidden = !canManage;

  el('bulkEnableBtn').disabled = busy || !enables.length;
  el('bulkEnableBtn').textContent = enCnt ? `启用(${enCnt})` : '启用';
  el('bulkEnableOnlyBtn').disabled = busy || !enables.length;
  el('bulkEnableOnlyBtn').textContent = enCnt ? `仅启用(${enCnt})` : '仅启用';
  el('bulkRerunBtn').disabled = busy || Boolean(active) || !reruns.length;
  el('bulkRerunBtn').textContent = reruns.length ? `复测(${reruns.length})` : '复测';
  el('bulkBlockBtn').disabled = busy || !blocks.length;
  el('bulkBlockBtn').textContent = bkCnt ? `屏蔽(${bkCnt})` : '屏蔽';

  const countEl = el('selectedCount');
  countEl.textContent = checked.length ? `已选 ${checked.length} 项` : '';
  countEl.hidden = !checked.length;

  const cronVal = el('cronInput').value.trim().replace(/\s+/g, ' ');
  el('saveScheduleBtn').disabled = busy || el('cronInput').disabled;
  renderCronPresetsHighlight(cronVal);
  renderMagpieAliasUi(appState?.magpieAlias);
}

// =========================================================================
// Details & State Sync
// =========================================================================
async function loadDetails(append = false) {
  const rev = ++detailsRev;
  const runId = selectedRunId;
  if (!runId) {
    shownRun = null;
    shownRows = [];
    renderKpis(null);
    updateFilterPillCounts(null, null);
    renderTable();
    return;
  }
  let cursor = append ? nextAfter : 0;
  if (cursor === null) return;
  const collected = [];
  let result = null;
  let loaded = 0;

  do {
    try {
      result = await send('details', { runId, status: statusFilter, after: cursor, limit: 60 });
    } catch (err) {
      if (rev !== detailsRev || runId !== selectedRunId) return;
      detailsError = err.message || '读取失败';
      renderTable();
      return;
    }
    if (rev !== detailsRev || runId !== selectedRunId) return;
    collected.push(...(result.rows || []));
    cursor = result.nextAfter ?? null;
    loaded++;
  } while (!append && loaded < loadedPages && cursor !== null);

  shownRun = result.run || null;
  detailsError = shownRun ? '' : '批次不存在';
  shownRows = append ? [...shownRows, ...collected] : collected;
  nextAfter = cursor;
  if (append && collected.length) loadedPages++;

  el('loadMoreBtn').hidden = nextAfter === null;
  renderKpis(shownRun);
  updateFilterPillCounts(shownRun, result.statusOptions);
  renderTable();

  if (!append && shownRun && shownRun.status !== 'running') {
    reportCtrl.invalidateCache();
    if (el('settingsDialog').open && activeSettingsTab === 'maintenance') {
      void reportCtrl.loadForSettings(selectedRunId, appState?.history || []);
    }
  }
}

function selectRun(runId) {
  if (runId === selectedRunId) return;
  selectedRunId = runId;
  statusFilter = 'all';
  selectedRowIds.clear();
  shownRows = [];
  shownRun = null;
  nextAfter = null;
  loadedPages = 1;
  detailsError = '';
  el('loadMoreBtn').hidden = true;
  renderTable();
}

async function openRun(runId) {
  if (!runId) return;
  selectRun(runId);
  await refreshState();
}

function renderBlockedList() {
  const blocked = appState?.blocked || [];
  el('blockedCountBadge').textContent = String(blocked.length);
  el('blockedEmpty').hidden = blocked.length > 0;
  const mini = el('blockedMiniCount');
  mini.textContent = String(blocked.length);
  mini.hidden = blocked.length === 0;

  const list = el('blockedList');
  const sig = `${busy ? 1 : 0}|${appState?.manage ? 1 : 0}|` + blocked.map(e => `${e.accountId}\0${e.provider || ''}\0${e.baseLabel || e.label || ''}\0${e.at || ''}`).join('\x1f');
  if (sig === lastBlockedSig) return;
  lastBlockedSig = sig;
  list.replaceChildren(...blocked.map(entry => {
    const li = document.createElement('li');
    const info = document.createElement('div');
    const title = document.createElement('strong');
    title.textContent = `${entry.provider || 'Magpie'} · ${entry.baseLabel || entry.label || entry.accountId}`;
    const sub = document.createElement('span');
    sub.className = 'cell-sub';
    sub.textContent = formatTime(entry.at);
    info.append(title, sub);

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'compact-btn';
    btn.textContent = '恢复';
    btn.disabled = busy || !appState?.manage;
    btn.addEventListener('click', () => {
      perform(async () => {
        const res = await send('restore', { accountIds: [entry.accountId] });
        const ok = res.results?.[0]?.status === 'restored';
        showToast(ok ? '已恢复账号' : '恢复未确认', ok ? 'success' : 'error');
        await loadPreview();
        await refreshState();
        await loadDetails();
      });
    });

    li.append(info, btn);
    return li;
  }));
}

function renderScheduleState(inspection) {
  if (!inspection) return;
  const cron = inspection.cron || '';
  const pill = el('scheduleStatusPill');
  if (cron) {
    pill.textContent = cron;
    pill.dataset.status = 'match';
  } else {
    pill.textContent = '已关闭';
    pill.dataset.status = 'unsupported';
  }
  const meta = el('scheduleMeta');
  if (!cron) {
    meta.textContent = '';
    meta.hidden = true;
  } else {
    meta.textContent = Array.isArray(inspection.nextSlots) && inspection.nextSlots.length
      ? `下次执行：${inspection.nextSlots.slice(0, 2).map(formatTime).join(' ｜ ')}`
      : '等待下个周期触发';
    meta.hidden = false;
  }
}

async function refreshState() {
  const rev = ++stateRev;
  const prev = appState;
  try {
    const data = await send('state');
    if (rev !== stateRev) return;
    appState = data;
    renderHeaderStatus(data);

    if (data.banks) bankCtrl.renderBanks(data.banks);
    if (data.groups) syncGroupsFromData(data.groups);
    if (data.inspection) {
      if (!prev) {
        el('cronInput').value = data.inspection.cron || '';
        el('cronInput').disabled = false;
      }
      renderScheduleState(data.inspection);
    }

    if (!prev && data.settings) {
      engineMode = 'dubias';
      protocol = 'multilingual3';
      applySettingsToLocalVars(data.settings);
      el('concurrency').disabled = false;
      el('staggerSeconds').disabled = false;
      el('saveSettingsBtn').disabled = false;
      el('saveSettingsBtn').dataset.dirty = 'false';
    }
    renderMagpieAliasUi(data.magpieAlias);

    if (stoppingRunId !== data.active) stoppingRunId = '';
    renderLiveProgress(data.progress);
    syncLivePolling(data.active);

    const history = Array.isArray(data.history) ? data.history.slice(0, 20) : [];
    const sel = el('batchSelect');
    const items = history.length ? history.map(r => [r.id, batchLabel(r)]) : [['', '暂无批次']];
    const changed = sel.options.length !== items.length || items.some(([v, t], i) => sel.options[i]?.value !== v || sel.options[i]?.text !== t);
    if (changed) sel.replaceChildren(...items.map(([v, t]) => new Option(t, v)));

    const latestId = history[0]?.id || '';
    if (!selectedRunId || (!history.some(r => r.id === selectedRunId) && latestId)) {
      selectRun(latestId);
    } else if (prev?.history?.[0]?.id === selectedRunId && latestId && latestId !== selectedRunId) {
      selectRun(latestId);
    }
    sel.value = selectedRunId;
    syncDropdown(sel);

    renderBlockedList();
    if (!selectedRunId || !shownRun || data.active === selectedRunId || prev?.active === selectedRunId) {
      await loadDetails();
    } else {
      updateButtons();
    }
  } catch (err) {
    if (rev !== stateRev) return;
    renderHeaderStatus(null);
    if (!prev) showNotice(`连接失败：${err.message}`, 'error');
  }
}

// =========================================================================
// Bulk Actions & Confirmation Modals
// =========================================================================
function perform(action) {
  if (busy) return;
  busy = true;
  updateButtons();
  safe(async () => {
    try { await action(); }
    finally {
      busy = false;
      renderAccounts();
      renderModels();
      renderBlockedList();
      updateButtons();
    }
  });
}

function rerunRows(rows) {
  if (!rows.length || !selectedRunId) return;
  perform(async () => {
    const res = await send('rerun', {
      runId: selectedRunId,
      rowIds: rows.map(r => r.id),
      engineMode,
      protocol,
      tokenizerProbe,
    });
    if (!res.runId) { showToast('所选项已过期', 'error'); return; }
    showToast(`已发起 ${rows.length - (res.stale?.length || 0)} 项复测`, 'success');
    await openRun(res.runId);
    scrollToLiveStage();
  });
}

function confirmBlockModal(row) {
  const dialog = el('confirmBlockDialog');
  el('confirmBlockLabel').textContent = `${row.provider || 'Magpie'} · ${displayAccountLabel(row)}`;
  el('confirmBlockReason').textContent = `${row.expected || row.model} · ${statusLabel(row.status)}`;
  return new Promise(resolve => {
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'confirm'), { once: true });
    dialog.returnValue = '';
    dialog.showModal();
  });
}
el('cancelBlockBtn').addEventListener('click', () => el('confirmBlockDialog').close('cancel'));
el('applyBlockBtn').addEventListener('click', () => el('confirmBlockDialog').close('confirm'));

function confirmEnableModal(rows, exclusive) {
  const dialog = el('confirmEnableDialog');
  const unique = new Map(rows.map(r => [r.accountId, `${r.provider || 'Magpie'} · ${displayAccountLabel(r)}`]));
  el('confirmEnableTitle').textContent = exclusive ? '确认仅启用' : '确认启用';
  el('confirmEnableSummary').textContent = `将启用以下 ${unique.size} 个账号：`;
  const warn = el('confirmEnableWarning');
  warn.hidden = !exclusive;
  if (exclusive) warn.textContent = '将停用同供应商下所有其他账号，请核对清单！';
  const btn = el('applyEnableBtn');
  btn.textContent = exclusive ? '确认仅启用' : '确认启用';
  btn.className = exclusive ? 'danger' : 'primary';
  el('confirmEnableList').replaceChildren(...[...unique.values()].map(t => {
    const li = document.createElement('li');
    li.textContent = t;
    return li;
  }));
  return new Promise(resolve => {
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'confirm'), { once: true });
    dialog.returnValue = '';
    dialog.showModal();
  });
}
el('cancelEnableBtn').addEventListener('click', () => el('confirmEnableDialog').close('cancel'));
el('applyEnableBtn').addEventListener('click', () => el('confirmEnableDialog').close('confirm'));

function handleBulkEnable(exclusive) {
  const rows = shownRows.filter(r => selectedRowIds.has(r.id) && canEnableRow(r));
  if (!rows.length || !selectedRunId) return;
  perform(async () => {
    if (!await confirmEnableModal(rows, exclusive)) return;
    const res = await send(exclusive ? 'enableExclusive' : 'enable', {
      runId: selectedRunId,
      rowIds: rows.map(r => r.id),
      provider: activeProvider !== 'all' ? activeProvider : undefined,
      confirmed: true,
    }, 120_000);
    const activeSet = new Set([...(res.enabled || []), ...(res.alreadyEnabled || [])]);
    for (const r of rows) if (activeSet.has(r.accountId)) selectedRowIds.delete(r.id);
    showToast(`已启用 ${res.enabled?.length || 0} 个${exclusive ? ` · 停用 ${res.disabled?.length || 0} 个` : ''}`, res.failed?.length ? 'error' : 'success');
    await loadPreview();
    await refreshState();
    await loadDetails();
  });
}

el('bulkEnableBtn').addEventListener('click', () => handleBulkEnable(false));
el('bulkEnableOnlyBtn').addEventListener('click', () => handleBulkEnable(true));
el('bulkRerunBtn').addEventListener('click', () => rerunRows(shownRows.filter(r => selectedRowIds.has(r.id) && canRerunRow(r))));
el('bulkBlockBtn').addEventListener('click', () => {
  const rows = shownRows.filter(r => selectedRowIds.has(r.id) && canBlockRow(r));
  if (!rows.length || !selectedRunId) return;
  perform(async () => {
    const byAcc = new Map();
    for (const r of rows) if (!byAcc.has(r.accountId)) byAcc.set(r.accountId, r);
    let ok = 0;
    for (const row of byAcc.values()) {
      if (!await confirmBlockModal(row)) break;
      const res = await send('block', { runId: selectedRunId, rowIds: [row.id], confirmed: true });
      if (res.results?.[0]?.status === 'blocked') {
        ok++;
        for (const r of rows) if (r.accountId === row.accountId) selectedRowIds.delete(r.id);
      }
    }
    showToast(`已屏蔽 ${ok} 个账号`, 'success');
    await loadPreview();
    await refreshState();
    await loadDetails();
  });
});

// =========================================================================
// Results Filters, Export & Cron
// =========================================================================
el('batchSelect').addEventListener('change', () => { selectRun(el('batchSelect').value); safe(() => loadDetails()); });

el('statusFilterPills').addEventListener('click', event => {
  const btn = event.target.closest('.filter-pill');
  if (!btn || btn.dataset.status === statusFilter) return;
  statusFilter = btn.dataset.status;
  selectedRowIds.clear();
  shownRows = [];
  nextAfter = null;
  loadedPages = 1;
  safe(() => loadDetails());
});

function syncRowSelectionDom() {
  const tbody = el('resultRows');
  if (tbody.children.length === shownRows.length) {
    for (const tr of tbody.children) {
      const rowId = tr.dataset?.rowId;
      if (!rowId) continue;
      const isSelected = selectedRowIds.has(rowId);
      tr.dataset.selected = String(isSelected);
      const chk = tr.querySelector('input[type="checkbox"]');
      if (chk) chk.checked = isSelected;
    }
    lastTableRenderSig = buildTableRenderSig(Boolean(selectedRunId && shownRun));
    updateButtons();
  } else {
    renderTable();
  }
}

el('selectAllRows').addEventListener('change', () => {
  const check = el('selectAllRows').checked;
  for (const r of shownRows) if (canSelectRow(r)) {
    if (check) selectedRowIds.add(r.id);
    else selectedRowIds.delete(r.id);
  }
  syncRowSelectionDom();
});

el('clearRowSelectionBtn').addEventListener('click', () => {
  selectedRowIds.clear();
  syncRowSelectionDom();
});

el('loadMoreBtn').addEventListener('click', () => {
  if (loadingMore || nextAfter === null) return;
  safe(async () => {
    loadingMore = true;
    el('loadMoreBtn').disabled = true;
    try { await loadDetails(true); }
    finally { loadingMore = false; el('loadMoreBtn').disabled = false; }
  });
});

function renderCronPresetsHighlight(val) {
  for (const btn of el('cronPresets').querySelectorAll('.mini-pill')) {
    btn.setAttribute('aria-pressed', String(btn.dataset.cron === val));
  }
}

el('cronPresets').addEventListener('click', event => {
  const btn = event.target.closest('.mini-pill');
  if (!btn || el('cronInput').disabled) return;
  el('cronInput').value = btn.dataset.cron;
  renderCronPresetsHighlight(btn.dataset.cron);
  updateButtons();
});
el('cronInput').addEventListener('input', () => updateButtons());
el('cronInput').addEventListener('keydown', e => { if (e.key === 'Enter' && !e.isComposing) el('saveScheduleBtn').click(); });

el('saveScheduleBtn').addEventListener('click', () => {
  const cron = el('cronInput').value.trim().replace(/\s+/g, ' ');
  if (cron && hasNoSelectedModels()) {
    showToast('请选择至少 1 个模型后再开启定时巡检', 'info');
    return;
  }
  const modelsForSchedule = selectedModelIdsForApi() ?? [];
  perform(async () => {
    const res = await send('inspection', {
      cron,
      provider: activeProvider,
      models: modelsForSchedule,
      accountIds: currentAccountIdsForApi(),
      engineMode,
      protocol,
      tokenizerProbe,
      includeExhausted,
    });
    el('cronInput').value = res.cron || '';
    renderScheduleState(res);
    showToast(res.cron ? '定时巡检已保存' : '已关闭定时巡检', 'success');
  });
});

// Click backdrop to close non-destructive modals
for (const dialogId of ['settingsDialog', 'detailDialog', 'groupDialog', 'noteDialog']) {
  const dlg = el(dialogId);
  dlg.addEventListener('click', event => {
    if (event.target === dlg) dlg.close();
  });
}

// =========================================================================
// Boot & Smart Polling
// =========================================================================
syncEngineUi();
renderAccountGroupBar();
renderModelGroupBar();
renderExternalQueue();
renderTable();

safe(async () => {
  await refreshState();
  await loadPreview();
});

setInterval(() => {
  if (document.hidden || busy || loadingMore || polling) return;
  polling = true;
  safe(async () => {
    try { await refreshState(); }
    finally { polling = false; }
  });
}, 2500);
