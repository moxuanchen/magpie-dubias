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

function countIntegersQuick(text) {
  if (typeof text !== 'string' || !text) return 0;
  const matches = text.match(/\b\d+\b/g);
  return matches ? matches.length : 0;
}

function isLikelySsePrefix(trimmed) {
  return trimmed.startsWith('data:') || trimmed.startsWith('event:') || trimmed.startsWith(':');
}

function isLikelyReasoningModel(model) {
  const m = String(model ?? '').trim().toLowerCase().replace(/^.*\//, '');
  if (!m) return false;
  return /^(o[1-9]\b|o[1-9]-|gpt-[5-9]\b|gpt-[5-9][.-]|codex\b)|(-codex|-thinking|-reasoner|-astra\b|-sol\b|-luna\b|\bqwq\b|\bdeepseek-r1\b)/i.test(
    m,
  );
}

function extractChatDeltaContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter(item => item && (item.type === 'text' || typeof item.text === 'string') && typeof item.text === 'string')
      .map(item => item.text)
      .join('');
  }
  return '';
}

function classifyStreamError(errObj, defaultStatus) {
  const msg =
    typeof errObj === 'string'
      ? errObj
      : typeof errObj?.message === 'string'
        ? errObj.message
        : typeof errObj?.error?.message === 'string'
          ? errObj.error.message
          : '';
  const status = Number.isInteger(errObj?.status)
    ? errObj.status
    : Number.isInteger(errObj?.code)
      ? errObj.code
      : defaultStatus;
  const lower = `${msg} ${errObj?.type ?? ''} ${errObj?.code ?? ''}`.toLowerCase();
  if (status === 429 || /rate.?limit|too many requests|throttl|overloaded/.test(lower)) {
    return new ProbeError('rate_limited', 429, 2_000, msg || 'rate_limited');
  }
  if (status === 402 || /insufficient_quota|quota.*exceeded|out of quota|credit balance/.test(lower)) {
    return new ProbeError('quota_exhausted', status ?? 402, undefined, msg || 'quota_exhausted');
  }
  if (status && status >= 500) {
    return new ProbeError('upstream_error', status, undefined, msg || 'upstream_error');
  }
  return new ProbeError('invalid_response', status, undefined, msg || 'invalid_response');
}

function createProtocolSseAccumulator(protocol, startedAt, onDelta = null) {
  let lineBuffer = '';
  let currentEvent = '';
  let dataLines = [];
  let responseId = null;
  let responseModel = null;
  let rawUsage = null;
  const anthropicUsage = {};
  let ttftMs = null;
  let sawEvent = false;
  let done = false;
  let streamError = null;
  const textParts = [];
  const refusalParts = [];
  let lastEmitAt = 0;

  const emitDelta = (force = false) => {
    if (typeof onDelta !== 'function') return;
    const ts = Date.now();
    if (!force && ts - lastEmitAt < 120) return;
    lastEmitAt = ts;
    const text = textParts.join('');
    try {
      onDelta({ text, parsedCount: countIntegersQuick(text), ttftMs });
    } catch {}
  };

  const pushText = piece => {
    const isFirst = ttftMs === null;
    if (isFirst) ttftMs = Math.max(1, Date.now() - startedAt);
    textParts.push(piece);
    emitDelta(isFirst);
  };

  function handleOpenAIChat(obj) {
    if (obj.error) {
      streamError = obj.error;
      return;
    }
    if (typeof obj.id === 'string' && obj.id) responseId = obj.id;
    if (typeof obj.model === 'string' && obj.model) responseModel = obj.model;
    if (obj.usage && typeof obj.usage === 'object') rawUsage = obj.usage;

    const choice = Array.isArray(obj.choices) ? obj.choices[0] : null;
    if (!choice) return;
    const delta = choice.delta ?? choice.message ?? null;
    if (delta && typeof delta === 'object') {
      const piece = extractChatDeltaContent(delta.content);
      if (piece) {
        pushText(piece);
      }
      if (typeof delta.refusal === 'string' && delta.refusal) {
        refusalParts.push(delta.refusal);
      }
    }
  }

  function handleOpenAIResponses(obj, eventName) {
    const evtType = typeof obj.type === 'string' && obj.type ? obj.type : eventName;
    if (evtType === 'error' || evtType === 'response.failed' || obj.error) {
      streamError = obj.error ?? obj.response?.error ?? obj;
      return;
    }
    const resp = obj.response && typeof obj.response === 'object' ? obj.response : null;
    if (resp) {
      if (typeof resp.id === 'string' && resp.id) responseId = resp.id;
      if (typeof resp.model === 'string' && resp.model) responseModel = resp.model;
      if (resp.usage && typeof resp.usage === 'object') rawUsage = resp.usage;
    } else {
      if (typeof obj.id === 'string' && obj.id && !responseId) responseId = obj.id;
      if (typeof obj.model === 'string' && obj.model) responseModel = obj.model;
      if (obj.usage && typeof obj.usage === 'object') rawUsage = obj.usage;
    }

    if (evtType === 'response.output_text.delta') {
      const piece = typeof obj.delta === 'string' ? obj.delta : typeof obj.text === 'string' ? obj.text : '';
      if (piece) {
        pushText(piece);
      }
      return;
    }

    if (evtType === 'response.output_text.done') {
      if (!textParts.length && typeof obj.text === 'string' && obj.text) {
        pushText(obj.text);
      }
      return;
    }

    if (evtType === 'response.completed' || evtType === 'response.done' || evtType === 'response.incomplete') {
      done = true;
      const target = resp ?? obj;
      if (!textParts.length) {
        const fallback = parseOpenAIResponses(target);
        if (fallback?.text) {
          pushText(fallback.text);
        }
      }
    }
  }

  function handleAnthropicMessages(obj, eventName) {
    const evtType = typeof obj.type === 'string' && obj.type ? obj.type : eventName;
    if (evtType === 'error' || obj.error) {
      streamError = obj.error ?? obj;
      return;
    }
    if (evtType === 'message_start') {
      const msg = obj.message;
      if (msg && typeof msg === 'object') {
        if (typeof msg.id === 'string' && msg.id) responseId = msg.id;
        if (typeof msg.model === 'string' && msg.model) responseModel = msg.model;
        if (msg.usage && typeof msg.usage === 'object') {
          Object.assign(anthropicUsage, msg.usage);
        }
      }
      return;
    }
    if (evtType === 'content_block_start') {
      if (obj.content_block?.type === 'text' && typeof obj.content_block?.text === 'string' && obj.content_block.text) {
        pushText(obj.content_block.text);
      }
      return;
    }
    if (evtType === 'content_block_delta') {
      const piece =
        obj.delta?.type === 'text_delta' || typeof obj.delta?.text === 'string'
          ? String(obj.delta?.text ?? '')
          : '';
      if (piece) {
        pushText(piece);
      }
      return;
    }
    if (evtType === 'message_delta') {
      if (obj.usage && typeof obj.usage === 'object') {
        Object.assign(anthropicUsage, obj.usage);
      }
      return;
    }
    if (evtType === 'message_stop') {
      done = true;
    }
  }

  function dispatchEvent(eventName, payload) {
    const trimmed = payload.trim();
    if (!trimmed) return;
    if (trimmed === '[DONE]') {
      done = true;
      sawEvent = true;
      return;
    }
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (!obj || typeof obj !== 'object') return;
    sawEvent = true;

    if (protocol === 'anthropic_messages') {
      handleAnthropicMessages(obj, eventName);
    } else if (protocol === 'openai_responses') {
      handleOpenAIResponses(obj, eventName);
    } else {
      handleOpenAIChat(obj);
    }
  }

  function flushEvent() {
    if (!dataLines.length) {
      currentEvent = '';
      return;
    }
    const payload = dataLines.join('\n');
    const eventName = currentEvent;
    dataLines = [];
    currentEvent = '';
    dispatchEvent(eventName, payload);
  }

  function processLine(rawLine) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line === '') {
      flushEvent();
      return;
    }
    if (line.startsWith(':')) return;
    if (line.startsWith('event:')) {
      if (dataLines.length) flushEvent();
      currentEvent = (line[6] === ' ' ? line.slice(7) : line.slice(6)).trim();
      return;
    }
    if (line.startsWith('data:')) {
      const value = line[5] === ' ' ? line.slice(6) : line.slice(5);
      if (dataLines.length) {
        const pending = dataLines.join('\n').trim();
        if (pending === '[DONE]') {
          flushEvent();
        } else if (pending.startsWith('{') && pending.endsWith('}')) {
          try {
            JSON.parse(pending);
            flushEvent();
          } catch {
            // Multi-line JSON event still accumulating.
          }
        }
      }
      dataLines.push(value);
    }
  }

  function push(chunkText) {
    if (!chunkText) return;
    lineBuffer += chunkText;
    let idx;
    while ((idx = lineBuffer.indexOf('\n')) !== -1) {
      const line = lineBuffer.slice(0, idx);
      lineBuffer = lineBuffer.slice(idx + 1);
      processLine(line);
    }
  }

  function finish() {
    if (lineBuffer.length) {
      processLine(lineBuffer);
      lineBuffer = '';
    }
    flushEvent();
  }

  function getText() {
    return textParts.join('');
  }

  function result() {
    let usageObj = rawUsage;
    let promptTokens = null;
    let completionTokens = null;
    let totalTokens = null;

    if (protocol === 'anthropic_messages') {
      usageObj = Object.keys(anthropicUsage).length ? { ...anthropicUsage } : null;
      if (usageObj) {
        promptTokens = Number.isFinite(usageObj.input_tokens) ? Number(usageObj.input_tokens) : null;
        completionTokens = Number.isFinite(usageObj.output_tokens) ? Number(usageObj.output_tokens) : null;
        totalTokens = promptTokens !== null && completionTokens !== null ? promptTokens + completionTokens : null;
      }
    } else if (usageObj && typeof usageObj === 'object') {
      promptTokens = Number.isFinite(usageObj.prompt_tokens)
        ? Number(usageObj.prompt_tokens)
        : Number.isFinite(usageObj.input_tokens)
          ? Number(usageObj.input_tokens)
          : null;
      completionTokens = Number.isFinite(usageObj.completion_tokens)
        ? Number(usageObj.completion_tokens)
        : Number.isFinite(usageObj.output_tokens)
          ? Number(usageObj.output_tokens)
          : null;
      totalTokens = Number.isFinite(usageObj.total_tokens)
        ? Number(usageObj.total_tokens)
        : promptTokens !== null && completionTokens !== null
          ? promptTokens + completionTokens
          : null;
    }

    return {
      text: textParts.join(''),
      refusal: refusalParts.join(''),
      responseModel,
      responseId,
      promptTokens,
      completionTokens,
      totalTokens,
      usage: usageObj ?? null,
      ttftMs,
      sawEvent,
      done,
      streamError,
    };
  }

  return { push, finish, getText, result };
}

function httpViaProxy({
  url,
  method,
  headers,
  body,
  proxyUrl,
  timeout = 120_000,
  firstChunkTimeout = 45_000,
  idleTimeout = 30_000,
  signal,
  protocol = null,
  minPartialIntegers = 80,
  onDelta = null,
}) {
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
    let totalTimer = null;
    let firstChunkTimer = null;
    let idleTimer = null;

    const startedAt = Date.now();
    let mode = null;
    let resStatus = 0;
    let resHeaders = new Headers();
    let sawFirstBytes = false;
    let firstByteAt = null;
    let decoder = null;
    let sseAcc = null;

    const clearTimers = () => {
      if (totalTimer) {
        clearTimeout(totalTimer);
        totalTimer = null;
      }
      if (firstChunkTimer) {
        clearTimeout(firstChunkTimer);
        firstChunkTimer = null;
      }
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
    };

    const destroyTransport = () => {
      try { activeReq?.destroy(); } catch {}
      try { activeSock?.destroy(); } catch {}
    };

    const finish = (err, res) => {
      if (settled) return;
      settled = true;
      clearTimers();
      signal?.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve(res);
    };

    const buildSseResult = truncatedStream => {
      const latencyMs = Math.max(1, Date.now() - startedAt);
      const parsed = sseAcc.result();
      const rawTtft = parsed.ttftMs ?? (firstByteAt ? Math.max(1, firstByteAt - startedAt) : latencyMs);
      return {
        status: resStatus,
        ok: true,
        headers: resHeaders,
        streamed: true,
        truncatedStream: Boolean(truncatedStream),
        parsed,
        ttftMs: Math.max(1, Math.min(rawTtft, latencyMs)),
        latencyMs,
      };
    };

    const onWatchdogTimeout = reason => {
      if (settled) return;
      clearTimers();
      destroyTransport();
      if (mode === 'sse' && sseAcc && (reason === 'idle_timeout' || reason === 'total_timeout')) {
        if (decoder) {
          const tail = decoder.decode();
          if (tail) sseAcc.push(tail);
        }
        sseAcc.finish();
        if (countIntegersQuick(sseAcc.getText()) >= minPartialIntegers) {
          finish(null, buildSseResult(true));
          return;
        }
      }
      finish(new ProbeError('timeout'));
    };

    const resetIdleTimer = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => onWatchdogTimeout('idle_timeout'), idleTimeout);
    };

    const onAbort = () => {
      destroyTransport();
      finish(new ProbeError('cancelled'));
    };
    if (signal?.aborted) return onAbort();
    signal?.addEventListener('abort', onAbort, { once: true });

    totalTimer = setTimeout(() => onWatchdogTimeout('total_timeout'), timeout);
    firstChunkTimer = setTimeout(() => onWatchdogTimeout('first_chunk_timeout'), Math.min(firstChunkTimeout, timeout));

    const readResponse = res => {
      resStatus = res.statusCode ?? 0;
      const ok = resStatus >= 200 && resStatus < 300;
      resHeaders = new Headers(
        Object.entries(res.headers).flatMap(([k, v]) =>
          Array.isArray(v) ? v.map(x => [k, x]) : v !== undefined ? [[k, String(v)]] : [],
        ),
      );
      const contentType = String(resHeaders.get('content-type') || '').toLowerCase();

      if (!ok || !protocol) {
        if (firstChunkTimer) {
          clearTimeout(firstChunkTimer);
          firstChunkTimer = null;
        }
        const chunks = [];
        res.on('data', chunk => {
          if (!chunk || !chunk.length) return;
          if (!sawFirstBytes) {
            sawFirstBytes = true;
            firstByteAt = Date.now();
          }
          resetIdleTimer();
          chunks.push(chunk);
        });
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          const latencyMs = Math.max(1, Date.now() - startedAt);
          const rawTtft = firstByteAt ? Math.max(1, firstByteAt - startedAt) : latencyMs;
          finish(null, {
            status: resStatus,
            ok,
            headers: resHeaders,
            streamed: false,
            truncatedStream: false,
            text: raw,
            ttftMs: Math.max(1, Math.min(rawTtft, latencyMs)),
            latencyMs,
          });
        });
        res.on('error', () => finish(new ProbeError('gateway_unavailable')));
        return;
      }

      decoder = new TextDecoder('utf-8');
      sseAcc = createProtocolSseAccumulator(protocol, startedAt, onDelta);
      mode = contentType.includes('text/event-stream')
        ? 'sse'
        : contentType.includes('application/json')
          ? 'json'
          : null;
      let pendingPrefix = '';
      const rawChunks = [];

      res.on('data', chunk => {
        if (settled || !chunk || chunk.length === 0) return;
        if (!sawFirstBytes) {
          sawFirstBytes = true;
          firstByteAt = Date.now();
          if (firstChunkTimer) {
            clearTimeout(firstChunkTimer);
            firstChunkTimer = null;
          }
        }
        resetIdleTimer();

        const decoded = decoder.decode(chunk, { stream: true });
        if (!decoded) return;

        if (mode === null) {
          pendingPrefix += decoded;
          const trimmed = pendingPrefix.trimStart();
          if (!trimmed) return;
          if (trimmed[0] === '{' || trimmed[0] === '[') {
            mode = 'json';
            rawChunks.push(pendingPrefix);
          } else if (isLikelySsePrefix(trimmed)) {
            mode = 'sse';
            sseAcc.push(pendingPrefix);
          } else {
            mode = 'json';
            rawChunks.push(pendingPrefix);
          }
          pendingPrefix = '';
        } else if (mode === 'sse') {
          sseAcc.push(decoded);
        } else {
          rawChunks.push(decoded);
        }
      });

      res.on('end', () => {
        if (settled) return;
        const tail = decoder.decode();
        if (mode === null) {
          pendingPrefix += tail;
          const trimmed = pendingPrefix.trimStart();
          if (isLikelySsePrefix(trimmed)) {
            mode = 'sse';
            sseAcc.push(pendingPrefix);
          } else {
            mode = 'json';
            rawChunks.push(pendingPrefix);
          }
        } else if (mode === 'sse') {
          if (tail) sseAcc.push(tail);
        } else if (tail) {
          rawChunks.push(tail);
        }

        if (mode === 'sse') {
          sseAcc.finish();
          const parsed = sseAcc.result();
          if (parsed.streamError) {
            if (countIntegersQuick(parsed.text) >= minPartialIntegers) {
              finish(null, buildSseResult(true));
              return;
            }
            finish(classifyStreamError(parsed.streamError, resStatus));
            return;
          }
          finish(null, buildSseResult(false));
          return;
        }

        const latencyMs = Math.max(1, Date.now() - startedAt);
        const rawTtft = firstByteAt ? Math.max(1, firstByteAt - startedAt) : latencyMs;
        finish(null, {
          status: resStatus,
          ok: true,
          headers: resHeaders,
          streamed: false,
          truncatedStream: false,
          text: rawChunks.join(''),
          ttftMs: Math.max(1, Math.min(rawTtft, latencyMs)),
          latencyMs,
        });
      });

      res.on('error', () => {
        if (settled) return;
        if (mode === 'sse' && sseAcc && !signal?.aborted) {
          const tail = decoder ? decoder.decode() : '';
          if (tail) sseAcc.push(tail);
          sseAcc.finish();
          if (countIntegersQuick(sseAcc.getText()) >= minPartialIntegers) {
            finish(null, buildSseResult(true));
            return;
          }
        }
        finish(new ProbeError('gateway_unavailable'));
      });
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

async function performRequest({
  url,
  method = 'GET',
  headers = {},
  body,
  timeout = 120_000,
  firstChunkTimeout = 45_000,
  idleTimeout = 30_000,
  signal,
  fetcher = fetch,
  protocol = null,
  minPartialIntegers = 80,
  onDelta = null,
}) {
  const startedAt = Date.now();
  const proxyUrl = resolveProxyUrl(url);
  const isNodeWithProxy =
    typeof globalThis.Bun === 'undefined' &&
    fetcher === fetch &&
    Boolean(proxyUrl) &&
    /^https?:\/\//i.test(proxyUrl);

  if (isNodeWithProxy) {
    return httpViaProxy({
      url,
      method,
      headers,
      body,
      proxyUrl,
      timeout,
      firstChunkTimeout,
      idleTimeout,
      signal,
      protocol,
      minPartialIntegers,
      onDelta,
    });
  }

  const reqController = new AbortController();
  let abortReason = null;
  let activeReader = null;
  let abortResolve;
  const abortPromise = new Promise(resolve => {
    abortResolve = resolve;
  });

  const triggerAbort = reason => {
    if (abortReason) return;
    abortReason = reason;
    try { reqController.abort(); } catch {}
    try { activeReader?.cancel?.().catch(() => {}); } catch {}
    abortResolve({ aborted: true, reason });
  };

  const onParentAbort = () => triggerAbort('cancelled');
  if (signal?.aborted) {
    triggerAbort('cancelled');
    throw new ProbeError('cancelled');
  }
  signal?.addEventListener('abort', onParentAbort, { once: true });

  let totalTimer = setTimeout(() => triggerAbort('total_timeout'), timeout);
  let firstChunkTimer = setTimeout(
    () => triggerAbort('first_chunk_timeout'),
    Math.min(firstChunkTimeout, timeout),
  );
  let idleTimer = null;

  const clearFirstChunkTimer = () => {
    if (firstChunkTimer) {
      clearTimeout(firstChunkTimer);
      firstChunkTimer = null;
    }
  };
  const resetIdleTimer = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => triggerAbort('idle_timeout'), idleTimeout);
  };
  const cleanup = () => {
    if (totalTimer) {
      clearTimeout(totalTimer);
      totalTimer = null;
    }
    clearFirstChunkTimer();
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    signal?.removeEventListener('abort', onParentAbort);
  };

  try {
    let response;
    try {
      response = await fetcher(url, {
        method,
        headers,
        body,
        redirect: 'follow',
        signal: reqController.signal,
      });
    } catch {
      if (signal?.aborted || abortReason === 'cancelled') throw new ProbeError('cancelled');
      if (abortReason) throw new ProbeError('timeout');
      throw new ProbeError('gateway_unavailable');
    }

    const contentType = String(response.headers?.get?.('content-type') || '').toLowerCase();

    if (!response.ok || !protocol) {
      clearFirstChunkTimer();
      let text = '';
      try {
        const textP = response.text();
        textP.catch(() => {});
        const raced = await Promise.race([textP.then(val => ({ val })), abortPromise]);
        if (raced?.aborted) {
          throw new ProbeError(raced.reason === 'cancelled' || signal?.aborted ? 'cancelled' : 'timeout');
        }
        text = raced.val;
      } catch (error) {
        if (error instanceof ProbeError) throw error;
        throw new ProbeError(
          signal?.aborted || abortReason === 'cancelled' ? 'cancelled' : abortReason ? 'timeout' : 'invalid_response',
        );
      }
      const latencyMs = Math.max(1, Date.now() - startedAt);
      return {
        status: response.status,
        ok: response.ok,
        headers: response.headers,
        streamed: false,
        truncatedStream: false,
        text,
        ttftMs: latencyMs,
        latencyMs,
      };
    }

    const buildSseResult = (sseAcc, firstByteAt, truncatedStream) => {
      const latencyMs = Math.max(1, Date.now() - startedAt);
      const parsed = sseAcc.result();
      const rawTtft = parsed.ttftMs ?? (firstByteAt ? Math.max(1, firstByteAt - startedAt) : latencyMs);
      return {
        status: response.status,
        ok: true,
        headers: response.headers,
        streamed: true,
        truncatedStream: Boolean(truncatedStream),
        parsed,
        ttftMs: Math.max(1, Math.min(rawTtft, latencyMs)),
        latencyMs,
      };
    };

    // Mock Response fallback when response.body.getReader is unavailable.
    if (!response.body || typeof response.body.getReader !== 'function') {
      clearFirstChunkTimer();
      let rawText = '';
      try {
        const textP = typeof response.text === 'function' ? response.text() : response.json().then(v => JSON.stringify(v));
        textP.catch(() => {});
        const raced = await Promise.race([textP.then(val => ({ val })), abortPromise]);
        if (raced?.aborted) {
          throw new ProbeError(raced.reason === 'cancelled' || signal?.aborted ? 'cancelled' : 'timeout');
        }
        rawText = raced.val;
      } catch (error) {
        if (error instanceof ProbeError) throw error;
        throw new ProbeError(
          signal?.aborted || abortReason === 'cancelled' ? 'cancelled' : abortReason ? 'timeout' : 'invalid_response',
        );
      }
      const trimmed = String(rawText ?? '').trimStart();
      if (
        contentType.includes('text/event-stream') ||
        (!contentType.includes('application/json') && isLikelySsePrefix(trimmed))
      ) {
        const sseAcc = createProtocolSseAccumulator(protocol, startedAt, onDelta);
        sseAcc.push(rawText);
        sseAcc.finish();
        const parsed = sseAcc.result();
        if (parsed.streamError && countIntegersQuick(parsed.text) < minPartialIntegers) {
          throw classifyStreamError(parsed.streamError, response.status);
        }
        return buildSseResult(sseAcc, Date.now(), false);
      }
      const latencyMs = Math.max(1, Date.now() - startedAt);
      return {
        status: response.status,
        ok: true,
        headers: response.headers,
        streamed: false,
        truncatedStream: false,
        text: rawText,
        ttftMs: latencyMs,
        latencyMs,
      };
    }

    const reader = response.body.getReader();
    activeReader = reader;
    const decoder = new TextDecoder('utf-8');
    const sseAcc = createProtocolSseAccumulator(protocol, startedAt, onDelta);
    let mode = contentType.includes('text/event-stream')
      ? 'sse'
      : contentType.includes('application/json')
        ? 'json'
        : null;
    let pendingPrefix = '';
    const rawChunks = [];
    let sawFirstBytes = false;
    let firstByteAt = null;

    try {
      while (true) {
        let step;
        try {
          const readP = reader.read();
          readP.catch(() => {});
          step = await Promise.race([readP, abortPromise]);
        } catch {
          if (signal?.aborted || abortReason === 'cancelled') {
            throw new ProbeError('cancelled');
          }
          if (mode === 'sse') {
            const tail = decoder.decode();
            if (tail) sseAcc.push(tail);
            sseAcc.finish();
            if (countIntegersQuick(sseAcc.getText()) >= minPartialIntegers) {
              return buildSseResult(sseAcc, firstByteAt, true);
            }
          }
          throw new ProbeError(abortReason ? 'timeout' : 'invalid_response');
        }

        if (step?.aborted) {
          const reason = step.reason || abortReason;
          if (reason === 'cancelled' || signal?.aborted) {
            throw new ProbeError('cancelled');
          }
          if ((reason === 'idle_timeout' || reason === 'total_timeout') && mode === 'sse') {
            const tail = decoder.decode();
            if (tail) sseAcc.push(tail);
            sseAcc.finish();
            if (countIntegersQuick(sseAcc.getText()) >= minPartialIntegers) {
              return buildSseResult(sseAcc, firstByteAt, true);
            }
          }
          throw new ProbeError('timeout');
        }

        if (step.done) break;
        const chunk = step.value;
        if (!chunk || chunk.byteLength === 0) continue;

        if (!sawFirstBytes) {
          sawFirstBytes = true;
          firstByteAt = Date.now();
          clearFirstChunkTimer();
        }
        resetIdleTimer();

        const decoded = decoder.decode(chunk, { stream: true });
        if (!decoded) continue;

        if (mode === null) {
          pendingPrefix += decoded;
          const trimmed = pendingPrefix.trimStart();
          if (!trimmed) continue;
          if (trimmed[0] === '{' || trimmed[0] === '[') {
            mode = 'json';
            rawChunks.push(pendingPrefix);
          } else if (isLikelySsePrefix(trimmed)) {
            mode = 'sse';
            sseAcc.push(pendingPrefix);
          } else {
            mode = 'json';
            rawChunks.push(pendingPrefix);
          }
          pendingPrefix = '';
        } else if (mode === 'sse') {
          sseAcc.push(decoded);
        } else {
          rawChunks.push(decoded);
        }
      }

      const tail = decoder.decode();
      if (mode === null) {
        pendingPrefix += tail;
        const trimmed = pendingPrefix.trimStart();
        if (isLikelySsePrefix(trimmed)) {
          mode = 'sse';
          sseAcc.push(pendingPrefix);
        } else {
          mode = 'json';
          rawChunks.push(pendingPrefix);
        }
      } else if (mode === 'sse') {
        if (tail) sseAcc.push(tail);
      } else if (tail) {
        rawChunks.push(tail);
      }

      if (mode === 'sse') {
        sseAcc.finish();
        const parsed = sseAcc.result();
        if (parsed.streamError) {
          if (countIntegersQuick(parsed.text) >= minPartialIntegers) {
            return buildSseResult(sseAcc, firstByteAt, true);
          }
          throw classifyStreamError(parsed.streamError, response.status);
        }
        return buildSseResult(sseAcc, firstByteAt, false);
      }

      const latencyMs = Math.max(1, Date.now() - startedAt);
      const rawTtft = firstByteAt ? Math.max(1, firstByteAt - startedAt) : latencyMs;
      return {
        status: response.status,
        ok: true,
        headers: response.headers,
        streamed: false,
        truncatedStream: false,
        text: rawChunks.join(''),
        ttftMs: Math.max(1, Math.min(rawTtft, latencyMs)),
        latencyMs,
      };
    } finally {
      activeReader = null;
      try {
        reader.releaseLock();
      } catch {}
    }
  } finally {
    cleanup();
  }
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

function nextExternal400State(protocol, state, errMsg) {
  const msg = String(errMsg || '');
  if (/(model[_ ]not[_ ]found|unknown model|invalid.*model|insufficient_quota|credit balance|context_length_exceeded)/i.test(msg)) {
    return null;
  }
  const mentionsStreamOpts = /stream_options|include_usage/i.test(msg);
  const mentionsReasoning = /reasoning[_-]?effort|\breasoning\b/i.test(msg);
  const mentionsStreamOnly = !mentionsStreamOpts && /\bstream\b/i.test(msg);

  if (protocol === 'openai_chat') {
    if (mentionsReasoning && !mentionsStreamOpts && state.useLowEffort) {
      return { ...state, useLowEffort: false };
    }
    if (mentionsStreamOpts && state.useStreamOptions) {
      return { ...state, useStreamOptions: false };
    }
    if (mentionsStreamOnly && state.useStream) {
      return { ...state, useStream: false, useStreamOptions: false };
    }
    if (state.useStreamOptions) {
      return { ...state, useStreamOptions: false };
    }
    if (state.useLowEffort) {
      return { ...state, useLowEffort: false };
    }
    if (state.useStream) {
      return { ...state, useStream: false, useStreamOptions: false };
    }
    return null;
  }

  if (protocol === 'openai_responses') {
    if (mentionsReasoning && state.useLowEffort) {
      return { ...state, useLowEffort: false };
    }
    if (mentionsStreamOnly && state.useStream) {
      return { ...state, useStream: false };
    }
    if (state.useLowEffort) {
      return { ...state, useLowEffort: false };
    }
    if (state.useStream) {
      return { ...state, useStream: false };
    }
    return null;
  }

  if (protocol === 'anthropic_messages') {
    if (state.useStream) {
      return { ...state, useStream: false };
    }
    return null;
  }

  return null;
}

export function createExternalClient({
  fetcher = fetch,
  blockedPort,
  timeout = 120_000,
  firstChunkTimeout = 45_000,
  idleTimeout = 30_000,
  stream = true,
} = {}) {
  async function invokeSingleProtocol({
    baseUrl,
    apiKey,
    protocol,
    headers,
    model,
    prompt,
    maxTokens,
    signal,
    lowEffort = false,
    useStream = stream,
    onDelta = null,
  }) {
    const extraHeaders = sanitizeHeaders(headers, { allowAuth: false });
    const baseReqHeaders = {
      'Content-Type': 'application/json',
      'User-Agent': 'Magpie-Dubias',
      ...extraHeaders,
    };

    let endpoint;
    if (protocol === 'anthropic_messages') {
      endpoint = buildEndpointUrl(baseUrl, '/messages');
      if (apiKey) baseReqHeaders['x-api-key'] = apiKey;
      if (!Object.keys(baseReqHeaders).some(k => k.toLowerCase() === 'anthropic-version')) {
        baseReqHeaders['anthropic-version'] = '2023-06-01';
      }
    } else if (protocol === 'openai_responses') {
      endpoint = buildEndpointUrl(baseUrl, '/responses');
      if (apiKey) baseReqHeaders.Authorization = `Bearer ${apiKey}`;
    } else {
      endpoint = buildEndpointUrl(baseUrl, '/chat/completions');
      if (apiKey) baseReqHeaders.Authorization = `Bearer ${apiKey}`;
    }

    const buildPayload = state => {
      if (protocol === 'anthropic_messages') {
        return {
          model,
          max_tokens: maxTokens,
          messages: [{ role: 'user', content: prompt }],
          ...(state.useStream ? { stream: true } : {}),
        };
      }
      if (protocol === 'openai_responses') {
        return {
          model,
          input: prompt,
          max_output_tokens: maxTokens,
          ...(state.useStream ? { stream: true } : {}),
          ...(state.useLowEffort ? { reasoning: { effort: 'low' } } : {}),
        };
      }
      return {
        model,
        messages: [{ role: 'user', content: prompt }],
        max_tokens: maxTokens,
        stream: state.useStream,
        ...(state.useStream && state.useStreamOptions ? { stream_options: { include_usage: true } } : {}),
        ...(state.useLowEffort ? { reasoning_effort: 'low' } : {}),
      };
    };

    let state = {
      useStream: Boolean(useStream),
      useStreamOptions: Boolean(useStream) && protocol === 'openai_chat',
      useLowEffort: Boolean(lowEffort) && (protocol === 'openai_chat' || protocol === 'openai_responses'),
    };

    let res;
    while (true) {
      const reqHeaders = {
        ...baseReqHeaders,
        ...(state.useStream ? { Accept: 'text/event-stream, application/json' } : {}),
      };
      res = await performRequest({
        url: endpoint,
        method: 'POST',
        headers: reqHeaders,
        body: JSON.stringify(buildPayload(state)),
        timeout,
        firstChunkTimeout,
        idleTimeout,
        signal,
        fetcher,
        protocol,
        onDelta,
      });

      if (res.ok) break;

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

      if (res.status === 400) {
        const nextState = nextExternal400State(protocol, state, snippet);
        if (nextState) {
          state = nextState;
          continue;
        }
      }

      throw new ProbeError(
        code,
        res.status,
        res.status === 429 ? parseRetryAfterMs(res.headers) : undefined,
        snippet || code,
      );
    }

    let parsed;
    if (res.streamed) {
      parsed = res.parsed;
      if (!parsed || (!parsed.sawEvent && !parsed.text)) {
        throw new ProbeError('invalid_response', res.status);
      }
      if (parsed.refusal) {
        throw new ProbeError('invalid_sample', res.status);
      }
    } else {
      const data = parseJsonBody(res.text);
      if (!data || data.error) {
        throw new ProbeError('invalid_response', res.status);
      }
      parsed =
        protocol === 'anthropic_messages'
          ? parseAnthropicMessages(data)
          : protocol === 'openai_responses'
            ? parseOpenAIResponses(data)
            : parseOpenAIChat(data);
      if (!parsed) throw new ProbeError('invalid_response', res.status);
    }

    const tokensPerSec =
      parsed.completionTokens && res.latencyMs > 0
        ? Math.round((parsed.completionTokens / (res.latencyMs / 1000)) * 10) / 10
        : null;

    return {
      text: parsed.text,
      responseModel: parsed.responseModel ?? null,
      responseId: parsed.responseId ?? null,
      promptTokens: parsed.promptTokens ?? null,
      completionTokens: parsed.completionTokens ?? null,
      totalTokens: parsed.totalTokens ?? null,
      usage: parsed.usage ?? null,
      detectedProtocol: protocol,
      httpStatus: res.status,
      ttftMs: res.ttftMs,
      latencyMs: res.latencyMs,
      tokensPerSec,
      usedLowEffort: state.useLowEffort,
      streamed: Boolean(res.streamed),
      truncatedStream: Boolean(res.truncatedStream),
      modelNameMismatch: compareClaimedModel(model, parsed.responseModel),
    };
  }

  async function probe({
    baseUrl,
    apiKey,
    protocol = 'auto',
    headers = {},
    model,
    prompt,
    maxTokens = 4096,
    signal,
    stream: probeStream,
    lowEffort,
    onDelta = null,
  }) {
    const cleanUrl = normalizeBaseUrl(baseUrl, blockedPort);
    const order = inferProtocolOrder(cleanUrl, protocol, model);
    const wantStream = typeof probeStream === 'boolean' ? probeStream : stream;
    const wantLowEffort = typeof lowEffort === 'boolean' ? lowEffort : isLikelyReasoningModel(model);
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
          lowEffort: wantLowEffort && (proto === 'openai_chat' || proto === 'openai_responses'),
          useStream: wantStream,
          onDelta,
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
          lowEffort: false,
          useStream: false,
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
        'User-Agent': 'Magpie-Dubias',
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
