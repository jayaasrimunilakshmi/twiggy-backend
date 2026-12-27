import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { defineConfig } from 'prisma/config';

const currentDir = dirname(fileURLToPath(import.meta.url));
const apiEnvPath = resolve(currentDir, '.env');
const rootEnvPath = resolve(currentDir, '../../.env');

// Prisma 7 does not auto-load .env files. Load `apps/api/.env` first (falling back to root `.env`
// only if `apps/api/.env` is absent) without overwriting host environment variables.
for (const envPath of [apiEnvPath, rootEnvPath]) {
  if (existsSync(envPath)) {
    const parsed = parseEnv(readFileSync(envPath, 'utf8'));
    for (const [key, value] of Object.entries(parsed)) {
      if (process.env[key] === undefined && value !== undefined) {
        process.env[key] = value;
      }
    }
    break;
  }
}

const databaseUrl = process.env.DATABASE_URL?.trim();

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: {
    path: 'prisma/migrations',
    seed: 'tsx prisma/seed.ts',
  },
  // Optional for `prisma validate` / `prisma generate` when `.env` is absent;
  // required for migrations, introspection, and database commands.
  ...(databaseUrl ? { datasource: { url: databaseUrl } } : {}),
});
