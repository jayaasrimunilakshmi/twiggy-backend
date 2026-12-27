import { createHash } from 'node:crypto';
import type { ConfigurableFeeTaxConfig } from '@twiggy/shared';

export interface FeeBreakdown {
  subtotalInr: number;
  deliveryFeeInr: number;
  taxInr: number;
  totalInr: number;
  feePolicyConfigured: boolean;
}

/**
 * Calculates quote totals strictly from server-side configurable rules.
 * Defaults to 0 fees / 0 taxes when unconfigured (`feePolicyConfigured = false`)
 * so unverified fees/taxes are never fabricated.
 */
export function calculateQuoteFees(
  subtotalInr: number,
  config: ConfigurableFeeTaxConfig,
  feePolicyConfigured: boolean,
): FeeBreakdown {
  if (subtotalInr <= 0) {
    return {
      subtotalInr: 0,
      deliveryFeeInr: 0,
      taxInr: 0,
      totalInr: 0,
      feePolicyConfigured,
    };
  }

  const freeDelivery =
    config.freeDeliverySubtotalThresholdInr !== null &&
    subtotalInr >= config.freeDeliverySubtotalThresholdInr;
  const deliveryBase = freeDelivery ? 0 : config.flatDeliveryFeeInr;
  const deliveryFeeInr = deliveryBase + config.packagingFeeInr;
  const taxInr = Math.round((subtotalInr * config.taxRatePercent) / 100);
  const totalInr = subtotalInr + deliveryFeeInr + taxInr;

  return {
    subtotalInr,
    deliveryFeeInr,
    taxInr,
    totalInr,
    feePolicyConfigured,
  };
}

export interface ConfirmationPayloadBindingInput {
  userId: string;
  cartId: string;
  restaurantId: string;
  items: ReadonlyArray<{ dishId: string; quantity: number; unitPriceInr: number }>;
  subtotalInr: number;
  deliveryFeeInr: number;
  taxInr: number;
  totalInr: number;
  activeHardBudgetInr: number | null;
  deliveryAddress: string;
  deliveryLat: number | null;
  deliveryLng: number | null;
  highValueReconfirmed: boolean;
}

export function computeConfirmationPayloadHash(input: ConfirmationPayloadBindingInput): string {
  const canonicalItems = [...input.items]
    .sort((a, b) => a.dishId.localeCompare(b.dishId))
    .map((item) => ({
      dishId: item.dishId,
      quantity: item.quantity,
      unitPriceInr: item.unitPriceInr,
    }));

  const payload = JSON.stringify({
    userId: input.userId,
    cartId: input.cartId,
    restaurantId: input.restaurantId,
    items: canonicalItems,
    subtotalInr: input.subtotalInr,
    deliveryFeeInr: input.deliveryFeeInr,
    taxInr: input.taxInr,
    totalInr: input.totalInr,
    activeHardBudgetInr: input.activeHardBudgetInr,
    deliveryAddress: input.deliveryAddress,
    deliveryLat: input.deliveryLat,
    deliveryLng: input.deliveryLng,
    highValueReconfirmed: input.highValueReconfirmed,
  });

  return createHash('sha256').update(payload).digest('hex');
}

export function hashOpaqueToken(rawToken: string): string {
  return createHash('sha256').update(rawToken).digest('hex');
}
