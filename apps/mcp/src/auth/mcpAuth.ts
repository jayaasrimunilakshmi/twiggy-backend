import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import jwt from 'jsonwebtoken';
import type { McpConfig } from '../config/env.js';

export const INTERNAL_GENIE_MCP_AUDIENCE = 'twiggy-mcp-internal';
export const EXTERNAL_MCP_AUDIENCE = 'twiggy-mcp-external';

export interface VerifiedMcpPrincipal {
  userId: string;
  authChannel: 'internal_genie' | 'external_mcp';
  token: string;
  clientId: string;
  scopes: string[];
  expiresAt?: number | undefined;
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export class McpAuthError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: 'UNAUTHORIZED' | 'FORBIDDEN',
    message: string,
  ) {
    super(message);
    this.name = 'McpAuthError';
  }
}

export function verifyMcpBearerToken(
  authorizationHeader: string | undefined,
  config: McpConfig,
): VerifiedMcpPrincipal {
  if (!authorizationHeader) {
    throw new McpAuthError(401, 'UNAUTHORIZED', 'Missing Authorization Bearer token.');
  }

  const match = /^Bearer\s+(.+)$/i.exec(authorizationHeader.trim());
  if (!match || !match[1]) {
    throw new McpAuthError(401, 'UNAUTHORIZED', 'Invalid Authorization header format.');
  }

  const token = match[1].trim();

  // 1. Internal Genie-to-MCP authentication track
  try {
    const decoded = jwt.verify(token, config.internalMcpTokenSecret, {
      algorithms: ['HS256'],
      audience: INTERNAL_GENIE_MCP_AUDIENCE,
      issuer: 'twiggy-api',
    });
    if (
      typeof decoded !== 'string' &&
      typeof decoded.sub === 'string' &&
      UUID_REGEX.test(decoded.sub) &&
      decoded.tokenType === 'genie-internal'
    ) {
      return {
        userId: decoded.sub,
        authChannel: 'internal_genie',
        token,
        clientId: 'twiggy-genie-agent',
        scopes: ['mcp:commerce'],
        expiresAt: typeof decoded.exp === 'number' ? decoded.exp : undefined,
      };
    }
  } catch {
    // Fall through to check external MCP track if configured.
  }

  // 2. [PROVISIONAL / UNVERIFIED] External MCP client authentication track
  if (config.externalMcpAuthMode === 'jwt' && config.externalMcpAuthSecret) {
    try {
      const decoded = jwt.verify(token, config.externalMcpAuthSecret, {
        algorithms: ['HS256'],
        audience: EXTERNAL_MCP_AUDIENCE,
      });
      if (
        typeof decoded !== 'string' &&
        typeof decoded.sub === 'string' &&
        UUID_REGEX.test(decoded.sub)
      ) {
        return {
          userId: decoded.sub,
          authChannel: 'external_mcp',
          token,
          clientId: String(decoded.azp ?? decoded.client_id ?? 'external-mcp-client'),
          scopes: ['mcp:commerce'],
          expiresAt: typeof decoded.exp === 'number' ? decoded.exp : undefined,
        };
      }
    } catch {
      // Fall through to unauthorized error below.
    }
  }

  throw new McpAuthError(
    401,
    'UNAUTHORIZED',
    'MCP bearer token is invalid, expired, or lacks valid audience/user claims.',
  );
}

export function toSdkAuthInfo(principal: VerifiedMcpPrincipal): AuthInfo {
  const info: AuthInfo = {
    token: principal.token,
    clientId: principal.clientId,
    scopes: principal.scopes,
    extra: {
      userId: principal.userId,
      authChannel: principal.authChannel,
    },
  };
  if (principal.expiresAt !== undefined) {
    info.expiresAt = principal.expiresAt;
  }
  return info;
}

export function extractPrincipalFromExtra(extra: { authInfo?: AuthInfo }): {
  userId: string;
  authChannel: 'internal_genie' | 'external_mcp';
} {
  const userId = extra.authInfo?.extra?.userId;
  const authChannel = extra.authInfo?.extra?.authChannel;
  if (
    typeof userId !== 'string' ||
    !UUID_REGEX.test(userId) ||
    (authChannel !== 'internal_genie' && authChannel !== 'external_mcp')
  ) {
    throw new McpAuthError(401, 'UNAUTHORIZED', 'Verified user context missing in MCP session.');
  }
  return { userId, authChannel };
}
