import type { NextFunction, Request, Response } from 'express';
import type { AppConfig } from '../config/env.js';
import { AppError } from '../lib/errors.js';
import {
  type TokenRevocationStore,
  verifyBrowserSessionToken,
  verifyMcpServiceAuthToken,
  verifyMcpUserContextToken,
  verifySessionCsrfToken,
} from '../lib/tokens.js';

export const SESSION_COOKIE_NAME = 'twiggy_session';

export interface VerifiedAuthContext {
  userId: string;
  channel: 'browser' | 'internal_genie' | 'external_mcp';
  sessionJti?: string | undefined;
  sessionExp?: number | undefined;
}

export function rejectCallerUserIdMiddleware(
  req: Request,
  _res: Response,
  next: NextFunction,
): void {
  if (req.header('x-user-id') !== undefined) {
    throw new AppError(
      403,
      'FORBIDDEN',
      'User identity is derived exclusively from verified authentication credentials; x-user-id header is forbidden.',
    );
  }

  if (req.query && typeof req.query === 'object' && 'userId' in req.query) {
    throw new AppError(
      403,
      'FORBIDDEN',
      'User identity is derived exclusively from verified authentication credentials; userId query parameter is forbidden.',
    );
  }

  if (
    req.body &&
    typeof req.body === 'object' &&
    !Array.isArray(req.body) &&
    ('userId' in req.body || 'user_id' in req.body)
  ) {
    throw new AppError(
      403,
      'FORBIDDEN',
      'User identity is derived exclusively from verified authentication credentials; userId body parameter is forbidden.',
    );
  }

  next();
}

export function requireBrowserAuth(
  config: AppConfig,
  revocationStore: TokenRevocationStore,
) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    rejectCallerUserIdMiddleware(req, _res, () => {
      const token = (req.cookies as Record<string, unknown> | undefined)?.[SESSION_COOKIE_NAME];
      if (typeof token !== 'string' || token.trim().length === 0) {
        throw new AppError(401, 'UNAUTHORIZED', 'Authentication required.');
      }

      const claims = verifyBrowserSessionToken(token, config);
      if (!claims || revocationStore.isRevoked(claims.jti)) {
        throw new AppError(401, 'UNAUTHORIZED', 'Session is invalid or expired.');
      }

      req.auth = {
        userId: claims.sub,
        channel: 'browser',
        sessionJti: claims.jti,
        sessionExp: claims.exp,
      };
      next();
    });
  };
}

export function requireCsrfForCookieMutation(config: AppConfig) {
  const mutatingMethods = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!mutatingMethods.has(req.method.toUpperCase())) {
      next();
      return;
    }

    if (!req.auth || req.auth.channel !== 'browser' || !req.auth.sessionJti) {
      throw new AppError(401, 'UNAUTHORIZED', 'Authenticated browser session required.');
    }

    const origin = req.header('origin');
    if (origin && !config.corsOrigins.includes(origin)) {
      throw new AppError(403, 'CSRF_INVALID', 'Request Origin is not in allowed CORS origins.');
    }

    const csrfToken = req.header('x-csrf-token');
    if (!verifySessionCsrfToken(req.auth.sessionJti, csrfToken, config.csrfSecret)) {
      throw new AppError(403, 'CSRF_INVALID', 'Invalid or missing CSRF token.');
    }

    next();
  };
}

export function requireMcpServiceAuth(config: AppConfig) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    rejectCallerUserIdMiddleware(req, _res, () => {
      const serviceHeader = req.header('x-mcp-service-auth');
      const userContextHeader = req.header('x-mcp-user-auth');

      if (!serviceHeader || !userContextHeader) {
        throw new AppError(
          401,
          'SERVICE_AUTH_FAILED',
          'Missing MCP service authentication or verified user-context token.',
        );
      }

      const serviceClaims = verifyMcpServiceAuthToken(serviceHeader, config);
      if (!serviceClaims) {
        throw new AppError(401, 'SERVICE_AUTH_FAILED', 'Invalid MCP service credential.');
      }

      const userClaims = verifyMcpUserContextToken(userContextHeader, config);
      if (!userClaims) {
        throw new AppError(401, 'SERVICE_AUTH_FAILED', 'Invalid MCP verified user-context token.');
      }

      req.auth = {
        userId: userClaims.sub,
        channel: userClaims.authChannel,
      };
      next();
    });
  };
}

export function cookieOptionsFromConfig(config: AppConfig): {
  httpOnly: boolean;
  secure: boolean;
  sameSite: 'lax' | 'strict' | 'none';
  path: string;
  maxAge: number;
  domain?: string;
} {
  return {
    httpOnly: true,
    secure: config.cookieSecure,
    sameSite: config.cookieSameSite,
    path: '/',
    maxAge: 7 * 24 * 60 * 60 * 1000,
    ...(config.cookieDomain ? { domain: config.cookieDomain } : {}),
  };
}
