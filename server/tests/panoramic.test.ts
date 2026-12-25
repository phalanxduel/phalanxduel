import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { PhalanxEvent, TransactionLogEntry } from '@phalanxduel/shared';
import { validateEvent } from '@panoramicviewlabs/core';
import {
  buildPanoramicFailureRecord,
  buildPanoramicProcessRecord,
  buildPanoramicTurnRecords,
  challengePairId,
  createPanoramicPairId,
  emitPanoramicRecords,
  toPanoramicEventV1,
} from '../src/observability/panoramic.js';
import { verifyReplayBundlesIntegrity } from '../src/routes/auth-keys.js';

const matchId = '11111111-2222-4333-8444-555555555555';
const entry = {
  sequenceNumber: 7,
  action: { type: 'pass', playerIndex: 0, timestamp: '2026-09-05T00:00:00.000Z' },
  stateHashBefore: 'before',
  stateHashAfter: 'after',
  timestamp: '2026-09-05T00:00:00.000Z',
  details: { type: 'pass' },
  phaseTrace: [],
  msgId: null,
  turnHash: 'turn-hash',
  phaseTraceDigest: 'phase-digest',
} as unknown as TransactionLogEntry;

describe('PVL Panoramic View records', () => {
  it('derives stable match and turn correlation fields', () => {
    const records = buildPanoramicTurnRecords(
      matchId,
      entry,
      [
        {
          id: 'event-1',
          type: 'functional_update',
          name: 'turn.started',
          timestamp: entry.timestamp,
          payload: {},
          status: 'ok',
        } as PhalanxEvent,
      ],
      'qa-example-20260905',
    );

    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      trace_id: '11111111222243338444555555555555',
      span_id: '0000000000000007',
      match_id: matchId,
      qa_run_id: 'qa-example-20260905',
      service_name: 'phx-server',
      service_namespace: 'phalanxduel',
      deployment_environment: 'local',
      lane: 'game-engine',
      kind: 'turn.started',
      status: 'up',
      confidence: 'high',
      source: 'engine/src/events.ts',
      player_index: 0,
      turn_hash: 'turn-hash',
      phase_trace_digest: 'phase-digest',
      msg_id: null,
    });
  });

  it('marks rejected actions as observed failures without error text', () => {
    expect(
      buildPanoramicFailureRecord(matchId, 'attack', undefined, {
        qaRunId: 'qa-example-20260905',
        errorCode: 'NOT_TURN',
      }),
    ).toMatchObject({
      trace_id: '11111111222243338444555555555555',
      match_id: matchId,
      qa_run_id: 'qa-example-20260905',
      workflow_id: 'turn.action',
      role: 'exception',
      node_id: 'err.action_rejected',
      intersection_id: 'intersection.action_rejected',
      error_code: 'NOT_TURN',
      lane: 'state-machine',
      kind: 'action.rejected',
      label: 'attack rejected',
      status: 'down',
      confidence: 'observed-failure',
    });
  });

  it('builds paired ingress, egress, and exception intersection records', () => {
    const pairId = createPanoramicPairId('act');
    expect(pairId).toMatch(/^act-[a-f0-9]{12}$/);

    const ingress = buildPanoramicProcessRecord({
      workflowId: 'turn.action',
      pairId,
      role: 'ingress',
      nodeId: 'action.ws.ingress',
      lane: 'ws-transport',
      kind: 'action.attack.ingress',
      label: 'attack received over WS',
      source: 'server/src/ws-handler.ts:action',
      matchId,
      wsSessionId: 'ws-session-1',
      otelTraceId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      otelSpanId: 'bbbbbbbbbbbbbbbb',
      actionType: 'attack',
    });

    const exception = buildPanoramicProcessRecord({
      workflowId: 'turn.action',
      pairId,
      role: 'exception',
      nodeId: 'err.action_rejected',
      intersectionId: 'intersection.action_rejected',
      errorCode: 'NOT_YOUR_TURN',
      lane: 'state-machine',
      kind: 'action.attack.interrupted',
      label: 'attack interrupted (NOT_YOUR_TURN)',
      source: 'server/src/ws-handler.ts:action',
      matchId,
      wsSessionId: 'ws-session-1',
      otelTraceId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      otelSpanId: 'bbbbbbbbbbbbbbbb',
      durationMs: 3.456,
      actionType: 'attack',
    });

    expect(ingress).toMatchObject({
      pair_id: pairId,
      workflow_id: 'turn.action',
      role: 'ingress',
      node_id: 'action.ws.ingress',
      status: 'up',
      confidence: 'high',
      trace_id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      span_id: 'bbbbbbbbbbbbbbbb',
      otel_trace_id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      ws_session_id: 'ws-session-1',
    });

    expect(exception).toMatchObject({
      pair_id: pairId,
      workflow_id: 'turn.action',
      role: 'exception',
      node_id: 'err.action_rejected',
      intersection_id: 'intersection.action_rejected',
      error_code: 'NOT_YOUR_TURN',
      status: 'down',
      confidence: 'observed-failure',
      duration_ms: 3.46,
    });
  });

  it('builds auth concern records carrying auth_method without sensitive payloads', () => {
    const record = buildPanoramicProcessRecord({
      workflowId: 'auth.recover',
      pairId: 'rec-1234567890ab',
      role: 'exception',
      nodeId: 'err.recovery_code_invalid',
      intersectionId: 'intersection.recovery_code_invalid',
      errorCode: 'INVALID_RECOVERY_CODE',
      authMethod: 'recovery_code',
      lane: 'identity-auth',
      kind: 'auth.recover.interrupted',
      label: 'recover interrupted (invalid or already-used recovery code)',
      source: 'server/src/routes/auth.ts:recover',
      matchId: 'auth',
      durationMs: 4.1,
    });

    expect(record).toMatchObject({
      workflow_id: 'auth.recover',
      pair_id: 'rec-1234567890ab',
      role: 'exception',
      auth_method: 'recovery_code',
      intersection_id: 'intersection.recovery_code_invalid',
      error_code: 'INVALID_RECOVERY_CODE',
      lane: 'identity-auth',
      status: 'down',
    });
  });

  it('pairs async Ed25519 challenges and validates LAN replay bundle hash chains', () => {
    expect(challengePairId('11111111-2222-4333-8444-555555555555')).toBe('chl-111111112222');

    expect(
      verifyReplayBundlesIntegrity([
        {
          matchId: 'lan-ok',
          entries: [
            { sequenceNumber: 1, stateHashBefore: 'aaaaaaaa', stateHashAfter: 'bbbbbbbb' },
            { sequenceNumber: 2, stateHashBefore: 'bbbbbbbb', stateHashAfter: 'cccccccc' },
          ],
        },
      ]),
    ).toEqual({ ok: true, count: 1 });

    expect(
      verifyReplayBundlesIntegrity([
        {
          matchId: 'lan-tampered',
          entries: [
            { sequenceNumber: 1, stateHashBefore: 'aaaaaaaa', stateHashAfter: 'bbbbbbbb' },
            { sequenceNumber: 2, stateHashBefore: 'tampered', stateHashAfter: 'cccccccc' },
          ],
        },
      ]),
    ).toEqual({ ok: false, matchId: 'lan-tampered' });
  });

  it('converts Phalanx PanoramicRecord into valid panoramic.event.v1', () => {
    const rec = buildPanoramicProcessRecord({
      workflowId: 'turn.action',
      pairId: 'act-1234567890ab',
      role: 'exception',
      nodeId: 'err.action_rejected',
      errorCode: 'NOT_TURN',
      lane: 'state-machine',
      kind: 'action.rejected',
      label: 'attack rejected',
      source: 'server/src/match-actor.ts',
      matchId,
      qaRunId: 'qa-run-1',
    });
    const ev = toPanoramicEventV1(rec);
    expect(ev.schema_version).toBe('panoramic.event.v1');
    expect(ev.journey_id).toBe(matchId);
    expect(ev.cohort).toBe('control');
    expect(ev.boundary?.role).toBe('error');
    expect(ev.gate).toEqual({
      gate_id: 'validate-action',
      disposition: 'rejected',
      reason_code: 'NOT_TURN',
    });
    expect(ev.extensions?.narrative_ref).toBe('narrative/phalanx-validate-action');
    expect(ev.extensions?.kind).toBe('action.rejected');
  });

  it('preserves turn payloads and bot decision telemetry across panoramic.event.v1', () => {
    const deployRecords = buildPanoramicTurnRecords(
      matchId,
      entry,
      [
        {
          id: 'ev-deploy',
          type: 'functional_update',
          name: 'game.deploy',
          timestamp: entry.timestamp,
          payload: { gridIndex: 2, phaseAfter: 'AttackPhase' },
          status: 'ok',
        } as PhalanxEvent,
      ],
      'qa-example-20260905',
    );
    expect(deployRecords[0]?.payload).toEqual({ gridIndex: 2, phaseAfter: 'AttackPhase' });
    expect(deployRecords[0]?.narrative_ref).toBe('narrative/phalanx-combat-resolution');
    const botRec = buildPanoramicProcessRecord({
      workflowId: 'turn.action',
      pairId: 'bot-abc123def456',
      role: 'checkpoint',
      nodeId: 'bot.decision',
      lane: 'bot-evaluator',
      kind: 'bot.decision',
      label: 'bot(mcts) selected attack',
      source: 'engine/src/bot.ts:computeBotAction',
      matchId,
      playerIndex: 1,
      payload: { strategy: 'mcts', mctsIterations: 500, turnNumber: 3 },
    });
    const botEv = toPanoramicEventV1(botRec);
    expect(botEv.extensions).toMatchObject({
      match_id: matchId,
      narrative_ref: 'narrative/phalanx-turn-action',
      payload: { strategy: 'mcts', mctsIterations: 500, turnNumber: 3 },
    });
  });

  it('writes schema-valid panoramic.event.v1 lines when PANORAMIC_SINK is set', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'phx-pvl-sink-'));
    const sinkFile = join(dir, 'events.jsonl');
    const prevSink = process.env.PANORAMIC_SINK;
    process.env.PANORAMIC_SINK = sinkFile;
    try {
      emitPanoramicRecords([
        buildPanoramicProcessRecord({
          workflowId: 'match.bootstrap',
          pairId: 'boot-111122223333',
          role: 'ingress',
          nodeId: 'match.bootstrap',
          lane: 'match-session',
          kind: 'match.bootstrap.ingress',
          label: 'Bootstrap test arena',
          source: 'server/tests/panoramic.test.ts',
          matchId,
          qaRunId: 'qa-sink-test',
        }),
      ]);
      // Allow async writeQueue promise to flush
      await new Promise((resolve) => setTimeout(resolve, 40));
      const lines = readFileSync(sinkFile, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      expect(lines).toHaveLength(1);
      expect(validateEvent(lines[0])).toEqual([]);
      expect(lines[0].extensions.narrative_ref).toBe('narrative/phalanx-match-bootstrap');
      expect(lines[0].cohort).toBe('control');
    } finally {
      if (prevSink === undefined) delete process.env.PANORAMIC_SINK;
      else process.env.PANORAMIC_SINK = prevSink;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
