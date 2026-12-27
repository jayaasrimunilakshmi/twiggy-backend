const SENSITIVE_KEYS = new Set([
  'password',
  'passwordhash',
  'authorization',
  'x-goog-api-key',
  'cookie',
  'set-cookie',
  'x-csrf-token',
  'x-mcp-service-auth',
  'x-mcp-user-auth',
  'sessionsecret',
  'csrfsecret',
  'llmapikey',
  'llm_api_key',
  'geminiapikey',
  'gemini_api_key',
  'googleapikey',
  'google_api_key',
  'hftoken',
  'hf_token',
  'huggingface_api_key',
  'databaseurl',
  'confirmationtoken',
]);

function redactString(value: string): string {
  return value
    .replace(/(Bearer\s+)[A-Za-z0-9._\-]+/gi, '$1[REDACTED]')
    .replace(/([?&]key=)[^&\s]+/gi, '$1[REDACTED]')
    .replace(/\bAIza[0-9A-Za-z_\-]{16,}\b/g, 'AIza[REDACTED]')
    .replace(/\bAQ\.[0-9A-Za-z._\-]{20,}\b/g, 'AQ.[REDACTED]')
    .replace(/\bhf_[A-Za-z0-9]{10,}\b/g, 'hf_[REDACTED]');
}

function redactObject(value: unknown, depth = 0): unknown {
  if (depth > 4 || value === null || value === undefined) {
    return value;
  }
  if (typeof value === 'string') {
    return redactString(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactObject(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEYS.has(k.toLowerCase())) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redactObject(v, depth + 1);
      }
    }
    return out;
  }
  return value;
}

export function logEvent(
  level: 'info' | 'warn' | 'error',
  event: string,
  meta?: Record<string, unknown>,
): void {
  const payload = {
    ts: new Date().toISOString(),
    level,
    event,
    ...(meta ? { meta: redactObject(meta) } : {}),
  };
  const line = JSON.stringify(payload);
  if (level === 'error') {
    console.error(line);
  } else if (level === 'warn') {
    console.warn(line);
  } else {
    console.log(line);
  }
}
