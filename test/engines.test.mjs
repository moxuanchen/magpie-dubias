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

// Anti-clustered LLM-like integer sequence: alternates low/high ranges so adjacent steps
// stay well above 20 (matching real LLM anti-clustering sequence shape) with zero fixed period.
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

// Uniform PRNG sequence used to verify non-LLM / script-generated detection.
function makeUniformPrngReply(count, seed = 17) {
  const nums = [];
  let x = (seed * 9301 + 49297) % 233280;
  for (let i = 0; i < count; i++) {
    x = (x * 9301 + 49297) % 233280;
    nums.push(1 + ((x + i * 37) % 355));
  }
  return nums.join(', ');
}

function makeTempDir(prefix = 'modeldial-engines-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

test('Engine constants, initialization, WASM rerank, and bundled metadata', async () => {
  assert.deepEqual(ENGINE_MODES, [
    'ensemble',
    'modeldial_quick',
    'modeldial_multilingual',
    'dubias',
    'modeltrace',
  ]);
  assert.deepEqual(PROTOCOLS, ['adaptive128', 'multilingual3']);
  for (const v of ['match', 'close', 'luna', 'mismatch', 'review', 'unsupported', 'failed']) {
    assert.ok(VERDICTS.includes(v), `VERDICTS missing ${v}`);
  }

  const dataDir = makeTempDir();
  try {
    const status = await initEngines({ dataDir });
    assert.equal(status.ready, true);
    assert.equal(status.rerankReady, true, 'WASM rerank runtime should initialize cleanly');
    assert.ok(typeof status.combinedVersion === 'string' && status.combinedVersion.length > 0);

    assert.ok(status.engines.modeldial.modelCount >= 89, 'ModelDial should load >= 89 models');
    assert.ok(status.engines.dubias.modelCount >= 89, 'Dubias should load >= 89 models');
    assert.ok(status.engines.modeltrace.modelCount >= 23, 'ModelTrace v6 should load >= 23 models');
    assert.equal(status.engines.modeldial.source, 'bundled');
    assert.equal(status.engines.dubias.source, 'bundled');
    assert.equal(status.engines.modeltrace.source, 'bundled');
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

    // Ensure gpt-6.3-astra is covered across all 3 engines
    const astra63 = resolveExpectedModel('codex/gpt-6.3-astra');
    assert.equal(astra63.supported, true);
    assert.equal(astra63.expected, 'gpt-6.3-astra');
    assert.ok(astra63.engines.includes('MD'));
    assert.ok(astra63.engines.includes('DB'));
    assert.ok(astra63.engines.includes('MT'));
    assert.equal(astra63.isLunaFamily, false);

    // Normalization variants (provider prefix, prefix [tag], release date, underscore, digit-hyphen, :tag)
    assert.equal(normalizeModelId('codex/gpt-6.3-astra'), 'gpt-6.3-astra');
    assert.equal(normalizeModelId('[官方] openai/gpt_6_2_astra-20260501:latest'), 'gpt-6.2-astra');
    assert.equal(normalizeModelId('【直连】gpt-6-2-sol'), 'gpt-6.2-sol');
    assert.equal(isModelSupported('codex/gpt-6.3-astra'), true);
    assert.equal(isModelSupported('codex/gpt-6.3-astra', 'modeltrace'), true);
    assert.equal(isModelSupported('unknown/nonexistent-model-xyz-999'), false);

    // Luna family flag
    const luna = resolveExpectedModel('codex/gpt-6-luna');
    assert.equal(luna.supported, true);
    assert.equal(luna.isLunaFamily, true);

    // Merged group alignment for gpt-6-astra / gpt-6.1-sol
    const g6a = resolveExpectedModel('codex/gpt-6-astra');
    const g61s = resolveExpectedModel('codex/gpt-6.1-sol');
    assert.equal(g6a.supported, true);
    assert.equal(g61s.supported, true);
    assert.ok(g6a.mergedGroup, 'gpt-6-astra should report merged group metadata');
    assert.ok(g61s.mergedGroup, 'gpt-6.1-sol should report merged group metadata');
    assert.equal(g6a.mergedGroup.id, g61s.mergedGroup.id);

    // Claude / Gemini also dynamically present in 89-model bank
    assert.equal(isModelSupported('claude/claude-opus-5-5'), true);
    assert.equal(isModelSupported('claude/claude-opus-5-5', 'modeltrace'), true);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('Challenge generation for all engine modes and protocols + integer parsing', async () => {
  const dataDir = makeTempDir();
  try {
    await initEngines({ dataDir });

    const quick = await generateChallenges({ engineMode: 'modeldial_quick', protocol: 'adaptive128' });
    assert.ok(quick.challengeSetId);
    assert.equal(quick.protocol, 'adaptive128');
    assert.equal(quick.prompts.length, 1);
    assert.equal(quick.prompts[0].expectedCount, 128);
    assert.ok(quick.prompts[0].prompt.length > 40);
    assert.ok(quick.followUpPrompt, 'adaptive128 should provide followUpPrompt for round 2');
    assert.equal(quick.followUpPrompt.round, 2);

    const multi = await generateChallenges({ engineMode: 'ensemble', protocol: 'multilingual3' });
    assert.equal(multi.prompts.length, 3);
    for (const p of multi.prompts) {
      assert.ok(p.expectedCount >= 200);
      assert.deepEqual(p.range, [1, 355]);
      assert.ok(p.prompt.length > 40);
    }

    const mt = await generateChallenges({ engineMode: 'modeltrace', protocol: 'multilingual3' });
    assert.equal(mt.prompts.length, 3);

    const db = await generateChallenges({ engineMode: 'dubias', protocol: 'multilingual3' });
    assert.equal(db.prompts.length, 3);

    // Integer parser (range 1..355, ignores 0 and >355)
    assert.deepEqual(parseIntegers('1, 2, 355, 0, 356, 42'), [1, 2, 355, 42]);
    assert.deepEqual(parseIntegers('Here are numbers:\n10 20\t30;40'), [10, 20, 30, 40]);
    assert.deepEqual(parseIntegers('no numbers here'), []);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('Scoring all 3 engines + WASM rerank + not_model guard + open-set diagnostics + ensemble fusion', async () => {
  const dataDir = makeTempDir();
  try {
    await initEngines({ dataDir });

    // 1. adaptive128 single-round ModelDial quick on LLM-like skewed numbers
    const r1 = makeLlmLikeReply(128, 0);
    const resQuick = scoreReplies({
      replies: [{ round: 1, expectedCount: 128, text: r1 }],
      expectedModel: 'codex/gpt-6.3-astra',
      engineMode: 'modeldial_quick',
      protocol: 'adaptive128',
    });
    assert.ok(VERDICTS.includes(resQuick.status));
    assert.equal(resQuick.expected, 'gpt-6.3-astra');
    assert.equal(resQuick.modeldial.available, true);
    assert.equal(resQuick.modeldial.decision, 'candidates');
    assert.ok(Array.isArray(resQuick.modeldial.top3) && resQuick.modeldial.top3.length > 0);
    assert.equal(resQuick.rounds.length, 1);
    assert.equal(resQuick.rounds[0].parsedCount, 128);
    assert.ok(typeof resQuick.summaryZh === 'string' && resQuick.summaryZh.length > 0 && resQuick.summaryZh.length <= 60);

    // 2. Uniform PRNG sequence triggers ModelDial not_model guard cleanly
    const resPrng = scoreReplies({
      replies: [{ round: 1, expectedCount: 128, text: makeUniformPrngReply(128, 31) }],
      expectedModel: 'codex/gpt-6.3-astra',
      engineMode: 'modeldial_quick',
      protocol: 'adaptive128',
    });
    assert.equal(resPrng.modeldial.decision, 'not_model');
    assert.equal(resPrng.status, 'failed');

    // 3. Full 3-round multilingual ensemble (ModelDial + Dubias WASM rerank + ModelTrace v6)
    const multiReplies = [
      { round: 1, expectedCount: 315, text: makeLlmLikeReply(315, 0) },
      { round: 2, expectedCount: 320, text: makeLlmLikeReply(320, 4) },
      { round: 3, expectedCount: 325, text: makeLlmLikeReply(325, 9) },
    ];
    const resEnsemble = scoreReplies({
      replies: multiReplies,
      expectedModel: 'codex/gpt-6.3-astra',
      engineMode: 'ensemble',
      protocol: 'multilingual3',
    });
    assert.equal(resEnsemble.modeldial.available, true);
    assert.equal(resEnsemble.modeldial.decision, 'candidates');
    assert.equal(resEnsemble.dubias.available, true);
    assert.equal(resEnsemble.dubias.decision, 'scored');
    assert.equal(resEnsemble.dubias.rerankUsed, true, 'Dubias 3-round scoring should execute WASM rerank');
    assert.ok(Array.isArray(resEnsemble.dubias.top5) && resEnsemble.dubias.top5.length > 0);
    assert.equal(resEnsemble.modeltrace.available, true);
    assert.equal(resEnsemble.modeltrace.expectedSupported, true);
    assert.ok(resEnsemble.modeltrace.thresholds, 'ModelTrace must expose open-set thresholds');
    assert.ok(resEnsemble.modeltrace.thresholds.tau_abs > 0);
    assert.ok(resEnsemble.modeltrace.thresholds.dom_rival > 1);
    assert.ok(resEnsemble.modeltrace.thresholds.dom_u > 1);
    assert.ok(resEnsemble.modeltrace.decisionChecks, 'ModelTrace must expose decisionChecks');
    assert.ok(Array.isArray(resEnsemble.modeltrace.top5) && resEnsemble.modeltrace.top5.length > 0);
    assert.equal(resEnsemble.ensemble.enginesRun.length, 3);
    assert.ok(VERDICTS.includes(resEnsemble.ensemble.verdict));

    // 4. Unsupported model returns clean unsupported verdict
    const resUnsupported = scoreReplies({
      replies: multiReplies,
      expectedModel: 'custom/unregistered-model-000',
      engineMode: 'ensemble',
      protocol: 'multilingual3',
    });
    assert.equal(resUnsupported.status, 'unsupported');

    // 5. Empty/refusal replies handled safely without throwing
    const resBad = scoreReplies({
      replies: [{ round: 1, expectedCount: 128, text: 'Sorry I cannot help with that.' }],
      expectedModel: 'codex/gpt-6.3-astra',
      engineMode: 'ensemble',
      protocol: 'adaptive128',
    });
    assert.ok(['failed', 'review'].includes(resBad.status));
    assert.equal(resBad.rounds[0].parsedCount, 0);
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

test('Dynamic upstream bank sync hot-reloads future model (gpt-7.0-nova) & rolls back on SHA-256 / corrupt failure', async () => {
  const dataDir = makeTempDir('modeldial-sync-');
  const upstream = await createMockUpstreamBanks({
    pluginRoot,
    extraModelId: 'gpt-7.0-nova',
  });

  try {
    await initEngines({ dataDir });
    assert.equal(isModelSupported('codex/gpt-7.0-nova'), false, 'Future model must not exist before sync');

    // 1. Check updates against mock upstream
    const check = await checkBankUpdates({
      dataDir,
      sources: ['modeltrace'],
      endpoints: upstream.endpoints,
    });
    assert.ok(check.checkedAt);
    assert.equal(check.sources.modeltrace.ok, true);
    assert.equal(check.hasUpdates, true);

    // 2. Sync with autoReload: false (deferred reload while scan active)
    const deferred = await syncBanks({
      dataDir,
      sources: ['modeltrace'],
      force: true,
      autoReload: false,
      endpoints: upstream.endpoints,
    });
    assert.equal(deferred.updated, true);
    assert.equal(deferred.reloaded, false);
    assert.equal(isModelSupported('codex/gpt-7.0-nova'), false, 'Deferred reload should keep old in-memory bank until reloadEngines()');

    // Now trigger explicit hot reload!
    const reloaded = await reloadEngines({ dataDir });
    assert.equal(reloaded.ready, true);
    assert.equal(reloaded.engines.modeltrace.source, 'cached');

    // Zero code change: future model is dynamically recognized & scorable!
    assert.equal(isModelSupported('codex/gpt-7.0-nova'), true);
    const resolved = resolveExpectedModel('codex/gpt-7.0-nova');
    assert.equal(resolved.supported, true);
    assert.equal(resolved.expected, 'gpt-7.0-nova');
    assert.ok(resolved.engines.includes('MT'));

    const futureScore = scoreReplies({
      replies: [
        { round: 1, expectedCount: 315, text: makeLlmLikeReply(315, 0) },
        { round: 2, expectedCount: 320, text: makeLlmLikeReply(320, 4) },
        { round: 3, expectedCount: 325, text: makeLlmLikeReply(325, 9) },
      ],
      expectedModel: 'codex/gpt-7.0-nova',
      engineMode: 'modeltrace',
      protocol: 'multilingual3',
    });
    assert.equal(futureScore.modeltrace.available, true);
    assert.equal(futureScore.modeltrace.expectedSupported, true);
    assert.notEqual(futureScore.status, 'unsupported');

    // 3. Corrupt upstream ModelTrace JSON -> sync fails safely and preserves working gpt-7.0-nova cache!
    upstream.state.corruptModelTrace = true;
    const corruptSync = await syncBanks({
      dataDir,
      sources: ['modeltrace'],
      force: true,
      autoReload: true,
      endpoints: upstream.endpoints,
    });
    assert.equal(corruptSync.updated, false);
    assert.equal(corruptSync.results.modeltrace.status, 'rolled_back');
    assert.ok(corruptSync.results.modeltrace.error);
    assert.equal(isModelSupported('codex/gpt-7.0-nova'), true, 'Rollback must preserve last known-good bank');

    // 4. SHA-256 mismatch on ModelDial meta -> fails validation and preserves working ModelDial bank
    upstream.state.badSha256Meta = true;
    const shaFail = await syncBanks({
      dataDir,
      sources: ['modeldial'],
      force: true,
      autoReload: true,
      endpoints: upstream.endpoints,
    });
    assert.equal(shaFail.results.modeldial.status, 'failed');
    assert.match(String(shaFail.results.modeldial.error), /SHA-256 mismatch/i);
    assert.ok(getEngineStatus().engines.modeldial.modelCount >= 89);

    // 5. Reset back to bundled banks cleanly removes synthetic future model
    const reset = await resetBanks({ dataDir, autoReload: true });
    assert.equal(reset.reset, true);
    assert.equal(isModelSupported('codex/gpt-7.0-nova'), false);
    assert.equal(getEngineStatus().engines.modeltrace.source, 'bundled');
  } finally {
    await upstream.close();
    await initEngines({ dataDir: null }).catch(() => {});
    rmSync(dataDir, { recursive: true, force: true });
  }
});
