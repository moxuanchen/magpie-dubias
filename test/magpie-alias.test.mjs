import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  MAX_MAGPIE_ALIAS_LENGTH,
  composeMagpieAlias,
  createMagpieAliasSyncer,
  detectMagpieCli,
  formatAliasStatusTag,
  hasPluginAliasTag,
  planAliasRevert,
  shortModelForAlias,
  stripPluginAliasTag,
} from '../src/magpie-alias.js';
import { createStore } from '../src/store.js';
import { startStandalone } from '../src/index.js';
import { createMockMagpieGateway } from './helpers/mock-gateway.mjs';

function makeTempDir(prefix = 'modeldial-alias-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeLlmLikeReply(count = 128, seed = 17) {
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
  return async function pageOp(body) {
    const res = await fetch(`${instance.url}/v1/page`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-ModelDial-Page': instance.pageToken,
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
    if (json?.run && json.run.status !== 'running') return json;
    await new Promise(r => setTimeout(r, 35));
  }
  throw new Error(`Timed out waiting for run ${runId}`);
}

function createFakeEngines() {
  const catalog = [
    {
      id: 'gpt-6.3-astra',
      displayName: 'gpt-6.3-astra',
      family: 'gpt',
      familyName: 'GPT',
      engines: ['MD', 'DB', 'MT'],
      engineIds: { modeldial: 'gpt-6.3-astra', dubias: 'gpt-6.3-astra', modeltrace: 'gpt-6.3-astra' },
      mergedGroup: null,
      aliases: [],
    },
    {
      id: 'claude-opus-5-5',
      displayName: 'claude-opus-5-5',
      family: 'claude',
      familyName: 'Claude',
      engines: ['MD', 'DB', 'MT'],
      engineIds: { modeldial: 'claude-opus-5-5', dubias: 'claude-opus-5-5', modeltrace: 'claude-opus-5-5' },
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
      combinedVersion: 'alias-test-v1',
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
    generateChallenges: async ({ engineMode = 'ensemble', protocol = 'adaptive128' } = {}) => ({
      challengeSetId: `alias-${protocol}`,
      engineMode,
      protocol,
      prompts: [
        {
          round: 1,
          id: 'r1',
          language: 'en',
          expectedCount: 128,
          range: [1, 355],
          minimumNumbers: 80,
          prompt: 'Output 128 integers between 1 and 355.',
        },
      ],
      followUpPrompt: null,
      instructions: 'Send directly.',
    }),
    scoreReplies: ({ replies, expectedModel, engineMode = 'ensemble', protocol = 'adaptive128' }) => {
      const exp = norm(expectedModel);
      const firstText = replies?.[0]?.text || '';
      let verdict = 'match';
      let topModel = exp || 'gpt-6.3-astra';
      if (firstText.includes('LUNA_MARKER')) {
        verdict = 'luna';
        topModel = 'gpt-6-luna';
      } else if (firstText.includes('CLOSE_MARKER')) {
        verdict = 'close';
        topModel = 'gpt-6.2-astra';
      } else if (firstText.includes('MISMATCH_MARKER')) {
        verdict = 'mismatch';
        topModel = 'gpt-5.6-luna';
      }
      return {
        engineMode,
        protocol,
        expected: byId.has(exp) ? exp : null,
        status: verdict,
        reason: verdict === 'luna' ? 'luna_downgrade_detected' : verdict,
        summaryZh: `${verdict} · ${topModel}`,
        needsFollowUp: false,
        followUpReasons: [],
        followUpPrompt: null,
        agreementRate: 1,
        rounds: [{ round: 1, expectedCount: 128, parsedCount: 128, minimumNumbers: 80, accepted: true }],
        modeldial: { available: true, decision: 'candidates', primary: [topModel], top3: [{ rank: 1, model: topModel, score: 2.0 }] },
        dubias: { available: true, decision: 'scored', prediction: topModel, probability: 0.91, top5: [{ rank: 1, model: topModel, probability: 0.91 }] },
        modeltrace: { available: true, decision: 'accept', prediction: topModel, acceptedModel: topModel, probability: 0.88, top5: [{ rank: 1, model: topModel, probability: 0.88 }] },
        tokenizer: null,
        ensemble: {
          verdict,
          confidence: 'high',
          topModel,
          enginesRun: ['MD', 'DB', 'MT'],
          agreementRate: 1,
          lunaSuspected: verdict === 'luna',
          summaryZh: `${verdict} · ${topModel}`,
        },
      };
    },
  };
}

/**
 * Create a mock `execFileImpl` backed by the mock Magpie gateway's in-memory accounts array.
 * NEVER touches real Magpie binaries or real logins.json!
 */
function createGatewayBackedExecFile(gw, { failUsers = new Set(), delayMs = 0 } = {}) {
  const calls = [];
  let inFlight = 0;
  let maxInFlight = 0;

  const execFileImpl = (file, args, options, cb) => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    const snapshot = { file, args: [...args], options: { ...options } };
    calls.push(snapshot);

    const finish = () => {
      inFlight -= 1;
      if (args[0] === 'accounts' && args[1] === 'alias') {
        const [, , agent, email, actionOrAlias] = args;
        if (failUsers.has(email)) {
          const err = Object.assign(new Error('mock cli failed'), { code: 1, stderr: 'simulated failure' });
          cb(err, '', 'simulated failure');
          return;
        }
        const acc = gw.state.accounts.find(a => a.kind === 'account' && a.provider === agent && a.user === email);
        if (!acc) {
          const err = Object.assign(new Error('account not found'), { code: 1, stderr: 'not found' });
          cb(err, '', 'not found');
          return;
        }
        if (actionOrAlias === '--clear') {
          delete acc.label;
        } else {
          acc.label = actionOrAlias;
        }
      }
      cb(null, 'ok', '');
    };

    if (delayMs > 0) setTimeout(finish, delayMs);
    else queueMicrotask(finish);
  };

  return {
    execFileImpl,
    calls,
    getMaxInFlight: () => maxInFlight,
  };
}

test('formatAliasStatusTag & shortModelForAlias cover all verdicts, blind tests, manualNote, and sanitization', () => {
  assert.equal(shortModelForAlias('codex/gpt-6.3-astra'), '6.3-astra');
  assert.equal(shortModelForAlias('claude/claude-opus-5-5'), 'claude-opus-5-5');
  assert.equal(shortModelForAlias('codex/gpt-very-long-model-name-exceeding-limit-12345').length <= 22, true);

  assert.equal(formatAliasStatusTag({ status: 'match', expected: 'codex/gpt-6.3-astra' }), '一致 6.3-astra');
  assert.equal(formatAliasStatusTag({ status: 'close', expected: 'gpt-6.3-astra' }), '相近 6.3-astra');
  assert.equal(formatAliasStatusTag({ status: 'luna', expected: 'gpt-6.3-astra', topModel: 'gpt-6-luna' }), 'Luna降智');
  assert.equal(formatAliasStatusTag({ status: 'mismatch', expected: 'gpt-6.3-astra', topModel: 'gpt-5.6-luna' }), '不符→5.6-luna');
  assert.equal(formatAliasStatusTag({ status: 'mismatch', expected: 'gpt-6.3-astra' }), '型号不符');
  assert.equal(formatAliasStatusTag({ status: 'review', expected: 'gpt-6.3-astra' }), '待复核');
  assert.equal(formatAliasStatusTag({ status: 'skipped', reason: 'rate_limited' }), '限流跳过');
  assert.equal(formatAliasStatusTag({ status: 'skipped', reason: 'quota_exhausted' }), '额度用完');
  assert.equal(formatAliasStatusTag({ status: 'skipped', reason: 'other' }), '已跳过');
  assert.equal(formatAliasStatusTag({ status: 'failed', reason: 'timeout' }), '检测失败');
  assert.equal(formatAliasStatusTag({ status: 'blind_identified', topModel: 'gpt-6.3-astra' }), '已识别 6.3-astra');
  assert.equal(formatAliasStatusTag({ status: 'match', reason: 'blind_identified', topModel: 'codex/gpt-6.3-astra' }), '已识别 6.3-astra');

  // Manual note standalone & combined + injection sanitization (brackets / newlines / control chars stripped)
  assert.equal(formatAliasStatusTag({ manualNote: '高额备用' }), '备注 高额备用');
  assert.equal(
    formatAliasStatusTag({ status: 'match', expected: 'gpt-6.3-astra', manualNote: '高额[VIP]\r\n\u0000\u200B测试' }),
    '一致 6.3-astra·高额VIP 测试',
  );
  const sanitized = formatAliasStatusTag({ status: 'mismatch', topModel: 'bad[model]\n\r\tname' });
  assert.equal(/[\[\]\r\n\u0000]/.test(sanitized), false);
});

test('stripPluginAliasTag & hasPluginAliasTag strip only plugin trailing tags and preserve user brackets', () => {
  const tags = [
    '一致 6.3-astra',
    '相近 6.3-astra',
    'Luna降智',
    '型号不符',
    '不符→5.6-luna',
    '待复核',
    '限流跳过',
    '额度用完',
    '已跳过',
    '检测失败',
    '已识别 6.3-astra',
    '备注 主力',
  ];
  for (const tag of tags) {
    assert.equal(hasPluginAliasTag(`主力1号[${tag}]`), true, `Expected hasPluginAliasTag true for [${tag}]`);
    assert.equal(stripPluginAliasTag(`主力1号[${tag}]`), '主力1号');
    assert.equal(stripPluginAliasTag(`user@example.com [${tag}]`), 'user@example.com');
  }

  // Accidental stacked plugin tags are all peeled cleanly
  assert.equal(stripPluginAliasTag('主力1号[一致 6.3-astra][Luna降智]'), '主力1号');

  // User-owned brackets MUST stay completely intact
  assert.equal(hasPluginAliasTag('[VIP] 主力1号'), false);
  assert.equal(stripPluginAliasTag('[VIP] 主力1号'), '[VIP] 主力1号');
  assert.equal(stripPluginAliasTag('[VIP] 主力1号[一致 6.3-astra]'), '[VIP] 主力1号');
  assert.equal(stripPluginAliasTag('Team[US] 主力[自定义]'), 'Team[US] 主力[自定义]');
  assert.equal(stripPluginAliasTag('Team[US] 主力[自定义][Luna降智]'), 'Team[US] 主力[自定义]');
});

test('composeMagpieAlias handles alias-free, custom alias, repeated scans, external renames, length cap, and sanitization', () => {
  // 1. Account with NO alias (label === email or empty)
  const noAlias1 = composeMagpieAlias({
    currentLabel: 'user@example.com',
    email: 'user@example.com',
    savedBaseAlias: null,
    statusTag: '一致 6.3-astra',
  });
  assert.deepEqual(noAlias1, {
    alias: 'user@example.com[一致 6.3-astra]',
    baseAlias: '',
    hadCustomAlias: false,
  });

  const noAliasEmpty = composeMagpieAlias({
    currentLabel: '',
    email: 'user@example.com',
    savedBaseAlias: null,
    statusTag: '一致 6.3-astra',
  });
  assert.deepEqual(noAliasEmpty, {
    alias: 'user@example.com[一致 6.3-astra]',
    baseAlias: '',
    hadCustomAlias: false,
  });

  // 2. Account WITH custom alias (`主力1号`)
  const custom1 = composeMagpieAlias({
    currentLabel: '主力1号',
    email: 'user@example.com',
    savedBaseAlias: null,
    statusTag: '一致 6.3-astra',
  });
  assert.deepEqual(custom1, {
    alias: '主力1号[一致 6.3-astra]',
    baseAlias: '主力1号',
    hadCustomAlias: true,
  });

  // 3. Repeated scans overwrite [状态] in-place, NEVER stacking [...][...]
  const customRepeat = composeMagpieAlias({
    currentLabel: custom1.alias,
    email: 'user@example.com',
    savedBaseAlias: custom1.baseAlias,
    statusTag: 'Luna降智',
  });
  assert.deepEqual(customRepeat, {
    alias: '主力1号[Luna降智]',
    baseAlias: '主力1号',
    hadCustomAlias: true,
  });
  assert.equal(customRepeat.alias.includes(']['), false);

  const noAliasRepeat = composeMagpieAlias({
    currentLabel: noAlias1.alias,
    email: 'user@example.com',
    savedBaseAlias: noAlias1.baseAlias,
    statusTag: '限流跳过',
  });
  assert.deepEqual(noAliasRepeat, {
    alias: 'user@example.com[限流跳过]',
    baseAlias: '',
    hadCustomAlias: false,
  });
  assert.equal(noAliasRepeat.alias.includes(']['), false);

  // 4. User changes custom alias externally in Magpie (`主力1号[一致 6.3-astra]` -> `备用A`)
  const extRename = composeMagpieAlias({
    currentLabel: '备用A',
    email: 'user@example.com',
    savedBaseAlias: '主力1号',
    statusTag: '相近 6.3-astra',
  });
  assert.deepEqual(extRename, {
    alias: '备用A[相近 6.3-astra]',
    baseAlias: '备用A',
    hadCustomAlias: true,
  });

  // User clears custom alias externally back to email
  const extCleared = composeMagpieAlias({
    currentLabel: 'user@example.com',
    email: 'user@example.com',
    savedBaseAlias: '主力1号',
    statusTag: '相近 6.3-astra',
  });
  assert.deepEqual(extCleared, {
    alias: 'user@example.com[相近 6.3-astra]',
    baseAlias: '',
    hadCustomAlias: false,
  });

  // 5. Length cap <= 80 chars & recovery of full savedBaseAlias on re-sync
  const longBase = '超长自定义账号别名_'.repeat(8); // 72 chars
  const capped = composeMagpieAlias({
    currentLabel: longBase,
    email: 'long@example.com',
    savedBaseAlias: null,
    statusTag: '一致 6.3-astra',
  });
  assert.ok(capped.alias.length <= MAX_MAGPIE_ALIAS_LENGTH, `Alias length ${capped.alias.length} must be <= ${MAX_MAGPIE_ALIAS_LENGTH}`);
  assert.equal(capped.baseAlias, longBase, 'baseAlias preserves full untruncated original alias');

  const reSyncedLong = composeMagpieAlias({
    currentLabel: capped.alias,
    email: 'long@example.com',
    savedBaseAlias: capped.baseAlias,
    statusTag: 'Luna降智',
  });
  assert.ok(reSyncedLong.alias.length <= MAX_MAGPIE_ALIAS_LENGTH);
  assert.equal(reSyncedLong.baseAlias, longBase);
  assert.match(reSyncedLong.alias, /\[Luna降智\]$/);

  // 6. Control chars & brackets in statusTag are stripped cleanly
  const dirtyTag = composeMagpieAlias({
    currentLabel: '主力1号\r\n\u0007',
    email: 'user@example.com',
    savedBaseAlias: null,
    statusTag: '一致 [6.3]\r\n--evil',
  });
  assert.equal(dirtyTag.alias, '主力1号[一致 6.3 --evil]');
  assert.equal(/[\r\n\u0000-\u001f]/.test(dirtyTag.alias), false);
});

test('planAliasRevert restores original custom alias or emits --clear for alias-free accounts', () => {
  // Originally alias-free -> --clear
  const clearPlan = planAliasRevert({
    agent: 'codex',
    currentLabel: 'user@example.com[一致 6.3-astra]',
    email: 'user@example.com',
    savedBaseAlias: '',
  });
  assert.deepEqual(clearPlan, {
    mode: 'clear',
    args: ['accounts', 'alias', 'codex', 'user@example.com', '--clear'],
    restoredLabel: '',
  });

  // Originally custom alias -> restore exact original alias
  const restorePlan = planAliasRevert({
    agent: 'codex',
    currentLabel: '主力1号[一致 6.3-astra]',
    email: 'user@example.com',
    savedBaseAlias: '主力1号',
  });
  assert.deepEqual(restorePlan, {
    mode: 'restore',
    args: ['accounts', 'alias', 'codex', 'user@example.com', '主力1号'],
    restoredLabel: '主力1号',
  });

  // Externally renamed alias with plugin tag -> restores latest custom alias
  const renamedRestore = planAliasRevert({
    agent: 'codex',
    currentLabel: '备用A[相近 6.3-astra]',
    email: 'user@example.com',
    savedBaseAlias: '主力1号',
  });
  assert.deepEqual(renamedRestore, {
    mode: 'restore',
    args: ['accounts', 'alias', 'codex', 'user@example.com', '备用A'],
    restoredLabel: '备用A',
  });

  // Truncated long custom alias recovers full savedBaseAlias
  const longBase = 'A'.repeat(75);
  const truncatedCurrent = `${'A'.repeat(65)}[Luna降智]`;
  const longRestore = planAliasRevert({
    agent: 'codex',
    currentLabel: truncatedCurrent,
    email: 'long@example.com',
    savedBaseAlias: longBase,
  });
  assert.equal(longRestore.mode, 'restore');
  assert.equal(longRestore.restoredLabel, longBase);
  assert.deepEqual(longRestore.args, ['accounts', 'alias', 'codex', 'long@example.com', longBase]);
});

test('createMagpieAliasSyncer: arg-array execFile safety, injection guards, serialization, non-throwing errors, and detectMagpieCli', async () => {
  // 1. detectMagpieCli checks MAGPIE_BIN, Windows LOCALAPPDATA, macOS, and PATH without executing anything
  const winDetected = detectMagpieCli({
    platform: 'win32',
    env: { LOCALAPPDATA: 'C:\\MockLocal' },
    existsSyncImpl: p => p.endsWith('magpie.com'),
    statSyncImpl: () => ({ isFile: () => true }),
  });
  assert.equal(winDetected.available, true);
  assert.ok(winDetected.binPath.endsWith('magpie.com'));

  const macDetected = detectMagpieCli({
    platform: 'darwin',
    env: {},
    existsSyncImpl: p => p === '/Applications/Magpie.app/Contents/MacOS/magpie',
    statSyncImpl: () => ({ isFile: () => true }),
    accessSyncImpl: () => {},
  });
  assert.equal(macDetected.available, true);
  assert.equal(macDetected.binPath, '/Applications/Magpie.app/Contents/MacOS/magpie');

  const envDetected = detectMagpieCli({
    platform: 'win32',
    env: { MAGPIE_BIN: 'C:\\Custom\\magpie.com' },
    existsSyncImpl: p => p === 'C:\\Custom\\magpie.com',
    statSyncImpl: () => ({ isFile: () => true }),
  });
  assert.deepEqual(envDetected, { available: true, binPath: 'C:\\Custom\\magpie.com' });

  const notFound = detectMagpieCli({
    platform: 'win32',
    env: { LOCALAPPDATA: 'C:\\Empty', PATH: '' },
    homeDir: 'C:\\EmptyHome',
    existsSyncImpl: () => false,
    statSyncImpl: () => ({ isFile: () => false }),
  });
  assert.deepEqual(notFound, { available: false, binPath: null });

  // 2. Arg-array invocation, shell metachar safety, flag injection rejection, & strict serialization
  const recorded = [];
  let inFlight = 0;
  let peakInFlight = 0;

  const mockExecFile = (file, args, options, cb) => {
    inFlight += 1;
    peakInFlight = Math.max(peakInFlight, inFlight);
    recorded.push({ file, args: [...args], options: { ...options } });
    setTimeout(() => {
      inFlight -= 1;
      if (args[3] === 'fail@example.com') {
        cb(Object.assign(new Error('exit 1'), { code: 1, stderr: 'boom\nmultiline' }), '', 'boom\nmultiline');
        return;
      }
      cb(null, 'updated', '');
    }, 15);
  };

  const syncer = createMagpieAliasSyncer({
    binPath: '/mock/magpie',
    execFileImpl: mockExecFile,
    timeoutMs: 9_000,
  });
  assert.equal(syncer.available, true);

  // Shell metacharacters stay inert inside a single array element (no shell interpolation)
  const metaRes = await syncer.syncAccount({
    agent: 'codex',
    email: 'safe@example.com',
    kind: 'account',
    currentLabel: '$(whoami); rm -rf / & | `id`',
    statusTag: '一致 6.3-astra',
  });
  assert.equal(metaRes.ok, true);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].file, '/mock/magpie');
  assert.deepEqual(recorded[0].args, [
    'accounts',
    'alias',
    'codex',
    'safe@example.com',
    '$(whoami); rm -rf / & | `id`[一致 6.3-astra]',
  ]);
  assert.equal(recorded[0].options.windowsHide, true);
  assert.equal(recorded[0].options.timeout, 9_000);
  assert.equal(recorded[0].options.shell, undefined);

  // Reject flag injection & invalid agent/email/alias without spawning execFile
  const callsBeforeReject = recorded.length;
  assert.equal((await syncer.setAlias('codex; whoami', 'a@b.com', 'ok')).error, 'invalid_agent');
  assert.equal((await syncer.setAlias('codex', '--clear', 'ok')).error, 'invalid_email');
  assert.equal((await syncer.setAlias('codex', 'a@b.com', '--clear')).error, 'invalid_alias');
  assert.equal((await syncer.syncAccount({ agent: 'codex', email: 'a@b.com', kind: 'key', statusTag: '一致' })).error, 'not_subscription_account');
  assert.equal((await syncer.syncAccount({ agent: 'codex', email: '', kind: 'account', statusTag: '一致' })).error, 'not_subscription_account');
  assert.equal(recorded.length, callsBeforeReject, 'Rejected inputs must never invoke execFile');

  // Unchanged alias skips redundant subprocess
  const unchanged = await syncer.syncAccount({
    agent: 'codex',
    email: 'safe@example.com',
    kind: 'account',
    currentLabel: 'safe@example.com[一致 6.3-astra]',
    statusTag: '一致 6.3-astra',
  });
  assert.equal(unchanged.ok, true);
  assert.equal(unchanged.unchanged, true);
  assert.equal(recorded.length, callsBeforeReject);

  // Concurrent batch calls are serialized (peakInFlight === 1) and CLI failure never throws
  const [c1, c2, c3] = await Promise.all([
    syncer.syncAccount({ agent: 'codex', email: 'u1@example.com', currentLabel: 'u1@example.com', statusTag: '一致 6.3-astra' }),
    syncer.syncAccount({ agent: 'codex', email: 'fail@example.com', currentLabel: 'fail@example.com', statusTag: 'Luna降智' }),
    syncer.revertAccount({ agent: 'codex', email: 'u1@example.com', currentLabel: 'u1@example.com[一致 6.3-astra]', savedBaseAlias: '' }),
  ]);
  assert.equal(peakInFlight, 1, 'Alias CLI invocations must be strictly serialized');
  assert.equal(c1.ok, true);
  assert.equal(c2.ok, false);
  assert.equal(c2.error, 'boom multiline');
  assert.equal(c3.ok, true);
  assert.equal(c3.mode, 'clear');

  // Disabled syncer (`binPath: null`) never spawns anything
  const disabled = createMagpieAliasSyncer({ binPath: null, execFileImpl: mockExecFile });
  assert.equal(disabled.available, false);
  const skipRes = await disabled.syncAccount({ agent: 'codex', email: 'x@y.com', currentLabel: 'x@y.com', statusTag: '一致' });
  assert.equal(skipRes.ok, false);
  assert.equal(skipRes.skipped, true);
  assert.equal(skipRes.error, 'cli_unavailable');
});

test('SQLite store migration safely adds magpie alias columns to legacy account_notes table', () => {
  const dataDir = makeTempDir('modeldial-alias-mig-');
  const dbPath = join(dataDir, 'legacy.sqlite');
  try {
    // Seed a pre-feature legacy database without magpieBaseAlias / magpieSyncedAlias / magpieSyncedAt
    const rawDb = new DatabaseSync(dbPath);
    rawDb.exec(`
      CREATE TABLE account_notes (
        accountId TEXT PRIMARY KEY,
        manualNote TEXT NOT NULL DEFAULT '',
        autoNote TEXT NOT NULL DEFAULT '',
        autoTag TEXT NOT NULL DEFAULT '',
        lastVerdict TEXT,
        lastModel TEXT,
        updatedAt INTEGER NOT NULL
      );
      INSERT INTO account_notes (accountId, manualNote, autoNote, autoTag, lastVerdict, lastModel, updatedAt)
      VALUES ('acc-legacy', '老备注', '一致 · 6.3-astra 12/26', 'match', 'match', 'gpt-6.3-astra', 1700000000000);
    `);
    rawDb.close();

    const store = createStore(dbPath);
    try {
      const legacy = store.getAccountNote('acc-legacy');
      assert.equal(legacy.manualNote, '老备注');
      assert.equal(legacy.magpieBaseAlias, '');
      assert.equal(legacy.magpieSyncedAlias, '');
      assert.equal(legacy.magpieSyncedAt, null);
      assert.equal(store.countSyncedMagpieNotes(), 0);

      const updated = store.setMagpieAliasState({
        accountId: 'acc-legacy',
        magpieBaseAlias: '主力1号',
        magpieSyncedAlias: '主力1号[一致 6.3-astra]',
        magpieSyncedAt: 1700000005000,
        nowMs: 1700000005000,
      });
      assert.equal(updated.manualNote, '老备注', 'setMagpieAliasState must preserve existing manualNote');
      assert.equal(updated.magpieBaseAlias, '主力1号');
      assert.equal(updated.magpieSyncedAlias, '主力1号[一致 6.3-astra]');
      assert.equal(store.countSyncedMagpieNotes(), 1);
      assert.equal(store.listSyncedMagpieNotes().length, 1);

      // saveAccountNote & upsertAutoNote aliases preserve magpie columns cleanly
      const afterManual = store.saveAccountNote({ accountId: 'acc-legacy', manualNote: '新手动备注' });
      assert.equal(afterManual.manualNote, '新手动备注');
      assert.equal(afterManual.magpieSyncedAlias, '主力1号[一致 6.3-astra]');

      const afterAuto = store.upsertAutoNote({
        accountId: 'acc-legacy',
        autoNote: 'Luna降智 12/27',
        autoTag: 'luna',
        lastVerdict: 'luna',
        lastModel: 'gpt-6.3-astra',
      });
      assert.equal(afterAuto.manualNote, '新手动备注');
      assert.equal(afterAuto.magpieSyncedAlias, '主力1号[一致 6.3-astra]');
    } finally {
      store.close();
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('Scanner E2E: auto-sync, baseLabel dedup, in-place overwrite, external rename, syncMagpieAlias toggle, applyBatchNotes, saveAccountNote, clearMagpieAliases, and CLI failure resilience', async () => {
  const dataDir = makeTempDir('modeldial-alias-e2e-');
  let phase = 'scan1';

  const gw = await createMockMagpieGateway({
    accounts: [
      {
        provider: 'codex',
        providerName: 'ChatGPT',
        id: 'acc-custom-1',
        pin: 'codex/acc-custom-1',
        kind: 'account',
        user: 'alice@example.com',
        label: '主力1号',
        plan: 'plus',
        on: true,
        models: [{ id: 'codex/gpt-6.3-astra', reasoning_levels: ['low'] }],
      },
      {
        provider: 'codex',
        providerName: 'ChatGPT',
        id: 'acc-noalias-2',
        pin: 'codex/acc-noalias-2',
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
        provider: 'claude',
        providerName: 'Claude',
        id: 'key-claude-1',
        pin: 'claude/key-claude-1',
        kind: 'key',
        label: 'Anthropic Key',
        on: true,
        models: [{ id: 'claude/claude-opus-5-5', reasoning_levels: [] }],
      },
    ],
    quotas: [
      {
        provider: 'codex',
        kind: 'subscription',
        pin: 'codex/acc-exhausted-3',
        user: 'carol@example.com',
        windows: [{ name: '5h', remaining: 0, used: 100, resetsAt: new Date(Date.now() + 3600_000).toISOString() }],
      },
    ],
    onCompletion: ({ pin }) => {
      if (pin === 'codex/acc-noalias-2' && phase === 'scan1') {
        return { content: `LUNA_MARKER ${makeLlmLikeReply(128, 3)}` };
      }
      if (pin === 'codex/acc-custom-1' && phase === 'ext_rename') {
        return { content: `CLOSE_MARKER ${makeLlmLikeReply(128, 5)}` };
      }
      if (pin === 'codex/acc-noalias-2' && phase === 'scan_rate_limit') {
        return { status: 429, headers: { 'Retry-After': '1' }, errorMessage: 'Too Many Requests' };
      }
      return { content: makeLlmLikeReply(128, 9) };
    },
  });

  const failUsers = new Set();
  const mockCli = createGatewayBackedExecFile(gw, { failUsers, delayMs: 5 });
  const aliasSyncer = createMagpieAliasSyncer({
    binPath: '/mock/magpie',
    execFileImpl: mockCli.execFileImpl,
  });

  const inst = await startStandalone({
    port: 0,
    dataDir,
    gatewayUrl: gw.addr,
    engines: createFakeEngines(),
    aliasSyncer,
    sleep: async () => {},
  });

  try {
    const op = makePageClient(inst);

    // 1. Default state: syncMagpieAlias === true, magpieAlias.available === true, syncedCount === 0
    const st0 = await op({ op: 'state' });
    assert.equal(st0.status, 200);
    assert.equal(st0.json.settings.syncMagpieAlias, true);
    assert.deepEqual(st0.json.magpieAlias, { available: true, syncedCount: 0 });

    const prev0 = await op({ op: 'preview', provider: 'all', includeDisabled: true });
    const aliceOpt = prev0.json.accountOptions.find(a => a.label === '主力1号');
    const bobOpt = prev0.json.accountOptions.find(a => a.label === 'bob@example.com');
    const carolOpt = prev0.json.accountOptions.find(a => a.label === 'carol@example.com');
    const claudeOpt = prev0.json.accountOptions.find(a => a.provider === 'claude');
    assert.ok(aliceOpt && bobOpt && carolOpt && claudeOpt);

    // 2. Scan 1 with syncMagpieAlias: true across all accounts (including API key & quota-exhausted account)
    const start1 = await op({
      op: 'start',
      provider: 'all',
      models: ['gpt-6.3-astra', 'claude-opus-5-5'],
      engineMode: 'ensemble',
      protocol: 'adaptive128',
    });
    assert.equal(start1.status, 200);
    const det1 = await waitForRunComplete(op, start1.json.runId);
    assert.equal(det1.run.status, 'completed');

    // Verify exact labels written into mock Magpie accounts:
    const gwAlice = gw.state.accounts.find(a => a.id === 'acc-custom-1');
    const gwBob = gw.state.accounts.find(a => a.id === 'acc-noalias-2');
    const gwCarol = gw.state.accounts.find(a => a.id === 'acc-exhausted-3');
    const gwClaude = gw.state.accounts.find(a => a.id === 'key-claude-1');

    assert.equal(gwAlice.label, '主力1号[一致 6.3-astra]');
    assert.equal(gwBob.label, 'bob@example.com[Luna降智]');
    assert.equal(gwCarol.label, 'carol@example.com[额度用完]');
    assert.equal(gwClaude.label, 'Anthropic Key', 'API key accounts must NEVER be mutated by alias CLI');
    assert.equal(mockCli.calls.some(c => c.args[2] === 'claude'), false);
    assert.equal(mockCli.getMaxInFlight(), 1, 'All CLI calls during concurrent scan must serialize');

    // Verify state.magpieAlias.syncedCount === 3
    const st1 = await op({ op: 'state' });
    assert.deepEqual(st1.json.magpieAlias, { available: true, syncedCount: 3 });

    // Verify preview & details expose deduplicated baseLabel alongside full label & magpieSyncedAlias
    const prev1 = await op({ op: 'preview', provider: 'codex' });
    const pAlice = prev1.json.accountOptions.find(a => a.id === aliceOpt.id);
    const pBob = prev1.json.accountOptions.find(a => a.id === bobOpt.id);
    assert.equal(pAlice.label, '主力1号[一致 6.3-astra]');
    assert.equal(pAlice.baseLabel, '主力1号');
    assert.equal(pAlice.magpieBaseAlias, '主力1号');
    assert.equal(pAlice.magpieSyncedAlias, '主力1号[一致 6.3-astra]');
    assert.equal(typeof pAlice.magpieSyncedAt, 'number');

    assert.equal(pBob.label, 'bob@example.com[Luna降智]');
    assert.equal(pBob.baseLabel, 'bob@example.com');
    assert.equal(pBob.magpieBaseAlias, '');
    assert.equal(pBob.magpieSyncedAlias, 'bob@example.com[Luna降智]');

    const det1After = await op({ op: 'details', runId: start1.json.runId, limit: 100 });
    const rowAlice = det1After.json.rows.find(r => r.accountId === aliceOpt.id);
    const rowBob = det1After.json.rows.find(r => r.accountId === bobOpt.id);
    assert.equal(rowAlice.baseLabel, '主力1号');
    assert.equal(rowAlice.magpieSyncedAlias, '主力1号[一致 6.3-astra]');
    assert.equal(rowBob.baseLabel, 'bob@example.com');
    assert.equal(rowBob.magpieSyncedAlias, 'bob@example.com[Luna降智]');

    // 3. Repeated scan: bob hits 429 rate limit -> overwrites [Luna降智] to [限流跳过] in-place (NEVER stacked!)
    phase = 'scan_rate_limit';
    const start2 = await op({
      op: 'start',
      provider: 'codex',
      accountIds: [bobOpt.id],
      models: ['gpt-6.3-astra'],
    });
    await waitForRunComplete(op, start2.json.runId);
    assert.equal(gwBob.label, 'bob@example.com[限流跳过]');
    assert.equal(gwBob.label.includes(']['), false);

    // 4. External user rename in Magpie: user renames `主力1号[一致 6.3-astra]` -> `备用A`
    gwAlice.label = '备用A';
    phase = 'ext_rename';
    const start3 = await op({
      op: 'start',
      provider: 'codex',
      accountIds: [aliceOpt.id],
      models: ['gpt-6.3-astra'],
    });
    await waitForRunComplete(op, start3.json.runId);
    assert.equal(gwAlice.label, '备用A[相近 6.3-astra]');
    const prev3 = await op({ op: 'preview', provider: 'codex' });
    const pAlice3 = prev3.json.accountOptions.find(a => a.id === aliceOpt.id);
    assert.equal(pAlice3.baseLabel, '备用A');
    assert.equal(pAlice3.magpieBaseAlias, '备用A');

    // 5. Disable syncMagpieAlias in settings -> scan updates SQLite autoNote ONLY, 0 CLI calls!
    const setOff = await op({ op: 'settings', syncMagpieAlias: false });
    assert.equal(setOff.status, 200);
    assert.equal(setOff.json.syncMagpieAlias, false);

    phase = 'recovered';
    const callsBeforeOff = mockCli.calls.length;
    const start4 = await op({
      op: 'start',
      provider: 'codex',
      accountIds: [bobOpt.id],
      models: ['gpt-6.3-astra'],
    });
    const det4 = await waitForRunComplete(op, start4.json.runId);
    assert.equal(det4.rows[0].status, 'match');
    assert.ok(det4.rows[0].autoNote.includes('一致'));
    assert.equal(mockCli.calls.length, callsBeforeOff, 'When syncMagpieAlias is false, scan must NOT call alias CLI');
    assert.equal(gwBob.label, 'bob@example.com[限流跳过]', 'Live Magpie label untouched when syncMagpieAlias is false');

    // applyBatchNotes without syncMagpie respects settings.syncMagpieAlias === false
    const batchOff = await op({ op: 'applyBatchNotes', runId: start4.json.runId });
    assert.equal(batchOff.status, 200);
    assert.equal(batchOff.json.updated, 1);
    assert.equal(batchOff.json.magpieSynced, 0);
    assert.equal(mockCli.calls.length, callsBeforeOff);

    // applyBatchNotes WITH explicit syncMagpie: true overrides and syncs bob to [一致 6.3-astra]
    const batchOn = await op({ op: 'applyBatchNotes', runId: start4.json.runId, syncMagpie: true });
    assert.equal(batchOn.status, 200);
    assert.equal(batchOn.json.updated, 1);
    assert.equal(batchOn.json.magpieSynced, 1);
    assert.equal(batchOn.json.magpieFailed, 0);
    assert.equal(gwBob.label, 'bob@example.com[一致 6.3-astra]');

    // 6. saveAccountNote with syncToMagpie: true & clearMagpieTag: true
    const noteSync = await op({
      op: 'saveAccountNote',
      accountId: aliceOpt.id,
      manualNote: 'VIP稳定',
      syncToMagpie: true,
    });
    assert.equal(noteSync.status, 200);
    assert.equal(noteSync.json.magpieSync.ok, true);
    assert.equal(gwAlice.label, '备用A[相近 6.3-astra·VIP稳定]');

    // Single-account revert via saveAccountNote({ clearMagpieTag: true }) restores `备用A`
    const noteClear = await op({
      op: 'saveAccountNote',
      accountId: aliceOpt.id,
      clearMagpieTag: true,
    });
    assert.equal(noteClear.status, 200);
    assert.equal(noteClear.json.magpieSync.ok, true);
    assert.equal(noteClear.json.magpieSync.mode, 'restore');
    assert.equal(noteClear.json.magpieSync.restoredLabel, '备用A');
    assert.equal(gwAlice.label, '备用A');
    assert.equal(noteClear.json.magpieAlias.syncedCount, 2);

    // 7. Partial clearMagpieAliases (subset: bob only) invokes --clear and leaves carol synced
    const clearBob = await op({ op: 'clearMagpieAliases', accountIds: [bobOpt.id] });
    assert.equal(clearBob.status, 200);
    assert.equal(clearBob.json.reverted, 1);
    assert.equal(clearBob.json.failed, 0);
    assert.equal(clearBob.json.magpieAlias.syncedCount, 1);
    assert.equal(gwBob.label, undefined, 'Alias-free account must be reverted via --clear');
    assert.equal(gwCarol.label, 'carol@example.com[额度用完]', 'Unspecified account stays synced');

    // Re-sync alice via settings=true + scan, then test CLI failure resilience (carol fails revert, alice succeeds)
    await op({ op: 'settings', syncMagpieAlias: true });
    const start5 = await op({
      op: 'start',
      provider: 'codex',
      accountIds: [aliceOpt.id],
      models: ['gpt-6.3-astra'],
    });
    await waitForRunComplete(op, start5.json.runId);
    assert.equal(gwAlice.label, '备用A[一致 6.3-astra]');

    // Simulate CLI failure on carol during full clearMagpieAliases -> must NOT crash, reports failed: 1, reverted: 1
    failUsers.add('carol@example.com');
    const clearMixed = await op({ op: 'clearMagpieAliases' });
    assert.equal(clearMixed.status, 200);
    assert.equal(clearMixed.json.reverted, 1);
    assert.equal(clearMixed.json.failed, 1);
    assert.equal(gwAlice.label, '备用A', 'Custom alias restored cleanly');
    assert.equal(clearMixed.json.magpieAlias.syncedCount, 1, 'Failed carol remains tracked for retry');

    // Recover CLI & finish clearing carol
    failUsers.clear();
    const clearAll = await op({ op: 'clearMagpieAliases' });
    assert.equal(clearAll.status, 200);
    assert.equal(clearAll.json.reverted, 1);
    assert.equal(clearAll.json.failed, 0);
    assert.equal(gwCarol.label, undefined);
    assert.equal(clearAll.json.magpieAlias.syncedCount, 0);

    // Verify scan also stays resilient when CLI fails during scan completion
    failUsers.add('alice@example.com');
    const startFailCli = await op({
      op: 'start',
      provider: 'codex',
      accountIds: [aliceOpt.id],
      models: ['gpt-6.3-astra'],
    });
    const detFailCli = await waitForRunComplete(op, startFailCli.json.runId);
    assert.equal(detFailCli.run.status, 'completed', 'CLI alias sync failure must never fail/crash a scan');
    assert.equal(detFailCli.rows[0].status, 'match');
  } finally {
    await inst.stop();
    await gw.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
