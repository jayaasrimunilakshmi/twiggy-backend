import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { PrismaClient } from '../generated/prisma/client.js';

const currentDir = dirname(fileURLToPath(import.meta.url));
const apiServiceEnvPath = resolve(currentDir, '../../.env');
const rootFallbackEnvCandidates = [
  resolve(currentDir, '../../../.env'),
  resolve(currentDir, '../../../../.env'),
];

/**
 * Loads `apps/api/.env` non-destructively (host/runtime `process.env` values always win).
 * Falls back to monorepo root `.env` only when `apps/api/.env` is not present.
 */
export function loadApiEnvIfPresent(): void {
  const candidates = [apiServiceEnvPath, ...rootFallbackEnvCandidates];
  for (const candidate of candidates) {
    if (!existsSync(candidate)) {
      continue;
    }
    const parsed = parseEnv(readFileSync(candidate, 'utf8'));
    for (const [key, value] of Object.entries(parsed)) {
      if (process.env[key] === undefined && value !== undefined) {
        process.env[key] = value;
      }
    }
    return;
  }
}

/** Backwards-compatible alias for `loadApiEnvIfPresent`. */
export const loadRootEnvIfPresent = loadApiEnvIfPresent;

export function getDatabaseUrl(): string {
  loadApiEnvIfPresent();
  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    throw new Error(
      'DATABASE_URL environment variable is required. Configure it in the host environment or copy .env.example to .env at the repository root.',
    );
  }
  return databaseUrl;
}

export interface DatabaseClients {
  pool: Pool;
  prisma: PrismaClient;
}

export function createPrismaClient(connectionString = getDatabaseUrl()): DatabaseClients {
  const pool = new Pool({ connectionString });
  const adapter = new PrismaPg(pool);
  const prisma = new PrismaClient({ adapter });
  return { pool, prisma };
}

let sharedClients: DatabaseClients | undefined;

export function getPrismaClient(): PrismaClient {
  if (!sharedClients) {
    sharedClients = createPrismaClient();
  }
  return sharedClients.prisma;
}

export async function disconnectPrisma(): Promise<void> {
  if (!sharedClients) {
    return;
  }
  const { prisma, pool } = sharedClients;
  sharedClients = undefined;
  await prisma.$disconnect();
  await pool.end();
}
