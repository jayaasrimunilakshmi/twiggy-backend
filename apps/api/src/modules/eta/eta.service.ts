import type { ConfigurableEtaConfig } from '@twiggy/shared';

export interface Coordinates {
  lat: number;
  lng: number;
}

export interface EtaCalculationResult {
  prepMinutesMax: number;
  estimatedTravelMinutes: number | null;
  estimatedEtaMinutes: number | null;
  etaStatus: 'ESTIMATED' | 'ETA_UNAVAILABLE';
  etaNote: string;
}

const EARTH_RADIUS_KM = 6371;

function toRadians(deg: number): number {
  return (deg * Math.PI) / 180;
}

export function calculateHaversineKm(a: Coordinates, b: Coordinates): number {
  const dLat = toRadians(b.lat - a.lat);
  const dLng = toRadians(b.lng - a.lng);
  const lat1 = toRadians(a.lat);
  const lat2 = toRadians(b.lat);

  const sinLat = Math.sin(dLat / 2);
  const sinLng = Math.sin(dLng / 2);
  const h = sinLat * sinLat + Math.cos(lat1) * Math.cos(lat2) * sinLng * sinLng;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.sqrt(h));
}

/**
 * Explicitly separates kitchen preparation time (`prep_minutes`) from Delivery ETA.
 * Never invents travel speed or user coordinates: returns `ETA_UNAVAILABLE` if
 * either `etaConfig` or `userCoords` is absent.
 */
export function calculateDeliveryEta(
  prepMinutesMax: number,
  restaurantCoords: Coordinates | null,
  userCoords: Coordinates | null,
  etaConfig: ConfigurableEtaConfig | null,
): EtaCalculationResult {
  if (prepMinutesMax <= 0) {
    return {
      prepMinutesMax: 0,
      estimatedTravelMinutes: null,
      estimatedEtaMinutes: null,
      etaStatus: 'ETA_UNAVAILABLE',
      etaNote: 'Cart is empty; kitchen prep time and delivery ETA are not applicable.',
    };
  }

  if (!restaurantCoords || !userCoords) {
    return {
      prepMinutesMax,
      estimatedTravelMinutes: null,
      estimatedEtaMinutes: null,
      etaStatus: 'ETA_UNAVAILABLE',
      etaNote: `Kitchen prep time is ~${prepMinutesMax} min. Delivery ETA unavailable without user delivery coordinates.`,
    };
  }

  if (!etaConfig) {
    return {
      prepMinutesMax,
      estimatedTravelMinutes: null,
      estimatedEtaMinutes: null,
      etaStatus: 'ETA_UNAVAILABLE',
      etaNote: `Kitchen prep time is ~${prepMinutesMax} min. Delivery ETA travel model is not configured (ETA_SPEED_KMPH unset).`,
    };
  }

  const straightKm = calculateHaversineKm(restaurantCoords, userCoords);
  const roadKm = straightKm * etaConfig.roadMultiplier;
  const travelMinutes = Math.max(
    1,
    Math.ceil((roadKm / etaConfig.averageSpeedKmph) * 60) + etaConfig.dispatchBufferMinutes,
  );
  const totalEtaMinutes = prepMinutesMax + travelMinutes;

  return {
    prepMinutesMax,
    estimatedTravelMinutes: travelMinutes,
    estimatedEtaMinutes: totalEtaMinutes,
    etaStatus: 'ESTIMATED',
    etaNote: `Estimated ~${totalEtaMinutes} min total (${prepMinutesMax} min prep + ${travelMinutes} min configurable travel estimate over ~${roadKm.toFixed(1)} km).`,
  };
}
