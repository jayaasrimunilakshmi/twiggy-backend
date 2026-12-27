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

export interface UserRecord {
  id: string;
  email: string;
  passwordHash: string;
  name: string;
  city: City | null;
  diet: UserDiet | null;
  allergens: string[];
  budgetLimitInr: number | null;
  defaultAddress: string | null;
  defaultLat: number | null;
  defaultLng: number | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface CreateUserInput {
  email: string;
  passwordHash: string;
  name: string;
  city: City | null;
  diet: UserDiet | null;
  allergens: string[];
  budgetLimitInr: number | null;
  defaultAddress: string | null;
  defaultLat: number | null;
  defaultLng: number | null;
}

export interface UpdateUserInput {
  name?: string;
  city?: City | null;
  diet?: UserDiet | null;
  allergens?: string[];
  budgetLimitInr?: number | null;
  defaultAddress?: string | null;
  defaultLat?: number | null;
  defaultLng?: number | null;
}

export interface RestaurantRecord {
  id: string;
  name: string;
  city: City;
  cuisine: Cuisine;
  description: string;
  lat: number;
  lng: number;
  rating: number;
  openHours: string;
  isOpen: boolean;
  priceBand: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface DishRecord {
  id: string;
  restaurantId: string;
  name: string;
  vegType: VegType;
  jainFriendly: boolean;
  spiceLevel: number;
  allergens: string[];
  ingredientsAvailable: boolean;
  allergenMetadataStatus: AllergenMetadataStatus;
  price: number;
  prepMinutes: number;
  rating: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface DishWithRestaurantRecord extends DishRecord {
  restaurant: RestaurantRecord;
}

export interface CartItemRecord {
  id: string;
  cartId: string;
  dishId: string;
  quantity: number;
  createdAt: Date;
  updatedAt: Date;
  dish: DishRecord;
}

export interface CartRecord {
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
  restaurant: RestaurantRecord | null;
  items: CartItemRecord[];
}

export interface OrderItemRecord {
  id: string;
  orderId: string;
  dishId: string;
  dishNameSnapshot: string;
  vegTypeSnapshot: VegType;
  jainFriendlySnapshot: boolean;
  allergensSnapshot: string[];
  ingredientsAvailableSnapshot: boolean;
  allergenMetadataStatusSnapshot: AllergenMetadataStatus;
  unitPriceInr: number;
  quantity: number;
  lineTotalInr: number;
  createdAt: Date;
}

export interface OrderRecord {
  id: string;
  userId: string;
  restaurantId: string;
  restaurantName?: string;
  cartId: string | null;
  status: ProvisionalOrderStatus;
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
  items: OrderItemRecord[];
}

export interface CreateOrderItemInput {
  dishId: string;
  dishNameSnapshot: string;
  vegTypeSnapshot: VegType;
  jainFriendlySnapshot: boolean;
  allergensSnapshot: string[];
  ingredientsAvailableSnapshot: boolean;
  allergenMetadataStatusSnapshot: AllergenMetadataStatus;
  unitPriceInr: number;
  quantity: number;
  lineTotalInr: number;
}

export interface CreateOrderInput {
  userId: string;
  restaurantId: string;
  cartId: string;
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
  items: CreateOrderItemInput[];
}

export interface RepositoryTx {
  findUserById(id: string): Promise<UserRecord | null>;
  findRestaurantById(id: string): Promise<RestaurantRecord | null>;
  findDishById(id: string): Promise<DishWithRestaurantRecord | null>;
  getActiveCartForUpdate(userId: string): Promise<CartRecord | null>;
  createActiveCart(userId: string, restaurantId: string | null): Promise<CartRecord>;
  updateCartState(
    cartId: string,
    data: { status?: CartStatus; restaurantId?: string | null },
  ): Promise<void>;
  clearCartConfirmation(cartId: string): Promise<void>;
  setCartConfirmation(
    cartId: string,
    data: {
      tokenHash: string;
      payloadHash: string;
      budgetInr: number | null;
      expiresAt: Date;
    },
  ): Promise<void>;
  upsertCartItem(
    cartId: string,
    dishId: string,
    mode: 'increment' | 'set',
    quantity: number,
  ): Promise<void>;
  deleteCartItem(cartId: string, dishId: string): Promise<boolean>;
  clearCartItems(cartId: string): Promise<void>;
  findOrderByIdempotencyKey(userId: string, idempotencyKey: string): Promise<OrderRecord | null>;
  createOrderFromCheckout(input: CreateOrderInput): Promise<OrderRecord>;
}

export interface AppRepository {
  findUserByEmail(email: string): Promise<UserRecord | null>;
  findUserById(id: string): Promise<UserRecord | null>;
  createUser(input: CreateUserInput): Promise<UserRecord>;
  updateUser(id: string, input: UpdateUserInput): Promise<UserRecord | null>;

  searchRestaurants(query: RestaurantSearchQuery): Promise<{
    items: RestaurantRecord[];
    total: number;
  }>;
  findRestaurantById(id: string): Promise<RestaurantRecord | null>;
  findDishesByRestaurant(restaurantId: string): Promise<DishRecord[]>;
  searchDishes(query: DishSearchQuery): Promise<{
    items: DishWithRestaurantRecord[];
    total: number;
  }>;
  findDishById(id: string): Promise<DishWithRestaurantRecord | null>;

  getActiveCart(userId: string): Promise<CartRecord | null>;
  invalidateActiveCartConfirmation(userId: string): Promise<void>;

  findOrderByIdForUser(orderId: string, userId: string): Promise<OrderRecord | null>;
  listOrdersForUser(
    userId: string,
    limit: number,
    offset: number,
  ): Promise<{ items: OrderRecord[]; total: number }>;
  advanceOrderStatusesForSimulator(staleBefore: Date): Promise<number>;

  withTransaction<T>(fn: (tx: RepositoryTx) => Promise<T>): Promise<T>;
  healthCheck(): Promise<boolean>;
}
