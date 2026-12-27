import { Router } from 'express';
import { z } from 'zod';
import { CheckoutPreviewInputSchema, ConfirmOrderInputSchema } from '@twiggy/shared';
import type { AppConfig } from '../../config/env.js';
import { AppError } from '../../lib/errors.js';
import type { TokenRevocationStore } from '../../lib/tokens.js';
import {
  requireBrowserAuth,
  requireCsrfForCookieMutation,
  requireMcpServiceAuth,
} from '../../middleware/auth.js';
import type { CheckoutService } from './checkout.service.js';
import type { OrdersService } from './orders.service.js';

const OrderListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).default(0),
});

const UuidParamSchema = z.string().uuid();

export function createOrdersRouter(
  checkoutService: CheckoutService,
  ordersService: OrdersService,
  config: AppConfig,
  revocationStore: TokenRevocationStore,
): Router {
  const router = Router();
  const browserAuth = requireBrowserAuth(config, revocationStore);
  const csrfCheck = requireCsrfForCookieMutation(config);
  const mcpAuth = requireMcpServiceAuth(config);

  router.post('/checkout/preview', browserAuth, csrfCheck, async (req, res) => {
    const parsed = CheckoutPreviewInputSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Invalid checkout preview input.', {
        issues: parsed.error.issues,
      });
    }
    const preview = await checkoutService.previewCheckout(req.auth!.userId, parsed.data);
    res.status(200).json(preview);
  });

  router.post('/checkout/confirm', browserAuth, csrfCheck, async (req, res) => {
    // Reject naive confirmed=true attempts without server-issued token and idempotency key.
    const parsed = ConfirmOrderInputSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      const hasLegacyConfirmedFlag =
        req.body && typeof req.body === 'object' && 'confirmed' in req.body;
      throw new AppError(
        hasLegacyConfirmedFlag ? 400 : 400,
        hasLegacyConfirmedFlag ? 'CONFIRMATION_REQUIRED' : 'VALIDATION_ERROR',
        hasLegacyConfirmedFlag
          ? 'Bare confirmed=true is insufficient. Provide a valid server confirmation_token from checkout preview and idempotency_key.'
          : 'Invalid order confirmation payload.',
        { issues: parsed.error.issues },
      );
    }

    const result = await checkoutService.confirmOrder(req.auth!.userId, parsed.data);
    res.status(result.idempotentReplay ? 200 : 201).json(result);
  });

  router.get('/orders', browserAuth, async (req, res) => {
    const parsed = OrderListQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Invalid pagination parameters.', {
        issues: parsed.error.issues,
      });
    }
    const result = await ordersService.listOrdersForUser(
      req.auth!.userId,
      parsed.data.limit,
      parsed.data.offset,
    );
    res.status(200).json(result);
  });

  router.get('/orders/:id', browserAuth, async (req, res) => {
    const parsedId = UuidParamSchema.safeParse(req.params.id);
    if (!parsedId.success) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Invalid order UUID.', {
        issues: parsedId.error.issues,
      });
    }
    const order = await ordersService.getOrderForUser(req.auth!.userId, parsedId.data);
    res.status(200).json({ order });
  });

  // Service-to-service routes for MCP server delegation
  router.post('/internal/mcp/checkout/preview', mcpAuth, async (req, res) => {
    const parsed = CheckoutPreviewInputSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Invalid preview_checkout payload.', {
        issues: parsed.error.issues,
      });
    }
    const preview = await checkoutService.previewCheckout(req.auth!.userId, parsed.data);
    res.status(200).json(preview);
  });

  router.post('/internal/mcp/checkout/confirm', mcpAuth, async (req, res) => {
    const parsed = ConfirmOrderInputSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Invalid confirm_order payload.', {
        issues: parsed.error.issues,
      });
    }
    const result = await checkoutService.confirmOrder(req.auth!.userId, parsed.data);
    res.status(result.idempotentReplay ? 200 : 201).json(result);
  });

  router.get('/internal/mcp/orders', mcpAuth, async (req, res) => {
    const parsed = OrderListQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Invalid pagination parameters.', {
        issues: parsed.error.issues,
      });
    }
    const result = await ordersService.listOrdersForUser(
      req.auth!.userId,
      parsed.data.limit,
      parsed.data.offset,
    );
    res.status(200).json(result);
  });

  router.get('/internal/mcp/orders/:id', mcpAuth, async (req, res) => {
    const parsedId = UuidParamSchema.safeParse(req.params.id);
    if (!parsedId.success) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Invalid order UUID.', {
        issues: parsedId.error.issues,
      });
    }
    const order = await ordersService.getOrderForUser(req.auth!.userId, parsedId.data);
    res.status(200).json({ order });
  });

  return router;
}
