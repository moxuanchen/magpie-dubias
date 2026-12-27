import http from 'node:http';
import { randomUUID } from 'node:crypto';

/**
 * Realistic Magpie 0.1.7826 local gateway mock for automated E2E tests.
 * Matches verified live schemas:
 *  - GET /v1/magpie/accounts?models=full
 *  - GET /v1/magpie/quotas  -> { data: [...] } with `pin`
 *  - GET /v1/magpie/trace?after=<seq> -> { seq, pid, routes: [...] } with `who`/`accountId`
 *  - POST /v1/chat/completions
 *  - POST /v1/magpie/admin/login/{on,off}, /v1/magpie/admin/keys/{on,off}
 */
export async function createMockMagpieGateway({
  accounts = [],
  quotas = [],
  adminKey = 'test-admin-key-magpie-1234567890',
  pid = process.pid,
  onCompletion,
  traceMutator,
} = {}) {
  const state = {
    pid,
    seq: 100,
    routes: [],
    requests: [],
    adminCalls: [],
    accounts: accounts.map(a => ({ ...a, models: Array.isArray(a.models) ? [...a.models] : [] })),
    quotas: quotas.map(q => ({ ...q, windows: Array.isArray(q.windows) ? q.windows.map(w => ({ ...w })) : [] })),
    onCompletion,
    traceMutator,
    failQuotas: false,
    failAccounts: false,
  };

  function readJson(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        try {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve(text ? JSON.parse(text) : {});
        } catch (err) {
          reject(err);
        }
      });
      req.on('error', reject);
    });
  }

  function sendJson(res, status, data, extraHeaders = {}) {
    const payload = JSON.stringify(data);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(payload),
      ...extraHeaders,
    });
    res.end(payload);
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const path = url.pathname;

    try {
      if (req.method === 'GET' && path === '/v1/magpie/accounts') {
        if (state.failAccounts) return sendJson(res, 503, { error: 'unavailable' });
        const filterProv = url.searchParams.get('provider');
        const list = filterProv
          ? state.accounts.filter(a => a.provider === filterProv)
          : state.accounts;
        return sendJson(res, 200, { data: list });
      }

      if (req.method === 'GET' && path === '/v1/magpie/quotas') {
        if (state.failQuotas) return sendJson(res, 503, { error: 'quota_unavailable' });
        return sendJson(res, 200, { data: state.quotas });
      }

      if (req.method === 'GET' && path === '/v1/magpie/trace') {
        const after = Number(url.searchParams.get('after') || 0);
        const routes = state.routes.filter(r => r.seq > after);
        return sendJson(res, 200, {
          object: 'list',
          pid: state.pid,
          seq: state.seq,
          now: Date.now(),
          routes,
          ids: [],
          lifted: [],
          serves: 'app',
          totals: {},
        });
      }

      if (req.method === 'POST' && path.startsWith('/v1/magpie/admin/')) {
        const auth = req.headers.authorization || '';
        if (auth !== `Bearer ${adminKey}`) {
          return sendJson(res, 403, { error: 'forbidden' });
        }
        const body = await readJson(req);
        state.adminCalls.push({ path, body });

        if (path === '/v1/magpie/admin/login/on' || path === '/v1/magpie/admin/login/off') {
          const enable = path.endsWith('/on');
          const found = state.accounts.find(
            a => a.kind === 'account' && a.provider === body.agent && a.user === body.user
          );
          if (!found) return sendJson(res, 404, { error: 'not_found' });
          found.on = enable;
          return sendJson(res, 200, { ok: true, on: found.on });
        }

        if (path === '/v1/magpie/admin/keys/on' || path === '/v1/magpie/admin/keys/off') {
          const enable = path.endsWith('/on');
          const found = state.accounts.find(
            a => a.kind === 'key' && a.provider === body.id && a.id === body.ref
          );
          if (!found) return sendJson(res, 404, { error: 'not_found' });
          found.on = enable;
          return sendJson(res, 200, { ok: true, on: found.on });
        }

        return sendJson(res, 404, { error: 'unknown_admin_route' });
      }

      if (req.method === 'POST' && path === '/v1/chat/completions') {
        const body = await readJson(req);
        const pin = req.headers['x-magpie-account'] || '';
        const session = req.headers['x-magpie-session'] || '';
        const account = state.accounts.find(a => a.pin === pin);

        const reqRecord = {
          ts: Date.now(),
          pin,
          session,
          model: body.model,
          body,
          headers: { ...req.headers },
        };
        state.requests.push(reqRecord);

        const custom = state.onCompletion
          ? await state.onCompletion({ req, body, pin, session, account, state, reqRecord })
          : null;

        const status = custom?.status ?? 200;
        const responseId = custom?.responseId ?? `chatcmpl-${randomUUID()}`;
        const promptText = Array.isArray(body.messages)
          ? body.messages.map(m => (typeof m.content === 'string' ? m.content : '')).join('\n')
          : '';
        const content = custom?.content ?? '12 45 78 103 219 301';
        const responseModel = custom?.responseModel ?? body.model;
        const provider = account?.provider ?? String(body.model || '').split('/')[0] ?? 'codex';
        const seatId = account?.kind === 'key'
          ? `${provider}#${account.id}`
          : `${provider}:${account?.id ?? 'unknown'}`;

        let route = {
          seq: ++state.seq,
          id: `rt-${state.seq}`,
          time: new Date().toISOString(),
          session,
          model: body.model,
          asked: body.model,
          provider,
          pinned: pin,
          done: true,
          status,
          ms: custom?.latencyMs ?? 42,
          ttft: custom?.ttftMs ?? 15,
          responseId: status >= 200 && status < 300 ? responseId : undefined,
          order: account
            ? [
                {
                  id: seatId,
                  provider: account.provider,
                  kind: account.kind === 'key' ? 'provider' : 'account',
                  who: account.user,
                  accountId: account.id,
                  model: body.model,
                  plan: account.plan,
                },
              ]
            : [],
          tries: account
            ? [
                {
                  id: seatId,
                  model: body.model,
                  effort: body.reasoning_effort ?? null,
                  done: true,
                  status,
                  ms: custom?.latencyMs ?? 42,
                  ttft: custom?.ttftMs ?? 15,
                },
              ]
            : [],
        };

        if (custom?.routeOverride) {
          route = typeof custom.routeOverride === 'function'
            ? custom.routeOverride(route)
            : { ...route, ...custom.routeOverride };
        }
        if (state.traceMutator) {
          route = state.traceMutator(route, { body, pin, account }) ?? route;
        }
        if (!custom?.skipTrace) {
          state.routes.push(route);
        }

        if (custom?.delayMs) {
          await new Promise(r => setTimeout(r, custom.delayMs));
        }

        if (status >= 400) {
          return sendJson(
            res,
            status,
            custom?.errorBody ?? { error: { message: custom?.errorMessage ?? `HTTP ${status}` } },
            custom?.headers ?? {}
          );
        }

        const promptTokens = custom?.usage?.prompt_tokens ?? Math.max(8, Math.ceil(promptText.length / 4));
        const completionTokens = custom?.usage?.completion_tokens ?? Math.max(16, Math.ceil(content.length / 3));

        return sendJson(
          res,
          status,
          {
            id: responseId,
            object: 'chat.completion',
            created: Math.floor(Date.now() / 1000),
            model: responseModel,
            choices: [
              {
                index: 0,
                message: {
                  role: 'assistant',
                  content,
                  ...(custom?.refusal ? { refusal: custom.refusal } : {}),
                },
                finish_reason: custom?.finishReason ?? 'stop',
              },
            ],
            usage: {
              prompt_tokens: promptTokens,
              completion_tokens: completionTokens,
              total_tokens: promptTokens + completionTokens,
            },
          },
          custom?.headers ?? {}
        );
      }

      sendJson(res, 404, { error: 'not_found' });
    } catch (err) {
      sendJson(res, 500, { error: err?.message ?? 'mock_error' });
    }
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  return {
    server,
    port,
    addr: `127.0.0.1:${port}`,
    origin: `http://127.0.0.1:${port}`,
    adminKey,
    state,
    close: () => new Promise(resolve => server.close(() => resolve())),
  };
}
