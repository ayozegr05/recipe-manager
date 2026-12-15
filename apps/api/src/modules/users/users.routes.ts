import { Router } from 'express';
import { updateUserRequestSchema } from '@recipe-manager/shared';
import { AppError } from '../../core/errors';
import { requireAuth } from '../../core/middleware/requireAuth';
import { validateBody } from '../../core/middleware/validate';
import { User, toPublicUser } from './user.model';

/** /api/v1/users/me — Phase 3B. requireAuth performs live session+user checks. */
export const usersRouter = Router();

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
  await user.save();
  res.json({ user: toPublicUser(user) });
});
