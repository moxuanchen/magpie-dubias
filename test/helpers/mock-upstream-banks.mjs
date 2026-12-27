import http from 'node:http';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { gunzipSync, gzipSync } from 'node:zlib';
import { join } from 'node:path';

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

/**
 * Local mock upstream HTTP server matching `DEFAULT_UPSTREAM_ENDPOINTS` in `src/engines/updater.js`:
 *  - ModelDial HTML page with <meta> tags + v1/v2 asset-manifest + rules.json + detector.bin.gz + modeltrace.json.gz + primary.json
 *  - Dubias GitHub raw endpoints (shared_detector.bin, unified_bank.json, tokenizer_bank.json)
 *  - ModelTrace GitHub raw endpoint (unified_bank.json + provenance.json)
 *
 * Synthesizes a valid future model ("gpt-7.0-nova") in the ModelTrace v6 bank (preserving all
 * M=23 compiled tensor dimensions so dry-run validation succeeds cleanly) and supports toggling
 * corrupted JSON / SHA-256 mismatch to test atomic rollback.
 */
export async function createMockUpstreamBanks({
  pluginRoot,
  extraModelId = 'gpt-7.0-nova',
  corruptModelTrace = false,
  corruptDetector = false,
  badSha256Meta = false,
} = {}) {
  const vendorData = join(pluginRoot, 'vendor', 'data');

  const mtGz = readFileSync(join(vendorData, 'modeltrace-v6-bank.json.gz'));
  const mtJson = JSON.parse(gunzipSync(mtGz).toString('utf8'));

  // Replace slot 0 id with a brand-new future model id while keeping compiled M=23 tensors intact
  if (extraModelId && Array.isArray(mtJson.models) && mtJson.models.length > 0) {
    mtJson.models[0] = {
      ...mtJson.models[0],
      id: extraModelId,
      ...(mtJson.models[0].name !== undefined ? { name: extraModelId } : {}),
      ...(mtJson.models[0].display_name !== undefined ? { display_name: 'GPT-7.0 Nova (Synthetic)' } : {}),
      family: 'gpt',
    };
    if (Array.isArray(mtJson.v6_portable?.present_sources) && mtJson.v6_portable.present_sources.length > 0) {
      mtJson.v6_portable.present_sources[0] = extraModelId;
    }
    mtJson.built_at = '2027-01-15T00:00:00.000Z';
  }

  const mtUpdatedRaw = Buffer.from(JSON.stringify(mtJson), 'utf8');
  const mtUpdatedSha = sha256Hex(mtUpdatedRaw);

  const detectorRaw = gunzipSync(readFileSync(join(vendorData, 'detector.bin.gz')));
  const detectorSha = sha256Hex(detectorRaw);
  const detectorGz = readFileSync(join(vendorData, 'detector.bin.gz'));

  const primaryRaw = readFileSync(join(vendorData, 'primary.json'));
  const primarySha = sha256Hex(primaryRaw);

  const mdMtRaw = gunzipSync(readFileSync(join(vendorData, 'modeldial-modeltrace.json.gz')));
  const mdMtSha = sha256Hex(mdMtRaw);
  const mdMtGz = readFileSync(join(vendorData, 'modeldial-modeltrace.json.gz'));

  const rulesV2Raw = readFileSync(join(vendorData, 'modeldial-v2-rules.json'));
  const rulesV2Sha = sha256Hex(rulesV2Raw);

  const tokRaw = gunzipSync(readFileSync(join(vendorData, 'dubias-tokenizer-bank.json.gz')));

  const state = {
    corruptModelTrace,
    corruptDetector,
    badSha256Meta,
    hits: [],
  };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const p = url.pathname;
    state.hits.push(p);

    if (p === '/model-detector') {
      const detMetaSha = state.badSha256Meta ? '0'.repeat(64) : detectorSha;
      const mtMetaSha = state.badSha256Meta ? 'f'.repeat(64) : mdMtSha;
      const html = `<!doctype html><html><head>
        <meta name="fingerprint-detector-asset" content="/fingerprint-v1/data/detector.bin.gz" data-sha256="${detMetaSha}">
        <meta name="fingerprint-modeltrace-asset" content="/fingerprint-v1/data/modeltrace.json.gz" data-sha256="${mtMetaSha}">
      </head><body>mock modeldial</body></html>`;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(html);
    }

    if (p === '/fingerprint-v1/asset-manifest.json') {
      const manifest = {
        assets: {
          'data/detector.bin': { sha256: state.badSha256Meta ? '0'.repeat(64) : detectorSha },
          'data/primary.json': { sha256: primarySha },
          'data/modeltrace.json': { sha256: state.badSha256Meta ? 'f'.repeat(64) : mdMtSha },
        },
      };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(manifest));
    }

    if (p === '/fingerprint-v2/asset-manifest.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ rulesHash: rulesV2Sha }));
    }

    if (p === '/fingerprint-v2/rules.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(rulesV2Raw);
    }

    if (p === '/fingerprint-v1/data/detector.bin.gz' || p === '/dubias/shared_detector.bin') {
      const payload = state.corruptDetector
        ? Buffer.from('NOT-A-VALID-DETECTOR-BINARY')
        : (p.endsWith('.gz') ? detectorGz : detectorRaw);
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      return res.end(payload);
    }

    if (p === '/fingerprint-v1/data/primary.json' || p === '/dubias/unified_bank.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(primaryRaw);
    }

    if (p === '/fingerprint-v1/data/modeltrace.json.gz') {
      res.writeHead(200, { 'Content-Type': 'application/gzip' });
      return res.end(mdMtGz);
    }

    if (p === '/dubias/tokenizer_bank.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(tokRaw);
    }

    if (p === '/modeltrace/provenance.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(
        JSON.stringify({
          bank_sha256: state.badSha256Meta ? 'a'.repeat(64) : mtUpdatedSha,
          built_at: '2027-01-15T00:00:00.000Z',
        }),
      );
    }

    if (p === '/modeltrace/unified_bank.json') {
      if (state.corruptModelTrace) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end('{"broken_json": [');
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(mtUpdatedRaw);
    }

    if (p === '/modeltrace/unified_bank.json.gz') {
      const payload = state.corruptModelTrace ? Buffer.from('bad-gz') : gzipSync(mtUpdatedRaw);
      res.writeHead(200, { 'Content-Type': 'application/gzip' });
      return res.end(payload);
    }

    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('not found');
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const origin = `http://127.0.0.1:${port}`;

  return {
    server,
    port,
    origin,
    state,
    extraModelId,
    mtUpdatedSha,
    detectorSha,
    endpoints: {
      modeldial: {
        pageUrl: `${origin}/model-detector`,
        baseUrl: origin,
        v1ManifestUrl: `${origin}/fingerprint-v1/asset-manifest.json`,
        v2ManifestUrl: `${origin}/fingerprint-v2/asset-manifest.json`,
        v2RulesUrl: `${origin}/fingerprint-v2/rules.json`,
        primaryUrl: `${origin}/fingerprint-v1/data/primary.json`,
      },
      dubias: {
        detectorUrl: `${origin}/dubias/shared_detector.bin`,
        bankUrl: `${origin}/dubias/unified_bank.json`,
        tokenizerUrl: `${origin}/dubias/tokenizer_bank.json`,
      },
      modeltrace: {
        bankUrl: `${origin}/modeltrace/unified_bank.json`,
        provenanceUrl: `${origin}/modeltrace/provenance.json`,
      },
    },
    close: () => new Promise(resolve => server.close(() => resolve())),
  };
}
