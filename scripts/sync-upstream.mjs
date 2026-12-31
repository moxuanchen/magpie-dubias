#!/usr/bin/env node
/**
 * Sync bundled Dubias fingerprint bank & manifest directly from upstream:
 *   Ikaleio/dubias (https://github.com/Ikaleio/dubias, branch main)
 *
 * Stages every download, verifies SHA-256 & binary/JSON schemas,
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
  projectPrimaryBank,
  sha256Hex,
  validateDetectorBuffer,
  validateTokenizerBank,
} from '../src/engines/updater.js';

function parseArgs(argv) {
  const args = { dryRun: false, proxyUrl: '' };
  for (let i = 2; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--dry-run' || a === '--check') args.dryRun = true;
    else if (a === '--proxy' && argv[i + 1]) args.proxyUrl = argv[++i];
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
    : { schema: 'magpie-dubias-vendor-v1', syncedAt: null, sources: {} };

  const currentPrimary = fs.existsSync(path.join(VENDOR_DATA_DIR, 'primary.json'))
    ? JSON.parse(fs.readFileSync(path.join(VENDOR_DATA_DIR, 'primary.json'), 'utf8'))
    : null;

  console.log('[dubias] Checking Ikaleio/dubias main...');
  const ep = DEFAULT_UPSTREAM_ENDPOINTS.dubias;
  const detBuf = await fetchBuffer(ep.detectorUrl, fetchOpts);
  const { raw, artifact, sha256 } = validateDetectorBuffer(detBuf);

  const tokRaw = maybeGunzip(await fetchBuffer(ep.tokenizerUrl, fetchOpts));
  const tokJson = validateTokenizerBank(JSON.parse(tokRaw.toString('utf8')));
  const tokSha = sha256Hex(tokRaw);

  let fullBank = null;
  try {
    fullBank = await fetchJson(ep.bankUrl, fetchOpts);
  } catch {}
  const projected = projectPrimaryBank(fullBank, artifact, currentPrimary);

  console.log(
    `[dubias] Verified: ${projected.models.length} models (built ${projected.built_at}), ` +
      `tokenizer=${tokJson.classes.length} classes / ${tokJson.probes.length} probes, sha256=${sha256.slice(0, 12)}`,
  );

  if (!opts.dryRun) {
    fs.mkdirSync(VENDOR_DATA_DIR, { recursive: true });
    writeGzipped(path.join(VENDOR_DATA_DIR, 'detector.bin.gz'), raw);
    const projectedStr = JSON.stringify(projected);
    fs.writeFileSync(path.join(VENDOR_DATA_DIR, 'primary.json'), projectedStr, 'utf8');
    const tokGzBytes = writeGzipped(path.join(VENDOR_DATA_DIR, 'dubias-tokenizer-bank.json.gz'), tokRaw);

    manifest.schema = 'magpie-dubias-vendor-v1';
    manifest.sources = {
      dubias: {
        repo: 'https://github.com/Ikaleio/dubias',
        branch: 'main',
        builtAt: projected.built_at,
        modelCount: projected.models.length,
        detector: { file: 'data/detector.bin.gz', rawBytes: raw.length, rawSha256: sha256 },
        primary: { file: 'data/primary.json', rawSha256: sha256Hex(Buffer.from(projectedStr)) },
        tokenizer: {
          file: 'data/dubias-tokenizer-bank.json.gz',
          generatedAt: tokJson.generated_at,
          classes: tokJson.classes.length,
          probes: tokJson.probes.length,
          gzipBytes: tokGzBytes,
          rawBytes: tokRaw.length,
          rawSha256: tokSha,
        },
      },
    };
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
