import { describe, it, expect } from 'vitest';
import type { GameState } from '@phalanxduel/shared';
import {
  deriveOptimisticView,
  deriveWaitBannerState,
  formatShareText,
  formatWaitDuration,
  getQuickMatchPlayerName,
  reconcilePendingActions,
  type PendingActionEntry,
} from '../src/ux-derivations';
import { selectTurningPoint } from '@phalanxduel/shared';
import type { TransactionLogEntry, CombatLogEntry, Action } from '@phalanxduel/shared';

function makePlayer(name: string, battlefield: unknown[] = [], lp = 20) {
  return {
    player: { name },
    lifepoints: lp,
    hand: [],
    drawpile: [],
    drawpileCount: 0,
    handCount: 0,
    battlefield,
    discardPile: [],
  };
}

function makeCombat(overrides: Partial<CombatLogEntry>): CombatLogEntry {
  return {
    turnNumber: 3,
    attackerPlayerIndex: 0,
    attackerCard: { id: 'atk', face: 'T', suit: 'spades', value: 10, type: 'number' },
    targetColumn: 0,
    baseDamage: 10,
    totalLpDamage: 0,
    steps: [],
    ...overrides,
  };
}

function attackEntry(combat: CombatLogEntry, sequenceNumber = 1): TransactionLogEntry {
  return {
    sequenceNumber,
    action: {
      type: 'attack',
      playerIndex: 0,
      attackingColumn: 0,
      defendingColumn: combat.targetColumn,
      timestamp: '2026-04-24T00:00:00.000Z',
    } as Action,
    stateHashBefore: 'before',
    stateHashAfter: 'after',
    timestamp: '2026-04-24T00:00:00.000Z',
    details: {
      type: 'attack',
      combat,
      reinforcementTriggered: false,
      victoryTriggered: false,
    },
  } as TransactionLogEntry;
}

function makeState(entries: TransactionLogEntry[], overrides: Partial<GameState> = {}): GameState {
  return {
    matchId: '11111111-1111-1111-1111-111111111111',
    specVersion: '1.0',
    params: {
      rows: 2,
      columns: 4,
      modePassRules: { maxConsecutivePasses: 3, maxTotalPassesPerPlayer: 5 },
      modeDamagePersistence: 'cumulative',
      modeVictory: 'standard',
      classicDeployment: true,
      initialDraw: 12,
      maxHandSize: 4,
      startingLifepoints: 20,
    },
    turnNumber: 3,
    phase: 'AttackPhase',
    activePlayerIndex: 0,
    players: [
      makePlayer('Alice', Array(8).fill(null), 20),
      makePlayer('Bob', Array(8).fill(null), 20),
    ],
    transactionLog: entries,
    outcome: { winnerIndex: 0, victoryType: 'lpDepletion', turnNumber: 8 },
    ...overrides,
  } as GameState;
}

describe('ux derivations', () => {
  it('defaults quick match names safely', () => {
    expect(getQuickMatchPlayerName('')).toBe('OPERATIVE');
    expect(getQuickMatchPlayerName('  ')).toBe('OPERATIVE');
    expect(getQuickMatchPlayerName('Nova')).toBe('Nova');
  });

  it('selectTurningPoint (from shared) identifies first LP-damage turn', () => {
    const combat = makeCombat({
      turnNumber: 6,
      totalLpDamage: 5,
      steps: [{ target: 'playerLp', damage: 5, lpBefore: 10, lpAfter: 5 }],
    });
    const state = makeState([attackEntry(combat)]);

    const summary = selectTurningPoint(state);
    expect(summary?.turnNumber).toBe(6);
    expect(summary?.label).toContain('LP damage');
    expect(summary?.why).toContain('First core damage');
    expect(summary?.result).toContain('5 LP damage');
  });

  it('formats share text with the turning point and URL', () => {
    const combat = makeCombat({
      turnNumber: 6,
      totalLpDamage: 5,
      steps: [{ target: 'playerLp', damage: 5, lpBefore: 10, lpAfter: 5 }],
    });
    const state = makeState([attackEntry(combat)]);
    const summary = selectTurningPoint(state);

    const text = formatShareText(state, summary, 'https://example.test/game', 0);
    expect(text).toContain('Phalanx Duel');
    expect(text).toContain('Result: Win on Turn 8');
    expect(text).toContain('Turning Point: Turn 6');
    expect(text).toContain('https://example.test/game');
  });

  it('formats a terminal draw as a draw for either player', () => {
    const state = makeState([], {
      outcome: { winnerIndex: null, victoryType: 'turnLimitDraw', turnNumber: 200 },
    });

    expect(formatShareText(state, null, 'https://example.test/game', 0)).toContain(
      'Result: Draw on Turn 200',
    );
  });
});

describe('optimistic intent projection & wait banner UX', () => {
  const c1 = { id: 'card-1', face: '5', suit: 'hearts', value: 5, type: 'number' } as const;
  const c2 = { id: 'card-2', face: '8', suit: 'spades', value: 8, type: 'number' } as const;

  function makeActiveState(overrides: Partial<GameState> = {}): GameState {
    const base = makeState([], { outcome: undefined, ...overrides });
    base.players[0] = {
      ...makePlayer('Alice', Array(8).fill(null), 20),
      hand: [c1, c2],
      handCount: 2,
    } as GameState['players'][0];
    return base;
  }

  it('pipelines 2 reinforcement cards in a wiped-out column before locking input', () => {
    const gs = makeActiveState({
      phase: 'ReinforcementPhase',
      reinforcement: { column: 1, playerIndex: 0 },
    });
    const validActions: Action[] = [
      { type: 'reinforce', playerIndex: 0, cardId: 'card-1', timestamp: 't1' },
      { type: 'reinforce', playerIndex: 0, cardId: 'card-2', timestamp: 't2' },
    ];

    const firstQueue: PendingActionEntry[] = [
      { action: validActions[0]!, sentAt: 1000, targetPosition: { row: 0, col: 1 } },
    ];
    const firstView = deriveOptimisticView(gs, 0, firstQueue, validActions);
    expect(firstView.isInputLocked).toBe(false);
    expect(firstView.nextReinforceRow).toBe(1);
    expect(firstView.pendingPlacements.get('0:1')?.card.id).toBe('card-1');
    expect(
      firstView.effectiveValidActions.map((a) => (a.type === 'reinforce' ? a.cardId : '')),
    ).toEqual(['card-2']);

    const secondQueue: PendingActionEntry[] = [
      ...firstQueue,
      { action: validActions[1]!, sentAt: 1200, targetPosition: { row: 1, col: 1 } },
    ];
    const secondView = deriveOptimisticView(gs, 0, secondQueue, validActions);
    expect(secondView.isInputLocked).toBe(true);
    expect(secondView.nextReinforceRow).toBeNull();
    expect(secondView.pendingPlacements.get('1:1')?.card.id).toBe('card-2');
    expect(secondView.effectiveValidActions).toEqual([]);
  });

  it('reconciles only committed leading actions against authoritative GameState', () => {
    const a1: Action = { type: 'reinforce', playerIndex: 0, cardId: 'card-1', timestamp: 't1' };
    const a2: Action = { type: 'reinforce', playerIndex: 0, cardId: 'card-2', timestamp: 't2' };
    const queue: PendingActionEntry[] = [
      { action: a1, sentAt: 1000 },
      { action: a2, sentAt: 1200 },
    ];

    // Stale reconnect snapshot: both cards still in hand -> keep both
    const staleGs = makeActiveState({ phase: 'ReinforcementPhase' });
    expect(reconcilePendingActions(queue, staleGs, 0, [])).toHaveLength(2);

    // Partial commit: card-1 left hand, card-2 still in hand -> drop a1, keep a2
    const partialGs = makeActiveState({ phase: 'ReinforcementPhase' });
    partialGs.players[0]!.hand = [c2];
    const afterPartial = reconcilePendingActions(queue, partialGs, 0, []);
    expect(afterPartial).toHaveLength(1);
    expect(afterPartial[0]!.action).toEqual(a2);
  });

  it('locks input and surfaces pendingAttack for in-flight attack', () => {
    const gs = makeActiveState({ phase: 'AttackPhase' });
    const atk: Action = {
      type: 'attack',
      playerIndex: 0,
      attackingColumn: 0,
      defendingColumn: 0,
      timestamp: 't-atk',
    };
    const view = deriveOptimisticView(gs, 0, [{ action: atk, sentAt: 1000 }], [atk]);
    expect(view.isInputLocked).toBe(true);
    expect(view.pendingAttack).toEqual(atk);
    expect(view.effectiveValidActions).toEqual([]);
  });

  it('escalates wait banner across sync delays, reconnects, and opponent countdowns', () => {
    const gs = makeActiveState({ activePlayerIndex: 1 });
    const pending: PendingActionEntry[] = [
      {
        action: { type: 'deploy', playerIndex: 0, column: 0, cardId: 'card-1', timestamp: 't1' },
        sentAt: 10_000,
      },
    ];

    const quiet = deriveWaitBannerState({
      now: 10_300,
      connectionState: 'OPEN',
      pendingActions: pending,
      gs,
      playerIndex: 0,
      isSpectator: false,
      opponentDisconnectedAt: null,
      turnChangedAt: 5_000,
      reconnectWindowMs: 120_000,
      inactivityForfeitWindowMs: 1_800_000,
    });
    expect(quiet?.kind).toBe('syncing-quiet');

    const slow = deriveWaitBannerState({
      now: 15_000,
      connectionState: 'OPEN',
      pendingActions: pending,
      gs,
      playerIndex: 0,
      isSpectator: false,
      opponentDisconnectedAt: null,
      turnChangedAt: 5_000,
      reconnectWindowMs: 120_000,
      inactivityForfeitWindowMs: 1_800_000,
    });
    expect(slow?.kind).toBe('syncing-slow');
    expect(slow?.tip).toBeTruthy();

    const reconnecting = deriveWaitBannerState({
      now: 11_000,
      connectionState: 'CONNECTING',
      pendingActions: pending,
      gs,
      playerIndex: 0,
      isSpectator: false,
      opponentDisconnectedAt: null,
      turnChangedAt: 5_000,
      reconnectWindowMs: 120_000,
      inactivityForfeitWindowMs: 1_800_000,
    });
    expect(reconnecting?.kind).toBe('syncing-reconnecting');

    const dc = deriveWaitBannerState({
      now: 40_000,
      connectionState: 'OPEN',
      pendingActions: [],
      gs,
      playerIndex: 0,
      isSpectator: false,
      opponentDisconnectedAt: 10_000,
      turnChangedAt: 5_000,
      reconnectWindowMs: 120_000,
      inactivityForfeitWindowMs: 1_800_000,
    });
    expect(dc?.kind).toBe('opponent-disconnected');
    expect(formatWaitDuration(dc?.remainingMs ?? 0)).toBe('1:30');
  });
});
