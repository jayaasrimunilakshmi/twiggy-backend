import { randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import {
  ALLERGEN_SAFETY_DISCLAIMER,
  evaluateDishAllergenSafety,
  isDishDietCompatible,
  type ApiErrorCode,
  type CheckoutPreviewInput,
  type CheckoutPreviewOutput,
  type ConfirmOrderInput,
  type OrderDto,
} from '@twiggy/shared';
import type { AppConfig } from '../../config/env.js';
import type { AppRepository, CartRecord, UserRecord } from '../../db/repository.js';
import { AppError } from '../../lib/errors.js';
import {
  calculateQuoteFees,
  computeConfirmationPayloadHash,
  hashOpaqueToken,
} from '../budget/budget.service.js';
import { buildCartDto } from '../cart/cart.service.js';
import { calculateDeliveryEta } from '../eta/eta.service.js';
import { evaluateRestaurantAvailability } from '../restaurants/openHours.js';
import { toRestaurantDto } from '../restaurants/restaurants.service.js';
import { toOrderDto } from './orders.service.js';

const CHECKOUT_CONFIRM_AUDIENCE = 'twiggy-checkout-confirm';

interface CheckoutConfirmationClaims {
  sub: string;
  jti: string;
  cartId: string;
  restaurantId: string;
  deliveryAddress: string;
  deliveryLat: number | null;
  deliveryLng: number | null;
  activeHardBudgetInr: number | null;
  highValueReconfirmed: boolean;
  aud: typeof CHECKOUT_CONFIRM_AUDIENCE;
  iss: 'twiggy-api';
  exp?: number;
}

type TxFailure = {
  ok: false;
  statusCode: number;
  code: ApiErrorCode;
  message: string;
  details?: Record<string, unknown>;
};

type TxOutcome<T> = { ok: true; data: T } | TxFailure;

function validateCartSafetyAndAvailability(
  cart: CartRecord,
  user: UserRecord,
  config: AppConfig,
): TxFailure | null {
  if (!cart.restaurant || cart.items.length === 0) {
    return {
      ok: false,
      statusCode: 422,
      code: 'CART_EMPTY',
      message: 'Your active cart is empty.',
    };
  }

  const availability = evaluateRestaurantAvailability(
    cart.restaurant.isOpen,
    cart.restaurant.openHours,
    {
      enforceOpenHoursClock: config.enforceOpenHoursClock,
      referenceTimezone: config.referenceTimezone,
    },
  );
  if (!availability.isCurrentlyOpen) {
    return {
      ok: false,
      statusCode: 422,
      code: 'RESTAURANT_CLOSED',
      message: availability.reason ?? `Restaurant ${cart.restaurant.name} is currently closed.`,
      details: { restaurantId: cart.restaurant.id },
    };
  }

  for (const item of cart.items) {
    if (!isDishDietCompatible(item.dish, user.diet)) {
      return {
        ok: false,
        statusCode: 422,
        code: 'DIET_VIOLATION',
        message: `Cart item "${item.dish.name}" violates your ${user.diet} dietary preference.`,
        details: { dishId: item.dish.id },
      };
    }

    const allergenEval = evaluateDishAllergenSafety(item.dish, user.allergens);
    if (!allergenEval.safeToRecommendOrOrder) {
      return {
        ok: false,
        statusCode: 422,
        code: allergenEval.reasonCode === 'ALLERGEN_CONFLICT' ? 'ALLERGEN_CONFLICT' : 'ALLERGEN_UNCERTAIN',
        message:
          allergenEval.reasonCode === 'ALLERGEN_CONFLICT'
            ? `Cart item "${item.dish.name}" declares excluded allergen(s): ${allergenEval.matchedTrackedAllergens.join(', ')}.`
            : `Cannot verify allergens [${allergenEval.uncertainAllergens.join(', ')}] on "${item.dish.name}" because ingredients_available=false.`,
        details: { dishId: item.dish.id },
      };
    }
  }

  return null;
}

export class CheckoutService {
  constructor(
    private readonly repo: AppRepository,
    private readonly config: AppConfig,
  ) {}

  async previewCheckout(userId: string, input: CheckoutPreviewInput): Promise<CheckoutPreviewOutput> {
    const outcome = await this.repo.withTransaction<TxOutcome<CheckoutPreviewOutput>>(async (tx) => {
      const user = await tx.findUserById(userId);
      if (!user) {
        return { ok: false, statusCode: 404, code: 'NOT_FOUND', message: 'User not found.' };
      }

      const activeCart = await tx.getActiveCartForUpdate(userId);
      if (!activeCart) {
        return { ok: false, statusCode: 422, code: 'CART_EMPTY', message: 'Active cart is empty.' };
      }

      const safetyError = validateCartSafetyAndAvailability(activeCart, user, this.config);
      if (safetyError) {
        await tx.clearCartConfirmation(activeCart.id);
        return safetyError;
      }

      const deliveryAddress = (input.delivery_address ?? user.defaultAddress)?.trim();
      if (!deliveryAddress) {
        await tx.clearCartConfirmation(activeCart.id);
        return {
          ok: false,
          statusCode: 400,
          code: 'VALIDATION_ERROR',
          message: 'Delivery address is required before generating checkout preview.',
        };
      }

      const hasLatInput = input.delivery_lat !== undefined;
      const hasLngInput = input.delivery_lng !== undefined;
      if (hasLatInput !== hasLngInput) {
        await tx.clearCartConfirmation(activeCart.id);
        return {
          ok: false,
          statusCode: 400,
          code: 'VALIDATION_ERROR',
          message: 'Provide both delivery_lat and delivery_lng, or omit both.',
        };
      }

      const deliveryLat = hasLatInput ? input.delivery_lat! : user.defaultLat;
      const deliveryLng = hasLngInput ? input.delivery_lng! : user.defaultLng;

      let subtotalInr = 0;
      let prepMinutesMax = 0;
      for (const item of activeCart.items) {
        subtotalInr += item.dish.price * item.quantity;
        if (item.dish.prepMinutes > prepMinutesMax) prepMinutesMax = item.dish.prepMinutes;
      }

      const fees = calculateQuoteFees(
        subtotalInr,
        this.config.feeTaxConfig,
        this.config.feePolicyConfigured,
      );

      const userCoords =
        deliveryLat !== null && deliveryLng !== null ? { lat: deliveryLat, lng: deliveryLng } : null;
      const restaurantCoords = { lat: activeCart.restaurant!.lat, lng: activeCart.restaurant!.lng };
      const eta = calculateDeliveryEta(
        prepMinutesMax,
        restaurantCoords,
        userCoords,
        this.config.etaConfig,
      );

      const activeHardBudgetInr = input.hard_budget_inr ?? user.budgetLimitInr ?? null;
      if (activeHardBudgetInr !== null && fees.totalInr > activeHardBudgetInr) {
        await tx.clearCartConfirmation(activeCart.id);
        return {
          ok: false,
          statusCode: 422,
          code: 'BUDGET_EXCEEDED',
          message: `Quoted total ₹${fees.totalInr} exceeds your hard budget of ₹${activeHardBudgetInr}. Adjust your cart or explicitly confirm a higher budget.`,
          details: {
            totalInr: fees.totalInr,
            hardBudgetInr: activeHardBudgetInr,
            overageInr: fees.totalInr - activeHardBudgetInr,
          },
        };
      }

      const requiresHighValueReconfirmation = fees.totalInr > this.config.highValueConfirmThresholdInr;
      const highValueReconfirmed = input.high_value_reconfirmed === true;

      const expiresAt = new Date(Date.now() + this.config.confirmationTokenTtlSeconds * 1000);
      const tokenClaims: Omit<CheckoutConfirmationClaims, 'aud' | 'iss' | 'exp'> = {
        sub: userId,
        jti: randomUUID(),
        cartId: activeCart.id,
        restaurantId: activeCart.restaurantId!,
        deliveryAddress,
        deliveryLat,
        deliveryLng,
        activeHardBudgetInr,
        highValueReconfirmed,
      };

      const confirmationToken = jwt.sign(tokenClaims, this.config.sessionSecret, {
        algorithm: 'HS256',
        expiresIn: this.config.confirmationTokenTtlSeconds,
        audience: CHECKOUT_CONFIRM_AUDIENCE,
        issuer: 'twiggy-api',
      });

      const tokenHash = hashOpaqueToken(confirmationToken);
      const payloadHash = computeConfirmationPayloadHash({
        userId,
        cartId: activeCart.id,
        restaurantId: activeCart.restaurantId!,
        items: activeCart.items.map((item) => ({
          dishId: item.dishId,
          quantity: item.quantity,
          unitPriceInr: item.dish.price,
        })),
        subtotalInr: fees.subtotalInr,
        deliveryFeeInr: fees.deliveryFeeInr,
        taxInr: fees.taxInr,
        totalInr: fees.totalInr,
        activeHardBudgetInr,
        deliveryAddress,
        deliveryLat,
        deliveryLng,
        highValueReconfirmed,
      });

      await tx.setCartConfirmation(activeCart.id, {
        tokenHash,
        payloadHash,
        budgetInr: activeHardBudgetInr,
        expiresAt,
      });

      const cartDto = buildCartDto(activeCart, user, this.config);

      return {
        ok: true,
        data: {
          cartId: activeCart.id,
          restaurant: toRestaurantDto(activeCart.restaurant!, this.config).dto,
          items: cartDto.items,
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
          deliveryAddress,
          deliveryLat,
          deliveryLng,
          activeHardBudgetInr,
          requiresHighValueReconfirmation,
          highValueThresholdInr: this.config.highValueConfirmThresholdInr,
          confirmationToken,
          confirmationExpiresAt: expiresAt.toISOString(),
          allergenDisclaimer: ALLERGEN_SAFETY_DISCLAIMER,
        },
      };
    });

    if (!outcome.ok) {
      throw new AppError(outcome.statusCode, outcome.code, outcome.message, outcome.details);
    }
    return outcome.data;
  }

  async confirmOrder(
    userId: string,
    input: ConfirmOrderInput,
  ): Promise<{ order: OrderDto; idempotentReplay: boolean }> {
    let decodedClaims: CheckoutConfirmationClaims;
    try {
      const raw = jwt.verify(input.confirmation_token, this.config.sessionSecret, {
        algorithms: ['HS256'],
        audience: CHECKOUT_CONFIRM_AUDIENCE,
        issuer: 'twiggy-api',
      });
      if (typeof raw === 'string' || raw.sub !== userId) {
        throw new AppError(
          403,
          'CONFIRMATION_TOKEN_INVALID',
          'Confirmation token does not belong to the authenticated user.',
        );
      }
      decodedClaims = raw as unknown as CheckoutConfirmationClaims;
    } catch (err) {
      if (err instanceof AppError) throw err;
      if (err instanceof jwt.TokenExpiredError) {
        throw new AppError(
          409,
          'CONFIRMATION_EXPIRED',
          'Checkout confirmation token has expired. Request a fresh checkout preview.',
        );
      }
      throw new AppError(400, 'CONFIRMATION_TOKEN_INVALID', 'Invalid checkout confirmation token.');
    }

    const presentedTokenHash = hashOpaqueToken(input.confirmation_token);

    const outcome = await this.repo.withTransaction<
      TxOutcome<{ order: OrderDto; idempotentReplay: boolean }>
    >(async (tx) => {
      // Idempotency protection: check existing order BEFORE failing on checked-out cart.
      const existingOrder = await tx.findOrderByIdempotencyKey(userId, input.idempotency_key);
      if (existingOrder) {
        if (existingOrder.cartId === decodedClaims.cartId) {
          return {
            ok: true,
            data: { order: toOrderDto(existingOrder), idempotentReplay: true },
          };
        }
        return {
          ok: false,
          statusCode: 409,
          code: 'DUPLICATE_ORDER',
          message: 'Idempotency key has already been used for a different order.',
          details: { existingOrderId: existingOrder.id },
        };
      }

      const user = await tx.findUserById(userId);
      if (!user) {
        return { ok: false, statusCode: 404, code: 'NOT_FOUND', message: 'User not found.' };
      }

      const activeCart = await tx.getActiveCartForUpdate(userId);
      if (!activeCart) {
        return {
          ok: false,
          statusCode: 409,
          code: 'CONFIRMATION_INVALIDATED',
          message: 'No active cart matches this confirmation token.',
        };
      }

      if (activeCart.id !== decodedClaims.cartId) {
        await tx.clearCartConfirmation(activeCart.id);
        return {
          ok: false,
          statusCode: 409,
          code: 'CONFIRMATION_INVALIDATED',
          message: 'Confirmation token does not match the current active cart.',
        };
      }

      if (!activeCart.pendingConfirmationTokenHash || !activeCart.pendingConfirmationPayloadHash) {
        return {
          ok: false,
          statusCode: 409,
          code: 'CONFIRMATION_INVALIDATED',
          message:
            'Confirmation token was invalidated (cart modified, budget updated, or already consumed). Please generate a fresh checkout preview.',
        };
      }

      if (activeCart.pendingConfirmationTokenHash !== presentedTokenHash) {
        await tx.clearCartConfirmation(activeCart.id);
        return {
          ok: false,
          statusCode: 409,
          code: 'CONFIRMATION_TOKEN_INVALID',
          message: 'Confirmation token is stale or superseded by a newer preview.',
        };
      }

      if (
        !activeCart.pendingConfirmationExpiresAt ||
        activeCart.pendingConfirmationExpiresAt.getTime() <= Date.now()
      ) {
        await tx.clearCartConfirmation(activeCart.id);
        return {
          ok: false,
          statusCode: 409,
          code: 'CONFIRMATION_EXPIRED',
          message: 'Checkout confirmation expired. Request a new checkout preview.',
        };
      }

      const safetyError = validateCartSafetyAndAvailability(activeCart, user, this.config);
      if (safetyError) {
        await tx.clearCartConfirmation(activeCart.id);
        return safetyError;
      }

      let subtotalInr = 0;
      let prepMinutesMax = 0;
      for (const item of activeCart.items) {
        subtotalInr += item.dish.price * item.quantity;
        if (item.dish.prepMinutes > prepMinutesMax) prepMinutesMax = item.dish.prepMinutes;
      }

      const fees = calculateQuoteFees(
        subtotalInr,
        this.config.feeTaxConfig,
        this.config.feePolicyConfigured,
      );

      // Budget consistency check: neither current profile budget nor caller-passed hard_budget_inr
      // may exceed the total or silently mismatch the quoted confirmation budget.
      const effectiveBudgetInr = input.hard_budget_inr ?? user.budgetLimitInr ?? null;
      if (effectiveBudgetInr !== null && fees.totalInr > effectiveBudgetInr) {
        await tx.clearCartConfirmation(activeCart.id);
        return {
          ok: false,
          statusCode: 422,
          code: 'BUDGET_EXCEEDED',
          message: `Order total ₹${fees.totalInr} exceeds your budget of ₹${effectiveBudgetInr}. Request a fresh checkout preview after reviewing your budget.`,
          details: { totalInr: fees.totalInr, hardBudgetInr: effectiveBudgetInr },
        };
      }

      if (
        activeCart.pendingConfirmationBudgetInr !== decodedClaims.activeHardBudgetInr ||
        (input.hard_budget_inr !== undefined &&
          input.hard_budget_inr !== activeCart.pendingConfirmationBudgetInr)
      ) {
        await tx.clearCartConfirmation(activeCart.id);
        return {
          ok: false,
          statusCode: 409,
          code: 'QUOTE_STALE',
          message: 'Budget changed since checkout preview. Generate a fresh quote before confirming.',
        };
      }

      const livePayloadHash = computeConfirmationPayloadHash({
        userId,
        cartId: activeCart.id,
        restaurantId: activeCart.restaurantId!,
        items: activeCart.items.map((item) => ({
          dishId: item.dishId,
          quantity: item.quantity,
          unitPriceInr: item.dish.price,
        })),
        subtotalInr: fees.subtotalInr,
        deliveryFeeInr: fees.deliveryFeeInr,
        taxInr: fees.taxInr,
        totalInr: fees.totalInr,
        activeHardBudgetInr: activeCart.pendingConfirmationBudgetInr,
        deliveryAddress: decodedClaims.deliveryAddress,
        deliveryLat: decodedClaims.deliveryLat,
        deliveryLng: decodedClaims.deliveryLng,
        highValueReconfirmed: decodedClaims.highValueReconfirmed,
      });

      if (livePayloadHash !== activeCart.pendingConfirmationPayloadHash) {
        await tx.clearCartConfirmation(activeCart.id);
        return {
          ok: false,
          statusCode: 409,
          code: 'QUOTE_STALE',
          message:
            'Cart contents, prices, or checkout details changed since preview. Request a new checkout preview.',
        };
      }

      if (
        fees.totalInr > this.config.highValueConfirmThresholdInr &&
        !decodedClaims.highValueReconfirmed
      ) {
        await tx.clearCartConfirmation(activeCart.id);
        return {
          ok: false,
          statusCode: 422,
          code: 'CONFIRMATION_REQUIRED',
          message: `Order total ₹${fees.totalInr} exceeds high-value threshold ₹${this.config.highValueConfirmThresholdInr}. Explicit high_value_reconfirmed=true checkout preview is required.`,
          details: {
            totalInr: fees.totalInr,
            highValueThresholdInr: this.config.highValueConfirmThresholdInr,
          },
        };
      }

      const userCoords =
        decodedClaims.deliveryLat !== null && decodedClaims.deliveryLng !== null
          ? { lat: decodedClaims.deliveryLat, lng: decodedClaims.deliveryLng }
          : null;
      const eta = calculateDeliveryEta(
        prepMinutesMax,
        { lat: activeCart.restaurant!.lat, lng: activeCart.restaurant!.lng },
        userCoords,
        this.config.etaConfig,
      );

      const now = new Date();
      const created = await tx.createOrderFromCheckout({
        userId,
        restaurantId: activeCart.restaurantId!,
        cartId: activeCart.id,
        deliveryAddress: decodedClaims.deliveryAddress,
        deliveryLat: decodedClaims.deliveryLat,
        deliveryLng: decodedClaims.deliveryLng,
        subtotalInr: fees.subtotalInr,
        deliveryFeeInr: fees.deliveryFeeInr,
        taxInr: fees.taxInr,
        totalInr: fees.totalInr,
        prepMinutesMax: eta.prepMinutesMax,
        estimatedTravelMinutes: eta.estimatedTravelMinutes,
        estimatedEtaMinutes: eta.estimatedEtaMinutes,
        idempotencyKey: input.idempotency_key,
        confirmedAt: now,
        items: activeCart.items.map((item) => ({
          dishId: item.dishId,
          dishNameSnapshot: item.dish.name,
          vegTypeSnapshot: item.dish.vegType,
          jainFriendlySnapshot: item.dish.jainFriendly,
          allergensSnapshot: [...item.dish.allergens],
          ingredientsAvailableSnapshot: item.dish.ingredientsAvailable,
          allergenMetadataStatusSnapshot: item.dish.allergenMetadataStatus,
          unitPriceInr: item.dish.price,
          quantity: item.quantity,
          lineTotalInr: item.dish.price * item.quantity,
        })),
      });

      await tx.clearCartConfirmation(activeCart.id);
      await tx.updateCartState(activeCart.id, { status: 'CHECKED_OUT' });

      return {
        ok: true,
        data: {
          order: toOrderDto(created),
          idempotentReplay: false,
        },
      };
    });

    if (!outcome.ok) {
      throw new AppError(outcome.statusCode, outcome.code, outcome.message, outcome.details);
    }

    return outcome.data;
  }
}
