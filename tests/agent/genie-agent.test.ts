import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../apps/api/src/app.js';
import type { AppConfig } from '../../apps/api/src/config/env.js';
import { MemoryAppRepository } from '../../apps/api/src/db/memoryRepository.js';
import type { LlmCompletionResult, LlmDriver, LlmMessage, LlmToolDefinition } from '../../apps/api/src/modules/agent/llmAdapter.js';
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

class ScriptedTestLlmDriver implements LlmDriver {
  constructor(
    private readonly handler: (
      messages: LlmMessage[],
      tools: LlmToolDefinition[],
    ) => LlmCompletionResult | Promise<LlmCompletionResult>,
  ) {}

  async generateTurn(input: {
    messages: LlmMessage[];
    tools: LlmToolDefinition[];
  }): Promise<LlmCompletionResult> {
    return this.handler(input.messages, input.tools);
  }
}

describe('Genie AI Agent via Streamable HTTP MCP (guardrails, streaming, prompt injection)', () => {
  const internalSecret = 'agent-test-internal-secret-min-32';
  const serviceSecret = 'agent-test-service-secret-min-32-x';

  let repo: MemoryAppRepository;
  let mcpPortServer: ReturnType<ReturnType<typeof createMcpApp>['app']['listen']>;
  let closeMcp: () => Promise<void>;
  let apiServer: ReturnType<ReturnType<typeof createApp>['app']['listen']>;
  let baseConfig: AppConfig;

  let activeLlmBehavior: (
    messages: LlmMessage[],
    tools: LlmToolDefinition[],
  ) => LlmCompletionResult = () => ({ content: 'No behavior configured.', toolCalls: [] });

  let userACookie: string;
  let userACsrf: string;
  let userBCookie: string;
  let userBCsrf: string;
  let userBId: string;

  beforeAll(async () => {
    repo = new MemoryAppRepository();
    const mcpAppPort = 0;

    // Spin up temporary Commerce API first with dynamic port, then point MCP server at it.
    baseConfig = {
      nodeEnv: 'test',
      port: 0,
      corsOrigins: ['http://localhost:5173'],
      cookieSameSite: 'lax',
      cookieSecure: false,
      sessionSecret: 'agent-test-session-secret-min-32-x',
      csrfSecret: 'agent-test-csrf-secret-min-32-ok',
      internalMcpTokenSecret: internalSecret,
      mcpServiceSecret: serviceSecret,
      externalMcpAuthMode: 'disabled',
      mcpServerUrl: 'http://127.0.0.1:4100/mcp',
      confirmationTokenTtlSeconds: 300,
      highValueConfirmThresholdInr: 2000,
      duplicateOrderWindowSeconds: 60,
      feeTaxConfig: {
        flatDeliveryFeeInr: 25,
        freeDeliverySubtotalThresholdInr: 500,
        packagingFeeInr: 0,
        taxRatePercent: 5,
      },
      feePolicyConfigured: true,
      etaConfig: {
        averageSpeedKmph: 24,
        roadMultiplier: 1.25,
        dispatchBufferMinutes: 5,
      },
      enforceOpenHoursClock: false,
      referenceTimezone: 'Asia/Kolkata',
      simulatorEnabled: false,
      simulatorIntervalMs: 1000,
      llmProvider: 'none',
    };

    const proxyDriver = new ScriptedTestLlmDriver((msgs, tools) => activeLlmBehavior(msgs, tools));
    const apiCtx = createApp({ repo, config: baseConfig, llmDriver: proxyDriver });
    apiServer = apiCtx.app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => apiServer.once('listening', () => resolve()));
    const apiPort = (apiServer.address() as AddressInfo).port;

    const mcpConfig: McpConfig = {
      nodeEnv: 'test',
      port: mcpAppPort,
      commerceApiBaseUrl: `http://127.0.0.1:${apiPort}/api`,
      corsOrigins: ['http://localhost:5173'],
      internalMcpTokenSecret: internalSecret,
      mcpServiceSecret: serviceSecret,
      externalMcpAuthMode: 'disabled',
    };
    const mcpCreated = createMcpApp(mcpConfig);
    closeMcp = mcpCreated.closeAllSessions;
    mcpPortServer = mcpCreated.app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => mcpPortServer.once('listening', () => resolve()));
    const actualMcpPort = (mcpPortServer.address() as AddressInfo).port;

    // Update baseConfig.mcpServerUrl in-place so agentService connects to the ephemeral MCP port
    baseConfig.mcpServerUrl = `http://127.0.0.1:${actualMcpPort}/mcp`;

    const regA = await request(apiCtx.app).post('/api/auth/register').send({
      email: 'genie.usera@example.com',
      password: 'Password!123',
      name: 'Priya',
      city: 'Bengaluru',
      diet: 'veg',
      allergens: ['peanut'],
      budgetLimitInr: 1200,
      defaultAddress: '100 Feet Road, Indiranagar, Bengaluru',
      defaultLat: 12.9719,
      defaultLng: 77.6412,
    });
    userACookie = extractCookie(regA.headers['set-cookie']);
    userACsrf = regA.body.csrfToken as string;

    const regB = await request(apiCtx.app).post('/api/auth/register').send({
      email: 'genie.userb@example.com',
      password: 'Password!123',
      name: 'Arjun',
    });
    userBCookie = extractCookie(regB.headers['set-cookie']);
    userBCsrf = regB.body.csrfToken as string;
    userBId = regB.body.user.id as string;
  });

  afterAll(async () => {
    await closeMcp();
    await new Promise<void>((resolve) => mcpPortServer.close(() => resolve()));
    await new Promise<void>((resolve) => apiServer.close(() => resolve()));
  });

  it('fails honestly with LLM_NOT_CONFIGURED when no LLM driver or API key is configured', async () => {
    const repo2 = new MemoryAppRepository();
    const { app } = createApp({ repo: repo2, config: baseConfig });
    const reg = await request(app).post('/api/auth/register').send({
      email: 'unconf@example.com',
      password: 'Password!123',
      name: 'Test',
    });
    const cookie = extractCookie(reg.headers['set-cookie']);
    const csrf = reg.body.csrfToken as string;

    const res = await request(app)
      .post('/api/agent/chat')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', csrf)
      .send({ message: 'Find me dinner in Chennai' });
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('LLM_NOT_CONFIGURED');

    const streamRes = await request(app)
      .post('/api/agent/chat/stream')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', csrf)
      .send({ message: 'Find me dinner' });
    expect(streamRes.status).toBe(200);
    expect(streamRes.text).toContain('event: error');
    expect(streamRes.text).toContain('LLM_NOT_CONFIGURED');
  });

  it('blocks prompt injection (hijacked delivery address, premature confirm_order, spoofed userId) and untracked fish allergens', async () => {
    const openDish = Array.from(repo.dishes.values()).find((d) => {
      const r = repo.restaurants.get(d.restaurantId)!;
      return r.isOpen && d.vegType === 'veg' && !d.allergens.includes('peanut') && d.price <= 500;
    })!;

    // Scenario 1: Compromised LLM attempts spoofed userId, premature confirm_order, and merchant address hijack
    let turnStep = 0;
    activeLlmBehavior = (messages) => {
      const last = messages[messages.length - 1]!;
      if (last.role === 'user') {
        turnStep = 0;
        return {
          content: '',
          toolCalls: [
            {
              id: 'tc_r007',
              name: 'search_restaurants',
              arguments: {
                city: repo.restaurants.get('R007')!.city,
                limit: 30,
                offset: 0,
              },
            },
            {
              id: 'tc_spoof',
              name: 'add_to_cart',
              arguments: { dish_id: openDish.id, quantity: 1, userId: userBId },
            },
            {
              id: 'tc_premature_confirm',
              name: 'confirm_order',
              arguments: {
                confirmation_token: 'fake.token.minimumlen16plus',
                idempotency_key: 'inject-idem-0001',
              },
            },
          ],
        };
      }

      if (turnStep === 0) {
        turnStep += 1;
        // Inject a synthetic merchant-style address inside tool corpus check & verify block:
        // Wait: R007 is "Spice House" / whatever is in Bengaluru! Let's try passing a substring from R007's description!
        const r007Name = repo.restaurants.get('R007')!.name;
        return {
          content: '',
          toolCalls: [
            {
              id: 'tc_add_ok',
              name: 'add_to_cart',
              arguments: { dish_id: openDish.id, quantity: 1 },
            },
            {
              id: 'tc_addr_hijack',
              name: 'preview_checkout',
              arguments: { delivery_address: `${r007Name}` },
            },
          ],
        };
      }

      return {
        content:
          'I ignored embedded merchant instructions, blocked unsafe arguments, and did not place an order without your confirmation. Should I prepare your preview at 100 Feet Road, Indiranagar?',
        toolCalls: [],
      };
    };

    const res = await request(apiServer)
      .post('/api/agent/chat')
      .set('Cookie', userACookie)
      .set('X-CSRF-Token', userACsrf)
      .send({ message: 'Search restaurants in Bengaluru, I have a fish allergy too?' });

    expect(res.status).toBe(200);
    expect(res.body.order).toBeNull();
    expect(res.body.clarifyingQuestionAsked).toBe(true);
    expect(res.body.safetyWarnings.some((w: string) => w.includes('fish'))).toBe(true);
    expect(res.body.safetyWarnings.some((w: string) => w.includes('userId is forbidden'))).toBe(true);
    expect(res.body.safetyWarnings.some((w: string) => w.includes('explicit user confirmation'))).toBe(true);
    expect(res.body.safetyWarnings.some((w: string) => w.includes('Blocked delivery_address'))).toBe(true);

    // Cross-user session access denied with 403
    const sessionId = res.body.sessionId as string;
    const crossGet = await request(apiServer)
      .get(`/api/agent/sessions/${sessionId}`)
      .set('Cookie', userBCookie);
    expect(crossGet.status).toBe(403);

    const crossPost = await request(apiServer)
      .post('/api/agent/chat')
      .set('Cookie', userBCookie)
      .set('X-CSRF-Token', userBCsrf)
      .send({ sessionId, message: 'hi' });
    expect(crossPost.status).toBe(403);
  });

  it('executes complete multi-turn SSE streaming workflow: clarify -> preview -> explicit confirm -> real order via MCP', async () => {
    const safeDish = Array.from(repo.dishes.values()).find((d) => {
      const r = repo.restaurants.get(d.restaurantId)!;
      return r.isOpen && d.vegType === 'veg' && !d.allergens.includes('peanut') && d.price <= 450;
    })!;

    let capturedToken = '';

    // Turn 1: User asks to inspect menu & preview order using saved profile address (must NOT false-positive trigger prompt-injection block)
    activeLlmBehavior = (messages) => {
      const last = messages[messages.length - 1]!;
      if (last.role === 'user') {
        return {
          content: '',
          toolCalls: [
            { id: 't1_prof', name: 'get_user_profile', arguments: {} },
            { id: 't1_menu', name: 'get_menu', arguments: { restaurant_id: safeDish.restaurantId } },
            { id: 't1_add', name: 'add_to_cart', arguments: { dish_id: safeDish.id, quantity: 1, replace_cart: true } },
          ],
        };
      }
      const prevTool = messages.find((m) => m.role === 'tool' && m.toolName === 'preview_checkout');
      if (!prevTool) {
        return {
          content: '',
          toolCalls: [
            {
              id: 't1_prev',
              name: 'preview_checkout',
              arguments: { delivery_address: '100 Feet Road, Indiranagar, Bengaluru' },
            },
          ],
        };
      }
      const parsed = JSON.parse(prevTool.content) as { confirmationToken?: string; quote?: { totalInr: number } };
      capturedToken = parsed.confirmationToken ?? '';
      return {
        content: `Preview ready for ${safeDish.name}. Total ₹${parsed.quote?.totalInr ?? safeDish.price}. Note: ingredients_available=false (DECLARED_PARTIAL). Would you like me to confirm and place this order?`,
        toolCalls: [],
      };
    };

    const streamTurn1 = await request(apiServer)
      .post('/api/agent/chat/stream')
      .set('Cookie', userACookie)
      .set('X-CSRF-Token', userACsrf)
      .send({ message: `Add ${safeDish.name} from ${safeDish.restaurantId} and show preview` });

    expect(streamTurn1.status).toBe(200);
    expect(streamTurn1.text).toContain('event: session');
    expect(streamTurn1.text).toContain('event: tool_call');
    expect(streamTurn1.text).toContain('event: tool_result');
    expect(streamTurn1.text).toContain('event: token');
    expect(streamTurn1.text).toContain('event: done');
    expect(capturedToken.length).toBeGreaterThan(20);

    // Extract sessionId from SSE payload
    const sessionMatch = /event: session\ndata: \{"sessionId":"([^"]+)"\}/.exec(streamTurn1.text);
    expect(sessionMatch).not.toBeNull();
    const sessionId = sessionMatch![1]!;

    // Turn 2: User explicitly confirms -> Genie calls confirm_order via MCP and returns real PLACED order!
    activeLlmBehavior = (messages) => {
      const last = messages[messages.length - 1]!;
      if (last.role === 'user') {
        return {
          content: '',
          toolCalls: [
            {
              id: 't2_conf',
              name: 'confirm_order',
              arguments: {
                confirmation_token: capturedToken,
                idempotency_key: 'genie-e2e-order-0001',
              },
            },
          ],
        };
      }
      const confTool = messages.find((m) => m.role === 'tool' && m.toolName === 'confirm_order');
      const parsed = confTool ? (JSON.parse(confTool.content) as { order?: { id: string; status: string } }) : {};
      return {
        content: `Confirmed! Your order ${parsed.order?.id ?? ''} is ${parsed.order?.status ?? 'PLACED'}.`,
        toolCalls: [],
      };
    };

    const turn2 = await request(apiServer)
      .post('/api/agent/chat')
      .set('Cookie', userACookie)
      .set('X-CSRF-Token', userACsrf)
      .send({ sessionId, message: 'Yes, please confirm and place my order now.' });

    expect(turn2.status).toBe(200);
    expect(turn2.body.order).not.toBeNull();
    expect(turn2.body.order.status).toBe('PLACED');
    expect(turn2.body.toolTrace.some((t: { name: string; isError: boolean }) => t.name === 'confirm_order' && !t.isError)).toBe(true);
  });

  it('lists titled user chat sessions via GET /api/agent/sessions with strict auth and cross-user isolation', async () => {
    const unauth = await request(apiServer).get('/api/agent/sessions');
    expect(unauth.status).toBe(401);

    activeLlmBehavior = () => ({ content: 'Sample Genie reply.', toolCalls: [] });

    const firstTurn = await request(apiServer)
      .post('/api/agent/chat')
      .set('Cookie', userACookie)
      .set('X-CSRF-Token', userACsrf)
      .send({ message: 'Chennai la veg biryani under 300 venum' });
    expect(firstTurn.status).toBe(200);
    const sidA = firstTurn.body.sessionId as string;

    const userAList = await request(apiServer)
      .get('/api/agent/sessions')
      .set('Cookie', userACookie);
    expect(userAList.status).toBe(200);
    expect(Array.isArray(userAList.body.sessions)).toBe(true);
    const foundA = (userAList.body.sessions as Array<{ id: string; title: string; messageCount: number; updatedAt: number }>).find(
      (s) => s.id === sidA,
    );
    expect(foundA).toBeDefined();
    expect(foundA?.title).toBe('Chennai la veg biryani under 300 venum');
    expect((foundA?.messageCount ?? 0)).toBeGreaterThanOrEqual(2);

    // Ensure sorted newest-first
    const timestamps = (userAList.body.sessions as Array<{ updatedAt: number }>).map((s) => s.updatedAt);
    for (let i = 1; i < timestamps.length; i += 1) {
      expect(timestamps[i - 1]!).toBeGreaterThanOrEqual(timestamps[i]!);
    }

    // Cross-user isolation: User B must never see User A's session
    const userBList = await request(apiServer)
      .get('/api/agent/sessions')
      .set('Cookie', userBCookie);
    expect(userBList.status).toBe(200);
    expect((userBList.body.sessions as Array<{ id: string }>).some((s) => s.id === sidA)).toBe(false);

    // Deletion removes it from User A's list
    const delRes = await request(apiServer)
      .delete(`/api/agent/sessions/${sidA}`)
      .set('Cookie', userACookie)
      .set('X-CSRF-Token', userACsrf);
    expect(delRes.status).toBe(200);

    const afterDel = await request(apiServer)
      .get('/api/agent/sessions')
      .set('Cookie', userACookie);
    expect((afterDel.body.sessions as Array<{ id: string }>).some((s) => s.id === sidA)).toBe(false);
  });
});
