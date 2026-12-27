import { describe, expect, it } from 'vitest';
import { runIntentEvaluation } from '../../eval/run-eval.js';

describe('40-intent Twiggy Genie MCP evaluation suite', () => {
  it('passes all 40 official challenge intents end-to-end across Commerce API and Streamable HTTP MCP', async () => {
    const report = await runIntentEvaluation({ liveLlm: false });
    expect(report.totalCases).toBe(40);
    expect(report.failedCases).toBe(0);
    expect(report.passedCases).toBe(40);
  }, 30_000);
});
