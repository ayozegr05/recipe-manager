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

/**
 * Bounded request lifecycle (plan §9, Phase 3B audit finding 3):
 *
 * - RECEPTION — `server.setTimeout(headersTimeout)`: any socket idle
 *   gap (no bytes either direction) longer than the headers budget is
 *   answered 408 and destroyed. This bounds stalled headers AND stalled
 *   bodies, which `server.headersTimeout`/`server.requestTimeout` alone
 *   do not reliably do on current Node — those properties are still set
 *   for runtimes that enforce them natively (408 on whole-request or
 *   header deadline), but the socket idle timeout is the mechanism
 *   verified by the security suite.
 * - PROCESSING + RESPONSE — the `responseTimeout` middleware in app.ts
 *   bounds everything after dispatch (body parsing included): it emits
 *   a single `503 RESPONSE_TIMEOUT`; a late handler write can't produce
 *   a second response. Work is NOT cancelled — handlers must tolerate
 *   late completion.
 */
export const SERVER_HEADERS_TIMEOUT_MS = config.SERVER_HEADERS_TIMEOUT_MS;
export const SERVER_REQUEST_TIMEOUT_MS = config.SERVER_REQUEST_TIMEOUT_MS;

export interface ServerTimeouts {
  /** Socket inactivity bound — the actual reception deadline. */
  headersTimeout?: number;
  /** Native whole-request deadline on runtimes that enforce it. */
  requestTimeout?: number;
}

const REQUEST_TIMEOUT_RESPONSE =
  'HTTP/1.1 408 Request Timeout\r\nConnection: close\r\nContent-Length: 0\r\n\r\n';

/** Applies the bounded request lifecycle to a listening HTTP server. */
export function applyServerTimeouts(server: Server, t: ServerTimeouts = {}): void {
  server.headersTimeout = t.headersTimeout ?? SERVER_HEADERS_TIMEOUT_MS;
  server.requestTimeout = t.requestTimeout ?? SERVER_REQUEST_TIMEOUT_MS;
  server.setTimeout(server.headersTimeout, (socket) => {
    socket.end(REQUEST_TIMEOUT_RESPONSE);
    socket.destroy();
  });
}

export async function bootstrap(deps: BootstrapDeps = {}): Promise<Server> {
  const {
    jwtSecret = config.JWT_SECRET,
    mongodbUri = config.MONGODB_URI,
    models = [User, Session],
    connect = connectDatabase,
    createIndexes = ensureIndexes,
    listen = (port: number) => {
      const server = app.listen(port, () => {
        logger.info({ port, env: config.NODE_ENV }, 'api listening');
      });
      applyServerTimeouts(server);
      return server;
    },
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
