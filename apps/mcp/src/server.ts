import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import cors from 'cors';
import express, { type Express, type Request, type Response } from 'express';
import { McpAuthError, toSdkAuthInfo, verifyMcpBearerToken } from './auth/mcpAuth.js';
import { CommerceApiClient, type FetchLike } from './client/commerceClient.js';
import type { McpConfig } from './config/env.js';
import { registerTwiggyMcpTools } from './tools/registry.js';

interface ActiveMcpSession {
  userId: string;
  server: McpServer;
  transport: StreamableHTTPServerTransport;
  lastActiveAt: number;
}

export interface CreatedMcpApp {
  app: Express;
  commerceClient: CommerceApiClient;
  closeAllSessions: () => Promise<void>;
}

export function createMcpApp(
  config: McpConfig,
  options: { fetchImpl?: FetchLike } = {},
): CreatedMcpApp {
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');

  const commerceClient = new CommerceApiClient(config, options.fetchImpl);
  const sessions = new Map<string, ActiveMcpSession>();

  const pruneTimer = setInterval(() => {
    const cutoff = Date.now() - 30 * 60 * 1000;
    for (const [sid, session] of sessions.entries()) {
      if (session.lastActiveAt < cutoff) {
        sessions.delete(sid);
        void session.transport.close().catch(() => undefined);
        void session.server.close().catch(() => undefined);
      }
    }
  }, 5 * 60 * 1000);
  pruneTimer.unref();

  app.use(
    cors({
      origin: (origin, callback) => {
        if (!origin) {
          callback(null, true);
          return;
        }
        if (config.corsOrigins.includes(origin)) {
          callback(null, true);
          return;
        }
        callback(null, false);
      },
      credentials: true,
      exposedHeaders: ['Mcp-Session-Id', 'X-Request-Id'],
    }),
  );

  app.use(express.json({ limit: '512kb' }));

  app.get('/health', async (_req: Request, res: Response) => {
    const apiOk = await commerceClient.healthCheck();
    res.status(apiOk ? 200 : 503).json({
      status: apiOk ? 'ok' : 'degraded',
      service: 'twiggy-mcp-server',
      commerceApi: apiOk ? 'connected' : 'unreachable',
      externalMcpAuthMode: config.externalMcpAuthMode,
      activeSessions: sessions.size,
      timestamp: new Date().toISOString(),
    });
  });

  function authenticateMcpRequest(req: Request): AuthInfo & { extra: { userId: string } } {
    if (req.header('x-user-id') !== undefined) {
      throw new McpAuthError(
        403,
        'FORBIDDEN',
        'Untrusted x-user-id header is forbidden; supply an authenticated Bearer token.',
      );
    }
    const principal = verifyMcpBearerToken(req.header('authorization'), config);
    return toSdkAuthInfo(principal) as AuthInfo & { extra: { userId: string } };
  }

  function createSessionServer(): McpServer {
    const server = new McpServer(
      {
        name: 'twiggy-genie-mcp',
        version: '0.1.0',
      },
      {
        capabilities: {
          tools: {},
        },
      },
    );
    registerTwiggyMcpTools(server, commerceClient);
    return server;
  }

  app.post('/mcp', async (req: Request, res: Response) => {
    try {
      const authInfo = authenticateMcpRequest(req);
      const authedReq = req as unknown as IncomingMessage & { auth?: AuthInfo };
      authedReq.auth = authInfo;

      const sessionIdHeader = req.header('mcp-session-id');

      if (sessionIdHeader) {
        const existing = sessions.get(sessionIdHeader);
        if (!existing) {
          res.status(404).json({
            jsonrpc: '2.0',
            error: { code: -32001, message: 'Unknown or expired Mcp-Session-Id.' },
            id: null,
          });
          return;
        }
        if (existing.userId !== authInfo.extra.userId) {
          res.status(403).json({
            jsonrpc: '2.0',
            error: { code: -32003, message: 'MCP session belongs to a different authenticated user.' },
            id: null,
          });
          return;
        }
        existing.lastActiveAt = Date.now();
        await existing.transport.handleRequest(authedReq, res, req.body);
        return;
      }

      if (!isInitializeRequest(req.body)) {
        res.status(400).json({
          jsonrpc: '2.0',
          error: {
            code: -32000,
            message: 'Bad Request: expected initialize request when Mcp-Session-Id is absent.',
          },
          id: null,
        });
        return;
      }

      const server = createSessionServer();
      let initializedSessionId: string | undefined;

      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (sid) => {
          initializedSessionId = sid;
          sessions.set(sid, {
            userId: authInfo.extra.userId,
            server,
            transport,
            lastActiveAt: Date.now(),
          });
        },
      });

      transport.onclose = () => {
        const sid = transport.sessionId ?? initializedSessionId;
        if (sid) {
          sessions.delete(sid);
        }
        void server.close().catch(() => undefined);
      };

      await server.connect(transport);
      await transport.handleRequest(authedReq, res, req.body);
    } catch (error) {
      if (error instanceof McpAuthError) {
        res.status(error.statusCode).json({
          error: {
            code: error.code,
            message: error.message,
          },
        });
        return;
      }
      res.status(500).json({
        jsonrpc: '2.0',
        error: {
          code: -32603,
          message: error instanceof Error ? error.message : 'Internal MCP server error',
        },
        id: null,
      });
    }
  });

  app.get('/mcp', async (req: Request, res: Response) => {
    try {
      const authInfo = authenticateMcpRequest(req);
      const authedReq = req as unknown as IncomingMessage & { auth?: AuthInfo };
      authedReq.auth = authInfo;

      const sessionIdHeader = req.header('mcp-session-id');
      if (!sessionIdHeader) {
        res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Missing Mcp-Session-Id.' } });
        return;
      }
      const existing = sessions.get(sessionIdHeader);
      if (!existing) {
        res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Unknown MCP session.' } });
        return;
      }
      if (existing.userId !== authInfo.extra.userId) {
        res.status(403).json({ error: { code: 'FORBIDDEN', message: 'MCP session user mismatch.' } });
        return;
      }
      existing.lastActiveAt = Date.now();
      await existing.transport.handleRequest(authedReq, res);
    } catch (error) {
      if (error instanceof McpAuthError) {
        res.status(error.statusCode).json({ error: { code: error.code, message: error.message } });
        return;
      }
      res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'Internal MCP SSE error.' } });
    }
  });

  app.delete('/mcp', async (req: Request, res: Response) => {
    try {
      const authInfo = authenticateMcpRequest(req);
      const authedReq = req as unknown as IncomingMessage & { auth?: AuthInfo };
      authedReq.auth = authInfo;

      const sessionIdHeader = req.header('mcp-session-id');
      if (!sessionIdHeader) {
        res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Missing Mcp-Session-Id.' } });
        return;
      }
      const existing = sessions.get(sessionIdHeader);
      if (!existing) {
        res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Unknown MCP session.' } });
        return;
      }
      if (existing.userId !== authInfo.extra.userId) {
        res.status(403).json({ error: { code: 'FORBIDDEN', message: 'MCP session user mismatch.' } });
        return;
      }

      await existing.transport.handleRequest(authedReq, res);
      sessions.delete(sessionIdHeader);
    } catch (error) {
      if (error instanceof McpAuthError) {
        res.status(error.statusCode).json({ error: { code: error.code, message: error.message } });
        return;
      }
      res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'Internal MCP delete error.' } });
    }
  });

  async function closeAllSessions(): Promise<void> {
    clearInterval(pruneTimer);
    const current = Array.from(sessions.values());
    sessions.clear();
    await Promise.all(
      current.map(async (s) => {
        await s.transport.close().catch(() => undefined);
        await s.server.close().catch(() => undefined);
      }),
    );
  }

  return { app, commerceClient, closeAllSessions };
}
