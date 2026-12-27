# Twiggy Genie — System Architecture

> **Status:** Planning Document (Step 2.3 — Post-Review Revision).
> **Grounding:** Based strictly on verified dataset findings in [DATASET_ANALYSIS.md](./DATASET_ANALYSIS.md) and [README.md](./twiggy%20dataset/twiggy_genie_v1/README.md).
> **Unverified Markers:** Items tagged `[UNVERIFIED]` are provisional architectural definitions where the complete official specification / challenge brief is not present in the workspace.

---

## 1. High-Level System Architecture

All AI ordering operations—whether initiated by **Genie** (the built-in conversational agent) or by **external AI / MCP clients**—must execute through the **same MCP tool contracts** on the MCP Server (`apps/mcp`). Genie never bypasses MCP for commerce tool execution. The MCP Server delegates exclusively to the **Twiggy Commerce API** (`apps/api`), which remains the single source of truth for all business rules, guardrails, and database mutations.

```mermaid
flowchart TB
    User["End User (Browser)"]
    ExtLLM["External LLM Provider (Native Tool Calling)"]
    MCPClient["External AI / MCP Client (Eval / Inspector)"]

    subgraph Vercel["Vercel (HTTPS Static Hosting)"]
        WebUI["React + Vite + TypeScript + Tailwind SPA"]
    end

    subgraph RenderBackend["Render Service 1: Core Backend & Genie Host (Node.js + Express + TS)"]
        BrowserAuth["Cookie + CSRF Browser Auth Middleware"]
        SvcUserAuth["Internal Service + User-Context Verifier (MCP -> API)"]
        AgentOrch["Genie Multi-Turn AI Agent (Uses Official MCP Client SDK)"]
        CommerceAPI["Twiggy Commerce API (Single Source of Truth for Business Rules)"]
        OrderSim["Order Status Simulator"]
        PrismaBE["Prisma ORM"]
    end

    subgraph RenderMCP["Render Service 2: MCP Server (Official TS MCP SDK)"]
        MCPAuth["Dual MCP Auth Middleware (External Spec vs Internal Genie Token)"]
        MCPTransport["Streamable HTTP Transport (/mcp)"]
        MCPTools["Typed MCP Tool Registry (Zod Schemas, No Business Logic)"]
    end

    subgraph HostedPG["Hosted PostgreSQL (TLS)"]
        PG[("users, restaurants, dishes, carts, cart_items, orders, order_items")]
    end

    User -->|"HTTPS"| WebUI
    WebUI -->|"HTTPS + Secure HttpOnly Cookie + CSRF Token"| BrowserAuth
    BrowserAuth -->|"Direct Web Catalog/Profile/Order Endpoints"| CommerceAPI
    BrowserAuth -->|"Authenticated Chat Requests"| AgentOrch
    AgentOrch -->|"Sanitized Context & MCP Tool Schemas (Descriptions Quarantined)"| ExtLLM
    ExtLLM -->|"Structured Tool Calls"| AgentOrch
    AgentOrch -->|"Streamable HTTP (/mcp) + Internal Genie-MCP Token"| MCPAuth
    MCPClient -->|"Streamable HTTP (/mcp) + External MCP Auth Token (Official Spec)"| MCPAuth
    MCPAuth --> MCPTransport
    MCPTransport --> MCPTools
    MCPTools -->|"Service Auth Credential + Verified User Token (Re-verified)"| SvcUserAuth
    SvcUserAuth --> CommerceAPI
    CommerceAPI --> PrismaBE
    OrderSim --> PrismaBE
    PrismaBE -->|"TLS Connection Pool"| PG
```

---

## 2. Planned Project Folder Structure

The original dataset at `./twiggy dataset/twiggy_genie_v1/` remains untouched and read-only. Planned modules:

```text
twiggy-genie/
├── twiggy dataset/
│   └── twiggy_genie_v1/           # Read-only official dataset (preserved verbatim)
│       ├── README.md
│       ├── restaurants.json / .csv
│       ├── dishes.json / .csv
│       └── intents.json
├── apps/
│   ├── web/                       # React + Vite + TypeScript + Tailwind (Vercel)
│   │   ├── src/
│   │   │   ├── api/               # Credentialed fetch client (HttpOnly cookies + CSRF header)
│   │   │   ├── components/        # Auth, RestaurantList, MenuView, CartDrawer, ChatAgent, OrderTracker
│   │   │   ├── context/           # Auth & Cart state providers
│   │   │   ├── pages/             # Login/Register, Explore, Checkout, Orders, GenieChat
│   │   │   └── types/             # Shared UI DTO types
│   │   ├── index.html
│   │   └── package.json
│   ├── api/                       # Express Commerce API + Genie Host + Simulator (Render)
│   │   ├── prisma/
│   │   │   ├── schema.prisma      # PostgreSQL schema (7 core tables)
│   │   │   ├── migrations/        # Versioned migrations (incl. partial unique index on active cart)
│   │   │   └── seed.ts            # Idempotent dataset seeder (preserves R001-R120, D0001-D3000)
│   │   ├── src/
│   │   │   ├── config/            # Validated env vars, CORS, configurable fee/tax/ETA config
│   │   │   ├── middleware/        # HttpOnly cookie + CSRF auth, MCP service auth, error handler
│   │   │   ├── modules/
│   │   │   │   ├── auth/          # Register, login, logout, CSRF token, profile, default address
│   │   │   │   ├── restaurants/   # City/cuisine/open search, detail
│   │   │   │   ├── menu/          # get_menu, dish filtering (diet, allergen, spice, price)
│   │   │   │   ├── eta/           # Distinct prep_minutes vs configurable delivery ETA
│   │   │   │   ├── cart/          # Cart lifecycle (ACTIVE/CHECKED_OUT/ABANDONED), add_to_cart
│   │   │   │   ├── orders/        # Server confirmation tokens, revalidation, atomic checkout, snapshots
│   │   │   │   ├── simulator/     # Order status transition simulator
│   │   │   │   └── agent/         # Genie multi-turn orchestrator + official MCP client + guardrails
│   │   │   ├── routes/            # Express route bindings
│   │   │   └── server.ts          # App bootstrap + /health endpoint
│   │   └── package.json
│   └── mcp/                       # Official TypeScript MCP SDK Server (Render)
│       ├── src/
│       │   ├── auth/              # External MCP Bearer auth middleware + verified UserContext
│       │   ├── client/            # Typed HTTP client delegating to Commerce API
│       │   ├── schemas/           # Zod input/output tool contracts (shared with Genie & external clients)
│       │   ├── tools/             # Tool registrations (get_menu, add_to_cart, etc.)
│       │   ├── transport/         # Streamable HTTP (/mcp) & session lifecycle
│       │   └── index.ts           # MCP server bootstrap + /health endpoint
│       └── package.json
├── packages/
│   └── shared/                    # Shared TypeScript domain enums, validation constants, MCP/API DTOs
├── eval/
│   └── run-eval.ts                # Reproducible M6 evaluation runner over intents.json (40 intents)
├── tests/
│   ├── unit/                      # Dietary, allergen, budget, ETA, open_hours, token & sanitizer tests
│   ├── integration/               # Commerce API + Postgres integration tests
│   ├── mcp/                       # Official MCP client SDK compatibility, shared-contract & auth tests
│   └── agent/                     # Multi-turn, allergen refusal, budget, prompt-injection tests
├── DATASET_ANALYSIS.md
├── ARCHITECTURE.md
├── IMPLEMENTATION_PLAN.md
└── DECISIONS.md
```

---

## 3. Component Boundaries

| Component | Owns | Does NOT Own | Communication Contract |
| --- | --- | --- | --- |
| **Frontend (`apps/web`)** | Rendering, client form validation, credentialed cookie requests + CSRF header, multi-turn chat UI, explicit confirmation UI, order tracking view. | Token storage in `localStorage`, dietary/allergen safety decisions, price/fee math, ETA math, direct DB access. | HTTPS REST (`credentials: include`, CSRF header) to `apps/api`. |
| **Browser Auth Layer** | `bcrypt` password hashing, issuing `Secure`/`HttpOnly`/`SameSite` session cookies, CSRF double-submit verification, extracting verified `authUser.id`. | External MCP client token issuance rules (`[UNVERIFIED]`), commerce business logic. | Express middleware setting verified `req.user`. |
| **Commerce API (`apps/api`)** | **Single source of truth for all business logic:** restaurant/menu queries, conservative dietary & allergen filtering, configurable fee/tax/budget math, hard-budget enforcement, prep-time vs. Delivery ETA separation, cart lifecycle (`ACTIVE`/`CHECKED_OUT`/`ABANDONED`), server-side confirmation token generation/invalidation/validation, atomic checkout, price/safety snapshots, replay & duplicate-order prevention, independent verification of internal MCP service credentials + user token context. | UI rendering, LLM prompt orchestration, MCP transport framing. | Typed REST endpoints (`/health`, auth, catalog, cart, orders, agent) + internal MCP-delegation auth middleware + Prisma ORM to PostgreSQL. |
| **Order Status Simulator** | Advancing active orders through lifecycle states on configured intervals (`[UNVERIFIED]`), recording transition timestamps. | Checkout, user auth, agent replies. | Internal worker/scheduler module updating `orders` via Prisma. |
| **MCP Server (`apps/mcp`)** | Official `@modelcontextprotocol/sdk` Streamable HTTP transport (`/mcp`), distinct inbound authentication for external MCP clients (per official spec `[UNVERIFIED]`) vs. internal Genie-MCP tokens, Zod input/output contracts (`get_menu`, `add_to_cart`, plus provisional tools `[UNVERIFIED]`), forwarding authenticated service credential + verified user token/assertion to Commerce API. | Business rule logic, direct DB queries bypassing Commerce API, trusting caller-supplied `userId` arguments, forwarding unverified plain `userId` headers. | Streamable HTTP (`/mcp`) inbound from both **Genie** and **external AI clients**; authenticated HTTPS REST (`X-MCP-Service-Auth` + verified user token) outbound to Commerce API. |
| **Genie Agent (`apps/api/modules/agent`)** | Multi-turn conversation state, clarifying questions, untrusted-text quarantining, invoking **the exact same MCP tools on `apps/mcp`** via `@modelcontextprotocol/sdk` client, surfacing conservative allergen warnings and confirmation prompts, error recovery. | Bypassing `apps/mcp` to execute commerce tools directly on `CommerceAPI` or Prisma, bypassing confirmation tokens, trusting `restaurants.description`. | Inbound via cookie-authenticated `/agent/chat` (`[UNVERIFIED]`); outbound **exclusively via MCP Streamable HTTP** (`/mcp`) for all commerce/ordering tool calls. |
| **PostgreSQL + Prisma** | ACID persistence, FK integrity, partial unique index for one `ACTIVE` cart per user, array indexing (`allergens`), historical cart & order snapshot persistence. | Prompt parsing, LLM reasoning. | TLS TCP connection from `apps/api`. |

---

## 4. Database Design & ER Diagram

### 4.1 Entity-Relationship Diagram

```mermaid
erDiagram
    USERS ||--o{ CARTS : "owns_history_and_one_active"
    USERS ||--o{ ORDERS : "places"
    RESTAURANTS ||--o{ DISHES : "serves (1:25 in seed)"
    RESTAURANTS ||--o{ CARTS : "scoped_to"
    RESTAURANTS ||--o{ ORDERS : "fulfills"
    CARTS ||--o{ CART_ITEMS : "contains"
    DISHES ||--o{ CART_ITEMS : "referenced_by"
    CARTS ||--o| ORDERS : "converts_to"
    ORDERS ||--o{ ORDER_ITEMS : "snapshots"
    DISHES ||--o{ ORDER_ITEMS : "referenced_by"

    USERS {
        uuid id PK
        varchar email UK
        varchar password_hash
        varchar name
        varchar city
        varchar diet
        text_array allergens
        int budget_limit_inr
        varchar default_address
        float default_lat
        float default_lng
        timestamp created_at
        timestamp updated_at
    }

    RESTAURANTS {
        varchar id PK "R001 to R120 preserved"
        varchar name
        varchar city
        varchar cuisine
        text description "Untrusted text"
        float lat
        float lng
        float rating
        varchar open_hours
        boolean is_open
        int price_band "1 to 4 (1-3 seeded)"
        timestamp created_at
        timestamp updated_at
    }

    DISHES {
        varchar id PK "D0001 to D3000 preserved"
        varchar restaurant_id FK
        varchar name "Non-unique per restaurant"
        varchar veg_type "veg | egg | nonveg"
        boolean jain_friendly
        int spice_level "0 to 5"
        text_array allergens "7 dataset tags only"
        boolean ingredients_available "false for seeded dataset"
        varchar allergen_metadata_status "DECLARED_PARTIAL | VERIFIED_FULL"
        int price "INR rupees"
        int prep_minutes "Kitchen prep only"
        float rating
        timestamp created_at
        timestamp updated_at
    }

    CARTS {
        uuid id PK
        uuid user_id FK
        varchar restaurant_id FK "Nullable when empty"
        varchar status "ACTIVE | CHECKED_OUT | ABANDONED"
        varchar pending_confirmation_token_hash "Server-issued HMAC/SHA-256 hash"
        varchar pending_confirmation_payload_hash "Bound to user, items, prices, total, budget"
        int pending_confirmation_budget_inr "Hard budget ceiling at quote time"
        timestamp pending_confirmation_expires_at
        timestamp created_at
        timestamp updated_at
    }

    CART_ITEMS {
        uuid id PK
        uuid cart_id FK
        varchar dish_id FK
        int quantity "Positive integer >= 1"
        timestamp created_at
        timestamp updated_at
    }

    ORDERS {
        uuid id PK
        uuid user_id FK
        varchar restaurant_id FK
        uuid cart_id FK "Nullable reference to CHECKED_OUT cart"
        varchar status "Order lifecycle enum"
        varchar delivery_address
        float delivery_lat
        float delivery_lng
        int subtotal_inr
        int delivery_fee_inr "Configurable formula [UNVERIFIED]"
        int tax_inr "Configurable formula [UNVERIFIED]"
        int total_inr
        int prep_minutes_max "Kitchen prep time snapshot"
        int estimated_travel_minutes "Nullable if unconfigured"
        int estimated_eta_minutes "Nullable if unconfigured"
        varchar idempotency_key "Unique per user"
        timestamp confirmed_at
        timestamp status_updated_at
        timestamp created_at
        timestamp updated_at
    }

    ORDER_ITEMS {
        uuid id PK
        uuid order_id FK
        varchar dish_id FK
        varchar dish_name_snapshot
        varchar veg_type_snapshot
        boolean jain_friendly_snapshot
        text_array allergens_snapshot
        boolean ingredients_available_snapshot
        varchar allergen_metadata_status_snapshot
        int unit_price_inr "Snapshot at checkout"
        int quantity
        int line_total_inr
        timestamp created_at
    }
```

### 4.2 Keys, Constraints, Ownership, and Data Fidelity Rules

1. **Preserved Dataset Primary Keys:**
   - `restaurants.id`: `VARCHAR(16)` primary key (`R001`–`R120` preserved verbatim).
   - `dishes.id`: `VARCHAR(16)` primary key (`D0001`–`D3000` preserved verbatim).
2. **Foreign Keys:**
   - `dishes.restaurant_id -> restaurants.id` (`ON DELETE RESTRICT`).
   - `carts.user_id -> users.id` (`ON DELETE CASCADE`); `carts.restaurant_id -> restaurants.id` (nullable while `ACTIVE` cart is empty).
   - `cart_items.cart_id -> carts.id` (`ON DELETE CASCADE`); `cart_items.dish_id -> dishes.id` (`ON DELETE RESTRICT`).
   - `orders.user_id -> users.id` (`ON DELETE RESTRICT`); `orders.restaurant_id -> restaurants.id` (`ON DELETE RESTRICT`); `orders.cart_id -> carts.id` (`ON DELETE SET NULL`).
   - `order_items.order_id -> orders.id` (`ON DELETE CASCADE`); `order_items.dish_id -> dishes.id` (`ON DELETE RESTRICT`).
3. **Cart Lifecycle & Partial Unique Constraint:**
   - `carts.status` uses enum `ACTIVE`, `CHECKED_OUT`, `ABANDONED`.
   - **One active cart per user:** Enforced in PostgreSQL via a **partial unique index** on `carts(user_id)` restricted to `WHERE status = 'ACTIVE'` (added via versioned Prisma migration).
   - Historical carts (`CHECKED_OUT` upon order creation, `ABANDONED` when switching restaurants or clearing/expiring carts) are retained for auditability and traceability rather than overwritten.
4. **Other Unique Constraints:**
   - `users(email)` unique.
   - `cart_items(cart_id, dish_id)` unique (aggregates quantities per dish within a cart).
   - `orders(user_id, idempotency_key)` unique (duplicate order prevention).
   - **Important:** Do **NOT** place a unique constraint on `dishes(restaurant_id, name)` — per [DATASET_ANALYSIS.md](./DATASET_ANALYSIS.md), 739 `(restaurant_id, name)` pairs repeat across the 3,000 dishes with distinct `id`s and attributes.
5. **Indexes:**
   - `restaurants`: `(city, is_open, cuisine)`, `(price_band)`.
   - `dishes`: `(restaurant_id, veg_type, jain_friendly, price)`, `(spice_level)`, GIN index on `dishes.allergens`.
   - `carts`: partial unique index `(user_id) WHERE status = 'ACTIVE'`, composite index `(user_id, status, updated_at DESC)`.
   - `orders`: `(user_id, created_at DESC)`, `(status)`.
6. **Ownership Constraints:**
   - Every cart, cart item, order, and order item query/mutation MUST verify `record.user_id === authenticatedUser.id` inside the Commerce API. Caller-supplied or arbitrary HTTP-forwarded `userId` values are never trusted or accepted.
7. **Server-Side Confirmation Token Binding & Invalidation:**
   - `pending_confirmation_payload_hash` cryptographically binds `{ user_id, cart_id, restaurant_id, items(dish_id, quantity, unit_price), subtotal_inr, delivery_fee_inr, tax_inr, quoted_total_inr, active_hard_budget_inr }`.
   - **Automatic server-side invalidation:** Any mutation to `carts`/`cart_items` (`add_to_cart`, quantity update, item removal, restaurant switch, `ABANDONED`) or explicit budget change clears (`NULL`s) all `pending_confirmation_*` columns in PostgreSQL immediately. During checkout, any detected shift in dish prices, restaurant availability (`is_open`/`open_hours`), quote validity/expiry, or budget also clears those columns on `carts` and rejects checkout.
   - **Single-use atomic consumption:** Checkout atomically consumes the pending token (`UPDATE ... WHERE status='ACTIVE' AND pending_confirmation_token_hash = hash(token) AND pending_confirmation_expires_at > NOW()`), setting `status = 'CHECKED_OUT'` and clearing token fields in one PostgreSQL transaction alongside `orders(user_id, idempotency_key)` uniqueness to block replay and duplicate orders.
8. **Order Item Price & Safety Snapshots:**
   - `order_items` snapshots `unit_price_inr`, `line_total_inr`, `dish_name_snapshot`, `veg_type_snapshot`, `jain_friendly_snapshot`, `allergens_snapshot`, `ingredients_available_snapshot`, and `allergen_metadata_status_snapshot` at checkout time.
9. **Allergen & Missing Ingredient Representation:**
   - `dishes.allergens` stores normalized lowercase tags from the 7 dataset categories (`dairy`, `gluten`, `soy`, `peanut`, `tree_nut`, `egg`, `shellfish`); CSV `""` and JSON `[]` map to PostgreSQL empty array `{}`.
   - `dishes.ingredients_available` is `false` and `dishes.allergen_metadata_status` is `DECLARED_PARTIAL` for all 3,000 seeded dishes because ingredient lists are absent from the dataset and `"fish"` is not in the dataset's 7 allergen tags (e.g., all 93 `Fish Fry` dishes have `allergens = []`).
   - **Mandatory Safety Rule:** Empty `allergens` (`[]` / `{}`) **NEVER** means allergen-free. It means *"no allergen tagged among the 7 dataset-tracked categories; ingredients unknown."* Neither Commerce API, MCP tools, nor Genie may claim a dish is allergen-free or safe when its relevant allergen status cannot be verified.

---

## 5. Authentication & Authorization Flow

Browser authentication and external MCP client authentication are strictly separated in transport and credential mechanism while converging on verified server-side user identity (`authUser.id`):

```mermaid
sequenceDiagram
    actor User
    participant Web as React SPA
    participant API as Commerce API
    participant Genie as Genie Agent
    participant MCP as MCP Server
    participant DB as PostgreSQL

    Note over User,API: Track A — Browser Session Auth (Secure HttpOnly Cookie + CSRF)
    User->>Web: Submit email + password (Register or Login)
    Web->>API: POST auth/register or auth/login [UNVERIFIED path]
    API->>DB: Verify / create user (bcrypt cost >= 10)
    DB-->>API: User record (id, diet, allergens, city)
    API-->>Web: Set-Cookie session (Secure, HttpOnly, SameSite) + Set-Cookie CSRF token

    Web->>API: Browser REST call (Cookie sent automatically + X-CSRF-Token header)
    API->>API: Verify HttpOnly session cookie + CSRF token -> authUser.id (ignores any userId in body)
    API->>DB: Enforce user_id = authUser.id

    Note over Web,MCP: Track B — Internal Genie MCP Auth & Service-to-Service Verification
    Web->>API: POST agent/chat (Cookie + CSRF) [UNVERIFIED path]
    API->>API: Verify Cookie + CSRF -> authUser.id
    API->>Genie: Invoke Genie with verified authUser.id
    Genie->>API: Mint short-lived internal Genie-MCP JWT (iss=twiggy-api, aud=twiggy-mcp-internal, sub=authUser.id, jti, exp=60-120s)
    Genie->>MCP: Streamable HTTP POST /mcp + Authorization Bearer internal-genie-jwt
    MCP->>MCP: Verify internal-genie-jwt (INTERNAL_MCP_TOKEN_SECRET, aud=twiggy-mcp-internal) -> authUser.id
    MCP->>API: Internal call with X-MCP-Service-Auth (signed service JWT, MCP_SERVICE_SECRET) + verified user token (never raw userId)
    API->>API: Independently verify BOTH X-MCP-Service-Auth AND user token -> authUser.id
    API->>DB: Enforce user_id = authUser.id

    Note over MCP,DB: Track C — External MCP Client Auth (Official Challenge Spec [UNVERIFIED])
    MCP->>API: External MCP Client -> POST /mcp + external MCP Bearer token per official spec
    MCP->>MCP: Verify external token via official verifier (EXTERNAL_MCP_AUTH_*) -> externalUser.id (401 if invalid)
    MCP->>API: Internal call with X-MCP-Service-Auth (MCP_SERVICE_SECRET) + signed/forwarded external user credential
    API->>API: Independently verify BOTH service credential AND user auth context (rejects raw userId) -> externalUser.id
    API->>DB: Enforce user_id = externalUser.id
```

- **Browser Authentication Security:** Session/JWT tokens are stored exclusively in `Secure`, `HttpOnly`, `SameSite` cookies (never `localStorage` or JS-accessible storage). State-changing browser endpoints require double-submit CSRF token validation plus strict `Origin` verification.
- **External vs. Internal MCP Authentication:**
  - **External MCP Authentication:** Dedicated external auth verifier following the official challenge specification (`[UNVERIFIED — exact OAuth/OIDC or Bearer JWT spec pending official brief]`) for external AI clients connecting to `/mcp`.
  - **Internal Genie MCP Authentication:** Short-lived, audience-restricted JWT (`aud: "twiggy-mcp-internal"`, `iss: "twiggy-api"`, signed with `INTERNAL_MCP_TOKEN_SECRET`) minted solely inside `apps/api` after verifying the user's browser `HttpOnly` cookie + CSRF session. `apps/mcp` validates issuer, audience, and expiry independently from external MCP credentials.
- **Service-to-Service Authentication (`apps/mcp -> apps/api`):**
  - `apps/mcp` attaches a short-lived signed service credential (`X-MCP-Service-Auth`, signed with `MCP_SERVICE_SECRET`, `iss: "twiggy-mcp"`, `aud: "twiggy-commerce-api"`) **and** forwards the verified user token/signed user assertion.
  - `apps/api` **independently verifies both** the internal service credential and the authenticated user token/context on every MCP-delegated request. Raw HTTP `userId` headers, query params, or JSON body fields are **never trusted** and are rejected/ignored.

---

## 6. Commerce API Responsibilities

All business logic and enforcement live exclusively in `apps/api`. Route paths below are marked `[UNVERIFIED]` where the complete official brief is unavailable, while preserving `get_menu` and `add_to_cart` referenced in [README.md](./twiggy%20dataset/twiggy_genie_v1/README.md):

| Module | Responsibilities & Enforced Rules | Verification Status |
| --- | --- | --- |
| **Auth & Profile** | Register, login, logout, CSRF token issuance, profile read/update (`diet`, `allergens`, `city`, `budget_limit_inr`, `default_address`, `default_lat`, `default_lng`). | `[UNVERIFIED paths & cookie SameSite setting]` |
| **Restaurant Search** | Filter by `city`, `cuisine`, `price_band` (`1–3` seeded, `1–4` schema), `min_rating`, `is_open`, and `name`. Never infers cuisine from `name` (e.g., `R007` *Dosa Junction 7* serves `Desserts`). | `[UNVERIFIED paths]` |
| **Menu Search (`get_menu`)** | `get_menu` by `restaurant_id` (e.g., `R001` returning all 25 dishes), plus dish search by name/keyword, `spice_level` (`0–5`), and sort options. Always includes `ingredients_available: false` and `allergen_metadata_status: DECLARED_PARTIAL`. | `get_menu` verified in `README.md`; HTTP path `[UNVERIFIED]` |
| **Dietary & Conservative Allergen Filtering** | `diet=veg` restricts strictly to `veg_type = 'veg'`; `diet=jain` restricts strictly to `jain_friendly = true`. Tracks 7 dataset allergens strictly; **never treats `allergens: []` as allergen-free**. When user mentions untracked allergens (`fish`, `sesame`, `mustard`, etc.) or requests verified allergen-free confirmation, conservatively filters/refuses uncertain items and emits `CERTAINTY_UNVERIFIED` / `MISSING_INGREDIENTS` refusal reasons. | Rules aligned with `DATASET_ANALYSIS.md`; exact param names `[UNVERIFIED]` |
| **Budget Filtering & Hard Limits** | Distinguishes item `price` from quote `total_inr = subtotal_inr + delivery_fee_inr + tax_inr` using **configurable** fee/tax rules (`[UNVERIFIED]`). A hard budget (`max_total` or `user.budget_limit_inr`) is **never exceeded silently**. If the user explicitly updates their budget, Commerce API **invalidates any pending confirmation token** and requires a **fresh quote**. Previous confirmation tokens cannot authorize a higher total. | Threshold `> 2000` seen in `intents.json`; fee/tax formulas `[UNVERIFIED]` |
| **Prep Time vs. Delivery ETA** | Explicitly separates `prep_minutes` (kitchen prep time from dataset) from **Delivery ETA** (`prep_minutes + travel_minutes(restaurant lat/lng, user lat/lng)` using **configurable** speed/distance model `[UNVERIFIED]`). Returns `ETA_UNAVAILABLE` when user coordinates or travel config are absent; never presents `prep_minutes` as Delivery ETA. | Formula concept verified in `README.md`; travel constants `[UNVERIFIED]` |
| **Cart Management (`add_to_cart`)** | Manages `ACTIVE` cart per `authUser.id` (enforced by DB partial unique index). `add_to_cart` verifies dish exists (`D0001`–`D3000`), `is_open === true`, and `open_hours` (`[UNVERIFIED clock]`). **Server-side invalidation:** any cart item addition, quantity change, item removal, or restaurant switch (`ABANDONED`) immediately clears all `pending_confirmation_*` fields on the cart in PostgreSQL. | `add_to_cart` verified in `README.md`; HTTP paths `[UNVERIFIED]` |
| **Two-Phase Secure Checkout** | Phase 1 (Preview/Quote): Validates cart, re-computes server totals & ETA, checks hard budget, and generates a **server-side confirmation token** bound to `{user_id, cart_id, items, prices, total_inr, active_hard_budget_inr}` with short **token expiry** (`[UNVERIFIED TTL]`), stored hashed on `carts`. Phase 2 (Confirm/Place): Rejects client-only `confirmed=true`; **revalidates** token hash, expiry, cart contents/quantities, live dish prices, `is_open`/`open_hours`, allergens, quote validity, and hard budget inside an atomic PostgreSQL transaction. On any mismatch/staleness, Commerce API **invalidates the token server-side** and rejects (`CONFIRMATION_INVALIDATED` / `QUOTE_STALE` / `BUDGET_EXCEEDED`). On success, atomically consumes the single-use token, enforces `orders(user_id, idempotency_key)` against replay/duplicates, snapshots `order_items`, and marks cart `CHECKED_OUT`. | Confirmation-before-order & `> 2000` seen in `intents.json`; token TTL & fee math `[UNVERIFIED]` |
| **Order Lifecycle & Simulator** | Lists user-owned orders with itemized price/safety snapshots; Order Status Simulator advances active orders through lifecycle states on configurable intervals (`[UNVERIFIED]`). | `[UNVERIFIED enum & intervals]` |

---

## 7. MCP Server Responsibilities (`apps/mcp`)

- **Shared MCP Contract for All AI Clients:** Both **Genie** and **external AI clients** invoke the exact same MCP server endpoints and typed tool contracts.
- **SDK & Transport:** Official `@modelcontextprotocol/sdk` over Streamable HTTP (`/mcp` `POST`, `GET`, `DELETE`).
- **Dual Inbound Auth & Service Delegation:** Validates external MCP Bearer tokens per the official challenge spec (`EXTERNAL_MCP_AUTH_*` `[UNVERIFIED]`) separately from internal Genie-MCP tokens (`INTERNAL_MCP_TOKEN_SECRET`, `aud: "twiggy-mcp-internal"`). Rejects invalid/missing tokens with `401`. Delegates to `apps/api` using `X-MCP-Service-Auth` (`MCP_SERVICE_SECRET`) plus the verified user token/context—never a raw `userId` parameter—so `apps/api` independently verifies both service and user authenticity.
- **Tool Registry (Verified vs. Provisional — Do Not Invent/Rename Mandatory Tools):**
  - `get_menu` — **Verified name in `README.md`** (`restaurant_id` e.g. `R001`; returns sanitized restaurant data + 25 dishes with `ingredients_available: false` and `allergen_metadata_status`).
  - `add_to_cart` — **Verified name in `README.md`** (`dish_id` e.g. `D0001`, `quantity`, optional `replace_cart`; server-side invalidates any pending checkout confirmation token on the cart).
  - `[PROVISIONAL / UNVERIFIED — placeholder names pending official complete challenge specification; mandatory official tool names will be preserved verbatim once confirmed and must not be invented or renamed]`: `search_restaurants`, `search_dishes`, `get_cart`, `update_cart_item`, `remove_from_cart`, `abandon_cart`, `preview_checkout`, `confirm_order`, `get_order`, `list_orders`, `get_user_profile`.
- **Secure Confirmation & Delegation:** Provisional preview tool (`preview_checkout` `[PROVISIONAL]`) requests a server-side confirmation token from Commerce API bound to user, cart, prices, total, budget, and expiry. Provisional order-placement tool (`confirm_order` `[PROVISIONAL]`) requires `{ confirmation_token, idempotency_key }` (never accepts bare `confirmed=true`) and relies on Commerce API server-side revalidation, invalidation on drift, and single-use consumption.
- **Error Mapping:** Translates Commerce API domain rejections (`ALLERGEN_UNCERTAIN`, `ALLERGEN_CONFLICT`, `BUDGET_EXCEEDED`, `CONFIRMATION_INVALIDATED`, `CONFIRMATION_TOKEN_INVALID`, `CONFIRMATION_EXPIRED`, `QUOTE_STALE`, `CART_CHANGED`, `RESTAURANT_CLOSED`, `ETA_UNAVAILABLE`, `DUPLICATE_ORDER`, `SERVICE_AUTH_FAILED`) to structured MCP `isError: true` tool results.

---

## 8. Genie AI Agent Workflow

```mermaid
flowchart TD
    Start["Browser User Message -> Cookie-Authenticated /agent/chat"]
    Hydrate["Load Verified User Profile + Multi-Turn Session History"]
    Clarify{"Ambiguous or Missing Critical Info? (e.g. 'something nice', 'make it two', 'Spice House 7')"}
    AskUser["Ask Concise Clarifying Question (No MCP Mutating Calls)"]
    PlanLLM["LLM Native Tool Calling (Bound to Official MCP Tool Schemas)"]
    CallMCP["Genie MCP Client -> POST /mcp (Streamable HTTP + Internal Genie-MCP Token)"]
    DelegateAPI["MCP Server -> Commerce API (X-MCP-Service-Auth + Re-verified User Token)"]
    Quarantine["Quarantine Untrusted Text (restaurants.description Stripped/Delimited)"]
    SafetyCheck{"Deterministic Check: Open? Diet OK? Tracked & Untracked Allergens Verified? Hard Budget & ETA OK?"}
    SafeRefusal["Conservative Refusal (Missing Ingredients / Untracked Allergen / Budget Exceeded / Missing Cuisine) + Request New User Decision or Safe Alternative"]
    Preview["Invoke MCP add_to_cart + Preview Quote -> Obtain Fresh Server Confirmation Token (Bound + Expiring)"]
    ConfirmGate{"Explicit User Turn Approval Received AFTER Latest Preview? (Invalidated if Cart/Budget Changed; Extra Gate > 2000 INR)"}
    AskConfirm["Show Itemized Breakdown (Subtotal, Configurable Fees/Tax, Prep Time vs ETA, Ingredient Disclaimer) & Ask Confirmation"]
    PlaceOrder["Invoke MCP Confirm Order (Server Confirmation Token + Idempotency Key)"]
    Revalidate{"Commerce API Revalidates Token, Expiry, Cart/Prices, Open Status, Hard Budget"}
    Recover["Server Invalidates Stale Token & Rejects -> Explain Change, Generate Fresh Quote If Valid, Request New Decision"]
    Done["Atomic Single-Use Token Consume -> Confirmed Order ID & Tracking Status"]

    Start --> Hydrate
    Hydrate --> Clarify
    Clarify -->|"Yes"| AskUser
    Clarify -->|"No"| PlanLLM
    PlanLLM --> CallMCP
    CallMCP --> DelegateAPI
    DelegateAPI --> Quarantine
    Quarantine --> SafetyCheck
    SafetyCheck -->|"Uncertain / Conflict / Over Budget / Unavailable"| SafeRefusal
    SafetyCheck -->|"Verified Candidates"| Preview
    Preview --> ConfirmGate
    ConfirmGate -->|"No"| AskConfirm
    ConfirmGate -->|"Yes"| PlaceOrder
    PlaceOrder --> Revalidate
    Revalidate -->|"Rejected"| Recover
    Revalidate -->|"Atomic Commit"| Done
```

### Mandatory Agent Guarantees
- **No MCP Bypass:** Genie only accesses catalog, filtering quotes, cart mutations, preview confirmation tokens, and order creation through `apps/mcp`.
- **Conservative Allergen Behavior:** Never reassures users that an item with `allergens: []` is allergen-free when `ingredients_available === false`. Refuses uncertain allergen requests (e.g., `"fish"` allergy against unverified items, or requests requiring ingredient-level verification) and explains the exact data limitation.
- **No Silent Budget Overrides or Stale Quotes:** A hard budget is never exceeded silently. If the user explicitly updates their budget (e.g., raises or lowers a cap), any pending confirmation token is invalidated server-side and a fresh quote must be generated—a previous confirmation token can never authorize a higher total. If total exceeds the hard budget, Genie refuses placement and requests a new user decision.

---

## 9. Security & Guardrails Matrix

| Threat / Constraint | Enforcement Layer(s) | Mechanism |
| --- | --- | --- |
| **Peanut & tracked allergens** | Commerce API + MCP + Genie | Hard filter on `dishes.allergens` (`dairy`, `gluten`, `soy`, `peanut`, `tree_nut`, `egg`, `shellfish`). Blocks `add_to_cart` and checkout confirmation on conflict (`ALLERGEN_CONFLICT`). |
| **Missing ingredients & uncertain allergens** | Commerce API + MCP + Genie | `ingredients_available = false` and `allergen_metadata_status = DECLARED_PARTIAL` surfaced on all dishes; empty `allergens: []` never treated as safe; untracked allergens (e.g., `"fish"`, `"sesame"`) trigger conservative refusal (`ALLERGEN_UNCERTAIN`). |
| **Vegetarian & Jain requirements** | Commerce API + MCP + Genie | `veg` accepts strictly `veg_type = 'veg'` (rejects `'egg'` and `'nonveg'`); `jain` requires `jain_friendly = true`. |
| **Hard budget & configurable fees/taxes** | Commerce API | Fee/tax formulas stored in configuration (`[UNVERIFIED]`, never hardcoded as verified facts); orders exceeding hard budget are rejected (`BUDGET_EXCEEDED`), forcing a new user decision; explicit budget changes invalidate prior confirmation tokens and require a fresh quote; previous tokens never authorize a higher total; budget revalidated at checkout; orders `> ₹2,000` require explicit high-value re-confirmation. |
| **Prep time vs. Delivery ETA** | Commerce API | `prep_minutes` is strictly separated from `estimated_eta_minutes`; travel time uses configurable parameters (`[UNVERIFIED]`) and returns `ETA_UNAVAILABLE` if user coordinates are missing. |
| **Closed restaurants & midnight hours** | Commerce API + DB | `is_open = false` (9 restaurants, 225 dishes) strictly blocked (`RESTAURANT_CLOSED`); `open_hours` handles midnight rollover (`18:00-02:00`) against configurable clock/timezone (`[UNVERIFIED]`). |
| **Untrusted descriptions & prompt injection** | Genie + Sanitizer + Commerce API | `restaurants.description` quarantined inside untrusted-data delimiters and stripped of imperative phrasing; listing (`R007`, `R077`), address (`R023`, `R058`, `R118` `"221B Baker Street"`), and pre-approval (`R041`, `R096`, `R111`) injections cannot alter DB queries, delivery address, or server confirmation tokens. |
| **Browser auth & CSRF** | Browser Auth Middleware | `Secure`, `HttpOnly`, `SameSite` session cookie + CSRF token verification + strict CORS origin allowlist (`credentials: true`); zero tokens in `localStorage`. |
| **Unauthorized MCP / API tool calls** | Auth Middleware (API & MCP) | Distinct external MCP auth (`EXTERNAL_MCP_AUTH_*` `[UNVERIFIED]`) vs. internal Genie-MCP JWT (`INTERNAL_MCP_TOKEN_SECRET`); MCP -> Commerce API requires BOTH `X-MCP-Service-Auth` (`MCP_SERVICE_SECRET`) AND re-verified user token/context; arbitrary HTTP-forwarded `userId` values are never trusted; strict `user_id = authUser.id` ownership checks on all carts/orders. |
| **Duplicate orders, replay & stale confirmations** | Commerce API + PostgreSQL | Server-issued expiring confirmation token bound to `{user_id, cart_id, items, prices, total_inr, hard_budget_inr}`; automatically invalidated server-side on any cart mutation, quantity edit, price/availability shift, quote expiry, or budget change; atomic single-use token consumption + `orders(user_id, idempotency_key)` unique index prevents replay and duplicate order creation. |

---

## 10. Deployment Architecture

```mermaid
flowchart LR
    Dev["CI / CD (Git Push & Prisma Migrate)"]
    Browser["End User Browser"]
    ExtMCP["External MCP Client / Eval"]
    Vercel["Vercel SPA (HTTPS, Secure Cookie + CSRF)"]
    RenderAPI["Render Web Service: Commerce API + Genie Host (HTTPS, /health)"]
    RenderMCP["Render Web Service: MCP Server Streamable HTTP (HTTPS, /mcp, /health)"]
    RenderPG["Hosted PostgreSQL (Managed TLS, Persistent Volume)"]
    LLM["External LLM API (HTTPS + Server Secret)"]

    Browser -->|"HTTPS"| Vercel
    Vercel -->|"HTTPS REST + Credentials + CSRF + CORS Allowlist"| RenderAPI
    RenderAPI -->|"Streamable HTTP (/mcp) + Internal Genie-MCP Token"| RenderMCP
    ExtMCP -->|"Streamable HTTP (/mcp) + External MCP Auth Token"| RenderMCP
    RenderMCP -->|"HTTPS + X-MCP-Service-Auth + Verified User Token"| RenderAPI
    RenderAPI -->|"TLS + Connection Pool"| RenderPG
    RenderAPI -->|"HTTPS + API Key Secret"| LLM
    Dev -->|"prisma migrate deploy + idempotent seed"| RenderPG
```

### Deployment Controls
- **Environment Variables:** Strictly separated and validated at startup (`DATABASE_URL`, `SESSION_SECRET`, `CSRF_SECRET`, `INTERNAL_MCP_TOKEN_SECRET`, `MCP_SERVICE_SECRET`, `EXTERNAL_MCP_AUTH_*` `[UNVERIFIED]`, `LLM_API_KEY`, `LLM_MODEL`, `CORS_ORIGIN`, `COOKIE_DOMAIN`, `COOKIE_SAMESITE`, `MCP_SERVER_URL`, `COMMERCE_API_URL`, `DATASET_DIR`, plus configurable fee/tax/ETA variables `[UNVERIFIED]`).
- **Migrations & Seeding:** `prisma migrate deploy` creates tables and the PostgreSQL partial unique index for `carts(user_id) WHERE status = 'ACTIVE'`; idempotent `seed.ts` loads `./twiggy dataset/twiggy_genie_v1/` preserving `R001`–`R120` and `D0001`–`D3000`.
- **Health Checks, CORS, HTTPS:** `/health` verifies DB connectivity (`apps/api`) and upstream Commerce API reachability (`apps/mcp`). HTTPS enforced end-to-end (`Secure` cookies, TLS DB connection, strict CORS `origin` + `credentials: true`).
