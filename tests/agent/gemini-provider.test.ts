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
  DEFAULT_GEMINI_BASE_URL,
  DEFAULT_GEMINI_MODEL,
  GeminiLlmDriver,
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

describe('Google Gemini native function calling adapter, retries, guardrails, and multilingual MCP flow', () => {
  const servers: Array<{ close: (cb: () => void) => void }> = [];
  const mcpClosers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    delete process.env.LLM_PROVIDER;
    delete process.env.LLM_API_KEY;
    delete process.env.GEMINI_API_KEY;
    delete process.env.GOOGLE_API_KEY;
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

  async function startMockGeminiServer(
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
    return { baseUrl: `http://127.0.0.1:${port}`, requests };
  }

  it('resolves Gemini defaults, GEMINI_API_KEY fallback, google alias, and missing-key readiness', async () => {
    process.env.LLM_PROVIDER = 'gemini';
    process.env.GEMINI_API_KEY = 'AIzaFakeLocalTestKey_0123456789abcd';

    const cfg = loadAppConfig({ loadEnvFiles: false });
    expect(cfg.llmProvider).toBe('gemini');
    expect(cfg.llmApiKey).toBe('AIzaFakeLocalTestKey_0123456789abcd');
    expect(cfg.llmModel).toBe(DEFAULT_GEMINI_MODEL);
    expect(cfg.llmBaseUrl).toBe(DEFAULT_GEMINI_BASE_URL);

    process.env.LLM_PROVIDER = 'google';
    delete process.env.GEMINI_API_KEY;
    process.env.GOOGLE_API_KEY = 'AIzaFakeGoogleAlias_0123456789abcd';
    const aliasCfg = loadAppConfig({ loadEnvFiles: false });
    expect(aliasCfg.llmProvider).toBe('gemini');
    expect(aliasCfg.llmApiKey).toBe('AIzaFakeGoogleAlias_0123456789abcd');

    const missing = checkLlmProviderConfig({ provider: 'gemini' });
    expect(missing.ready).toBe(false);
    expect(missing.reason).toContain('GEMINI_API_KEY');

    const unconfiguredDriver = createLlmDriver({ provider: 'gemini' });
    await expect(
      unconfiguredDriver.generateTurn({ messages: [{ role: 'user', content: 'hi' }], tools: [] }),
    ).rejects.toMatchObject({ statusCode: 503, code: 'LLM_NOT_CONFIGURED' });
  });

  it('uses x-goog-api-key header, parametersJsonSchema, parallel functionResponse grouping, thoughtSignature preservation, and retries', async () => {
    let seenHeaderKey = '';
    const seenUrls: string[] = [];

    const { baseUrl, requests } = await startMockGeminiServer((url, body, headers, attempt, res) => {
      seenHeaderKey = String(headers['x-goog-api-key'] ?? '');
      seenUrls.push(url);

      // Simulate transient 503 before succeeding on attempt 2
      if (attempt === 1) {
        res.statusCode = 503;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: { message: 'Temporary Gemini capacity blip' } }));
        return;
      }

      const contents = body.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
      const hasFnResponse = contents.some(
        (c) => c.role === 'user' && c.parts.some((p) => Boolean(p.functionResponse)),
      );

      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');

      if (!hasFnResponse) {
        res.end(
          JSON.stringify({
            candidates: [
              {
                content: {
                  role: 'model',
                  parts: [
                    { text: 'internal reasoning trace', thought: true },
                    {
                      functionCall: {
                        name: 'search_dishes',
                        args: { city: 'Chennai', diet: 'veg', maxPrice: 350 },
                      },
                      thoughtSignature: 'sig_opaque_parallel_turn_1',
                    },
                    {
                      functionCall: {
                        name: 'get_cart',
                        args: {},
                      },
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
            candidates: [
              {
                content: {
                  role: 'model',
                  parts: [
                    {
                      text: 'சென்னையில் ₹350க்குள் சைவ உணவுகள் உள்ளன. Cart ready!',
                    },
                  ],
                },
              },
            ],
          }),
        );
      }
    });

    const driver = new GeminiLlmDriver({
      apiKey: 'AIzaSecretNeverInUrlOrLogs_123456',
      model: 'gemini-2.5-flash',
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
          parametersJsonSchema: {
            $schema: 'http://json-schema.org/draft-07/schema#',
            type: 'object',
            properties: {
              city: { type: 'string' },
              diet: { type: 'string' },
            },
          },
        },
        {
          name: 'get_cart',
          description: 'Get cart',
          parametersJsonSchema: { type: 'object', properties: {} },
        },
      ],
    });

    expect(seenHeaderKey).toBe('AIzaSecretNeverInUrlOrLogs_123456');
    expect(seenUrls[0]).toBe('/v1beta/models/gemini-2.5-flash:generateContent');
    expect(seenUrls[0]).not.toContain('key=');
    expect(seenUrls[0]).not.toContain('AIzaSecretNeverInUrlOrLogs');
    expect(requests).toHaveLength(2);

    const sentTools = requests[1]!.body.tools as Array<{
      functionDeclarations: Array<{ parametersJsonSchema: Record<string, unknown> }>;
    }>;
    expect(sentTools[0]!.functionDeclarations[0]!.parametersJsonSchema.$schema).toBeUndefined();
    expect(sentTools[0]!.functionDeclarations[0]!.parametersJsonSchema.type).toBe('object');

    expect(turn1.content).toBe(''); // `thought: true` part filtered out from visible text
    expect(turn1.toolCalls).toEqual([
      {
        id: 'gemini_call_0',
        name: 'search_dishes',
        arguments: { city: 'Chennai', diet: 'veg', maxPrice: 350 },
        thoughtSignature: 'sig_opaque_parallel_turn_1',
      },
      {
        id: 'gemini_call_1',
        name: 'get_cart',
        arguments: {},
      },
    ]);

    const turn2 = await driver.generateTurn({
      messages: [
        { role: 'system', content: 'You are Twiggy Genie.' },
        { role: 'user', content: 'Chennai la veg saapadu 350 kulla venum' },
        { role: 'assistant', content: '', toolCalls: turn1.toolCalls },
        {
          role: 'tool',
          toolCallId: 'gemini_call_0',
          toolName: 'search_dishes',
          content: JSON.stringify({ dishes: [{ id: 'D0001', price: 180 }] }),
        },
        {
          role: 'tool',
          toolCallId: 'gemini_call_1',
          toolName: 'get_cart',
          content: JSON.stringify({ cart: { items: [] } }),
        },
      ],
      tools: [],
    });

    expect(turn2.content).toContain('சென்னையில்');
    const turn2Contents = requests[2]!.body.contents as Array<{
      role: string;
      parts: Array<Record<string, unknown>>;
    }>;
    // User -> Model (preserving thoughtSignature on first functionCall) -> Single grouped User (2 functionResponse parts)
    expect(turn2Contents).toHaveLength(3);
    expect(turn2Contents[1]!.role).toBe('model');
    expect(turn2Contents[1]!.parts[0]!.thoughtSignature).toBe('sig_opaque_parallel_turn_1');
    expect(turn2Contents[2]!.role).toBe('user');
    expect(turn2Contents[2]!.parts).toHaveLength(2);
    expect(turn2Contents[2]!.parts[0]!.functionResponse).toEqual({
      name: 'search_dishes',
      response: { dishes: [{ id: 'D0001', price: 180 }] },
    });
    expect(turn2Contents[2]!.parts[1]!.functionResponse).toEqual({
      name: 'get_cart',
      response: { cart: { items: [] } },
    });
  });

  it('distinguishes invalid API key, key restriction, disabled API, project free-tier/billing 403, missing model (404), safety block, timeouts, and AQ./AIza redaction', async () => {
    const secret = 'AIzaSuperSecretGeminiKey_XYZ987654';
    const aqSecret = 'AQ.Ab8RN6FakeTestKeyValueThatShouldBeRedacted1234567890';

    // 1. Invalid API Key -> LLM_AUTH_ERROR (INVALID_API_KEY)
    const authMock = await startMockGeminiServer((_u, _b, _h, _a, res) => {
      res.statusCode = 403;
      res.end(
        JSON.stringify({
          error: {
            code: 400,
            status: 'INVALID_ARGUMENT',
            message: 'API key not valid. Please pass a valid API key.',
            details: [{ reason: 'API_KEY_INVALID' }],
          },
        }),
      );
    });
    const authDriver = createLlmDriver({
      provider: 'gemini',
      apiKey: secret,
      baseUrl: authMock.baseUrl,
      maxRetries: 0,
    });
    let authErr: unknown;
    try {
      await authDriver.generateTurn({ messages: [{ role: 'user', content: 'hi' }], tools: [] });
    } catch (e) {
      authErr = e;
    }
    expect(authErr).toBeInstanceOf(AppError);
    expect((authErr as AppError).code).toBe('LLM_AUTH_ERROR');
    expect((authErr as AppError).details?.errorCategory).toBe('INVALID_API_KEY');
    expect(JSON.stringify(authErr)).not.toContain(secret);

    // 2. Project / Key Restriction -> LLM_AUTH_ERROR (KEY_RESTRICTION)
    const restrictedMock = await startMockGeminiServer((_u, _b, _h, _a, res) => {
      res.statusCode = 403;
      res.end(
        JSON.stringify({
          error: {
            code: 403,
            status: 'PERMISSION_DENIED',
            message: 'Requests from referer <empty> are blocked.',
            details: [{ reason: 'API_KEY_HTTP_REFERRER_BLOCKED' }],
          },
        }),
      );
    });
    await expect(
      createLlmDriver({
        provider: 'gemini',
        apiKey: aqSecret,
        baseUrl: restrictedMock.baseUrl,
        maxRetries: 0,
      }).generateTurn({ messages: [{ role: 'user', content: 'hi' }], tools: [] }),
    ).rejects.toMatchObject({
      code: 'LLM_AUTH_ERROR',
      details: expect.objectContaining({ errorCategory: 'KEY_RESTRICTION' }),
    });

    // 3. Generative Language API Not Enabled -> LLM_PERMISSION_DENIED (API_NOT_ENABLED)
    const disabledApiMock = await startMockGeminiServer((_u, _b, _h, _a, res) => {
      res.statusCode = 403;
      res.end(
        JSON.stringify({
          error: {
            code: 403,
            status: 'PERMISSION_DENIED',
            message: 'Generative Language API has not been used in project 123456 or it is disabled.',
            details: [{ reason: 'SERVICE_DISABLED' }],
          },
        }),
      );
    });
    await expect(
      createLlmDriver({
        provider: 'gemini',
        apiKey: aqSecret,
        baseUrl: disabledApiMock.baseUrl,
        maxRetries: 0,
      }).generateTurn({ messages: [{ role: 'user', content: 'hi' }], tools: [] }),
    ).rejects.toMatchObject({
      code: 'LLM_PERMISSION_DENIED',
      details: expect.objectContaining({ errorCategory: 'API_NOT_ENABLED' }),
    });

    // 4. Live Project Billing / Free-Tier Unavailable 403 -> LLM_PERMISSION_DENIED (BILLING_OR_FREE_TIER_UNAVAILABLE)
    const billingMock = await startMockGeminiServer((_u, _b, _h, _a, res) => {
      res.statusCode = 403;
      res.end(
        JSON.stringify({
          error: {
            code: 403,
            status: 'PERMISSION_DENIED',
            message: `The Gemini API free tier is not available for this project using key ${aqSecret}. Set up billing at https://aistudio.google.com/billing.`,
          },
        }),
      );
    });
    let billingErr: unknown;
    try {
      await createLlmDriver({
        provider: 'gemini',
        apiKey: aqSecret,
        baseUrl: billingMock.baseUrl,
        maxRetries: 0,
      }).generateTurn({ messages: [{ role: 'user', content: 'hi' }], tools: [] });
    } catch (e) {
      billingErr = e;
    }
    expect(billingErr).toBeInstanceOf(AppError);
    expect((billingErr as AppError).code).toBe('LLM_PERMISSION_DENIED');
    expect((billingErr as AppError).details?.errorCategory).toBe('BILLING_OR_FREE_TIER_UNAVAILABLE');
    expect((billingErr as AppError).message).toContain('free tier is not available');
    expect(JSON.stringify(billingErr)).not.toContain(aqSecret);

    // 5. Missing Model -> LLM_MODEL_UNAVAILABLE (MODEL_ACCESS_ERROR)
    const modelMock = await startMockGeminiServer((_u, _b, _h, _a, res) => {
      res.statusCode = 404;
      res.end(JSON.stringify({ error: { message: 'models/bad-model not found' } }));
    });
    await expect(
      createLlmDriver({
        provider: 'gemini',
        apiKey: secret,
        model: 'bad-model',
        baseUrl: modelMock.baseUrl,
        maxRetries: 0,
      }).generateTurn({ messages: [{ role: 'user', content: 'hi' }], tools: [] }),
    ).rejects.toMatchObject({ code: 'LLM_MODEL_UNAVAILABLE' });

    const safetyMock = await startMockGeminiServer((_u, _b, _h, _a, res) => {
      res.statusCode = 200;
      res.end(JSON.stringify({ promptFeedback: { blockReason: 'SAFETY' } }));
    });
    await expect(
      createLlmDriver({
        provider: 'gemini',
        apiKey: secret,
        baseUrl: safetyMock.baseUrl,
        maxRetries: 0,
      }).generateTurn({ messages: [{ role: 'user', content: 'hi' }], tools: [] }),
    ).rejects.toMatchObject({ statusCode: 422, code: 'VALIDATION_ERROR' });

    const slowMock = await startMockGeminiServer((_u, _b, _h, _a, res) => {
      setTimeout(() => {
        if (!res.writableEnded) {
          res.statusCode = 200;
          res.end('{}');
        }
      }, 200);
    });
    await expect(
      createLlmDriver({
        provider: 'gemini',
        apiKey: secret,
        baseUrl: slowMock.baseUrl,
        timeoutMs: 35,
        maxRetries: 0,
        retryBaseDelayMs: 5,
      }).generateTurn({ messages: [{ role: 'user', content: 'hi' }], tools: [] }),
    ).rejects.toMatchObject({ statusCode: 504, code: 'LLM_TIMEOUT' });

    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    logEvent('error', 'gemini_log_redaction', {
      gemini_api_key: secret,
      'x-goog-api-key': aqSecret,
      errorMessage: `Failed connecting to https://generativelanguage.googleapis.com?key=${secret} using ${aqSecret}`,
    });
    const line = spy.mock.calls[0]![0] as string;
    expect(line).not.toContain(secret);
    expect(line).not.toContain(aqSecret);
    expect(line).toContain('AQ.[REDACTED]');
  });

  it('executes complete Genie -> Streamable HTTP MCP -> Gemini multi-turn Tanglish & Tamil ordering while enforcing confirmation and cancel safeguards', async () => {
    const repo = new MemoryAppRepository();
    const chennaiVeg = Array.from(repo.dishes.values()).find((d) => {
      const r = repo.restaurants.get(d.restaurantId)!;
      return r.city === 'Chennai' && r.isOpen && d.vegType === 'veg' && !d.allergens.includes('peanut') && d.price <= 250;
    })!;

    let previewToken = '';
    const geminiMock = await startMockGeminiServer((_url, body, _headers, _attempt, res) => {
      const contents = body.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
      const allUserTexts = contents
        .filter((c) => c.role === 'user')
        .flatMap((c) => c.parts.map((p) => (typeof p.text === 'string' ? p.text : '')))
        .join('\n');
      const lastTurn = contents[contents.length - 1]!;
      const lastFnResponses = lastTurn.parts.filter((p) => Boolean(p.functionResponse));

      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');

      // Capture token returned from preview_checkout
      for (const p of lastFnResponses) {
        const fr = p.functionResponse as { name: string; response: { confirmationToken?: string } };
        if (fr.name === 'preview_checkout' && fr.response.confirmationToken) {
          previewToken = fr.response.confirmationToken;
        }
      }

      if (allUserTexts.includes('aama confirm pannu')) {
        if (lastFnResponses.some((p) => (p.functionResponse as { name: string }).name === 'confirm_order')) {
          res.end(
            JSON.stringify({
              candidates: [
                {
                  content: {
                    role: 'model',
                    parts: [{ text: 'நன்றி! உங்கள் ஆர்டர் உறுதி செய்யப்பட்டது.' }],
                  },
                },
              ],
            }),
          );
          return;
        }
        res.end(
          JSON.stringify({
            candidates: [
              {
                content: {
                  role: 'model',
                  parts: [
                    {
                      functionCall: {
                        name: 'confirm_order',
                        args: {
                          confirmation_token: previewToken,
                          idempotency_key: 'gemini-e2e-order-0001',
                        },
                      },
                      thoughtSignature: 'sig_confirm_step',
                    },
                  ],
                },
              },
            ],
          }),
        );
        return;
      }

      // If user said cancel/venam, even if LLM mistakenly tries confirm_order, Genie must block it
      if (allUserTexts.includes('venam cancel')) {
        if (lastTurn.parts.some((p) => p.functionResponse)) {
          res.end(
            JSON.stringify({
              candidates: [
                {
                  content: {
                    role: 'model',
                    parts: [{ text: 'Cancelled cleanly. I did not place the order.' }],
                  },
                },
              ],
            }),
          );
          return;
        }
        res.end(
          JSON.stringify({
            candidates: [
              {
                content: {
                  role: 'model',
                  parts: [
                    {
                      functionCall: {
                        name: 'confirm_order',
                        args: {
                          confirmation_token: previewToken,
                          idempotency_key: 'should-be-blocked',
                        },
                      },
                    },
                  ],
                },
              },
            ],
          }),
        );
        return;
      }

      // Initial Tanglish discovery + preview flow
      if (lastFnResponses.length === 0) {
        res.end(
          JSON.stringify({
            candidates: [
              {
                content: {
                  role: 'model',
                  parts: [
                    {
                      functionCall: {
                        name: 'search_dishes',
                        args: { city: 'Chennai', diet: 'veg', excludeAllergens: ['peanut'], openOnly: true },
                      },
                      thoughtSignature: 'sig_discover',
                    },
                  ],
                },
              },
            ],
          }),
        );
        return;
      }

      if (lastFnResponses.some((p) => (p.functionResponse as { name: string }).name === 'search_dishes')) {
        res.end(
          JSON.stringify({
            candidates: [
              {
                content: {
                  role: 'model',
                  parts: [
                    {
                      functionCall: {
                        name: 'add_to_cart',
                        args: { dish_id: chennaiVeg.id, quantity: 1, replace_cart: true },
                      },
                    },
                    {
                      functionCall: {
                        name: 'preview_checkout',
                        args: { hard_budget_inr: 400 },
                      },
                    },
                  ],
                },
              },
            ],
          }),
        );
        return;
      }

      res.end(
        JSON.stringify({
          candidates: [
            {
              content: {
                role: 'model',
                parts: [
                  {
                    text: `${chennaiVeg.name} (₹${chennaiVeg.price}) ready. Ingredients unavailable (DECLARED_PARTIAL). Order confirm pannuma?`,
                  },
                ],
              },
            },
          ],
        }),
      );
    });

    const internalSecret = 'gemini-e2e-internal-secret-min-32';
    const serviceSecret = 'gemini-e2e-service-secret-min-32-x';

    const config: AppConfig = {
      nodeEnv: 'test',
      port: 0,
      corsOrigins: ['http://localhost:5173'],
      cookieSameSite: 'lax',
      cookieSecure: false,
      sessionSecret: 'gemini-e2e-session-secret-min-32',
      csrfSecret: 'gemini-e2e-csrf-secret-min-32-ok',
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
      llmProvider: 'gemini',
      llmApiKey: 'AIzaGeminiE2ETestKey_1234567890abcd',
      llmModel: 'gemini-2.5-flash',
      llmBaseUrl: geminiMock.baseUrl,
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
      provider: 'gemini',
      configured: true,
      model: 'gemini-2.5-flash',
    });

    const reg = await request(apiCtx.app).post('/api/auth/register').send({
      email: 'gemini.user@example.com',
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

    // Turn 1: Tanglish query -> MCP tool discovery + checkout preview
    const t1 = await request(apiCtx.app)
      .post('/api/agent/chat')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', csrf)
      .send({ message: 'Chennai la veg dinner 400 kulla venum, peanut illama' });
    expect(t1.status).toBe(200);
    expect(t1.body.order).toBeNull();
    expect(t1.body.preview).not.toBeNull();
    expect(previewToken.length).toBeGreaterThan(20);

    const sessionId = t1.body.sessionId as string;

    // Turn 2: Tanglish cancel -> confirm_order must be blocked by GenieAgentService safeguard
    const tCancel = await request(apiCtx.app)
      .post('/api/agent/chat')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', csrf)
      .send({ sessionId, message: 'venam cancel pannu' });
    expect(tCancel.status).toBe(200);
    expect(tCancel.body.order).toBeNull();
    expect(
      tCancel.body.safetyWarnings.some((w: string) => w.includes('explicit affirmative confirmation')),
    ).toBe(true);

    // Turn 3: Fresh session + confirm after preview via Tamil/Tanglish confirmation
    const t3 = await request(apiCtx.app)
      .post('/api/agent/chat')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', csrf)
      .send({ sessionId, message: 'aama confirm pannu' });
    expect(t3.status).toBe(200);
    expect(t3.body.order).not.toBeNull();
    expect(t3.body.order.status).toBe('PLACED');
  });
});
