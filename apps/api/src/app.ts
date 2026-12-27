import cookieParser from 'cookie-parser';
import cors from 'cors';
import express, { type Express, type NextFunction, type Request, type Response, type Router } from 'express';
import type { AppConfig } from './config/env.js';
import type { AppRepository } from './db/repository.js';
import { isAppError } from './lib/errors.js';
import { logEvent } from './lib/logger.js';
import { TokenRevocationStore } from './lib/tokens.js';
import { requestContextMiddleware } from './middleware/requestContext.js';
import { createAuthRouter } from './modules/auth/auth.routes.js';
import { AuthService } from './modules/auth/auth.service.js';
import { createCartRouter } from './modules/cart/cart.routes.js';
import { CartService } from './modules/cart/cart.service.js';
import { createMenuRouter } from './modules/menu/menu.routes.js';
import { MenuService } from './modules/menu/menu.service.js';
import { CheckoutService } from './modules/orders/checkout.service.js';
import { createOrdersRouter } from './modules/orders/orders.routes.js';
import { OrdersService } from './modules/orders/orders.service.js';
import { createRestaurantsRouter } from './modules/restaurants/restaurants.routes.js';
import { RestaurantsService } from './modules/restaurants/restaurants.service.js';
import { OrderStatusSimulator } from './modules/simulator/orderSimulator.js';
import { createAgentRouter } from './modules/agent/agent.routes.js';
import { GenieAgentService } from './modules/agent/agent.service.js';
import {
  checkLlmProviderConfig,
  createLlmDriver,
  type LlmDriver,
} from './modules/agent/llmAdapter.js';
import {
  createStreamableHttpMcpConnection,
  type McpConnectionFactory,
} from './modules/agent/mcpClient.js';

export interface CreateAppOptions {
  repo: AppRepository;
  config: AppConfig;
  revocationStore?: TokenRevocationStore;
  llmDriver?: LlmDriver;
  mcpConnectionFactory?: McpConnectionFactory;
  extraApiRouters?: Router[];
}

export interface CreatedAppContext {
  app: Express;
  revocationStore: TokenRevocationStore;
  authService: AuthService;
  restaurantsService: RestaurantsService;
  menuService: MenuService;
  cartService: CartService;
  checkoutService: CheckoutService;
  ordersService: OrdersService;
  simulator: OrderStatusSimulator;
  agentService: GenieAgentService;
}

export function createApp(options: CreateAppOptions): CreatedAppContext {
  const { repo, config } = options;
  const revocationStore = options.revocationStore ?? new TokenRevocationStore();

  const authService = new AuthService(repo, config, revocationStore);
  const restaurantsService = new RestaurantsService(repo, config);
  const menuService = new MenuService(repo, config);
  const cartService = new CartService(repo, config);
  const checkoutService = new CheckoutService(repo, config);
  const ordersService = new OrdersService(repo);
  const simulator = new OrderStatusSimulator(repo, config);
  const llmConfig = {
    provider: config.llmProvider,
    apiKey: config.llmApiKey,
    model: config.llmModel,
    baseUrl: config.llmBaseUrl ?? process.env.LLM_BASE_URL,
    inferenceProvider: config.hfInferenceProvider,
    timeoutMs: config.llmTimeoutMs,
    maxRetries: config.llmMaxRetries,
  };
  const llmReadiness = checkLlmProviderConfig(llmConfig);
  const llmDriver = options.llmDriver ?? createLlmDriver(llmConfig);
  const mcpConnect = options.mcpConnectionFactory ?? createStreamableHttpMcpConnection;
  const agentService = new GenieAgentService(
    config,
    (userId) => authService.mintInternalMcpTokenForUser(userId),
    llmDriver,
    mcpConnect,
  );

  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');

  app.use(
    cors({
      origin: (origin, callback) => {
        if (!origin) {
          callback(null, true);
          return;
        }
        if (config.corsOrigins.includes(origin)) {
          callback(null, true);
          return;
        }
        callback(null, false);
      },
      credentials: true,
      exposedHeaders: ['X-Request-Id', 'X-CSRF-Token'],
    }),
  );

  app.use(express.json({ limit: '256kb' }));
  app.use(cookieParser());
  app.use(requestContextMiddleware);

  const healthHandler = async (_req: Request, res: Response) => {
    try {
      const ok = await repo.healthCheck();
      if (!ok) {
        res.status(503).json({
          status: 'degraded',
          service: 'twiggy-commerce-api',
          database: 'unready',
          timestamp: new Date().toISOString(),
        });
        return;
      }
      res.status(200).json({
        status: 'ok',
        service: 'twiggy-commerce-api',
        database: 'connected',
        llm: {
          provider: llmReadiness.provider,
          configured: llmReadiness.ready,
          model: llmReadiness.model,
        },
        timestamp: new Date().toISOString(),
      });
    } catch {
      res.status(503).json({
        status: 'degraded',
        service: 'twiggy-commerce-api',
        database: 'error',
        timestamp: new Date().toISOString(),
      });
    }
  };

  app.get('/health', healthHandler);
  app.get('/api/health', healthHandler);

  app.use('/api', createAuthRouter(authService, config, revocationStore));
  app.use('/api', createRestaurantsRouter(restaurantsService, config));
  app.use('/api', createMenuRouter(menuService, config));
  app.use('/api', createCartRouter(cartService, config, revocationStore));
  app.use('/api', createOrdersRouter(checkoutService, ordersService, config, revocationStore));
  app.use('/api', createAgentRouter(agentService, config, revocationStore));

  if (options.extraApiRouters) {
    for (const router of options.extraApiRouters) {
      app.use('/api', router);
    }
  }

  app.use((_req, res) => {
    res.status(404).json({
      error: {
        code: 'NOT_FOUND',
        message: 'Route not found.',
      },
    });
  });

  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    const requestId = req.requestId;

    if (isAppError(err)) {
      res.status(err.statusCode).json({
        error: {
          code: err.code,
          message: err.message,
          ...(requestId !== undefined ? { requestId } : {}),
          ...(err.details !== undefined ? { details: err.details } : {}),
        },
      });
      return;
    }

    // Handle malformed JSON bodies cleanly as 400
    if (err instanceof SyntaxError && 'status' in err && (err as { status?: number }).status === 400) {
      res.status(400).json({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Malformed JSON request body.',
          ...(requestId !== undefined ? { requestId } : {}),
        },
      });
      return;
    }

    // Map Prisma unique constraint violations cleanly
    if (err && typeof err === 'object' && 'code' in err && (err as { code?: unknown }).code === 'P2002') {
      res.status(409).json({
        error: {
          code: 'CONFLICT',
          message: 'Resource conflict: unique constraint violated.',
          ...(requestId !== undefined ? { requestId } : {}),
        },
      });
      return;
    }

    logEvent('error', 'unhandled_api_error', {
      requestId,
      path: req.path,
      method: req.method,
      errorName: err instanceof Error ? err.name : typeof err,
      errorMessage: err instanceof Error ? err.message : String(err),
    });

    res.status(500).json({
      error: {
        code: 'INTERNAL_ERROR',
        message: 'An unexpected internal error occurred.',
        ...(requestId !== undefined ? { requestId } : {}),
      },
    });
  });

  return {
    app,
    revocationStore,
    authService,
    restaurantsService,
    menuService,
    cartService,
    checkoutService,
    ordersService,
    simulator,
    agentService,
  };
}
