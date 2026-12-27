import type { AppConfig } from '../../config/env.js';
import type { AppRepository } from '../../db/repository.js';
import { logEvent } from '../../lib/logger.js';

/**
 * [PROVISIONAL / UNVERIFIED] Configurable OrderStatus simulator advancing active
 * non-terminal orders step-by-step on a fixed interval.
 */
export class OrderStatusSimulator {
  private timer: NodeJS.Timeout | null = null;
  private isTicking = false;

  constructor(
    private readonly repo: AppRepository,
    private readonly config: AppConfig,
  ) {}

  start(): void {
    if (!this.config.simulatorEnabled || this.timer) {
      return;
    }
    this.timer = setInterval(() => {
      void this.tickOnce().catch((error) => {
        logEvent('error', 'order_simulator_tick_failed', {
          message: error instanceof Error ? error.message : String(error),
        });
      });
    }, this.config.simulatorIntervalMs);
    this.timer.unref();
    logEvent('info', 'order_simulator_started', {
      intervalMs: this.config.simulatorIntervalMs,
    });
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async tickOnce(staleBeforeOverride?: Date): Promise<number> {
    if (this.isTicking) return 0;
    this.isTicking = true;
    try {
      const staleBefore =
        staleBeforeOverride ?? new Date(Date.now() - this.config.simulatorIntervalMs);
      const advanced = await this.repo.advanceOrderStatusesForSimulator(staleBefore);
      if (advanced > 0) {
        logEvent('info', 'order_simulator_advanced', { advancedCount: advanced });
      }
      return advanced;
    } finally {
      this.isTicking = false;
    }
  }
}
