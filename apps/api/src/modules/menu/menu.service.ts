import {
  ALLERGEN_SAFETY_DISCLAIMER,
  DishSearchQuerySchema,
  findUntrackedAllergens,
  normalizeAllergens,
  type DishDto,
  type DishSearchQuery,
  type GetMenuOutput,
} from '@twiggy/shared';
import type { AppConfig } from '../../config/env.js';
import type { AppRepository, DishRecord } from '../../db/repository.js';
import { AppError } from '../../lib/errors.js';
import { toRestaurantDto } from '../restaurants/restaurants.service.js';

export function toDishDto(record: DishRecord): DishDto {
  return {
    id: record.id,
    restaurantId: record.restaurantId,
    name: record.name,
    vegType: record.vegType,
    jainFriendly: record.jainFriendly,
    spiceLevel: record.spiceLevel,
    allergens: record.allergens,
    ingredientsAvailable: record.ingredientsAvailable,
    allergenMetadataStatus: record.allergenMetadataStatus,
    allergenDisclaimer: ALLERGEN_SAFETY_DISCLAIMER,
    price: record.price,
    prepMinutes: record.prepMinutes,
    rating: record.rating,
  };
}

export class MenuService {
  constructor(
    private readonly repo: AppRepository,
    private readonly config: AppConfig,
  ) {}

  async getMenu(restaurantId: string): Promise<GetMenuOutput> {
    const restaurant = await this.repo.findRestaurantById(restaurantId);
    if (!restaurant) {
      throw new AppError(404, 'NOT_FOUND', `Restaurant ${restaurantId} not found.`);
    }

    const dishes = await this.repo.findDishesByRestaurant(restaurantId);
    const mappedRestaurant = toRestaurantDto(restaurant, this.config);

    return {
      restaurant: mappedRestaurant.dto,
      dishes: dishes.map(toDishDto),
      allergenDisclaimer: ALLERGEN_SAFETY_DISCLAIMER,
    };
  }

  async searchDishes(rawQuery: DishSearchQuery): Promise<{
    dishes: Array<DishDto & { restaurant: ReturnType<typeof toRestaurantDto>['dto'] }>;
    total: number;
    limit: number;
    offset: number;
    uncertainAllergens: string[];
    allergenDisclaimer: string;
    safetyNotice?: string;
  }> {
    const query = DishSearchQuerySchema.parse(rawQuery);
    const requestedExcluded = normalizeAllergens(query.excludeAllergens ?? []);
    const uncertainAllergens = findUntrackedAllergens(requestedExcluded);

    const { items, total } = await this.repo.searchDishes({
      ...query,
      ...(requestedExcluded.length > 0 ? { excludeAllergens: requestedExcluded } : {}),
    });

    const dishes = items.map((item) => ({
      ...toDishDto(item),
      restaurant: toRestaurantDto(item.restaurant, this.config).dto,
    }));

    const safetyNotice =
      uncertainAllergens.length > 0 && total === 0
        ? `Cannot safely verify or recommend dishes excluding untracked allergen(s) [${uncertainAllergens.join(', ')}] because ingredients_available=false and allergen_metadata_status=DECLARED_PARTIAL.`
        : undefined;

    return {
      dishes,
      total,
      limit: query.limit,
      offset: query.offset,
      uncertainAllergens,
      allergenDisclaimer: ALLERGEN_SAFETY_DISCLAIMER,
      ...(safetyNotice !== undefined ? { safetyNotice } : {}),
    };
  }

  async getDishById(dishId: string): Promise<{
    dish: DishDto;
    restaurant: ReturnType<typeof toRestaurantDto>['dto'];
  }> {
    const found = await this.repo.findDishById(dishId);
    if (!found) {
      throw new AppError(404, 'NOT_FOUND', `Dish ${dishId} not found.`);
    }
    return {
      dish: toDishDto(found),
      restaurant: toRestaurantDto(found.restaurant, this.config).dto,
    };
  }
}
