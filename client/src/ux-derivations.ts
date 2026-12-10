import type {
  Action,
  BattlefieldCard,
  Card,
  GameState,
  GridPosition,
  TurningPointSummary,
} from '@phalanxduel/shared';
import { isGameOver, isReinforcementPhase } from '@phalanxduel/shared';

export interface PendingActionEntry {
  action: Action;
  sentAt: number;
  targetPosition?: GridPosition;
}

export interface OptimisticView {
  pendingHandCardIds: Set<string>;
  pendingPlacements: Map<string, { card: Card; entry: PendingActionEntry }>;
  pendingAttack: Extract<Action, { type: 'attack' }> | null;
  isInputLocked: boolean;
  nextReinforceRow: number | null;
  effectiveValidActions: Action[];
}

export type WaitBannerKind =
  | 'syncing-quiet'
  | 'syncing'
  | 'syncing-slow'
  | 'syncing-reconnecting'
  | 'opponent-disconnected'
  | 'opponent-thinking'
  | 'opponent-idle-countdown';

export interface WaitBannerState {
  kind: WaitBannerKind;
  label: string;
  elapsedMs: number;
  remainingMs?: number;
  tip: string | null;
}

export const TACTICAL_WAIT_TIPS: readonly string[] = [
  'Tip: Diamond front-row cards double incoming overflow damage absorption.',
  'Tip: Hearts grant death-shield protection to the card behind them.',
  'Tip: Clubs deal 2x overflow damage when breaking through to the back row.',
  'Tip: Spades deal 2x direct LP damage when attacking an open column.',
  'Tip: Aces are invulnerable to face cards and numbered ranks below 10.',
  'Tip: Your move is locked in — no need to click again while syncing.',
];

export function formatWaitDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.ceil(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${seconds.toString().padStart(2, '0')}`;
}

function posKey(row: number, col: number): string {
  return `${row}:${col}`;
}

function findNextEmptyRowInColumn(params: {
  battlefield: (BattlefieldCard | null)[];
  col: number;
  rows: number;
  columns: number;
  pendingPlacements: Map<string, { card: Card; entry: PendingActionEntry }>;
}): number | null {
  const { battlefield, col, rows, columns, pendingPlacements } = params;
  for (let row = 0; row < rows; row++) {
    const occupied = battlefield[row * columns + col] !== null;
    const pending = pendingPlacements.has(posKey(row, col));
    if (!occupied && !pending) {
      return row;
    }
  }
  return null;
}

function isPendingEntryCommitted(params: {
  entry: PendingActionEntry;
  gs: GameState;
  playerIndex: number;
  validActions: Action[];
  handIds: Set<string>;
  logTimestamps: Set<string>;
}): boolean {
  const { entry, gs, playerIndex, validActions, handIds, logTimestamps } = params;
  const { action } = entry;
  if ('timestamp' in action && action.timestamp && logTimestamps.has(action.timestamp)) {
    return true;
  }

  switch (action.type) {
    case 'deploy':
    case 'reinforce':
      return !handIds.has(action.cardId);
    case 'attack':
      return gs.activePlayerIndex !== playerIndex || gs.phase !== 'AttackPhase';
    case 'pass':
      return gs.activePlayerIndex !== playerIndex;
    case 'quickDeploy':
      return gs.phase !== 'DeploymentPhase' || !validActions.some((a) => a.type === 'quickDeploy');
    case 'forfeit':
      return isGameOver(gs);
    default:
      return false;
  }
}

/**
 * Reconciles queued pending actions against a newly received authoritative GameState.
 * Only drops leading entries with clear state/log evidence of commit so out-of-order
 * or reconnect-delayed states never discard unapplied moves prematurely.
 */
export function reconcilePendingActions(
  pendingActions: PendingActionEntry[] = [],
  gs: GameState | null,
  playerIndex: number | null,
  validActions: Action[],
): PendingActionEntry[] {
  if (pendingActions.length === 0 || !gs || playerIndex === null || isGameOver(gs)) {
    return [];
  }

  const player = gs.players[playerIndex];
  if (!player) return [];

  const handIds = new Set(player.hand.map((c) => c.id));
  const logTimestamps = new Set<string>();
  const recentLogs = (gs.transactionLog ?? []).slice(-12);
  for (const logEntry of recentLogs) {
    if (
      'playerIndex' in logEntry.action &&
      logEntry.action.playerIndex === playerIndex &&
      logEntry.action.timestamp
    ) {
      logTimestamps.add(logEntry.action.timestamp);
    }
  }

  let dropCount = 0;
  while (dropCount < pendingActions.length) {
    const entry = pendingActions[dropCount]!;
    if (
      isPendingEntryCommitted({
        entry,
        gs,
        playerIndex,
        validActions,
        handIds,
        logTimestamps,
      })
    ) {
      dropCount++;
    } else {
      break;
    }
  }

  return dropCount === 0 ? pendingActions : pendingActions.slice(dropCount);
}

function applyPendingEntryToView(params: {
  entry: PendingActionEntry;
  gs: GameState;
  battlefield: (BattlefieldCard | null)[];
  handById: Map<string, Card>;
  pendingHandCardIds: Set<string>;
  pendingPlacements: Map<string, { card: Card; entry: PendingActionEntry }>;
}): { pendingAttack: Extract<Action, { type: 'attack' }> | null; locksTurn: boolean } {
  const { entry, gs, battlefield, handById, pendingHandCardIds, pendingPlacements } = params;
  const { action } = entry;
  const { rows, columns } = gs.params;

  if (action.type === 'deploy') {
    pendingHandCardIds.add(action.cardId);
    const card = handById.get(action.cardId);
    const targetRow =
      entry.targetPosition?.row ??
      findNextEmptyRowInColumn({
        battlefield,
        col: action.column,
        rows,
        columns,
        pendingPlacements,
      });
    if (card && targetRow !== null) {
      pendingPlacements.set(posKey(targetRow, action.column), { card, entry });
    }
    return { pendingAttack: null, locksTurn: true };
  }

  if (action.type === 'reinforce') {
    pendingHandCardIds.add(action.cardId);
    const card = handById.get(action.cardId);
    const col = entry.targetPosition?.col ?? gs.reinforcement?.column;
    if (col !== undefined) {
      const targetRow =
        entry.targetPosition?.row ??
        findNextEmptyRowInColumn({
          battlefield,
          col,
          rows,
          columns,
          pendingPlacements,
        });
      if (card && targetRow !== null) {
        pendingPlacements.set(posKey(targetRow, col), { card, entry });
      }
    }
    return { pendingAttack: null, locksTurn: false };
  }

  if (action.type === 'attack') {
    return { pendingAttack: action, locksTurn: true };
  }

  return { pendingAttack: null, locksTurn: true };
}

/**
 * Derives a purely visual optimistic projection from pendingActions without mutating GameState.
 */
export function deriveOptimisticView(
  gs: GameState | null,
  playerIndex: number | null,
  pendingActions: PendingActionEntry[] = [],
  validActions: Action[] = [],
): OptimisticView {
  const pendingHandCardIds = new Set<string>();
  const pendingPlacements = new Map<string, { card: Card; entry: PendingActionEntry }>();
  let pendingAttack: Extract<Action, { type: 'attack' }> | null = null;
  let isInputLocked = false;

  if (!gs || playerIndex === null || pendingActions.length === 0) {
    const nextReinforceRow =
      gs && isReinforcementPhase(gs) && gs.reinforcement
        ? findNextEmptyRowInColumn({
            battlefield: gs.players[playerIndex ?? 0]?.battlefield ?? [],
            col: gs.reinforcement.column,
            rows: gs.params.rows,
            columns: gs.params.columns,
            pendingPlacements,
          })
        : null;
    return {
      pendingHandCardIds,
      pendingPlacements,
      pendingAttack,
      isInputLocked,
      nextReinforceRow,
      effectiveValidActions: validActions,
    };
  }

  const player = gs.players[playerIndex];
  const battlefield = player?.battlefield ?? [];
  const handById = new Map((player?.hand ?? []).map((c) => [c.id, c]));

  for (const entry of pendingActions) {
    const applied = applyPendingEntryToView({
      entry,
      gs,
      battlefield,
      handById,
      pendingHandCardIds,
      pendingPlacements,
    });
    if (applied.pendingAttack) pendingAttack = applied.pendingAttack;
    if (applied.locksTurn) isInputLocked = true;
  }

  let nextReinforceRow: number | null = null;
  if (isReinforcementPhase(gs) && gs.reinforcement) {
    nextReinforceRow = findNextEmptyRowInColumn({
      battlefield,
      col: gs.reinforcement.column,
      rows: gs.params.rows,
      columns: gs.params.columns,
      pendingPlacements,
    });
    const hasRemainingCards = (player?.hand ?? []).some((c) => !pendingHandCardIds.has(c.id));
    if (nextReinforceRow === null || !hasRemainingCards) {
      isInputLocked = true;
    }
  }

  const effectiveValidActions = isInputLocked
    ? []
    : validActions.filter(
        (action) => !('cardId' in action && pendingHandCardIds.has(action.cardId)),
      );

  return {
    pendingHandCardIds,
    pendingPlacements,
    pendingAttack,
    isInputLocked,
    nextReinforceRow,
    effectiveValidActions,
  };
}

/**
 * Derives the unified non-blocking wait/countdown/tip banner state.
 */
export function deriveWaitBannerState(params: {
  now: number;
  connectionState: 'CONNECTING' | 'OPEN' | 'DISCONNECTED';
  pendingActions?: PendingActionEntry[];
  gs: GameState | null;
  playerIndex: number | null;
  isSpectator: boolean;
  opponentDisconnectedAt?: number | null;
  turnChangedAt?: number | null;
  reconnectWindowMs: number;
  inactivityForfeitWindowMs: number;
}): WaitBannerState | null {
  const {
    now,
    connectionState,
    pendingActions = [],
    gs,
    playerIndex,
    isSpectator,
    opponentDisconnectedAt = null,
    turnChangedAt = null,
    reconnectWindowMs,
    inactivityForfeitWindowMs,
  } = params;

  if (pendingActions.length > 0) {
    const oldestSentAt = pendingActions[0]!.sentAt;
    const elapsedMs = Math.max(0, now - oldestSentAt);
    const count = pendingActions.length;

    if (connectionState !== 'OPEN') {
      const tipIndex = Math.floor(elapsedMs / 7000) % TACTICAL_WAIT_TIPS.length;
      return {
        kind: 'syncing-reconnecting',
        label: count > 1 ? `RECONNECTING · ${count} MOVES QUEUED` : 'RECONNECTING · MOVE LOCKED IN',
        elapsedMs,
        tip: TACTICAL_WAIT_TIPS[tipIndex] ?? null,
      };
    }

    if (elapsedMs < 600) {
      return {
        kind: 'syncing-quiet',
        label: count > 1 ? `SYNCING ${count} MOVES` : 'SYNCING',
        elapsedMs,
        tip: null,
      };
    }

    if (elapsedMs < 4000) {
      return {
        kind: 'syncing',
        label: count > 1 ? `SYNCING ${count} MOVES...` : 'SYNCING MOVE...',
        elapsedMs,
        tip: null,
      };
    }

    const tipIndex = Math.floor((elapsedMs - 4000) / 7000) % TACTICAL_WAIT_TIPS.length;
    return {
      kind: 'syncing-slow',
      label:
        count > 1 ? `WAITING FOR SERVER (${count} QUEUED)` : 'WAITING FOR SERVER · MOVE LOCKED IN',
      elapsedMs,
      tip: TACTICAL_WAIT_TIPS[tipIndex] ?? null,
    };
  }

  if (!gs || isGameOver(gs)) {
    return null;
  }

  if (opponentDisconnectedAt !== null) {
    const elapsedMs = Math.max(0, now - opponentDisconnectedAt);
    const remainingMs = Math.max(0, reconnectWindowMs - elapsedMs);
    const tipIndex = Math.floor(elapsedMs / 8000) % TACTICAL_WAIT_TIPS.length;
    return {
      kind: 'opponent-disconnected',
      label: 'OPPONENT DISCONNECTED · AUTO-FORFEIT IN',
      elapsedMs,
      remainingMs,
      tip: elapsedMs >= 4000 ? (TACTICAL_WAIT_TIPS[tipIndex] ?? null) : null,
    };
  }

  if (
    !isSpectator &&
    playerIndex !== null &&
    gs.activePlayerIndex !== playerIndex &&
    turnChangedAt
  ) {
    const elapsedMs = Math.max(0, now - turnChangedAt);
    if (elapsedMs < 15_000) {
      return null;
    }
    if (elapsedMs < 120_000) {
      const tipIndex = Math.floor((elapsedMs - 15_000) / 9000) % TACTICAL_WAIT_TIPS.length;
      return {
        kind: 'opponent-thinking',
        label: 'WAITING FOR OPPONENT',
        elapsedMs,
        tip: TACTICAL_WAIT_TIPS[tipIndex] ?? null,
      };
    }
    const remainingMs = Math.max(0, inactivityForfeitWindowMs - elapsedMs);
    const tipIndex = Math.floor((elapsedMs - 120_000) / 10_000) % TACTICAL_WAIT_TIPS.length;
    return {
      kind: 'opponent-idle-countdown',
      label: 'OPPONENT IDLE · INACTIVITY FORFEIT IN',
      elapsedMs,
      remainingMs,
      tip: TACTICAL_WAIT_TIPS[tipIndex] ?? null,
    };
  }

  return null;
}

const DEFAULT_QUICK_MATCH_NAME = 'OPERATIVE';

export function getQuickMatchOperativeId(operativeId: string | null | undefined): string {
  const trimmed = operativeId?.trim() ?? '';
  return trimmed.length > 0 ? trimmed : DEFAULT_QUICK_MATCH_NAME;
}

export function getQuickMatchPlayerName(playerName: string | null | undefined): string {
  return getQuickMatchOperativeId(playerName);
}

export function formatShareText(
  gs: GameState,
  turningPoint: TurningPointSummary | null,
  currentUrl: string,
  playerIndex: number | null,
): string {
  const outcome = gs.outcome ?? null;
  const resultLabel =
    outcome?.winnerIndex === null
      ? 'Draw'
      : outcome && playerIndex !== null
        ? outcome.winnerIndex === playerIndex
          ? 'Win'
          : 'Loss'
        : outcome
          ? 'Win/Loss'
          : 'Pending';

  const resultTurn = outcome ? outcome.turnNumber : (turningPoint?.turnNumber ?? gs.turnNumber);
  const turningPointLine = turningPoint
    ? `Turning Point: Turn ${turningPoint.turnNumber} — ${turningPoint.label}`
    : 'Turning Point: unavailable';

  return [
    'Phalanx Duel',
    `Result: ${resultLabel} on Turn ${resultTurn}`,
    turningPointLine,
    currentUrl,
  ].join('\n');
}
