# Twiggy Genie — Standalone Backend (`twiggy-backend`)

Independent Node.js + Express + TypeScript + Prisma 7 backend repository containing:

- `apps/api`: Commerce API, authentication/CSRF, checkout/budget/allergen safety, order simulator, and Genie AI agent host (`groq` via Groq Cloud API)
- `apps/mcp`: Standalone Streamable HTTP MCP Server (`@modelcontextprotocol/sdk`, 13 registered tools)
- `packages/shared`: Shared constants, Zod schemas, DTO types, and allergen safety helpers
- `apps/api/prisma`: Schema, migrations, and idempotent seed script (`120` restaurants, `3,000` dishes)
- `twiggy dataset/`: Read-only official dataset + `intents.json`
- `eval/`: 40-intent benchmark harness (`npm run eval`)
- `tests/`: Unit, Commerce API, MCP, Groq Cloud provider, multilingual guardrail, and PostgreSQL integration tests

> Database credentials and all API/JWT secrets stay strictly inside `twiggy-backend`. Real `.env` files are never committed and are excluded via `.gitignore`.

---

## Local Setup

```bash
npm install
cp apps/api/.env.example apps/api/.env
cp apps/mcp/.env.example apps/mcp/.env
```

Edit `apps/api/.env` with your PostgreSQL `DATABASE_URL` and optional Groq Cloud credentials (`LLM_PROVIDER=groq`, `GROQ_API_KEY`, `GROQ_MODEL=openai/gpt-oss-120b`), and ensure `INTERNAL_MCP_TOKEN_SECRET` and `MCP_SERVICE_SECRET` match between `apps/api/.env` and `apps/mcp/.env`.

```bash
npm run build:shared
npm run db:generate
npm run db:migrate:deploy
npm run db:seed
```

## Scripts

```bash
npm run dev:api    # Start Commerce API (http://localhost:4000)
npm run dev:mcp    # Start MCP Server (http://localhost:4100/mcp)
npm run typecheck  # TypeScript check across shared, api, mcp, Prisma config & seed
npm run build      # Build shared, api, and mcp
npm test           # Run Vitest suite (live PG tests skip automatically if DATABASE_URL unset)
npm run eval       # Run deterministic 40-intent MCP evaluation (pass -- --live-llm for live provider)
```

## Render Deployment (`render.yaml`)

1. Provision a hosted PostgreSQL database (Neon / Render PostgreSQL).
2. Deploy `render.yaml` creating two web services:
   - `twiggy-commerce-api` (`/health`) — set `DATABASE_URL`, `CORS_ORIGINS` (your Vercel frontend origin), `COOKIE_SAMESITE=none`, `COOKIE_SECURE=true`, `INTERNAL_MCP_TOKEN_SECRET`, `MCP_SERVICE_SECRET`, `MCP_SERVER_URL`, `LLM_PROVIDER=groq`, `GROQ_API_KEY`, `GROQ_MODEL=openai/gpt-oss-120b`, `LLM_BASE_URL=https://api.groq.com/openai/v1`.
   - `twiggy-mcp-server` (`/health`) — set matching `INTERNAL_MCP_TOKEN_SECRET`, `MCP_SERVICE_SECRET`, `COMMERCE_API_URL`, `CORS_ORIGINS`, and optional `EXTERNAL_MCP_AUTH_SECRET`.
3. Seed the hosted database once with `DATABASE_URL="..." npm run db:seed`.

## Separation Notes

- **`tests/ui/web-ui.test.tsx`** from the original monorepo couples React UI components (`apps/web`) directly to the Express API (`apps/api`) and is therefore kept in the original monorepo rather than duplicated here; `twiggy-frontend` carries its own standalone UI smoke test suite (`tests/smoke.test.tsx`).
- **`packages/shared/src/`** is mirrored into `twiggy-frontend/src/shared/`. Whenever API DTOs, error codes, or allergen constants change here, update `twiggy-frontend/src/shared/` accordingly.
