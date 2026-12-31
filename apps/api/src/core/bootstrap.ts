import type { Server } from 'node:http';
import { app } from '../app';
import { Session } from '../modules/auth/session.model';
import { Category } from '../modules/categories/category.model';
import { CategoryCounter } from '../modules/categories/category-counter.model';
import { ensureSeedCategories } from '../modules/categories/seed';
import { RecipeSeqCounter } from '../modules/recipes/counter.model';
import { Recipe } from '../modules/recipes/recipe.model';
import { RecipeEvent } from '../modules/recipes/recipe-event.model';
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
  seedCategories?: () => Promise<unknown>;
  listen?: (port: number) => Server;
  installShutdown?: (server: Server) => void;
  port?: number;
}

/**
 * Bounded request lifecycle (plan §9, Phase 3B audit finding 3,
 * corrected in re-audit finding 2):
 *
 * - RECEPTION — `server.setTimeout(headersTimeout)` is an *inactivity*
 *   bound that fires only while a socket has NO in-flight request:
 *   incomplete header/body reception is terminated by destroying the
 *   socket (a safe close — no response bytes are ever injected into a
 *   stream that may already carry a partial response). `headersTimeout`
 *   /`requestTimeout` properties are still set for runtimes that
 *   enforce them natively.
 * - PROCESSING + RESPONSE — once Node has emitted the request, the
 *   socket is marked in-flight and the idle bound no longer applies;
 *   the `responseTimeout` middleware (app.ts) owns the post-dispatch
 *   deadline: a single 503 before headers are sent, or a safe socket
 *   destroy if a partial response is already streaming. Work is NOT
 *   cancelled — handlers must tolerate late completion.
 * - IDLE KEEP-ALIVE — a completed request removes the in-flight mark;
 *   a socket that then goes silent is reaped by the same idle bound
 *   (and by keepAliveTimeout before that in production).
 */
export const SERVER_HEADERS_TIMEOUT_MS = config.SERVER_HEADERS_TIMEOUT_MS;
export const SERVER_REQUEST_TIMEOUT_MS = config.SERVER_REQUEST_TIMEOUT_MS;

export interface ServerTimeouts {
  /** Socket inactivity bound — the actual reception deadline. */
  headersTimeout?: number;
  /** Native whole-request deadline on runtimes that enforce it. */
  requestTimeout?: number;
}

/** Applies the bounded request lifecycle to a listening HTTP server. */
export function applyServerTimeouts(server: Server, t: ServerTimeouts = {}): void {
  server.headersTimeout = t.headersTimeout ?? SERVER_HEADERS_TIMEOUT_MS;
  server.requestTimeout = t.requestTimeout ?? SERVER_REQUEST_TIMEOUT_MS;

  // In-flight tracking via a per-socket counter: HTTP/1.1 keep-alive can
  // dispatch pipelined requests on ONE socket, so a set cannot tell "one
  // response finished" from "no request is in flight". While ANY request
  // is dispatched the socket belongs to the responseTimeout middleware,
  // not to the idle bound.
  const inflight = new Map<object, number>();
  server.on('request', (req, res) => {
    const socket = req.socket;
    inflight.set(socket, (inflight.get(socket) ?? 0) + 1);
    let released = false; // 'finish' AND 'close' both fire — decrement once per request
    const release = () => {
      if (released) return;
      released = true;
      const n = (inflight.get(socket) ?? 1) - 1;
      if (n <= 0) inflight.delete(socket);
      else inflight.set(socket, n);
    };
    res.once('finish', release);
    res.once('close', release);
    socket.once('close', () => inflight.delete(socket));
  });

  server.setTimeout(server.headersTimeout, (socket) => {
    if (inflight.has(socket)) return; // active request — middleware owns it
    socket.destroy(); // stalled reception or idle socket: safe close
  });
}

export async function bootstrap(deps: BootstrapDeps = {}): Promise<Server> {
  const {
    jwtSecret = config.JWT_SECRET,
    mongodbUri = config.MONGODB_URI,
    models = [User, Session, Recipe, RecipeEvent, RecipeSeqCounter, Category, CategoryCounter],
    connect = connectDatabase,
    createIndexes = ensureIndexes,
    seedCategories = ensureSeedCategories,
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
    // Idempotent global seed categories (Phase 5.1a) — after indexes so
    // the stableId uniqueness backstop exists before any upsert.
    await seedCategories();
  } catch (err) {
    throw sanitizeMongoError(err);
  }

  const server = listen(port);
  installShutdown(server);
  return server;
}
