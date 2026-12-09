---
id: TASK-401
title: 'Workstream: Autonomous Email-Less Identity & LAN Promotion'
status: To Do
assignee: []
created_date: '2026-12-09T13:14:55Z'
labels:
  - auth
  - architecture
  - identity
dependencies: []
documentation:
  - docs/architecture/autonomous-identity-spec.md
priority: high
type: feature
ordinal: 275800
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Deprioritize email signup/recovery and deliver an autonomous, zero-external-dependency account system supporting 1Password, local LAN registration with cryptographic promotion to Main, QR Device Flow for Xbox/CLI, and optional HTTPS Passkeys.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 All 4 phases from docs/architecture/autonomous-identity-spec.md are implemented and verified without requiring an email sender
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
