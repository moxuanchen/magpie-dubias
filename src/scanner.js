import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { currentSlot, defaultCron, formatBeijingTime, nextSlots, parseCron } from './cron.js';
import { EXTERNAL_PROTOCOLS, sanitizeHeaders } from './external-client.js';
import { exhaustedModelsForQuota, exhaustedWindows, formatQuotaSummary, ProbeError } from './gateway.js';
import {
  createMagpieAliasSyncer,
  formatAliasStatusTag,
  hasPluginAliasTag,
  stripPluginAliasTag,
} from './magpie-alias.js';
import { buildReport, redactSecrets } from './report.js';
import { isValidDisplayStatus, outcomes } from './store.js';

export const ENGINE_MODES = ['dubias'];
export const PROTOCOLS = ['multilingual3'];
export const VALID_SYNC_INTERVALS = [0, 6, 12, 24, 72];
export const VALID_SYNC_SOURCES = ['dubias'];

const providerIdRe = /^[a-z0-9][a-z0-9_.-]{0,127}$/i;
const opaqueIdRe = /^[a-z0-9_-]{43}$/i;
const uuidRe = /^[a-f0-9-]{36}$/i;
const modelStrRe = /^[a-z0-9][a-z0-9._:@/-]{0,229}$/i;

const SETTINGS_KEY = 'detectorSettings';
const INSPECTION_KEY = 'scheduledInspection';
const BANK_SYNC_CONFIG_KEY = 'bankSyncConfig';
const BANK_SYNC_META_KEY = 'bankSyncMeta';

const DEFAULT_SETTINGS = {
  concurrency: 4,
  staggerMs: 3_000,
  engineMode: 'dubias',
  protocol: 'multilingual3',
  tokenizerProbe: false,
  includeExhausted: false,
  skipExhausted: true,
  skipRateLimited: true,
  autoNote: true,
  syncMagpieAlias: true,
};

const DEFAULT_INSPECTION = {
  cron: '',
  enabledAt: null,
  provider: 'codex',
  models: [],
  accountIds: null,
  engineMode: 'dubias',
  protocol: 'multilingual3',
  tokenizerProbe: false,
  includeExhausted: false,
};

const DEFAULT_BANK_SYNC_CONFIG = {
  enabled: true,
  intervalHours: 12,
  sources: [...VALID_SYNC_SOURCES],
};

function defaultSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      cleanup();
      reject(new ProbeError('cancelled'));
    };
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}

function errorCode(error) {
  return error instanceof ProbeError ? error.code : 'internal_error';
}

function resolveEffectiveProtocol() {
  return 'multilingual3';
}

function normalizeModelList(value) {
  if (!Array.isArray(value) || value.length > 500) return null;
  const out = [];
  const seen = new Set();
  for (const item of value) {
    if (typeof item !== 'string' || !item.trim() || item.length > 230 || !modelStrRe.test(item.trim())) return null;
    const trimmed = item.trim();
    const key = trimmed.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(trimmed);
    }
  }
  return out;
}

function isAccountIdList(value) {
  return (
    value === null ||
    (Array.isArray(value) && value.length <= 500 && value.every(id => typeof id === 'string' && opaqueIdRe.test(id)))
  );
}

function isRowIdList(value) {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= 500 &&
    value.every(id => Number.isSafeInteger(id) && id > 0)
  );
}

function usageFormatForProtocol(proto) {
  if (proto === 'anthropic_messages') return 'anthropic';
  if (proto === 'openai_responses') return 'responses';
  return 'openai';
}

async function boundedScan(targets, signal, limit, providerLimit, inspectFn) {
  const inFlight = new Set();
  const providers = new Map();
  const accounts = new Set();
  const queue = [...targets];

  while (queue.length || inFlight.size) {
    while (!signal.aborted && inFlight.size < limit) {
      let next = -1;
      let fewest = Infinity;
      for (const [index, target] of queue.entries()) {
        const running = providers.get(target.provider) ?? 0;
        if (running >= fewest || running >= providerLimit(target.provider) || accounts.has(target.accountId)) {
          continue;
        }
        next = index;
        fewest = running;
        if (!running) break;
      }
      if (next < 0) break;
      const [target] = queue.splice(next, 1);
      accounts.add(target.accountId);
      providers.set(target.provider, (providers.get(target.provider) ?? 0) + 1);
      const work = inspectFn(target).finally(() => {
        accounts.delete(target.accountId);
        providers.set(target.provider, Math.max(0, (providers.get(target.provider) ?? 1) - 1));
        inFlight.delete(work);
      });
      inFlight.add(work);
    }
    if (!inFlight.size) return;
    try {
      await Promise.race(inFlight);
    } catch (error) {
      await Promise.allSettled(inFlight);
      throw error;
    }
  }
}

function normalizeStatus(status) {
  return outcomes.includes(status) ? status : 'review';
}

function summarizeProbeErrorZh(code, httpStatus) {
  if (code === 'cancelled') return '已停止';
  if (code === 'timeout') return '请求超时';
  if (code === 'quota_exhausted') return '已跳过 · 额度已用完';
  if (code === 'rate_limited' || httpStatus === 429) return '已跳过 · 限流 (429)';
  if (code === 'forbidden' || httpStatus === 401 || httpStatus === 403) return `鉴权失败 (${httpStatus ?? 403})`;
  if (code === 'invalid_sample') return '非整数指纹样本';
  if (code === 'route_unverified') return '路由未命中目标号';
  if (httpStatus) return `请求失败 (HTTP ${httpStatus})`;
  return `异常 (${code})`;
}

const QUOTA_ERR_RE = /insufficient_quota|quota.*exceeded|out of quota|credit balance|billing.*limit|usage limit|额度|余额不足/i;
const RATE_LIMIT_ERR_RE = /rate.?limit|too many requests|throttl|限流|频率/i;

function classifyLimitError(error) {
  if (!(error instanceof ProbeError)) return null;
  const msg = String(error.message || '');
  if (error.code === 'quota_exhausted' || error.httpStatus === 402 || QUOTA_ERR_RE.test(msg)) {
    return 'quota_exhausted';
  }
  if (error.code === 'rate_limited' || error.httpStatus === 429 || RATE_LIMIT_ERR_RE.test(msg)) {
    return 'rate_limited';
  }
  return null;
}

const RETRYABLE_ROUND_CODES = new Set([
  'timeout',
  'gateway_unavailable',
  'upstream_error',
  'invalid_sample',
  'invalid_response',
]);

function isRetryableRoundError(error) {
  if (!(error instanceof ProbeError)) return false;
  if (error.code === 'cancelled') return false;
  if (classifyLimitError(error)) return false;
  if (
    ['forbidden', 'invalid_selection', 'invalid_url', 'invalid_request'].includes(error.code) ||
    (error.httpStatus && [400, 401, 402, 403, 404, 405, 415, 422, 429].includes(error.httpStatus))
  ) {
    return false;
  }
  if (error.httpStatus && error.httpStatus >= 500) return true;
  return RETRYABLE_ROUND_CODES.has(error.code);
}

function countValidIntegers(text, engines) {
  if (typeof engines?.parseIntegers === 'function') {
    return engines.parseIntegers(text).length;
  }
  const matches = String(text ?? '').match(/\b\d+\b/g);
  return matches ? matches.length : 0;
}

function minimumNumbersForPrompt(promptItem) {
  if (Number.isFinite(promptItem?.minimumNumbers) && promptItem.minimumNumbers > 0) {
    return promptItem.minimumNumbers;
  }
  return Math.max(80, Math.ceil(Number(promptItem?.expectedCount ?? 300) * 0.55));
}

function shortModelLabel(model) {
  if (typeof model !== 'string' || !model) return '';
  const tail = model.includes('/') ? model.split('/').slice(1).join('/') : model;
  return tail.replace(/^gpt-/i, '');
}

function beijingMonthDay(nowMs) {
  const iso = formatBeijingTime(nowMs);
  return iso ? `${iso.slice(5, 7)}/${iso.slice(8, 10)}` : '';
}

function extractRowTopModel(row) {
  const rawMdPrimary = row?.evidence?.modeldial?.primary;
  const mdPrimary = Array.isArray(rawMdPrimary) ? rawMdPrimary[0] : rawMdPrimary;
  return (
    row?.evidence?.ensemble?.topModel ??
    mdPrimary ??
    row?.evidence?.dubias?.prediction ??
    row?.evidence?.modeltrace?.prediction ??
    ''
  );
}

function formatRowAliasTag(row) {
  const isBlind = row?.reason === 'blind_identified' || (!row?.expected && row?.status === 'match');
  return formatAliasStatusTag({
    status: isBlind ? 'blind_identified' : row?.status,
    reason: row?.reason,
    expected: isBlind ? null : (row?.expected || row?.model),
    topModel: extractRowTopModel(row),
  });
}

function formatAutoNoteText(row, nowMs) {
  const md = beijingMonthDay(nowMs);
  const shortM = shortModelLabel(row.expected || row.model);
  const cand = extractRowTopModel(row);
  switch (row.status) {
    case 'match':
      if (row.reason === 'blind_identified' || !row.expected) {
        return { autoNote: `已识别 · ${shortModelLabel(cand) || shortM} ${md}`.trim(), autoTag: 'match' };
      }
      return { autoNote: `一致 · ${shortM} ${md}`.trim(), autoTag: 'match' };
    case 'close':
      return { autoNote: `相近 · ${shortM} ${md}`.trim(), autoTag: 'close' };
    case 'luna':
      return { autoNote: `Luna降智 ${md}`.trim(), autoTag: 'luna' };
    case 'mismatch':
      return { autoNote: `不符→${cand || '未知'} ${md}`.trim(), autoTag: 'mismatch' };
    case 'skipped':
      return {
        autoNote: `${row.reason === 'quota_exhausted' ? '额度跳过' : '限流跳过'} ${md}`.trim(),
        autoTag: 'skipped',
      };
    case 'review':
      return {
        autoNote: `${row.reason === 'route_unverified' ? '路由未核验' : `待复核 · ${shortM}`} ${md}`.trim(),
        autoTag: 'review',
      };
    case 'failed':
      return { autoNote: `失败(${row.reason || 'err'}) ${md}`.trim(), autoTag: 'failed' };
    default:
      return null;
  }
}

const VERDICT_PRIORITY = {
  luna: 6,
  mismatch: 5,
  failed: 4,
  review: 3,
  skipped: 2,
  close: 1,
  match: 1,
};

export function createScanner({
  gateway,
  externalClient,
  store,
  engines,
  aliasSyncer = createMagpieAliasSyncer(),
  dataDir = '',
  adminKeyPath = null,
  pluginVersion = '2.2.1',
  gatewayVersion = null,
  now = Date.now,
  sleep = defaultSleep,
  maxRoundRetries = 1,
  retryDelayMs = 600,
  roundConcurrency = null,
  roundStaggerMs = null,
}) {
  const resolvedAdminKeyPath = adminKeyPath || (dataDir ? join(dataDir, 'admin-key') : null);
  let active = null;
  let changing = false;
  let bankUpdating = false;
  let pendingReload = false;
  let disposed = false;

  const cooldown = new Map();
  const displayLabels = new Map();
  store.repair(now());

  function getMagpieAliasStatus() {
    return {
      available: Boolean(aliasSyncer?.available),
      syncedCount: store.countSyncedMagpieNotes(),
    };
  }

  async function syncMagpieAliasForAccount(account, statusTag) {
    if (!aliasSyncer?.available || !account || account.kind !== 'account' || !account.user) {
      return {
        ok: false,
        skipped: true,
        error: !aliasSyncer?.available ? 'cli_unavailable' : 'not_subscription_account',
      };
    }
    if (!statusTag) {
      return { ok: false, skipped: true, error: 'empty_status_tag' };
    }
    const existing = !disposed ? store.getAccountNote(account.accountId) : null;
    const savedBaseAlias =
      existing && (existing.magpieSyncedAlias || existing.magpieSyncedAt)
        ? existing.magpieBaseAlias
        : null;
    const currentLabel = account.rawLabel || account.displayLabel || account.user || '';
    const res = await aliasSyncer.syncAccount({
      agent: account.provider,
      email: account.user,
      kind: account.kind,
      currentLabel,
      savedBaseAlias,
      statusTag,
    });
    if (res.ok && !disposed) {
      try {
        const ts = now();
        store.setMagpieAliasState({
          accountId: account.accountId,
          magpieBaseAlias: res.baseAlias ?? '',
          magpieSyncedAlias: res.alias ?? '',
          magpieSyncedAt: ts,
          nowMs: ts,
        });
        if (res.alias) {
          displayLabels.set(account.accountId, { provider: account.provider, label: res.alias });
        }
      } catch {
        // Ignore late writes if SQLite store closed during shutdown.
      }
    }
    return res;
  }

  async function revertMagpieAliasForAccount(account, existingNote = null) {
    if (!aliasSyncer?.available || !account || account.kind !== 'account' || !account.user) {
      return {
        ok: false,
        skipped: true,
        error: !aliasSyncer?.available ? 'cli_unavailable' : 'not_subscription_account',
      };
    }
    const note = existingNote ?? (!disposed ? store.getAccountNote(account.accountId) : null);
    const currentLabel = account.rawLabel || account.displayLabel || account.user || '';
    const res = await aliasSyncer.revertAccount({
      agent: account.provider,
      email: account.user,
      kind: account.kind,
      currentLabel,
      savedBaseAlias: note?.magpieBaseAlias ?? '',
    });
    if (res.ok && !disposed) {
      try {
        const ts = now();
        store.setMagpieAliasState({
          accountId: account.accountId,
          magpieBaseAlias: '',
          magpieSyncedAlias: '',
          magpieSyncedAt: null,
          nowMs: ts,
        });
        displayLabels.set(account.accountId, {
          provider: account.provider,
          label: res.restoredLabel || account.user || account.displayLabel,
        });
      } catch {
        // Ignore late writes if SQLite store closed during shutdown.
      }
    }
    return res;
  }

  function getSettings() {
    const saved = store.get(SETTINGS_KEY);
    const merged = {
      ...DEFAULT_SETTINGS,
      ...(saved && typeof saved === 'object' ? saved : {}),
    };
    merged.engineMode = 'dubias';
    merged.protocol = 'multilingual3';
    return merged;
  }

  function saveSettings(patch) {
    const current = getSettings();
    const next = { ...current };
    if (patch.concurrency !== undefined) {
      if (!Number.isSafeInteger(patch.concurrency) || patch.concurrency < 1 || patch.concurrency > 6) {
        throw new ProbeError('invalid_concurrency');
      }
      next.concurrency = patch.concurrency;
    }
    if (patch.staggerMs !== undefined) {
      if (!Number.isSafeInteger(patch.staggerMs) || patch.staggerMs < 0 || patch.staggerMs > 60_000) {
        throw new ProbeError('invalid_request');
      }
      next.staggerMs = patch.staggerMs;
    }
    if (patch.engineMode !== undefined) {
      if (!ENGINE_MODES.includes(patch.engineMode)) throw new ProbeError('invalid_selection');
      next.engineMode = patch.engineMode;
    }
    if (patch.protocol !== undefined) {
      if (!PROTOCOLS.includes(patch.protocol)) throw new ProbeError('invalid_selection');
      next.protocol = patch.protocol;
    }
    if (patch.tokenizerProbe !== undefined) {
      if (typeof patch.tokenizerProbe !== 'boolean') throw new ProbeError('invalid_request');
      next.tokenizerProbe = patch.tokenizerProbe;
    }
    if (patch.includeExhausted !== undefined) {
      if (typeof patch.includeExhausted !== 'boolean') throw new ProbeError('invalid_request');
      next.includeExhausted = patch.includeExhausted;
    }
    if (patch.skipExhausted !== undefined) {
      if (typeof patch.skipExhausted !== 'boolean') throw new ProbeError('invalid_request');
      next.skipExhausted = patch.skipExhausted;
      if (patch.includeExhausted === undefined) next.includeExhausted = !patch.skipExhausted;
    }
    if (patch.skipRateLimited !== undefined) {
      if (typeof patch.skipRateLimited !== 'boolean') throw new ProbeError('invalid_request');
      next.skipRateLimited = patch.skipRateLimited;
    }
    if (patch.autoNote !== undefined) {
      if (typeof patch.autoNote !== 'boolean') throw new ProbeError('invalid_request');
      next.autoNote = patch.autoNote;
    }
    if (patch.syncMagpieAlias !== undefined) {
      if (typeof patch.syncMagpieAlias !== 'boolean') throw new ProbeError('invalid_request');
      next.syncMagpieAlias = patch.syncMagpieAlias;
    }
    store.set(SETTINGS_KEY, next);
    return next;
  }

  function getInspection() {
    const saved = store.get(INSPECTION_KEY);
    const merged = {
      ...DEFAULT_INSPECTION,
      ...(saved && typeof saved === 'object' ? saved : {}),
    };
    merged.engineMode = 'dubias';
    merged.protocol = 'multilingual3';
    return {
      ...merged,
      nextSlots: merged.cron ? nextSlots(now(), merged.cron, 3) : [],
    };
  }

  function saveInspection(input) {
    const prev = getInspection();
    const cron = typeof input.cron === 'string' ? input.cron.trim().replace(/\s+/g, ' ') : prev.cron;
    if (cron.length > 128 || (cron && !parseCron(cron))) {
      throw new ProbeError('invalid_cron');
    }
    const provider = input.provider !== undefined ? input.provider : prev.provider;
    if (typeof provider !== 'string' || (provider !== 'all' && !providerIdRe.test(provider))) {
      throw new ProbeError('invalid_selection');
    }
    const models = input.models !== undefined ? normalizeModelList(input.models) : prev.models;
    if (models === null) throw new ProbeError('invalid_selection');
    const accountIds = input.accountIds !== undefined ? input.accountIds : prev.accountIds;
    if (!isAccountIdList(accountIds)) throw new ProbeError('invalid_selection');
    const engineMode = input.engineMode !== undefined ? input.engineMode : prev.engineMode;
    if (!ENGINE_MODES.includes(engineMode)) throw new ProbeError('invalid_selection');
    const protocol = resolveEffectiveProtocol(engineMode, input.protocol !== undefined ? input.protocol : prev.protocol);
    const tokenizerProbe = input.tokenizerProbe !== undefined ? Boolean(input.tokenizerProbe) : prev.tokenizerProbe;
    const includeExhausted = input.includeExhausted !== undefined ? Boolean(input.includeExhausted) : prev.includeExhausted;

    const changedCron = prev.cron !== cron || JSON.stringify(prev.accountIds) !== JSON.stringify(accountIds);
    const next = {
      cron,
      enabledAt: cron ? (changedCron || !prev.enabledAt ? now() : prev.enabledAt) : null,
      provider,
      models,
      accountIds: accountIds === null ? null : [...new Set(accountIds)],
      engineMode,
      protocol,
      tokenizerProbe,
      includeExhausted,
    };
    store.set(INSPECTION_KEY, next);
    return { ...next, nextSlots: cron ? nextSlots(now(), cron, 3) : [] };
  }

  function getBankSyncConfig() {
    const saved = store.get(BANK_SYNC_CONFIG_KEY);
    const merged = {
      ...DEFAULT_BANK_SYNC_CONFIG,
      ...(saved && typeof saved === 'object' ? saved : {}),
    };
    const filtered = Array.isArray(merged.sources) ? merged.sources.filter(s => VALID_SYNC_SOURCES.includes(s)) : [];
    merged.sources = filtered.length ? [...new Set(filtered)] : [...VALID_SYNC_SOURCES];
    return merged;
  }

  function saveBankSyncConfig(patch) {
    const prev = getBankSyncConfig();
    const next = { ...prev };
    if (patch.intervalHours !== undefined) {
      const hours = Number(patch.intervalHours);
      if (!VALID_SYNC_INTERVALS.includes(hours)) throw new ProbeError('invalid_request');
      next.intervalHours = hours;
      if (hours === 0) next.enabled = false;
      else if (patch.enabled === undefined) next.enabled = true;
    }
    if (patch.enabled !== undefined) {
      if (typeof patch.enabled !== 'boolean') throw new ProbeError('invalid_request');
      next.enabled = patch.enabled;
      if (next.enabled && next.intervalHours === 0) next.intervalHours = 12;
    }
    if (patch.sources !== undefined) {
      if (!Array.isArray(patch.sources) || !patch.sources.length || !patch.sources.every(s => VALID_SYNC_SOURCES.includes(s))) {
        throw new ProbeError('invalid_selection');
      }
      next.sources = [...new Set(patch.sources)];
    }
    store.set(BANK_SYNC_CONFIG_KEY, next);
    return next;
  }

  function getBankSyncMeta() {
    const saved = store.get(BANK_SYNC_META_KEY);
    return {
      lastCheckedAt: null,
      lastSyncAt: null,
      lastSyncStatus: 'idle',
      lastSyncError: null,
      ...(saved && typeof saved === 'object' ? saved : {}),
    };
  }

  function updateBankSyncMeta(patch) {
    const next = { ...getBankSyncMeta(), ...patch };
    store.set(BANK_SYNC_META_KEY, next);
    return next;
  }

  function getBankStatus() {
    const engineStatus = typeof engines?.getEngineStatus === 'function'
      ? engines.getEngineStatus()
      : {
          ready: false,
          rerankReady: false,
          combinedVersion: 'unavailable',
          engines: { dubias: null },
          catalogSummary: { totalUniqueModels: 0, families: [] },
        };
    const meta = getBankSyncMeta();
    return {
      ...engineStatus,
      updating: bankUpdating,
      pendingReload,
      lastCheckedAt: meta.lastCheckedAt,
      lastSyncAt: meta.lastSyncAt,
      lastSyncStatus: meta.lastSyncStatus,
      lastSyncError: meta.lastSyncError,
      syncConfig: getBankSyncConfig(),
    };
  }

  async function flushPendingReload() {
    if (!pendingReload || active) return false;
    if (typeof engines?.reloadEngines !== 'function') {
      pendingReload = false;
      return false;
    }
    try {
      await engines.reloadEngines({ dataDir });
      pendingReload = false;
      return true;
    } catch {
      return false;
    }
  }

  async function syncBanks({ sources, force = false, background = false } = {}) {
    if (typeof engines?.syncBanks !== 'function') {
      throw new ProbeError('gateway_unavailable', 503, undefined, 'Engine updater not available');
    }
    if (bankUpdating) {
      if (background) return { updated: false, skipped: true, banks: getBankStatus() };
      throw new ProbeError('write_busy');
    }
    const cfg = getBankSyncConfig();
    const targetSources = Array.isArray(sources) && sources.length
      ? sources.filter(s => VALID_SYNC_SOURCES.includes(s))
      : cfg.sources;
    if (!targetSources.length) throw new ProbeError('invalid_selection');

    bankUpdating = true;
    const checkedAt = now();
    try {
      const canReloadNow = !active;
      const result = await engines.syncBanks({
        dataDir,
        sources: targetSources,
        force: Boolean(force),
        autoReload: canReloadNow,
      });
      const deferredReload = Boolean(result?.updated && !result?.reloaded);
      if (deferredReload) pendingReload = true;
      updateBankSyncMeta({
        lastCheckedAt: checkedAt,
        ...(result?.updated ? { lastSyncAt: checkedAt } : {}),
        lastSyncStatus: result?.updated ? (deferredReload ? 'updated_pending_reload' : 'updated') : 'up_to_date',
        lastSyncError: null,
      });
      return {
        updated: Boolean(result?.updated),
        deferredReload,
        results: result?.results ?? {},
        banks: getBankStatus(),
      };
    } catch (error) {
      const msg = redactSecrets(error?.message || errorCode(error));
      updateBankSyncMeta({
        lastCheckedAt: checkedAt,
        lastSyncStatus: 'error',
        lastSyncError: msg,
      });
      if (background) {
        return { updated: false, deferredReload: false, error: msg, banks: getBankStatus() };
      }
      throw error instanceof ProbeError ? error : new ProbeError('upstream_error', 503, undefined, msg);
    } finally {
      bankUpdating = false;
    }
  }

  async function resetBanks() {
    if (active || bankUpdating) throw new ProbeError('write_busy');
    if (typeof engines?.resetBanks !== 'function') {
      throw new ProbeError('gateway_unavailable');
    }
    bankUpdating = true;
    try {
      await engines.resetBanks({ dataDir, autoReload: true });
      pendingReload = false;
      updateBankSyncMeta({
        lastSyncAt: now(),
        lastSyncStatus: 'reset_to_bundled',
        lastSyncError: null,
      });
      return { reset: true, banks: getBankStatus() };
    } finally {
      bankUpdating = false;
    }
  }

  function tickBankSync({ forceStartup = false } = {}) {
    if (bankUpdating) return;
    const cfg = getBankSyncConfig();
    if (!cfg.enabled || !cfg.intervalHours) return;
    const meta = getBankSyncMeta();
    const intervalMs = cfg.intervalHours * 3_600_000;
    const due = forceStartup || !meta.lastCheckedAt || now() - meta.lastCheckedAt >= intervalMs;
    if (!due) return;
    void syncBanks({ sources: cfg.sources, force: false, background: true });
  }

  function attachQuotas(accounts, quotaEntries, nowMs) {
    const byPin = new Map();
    const byProviderUserCount = new Map();
    const byProviderUser = new Map();
    const byProviderOnly = new Map();

    for (const entry of quotaEntries) {
      if (entry.pin) byPin.set(entry.pin, entry);
      if (entry.user) {
        const key = `${entry.provider}\0${entry.user.trim().toLowerCase()}`;
        byProviderUserCount.set(key, (byProviderUserCount.get(key) ?? 0) + 1);
      }
      const list = byProviderOnly.get(entry.provider) ?? [];
      list.push(entry);
      byProviderOnly.set(entry.provider, list);
    }

    for (const entry of quotaEntries) {
      if (entry.user) {
        const key = `${entry.provider}\0${entry.user.trim().toLowerCase()}`;
        if (byProviderUserCount.get(key) === 1) byProviderUser.set(key, entry);
      }
    }

    const accountsPerProvider = new Map();
    for (const acc of accounts) {
      accountsPerProvider.set(acc.provider, (accountsPerProvider.get(acc.provider) ?? 0) + 1);
    }

    return accounts.map(account => {
      let entry = byPin.get(account.pin) ?? null;
      if (!entry && account.user) {
        entry = byProviderUser.get(`${account.provider}\0${account.user.trim().toLowerCase()}`) ?? null;
      }
      if (!entry && accountsPerProvider.get(account.provider) === 1) {
        const list = byProviderOnly.get(account.provider) ?? [];
        if (list.length === 1 && !list[0].user && !list[0].pin) entry = list[0];
      }
      const windows = entry ? exhaustedWindows(entry, nowMs) : [];
      const exhaustedModels = entry ? exhaustedModelsForQuota(entry, nowMs) : [];
      const quotaExhausted = windows.length > 0;
      const quotaSummary = entry ? formatQuotaSummary(entry, nowMs) : '';
      return {
        ...account,
        plan: account.plan ?? entry?.plan ?? null,
        quotaExhausted,
        exhaustedWindows: windows,
        exhaustedModels,
        quotaSummary,
      };
    });
  }

  async function loadCatalog(signal) {
    const accounts = await gateway.accounts(undefined, true, signal);
    displayLabels.clear();
    for (const acc of accounts) {
      if (acc.displayLabel) displayLabels.set(acc.accountId, { provider: acc.provider, label: acc.displayLabel });
    }
    if (typeof gateway.quotas !== 'function' || !accounts.length) {
      return { accounts: attachQuotas(accounts, [], now()), quotaUnavailable: false };
    }
    try {
      const quotaEntries = await gateway.quotas(undefined, signal);
      return { accounts: attachQuotas(accounts, quotaEntries, now()), quotaUnavailable: false };
    } catch (error) {
      if (signal?.aborted || (error instanceof ProbeError && error.code === 'cancelled')) throw error;
      if (error instanceof ProbeError) {
        return { accounts: attachQuotas(accounts, [], now()), quotaUnavailable: error.httpStatus !== 404 };
      }
      throw error;
    }
  }

  function resolveModelInfo(ref, engineMode = 'dubias') {
    if (typeof engines?.resolveExpectedModel !== 'function') {
      const short = String(ref).split('/').at(-1)?.toLowerCase() ?? '';
      return { raw: ref, normalized: short, expected: null, supported: false, engines: [], family: null };
    }
    const info = engines.resolveExpectedModel(ref);
    const supportedForMode =
      typeof engines.isModelSupported === 'function'
        ? engines.isModelSupported(ref, engineMode)
        : Boolean(info?.supported);
    return {
      ...info,
      supportedForMode,
    };
  }

  function matchesModelFilter(ref, resolved, filterSet) {
    if (!filterSet || !filterSet.size) return true;
    const lowerRef = ref.toLowerCase();
    const short = ref.includes('/') ? ref.split('/').slice(1).join('/').toLowerCase() : lowerRef;
    return (
      filterSet.has(lowerRef) ||
      filterSet.has(short) ||
      (resolved?.normalized && filterSet.has(resolved.normalized.toLowerCase())) ||
      (resolved?.expected && filterSet.has(resolved.expected.toLowerCase()))
    );
  }

  function isModelQuotaExhausted(acc, ref, resolved) {
    if (acc.quotaExhausted) return true;
    const held = acc.exhaustedModels;
    if (!Array.isArray(held) || !held.length) return false;
    const lowerRef = ref.toLowerCase();
    const short = ref.includes('/') ? ref.split('/').slice(1).join('/').toLowerCase() : lowerRef;
    return held.some(
      h =>
        h === lowerRef ||
        h === short ||
        (resolved?.normalized && h === resolved.normalized.toLowerCase()) ||
        (resolved?.expected && h === resolved.expected.toLowerCase()),
    );
  }

  function selectMagpieTargets(accounts, scope) {
    const {
      provider = 'codex',
      accountIds = null,
      models = [],
      engineMode = 'dubias',
      includeExhausted = false,
      skipExhausted = !includeExhausted,
      includeDisabled = true,
      disabledOnly = false,
    } = scope;

    const shouldSkipExhausted = Boolean(skipExhausted && !includeExhausted);
    const filterSet = new Set((models ?? []).map(m => m.toLowerCase()));
    const selectedAccounts = accounts.filter(acc => {
      if (provider && provider !== 'all' && acc.provider !== provider) return false;
      if (disabledOnly && acc.enabled) return false;
      if (!disabledOnly && !includeDisabled && !acc.enabled) return false;
      if (accountIds !== null && !accountIds.includes(acc.accountId)) return false;
      return true;
    });

    const pairs = [];
    for (const acc of selectedAccounts) {
      const matched = [];
      for (const ref of acc.models) {
        const info = resolveModelInfo(ref, engineMode);
        if (!matchesModelFilter(ref, info, filterSet)) continue;
        if (!filterSet.size && !info.supportedForMode) continue;
        const exhausted = isModelQuotaExhausted(acc, ref, info);
        if (exhausted && shouldSkipExhausted) {
          matched.push({
            ...acc,
            source: 'magpie',
            model: ref,
            expected: info.expected ?? null,
            supported: false,
            initialStatus: 'skipped',
            initialReason: 'quota_exhausted',
            initialSummaryZh: '已跳过 · 额度已用完',
            skippedExhausted: true,
            engineBadges: info.engines ?? [],
          });
          continue;
        }
        matched.push({
          ...acc,
          source: 'magpie',
          model: ref,
          expected: info.expected ?? null,
          supported: Boolean(info.supportedForMode),
          engineBadges: info.engines ?? [],
        });
      }
      if (matched.length) {
        pairs.push(...matched);
      } else if (!filterSet.size && acc.models.length && accountIds !== null) {
        pairs.push({
          ...acc,
          source: 'magpie',
          model: acc.models[0],
          expected: null,
          supported: false,
          engineBadges: [],
        });
      }
    }
    return pairs;
  }

  async function preview(input = {}) {
    const settings = getSettings();
    const provider = input.provider ?? 'codex';
    if (typeof provider !== 'string' || (provider !== 'all' && !providerIdRe.test(provider))) {
      throw new ProbeError('invalid_selection');
    }
    const engineMode = input.engineMode ?? settings.engineMode;
    if (!ENGINE_MODES.includes(engineMode)) throw new ProbeError('invalid_selection');
    const protocol = resolveEffectiveProtocol(engineMode, input.protocol ?? settings.protocol);
    const tokenizerProbe = input.tokenizerProbe !== undefined ? Boolean(input.tokenizerProbe) : settings.tokenizerProbe;
    const includeExhausted = input.includeExhausted !== undefined ? Boolean(input.includeExhausted) : settings.includeExhausted;
    const includeDisabled = input.includeDisabled !== undefined ? Boolean(input.includeDisabled) : true;
    const accountIds = input.accountIds !== undefined ? input.accountIds : null;
    if (!isAccountIdList(accountIds)) throw new ProbeError('invalid_selection');
    const models = input.models !== undefined ? normalizeModelList(input.models) : [];
    if (models === null) throw new ProbeError('invalid_selection');

    const { accounts, quotaUnavailable } = await loadCatalog();

    // Provider summary across ALL Magpie accounts so UI tabs always populate dynamically.
    const providerMap = new Map();
    for (const acc of accounts) {
      let item = providerMap.get(acc.provider);
      if (!item) {
        item = { id: acc.provider, name: acc.providerName || acc.provider, total: 0, enabled: 0, disabled: 0, exhausted: 0 };
        providerMap.set(acc.provider, item);
      }
      item.total += 1;
      if (acc.enabled) item.enabled += 1;
      else item.disabled += 1;
      if (acc.quotaExhausted) item.exhausted += 1;
    }
    const providers = [...providerMap.values()].sort((a, b) => {
      if (a.id === 'codex') return -1;
      if (b.id === 'codex') return 1;
      return a.id.localeCompare(b.id);
    });

    const providerAccounts = accounts.filter(acc => provider === 'all' || acc.provider === provider);
    const notesMap = store.listAccountNotes();
    const modelMap = new Map();
    const accountOptions = providerAccounts.map(acc => {
      let supportedCount = 0;
      for (const ref of acc.models) {
        const info = resolveModelInfo(ref, engineMode);
        if (info.supportedForMode) supportedCount += 1;
        const shortId = info.expected || info.normalized || ref.split('/').slice(1).join('/').toLowerCase();
        let mItem = modelMap.get(shortId);
        if (!mItem) {
          mItem = {
            id: shortId,
            refs: new Set(),
            family: info.family || 'other',
            engines: info.engines ?? [],
            supported: Boolean(info.supportedForMode),
            accountIds: new Set(),
          };
          modelMap.set(shortId, mItem);
        }
        mItem.refs.add(ref);
        mItem.accountIds.add(acc.accountId);
        if (info.supportedForMode) mItem.supported = true;
        if ((info.engines?.length ?? 0) > mItem.engines.length) mItem.engines = info.engines;
      }
      const note = notesMap.get(acc.accountId) ?? null;
      const baseLabel =
        acc.kind === 'account'
          ? (stripPluginAliasTag(acc.displayLabel) || acc.user || acc.displayLabel)
          : acc.displayLabel;
      const magpieSyncedAlias =
        acc.kind === 'account'
          ? (note?.magpieSyncedAlias || (hasPluginAliasTag(acc.rawLabel) ? acc.rawLabel : ''))
          : '';
      return {
        id: acc.accountId,
        provider: acc.provider,
        providerName: acc.providerName,
        kind: acc.kind,
        label: acc.displayLabel,
        baseLabel,
        safeLabel: acc.safeLabel,
        plan: acc.plan,
        enabled: acc.enabled,
        quotaExhausted: acc.quotaExhausted,
        exhaustedWindows: acc.exhaustedWindows,
        exhaustedModels: acc.exhaustedModels ?? [],
        quotaSummary: acc.quotaSummary,
        manualNote: note?.manualNote ?? '',
        autoNote: note?.autoNote ?? '',
        autoTag: note?.autoTag ?? '',
        lastVerdict: note?.lastVerdict ?? null,
        lastModel: note?.lastModel ?? null,
        magpieBaseAlias: acc.kind === 'account' ? (note?.magpieBaseAlias ?? '') : '',
        magpieSyncedAlias,
        magpieSyncedAt: acc.kind === 'account' ? (note?.magpieSyncedAt ?? null) : null,
        note: note
          ? {
              manualNote: note.manualNote,
              autoNote: note.autoNote,
              autoTag: note.autoTag,
              lastVerdict: note.lastVerdict,
              lastModel: note.lastModel,
              magpieBaseAlias: note.magpieBaseAlias ?? '',
              magpieSyncedAlias: note.magpieSyncedAlias ?? '',
              magpieSyncedAt: note.magpieSyncedAt ?? null,
              updatedAt: note.updatedAt,
            }
          : null,
        modelCount: acc.models.length,
        supportedModelCount: supportedCount,
        models: acc.models,
      };
    });

    const modelOptions = [...modelMap.values()]
      .map(m => ({
        id: m.id,
        refs: [...m.refs].sort(),
        family: m.family,
        engines: m.engines,
        supported: m.supported,
        accountCount: m.accountIds.size,
      }))
      .sort((a, b) => Number(b.supported) - Number(a.supported) || a.id.localeCompare(b.id));

    const skipExhausted = input.skipExhausted !== undefined ? Boolean(input.skipExhausted) : (settings.skipExhausted !== false && !includeExhausted);
    const selectedPairs = selectMagpieTargets(accounts, {
      provider,
      accountIds,
      models,
      engineMode,
      includeExhausted,
      skipExhausted,
      includeDisabled,
    });
    const skippedExhausted = selectedPairs.filter(p => p.skippedExhausted).length;
    const supportedPairs = selectedPairs.filter(p => p.supported).length;
    const roundsPerPair = 3;
    const tokenizerProbesPerPair = tokenizerProbe ? 4 : 0;

    const lastRun = store.latestCompletedMagpieRun();
    const lastAnomalyAccountIds = lastRun
      ? [
          ...new Set(
            store
              .allRowsForRun(lastRun.id)
              .filter(r => r.status === 'luna' || r.status === 'mismatch')
              .map(r => r.accountId),
          ),
        ]
      : [];

    return {
      providers,
      accountOptions,
      modelOptions,
      groups: store.listQuickGroups(),
      lastAnomalyAccountIds,
      quotaUnavailable,
      estimate: {
        accounts: new Set(selectedPairs.filter(p => !p.skippedExhausted).map(p => p.accountId)).size,
        models: new Set(selectedPairs.filter(p => !p.skippedExhausted).map(p => p.model)).size,
        pairs: selectedPairs.length,
        supported: supportedPairs,
        skippedExhausted,
        unsupported: selectedPairs.length - supportedPairs - skippedExhausted,
        roundsPerPair,
        tokenizerProbesPerPair,
        estimatedRequests: supportedPairs * (roundsPerPair + tokenizerProbesPerPair),
      },
    };
  }

  function enrichRowsWithLabelsAndNotes(rows) {
    const notesMap = store.listAccountNotes();
    return rows.map(row => {
      const note = notesMap.get(row.accountId) ?? null;
      const isNonMagpie = row.source === 'external' || row.source === 'manual';
      const resolvedLabel = isNonMagpie ? row.label : (displayLabels.get(row.accountId)?.label ?? row.label);
      const isMagpieSub = !isNonMagpie && row.kind !== 'key';
      const baseLabel = isMagpieSub
        ? (stripPluginAliasTag(resolvedLabel) || resolvedLabel)
        : resolvedLabel;
      const magpieSyncedAlias = isMagpieSub
        ? (note?.magpieSyncedAlias || (hasPluginAliasTag(resolvedLabel) ? resolvedLabel : ''))
        : '';
      return {
        ...row,
        label: resolvedLabel,
        baseLabel,
        manualNote: note?.manualNote ?? '',
        autoNote: note?.autoNote ?? '',
        autoTag: note?.autoTag ?? '',
        lastVerdict: note?.lastVerdict ?? null,
        lastModel: note?.lastModel ?? null,
        magpieBaseAlias: isMagpieSub ? (note?.magpieBaseAlias ?? '') : '',
        magpieSyncedAlias,
        magpieSyncedAt: isMagpieSub ? (note?.magpieSyncedAt ?? null) : null,
        note: note
          ? {
              manualNote: note.manualNote,
              autoNote: note.autoNote,
              autoTag: note.autoTag,
              lastVerdict: note.lastVerdict,
              lastModel: note.lastModel,
              magpieBaseAlias: note.magpieBaseAlias ?? '',
              magpieSyncedAlias: note.magpieSyncedAlias ?? '',
              magpieSyncedAt: note.magpieSyncedAt ?? null,
              updatedAt: note.updatedAt,
            }
          : null,
      };
    });
  }

  function labelsForPage(rows) {
    return enrichRowsWithLabelsAndNotes(rows);
  }

  async function runMagpieChallenge(target, challengeObj, signal, { skipRateLimited = true, onDelta = null } = {}) {
    const cooldownKey = target.kind === 'account' ? `account:${target.accountId}` : `provider:${target.provider}`;
    if (signal.aborted) throw new ProbeError('cancelled');
    if (!skipRateLimited) {
      const wait = (cooldown.get(cooldownKey)?.until ?? 0) - now();
      if (wait > 60_000) throw Object.assign(new ProbeError('rate_limited', 429), { probe: true });
      if (wait > 0) await sleep(wait, signal);
    }

    try {
      return await gateway.probe(target, challengeObj, signal, onDelta ? { onDelta } : {});
    } catch (error) {
      if (error instanceof ProbeError && error.httpStatus === 429) {
        const time = now();
        const prev = cooldown.get(cooldownKey);
        cooldown.set(cooldownKey, {
          until: Math.max(prev?.until ?? 0, time + (error.retryAfter ?? 2_000)),
          strikes: prev?.until > time ? prev.strikes + 1 : 1,
        });
      }
      throw error;
    }
  }

  async function runTokenizerProbes({ sendFn, expectedModel, usageFormat, signal, onPhase }) {
    if (
      typeof engines?.getTokenizerProbePlan !== 'function' ||
      typeof engines?.analyzeTokenizerObservations !== 'function'
    ) {
      return null;
    }
    onPhase?.('tokenizer_probe');
    const observations = [];
    const asked = [];
    const maxProbes = 6;
    let totalSent = 0;
    try {
      for (let step = 0; step < 6 && totalSent < maxProbes + 2; step++) {
        if (signal?.aborted) break;
        const plan = engines.getTokenizerProbePlan({
          observations,
          asked,
          count: 4,
          maximumProbes: maxProbes,
          expectedModel: expectedModel || '',
        });
        if (!plan || plan.done || !Array.isArray(plan.nextProbes) || !plan.nextProbes.length) break;
        for (const nextProbe of plan.nextProbes) {
          if (signal?.aborted || totalSent >= maxProbes + 2) break;
          if (nextProbe.probe !== null && nextProbe.probe !== undefined) asked.push(nextProbe.probe);
          totalSent += 1;
          const res = await sendFn(nextProbe.wrappedPrompt || nextProbe.text, signal);
          const inputTokens =
            typeof engines.extractInputTokensFromUsage === 'function'
              ? engines.extractInputTokensFromUsage(res.usage, usageFormat) ?? res.promptTokens
              : res.promptTokens;
          if (typeof inputTokens === 'number' && Number.isFinite(inputTokens)) {
            observations.push({
              probe: nextProbe.probe ?? null,
              tokens: inputTokens,
            });
          }
        }
      }
      if (!observations.length) return null;
      return engines.analyzeTokenizerObservations(observations, expectedModel || '');
    } catch (error) {
      if (signal?.aborted || error?.code === 'cancelled') throw error;
      return {
        available: false,
        answered: observations.length,
        error: errorCode(error),
        summaryZh: `Tokenizer 跳过 (${errorCode(error)})`,
      };
    }
  }

  function resolveRoundConcurrency(source) {
    if (Number.isSafeInteger(roundConcurrency) && roundConcurrency >= 1) return roundConcurrency;
    if (roundConcurrency && typeof roundConcurrency === 'object') {
      const value = source === 'magpie' ? roundConcurrency.magpie : roundConcurrency.external;
      if (Number.isSafeInteger(value) && value >= 1) return value;
    }
    return source === 'magpie' ? 2 : 3;
  }

  function resolveRoundStaggerMs(source) {
    if (Number.isSafeInteger(roundStaggerMs) && roundStaggerMs >= 0) return roundStaggerMs;
    if (roundStaggerMs && typeof roundStaggerMs === 'object') {
      const value = source === 'magpie' ? roundStaggerMs.magpie : roundStaggerMs.external;
      if (Number.isSafeInteger(value) && value >= 0) return value;
    }
    return source === 'magpie' ? 300 : 200;
  }

  const clipSampleText = (text, maxLen = 16_000) => {
    if (typeof text !== 'string' || !text) return '';
    const cleaned = redactSecrets(text);
    return cleaned.length > maxLen ? cleaned.slice(0, maxLen) : cleaned;
  };

  async function inspectTarget(target, { engineMode, protocol, tokenizerProbe, skipRateLimited = true, signal, updateLane, externalKey }) {
    const plan = await engines.generateChallenges({ engineMode, protocol });
    const initialPrompts = plan.prompts ?? [];
    const effMaxRetries = Number.isSafeInteger(maxRoundRetries) && maxRoundRetries >= 0 ? maxRoundRetries : 1;
    const effRetryDelayMs = Number.isSafeInteger(retryDelayMs) && retryDelayMs >= 0 ? retryDelayMs : 600;

    const roundAbort = new AbortController();
    const onParentAbort = () => roundAbort.abort();
    if (signal?.aborted) roundAbort.abort();
    else signal?.addEventListener('abort', onParentAbort, { once: true });

    let validCount = 0;
    let completedRounds = 0;
    let limitAbortError = null;

    const liveSamples = initialPrompts.map((p, idx) => ({
      round: idx + 1,
      language: p.language || 'multi',
      expectedCount: p.expectedCount || 300,
      minimumNumbers: minimumNumbersForPrompt(p, protocol),
      prompt: clipSampleText(p.prompt || '', 4_000),
      state: 'pending',
      text: '',
      parsedCount: 0,
      elapsedMs: null,
      ttftMs: null,
      tokensPerSec: null,
      errorText: null,
    }));

    const snapshotSamples = () => liveSamples.map(s => ({ ...s }));
    const pushLane = patch => updateLane({ ...patch, samples: snapshotSamples() });
    const patchSample = (roundIndex, changes, lanePatch = null) => {
      const idx = roundIndex - 1;
      if (idx >= 0 && idx < liveSamples.length) {
        Object.assign(liveSamples[idx], changes);
      }
      if (lanePatch) pushLane(lanePatch);
      else pushLane({ round: Math.min(liveSamples.length || 1, Math.max(roundIndex, completedRounds + 1)), totalRounds: liveSamples.length || 1 });
    };

    if (liveSamples.length) {
      pushLane({ round: 1, totalRounds: liveSamples.length, phase: 'requesting' });
    }

    const executeRoundWithRetry = async (promptItem, roundIndex, totalRounds, roundSignal) => {
      const minNumbers = minimumNumbersForPrompt(promptItem, protocol);
      const maxAttempts = 1 + effMaxRetries;
      let bestLowInt = null;

      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        if (roundSignal.aborted) {
          patchSample(roundIndex, { state: 'stopped' });
          return {
            ok: false,
            valid: false,
            round: roundIndex,
            promptItem,
            abortedBySibling: !signal?.aborted && Boolean(limitAbortError),
            error: new ProbeError('cancelled'),
            code: 'cancelled',
            httpStatus: null,
            limitKind: null,
            attempts: attempt,
          };
        }

        const roundStartedAt = now();
        patchSample(
          roundIndex,
          {
            state: 'requesting',
            text: '',
            parsedCount: 0,
            elapsedMs: null,
            ttftMs: null,
            tokensPerSec: null,
            errorText: null,
          },
          {
            round: Math.min(totalRounds, Math.max(roundIndex, completedRounds + 1)),
            totalRounds,
            phase: attempt > 1 ? 'retrying' : 'requesting',
          },
        );

        const handleDelta = ({ text, parsedCount: deltaParsed, ttftMs }) => {
          if (roundSignal.aborted) return;
          patchSample(
            roundIndex,
            {
              state: 'streaming',
              text: clipSampleText(text, 16_000),
              parsedCount: Number.isFinite(deltaParsed) ? deltaParsed : countValidIntegers(text, engines),
              ttftMs: Number.isFinite(ttftMs) ? ttftMs : null,
              elapsedMs: Math.max(1, now() - roundStartedAt),
            },
            {
              round: Math.min(totalRounds, Math.max(roundIndex, completedRounds + 1)),
              totalRounds,
              phase: 'streaming',
            },
          );
        };

        try {
          let res;
          if (target.source === 'magpie') {
            res = await runMagpieChallenge(target, promptItem, roundSignal, { skipRateLimited, onDelta: handleDelta });
            pushLane({
              round: Math.min(totalRounds, Math.max(roundIndex, completedRounds + 1)),
              totalRounds,
              phase: 'verifying_route',
            });
          } else {
            res = await externalClient.probe({
              baseUrl: target.baseUrl,
              apiKey: externalKey,
              protocol: target.externalProtocol || 'auto',
              headers: target.headers,
              model: target.model,
              prompt: promptItem.prompt,
              maxTokens: 4096,
              signal: roundSignal,
              onDelta: handleDelta,
            });
          }

          const parsedCount = countValidIntegers(res.text, engines);
          const accepted = parsedCount >= minNumbers;
          const roundTps =
            Number.isFinite(res.tokensPerSec) && res.tokensPerSec > 0
              ? res.tokensPerSec
              : Number.isFinite(res.completionTokens) && res.completionTokens > 0 && Number.isFinite(res.latencyMs) && res.latencyMs > 0
                ? Math.round((res.completionTokens / (res.latencyMs / 1000)) * 10) / 10
                : null;
          const roundState = res.truncatedStream ? 'capped' : 'done';
          const safePrompt = clipSampleText(promptItem.prompt || '', 4_000);
          const safeReply = clipSampleText(res.text || '', 16_000);

          patchSample(roundIndex, {
            state: roundState,
            text: safeReply,
            parsedCount,
            elapsedMs: res.latencyMs ?? Math.max(1, now() - roundStartedAt),
            ttftMs: Number.isFinite(res.ttftMs) ? res.ttftMs : null,
            tokensPerSec: roundTps,
            errorText: null,
          });

          const outcome = {
            ok: true,
            valid: accepted,
            round: roundIndex,
            promptItem,
            reply: {
              round: roundIndex,
              language: promptItem.language,
              expectedCount: promptItem.expectedCount,
              expected_count: promptItem.expectedCount,
              text: res.text,
            },
            telemetry: {
              round: roundIndex,
              language: promptItem.language,
              expectedCount: promptItem.expectedCount,
              minimumNumbers: minNumbers,
              parsedCount,
              accepted,
              state: roundState,
              prompt: safePrompt,
              replyText: safeReply,
              latencyMs: res.latencyMs ?? null,
              ttftMs: res.ttftMs ?? null,
              tokensPerSec: roundTps,
              httpStatus: res.httpStatus ?? 200,
              responseId: res.responseId ?? null,
              responseModel: res.responseModel ?? null,
              routeVerified: target.source === 'magpie' ? Boolean(res.routeVerified) : null,
              routeDetail: res.routeDetail ?? null,
              usedLowEffort: res.usedLowEffort ?? false,
              truncatedStream: Boolean(res.truncatedStream),
              attempts: attempt,
              retried: attempt > 1,
              promptTokens: res.promptTokens ?? null,
              completionTokens: res.completionTokens ?? null,
              totalTokens: res.totalTokens ?? null,
            },
            meta: {
              httpStatus: res.httpStatus ?? 200,
              responseModel: res.responseModel ?? null,
              detectedProtocol: res.detectedProtocol ?? null,
              modelNameMismatch: Boolean(res.modelNameMismatch),
              routeChecked: target.source === 'magpie',
              routeVerified: target.source === 'magpie' ? Boolean(res.routeVerified) : null,
              latencyMs: res.latencyMs ?? 0,
              ttftMs: Number.isFinite(res.ttftMs) ? res.ttftMs : null,
              promptTokens: Number.isFinite(res.promptTokens) ? res.promptTokens : null,
              completionTokens: Number.isFinite(res.completionTokens) ? res.completionTokens : null,
              totalTokens: Number.isFinite(res.totalTokens) ? res.totalTokens : null,
            },
          };

          if (accepted) {
            validCount += 1;
            completedRounds += 1;
            return outcome;
          }

          if (!bestLowInt || parsedCount > bestLowInt.telemetry.parsedCount) {
            bestLowInt = outcome;
          }

          if (attempt < maxAttempts && !roundSignal.aborted) {
            try {
              if (effRetryDelayMs > 0) await sleep(effRetryDelayMs, roundSignal);
            } catch {
              // Aborted during retry backoff; loop check handles cancellation cleanly.
            }
            if (!roundSignal.aborted) continue;
          }

          completedRounds += 1;
          bestLowInt.telemetry.attempts = attempt;
          bestLowInt.telemetry.retried = attempt > 1;
          return bestLowInt;
        } catch (error) {
          const code = errorCode(error);
          if (signal?.aborted || (code === 'cancelled' && roundSignal.aborted)) {
            patchSample(roundIndex, { state: 'stopped', elapsedMs: Math.max(1, now() - roundStartedAt) });
            return {
              ok: false,
              valid: false,
              round: roundIndex,
              promptItem,
              abortedBySibling: !signal?.aborted && Boolean(limitAbortError),
              error,
              code: 'cancelled',
              httpStatus: null,
              limitKind: null,
              attempts: attempt,
            };
          }

          const limitKind = classifyLimitError(error);
          if (limitKind) {
            if (skipRateLimited && validCount === 0) {
              limitAbortError = limitAbortError || error;
              roundAbort.abort();
            }
            patchSample(roundIndex, {
              state: 'rejected',
              elapsedMs: Math.max(1, now() - roundStartedAt),
              errorText: clipSampleText(error?.message || limitKind, 400),
            });
            completedRounds += 1;
            return {
              ok: false,
              valid: false,
              round: roundIndex,
              promptItem,
              abortedBySibling: false,
              error,
              code: limitKind,
              httpStatus: error instanceof ProbeError ? error.httpStatus ?? null : null,
              limitKind,
              attempts: attempt,
            };
          }

          if (attempt < maxAttempts && isRetryableRoundError(error) && !roundSignal.aborted) {
            try {
              if (effRetryDelayMs > 0) await sleep(effRetryDelayMs, roundSignal);
            } catch {
              // Aborted during retry backoff.
            }
            if (!roundSignal.aborted) continue;
          }

          patchSample(roundIndex, {
            state: 'rejected',
            elapsedMs: Math.max(1, now() - roundStartedAt),
            errorText: clipSampleText(error?.message || code, 400),
          });
          completedRounds += 1;
          return {
            ok: false,
            valid: false,
            round: roundIndex,
            promptItem,
            abortedBySibling: false,
            error,
            code,
            httpStatus: error instanceof ProbeError ? error.httpStatus ?? null : null,
            limitKind: null,
            attempts: attempt,
          };
        }
      }

      completedRounds += 1;
      return bestLowInt ?? {
        ok: false,
        valid: false,
        round: roundIndex,
        promptItem,
        abortedBySibling: false,
        error: new ProbeError('internal_error'),
        code: 'internal_error',
        httpStatus: null,
        limitKind: null,
        attempts: maxAttempts,
      };
    };

    const aggregateMetrics = resultsList => {
      let totalLatencyMs = 0;
      let totalTtftMs = 0;
      let ttftCount = 0;
      let promptTokens = 0;
      let completionTokens = 0;
      let totalTokens = 0;
      let hasTokens = false;
      let routeChecked = false;
      let allRoutesVerified = true;
      let lastHttpStatus = null;
      let lastResponseModel = null;
      let detectedProtocol = target.source === 'magpie' ? 'magpie_chat' : null;
      let modelNameMismatch = false;

      for (const item of resultsList) {
        const m = item?.meta;
        if (!m) continue;
        if (m.routeChecked) {
          routeChecked = true;
          if (!m.routeVerified) allRoutesVerified = false;
        }
        if (m.detectedProtocol) detectedProtocol = m.detectedProtocol;
        if (m.modelNameMismatch) modelNameMismatch = true;
        if (m.httpStatus !== null && m.httpStatus !== undefined) lastHttpStatus = m.httpStatus;
        if (m.responseModel) lastResponseModel = m.responseModel;
        totalLatencyMs += m.latencyMs ?? 0;
        if (Number.isFinite(m.ttftMs)) {
          totalTtftMs += m.ttftMs;
          ttftCount += 1;
        }
        if (Number.isFinite(m.promptTokens)) {
          promptTokens += m.promptTokens;
          hasTokens = true;
        }
        if (Number.isFinite(m.completionTokens)) {
          completionTokens += m.completionTokens;
          hasTokens = true;
        }
        if (Number.isFinite(m.totalTokens)) {
          totalTokens += m.totalTokens;
          hasTokens = true;
        }
      }

      return {
        totalLatencyMs,
        totalTtftMs,
        ttftCount,
        promptTokens,
        completionTokens,
        totalTokens,
        hasTokens,
        routeChecked,
        allRoutesVerified,
        lastHttpStatus,
        lastResponseModel,
        detectedProtocol,
        modelNameMismatch,
      };
    };

    try {
      const totalInitial = initialPrompts.length;
      const roundResults = new Array(totalInitial);

      if (totalInitial <= 1) {
        if (totalInitial === 1) {
          roundResults[0] = await executeRoundWithRetry(initialPrompts[0], 1, 1, roundAbort.signal);
        }
      } else {
        const effConc = Math.min(totalInitial, resolveRoundConcurrency(target.source));
        const effStagger = resolveRoundStaggerMs(target.source);
        if (effConc <= 1) {
          for (let i = 0; i < totalInitial; i++) {
            if (roundAbort.signal.aborted) break;
            roundResults[i] = await executeRoundWithRetry(initialPrompts[i], i + 1, totalInitial, roundAbort.signal);
          }
        } else {
          let nextIdx = 0;
          await Promise.all(
            Array.from({ length: effConc }, async (_, workerIdx) => {
              if (workerIdx > 0 && effStagger > 0) {
                try {
                  await sleep(workerIdx * effStagger, roundAbort.signal);
                } catch {
                  return;
                }
              }
              while (!roundAbort.signal.aborted) {
                const idx = nextIdx++;
                if (idx >= totalInitial) break;
                roundResults[idx] = await executeRoundWithRetry(
                  initialPrompts[idx],
                  idx + 1,
                  totalInitial,
                  roundAbort.signal,
                );
              }
            }),
          );
        }
      }

      if (signal?.aborted) {
        return { status: 'cancelled', reason: 'cancelled', summaryZh: '已停止' };
      }

      const settled = roundResults.filter(Boolean).sort((a, b) => a.round - b.round);
      const validResults = settled.filter(r => r.ok && r.valid);
      const lowIntResults = settled.filter(r => r.ok && !r.valid);
      const errorResults = settled.filter(r => !r.ok);

      // If zero valid rounds exist and either 429/quota aborted or all rounds failed with errors -> return skipped/failed.
      if (validResults.length === 0) {
        if (limitAbortError && skipRateLimited) {
          throw limitAbortError;
        }
        const limitErrResult = skipRateLimited ? errorResults.find(r => r.limitKind) : null;
        if (limitErrResult) {
          throw limitErrResult.error;
        }
        if (lowIntResults.length === 0) {
          const primaryErr =
            errorResults.find(r => !r.abortedBySibling)?.error ??
            errorResults[0]?.error ??
            new ProbeError('internal_error');
          throw primaryErr;
        }
      }

      const activeResults = validResults.length > 0 ? [...validResults] : [...lowIntResults];
      const failedRounds = [];
      for (const r of errorResults) {
        if (!r.abortedBySibling) {
          failedRounds.push({ round: r.round, code: r.code, httpStatus: r.httpStatus });
        }
      }
      if (validResults.length > 0) {
        for (const r of lowIntResults) {
          failedRounds.push({ round: r.round, code: 'invalid_sample', httpStatus: r.meta.httpStatus });
        }
      }
      failedRounds.sort((a, b) => a.round - b.round);

      let plannedRounds = totalInitial;
      const telemetryByRound = new Map();
      for (const item of validResults.length > 0 ? [...validResults, ...lowIntResults] : [...lowIntResults]) {
        telemetryByRound.set(item.round, item.telemetry);
      }
      for (const item of errorResults) {
        if (!telemetryByRound.has(item.round)) {
          const live = liveSamples[item.round - 1];
          telemetryByRound.set(item.round, {
            round: item.round,
            language: item.promptItem?.language || live?.language || 'multi',
            expectedCount: item.promptItem?.expectedCount || live?.expectedCount || 300,
            minimumNumbers: live?.minimumNumbers ?? minimumNumbersForPrompt(item.promptItem, protocol),
            parsedCount: 0,
            accepted: false,
            state: item.code === 'cancelled' ? 'stopped' : 'rejected',
            prompt: live?.prompt || clipSampleText(item.promptItem?.prompt || '', 4_000),
            replyText: '',
            latencyMs: live?.elapsedMs ?? null,
            ttftMs: null,
            tokensPerSec: null,
            httpStatus: item.httpStatus ?? null,
            errorText: live?.errorText || clipSampleText(item.error?.message || item.code, 400),
          });
        }
      }
      const replies = activeResults.map(r => r.reply);
      const roundTelemetry = [...telemetryByRound.values()].sort((a, b) => a.round - b.round);

      pushLane({ round: replies.length, totalRounds: Math.max(plannedRounds, replies.length), phase: 'scoring' });
      let scored = engines.scoreReplies({
        replies,
        expectedModel: target.expected,
        engineMode,
        protocol,
        endpoint: target.source === 'external' ? target.baseUrl : undefined,
      });

      const metrics = aggregateMetrics(activeResults);

      let tokenizerResult = null;
      if (tokenizerProbe && !signal?.aborted) {
        const usageFormat = usageFormatForProtocol(metrics.detectedProtocol);
        tokenizerResult = await runTokenizerProbes({
          expectedModel: target.expected,
          usageFormat,
          signal,
          onPhase: phase => pushLane({ round: replies.length, totalRounds: replies.length, phase }),
          sendFn: (prompt, sig) =>
            target.source === 'magpie'
              ? gateway.probeTokenizer(target, { prompt, maxTokens: 4 }, sig)
              : externalClient.probeTokenizer({
                  baseUrl: target.baseUrl,
                  apiKey: externalKey,
                  protocol: metrics.detectedProtocol || target.externalProtocol || 'auto',
                  headers: target.headers,
                  model: target.model,
                  prompt,
                  maxTokens: 4,
                  signal: sig,
                }),
        });
        if (tokenizerResult && tokenizerResult.available !== false) {
          scored = engines.scoreReplies({
            replies,
            expectedModel: target.expected,
            engineMode,
            protocol,
            endpoint: target.source === 'external' ? target.baseUrl : undefined,
            tokenizerResult,
          });
        }
      }

      const avgLatencyMs = activeResults.length ? Math.round(metrics.totalLatencyMs / activeResults.length) : 0;
      const avgTtftMs = metrics.ttftCount ? Math.round(metrics.totalTtftMs / metrics.ttftCount) : null;
      const tokensPerSec =
        metrics.hasTokens && metrics.completionTokens > 0 && metrics.totalLatencyMs > 0
          ? Math.round((metrics.completionTokens / (metrics.totalLatencyMs / 1000)) * 10) / 10
          : null;

      let status = normalizeStatus(scored?.status ?? scored?.ensemble?.verdict ?? 'review');
      let reason = scored?.reason ?? null;
      let summaryZh = scored?.summaryZh ?? scored?.ensemble?.summaryZh ?? '';

      if (metrics.routeChecked && !metrics.allRoutesVerified) {
        status = 'review';
        reason = 'route_unverified';
        summaryZh = `路由未命中目标号${summaryZh ? ` · ${summaryZh}` : ''}`;
      } else if (metrics.modelNameMismatch && metrics.lastResponseModel) {
        summaryZh = `${summaryZh}${summaryZh ? ' · ' : ''}⚠ 返回模型 ${metrics.lastResponseModel}`;
      }

      const partialRounds =
        validResults.length >= 1 && failedRounds.length > 0
          ? {
              collected: validResults.length,
              planned: plannedRounds,
              failedCount: failedRounds.length,
              failedRounds,
            }
          : null;

      if (partialRounds) {
        const allTimedOut = partialRounds.failedRounds.every(f => f.code === 'timeout');
        summaryZh = `${summaryZh}（${partialRounds.collected}/${partialRounds.planned} 轮有效，${partialRounds.failedCount} 轮${allTimedOut ? '超时' : '失败'}）`;
      }

      return {
        status,
        reason,
        responseModel: metrics.lastResponseModel,
        modelNameMismatch: metrics.modelNameMismatch,
        detectedProtocol: metrics.detectedProtocol,
        httpStatus: metrics.lastHttpStatus,
        routeVerified: metrics.routeChecked ? metrics.allRoutesVerified : null,
        latencyMs: avgLatencyMs,
        ttftMs: avgTtftMs,
        promptTokens: metrics.hasTokens ? metrics.promptTokens : null,
        completionTokens: metrics.hasTokens ? metrics.completionTokens : null,
        totalTokens: metrics.hasTokens ? (metrics.totalTokens || metrics.promptTokens + metrics.completionTokens) : null,
        tokensPerSec,
        summaryZh: redactSecrets(summaryZh),
        evidence: {
          engineMode,
          protocol,
          rounds: roundTelemetry,
          ...(partialRounds ? { partialRounds } : {}),
          dubias: scored?.dubias ?? null,
          tokenizer: tokenizerResult ?? scored?.tokenizer ?? null,
          ensemble: scored?.ensemble ?? null,
        },
      };
    } catch (error) {
      const code = errorCode(error);
      if (code === 'cancelled' || signal?.aborted) {
        return { status: 'cancelled', reason: 'cancelled', summaryZh: '已停止' };
      }
      const httpStatus = error instanceof ProbeError ? error.httpStatus ?? null : null;
      const limitKind = classifyLimitError(error);
      const detectedProtocol = target.source === 'magpie' ? 'magpie_chat' : null;
      if (limitKind && skipRateLimited) {
        return {
          status: 'skipped',
          reason: limitKind,
          httpStatus,
          detectedProtocol,
          responseModel: null,
          modelNameMismatch: false,
          routeVerified: null,
          latencyMs: null,
          ttftMs: null,
          promptTokens: null,
          completionTokens: null,
          totalTokens: null,
          summaryZh: limitKind === 'quota_exhausted' ? '已跳过 · 额度已用完' : '已跳过 · 限流 (429)',
        };
      }
      const reason = httpStatus ? `http_${httpStatus}` : code;
      return {
        status: code === 'invalid_sample' || code === 'route_unverified' ? 'review' : 'failed',
        reason,
        httpStatus,
        detectedProtocol,
        responseModel: null,
        modelNameMismatch: false,
        routeVerified: null,
        latencyMs: null,
        ttftMs: null,
        promptTokens: null,
        completionTokens: null,
        totalTokens: null,
        summaryZh: summarizeProbeErrorZh(code, httpStatus),
      };
    } finally {
      signal?.removeEventListener('abort', onParentAbort);
    }
  }

  function startBatch({ source, origin = 'manual', slot = null, mode = 'normal', engineMode, protocol, tokenizerProbe, loadTargets, ephemeralKeys = null }) {
    if (active) {
      if (active.source === source && active.mode === mode && !ephemeralKeys) {
        return { runId: active.id, reused: true };
      }
      throw new ProbeError('run_busy');
    }
    if (changing) throw new ProbeError('run_busy');

    const settings = getSettings();
    const effMode = ENGINE_MODES.includes(engineMode) ? engineMode : settings.engineMode;
    const effProtocol = resolveEffectiveProtocol(effMode, protocol ?? settings.protocol);
    const effTokenizer = tokenizerProbe !== undefined ? Boolean(tokenizerProbe) : settings.tokenizerProbe;
    const bankVersion = engines?.getEngineStatus?.()?.combinedVersion ?? 'bundled';

    const id = randomUUID();
    const controller = new AbortController();
    const { signal } = controller;

    store.createRun({
      id,
      source,
      origin,
      slot,
      mode,
      engineMode: effMode,
      protocol: effProtocol,
      tokenizerProbe: effTokenizer,
      bank: bankVersion,
      startedAt: now(),
    });

    const batch = (active = {
      id,
      source,
      mode,
      engineMode: effMode,
      protocol: effProtocol,
      controller,
      running: new Map(),
      lanes: new Map(),
      recentLanes: new Map(),
    });

    async function work() {
      try {
        const selected = await loadTargets(signal);
        const rowIds = store.addRows(id, selected);
        const autoNoteEnabled = settings.autoNote !== false;
        const syncMagpieAliasEnabled =
          autoNoteEnabled && settings.syncMagpieAlias !== false && Boolean(aliasSyncer?.available);
        const skipRateLimited = settings.skipRateLimited !== false;
        const batchNotePriority = new Map();
        const pendingAliasSyncs = [];
        const maybeUpdateBatchAutoNote = (targetObj, rowLike) => {
          const accountId = targetObj?.accountId;
          if (!autoNoteEnabled || !accountId || rowLike.status === 'cancelled') return;
          const prio = VERDICT_PRIORITY[rowLike.status] ?? 0;
          if (prio < (batchNotePriority.get(accountId) ?? -1)) return;
          const formatted = formatAutoNoteText(rowLike, now());
          if (!formatted) return;
          batchNotePriority.set(accountId, prio);
          store.updateAutoNote({
            accountId,
            ...formatted,
            lastVerdict: rowLike.status,
            lastModel: rowLike.expected || rowLike.model,
            nowMs: now(),
          });
          if (
            syncMagpieAliasEnabled &&
            targetObj.source === 'magpie' &&
            targetObj.kind === 'account' &&
            targetObj.user
          ) {
            const statusTag = formatRowAliasTag(rowLike);
            if (statusTag) {
              const syncTask = syncMagpieAliasForAccount(targetObj, statusTag).catch(() => {});
              pendingAliasSyncs.push(syncTask);
            }
          }
        };
        for (const target of selected) {
          if (target.initialStatus === 'skipped' && target.accountId) {
            maybeUpdateBatchAutoNote(target, {
              status: 'skipped',
              reason: target.initialReason,
              model: target.model,
              expected: target.expected,
            });
          }
        }
        const modelPass = new Map();
        const queued = selected
          .flatMap((target, index) => {
            if (target.supported === false || target.initialStatus === 'skipped') return [];
            const pass = modelPass.get(target.accountId) ?? 0;
            modelPass.set(target.accountId, pass + 1);
            return [{ ...target, rowId: rowIds[index], pass }];
          })
          .sort((a, b) => a.pass - b.pass);

        const startedAccounts = new Set();
        let nextAccountStart = now();
        const concurrency = Math.max(1, Math.min(6, settings.concurrency ?? 4));
        const staggerMs = Math.max(0, Math.min(60_000, settings.staggerMs ?? 3_000));

        await boundedScan(
          queued,
          signal,
          concurrency,
          provider => {
            const rate = cooldown.get(`provider:${provider}`);
            return rate?.strikes >= 2 && rate.until > now() ? Math.max(1, Math.min(2, concurrency)) : concurrency;
          },
          async target => {
            batch.running.set(target.rowId, target.provider);
            const updateLane = patch => {
              const prev = batch.lanes.get(target.rowId);
              batch.lanes.set(target.rowId, {
                rowId: target.rowId,
                accountId: target.accountId,
                label: target.displayLabel ?? target.label,
                baseLabel: stripPluginAliasTag(target.displayLabel ?? target.label) || (target.displayLabel ?? target.label),
                provider: target.provider,
                model: target.model,
                round: patch.round ?? prev?.round ?? 1,
                totalRounds: patch.totalRounds ?? prev?.totalRounds ?? 3,
                phase: patch.phase ?? prev?.phase ?? 'queued',
                samples: patch.samples ?? prev?.samples ?? [],
                done: Boolean(patch.done),
              });
            };
            updateLane({ round: 1, phase: 'queued' });
            try {
              if (!startedAccounts.has(target.accountId)) {
                const time = now();
                const startAt = Math.max(time, nextAccountStart);
                nextAccountStart = startAt + staggerMs;
                startedAccounts.add(target.accountId);
                if (startAt > time) await sleep(startAt - time, signal);
              }
              const externalKey = ephemeralKeys?.get(target.keyRef) ?? target.savedKey ?? '';
              const result = await inspectTarget(target, {
                engineMode: effMode,
                protocol: effProtocol,
                tokenizerProbe: effTokenizer,
                skipRateLimited,
                signal,
                updateLane,
                externalKey,
              });
              store.recordRow(target.rowId, result);
              maybeUpdateBatchAutoNote(target, {
                ...result,
                model: target.model,
                expected: target.expected,
              });
              const finalLane = batch.lanes.get(target.rowId);
              if (finalLane) {
                batch.recentLanes.set(target.rowId, {
                  ...finalLane,
                  phase: result.status === 'cancelled' ? 'stopped' : 'done',
                  status: result.status,
                  summaryZh: result.summaryZh || '',
                  done: true,
                });
                while (batch.recentLanes.size > 12) {
                  const firstKey = batch.recentLanes.keys().next().value;
                  batch.recentLanes.delete(firstKey);
                }
              }
            } finally {
              batch.running.delete(target.rowId);
              batch.lanes.delete(target.rowId);
            }
          },
        );

        if (!signal.aborted && pendingAliasSyncs.length) {
          let settleTimer = null;
          await Promise.race([
            Promise.allSettled(pendingAliasSyncs),
            new Promise(resolveWait => {
              settleTimer = setTimeout(resolveWait, 5_000);
              settleTimer.unref?.();
            }),
          ]);
          if (settleTimer) clearTimeout(settleTimer);
        }

        store.finishRun(
          id,
          signal.aborted ? 'cancelled' : 'completed',
          signal.aborted ? 'cancelled' : selected.length ? null : 'no_targets',
          now(),
        );
      } catch (error) {
        store.finishRun(
          id,
          signal.aborted ? 'cancelled' : 'failed',
          signal.aborted ? 'cancelled' : errorCode(error),
          now(),
        );
      } finally {
        ephemeralKeys?.clear();
        active = null;
        if (pendingReload) {
          void flushPendingReload();
        }
      }
    }

    batch.done = work();
    void batch.done.catch(() => {});
    return { runId: id, reused: false };
  }

  function progress() {
    if (!active) return null;
    const runningByProvider = new Map();
    for (const prov of active.running.values()) {
      runningByProvider.set(prov, (runningByProvider.get(prov) ?? 0) + 1);
    }
    const providers = store.progress(active.id).map(lane => ({
      ...lane,
      running: runningByProvider.get(lane.provider) ?? 0,
    }));
    const total = providers.reduce((sum, lane) => sum + lane.total, 0);
    const completed = providers.reduce((sum, lane) => sum + lane.completed, 0);
    return {
      runId: active.id,
      source: active.source,
      mode: active.mode,
      engineMode: active.engineMode,
      protocol: active.protocol,
      total,
      completed,
      running: active.running.size,
      pending: Math.max(0, total - completed - active.running.size),
      providers,
      lanes: [...active.lanes.values()],
      recentLanes: [...(active.recentLanes?.values() ?? [])],
    };
  }

  function tick() {
    const insp = getInspection();
    if (active || changing || !insp.cron || typeof insp.enabledAt !== 'number') return;
    const last = store.lastSlot();
    const since = last ? Math.max(insp.enabledAt, Date.parse(last) + 60_000) : insp.enabledAt;
    const slot = currentSlot(now(), insp.cron, since);
    if (!slot) return;
    startBatch({
      source: 'magpie',
      origin: 'scheduled',
      slot,
      mode: 'normal',
      engineMode: insp.engineMode,
      protocol: insp.protocol,
      tokenizerProbe: insp.tokenizerProbe,
      loadTargets: async signal => {
        const { accounts } = await loadCatalog(signal);
        const curSettings = getSettings();
        return selectMagpieTargets(accounts, {
          provider: insp.provider,
          accountIds: insp.accountIds,
          models: insp.models,
          engineMode: insp.engineMode,
          includeExhausted: insp.includeExhausted,
          skipExhausted: curSettings.skipExhausted !== false && !insp.includeExhausted,
          includeDisabled: true,
        });
      },
    });
  }

  async function rerun(input) {
    if (active || changing) throw new ProbeError('run_busy');
    const { runId, rowIds } = input;
    if (typeof runId !== 'string' || !uuidRe.test(runId) || !isRowIdList(rowIds)) {
      throw new ProbeError('invalid_request');
    }
    const origRun = store.getRun(runId);
    if (!origRun) throw new ProbeError('invalid_selection');
    const settings = getSettings();
    const engineMode = ENGINE_MODES.includes(input.engineMode) ? input.engineMode : origRun.engineMode || settings.engineMode;
    const protocol = resolveEffectiveProtocol(engineMode, input.protocol ?? origRun.protocol);
    const tokenizerProbe = input.tokenizerProbe !== undefined ? Boolean(input.tokenizerProbe) : origRun.tokenizerProbe;

    const { accounts } = await loadCatalog();
    const byId = new Map(accounts.map(acc => [acc.accountId, acc]));
    const selected = [];
    const stale = [];

    for (const rowId of [...new Set(rowIds)]) {
      const row = store.getRow(runId, rowId);
      if (!row || row.runStatus === 'running' || row.source !== 'magpie') {
        stale.push(rowId);
        continue;
      }
      const acc = byId.get(row.accountId);
      if (!acc || !acc.models.includes(row.model)) {
        stale.push(rowId);
        continue;
      }
      const info = resolveModelInfo(row.model, engineMode);
      selected.push({
        ...acc,
        source: 'magpie',
        model: row.model,
        expected: info.expected ?? row.expected ?? null,
        supported: Boolean(info.supportedForMode),
      });
    }

    if (!selected.length) return { runId: null, stale };
    const started = startBatch({
      source: 'magpie',
      origin: 'manual',
      mode: 'rerun',
      engineMode,
      protocol,
      tokenizerProbe,
      loadTargets: () => selected,
    });
    return { ...started, stale };
  }

  async function recoverBlocks() {
    const pending = store.blockPending();
    if (changing || !pending.length) return;
    changing = true;
    try {
      const accounts = new Map((await gateway.accounts(undefined, false)).map(acc => [acc.accountId, acc.enabled]));
      for (const { accountId, at } of pending) {
        if (accounts.get(accountId) === false) store.confirmBlock(accountId);
        else if (accounts.get(accountId) === true && now() - at > 60_000) store.unblock(accountId);
      }
    } catch {
      // Non-fatal background reconciliation.
    } finally {
      changing = false;
    }
  }

  async function adminToggleBlocked({ runId, rowIds, accountIds, enabled }) {
    if (changing || active?.mode === 'disabled') throw new ProbeError('write_busy');
    if (!gateway.canManage) throw new ProbeError('admin_required');
    changing = true;
    try {
      const accounts = new Map((await gateway.accounts(undefined, false)).map(acc => [acc.accountId, acc]));
      const blockedList = store.blocks();
      const refs = enabled ? accountIds : rowIds;
      const touched = new Set();
      const results = [];

      for (const ref of refs) {
        let accountId;
        if (enabled) {
          const entry = blockedList.find(b => b.accountId === ref);
          accountId = entry?.accountId ?? ref;
        } else {
          const row = store.getRow(runId, ref);
          if (!row || row.source !== 'magpie' || row.runStatus === 'running') {
            results.push({ reference: ref, status: 'stale' });
            continue;
          }
          accountId = row.accountId;
        }

        const account = accounts.get(accountId);
        if (!account) {
          results.push({ reference: ref, accountId, status: 'stale' });
          continue;
        }
        if (touched.has(account.accountId)) {
          results.push({ reference: ref, accountId: account.accountId, status: 'duplicate' });
          continue;
        }
        touched.add(account.accountId);
        try {
          if (!enabled) store.block(account, now());
          if (account.enabled !== enabled) await gateway.update(account, enabled);
          if (!enabled) store.confirmBlock(account.accountId);
          else store.unblock(account.accountId);
          results.push({ reference: ref, accountId: account.accountId, status: enabled ? 'restored' : 'blocked' });
        } catch (error) {
          results.push({ reference: ref, accountId: account.accountId, status: 'failed', reason: errorCode(error) });
        }
      }
      return { results };
    } finally {
      changing = false;
    }
  }

  async function adminEnable({ runId, rowIds, exclusive, provider }) {
    if (changing || active?.mode === 'disabled') throw new ProbeError('write_busy');
    if (!gateway.canManage) throw new ProbeError('admin_required');
    changing = true;
    try {
      const allAccounts = await gateway.accounts(undefined, false);
      const byId = new Map(allAccounts.map(acc => [acc.accountId, acc]));
      const selectedIds = new Set();
      const targetProviders = new Set();
      const stale = [];

      for (const rowId of [...new Set(rowIds)]) {
        const row = store.getRow(runId, rowId);
        const acc = row && row.source === 'magpie' && row.runStatus !== 'running' ? byId.get(row.accountId) : null;
        if (!acc) {
          stale.push(rowId);
          continue;
        }
        selectedIds.add(acc.accountId);
        targetProviders.add(acc.provider);
      }
      if (provider && provider !== 'all') {
        targetProviders.clear();
        targetProviders.add(provider);
      }

      const enabled = [];
      const alreadyEnabled = [];
      const failed = [];
      for (const acc of allAccounts) {
        if (!selectedIds.has(acc.accountId)) continue;
        try {
          if (!acc.enabled) {
            await gateway.update(acc, true);
            enabled.push(acc.accountId);
          } else {
            alreadyEnabled.push(acc.accountId);
          }
          store.unblock(acc.accountId);
        } catch (error) {
          failed.push({ accountId: acc.accountId, action: 'enable', reason: errorCode(error) });
        }
      }

      const disabled = [];
      const alreadyDisabled = [];
      const skippedDisable = !exclusive || !selectedIds.size || stale.length > 0 || failed.length > 0;
      if (!skippedDisable) {
        for (const acc of allAccounts) {
          if (!targetProviders.has(acc.provider) || selectedIds.has(acc.accountId)) continue;
          if (!acc.enabled) {
            alreadyDisabled.push(acc.accountId);
            continue;
          }
          try {
            store.block(acc, now());
            await gateway.update(acc, false);
            store.confirmBlock(acc.accountId);
            disabled.push(acc.accountId);
          } catch (error) {
            const reason = errorCode(error);
            if (['account_unavailable', 'admin_required', 'request_rejected'].includes(reason)) {
              store.unblock(acc.accountId);
            }
            failed.push({ accountId: acc.accountId, action: 'disable', reason });
          }
        }
      }

      return { enabled, alreadyEnabled, disabled, alreadyDisabled, failed, stale, skippedDisable };
    } finally {
      changing = false;
    }
  }

  // ---- External API / Relay operations ----

  function handleSaveExternalProfile(input) {
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (!name || name.length > 100) throw new ProbeError('invalid_request', 400, undefined, 'Invalid profile name');
    const baseUrl = externalClient.normalizeBaseUrl(input.baseUrl);
    const protocol = EXTERNAL_PROTOCOLS.includes(input.protocol) ? input.protocol : 'auto';
    const headers = sanitizeHeaders(input.headers, { allowAuth: false });
    const defaultModels = input.defaultModels !== undefined ? normalizeModelList(input.defaultModels) : [];
    if (defaultModels === null) throw new ProbeError('invalid_selection');
    const id = typeof input.id === 'string' && input.id.trim() ? input.id.trim().slice(0, 64) : undefined;
    const profile = store.saveExternalProfile({
      id,
      name,
      baseUrl,
      protocol,
      headers,
      defaultModels,
      saveKey: input.saveKey === true,
      apiKey: input.saveKey === true && typeof input.apiKey === 'string' ? input.apiKey : undefined,
      clearSavedKey: input.clearSavedKey === true,
      nowMs: now(),
    });
    return { profile };
  }

  async function handleProbeExternalModels(input) {
    let baseUrl = input.baseUrl;
    let protocol = EXTERNAL_PROTOCOLS.includes(input.protocol) ? input.protocol : 'auto';
    let headers = input.headers;
    let apiKey = typeof input.apiKey === 'string' && input.apiKey.trim() ? input.apiKey.trim() : '';

    if (typeof input.profileId === 'string' && input.profileId.trim()) {
      const profile = store.getExternalProfile(input.profileId.trim());
      if (!profile) throw new ProbeError('invalid_selection');
      baseUrl = baseUrl || profile.baseUrl;
      protocol = input.protocol ? protocol : profile.protocol;
      headers = headers ?? profile.headers;
      if (!apiKey) apiKey = store.getExternalKey(profile.id) ?? '';
    }

    const result = await externalClient.probeModels({ baseUrl, apiKey, protocol, headers });
    const annotated = result.models.map(item => {
      const info = resolveModelInfo(item.id, 'dubias');
      return {
        id: item.id,
        ownedBy: item.ownedBy,
        family: info.family || 'other',
        engines: info.engines ?? [],
        supported: Boolean(info.supported),
        expectedModel: info.expected ?? null,
      };
    });
    return {
      detectedProtocol: result.detectedProtocol,
      models: annotated,
      latencyMs: result.latencyMs,
    };
  }

  function handleStartExternal(input) {
    if (!Array.isArray(input.targets) || !input.targets.length || input.targets.length > 50) {
      throw new ProbeError('invalid_selection');
    }
    const settings = getSettings();
    const engineMode = ENGINE_MODES.includes(input.engineMode) ? input.engineMode : settings.engineMode;
    const protocol = resolveEffectiveProtocol(engineMode, input.protocol ?? settings.protocol);
    const tokenizerProbe = input.tokenizerProbe !== undefined ? Boolean(input.tokenizerProbe) : false;

    const ephemeralKeys = new Map();
    const expanded = [];

    for (let idx = 0; idx < input.targets.length; idx++) {
      const item = input.targets[idx];
      if (!item || typeof item !== 'object') throw new ProbeError('invalid_selection');
      let profile = null;
      if (typeof item.profileId === 'string' && item.profileId.trim()) {
        profile = store.getExternalProfile(item.profileId.trim());
        if (!profile) throw new ProbeError('invalid_selection');
      }
      const rawUrl = item.baseUrl || profile?.baseUrl;
      const baseUrl = externalClient.normalizeBaseUrl(rawUrl);
      const externalProtocol = EXTERNAL_PROTOCOLS.includes(item.protocol)
        ? item.protocol
        : profile?.protocol || 'auto';
      const headers = sanitizeHeaders(item.headers ?? profile?.headers ?? {}, { allowAuth: false });
      const models = normalizeModelList(item.models ?? profile?.defaultModels ?? []);
      if (!models || !models.length) throw new ProbeError('invalid_selection');

      const hostName = new URL(baseUrl).host;
      const label = (typeof item.name === 'string' && item.name.trim()) || profile?.name || hostName;
      const accountId =
        'ext_' +
        createHash('sha256')
          .update(profile ? `profile:${profile.id}` : `adhoc:${label}|${baseUrl}`)
          .digest('base64url')
          .slice(0, 32);

      const keyRef = `k_${idx}_${randomUUID()}`;
      const providedKey = typeof item.apiKey === 'string' && item.apiKey.trim() ? item.apiKey.trim() : '';
      const resolvedKey = providedKey || (profile ? store.getExternalKey(profile.id) ?? '' : '');
      if (resolvedKey) ephemeralKeys.set(keyRef, resolvedKey);

      for (const model of models) {
        if (expanded.length >= 500) break;
        const info = resolveModelInfo(model, engineMode);
        expanded.push({
          source: 'external',
          accountId,
          provider: 'external',
          kind: 'external',
          label: redactSecrets(label),
          displayLabel: redactSecrets(label),
          baseUrl,
          externalProtocol,
          headers,
          keyRef,
          model,
          expected: info.expected ?? null,
          supported: Boolean(info.supportedForMode),
        });
      }
    }

    if (!expanded.length) throw new ProbeError('invalid_selection');
    return startBatch({
      source: 'external',
      origin: 'manual',
      mode: 'external',
      engineMode,
      protocol,
      tokenizerProbe,
      ephemeralKeys,
      loadTargets: () => expanded,
    });
  }

  // ---- Manual copy-paste blind test (zero key) ----

  async function handleManualChallenge(input) {
    const settings = getSettings();
    const engineMode = ENGINE_MODES.includes(input.engineMode) ? input.engineMode : settings.engineMode;
    const protocol = resolveEffectiveProtocol(engineMode, input.protocol ?? settings.protocol);
    const rounds = Number.isSafeInteger(input.rounds) && input.rounds >= 1 && input.rounds <= 3 ? input.rounds : undefined;
    const languages = Array.isArray(input.languages) ? input.languages.filter(l => typeof l === 'string').slice(0, 8) : undefined;
    const expectedRaw = typeof input.expectedModel === 'string' && input.expectedModel.trim() ? input.expectedModel.trim() : null;
    const resolved = expectedRaw ? resolveModelInfo(expectedRaw, engineMode) : null;

    const generated = await engines.generateChallenges({ engineMode, protocol, rounds, languages });
    return {
      challengeSetId: generated.challengeSetId || randomUUID(),
      engineMode,
      protocol,
      expectedModel: resolved?.expected ?? expectedRaw,
      expectedSupported: resolved ? Boolean(resolved.supportedForMode) : null,
      prompts: generated.prompts ?? [],
      followUpPrompt: generated.followUpPrompt ?? null,
      instructions:
        generated.instructions ||
        '请将下方每条提示词分别在新对话中发送给目标模型（请勿开启代码执行/搜索等工具），再将完整回复依次粘贴到下方输入框中进行 Dubias 本地评分。',
    };
  }

  function handleManualScore(input) {
    if (!Array.isArray(input.replies) || !input.replies.length || input.replies.length > 6) {
      throw new ProbeError('invalid_request', 400, undefined, 'At least 1 reply is required');
    }
    const cleanReplies = input.replies.map((r, i) => {
      const text = typeof r === 'string' ? r : typeof r?.text === 'string' ? r.text : '';
      if (!text.trim() || text.length > 64_000) throw new ProbeError('invalid_request');
      const expectedCount = Number.isSafeInteger(r?.expectedCount)
        ? r.expectedCount
        : Number.isSafeInteger(r?.expected_count)
          ? r.expected_count
          : undefined;
      return {
        round: Number.isSafeInteger(r?.round) ? r.round : i + 1,
        language: typeof r?.language === 'string' ? r.language : undefined,
        expectedCount,
        expected_count: expectedCount,
        prompt: typeof r?.prompt === 'string' ? clipSampleText(r.prompt, 4_000) : null,
        text: text.trim(),
      };
    });

    const settings = getSettings();
    const engineMode = ENGINE_MODES.includes(input.engineMode) ? input.engineMode : settings.engineMode;
    const protocol = resolveEffectiveProtocol(engineMode, input.protocol ?? settings.protocol);
    const expectedRaw = typeof input.expectedModel === 'string' && input.expectedModel.trim() ? input.expectedModel.trim() : null;
    const resolved = expectedRaw ? resolveModelInfo(expectedRaw, engineMode) : null;
    const expectedModel = resolved?.expected ?? expectedRaw;
    const label = redactSecrets(
      typeof input.label === 'string' && input.label.trim() ? input.label.trim().slice(0, 100) : '手动盲测样本',
    );

    const scored = engines.scoreReplies({
      replies: cleanReplies,
      expectedModel: expectedModel ?? undefined,
      engineMode,
      protocol,
    });

    const status = normalizeStatus(scored?.status ?? scored?.ensemble?.verdict ?? 'review');
    const isBlindIdentified = !expectedModel && (scored?.reason === 'blind_identified' || status === 'match');
    const finalReason = isBlindIdentified ? (scored?.reason || 'blind_identified') : (scored?.reason ?? null);
    const blindTop =
      scored?.ensemble?.topModel ??
      scored?.dubias?.prediction ??
      null;
    let rawSummaryZh = scored?.summaryZh ?? scored?.ensemble?.summaryZh ?? '';
    if (isBlindIdentified) {
      if (!rawSummaryZh) rawSummaryZh = blindTop ? `已识别 · ${blindTop}` : '已识别';
      else if (rawSummaryZh.startsWith('识别为 ')) rawSummaryZh = `已识别 · ${rawSummaryZh.slice(4)}`;
      else if (rawSummaryZh.startsWith('一致')) rawSummaryZh = `已识别${rawSummaryZh.slice(2)}`;
      else if (!rawSummaryZh.startsWith('已识别')) rawSummaryZh = `已识别 · ${rawSummaryZh}`;
    }
    const summaryZh = redactSecrets(rawSummaryZh);
    const roundsInfo = cleanReplies.map((r, i) => {
      const parsedCount = scored?.rounds?.[i]?.parsedCount ?? (typeof engines.parseIntegers === 'function' ? engines.parseIntegers(r.text).length : null);
      const minNumbers = minimumNumbersForPrompt(r, protocol);
      return {
        round: r.round,
        language: r.language ?? null,
        expectedCount: r.expectedCount ?? 300,
        minimumNumbers: minNumbers,
        parsedCount,
        accepted: typeof parsedCount === 'number' ? parsedCount >= minNumbers : true,
        state: 'done',
        prompt: r.prompt ?? null,
        replyText: clipSampleText(r.text, 16_000),
      };
    });

    const evidence = {
      engineMode,
      protocol,
      rounds: roundsInfo,
      dubias: scored?.dubias ?? null,
      tokenizer: scored?.tokenizer ?? null,
      ensemble: scored?.ensemble ?? null,
    };

    let runId = null;
    let rowId = null;
    let row;
    let runObj;

    if (input.saveToHistory !== false) {
      runId = randomUUID();
      const ts = now();
      const bankVersion = engines?.getEngineStatus?.()?.combinedVersion ?? 'bundled';
      store.createRun({
        id: runId,
        source: 'manual',
        origin: 'manual',
        slot: null,
        mode: 'manual',
        engineMode,
        protocol,
        tokenizerProbe: false,
        bank: bankVersion,
        startedAt: ts,
      });
      const accountId =
        'manual_' + createHash('sha256').update(`${label}|${expectedModel ?? 'blind'}`).digest('base64url').slice(0, 32);
      const [insertedId] = store.addRows(runId, [
        {
          source: 'manual',
          accountId,
          provider: 'manual',
          kind: 'manual',
          label,
          model: expectedRaw || 'blind-test',
          expected: expectedModel ?? null,
          supported: true,
        },
      ]);
      rowId = insertedId;
      store.recordRow(rowId, {
        status,
        reason: finalReason,
        summaryZh,
        evidence,
      });
      store.finishRun(runId, 'completed', null, now());
      runObj = store.getRun(runId);
      row = store.allRowsForRun(runId)[0];
    } else {
      const ts = now();
      row = {
        id: 0,
        runId: null,
        source: 'manual',
        accountId: 'manual_ephemeral',
        provider: 'manual',
        kind: 'manual',
        label,
        model: expectedRaw || 'blind-test',
        expected: expectedModel ?? null,
        responseModel: null,
        modelNameMismatch: false,
        detectedProtocol: null,
        httpStatus: null,
        status,
        displayStatus: status,
        reason: finalReason,
        blocked: false,
        routeVerified: null,
        latencyMs: null,
        ttftMs: null,
        promptTokens: null,
        completionTokens: null,
        totalTokens: null,
        tokensPerSec: null,
        summaryZh,
        evidence,
      };
      runObj = {
        id: 'ephemeral',
        source: 'manual',
        origin: 'manual',
        engineMode,
        protocol,
        bank: engines?.getEngineStatus?.()?.combinedVersion ?? 'bundled',
        status: 'completed',
        startedAt: ts,
        finishedAt: ts,
        total: 1,
        counts: { ...Object.fromEntries(outcomes.map(s => [s, 0])), [status]: 1 },
        metrics: { avgLatencyMs: 0, avgTtftMs: 0, avgTokensPerSec: 0, totalTokens: 0, promptTokens: 0, completionTokens: 0, routeVerifiedCount: 0, routeCheckedCount: 0, engineAgreementRate: scored?.agreementRate ?? null },
      };
    }

    const report = buildReport({
      run: runObj,
      rows: [row],
      format: 'all',
      nowMs: now(),
    });

    return {
      runId,
      rowId,
      row: { ...row, displayStatus: row.status },
      needsFollowUp: Boolean(scored?.needsFollowUp),
      followUpPrompt: scored?.followUpPrompt ?? null,
      report,
    };
  }

  function handleExportReport(input) {
    const { runId, format = 'markdown', compareWithRunId, maskAccounts = false } = input;
    if (typeof runId !== 'string' || !uuidRe.test(runId)) throw new ProbeError('invalid_request');
    if (!['all', 'markdown', 'text', 'json', 'csv'].includes(format)) throw new ProbeError('invalid_request');
    const run = store.getRun(runId);
    if (!run) throw new ProbeError('invalid_selection');
    const rows = labelsForPage(store.allRowsForRun(runId));

    let baselineRun = null;
    if (typeof compareWithRunId === 'string' && uuidRe.test(compareWithRunId) && compareWithRunId !== runId) {
      baselineRun = store.getRun(compareWithRunId);
    } else {
      baselineRun = store.previousCompletedRun(runId, run.source);
    }
    const baselineRows = baselineRun ? labelsForPage(store.allRowsForRun(baselineRun.id)) : [];

    return buildReport({
      run,
      rows,
      baselineRun,
      baselineRows,
      format,
      maskAccounts: Boolean(maskAccounts),
      nowMs: now(),
    });
  }

  async function dispatch(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new ProbeError('invalid_request');
    }
    const { op } = input;

    if (op === 'live') {
      return {
        active: active?.id ?? null,
        progress: progress(),
      };
    }

    if (op === 'state') {
      await recoverBlocks();
      const gwPing = await gateway.ping();
      const blocked = labelsForPage(store.blocks());
      return {
        version: 1,
        pluginVersion,
        connected: gwPing.reachable,
        gateway: {
          reachable: gwPing.reachable,
          url: gwPing.url,
          version: gatewayVersion,
          error: gwPing.error,
        },
        manage: gateway.canManage,
        adminHint: gateway.canManage
          ? '已开启管理密钥'
          : '只读模式（配置 admin-key 可启停账号）',
        adminKeyPath: resolvedAdminKeyPath,
        active: active?.id ?? null,
        progress: progress(),
        history: store.history(20),
        blocked,
        groups: store.listQuickGroups(),
        settings: getSettings(),
        magpieAlias: getMagpieAliasStatus(),
        inspection: getInspection(),
        bankSyncConfig: getBankSyncConfig(),
        banks: getBankStatus(),
      };
    }

    if (op === 'settings') {
      const hasUpdate = [
        'concurrency',
        'staggerMs',
        'engineMode',
        'protocol',
        'tokenizerProbe',
        'includeExhausted',
        'skipExhausted',
        'skipRateLimited',
        'autoNote',
        'syncMagpieAlias',
      ].some(k => input[k] !== undefined);
      return hasUpdate ? saveSettings(input) : getSettings();
    }

    if (op === 'preview') {
      return preview(input);
    }

    if (op === 'start') {
      const settings = getSettings();
      const mode = input.mode === 'disabled' ? 'disabled' : 'normal';
      const provider = input.provider ?? 'codex';
      if (typeof provider !== 'string' || (provider !== 'all' && !providerIdRe.test(provider))) {
        throw new ProbeError('invalid_selection');
      }
      const engineMode = ENGINE_MODES.includes(input.engineMode) ? input.engineMode : settings.engineMode;
      const protocol = resolveEffectiveProtocol(engineMode, input.protocol ?? settings.protocol);
      const tokenizerProbe = input.tokenizerProbe !== undefined ? Boolean(input.tokenizerProbe) : settings.tokenizerProbe;
      const includeExhausted = input.includeExhausted !== undefined ? Boolean(input.includeExhausted) : settings.includeExhausted;
      const skipExhausted = input.skipExhausted !== undefined ? Boolean(input.skipExhausted) : (settings.skipExhausted !== false && !includeExhausted);
      const includeDisabled = input.includeDisabled !== undefined ? Boolean(input.includeDisabled) : true;
      const accountIds = input.accountIds !== undefined ? input.accountIds : null;
      if (!isAccountIdList(accountIds)) throw new ProbeError('invalid_selection');
      const models = input.models !== undefined ? normalizeModelList(input.models) : [];
      if (models === null) throw new ProbeError('invalid_selection');

      return startBatch({
        source: 'magpie',
        origin: 'manual',
        mode,
        engineMode,
        protocol,
        tokenizerProbe,
        loadTargets: async signal => {
          const { accounts } = await loadCatalog(signal);
          return selectMagpieTargets(accounts, {
            provider,
            accountIds: mode === 'disabled' ? null : accountIds,
            models,
            engineMode,
            includeExhausted,
            skipExhausted,
            includeDisabled,
            disabledOnly: mode === 'disabled',
          });
        },
      });
    }

    if (op === 'cancel') {
      if (!active || (input.runId && active.id !== input.runId)) {
        return { stopped: false };
      }
      active.controller.abort();
      return { stopped: true };
    }

    if (op === 'details') {
      const { runId, after = 0, limit = 60, status = 'all', provider } = input;
      if (
        typeof runId !== 'string' ||
        !uuidRe.test(runId) ||
        !Number.isSafeInteger(after) ||
        after < 0 ||
        !Number.isSafeInteger(limit) ||
        limit < 1 ||
        limit > 200 ||
        !isValidDisplayStatus(status) ||
        (provider !== undefined && (typeof provider !== 'string' || !providerIdRe.test(provider)))
      ) {
        throw new ProbeError('invalid_request');
      }
      const runningRowIds = active?.id === runId ? [...active.running.keys()] : [];
      const data = store.details(runId, { after, limit, status, provider, runningRowIds });
      return {
        ...data,
        rows: labelsForPage(data.rows),
      };
    }

    if (op === 'rerun') {
      return rerun(input);
    }

    if (op === 'exportReport') {
      return handleExportReport(input);
    }

    if (op === 'inspection') {
      const hasUpdate = ['cron', 'provider', 'models', 'accountIds', 'engineMode', 'protocol', 'tokenizerProbe', 'includeExhausted'].some(
        k => input[k] !== undefined,
      );
      return hasUpdate ? saveInspection(input) : getInspection();
    }

    // ---- Bank status, auto-sync config, manual sync & rollback ----
    if (op === 'bankStatus') {
      return getBankStatus();
    }

    if (op === 'bankSyncConfig') {
      const hasUpdate = ['enabled', 'intervalHours', 'sources'].some(k => input[k] !== undefined);
      return hasUpdate ? saveBankSyncConfig(input) : getBankSyncConfig();
    }

    if (op === 'syncBanks' || op === 'updateBanks') {
      return syncBanks({ sources: input.sources, force: Boolean(input.force), background: false });
    }

    if (op === 'resetBanks') {
      return resetBanks();
    }

    // ---- External API / Relay endpoints ----
    if (op === 'externalProfiles') {
      return { profiles: store.listExternalProfiles() };
    }

    if (op === 'saveExternalProfile') {
      return handleSaveExternalProfile(input);
    }

    if (op === 'deleteExternalProfile') {
      if (typeof input.id !== 'string' || !input.id.trim()) throw new ProbeError('invalid_request');
      return { deleted: store.deleteExternalProfile(input.id.trim()) };
    }

    if (op === 'probeExternalModels') {
      return handleProbeExternalModels(input);
    }

    if (op === 'startExternal') {
      return handleStartExternal(input);
    }

    // ---- Manual blind test ----
    if (op === 'manualChallenge') {
      return handleManualChallenge(input);
    }

    if (op === 'manualScore') {
      return handleManualScore(input);
    }

    // ---- Quick groups (account & model presets) ----
    if (op === 'groups') {
      return store.listQuickGroups();
    }

    if (op === 'saveGroup') {
      const kind = input.kind;
      if (kind !== 'account' && kind !== 'model') throw new ProbeError('invalid_request');
      const name = typeof input.name === 'string' ? input.name.trim() : '';
      if (!name || name.length > 48) throw new ProbeError('invalid_request');
      if (!Array.isArray(input.items) || input.items.length > 500 || !input.items.every(x => typeof x === 'string' && x.trim() && x.length <= 230)) {
        throw new ProbeError('invalid_selection');
      }
      const provider = typeof input.provider === 'string' && (input.provider === 'all' || providerIdRe.test(input.provider))
        ? input.provider
        : null;
      const id = typeof input.id === 'string' && input.id.trim() ? input.id.trim().slice(0, 64) : undefined;
      const group = store.saveQuickGroup({
        id,
        kind,
        name: redactSecrets(name),
        items: input.items.map(x => x.trim()),
        provider,
        nowMs: now(),
      });
      return { group, groups: store.listQuickGroups() };
    }

    if (op === 'deleteGroup') {
      if (typeof input.id !== 'string' || !input.id.trim()) throw new ProbeError('invalid_request');
      const deleted = store.deleteQuickGroup(input.id.trim());
      return { deleted, groups: store.listQuickGroups() };
    }

    // ---- Account notes (manual + automatic without clobbering manual) ----
    if (op === 'saveAccountNote') {
      const accountId = typeof input.accountId === 'string' ? input.accountId.trim() : '';
      if (!accountId || accountId.length > 128) throw new ProbeError('invalid_request');
      const manualNote = input.manualNote !== undefined ? redactSecrets(String(input.manualNote)) : undefined;
      let note = store.saveManualNote({
        accountId,
        manualNote,
        clearAutoNote: input.clearAutoNote === true,
        nowMs: now(),
      });
      let magpieSync = null;
      if (input.clearMagpieTag === true || input.syncToMagpie === true) {
        if (!aliasSyncer?.available) {
          magpieSync = { ok: false, skipped: true, error: 'cli_unavailable' };
        } else {
          let liveAcc = null;
          try {
            const liveAccounts = await gateway.accounts(undefined, false);
            liveAcc = liveAccounts.find(a => a.accountId === accountId) ?? null;
          } catch {
            liveAcc = null;
          }
          if (!liveAcc || liveAcc.kind !== 'account' || !liveAcc.user) {
            magpieSync = { ok: false, skipped: true, error: 'not_subscription_account' };
          } else if (input.clearMagpieTag === true) {
            magpieSync = await revertMagpieAliasForAccount(liveAcc, note);
            if (magpieSync.ok) note = store.getAccountNote(accountId);
          } else {
            const inferredReason =
              note?.lastVerdict === 'skipped'
                ? (note.autoNote?.includes('额度')
                    ? 'quota_exhausted'
                    : note.autoNote?.includes('限流')
                      ? 'rate_limited'
                      : undefined)
                : undefined;
            const mismatchTopMatch =
              note?.lastVerdict === 'mismatch' && typeof note.autoNote === 'string'
                ? /^不符→([^\s]+)/.exec(note.autoNote)
                : null;
            const tag = formatAliasStatusTag({
              status: note?.lastVerdict || undefined,
              reason: inferredReason,
              expected: note?.lastModel || undefined,
              topModel: mismatchTopMatch ? mismatchTopMatch[1] : undefined,
              manualNote: note?.manualNote || undefined,
            });
            if (tag) {
              magpieSync = await syncMagpieAliasForAccount(liveAcc, tag);
              if (magpieSync.ok) note = store.getAccountNote(accountId);
            } else if (note?.magpieSyncedAlias || hasPluginAliasTag(liveAcc.rawLabel || liveAcc.displayLabel)) {
              magpieSync = await revertMagpieAliasForAccount(liveAcc, note);
              if (magpieSync.ok) note = store.getAccountNote(accountId);
            } else {
              magpieSync = { ok: false, skipped: true, error: 'empty_status_tag' };
            }
          }
        }
      }
      return { note, magpieSync, magpieAlias: getMagpieAliasStatus() };
    }

    if (op === 'applyBatchNotes') {
      if (typeof input.runId !== 'string' || !uuidRe.test(input.runId)) throw new ProbeError('invalid_request');
      const runRows = store.allRowsForRun(input.runId);
      if (!runRows.length) {
        return { updated: 0, magpieSynced: 0, magpieFailed: 0, notes: {}, magpieAlias: getMagpieAliasStatus() };
      }
      const bestByAccount = new Map();
      for (const row of runRows) {
        if (!row.accountId || ['pending', 'cancelled', 'interrupted', 'unsupported'].includes(row.status)) continue;
        const prev = bestByAccount.get(row.accountId);
        const pCur = VERDICT_PRIORITY[row.status] ?? 0;
        const pPrev = prev ? (VERDICT_PRIORITY[prev.status] ?? 0) : -1;
        if (!prev || pCur >= pPrev) bestByAccount.set(row.accountId, row);
      }
      const notes = {};
      let updated = 0;
      const ts = now();
      for (const [accountId, row] of bestByAccount.entries()) {
        const formatted = formatAutoNoteText(row, ts);
        if (!formatted) continue;
        const saved = store.updateAutoNote({
          accountId,
          ...formatted,
          lastVerdict: row.status,
          lastModel: row.expected || row.model,
          nowMs: ts,
        });
        notes[accountId] = saved;
        updated += 1;
      }

      let magpieSynced = 0;
      let magpieFailed = 0;
      const settings = getSettings();
      const wantSync =
        Boolean(aliasSyncer?.available) &&
        (input.syncMagpie === true || (input.syncMagpie !== false && settings.syncMagpieAlias !== false));

      if (wantSync) {
        let liveById = null;
        try {
          const liveAccounts = await gateway.accounts(undefined, false);
          liveById = new Map(liveAccounts.map(a => [a.accountId, a]));
        } catch {
          liveById = null;
        }
        if (liveById) {
          for (const [accountId, row] of bestByAccount.entries()) {
            if (row.source !== 'magpie') continue;
            const liveAcc = liveById.get(accountId);
            if (!liveAcc || liveAcc.kind !== 'account' || !liveAcc.user) continue;
            const statusTag = formatRowAliasTag(row);
            if (!statusTag) continue;
            const res = await syncMagpieAliasForAccount(liveAcc, statusTag);
            if (res.ok) {
              magpieSynced += 1;
              notes[accountId] = store.getAccountNote(accountId);
            } else if (!res.skipped) {
              magpieFailed += 1;
            }
          }
        }
      }

      return { updated, magpieSynced, magpieFailed, notes, magpieAlias: getMagpieAliasStatus() };
    }

    if (op === 'clearMagpieAliases') {
      let requestedIds = null;
      if (input.accountIds !== undefined && input.accountIds !== null) {
        if (
          !Array.isArray(input.accountIds) ||
          input.accountIds.length > 500 ||
          !input.accountIds.every(id => typeof id === 'string' && id.trim() && id.trim().length <= 128)
        ) {
          throw new ProbeError('invalid_request');
        }
        requestedIds = [...new Set(input.accountIds.map(id => id.trim()))];
        if (!requestedIds.length) {
          return { reverted: 0, failed: 0, skipped: 0, magpieAlias: getMagpieAliasStatus() };
        }
      }

      const liveAccounts = await gateway.accounts(undefined, false);
      const liveById = new Map(liveAccounts.map(a => [a.accountId, a]));
      const notesMap = store.listAccountNotes();

      const targetIds = requestedIds ?? [
        ...new Set([
          ...store.listSyncedMagpieNotes().map(n => n.accountId),
          ...liveAccounts
            .filter(a => a.kind === 'account' && hasPluginAliasTag(a.rawLabel))
            .map(a => a.accountId),
        ]),
      ];

      let reverted = 0;
      let failed = 0;
      let skipped = 0;

      for (const accountId of targetIds) {
        const liveAcc = liveById.get(accountId);
        const note = notesMap.get(accountId) ?? null;
        if (!liveAcc || liveAcc.kind !== 'account' || !liveAcc.user || !aliasSyncer?.available) {
          skipped += 1;
          continue;
        }
        const liveLabel = liveAcc.rawLabel || liveAcc.displayLabel || '';
        if (!note?.magpieSyncedAlias && !hasPluginAliasTag(liveLabel)) {
          skipped += 1;
          continue;
        }
        const res = await revertMagpieAliasForAccount(liveAcc, note);
        if (res.ok) reverted += 1;
        else if (res.skipped) skipped += 1;
        else failed += 1;
      }

      return { reverted, failed, skipped, magpieAlias: getMagpieAliasStatus() };
    }

    // ---- Magpie Admin account management ----
    if (op === 'block' || op === 'apply') {
      if (input.confirmed !== true) throw new ProbeError('forbidden');
      if (typeof input.runId !== 'string' || !uuidRe.test(input.runId) || !isRowIdList(input.rowIds)) {
        throw new ProbeError('invalid_request');
      }
      return adminToggleBlocked({ runId: input.runId, rowIds: input.rowIds, enabled: false });
    }

    if (op === 'enable' || op === 'enableExclusive' || op === 'enableOnly') {
      const exclusive = op === 'enableExclusive' || op === 'enableOnly';
      if (exclusive && input.confirmed !== true) throw new ProbeError('forbidden');
      if (typeof input.runId !== 'string' || !uuidRe.test(input.runId) || !isRowIdList(input.rowIds)) {
        throw new ProbeError('invalid_request');
      }
      return adminEnable({ runId: input.runId, rowIds: input.rowIds, exclusive, provider: input.provider });
    }

    if (op === 'restore') {
      if (
        !Array.isArray(input.accountIds) ||
        !input.accountIds.length ||
        input.accountIds.length > 500 ||
        !input.accountIds.every(id => typeof id === 'string' && opaqueIdRe.test(id))
      ) {
        throw new ProbeError('invalid_request');
      }
      return adminToggleBlocked({ accountIds: input.accountIds, enabled: true });
    }

    throw new ProbeError('invalid_request');
  }

  return {
    dispatch,
    tick,
    tickBankSync,
    idle: () => active?.done ?? Promise.resolve(),
    stop: () => {
      disposed = true;
      active?.controller.abort();
    },
    getBankStatus,
    syncBanks,
    resetBanks,
  };
}

export { defaultCron };
