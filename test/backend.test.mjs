import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { startStandalone } from '../src/index.js';
import { createMagpieAliasSyncer } from '../src/magpie-alias.js';
import { currentSlot, formatBeijingTime, nextSlots, parseCron } from '../src/cron.js';
import { createMockMagpieGateway } from './helpers/mock-gateway.mjs';
import { createMockExternalRelay } from './helpers/mock-relays.mjs';

function makeTempDir(prefix = 'modeldial-backend-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeLlmLikeReply(count = 128, seed = 11) {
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

function makePageClient(instance) {
  return async function pageOp(body, extraHeaders = {}) {
    const res = await fetch(`${instance.url}/v1/page`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-ModelDial-Page': instance.pageToken,
        ...extraHeaders,
      },
      body: JSON.stringify(body),
    });
    const json = await res.json().catch(() => null);
    return { status: res.status, ok: res.ok, json };
  };
}

async function waitForRunComplete(pageOp, runId, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const { json } = await pageOp({ op: 'details', runId, limit: 100 });
    if (json?.run && json.run.status !== 'running') {
      return json;
    }
    await new Promise(r => setTimeout(r, 40));
  }
  throw new Error(`Timed out waiting for run ${runId} to finish`);
}

function collectAllFilesRecursive(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) out.push(...collectAllFilesRecursive(full));
    else out.push(full);
  }
  return out;
}

function createFakeEngines({ verdictByModel = {}, forceFollowUpOnce = false } = {}) {
  const followUpUsed = new Set();
  const catalog = [
    { id: 'gpt-6.3-astra', displayName: 'gpt-6.3-astra', family: 'gpt', familyName: 'GPT', engines: ['MD', 'DB', 'MT'], engineIds: { modeldial: 'gpt-6.3-astra', dubias: 'gpt-6.3-astra', modeltrace: 'gpt-6.3-astra' }, mergedGroup: null, aliases: [] },
    { id: 'gpt-6.2-astra', displayName: 'gpt-6.2-astra', family: 'gpt', familyName: 'GPT', engines: ['MD', 'DB', 'MT'], engineIds: { modeldial: 'gpt-6.2-astra', dubias: 'gpt-6.2-astra', modeltrace: 'gpt-6.2-astra' }, mergedGroup: null, aliases: [] },
    { id: 'gpt-6-luna', displayName: 'gpt-6-luna', family: 'gpt', familyName: 'GPT', engines: ['MD', 'DB', 'MT'], engineIds: { modeldial: 'gpt-6-luna', dubias: 'gpt-6-luna', modeltrace: 'gpt-6-luna' }, mergedGroup: null, aliases: [] },
    { id: 'claude-opus-5-5', displayName: 'claude-opus-5-5', family: 'claude', familyName: 'Claude', engines: ['MD', 'DB', 'MT'], engineIds: { modeldial: 'claude-opus-5-5', dubias: 'claude-opus-5-5', modeltrace: 'claude-opus-5-5' }, mergedGroup: null, aliases: [] },
  ];
  const byId = new Map(catalog.map(c => [c.id, c]));
  const norm = raw => String(raw || '').trim().toLowerCase().replace(/^.*\//, '');

  return {
    getEngineStatus: () => ({
      ready: true,
      rerankReady: true,
      combinedVersion: 'testbank1234',
      engines: {
        modeldial: { name: 'modeldial', source: 'bundled', version: 'v2', modelCount: 89, builtAt: '2026-12-22' },
        dubias: { name: 'dubias', source: 'bundled', version: 'v2', modelCount: 89, rerankReady: true, builtAt: '2026-12-22' },
        modeltrace: { name: 'modeltrace', source: 'bundled', version: 'v6', modelCount: 23, builtAt: '2026-12-23' },
      },
      catalogSummary: { totalUniqueModels: catalog.length, families: ['gpt', 'claude'] },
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
        engineIds: entry ? entry.engineIds : { modeldial: null, dubias: null, modeltrace: null },
        mergedGroup: null,
        family: entry?.family ?? null,
        isLunaFamily: id.includes('luna'),
      };
    },
    isModelSupported: raw => byId.has(norm(raw)),
    generateChallenges: async ({ engineMode = 'ensemble', protocol = 'adaptive128' } = {}) => {
      const rounds = protocol === 'adaptive128' ? 1 : 3;
      const expectedCount = protocol === 'adaptive128' ? 128 : 300;
      return {
        challengeSetId: `test-${protocol}`,
        engineMode,
        protocol,
        prompts: Array.from({ length: rounds }, (_, i) => ({
          round: i + 1,
          id: `r${i + 1}`,
          language: 'en',
          expectedCount,
          range: [1, 355],
          minimumNumbers: 80,
          prompt: `Output ${expectedCount} integers between 1 and 355 (round ${i + 1}).`,
        })),
        followUpPrompt: protocol === 'adaptive128'
          ? { round: 2, id: 'r2', language: 'en', expectedCount: 128, range: [1, 355], minimumNumbers: 80, prompt: 'Follow-up round 2: output 128 integers 1..355.' }
          : null,
        instructions: 'Send directly without tools.',
      };
    },
    scoreReplies: ({ replies, expectedModel, engineMode = 'ensemble', protocol = 'adaptive128', tokenizerResult = null }) => {
      const exp = norm(expectedModel);
      const firstText = replies?.[0]?.text || '';
      const followKey = `${exp}:${firstText.slice(0, 24)}`;
      const needsFollowUp = Boolean(
        forceFollowUpOnce &&
        protocol === 'adaptive128' &&
        replies.length === 1 &&
        !followUpUsed.has(followKey),
      );
      if (needsFollowUp) followUpUsed.add(followKey);

      let verdict = verdictByModel[exp] ?? 'match';
      let topModel = exp || 'gpt-6.3-astra';
      if (firstText.includes('LUNA_MARKER')) {
        verdict = 'luna';
        topModel = 'gpt-6-luna';
      } else if (firstText.includes('MISMATCH_MARKER')) {
        verdict = 'mismatch';
        topModel = 'gpt-5.6-luna';
      } else if (firstText.includes('CLOSE_MARKER')) {
        verdict = 'close';
        topModel = 'gpt-6.2-astra';
      }
      if (exp && !byId.has(exp)) {
        verdict = 'unsupported';
      }

      const summaryMap = {
        match: `一致 · ${topModel}`,
        close: `相近 · ${topModel}`,
        luna: `疑似 Luna 降智 → ${topModel}`,
        mismatch: `不符 → ${topModel}`,
        review: `待复核 · ${topModel}`,
        unsupported: `未收录 · ${expectedModel}`,
      };

      return {
        engineMode,
        protocol,
        expected: byId.has(exp) ? exp : null,
        status: verdict,
        reason: verdict === 'luna' ? 'luna_downgrade_detected' : verdict === 'match' ? 'engines_match' : verdict,
        summaryZh: summaryMap[verdict] || verdict,
        needsFollowUp,
        followUpReasons: needsFollowUp ? ['low_margin'] : [],
        followUpPrompt: needsFollowUp
          ? { round: 2, id: 'r2', language: 'en', expectedCount: 128, range: [1, 355], minimumNumbers: 80, prompt: 'Follow-up round 2: output 128 integers 1..355.' }
          : null,
        agreementRate: 1,
        rounds: (replies || []).map((r, i) => ({
          round: r.round ?? i + 1,
          expectedCount: r.expectedCount ?? 128,
          parsedCount: 128,
          minimumNumbers: 80,
          accepted: true,
        })),
        modeldial: {
          available: true,
          decision: 'candidates',
          primary: [topModel, 'gpt-6.2-astra'],
          primaryLabels: [topModel, 'gpt-6.2-astra'],
          top3: [{ rank: 1, model: topModel, label: topModel, score: 2.1 }],
          margin: 0.9,
        },
        dubias: {
          available: true,
          decision: 'scored',
          rerankUsed: replies.length === 3,
          prediction: topModel,
          probability: 0.92,
          top5: [{ rank: 1, model: topModel, displayName: topModel, score: 2.0, probability: 0.92 }],
        },
        modeltrace: {
          available: true,
          decision: 'accept',
          prediction: topModel,
          acceptedModel: topModel,
          probability: 0.89,
          unknownProbability: 0.04,
          thresholds: { tau_abs: 0.46, dom_rival: 1.65, dom_u: 1.4 },
          decisionChecks: {
            absoluteProbability: { actual: 0.89, threshold: 0.46, pass: true },
            rivalRatio: { actual: 8.5, threshold: 1.65, pass: true },
            unknownRatio: { actual: 22.2, threshold: 1.4, pass: true },
          },
          top5: [{ rank: 1, model: topModel, probability: 0.89 }],
        },
        tokenizer: tokenizerResult,
        ensemble: {
          verdict,
          confidence: 'high',
          topModel,
          enginesRun: ['MD', 'DB', 'MT'],
          agreementRate: 1,
          lunaSuspected: verdict === 'luna',
          summaryZh: summaryMap[verdict] || verdict,
        },
      };
    },
    getTokenizerProbePlan: ({ observations = [] } = {}) => {
      if (observations.length >= 2) {
        return { done: true, nextProbes: [] };
      }
      if (observations.length === 0) {
        return {
          done: false,
          nextProbes: [
            { probe: null, text: '', wrappedPrompt: 'Count baseline:' },
            { probe: 'p1', text: 'hello tokenizer', wrappedPrompt: 'Count p1: hello tokenizer' },
          ],
        };
      }
      return { done: true, nextProbes: [] };
    },
    analyzeTokenizerObservations: observations => ({
      available: true,
      answered: Math.max(0, observations.length - 1),
      baselineDrift: false,
      kind: 'exact',
      topClass: { id: 'o200k_base', labName: 'OpenAI', seriesZh: 'o200k' },
      confidence: 0.98,
      unknownProbability: 0.01,
      claim: { status: 'consistent', probability: 0.98 },
      summaryZh: '词表一致 · OpenAI o200k (98.0%)',
    }),
    extractInputTokensFromUsage: usage => usage?.prompt_tokens ?? usage?.input_tokens ?? null,
    reloadEngines: async () => ({ ready: true }),
    syncBanks: async ({ autoReload = true } = {}) => ({
      syncedAt: new Date().toISOString(),
      updated: true,
      reloaded: Boolean(autoReload),
      results: { modeltrace: { status: 'updated', error: null } },
    }),
    resetBanks: async () => ({ reset: true }),
  };
}

test('Beijing-time Cron parser, slot calculation, and nextSlots (UTC+8)', () => {
  assert.equal(parseCron('bad cron'), null);
  assert.equal(parseCron('61 8 * * *'), null);
  assert.ok(parseCron('0 8,12,18 * * *'));

  // 2026-12-27 12:30:00+08:00 = 2026-12-27T04:30:00Z
  const nowMs = Date.parse('2026-12-27T04:30:00Z');
  assert.equal(formatBeijingTime(nowMs), '2026-12-27T12:30:00+08:00');
  assert.equal(currentSlot(nowMs, '0 8,12,18 * * *'), '2026-12-27T12:00:00+08:00');

  const upcoming = nextSlots(nowMs, '0 8,12,18 * * *', 3);
  assert.deepEqual(upcoming, [
    '2026-12-27T18:00:00+08:00',
    '2026-12-28T08:00:00+08:00',
    '2026-12-28T12:00:00+08:00',
  ]);
});

test('Magpie Gateway E2E: multi-provider preview, auto-skip exhausted & 429, reasoning_effort 400 fallback, route verification, follow-up, notes, groups, admin ops, persistence', async () => {
  const dataDir = makeTempDir('modeldial-magpie-e2e-');
  const adminSecret = 'magpie-admin-SECRET-DO-NOT-LEAK-777777';
  const lowEffortRejectedOnce = new Set();
  const rateLimitOnce = new Set();
  let runPhase = 'first';

  const gw = await createMockMagpieGateway({
    adminKey: adminSecret,
    accounts: [
      {
        provider: 'codex',
        providerName: 'ChatGPT',
        id: 'acc-ok-1',
        pin: 'codex/acc-ok-1',
        kind: 'account',
        user: 'alice@example.com',
        plan: 'plus',
        on: true,
        models: [
          { id: 'codex/gpt-6.3-astra', reasoning_levels: ['low', 'medium', 'high'] },
          { id: 'codex/gpt-6.2-astra', reasoning_levels: ['low', 'high'] },
        ],
      },
      {
        provider: 'codex',
        providerName: 'ChatGPT',
        id: 'acc-luna-2',
        pin: 'codex/acc-luna-2',
        kind: 'account',
        user: 'bob@example.com',
        plan: 'plus',
        on: true,
        models: [{ id: 'codex/gpt-6.3-astra', reasoning_levels: ['low'] }],
      },
      {
        provider: 'codex',
        providerName: 'ChatGPT',
        id: 'acc-exhausted-3',
        pin: 'codex/acc-exhausted-3',
        kind: 'account',
        user: 'carol@example.com',
        plan: 'plus',
        on: true,
        models: [{ id: 'codex/gpt-6.3-astra', reasoning_levels: ['low'] }],
      },
      {
        provider: 'codex',
        providerName: 'ChatGPT',
        id: 'acc-disabled-4',
        pin: 'codex/acc-disabled-4',
        kind: 'account',
        user: 'dave@example.com',
        plan: 'team',
        on: false,
        models: [{ id: 'codex/gpt-6.3-astra', reasoning_levels: ['low'] }],
      },
      {
        provider: 'claude',
        providerName: 'Claude',
        id: 'key-claude-1',
        pin: 'claude/key-claude-1',
        kind: 'key',
        label: 'Anthropic Prod',
        on: true,
        models: [{ id: 'claude/claude-opus-5-5', reasoning_levels: [] }],
      },
    ],
    quotas: [
      {
        provider: 'codex',
        kind: 'subscription',
        pin: 'codex/acc-ok-1',
        user: 'alice@example.com',
        windows: [{ name: '5h', remaining: 80, used: 20, resetsAt: new Date(Date.now() + 3600_000).toISOString() }],
      },
      {
        provider: 'codex',
        kind: 'subscription',
        pin: 'codex/acc-exhausted-3',
        user: 'carol@example.com',
        windows: [{ name: '5h', remaining: 0, used: 100, resetsAt: new Date(Date.now() + 3600_000).toISOString() }],
      },
    ],
    onCompletion: ({ body, pin }) => {
      // Simulate HTTP 400 rejecting reasoning_effort on acc-ok-1 first call -> must auto-retry without reasoning_effort!
      if (pin === 'codex/acc-ok-1' && body.reasoning_effort === 'low' && !lowEffortRejectedOnce.has(pin)) {
        lowEffortRejectedOnce.add(pin);
        return { status: 400, errorMessage: 'reasoning_effort unsupported' };
      }
      // Simulate 429 rate limit on claude key during first run
      if (pin === 'claude/key-claude-1' && runPhase === 'rate_limit_test') {
        return { status: 429, headers: { 'Retry-After': '1' }, errorMessage: 'Too Many Requests' };
      }
      // Simulate route hijacking when runPhase === 'route_hijack'
      if (pin === 'codex/acc-ok-1' && runPhase === 'route_hijack') {
        return {
          content: makeLlmLikeReply(128, 3),
          routeOverride: route => ({ ...route, pinned: 'codex/someone-else' }),
        };
      }
      // acc-luna-2 returns LUNA_MARKER on first run, recovers on second run!
      if (pin === 'codex/acc-luna-2' && runPhase === 'first') {
        return { content: `LUNA_MARKER ${makeLlmLikeReply(128, 7)}` };
      }
      return { content: makeLlmLikeReply(128, 13) };
    },
  });

  // 1. Read-only instance first (no adminKey) -> verifies admin ops return 403 admin_required
  let inst = await startStandalone({
    port: 0,
    dataDir,
    gatewayUrl: gw.addr,
    adminKey: '',
    engines: createFakeEngines({ forceFollowUpOnce: true }),
    aliasSyncer: createMagpieAliasSyncer({ binPath: null }),
    sleep: async () => {},
  });

  try {
    let op = makePageClient(inst);

    const st = await op({ op: 'state' });
    assert.equal(st.status, 200);
    assert.equal(st.json.connected, true);
    assert.equal(st.json.manage, false);
    assert.ok(
      typeof st.json.adminKeyPath === 'string' && st.json.adminKeyPath.endsWith('admin-key'),
      `state.adminKeyPath must return file path ending with admin-key, got: ${st.json.adminKeyPath}`,
    );
    assert.notEqual(st.json.adminKeyPath, st.json.adminHint);
    assert.equal(st.json.settings.skipExhausted, true);
    assert.equal(st.json.settings.skipRateLimited, true);
    assert.equal(st.json.settings.autoNote, true);

    // Multi-provider preview ('all' vs 'codex')
    const prevAll = await op({ op: 'preview', provider: 'all', includeDisabled: true });
    assert.equal(prevAll.status, 200);
    assert.equal(prevAll.json.accountOptions.length, 5);
    const exhaustedAcc = prevAll.json.accountOptions.find(a => a.label.includes('carol'));
    assert.equal(exhaustedAcc.quotaExhausted, true, 'Quota should match by pin and mark carol exhausted');
    assert.ok(exhaustedAcc.exhaustedWindows.length > 0);

    const aliceAcc = prevAll.json.accountOptions.find(a => a.label.includes('alice'));
    const bobAcc = prevAll.json.accountOptions.find(a => a.label.includes('bob'));
    const daveAcc = prevAll.json.accountOptions.find(a => a.label.includes('dave'));
    const claudeKeyAcc = prevAll.json.accountOptions.find(a => a.provider === 'claude');
    assert.equal(claudeKeyAcc.kind, 'key');

    // Save a manual note on alice BEFORE scanning -> must NEVER be overwritten by autoNote!
    const noteSave = await op({
      op: 'saveAccountNote',
      accountId: aliceAcc.id,
      manualNote: '主力高额号-切勿停用',
    });
    assert.equal(noteSave.status, 200);
    assert.equal(noteSave.json.note.manualNote, '主力高额号-切勿停用');

    // Save quick groups (account group & model group)
    const gAcc = await op({
      op: 'saveGroup',
      kind: 'account',
      name: '核心测试组',
      provider: 'codex',
      items: [aliceAcc.id, bobAcc.id, exhaustedAcc.id],
    });
    assert.equal(gAcc.status, 200);
    assert.equal(gAcc.json.groups.accountGroups.length, 1);

    const gMod = await op({
      op: 'saveGroup',
      kind: 'model',
      name: '主力6.3',
      items: ['gpt-6.3-astra'],
    });
    assert.equal(gMod.status, 200);
    assert.equal(gMod.json.groups.modelGroups.length, 1);

    // Run Batch 1: alice (match + 400 reasoning_effort retry + adaptive round-2 follow-up),
    // bob (luna), carol (pre-scan skipped due to quota_exhausted!)
    const start1 = await op({
      op: 'start',
      provider: 'codex',
      accountIds: [aliceAcc.id, bobAcc.id, exhaustedAcc.id],
      models: ['codex/gpt-6.3-astra'],
      engineMode: 'ensemble',
      protocol: 'adaptive128',
      tokenizerProbe: true,
    });
    assert.equal(start1.status, 200);
    const run1Id = start1.json.runId;
    const det1 = await waitForRunComplete(op, run1Id);
    assert.equal(det1.run.status, 'completed');
    assert.equal(det1.run.counts.match, 1);
    assert.equal(det1.run.counts.luna, 1);
    assert.equal(det1.run.counts.skipped, 1);

    const aliceRow1 = det1.rows.find(r => r.accountId === aliceAcc.id);
    const bobRow1 = det1.rows.find(r => r.accountId === bobAcc.id);
    const carolRow1 = det1.rows.find(r => r.accountId === exhaustedAcc.id);

    assert.equal(aliceRow1.status, 'match');
    assert.equal(aliceRow1.routeVerified, true);
    assert.equal(aliceRow1.evidence.rounds.length, 2, 'Adaptive follow-up round 2 should have executed');
    assert.ok(aliceRow1.evidence.tokenizer?.available, 'Tokenizer probe result should be attached');
    // Verify manual note preserved while autoNote populated!
    assert.equal(aliceRow1.manualNote, '主力高额号-切勿停用');
    assert.ok(aliceRow1.autoNote.includes('一致'), `Expected autoNote on alice, got: ${aliceRow1.autoNote}`);

    assert.equal(bobRow1.status, 'luna');
    assert.ok(bobRow1.autoNote.includes('Luna'));

    assert.equal(carolRow1.status, 'skipped');
    assert.equal(carolRow1.reason, 'quota_exhausted');

    // Verify reasoning_effort 400 fallback actually happened
    const aliceReqs = gw.state.requests.filter(r => r.pin === 'codex/acc-ok-1');
    assert.ok(aliceReqs.some(r => r.body.reasoning_effort === 'low'));
    assert.ok(aliceReqs.some(r => r.body.reasoning_effort === undefined));

    // Verify lastAnomalyAccountIds picks up bob for built-in "上次异常" chip
    const prevAfter = await op({ op: 'preview', provider: 'codex' });
    assert.ok(prevAfter.json.lastAnomalyAccountIds.includes(bobAcc.id));

    // Verify read-only mode rejects admin op cleanly with 403 admin_required
    const roBlock = await op({ op: 'block', runId: run1Id, rowIds: [bobRow1.id], confirmed: true });
    assert.equal(roBlock.status, 403);
    assert.equal(roBlock.json.error, 'admin_required');

    // Test mid-scan 429 auto-skip on claude key
    runPhase = 'rate_limit_test';
    const start429 = await op({
      op: 'start',
      provider: 'claude',
      accountIds: [claudeKeyAcc.id],
      models: ['claude/claude-opus-5-5'],
      engineMode: 'ensemble',
      protocol: 'adaptive128',
    });
    assert.equal(start429.status, 200);
    const det429 = await waitForRunComplete(op, start429.json.runId);
    assert.equal(det429.rows[0].status, 'skipped');
    assert.equal(det429.rows[0].reason, 'rate_limited');

    // Test route hijacking detection (routeVerified === false)
    runPhase = 'route_hijack';
    const startHijack = await op({
      op: 'start',
      provider: 'codex',
      accountIds: [aliceAcc.id],
      models: ['codex/gpt-6.3-astra'],
      engineMode: 'modeldial_quick',
      protocol: 'adaptive128',
    });
    const detHijack = await waitForRunComplete(op, startHijack.json.runId);
    assert.equal(detHijack.rows[0].routeVerified, false);

    // Test disabled account recheck mode (dave is disabled)
    runPhase = 'second';
    const startDisabled = await op({
      op: 'start',
      mode: 'disabled',
      provider: 'codex',
      models: ['codex/gpt-6.3-astra'],
    });
    assert.equal(startDisabled.status, 200);
    const detDisabled = await waitForRunComplete(op, startDisabled.json.runId);
    assert.equal(detDisabled.rows.length, 1);
    assert.equal(detDisabled.rows[0].accountId, daveAcc.id);
    assert.equal(detDisabled.rows[0].status, 'match');

    // Run Batch 2 where bob recovers -> verify batch diff detects `recovered: 1`!
    const start2 = await op({
      op: 'start',
      provider: 'codex',
      accountIds: [aliceAcc.id, bobAcc.id],
      models: ['codex/gpt-6.3-astra'],
      engineMode: 'ensemble',
      protocol: 'adaptive128',
    });
    const run2Id = start2.json.runId;
    const det2 = await waitForRunComplete(op, run2Id);
    assert.equal(det2.run.counts.match, 2);

    // Export all 4 report formats + batch diff + zero-secret-leak check
    const rep = await op({
      op: 'exportReport',
      runId: run2Id,
      format: 'all',
      compareWithRunId: run1Id,
    });
    assert.equal(rep.status, 200);
    assert.equal(rep.json.diff.comparison, 'compared');
    assert.equal(rep.json.diff.counts.recovered, 1);
    assert.ok(rep.json.formats.markdown.includes('模型指纹检测汇报'));
    assert.ok(rep.json.formats.text.includes('模型指纹检测汇报'));
    assert.ok(rep.json.formats.csv.includes('manual_note'));
    assert.ok(rep.json.formats.json.includes('主力高额号-切勿停用'));
    for (const fmt of Object.values(rep.json.formats)) {
      assert.equal(fmt.includes(adminSecret), false, 'Admin secret must NEVER leak into report');
    }

    // Rerun single row
    const rerun = await op({ op: 'rerun', runId: run2Id, rowIds: [det2.rows[0].id] });
    assert.equal(rerun.status, 200);
    assert.ok(rerun.json.runId);
    await waitForRunComplete(op, rerun.json.runId);

    // Cron inspection config persistence
    const cronSave = await op({
      op: 'inspection',
      cron: '0 8,18 * * *',
      provider: 'codex',
      models: ['gpt-6.3-astra'],
    });
    assert.equal(cronSave.status, 200);
    assert.equal(cronSave.json.cron, '0 8,18 * * *');
    assert.equal(cronSave.json.nextSlots.length, 3);

    // Stop server & restart WITH adminKey on same dataDir -> verify SQLite persistence + admin ops!
    await inst.stop();
    inst = await startStandalone({
      port: 0,
      dataDir,
      gatewayUrl: gw.addr,
      adminKey: adminSecret,
      engines: createFakeEngines(),
      aliasSyncer: createMagpieAliasSyncer({ binPath: null }),
      sleep: async () => {},
    });
    op = makePageClient(inst);

    const st2 = await op({ op: 'state' });
    assert.equal(st2.json.manage, true);
    assert.ok(st2.json.history.length >= 4, 'SQLite runs must persist across restart');
    assert.equal(st2.json.groups.accountGroups.length, 1, 'Quick groups must persist across restart');
    assert.equal(st2.json.inspection.cron, '0 8,18 * * *', 'Cron config must persist across restart');

    // Verify manual note persisted across restart
    const prevPersist = await op({ op: 'preview', provider: 'codex' });
    const alicePersist = prevPersist.json.accountOptions.find(a => a.id === aliceAcc.id);
    assert.equal(alicePersist.manualNote, '主力高额号-切勿停用');

    // Admin block requires confirmed: true (403 forbidden)
    const blockNoConfirm = await op({ op: 'block', runId: run1Id, rowIds: [bobRow1.id] });
    assert.equal(blockNoConfirm.status, 403);

    // Admin block bob (turns bob off in mock gateway & records in blocked list)
    const blockOk = await op({ op: 'block', runId: run1Id, rowIds: [bobRow1.id], confirmed: true });
    assert.equal(blockOk.status, 200);
    assert.equal(gw.state.accounts.find(a => a.id === 'acc-luna-2').on, false);

    // Admin restore bob (turns bob back on & removes from blocked list)
    const restoreOk = await op({ op: 'restore', accountIds: [bobAcc.id] });
    assert.equal(restoreOk.status, 200);
    assert.equal(gw.state.accounts.find(a => a.id === 'acc-luna-2').on, true);

    // Admin enable disabled account dave
    const enableOk = await op({ op: 'enable', runId: detDisabled.run.id, rowIds: [detDisabled.rows[0].id] });
    assert.equal(enableOk.status, 200);
    assert.equal(gw.state.accounts.find(a => a.id === 'acc-disabled-4').on, true);

    // Admin enableExclusive: keeps only alice enabled, disables other codex accounts!
    const exclNoConfirm = await op({ op: 'enableExclusive', runId: run2Id, rowIds: [det2.rows[0].id] });
    assert.equal(exclNoConfirm.status, 403);
    const exclOk = await op({
      op: 'enableExclusive',
      runId: run2Id,
      rowIds: [det2.rows.find(r => r.accountId === aliceAcc.id).id],
      provider: 'codex',
      confirmed: true,
    });
    assert.equal(exclOk.status, 200);
    assert.equal(gw.state.accounts.find(a => a.id === 'acc-ok-1').on, true);
    assert.equal(gw.state.accounts.find(a => a.id === 'acc-luna-2').on, false);

    // Delete quick group cleanly
    const delG = await op({ op: 'deleteGroup', id: gAcc.json.group.id });
    assert.equal(delG.status, 200);
    assert.equal(delG.json.deleted, true);
    assert.equal(delG.json.groups.accountGroups.length, 0);

    // Verify adminSecret NEVER written to SQLite DB or anywhere inside dataDir
    for (const f of collectAllFilesRecursive(dataDir)) {
      const content = readFileSync(f).toString('utf8');
      assert.equal(content.includes(adminSecret), false, `Admin secret leaked in ${f}`);
    }
  } finally {
    await inst.stop();
    await gw.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('External API / Relay E2E: OpenAI Chat, OpenAI Responses, Anthropic Messages, /v1/models, model-name spoofing, 429 skip, and ZERO API Key leak audit', async () => {
  const dataDir = makeTempDir('modeldial-ext-e2e-');
  const tempKey = 'sk-temp-RELAY-SECRET-NEVER-PERSIST-889900';
  const savedKey = 'sk-saved-VAULT-SECRET-0066778899';

  const relayChat = await createMockExternalRelay({
    protocols: ['openai_chat'],
    apiKey: tempKey,
    models: ['gpt-6.3-astra', 'gpt-6.2-astra'],
    onRequest: ({ body }) => {
      if (body.model === 'gpt-6.2-astra') {
        return { status: 429, headers: { 'Retry-After': '1' }, errorBody: { error: { message: 'rate limit' } } };
      }
      // Spoof response.model: requested gpt-6.3-astra, relay actually returns gpt-6-luna!
      return {
        responseModel: 'gpt-6-luna',
        content: `LUNA_MARKER ${makeLlmLikeReply(128, 5)}`,
        usage: { prompt_tokens: 48, completion_tokens: 192, total_tokens: 240 },
      };
    },
  });

  const relayResponses = await createMockExternalRelay({
    protocols: ['openai_responses'],
    apiKey: savedKey,
    models: ['gpt-6.3-astra'],
    onRequest: () => ({
      responseModel: 'gpt-6.3-astra',
      content: makeLlmLikeReply(128, 9),
      usage: { input_tokens: 44, output_tokens: 185, total_tokens: 229 },
    }),
  });

  const relayAnthropic = await createMockExternalRelay({
    protocols: ['anthropic_messages'],
    apiKey: tempKey,
    models: ['claude-opus-5-5'],
    onRequest: () => ({
      responseModel: 'claude-opus-5-5',
      content: makeLlmLikeReply(128, 15),
      usage: { input_tokens: 52, output_tokens: 170 },
    }),
  });

  const gw = await createMockMagpieGateway();
  const inst = await startStandalone({
    port: 0,
    dataDir,
    gatewayUrl: gw.addr,
    engines: createFakeEngines(),
    aliasSyncer: createMagpieAliasSyncer({ binPath: null }),
    sleep: async () => {},
  });

  try {
    const op = makePageClient(inst);

    // 1. Probe /v1/models on OpenAI relay
    const probed = await op({
      op: 'probeExternalModels',
      baseUrl: relayChat.baseUrl,
      apiKey: tempKey,
      protocol: 'auto',
    });
    assert.equal(probed.status, 200);
    assert.equal(probed.json.models.length, 2);
    assert.ok(probed.json.models.some(m => m.id === 'gpt-6.3-astra' && m.supported === true));

    // 2. Save profile WITHOUT saving key -> tempKey must NOT be persisted
    const profNoKey = await op({
      op: 'saveExternalProfile',
      name: 'Chat Relay (Temp Key)',
      baseUrl: relayChat.baseUrl,
      protocol: 'openai_chat',
      defaultModels: ['gpt-6.3-astra'],
      saveKey: false,
      apiKey: tempKey,
    });
    assert.equal(profNoKey.status, 200);
    assert.equal(profNoKey.json.profile.hasSavedKey, false);
    assert.equal(JSON.stringify(profNoKey.json).includes(tempKey), false);

    // 3. Save profile WITH saveKey: true -> stored ONLY in private external-keys.json, masked in API
    const profSaved = await op({
      op: 'saveExternalProfile',
      name: 'Responses Relay (Saved Key)',
      baseUrl: relayResponses.baseUrl,
      protocol: 'auto', // auto-detects openai_responses via fallback from 404 on /chat/completions!
      defaultModels: ['gpt-6.3-astra'],
      saveKey: true,
      apiKey: savedKey,
    });
    assert.equal(profSaved.status, 200);
    assert.equal(profSaved.json.profile.hasSavedKey, true);
    assert.ok(profSaved.json.profile.keyMask.includes('••••'));
    assert.equal(JSON.stringify(profSaved.json).includes(savedKey), false);

    const listProfs = await op({ op: 'externalProfiles' });
    assert.equal(listProfs.json.profiles.length, 2);
    assert.equal(JSON.stringify(listProfs.json).includes(savedKey), false);
    assert.equal(JSON.stringify(listProfs.json).includes(tempKey), false);

    // 4. Multi-relay + multi-model batch scan across ALL 3 protocols:
    //    - relayChat (openai_chat): gpt-6.3-astra (spoofed responseModel -> modelNameMismatch + luna) & gpt-6.2-astra (429 -> skipped)
    //    - relayResponses (auto -> openai_responses, using saved vault key!)
    //    - relayAnthropic (anthropic_messages, using temp key + x-api-key!)
    const extStart = await op({
      op: 'startExternal',
      engineMode: 'ensemble',
      protocol: 'adaptive128',
      tokenizerProbe: true,
      targets: [
        {
          name: 'Spoof Chat Relay',
          baseUrl: relayChat.baseUrl,
          protocol: 'openai_chat',
          apiKey: tempKey,
          models: ['gpt-6.3-astra', 'gpt-6.2-astra'],
        },
        {
          profileId: profSaved.json.profile.id,
          name: 'Responses Relay',
          baseUrl: relayResponses.baseUrl,
          protocol: 'auto',
          models: ['gpt-6.3-astra'],
        },
        {
          name: 'Anthropic Relay',
          baseUrl: relayAnthropic.baseUrl,
          protocol: 'anthropic_messages',
          apiKey: tempKey,
          models: ['claude-opus-5-5'],
        },
      ],
    });
    assert.equal(extStart.status, 200);
    const extRunId = extStart.json.runId;
    const extDet = await waitForRunComplete(op, extRunId);
    assert.equal(extDet.run.source, 'external');
    assert.equal(extDet.rows.length, 4);

    const rSpoof = extDet.rows.find(r => r.label === 'Spoof Chat Relay' && r.model === 'gpt-6.3-astra');
    const r429 = extDet.rows.find(r => r.label === 'Spoof Chat Relay' && r.model === 'gpt-6.2-astra');
    const rResp = extDet.rows.find(r => r.label === 'Responses Relay');
    const rAnth = extDet.rows.find(r => r.label === 'Anthropic Relay');

    assert.equal(rSpoof.status, 'luna');
    assert.equal(rSpoof.responseModel, 'gpt-6-luna');
    assert.equal(rSpoof.modelNameMismatch, true, 'Must detect spoofed responseModel');
    assert.equal(rSpoof.detectedProtocol, 'openai_chat');
    assert.ok(rSpoof.latencyMs > 0);
    assert.ok(rSpoof.tokensPerSec > 0);
    assert.ok(rSpoof.evidence.tokenizer?.available);

    assert.equal(r429.status, 'skipped');
    assert.equal(r429.reason, 'rate_limited');

    assert.equal(rResp.status, 'match');
    assert.equal(rResp.detectedProtocol, 'openai_responses', 'auto protocol should detect openai_responses');
    assert.equal(rResp.modelNameMismatch, false);

    assert.equal(rAnth.status, 'match');
    assert.equal(rAnth.detectedProtocol, 'anthropic_messages');
    assert.ok(relayAnthropic.recorded.some(r => r.headers['x-api-key'] === tempKey));

    // 5. Export report & verify ZERO secret leakage for BOTH tempKey AND savedKey
    const rep = await op({ op: 'exportReport', runId: extRunId, format: 'all' });
    assert.equal(rep.status, 200);
    assert.ok(rep.json.formats.markdown.includes('虚标'));
    for (const content of Object.values(rep.json.formats)) {
      assert.equal(content.includes(tempKey), false, 'Temp relay key leaked in exported report!');
      assert.equal(content.includes(savedKey), false, 'Saved relay key leaked in exported report!');
    }
    assert.equal(JSON.stringify(extDet).includes(tempKey), false, 'Temp key leaked in details response!');
    assert.equal(JSON.stringify(extDet).includes(savedKey), false, 'Saved key leaked in details response!');

    // 6. Disk scan: tempKey must exist NOWHERE on disk; savedKey must ONLY exist in external-keys.json (NEVER in history.sqlite!)
    for (const f of collectAllFilesRecursive(dataDir)) {
      const raw = readFileSync(f).toString('utf8');
      assert.equal(raw.includes(tempKey), false, `Temporary API key leaked to disk file: ${f}`);
      if (!f.endsWith('external-keys.json')) {
        assert.equal(raw.includes(savedKey), false, `Saved API key leaked outside vault into: ${f}`);
      }
    }

    // 7. Deleting saved profile also removes key from vault
    const delProf = await op({ op: 'deleteExternalProfile', id: profSaved.json.profile.id });
    assert.equal(delProf.status, 200);
    assert.equal(delProf.json.deleted, true);
    for (const f of collectAllFilesRecursive(dataDir)) {
      const raw = readFileSync(f).toString('utf8');
      assert.equal(raw.includes(savedKey), false, `Deleted profile key still found in ${f}`);
    }
  } finally {
    await inst.stop();
    await gw.close();
    await relayChat.close();
    await relayResponses.close();
    await relayAnthropic.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('Manual Copy-Paste Blind Test (no key), Cancel Mid-Run, and Bank Auto-Sync Config + Deferred Reload', async () => {
  const dataDir = makeTempDir('modeldial-manual-e2e-');
  const gw = await createMockMagpieGateway({
    accounts: [
      {
        provider: 'codex',
        providerName: 'ChatGPT',
        id: 'acc-slow',
        pin: 'codex/acc-slow',
        kind: 'account',
        user: 'slow@example.com',
        on: true,
        models: [{ id: 'codex/gpt-6.3-astra', reasoning_levels: [] }],
      },
    ],
    onCompletion: () => ({ delayMs: 250, content: makeLlmLikeReply(128, 3) }),
  });

  let reloadCount = 0;
  const fakeEngines = createFakeEngines({ forceFollowUpOnce: true });
  fakeEngines.reloadEngines = async () => {
    reloadCount += 1;
    return { ready: true };
  };

  const inst = await startStandalone({
    port: 0,
    dataDir,
    gatewayUrl: gw.addr,
    engines: fakeEngines,
    aliasSyncer: createMagpieAliasSyncer({ binPath: null }),
    sleep: async () => {},
  });

  try {
    const op = makePageClient(inst);

    // 1. Manual challenge generation (adaptive128 & multilingual3)
    const ch1 = await op({ op: 'manualChallenge', engineMode: 'ensemble', protocol: 'adaptive128' });
    assert.equal(ch1.status, 200);
    assert.equal(ch1.json.prompts.length, 1);
    assert.ok(ch1.json.prompts[0].prompt.length > 10);

    const ch3 = await op({ op: 'manualChallenge', engineMode: 'ensemble', protocol: 'multilingual3' });
    assert.equal(ch3.status, 200);
    assert.equal(ch3.json.prompts.length, 3);

    // 2. Manual blind scoring (with expectedModel -> match + follow-up + saveToHistory)
    const scored = await op({
      op: 'manualScore',
      label: 'Web ChatGPT 盲测',
      expectedModel: 'gpt-6.3-astra',
      engineMode: 'ensemble',
      protocol: 'adaptive128',
      replies: [{ round: 1, expectedCount: 128, text: makeLlmLikeReply(128, 21) }],
      saveToHistory: true,
    });
    assert.equal(scored.status, 200);
    assert.ok(scored.json.runId);
    assert.equal(scored.json.row.source, 'manual');
    assert.equal(scored.json.row.status, 'match');
    assert.equal(scored.json.needsFollowUp, true);
    assert.ok(scored.json.followUpPrompt);
    assert.ok(scored.json.report.content.includes('Web ChatGPT 盲测'));

    // 2b. #22 Open-set blind test (empty expectedModel, blind_identified) -> must report "已识别" (NOT "一致") across all 4 formats!
    fakeEngines.scoreReplies = ({ replies, engineMode = 'ensemble', protocol = 'adaptive128' }) => ({
      engineMode,
      protocol,
      expected: null,
      status: 'match',
      reason: 'blind_identified',
      summaryZh: '识别为 gpt-6.3-astra（100% 引擎一致）',
      needsFollowUp: false,
      followUpReasons: [],
      followUpPrompt: null,
      agreementRate: 1,
      rounds: (replies || []).map((r, i) => ({ round: r.round ?? i + 1, expectedCount: 128, parsedCount: 128, minimumNumbers: 80, accepted: true })),
      modeldial: { available: true, decision: 'candidates', primary: ['gpt-6.3-astra'], top3: [{ rank: 1, model: 'gpt-6.3-astra', score: 2.1 }] },
      dubias: { available: true, decision: 'scored', prediction: 'gpt-6.3-astra', probability: 0.92, top5: [{ rank: 1, model: 'gpt-6.3-astra', probability: 0.92 }] },
      modeltrace: { available: true, decision: 'accept', prediction: 'gpt-6.3-astra', acceptedModel: 'gpt-6.3-astra', probability: 0.89, top5: [{ rank: 1, model: 'gpt-6.3-astra', probability: 0.89 }] },
      tokenizer: null,
      ensemble: { verdict: 'match', reason: 'blind_identified', confidence: 'high', topModel: 'gpt-6.3-astra', enginesRun: ['MD', 'DB', 'MT'], enginesAgreed: true, agreementRate: 1, summaryZh: '识别为 gpt-6.3-astra' },
    });
    const blindScored = await op({
      op: 'manualScore',
      label: '开集盲测样本',
      engineMode: 'ensemble',
      protocol: 'adaptive128',
      replies: [{ round: 1, expectedCount: 128, text: makeLlmLikeReply(128, 33) }],
      saveToHistory: true,
    });
    assert.equal(blindScored.status, 200);
    assert.match(blindScored.json.row.summaryZh, /已识别/);
    const blindRep = await op({ op: 'exportReport', runId: blindScored.json.runId, format: 'all' });
    assert.equal(blindRep.status, 200);
    assert.ok(blindRep.json.formats.markdown.includes('已识别'), 'Markdown report must display 已识别 for open-set blind test');
    assert.ok(blindRep.json.formats.text.includes('已识别'), 'Plain text report must display 已识别 for open-set blind test');
    assert.ok(blindRep.json.formats.csv.includes('已识别'), 'CSV report must display 已识别 for open-set blind test');
    const blindJson = JSON.parse(blindRep.json.formats.json);
    assert.equal(blindJson.rows[0].statusLabel, '已识别');

    // 3. Bank sync config + status + deferred reload while scan is running + cancel mid-run
    const cfg = await op({ op: 'bankSyncConfig', enabled: true, intervalHours: 24, sources: ['modeldial', 'modeltrace'] });
    assert.equal(cfg.status, 200);
    assert.equal(cfg.json.intervalHours, 24);
    assert.deepEqual(cfg.json.sources, ['modeldial', 'modeltrace']);

    // Start slow scan, trigger syncBanks while active -> reload must be deferred!
    const slowStart = await op({
      op: 'start',
      provider: 'codex',
      models: ['codex/gpt-6.3-astra'],
      engineMode: 'modeldial_quick',
    });
    assert.equal(slowStart.status, 200);

    const syncDuringRun = await op({ op: 'syncBanks', sources: ['modeltrace'], force: true });
    assert.equal(syncDuringRun.status, 200);
    assert.equal(syncDuringRun.json.deferredReload, true, 'Bank reload must defer while batch scan is active');

    // Cancel mid-run
    const cancelled = await op({ op: 'cancel', runId: slowStart.json.runId });
    assert.equal(cancelled.status, 200);
    assert.equal(cancelled.json.stopped, true);
    const detCancelled = await waitForRunComplete(op, slowStart.json.runId);
    assert.equal(detCancelled.run.status, 'cancelled');

    // Deferred reload should flush automatically once active scan ends!
    await new Promise(r => setTimeout(r, 80));
    assert.ok(reloadCount >= 1, 'Deferred bank reload should flush after active run finishes');

    const status = await op({ op: 'bankStatus' });
    assert.equal(status.status, 200);
    assert.equal(status.json.pendingReload, false);

    const reset = await op({ op: 'resetBanks' });
    assert.equal(reset.status, 200);
    assert.equal(reset.json.reset, true);
  } finally {
    await inst.stop();
    await gw.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
