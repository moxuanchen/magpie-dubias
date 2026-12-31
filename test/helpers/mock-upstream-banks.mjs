import http from 'node:http';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { join } from 'node:path';

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function patchDetectorBinary(rawBuf, { extraModelId, builtAt }) {
  const view = new DataView(rawBuf.buffer, rawBuf.byteOffset, rawBuf.byteLength);
  const headerLen = view.getUint32(0, true);
  const oldStart = Math.ceil((4 + headerLen) / 4) * 4;
  const headerJson = JSON.parse(rawBuf.subarray(4, 4 + headerLen).toString('utf8'));
  const floatTail = rawBuf.subarray(oldStart);

  if (extraModelId && Array.isArray(headerJson.model_ids) && headerJson.model_ids.length > 0) {
    headerJson.model_ids[0] = extraModelId;
  }
  if (extraModelId && Array.isArray(headerJson.calibration?.binding?.model_ids) && headerJson.calibration.binding.model_ids.length > 0) {
    headerJson.calibration.binding.model_ids[0] = extraModelId;
  }
  if (builtAt) {
    headerJson.bank_built_at = builtAt;
  }

  const newHeaderBytes = Buffer.from(JSON.stringify(headerJson), 'utf8');
  const newStart = Math.ceil((4 + newHeaderBytes.length) / 4) * 4;
  const out = Buffer.alloc(newStart + floatTail.length);
  out.writeUInt32LE(newHeaderBytes.length, 0);
  newHeaderBytes.copy(out, 4);
  floatTail.copy(out, newStart);
  return out;
}

/**
 * Local mock upstream HTTP server matching `DEFAULT_UPSTREAM_ENDPOINTS.dubias` in `src/engines/updater.js`:
 *  - /dubias/shared_detector.bin
 *  - /dubias/unified_bank.json
 *  - /dubias/tokenizer_bank.json
 *
 * Synthesizes a valid future model ("gpt-7.0-nova") inside Dubias's shared_detector.bin + primary metadata
 * (keeping all float tensors and response_counts intact) to verify atomic hot-reload and rollback.
 */
export async function createMockUpstreamBanks({
  pluginRoot,
  extraModelId = 'gpt-7.0-nova',
  corruptDetector = false,
} = {}) {
  const vendorData = join(pluginRoot, 'vendor', 'data');
  const builtAt = '2027-01-15T00:00:00.000Z';

  const baseDetectorRaw = gunzipSync(readFileSync(join(vendorData, 'detector.bin.gz')));
  const detectorRaw = patchDetectorBinary(baseDetectorRaw, { extraModelId, builtAt });
  const detectorSha = sha256Hex(detectorRaw);

  const primaryJson = JSON.parse(readFileSync(join(vendorData, 'primary.json'), 'utf8'));
  if (extraModelId && Array.isArray(primaryJson.models) && primaryJson.models.length > 0) {
    primaryJson.models[0] = {
      ...primaryJson.models[0],
      id: extraModelId,
      display_name: 'GPT-7.0 Nova (Synthetic)',
      family: 'gpt',
      family_name: 'GPT',
    };
  }
  primaryJson.built_at = builtAt;
  const primaryRaw = Buffer.from(JSON.stringify(primaryJson), 'utf8');

  const tokRaw = gunzipSync(readFileSync(join(vendorData, 'dubias-tokenizer-bank.json.gz')));

  const state = {
    corruptDetector,
    hits: [],
  };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const p = url.pathname;
    state.hits.push(p);

    if (p === '/dubias/shared_detector.bin') {
      const payload = state.corruptDetector
        ? Buffer.from('NOT-A-VALID-DETECTOR-BINARY')
        : detectorRaw;
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      return res.end(payload);
    }

    if (p === '/dubias/unified_bank.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(primaryRaw);
    }

    if (p === '/dubias/tokenizer_bank.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(tokRaw);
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
    detectorSha,
    endpoints: {
      dubias: {
        detectorUrl: `${origin}/dubias/shared_detector.bin`,
        bankUrl: `${origin}/dubias/unified_bank.json`,
        tokenizerUrl: `${origin}/dubias/tokenizer_bank.json`,
      },
    },
    close: () => new Promise(resolve => server.close(() => resolve())),
  };
}
