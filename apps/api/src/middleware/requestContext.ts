import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { logEvent } from '../lib/logger.js';

export function requestContextMiddleware(req: Request, res: Response, next: NextFunction): void {
  const incomingId = req.header('x-request-id')?.trim();
  const requestId =
    incomingId && /^[a-zA-Z0-9._-]{8,64}$/.test(incomingId) ? incomingId : randomUUID();

  req.requestId = requestId;
  res.setHeader('X-Request-Id', requestId);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');

  const startedAt = Date.now();
  res.on('finish', () => {
    logEvent('info', 'http_request', {
      requestId,
      method: req.method,
      path: req.path,
      statusCode: res.statusCode,
      durationMs: Date.now() - startedAt,
      channel: req.auth?.channel,
    });
  });

  next();
}
