import { loadAppConfig } from './config/env.js';
import { disconnectPrisma, getPrismaClient } from './db/prisma.js';
import { PrismaAppRepository } from './db/prismaRepository.js';
import { logEvent } from './lib/logger.js';
import { createApp } from './app.js';

async function main(): Promise<void> {
  const config = loadAppConfig();
  const prisma = getPrismaClient();
  const repo = new PrismaAppRepository(prisma);

  const { app, simulator } = createApp({ repo, config });
  simulator.start();

  const server = app.listen(config.port, () => {
    logEvent('info', 'commerce_api_started', {
      port: config.port,
      nodeEnv: config.nodeEnv,
      mcpServerUrl: config.mcpServerUrl,
      simulatorEnabled: config.simulatorEnabled,
      llmProvider: config.llmProvider,
      llmConfigured: Boolean(config.llmProvider === 'groq' && config.llmApiKey),
      llmModel: config.llmModel ?? null,
      ...(config.llmConfigReason ? { llmConfigReason: config.llmConfigReason } : {}),
    });
  });

  const shutdown = async (signal: string) => {
    logEvent('info', 'commerce_api_stopping', { signal });
    simulator.stop();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    await disconnectPrisma();
    process.exit(0);
  };

  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
}

main().catch(async (error) => {
  logEvent('error', 'commerce_api_fatal', {
    message: error instanceof Error ? error.message : String(error),
  });
  await disconnectPrisma().catch(() => undefined);
  process.exit(1);
});
