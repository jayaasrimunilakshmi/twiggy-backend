import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';

export interface McpConfig {
  nodeEnv: 'development' | 'test' | 'production';
  port: number;
  commerceApiBaseUrl: string;
  corsOrigins: string[];
  internalMcpTokenSecret: string;
  mcpServiceSecret: string;
  externalMcpAuthSecret?: string;
  externalMcpAuthMode: 'jwt' | 'disabled';
}

const devEphemeralSecrets = {
  internalMcp: randomBytes(32).toString('hex'),
  mcpService: randomBytes(32).toString('hex'),
};

function findMcpEnvFile(): string | null {
  const configDir = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(configDir, '../../.env'), // apps/mcp/.env (from src/config or dist/config)
    resolve(configDir, '../../../../.env'), // fallback to repo root .env only if apps/mcp/.env is absent
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function loadMcpEnvIfPresent(): void {
  const envPath = findMcpEnvFile();
  if (!envPath) return;
  const parsed = parseEnv(readFileSync(envPath, 'utf8'));
  for (const [key, value] of Object.entries(parsed)) {
    if (value !== undefined && process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

export const loadRootEnvIfPresent = loadMcpEnvIfPresent;

function requireOrDevSecret(
  envKey: string,
  nodeEnv: 'development' | 'test' | 'production',
  devFallback: string,
): string {
  const value = process.env[envKey]?.trim();
  if (value && value.length >= 16) {
    return value;
  }
  if (nodeEnv === 'production') {
    throw new Error(`${envKey} must be set (minimum 16 chars) in production.`);
  }
  return value || devFallback;
}

export function loadMcpConfig(): McpConfig {
  loadRootEnvIfPresent();

  const rawEnv = process.env.NODE_ENV?.trim() || 'development';
  const nodeEnv: 'development' | 'test' | 'production' =
    rawEnv === 'production' || rawEnv === 'test' ? rawEnv : 'development';

  const rawPort = Number(process.env.MCP_PORT ?? process.env.PORT ?? '4100');
  const port = Number.isInteger(rawPort) && rawPort > 0 ? rawPort : 4100;

  const rawApiUrl = (process.env.COMMERCE_API_URL ?? process.env.API_URL ?? 'http://localhost:4000/api')
    .trim()
    .replace(/\/+$/, '');
  const commerceApiBaseUrl = rawApiUrl.endsWith('/api') ? rawApiUrl : `${rawApiUrl}/api`;

  const corsOrigins = (process.env.CORS_ORIGINS ?? process.env.CORS_ORIGIN ?? 'http://localhost:5173')
    .split(',')
    .map((o) => o.trim())
    .filter((o) => o.length > 0);

  const internalMcpTokenSecret = requireOrDevSecret(
    'INTERNAL_MCP_TOKEN_SECRET',
    nodeEnv,
    devEphemeralSecrets.internalMcp,
  );
  const mcpServiceSecret = requireOrDevSecret(
    'MCP_SERVICE_SECRET',
    nodeEnv,
    devEphemeralSecrets.mcpService,
  );

  const externalMcpAuthSecret = process.env.EXTERNAL_MCP_AUTH_SECRET?.trim();
  const externalMcpAuthMode: 'jwt' | 'disabled' =
    externalMcpAuthSecret && externalMcpAuthSecret.length >= 16 ? 'jwt' : 'disabled';

  const config: McpConfig = {
    nodeEnv,
    port,
    commerceApiBaseUrl,
    corsOrigins,
    internalMcpTokenSecret,
    mcpServiceSecret,
    externalMcpAuthMode,
  };

  if (externalMcpAuthSecret && externalMcpAuthSecret.length >= 16) {
    config.externalMcpAuthSecret = externalMcpAuthSecret;
  }

  return config;
}
