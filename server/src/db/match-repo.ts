import { db } from './index.js';
import { normalizeCardSkinId } from '../cosmetics.js';
import {
  matches,
  transactionLogs,
  users,
  matchFavorites,
  matchRatings,
  matchComments,
  matchPayloads,
  matchEmbeddings,
  matchActions,
} from './schema.js';
import {
  and,
  desc,
  eq,
  asc,
  inArray,
  lt,
  gt,
  or,
  isNull,
  isNotNull,
  sql,
  avg,
  count,
} from 'drizzle-orm';
import type { MatchInstance, PlayerConnection, SpectatorMatchSummary } from '../match.js';

import type {
  GameState,
  Action,
  MatchEventLog,
  TransactionLogEntry,
  PhalanxEvent,
} from '@phalanxduel/shared';
import type { GameConfig } from '@phalanxduel/engine';
import { traceDbQuery } from './observability.js';
import { TelemetryName, isGameOver } from '@phalanxduel/shared';
import { SeverityNumber } from '@opentelemetry/api-logs';
import { emitOtlpLog } from '../instrument.js';
import { recordHashDrift } from '../telemetry.js';

function isLifecycleEvent(event: PhalanxEvent): boolean {
  return (
    event.name === 'match.created' ||
    event.name === 'player.joined' ||
    event.name === TelemetryName.EVENT_PLAYER_DISCONNECTED ||
    event.name === TelemetryName.EVENT_PLAYER_RECONNECTED ||
    event.name === 'game.initialized' ||
    event.name === 'game.completed'
  );
}

export interface MatchSummary {
  matchId: string;
  playerIds: (string | null)[];
  playerNames: (string | null)[];
  winnerIndex: number | null;
  victoryType: string | null;
  turnCount: number | null;
  fingerprint: string | null;
  createdAt: string;
  completedAt: string;
}

export interface UserActiveMatchSummary {
  matchId: string;
  playerId: string;
  playerIndex: 0 | 1;
  opponentName: string | null;
  botStrategy: 'random' | 'heuristic' | 'mcts' | null;
  status: 'pending' | 'active';
  phase: string | null;
  turnNumber: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface CompletedMatchHistoryEntry {
  matchId: string;
  player1Name: string;
  player2Name: string;
  player1Id: string | null;
  player2Id: string | null;
  winnerName: string | null;
  totalTurns: number;
  isPvP: boolean;
  humanPlayerCount: number;
  completedAt: string;
  durationMs: number | null;
}

export interface CompletedMatchHistoryPage {
  matches: CompletedMatchHistoryEntry[];
  total: number;
}

interface RecoverPlayerParams {
  playerName: string | null;
  playerId: string;
  playerIndex: 0 | 1;
  userId: string | null;
  cardSkinId?: PlayerConnection['cardSkinId'];
  disconnectedAt?: string;
}

function recoverPlayer({
  playerName,
  playerId,
  playerIndex,
  userId,
  cardSkinId,
  disconnectedAt,
}: RecoverPlayerParams): PlayerConnection | null {
  if (!playerName) return null;
  return {
    playerId,
    playerName,
    playerIndex,
    userId: userId ?? undefined,
    cardSkinId,
    disconnectedAt,
  };
}

function recoverDisconnectedAtByPlayer(
  row: typeof matches.$inferSelect,
): Partial<Record<0 | 1, string>> {
  const persistedEventLog = row.eventLog as MatchEventLog | null;
  const disconnectedAtByPlayer: Partial<Record<0 | 1, string>> = {};

  for (const event of persistedEventLog?.events ?? []) {
    if (
      event.name !== TelemetryName.EVENT_PLAYER_DISCONNECTED &&
      event.name !== TelemetryName.EVENT_PLAYER_RECONNECTED
    ) {
      continue;
    }

    const payload = event.payload as { playerIndex?: number; disconnectedAt?: string } | null;
    const playerIndex = payload?.playerIndex;
    if (playerIndex !== 0 && playerIndex !== 1) continue;

    if (event.name === TelemetryName.EVENT_PLAYER_DISCONNECTED) {
      disconnectedAtByPlayer[playerIndex] = payload?.disconnectedAt ?? event.timestamp;
      continue;
    }

    disconnectedAtByPlayer[playerIndex] = undefined;
  }

  return disconnectedAtByPlayer;
}

function recoverPlayers(
  row: typeof matches.$inferSelect,
  config: GameConfig | null,
): MatchInstance['players'] {
  const playerConfig = config?.players ?? [];
  const player0Id = playerConfig[0]?.id ?? row.player1Id ?? 'recovered-p1';
  const player1Id = playerConfig[1]?.id ?? row.player2Id ?? 'recovered-p2';
  const disconnectedAtByPlayer = recoverDisconnectedAtByPlayer(row);

  const players: [PlayerConnection | null, PlayerConnection | null] = [
    recoverPlayer({
      playerName: row.player1Name,
      playerId: player0Id,
      playerIndex: 0,
      userId: row.player1Id,
      cardSkinId: normalizeCardSkinId(row.player1CardSkin),
      disconnectedAt: disconnectedAtByPlayer[0],
    }),
    recoverPlayer({
      playerName: row.player2Name,
      playerId: player1Id,
      playerIndex: 1,
      userId: row.player2Id,
      cardSkinId: normalizeCardSkinId(row.player2CardSkin),
      disconnectedAt: disconnectedAtByPlayer[1],
    }),
  ];

  return players;
}

function recoverLifecycleEvents(row: typeof matches.$inferSelect) {
  const persistedEventLog = row.eventLog as MatchEventLog | null;
  return persistedEventLog?.events.filter(isLifecycleEvent) ?? [];
}

function buildRecoveredMatch(row: typeof matches.$inferSelect): MatchInstance {
  const config = row.config as GameConfig | null;
  const botStrategy = row.botStrategy ?? undefined;

  return {
    matchId: row.id,
    visibility: row.visibility,
    publicStatus: row.publicStatus,
    publicExpiresAt: row.publicExpiresAt?.toISOString() ?? null,
    minPublicRating: row.minPublicRating ?? null,
    maxPublicRating: row.maxPublicRating ?? null,
    minGamesPlayed: row.minGamesPlayed ?? null,
    requiresEstablishedRating: row.requiresEstablishedRating,
    creatorIp: row.creatorIp ?? undefined,
    players: recoverPlayers(row, config),
    spectators: [],
    state: row.state as GameState,
    config,
    actionHistory: row.actionHistory as Action[],
    gameOptions: config?.gameOptions,
    rngSeed: config?.rngSeed,
    matchParams: config?.matchParams,
    botConfig:
      config?.botConfig ??
      (botStrategy && config
        ? {
            strategy: botStrategy,
            seed: config.rngSeed,
          }
        : undefined),
    botPlayerIndex: botStrategy ? 1 : undefined,
    lastPreState: null,
    lifecycleEvents: recoverLifecycleEvents(row),
    createdAt: row.createdAt.getTime(),
    lastActivityAt: row.updatedAt.getTime(),
    botStrategy,
    status: row.status,
  };
}

function buildUserActiveMatchSummary(
  row: typeof matches.$inferSelect,
  userId: string,
): UserActiveMatchSummary | null {
  const playerIndex = row.player1Id === userId ? 0 : row.player2Id === userId ? 1 : null;
  if (playerIndex === null) return null;

  const config = row.config as GameConfig | null;
  const state = row.state as GameState | null;
  const playerId = config?.players[playerIndex].id;
  if (!playerId) return null;

  const opponentName =
    playerIndex === 0
      ? (row.player2Name ?? (row.botStrategy ? `Bot (${row.botStrategy})` : null))
      : row.player1Name;

  return {
    matchId: row.id,
    playerId,
    playerIndex,
    opponentName,
    botStrategy: row.botStrategy ?? null,
    status: row.status === 'pending' ? 'pending' : 'active',
    phase: state?.phase ?? null,
    turnNumber: state?.turnNumber ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function buildFallbackConfig(match: MatchInstance) {
  return {
    matchId: match.matchId,
    players: [
      {
        id: match.players[0]?.playerId ?? 'pending',
        name: match.players[0]?.playerName ?? 'Waiting...',
      },
      {
        id: match.players[1]?.playerId ?? 'pending',
        name: match.players[1]?.playerName ?? 'Waiting...',
      },
    ],
    rngSeed: match.rngSeed ?? 0,
    matchParams: match.matchParams ?? {
      rows: 6,
      columns: 7,
      maxHandSize: 12,
      initialDraw: 12,
    },
  };
}

function mapRowToCompletedHistoryEntry(row: {
  id: string;
  player1Name: string | null;
  player2Name: string | null;
  player1Id: string | null;
  player2Id: string | null;
  botStrategy: string | null;
  state: unknown;
  outcome: unknown;
  createdAt: Date;
  updatedAt: Date;
}): CompletedMatchHistoryEntry {
  const state = row.state as GameState | null;
  const outcome = row.outcome as GameState['outcome'] | null;
  const winnerIndex = outcome?.winnerIndex ?? state?.outcome?.winnerIndex ?? null;
  const p1Name = row.player1Name ?? 'Player 1';
  const p2Name = row.player2Name ?? 'Player 2';

  const isPvP = row.botStrategy == null;
  const humanPlayerCount = isPvP ? 2 : 1;

  return {
    matchId: row.id,
    player1Name: p1Name,
    player2Name: p2Name,
    player1Id: row.player1Id,
    player2Id: row.player2Id,
    winnerName: winnerIndex === 0 ? p1Name : winnerIndex === 1 ? p2Name : null,
    totalTurns: outcome?.turnNumber ?? state?.outcome?.turnNumber ?? state?.turnNumber ?? 0,
    isPvP,
    humanPlayerCount,
    completedAt: row.updatedAt.toISOString(),
    durationMs: row.updatedAt.getTime() - row.createdAt.getTime(),
  };
}

export class MatchRepository {
  private async verifyUserIds(
    p1Id: string | null,
    p2Id: string | null,
  ): Promise<[string | null, string | null]> {
    if (!p1Id && !p2Id) return [null, null];

    const database = db;
    if (!database) return [null, null];

    try {
      const ids = [p1Id, p2Id].filter((id): id is string => !!id);
      const existingUsers = await traceDbQuery(
        'db.matches.verify_users',
        { operation: 'SELECT', table: 'users' },
        () => database.select({ id: users.id }).from(users).where(inArray(users.id, ids)),
      );
      const validIds = new Set(existingUsers.map((u) => u.id));
      return [p1Id && validIds.has(p1Id) ? p1Id : null, p2Id && validIds.has(p2Id) ? p2Id : null];
    } catch (err) {
      console.warn('MatchRepo: failed to verify users, falling back to null IDs:', err);
      return [null, null];
    }
  }

  async saveMatch(match: MatchInstance): Promise<void> {
    const database = db;
    if (!database) return;

    // We allow saving matches even without a config (pending state) to ensure the
    // match record exists in the DB before any ledger actions are written.

    // Verify user existence if IDs are provided to avoid FK violations (GHOST_USER protection)
    const [p1Id, p2Id] = await this.verifyUserIds(
      match.players[0]?.userId ?? null,
      match.players[1]?.userId ?? null,
    );

    const payload = this.prepareMatchPayload(match, p1Id, p2Id);

    try {
      await traceDbQuery(
        'db.matches.upsert',
        {
          operation: 'UPSERT',
          table: 'matches',
        },
        () =>
          database
            .insert(matches)
            .values({
              ...payload,
              createdAt: new Date(match.createdAt),
            })
            .onConflictDoUpdate({
              target: matches.id,
              set: payload,
            }),
      );
    } catch (err) {
      console.error(`[MatchRepo] CRITICAL: Failed to save match ${match.matchId}:`, err);
      throw err;
    }
  }

  async claimPublicOpenMatch(params: {
    matchId: string;
    player2Id: string | null;
    player2Name: string;
  }): Promise<boolean> {
    const database = db;
    if (!database) return false;

    try {
      const rows = await traceDbQuery(
        'db.matches.claim_public_open',
        {
          operation: 'UPDATE',
          table: 'matches',
        },
        () =>
          database
            .update(matches)
            .set({
              player2Id: params.player2Id,
              player2Name: params.player2Name,
              publicStatus: 'claimed',
              publicExpiresAt: null,
              updatedAt: new Date(),
            })
            .where(
              and(
                eq(matches.id, params.matchId),
                eq(matches.visibility, 'public_open'),
                eq(matches.publicStatus, 'open'),
                isNull(matches.player2Id),
              ),
            )
            .returning({ id: matches.id }),
      );
      return rows.length > 0;
    } catch (err) {
      emitOtlpLog(SeverityNumber.ERROR, 'ERROR', 'Failed to claim public open match', {
        'db.operation': 'claimPublicOpenMatch',
        'error.message': err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }

  // eslint-disable-next-line complexity
  private prepareMatchPayload(match: MatchInstance, p1Id: string | null, p2Id: string | null) {
    const status = (
      match.state ? (isGameOver(match.state) ? 'completed' : 'active') : 'pending'
    ) as 'pending' | 'active' | 'completed' | 'cancelled';

    return {
      id: match.matchId,
      player1Id: p1Id,
      player2Id: p2Id,
      visibility: match.visibility ?? 'private',
      publicStatus: match.publicStatus ?? null,
      publicExpiresAt: match.publicExpiresAt ? new Date(match.publicExpiresAt) : null,
      minPublicRating: match.minPublicRating ?? null,
      maxPublicRating: match.maxPublicRating ?? null,
      minGamesPlayed: match.minGamesPlayed ?? null,
      requiresEstablishedRating: match.requiresEstablishedRating ?? false,
      player1Name: match.players[0]?.playerName ?? null,
      player2Name: match.players[1]?.playerName ?? null,
      player1CardSkin: match.players[0]?.cardSkinId ?? 'default',
      player2CardSkin: match.players[1]?.cardSkinId ?? 'default',
      botStrategy: match.botStrategy ?? null,
      isAutomated: match.isAutomated ?? false,
      creatorIp: match.creatorIp ?? null,
      config: match.config ?? buildFallbackConfig(match),
      state: match.state,
      actionHistory: match.actionHistory,
      transactionLog: match.state?.transactionLog ?? [],
      outcome: match.state?.outcome ?? null,
      status,
      updatedAt: new Date(),
    };
  }

  async getCompletedMatches(page: number, limit: number): Promise<MatchSummary[]> {
    const database = db;
    if (!database) return [];

    try {
      const offset = (page - 1) * limit;
      const rows = await traceDbQuery(
        'db.matches.select_completed',
        { operation: 'SELECT', table: 'matches' },
        () =>
          database
            .select({
              id: matches.id,
              player1Id: matches.player1Id,
              player2Id: matches.player2Id,
              player1Name: matches.player1Name,
              player2Name: matches.player2Name,
              outcome: matches.outcome,
              eventLogFingerprint: matches.eventLogFingerprint,
              createdAt: matches.createdAt,
              updatedAt: matches.updatedAt,
            })
            .from(matches)
            .where(eq(matches.status, 'completed'))
            .orderBy(desc(matches.createdAt))
            .limit(limit)
            .offset(offset),
      );

      return rows.map((row) => {
        const outcome = row.outcome as {
          winnerIndex?: number | null;
          victoryType?: string | null;
          turnNumber?: number | null;
        } | null;
        return {
          matchId: row.id,
          playerIds: [row.player1Id ?? null, row.player2Id ?? null],
          playerNames: [row.player1Name, row.player2Name],
          winnerIndex: outcome?.winnerIndex ?? null,
          victoryType: outcome?.victoryType ?? null,
          turnCount: outcome?.turnNumber ?? null,
          fingerprint: row.eventLogFingerprint ?? null,
          createdAt: row.createdAt.toISOString(),
          completedAt: row.updatedAt.toISOString(),
        };
      });
    } catch (err) {
      emitOtlpLog(SeverityNumber.ERROR, 'ERROR', 'Failed to get completed matches', {
        'db.operation': 'getCompletedMatches',
        'error.message': err instanceof Error ? err.message : String(err),
      });
      return [];
    }
  }

  async listCompletedMatchHistory(
    page: number,
    pageSize: number,
    playerId?: string,
  ): Promise<CompletedMatchHistoryPage> {
    const database = db;
    if (!database) return { matches: [], total: 0 };

    try {
      const offset = (page - 1) * pageSize;
      const whereClause = playerId
        ? and(
            eq(matches.status, 'completed'),
            isNotNull(matches.state),
            or(eq(matches.player1Id, playerId), eq(matches.player2Id, playerId)),
          )
        : and(eq(matches.status, 'completed'), isNotNull(matches.state));

      const [rows, totalRows] = await Promise.all([
        traceDbQuery(
          'db.matches.select_completed_history',
          { operation: 'SELECT', table: 'matches' },
          () =>
            database
              .select({
                id: matches.id,
                player1Name: matches.player1Name,
                player2Name: matches.player2Name,
                player1Id: matches.player1Id,
                player2Id: matches.player2Id,
                botStrategy: matches.botStrategy,
                state: matches.state,
                outcome: matches.outcome,
                createdAt: matches.createdAt,
                updatedAt: matches.updatedAt,
              })
              .from(matches)
              .where(whereClause)
              .orderBy(desc(matches.updatedAt))
              .limit(pageSize)
              .offset(offset),
        ),
        traceDbQuery(
          'db.matches.count_completed_history',
          { operation: 'SELECT', table: 'matches' },
          () =>
            database
              .select({ count: sql<number>`COUNT(*)::int` })
              .from(matches)
              .where(whereClause),
        ),
      ]);

      return {
        matches: rows.map(mapRowToCompletedHistoryEntry),
        total: totalRows[0]?.count ?? 0,
      };
    } catch (err) {
      emitOtlpLog(SeverityNumber.ERROR, 'ERROR', 'Failed to list completed match history', {
        'db.operation': 'listCompletedMatchHistory',
        'error.message': err instanceof Error ? err.message : String(err),
      });
      return { matches: [], total: 0 };
    }
  }

  async listActiveMatchesForUser(userId: string): Promise<UserActiveMatchSummary[]> {
    const database = db;
    if (!database) return [];

    try {
      const rows = await traceDbQuery(
        'db.matches.select_active_for_user',
        { operation: 'SELECT', table: 'matches' },
        () =>
          database
            .select()
            .from(matches)
            .where(or(eq(matches.player1Id, userId), eq(matches.player2Id, userId)))
            .orderBy(desc(matches.updatedAt)),
      );

      return rows
        .filter((row) => row.status === 'pending' || row.status === 'active')
        .map((row) => buildUserActiveMatchSummary(row, userId))
        .filter((row): row is UserActiveMatchSummary => row !== null);
    } catch (err) {
      emitOtlpLog(SeverityNumber.ERROR, 'ERROR', 'Failed to list active matches for user', {
        'db.operation': 'listActiveMatchesForUser',
        'error.message': err instanceof Error ? err.message : String(err),
        'user.id': userId,
      });
      return [];
    }
  }

  async listSpectatorMatches(): Promise<SpectatorMatchSummary[]> {
    const database = db;
    if (!database) return [];

    try {
      const rows = await traceDbQuery(
        'db.matches.select_spectator_lobby',
        { operation: 'SELECT', table: 'matches' },
        () =>
          database
            .select({
              id: matches.id,
              status: matches.status,
              player1Name: matches.player1Name,
              player2Name: matches.player2Name,
              player1Id: matches.player1Id,
              player2Id: matches.player2Id,
              botStrategy: matches.botStrategy,
              state: matches.state,
              createdAt: matches.createdAt,
              updatedAt: matches.updatedAt,
            })
            .from(matches)
            .where(or(eq(matches.status, 'pending'), eq(matches.status, 'active')))
            .orderBy(desc(matches.updatedAt)),
      );

      return rows
        .map((row): SpectatorMatchSummary | null => {
          const hasP1 = row.player1Name !== null;
          const hasP2 = row.player2Name !== null;
          if (!hasP1 && !hasP2) return null;
          const status = hasP1 && hasP2 && row.status === 'active' ? 'active' : 'waiting';
          if (status === 'waiting' && hasP1 && hasP2) return null;
          const state = row.state as GameState | null;

          const isPvP = row.botStrategy == null;
          const humanPlayerCount = isPvP ? (hasP1 ? 1 : 0) + (hasP2 ? 1 : 0) : 1;

          return {
            matchId: row.id,
            status,
            phase: status === 'active' ? (state?.phase ?? null) : null,
            turnNumber: status === 'active' ? (state?.turnNumber ?? null) : null,
            player1Name: row.player1Name,
            player2Name: row.player2Name,
            player1Id: row.player1Id,
            player2Id: row.player2Id,
            spectatorCount: 0,
            isPvP,
            humanPlayerCount,
            createdAt: row.createdAt.toISOString(),
            updatedAt: row.updatedAt.toISOString(),
          };
        })
        .filter((row): row is SpectatorMatchSummary => row !== null);
    } catch (err) {
      emitOtlpLog(SeverityNumber.ERROR, 'ERROR', 'Failed to list spectator matches', {
        'db.operation': 'listSpectatorMatches',
        'error.message': err instanceof Error ? err.message : String(err),
      });
      return [];
    }
  }

  async listAllActiveMatches(): Promise<MatchInstance[]> {
    const database = db;
    if (!database) return [];

    try {
      const rows = await traceDbQuery(
        'db.matches.select_all_active',
        { operation: 'SELECT', table: 'matches' },
        () =>
          database
            .select()
            .from(matches)
            .where(or(eq(matches.status, 'pending'), eq(matches.status, 'active')))
            .orderBy(desc(matches.updatedAt))
            .limit(100),
      );

      return rows.map(buildRecoveredMatch);
    } catch (err) {
      emitOtlpLog(SeverityNumber.ERROR, 'ERROR', 'Failed to list all active matches', {
        'db.operation': 'listAllActiveMatches',
        'error.message': err instanceof Error ? err.message : String(err),
      });
      return [];
    }
  }

  async listJoinableMatches(): Promise<MatchInstance[]> {
    const database = db;
    if (!database) return [];

    try {
      const rows = await traceDbQuery(
        'db.matches.select_joinable_lobby',
        { operation: 'SELECT', table: 'matches' },
        () =>
          database
            .select()
            .from(matches)
            .where(
              and(
                eq(matches.visibility, 'public_open'),
                eq(matches.publicStatus, 'open'),
                or(eq(matches.status, 'pending'), eq(matches.status, 'active')),
                sql`${matches.state} IS NULL OR NOT (${matches.state}->>'outcome' IS NOT NULL)`,
                or(
                  and(isNull(matches.player1Id), isNull(matches.player1Name)),
                  and(isNull(matches.player2Id), isNull(matches.player2Name)),
                ),
              ),
            )
            .orderBy(desc(matches.updatedAt)),
      );

      return rows.map(buildRecoveredMatch);
    } catch (err) {
      emitOtlpLog(SeverityNumber.ERROR, 'ERROR', 'Failed to list joinable matches', {
        'db.operation': 'listJoinableMatches',
        'error.message': err instanceof Error ? err.message : String(err),
      });
      return [];
    }
  }

  async countActiveMatchesByIp(ip: string): Promise<number> {
    const database = db;
    if (!database) return 0;

    try {
      const result = await traceDbQuery(
        'db.matches.count_by_ip',
        { operation: 'SELECT', table: 'matches' },
        () =>
          database
            .select({ count: count() })
            .from(matches)
            .where(
              and(
                eq(matches.creatorIp, ip),
                or(eq(matches.status, 'pending'), eq(matches.status, 'active')),
              ),
            ),
      );
      return result[0]?.count ?? 0;
    } catch (err) {
      emitOtlpLog(SeverityNumber.ERROR, 'ERROR', 'Failed to count active matches by IP', {
        'db.operation': 'countActiveMatchesByIp',
        'error.message': err instanceof Error ? err.message : String(err),
        'creator.ip': ip,
      });
      return 0;
    }
  }

  async saveEventLog(matchId: string, log: MatchEventLog): Promise<void> {
    const database = db;
    if (!database) return;

    try {
      await traceDbQuery(
        'db.matches.update_event_log',
        { operation: 'UPDATE', table: 'matches' },
        () =>
          database
            .update(matches)
            .set({ eventLog: log, eventLogFingerprint: log.fingerprint })
            .where(eq(matches.id, matchId)),
      );
    } catch (err) {
      emitOtlpLog(SeverityNumber.ERROR, 'ERROR', 'Failed to save event log', {
        'db.operation': 'saveEventLog',
        'error.message': err instanceof Error ? err.message : String(err),
      });
    }
  }

  async getEventLog(matchId: string): Promise<MatchEventLog | null> {
    const database = db;
    if (!database) return null;

    try {
      const result = await traceDbQuery(
        'db.matches.select_event_log',
        { operation: 'SELECT', table: 'matches' },
        () =>
          database
            .select({ eventLog: matches.eventLog })
            .from(matches)
            .where(eq(matches.id, matchId))
            .limit(1),
      );
      const row = result[0];
      if (!row?.eventLog) return null;
      return row.eventLog as MatchEventLog;
    } catch (err) {
      emitOtlpLog(SeverityNumber.ERROR, 'ERROR', 'Failed to get event log', {
        'db.operation': 'getEventLog',
        'error.message': err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  }

  async getMatch(matchId: string): Promise<MatchInstance | null> {
    const database = db;
    if (!database) return null;

    try {
      const result = await traceDbQuery(
        'db.matches.select_by_id',
        {
          operation: 'SELECT',
          table: 'matches',
        },
        () => database.select().from(matches).where(eq(matches.id, matchId)).limit(1),
      );
      if (result.length === 0) return null;

      const row = result[0];
      if (!row) return null;
      return buildRecoveredMatch(row);
    } catch (err) {
      emitOtlpLog(SeverityNumber.ERROR, 'ERROR', 'Failed to get match from database', {
        'db.operation': 'getMatch',
        'error.message': err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  }

  async saveTransactionLogEntry(
    matchId: string,
    sequenceNumber: number,
    entry: TransactionLogEntry,
    events: PhalanxEvent[],
  ): Promise<void> {
    const database = db;
    if (!database) return;

    try {
      await traceDbQuery(
        'db.transaction_logs.insert',
        { operation: 'INSERT', table: 'transaction_logs' },
        () =>
          database.insert(transactionLogs).values({
            matchId,
            sequenceNumber,
            action: entry.action,
            stateHashBefore: entry.stateHashBefore,
            stateHashAfter: entry.stateHashAfter,
            events,
          }),
      );
    } catch (err) {
      emitOtlpLog(SeverityNumber.ERROR, 'ERROR', 'Failed to save transaction log entry', {
        'db.operation': 'saveTransactionLogEntry',
        'error.message': err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  }

  async saveFinalStateHash(matchId: string, hash: string): Promise<void> {
    const database = db;
    if (!database) return;

    try {
      await traceDbQuery(
        'db.matches.update_final_hash',
        { operation: 'UPDATE', table: 'matches' },
        () => database.update(matches).set({ finalStateHash: hash }).where(eq(matches.id, matchId)),
      );
    } catch (err) {
      emitOtlpLog(SeverityNumber.ERROR, 'ERROR', 'Failed to save final state hash', {
        'db.operation': 'saveFinalStateHash',
        'error.message': err instanceof Error ? err.message : String(err),
      });
    }
  }

  async getFinalStateHash(matchId: string): Promise<string | null> {
    const database = db;
    if (!database) return null;

    try {
      const result = await traceDbQuery(
        'db.matches.select_final_hash',
        { operation: 'SELECT', table: 'matches' },
        () =>
          database
            .select({ finalStateHash: matches.finalStateHash })
            .from(matches)
            .where(eq(matches.id, matchId))
            .limit(1),
      );
      return result[0]?.finalStateHash ?? null;
    } catch (err) {
      emitOtlpLog(SeverityNumber.ERROR, 'ERROR', 'Failed to get final state hash', {
        'db.operation': 'getFinalStateHash',
        'error.message': err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  }

  /**
   * Verify hash chain continuity for a match's transaction log.
   * Each entry's stateHashBefore must equal the previous entry's stateHashAfter.
   */
  async verifyHashChain(matchId: string): Promise<{
    valid: boolean;
    actionCount: number;
    finalStateHash: string | null;
    error?: string;
    failedAtSequence?: number;
  }> {
    const database = db;
    if (!database)
      return {
        valid: false,
        actionCount: 0,
        finalStateHash: null,
        error: 'Database not available',
      };

    try {
      const rows = await traceDbQuery(
        'db.transaction_logs.select_hashes',
        { operation: 'SELECT', table: 'transaction_logs' },
        () =>
          database
            .select({
              sequenceNumber: transactionLogs.sequenceNumber,
              stateHashBefore: transactionLogs.stateHashBefore,
              stateHashAfter: transactionLogs.stateHashAfter,
            })
            .from(transactionLogs)
            .where(eq(transactionLogs.matchId, matchId))
            .orderBy(asc(transactionLogs.sequenceNumber)),
      );

      if (rows.length === 0) {
        return {
          valid: false,
          actionCount: 0,
          finalStateHash: null,
          error: 'No transaction log entries found',
        };
      }

      for (let i = 1; i < rows.length; i++) {
        const prev = rows[i - 1];
        const curr = rows[i];
        if (!prev || !curr) continue;
        if (curr.stateHashBefore !== prev.stateHashAfter) {
          recordHashDrift(matchId, curr.sequenceNumber, prev.stateHashAfter, curr.stateHashBefore);
          return {
            valid: false,
            actionCount: rows.length,
            finalStateHash: null,
            error: `Hash chain break at sequence ${curr.sequenceNumber}: expected ${prev.stateHashAfter}, got ${curr.stateHashBefore}`,
            failedAtSequence: curr.sequenceNumber,
          };
        }
      }

      const finalHash = rows.at(-1)?.stateHashAfter ?? null;
      return { valid: true, actionCount: rows.length, finalStateHash: finalHash };
    } catch (err) {
      emitOtlpLog(SeverityNumber.ERROR, 'ERROR', 'Failed to verify hash chain', {
        'db.operation': 'verifyHashChain',
        'error.message': err instanceof Error ? err.message : String(err),
      });
      return { valid: false, actionCount: 0, finalStateHash: null, error: 'Database query failed' };
    }
  }

  async listRecentlyExpiredPublicMatches(windowMs = 60 * 60 * 1000): Promise<
    {
      matchId: string;
      creatorUserId: string | null;
      creatorName: string | null;
      publicExpiresAt: Date | null;
      createdAt: Date;
      minPublicRating: number | null;
      maxPublicRating: number | null;
      minGamesPlayed: number | null;
      requiresEstablishedRating: boolean;
    }[]
  > {
    const database = db;
    if (!database) return [];
    const cutoff = new Date(Date.now() - windowMs);
    try {
      const rows = await traceDbQuery(
        'db.matches.list_recently_expired',
        { operation: 'SELECT', table: 'matches' },
        () =>
          database
            .select({
              matchId: matches.id,
              creatorUserId: matches.player1Id,
              creatorName: matches.player1Name,
              publicExpiresAt: matches.publicExpiresAt,
              createdAt: matches.createdAt,
              minPublicRating: matches.minPublicRating,
              maxPublicRating: matches.maxPublicRating,
              minGamesPlayed: matches.minGamesPlayed,
              requiresEstablishedRating: matches.requiresEstablishedRating,
            })
            .from(matches)
            .where(
              and(
                eq(matches.visibility, 'public_open'),
                eq(matches.publicStatus, 'expired'),
                sql`${matches.publicExpiresAt} > ${cutoff}`,
              ),
            )
            .orderBy(desc(matches.publicExpiresAt)),
      );
      return rows;
    } catch (err) {
      emitOtlpLog(SeverityNumber.ERROR, 'ERROR', 'Failed to list recently expired matches', {
        'db.operation': 'listRecentlyExpiredPublicMatches',
        'error.message': err instanceof Error ? err.message : String(err),
      });
      return [];
    }
  }

  async expirePublicOpenMatches(): Promise<number> {
    const database = db;
    if (!database) return 0;

    try {
      const rows = await traceDbQuery(
        'db.matches.expire_public_open',
        { operation: 'UPDATE', table: 'matches' },
        () =>
          database
            .update(matches)
            .set({ publicStatus: 'expired', updatedAt: new Date() })
            .where(
              and(
                eq(matches.visibility, 'public_open'),
                eq(matches.publicStatus, 'open'),
                eq(matches.status, 'pending'),
                lt(matches.publicExpiresAt, new Date()),
              ),
            )
            .returning({ id: matches.id }),
      );
      return rows.length;
    } catch (err) {
      emitOtlpLog(SeverityNumber.ERROR, 'ERROR', 'Failed to expire public open matches', {
        'db.operation': 'expirePublicOpenMatches',
        'error.message': err instanceof Error ? err.message : String(err),
      });
      return 0;
    }
  }

  async incrementMatchesCreated(userId: string): Promise<void> {
    const database = db;
    if (!database) return;

    try {
      await traceDbQuery(
        'db.users.increment_matches_created',
        { operation: 'UPDATE', table: 'users' },
        () =>
          database
            .update(users)
            .set({
              matchesCreated: sql`${users.matchesCreated} + 1`,
              updatedAt: new Date(),
            })
            .where(eq(users.id, userId)),
      );
    } catch (err) {
      emitOtlpLog(SeverityNumber.ERROR, 'ERROR', 'Failed to increment matchesCreated', {
        'db.operation': 'incrementMatchesCreated',
        'error.message': err instanceof Error ? err.message : String(err),
      });
    }
  }

  async incrementSuccessfulStarts(userId: string): Promise<void> {
    const database = db;
    if (!database) return;

    try {
      await traceDbQuery(
        'db.users.increment_successful_starts',
        { operation: 'UPDATE', table: 'users' },
        () =>
          database
            .update(users)
            .set({
              successfulStarts: sql`${users.successfulStarts} + 1`,
              updatedAt: new Date(),
            })
            .where(eq(users.id, userId)),
      );
    } catch (err) {
      emitOtlpLog(SeverityNumber.ERROR, 'ERROR', 'Failed to increment successfulStarts', {
        'db.operation': 'incrementSuccessfulStarts',
        'error.message': err instanceof Error ? err.message : String(err),
      });
    }
  }

  async cancelPendingMatch(matchId: string, userId: string): Promise<boolean> {
    const database = db;
    if (!database) return false;

    try {
      const rows = await traceDbQuery(
        'db.matches.cancel_pending',
        { operation: 'UPDATE', table: 'matches' },
        () =>
          database
            .update(matches)
            .set({ status: 'cancelled', updatedAt: new Date() })
            .where(
              and(
                eq(matches.id, matchId),
                or(eq(matches.status, 'pending'), eq(matches.status, 'active')),
                or(eq(matches.player1Id, userId), eq(matches.player2Id, userId)),
                isNull(matches.state),
              ),
            )
            .returning({ id: matches.id }),
      );
      return rows.length > 0;
    } catch (err) {
      emitOtlpLog(SeverityNumber.ERROR, 'ERROR', 'Failed to cancel pending match', {
        'db.operation': 'cancelPendingMatch',
        'error.message': err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }

  async forceTerminateMatch(matchId: string): Promise<boolean> {
    const database = db;
    if (!database) return false;

    try {
      const rows = await traceDbQuery(
        'db.matches.force_terminate',
        { operation: 'UPDATE', table: 'matches' },
        () =>
          database
            .update(matches)
            .set({ status: 'cancelled', updatedAt: new Date() })
            .where(
              and(
                eq(matches.id, matchId),
                or(eq(matches.status, 'pending'), eq(matches.status, 'active')),
              ),
            )
            .returning({ id: matches.id }),
      );
      return rows.length > 0;
    } catch (err) {
      emitOtlpLog(SeverityNumber.ERROR, 'ERROR', 'Failed to force terminate match', {
        'db.operation': 'forceTerminateMatch',
        'error.message': err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }

  async getTransactionLog(matchId: string): Promise<TransactionLogEntry[]> {
    const database = db;
    if (!database) return [];

    try {
      const rows = await traceDbQuery(
        'db.transaction_logs.select_by_match',
        { operation: 'SELECT', table: 'transaction_logs' },
        () =>
          database
            .select()
            .from(transactionLogs)
            .where(eq(transactionLogs.matchId, matchId))
            .orderBy(asc(transactionLogs.sequenceNumber)),
      );

      return rows.map((row) => ({
        sequenceNumber: row.sequenceNumber,
        action: row.action as Action,
        stateHashBefore: row.stateHashBefore,
        stateHashAfter: row.stateHashAfter,
        timestamp: row.createdAt.toISOString(),
        details:
          (row.events as PhalanxEvent[]).find((e) => e.type === 'functional_update')?.payload ?? {},
      })) as unknown as TransactionLogEntry[];
    } catch (err) {
      emitOtlpLog(SeverityNumber.ERROR, 'ERROR', 'Failed to get transaction log', {
        'db.operation': 'getTransactionLog',
        'error.message': err instanceof Error ? err.message : String(err),
      });
      return [];
    }
  }

  async favoriteMatch(userId: string, matchId: string): Promise<void> {
    const database = db;
    if (!database) return;

    await traceDbQuery(
      'db.match_favorites.insert',
      { operation: 'INSERT', table: 'match_favorites' },
      () => database.insert(matchFavorites).values({ userId, matchId }).onConflictDoNothing(),
    );
  }

  async unfavoriteMatch(userId: string, matchId: string): Promise<void> {
    const database = db;
    if (!database) return;

    await traceDbQuery(
      'db.match_favorites.delete',
      { operation: 'DELETE', table: 'match_favorites' },
      () =>
        database
          .delete(matchFavorites)
          .where(and(eq(matchFavorites.userId, userId), eq(matchFavorites.matchId, matchId))),
    );
  }

  async isFavorited(userId: string, matchId: string): Promise<boolean> {
    const database = db;
    if (!database) return false;

    const rows = await database
      .select({ count: count() })
      .from(matchFavorites)
      .where(and(eq(matchFavorites.userId, userId), eq(matchFavorites.matchId, matchId)));
    return (rows[0]?.count ?? 0) > 0;
  }

  async listUserFavorites(userId: string): Promise<SpectatorMatchSummary[]> {
    const database = db;
    if (!database) return [];

    try {
      const rows = await traceDbQuery(
        'db.match_favorites.select_for_user',
        { operation: 'SELECT', table: 'matches' },
        () =>
          database
            .select({
              id: matches.id,
              status: matches.status,
              player1Name: matches.player1Name,
              player2Name: matches.player2Name,
              player1Id: matches.player1Id,
              player2Id: matches.player2Id,
              botStrategy: matches.botStrategy,
              state: matches.state,
              createdAt: matches.createdAt,
              updatedAt: matches.updatedAt,
            })
            .from(matches)
            .innerJoin(matchFavorites, eq(matches.id, matchFavorites.matchId))
            .where(eq(matchFavorites.userId, userId))
            .orderBy(desc(matchFavorites.createdAt)),
      );

      return rows.map((row) => {
        const gs = row.state as GameState | null;

        return {
          matchId: row.id,
          status: row.status as 'waiting' | 'active',
          phase: gs?.phase ?? null,
          turnNumber: gs?.turnNumber ?? null,
          player1Name: row.player1Name,
          player2Name: row.player2Name,
          player1Id: row.player1Id,
          player2Id: row.player2Id,
          spectatorCount: 0, // Filled in by manager from in-memory if possible
          isPvP: row.botStrategy == null,
          humanPlayerCount: row.botStrategy == null ? 2 : 1,
          createdAt: row.createdAt.toISOString(),
          updatedAt: row.updatedAt.toISOString(),
        };
      });
    } catch (err) {
      emitOtlpLog(SeverityNumber.ERROR, 'ERROR', 'Failed to list user favorites', {
        'db.operation': 'listUserFavorites',
        'error.message': err instanceof Error ? err.message : String(err),
      });
      return [];
    }
  }

  async rateMatch(userId: string, matchId: string, rating: number): Promise<void> {
    const database = db;
    if (!database) return;

    await traceDbQuery(
      'db.match_ratings.upsert',
      { operation: 'UPSERT', table: 'match_ratings' },
      () =>
        database
          .insert(matchRatings)
          .values({ userId, matchId, rating })
          .onConflictDoUpdate({
            target: [matchRatings.userId, matchRatings.matchId],
            set: { rating, updatedAt: new Date() },
          }),
    );
  }

  async getMatchSocialStats(matchId: string) {
    const database = db;
    if (!database) return { averageRating: 0, totalRatings: 0, favoriteCount: 0 };

    const [ratingResult, favoriteResult] = await Promise.all([
      database
        .select({
          averageRating: avg(matchRatings.rating),
          totalRatings: count(matchRatings.userId),
        })
        .from(matchRatings)
        .where(eq(matchRatings.matchId, matchId)),
      database
        .select({ count: count() })
        .from(matchFavorites)
        .where(eq(matchFavorites.matchId, matchId)),
    ]);

    return {
      averageRating: Number(ratingResult[0]?.averageRating ?? 0),
      totalRatings: ratingResult[0]?.totalRatings ?? 0,
      favoriteCount: favoriteResult[0]?.count ?? 0,
    };
  }

  async addComment(params: {
    userId: string;
    matchId: string;
    content: string;
    step?: number;
  }): Promise<void> {
    const database = db;
    if (!database) return;

    await traceDbQuery(
      'db.match_comments.insert',
      { operation: 'INSERT', table: 'match_comments' },
      () =>
        database.insert(matchComments).values({
          userId: params.userId,
          matchId: params.matchId,
          content: params.content,
          step: params.step,
        }),
    );
  }

  async archiveMatchPayload(matchId: string): Promise<boolean> {
    const database = db;
    if (!database) return false;

    try {
      const source = await traceDbQuery(
        'db.matches.select_payload_for_archive',
        { operation: 'SELECT', table: 'matches' },
        () =>
          database
            .select({
              state: matches.state,
              actionHistory: matches.actionHistory,
              transactionLog: matches.transactionLog,
              eventLog: matches.eventLog,
            })
            .from(matches)
            .where(eq(matches.id, matchId))
            .limit(1),
      );

      const row = source[0];
      if (!row) return false;

      await traceDbQuery(
        'db.match_payloads.insert',
        { operation: 'INSERT', table: 'match_payloads' },
        () =>
          database
            .insert(matchPayloads)
            .values({
              matchId,
              state: row.state,
              actionHistory: row.actionHistory,
              transactionLog: row.transactionLog,
              eventLog: row.eventLog,
            })
            .onConflictDoNothing(),
      );

      await traceDbQuery(
        'db.matches.clear_payload_columns',
        { operation: 'UPDATE', table: 'matches' },
        () =>
          database
            .update(matches)
            .set({
              state: null,
              actionHistory: sql`'[]'::jsonb`,
              transactionLog: sql`'[]'::jsonb`,
              eventLog: null,
              updatedAt: new Date(),
            })
            .where(eq(matches.id, matchId)),
      );

      return true;
    } catch (err) {
      emitOtlpLog(SeverityNumber.ERROR, 'ERROR', 'Failed to archive match payload', {
        'db.operation': 'archiveMatchPayload',
        'error.message': err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }

  async getMatchComments(matchId: string) {
    const database = db;
    if (!database) return [];

    const rows = await traceDbQuery(
      'db.match_comments.select_by_match',
      { operation: 'SELECT', table: 'match_comments' },
      () =>
        database
          .select({
            id: matchComments.id,
            userId: matchComments.userId,
            gamertag: users.gamertag,
            avatarIcon: users.avatarIcon,
            content: matchComments.content,
            step: matchComments.step,
            isRemoved: matchComments.isRemoved,
            createdAt: matchComments.createdAt,
          })
          .from(matchComments)
          .innerJoin(users, eq(matchComments.userId, users.id))
          .where(eq(matchComments.matchId, matchId))
          .orderBy(asc(matchComments.step), asc(matchComments.createdAt)),
    );

    return rows.map((r) => ({
      ...r,
      createdAt: r.createdAt.toISOString(),
    }));
  }

  async adminSearchUsers(query: string): Promise<Record<string, unknown>[]> {
    const database = db;
    if (!database) return [];

    return await traceDbQuery(
      'db.users.admin_search',
      { operation: 'SELECT', table: 'users' },
      () =>
        database
          .select({
            id: users.id,
            gamertag: users.gamertag,
            suffix: users.suffix,
            email: users.email,
            elo: users.elo,
            createdAt: users.createdAt,
            isAdmin: users.isAdmin,
          })
          .from(users)
          .where(
            or(
              sql`LOWER(${users.gamertag}) LIKE LOWER(${'%' + query + '%'})`,
              sql`LOWER(${users.email}) LIKE LOWER(${'%' + query + '%'})`,
              // Only try UUID match if query looks like one
              query.length === 36 ? eq(users.id, query) : sql`false`,
            ),
          )
          .limit(50),
    );
  }

  async adminGetDeepStats() {
    const database = db;
    if (!database) return null;

    const [totalUsers, totalMatches, suitDistribution] = await Promise.all([
      database.select({ count: count() }).from(users),
      database.select({ count: count() }).from(matches),
      database
        .select({ suit: users.favoriteSuit, count: count() })
        .from(users)
        .groupBy(users.favoriteSuit),
    ]);

    return {
      totalUsers: totalUsers[0]?.count ?? 0,
      totalMatches: totalMatches[0]?.count ?? 0,
      suitDistribution,
    };
  }

  async adminGetDbInsights() {
    const database = db;
    if (!database) return null;

    return await traceDbQuery(
      'db.stats.insights',
      { operation: 'SELECT', table: 'pg_catalog' },
      async () => {
        // Active connections by state
        const connections = await database.execute(
          sql`SELECT count(*)::int as count, state FROM pg_stat_activity WHERE state IS NOT NULL GROUP BY state`,
        );

        // Table sizes
        const tableSizes = await database.execute(
          sql`SELECT relname as name, pg_total_relation_size(relid) as size_bytes FROM pg_stat_user_tables ORDER BY pg_total_relation_size(relid) DESC LIMIT 20`,
        );

        // Index usage
        const indexStats = await database.execute(
          sql`SELECT relname as name, idx_scan, seq_scan, n_tup_ins, n_tup_upd, n_tup_del FROM pg_stat_user_tables ORDER BY (idx_scan + seq_scan) DESC LIMIT 20`,
        );

        // Check for pg_stat_statements
        const hasStatStatements = await database.execute(
          sql`SELECT count(*)::int as count FROM pg_extension WHERE extname = 'pg_stat_statements'`,
        );

        let slowQueries: unknown[] = [];
        if (Number(hasStatStatements[0]?.count ?? 0) > 0) {
          slowQueries = await database.execute(
            sql`SELECT query, calls, total_exec_time as total_time, mean_exec_time as mean_time FROM pg_stat_statements ORDER BY total_exec_time DESC LIMIT 10`,
          );
        }

        return {
          connections,
          tableSizes: tableSizes.map((t) => ({
            name: String(t.name),
            sizeBytes: Number(t.size_bytes),
          })),
          indexStats,
          slowQueries,
        };
      },
    );
  }

  async adminSearchMatchSummaries(query: string): Promise<Record<string, unknown>[]> {
    const database = db;
    if (!database) return [];

    return await traceDbQuery(
      'db.match_embeddings.admin_search',
      { operation: 'SELECT', table: 'match_embeddings' },
      () =>
        database
          .select({
            matchId: matchEmbeddings.matchId,
            summary: matchEmbeddings.summary,
            metadata: matchEmbeddings.metadata,
            createdAt: matchEmbeddings.createdAt,
          })
          .from(matchEmbeddings)
          .where(sql`LOWER(${matchEmbeddings.summary}) LIKE LOWER(${'%' + query + '%'})`)
          .limit(50),
    );
  }
  async rollbackMatch(matchId: string, targetSequenceNumber: number): Promise<boolean> {
    const database = db;
    if (!database) return false;

    return await database.transaction(async (tx) => {
      // 1. Verify target sequence exists
      const [targetAction] = await tx
        .select()
        .from(matchActions)
        .where(
          and(
            eq(matchActions.matchId, matchId),
            eq(matchActions.sequenceNumber, targetSequenceNumber),
          ),
        )
        .limit(1);

      if (!targetAction) return false;

      // 2. Truncate match_actions (Ledger)
      await tx
        .delete(matchActions)
        .where(
          and(
            eq(matchActions.matchId, matchId),
            gt(matchActions.sequenceNumber, targetSequenceNumber),
          ),
        );

      // 3. Update matches table
      const [matchRow] = await tx.select().from(matches).where(eq(matches.id, matchId)).limit(1);
      if (!matchRow) return false;

      const txLog = (matchRow.transactionLog as TransactionLogEntry[]).slice(
        0,
        targetSequenceNumber + 1,
      );
      const actionHist = (matchRow.actionHistory as Action[]).slice(0, targetSequenceNumber + 1);

      await tx
        .update(matches)
        .set({
          status:
            matchRow.status === 'completed' || matchRow.status === 'cancelled'
              ? 'active'
              : matchRow.status,
          transactionLog: txLog,
          actionHistory: actionHist,
          // We set state to null to force rehydration from the ledger on next load
          state: null,
          outcome: null,
          updatedAt: new Date(),
        })
        .where(eq(matches.id, matchId));

      return true;
    });
  }
}
