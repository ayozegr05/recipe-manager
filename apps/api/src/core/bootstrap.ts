import type { Server } from 'node:http';
import { app } from '../app';
import { Session } from '../modules/auth/session.model';
import { User } from '../modules/users/user.model';
import { config } from './config';
import { connectDatabase, ensureIndexes, sanitizeMongoError, type IndexableModel } from './db';
import { logger } from './logger';
import { decodeJwtSecret } from './secrets';
import { installShutdownHandlers } from './shutdown';

/**
 * Ordered API bootstrap (Phase 3A). Boot order is a security
 * invariant: secret validation → database connect → required indexes
 * → only then may the socket accept traffic. Every dependency is
 * injectable so startup ordering and failure paths are unit-testable
 * without a database or production credentials.
 */
export interface BootstrapDeps {
  jwtSecret?: string | undefined;
  mongodbUri?: string | undefined;
  models?: IndexableModel[];
  connect?: (uri: string | undefined) => Promise<unknown>;
  createIndexes?: (models: IndexableModel[]) => Promise<unknown>;
  listen?: (port: number) => Server;
  installShutdown?: (server: Server) => void;
  port?: number;
}

export async function bootstrap(deps: BootstrapDeps = {}): Promise<Server> {
  const {
    jwtSecret = config.JWT_SECRET,
    mongodbUri = config.MONGODB_URI,
    models = [User, Session],
    connect = connectDatabase,
    createIndexes = ensureIndexes,
    listen = (port: number) =>
      app.listen(port, () => {
        logger.info({ port, env: config.NODE_ENV }, 'api listening');
      }),
    installShutdown = installShutdownHandlers,
    port = config.PORT,
  } = deps;

  // Fail fast on credentials — before any network or DB work.
  decodeJwtSecret(jwtSecret);

  try {
    await connect(mongodbUri);
    await createIndexes(models);
  } catch (err) {
    throw sanitizeMongoError(err);
  }

  const server = listen(port);
  installShutdown(server);
  return server;
}
