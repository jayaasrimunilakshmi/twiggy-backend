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

const MULTILINGUAL_DISH_SYNONYMS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(biriyanai|biriyani|briyani|biriani|briyanai|biryani)\b/gi, 'biryani'],
  [/பிரியாணி/gu, 'biryani'],
  [/बिरयानी|बिरियानी/gu, 'biryani'],
  [/\b(thosai|dosai|doshai|dosa)\b/gi, 'dosa'],
  [/தோசை/gu, 'dosa'],
  [/डोसा/gu, 'dosa'],
  [/\b(idly|idli)\b/gi, 'idli'],
  [/இட்லி/gu, 'idli'],
  [/इडली/gu, 'idli'],
  [/\b(panner|panneer|paneer)\b/gi, 'paneer'],
  [/பன்னீர்/gu, 'paneer'],
  [/पनीर/gu, 'paneer'],
  [/\b(chiken|chickn|kozhi|koli|murgh)\b/gi, 'chicken'],
  [/கோழி|சிக்கன்/gu, 'chicken'],
  [/चिकन|मुर्ग/gu, 'chicken'],
  [/\b(muton|muttn|aattu)\b/gi, 'mutton'],
  [/மட்டன்/gu, 'mutton'],
  [/मटन/gu, 'mutton'],
  [/\b(meen|machli|machhli)\b/gi, 'fish'],
  [/மீன்/gu, 'fish'],
  [/मछली/gu, 'fish'],
  [/\b(iral|jhinga)\b/gi, 'prawn'],
  [/இறால்/gu, 'prawn'],
  [/झींगा/gu, 'prawn'],
  [/\b(nandu|kekda)\b/gi, 'crab'],
  [/நண்டு/gu, 'crab'],
  [/केकड़ा/gu, 'crab'],
  [/\b(muttai|anda|andaa)\b/gi, 'egg'],
  [/முட்டை/gu, 'egg'],
  [/अंडा|अंडे/gu, 'egg'],
  [/\b(parotta|porotta|paratha|parantha)\b/gi, 'paratha'],
  [/பரோட்டா|பராத்தா/gu, 'paratha'],
  [/पराठा|परांठा/gu, 'paratha'],
  [/\b(sadham|saatham|chawal|chaawal)\b/gi, 'rice'],
  [/சாதம்/gu, 'rice'],
  [/चावल/gu, 'rice'],
  [/\b(channa|chana|chole)\b/gi, 'chole'],
  [/छोले/gu, 'chole'],
  [/\b(bhature|bhatura|bature)\b/gi, 'bhature'],
  [/भटूरे|भटूरा/gu, 'bhature'],
  [/\b(noodle|noodels|noodls)\b/gi, 'noodles'],
  [/\b(manchurian|manchuriyan)\b/gi, 'manchurian'],
  [/\b(khichdi|kichdi|khichadi)\b/gi, 'khichdi'],
  [/\b(sambar|sambhar)\b/gi, 'sambar'],
];

const JAIN_KEYWORD_REGEX = /(?:^|[\s,!.?])(jain|ஜெயின்|जैन)(?=$|[\s,!.?])/giu;
const VEG_KEYWORD_REGEX =
  /(?:^|[\s,!.?])(pure\s+veg|veg|vegetarian|saiva|saivam|shakahari|shaakahari|சைவம்|சைவ|शाकाहारी)(?=$|[\s,!.?])/giu;
const NON_DISH_FILLER_REGEX =
  /(?:^|[\s,!.?])(food|saapadu|sapadu|khana|khaana|venum|chahiye|ipo|ippo|abhi|please|pls|dish|dishes|item|items|option|options)(?=$|[\s,!.?])/giu;

export function normalizeMultilingualDishQuery(query: DishSearchQuery): DishSearchQuery {
  if (!query.q || query.q.trim().length === 0) {
    return query;
  }

  let normalized = query.q.trim();
  let inferredDiet: DishSearchQuery['diet'] = query.diet;

  JAIN_KEYWORD_REGEX.lastIndex = 0;
  if (JAIN_KEYWORD_REGEX.test(normalized)) {
    inferredDiet = 'jain';
    JAIN_KEYWORD_REGEX.lastIndex = 0;
    normalized = normalized.replace(JAIN_KEYWORD_REGEX, ' ');
  }
  VEG_KEYWORD_REGEX.lastIndex = 0;
  if (VEG_KEYWORD_REGEX.test(normalized)) {
    if (!inferredDiet || inferredDiet === 'nonveg') {
      inferredDiet = 'veg';
    }
    VEG_KEYWORD_REGEX.lastIndex = 0;
    normalized = normalized.replace(VEG_KEYWORD_REGEX, ' ');
  }
  NON_DISH_FILLER_REGEX.lastIndex = 0;
  normalized = normalized.replace(NON_DISH_FILLER_REGEX, ' ');

  for (const [pattern, replacement] of MULTILINGUAL_DISH_SYNONYMS) {
    normalized = normalized.replace(pattern, replacement);
  }

  normalized = normalized.replace(/\s+/g, ' ').trim();

  return {
    ...query,
    ...(inferredDiet !== undefined ? { diet: inferredDiet } : {}),
    ...(normalized.length > 0 ? { q: normalized } : { q: undefined }),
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
    const parsedQuery = DishSearchQuerySchema.parse(rawQuery);
    const query = normalizeMultilingualDishQuery(parsedQuery);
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
