/**
 * Copyright © 2026 Mike Hall
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * Portable browser Ed25519 identity manager (Phase 2 / TASK-401.02).
 * Works on plain http:// LAN origins (no window.crypto.subtle required).
 */

import {
  bytesToHex,
  computeKeyFingerprint,
  decodeIdentitySeed,
  ed25519PublicKeyFromSeed,
  ed25519Sign,
  encodeIdentitySeed,
  generateEd25519Seed,
  utf8ToBytes,
} from '@phalanxduel/shared';

const STORAGE_KEY = 'phx_identity_seed_v1';

export interface LocalEd25519Identity {
  seed: Uint8Array;
  seedEncoded: string;
  publicKeyHex: string;
  keyFingerprint: string;
}

function hydrateIdentity(seed: Uint8Array): LocalEd25519Identity {
  const pub = ed25519PublicKeyFromSeed(seed);
  const publicKeyHex = bytesToHex(pub);
  return {
    seed,
    seedEncoded: encodeIdentitySeed(seed),
    publicKeyHex,
    keyFingerprint: computeKeyFingerprint(pub),
  };
}

export function loadLocalIdentity(): LocalEd25519Identity | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const seed = decodeIdentitySeed(raw);
    return seed ? hydrateIdentity(seed) : null;
  } catch {
    return null;
  }
}

export function saveLocalIdentitySeed(seed: Uint8Array): LocalEd25519Identity {
  const identity = hydrateIdentity(seed);
  try {
    localStorage.setItem(STORAGE_KEY, identity.seedEncoded);
  } catch {
    // Private browsing or storage quota; identity still works in-memory for this session.
  }
  return identity;
}

export function getOrCreateLocalIdentity(): LocalEd25519Identity {
  return loadLocalIdentity() ?? saveLocalIdentitySeed(generateEd25519Seed());
}

export function importIdentityFromString(phxIdString: string): LocalEd25519Identity | null {
  const seed = decodeIdentitySeed(phxIdString);
  if (!seed) return null;
  return saveLocalIdentitySeed(seed);
}

export async function requestAndSignChallenge(
  purpose: 'key_register' | 'key_login' | 'promote_lan',
  identity: LocalEd25519Identity,
): Promise<{ challengeId: string; signatureHex: string; publicKeyHex: string }> {
  const res = await fetch('/api/auth/challenge', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ publicKey: identity.publicKeyHex, purpose }),
    credentials: 'include',
  });
  const data = (await res.json()) as { challengeId?: string; nonce?: string; error?: string };
  if (!res.ok || !data.challengeId || !data.nonce) {
    throw new Error(data.error ?? 'Failed to obtain Ed25519 challenge');
  }
  const sig = ed25519Sign(utf8ToBytes(data.nonce), identity.seed);
  return {
    challengeId: data.challengeId,
    signatureHex: bytesToHex(sig),
    publicKeyHex: identity.publicKeyHex,
  };
}
