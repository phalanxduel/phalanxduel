---
title: "Panoramic View Identity Coverage & Phased Flow Mapping Plan"
description: "Sequenced plan mapping Phase 1 autonomous identity into Panoramic View Ingress/Egress/Exception-Intersection pairs as the invariant coverage contract for Phases 2–4."
status: active
updated: "2026-12-21"
audience: developer, operator
initiative: "Panoramic View Labs (PVL, pronounced Pavel)"
related:
  - ../architecture/autonomous-identity-spec.md
  - ./gameplay-panoramic-view.md
  - ../reference/pvl-auth-public-scenarios.md
  - ../../qa/scenarios/pvl-auth-public.json
  - ../../server/src/observability/panoramic.ts
  - ../../server/src/routes/auth.ts
---

# Panoramic View Identity Coverage & Phased Flow Mapping Plan

## Why map Phase 1 before building Phases 2–4

`TASK-401` replaces email-coupled accounts with a four-phase autonomous identity architecture ([autonomous-identity-spec.md](../architecture/autonomous-identity-spec.md)):

- **Phase 1 (`TASK-401.01`, Done):** Email-optional handle signup, handle/email login, and 8 single-use hashed recovery codes.
- **Phase 2 (`TASK-401.02`, To Do):** Portable Ed25519 keypairs (`@noble/ed25519`), `phx_id_...` exportable seed, challenge-response auth, and zero-trust LAN-to-Main promotion.
- **Phase 3 (`TASK-401.03`, To Do):** Self-contained RFC 8628 QR Device Flow for Xbox, consoles, and `duel-cli`.
- **Phase 4 (`TASK-401.04`, To Do):** Optional WebAuthn Passkeys on HTTPS Main (`window.isSecureContext` gated).

When alternative or replacement mechanisms are introduced across phases, testing only the new mechanism's happy path hides regressions in failure handling, session handoff, and cross-strata traceability. **Panoramic View** solves this by anchoring coverage to **invariant system concerns** expressed as **Ingress → Egress process pairs** and the **Exceptional Intersections** that interrupt them.

> **Core invariant:** Credential mechanisms change across Phases 1–4 (`password` → `recovery_code` → `ed25519_key` → `device_flow` → `passkey`), but the **Identity Concerns**, their **intended Egress guarantees**, their **defensive Exceptional Intersections**, and their **handoff into Gameplay (`ws.session` → `match.bootstrap` → `turn.action` → `combat.resolution`)** remain constant and observable on the same live map.

---

## Shared Understanding: Concerns vs. Mechanisms Boundary Matrix

Every auth flow maps onto one of six invariant **Identity Concerns (`workflow_id`)** tagged with `auth_method` so Phase 1 and Phases 2–4 can be compared directly on `https://phalanxduel.localhost/demo/panoramic`:

| Concern (`workflow_id`) | Boundary & Shared Intent | Intended Ingress → Egress Pair | Phase 1 Mechanism (Live Baseline) | Phases 2–4 Replacements / Additions | Defensive Exceptional Intersections (Must Stay Covered) |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **`auth.enroll`** | Create durable principal without required email; bind initial credential; issue session | `auth.enroll.ingress` → `auth.enroll.egress` | `POST /api/auth/register` (`auth_method: password`, 8 recovery codes) | **P2:** `POST /challenge` → `/key/register` (`ed25519_key`, nullable `passwordHash`)<br>**P4:** `/passkey/register/{options,verify}` (`passkey`, attached factor) | `validation_error`, `content_flagged`, `invalid_gamertag`, `duplicate_email`, `duplicate_handle`, `database_unavailable`, **P2/P4:** `challenge_expired`, `bad_signature`, `key_already_claimed`, `insecure_context` |
| **`auth.authenticate`** | Verify claimed principal proof; enforce lockouts & moderation; issue fresh session | `auth.login.ingress` → `auth.login.egress` | `POST /api/auth/login` (`auth_method: password`, handle or legacy email) | **P2:** `challenge` → `/key/login` (`ed25519_key`)<br>**P3:** `/device/code` → `/approve` → `/token` (`device_flow`)<br>**P4:** `/passkey/login/{options,verify}` (`passkey`) | `validation_error`, `ambiguous_handle`, `invalid_credentials`, `account_disabled`, `account_locked`, `rate_limited`, **P2:** `challenge_replayed`, `key_revoked`, **P3:** `device_code_expired`, `device_not_approved` |
| **`auth.recover`** | Recover lost primary factor or rotate backup factor; revoke prior sessions | `auth.recover.ingress` → `auth.recover.egress` | `POST /api/auth/recover` (`recovery_code`) & `/recovery-codes/regenerate` (`password`) | **P2:** `phx_id_...` seed re-import + key rotation/revocation (`user_keys.revoked_at`)<br>**P4:** Passkeys *never* replace P1/P2 recovery | `validation_error`, `ambiguous_handle`, `recovery_code_invalid`, `invalid_credentials`, `unauthenticated`, **P2:** `revoked_key_reuse`, `session_revocation_failed` |
| **`auth.session_bind`** | Restore/verify session cookie or bearer token and hand identity into WebSocket/Gameplay | `auth.session.ingress` → `auth.session.egress` | `GET /api/auth/me` (`jwt_bearer` / `session_cookie`) + `POST /api/auth/logout` + WS `authenticate` | **P2–P4:** Must converge on the **identical** session egress + WS binding contract (plus P3 device token scoping) | `unauthenticated`, `token_invalid`, `security_stamp_mismatch`, `user_not_found`, **P3:** `device_scope_exceeded` |
| **`auth.promote`** *(P2)* | Port local LAN identity to Main with zero LAN-server dependency & optional replay verification | `auth.promote.ingress` → `auth.promote.egress` | *(Explicit gap — manual re-auth only)* | **P2:** `POST /api/auth/promote-lan` (`ed25519_key` signature + optional `@phalanxduel/engine` replay verification) | `challenge_expired`, `bad_signature`, `key_already_claimed`, `handle_collision`, `replay_hash_mismatch` |
| **`auth.device_link`** *(P3)* | Authorize controller/CLI device via second-screen phone approval (RFC 8628) | `auth.device.ingress` → `auth.device.egress` | *(Explicit gap)* | **P3:** `/device/code` (ingress) → `/device/approve` (checkpoint gate) → `/device/token` (egress) | `device_code_expired`, `device_code_reused`, `unauthenticated_approver`, `poll_throttled` |

---

## Cross-Strata Identity Spine & Async Handoff Continuity

Panoramic View treats authentication as the entry half of a single continuous spine into authoritative gameplay:

```mermaid
flowchart LR
  subgraph Identity["Identity Strata (HTTP / Async)"]
    E["auth.enroll / auth.authenticate / auth.recover"]
    P["auth.promote (P2) / auth.device_link (P3)"]
    S["auth.session_bind (/me · WS auth)"]
  end

  subgraph Gameplay["Authoritative Gameplay Strata (WS / Engine)"]
    W["ws.session"]
    B["match.bootstrap"]
    T["turn.action"]
    C["combat.resolution (state_hash chain)"]
  end

  subgraph Exceptions["Exceptional Intersections"]
    X1["invalid_credentials · account_locked · recovery_code_invalid"]
    X2["bad_signature · challenge_replayed · replay_hash_mismatch · device_code_expired"]
    X3["action_rejected · not_in_match · disconnect_mid_session"]
  end

  E -->|"pair_id · auth_method · otel_trace_id"| S
  P -->|"challenge_id / device_code_hash"| S
  S -->|"ws_session_id"| W
  W --> B --> T --> C

  E -.->|"interrupts pair"| X1
  P -.->|"interrupts async pair"| X2
  T -.->|"interrupts turn"| X3
```

### Synchronous vs. Stateful Multi-Step Pairs

1. **Phase 1 (Synchronous HTTP pairs):** One HTTP request opens and closes a `pair_id` (`enr-*`, `auth-*`, `rec-*`, `sess-*`) within milliseconds. An open ingress lasting >5s indicates a hung handler or DB stall.
2. **Phase 2 & Phase 3 (Stateful Async pairs):**
   - **Phase 2 Challenge-Response:** `POST /api/auth/challenge` opens a `pair_id` keyed to `challenge_id`; `/key/register`, `/key/login`, or `/promote-lan` closes it at **egress** or at an **exceptional intersection** (`challenge_expired`, `challenge_replayed`, `bad_signature`).
   - **Phase 3 QR Device Flow:** `POST /api/auth/device/code` opens a `pair_id` keyed to `device_code_hash`; `/device/approve` emits a **checkpoint** gate when the phone approves; `/device/token` closes the pair at **egress** (or `device_code_expired` / `device_code_reused` on disruption).
   - Uncompleted challenges or unscanned QR codes remain explicitly visible as **Open Ingresses** until TTL expiry closes them with an expiry intersection — preventing silent drops across async boundaries.

---

## Privacy & Redaction Boundary (Non-Negotiable)

Every Panoramic View record in `logs/panoramic.jsonl` is **local/development-only** and MUST emit **only safe technical correlation identifiers**:

- **Allowed:** `pair_id`, `workflow_id`, `auth_method`, `role`, `node_id`, `intersection_id`, `error_code`, `otel_trace_id`, `otel_span_id`, `ws_session_id`, `match_id`, `qa_run_id`, `key_fingerprint` (Phase 2 public-key hash), `duration_ms`, `source`.
- **Forbidden (never emit):** passwords, password hashes, email addresses, recovery codes, JWT/refresh tokens, `phx_id_...` private seeds, raw `userCode` secrets, or IP addresses.

---

## Sequenced Delivery Plan & Verification Gates

### Iteration 0 — Phase 1 Panoramic Baseline *(Landed Here)*
- **Goal:** Establish Phase 1 as an observed, queryable baseline before introducing any Phase 2 code.
- **Deliverables:**
  1. Instrument `auth.enroll`, `auth.authenticate`, `auth.recover`, and `auth.session_bind` in [server/src/routes/auth.ts](../../server/src/routes/auth.ts) with `auth_method` and real exceptional intersections.
  2. Expose Identity & Auth lanes alongside Gameplay lanes in [scripts/panoramic-aggregator.mjs](../../scripts/panoramic-aggregator.mjs) and [scripts/panoramic-live-ui.html](../../scripts/panoramic-live-ui.html) (`https://phalanxduel.localhost/demo/panoramic`), with a domain filter (`All Strata` / `Identity & Auth` / `Gameplay & Engine`).
  3. Update [qa/scenarios/pvl-auth-public.json](../../qa/scenarios/pvl-auth-public.json) so Phase 1 email-less signup, handle login, recovery-code reset, and regeneration are declared accurately and Phases 2–4 are explicitly tracked as `inventory`.
- **Exit Gate:** Live HTTP smoke against `:3001` proves `auth.enroll` (email-less), `auth.authenticate` (bad password intersection + valid handle login), `auth.recover` (valid code + reused code intersection), and `auth.session_bind` (`/me` + `/logout`) all render live on `/demo/panoramic` with `otel_trace_id` links into Jaeger.

### Iteration 1 — Phase 2: Portable Ed25519 Keypair Identity & LAN Promotion (`TASK-401.02`)
- **Goal:** Ship passwordless HTTP-LAN-safe Ed25519 identity + zero-trust LAN-to-Main promotion with full Panoramic parity against Phase 1.
- **Required Panoramic Coverage:**
  - `POST /api/auth/challenge` → opens `pair_id` (`chl-<id>`), closed by `/key/register` (`auth.enroll`, `auth_method: ed25519_key`), `/key/login` (`auth.authenticate`, `auth_method: ed25519_key`), or `/promote-lan` (`auth.promote`, `auth_method: ed25519_key`).
  - Verify all new intersections (`challenge_expired`, `challenge_replayed`, `bad_signature`, `key_already_claimed`, `key_revoked`, `replay_hash_mismatch`) are observed in tests and live local captures.
  - Promote `auth.key-identity.standard-user` and `auth.promote-lan.standard-user` from `inventory` → `covered` in `qa/scenarios/pvl-auth-public.json`.

### Iteration 2 — Phase 3: Self-Contained QR Device Flow (`TASK-401.03`)
- **Goal:** Ship RFC 8628 Device Authorization Flow for Xbox, consoles, and `clients/go/duel-cli`.
- **Required Panoramic Coverage:**
  - Cross-device async pair (`dev-<hash>`) tracking `device/code` (ingress) → `device/approve` (checkpoint) → `device/token` (egress) on `auth.device_link` (`auth_method: device_flow`).
  - Confirm device-scoped sessions still converge cleanly onto `auth.session_bind` and `ws.session` while rejecting out-of-scope mutations at `intersection.device_scope_exceeded`.
  - Promote `auth.device-link.standard-user` from `inventory` → `covered`.

### Iteration 3 — Phase 4: Optional WebAuthn Passkeys on HTTPS Main (`TASK-401.04`)
- **Goal:** Layer 1-tap Face ID / Touch ID / 1Password Passkeys on HTTPS origins without weakening HTTP LAN portability or Phase 1/2 recovery.
- **Required Panoramic Coverage:**
  - Emit `auth_method: passkey` into `auth.enroll` and `auth.authenticate`, plus `intersection.insecure_context` / `intersection.webauthn_verify_failed` where applicable.
  - Confirm Phase 1/2 recovery (`auth.recover`) remains independently verified and unblocked.
  - Promote `auth.passkey-https.standard-user` from `inventory` → `covered`.
