import { Router } from 'express';
import { type RateLimitMiddlewareDeps, rateLimitMiddleware } from '../middleware/rate-limit.middleware';

type Deps = RateLimitMiddlewareDeps;

/**
 * The single demo endpoint, mounted under /api.
 */
export function createApiRouter(deps: Deps): Router {
  const router = Router();

  const route = '/api/test';
  router.get('/test', rateLimitMiddleware(deps, route), (req, res) => {
    res.json({ ok: true, route, userId: req.user?.id });
  });
  return router;
}
