import express, { Router } from 'express';
import helmet from 'helmet';
import pinoHttp from 'pino-http';
import { config } from './core/config';
import { corsMiddleware } from './core/middleware/cors';
import { errorHandler, notFoundHandler } from './core/errors';
import { logger } from './core/logger';
import { authRouter } from './modules/auth/auth.routes';
import { healthRouter } from './modules/health/health.routes';
import { usersRouter } from './modules/users/users.routes';

/**
 * Express app without listen() — kept separate from server.ts so tests
 * can exercise it via supertest without opening a port or a DB.
 */
export const app = express();

// Exactly one trusted proxy hop (hosted API behind TLS terminator) —
// keeps req.ip honest for the rate limiter without trusting arbitrary
// X-Forwarded-For chains.
app.set('trust proxy', 1);
app.disable('x-powered-by');

app.use(helmet());
app.use(corsMiddleware(config.CORS_ORIGINS));
app.use(pinoHttp({ logger }));
app.use(express.json({ limit: '1mb' }));

// Versioned API surface: feature routers mount here.
const apiV1 = Router();
apiV1.use('/auth', authRouter);
apiV1.use('/users', usersRouter);
apiV1.use('/health', healthRouter);
app.use('/api/v1', apiV1);

// Unversioned infra alias for uptime checks.
app.use('/health', healthRouter);

app.use(notFoundHandler);
app.use(errorHandler);
