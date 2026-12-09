---
id: TASK-401.01
title: 'Auth Phase 1: Email-optional signup, handle login, and recovery codes'
status: Done
assignee: []
created_date: '2026-12-09T13:15:09Z'
updated_date: '2026-12-09T13:39:34Z'
labels:
  - auth
  - phase-1
  - server
  - client
dependencies: []
documentation:
  - docs/architecture/autonomous-identity-spec.md
parent_task_id: TASK-401
priority: high
type: feature
ordinal: 276800
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Make users.email nullable, add hashed single-use recovery_codes, allow handle+password login (gamertag or email), and update AuthPanel.tsx for 1Password-friendly signup and recovery-code reset without requiring email.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 Registering with gamertag + password succeeds with no email and returns 8 single-use recovery codes
- [ ] #2 Logging in works with either gamertag/handle or legacy email
- [ ] #3 Resetting password via recovery code consumes the code, updates passwordHash, and rejects reuse
- [ ] #4 Existing email-based accounts and tests continue to pass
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
