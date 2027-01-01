import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { startStandalone } from '../src/index.js';
import { createMagpieAliasSyncer } from '../src/magpie-alias.js';
import { createMockMagpieGateway } from './helpers/mock-gateway.mjs';
import { createMiniDomFromHtml } from './helpers/mini-dom.mjs';

const __dirname = resolve(fileURLToPath(new URL('.', import.meta.url)));
const pluginRoot = resolve(__dirname, '..');
const webDir = join(pluginRoot, 'web');
const bootDir = join(pluginRoot, 'boot');
const srcDir = join(pluginRoot, 'src');

function makeTempDir(prefix = 'magpie-dubias-fe-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function rawHttpRequest({ port, method = 'GET', path = '/', headers = {}, body = null }) {
  return new Promise((resolveReq, rejectReq) => {
    const req = http.request(
      { hostname: '127.0.0.1', port, method, path, headers },
      res => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => {
          resolveReq({
            status: res.statusCode,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', rejectReq);
    if (body !== null) req.write(body);
    req.end();
  });
}

test('Live HTTP smoke test: static assets, CSP, Host/Origin/token enforcement, CORS preflight, and /v1/page round-trip', async () => {
  const dataDir = makeTempDir();
  const gw = await createMockMagpieGateway({
    accounts: [
      {
        provider: 'codex',
        providerName: 'ChatGPT',
        id: 'smoke-1',
        pin: 'codex/smoke-1',
        kind: 'account',
        user: 'smoke@example.com',
        plan: 'plus',
        on: true,
        models: [{ id: 'codex/gpt-6.3-astra', reasoning_levels: ['low'] }],
      },
    ],
  });

  const inst = await startStandalone({
    port: 0,
    dataDir,
    gatewayUrl: gw.addr,
    aliasSyncer: createMagpieAliasSyncer({ binPath: null }),
    webDir,
  });

  try {
    // 1. GET / injects 43-char token and strips __PAGE_KEY__
    const indexRes = await fetch(`${inst.url}/`);
    assert.equal(indexRes.status, 200);
    assert.match(indexRes.headers.get('content-type') || '', /text\/html/i);
    const html = await indexRes.text();
    assert.equal(html.includes('__PAGE_KEY__'), false, '__PAGE_KEY__ placeholder must be replaced');
    const metaMatch = /<meta\s+name="magpie-dubias-page"\s+content="([a-z0-9_-]{43})"/i.exec(html);
    assert.ok(metaMatch, 'Injected <meta name="magpie-dubias-page"> token must be 43-char base64url');
    const injectedToken = metaMatch[1];
    assert.equal(injectedToken, inst.pageToken);

    // 2. Security headers & CSP (strict, no unsafe-inline, WebView2 frame-ancestors present)
    assert.equal(indexRes.headers.get('cache-control'), 'no-store');
    assert.equal(indexRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(indexRes.headers.get('referrer-policy'), 'no-referrer');
    const csp = indexRes.headers.get('content-security-policy') || '';
    assert.match(csp, /default-src 'none'/);
    assert.equal(csp.includes('unsafe-inline'), false, 'CSP must not allow unsafe-inline');
    assert.equal(csp.includes('unsafe-eval'), false, 'CSP must not allow unsafe-eval');
    assert.match(csp, /frame-ancestors[^;]*wails\.localhost/);
    assert.match(csp, /frame-ancestors[^;]*127\.0\.0\.1:\*/);

    // 3. All static web assets served with correct Content-Type
    for (const [assetPath, expectedMime] of [
      ['/palette.css', /text\/css/i],
      ['/style.css', /text\/css/i],
      ['/app.js', /javascript/i],
      ['/sample-cards.js', /javascript/i],
      ['/report-view.js', /javascript/i],
      ['/detail-modal.js', /javascript/i],
      ['/liquid-glass.js', /javascript/i],
      ['/fl-dropdown.js', /javascript/i],
    ]) {
      const r = await fetch(`${inst.url}${assetPath}`);
      assert.equal(r.status, 200, `${assetPath} should return 200`);
      assert.match(r.headers.get('content-type') || '', expectedMime);
      const body = await r.text();
      assert.ok(body.length > 100, `${assetPath} should be non-empty`);
    }

    // 4. Path traversal & forbidden files blocked
    for (const badPath of ['/../package.json', '/%2e%2e/package.json', '/index.html', '/nonexistent.js']) {
      const r = await rawHttpRequest({
        port: inst.port,
        path: badPath,
        headers: { Host: `127.0.0.1:${inst.port}` },
      });
      assert.equal(r.status, 404, `Path ${badPath} must return 404`);
    }

    // 5. Host header spoofing blocked (DNS rebinding guard)
    const badHost = await rawHttpRequest({
      port: inst.port,
      path: '/',
      headers: { Host: 'evil.attacker.local' },
    });
    assert.equal(badHost.status, 403, 'Non-loopback Host header must be rejected with 403');

    // 6. CORS preflight for sandboxed Magpie iframe (Origin: null)
    const preflight = await rawHttpRequest({
      port: inst.port,
      method: 'OPTIONS',
      path: '/v1/page',
      headers: { Host: `127.0.0.1:${inst.port}`, Origin: 'null' },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers['access-control-allow-origin'], 'null');
    assert.match(preflight.headers['access-control-allow-headers'] || '', /X-Magpie-Dubias-Page/i);

    // 7. Page token & Origin & Content-Type enforcement on /v1/page
    const noToken = await fetch(`${inst.url}/v1/page`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ op: 'state' }),
    });
    assert.equal(noToken.status, 403);
    assert.equal((await noToken.json()).error, 'page_expired');

    const badToken = await fetch(`${inst.url}/v1/page`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Magpie-Dubias-Page': 'a'.repeat(43) },
      body: JSON.stringify({ op: 'state' }),
    });
    assert.equal(badToken.status, 403);

    const badOrigin = await rawHttpRequest({
      port: inst.port,
      method: 'POST',
      path: '/v1/page',
      headers: {
        Host: `127.0.0.1:${inst.port}`,
        Origin: 'https://evil.example',
        'Content-Type': 'application/json',
        'X-Magpie-Dubias-Page': injectedToken,
      },
      body: JSON.stringify({ op: 'state' }),
    });
    assert.equal(badOrigin.status, 403);

    const badCt = await fetch(`${inst.url}/v1/page`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain', 'X-Magpie-Dubias-Page': injectedToken },
      body: JSON.stringify({ op: 'state' }),
    });
    assert.equal(badCt.status, 415);

    // 8. Valid /v1/page round-trip (`state` & `preview`) against mock gateway
    const okState = await fetch(`${inst.url}/v1/page`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Magpie-Dubias-Page': injectedToken },
      body: JSON.stringify({ op: 'state' }),
    });
    assert.equal(okState.status, 200);
    const stJson = await okState.json();
    assert.equal(stJson.connected, true);
    assert.ok(stJson.banks?.ready);
    assert.ok(stJson.banks?.engines?.dubias?.modelCount >= 89);
    assert.equal(stJson.banks?.engines?.modeldial, undefined);
    assert.equal(stJson.banks?.engines?.modeltrace, undefined);

    const okPreview = await fetch(`${inst.url}/v1/page`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Magpie-Dubias-Page': injectedToken },
      body: JSON.stringify({ op: 'preview', provider: 'codex' }),
    });
    assert.equal(okPreview.status, 200);
    const prevJson = await okPreview.json();
    assert.equal(prevJson.accountOptions.length, 1);
    assert.equal(prevJson.modelOptions.some(m => m.id === 'gpt-6.3-astra'), true);

    // 9. Real-engine round-trip: manualChallenge -> manualScore -> exportReport (Dubias single engine)
    const chRes = await fetch(`${inst.url}/v1/page`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Magpie-Dubias-Page': injectedToken },
      body: JSON.stringify({ op: 'manualChallenge', engineMode: 'dubias', protocol: 'multilingual3' }),
    });
    assert.equal(chRes.status, 200);
    const chJson = await chRes.json();
    assert.equal(chJson.prompts.length, 3);

    // 9a. Lightweight op:'live' endpoint works cleanly when idle
    const liveIdleRes = await fetch(`${inst.url}/v1/page`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Magpie-Dubias-Page': injectedToken },
      body: JSON.stringify({ op: 'live' }),
    });
    assert.equal(liveIdleRes.status, 200);
    const liveIdleJson = await liveIdleRes.json();
    assert.equal(liveIdleJson.active, null);
    assert.equal(liveIdleJson.progress, null);

    const lowPool = [7, 14, 19, 27, 37, 42, 52, 64, 73, 83, 88, 95, 119, 128, 137, 146];
    const highPool = [204, 213, 231, 247, 268, 279, 289, 294, 305, 312, 319, 333, 341, 349];
    const reply300 = seed => Array.from({ length: 300 }, (_, i) => (i % 2 === 0 ? lowPool[((i + seed) * 3) % lowPool.length] : highPool[((i + seed) * 5) % highPool.length])).join(', ');
    const scRes = await fetch(`${inst.url}/v1/page`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Magpie-Dubias-Page': injectedToken },
      body: JSON.stringify({
        op: 'manualScore',
        label: 'Real Engine Smoke',
        expectedModel: 'codex/gpt-6.3-astra',
        engineMode: 'dubias',
        protocol: 'multilingual3',
        replies: [
          { round: 1, expectedCount: 300, prompt: chJson.prompts[0].prompt, text: reply300(0) },
          { round: 2, expectedCount: 300, prompt: chJson.prompts[1].prompt, text: reply300(5) },
          { round: 3, expectedCount: 300, prompt: chJson.prompts[2].prompt, text: reply300(11) },
        ],
        saveToHistory: true,
      }),
    });
    assert.equal(scRes.status, 200);
    const scJson = await scRes.json();
    assert.ok(scJson.runId);
    assert.equal(scJson.row.evidence.dubias.available, true);
    assert.equal(scJson.row.evidence.dubias.rerankUsed, true);
    assert.equal(scJson.row.evidence.rounds.length, 3);
    assert.equal(scJson.row.evidence.rounds[0].prompt, chJson.prompts[0].prompt);
    assert.ok(scJson.row.evidence.rounds[0].replyText.length > 100);
    assert.equal(scJson.row.evidence.modeldial, undefined);
    assert.equal(scJson.row.evidence.modeltrace, undefined);
    assert.equal(JSON.stringify(scJson.report).includes('[object Object]'), false);
    const repRes = await fetch(`${inst.url}/v1/page`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Magpie-Dubias-Page': injectedToken },
      body: JSON.stringify({ op: 'exportReport', runId: scJson.runId, format: 'all' }),
    });
    assert.equal(repRes.status, 200);
    const repJson = await repRes.json();
    assert.equal(repJson.formats.markdown.includes('[object Object]'), false);
    const parsedExport = JSON.parse(repJson.formats.json);
    assert.ok(parsedExport.rows[0].engines.dubias);
    assert.equal(parsedExport.rows[0].engines.modeldial, undefined);
    assert.equal(parsedExport.rows[0].engines.modeltrace, undefined);
  } finally {
    await inst.stop();
    await gw.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('Static Security Audit: zero XSS sinks, zero external CDNs, zero inline handlers, valid UTF-8, Windows compatibility', () => {
  const webFiles = readdirSync(webDir).map(f => join(webDir, f));
  const bootFiles = readdirSync(bootDir).map(f => join(bootDir, f));

  // 1. Zero unsafe DOM / XSS sinks in web/*.js and boot/*.js
  const xssPatterns = [
    /\.\s*innerHTML\b/,
    /\.\s*outerHTML\b/,
    /\binsertAdjacentHTML\s*\(/,
    /\bdocument\.write\s*\(/,
    /\beval\s*\(/,
    /\bnew\s+Function\s*\(/,
  ];
  for (const f of [...webFiles, ...bootFiles].filter(p => p.endsWith('.js') || p.endsWith('.mjs'))) {
    const code = readFileSync(f, 'utf8');
    assert.equal(code.includes('\uFFFD'), false, `Mojibake replacement char found in ${f}`);
    for (const re of xssPatterns) {
      assert.equal(re.test(code), false, `Unsafe XSS sink ${re} found in ${f}`);
    }
  }

  // 2. Zero external CDN URLs, inline style="", or inline event handlers in web/index.html, web/palette.css & web/style.css
  const indexHtml = readFileSync(join(webDir, 'index.html'), 'utf8');
  const styleCss = readFileSync(join(webDir, 'style.css'), 'utf8');
  const paletteCss = readFileSync(join(webDir, 'palette.css'), 'utf8');
  const openBraces = (styleCss.match(/\{/g) || []).length;
  const closeBraces = (styleCss.match(/\}/g) || []).length;
  assert.equal(openBraces, closeBraces, `web/style.css braces must be balanced (${openBraces} vs ${closeBraces})`);
  const palOpen = (paletteCss.match(/\{/g) || []).length;
  const palClose = (paletteCss.match(/\}/g) || []).length;
  assert.equal(palOpen, palClose, `web/palette.css braces must be balanced (${palOpen} vs ${palClose})`);
  assert.equal(indexHtml.includes('\uFFFD'), false, 'Mojibake found in web/index.html');
  assert.equal(styleCss.includes('\uFFFD'), false, 'Mojibake found in web/style.css');
  assert.equal(paletteCss.includes('\uFFFD'), false, 'Mojibake found in web/palette.css');
  assert.equal(/\sstyle\s*=/i.test(indexHtml), false, 'Inline style="..." attributes forbidden in web/index.html');
  assert.equal(/\son[a-z]+\s*=/i.test(indexHtml), false, 'Inline event handlers forbidden under strict CSP');
  assert.equal(/<script[^>]+src\s*=\s*["']https?:\/\//i.test(indexHtml), false, 'External script CDN forbidden');
  assert.equal(/<link[^>]+href\s*=\s*["']https?:\/\//i.test(indexHtml), false, 'External stylesheet CDN forbidden');
  assert.equal(/@import\s+url\s*\(\s*["']?https?:\/\//i.test(styleCss), false, 'External CSS @import forbidden');
  assert.equal(/@import\s+url\s*\(\s*["']?https?:\/\//i.test(paletteCss), false, 'External CSS @import forbidden in palette.css');

  // 3. Windows compatibility audit across src/**/*.js
  const srcFiles = [];
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.js') || entry.name.endsWith('.mjs')) srcFiles.push(full);
    }
  };
  walk(srcDir);

  for (const f of srcFiles) {
    const code = readFileSync(f, 'utf8');
    assert.equal(code.includes('\uFFFD'), false, `Mojibake found in ${f}`);
    assert.equal(/\bO_NONBLOCK\b/.test(code), false, `Windows-unsafe O_NONBLOCK found in ${f}`);
    // Every process.getuid() call must be guarded by typeof process.getuid === 'function' or isPosixUid()
    if (code.includes('process.getuid(')) {
      assert.ok(
        code.includes("typeof process.getuid === 'function'") || code.includes('typeof process.getuid'),
        `Unguarded process.getuid() found in ${f}`,
      );
    }
  }
});

test('Frontend-Backend API Contract, DOM Wiring & Minimalist UI (#11) Audit', () => {
  const indexHtml = readFileSync(join(webDir, 'index.html'), 'utf8');
  const appJs = readFileSync(join(webDir, 'app.js'), 'utf8');
  const reportViewJs = readFileSync(join(webDir, 'report-view.js'), 'utf8');
  const detailModalJs = readFileSync(join(webDir, 'detail-modal.js'), 'utf8');
  const scannerJs = readFileSync(join(srcDir, 'scanner.js'), 'utf8');

  // 1. Every DOM id referenced via el('id') / $('#id') / getElementById('id') in web/*.js must exist in web/index.html
  const htmlIds = new Set([...indexHtml.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]));
  const frontendCode = `${appJs}\n${reportViewJs}\n${detailModalJs}`;
  const queriedIds = new Set([
    ...[...frontendCode.matchAll(/\bel\(\s*['"]([a-zA-Z0-9_-]+)['"]\s*\)/g)].map(m => m[1]),
    ...[...frontendCode.matchAll(/\$\(\s*['"]#([a-zA-Z0-9_-]+)['"]\s*\)/g)].map(m => m[1]),
    ...[...frontendCode.matchAll(/getElementById\(\s*['"]([a-zA-Z0-9_-]+)['"]\s*\)/g)].map(m => m[1]),
    ...[...frontendCode.matchAll(/querySelector\(\s*['"]#([a-zA-Z0-9_-]+)['"]\s*\)/g)].map(m => m[1]),
  ]);
  assert.ok(queriedIds.size >= 85, `Expected >= 85 DOM ID references, found ${queriedIds.size}`);
  const missingIds = [...queriedIds].filter(id => !htmlIds.has(id));
  assert.deepEqual(missingIds, [], `web/*.js queries missing DOM IDs: ${missingIds.join(', ')}`);

  // 1b. Decluttered main screen + Dubias SampleCard / Unified Settings IDs present
  for (const removedId of [
    'accountPicker',
    'accountMatches',
    'invertAccountSelection',
    'refreshResultsBtn',
    'copyTextBtn',
    'exportJsonBtn',
    'exportCsvBtn',
    'openScheduleBtn',
    'openBanksBtn',
    'adminBadge',
    'kpiStrip',
    'reportBtnGroup',
  ]) {
    assert.equal(htmlIds.has(removedId), false, `Removed main-screen clutter ID #${removedId} should not remain in web/index.html`);
  }
  for (const addedId of [
    'accountPager',
    'modelSearchWrap',
    'batchSelectShell',
    'filterActionBar',
    'bulkActionsBar',
    'tableFooter',
    'liveSampleStage',
    'liveSampleGrid',
    'liveLaneTabs',
    'singleResultView',
    'singleSampleStrip',
    'singleResultHero',
    'settingsTabs',
    'settingsPaneGeneral',
    'settingsPaneAppearance',
    'settingsPaneSchedule',
    'settingsPaneMaintenance',
  ]) {
    assert.ok(htmlIds.has(addedId), `Expected UI ID #${addedId} must exist in web/index.html`);
  }
  assert.equal(indexHtml.includes('brand-mark'), false, 'Decorative 3-dot .brand-mark should be removed from header');
  assert.equal(indexHtml.includes('手动勾选账号'), false, 'Redundant nested <details> account summary should be removed');
  for (const modalExportId of ['dialogCopyMdBtn', 'dialogCopyTextBtn', 'dialogDownloadJsonBtn', 'dialogDownloadCsvBtn']) {
    assert.ok(htmlIds.has(modalExportId), `Full export control #${modalExportId} must remain inside Settings maintenance tab`);
  }

  // 2. Every /v1/page `op` called via send('op', ...) in web/*.js must exist in src/scanner.js dispatch
  const backendOps = new Set([
    ...[...scannerJs.matchAll(/op\s*===\s*['"]([a-zA-Z0-9_]+)['"]/g)].map(m => m[1]),
    ...[...scannerJs.matchAll(/case\s+['"]([a-zA-Z0-9_]+)['"]\s*:/g)].map(m => m[1]),
  ]);
  const frontendOps = new Set([
    ...[...frontendCode.matchAll(/\bsend\(\s*['"]([a-zA-Z0-9_]+)['"]/g)].map(m => m[1]),
    ...[...frontendCode.matchAll(/\{\s*op\s*:\s*['"]([a-zA-Z0-9_]+)['"]/g)].map(m => m[1]),
  ]);
  assert.ok(frontendOps.size >= 20, `Expected >= 20 frontend API ops, found ${frontendOps.size}`);
  const unmatchedOps = [...frontendOps].filter(op => !backendOps.has(op));
  assert.deepEqual(unmatchedOps, [], `Frontend invokes unsupported backend ops: ${unmatchedOps.join(', ')}`);

  // 2b. Zero inline style="" in boot/index.html (strict CSP)
  const bootHtml = readFileSync(join(bootDir, 'index.html'), 'utf8');
  assert.equal(/\sstyle\s*=/i.test(bootHtml), false, 'boot/index.html must not contain inline style="..." attributes');

  // 3. #11 Minimalist UI audit: main results table strictly 6 columns
  const theadMatch = /<table[^>]*class="results-table"[^>]*>[\s\S]*?<thead>([\s\S]*?)<\/thead>/i.exec(indexHtml);
  assert.ok(theadMatch, 'Main results table thead must exist');
  const thCount = (theadMatch[1].match(/<th\b/gi) || []).length;
  assert.equal(thCount, 6, `Main results table must have strictly 6 columns, found ${thCount}`);

  // 4. Unified Settings progressive disclosure: schedule, bank sync, reports & advanced settings live inside #settingsDialog
  for (const dialogId of ['settingsDialog', 'detailDialog', 'confirmClearAliasesDialog']) {
    assert.ok(
      new RegExp(`<dialog[^>]+id="${dialogId}"`, 'i').test(indexHtml),
      `Progressive-disclosure dialog #${dialogId} must exist`,
    );
  }
  const settingsDialogMatch = /<dialog[^>]+id="settingsDialog"[\s\S]*?<\/dialog>/i.exec(indexHtml);
  assert.ok(settingsDialogMatch, '#settingsDialog must exist');
  for (const tuckedId of [
    'cronInput',
    'saveScheduleBtn',
    'bankCards',
    'updateBanksBtn',
    'reportMarkdownPre',
    'diffBaselineSelect',
    'recheckDisabledBtn',
    'applyBatchNotesBtn',
    'saveAccountGroupBtn',
    'saveModelGroupBtn',
    'adminKeyPathHint',
  ]) {
    assert.ok(
      settingsDialogMatch[0].includes(`id="${tuckedId}"`),
      `Advanced control #${tuckedId} must be tucked inside #settingsDialog`,
    );
  }

  // 4b. Magpie Native Alias Sync UI lives strictly inside modals (ZERO new main-screen clutter in #panelMagpie!)
  for (const aliasId of [
    'syncMagpieAlias',
    'magpieAliasStatus',
    'clearMagpieAliasesBtn',
    'magpieAliasNoteBox',
    'magpieSyncedAliasRow',
    'magpieSyncedAliasPreview',
    'clearSingleMagpieAliasBtn',
    'syncNoteToMagpieChk',
    'confirmClearAliasesDialog',
    'confirmClearAliasesSummary',
    'cancelClearAliasesBtn',
    'applyClearAliasesBtn',
    'lgBackdropCanvas',
    'workTabsLens',
    'liquidGlassModes',
    'themeModeGroup',
    'accentSwatches',
    'colorStyleGroup',
    'pureBlackToggle',
  ]) {
    assert.ok(htmlIds.has(aliasId), `Magpie alias UI control #${aliasId} missing from web/index.html`);
  }
  const panelMagpieMatch = /<section[^>]+id="panelMagpie"[\s\S]*?<\/section>/i.exec(indexHtml);
  assert.ok(panelMagpieMatch, '#panelMagpie section must exist');
  assert.equal(
    /syncMagpieAlias|clearMagpieAliases|magpieAliasStatus|magpieAliasNoteBox/i.test(panelMagpieMatch[0]),
    false,
    'Tab 1 main screen (#panelMagpie) must have ZERO added Magpie alias controls/clutter',
  );

  // 5. #11 Required quick-group bars & 3 workbench tabs exist
  for (const requiredId of [
    'tabBtnMagpie',
    'tabBtnExternal',
    'tabBtnManual',
    'accountGroupBar',
    'modelGroupBar',
    'saveAccountGroupBtn',
    'saveModelGroupBtn',
    'applyBatchNotesBtn',
    'skipExhausted',
    'skipRateLimited',
    'autoNote',
  ]) {
    assert.ok(htmlIds.has(requiredId), `Required UI element #${requiredId} missing from web/index.html`);
  }

  // 6. #17 Regression checks: proper unwrapping of tokenizer object in detail-modal.js
  assert.match(detailModalJs, /formatTokenizerClass|topClass\.labName/, 'detail-modal.js must format tokenizer.topClass object');
  assert.equal(indexHtml.includes('ModelDial 快速'), false, 'Multi-engine switcher must be removed from UI');
  assert.equal(indexHtml.includes('ModelTrace'), false, 'ModelTrace must be removed from UI');

  // 7. #22 Round-2 & #27 Round-3 visual & UX polish regression checks
  const styleCss = readFileSync(join(webDir, 'style.css'), 'utf8');
  const openBraces = (styleCss.match(/\{/g) || []).length;
  const closeBraces = (styleCss.match(/\}/g) || []).length;
  assert.equal(openBraces, closeBraces, `web/style.css braces must be balanced (${openBraces} vs ${closeBraces})`);
  assert.match(styleCss, /\.select-shell\s+select[\s\S]*?appearance:\s*none/, 'select-shell must disable native arrow via appearance: none');
  assert.match(styleCss, /-webkit-appearance:\s*none/, 'select-shell must include -webkit-appearance: none');
  assert.match(styleCss, /-moz-appearance:\s*none/, 'select-shell must include -moz-appearance: none');
  assert.match(
    styleCss,
    /\.toast-region\s*\{[\s\S]*?top:\s*14px;[\s\S]*?left:\s*50%;[\s\S]*?transform:\s*translateX\(-50%\)/,
    'toastRegion must be anchored at top-center (top: 14px, left: 50%, translateX(-50%))',
  );
  assert.match(styleCss, /button\.primary:disabled\s*\{[\s\S]*?background:\s*var\(--soft\)/, 'button.primary:disabled must be muted');
  assert.match(styleCss, /\.account-name[\s\S]*?text-overflow:\s*ellipsis/, 'account-name must single-line truncate with ellipsis');
  assert.match(styleCss, /\.table-wrap\[data-empty="true"\]\s+thead\s*\{\s*display:\s*none;\s*\}/, 'Empty table must hide thead via CSS');
  assert.equal(indexHtml.includes('Dubias · 多语种 3 轮'), false, 'Technical engine jargon badge should not clutter main screen');
  assert.match(indexHtml, /id="selectFilteredModels"[^>]*>全选<\/button>/, '#selectFilteredModels must be labeled 全选');
  assert.match(indexHtml, /id="clearModelSelection"[^>]*>取消全选<\/button>/, '#clearModelSelection must be labeled 取消全选');
  assert.match(indexHtml, /id="dialogCopyMdBtn"[^>]*>复制 Markdown<\/button>/, '#dialogCopyMdBtn must remain in Settings maintenance tab');
  for (const redundantSub of ['同族/合并', '疑似降智', '型号不符']) {
    assert.equal(indexHtml.includes(redundantSub), false, `Redundant KPI sub-label "${redundantSub}" should be removed`);
  }
  assert.equal(appJs.includes("eng-badge"), false, 'Model chips in app.js must not render inline .eng-badge clutter');
  assert.ok(indexHtml.includes('停用巡检'), 'Cron preset disable button must be labeled 停用巡检');
  assert.equal(indexHtml.includes('达限'), false, 'Settings copy should use unified 额度已用完 wording (not 达限)');
  assert.match(appJs, /adminKeyPath/, 'app.js must render state.adminKeyPath in #adminKeyPathHint');
  assert.match(appJs, /已识别/, 'app.js must display 已识别 for open-set blind_identified results');
  assert.match(detailModalJs, /有候选/, 'detail-modal.js must localize candidates enum to Chinese');
  assert.match(detailModalJs, /未指定/, 'detail-modal.js must localize unset enum to Chinese');
  assert.match(detailModalJs, /已同步/, 'detail-modal.js must localize lastSyncStatus values to Chinese');

  // 8. Button animation & cascade hygiene regression checks
  assert.match(styleCss, /@property\s+--lg-x\s*\{[^}]*inherits:\s*false/, '--lg-x must be non-inheriting @property');
  assert.match(styleCss, /@property\s+--lg-y\s*\{[^}]*inherits:\s*false/, '--lg-y must be non-inheriting @property');
  assert.match(styleCss, /button,\s*select,\s*input\[type="text"\][\s\S]*?border-radius:\s*18px;/, 'Base button must use exact half-height radius (18px) instead of 999px to prevent negative radius overshoot');
  assert.match(styleCss, /:where\(button\):hover:not\(:disabled\)/, 'Base button hover must use :where(button) so active pills/tabs are not overridden');
  assert.match(styleCss, /\.fl-select-trigger:active:not\(:disabled\)\s*\{[\s\S]*?transform:\s*none;/, 'Select trigger must not scale on :active (prevents misaligned dropdown menu bounds)');
  assert.match(styleCss, /\.fl-dropdown-item:active:not\(:disabled\)\s*\{[\s\S]*?transform:\s*none;/, 'Dropdown menu items must not abruptly scale on :active');
  assert.equal(/\.fl-dropdown-menu[\s\S]{0,600}(?<![a-z-])filter:\s*blur\(/m.test(styleCss), false, 'Dropdown menu must not combine filter: blur() with backdrop-filter');
  assert.equal(styleCss.includes('translateY(-0.5px)'), false, 'chip-btn must not use subpixel translateY(-0.5px) that clobbers :active transform');
  assert.equal(styleCss.includes('1.163'), false, 'Over-bouncy 1.163 spring overshoot must be replaced with calm damped spring');

  // 9. Page scrolling & sliding logic regression checks
  assert.match(styleCss, /html\s*\{[\s\S]*?scrollbar-gutter:\s*stable;/, 'html must reserve scrollbar-gutter: stable to prevent horizontal jump on tab switch / modal open');
  assert.match(styleCss, /html\s*\{[\s\S]*?scroll-padding-top:\s*84px;/, 'html must set scroll-padding-top so sticky header never occludes focused elements');
  assert.match(styleCss, /html:has\(dialog\[open\]\)\s*\{\s*overflow:\s*hidden;\s*\}/, 'Open modal dialog must lock background viewport scroll');
  assert.match(styleCss, /\.app-shell\s*\{[\s\S]*?grid-template-columns:\s*minmax\(0,\s*1fr\);/, '.app-shell grid must constrain column track to minmax(0, 1fr) so wide tables do not blow out viewport width');
  assert.match(styleCss, /\.modal-body\s*\{[\s\S]*?overscroll-behavior:\s*contain;[\s\S]*?grid-template-columns:\s*minmax\(0,\s*1fr\);/, '.modal-body must isolate overscroll and constrain grid width');
  assert.match(styleCss, /\.model-grid\s*\{[\s\S]*?overscroll-behavior:\s*contain;/, '.model-grid must isolate overscroll so inner list scroll does not yank page');
  assert.match(styleCss, /\.fl-dropdown-menu\s*\{[\s\S]*?overscroll-behavior:\s*contain;/, '.fl-dropdown-menu must isolate overscroll so scrolling a menu does not trigger window scroll close');
  assert.match(styleCss, /\.modal-dialog\s+\.fl-dropdown-menu\s*\{\s*position:\s*absolute;\s*\}/, 'Dropdown menu inside <dialog> must use position: absolute so positioning stays exact in glass=none mode');
  assert.match(styleCss, /\.table-wrap\s*\{[\s\S]*?overscroll-behavior-x:\s*contain;/, '.table-wrap must contain horizontal overscroll');
  assert.match(styleCss, /\.work-tabs\s*\{[\s\S]*?overscroll-behavior-x:\s*contain;/, '.work-tabs must contain horizontal overscroll');
  assert.equal(/:root\[data-lg-svg="1"\]\s+\.header-card\b/.test(styleCss), false, 'Sticky header must not apply SVG displacement backdrop-filter during page scroll');
  assert.equal(/:root\[data-lg-svg="1"\]\s+\.modal-dialog\b/.test(styleCss), false, 'Scrollable modal dialog must not apply SVG displacement backdrop-filter');
  assert.equal(/:root:not\(\[data-liquid-glass="none"\]\)\s+\.card\s*\{[^}]*backdrop-filter/s.test(styleCss), false, 'Full-page scrolling .card surfaces must not stack heavy backdrop-filter blur');
});

async function waitUntil(predicate, timeoutMs = 4000, stepMs = 15) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(r => setTimeout(r, stepMs));
  }
  throw new Error('Timed out waiting for UI condition');
}

test('Round-3 Behavioral Regression: 模型取消全选/全选, empty-batch & active-batch progressive disclosure', async () => {
  const dataDir = makeTempDir('magpie-dubias-fe-dom-');
  const lowPool = [7, 14, 19, 27, 37, 42, 52, 64, 73, 83, 88, 95, 119, 128, 137, 146];
  const highPool = [204, 213, 231, 247, 268, 279, 289, 294, 305, 312, 319, 333, 341, 349];
  const sample128 = Array.from({ length: 300 }, (_, i) => (
    i % 2 === 0 ? lowPool[(i * 3) % lowPool.length] : highPool[(i * 5) % highPool.length]
  )).join(', ');

  const gw = await createMockMagpieGateway({
    accounts: [
      {
        provider: 'codex',
        providerName: 'ChatGPT',
        id: 'acct-dom-1',
        pin: 'codex/acct-dom-1',
        kind: 'account',
        user: 'alpha@example.com',
        plan: 'plus',
        on: true,
        models: [
          { id: 'codex/gpt-6.3-astra', reasoning_levels: ['low'] },
          { id: 'codex/gpt-6.2-astra', reasoning_levels: ['low'] },
          { id: 'codex/gpt-6.1-sol', reasoning_levels: ['low'] },
          { id: 'codex/gpt-5.4-mini', reasoning_levels: ['low'] },
        ],
      },
      {
        provider: 'codex',
        providerName: 'ChatGPT',
        id: 'acct-dom-2',
        pin: 'codex/acct-dom-2',
        kind: 'account',
        user: 'beta@example.com',
        plan: 'pro',
        on: true,
        models: [
          { id: 'codex/gpt-6.3-astra', reasoning_levels: ['low'] },
          { id: 'codex/gpt-6.2-astra', reasoning_levels: ['low'] },
          { id: 'codex/gpt-6.1-sol', reasoning_levels: ['low'] },
          { id: 'codex/gpt-5.4-mini', reasoning_levels: ['low'] },
        ],
      },
    ],
    onCompletion: () => ({ content: sample128 }),
  });

  const inst = await startStandalone({
    port: 0,
    dataDir,
    gatewayUrl: gw.addr,
    aliasSyncer: createMagpieAliasSyncer({ binPath: null }),
    webDir,
  });

  // Save globals to restore cleanly after DOM test
  const prevGlobals = {
    document: globalThis.document,
    Option: globalThis.Option,
    location: globalThis.location,
    localStorage: globalThis.localStorage,
    fetch: globalThis.fetch,
    setInterval: globalThis.setInterval,
    setTimeout: globalThis.setTimeout,
  };
  const trackedIntervals = [];
  const trackedTimeouts = [];
  const pendingFetches = new Set();
  let disposed = false;

  try {
    const htmlRes = await fetch(`${inst.url}/`);
    assert.equal(htmlRes.status, 200);
    const servedHtml = await htmlRes.text();
    const { document, Option } = createMiniDomFromHtml(servedHtml);
    const storageMap = new Map();

    globalThis.document = document;
    globalThis.Option = Option;
    globalThis.location = { reload() {} };
    globalThis.localStorage = {
      getItem: k => (storageMap.has(k) ? storageMap.get(k) : null),
      setItem: (k, v) => storageMap.set(k, String(v)),
      removeItem: k => storageMap.delete(k),
    };
    const origFetch = prevGlobals.fetch;
    globalThis.fetch = (input, init) => {
      const target = typeof input === 'string' && !/^https?:\/\//i.test(input)
        ? `${inst.url}/${input.replace(/^\/+/, '')}`
        : input;
      const p = origFetch(target, init);
      pendingFetches.add(p);
      p.finally(() => pendingFetches.delete(p));
      return p;
    };
    globalThis.setInterval = (fn, ms, ...args) => {
      const id = prevGlobals.setInterval(() => {
        if (!disposed) fn(...args);
      }, ms);
      id?.unref?.();
      trackedIntervals.push(id);
      return id;
    };
    globalThis.setTimeout = (fn, ms, ...args) => {
      const id = prevGlobals.setTimeout(fn, ms, ...args);
      id?.unref?.();
      trackedTimeouts.push(id);
      return id;
    };

    const appUrl = new URL(`../web/app.js?domtest=${Date.now()}`, import.meta.url);
    await import(appUrl.href);

    const byId = id => document.getElementById(id);

    // Wait for initial state + preview boot to finish
    await waitUntil(() => (
      byId('modelOptions').children.length === 4 &&
      byId('startScanBtn').disabled === false
    ));

    // 1. Initial load: FlClash Blue · Vivid + Ultra liquid glass defaults + decluttered Step 1/2/3
    assert.equal(document.documentElement.dataset.accent, 'blue', 'Default accent must be FlClash blue');
    assert.equal(document.documentElement.dataset.style, 'vivid', 'Default color style must be vivid');
    assert.equal(document.documentElement.dataset.liquidGlass, 'ultra', 'Default liquid glass mode must be ultra');
    assert.equal(byId('connectionBadge').hidden, true, 'Redundant #connectionBadge hidden when connected');

    // Verify switching glass mode & accent updates dataset and localStorage cleanly
    const stdBtn = byId('liquidGlassModes').querySelectorAll('button').find(b => b.dataset.glass === 'standard');
    assert.ok(stdBtn, 'Standard liquid glass button must exist');
    stdBtn.click();
    assert.equal(document.documentElement.dataset.liquidGlass, 'standard');
    assert.equal(storageMap.get('magpie_dubias_glass'), 'standard');

    const purpleBtn = byId('accentSwatches').querySelectorAll('button').find(b => b.dataset.accent === 'purple');
    assert.ok(purpleBtn, 'Purple swatch button must exist');
    purpleBtn.click();
    assert.equal(document.documentElement.dataset.accent, 'purple');
    assert.equal(storageMap.get('magpie_dubias_accent'), 'purple');

    // Restore defaults for rest of test
    byId('liquidGlassModes').querySelectorAll('button').find(b => b.dataset.glass === 'ultra').click();
    byId('accentSwatches').querySelectorAll('button').find(b => b.dataset.accent === 'blue').click();
    assert.equal(byId('gatewayBadge').hidden, false, '#gatewayBadge visible when connected');
    assert.equal(byId('gatewayBadge').textContent, '已连接');
    assert.equal(byId('settingsAdminPill').textContent, '只读检测模式');
    assert.equal(byId('accountPager').hidden, true, '1-page account list must hide pager');
    assert.equal(byId('accountPagerFooter').hidden, true, '1-page list without skip hint hides pager footer');
    assert.equal(byId('resetAccountFilters').hidden, true, 'Reset filter button hidden when no filter active');
    assert.equal(byId('modelSearchWrap').hidden, true, 'Model search box auto-hidden when <= 12 models');
    assert.equal(byId('cancelScanBtn').hidden, true, 'Stop button hidden when no active scan');
    assert.equal(byId('recheckDisabledBtn').disabled, true, 'Recheck disabled button disabled when 0 disabled accounts');

    // Settings 4-tab switching works cleanly
    const schedTab = byId('settingsTabs').querySelectorAll('button').find(b => b.dataset.settingsTab === 'schedule');
    const maintTab = byId('settingsTabs').querySelectorAll('button').find(b => b.dataset.settingsTab === 'maintenance');
    const genTab = byId('settingsTabs').querySelectorAll('button').find(b => b.dataset.settingsTab === 'general');
    assert.ok(schedTab && maintTab && genTab, 'Settings tabs must exist');
    schedTab.click();
    assert.equal(byId('settingsPaneSchedule').hidden, false);
    assert.equal(byId('settingsPaneGeneral').hidden, true);
    maintTab.click();
    assert.equal(byId('settingsPaneMaintenance').hidden, false);
    assert.equal(byId('settingsPaneSchedule').hidden, true);
    genTab.click();
    assert.equal(byId('settingsPaneGeneral').hidden, false);

    // Switching to Manual tab auto-renders 3 Dubias SampleCards with prompts & editable reply boxes
    byId('tabBtnManual').click();
    await waitUntil(() => byId('manualPromptsContainer').children.length === 3);
    const manualCards = byId('manualPromptsContainer').children;
    assert.equal(manualCards.length, 3, 'Manual tab must auto-generate 3 SampleCards');
    assert.ok(manualCards[0].querySelector('.sample-prompt-text').textContent.length > 20, 'SampleCard displays prompt text');
    assert.ok(manualCards[0].querySelector('.manual-reply-input'), 'Manual SampleCard renders editable reply textarea');
    byId('tabBtnMagpie').click();

    // Step 2 family chips: Claude & Gemini must be hidden under Codex (0 matching models)
    const familyBuiltins = byId('modelGroupBar').querySelectorAll('.group-chip').map(b => b.dataset.builtin);
    assert.equal(familyBuiltins.includes('claude'), false, 'Claude chip hidden when 0 Claude models');
    assert.equal(familyBuiltins.includes('gemini'), false, 'Gemini chip hidden when 0 Gemini models');
    assert.equal(familyBuiltins.includes('all'), true, '全部 chip always present');

    // In-place button preservation: toggling quick-group chips must not destroy & recreate buttons mid-animation
    const allGroupBtnBefore = byId('modelGroupBar').querySelector('.group-chip[data-builtin="all"]');
    const gptMainBtnBefore = byId('modelGroupBar').querySelector('.group-chip[data-builtin="gpt_main"]');
    if (gptMainBtnBefore) {
      gptMainBtnBefore.click();
      assert.equal(
        byId('modelGroupBar').querySelector('.group-chip[data-builtin="gpt_main"]'),
        gptMainBtnBefore,
        'Clicking model group chip must update aria-pressed in place without recreating button node',
      );
      assert.equal(gptMainBtnBefore.getAttribute('aria-pressed'), 'true');
      allGroupBtnBefore.click();
      assert.equal(
        byId('modelGroupBar').querySelector('.group-chip[data-builtin="all"]'),
        allGroupBtnBefore,
        'Restoring 全部 chip must preserve button DOM identity',
      );
      assert.equal(allGroupBtnBefore.getAttribute('aria-pressed'), 'true');
    }

    const codexTabBefore = byId('providerTabs').querySelector('.tab-pill[data-provider="codex"]');
    const allTabBefore = byId('providerTabs').querySelector('.tab-pill[data-provider="all"]');
    assert.ok(codexTabBefore && allTabBefore, 'Provider tabs Codex and 全部 must exist');
    allTabBefore.click();
    assert.equal(
      byId('providerTabs').querySelector('.tab-pill[data-provider="all"]'),
      allTabBefore,
      'Switching provider tab must update aria-selected in place without recreating button node',
    );
    assert.equal(allTabBefore.getAttribute('aria-selected'), 'true');
    codexTabBefore.click();
    assert.equal(
      byId('providerTabs').querySelector('.tab-pill[data-provider="codex"]'),
      codexTabBefore,
      'Switching back to Codex tab must preserve button DOM identity',
    );
    assert.equal(codexTabBefore.getAttribute('aria-selected'), 'true');
    await waitUntil(() => byId('startScanBtn').disabled === false);

    // Model chips: single-line without inline .eng-badge, tooltip holds engine coverage
    const modelLabels = byId('modelOptions').children;
    assert.equal(modelLabels.length, 4);
    let supportedCount = 0;
    for (const lbl of modelLabels) {
      assert.equal(lbl.querySelectorAll('.eng-badge').length, 0, 'Model chip must not contain inline .eng-badge');
      if (lbl.dataset.unsupported === 'true') {
        assert.match(lbl.title, /暂未收录指纹/, 'Unsupported model chip tooltip must indicate 暂未收录指纹');
      } else {
        supportedCount++;
        assert.match(lbl.title, /支持：/, 'Supported model chip title tooltip must describe engine coverage');
      }
    }
    assert.ok(supportedCount >= 2, `Expected >= 2 supported models in test fixture, got ${supportedCount}`);

    // 2. Empty-batch progressive disclosure
    assert.equal(byId('batchSelectShell').hidden, true, 'Batch select hidden when no history');
    assert.equal(byId('singleResultView').hidden, true, 'Single result view hidden on empty batch');
    assert.equal(byId('filterActionBar').hidden, true, 'Filter bar hidden on empty batch');
    assert.equal(byId('statusFilterPills').hidden, true, 'Status filter pills hidden on empty batch');
    assert.equal(byId('bulkActionsBar').hidden, true, 'Bulk actions hidden on empty batch');
    assert.equal(byId('applyBatchNotesBtn').disabled, true, 'Apply notes button disabled on empty batch');
    assert.equal(byId('tableFooter').hidden, true, 'Table footer hidden on empty batch');
    assert.equal(byId('tableRegion').dataset.empty, 'true', 'Table region flagged data-empty="true"');
    assert.equal(byId('tableRegion').querySelector('thead').hidden, true, 'Table thead hidden on empty batch');
    assert.match(byId('resultRows').textContent, /暂无检测记录/, 'Quiet empty placeholder shown');

    // 3. Initial model selection check before clearing
    const getModelCheckboxes = () => byId('modelOptions').querySelectorAll('input');
    assert.equal(
      getModelCheckboxes().filter(c => c.checked).length,
      supportedCount,
      'Initially all supported models (and only supported models) checked',
    );
    assert.equal(byId('modelSummary').textContent, `已选全部 ${supportedCount} 个`);
    assert.equal(byId('selectFilteredModels').disabled, true, '全选 disabled when all visible already checked');
    assert.equal(byId('clearModelSelection').disabled, false, '取消全选 enabled when models checked');

    // 4. Regression (a): Clicking #clearModelSelection ("取消全选") sets 0 selected & NEVER re-selects all
    byId('clearModelSelection').click();

    assert.equal(getModelCheckboxes().filter(c => c.checked).length, 0, '取消全选 must uncheck ALL model checkboxes');
    assert.equal(byId('modelSummary').textContent, '未选模型');
    assert.equal(byId('estimateText').textContent, '请选择至少 1 个模型');
    assert.equal(byId('startScanBtn').disabled, true, '#startScanBtn must be disabled when 0 models selected');
    assert.equal(byId('clearModelSelection').disabled, true, '取消全选 disabled when 0 models selected');
    assert.equal(byId('selectFilteredModels').disabled, false, '全选 enabled when 0 models selected');
    const allChipAfterClear = byId('modelGroupBar').querySelector('.group-chip[data-builtin="all"]');
    assert.equal(allChipAfterClear.getAttribute('aria-pressed'), 'false', '全部 chip must be unpressed after 取消全选');

    // Triggering refresh/preview while 0 models selected must NOT auto-revert to all models
    byId('refreshScopeBtn').click();
    await new Promise(r => prevGlobals.setTimeout(r, 150));
    assert.equal(getModelCheckboxes().filter(c => c.checked).length, 0, 'Preview refresh must NOT re-select all models');
    assert.equal(byId('modelSummary').textContent, '未选模型');
    assert.equal(byId('startScanBtn').disabled, true);

    // 5. Manually picking 1 supported model after 取消全选 works cleanly & unchecking it returns to 0
    // In-place scroll & DOM preservation: toggling a model checkbox must preserve label identity & scrollTop
    byId('modelOptions').scrollTop = 96;
    const firstSupportedLabel = byId('modelOptions').children.find(lbl => lbl.dataset.unsupported !== 'true');
    const firstSupportedChk = firstSupportedLabel.querySelector('input');
    firstSupportedChk.checked = true;
    firstSupportedChk.dispatchEvent({ type: 'change', bubbles: true });
    assert.equal(
      byId('modelOptions').children.find(lbl => lbl.dataset.modelId === firstSupportedLabel.dataset.modelId),
      firstSupportedLabel,
      'Toggling model checkbox must patch label in-place without recreating DOM node',
    );
    assert.equal(byId('modelOptions').scrollTop, 96, 'Toggling model checkbox must preserve #modelOptions scrollTop');
    await waitUntil(() => byId('startScanBtn').disabled === false);
    assert.equal(
      byId('modelOptions').children.find(lbl => lbl.dataset.modelId === firstSupportedLabel.dataset.modelId),
      firstSupportedLabel,
      'loadPreview completion must preserve #modelOptions DOM identity & scrollTop',
    );
    assert.equal(byId('modelOptions').scrollTop, 96, 'loadPreview refresh must preserve #modelOptions scrollTop');
    assert.equal(getModelCheckboxes().filter(c => c.checked).length, 1);
    assert.equal(byId('modelSummary').textContent, '已选 1 个');
    assert.equal(byId('clearModelSelection').disabled, false);
    assert.equal(byId('selectFilteredModels').disabled, false);

    // Account checkbox toggle must also preserve card DOM identity (prevents focus loss & scroll anchor jump)
    const firstAccountCard = byId('accountOptions').children[0];
    const firstAccountChk = firstAccountCard.querySelector('input');
    firstAccountChk.checked = false;
    firstAccountChk.dispatchEvent({ type: 'change', bubbles: true });
    assert.equal(
      byId('accountOptions').children[0],
      firstAccountCard,
      'Toggling account checkbox must patch card in-place without destroying focused input',
    );
    firstAccountChk.checked = true;
    firstAccountChk.dispatchEvent({ type: 'change', bubbles: true });
    await waitUntil(() => byId('startScanBtn').disabled === false);

    // Uncheck the single model manually -> cleanly returns to 0 selected & disabled start button
    const soleChecked = getModelCheckboxes().find(c => c.checked);
    soleChecked.checked = false;
    soleChecked.dispatchEvent({ type: 'change', bubbles: true });
    assert.equal(getModelCheckboxes().filter(c => c.checked).length, 0);
    assert.equal(byId('modelSummary').textContent, '未选模型');
    assert.equal(byId('estimateText').textContent, '请选择至少 1 个模型');
    assert.equal(byId('startScanBtn').disabled, true);

    // 6. Clicking #selectFilteredModels ("全选") restores full supported selection cleanly
    byId('selectFilteredModels').click();
    await waitUntil(() => byId('startScanBtn').disabled === false);
    assert.equal(
      getModelCheckboxes().filter(c => c.checked).length,
      supportedCount,
      `全选 must check all ${supportedCount} supported models`,
    );
    assert.equal(byId('modelSummary').textContent, `已选全部 ${supportedCount} 个`);
    assert.equal(byId('clearModelSelection').disabled, false);
    assert.equal(byId('selectFilteredModels').disabled, true);
    const allChipRestored = byId('modelGroupBar').querySelector('.group-chip[data-builtin="all"]');
    assert.equal(allChipRestored.getAttribute('aria-pressed'), 'true', '全部 chip pressed after 全选 restores all supported');

    // 7. Regression (b): Active-batch progressive disclosure (KPIs shown, 0-count pills hidden, contextual bulk actions)
    // Set staggerMs=0 so the 2-account mock scan completes instantaneously
    const setRes = await origFetch(`${inst.url}/v1/page`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Magpie-Dubias-Page': inst.pageToken },
      body: JSON.stringify({ op: 'settings', concurrency: 4, staggerMs: 0 }),
    });
    assert.equal(setRes.status, 200);

    // Run a single-model scan via /v1/page so a real Magpie batch exists
    const startRes = await origFetch(`${inst.url}/v1/page`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Magpie-Dubias-Page': inst.pageToken },
      body: JSON.stringify({
        op: 'start',
        mode: 'normal',
        provider: 'codex',
        models: ['gpt-6.3-astra'],
        engineMode: 'dubias',
        protocol: 'multilingual3',
      }),
    });
    assert.equal(startRes.status, 200);
    const { runId } = await startRes.json();
    assert.ok(runId);

    // Wait for backend batch to finish
    let scanDone = false;
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const st = await origFetch(`${inst.url}/v1/page`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Magpie-Dubias-Page': inst.pageToken },
        body: JSON.stringify({ op: 'state' }),
      }).then(r => r.json());
      if (!st.active && st.history?.[0]?.id === runId && st.history[0].status === 'completed') {
        scanDone = true;
        break;
      }
      await new Promise(r => prevGlobals.setTimeout(r, 40));
    }
    assert.equal(scanDone, true, 'Mock Magpie scan must complete before inspecting active-batch UI');

    // Refresh frontend UI so it loads the completed 2-account batch & rows
    byId('refreshScopeBtn').click();
    await waitUntil(() => (
      byId('runMetaSummary').textContent.includes('已完成') &&
      byId('resultRows').querySelector('input') !== null
    ));

    assert.equal(byId('batchSelectShell').hidden, false, 'Batch select shown once history exists');
    assert.equal(byId('singleResultView').hidden, true, 'Multi-row batch uses table view');
    assert.equal(byId('filterActionBar').hidden, false, 'Filter bar shown for multi-row batch');
    assert.equal(byId('statusFilterPills').hidden, false, 'Status filter pills shown for multi-row batch');
    assert.equal(byId('tableRegion').dataset.empty, 'false', 'Table region active');
    assert.equal(byId('tableRegion').querySelector('thead').hidden, false, 'Table thead visible for active batch');
    assert.equal(byId('tableFooter').hidden, false, 'Table footer visible for active batch');

    // Clicking "查看回答" opens Detail Drawer with SampleStrip (prompts + replies) & collapsed tech fold
    const firstDetailBtn = byId('resultRows').children[0].querySelectorAll('button').find(b => b.textContent === '查看回答');
    assert.ok(firstDetailBtn, 'Result row must expose 查看回答 button');
    firstDetailBtn.click();
    assert.equal(byId('detailDialog').open, true, 'Detail drawer opens cleanly');
    const detailStripBtns = byId('detailContent').querySelectorAll('.sample-strip-btn');
    assert.equal(detailStripBtns.length, 3, 'Detail drawer renders 3-round SampleStrip');
    assert.ok(byId('detailContent').querySelector('.sample-prompt-text').textContent.length > 20, 'Expanded sample card shows round prompt');
    assert.ok(byId('detailContent').querySelector('.sample-reply-box').value.length > 100, 'Expanded sample card shows round reply text');
    assert.ok(byId('detailContent').querySelector('.tech-details-fold'), 'Technical diagnostics tucked inside collapsed fold');
    byId('closeDetailDialogBtn').click();

    // Verify single-target scan renders direct Dubias ResultHero + SampleStrip without needing modal
    const singleAccountId = byId('accountOptions').children[0].dataset.id;
    const singleStartRes = await origFetch(`${inst.url}/v1/page`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Magpie-Dubias-Page': inst.pageToken },
      body: JSON.stringify({
        op: 'start',
        mode: 'normal',
        provider: 'codex',
        accountIds: [singleAccountId],
        models: ['gpt-6.3-astra'],
        engineMode: 'dubias',
        protocol: 'multilingual3',
      }),
    });
    assert.equal(singleStartRes.status, 200);
    const { runId: singleRunId } = await singleStartRes.json();
    let singleDone = false;
    const singleDeadline = Date.now() + 8000;
    while (Date.now() < singleDeadline) {
      const st = await origFetch(`${inst.url}/v1/page`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Magpie-Dubias-Page': inst.pageToken },
        body: JSON.stringify({ op: 'state' }),
      }).then(r => r.json());
      if (!st.active && st.history?.[0]?.id === singleRunId && st.history[0].status === 'completed') {
        singleDone = true;
        break;
      }
      await new Promise(r => prevGlobals.setTimeout(r, 40));
    }
    assert.equal(singleDone, true, 'Single-target scan must complete');
    byId('refreshScopeBtn').click();
    await waitUntil(() => byId('singleResultView').hidden === false);
    assert.equal(byId('batchResultView').hidden, true, 'Single-target result hides table view');
    const singleStripBtns = byId('singleSampleStrip').querySelectorAll('.sample-strip-btn');
    assert.equal(singleStripBtns.length, 3, 'Single-result view shows 3-round SampleStrip');
    assert.ok(byId('singleResultHero').querySelector('.result-hero-model'), 'Single-result view shows ResultHero');
    // Expanding sample 1 in SampleStrip reveals its prompt & reply card
    singleStripBtns[0].click();
    assert.ok(byId('singleSampleStrip').querySelector('.sample-card'), 'Clicking SampleStrip pill expands SampleCard inline');
    // Switch back to the 2-account batch for bulk-action regression checks below
    byId('batchSelect').value = runId;
    byId('batchSelect').dispatchEvent({ type: 'change', bubbles: true });
    await waitUntil(() => byId('batchResultView').hidden === false && byId('resultRows').querySelector('input') !== null);

    // Zero-count status filter pills must be hidden (only 'all' + non-zero counts visible)
    const pills = byId('statusFilterPills').querySelectorAll('.filter-pill');
    const allPill = pills.find(p => p.dataset.status === 'all');
    assert.equal(allPill.hidden, false, '全部 status pill always visible');
    for (const p of pills) {
      if (p.dataset.status === 'all') continue;
      const cnt = Number(p.querySelector('.pill-count')?.textContent || '0');
      assert.equal(p.hidden, cnt === 0, `Status pill "${p.dataset.status}" (count=${cnt}) hidden state mismatch`);
    }

    // Contextual bulk actions: hidden when 0 rows checked, shown when >= 1 row checked
    assert.equal(byId('bulkActionsBar').hidden, true, 'Bulk actions bar hidden when 0 rows checked');
    const rowChk = byId('resultRows').querySelector('input');
    assert.ok(rowChk, 'Magpie result row should have selection checkbox');
    rowChk.checked = true;
    rowChk.dispatchEvent({ type: 'change', bubbles: true });
    assert.equal(byId('bulkActionsBar').hidden, false, 'Bulk actions bar shown when >= 1 row checked');
    assert.equal(byId('bulkRerunBtn').disabled, false, 'Bulk rerun enabled when row checked');
    assert.equal(byId('bulkEnableBtn').hidden, true, 'Admin-only bulkEnableBtn hidden in read-only mode');
    assert.equal(byId('bulkEnableOnlyBtn').hidden, true, 'Admin-only bulkEnableOnlyBtn hidden in read-only mode');
    assert.equal(byId('bulkBlockBtn').hidden, true, 'Admin-only bulkBlockBtn hidden in read-only mode');

    // Uncheck row -> bulk actions bar hides again
    rowChk.checked = false;
    rowChk.dispatchEvent({ type: 'change', bubbles: true });
    assert.equal(byId('bulkActionsBar').hidden, true, 'Bulk actions bar hides again when all rows unchecked');

    // Select-all rows must update <tr> in-place without destroying rows or resetting #tableRegion.scrollLeft
    byId('tableRegion').scrollLeft = 140;
    const firstRowBefore = byId('resultRows').children[0];
    byId('selectAllRows').checked = true;
    byId('selectAllRows').dispatchEvent({ type: 'change', bubbles: true });
    assert.equal(byId('resultRows').children[0], firstRowBefore, 'Toggling #selectAllRows must update rows in-place');
    assert.equal(byId('tableRegion').scrollLeft, 140, 'Toggling #selectAllRows must preserve horizontal scrollLeft');
    assert.equal(byId('bulkActionsBar').hidden, false);
    byId('selectAllRows').checked = false;
    byId('selectAllRows').dispatchEvent({ type: 'change', bubbles: true });
    assert.equal(byId('bulkActionsBar').hidden, true);
  } finally {
    disposed = true;
    if (globalThis.document) globalThis.document.hidden = true;
    for (const id of trackedIntervals) clearInterval(id);
    for (const id of trackedTimeouts) clearTimeout(id);
    // Drain all in-flight UI fetches (e.g. loadInlineDiff / loadPreview) cleanly before tearing down globals
    let quietTicks = 0;
    for (let i = 0; i < 40; i++) {
      if (pendingFetches.size > 0) {
        quietTicks = 0;
        await Promise.allSettled([...pendingFetches]);
      } else {
        quietTicks += 1;
        if (quietTicks >= 2) break;
      }
      await new Promise(r => prevGlobals.setTimeout(r, 20));
    }
    Object.assign(globalThis, prevGlobals);
    await inst.stop();
    await gw.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('Magpie Native Alias Sync UI (MiniDOM): settings controls, baseLabel dedup, noteDialog sync/revert, batch notes toast, and confirmClearAliasesDialog', async () => {
  const dataDir = makeTempDir('magpie-dubias-fe-alias-');
  const lowPool = [7, 14, 19, 27, 37, 42, 52, 64, 73, 83, 88, 95, 119, 128, 137, 146];
  const highPool = [204, 213, 231, 247, 268, 279, 289, 294, 305, 312, 319, 333, 341, 349];
  const sample128 = Array.from({ length: 300 }, (_, i) => (
    i % 2 === 0 ? lowPool[(i * 3) % lowPool.length] : highPool[(i * 5) % highPool.length]
  )).join(', ');

  const gw = await createMockMagpieGateway({
    accounts: [
      {
        provider: 'codex',
        providerName: 'ChatGPT',
        id: 'acct-alias-1',
        pin: 'codex/acct-alias-1',
        kind: 'account',
        user: 'alpha@example.com',
        label: '主力1号',
        plan: 'plus',
        on: true,
        models: [{ id: 'codex/gpt-6.3-astra', reasoning_levels: ['low'] }],
      },
      {
        provider: 'codex',
        providerName: 'ChatGPT',
        id: 'acct-alias-2',
        pin: 'codex/acct-alias-2',
        kind: 'account',
        user: 'beta@example.com',
        plan: 'pro',
        on: true,
        models: [{ id: 'codex/gpt-6.3-astra', reasoning_levels: ['low'] }],
      },
      {
        provider: 'claude',
        providerName: 'Claude',
        id: 'key-alias-3',
        pin: 'claude/key-alias-3',
        kind: 'key',
        label: 'Anthropic Key',
        on: true,
        models: [{ id: 'claude/claude-opus-5-5', reasoning_levels: [] }],
      },
    ],
    onCompletion: () => ({ content: sample128 }),
  });

  const cliCalls = [];
  const mockExecFile = (file, args, options, cb) => {
    cliCalls.push({ file, args: [...args] });
    queueMicrotask(() => {
      if (args[0] === 'accounts' && args[1] === 'alias') {
        const [, , agent, email, val] = args;
        const acc = gw.state.accounts.find(a => a.kind === 'account' && a.provider === agent && a.user === email);
        if (acc) {
          if (val === '--clear') delete acc.label;
          else acc.label = val;
        }
      }
      cb(null, 'ok', '');
    });
  };

  const inst = await startStandalone({
    port: 0,
    dataDir,
    gatewayUrl: gw.addr,
    aliasSyncer: createMagpieAliasSyncer({ binPath: '/mock/magpie', execFileImpl: mockExecFile }),
    webDir,
  });

  const prevGlobals = {
    document: globalThis.document,
    Option: globalThis.Option,
    location: globalThis.location,
    localStorage: globalThis.localStorage,
    fetch: globalThis.fetch,
    setInterval: globalThis.setInterval,
    setTimeout: globalThis.setTimeout,
  };
  const trackedIntervals = [];
  const trackedTimeouts = [];
  const pendingFetches = new Set();
  let disposed = false;

  try {
    const servedHtml = await (await fetch(`${inst.url}/`)).text();
    const { document, Option } = createMiniDomFromHtml(servedHtml);
    const storageMap = new Map();

    globalThis.document = document;
    globalThis.Option = Option;
    globalThis.location = { reload() {} };
    globalThis.localStorage = {
      getItem: k => (storageMap.has(k) ? storageMap.get(k) : null),
      setItem: (k, v) => storageMap.set(k, String(v)),
      removeItem: k => storageMap.delete(k),
    };
    const origFetch = prevGlobals.fetch;
    globalThis.fetch = (input, init) => {
      const target = typeof input === 'string' && !/^https?:\/\//i.test(input)
        ? `${inst.url}/${input.replace(/^\/+/, '')}`
        : input;
      const p = origFetch(target, init);
      pendingFetches.add(p);
      p.finally(() => pendingFetches.delete(p));
      return p;
    };
    globalThis.setInterval = (fn, ms, ...args) => {
      const id = prevGlobals.setInterval(() => {
        if (!disposed) fn(...args);
      }, ms);
      id?.unref?.();
      trackedIntervals.push(id);
      return id;
    };
    globalThis.setTimeout = (fn, ms, ...args) => {
      const id = prevGlobals.setTimeout(fn, ms, ...args);
      id?.unref?.();
      trackedTimeouts.push(id);
      return id;
    };

    const appUrl = new URL(`../web/app.js?aliastest=${Date.now()}`, import.meta.url);
    await import(appUrl.href);

    const byId = id => document.getElementById(id);

    await waitUntil(() => (
      byId('accountOptions').children.length === 2 &&
      byId('magpieAliasStatus').textContent.includes('已同步 0 个')
    ));

    // 1. Initial settings modal state
    assert.equal(byId('syncMagpieAlias').checked, true);
    assert.equal(byId('magpieAliasStatus').dataset.status, 'connected');
    assert.equal(byId('clearMagpieAliasesBtn').disabled, true, 'Revert button disabled when syncedCount === 0');

    // 2. Run a mock scan (staggerMs=0) so both subscription accounts auto-sync to Magpie aliases
    await origFetch(`${inst.url}/v1/page`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Magpie-Dubias-Page': inst.pageToken },
      body: JSON.stringify({ op: 'settings', concurrency: 4, staggerMs: 0 }),
    });
    const startRes = await origFetch(`${inst.url}/v1/page`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Magpie-Dubias-Page': inst.pageToken },
      body: JSON.stringify({
        op: 'start',
        provider: 'codex',
        models: ['gpt-6.3-astra'],
        engineMode: 'dubias',
        protocol: 'multilingual3',
      }),
    }).then(r => r.json());

    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const st = await origFetch(`${inst.url}/v1/page`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Magpie-Dubias-Page': inst.pageToken },
        body: JSON.stringify({ op: 'state' }),
      }).then(r => r.json());
      if (!st.active && st.history?.[0]?.id === startRes.runId && st.history[0].status === 'completed') break;
      await new Promise(r => prevGlobals.setTimeout(r, 35));
    }

    // 3. Deduplicated account display (`baseLabel` shown, full synced alias in tooltip!)
    const gwAlpha = gw.state.accounts.find(a => a.id === 'acct-alias-1');
    const gwBeta = gw.state.accounts.find(a => a.id === 'acct-alias-2');
    assert.match(gwAlpha.label, /^主力1号\[.+\]$/);
    assert.match(gwBeta.label, /^beta@example\.com\[.+\]$/);

    // Refresh frontend UI and wait for BOTH state/details and preview (accountOptions) to finish rendering
    byId('refreshScopeBtn').click();
    await waitUntil(() => (
      byId('magpieAliasStatus').textContent.includes('已同步 2 个') &&
      byId('resultRows').children.length === 2 &&
      byId('accountOptions').children.some(c => c.querySelector('.account-name')?.title?.includes(gwAlpha.label)) &&
      pendingFetches.size === 0
    ));

    assert.equal(byId('clearMagpieAliasesBtn').disabled, false, 'Revert button enabled once syncedCount > 0');

    const acctCards = byId('accountOptions').children;
    const alphaCard = acctCards.find(c => c.querySelector('.account-name')?.textContent === '主力1号');
    const betaCard = acctCards.find(c => c.querySelector('.account-name')?.textContent === 'beta@example.com');
    assert.ok(alphaCard, 'Account card must display deduplicated baseLabel 主力1号 without redundant [状态]');
    assert.ok(betaCard, 'Account card must display deduplicated baseLabel beta@example.com without redundant [状态]');
    assert.ok(alphaCard.querySelector('.account-name').title.includes(gwAlpha.label), 'Full synced alias preserved in tooltip');

    // Result table also displays deduplicated baseLabel
    const tableText = byId('resultRows').textContent;
    assert.equal(tableText.includes(gwAlpha.label), false, 'Result table must not duplicate full [状态] alias next to verdict badge');
    assert.equal(tableText.includes('主力1号'), true);

    // 4. Open #noteDialog on 主力1号 -> verify preview, syncNoteToMagpieChk, and clearSingleMagpieAliasBtn
    alphaCard.querySelector('.note-edit-btn').click();
    assert.equal(byId('noteDialog').open, true);
    assert.equal(byId('magpieAliasNoteBox').hidden, false);
    assert.equal(byId('magpieSyncedAliasRow').hidden, false);
    assert.equal(byId('magpieSyncedAliasPreview').textContent, gwAlpha.label);
    assert.equal(byId('clearSingleMagpieAliasBtn').hidden, false);
    assert.equal(byId('clearSingleMagpieAliasBtn').disabled, false);
    assert.equal(byId('syncNoteToMagpieChk').checked, false);

    // Save manual note + syncNoteToMagpieChk checked -> updates Magpie alias with manual note
    byId('manualNoteInput').value = '核心高额';
    byId('syncNoteToMagpieChk').checked = true;
    byId('saveNoteBtn').click();
    await waitUntil(() => (
      gwAlpha.label.includes('核心高额') &&
      byId('noteDialog').open === false &&
      byId('applyBatchNotesBtn').disabled === false &&
      /同步到 Magpie/.test(byId('toastRegion').textContent) &&
      byId('accountOptions').children.some(c => c.querySelector('.account-name')?.title?.includes(gwAlpha.label)) &&
      pendingFetches.size === 0
    ));
    assert.match(byId('toastRegion').textContent, /同步到 Magpie/);

    // Re-open #noteDialog and click #clearSingleMagpieAliasBtn -> reverts ONLY 主力1号
    const refreshedAlphaCard = byId('accountOptions').children.find(
      c => c.querySelector('.account-name')?.textContent === '主力1号',
    );
    refreshedAlphaCard.querySelector('.note-edit-btn').click();
    assert.equal(byId('noteDialog').open, true);
    assert.equal(byId('clearSingleMagpieAliasBtn').disabled, false);
    byId('clearSingleMagpieAliasBtn').click();
    await waitUntil(() => (
      gwAlpha.label === '主力1号' &&
      byId('magpieSyncedAliasRow').hidden === true &&
      byId('magpieAliasStatus').textContent.includes('已同步 1 个') &&
      byId('applyBatchNotesBtn').disabled === false &&
      pendingFetches.size === 0
    ));
    byId('closeNoteDialogBtn').click();

    // 5. Clicking #applyBatchNotesBtn re-syncs both accounts and displays Magpie sync count in toast
    byId('applyBatchNotesBtn').click();
    await waitUntil(() => (
      byId('magpieAliasStatus').textContent.includes('已同步 2 个') &&
      byId('applyBatchNotesBtn').disabled === false &&
      /同步 2 个到 Magpie/.test(byId('toastRegion').textContent) &&
      pendingFetches.size === 0
    ));
    assert.match(byId('toastRegion').textContent, /同步 2 个到 Magpie/);

    // 6. Bulk revert via #clearMagpieAliasesBtn -> #confirmClearAliasesDialog -> restores custom & clears email-only
    byId('clearMagpieAliasesBtn').click();
    await waitUntil(() => byId('confirmClearAliasesDialog').open === true);
    assert.match(byId('confirmClearAliasesSummary').textContent, /2 个/);
    byId('applyClearAliasesBtn').click();
    await waitUntil(() => (
      byId('magpieAliasStatus').textContent.includes('已同步 0 个') &&
      byId('applyBatchNotesBtn').disabled === false &&
      gwAlpha.label === '主力1号' &&
      gwBeta.label === undefined &&
      pendingFetches.size === 0
    ));
    assert.equal(gwAlpha.label, '主力1号', 'Custom alias restored cleanly');
    assert.equal(gwBeta.label, undefined, 'Alias-free account cleared via --clear');
    assert.equal(byId('clearMagpieAliasesBtn').disabled, true);

    // 7. Toggle #syncMagpieAlias off and save settings -> persists syncMagpieAlias: false
    byId('syncMagpieAlias').checked = false;
    byId('saveSettingsBtn').click();
    await waitUntil(() => byId('toastRegion').textContent.includes('设置已保存'));
    const stAfterOff = await origFetch(`${inst.url}/v1/page`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Magpie-Dubias-Page': inst.pageToken },
      body: JSON.stringify({ op: 'state' }),
    }).then(r => r.json());
    assert.equal(stAfterOff.settings.syncMagpieAlias, false, 'Saving #syncMagpieAlias unchecked must persist syncMagpieAlias: false');
    assert.equal(cliCalls.some(c => c.args[2] === 'claude'), false, 'API key account must never trigger alias CLI');
  } finally {
    disposed = true;
    if (globalThis.document) globalThis.document.hidden = true;
    for (const id of trackedIntervals) clearInterval(id);
    for (const id of trackedTimeouts) clearTimeout(id);
    let quietTicks = 0;
    for (let i = 0; i < 40; i++) {
      if (pendingFetches.size > 0) {
        quietTicks = 0;
        await Promise.allSettled([...pendingFetches]);
      } else {
        quietTicks += 1;
        if (quietTicks >= 2) break;
      }
      await new Promise(r => prevGlobals.setTimeout(r, 20));
    }
    Object.assign(globalThis, prevGlobals);
    await inst.stop();
    await gw.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
