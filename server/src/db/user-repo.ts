/**
 * Copyright © 2026 Mike Hall
 * Licensed under the GNU Affero General Public License v3.0.
 */

import { db } from './index.js';
import {
  users,
  matches,
  matchResults,
  playerRatings,
  eloSnapshots,
  passwordResetTokens,
  recoveryCodes,
  identityAuditLog,
  achievements,
  userFollows,
} from './schema.js';
import { eq, and, gt, isNull, or, count } from 'drizzle-orm';
import crypto from 'crypto';
import { traceDbQuery, traceDbTransaction } from './observability.js';
import { getServerConfig } from '../config.js';

const { maxLoginAttempts: MAX_LOGIN_ATTEMPTS, lockoutDurationMs: LOCKOUT_DURATION_MS } =
  getServerConfig();

export interface PreferenceUpdate {
  emailNotifications?: boolean;
  reminderNotifications?: boolean;
  marketingConsentAt?: Date | null;
  legalConsentVersion?: string;
}

export class UserRepository {
  async getUserById(id: string) {
    const database = db;
    if (!database) return null;

    const rows = await traceDbQuery(
      'db.users.get_by_id',
      { operation: 'SELECT', table: 'users' },
      () => database.select().from(users).where(eq(users.id, id)).limit(1),
    );
    return rows[0] ?? null;
  }

  async updatePreferences(id: string, prefs: PreferenceUpdate) {
    const database = db;
    if (!database) return;

    await traceDbQuery('db.users.update_preferences', { operation: 'UPDATE', table: 'users' }, () =>
      database
        .update(users)
        .set({
          ...prefs,
          updatedAt: new Date(),
        })
        .where(eq(users.id, id)),
    );
  }

  async verifyEmail(id: string) {
    const database = db;
    if (!database) return;

    await traceDbQuery('db.users.verify_email', { operation: 'UPDATE', table: 'users' }, () =>
      database
        .update(users)
        .set({
          emailVerifiedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(users.id, id)),
    );
  }

  async recordLoginFailure(userId: string, ipAddress?: string): Promise<boolean> {
    const database = db;
    if (!database) return false;

    const [user] = await database
      .select({
        loginFailedAttempts: users.loginFailedAttempts,
        loginLockedUntil: users.loginLockedUntil,
      })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);

    if (!user) return false;

    const newCount = user.loginFailedAttempts + 1;
    const shouldLock = newCount >= MAX_LOGIN_ATTEMPTS;
    const lockedUntil = shouldLock ? new Date(Date.now() + LOCKOUT_DURATION_MS) : null;

    await database
      .update(users)
      .set({
        loginFailedAttempts: newCount,
        loginLockedUntil: lockedUntil ?? user.loginLockedUntil,
        updatedAt: new Date(),
      })
      .where(eq(users.id, userId));

    if (shouldLock) {
      await this.appendAuditLog(userId, 'account_locked', { attempts: newCount }, ipAddress);
    }

    return shouldLock;
  }

  async clearLoginFailures(userId: string) {
    const database = db;
    if (!database) return;

    await database
      .update(users)
      .set({ loginFailedAttempts: 0, loginLockedUntil: null, updatedAt: new Date() })
      .where(eq(users.id, userId));
  }

  async rotateSecurityStamp(userId: string): Promise<string> {
    const database = db;
    const stamp = crypto.randomBytes(16).toString('hex');
    if (database) {
      await database
        .update(users)
        .set({ securityStamp: stamp, updatedAt: new Date() })
        .where(eq(users.id, userId));
    }
    return stamp;
  }

  async appendAuditLog(
    userId: string,
    action:
      | 'email_changed'
      | 'password_changed'
      | 'gamertag_changed'
      | 'account_locked'
      | 'recovery_codes_regenerated'
      | 'key_registered'
      | 'key_revoked'
      | 'lan_promoted',
    metadata: Record<string, unknown> = {},
    ipAddress?: string,
  ) {
    const database = db;
    if (!database) return;

    await traceDbQuery(
      'db.identity_audit_log.insert',
      { operation: 'INSERT', table: 'identity_audit_log' },
      () =>
        database.insert(identityAuditLog).values({
          userId,
          action,
          metadata,
          ipAddress,
        }),
    );
  }

  async exportUserData(userId: string) {
    const database = db;
    if (!database) return null;

    const [user] = await database
      .select({
        id: users.id,
        gamertag: users.gamertag,
        suffix: users.suffix,
        email: users.email,
        elo: users.elo,
        favoriteSuit: users.favoriteSuit,
        tagline: users.tagline,
        avatarIcon: users.avatarIcon,
        createdAt: users.createdAt,
        updatedAt: users.updatedAt,
        emailNotifications: users.emailNotifications,
        reminderNotifications: users.reminderNotifications,
        emailVerifiedAt: users.emailVerifiedAt,
        marketingConsentAt: users.marketingConsentAt,
        legalConsentVersion: users.legalConsentVersion,
      })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);

    if (!user) return null;

    const matchHistory = await database
      .select({
        id: matches.id,
        status: matches.status,
        config: matches.config,
        outcome: matches.outcome,
        createdAt: matches.createdAt,
        updatedAt: matches.updatedAt,
        player1Name: matches.player1Name,
        player2Name: matches.player2Name,
      })
      .from(matches)
      .where(or(eq(matches.player1Id, userId), eq(matches.player2Id, userId)));

    const userAchievements = await database
      .select()
      .from(achievements)
      .where(eq(achievements.userId, userId));

    const ratings = await database
      .select()
      .from(playerRatings)
      .where(eq(playerRatings.userId, userId));

    const auditLog = await database
      .select()
      .from(identityAuditLog)
      .where(eq(identityAuditLog.userId, userId));

    return {
      profile: user,
      matchHistory,
      achievements: userAchievements,
      ratings,
      identityAuditLog: auditLog,
      exportedAt: new Date().toISOString(),
    };
  }

  /**
   * "The Purge" - Implements the Right to be Forgotten while preserving game integrity.
   */
  async purgeUser(userId: string) {
    const database = db;
    if (!database) return;

    await traceDbTransaction('db.users.purge_transaction', () =>
      database.transaction(async (tx) => {
        // 1. Anonymize matches (keep names, null IDs)
        await tx.update(matches).set({ player1Id: null }).where(eq(matches.player1Id, userId));

        await tx.update(matches).set({ player2Id: null }).where(eq(matches.player2Id, userId));

        // 2. Cleanup match results
        await tx.delete(matchResults).where(eq(matchResults.userId, userId));
        await tx
          .update(matchResults)
          .set({ opponentId: null })
          .where(eq(matchResults.opponentId, userId));

        // 3. Cleanup ratings & snapshots
        await tx.delete(playerRatings).where(eq(playerRatings.userId, userId));
        await tx.delete(eloSnapshots).where(eq(eloSnapshots.userId, userId));

        // 4. Cleanup auth tokens
        await tx.delete(passwordResetTokens).where(eq(passwordResetTokens.userId, userId));

        // 5. Final Purge: Delete the user identity
        await tx.delete(users).where(eq(users.id, userId));
      }),
    );
  }

  async createPasswordResetToken(userId: string) {
    const database = db;
    if (!database) return null;

    const token = crypto.randomBytes(32).toString('hex');
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const expiresAt = new Date(Date.now() + 3600000); // 1 hour

    await traceDbQuery(
      'db.users.create_reset_token',
      { operation: 'INSERT', table: 'password_reset_tokens' },
      () =>
        database.insert(passwordResetTokens).values({
          userId,
          tokenHash,
          expiresAt,
        }),
    );

    return token;
  }

  async consumePasswordResetToken(token: string) {
    const database = db;
    if (!database) return null;

    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');

    return await traceDbTransaction('db.users.consume_reset_token', () =>
      database.transaction(async (tx) => {
        const [record] = await tx
          .select()
          .from(passwordResetTokens)
          .where(
            and(
              eq(passwordResetTokens.tokenHash, tokenHash),
              gt(passwordResetTokens.expiresAt, new Date()),
              isNull(passwordResetTokens.usedAt),
            ),
          )
          .limit(1);

        if (!record) return null;

        await tx
          .update(passwordResetTokens)
          .set({ usedAt: new Date() })
          .where(eq(passwordResetTokens.id, record.id));

        return record.userId;
      }),
    );
  }

  async followUser(followerId: string, followingId: string): Promise<void> {
    const database = db;
    if (!database) return;

    await traceDbQuery(
      'db.user_follows.insert',
      { operation: 'INSERT', table: 'user_follows' },
      () => database.insert(userFollows).values({ followerId, followingId }).onConflictDoNothing(),
    );
  }

  async unfollowUser(followerId: string, followingId: string): Promise<void> {
    const database = db;
    if (!database) return;

    await traceDbQuery(
      'db.user_follows.delete',
      { operation: 'DELETE', table: 'user_follows' },
      () =>
        database
          .delete(userFollows)
          .where(
            and(eq(userFollows.followerId, followerId), eq(userFollows.followingId, followingId)),
          ),
    );
  }

  async isFollowing(followerId: string, followingId: string): Promise<boolean> {
    const database = db;
    if (!database) return false;

    const rows = await database
      .select({ count: count() })
      .from(userFollows)
      .where(and(eq(userFollows.followerId, followerId), eq(userFollows.followingId, followingId)));
    return (rows[0]?.count ?? 0) > 0;
  }

  async getFollowStats(userId: string) {
    const database = db;
    if (!database) return { followers: 0, following: 0 };

    const [followersResult, followingResult] = await Promise.all([
      database
        .select({ count: count() })
        .from(userFollows)
        .where(eq(userFollows.followingId, userId)),
      database
        .select({ count: count() })
        .from(userFollows)
        .where(eq(userFollows.followerId, userId)),
    ]);

    return {
      followers: followersResult[0]?.count ?? 0,
      following: followingResult[0]?.count ?? 0,
    };
  }

  async createRecoveryCodesInTx(
    tx: Parameters<Parameters<NonNullable<typeof db>['transaction']>[0]>[0],
    userId: string,
    codeCount = 8,
  ): Promise<string[]> {
    const alphabet = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
    const codes: string[] = [];
    const rows: { userId: string; codeHash: string }[] = [];

    for (let i = 0; i < codeCount; i++) {
      const bytes = crypto.randomBytes(8);
      let raw = '';
      for (let j = 0; j < 8; j++) {
        raw += alphabet[bytes[j]! % alphabet.length];
      }
      const formatted = `${raw.slice(0, 4)}-${raw.slice(4)}`;
      codes.push(formatted);
      rows.push({
        userId,
        codeHash: hashRecoveryCode(raw),
      });
    }

    await tx.insert(recoveryCodes).values(rows);
    return codes;
  }

  async consumeRecoveryCode(userId: string, code: string): Promise<boolean> {
    const database = db;
    if (!database) return false;

    const normalized = normalizeRecoveryCode(code);
    if (normalized.length < 4) return false;

    const unused = await database
      .select({ id: recoveryCodes.id, codeHash: recoveryCodes.codeHash })
      .from(recoveryCodes)
      .where(and(eq(recoveryCodes.userId, userId), isNull(recoveryCodes.usedAt)));

    const match = unused.find((row) => verifyRecoveryCodeHash(normalized, row.codeHash));
    if (!match) return false;

    const [updated] = await database
      .update(recoveryCodes)
      .set({ usedAt: new Date() })
      .where(and(eq(recoveryCodes.id, match.id), isNull(recoveryCodes.usedAt)))
      .returning({ id: recoveryCodes.id });

    return Boolean(updated);
  }

  async regenerateRecoveryCodes(userId: string): Promise<string[]> {
    const database = db;
    if (!database) return [];

    return await traceDbTransaction('db.recovery_codes.regenerate', () =>
      database.transaction(async (tx) => {
        await tx
          .delete(recoveryCodes)
          .where(and(eq(recoveryCodes.userId, userId), isNull(recoveryCodes.usedAt)));
        return await this.createRecoveryCodesInTx(tx, userId);
      }),
    );
  }
}

function normalizeRecoveryCode(code: string): string {
  return code.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
}

function hashRecoveryCode(normalizedCode: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(normalizedCode, salt, 32).toString('hex');
  return `${salt}:${derived}`;
}

function verifyRecoveryCodeHash(normalizedCode: string, stored: string): boolean {
  const [salt, expectedHex] = stored.split(':');
  if (!salt || !expectedHex) return false;
  const derived = crypto.scryptSync(normalizedCode, salt, 32);
  const expected = Buffer.from(expectedHex, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}
