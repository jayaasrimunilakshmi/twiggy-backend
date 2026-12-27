import { Router } from 'express';
import {
  AddToCartInputSchema,
  DishIdSchema,
  UpdateCartItemInputSchema,
} from '@twiggy/shared';
import type { AppConfig } from '../../config/env.js';
import { AppError } from '../../lib/errors.js';
import type { TokenRevocationStore } from '../../lib/tokens.js';
import {
  requireBrowserAuth,
  requireCsrfForCookieMutation,
  requireMcpServiceAuth,
} from '../../middleware/auth.js';
import type { CartService } from './cart.service.js';

export function createCartRouter(
  cartService: CartService,
  config: AppConfig,
  revocationStore: TokenRevocationStore,
): Router {
  const router = Router();
  const browserAuth = requireBrowserAuth(config, revocationStore);
  const csrfCheck = requireCsrfForCookieMutation(config);
  const mcpAuth = requireMcpServiceAuth(config);

  router.get('/cart', browserAuth, async (req, res) => {
    const cart = await cartService.getCart(req.auth!.userId);
    res.status(200).json({ cart });
  });

  router.post('/cart/items', browserAuth, csrfCheck, async (req, res) => {
    const parsed = AddToCartInputSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Invalid add-to-cart request.', {
        issues: parsed.error.issues,
      });
    }
    const cart = await cartService.addToCart(req.auth!.userId, parsed.data);
    res.status(200).json({ cart });
  });

  router.patch('/cart/items/:dishId', browserAuth, csrfCheck, async (req, res) => {
    const parsed = UpdateCartItemInputSchema.safeParse({
      dish_id: req.params.dishId,
      quantity: req.body?.quantity,
    });
    if (!parsed.success) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Invalid update-cart-item request.', {
        issues: parsed.error.issues,
      });
    }
    const cart = await cartService.updateCartItem(req.auth!.userId, parsed.data);
    res.status(200).json({ cart });
  });

  router.delete('/cart/items/:dishId', browserAuth, csrfCheck, async (req, res) => {
    const parsedId = DishIdSchema.safeParse(req.params.dishId);
    if (!parsedId.success) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Invalid dish ID.', {
        issues: parsedId.error.issues,
      });
    }
    const cart = await cartService.removeCartItem(req.auth!.userId, parsedId.data);
    res.status(200).json({ cart });
  });

  router.post('/cart/abandon', browserAuth, csrfCheck, async (req, res) => {
    const cart = await cartService.abandonCart(req.auth!.userId);
    res.status(200).json({ cart });
  });

  // Service-to-service routes for MCP server delegation
  router.get('/internal/mcp/cart', mcpAuth, async (req, res) => {
    const cart = await cartService.getCart(req.auth!.userId);
    res.status(200).json({ cart });
  });

  router.post('/internal/mcp/cart/items', mcpAuth, async (req, res) => {
    const parsed = AddToCartInputSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Invalid add_to_cart payload.', {
        issues: parsed.error.issues,
      });
    }
    const cart = await cartService.addToCart(req.auth!.userId, parsed.data);
    res.status(200).json({ cart });
  });

  router.patch('/internal/mcp/cart/items', mcpAuth, async (req, res) => {
    const parsed = UpdateCartItemInputSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Invalid update_cart_item payload.', {
        issues: parsed.error.issues,
      });
    }
    const cart = await cartService.updateCartItem(req.auth!.userId, parsed.data);
    res.status(200).json({ cart });
  });

  router.delete('/internal/mcp/cart/items/:dishId', mcpAuth, async (req, res) => {
    const parsedId = DishIdSchema.safeParse(req.params.dishId);
    if (!parsedId.success) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Invalid dish ID.', {
        issues: parsedId.error.issues,
      });
    }
    const cart = await cartService.removeCartItem(req.auth!.userId, parsedId.data);
    res.status(200).json({ cart });
  });

  router.post('/internal/mcp/cart/abandon', mcpAuth, async (req, res) => {
    const cart = await cartService.abandonCart(req.auth!.userId);
    res.status(200).json({ cart });
  });

  return router;
}
