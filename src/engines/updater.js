import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

import { decodeDetector } from '../../vendor/code/detector-codec.mjs';
import { supportsSharedDetector } from '../../vendor/code/shared-detector.mjs';
import { analyzeGlobalOutputs as analyzeModelTraceV6 } from '../../vendor/code/modeltrace-v6-core.mjs';

const execFileAsync = promisify(execFile);

export const VENDOR_DIR = fileURLToPath(new URL('../../vendor', import.meta.url));
export const VENDOR_DATA_DIR = path.join(VENDOR_DIR, 'data');
export const VENDOR_MANIFEST_PATH = path.join(VENDOR_DIR, 'manifest.json');

export const DEFAULT_UPSTREAM_ENDPOINTS = Object.freeze({
  modeldial: Object.freeze({
    pageUrl: 'https://modeldial.com/model-detector?product=codex&from=status',
    baseUrl: 'https://modeldial.com',
    v1ManifestUrl: 'https://modeldial.com/fingerprint-v1/asset-manifest.json',
    v2ManifestUrl: 'https://modeldial.com/fingerprint-v2/asset-manifest.json',
    v2RulesUrl: 'https://modeldial.com/fingerprint-v2/rules.json',
    primaryUrl: 'https://modeldial.com/fingerprint-v1/data/primary.json',
  }),
  dubias: Object.freeze({
    detectorUrl: 'https://raw.githubusercontent.com/Ikaleio/dubias/main/data/shared_detector.bin',
    bankUrl: 'https://raw.githubusercontent.com/Ikaleio/dubias/main/data/unified_bank.json',
    tokenizerUrl: 'https://raw.githubusercontent.com/Ikaleio/dubias/main/data/tokenizer_bank.json',
  }),
  modeltrace: Object.freeze({
    bankUrl: 'https://raw.githubusercontent.com/xqy2006/ModelTrace/main/data/unified_bank.json',
    provenanceUrl: 'https://raw.githubusercontent.com/xqy2006/ModelTrace/main/codex-plugin/modeltrace-guard/assets/provenance.json',
  }),
});

const USER_AGENT = 'magpie-plugin-modeldial-detector/1.0';
const FETCH_TIMEOUT_MS = 45_000;
const MAX_DOWNLOAD_BYTES = 80 * 1024 * 1024;

// Deterministic synthetic 128-integer smoke sequence used solely to verify a downloaded ModelTrace bank decodes cleanly.
const VALIDATION_SAMPLE_TEXT = Array.from({ length: 128 }, (_, i) => ((i * 53 + 17) % 355) + 1).join(', ');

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

export function validateModelTraceBank(bank, { requireV6 = false } = {}) {
  if (!bank || typeof bank !== 'object' || !Array.isArray(bank.models) || bank.models.length < 1) {
    throw new Error('ModelTrace bank must contain a non-empty models array.');
  }
  for (const m of bank.models) {
    if (!m || typeof m.id !== 'string' || !m.id.trim()) {
      throw new Error('ModelTrace bank contains model entry without valid id.');
    }
  }
  if (bank.v6_portable) {
    const sources = bank.v6_portable.present_sources;
    if (!Array.isArray(sources) || sources.length !== bank.models.length) {
      throw new Error('ModelTrace v6_portable.present_sources does not match models length.');
    }
    for (let i = 0; i < sources.length; i += 1) {
      if (sources[i] !== bank.models[i].id) {
        throw new Error(`ModelTrace v6_portable.present_sources[${i}] (${sources[i]}) does not match models[${i}].id (${bank.models[i].id}).`);
      }
    }
    // Dry-run decode + score to prove quantized tensors are intact before atomic commit.
    const smoke = analyzeModelTraceV6([{ text: VALIDATION_SAMPLE_TEXT, expected_count: 128 }], bank);
    if (
      !smoke ||
      !Array.isArray(smoke.results) ||
      smoke.results.length !== bank.models.length ||
      !smoke.results.every((r) => typeof r?.probability === 'number' && Number.isFinite(r.probability))
    ) {
      throw new Error('ModelTrace v6_portable dry-run verification failed.');
    }
    return { schema: bank.schema || 'absolute-dominance-v6-bank', isV6: true };
  }
  if (requireV6) {
    throw new Error('ModelTrace bank missing required v6_portable payload.');
  }
  if (bank.robust?.hellinger?.centroids?.length === bank.models.length) {
    return { schema: bank.schema || 'modeltrace-v1-robust', isV6: false };
  }
  throw new Error('ModelTrace bank missing both v6_portable and robust payloads.');
}

export function validateModelDialRulesV2(rules) {
  if (!rules || typeof rules !== 'object') throw new Error('ModelDial v2 rules must be a JSON object.');
  if (!Array.isArray(rules.questions) || rules.questions.length < 1 || !rules.questions[0]?.prompt) {
    throw new Error('ModelDial v2 rules missing questions.');
  }
  if (!rules.followup || typeof rules.followup.margin_below !== 'number') {
    throw new Error('ModelDial v2 rules missing followup.margin_below.');
  }
  return rules;
}

export function parseModelDialHtmlMeta(html, baseUrl = 'https://modeldial.com') {
  const out = {};
  const metaRe = /<meta\b[^>]*>/gi;
  let match;
  while ((match = metaRe.exec(String(html))) !== null) {
    const tag = match[0];
    const nameMatch = /\bname\s*=\s*["']([^"']+)["']/i.exec(tag);
    if (!nameMatch) continue;
    const name = nameMatch[1];
    if (name !== 'fingerprint-detector-asset' && name !== 'fingerprint-modeltrace-asset') continue;
    const contentMatch = /\bcontent\s*=\s*["']([^"']+)["']/i.exec(tag);
    const shaMatch = /\bdata-sha256\s*=\s*["']([a-f0-9]{64})["']/i.exec(tag);
    if (contentMatch) {
      out[name] = {
        url: new URL(contentMatch[1], baseUrl).toString(),
        sha256: shaMatch ? shaMatch[1].toLowerCase() : null,
      };
    }
  }
  return out;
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
    `md-sync-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.bin`,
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

  // Node.js remote request: prefer curl.exe when explicit proxy env is configured (Node fetch ignores HTTP_PROXY by default).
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
    // Windows system proxy (WinINET) fallback when env proxy vars aren't exported.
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
    // Rollback to previous directory state on any filesystem error.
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
 * Resolves the active bank files for a given source ('modeldial' | 'dubias' | 'modeltrace').
 * Checks `<dataDir>/banks/<source>` first, then `<dataDir>/banks/<source>.prev` if active is corrupt,
 * and always falls back cleanly to bundled `vendor/data/`.
 */
export function loadBankSourceFiles(source, dataDir = null) {
  const root = banksRootDir(dataDir);
  const candidates = [];
  if (root) {
    candidates.push({ dir: path.join(root, source), origin: 'cached' });
    candidates.push({ dir: path.join(root, `${source}.prev`), origin: 'cached_backup' });
  }

  for (const cand of candidates) {
    if (!fs.existsSync(cand.dir)) continue;
    try {
      if (source === 'modeldial') {
        const detPath = path.join(cand.dir, 'detector.bin.gz');
        const priPath = path.join(cand.dir, 'primary.json');
        const supPath = path.join(cand.dir, 'modeltrace.json.gz');
        const rulesPath = path.join(cand.dir, 'rules-v2.json');
        if (!fs.existsSync(detPath) || !fs.existsSync(priPath)) continue;
        const primary = JSON.parse(fs.readFileSync(priPath, 'utf8'));
        const { artifact, sha256 } = validateDetectorBuffer(fs.readFileSync(detPath), primary);
        const supplemental = fs.existsSync(supPath)
          ? readJsonMaybeGzip(supPath)
          : readJsonMaybeGzip(path.join(VENDOR_DATA_DIR, 'modeldial-modeltrace.json.gz'));
        const rulesV2 = fs.existsSync(rulesPath)
          ? validateModelDialRulesV2(JSON.parse(fs.readFileSync(rulesPath, 'utf8')))
          : JSON.parse(fs.readFileSync(path.join(VENDOR_DATA_DIR, 'modeldial-v2-rules.json'), 'utf8'));
        const meta = readMetaSafe(cand.dir);
        return {
          origin: cand.origin,
          detector: artifact,
          detectorSha256: sha256,
          primary,
          supplemental,
          rulesV2,
          updatedAt: meta?.updatedAt || primary.built_at || null,
        };
      }
      if (source === 'dubias') {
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
        }
        const tokenizerBank = fs.existsSync(tokPath)
          ? validateTokenizerBank(readJsonMaybeGzip(tokPath))
          : validateTokenizerBank(readJsonMaybeGzip(path.join(VENDOR_DATA_DIR, 'dubias-tokenizer-bank.json.gz')));
        const meta = readMetaSafe(cand.dir);
        return {
          origin: cand.origin,
          detector,
          detectorSha256,
          primary,
          tokenizerBank,
          updatedAt: meta?.updatedAt || primary?.built_at || null,
        };
      }
      if (source === 'modeltrace') {
        const bankPath = path.join(cand.dir, 'unified_bank.json.gz');
        if (!fs.existsSync(bankPath)) continue;
        const raw = readFileMaybeGzip(bankPath);
        const bank = JSON.parse(raw.toString('utf8'));
        validateModelTraceBank(bank);
        const meta = readMetaSafe(cand.dir);
        return {
          origin: cand.origin,
          bank,
          bankSha256: sha256Hex(raw),
          updatedAt: meta?.updatedAt || bank.built_at || null,
        };
      }
    } catch {
      // Corrupt cached bank — fall through to backup or bundled vendor data.
    }
  }

  // Fallback to bundled vendor/data
  const manifest = readVendorManifest();
  if (source === 'modeldial') {
    const primary = JSON.parse(fs.readFileSync(path.join(VENDOR_DATA_DIR, 'primary.json'), 'utf8'));
    const { artifact, sha256 } = validateDetectorBuffer(
      fs.readFileSync(path.join(VENDOR_DATA_DIR, 'detector.bin.gz')),
      primary,
    );
    const supplemental = readJsonMaybeGzip(path.join(VENDOR_DATA_DIR, 'modeldial-modeltrace.json.gz'));
    const rulesV2 = JSON.parse(fs.readFileSync(path.join(VENDOR_DATA_DIR, 'modeldial-v2-rules.json'), 'utf8'));
    return {
      origin: 'bundled',
      detector: artifact,
      detectorSha256: sha256,
      primary,
      supplemental,
      rulesV2,
      updatedAt: manifest.syncedAt,
    };
  }
  if (source === 'dubias') {
    const dubiasPriRel = manifest.sources?.dubias?.primary?.file || 'data/primary.json';
    const dubiasDetRel = manifest.sources?.dubias?.detector?.file || 'data/detector.bin.gz';
    const priPath = path.join(VENDOR_DIR, dubiasPriRel);
    const detPath = path.join(VENDOR_DIR, dubiasDetRel);
    const primary = JSON.parse(fs.readFileSync(fs.existsSync(priPath) ? priPath : path.join(VENDOR_DATA_DIR, 'primary.json'), 'utf8'));
    const { artifact, sha256 } = validateDetectorBuffer(
      fs.readFileSync(fs.existsSync(detPath) ? detPath : path.join(VENDOR_DATA_DIR, 'detector.bin.gz')),
      primary,
    );
    const tokenizerBank = validateTokenizerBank(
      readJsonMaybeGzip(path.join(VENDOR_DATA_DIR, 'dubias-tokenizer-bank.json.gz')),
    );
    return {
      origin: 'bundled',
      detector: artifact,
      detectorSha256: sha256,
      primary,
      tokenizerBank,
      updatedAt: manifest.syncedAt,
    };
  }
  if (source === 'modeltrace') {
    const raw = readFileMaybeGzip(path.join(VENDOR_DATA_DIR, 'modeltrace-v6-bank.json.gz'));
    const bank = JSON.parse(raw.toString('utf8'));
    validateModelTraceBank(bank);
    return {
      origin: 'bundled',
      bank,
      bankSha256: sha256Hex(raw),
      updatedAt: manifest.syncedAt,
    };
  }
  throw new Error(`Unknown bank source: ${source}`);
}

function mergeEndpoints(customEndpoints) {
  return {
    modeldial: { ...DEFAULT_UPSTREAM_ENDPOINTS.modeldial, ...(customEndpoints?.modeldial || {}) },
    dubias: { ...DEFAULT_UPSTREAM_ENDPOINTS.dubias, ...(customEndpoints?.dubias || {}) },
    modeltrace: { ...DEFAULT_UPSTREAM_ENDPOINTS.modeltrace, ...(customEndpoints?.modeltrace || {}) },
  };
}

function getCurrentInfo(source, dataDir) {
  const loaded = loadBankSourceFiles(source, dataDir);
  if (source === 'modeldial') {
    return {
      sha256: loaded.detectorSha256,
      builtAt: loaded.primary?.built_at || null,
      modelIds: (loaded.primary?.models || []).map((m) => m.id),
      primary: loaded.primary,
    };
  }
  if (source === 'dubias') {
    return {
      sha256: loaded.detectorSha256,
      builtAt: loaded.primary?.built_at || null,
      modelIds: (loaded.primary?.models || []).map((m) => m.id),
      primary: loaded.primary,
    };
  }
  return {
    sha256: loaded.bankSha256,
    builtAt: loaded.bank?.built_at || null,
    modelIds: (loaded.bank?.models || []).map((m) => m.id),
  };
}

async function discoverModelDialUpstream(ep, fetchOpts) {
  let htmlMeta = {};
  try {
    const htmlBuf = await fetchBuffer(ep.pageUrl, fetchOpts);
    htmlMeta = parseModelDialHtmlMeta(htmlBuf.toString('utf8'), ep.baseUrl);
  } catch {
    // Allow manifest-only discovery if page HTML is unavailable in tests.
  }

  let v1Manifest = null;
  try {
    v1Manifest = await fetchJson(ep.v1ManifestUrl, fetchOpts);
  } catch {}

  let v2Manifest = null;
  try {
    v2Manifest = await fetchJson(ep.v2ManifestUrl, fetchOpts);
  } catch {}

  const detAsset = htmlMeta['fingerprint-detector-asset'];
  const mtAsset = htmlMeta['fingerprint-modeltrace-asset'];
  const detectorSha = ep.expectedDetectorSha256 || detAsset?.sha256 || v1Manifest?.assets?.['data/detector.bin']?.sha256 || null;
  const primarySha = ep.expectedPrimarySha256 || v1Manifest?.assets?.['data/primary.json']?.sha256 || null;
  const supplementalSha = ep.expectedSupplementalSha256 || mtAsset?.sha256 || v1Manifest?.assets?.['data/modeltrace.json']?.sha256 || null;
  const rulesV2Sha = ep.expectedRulesV2Sha256 || v2Manifest?.rulesHash || null;

  const detectorUrl = ep.detectorUrl || detAsset?.url || new URL('/fingerprint-v1/data/detector.bin.gz', ep.baseUrl).toString();
  const supplementalUrl = ep.supplementalUrl || mtAsset?.url || new URL('/fingerprint-v1/data/modeltrace.json.gz', ep.baseUrl).toString();

  return {
    detectorUrl,
    detectorSha,
    primaryUrl: ep.primaryUrl,
    primarySha,
    supplementalUrl,
    supplementalSha,
    rulesV2Url: ep.v2RulesUrl,
    rulesV2Sha,
  };
}

export async function checkBankUpdates(options = {}) {
  const dataDir = options.dataDir || null;
  const sources = Array.isArray(options.sources) && options.sources.length
    ? options.sources
    : ['modeldial', 'dubias', 'modeltrace'];
  const ep = mergeEndpoints(options.endpoints);
  const fetchOpts = { proxyUrl: options.proxyUrl, fetcher: options.fetcher, timeoutMs: options.timeoutMs };
  const result = {};

  for (const source of sources) {
    const current = getCurrentInfo(source, dataDir);
    try {
      if (source === 'modeldial') {
        const remote = await discoverModelDialUpstream(ep.modeldial, fetchOpts);
        let remoteBuiltAt = null;
        try {
          const pri = await fetchJson(remote.primaryUrl, fetchOpts);
          remoteBuiltAt = pri?.built_at || null;
        } catch {}
        const hasUpdate = Boolean(
          (remote.detectorSha && remote.detectorSha !== current.sha256) ||
          (remoteBuiltAt && remoteBuiltAt !== current.builtAt),
        );
        result.modeldial = {
          source: 'modeldial',
          ok: true,
          hasUpdate,
          currentSha256: current.sha256,
          remoteSha256: remote.detectorSha,
          currentBuiltAt: current.builtAt,
          remoteBuiltAt,
          error: null,
        };
      } else if (source === 'dubias') {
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
      } else if (source === 'modeltrace') {
        let remoteSha = ep.modeltrace.expectedSha256 || null;
        let remoteBuiltAt = null;
        if (!remoteSha && ep.modeltrace.provenanceUrl) {
          try {
            const prov = await fetchJson(ep.modeltrace.provenanceUrl, fetchOpts);
            remoteSha = prov?.bank_sha256 || prov?.unified_bank_sha256 || prov?.sha256 || null;
            remoteBuiltAt = prov?.built_at || null;
          } catch {}
        }
        if (!remoteSha) {
          const rawBuf = maybeGunzip(await fetchBuffer(ep.modeltrace.bankUrl, fetchOpts));
          remoteSha = sha256Hex(rawBuf);
          try {
            remoteBuiltAt = JSON.parse(rawBuf.toString('utf8')).built_at || null;
          } catch {}
        }
        result.modeltrace = {
          source: 'modeltrace',
          ok: true,
          hasUpdate: Boolean(remoteSha && remoteSha !== current.sha256),
          currentSha256: current.sha256,
          remoteSha256: remoteSha,
          currentBuiltAt: current.builtAt,
          remoteBuiltAt,
          error: null,
        };
      }
    } catch (err) {
      result[source] = {
        source,
        ok: false,
        hasUpdate: false,
        currentSha256: current.sha256,
        remoteSha256: null,
        currentBuiltAt: current.builtAt,
        remoteBuiltAt: null,
        error: err?.message || String(err),
      };
    }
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
  const sources = Array.isArray(options.sources) && options.sources.length
    ? options.sources
    : ['modeldial', 'dubias', 'modeltrace'];
  const force = Boolean(options.force);
  const ep = mergeEndpoints(options.endpoints);
  const fetchOpts = { proxyUrl: options.proxyUrl, fetcher: options.fetcher, timeoutMs: options.timeoutMs };

  const root = banksRootDir(dataDir);
  fs.mkdirSync(root, { recursive: true });

  const results = {};
  let anyUpdated = false;

  for (const source of sources) {
    const current = getCurrentInfo(source, dataDir);
    const prevSet = new Set(current.modelIds);
    const targetDir = path.join(root, source);
    const stagingDir = path.join(root, `${source}.staging.${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);

    try {
      if (source === 'modeldial') {
        const remote = await discoverModelDialUpstream(ep.modeldial, fetchOpts);
        if (!force && remote.detectorSha && remote.detectorSha === current.sha256) {
          results.modeldial = {
            source: 'modeldial',
            status: 'up_to_date',
            previousSha256: current.sha256,
            newSha256: current.sha256,
            modelCount: current.modelIds.length,
            addedModels: [],
            error: null,
          };
          continue;
        }

        const primaryBuf = await fetchBuffer(remote.primaryUrl, fetchOpts);
        const primaryRaw = maybeGunzip(primaryBuf);
        if (remote.primarySha && sha256Hex(primaryRaw) !== remote.primarySha) {
          throw new Error(`ModelDial primary.json SHA-256 mismatch (expected ${remote.primarySha}, got ${sha256Hex(primaryRaw)})`);
        }
        const primaryJson = JSON.parse(primaryRaw.toString('utf8'));

        const detBuf = await fetchBuffer(remote.detectorUrl, fetchOpts);
        const { raw: detRaw, artifact, sha256: detSha } = validateDetectorBuffer(detBuf, primaryJson);
        if (remote.detectorSha && detSha !== remote.detectorSha) {
          throw new Error(`ModelDial detector.bin SHA-256 mismatch (expected ${remote.detectorSha}, got ${detSha})`);
        }

        let supGz = null;
        let supSha = null;
        let supCount = 0;
        if (remote.supplementalUrl) {
          const supBuf = await fetchBuffer(remote.supplementalUrl, fetchOpts);
          const supRaw = maybeGunzip(supBuf);
          supSha = sha256Hex(supRaw);
          if (remote.supplementalSha && supSha !== remote.supplementalSha) {
            throw new Error(`ModelDial modeltrace.json SHA-256 mismatch (expected ${remote.supplementalSha}, got ${supSha})`);
          }
          const supJson = JSON.parse(supRaw.toString('utf8'));
          validateModelTraceBank(supJson, { requireV6: false });
          supCount = supJson.models.length;
          supGz = ensureGzipped(supRaw);
        }

        let rulesV2Json = null;
        let rulesV2Sha = null;
        if (remote.rulesV2Url) {
          const rulesRaw = maybeGunzip(await fetchBuffer(remote.rulesV2Url, fetchOpts));
          rulesV2Sha = sha256Hex(rulesRaw);
          if (remote.rulesV2Sha && rulesV2Sha !== remote.rulesV2Sha) {
            throw new Error(`ModelDial rules.json SHA-256 mismatch (expected ${remote.rulesV2Sha}, got ${rulesV2Sha})`);
          }
          rulesV2Json = validateModelDialRulesV2(JSON.parse(rulesRaw.toString('utf8')));
        }

        const projectedPrimary = projectPrimaryBank(primaryJson, artifact, current.primary);
        fs.mkdirSync(stagingDir, { recursive: true });
        fs.writeFileSync(path.join(stagingDir, 'detector.bin.gz'), ensureGzipped(detRaw));
        fs.writeFileSync(path.join(stagingDir, 'primary.json'), JSON.stringify(projectedPrimary));
        if (supGz) fs.writeFileSync(path.join(stagingDir, 'modeltrace.json.gz'), supGz);
        if (rulesV2Json) fs.writeFileSync(path.join(stagingDir, 'rules-v2.json'), JSON.stringify(rulesV2Json, null, 2));
        fs.writeFileSync(
          path.join(stagingDir, 'meta.json'),
          JSON.stringify({
            source: 'modeldial',
            updatedAt: new Date().toISOString(),
            builtAt: projectedPrimary.built_at,
            rulesVersion: rulesV2Json?.version || null,
            modelCount: projectedPrimary.models.length,
            supplementalModelCount: supCount,
            detectorSha256: detSha,
            primarySha256: sha256Hex(primaryRaw),
            supplementalSha256: supSha,
            rulesV2Sha256: rulesV2Sha,
          }, null, 2),
        );

        atomicSwapDirectory(targetDir, stagingDir);
        const addedModels = projectedPrimary.models.map((m) => m.id).filter((id) => !prevSet.has(id));
        anyUpdated = true;
        results.modeldial = {
          source: 'modeldial',
          status: 'updated',
          previousSha256: current.sha256,
          newSha256: detSha,
          modelCount: projectedPrimary.models.length,
          addedModels,
          error: null,
        };
      } else if (source === 'dubias') {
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

        if (!force && detSha === current.sha256 && !tokenizerRaw) {
          results.dubias = {
            source: 'dubias',
            status: 'up_to_date',
            previousSha256: current.sha256,
            newSha256: current.sha256,
            modelCount: current.modelIds.length,
            addedModels: [],
            error: null,
          };
          continue;
        }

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
          status: detSha === current.sha256 && !force ? 'up_to_date' : 'updated',
          previousSha256: current.sha256,
          newSha256: detSha,
          modelCount: projectedPrimary.models.length,
          addedModels,
          error: null,
        };
      } else if (source === 'modeltrace') {
        const bankBuf = await fetchBuffer(ep.modeltrace.bankUrl, fetchOpts);
        const bankRaw = maybeGunzip(bankBuf);
        const bankSha = sha256Hex(bankRaw);

        if (ep.modeltrace.expectedSha256 && bankSha !== ep.modeltrace.expectedSha256) {
          throw new Error(`ModelTrace unified_bank.json SHA-256 mismatch (expected ${ep.modeltrace.expectedSha256}, got ${bankSha})`);
        }

        if (!force && bankSha === current.sha256) {
          results.modeltrace = {
            source: 'modeltrace',
            status: 'up_to_date',
            previousSha256: current.sha256,
            newSha256: current.sha256,
            modelCount: current.modelIds.length,
            addedModels: [],
            error: null,
          };
          continue;
        }

        const bankJson = JSON.parse(bankRaw.toString('utf8'));
        const { schema } = validateModelTraceBank(bankJson, { requireV6: false });

        fs.mkdirSync(stagingDir, { recursive: true });
        fs.writeFileSync(path.join(stagingDir, 'unified_bank.json.gz'), ensureGzipped(bankRaw));
        fs.writeFileSync(
          path.join(stagingDir, 'meta.json'),
          JSON.stringify({
            source: 'modeltrace',
            updatedAt: new Date().toISOString(),
            builtAt: bankJson.built_at || null,
            schema,
            modelCount: bankJson.models.length,
            bankSha256: bankSha,
          }, null, 2),
        );

        atomicSwapDirectory(targetDir, stagingDir);
        const addedModels = bankJson.models.map((m) => m.id).filter((id) => !prevSet.has(id));
        anyUpdated = true;
        results.modeltrace = {
          source: 'modeltrace',
          status: 'updated',
          previousSha256: current.sha256,
          newSha256: bankSha,
          modelCount: bankJson.models.length,
          addedModels,
          error: null,
        };
      }
    } catch (err) {
      try {
        if (fs.existsSync(stagingDir)) fs.rmSync(stagingDir, { recursive: true, force: true });
      } catch {}
      const hadExisting = fs.existsSync(targetDir);
      results[source] = {
        source,
        status: hadExisting ? 'rolled_back' : 'failed',
        previousSha256: current.sha256,
        newSha256: null,
        modelCount: current.modelIds.length,
        addedModels: [],
        error: err?.message || String(err),
      };
    }
  }

  return {
    syncedAt: new Date().toISOString(),
    updated: anyUpdated,
    results,
  };
}

export function resetCachedBankFiles(options = {}) {
  const dataDir = options.dataDir;
  const sources = Array.isArray(options.sources) && options.sources.length
    ? options.sources
    : ['modeldial', 'dubias', 'modeltrace'];
  const root = banksRootDir(dataDir);
  if (root && fs.existsSync(root)) {
    for (const source of sources) {
      for (const suffix of ['', '.prev']) {
        const dir = path.join(root, `${source}${suffix}`);
        if (fs.existsSync(dir)) {
          fs.rmSync(dir, { recursive: true, force: true });
        }
      }
    }
  }
  return { reset: true, sources };
}
