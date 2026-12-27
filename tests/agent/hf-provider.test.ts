import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadAppConfig } from '../../apps/api/src/config/env.js';
import { AppError } from '../../apps/api/src/lib/errors.js';
import { logEvent } from '../../apps/api/src/lib/logger.js';
import {
  checkLlmProviderConfig,
  createLlmDriver,
  DEFAULT_HF_MODEL,
  DEFAULT_HF_ROUTER_BASE_URL,
  HuggingFaceLlmDriver,
  resolveHuggingFaceModelId,
} from '../../apps/api/src/modules/agent/llmAdapter.js';

describe('Hugging Face Inference Providers adapter, config, and redaction', () => {
  const servers: http.Server[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    delete process.env.LLM_PROVIDER;
    delete process.env.LLM_API_KEY;
    delete process.env.HF_TOKEN;
    delete process.env.LLM_MODEL;
    delete process.env.LLM_BASE_URL;
    delete process.env.HF_INFERENCE_PROVIDER;
    delete process.env.LLM_TIMEOUT_MS;
    delete process.env.LLM_MAX_RETRIES;

    while (servers.length > 0) {
      const s = servers.pop()!;
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
  });

  async function startMockHfRouter(
    handler: (
      reqBody: Record<string, unknown>,
      headers: http.IncomingHttpHeaders,
      attemptCount: number,
      res: http.ServerResponse,
    ) => void,
  ): Promise<{ baseUrl: string; requests: Array<Record<string, unknown>> }> {
    let count = 0;
    const requests: Array<Record<string, unknown>> = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      req.on('end', () => {
        count += 1;
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<
          string,
          unknown
        >;
        requests.push(parsed);
        handler(parsed, req.headers, count, res);
      });
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as AddressInfo).port;
    return { baseUrl: `http://127.0.0.1:${port}/v1`, requests };
  }

  it('resolves Hugging Face defaults, HF_TOKEN fallback, and model routing suffixes cleanly', () => {
    process.env.LLM_PROVIDER = 'huggingface';
    process.env.HF_TOKEN = 'hf_fake_local_test_token_12345';
    process.env.HF_INFERENCE_PROVIDER = 'together';

    const cfg = loadAppConfig({ loadEnvFiles: false });
    expect(cfg.llmProvider).toBe('huggingface');
    expect(cfg.llmApiKey).toBe('hf_fake_local_test_token_12345');
    expect(cfg.llmModel).toBe(DEFAULT_HF_MODEL);
    expect(cfg.llmBaseUrl).toBe(DEFAULT_HF_ROUTER_BASE_URL);
    expect(cfg.hfInferenceProvider).toBe('together');

    const readiness = checkLlmProviderConfig({
      provider: cfg.llmProvider,
      apiKey: cfg.llmApiKey,
      model: cfg.llmModel,
      baseUrl: cfg.llmBaseUrl,
      inferenceProvider: cfg.hfInferenceProvider,
    });
    expect(readiness).toEqual({
      ready: true,
      provider: 'huggingface',
      model: `${DEFAULT_HF_MODEL}:together`,
      baseUrl: DEFAULT_HF_ROUTER_BASE_URL,
    });

    expect(resolveHuggingFaceModelId('meta-llama/Llama-3.3-70B-Instruct:novita', 'together')).toBe(
      'meta-llama/Llama-3.3-70B-Instruct:novita',
    );
  });

  it('fails clearly with LLM_NOT_CONFIGURED when HF_TOKEN and LLM_API_KEY are absent', async () => {
    const readiness = checkLlmProviderConfig({ provider: 'huggingface' });
    expect(readiness.ready).toBe(false);
    expect(readiness.reason).toContain('HF_TOKEN');

    const driver = createLlmDriver({ provider: 'huggingface' });
    await expect(
      driver.generateTurn({
        messages: [{ role: 'user', content: 'hi' }],
        tools: [],
      }),
    ).rejects.toMatchObject({
      statusCode: 503,
      code: 'LLM_NOT_CONFIGURED',
    });
  });

  it('executes multi-turn tool calling against OpenAI-compatible Hugging Face Router with retries', async () => {
    let seenAuth = '';
    const { baseUrl, requests } = await startMockHfRouter((body, headers, attempt, res) => {
      seenAuth = String(headers.authorization ?? '');
      // Simulate transient 429 rate-limit on very first call to exercise safe retry logic
      if (attempt === 1) {
        res.statusCode = 429;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: { message: 'Rate limit momentarily reached' } }));
        return;
      }

      const msgs = body.messages as Array<{ role: string }>;
      const hasToolResponse = msgs.some((m) => m.role === 'tool');
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      if (!hasToolResponse) {
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: 'hf_call_1',
                      type: 'function',
                      function: {
                        name: 'search_dishes',
                        arguments: JSON.stringify({ city: 'Chennai', diet: 'veg', maxPrice: 350 }),
                      },
                    },
                  ],
                },
              },
            ],
          }),
        );
      } else {
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: 'சரி! சென்னையில் ₹350க்குள் சைவ உணவுகள் உள்ளன.',
                },
              },
            ],
          }),
        );
      }
    });

    const driver = new HuggingFaceLlmDriver({
      apiKey: 'hf_secret_never_leak_987654',
      model: 'Qwen/Qwen2.5-72B-Instruct',
      inferenceProvider: 'together',
      baseUrl,
      timeoutMs: 2000,
      maxRetries: 2,
      retryBaseDelayMs: 5,
    });

    const turn1 = await driver.generateTurn({
      messages: [
        { role: 'system', content: 'You are Twiggy Genie' },
        { role: 'user', content: 'Chennai la veg saapadu 350 kulla venum' },
      ],
      tools: [
        {
          name: 'search_dishes',
          description: 'Search dishes',
          parametersJsonSchema: { type: 'object', properties: {} },
        },
      ],
    });

    expect(seenAuth).toBe('Bearer hf_secret_never_leak_987654');
    expect(requests).toHaveLength(2); // 1 transient 429 + 1 succeeded
    expect(requests[1]!.model).toBe('Qwen/Qwen2.5-72B-Instruct:together');
    expect(turn1.toolCalls).toEqual([
      {
        id: 'hf_call_1',
        name: 'search_dishes',
        arguments: { city: 'Chennai', diet: 'veg', maxPrice: 350 },
      },
    ]);

    const turn2 = await driver.generateTurn({
      messages: [
        { role: 'user', content: 'Chennai la veg saapadu 350 kulla venum' },
        { role: 'assistant', content: '', toolCalls: turn1.toolCalls },
        {
          role: 'tool',
          toolCallId: 'hf_call_1',
          toolName: 'search_dishes',
          content: JSON.stringify({ dishes: [{ id: 'D0001', name: 'Masala Dosa', price: 180 }] }),
        },
      ],
      tools: [],
    });

    expect(turn2.toolCalls).toHaveLength(0);
    expect(turn2.content).toContain('சென்னையில்');
  });

  it('surfaces safe actionable errors on HF auth failures (401), bad models (404), and timeouts without leaking tokens', async () => {
    const secret = 'hf_secret_token_should_never_appear_anywhere';

    const authMock = await startMockHfRouter((_b, _h, _a, res) => {
      res.statusCode = 401;
      res.end(JSON.stringify({ error: { message: 'Invalid username or password.' } }));
    });
    const authDriver = createLlmDriver({
      provider: 'huggingface',
      apiKey: secret,
      baseUrl: authMock.baseUrl,
      maxRetries: 0,
    });
    let capturedAuthErr: unknown;
    try {
      await authDriver.generateTurn({ messages: [{ role: 'user', content: 'hi' }], tools: [] });
    } catch (e) {
      capturedAuthErr = e;
    }
    expect(capturedAuthErr).toBeInstanceOf(AppError);
    expect((capturedAuthErr as AppError).code).toBe('LLM_AUTH_ERROR');
    expect(JSON.stringify(capturedAuthErr)).not.toContain(secret);

    const modelMock = await startMockHfRouter((_b, _h, _a, res) => {
      res.statusCode = 404;
      res.end(JSON.stringify({ error: { message: 'Model does not exist' } }));
    });
    const modelDriver = createLlmDriver({
      provider: 'huggingface',
      apiKey: secret,
      model: 'bad-org/nonexistent-model',
      baseUrl: modelMock.baseUrl,
      maxRetries: 0,
    });
    await expect(
      modelDriver.generateTurn({ messages: [{ role: 'user', content: 'hi' }], tools: [] }),
    ).rejects.toMatchObject({
      code: 'LLM_MODEL_UNAVAILABLE',
    });

    const slowMock = await startMockHfRouter((_b, _h, _a, res) => {
      setTimeout(() => {
        if (!res.writableEnded) {
          res.statusCode = 200;
          res.end('{}');
        }
      }, 250);
    });
    const timeoutDriver = createLlmDriver({
      provider: 'huggingface',
      apiKey: secret,
      baseUrl: slowMock.baseUrl,
      timeoutMs: 40,
      maxRetries: 0,
      retryBaseDelayMs: 5,
    });
    await expect(
      timeoutDriver.generateTurn({ messages: [{ role: 'user', content: 'hi' }], tools: [] }),
    ).rejects.toMatchObject({
      statusCode: 504,
      code: 'LLM_TIMEOUT',
    });
  });

  it('redacts HF_TOKEN, Bearer headers, and hf_* strings from structured logs', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    logEvent('error', 'hf_error_sample', {
      hf_token: 'hf_abc1234567890xyz',
      authorization: 'Bearer some_token',
      errorMessage: 'Failed calling with Bearer top_secret_xyz and hf_abc1234567890xyz',
    });

    expect(spy).toHaveBeenCalledTimes(1);
    const logged = spy.mock.calls[0]![0] as string;
    expect(logged).not.toContain('hf_abc1234567890xyz');
    expect(logged).not.toContain('top_secret_xyz');
    expect(logged).toContain('[REDACTED]');
  });
});
