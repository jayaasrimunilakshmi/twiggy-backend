import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import jwt from 'jsonwebtoken';
import type { AppConfig } from '../config/env.js';

export const BROWSER_SESSION_AUDIENCE = 'twiggy-browser-session';
export const INTERNAL_GENIE_MCP_AUDIENCE = 'twiggy-mcp-internal';
export const EXTERNAL_MCP_AUDIENCE = 'twiggy-mcp-external';
export const MCP_SERVICE_API_AUDIENCE = 'twiggy-commerce-api';
export const MCP_USER_CONTEXT_AUDIENCE = 'twiggy-commerce-user-context';

export interface BrowserSessionClaims {
  sub: string;
  email: string;
  jti: string;
  aud: typeof BROWSER_SESSION_AUDIENCE;
  iss: 'twiggy-api';
  exp?: number;
}

export interface InternalGenieMcpClaims {
  sub: string;
  jti: string;
  aud: typeof INTERNAL_GENIE_MCP_AUDIENCE;
  iss: 'twiggy-api';
  tokenType: 'genie-internal';
  scope: 'mcp:commerce';
  exp?: number;
}

export interface McpServiceAuthClaims {
  iss: 'twiggy-mcp';
  aud: typeof MCP_SERVICE_API_AUDIENCE;
  jti: string;
  exp?: number;
}

export interface McpUserContextClaims {
  sub: string;
  authChannel: 'internal_genie' | 'external_mcp';
  iss: 'twiggy-mcp';
  aud: typeof MCP_USER_CONTEXT_AUDIENCE;
  jti: string;
  exp?: number;
}

export class TokenRevocationStore {
  private readonly revoked = new Map<string, number>();

  public revoke(jti: string, expiresAtUnixSec?: number): void {
    const fallbackExp = Math.floor(Date.now() / 1000) + 7 * 24 * 3600;
    this.revoked.set(jti, expiresAtUnixSec ?? fallbackExp);
    this.pruneExpired();
  }

  public isRevoked(jti: string): boolean {
    const exp = this.revoked.get(jti);
    if (exp === undefined) return false;
    if (exp < Math.floor(Date.now() / 1000)) {
      this.revoked.delete(jti);
      return false;
    }
    return true;
  }

  private pruneExpired(): void {
    if (this.revoked.size < 1000) return;
    const now = Math.floor(Date.now() / 1000);
    for (const [jti, exp] of this.revoked.entries()) {
      if (exp < now) {
        this.revoked.delete(jti);
      }
    }
  }
}

export function signBrowserSessionToken(
  user: { id: string; email: string },
  config: AppConfig,
): { token: string; jti: string } {
  const jti = randomUUID();
  const token = jwt.sign(
    {
      sub: user.id,
      email: user.email,
      jti,
    },
    config.sessionSecret,
    {
      algorithm: 'HS256',
      expiresIn: '7d',
      audience: BROWSER_SESSION_AUDIENCE,
      issuer: 'twiggy-api',
    },
  );
  return { token, jti };
}

export function verifyBrowserSessionToken(
  token: string,
  config: AppConfig,
): BrowserSessionClaims | null {
  try {
    const decoded = jwt.verify(token, config.sessionSecret, {
      algorithms: ['HS256'],
      audience: BROWSER_SESSION_AUDIENCE,
      issuer: 'twiggy-api',
    });
    if (typeof decoded === 'string' || !decoded.sub || !decoded.jti) {
      return null;
    }
    return decoded as unknown as BrowserSessionClaims;
  } catch {
    return null;
  }
}

export function computeSessionCsrfToken(sessionJti: string, csrfSecret: string): string {
  return createHmac('sha256', csrfSecret).update(`session:${sessionJti}`).digest('hex');
}

export function verifySessionCsrfToken(
  sessionJti: string,
  presentedToken: string | undefined,
  csrfSecret: string,
): boolean {
  if (!presentedToken) return false;
  const expected = computeSessionCsrfToken(sessionJti, csrfSecret);
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(presentedToken.trim(), 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function mintInternalGenieMcpToken(userId: string, config: AppConfig, ttlSeconds = 120): string {
  return jwt.sign(
    {
      sub: userId,
      jti: randomUUID(),
      tokenType: 'genie-internal',
      scope: 'mcp:commerce',
    },
    config.internalMcpTokenSecret,
    {
      algorithm: 'HS256',
      expiresIn: ttlSeconds,
      audience: INTERNAL_GENIE_MCP_AUDIENCE,
      issuer: 'twiggy-api',
    },
  );
}

export function verifyMcpServiceAuthToken(
  token: string,
  config: AppConfig,
): McpServiceAuthClaims | null {
  try {
    const decoded = jwt.verify(token, config.mcpServiceSecret, {
      algorithms: ['HS256'],
      audience: MCP_SERVICE_API_AUDIENCE,
      issuer: 'twiggy-mcp',
    });
    if (typeof decoded === 'string' || !decoded.jti) {
      return null;
    }
    return decoded as unknown as McpServiceAuthClaims;
  } catch {
    return null;
  }
}

export function verifyMcpUserContextToken(
  token: string,
  config: AppConfig,
): McpUserContextClaims | null {
  try {
    const decoded = jwt.verify(token, config.mcpServiceSecret, {
      algorithms: ['HS256'],
      audience: MCP_USER_CONTEXT_AUDIENCE,
      issuer: 'twiggy-mcp',
    });
    if (
      typeof decoded === 'string' ||
      !decoded.sub ||
      !decoded.jti ||
      (decoded.authChannel !== 'internal_genie' && decoded.authChannel !== 'external_mcp')
    ) {
      return null;
    }
    return decoded as unknown as McpUserContextClaims;
  } catch {
    return null;
  }
}
