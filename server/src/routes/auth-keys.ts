/**
 * Copyright © 2026 Mike Hall
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * Auth Phase 2 (TASK-401.02): Portable Ed25519 keypair identity,
 * challenge-response authentication, key revocation, and zero-trust
 * LAN-to-Main promotion instrumented against the Panoramic View contract.
 */

import crypto from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { ErrorResponseSchema, computeKeyFingerprint, normalizeGamertag } from '@phalanxduel/shared';
import { db } from '../db/index.js';
import { authChallenges, userKeys, users } from '../db/schema.js';
import { UserRepository } from '../db/user-repo.js';
import { assignGamertagSuffix, validateGamertagFull } from '../gamertag.js';
import { ContentFilterService } from '../content-filter.js';
import { ModerationService } from '../services/moderation-service.js';
import { traceDbQuery, traceDbTransaction } from '../db/observability.js';
import { httpTraceContext, traceHttpHandler } from '../tracing.js';
import { toJsonSchema } from '../utils/openapi.js';
import {
  challengePairId,
  emitPanoramicAsyncAuthEgress,
  emitPanoramicAsyncAuthException,
  emitPanoramicAsyncAuthIngress,
  type PanoramicAuthWorkflowId,
} from '../observability/panoramic.js';

const userRepo = new UserRepository();
const CHALLENGE_TTL_MS = 5 * 60 * 1000;
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

const HexPublicKeySchema = z
  .string()
  .regex(/^[0-9a-fA-F]{64}$/, 'Ed25519 publicKey must be 64 hex characters');

const HexSignatureSchema = z
  .string()
  .regex(/^[0-9a-fA-F]{128}$/, 'Ed25519 signature must be 128 hex characters');

const ChallengePurposeSchema = z.enum(['key_register', 'key_login', 'promote_lan']);

const ChallengeRequestSchema = z.object({
  publicKey: HexPublicKeySchema,
  purpose: ChallengePurposeSchema.default('key_login'),
});

const KeyRegisterSchema = z.object({
  gamertag: z.string().min(3).max(20),
  publicKey: HexPublicKeySchema,
  signature: HexSignatureSchema,
  challengeId: z.uuid(),
  label: z.string().min(1).max(60).optional(),
  password: z.string().min(8).optional(),
});

const KeyLoginSchema = z.object({
  publicKey: HexPublicKeySchema,
  signature: HexSignatureSchema,
  challengeId: z.uuid(),
});

const ReplayBundleSchema = z.object({
  matchId: z.string().min(1).max(128),
  entries: z
    .array(
      z.object({
        sequenceNumber: z.number().int().nonnegative(),
        stateHashBefore: z.string().min(8).max(128),
        stateHashAfter: z.string().min(8).max(128),
      }),
    )
    .min(1)
    .max(500),
});

const PromoteLanSchema = z.object({
  gamertag: z.string().min(3).max(20),
  publicKey: HexPublicKeySchema,
  signature: HexSignatureSchema,
  challengeId: z.uuid(),
  label: z.string().min(1).max(60).optional(),
  replayBundles: z.array(ReplayBundleSchema).max(25).optional(),
});

const KeyUserResponseSchema = z.object({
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

const KeyAuthResponseSchema = z.object({
  token: z.string(),
  user: KeyUserResponseSchema,
  keyFingerprint: z.string(),
  recoveryCodes: z.array(z.string()).optional(),
  verifiedReplayCount: z.number().int().nonnegative().optional(),
});

function workflowForPurpose(purpose: z.infer<typeof ChallengePurposeSchema>): {
  workflowId: PanoramicAuthWorkflowId;
  ingressNodeId: string;
} {
  if (purpose === 'key_register') {
    return { workflowId: 'auth.enroll', ingressNodeId: 'auth.enroll.ingress' };
  }
  if (purpose === 'promote_lan') {
    return { workflowId: 'auth.promote', ingressNodeId: 'auth.promote.ingress' };
  }
  return { workflowId: 'auth.authenticate', ingressNodeId: 'auth.login.ingress' };
}

function verifyEd25519OpenSsl(nonce: string, signatureHex: string, publicKeyHex: string): boolean {
  try {
    const pubDer = Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(publicKeyHex, 'hex')]);
    const keyObj = crypto.createPublicKey({ key: pubDer, format: 'der', type: 'spki' });
    return crypto.verify(
      null,
      Buffer.from(nonce, 'utf8'),
      keyObj,
      Buffer.from(signatureHex, 'hex'),
    );
  } catch {
    return false;
  }
}

export function verifyReplayBundlesIntegrity(
  bundles: z.infer<typeof ReplayBundleSchema>[] | undefined,
): { ok: true; count: number } | { ok: false; matchId: string } {
  if (!bundles || bundles.length === 0) return { ok: true, count: 0 };
  for (const bundle of bundles) {
    const ordered = [...bundle.entries].sort((a, b) => a.sequenceNumber - b.sequenceNumber);
    for (let i = 1; i < ordered.length; i++) {
      const prev = ordered[i - 1]!;
      const curr = ordered[i]!;
      if (
        curr.sequenceNumber !== prev.sequenceNumber + 1 ||
        curr.stateHashBefore !== prev.stateHashAfter
      ) {
        return { ok: false, matchId: bundle.matchId };
      }
    }
  }
  return { ok: true, count: bundles.length };
}

async function assignSuffixTx(
  tx: Parameters<Parameters<NonNullable<typeof db>['transaction']>[0]>[0],
  normalized: string,
) {
  const [info] = await tx
    .select({
      maxSuffix: sql<number | null>`MAX(${users.suffix})`,
      count: sql<number>`COUNT(*)::int`,
    })
    .from(users)
    .where(eq(users.gamertagNormalized, normalized));

  const existingInfo =
    info && info.count > 0 ? { maxSuffix: info.maxSuffix, count: info.count } : null;
  const { newSuffix, updateExisting } = assignGamertagSuffix(existingInfo);

  if (updateExisting !== null) {
    await tx
      .update(users)
      .set({ suffix: updateExisting })
      .where(eq(users.gamertagNormalized, normalized));
  }
  return newSuffix;
}

type ChallengeCheckResult =
  | {
      ok: true;
      challenge: typeof authChallenges.$inferSelect;
      fingerprint: string;
      pairId: string;
    }
  | {
      ok: false;
      status: 400 | 401 | 410;
      code: string;
      error: string;
      intersectionId: string;
      pairId: string;
      fingerprint: string;
    };

async function verifyAndConsumeChallenge(opts: {
  database: NonNullable<typeof db>;
  challengeId: string;
  publicKey: string;
  signature: string;
}): Promise<ChallengeCheckResult> {
  const { database, challengeId, publicKey, signature } = opts;
  const pairId = challengePairId(challengeId);
  const fingerprint = computeKeyFingerprint(publicKey);

  const [challenge] = await traceDbQuery(
    'db.auth_challenges.select_by_id',
    { operation: 'SELECT', table: 'auth_challenges' },
    () => database.select().from(authChallenges).where(eq(authChallenges.id, challengeId)).limit(1),
  );

  if (!challenge || challenge.publicKey !== publicKey) {
    return {
      ok: false,
      status: 401,
      code: 'CHALLENGE_NOT_FOUND',
      error: 'Invalid or unknown challenge',
      intersectionId: 'intersection.challenge_invalid',
      pairId,
      fingerprint,
    };
  }

  if (challenge.usedAt !== null) {
    return {
      ok: false,
      status: 401,
      code: 'CHALLENGE_REPLAYED',
      error: 'Challenge nonce has already been used',
      intersectionId: 'intersection.challenge_replayed',
      pairId,
      fingerprint,
    };
  }

  if (challenge.expiresAt <= new Date()) {
    return {
      ok: false,
      status: 410,
      code: 'CHALLENGE_EXPIRED',
      error: 'Challenge nonce has expired',
      intersectionId: 'intersection.challenge_expired',
      pairId,
      fingerprint,
    };
  }

  if (!verifyEd25519OpenSsl(challenge.nonce, signature, publicKey)) {
    return {
      ok: false,
      status: 401,
      code: 'BAD_SIGNATURE',
      error: 'Ed25519 signature verification failed',
      intersectionId: 'intersection.bad_signature',
      pairId,
      fingerprint,
    };
  }

  const [consumed] = await database
    .update(authChallenges)
    .set({ usedAt: new Date() })
    .where(and(eq(authChallenges.id, challenge.id), isNull(authChallenges.usedAt)))
    .returning({ id: authChallenges.id });

  if (!consumed) {
    return {
      ok: false,
      status: 401,
      code: 'CHALLENGE_REPLAYED',
      error: 'Challenge nonce has already been used',
      intersectionId: 'intersection.challenge_replayed',
      pairId,
      fingerprint,
    };
  }

  return { ok: true, challenge, fingerprint, pairId };
}

function getClientIp(request: {
  ip: string;
  headers: Record<string, string | string[] | undefined>;
}): string {
  const forwarded = request.headers['x-forwarded-for'];
  const first = Array.isArray(forwarded) ? forwarded[0] : forwarded;
  return first?.split(',')[0]?.trim() ?? request.ip;
}

export function registerAuthKeyRoutes(fastify: FastifyInstance): void {
  fastify.post(
    '/api/auth/challenge',
    {
      schema: {
        tags: ['auth'],
        summary: 'Request a single-use Ed25519 challenge nonce',
        body: toJsonSchema(ChallengeRequestSchema),
        response: {
          200: toJsonSchema(
            z.object({
              challengeId: z.uuid(),
              nonce: z.string(),
              expiresAt: z.string(),
              keyFingerprint: z.string(),
            }),
          ),
          400: toJsonSchema(ErrorResponseSchema),
          503: toJsonSchema(ErrorResponseSchema),
        },
      },
    },
    async (request, reply) => {
      return await traceHttpHandler(
        'auth.challenge',
        httpTraceContext(request, reply),
        async () => {
          const database = db;
          if (!database) {
            return await reply
              .status(503)
              .send({ error: 'Database not available', code: 'DATABASE_UNAVAILABLE' });
          }

          const parsed = ChallengeRequestSchema.safeParse(request.body);
          if (!parsed.success) {
            return await reply.status(400).send({ error: 'Invalid input', code: 'INVALID_INPUT' });
          }

          const publicKey = parsed.data.publicKey.toLowerCase();
          const { purpose } = parsed.data;
          const nonce = crypto.randomBytes(32).toString('hex');
          const now = new Date();
          const expiresAt = new Date(now.getTime() + CHALLENGE_TTL_MS);
          const fingerprint = computeKeyFingerprint(publicKey);

          const [created] = await traceDbQuery(
            'db.auth_challenges.insert',
            { operation: 'INSERT', table: 'auth_challenges' },
            () =>
              database
                .insert(authChallenges)
                .values({ publicKey, nonce, purpose, expiresAt, createdAt: now })
                .returning({ id: authChallenges.id }),
          );

          if (!created) {
            return await reply
              .status(503)
              .send({ error: 'Unable to issue challenge', code: 'CHALLENGE_FAILED' });
          }

          const target = workflowForPurpose(purpose);
          emitPanoramicAsyncAuthIngress({
            workflowId: target.workflowId,
            pairId: challengePairId(created.id),
            ingressNodeId: target.ingressNodeId,
            authMethod: 'ed25519_key',
            keyFingerprint: fingerprint,
            label: `Ed25519 challenge issued (${purpose})`,
            source: 'server/src/routes/auth-keys.ts:challenge',
          });

          return {
            challengeId: created.id,
            nonce,
            expiresAt: expiresAt.toISOString(),
            keyFingerprint: fingerprint,
          };
        },
      );
    },
  );

  async function validateEnrollConstraints(opts: {
    database: NonNullable<typeof db>;
    gamertag: string;
    publicKey: string;
    replayBundles: z.infer<typeof ReplayBundleSchema>[] | undefined;
  }): Promise<
    | { ok: true; verifiedReplayCount: number }
    | { ok: false; status: 400 | 409; code: string; error: string; intersectionId: string }
  > {
    const { database, gamertag, publicKey, replayBundles } = opts;
    const filter = ContentFilterService.getInstance();
    if (filter.isFlagged(gamertag)) {
      const moderationService = new ModerationService();
      await moderationService.handleViolation(gamertag, gamertag, 'gamertag');
      return {
        ok: false,
        status: 400,
        code: 'CONTENT_FLAGGED',
        error: 'This gamertag contains inappropriate content and cannot be registered.',
        intersectionId: 'intersection.content_flagged',
      };
    }

    const validationError = validateGamertagFull(gamertag);
    if (validationError) {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_GAMERTAG',
        error: validationError,
        intersectionId: 'intersection.invalid_gamertag',
      };
    }

    const replayCheck = verifyReplayBundlesIntegrity(replayBundles);
    if (!replayCheck.ok) {
      return {
        ok: false,
        status: 400,
        code: 'REPLAY_HASH_MISMATCH',
        error: 'Replay bundle state-hash chain verification failed',
        intersectionId: 'intersection.replay_hash_mismatch',
      };
    }

    const existingKey = await database
      .select({ id: userKeys.id })
      .from(userKeys)
      .where(eq(userKeys.publicKey, publicKey))
      .limit(1);
    if (existingKey.length > 0) {
      return {
        ok: false,
        status: 409,
        code: 'KEY_ALREADY_CLAIMED',
        error: 'This Ed25519 identity key is already registered',
        intersectionId: 'intersection.key_already_claimed',
      };
    }

    return { ok: true, verifiedReplayCount: replayCheck.count };
  }

  async function persistEnrolledKeyUser(opts: {
    database: NonNullable<typeof db>;
    isPromote: boolean;
    gamertag: string;
    publicKey: string;
    fingerprint: string;
    keyLabel: string;
    optionalPassword: string | undefined;
  }) {
    const { database, isPromote, gamertag, publicKey, fingerprint, keyLabel, optionalPassword } =
      opts;
    const normalized = normalizeGamertag(gamertag);
    const passwordHash = optionalPassword ? await bcrypt.hash(optionalPassword, 12) : null;
    return await traceDbTransaction(
      isPromote ? 'db.users.promote_lan_transaction' : 'db.users.key_register_transaction',
      () =>
        database.transaction(async (tx) => {
          const suffix = await assignSuffixTx(tx, normalized);
          const [inserted] = await tx
            .insert(users)
            .values({
              gamertag,
              gamertagNormalized: normalized,
              suffix,
              email: null,
              passwordHash,
            })
            .returning({
              id: users.id,
              gamertag: users.gamertag,
              suffix: users.suffix,
              email: users.email,
              elo: users.elo,
              emailVerifiedAt: users.emailVerifiedAt,
              securityStamp: users.securityStamp,
            });
          if (!inserted) throw new Error('User insert returned no rows');

          await tx.insert(userKeys).values({
            userId: inserted.id,
            publicKey,
            keyFingerprint: fingerprint,
            label: keyLabel,
          });
          const generatedCodes = await userRepo.createRecoveryCodesInTx(tx, inserted.id);
          return { user: inserted, recoveryCodes: generatedCodes };
        }),
    );
  }

  async function handleKeyEnrollOrPromote(opts: {
    mode: 'register' | 'promote';
    request: FastifyRequest;
    reply: FastifyReply;
  }) {
    const { mode, request, reply } = opts;
    const isPromote = mode === 'promote';
    const cfg = isPromote
      ? {
          workflowId: 'auth.promote' as const,
          egressNodeId: 'auth.promote.egress',
          source: 'server/src/routes/auth-keys.ts:promoteLan',
          defaultLabel: 'LAN Promoted',
          auditAction: 'lan_promoted' as const,
        }
      : {
          workflowId: 'auth.enroll' as const,
          egressNodeId: 'auth.enroll.egress',
          source: 'server/src/routes/auth-keys.ts:keyRegister',
          defaultLabel: 'Browser',
          auditAction: 'key_registered' as const,
        };

    const database = db;
    if (!database) {
      return reply
        .status(503)
        .send({ error: 'Database not available', code: 'DATABASE_UNAVAILABLE' });
    }

    const parsed = isPromote
      ? PromoteLanSchema.safeParse(request.body)
      : KeyRegisterSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'Invalid input', code: 'INVALID_INPUT' });
    }

    const { gamertag, challengeId, label } = parsed.data;
    const publicKey = parsed.data.publicKey.toLowerCase();
    const signature = parsed.data.signature.toLowerCase();
    const optionalPassword = 'password' in parsed.data ? parsed.data.password : undefined;
    const replayBundles = 'replayBundles' in parsed.data ? parsed.data.replayBundles : undefined;

    const check = await verifyAndConsumeChallenge({ database, challengeId, publicKey, signature });
    if (!check.ok) {
      emitPanoramicAsyncAuthException({
        workflowId: cfg.workflowId,
        pairId: check.pairId,
        intersectionId: check.intersectionId,
        errorCode: check.code,
        authMethod: 'ed25519_key',
        keyFingerprint: check.fingerprint,
        label: `${mode} interrupted (${check.code})`,
        source: cfg.source,
      });
      return reply.status(check.status).send({ error: check.error, code: check.code });
    }

    const durationMs = Math.max(0, Date.now() - check.challenge.createdAt.getTime());
    const constraints = await validateEnrollConstraints({
      database,
      gamertag,
      publicKey,
      replayBundles,
    });
    if (!constraints.ok) {
      emitPanoramicAsyncAuthException({
        workflowId: cfg.workflowId,
        pairId: check.pairId,
        intersectionId: constraints.intersectionId,
        errorCode: constraints.code,
        authMethod: 'ed25519_key',
        keyFingerprint: check.fingerprint,
        label: `${mode} interrupted (${constraints.code})`,
        source: cfg.source,
        durationMs,
      });
      return reply.status(constraints.status).send({
        error: constraints.error,
        code: constraints.code,
      });
    }

    const keyLabel = label ?? cfg.defaultLabel;
    const { user, recoveryCodes } = await persistEnrolledKeyUser({
      database,
      isPromote,
      gamertag,
      publicKey,
      fingerprint: check.fingerprint,
      keyLabel,
      optionalPassword,
    });

    await userRepo.appendAuditLog(
      user.id,
      cfg.auditAction,
      {
        keyFingerprint: check.fingerprint,
        label: keyLabel,
        verifiedReplayCount: constraints.verifiedReplayCount,
      },
      getClientIp(request),
    );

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

    emitPanoramicAsyncAuthEgress({
      workflowId: cfg.workflowId,
      pairId: check.pairId,
      egressNodeId: cfg.egressNodeId,
      authMethod: 'ed25519_key',
      keyFingerprint: check.fingerprint,
      label: isPromote
        ? `LAN identity promoted (${constraints.verifiedReplayCount} verified replay bundles)`
        : 'Ed25519 passwordless account enrolled + 8 recovery codes issued',
      source: cfg.source,
      durationMs,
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
        emailNotifications: true,
        reminderNotifications: true,
        marketingConsentAt: null,
      },
      keyFingerprint: check.fingerprint,
      recoveryCodes,
      verifiedReplayCount: constraints.verifiedReplayCount,
    };
  }

  fastify.post(
    '/api/auth/key/register',
    {
      schema: {
        tags: ['auth'],
        summary: 'Register a passwordless Ed25519 keypair account',
        body: toJsonSchema(KeyRegisterSchema),
        response: {
          200: toJsonSchema(KeyAuthResponseSchema),
          400: toJsonSchema(ErrorResponseSchema),
          401: toJsonSchema(ErrorResponseSchema),
          409: toJsonSchema(ErrorResponseSchema),
          410: toJsonSchema(ErrorResponseSchema),
          503: toJsonSchema(ErrorResponseSchema),
        },
      },
    },
    async (request, reply) => {
      return await traceHttpHandler(
        'auth.key.register',
        httpTraceContext(request, reply),
        async () => handleKeyEnrollOrPromote({ mode: 'register', request, reply }),
      );
    },
  );

  fastify.post(
    '/api/auth/promote-lan',
    {
      schema: {
        tags: ['auth'],
        summary: 'Promote a local LAN Ed25519 identity to Main with zero LAN server dependency',
        body: toJsonSchema(PromoteLanSchema),
        response: {
          200: toJsonSchema(KeyAuthResponseSchema),
          400: toJsonSchema(ErrorResponseSchema),
          401: toJsonSchema(ErrorResponseSchema),
          409: toJsonSchema(ErrorResponseSchema),
          410: toJsonSchema(ErrorResponseSchema),
          503: toJsonSchema(ErrorResponseSchema),
        },
      },
    },
    async (request, reply) => {
      return await traceHttpHandler(
        'auth.promote-lan',
        httpTraceContext(request, reply),
        async () => handleKeyEnrollOrPromote({ mode: 'promote', request, reply }),
      );
    },
  );

  fastify.post(
    '/api/auth/key/login',
    {
      schema: {
        tags: ['auth'],
        summary: 'Authenticate using a signed Ed25519 challenge nonce',
        body: toJsonSchema(KeyLoginSchema),
        response: {
          200: toJsonSchema(KeyAuthResponseSchema),
          400: toJsonSchema(ErrorResponseSchema),
          401: toJsonSchema(ErrorResponseSchema),
          403: toJsonSchema(ErrorResponseSchema),
          410: toJsonSchema(ErrorResponseSchema),
          423: toJsonSchema(ErrorResponseSchema),
          503: toJsonSchema(ErrorResponseSchema),
        },
      },
    },
    async (request, reply) => {
      return await traceHttpHandler(
        'auth.key.login',
        httpTraceContext(request, reply),
        async () => {
          const database = db;
          if (!database) {
            return await reply
              .status(503)
              .send({ error: 'Database not available', code: 'DATABASE_UNAVAILABLE' });
          }

          const parsed = KeyLoginSchema.safeParse(request.body);
          if (!parsed.success) {
            return await reply.status(400).send({ error: 'Invalid input', code: 'INVALID_INPUT' });
          }

          const publicKey = parsed.data.publicKey.toLowerCase();
          const signature = parsed.data.signature.toLowerCase();
          const { challengeId } = parsed.data;
          const check = await verifyAndConsumeChallenge({
            database,
            challengeId,
            publicKey,
            signature,
          });
          if (!check.ok) {
            emitPanoramicAsyncAuthException({
              workflowId: 'auth.authenticate',
              pairId: check.pairId,
              intersectionId: check.intersectionId,
              errorCode: check.code,
              authMethod: 'ed25519_key',
              keyFingerprint: check.fingerprint,
              label: `key login interrupted (${check.code})`,
              source: 'server/src/routes/auth-keys.ts:keyLogin',
            });
            return await reply.status(check.status).send({ error: check.error, code: check.code });
          }

          const durationMs = Math.max(0, Date.now() - check.challenge.createdAt.getTime());

          const [keyRow] = await database
            .select()
            .from(userKeys)
            .where(eq(userKeys.publicKey, publicKey))
            .limit(1);

          if (!keyRow) {
            emitPanoramicAsyncAuthException({
              workflowId: 'auth.authenticate',
              pairId: check.pairId,
              intersectionId: 'intersection.invalid_credentials',
              errorCode: 'KEY_NOT_REGISTERED',
              authMethod: 'ed25519_key',
              keyFingerprint: check.fingerprint,
              label: 'key login interrupted (KEY_NOT_REGISTERED)',
              source: 'server/src/routes/auth-keys.ts:keyLogin',
              durationMs,
            });
            return await reply
              .status(401)
              .send({ error: 'Unknown identity key', code: 'KEY_NOT_REGISTERED' });
          }

          if (keyRow.revokedAt !== null) {
            emitPanoramicAsyncAuthException({
              workflowId: 'auth.authenticate',
              pairId: check.pairId,
              intersectionId: 'intersection.key_revoked',
              errorCode: 'KEY_REVOKED',
              authMethod: 'ed25519_key',
              keyFingerprint: check.fingerprint,
              label: 'key login interrupted (KEY_REVOKED)',
              source: 'server/src/routes/auth-keys.ts:keyLogin',
              durationMs,
            });
            return await reply
              .status(401)
              .send({ error: 'This identity key has been revoked', code: 'KEY_REVOKED' });
          }

          const [user] = await database
            .select()
            .from(users)
            .where(eq(users.id, keyRow.userId))
            .limit(1);

          if (!user) {
            return await reply
              .status(401)
              .send({ error: 'Account not found', code: 'INVALID_CREDENTIALS' });
          }

          if (user.isDisabled) {
            emitPanoramicAsyncAuthException({
              workflowId: 'auth.authenticate',
              pairId: check.pairId,
              intersectionId: 'intersection.account_disabled',
              errorCode: 'ACCOUNT_DISABLED',
              authMethod: 'ed25519_key',
              keyFingerprint: check.fingerprint,
              label: 'key login interrupted (ACCOUNT_DISABLED)',
              source: 'server/src/routes/auth-keys.ts:keyLogin',
              durationMs,
            });
            return await reply.status(403).send({
              error: user.disabledReason || 'Your account has been disabled by moderation.',
              code: 'ACCOUNT_DISABLED',
            });
          }

          if (user.loginLockedUntil && user.loginLockedUntil > new Date()) {
            emitPanoramicAsyncAuthException({
              workflowId: 'auth.authenticate',
              pairId: check.pairId,
              intersectionId: 'intersection.account_locked',
              errorCode: 'ACCOUNT_LOCKED',
              authMethod: 'ed25519_key',
              keyFingerprint: check.fingerprint,
              label: 'key login interrupted (ACCOUNT_LOCKED)',
              source: 'server/src/routes/auth-keys.ts:keyLogin',
              durationMs,
            });
            return await reply.status(423).send({
              error: 'Account temporarily locked due to too many failed login attempts.',
              code: 'ACCOUNT_LOCKED',
            });
          }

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

          emitPanoramicAsyncAuthEgress({
            workflowId: 'auth.authenticate',
            pairId: check.pairId,
            egressNodeId: 'auth.login.egress',
            authMethod: 'ed25519_key',
            keyFingerprint: check.fingerprint,
            label: 'Ed25519 challenge verified + session issued',
            source: 'server/src/routes/auth-keys.ts:keyLogin',
            durationMs,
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
            keyFingerprint: check.fingerprint,
          };
        },
      );
    },
  );

  fastify.get(
    '/api/auth/keys',
    {
      schema: {
        tags: ['auth'],
        summary: 'List Ed25519 identity keys for the authenticated account',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        response: {
          200: toJsonSchema(
            z.object({
              keys: z.array(
                z.object({
                  id: z.uuid(),
                  keyFingerprint: z.string(),
                  label: z.string(),
                  createdAt: z.string(),
                  revokedAt: z.string().nullable(),
                }),
              ),
            }),
          ),
          401: toJsonSchema(ErrorResponseSchema),
          503: toJsonSchema(ErrorResponseSchema),
        },
      },
    },
    async (request, reply) => {
      const database = db;
      if (!database) {
        return await reply
          .status(503)
          .send({ error: 'Database not available', code: 'DATABASE_UNAVAILABLE' });
      }
      const token =
        request.headers.authorization?.replace('Bearer ', '') ?? request.cookies.phalanx_refresh;
      if (!token) {
        return await reply.status(401).send({ error: 'Unauthorized', code: 'UNAUTHORIZED' });
      }
      let payload: { id: string };
      try {
        payload = fastify.jwt.verify<{ id: string }>(token);
      } catch {
        return await reply.status(401).send({ error: 'Unauthorized', code: 'UNAUTHORIZED' });
      }
      const rows = await database
        .select({
          id: userKeys.id,
          keyFingerprint: userKeys.keyFingerprint,
          label: userKeys.label,
          createdAt: userKeys.createdAt,
          revokedAt: userKeys.revokedAt,
        })
        .from(userKeys)
        .where(eq(userKeys.userId, payload.id));
      return {
        keys: rows.map((row) => ({
          ...row,
          createdAt: row.createdAt.toISOString(),
          revokedAt: row.revokedAt?.toISOString() ?? null,
        })),
      };
    },
  );

  fastify.post(
    '/api/auth/keys/:id/revoke',
    {
      schema: {
        tags: ['auth'],
        summary: 'Revoke an Ed25519 identity key owned by the authenticated account',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        response: {
          200: toJsonSchema(z.object({ ok: z.boolean(), keyFingerprint: z.string() })),
          401: toJsonSchema(ErrorResponseSchema),
          404: toJsonSchema(ErrorResponseSchema),
          503: toJsonSchema(ErrorResponseSchema),
        },
      },
    },
    async (request, reply) => {
      const database = db;
      if (!database) {
        return await reply
          .status(503)
          .send({ error: 'Database not available', code: 'DATABASE_UNAVAILABLE' });
      }
      const token =
        request.headers.authorization?.replace('Bearer ', '') ?? request.cookies.phalanx_refresh;
      if (!token) {
        return await reply.status(401).send({ error: 'Unauthorized', code: 'UNAUTHORIZED' });
      }
      let payload: { id: string };
      try {
        payload = fastify.jwt.verify<{ id: string }>(token);
      } catch {
        return await reply.status(401).send({ error: 'Unauthorized', code: 'UNAUTHORIZED' });
      }
      const keyId = (request.params as { id: string }).id;
      const [revoked] = await database
        .update(userKeys)
        .set({ revokedAt: new Date() })
        .where(
          and(eq(userKeys.id, keyId), eq(userKeys.userId, payload.id), isNull(userKeys.revokedAt)),
        )
        .returning({ keyFingerprint: userKeys.keyFingerprint });
      if (!revoked) {
        return await reply.status(404).send({ error: 'Key not found', code: 'KEY_NOT_FOUND' });
      }
      await userRepo.appendAuditLog(
        payload.id,
        'key_revoked',
        { keyFingerprint: revoked.keyFingerprint },
        getClientIp(request),
      );
      return { ok: true, keyFingerprint: revoked.keyFingerprint };
    },
  );
}
