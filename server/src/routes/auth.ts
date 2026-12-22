import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';
import { db } from '../db/index.js';
import { users } from '../db/schema.js';
import { and, eq, isNull, or, sql } from 'drizzle-orm';
import { validateGamertagFull, assignGamertagSuffix } from '../gamertag.js';
import { normalizeGamertag, ErrorResponseSchema } from '@phalanxduel/shared';
import { traceDbQuery, traceDbTransaction } from '../db/observability.js';
import { httpTraceContext, traceHttpHandler } from '../tracing.js';
import { startPanoramicAuthPair } from '../observability/panoramic.js';
import { registerAuthKeyRoutes } from './auth-keys.js';
import { toJsonSchema } from '../utils/openapi.js';
import { sendPasswordResetEmail, sendWelcomeEmail } from '../utils/mailer.js';
import { UserRepository, type PreferenceUpdate } from '../db/user-repo.js';
import { ContentFilterService } from '../content-filter.js';
import { ModerationService } from '../services/moderation-service.js';
import { isDemoEmailVerificationBypassed } from '../demo-mode.js';

const userRepo = new UserRepository();

const RegisterSchema = z.object({
  gamertag: z.string().min(3).max(20),
  email: z.email().optional().or(z.literal('')),
  password: z.string().min(8),
});

const LoginSchema = z
  .object({
    identifier: z.string().min(1).optional(),
    email: z.email().optional(),
    password: z.string(),
  })
  .refine((d) => Boolean(d.identifier ?? d.email), {
    message: 'Identifier or email is required',
  });

const RecoverWithCodeSchema = z.object({
  identifier: z.string().min(1),
  recoveryCode: z.string().min(4),
  newPassword: z.string().min(8),
});

const RegenerateRecoveryCodesSchema = z.object({
  password: z.string(),
});

const ChangeGamertagSchema = z.object({
  gamertag: z.string().min(3).max(20),
});

const ChangeEmailSchema = z.object({
  newEmail: z.email(),
  password: z.string(),
});

const ChangePasswordSchema = z.object({
  currentPassword: z.string(),
  newPassword: z.string().min(8),
});

const PreferencesSchema = z.object({
  emailNotifications: z.boolean().optional(),
  reminderNotifications: z.boolean().optional(),
  marketingConsent: z.boolean().optional(),
  legalConsentVersion: z.string().optional(),
});

const DeleteAccountSchema = z.object({
  password: z.string(),
});

const ForgotPasswordSchema = z.object({
  email: z.string().email(),
});

const ResetPasswordSchema = z.object({
  token: z.string(),
  newPassword: z.string().min(8),
});

async function assignSuffixInTransaction(
  tx: Parameters<Parameters<NonNullable<typeof db>['transaction']>[0]>[0],
  normalized: string,
) {
  const [info] = await traceDbQuery(
    'db.users.select_suffix_window',
    {
      attributes: {
        'gamertag.normalized': normalized,
      },
      operation: 'SELECT',
      table: 'users',
    },
    () =>
      tx
        .select({
          maxSuffix: sql<number | null>`MAX(${users.suffix})`,
          count: sql<number>`COUNT(*)::int`,
        })
        .from(users)
        .where(eq(users.gamertagNormalized, normalized)),
  );

  const existingInfo =
    info && info.count > 0 ? { maxSuffix: info.maxSuffix, count: info.count } : null;
  const { newSuffix, updateExisting } = assignGamertagSuffix(existingInfo);

  if (updateExisting !== null) {
    await traceDbQuery(
      'db.users.update_suffix',
      {
        attributes: {
          'gamertag.normalized': normalized,
        },
        operation: 'UPDATE',
        table: 'users',
      },
      () =>
        tx
          .update(users)
          .set({ suffix: updateExisting })
          .where(eq(users.gamertagNormalized, normalized)),
    );
  }

  return newSuffix;
}

function clientIp(request: { ip: string; headers: Record<string, string | string[] | undefined> }) {
  const forwarded = request.headers['x-forwarded-for'];
  const first = Array.isArray(forwarded) ? forwarded[0] : forwarded;
  return first?.split(',')[0]?.trim() ?? request.ip;
}

async function resolveUserByIdentifier(
  database: NonNullable<typeof db>,
  rawIdentifier: string,
): Promise<{ user: typeof users.$inferSelect | null; ambiguous: boolean }> {
  const identifier = rawIdentifier.trim();
  if (!identifier) return { user: null, ambiguous: false };

  if (identifier.includes('@')) {
    const [user] = await traceDbQuery(
      'db.users.select_by_email',
      { operation: 'SELECT', table: 'users' },
      () => database.select().from(users).where(eq(users.email, identifier)).limit(1),
    );
    return { user: user ?? null, ambiguous: false };
  }

  const handleMatch = /^(.+)#(\d+)$/.exec(identifier);
  if (handleMatch) {
    const base = handleMatch[1]!.trim();
    const suffixNum = Number(handleMatch[2]);
    const normalized = normalizeGamertag(base);
    const suffixFilter =
      suffixNum === 0 ? or(eq(users.suffix, 0), isNull(users.suffix)) : eq(users.suffix, suffixNum);
    const [user] = await traceDbQuery(
      'db.users.select_by_handle',
      { operation: 'SELECT', table: 'users' },
      () =>
        database
          .select()
          .from(users)
          .where(and(eq(users.gamertagNormalized, normalized), suffixFilter))
          .limit(1),
    );
    return { user: user ?? null, ambiguous: false };
  }

  const normalized = normalizeGamertag(identifier);
  const matches = await traceDbQuery(
    'db.users.select_by_gamertag_normalized',
    { operation: 'SELECT', table: 'users' },
    () => database.select().from(users).where(eq(users.gamertagNormalized, normalized)).limit(2),
  );
  if (matches.length > 1) {
    return { user: null, ambiguous: true };
  }
  return { user: matches[0] ?? null, ambiguous: false };
}

export function registerAuthRoutes(fastify: FastifyInstance) {
  const UserSchema = z.object({
    id: z.uuid(),
    gamertag: z.string(),
    suffix: z.number().int().min(0).max(9999).nullable(),
    email: z.email().nullable(),
    elo: z.number().int(),
    emailVerifiedAt: z.string().nullable().optional(),
    emailNotifications: z.boolean(),
    reminderNotifications: z.boolean(),
    marketingConsentAt: z.string().nullable().optional(),
  });

  const AuthResponseSchema = z.object({
    token: z.string(),
    user: UserSchema,
    recoveryCodes: z.array(z.string()).optional(),
  });

  fastify.post(
    '/api/auth/register',
    {
      schema: {
        tags: ['auth'],
        summary: 'Register a new user',
        body: toJsonSchema(RegisterSchema),
        response: {
          200: toJsonSchema(AuthResponseSchema),
          400: toJsonSchema(ErrorResponseSchema),
          409: toJsonSchema(ErrorResponseSchema),
          503: toJsonSchema(ErrorResponseSchema),
        },
      },
    },
    async (request, reply) => {
      return await traceHttpHandler('auth.register', httpTraceContext(request, reply), async () => {
        const pv = startPanoramicAuthPair({
          workflowId: 'auth.enroll',
          prefix: 'enr',
          ingressNodeId: 'auth.enroll.ingress',
          egressNodeId: 'auth.enroll.egress',
          authMethod: 'password',
          label: 'register requested (email-optional handle)',
          source: 'server/src/routes/auth.ts:register',
        });
        const database = db;
        if (!database) {
          pv.exception(
            'intersection.database_unavailable',
            'DATABASE_UNAVAILABLE',
            'register interrupted (DATABASE_UNAVAILABLE)',
          );
          return await reply
            .status(503)
            .send({ error: 'Database not available', code: 'DATABASE_UNAVAILABLE' });
        }

        const result = RegisterSchema.safeParse(request.body);
        if (!result.success) {
          pv.exception(
            'intersection.validation_error',
            'INVALID_INPUT',
            'register interrupted (INVALID_INPUT)',
          );
          return reply.status(400).send({
            error: 'Invalid input',
            code: 'INVALID_INPUT',
            details: z.formatError(result.error),
          });
        }

        const { gamertag, email, password } = result.data;
        const cleanEmail = email && email.trim() !== '' ? email.trim() : null;

        // Content filtering for gamertag
        const filter = ContentFilterService.getInstance();
        if (filter.isFlagged(gamertag)) {
          // Log violation and notify support
          const moderationService = new ModerationService();
          await moderationService.handleViolation(cleanEmail ?? gamertag, gamertag, 'gamertag');
          pv.exception(
            'intersection.content_flagged',
            'CONTENT_FLAGGED',
            'register interrupted (CONTENT_FLAGGED)',
          );
          return await reply.status(400).send({
            error: 'This gamertag contains inappropriate content and cannot be registered.',
            code: 'CONTENT_FLAGGED',
          });
        }

        const validationError = validateGamertagFull(gamertag);
        if (validationError) {
          pv.exception(
            'intersection.invalid_gamertag',
            'INVALID_GAMERTAG',
            'register interrupted (INVALID_GAMERTAG)',
          );
          return await reply.status(400).send({ error: validationError, code: 'INVALID_GAMERTAG' });
        }

        const normalized = normalizeGamertag(gamertag);

        if (cleanEmail) {
          const existingEmail = await traceDbQuery(
            'db.users.select_by_email',
            {
              operation: 'SELECT',
              table: 'users',
            },
            () => database.select().from(users).where(eq(users.email, cleanEmail)).limit(1),
          );
          if (existingEmail.length > 0) {
            pv.exception(
              'intersection.duplicate_email',
              'EMAIL_ALREADY_REGISTERED',
              'register interrupted (EMAIL_ALREADY_REGISTERED)',
            );
            return await reply
              .status(409)
              .send({ error: 'Email already registered', code: 'EMAIL_ALREADY_REGISTERED' });
          }
        }

        const passwordHash = await bcrypt.hash(password, 12);

        const { user, recoveryCodes } = await traceDbTransaction(
          'db.users.register_transaction',
          () =>
            database.transaction(async (tx) => {
              const suffix = await assignSuffixInTransaction(tx, normalized);

              const [inserted] = await traceDbQuery(
                'db.users.insert',
                {
                  operation: 'INSERT',
                  table: 'users',
                },
                () =>
                  tx
                    .insert(users)
                    .values({
                      gamertag,
                      gamertagNormalized: normalized,
                      suffix,
                      email: cleanEmail,
                      passwordHash,
                      emailVerifiedAt:
                        cleanEmail && isDemoEmailVerificationBypassed() ? new Date() : null,
                    })
                    .returning({
                      id: users.id,
                      gamertag: users.gamertag,
                      suffix: users.suffix,
                      email: users.email,
                      elo: users.elo,
                      emailVerifiedAt: users.emailVerifiedAt,
                    }),
              );

              if (!inserted) throw new Error('User insert returned no rows');
              const generatedCodes = await userRepo.createRecoveryCodesInTx(tx, inserted.id);
              return { user: inserted, recoveryCodes: generatedCodes };
            }),
        );

        if (cleanEmail && !isDemoEmailVerificationBypassed()) {
          sendWelcomeEmail(cleanEmail, gamertag).catch((err: unknown) => {
            console.error('[Mailer] Async welcome email failed:', err);
          });
        }

        const token = fastify.jwt.sign({
          id: user.id,
          gamertag: user.gamertag,
          suffix: user.suffix,
        });
        reply.setCookie('phalanx_refresh', token, {
          httpOnly: true,
          secure: process.env.NODE_ENV === 'production',
          sameSite: 'strict',
          path: '/',
          maxAge: 7 * 24 * 60 * 60,
        });
        pv.egress(
          cleanEmail
            ? 'account enrolled (optional email) + 8 recovery codes issued'
            : 'email-less account enrolled + 8 recovery codes issued',
        );
        return {
          token,
          user: {
            ...user,
            emailVerifiedAt: user.emailVerifiedAt?.toISOString() ?? null,
            emailNotifications: true,
            reminderNotifications: true,
            marketingConsentAt: null,
          },
          recoveryCodes,
        };
      });
    },
  );

  fastify.post(
    '/api/auth/login',
    {
      config: {
        rateLimit: {
          max: 10,
          timeWindow: '15 minutes',
          keyGenerator: (req) => clientIp(req),
        },
      },
      schema: {
        tags: ['auth'],
        summary: 'Login with email and password',
        body: toJsonSchema(LoginSchema),
        response: {
          200: toJsonSchema(AuthResponseSchema),
          400: toJsonSchema(ErrorResponseSchema),
          401: toJsonSchema(ErrorResponseSchema),
          403: toJsonSchema(ErrorResponseSchema),
          409: toJsonSchema(ErrorResponseSchema),
          423: toJsonSchema(ErrorResponseSchema),
          503: toJsonSchema(ErrorResponseSchema),
        },
      },
    },
    async (request, reply) => {
      return await traceHttpHandler('auth.login', httpTraceContext(request, reply), async () => {
        const pv = startPanoramicAuthPair({
          workflowId: 'auth.authenticate',
          prefix: 'auth',
          ingressNodeId: 'auth.login.ingress',
          egressNodeId: 'auth.login.egress',
          authMethod: 'password',
          label: 'login requested (handle or legacy email)',
          source: 'server/src/routes/auth.ts:login',
        });
        const database = db;
        if (!database) {
          pv.exception(
            'intersection.database_unavailable',
            'DATABASE_UNAVAILABLE',
            'login interrupted (DATABASE_UNAVAILABLE)',
          );
          return await reply
            .status(503)
            .send({ error: 'Database not available', code: 'DATABASE_UNAVAILABLE' });
        }

        const result = LoginSchema.safeParse(request.body);
        if (!result.success) {
          pv.exception(
            'intersection.validation_error',
            'INVALID_INPUT',
            'login interrupted (INVALID_INPUT)',
          );
          return await reply.status(400).send({ error: 'Invalid input', code: 'INVALID_INPUT' });
        }

        const { identifier, email, password } = result.data;
        const resolved = await resolveUserByIdentifier(database, identifier ?? email ?? '');
        if (resolved.ambiguous) {
          pv.exception(
            'intersection.ambiguous_handle',
            'AMBIGUOUS_HANDLE',
            'login interrupted (AMBIGUOUS_HANDLE)',
          );
          return await reply.status(409).send({
            error:
              'Multiple accounts share this gamertag. Sign in with your full handle (e.g. Name#1) or email.',
            code: 'AMBIGUOUS_HANDLE',
          });
        }
        const user = resolved.user;
        if (!user) {
          pv.exception(
            'intersection.invalid_credentials',
            'INVALID_CREDENTIALS',
            'login interrupted (INVALID_CREDENTIALS)',
          );
          return await reply
            .status(401)
            .send({ error: 'Invalid credentials', code: 'INVALID_CREDENTIALS' });
        }

        if (user.isDisabled) {
          pv.exception(
            'intersection.account_disabled',
            'ACCOUNT_DISABLED',
            'login interrupted (ACCOUNT_DISABLED)',
          );
          return await reply.status(403).send({
            error: user.disabledReason || 'Your account has been disabled by moderation.',
            code: 'ACCOUNT_DISABLED',
          });
        }

        if (user.loginLockedUntil && user.loginLockedUntil > new Date()) {
          const retryAfterSec = Math.ceil((user.loginLockedUntil.getTime() - Date.now()) / 1000);
          void reply.header('Retry-After', String(retryAfterSec));
          pv.exception(
            'intersection.account_locked',
            'ACCOUNT_LOCKED',
            'login interrupted (ACCOUNT_LOCKED)',
          );
          return await reply.status(423).send({
            error: 'Account temporarily locked due to too many failed login attempts.',
            code: 'ACCOUNT_LOCKED',
          });
        }

        const valid = user.passwordHash ? await bcrypt.compare(password, user.passwordHash) : false;
        if (!valid) {
          await userRepo.recordLoginFailure(user.id, clientIp(request));
          pv.exception(
            'intersection.invalid_credentials',
            'INVALID_CREDENTIALS',
            'login interrupted (INVALID_CREDENTIALS)',
          );
          return await reply
            .status(401)
            .send({ error: 'Invalid credentials', code: 'INVALID_CREDENTIALS' });
        }

        await userRepo.clearLoginFailures(user.id);

        const token = fastify.jwt.sign({
          id: user.id,
          gamertag: user.gamertag,
          suffix: user.suffix,
          stamp: user.securityStamp,
        });
        reply.setCookie('phalanx_refresh', token, {
          httpOnly: true,
          secure: process.env.NODE_ENV === 'production',
          sameSite: 'strict',
          path: '/',
          maxAge: 7 * 24 * 60 * 60,
        });
        pv.egress('authenticated + session cookie & JWT issued');
        return {
          token,
          user: {
            id: user.id,
            gamertag: user.gamertag,
            suffix: user.suffix,
            email: user.email,
            elo: user.elo,
            emailVerifiedAt: user.emailVerifiedAt?.toISOString() ?? null,
            emailNotifications: user.emailNotifications,
            reminderNotifications: user.reminderNotifications,
            marketingConsentAt: user.marketingConsentAt?.toISOString() ?? null,
          },
        };
      });
    },
  );

  fastify.get(
    '/api/auth/me',
    {
      schema: {
        tags: ['auth'],
        summary: 'Get current user information',
        description: 'Returns the authenticated user object and a fresh token.',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        response: {
          200: toJsonSchema(AuthResponseSchema),
          401: toJsonSchema(ErrorResponseSchema),
          404: toJsonSchema(ErrorResponseSchema),
          503: toJsonSchema(ErrorResponseSchema),
        },
      },
    },
    async (request, reply) => {
      return await traceHttpHandler('auth.me', httpTraceContext(request, reply), async () => {
        const hasBearer = Boolean(request.headers.authorization?.startsWith('Bearer '));
        const pv = startPanoramicAuthPair({
          workflowId: 'auth.session_bind',
          prefix: 'sess',
          ingressNodeId: 'auth.session.ingress',
          egressNodeId: 'auth.session.egress',
          authMethod: hasBearer ? 'jwt_bearer' : 'session_cookie',
          label: hasBearer ? 'session restore (Bearer JWT)' : 'session restore (cookie)',
          source: 'server/src/routes/auth.ts:me',
        });
        try {
          let token = request.headers.authorization?.replace('Bearer ', '');
          token ??= request.cookies.phalanx_refresh;
          if (!token) {
            pv.exception(
              'intersection.unauthenticated',
              'UNAUTHORIZED',
              'session restore interrupted (no token)',
            );
            return await reply.status(401).send({ error: 'Unauthorized', code: 'UNAUTHORIZED' });
          }

          const payload = fastify.jwt.verify<{ id: string; stamp?: string }>(token);

          const database = db;
          if (!database) {
            pv.exception(
              'intersection.database_unavailable',
              'DATABASE_UNAVAILABLE',
              'session restore interrupted (DATABASE_UNAVAILABLE)',
            );
            return await reply
              .status(503)
              .send({ error: 'Database not available', code: 'DATABASE_UNAVAILABLE' });
          }

          const [user] = await traceDbQuery(
            'db.users.select_by_id',
            {
              operation: 'SELECT',
              table: 'users',
            },
            () => database.select().from(users).where(eq(users.id, payload.id)).limit(1),
          );
          if (!user) {
            pv.exception(
              'intersection.user_not_found',
              'USER_NOT_FOUND',
              'session restore interrupted (USER_NOT_FOUND)',
            );
            return await reply
              .status(404)
              .send({ error: 'User not found', code: 'USER_NOT_FOUND' });
          }

          // Reject tokens issued before a security stamp rotation (password change).
          if (user.securityStamp && payload.stamp !== user.securityStamp) {
            pv.exception(
              'intersection.security_stamp_mismatch',
              'SECURITY_STAMP_MISMATCH',
              'session rejected (security stamp rotated)',
            );
            return await reply.status(401).send({ error: 'Unauthorized', code: 'UNAUTHORIZED' });
          }

          const freshToken = fastify.jwt.sign({
            id: user.id,
            gamertag: user.gamertag,
            suffix: user.suffix,
            stamp: user.securityStamp,
          });

          pv.egress('session verified & fresh token issued');
          return {
            token: freshToken,
            user: {
              id: user.id,
              gamertag: user.gamertag,
              suffix: user.suffix,
              email: user.email,
              elo: user.elo,
              emailVerifiedAt: user.emailVerifiedAt?.toISOString() ?? null,
              emailNotifications: user.emailNotifications,
              reminderNotifications: user.reminderNotifications,
              marketingConsentAt: user.marketingConsentAt?.toISOString() ?? null,
            },
          };
        } catch {
          pv.exception(
            'intersection.token_invalid',
            'INVALID_TOKEN',
            'session restore interrupted (INVALID_TOKEN)',
          );
          return await reply.status(401).send({ error: 'Unauthorized', code: 'UNAUTHORIZED' });
        }
      });
    },
  );

  fastify.post(
    '/api/auth/gamertag',
    {
      schema: {
        tags: ['auth'],
        summary: 'Change gamertag',
        description:
          'Updates the authenticated user gamertag and assigns a new suffix. Limited to once every 7 days.',
        security: [{ bearerAuth: [] }],
        body: toJsonSchema(ChangeGamertagSchema),
        response: {
          200: toJsonSchema(AuthResponseSchema),
          400: toJsonSchema(ErrorResponseSchema),
          401: toJsonSchema(ErrorResponseSchema),
          404: toJsonSchema(ErrorResponseSchema),
          429: toJsonSchema(ErrorResponseSchema),
          503: toJsonSchema(ErrorResponseSchema),
        },
      },
    },
    async (request, reply) => {
      return await traceHttpHandler('auth.gamertag', httpTraceContext(request, reply), async () => {
        try {
          let token = request.headers.authorization?.replace('Bearer ', '');
          token ??= request.cookies.phalanx_refresh;
          if (!token) {
            return await reply.status(401).send({ error: 'Unauthorized', code: 'UNAUTHORIZED' });
          }

          const payload = fastify.jwt.verify<{ id: string }>(token);

          const database = db;
          if (!database)
            return await reply
              .status(503)
              .send({ error: 'Database not available', code: 'DATABASE_UNAVAILABLE' });

          const result = ChangeGamertagSchema.safeParse(request.body);
          if (!result.success) {
            return await reply.status(400).send({
              error: 'Invalid input',
              code: 'INVALID_INPUT',
              details: z.formatError(result.error),
            });
          }

          const { gamertag } = result.data;

          const validationError = validateGamertagFull(gamertag);
          if (validationError) {
            return await reply
              .status(400)
              .send({ error: validationError, code: 'INVALID_GAMERTAG' });
          }

          const normalized = normalizeGamertag(gamertag);

          const [currentUser] = await traceDbQuery(
            'db.users.select_by_id',
            {
              operation: 'SELECT',
              table: 'users',
            },
            () => database.select().from(users).where(eq(users.id, payload.id)).limit(1),
          );
          if (!currentUser) {
            return await reply
              .status(404)
              .send({ error: 'User not found', code: 'USER_NOT_FOUND' });
          }

          if (currentUser.gamertagChangedAt) {
            const cooldownMs = 7 * 24 * 60 * 60 * 1000;
            const elapsed = Date.now() - currentUser.gamertagChangedAt.getTime();
            if (elapsed < cooldownMs) {
              const remainingDays = Math.ceil((cooldownMs - elapsed) / (24 * 60 * 60 * 1000));
              return await reply.status(429).send({
                error: `Gamertag can only be changed every 7 days. Try again in ${remainingDays} day(s).`,
              });
            }
          }

          const user = await traceDbTransaction('db.users.change_gamertag_transaction', () =>
            database.transaction(async (tx) => {
              const suffix = await assignSuffixInTransaction(tx, normalized);

              const [updated] = await traceDbQuery(
                'db.users.update_gamertag',
                {
                  operation: 'UPDATE',
                  table: 'users',
                },
                () =>
                  tx
                    .update(users)
                    .set({
                      gamertag,
                      gamertagNormalized: normalized,
                      suffix,
                      gamertagChangedAt: new Date(),
                      updatedAt: new Date(),
                    })
                    .where(eq(users.id, payload.id))
                    .returning({
                      id: users.id,
                      gamertag: users.gamertag,
                      suffix: users.suffix,
                      email: users.email,
                      elo: users.elo,
                    }),
              );

              if (!updated) throw new Error('User update returned no rows');
              return updated;
            }),
          );

          await userRepo.appendAuditLog(
            payload.id,
            'gamertag_changed',
            { oldGamertag: currentUser.gamertag, newGamertag: gamertag },
            clientIp(request),
          );

          const freshToken = fastify.jwt.sign({
            id: user.id,
            gamertag: user.gamertag,
            suffix: user.suffix,
          });
          reply.setCookie('phalanx_refresh', freshToken, {
            httpOnly: true,
            secure: process.env.NODE_ENV === 'production',
            sameSite: 'lax',
            path: '/',
            maxAge: 7 * 24 * 60 * 60,
          });

          return { token: freshToken, user };
        } catch {
          return await reply.status(401).send({ error: 'Unauthorized', code: 'UNAUTHORIZED' });
        }
      });
    },
  );

  const AVATAR_ICONS = [
    'sword',
    'shield',
    'crown',
    'dragon',
    'skull',
    'flame',
    'star',
    'bolt',
    'gem',
    'heart',
  ] as const;

  const ProfileUpdateSchema = z.object({
    favoriteSuit: z.enum(['spades', 'hearts', 'diamonds', 'clubs']).optional(),
    tagline: z.string().max(140).optional(),
    avatarIcon: z.enum(AVATAR_ICONS).optional(),
    emailNotifications: z.boolean().optional(),
  });

  fastify.post(
    '/api/auth/profile',
    {
      schema: {
        tags: ['auth'],
        summary: 'Update user profile',
        description: 'Updates profile metadata such as favorite suit, tagline, and avatar icon.',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        body: toJsonSchema(ProfileUpdateSchema),
        response: {
          200: toJsonSchema(
            z.object({
              user: UserSchema.extend({
                favoriteSuit: z.enum(['spades', 'hearts', 'diamonds', 'clubs']).nullable(),
                tagline: z.string().nullable(),
                avatarIcon: z.enum(AVATAR_ICONS).nullable(),
                emailNotifications: z.boolean(),
              }),
            }),
          ),
          400: toJsonSchema(ErrorResponseSchema),
          401: toJsonSchema(ErrorResponseSchema),
          404: toJsonSchema(ErrorResponseSchema),
          503: toJsonSchema(ErrorResponseSchema),
        },
      },
    },
    async (request, reply) => {
      return await traceHttpHandler('auth.profile', httpTraceContext(request, reply), async () => {
        const database = db;
        if (!database)
          return await reply
            .status(503)
            .send({ error: 'Database not available', code: 'DATABASE_UNAVAILABLE' });

        let token = request.headers.authorization?.replace('Bearer ', '');
        token ??= request.cookies.phalanx_refresh;
        if (!token)
          return await reply.status(401).send({ error: 'Unauthorized', code: 'UNAUTHORIZED' });

        let payload: { id: string };
        try {
          payload = fastify.jwt.verify<{ id: string }>(token);
        } catch {
          return await reply.status(401).send({ error: 'Unauthorized', code: 'UNAUTHORIZED' });
        }

        const result = ProfileUpdateSchema.safeParse(request.body);
        if (!result.success) {
          return reply.status(400).send({
            error: 'Invalid input',
            code: 'INVALID_INPUT',
            details: z.formatError(result.error),
          });
        }

        const updates: Record<string, unknown> = { updatedAt: new Date() };
        if (result.data.favoriteSuit !== undefined) {
          updates.favoriteSuit = result.data.favoriteSuit;
        }
        if (result.data.tagline !== undefined) updates.tagline = result.data.tagline;
        if (result.data.avatarIcon !== undefined) updates.avatarIcon = result.data.avatarIcon;
        if (result.data.emailNotifications !== undefined)
          updates.emailNotifications = result.data.emailNotifications;

        const [updated] = await traceDbQuery(
          'db.users.update_profile',
          {
            operation: 'UPDATE',
            table: 'users',
          },
          () =>
            database.update(users).set(updates).where(eq(users.id, payload.id)).returning({
              id: users.id,
              gamertag: users.gamertag,
              suffix: users.suffix,
              email: users.email,
              elo: users.elo,
              favoriteSuit: users.favoriteSuit,
              tagline: users.tagline,
              avatarIcon: users.avatarIcon,
              emailNotifications: users.emailNotifications,
            }),
        );

        if (!updated)
          return await reply.status(404).send({ error: 'User not found', code: 'USER_NOT_FOUND' });
        return { user: updated };
      });
    },
  );

  fastify.post(
    '/api/auth/logout',
    {
      schema: {
        tags: ['auth'],
        summary: 'Logout',
        description: 'Clears the authentication cookies.',
        security: [{ cookieAuth: [] }],
        response: {
          200: toJsonSchema(z.object({ ok: z.boolean() })),
        },
      },
    },
    async (_request, reply) => {
      const pv = startPanoramicAuthPair({
        workflowId: 'auth.session_bind',
        prefix: 'sess',
        ingressNodeId: 'auth.session.ingress',
        egressNodeId: 'auth.session.egress',
        authMethod: 'session_cookie',
        label: 'logout requested',
        source: 'server/src/routes/auth.ts:logout',
      });
      reply.clearCookie('phalanx_refresh', { path: '/' });
      pv.egress('session cookie cleared');
      return { ok: true };
    },
  );

  fastify.post(
    '/api/auth/verify-email',
    {
      schema: {
        tags: ['auth'],
        summary: 'Verify user email',
        description: 'Marks the current user email as verified.',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        response: {
          200: toJsonSchema(z.object({ ok: z.boolean() })),
          401: toJsonSchema(ErrorResponseSchema),
        },
      },
    },
    async (request, reply) => {
      return await traceHttpHandler(
        'auth.verify-email',
        httpTraceContext(request, reply),
        async () => {
          try {
            let token = request.headers.authorization?.replace('Bearer ', '');
            token ??= request.cookies.phalanx_refresh;
            if (!token)
              return reply.status(401).send({ error: 'Unauthorized', code: 'UNAUTHORIZED' });

            const payload = fastify.jwt.verify<{ id: string }>(token);
            await userRepo.verifyEmail(payload.id);
            return { ok: true };
          } catch {
            return reply.status(401).send({ error: 'Unauthorized', code: 'UNAUTHORIZED' });
          }
        },
      );
    },
  );

  fastify.patch(
    '/api/auth/email',
    {
      schema: {
        tags: ['auth'],
        summary: 'Change user email',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        body: toJsonSchema(ChangeEmailSchema),
        response: {
          200: toJsonSchema(z.object({ ok: z.boolean() })),
          400: toJsonSchema(ErrorResponseSchema),
          401: toJsonSchema(ErrorResponseSchema),
          404: toJsonSchema(ErrorResponseSchema),
          409: toJsonSchema(ErrorResponseSchema),
          503: toJsonSchema(ErrorResponseSchema),
        },
      },
    },
    async (request, reply) => {
      return await traceHttpHandler(
        'auth.change-email',
        httpTraceContext(request, reply),
        async () => {
          try {
            const database = db;
            if (!database)
              return reply
                .status(503)
                .send({ error: 'Database not available', code: 'DATABASE_UNAVAILABLE' });

            let token = request.headers.authorization?.replace('Bearer ', '');
            token ??= request.cookies.phalanx_refresh;
            if (!token)
              return reply.status(401).send({ error: 'Unauthorized', code: 'UNAUTHORIZED' });

            const payload = fastify.jwt.verify<{ id: string }>(token);
            const result = ChangeEmailSchema.safeParse(request.body);
            if (!result.success)
              return reply.status(400).send({ error: 'Invalid input', code: 'INVALID_INPUT' });

            const { newEmail, password } = result.data;

            const [user] = await database
              .select()
              .from(users)
              .where(eq(users.id, payload.id))
              .limit(1);
            if (!user)
              return reply.status(404).send({ error: 'User not found', code: 'USER_NOT_FOUND' });

            const valid = user.passwordHash
              ? await bcrypt.compare(password, user.passwordHash)
              : false;
            if (!valid)
              return reply
                .status(401)
                .send({ error: 'Invalid password', code: 'INVALID_CREDENTIALS' });

            const [existing] = await database
              .select()
              .from(users)
              .where(eq(users.email, newEmail))
              .limit(1);
            if (existing)
              return reply
                .status(409)
                .send({ error: 'Email already registered', code: 'EMAIL_ALREADY_REGISTERED' });

            await database
              .update(users)
              .set({
                email: newEmail,
                emailVerifiedAt: null,
                updatedAt: new Date(),
              })
              .where(eq(users.id, payload.id));

            await userRepo.appendAuditLog(
              payload.id,
              'email_changed',
              { newEmail },
              clientIp(request),
            );

            return { ok: true };
          } catch {
            return reply.status(401).send({ error: 'Unauthorized', code: 'UNAUTHORIZED' });
          }
        },
      );
    },
  );

  fastify.patch(
    '/api/auth/password',
    {
      schema: {
        tags: ['auth'],
        summary: 'Change password (authenticated)',
        description:
          'Changes the password for an authenticated user. Rotates the security stamp, invalidating all other sessions.',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        body: toJsonSchema(ChangePasswordSchema),
        response: {
          200: toJsonSchema(z.object({ ok: z.boolean() })),
          400: toJsonSchema(ErrorResponseSchema),
          401: toJsonSchema(ErrorResponseSchema),
          404: toJsonSchema(ErrorResponseSchema),
          503: toJsonSchema(ErrorResponseSchema),
        },
      },
    },
    async (request, reply) => {
      return await traceHttpHandler(
        'auth.change-password',
        httpTraceContext(request, reply),
        async () => {
          try {
            const database = db;
            if (!database)
              return reply
                .status(503)
                .send({ error: 'Database not available', code: 'DATABASE_UNAVAILABLE' });

            let token = request.headers.authorization?.replace('Bearer ', '');
            token ??= request.cookies.phalanx_refresh;
            if (!token)
              return reply.status(401).send({ error: 'Unauthorized', code: 'UNAUTHORIZED' });

            const payload = fastify.jwt.verify<{ id: string }>(token);
            const result = ChangePasswordSchema.safeParse(request.body);
            if (!result.success)
              return reply.status(400).send({ error: 'Invalid input', code: 'INVALID_INPUT' });

            const { currentPassword, newPassword } = result.data;

            const [user] = await database
              .select()
              .from(users)
              .where(eq(users.id, payload.id))
              .limit(1);
            if (!user)
              return reply.status(404).send({ error: 'User not found', code: 'USER_NOT_FOUND' });

            const valid = user.passwordHash
              ? await bcrypt.compare(currentPassword, user.passwordHash)
              : false;
            if (!valid)
              return reply
                .status(401)
                .send({ error: 'Invalid password', code: 'INVALID_CREDENTIALS' });

            const passwordHash = await bcrypt.hash(newPassword, 12);
            await database
              .update(users)
              .set({ passwordHash, updatedAt: new Date() })
              .where(eq(users.id, payload.id));

            await userRepo.rotateSecurityStamp(payload.id);
            await userRepo.appendAuditLog(payload.id, 'password_changed', {}, clientIp(request));

            return { ok: true };
          } catch {
            return reply.status(401).send({ error: 'Unauthorized', code: 'UNAUTHORIZED' });
          }
        },
      );
    },
  );

  fastify.patch(
    '/api/auth/preferences',
    {
      schema: {
        tags: ['auth'],
        summary: 'Update contact preferences',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        body: toJsonSchema(PreferencesSchema),
        response: {
          200: toJsonSchema(z.object({ ok: z.boolean() })),
          400: toJsonSchema(ErrorResponseSchema),
          401: toJsonSchema(ErrorResponseSchema),
        },
      },
    },
    async (request, reply) => {
      return await traceHttpHandler(
        'auth.preferences',
        httpTraceContext(request, reply),
        async () => {
          try {
            let token = request.headers.authorization?.replace('Bearer ', '');
            token ??= request.cookies.phalanx_refresh;
            if (!token)
              return reply.status(401).send({ error: 'Unauthorized', code: 'UNAUTHORIZED' });

            const payload = fastify.jwt.verify<{ id: string }>(token);
            const result = PreferencesSchema.safeParse(request.body);
            if (!result.success)
              return reply.status(400).send({ error: 'Invalid input', code: 'INVALID_INPUT' });

            const updates: PreferenceUpdate = {};
            if (result.data.emailNotifications !== undefined)
              updates.emailNotifications = result.data.emailNotifications;
            if (result.data.reminderNotifications !== undefined)
              updates.reminderNotifications = result.data.reminderNotifications;
            if (result.data.marketingConsent !== undefined) {
              updates.marketingConsentAt = result.data.marketingConsent ? new Date() : null;
            }
            if (result.data.legalConsentVersion !== undefined)
              updates.legalConsentVersion = result.data.legalConsentVersion;

            await userRepo.updatePreferences(payload.id, updates);
            return { ok: true };
          } catch {
            return reply.status(401).send({ error: 'Unauthorized', code: 'UNAUTHORIZED' });
          }
        },
      );
    },
  );

  fastify.delete(
    '/api/auth/account',
    {
      schema: {
        tags: ['auth'],
        summary: 'The Purge: Permanently delete account',
        description: 'Permanently deletes the user identity and anonymizes all gameplay history.',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        body: toJsonSchema(DeleteAccountSchema),
        response: {
          200: toJsonSchema(z.object({ ok: z.boolean() })),
          400: toJsonSchema(ErrorResponseSchema),
          401: toJsonSchema(ErrorResponseSchema),
          404: toJsonSchema(ErrorResponseSchema),
          503: toJsonSchema(ErrorResponseSchema),
        },
      },
    },
    async (request, reply) => {
      return await traceHttpHandler('auth.purge', httpTraceContext(request, reply), async () => {
        try {
          const database = db;
          if (!database)
            return reply
              .status(503)
              .send({ error: 'Database not available', code: 'DATABASE_UNAVAILABLE' });

          let token = request.headers.authorization?.replace('Bearer ', '');
          token ??= request.cookies.phalanx_refresh;
          if (!token)
            return reply.status(401).send({ error: 'Unauthorized', code: 'UNAUTHORIZED' });

          const payload = fastify.jwt.verify<{ id: string }>(token);
          const result = DeleteAccountSchema.safeParse(request.body);
          if (!result.success)
            return reply.status(400).send({ error: 'Invalid input', code: 'INVALID_INPUT' });

          const { password } = result.data;

          const [user] = await database
            .select()
            .from(users)
            .where(eq(users.id, payload.id))
            .limit(1);
          if (!user)
            return reply.status(404).send({ error: 'User not found', code: 'USER_NOT_FOUND' });

          const valid = user.passwordHash
            ? await bcrypt.compare(password, user.passwordHash)
            : false;
          if (!valid)
            return reply
              .status(401)
              .send({ error: 'Invalid password', code: 'INVALID_CREDENTIALS' });

          await userRepo.purgeUser(payload.id);
          reply.clearCookie('phalanx_refresh', { path: '/' });
          return { ok: true };
        } catch {
          return await reply.status(401).send({ error: 'Unauthorized', code: 'UNAUTHORIZED' });
        }
      });
    },
  );

  fastify.post(
    '/api/auth/forgot-password',
    {
      config: {
        rateLimit: {
          max: 3,
          timeWindow: '1 hour',
          keyGenerator: (req) => clientIp(req),
        },
      },
      schema: {
        tags: ['auth'],
        summary: 'Request a password reset email',
        body: toJsonSchema(ForgotPasswordSchema),
        response: {
          200: toJsonSchema(z.object({ ok: z.boolean() })),
          400: toJsonSchema(ErrorResponseSchema),
          503: toJsonSchema(ErrorResponseSchema),
        },
      },
    },
    async (request, reply) => {
      return await traceHttpHandler(
        'auth.forgot-password',
        httpTraceContext(request, reply),
        async () => {
          const database = db;
          if (!database)
            return await reply
              .status(503)
              .send({ error: 'Database not available', code: 'DATABASE_UNAVAILABLE' });

          const result = ForgotPasswordSchema.safeParse(request.body);
          if (!result.success)
            return reply.status(400).send({ error: 'Invalid input', code: 'INVALID_INPUT' });

          const { email } = result.data;
          const [user] = await database.select().from(users).where(eq(users.email, email)).limit(1);

          if (!user) return { ok: true };

          const token = await userRepo.createPasswordResetToken(user.id);
          if (token) {
            sendPasswordResetEmail(email, token).catch((err: unknown) => {
              console.error('Failed to send async password reset email:', err);
            });
          }

          return { ok: true };
        },
      );
    },
  );

  fastify.post(
    '/api/auth/reset-password',
    {
      schema: {
        tags: ['auth'],
        summary: 'Reset password using token',
        body: toJsonSchema(ResetPasswordSchema),
        response: {
          200: toJsonSchema(z.object({ ok: z.boolean() })),
          400: toJsonSchema(ErrorResponseSchema),
          401: toJsonSchema(ErrorResponseSchema),
          503: toJsonSchema(ErrorResponseSchema),
        },
      },
    },
    async (request, reply) => {
      return await traceHttpHandler(
        'auth.reset-password',
        httpTraceContext(request, reply),
        async () => {
          const database = db;
          if (!database)
            return await reply
              .status(503)
              .send({ error: 'Database not available', code: 'DATABASE_UNAVAILABLE' });

          const result = ResetPasswordSchema.safeParse(request.body);
          if (!result.success)
            return reply.status(400).send({ error: 'Invalid input', code: 'INVALID_INPUT' });

          const { token, newPassword } = result.data;

          const userId = await userRepo.consumePasswordResetToken(token);
          if (!userId) {
            return reply
              .status(401)
              .send({ error: 'Invalid or expired token', code: 'INVALID_TOKEN' });
          }

          const passwordHash = await bcrypt.hash(newPassword, 12);
          await database
            .update(users)
            .set({ passwordHash, updatedAt: new Date() })
            .where(eq(users.id, userId));

          await userRepo.rotateSecurityStamp(userId);
          await userRepo.appendAuditLog(userId, 'password_changed', { via: 'reset' });

          return { ok: true };
        },
      );
    },
  );

  fastify.post(
    '/api/auth/recover',
    {
      config: {
        rateLimit: {
          max: 10,
          timeWindow: '15 minutes',
          keyGenerator: (req) => clientIp(req),
        },
      },
      schema: {
        tags: ['auth'],
        summary: 'Reset password using a single-use recovery code',
        body: toJsonSchema(RecoverWithCodeSchema),
        response: {
          200: toJsonSchema(z.object({ ok: z.boolean() })),
          400: toJsonSchema(ErrorResponseSchema),
          401: toJsonSchema(ErrorResponseSchema),
          409: toJsonSchema(ErrorResponseSchema),
          503: toJsonSchema(ErrorResponseSchema),
        },
      },
    },
    async (request, reply) => {
      return await traceHttpHandler('auth.recover', httpTraceContext(request, reply), async () => {
        const pv = startPanoramicAuthPair({
          workflowId: 'auth.recover',
          prefix: 'rec',
          ingressNodeId: 'auth.recover.ingress',
          egressNodeId: 'auth.recover.egress',
          authMethod: 'recovery_code',
          label: 'password recovery requested (single-use code)',
          source: 'server/src/routes/auth.ts:recover',
        });
        const database = db;
        if (!database) {
          pv.exception(
            'intersection.database_unavailable',
            'DATABASE_UNAVAILABLE',
            'recover interrupted (DATABASE_UNAVAILABLE)',
          );
          return await reply
            .status(503)
            .send({ error: 'Database not available', code: 'DATABASE_UNAVAILABLE' });
        }

        const result = RecoverWithCodeSchema.safeParse(request.body);
        if (!result.success) {
          pv.exception(
            'intersection.validation_error',
            'INVALID_INPUT',
            'recover interrupted (INVALID_INPUT)',
          );
          return await reply.status(400).send({ error: 'Invalid input', code: 'INVALID_INPUT' });
        }

        const { identifier, recoveryCode, newPassword } = result.data;
        const resolved = await resolveUserByIdentifier(database, identifier);
        if (resolved.ambiguous) {
          pv.exception(
            'intersection.ambiguous_handle',
            'AMBIGUOUS_HANDLE',
            'recover interrupted (AMBIGUOUS_HANDLE)',
          );
          return await reply.status(409).send({
            error:
              'Multiple accounts share this gamertag. Enter your full handle (e.g. Name#1) or email.',
            code: 'AMBIGUOUS_HANDLE',
          });
        }
        const user = resolved.user;
        if (!user) {
          pv.exception(
            'intersection.recovery_code_invalid',
            'INVALID_RECOVERY_CODE',
            'recover interrupted (INVALID_RECOVERY_CODE)',
          );
          return await reply
            .status(401)
            .send({ error: 'Invalid identifier or recovery code', code: 'INVALID_RECOVERY_CODE' });
        }

        const consumed = await userRepo.consumeRecoveryCode(user.id, recoveryCode);
        if (!consumed) {
          pv.exception(
            'intersection.recovery_code_invalid',
            'INVALID_RECOVERY_CODE',
            'recover interrupted (invalid or already-used recovery code)',
          );
          return await reply.status(401).send({
            error: 'Invalid or already-used recovery code',
            code: 'INVALID_RECOVERY_CODE',
          });
        }

        const passwordHash = await bcrypt.hash(newPassword, 12);
        await database
          .update(users)
          .set({ passwordHash, updatedAt: new Date() })
          .where(eq(users.id, user.id));

        await userRepo.clearLoginFailures(user.id);
        await userRepo.rotateSecurityStamp(user.id);
        await userRepo.appendAuditLog(
          user.id,
          'password_changed',
          { via: 'recovery_code' },
          clientIp(request),
        );

        pv.egress('recovery code consumed, password updated & security_stamp rotated');
        return { ok: true };
      });
    },
  );

  fastify.post(
    '/api/auth/recovery-codes/regenerate',
    {
      schema: {
        tags: ['auth'],
        summary: 'Regenerate single-use recovery codes',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        body: toJsonSchema(RegenerateRecoveryCodesSchema),
        response: {
          200: toJsonSchema(z.object({ recoveryCodes: z.array(z.string()) })),
          400: toJsonSchema(ErrorResponseSchema),
          401: toJsonSchema(ErrorResponseSchema),
          503: toJsonSchema(ErrorResponseSchema),
        },
      },
    },
    async (request, reply) => {
      return await traceHttpHandler(
        'auth.recovery-codes.regenerate',
        httpTraceContext(request, reply),
        async () => {
          const pv = startPanoramicAuthPair({
            workflowId: 'auth.recover',
            prefix: 'rec',
            ingressNodeId: 'auth.recover.ingress',
            egressNodeId: 'auth.recover.egress',
            authMethod: 'password',
            label: 'regenerate recovery codes requested',
            source: 'server/src/routes/auth.ts:regenerateRecoveryCodes',
          });
          const database = db;
          if (!database) {
            pv.exception(
              'intersection.database_unavailable',
              'DATABASE_UNAVAILABLE',
              'regenerate interrupted (DATABASE_UNAVAILABLE)',
            );
            return await reply
              .status(503)
              .send({ error: 'Database not available', code: 'DATABASE_UNAVAILABLE' });
          }

          let token = request.headers.authorization?.replace('Bearer ', '');
          token ??= request.cookies.phalanx_refresh;
          if (!token) {
            pv.exception(
              'intersection.unauthenticated',
              'UNAUTHORIZED',
              'regenerate interrupted (UNAUTHORIZED)',
            );
            return await reply.status(401).send({ error: 'Unauthorized', code: 'UNAUTHORIZED' });
          }

          let payload: { id: string; stamp?: string | null };
          try {
            payload = fastify.jwt.verify<{ id: string; stamp?: string | null }>(token);
          } catch {
            pv.exception(
              'intersection.token_invalid',
              'UNAUTHORIZED',
              'regenerate interrupted (INVALID_TOKEN)',
            );
            return await reply.status(401).send({ error: 'Unauthorized', code: 'UNAUTHORIZED' });
          }

          const result = RegenerateRecoveryCodesSchema.safeParse(request.body);
          if (!result.success) {
            pv.exception(
              'intersection.validation_error',
              'INVALID_INPUT',
              'regenerate interrupted (INVALID_INPUT)',
            );
            return await reply.status(400).send({ error: 'Invalid input', code: 'INVALID_INPUT' });
          }

          const [user] = await database
            .select()
            .from(users)
            .where(eq(users.id, payload.id))
            .limit(1);
          if (!user || (user.securityStamp && payload.stamp !== user.securityStamp)) {
            pv.exception(
              'intersection.security_stamp_mismatch',
              'UNAUTHORIZED',
              'regenerate interrupted (session invalidated)',
            );
            return await reply.status(401).send({ error: 'Unauthorized', code: 'UNAUTHORIZED' });
          }

          const valid = user.passwordHash
            ? await bcrypt.compare(result.data.password, user.passwordHash)
            : false;
          if (!valid) {
            pv.exception(
              'intersection.invalid_credentials',
              'INVALID_CREDENTIALS',
              'regenerate interrupted (INVALID_CREDENTIALS)',
            );
            return await reply
              .status(401)
              .send({ error: 'Invalid password', code: 'INVALID_CREDENTIALS' });
          }

          const recoveryCodes = await userRepo.regenerateRecoveryCodes(user.id);
          await userRepo.appendAuditLog(
            user.id,
            'recovery_codes_regenerated',
            {},
            clientIp(request),
          );

          pv.egress('8 fresh recovery codes generated');
          return { recoveryCodes };
        },
      );
    },
  );

  fastify.get(
    '/api/auth/export',
    {
      schema: {
        tags: ['auth'],
        summary: 'Export all user data (GDPR data portability)',
        description: 'Returns a full export of all data associated with the authenticated account.',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        response: {
          200: toJsonSchema(z.object({ data: z.record(z.string(), z.unknown()) })),
          401: toJsonSchema(ErrorResponseSchema),
          404: toJsonSchema(ErrorResponseSchema),
          503: toJsonSchema(ErrorResponseSchema),
        },
      },
    },
    async (request, reply) => {
      return await traceHttpHandler('auth.export', httpTraceContext(request, reply), async () => {
        try {
          let token = request.headers.authorization?.replace('Bearer ', '');
          token ??= request.cookies.phalanx_refresh;
          if (!token)
            return reply.status(401).send({ error: 'Unauthorized', code: 'UNAUTHORIZED' });

          const payload = fastify.jwt.verify<{ id: string }>(token);
          const data = await userRepo.exportUserData(payload.id);
          if (!data)
            return reply.status(404).send({ error: 'User not found', code: 'USER_NOT_FOUND' });

          return { data };
        } catch {
          return reply.status(401).send({ error: 'Unauthorized', code: 'UNAUTHORIZED' });
        }
      });
    },
  );

  // In-memory single-instance store for desktop-app handoff codes: short-lived
  // (60s), single-use, deleted on consumption. A DB-backed table mirroring
  // passwordResetTokens (hashed code, expiresAt, usedAt) is the correct
  // upgrade if this server ever runs as more than one instance.
  const handoffCodes = new Map<string, { userId: string; expiresAt: number }>();
  const HANDOFF_CODE_TTL_MS = 60_000;

  function purgeExpiredHandoffCodes() {
    const now = Date.now();
    for (const [code, entry] of handoffCodes) {
      if (entry.expiresAt <= now) handoffCodes.delete(code);
    }
  }

  const HandoffExchangeSchema = z.object({ code: z.string().min(1) });

  fastify.post(
    '/api/auth/handoff',
    {
      schema: {
        tags: ['auth'],
        summary: 'Mint a short-lived, single-use code for desktop-app sign-in handoff',
        description:
          'Called by an already-authenticated web session before redirecting to the ' +
          'phalanxduel:// desktop app URL scheme. The code is exchanged (once, within ' +
          '60 seconds) for a real session token via /api/auth/handoff/exchange — the ' +
          'session token itself is never placed in a URL.',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        response: {
          200: toJsonSchema(z.object({ code: z.string() })),
          401: toJsonSchema(ErrorResponseSchema),
        },
      },
    },
    async (request, reply) => {
      return await traceHttpHandler('auth.handoff', httpTraceContext(request, reply), async () => {
        try {
          let token = request.headers.authorization?.replace('Bearer ', '');
          token ??= request.cookies.phalanx_refresh;
          if (!token) {
            return await reply.status(401).send({ error: 'Unauthorized', code: 'UNAUTHORIZED' });
          }

          const payload = fastify.jwt.verify<{ id: string }>(token);
          purgeExpiredHandoffCodes();

          const code = crypto.randomBytes(24).toString('base64url');
          handoffCodes.set(code, {
            userId: payload.id,
            expiresAt: Date.now() + HANDOFF_CODE_TTL_MS,
          });

          return { code };
        } catch {
          return await reply.status(401).send({ error: 'Unauthorized', code: 'UNAUTHORIZED' });
        }
      });
    },
  );

  fastify.post(
    '/api/auth/handoff/exchange',
    {
      schema: {
        tags: ['auth'],
        summary: 'Exchange a handoff code for a real session token',
        body: toJsonSchema(HandoffExchangeSchema),
        response: {
          200: toJsonSchema(AuthResponseSchema),
          400: toJsonSchema(ErrorResponseSchema),
          401: toJsonSchema(ErrorResponseSchema),
          404: toJsonSchema(ErrorResponseSchema),
          503: toJsonSchema(ErrorResponseSchema),
        },
      },
    },
    async (request, reply) => {
      return await traceHttpHandler(
        'auth.handoff.exchange',
        httpTraceContext(request, reply),
        async () => {
          const result = HandoffExchangeSchema.safeParse(request.body);
          if (!result.success) {
            return await reply.status(400).send({ error: 'Invalid input', code: 'INVALID_INPUT' });
          }

          purgeExpiredHandoffCodes();
          const entry = handoffCodes.get(result.data.code);
          if (!entry || entry.expiresAt <= Date.now()) {
            return await reply
              .status(401)
              .send({ error: 'Handoff code is invalid or expired', code: 'INVALID_HANDOFF_CODE' });
          }
          handoffCodes.delete(result.data.code);

          const database = db;
          if (!database)
            return await reply
              .status(503)
              .send({ error: 'Database not available', code: 'DATABASE_UNAVAILABLE' });

          const [user] = await traceDbQuery(
            'db.users.select_by_id',
            {
              operation: 'SELECT',
              table: 'users',
            },
            () => database.select().from(users).where(eq(users.id, entry.userId)).limit(1),
          );
          if (!user)
            return await reply
              .status(404)
              .send({ error: 'User not found', code: 'USER_NOT_FOUND' });

          const token = fastify.jwt.sign({
            id: user.id,
            gamertag: user.gamertag,
            suffix: user.suffix,
            stamp: user.securityStamp,
          });

          return {
            token,
            user: {
              id: user.id,
              gamertag: user.gamertag,
              suffix: user.suffix,
              email: user.email,
              elo: user.elo,
              emailVerifiedAt: user.emailVerifiedAt?.toISOString() ?? null,
              emailNotifications: user.emailNotifications,
              reminderNotifications: user.reminderNotifications,
              marketingConsentAt: user.marketingConsentAt?.toISOString() ?? null,
            },
          };
        },
      );
    },
  );

  registerAuthKeyRoutes(fastify);
}
