import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createGateway, ProbeError } from '../src/gateway.js';
import { createExternalClient } from '../src/external-client.js';
import { createScanner } from '../src/scanner.js';
import { createStore } from '../src/store.js';
import { createMagpieAliasSyncer } from '../src/magpie-alias.js';

function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new ProbeError('cancelled'));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new ProbeError('cancelled'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function makeIntegerSequence(count = 310, seed = 19) {
  const lowPool = [7, 14, 19, 27, 37, 42, 52, 64, 73, 83, 88, 95, 119, 128, 137, 146];
  const highPool = [204, 213, 231, 247, 268, 279, 289, 294, 305, 312, 319, 333, 341, 349];
  const nums = [];
  let x = (seed * 1103515245 + 12345) & 0x7fffffff;
  for (let i = 0; i < count; i++) {
    x = (x * 1103515245 + 12345) & 0x7fffffff;
    const pool = i % 2 === 0 ? lowPool : highPool;
    nums.push(pool[(x >>> 8) % pool.length]);
  }
  return nums.join(', ');
}

function splitIntoChunks(str, parts) {
  const size = Math.max(1, Math.ceil(str.length / parts));
  const out = [];
  for (let i = 0; i < str.length; i += size) {
    out.push(str.slice(i, i + size));
  }
  return out;
}

function readReqJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, data, headers = {}) {
  const payload = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    ...headers,
  });
  res.end(payload);
}

/**
 * Starts a local HTTP server that tracks active sockets so hung-socket tests
 * can tear down instantaneously without leaking open connections in Node or Bun.
 */
async function startTrackedServer(handler) {
  const sockets = new Set();
  const server = http.createServer(handler);
  server.on('connection', socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    server,
    port,
    addr: `127.0.0.1:${port}`,
    origin: `http://127.0.0.1:${port}`,
    baseUrl: `http://127.0.0.1:${port}/v1`,
    close: async () => {
      for (const s of sockets) {
        try {
          s.destroy();
        } catch {}
      }
      sockets.clear();
      server.closeAllConnections?.();
      await new Promise(resolve => server.close(() => resolve()));
    },
  };
}

function makeMagpieTarget({
  provider = 'codex',
  nativeId = 'acc-sse-1',
  user = 'alice@example.com',
  model = 'codex/gpt-6.3-astra',
  lowEffort = true,
} = {}) {
  return {
    accountId: 'a'.repeat(43),
    nativeId,
    pin: `${provider}/${nativeId}`,
    provider,
    providerName: 'ChatGPT',
    kind: 'account',
    user,
    plan: 'plus',
    displayLabel: user,
    label: user,
    safeLabel: user,
    enabled: true,
    models: [model],
    model,
    lowEffort: lowEffort ? new Set([model]) : new Set(),
  };
}

function createScannerTestEngines({ onScore } = {}) {
  const catalog = [
    {
      id: 'gpt-6.3-astra',
      displayName: 'gpt-6.3-astra',
      family: 'gpt',
      familyName: 'GPT',
      engines: ['DB'],
      engineIds: { dubias: 'gpt-6.3-astra' },
      mergedGroup: null,
      aliases: [],
    },
  ];
  const byId = new Map(catalog.map(c => [c.id, c]));
  const norm = raw => String(raw || '').trim().toLowerCase().replace(/^.*\//, '');

  return {
    getEngineStatus: () => ({
      ready: true,
      rerankReady: true,
      combinedVersion: 'streaming-qa-bank',
      engines: {
        dubias: { name: 'dubias', source: 'bundled', version: 'shared-detector-v2', modelCount: 89, rerankReady: true },
      },
      catalogSummary: { totalUniqueModels: catalog.length, families: ['gpt'] },
    }),
    getSupportedModels: () => catalog,
    normalizeModelId: norm,
    resolveExpectedModel: raw => {
      const id = norm(raw);
      const entry = byId.get(id);
      return {
        raw,
        normalized: id,
        expected: entry ? entry.id : null,
        supported: Boolean(entry),
        engines: entry ? entry.engines : [],
        engineIds: entry ? entry.engineIds : { dubias: null },
        mergedGroup: null,
        family: entry?.family ?? null,
        isLunaFamily: false,
      };
    },
    isModelSupported: raw => byId.has(norm(raw)),
    parseIntegers: text => {
      const matches = String(text ?? '').match(/\b\d+\b/g);
      return matches ? matches.map(Number) : [];
    },
    generateChallenges: async ({ engineMode = 'dubias', protocol = 'multilingual3' } = {}) => {
      const rounds = protocol === 'adaptive128' ? 1 : 3;
      const expectedCount = protocol === 'adaptive128' ? 128 : 300;
      return {
        challengeSetId: `qa-${engineMode}-${protocol}`,
        engineMode,
        protocol,
        prompts: Array.from({ length: rounds }, (_, i) => ({
          round: i + 1,
          id: `r${i + 1}`,
          language: ['en', 'zh', 'ja'][i] ?? 'en',
          expectedCount,
          range: [1, 355],
          minimumNumbers: 80,
          prompt: `ROUND_${i + 1}: Output ${expectedCount} integers between 1 and 355.`,
        })),
        followUpPrompt: null,
        instructions: 'Direct output.',
      };
    },
    scoreReplies: ({ replies, expectedModel, engineMode = 'dubias', protocol = 'multilingual3' }) => {
      onScore?.({ replies, expectedModel, engineMode, protocol });
      const exp = norm(expectedModel) || 'gpt-6.3-astra';
      const counts = (replies || []).map(r => (String(r.text ?? '').match(/\b\d+\b/g) || []).length);
      const validRounds = counts.filter(c => c >= 80).length;
      if (validRounds === 0) {
        return {
          engineMode,
          protocol,
          expected: exp,
          status: 'review',
          reason: 'insufficient_integers',
          summaryZh: `整数样本不足 (${counts.join('/')})`,
          needsFollowUp: false,
          rounds: (replies || []).map((r, i) => ({
            round: r.round ?? i + 1,
            expectedCount: r.expectedCount ?? 300,
            parsedCount: counts[i] ?? 0,
            minimumNumbers: 80,
            accepted: false,
          })),
          ensemble: {
            verdict: 'review',
            confidence: 'low',
            topModel: null,
            enginesRun: ['DB'],
            agreementRate: 0,
            summaryZh: `整数样本不足 (${counts.join('/')})`,
          },
        };
      }
      return {
        engineMode,
        protocol,
        expected: exp,
        status: 'match',
        reason: 'engines_match',
        summaryZh: `一致 · ${exp}`,
        needsFollowUp: false,
        rounds: (replies || []).map((r, i) => ({
          round: r.round ?? i + 1,
          expectedCount: r.expectedCount ?? 300,
          parsedCount: counts[i] ?? 0,
          minimumNumbers: 80,
          accepted: (counts[i] ?? 0) >= 80,
        })),
        dubias: { available: true, decision: 'scored', prediction: exp, probability: 0.94 },
        ensemble: {
          verdict: 'match',
          confidence: 'high',
          topModel: exp,
          enginesRun: ['DB'],
          agreementRate: null,
          summaryZh: `一致 · ${exp}`,
        },
      };
    },
  };
}

async function waitForScannerRun(scanner, runId, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const details = await scanner.dispatch({ op: 'details', runId, limit: 100 });
    if (details?.run && details.run.status !== 'running') {
      return details;
    }
    await delay(20);
  }
  throw new Error(`Timed out waiting for run ${runId}`);
}

// ============================================================================
// 1. gateway.js: SSE streaming + trace verification + HTTP 400 fallback ladder
// ============================================================================

test('gateway.js SSE streaming: chunked delta assembly, true ttftMs < latencyMs, usage extraction, routeVerified, and HTTP 400 fallback ladder', async () => {
  const fullText = makeIntegerSequence(128, 31);
  const textParts = splitIntoChunks(fullText, 5);
  const target = makeMagpieTarget();

  let seq = 200;
  const routes = [];
  const recordedBodies = [];
  let mode = 'sse';

  const srv = await startTrackedServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/v1/magpie/trace') {
      const after = Number(url.searchParams.get('after') || 0);
      return sendJson(res, 200, {
        object: 'list',
        pid: process.pid,
        seq,
        now: Date.now(),
        routes: routes.filter(r => r.seq > after),
      });
    }

    if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
      const body = await readReqJson(req);
      const pin = req.headers['x-magpie-account'] || '';
      const session = req.headers['x-magpie-session'] || '';
      recordedBodies.push({ mode, body, accept: req.headers.accept || '' });

      const recordTrace = (responseId, status = 200) => {
        const seatId = `codex:${target.nativeId}`;
        routes.push({
          seq: ++seq,
          id: `rt-${seq}`,
          time: new Date().toISOString(),
          session,
          model: body.model,
          asked: body.model,
          provider: 'codex',
          pinned: pin,
          done: true,
          status,
          ms: 190,
          ttft: 25,
          responseId: status === 200 ? responseId : undefined,
          order: [
            {
              id: seatId,
              provider: 'codex',
              kind: 'account',
              who: target.user,
              accountId: target.nativeId,
              model: body.model,
              plan: 'plus',
            },
          ],
          tries: [{ id: seatId, model: body.model, done: true, status, ms: 190, ttft: 25 }],
        });
      };

      if (mode === 'sse') {
        const responseId = `chatcmpl-sse-${randomUUID()}`;
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });

        await delay(20);
        // Chunk 1: id, model, first string delta (split mid-SSE-line across two writes to verify buffering!)
        const firstEvent = `data: ${JSON.stringify({
          id: responseId,
          object: 'chat.completion.chunk',
          model: 'gpt-6.3-astra-2026-12-01',
          choices: [{ index: 0, delta: { role: 'assistant', content: textParts[0] }, finish_reason: null }],
        })}\n\n`;
        const splitAt = Math.floor(firstEvent.length / 2);
        res.write(firstEvent.slice(0, splitAt));
        await delay(10);
        res.write(firstEvent.slice(splitAt));

        // Middle chunks spread across ~160ms so latencyMs is unmistakably > ttftMs
        for (let i = 1; i < textParts.length; i++) {
          await delay(40);
          // Test both string delta.content and array-part delta.content
          const contentVal = i === 2 ? [{ type: 'text', text: textParts[i] }] : textParts[i];
          res.write(
            `data: ${JSON.stringify({
              id: responseId,
              object: 'chat.completion.chunk',
              model: 'gpt-6.3-astra-2026-12-01',
              choices: [
                {
                  index: 0,
                  delta: { content: contentVal },
                  finish_reason: i === textParts.length - 1 ? 'stop' : null,
                },
              ],
            })}\n\n`,
          );
        }

        // Final usage-only chunk (OpenAI include_usage spec) + [DONE]
        await delay(20);
        res.write(
          `data: ${JSON.stringify({
            id: responseId,
            object: 'chat.completion.chunk',
            model: 'gpt-6.3-astra-2026-12-01',
            choices: [],
            usage: { prompt_tokens: 61, completion_tokens: 214, total_tokens: 275 },
          })}\n\n`,
        );
        res.write('data: [DONE]\n\n');
        recordTrace(responseId, 200);
        res.end();
        return;
      }

      if (mode === 'fallback_400') {
        if (body.stream_options !== undefined) {
          return sendJson(res, 400, { error: { message: 'Unsupported parameter: stream_options' } });
        }
        if (body.reasoning_effort !== undefined) {
          return sendJson(res, 400, { error: { message: 'Unsupported parameter: reasoning_effort' } });
        }
        if (body.stream === true) {
          return sendJson(res, 400, { error: { message: 'Unsupported parameter: stream' } });
        }
        const responseId = `chatcmpl-fallback-${randomUUID()}`;
        recordTrace(responseId, 200);
        return sendJson(res, 200, {
          id: responseId,
          object: 'chat.completion',
          model: 'gpt-6.3-astra',
          choices: [{ index: 0, message: { role: 'assistant', content: fullText }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 50, completion_tokens: 180, total_tokens: 230 },
        });
      }

      if (mode === 'tokenizer') {
        return sendJson(res, 200, {
          id: `chatcmpl-tok-${randomUUID()}`,
          model: 'gpt-6.3-astra',
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 17, completion_tokens: 1, total_tokens: 18 },
        });
      }
    }

    sendJson(res, 404, { error: 'not_found' });
  });

  try {
    const gw = createGateway({ url: srv.addr, secret: 's'.repeat(43) });

    // 1a. Full SSE streaming happy path + real-time onDelta callbacks
    const deltaSnapshots = [];
    const sseRes = await gw.probe(target, { prompt: 'Output 128 integers 1..355.' }, undefined, {
      onDelta: snap => deltaSnapshots.push(snap),
    });
    assert.ok(deltaSnapshots.length >= 1, 'SSE stream must invoke onDelta callback during streaming');
    assert.ok(deltaSnapshots[0].text.length > 0 && deltaSnapshots[0].parsedCount > 0, 'onDelta provides incremental text and parsedCount');
    assert.equal(sseRes.streamed, true);
    assert.equal(sseRes.truncatedStream, false);
    assert.equal(sseRes.text, fullText);
    assert.equal(sseRes.responseModel, 'gpt-6.3-astra-2026-12-01');
    assert.ok(sseRes.responseId?.startsWith('chatcmpl-sse-'));
    assert.equal(sseRes.promptTokens, 61);
    assert.equal(sseRes.completionTokens, 214);
    assert.equal(sseRes.totalTokens, 275);
    assert.ok(sseRes.tokensPerSec > 0);
    assert.equal(sseRes.usedLowEffort, true);
    assert.equal(sseRes.routeVerified, true, 'Trace route matching SSE responseId must verify routeVerified=true');
    assert.ok(
      sseRes.ttftMs > 0 && sseRes.ttftMs < sseRes.latencyMs,
      `Expected true ttftMs (${sseRes.ttftMs}) < latencyMs (${sseRes.latencyMs})`,
    );
    assert.equal(recordedBodies[0].body.stream, true);
    assert.deepEqual(recordedBodies[0].body.stream_options, { include_usage: true });
    assert.equal(recordedBodies[0].body.reasoning_effort, 'low');

    // 1b. HTTP 400 fallback ladder: drop stream_options -> drop reasoning_effort -> drop stream
    mode = 'fallback_400';
    const beforeCount = recordedBodies.length;
    const fbRes = await gw.probe(target, { prompt: 'Output 128 integers 1..355.' });
    const fbAttempts = recordedBodies.slice(beforeCount).map(r => r.body);
    assert.equal(fbAttempts.length, 4, 'Should step cleanly through all 4 ladder attempts');
    assert.equal(fbAttempts[0].stream, true);
    assert.ok(fbAttempts[0].stream_options);
    assert.equal(fbAttempts[0].reasoning_effort, 'low');

    assert.equal(fbAttempts[1].stream, true);
    assert.equal(fbAttempts[1].stream_options, undefined);
    assert.equal(fbAttempts[1].reasoning_effort, 'low');

    assert.equal(fbAttempts[2].stream, true);
    assert.equal(fbAttempts[2].stream_options, undefined);
    assert.equal(fbAttempts[2].reasoning_effort, undefined);

    assert.equal(fbAttempts[3].stream, false);
    assert.equal(fbAttempts[3].stream_options, undefined);
    assert.equal(fbAttempts[3].reasoning_effort, undefined);

    assert.equal(fbRes.streamed, false);
    assert.equal(fbRes.usedLowEffort, false);
    assert.equal(fbRes.text, fullText);
    assert.equal(fbRes.routeVerified, true);

    // 1c. probeTokenizer stays non-streaming (stream: false)
    mode = 'tokenizer';
    const tokBefore = recordedBodies.length;
    const tokRes = await gw.probeTokenizer(target, { prompt: 'Count baseline', maxTokens: 4 });
    assert.equal(recordedBodies[tokBefore].body.stream, false);
    assert.equal(tokRes.promptTokens, 17);
  } finally {
    await srv.close();
  }
});

// ============================================================================
// 2. Two-tier watchdog: hung socket, slow active SSE, mid-stream stall rescue
// ============================================================================

test('gateway.js two-tier watchdog: hung socket aborts at firstChunkTimeout, slow active stream succeeds past firstChunkTimeout, mid-stream stall rescues >= 80 ints', async () => {
  const target = makeMagpieTarget({ lowEffort: false });
  let scenario = 'hung_no_headers';
  const activeTimers = new Set();

  const schedule = (fn, ms) => {
    const t = setTimeout(() => {
      activeTimers.delete(t);
      fn();
    }, ms);
    activeTimers.add(t);
    return t;
  };

  const srv = await startTrackedServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/v1/magpie/trace') {
      return sendJson(res, 200, { object: 'list', pid: process.pid, seq: 1, now: Date.now(), routes: [] });
    }

    if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
      await readReqJson(req);

      if (scenario === 'hung_no_headers') {
        // Never write headers or bytes; hold open until client aborts.
        req.on('close', () => {
          try {
            res.destroy();
          } catch {}
        });
        return;
      }

      if (scenario === 'hung_after_headers') {
        // Headers arrive immediately, 0 body bytes follow.
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
        });
        res.flushHeaders?.();
        req.on('close', () => {
          try {
            res.destroy();
          } catch {}
        });
        return;
      }

      if (scenario === 'slow_active_stream') {
        const seqText = makeIntegerSequence(128, 7);
        const pieces = splitIntoChunks(seqText, 8);
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
        let idx = 0;
        const emitNext = () => {
          if (res.writableEnded || res.destroyed) return;
          if (idx < pieces.length) {
            res.write(
              `data: ${JSON.stringify({
                id: 'chatcmpl-slow-ok',
                model: 'gpt-6.3-astra',
                choices: [{ index: 0, delta: { content: pieces[idx] }, finish_reason: idx === pieces.length - 1 ? 'stop' : null }],
              })}\n\n`,
            );
            idx += 1;
            schedule(emitNext, 45);
          } else {
            res.write('data: [DONE]\n\n');
            res.end();
          }
        };
        schedule(emitNext, 30);
        return;
      }

      if (scenario === 'mid_stall_rescue') {
        // Emit 92 valid integers, then stall silently without [DONE] or closing.
        const partial = makeIntegerSequence(92, 41);
        const chunks = splitIntoChunks(partial, 3);
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
        for (let i = 0; i < chunks.length; i++) {
          if (res.destroyed) return;
          res.write(
            `data: ${JSON.stringify({
              id: 'chatcmpl-stall-rescue',
              model: 'gpt-6.3-astra',
              choices: [{ index: 0, delta: { content: chunks[i] }, finish_reason: null }],
            })}\n\n`,
          );
          await delay(20);
        }
        // Stall silently forever (until idleTimeout fires).
        req.on('close', () => {
          try {
            res.destroy();
          } catch {}
        });
        return;
      }

      if (scenario === 'mid_stall_too_short') {
        // Emit only 10 integers (< 80), then stall silently -> must throw timeout!
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
        res.write(
          `data: ${JSON.stringify({
            id: 'chatcmpl-stall-short',
            model: 'gpt-6.3-astra',
            choices: [{ index: 0, delta: { content: '12, 34, 56, 78, 90, 102, 145, 201, 234, 309' }, finish_reason: null }],
          })}\n\n`,
        );
        req.on('close', () => {
          try {
            res.destroy();
          } catch {}
        });
        return;
      }
    }

    sendJson(res, 404, { error: 'not_found' });
  });

  try {
    // (a1) Hung socket (0 bytes, no headers) aborts quickly at firstChunkTimeout (~140ms) instead of 5000ms
    const gwHung = createGateway({
      url: srv.addr,
      secret: 's'.repeat(43),
      firstChunkTimeout: 140,
      idleTimeout: 140,
      probeTimeout: 5_000,
    });
    scenario = 'hung_no_headers';
    const t0 = Date.now();
    await assert.rejects(
      () => gwHung.probe(target, { prompt: 'test hung socket' }),
      err => err instanceof ProbeError && err.code === 'timeout',
    );
    const hungElapsed = Date.now() - t0;
    assert.ok(hungElapsed < 1_500, `Hung socket should abort near firstChunkTimeout (140ms), took ${hungElapsed}ms`);

    // (a2) Headers sent immediately, 0 body bytes -> still aborts quickly at firstChunkTimeout
    scenario = 'hung_after_headers';
    const t1 = Date.now();
    await assert.rejects(
      () => gwHung.probe(target, { prompt: 'test hung body' }),
      err => err instanceof ProbeError && err.code === 'timeout',
    );
    const hungBodyElapsed = Date.now() - t1;
    assert.ok(
      hungBodyElapsed < 1_500,
      `Hung SSE body should abort near firstChunkTimeout (140ms), took ${hungBodyElapsed}ms`,
    );

    // (b) Slow actively-streaming server: chunks every 45ms across ~360ms (> firstChunkTimeout 180ms & idleTimeout 180ms)
    const gwSlow = createGateway({
      url: srv.addr,
      secret: 's'.repeat(43),
      firstChunkTimeout: 180,
      idleTimeout: 180,
      probeTimeout: 4_000,
    });
    scenario = 'slow_active_stream';
    const slowRes = await gwSlow.probe(target, { prompt: 'slow active stream' });
    assert.equal(slowRes.streamed, true);
    assert.equal(slowRes.truncatedStream, false);
    assert.equal((slowRes.text.match(/\b\d+\b/g) || []).length, 128);
    assert.ok(slowRes.latencyMs >= 240, `Active stream should span > firstChunkTimeout, got ${slowRes.latencyMs}ms`);
    assert.ok(slowRes.ttftMs < slowRes.latencyMs, `ttftMs (${slowRes.ttftMs}) should be < latencyMs (${slowRes.latencyMs})`);

    // (c1) Mid-stream stall after >= 80 valid integers -> rescues partial sequence cleanly!
    const gwStall = createGateway({
      url: srv.addr,
      secret: 's'.repeat(43),
      firstChunkTimeout: 400,
      idleTimeout: 180,
      probeTimeout: 5_000,
    });
    scenario = 'mid_stall_rescue';
    const t2 = Date.now();
    const rescued = await gwStall.probe(target, { prompt: 'mid stream stall rescue' });
    const rescueElapsed = Date.now() - t2;
    assert.equal(rescued.streamed, true);
    assert.equal(rescued.truncatedStream, true);
    assert.equal((rescued.text.match(/\b\d+\b/g) || []).length, 92);
    assert.ok(rescueElapsed < 1_800, `Mid-stream rescue should fire at idleTimeout, took ${rescueElapsed}ms`);

    // (c2) Mid-stream stall after only 10 integers (< 80) -> throws ProbeError('timeout')
    scenario = 'mid_stall_too_short';
    await assert.rejects(
      () => gwStall.probe(target, { prompt: 'mid stream stall short' }),
      err => err instanceof ProbeError && err.code === 'timeout',
    );
  } finally {
    for (const t of activeTimers) clearTimeout(t);
    activeTimers.clear();
    await srv.close();
  }
});

// ============================================================================
// 3. external-client.js: SSE on ALL 3 protocols + JSON fallback + lowEffort 400 + watchdog
// ============================================================================

test('external-client.js: SSE streaming on openai_chat, openai_responses, anthropic_messages + JSON fallback + lowEffort HTTP 400 fallback + watchdog', async () => {
  const fullText = makeIntegerSequence(128, 53);
  const parts = splitIntoChunks(fullText, 4);
  const apiKey = 'sk-ext-streaming-test-key-123456';
  const recorded = [];
  let behavior = 'sse';

  const srv = await startTrackedServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const body = await readReqJson(req);
    recorded.push({ path: url.pathname, behavior, body, headers: { ...req.headers } });

    if (behavior === 'hung') {
      req.on('close', () => {
        try {
          res.destroy();
        } catch {}
      });
      return;
    }

    if (behavior === 'mid_stall_rescue' && url.pathname === '/v1/chat/completions') {
      const partial = makeIntegerSequence(88, 61);
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      res.write(
        `data: ${JSON.stringify({
          id: 'chatcmpl-ext-rescue',
          model: body.model,
          choices: [{ index: 0, delta: { content: partial }, finish_reason: null }],
        })}\n\n`,
      );
      req.on('close', () => {
        try {
          res.destroy();
        } catch {}
      });
      return;
    }

    if (url.pathname === '/v1/chat/completions') {
      if (behavior === 'reject_low_effort' && body.reasoning_effort !== undefined) {
        return sendJson(res, 400, { error: { message: 'Unrecognized field: reasoning_effort' } });
      }
      if (behavior === 'json_fallback') {
        return sendJson(res, 200, {
          id: 'chatcmpl-ext-json',
          model: body.model,
          choices: [{ index: 0, message: { role: 'assistant', content: fullText }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 41, completion_tokens: 162, total_tokens: 203 },
        });
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      for (let i = 0; i < parts.length; i++) {
        await delay(i === 0 ? 15 : 40);
        res.write(
          `data: ${JSON.stringify({
            id: 'chatcmpl-ext-sse',
            model: 'gpt-6.3-astra',
            choices: [{ index: 0, delta: { content: parts[i] }, finish_reason: i === parts.length - 1 ? 'stop' : null }],
          })}\n\n`,
        );
      }
      res.write(
        `data: ${JSON.stringify({
          id: 'chatcmpl-ext-sse',
          model: 'gpt-6.3-astra',
          choices: [],
          usage: { prompt_tokens: 48, completion_tokens: 196, total_tokens: 244 },
        })}\n\n`,
      );
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    if (url.pathname === '/v1/responses') {
      if (behavior === 'reject_low_effort' && body.reasoning !== undefined) {
        return sendJson(res, 400, { error: { message: 'Unsupported parameter: reasoning' } });
      }
      if (behavior === 'json_fallback') {
        return sendJson(res, 200, {
          id: 'resp_ext_json',
          object: 'response',
          status: 'completed',
          model: body.model,
          output_text: fullText,
          usage: { input_tokens: 39, output_tokens: 158, total_tokens: 197 },
        });
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      for (let i = 0; i < parts.length; i++) {
        await delay(i === 0 ? 15 : 40);
        res.write(
          `event: response.output_text.delta\ndata: ${JSON.stringify({
            type: 'response.output_text.delta',
            delta: parts[i],
          })}\n\n`,
        );
      }
      await delay(15);
      res.write(
        `event: response.completed\ndata: ${JSON.stringify({
          type: 'response.completed',
          response: {
            id: 'resp_ext_sse',
            model: 'gpt-6.3-astra',
            output_text: fullText,
            usage: { input_tokens: 44, output_tokens: 188, total_tokens: 232 },
          },
        })}\n\n`,
      );
      res.end();
      return;
    }

    if (url.pathname === '/v1/messages') {
      if (behavior === 'reject_stream' && body.stream === true) {
        return sendJson(res, 400, { error: { message: 'stream is not supported on this relay' } });
      }
      if (behavior === 'json_fallback' || behavior === 'reject_stream') {
        return sendJson(res, 200, {
          id: 'msg_ext_json',
          type: 'message',
          role: 'assistant',
          model: body.model,
          content: [{ type: 'text', text: fullText }],
          usage: { input_tokens: 55, output_tokens: 171 },
        });
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      res.write(
        `event: message_start\ndata: ${JSON.stringify({
          type: 'message_start',
          message: {
            id: 'msg_ext_sse',
            type: 'message',
            role: 'assistant',
            model: 'claude-opus-5-5',
            usage: { input_tokens: 53 },
          },
        })}\n\n`,
      );
      for (let i = 0; i < parts.length; i++) {
        await delay(i === 0 ? 15 : 40);
        res.write(
          `event: content_block_delta\ndata: ${JSON.stringify({
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'text_delta', text: parts[i] },
          })}\n\n`,
        );
      }
      await delay(15);
      res.write(
        `event: message_delta\ndata: ${JSON.stringify({
          type: 'message_delta',
          delta: { stop_reason: 'end_turn' },
          usage: { output_tokens: 184 },
        })}\n\n`,
      );
      res.write(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
      res.end();
      return;
    }

    sendJson(res, 404, { error: { message: 'not_found' } });
  });

  try {
    const client = createExternalClient({
      timeout: 5_000,
      firstChunkTimeout: 300,
      idleTimeout: 200,
    });

    // 3a. OpenAI Chat SSE
    behavior = 'sse';
    const chatSse = await client.probe({
      baseUrl: srv.baseUrl,
      apiKey,
      protocol: 'openai_chat',
      model: 'gpt-6.3-astra',
      prompt: 'Output 128 ints',
    });
    assert.equal(chatSse.streamed, true);
    assert.equal(chatSse.detectedProtocol, 'openai_chat');
    assert.equal(chatSse.text, fullText);
    assert.equal(chatSse.responseId, 'chatcmpl-ext-sse');
    assert.equal(chatSse.responseModel, 'gpt-6.3-astra');
    assert.equal(chatSse.promptTokens, 48);
    assert.equal(chatSse.completionTokens, 196);
    assert.equal(chatSse.totalTokens, 244);
    assert.equal(chatSse.usedLowEffort, true);
    assert.ok(chatSse.ttftMs < chatSse.latencyMs, `chatSse ttftMs (${chatSse.ttftMs}) < latencyMs (${chatSse.latencyMs})`);

    // 3b. OpenAI Responses SSE
    const respSse = await client.probe({
      baseUrl: srv.baseUrl,
      apiKey,
      protocol: 'openai_responses',
      model: 'gpt-6.3-astra',
      prompt: 'Output 128 ints',
    });
    assert.equal(respSse.streamed, true);
    assert.equal(respSse.detectedProtocol, 'openai_responses');
    assert.equal(respSse.text, fullText);
    assert.equal(respSse.responseId, 'resp_ext_sse');
    assert.equal(respSse.responseModel, 'gpt-6.3-astra');
    assert.equal(respSse.promptTokens, 44);
    assert.equal(respSse.completionTokens, 188);
    assert.equal(respSse.totalTokens, 232);
    assert.equal(respSse.usedLowEffort, true);
    assert.ok(respSse.ttftMs < respSse.latencyMs, `respSse ttftMs (${respSse.ttftMs}) < latencyMs (${respSse.latencyMs})`);

    // 3c. Anthropic Messages SSE
    const anthSse = await client.probe({
      baseUrl: srv.baseUrl,
      apiKey,
      protocol: 'anthropic_messages',
      model: 'claude-opus-5-5',
      prompt: 'Output 128 ints',
    });
    assert.equal(anthSse.streamed, true);
    assert.equal(anthSse.detectedProtocol, 'anthropic_messages');
    assert.equal(anthSse.text, fullText);
    assert.equal(anthSse.responseId, 'msg_ext_sse');
    assert.equal(anthSse.responseModel, 'claude-opus-5-5');
    assert.equal(anthSse.promptTokens, 53);
    assert.equal(anthSse.completionTokens, 184);
    assert.equal(anthSse.totalTokens, 237);
    assert.ok(anthSse.ttftMs < anthSse.latencyMs, `anthSse ttftMs (${anthSse.ttftMs}) < latencyMs (${anthSse.latencyMs})`);

    // 3d. Seamless JSON non-streaming fallback across ALL 3 protocols (client sends stream: true, relay returns JSON)
    behavior = 'json_fallback';
    for (const [proto, model] of [
      ['openai_chat', 'gpt-6.3-astra'],
      ['openai_responses', 'gpt-6.3-astra'],
      ['anthropic_messages', 'claude-opus-5-5'],
    ]) {
      const resJson = await client.probe({
        baseUrl: srv.baseUrl,
        apiKey,
        protocol: proto,
        model,
        prompt: 'Output 128 ints',
      });
      assert.equal(resJson.streamed, false, `${proto} JSON fallback should set streamed=false`);
      assert.equal(resJson.text, fullText);
      assert.ok(resJson.promptTokens > 0 && resJson.completionTokens > 0);
    }

    // 3e. lowEffort HTTP 400 fallback on openai_chat & openai_responses + stream 400 fallback on anthropic_messages
    behavior = 'reject_low_effort';
    const chatStartIdx = recorded.length;
    const chatFb = await client.probe({
      baseUrl: srv.baseUrl,
      apiKey,
      protocol: 'openai_chat',
      model: 'gpt-6.3-astra',
      prompt: 'Output 128 ints',
    });
    const chatReqs = recorded.slice(chatStartIdx).map(r => r.body);
    assert.equal(chatReqs.length, 2);
    assert.equal(chatReqs[0].reasoning_effort, 'low');
    assert.equal(chatReqs[1].reasoning_effort, undefined);
    assert.equal(chatReqs[1].stream, true, 'Should keep SSE streaming after dropping reasoning_effort');
    assert.equal(chatFb.usedLowEffort, false);
    assert.equal(chatFb.streamed, true);

    const respStartIdx = recorded.length;
    const respFb = await client.probe({
      baseUrl: srv.baseUrl,
      apiKey,
      protocol: 'openai_responses',
      model: 'gpt-6.3-astra',
      prompt: 'Output 128 ints',
    });
    const respReqs = recorded.slice(respStartIdx).map(r => r.body);
    assert.equal(respReqs.length, 2);
    assert.deepEqual(respReqs[0].reasoning, { effort: 'low' });
    assert.equal(respReqs[1].reasoning, undefined);
    assert.equal(respReqs[1].stream, true);
    assert.equal(respFb.usedLowEffort, false);
    assert.equal(respFb.streamed, true);

    behavior = 'reject_stream';
    const anthStartIdx = recorded.length;
    const anthFb = await client.probe({
      baseUrl: srv.baseUrl,
      apiKey,
      protocol: 'anthropic_messages',
      model: 'claude-opus-5-5',
      prompt: 'Output 128 ints',
    });
    const anthReqs = recorded.slice(anthStartIdx).map(r => r.body);
    assert.equal(anthReqs.length, 2);
    assert.equal(anthReqs[0].stream, true);
    assert.equal(anthReqs[1].stream, undefined);
    assert.equal(anthFb.streamed, false);

    // 3f. External client two-tier watchdog: hung socket aborts quickly + mid-stream stall rescues >= 80 ints
    const fastClient = createExternalClient({
      timeout: 5_000,
      firstChunkTimeout: 140,
      idleTimeout: 160,
    });
    behavior = 'hung';
    const tHung = Date.now();
    await assert.rejects(
      () =>
        fastClient.probe({
          baseUrl: srv.baseUrl,
          apiKey,
          protocol: 'openai_chat',
          model: 'gpt-6.3-astra',
          prompt: 'hung external',
        }),
      err => err instanceof ProbeError && err.code === 'timeout',
    );
    assert.ok(Date.now() - tHung < 1_500, 'External hung socket must abort near firstChunkTimeout');

    behavior = 'mid_stall_rescue';
    const extRescue = await fastClient.probe({
      baseUrl: srv.baseUrl,
      apiKey,
      protocol: 'openai_chat',
      model: 'gpt-6.3-astra',
      prompt: 'stall external rescue',
    });
    assert.equal(extRescue.streamed, true);
    assert.equal(extRescue.truncatedStream, true);
    assert.equal((extRescue.text.match(/\b\d+\b/g) || []).length, 88);
  } finally {
    await srv.close();
  }
});

// ============================================================================
// 4. scanner.js: Per-round automatic retry (timeout, short reply, NO retry on 429)
// ============================================================================

test('scanner.js per-round retry: retries timeout & short-int replies cleanly, NEVER retries 429 rate_limited and triggers immediate skipped', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'magpie-dubias-retry-'));
  const targetAccount = makeMagpieTarget();

  try {
    // 4a. Round 2 times out on attempt 1, succeeds on attempt 2 -> 3/3 valid rounds!
    {
      const store = createStore(join(dataDir, 'retry-timeout.sqlite'));
      const attemptsByRound = new Map();
      let scoredReplies = null;
      const engines = createScannerTestEngines({
        onScore: ({ replies }) => {
          scoredReplies = replies;
        },
      });
      const fakeGateway = {
        canManage: false,
        ping: async () => ({ reachable: true, url: 'http://127.0.0.1:3425', pid: process.pid, error: null }),
        accounts: async () => [targetAccount],
        quotas: async () => [],
        probe: async (_target, challenge) => {
          const r = challenge.round;
          const attempt = (attemptsByRound.get(r) ?? 0) + 1;
          attemptsByRound.set(r, attempt);
          if (r === 2 && attempt === 1) {
            throw new ProbeError('timeout');
          }
          return {
            text: makeIntegerSequence(310, 10 + r),
            responseId: `resp-r${r}-a${attempt}`,
            responseModel: 'gpt-6.3-astra',
            httpStatus: 200,
            latencyMs: 90,
            ttftMs: 25,
            promptTokens: 50,
            completionTokens: 320,
            totalTokens: 370,
            routeVerified: true,
            usedLowEffort: true,
          };
        },
      };
      const scanner = createScanner({
        gateway: fakeGateway,
        externalClient: createExternalClient(),
        store,
        engines,
        aliasSyncer: createMagpieAliasSyncer({ binPath: null }),
        dataDir,
        maxRoundRetries: 1,
        retryDelayMs: 5,
        roundStaggerMs: 0,
        sleep: async () => {},
      });

      try {
        const started = await scanner.dispatch({
          op: 'start',
          provider: 'codex',
          models: ['codex/gpt-6.3-astra'],
          engineMode: 'dubias',
          protocol: 'multilingual3',
        });
        const det = await waitForScannerRun(scanner, started.runId);
        const row = det.rows[0];
        assert.equal(row.status, 'match');
        assert.equal(attemptsByRound.get(1), 1);
        assert.equal(attemptsByRound.get(2), 2);
        assert.equal(attemptsByRound.get(3), 1);
        assert.equal(row.evidence.partialRounds, undefined);
        assert.deepEqual(
          row.evidence.rounds.map(r => r.round),
          [1, 2, 3],
        );
        assert.equal(row.evidence.rounds[1].attempts, 2);
        assert.equal(row.evidence.rounds[1].retried, true);
        assert.equal(scoredReplies.length, 3);
      } finally {
        scanner.stop();
        store.close();
      }
    }

    // 4b. Round 2 returns only 6 integers on attempt 1, 310 integers on attempt 2 -> retried & 3/3 valid!
    {
      const store = createStore(join(dataDir, 'retry-short.sqlite'));
      const attemptsByRound = new Map();
      const engines = createScannerTestEngines();
      const fakeGateway = {
        canManage: false,
        ping: async () => ({ reachable: true, url: 'http://127.0.0.1:3425', pid: process.pid, error: null }),
        accounts: async () => [targetAccount],
        quotas: async () => [],
        probe: async (_target, challenge) => {
          const r = challenge.round;
          const attempt = (attemptsByRound.get(r) ?? 0) + 1;
          attemptsByRound.set(r, attempt);
          const text = r === 2 && attempt === 1 ? '11, 29, 48, 102, 219, 305' : makeIntegerSequence(310, 20 + r);
          return {
            text,
            responseId: `resp-short-r${r}-a${attempt}`,
            responseModel: 'gpt-6.3-astra',
            httpStatus: 200,
            latencyMs: 80,
            ttftMs: 20,
            promptTokens: 45,
            completionTokens: 315,
            totalTokens: 360,
            routeVerified: true,
            usedLowEffort: true,
          };
        },
      };
      const scanner = createScanner({
        gateway: fakeGateway,
        externalClient: createExternalClient(),
        store,
        engines,
        aliasSyncer: createMagpieAliasSyncer({ binPath: null }),
        dataDir,
        maxRoundRetries: 1,
        retryDelayMs: 5,
        roundStaggerMs: 0,
        sleep: async () => {},
      });

      try {
        const started = await scanner.dispatch({
          op: 'start',
          provider: 'codex',
          models: ['codex/gpt-6.3-astra'],
          engineMode: 'dubias',
          protocol: 'multilingual3',
        });
        const det = await waitForScannerRun(scanner, started.runId);
        const row = det.rows[0];
        assert.equal(row.status, 'match');
        assert.equal(attemptsByRound.get(2), 2);
        assert.equal(row.evidence.partialRounds, undefined);
        assert.equal(row.evidence.rounds.length, 3);
        assert.equal(row.evidence.rounds[1].parsedCount, 310);
        assert.equal(row.evidence.rounds[1].attempts, 2);
        assert.equal(row.evidence.rounds[1].retried, true);
      } finally {
        scanner.stop();
        store.close();
      }
    }

    // 4c. 429 rate_limited is NEVER retried & immediately aborts sibling rounds -> skipped!
    {
      const store = createStore(join(dataDir, 'no-retry-429.sqlite'));
      let round1Calls = 0;
      let siblingAborted = false;
      const engines = createScannerTestEngines();
      const fakeGateway = {
        canManage: false,
        ping: async () => ({ reachable: true, url: 'http://127.0.0.1:3425', pid: process.pid, error: null }),
        accounts: async () => [targetAccount],
        quotas: async () => [],
        probe: async (_target, challenge, signal) => {
          if (challenge.round === 1) {
            round1Calls += 1;
            await delay(10, signal);
            throw new ProbeError('rate_limited', 429, 2_000, 'Too Many Requests');
          }
          // Sibling round stays open waiting on abort signal
          try {
            await delay(500, signal);
          } catch (err) {
            if (err?.code === 'cancelled') siblingAborted = true;
            throw err;
          }
          return {
            text: makeIntegerSequence(310, 99),
            responseId: 'late-sibling',
            responseModel: 'gpt-6.3-astra',
            httpStatus: 200,
            latencyMs: 500,
            ttftMs: 500,
            routeVerified: true,
          };
        },
      };
      const scanner = createScanner({
        gateway: fakeGateway,
        externalClient: createExternalClient(),
        store,
        engines,
        aliasSyncer: createMagpieAliasSyncer({ binPath: null }),
        dataDir,
        maxRoundRetries: 1,
        retryDelayMs: 5,
        roundConcurrency: 2,
        roundStaggerMs: 0,
        sleep: async () => {},
      });

      try {
        const started = await scanner.dispatch({
          op: 'start',
          provider: 'codex',
          models: ['codex/gpt-6.3-astra'],
          engineMode: 'dubias',
          protocol: 'multilingual3',
        });
        const det = await waitForScannerRun(scanner, started.runId);
        const row = det.rows[0];
        assert.equal(round1Calls, 1, '429 rate_limited must NEVER be retried');
        assert.equal(siblingAborted, true, '429 with 0 valid rounds should abort in-flight sibling round');
        assert.equal(row.status, 'skipped');
        assert.equal(row.reason, 'rate_limited');
      } finally {
        scanner.stop();
        store.close();
      }
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 5. scanner.js: Concurrent rounds (peakInFlight >= 2) & deterministic [1, 2, 3] order
// ============================================================================

test('scanner.js concurrent rounds: 3-round dubias runs in parallel (peakInFlight >= 2) and keeps roundTelemetry ordered [1, 2, 3]', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'magpie-dubias-conc-'));
  const targetAccount = makeMagpieTarget();

  try {
    // 5a. Magpie source (default roundConcurrency = 2) with dubias 3-round
    {
      const store = createStore(join(dataDir, 'conc-magpie.sqlite'));
      let inFlight = 0;
      let peakInFlight = 0;
      const finishOrder = [];
      let scoredOrder = null;
      const engines = createScannerTestEngines({
        onScore: ({ replies }) => {
          scoredOrder = replies.map(r => r.round);
        },
      });
      const delaysByRound = { 1: 140, 2: 50, 3: 20 };

      const fakeGateway = {
        canManage: false,
        ping: async () => ({ reachable: true, url: 'http://127.0.0.1:3425', pid: process.pid, error: null }),
        accounts: async () => [targetAccount],
        quotas: async () => [],
        probe: async (_target, challenge, signal) => {
          inFlight += 1;
          peakInFlight = Math.max(peakInFlight, inFlight);
          try {
            await delay(delaysByRound[challenge.round] ?? 40, signal);
            finishOrder.push(challenge.round);
            return {
              text: makeIntegerSequence(310, 30 + challenge.round),
              responseId: `conc-r${challenge.round}`,
              responseModel: 'gpt-6.3-astra',
              httpStatus: 200,
              latencyMs: delaysByRound[challenge.round],
              ttftMs: 15,
              promptTokens: 50,
              completionTokens: 310,
              totalTokens: 360,
              routeVerified: true,
            };
          } finally {
            inFlight -= 1;
          }
        },
      };

      const scanner = createScanner({
        gateway: fakeGateway,
        externalClient: createExternalClient(),
        store,
        engines,
        aliasSyncer: createMagpieAliasSyncer({ binPath: null }),
        dataDir,
        roundStaggerMs: 0,
        sleep: async () => {},
      });

      try {
        const started = await scanner.dispatch({
          op: 'start',
          provider: 'codex',
          models: ['codex/gpt-6.3-astra'],
          engineMode: 'dubias',
          protocol: 'multilingual3',
        });
        const det = await waitForScannerRun(scanner, started.runId);
        const row = det.rows[0];
        assert.equal(row.status, 'match');
        assert.ok(peakInFlight >= 2, `Expected Magpie 3-round peakInFlight >= 2, got ${peakInFlight}`);
        assert.notDeepEqual(finishOrder, [1, 2, 3], `Expected out-of-order completion to prove sorting, got ${finishOrder}`);
        assert.deepEqual(scoredOrder, [1, 2, 3], 'Replies passed to scoreReplies must be sorted [1, 2, 3]');
        assert.deepEqual(
          row.evidence.rounds.map(r => r.round),
          [1, 2, 3],
          'roundTelemetry must be sorted [1, 2, 3]',
        );
      } finally {
        scanner.stop();
        store.close();
      }
    }

    // 5b. External source (default roundConcurrency = 3) with dubias 3-round
    {
      const store = createStore(join(dataDir, 'conc-ext.sqlite'));
      let inFlight = 0;
      let peakInFlight = 0;
      const engines = createScannerTestEngines();
      const delaysByRound = { 1: 130, 2: 80, 3: 25 };

      const fakeExternal = {
        normalizeBaseUrl: u => u,
        probe: async ({ prompt, signal }) => {
          const match = /ROUND_(\d+)/.exec(prompt);
          const round = match ? Number(match[1]) : 1;
          inFlight += 1;
          peakInFlight = Math.max(peakInFlight, inFlight);
          try {
            await delay(delaysByRound[round] ?? 40, signal);
            return {
              text: makeIntegerSequence(310, 40 + round),
              responseModel: 'gpt-6.3-astra',
              responseId: `ext-conc-r${round}`,
              promptTokens: 45,
              completionTokens: 310,
              totalTokens: 355,
              detectedProtocol: 'openai_chat',
              httpStatus: 200,
              ttftMs: 12,
              latencyMs: delaysByRound[round],
              tokensPerSec: 100,
              modelNameMismatch: false,
            };
          } finally {
            inFlight -= 1;
          }
        },
      };

      const scanner = createScanner({
        gateway: { canManage: false, ping: async () => ({ reachable: false, url: 'http://127.0.0.1:3425', pid: null, error: 'down' }) },
        externalClient: fakeExternal,
        store,
        engines,
        aliasSyncer: createMagpieAliasSyncer({ binPath: null }),
        dataDir,
        roundStaggerMs: 0,
        sleep: async () => {},
      });

      try {
        const started = await scanner.dispatch({
          op: 'startExternal',
          engineMode: 'dubias',
          protocol: 'multilingual3',
          targets: [
            {
              name: 'Parallel Relay',
              baseUrl: 'http://127.0.0.1:19999/v1',
              protocol: 'openai_chat',
              models: ['gpt-6.3-astra'],
            },
          ],
        });
        const det = await waitForScannerRun(scanner, started.runId);
        const row = det.rows[0];
        assert.equal(row.status, 'match');
        assert.equal(peakInFlight, 3, `Expected external 3-round peakInFlight === 3, got ${peakInFlight}`);
        assert.deepEqual(
          row.evidence.rounds.map(r => r.round),
          [1, 2, 3],
        );
      } finally {
        scanner.stop();
        store.close();
      }
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 6. scanner.js: Graceful partial-round scoring (NEVER discard valid rounds!)
// ============================================================================

test('scanner.js graceful partial-round scoring: Round 1 & 2 succeed (310 ints), Round 3 times out on both attempts -> scored cleanly with partialRounds & 2/3 轮有效', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'magpie-dubias-partial-'));
  const targetAccount = makeMagpieTarget();

  try {
    // 6a. Real HTTP SSE Gateway + Scanner E2E: Rounds 1 & 2 stream 310 ints, Round 3 hangs on both attempts -> 2/3 轮有效!
    {
      let seq = 300;
      const routes = [];
      let round3Attempts = 0;

      const srv = await startTrackedServer(async (req, res) => {
        const url = new URL(req.url, 'http://127.0.0.1');
        if (req.method === 'GET' && url.pathname === '/v1/magpie/accounts') {
          return sendJson(res, 200, {
            data: [
              {
                provider: 'codex',
                providerName: 'ChatGPT',
                id: targetAccount.nativeId,
                pin: targetAccount.pin,
                kind: 'account',
                user: targetAccount.user,
                plan: 'plus',
                on: true,
                models: [{ id: 'codex/gpt-6.3-astra', reasoning_levels: ['low'] }],
              },
            ],
          });
        }
        if (req.method === 'GET' && url.pathname === '/v1/magpie/quotas') {
          return sendJson(res, 200, { data: [] });
        }
        if (req.method === 'GET' && url.pathname === '/v1/magpie/trace') {
          const after = Number(url.searchParams.get('after') || 0);
          return sendJson(res, 200, {
            object: 'list',
            pid: process.pid,
            seq,
            now: Date.now(),
            routes: routes.filter(r => r.seq > after),
          });
        }
        if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
          const body = await readReqJson(req);
          const prompt = body.messages?.[0]?.content || '';
          const pin = req.headers['x-magpie-account'] || '';
          const session = req.headers['x-magpie-session'] || '';

          if (prompt.includes('ROUND_3')) {
            round3Attempts += 1;
            // Hang socket so gateway firstChunkTimeout aborts both attempts!
            req.on('close', () => {
              try {
                res.destroy();
              } catch {}
            });
            return;
          }

          const roundNum = prompt.includes('ROUND_2') ? 2 : 1;
          const responseId = `chatcmpl-partial-r${roundNum}-${randomUUID()}`;
          const content = makeIntegerSequence(310, 70 + roundNum);
          const chunks = splitIntoChunks(content, 4);
          res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
          for (let i = 0; i < chunks.length; i++) {
            await delay(15);
            res.write(
              `data: ${JSON.stringify({
                id: responseId,
                model: 'gpt-6.3-astra',
                choices: [{ index: 0, delta: { content: chunks[i] }, finish_reason: i === chunks.length - 1 ? 'stop' : null }],
              })}\n\n`,
            );
          }
          res.write(
            `data: ${JSON.stringify({
              id: responseId,
              model: 'gpt-6.3-astra',
              choices: [],
              usage: { prompt_tokens: 55, completion_tokens: 320, total_tokens: 375 },
            })}\n\n`,
          );
          res.write('data: [DONE]\n\n');
          const seatId = `codex:${targetAccount.nativeId}`;
          routes.push({
            seq: ++seq,
            id: `rt-${seq}`,
            time: new Date().toISOString(),
            session,
            model: body.model,
            asked: body.model,
            provider: 'codex',
            pinned: pin,
            done: true,
            status: 200,
            ms: 70,
            ttft: 15,
            responseId,
            order: [
              {
                id: seatId,
                provider: 'codex',
                kind: 'account',
                who: targetAccount.user,
                accountId: targetAccount.nativeId,
                model: body.model,
                plan: 'plus',
              },
            ],
            tries: [{ id: seatId, model: body.model, done: true, status: 200, ms: 70, ttft: 15 }],
          });
          res.end();
          return;
        }
        sendJson(res, 404, { error: 'not_found' });
      });

      const store = createStore(join(dataDir, 'partial-e2e.sqlite'));
      let scoredRounds = null;
      const engines = createScannerTestEngines({
        onScore: ({ replies }) => {
          scoredRounds = replies.map(r => r.round);
        },
      });
      const gateway = createGateway({
        url: srv.addr,
        secret: 'p'.repeat(43),
        firstChunkTimeout: 160,
        idleTimeout: 160,
        probeTimeout: 4_000,
      });
      const scanner = createScanner({
        gateway,
        externalClient: createExternalClient(),
        store,
        engines,
        aliasSyncer: createMagpieAliasSyncer({ binPath: null }),
        dataDir,
        maxRoundRetries: 1,
        retryDelayMs: 5,
        roundStaggerMs: 0,
        sleep: async () => {},
      });

      try {
        const started = await scanner.dispatch({
          op: 'start',
          provider: 'codex',
          models: ['codex/gpt-6.3-astra'],
          engineMode: 'dubias',
          protocol: 'multilingual3',
        });
        const det = await waitForScannerRun(scanner, started.runId);
        const row = det.rows[0];

        assert.equal(round3Attempts, 2, 'Round 3 should be attempted twice (initial + 1 retry) before falling back');
        assert.equal(row.status, 'match', 'Row with 2/3 valid rounds must NOT be marked failed');
        assert.equal(row.routeVerified, true);
        assert.deepEqual(scoredRounds, [1, 2], 'scoreReplies must score only the 2 valid rounds');
        assert.deepEqual(row.evidence.partialRounds, {
          collected: 2,
          planned: 3,
          failedCount: 1,
          failedRounds: [{ round: 3, code: 'timeout', httpStatus: null }],
        });
        assert.ok(row.summaryZh.includes('2/3 轮有效'), `Expected summaryZh to note 2/3 轮有效, got: ${row.summaryZh}`);
        assert.ok(row.summaryZh.includes('1 轮超时'), `Expected summaryZh to note 1 轮超时, got: ${row.summaryZh}`);
      } finally {
        scanner.stop();
        store.close();
        await srv.close();
      }
    }

    // 6b. All 3 rounds fail with timeout on both attempts -> properly marked failed (timeout)
    {
      const store = createStore(join(dataDir, 'all-timeout.sqlite'));
      let totalCalls = 0;
      const engines = createScannerTestEngines();
      const fakeGateway = {
        canManage: false,
        ping: async () => ({ reachable: true, url: 'http://127.0.0.1:3425', pid: process.pid, error: null }),
        accounts: async () => [targetAccount],
        quotas: async () => [],
        probe: async () => {
          totalCalls += 1;
          throw new ProbeError('timeout');
        },
      };
      const scanner = createScanner({
        gateway: fakeGateway,
        externalClient: createExternalClient(),
        store,
        engines,
        aliasSyncer: createMagpieAliasSyncer({ binPath: null }),
        dataDir,
        maxRoundRetries: 1,
        retryDelayMs: 5,
        roundStaggerMs: 0,
        sleep: async () => {},
      });

      try {
        const started = await scanner.dispatch({
          op: 'start',
          provider: 'codex',
          models: ['codex/gpt-6.3-astra'],
          engineMode: 'dubias',
          protocol: 'multilingual3',
        });
        const det = await waitForScannerRun(scanner, started.runId);
        const row = det.rows[0];
        assert.equal(totalCalls, 6, '3 rounds × (1 initial + 1 retry) = 6 total calls');
        assert.equal(row.status, 'failed');
        assert.equal(row.reason, 'timeout');
        assert.equal(row.summaryZh, '请求超时');
      } finally {
        scanner.stop();
        store.close();
      }
    }

    // 6c. All 3 rounds return only low-integer replies (no hard error) -> scored via engines.scoreReplies -> review
    {
      const store = createStore(join(dataDir, 'all-low-int.sqlite'));
      const engines = createScannerTestEngines();
      const fakeGateway = {
        canManage: false,
        ping: async () => ({ reachable: true, url: 'http://127.0.0.1:3425', pid: process.pid, error: null }),
        accounts: async () => [targetAccount],
        quotas: async () => [],
        probe: async () => ({
          text: '1, 2, 3, 4, 5, 6',
          responseId: 'low-int-resp',
          responseModel: 'gpt-6.3-astra',
          httpStatus: 200,
          latencyMs: 50,
          ttftMs: 20,
          routeVerified: true,
        }),
      };
      const scanner = createScanner({
        gateway: fakeGateway,
        externalClient: createExternalClient(),
        store,
        engines,
        aliasSyncer: createMagpieAliasSyncer({ binPath: null }),
        dataDir,
        maxRoundRetries: 1,
        retryDelayMs: 5,
        roundStaggerMs: 0,
        sleep: async () => {},
      });

      try {
        const started = await scanner.dispatch({
          op: 'start',
          provider: 'codex',
          models: ['codex/gpt-6.3-astra'],
          engineMode: 'dubias',
          protocol: 'multilingual3',
        });
        const liveMid = await scanner.dispatch({ op: 'live' });
        assert.equal(liveMid.active, started.runId);
        assert.ok(liveMid.progress, 'op: live must return active progress snapshot');
        const det = await waitForScannerRun(scanner, started.runId);
        const row = det.rows[0];
        assert.equal(row.status, 'review');
        assert.equal(row.reason, 'insufficient_integers');
        assert.equal(row.evidence.partialRounds, undefined);
        assert.equal(row.evidence.rounds.length, 3);
        assert.ok(row.evidence.rounds[0].prompt.length > 10, 'Persisted round telemetry must retain prompt text');
        assert.equal(row.evidence.rounds[0].replyText, '1, 2, 3, 4, 5, 6');
      } finally {
        scanner.stop();
        store.close();
      }
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});
