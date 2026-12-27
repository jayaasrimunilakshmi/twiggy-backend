import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import {
  LoginRequestSchema,
  RegisterRequestSchema,
  UpdateProfileRequestSchema,
} from '@twiggy/shared';
import type { AppConfig } from '../../config/env.js';
import { AppError } from '../../lib/errors.js';
import { computeSessionCsrfToken, type TokenRevocationStore } from '../../lib/tokens.js';
import {
  cookieOptionsFromConfig,
  rejectCallerUserIdMiddleware,
  requireBrowserAuth,
  requireCsrfForCookieMutation,
  requireMcpServiceAuth,
  SESSION_COOKIE_NAME,
} from '../../middleware/auth.js';
import type { AuthService } from './auth.service.js';

export function createAuthRouter(
  authService: AuthService,
  config: AppConfig,
  revocationStore: TokenRevocationStore,
): Router {
  const router = Router();
  const browserAuth = requireBrowserAuth(config, revocationStore);
  const csrfCheck = requireCsrfForCookieMutation(config);

  const authRateLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: config.nodeEnv === 'test' ? 1000 : 30,
    standardHeaders: true,
    legacyHeaders: false,
    handler: (_req, res) => {
      res.status(429).json({
        error: {
          code: 'RATE_LIMITED',
          message: 'Too many authentication attempts. Please try again later.',
        },
      });
    },
  });

  function checkPublicAuthOrigin(reqOrigin: string | undefined): void {
    if (reqOrigin && !config.corsOrigins.includes(reqOrigin)) {
      throw new AppError(403, 'CSRF_INVALID', 'Request Origin is not allowed.');
    }
  }

  router.post('/auth/register', authRateLimiter, rejectCallerUserIdMiddleware, async (req, res) => {
    checkPublicAuthOrigin(req.header('origin'));
    const parsed = RegisterRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Invalid registration payload.', {
        issues: parsed.error.issues,
      });
    }

    const result = await authService.register(parsed.data);
    res.cookie(SESSION_COOKIE_NAME, result.sessionToken, cookieOptionsFromConfig(config));
    res.setHeader('X-CSRF-Token', result.csrfToken);
    res.status(201).json({
      user: result.user,
      csrfToken: result.csrfToken,
    });
  });

  router.post('/auth/login', authRateLimiter, rejectCallerUserIdMiddleware, async (req, res) => {
    checkPublicAuthOrigin(req.header('origin'));
    const parsed = LoginRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Invalid login payload.', {
        issues: parsed.error.issues,
      });
    }

    const result = await authService.login(parsed.data);
    res.cookie(SESSION_COOKIE_NAME, result.sessionToken, cookieOptionsFromConfig(config));
    res.setHeader('X-CSRF-Token', result.csrfToken);
    res.status(200).json({
      user: result.user,
      csrfToken: result.csrfToken,
    });
  });

  router.post('/auth/logout', browserAuth, csrfCheck, (req, res) => {
    authService.logout(req.auth?.sessionJti, req.auth?.sessionExp);
    const clearOpts = cookieOptionsFromConfig(config);
    res.clearCookie(SESSION_COOKIE_NAME, {
      httpOnly: true,
      secure: clearOpts.secure,
      sameSite: clearOpts.sameSite,
      path: clearOpts.path,
      ...(clearOpts.domain ? { domain: clearOpts.domain } : {}),
    });
    res.status(200).json({ loggedOut: true });
  });

  router.get('/auth/me', browserAuth, async (req, res) => {
    const user = await authService.getCurrentUser(req.auth!.userId);
    const csrfToken = computeSessionCsrfToken(req.auth!.sessionJti!, config.csrfSecret);
    res.setHeader('X-CSRF-Token', csrfToken);
    res.status(200).json({ user, csrfToken });
  });

  router.get('/auth/csrf', browserAuth, (req, res) => {
    const csrfToken = computeSessionCsrfToken(req.auth!.sessionJti!, config.csrfSecret);
    res.setHeader('X-CSRF-Token', csrfToken);
    res.status(200).json({ csrfToken });
  });

  router.get('/profile', browserAuth, async (req, res) => {
    const user = await authService.getCurrentUser(req.auth!.userId);
    res.status(200).json({ user });
  });

  router.patch('/profile', browserAuth, csrfCheck, async (req, res) => {
    const parsed = UpdateProfileRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Invalid profile update payload.', {
        issues: parsed.error.issues,
      });
    }
    const user = await authService.updateProfile(req.auth!.userId, parsed.data);
    res.status(200).json({ user });
  });

  // Service-authenticated profile endpoint for MCP `get_user_profile` delegation.
  router.get('/internal/mcp/profile', requireMcpServiceAuth(config), async (req, res) => {
    const user = await authService.getCurrentUser(req.auth!.userId);
    res.status(200).json({ user });
  });

  return router;
}
