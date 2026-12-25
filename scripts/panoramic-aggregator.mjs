import { open, stat } from 'node:fs/promises';

export const WORKFLOW_CATALOG = [
  {
    id: 'auth.enroll',
    domain: 'identity',
    phase: 'P1+P2 live · P4 planned',
    title: 'Identity Enrollment',
    lane: 'identity-auth',
    ingressNode: 'auth.enroll.ingress',
    ingressLabel: 'Enroll Account',
    egressNode: 'auth.enroll.egress',
    egressLabel: 'Principal + Codes',
    intent: 'Create email-optional account, bind credential, and issue recovery/session.',
  },
  {
    id: 'auth.authenticate',
    domain: 'identity',
    phase: 'P1+P2 live · P3–P4 planned',
    title: 'Identity Sign-In',
    lane: 'identity-auth',
    ingressNode: 'auth.login.ingress',
    ingressLabel: 'Credential Proof',
    egressNode: 'auth.login.egress',
    egressLabel: 'Verified Session',
    intent: 'Verify handle/email/key/passkey proof, enforce lockouts, and issue session.',
  },
  {
    id: 'auth.recover',
    domain: 'identity',
    phase: 'P1 live · P2 key revoke',
    title: 'Account Recovery',
    lane: 'identity-auth',
    ingressNode: 'auth.recover.ingress',
    ingressLabel: 'Recovery Proof',
    egressNode: 'auth.recover.egress',
    egressLabel: 'Stamp Rotated',
    intent: 'Consume single-use recovery code or rotate keys, invalidating prior sessions.',
  },
  {
    id: 'auth.session_bind',
    domain: 'identity',
    phase: 'P1+P2 live · P3–P4 shared',
    title: 'Session Restore & Bind',
    lane: 'identity-auth',
    ingressNode: 'auth.session.ingress',
    ingressLabel: 'Token / Cookie',
    egressNode: 'auth.session.egress',
    egressLabel: 'Bound Principal',
    intent: 'Validate active session stamp and bridge identity into lobby and WebSocket.',
  },
  {
    id: 'auth.promote',
    domain: 'identity',
    phase: 'P2 live',
    title: 'LAN → Main Promotion',
    lane: 'identity-auth',
    ingressNode: 'auth.promote.ingress',
    ingressLabel: 'LAN Key Proof',
    egressNode: 'auth.promote.egress',
    egressLabel: 'Main Claimed',
    intent: 'Zero-trust Ed25519 claim on Main with deterministic replay hash verification.',
  },
  {
    id: 'auth.device_link',
    domain: 'identity',
    phase: 'P3 inventory',
    title: 'QR Device Link',
    lane: 'identity-auth',
    ingressNode: 'auth.device.ingress',
    ingressLabel: 'Device Code',
    egressNode: 'auth.device.egress',
    egressLabel: 'Scoped Token',
    intent: 'RFC 8628 async pair from console/CLI QR ingress through phone approval to token.',
  },
  {
    id: 'ws.session',
    domain: 'gameplay',
    phase: 'live',
    title: 'WebSocket Session',
    lane: 'ws-transport',
    ingressNode: 'ws.connect.ingress',
    ingressLabel: 'WS Connect',
    egressNode: 'ws.connect.egress',
    egressLabel: 'Clean Close',
    intent: 'Authenticated or guest socket binds, stays alive, and closes cleanly.',
  },
  {
    id: 'match.bootstrap',
    domain: 'gameplay',
    phase: 'live',
    title: 'Match Bootstrap',
    lane: 'match-session',
    ingressNode: 'match.create.ingress',
    ingressLabel: 'Create / Join',
    egressNode: 'match.create.egress',
    egressLabel: 'Seat Bound + State',
    intent: 'Match creation or join assigns seat and broadcasts redacted initial state.',
  },
  {
    id: 'turn.action',
    domain: 'gameplay',
    phase: 'live',
    title: 'Turn Action Pipeline',
    lane: 'ws-transport',
    ingressNode: 'action.ws.ingress',
    ingressLabel: 'Action Received',
    egressNode: 'action.ws.egress',
    egressLabel: 'Persisted + Broadcast',
    intent: 'Inbound player action passes boundary validation, commits, and broadcasts.',
  },
  {
    id: 'combat.resolution',
    domain: 'gameplay',
    phase: 'live',
    title: 'Engine & Combat Resolution',
    lane: 'game-engine',
    ingressNode: 'engine.resolve.ingress',
    ingressLabel: 'Engine Apply',
    egressNode: 'engine.resolve.egress',
    egressLabel: 'Hash Chained Commit',
    intent: 'Deterministic engine resolves turn, emits events, and chains state hashes.',
  },
  {
    id: 'match.recovery',
    domain: 'gameplay',
    phase: 'live',
    title: 'Session Recovery',
    lane: 'match-session',
    ingressNode: 'match.rejoin.ingress',
    ingressLabel: 'Rejoin Request',
    egressNode: 'match.rejoin.egress',
    egressLabel: 'State Resynced',
    intent: 'Reconnecting seat rebinds to authoritative match state without drift.',
  },
  {
    id: 'match.spectate',
    domain: 'gameplay',
    phase: 'live',
    title: 'Spectator Stream',
    lane: 'match-session',
    ingressNode: 'match.watch.ingress',
    ingressLabel: 'Watch Request',
    egressNode: 'match.watch.egress',
    egressLabel: 'Redacted Stream',
    intent: 'Spectator attaches and receives fog-of-war redacted state.',
  },
];

// ponytail: tail-bounded read (last 1.5 MB) keeps live polling <15ms on multi-MB JSONL files;
// upgrade to incremental byte-offset streaming if a single live match exceeds 1.5 MB of JSONL.
const MAX_TAIL_BYTES = 1_500_000;
const OPEN_ORPHAN_THRESHOLD_MS = 5000;

export async function readRecentPanoramicRecords(filePath, options = {}) {
  const maxBytes = options.maxBytes ?? MAX_TAIL_BYTES;
  let fileStat;
  try {
    fileStat = await stat(filePath);
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      return { records: [], fileSize: 0, truncated: false };
    }
    throw error;
  }

  const readSize = Math.min(fileStat.size, maxBytes);
  const startPos = Math.max(0, fileStat.size - readSize);
  const handle = await open(filePath, 'r');
  let raw = '';
  try {
    const buffer = Buffer.alloc(readSize);
    await handle.read(buffer, 0, readSize, startPos);
    raw = buffer.toString('utf8');
  } finally {
    await handle.close();
  }

  const lines = raw.split(/\r?\n/);
  // If we started mid-file, drop the potentially partial first line.
  if (startPos > 0 && lines.length > 0) {
    lines.shift();
  }

  const records = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      records.push(normalizePanoramicRecord(JSON.parse(trimmed)));
    } catch {
      // Skip partially flushed line during concurrent append.
    }
  }

  return {
    records,
    fileSize: fileStat.size,
    truncated: startPos > 0,
  };
}

export function normalizePanoramicRecord(raw) {
  if (!raw || raw.schema_version !== 'panoramic.event.v1') return raw;
  const ext = raw.extensions || {};
  const roleMap = { error: 'exception' };
  const boundaryRole = raw.boundary?.role;
  const role = boundaryRole ? roleMap[boundaryRole] || boundaryRole : undefined;
  return {
    timestamp: raw.observed_at,
    trace_id: raw.otel?.trace_id || raw.correlation_id || raw.journey_id,
    span_id: raw.otel?.span_id || raw.run_id,
    match_id: ext.match_id || raw.journey_id || 'session',
    qa_run_id: ext.qa_run_id ?? raw.fixture_key ?? undefined,
    lane: raw.stage || 'game-engine',
    kind: ext.kind || raw.checkpoint_id,
    label: ext.label || ext.kind || raw.checkpoint_id,
    status: raw.outcome === 'failed' ? 'down' : 'up',
    duration_ms: raw.timing?.duration_ms ?? 0,
    source: raw.component || 'phx-server',
    confidence: raw.outcome === 'failed' ? 'observed-failure' : 'high',
    workflow_id: raw.workflow_id,
    pair_id: raw.boundary?.pair_id ?? undefined,
    role,
    node_id: raw.checkpoint_id,
    auth_method: ext.auth_method,
    key_fingerprint: ext.key_fingerprint,
    intersection_id: ext.intersection_id,
    error_code: raw.error_code ?? raw.gate?.reason_code ?? undefined,
    ws_session_id: ext.ws_session_id,
    otel_trace_id: raw.otel?.trace_id ?? undefined,
    otel_span_id: raw.otel?.span_id ?? undefined,
    phase_before: ext.phase_before,
    phase_after: ext.phase_after,
    sequence_number: ext.sequence_number,
    action_type: ext.action_type,
    state_hash_before: ext.state_hash_before,
    state_hash_after: ext.state_hash_after,
    turn_hash: ext.turn_hash,
    phase_trace_digest: ext.phase_trace_digest,
    msg_id: ext.msg_id,
    player_index: ext.player_index,
    narrative_ref: raw.narrative_ref ?? ext.narrative_ref,
    payload: ext.payload,
  };
}

function inferRole(record) {
  if (record.role) return record.role;
  if (record.status === 'down' || record.confidence === 'observed-failure') return 'exception';
  return 'checkpoint';
}

function inferWorkflowId(record) {
  if (record.workflow_id) return record.workflow_id;
  if (record.lane === 'state-machine' || record.kind === 'action.rejected') return 'turn.action';
  return 'combat.resolution';
}

function inferPairId(record) {
  if (record.pair_id) return record.pair_id;
  const matchPrefix = String(record.match_id || 'session').slice(0, 8);
  if (record.sequence_number !== undefined) {
    return `legacy-${matchPrefix}-seq${record.sequence_number}`;
  }
  return `legacy-${matchPrefix}-${record.span_id || record.timestamp}`;
}

function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return Math.round(sorted[Math.max(0, idx)] * 100) / 100;
}

function matchesSearch(pair, queryText) {
  if (!queryText) return true;
  const needle = queryText.toLowerCase();
  const haystack = [
    pair.pair_id,
    pair.workflow_id,
    pair.auth_method,
    pair.key_fingerprint,
    pair.match_id,
    pair.ws_session_id,
    pair.otel_trace_id,
    pair.trace_id,
    pair.qa_run_id,
    pair.action_type,
    pair.phase_before,
    pair.phase_after,
    pair.turn_hash,
    pair.state_hash_before,
    pair.state_hash_after,
    pair.ingress?.node_id,
    pair.ingress?.label,
    pair.egress?.node_id,
    pair.egress?.label,
    pair.exception?.node_id,
    pair.exception?.intersection_id,
    pair.exception?.error_code,
    pair.exception?.label,
    ...pair.checkpoints.map((cp) => cp.kind),
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  return haystack.includes(needle);
}

export function buildPanoramicSnapshot(records, filters = {}, nowMs = Date.now()) {
  const sinceMs = filters.since ? Date.parse(filters.since) : NaN;
  const scopedRecords = Number.isFinite(sinceMs)
    ? records.filter((r) => Date.parse(r.timestamp || '') >= sinceMs)
    : records;

  const pairMap = new Map();

  for (const rec of scopedRecords) {
    const role = inferRole(rec);
    const workflowId = inferWorkflowId(rec);
    const pairId = inferPairId(rec);

    let pair = pairMap.get(pairId);
    if (!pair) {
      pair = {
        pair_id: pairId,
        workflow_id: workflowId,
        auth_method: rec.auth_method || null,
        key_fingerprint: rec.key_fingerprint || null,
        match_id: rec.match_id || 'session',
        ws_session_id: rec.ws_session_id || null,
        otel_trace_id: rec.otel_trace_id || null,
        otel_span_id: rec.otel_span_id || null,
        trace_id: rec.trace_id || null,
        qa_run_id: rec.qa_run_id || null,
        action_type: rec.action_type || null,
        player_index: rec.player_index ?? null,
        sequence_number: rec.sequence_number ?? null,
        phase_before: rec.phase_before || null,
        phase_after: rec.phase_after || null,
        state_hash_before: rec.state_hash_before || null,
        state_hash_after: rec.state_hash_after || null,
        turn_hash: rec.turn_hash || null,
        msg_id: rec.msg_id ?? null,
        duration_ms: 0,
        started_at: rec.timestamp || null,
        updated_at: rec.timestamp || null,
        ingress: null,
        egress: null,
        exception: null,
        checkpoints: [],
        state: 'open',
      };
      pairMap.set(pairId, pair);
    }

    if (rec.match_id && pair.match_id === 'session') pair.match_id = rec.match_id;
    if (rec.auth_method && !pair.auth_method) pair.auth_method = rec.auth_method;
    if (rec.key_fingerprint && !pair.key_fingerprint) pair.key_fingerprint = rec.key_fingerprint;
    if (rec.ws_session_id && !pair.ws_session_id) pair.ws_session_id = rec.ws_session_id;
    if (rec.otel_trace_id && !pair.otel_trace_id) pair.otel_trace_id = rec.otel_trace_id;
    if (rec.otel_span_id && !pair.otel_span_id) pair.otel_span_id = rec.otel_span_id;
    if (rec.qa_run_id && !pair.qa_run_id) pair.qa_run_id = rec.qa_run_id;
    if (rec.action_type && !pair.action_type) pair.action_type = rec.action_type;
    if (rec.player_index !== undefined && pair.player_index === null) {
      pair.player_index = rec.player_index;
    }
    if (rec.sequence_number !== undefined) pair.sequence_number = rec.sequence_number;
    if (rec.phase_before && !pair.phase_before) pair.phase_before = rec.phase_before;
    if (rec.phase_after) pair.phase_after = rec.phase_after;
    if (rec.state_hash_before && !pair.state_hash_before) {
      pair.state_hash_before = rec.state_hash_before;
    }
    if (rec.state_hash_after) pair.state_hash_after = rec.state_hash_after;
    if (rec.turn_hash) pair.turn_hash = rec.turn_hash;
    if (rec.msg_id !== undefined && pair.msg_id === null) pair.msg_id = rec.msg_id;
    if (rec.duration_ms > 0) pair.duration_ms = rec.duration_ms;
    if (rec.timestamp) {
      if (!pair.started_at || rec.timestamp < pair.started_at) pair.started_at = rec.timestamp;
      if (!pair.updated_at || rec.timestamp > pair.updated_at) pair.updated_at = rec.timestamp;
    }

    if (role === 'ingress') {
      pair.ingress = {
        node_id: rec.node_id || `${workflowId}.ingress`,
        kind: rec.kind,
        label: rec.label,
        timestamp: rec.timestamp,
        source: rec.source,
      };
    } else if (role === 'egress') {
      pair.egress = {
        node_id: rec.node_id || `${workflowId}.egress`,
        kind: rec.kind,
        label: rec.label,
        timestamp: rec.timestamp,
        source: rec.source,
      };
    } else if (role === 'exception') {
      pair.exception = {
        node_id: rec.node_id || 'err.exception',
        intersection_id: rec.intersection_id || `intersection.${rec.kind || 'unknown'}`,
        error_code: rec.error_code || rec.kind || 'EXCEPTION',
        kind: rec.kind,
        label: rec.label,
        timestamp: rec.timestamp,
        source: rec.source,
      };
    } else {
      pair.checkpoints.push({
        kind: rec.kind,
        label: rec.label,
        timestamp: rec.timestamp,
        source: rec.source,
      });
    }
  }

  // Finalize pair states
  const allPairs = Array.from(pairMap.values()).map((pair) => {
    if (pair.exception) {
      pair.state = pair.ingress ? 'interrupted' : 'exception_only';
    } else if (pair.egress) {
      pair.state = 'completed';
    } else if (!pair.ingress && pair.checkpoints.length > 0) {
      // Legacy pre-pairing engine turn records (before ingress/egress instrumentation)
      pair.state = 'completed';
      const last = pair.checkpoints[pair.checkpoints.length - 1];
      pair.egress = {
        node_id: 'engine.resolve.egress',
        kind: last.kind,
        label: `${pair.action_type || 'turn'} committed (legacy)`,
        timestamp: last.timestamp,
        source: last.source,
      };
    } else {
      pair.state = 'open';
    }
    return pair;
  });

  // Sort newest first
  allPairs.sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')));

  // Build per-match index & hash-chain verification across ALL scoped pairs (before match filter)
  const matchMap = new Map();
  for (const pair of allPairs) {
    const mid = pair.match_id || 'session';
    let entry = matchMap.get(mid);
    if (!entry) {
      entry = {
        match_id: mid,
        pair_count: 0,
        completed: 0,
        interrupted: 0,
        open: 0,
        last_phase: null,
        last_seen_at: pair.updated_at,
        otel_trace_ids: new Set(),
        seqPairs: [],
      };
      matchMap.set(mid, entry);
    }
    entry.pair_count += 1;
    if (pair.state === 'completed') entry.completed += 1;
    else if (pair.state === 'interrupted' || pair.state === 'exception_only') {
      entry.interrupted += 1;
    } else {
      entry.open += 1;
    }
    if (!entry.last_phase && pair.phase_after) entry.last_phase = pair.phase_after;
    if (pair.updated_at && (!entry.last_seen_at || pair.updated_at > entry.last_seen_at)) {
      entry.last_seen_at = pair.updated_at;
    }
    if (pair.otel_trace_id) entry.otel_trace_ids.add(pair.otel_trace_id);
    if (
      pair.workflow_id === 'combat.resolution' &&
      pair.sequence_number !== null &&
      pair.state_hash_before &&
      pair.state_hash_after
    ) {
      entry.seqPairs.push(pair);
    }
  }

  const matches = Array.from(matchMap.values())
    .map((m) => {
      // Verify unbroken cryptographic state-hash chain for contiguous sequences
      const bySeq = new Map();
      for (const p of m.seqPairs) {
        if (!bySeq.has(p.sequence_number)) bySeq.set(p.sequence_number, p);
      }
      const ordered = Array.from(bySeq.values()).sort(
        (a, b) => a.sequence_number - b.sequence_number,
      );
      let chainBreaks = 0;
      let checkedLinks = 0;
      for (let i = 1; i < ordered.length; i++) {
        const prev = ordered[i - 1];
        const curr = ordered[i];
        if (curr.sequence_number === prev.sequence_number + 1) {
          checkedLinks += 1;
          if (curr.state_hash_before !== prev.state_hash_after) {
            chainBreaks += 1;
          }
        }
      }
      return {
        match_id: m.match_id,
        pair_count: m.pair_count,
        completed: m.completed,
        interrupted: m.interrupted,
        open: m.open,
        last_phase: m.last_phase,
        last_seen_at: m.last_seen_at,
        otel_trace_ids: Array.from(m.otel_trace_ids).slice(0, 8),
        hash_chain: {
          checked_links: checkedLinks,
          breaks: chainBreaks,
          valid: chainBreaks === 0,
        },
      };
    })
    .sort((a, b) => String(b.last_seen_at || '').localeCompare(String(a.last_seen_at || '')));

  const domainWfIds =
    filters.domain && filters.domain !== 'all'
      ? new Set(WORKFLOW_CATALOG.filter((w) => w.domain === filters.domain).map((w) => w.id))
      : null;

  // Apply query filters
  let filteredPairs = allPairs;
  if (domainWfIds) {
    filteredPairs = filteredPairs.filter((p) => domainWfIds.has(p.workflow_id));
  }
  if (filters.match && filters.match !== 'all') {
    filteredPairs = filteredPairs.filter((p) => p.match_id === filters.match);
  }
  if (filters.workflow && filters.workflow !== 'all') {
    filteredPairs = filteredPairs.filter((p) => p.workflow_id === filters.workflow);
  }
  if (filters.state && filters.state !== 'all') {
    if (filters.state === 'interrupted') {
      filteredPairs = filteredPairs.filter(
        (p) => p.state === 'interrupted' || p.state === 'exception_only',
      );
    } else {
      filteredPairs = filteredPairs.filter((p) => p.state === filters.state);
    }
  }
  if (filters.intersection && filters.intersection !== 'all') {
    filteredPairs = filteredPairs.filter(
      (p) => p.exception?.intersection_id === filters.intersection,
    );
  }
  if (filters.q) {
    filteredPairs = filteredPairs.filter((p) => matchesSearch(p, filters.q));
  }

  // Aggregate workflow stats from domain + match-scoped pairs so map stays coherent
  const mapScopePairs = allPairs.filter((p) => {
    if (domainWfIds && !domainWfIds.has(p.workflow_id)) return false;
    if (filters.match && filters.match !== 'all' && p.match_id !== filters.match) return false;
    return true;
  });

  const visibleCatalog = domainWfIds
    ? WORKFLOW_CATALOG.filter((w) => domainWfIds.has(w.id))
    : WORKFLOW_CATALOG;

  const workflows = visibleCatalog.map((wf) => {
    const wfPairs = mapScopePairs.filter((p) => p.workflow_id === wf.id);
    const durations = wfPairs.filter((p) => p.duration_ms > 0).map((p) => p.duration_ms);
    const completed = wfPairs.filter((p) => p.state === 'completed').length;
    const interrupted = wfPairs.filter(
      (p) => p.state === 'interrupted' || p.state === 'exception_only',
    ).length;
    const openCount = wfPairs.filter((p) => p.state === 'open').length;
    const lastActiveAt = wfPairs[0]?.updated_at || null;
    const isHot = lastActiveAt ? nowMs - Date.parse(lastActiveAt) < 4000 : false;
    return {
      ...wf,
      total: wfPairs.length,
      completed,
      interrupted,
      open: openCount,
      p95_ms: percentile(durations, 95),
      last_active_at: lastActiveAt,
      hot: isHot,
    };
  });

  // Aggregate exceptional intersections
  const intersectionMap = new Map();
  for (const pair of mapScopePairs) {
    if (!pair.exception) continue;
    const iid = pair.exception.intersection_id;
    let item = intersectionMap.get(iid);
    if (!item) {
      item = {
        intersection_id: iid,
        node_id: pair.exception.node_id,
        error_codes: new Set(),
        workflow_ids: new Set(),
        count: 0,
        last_seen_at: pair.exception.timestamp || pair.updated_at,
        sample_pair_id: pair.pair_id,
        hot: false,
      };
      intersectionMap.set(iid, item);
    }
    item.count += 1;
    if (pair.exception.error_code) item.error_codes.add(pair.exception.error_code);
    item.workflow_ids.add(pair.workflow_id);
    const ts = pair.exception.timestamp || pair.updated_at;
    if (ts && (!item.last_seen_at || ts > item.last_seen_at)) {
      item.last_seen_at = ts;
      item.sample_pair_id = pair.pair_id;
    }
  }

  const intersections = Array.from(intersectionMap.values())
    .map((item) => ({
      intersection_id: item.intersection_id,
      node_id: item.node_id,
      error_codes: Array.from(item.error_codes),
      workflow_ids: Array.from(item.workflow_ids),
      count: item.count,
      last_seen_at: item.last_seen_at,
      sample_pair_id: item.sample_pair_id,
      hot: item.last_seen_at ? nowMs - Date.parse(item.last_seen_at) < 4000 : false,
    }))
    .sort((a, b) => b.count - a.count);

  const completedPairs = mapScopePairs.filter((p) => p.state === 'completed').length;
  const interruptedPairs = mapScopePairs.filter((p) => p.state === 'interrupted').length;
  const standaloneExceptions = mapScopePairs.filter((p) => p.state === 'exception_only').length;
  const openPairs = mapScopePairs.filter((p) => p.state === 'open');
  // WebSocket sessions are legitimately open while connected; non-session pairs open >5s are orphans.
  const orphanedIngresses = openPairs.filter(
    (p) =>
      p.workflow_id !== 'ws.session' &&
      p.started_at &&
      nowMs - Date.parse(p.started_at) > OPEN_ORPHAN_THRESHOLD_MS,
  ).length;

  const scopedMatches =
    filters.match && filters.match !== 'all'
      ? matches.filter((m) => m.match_id === filters.match)
      : matches;
  const hashBreaks = scopedMatches.reduce((acc, m) => acc + m.hash_chain.breaks, 0);
  const hashLinks = scopedMatches.reduce((acc, m) => acc + m.hash_chain.checked_links, 0);

  let verdict = 'IDLE';
  if (mapScopePairs.length > 0) {
    if (hashBreaks > 0) verdict = 'HASH_CHAIN_BROKEN';
    else if (orphanedIngresses > 0) verdict = 'OPEN_ORPHAN';
    else if (interruptedPairs > 0 || standaloneExceptions > 0) verdict = 'INTERRUPTED';
    else verdict = 'INTENDED';
  }

  const limit = Math.min(Math.max(Number.parseInt(filters.limit || '150', 10) || 150, 10), 500);

  return {
    generated_at: new Date(nowMs).toISOString(),
    summary: {
      verdict,
      total_records: scopedRecords.length,
      total_pairs: mapScopePairs.length,
      completed_pairs: completedPairs,
      interrupted_pairs: interruptedPairs,
      standalone_exceptions: standaloneExceptions,
      open_ingresses: openPairs.length,
      orphaned_ingresses: orphanedIngresses,
      hash_chain_links: hashLinks,
      hash_chain_breaks: hashBreaks,
      hash_chain_valid: hashBreaks === 0,
    },
    workflows,
    intersections,
    matches: matches.slice(0, 40),
    pairs: filteredPairs.slice(0, limit),
    total_filtered_pairs: filteredPairs.length,
  };
}
