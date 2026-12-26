---
title: "Phalanx Duel x Panoramic View Labs: Purpose-to-Signal Walkthrough"
description: "Panoramic View Labs walkthrough explaining what https://phalanxduel.localhost/demo/panoramic is, what Phalanx Duel revealed as load-bearing purpose, and how those invariants map to Panoramic View signals."
status: active
updated: "2026-12-26"
audience: human
initiative: "Panoramic View Labs (PVL, pronounced Pavel)"
related:
  - docs/observability/gameplay-panoramic-view.md
  - docs/observability/panoramic-identity-coverage-plan.md
  - docs/observability/panoramic.catalog.v1.json
  - scripts/panoramic-live-ui.html
  - scripts/panoramic-aggregator.mjs
  - scripts/demo-cockpit-server.mjs
---

# Phalanx Duel x Panoramic View Labs: Purpose-to-Signal Walkthrough

Use this walkthrough at the Studio Workbench (or alongside [panoramicviewlabs.github.io/phalanx](https://panoramicviewlabs.github.io/phalanx/#purpose-walkthrough)) to understand **what `https://phalanxduel.localhost/demo/panoramic` actually is**, **what instrumenting Phalanx Duel revealed about where purpose lives in the system**, and **how every live action maps through `panoramic.event.v1` and OpenTelemetry signals into provable verdict cards**.

---

## 1. What `https://phalanxduel.localhost/demo/panoramic` Is

`https://phalanxduel.localhost/demo/panoramic` is the live **Phalanx Duel Panoramic View Cockpit**. Instead of charting aggregate HTTP status codes ("200 OK volume"), it measures **whether live gameplay still honors the game's declared contract** while you play:

1. **Emission (`server/src/observability/panoramic.ts`):** Runtime seams emit structured `PanoramicRecord` envelopes serialized by `toPanoramicEventV1()` into canonical `panoramic.event.v1` records (`logs/panoramic.jsonl`) and bridged onto active OpenTelemetry spans (`otel.trace_id`, `otel.span_id`).
2. **Folding (`scripts/panoramic-aggregator.mjs`):** `readRecentPanoramicRecords()` tails up to 1.5 MB of `logs/panoramic.jsonl`, and `buildPanoramicSnapshot()` pairs `ingress` -> `egress` / `exception` / `checkpoint` events by `pair_id`, flags `>5s` unclosed handoffs as `orphaned_ingresses`, and verifies contiguous SHA-256 `state_hash_before -> state_hash_after` continuity across `combat.resolution`.
3. **Live Observatory (`scripts/demo-cockpit-server.mjs` + `scripts/panoramic-live-ui.html`):** Served locally on `127.0.0.1:3333` and proxied behind nginx at `https://phalanxduel.localhost/demo/panoramic` (JSON snapshot at `/demo/api/panoramic`), polling every 1 second to render the KPI verdict strip, 12-workflow Process-Pair Topology SVG, 6 live **Proof Anchors**, and the **Identity Spine Inspector** with deep links straight to Jaeger (`https://jaeger.localhost/trace/<otel_trace_id>`).

---

## 2. Where Purpose Is Embedded in Phalanx Duel (What the Game Revealed)

Trying to verify Phalanx Duel purely from external signals exposed six things that actually define whether the game works:

1. **Identity is not complete at HTTP `200`.** A player logging in (`auth.authenticate` / `auth.session_bind`) only fulfills its purpose when that authenticated principal binds to a live WebSocket seat (`ws.session`) without `>5s` hung handshakes or silent `401` drift.
2. **Match creation must be deterministic and fog-of-war-redacted.** Initializing a duel (`match.bootstrap`) means assigning both human/bot seats deterministically from the match RNG seed while withholding hidden opponent deck order.
3. **Safety lives in fail-closed rejections that do not touch state hashes.** Happy-path tests do not prove rule enforcement. The real proof happens when an out-of-turn or illegal packet hits `gate/validate-action`, emits `err.action_rejected` (`ILLEGAL_ACTION`), and leaves `hash_chain_breaks === 0`.
4. **The `2x4` board and Life Points must be externally reconstructible.** Combat math is not allowed to remain locked inside server RAM. Every committed turn (`combat.resolution`) must carry `state_hash_before -> state_hash_after`, `turn_hash`, `phase_trace_digest`, `sequence_number`, and unredacted `PhalanxEvent` payloads (`gridIndex`, `incomingDamage`, `overflow`, `lpAfter`, `destroyed`).
5. **Bot intelligence must declare intent before authoritative commit.** `computeBotAction` (`bot.decision`) cannot mutate state quietly inside the engine; it must emit its strategy, tier, `turnSeed`, and chosen action before `MatchActor.dispatchAction` submits it to `validateAction`.
6. **Recovery must restore causal continuity without leaking hidden hands.** Reloading a tab mid-match (`match.recovery`) or joining as a spectator (`match.spectate`) must rebind to the exact `sequence_number` and `state_hash` cleanly.

---

## 3. Purpose -> Code Seam -> Signal -> Live Verdict Mapping

Every embedded purpose above maps cleanly from code seam (`docs/observability/panoramic.catalog.v1.json`) to canonical `panoramic.event.v1` fields (`server/src/observability/panoramic.ts:199-256`) to a live readout inside `https://phalanxduel.localhost/demo/panoramic`:

| Embedded Purpose | Code Seam / Catalog Asset | `panoramic.event.v1` + OTel Signals | What `/demo/panoramic` Proves Live |
|---|---|---|---|
| **1. Accountable HTTP -> WS identity** | `server/src/routes/auth.ts:417,566,935` -> `ws-handler.ts:209` (`domain/phalanx-http-aspect`) | `workflow_id`: `auth.authenticate`, `auth.session_bind`, `ws.session`; `extensions.auth_method`, `ws_session_id`, `otel.trace_id` | **Proof Anchor #1**: Login pairs close `1:1`, `ws_session_id` bridges into socket traffic, `orphaned_ingresses === 0`. |
| **2. Redacted deterministic match deal** | `server/src/ws-handler.ts:390,640,745-835` (`workflow/match-bootstrap`) | `workflow_id`: `match.bootstrap`; `checkpoint_id`: `match.create.ingress -> match.create.egress` (`err.match_error` / `JOIN_FAILED`) | **Proof Anchor #2**: Both seats bind fast with redacted initial board state; failures arc to `intersection.*`. |
| **3. Fail-closed invalid action guard** | `server/src/match-actor.ts:651-671` -> `observability/panoramic.ts:322-354` (`gate/validate-action`) | `workflow_id`: `turn.action`; `gate: { gate_id: 'validate-action', disposition: 'rejected', reason_code }`; `node_id`: `err.action_rejected` | **Proof Anchor #3 (`Guard Proven`)**: Top pill marks `INTERRUPTED` (`ILLEGAL_ACTION`) while **Hash-Chain Reality stays `VERIFIED` (`0` breaks)**. |
| **4. Reconstructible SHA-256 turn chain** | `server/src/match-actor.ts:610-650` -> `observability/panoramic.ts:259-315` (`workflow/combat-resolution`) | `workflow_id`: `combat.resolution`; `checkpoint_id`: `engine.resolve.ingress -> engine.event -> engine.resolve.egress`; `state_hash_before/after`, `turn_hash`, `payload` | **Proof Anchor #4 (`Verified`)**: `hash_chain_links` increments on every move; external folds match `state_hash` and HP deltas bit-for-bit. |
| **5. Pre-commit transparent bot intent** | `server/src/match-actor.ts:610-650` (`workflow/turn-action`, `computeBotAction` -> `dispatchAction`) | `checkpoint_id`: `bot.decision` (`source: engine/src/bot.ts:computeBotAction`) paired ahead of `turn.action` + `combat.resolution` | **Proof Anchor #5 (`Pipeline Paired`)**: Every bot turn reveals MCTS provenance before actor validation commits combat. |
| **6. Lossless seat recovery & redaction** | `server/src/ws-handler.ts:205-415` (`workflow/match-lifecycle`) | `workflow_id`: `match.recovery`, `match.spectate`; `match.rejoin.ingress -> egress`, `match.watch.ingress -> egress`, `sequence_number` | **Proof Anchor #6**: Tab refresh (`Cmd+R`) rebinds to the authoritative `state_hash` with zero sequence skips or hand leaks. |

Note the structural envelope rules in `toPanoramicEventV1()` (`server/src/observability/panoramic.ts:199-256`):
- **Cohort separation:** Tagged QA/harness runs with `qa_run_id` emit `cohort: 'control'`; live browser play emits `cohort: 'operational'`, so test automation never silently masks real play.
- **Boundary pairs:** `boundary: { pair_id, role: 'ingress' | 'egress' | 'error' | 'checkpoint' }` forces every started action to account for how it finished (`completed`, `interrupted`, or `open` / `ORPHANED`).
- **Composition:** `workflow/match-lifecycle` composes `match-bootstrap`, `turn-action`, `combat-resolution`, `gate/validate-action`, and `route-aspect` cleanly (`docs/observability/panoramic.catalog.v1.json`).

---

## 4. Side-by-Side Workbench Setup

- **Left Window (Play the Game):** `http://localhost:5173` (or `https://play.phalanxduel.localhost/?telemetry=on`)
- **Right Window (Live Telemetry Cockpit):** `https://phalanxduel.localhost/demo/panoramic` (click **Mark Recording Start** right before Beat 1 to isolate your session cleanly from earlier `logs/panoramic.jsonl` records, or click **All Recent** to review history)
- **Public PVL Companion Case Study:** `https://panoramicviewlabs.github.io/phalanx/#purpose-walkthrough`
- **Contrast Tab (Uninstrumented Cold Legacy Recovery):** `https://panoramicviewlabs.github.io/ccs/` (Chicago Code Camp: `169` skipped files, `4` hidden shadow paths, and `2` HAML `HTTP 500` crashes surfaced only through `panoramic log-project` + `panoramic diff` + `panoramic audit`)
- **Distributed Trace Drill-Down:** `https://jaeger.localhost` (click any `otel_trace_id` inside the Identity Spine Inspector)

---

## 5. 6 Live Walkthrough Beats ("Is Process X Actually Working?")

| Beat | What You Do in Phalanx Duel (`localhost:5173`) | Exact Seam / Proof Anchor | What Proves It Works as Intended | What Would Prove It Is Broken |
|---|---|---|---|---|
| **1. Sign In / Bind Session** | Log in or play as guest/handle (`auth.authenticate` -> `ws.session`) | `server/src/routes/auth.ts:417,566` -> `ws.connect.ingress` | **Proof Card #1 (`Proven`)**: HTTP login closes `1:1`, `ws.session` stays open cleanly (`0` >5s orphans), `ws_session_id` + `otel_trace_id` link into the WS stream. | Silent `401` loop, hung login ingress (`orphaned_ingresses > 0`), or missing `ws_session_id`. |
| **2. Create vs. Bot Match** | Start a match against a heuristic/MCTS bot (`match.bootstrap`) | `server/src/ws-handler.ts:745-835` (`match.create.ingress -> egress`) | **Proof Card #2 (`Proven`)**: Closes `1:1` quickly with both seats assigned and initial fog-of-war redacted cards broadcast. | `JOIN_FAILED` / `MATCH_NOT_FOUND` exception or `match.bootstrap` stalled open `>5s`. |
| **3. Deploy Card (Legal Turn)** | Play a valid front-row card deploy (`turn.action` -> `combat.resolution`) | `server/src/match-actor.ts:610-650` -> `observability/panoramic.ts:259` | **Proof Card #4 (`Verified`)**: `action.ws.ingress -> egress` pairs cleanly, `hash_chain_links` increments, and **`hash_chain_breaks === 0`** with structured card placement payload. | `action.ws` opens without matching `engine.resolve.egress`, or SHA-256 `state_hash_before -> after` breaks. |
| **4. Intentionally Break a Rule** | Drag an out-of-turn / invalid target action (`gate/validate-action`) | `server/src/match-actor.ts:651-671` -> `observability/panoramic.ts:322-354` | **Proof Card #3 (`Guard Proven`)**: Global pill flips to `INTERRUPTED` (`err.action_rejected` / `ILLEGAL_ACTION`) **while `hash_chain_breaks` stays `0`** (fail-closed protection without corrupting state). | Board state mutates illegally, UI freezes with `action.ws` left open (`OPEN_ORPHAN`), or `hash_chain_breaks > 0`. |
| **5. Watch the Bot Answer** | Let the bot take its deployment/attack turn | `server/src/match-actor.ts:610-624` (`computeBotAction` -> `dispatchAction`) | **Proof Card #5 (`Pipeline Paired`)**: `turn.action` pairs cleanly alongside `combat.resolution` with `bot.decision` and full damage/overflow/LP deltas visible from external signals alone. | Bot mutates engine state silently or bypasses `validateAction`. |
| **6. Reload Tab Mid-Match** | Hit browser refresh (`Cmd+R`) mid-duel (`match.recovery`) | `server/src/ws-handler.ts:205-415` (`match.rejoin.ingress -> egress`) | **Proof Card #6 (`Proven`)**: Seat rebinds cleanly (`match.rejoin`), restoring exact `state_hash` and phase order without exposing hidden opponent cards. | `MATCH_NOT_FOUND`, stale seat lockout, or sequence skip. |

---

## 6. Why This Matters Beyond a Card Game

1. **Without embedded contracts (`just3ws/ccs` at `/ccs/`):** You have to excavate routes, unparsed `.haml` views, ActiveAdmin DSLs, and archived logs after the fact (`panoramic log-project` + `panoramic audit` + `panoramic diff`) to discover the app was already throwing `HTTP 500` in production.
2. **With Panoramic View contracts (`phalanxduel.localhost/demo/panoramic`):** Every boundary where the system's real purpose lives announces *while execution runs* whether it kept its promise (`INTENDED` + `VERIFIED` hash chain), enforced a defensive boundary (`Guard Proven` + `0` hash breaks), or drifted silently (`OPEN_ORPHAN` / `HASH_CHAIN_BROKEN`).
