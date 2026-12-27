import {
  ALLERGEN_SAFETY_DISCLAIMER,
  evaluateDishAllergenSafety,
  isDishDietCompatible,
  type AddToCartInput,
  type CartDto,
  type CartItemDto,
  type UpdateCartItemInput,
} from '@twiggy/shared';
import type { AppConfig } from '../../config/env.js';
import type { AppRepository, CartRecord, UserRecord } from '../../db/repository.js';
import { AppError } from '../../lib/errors.js';
import { calculateQuoteFees } from '../budget/budget.service.js';
import { calculateDeliveryEta } from '../eta/eta.service.js';
import { evaluateRestaurantAvailability } from '../restaurants/openHours.js';
import { toRestaurantDto } from '../restaurants/restaurants.service.js';

export function buildCartDto(cart: CartRecord, user: UserRecord, config: AppConfig): CartDto {
  const now = new Date();
  let subtotalInr = 0;
  let prepMinutesMax = 0;

  const items: CartItemDto[] = cart.items.map((item) => {
    const lineTotalInr = item.dish.price * item.quantity;
    subtotalInr += lineTotalInr;
    if (item.dish.prepMinutes > prepMinutesMax) {
      prepMinutesMax = item.dish.prepMinutes;
    }
    return {
      id: item.id,
      dishId: item.dishId,
      dishName: item.dish.name,
      vegType: item.dish.vegType,
      jainFriendly: item.dish.jainFriendly,
      allergens: item.dish.allergens,
      ingredientsAvailable: item.dish.ingredientsAvailable,
      allergenMetadataStatus: item.dish.allergenMetadataStatus,
      unitPriceInr: item.dish.price,
      prepMinutes: item.dish.prepMinutes,
      quantity: item.quantity,
      lineTotalInr,
    };
  });

  const fees = calculateQuoteFees(subtotalInr, config.feeTaxConfig, config.feePolicyConfigured);
  const restaurantCoords = cart.restaurant
    ? { lat: cart.restaurant.lat, lng: cart.restaurant.lng }
    : null;
  const userCoords =
    user.defaultLat !== null && user.defaultLng !== null
      ? { lat: user.defaultLat, lng: user.defaultLng }
      : null;

  const eta = calculateDeliveryEta(prepMinutesMax, restaurantCoords, userCoords, config.etaConfig);
  const hasPendingConfirmation = Boolean(
    cart.pendingConfirmationTokenHash &&
      cart.pendingConfirmationExpiresAt &&
      cart.pendingConfirmationExpiresAt.getTime() > now.getTime(),
  );

  return {
    id: cart.id,
    status: cart.status,
    restaurant: cart.restaurant ? toRestaurantDto(cart.restaurant, config).dto : null,
    items,
    quote: {
      subtotalInr: fees.subtotalInr,
      deliveryFeeInr: fees.deliveryFeeInr,
      taxInr: fees.taxInr,
      totalInr: fees.totalInr,
      feePolicyConfigured: fees.feePolicyConfigured,
      prepMinutesMax: eta.prepMinutesMax,
      estimatedTravelMinutes: eta.estimatedTravelMinutes,
      estimatedEtaMinutes: eta.estimatedEtaMinutes,
      etaStatus: eta.etaStatus,
      etaNote: eta.etaNote,
    },
    hasPendingConfirmation,
    pendingConfirmationExpiresAt:
      hasPendingConfirmation && cart.pendingConfirmationExpiresAt
        ? cart.pendingConfirmationExpiresAt.toISOString()
        : null,
    allergenDisclaimer: ALLERGEN_SAFETY_DISCLAIMER,
  };
}

export class CartService {
  constructor(
    private readonly repo: AppRepository,
    private readonly config: AppConfig,
  ) {}

  async getCart(userId: string): Promise<CartDto> {
    return this.repo.withTransaction(async (tx) => {
      const user = await tx.findUserById(userId);
      if (!user) {
        throw new AppError(404, 'NOT_FOUND', 'User not found.');
      }
      const existing = await tx.getActiveCartForUpdate(userId);
      const cart = existing ?? (await tx.createActiveCart(userId, null));
      return buildCartDto(cart, user, this.config);
    });
  }

  async addToCart(userId: string, input: AddToCartInput): Promise<CartDto> {
    return this.repo.withTransaction(async (tx) => {
      const user = await tx.findUserById(userId);
      if (!user) {
        throw new AppError(404, 'NOT_FOUND', 'User not found.');
      }

      const dish = await tx.findDishById(input.dish_id);
      if (!dish) {
        throw new AppError(404, 'NOT_FOUND', `Dish ${input.dish_id} not found.`);
      }

      const availability = evaluateRestaurantAvailability(
        dish.restaurant.isOpen,
        dish.restaurant.openHours,
        {
          enforceOpenHoursClock: this.config.enforceOpenHoursClock,
          referenceTimezone: this.config.referenceTimezone,
        },
      );
      if (!availability.isCurrentlyOpen) {
        throw new AppError(
          422,
          'RESTAURANT_CLOSED',
          availability.reason ?? `Restaurant ${dish.restaurant.name} is currently closed.`,
          { restaurantId: dish.restaurant.id },
        );
      }

      if (!isDishDietCompatible(dish, user.diet)) {
        throw new AppError(
          422,
          'DIET_VIOLATION',
          `Dish "${dish.name}" (${dish.vegType}, jain=${dish.jainFriendly}) violates your ${user.diet} dietary preference.`,
          { dishId: dish.id, diet: user.diet },
        );
      }

      const allergenEval = evaluateDishAllergenSafety(dish, user.allergens);
      if (!allergenEval.safeToRecommendOrOrder) {
        throw new AppError(
          422,
          allergenEval.reasonCode === 'ALLERGEN_CONFLICT'
            ? 'ALLERGEN_CONFLICT'
            : 'ALLERGEN_UNCERTAIN',
          allergenEval.reasonCode === 'ALLERGEN_CONFLICT'
            ? `Dish "${dish.name}" declares excluded allergen(s): ${allergenEval.matchedTrackedAllergens.join(', ')}.`
            : `Cannot verify dish "${dish.name}" for allergen(s) [${allergenEval.uncertainAllergens.join(', ')}] because ingredient data is unavailable.`,
          {
            dishId: dish.id,
            matchedTrackedAllergens: allergenEval.matchedTrackedAllergens,
            uncertainAllergens: allergenEval.uncertainAllergens,
          },
        );
      }

      let activeCart = await tx.getActiveCartForUpdate(userId);
      if (
        activeCart &&
        activeCart.items.length > 0 &&
        activeCart.restaurantId &&
        activeCart.restaurantId !== dish.restaurantId
      ) {
        if (!input.replace_cart) {
          throw new AppError(
            409,
            'CART_RESTAURANT_MISMATCH',
            `Active cart already contains items from ${activeCart.restaurant?.name ?? activeCart.restaurantId}. Pass replace_cart=true to abandon that cart and start a new one from ${dish.restaurant.name}.`,
            {
              currentRestaurantId: activeCart.restaurantId,
              requestedRestaurantId: dish.restaurantId,
            },
          );
        }

        await tx.clearCartConfirmation(activeCart.id);
        await tx.updateCartState(activeCart.id, { status: 'ABANDONED' });
        activeCart = await tx.createActiveCart(userId, dish.restaurantId);
      } else if (!activeCart) {
        activeCart = await tx.createActiveCart(userId, dish.restaurantId);
      } else if (activeCart.restaurantId === null || activeCart.items.length === 0) {
        await tx.updateCartState(activeCart.id, { restaurantId: dish.restaurantId });
      }

      await tx.upsertCartItem(activeCart.id, dish.id, 'increment', input.quantity);
      await tx.clearCartConfirmation(activeCart.id);

      const updatedCart = await tx.getActiveCartForUpdate(userId);
      if (!updatedCart) {
        throw new AppError(500, 'INTERNAL_ERROR', 'Failed to reload active cart after update.');
      }
      return buildCartDto(updatedCart, user, this.config);
    });
  }

  async updateCartItem(userId: string, input: UpdateCartItemInput): Promise<CartDto> {
    return this.repo.withTransaction(async (tx) => {
      const user = await tx.findUserById(userId);
      if (!user) {
        throw new AppError(404, 'NOT_FOUND', 'User not found.');
      }

      const activeCart = await tx.getActiveCartForUpdate(userId);
      if (!activeCart) {
        throw new AppError(404, 'NOT_FOUND', 'Active cart not found.');
      }

      const existingItem = activeCart.items.find((i) => i.dishId === input.dish_id);
      if (!existingItem) {
        throw new AppError(404, 'NOT_FOUND', `Dish ${input.dish_id} is not in your cart.`);
      }

      if (input.quantity > existingItem.quantity && activeCart.restaurant) {
        const availability = evaluateRestaurantAvailability(
          activeCart.restaurant.isOpen,
          activeCart.restaurant.openHours,
          {
            enforceOpenHoursClock: this.config.enforceOpenHoursClock,
            referenceTimezone: this.config.referenceTimezone,
          },
        );
        if (!availability.isCurrentlyOpen) {
          throw new AppError(
            422,
            'RESTAURANT_CLOSED',
            availability.reason ?? 'Restaurant is closed; cannot increase item quantity.',
          );
        }
      }

      if (input.quantity === 0) {
        await tx.deleteCartItem(activeCart.id, input.dish_id);
        if (activeCart.items.length <= 1) {
          await tx.updateCartState(activeCart.id, { restaurantId: null });
        }
      } else {
        await tx.upsertCartItem(activeCart.id, input.dish_id, 'set', input.quantity);
      }

      await tx.clearCartConfirmation(activeCart.id);
      const updated = await tx.getActiveCartForUpdate(userId);
      if (!updated) {
        throw new AppError(500, 'INTERNAL_ERROR', 'Failed to reload active cart.');
      }
      return buildCartDto(updated, user, this.config);
    });
  }

  async removeCartItem(userId: string, dishId: string): Promise<CartDto> {
    return this.updateCartItem(userId, { dish_id: dishId, quantity: 0 });
  }

  async abandonCart(userId: string): Promise<CartDto> {
    return this.repo.withTransaction(async (tx) => {
      const user = await tx.findUserById(userId);
      if (!user) {
        throw new AppError(404, 'NOT_FOUND', 'User not found.');
      }

      const existing = await tx.getActiveCartForUpdate(userId);
      if (existing) {
        await tx.clearCartConfirmation(existing.id);
        if (existing.items.length > 0 || existing.restaurantId !== null) {
          await tx.updateCartState(existing.id, { status: 'ABANDONED' });
          const fresh = await tx.createActiveCart(userId, null);
          return buildCartDto(fresh, user, this.config);
        }
        return buildCartDto(existing, user, this.config);
      }

      const fresh = await tx.createActiveCart(userId, null);
      return buildCartDto(fresh, user, this.config);
    });
  }
}
