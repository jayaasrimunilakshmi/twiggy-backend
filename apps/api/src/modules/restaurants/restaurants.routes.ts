import { Router } from 'express';
import { z } from 'zod';
import {
  CitySchema,
  CuisineSchema,
  RestaurantIdSchema,
  RestaurantSearchQuerySchema,
} from '@twiggy/shared';
import type { AppConfig } from '../../config/env.js';
import { AppError } from '../../lib/errors.js';
import { rejectCallerUserIdMiddleware, requireMcpServiceAuth } from '../../middleware/auth.js';
import type { RestaurantsService } from './restaurants.service.js';

const HttpRestaurantSearchQuerySchema = z.object({
  city: CitySchema.optional(),
  cuisine: CuisineSchema.optional(),
  q: z.string().trim().max(100).optional(),
  openOnly: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .optional(),
  priceBand: z.coerce.number().int().min(1).max(4).optional(),
  minRating: z.coerce.number().min(0).max(5).optional(),
  limit: z.coerce.number().int().min(1).max(120).default(20),
  offset: z.coerce.number().int().min(0).default(0),
});

export function createRestaurantsRouter(
  restaurantsService: RestaurantsService,
  config: AppConfig,
): Router {
  const router = Router();

  router.get('/restaurants', rejectCallerUserIdMiddleware, async (req, res) => {
    const parsed = HttpRestaurantSearchQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Invalid restaurant search filters.', {
        issues: parsed.error.issues,
      });
    }

    const result = await restaurantsService.searchRestaurants(
      RestaurantSearchQuerySchema.parse(parsed.data),
    );
    res.status(200).json(result);
  });

  router.get('/restaurants/:id', rejectCallerUserIdMiddleware, async (req, res) => {
    const parsedId = RestaurantIdSchema.safeParse(req.params.id);
    if (!parsedId.success) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Invalid restaurant ID format.', {
        issues: parsedId.error.issues,
      });
    }

    const result = await restaurantsService.getRestaurantById(parsedId.data);
    res.status(200).json(result);
  });

  router.post(
    '/internal/mcp/restaurants/search',
    requireMcpServiceAuth(config),
    async (req, res) => {
      const parsed = RestaurantSearchQuerySchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid restaurant search payload.', {
          issues: parsed.error.issues,
        });
      }
      const result = await restaurantsService.searchRestaurants(parsed.data);
      res.status(200).json(result);
    },
  );

  return router;
}
