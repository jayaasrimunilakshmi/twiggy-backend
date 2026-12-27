import { randomBytes } from 'node:crypto';
import type { ConfigurableEtaConfig, ConfigurableFeeTaxConfig } from '@twiggy/shared';
import { DEFAULT_HIGH_VALUE_CONFIRM_THRESHOLD_INR } from '@twiggy/shared';
import { loadApiEnvIfPresent } from '../db/prisma.js';

export interface AppConfig {
  nodeEnv: 'development' | 'test' | 'production';
  port: number;
  corsOrigins: string[];
  cookieSameSite: 'lax' | 'strict' | 'none';
  cookieSecure: boolean;
  cookieDomain?: string;
  sessionSecret: string;
  csrfSecret: string;
  internalMcpTokenSecret: string;
  mcpServiceSecret: string;
  externalMcpAuthSecret?: string;
  externalMcpAuthMode: 'jwt' | 'disabled';
  mcpServerUrl: string;
  confirmationTokenTtlSeconds: number;
  highValueConfirmThresholdInr: number;
  duplicateOrderWindowSeconds: number;
  feeTaxConfig: ConfigurableFeeTaxConfig;
  feePolicyConfigured: boolean;
  etaConfig: ConfigurableEtaConfig | null;
  enforceOpenHoursClock: boolean;
  referenceTimezone: string;
  simulatorEnabled: boolean;
  simulatorIntervalMs: number;
  llmProvider: 'huggingface' | 'openai' | 'gemini' | 'anthropic' | 'none';
  llmApiKey?: string;
  llmModel?: string;
  llmBaseUrl?: string;
  hfInferenceProvider?: string;
  llmTimeoutMs?: number;
  llmMaxRetries?: number;
}

const devEphemeralSecrets = {
  session: randomBytes(32).toString('hex'),
  csrf: randomBytes(32).toString('hex'),
  internalMcp: randomBytes(32).toString('hex'),
  mcpService: randomBytes(32).toString('hex'),
};

function requireOrDevSecret(
  envKey: string,
  nodeEnv: 'development' | 'test' | 'production',
  devFallback: string,
): string {
  const value = process.env[envKey]?.trim();
  if (value && value.length >= 16) {
    return value;
  }
  if (nodeEnv === 'production') {
    throw new Error(`${envKey} must be set (minimum 16 chars) in production.`);
  }
  return value || devFallback;
}

function parseNonNegativeInt(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(`Invalid non-negative integer for ${name}: "${raw}"`);
  }
  return parsed;
}

function parseOptionalNumber(name: string): number | null {
  const raw = process.env[name]?.trim();
  if (!raw) return null;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Invalid number for ${name}: "${raw}"`);
  }
  return parsed;
}

export function loadAppConfig(options?: { loadEnvFiles?: boolean }): AppConfig {
  if (options?.loadEnvFiles !== false) {
    loadApiEnvIfPresent();
  }

  const rawEnv = process.env.NODE_ENV?.trim() || 'development';
  const nodeEnv: 'development' | 'test' | 'production' =
    rawEnv === 'production' || rawEnv === 'test' ? rawEnv : 'development';

  const port = parseNonNegativeInt('PORT', 4000) || 4000;
  const corsOrigins = (process.env.CORS_ORIGINS ?? process.env.CORS_ORIGIN ?? 'http://localhost:5173')
    .split(',')
    .map((o) => o.trim())
    .filter((o) => o.length > 0);

  const rawSameSite = (process.env.COOKIE_SAMESITE?.trim().toLowerCase() ?? 'lax');
  const cookieSameSite: 'lax' | 'strict' | 'none' =
    rawSameSite === 'strict' || rawSameSite === 'none' ? rawSameSite : 'lax';
  const cookieSecure =
    process.env.COOKIE_SECURE !== undefined
      ? process.env.COOKIE_SECURE.trim().toLowerCase() === 'true'
      : nodeEnv === 'production' || cookieSameSite === 'none';

  const sessionSecret = requireOrDevSecret('SESSION_SECRET', nodeEnv, devEphemeralSecrets.session);
  const csrfSecret = requireOrDevSecret('CSRF_SECRET', nodeEnv, devEphemeralSecrets.csrf);
  const internalMcpTokenSecret = requireOrDevSecret(
    'INTERNAL_MCP_TOKEN_SECRET',
    nodeEnv,
    devEphemeralSecrets.internalMcp,
  );
  const mcpServiceSecret = requireOrDevSecret(
    'MCP_SERVICE_SECRET',
    nodeEnv,
    devEphemeralSecrets.mcpService,
  );

  const externalMcpAuthSecret = process.env.EXTERNAL_MCP_AUTH_SECRET?.trim();
  const externalMcpAuthMode: 'jwt' | 'disabled' = externalMcpAuthSecret ? 'jwt' : 'disabled';

  const flatDeliveryFeeInr = parseNonNegativeInt('DELIVERY_FEE_FLAT_INR', 0);
  const packagingFeeInr = parseNonNegativeInt('PACKAGING_FEE_INR', 0);
  const freeThresholdRaw = parseOptionalNumber('FREE_DELIVERY_SUBTOTAL_THRESHOLD_INR');
  const freeDeliverySubtotalThresholdInr =
    freeThresholdRaw !== null && Number.isInteger(freeThresholdRaw) && freeThresholdRaw >= 0
      ? freeThresholdRaw
      : null;
  const taxRatePercent = parseOptionalNumber('TAX_RATE_PERCENT') ?? 0;
  if (taxRatePercent < 0 || taxRatePercent > 100) {
    throw new Error(`TAX_RATE_PERCENT must be between 0 and 100; got ${taxRatePercent}`);
  }

  const feePolicyConfigured =
    process.env.DELIVERY_FEE_FLAT_INR !== undefined ||
    process.env.PACKAGING_FEE_INR !== undefined ||
    process.env.TAX_RATE_PERCENT !== undefined;

  const etaSpeed = parseOptionalNumber('ETA_SPEED_KMPH');
  const etaRoadMultiplier = parseOptionalNumber('ETA_ROAD_MULTIPLIER') ?? 1.25;
  const etaDispatchBuffer = parseNonNegativeInt('ETA_DISPATCH_BUFFER_MIN', 5);
  const etaConfig: ConfigurableEtaConfig | null =
    etaSpeed !== null && etaSpeed > 0
      ? {
          averageSpeedKmph: etaSpeed,
          roadMultiplier: Math.max(1, etaRoadMultiplier),
          dispatchBufferMinutes: etaDispatchBuffer,
        }
      : null;

  const rawProvider = process.env.LLM_PROVIDER?.trim().toLowerCase() ?? 'none';
  const normalizedProvider =
    rawProvider === 'hf'
      ? 'huggingface'
      : rawProvider === 'google'
        ? 'gemini'
        : rawProvider;
  const llmProvider: AppConfig['llmProvider'] =
    normalizedProvider === 'gemini' ||
    normalizedProvider === 'huggingface' ||
    normalizedProvider === 'openai' ||
    normalizedProvider === 'anthropic'
      ? normalizedProvider
      : 'none';

  const llmTimeoutMs = Math.max(1000, parseNonNegativeInt('LLM_TIMEOUT_MS', 30000) || 30000);
  const llmMaxRetries = Math.min(5, parseNonNegativeInt('LLM_MAX_RETRIES', 2));

  const config: AppConfig = {
    nodeEnv,
    port,
    corsOrigins,
    cookieSameSite,
    cookieSecure,
    sessionSecret,
    csrfSecret,
    internalMcpTokenSecret,
    mcpServiceSecret,
    externalMcpAuthMode,
    mcpServerUrl: process.env.MCP_SERVER_URL?.trim() || 'http://localhost:4100/mcp',
    confirmationTokenTtlSeconds: parseNonNegativeInt('CONFIRMATION_TOKEN_TTL_SECONDS', 300) || 300,
    highValueConfirmThresholdInr:
      parseNonNegativeInt('HIGH_VALUE_CONFIRM_THRESHOLD_INR', DEFAULT_HIGH_VALUE_CONFIRM_THRESHOLD_INR) ||
      DEFAULT_HIGH_VALUE_CONFIRM_THRESHOLD_INR,
    duplicateOrderWindowSeconds: parseNonNegativeInt('DUPLICATE_ORDER_WINDOW_SECONDS', 60),
    feeTaxConfig: {
      flatDeliveryFeeInr,
      freeDeliverySubtotalThresholdInr,
      packagingFeeInr,
      taxRatePercent,
    },
    feePolicyConfigured,
    etaConfig,
    enforceOpenHoursClock: process.env.ENFORCE_OPEN_HOURS_CLOCK?.trim().toLowerCase() === 'true',
    referenceTimezone: process.env.REFERENCE_TIMEZONE?.trim() || 'Asia/Kolkata',
    simulatorEnabled: process.env.ORDER_SIMULATOR_ENABLED?.trim().toLowerCase() === 'true',
    simulatorIntervalMs: parseNonNegativeInt('ORDER_SIMULATOR_INTERVAL_MS', 15000) || 15000,
    llmProvider,
    llmTimeoutMs,
    llmMaxRetries,
  };

  if (process.env.COOKIE_DOMAIN?.trim()) {
    config.cookieDomain = process.env.COOKIE_DOMAIN.trim();
  }
  if (externalMcpAuthSecret) {
    config.externalMcpAuthSecret = externalMcpAuthSecret;
  }
  const resolvedApiKey =
    llmProvider === 'gemini'
      ? process.env.GEMINI_API_KEY?.trim() ||
        process.env.GOOGLE_API_KEY?.trim() ||
        process.env.LLM_API_KEY?.trim()
      : llmProvider === 'huggingface'
        ? process.env.HF_TOKEN?.trim() ||
          process.env.HUGGINGFACE_API_KEY?.trim() ||
          process.env.LLM_API_KEY?.trim()
        : process.env.LLM_API_KEY?.trim();
  if (resolvedApiKey) {
    config.llmApiKey = resolvedApiKey;
  }
  if (process.env.LLM_MODEL?.trim()) {
    config.llmModel = process.env.LLM_MODEL.trim();
  } else if (llmProvider === 'gemini') {
    config.llmModel = 'gemini-2.5-flash';
  } else if (llmProvider === 'huggingface') {
    config.llmModel = 'Qwen/Qwen2.5-72B-Instruct';
  }
  if (process.env.LLM_BASE_URL?.trim()) {
    config.llmBaseUrl = process.env.LLM_BASE_URL.trim();
  } else if (llmProvider === 'gemini') {
    config.llmBaseUrl = 'https://generativelanguage.googleapis.com';
  } else if (llmProvider === 'huggingface') {
    config.llmBaseUrl = 'https://router.huggingface.co/v1';
  }
  if (process.env.HF_INFERENCE_PROVIDER?.trim()) {
    config.hfInferenceProvider = process.env.HF_INFERENCE_PROVIDER.trim();
  }

  return config;
}
