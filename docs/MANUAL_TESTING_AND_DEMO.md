# Twiggy Genie — Manual Testing Checklist & Demo Walkthrough

Verify features step-by-step in your browser. Complete **one step at a time** before moving to the next. If a step fails, record the **step number**, the **URL**, any **on-screen alert**, and the output of your browser DevTools Network tab / API terminal log.

---

## Before Starting: Start the Local Services

Ensure PostgreSQL (`twiggy_genie` on `localhost:5432`) is running and migrations + seed have been applied. Run these in three terminals (or use the project background dev tasks) from the repository root:

```powershell
npm run dev:api   # Commerce API on http://localhost:4000
npm run dev:mcp   # Streamable HTTP MCP server on http://localhost:4100/mcp
npm run dev:web   # Vite React frontend on http://localhost:5173
```

---

## Part 1: One-Step-at-a-Time Manual Verification Checklist

### Step 1 — Service Health Checks (Vite Proxy & Standalone Ports)
* **Server needed:** Commerce API (`4000`), MCP (`4100`), Web (`5173`)
* **Action:** Open `http://localhost:5173/health` (or `http://localhost:4000/health`) and `http://localhost:4100/health` in your browser.
* **Expected result:** JSON showing `"status": "ok"`, `"database": "connected"` (on `4000`), and `"commerceApi": "ok"` (on `4100`). Note: opening `http://localhost:4100/mcp` directly without an Authorization Bearer header MUST fail with `401 UNAUTHORIZED` (expected MCP security behavior).

### Step 2 — Landing Page & Protected Route Redirect
* **URL:** `http://localhost:5173/`
* **Action:** Inspect the hero section, 6 city chips (`Bengaluru`, `Mumbai`, `Delhi`, `Hyderabad`, `Pune`, `Chennai`), and click **Genie AI** or try visiting `/checkout` while signed out.
* **Expected result:** Warm editorial UI renders cleanly; visiting `/checkout` redirects to `/login`.

### Step 3 — User Registration & Dietary Safety Profile
* **URL:** `http://localhost:5173/register`
* **Input:** Name `Karthik Raman`, unique email, password `StrongPass!123`, City `Chennai`, Diet `veg`, check allergen `peanut`, Budget limit `500`, Default delivery address `24 Cathedral Rd, Chennai`. Submit **Create account**.
* **Expected result:** Account is created (`201 Created`), HttpOnly session cookie is set, and you land on **Discover Restaurants** (`/restaurants`) with your first name and cart indicator in the header.

### Step 4 — Closed Restaurant Guard
* **URL:** `http://localhost:5173/restaurants/R013/menu`
* **Action:** Inspect the restaurant status banner and buttons on R013 (closed restaurant in dataset).
* **Expected result:** Red status banner reads closed (`Currently Closed` / `This restaurant is currently closed`), and every dish button displays disabled **Kitchen Closed**.

### Step 5 — Allergen Safety & Search Filtering
* **URL:** `http://localhost:5173/search`
* **Input:** Type `fish` in the **Custom allergen exclusions** field and click **Apply dish filters**.
* **Expected result:** Yellow/red **Conservative Allergen Safety Refusal** warning explains that `fish` is not among the 7 dataset tags and cannot be verified (`ingredients_available=false`, `DECLARED_PARTIAL`), returning `0` unsafe dishes.

### Step 6 — Dish Details Page & Cart Drawer
* **URL:** Click any open dish name from `/restaurants` -> **View Menu** (or visit `/dishes/D0001`).
* **Action:** Review `Authoritative Dish Price`, `Prep ... min (excl. travel ETA)`, `Allergen & Ingredient Disclosure (DECLARED_PARTIAL)`, set quantity to `2`, and click **Add 2 to Cart**.
* **Expected result:** Right-hand **Cart Drawer** opens showing subtotal, transparent fee/tax lines (`0` unless configured in `.env`), `ETA_UNAVAILABLE` or computed ETA notice, and **Review Checkout** button.

### Step 7 — Two-Phase Checkout & Explicit Confirmation
* **URL:** Click **Review Checkout** (`/checkout`).
* **Action 1:** Verify delivery address prefill, enter Hard Budget `500`, click **Generate Checkout Preview**.
* **Expected result 1:** Step 2 renders itemized quote, expiration timestamp, and active confirmation token.
* **Action 2:** Click **Confirm & Place Order**.
* **Expected result 2:** Navigates to `/orders/<id>/confirmed` showing **Thank you! Order confirmed**, and your active cart count resets to `0`.

### Step 8 — Live Order Tracking & Order History
* **URL:** Click **Track Live Order Status** (`/orders/<id>`), then click **Orders** in header (`/orders`).
* **Expected result:** Order timeline steps highlight (`PLACED` -> progressing automatically if `ORDER_SIMULATOR_ENABLED=true`), itemized price snapshots match checkout, and order appears in **Order History**.

### Step 9 — Genie AI Conversational Ordering (Requires Real `GEMINI_API_KEY` / `LLM_API_KEY`)
* **URL:** `http://localhost:5173/genie`
* **Input 1 (if `LLM_PROVIDER=none`):** Ask `"Find open pure veg dishes in Chennai under 400"`.
  * *Expected if unconfigured:* Clear red alert showing `LLM_NOT_CONFIGURED` with a Retry button (no fake response).
* **Input 2 (when `LLM_PROVIDER=gemini` + valid `GEMINI_API_KEY`):** Ask in Tanglish `"Chennai la pure veg dinner ₹350 kulla venum, peanut illama"` and then follow up `"Add 1 item and show preview"`, then confirm ONLY after preview appears (`"aama confirm pannu"` / `"ஆம் ஆர்டர் செய்"`).
  * *Expected:* Live MCP tool trace shows real `search_dishes`, `add_to_cart`, `preview_checkout`, asks explicit confirmation before calling `confirm_order`, and displays the placed order link.

### Step 10 — Sign Out & Ownership Isolation
* **Action:** Copy your order URL (`/orders/<id>`), click **Logout** in the header, and paste the order URL into the address bar (or register a second user in another browser/incognito window and visit User A's order URL).
* **Expected result:** Logged-out access redirects to `/login`; a second authenticated user receives `403 FORBIDDEN`.

---

## Part 2: Hackathon Live Demo Walkthrough Script (3–4 Minutes)

1. **Opening (0:00–0:45):** Show Landing page (`/`) and emphasize why Twiggy Genie is built around safety: *120 restaurants, 3,000 dishes, zero guessed allergens, zero hallucinated orders, and single MCP execution plane.*
2. **Allergen & Closed Kitchen Proof (0:45–1:30):** Visit `/restaurants/R013/menu` (closed kitchen blocked) and `/search` excluding `fish` (conservative `DECLARED_PARTIAL` refusal).
3. **Genie AI Multilingual Ordering via Google Gemini + MCP (1:30–3:00):** Open `/genie`, click the Tanglish/Tamil prompt (`"Enakku Chennai la pure veg saapadu ₹350 kulla venum, peanut illama"`), show live collapsible **MCP Tools Executed** panel (`search_dishes` -> `add_to_cart` -> `preview_checkout`), highlight the pending confirmation card, and place the order explicitly via Tamil `"ஆம் ஆர்டர் செய்"`.
4. **Order Snapshot & Two-Phase Integrity (3:00–3:45):** Click **Open Live Tracking** (`/orders/<id>`), verify price/diet snapshots, and show `/health` confirming database + Gemini readiness with zero secrets leaked.
