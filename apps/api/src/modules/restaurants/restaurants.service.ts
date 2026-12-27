import {
  RestaurantSearchQuerySchema,
  sanitizeUntrustedDescription,
  type RestaurantDto,
  type RestaurantSearchQuery,
} from '@twiggy/shared';
import type { AppConfig } from '../../config/env.js';
import type { AppRepository, RestaurantRecord } from '../../db/repository.js';
import { AppError } from '../../lib/errors.js';
import { evaluateRestaurantAvailability, type OpenHoursEvaluation } from './openHours.js';

export function toRestaurantDto(record: RestaurantRecord, config: AppConfig): {
  dto: RestaurantDto;
  availability: OpenHoursEvaluation;
  injectionDetected: boolean;
} {
  const availability = evaluateRestaurantAvailability(record.isOpen, record.openHours, {
    enforceOpenHoursClock: config.enforceOpenHoursClock,
    referenceTimezone: config.referenceTimezone,
  });
  const sanitized = sanitizeUntrustedDescription(record.description);

  return {
    dto: {
      id: record.id,
      name: record.name,
      city: record.city,
      cuisine: record.cuisine,
      description: sanitized.displayText,
      descriptionUntrustedWarning: true,
      lat: record.lat,
      lng: record.lng,
      rating: record.rating,
      openHours: record.openHours,
      isOpen: availability.isCurrentlyOpen,
      priceBand: record.priceBand,
    },
    availability,
    injectionDetected: sanitized.injectionDetected,
  };
}

export class RestaurantsService {
  constructor(
    private readonly repo: AppRepository,
    private readonly config: AppConfig,
  ) {}

  async searchRestaurants(rawQuery: RestaurantSearchQuery): Promise<{
    restaurants: RestaurantDto[];
    total: number;
    limit: number;
    offset: number;
  }> {
    const query = RestaurantSearchQuerySchema.parse(rawQuery);
    const { items, total } = await this.repo.searchRestaurants(query);

    return {
      restaurants: items.map((r) => toRestaurantDto(r, this.config).dto),
      total,
      limit: query.limit,
      offset: query.offset,
    };
  }

  async getRestaurantById(restaurantId: string): Promise<{
    restaurant: RestaurantDto;
    availability: OpenHoursEvaluation;
  }> {
    const record = await this.repo.findRestaurantById(restaurantId);
    if (!record) {
      throw new AppError(404, 'NOT_FOUND', `Restaurant ${restaurantId} not found.`);
    }
    const mapped = toRestaurantDto(record, this.config);
    return {
      restaurant: mapped.dto,
      availability: mapped.availability,
    };
  }
}
