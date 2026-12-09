import express, { Router } from 'express';
import pinoHttp from 'pino-http';
import { errorHandler, notFoundHandler } from './core/errors';
import { logger } from './core/logger';
import { healthRouter } from './modules/health/health.routes';

/**
 * Express app without listen() — kept separate from server.ts so tests
 * can exercise it via supertest without opening a port or a DB.
 */
export const app = express();

app.use(pinoHttp({ logger }));
app.use(express.json({ limit: '1mb' }));

// Versioned API surface: feature routers mount here.
const apiV1 = Router();
apiV1.use('/health', healthRouter);
app.use('/api/v1', apiV1);

// Unversioned infra alias for uptime checks.
app.use('/health', healthRouter);

app.use(notFoundHandler);
app.use(errorHandler);
