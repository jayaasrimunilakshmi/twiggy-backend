import http from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../apps/api/src/app.js';
import type { AppConfig } from '../../apps/api/src/config/env.js';
import { loadAppConfig } from '../../apps/api/src/config/env.js';
import { MemoryAppRepository } from '../../apps/api/src/db/memoryRepository.js';
import { AppError } from '../../apps/api/src/lib/errors.js';
import { logEvent } from '../../apps/api/src/lib/logger.js';
import {
  checkLlmProviderConfig,
  createLlmDriver,
  DEFAULT_GROQ_BASE_URL,
  DEFAULT_GROQ_MODEL,
  GroqLlmDriver,
} from '../../apps/api/src/modules/agent/llmAdapter.js';
import type { McpConfig } from '../../apps/mcp/src/config/env.js';
import { createMcpApp } from '../../apps/mcp/src/server.js';

function extractCookie(setCookie: unknown): string {
  const arr = Array.isArray(setCookie) ? setCookie : [setCookie];
  const found = arr.find(
    (entry): entry is string => typeof entry === 'string' && entry.startsWith('twiggy_session='),
  );
  if (!found) throw new Error('Missing twiggy_session cookie');
  return found.split(';')[0]!;
}

describe('Groq Cloud sole LLM provider adapter (mocked HTTP only — no live API calls)', () => {
  const servers: Array<{ close: (cb: () => void) => void }> = [];
  const mcpClosers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    delete process.env.LLM_PROVIDER;
    delete process.env.LLM_API_KEY;
    delete process.env.GROQ_API_KEY;
    delete process.env.GROQ_MODEL;
    delete process.env.LLM_MODEL;
    delete process.env.LLM_BASE_URL;
    delete process.env.LLM_TIMEOUT_MS;
    delete process.env.LLM_MAX_RETRIES;

    while (mcpClosers.length > 0) {
      await mcpClosers.pop()!();
    }
    while (servers.length > 0) {
      const s = servers.pop()!;
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
  });

  async function startMockGroqServer(
    handler: (
      urlPath: string,
      reqBody: Record<string, unknown>,
      headers: http.IncomingHttpHeaders,
      attemptCount: number,
      res: http.ServerResponse,
    ) => void,
  ): Promise<{ baseUrl: string; requests: Array<{ url: string; body: Record<string, unknown> }> }> {
    let count = 0;
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      req.on('end', () => {
        count += 1;
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<
          string,
          unknown
        >;
        const url = req.url ?? '/';
        requests.push({ url, body: parsed });
        handler(url, parsed, req.headers, count, res);
      });
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as AddressInfo).port;
    return { baseUrl: `http://127.0.0.1:${port}/openai/v1`, requests };
  }

  it('resolves Groq defaults, key/model precedence, and fails closed for unsupported providers', async () => {
    process.env.LLM_PROVIDER = 'groq';
    process.env.GROQ_API_KEY = 'gsk_FakeLocalTestKey_0123456789abcd';

    const cfg = loadAppConfig({ loadEnvFiles: false });
    expect(cfg.llmProvider).toBe('groq');
    expect(cfg.llmApiKey).toBe('gsk_FakeLocalTestKey_0123456789abcd');
    expect(cfg.llmModel).toBe(DEFAULT_GROQ_MODEL);
    expect(DEFAULT_GROQ_MODEL).toBe('openai/gpt-oss-120b');
    expect(cfg.llmBaseUrl).toBe(DEFAULT_GROQ_BASE_URL);
    expect(DEFAULT_GROQ_BASE_URL).toBe('https://api.groq.com/openai/v1');

    // LLM_MODEL fallback when GROQ_MODEL unset; GROQ_MODEL overrides LLM_MODEL
    process.env.LLM_MODEL = 'qwen/qwen3.8-27b';
    expect(loadAppConfig({ loadEnvFiles: false }).llmModel).toBe('qwen/qwen3.8-27b');
    process.env.GROQ_MODEL = 'openai/gpt-oss-20b';
    expect(loadAppConfig({ loadEnvFiles: false }).llmModel).toBe('openai/gpt-oss-20b');

    // LLM_API_KEY fallback
    delete process.env.GROQ_API_KEY;
    process.env.LLM_API_KEY = 'gsk_FakeFallbackKey_0123456789abcd';
    expect(loadAppConfig({ loadEnvFiles: false }).llmApiKey).toBe('gsk_FakeFallbackKey_0123456789abcd');

    // Missing API key fails closed
    const missing = checkLlmProviderConfig({ provider: 'groq' });
    expect(missing.ready).toBe(false);
    expect(missing.reason).toContain('GROQ_API_KEY');
    await expect(
      createLlmDriver({ provider: 'groq' }).generateTurn({
        messages: [{ role: 'user', content: 'hi' }],
        tools: [],
      }),
    ).rejects.toMatchObject({ statusCode: 503, code: 'LLM_NOT_CONFIGURED' });

    // Unsupported legacy provider value fails closed without falling back to another provider or mock
    process.env.LLM_PROVIDER = 'legacy-unsupported';
    const unsupportedCfg = loadAppConfig({ loadEnvFiles: false });
    expect(unsupportedCfg.llmProvider).toBe('none');
    expect(unsupportedCfg.llmConfigReason).toContain('LLM_PROVIDER=groq');
    await expect(
      createLlmDriver({
        provider: unsupportedCfg.llmProvider,
        reason: unsupportedCfg.llmConfigReason,
      }).generateTurn({ messages: [{ role: 'user', content: 'hi' }], tools: [] }),
    ).rejects.toMatchObject({ statusCode: 503, code: 'LLM_NOT_CONFIGURED' });
  });

  it('executes multi-turn tool calling with Bearer auth, system instructions, Retry-After 429 retry, and 503 retry', async () => {
    let seenAuth = '';
    const seenUrls: string[] = [];

    const { baseUrl, requests } = await startMockGroqServer((url, body, headers, attempt, res) => {
      seenAuth = String(headers.authorization ?? '');
      seenUrls.push(url);

      if (attempt === 1) {
        res.statusCode = 429;
        res.setHeader('Retry-After', '0');
        res.end(JSON.stringify({ error: { message: 'Temporary rate limit' } }));
        return;
      }
      if (attempt === 2) {
        res.statusCode = 503;
        res.end(JSON.stringify({ error: { message: 'Temporary upstream hiccup' } }));
        return;
      }

      const msgs = body.messages as Array<{ role: string }>;
      const hasToolResult = msgs.some((m) => m.role === 'tool');
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');

      if (!hasToolResult) {
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: 'call_search_1',
                      type: 'function',
                      function: {
                        name: 'search_dishes',
                        arguments: JSON.stringify({ city: 'Chennai', diet: 'veg', maxPrice: 350 }),
                      },
                    },
                    {
                      id: 'call_cart_2',
                      type: 'function',
                      function: { name: 'get_cart', arguments: '{}' },
                    },
                  ],
                },
              },
            ],
          }),
        );
      } else {
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: 'சென்னையில் ₹350க்குள் சைவ உணவுகள் உள்ளன. Cart ready!',
                },
              },
            ],
          }),
        );
      }
    });

    const driver = new GroqLlmDriver({
      apiKey: 'gsk_SecretNeverInLogs_1234567890',
      model: 'openai/gpt-oss-120b',
      baseUrl,
      timeoutMs: 2000,
      maxRetries: 2,
      retryBaseDelayMs: 5,
    });

    const turn1 = await driver.generateTurn({
      messages: [
        { role: 'system', content: 'You are Twiggy Genie.' },
        { role: 'user', content: 'Chennai la veg saapadu 350 kulla venum' },
      ],
      tools: [
        {
          name: 'search_dishes',
          description: 'Search dishes',
          parametersJsonSchema: { type: 'object', properties: { city: { type: 'string' } } },
        },
      ],
    });

    expect(seenAuth).toBe('Bearer gsk_SecretNeverInLogs_1234567890');
    expect(seenUrls[0]).toBe('/openai/v1/chat/completions');
    expect(requests).toHaveLength(3);
    expect(requests[2]!.body.model).toBe('openai/gpt-oss-120b');
    expect(requests[2]!.body.stream).toBe(false);
    expect(requests[2]!.body.tool_choice).toBe('auto');
    expect(turn1.streamed).toBe(false);
    expect(turn1.toolCalls).toEqual([
      {
        id: 'call_search_1',
        name: 'search_dishes',
        arguments: { city: 'Chennai', diet: 'veg', maxPrice: 350 },
      },
      { id: 'call_cart_2', name: 'get_cart', arguments: {} },
    ]);

    const turn2 = await driver.generateTurn({
      messages: [
        { role: 'system', content: 'You are Twiggy Genie.' },
        { role: 'user', content: 'Chennai la veg saapadu 350 kulla venum' },
        { role: 'assistant', content: '', toolCalls: turn1.toolCalls },
        {
          role: 'tool',
          toolCallId: 'call_search_1',
          toolName: 'search_dishes',
          content: JSON.stringify({ dishes: [{ id: 'D0001', price: 180 }] }),
        },
        {
          role: 'tool',
          toolCallId: 'call_cart_2',
          toolName: 'get_cart',
          content: JSON.stringify({ cart: { items: [] } }),
        },
      ],
      tools: [],
    });

    expect(turn2.content).toContain('சென்னையில்');
    const sentMessages = requests[3]!.body.messages as Array<Record<string, unknown>>;
    expect(sentMessages[0]).toEqual({ role: 'system', content: 'You are Twiggy Genie.' });
    expect(sentMessages[2]!.role).toBe('assistant');
    expect(Array.isArray(sentMessages[2]!.tool_calls)).toBe(true);
    expect(sentMessages[3]).toEqual({
      role: 'tool',
      tool_call_id: 'call_search_1',
      content: JSON.stringify({ dishes: [{ id: 'D0001', price: 180 }] }),
    });
  });

  it('streams real SSE token deltas and reassembles fragmented streamed tool calls', async () => {
    const { baseUrl, requests } = await startMockGroqServer((_url, body, _headers, _attempt, res) => {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      const msgs = body.messages as Array<{ role: string }>;
      const hasTool = msgs.some((m) => m.role === 'tool');

      if (!hasTool) {
        res.write(
          'data: ' +
            JSON.stringify({
              choices: [
                {
                  delta: {
                    tool_calls: [
                      { index: 0, id: 'call_stream_0', function: { name: 'search_', arguments: '{"city":' } },
                    ],
                  },
                },
              ],
            }) +
            '\r\n\r\n',
        );
        res.write(
          'data: ' +
            JSON.stringify({
              choices: [
                {
                  delta: {
                    tool_calls: [
                      { index: 0, function: { name: 'dishes', arguments: '"Chennai"}' } },
                    ],
                  },
                },
              ],
            }) +
            '\r\n\r\n',
        );
        res.end('data: [DONE]\r\n\r\n');
      } else {
        res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: 'Found ' } }] }) + '\r\n\r\n');
        res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: '2 safe ' } }] }) + '\r\n\r\n');
        res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: 'dishes.' } }] }) + '\r\n\r\n');
        res.end('data: [DONE]\r\n\r\n');
      }
    });

    const driver = new GroqLlmDriver({
      apiKey: 'gsk_StreamTestKey_0123456789abcd',
      baseUrl,
      maxRetries: 0,
    });

    const emitted1: string[] = [];
    const r1 = await driver.generateTurn({
      messages: [{ role: 'user', content: 'veg in Chennai' }],
      tools: [
        { name: 'search_dishes', description: 'Search dishes', parametersJsonSchema: { type: 'object' } },
      ],
      onTextDelta: (d) => emitted1.push(d),
    });
    expect(requests[0]!.body.stream).toBe(true);
    expect(emitted1).toEqual([]);
    expect(r1.streamed).toBe(false);
    expect(r1.toolCalls).toEqual([
      { id: 'call_stream_0', name: 'search_dishes', arguments: { city: 'Chennai' } },
    ]);

    const emitted2: string[] = [];
    const r2 = await driver.generateTurn({
      messages: [
        { role: 'user', content: 'veg in Chennai' },
        { role: 'assistant', content: '', toolCalls: r1.toolCalls },
        { role: 'tool', toolCallId: 'call_stream_0', toolName: 'search_dishes', content: '{}' },
      ],
      tools: [],
      onTextDelta: (d) => emitted2.push(d),
    });
    expect(emitted2).toEqual(['Found ', '2 safe ', 'dishes.']);
    expect(r2.content).toBe('Found 2 safe dishes.');
    expect(r2.streamed).toBe(true);
  });

  it('classifies 401/402/403/404/413/429/timeout errors and redacts gsk_* credentials from logs and errors', async () => {
    const secret = 'gsk_SuperSecretGroqApiKey_XYZ987654321';

    const authMock = await startMockGroqServer((_u, _b, _h, _a, res) => {
      res.statusCode = 401;
      res.end(JSON.stringify({ error: { message: `Invalid API key ${secret}` } }));
    });
    let authErr: unknown;
    try {
      await createLlmDriver({
        provider: 'groq',
        apiKey: secret,
        baseUrl: authMock.baseUrl,
        maxRetries: 0,
      }).generateTurn({ messages: [{ role: 'user', content: 'hi' }], tools: [] });
    } catch (e) {
      authErr = e;
    }
    expect(authErr).toBeInstanceOf(AppError);
    expect((authErr as AppError).code).toBe('LLM_AUTH_ERROR');
    expect(JSON.stringify(authErr)).not.toContain(secret);

    const quotaMock = await startMockGroqServer((_u, _b, _h, _a, res) => {
      res.statusCode = 402;
      res.end(JSON.stringify({ error: { message: 'Organization credits exhausted' } }));
    });
    await expect(
      createLlmDriver({
        provider: 'groq',
        apiKey: secret,
        baseUrl: quotaMock.baseUrl,
        maxRetries: 0,
      }).generateTurn({ messages: [{ role: 'user', content: 'hi' }], tools: [] }),
    ).rejects.toMatchObject({
      code: 'LLM_RATE_LIMITED',
      details: expect.objectContaining({ errorCategory: 'QUOTA_OR_CREDITS_EXHAUSTED' }),
    });

    const tpmMock = await startMockGroqServer((_u, _b, _h, _a, res) => {
      res.statusCode = 413;
      res.end(JSON.stringify({ error: { message: 'Request too large for model on TPM limit 8000' } }));
    });
    await expect(
      createLlmDriver({
        provider: 'groq',
        apiKey: secret,
        baseUrl: tpmMock.baseUrl,
        maxRetries: 2,
      }).generateTurn({ messages: [{ role: 'user', content: 'hi' }], tools: [] }),
    ).rejects.toMatchObject({
      statusCode: 503,
      code: 'LLM_RATE_LIMITED',
      details: expect.objectContaining({ errorCategory: 'TPM_OR_PAYLOAD_LIMIT_EXCEEDED' }),
    });
    expect(tpmMock.requests).toHaveLength(1);

    const permMock = await startMockGroqServer((_u, _b, _h, _a, res) => {
      res.statusCode = 403;
      res.end(JSON.stringify({ error: { message: 'No organization quota enabled for this model' } }));
    });
    await expect(
      createLlmDriver({
        provider: 'groq',
        apiKey: secret,
        baseUrl: permMock.baseUrl,
        maxRetries: 0,
      }).generateTurn({ messages: [{ role: 'user', content: 'hi' }], tools: [] }),
    ).rejects.toMatchObject({ code: 'LLM_PERMISSION_DENIED' });

    const modelMock = await startMockGroqServer((_u, _b, _h, _a, res) => {
      res.statusCode = 404;
      res.end(JSON.stringify({ error: { message: 'model does not exist' } }));
    });
    await expect(
      createLlmDriver({
        provider: 'groq',
        apiKey: secret,
        model: 'missing-model',
        baseUrl: modelMock.baseUrl,
        maxRetries: 0,
      }).generateTurn({ messages: [{ role: 'user', content: 'hi' }], tools: [] }),
    ).rejects.toMatchObject({ code: 'LLM_MODEL_UNAVAILABLE' });

    const rateMock = await startMockGroqServer((_u, _b, _h, _a, res) => {
      res.statusCode = 429;
      res.end(
        JSON.stringify({
          error: {
            message: 'Rate limit exceeded. Please try again in 10ms.',
          },
        }),
      );
    });
    await expect(
      createLlmDriver({
        provider: 'groq',
        apiKey: secret,
        baseUrl: rateMock.baseUrl,
        maxRetries: 1,
        retryBaseDelayMs: 5,
      }).generateTurn({ messages: [{ role: 'user', content: 'hi' }], tools: [] }),
    ).rejects.toMatchObject({ statusCode: 503, code: 'LLM_RATE_LIMITED' });
    expect(rateMock.requests).toHaveLength(2);

    const slowMock = await startMockGroqServer((_u, _b, _h, _a, res) => {
      setTimeout(() => {
        if (!res.writableEnded) {
          res.statusCode = 200;
          res.end('{}');
        }
      }, 200);
    });
    await expect(
      createLlmDriver({
        provider: 'groq',
        apiKey: secret,
        baseUrl: slowMock.baseUrl,
        timeoutMs: 35,
        maxRetries: 0,
      }).generateTurn({ messages: [{ role: 'user', content: 'hi' }], tools: [] }),
    ).rejects.toMatchObject({ statusCode: 504, code: 'LLM_TIMEOUT' });

    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    logEvent('error', 'groq_log_redaction', {
      groq_api_key: secret,
      authorization: `Bearer ${secret}`,
      errorMessage: `Failed authenticating with ${secret}`,
    });
    const line = spy.mock.calls[0]![0] as string;
    expect(line).not.toContain(secret);
    expect(line).toContain('gsk_[REDACTED]');
  });

  it('runs complete Genie -> Streamable HTTP MCP -> Groq multi-turn ordering with confirmation, cancel, and non-duplicated SSE streaming', async () => {
    const repo = new MemoryAppRepository();
    const chennaiVeg = Array.from(repo.dishes.values()).find((d) => {
      const r = repo.restaurants.get(d.restaurantId)!;
      return (
        r.city === 'Chennai' &&
        r.isOpen &&
        d.vegType === 'veg' &&
        !d.allergens.includes('peanut') &&
        d.price <= 250
      );
    })!;

    let previewToken = '';
    const groqMock = await startMockGroqServer((_url, body, _headers, _attempt, res) => {
      const msgs = body.messages as Array<{
        role: string;
        content?: string | null;
        tool_calls?: Array<{ id: string; function: { name: string } }>;
        tool_call_id?: string;
      }>;
      const allUserTexts = msgs
        .filter((m) => m.role === 'user')
        .map((m) => m.content ?? '')
        .join('\n');
      const lastMsg = msgs[msgs.length - 1]!;
      const toolMsgsSinceUser: typeof msgs = [];
      for (let i = msgs.length - 1; i >= 0 && msgs[i]!.role === 'tool'; i -= 1) {
        toolMsgsSinceUser.unshift(msgs[i]!);
      }

      for (const tm of toolMsgsSinceUser) {
        try {
          const parsed = JSON.parse(tm.content ?? '{}') as { confirmationToken?: string };
          if (parsed.confirmationToken) {
            previewToken = parsed.confirmationToken;
          }
        } catch {
          // ignore
        }
      }

      const sendJsonOrSseText = (text: string) => {
        if (body.stream) {
          res.statusCode = 200;
          res.setHeader('Content-Type', 'text/event-stream');
          const mid = Math.ceil(text.length / 2);
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text.slice(0, mid) } }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text.slice(mid) } }] })}\n\n`);
          res.end('data: [DONE]\n\n');
        } else {
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: text } }] }));
        }
      };

      const sendToolCalls = (calls: Array<{ id: string; name: string; args: Record<string, unknown> }>) => {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: calls.map((c) => ({
                    id: c.id,
                    type: 'function',
                    function: { name: c.name, arguments: JSON.stringify(c.args) },
                  })),
                },
              },
            ],
          }),
        );
      };

      if (allUserTexts.includes('aama confirm pannu')) {
        if (lastMsg.role === 'tool') {
          sendJsonOrSseText('நன்றி! உங்கள் ஆர்டர் உறுதி செய்யப்பட்டது.');
          return;
        }
        sendToolCalls([
          {
            id: 'groq_confirm_1',
            name: 'confirm_order',
            args: { confirmation_token: previewToken, idempotency_key: 'groq-e2e-order-0001' },
          },
        ]);
        return;
      }

      if (allUserTexts.includes('venam cancel')) {
        if (lastMsg.role === 'tool') {
          sendJsonOrSseText('Cancelled cleanly. I did not place the order.');
          return;
        }
        sendToolCalls([
          {
            id: 'groq_blocked_confirm',
            name: 'confirm_order',
            args: { confirmation_token: previewToken, idempotency_key: 'should-be-blocked' },
          },
        ]);
        return;
      }

      if (toolMsgsSinceUser.length === 0) {
        sendToolCalls([
          {
            id: 'groq_search_1',
            name: 'search_dishes',
            args: { city: 'Chennai', diet: 'veg', excludeAllergens: ['peanut'], openOnly: true },
          },
        ]);
        return;
      }
      if (toolMsgsSinceUser.length === 1) {
        sendToolCalls([
          {
            id: 'groq_add_1',
            name: 'add_to_cart',
            args: { dish_id: chennaiVeg.id, quantity: 1, replace_cart: true },
          },
          {
            id: 'groq_prev_1',
            name: 'preview_checkout',
            args: { hard_budget_inr: 400 },
          },
        ]);
        return;
      }

      sendJsonOrSseText(
        `${chennaiVeg.name} (₹${chennaiVeg.price}) ready. Ingredients unavailable (DECLARED_PARTIAL). Order confirm pannuma?`,
      );
    });

    const internalSecret = 'groq-e2e-internal-secret-min-32-x';
    const serviceSecret = 'groq-e2e-service-secret-min-32-xx';
    const config: AppConfig = {
      nodeEnv: 'test',
      port: 0,
      corsOrigins: ['http://localhost:5173'],
      cookieSameSite: 'lax',
      cookieSecure: false,
      sessionSecret: 'groq-e2e-session-secret-min-32-xx',
      csrfSecret: 'groq-e2e-csrf-secret-min-32-ok-x',
      internalMcpTokenSecret: internalSecret,
      mcpServiceSecret: serviceSecret,
      externalMcpAuthMode: 'disabled',
      mcpServerUrl: 'http://127.0.0.1:4100/mcp',
      confirmationTokenTtlSeconds: 300,
      highValueConfirmThresholdInr: 2000,
      duplicateOrderWindowSeconds: 60,
      feeTaxConfig: {
        flatDeliveryFeeInr: 0,
        freeDeliverySubtotalThresholdInr: null,
        packagingFeeInr: 0,
        taxRatePercent: 0,
      },
      feePolicyConfigured: false,
      etaConfig: {
        averageSpeedKmph: 24,
        roadMultiplier: 1.25,
        dispatchBufferMinutes: 5,
      },
      enforceOpenHoursClock: false,
      referenceTimezone: 'Asia/Kolkata',
      simulatorEnabled: false,
      simulatorIntervalMs: 1000,
      llmProvider: 'groq',
      llmApiKey: 'gsk_GroqE2ETestKey_1234567890abcd',
      llmModel: 'openai/gpt-oss-120b',
      llmBaseUrl: groqMock.baseUrl,
      llmTimeoutMs: 2000,
      llmMaxRetries: 1,
    };

    const apiCtx = createApp({ repo, config });
    const apiServer = apiCtx.app.listen(0, '127.0.0.1');
    servers.push(apiServer);
    await new Promise<void>((resolve) => apiServer.once('listening', () => resolve()));
    const apiPort = (apiServer.address() as AddressInfo).port;

    const mcpCtx = createMcpApp({
      nodeEnv: 'test',
      port: 0,
      commerceApiBaseUrl: `http://127.0.0.1:${apiPort}/api`,
      corsOrigins: ['http://localhost:5173'],
      internalMcpTokenSecret: internalSecret,
      mcpServiceSecret: serviceSecret,
      externalMcpAuthMode: 'disabled',
    } satisfies McpConfig);
    mcpClosers.push(mcpCtx.closeAllSessions);
    const mcpServer = mcpCtx.app.listen(0, '127.0.0.1');
    servers.push(mcpServer);
    await new Promise<void>((resolve) => mcpServer.once('listening', () => resolve()));
    config.mcpServerUrl = `http://127.0.0.1:${(mcpServer.address() as AddressInfo).port}/mcp`;

    const health = await request(apiCtx.app).get('/health');
    expect(health.status).toBe(200);
    expect(health.body.llm).toEqual({
      provider: 'groq',
      configured: true,
      model: 'openai/gpt-oss-120b',
    });

    const reg = await request(apiCtx.app).post('/api/auth/register').send({
      email: 'groq.user@example.com',
      password: 'Password!123',
      name: 'Meena',
      city: 'Chennai',
      diet: 'veg',
      allergens: ['peanut'],
      budgetLimitInr: 500,
      defaultAddress: '24 Cathedral Rd, Chennai',
      defaultLat: 13.0604,
      defaultLng: 80.2496,
    });
    const cookie = extractCookie(reg.headers['set-cookie']);
    const csrf = reg.body.csrfToken as string;

    // Turn 1: SSE stream endpoint verifies real upstream token forwarding without duplication
    const t1Stream = await request(apiCtx.app)
      .post('/api/agent/chat/stream')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', csrf)
      .send({ message: 'Chennai la veg dinner 400 kulla venum, peanut illama' });
    expect(t1Stream.status).toBe(200);
    expect(t1Stream.text).toContain('event: token');
    expect(t1Stream.text).toContain('event: done');
    const tokenDeltas = Array.from(
      t1Stream.text.matchAll(/event: token\ndata: (\{[^\n]+\})/g),
      (m) => (JSON.parse(m[1]!) as { delta: string }).delta,
    ).join('');
    const doneMatch = /event: done\ndata: (\{[^\n]+\})/.exec(t1Stream.text);
    const donePayload = JSON.parse(doneMatch![1]!) as {
      sessionId: string;
      message: string;
      order: unknown;
      preview: unknown;
    };
    expect(tokenDeltas).toBe(donePayload.message);
    expect(donePayload.order).toBeNull();
    expect(donePayload.preview).not.toBeNull();
    expect(previewToken.length).toBeGreaterThan(20);

    // Turn 2: Tanglish cancel blocks confirm_order even if LLM calls it
    const tCancel = await request(apiCtx.app)
      .post('/api/agent/chat')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', csrf)
      .send({ sessionId: donePayload.sessionId, message: 'venam cancel pannu' });
    expect(tCancel.status).toBe(200);
    expect(tCancel.body.order).toBeNull();
    expect(
      tCancel.body.safetyWarnings.some((w: string) => w.includes('explicit affirmative confirmation')),
    ).toBe(true);

    // Turn 3: Explicit confirmation executes confirm_order via MCP
    const tConfirm = await request(apiCtx.app)
      .post('/api/agent/chat')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', csrf)
      .send({ sessionId: donePayload.sessionId, message: 'aama confirm pannu' });
    expect(tConfirm.status).toBe(200);
    expect(tConfirm.body.order).not.toBeNull();
    expect(tConfirm.body.order.status).toBe('PLACED');
  });
});
