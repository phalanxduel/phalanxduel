---
id: TASK-401.03
title: 'Auth Phase 3: Self-contained QR Device Flow for Xbox and duel-cli'
status: To Do
assignee: []
created_date: '2026-12-09T13:15:26Z'
labels:
  - auth
  - phase-3
  - qr
  - console
  - cli
dependencies:
  - TASK-401.02
documentation:
  - docs/architecture/autonomous-identity-spec.md
parent_task_id: TASK-401
priority: medium
type: feature
ordinal: 278800
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Implement RFC 8628 Device Authorization Flow (device_auth_codes table, /api/auth/device/code, /approve, /token) and QR link UI for Xbox, consoles, and duel-cli on both LAN and Main.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 Console/CLI obtains a deviceCode and userCode and renders a QR link
- [ ] #2 Authenticated phone/browser approves userCode and console/CLI receives a scoped session token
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
