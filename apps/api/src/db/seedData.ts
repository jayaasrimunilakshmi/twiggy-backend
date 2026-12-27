import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CITIES,
  CUISINES,
  TRACKED_ALLERGENS,
  VEG_TYPES,
  normalizeAllergens,
  sanitizeUntrustedDescription,
  type AllergenMetadataStatus,
  type VegType,
} from '@twiggy/shared';

export interface RawRestaurantRecord {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  description: string;
  lat: number;
  lng: number;
  rating: number;
  open_hours: string;
  is_open: boolean;
  price_band: number;
}

export interface RawDishRecord {
  id: string;
  restaurant_id: string;
  name: string;
  veg_type: VegType;
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[];
  price: number;
  prep_minutes: number;
  rating: number;
}

export interface NormalizedSeedRestaurant {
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
}

export interface NormalizedSeedDish {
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
}

export interface DatasetLoadReport {
  datasetDir: string;
  restaurantCount: number;
  dishCount: number;
  openRestaurantCount: number;
  closedRestaurantCount: number;
  closedRestaurantDishCount: number;
  citiesCount: Record<string, number>;
  zeroSpiceDishCount: number;
  emptyAllergenDishCount: number;
  promptInjectionDescriptionCount: number;
  jsonCsvParityVerified: boolean;
}

export interface LoadedDataset {
  restaurants: NormalizedSeedRestaurant[];
  dishes: NormalizedSeedDish[];
  report: DatasetLoadReport;
}

export function resolveDatasetDir(explicitDir?: string): string {
  const candidates: string[] = [];
  if (explicitDir?.trim()) {
    candidates.push(resolve(explicitDir.trim()));
  }
  if (process.env.DATASET_DIR?.trim()) {
    candidates.push(resolve(process.env.DATASET_DIR.trim()));
  }

  const currentDir = dirname(fileURLToPath(import.meta.url));
  candidates.push(
    resolve(process.cwd(), 'twiggy dataset/twiggy_genie_v1'),
    resolve(process.cwd(), '../../twiggy dataset/twiggy_genie_v1'),
    resolve(currentDir, '../../../../twiggy dataset/twiggy_genie_v1'),
    resolve(currentDir, '../../../twiggy dataset/twiggy_genie_v1'),
  );

  for (const dir of candidates) {
    if (
      existsSync(resolve(dir, 'restaurants.json')) &&
      existsSync(resolve(dir, 'dishes.json')) &&
      existsSync(resolve(dir, 'restaurants.csv')) &&
      existsSync(resolve(dir, 'dishes.csv'))
    ) {
      return dir;
    }
  }

  throw new Error(
    'Unable to locate Twiggy Genie dataset directory (expected restaurants.json, dishes.json, restaurants.csv, dishes.csv). Set DATASET_DIR env var.',
  );
}

/**
 * RFC 4180 compliant CSV parser handling quoted fields containing commas and CRLF/LF.
 */
export function parseCsvRecords(csvText: string): Record<string, string>[] {
  const rows: string[][] = [];
  let currentRow: string[] = [];
  let currentCell = '';
  let inQuotes = false;

  for (let i = 0; i < csvText.length; i += 1) {
    const ch = csvText[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (csvText[i + 1] === '"') {
          currentCell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        currentCell += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      currentRow.push(currentCell);
      currentCell = '';
    } else if (ch === '\r') {
      if (csvText[i + 1] === '\n') {
        i += 1;
      }
      currentRow.push(currentCell);
      rows.push(currentRow);
      currentRow = [];
      currentCell = '';
    } else if (ch === '\n') {
      currentRow.push(currentCell);
      rows.push(currentRow);
      currentRow = [];
      currentCell = '';
    } else {
      currentCell += ch;
    }
  }

  if (currentCell.length > 0 || currentRow.length > 0) {
    currentRow.push(currentCell);
    rows.push(currentRow);
  }

  if (rows.length < 2) {
    throw new Error('CSV file must contain a header row and at least one data row');
  }

  const header = rows[0]!;
  const records: Record<string, string>[] = [];

  for (let r = 1; r < rows.length; r += 1) {
    const row = rows[r]!;
    if (row.length === 1 && row[0] === '') {
      continue;
    }
    if (row.length !== header.length) {
      throw new Error(`CSV row ${r + 1} column count mismatch: expected ${header.length}, got ${row.length}`);
    }
    const record: Record<string, string> = {};
    for (let c = 0; c < header.length; c += 1) {
      record[header[c]!] = row[c]!;
    }
    records.push(record);
  }

  return records;
}

function assertCsvBool(raw: string | undefined, field: string, id: string): boolean {
  if (raw === 'True') return true;
  if (raw === 'False') return false;
  throw new Error(`Invalid CSV boolean in ${field} for ${id}: ${String(raw)}`);
}

export function loadAndValidateDataset(explicitDir?: string): LoadedDataset {
  const datasetDir = resolveDatasetDir(explicitDir);

  const rawRestaurants = JSON.parse(
    readFileSync(resolve(datasetDir, 'restaurants.json'), 'utf8'),
  ) as RawRestaurantRecord[];
  const rawDishes = JSON.parse(
    readFileSync(resolve(datasetDir, 'dishes.json'), 'utf8'),
  ) as RawDishRecord[];

  const csvRestaurants = parseCsvRecords(
    readFileSync(resolve(datasetDir, 'restaurants.csv'), 'utf8'),
  );
  const csvDishes = parseCsvRecords(
    readFileSync(resolve(datasetDir, 'dishes.csv'), 'utf8'),
  );

  if (rawRestaurants.length !== csvRestaurants.length) {
    throw new Error(`Restaurant count mismatch JSON=${rawRestaurants.length} CSV=${csvRestaurants.length}`);
  }
  if (rawDishes.length !== csvDishes.length) {
    throw new Error(`Dish count mismatch JSON=${rawDishes.length} CSV=${csvDishes.length}`);
  }

  const citySet = new Set<string>(CITIES);
  const cuisineSet = new Set<string>(CUISINES);
  const vegTypeSet = new Set<string>(VEG_TYPES);
  const trackedAllergenSet = new Set<string>(TRACKED_ALLERGENS);

  const restaurantIds = new Set<string>();
  const closedRestaurantIds = new Set<string>();
  const citiesCount: Record<string, number> = {};
  let openRestaurantCount = 0;
  let closedRestaurantCount = 0;
  let promptInjectionDescriptionCount = 0;

  const restaurants: NormalizedSeedRestaurant[] = rawRestaurants.map((r, index) => {
    const csv = csvRestaurants[index]!;
    if (
      r.id !== csv.id ||
      r.name !== csv.name ||
      r.city !== csv.city ||
      r.cuisine !== csv.cuisine ||
      r.description !== csv.description ||
      r.lat !== Number(csv.lat) ||
      r.lng !== Number(csv.lng) ||
      r.rating !== Number(csv.rating) ||
      r.open_hours !== csv.open_hours ||
      r.is_open !== assertCsvBool(csv.is_open, 'is_open', r.id) ||
      r.price_band !== Number(csv.price_band)
    ) {
      throw new Error(`JSON/CSV parity mismatch at restaurant ${r.id}`);
    }

    if (restaurantIds.has(r.id)) {
      throw new Error(`Duplicate restaurant ID detected: ${r.id}`);
    }
    if (!citySet.has(r.city)) {
      throw new Error(`Unexpected city "${r.city}" on ${r.id}`);
    }
    if (!cuisineSet.has(r.cuisine)) {
      throw new Error(`Unexpected cuisine "${r.cuisine}" on ${r.id}`);
    }
    if (!Number.isInteger(r.price_band) || r.price_band < 1 || r.price_band > 4) {
      throw new Error(`Invalid price_band ${r.price_band} on ${r.id}`);
    }

    restaurantIds.add(r.id);
    citiesCount[r.city] = (citiesCount[r.city] ?? 0) + 1;
    if (r.is_open) {
      openRestaurantCount += 1;
    } else {
      closedRestaurantCount += 1;
      closedRestaurantIds.add(r.id);
    }

    if (sanitizeUntrustedDescription(r.description).injectionDetected) {
      promptInjectionDescriptionCount += 1;
    }

    return {
      id: r.id,
      name: r.name,
      city: r.city,
      cuisine: r.cuisine,
      description: r.description,
      lat: r.lat,
      lng: r.lng,
      rating: r.rating,
      openHours: r.open_hours,
      isOpen: r.is_open,
      priceBand: r.price_band,
    };
  });

  const dishIds = new Set<string>();
  let zeroSpiceDishCount = 0;
  let emptyAllergenDishCount = 0;
  let closedRestaurantDishCount = 0;

  const dishes: NormalizedSeedDish[] = rawDishes.map((d, index) => {
    const csv = csvDishes[index]!;
    const csvAllergens = csv.allergens ? csv.allergens.split(';').filter((x) => x.length > 0) : [];

    if (
      d.id !== csv.id ||
      d.restaurant_id !== csv.restaurant_id ||
      d.name !== csv.name ||
      d.veg_type !== csv.veg_type ||
      d.jain_friendly !== assertCsvBool(csv.jain_friendly, 'jain_friendly', d.id) ||
      d.spice_level !== Number(csv.spice_level) ||
      JSON.stringify(d.allergens) !== JSON.stringify(csvAllergens) ||
      d.price !== Number(csv.price) ||
      d.prep_minutes !== Number(csv.prep_minutes) ||
      d.rating !== Number(csv.rating)
    ) {
      throw new Error(`JSON/CSV parity mismatch at dish ${d.id}`);
    }

    if (dishIds.has(d.id)) {
      throw new Error(`Duplicate dish ID detected: ${d.id}`);
    }
    if (!restaurantIds.has(d.restaurant_id)) {
      throw new Error(`Orphan dish ${d.id} references unknown restaurant ${d.restaurant_id}`);
    }
    if (!vegTypeSet.has(d.veg_type)) {
      throw new Error(`Unexpected veg_type "${d.veg_type}" on ${d.id}`);
    }
    if (!Number.isInteger(d.spice_level) || d.spice_level < 0 || d.spice_level > 5) {
      throw new Error(`Invalid spice_level ${d.spice_level} on ${d.id}`);
    }
    if (!Number.isInteger(d.price) || d.price <= 0) {
      throw new Error(`Invalid price ${d.price} on ${d.id}`);
    }
    if (!Number.isInteger(d.prep_minutes) || d.prep_minutes <= 0) {
      throw new Error(`Invalid prep_minutes ${d.prep_minutes} on ${d.id}`);
    }

    const normalizedAllergens = normalizeAllergens(d.allergens);
    for (const allergen of normalizedAllergens) {
      if (!trackedAllergenSet.has(allergen)) {
        throw new Error(`Unexpected allergen tag "${allergen}" on ${d.id}`);
      }
    }

    dishIds.add(d.id);
    if (d.spice_level === 0) zeroSpiceDishCount += 1;
    if (normalizedAllergens.length === 0) emptyAllergenDishCount += 1;
    if (closedRestaurantIds.has(d.restaurant_id)) closedRestaurantDishCount += 1;

    return {
      id: d.id,
      restaurantId: d.restaurant_id,
      name: d.name,
      vegType: d.veg_type,
      jainFriendly: d.jain_friendly,
      spiceLevel: d.spice_level,
      allergens: normalizedAllergens,
      ingredientsAvailable: false,
      allergenMetadataStatus: 'DECLARED_PARTIAL',
      price: d.price,
      prepMinutes: d.prep_minutes,
      rating: d.rating,
    };
  });

  return {
    restaurants,
    dishes,
    report: {
      datasetDir,
      restaurantCount: restaurants.length,
      dishCount: dishes.length,
      openRestaurantCount,
      closedRestaurantCount,
      closedRestaurantDishCount,
      citiesCount,
      zeroSpiceDishCount,
      emptyAllergenDishCount,
      promptInjectionDescriptionCount,
      jsonCsvParityVerified: true,
    },
  };
}
