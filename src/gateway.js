import { createHmac, randomUUID } from 'node:crypto';

const providerPattern = /^[a-z0-9][a-z0-9_.-]{0,127}$/i;
const accountPattern = /^[a-z0-9][a-z0-9_.:@-]{0,127}$/i;
const modelPattern = /^[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._:@-]*)+$/i;

export class ProbeError extends Error {
  constructor(code, httpStatus, retryAfter, message) {
    super(message || code);
    this.code = code;
    this.httpStatus = httpStatus;
    this.retryAfter = retryAfter;
  }
}

export function loopback(address) {
  const raw = typeof address === 'string' && address.trim() ? address.trim() : '127.0.0.1:3425';
  const url = new URL(raw.includes('://') ? raw : `http://${raw}`);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('Invalid gateway address');
  }
  url.hostname = '127.0.0.1';
  return url.origin;
}

function parseRetryAfter(header) {
  if (header && /^\d+$/.test(header.trim())) return Number(header.trim()) * 1000;
  const timestamp = Date.parse(header ?? '');
  return Number.isFinite(timestamp) ? Math.max(0, timestamp - Date.now()) : 2_000;
}

function stripProviderPrefix(modelRef, provider) {
  if (typeof modelRef !== 'string') return '';
  const prefix = `${provider}/`;
  return modelRef.startsWith(prefix) ? modelRef.slice(prefix.length) : modelRef;
}

function matchesModelName(candidateModel, target) {
  if (!candidateModel) return true;
  return candidateModel === target.model || candidateModel === stripProviderPrefix(target.model, target.provider);
}

function matchesSeat(route, trial, target) {
  if (!matchesModelName(trial.model, target)) return false;
  const candidates = [...(route.order ?? []), ...(route.left ?? [])];
  const seat = candidates.find(entry => entry.id === trial.id && entry.provider === target.provider);
  if (!seat || !matchesModelName(seat.model, target)) return false;
  if (target.kind === 'key') {
    return (
      seat.id === `${target.provider}#${target.nativeId}` ||
      seat.accountId === target.nativeId ||
      (seat.id === target.provider && seat.kind === 'provider')
    );
  }
  if (seat.kind !== 'account') return false;
  if (typeof seat.accountId === 'string' && seat.accountId && seat.accountId === target.nativeId) return true;
  if (typeof seat.id === 'string' && (seat.id === target.pin || seat.id === `${target.provider}#${target.nativeId}`)) return true;
  return [seat.user, seat.who].some(
    who => typeof who === 'string' && target.user && who.trim().toLowerCase() === target.user.trim().toLowerCase(),
  );
}

function targetsRoute(route, target) {
  if (!route) return false;
  const routedModel = route.model ?? route.asked;
  return route.pinned === target.pin && (!routedModel || matchesModelName(routedModel, target));
}

function targetAttempt(route, target, allowRetries = false) {
  if (!targetsRoute(route, target) || !Array.isArray(route.tries)) return null;
  const tries = route.tries.filter(turn => turn?.id);
  if (!tries.length) return null;
  if (!allowRetries && tries.length !== 1) return null;
  if (!tries.every(trial => matchesSeat(route, trial, target))) return null;
  return tries.at(-1);
}

export function matchesRoute(route, target) {
  const trial = targetAttempt(route, target, false);
  return Boolean(route?.done === true && trial?.done === true && trial.status >= 200 && trial.status < 300);
}

export function safeAccountLabel(user, kind, id) {
  const tail = String(id ?? '').slice(-6) || 'unknown';
  if (kind === 'key') return `API Key · ${tail}`;
  if (typeof user !== 'string' || !user.trim()) return `订阅 · ${tail}`;
  const firstChar = value => (/^[\p{L}\p{N}]/u.test(value) ? Array.from(value)[0] : '•');
  const [login, domain] = user.trim().split('@');
  return `${firstChar(login)}••${domain ? `@${firstChar(domain)}••` : ''} · ${tail}`;
}

export function exhaustedWindows(entry, nowMs = Date.now()) {
  if (!entry) return [];
  const exhausted = [];
  if (entry.held === true || entry.exhausted === true || entry.rateLimited === true) {
    exhausted.push('限流/冷却');
  }
  if (typeof entry.until === 'string' && entry.until) {
    const untilMs = Date.parse(entry.until);
    if (Number.isFinite(untilMs) && untilMs > nowMs && (entry.held === true || entry.limited === true)) {
      if (!exhausted.length) exhausted.push('限流窗口');
    }
  }
  if (!Array.isArray(entry.windows) || !entry.windows.length) return exhausted;
  for (const win of entry.windows) {
    if (!win || win.unlimited === true) continue;
    const resetMs = typeof win.resetsAt === 'string' && win.resetsAt ? Date.parse(win.resetsAt) : NaN;
    if (Number.isFinite(resetMs) && resetMs <= nowMs) continue;
    const depleted =
      win.held === true ||
      win.exhausted === true ||
      win.limited === true ||
      (typeof win.remaining === 'number' && Number.isFinite(win.remaining)
        ? win.remaining <= 0
        : typeof win.used === 'number' && Number.isFinite(win.used) && win.used >= 100);
    if (depleted) exhausted.push(typeof win.name === 'string' && win.name ? win.name : '额度');
  }
  return exhausted;
}

export function exhaustedModelsForQuota(entry, nowMs = Date.now()) {
  if (!entry) return [];
  const held = new Set();
  const checkHoldList = list => {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      if (typeof item === 'string' && item.trim()) {
        held.add(item.trim().toLowerCase());
      } else if (item && typeof item === 'object') {
        const until = typeof item.until === 'string' ? Date.parse(item.until) : typeof item.resetsAt === 'string' ? Date.parse(item.resetsAt) : NaN;
        if (Number.isFinite(until) && until <= nowMs) continue;
        const m = item.model || item.id;
        if (typeof m === 'string' && m.trim()) held.add(m.trim().toLowerCase());
      }
    }
  };
  checkHoldList(entry.heldModels);
  checkHoldList(entry.modelHolds);
  if (Array.isArray(entry.holds)) checkHoldList(entry.holds);
  else if (entry.holds && typeof entry.holds === 'object' && !('tokens' in entry.holds) && !('cost' in entry.holds)) {
    for (const [modelName, val] of Object.entries(entry.holds)) {
      if (val === true) held.add(modelName.toLowerCase());
      else if (typeof val === 'string') {
        const until = Date.parse(val);
        if (!Number.isFinite(until) || until > nowMs) held.add(modelName.toLowerCase());
      } else if (val && typeof val === 'object') {
        const until = typeof val.until === 'string' ? Date.parse(val.until) : NaN;
        if (!Number.isFinite(until) || until > nowMs) held.add(modelName.toLowerCase());
      }
    }
  }
  return [...held];
}

export function formatQuotaSummary(entry, nowMs = Date.now()) {
  if (!entry) return '';
  if (entry.error) return `额度查询异常`;
  if (!Array.isArray(entry.windows) || !entry.windows.length) return '';
  const parts = [];
  for (const win of entry.windows.slice(0, 3)) {
    if (!win) continue;
    const name = typeof win.name === 'string' && win.name ? win.name : '窗口';
    if (win.unlimited === true) {
      parts.push(`${name}: 无限`);
      continue;
    }
    const resetMs = typeof win.resetsAt === 'string' && win.resetsAt ? Date.parse(win.resetsAt) : NaN;
    if (Number.isFinite(resetMs) && resetMs <= nowMs) {
      parts.push(`${name}: 已重置`);
      continue;
    }
    if (typeof win.remaining === 'number' && Number.isFinite(win.remaining)) {
      parts.push(`${name} 剩余 ${Math.max(0, Math.round(win.remaining))}%`);
    } else if (typeof win.used === 'number' && Number.isFinite(win.used)) {
      parts.push(`${name} 已用 ${Math.min(100, Math.round(win.used))}%`);
    }
  }
  return parts.join(' · ');
}

function extractChatText(choice) {
  const content = choice?.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter(item => item && (item.type === 'text' || typeof item.text === 'string') && typeof item.text === 'string')
      .map(item => item.text)
      .join('');
  }
  return '';
}

function extractDeltaContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter(item => item && (item.type === 'text' || typeof item.text === 'string') && typeof item.text === 'string')
      .map(item => item.text)
      .join('');
  }
  return '';
}

function countIntegersQuick(text) {
  if (typeof text !== 'string' || !text) return 0;
  const matches = text.match(/\b\d+\b/g);
  return matches ? matches.length : 0;
}

function isLikelySsePrefix(trimmed) {
  return trimmed.startsWith('data:') || trimmed.startsWith('event:') || trimmed.startsWith(':');
}

function classifyStreamErrorPayload(errObj) {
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
      : undefined;
  const lower = `${msg} ${errObj?.type ?? ''} ${errObj?.code ?? ''}`.toLowerCase();
  if (status === 429 || /rate.?limit|too many requests|throttl/.test(lower)) {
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

function createChatSseParser(startedAt, onDelta = null) {
  let lineBuffer = '';
  let dataLines = [];
  let responseId = null;
  let responseModel = null;
  let finishReason = null;
  let rawUsage = null;
  let ttftMs = null;
  let sawEvent = false;
  let done = false;
  let streamError = null;
  const textParts = [];
  const refusalParts = [];
  let lastEmitAt = 0;

  function emitDelta(force = false) {
    if (typeof onDelta !== 'function') return;
    const ts = Date.now();
    if (!force && ts - lastEmitAt < 120) return;
    lastEmitAt = ts;
    const text = textParts.join('');
    try {
      onDelta({ text, parsedCount: countIntegersQuick(text), ttftMs });
    } catch {}
  }

  function dispatchData(payload) {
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
      const piece = extractDeltaContent(delta.content);
      if (piece) {
        const isFirst = ttftMs === null;
        if (isFirst) ttftMs = Math.max(1, Date.now() - startedAt);
        textParts.push(piece);
        emitDelta(isFirst);
      }
      if (typeof delta.refusal === 'string' && delta.refusal) {
        refusalParts.push(delta.refusal);
      }
    }
    if (typeof choice.finish_reason === 'string' && choice.finish_reason) {
      finishReason = choice.finish_reason;
    }
  }

  function flushEvent() {
    if (!dataLines.length) return;
    const payload = dataLines.join('\n');
    dataLines = [];
    dispatchData(payload);
  }

  function processLine(rawLine) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line === '') {
      flushEvent();
      return;
    }
    if (line.startsWith(':')) return;
    if (line.startsWith('data:')) {
      const value = line[5] === ' ' ? line.slice(6) : line.slice(5);
      // Support compact proxies that omit blank lines between single-line JSON `data:` events.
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
    return {
      text: textParts.join(''),
      refusal: refusalParts.join(''),
      responseId,
      responseModel,
      finishReason,
      usage: rawUsage,
      ttftMs,
      sawEvent,
      done,
      streamError,
    };
  }

  return { push, finish, getText, result };
}

export async function readStreamedResponse(
  response,
  {
    startedAt = Date.now(),
    abortPromise = null,
    getAbortReason = () => null,
    setActiveReader = () => {},
    clearFirstChunkTimer = () => {},
    resetIdleTimer = () => {},
    signal = null,
    minPartialIntegers = 80,
    onDelta = null,
  } = {},
) {
  const contentType = String(response.headers?.get?.('content-type') || '').toLowerCase();

  const buildSseOutput = (sse, firstByteAt, truncatedStream) => {
    const latencyMs = Math.max(1, Date.now() - startedAt);
    const parsed = sse.result();
    const rawTtft = parsed.ttftMs ?? (firstByteAt ? Math.max(1, firstByteAt - startedAt) : latencyMs);
    return {
      streamed: true,
      truncatedStream: Boolean(truncatedStream),
      parsed,
      latencyMs,
      ttftMs: Math.max(1, Math.min(rawTtft, latencyMs)),
    };
  };

  const buildJsonOutput = rawText => {
    let data;
    try {
      data = JSON.parse(rawText);
    } catch {
      throw new ProbeError('invalid_response');
    }
    const latencyMs = Math.max(1, Date.now() - startedAt);
    return {
      streamed: false,
      truncatedStream: false,
      data,
      latencyMs,
      ttftMs: latencyMs,
    };
  };

  // Fallback for mocked Response objects without ReadableStream body.
  if (!response.body || typeof response.body.getReader !== 'function') {
    clearFirstChunkTimer();
    let rawText;
    try {
      const readText =
        typeof response.text === 'function'
          ? response.text()
          : response.json().then(obj => JSON.stringify(obj));
      if (abortPromise) {
        readText.catch(() => {});
        const raced = await Promise.race([
          readText.then(text => ({ ok: true, text })),
          abortPromise,
        ]);
        if (raced?.aborted) {
          throw new ProbeError(raced.reason === 'cancelled' || signal?.aborted ? 'cancelled' : 'timeout');
        }
        rawText = raced.text;
      } else {
        rawText = await readText;
      }
    } catch (error) {
      if (error instanceof ProbeError) throw error;
      const reason = getAbortReason();
      throw new ProbeError(
        signal?.aborted || reason === 'cancelled' ? 'cancelled' : reason ? 'timeout' : 'invalid_response',
      );
    }
    const trimmed = String(rawText ?? '').trimStart();
    if (
      contentType.includes('text/event-stream') ||
      (!contentType.includes('application/json') && isLikelySsePrefix(trimmed))
    ) {
      const sse = createChatSseParser(startedAt, onDelta);
      sse.push(rawText);
      sse.finish();
      const out = buildSseOutput(sse, Date.now(), false);
      if (out.parsed.streamError && countIntegersQuick(out.parsed.text) < minPartialIntegers) {
        throw classifyStreamErrorPayload(out.parsed.streamError);
      }
      return out;
    }
    return buildJsonOutput(rawText);
  }

  const reader = response.body.getReader();
  setActiveReader(reader);
  const decoder = new TextDecoder('utf-8');
  let mode = contentType.includes('text/event-stream')
    ? 'sse'
    : contentType.includes('application/json')
      ? 'json'
      : null;
  let pendingPrefix = '';
  const jsonChunks = [];
  const sse = createChatSseParser(startedAt, onDelta);
  let sawFirstBytes = false;
  let firstByteAt = null;

  try {
    while (true) {
      let step;
      try {
        const readPromise = reader.read();
        if (abortPromise) {
          readPromise.catch(() => {});
          step = await Promise.race([readPromise, abortPromise]);
        } else {
          step = await readPromise;
        }
      } catch {
        const reason = getAbortReason();
        if (signal?.aborted || reason === 'cancelled') {
          throw new ProbeError('cancelled');
        }
        if (mode === 'sse') {
          sse.push(decoder.decode());
          sse.finish();
          if (countIntegersQuick(sse.getText()) >= minPartialIntegers) {
            return buildSseOutput(sse, firstByteAt, true);
          }
        }
        throw new ProbeError(reason ? 'timeout' : 'invalid_response');
      }

      if (step?.aborted) {
        const reason = step.reason || getAbortReason();
        if (reason === 'cancelled' || signal?.aborted) {
          throw new ProbeError('cancelled');
        }
        if ((reason === 'idle_timeout' || reason === 'total_timeout') && mode === 'sse') {
          sse.push(decoder.decode());
          sse.finish();
          if (countIntegersQuick(sse.getText()) >= minPartialIntegers) {
            return buildSseOutput(sse, firstByteAt, true);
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
          jsonChunks.push(pendingPrefix);
        } else if (isLikelySsePrefix(trimmed)) {
          mode = 'sse';
          sse.push(pendingPrefix);
        } else {
          mode = 'json';
          jsonChunks.push(pendingPrefix);
        }
        pendingPrefix = '';
      } else if (mode === 'sse') {
        sse.push(decoded);
      } else {
        jsonChunks.push(decoded);
      }
    }

    const tail = decoder.decode();
    if (mode === null) {
      pendingPrefix += tail;
      const trimmed = pendingPrefix.trimStart();
      if (isLikelySsePrefix(trimmed)) {
        mode = 'sse';
        sse.push(pendingPrefix);
      } else {
        mode = 'json';
        jsonChunks.push(pendingPrefix);
      }
    } else if (mode === 'sse') {
      if (tail) sse.push(tail);
    } else if (tail) {
      jsonChunks.push(tail);
    }

    if (mode === 'sse') {
      sse.finish();
      const parsed = sse.result();
      if (parsed.streamError) {
        if (countIntegersQuick(parsed.text) >= minPartialIntegers) {
          return buildSseOutput(sse, firstByteAt, true);
        }
        throw classifyStreamErrorPayload(parsed.streamError);
      }
      return buildSseOutput(sse, firstByteAt, false);
    }

    return buildJsonOutput(jsonChunks.join(''));
  } finally {
    setActiveReader(null);
    try {
      reader.releaseLock();
    } catch {}
  }
}

function nextGateway400State(state, errMsg) {
  const msg = String(errMsg || '');
  if (/(model[_ ]not[_ ]found|unknown model|invalid.*model|insufficient_quota|credit balance|context_length_exceeded)/i.test(msg)) {
    return null;
  }
  const mentionsStreamOpts = /stream_options|include_usage/i.test(msg);
  const mentionsReasoning = /reasoning[_-]?effort|\breasoning\b/i.test(msg);
  const mentionsStreamOnly = !mentionsStreamOpts && /\bstream\b/i.test(msg);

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

function extractUsage(response) {
  const u = response?.usage;
  if (!u || typeof u !== 'object') {
    return { promptTokens: null, completionTokens: null, totalTokens: null };
  }
  const promptTokens = Number.isFinite(u.prompt_tokens)
    ? Number(u.prompt_tokens)
    : Number.isFinite(u.input_tokens)
      ? Number(u.input_tokens)
      : null;
  const completionTokens = Number.isFinite(u.completion_tokens)
    ? Number(u.completion_tokens)
    : Number.isFinite(u.output_tokens)
      ? Number(u.output_tokens)
      : null;
  const totalTokens = Number.isFinite(u.total_tokens)
    ? Number(u.total_tokens)
    : promptTokens !== null && completionTokens !== null
      ? promptTokens + completionTokens
      : null;
  return { promptTokens, completionTokens, totalTokens };
}

export function createGateway({
  url = '127.0.0.1:3425',
  secret,
  adminKey,
  localKey = process.env.MAGPIE_LOCAL_KEY || process.env.MAGPIE_KEY || '',
  fetcher = fetch,
  probeTimeout = 150_000,
  firstChunkTimeout = 50_000,
  idleTimeout = 35_000,
  stream = true,
} = {}) {
  const origin = loopback(url);
  const keyShape = /^[\x21-\x7e]{12,512}$/;
  const canManage = keyShape.test(adminKey ?? '');
  const cleanLocalKey = typeof localKey === 'string' && keyShape.test(localKey.trim()) ? localKey.trim() : '';

  async function request(path, { body, headers, timeout = 12_000, signal, includeLocalAuth = true } = {}) {
    const stop = AbortSignal.timeout(timeout);
    const mergedHeaders = { ...(headers ?? {}) };
    if (body !== undefined && !Object.keys(mergedHeaders).some(k => k.toLowerCase() === 'content-type')) {
      mergedHeaders['Content-Type'] = 'application/json';
    }
    if (
      includeLocalAuth &&
      cleanLocalKey &&
      !Object.keys(mergedHeaders).some(k => ['authorization', 'x-api-key'].includes(k.toLowerCase()))
    ) {
      mergedHeaders.Authorization = `Bearer ${cleanLocalKey}`;
    }

    let response;
    try {
      response = await fetcher(origin + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: mergedHeaders,
        body: body === undefined ? undefined : JSON.stringify(body),
        proxy: false,
        redirect: 'error',
        signal: signal ? AbortSignal.any([stop, signal]) : stop,
      });
    } catch {
      throw new ProbeError(signal?.aborted ? 'cancelled' : stop.aborted ? 'timeout' : 'gateway_unavailable');
    }

    if (!response.ok) {
      let errMsg = '';
      try {
        const text = await response.text();
        errMsg = text.slice(0, 300);
      } catch {}
      const code =
        response.status === 429
          ? 'rate_limited'
          : [401, 403].includes(response.status)
            ? 'forbidden'
            : response.status >= 500
              ? 'upstream_error'
              : 'request_rejected';
      throw new ProbeError(
        code,
        response.status,
        response.status === 429 ? parseRetryAfter(response.headers.get('retry-after')) : undefined,
        errMsg || code,
      );
    }

    if (response.status === 204) return {};
    try {
      return await response.json();
    } catch {
      throw new ProbeError(signal?.aborted ? 'cancelled' : stop.aborted ? 'timeout' : 'invalid_response');
    }
  }

  async function ping(signal) {
    try {
      const data = await request('/v1/magpie/trace?after=0', { timeout: 3_000, signal });
      return {
        reachable: true,
        url: origin,
        pid: Number.isSafeInteger(data?.pid) ? data.pid : null,
        error: null,
      };
    } catch (error) {
      return {
        reachable: false,
        url: origin,
        pid: null,
        error: error instanceof ProbeError ? error.code : 'gateway_unavailable',
      };
    }
  }

  async function accounts(provider, withModels = true, signal) {
    const normalizedProvider = provider && provider !== 'all' ? provider : undefined;
    if (normalizedProvider && !providerPattern.test(normalizedProvider)) {
      throw new ProbeError('invalid_selection');
    }
    const query = new URLSearchParams();
    if (withModels) query.set('models', 'full');
    if (normalizedProvider) query.set('provider', normalizedProvider);
    const response = await request(`/v1/magpie/accounts?${query}`, { signal });
    const list = Array.isArray(response?.data) ? response.data : Array.isArray(response) ? response : null;
    if (!list) throw new ProbeError('invalid_catalog');

    const counts = new Map();
    const rows = list.flatMap(item => {
      const { provider: pid, id, pin, kind, user, plan } = item ?? {};
      if (
        typeof pid !== 'string' ||
        !providerPattern.test(pid) ||
        (normalizedProvider && pid !== normalizedProvider) ||
        typeof id !== 'string' ||
        !accountPattern.test(id) ||
        pin !== `${pid}/${id}` ||
        !['account', 'key'].includes(kind)
      ) {
        return [];
      }
      const accountId = createHmac('sha256', secret).update(pin).digest('base64url');
      counts.set(accountId, (counts.get(accountId) ?? 0) + 1);

      const modelRows = Array.isArray(item.models)
        ? item.models.flatMap(model => {
            const name = typeof model === 'string' ? model : model?.id;
            if (typeof name !== 'string' || name.length > 230) return [];
            const ref = name.startsWith(`${pid}/`) ? name : `${pid}/${name}`;
            if (!modelPattern.test(ref)) return [];
            const low = Array.isArray(model?.reasoning_levels) && model.reasoning_levels.includes('low');
            return [{ ref, low }];
          })
        : [];
      const models = [...new Set(modelRows.map(({ ref }) => ref))];
      const lowEffort = new Set(modelRows.filter(({ low }) => low).map(({ ref }) => ref));
      const cleanStr = v =>
        typeof v === 'string' && v.length <= 320 && v.trim() && !/[\p{Cc}\p{Cf}]/u.test(v) ? v.trim() : null;
      const login = cleanStr(user);
      const providerName = cleanStr(item.providerName) || pid;
      const rawLabel = cleanStr(item.label);
      const safeLabel = safeAccountLabel(user, kind, id);
      const displayLabel =
        kind === 'key'
          ? (rawLabel && !/sk-[a-z0-9_-]{10,}/i.test(rawLabel) ? `${rawLabel} · ${id.slice(-6)}` : `API Key · ${id.slice(-6)}`)
          : rawLabel || login || `订阅 · ${id.slice(-6)}`;

      return [
        {
          accountId,
          nativeId: id,
          pin,
          provider: pid,
          providerName,
          kind,
          plan: cleanStr(plan),
          user: typeof user === 'string' ? user : undefined,
          rawLabel: rawLabel ?? '',
          label: safeLabel,
          safeLabel,
          displayLabel,
          enabled: item.on === true,
          models,
          lowEffort,
        },
      ];
    });
    return rows.filter(item => counts.get(item.accountId) === 1);
  }

  async function quotas(provider, signal) {
    const normalizedProvider = provider && provider !== 'all' ? provider : undefined;
    if (normalizedProvider && !providerPattern.test(normalizedProvider)) {
      throw new ProbeError('invalid_selection');
    }
    const response = await request('/v1/magpie/quotas', { signal, timeout: 15_000 });
    const list = Array.isArray(response) ? response : Array.isArray(response?.data) ? response.data : null;
    if (!list) throw new ProbeError('invalid_catalog');
    return list.flatMap(item => {
      const pid = item?.provider;
      if (typeof pid !== 'string' || !providerPattern.test(pid) || (normalizedProvider && pid !== normalizedProvider)) {
        return [];
      }
      const windows = Array.isArray(item.windows)
        ? item.windows.flatMap(win => {
            if (!win || typeof win !== 'object') return [];
            return [
              {
                name: typeof win.name === 'string' ? win.name : '',
                remaining: typeof win.remaining === 'number' && Number.isFinite(win.remaining) ? win.remaining : null,
                used: typeof win.used === 'number' && Number.isFinite(win.used) ? win.used : null,
                unlimited: win.unlimited === true,
                held: win.held === true,
                exhausted: win.exhausted === true,
                limited: win.limited === true,
                resetsAt: typeof win.resetsAt === 'string' ? win.resetsAt : null,
              },
            ];
          })
        : [];
      return [
        {
          provider: pid,
          kind: typeof item.kind === 'string' ? item.kind : '',
          plan: typeof item.plan === 'string' ? item.plan : null,
          pin: typeof item.pin === 'string' && item.pin ? item.pin : null,
          user: typeof item.user === 'string' ? item.user : undefined,
          error: typeof item.error === 'string' && item.error ? item.error : undefined,
          held: item.held === true,
          exhausted: item.exhausted === true,
          limited: item.limited === true,
          rateLimited: item.rateLimited === true,
          until: typeof item.until === 'string' ? item.until : null,
          holds: item.holds ?? null,
          heldModels: Array.isArray(item.heldModels) ? item.heldModels : undefined,
          modelHolds: Array.isArray(item.modelHolds) ? item.modelHolds : undefined,
          windows,
        },
      ];
    });
  }

  let traceCursor = 0;
  async function readTrace(after, signal) {
    const trace = await request(`/v1/magpie/trace?after=${after}`, { signal, timeout: 4_000 });
    if (!Number.isSafeInteger(trace?.seq) || !Number.isSafeInteger(trace.pid) || !Array.isArray(trace.routes)) {
      throw new ProbeError('route_unverified');
    }
    traceCursor = Math.max(traceCursor, trace.seq);
    return trace;
  }

  async function requestCompletion(
    path,
    {
      body,
      headers,
      timeout = probeTimeout,
      firstChunkTimeoutMs = firstChunkTimeout,
      idleTimeoutMs = idleTimeout,
      signal,
      onDelta = null,
    } = {},
  ) {
    const mergedHeaders = { ...(headers ?? {}) };
    if (!Object.keys(mergedHeaders).some(k => k.toLowerCase() === 'content-type')) {
      mergedHeaders['Content-Type'] = 'application/json';
    }
    if (
      cleanLocalKey &&
      !Object.keys(mergedHeaders).some(k => ['authorization', 'x-api-key'].includes(k.toLowerCase()))
    ) {
      mergedHeaders.Authorization = `Bearer ${cleanLocalKey}`;
    }

    const startedAt = Date.now();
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
      try {
        reqController.abort();
      } catch {}
      try {
        activeReader?.cancel?.().catch(() => {});
      } catch {}
      abortResolve({ aborted: true, reason });
    };

    const onParentAbort = () => triggerAbort('cancelled');
    if (signal?.aborted) {
      triggerAbort('cancelled');
      throw new ProbeError('cancelled');
    }
    signal?.addEventListener('abort', onParentAbort, { once: true });

    let totalTimer = setTimeout(() => triggerAbort('total_timeout'), timeout);
    let firstChunkTimer = setTimeout(() => triggerAbort('first_chunk_timeout'), firstChunkTimeoutMs);
    let idleTimer = null;

    const clearFirstChunkTimer = () => {
      if (firstChunkTimer) {
        clearTimeout(firstChunkTimer);
        firstChunkTimer = null;
      }
    };
    const resetIdleTimer = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => triggerAbort('idle_timeout'), idleTimeoutMs);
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
        response = await fetcher(origin + path, {
          method: 'POST',
          headers: mergedHeaders,
          body: JSON.stringify(body),
          proxy: false,
          redirect: 'error',
          signal: reqController.signal,
        });
      } catch {
        if (signal?.aborted || abortReason === 'cancelled') throw new ProbeError('cancelled');
        if (abortReason) throw new ProbeError('timeout');
        throw new ProbeError('gateway_unavailable');
      }

      if (!response.ok) {
        clearFirstChunkTimer();
        let errMsg = '';
        try {
          const textP = response.text();
          textP.catch(() => {});
          const raced = await Promise.race([textP.then(text => ({ text })), abortPromise]);
          if (!raced?.aborted && typeof raced?.text === 'string') {
            errMsg = raced.text.slice(0, 300);
          }
        } catch {}
        const code =
          response.status === 429
            ? 'rate_limited'
            : [401, 403].includes(response.status)
              ? 'forbidden'
              : response.status >= 500
                ? 'upstream_error'
                : 'request_rejected';
        throw new ProbeError(
          code,
          response.status,
          response.status === 429 ? parseRetryAfter(response.headers.get('retry-after')) : undefined,
          errMsg || code,
        );
      }

      return await readStreamedResponse(response, {
        startedAt,
        abortPromise,
        getAbortReason: () => abortReason,
        setActiveReader: r => {
          activeReader = r;
        },
        clearFirstChunkTimer,
        resetIdleTimer,
        signal,
        onDelta,
      });
    } finally {
      cleanup();
    }
  }

  async function probe(target, challenge, signal, options = {}) {
    let cursor = null;
    try {
      cursor = await readTrace(traceCursor, signal);
    } catch (error) {
      if (signal?.aborted || error?.code === 'cancelled') throw error;
      cursor = null;
    }

    const wantsLowEffort = Boolean(target.lowEffort?.has(target.model));
    const maxTokens = Number.isInteger(challenge.maxTokens) ? challenge.maxTokens : 4096;
    const initialStream =
      typeof options?.stream === 'boolean'
        ? options.stream
        : typeof challenge?.stream === 'boolean'
          ? challenge.stream
          : Boolean(stream);
    const effProbeTimeout = Number.isFinite(options?.probeTimeout) ? options.probeTimeout : probeTimeout;
    const effFirstChunkTimeout = Number.isFinite(options?.firstChunkTimeout)
      ? options.firstChunkTimeout
      : firstChunkTimeout;
    const effIdleTimeout = Number.isFinite(options?.idleTimeout) ? options.idleTimeout : idleTimeout;

    let session = `magpie-dubias-${randomUUID()}`;
    const executeCompletion = async state => {
      session = `magpie-dubias-${randomUUID()}`;
      const body = {
        model: target.model,
        messages: [{ role: 'user', content: challenge.prompt }],
        max_tokens: maxTokens,
        stream: state.useStream,
        ...(state.useStream && state.useStreamOptions ? { stream_options: { include_usage: true } } : {}),
        ...(state.useLowEffort ? { reasoning_effort: 'low' } : {}),
      };
      const out = await requestCompletion('/v1/chat/completions', {
        body,
        headers: {
          'User-Agent': 'Magpie-Dubias',
          'X-Magpie-Account': target.pin,
          'X-Magpie-Session': session,
          ...(state.useStream ? { Accept: 'text/event-stream, application/json' } : {}),
        },
        timeout: effProbeTimeout,
        firstChunkTimeoutMs: effFirstChunkTimeout,
        idleTimeoutMs: effIdleTimeout,
        signal,
        onDelta: options?.onDelta ?? null,
      });
      return { ...out, usedLowEffort: state.useLowEffort };
    };

    let state = {
      useStream: initialStream,
      useStreamOptions: initialStream,
      useLowEffort: wantsLowEffort,
    };

    let result;
    try {
      while (true) {
        try {
          result = await executeCompletion(state);
          break;
        } catch (error) {
          if (error instanceof ProbeError && error.httpStatus === 400) {
            const nextState = nextGateway400State(state, error.message);
            if (nextState) {
              state = nextState;
              continue;
            }
          }
          throw error;
        }
      }
      if (!result.streamed && (result.data?.error || !result.data?.choices?.[0])) {
        throw new ProbeError('invalid_response');
      }
      if (result.streamed && !result.parsed?.sawEvent && !result.parsed?.text) {
        throw new ProbeError('invalid_response');
      }
    } catch (error) {
      if (!(error instanceof ProbeError) || error.code === 'cancelled' || signal?.aborted) throw error;
      error.probe = true;
      if (cursor) {
        try {
          const trace = await readTrace(cursor.seq, signal);
          const matching = trace.routes.filter(route => route.seq > cursor.seq && route.session === session);
          if (trace.pid === cursor.pid && matching.length === 1) {
            const route = matching[0];
            const trial = targetAttempt(route, target, true);
            error.attributed = Boolean(
              trial &&
                (error.httpStatus
                  ? route.done === true && route.status === error.httpStatus && trial.done === true && trial.status >= 400
                  : error.code === 'timeout' ||
                    error.code === 'invalid_response' ||
                    (route.done === true && trial.done === true && trial.status >= 400)),
            );
          }
        } catch {
          // Preserve request error diagnosis when trace lookup fails.
        }
      }
      throw error;
    }

    const { latencyMs, ttftMs, usedLowEffort, truncatedStream, streamed } = result;
    let text = '';
    let responseId = null;
    let responseModel = null;
    let usage;

    if (streamed) {
      const parsed = result.parsed;
      if (parsed.refusal) throw new ProbeError('invalid_sample');
      text = parsed.text;
      if (!text || text.length > 32_000) throw new ProbeError('invalid_sample');
      if (parsed.finishReason && !['stop', 'end_turn', 'length'].includes(parsed.finishReason)) {
        throw new ProbeError('invalid_sample');
      }
      responseId = typeof parsed.responseId === 'string' && parsed.responseId ? parsed.responseId : null;
      responseModel = typeof parsed.responseModel === 'string' && parsed.responseModel ? parsed.responseModel : null;
      usage = extractUsage({ usage: parsed.usage });
    } else {
      const { data } = result;
      const choice = data.choices[0];
      if (choice?.message?.refusal) throw new ProbeError('invalid_sample');
      text = extractChatText(choice);
      if (!text || text.length > 32_000) throw new ProbeError('invalid_sample');
      if (choice.finish_reason && !['stop', 'end_turn', 'length'].includes(choice.finish_reason)) {
        throw new ProbeError('invalid_sample');
      }
      responseId = typeof data.id === 'string' && data.id ? data.id : null;
      responseModel = typeof data.model === 'string' && data.model ? data.model : null;
      usage = extractUsage(data);
    }

    const tokensPerSec =
      usage.completionTokens && latencyMs > 0
        ? Math.round((usage.completionTokens / (latencyMs / 1000)) * 10) / 10
        : null;

    let routeVerified = false;
    let routeDetail = null;
    if (cursor && typeof responseId === 'string' && responseId && responseId.length <= 256) {
      try {
        const trace = await readTrace(cursor.seq, signal);
        const byResponse = trace.routes.filter(route => route.responseId === responseId && route.seq > cursor.seq);
        const matching = byResponse.length
          ? byResponse
          : trace.routes.filter(route => route.session === session && route.seq > cursor.seq);
        if (trace.pid === cursor.pid && matching.length === 1) {
          const route = matching[0];
          routeVerified = matchesRoute(route, target);
          routeDetail = {
            seq: route.seq,
            pinned: route.pinned ?? null,
            model: route.model ?? route.asked ?? null,
            tries: Array.isArray(route.tries) ? route.tries.length : 0,
            status: route.status ?? null,
            ms: route.ms ?? null,
          };
        }
      } catch {
        routeVerified = false;
      }
    }

    return {
      text,
      responseId,
      responseModel,
      httpStatus: 200,
      latencyMs,
      ttftMs: ttftMs ?? latencyMs,
      ...usage,
      tokensPerSec,
      usedLowEffort,
      truncatedStream: Boolean(truncatedStream),
      streamed: Boolean(streamed),
      routeVerified,
      routeDetail,
    };
  }

  async function probeTokenizer(target, probeInput, signal) {
    const prompt = typeof probeInput === 'string' ? probeInput : probeInput?.prompt ?? '';
    const maxTokens = Number.isInteger(probeInput?.maxTokens) ? probeInput.maxTokens : 4;
    const session = `magpie-dubias-tok-${randomUUID()}`;
    const started = Date.now();
    const data = await request('/v1/chat/completions', {
      body: {
        model: target.model,
        messages: [{ role: 'user', content: prompt }],
        max_tokens: maxTokens,
        temperature: 0,
        stream: false,
      },
      headers: {
        'User-Agent': 'Magpie-Dubias',
        'X-Magpie-Account': target.pin,
        'X-Magpie-Session': session,
      },
      timeout: Math.min(probeTimeout, 30_000),
      signal,
    });
    const latencyMs = Math.max(1, Date.now() - started);
    const usage = extractUsage(data);
    return {
      text: extractChatText(data?.choices?.[0]),
      responseModel: typeof data?.model === 'string' ? data.model : null,
      httpStatus: 200,
      latencyMs,
      ...usage,
      usage: data?.usage ?? null,
    };
  }

  async function update(account, enabled) {
    if (!canManage) throw new ProbeError('admin_required');
    if (account.enabled === enabled) return enabled;
    const mode = enabled ? 'on' : 'off';
    const isLogin = account.kind === 'account';
    if (isLogin && (!account.user || account.user !== account.user.trim() || /[\p{Cc}\p{Cf}]/u.test(account.user))) {
      throw new ProbeError('account_unavailable');
    }
    const route = isLogin ? `/login/${mode}` : `/keys/${mode}`;
    const body = isLogin ? { agent: account.provider, user: account.user } : { id: account.provider, ref: account.nativeId };
    await request(`/v1/magpie/admin${route}`, {
      body,
      headers: { Authorization: `Bearer ${adminKey}` },
      timeout: 25_000,
      includeLocalAuth: false,
    });
    const refreshed = (await accounts(account.provider, false)).find(item => item.accountId === account.accountId);
    if (refreshed?.enabled !== enabled) throw new ProbeError('write_unverified');
    return refreshed.enabled;
  }

  return {
    origin,
    ping,
    accounts,
    quotas,
    probe,
    probeTokenizer,
    update,
    canManage,
  };
}
