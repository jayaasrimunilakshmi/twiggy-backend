import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadAppConfig } from '../../apps/api/src/config/env.js';
import { loadMcpConfig } from '../../apps/mcp/src/config/env.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

describe('Backend per-service environment isolation (.env.example and .gitignore)', () => {
  it('provides clean .env.example templates for API and MCP with strict secret isolation', () => {
    const apiExample = readFileSync(resolve(REPO_ROOT, 'apps/api/.env.example'), 'utf8');
    const mcpExample = readFileSync(resolve(REPO_ROOT, 'apps/mcp/.env.example'), 'utf8');

    expect(apiExample).toContain('LLM_PROVIDER=gemini');
    expect(apiExample).toContain('GEMINI_API_KEY=');
    expect(apiExample).toContain('LLM_MODEL=');
    expect(apiExample).toContain('LLM_BASE_URL=');
    expect(apiExample).toContain('DATABASE_URL=');

    expect(mcpExample).toContain('MCP_PORT=');
    expect(mcpExample).toContain('COMMERCE_API_URL=');
    expect(mcpExample).toContain('INTERNAL_MCP_TOKEN_SECRET=');
    expect(mcpExample).toContain('MCP_SERVICE_SECRET=');
    expect(mcpExample).not.toContain('\nDATABASE_URL=');
    expect(mcpExample).not.toContain('\nGEMINI_API_KEY=');
    expect(mcpExample).not.toContain('\nSESSION_SECRET=');
  });

  it('covers root and workspace .env files in .gitignore while keeping .env.example tracked', () => {
    const gitignore = readFileSync(resolve(REPO_ROOT, '.gitignore'), 'utf8');
    expect(gitignore).toMatch(/^\.env$/m);
    expect(gitignore).toMatch(/^\*\*\/\.env$/m);
    expect(gitignore).toMatch(/^!\*\*\/\.env\.example$/m);
  });

  it('loads API and MCP configs cleanly from environment defaults without requiring frontend files', () => {
    const apiConfig = loadAppConfig({ loadEnvFiles: false });
    const mcpConfig = loadMcpConfig();
    expect(apiConfig.port).toBeGreaterThan(0);
    expect(apiConfig.mcpServerUrl).toContain('/mcp');
    expect(mcpConfig.port).toBeGreaterThan(0);
    expect(mcpConfig.commerceApiBaseUrl).toContain('/api');
  });
});
