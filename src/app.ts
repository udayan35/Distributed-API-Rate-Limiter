import express, { type Express } from 'express';
import type Redis from 'ioredis';
import type { AppConfig } from './config/config';
import { authentication } from './middleware/authentication.middleware';
import { errorHandler, notFoundHandler } from './middleware/error.middleware';
import type { RateLimiterService } from './rate-limiter/rate-limiter.service';
import { createDevAuthRouter } from './routes/dev-auth.routes';
import { createApiRouter } from './routes/test.routes';

export interface AppDeps {
  config: AppConfig;
  redis: Redis;
  rateLimiter: RateLimiterService;
}

/** Builds the Express app without starting a listener. */
export function createApp(deps: AppDeps): Express {
  const { config, redis, rateLimiter } = deps;

  const app = express();
  app.disable('x-powered-by');

  // --- Operational endpoints (unauthenticated, not rate limited) ---
  app.get('/health', (_req, res) => {
    res.json({ status: 'ok' });
  });

  app.get('/ready', async (_req, res) => {
    try {
      await redis.ping();
      return res.json({ status: 'ready' });
    } catch {
      return res.status(503).json({ status: 'redis_unavailable' });
    }
  });

  if (config.auth.enableDevTokenEndpoint) {
    app.use('/dev', createDevAuthRouter(config.auth.jwtSecret));
  }

  // --- Protected API: identity first, then policy ---
  app.use(
    '/api',
    authentication({ jwtSecret: config.auth.jwtSecret, allowAnonymous: config.auth.allowAnonymous }),
    createApiRouter({ rateLimiter }),
  );

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
