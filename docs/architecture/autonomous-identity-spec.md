---
title: "Autonomous Email-Less Identity & LAN Promotion Spec"
description: "Phased specification for email-optional accounts, portable Ed25519 identity, LAN-to-Main promotion, QR device auth, and optional WebAuthn passkeys."
status: proposed
updated: "2026-12-09"
audience: developer
related:
  - ./security-strategy.md
  - ./site-flow.md
  - ../observability/panoramic-identity-coverage-plan.md
  - ../../server/src/db/schema.ts
  - ../../server/src/routes/auth.ts
  - ../../client/src/components/AuthPanel.tsx
---

# Autonomous Email-Less Identity & LAN Promotion Spec

This specification defines a four-phase progression for Phalanx Duel user accounts that removes the hard dependency on an email sender, plays cleanly with password managers (1Password, Apple Passwords, Bitwarden, Google Password Manager), supports controller/CLI devices (Xbox, `duel-cli`) via QR Device Flow, and enables zero-trust promotion of local LAN accounts into `https://play.phalanxduel.com`.

## Design Constraints & Invariants

1. **Zero required external services**: Registration, login, recovery, console linking, and LAN-to-Main promotion must work without SMTP/email providers or third-party OAuth identity providers.
2. **HTTP LAN compatibility**: Browser `WebAuthn` and `window.crypto.subtle` require a Secure Context (`https://` or `localhost`) and are disabled on plain `http://192.168.x.x` LAN origins. Portable root identity therefore relies on pure-JS/WASM Ed25519 (e.g., `@noble/ed25519`) and standard `username` + `password` forms rather than WebAuthn alone.
3. **1Password & password-manager parity**: Registration, login, and recovery artifacts use standard HTML `autocomplete` attributes and copyable/exportable recovery secrets so password managers store and autofill them natively across desktop, mobile, and CLI.
4. **Backward compatibility**: Existing accounts with `email` + `passwordHash` remain valid; `email` becomes optional rather than removed.

---

## Phase 1: Email-Optional Signup + Single-Use Recovery Codes

**Goal**: Remove the email requirement from signup and password recovery immediately with minimal schema and UI churn.

### 1.1 Schema (`server/src/db/schema.ts`)

- Alter `users.email` to be nullable (`text('email').unique()`).
- Add `recovery_codes` table:
  - `id`: `uuid` PK
  - `user_id`: `uuid` FK -> `users.id` (`ON DELETE CASCADE`)
  - `code_hash`: `text` (Argon2id/bcrypt hash of normalized code)
  - `used_at`: `timestamp` (nullable)
  - `created_at`: `timestamp` (`defaultNow()`)
- Enforce unique lookup on full handle `(gamertag_normalized, suffix)` so handle-based login is unambiguous.

### 1.2 API (`server/src/routes/auth.ts`)

- `POST /api/auth/register`:
  - Request: `{ gamertag, password, email? }`
  - Generates 8 single-use recovery codes, stores only their hashes in `recovery_codes`, and returns `{ token, user, recoveryCodes }` once.
- `POST /api/auth/login`:
  - Request: `{ identifier, password }`
  - `identifier` matches `users.email` (legacy) or `gamertag` / `gamertag#suffix`.
- `POST /api/auth/recover`:
  - Request: `{ identifier, recoveryCode, newPassword }`
  - Verifies an unused code in `recovery_codes`, marks `used_at`, updates `users.passwordHash`, and invalidates prior sessions.
- `POST /api/auth/recovery-codes/regenerate`:
  - Authenticated endpoint (requires current password or active key proof) that revokes unused codes and issues 8 fresh codes.

### 1.3 Client (`client/src/components/AuthPanel.tsx`)

- Make `email` optional (or hidden behind an optional "Add email for notifications" toggle in Settings).
- Use `autocomplete="username"` on the gamertag input and `autocomplete="new-password"` / `"current-password"` on password inputs.
- Display a one-time **"Save Recovery Codes"** step after registration with **Copy for 1Password** and `.txt` download actions.
- Replace the email-only "Forgot Password" view with **"Reset with Recovery Code"**.

---

## Phase 2: Portable Ed25519 Identity + LAN-to-Main Promotion

**Goal**: Give every player (guest, LAN, CLI, or web) a self-sovereign cryptographic root identity that works over `http://` LAN and promotes to `https://play.phalanxduel.com` without server-to-server trust.

### 2.1 Cryptography (`shared/` + `client/`)

- Use `@noble/ed25519` for deterministic key generation, signing, and verification across browser (`http://` and `https://`), Node, and Go (`clients/go/duel-cli`).
- Encode the 32-byte private seed as a copyable, 1Password-storable **Identity Key** (e.g., Bech32/Base32 `phx_id_...`) or downloadable `.phxid` JSON bundle.

### 2.2 Schema (`server/src/db/schema.ts`)

- Alter `users.passwordHash` to be nullable for passwordless keypair accounts.
- Add `user_keys` table:
  - `id`: `uuid` PK
  - `user_id`: `uuid` FK -> `users.id` (`ON DELETE CASCADE`)
  - `public_key`: `text` unique (base64url/hex Ed25519 public key)
  - `key_fingerprint`: `text`
  - `label`: `text` (e.g., `"Browser"`, `"LAN"`, `"duel-cli"`)
  - `created_at`: `timestamp`
  - `revoked_at`: `timestamp` (nullable)

### 2.3 API (`server/src/routes/auth.ts`)

- `POST /api/auth/challenge`:
  - Request: `{ publicKey }`
  - Returns `{ challengeId, nonce, expiresAt }` (short-lived, single-use).
- `POST /api/auth/key/register`:
  - Request: `{ gamertag, publicKey, signature, challengeId, password? }`
  - Verifies Ed25519 signature over `nonce` and creates `users` + `user_keys` rows.
- `POST /api/auth/key/login`:
  - Request: `{ publicKey, signature, challengeId }`
  - Verifies signature and issues a standard session token.
- `POST /api/auth/promote-lan`:
  - Request: `{ gamertag, publicKey, signature, challengeId, replayBundles? }`
  - Claims/links the LAN `publicKey` on Main with zero dependency on the LAN server being online.
  - Optional `replayBundles` are deterministically re-verified by `@phalanxduel/engine` and imported as unranked/casual match history.

### 2.4 Client Flow

- **Seamless guest upgrade**: Guests generate a local Ed25519 keypair on first visit; claiming an account binds `gamertag` + `publicKey` (plus optional password/recovery codes).
- **LAN -> Main promotion**: On `play.phalanxduel.com`, **"Import / Promote LAN Account"** accepts the player's `phx_id_...` seed (or signs from local storage) and completes challenge-response registration.

---

## Phase 3: Self-Contained QR Device Flow (Xbox, Consoles & `duel-cli`)

**Goal**: Passwordless, controller-friendly sign-in for Xbox, Smart TVs, Steam Deck, and `clients/go/duel-cli` using RFC 8628 Device Authorization semantics on both LAN and Main.

### 3.1 Schema (`server/src/db/schema.ts`)

- Add `device_auth_codes` table:
  - `id`: `uuid` PK
  - `device_code_hash`: `text` unique
  - `user_code`: `text` unique (e.g., `ABCD-1234`)
  - `user_id`: `uuid` FK -> `users.id` (nullable until approved)
  - `client_label`: `text`
  - `expires_at`: `timestamp`
  - `approved_at`: `timestamp` (nullable)
  - `consumed_at`: `timestamp` (nullable)

### 3.2 API (`server/src/routes/auth.ts`)

- `POST /api/auth/device/code`: Returns `{ deviceCode, userCode, verificationUri, expiresIn, interval }`.
- `POST /api/auth/device/approve`: Authenticated phone/browser endpoint; binds `user_id` to `userCode` and sets `approved_at`.
- `POST /api/auth/device/token`: Polled by the console/CLI with `deviceCode`; once approved, marks `consumed_at` and issues a revocable device-scoped session token.

### 3.3 Client Flow

- Console / CLI renders a QR code pointing to `${origin}/link?code=${userCode}` alongside the short manual code.
- Player scans with their phone, authenticates via existing session, 1Password, or Ed25519 key, and taps **Approve**.

---

## Phase 4: Optional WebAuthn Passkeys on Main (`https://play.phalanxduel.com`)

**Goal**: Provide 1-tap Face ID / Touch ID / 1Password Passkey login on HTTPS domains as a convenience credential layered on top of the portable identity.

### 4.1 Schema (`server/src/db/schema.ts`)

- Add `user_passkeys` table:
  - `credential_id`: `text` PK
  - `user_id`: `uuid` FK -> `users.id` (`ON DELETE CASCADE`)
  - `public_key`: `text`
  - `counter`: `integer`
  - `transports`: `text[]` (nullable)
  - `backed_up`: `boolean`
  - `created_at`: `timestamp`

### 4.2 API & Guardrails

- `POST /api/auth/passkey/register/options` and `POST /api/auth/passkey/register/verify`
- `POST /api/auth/passkey/login/options` and `POST /api/auth/passkey/login/verify`
- Client UI gates passkey enrollment/login behind `window.isSecureContext && typeof PublicKeyCredential !== 'undefined'`, automatically hiding it on plain `http://` LAN servers.
- Passkeys never replace the Phase 1/2 portable credentials, preserving LAN portability and recovery.

---

## Progression Summary

| Phase | Primary Mechanism | External Deps | LAN (`http://`) | Promotes to Main |
| :--- | :--- | :---: | :---: | :---: |
| **1** | Optional email + Gamertag/Password + Recovery Codes | None | Yes | Manual re-auth / export |
| **2** | Ed25519 keypair + `phx_id_...` seed | None | Yes | **Yes (cryptographic proof)** |
| **3** | Local RFC 8628 QR + Device Code | None | Yes | Yes |
| **4** | WebAuthn Passkeys (HTTPS Main convenience) | None | No (HTTPS only) | N/A (attached on Main) |
