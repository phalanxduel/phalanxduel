import { appendFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { trace } from '@opentelemetry/api';
import {
  buildEvent,
  createPairId,
  extractOtelContext,
  resolveSinkPath,
  safeLabel as pvlSafeLabel,
  type PanoramicBoundaryRole,
  type PanoramicEventV1,
} from '@panoramicviewlabs/core';
import type { PhalanxEvent, TransactionLogEntry } from '@phalanxduel/shared';

export type PanoramicStatus = 'up' | 'down';
export type PanoramicConfidence = 'high' | 'observed-failure';
export type PanoramicRole = 'ingress' | 'egress' | 'exception' | 'checkpoint';
export type PanoramicAuthMethod =
  | 'password'
  | 'recovery_code'
  | 'session_cookie'
  | 'jwt_bearer'
  | 'ed25519_key'
  | 'device_flow'
  | 'passkey';
export type PanoramicWorkflowId =
  | 'auth.enroll'
  | 'auth.authenticate'
  | 'auth.recover'
  | 'auth.session_bind'
  | 'auth.promote'
  | 'auth.device_link'
  | 'ws.session'
  | 'match.bootstrap'
  | 'turn.action'
  | 'combat.resolution'
  | 'match.recovery'
  | 'match.spectate';

export interface PanoramicRecord {
  timestamp: string;
  trace_id: string;
  span_id: string;
  match_id: string;
  qa_run_id?: string;
  service_name: 'phx-server';
  service_namespace: 'phalanxduel';
  deployment_environment: 'local';
  lane: string;
  kind: string;
  label: string;
  status: PanoramicStatus;
  duration_ms: number;
  source: string;
  confidence: PanoramicConfidence;
  workflow_id?: PanoramicWorkflowId;
  pair_id?: string;
  role?: PanoramicRole;
  node_id?: string;
  auth_method?: PanoramicAuthMethod;
  key_fingerprint?: string;
  intersection_id?: string;
  error_code?: string;
  ws_session_id?: string;
  otel_trace_id?: string;
  otel_span_id?: string;
  phase_before?: string;
  phase_after?: string;
  sequence_number?: number;
  action_type?: string;
  phase?: string;
  state_hash_before?: string;
  state_hash_after?: string;
  turn_hash?: string;
  phase_trace_digest?: string;
  msg_id?: string | null;
  player_index?: number;
  narrative_ref?: string;
  payload?: Record<string, unknown>;
}

export interface PanoramicProcessInput {
  workflowId: PanoramicWorkflowId;
  pairId: string;
  role: PanoramicRole;
  nodeId: string;
  authMethod?: PanoramicAuthMethod;
  keyFingerprint?: string;
  lane: string;
  kind: string;
  label: string;
  source: string;
  matchId?: string;
  qaRunId?: string;
  wsSessionId?: string;
  otelTraceId?: string;
  otelSpanId?: string;
  intersectionId?: string;
  errorCode?: string;
  durationMs?: number;
  sequenceNumber?: number;
  actionType?: string;
  phaseBefore?: string;
  phaseAfter?: string;
  stateHashBefore?: string;
  stateHashAfter?: string;
  turnHash?: string;
  phaseTraceDigest?: string;
  msgId?: string | null;
  playerIndex?: number;
  timestamp?: string;
  payload?: Record<string, unknown>;
}

let writeQueue = Promise.resolve();
let directoryReady: Promise<void> | undefined;

function enabledPath(): string | undefined {
  return resolveSinkPath(process.env);
}

function traceIdForMatch(matchId: string): string {
  const cleaned = matchId.replace(/-/g, '').toLowerCase();
  return cleaned.length >= 16 ? cleaned.slice(0, 32).padEnd(32, '0') : '0'.repeat(32);
}

function spanIdForSequence(sequenceNumber: number): string {
  return sequenceNumber.toString(16).padStart(16, '0').slice(-16);
}

function safeLabel(value: string): string {
  return pvlSafeLabel(value, 120);
}

export function createPanoramicPairId(prefix: string): string {
  return createPairId(prefix);
}

const WORKFLOW_NARRATIVE_REF: Partial<Record<PanoramicWorkflowId, string>> = {
  'auth.enroll': 'narrative/phalanx-http-aspect',
  'auth.authenticate': 'narrative/phalanx-http-aspect',
  'auth.recover': 'narrative/phalanx-http-aspect',
  'auth.session_bind': 'narrative/phalanx-http-aspect',
  'auth.promote': 'narrative/phalanx-http-aspect',
  'auth.device_link': 'narrative/phalanx-http-aspect',
  'ws.session': 'narrative/phalanx-match-lifecycle',
  'match.bootstrap': 'narrative/phalanx-match-bootstrap',
  'turn.action': 'narrative/phalanx-turn-action',
  'combat.resolution': 'narrative/phalanx-combat-resolution',
  'match.recovery': 'narrative/phalanx-match-lifecycle',
  'match.spectate': 'narrative/phalanx-match-lifecycle',
};

export function resolveNarrativeRef(
  workflowId?: PanoramicWorkflowId,
  nodeId?: string,
): string | undefined {
  if (nodeId === 'err.action_rejected' || nodeId === 'gate.validate_action') {
    return 'narrative/phalanx-validate-action';
  }
  return workflowId ? WORKFLOW_NARRATIVE_REF[workflowId] : undefined;
}

const OPTIONAL_EXTENSION_KEYS: readonly (keyof PanoramicRecord)[] = [
  'narrative_ref',
  'qa_run_id',
  'sequence_number',
  'action_type',
  'phase_before',
  'phase_after',
  'state_hash_before',
  'state_hash_after',
  'turn_hash',
  'phase_trace_digest',
  'player_index',
  'msg_id',
  'ws_session_id',
  'auth_method',
  'key_fingerprint',
  'intersection_id',
  'payload',
];

function toEventExtensions(record: PanoramicRecord): Record<string, unknown> {
  const extensions: Record<string, unknown> = {
    match_id: record.match_id,
    kind: record.kind,
    label: record.label,
  };
  for (const key of OPTIONAL_EXTENSION_KEYS) {
    const val = record[key];
    if (val !== undefined && val !== '') {
      extensions[key] = val;
    }
  }
  return extensions;
}

/** Convert a Phalanx Duel PanoramicRecord into the canonical panoramic.event.v1 envelope. */
export function toPanoramicEventV1(record: PanoramicRecord): PanoramicEventV1 {
  const roleMap: Record<PanoramicRole, PanoramicBoundaryRole> = {
    ingress: 'ingress',
    egress: 'egress',
    exception: 'error',
    checkpoint: 'checkpoint',
  };
  return buildEvent({
    observed_at: record.timestamp,
    journey_id: record.match_id,
    run_id: record.qa_run_id ?? record.ws_session_id ?? record.span_id,
    correlation_id: record.ws_session_id ?? record.trace_id,
    workflow_id: record.workflow_id ?? 'combat.resolution',
    flow_id: `${record.workflow_id ?? 'combat.resolution'}.v1`,
    cohort: record.qa_run_id ? 'control' : 'operational',
    fixture_key: record.qa_run_id ?? null,
    checkpoint_id: record.node_id ?? record.kind,
    stage: record.lane,
    component: record.source,
    outcome: record.status === 'down' ? 'failed' : 'ok',
    error_code: record.error_code ?? null,
    boundary: record.role
      ? {
          pair_id: record.pair_id ?? null,
          role: roleMap[record.role],
        }
      : null,
    ...(record.node_id === 'err.action_rejected'
      ? {
          gate: {
            gate_id: 'validate-action',
            disposition: 'rejected',
            reason_code: record.error_code ?? null,
          },
        }
      : {}),
    timing: { duration_ms: record.duration_ms },
    service: {
      name: record.service_name,
      namespace: record.service_namespace,
      environment: record.deployment_environment,
    },
    otel:
      record.otel_trace_id && record.otel_span_id
        ? { trace_id: record.otel_trace_id, span_id: record.otel_span_id }
        : null,
    extensions: toEventExtensions(record),
  });
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

function optionalProcessFields(input: PanoramicProcessInput): Partial<PanoramicRecord> {
  const fields: Partial<PanoramicRecord> = {};
  const entries: [keyof PanoramicRecord, unknown][] = [
    ['qa_run_id', input.qaRunId],
    ['auth_method', input.authMethod],
    ['key_fingerprint', input.keyFingerprint ? safeLabel(input.keyFingerprint) : undefined],
    ['intersection_id', input.intersectionId],
    ['error_code', input.errorCode ? safeLabel(input.errorCode) : undefined],
    ['ws_session_id', input.wsSessionId ? safeLabel(input.wsSessionId) : undefined],
    ['otel_trace_id', input.otelTraceId],
    ['otel_span_id', input.otelSpanId],
    ['phase_before', input.phaseBefore],
    ['phase_after', input.phaseAfter],
    ['sequence_number', input.sequenceNumber],
    ['action_type', input.actionType],
    ['state_hash_before', input.stateHashBefore],
    ['state_hash_after', input.stateHashAfter],
    ['turn_hash', input.turnHash],
    ['phase_trace_digest', input.phaseTraceDigest],
    ['msg_id', input.msgId],
    ['player_index', input.playerIndex],
    ['payload', input.payload],
  ];
  for (const [key, value] of entries) {
    if (value !== undefined) {
      (fields as Record<string, unknown>)[key] = value;
    }
  }
  return fields;
}

export function buildPanoramicProcessRecord(input: PanoramicProcessInput): PanoramicRecord {
  const isException = input.role === 'exception';
  const matchId = input.matchId ?? 'session';
  const traceId = nonEmpty(input.otelTraceId) ?? traceIdForMatch(matchId);
  const fallbackSpanId =
    input.sequenceNumber !== undefined
      ? spanIdForSequence(input.sequenceNumber)
      : input.pairId
          .replace(/[^a-f0-9]/gi, '')
          .padEnd(16, '0')
          .slice(0, 16);
  const spanId = nonEmpty(input.otelSpanId) ?? fallbackSpanId;

  return {
    timestamp: input.timestamp ?? new Date().toISOString(),
    trace_id: traceId,
    span_id: spanId,
    match_id: matchId,
    service_name: 'phx-server',
    service_namespace: 'phalanxduel',
    deployment_environment: 'local',
    lane: input.lane,
    kind: safeLabel(input.kind),
    label: safeLabel(input.label),
    status: isException ? 'down' : 'up',
    duration_ms: Math.max(0, Math.round((input.durationMs ?? 0) * 100) / 100),
    source: input.source,
    confidence: isException ? 'observed-failure' : 'high',
    workflow_id: input.workflowId,
    pair_id: input.pairId,
    role: input.role,
    node_id: input.nodeId,
    narrative_ref: resolveNarrativeRef(input.workflowId, input.nodeId),
    ...optionalProcessFields(input),
  };
}

export type PanoramicTurnMeta = string | { qaRunId?: string; pairId?: string };

export function buildPanoramicTurnRecords(
  matchId: string,
  entry: TransactionLogEntry,
  events: PhalanxEvent[],
  meta?: PanoramicTurnMeta,
): PanoramicRecord[] {
  const qaRunId = typeof meta === 'string' ? meta : meta?.qaRunId;
  const pairId = typeof meta === 'string' ? undefined : meta?.pairId;
  const traceId = traceIdForMatch(matchId);
  const spanId = spanIdForSequence(entry.sequenceNumber);
  const base = {
    timestamp: entry.timestamp,
    trace_id: traceId,
    span_id: spanId,
    match_id: matchId,
    ...(qaRunId ? { qa_run_id: qaRunId } : {}),
    ...(pairId ? { pair_id: pairId } : {}),
    workflow_id: 'combat.resolution' as const,
    role: 'checkpoint' as const,
    node_id: 'engine.event',
    narrative_ref: resolveNarrativeRef('combat.resolution', 'engine.event'),
    service_name: 'phx-server' as const,
    service_namespace: 'phalanxduel' as const,
    deployment_environment: 'local' as const,
    sequence_number: entry.sequenceNumber,
    action_type: entry.action.type,
    player_index: 'playerIndex' in entry.action ? entry.action.playerIndex : undefined,
    state_hash_before: entry.stateHashBefore,
    state_hash_after: entry.stateHashAfter,
    turn_hash: entry.turnHash,
    phase_trace_digest: entry.phaseTraceDigest,
    msg_id: entry.msgId,
    lane: 'game-engine',
    status: 'up' as const,
    duration_ms: 0,
    confidence: 'high' as const,
  };

  if (events.length === 0) {
    return [
      {
        ...base,
        kind: 'turn.committed',
        label: safeLabel(`${entry.action.type} committed`),
        source: 'server/src/match-actor.ts',
      },
    ];
  }

  return events.map((event) => ({
    ...base,
    kind: safeLabel(event.name),
    label: safeLabel(event.name),
    source: 'engine/src/events.ts',
    ...(event.payload && Object.keys(event.payload).length > 0
      ? { payload: event.payload as Record<string, unknown> }
      : {}),
  }));
}

export type PanoramicFailureMeta =
  | string
  | { qaRunId?: string; errorCode?: string; pairId?: string };

export function buildPanoramicFailureRecord(
  matchId: string,
  actionType: string,
  timestamp = new Date().toISOString(),
  meta?: PanoramicFailureMeta,
): PanoramicRecord {
  const qaRunId = typeof meta === 'string' ? meta : meta?.qaRunId;
  const errorCode = typeof meta === 'string' ? undefined : meta?.errorCode;
  const pairId = typeof meta === 'string' ? undefined : meta?.pairId;
  return {
    timestamp,
    trace_id: traceIdForMatch(matchId),
    span_id: spanIdForSequence(0),
    match_id: matchId,
    ...(qaRunId ? { qa_run_id: qaRunId } : {}),
    ...(pairId ? { pair_id: pairId } : {}),
    ...(errorCode ? { error_code: safeLabel(errorCode) } : {}),
    workflow_id: 'turn.action',
    role: 'exception',
    node_id: 'err.action_rejected',
    narrative_ref: resolveNarrativeRef('turn.action', 'err.action_rejected'),
    intersection_id: 'intersection.action_rejected',
    service_name: 'phx-server',
    service_namespace: 'phalanxduel',
    deployment_environment: 'local',
    lane: 'state-machine',
    kind: 'action.rejected',
    label: safeLabel(`${actionType} rejected`),
    status: 'down',
    duration_ms: 0,
    source: 'server/src/match-actor.ts',
    confidence: 'observed-failure',
    action_type: actionType,
  };
}

export interface PanoramicAuthPairHandle {
  pairId: string;
  egress: (label: string, egressNodeId?: string) => void;
  exception: (intersectionId: string, errorCode: string, label: string) => void;
}

export function startPanoramicAuthPair(opts: {
  workflowId: Extract<
    PanoramicWorkflowId,
    | 'auth.enroll'
    | 'auth.authenticate'
    | 'auth.recover'
    | 'auth.session_bind'
    | 'auth.promote'
    | 'auth.device_link'
  >;
  prefix: string;
  ingressNodeId: string;
  egressNodeId: string;
  authMethod: PanoramicAuthMethod;
  label: string;
  source: string;
}): PanoramicAuthPairHandle {
  const pairId = createPanoramicPairId(opts.prefix);
  const startedAt = performance.now();
  const otelCtx = extractOtelContext(trace.getActiveSpan());
  const otelTraceId = otelCtx?.trace_id ?? undefined;
  const otelSpanId = otelCtx?.span_id ?? undefined;

  emitPanoramicRecords([
    buildPanoramicProcessRecord({
      workflowId: opts.workflowId,
      pairId,
      role: 'ingress',
      nodeId: opts.ingressNodeId,
      authMethod: opts.authMethod,
      lane: 'identity-auth',
      kind: `${opts.workflowId}.ingress`,
      label: opts.label,
      source: opts.source,
      matchId: 'auth',
      otelTraceId,
      otelSpanId,
    }),
  ]);

  return {
    pairId,
    egress(label: string, egressNodeId = opts.egressNodeId): void {
      emitPanoramicRecords([
        buildPanoramicProcessRecord({
          workflowId: opts.workflowId,
          pairId,
          role: 'egress',
          nodeId: egressNodeId,
          authMethod: opts.authMethod,
          lane: 'identity-auth',
          kind: `${opts.workflowId}.egress`,
          label,
          source: opts.source,
          matchId: 'auth',
          otelTraceId,
          otelSpanId,
          durationMs: performance.now() - startedAt,
        }),
      ]);
    },
    exception(intersectionId: string, errorCode: string, label: string): void {
      emitPanoramicRecords([
        buildPanoramicProcessRecord({
          workflowId: opts.workflowId,
          pairId,
          role: 'exception',
          nodeId: `err.${intersectionId.replace(/^intersection\./, '')}`,
          intersectionId,
          errorCode,
          authMethod: opts.authMethod,
          lane: 'identity-auth',
          kind: `${opts.workflowId}.interrupted`,
          label,
          source: opts.source,
          matchId: 'auth',
          otelTraceId,
          otelSpanId,
          durationMs: performance.now() - startedAt,
        }),
      ]);
    },
  };
}

export type PanoramicAuthWorkflowId = Extract<
  PanoramicWorkflowId,
  | 'auth.enroll'
  | 'auth.authenticate'
  | 'auth.recover'
  | 'auth.session_bind'
  | 'auth.promote'
  | 'auth.device_link'
>;

export function challengePairId(challengeId: string): string {
  return `chl-${challengeId.replace(/-/g, '').slice(0, 12)}`;
}

function activeOtelIds(): { otelTraceId?: string; otelSpanId?: string } {
  const otelCtx = extractOtelContext(trace.getActiveSpan());
  return {
    otelTraceId: otelCtx?.trace_id ?? undefined,
    otelSpanId: otelCtx?.span_id ?? undefined,
  };
}

export function emitPanoramicAsyncAuthIngress(opts: {
  workflowId: PanoramicAuthWorkflowId;
  pairId: string;
  ingressNodeId: string;
  authMethod: PanoramicAuthMethod;
  keyFingerprint?: string;
  label: string;
  source: string;
}): void {
  const { otelTraceId, otelSpanId } = activeOtelIds();
  emitPanoramicRecords([
    buildPanoramicProcessRecord({
      workflowId: opts.workflowId,
      pairId: opts.pairId,
      role: 'ingress',
      nodeId: opts.ingressNodeId,
      authMethod: opts.authMethod,
      keyFingerprint: opts.keyFingerprint,
      lane: 'identity-auth',
      kind: `${opts.workflowId}.ingress`,
      label: opts.label,
      source: opts.source,
      matchId: 'auth',
      otelTraceId,
      otelSpanId,
    }),
  ]);
}

export function emitPanoramicAsyncAuthEgress(opts: {
  workflowId: PanoramicAuthWorkflowId;
  pairId: string;
  egressNodeId: string;
  authMethod: PanoramicAuthMethod;
  keyFingerprint?: string;
  label: string;
  source: string;
  durationMs?: number;
}): void {
  const { otelTraceId, otelSpanId } = activeOtelIds();
  emitPanoramicRecords([
    buildPanoramicProcessRecord({
      workflowId: opts.workflowId,
      pairId: opts.pairId,
      role: 'egress',
      nodeId: opts.egressNodeId,
      authMethod: opts.authMethod,
      keyFingerprint: opts.keyFingerprint,
      lane: 'identity-auth',
      kind: `${opts.workflowId}.egress`,
      label: opts.label,
      source: opts.source,
      matchId: 'auth',
      otelTraceId,
      otelSpanId,
      durationMs: opts.durationMs,
    }),
  ]);
}

export function emitPanoramicAsyncAuthException(opts: {
  workflowId: PanoramicAuthWorkflowId;
  pairId: string;
  intersectionId: string;
  errorCode: string;
  authMethod: PanoramicAuthMethod;
  keyFingerprint?: string;
  label: string;
  source: string;
  durationMs?: number;
}): void {
  const { otelTraceId, otelSpanId } = activeOtelIds();
  emitPanoramicRecords([
    buildPanoramicProcessRecord({
      workflowId: opts.workflowId,
      pairId: opts.pairId,
      role: 'exception',
      nodeId: `err.${opts.intersectionId.replace(/^intersection\./, '')}`,
      intersectionId: opts.intersectionId,
      errorCode: opts.errorCode,
      authMethod: opts.authMethod,
      keyFingerprint: opts.keyFingerprint,
      lane: 'identity-auth',
      kind: `${opts.workflowId}.interrupted`,
      label: opts.label,
      source: opts.source,
      matchId: 'auth',
      otelTraceId,
      otelSpanId,
      durationMs: opts.durationMs,
    }),
  ]);
}

export function emitPanoramicRecords(records: PanoramicRecord[]): void {
  const path = enabledPath();
  if (!path || records.length === 0) return;

  writeQueue = writeQueue
    .then(async () => {
      directoryReady ??= mkdir(dirname(path), { recursive: true }).then(() => undefined);
      await directoryReady;
      await appendFile(
        path,
        `${records.map((record) => JSON.stringify(toPanoramicEventV1(record))).join('\n')}\n`,
        'utf8',
      );
    })
    .catch((error: unknown) => {
      // Observability must never affect gameplay or action persistence.
      console.warn('[Pavel/PVL] failed to append local evidence:', error);
    });
}
