import { render as preactRender } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import type {
  GameState,
  Card,
  CombatLogEntry,
  TransactionLogEntry,
  BattlefieldCard,
  Action,
  GamePhase,
  CalculationProvenance,
  CardSkinId,
  QuickDeployStrategy,
} from '@phalanxduel/shared';
import type { AppState, BaseState, ScreenState } from './state';
import { selectAttacker, selectDeployCard, clearSelection, startActionTimeout } from './state';
import { getConnection } from './app-connection';
import { HealthBadge } from './components/HealthBadge';
import { cardLabel, greekRankLabel, suitColor, suitSymbol, isFace } from './cards';
import { EngagementLog } from './components/EngagementLog';
import { NarrationTicker } from './components/NarrationTicker';
import { CombatMath } from './components/CombatMath';
import { HUD_PHASE_LABELS } from './constants';
import {
  COMBAT_CAUSE_LABELS,
  isReinforcementPhase,
  isAttackResolution,
  isDeploymentPhase,
  readCombatResolution,
  isGameOver,
} from '@phalanxduel/shared';
import { projectCalculationProvenance, simulateAttack } from '@phalanxduel/engine';
import type { AttackPreviewVerdict } from '@phalanxduel/engine';
import { PRESENTATION_TIMING } from './presentation-timing';
import { normalizeCardSkinId } from './cosmetics';
import { CopyButton } from './components/CopyButton';

type GameScreenState = BaseState & Extract<ScreenState, { screen: 'game' }>;

function getPhaseLabel(gs: GameState): string {
  if (isReinforcementPhase(gs)) {
    return `REINFORCE COL ${(gs.reinforcement?.column ?? 0) + 1}`;
  }
  return HUD_PHASE_LABELS[gs.phase] ?? gs.phase;
}

function getPhaseTone(phase: GamePhase): 'deploy' | 'attack' | 'recover' | 'terminal' {
  switch (phase) {
    case 'DeploymentPhase':
    case 'StartTurn':
    case 'DrawPhase':
      return 'deploy';
    case 'AttackPhase':
    case 'AttackResolution':
      return 'attack';
    case 'CleanupPhase':
    case 'ReinforcementPhase':
    case 'EndTurn':
      return 'recover';
    case 'gameOver':
      return 'terminal';
  }
}

function getCardIntensity(card: Card): 'high' | 'low' {
  return isFace(card) || card.value >= 10 ? 'high' : 'low';
}

function playerName(gs: GameState, playerIndex: number): string {
  return gs.players[playerIndex]?.player.name ?? `P${playerIndex + 1}`;
}

function describePlayByPlay(entry: TransactionLogEntry, gs: GameState): string {
  const actorIndex = 'playerIndex' in entry.action ? entry.action.playerIndex : null;
  const actor = actorIndex === null ? 'System' : playerName(gs, actorIndex);

  switch (entry.details.type) {
    case 'system:init':
      return 'Match initialized';
    case 'deploy': {
      const column = (entry.details.gridIndex % gs.params.columns) + 1;
      return `${actor} deployed to column ${column}`;
    }
    case 'quickDeploy':
      return `${actor} selected ${entry.details.strategy} quick deploy (${entry.details.deployments.length} placements)`;
    case 'attack': {
      const combat = entry.details.combat;
      const lpDamage =
        combat.totalLpDamage > 0 ? `, ${combat.totalLpDamage} LP damage` : ', line held';
      return `${actor} attacked column ${combat.targetColumn + 1} with ${cardLabel(
        combat.attackerCard,
      )}${lpDamage}`;
    }
    case 'pass':
      return `${actor} passed`;
    case 'reinforce':
      return `${actor} reinforced column ${entry.details.column + 1} and drew ${
        entry.details.cardsDrawn
      }`;
    case 'forfeit':
      return `${actor} forfeited; ${playerName(gs, entry.details.winnerIndex)} wins`;
  }
}

function getCardClasses({
  isSelected,
  isValidTarget,
  isPlayable,
  isReinforcePlayable,
  isReinforceCol,
  isAttackPlayable,
  attackPreview,
  columnHighlight,
  variant,
  actualCard,
  bCard,
}: {
  isSelected?: boolean;
  isValidTarget?: boolean;
  isPlayable?: boolean;
  isReinforcePlayable?: boolean;
  isReinforceCol?: boolean;
  isAttackPlayable?: boolean;
  attackPreview?: string;
  columnHighlight?: string;
  variant: 'battlefield' | 'hand';
  actualCard: Card;
  bCard?: BattlefieldCard;
}) {
  const classes = ['phx-card'];
  classes.push(variant === 'battlefield' ? 'bf-cell' : 'hand-card');
  if (variant === 'battlefield' && bCard) classes.push('occupied');
  if (isSelected) classes.push('selected');
  if (isValidTarget) classes.push('valid-target');
  if (isPlayable) classes.push('playable');
  if (isReinforcePlayable) classes.push('reinforce-playable');
  if (isReinforceCol) classes.push('is-reinforce-col', 'reinforce-col');
  if (isAttackPlayable) classes.push('attack-playable');
  if (columnHighlight) classes.push(`col-highlight-${columnHighlight}`);
  if (attackPreview) classes.push(`attack-preview-${attackPreview.toLowerCase()}`);
  if (isFace(actualCard)) classes.push('is-face');
  if (bCard && bCard.currentHp < actualCard.value) {
    classes.push('is-damaged');
    classes.push(
      bCard.currentHp / Math.max(actualCard.value, 1) <= 0.45 ? 'damage-heavy' : 'damage-light',
    );
  }

  classes.push(`rank-${actualCard.face.toLowerCase()}`);
  classes.push(`type-${actualCard.type.toLowerCase()}`);

  if (isSelected) classes.push('active-attacker');

  return classes.join(' ');
}

function PhxCard(props: {
  card?: Card;
  bCard?: BattlefieldCard;
  testId?: string;
  isSelected?: boolean;
  isValidTarget?: boolean;
  isPlayable?: boolean;
  isReinforcePlayable?: boolean;
  isReinforceCol?: boolean;
  isAttackPlayable?: boolean;
  attackPreview?: AttackPreviewVerdict | null;
  attackPreviewProvenance?: CalculationProvenance;
  columnHighlight?: 'attacker' | 'target' | 'reinforce' | 'resolution';
  variant: 'battlefield' | 'hand';
  cardSkinId?: CardSkinId;
  hidden?: boolean;
  owner?: 'p1' | 'p2';
  row?: number;
  col?: number;
  onClick?: () => void;
}) {
  const { bCard, card, variant, isReinforceCol, isValidTarget, columnHighlight, onClick } = props;
  const actualCard = bCard?.card ?? card;
  const cardSkinId = normalizeCardSkinId(props.cardSkinId);
  const forecastRules = props.attackPreviewProvenance?.steps.map((step) => step.ruleId);
  const previewRules = forecastRules && [...new Set(forecastRules)].join(' ');

  const dataState = props.isSelected
    ? 'selected'
    : props.isValidTarget
      ? 'targetable'
      : props.isPlayable || props.isReinforcePlayable || props.isAttackPlayable
        ? 'selectable'
        : 'idle';

  if (props.hidden) {
    return (
      <div
        class="phx-card hand-card phx-card-back"
        data-component="CardView"
        data-location="opponent-hand"
        data-state="hidden"
        data-owner={props.owner}
        data-testid={props.testId}
        data-card-variant="back"
        data-card-theme={cardSkinId}
        aria-hidden="true"
      >
        <div class="phx-card-back-art" />
      </div>
    );
  }

  if (!actualCard) {
    const emptyDataState = isValidTarget ? 'targetable' : 'empty';
    return (
      <div
        class={`phx-card ${variant === 'battlefield' ? 'bf-cell' : 'hand-card'} empty ${
          isReinforceCol ? 'is-reinforce-col reinforce-col' : ''
        } ${isValidTarget ? 'valid-target' : ''} ${
          columnHighlight ? `col-highlight-${columnHighlight}` : ''
        }`}
        data-component="CardView"
        data-location={variant}
        data-state={emptyDataState}
        data-owner={props.owner}
        data-row={props.row}
        data-col={props.col}
        data-testid={props.testId}
        data-card-variant={variant}
        data-action-preview={props.attackPreview ?? undefined}
        data-preview-rules={previewRules}
        onClick={onClick}
      />
    );
  }

  const color = suitColor(actualCard.suit);
  const classString = getCardClasses({
    ...props,
    actualCard,
    attackPreview: props.attackPreview ?? undefined,
  });

  const elementId =
    variant === 'battlefield' && bCard
      ? `phx-cell-${bCard.position.row}-${bCard.position.col}`
      : variant === 'hand' && card
        ? `phx-card-hand-${card.id}`
        : undefined;

  return (
    <div
      id={elementId}
      class={classString}
      data-component="CardView"
      data-location={variant}
      data-state={dataState}
      data-id={actualCard.id}
      data-owner={props.owner}
      data-row={props.row}
      data-col={props.col}
      data-testid={props.testId}
      data-card-variant={variant}
      data-card-intensity={getCardIntensity(actualCard)}
      data-card-damage={bCard ? `${bCard.currentHp}/${actualCard.value}` : undefined}
      data-card-suit={actualCard.suit}
      data-card-theme={cardSkinId}
      data-qa-attackable={props.isAttackPlayable ? 'true' : undefined}
      data-action-preview={props.attackPreview ?? undefined}
      data-preview-rules={previewRules}
      onClick={onClick}
    >
      <div class="phx-card-layer phx-card-layer-base" />
      <div class="phx-card-layer phx-card-layer-surface" />
      <div class="phx-card-layer phx-card-layer-accents" />
      <div class="phx-card-content">
        <span class="phx-card-rank-greek-hero" style={{ color }} aria-hidden="true">
          {greekRankLabel(actualCard.face)}
        </span>
        <div class="phx-card-rank" style={{ color }}>
          {actualCard.face}
          <span class="phx-card-rank-greek" aria-hidden="true">
            {greekRankLabel(actualCard.face)}
          </span>
        </div>
        <div class="phx-card-suit" style={{ color }}>
          {suitSymbol(actualCard.suit)}
        </div>
        <div class="phx-card-type">{actualCard.type}</div>
        {bCard && (
          <div class="phx-card-hp-container">
            <div
              class="phx-card-hp-bar"
              style={{
                width: `${(bCard.currentHp / actualCard.value) * 100}%`,
                backgroundColor: color,
              }}
            />
            <div class="phx-card-hp-text">
              {bCard.currentHp}/{actualCard.value}
            </div>
          </div>
        )}
        {props.attackPreview && variant === 'battlefield' && isValidTarget && (
          <>
            <div class={`phx-action-preview-chip preview-${props.attackPreview.toLowerCase()}`}>
              {props.attackPreview}
            </div>
            <CombatMath
              provenance={props.attackPreviewProvenance}
              context="preview"
              interactive={false}
              label="PROJECTED MATH"
            />
          </>
        )}
      </div>
      <div class="phx-card-layer phx-card-layer-interaction" />
    </div>
  );
}

function getBattlefieldColumnHighlight({
  col,
  playerIdx,
  isOpponent,
  gs,
  state,
}: {
  col: number;
  playerIdx: number;
  isOpponent: boolean;
  gs: GameState;
  state: GameScreenState;
}): 'attacker' | 'target' | 'reinforce' | 'resolution' | undefined {
  const isAttackerCol = !isOpponent && state.selectedAttacker?.col === col;
  const isTargetCol =
    isOpponent &&
    !!state.selectedAttacker &&
    state.validActions.some(
      (a) =>
        a.type === 'attack' &&
        a.attackingColumn === state.selectedAttacker?.col &&
        a.defendingColumn === col,
    );
  const isGlobalReinforceCol =
    isReinforcementPhase(gs) &&
    gs.reinforcement?.column === col &&
    gs.activePlayerIndex === playerIdx;

  const lastEntry = gs.transactionLog?.at(-1);
  const lastAction = lastEntry?.action;
  const lastDetail = lastEntry?.details;
  const isResolutionCol =
    isAttackResolution(gs) &&
    lastAction?.type === 'attack' &&
    lastDetail?.type === 'attack' &&
    ((lastAction.playerIndex === playerIdx && lastAction.attackingColumn === col) ||
      (lastDetail.combat.attackerPlayerIndex !== playerIdx &&
        lastDetail.combat.targetColumn === col));

  if (isResolutionCol) return 'resolution';
  if (isGlobalReinforceCol) return 'reinforce';
  if (isAttackerCol) return 'attacker';
  if (isTargetCol) return 'target';
  return undefined;
}

function getObserverSafeAttackPreview(
  gs: GameState,
  state: GameScreenState,
  action: Extract<Action, { type: 'attack' }> | null,
): { verdict?: AttackPreviewVerdict; provenance?: CalculationProvenance } {
  if (!action) return {};
  const preview = simulateAttack(gs, action);
  if (state.playerIndex !== 0 && state.playerIndex !== 1) return { verdict: preview.verdict };
  return {
    verdict: preview.verdict,
    provenance: projectCalculationProvenance(
      preview.resolution.calculationProvenance,
      { role: 'player', playerIndex: state.playerIndex },
      preview.resolution.attackerPlayerIndex,
    ),
  };
}

function BattlefieldCell({
  row,
  col,
  battlefield,
  columns,
  gs,
  state,
  playerIdx,
  isOpponent,
  columnHighlight,
  cardSkinId,
}: {
  row: number;
  col: number;
  battlefield: (BattlefieldCard | null)[];
  columns: number;
  gs: GameState;
  state: GameScreenState;
  playerIdx: number;
  isOpponent: boolean;
  cardSkinId: CardSkinId;
  columnHighlight?: 'attacker' | 'target' | 'reinforce' | 'resolution';
}) {
  const pos = { row, col };
  const bCard = battlefield[row * columns + col];

  const isSelected =
    !isOpponent && state.selectedAttacker?.row === row && state.selectedAttacker.col === col;

  const isTargetable =
    isOpponent &&
    !!state.selectedAttacker &&
    state.validActions.some(
      (a) =>
        a.type === 'attack' &&
        a.attackingColumn === state.selectedAttacker?.col &&
        a.defendingColumn === col,
    );
  const selectedAttacker = state.selectedAttacker;
  const selectedAttackerCol = selectedAttacker?.col;
  const attackAction =
    isTargetable && selectedAttackerCol !== undefined
      ? (state.validActions.find(
          (a): a is Extract<Action, { type: 'attack' }> =>
            a.type === 'attack' &&
            a.attackingColumn === selectedAttackerCol &&
            a.defendingColumn === col,
        ) ?? null)
      : null;
  const attackPreview = getObserverSafeAttackPreview(gs, state, attackAction);

  const isReinforcementCol =
    !isOpponent && isReinforcementPhase(gs) && col === gs.reinforcement?.column;
  const isReinforceable =
    isReinforcementCol &&
    !bCard &&
    !!state.selectedDeployCard &&
    state.validActions.some(
      (a) =>
        a.type === 'reinforce' &&
        a.cardId === state.selectedDeployCard &&
        a.playerIndex === playerIdx,
    );

  const isDeployable =
    !isOpponent &&
    !bCard &&
    isDeploymentPhase(gs) &&
    !!state.selectedDeployCard &&
    state.validActions.some(
      (a) =>
        a.type === 'deploy' &&
        a.cardId === state.selectedDeployCard &&
        a.column === col &&
        a.playerIndex === playerIdx,
    );

  const isAttackPlayable =
    !isOpponent &&
    !!bCard &&
    row === 0 &&
    state.validActions.some((a) => a.type === 'attack' && a.attackingColumn === col);

  const onClick = () => {
    const { playerIndex, selectedAttacker, selectedDeployCard } = state;
    if (isTargetable && playerIndex !== null && selectedAttacker)
      sendAction(state, {
        type: 'attack',
        playerIndex,
        attackingColumn: selectedAttacker.col,
        defendingColumn: col,
        timestamp: new Date().toISOString(),
      });
    else if (!isOpponent && bCard && row === 0 && isAttackPlayable) {
      if (isSelected) clearSelection();
      else selectAttacker(pos);
    } else if (isDeployable && playerIndex !== null && selectedDeployCard)
      sendAction(state, {
        type: 'deploy',
        playerIndex,
        column: col,
        cardId: selectedDeployCard,
        timestamp: new Date().toISOString(),
      });
    else if (isReinforceable && playerIndex !== null && selectedDeployCard)
      sendAction(state, {
        type: 'reinforce',
        playerIndex,
        cardId: selectedDeployCard,
        timestamp: new Date().toISOString(),
      });
  };

  return (
    <PhxCard
      key={`${row}-${col}`}
      bCard={bCard ?? undefined}
      testId={`${isOpponent ? 'opponent' : 'player'}-cell-r${row}-c${col}`}
      isSelected={isSelected}
      isValidTarget={isTargetable || isDeployable || isReinforceable}
      isReinforceCol={isReinforcementCol}
      isAttackPlayable={isAttackPlayable}
      attackPreview={attackPreview.verdict}
      attackPreviewProvenance={attackPreview.provenance}
      columnHighlight={columnHighlight}
      variant="battlefield"
      cardSkinId={cardSkinId}
      owner={isOpponent ? 'p2' : 'p1'}
      row={row}
      col={col}
      onClick={onClick}
    />
  );
}

function PhxBattlefield({
  gs,
  playerIdx,
  state,
  isOpponent,
}: {
  gs: GameState;
  playerIdx: number;
  state: GameScreenState;
  isOpponent: boolean;
}) {
  const battlefield = gs.players[playerIdx]?.battlefield;
  if (!battlefield) return null;

  const { rows, columns } = gs.params;
  const cardSkinId = normalizeCardSkinId(state.playerCosmetics?.[playerIdx]?.cardSkinId);
  const rowOrder = isOpponent
    ? Array.from({ length: rows }, (_, i) => rows - 1 - i)
    : Array.from({ length: rows }, (_, i) => i);

  return (
    <div
      class="phx-battlefield"
      data-testid={`${isOpponent ? 'opponent' : 'player'}-battlefield`}
      style={{
        gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
        gridTemplateRows: `repeat(${rows}, minmax(0, 1fr))`,
      }}
    >
      {rowOrder.map((row) =>
        Array.from({ length: columns }, (_, col) => (
          <BattlefieldCell
            key={`${row}-${col}`}
            row={row}
            col={col}
            battlefield={battlefield}
            columns={columns}
            gs={gs}
            state={state}
            playerIdx={playerIdx}
            isOpponent={isOpponent}
            cardSkinId={cardSkinId}
            columnHighlight={getBattlefieldColumnHighlight({
              col,
              playerIdx,
              isOpponent,
              gs,
              state,
            })}
          />
        )),
      )}
    </div>
  );
}

const QUICK_DEPLOY_COPY: Record<QuickDeployStrategy, { label: string; description: string }> = {
  defensive: {
    label: 'DEFENSIVE',
    description: 'Keep stronger cards behind a guarded front rank.',
  },
  aggressive: {
    label: 'AGGRESSIVE',
    description: 'Put your strongest cards on the front rank.',
  },
  random: {
    label: 'RANDOM',
    description: 'Use a replay-safe shuffled formation and earn 25 achievement points.',
  },
};

function QuickDeployControls({
  state,
  actions,
}: {
  state: GameScreenState;
  actions: Extract<Action, { type: 'quickDeploy' }>[];
}) {
  if (actions.length === 0) return null;

  return (
    <div
      class="phx-quick-deploy"
      data-component="ActionPromptView"
      data-testid="quick-deploy-controls"
      aria-label="Quick deploy strategies"
    >
      <div class="phx-quick-deploy-heading">
        <strong>QUICK_DEPLOY</strong>
        <span>Automate your remaining alternating placements</span>
      </div>
      <div class="phx-quick-deploy-actions">
        {actions.map((action) => {
          const copy = QUICK_DEPLOY_COPY[action.strategy];
          return (
            <button
              key={action.strategy}
              class="btn btn-secondary phx-quick-deploy-btn"
              data-testid={`quick-deploy-${action.strategy}`}
              data-action={`quick-deploy-${action.strategy}`}
              title={copy.description}
              aria-label={`${copy.label} quick deploy. ${copy.description}`}
              onClick={() => {
                sendAction(state, { ...action, timestamp: new Date().toISOString() });
              }}
            >
              <strong>{copy.label}</strong>
              <span>{copy.description}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

function PhxInfoBar({
  gs,
  state,
  myIdx,
}: {
  gs: GameState;
  state: GameScreenState;
  myIdx: number;
}) {
  const [isDrawerOpen, setIsDrawerOpen] = useState(false);

  if (state.isSpectator) return null;

  const isReinforce = isReinforcementPhase(gs);
  const hasReinforceActions = state.validActions.some((a) => a.type === 'reinforce');
  const canPass =
    state.validActions.some((a) => a.type === 'pass') && (!isReinforce || !hasReinforceActions);
  const nextPassEndsMatch =
    !isReinforce &&
    ((gs.passState?.consecutivePasses[myIdx] ?? 0) + 1 >=
      (gs.params.modePassRules?.maxConsecutivePasses ?? 3) ||
      (gs.passState?.totalPasses[myIdx] ?? 0) + 1 >=
        (gs.params.modePassRules?.maxTotalPassesPerPlayer ?? 5));
  const canCancel = Boolean(state.selectedAttacker ?? state.selectedDeployCard);
  // Forfeit is available throughout an active player match, even when the
  // engine's turn-specific valid-action list does not include it.
  const canForfeit = !state.isSpectator && !isGameOver(gs);
  const quickDeployActions = state.validActions.filter(
    (action): action is Extract<Action, { type: 'quickDeploy' }> => action.type === 'quickDeploy',
  );

  const hasActions = canPass || canCancel || canForfeit;

  const closeAndSend = (action: Action) => {
    setIsDrawerOpen(false);
    sendAction(state, action);
  };

  return (
    <div class="phx-hud-bottom">
      <div class="phx-hud-bottom-content">
        <div class="section-label phx-label-rotated">COMMAND_CONSOLE</div>

        <div class="phx-hud-bottom-main">
          {!state.isSpectator && (
            <div class="phx-hand-container" data-testid="hand-container">
              <QuickDeployControls state={state} actions={quickDeployActions} />
              <div class="phx-hand" data-testid="hand">
                {gs.players[myIdx]?.hand.map((card, i) => (
                  <PhxCard
                    key={card.id}
                    card={card}
                    testId={`hand-card-${i}`}
                    isSelected={state.selectedDeployCard === card.id}
                    isPlayable={state.validActions.some(
                      (a) => a.type === 'deploy' && a.cardId === card.id,
                    )}
                    isReinforcePlayable={state.validActions.some(
                      (a) => a.type === 'reinforce' && a.cardId === card.id,
                    )}
                    variant="hand"
                    cardSkinId={state.playerCosmetics?.[myIdx]?.cardSkinId}
                    owner="p1"
                    row={0}
                    col={i}
                    onClick={() => {
                      if (state.selectedDeployCard === card.id) {
                        clearSelection();
                      } else {
                        selectDeployCard(card.id);
                      }
                    }}
                  />
                ))}
              </div>

              {hasActions && (
                <div class={`phx-command-drawer ${isDrawerOpen ? 'is-open' : ''}`}>
                  <button
                    id="phx-command-drawer-handle"
                    class="phx-drawer-handle"
                    data-testid="command-drawer-handle"
                    onClick={() => {
                      setIsDrawerOpen(!isDrawerOpen);
                    }}
                    title="Toggle Commands"
                  >
                    {isDrawerOpen ? ' \u276F ' : ' \u276E '}
                  </button>

                  <div class="phx-drawer-content">
                    {canCancel && (
                      <button
                        id="phx-command-cancel"
                        class="btn btn-secondary"
                        data-testid="combat-cancel-btn"
                        onClick={() => {
                          clearSelection();
                          setIsDrawerOpen(false);
                        }}
                      >
                        CANCEL
                      </button>
                    )}
                    {canPass && (
                      <button
                        id="phx-command-pass"
                        class="btn btn-primary"
                        data-component="ActionPromptView"
                        data-state="enabled"
                        data-action={isReinforce ? 'skip' : 'pass'}
                        data-testid={isReinforce ? 'combat-skip-reinforce-btn' : 'combat-pass-btn'}
                        onClick={() => {
                          if (
                            nextPassEndsMatch &&
                            !confirm('Confirm PASS? This pass ends the match.')
                          )
                            return;
                          closeAndSend({
                            type: 'pass',
                            playerIndex: myIdx,
                            timestamp: new Date().toISOString(),
                          });
                        }}
                      >
                        {isReinforce ? 'SKIP' : 'PASS'}
                      </button>
                    )}
                    {canForfeit && (
                      <button
                        id="phx-command-forfeit"
                        class="btn btn-danger"
                        data-testid="combat-forfeit-btn"
                        onClick={() => {
                          if (confirm('ABORT engagement? Finality: TOTAL.')) {
                            closeAndSend({
                              type: 'forfeit',
                              playerIndex: myIdx,
                              timestamp: new Date().toISOString(),
                            });
                          }
                        }}
                      >
                        FORFEIT
                      </button>
                    )}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function PhxSidebar({
  gs,
  state,
  isMobileOpen = false,
  onClose,
}: {
  gs: GameState;
  state: GameScreenState;
  isMobileOpen?: boolean;
  onClose?: () => void;
}) {
  const myIdx = state.playerIndex ?? 0;
  const oppIdx = myIdx === 0 ? 1 : 0;
  const activeName = playerName(gs, gs.activePlayerIndex);

  const hasAttack = (gs.transactionLog ?? []).some((e) => e.details.type === 'attack');
  const entries: CombatLogEntry[] = (gs.transactionLog ?? [])
    .filter((e) => e.details.type === 'attack')
    .map((e) => (e.details as { type: 'attack'; combat: CombatLogEntry }).combat);
  const playByPlayEntries = (gs.transactionLog ?? [])
    .slice(-20)
    .reverse()
    .map((entry) => ({
      key: entry.sequenceNumber,
      label: describePlayByPlay(entry, gs),
      provenance:
        entry.details.type === 'attack' ? entry.details.combat.calculationProvenance : undefined,
    }));

  return (
    <aside class={`phx-sidebar ${isMobileOpen ? 'is-mobile-open' : ''}`} data-testid="sidebar">
      <div class="phx-sidebar-mobile-header">
        <span class="section-label" style="margin: 0;">
          MATCH_LOG
        </span>
        {onClose && (
          <button
            type="button"
            class="btn btn-secondary btn-tiny phx-sidebar-close-btn"
            data-testid="mobile-log-close-btn"
            onClick={onClose}
            aria-label="Close match log"
          >
            CLOSE
          </button>
        )}
      </div>
      <div class="phx-stats-block" data-testid="sidebar-stats">
        <div class="phx-stats-row">
          <span class="phx-label">HOSTILE</span>
          <span class="phx-val">{gs.players[oppIdx]?.lifepoints ?? 0} LP</span>
        </div>
        <div class="phx-stats-row">
          <span class="phx-label">OPERATIVE</span>
          <span class="phx-val">{gs.players[myIdx]?.lifepoints ?? 0} LP</span>
        </div>
      </div>

      {state.isSpectator && (
        <div class="phx-stats-block phx-spectator-live" data-testid="spectator-live-panel">
          <div class="section-label">LIVE_DIRECTOR</div>
          <div class="phx-spectator-row">
            <span>ACTIVE</span>
            <strong>{activeName}</strong>
          </div>
          <div class="phx-spectator-row">
            <span>PHASE</span>
            <strong>{getPhaseLabel(gs)}</strong>
          </div>
          <div class="phx-spectator-row">
            <span>MATCH</span>
            <strong>{state.matchId?.slice(0, 8) ?? 'pending'}</strong>
          </div>
          <div class="phx-spectator-row">
            <span>MODE</span>
            <strong>
              {gs.params.modeDamagePersistence === 'cumulative' ? 'CUMULATIVE' : 'CLASSIC'}
            </strong>
          </div>
          <div class="phx-spectator-row">
            <span>WATCHING</span>
            <strong>{state.spectatorCount}</strong>
          </div>
        </div>
      )}

      <EngagementLog
        key={state.matchId ?? 'pending'}
        isSpectator={state.isSpectator}
        hasAttack={hasAttack}
        playerIndex={myIdx}
        playByPlayEntries={playByPlayEntries}
        entries={entries}
      />

      <div class="phx-stats-block" style="border-top: 1px solid var(--border); margin-top: auto;">
        <div style="display: flex; gap: 0.5rem; flex-wrap: wrap;">
          <CopyButton label="CODE" getValue={() => state.matchId ?? ''} className="btn btn-tiny" />
          <a
            class="btn btn-tiny"
            href="https://phalanxduel.com/guide"
            target="_blank"
            rel="noopener noreferrer"
          >
            GUIDE
          </a>
        </div>
        <div style="margin-top: 1rem">
          <HealthBadge health={state.serverHealth} label="SYSTEM" />
        </div>
      </div>
    </aside>
  );
}

function sendAction(state: GameScreenState, action: Action): void {
  if (!state.matchId) return;
  startActionTimeout();
  getConnection()?.send({ type: 'action', matchId: state.matchId, action });
}

function formatAttackForecastSummary(
  gs: GameState,
  attackerCard: Card | undefined,
  resolution: ReturnType<typeof simulateAttack>['resolution'],
): string {
  const attacker = attackerCard ? cardLabel(attackerCard) : 'Attacker';
  const notes: string[] = [];
  if (resolution.outcome.victoryTriggered) {
    notes.push('LETHAL');
  }
  if (resolution.outcome.defenderFrontDestroyed) {
    notes.push('Front KO');
  } else if (resolution.modifiers.some((m) => m.kind === 'aceInvulnerable')) {
    notes.push('Ace invulnerable');
  } else if (resolution.baseAttack > 0) {
    notes.push(
      gs.params.modeDamagePersistence === 'classic'
        ? 'Front survives · Classic resets'
        : 'Front damaged',
    );
  }
  if (resolution.outcome.defenderBackDestroyed) {
    notes.push('Back KO');
  }
  for (const mod of resolution.modifiers) {
    if (mod.kind === 'diamondDoubleDefense' || mod.kind === 'diamondDeathShield') {
      notes.push('Diamond shield');
    } else if (mod.kind === 'heartDeathShield') {
      notes.push('Heart shield');
    } else if (mod.kind === 'clubDoubleOverflow') {
      notes.push('Club ×2 overflow');
    } else if (mod.kind === 'spadeDoubleLp') {
      notes.push('Spade ×2 LP');
    }
  }
  const uniqueNotes = [...new Set(notes)];
  uniqueNotes.push(`${resolution.outcome.breakthroughDamage} LP`);
  return `${attacker} (${resolution.baseAttack} ATK) → ${uniqueNotes.join(' · ')}`;
}

function AttackForecastBanner({ gs, state }: { gs: GameState; state: GameScreenState }) {
  if (!state.selectedAttacker || state.isSpectator) return null;
  const { row, col } = state.selectedAttacker;
  const action = state.validActions.find(
    (a): a is Extract<Action, { type: 'attack' }> =>
      a.type === 'attack' && a.attackingColumn === col,
  );
  if (!action) return null;

  const myIdx = state.playerIndex ?? 0;
  const attackerCard = gs.players[myIdx]?.battlefield[row * gs.params.columns + col]?.card;
  const preview = simulateAttack(gs, action);
  const summary = formatAttackForecastSummary(gs, attackerCard, preview.resolution);
  return (
    <div
      class="phx-attack-forecast"
      data-testid="attack-forecast-banner"
      data-verdict={preview.verdict}
      aria-live="polite"
    >
      <span class="phx-attack-forecast-tag">FORECAST</span>
      <span class="phx-attack-forecast-text">{summary}</span>
    </div>
  );
}

function CombatFeedbackBanner({ gs }: { gs: GameState }) {
  const [combatFeedback, setCombatFeedback] = useState<{
    headline: string;
    causeLabels: string[];
    provenance?: CalculationProvenance;
  } | null>(null);
  const lastHandledSequenceRef = useRef<number | null>(null);
  const feedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    const log = gs.transactionLog ?? [];

    const latestAttack = [...log]
      .reverse()
      .find(
        (
          entry,
        ): entry is TransactionLogEntry & { details: { type: 'attack'; combat: CombatLogEntry } } =>
          entry.details.type === 'attack',
      );
    if (!latestAttack) return;
    if (lastHandledSequenceRef.current === latestAttack.sequenceNumber) return;

    lastHandledSequenceRef.current = latestAttack.sequenceNumber;

    const resolution = readCombatResolution(latestAttack.details);
    const headline = resolution.explanation.headline;
    if (headline === 'Attack resolved') return;

    const causeLabels = latestAttack.details.combat.causeLabels ?? [];
    setCombatFeedback({
      headline,
      causeLabels,
      provenance: resolution.calculationProvenance,
    });
    if (feedbackTimerRef.current) clearTimeout(feedbackTimerRef.current);
    feedbackTimerRef.current = setTimeout(() => {
      setCombatFeedback(null);
      feedbackTimerRef.current = null;
    }, PRESENTATION_TIMING.combatFeedback);

    return () => {
      if (feedbackTimerRef.current) {
        clearTimeout(feedbackTimerRef.current);
        feedbackTimerRef.current = null;
      }
    };
  }, [gs.transactionLog?.length, gs.turnNumber]);

  if (!combatFeedback) return null;

  return (
    <div
      class={`phx-combat-feedback feedback-${combatFeedback.headline.toLowerCase().replace(/\s+/g, '-')}`}
      data-testid="combat-feedback-banner"
      data-component="NarrationView"
    >
      <div class="phx-combat-feedback-headline">{combatFeedback.headline}</div>
      {combatFeedback.causeLabels.length > 0 && (
        <div class="phx-combat-cause-labels">
          {combatFeedback.causeLabels.map((key) => (
            <span class="phx-cause-tag" key={key}>
              {COMBAT_CAUSE_LABELS[key] ?? key.toUpperCase()}
            </span>
          ))}
        </div>
      )}
      <CombatMath provenance={combatFeedback.provenance} context="live" />
    </div>
  );
}

function PhxStatsHorizontal({
  gs,
  playerIdx,
  label,
  isOpponent,
}: {
  gs: GameState;
  playerIdx: number;
  label: string;
  isOpponent: boolean;
}) {
  const stats = getBaseStats(gs, playerIdx);
  return (
    <div
      class={`phx-stats-horizontal ${isOpponent ? 'is-opponent' : 'is-player'}`}
      data-component="StatusView"
      data-owner={isOpponent ? 'p2' : 'p1'}
      data-lp={gs.players[playerIdx]?.lifepoints ?? 0}
      data-testid={`${isOpponent ? 'opponent' : 'player'}-stats`}
    >
      <span class="phx-stats-label">{label}</span>
      {stats.map((s) => (
        <span key={s.label} class="phx-stat-item">
          <span class="phx-stat-key">{s.label}</span>
          <span class="phx-stat-val">{s.value}</span>
        </span>
      ))}
    </div>
  );
}

function GhostCardOverlay({ gs, state }: { gs: GameState; state: GameScreenState }) {
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);

  useEffect(() => {
    const handleMouseMove = (e: MouseEvent) => {
      setPos({ x: e.clientX, y: e.clientY });
    };
    const handleTouchMove = (e: TouchEvent) => {
      const touch = e.touches[0];
      if (touch) {
        setPos({ x: touch.clientX, y: touch.clientY });
      }
    };
    const handleTouchEnd = () => {
      setPos(null);
    };

    window.addEventListener('mousemove', handleMouseMove);
    window.addEventListener('touchmove', handleTouchMove);
    window.addEventListener('touchend', handleTouchEnd);
    window.addEventListener('touchcancel', handleTouchEnd);
    return () => {
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('touchmove', handleTouchMove);
      window.removeEventListener('touchend', handleTouchEnd);
      window.removeEventListener('touchcancel', handleTouchEnd);
    };
  }, []);

  const myIdx = state.playerIndex ?? 0;
  let ghostCard: Card | undefined;
  let ghostBCard: BattlefieldCard | undefined;

  if (state.selectedDeployCard) {
    ghostCard = gs.players[myIdx]?.hand.find((c) => c.id === state.selectedDeployCard);
  } else if (state.selectedAttacker) {
    const { row, col } = state.selectedAttacker;
    ghostBCard = gs.players[myIdx]?.battlefield[row * gs.params.columns + col] ?? undefined;
  }

  if (!pos || (!ghostCard && !ghostBCard)) return null;

  return (
    <div
      class="phx-ghost-card"
      style={{
        left: `${pos.x}px`,
        top: `${pos.y}px`,
      }}
    >
      <PhxCard
        card={ghostCard}
        bCard={ghostBCard}
        variant="hand"
        cardSkinId={state.playerCosmetics?.[myIdx]?.cardSkinId}
      />
    </div>
  );
}

function OpponentHand({ count, cardSkinId }: { count: number; cardSkinId: CardSkinId }) {
  if (count <= 0) return null;

  return (
    <div
      class="phx-opponent-hand"
      data-component="OpponentHandView"
      data-testid="opponent-hand"
      data-hand-count={count}
      aria-label={`Opponent hand: ${count} cards`}
    >
      {Array.from({ length: count }, (_, index) => (
        <PhxCard
          key={index}
          hidden
          variant="hand"
          cardSkinId={cardSkinId}
          owner="p2"
          testId={`opponent-hand-card-${index}`}
        />
      ))}
    </div>
  );
}

// eslint-disable-next-line complexity -- the arena view coordinates phase-specific HUD surfaces.
export function GameApp({ state }: { state: AppState }) {
  const [isLogOpen, setIsLogOpen] = useState(false);

  if (state.screen !== 'game') return null;
  const gs = state.gameState;
  if (!gs) {
    if (!state.isSpectator) return null;
    return (
      <div class="phx-game-layout phx-spectator-waiting" data-testid="spectator-waiting">
        <div class="phx-spectator-waiting-card">
          <span class="phx-spectator-waiting-kicker">SPECTATOR_STREAM</span>
          <h2>
            Waiting for delayed frame<span class="phx-waiting-dots">…</span>
          </h2>
          <p>The live match is connected. Replay-safe frames appear after the three-turn delay.</p>
          <p class="phx-spectator-waiting-hint">
            Stay on this page; the board will populate automatically.
          </p>
        </div>
      </div>
    );
  }

  const myIdx = state.isSpectator ? 0 : (state.playerIndex ?? 0);
  const oppIdx = myIdx === 0 ? 1 : 0;
  const isMyTurn = gs.activePlayerIndex === myIdx;
  const phaseTone = getPhaseTone(gs.phase);
  const activePlayer = gs.players[gs.activePlayerIndex];
  const activePlayerName = activePlayer?.player.name ?? `P${gs.activePlayerIndex + 1}`;
  const turnStatus = state.isSpectator
    ? `LIVE: ${activePlayerName}`
    : isMyTurn
      ? 'YOUR_TURN'
      : 'OPPONENT_THINKING...';
  const opponentHandCount = gs.players[oppIdx]?.handCount ?? gs.players[oppIdx]?.hand.length ?? 0;
  const opponentCardSkinId = normalizeCardSkinId(state.playerCosmetics?.[oppIdx]?.cardSkinId);

  return (
    <div
      class="phx-game-layout"
      data-component="ArenaView"
      data-testid="game-layout"
      data-phase={gs.phase}
      data-turn={gs.turnNumber}
      data-action-count={gs.transactionLog?.length ?? 0}
      data-damage-mode={gs.params.modeDamagePersistence}
      data-phase-tone={phaseTone}
      data-match-id={state.matchId ?? undefined}
      data-spectator={state.isSpectator ? 'true' : undefined}
    >
      <GhostCardOverlay gs={gs} state={state} />
      <header class="phx-hud-top">
        <div class="phx-match-meta">
          <div style="display: flex; gap: 8px; align-items: center">
            <span style="font-weight: 900; color: var(--gold)">T{gs.turnNumber}</span>
          </div>
          {state.isSpectator && (
            <span class="phx-spectator-pill" data-testid="spectator-banner">
              SPECTATOR_STREAM
            </span>
          )}
          <span class="spectator-count" data-testid="spectator-count">
            {state.spectatorCount > 0 ? `${state.spectatorCount} watching` : ''}
          </span>
          {!state.isSpectator && state.matchId && (
            <CopyButton
              label="Invite Spectators"
              getValue={() => {
                const url = new URL(window.location.href);
                url.searchParams.delete('screen');
                url.searchParams.delete('profile');
                url.searchParams.set('watch', state.matchId ?? '');
                return url.toString();
              }}
            />
          )}
        </div>
        <div class="phx-hud-top-right">
          <div
            class={`phx-turn-status ${isMyTurn && !state.isSpectator ? 'color-gold status-my-turn' : 'status-opp-turn'} ${state.isSpectator ? 'status-spectator' : ''}`}
            style="font-weight: 900; letter-spacing: 0.1em"
            data-testid="turn-indicator"
          >
            {turnStatus}
          </div>
          <button
            type="button"
            class="btn btn-secondary phx-mobile-log-btn"
            data-testid="mobile-log-btn"
            aria-expanded={isLogOpen}
            aria-label="Toggle match log"
            onClick={() => {
              setIsLogOpen((prev) => !prev);
            }}
          >
            LOG
          </button>
        </div>
      </header>

      <div
        class="phx-combat-feedback-layer"
        data-testid="combat-feedback-layer"
        aria-live="polite"
        aria-atomic="true"
      >
        <AttackForecastBanner gs={gs} state={state} />
        <CombatFeedbackBanner gs={gs} />
      </div>

      <div class="phx-main-content">
        <section class="phx-opponent-zone">
          <div class="phx-zone-label">{gs.players[oppIdx]?.player.name ?? 'OPPONENT'}</div>
          <OpponentHand count={opponentHandCount} cardSkinId={opponentCardSkinId} />
          <PhxBattlefield gs={gs} playerIdx={oppIdx} state={state} isOpponent={true} />
        </section>

        <div class="phx-divider">
          <PhxStatsHorizontal gs={gs} playerIdx={oppIdx} label="HOSTILE" isOpponent={true} />
          <div class="phx-divider-center">
            <div
              id="phx-phase-indicator"
              class="phx-phase-indicator"
              data-component="ActionPromptView"
              data-testid="phase-indicator"
              data-phase={gs.phase}
              data-turn={gs.turnNumber}
              data-action-count={gs.transactionLog?.length ?? 0}
              data-damage-mode={gs.params.modeDamagePersistence}
              data-phase-tone={phaseTone}
            >
              {getPhaseLabel(gs)}
            </div>
            {!state.isSpectator &&
              state.validActions.some((a) => a.type === 'pass') &&
              (!isReinforcementPhase(gs) ||
                !state.validActions.some((a) => a.type === 'reinforce')) && (
                <button
                  type="button"
                  class="btn btn-secondary phx-inline-pass-btn"
                  data-testid={
                    isReinforcementPhase(gs) ? 'inline-skip-reinforce-btn' : 'inline-pass-btn'
                  }
                  onClick={() => {
                    const isReinforce = isReinforcementPhase(gs);
                    const nextPassEndsMatch =
                      !isReinforce &&
                      ((gs.passState?.consecutivePasses[myIdx] ?? 0) + 1 >=
                        (gs.params.modePassRules?.maxConsecutivePasses ?? 3) ||
                        (gs.passState?.totalPasses[myIdx] ?? 0) + 1 >=
                          (gs.params.modePassRules?.maxTotalPassesPerPlayer ?? 5));
                    if (nextPassEndsMatch && !confirm('Confirm PASS? This pass ends the match.')) {
                      return;
                    }
                    sendAction(state, {
                      type: 'pass',
                      playerIndex: myIdx,
                      timestamp: new Date().toISOString(),
                    });
                  }}
                >
                  {isReinforcementPhase(gs) ? 'SKIP' : 'PASS'}
                </button>
              )}
          </div>
          <PhxStatsHorizontal gs={gs} playerIdx={myIdx} label="OPERATIVE" isOpponent={false} />
        </div>

        <section class="phx-player-zone">
          <PhxBattlefield gs={gs} playerIdx={myIdx} state={state} isOpponent={false} />
          <div class="phx-zone-label">{gs.players[myIdx]?.player.name ?? 'OPERATIVE'}</div>
        </section>
      </div>

      <PhxInfoBar gs={gs} state={state} myIdx={myIdx} />
      <PhxSidebar
        gs={gs}
        state={state}
        isMobileOpen={isLogOpen}
        onClose={() => {
          setIsLogOpen(false);
        }}
      />
      <NarrationTicker />
    </div>
  );
}

export function getBaseStats(
  gs: GameState,
  playerIndex: number,
): { label: string; value: string | number }[] {
  const ps = gs.players[playerIndex];
  if (!ps) return [];

  const stats: { label: string; value: string | number }[] = [
    { label: 'LP', value: ps.lifepoints },
    { label: 'Hand', value: ps.hand.length },
    { label: 'Deck', value: ps.drawpile.length },
    { label: 'GY', value: ps.discardPile.length },
  ];

  if (gs.passState) {
    const consecutive = gs.passState.consecutivePasses[playerIndex] ?? 0;
    const total = gs.passState.totalPasses[playerIndex] ?? 0;
    if (consecutive > 0 || total > 0) {
      stats.push({
        label: 'Pass',
        value: `${consecutive}/${total}`,
      });
    }
  }

  return stats;
}

export function renderGame(container: HTMLElement, state: AppState): void {
  preactRender(<GameApp state={state} />, container);
}
