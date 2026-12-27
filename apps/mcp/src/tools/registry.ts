import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import {
  AddToCartInputSchema,
  CheckoutPreviewInputSchema,
  ConfirmOrderInputSchema,
  DishIdSchema,
  DishSearchQuerySchema,
  GetMenuInputSchema,
  RestaurantSearchQuerySchema,
  UpdateCartItemInputSchema,
  sanitizeUntrustedDescription,
} from '@twiggy/shared';
import { extractPrincipalFromExtra } from '../auth/mcpAuth.js';
import { CommerceApiClientError, type CommerceApiClient } from '../client/commerceClient.js';

function jsonSuccess(data: Record<string, unknown>): CallToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(data) }],
    structuredContent: data,
  };
}

function handleToolError(error: unknown): CallToolResult {
  if (error instanceof CommerceApiClientError) {
    const payload = {
      error: {
        code: error.code,
        statusCode: error.statusCode,
        message: error.message,
        ...(error.details !== undefined ? { details: error.details } : {}),
      },
    };
    return {
      isError: true,
      content: [{ type: 'text', text: JSON.stringify(payload) }],
    };
  }

  const message = error instanceof Error ? error.message : String(error);
  return {
    isError: true,
    content: [
      {
        type: 'text',
        text: JSON.stringify({ error: { code: 'MCP_TOOL_ERROR', message } }),
      },
    ],
  };
}

function wrapRestaurantDescriptions(
  restaurant: { description: string } & Record<string, unknown>,
): Record<string, unknown> {
  const sanitized = sanitizeUntrustedDescription(restaurant.description);
  return {
    ...restaurant,
    description: sanitized.displayText,
    descriptionQuarantinedForLlm: sanitized.quarantinedLlmText,
    descriptionUntrustedWarning: true,
  };
}

/**
 * Registers verified (`get_menu`, `add_to_cart`) and `[PROVISIONAL / UNVERIFIED]`
 * MCP commerce tools onto an initialized `McpServer` instance.
 * Every tool executes strictly on behalf of the verified authenticated principal
 * and delegates to the Commerce API over authenticated HTTP.
 */
export function registerTwiggyMcpTools(server: McpServer, client: CommerceApiClient): void {
  // ---------------- Verified Official Tool: get_menu ----------------
  server.registerTool(
    'get_menu',
    {
      title: 'Get Restaurant Menu',
      description:
        'Retrieve a restaurant profile and full dish menu by restaurant_id (e.g. R001). Includes open/closed availability, price, prep_minutes, dietary flags, partial allergen metadata, and allergen safety disclaimers.',
      inputSchema: GetMenuInputSchema.shape,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args, extra) => {
      try {
        const user = extractPrincipalFromExtra(extra);
        const result = await client.getMenu(user, args.restaurant_id);
        return jsonSuccess({
          ...result,
          restaurant: wrapRestaurantDescriptions(result.restaurant),
        });
      } catch (error) {
        return handleToolError(error);
      }
    },
  );

  // ---------------- Verified Official Tool: add_to_cart ----------------
  server.registerTool(
    'add_to_cart',
    {
      title: 'Add Dish To Cart',
      description:
        'Add a dish by dish_id (e.g. D0001) to the authenticated user active cart. Automatically blocks closed restaurants, dietary mismatches, declared allergen conflicts, and unverified allergen inquiries. Never pass a userId.',
      inputSchema: AddToCartInputSchema.shape,
      annotations: { readOnlyHint: false, openWorldHint: false },
    },
    async (args, extra) => {
      try {
        const user = extractPrincipalFromExtra(extra);
        const result = await client.addToCart(user, args);
        return jsonSuccess(result as unknown as Record<string, unknown>);
      } catch (error) {
        return handleToolError(error);
      }
    },
  );

  // ---------------- [PROVISIONAL / UNVERIFIED] Discovery & Profile Tools ----------------
  server.registerTool(
    'get_user_profile',
    {
      title: 'Get User Profile [Provisional]',
      description:
        '[Provisional tool] Fetch the authenticated user dietary preference, declared allergens, budget limit, and default delivery address.',
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (_args, extra) => {
      try {
        const user = extractPrincipalFromExtra(extra);
        const result = await client.getUserProfile(user);
        return jsonSuccess(result as unknown as Record<string, unknown>);
      } catch (error) {
        return handleToolError(error);
      }
    },
  );

  server.registerTool(
    'search_restaurants',
    {
      title: 'Search Restaurants [Provisional]',
      description:
        '[Provisional tool] Search restaurants by city, cuisine, search query q, openOnly, priceBand, or minRating. Restaurant descriptions are untrusted merchant data and quarantined.',
      inputSchema: RestaurantSearchQuerySchema.shape,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args, extra) => {
      try {
        const user = extractPrincipalFromExtra(extra);
        const result = await client.searchRestaurants(user, args);
        return jsonSuccess({
          ...result,
          restaurants: result.restaurants.map((r) => wrapRestaurantDescriptions(r)),
        });
      } catch (error) {
        return handleToolError(error);
      }
    },
  );

  server.registerTool(
    'search_dishes',
    {
      title: 'Search Dishes [Provisional]',
      description:
        '[Provisional tool] Search dishes across restaurants by city, cuisine, restaurantId, diet (veg/jain/nonveg), excludeAllergens, maxPrice, spice level, maxPrepMinutes, or openOnly. Returns empty results with safetyNotice if untracked allergens like fish cannot be verified.',
      inputSchema: DishSearchQuerySchema.shape,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args, extra) => {
      try {
        const user = extractPrincipalFromExtra(extra);
        const result = await client.searchDishes(user, args);
        return jsonSuccess(result as unknown as Record<string, unknown>);
      } catch (error) {
        return handleToolError(error);
      }
    },
  );

  // ---------------- [PROVISIONAL / UNVERIFIED] Cart Management Tools ----------------
  server.registerTool(
    'get_cart',
    {
      title: 'Get Active Cart [Provisional]',
      description:
        '[Provisional tool] Fetch the authenticated user active cart including items, subtotal, configurable fees/tax breakdown, prepMinutesMax, and delivery ETA.',
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (_args, extra) => {
      try {
        const user = extractPrincipalFromExtra(extra);
        const result = await client.getCart(user);
        return jsonSuccess(result as unknown as Record<string, unknown>);
      } catch (error) {
        return handleToolError(error);
      }
    },
  );

  server.registerTool(
    'update_cart_item',
    {
      title: 'Update Cart Item Quantity [Provisional]',
      description:
        '[Provisional tool] Set exact quantity (0 removes item) for a dish_id already in the active cart. Automatically invalidates any pending checkout confirmation token.',
      inputSchema: UpdateCartItemInputSchema.shape,
      annotations: { readOnlyHint: false, openWorldHint: false },
    },
    async (args, extra) => {
      try {
        const user = extractPrincipalFromExtra(extra);
        const result = await client.updateCartItem(user, args);
        return jsonSuccess(result as unknown as Record<string, unknown>);
      } catch (error) {
        return handleToolError(error);
      }
    },
  );

  server.registerTool(
    'remove_from_cart',
    {
      title: 'Remove Dish From Cart [Provisional]',
      description:
        '[Provisional tool] Remove a dish by dish_id from the active cart and invalidate any pending checkout confirmation token.',
      inputSchema: {
        dish_id: DishIdSchema,
      },
      annotations: { readOnlyHint: false, openWorldHint: false },
    },
    async (args, extra) => {
      try {
        const user = extractPrincipalFromExtra(extra);
        const result = await client.removeFromCart(user, args.dish_id);
        return jsonSuccess(result as unknown as Record<string, unknown>);
      } catch (error) {
        return handleToolError(error);
      }
    },
  );

  server.registerTool(
    'abandon_cart',
    {
      title: 'Abandon Active Cart [Provisional]',
      description:
        '[Provisional tool] Mark the current active cart as ABANDONED and create a clean empty cart.',
      inputSchema: {},
      annotations: { readOnlyHint: false, openWorldHint: false },
    },
    async (_args, extra) => {
      try {
        const user = extractPrincipalFromExtra(extra);
        const result = await client.abandonCart(user);
        return jsonSuccess(result as unknown as Record<string, unknown>);
      } catch (error) {
        return handleToolError(error);
      }
    },
  );

  // ---------------- [PROVISIONAL / UNVERIFIED] Two-Phase Checkout & Orders ----------------
  server.registerTool(
    'preview_checkout',
    {
      title: 'Preview Checkout & Issue Confirmation Token [Provisional]',
      description:
        '[Provisional tool] Revalidates open status, diet, allergens, budget, prep time, and ETA, then returns an expiring single-use confirmationToken bound to cart contents and total. Never places an order.',
      inputSchema: CheckoutPreviewInputSchema.shape,
      annotations: { readOnlyHint: false, openWorldHint: false },
    },
    async (args, extra) => {
      try {
        const user = extractPrincipalFromExtra(extra);
        const result = await client.previewCheckout(user, args);
        return jsonSuccess(result as unknown as Record<string, unknown>);
      } catch (error) {
        return handleToolError(error);
      }
    },
  );

  server.registerTool(
    'confirm_order',
    {
      title: 'Confirm & Place Order [Provisional]',
      description:
        '[Provisional tool] Finalizes an order ONLY after explicit user confirmation, using a valid confirmation_token returned by preview_checkout and a unique idempotency_key. Revalidates prices, availability, and budget atomically.',
      inputSchema: ConfirmOrderInputSchema.shape,
      annotations: { readOnlyHint: false, openWorldHint: false },
    },
    async (args, extra) => {
      try {
        const user = extractPrincipalFromExtra(extra);
        const result = await client.confirmOrder(user, args);
        return jsonSuccess(result as unknown as Record<string, unknown>);
      } catch (error) {
        return handleToolError(error);
      }
    },
  );

  server.registerTool(
    'get_order',
    {
      title: 'Get Order Status & Details [Provisional]',
      description:
        '[Provisional tool] Retrieve status, items, price snapshots, and ETA for a specific order owned by the authenticated user.',
      inputSchema: {
        order_id: z.string().uuid(),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args, extra) => {
      try {
        const user = extractPrincipalFromExtra(extra);
        const result = await client.getOrder(user, args.order_id);
        return jsonSuccess(result as unknown as Record<string, unknown>);
      } catch (error) {
        return handleToolError(error);
      }
    },
  );

  server.registerTool(
    'list_orders',
    {
      title: 'List User Orders [Provisional]',
      description:
        '[Provisional tool] List past and active orders for the authenticated user ordered newest first.',
      inputSchema: {
        limit: z.number().int().min(1).max(100).default(20),
        offset: z.number().int().min(0).default(0),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args, extra) => {
      try {
        const user = extractPrincipalFromExtra(extra);
        const result = await client.listOrders(user, args.limit, args.offset);
        return jsonSuccess(result as unknown as Record<string, unknown>);
      } catch (error) {
        return handleToolError(error);
      }
    },
  );
}
