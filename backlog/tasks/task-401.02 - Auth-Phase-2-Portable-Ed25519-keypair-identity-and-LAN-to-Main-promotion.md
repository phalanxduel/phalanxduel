---
id: TASK-401.02
title: 'Auth Phase 2: Portable Ed25519 keypair identity and LAN-to-Main promotion'
status: Done
assignee: []
created_date: '2026-12-09T13:15:25Z'
updated_date: '2026-12-21T20:31:00Z'
labels:
  - auth
  - phase-2
  - crypto
  - lan
dependencies:
  - TASK-401.01
documentation:
  - docs/architecture/autonomous-identity-spec.md
parent_task_id: TASK-401
priority: high
type: feature
ordinal: 277800
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Add pure-JS Ed25519 keypair identity (@noble/ed25519) with user_keys table, challenge-response auth, nullable passwordHash, 1Password-exportable phx_id seed, and zero-trust LAN-to-Main account promotion.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [x] #1 Client generates Ed25519 keypair over plain http:// LAN and signs server nonces
- [x] #2 POST /api/auth/key/register and /api/auth/key/login verify Ed25519 signatures
- [x] #3 POST /api/auth/promote-lan claims a LAN publicKey on Main without contacting the LAN server
<!-- AC:END -->

## Implementation & Verification Notes
- Pure-JS RFC 8032 Ed25519 + SHA-512 + checksummed `phx_id_` seed codec in `shared/src/ed25519.ts` (zero external deps, verified against RFC 8032 vectors 1 & 2 and bidirectional Node OpenSSL interop in `shared/tests/ed25519.test.ts`).
- Migration `server/migrations/0009_ed25519_portable_identity.sql` applied to dev and test Postgres (`users.password_hash` nullable, `user_keys`, `auth_challenges`).
- Routes in `server/src/routes/auth-keys.ts` (`/api/auth/challenge`, `/api/auth/key/register`, `/api/auth/key/login`, `/api/auth/promote-lan`, `/api/auth/keys`, `/api/auth/keys/:id/revoke`) instrumented with stateful async Panoramic View pairs (`chl-*`, `auth_method: ed25519_key`, `key_fingerprint`) and verified live against Chrome, Jaeger, Postgres, and `/demo/panoramic?domain=identity`.
- Client key manager and UI in `client/src/identity-key.ts` and `client/src/components/AuthPanel.tsx`.

## Definition of Done
<!-- DOD:BEGIN -->
- [ ] #1 Code builds without errors (pnpm build)
- [ ] #2 Linting and typechecking pass (pnpm lint and pnpm typecheck)
- [ ] #3 All unit and integration tests pass (pnpm test:run:all)
- [ ] #4 API schemas and types are re-generated and verified (pnpm schema:gen and scripts/ci/verify-schema.sh)
- [ ] #5 Documentation artifacts are updated (pnpm docs:artifacts)
- [ ] #6 Automated verification scripts pass (FSM consistency and event log coverage)
<!-- DOD:END -->
