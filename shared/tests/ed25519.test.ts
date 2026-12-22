import { describe, expect, it } from 'vitest';
import {
  createPrivateKey,
  createPublicKey,
  sign as nodeSign,
  verify as nodeVerify,
} from 'node:crypto';
import {
  bytesToHex,
  computeKeyFingerprint,
  decodeIdentitySeed,
  ed25519PublicKeyFromSeed,
  ed25519Sign,
  ed25519Verify,
  encodeIdentitySeed,
  generateEd25519Seed,
  hexToBytes,
  utf8ToBytes,
} from '../src/ed25519.js';

// DER prefixes for raw 32-byte Ed25519 keys in Node crypto
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

describe('Pure-JS RFC 8032 Ed25519 & phx_id_ codec', () => {
  it('matches RFC 8032 Section 7.1 Test Vector 1 (empty message)', () => {
    const seed = hexToBytes('9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60');
    const expectedPub = 'd75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a';
    const expectedSig =
      'e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e06522490155' +
      '5fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b';

    const pub = ed25519PublicKeyFromSeed(seed);
    expect(bytesToHex(pub)).toBe(expectedPub);

    const sig = ed25519Sign(new Uint8Array(0), seed);
    expect(bytesToHex(sig)).toBe(expectedSig);
    expect(ed25519Verify(new Uint8Array(0), sig, pub)).toBe(true);
  });

  it('matches RFC 8032 Section 7.1 Test Vector 2 (1-byte message 0x72)', () => {
    const seed = hexToBytes('4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb');
    const expectedPub = '3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c';
    const expectedSig =
      '92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da' +
      '085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00';

    const msg = hexToBytes('72');
    const pub = ed25519PublicKeyFromSeed(seed);
    expect(bytesToHex(pub)).toBe(expectedPub);
    const sig = ed25519Sign(msg, seed);
    expect(bytesToHex(sig)).toBe(expectedSig);
    expect(ed25519Verify(msg, sig, pub)).toBe(true);
  });

  it('interoperates bidirectionally with Node OpenSSL Ed25519', () => {
    const seed = generateEd25519Seed();
    const pub = ed25519PublicKeyFromSeed(seed);
    const msg = utf8ToBytes('phalanx-challenge-nonce-2026');

    // Pure-JS sign -> OpenSSL verify
    const jsSig = ed25519Sign(msg, seed);
    const spkiKey = createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(pub)]),
      format: 'der',
      type: 'spki',
    });
    expect(nodeVerify(null, Buffer.from(msg), spkiKey, Buffer.from(jsSig))).toBe(true);

    // OpenSSL sign -> Pure-JS verify
    const pkcs8Key = createPrivateKey({
      key: Buffer.concat([ED25519_PKCS8_PREFIX, Buffer.from(seed)]),
      format: 'der',
      type: 'pkcs8',
    });
    const nodeSig = nodeSign(null, Buffer.from(msg), pkcs8Key);
    expect(ed25519Verify(msg, new Uint8Array(nodeSig), pub)).toBe(true);

    // Tampered message rejected
    expect(ed25519Verify(utf8ToBytes('tampered'), jsSig, pub)).toBe(false);
  });

  it('encodes and decodes checksummed phx_id_ identity seeds and computes stable fingerprints', () => {
    const seed = generateEd25519Seed();
    const encoded = encodeIdentitySeed(seed);
    expect(encoded).toMatch(/^phx_id_[0-9a-f]{68}$/);
    const decoded = decodeIdentitySeed(encoded);
    expect(decoded).not.toBeNull();
    expect(bytesToHex(decoded!)).toBe(bytesToHex(seed));

    // Corrupted checksum fails cleanly
    const corrupted = encoded.slice(0, -1) + (encoded.endsWith('0') ? '1' : '0');
    expect(decodeIdentitySeed(corrupted)).toBeNull();

    const pub = ed25519PublicKeyFromSeed(seed);
    const fp1 = computeKeyFingerprint(pub);
    const fp2 = computeKeyFingerprint(bytesToHex(pub));
    expect(fp1).toMatch(/^[0-9a-f]{16}$/);
    expect(fp1).toBe(fp2);
  });
});
