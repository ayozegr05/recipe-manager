import type { Server } from 'node:http';
import { disconnectDatabase } from './db';
import { logger } from './logger';
import { toLogSafeError } from './logsafe';

/**
 * Graceful shutdown: stop accepting connections, drain in-flight
 * requests, close the database — all bounded by a force-exit timer.
 * Extracted from server.ts so tests can exercise it with a stubbed
 * exit and a real listening socket.
 */

export interface ShutdownOptions {
  /** Bounded drain window; forces close on expiry. */
  timeoutMs?: number;
  /** Injectable for tests — defaults to process.exit. */
  exit?: (code: number) => void;
  /** Injectable for tests — defaults to disconnectDatabase. */
  onDbClose?: () => Promise<void>;
}

export function createShutdown(server: Server, options: ShutdownOptions = {}) {
  const { timeoutMs = 10_000, exit = process.exit, onDbClose = disconnectDatabase } = options;
  let started = false;

  return async function shutdown(signal: string): Promise<void> {
    if (started) return; // second signal during drain is ignored
    started = true;
    logger.info({ signal }, 'shutdown requested');

    const force = setTimeout(() => {
      logger.error('shutdown timed out — forcing close');
      server.closeAllConnections?.();
      exit(1);
    }, timeoutMs);
    force.unref();

    try {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
      await onDbClose();
      clearTimeout(force);
      logger.info('shutdown complete');
      exit(0);
    } catch (err) {
      clearTimeout(force);
      logger.error({ err: toLogSafeError(err) }, 'shutdown failed');
      exit(1);
    }
  };
}

/** Registers one-shot SIGTERM/SIGINT handlers on the process. */
export function installShutdownHandlers(server: Server, options: ShutdownOptions = {}): void {
  const shutdown = createShutdown(server, options);
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.once(signal, () => {
      void shutdown(signal);
    });
  }
}
