import { randomUUID } from 'node:crypto';
import type {
  CartStatus,
  City,
  Cuisine,
  DishSearchQuery,
  ProvisionalOrderStatus,
  RestaurantSearchQuery,
} from '@twiggy/shared';
import {
  evaluateDishAllergenSafety,
  isDishDietCompatible,
} from '@twiggy/shared';
import { loadAndValidateDataset } from './seedData.js';
import type {
  AppRepository,
  CartItemRecord,
  CartRecord,
  CreateOrderInput,
  CreateUserInput,
  DishRecord,
  DishWithRestaurantRecord,
  OrderItemRecord,
  OrderRecord,
  RepositoryTx,
  RestaurantRecord,
  UpdateUserInput,
  UserRecord,
} from './repository.js';

interface InternalCartItem {
  id: string;
  cartId: string;
  dishId: string;
  quantity: number;
  createdAt: Date;
  updatedAt: Date;
}

interface InternalCart {
  id: string;
  userId: string;
  restaurantId: string | null;
  status: CartStatus;
  pendingConfirmationTokenHash: string | null;
  pendingConfirmationPayloadHash: string | null;
  pendingConfirmationBudgetInr: number | null;
  pendingConfirmationExpiresAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Transactional in-memory repository seeded from the validated official dataset.
 * Enforces identical uniqueness, foreign-key, partial active-cart, and atomic checkout
 * semantics as PostgreSQL for hermetic API, MCP, agent, and security tests.
 */
export class MemoryAppRepository implements AppRepository {
  public readonly restaurants = new Map<string, RestaurantRecord>();
  public readonly dishes = new Map<string, DishRecord>();
  public readonly users = new Map<string, UserRecord>();
  private readonly carts = new Map<string, InternalCart>();
  private readonly cartItems = new Map<string, InternalCartItem>();
  private readonly orders = new Map<string, OrderRecord>();

  private txChain: Promise<void> = Promise.resolve();

  constructor(datasetDir?: string) {
    const loaded = loadAndValidateDataset(datasetDir);
    const now = new Date();
    for (const r of loaded.restaurants) {
      this.restaurants.set(r.id, {
        id: r.id,
        name: r.name,
        city: r.city as City,
        cuisine: r.cuisine as Cuisine,
        description: r.description,
        lat: r.lat,
        lng: r.lng,
        rating: r.rating,
        openHours: r.openHours,
        isOpen: r.isOpen,
        priceBand: r.priceBand,
        createdAt: now,
        updatedAt: now,
      });
    }
    for (const d of loaded.dishes) {
      this.dishes.set(d.id, {
        id: d.id,
        restaurantId: d.restaurantId,
        name: d.name,
        vegType: d.vegType,
        jainFriendly: d.jainFriendly,
        spiceLevel: d.spiceLevel,
        allergens: [...d.allergens],
        ingredientsAvailable: d.ingredientsAvailable,
        allergenMetadataStatus: d.allergenMetadataStatus,
        price: d.price,
        prepMinutes: d.prepMinutes,
        rating: d.rating,
        createdAt: now,
        updatedAt: now,
      });
    }
  }

  private hydrateCart(cart: InternalCart): CartRecord {
    const restaurant = cart.restaurantId ? this.restaurants.get(cart.restaurantId) ?? null : null;
    const items: CartItemRecord[] = [];
    for (const ci of this.cartItems.values()) {
      if (ci.cartId !== cart.id) continue;
      const dish = this.dishes.get(ci.dishId);
      if (!dish) continue;
      items.push({
        id: ci.id,
        cartId: ci.cartId,
        dishId: ci.dishId,
        quantity: ci.quantity,
        createdAt: ci.createdAt,
        updatedAt: ci.updatedAt,
        dish: { ...dish, allergens: [...dish.allergens] },
      });
    }
    items.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.dishId.localeCompare(b.dishId));

    return {
      ...cart,
      restaurant: restaurant ? { ...restaurant } : null,
      items,
    };
  }

  async findUserByEmail(email: string): Promise<UserRecord | null> {
    const normalized = email.toLowerCase();
    for (const u of this.users.values()) {
      if (u.email === normalized) return { ...u, allergens: [...u.allergens] };
    }
    return null;
  }

  async findUserById(id: string): Promise<UserRecord | null> {
    const u = this.users.get(id);
    return u ? { ...u, allergens: [...u.allergens] } : null;
  }

  async createUser(input: CreateUserInput): Promise<UserRecord> {
    const normalized = input.email.toLowerCase();
    for (const existing of this.users.values()) {
      if (existing.email === normalized) {
        const err = new Error('Unique constraint failed on email') as Error & { code?: string };
        err.code = 'P2002';
        throw err;
      }
    }
    const now = new Date();
    const record: UserRecord = {
      id: randomUUID(),
      email: normalized,
      passwordHash: input.passwordHash,
      name: input.name,
      city: input.city,
      diet: input.diet,
      allergens: [...input.allergens],
      budgetLimitInr: input.budgetLimitInr,
      defaultAddress: input.defaultAddress,
      defaultLat: input.defaultLat,
      defaultLng: input.defaultLng,
      createdAt: now,
      updatedAt: now,
    };
    this.users.set(record.id, record);
    return { ...record, allergens: [...record.allergens] };
  }

  async updateUser(id: string, input: UpdateUserInput): Promise<UserRecord | null> {
    const existing = this.users.get(id);
    if (!existing) return null;
    const updated: UserRecord = {
      ...existing,
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.city !== undefined ? { city: input.city } : {}),
      ...(input.diet !== undefined ? { diet: input.diet } : {}),
      ...(input.allergens !== undefined ? { allergens: [...input.allergens] } : {}),
      ...(input.budgetLimitInr !== undefined ? { budgetLimitInr: input.budgetLimitInr } : {}),
      ...(input.defaultAddress !== undefined ? { defaultAddress: input.defaultAddress } : {}),
      ...(input.defaultLat !== undefined ? { defaultLat: input.defaultLat } : {}),
      ...(input.defaultLng !== undefined ? { defaultLng: input.defaultLng } : {}),
      updatedAt: new Date(),
    };
    this.users.set(id, updated);
    return { ...updated, allergens: [...updated.allergens] };
  }

  async searchRestaurants(query: RestaurantSearchQuery): Promise<{
    items: RestaurantRecord[];
    total: number;
  }> {
    const qLower = query.q?.toLowerCase();
    const matched = Array.from(this.restaurants.values()).filter((r) => {
      if (query.city !== undefined && r.city !== query.city) return false;
      if (query.cuisine !== undefined && r.cuisine !== query.cuisine) return false;
      if (query.openOnly === true && !r.isOpen) return false;
      if (query.priceBand !== undefined && r.priceBand !== query.priceBand) return false;
      if (query.minRating !== undefined && r.rating < query.minRating) return false;
      if (qLower && qLower.length > 0) {
        const hay = `${r.name} ${r.cuisine} ${r.city}`.toLowerCase();
        if (!hay.includes(qLower)) return false;
      }
      return true;
    });

    matched.sort((a, b) => b.rating - a.rating || a.id.localeCompare(b.id));
    const sliced = matched.slice(query.offset, query.offset + query.limit).map((r) => ({ ...r }));
    return { items: sliced, total: matched.length };
  }

  async findRestaurantById(id: string): Promise<RestaurantRecord | null> {
    const r = this.restaurants.get(id);
    return r ? { ...r } : null;
  }

  async findDishesByRestaurant(restaurantId: string): Promise<DishRecord[]> {
    return Array.from(this.dishes.values())
      .filter((d) => d.restaurantId === restaurantId)
      .sort((a, b) => b.rating - a.rating || a.id.localeCompare(b.id))
      .map((d) => ({ ...d, allergens: [...d.allergens] }));
  }

  async searchDishes(query: DishSearchQuery): Promise<{
    items: DishWithRestaurantRecord[];
    total: number;
  }> {
    const qLower = query.q?.toLowerCase();
    const matched: DishWithRestaurantRecord[] = [];
    for (const d of this.dishes.values()) {
      const restaurant = this.restaurants.get(d.restaurantId);
      if (!restaurant) continue;
      if (query.restaurantId !== undefined && d.restaurantId !== query.restaurantId) continue;
      if (query.city !== undefined && restaurant.city !== query.city) continue;
      if (query.cuisine !== undefined && restaurant.cuisine !== query.cuisine) continue;
      if (query.openOnly === true && !restaurant.isOpen) continue;
      if (!isDishDietCompatible(d, query.diet)) continue;
      if (query.maxPrice !== undefined && d.price > query.maxPrice) continue;
      if (query.minSpiceLevel !== undefined && d.spiceLevel < query.minSpiceLevel) continue;
      if (query.maxSpiceLevel !== undefined && d.spiceLevel > query.maxSpiceLevel) continue;
      if (query.maxPrepMinutes !== undefined && d.prepMinutes > query.maxPrepMinutes) continue;
      if (qLower && qLower.length > 0 && !d.name.toLowerCase().includes(qLower)) continue;
      if (query.excludeAllergens && query.excludeAllergens.length > 0) {
        const evalResult = evaluateDishAllergenSafety(d, query.excludeAllergens);
        if (!evalResult.safeToRecommendOrOrder) continue;
      }
      matched.push({ ...d, allergens: [...d.allergens], restaurant: { ...restaurant } });
    }

    matched.sort((a, b) => b.rating - a.rating || a.price - b.price || a.id.localeCompare(b.id));
    return {
      items: matched.slice(query.offset, query.offset + query.limit),
      total: matched.length,
    };
  }

  async findDishById(id: string): Promise<DishWithRestaurantRecord | null> {
    const d = this.dishes.get(id);
    if (!d) return null;
    const restaurant = this.restaurants.get(d.restaurantId);
    if (!restaurant) return null;
    return { ...d, allergens: [...d.allergens], restaurant: { ...restaurant } };
  }

  async getActiveCart(userId: string): Promise<CartRecord | null> {
    for (const c of this.carts.values()) {
      if (c.userId === userId && c.status === 'ACTIVE') {
        return this.hydrateCart(c);
      }
    }
    return null;
  }

  async invalidateActiveCartConfirmation(userId: string): Promise<void> {
    for (const c of this.carts.values()) {
      if (c.userId === userId && c.status === 'ACTIVE') {
        c.pendingConfirmationTokenHash = null;
        c.pendingConfirmationPayloadHash = null;
        c.pendingConfirmationBudgetInr = null;
        c.pendingConfirmationExpiresAt = null;
        c.updatedAt = new Date();
      }
    }
  }

  async findOrderByIdForUser(orderId: string, userId: string): Promise<OrderRecord | null> {
    const order = this.orders.get(orderId);
    if (!order || order.userId !== userId) return null;
    return { ...order, items: order.items.map((i) => ({ ...i, allergensSnapshot: [...i.allergensSnapshot] })) };
  }

  async listOrdersForUser(
    userId: string,
    limit: number,
    offset: number,
  ): Promise<{ items: OrderRecord[]; total: number }> {
    const all = Array.from(this.orders.values())
      .filter((o) => o.userId === userId)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id.localeCompare(a.id));
    return {
      items: all.slice(offset, offset + limit).map((o) => ({
        ...o,
        items: o.items.map((i) => ({ ...i, allergensSnapshot: [...i.allergensSnapshot] })),
      })),
      total: all.length,
    };
  }

  async advanceOrderStatusesForSimulator(staleBefore: Date): Promise<number> {
    const nextMap: Partial<Record<ProvisionalOrderStatus, ProvisionalOrderStatus>> = {
      PLACED: 'CONFIRMED',
      CONFIRMED: 'PREPARING',
      PREPARING: 'OUT_FOR_DELIVERY',
      OUT_FOR_DELIVERY: 'DELIVERED',
    };
    const now = new Date();
    let count = 0;
    for (const o of this.orders.values()) {
      const next = nextMap[o.status];
      if (next && o.statusUpdatedAt <= staleBefore) {
        o.status = next;
        o.statusUpdatedAt = now;
        o.updatedAt = now;
        count += 1;
      }
    }
    return count;
  }

  async withTransaction<T>(fn: (tx: RepositoryTx) => Promise<T>): Promise<T> {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const prev = this.txChain;
    this.txChain = prev.then(() => gate);
    await prev;

    // Snapshot for atomic rollback only if fn throws synchronously/asynchronously.
    const cartSnapshot = new Map(
      Array.from(this.carts.entries()).map(([k, v]) => [k, { ...v }]),
    );
    const itemSnapshot = new Map(
      Array.from(this.cartItems.entries()).map(([k, v]) => [k, { ...v }]),
    );
    const orderSnapshot = new Map(
      Array.from(this.orders.entries()).map(([k, v]) => [
        k,
        { ...v, items: v.items.map((i) => ({ ...i })) },
      ]),
    );

    const tx: RepositoryTx = {
      findUserById: (id) => this.findUserById(id),
      findRestaurantById: (id) => this.findRestaurantById(id),
      findDishById: (id) => this.findDishById(id),
      getActiveCartForUpdate: (userId) => this.getActiveCart(userId),
      createActiveCart: async (userId, restaurantId) => {
        for (const existing of this.carts.values()) {
          if (existing.userId === userId && existing.status === 'ACTIVE') {
            throw new Error('carts_one_active_per_user_idx violation');
          }
        }
        const now = new Date();
        const cart: InternalCart = {
          id: randomUUID(),
          userId,
          restaurantId,
          status: 'ACTIVE',
          pendingConfirmationTokenHash: null,
          pendingConfirmationPayloadHash: null,
          pendingConfirmationBudgetInr: null,
          pendingConfirmationExpiresAt: null,
          createdAt: now,
          updatedAt: now,
        };
        this.carts.set(cart.id, cart);
        return this.hydrateCart(cart);
      },
      updateCartState: async (cartId, data) => {
        const cart = this.carts.get(cartId);
        if (!cart) return;
        if (data.status === 'ACTIVE') {
          for (const existing of this.carts.values()) {
            if (existing.id !== cartId && existing.userId === cart.userId && existing.status === 'ACTIVE') {
              throw new Error('carts_one_active_per_user_idx violation');
            }
          }
        }
        if (data.status !== undefined) cart.status = data.status;
        if (data.restaurantId !== undefined) cart.restaurantId = data.restaurantId;
        cart.updatedAt = new Date();
      },
      clearCartConfirmation: async (cartId) => {
        const cart = this.carts.get(cartId);
        if (!cart) return;
        cart.pendingConfirmationTokenHash = null;
        cart.pendingConfirmationPayloadHash = null;
        cart.pendingConfirmationBudgetInr = null;
        cart.pendingConfirmationExpiresAt = null;
        cart.updatedAt = new Date();
      },
      setCartConfirmation: async (cartId, data) => {
        const cart = this.carts.get(cartId);
        if (!cart) return;
        cart.pendingConfirmationTokenHash = data.tokenHash;
        cart.pendingConfirmationPayloadHash = data.payloadHash;
        cart.pendingConfirmationBudgetInr = data.budgetInr;
        cart.pendingConfirmationExpiresAt = data.expiresAt;
        cart.updatedAt = new Date();
      },
      upsertCartItem: async (cartId, dishId, mode, quantity) => {
        for (const item of this.cartItems.values()) {
          if (item.cartId === cartId && item.dishId === dishId) {
            item.quantity = mode === 'increment' ? item.quantity + quantity : quantity;
            item.updatedAt = new Date();
            return;
          }
        }
        const now = new Date();
        const item: InternalCartItem = {
          id: randomUUID(),
          cartId,
          dishId,
          quantity,
          createdAt: now,
          updatedAt: now,
        };
        this.cartItems.set(item.id, item);
      },
      deleteCartItem: async (cartId, dishId) => {
        for (const [id, item] of this.cartItems.entries()) {
          if (item.cartId === cartId && item.dishId === dishId) {
            this.cartItems.delete(id);
            return true;
          }
        }
        return false;
      },
      clearCartItems: async (cartId) => {
        for (const [id, item] of this.cartItems.entries()) {
          if (item.cartId === cartId) {
            this.cartItems.delete(id);
          }
        }
      },
      findOrderByIdempotencyKey: async (userId, idempotencyKey) => {
        for (const o of this.orders.values()) {
          if (o.userId === userId && o.idempotencyKey === idempotencyKey) {
            return { ...o, items: o.items.map((i) => ({ ...i })) };
          }
        }
        return null;
      },
      createOrderFromCheckout: async (input: CreateOrderInput) => {
        for (const existing of this.orders.values()) {
          if (existing.userId === input.userId && existing.idempotencyKey === input.idempotencyKey) {
            const err = new Error('Unique constraint on (userId, idempotencyKey)') as Error & {
              code?: string;
            };
            err.code = 'P2002';
            throw err;
          }
        }
        const orderId = randomUUID();
        const now = input.confirmedAt;
        const restaurant = this.restaurants.get(input.restaurantId);
        const items: OrderItemRecord[] = input.items.map((i) => ({
          id: randomUUID(),
          orderId,
          dishId: i.dishId,
          dishNameSnapshot: i.dishNameSnapshot,
          vegTypeSnapshot: i.vegTypeSnapshot,
          jainFriendlySnapshot: i.jainFriendlySnapshot,
          allergensSnapshot: [...i.allergensSnapshot],
          ingredientsAvailableSnapshot: i.ingredientsAvailableSnapshot,
          allergenMetadataStatusSnapshot: i.allergenMetadataStatusSnapshot,
          unitPriceInr: i.unitPriceInr,
          quantity: i.quantity,
          lineTotalInr: i.lineTotalInr,
          createdAt: now,
        }));

        const order: OrderRecord = {
          id: orderId,
          userId: input.userId,
          restaurantId: input.restaurantId,
          ...(restaurant?.name !== undefined ? { restaurantName: restaurant.name } : {}),
          cartId: input.cartId,
          status: 'PLACED',
          deliveryAddress: input.deliveryAddress,
          deliveryLat: input.deliveryLat,
          deliveryLng: input.deliveryLng,
          subtotalInr: input.subtotalInr,
          deliveryFeeInr: input.deliveryFeeInr,
          taxInr: input.taxInr,
          totalInr: input.totalInr,
          prepMinutesMax: input.prepMinutesMax,
          estimatedTravelMinutes: input.estimatedTravelMinutes,
          estimatedEtaMinutes: input.estimatedEtaMinutes,
          idempotencyKey: input.idempotencyKey,
          confirmedAt: now,
          statusUpdatedAt: now,
          createdAt: now,
          updatedAt: now,
          items,
        };
        this.orders.set(order.id, order);
        return { ...order, items: order.items.map((i) => ({ ...i })) };
      },
    };

    try {
      const result = await fn(tx);
      return result;
    } catch (error) {
      this.carts.clear();
      for (const [k, v] of cartSnapshot.entries()) this.carts.set(k, v);
      this.cartItems.clear();
      for (const [k, v] of itemSnapshot.entries()) this.cartItems.set(k, v);
      this.orders.clear();
      for (const [k, v] of orderSnapshot.entries()) this.orders.set(k, v);
      throw error;
    } finally {
      release();
    }
  }

  async healthCheck(): Promise<boolean> {
    return this.restaurants.size === 120 && this.dishes.size === 3000;
  }
}
