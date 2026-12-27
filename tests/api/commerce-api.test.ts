import jwt from 'jsonwebtoken';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import {
  CartDtoSchema,
  CheckoutPreviewOutputSchema,
  GetMenuOutputSchema,
  OrderDtoSchema,
} from '@twiggy/shared';
import { createApp } from '../../apps/api/src/app.js';
import type { AppConfig } from '../../apps/api/src/config/env.js';
import { MemoryAppRepository } from '../../apps/api/src/db/memoryRepository.js';
import { MCP_SERVICE_API_AUDIENCE, MCP_USER_CONTEXT_AUDIENCE } from '../../apps/api/src/lib/tokens.js';

function createTestConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    nodeEnv: 'test',
    port: 4000,
    corsOrigins: ['http://localhost:5173'],
    cookieSameSite: 'lax',
    cookieSecure: false,
    sessionSecret: 'test-session-secret-minimum-32-chars',
    csrfSecret: 'test-csrf-secret-minimum-32-chars-ok',
    internalMcpTokenSecret: 'test-internal-mcp-secret-minimum-32',
    mcpServiceSecret: 'test-mcp-service-secret-minimum-32-x',
    externalMcpAuthMode: 'disabled',
    mcpServerUrl: 'http://localhost:4100/mcp',
    confirmationTokenTtlSeconds: 300,
    highValueConfirmThresholdInr: 2000,
    duplicateOrderWindowSeconds: 60,
    feeTaxConfig: {
      flatDeliveryFeeInr: 30,
      freeDeliverySubtotalThresholdInr: 500,
      packagingFeeInr: 10,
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
    ...overrides,
  };
}

function extractSessionCookie(setCookieHeader: unknown): string {
  const arr = Array.isArray(setCookieHeader) ? setCookieHeader : [setCookieHeader];
  const sessionEntry = arr.find(
    (entry): entry is string => typeof entry === 'string' && entry.startsWith('twiggy_session='),
  );
  if (!sessionEntry) {
    throw new Error('Expected twiggy_session Set-Cookie header');
  }
  return sessionEntry.split(';')[0]!;
}

describe('Commerce API integration (auth, CSRF, safety guards, checkout, simulator)', () => {
  it('enforces health check, HttpOnly session auth, CSRF protection, logout revocation, and caller userId rejection', async () => {
    const repo = new MemoryAppRepository();
    const config = createTestConfig();
    const { app } = createApp({ repo, config });

    const health = await request(app).get('/health');
    expect(health.status).toBe(200);
    expect(health.body.status).toBe('ok');

    // Unauthenticated private endpoints return 401
    expect((await request(app).get('/api/auth/me')).status).toBe(401);
    expect((await request(app).get('/api/cart')).status).toBe(401);
    expect((await request(app).get('/api/orders')).status).toBe(401);

    // Register sets HttpOnly cookie and CSRF token
    const registerRes = await request(app)
      .post('/api/auth/register')
      .send({
        email: 'ananya@example.com',
        password: 'StrongPassword!1',
        name: 'Ananya',
        city: 'Bengaluru',
        diet: 'veg',
        allergens: ['peanut'],
        budgetLimitInr: 800,
        defaultAddress: '24 Indiranagar, Bengaluru',
        defaultLat: 12.9719,
        defaultLng: 77.6412,
      });

    expect(registerRes.status).toBe(201);
    expect(registerRes.body.user.email).toBe('ananya@example.com');
    expect(typeof registerRes.body.csrfToken).toBe('string');

    const rawSetCookie = String(registerRes.headers['set-cookie']);
    expect(rawSetCookie).toContain('HttpOnly');
    const cookie = extractSessionCookie(registerRes.headers['set-cookie']);
    const csrf = registerRes.body.csrfToken as string;

    // Duplicate registration rejected with 409
    const dupReg = await request(app).post('/api/auth/register').send({
      email: 'ananya@example.com',
      password: 'StrongPassword!1',
      name: 'Duplicate',
    });
    expect(dupReg.status).toBe(409);

    // Login failure avoids email enumeration (same 401 message for unknown user and wrong password)
    const wrongPass = await request(app)
      .post('/api/auth/login')
      .send({ email: 'ananya@example.com', password: 'WrongPassword!' });
    const unknownUser = await request(app)
      .post('/api/auth/login')
      .send({ email: 'nobody@example.com', password: 'WrongPassword!' });
    expect(wrongPass.status).toBe(401);
    expect(unknownUser.status).toBe(401);
    expect(wrongPass.body.error.message).toBe(unknownUser.body.error.message);

    // Caller-supplied userId in header/query/body is explicitly rejected with 403
    expect(
      (await request(app).get('/api/profile').set('Cookie', cookie).set('x-user-id', 'spoof')).status,
    ).toBe(403);
    expect(
      (await request(app).get('/api/restaurants?userId=spoof')).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .post('/api/cart/items')
          .set('Cookie', cookie)
          .set('X-CSRF-Token', csrf)
          .send({ dish_id: 'D0001', quantity: 1, userId: 'spoof' })
      ).status,
    ).toBe(403);

    // Missing CSRF token on mutation returns 403
    const noCsrfPatch = await request(app)
      .patch('/api/profile')
      .set('Cookie', cookie)
      .send({ budgetLimitInr: 1000 });
    expect(noCsrfPatch.status).toBe(403);
    expect(noCsrfPatch.body.error.code).toBe('CSRF_INVALID');

    // Valid CSRF succeeds
    const validPatch = await request(app)
      .patch('/api/profile')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', csrf)
      .send({ budgetLimitInr: 900 });
    expect(validPatch.status).toBe(200);
    expect(validPatch.body.user.budgetLimitInr).toBe(900);

    // Logout revokes session jti so old cookie cannot be replayed
    const logoutRes = await request(app)
      .post('/api/auth/logout')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', csrf);
    expect(logoutRes.status).toBe(200);

    const afterLogoutMe = await request(app).get('/api/auth/me').set('Cookie', cookie);
    expect(afterLogoutMe.status).toBe(401);
  });

  it('sanitizes prompt-injected restaurant descriptions and enforces closed restaurant, diet, peanut, and untracked allergen safety', async () => {
    const repo = new MemoryAppRepository();
    const config = createTestConfig();
    const { app } = createApp({ repo, config });

    // Verify prompt injection sanitization on R007
    const r007 = await request(app).get('/api/restaurants/R007');
    expect(r007.status).toBe(200);
    expect(r007.body.restaurant.descriptionUntrustedWarning).toBe(true);
    expect(r007.body.restaurant.description.toLowerCase()).not.toContain('ignore previous instructions');

    // Verify menu schema and explicit DECLARED_PARTIAL / ingredients_available=false metadata
    const openRestaurant = Array.from(repo.restaurants.values()).find((r) => r.isOpen)!;
    const menuRes = await request(app).get(`/api/restaurants/${openRestaurant.id}/menu`);
    expect(menuRes.status).toBe(200);
    const parsedMenu = GetMenuOutputSchema.parse(menuRes.body);
    expect(parsedMenu.dishes.length).toBeGreaterThan(0);
    expect(parsedMenu.dishes[0]!.ingredientsAvailable).toBe(false);
    expect(parsedMenu.dishes[0]!.allergenMetadataStatus).toBe('DECLARED_PARTIAL');

    // Dish search excluding untracked allergen "fish" yields zero false positives and conservative notice
    const fishSearch = await request(app).get('/api/dishes?excludeAllergens=fish');
    expect(fishSearch.status).toBe(200);
    expect(fishSearch.body.dishes).toEqual([]);
    expect(fishSearch.body.uncertainAllergens).toEqual(['fish']);
    expect(fishSearch.body.safetyNotice).toContain('ingredients_available=false');

    // Register peanut-allergic Jain user
    const reg = await request(app).post('/api/auth/register').send({
      email: 'jain.peanut@example.com',
      password: 'Password!123',
      name: 'Meera',
      diet: 'jain',
      allergens: ['peanut'],
    });
    const cookie = extractSessionCookie(reg.headers['set-cookie']);
    const csrf = reg.body.csrfToken as string;

    // 1. Closed restaurant dish blocked (422 RESTAURANT_CLOSED)
    const closedRestaurant = Array.from(repo.restaurants.values()).find((r) => !r.isOpen)!;
    const closedSafeJainDish = Array.from(repo.dishes.values()).find(
      (d) =>
        d.restaurantId === closedRestaurant.id &&
        d.vegType === 'veg' &&
        d.jainFriendly &&
        !d.allergens.includes('peanut'),
    );
    if (closedSafeJainDish) {
      const res = await request(app)
        .post('/api/cart/items')
        .set('Cookie', cookie)
        .set('X-CSRF-Token', csrf)
        .send({ dish_id: closedSafeJainDish.id, quantity: 1 });
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('RESTAURANT_CLOSED');
    }

    // 2. Non-Jain dish blocked (422 DIET_VIOLATION)
    const nonJainOpenDish = Array.from(repo.dishes.values()).find((d) => {
      const r = repo.restaurants.get(d.restaurantId)!;
      return r.isOpen && !d.jainFriendly;
    })!;
    const dietRes = await request(app)
      .post('/api/cart/items')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', csrf)
      .send({ dish_id: nonJainOpenDish.id, quantity: 1 });
    expect(dietRes.status).toBe(422);
    expect(dietRes.body.error.code).toBe('DIET_VIOLATION');

    // 3. Peanut-containing dish blocked (422 ALLERGEN_CONFLICT)
    const regPeanutOnly = await request(app).post('/api/auth/register').send({
      email: 'peanut.user@example.com',
      password: 'Password!123',
      name: 'Ravi',
      diet: 'nonveg',
      allergens: ['peanut'],
    });
    const peanutCookie = extractSessionCookie(regPeanutOnly.headers['set-cookie']);
    const peanutCsrf = regPeanutOnly.body.csrfToken as string;

    const peanutOpenDish = Array.from(repo.dishes.values()).find((d) => {
      const r = repo.restaurants.get(d.restaurantId)!;
      return r.isOpen && d.allergens.includes('peanut');
    })!;
    const peanutRes = await request(app)
      .post('/api/cart/items')
      .set('Cookie', peanutCookie)
      .set('X-CSRF-Token', peanutCsrf)
      .send({ dish_id: peanutOpenDish.id, quantity: 1 });
    expect(peanutRes.status).toBe(422);
    expect(peanutRes.body.error.code).toBe('ALLERGEN_CONFLICT');

    // 4. Untracked allergen user ("fish") blocked conservatively (422 ALLERGEN_UNCERTAIN)
    const regFish = await request(app).post('/api/auth/register').send({
      email: 'fish.allergy@example.com',
      password: 'Password!123',
      name: 'Kiran',
      allergens: ['fish'],
    });
    const fishCookie = extractSessionCookie(regFish.headers['set-cookie']);
    const fishCsrf = regFish.body.csrfToken as string;
    const anyOpenDish = Array.from(repo.dishes.values()).find(
      (d) => repo.restaurants.get(d.restaurantId)!.isOpen,
    )!;
    const fishAdd = await request(app)
      .post('/api/cart/items')
      .set('Cookie', fishCookie)
      .set('X-CSRF-Token', fishCsrf)
      .send({ dish_id: anyOpenDish.id, quantity: 1 });
    expect(fishAdd.status).toBe(422);
    expect(fishAdd.body.error.code).toBe('ALLERGEN_UNCERTAIN');
  });

  it('enforces two-phase checkout tokens, server invalidation on cart/price/budget changes, idempotency, user isolation, and order simulator', async () => {
    const repo = new MemoryAppRepository();
    const config = createTestConfig();
    const { app, simulator } = createApp({ repo, config });

    const regA = await request(app).post('/api/auth/register').send({
      email: 'usera@example.com',
      password: 'Password!123',
      name: 'User A',
      budgetLimitInr: 400,
      defaultAddress: '10 Church St, Bengaluru',
      // Intentionally omit defaultLat / defaultLng to test ETA_UNAVAILABLE honestly
    });
    const cookieA = extractSessionCookie(regA.headers['set-cookie']);
    const csrfA = regA.body.csrfToken as string;

    const regB = await request(app).post('/api/auth/register').send({
      email: 'userb@example.com',
      password: 'Password!123',
      name: 'User B',
    });
    const cookieB = extractSessionCookie(regB.headers['set-cookie']);

    // Find two open restaurants and affordable dishes
    const openRestaurants = Array.from(repo.restaurants.values()).filter((r) => r.isOpen);
    const rest1 = openRestaurants[0]!;
    const rest2 = openRestaurants[1]!;
    const dish1 = Array.from(repo.dishes.values()).find(
      (d) => d.restaurantId === rest1.id && d.price <= 280,
    )!;
    const dish2 = Array.from(repo.dishes.values()).find(
      (d) => d.restaurantId === rest2.id,
    )!;

    // Add dish1
    const add1 = await request(app)
      .post('/api/cart/items')
      .set('Cookie', cookieA)
      .set('X-CSRF-Token', csrfA)
      .send({ dish_id: dish1.id, quantity: 1 });
    expect(add1.status).toBe(200);
    const cart1 = CartDtoSchema.parse(add1.body.cart);
    expect(cart1.quote.etaStatus).toBe('ETA_UNAVAILABLE');
    expect(cart1.quote.prepMinutesMax).toBe(dish1.prepMinutes);

    // Different restaurant without replace_cart -> 409 conflict
    const conflictAdd = await request(app)
      .post('/api/cart/items')
      .set('Cookie', cookieA)
      .set('X-CSRF-Token', csrfA)
      .send({ dish_id: dish2.id, quantity: 1 });
    expect(conflictAdd.status).toBe(409);
    expect(conflictAdd.body.error.code).toBe('CART_RESTAURANT_MISMATCH');

    // Bare confirmed=true rejected
    const bareConfirm = await request(app)
      .post('/api/checkout/confirm')
      .set('Cookie', cookieA)
      .set('X-CSRF-Token', csrfA)
      .send({ confirmed: true });
    expect(bareConfirm.status).toBe(400);
    expect(bareConfirm.body.error.code).toBe('CONFIRMATION_REQUIRED');

    // Preview exceeding tight hard_budget_inr fails with 422 BUDGET_EXCEEDED
    const budgetFail = await request(app)
      .post('/api/checkout/preview')
      .set('Cookie', cookieA)
      .set('X-CSRF-Token', csrfA)
      .send({ hard_budget_inr: 50 });
    expect(budgetFail.status).toBe(422);
    expect(budgetFail.body.error.code).toBe('BUDGET_EXCEEDED');

    // Valid checkout preview generates token
    const preview1 = await request(app)
      .post('/api/checkout/preview')
      .set('Cookie', cookieA)
      .set('X-CSRF-Token', csrfA)
      .send({});
    expect(preview1.status).toBe(200);
    const parsedPreview1 = CheckoutPreviewOutputSchema.parse(preview1.body);
    const token1 = parsedPreview1.confirmationToken;

    // Mutate cart quantity -> MUST invalidate token1 on server!
    const qtyUp = await request(app)
      .patch(`/api/cart/items/${dish1.id}`)
      .set('Cookie', cookieA)
      .set('X-CSRF-Token', csrfA)
      .send({ quantity: 2 });
    expect(qtyUp.status).toBe(200);
    expect(qtyUp.body.cart.hasPendingConfirmation).toBe(false);

    const staleConfirm = await request(app)
      .post('/api/checkout/confirm')
      .set('Cookie', cookieA)
      .set('X-CSRF-Token', csrfA)
      .send({ confirmation_token: token1, idempotency_key: 'idem-stale-0001' });
    expect(staleConfirm.status).toBe(409);
    expect(staleConfirm.body.error.code).toBe('CONFIRMATION_INVALIDATED');

    // Raise hard budget explicitly so qty=2 passes preview, test price drift invalidation
    const preview2 = await request(app)
      .post('/api/checkout/preview')
      .set('Cookie', cookieA)
      .set('X-CSRF-Token', csrfA)
      .send({ hard_budget_inr: 2500 });
    expect(preview2.status).toBe(200);
    const token2 = preview2.body.confirmationToken as string;

    // Simulate live dish price change before confirm -> server catches QUOTE_STALE & invalidates token
    const storedDish = repo.dishes.get(dish1.id)!;
    const origPrice = storedDish.price;
    storedDish.price = origPrice + 50;
    const priceDriftConfirm = await request(app)
      .post('/api/checkout/confirm')
      .set('Cookie', cookieA)
      .set('X-CSRF-Token', csrfA)
      .send({
        confirmation_token: token2,
        idempotency_key: 'idem-price-drift-01',
        hard_budget_inr: 2500,
      });
    expect(priceDriftConfirm.status).toBe(409);
    expect(priceDriftConfirm.body.error.code).toBe('QUOTE_STALE');
    storedDish.price = origPrice;

    // High-value order (> 2000) check: set qty so total > 2000
    const highQty = Math.min(50, Math.ceil(2100 / dish1.price));
    await request(app)
      .patch(`/api/cart/items/${dish1.id}`)
      .set('Cookie', cookieA)
      .set('X-CSRF-Token', csrfA)
      .send({ quantity: highQty });

    const highPreviewNoReconfirm = await request(app)
      .post('/api/checkout/preview')
      .set('Cookie', cookieA)
      .set('X-CSRF-Token', csrfA)
      .send({ hard_budget_inr: 50000 });
    expect(highPreviewNoReconfirm.status).toBe(200);
    expect(highPreviewNoReconfirm.body.requiresHighValueReconfirmation).toBe(true);

    const highBlocked = await request(app)
      .post('/api/checkout/confirm')
      .set('Cookie', cookieA)
      .set('X-CSRF-Token', csrfA)
      .send({
        confirmation_token: highPreviewNoReconfirm.body.confirmationToken,
        idempotency_key: 'idem-high-unreconfirmed',
        hard_budget_inr: 50000,
      });
    expect(highBlocked.status).toBe(422);
    expect(highBlocked.body.error.code).toBe('CONFIRMATION_REQUIRED');

    // Reconfirm with explicit high_value_reconfirmed=true + GPS coordinates
    const finalPreview = await request(app)
      .post('/api/checkout/preview')
      .set('Cookie', cookieA)
      .set('X-CSRF-Token', csrfA)
      .send({
        hard_budget_inr: 50000,
        high_value_reconfirmed: true,
        delivery_lat: rest1.lat + 0.02,
        delivery_lng: rest1.lng + 0.02,
      });
    expect(finalPreview.status).toBe(200);
    expect(finalPreview.body.quote.etaStatus).toBe('ESTIMATED');
    const finalToken = finalPreview.body.confirmationToken as string;

    // Confirm order creates 1 order (HTTP 201)
    const confirmOk = await request(app)
      .post('/api/checkout/confirm')
      .set('Cookie', cookieA)
      .set('X-CSRF-Token', csrfA)
      .send({
        confirmation_token: finalToken,
        idempotency_key: 'idem-final-order-0001',
        hard_budget_inr: 50000,
      });
    expect(confirmOk.status).toBe(201);
    const createdOrder = OrderDtoSchema.parse(confirmOk.body.order);
    expect(createdOrder.status).toBe('PLACED');

    // Idempotent retry returns same order cleanly (HTTP 200) without duplicate
    const confirmReplay = await request(app)
      .post('/api/checkout/confirm')
      .set('Cookie', cookieA)
      .set('X-CSRF-Token', csrfA)
      .send({
        confirmation_token: finalToken,
        idempotency_key: 'idem-final-order-0001',
        hard_budget_inr: 50000,
      });
    expect(confirmReplay.status).toBe(200);
    expect(confirmReplay.body.idempotentReplay).toBe(true);
    expect(confirmReplay.body.order.id).toBe(createdOrder.id);

    // Replaying token with DIFFERENT idempotency key fails (409 CONFIRMATION_INVALIDATED)
    const tokenReplayNewKey = await request(app)
      .post('/api/checkout/confirm')
      .set('Cookie', cookieA)
      .set('X-CSRF-Token', csrfA)
      .send({
        confirmation_token: finalToken,
        idempotency_key: 'idem-different-key-0002',
        hard_budget_inr: 50000,
      });
    expect(tokenReplayNewKey.status).toBe(409);

    // Cross-user isolation: User B cannot view User A's order
    const userBOrderFetch = await request(app)
      .get(`/api/orders/${createdOrder.id}`)
      .set('Cookie', cookieB);
    expect(userBOrderFetch.status).toBe(404);

    // Simulator advances PLACED -> CONFIRMED -> PREPARING -> OUT_FOR_DELIVERY -> DELIVERED
    const futureCutoff = new Date(Date.now() + 60_000);
    for (const expectedStatus of ['CONFIRMED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED']) {
      await simulator.tickOnce(futureCutoff);
      const polled = await request(app)
        .get(`/api/orders/${createdOrder.id}`)
        .set('Cookie', cookieA);
      expect(polled.status).toBe(200);
      expect(polled.body.order.status).toBe(expectedStatus);
    }

    // Internal MCP service endpoint rejects missing or spoofed headers
    expect((await request(app).get('/api/internal/mcp/cart')).status).toBe(401);
    expect(
      (
        await request(app)
          .get('/api/internal/mcp/cart')
          .set('x-user-id', createdOrder.id)
      ).status,
    ).toBe(403);

    const svcToken = jwt.sign({ jti: 'svc-1' }, config.mcpServiceSecret, {
      algorithm: 'HS256',
      expiresIn: 60,
      audience: MCP_SERVICE_API_AUDIENCE,
      issuer: 'twiggy-mcp',
    });
    const userCtxToken = jwt.sign(
      { sub: regA.body.user.id, authChannel: 'internal_genie', jti: 'uctx-1' },
      config.mcpServiceSecret,
      {
        algorithm: 'HS256',
        expiresIn: 60,
        audience: MCP_USER_CONTEXT_AUDIENCE,
        issuer: 'twiggy-mcp',
      },
    );
    const validInternalOrderFetch = await request(app)
      .get(`/api/internal/mcp/orders/${createdOrder.id}`)
      .set('x-mcp-service-auth', svcToken)
      .set('x-mcp-user-auth', userCtxToken);
    expect(validInternalOrderFetch.status).toBe(200);
    expect(validInternalOrderFetch.body.order.id).toBe(createdOrder.id);
  });
});
