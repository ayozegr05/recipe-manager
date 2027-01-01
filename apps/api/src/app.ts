import express, { Router, type Express } from 'express';
import helmet from 'helmet';
import type { Logger } from 'pino';
import pinoHttp from 'pino-http';
import { config } from './core/config';
import { corsMiddleware } from './core/middleware/cors';
import { noStore } from './core/middleware/noStore';
import { createRateLimiter } from './core/middleware/rateLimit';
import { responseTimeout } from './core/middleware/responseTimeout';
import { createErrorHandler, notFoundHandler } from './core/errors';
import { logger, serializeRequest } from './core/logger';
import { toLogSafeError } from './core/logsafe';
import { createAuthRouter } from './modules/auth/auth.routes';
import { healthRouter } from './modules/health/health.routes';
import { createCategoriesRouter } from './modules/categories/categories.routes';
import { createRecipesRouter } from './modules/recipes/recipes.routes';
import { getLocalPhotoProvider } from './modules/photos/photo-provider';
import { localUploadReceiver } from './modules/photos/photos.routes';
import { hasEligibleGrant } from './modules/photos/photos.service';
import { usersRouter } from './modules/users/users.routes';

/**
 * App factory — a fresh Express instance per call so tests can exercise
 * real routes under different trust/limit/logger configurations without
 * a shared module-level singleton (Phase 3B audit finding 1).
 */
export interface AppOptions {
  /**
   * Value for `app.set('trust proxy', …)`. Default `config.TRUST_PROXY`
   * which itself defaults to `false`: forwarded headers are ignored, so
   * a direct client cannot control its rate-limit identity via
   * X-Forwarded-For. Set the exact hop count (or 'loopback') only when a
   * known reverse proxy terminates in front of the API and overwrites —
   * never appends to — the client's X-Forwarded-For.
   */
  trustProxy?: boolean | string | number;
  /** Per-IP /15min budget shared by register+login (config default 10). */
  authRateLimitMax?: number;
  /** Per-IP /15min budget for POST /auth/refresh (config default 60). */
  refreshRateLimitMax?: number;
  /** Per-USER /15min budget for /auth/sessions* (config default 60). */
  sessionsRateLimitMax?: number;
  /** Per-USER /15min budget for recipe mutations (config default 120). */
  recipesWriteRateLimitMax?: number;
  /** Auth bodies are tiny (email+password) — 10kb dedicated limit. */
  authBodyLimit?: string;
  /** General JSON body limit for non-auth routes. */
  jsonLimit?: string;
  /** Response-production deadline (see responseTimeout middleware). */
  responseTimeoutMs?: number;
  /** Injectable logger for pino-http (tests capture serialized output). */
  logger?: Logger;
}

export function createApp(options: AppOptions = {}): Express {
  const {
    trustProxy = config.TRUST_PROXY,
    authRateLimitMax = config.AUTH_RATE_LIMIT_MAX,
    refreshRateLimitMax = config.REFRESH_RATE_LIMIT_MAX,
    sessionsRateLimitMax = config.SESSIONS_RATE_LIMIT_MAX,
    recipesWriteRateLimitMax = config.RECIPES_WRITE_RATE_LIMIT_MAX,
    authBodyLimit = '10kb',
    jsonLimit = '1mb',
    responseTimeoutMs = config.SERVER_RESPONSE_TIMEOUT_MS,
    logger: httpLogger = logger,
  } = options;

  const app = express();
  app.set('trust proxy', trustProxy);
  app.disable('x-powered-by');

  app.use(helmet());
  app.use(corsMiddleware(config.CORS_ORIGINS));
  // serializers passed explicitly — pino-http builds its own serializer
  // map and would ignore the logger-level one. `err` gets the same
  // allowlisted shape so framework-logged late errors can't leak either.
  app.use(
    pinoHttp({
      logger: httpLogger,
      serializers: { req: serializeRequest, err: toLogSafeError },
    }),
  );
  app.use(responseTimeout(responseTimeoutMs));

  // Dedicated strict body limit for auth — mounted before the general
  // parser so /api/v1/auth/* can never consume a 1mb payload. `noStore`
  // runs even earlier so errors produced BEFORE the auth router
  // (INVALID_JSON, PAYLOAD_TOO_LARGE, VALIDATION_ERROR) still carry
  // `Cache-Control: no-store` (Phase 3C).
  app.use('/api/v1/auth', noStore, express.json({ limit: authBodyLimit }));
  // Dev-only binary receiver for LocalPhotoProvider (Phase 4B): mounted
  // ONLY when getLocalPhotoProvider() yields a provider — which hard-
  // refuses production even with full env (P1-02). Rate-limited, raw
  // body capped at 15mb, capability-checked per request.
  const localPhotos = getLocalPhotoProvider();
  if (localPhotos) {
    app.use(
      '/api/v1/dev-photo-uploads',
      createRateLimiter({ windowMs: 15 * 60 * 1000, limit: 300 }),
      express.raw({ type: () => true, limit: '15mb' }),
      localUploadReceiver(localPhotos, hasEligibleGrant),
    );
  }
  app.use(express.json({ limit: jsonLimit }));

  const authLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    limit: authRateLimitMax,
  });
  const refreshLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    limit: refreshRateLimitMax,
  });
  // Keyed on the authenticated user, NOT req.ip — mounted after
  // requireAuth so the key always exists (Phase 3C, plan §8).
  const sessionsLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    limit: sessionsRateLimitMax,
    keyGenerator: (req) => req.auth?.userId ?? 'unauthenticated',
  });
  // Same per-user keying as sessionsLimiter — mounted inside the recipes
  // router AFTER requireAuth so req.auth.userId always exists.
  const recipesWriteLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    limit: recipesWriteRateLimitMax,
    keyGenerator: (req) => req.auth?.userId ?? 'unauthenticated',
  });

  // Versioned API surface: feature routers mount here.
  const apiV1 = Router();
  apiV1.use('/auth', createAuthRouter(authLimiter, refreshLimiter, sessionsLimiter));
  apiV1.use('/users', usersRouter);
  apiV1.use('/recipes', createRecipesRouter(recipesWriteLimiter));
  // Phase 5.1a — same per-user write limiter as the recipes lane
  // (design §3.2: rate limits inherit the existing recipe-lane limits).
  apiV1.use('/categories', createCategoriesRouter(recipesWriteLimiter));
  apiV1.use('/health', healthRouter);
  app.use('/api/v1', apiV1);

  // Unversioned infra alias for uptime checks.
  app.use('/health', healthRouter);

  app.use(notFoundHandler);
  app.use(createErrorHandler(httpLogger));

  return app;
}

/** Production singleton — tests should use createApp() instead. */
export const app = createApp();
