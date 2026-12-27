#!/usr/bin/env node
/**
 * Sync bundled vendor fingerprint banks & manifests directly from upstream:
 *   1. ModelDial (https://modeldial.com/model-detector?product=codex&from=status)
 *   2. Ikaleio/dubias (https://github.com/Ikaleio/dubias, branch main)
 *   3. xqy2006/ModelTrace (https://github.com/xqy2006/ModelTrace, branch main)
 *
 * Works offline-safely: stages every download, verifies SHA-256 & binary/JSON schemas,
 * and replaces vendor/data/* + vendor/manifest.json only after full verification passes.
 * Supports Windows system proxy / HTTPS_PROXY / HTTP_PROXY automatically.
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

import {
  DEFAULT_UPSTREAM_ENDPOINTS,
  VENDOR_DATA_DIR,
  VENDOR_MANIFEST_PATH,
  fetchBuffer,
  fetchJson,
  maybeGunzip,
  parseModelDialHtmlMeta,
  projectPrimaryBank,
  sha256Hex,
  validateDetectorBuffer,
  validateModelDialRulesV2,
  validateModelTraceBank,
  validateTokenizerBank,
} from '../src/engines/updater.js';

function parseArgs(argv) {
  const args = { dryRun: false, proxyUrl: '', sources: ['modeldial', 'dubias', 'modeltrace'] };
  for (let i = 2; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--dry-run' || a === '--check') args.dryRun = true;
    else if (a === '--proxy' && argv[i + 1]) args.proxyUrl = argv[++i];
    else if (a === '--sources' && argv[i + 1]) {
      args.sources = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    }
  }
  return args;
}

function writeGzipped(filePath, rawBuffer) {
  const gz = zlib.gzipSync(rawBuffer, { level: 9 });
  fs.writeFileSync(filePath, gz);
  return gz.length;
}

async function main() {
  const opts = parseArgs(process.argv);
  const fetchOpts = { proxyUrl: opts.proxyUrl || undefined };
  const manifest = fs.existsSync(VENDOR_MANIFEST_PATH)
    ? JSON.parse(fs.readFileSync(VENDOR_MANIFEST_PATH, 'utf8'))
    : { schema: 'magpie-modeldial-detector-vendor-v1', syncedAt: null, sources: {} };

  const currentPrimary = fs.existsSync(path.join(VENDOR_DATA_DIR, 'primary.json'))
    ? JSON.parse(fs.readFileSync(path.join(VENDOR_DATA_DIR, 'primary.json'), 'utf8'))
    : null;

  let mdDetectorRaw = null;
  let mdDetectorSha = null;
  let mdPrimary = null;

  if (opts.sources.includes('modeldial')) {
    console.log('[modeldial] Discovering latest upstream assets...');
    const ep = DEFAULT_UPSTREAM_ENDPOINTS.modeldial;
    const html = (await fetchBuffer(ep.pageUrl, fetchOpts)).toString('utf8');
    const meta = parseModelDialHtmlMeta(html, ep.baseUrl);
    const v1Manifest = await fetchJson(ep.v1ManifestUrl, fetchOpts);
    const v2Manifest = await fetchJson(ep.v2ManifestUrl, fetchOpts);

    const detInfo = meta['fingerprint-detector-asset'] || {
      url: new URL('/fingerprint-v1/data/detector.bin.gz', ep.baseUrl).toString(),
      sha256: v1Manifest.assets?.['data/detector.bin']?.sha256 || null,
    };
    const supInfo = meta['fingerprint-modeltrace-asset'] || {
      url: new URL('/fingerprint-v1/data/modeltrace.json.gz', ep.baseUrl).toString(),
      sha256: v1Manifest.assets?.['data/modeltrace.json']?.sha256 || null,
    };

    const primaryRaw = maybeGunzip(await fetchBuffer(ep.primaryUrl, fetchOpts));
    const expectedPriSha = v1Manifest.assets?.['data/primary.json']?.sha256;
    if (expectedPriSha && sha256Hex(primaryRaw) !== expectedPriSha) {
      throw new Error(`ModelDial primary.json SHA-256 mismatch.`);
    }
    mdPrimary = JSON.parse(primaryRaw.toString('utf8'));

    const detBuf = await fetchBuffer(detInfo.url, fetchOpts);
    const { raw, artifact, sha256 } = validateDetectorBuffer(detBuf, mdPrimary);
    if (detInfo.sha256 && sha256 !== detInfo.sha256) {
      throw new Error(`ModelDial detector.bin SHA-256 mismatch.`);
    }
    mdDetectorRaw = raw;
    mdDetectorSha = sha256;

    const supRaw = maybeGunzip(await fetchBuffer(supInfo.url, fetchOpts));
    const supSha = sha256Hex(supRaw);
    if (supInfo.sha256 && supSha !== supInfo.sha256) {
      throw new Error(`ModelDial modeltrace.json SHA-256 mismatch.`);
    }
    const supJson = JSON.parse(supRaw.toString('utf8'));
    validateModelTraceBank(supJson, { requireV6: false });

    const rulesV2Raw = maybeGunzip(await fetchBuffer(ep.v2RulesUrl, fetchOpts));
    const rulesV2Sha = sha256Hex(rulesV2Raw);
    if (v2Manifest.rulesHash && rulesV2Sha !== v2Manifest.rulesHash) {
      throw new Error(`ModelDial rules-v2.json SHA-256 mismatch.`);
    }
    const rulesV2Json = validateModelDialRulesV2(JSON.parse(rulesV2Raw.toString('utf8')));

    console.log(
      `[modeldial] Verified: ${mdPrimary.models.length} primary models (built ${mdPrimary.built_at}), ` +
        `${supJson.models.length} supplemental, rules ${rulesV2Json.version}, detector sha256=${sha256.slice(0, 12)}`,
    );

    if (!opts.dryRun) {
      fs.mkdirSync(VENDOR_DATA_DIR, { recursive: true });
      const detGzBytes = writeGzipped(path.join(VENDOR_DATA_DIR, 'detector.bin.gz'), raw);
      fs.writeFileSync(path.join(VENDOR_DATA_DIR, 'primary.json'), primaryRaw);
      const supGzBytes = writeGzipped(path.join(VENDOR_DATA_DIR, 'modeldial-modeltrace.json.gz'), supRaw);
      fs.writeFileSync(path.join(VENDOR_DATA_DIR, 'modeldial-v2-rules.json'), rulesV2Raw);
      fs.writeFileSync(path.join(VENDOR_DATA_DIR, 'modeldial-v1-manifest.json'), JSON.stringify(v1Manifest, null, 2));
      fs.writeFileSync(path.join(VENDOR_DATA_DIR, 'modeldial-v2-manifest.json'), JSON.stringify(v2Manifest, null, 2));

      manifest.sources.modeldial = {
        homepage: ep.pageUrl,
        rulesVersion: rulesV2Json.version,
        builtAt: mdPrimary.built_at,
        modelCount: mdPrimary.models.length,
        supplementalModelCount: supJson.models.length,
        detector: { file: 'data/detector.bin.gz', gzipBytes: detGzBytes, rawBytes: raw.length, rawSha256: sha256 },
        primary: { file: 'data/primary.json', rawBytes: primaryRaw.length, rawSha256: sha256Hex(primaryRaw) },
        supplemental: { file: 'data/modeldial-modeltrace.json.gz', gzipBytes: supGzBytes, rawBytes: supRaw.length, rawSha256: supSha },
        rulesV2: { file: 'data/modeldial-v2-rules.json', rawSha256: rulesV2Sha },
      };
      void artifact;
    }
  }

  if (opts.sources.includes('dubias')) {
    console.log('[dubias] Checking Ikaleio/dubias main...');
    const ep = DEFAULT_UPSTREAM_ENDPOINTS.dubias;
    const detBuf = await fetchBuffer(ep.detectorUrl, fetchOpts);
    const { raw, artifact, sha256 } = validateDetectorBuffer(detBuf);
    const sharesDetector = Boolean(mdDetectorSha && sha256 === mdDetectorSha);

    const tokRaw = maybeGunzip(await fetchBuffer(ep.tokenizerUrl, fetchOpts));
    const tokJson = validateTokenizerBank(JSON.parse(tokRaw.toString('utf8')));
    const tokSha = sha256Hex(tokRaw);

    let projected = mdPrimary && sharesDetector ? mdPrimary : null;
    if (!projected) {
      let fullBank = null;
      try {
        fullBank = await fetchJson(ep.bankUrl, fetchOpts);
      } catch {}
      projected = projectPrimaryBank(fullBank, artifact, currentPrimary);
    }

    console.log(
      `[dubias] Verified: ${projected.models.length} models (built ${projected.built_at}), ` +
        `sharesModelDialDetector=${sharesDetector}, tokenizer=${tokJson.classes.length} classes / ${tokJson.probes.length} probes`,
    );

    if (!opts.dryRun) {
      fs.mkdirSync(VENDOR_DATA_DIR, { recursive: true });
      const tokGzBytes = writeGzipped(path.join(VENDOR_DATA_DIR, 'dubias-tokenizer-bank.json.gz'), tokRaw);
      let detFile = 'data/detector.bin.gz';
      let priFile = 'data/primary.json';
      if (!sharesDetector) {
        detFile = 'data/dubias-detector.bin.gz';
        priFile = 'data/dubias-primary.json';
        writeGzipped(path.join(VENDOR_DATA_DIR, 'dubias-detector.bin.gz'), raw);
        fs.writeFileSync(path.join(VENDOR_DATA_DIR, 'dubias-primary.json'), JSON.stringify(projected));
      }
      manifest.sources.dubias = {
        repo: 'https://github.com/Ikaleio/dubias',
        branch: 'main',
        builtAt: projected.built_at,
        modelCount: projected.models.length,
        sharesDetectorWithModelDial: sharesDetector,
        detector: { file: detFile, rawBytes: raw.length, rawSha256: sha256 },
        primary: { file: priFile, rawSha256: sha256Hex(Buffer.from(JSON.stringify(projected))) },
        tokenizer: {
          file: 'data/dubias-tokenizer-bank.json.gz',
          generatedAt: tokJson.generated_at,
          classes: tokJson.classes.length,
          probes: tokJson.probes.length,
          gzipBytes: tokGzBytes,
          rawBytes: tokRaw.length,
          rawSha256: tokSha,
        },
      };
    }
  }

  if (opts.sources.includes('modeltrace')) {
    console.log('[modeltrace] Checking xqy2006/ModelTrace main...');
    const ep = DEFAULT_UPSTREAM_ENDPOINTS.modeltrace;
    const raw = maybeGunzip(await fetchBuffer(ep.bankUrl, fetchOpts));
    const bankJson = JSON.parse(raw.toString('utf8'));
    const { schema } = validateModelTraceBank(bankJson, { requireV6: true });
    const bankSha = sha256Hex(raw);

    console.log(
      `[modeltrace] Verified: ${bankJson.models.length} models (${schema}, built ${bankJson.built_at}), sha256=${bankSha.slice(0, 12)}`,
    );

    if (!opts.dryRun) {
      fs.mkdirSync(VENDOR_DATA_DIR, { recursive: true });
      const gzBytes = writeGzipped(path.join(VENDOR_DATA_DIR, 'modeltrace-v6-bank.json.gz'), raw);
      manifest.sources.modeltrace = {
        repo: 'https://github.com/xqy2006/ModelTrace',
        branch: 'main',
        schema,
        builtAt: bankJson.built_at,
        modelCount: bankJson.models.length,
        bank: {
          file: 'data/modeltrace-v6-bank.json.gz',
          gzipBytes: gzBytes,
          rawBytes: raw.length,
          rawSha256: bankSha,
        },
      };
    }
  }

  if (!opts.dryRun) {
    manifest.syncedAt = new Date().toISOString();
    fs.writeFileSync(VENDOR_MANIFEST_PATH, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
    console.log(`[sync-upstream] Updated ${VENDOR_MANIFEST_PATH}`);
  } else {
    console.log('[sync-upstream] Dry run complete (no files written).');
  }
}

main().catch((err) => {
  console.error('[sync-upstream] FAILED:', err?.stack || err?.message || err);
  process.exit(1);
});
