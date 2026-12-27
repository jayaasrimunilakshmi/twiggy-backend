import { existsSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../apps/api/src/app.js';
import { loadAppConfig, type AppConfig } from '../../apps/api/src/config/env.js';
import { createPrismaClient } from '../../apps/api/src/db/prisma.js';
import { PrismaAppRepository } from '../../apps/api/src/db/prismaRepository.js';
import { loadAndValidateDataset } from '../../apps/api/src/db/seedData.js';
import { mintInternalGenieMcpToken } from '../../apps/api/src/lib/tokens.js';
import type { McpConfig } from '../../apps/mcp/src/config/env.js';
import { createMcpApp } from '../../apps/mcp/src/server.js';

const hasConfiguredEnv =
  existsSync(resolve(process.cwd(), 'apps/api/.env')) ||
  existsSync(resolve(process.cwd(), '.env')) ||
  Boolean(process.env.DATABASE_URL);

function extractCookie(setCookie: unknown): string {
  const arr = Array.isArray(setCookie) ? setCookie : [setCookie];
  const sessionEntry = arr.find(
    (entry): entry is string => typeof entry === 'string' && entry.startsWith('twiggy_session='),
  );
  if (!sessionEntry) throw new Error('Expected twiggy_session cookie');
  return sessionEntry.split(';')[0]!;
}

function parseMcpToolJson(result: Awaited<ReturnType<Client['callTool']>>): Record<string, unknown> {
  if (result.structuredContent && typeof result.structuredContent === 'object') {
    return result.structuredContent as Record<string, unknown>;
  }
  const content = Array.isArray(result.content) ? result.content : [];
  const firstText = content.find(
    (c): c is { type: 'text'; text: string } =>
      typeof c === 'object' && c !== null && c.type === 'text' && typeof c.text === 'string',
  );
  if (!firstText) throw new Error('Empty MCP tool result');
  return JSON.parse(firstText.text) as Record<string, unknown>;
}

describe.skipIf(!hasConfiguredEnv)(
  'PostgreSQL + Prisma 7 live database, API, and Streamable HTTP MCP integration',
  () => {
    let config: AppConfig;
    let prisma: ReturnType<typeof createPrismaClient>['prisma'];
    let pool: ReturnType<typeof createPrismaClient>['pool'];
    let repo: PrismaAppRepository;
    const createdUserIds: string[] = [];

    beforeAll(() => {
      config = loadAppConfig();
      const client = createPrismaClient();
      prisma = client.prisma;
      pool = client.pool;
      repo = new PrismaAppRepository(prisma);
    });

    afterAll(async () => {
      if (createdUserIds.length > 0) {
        // Delete test orders first (User has onDelete: Restrict on orders) then users (cascades carts/items)
        await prisma.order.deleteMany({ where: { userId: { in: createdUserIds } } });
        await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
      }
      await prisma.$disconnect();
      await pool.end();
    });

    it('verifies all 120 restaurant IDs and 3,000 dish IDs and relations match the source dataset verbatim', async () => {
      const source = loadAndValidateDataset();

      const [dbRestaurants, dbDishes, closedDishCount, partialAllergenCount] = await Promise.all([
        prisma.restaurant.findMany({ select: { id: true, isOpen: true } }),
        prisma.dish.findMany({
          select: {
            id: true,
            restaurantId: true,
            ingredientsAvailable: true,
            allergenMetadataStatus: true,
          },
        }),
        prisma.dish.count({ where: { restaurant: { isOpen: false } } }),
        prisma.dish.count({
          where: { ingredientsAvailable: false, allergenMetadataStatus: 'DECLARED_PARTIAL' },
        }),
      ]);

      expect(dbRestaurants.length).toBe(120);
      expect(dbDishes.length).toBe(3000);
      expect(closedDishCount).toBe(source.report.closedRestaurantDishCount);
      expect(partialAllergenCount).toBe(3000);

      const dbRestIds = new Set(dbRestaurants.map((r) => r.id));
      for (const sr of source.restaurants) {
        expect(dbRestIds.has(sr.id)).toBe(true);
      }

      const dbDishMap = new Map(dbDishes.map((d) => [d.id, d.restaurantId]));
      expect(dbDishMap.size).toBe(3000);
      for (const sd of source.dishes) {
        expect(dbDishMap.get(sd.id)).toBe(sd.restaurantId);
      }
    });

    it('enforces partial unique active-cart constraint and full API + MCP + PostgreSQL ordering flow', async () => {
      const { app } = createApp({ repo, config });
      const apiServer = app.listen(0, '127.0.0.1');
      await new Promise<void>((resolveReady) => apiServer.once('listening', () => resolveReady()));
      const apiPort = (apiServer.address() as AddressInfo).port;

      const mcpConfig: McpConfig = {
        nodeEnv: 'test',
        port: 0,
        commerceApiBaseUrl: `http://127.0.0.1:${apiPort}/api`,
        corsOrigins: config.corsOrigins,
        internalMcpTokenSecret: config.internalMcpTokenSecret,
        mcpServiceSecret: config.mcpServiceSecret,
        externalMcpAuthMode: config.externalMcpAuthMode,
        ...(config.externalMcpAuthSecret
          ? { externalMcpAuthSecret: config.externalMcpAuthSecret }
          : {}),
      };
      const mcpCreated = createMcpApp(mcpConfig);
      const mcpServer = mcpCreated.app.listen(0, '127.0.0.1');
      await new Promise<void>((resolveReady) => mcpServer.once('listening', () => resolveReady()));
      const mcpPort = (mcpServer.address() as AddressInfo).port;

      try {
        const health = await request(app).get('/health');
        expect(health.status).toBe(200);
        expect(health.body.database).toBe('connected');

        const suffix = `${Date.now()}-${Math.floor(Math.random() * 10000)}`;
        const regA = await request(app).post('/api/auth/register').send({
          email: `pg.integ.a.${suffix}@example.com`,
          password: 'PgPassword!123',
          name: 'PG User A',
          city: 'Bengaluru',
          diet: 'veg',
          allergens: ['peanut'],
          budgetLimitInr: 1200,
          defaultAddress: '24 Indiranagar, Bengaluru',
          defaultLat: 12.9719,
          defaultLng: 77.6412,
        });
        expect(regA.status).toBe(201);
        const userAId = regA.body.user.id as string;
        createdUserIds.push(userAId);
        const cookieA = extractCookie(regA.headers['set-cookie']);
        const csrfA = regA.body.csrfToken as string;

        const regB = await request(app).post('/api/auth/register').send({
          email: `pg.integ.b.${suffix}@example.com`,
          password: 'PgPassword!123',
          name: 'PG User B',
        });
        expect(regB.status).toBe(201);
        const userBId = regB.body.user.id as string;
        createdUserIds.push(userBId);
        const cookieB = extractCookie(regB.headers['set-cookie']);

        // Partial unique index check: User A can only have one ACTIVE cart in PostgreSQL
        await request(app).get('/api/cart').set('Cookie', cookieA);
        await expect(
          prisma.cart.create({
            data: { userId: userAId, status: 'ACTIVE' },
          }),
        ).rejects.toThrow();

        // Real Streamable HTTP MCP client acting as User A against real PostgreSQL
        const tokenA = mintInternalGenieMcpToken(userAId, config);
        const transportA = new StreamableHTTPClientTransport(
          new URL(`http://127.0.0.1:${mcpPort}/mcp`),
          { requestInit: { headers: { Authorization: `Bearer ${tokenA}` } } },
        );
        const clientA = new Client({ name: 'pg-mcp-e2e-client', version: '0.1.0' });
        await clientA.connect(transportA);

        const safeDish = await prisma.dish.findFirst({
          where: {
            vegType: 'veg',
            price: { lte: 400 },
            NOT: { allergens: { hasSome: ['peanut'] } },
            restaurant: { isOpen: true, city: 'Bengaluru' },
          },
          orderBy: { id: 'asc' },
        });
        expect(safeDish).not.toBeNull();

        const closedDish = await prisma.dish.findFirst({
          where: {
            vegType: 'veg',
            NOT: { allergens: { hasSome: ['peanut'] } },
            restaurant: { isOpen: false },
          },
          orderBy: { id: 'asc' },
        });
        if (closedDish) {
          const closedRes = await clientA.callTool({
            name: 'add_to_cart',
            arguments: { dish_id: closedDish.id, quantity: 1 },
          });
          expect(closedRes.isError).toBe(true);
          expect(parseMcpToolJson(closedRes)).toMatchObject({
            error: { code: 'RESTAURANT_CLOSED' },
          });
        }

        // Add item via MCP -> verify persisted in PostgreSQL
        const added = await clientA.callTool({
          name: 'add_to_cart',
          arguments: { dish_id: safeDish!.id, quantity: 1 },
        });
        expect(added.isError).toBeFalsy();

        const preview1 = await clientA.callTool({
          name: 'preview_checkout',
          arguments: {},
        });
        expect(preview1.isError).toBeFalsy();
        const token1 = (parseMcpToolJson(preview1) as { confirmationToken: string })
          .confirmationToken;

        // Mutating cart quantity invalidates confirmation token inside PostgreSQL
        await clientA.callTool({
          name: 'update_cart_item',
          arguments: { dish_id: safeDish!.id, quantity: 2 },
        });
        const staleConfirm = await clientA.callTool({
          name: 'confirm_order',
          arguments: {
            confirmation_token: token1,
            idempotency_key: `pg-stale-${suffix}`,
          },
        });
        expect(staleConfirm.isError).toBe(true);
        expect(parseMcpToolJson(staleConfirm)).toMatchObject({
          error: { code: 'CONFIRMATION_INVALIDATED' },
        });

        // Fresh preview + confirm order -> idempotent replay -> order retrieval -> user isolation
        const preview2 = await clientA.callTool({
          name: 'preview_checkout',
          arguments: {},
        });
        const token2 = (parseMcpToolJson(preview2) as { confirmationToken: string })
          .confirmationToken;

        const idemKey = `pg-order-${suffix}`;
        const confirm1 = await clientA.callTool({
          name: 'confirm_order',
          arguments: { confirmation_token: token2, idempotency_key: idemKey },
        });
        expect(confirm1.isError).toBeFalsy();
        const order1 = (parseMcpToolJson(confirm1) as { order: { id: string; status: string } }).order;
        expect(order1.status).toBe('PLACED');

        const confirm2 = await clientA.callTool({
          name: 'confirm_order',
          arguments: { confirmation_token: token2, idempotency_key: idemKey },
        });
        expect(confirm2.isError).toBeFalsy();
        const replayPayload = parseMcpToolJson(confirm2) as {
          order: { id: string };
          idempotentReplay: boolean;
        };
        expect(replayPayload.idempotentReplay).toBe(true);
        expect(replayPayload.order.id).toBe(order1.id);

        const pgOrdersForUserA = await prisma.order.count({ where: { userId: userAId } });
        expect(pgOrdersForUserA).toBe(1);

        // Order retrieval via REST API as User A succeeds, while User B fails with 404
        const getA = await request(app)
          .get(`/api/orders/${order1.id}`)
          .set('Cookie', cookieA);
        expect(getA.status).toBe(200);
        expect(getA.body.order.id).toBe(order1.id);

        const getB = await request(app)
          .get(`/api/orders/${order1.id}`)
          .set('Cookie', cookieB);
        expect(getB.status).toBe(404);

        // CSRF guard on real PostgreSQL session
        const missingCsrf = await request(app)
          .post('/api/cart/abandon')
          .set('Cookie', cookieA)
          .send({});
        expect(missingCsrf.status).toBe(403);

        // User A can cleanly create a new ACTIVE cart after CHECKED_OUT (partial index preserves history)
        const nextCartRes = await request(app)
          .post('/api/cart/items')
          .set('Cookie', cookieA)
          .set('X-CSRF-Token', csrfA)
          .send({ dish_id: safeDish!.id, quantity: 1 });
        expect(nextCartRes.status).toBe(200);

        const cartStatuses = await prisma.cart.findMany({
          where: { userId: userAId },
          select: { status: true },
        });
        expect(cartStatuses.map((c) => c.status).sort()).toEqual(['ACTIVE', 'CHECKED_OUT']);

        await transportA.terminateSession().catch(() => undefined);
        await clientA.close();
      } finally {
        await mcpCreated.closeAllSessions();
        await new Promise<void>((resolveDone) => mcpServer.close(() => resolveDone()));
        await new Promise<void>((resolveDone) => apiServer.close(() => resolveDone()));
      }
    });
  },
);
