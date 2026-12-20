import { Router } from 'express';
import { signToken } from '../middleware/authentication.middleware';
import { HttpError } from '../middleware/error.middleware';

/**
 * DEMO ONLY: mints a token for any user id so load tests can run without an identity
 * provider. Only mounted when ENABLE_DEV_TOKEN_ENDPOINT=true (refused in production).
 */
export function createDevAuthRouter(jwtSecret: string): Router {
  const router = Router();
  router.get('/token', (req, res, next) => {
    const userId = req.query.userId;
    if (typeof userId !== 'string' || !/^[A-Za-z0-9_.@-]{1,64}$/.test(userId)) {
      return next(new HttpError(400, 'bad_request', 'userId query parameter required ([A-Za-z0-9_.@-]{1,64})'));
    }
    res.json({ token: signToken(userId, jwtSecret) });
  });
  return router;
}
