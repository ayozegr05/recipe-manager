import { Router } from 'express';
import { updateUserRequestSchema } from '@recipe-manager/shared';
import { AppError, RequestExpiredError } from '../../core/errors';
import { requireAuth } from '../../core/middleware/requireAuth';
import { noStore } from '../../core/middleware/noStore';
import { validateBody } from '../../core/middleware/validate';
import { User, toPublicUser } from './user.model';

/**
 * /api/v1/users/me — Phase 3B. requireAuth performs live session+user
 * checks; profile payloads are account-sensitive → never cached.
 */
export const usersRouter = Router();
usersRouter.use(noStore);

usersRouter.get('/me', requireAuth, async (req, res) => {
  const user = await User.findById(req.auth!.userId);
  if (!user) throw new AppError(404, 'NOT_FOUND', 'User not found');
  res.json({ user: toPublicUser(user) });
});

usersRouter.patch('/me', requireAuth, validateBody(updateUserRequestSchema), async (req, res) => {
  const user = await User.findById(req.auth!.userId);
  if (!user) throw new AppError(404, 'NOT_FOUND', 'User not found');
  const { displayName, avatarUrl, locale } = req.body;
  if (displayName !== undefined) user.displayName = displayName;
  if (avatarUrl !== undefined) user.avatarUrl = avatarUrl;
  if (locale !== undefined) user.locale = locale;
  // Liveness gate immediately before the mutation — the awaited read
  // above may have outlived the request's processing deadline.
  const alive =
    res.locals.responseTimedOut !== true && req.aborted !== true && !req.socket.destroyed;
  if (!alive) throw new RequestExpiredError();
  await user.save();
  res.json({ user: toPublicUser(user) });
});
