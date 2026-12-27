import { randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import type {
  AddToCartInput,
  CartDto,
  CheckoutPreviewInput,
  CheckoutPreviewOutput,
  ConfirmOrderInput,
  DishSearchQuery,
  GetMenuOutput,
  OrderDto,
  RestaurantDto,
  RestaurantSearchQuery,
  UpdateCartItemInput,
  UserProfile,
} from '@twiggy/shared';
import type { McpConfig } from '../config/env.js';

export const MCP_SERVICE_API_AUDIENCE = 'twiggy-commerce-api';
export const MCP_USER_CONTEXT_AUDIENCE = 'twiggy-commerce-user-context';

export interface DelegatingUserContext {
  userId: string;
  authChannel: 'internal_genie' | 'external_mcp';
}

export class CommerceApiClientError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'CommerceApiClientError';
  }
}

export type FetchLike = typeof fetch;

/**
 * HTTP client delegating all MCP tool operations to the Commerce API
 * using paired short-lived service authentication and verified user-context headers.
 * The MCP server never queries PostgreSQL directly.
 */
export class CommerceApiClient {
  private readonly fetchImpl: FetchLike;

  constructor(
    private readonly config: McpConfig,
    fetchImpl?: FetchLike,
  ) {
    this.fetchImpl = fetchImpl ?? fetch;
  }

  private signServiceAuth(): string {
    return jwt.sign({ jti: randomUUID() }, this.config.mcpServiceSecret, {
      algorithm: 'HS256',
      expiresIn: 60,
      audience: MCP_SERVICE_API_AUDIENCE,
      issuer: 'twiggy-mcp',
    });
  }

  private signUserContext(user: DelegatingUserContext): string {
    return jwt.sign(
      {
        sub: user.userId,
        authChannel: user.authChannel,
        jti: randomUUID(),
      },
      this.config.mcpServiceSecret,
      {
        algorithm: 'HS256',
        expiresIn: 60,
        audience: MCP_USER_CONTEXT_AUDIENCE,
        issuer: 'twiggy-mcp',
      },
    );
  }

  private async request<T>(
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    path: string,
    user: DelegatingUserContext,
    body?: unknown,
  ): Promise<T> {
    const url = `${this.config.commerceApiBaseUrl}${path}`;
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'X-MCP-Service-Auth': this.signServiceAuth(),
      'X-MCP-User-Auth': this.signUserContext(user),
    };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }

    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    } catch (error) {
      throw new CommerceApiClientError(
        503,
        'COMMERCE_API_UNREACHABLE',
        `Unable to reach Commerce API at ${url}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    const text = await response.text();
    let parsed: Record<string, unknown> | null = null;
    try {
      parsed = text ? (JSON.parse(text) as Record<string, unknown>) : null;
    } catch {
      parsed = null;
    }

    if (!response.ok) {
      const apiErr =
        parsed && typeof parsed.error === 'object' && parsed.error !== null
          ? (parsed.error as Record<string, unknown>)
          : null;
      const code = typeof apiErr?.code === 'string' ? apiErr.code : `HTTP_${response.status}`;
      const message =
        typeof apiErr?.message === 'string'
          ? apiErr.message
          : `Commerce API request failed with HTTP ${response.status}.`;
      const details =
        typeof apiErr?.details === 'object' && apiErr.details !== null
          ? (apiErr.details as Record<string, unknown>)
          : undefined;

      throw new CommerceApiClientError(response.status, code, message, details);
    }

    return parsed as T;
  }

  async getUserProfile(user: DelegatingUserContext): Promise<{ user: UserProfile }> {
    return this.request('GET', '/internal/mcp/profile', user);
  }

  async searchRestaurants(
    user: DelegatingUserContext,
    query: RestaurantSearchQuery,
  ): Promise<{ restaurants: RestaurantDto[]; total: number; limit: number; offset: number }> {
    return this.request('POST', '/internal/mcp/restaurants/search', user, query);
  }

  async getMenu(user: DelegatingUserContext, restaurantId: string): Promise<GetMenuOutput> {
    return this.request('POST', `/internal/mcp/restaurants/${encodeURIComponent(restaurantId)}/menu`, user, {});
  }

  async searchDishes(
    user: DelegatingUserContext,
    query: DishSearchQuery,
  ): Promise<{
    dishes: unknown[];
    total: number;
    limit: number;
    offset: number;
    uncertainAllergens: string[];
    allergenDisclaimer: string;
    safetyNotice?: string;
  }> {
    return this.request('POST', '/internal/mcp/dishes/search', user, query);
  }

  async getCart(user: DelegatingUserContext): Promise<{ cart: CartDto }> {
    return this.request('GET', '/internal/mcp/cart', user);
  }

  async addToCart(user: DelegatingUserContext, input: AddToCartInput): Promise<{ cart: CartDto }> {
    return this.request('POST', '/internal/mcp/cart/items', user, input);
  }

  async updateCartItem(
    user: DelegatingUserContext,
    input: UpdateCartItemInput,
  ): Promise<{ cart: CartDto }> {
    return this.request('PATCH', '/internal/mcp/cart/items', user, input);
  }

  async removeFromCart(user: DelegatingUserContext, dishId: string): Promise<{ cart: CartDto }> {
    return this.request('DELETE', `/internal/mcp/cart/items/${encodeURIComponent(dishId)}`, user);
  }

  async abandonCart(user: DelegatingUserContext): Promise<{ cart: CartDto }> {
    return this.request('POST', '/internal/mcp/cart/abandon', user, {});
  }

  async previewCheckout(
    user: DelegatingUserContext,
    input: CheckoutPreviewInput,
  ): Promise<CheckoutPreviewOutput> {
    return this.request('POST', '/internal/mcp/checkout/preview', user, input);
  }

  async confirmOrder(
    user: DelegatingUserContext,
    input: ConfirmOrderInput,
  ): Promise<{ order: OrderDto; idempotentReplay: boolean }> {
    return this.request('POST', '/internal/mcp/checkout/confirm', user, input);
  }

  async listOrders(
    user: DelegatingUserContext,
    limit: number,
    offset: number,
  ): Promise<{ orders: OrderDto[]; total: number; limit: number; offset: number }> {
    return this.request('GET', `/internal/mcp/orders?limit=${limit}&offset=${offset}`, user);
  }

  async getOrder(user: DelegatingUserContext, orderId: string): Promise<{ order: OrderDto }> {
    return this.request('GET', `/internal/mcp/orders/${encodeURIComponent(orderId)}`, user);
  }

  async healthCheck(): Promise<boolean> {
    try {
      const rootBase = this.config.commerceApiBaseUrl.replace(/\/api$/, '');
      const res = await this.fetchImpl(`${rootBase}/health`);
      return res.ok;
    } catch {
      return false;
    }
  }
}
