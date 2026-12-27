# Twiggy Genie — Google Gemini AI Setup & Function Calling Guide

Twiggy Genie uses **Google Gemini** (`GeminiLlmDriver` in `apps/api/src/modules/agent/llmAdapter.ts`) as its primary LLM provider via the official Gemini REST API (`POST /v1beta/models/<model>:generateContent`).

---

## 1. Selected Model & Official API Highlights

* **Default Verified Model (`LLM_MODEL`):** `gemini-2.5-flash` (confirmed present on `GET /v1beta/models` with `generateContent`)
* **Other Verified Live Models:** `gemini-flash-latest`, `gemini-3.5-flash`, `gemini-3-flash-preview`, `gemini-2.5-flash-lite`

### Official Integration Architecture
1. **Header Authentication (`x-goog-api-key`):** Sends `GEMINI_API_KEY` (or `LLM_API_KEY` / `GOOGLE_API_KEY`) via the official `x-goog-api-key` HTTP header rather than query URL parameters so keys stay out of server/proxy access logs.
2. **Native JSON-Schema Function Declarations:** Declares all 13 MCP commerce tools via `tools[0].functionDeclarations[].parametersJsonSchema`, preserving Zod-generated constraints cleanly (`$schema` metadata stripped safely).
3. **Thinking-Model `thoughtSignature` & Multi-Call Alignment:**
   - Captures opaque `thoughtSignature` strings returned on Gemini `functionCall` parts and echoes them back byte-for-byte in subsequent conversation turns (required by Gemini 3+ thinking models to avoid `400` validation errors).
   - Groups parallel `role: 'tool'` outputs from a single assistant step into one `role: 'user'` turn containing multiple `functionResponse` parts.
4. **English, Tamil (`தமிழ்`) & Tanglish Support:**
   - Gemini handles multilingual English, Tamil script, and Tanglish queries natively while `GenieAgentService` reinforces confirmation/cancellation detection (`ஆம்`, `சரி`, `aama`, `confirm pannu` vs `வேண்டாம்`, `venam`, `cancel pannu`) and blocks unsafe confirmations or untrusted prompt-injection overrides.

> **Hugging Face Support Preserved:** `HuggingFaceLlmDriver` (`LLM_PROVIDER=huggingface`, `HF_TOKEN`) remains intact and selectable via environment configuration without code changes.

---

## 2. How to Configure Google Gemini

1. Open **Google AI Studio** (`https://aistudio.google.com/apikey`).
2. Click **Create API Key** for your Google Cloud project and copy the full key (modern Google Auth keys start with `AQ.` and are ~53 chars; legacy keys start with `AIza`).
3. Put the configuration in your **gitignored** `apps/api/.env` (or Render Environment settings — never put API keys in `apps/web/.env`, never commit `.env`, and never share keys in chat):

```dotenv
LLM_PROVIDER=gemini
GEMINI_API_KEY=AIza_OR_AQ_REPLACE_WITH_YOUR_GEMINI_API_KEY
LLM_MODEL=gemini-2.5-flash
LLM_BASE_URL=https://generativelanguage.googleapis.com
LLM_TIMEOUT_MS=30000
LLM_MAX_RETRIES=2
```

4. Restart the Commerce API (`npm run dev:api` locally) so it picks up the new environment values.
5. Verify non-secret readiness on `GET http://localhost:4000/health` (or `GET http://localhost:5173/health`):

```json
"llm": {
  "provider": "gemini",
  "configured": true,
  "model": "gemini-2.5-flash"
}
```

---

## 3. Retries, Timeouts & Diagnostics

* **Timeout & Retry:** Enforces `LLM_TIMEOUT_MS` (default `30000` ms) with `AbortController` and retries `408`/`429`/`500`/`502`/`503`/`504` responses up to `LLM_MAX_RETRIES` (default `2`) with bounded exponential backoff, respecting client cancellation (`AbortSignal`).
* **Structured Error Classification:**
  * `INVALID_API_KEY` (`401` / `API_KEY_INVALID`) & `KEY_RESTRICTION` (`API_KEY_HTTP_REFERRER_BLOCKED`, IP/service restrictions) -> `502 LLM_AUTH_ERROR`
  * `API_NOT_ENABLED` (`SERVICE_DISABLED` / `ACCESS_NOT_CONFIGURED`) & `BILLING_OR_FREE_TIER_UNAVAILABLE` (`403 PERMISSION_DENIED` when Google requires billing at `https://aistudio.google.com/billing`) -> `502 LLM_PERMISSION_DENIED`
  * Missing/unsupported model (`404`/`422`) -> `502 LLM_MODEL_UNAVAILABLE`
  * `429` after retries -> `503 LLM_RATE_LIMITED`
  * Timeout -> `504 LLM_TIMEOUT`
  * Missing key -> `503 LLM_NOT_CONFIGURED`
* **Log & Error Redaction:** `apps/api/src/lib/logger.ts` and `llmAdapter.ts` automatically mask `gemini_api_key`, `x-goog-api-key`, `?key=`, `AIza*`, and `AQ.*` tokens before emitting logs or error details.
