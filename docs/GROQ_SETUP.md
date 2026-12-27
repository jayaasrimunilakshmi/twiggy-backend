# Twiggy Genie — Groq Cloud AI Setup & Tool-Calling Guide

Twiggy Genie uses **Groq Cloud** (`GroqLlmDriver` in `apps/api/src/modules/agent/llmAdapter.ts`) as its sole LLM provider via Groq's official OpenAI-compatible Chat Completions API (`POST https://api.groq.com/openai/v1/chat/completions`).

---

## 1. Configuration & Supported Models

* **Default Model (`GROQ_MODEL`):** `openai/gpt-oss-120b` (flagship open-weight MoE, native tool calling, ~500 tok/s)
* **Alternatives:** `openai/gpt-oss-20b` (low-latency, ~1,000 tok/s) or `qwen/qwen3.8-27b` (multilingual/Tamil preview option)
* **Endpoint (`LLM_BASE_URL`):** `https://api.groq.com/openai/v1` (requests go to `/chat/completions`)
* **Auth Header:** `Authorization: Bearer <GROQ_API_KEY>` (keys use `gsk_` prefix; never logged or passed in query URLs)

### Environment Variables (`apps/api/.env`)

```dotenv
LLM_PROVIDER=groq
GROQ_API_KEY=gsk_REPLACE_WITH_YOUR_GROQ_API_KEY
GROQ_MODEL=openai/gpt-oss-120b
LLM_BASE_URL=https://api.groq.com/openai/v1
LLM_TIMEOUT_MS=30000
LLM_MAX_RETRIES=2
```

* `GROQ_API_KEY` takes precedence over generic `LLM_API_KEY`.
* `GROQ_MODEL` takes precedence over generic `LLM_MODEL` and `DEFAULT_GROQ_MODEL` (`openai/gpt-oss-120b`).
* Any legacy or unsupported `LLM_PROVIDER` value fails closed (`503 LLM_NOT_CONFIGURED`) without silently substituting another provider or mock response.

---

## 2. Free-Tier Rate Limits & Safety Notes

Groq's Free Plan is enforced per organization and per model (check exact quotas at `https://console.groq.com/settings/limits`):

* **RPM:** ~10–30 requests/min
* **RPD:** ~100–1,000 requests/day
* **TPM:** ~8,000 tokens/min *(note: 13 MCP tool schemas + system prompt + multi-turn history + Tamil tokens count toward TPM)*
* **TPD:** ~200,000 tokens/day

`GroqLlmDriver` handles `HTTP 413` (TPM/payload exceeded) explicitly as `LLM_RATE_LIMITED` (`TPM_OR_PAYLOAD_LIMIT_EXCEEDED`), honors `Retry-After` headers on transient `429`/`5xx` retries, and never retries mid-stream after the first SSE token is emitted.

---

## 3. Capabilities & Guardrails

* **Conversation History & System Instructions:** Sends `system`, `user`, `assistant` (including `tool_calls`), and `tool` (`tool_call_id` + JSON string `content`) directly matching Groq's Chat Completions API.
* **Real SSE Streaming (`stream: true`):** `/api/agent/chat/stream` streams upstream `text/event-stream` token deltas live, reassembles fragmented streamed `tool_calls`, and avoids duplicate chunk emission.
* **MCP Parity & Independent Guardrails:** All 13 commerce tools execute through `@twiggy/mcp` Streamable HTTP with allergen disclaimers (`ingredients_available=false`, `DECLARED_PARTIAL`), dietary checks, budget enforcement, prompt-injection quarantine, explicit confirmation gates, and user ownership checks enforced server-side.
* **Log & Error Redaction:** `groq_api_key`, `llm_api_key`, `Authorization: Bearer ...`, and `gsk_*` token prefixes are masked before logging or error emission.

---

## 4. Safe Live Verification Steps (Manual — Requires Your Key)

> Live Groq API calls are **not** run automatically. Avoid running all 40 live eval intents in one burst on the free tier.

1. Generate an API key (`gsk_...`) at **Groq Console** (`https://console.groq.com/keys`).
2. Set `LLM_PROVIDER=groq`, `GROQ_API_KEY=<your gsk_... key>`, and `GROQ_MODEL=openai/gpt-oss-120b` inside gitignored **`apps/api/.env`** (never inside `apps/web/.env` or git).
3. Restart the Commerce API (`npm run dev:api`).
4. Confirm non-secret readiness at `GET http://localhost:4000/health` (or `http://localhost:5173/health`):
   ```json
   "llm": { "provider": "groq", "configured": true, "model": "openai/gpt-oss-120b" }
   ```
5. Run a targeted 1–2 turn smoke test via `/genie` (English, Tamil, or Tanglish) verifying real `search_dishes` → `add_to_cart` → `preview_checkout` → explicit confirmation → `confirm_order` execution.
