import { AppError } from '../../lib/errors.js';

export type LlmRole = 'system' | 'user' | 'assistant' | 'tool';

export interface LlmToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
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
  /** True when text deltas for this turn were already emitted live via `onTextDelta`. */
  streamed?: boolean;
}

export interface LlmDriver {
  generateTurn(input: {
    messages: LlmMessage[];
    tools: LlmToolDefinition[];
    signal?: AbortSignal;
    onTextDelta?: (delta: string) => void;
  }): Promise<LlmCompletionResult>;
}

export const DEFAULT_GROQ_MODEL = 'openai/gpt-oss-120b';
export const DEFAULT_GROQ_BASE_URL = 'https://api.groq.com/openai/v1';

export interface ProviderLlmConfig {
  provider: 'groq' | 'none';
  apiKey?: string | undefined;
  model?: string | undefined;
  baseUrl?: string | undefined;
  reason?: string | undefined;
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

export function checkLlmProviderConfig(config: ProviderLlmConfig): LlmProviderReadiness {
  if (config.provider === 'none') {
    return {
      ready: false,
      provider: 'none',
      model: null,
      baseUrl: null,
      reason:
        config.reason ??
        'LLM_PROVIDER is set to none. Configure LLM_PROVIDER=groq and GROQ_API_KEY in apps/api/.env.',
    };
  }
  if (!config.apiKey || !config.apiKey.trim()) {
    return {
      ready: false,
      provider: 'groq',
      model: config.model?.trim() || DEFAULT_GROQ_MODEL,
      baseUrl: config.baseUrl?.trim() || DEFAULT_GROQ_BASE_URL,
      reason: 'Missing GROQ_API_KEY / LLM_API_KEY for Groq Cloud.',
    };
  }
  return {
    ready: true,
    provider: 'groq',
    model: config.model?.trim() || DEFAULT_GROQ_MODEL,
    baseUrl: config.baseUrl?.trim() || DEFAULT_GROQ_BASE_URL,
  };
}

const RETRYABLE_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

function isAbortLikeError(err: unknown): boolean {
  return err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError');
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

function parseRetryAfterMs(headerValue: string | null, errorBodyText?: string): number | null {
  if (headerValue) {
    const trimmed = headerValue.trim();
    const numericSeconds = Number(trimmed);
    if (Number.isFinite(numericSeconds) && numericSeconds >= 0) {
      return Math.min(8000, Math.round(numericSeconds * 1000) + 100);
    }
  }
  if (errorBodyText) {
    const bodyMatch = /try again in\s+([\d.]+)\s*(ms|s)/i.exec(errorBodyText);
    if (bodyMatch) {
      const value = Number(bodyMatch[1]);
      const unit = bodyMatch[2]!.toLowerCase();
      if (Number.isFinite(value) && value >= 0) {
        const ms = unit === 'ms' ? value : value * 1000;
        return Math.min(8000, Math.round(ms) + 200);
      }
    }
  }
  return null;
}

function scrubUpstreamSecretText(rawText: string, apiKey?: string): string {
  let out = rawText;
  if (apiKey && apiKey.trim().length >= 6) {
    out = out.split(apiKey.trim()).join('[REDACTED]');
  }
  return out
    .replace(/(Bearer\s+)[A-Za-z0-9._\-]+/gi, '$1[REDACTED]')
    .replace(/([?&]key=)[^&\s]+/gi, '$1[REDACTED]')
    .replace(/\bgsk_[0-9A-Za-z_\-]{16,}\b/g, 'gsk_[REDACTED]');
}

function buildUpstreamHttpError(input: {
  status: number;
  model: string;
  upstreamMsg?: string;
  upstreamErrorStatus?: string;
  apiKeyToScrub?: string;
}): AppError {
  const { status, model } = input;
  const safeMsg = input.upstreamMsg
    ? scrubUpstreamSecretText(input.upstreamMsg, input.apiKeyToScrub).slice(0, 320)
    : undefined;
  const detailSuffix = safeMsg ? `: ${safeMsg}` : '.';
  const baseDetails: Record<string, unknown> = {
    provider: 'groq',
    upstreamStatus: status,
    ...(input.upstreamErrorStatus ? { upstreamErrorStatus: input.upstreamErrorStatus } : {}),
  };

  if (status === 401 || status === 403 || (status === 400 && safeMsg)) {
    const isInvalidKey =
      status === 401 ||
      (safeMsg
        ? /api key not valid|invalid api key|incorrect api key|expired.*api key|invalid credentials/i.test(
            safeMsg,
          )
        : false);

    if (isInvalidKey) {
      return new AppError(
        502,
        'LLM_AUTH_ERROR',
        `Upstream groq rejected API key (HTTP ${status}, INVALID_API_KEY)${detailSuffix}`,
        { ...baseDetails, errorCategory: 'INVALID_API_KEY' },
      );
    }

    const isKeyRestriction = safeMsg
      ? /referrer|ip address|key restriction|not authorized to use this service/i.test(safeMsg)
      : false;
    if (isKeyRestriction) {
      return new AppError(
        502,
        'LLM_AUTH_ERROR',
        `Upstream groq API key restriction blocked request (HTTP ${status}, KEY_RESTRICTION)${detailSuffix}`,
        { ...baseDetails, errorCategory: 'KEY_RESTRICTION' },
      );
    }

    const isBillingOrQuota = safeMsg
      ? /credits|billing|spend limit|quota|organization/i.test(safeMsg)
      : false;
    if (status === 403) {
      const category = isBillingOrQuota ? 'BILLING_OR_QUOTA_UNAVAILABLE' : 'PERMISSION_DENIED';
      return new AppError(
        502,
        'LLM_PERMISSION_DENIED',
        `Upstream groq permission error (HTTP 403, ${category})${detailSuffix}`,
        { ...baseDetails, errorCategory: category },
      );
    }
  }

  if (status === 402) {
    return new AppError(
      502,
      'LLM_RATE_LIMITED',
      `Upstream groq credits or billing quota exhausted (HTTP 402)${detailSuffix}`,
      { ...baseDetails, errorCategory: 'QUOTA_OR_CREDITS_EXHAUSTED' },
    );
  }
  if (status === 413) {
    return new AppError(
      503,
      'LLM_RATE_LIMITED',
      `Upstream groq request exceeded token-per-minute (TPM) or payload limit (HTTP 413)${detailSuffix}`,
      { ...baseDetails, model, errorCategory: 'TPM_OR_PAYLOAD_LIMIT_EXCEEDED' },
    );
  }
  if (
    status === 404 ||
    status === 422 ||
    (status === 400 && safeMsg && /model|not found|does not exist|decommissioned|unsupported/i.test(safeMsg))
  ) {
    return new AppError(
      502,
      'LLM_MODEL_UNAVAILABLE',
      `Upstream groq model "${model}" is unavailable or rejected tool-calling input (HTTP ${status})${detailSuffix}`,
      { ...baseDetails, model, errorCategory: 'MODEL_ACCESS_ERROR' },
    );
  }
  if (status === 429) {
    return new AppError(
      503,
      'LLM_RATE_LIMITED',
      `Upstream groq rate limit exceeded after retries (HTTP 429)${detailSuffix}`,
      { ...baseDetails, errorCategory: 'RATE_LIMITED' },
    );
  }
  return new AppError(502, 'INTERNAL_ERROR', `Upstream groq error: HTTP ${status}${detailSuffix}`, baseDetails);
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

function extractUpstreamErrorFields(parsed: Record<string, unknown>): {
  upstreamMsg?: string;
  upstreamErrorStatus?: string;
} {
  const errObj =
    parsed.error && typeof parsed.error === 'object'
      ? (parsed.error as Record<string, unknown>)
      : null;
  const upstreamMsg =
    typeof errObj?.message === 'string'
      ? errObj.message
      : typeof parsed.message === 'string'
        ? parsed.message
        : typeof parsed.error === 'string'
          ? parsed.error
          : undefined;
  const upstreamErrorStatus =
    typeof errObj?.code === 'string'
      ? errObj.code
      : typeof errObj?.type === 'string'
        ? errObj.type
        : typeof errObj?.status === 'string'
          ? errObj.status
          : undefined;
  return {
    ...(upstreamMsg !== undefined ? { upstreamMsg } : {}),
    ...(upstreamErrorStatus !== undefined ? { upstreamErrorStatus } : {}),
  };
}

class UnconfiguredLlmDriver implements LlmDriver {
  constructor(private readonly reason?: string) {}

  async generateTurn(): Promise<LlmCompletionResult> {
    throw new AppError(
      503,
      'LLM_NOT_CONFIGURED',
      this.reason ??
        'Genie AI LLM provider is not configured. Set LLM_PROVIDER=groq and GROQ_API_KEY in apps/api/.env.',
    );
  }
}

interface StreamedToolCallAccumulator {
  id: string;
  name: string;
  argsBuffer: string;
}

/**
 * Dedicated Groq Cloud LLM driver via the official OpenAI-compatible Chat Completions API
 * (`POST https://api.groq.com/openai/v1/chat/completions`), supporting system instructions,
 * multi-turn conversation history, native function/tool calling, real SSE streaming
 * (`stream: true`), `Retry-After` backoff, `413` TPM detection, timeouts, and `gsk_*` scrubbing.
 */
export class GroqLlmDriver implements LlmDriver {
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
    this.model = options.model?.trim() || DEFAULT_GROQ_MODEL;
    this.baseUrl = (options.baseUrl?.trim() || DEFAULT_GROQ_BASE_URL).replace(/\/+$/, '');
    this.timeoutMs = options.timeoutMs ?? 30000;
    this.maxRetries = options.maxRetries ?? 2;
    this.retryBaseDelayMs = options.retryBaseDelayMs ?? 250;
  }

  async generateTurn(input: {
    messages: LlmMessage[];
    tools: LlmToolDefinition[];
    signal?: AbortSignal;
    onTextDelta?: (delta: string) => void;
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

    const wantStream = Boolean(input.onTextDelta);
    const bodyPayload: Record<string, unknown> = {
      model: this.model,
      temperature: 0.2,
      messages: mappedMessages,
      stream: wantStream,
    };
    if (mappedTools.length > 0) {
      bodyPayload.tools = mappedTools;
      bodyPayload.tool_choice = 'auto';
    }

    const url = `${this.baseUrl}/chat/completions`;
    let attempt = 0;

    while (true) {
      if (input.signal?.aborted) {
        throw new AppError(499 as never, 'INTERNAL_ERROR', 'Chat request aborted by client.');
      }

      const timeoutController = new AbortController();
      let timedOut = false;
      let emittedAnyToken = false;
      const timer = setTimeout(() => {
        timedOut = true;
        timeoutController.abort(new Error(`Timeout after ${this.timeoutMs}ms`));
      }, this.timeoutMs);

      const onCallerAbort = () => {
        timeoutController.abort(input.signal?.reason ?? new Error('Client aborted'));
      };
      input.signal?.addEventListener('abort', onCallerAbort, { once: true });

      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${this.apiKey}`,
            Accept: wantStream ? 'text/event-stream, application/json' : 'application/json',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(bodyPayload),
          signal: timeoutController.signal,
        });

        if (!res.ok) {
          const rawText = await res.text();
          if (RETRYABLE_HTTP_STATUSES.has(res.status) && attempt < this.maxRetries) {
            attempt += 1;
            const retryAfterMs = parseRetryAfterMs(res.headers.get('retry-after'), rawText);
            const backoff =
              retryAfterMs !== null
                ? retryAfterMs
                : Math.min(2000, this.retryBaseDelayMs * 2 ** (attempt - 1));
            await waitMs(backoff, input.signal);
            continue;
          }
          let parsed: Record<string, unknown> = {};
          if (rawText.trim().length > 0) {
            try {
              const json = JSON.parse(rawText) as unknown;
              if (json && typeof json === 'object' && !Array.isArray(json)) {
                parsed = json as Record<string, unknown>;
              }
            } catch {
              parsed = { message: rawText };
            }
          }
          throw buildUpstreamHttpError({
            status: res.status,
            model: this.model,
            ...extractUpstreamErrorFields(parsed),
            apiKeyToScrub: this.apiKey,
          });
        }

        const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
        if (wantStream && contentType.includes('text/event-stream') && res.body) {
          return await this.consumeSseResponse(res.body, (delta) => {
            emittedAnyToken = true;
            input.onTextDelta?.(delta);
          });
        }

        const rawText = await res.text();
        let data: Record<string, unknown> = {};
        if (rawText.trim().length > 0) {
          try {
            const json = JSON.parse(rawText) as unknown;
            if (json && typeof json === 'object' && !Array.isArray(json)) {
              data = json as Record<string, unknown>;
            }
          } catch {
            data = {};
          }
        }
        return this.parseJsonCompletion(data);
      } catch (err) {
        if (err instanceof AppError) {
          throw err;
        }
        if (input.signal?.aborted) {
          throw new AppError(499 as never, 'INTERNAL_ERROR', 'Chat request aborted by client.');
        }
        if (timedOut) {
          if (!emittedAnyToken && attempt < this.maxRetries) {
            attempt += 1;
            const backoff = Math.min(2000, this.retryBaseDelayMs * 2 ** (attempt - 1));
            await waitMs(backoff, input.signal);
            continue;
          }
          throw new AppError(
            504,
            'LLM_TIMEOUT',
            `Upstream groq request timed out after ${this.timeoutMs}ms.`,
            { provider: 'groq', model: this.model, timeoutMs: this.timeoutMs },
          );
        }
        if (isAbortLikeError(err)) {
          throw new AppError(499 as never, 'INTERNAL_ERROR', 'Chat request aborted.');
        }
        if (!emittedAnyToken && attempt < this.maxRetries) {
          attempt += 1;
          const backoff = Math.min(2000, this.retryBaseDelayMs * 2 ** (attempt - 1));
          await waitMs(backoff, input.signal);
          continue;
        }
        throw new AppError(
          502,
          'INTERNAL_ERROR',
          `Upstream groq connection failed: ${scrubUpstreamSecretText(
            err instanceof Error ? err.message : 'network error',
            this.apiKey,
          )}`,
          { provider: 'groq' },
        );
      } finally {
        clearTimeout(timer);
        input.signal?.removeEventListener('abort', onCallerAbort);
      }
    }
  }

  private parseJsonCompletion(data: Record<string, unknown>): LlmCompletionResult {
    const choices = Array.isArray(data.choices) ? (data.choices as Array<Record<string, unknown>>) : [];
    if (choices.length === 0 || !choices[0]?.message || typeof choices[0].message !== 'object') {
      throw new AppError(
        502,
        'INTERNAL_ERROR',
        `Upstream groq returned no completion choice for model "${this.model}".`,
        { provider: 'groq', model: this.model },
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
          id: typeof tc.id === 'string' && tc.id.trim() ? tc.id : `groq_call_${idx}`,
          name: typeof fn.name === 'string' ? fn.name.trim() : '',
          arguments: safeJsonParseObject(fn.arguments),
        };
      })
      .filter((tc) => tc.name.length > 0);

    return {
      content: typeof message.content === 'string' ? message.content : '',
      toolCalls,
      streamed: false,
    };
  }

  private async consumeSseResponse(
    body: ReadableStream<Uint8Array>,
    onDelta: (delta: string) => void,
  ): Promise<LlmCompletionResult> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const textParts: string[] = [];
    let streamed = false;
    const toolAccumulators = new Map<number, StreamedToolCallAccumulator>();
    let sawAnyChunk = false;

    const processBlock = (rawBlock: string) => {
      const dataLines: string[] = [];
      for (const rawLine of rawBlock.split('\n')) {
        const line = rawLine.trimEnd();
        if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).trim());
        }
      }
      if (dataLines.length === 0) return;
      const payloadText = dataLines.join('\n');
      if (payloadText === '[DONE]') return;

      let parsed: Record<string, unknown>;
      try {
        const json = JSON.parse(payloadText) as unknown;
        if (!json || typeof json !== 'object' || Array.isArray(json)) return;
        parsed = json as Record<string, unknown>;
      } catch {
        return;
      }

      if (parsed.error) {
        throw buildUpstreamHttpError({
          status: 502,
          model: this.model,
          ...extractUpstreamErrorFields(parsed),
          apiKeyToScrub: this.apiKey,
        });
      }

      const choices = Array.isArray(parsed.choices)
        ? (parsed.choices as Array<Record<string, unknown>>)
        : [];
      const delta =
        choices[0]?.delta && typeof choices[0].delta === 'object'
          ? (choices[0].delta as Record<string, unknown>)
          : null;
      if (!delta) return;
      sawAnyChunk = true;

      if (Array.isArray(delta.tool_calls)) {
        for (const rawTc of delta.tool_calls as Array<Record<string, unknown>>) {
          const idx = typeof rawTc.index === 'number' ? rawTc.index : toolAccumulators.size;
          const existing = toolAccumulators.get(idx) ?? {
            id: `groq_call_${idx}`,
            name: '',
            argsBuffer: '',
          };
          if (typeof rawTc.id === 'string' && rawTc.id.trim()) {
            existing.id = rawTc.id.trim();
          }
          const fn =
            rawTc.function && typeof rawTc.function === 'object'
              ? (rawTc.function as Record<string, unknown>)
              : null;
          if (typeof fn?.name === 'string') {
            existing.name += fn.name;
          }
          if (typeof fn?.arguments === 'string') {
            existing.argsBuffer += fn.arguments;
          }
          toolAccumulators.set(idx, existing);
        }
      }

      if (typeof delta.content === 'string' && delta.content.length > 0) {
        textParts.push(delta.content);
        if (toolAccumulators.size === 0) {
          streamed = true;
          onDelta(delta.content);
        }
      }
    };

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');

        let boundary = buffer.indexOf('\n\n');
        while (boundary !== -1) {
          const rawBlock = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          processBlock(rawBlock);
          boundary = buffer.indexOf('\n\n');
        }
      }
      if (buffer.trim().length > 0) {
        processBlock(buffer);
      }
    } finally {
      reader.releaseLock();
    }

    if (!sawAnyChunk) {
      throw new AppError(
        502,
        'INTERNAL_ERROR',
        `Upstream groq returned no streamed completion chunks for model "${this.model}".`,
        { provider: 'groq', model: this.model },
      );
    }

    const toolCalls: LlmToolCall[] = Array.from(toolAccumulators.entries())
      .sort(([a], [b]) => a - b)
      .map(([, acc]) => ({
        id: acc.id,
        name: acc.name.trim(),
        arguments: safeJsonParseObject(acc.argsBuffer),
      }))
      .filter((tc) => tc.name.length > 0);

    return {
      content: textParts.join(''),
      toolCalls,
      streamed: streamed && toolCalls.length === 0,
    };
  }
}

export function createLlmDriver(config: ProviderLlmConfig): LlmDriver {
  const readiness = checkLlmProviderConfig(config);
  if (!readiness.ready || !config.apiKey) {
    return new UnconfiguredLlmDriver(readiness.reason);
  }
  return new GroqLlmDriver({
    apiKey: config.apiKey,
    model: config.model,
    baseUrl: config.baseUrl,
    timeoutMs: config.timeoutMs,
    maxRetries: config.maxRetries,
    retryBaseDelayMs: config.retryBaseDelayMs,
  });
}
