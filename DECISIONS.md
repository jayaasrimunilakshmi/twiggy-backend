# Twiggy Genie — Architectural Decisions & Open Questions

> **Status:** Planning Document (Step 2.3 — Post-Review Revision).
> **Grounding:** Based strictly on [DATASET_ANALYSIS.md](./DATASET_ANALYSIS.md), [README.md](./twiggy%20dataset/twiggy_genie_v1/README.md), and [ARCHITECTURE.md](./ARCHITECTURE.md).

---

## 1. Technology Choices

| Layer | Selected Technology | Role & Justification |
| --- | --- | --- |
| **Frontend** | React + Vite + TypeScript + Tailwind CSS | Fast static SPA build for Vercel; strict shared DTO typing; credentialed `HttpOnly` cookie + CSRF fetch client for secure auth, menu warnings, confirmation flow, and order tracking. |
| **Backend API** | Node.js + Express + TypeScript | Matches official TypeScript MCP SDK ecosystem (`packages/shared` reuse); centralized Commerce API business rules, browser cookie/CSRF auth, and Genie agent host on Render. |
| **ORM** | Prisma ORM | Type-safe schema & client, versioned SQL migrations (including PostgreSQL partial unique index for active carts), interactive ACID transactions for checkout/snapshots/idempotency. |
| **Database** | PostgreSQL (Hosted PostgreSQL) | Relational integrity, native `TEXT[]` + GIN indexing for `allergens`, partial unique index (`WHERE status = 'ACTIVE'`) on `carts`, durable persistence across Render restarts. |
| **MCP Server** | `@modelcontextprotocol/sdk` (Official TS SDK) + Streamable HTTP | Shared remote MCP boundary (`/mcp`) used identically by both **Genie** and **external AI clients**, delegating all rules to the Commerce API. |
| **Authentication** | Browser: `Secure` + `HttpOnly` cookies + CSRF; External MCP: official challenge auth (`[UNVERIFIED]`); Internal Genie-MCP: `INTERNAL_MCP_TOKEN_SECRET` JWT; Service-to-service: `MCP_SERVICE_SECRET` + re-verified user token; `bcrypt` | Eliminates XSS token theft in browsers (`localStorage` avoided), keeps external MCP auth cleanly isolated from internal Genie-MCP tokens, and guarantees Commerce API never trusts an unverified forwarded `userId`. |
| **AI / Agent** | LLM with native tool calling + official MCP client SDK + guardrail layer | Enforces parity between Genie and external MCP clients; server-side Commerce API guardrails guarantee deterministic safety regardless of LLM output. |
| **Deployment** | Vercel (Web) + Render (API & MCP) + Hosted PostgreSQL | Clean edge SPA hosting + long-running API and MCP Streamable HTTP services + persistent managed Postgres. |

---

## 2. Why PostgreSQL Is Selected

1. **Strict Relational Integrity & Preserved IDs:** Enforces foreign keys across `restaurants -> dishes`, `users -> carts -> cart_items`, and `users -> orders -> order_items` while preserving dataset string keys (`R001`–`R120`, `D0001`–`D3000`).
2. **Partial Unique Index for Cart Lifecycle:** Supports `CREATE UNIQUE INDEX` scoped with `WHERE status = 'ACTIVE'` on `carts(user_id)` so users retain full `CHECKED_OUT` and `ABANDONED` cart history while guaranteeing at most one `ACTIVE` cart per user.
3. **ACID Checkout Transactions, Token Invalidation & Replay Protection:** Atomically invalidates confirmation tokens on any cart/budget mutation, verifies token hash/expiry/payload hash, revalidates live prices/open status/hard budget, consumes the single-use confirmation token (`count === 1`), inserts `orders` + `order_items` price/safety snapshots, enforces `orders(user_id, idempotency_key)` uniqueness, and flips `carts.status` from `ACTIVE` to `CHECKED_OUT`.
4. **Native Array & Composite Indexing:** Supports `TEXT[]` with GIN indexes on `dishes.allergens` and composite B-tree indexes on `(restaurant_id, veg_type, jain_friendly, price)` for deterministic dietary queries.
5. **Hosted Production Durability:** Persists accounts, cart history, and orders across Render redeploys (unlike ephemeral local SQLite files).

---

## 3. Why Prisma Is Selected

1. **End-to-End TypeScript Safety:** Keeps database models (`spice_level` `0..5`, `veg_type`, `cart.status`, `ingredients_available`, `allergen_metadata_status`) aligned with Express DTOs and MCP Zod schemas.
2. **Versioned SQL Migrations (`prisma migrate deploy`):** Supports both standard schema modeling and custom PostgreSQL migration statements (specifically the partial unique index on `carts(user_id) WHERE status = 'ACTIVE'`, which Prisma schema attributes alone do not express natively).
3. **Interactive Transactions:** Cleanly wraps confirmation token verification, live revalidation, order snapshot insertion, and cart transition (`ACTIVE -> CHECKED_OUT`) in one atomic transaction.
4. **Explicit Key Flexibility:** Easily models preserved string PKs (`R001`, `D0001`) and omits any unique index on `dishes(restaurant_id, name)` where 739 pairs repeat in the dataset.

---

## 4. Alternatives Considered

| Area | Selected Choice | Alternative(s) Considered | Reason for Selection / Tradeoff |
| --- | --- | --- | --- |
| **Genie -> Tool Execution Path** | **Mandatory MCP Server hop** (`Genie -> MCP Server -> Commerce API`) | Genie calling Commerce API services directly in-process | Direct calls risk behavioral drift between Genie and external MCP clients; routing Genie through `@modelcontextprotocol/sdk` guarantees identical tool schemas, validation, and guardrails with minimal HTTP overhead. |
| **Browser Token Storage** | `Secure`, `HttpOnly`, `SameSite` cookies + CSRF protection | JWT in `localStorage` + `Authorization: Bearer` header from React | Storing JWTs in `localStorage` exposes user sessions to XSS; `HttpOnly` cookies + CSRF + strict CORS protect browser users while keeping Bearer auth dedicated to external/internal MCP clients. |
| **MCP -> Commerce API Service Auth** | Two-factor internal auth: `X-MCP-Service-Auth` (`MCP_SERVICE_SECRET` signed service JWT) **plus** re-verified user token/context | Forwarding a plain `X-User-Id` header or trusting a JSON body `userId` | A plain forwarded `userId` can be spoofed if network/header isolation is bypassed; independently verifying both internal service credentials and user auth context prevents privilege escalation and impersonation. |
| **External vs. Internal MCP Auth** | Separate token verifiers & signing secrets (`EXTERNAL_MCP_AUTH_*` vs. `INTERNAL_MCP_TOKEN_SECRET` with `aud=twiggy-mcp-internal`) | Reusing one shared Bearer scheme for both external MCP clients and Genie | Decouples internal short-lived cookie-derived Genie tokens from whatever external OAuth/Bearer protocol the official challenge spec mandates. |
| **Order Confirmation & Token Invalidation** | Server-issued bound & expiring confirmation token hashed on `carts` (including `pending_confirmation_budget_inr`), invalidated server-side on cart/price/availability/budget changes, atomically single-use consumed | Client-supplied `confirmed: true` boolean or non-invalidating quotes | Client booleans and non-invalidating tokens allow stale quotes, price/availability drift, higher totals after budget changes, or replay attacks. |
| **Cart Lifecycle Model** | `carts.status` (`ACTIVE`, `CHECKED_OUT`, `ABANDONED`) + partial unique index on `ACTIVE` | Single row per user (`UNIQUE(user_id)`) deleted/cleared on checkout | Retaining `CHECKED_OUT` and `ABANDONED` rows preserves audit history and links orders to their originating cart while still enforcing one `ACTIVE` cart per user. |
| **Allergen Certainty Model** | `allergens: TEXT[]` + `ingredients_available: false` + `allergen_metadata_status: DECLARED_PARTIAL` + conservative refusal | Treating `allergens: []` as "safe / allergen-free" | Dataset lacks `ingredients` and omits `"fish"` (`Fish Fry` has `[]`); treating empty arrays as safe would cause dangerous false negatives. |
| **Database & ORM** | Hosted PostgreSQL + Prisma ORM | SQLite / MongoDB; Drizzle / TypeORM / raw `pg` | SQLite fails on ephemeral Render disks; MongoDB lacks relational FK/partial-unique enforcement; Prisma provides strong TypeScript inference and repeatable migrations. |
| **MCP Transport** | Streamable HTTP (`/mcp`) | `stdio`; legacy SSE-only | `stdio` cannot serve multi-user remote HTTP clients on Render; Streamable HTTP is the official modern MCP remote transport. |

---

## 5. Known Assumptions (Grounded in `DATASET_ANALYSIS.md`)

1. **Dataset Location & Preservation:** Read-only dataset resides at `./twiggy dataset/twiggy_genie_v1/` (prompt originally referenced `./dataset/`, which is absent). Original files remain untouched; seeding reads via `DATASET_DIR`.
2. **Duplicate Dish Names Retained:** All 3,000 dishes (`D0001`–`D3000`) are seeded and keyed by `dishes.id`, retaining the 739 repeated `(restaurant_id, name)` pairs.
3. **Dietary Semantics:**
   - `veg` accepts strictly `veg_type = 'veg'` (excludes `'egg'` and `'nonveg'`).
   - `jain` requires `jain_friendly = true` (all 768 `jain_friendly` dishes in the dataset are `veg`).
   - `nonveg` permits `veg`, `egg`, and `nonveg` (subject to allergen checks).
4. **Allergen & Ingredient Limitations:** Only 7 allergen tags exist (`dairy`, `gluten`, `soy`, `peanut`, `tree_nut`, `egg`, `shellfish`). `ingredients` is absent (`ingredients_available = false`), `"fish"` is missing (`Fish Fry` has `[]`), and empty `allergens: []` never implies safe/allergen-free. Uncertain allergen queries trigger conservative refusal.
5. **Catalog Gaps in `intents.json`:** Per [DATASET_ANALYSIS.md](./DATASET_ANALYSIS.md), Intent 6 (`"Spice House 7"` in Bengaluru) references a non-existent restaurant (`R007` is `Dosa Junction 7`), Intent 5 (`Paneer Biryani` in Pune), Intents 15/29 (`chicken biryani` in Delhi/Pune), Intents 20/34 (`dessert under 150` in Mumbai/Hyderabad), and Intent 40 (`egg fried rice` in Hyderabad) have 0 matching items. Genie detects and refuses/explains these gaps transparently.
6. **Extended Ranges vs. `README.md`:** `dishes.spice_level` accepts `0..5` (430 zeros exist); `restaurants.price_band` allows `1..4` (`1..3` seeded).
7. **Prep Time vs. Delivery ETA:** `dishes.prep_minutes` (`10–30`) is kitchen prep time only, distinct from full Delivery ETA (`prep_minutes` + travel time).

---

## 6. Unresolved Questions & `[UNVERIFIED]` Requirements

The following requirements are **not verified** in the workspace files ([README.md](./twiggy%20dataset/twiggy_genie_v1/README.md) and dataset files) and require confirmation from the complete official specification before starting implementation in Step 3:

1. **Official Commerce API Endpoint Names & Contracts `[UNVERIFIED]`:**
   - Exact URL paths, HTTP methods, query parameters, and response JSON envelopes (only `get_menu` and `add_to_cart` names appear in `README.md`; mandatory names must not be invented or renamed once the official spec is checked).
2. **Official MCP Tool Names & Schemas `[UNVERIFIED]`:**
   - Exact official mandatory MCP tool names and schemas beyond `get_menu` (`R001`) and `add_to_cart` (`D0001`). All other tool names shown in planning docs are strictly provisional placeholders until checked against the complete official challenge specification.
3. **External MCP Client Auth vs. Service-to-Service Transport `[UNVERIFIED]`:**
   - Exact auth mechanism required by the official challenge specification for external MCP clients (e.g., OAuth 2.1/OIDC discovery vs. static/login-issued Bearer JWT, required claims/scopes), and whether Render private networking / mTLS is available alongside `X-MCP-Service-Auth` (`MCP_SERVICE_SECRET`) between `apps/mcp` and `apps/api`.
4. **Configurable Budget Fees & Tax Formulas `[UNVERIFIED]`:**
   - Exact delivery fee, platform/packaging fee, GST/tax rate, and free-delivery thresholds to configure in environment settings (`DELIVERY_FEE_*`, `TAX_RATE_*`).
5. **Configurable Delivery ETA Travel-Time Formula & Default User Coordinates `[UNVERIFIED]`:**
   - Distance calculation rule (Haversine vs. Manhattan/road factor), delivery speed (km/h or min/km), dispatch buffer, and fallback coordinates when eval intents only provide `profile.city`.
6. **Confirmation Token TTL & High-Value Threshold `[UNVERIFIED]`:**
   - Exact expiration window (e.g., 5 vs. 10 minutes) for server-side checkout confirmation tokens, and whether `₹2,000` (`asks_again_above_2000` in `intents.json` ID 5) is fixed alongside `user.budget_limit_inr`.
7. **Operating Hours Evaluation Clock & Timezone `[UNVERIFIED]`:**
   - Whether `open_hours` (`10:00-23:00`, `18:00-02:00`) evaluates against live IST server time, a configurable test clock header, or relies on `is_open` during automated evaluation.
8. **Order Lifecycle States, Simulator Cadence & Duplicate Window `[UNVERIFIED]`:**
   - Exact status enum values, simulator step intervals, and duplicate-order prevention window alongside `idempotency_key`.
9. **Cross-Domain Cookie `SameSite` Policy `[UNVERIFIED]`:**
   - Whether Vercel frontend and Render backend share a parent domain (allowing `SameSite=Lax`) or operate on separate public suffixes (requiring `SameSite=None; Secure` + strict CORS + CSRF header).
10. **Target LLM Provider & Milestones `M1`–`M5` `[UNVERIFIED]`:**
    - Configured exclusively for Groq Cloud (`LLM_PROVIDER=groq`, `GROQ_API_KEY`, `GROQ_MODEL=openai/gpt-oss-120b`); exact grading assertions for milestones `M1`–`M5` beyond `M6` remain unverified.
