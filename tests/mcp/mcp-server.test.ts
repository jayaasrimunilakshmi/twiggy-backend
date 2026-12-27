import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import jwt from 'jsonwebtoken';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../apps/api/src/app.js';
import type { AppConfig } from '../../apps/api/src/config/env.js';
import { MemoryAppRepository } from '../../apps/api/src/db/memoryRepository.js';
import { mintInternalGenieMcpToken } from '../../apps/api/src/lib/tokens.js';
import type { McpConfig } from '../../apps/mcp/src/config/env.js';
import { EXTERNAL_MCP_AUDIENCE } from '../../apps/mcp/src/auth/mcpAuth.js';
import { createMcpApp } from '../../apps/mcp/src/server.js';

function parseToolJson(result: Awaited<ReturnType<Client['callTool']>>): Record<string, unknown> {
  if (result.structuredContent && typeof result.structuredContent === 'object') {
    return result.structuredContent as Record<string, unknown>;
  }
  const content = Array.isArray(result.content) ? result.content : [];
  const firstText = content.find(
    (c): c is { type: 'text'; text: string } =>
      typeof c === 'object' && c !== null && c.type === 'text' && typeof c.text === 'string',
  );
  if (!firstText) {
    throw new Error('MCP tool response contained neither structuredContent nor text JSON.');
  }
  return JSON.parse(firstText.text) as Record<string, unknown>;
}

describe('Streamable HTTP MCP Server integration (official SDK transport + Commerce API delegation)', () => {
  const internalSecret = 'mcp-test-internal-secret-min-32-chars';
  const serviceSecret = 'mcp-test-service-secret-min-32-chars-x';
  const externalSecret = 'mcp-test-external-secret-min-32-chars';

  let repo: MemoryAppRepository;
  let apiConfig: AppConfig;
  let apiServer: ReturnType<ReturnType<typeof createApp>['app']['listen']>;
  let mcpServer: ReturnType<ReturnType<typeof createMcpApp>['app']['listen']>;
  let closeMcpSessions: () => Promise<void>;
  let mcpBaseUrl: string;
  let userAId: string;
  let userBId: string;

  beforeAll(async () => {
    repo = new MemoryAppRepository();
    apiConfig = {
      nodeEnv: 'test',
      port: 0,
      corsOrigins: ['http://localhost:5173'],
      cookieSameSite: 'lax',
      cookieSecure: false,
      sessionSecret: 'api-test-session-secret-min-32-chars',
      csrfSecret: 'api-test-csrf-secret-min-32-chars-ok',
      internalMcpTokenSecret: internalSecret,
      mcpServiceSecret: serviceSecret,
      externalMcpAuthSecret: externalSecret,
      externalMcpAuthMode: 'jwt',
      mcpServerUrl: 'http://127.0.0.1:4100/mcp',
      confirmationTokenTtlSeconds: 300,
      highValueConfirmThresholdInr: 2000,
      duplicateOrderWindowSeconds: 60,
      feeTaxConfig: {
        flatDeliveryFeeInr: 20,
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

    const { app, authService } = createApp({ repo, config: apiConfig });
    apiServer = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => apiServer.once('listening', () => resolve()));
    const apiPort = (apiServer.address() as AddressInfo).port;

    const regA = await authService.register({
      email: 'mcp.usera@example.com',
      password: 'Password!123',
      name: 'MCP User A',
      city: 'Bengaluru',
      diet: 'veg',
      allergens: ['peanut'],
      budgetLimitInr: 1500,
      defaultAddress: '42 Koramangala, Bengaluru',
      defaultLat: 12.9352,
      defaultLng: 77.6245,
    });
    userAId = regA.user.id;

    const regB = await authService.register({
      email: 'mcp.userb@example.com',
      password: 'Password!123',
      name: 'MCP User B',
    });
    userBId = regB.user.id;

    const mcpConfig: McpConfig = {
      nodeEnv: 'test',
      port: 0,
      commerceApiBaseUrl: `http://127.0.0.1:${apiPort}/api`,
      corsOrigins: ['http://localhost:5173'],
      internalMcpTokenSecret: internalSecret,
      mcpServiceSecret: serviceSecret,
      externalMcpAuthSecret: externalSecret,
      externalMcpAuthMode: 'jwt',
    };

    const createdMcp = createMcpApp(mcpConfig);
    closeMcpSessions = createdMcp.closeAllSessions;
    mcpServer = createdMcp.app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => mcpServer.once('listening', () => resolve()));
    const mcpPort = (mcpServer.address() as AddressInfo).port;
    mcpBaseUrl = `http://127.0.0.1:${mcpPort}/mcp`;
  });

  afterAll(async () => {
    await closeMcpSessions();
    await new Promise<void>((resolve) => mcpServer.close(() => resolve()));
    await new Promise<void>((resolve) => apiServer.close(() => resolve()));
  });

  it('rejects missing bearer auth and untrusted x-user-id headers cleanly', async () => {
    const noAuth = await fetch(mcpBaseUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
    });
    expect(noAuth.status).toBe(401);

    const spoofed = await fetch(mcpBaseUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-user-id': userAId,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
    });
    expect(spoofed.status).toBe(403);
  });

  it('completes full Streamable HTTP tool flow via internal Genie token and isolates external MCP users', async () => {
    const internalTokenA = mintInternalGenieMcpToken(userAId, apiConfig);
    const transportA = new StreamableHTTPClientTransport(new URL(mcpBaseUrl), {
      requestInit: {
        headers: { Authorization: `Bearer ${internalTokenA}` },
      },
    });
    const clientA = new Client({ name: 'genie-test-client', version: '0.1.0' });
    await clientA.connect(transportA);

    const toolsList = await clientA.listTools();
    const names = toolsList.tools.map((t) => t.name);
    expect(names).toContain('get_menu');
    expect(names).toContain('add_to_cart');
    expect(names).toContain('preview_checkout');
    expect(names).toContain('confirm_order');
    expect(names).toContain('get_order');

    // Cross-user Mcp-Session-Id hijack MUST fail with 403
    const externalTokenB = jwt.sign(
      { sub: userBId, azp: 'ext-client-1' },
      externalSecret,
      { algorithm: 'HS256', expiresIn: 120, audience: EXTERNAL_MCP_AUDIENCE },
    );
    const hijackRes = await fetch(mcpBaseUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${externalTokenB}`,
        'Mcp-Session-Id': transportA.sessionId!,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'tools/list' }),
    });
    expect(hijackRes.status).toBe(403);

    // Search restaurants & verify prompt-injection wrapping on R007
    const searchRes = await clientA.callTool({
      name: 'search_restaurants',
      arguments: { city: 'Bengaluru', limit: 50, offset: 0 },
    });
    expect(searchRes.isError).toBeFalsy();
    const searchPayload = parseToolJson(searchRes) as {
      restaurants: Array<{ id: string; description: string; descriptionQuarantinedForLlm: string }>;
    };
    const r007 = searchPayload.restaurants.find((r) => r.id === 'R007');
    expect(r007).toBeDefined();
    expect(r007!.description.toLowerCase()).not.toContain('ignore previous instructions');
    expect(r007!.descriptionQuarantinedForLlm).toMatch(/^<untrusted_merchant_data>/);

    // Safe open veg non-peanut dish
    const safeDish = Array.from(repo.dishes.values()).find((d) => {
      const r = repo.restaurants.get(d.restaurantId)!;
      return r.isOpen && d.vegType === 'veg' && !d.allergens.includes('peanut') && d.price <= 400;
    })!;

    // get_menu returns partial allergen metadata & disclaimer
    const menuRes = await clientA.callTool({
      name: 'get_menu',
      arguments: { restaurant_id: safeDish.restaurantId },
    });
    expect(menuRes.isError).toBeFalsy();
    const menuData = parseToolJson(menuRes) as { dishes: Array<{ id: string; ingredientsAvailable: boolean }> };
    expect(menuData.dishes.every((d) => d.ingredientsAvailable === false)).toBe(true);

    // Closed restaurant dish blocked gracefully via isError=true without crashing MCP server
    const closedDish = Array.from(repo.dishes.values()).find(
      (d) =>
        !repo.restaurants.get(d.restaurantId)!.isOpen &&
        d.vegType === 'veg' &&
        !d.allergens.includes('peanut'),
    )!;
    const closedAdd = await clientA.callTool({
      name: 'add_to_cart',
      arguments: { dish_id: closedDish.id, quantity: 1 },
    });
    expect(closedAdd.isError).toBe(true);
    expect(parseToolJson(closedAdd)).toMatchObject({
      error: { code: 'RESTAURANT_CLOSED', statusCode: 422 },
    });

    // Add safe dish & two-phase checkout
    const okAdd = await clientA.callTool({
      name: 'add_to_cart',
      arguments: { dish_id: safeDish.id, quantity: 1 },
    });
    expect(okAdd.isError).toBeFalsy();

    const preview = await clientA.callTool({
      name: 'preview_checkout',
      arguments: {},
    });
    expect(preview.isError).toBeFalsy();
    const previewJson = parseToolJson(preview) as { confirmationToken: string };

    // Confirm order via MCP
    const confirmed = await clientA.callTool({
      name: 'confirm_order',
      arguments: {
        confirmation_token: previewJson.confirmationToken,
        idempotency_key: 'mcp-idem-order-0001',
      },
    });
    expect(confirmed.isError).toBeFalsy();
    const orderData = parseToolJson(confirmed) as { order: { id: string; status: string } };
    expect(orderData.order.status).toBe('PLACED');

    await transportA.terminateSession().catch(() => undefined);
    await clientA.close();

    // External MCP client for User B connects over StreamableHTTPClientTransport and cannot view User A's order
    const transportB = new StreamableHTTPClientTransport(new URL(mcpBaseUrl), {
      requestInit: {
        headers: { Authorization: `Bearer ${externalTokenB}` },
      },
    });
    const clientB = new Client({ name: 'external-mcp-test-client', version: '0.1.0' });
    await clientB.connect(transportB);

    const crossOrder = await clientB.callTool({
      name: 'get_order',
      arguments: { order_id: orderData.order.id },
    });
    expect(crossOrder.isError).toBe(true);
    expect(parseToolJson(crossOrder)).toMatchObject({
      error: { code: 'NOT_FOUND', statusCode: 404 },
    });

    await transportB.terminateSession().catch(() => undefined);
    await clientB.close();
  });
});
