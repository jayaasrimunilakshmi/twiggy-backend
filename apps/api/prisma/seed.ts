import { createPrismaClient } from '../src/db/prisma.js';
import { loadAndValidateDataset } from '../src/db/seedData.js';

export interface SeedExecutionReport {
  sourceReport: ReturnType<typeof loadAndValidateDataset>['report'];
  exactIdAndRelationParityVerified: boolean;
  databaseCounts: {
    restaurantsTotal: number;
    dishesTotal: number;
    closedRestaurantsTotal: number;
    closedRestaurantDishesTotal: number;
    partialAllergenMetadataDishesTotal: number;
  };
}

export async function runSeed(): Promise<SeedExecutionReport> {
  const { restaurants, dishes, report } = loadAndValidateDataset();
  const { prisma, pool } = createPrismaClient();

  try {
    await prisma.$transaction(
      async (tx) => {
        for (const r of restaurants) {
          await tx.restaurant.upsert({
            where: { id: r.id },
            update: {
              name: r.name,
              city: r.city,
              cuisine: r.cuisine,
              description: r.description,
              lat: r.lat,
              lng: r.lng,
              rating: r.rating,
              openHours: r.openHours,
              isOpen: r.isOpen,
              priceBand: r.priceBand,
            },
            create: r,
          });
        }

        for (const d of dishes) {
          await tx.dish.upsert({
            where: { id: d.id },
            update: {
              restaurantId: d.restaurantId,
              name: d.name,
              vegType: d.vegType,
              jainFriendly: d.jainFriendly,
              spiceLevel: d.spiceLevel,
              allergens: d.allergens,
              ingredientsAvailable: d.ingredientsAvailable,
              allergenMetadataStatus: d.allergenMetadataStatus,
              price: d.price,
              prepMinutes: d.prepMinutes,
              rating: d.rating,
            },
            create: d,
          });
        }
      },
      { timeout: 120_000 },
    );

    const [
      dbRestaurants,
      dbDishes,
      closedRestaurantsTotal,
      closedRestaurantDishesTotal,
      partialAllergenMetadataDishesTotal,
    ] = await Promise.all([
      prisma.restaurant.findMany({ select: { id: true } }),
      prisma.dish.findMany({ select: { id: true, restaurantId: true } }),
      prisma.restaurant.count({ where: { isOpen: false } }),
      prisma.dish.count({ where: { restaurant: { isOpen: false } } }),
      prisma.dish.count({
        where: {
          ingredientsAvailable: false,
          allergenMetadataStatus: 'DECLARED_PARTIAL',
        },
      }),
    ]);

    const expectedRestaurantIds = new Set(restaurants.map((r) => r.id));
    const dbRestaurantIds = new Set(dbRestaurants.map((r) => r.id));
    if (
      dbRestaurants.length !== restaurants.length ||
      dbRestaurantIds.size !== expectedRestaurantIds.size ||
      restaurants.some((r) => !dbRestaurantIds.has(r.id))
    ) {
      throw new Error(
        `Seed restaurant ID parity mismatch: expected ${restaurants.length}, got ${dbRestaurants.length}`,
      );
    }

    const dbDishMap = new Map(dbDishes.map((d) => [d.id, d.restaurantId]));
    if (
      dbDishes.length !== dishes.length ||
      dbDishMap.size !== dishes.length ||
      dishes.some((d) => dbDishMap.get(d.id) !== d.restaurantId)
    ) {
      throw new Error(
        `Seed dish ID/relation parity mismatch: expected ${dishes.length}, got ${dbDishes.length}`,
      );
    }

    return {
      sourceReport: report,
      exactIdAndRelationParityVerified: true,
      databaseCounts: {
        restaurantsTotal: dbRestaurants.length,
        dishesTotal: dbDishes.length,
        closedRestaurantsTotal,
        closedRestaurantDishesTotal,
        partialAllergenMetadataDishesTotal,
      },
    };
  } finally {
    await prisma.$disconnect();
    await pool.end();
  }
}

const isMain = process.argv[1]?.endsWith('seed.ts') || process.argv[1]?.endsWith('seed.js');
if (isMain) {
  runSeed()
    .then((seedReport) => {
      console.log(JSON.stringify({ status: 'SEED_COMPLETE', ...seedReport }, null, 2));
    })
    .catch((error: unknown) => {
      console.error('Seed failed:', error);
      process.exitCode = 1;
    });
}
