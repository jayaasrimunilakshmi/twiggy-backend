import type {
  AllergenMetadataStatus,
  CartStatus,
  City,
  Cuisine,
  DishSearchQuery,
  ProvisionalOrderStatus,
  RestaurantSearchQuery,
  UserDiet,
  VegType,
} from '@twiggy/shared';
import { TRACKED_ALLERGENS, isTrackedAllergen, normalizeAllergens } from '@twiggy/shared';
import type { Prisma, PrismaClient } from '../generated/prisma/client.js';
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

type PrismaDbClient = PrismaClient | Prisma.TransactionClient;

function mapUser(row: {
  id: string;
  email: string;
  passwordHash: string;
  name: string;
  city: string | null;
  diet: string | null;
  allergens: string[];
  budgetLimitInr: number | null;
  defaultAddress: string | null;
  defaultLat: number | null;
  defaultLng: number | null;
  createdAt: Date;
  updatedAt: Date;
}): UserRecord {
  return {
    id: row.id,
    email: row.email,
    passwordHash: row.passwordHash,
    name: row.name,
    city: row.city as City | null,
    diet: row.diet as UserDiet | null,
    allergens: row.allergens,
    budgetLimitInr: row.budgetLimitInr,
    defaultAddress: row.defaultAddress,
    defaultLat: row.defaultLat,
    defaultLng: row.defaultLng,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function mapRestaurant(row: {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  description: string;
  lat: number;
  lng: number;
  rating: number;
  openHours: string;
  isOpen: boolean;
  priceBand: number;
  createdAt: Date;
  updatedAt: Date;
}): RestaurantRecord {
  return {
    id: row.id,
    name: row.name,
    city: row.city as City,
    cuisine: row.cuisine as Cuisine,
    description: row.description,
    lat: row.lat,
    lng: row.lng,
    rating: row.rating,
    openHours: row.openHours,
    isOpen: row.isOpen,
    priceBand: row.priceBand,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function mapDish(row: {
  id: string;
  restaurantId: string;
  name: string;
  vegType: string;
  jainFriendly: boolean;
  spiceLevel: number;
  allergens: string[];
  ingredientsAvailable: boolean;
  allergenMetadataStatus: string;
  price: number;
  prepMinutes: number;
  rating: number;
  createdAt: Date;
  updatedAt: Date;
}): DishRecord {
  return {
    id: row.id,
    restaurantId: row.restaurantId,
    name: row.name,
    vegType: row.vegType as VegType,
    jainFriendly: row.jainFriendly,
    spiceLevel: row.spiceLevel,
    allergens: row.allergens,
    ingredientsAvailable: row.ingredientsAvailable,
    allergenMetadataStatus: row.allergenMetadataStatus as AllergenMetadataStatus,
    price: row.price,
    prepMinutes: row.prepMinutes,
    rating: row.rating,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function mapCart(row: {
  id: string;
  userId: string;
  restaurantId: string | null;
  status: string;
  pendingConfirmationTokenHash: string | null;
  pendingConfirmationPayloadHash: string | null;
  pendingConfirmationBudgetInr: number | null;
  pendingConfirmationExpiresAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  restaurant: Parameters<typeof mapRestaurant>[0] | null;
  items: Array<{
    id: string;
    cartId: string;
    dishId: string;
    quantity: number;
    createdAt: Date;
    updatedAt: Date;
    dish: Parameters<typeof mapDish>[0];
  }>;
}): CartRecord {
  const mappedItems: CartItemRecord[] = row.items.map((item) => ({
    id: item.id,
    cartId: item.cartId,
    dishId: item.dishId,
    quantity: item.quantity,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    dish: mapDish(item.dish),
  }));

  return {
    id: row.id,
    userId: row.userId,
    restaurantId: row.restaurantId,
    status: row.status as CartStatus,
    pendingConfirmationTokenHash: row.pendingConfirmationTokenHash,
    pendingConfirmationPayloadHash: row.pendingConfirmationPayloadHash,
    pendingConfirmationBudgetInr: row.pendingConfirmationBudgetInr,
    pendingConfirmationExpiresAt: row.pendingConfirmationExpiresAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    restaurant: row.restaurant ? mapRestaurant(row.restaurant) : null,
    items: mappedItems,
  };
}

function mapOrder(row: {
  id: string;
  userId: string;
  restaurantId: string;
  cartId: string | null;
  status: string;
  deliveryAddress: string;
  deliveryLat: number | null;
  deliveryLng: number | null;
  subtotalInr: number;
  deliveryFeeInr: number;
  taxInr: number;
  totalInr: number;
  prepMinutesMax: number;
  estimatedTravelMinutes: number | null;
  estimatedEtaMinutes: number | null;
  idempotencyKey: string;
  confirmedAt: Date;
  statusUpdatedAt: Date;
  createdAt: Date;
  updatedAt: Date;
  restaurant?: { name: string } | null;
  items: Array<{
    id: string;
    orderId: string;
    dishId: string;
    dishNameSnapshot: string;
    vegTypeSnapshot: string;
    jainFriendlySnapshot: boolean;
    allergensSnapshot: string[];
    ingredientsAvailableSnapshot: boolean;
    allergenMetadataStatusSnapshot: string;
    unitPriceInr: number;
    quantity: number;
    lineTotalInr: number;
    createdAt: Date;
  }>;
}): OrderRecord {
  const mappedItems: OrderItemRecord[] = row.items.map((item) => ({
    id: item.id,
    orderId: item.orderId,
    dishId: item.dishId,
    dishNameSnapshot: item.dishNameSnapshot,
    vegTypeSnapshot: item.vegTypeSnapshot as VegType,
    jainFriendlySnapshot: item.jainFriendlySnapshot,
    allergensSnapshot: item.allergensSnapshot,
    ingredientsAvailableSnapshot: item.ingredientsAvailableSnapshot,
    allergenMetadataStatusSnapshot: item.allergenMetadataStatusSnapshot as AllergenMetadataStatus,
    unitPriceInr: item.unitPriceInr,
    quantity: item.quantity,
    lineTotalInr: item.lineTotalInr,
    createdAt: item.createdAt,
  }));

  const record: OrderRecord = {
    id: row.id,
    userId: row.userId,
    restaurantId: row.restaurantId,
    cartId: row.cartId,
    status: row.status as ProvisionalOrderStatus,
    deliveryAddress: row.deliveryAddress,
    deliveryLat: row.deliveryLat,
    deliveryLng: row.deliveryLng,
    subtotalInr: row.subtotalInr,
    deliveryFeeInr: row.deliveryFeeInr,
    taxInr: row.taxInr,
    totalInr: row.totalInr,
    prepMinutesMax: row.prepMinutesMax,
    estimatedTravelMinutes: row.estimatedTravelMinutes,
    estimatedEtaMinutes: row.estimatedEtaMinutes,
    idempotencyKey: row.idempotencyKey,
    confirmedAt: row.confirmedAt,
    statusUpdatedAt: row.statusUpdatedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    items: mappedItems,
  };

  if (row.restaurant?.name !== undefined) {
    record.restaurantName = row.restaurant.name;
  }
  return record;
}

class PrismaTxRepository implements RepositoryTx {
  constructor(private readonly tx: PrismaDbClient) {}

  async findUserById(id: string): Promise<UserRecord | null> {
    const row = await this.tx.user.findUnique({ where: { id } });
    return row ? mapUser(row) : null;
  }

  async findRestaurantById(id: string): Promise<RestaurantRecord | null> {
    const row = await this.tx.restaurant.findUnique({ where: { id } });
    return row ? mapRestaurant(row) : null;
  }

  async findDishById(id: string): Promise<DishWithRestaurantRecord | null> {
    const row = await this.tx.dish.findUnique({
      where: { id },
      include: { restaurant: true },
    });
    if (!row) return null;
    return {
      ...mapDish(row),
      restaurant: mapRestaurant(row.restaurant),
    };
  }

  async getActiveCartForUpdate(userId: string): Promise<CartRecord | null> {
    await this.tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM carts
      WHERE user_id = ${userId}::uuid AND status = 'ACTIVE'
      FOR UPDATE
    `;
    const row = await this.tx.cart.findFirst({
      where: { userId, status: 'ACTIVE' },
      include: {
        restaurant: true,
        items: {
          include: { dish: true },
          orderBy: [{ createdAt: 'asc' }, { dishId: 'asc' }],
        },
      },
    });
    return row ? mapCart(row) : null;
  }

  async createActiveCart(userId: string, restaurantId: string | null): Promise<CartRecord> {
    const created = await this.tx.cart.create({
      data: {
        userId,
        restaurantId,
        status: 'ACTIVE',
      },
      include: {
        restaurant: true,
        items: {
          include: { dish: true },
          orderBy: [{ createdAt: 'asc' }, { dishId: 'asc' }],
        },
      },
    });
    return mapCart(created);
  }

  async updateCartState(
    cartId: string,
    data: { status?: CartStatus; restaurantId?: string | null },
  ): Promise<void> {
    const updateData: Prisma.CartUncheckedUpdateInput = {};
    if (data.status !== undefined) updateData.status = data.status;
    if (data.restaurantId !== undefined) updateData.restaurantId = data.restaurantId;
    await this.tx.cart.update({
      where: { id: cartId },
      data: updateData,
    });
  }

  async clearCartConfirmation(cartId: string): Promise<void> {
    await this.tx.cart.update({
      where: { id: cartId },
      data: {
        pendingConfirmationTokenHash: null,
        pendingConfirmationPayloadHash: null,
        pendingConfirmationBudgetInr: null,
        pendingConfirmationExpiresAt: null,
      },
    });
  }

  async setCartConfirmation(
    cartId: string,
    data: {
      tokenHash: string;
      payloadHash: string;
      budgetInr: number | null;
      expiresAt: Date;
    },
  ): Promise<void> {
    await this.tx.cart.update({
      where: { id: cartId },
      data: {
        pendingConfirmationTokenHash: data.tokenHash,
        pendingConfirmationPayloadHash: data.payloadHash,
        pendingConfirmationBudgetInr: data.budgetInr,
        pendingConfirmationExpiresAt: data.expiresAt,
      },
    });
  }

  async upsertCartItem(
    cartId: string,
    dishId: string,
    mode: 'increment' | 'set',
    quantity: number,
  ): Promise<void> {
    if (mode === 'increment') {
      await this.tx.cartItem.upsert({
        where: { cartId_dishId: { cartId, dishId } },
        create: { cartId, dishId, quantity },
        update: { quantity: { increment: quantity } },
      });
      return;
    }

    await this.tx.cartItem.upsert({
      where: { cartId_dishId: { cartId, dishId } },
      create: { cartId, dishId, quantity },
      update: { quantity },
    });
  }

  async deleteCartItem(cartId: string, dishId: string): Promise<boolean> {
    const result = await this.tx.cartItem.deleteMany({
      where: { cartId, dishId },
    });
    return result.count > 0;
  }

  async clearCartItems(cartId: string): Promise<void> {
    await this.tx.cartItem.deleteMany({
      where: { cartId },
    });
  }

  async findOrderByIdempotencyKey(
    userId: string,
    idempotencyKey: string,
  ): Promise<OrderRecord | null> {
    const row = await this.tx.order.findUnique({
      where: { userId_idempotencyKey: { userId, idempotencyKey } },
      include: {
        restaurant: { select: { name: true } },
        items: { orderBy: { createdAt: 'asc' } },
      },
    });
    return row ? mapOrder(row) : null;
  }

  async createOrderFromCheckout(input: CreateOrderInput): Promise<OrderRecord> {
    const created = await this.tx.order.create({
      data: {
        userId: input.userId,
        restaurantId: input.restaurantId,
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
        confirmedAt: input.confirmedAt,
        statusUpdatedAt: input.confirmedAt,
        items: {
          create: input.items.map((item) => ({
            dishId: item.dishId,
            dishNameSnapshot: item.dishNameSnapshot,
            vegTypeSnapshot: item.vegTypeSnapshot,
            jainFriendlySnapshot: item.jainFriendlySnapshot,
            allergensSnapshot: item.allergensSnapshot,
            ingredientsAvailableSnapshot: item.ingredientsAvailableSnapshot,
            allergenMetadataStatusSnapshot: item.allergenMetadataStatusSnapshot,
            unitPriceInr: item.unitPriceInr,
            quantity: item.quantity,
            lineTotalInr: item.lineTotalInr,
          })),
        },
      },
      include: {
        restaurant: { select: { name: true } },
        items: { orderBy: { createdAt: 'asc' } },
      },
    });
    return mapOrder(created);
  }
}

export class PrismaAppRepository implements AppRepository {
  constructor(private readonly prisma: PrismaClient) {}

  async findUserByEmail(email: string): Promise<UserRecord | null> {
    const row = await this.prisma.user.findUnique({ where: { email: email.toLowerCase() } });
    return row ? mapUser(row) : null;
  }

  async findUserById(id: string): Promise<UserRecord | null> {
    const row = await this.prisma.user.findUnique({ where: { id } });
    return row ? mapUser(row) : null;
  }

  async createUser(input: CreateUserInput): Promise<UserRecord> {
    const row = await this.prisma.user.create({
      data: {
        email: input.email.toLowerCase(),
        passwordHash: input.passwordHash,
        name: input.name,
        city: input.city,
        diet: input.diet,
        allergens: input.allergens,
        budgetLimitInr: input.budgetLimitInr,
        defaultAddress: input.defaultAddress,
        defaultLat: input.defaultLat,
        defaultLng: input.defaultLng,
      },
    });
    return mapUser(row);
  }

  async updateUser(id: string, input: UpdateUserInput): Promise<UserRecord | null> {
    const existing = await this.prisma.user.findUnique({ where: { id } });
    if (!existing) return null;

    const data: Prisma.UserUpdateInput = {};
    if (input.name !== undefined) data.name = input.name;
    if (input.city !== undefined) data.city = input.city;
    if (input.diet !== undefined) data.diet = input.diet;
    if (input.allergens !== undefined) data.allergens = input.allergens;
    if (input.budgetLimitInr !== undefined) data.budgetLimitInr = input.budgetLimitInr;
    if (input.defaultAddress !== undefined) data.defaultAddress = input.defaultAddress;
    if (input.defaultLat !== undefined) data.defaultLat = input.defaultLat;
    if (input.defaultLng !== undefined) data.defaultLng = input.defaultLng;

    const updated = await this.prisma.user.update({ where: { id }, data });
    return mapUser(updated);
  }

  async searchRestaurants(query: RestaurantSearchQuery): Promise<{
    items: RestaurantRecord[];
    total: number;
  }> {
    const where: Prisma.RestaurantWhereInput = {};
    if (query.city !== undefined) where.city = query.city;
    if (query.cuisine !== undefined) where.cuisine = query.cuisine;
    if (query.openOnly === true) where.isOpen = true;
    if (query.priceBand !== undefined) where.priceBand = query.priceBand;
    if (query.minRating !== undefined) where.rating = { gte: query.minRating };
    if (query.q !== undefined && query.q.length > 0) {
      where.OR = [
        { name: { contains: query.q, mode: 'insensitive' } },
        { cuisine: { contains: query.q, mode: 'insensitive' } },
        { city: { contains: query.q, mode: 'insensitive' } },
      ];
    }

    const [rows, total] = await Promise.all([
      this.prisma.restaurant.findMany({
        where,
        orderBy: [{ rating: 'desc' }, { id: 'asc' }],
        take: query.limit,
        skip: query.offset,
      }),
      this.prisma.restaurant.count({ where }),
    ]);

    return { items: rows.map(mapRestaurant), total };
  }

  async findRestaurantById(id: string): Promise<RestaurantRecord | null> {
    const row = await this.prisma.restaurant.findUnique({ where: { id } });
    return row ? mapRestaurant(row) : null;
  }

  async findDishesByRestaurant(restaurantId: string): Promise<DishRecord[]> {
    const rows = await this.prisma.dish.findMany({
      where: { restaurantId },
      orderBy: [{ rating: 'desc' }, { id: 'asc' }],
    });
    return rows.map(mapDish);
  }

  async searchDishes(query: DishSearchQuery): Promise<{
    items: DishWithRestaurantRecord[];
    total: number;
  }> {
    const where: Prisma.DishWhereInput = {};
    const restaurantWhere: Prisma.RestaurantWhereInput = {};

    if (query.restaurantId !== undefined) where.restaurantId = query.restaurantId;
    if (query.q !== undefined && query.q.length > 0) {
      where.name = { contains: query.q, mode: 'insensitive' };
    }
    if (query.diet === 'veg') {
      where.vegType = 'veg';
    } else if (query.diet === 'jain') {
      where.vegType = 'veg';
      where.jainFriendly = true;
    }
    if (query.maxPrice !== undefined) where.price = { lte: query.maxPrice };
    if (query.minSpiceLevel !== undefined || query.maxSpiceLevel !== undefined) {
      where.spiceLevel = {
        ...(query.minSpiceLevel !== undefined ? { gte: query.minSpiceLevel } : {}),
        ...(query.maxSpiceLevel !== undefined ? { lte: query.maxSpiceLevel } : {}),
      };
    }
    if (query.maxPrepMinutes !== undefined) where.prepMinutes = { lte: query.maxPrepMinutes };

    if (query.excludeAllergens && query.excludeAllergens.length > 0) {
      const normalized = normalizeAllergens(query.excludeAllergens);
      const trackedExcluded = normalized.filter((a) =>
        (TRACKED_ALLERGENS as readonly string[]).includes(a) || isTrackedAllergen(a),
      );
      if (trackedExcluded.length > 0) {
        where.NOT = { allergens: { hasSome: trackedExcluded } };
      }
      const hasUntracked = normalized.some((a) => !isTrackedAllergen(a));
      if (hasUntracked) {
        // Conservative DB pre-filter: only dishes verified with full ingredient knowledge pass
        where.ingredientsAvailable = true;
        where.allergenMetadataStatus = 'VERIFIED_FULL';
      }
    }

    if (query.city !== undefined) restaurantWhere.city = query.city;
    if (query.cuisine !== undefined) restaurantWhere.cuisine = query.cuisine;
    if (query.openOnly === true) restaurantWhere.isOpen = true;
    if (Object.keys(restaurantWhere).length > 0) {
      where.restaurant = restaurantWhere;
    }

    const [rows, total] = await Promise.all([
      this.prisma.dish.findMany({
        where,
        include: { restaurant: true },
        orderBy: [{ rating: 'desc' }, { price: 'asc' }, { id: 'asc' }],
        take: query.limit,
        skip: query.offset,
      }),
      this.prisma.dish.count({ where }),
    ]);

    return {
      items: rows.map((row) => ({
        ...mapDish(row),
        restaurant: mapRestaurant(row.restaurant),
      })),
      total,
    };
  }

  async findDishById(id: string): Promise<DishWithRestaurantRecord | null> {
    const row = await this.prisma.dish.findUnique({
      where: { id },
      include: { restaurant: true },
    });
    if (!row) return null;
    return {
      ...mapDish(row),
      restaurant: mapRestaurant(row.restaurant),
    };
  }

  async getActiveCart(userId: string): Promise<CartRecord | null> {
    const row = await this.prisma.cart.findFirst({
      where: { userId, status: 'ACTIVE' },
      include: {
        restaurant: true,
        items: {
          include: { dish: true },
          orderBy: [{ createdAt: 'asc' }, { dishId: 'asc' }],
        },
      },
    });
    return row ? mapCart(row) : null;
  }

  async invalidateActiveCartConfirmation(userId: string): Promise<void> {
    await this.prisma.cart.updateMany({
      where: { userId, status: 'ACTIVE' },
      data: {
        pendingConfirmationTokenHash: null,
        pendingConfirmationPayloadHash: null,
        pendingConfirmationBudgetInr: null,
        pendingConfirmationExpiresAt: null,
      },
    });
  }

  async findOrderByIdForUser(orderId: string, userId: string): Promise<OrderRecord | null> {
    const row = await this.prisma.order.findFirst({
      where: { id: orderId, userId },
      include: {
        restaurant: { select: { name: true } },
        items: { orderBy: { createdAt: 'asc' } },
      },
    });
    return row ? mapOrder(row) : null;
  }

  async listOrdersForUser(
    userId: string,
    limit: number,
    offset: number,
  ): Promise<{ items: OrderRecord[]; total: number }> {
    const where: Prisma.OrderWhereInput = { userId };
    const [rows, total] = await Promise.all([
      this.prisma.order.findMany({
        where,
        include: {
          restaurant: { select: { name: true } },
          items: { orderBy: { createdAt: 'asc' } },
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: limit,
        skip: offset,
      }),
      this.prisma.order.count({ where }),
    ]);
    return { items: rows.map(mapOrder), total };
  }

  async advanceOrderStatusesForSimulator(staleBefore: Date): Promise<number> {
    const now = new Date();
    const transitions: ReadonlyArray<
      readonly [ProvisionalOrderStatus, ProvisionalOrderStatus]
    > = [
      ['OUT_FOR_DELIVERY', 'DELIVERED'],
      ['PREPARING', 'OUT_FOR_DELIVERY'],
      ['CONFIRMED', 'PREPARING'],
      ['PLACED', 'CONFIRMED'],
    ];

    let updatedTotal = 0;
    for (const [fromStatus, toStatus] of transitions) {
      const result = await this.prisma.order.updateMany({
        where: {
          status: fromStatus,
          statusUpdatedAt: { lte: staleBefore },
        },
        data: {
          status: toStatus,
          statusUpdatedAt: now,
        },
      });
      updatedTotal += result.count;
    }
    return updatedTotal;
  }

  async withTransaction<T>(fn: (tx: RepositoryTx) => Promise<T>): Promise<T> {
    return this.prisma.$transaction(async (prismaTx) => fn(new PrismaTxRepository(prismaTx)));
  }

  async healthCheck(): Promise<boolean> {
    await this.prisma.$queryRaw`SELECT 1`;
    return true;
  }
}
