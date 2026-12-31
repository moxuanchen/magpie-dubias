import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ENGINE_MODES,
  PROTOCOLS,
  VERDICTS,
  initEngines,
  reloadEngines,
  getEngineStatus,
  getSupportedModels,
  normalizeModelId,
  resolveExpectedModel,
  isModelSupported,
  parseIntegers,
  generateChallenges,
  scoreReplies,
  getTokenizerProbePlan,
  analyzeTokenizerObservations,
  extractInputTokensFromUsage,
  checkBankUpdates,
  syncBanks,
  resetBanks,
} from '../src/engines/index.js';
import { createMockUpstreamBanks } from './helpers/mock-upstream-banks.mjs';

const __dirname = resolve(fileURLToPath(new URL('.', import.meta.url)));
const pluginRoot = resolve(__dirname, '..');

function makeLlmLikeReply(count, seed = 11) {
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

function makeUniformPrngReply(count, seed = 17) {
  const nums = [];
  let x = (seed * 9301 + 49297) % 233280;
  for (let i = 0; i < count; i++) {
    x = (x * 9301 + 49297) % 233280;
    nums.push(1 + ((x + i * 37) % 355));
  }
  return nums.join(', ');
}

function makeTempDir(prefix = 'dubias-engines-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

test('Engine constants, initialization, WASM rerank, and bundled metadata', async () => {
  assert.deepEqual(ENGINE_MODES, ['dubias']);
  assert.deepEqual(PROTOCOLS, ['multilingual3']);
  for (const v of ['match', 'close', 'luna', 'mismatch', 'review', 'unsupported', 'failed']) {
    assert.ok(VERDICTS.includes(v), `VERDICTS missing ${v}`);
  }

  const dataDir = makeTempDir();
  try {
    const status = await initEngines({ dataDir });
    assert.equal(status.ready, true);
    assert.equal(status.rerankReady, true, 'WASM rerank runtime should initialize cleanly');
    assert.ok(typeof status.combinedVersion === 'string' && status.combinedVersion.length > 0);

    assert.deepEqual(Object.keys(status.engines), ['dubias']);
    assert.ok(status.engines.dubias.modelCount >= 89, 'Dubias should load >= 89 models');
    assert.equal(status.engines.dubias.source, 'bundled');
    assert.equal(status.engines.dubias.rerankReady, true);
    assert.ok(status.engines.dubias.tokenizerProbes >= 70);
    assert.ok(status.engines.dubias.tokenizerClasses >= 60);

    const status2 = getEngineStatus();
    assert.equal(status2.ready, true);
    assert.ok(status2.catalogSummary.totalUniqueModels >= 89);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('Dynamic catalog normalization, aliases, merged groups, and gpt-6.3-astra coverage', async () => {
  const dataDir = makeTempDir();
  try {
    await initEngines({ dataDir });
    const catalog = getSupportedModels();
    assert.ok(Array.isArray(catalog) && catalog.length >= 89);

    const astra63 = resolveExpectedModel('codex/gpt-6.3-astra');
    assert.equal(astra63.supported, true);
    assert.equal(astra63.expected, 'gpt-6.3-astra');
    assert.deepEqual(astra63.engines, ['DB']);
    assert.equal(astra63.isLunaFamily, false);

    assert.equal(normalizeModelId('codex/gpt-6.3-astra'), 'gpt-6.3-astra');
    assert.equal(normalizeModelId('[官方] openai/gpt_6_2_astra-20260501:latest'), 'gpt-6.2-astra');
    assert.equal(normalizeModelId('【直连】gpt-6-2-sol'), 'gpt-6.2-sol');
    assert.equal(isModelSupported('codex/gpt-6.3-astra'), true);
    assert.equal(isModelSupported('unknown/nonexistent-model-xyz-999'), false);

    const luna = resolveExpectedModel('codex/gpt-6-luna');
    assert.equal(luna.supported, true);
    assert.equal(luna.isLunaFamily, true);

    const g6a = resolveExpectedModel('codex/gpt-6-astra');
    const g61s = resolveExpectedModel('codex/gpt-6.1-sol');
    assert.equal(g6a.supported, true);
    assert.equal(g61s.supported, true);
    assert.ok(g6a.mergedGroup, 'gpt-6-astra should report merged group metadata');
    assert.ok(g61s.mergedGroup, 'gpt-6.1-sol should report merged group metadata');
    assert.equal(g6a.mergedGroup.id, g61s.mergedGroup.id);

    assert.equal(isModelSupported('claude/claude-opus-5-5'), true);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('Dubias challenge generation and integer parsing', async () => {
  const dataDir = makeTempDir();
  try {
    await initEngines({ dataDir });

    const db = await generateChallenges();
    assert.ok(db.challengeSetId);
    assert.equal(db.engineMode, 'dubias');
    assert.equal(db.protocol, 'multilingual3');
    assert.equal(db.prompts.length, 3);
    assert.equal(db.followUpPrompt, null);
    for (const p of db.prompts) {
      assert.ok(p.expectedCount >= 200);
      assert.deepEqual(p.range, [1, 355]);
      assert.ok(p.prompt.length > 40);
    }

    assert.deepEqual(parseIntegers('1, 2, 355, 0, 356, 42'), [1, 2, 355, 42]);
    assert.deepEqual(parseIntegers('Here are numbers:\n10 20\t30;40'), [10, 20, 30, 40]);
    assert.deepEqual(parseIntegers('no numbers here'), []);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('Dubias scoring: 3-round WASM rerank, partial rounds, not_model guard, unsupported & empty replies', async () => {
  const dataDir = makeTempDir();
  try {
    await initEngines({ dataDir });

    const multiReplies = [
      { round: 1, expectedCount: 315, text: makeLlmLikeReply(315, 0) },
      { round: 2, expectedCount: 320, text: makeLlmLikeReply(320, 4) },
      { round: 3, expectedCount: 325, text: makeLlmLikeReply(325, 9) },
    ];
    const resFull = scoreReplies({
      replies: multiReplies,
      expectedModel: 'codex/gpt-6.3-astra',
    });
    assert.equal(resFull.engineMode, 'dubias');
    assert.equal(resFull.protocol, 'multilingual3');
    assert.equal(resFull.modeldial, undefined);
    assert.equal(resFull.modeltrace, undefined);
    assert.equal(resFull.dubias.available, true);
    assert.equal(resFull.dubias.decision, 'scored');
    assert.equal(resFull.dubias.rerankUsed, true, 'Dubias 3-round scoring should execute WASM rerank');
    assert.ok(Array.isArray(resFull.dubias.top5) && resFull.dubias.top5.length > 0);
    assert.deepEqual(resFull.ensemble.enginesRun, ['DB']);
    assert.ok(VERDICTS.includes(resFull.ensemble.verdict));

    // Partial round scoring (2/3 replies)
    const resPartial = scoreReplies({
      replies: multiReplies.slice(0, 2),
      expectedModel: 'codex/gpt-6.3-astra',
    });
    assert.equal(resPartial.dubias.available, true);
    assert.equal(resPartial.dubias.decision, 'partial');
    assert.equal(resPartial.dubias.rerankUsed, false);

    // Uniform PRNG sequence triggers Dubias not_model guard
    const resPrng = scoreReplies({
      replies: [
        { round: 1, expectedCount: 300, text: makeUniformPrngReply(300, 31) },
        { round: 2, expectedCount: 300, text: makeUniformPrngReply(300, 47) },
        { round: 3, expectedCount: 300, text: makeUniformPrngReply(300, 61) },
      ],
      expectedModel: 'codex/gpt-6.3-astra',
    });
    assert.equal(resPrng.dubias.decision, 'not_model');
    assert.equal(resPrng.status, 'failed');

    // Unsupported model
    const resUnsupported = scoreReplies({
      replies: multiReplies,
      expectedModel: 'custom/unregistered-model-000',
    });
    assert.equal(resUnsupported.status, 'unsupported');

    // Empty / refusal reply
    const resBad = scoreReplies({
      replies: [{ round: 1, expectedCount: 300, text: 'Sorry I cannot help with that.' }],
      expectedModel: 'codex/gpt-6.3-astra',
    });
    assert.equal(resBad.status, 'failed');
    assert.equal(resBad.rounds[0].parsedCount, 0);

    // Blind mode (no expected model)
    const resBlind = scoreReplies({ replies: multiReplies });
    assert.ok(['match', 'review'].includes(resBlind.status));
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('Dubias Tokenizer Probe plan, Bayesian posterior analysis, and multi-format usage extraction', async () => {
  const dataDir = makeTempDir();
  try {
    await initEngines({ dataDir });

    assert.equal(extractInputTokensFromUsage({ prompt_tokens: 42 }, 'openai'), 42);
    assert.equal(extractInputTokensFromUsage({ input_tokens: 55 }, 'responses'), 55);
    assert.equal(extractInputTokensFromUsage({ input_tokens: 61 }, 'anthropic'), 61);
    assert.equal(extractInputTokensFromUsage({ promptTokenCount: 77 }, 'gemini'), 77);
    assert.equal(extractInputTokensFromUsage(null), null);

    const plan0 = getTokenizerProbePlan({ observations: [], count: 3, expectedModel: 'codex/gpt-6.3-astra' });
    assert.equal(plan0.done, false);
    assert.ok(Array.isArray(plan0.nextProbes) && plan0.nextProbes.length >= 1);
    assert.ok(typeof plan0.nextProbes[0].wrappedPrompt === 'string');

    const obs = [{ probe: null, tokens: 12 }];
    const plan1 = getTokenizerProbePlan({ observations: obs, count: 4, expectedModel: 'codex/gpt-6.3-astra' });
    for (const p of plan1.nextProbes) {
      obs.push({ probe: p.probe, tokens: 12 + Math.max(2, Math.round((p.text || '').length / 3)) });
    }
    const analysis = analyzeTokenizerObservations(obs, 'codex/gpt-6.3-astra');
    assert.equal(analysis.available, true);
    assert.ok(analysis.answered >= 1);
    assert.ok(['exact', 'related', 'unknown', 'insufficient'].includes(analysis.kind));
    assert.ok(typeof analysis.summaryZh === 'string' && analysis.summaryZh.length > 0);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('Dynamic upstream Dubias bank sync hot-reloads future model (gpt-7.0-nova) & rolls back on corrupt / SHA-256 failure', async () => {
  const dataDir = makeTempDir('dubias-sync-');
  const upstream = await createMockUpstreamBanks({
    pluginRoot,
    extraModelId: 'gpt-7.0-nova',
  });

  try {
    await initEngines({ dataDir });
    assert.equal(isModelSupported('codex/gpt-7.0-nova'), false, 'Future model must not exist before sync');

    // 1. Check updates against mock Dubias upstream
    const check = await checkBankUpdates({
      dataDir,
      endpoints: upstream.endpoints,
    });
    assert.ok(check.checkedAt);
    assert.equal(check.sources.dubias.ok, true);
    assert.equal(check.hasUpdates, true);

    // 2. Sync with autoReload: false (deferred reload while scan active)
    const deferred = await syncBanks({
      dataDir,
      force: true,
      autoReload: false,
      endpoints: upstream.endpoints,
    });
    assert.equal(deferred.updated, true);
    assert.equal(deferred.reloaded, false);
    assert.equal(isModelSupported('codex/gpt-7.0-nova'), false, 'Deferred reload keeps old in-memory bank');

    // Trigger explicit hot reload
    const reloaded = await reloadEngines({ dataDir });
    assert.equal(reloaded.ready, true);
    assert.equal(reloaded.engines.dubias.source, 'cached');

    assert.equal(isModelSupported('codex/gpt-7.0-nova'), true);
    const resolved = resolveExpectedModel('codex/gpt-7.0-nova');
    assert.equal(resolved.supported, true);
    assert.equal(resolved.expected, 'gpt-7.0-nova');
    assert.deepEqual(resolved.engines, ['DB']);

    const futureScore = scoreReplies({
      replies: [
        { round: 1, expectedCount: 315, text: makeLlmLikeReply(315, 0) },
        { round: 2, expectedCount: 320, text: makeLlmLikeReply(320, 4) },
        { round: 3, expectedCount: 325, text: makeLlmLikeReply(325, 9) },
      ],
      expectedModel: 'codex/gpt-7.0-nova',
    });
    assert.equal(futureScore.dubias.available, true);
    assert.notEqual(futureScore.status, 'unsupported');

    // 3. Corrupt upstream detector binary -> rolls back safely and preserves working cache
    upstream.state.corruptDetector = true;
    const corruptSync = await syncBanks({
      dataDir,
      force: true,
      autoReload: true,
      endpoints: upstream.endpoints,
    });
    assert.equal(corruptSync.updated, false);
    assert.equal(corruptSync.results.dubias.status, 'rolled_back');
    assert.ok(corruptSync.results.dubias.error);
    assert.equal(isModelSupported('codex/gpt-7.0-nova'), true, 'Rollback must preserve last known-good bank');

    // 4. SHA-256 mismatch -> fails validation and preserves working bank
    upstream.state.corruptDetector = false;
    const shaFail = await syncBanks({
      dataDir,
      force: true,
      autoReload: true,
      endpoints: {
        dubias: {
          ...upstream.endpoints.dubias,
          expectedDetectorSha256: '0'.repeat(64),
        },
      },
    });
    assert.equal(shaFail.updated, false);
    assert.match(String(shaFail.results.dubias.error), /SHA-256 mismatch/i);
    assert.ok(getEngineStatus().engines.dubias.modelCount >= 89);

    // 5. Reset back to bundled bank cleanly removes synthetic future model
    const reset = await resetBanks({ dataDir, autoReload: true });
    assert.equal(reset.reset, true);
    assert.equal(isModelSupported('codex/gpt-7.0-nova'), false);
    assert.equal(getEngineStatus().engines.dubias.source, 'bundled');
  } finally {
    await upstream.close();
    await initEngines({ dataDir: null }).catch(() => {});
    rmSync(dataDir, { recursive: true, force: true });
  }
});
