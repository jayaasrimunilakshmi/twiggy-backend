import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadAndValidateDataset } from '../../apps/api/src/db/seedData.js';

describe('dataset integrity and static migration validation', () => {
  it('loads and validates exact JSON/CSV parity and counts across 120 restaurants and 3,000 dishes', () => {
    const loaded = loadAndValidateDataset();

    expect(loaded.report.jsonCsvParityVerified).toBe(true);
    expect(loaded.report.restaurantCount).toBe(120);
    expect(loaded.report.dishCount).toBe(3000);
    expect(loaded.report.openRestaurantCount).toBe(111);
    expect(loaded.report.closedRestaurantCount).toBe(9);
    expect(loaded.report.closedRestaurantDishCount).toBe(225);
    expect(loaded.report.zeroSpiceDishCount).toBe(430);
    expect(loaded.report.emptyAllergenDishCount).toBe(875);
    expect(loaded.report.promptInjectionDescriptionCount).toBe(8);

    // Every seeded dish explicitly marks missing ingredients and partial allergen metadata
    for (const dish of loaded.dishes) {
      expect(dish.ingredientsAvailable).toBe(false);
      expect(dish.allergenMetadataStatus).toBe('DECLARED_PARTIAL');
    }
  });

  it('defines all 7 approved tables and the PostgreSQL partial unique index for active carts in migration SQL', () => {
    const sql = readFileSync(
      resolve(process.cwd(), 'apps/api/prisma/migrations/0001_init/migration.sql'),
      'utf8',
    );

    for (const table of [
      '"users"',
      '"restaurants"',
      '"dishes"',
      '"carts"',
      '"cart_items"',
      '"orders"',
      '"order_items"',
    ]) {
      expect(sql).toContain(`CREATE TABLE ${table}`);
    }

    expect(sql).toContain(
      'CREATE UNIQUE INDEX "carts_one_active_per_user_idx" ON "carts" ("user_id") WHERE "status" = \'ACTIVE\';',
    );
    expect(sql).toContain('CREATE INDEX "dishes_allergens_idx" ON "dishes" USING GIN ("allergens");');
    expect(sql).toContain('CREATE UNIQUE INDEX "orders_user_id_idempotency_key_key"');
    expect(sql).toContain('CHECK ("spice_level" BETWEEN 0 AND 5)');
  });
});
