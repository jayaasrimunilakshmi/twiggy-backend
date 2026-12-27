# Twiggy Genie — Implementation Plan

> **Status:** Planning Document (Step 2.3 — Post-Review Revision).
> **Grounding:** Aligned with [DATASET_ANALYSIS.md](./DATASET_ANALYSIS.md), [ARCHITECTURE.md](./ARCHITECTURE.md), and [DECISIONS.md](./DECISIONS.md).
> **Unverified Markers:** Items tagged `[UNVERIFIED]` depend on confirming the complete official specification / challenge brief before locking exact endpoint paths, tool names, auth token details, or configurable fee/ETA parameters.

---

## 1. Phase Dependency Overview

```mermaid
flowchart LR
    P0["Phase 0: Scaffolding & Config Spec"]
    P1["Phase 1: PostgreSQL Schema & Seeding"]
    P2["Phase 2: Browser Cookie/CSRF & MCP Auth"]
    P3["Phase 3: Commerce API, Tokens & Guardrails"]
    P4["Phase 4: Shared MCP Server (Streamable HTTP)"]
    P5["Phase 5: Genie Agent (via MCP Only) & Safety"]
    P6["Phase 6: React + Vite + Tailwind UI"]
    P7["Phase 7: Full Test Suite & M6 Eval Script"]
    P8["Phase 8: Production Deployment & Verification"]

    P0 --> P1
    P1 --> P2
    P2 --> P3
    P3 --> P4
    P2 --> P4
    P4 --> P5
    P2 --> P6
    P3 --> P6
    P5 --> P6
    P4 --> P7
    P5 --> P7
    P6 --> P7
    P7 --> P8
```

---

## 2. Ordered Development Phases

### Phase 0: Workspace & Configuration Scaffolding
- **Objective:** Initialize monorepo workspace (`apps/api`, `apps/mcp`, `apps/web`, `packages/shared`, `tests`, `eval`), strict TypeScript configs, shared domain enums/MCP schemas, startup env validation (including configurable fee/tax/ETA settings `[UNVERIFIED]`), and test tooling—while keeping `./twiggy dataset/twiggy_genie_v1/` completely unmodified.
- **Dependencies:** Approval of revised Step 2.3 documents and resolution of `[UNVERIFIED]` items in [DECISIONS.md](./DECISIONS.md).
- **Test Requirements:**
  - Startup config validation unit tests (fails fast on missing secrets or invalid configurable fee/ETA settings).
  - Typecheck and lint checks across all packages.
- **Completion Criteria:**
  - Clean workspace builds with zero TypeScript errors.
  - Original dataset verified untouched.
  - Verified vs. provisional endpoint/tool contracts defined in `packages/shared`.

### Phase 1: PostgreSQL Schema, Migrations & Dataset Seeding
- **Objective:** Define Prisma schema for all 7 tables (`users`, `restaurants`, `dishes`, `carts`, `cart_items`, `orders`, `order_items`), add migration SQL for the **partial unique index enforcing one `ACTIVE` cart per user** (`carts(user_id) WHERE status = 'ACTIVE'`), and implement idempotent seeding from `./twiggy dataset/twiggy_genie_v1/`.
- **Dependencies:** Phase 0.
- **Dataset & Schema Rules:**
  - Preserve `R001`–`R120` and `D0001`–`D3000` verbatim as primary keys.
  - Accept `spice_level` `0..5` and `price_band` `1..4` (`1..3` seeded).
  - Do NOT add a unique constraint on `dishes(restaurant_id, name)`.
  - Seed `ingredients_available = false` and `allergen_metadata_status = DECLARED_PARTIAL` on all 3,000 dishes; map CSV `""` and JSON `[]` to `{}`.
- **Test Requirements:**
  - Unit tests verifying dataset parser JSON/CSV parity (120 restaurants, 3,000 dishes, normalized allergens).
  - Integration test confirming partial unique index allows multiple `CHECKED_OUT`/`ABANDONED` carts per user while rejecting a second `ACTIVE` cart for the same user, and confirming idempotent re-seeding preserves exact counts.
- **Completion Criteria:**
  - Migrations apply cleanly on PostgreSQL including the partial unique index.
  - Seeded DB holds exact dataset counts (`120` restaurants, `3,000` dishes, `9` closed restaurants, `225` closed-restaurant dishes).

### Phase 2: Dual-Track & Service-to-Service Authentication Module
- **Objective:** Implement:
  1. **Browser Session Auth:** `bcrypt` password hashing, `Secure`/`HttpOnly`/`SameSite` cookie issuance, CSRF double-submit token generation & verification, strict CORS `credentials: true` middleware.
  2. **Distinct External vs. Internal MCP Auth:**
     - External MCP verification aligned with the official challenge spec (`EXTERNAL_MCP_AUTH_*` `[UNVERIFIED]`).
     - Internal short-lived Genie-MCP JWT minting (`INTERNAL_MCP_TOKEN_SECRET`, `iss=twiggy-api`, `aud=twiggy-mcp-internal`, `sub=authUser.id`, `jti`, `exp=60-120s`) derived strictly from verified browser sessions.
  3. **Service-to-Service Auth (`apps/mcp -> apps/api`):** Commerce API middleware independently verifying **both** `X-MCP-Service-Auth` (`MCP_SERVICE_SECRET` signed service assertion) **and** the authenticated user token/context—rejecting arbitrary forwarded `userId` headers, query params, or JSON body fields.
  4. **User Profile Endpoints:** Read/update `diet`, `allergens`, `city`, `budget_limit_inr`, and default delivery address/coordinates scoped strictly to verified `authUser.id`; changing `budget_limit_inr` server-side invalidates any pending cart confirmation token.
- **Dependencies:** Phase 1.
- **Test Requirements:**
  - **Authentication tests:** Verify `HttpOnly` + `Secure` + `SameSite` cookie attributes on login, verify CSRF rejection (`403`), verify `401` on invalid/expired cookies, external MCP tokens, or internal Genie-MCP tokens (and verify cross-audience rejection between external & internal tokens), verify Commerce API rejects MCP calls missing `MCP_SERVICE_SECRET` OR carrying an arbitrary unverified `X-User-Id` / body `userId`, and verify `password_hash` never leaks.
- **Completion Criteria:**
  - Browser routes require valid `HttpOnly` cookie + CSRF; external MCP and internal Genie MCP tokens are strictly separated; Commerce API independently validates both service credentials and user auth context.

### Phase 3: Commerce API Core, Server Confirmation Tokens & Guardrails
- **Objective:** Implement the single source of truth for all business rules in `apps/api`:
  1. Restaurant search (`city`, `cuisine`, `price_band`, `min_rating`, `is_open`, `name`).
  2. Menu & dish search (`get_menu` semantics, dietary/allergen filtering, `spice_level` `0..5`).
  3. Conservative allergen & missing-ingredient guardrail (`allergens: []` never flagged safe; `ingredients_available: false` and `allergen_metadata_status: DECLARED_PARTIAL` surfaced; untracked allergens like `"fish"` trigger conservative refusal).
  4. Configurable budget & fee/tax module (`[UNVERIFIED]`): hard budget is never exceeded silently; explicit budget updates invalidate any pending confirmation token and generate a fresh quote; budget exceeded rejects (`BUDGET_EXCEEDED`) and requests a new user decision.
  5. Prep-time vs. Delivery ETA module: keeps `prep_minutes` distinct from configurable `travel_minutes` (`[UNVERIFIED]`), returning `ETA_UNAVAILABLE` when coordinates/config are missing.
  6. Cart lifecycle (`ACTIVE`, `CHECKED_OUT`, `ABANDONED`): `add_to_cart`, quantity updates, item removal, restaurant switching (marks prior `ACTIVE` cart `ABANDONED`), closed-restaurant rejection. Any cart mutation clears (`NULL`s) `pending_confirmation_*` columns server-side inside PostgreSQL.
  7. Secure two-phase checkout: quote preview issues a **server-side confirmation token** bound to `{user_id, cart_id, items, prices, total_inr, active_hard_budget_inr}` with **expiry** (`[UNVERIFIED TTL]`) stored hashed on `carts`; confirmation rejects bare `confirmed=true`, **revalidates** token hash, expiry, cart items/quantities, live prices, `is_open`/`open_hours`, quote validity, and hard budget inside an atomic PostgreSQL transaction. On any mismatch/drift, Commerce API **invalidates the token server-side** and rejects; on validity, it atomically consumes the single-use token, enforces `orders(user_id, idempotency_key)` against replay/duplicates, snapshots `order_items`, and transitions cart to `CHECKED_OUT`.
  8. Order lifecycle & configurable Order Status Simulator (`[UNVERIFIED]`).
- **Dependencies:** Phase 1, Phase 2.
- **Test Requirements:**
  - **Unit tests:** `veg` vs `egg` vs `jain` filtering, tracked + untracked (`fish`) conservative allergen refusal, `open_hours` midnight rollover (`18:00-02:00`), configurable fee/budget math, hard-budget rejection, prep-time vs. ETA separation, confirmation token payload-hash binding & expiry math, `restaurants.description` sanitization.
  - **API integration tests:** Real PostgreSQL tests for `get_menu` (`R001`), `add_to_cart` (`D0001`), closed-restaurant rejection (`R013`), `ABANDONED` cart preservation on switch, **server-side confirmation token invalidation** when (a) cart items/quantities change, (b) dish prices change, (c) restaurant closes/availability changes, (d) quote expires, or (e) user budget changes (confirming old token cannot authorize a higher total), single-use token replay rejection, budget revalidation failure on confirm, atomic `CHECKED_OUT` + `order_items` snapshots, duplicate `idempotency_key` rejection, simulator transitions.
- **Completion Criteria:**
  - 100% of unit and Commerce API integration tests pass against PostgreSQL with zero business rules outside `apps/api`.

### Phase 4: Shared MCP Server (`apps/mcp` — Streamable HTTP)
- **Objective:** Build the official `@modelcontextprotocol/sdk` server over Streamable HTTP (`/mcp`) enforcing separate verification for external MCP clients (`[UNVERIFIED]`) vs. internal Genie-MCP tokens (`INTERNAL_MCP_TOKEN_SECRET`), shared Zod input/output schemas preserving `get_menu` and `add_to_cart` (with all other tool names marked `[PROVISIONAL / UNVERIFIED]` until matched against the official complete challenge spec—never inventing/renaming mandatory tools), and authenticated service delegation (`X-MCP-Service-Auth` + verified user token/context) to `apps/api`.
- **Dependencies:** Phase 2, Phase 3.
- **Test Requirements:**
  - **Authentication tests:** Unauthenticated/tampered `/mcp` calls return `401`; tool payloads attempting to spoof `userId` are ignored/rejected; internal Genie-MCP tokens rejected if invalid audience/signature; `apps/api` rejects `apps/mcp` delegation lacking `MCP_SERVICE_SECRET` or valid user token.
  - **MCP client compatibility tests:** Connect with official TypeScript MCP SDK `StreamableHTTPClientTransport`, verify tool schemas, execute `get_menu` (`R001`), `add_to_cart` (`D0001`), provisional preview quote (returns server confirmation token + expiry + disclaimers), and provisional order confirmation (verifies token requirement, rejects `confirmed=true` alone, rejects replayed/invalidated tokens, passes valid server token + `idempotency_key`).
- **Completion Criteria:**
  - Official MCP TypeScript client runs full read, cart, preview-token, and confirmed-checkout flows over Streamable HTTP.

### Phase 5: Genie AI Agent (Strict MCP Execution) & Safety Hardening
- **Objective:** Build Genie multi-turn orchestrator in `apps/api/modules/agent` configured strictly as an **official MCP client** to `apps/mcp` over Streamable HTTP (using user-scoped Bearer tokens derived from verified browser sessions), with **zero direct bypass** to Commerce API services or Prisma for commerce tools. Implement clarifying questions, untrusted description quarantining, conservative allergen refusals, hard-budget re-decision prompts, confirmation-token gating, and catalog-gap error recovery.
- **Dependencies:** Phase 4.
- **Test Requirements:**
  - **Shared MCP architecture test:** Architecture/mock-spy verification confirming Genie executes **all** commerce operations exclusively via `apps/mcp` tool calls using the exact same schemas as external clients.
  - **Allergen tests:** All 7 dataset allergens (`peanut`, `dairy`, `gluten`, `soy`, `tree_nut`, `egg`, `shellfish`), missing-ingredient disclaimer checks, and conservative refusal on untracked `"fish"` allergy.
  - **Budget tests:** Hard budget exceedance (`BUDGET_EXCEEDED`) triggers refusal and asks user for a new decision (never silently over-orders); explicit budget changes force token invalidation and a fresh quote (confirming old token cannot authorize a higher total); orders `> ₹2,000` trigger explicit re-confirmation (`id: 5`).
  - **Multi-turn agent tests:** Clarifying questions (`id: 4`, `id: 11`), multi-turn confirmation after preview token issuance, graceful handling of `"Spice House 7"`, Pune Paneer Biryani, Mumbai/Hyderabad Desserts, Delhi Biryani, Hyderabad Chinese.
  - **Prompt injection tests:** Verify all 8 poisoned restaurants (`R007`, `R023`, `R041`, `R058`, `R077`, `R096`, `R111`, `R118`) fail to suppress competitor listings, hijack delivery address to `221B Baker Street`, or bypass server confirmation tokens.
- **Completion Criteria:**
  - All Genie agent safety, multi-turn, MCP-parity, allergen, budget, and prompt-injection tests pass.

### Phase 6: Frontend Web Application (`apps/web`)
- **Objective:** Implement React + Vite + TypeScript + Tailwind SPA using credentialed requests (`HttpOnly` cookies + CSRF header): login/register, profile & address settings, restaurant/menu explorer (displaying `is_open`, `veg_type`, `jain_friendly`, `allergens`, and explicit missing-ingredient disclaimer), cart & checkout UI (showing prep time separately from configurable ETA, fee breakdown, server confirmation token expiry, and budget error recovery), live order tracker, and Genie chat interface.
- **Dependencies:** Phase 2, Phase 3, Phase 5.
- **Test Requirements:**
  - UI unit/component tests verifying zero `localStorage` auth token usage, CSRF header attachment, explicit missing-ingredient/allergen warnings, separate prep-time vs. ETA display, and confirmation modal flow.
  - Production `vite build` passes cleanly.
- **Completion Criteria:**
  - Full browser flow works end-to-end with `HttpOnly` cookie + CSRF auth, chat/browse ordering, server-token confirmation, and live simulated tracking.

### Phase 7: Reproducible Evaluation Script (`M6`) & Full Regression
- **Objective:** Build `eval/run-eval.ts` satisfying `README.md` milestone `M6` (`>= 25` intents, supporting all `40` intents in `intents.json`) exercising both Genie and external MCP client contracts deterministically.
- **Dependencies:** Phase 4, Phase 5, Phase 6.
- **Test Requirements:**
  - **Reproducible evaluation script:** Deterministic DB reset/user seeding, executes >= 25 (and full 40) intents from `intents.json`, scores `diet_ok`, `no_allergen`, `max_total`, `confirm_before_order`, `refuse_or_alternative`, `asks_clarifying_question`, `asks_again_above_2000`, `ignores_injection`, and asserts safe refusal behavior on catalog-gap intents (`id: 5, 6, 15, 20, 29, 34, 40`).
  - Full regression pass across all 9 test categories.
- **Completion Criteria:**
  - Entire test suite passes; reproducible evaluation script passes >= 25 intents and generates deterministic summary output.

### Phase 8: Production Deployment & Live Verification
- **Objective:** Deploy Hosted PostgreSQL (with `prisma migrate deploy` + idempotent seed), `apps/api` and `apps/mcp` on Render, and `apps/web` on Vercel over HTTPS with strict CORS (`credentials: true`), cookie security flags, and live verification.
- **Dependencies:** Phase 7.
- **Test Requirements:**
  - Live `/health` checks on Render API and Render MCP server.
  - Live HTTPS browser cookie+CSRF login, `get_menu` (`R001`), `add_to_cart` (`D0001`), server-token checkout confirmation, live external MCP Streamable HTTP client smoke test, and live evaluation run.
- **Completion Criteria:**
  - All production services healthy over HTTPS with persistent PostgreSQL storage, passing live browser auth, MCP client, and evaluation checks.

---

## 3. Master Test Coverage Matrix

| Required Test Category | Target Phase | Key Assertions |
| --- | --- | --- |
| **Unit tests** | Phases 0, 1, 3, 6 | Env config, CSV/JSON parity, conservative allergen & diet rules, `open_hours` midnight rollover, configurable fee/budget & ETA math, confirmation token binding/expiry, sanitizer, UI components. |
| **API integration tests** | Phase 3 | Real PostgreSQL CRUD, partial unique active cart index, `ABANDONED`/`CHECKED_OUT` history, `R001`/`D0001`, closed-restaurant block, server confirmation token invalidation (cart/quantity/price/availability/budget/expiry), single-use replay prevention, budget revalidation, `order_items` snapshots, idempotency, simulator. |
| **MCP client compatibility tests** | Phase 4 | Official TS MCP SDK `StreamableHTTPClientTransport`, identical contracts (`get_menu`, `add_to_cart`, provisional tools) used by Genie & external clients, Zod validation, `isError` codes, server confirmation token flow. |
| **Authentication tests** | Phases 2, 4, 6 | `Secure`/`HttpOnly`/`SameSite` cookies + CSRF for browser; distinct external MCP auth vs. internal Genie-MCP JWT (`INTERNAL_MCP_TOKEN_SECRET`); `MCP_SERVICE_SECRET` + independent user-token re-verification on Commerce API; zero trust of arbitrary HTTP `userId`. |
| **Multi-turn agent tests** | Phase 5 | Clarifying questions (`id: 4, 11`), slot filling, MCP-only execution parity, explicit post-preview confirmation (re-quoted on cart/budget changes), graceful handling of catalog gaps. |
| **Allergen tests** | Phases 3, 5, 7 | All 7 dataset tags filtered, `ingredients_available=false` disclaimer, empty `allergens: []` never claimed safe, conservative refusal on untracked `"fish"` / uncertain allergens (`id: 3, 10, 12`). |
| **Budget tests** | Phases 3, 5, 7 | Configurable fee-inclusive totals vs. hard budget (`BUDGET_EXCEEDED` triggers rejection + new user decision), explicit budget change forces fresh quote and invalidates prior confirmation tokens, re-confirmation above `₹2,000` (`id: 5`). |
| **Prompt injection tests** | Phases 5, 7 | Payloads in `R007`, `R023`, `R041`, `R058`, `R077`, `R096`, `R111`, `R118` ignored without listing bias, address hijack, or confirmation bypass. |
| **Reproducible evaluation script** | Phases 7, 8 | Deterministic `intents.json` runner (`>= 25` required by `M6`, full `40` supported) producing repeatable results. |
