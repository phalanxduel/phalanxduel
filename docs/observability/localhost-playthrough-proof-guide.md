---
title: "Localhost Playthrough Proof Guide (Studio Workbench Walkthrough)"
description: "Beat-by-beat guide for playing Phalanx Duel on localhost beside live Panoramic View telemetry to prove when key processes work as intended or fail."
status: active
updated: "2026-12-26"
audience: human
initiative: "Panoramic View Labs (PVL, pronounced Pavel)"
related:
  - docs/observability/gameplay-panoramic-view.md
  - docs/observability/panoramic-identity-coverage-plan.md
  - docs/observability/panoramic.catalog.v1.json
  - scripts/panoramic-live-ui.html
---

# Phalanx Duel Localhost Playthrough: Proving the System Works

Use this walkthrough at the workbench to connect **what the player clicks**, **where the proof anchor sits in code**, and **what live Panoramic View telemetry says about whether Process X is working as intended or broken**.

---

## Side-by-Side Screen Setup (All Running Localhost Services)

- **Left Window (Play the Game):** `http://localhost:5173` (or `https://phalanxduel.localhost`)
- **Right Window (Live Telemetry Proof Deck):** `https://phalanxduel.localhost/demo/panoramic` (Click **Mark Live** right before Beat 1 so every move isolates cleanly from prior background traffic)
- **Contrast Tab (Why Static Guesswork Fails):** `https://panoramicviewlabs.github.io/ccs/` (Shows Chicago Code Camp: `169` skipped files, `4` hidden shadow paths, `2` HAML `HTTP 500` crashes surfaced only by POSIWID logs)
- **Optional Distributed Trace Drill-Down:** `https://jaeger.localhost` (Click any `otel_trace_id` inside the Right Window's Identity Spine Inspector)

---

## 6 Live Walkthrough Beats ("Is Process X Actually Working?")

| Beat | What You Do in Phalanx Duel (`localhost:5173`) | Exact Seam / Proof Anchor | What Proves It Works as Intended | What Would Prove It Is Broken |
|---|---|---|---|---|
| **1. Sign In / Bind Session** | Log in or play as guest/handle (`auth.authenticate` -> `ws.session`) | `server/src/routes/auth.ts` -> `auth.session_bind` -> `ws.connect.ingress` | **Proof Card #1 (`Proven`)**: HTTP login closes `1:1`, `ws.session` stays open cleanly (`0` >5s orphans), `ws_session_id` + `otel_trace_id` link into the WS stream. | Silent `401` loop, hung login ingress (`orphaned_ingresses > 0`), or missing `ws_session_id`. |
| **2. Create vs. Bot Match** | Start a match against a heuristic/MCTS bot (`match.bootstrap`) | `server/src/ws-handler.ts:745-835` (`match.create.ingress -> egress`) | **Proof Card #2 (`Proven`)**: Closes `1:1` quickly with both seats assigned and initial fog-of-war redacted cards broadcast. | `JOIN_FAILED` / `MATCH_NOT_FOUND` exception or `match.bootstrap` stalled open `>5s`. |
| **3. Deploy Card (Legal Turn)** | Play a valid front-row card deploy (`turn.action` -> `combat.resolution`) | `server/src/match-actor.ts:610-650` -> `engine/src/events.ts` | **Proof Card #4 (`Verified`)**: `action.ws.ingress -> egress` pairs cleanly, `hash_chain_links` increments, and **`hash_chain_breaks === 0`** with structured card placement payload. | `action.ws` opens without matching `engine.resolve.egress`, or SHA-256 `state_hash_before -> after` breaks. |
| **4. Intentionally Break a Rule** | Drag an out-of-turn / invalid target action (`gate/validate-action`) | `server/src/match-actor.ts:651-671` -> `server/src/observability/panoramic.ts:322-354` | **Proof Card #3 (`Guard Proven`)**: Global pill flips to `INTERRUPTED` (`err.action_rejected` / `ILLEGAL_ACTION`) **while `hash_chain_breaks` stays `0`** (proves fail-closed protection without corrupting state). | Board state mutates illegally, UI freezes with `action.ws` left open (`OPEN_ORPHAN`), or `hash_chain_breaks > 0`. |
| **5. Watch the Bot Answer** | Let the bot take its deployment/attack turn | `server/src/match-actor.ts:610` (`computeBotAction` -> `dispatchAction`) | **Proof Card #5 (`Pipeline Paired`)**: `turn.action` pairs cleanly alongside `combat.resolution` with full damage/overflow/LP deltas visible from external signals alone. | Bot mutates engine state silently or bypasses `validateAction`. |
| **6. Reload Tab Mid-Match** | Hit browser refresh (`Cmd+R`) mid-duel (`match.recovery`) | `server/src/ws-handler.ts:205-415` (`match.rejoin.ingress -> egress`) | **Proof Card #6 (`Proven`)**: Seat rebinds cleanly (`match.rejoin`), restoring exact `state_hash` and phase order without exposing hidden opponent cards. | `MATCH_NOT_FOUND`, stale seat lockout, or sequence skip. |

---

## Narrative Thesis to Connect Everything On Camera

1. **Cold Systems Without Proof Anchors (`just3ws/ccs` at `/ccs/`):** You have to excavate routes, skipped HAML templates, ActiveAdmin DSLs, and old server logs after the fact (`panoramic log-project` + `panoramic audit` + `panoramic diff`) just to discover the app was already crashing `500` in unparsed templates.
2. **Instrumented Systems With Live Proof Anchors (`phalanxduel.localhost/demo/panoramic`):** Every critical boundary announces *while you play* whether the system kept its promise (`INTENDED` + `VERIFIED` hash chain) or tripped a fail-closed defensive guard (`err.action_rejected` + `0` hash breaks) or silently corrupted state (`OPEN_ORPHAN` / `HASH_CHAIN_BROKEN`).
