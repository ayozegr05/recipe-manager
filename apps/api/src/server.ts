import { app } from './app';
import { config } from './core/config';
import { connectDatabase, ensureIndexes } from './core/db';
import { logger } from './core/logger';
import { installShutdownHandlers } from './core/shutdown';
import { Session } from './modules/auth/session.model';
import { User } from './modules/users/user.model';

/**
 * Boot order is a security invariant: database + required indexes must
 * be ready before the socket accepts traffic (plan §3A safety).
 */
async function main(): Promise<void> {
  await connectDatabase(config.MONGODB_URI);
  await ensureIndexes([User, Session]);

  const server = app.listen(config.PORT, () => {
    logger.info({ port: config.PORT, env: config.NODE_ENV }, 'api listening');
  });

  installShutdownHandlers(server);
}

main().catch((err) => {
  logger.fatal({ err }, 'api failed to start');
  process.exit(1);
});
