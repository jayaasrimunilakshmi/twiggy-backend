# Twiggy Genie — Verified Commerce API & MCP Tool Reference

Every route, HTTP status code, and MCP tool below reflects the actual implemented codebase in `apps/api/src/` and `apps/mcp/src/tools/registry.ts`.

---

## 1. Commerce API Endpoints (`apps/api`, default port `4000`)

All browser routes (except public discovery & `/health`) use `HttpOnly` session cookies (`twiggy_session`) paired with `X-CSRF-Token` validation on state-changing requests (`POST`, `PATCH`, `DELETE`). Supplying a caller `userId` or `user_id` body/query field is rejected with `403 FORBIDDEN`.

### Health
* `GET /health` and `GET /api/health` -> `200 OK` (`database: "connected"`, non-secret `llm` status) or `503` if PostgreSQL check fails.

### Authentication & Profile
* `GET /api/auth/csrf` -> `200 OK` issues CSRF token header/JSON for session cookie.
* `POST /api/auth/register` -> `201 Created` (creates user, sets `twiggy_session`, returns `user` + `csrfToken`), `400`, `409 DUPLICATE` email, `429 RATE_LIMITED`.
* `POST /api/auth/login` -> `200 OK`, `401 UNAUTHORIZED`, `429 RATE_LIMITED`.
* `POST /api/auth/logout` -> `200 OK` (revokes JWT `jti`, clears session cookie).
* `GET /api/auth/me` -> `200 OK` authenticated user + fresh CSRF token, or `401 UNAUTHORIZED`.
* `PATCH /api/profile` -> `200 OK` updates diet (`veg` / `nonveg` / `jain`), declared allergens, budget limit, default address/coordinates.

### Restaurant, Menu & Dish Discovery (Public Read-Only)
* `GET /api/restaurants` -> `200 OK` filters: `city`, `cuisine`, `q`, `openOnly`, `priceBand` (`1–4`), `minRating`, `limit`, `offset`. Restaurant descriptions are tagged `descriptionUntrustedWarning: true`.
* `GET /api/restaurants/:id` -> `200 OK` (`restaurant` + `availability`) or `404 NOT_FOUND`.
* `GET /api/restaurants/:id/menu` -> `200 OK` (`restaurant`, `dishes[]`, `allergenDisclaimer`) or `404 NOT_FOUND`.
* `GET /api/dishes` -> `200 OK` filters: `city`, `cuisine`, `restaurantId`, `q`, `diet`, `excludeAllergens`, `maxPrice`, `minSpiceLevel`, `maxSpiceLevel`, `maxPrepMinutes`, `openOnly`, `limit`, `offset`. Triggers conservative empty-set `safetyNotice` if an untracked allergen (`fish`, `sesame`, etc.) cannot be verified (`ingredients_available=false`).
* `GET /api/dishes/:id` -> `200 OK` (`dish` + parent `restaurant`) or `404 NOT_FOUND`.

### Cart, Two-Phase Checkout & Orders (Authenticated User Isolation)
* `GET /api/cart` -> `200 OK` returns active cart, fee/tax breakdown, `prepMinutesMax`, and `etaNote` (`ETA_UNAVAILABLE` if travel config or coordinates unset).
* `POST /api/cart/items` -> `200 OK` adds `dish_id` + `quantity` (`replace_cart?: boolean`). Enforces open kitchen (`422 RESTAURANT_CLOSED`), diet (`422 DIET_VIOLATION`), allergens (`422 ALLERGEN_CONFLICT` / `ALLERGEN_UNCERTAIN`), single-restaurant rule (`409 CART_RESTAURANT_MISMATCH`). Invalidates any pending confirmation token.
* `PATCH /api/cart/items/:dishId` -> `200 OK` updates quantity (`0` removes item) & invalidates confirmation token.
* `DELETE /api/cart/items/:dishId` -> `200 OK` removes dish & invalidates confirmation token.
* `POST /api/cart/abandon` -> `200 OK` marks active cart `ABANDONED`.
* `POST /api/checkout/preview` -> `200 OK` revalidates status, safety, hard budget (`422 BUDGET_EXCEEDED`), and issues expiring single-use `confirmationToken` bound to user, cart, items, and quoted total.
* `POST /api/checkout/confirm` -> `201 Created` (or `200 OK` on matching `idempotency_key` replay within `DUPLICATE_ORDER_WINDOW_SECONDS`). Rejects bare `confirmed: true`, expired tokens, tampered totals, or budget overruns; executes atomically inside Prisma transaction.
* `GET /api/orders` -> `200 OK` paginated user order history.
* `GET /api/orders/:id` -> `200 OK` order snapshot + tracking status (`403 FORBIDDEN` for other users, `404 NOT_FOUND`).

### Genie AI Concierge (SSE & JSON)
* `POST /api/agent/chat` -> `200 OK` executes multi-turn conversation via authenticated MCP connection (`503 LLM_NOT_CONFIGURED` if LLM provider is unconfigured).
* `POST /api/agent/chat/stream` -> `200 OK` (`text/event-stream`) emitting `session`, `status`, `tool_call`, `tool_result`, `token`, `done`, and `error` events.
* `GET /api/agent/sessions/:id` & `DELETE /api/agent/sessions/:id` -> `200 OK` (owner-checked, `403` cross-user).

---

## 2. MCP Server (`apps/mcp`, default port `4100`, Streamable HTTP `/mcp`)

* `GET /health` -> `200 OK` verifying upstream Commerce API health.
* `/mcp` -> Streamable HTTP MCP endpoint requiring `Authorization: Bearer <token>`:
  * **Internal Genie:** HS256 JWT (`aud=twiggy-mcp-internal`) verified via `INTERNAL_MCP_TOKEN_SECRET`.
  * **External MCP Client:** Optional JWT (`aud=twiggy-mcp-external`) verified via `EXTERNAL_MCP_AUTH_SECRET` when configured.

### Registered Tools (13 Total)
* **Verified Official Challenge Tool Names:**
  1. `get_menu` — `{ restaurant_id }` (`readOnlyHint: true`)
  2. `add_to_cart` — `{ dish_id, quantity?, replace_cart? }` (`readOnlyHint: false`)
* **[PROVISIONAL / UNVERIFIED] Tools Pending Official Challenge Spec Confirmation:**
  3. `get_user_profile` — `{}`
  4. `search_restaurants` — `{ city?, cuisine?, q?, openOnly?, priceBand?, minRating?, limit?, offset? }`
  5. `search_dishes` — `{ city?, cuisine?, restaurantId?, q?, diet?, excludeAllergens?, maxPrice?, minSpiceLevel?, maxSpiceLevel?, maxPrepMinutes?, openOnly?, limit?, offset? }`
  6. `get_cart` — `{}`
  7. `update_cart_item` — `{ dish_id, quantity }`
  8. `remove_from_cart` — `{ dish_id }`
  9. `abandon_cart` — `{}`
  10. `preview_checkout` — `{ hard_budget_inr?, delivery_address?, delivery_lat?, delivery_lng?, high_value_reconfirmed? }`
  11. `confirm_order` — `{ confirmation_token, idempotency_key, hard_budget_inr? }`
  12. `get_order` — `{ order_id }`
  13. `list_orders` — `{ limit?, offset? }`
