import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync } from 'node:fs';
import http from 'node:http';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createExternalClient } from './external-client.js';
import { createGateway, ProbeError } from './gateway.js';
import { createScanner } from './scanner.js';
import { chmodPrivate, createStore, readPrivateFile, writePrivateFile } from './store.js';

export const DEFAULT_PORT = 45678;
const MAX_BODY_BYTES = 256_000;
const STATIC_NAME_RE = /^\/([a-z0-9][a-z0-9._-]{0,63}\.(js|mjs|css|svg|png|ico))$/i;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

const generateToken = () => randomBytes(32).toString('base64url');

function matchesToken(presented, expected) {
  if (typeof presented !== 'string' || typeof expected !== 'string') return false;
  if (expected.length !== 43 || presented.length !== 43 || !/^[a-z0-9_-]{43}$/i.test(presented)) return false;
  return timingSafeEqual(Buffer.from(presented), Buffer.from(expected));
}

function readPackageVersion() {
  try {
    const pkgPath = fileURLToPath(new URL('../package.json', import.meta.url));
    return JSON.parse(readFileSync(pkgPath, 'utf8')).version || '2.1.0';
  } catch {
    return '2.1.0';
  }
}

function buildSecurityHeaders(origin) {
  return {
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy':
      `default-src 'none'; script-src 'self' ${origin}; style-src 'self' ${origin}; img-src 'self' data:; ` +
      `connect-src 'self' ${origin}; frame-ancestors 'self' http://127.0.0.1:* http://localhost:* app: wails: ` +
      `http://wails.localhost https://wails.localhost http://wails.localhost:*; base-uri 'none'; form-action 'none'`,
  };
}

function resolveStaticFile(webRoot, filename) {
  const root = resolve(webRoot);
  const full = resolve(root, filename);
  if (!full.startsWith(root + sep)) return null;
  if (!existsSync(full)) return null;
  try {
    if (!lstatSync(full).isFile()) return null;
  } catch {
    return null;
  }
  return full;
}

export function createRequestHandler({ getPort, scanner, webDir, pageToken }) {
  const resolvedWebDir = resolve(webDir || fileURLToPath(new URL('../web', import.meta.url)));

  return async function handleRequest(request) {
    const boundPort = getPort();
    const expectedHost = `127.0.0.1:${boundPort}`;
    const origin = `http://${expectedHost}`;
    const headers = buildSecurityHeaders(origin);

    const hostHeader = request.headers.get('host');
    if (hostHeader !== expectedHost) {
      return new Response('Forbidden', { status: 403, headers });
    }

    const { pathname } = new URL(request.url);
    const fromOrigin = request.headers.get('origin');
    const cors = fromOrigin === 'null' ? { 'Access-Control-Allow-Origin': 'null', Vary: 'Origin' } : {};
    const json = (value, status = 200) =>
      new Response(JSON.stringify(value), {
        status,
        headers: { ...headers, ...cors, 'Content-Type': 'application/json; charset=utf-8' },
      });

    if (pathname === '/v1/page' && request.method === 'OPTIONS' && fromOrigin === 'null') {
      return new Response(null, {
        status: 204,
        headers: {
          ...headers,
          ...cors,
          'Access-Control-Allow-Methods': 'POST',
          'Access-Control-Allow-Headers': 'Content-Type, X-Magpie-Dubias-Page',
        },
      });
    }

    if (pathname === '/v1/page') {
      if (request.method !== 'POST') return json({ error: 'method' }, 405);
      if (fromOrigin !== null && fromOrigin !== 'null' && fromOrigin !== origin) {
        return json({ error: 'forbidden' }, 403);
      }
      if (!matchesToken(request.headers.get('x-magpie-dubias-page'), pageToken)) {
        return json({ error: 'page_expired' }, 403);
      }
      if (!request.headers.get('content-type')?.toLowerCase().startsWith('application/json')) {
        return json({ error: 'content_type' }, 415);
      }
      let body;
      try {
        const raw = await request.text();
        if (Buffer.byteLength(raw, 'utf8') > MAX_BODY_BYTES) {
          return json({ error: 'payload_too_large' }, 413);
        }
        body = JSON.parse(raw);
      } catch {
        return json({ error: 'invalid_request' }, 400);
      }
      try {
        const result = await scanner.dispatch(body);
        return json(result, 200);
      } catch (error) {
        if (error instanceof ProbeError) {
          const status = ['admin_required', 'forbidden'].includes(error.code)
            ? 403
            : ['run_busy', 'write_busy'].includes(error.code)
              ? 409
              : error.code.startsWith('invalid_')
                ? 400
                : 503;
          return json({ error: error.code, message: error.message }, status);
        }
        return json({ error: 'internal_error' }, 503);
      }
    }

    if (!['GET', 'HEAD'].includes(request.method)) {
      return new Response('Method Not Allowed', { status: 405, headers });
    }

    if (pathname === '/') {
      if (fromOrigin && fromOrigin !== 'null' && fromOrigin !== origin) {
        return new Response('Forbidden', { status: 403, headers });
      }
      const indexPath = resolveStaticFile(resolvedWebDir, 'index.html');
      if (!indexPath) {
        return new Response('UI assets not found', { status: 404, headers });
      }
      const html = readFileSync(indexPath, 'utf8').replaceAll('__PAGE_KEY__', pageToken);
      return new Response(request.method === 'HEAD' ? null : html, {
        status: 200,
        headers: { ...headers, 'Content-Type': MIME_TYPES['.html'] },
      });
    }

    const staticMatch = STATIC_NAME_RE.exec(pathname);
    if (staticMatch) {
      const filePath = resolveStaticFile(resolvedWebDir, staticMatch[1]);
      if (filePath) {
        const mime = MIME_TYPES[extname(filePath).toLowerCase()] || 'application/octet-stream';
        const data = request.method === 'HEAD' ? null : readFileSync(filePath);
        return new Response(data, {
          status: 200,
          headers: { ...headers, ...cors, 'Content-Type': mime },
        });
      }
    }

    return new Response('Not found', { status: 404, headers });
  };
}

async function readNodeBody(req, maxBytes) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = [];
    let total = 0;
    req.on('data', chunk => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        rejectBody(Object.assign(new Error('Payload too large'), { code: 'PAYLOAD_TOO_LARGE' }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolveBody(Buffer.concat(chunks)));
    req.on('error', rejectBody);
  });
}

export async function serveDetector({ port = DEFAULT_PORT, scanner, webDir, pageToken = generateToken() }) {
  let actualPort = port;
  const handler = createRequestHandler({
    getPort: () => actualPort,
    scanner,
    webDir,
    pageToken,
  });

  if (typeof globalThis.Bun?.serve === 'function') {
    const bunServer = globalThis.Bun.serve({
      hostname: '127.0.0.1',
      port,
      idleTimeout: 120,
      maxRequestBodySize: MAX_BODY_BYTES,
      fetch: handler,
    });
    actualPort = bunServer.port;
    return {
      port: actualPort,
      url: `http://127.0.0.1:${actualPort}`,
      pageToken,
      async stop() {
        bunServer.stop(true);
      },
    };
  }

  const nodeServer = http.createServer(async (req, res) => {
    try {
      const host = req.headers.host || `127.0.0.1:${actualPort}`;
      const url = `http://${host}${req.url || '/'}`;
      const method = req.method || 'GET';
      const reqHeaders = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (Array.isArray(value)) {
          for (const v of value) reqHeaders.append(key, v);
        } else if (value !== undefined) {
          reqHeaders.set(key, value);
        }
      }

      let body;
      if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) {
        try {
          body = await readNodeBody(req, MAX_BODY_BYTES + 1024);
        } catch (err) {
          if (err?.code === 'PAYLOAD_TOO_LARGE') {
            res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ error: 'payload_too_large' }));
            return;
          }
          throw err;
        }
      }

      const webReq = new Request(url, { method, headers: reqHeaders, body });
      const webRes = await handler(webReq);
      const outHeaders = {};
      webRes.headers.forEach((v, k) => {
        outHeaders[k] = v;
      });
      res.writeHead(webRes.status, outHeaders);
      if (method === 'HEAD' || webRes.body === null) {
        res.end();
      } else {
        const buf = Buffer.from(await webRes.arrayBuffer());
        res.end(buf);
      }
    } catch {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'internal_error' }));
      } else {
        res.end();
      }
    }
  });

  await new Promise((resolveListen, rejectListen) => {
    nodeServer.once('error', rejectListen);
    nodeServer.listen(port, '127.0.0.1', () => {
      nodeServer.removeListener('error', rejectListen);
      resolveListen();
    });
  });

  const addr = nodeServer.address();
  actualPort = typeof addr === 'object' && addr ? addr.port : port;

  return {
    port: actualPort,
    url: `http://127.0.0.1:${actualPort}`,
    pageToken,
    async stop() {
      await new Promise(resolveClose => nodeServer.close(() => resolveClose()));
    },
  };
}

async function loadDefaultEngines(dataDir) {
  const mod = await import('./engines/index.js');
  if (typeof mod.initEngines === 'function') {
    await mod.initEngines({ dataDir });
  }
  return mod;
}

function readAdminKey(dataDir, legacyDir = null) {
  const envKey = process.env.MAGPIE_DUBIAS_ADMIN_KEY || process.env.MAGPIE_MODELDIAL_ADMIN_KEY;
  if (typeof envKey === 'string' && envKey.trim()) return envKey.trim();
  for (const dir of [dataDir, legacyDir]) {
    if (!dir) continue;
    try {
      const raw = readPrivateFile(join(dir, 'admin-key'), 1024);
      if (raw && raw.trim()) return raw.trim();
    } catch {
      // Ignore unreadable fallback path.
    }
  }
  return null;
}

function ensureIdentitySecret(dataDir) {
  if (!dataDir) return generateToken();
  const secretPath = join(dataDir, 'identity');
  const existing = readPrivateFile(secretPath, 1024);
  if (existing && existing.trim().length >= 32) return existing.trim();
  const created = generateToken();
  writePrivateFile(secretPath, created);
  return created;
}

export async function startStandalone({
  port = DEFAULT_PORT,
  directory = process.cwd(),
  dataDir,
  dbPath,
  gatewayUrl,
  gatewayVersion = null,
  adminKey,
  localKey,
  engines,
  aliasSyncer,
  fetcher = fetch,
  externalFetcher = fetch,
  webDir,
  enableTimers = false,
  autoSyncOnStart = false,
  now = Date.now,
  sleep,
} = {}) {
  let resolvedGwUrl = gatewayUrl || process.env.MAGPIE_ADDR || '';
  let resolvedGwVersion = gatewayVersion;

  if (!resolvedGwUrl && directory) {
    try {
      const gwJson = JSON.parse(readFileSync(join(directory, 'gateway.json'), 'utf8'));
      if (gwJson?.addr) resolvedGwUrl = gwJson.addr;
      if (!resolvedGwVersion && gwJson?.version) resolvedGwVersion = gwJson.version;
    } catch {
      resolvedGwUrl = '127.0.0.1:3425';
    }
  }
  if (!resolvedGwUrl) resolvedGwUrl = '127.0.0.1:3425';

  const resolvedDataDir = dataDir !== undefined ? dataDir : dbPath === ':memory:' ? '' : join(directory, 'magpie-dubias');
  const legacyDataDir = dataDir === undefined && dbPath !== ':memory:' ? join(directory, 'modeldial-detector') : null;
  if (resolvedDataDir) {
    mkdirSync(resolvedDataDir, { recursive: true, mode: 0o700 });
    chmodPrivate(resolvedDataDir, 0o700);
  }

  const secret = ensureIdentitySecret(resolvedDataDir);
  const resolvedAdminKey = adminKey !== undefined ? adminKey : readAdminKey(resolvedDataDir, legacyDataDir);
  const store = createStore(dbPath ?? join(resolvedDataDir, 'history.sqlite'));
  const gateway = createGateway({
    url: resolvedGwUrl,
    secret,
    adminKey: resolvedAdminKey,
    localKey,
    fetcher,
  });

  const engineFacade = engines || (await loadDefaultEngines(resolvedDataDir));
  let scannerRef = null;
  const server = await serveDetector({
    port,
    webDir,
    scanner: {
      dispatch: input =>
        scannerRef ? scannerRef.dispatch(input) : Promise.reject(new ProbeError('gateway_unavailable')),
    },
  });

  const externalClient = createExternalClient({
    fetcher: externalFetcher,
    blockedPort: server.port,
  });

  const scanner = createScanner({
    gateway,
    externalClient,
    store,
    engines: engineFacade,
    ...(aliasSyncer !== undefined ? { aliasSyncer } : {}),
    dataDir: resolvedDataDir,
    adminKeyPath: resolvedDataDir ? join(resolvedDataDir, 'admin-key') : null,
    pluginVersion: readPackageVersion(),
    gatewayVersion: resolvedGwVersion,
    now,
    ...(sleep ? { sleep } : {}),
  });
  scannerRef = scanner;

  const timers = [];
  if (enableTimers) {
    const cronTimer = setInterval(() => {
      try {
        scanner.tick();
      } catch {
        // Keep plugin host alive on scheduler errors.
      }
    }, 15_000);
    cronTimer.unref?.();
    timers.push(cronTimer);

    const syncIntervalTimer = setInterval(() => {
      try {
        scanner.tickBankSync({ forceStartup: false });
      } catch {}
    }, 15 * 60_000);
    syncIntervalTimer.unref?.();
    timers.push(syncIntervalTimer);

    if (autoSyncOnStart) {
      const startupSyncTimer = setTimeout(() => {
        try {
          scanner.tickBankSync({ forceStartup: true });
        } catch {}
      }, 15_000);
      startupSyncTimer.unref?.();
      timers.push(startupSyncTimer);
    }

    scanner.tick();
  }

  return {
    port: server.port,
    url: server.url,
    pageToken: server.pageToken,
    scanner,
    store,
    gateway,
    externalClient,
    engines: engineFacade,
    async stop() {
      for (const t of timers) clearInterval(t);
      scanner.stop();
      await server.stop();
      store.close();
    },
  };
}

let activeInstance = null;

function startInMagpie(directory, port, remaining) {
  if (activeInstance) return;
  const retryLater = () => {
    if (remaining > 0) {
      const t = setTimeout(() => startInMagpie(directory, port, remaining - 1), 500);
      t.unref?.();
    }
  };

  let gatewayInfo = null;
  try {
    gatewayInfo = JSON.parse(readFileSync(join(directory, 'gateway.json'), 'utf8'));
  } catch {
    if (remaining > 4 || !process.env.MAGPIE_ADDR) {
      retryLater();
      return;
    }
  }

  // Wait for Magpie to refresh gateway.json after restarts; allow fallback on final attempts if MAGPIE_ADDR exists.
  if (gatewayInfo && typeof gatewayInfo.pid === 'number' && gatewayInfo.pid !== process.ppid && remaining > 4) {
    retryLater();
    return;
  }

  const gatewayUrl = gatewayInfo?.addr || process.env.MAGPIE_ADDR || '127.0.0.1:3425';
  const gatewayVersion = gatewayInfo?.version || null;

  startStandalone({
    port,
    directory,
    gatewayUrl,
    gatewayVersion,
    enableTimers: true,
    autoSyncOnStart: true,
  })
    .then(instance => {
      activeInstance = instance;
    })
    .catch(error => {
      if (error?.code === 'EADDRINUSE' && remaining > 0) {
        retryLater();
        return;
      }
      console.error('Dubias detector plugin could not start:', error?.message || error);
    });
}

export default {
  id: 'magpie-dubias',
  async server(input, options = {}) {
    const port = Number(options.port ?? DEFAULT_PORT);
    if (Number.isInteger(port) && port >= 1024 && port <= 65535) {
      const dir = input?.directory || process.cwd();
      const timer = setTimeout(() => startInMagpie(dir, port, 24), 0);
      timer.unref?.();
    }
    return {};
  },
};

// Direct CLI invocation support: `node ./src/index.js --standalone [--port=45678] [--gateway=127.0.0.1:3425]`
const isDirectMain =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  process.argv[1] &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isDirectMain) {
  const args = process.argv.slice(2);
  const getArg = name => {
    const prefix = `--${name}=`;
    const found = args.find(a => a.startsWith(prefix));
    return found ? found.slice(prefix.length) : undefined;
  };
  const port = Number(getArg('port') ?? process.env.PORT ?? DEFAULT_PORT);
  const gatewayUrl = getArg('gateway') ?? process.env.MAGPIE_ADDR;
  const directory = getArg('dir') ?? process.env.MAGPIE_CONFIG_DIR ?? join(process.env.USERPROFILE || process.env.HOME || process.cwd(), '.config', 'magpie');

  startStandalone({
    port,
    directory,
    gatewayUrl,
    enableTimers: true,
    autoSyncOnStart: false,
  })
    .then(instance => {
      console.log(`Magpie Dubias server listening on ${instance.url}/`);
      const shutdown = async () => {
        await instance.stop();
        process.exit(0);
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
    })
    .catch(err => {
      console.error('Failed to start standalone server:', err);
      process.exit(1);
    });
}
