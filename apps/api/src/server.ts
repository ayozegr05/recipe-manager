import { bootstrap } from './core/bootstrap';
import { sanitizeMongoError } from './core/db';
import { logger } from './core/logger';

/**
 * Entry point. Boot order is a security invariant: signing secret →
 * database → required indexes → listen (see core/bootstrap.ts). Any
 * startup failure is logged with credentials scrubbed before exiting.
 */
bootstrap().catch((err) => {
  logger.fatal({ err: sanitizeMongoError(err) }, 'api failed to start');
  process.exit(1);
});
