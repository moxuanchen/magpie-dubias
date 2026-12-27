import http from 'node:http';
import { randomUUID } from 'node:crypto';

/**
 * Multi-protocol mock external API / relay server supporting:
 *  - OpenAI Chat Completions (/v1/chat/completions)
 *  - OpenAI Responses API (/v1/responses)
 *  - Anthropic Messages API (/v1/messages)
 *  - Model Listing (/v1/models)
 */
export async function createMockExternalRelay({
  protocols = ['openai_chat', 'openai_responses', 'anthropic_messages'],
  apiKey = 'sk-relay-secret-DO-NOT-LEAK-998877665544',
  models = ['gpt-6.3-astra', 'gpt-6-luna', 'claude-opus-5-5'],
  onRequest,
} = {}) {
  const allowed = new Set(protocols);
  const recorded = [];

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

  function sendJson(res, status, data, headers = {}) {
    const payload = JSON.stringify(data);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(payload),
      ...headers,
    });
    res.end(payload);
  }

  function checkAuth(req, isAnthropic) {
    if (!apiKey) return true;
    const bearer = req.headers.authorization || '';
    const xApiKey = req.headers['x-api-key'] || '';
    if (isAnthropic) {
      return xApiKey === apiKey || bearer === `Bearer ${apiKey}`;
    }
    return bearer === `Bearer ${apiKey}`;
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const path = url.pathname;

    try {
      if (req.method === 'GET' && (path === '/v1/models' || path === '/models')) {
        const isAnth = Boolean(req.headers['x-api-key'] || req.headers['anthropic-version']);
        if (!checkAuth(req, isAnth)) return sendJson(res, 401, { error: { message: 'unauthorized' } });
        recorded.push({ kind: 'models', path, headers: { ...req.headers } });
        return sendJson(res, 200, {
          object: 'list',
          data: models.map(id => ({ id, object: 'model', owned_by: 'mock-relay' })),
        });
      }

      if (req.method === 'POST' && (path === '/v1/chat/completions' || path === '/chat/completions')) {
        if (!allowed.has('openai_chat')) return sendJson(res, 404, { error: { message: 'unsupported_endpoint' } });
        if (!checkAuth(req, false)) return sendJson(res, 401, { error: { message: 'unauthorized' } });
        const body = await readJson(req);
        const rec = { protocol: 'openai_chat', path, body, headers: { ...req.headers } };
        recorded.push(rec);
        const custom = onRequest ? await onRequest(rec) : null;
        if (custom?.status >= 400) {
          return sendJson(res, custom.status, custom.errorBody ?? { error: { message: 'relay_error' } }, custom.headers);
        }
        const content = custom?.content ?? '11 22 33 44 55';
        const responseModel = custom?.responseModel ?? body.model;
        return sendJson(res, 200, {
          id: `chatcmpl-${randomUUID()}`,
          object: 'chat.completion',
          model: responseModel,
          choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
          usage: custom?.usage ?? { prompt_tokens: 45, completion_tokens: 180, total_tokens: 225 },
        });
      }

      if (req.method === 'POST' && (path === '/v1/responses' || path === '/responses')) {
        if (!allowed.has('openai_responses')) return sendJson(res, 404, { error: { message: 'unsupported_endpoint' } });
        if (!checkAuth(req, false)) return sendJson(res, 401, { error: { message: 'unauthorized' } });
        const body = await readJson(req);
        const rec = { protocol: 'openai_responses', path, body, headers: { ...req.headers } };
        recorded.push(rec);
        const custom = onRequest ? await onRequest(rec) : null;
        if (custom?.status >= 400) {
          return sendJson(res, custom.status, custom.errorBody ?? { error: { message: 'relay_error' } }, custom.headers);
        }
        const content = custom?.content ?? '11 22 33 44 55';
        const responseModel = custom?.responseModel ?? body.model;
        return sendJson(res, 200, {
          id: `resp_${randomUUID()}`,
          object: 'response',
          status: 'completed',
          model: responseModel,
          output_text: content,
          output: [
            {
              type: 'message',
              role: 'assistant',
              status: 'completed',
              content: [{ type: 'output_text', text: content }],
            },
          ],
          usage: custom?.usage ?? { input_tokens: 42, output_tokens: 175, total_tokens: 217 },
        });
      }

      if (req.method === 'POST' && (path === '/v1/messages' || path === '/messages')) {
        if (!allowed.has('anthropic_messages')) return sendJson(res, 404, { error: { message: 'unsupported_endpoint' } });
        if (!checkAuth(req, true)) return sendJson(res, 401, { error: { message: 'unauthorized' } });
        const body = await readJson(req);
        const rec = { protocol: 'anthropic_messages', path, body, headers: { ...req.headers } };
        recorded.push(rec);
        const custom = onRequest ? await onRequest(rec) : null;
        if (custom?.status >= 400) {
          return sendJson(res, custom.status, custom.errorBody ?? { error: { message: 'relay_error' } }, custom.headers);
        }
        const content = custom?.content ?? '11 22 33 44 55';
        const responseModel = custom?.responseModel ?? body.model;
        return sendJson(res, 200, {
          id: `msg_${randomUUID()}`,
          type: 'message',
          role: 'assistant',
          model: responseModel,
          content: [{ type: 'text', text: content }],
          stop_reason: 'end_turn',
          usage: custom?.usage ?? { input_tokens: 50, output_tokens: 165 },
        });
      }

      sendJson(res, 404, { error: { message: 'not_found' } });
    } catch (err) {
      sendJson(res, 500, { error: { message: err?.message ?? 'relay_mock_error' } });
    }
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  return {
    server,
    port,
    origin: `http://127.0.0.1:${port}`,
    baseUrl: `http://127.0.0.1:${port}/v1`,
    apiKey,
    recorded,
    close: () => new Promise(resolve => server.close(() => resolve())),
  };
}
