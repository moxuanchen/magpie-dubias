import { execFile as nodeExecFile } from 'node:child_process';
import { accessSync, constants, existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';

export const DEFAULT_ALIAS_TIMEOUT_MS = 10_000;
export const MAX_MAGPIE_ALIAS_LENGTH = 80;
export const MAX_MODEL_TAG_LENGTH = 22;

const AGENT_RE = /^[a-z0-9][a-z0-9_.-]{0,127}$/i;
const CONTROL_CHARS_RE = /[\p{Cc}\p{Cf}\r\n]+/gu;
const PLUGIN_ALIAS_TAG_RE =
  /\s*\[(?:一致|相近|Luna降智|型号不符|不符→|待复核|限流跳过|额度用完|已跳过|检测失败|已识别|备注)[^\]]*\]$/;

function sanitizeSingleLine(value) {
  if (typeof value !== 'string') return '';
  return value.replace(CONTROL_CHARS_RE, ' ').replace(/\s+/g, ' ').trim();
}

function sanitizeTagContent(value) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\[\]]/g, '')
    .replace(CONTROL_CHARS_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function sliceToLength(str, maxLen) {
  if (typeof str !== 'string' || maxLen <= 0) return '';
  if (str.length <= maxLen) return str;
  let out = '';
  for (const ch of str) {
    if (out.length + ch.length > maxLen) break;
    out += ch;
  }
  return out.trimEnd();
}

function isUsableBinary(filePath, platform, { existsSyncImpl = existsSync, statSyncImpl = statSync, accessSyncImpl = accessSync } = {}) {
  if (typeof filePath !== 'string' || !filePath.trim()) return false;
  try {
    if (!existsSyncImpl(filePath)) return false;
    const st = statSyncImpl(filePath);
    if (!st.isFile()) return false;
    if (platform !== 'win32') {
      accessSyncImpl(filePath, constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function findOnPath(names, envPath, platform, fsImpl) {
  if (typeof envPath !== 'string' || !envPath.trim()) return null;
  const pathSep = platform === 'win32' ? ';' : (delimiter || ':');
  const dirs = envPath.split(pathSep).map(d => d.trim().replace(/^"|"$/g, '')).filter(Boolean);
  for (const dir of dirs) {
    for (const name of names) {
      const full = join(dir, name);
      if (isUsableBinary(full, platform, fsImpl)) return full;
    }
  }
  return null;
}

/**
 * Safely locate Magpie CLI binary without invoking any shell command.
 * Priority: MAGPIE_BIN -> platform standard install paths -> PATH lookup.
 */
export function detectMagpieCli({
  env = process.env,
  platform = process.platform,
  homeDir = homedir(),
  existsSyncImpl = existsSync,
  statSyncImpl = statSync,
  accessSyncImpl = accessSync,
} = {}) {
  const fsImpl = { existsSyncImpl, statSyncImpl, accessSyncImpl };
  const envBin = typeof env?.MAGPIE_BIN === 'string' ? env.MAGPIE_BIN.trim() : '';
  if (envBin) {
    if (isUsableBinary(envBin, platform, fsImpl)) {
      return { available: true, binPath: envBin };
    }
    if (!envBin.includes('/') && !envBin.includes('\\')) {
      const fromPath = findOnPath([envBin], env?.PATH || env?.Path || '', platform, fsImpl);
      if (fromPath) return { available: true, binPath: fromPath };
    }
  }

  const candidates = [];
  if (platform === 'win32') {
    const localAppData = (typeof env?.LOCALAPPDATA === 'string' && env.LOCALAPPDATA.trim())
      ? env.LOCALAPPDATA.trim()
      : (homeDir ? join(homeDir, 'AppData', 'Local') : '');
    if (localAppData) {
      candidates.push(join(localAppData, 'Programs', 'magpie', 'magpie.com'));
      candidates.push(join(localAppData, 'Programs', 'magpie', 'magpie.exe'));
    }
  } else if (platform === 'darwin') {
    candidates.push('/Applications/Magpie.app/Contents/MacOS/magpie');
    if (homeDir) {
      candidates.push(join(homeDir, 'Applications', 'Magpie.app', 'Contents', 'MacOS', 'magpie'));
    }
  } else {
    candidates.push('/usr/local/bin/magpie', '/usr/bin/magpie');
    if (homeDir) {
      candidates.push(join(homeDir, '.local', 'bin', 'magpie'));
    }
  }

  for (const candidate of candidates) {
    if (isUsableBinary(candidate, platform, fsImpl)) {
      return { available: true, binPath: candidate };
    }
  }

  const pathNames = platform === 'win32' ? ['magpie.com', 'magpie.exe', 'magpie'] : ['magpie'];
  const onPath = findOnPath(pathNames, env?.PATH || env?.Path || '', platform, fsImpl);
  if (onPath) {
    return { available: true, binPath: onPath };
  }

  return { available: false, binPath: null };
}

export function shortModelForAlias(model, maxLen = MAX_MODEL_TAG_LENGTH) {
  if (typeof model !== 'string' || !model.trim()) return '';
  const tail = model.includes('/') ? model.split('/').slice(1).join('/') : model;
  const compact = sanitizeTagContent(tail).replace(/^gpt-/i, '').trim();
  return sliceToLength(compact, maxLen);
}

/**
 * Format compact, bracket-free status tag for Magpie account card aliases.
 */
export function formatAliasStatusTag({ status, reason, expected, topModel, manualNote } = {}) {
  const shortExpected = shortModelForAlias(expected);
  const shortTop = shortModelForAlias(topModel);
  const cleanManual = sanitizeTagContent(manualNote);

  let tag = '';
  const isBlind =
    status === 'blind_identified' ||
    (status === 'match' && (reason === 'blind_identified' || (!expected && Boolean(shortTop))));

  if (isBlind) {
    tag = shortTop ? `已识别 ${shortTop}` : '已识别';
  } else {
    switch (status) {
      case 'match':
        tag = shortExpected ? `一致 ${shortExpected}` : (shortTop ? `一致 ${shortTop}` : '一致');
        break;
      case 'close':
        tag = shortExpected ? `相近 ${shortExpected}` : (shortTop ? `相近 ${shortTop}` : '相近');
        break;
      case 'luna':
        tag = 'Luna降智';
        break;
      case 'mismatch':
        tag = shortTop ? `不符→${shortTop}` : '型号不符';
        break;
      case 'review':
        tag = '待复核';
        break;
      case 'skipped':
        if (reason === 'rate_limited') tag = '限流跳过';
        else if (reason === 'quota_exhausted') tag = '额度用完';
        else tag = '已跳过';
        break;
      case 'failed':
        tag = '检测失败';
        break;
      default:
        tag = '';
        break;
    }
  }

  if (cleanManual) {
    if (tag) {
      const combined = `${tag}·${cleanManual}`;
      tag = sliceToLength(combined, 42);
    } else {
      tag = `备注 ${sliceToLength(cleanManual, 32)}`;
    }
  }

  return sanitizeTagContent(tag);
}

export function hasPluginAliasTag(label) {
  if (typeof label !== 'string') return false;
  return PLUGIN_ALIAS_TAG_RE.test(label.trim());
}

/**
 * Strip ONLY our plugin-managed trailing `[status]` tag (and optional preceding space),
 * preserving all user-owned brackets and text intact.
 */
export function stripPluginAliasTag(label) {
  if (typeof label !== 'string') return '';
  let out = label.trim();
  while (PLUGIN_ALIAS_TAG_RE.test(out)) {
    out = out.replace(PLUGIN_ALIAS_TAG_RE, '').trimEnd();
  }
  return out;
}

/**
 * Compose the target Magpie alias following the exact rule:
 * - Account WITH custom alias: `<alias>[<statusTag>]`
 * - Account WITHOUT custom alias: `<email>[<statusTag>]`
 * - Replaces only trailing plugin tag in-place (never stacks)
 * - Detects external user alias renames and adopts the new base cleanly
 */
export function composeMagpieAlias({ currentLabel, email, savedBaseAlias, statusTag } = {}) {
  const cleanEmail = sanitizeSingleLine(email);
  const cleanCurrent = sanitizeSingleLine(currentLabel);
  const currentHasTag = hasPluginAliasTag(cleanCurrent);
  const strippedCurrent = stripPluginAliasTag(cleanCurrent);
  const cleanSaved = typeof savedBaseAlias === 'string'
    ? stripPluginAliasTag(sanitizeSingleLine(savedBaseAlias))
    : null;

  let base = '';
  if (strippedCurrent) {
    if (
      currentHasTag &&
      cleanSaved &&
      cleanSaved.length > strippedCurrent.length &&
      cleanSaved.startsWith(strippedCurrent)
    ) {
      // Recover full original alias when previous write was truncated to 80 chars.
      base = cleanSaved;
    } else {
      base = strippedCurrent;
    }
  } else if (cleanSaved) {
    base = cleanSaved;
  }

  const isEmailBase = !base || (cleanEmail && base.toLowerCase() === cleanEmail.toLowerCase());
  const hadCustomAlias = !isEmailBase;
  const displayBase = hadCustomAlias ? base : cleanEmail;
  const cleanTag = sanitizeTagContent(statusTag);

  if (!cleanTag) {
    return {
      alias: sliceToLength(displayBase, MAX_MAGPIE_ALIAS_LENGTH),
      baseAlias: hadCustomAlias ? displayBase : '',
      hadCustomAlias,
    };
  }

  let finalTag = cleanTag;
  let composedBase = displayBase;
  if (composedBase.length + finalTag.length + 2 > MAX_MAGPIE_ALIAS_LENGTH) {
    const allowedTagLen = Math.max(8, MAX_MAGPIE_ALIAS_LENGTH - composedBase.length - 2);
    if (finalTag.length > allowedTagLen) {
      finalTag = sliceToLength(finalTag, allowedTagLen);
    }
    if (composedBase.length + finalTag.length + 2 > MAX_MAGPIE_ALIAS_LENGTH) {
      const allowedBaseLen = Math.max(1, MAX_MAGPIE_ALIAS_LENGTH - finalTag.length - 2);
      composedBase = sliceToLength(composedBase, allowedBaseLen);
    }
  }

  return {
    alias: `${composedBase}[${finalTag}]`,
    baseAlias: hadCustomAlias ? displayBase : '',
    hadCustomAlias,
  };
}

/**
 * Plan exact CLI arguments to revert an account's Magpie alias cleanly:
 * - Originally alias-free -> `--clear`
 * - Originally had custom alias -> restore exact original alias
 */
export function planAliasRevert({ agent = '', currentLabel, email, savedBaseAlias } = {}) {
  const cleanAgent = sanitizeSingleLine(agent);
  const cleanEmail = sanitizeSingleLine(email);
  const cleanCurrent = sanitizeSingleLine(currentLabel);
  const currentHasTag = hasPluginAliasTag(cleanCurrent);
  const strippedCurrent = stripPluginAliasTag(cleanCurrent);
  const cleanSaved = typeof savedBaseAlias === 'string'
    ? stripPluginAliasTag(sanitizeSingleLine(savedBaseAlias))
    : '';

  let restored = '';
  if (strippedCurrent) {
    if (
      currentHasTag &&
      cleanSaved &&
      cleanSaved.length > strippedCurrent.length &&
      cleanSaved.startsWith(strippedCurrent)
    ) {
      restored = cleanSaved;
    } else {
      restored = strippedCurrent;
    }
  } else if (cleanSaved) {
    restored = cleanSaved;
  }

  const isEmailBase = !restored || (cleanEmail && restored.toLowerCase() === cleanEmail.toLowerCase());
  if (isEmailBase) {
    return {
      mode: 'clear',
      args: ['accounts', 'alias', cleanAgent, cleanEmail, '--clear'],
      restoredLabel: '',
    };
  }
  return {
    mode: 'restore',
    args: ['accounts', 'alias', cleanAgent, cleanEmail, restored],
    restoredLabel: restored,
  };
}

function invokeExecFile(execFileImpl, file, args, options) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finishOk = (stdout = '', stderr = '') => {
      if (settled) return;
      settled = true;
      resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
    };
    const finishErr = err => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    const cb = (err, stdout, stderr) => {
      if (err) {
        finishErr(err);
        return;
      }
      if (stdout && typeof stdout === 'object' && ('stdout' in stdout || 'stderr' in stdout)) {
        finishOk(stdout.stdout, stdout.stderr);
      } else {
        finishOk(stdout, stderr);
      }
    };
    try {
      const maybePromise = execFileImpl(file, args, options, cb);
      if (maybePromise && typeof maybePromise.then === 'function') {
        maybePromise.then(
          res => {
            if (res && typeof res === 'object') finishOk(res.stdout, res.stderr);
            else finishOk(res ?? '', '');
          },
          finishErr,
        );
      }
    } catch (err) {
      finishErr(err);
    }
  });
}

function validateAgentAndEmail(agent, email) {
  const cleanAgent = sanitizeSingleLine(agent);
  const cleanEmail = sanitizeSingleLine(email);
  if (!cleanAgent || !AGENT_RE.test(cleanAgent)) {
    return { ok: false, error: 'invalid_agent' };
  }
  if (!cleanEmail || cleanEmail.length > 320 || cleanEmail.startsWith('-')) {
    return { ok: false, error: 'invalid_email' };
  }
  return { ok: true, agent: cleanAgent, email: cleanEmail };
}

/**
 * Serialized, injection-safe Magpie CLI alias syncer.
 * Uses `execFile` with argument arrays only and never throws on CLI errors.
 */
export function createMagpieAliasSyncer({
  binPath,
  execFileImpl,
  timeoutMs = DEFAULT_ALIAS_TIMEOUT_MS,
} = {}) {
  let resolvedBin = null;
  if (binPath === null || binPath === '') {
    resolvedBin = null;
  } else if (typeof binPath === 'string' && binPath.trim()) {
    resolvedBin = binPath.trim();
  } else {
    const detected = detectMagpieCli();
    resolvedBin = detected.binPath || (typeof execFileImpl === 'function' ? 'magpie' : null);
  }

  const available = Boolean(resolvedBin);
  const runner = typeof execFileImpl === 'function' ? execFileImpl : nodeExecFile;
  const effTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_ALIAS_TIMEOUT_MS;

  let queue = Promise.resolve();
  function enqueue(fn) {
    const next = queue.then(fn, fn);
    queue = next.catch(() => {});
    return next;
  }

  async function runArgs(args) {
    if (!available) {
      return { ok: false, skipped: true, error: 'cli_unavailable', args };
    }
    return enqueue(async () => {
      try {
        const { stdout, stderr } = await invokeExecFile(runner, resolvedBin, args, {
          timeout: effTimeout,
          windowsHide: true,
          maxBuffer: 256 * 1024,
        });
        return { ok: true, args, stdout: stdout.trim(), stderr: stderr.trim() };
      } catch (err) {
        const detail = sanitizeSingleLine(
          (typeof err?.stderr === 'string' && err.stderr) ||
          err?.message ||
          String(err || 'cli_failed'),
        ).slice(0, 240);
        return {
          ok: false,
          args,
          code: err?.code ?? null,
          error: detail || 'cli_failed',
        };
      }
    });
  }

  async function setAlias(agent, email, alias) {
    const check = validateAgentAndEmail(agent, email);
    if (!check.ok) return { ok: false, error: check.error };
    const cleanAlias = sliceToLength(sanitizeSingleLine(alias), MAX_MAGPIE_ALIAS_LENGTH);
    if (!cleanAlias || cleanAlias.startsWith('-')) {
      return { ok: false, error: 'invalid_alias' };
    }
    const res = await runArgs(['accounts', 'alias', check.agent, check.email, cleanAlias]);
    return { ...res, alias: cleanAlias };
  }

  async function clearAlias(agent, email) {
    const check = validateAgentAndEmail(agent, email);
    if (!check.ok) return { ok: false, error: check.error };
    return runArgs(['accounts', 'alias', check.agent, check.email, '--clear']);
  }

  async function syncAccount({ agent, email, kind = 'account', currentLabel, savedBaseAlias, statusTag } = {}) {
    if (kind !== 'account' || typeof email !== 'string' || !email.trim()) {
      return { ok: false, skipped: true, error: 'not_subscription_account' };
    }
    if (!available) {
      return { ok: false, skipped: true, error: 'cli_unavailable' };
    }
    const cleanTag = sanitizeTagContent(statusTag);
    if (!cleanTag) {
      return { ok: false, skipped: true, error: 'empty_status_tag' };
    }
    const composed = composeMagpieAlias({
      currentLabel,
      email,
      savedBaseAlias,
      statusTag: cleanTag,
    });
    if (!composed.alias || composed.alias.startsWith('-')) {
      return { ok: false, error: 'invalid_alias' };
    }
    const normalizedCurrent = sanitizeSingleLine(currentLabel);
    if (normalizedCurrent && normalizedCurrent === composed.alias) {
      return {
        ok: true,
        unchanged: true,
        alias: composed.alias,
        baseAlias: composed.baseAlias,
        hadCustomAlias: composed.hadCustomAlias,
      };
    }
    const res = await setAlias(agent, email, composed.alias);
    return {
      ...res,
      alias: composed.alias,
      baseAlias: composed.baseAlias,
      hadCustomAlias: composed.hadCustomAlias,
    };
  }

  async function revertAccount({ agent, email, kind = 'account', currentLabel, savedBaseAlias } = {}) {
    if (kind !== 'account' || typeof email !== 'string' || !email.trim()) {
      return { ok: false, skipped: true, error: 'not_subscription_account' };
    }
    if (!available) {
      return { ok: false, skipped: true, error: 'cli_unavailable' };
    }
    const plan = planAliasRevert({ agent, currentLabel, email, savedBaseAlias });
    const res =
      plan.mode === 'clear'
        ? await clearAlias(agent, email)
        : await setAlias(agent, email, plan.restoredLabel);
    return {
      ...res,
      mode: plan.mode,
      restoredLabel: plan.restoredLabel,
      args: plan.args,
    };
  }

  return {
    available,
    binPath: resolvedBin,
    setAlias,
    clearAlias,
    syncAccount,
    revertAccount,
  };
}
