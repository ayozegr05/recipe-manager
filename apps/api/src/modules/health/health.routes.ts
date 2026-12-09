import { healthResponseSchema } from '@recipe-manager/shared';
import { Router } from 'express';
import { config } from '../../core/config';

export const healthRouter = Router();

healthRouter.get('/', (_req, res) => {
  const payload = healthResponseSchema.parse({
    status: 'ok',
    service: 'recipe-manager-api',
    version: config.APP_VERSION,
    timestamp: new Date().toISOString(),
  });
  res.json(payload);
});
