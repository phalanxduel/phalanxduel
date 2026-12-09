---
id: TASK-401.04
title: 'Auth Phase 4: Optional WebAuthn Passkeys on HTTPS Main'
status: To Do
assignee: []
created_date: '2026-12-09T13:15:27Z'
labels:
  - auth
  - phase-4
  - passkeys
  - webauthn
dependencies:
  - TASK-401.02
documentation:
  - docs/architecture/autonomous-identity-spec.md
parent_task_id: TASK-401
priority: low
type: feature
ordinal: 279800
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Add user_passkeys table and WebAuthn registration/login endpoints on HTTPS Main, gated in UI behind window.isSecureContext and PublicKeyCredential.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 Users on https://play.phalanxduel.com can enroll and sign in with a Passkey (1Password/iCloud/Google)
- [ ] #2 Passkey UI is automatically hidden on plain http:// LAN origins without errors
<!-- AC:END -->

## Definition of Done
<!-- DOD:BEGIN -->
- [ ] #1 Code builds without errors (pnpm build)
- [ ] #2 Linting and typechecking pass (pnpm lint and pnpm typecheck)
- [ ] #3 All unit and integration tests pass (pnpm test:run:all)
- [ ] #4 API schemas and types are re-generated and verified (pnpm schema:gen and scripts/ci/verify-schema.sh)
- [ ] #5 Documentation artifacts are updated (pnpm docs:artifacts)
- [ ] #6 Automated verification scripts pass (FSM consistency and event log coverage)
<!-- DOD:END -->
