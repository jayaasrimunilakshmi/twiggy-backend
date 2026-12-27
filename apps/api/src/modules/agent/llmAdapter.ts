import { AppError } from '../../lib/errors.js';

export type LlmRole = 'system' | 'user' | 'assistant' | 'tool';

export interface LlmToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  /** Opaque reasoning signature returned by Gemini thinking models on functionCall parts. */
  thoughtSignature?: string;
}

export interface LlmMessage {
  role: LlmRole;
  content: string;
  toolCallId?: string;
  toolName?: string;
  toolCalls?: LlmToolCall[];
}

export interface LlmToolDefinition {
  name: string;
  description: string;
  parametersJsonSchema: Record<string, unknown>;
}

export interface LlmCompletionResult {
  content: string;
  toolCalls: LlmToolCall[];
}

export interface LlmDriver {
  generateTurn(input: {
    messages: LlmMessage[];
    tools: LlmToolDefinition[];
    signal?: AbortSignal;
  }): Promise<LlmCompletionResult>;
}

export const DEFAULT_GEMINI_MODEL = 'gemini-2.5-flash';
export const DEFAULT_GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com';
export const DEFAULT_HF_MODEL = 'Qwen/Qwen2.5-72B-Instruct';
export const DEFAULT_HF_ROUTER_BASE_URL = 'https://router.huggingface.co/v1';

export interface ProviderLlmConfig {
  provider: 'huggingface' | 'openai' | 'gemini' | 'anthropic' | 'none';
  apiKey?: string | undefined;
  model?: string | undefined;
  baseUrl?: string | undefined;
  inferenceProvider?: string | undefined;
  timeoutMs?: number | undefined;
  maxRetries?: number | undefined;
  retryBaseDelayMs?: number | undefined;
}

export interface LlmProviderReadiness {
  ready: boolean;
  provider: ProviderLlmConfig['provider'];
  model: string | null;
  baseUrl: string | null;
  reason?: string;
}

export function resolveHuggingFaceModelId(model?: string, inferenceProvider?: string): string {
  const baseModel = model?.trim() || DEFAULT_HF_MODEL;
  const suffix = inferenceProvider?.trim().replace(/^:+/, '');
  if (!suffix || baseModel.includes(':')) {
    return baseModel;
  }
  return `${baseModel}:${suffix}`;
}

export function checkLlmProviderConfig(config: ProviderLlmConfig): LlmProviderReadiness {
  if (config.provider === 'none') {
    return {
      ready: false,
      provider: 'none',
      model: null,
      baseUrl: null,
      reason: 'LLM_PROVIDER is set to none.',
    };
  }
  if (!config.apiKey || !config.apiKey.trim()) {
    return {
      ready: false,
      provider: config.provider,
      model: config.model ?? null,
      baseUrl: config.baseUrl ?? null,
      reason:
        config.provider === 'gemini'
          ? 'Missing GEMINI_API_KEY / LLM_API_KEY for Google Gemini.'
          : config.provider === 'huggingface'
            ? 'Missing HF_TOKEN / LLM_API_KEY for Hugging Face Inference Providers.'
            : `Missing LLM_API_KEY for provider ${config.provider}.`,
    };
  }
  if (config.provider === 'gemini') {
    return {
      ready: true,
      provider: 'gemini',
      model: config.model?.trim() || DEFAULT_GEMINI_MODEL,
      baseUrl: config.baseUrl?.trim() || DEFAULT_GEMINI_BASE_URL,
    };
  }
  if (config.provider === 'huggingface') {
    return {
      ready: true,
      provider: 'huggingface',
      model: resolveHuggingFaceModelId(config.model, config.inferenceProvider),
      baseUrl: config.baseUrl?.trim() || DEFAULT_HF_ROUTER_BASE_URL,
    };
  }
  if (config.provider === 'openai') {
    return {
      ready: true,
      provider: 'openai',
      model: config.model ?? 'gpt-4o-mini',
      baseUrl: config.baseUrl?.trim() || 'https://api.openai.com/v1',
    };
  }
  return {
    ready: true,
    provider: 'anthropic',
    model: config.model ?? 'claude-3-5-sonnet-latest',
    baseUrl: 'https://api.anthropic.com',
  };
}

const RETRYABLE_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

function isAbortLikeError(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.name === 'AbortError' || err.name === 'TimeoutError')
  );
}

function waitMs(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason instanceof Error ? signal.reason : new Error('Aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function scrubUpstreamSecretText(rawText: string, apiKey?: string): string {
  let out = rawText;
  if (apiKey && apiKey.trim().length >= 6) {
    out = out.split(apiKey.trim()).join('[REDACTED]');
  }
  return out
    .replace(/(Bearer\s+)[A-Za-z0-9._\-]+/gi, '$1[REDACTED]')
    .replace(/([?&]key=)[^&\s]+/gi, '$1[REDACTED]')
    .replace(/\bAIza[0-9A-Za-z_\-]{16,}\b/g, 'AIza[REDACTED]')
    .replace(/\bAQ\.[0-9A-Za-z._\-]{20,}\b/g, 'AQ.[REDACTED]')
    .replace(/\bhf_[A-Za-z0-9]{10,}\b/g, 'hf_[REDACTED]');
}

function buildUpstreamHttpError(input: {
  provider: string;
  status: number;
  model: string;
  upstreamMsg?: string;
  upstreamErrorStatus?: string;
  upstreamReasons?: string[];
  apiKeyToScrub?: string;
}): AppError {
  const { provider, status, model } = input;
  const reasons = input.upstreamReasons ?? [];
  const safeMsg = input.upstreamMsg
    ? scrubUpstreamSecretText(input.upstreamMsg, input.apiKeyToScrub).slice(0, 320)
    : undefined;
  const detailSuffix = safeMsg ? `: ${safeMsg}` : '.';
  const baseDetails: Record<string, unknown> = {
    provider,
    upstreamStatus: status,
    ...(input.upstreamErrorStatus ? { upstreamErrorStatus: input.upstreamErrorStatus } : {}),
    ...(reasons.length > 0 ? { upstreamReasons: reasons } : {}),
  };

  if (status === 401 || status === 403 || (status === 400 && safeMsg)) {
    const isInvalidKey =
      status === 401 ||
      reasons.includes('API_KEY_INVALID') ||
      (safeMsg ? /api key not valid|invalid api key|expired.*api key|invalid credentials/i.test(safeMsg) : false);

    if (isInvalidKey) {
      return new AppError(
        502,
        'LLM_AUTH_ERROR',
        `Upstream ${provider} rejected API key (HTTP ${status}, INVALID_API_KEY)${detailSuffix}`,
        { ...baseDetails, errorCategory: 'INVALID_API_KEY' },
      );
    }

    const isKeyRestriction =
      reasons.some((r) =>
        [
          'API_KEY_HTTP_REFERRER_BLOCKED',
          'API_KEY_IP_ADDRESS_BLOCKED',
          'API_KEY_ANDROID_APP_BLOCKED',
          'API_KEY_IOS_APP_BLOCKED',
          'API_KEY_SERVICE_BLOCKED',
        ].includes(r),
      ) ||
      (safeMsg ? /referrer|ip address|key restriction|not authorized to use this service/i.test(safeMsg) : false);

    if (isKeyRestriction) {
      return new AppError(
        502,
        'LLM_AUTH_ERROR',
        `Upstream ${provider} API key restriction blocked request (HTTP ${status}, KEY_RESTRICTION)${detailSuffix}`,
        { ...baseDetails, errorCategory: 'KEY_RESTRICTION' },
      );
    }

    const isApiDisabled =
      reasons.some((r) => ['SERVICE_DISABLED', 'ACCESS_NOT_CONFIGURED'].includes(r)) ||
      (safeMsg ? /has not been used in project|it is disabled|api is not enabled|access not configured/i.test(safeMsg) : false);

    if (isApiDisabled) {
      return new AppError(
        502,
        'LLM_PERMISSION_DENIED',
        `Upstream ${provider} API is disabled for this project (HTTP ${status}, API_NOT_ENABLED)${detailSuffix}`,
        { ...baseDetails, errorCategory: 'API_NOT_ENABLED' },
      );
    }

    const isBillingOrFreeTier = safeMsg
      ? /free tier is not available|set up billing|paid tier|project-unavailable|billing/i.test(safeMsg)
      : false;

    if (status === 403 && (isBillingOrFreeTier || input.upstreamErrorStatus === 'PERMISSION_DENIED')) {
      const category = isBillingOrFreeTier ? 'BILLING_OR_FREE_TIER_UNAVAILABLE' : 'PERMISSION_DENIED';
      return new AppError(
        502,
        'LLM_PERMISSION_DENIED',
        `Upstream ${provider} permission error (HTTP 403, ${category})${detailSuffix}`,
        { ...baseDetails, errorCategory: category },
      );
    }

    if (status === 403) {
      return new AppError(
        502,
        'LLM_AUTH_ERROR',
        `Upstream ${provider} authorization failed (HTTP 403)${detailSuffix}`,
        { ...baseDetails, errorCategory: 'AUTH_OR_FORBIDDEN' },
      );
    }
  }

  if (status === 402) {
    return new AppError(
      502,
      'LLM_RATE_LIMITED',
      `Upstream ${provider} inference credits or billing quota exhausted (HTTP 402)${detailSuffix}`,
      { ...baseDetails, errorCategory: 'QUOTA_OR_CREDITS_EXHAUSTED' },
    );
  }
  if (
    status === 404 ||
    status === 422 ||
    (status === 400 && safeMsg && /model|not found|not supported for generatecontent/i.test(safeMsg))
  ) {
    return new AppError(
      502,
      'LLM_MODEL_UNAVAILABLE',
      `Upstream ${provider} model "${model}" is unavailable or rejected tool-calling input (HTTP ${status})${detailSuffix}`,
      { ...baseDetails, model, errorCategory: 'MODEL_ACCESS_ERROR' },
    );
  }
  if (status === 429) {
    return new AppError(
      503,
      'LLM_RATE_LIMITED',
      `Upstream ${provider} rate limit exceeded after retries (HTTP 429)${detailSuffix}`,
      { ...baseDetails, errorCategory: 'RATE_LIMITED' },
    );
  }
  return new AppError(
    502,
    'INTERNAL_ERROR',
    `Upstream ${provider} error: HTTP ${status}${detailSuffix}`,
    baseDetails,
  );
}

async function fetchJsonWithTimeoutAndRetry(input: {
  url: string;
  init: RequestInit;
  provider: string;
  model: string;
  timeoutMs: number;
  maxRetries: number;
  retryBaseDelayMs: number;
  callerSignal?: AbortSignal | undefined;
  apiKeyToScrub?: string | undefined;
}): Promise<Record<string, unknown>> {
  let attempt = 0;
  while (true) {
    if (input.callerSignal?.aborted) {
      throw new AppError(499 as never, 'INTERNAL_ERROR', 'Chat request aborted by client.');
    }

    const timeoutController = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      timeoutController.abort(new Error(`Timeout after ${input.timeoutMs}ms`));
    }, input.timeoutMs);

    const onCallerAbort = () => {
      timeoutController.abort(input.callerSignal?.reason ?? new Error('Client aborted'));
    };
    input.callerSignal?.addEventListener('abort', onCallerAbort, { once: true });

    try {
      const res = await fetch(input.url, {
        ...input.init,
        signal: timeoutController.signal,
      });

      const rawText = await res.text();
      let parsed: Record<string, unknown> = {};
      if (rawText.trim().length > 0) {
        try {
          const json = JSON.parse(rawText) as unknown;
          if (json && typeof json === 'object' && !Array.isArray(json)) {
            parsed = json as Record<string, unknown>;
          }
        } catch {
          parsed = {};
        }
      }

      if (!res.ok) {
        if (RETRYABLE_HTTP_STATUSES.has(res.status) && attempt < input.maxRetries) {
          attempt += 1;
          const backoff = Math.min(2000, input.retryBaseDelayMs * 2 ** (attempt - 1));
          await waitMs(backoff, input.callerSignal);
          continue;
        }
        const errObj =
          parsed.error && typeof parsed.error === 'object'
            ? (parsed.error as Record<string, unknown>)
            : null;
        const upstreamMsg =
          typeof errObj?.message === 'string'
            ? errObj.message
            : typeof parsed.message === 'string'
              ? parsed.message
              : undefined;
        const upstreamErrorStatus = typeof errObj?.status === 'string' ? errObj.status : undefined;
        const upstreamReasons = Array.isArray(errObj?.details)
          ? (errObj.details as Array<Record<string, unknown>>)
              .map((d) => (typeof d?.reason === 'string' ? d.reason : null))
              .filter((r): r is string => Boolean(r))
          : [];
        throw buildUpstreamHttpError({
          provider: input.provider,
          status: res.status,
          model: input.model,
          ...(upstreamMsg !== undefined ? { upstreamMsg } : {}),
          ...(upstreamErrorStatus !== undefined ? { upstreamErrorStatus } : {}),
          ...(upstreamReasons.length > 0 ? { upstreamReasons } : {}),
          ...(input.apiKeyToScrub !== undefined ? { apiKeyToScrub: input.apiKeyToScrub } : {}),
        });
      }

      return parsed;
    } catch (err) {
      if (err instanceof AppError) {
        throw err;
      }
      if (input.callerSignal?.aborted) {
        throw new AppError(499 as never, 'INTERNAL_ERROR', 'Chat request aborted by client.');
      }
      if (timedOut) {
        if (attempt < input.maxRetries) {
          attempt += 1;
          const backoff = Math.min(2000, input.retryBaseDelayMs * 2 ** (attempt - 1));
          await waitMs(backoff, input.callerSignal);
          continue;
        }
        throw new AppError(
          504,
          'LLM_TIMEOUT',
          `Upstream ${input.provider} request timed out after ${input.timeoutMs}ms.`,
          { provider: input.provider, model: input.model, timeoutMs: input.timeoutMs },
        );
      }
      if (isAbortLikeError(err)) {
        throw new AppError(499 as never, 'INTERNAL_ERROR', 'Chat request aborted.');
      }
      if (attempt < input.maxRetries) {
        attempt += 1;
        const backoff = Math.min(2000, input.retryBaseDelayMs * 2 ** (attempt - 1));
        await waitMs(backoff, input.callerSignal);
        continue;
      }
      throw new AppError(
        502,
        'INTERNAL_ERROR',
        `Upstream ${input.provider} connection failed: ${scrubUpstreamSecretText(
          err instanceof Error ? err.message : 'network error',
          input.apiKeyToScrub,
        )}`,
        { provider: input.provider },
      );
    } finally {
      clearTimeout(timer);
      input.callerSignal?.removeEventListener('abort', onCallerAbort);
    }
  }
}

function safeJsonParseObject(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === 'string' && raw.trim().length > 0) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return {};
    }
  }
  return {};
}

class UnconfiguredLlmDriver implements LlmDriver {
  constructor(private readonly reason?: string) {}

  async generateTurn(): Promise<LlmCompletionResult> {
    throw new AppError(
      503,
      'LLM_NOT_CONFIGURED',
      this.reason ??
        'Genie AI LLM provider is not configured. Set LLM_PROVIDER (gemini, huggingface, openai, or anthropic) and GEMINI_API_KEY / LLM_API_KEY in .env.',
    );
  }
}

class OpenAiCompatibleLlmDriver implements LlmDriver {
  constructor(
    private readonly apiKey: string,
    private readonly model: string,
    private readonly baseUrl: string,
    private readonly providerLabel: 'openai' | 'huggingface' = 'openai',
    private readonly timeoutMs: number = 30000,
    private readonly maxRetries: number = 2,
    private readonly retryBaseDelayMs: number = 250,
  ) {}

  async generateTurn(input: {
    messages: LlmMessage[];
    tools: LlmToolDefinition[];
    signal?: AbortSignal;
  }): Promise<LlmCompletionResult> {
    const mappedMessages = input.messages.map((m) => {
      if (m.role === 'tool') {
        return {
          role: 'tool',
          tool_call_id: m.toolCallId,
          content: m.content,
        };
      }
      if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
        return {
          role: 'assistant',
          content: m.content || null,
          tool_calls: m.toolCalls.map((tc) => ({
            id: tc.id,
            type: 'function',
            function: {
              name: tc.name,
              arguments: JSON.stringify(tc.arguments),
            },
          })),
        };
      }
      return { role: m.role, content: m.content };
    });

    const mappedTools = input.tools.map((t) => ({
      type: 'function',
      function: {
        name: t.name,
        description: t.description,
        parameters: t.parametersJsonSchema,
      },
    }));

    const data = await fetchJsonWithTimeoutAndRetry({
      url: `${this.baseUrl.replace(/\/+$/, '')}/chat/completions`,
      init: {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: this.model,
          temperature: 0.2,
          messages: mappedMessages,
          tools: mappedTools,
          tool_choice: 'auto',
        }),
      },
      provider: this.providerLabel,
      model: this.model,
      timeoutMs: this.timeoutMs,
      maxRetries: this.maxRetries,
      retryBaseDelayMs: this.retryBaseDelayMs,
      callerSignal: input.signal,
      apiKeyToScrub: this.apiKey,
    });

    const choices = Array.isArray(data.choices) ? (data.choices as Array<Record<string, unknown>>) : [];
    if (choices.length === 0 || !choices[0]?.message || typeof choices[0].message !== 'object') {
      throw new AppError(
        502,
        'INTERNAL_ERROR',
        `Upstream ${this.providerLabel} returned no completion choice for model "${this.model}".`,
        { provider: this.providerLabel, model: this.model },
      );
    }
    const message = choices[0].message as Record<string, unknown>;
    const rawCalls = Array.isArray(message.tool_calls)
      ? (message.tool_calls as Array<Record<string, unknown>>)
      : [];

    const toolCalls: LlmToolCall[] = rawCalls
      .map((tc, idx) => {
        const fn = (tc.function ?? {}) as Record<string, unknown>;
        return {
          id: typeof tc.id === 'string' && tc.id.trim() ? tc.id : `${this.providerLabel}_call_${idx}`,
          name: typeof fn.name === 'string' ? fn.name.trim() : '',
          arguments: safeJsonParseObject(fn.arguments),
        };
      })
      .filter((tc) => tc.name.length > 0);

    return {
      content: typeof message.content === 'string' ? message.content : '',
      toolCalls,
    };
  }
}

/**
 * Hugging Face Inference Providers driver via OpenAI-compatible router
 * (`https://router.huggingface.co/v1/chat/completions`), supporting multilingual
 * Tamil, Tanglish, and English tool calling with optional `:provider` routing suffix.
 */
export class HuggingFaceLlmDriver extends OpenAiCompatibleLlmDriver {
  constructor(options: {
    apiKey: string;
    model?: string | undefined;
    baseUrl?: string | undefined;
    inferenceProvider?: string | undefined;
    timeoutMs?: number | undefined;
    maxRetries?: number | undefined;
    retryBaseDelayMs?: number | undefined;
  }) {
    super(
      options.apiKey,
      resolveHuggingFaceModelId(options.model, options.inferenceProvider),
      options.baseUrl?.trim() || DEFAULT_HF_ROUTER_BASE_URL,
      'huggingface',
      options.timeoutMs ?? 30000,
      options.maxRetries ?? 2,
      options.retryBaseDelayMs ?? 250,
    );
  }
}

function sanitizeJsonSchemaForGemini(schema: Record<string, unknown>): Record<string, unknown> {
  const { $schema: _ignoredSchema, ...rest } = schema;
  if (typeof rest.type !== 'string' && !rest.properties) {
    return { type: 'object', properties: {}, ...rest };
  }
  return rest;
}

function wrapGeminiFunctionResponse(raw: string): Record<string, unknown> {
  if (raw.trim().length === 0) {
    return {};
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return { result: parsed };
  } catch {
    return { result: raw };
  }
}

export class GeminiLlmDriver implements LlmDriver {
  private readonly apiKey: string;
  private readonly model: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly retryBaseDelayMs: number;

  constructor(options: {
    apiKey: string;
    model?: string | undefined;
    baseUrl?: string | undefined;
    timeoutMs?: number | undefined;
    maxRetries?: number | undefined;
    retryBaseDelayMs?: number | undefined;
  }) {
    this.apiKey = options.apiKey;
    this.model = options.model?.trim() || DEFAULT_GEMINI_MODEL;
    this.baseUrl = (options.baseUrl?.trim() || DEFAULT_GEMINI_BASE_URL).replace(/\/+$/, '');
    this.timeoutMs = options.timeoutMs ?? 30000;
    this.maxRetries = options.maxRetries ?? 2;
    this.retryBaseDelayMs = options.retryBaseDelayMs ?? 250;
  }

  async generateTurn(input: {
    messages: LlmMessage[];
    tools: LlmToolDefinition[];
    signal?: AbortSignal;
  }): Promise<LlmCompletionResult> {
    const systemMsg = input.messages
      .filter((m) => m.role === 'system' && m.content.trim().length > 0)
      .map((m) => m.content)
      .join('\n\n');

    const contents: Array<Record<string, unknown>> = [];

    for (let i = 0; i < input.messages.length; i += 1) {
      const m = input.messages[i]!;
      if (m.role === 'system') continue;

      if (m.role === 'user') {
        contents.push({ role: 'user', parts: [{ text: m.content }] });
      } else if (m.role === 'assistant') {
        const parts: Array<Record<string, unknown>> = [];
        if (m.content) {
          parts.push({ text: m.content });
        }
        for (const tc of m.toolCalls ?? []) {
          parts.push({
            functionCall: { name: tc.name, args: tc.arguments },
            ...(tc.thoughtSignature ? { thoughtSignature: tc.thoughtSignature } : {}),
          });
        }
        if (parts.length > 0) {
          contents.push({ role: 'model', parts });
        }
      } else if (m.role === 'tool') {
        // Group consecutive tool responses into one user turn as required by Gemini REST API
        const toolResponseParts: Array<Record<string, unknown>> = [];
        while (i < input.messages.length && input.messages[i]!.role === 'tool') {
          const toolMsg = input.messages[i]!;
          toolResponseParts.push({
            functionResponse: {
              name: toolMsg.toolName ?? 'tool',
              response: wrapGeminiFunctionResponse(toolMsg.content),
            },
          });
          i += 1;
        }
        i -= 1;
        contents.push({ role: 'user', parts: toolResponseParts });
      }
    }

    const bodyPayload: Record<string, unknown> = {
      contents,
      generationConfig: { temperature: 0.2 },
    };
    if (systemMsg) {
      bodyPayload.systemInstruction = { parts: [{ text: systemMsg }] };
    }
    if (input.tools.length > 0) {
      bodyPayload.tools = [
        {
          functionDeclarations: input.tools.map((t) => ({
            name: t.name,
            description: t.description,
            parametersJsonSchema: sanitizeJsonSchemaForGemini(t.parametersJsonSchema),
          })),
        },
      ];
    }

    const url = `${this.baseUrl}/v1beta/models/${encodeURIComponent(this.model)}:generateContent`;
    const data = await fetchJsonWithTimeoutAndRetry({
      url,
      init: {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': this.apiKey,
        },
        body: JSON.stringify(bodyPayload),
      },
      provider: 'gemini',
      model: this.model,
      timeoutMs: this.timeoutMs,
      maxRetries: this.maxRetries,
      retryBaseDelayMs: this.retryBaseDelayMs,
      callerSignal: input.signal,
      apiKeyToScrub: this.apiKey,
    });

    const candidates = Array.isArray(data.candidates)
      ? (data.candidates as Array<Record<string, unknown>>)
      : [];
    if (candidates.length === 0) {
      const promptFeedback =
        data.promptFeedback && typeof data.promptFeedback === 'object'
          ? (data.promptFeedback as Record<string, unknown>)
          : null;
      const blockReason =
        typeof promptFeedback?.blockReason === 'string' ? promptFeedback.blockReason : undefined;
      if (blockReason) {
        throw new AppError(
          422,
          'VALIDATION_ERROR',
          `Gemini safety filter blocked response (${blockReason}).`,
          { provider: 'gemini', blockReason },
        );
      }
      throw new AppError(
        502,
        'INTERNAL_ERROR',
        `Upstream gemini returned no candidate choice for model "${this.model}".`,
        { provider: 'gemini', model: this.model },
      );
    }

    const candidateContent = (candidates[0]?.content ?? {}) as Record<string, unknown>;
    const parts = Array.isArray(candidateContent.parts)
      ? (candidateContent.parts as Array<Record<string, unknown>>)
      : [];

    const textParts: string[] = [];
    const toolCalls: LlmToolCall[] = [];
    let idx = 0;
    for (const part of parts) {
      if (typeof part.text === 'string' && !part.thought) {
        textParts.push(part.text);
      }
      if (part.functionCall && typeof part.functionCall === 'object') {
        const fc = part.functionCall as Record<string, unknown>;
        const fnName = typeof fc.name === 'string' ? fc.name.trim() : '';
        if (!fnName) continue;
        toolCalls.push({
          id: `gemini_call_${idx++}`,
          name: fnName,
          arguments: safeJsonParseObject(fc.args),
          ...(typeof part.thoughtSignature === 'string' && part.thoughtSignature
            ? { thoughtSignature: part.thoughtSignature }
            : {}),
        });
      }
    }

    return { content: textParts.join('\n').trim(), toolCalls };
  }
}

class AnthropicLlmDriver implements LlmDriver {
  constructor(
    private readonly apiKey: string,
    private readonly model: string,
  ) {}

  async generateTurn(input: {
    messages: LlmMessage[];
    tools: LlmToolDefinition[];
    signal?: AbortSignal;
  }): Promise<LlmCompletionResult> {
    const systemMsg = input.messages.find((m) => m.role === 'system')?.content ?? '';
    const mappedMessages: Array<Record<string, unknown>> = [];

    for (const m of input.messages) {
      if (m.role === 'system') continue;
      if (m.role === 'user') {
        mappedMessages.push({ role: 'user', content: m.content });
      } else if (m.role === 'assistant') {
        const contentBlocks: Array<Record<string, unknown>> = [];
        if (m.content) contentBlocks.push({ type: 'text', text: m.content });
        for (const tc of m.toolCalls ?? []) {
          contentBlocks.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.arguments });
        }
        mappedMessages.push({ role: 'assistant', content: contentBlocks });
      } else if (m.role === 'tool') {
        mappedMessages.push({
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: m.toolCallId, content: m.content }],
        });
      }
    }

    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': this.apiKey,
        'anthropic-version': '2023-06-01',
        'Content-Type': 'application/json',
      },
      ...(input.signal ? { signal: input.signal } : {}),
      body: JSON.stringify({
        model: this.model,
        max_tokens: 1500,
        system: systemMsg,
        messages: mappedMessages,
        tools: input.tools.map((t) => ({
          name: t.name,
          description: t.description,
          input_schema: t.parametersJsonSchema,
        })),
      }),
    });

    const data = (await res.json()) as Record<string, unknown>;
    if (!res.ok) {
      throw new AppError(502, 'INTERNAL_ERROR', `Upstream Anthropic error: HTTP ${res.status}`, {
        provider: 'anthropic',
      });
    }

    const contentBlocks = Array.isArray(data.content)
      ? (data.content as Array<Record<string, unknown>>)
      : [];
    const texts: string[] = [];
    const toolCalls: LlmToolCall[] = [];
    for (const block of contentBlocks) {
      if (block.type === 'text' && typeof block.text === 'string') {
        texts.push(block.text);
      } else if (block.type === 'tool_use' && typeof block.name === 'string') {
        toolCalls.push({
          id: typeof block.id === 'string' ? block.id : `ant_call_${toolCalls.length}`,
          name: block.name,
          arguments: safeJsonParseObject(block.input),
        });
      }
    }

    return { content: texts.join('\n').trim(), toolCalls };
  }
}

export function createLlmDriver(config: ProviderLlmConfig): LlmDriver {
  const readiness = checkLlmProviderConfig(config);
  if (!readiness.ready || !config.apiKey) {
    return new UnconfiguredLlmDriver(readiness.reason);
  }
  if (config.provider === 'huggingface') {
    return new HuggingFaceLlmDriver({
      apiKey: config.apiKey,
      model: config.model,
      baseUrl: config.baseUrl,
      inferenceProvider: config.inferenceProvider,
      timeoutMs: config.timeoutMs,
      maxRetries: config.maxRetries,
      retryBaseDelayMs: config.retryBaseDelayMs,
    });
  }
  if (config.provider === 'openai') {
    return new OpenAiCompatibleLlmDriver(
      config.apiKey,
      config.model ?? 'gpt-4o-mini',
      config.baseUrl ?? 'https://api.openai.com/v1',
      'openai',
      config.timeoutMs ?? 30000,
      config.maxRetries ?? 2,
      config.retryBaseDelayMs ?? 250,
    );
  }
  if (config.provider === 'gemini') {
    return new GeminiLlmDriver({
      apiKey: config.apiKey,
      model: config.model,
      baseUrl: config.baseUrl,
      timeoutMs: config.timeoutMs,
      maxRetries: config.maxRetries,
      retryBaseDelayMs: config.retryBaseDelayMs,
    });
  }
  return new AnthropicLlmDriver(config.apiKey, config.model ?? 'claude-3-5-sonnet-latest');
}
