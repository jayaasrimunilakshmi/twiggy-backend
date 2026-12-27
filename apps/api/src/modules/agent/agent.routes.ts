import { Router } from 'express';
import { z } from 'zod';
import type { AppConfig } from '../../config/env.js';
import { AppError } from '../../lib/errors.js';
import type { TokenRevocationStore } from '../../lib/tokens.js';
import { requireBrowserAuth, requireCsrfForCookieMutation } from '../../middleware/auth.js';
import type { GenieAgentService } from './agent.service.js';

const AgentChatBodySchema = z.object({
  message: z.string().trim().min(1).max(2000),
  sessionId: z.string().uuid().optional(),
  explicitConfirmFlag: z.boolean().optional(),
});

const SessionIdParamSchema = z.string().uuid();

export function createAgentRouter(
  agentService: GenieAgentService,
  config: AppConfig,
  revocationStore: TokenRevocationStore,
): Router {
  const router = Router();
  const browserAuth = requireBrowserAuth(config, revocationStore);
  const csrfCheck = requireCsrfForCookieMutation(config);

  router.post('/agent/chat', browserAuth, csrfCheck, async (req, res) => {
    const parsed = AgentChatBodySchema.safeParse(req.body);
    if (!parsed.success) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Invalid Genie chat request.', {
        issues: parsed.error.issues,
      });
    }

    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) {
        controller.abort();
      }
    });

    const result = await agentService.runChatTurn({
      userId: req.auth!.userId,
      ...(parsed.data.sessionId !== undefined ? { sessionId: parsed.data.sessionId } : {}),
      message: parsed.data.message,
      ...(parsed.data.explicitConfirmFlag !== undefined
        ? { explicitConfirmFlag: parsed.data.explicitConfirmFlag }
        : {}),
      signal: controller.signal,
    });

    res.status(200).json(result);
  });

  router.post('/agent/chat/stream', browserAuth, csrfCheck, async (req, res) => {
    const parsed = AgentChatBodySchema.safeParse(req.body);
    if (!parsed.success) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Invalid Genie streaming chat request.', {
        issues: parsed.error.issues,
      });
    }

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) {
        controller.abort();
      }
    });

    const writeSse = (event: string, payload: Record<string, unknown>) => {
      if (res.writableEnded) return;
      res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
    };

    try {
      await agentService.runChatTurn({
        userId: req.auth!.userId,
        ...(parsed.data.sessionId !== undefined ? { sessionId: parsed.data.sessionId } : {}),
        message: parsed.data.message,
        ...(parsed.data.explicitConfirmFlag !== undefined
          ? { explicitConfirmFlag: parsed.data.explicitConfirmFlag }
          : {}),
        signal: controller.signal,
        onEvent: (ev) => writeSse(ev.type, ev.data),
      });
    } catch (error) {
      const code = error instanceof AppError ? error.code : 'INTERNAL_ERROR';
      const message =
        error instanceof AppError
          ? error.message
          : 'Unexpected error while streaming Genie response.';
      writeSse('error', { code, message });
    } finally {
      if (!res.writableEnded) {
        res.end();
      }
    }
  });

  router.get('/agent/sessions', browserAuth, (req, res) => {
    const sessions = agentService.listSessionsForUser(req.auth!.userId);
    res.status(200).json({ sessions });
  });

  router.get('/agent/sessions/:id', browserAuth, (req, res) => {
    const parsedId = SessionIdParamSchema.safeParse(req.params.id);
    if (!parsedId.success) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Invalid chat session UUID.');
    }
    const history = agentService.getSessionHistory(req.auth!.userId, parsedId.data);
    res.status(200).json(history);
  });

  router.delete('/agent/sessions/:id', browserAuth, csrfCheck, (req, res) => {
    const parsedId = SessionIdParamSchema.safeParse(req.params.id);
    if (!parsedId.success) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Invalid chat session UUID.');
    }
    agentService.deleteSession(req.auth!.userId, parsedId.data);
    res.status(200).json({ deleted: true });
  });

  return router;
}
