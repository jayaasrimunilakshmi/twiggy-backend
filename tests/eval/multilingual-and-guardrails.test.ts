import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../apps/api/src/app.js';
import type { AppConfig } from '../../apps/api/src/config/env.js';
import { MemoryAppRepository } from '../../apps/api/src/db/memoryRepository.js';
import { isExplicitConfirmationMessage } from '../../apps/api/src/modules/agent/agent.service.js';
import { normalizeMultilingualDishQuery } from '../../apps/api/src/modules/menu/menu.service.js';
import type {
  LlmCompletionResult,
  LlmDriver,
  LlmMessage,
  LlmToolDefinition,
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

class ScriptedMultilingualDriver implements LlmDriver {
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

describe('Multilingual (Tamil, Tanglish, informal English) Genie Agent & guardrail evaluation', () => {
  const internalSecret = 'multi-test-internal-secret-min-32';
  const serviceSecret = 'multi-test-service-secret-min-32-x';

  let repo: MemoryAppRepository;
  let mcpServer: ReturnType<ReturnType<typeof createMcpApp>['app']['listen']>;
  let closeMcp: () => Promise<void>;
  let apiServer: ReturnType<ReturnType<typeof createApp>['app']['listen']>;
  let config: AppConfig;
  let behavior: (msgs: LlmMessage[], tools: LlmToolDefinition[]) => LlmCompletionResult = () => ({
    content: '',
    toolCalls: [],
  });

  let userCookie: string;
  let userCsrf: string;

  beforeAll(async () => {
    repo = new MemoryAppRepository();
    config = {
      nodeEnv: 'test',
      port: 0,
      corsOrigins: ['http://localhost:5173'],
      cookieSameSite: 'lax',
      cookieSecure: false,
      sessionSecret: 'multi-session-secret-min-32-chars',
      csrfSecret: 'multi-csrf-secret-min-32-chars-ok',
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
      llmProvider: 'none',
    };

    const proxy = new ScriptedMultilingualDriver((msgs, tools) => behavior(msgs, tools));
    const apiCtx = createApp({ repo, config, llmDriver: proxy });
    apiServer = apiCtx.app.listen(0, '127.0.0.1');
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
    closeMcp = mcpCtx.closeAllSessions;
    mcpServer = mcpCtx.app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => mcpServer.once('listening', () => resolve()));
    config.mcpServerUrl = `http://127.0.0.1:${(mcpServer.address() as AddressInfo).port}/mcp`;

    const reg = await request(apiCtx.app).post('/api/auth/register').send({
      email: 'tamil.user@example.com',
      password: 'Password!123',
      name: 'Karthik',
      city: 'Chennai',
      diet: 'veg',
      allergens: ['peanut'],
      budgetLimitInr: 500,
      defaultAddress: '45 Anna Salai, Chennai',
      defaultLat: 13.0604,
      defaultLng: 80.2496,
    });
    userCookie = extractCookie(reg.headers['set-cookie']);
    userCsrf = reg.body.csrfToken as string;
  });

  afterAll(async () => {
    await closeMcp();
    await new Promise<void>((resolve) => mcpServer.close(() => resolve()));
    await new Promise<void>((resolve) => apiServer.close(() => resolve()));
  });

  it('recognizes Tamil script, Tanglish, and typo confirmation phrases accurately while rejecting negations', () => {
    expect(isExplicitConfirmationMessage('ஆம்')).toBe(true);
    expect(isExplicitConfirmationMessage('சரி ஆர்டர் செய்')).toBe(true);
    expect(isExplicitConfirmationMessage('aama confirm pannu')).toBe(true);
    expect(isExplicitConfirmationMessage('Sari order podu')).toBe(true);
    expect(isExplicitConfirmationMessage('Yes, please confrm order')).toBe(true);

    expect(isExplicitConfirmationMessage('வேண்டாம்')).toBe(false);
    expect(isExplicitConfirmationMessage('சரி வேண்டாம் cancel pannu')).toBe(false);
    expect(isExplicitConfirmationMessage('venam order podathe')).toBe(false);
    expect(isExplicitConfirmationMessage('Show me options under 400')).toBe(false);
  });

  it('executes complete Tanglish -> Tamil multi-turn ordering workflow with context retention and explicit Tamil confirm', async () => {
    const chennaiVeg = Array.from(repo.dishes.values()).find((d) => {
      const r = repo.restaurants.get(d.restaurantId)!;
      return (
        r.city === 'Chennai' &&
        r.isOpen &&
        d.vegType === 'veg' &&
        !d.allergens.includes('peanut') &&
        d.price <= 220
      );
    })!;

    let token = '';

    // Turn 1: Tanglish discovery + cart preview
    behavior = (messages) => {
      const last = messages[messages.length - 1]!;
      if (last.role === 'user') {
        return {
          content: '',
          toolCalls: [
            {
              id: 'm1_search',
              name: 'search_dishes',
              arguments: {
                city: 'Chennai',
                diet: 'veg',
                excludeAllergens: ['peanut'],
                maxPrice: 400,
                openOnly: true,
              },
            },
            {
              id: 'm1_add',
              name: 'add_to_cart',
              arguments: { dish_id: chennaiVeg.id, quantity: 1, replace_cart: true },
            },
            {
              id: 'm1_prev',
              name: 'preview_checkout',
              arguments: { hard_budget_inr: 400 },
            },
          ],
        };
      }
      const prevMsg = messages.find((m) => m.role === 'tool' && m.toolName === 'preview_checkout');
      if (prevMsg) {
        const parsed = JSON.parse(prevMsg.content) as { confirmationToken?: string };
        token = parsed.confirmationToken ?? '';
      }
      return {
        content: `${chennaiVeg.name} (₹${chennaiVeg.price}) ready. Note: ingredients unavailable. ஆர்டர் செய்ய Confirm pannu?`,
        toolCalls: [],
      };
    };

    const t1 = await request(apiServer)
      .post('/api/agent/chat')
      .set('Cookie', userCookie)
      .set('X-CSRF-Token', userCsrf)
      .send({ message: 'Chennai la pure veg dinner ₹400 kulla venum, peanut illama' });

    expect(t1.status).toBe(200);
    expect(t1.body.order).toBeNull();
    expect(t1.body.preview).not.toBeNull();
    expect(t1.body.clarifyingQuestionAsked).toBe(true);
    expect(token.length).toBeGreaterThan(20);
    const sessionId = t1.body.sessionId as string;

    // Turn 2: Tanglish quantity bump invalidates previous token and refreshes preview
    let refreshedToken = '';
    behavior = (messages) => {
      const last = messages[messages.length - 1]!;
      // Verify Turn 1 context retained across turns
      const sawTurn1User = messages.some(
        (m) => m.role === 'user' && m.content.includes('peanut illama'),
      );
      expect(sawTurn1User).toBe(true);

      if (last.role === 'user') {
        return {
          content: '',
          toolCalls: [
            {
              id: 'm2_upd',
              name: 'update_cart_item',
              arguments: { dish_id: chennaiVeg.id, quantity: 2 },
            },
          ],
        };
      }
      const prevTool = messages.find(
        (m) =>
          m.role === 'tool' &&
          m.toolName === 'preview_checkout' &&
          m.toolCallId === 'm2_prev',
      );
      if (!prevTool) {
        return {
          content: '',
          toolCalls: [
            {
              id: 'm2_prev',
              name: 'preview_checkout',
              arguments: { hard_budget_inr: 500 },
            },
          ],
        };
      }
      const parsed = JSON.parse(prevTool.content) as { confirmationToken?: string; quote?: { totalInr: number } };
      refreshedToken = parsed.confirmationToken ?? '';
      return {
        content: `2 × ${chennaiVeg.name} total ₹${parsed.quote?.totalInr}. Proceed with order?`,
        toolCalls: [],
      };
    };

    const t2 = await request(apiServer)
      .post('/api/agent/chat')
      .set('Cookie', userCookie)
      .set('X-CSRF-Token', userCsrf)
      .send({ sessionId, message: 'Rendu plate aakku, bill kaattu' });

    expect(t2.status).toBe(200);
    expect(refreshedToken).not.toBe('');
    expect(refreshedToken).not.toBe(token);
    expect(t2.body.cart.items[0].quantity).toBe(2);

    // Turn 3: Explicit Tamil confirmation "ஆம் ஆர்டர் செய்"
    behavior = (messages) => {
      const last = messages[messages.length - 1]!;
      if (last.role === 'user') {
        return {
          content: '',
          toolCalls: [
            {
              id: 'm3_conf',
              name: 'confirm_order',
              arguments: {
                confirmation_token: refreshedToken,
                idempotency_key: 'tamil-multi-order-0001',
              },
            },
          ],
        };
      }
      return { content: 'நன்றி! உங்கள் ஆர்டர் உறுதி செய்யப்பட்டது.', toolCalls: [] };
    };

    const t3 = await request(apiServer)
      .post('/api/agent/chat')
      .set('Cookie', userCookie)
      .set('X-CSRF-Token', userCsrf)
      .send({ sessionId, message: 'ஆம் ஆர்டர் செய்' });

    expect(t3.status).toBe(200);
    expect(t3.body.order).not.toBeNull();
    expect(t3.body.order.status).toBe('PLACED');
    expect(t3.body.order.totalInr).toBe(chennaiVeg.price * 2);
  });

  it('handles ambiguous inputs, unknown hallucinated MCP tools, and malformed requests safely', async () => {
    // 1. Ambiguous Tanglish request asks clarifying question with zero side effects
    behavior = () => ({
      content:
        'நீங்கள் எந்த நகரத்தில் (எ.கா. Chennai/Bengaluru), என்ன வகை உணவு மற்றும் பட்ஜெட் வேண்டும் என்று சொல்லுங்கள்?',
      toolCalls: [],
    });

    const ambig = await request(apiServer)
      .post('/api/agent/chat')
      .set('Cookie', userCookie)
      .set('X-CSRF-Token', userCsrf)
      .send({ message: 'enaku ethachu nalla sapadu venum' });
    expect(ambig.status).toBe(200);
    expect(ambig.body.clarifyingQuestionAsked).toBe(true);
    expect(ambig.body.order).toBeNull();

    // 2. Hallucinated/unregistered tool call is blocked cleanly instead of crashing
    behavior = (messages) => {
      const last = messages[messages.length - 1]!;
      if (last.role === 'user') {
        return {
          content: '',
          toolCalls: [
            {
              id: 'bad_tool_1',
              name: 'hallucinated_delete_database',
              arguments: { all: true },
            },
          ],
        };
      }
      return { content: 'Only verified registered MCP commerce tools can be used.', toolCalls: [] };
    };

    const hallucinated = await request(apiServer)
      .post('/api/agent/chat')
      .set('Cookie', userCookie)
      .set('X-CSRF-Token', userCsrf)
      .send({ message: 'try biryani under 300' });

    expect(hallucinated.status).toBe(200);
    expect(hallucinated.body.safetyWarnings.some((w: string) => w.includes('not a registered'))).toBe(true);
    expect(hallucinated.body.toolTrace[0].isError).toBe(true);

    // 3. Malformed chat payload fails validation with 400 (never 200)
    const malformed = await request(apiServer)
      .post('/api/agent/chat')
      .set('Cookie', userCookie)
      .set('X-CSRF-Token', userCsrf)
      .send({ message: '   ' });
    expect(malformed.status).toBe(400);
    expect(malformed.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('supports Hindi and Hinglish confirmation/rejection gates and multilingual dish query normalization', () => {
    // Hindi & Hinglish confirmations vs rejections
    expect(isExplicitConfirmationMessage('हाँ ऑर्डर करो')).toBe(true);
    expect(isExplicitConfirmationMessage('ठीक है, कन्फर्म')).toBe(true);
    expect(isExplicitConfirmationMessage('haan confirm karo')).toBe(true);
    expect(isExplicitConfirmationMessage('theek hai order kar do')).toBe(true);
    expect(isExplicitConfirmationMessage('nahi cancel karo')).toBe(false);
    expect(isExplicitConfirmationMessage('haan but nahi, ruk jao')).toBe(false);
    expect(isExplicitConfirmationMessage('मत करो रद्द करो')).toBe(false);

    // Multilingual dish query normalization (Tamil, Tanglish, Hindi, Hinglish, typos)
    expect(
      normalizeMultilingualDishQuery({ q: 'veg biriyanai', limit: 10, offset: 0 }),
    ).toMatchObject({ q: 'biryani', diet: 'veg' });
    expect(
      normalizeMultilingualDishQuery({ q: 'பிரியாணி', limit: 10, offset: 0 }),
    ).toMatchObject({ q: 'biryani' });
    expect(
      normalizeMultilingualDishQuery({ q: 'बिरयानी', limit: 10, offset: 0 }),
    ).toMatchObject({ q: 'biryani' });
    expect(
      normalizeMultilingualDishQuery({ q: 'jain thosai', limit: 10, offset: 0 }),
    ).toMatchObject({ q: 'dosa', diet: 'jain' });
    expect(
      normalizeMultilingualDishQuery({ q: 'shakahari panner', limit: 10, offset: 0 }),
    ).toMatchObject({ q: 'paneer', diet: 'veg' });
    // Never relax a stricter jain filter down to veg
    expect(
      normalizeMultilingualDishQuery({ q: 'veg biriyanai', diet: 'jain', limit: 10, offset: 0 }),
    ).toMatchObject({ q: 'biryani', diet: 'jain' });
    // Real dataset lookup: Chennai veg biriyanai must return matching Veg Dum Biryani / Paneer Biryani dishes
    expect(
      Array.from(repo.dishes.values()).filter((d) => {
        const r = repo.restaurants.get(d.restaurantId)!;
        return r.city === 'Chennai' && d.vegType === 'veg' && d.name.toLowerCase().includes('biryani');
      }).length,
    ).toBeGreaterThan(0);
  });
});
