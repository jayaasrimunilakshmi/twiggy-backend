import { loadMcpConfig } from './config/env.js';
import { createMcpApp } from './server.js';

async function main(): Promise<void> {
  const config = loadMcpConfig();
  const { app, closeAllSessions } = createMcpApp(config);

  const server = app.listen(config.port, () => {
    console.log(
      JSON.stringify({
        ts: new Date().toISOString(),
        level: 'info',
        event: 'mcp_server_started',
        port: config.port,
        commerceApiBaseUrl: config.commerceApiBaseUrl,
        externalMcpAuthMode: config.externalMcpAuthMode,
      }),
    );
  });

  const shutdown = async (signal: string) => {
    console.log(
      JSON.stringify({ ts: new Date().toISOString(), level: 'info', event: 'mcp_stopping', signal }),
    );
    await closeAllSessions();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    process.exit(0);
  };

  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
}

main().catch((error) => {
  console.error(
    JSON.stringify({
      ts: new Date().toISOString(),
      level: 'error',
      event: 'mcp_server_fatal',
      message: error instanceof Error ? error.message : String(error),
    }),
  );
  process.exit(1);
});
