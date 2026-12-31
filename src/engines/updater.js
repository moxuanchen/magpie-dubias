import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

import { decodeDetector } from '../../vendor/code/detector-codec.mjs';
import { supportsSharedDetector } from '../../vendor/code/shared-detector.mjs';

const execFileAsync = promisify(execFile);

export const VENDOR_DIR = fileURLToPath(new URL('../../vendor', import.meta.url));
export const VENDOR_DATA_DIR = path.join(VENDOR_DIR, 'data');
export const VENDOR_MANIFEST_PATH = path.join(VENDOR_DIR, 'manifest.json');

export const DEFAULT_UPSTREAM_ENDPOINTS = Object.freeze({
  dubias: Object.freeze({
    detectorUrl: 'https://raw.githubusercontent.com/Ikaleio/dubias/main/data/shared_detector.bin',
    bankUrl: 'https://raw.githubusercontent.com/Ikaleio/dubias/main/data/unified_bank.json',
    tokenizerUrl: 'https://raw.githubusercontent.com/Ikaleio/dubias/main/data/tokenizer_bank.json',
  }),
});

const USER_AGENT = 'magpie-dubias/1.0';
const FETCH_TIMEOUT_MS = 45_000;
const MAX_DOWNLOAD_BYTES = 80 * 1024 * 1024;

export function sha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

export function maybeGunzip(buffer) {
  const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
    return zlib.gunzipSync(bytes);
  }
  return bytes;
}

export function ensureGzipped(rawBuffer) {
  const bytes = Buffer.isBuffer(rawBuffer) ? rawBuffer : Buffer.from(rawBuffer);
  if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
    return bytes;
  }
  return zlib.gzipSync(bytes, { level: 6 });
}

export function readVendorManifest() {
  return JSON.parse(fs.readFileSync(VENDOR_MANIFEST_PATH, 'utf8'));
}

export function readFileMaybeGzip(filePath) {
  const bytes = fs.readFileSync(filePath);
  return maybeGunzip(bytes);
}

export function readJsonMaybeGzip(filePath) {
  const raw = readFileMaybeGzip(filePath);
  return JSON.parse(raw.toString('utf8'));
}

export function inferFamilyFromModelId(modelId) {
  const id = String(modelId || '').trim().toLowerCase();
  const base = id.slice(id.lastIndexOf('/') + 1);
  if (/^(gpt|o\d|chatgpt|codex)/.test(base)) return { family: 'gpt', family_name: 'GPT' };
  if (/^claude/.test(base)) return { family: 'claude', family_name: 'Claude' };
  if (/^gemini/.test(base)) return { family: 'gemini', family_name: 'Gemini' };
  if (/^grok/.test(base)) return { family: 'grok', family_name: 'Grok' };
  if (/^deepseek/.test(base)) return { family: 'deepseek', family_name: 'DeepSeek' };
  if (/^qwen/.test(base)) return { family: 'qwen', family_name: 'Qwen' };
  if (/^glm/.test(base)) return { family: 'glm', family_name: 'GLM' };
  if (/^(kimi|k\d)/.test(base)) return { family: 'kimi', family_name: 'Kimi' };
  if (/^minimax/.test(base)) return { family: 'minimax', family_name: 'MiniMax' };
  if (/^mistral/.test(base)) return { family: 'mistral', family_name: 'Mistral' };
  if (/^seed/.test(base)) return { family: 'seed', family_name: 'Seed' };
  if (/^mimo/.test(base)) return { family: 'mimo', family_name: 'MiMo' };
  if (/^muse/.test(base)) return { family: 'muse', family_name: 'Muse' };
  if (/^step/.test(base)) return { family: 'step', family_name: 'Step' };
  if (/^hy/.test(base)) return { family: 'hunyuan', family_name: 'Hunyuan' };
  if (/^swe/.test(base)) return { family: 'swe', family_name: 'SWE' };
  if (/^ergo/.test(base)) return { family: 'ergo', family_name: 'Amazon Ergo' };
  const prefix = base.split(/[-_.\s]/)[0] || 'other';
  return { family: prefix, family_name: prefix.charAt(0).toUpperCase() + prefix.slice(1) };
}

export function projectPrimaryBank(fullOrPrimary, artifact, fallbackPrimary = null) {
  const fallbackMap = new Map((fallbackPrimary?.models || []).map((m) => [m.id, m]));
  if (fullOrPrimary && Array.isArray(fullOrPrimary.models) && fullOrPrimary.built_at) {
    const projected = {
      built_at: fullOrPrimary.built_at,
      models: fullOrPrimary.models.map((m) => {
        const prev = fallbackMap.get(m.id);
        const inferred = inferFamilyFromModelId(m.id);
        return {
          id: String(m.id),
          display_name: String(m.display_name || prev?.display_name || m.id),
          family: String(m.family || prev?.family || inferred.family),
          family_name: String(m.family_name || prev?.family_name || inferred.family_name),
          response_count: Number(m.response_count ?? prev?.response_count ?? 0),
        };
      }),
    };
    if (!artifact || supportsSharedDetector(projected, artifact)) {
      return projected;
    }
  }
  if (!artifact || !Array.isArray(artifact.model_ids)) {
    throw new Error('Cannot build primary metadata without valid bank or detector artifact.');
  }
  return {
    built_at: artifact.bank_built_at,
    models: artifact.model_ids.map((id, idx) => {
      const prev = fallbackMap.get(id);
      const inferred = inferFamilyFromModelId(id);
      return {
        id: String(id),
        display_name: String(prev?.display_name || id),
        family: String(prev?.family || inferred.family),
        family_name: String(prev?.family_name || inferred.family_name),
        response_count: Number(artifact.response_counts?.[idx] ?? prev?.response_count ?? 0),
      };
    }),
  };
}

export function validateDetectorBuffer(rawBuffer, primaryMeta = null) {
  const raw = maybeGunzip(rawBuffer);
  if (raw.length < 16) throw new Error('Detector binary is too short.');
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const headerLength = view.getUint32(0, true);
  if (!headerLength || 4 + headerLength > raw.length) {
    throw new Error(`Invalid detector binary header length: ${headerLength}.`);
  }
  const start = Math.ceil((4 + headerLength) / 4) * 4;
  if (start > raw.length || (raw.length - start) % 4 !== 0) {
    throw new Error('Invalid detector binary float alignment.');
  }
  const artifact = decodeDetector(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength));
  if (!artifact || artifact.schema !== 'shared-detector-v2') {
    throw new Error(`Unsupported detector schema: ${artifact?.schema ?? 'missing'}.`);
  }
  if (!Array.isArray(artifact.model_ids) || artifact.model_ids.length < 2) {
    throw new Error('Detector artifact has fewer than 2 models.');
  }
  if (!artifact.ranker || !Array.isArray(artifact.ranker.references) || artifact.ranker.references.length !== artifact.model_ids.length) {
    throw new Error('Detector ranker references mismatch model_ids.');
  }
  if (primaryMeta && !supportsSharedDetector(primaryMeta, artifact)) {
    throw new Error('Primary metadata does not match detector binary (built_at / model_ids / response_counts).');
  }
  return { raw, artifact, sha256: sha256Hex(raw) };
}

export function validateTokenizerBank(bank) {
  if (!bank || bank.schema !== 'tokenizer-bank-v1') {
    throw new Error('Tokenizer bank schema must be tokenizer-bank-v1.');
  }
  if (!Array.isArray(bank.probes) || bank.probes.length === 0 || !Array.isArray(bank.classes) || bank.classes.length < 2) {
    throw new Error('Tokenizer bank must contain non-empty probes and at least 2 classes.');
  }
  if (typeof bank.wrapper?.prefix !== 'string' || typeof bank.wrapper?.suffix !== 'string') {
    throw new Error('Tokenizer bank missing wrapper.prefix/suffix.');
  }
  const ids = new Set();
  for (const item of bank.classes) {
    if (!item?.id || ids.has(item.id)) {
      throw new Error(`Invalid or duplicate tokenizer class id: ${item?.id}`);
    }
    ids.add(item.id);
    if (!Array.isArray(item.counts) || item.counts.length !== bank.probes.length || !item.counts.every(Number.isSafeInteger)) {
      throw new Error(`Tokenizer class ${item.id} has invalid counts.`);
    }
    if (!Array.isArray(item.aliases)) {
      throw new Error(`Tokenizer class ${item.id} missing aliases array.`);
    }
    for (const pattern of item.aliases) {
      new RegExp(pattern, 'i');
    }
  }
  if (!Array.isArray(bank.api_models)) {
    throw new Error('Tokenizer bank missing api_models array.');
  }
  for (const model of bank.api_models) {
    if (model.class !== null && !ids.has(model.class)) {
      throw new Error(`Tokenizer api_model ${model.pattern} points to unknown class ${model.class}.`);
    }
    new RegExp(model.pattern, 'i');
  }
  return bank;
}

function resolveProxyUrl(explicitProxy) {
  return (
    explicitProxy ||
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy ||
    process.env.ALL_PROXY ||
    process.env.all_proxy ||
    ''
  );
}

function isLocalUrl(urlString) {
  try {
    const parsed = new URL(urlString);
    return parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '::1';
  } catch {
    return false;
  }
}

async function fetchWithCurl(url, { proxyUrl, timeoutMs = FETCH_TIMEOUT_MS, headers = {} } = {}) {
  const args = ['-fsSL', '--max-time', String(Math.ceil(timeoutMs / 1000)), '-A', USER_AGENT];
  if (proxyUrl) {
    args.push('-x', proxyUrl);
  }
  for (const [k, v] of Object.entries(headers)) {
    args.push('-H', `${k}: ${v}`);
  }
  args.push(url);
  const { stdout } = await execFileAsync('curl.exe', args, {
    encoding: 'buffer',
    maxBuffer: MAX_DOWNLOAD_BYTES,
    windowsHide: true,
  });
  return Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout);
}

async function fetchWithPowerShell(url, { timeoutMs = FETCH_TIMEOUT_MS } = {}) {
  const tmpFile = path.join(
    process.env.TEMP || process.env.TMP || '.',
    `db-sync-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.bin`,
  );
  const escapedUrl = url.replace(/'/g, "''");
  const escapedTmp = tmpFile.replace(/'/g, "''");
  const timeoutSec = Math.max(5, Math.ceil(timeoutMs / 1000));
  const script = `$ProgressPreference='SilentlyContinue'; Invoke-WebRequest -Uri '${escapedUrl}' -OutFile '${escapedTmp}' -Headers @{'User-Agent'='${USER_AGENT}'} -TimeoutSec ${timeoutSec} -UseBasicParsing`;
  try {
    await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      windowsHide: true,
      timeout: timeoutMs + 5000,
    });
    return fs.readFileSync(tmpFile);
  } finally {
    try { fs.rmSync(tmpFile, { force: true }); } catch {}
  }
}

export async function fetchBuffer(url, options = {}) {
  const timeoutMs = options.timeoutMs ?? FETCH_TIMEOUT_MS;
  const headers = { 'User-Agent': USER_AGENT, ...(options.headers || {}) };

  if (typeof options.fetcher === 'function') {
    const res = await options.fetcher(url, { method: 'GET', headers, timeoutMs });
    if (Buffer.isBuffer(res)) return res;
    if (res instanceof Uint8Array) return Buffer.from(res);
    if (typeof res === 'string') return Buffer.from(res, 'utf8');
    if (res && typeof res.ok === 'boolean') {
      if (!res.ok) throw new Error(`HTTP ${res.status ?? 500} fetching ${url}`);
      if (typeof res.arrayBuffer === 'function') return Buffer.from(await res.arrayBuffer());
      if (typeof res.text === 'function') return Buffer.from(await res.text(), 'utf8');
    }
    throw new Error(`Unsupported fetcher response for ${url}`);
  }

  const local = isLocalUrl(url);
  const proxyUrl = local ? '' : resolveProxyUrl(options.proxyUrl);
  const isBun = typeof globalThis.Bun !== 'undefined';
  const isWindows = process.platform === 'win32';

  const doNativeFetch = async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const fetchOpts = { method: 'GET', headers, signal: controller.signal };
      if (isBun && local) fetchOpts.proxy = false;
      else if (isBun && proxyUrl) fetchOpts.proxy = proxyUrl;
      const response = await fetch(url, fetchOpts);
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} fetching ${url}`);
      }
      return Buffer.from(await response.arrayBuffer());
    } finally {
      clearTimeout(timer);
    }
  };

  if (local || isBun) {
    return doNativeFetch();
  }

  if (proxyUrl && isWindows) {
    try {
      return await fetchWithCurl(url, { proxyUrl, timeoutMs, headers });
    } catch {
      return await fetchWithPowerShell(url, { timeoutMs });
    }
  }

  try {
    return await doNativeFetch();
  } catch (err) {
    if (!isWindows) throw err;
    try {
      return await fetchWithPowerShell(url, { timeoutMs });
    } catch {
      throw err;
    }
  }
}

export async function fetchJson(url, options = {}) {
  const buf = await fetchBuffer(url, options);
  return JSON.parse(maybeGunzip(buf).toString('utf8'));
}

function banksRootDir(dataDir) {
  return dataDir ? path.join(dataDir, 'banks') : null;
}

function atomicSwapDirectory(targetDir, stagingDir) {
  const prevDir = `${targetDir}.prev`;
  const tempOld = `${targetDir}.old.${Date.now()}`;
  let movedCurrent = false;
  let movedPrev = false;

  try {
    if (fs.existsSync(prevDir)) {
      fs.renameSync(prevDir, tempOld);
      movedPrev = true;
    }
    if (fs.existsSync(targetDir)) {
      fs.renameSync(targetDir, prevDir);
      movedCurrent = true;
    }
    fs.renameSync(stagingDir, targetDir);
    if (movedPrev && fs.existsSync(tempOld)) {
      fs.rmSync(tempOld, { recursive: true, force: true });
    }
  } catch (err) {
    try {
      if (!fs.existsSync(targetDir) && movedCurrent && fs.existsSync(prevDir)) {
        fs.renameSync(prevDir, targetDir);
      }
      if (!fs.existsSync(prevDir) && movedPrev && fs.existsSync(tempOld)) {
        fs.renameSync(tempOld, prevDir);
      }
    } catch {}
    try {
      if (fs.existsSync(stagingDir)) fs.rmSync(stagingDir, { recursive: true, force: true });
    } catch {}
    throw err;
  }
}

function readMetaSafe(dir) {
  try {
    const p = path.join(dir, 'meta.json');
    if (!fs.existsSync(p)) return null;
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Resolves the active Dubias bank files.
 * Checks `<dataDir>/banks/dubias` first, then `<dataDir>/banks/dubias.prev` if active is corrupt,
 * and always falls back cleanly to bundled `vendor/data/`.
 */
export function loadBankSourceFiles(source = 'dubias', dataDir = null) {
  if (source !== 'dubias') {
    throw new Error(`Unknown bank source: ${source}`);
  }
  const root = banksRootDir(dataDir);
  const candidates = [];
  if (root) {
    candidates.push({ dir: path.join(root, 'dubias'), origin: 'cached' });
    candidates.push({ dir: path.join(root, 'dubias.prev'), origin: 'cached_backup' });
  }

  for (const cand of candidates) {
    if (!fs.existsSync(cand.dir)) continue;
    try {
      const detPath = path.join(cand.dir, 'shared_detector.bin.gz');
      const priPath = path.join(cand.dir, 'primary.json');
      const tokPath = path.join(cand.dir, 'tokenizer_bank.json.gz');
      if (!fs.existsSync(detPath) && !fs.existsSync(tokPath)) continue;
      let detector = null;
      let detectorSha256 = null;
      let primary = null;
      if (fs.existsSync(detPath)) {
        const parsedPrimary = fs.existsSync(priPath) ? JSON.parse(fs.readFileSync(priPath, 'utf8')) : null;
        const validated = validateDetectorBuffer(fs.readFileSync(detPath), parsedPrimary);
        detector = validated.artifact;
        detectorSha256 = validated.sha256;
        primary = parsedPrimary || projectPrimaryBank(null, detector);
      } else {
        const bundledPri = JSON.parse(fs.readFileSync(path.join(VENDOR_DATA_DIR, 'primary.json'), 'utf8'));
        const validated = validateDetectorBuffer(fs.readFileSync(path.join(VENDOR_DATA_DIR, 'detector.bin.gz')), bundledPri);
        detector = validated.artifact;
        detectorSha256 = validated.sha256;
        primary = bundledPri;
      }
      const tokRaw = fs.existsSync(tokPath)
        ? readFileMaybeGzip(tokPath)
        : readFileMaybeGzip(path.join(VENDOR_DATA_DIR, 'dubias-tokenizer-bank.json.gz'));
      const tokenizerBank = validateTokenizerBank(JSON.parse(tokRaw.toString('utf8')));
      const tokenizerSha256 = sha256Hex(tokRaw);
      const meta = readMetaSafe(cand.dir);
      return {
        origin: cand.origin,
        detector,
        detectorSha256,
        primary,
        tokenizerBank,
        tokenizerSha256,
        updatedAt: meta?.updatedAt || primary?.built_at || null,
      };
    } catch {
      // Corrupt cached bank — fall through to backup or bundled vendor data.
    }
  }

  const manifest = readVendorManifest();
  const dubiasPriRel = manifest.sources?.dubias?.primary?.file || 'data/primary.json';
  const dubiasDetRel = manifest.sources?.dubias?.detector?.file || 'data/detector.bin.gz';
  const priPath = path.join(VENDOR_DIR, dubiasPriRel);
  const detPath = path.join(VENDOR_DIR, dubiasDetRel);
  const primary = JSON.parse(fs.readFileSync(fs.existsSync(priPath) ? priPath : path.join(VENDOR_DATA_DIR, 'primary.json'), 'utf8'));
  const { artifact, sha256 } = validateDetectorBuffer(
    fs.readFileSync(fs.existsSync(detPath) ? detPath : path.join(VENDOR_DATA_DIR, 'detector.bin.gz')),
    primary,
  );
  const tokRaw = readFileMaybeGzip(path.join(VENDOR_DATA_DIR, 'dubias-tokenizer-bank.json.gz'));
  const tokenizerBank = validateTokenizerBank(JSON.parse(tokRaw.toString('utf8')));
  const tokenizerSha256 = sha256Hex(tokRaw);
  return {
    origin: 'bundled',
    detector: artifact,
    detectorSha256: sha256,
    primary,
    tokenizerBank,
    tokenizerSha256,
    updatedAt: manifest.syncedAt,
  };
}

function mergeEndpoints(customEndpoints) {
  return {
    dubias: { ...DEFAULT_UPSTREAM_ENDPOINTS.dubias, ...(customEndpoints?.dubias || {}) },
  };
}

function getCurrentInfo(dataDir) {
  const loaded = loadBankSourceFiles('dubias', dataDir);
  return {
    sha256: loaded.detectorSha256,
    tokenizerSha256: loaded.tokenizerSha256,
    builtAt: loaded.primary?.built_at || null,
    modelIds: (loaded.primary?.models || []).map((m) => m.id),
    primary: loaded.primary,
  };
}

export async function checkBankUpdates(options = {}) {
  const dataDir = options.dataDir || null;
  const ep = mergeEndpoints(options.endpoints);
  const fetchOpts = { proxyUrl: options.proxyUrl, fetcher: options.fetcher, timeoutMs: options.timeoutMs };
  const result = {};

  const current = getCurrentInfo(dataDir);
  try {
    let remoteSha = ep.dubias.expectedDetectorSha256 || null;
    let remoteBuiltAt = null;
    if (ep.dubias.primaryUrl) {
      const pri = await fetchJson(ep.dubias.primaryUrl, fetchOpts);
      remoteBuiltAt = pri?.built_at || null;
    }
    if (!remoteSha) {
      const detBuf = await fetchBuffer(ep.dubias.detectorUrl, fetchOpts);
      const validated = validateDetectorBuffer(detBuf);
      remoteSha = validated.sha256;
      remoteBuiltAt = validated.artifact.bank_built_at || remoteBuiltAt;
    }
    result.dubias = {
      source: 'dubias',
      ok: true,
      hasUpdate: Boolean(remoteSha && remoteSha !== current.sha256),
      currentSha256: current.sha256,
      remoteSha256: remoteSha,
      currentBuiltAt: current.builtAt,
      remoteBuiltAt,
      error: null,
    };
  } catch (err) {
    result.dubias = {
      source: 'dubias',
      ok: false,
      hasUpdate: false,
      currentSha256: current.sha256,
      remoteSha256: null,
      currentBuiltAt: current.builtAt,
      remoteBuiltAt: null,
      error: err?.message || String(err),
    };
  }

  return {
    checkedAt: new Date().toISOString(),
    hasUpdates: Object.values(result).some((r) => r.hasUpdate),
    sources: result,
  };
}

export async function syncBankFiles(options = {}) {
  const dataDir = options.dataDir;
  if (!dataDir) {
    throw new Error('syncBanks requires dataDir to persist updated fingerprint banks.');
  }
  const force = Boolean(options.force);
  const ep = mergeEndpoints(options.endpoints);
  const fetchOpts = { proxyUrl: options.proxyUrl, fetcher: options.fetcher, timeoutMs: options.timeoutMs };

  const root = banksRootDir(dataDir);
  fs.mkdirSync(root, { recursive: true });

  const results = {};
  let anyUpdated = false;

  const current = getCurrentInfo(dataDir);
  const prevSet = new Set(current.modelIds);
  const targetDir = path.join(root, 'dubias');
  const stagingDir = path.join(root, `dubias.staging.${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);

  try {
    const detBuf = await fetchBuffer(ep.dubias.detectorUrl, fetchOpts);
    const { raw: detRaw, artifact, sha256: detSha } = validateDetectorBuffer(detBuf);
    if (ep.dubias.expectedDetectorSha256 && detSha !== ep.dubias.expectedDetectorSha256) {
      throw new Error(`Dubias shared_detector.bin SHA-256 mismatch (expected ${ep.dubias.expectedDetectorSha256}, got ${detSha})`);
    }

    let tokenizerRaw = null;
    let tokenizerSha = null;
    let tokenizerJson = null;
    if (ep.dubias.tokenizerUrl) {
      try {
        const tokBuf = await fetchBuffer(ep.dubias.tokenizerUrl, fetchOpts);
        tokenizerRaw = maybeGunzip(tokBuf);
        tokenizerSha = sha256Hex(tokenizerRaw);
        if (ep.dubias.expectedTokenizerSha256 && tokenizerSha !== ep.dubias.expectedTokenizerSha256) {
          throw new Error(`Dubias tokenizer_bank.json SHA-256 mismatch (expected ${ep.dubias.expectedTokenizerSha256}, got ${tokenizerSha})`);
        }
        tokenizerJson = validateTokenizerBank(JSON.parse(tokenizerRaw.toString('utf8')));
      } catch (tokErr) {
        if (ep.dubias.expectedTokenizerSha256) throw tokErr;
      }
    }

    const detectorChanged = detSha !== current.sha256;
    const tokenizerChanged = Boolean(tokenizerSha && tokenizerSha !== current.tokenizerSha256);

    if (!force && !detectorChanged && !tokenizerChanged) {
      results.dubias = {
        source: 'dubias',
        status: 'up_to_date',
        previousSha256: current.sha256,
        newSha256: current.sha256,
        modelCount: current.modelIds.length,
        addedModels: [],
        error: null,
      };
    } else {
      let rawPrimaryOrBank = null;
      if (ep.dubias.primaryUrl) {
        try {
          rawPrimaryOrBank = await fetchJson(ep.dubias.primaryUrl, fetchOpts);
        } catch {}
      }
      if (!rawPrimaryOrBank && ep.dubias.bankUrl) {
        try {
          rawPrimaryOrBank = await fetchJson(ep.dubias.bankUrl, fetchOpts);
        } catch {}
      }
      const projectedPrimary = projectPrimaryBank(rawPrimaryOrBank, artifact, current.primary);
      if (!supportsSharedDetector(projectedPrimary, artifact)) {
        throw new Error('Dubias projected primary bank does not match shared_detector.bin.');
      }

      fs.mkdirSync(stagingDir, { recursive: true });
      fs.writeFileSync(path.join(stagingDir, 'shared_detector.bin.gz'), ensureGzipped(detRaw));
      fs.writeFileSync(path.join(stagingDir, 'primary.json'), JSON.stringify(projectedPrimary));
      if (tokenizerRaw) {
        fs.writeFileSync(path.join(stagingDir, 'tokenizer_bank.json.gz'), ensureGzipped(tokenizerRaw));
      }
      fs.writeFileSync(
        path.join(stagingDir, 'meta.json'),
        JSON.stringify({
          source: 'dubias',
          updatedAt: new Date().toISOString(),
          builtAt: projectedPrimary.built_at,
          modelCount: projectedPrimary.models.length,
          detectorSha256: detSha,
          tokenizerSha256: tokenizerSha,
          tokenizerClasses: tokenizerJson?.classes?.length ?? null,
          tokenizerProbes: tokenizerJson?.probes?.length ?? null,
        }, null, 2),
      );

      atomicSwapDirectory(targetDir, stagingDir);
      const addedModels = projectedPrimary.models.map((m) => m.id).filter((id) => !prevSet.has(id));
      anyUpdated = true;
      results.dubias = {
        source: 'dubias',
        status: !detectorChanged && !tokenizerChanged && !force ? 'up_to_date' : 'updated',
        previousSha256: current.sha256,
        newSha256: detSha,
        modelCount: projectedPrimary.models.length,
        addedModels,
        error: null,
      };
    }
  } catch (err) {
    try {
      if (fs.existsSync(stagingDir)) fs.rmSync(stagingDir, { recursive: true, force: true });
    } catch {}
    const hadExisting = fs.existsSync(targetDir);
    results.dubias = {
      source: 'dubias',
      status: hadExisting ? 'rolled_back' : 'failed',
      previousSha256: current.sha256,
      newSha256: null,
      modelCount: current.modelIds.length,
      addedModels: [],
      error: err?.message || String(err),
    };
  }

  return {
    syncedAt: new Date().toISOString(),
    updated: anyUpdated,
    results,
  };
}

export function resetCachedBankFiles(options = {}) {
  const dataDir = options.dataDir;
  const root = banksRootDir(dataDir);
  if (root && fs.existsSync(root)) {
    for (const suffix of ['', '.prev']) {
      const dir = path.join(root, `dubias${suffix}`);
      if (fs.existsSync(dir)) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  }
  return { reset: true, sources: ['dubias'] };
}
