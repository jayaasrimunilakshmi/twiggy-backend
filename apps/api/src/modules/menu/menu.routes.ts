import { Router } from 'express';
import { z } from 'zod';
import {
  CitySchema,
  CuisineSchema,
  DishIdSchema,
  DishSearchQuerySchema,
  GetMenuInputSchema,
  RestaurantIdSchema,
  UserDietSchema,
} from '@twiggy/shared';
import type { AppConfig } from '../../config/env.js';
import { AppError } from '../../lib/errors.js';
import { rejectCallerUserIdMiddleware, requireMcpServiceAuth } from '../../middleware/auth.js';
import type { MenuService } from './menu.service.js';

const HttpDishSearchQuerySchema = z.object({
  city: CitySchema.optional(),
  cuisine: CuisineSchema.optional(),
  restaurantId: RestaurantIdSchema.optional(),
  q: z.string().trim().max(100).optional(),
  diet: UserDietSchema.optional(),
  excludeAllergens: z
    .union([z.string(), z.array(z.string())])
    .transform((val) =>
      (Array.isArray(val) ? val : val.split(','))
        .map((s) => s.trim())
        .filter((s) => s.length > 0),
    )
    .optional(),
  maxPrice: z.coerce.number().int().positive().optional(),
  minSpiceLevel: z.coerce.number().int().min(0).max(5).optional(),
  maxSpiceLevel: z.coerce.number().int().min(0).max(5).optional(),
  maxPrepMinutes: z.coerce.number().int().positive().optional(),
  openOnly: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  offset: z.coerce.number().int().min(0).default(0),
});

export function createMenuRouter(menuService: MenuService, config: AppConfig): Router {
  const router = Router();

  router.get('/restaurants/:id/menu', rejectCallerUserIdMiddleware, async (req, res) => {
    const parsed = GetMenuInputSchema.safeParse({ restaurant_id: req.params.id });
    if (!parsed.success) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Invalid restaurant ID.', {
        issues: parsed.error.issues,
      });
    }
    const result = await menuService.getMenu(parsed.data.restaurant_id);
    res.status(200).json(result);
  });

  router.get('/dishes', rejectCallerUserIdMiddleware, async (req, res) => {
    const parsed = HttpDishSearchQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Invalid dish search filters.', {
        issues: parsed.error.issues,
      });
    }
    const result = await menuService.searchDishes(DishSearchQuerySchema.parse(parsed.data));
    res.status(200).json(result);
  });

  router.get('/dishes/:id', rejectCallerUserIdMiddleware, async (req, res) => {
    const parsedId = DishIdSchema.safeParse(req.params.id);
    if (!parsedId.success) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Invalid dish ID format.', {
        issues: parsedId.error.issues,
      });
    }
    const result = await menuService.getDishById(parsedId.data);
    res.status(200).json(result);
  });

  router.post(
    '/internal/mcp/restaurants/:id/menu',
    requireMcpServiceAuth(config),
    async (req, res) => {
      const parsed = GetMenuInputSchema.safeParse({ restaurant_id: req.params.id });
      if (!parsed.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid restaurant ID.', {
          issues: parsed.error.issues,
        });
      }
      const result = await menuService.getMenu(parsed.data.restaurant_id);
      res.status(200).json(result);
    },
  );

  router.post('/internal/mcp/dishes/search', requireMcpServiceAuth(config), async (req, res) => {
    const parsed = DishSearchQuerySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Invalid dish search payload.', {
        issues: parsed.error.issues,
      });
    }
    const result = await menuService.searchDishes(parsed.data);
    res.status(200).json(result);
  });

  return router;
}
