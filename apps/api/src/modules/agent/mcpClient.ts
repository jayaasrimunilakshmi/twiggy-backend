import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';

export interface McpToolExecutionResult {
  isError: boolean;
  text: string;
  structured: Record<string, unknown> | null;
}

export interface GenieMcpConnection {
  listTools(): Promise<Tool[]>;
  callTool(name: string, args: Record<string, unknown>): Promise<McpToolExecutionResult>;
  close(): Promise<void>;
}

export type McpConnectionFactory = (
  mcpServerUrl: string,
  bearerToken: string,
) => Promise<GenieMcpConnection>;

function extractResultTextAndJson(
  result: Awaited<ReturnType<Client['callTool']>>,
): McpToolExecutionResult {
  const isError = Boolean(result.isError);
  let structured: Record<string, unknown> | null =
    result.structuredContent && typeof result.structuredContent === 'object'
      ? (result.structuredContent as Record<string, unknown>)
      : null;

  const content = Array.isArray(result.content) ? result.content : [];
  const textParts: string[] = [];
  for (const part of content) {
    if (typeof part === 'object' && part !== null && part.type === 'text' && typeof part.text === 'string') {
      textParts.push(part.text);
    }
  }
  const text = textParts.join('\n') || (structured ? JSON.stringify(structured) : '{}');

  if (!structured && text) {
    try {
      const parsed = JSON.parse(text) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        structured = parsed as Record<string, unknown>;
      }
    } catch {
      structured = null;
    }
  }

  return { isError, text, structured };
}

/**
 * Connects strictly to the standalone MCP server over Streamable HTTP using
 * the official MCP TypeScript SDK. Genie never calls Commerce API repositories
 * directly for ordering workflows.
 */
export const createStreamableHttpMcpConnection: McpConnectionFactory = async (
  mcpServerUrl: string,
  bearerToken: string,
): Promise<GenieMcpConnection> => {
  const transport = new StreamableHTTPClientTransport(new URL(mcpServerUrl), {
    requestInit: {
      headers: {
        Authorization: `Bearer ${bearerToken}`,
      },
    },
  });

  const client = new Client({
    name: 'twiggy-genie-agent',
    version: '0.1.0',
  });

  await client.connect(transport);

  return {
    async listTools(): Promise<Tool[]> {
      const res = await client.listTools();
      return res.tools;
    },
    async callTool(name: string, args: Record<string, unknown>): Promise<McpToolExecutionResult> {
      const res = await client.callTool({ name, arguments: args });
      return extractResultTextAndJson(res);
    },
    async close(): Promise<void> {
      await transport.terminateSession().catch(() => undefined);
      await client.close().catch(() => undefined);
    },
  };
};
