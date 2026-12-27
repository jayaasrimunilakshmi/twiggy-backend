import { describe, expect, it } from 'vitest';
import { calculateQuoteFees, computeConfirmationPayloadHash } from '../../apps/api/src/modules/budget/budget.service.js';
import { calculateDeliveryEta, calculateHaversineKm } from '../../apps/api/src/modules/eta/eta.service.js';
import { evaluateRestaurantAvailability } from '../../apps/api/src/modules/restaurants/openHours.js';

describe('open hours, budget fee policy, and ETA separation', () => {
  it('handles normal and midnight-rollover restaurant open_hours accurately', () => {
    expect(
      evaluateRestaurantAvailability(false, '11:00-23:00', {
        enforceOpenHoursClock: true,
        referenceTimezone: 'UTC',
        now: new Date('2026-06-01T14:00:00Z'),
      }).isCurrentlyOpen,
    ).toBe(false);

    expect(
      evaluateRestaurantAvailability(true, '18:00-02:00', {
        enforceOpenHoursClock: true,
        referenceTimezone: 'UTC',
        now: new Date('2026-06-01T23:30:00Z'),
      }).isCurrentlyOpen,
    ).toBe(true);

    expect(
      evaluateRestaurantAvailability(true, '18:00-02:00', {
        enforceOpenHoursClock: true,
        referenceTimezone: 'UTC',
        now: new Date('2026-06-01T01:30:00Z'),
      }).isCurrentlyOpen,
    ).toBe(true);

    expect(
      evaluateRestaurantAvailability(true, '18:00-02:00', {
        enforceOpenHoursClock: true,
        referenceTimezone: 'UTC',
        now: new Date('2026-06-01T14:00:00Z'),
      }).isCurrentlyOpen,
    ).toBe(false);
  });

  it('defaults unconfigured fees and taxes to zero without fabricating formulas', () => {
    const unconfigured = calculateQuoteFees(
      450,
      {
        flatDeliveryFeeInr: 0,
        freeDeliverySubtotalThresholdInr: null,
        packagingFeeInr: 0,
        taxRatePercent: 0,
      },
      false,
    );
    expect(unconfigured).toEqual({
      subtotalInr: 450,
      deliveryFeeInr: 0,
      taxInr: 0,
      totalInr: 450,
      feePolicyConfigured: false,
    });

    const configuredBelowThreshold = calculateQuoteFees(
      400,
      {
        flatDeliveryFeeInr: 40,
        freeDeliverySubtotalThresholdInr: 500,
        packagingFeeInr: 15,
        taxRatePercent: 5,
      },
      true,
    );
    expect(configuredBelowThreshold).toEqual({
      subtotalInr: 400,
      deliveryFeeInr: 55,
      taxInr: 20,
      totalInr: 475,
      feePolicyConfigured: true,
    });

    const configuredFreeDelivery = calculateQuoteFees(
      600,
      {
        flatDeliveryFeeInr: 40,
        freeDeliverySubtotalThresholdInr: 500,
        packagingFeeInr: 15,
        taxRatePercent: 5,
      },
      true,
    );
    expect(configuredFreeDelivery).toEqual({
      subtotalInr: 600,
      deliveryFeeInr: 15,
      taxInr: 30,
      totalInr: 645,
      feePolicyConfigured: true,
    });
  });

  it('separates kitchen prep_minutes from ETA and avoids fabricating ETA when config or coords are absent', () => {
    const noCoords = calculateDeliveryEta(
      25,
      { lat: 12.9716, lng: 77.5946 },
      null,
      { averageSpeedKmph: 24, roadMultiplier: 1.25, dispatchBufferMinutes: 5 },
    );
    expect(noCoords.prepMinutesMax).toBe(25);
    expect(noCoords.estimatedEtaMinutes).toBeNull();
    expect(noCoords.etaStatus).toBe('ETA_UNAVAILABLE');

    const noConfig = calculateDeliveryEta(
      25,
      { lat: 12.9716, lng: 77.5946 },
      { lat: 12.9352, lng: 77.6245 },
      null,
    );
    expect(noConfig.prepMinutesMax).toBe(25);
    expect(noConfig.estimatedEtaMinutes).toBeNull();
    expect(noConfig.etaStatus).toBe('ETA_UNAVAILABLE');

    const estimated = calculateDeliveryEta(
      25,
      { lat: 12.9716, lng: 77.5946 },
      { lat: 12.9352, lng: 77.6245 },
      { averageSpeedKmph: 24, roadMultiplier: 1.25, dispatchBufferMinutes: 5 },
    );
    const dist = calculateHaversineKm(
      { lat: 12.9716, lng: 77.5946 },
      { lat: 12.9352, lng: 77.6245 },
    );
    expect(dist).toBeGreaterThan(4);
    expect(estimated.etaStatus).toBe('ESTIMATED');
    expect(estimated.prepMinutesMax).toBe(25);
    expect(estimated.estimatedTravelMinutes).toBeGreaterThan(15);
    expect(estimated.estimatedEtaMinutes).toBe(25 + estimated.estimatedTravelMinutes!);
  });

  it('produces order-independent confirmation payload hashes across dish lists', () => {
    const base = {
      userId: 'u1',
      cartId: 'c1',
      restaurantId: 'R001',
      subtotalInr: 500,
      deliveryFeeInr: 0,
      taxInr: 0,
      totalInr: 500,
      activeHardBudgetInr: 600,
      deliveryAddress: '100 Feet Road, Indiranagar, Bengaluru',
      deliveryLat: 12.97,
      deliveryLng: 77.64,
      highValueReconfirmed: false,
    };

    const h1 = computeConfirmationPayloadHash({
      ...base,
      items: [
        { dishId: 'D0002', quantity: 1, unitPriceInr: 200 },
        { dishId: 'D0001', quantity: 2, unitPriceInr: 150 },
      ],
    });
    const h2 = computeConfirmationPayloadHash({
      ...base,
      items: [
        { dishId: 'D0001', quantity: 2, unitPriceInr: 150 },
        { dishId: 'D0002', quantity: 1, unitPriceInr: 200 },
      ],
    });
    expect(h1).toBe(h2);
  });
});
