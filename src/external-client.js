import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import { ProbeError } from './gateway.js';

export const EXTERNAL_PROTOCOLS = ['auto', 'openai_chat', 'openai_responses', 'anthropic_messages'];

const FORBIDDEN_HEADER_NAMES = new Set([
  'authorization',
  'x-api-key',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
  'upgrade',
]);

const HEADER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

export function sanitizeHeaders(headers, { allowAuth = false } = {}) {
  const clean = {};
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) return clean;
  let count = 0;
  for (const [rawKey, rawVal] of Object.entries(headers)) {
    if (count >= 24) break;
    if (typeof rawKey !== 'string' || typeof rawVal !== 'string') continue;
    const key = rawKey.trim();
    const val = rawVal.trim();
    if (!key || !val || !HEADER_NAME_RE.test(key) || /[\r\n]/.test(val) || val.length > 512) continue;
    const lower = key.toLowerCase();
    if (!allowAuth && FORBIDDEN_HEADER_NAMES.has(lower)) continue;
    if (allowAuth && ['host', 'content-length', 'transfer-encoding', 'connection', 'upgrade'].includes(lower)) continue;
    clean[key] = val;
    count += 1;
  }
  return clean;
}

export function normalizeBaseUrl(rawUrl, blockedPort) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new ProbeError('invalid_url', 400, undefined, 'Base URL is required');
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new ProbeError('invalid_url', 400, undefined, 'Invalid Base URL');
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new ProbeError('invalid_url', 400, undefined, 'Only http/https Base URLs are supported');
  }
  if (parsed.username || parsed.password) {
    throw new ProbeError('invalid_url', 400, undefined, 'Credentials in Base URL are not allowed');
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const port = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
  if (
    blockedPort &&
    String(blockedPort) === String(port) &&
    (host === '127.0.0.1' || host === 'localhost' || host === '::1')
  ) {
    throw new ProbeError('invalid_url', 400, undefined, 'Cannot target the plugin server itself');
  }
  parsed.search = '';
  parsed.hash = '';
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${cleanPath}`;
}

function isLoopbackHost(hostname) {
  const h = String(hostname ?? '').toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '::1' || h.endsWith('.localhost') || /^127\./.test(h);
}

function resolveProxyUrl(targetUrl) {
  let u;
  try {
    u = new URL(targetUrl);
  } catch {
    return '';
  }
  if (isLoopbackHost(u.hostname)) return '';
  const noProxy = (process.env.NO_PROXY || process.env.no_proxy || '')
    .split(',')
    .map(s => s.trim().toLowerCase().replace(/^\*?\./, ''))
    .filter(Boolean);
  const host = u.hostname.toLowerCase();
  if (noProxy.some(n => n === '*' || host === n || host.endsWith(`.${n}`))) return '';
  if (u.protocol === 'https:') {
    return process.env.HTTPS_PROXY || process.env.https_proxy || process.env.ALL_PROXY || process.env.all_proxy || '';
  }
  return process.env.HTTP_PROXY || process.env.http_proxy || process.env.ALL_PROXY || process.env.all_proxy || '';
}

function httpViaProxy({ url, method, headers, body, proxyUrl, timeout, signal }) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const proxy = new URL(proxyUrl);
    const isHttpsTarget = target.protocol === 'https:';
    const targetPort = Number(target.port || (isHttpsTarget ? 443 : 80));
    const proxyPort = Number(proxy.port || (proxy.protocol === 'https:' ? 443 : 80));
    const proxyAuth =
      proxy.username || proxy.password
        ? `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64')}`
        : null;

    let settled = false;
    let activeReq = null;
    let activeSock = null;
    const finish = (err, res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve(res);
    };
    const onAbort = () => {
      try { activeReq?.destroy(); } catch {}
      try { activeSock?.destroy(); } catch {}
      finish(new ProbeError('cancelled'));
    };
    if (signal?.aborted) return onAbort();
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      try { activeReq?.destroy(); } catch {}
      try { activeSock?.destroy(); } catch {}
      finish(new ProbeError('timeout'));
    }, timeout);

    const startedAt = Date.now();
    const readResponse = res => {
      const ttftMs = Math.max(1, Date.now() - startedAt);
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        const latencyMs = Math.max(1, Date.now() - startedAt);
        finish(null, {
          status: res.statusCode ?? 0,
          ok: (res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300,
          headers: new Headers(Object.entries(res.headers).flatMap(([k, v]) => (Array.isArray(v) ? v.map(x => [k, x]) : v !== undefined ? [[k, String(v)]] : []))),
          text: raw,
          ttftMs,
          latencyMs,
        });
      });
      res.on('error', () => finish(new ProbeError('gateway_unavailable')));
    };

    if (!isHttpsTarget) {
      const reqHeaders = { ...headers, Host: target.host };
      if (proxyAuth) reqHeaders['Proxy-Authorization'] = proxyAuth;
      activeReq = http.request(
        { host: proxy.hostname, port: proxyPort, method, path: target.href, headers: reqHeaders },
        readResponse,
      );
      activeReq.on('error', () => finish(new ProbeError('gateway_unavailable')));
      if (body !== undefined) activeReq.write(body);
      activeReq.end();
      return;
    }

    const connectHeaders = { Host: `${target.hostname}:${targetPort}` };
    if (proxyAuth) connectHeaders['Proxy-Authorization'] = proxyAuth;
    const connectReq = http.request({
      host: proxy.hostname,
      port: proxyPort,
      method: 'CONNECT',
      path: `${target.hostname}:${targetPort}`,
      headers: connectHeaders,
    });
    activeReq = connectReq;
    connectReq.on('connect', (res, socket) => {
      activeSock = socket;
      if (res.statusCode !== 200) {
        socket.destroy();
        finish(new ProbeError('gateway_unavailable', res.statusCode));
        return;
      }
      const tlsSock = tls.connect({ socket, servername: target.hostname });
      activeSock = tlsSock;
      activeReq = https.request(
        {
          host: target.hostname,
          port: targetPort,
          path: `${target.pathname}${target.search}`,
          method,
          headers,
          createConnection: () => tlsSock,
        },
        readResponse,
      );
      activeReq.on('error', () => finish(new ProbeError('gateway_unavailable')));
      if (body !== undefined) activeReq.write(body);
      activeReq.end();
    });
    connectReq.on('error', () => finish(new ProbeError('gateway_unavailable')));
    connectReq.end();
  });
}

async function performRequest({ url, method = 'GET', headers = {}, body, timeout = 90_000, signal, fetcher = fetch }) {
  const startedAt = Date.now();
  const proxyUrl = resolveProxyUrl(url);
  const isNodeWithProxy = typeof globalThis.Bun === 'undefined' && fetcher === fetch && Boolean(proxyUrl) && /^https?:\/\//i.test(proxyUrl);

  if (isNodeWithProxy) {
    return httpViaProxy({ url, method, headers, body, proxyUrl, timeout, signal });
  }

  const stop = AbortSignal.timeout(timeout);
  let response;
  try {
    response = await fetcher(url, {
      method,
      headers,
      body,
      redirect: 'follow',
      signal: signal ? AbortSignal.any([stop, signal]) : stop,
    });
  } catch {
    throw new ProbeError(signal?.aborted ? 'cancelled' : stop.aborted ? 'timeout' : 'gateway_unavailable');
  }
  const ttftMs = Math.max(1, Date.now() - startedAt);
  let text = '';
  try {
    text = await response.text();
  } catch {
    throw new ProbeError(signal?.aborted ? 'cancelled' : stop.aborted ? 'timeout' : 'invalid_response');
  }
  const latencyMs = Math.max(1, Date.now() - startedAt);
  return {
    status: response.status,
    ok: response.ok,
    headers: response.headers,
    text,
    ttftMs,
    latencyMs,
  };
}

function buildEndpointUrl(baseUrl, suffix) {
  const clean = baseUrl.replace(/\/+$/, '');
  if (
    clean.endsWith('/chat/completions') ||
    clean.endsWith('/responses') ||
    clean.endsWith('/messages')
  ) {
    if (suffix === '/models') {
      return clean.replace(/\/(chat\/completions|responses|messages)$/, '/models');
    }
    if (clean.endsWith(suffix)) return clean;
    return clean.replace(/\/(chat\/completions|responses|messages)$/, suffix);
  }
  if (/\/v\d+(?:alpha|beta)?$/i.test(clean)) {
    return `${clean}${suffix}`;
  }
  return `${clean}/v1${suffix}`;
}

function inferProtocolOrder(baseUrl, protocol, model) {
  if (protocol && protocol !== 'auto') return [protocol];
  const lowerUrl = baseUrl.toLowerCase();
  const lowerModel = String(model ?? '').toLowerCase();
  if (lowerUrl.endsWith('/messages') || lowerUrl.includes('anthropic.com')) {
    return ['anthropic_messages', 'openai_chat', 'openai_responses'];
  }
  if (lowerUrl.endsWith('/responses')) {
    return ['openai_responses', 'openai_chat', 'anthropic_messages'];
  }
  if (lowerUrl.endsWith('/chat/completions')) {
    return ['openai_chat', 'openai_responses', 'anthropic_messages'];
  }
  if (lowerModel.includes('claude') && lowerUrl.includes('anthropic')) {
    return ['anthropic_messages', 'openai_chat'];
  }
  return ['openai_chat', 'openai_responses', 'anthropic_messages'];
}

function parseJsonBody(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function parseOpenAIChat(data) {
  const choice = data?.choices?.[0];
  if (!choice) return null;
  const content = choice.message?.content;
  const text =
    typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? content
            .filter(item => item && typeof item.text === 'string')
            .map(item => item.text)
            .join('')
        : '';
  const u = data?.usage ?? {};
  const promptTokens = Number.isFinite(u.prompt_tokens) ? Number(u.prompt_tokens) : null;
  const completionTokens = Number.isFinite(u.completion_tokens) ? Number(u.completion_tokens) : null;
  const totalTokens = Number.isFinite(u.total_tokens)
    ? Number(u.total_tokens)
    : promptTokens !== null && completionTokens !== null
      ? promptTokens + completionTokens
      : null;
  return {
    text,
    responseModel: typeof data?.model === 'string' ? data.model : null,
    responseId: typeof data?.id === 'string' ? data.id : null,
    promptTokens,
    completionTokens,
    totalTokens,
    usage: data?.usage ?? null,
  };
}

function parseOpenAIResponses(data) {
  let text = typeof data?.output_text === 'string' ? data.output_text : '';
  if (!text && Array.isArray(data?.output)) {
    const parts = [];
    for (const item of data.output) {
      if (typeof item?.text === 'string') parts.push(item.text);
      if (Array.isArray(item?.content)) {
        for (const c of item.content) {
          if (typeof c?.text === 'string') parts.push(c.text);
        }
      }
    }
    text = parts.join('');
  }
  const u = data?.usage ?? {};
  const promptTokens = Number.isFinite(u.input_tokens)
    ? Number(u.input_tokens)
    : Number.isFinite(u.prompt_tokens)
      ? Number(u.prompt_tokens)
      : null;
  const completionTokens = Number.isFinite(u.output_tokens)
    ? Number(u.output_tokens)
    : Number.isFinite(u.completion_tokens)
      ? Number(u.completion_tokens)
      : null;
  const totalTokens = Number.isFinite(u.total_tokens)
    ? Number(u.total_tokens)
    : promptTokens !== null && completionTokens !== null
      ? promptTokens + completionTokens
      : null;
  return {
    text,
    responseModel: typeof data?.model === 'string' ? data.model : null,
    responseId: typeof data?.id === 'string' ? data.id : null,
    promptTokens,
    completionTokens,
    totalTokens,
    usage: data?.usage ?? null,
  };
}

function parseAnthropicMessages(data) {
  const parts = Array.isArray(data?.content)
    ? data.content
        .filter(item => item && item.type === 'text' && typeof item.text === 'string')
        .map(item => item.text)
    : [];
  const text = parts.join('');
  const u = data?.usage ?? {};
  const promptTokens = Number.isFinite(u.input_tokens) ? Number(u.input_tokens) : null;
  const completionTokens = Number.isFinite(u.output_tokens) ? Number(u.output_tokens) : null;
  const totalTokens =
    promptTokens !== null && completionTokens !== null ? promptTokens + completionTokens : null;
  return {
    text,
    responseModel: typeof data?.model === 'string' ? data.model : null,
    responseId: typeof data?.id === 'string' ? data.id : null,
    promptTokens,
    completionTokens,
    totalTokens,
    usage: data?.usage ?? null,
  };
}

export function compareClaimedModel(requestedModel, returnedModel) {
  if (!requestedModel || !returnedModel) return false;
  const norm = s =>
    String(s)
      .trim()
      .toLowerCase()
      .replace(/^[a-z0-9_.-]+\//i, '')
      .replace(/-(\d{4}-\d{2}-\d{2}|\d{8})$/, '');
  const req = norm(requestedModel);
  const ret = norm(returnedModel);
  if (!req || !ret) return false;
  if (req === ret) return false;
  // Allow versioned snapshot suffix on the returned name (e.g. gpt-4o -> gpt-4o-2024-08-06 or claude-sonnet-4-5-20250929)
  if (ret.startsWith(`${req}-`) || req.startsWith(`${ret}-`)) return false;
  return true;
}

function parseRetryAfterMs(headers) {
  const header = headers?.get?.('retry-after');
  if (header && /^\d+$/.test(header.trim())) return Number(header.trim()) * 1000;
  const ts = Date.parse(header ?? '');
  return Number.isFinite(ts) ? Math.max(0, ts - Date.now()) : 2_000;
}

export function createExternalClient({ fetcher = fetch, blockedPort, timeout = 90_000 } = {}) {
  async function invokeSingleProtocol({ baseUrl, apiKey, protocol, headers, model, prompt, maxTokens, signal, lowEffort = false }) {
    const extraHeaders = sanitizeHeaders(headers, { allowAuth: false });
    const reqHeaders = {
      'Content-Type': 'application/json',
      'User-Agent': 'Magpie-ModelDial-Detector',
      ...extraHeaders,
    };

    let endpoint;
    let payload;
    if (protocol === 'anthropic_messages') {
      endpoint = buildEndpointUrl(baseUrl, '/messages');
      if (apiKey) reqHeaders['x-api-key'] = apiKey;
      if (!Object.keys(reqHeaders).some(k => k.toLowerCase() === 'anthropic-version')) {
        reqHeaders['anthropic-version'] = '2023-06-01';
      }
      payload = {
        model,
        max_tokens: maxTokens,
        messages: [{ role: 'user', content: prompt }],
      };
    } else if (protocol === 'openai_responses') {
      endpoint = buildEndpointUrl(baseUrl, '/responses');
      if (apiKey) reqHeaders.Authorization = `Bearer ${apiKey}`;
      payload = {
        model,
        input: prompt,
        max_output_tokens: maxTokens,
        ...(lowEffort ? { reasoning: { effort: 'low' } } : {}),
      };
    } else {
      endpoint = buildEndpointUrl(baseUrl, '/chat/completions');
      if (apiKey) reqHeaders.Authorization = `Bearer ${apiKey}`;
      payload = {
        model,
        messages: [{ role: 'user', content: prompt }],
        max_tokens: maxTokens,
        stream: false,
        ...(lowEffort ? { reasoning_effort: 'low' } : {}),
      };
    }

    const res = await performRequest({
      url: endpoint,
      method: 'POST',
      headers: reqHeaders,
      body: JSON.stringify(payload),
      timeout,
      signal,
      fetcher,
    });

    if (!res.ok) {
      const code =
        res.status === 429
          ? 'rate_limited'
          : res.status === 402
            ? 'quota_exhausted'
            : [401, 403].includes(res.status)
              ? 'forbidden'
              : res.status >= 500
                ? 'upstream_error'
                : 'request_rejected';
      const snippet = typeof res.text === 'string' ? res.text.slice(0, 240) : '';
      throw new ProbeError(code, res.status, res.status === 429 ? parseRetryAfterMs(res.headers) : undefined, snippet || code);
    }

    const data = parseJsonBody(res.text);
    if (!data || data.error) {
      throw new ProbeError('invalid_response', res.status);
    }

    const parsed =
      protocol === 'anthropic_messages'
        ? parseAnthropicMessages(data)
        : protocol === 'openai_responses'
          ? parseOpenAIResponses(data)
          : parseOpenAIChat(data);

    if (!parsed) throw new ProbeError('invalid_response', res.status);
    const tokensPerSec =
      parsed.completionTokens && res.latencyMs > 0
        ? Math.round((parsed.completionTokens / (res.latencyMs / 1000)) * 10) / 10
        : null;

    return {
      ...parsed,
      detectedProtocol: protocol,
      httpStatus: res.status,
      ttftMs: res.ttftMs,
      latencyMs: res.latencyMs,
      tokensPerSec,
      modelNameMismatch: compareClaimedModel(model, parsed.responseModel),
    };
  }

  async function probe({ baseUrl, apiKey, protocol = 'auto', headers = {}, model, prompt, maxTokens = 4096, signal }) {
    const cleanUrl = normalizeBaseUrl(baseUrl, blockedPort);
    const order = inferProtocolOrder(cleanUrl, protocol, model);
    let lastError = null;

    for (let i = 0; i < order.length; i++) {
      const proto = order[i];
      try {
        const res = await invokeSingleProtocol({
          baseUrl: cleanUrl,
          apiKey,
          protocol: proto,
          headers,
          model,
          prompt,
          maxTokens,
          signal,
        });
        if (!res.text || res.text.length > 32_000) {
          throw new ProbeError('invalid_sample', res.httpStatus);
        }
        return res;
      } catch (error) {
        lastError = error;
        if (signal?.aborted || error?.code === 'cancelled') throw error;
        const canFallback =
          protocol === 'auto' &&
          i + 1 < order.length &&
          error instanceof ProbeError &&
          [400, 404, 405, 415, 422].includes(error.httpStatus);
        if (!canFallback) throw error;
      }
    }
    throw lastError ?? new ProbeError('gateway_unavailable');
  }

  async function probeTokenizer({ baseUrl, apiKey, protocol = 'auto', headers = {}, model, prompt, maxTokens = 4, signal }) {
    const cleanUrl = normalizeBaseUrl(baseUrl, blockedPort);
    const order = inferProtocolOrder(cleanUrl, protocol, model);
    let lastError = null;
    for (let i = 0; i < order.length; i++) {
      const proto = order[i];
      try {
        return await invokeSingleProtocol({
          baseUrl: cleanUrl,
          apiKey,
          protocol: proto,
          headers,
          model,
          prompt,
          maxTokens,
          signal,
        });
      } catch (error) {
        lastError = error;
        if (signal?.aborted || error?.code === 'cancelled') throw error;
        const canFallback =
          protocol === 'auto' &&
          i + 1 < order.length &&
          error instanceof ProbeError &&
          [400, 404, 405, 415, 422].includes(error.httpStatus);
        if (!canFallback) throw error;
      }
    }
    throw lastError ?? new ProbeError('gateway_unavailable');
  }

  async function probeModels({ baseUrl, apiKey, protocol = 'auto', headers = {}, signal }) {
    const cleanUrl = normalizeBaseUrl(baseUrl, blockedPort);
    const endpoint = buildEndpointUrl(cleanUrl, '/models');
    const extra = sanitizeHeaders(headers, { allowAuth: false });

    const attempts =
      protocol === 'anthropic_messages'
        ? ['anthropic_messages']
        : protocol === 'openai_chat' || protocol === 'openai_responses'
          ? [protocol]
          : cleanUrl.toLowerCase().includes('anthropic.com')
            ? ['anthropic_messages', 'openai_chat']
            : ['openai_chat', 'anthropic_messages'];

    let lastError = null;
    for (const proto of attempts) {
      const reqHeaders = {
        Accept: 'application/json',
        'User-Agent': 'Magpie-ModelDial-Detector',
        ...extra,
      };
      if (proto === 'anthropic_messages') {
        if (apiKey) reqHeaders['x-api-key'] = apiKey;
        if (!Object.keys(reqHeaders).some(k => k.toLowerCase() === 'anthropic-version')) {
          reqHeaders['anthropic-version'] = '2023-06-01';
        }
      } else if (apiKey) {
        reqHeaders.Authorization = `Bearer ${apiKey}`;
      }

      try {
        const res = await performRequest({
          url: endpoint,
          method: 'GET',
          headers: reqHeaders,
          timeout: Math.min(timeout, 20_000),
          signal,
          fetcher,
        });
        if (!res.ok) {
          const code = [401, 403].includes(res.status) ? 'forbidden' : res.status === 429 ? 'rate_limited' : 'request_rejected';
          lastError = new ProbeError(code, res.status);
          if (attempts.length > 1 && [400, 401, 403, 404, 405].includes(res.status)) continue;
          throw lastError;
        }
        const data = parseJsonBody(res.text);
        const rawList = Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : Array.isArray(data) ? data : null;
        if (!rawList) throw new ProbeError('invalid_catalog', res.status);
        const seen = new Set();
        const models = [];
        for (const item of rawList) {
          const id = typeof item === 'string' ? item : item?.id ?? item?.name;
          if (typeof id !== 'string' || !id.trim() || id.length > 230) continue;
          const trimmed = id.trim();
          if (seen.has(trimmed)) continue;
          seen.add(trimmed);
          models.push({
            id: trimmed,
            ownedBy: typeof item?.owned_by === 'string' ? item.owned_by : typeof item?.type === 'string' ? item.type : null,
          });
        }
        models.sort((a, b) => a.id.localeCompare(b.id));
        return {
          detectedProtocol: proto,
          models,
          latencyMs: res.latencyMs,
        };
      } catch (error) {
        lastError = error;
        if (signal?.aborted || error?.code === 'cancelled') throw error;
      }
    }
    throw lastError ?? new ProbeError('gateway_unavailable');
  }

  return {
    probe,
    probeTokenizer,
    probeModels,
    normalizeBaseUrl: rawUrl => normalizeBaseUrl(rawUrl, blockedPort),
  };
}
