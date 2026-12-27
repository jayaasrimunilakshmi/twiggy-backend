# Twiggy Genie — Hugging Face Inference Providers & AI Agent Setup

Twiggy Genie integrates natively with **Hugging Face Inference Providers** via the OpenAI-compatible router at `https://router.huggingface.co/v1/chat/completions` (`apps/api/src/modules/agent/llmAdapter.ts`).

---

## 1. Selected Model & Rationale

* **Default Verified Model (`LLM_MODEL`):** `Qwen/Qwen2.5-72B-Instruct`
* **Supported Alternative:** `meta-llama/Llama-3.3-70B-Instruct` (or any OpenAI-compatible tool-calling model hosted on Hugging Face Inference Providers)

### Why `Qwen/Qwen2.5-72B-Instruct` is the Default
1. **Multilingual Tokenization & Intent Comprehension:** Handles **English**, **Tamil script (தமிழ்)**, and Romanized **Tanglish** queries (e.g., `"Chennai la pure veg saapadu 350 kulla venum, peanut illama"`) reliably within multi-turn conversations.
2. **Native Function / Tool Calling Fidelity:** Supports JSON Schema `tools` and `tool_choice: 'auto'`, returning typed `tool_calls` that match Twiggy Genie's 13 MCP tools (`get_menu`, `add_to_cart`, `search_dishes`, `preview_checkout`, `confirm_order`, etc.) and consuming `role: 'tool'` results across multi-turn dialogue.
3. **Provider Pinning via Router Suffixes:** Supports pinning an inference provider directly via `HF_INFERENCE_PROVIDER` (e.g. `together`, `novita`, `deepinfra`, `fastest`, `cheapest`), producing `Qwen/Qwen2.5-72B-Instruct:together` automatically without editing code.

> **Important Honesty Note:** Tool-calling reliability across third-party open-weights providers depends on your configured `HF_TOKEN` permissions, provider billing quota, and chosen provider backend. When `HF_TOKEN` / `LLM_API_KEY` is absent or `LLM_PROVIDER=none`, live Hugging Face inference returns `503 LLM_NOT_CONFIGURED` cleanly without faking AI responses.

---

## 2. How to Configure Hugging Face Locally or in Production

1. Go to **Hugging Face Settings -> Access Tokens** (`https://huggingface.co/settings/tokens`).
2. Create a **Fine-grained** user access token with **"Make calls to Inference Providers"** permission enabled.
3. Copy the token (`hf_...`) and place it in your **gitignored** `apps/api/.env` (or Render Environment Variables in production — never put tokens in `apps/web/.env`, never commit `.env`, and never share tokens in chat):

```dotenv
LLM_PROVIDER=huggingface
HF_TOKEN=hf_REPLACE_WITH_YOUR_FINE_GRAINED_TOKEN
LLM_MODEL=Qwen/Qwen2.5-72B-Instruct
LLM_BASE_URL=https://router.huggingface.co/v1
# Optional provider pinning / routing policy suffix:
# HF_INFERENCE_PROVIDER=together
LLM_TIMEOUT_MS=30000
LLM_MAX_RETRIES=2
```

4. Restart the Commerce API (`npm run dev:api` locally) so it reads the updated configuration.
5. Verify non-secret readiness on `GET http://localhost:4000/health` (expected JSON field `"llm": { "provider": "huggingface", "configured": true, "model": "Qwen/Qwen2.5-72B-Instruct" }`).

---

## 3. Built-in Reliability, Safety & Guardrails

* **Transient Retry & Timeout Protection:** `fetchJsonWithTimeoutAndRetry` enforces `LLM_TIMEOUT_MS` via `AbortController` and retries HTTP `408`/`429`/`500`/`502`/`503`/`504` up to `LLM_MAX_RETRIES` with bounded exponential backoff, while honoring client stream cancellation (`AbortSignal`).
* **Actionable Upstream Errors (Without Leaking Tokens):**
  * `401` / `403` -> `502 LLM_AUTH_ERROR`
  * `402` -> `502 LLM_RATE_LIMITED` (credits/quota exhausted)
  * `404` / `422` -> `502 LLM_MODEL_UNAVAILABLE`
  * `429` after retries -> `503 LLM_RATE_LIMITED`
  * Timeout -> `504 LLM_TIMEOUT`
  * Secret logger scrubber redacts `hf_token`, `llm_api_key`, `Bearer ...`, and `hf_*` prefixes before any log is emitted.
* **Genie + MCP Policy Enforcement:**
  * Genie connects strictly over `StreamableHTTPClientTransport` (`apps/api/src/modules/agent/mcpClient.ts`) using short-lived internal JWTs (`twiggy-mcp-internal`, `aud=twiggy-mcp-internal`).
  * Unregistered or hallucinated tool calls, spoofed `userId` arguments, merchant-description address hijacks, and premature `confirm_order` calls (without prior preview + explicit English/Tamil/Tanglish confirmation) are blocked deterministically server-side in `GenieAgentService`.
