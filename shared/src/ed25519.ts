/**
 * Copyright © 2026 Mike Hall
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * Pure-JS RFC 8032 Ed25519 + SHA-512 + portable `phx_id_` identity seed codec.
 * Zero external dependencies; works on plain http:// LAN origins where
 * window.crypto.subtle is unavailable, as well as HTTPS browsers and Node.
 */

// ── Byte & Hex Helpers ──────────────────────────────────────────────

export function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (const b of bytes) {
    out += b.toString(16).padStart(2, '0');
  }
  return out;
}

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.trim().toLowerCase();
  if (clean.length % 2 !== 0 || !/^[0-9a-f]*$/.test(clean)) {
    throw new Error('Invalid hex string');
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function utf8ToBytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function concatBytes(...arrays: Uint8Array[]): Uint8Array {
  const total = arrays.reduce((sum, arr) => sum + arr.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const arr of arrays) {
    out.set(arr, offset);
    offset += arr.length;
  }
  return out;
}

// ── Pure-JS SHA-512 (RFC 6234 / FIPS 180-4) ─────────────────────────

const MASK64 = 0xffffffffffffffffn;

const SHA512_K = [
  0x428a2f98d728ae22n,
  0x7137449123ef65cdn,
  0xb5c0fbcfec4d3b2fn,
  0xe9b5dba58189dbbcn,
  0x3956c25bf348b538n,
  0x59f111f1b605d019n,
  0x923f82a4af194f9bn,
  0xab1c5ed5da6d8118n,
  0xd807aa98a3030242n,
  0x12835b0145706fben,
  0x243185be4ee4b28cn,
  0x550c7dc3d5ffb4e2n,
  0x72be5d74f27b896fn,
  0x80deb1fe3b1696b1n,
  0x9bdc06a725c71235n,
  0xc19bf174cf692694n,
  0xe49b69c19ef14ad2n,
  0xefbe4786384f25e3n,
  0x0fc19dc68b8cd5b5n,
  0x240ca1cc77ac9c65n,
  0x2de92c6f592b0275n,
  0x4a7484aa6ea6e483n,
  0x5cb0a9dcbd41fbd4n,
  0x76f988da831153b5n,
  0x983e5152ee66dfabn,
  0xa831c66d2db43210n,
  0xb00327c898fb213fn,
  0xbf597fc7beef0ee4n,
  0xc6e00bf33da88fc2n,
  0xd5a79147930aa725n,
  0x06ca6351e003826fn,
  0x142929670a0e6e70n,
  0x27b70a8546d22ffcn,
  0x2e1b21385c26c926n,
  0x4d2c6dfc5ac42aedn,
  0x53380d139d95b3dfn,
  0x650a73548baf63den,
  0x766a0abb3c77b2a8n,
  0x81c2c92e47edaee6n,
  0x92722c851482353bn,
  0xa2bfe8a14cf10364n,
  0xa81a664bbc423001n,
  0xc24b8b70d0f89791n,
  0xc76c51a30654be30n,
  0xd192e819d6ef5218n,
  0xd69906245565a910n,
  0xf40e35855771202an,
  0x106aa07032bbd1b8n,
  0x19a4c116b8d2d0c8n,
  0x1e376c085141ab53n,
  0x2748774cdf8eeb99n,
  0x34b0bcb5e19b48a8n,
  0x391c0cb3c5c95a63n,
  0x4ed8aa4ae3418acbn,
  0x5b9cca4f7763e373n,
  0x682e6ff3d6b2b8a3n,
  0x748f82ee5defb2fcn,
  0x78a5636f43172f60n,
  0x84c87814a1f0ab72n,
  0x8cc702081a6439ecn,
  0x90befffa23631e28n,
  0xa4506cebde82bde9n,
  0xbef9a3f7b2c67915n,
  0xc67178f2e372532bn,
  0xca273eceea26619cn,
  0xd186b8c721c0c207n,
  0xeada7dd6cde0eb1en,
  0xf57d4f7fee6ed178n,
  0x06f067aa72176fban,
  0x0a637dc5a2c898a6n,
  0x113f9804bef90daen,
  0x1b710b35131c471bn,
  0x28db77f523047d84n,
  0x32caab7b40c72493n,
  0x3c9ebe0a15c9bebcn,
  0x431d67c49c100d4cn,
  0x4cc5d4becb3e42b6n,
  0x597f299cfc657e2an,
  0x5fcb6fab3ad6faecn,
  0x6c44198c4a475817n,
] as const;

function rotr64(x: bigint, n: bigint): bigint {
  return ((x >> n) | (x << (64n - n))) & MASK64;
}

export function sha512(message: Uint8Array): Uint8Array {
  const bitLen = BigInt(message.length) * 8n;
  const padLen = ((112 - ((message.length + 1) % 128) + 128) % 128) + 1;
  const padded = new Uint8Array(message.length + padLen + 16);
  padded.set(message);
  padded[message.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setBigUint64(padded.length - 16, bitLen >> 64n, false);
  view.setBigUint64(padded.length - 8, bitLen & MASK64, false);

  let [h0, h1, h2, h3, h4, h5, h6, h7]: [
    bigint,
    bigint,
    bigint,
    bigint,
    bigint,
    bigint,
    bigint,
    bigint,
  ] = [
    0x6a09e667f3bcc908n,
    0xbb67ae8584caa73bn,
    0x3c6ef372fe94f82bn,
    0xa54ff53a5f1d36f1n,
    0x510e527fade682d1n,
    0x9b05688c2b3e6c1fn,
    0x1f83d9abfb41bd6bn,
    0x5be0cd19137e2179n,
  ];

  const w = new BigUint64Array(80);
  for (let offset = 0; offset < padded.length; offset += 128) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getBigUint64(offset + i * 8, false);
    }
    for (let i = 16; i < 80; i++) {
      const w15 = w[i - 15]!;
      const w2 = w[i - 2]!;
      const s0 = rotr64(w15, 1n) ^ rotr64(w15, 8n) ^ (w15 >> 7n);
      const s1 = rotr64(w2, 19n) ^ rotr64(w2, 61n) ^ (w2 >> 6n);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) & MASK64;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 80; i++) {
      const S1 = rotr64(e, 14n) ^ rotr64(e, 18n) ^ rotr64(e, 41n);
      const ch = (e & f) ^ (~e & MASK64 & g);
      const temp1 = (h + S1 + ch + SHA512_K[i]! + w[i]!) & MASK64;
      const S0 = rotr64(a, 28n) ^ rotr64(a, 34n) ^ rotr64(a, 39n);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) & MASK64;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) & MASK64;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) & MASK64;
    }

    h0 = (h0 + a) & MASK64;
    h1 = (h1 + b) & MASK64;
    h2 = (h2 + c) & MASK64;
    h3 = (h3 + d) & MASK64;
    h4 = (h4 + e) & MASK64;
    h5 = (h5 + f) & MASK64;
    h6 = (h6 + g) & MASK64;
    h7 = (h7 + h) & MASK64;
  }

  const out = new Uint8Array(64);
  const outView = new DataView(out.buffer);
  const hs = [h0, h1, h2, h3, h4, h5, h6, h7];
  for (let i = 0; i < 8; i++) {
    outView.setBigUint64(i * 8, hs[i]!, false);
  }
  return out;
}

// ── RFC 8032 Ed25519 Curve Arithmetic ───────────────────────────────

const P = (1n << 255n) - 19n;
const L = (1n << 252n) + 27742317777372353535851937790883648493n;
const D = 37095705934669439343138083508754565189542113879843219016388785533085940283555n;
const SQRT_M1 = 19681161376707505956807079304988542015446066515923890162744021073123829784752n;
const BX = 15112221349535400772501151409588531511454012693041857206046113283949847762202n;
const BY = 46316835694926478169428394003475163141307993866256225615783033603165251855960n;

interface ExtPoint {
  X: bigint;
  Y: bigint;
  Z: bigint;
  T: bigint;
}

function mod(a: bigint, m = P): bigint {
  const r = a % m;
  return r >= 0n ? r : r + m;
}

function modPow(base: bigint, exp: bigint, m = P): bigint {
  let result = 1n;
  let b = mod(base, m);
  let e = exp;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % m;
    b = (b * b) % m;
    e >>= 1n;
  }
  return result;
}

function modInv(a: bigint): bigint {
  return modPow(a, P - 2n, P);
}

const ZERO_POINT: ExtPoint = { X: 0n, Y: 1n, Z: 1n, T: 0n };
const BASE_POINT: ExtPoint = { X: BX, Y: BY, Z: 1n, T: mod(BX * BY) };

function pointAdd(p1: ExtPoint, p2: ExtPoint): ExtPoint {
  const A = mod((p1.Y - p1.X) * (p2.Y - p2.X));
  const B = mod((p1.Y + p1.X) * (p2.Y + p2.X));
  const C = mod(p1.T * 2n * D * p2.T);
  const DD = mod(p1.Z * 2n * p2.Z);
  const E = mod(B - A);
  const F = mod(DD - C);
  const G = mod(DD + C);
  const H = mod(B + A);
  return {
    X: mod(E * F),
    Y: mod(G * H),
    Z: mod(F * G),
    T: mod(E * H),
  };
}

function scalarMul(point: ExtPoint, scalar: bigint): ExtPoint {
  let q = ZERO_POINT;
  let p = point;
  let n = scalar;
  while (n > 0n) {
    if (n & 1n) q = pointAdd(q, p);
    p = pointAdd(p, p);
    n >>= 1n;
  }
  return q;
}

function bytesToLeBigInt(bytes: Uint8Array): bigint {
  let acc = 0n;
  for (let i = bytes.length - 1; i >= 0; i--) {
    acc = (acc << 8n) | BigInt(bytes[i]!);
  }
  return acc;
}

function leBigIntToBytes(value: bigint, length: number): Uint8Array {
  const out = new Uint8Array(length);
  let v = value;
  for (let i = 0; i < length; i++) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}

function encodePoint(pt: ExtPoint): Uint8Array {
  const zInv = modInv(pt.Z);
  const x = mod(pt.X * zInv);
  const y = mod(pt.Y * zInv);
  const encoded = leBigIntToBytes(y, 32);
  encoded[31] = (encoded[31]! & 0x7f) | (Number(x & 1n) << 7);
  return encoded;
}

function decodePoint(bytes: Uint8Array): ExtPoint | null {
  if (bytes.length !== 32) return null;
  const sign = (bytes[31]! >> 7) & 1;
  const copy = new Uint8Array(bytes);
  copy[31] = copy[31]! & 0x7f;
  const y = bytesToLeBigInt(copy);
  if (y >= P) return null;

  const y2 = mod(y * y);
  const u = mod(y2 - 1n);
  const v = mod(D * y2 + 1n);
  const v3 = mod(v * v * v);
  const v7 = mod(v3 * v3 * v);
  let x = mod(u * v3 * modPow(mod(u * v7), (P - 5n) / 8n));

  if (mod(v * x * x) !== u) {
    if (mod(v * x * x) === mod(-u)) {
      x = mod(x * SQRT_M1);
    } else {
      return null;
    }
  }
  if (x === 0n && sign === 1) return null;
  if (Number(x & 1n) !== sign) x = mod(-x);
  return { X: x, Y: y, Z: 1n, T: mod(x * y) };
}

function clampSecretScalar(hashPrefix: Uint8Array): bigint {
  const clamped = new Uint8Array(hashPrefix.slice(0, 32));
  clamped[0] = clamped[0]! & 248;
  clamped[31] = (clamped[31]! & 127) | 64;
  return bytesToLeBigInt(clamped);
}

export function generateEd25519Seed(): Uint8Array {
  const seed = new Uint8Array(32);
  globalThis.crypto.getRandomValues(seed);
  return seed;
}

export function ed25519PublicKeyFromSeed(seed: Uint8Array): Uint8Array {
  if (seed.length !== 32) throw new Error('Ed25519 seed must be 32 bytes');
  const h = sha512(seed);
  const a = clampSecretScalar(h);
  return encodePoint(scalarMul(BASE_POINT, a));
}

export function ed25519Sign(message: Uint8Array, seed: Uint8Array): Uint8Array {
  if (seed.length !== 32) throw new Error('Ed25519 seed must be 32 bytes');
  const h = sha512(seed);
  const a = clampSecretScalar(h);
  const prefix = h.slice(32, 64);
  const pubKey = encodePoint(scalarMul(BASE_POINT, a));

  const rHash = sha512(concatBytes(prefix, message));
  const r = mod(bytesToLeBigInt(rHash), L);
  const R = encodePoint(scalarMul(BASE_POINT, r));

  const kHash = sha512(concatBytes(R, pubKey, message));
  const k = mod(bytesToLeBigInt(kHash), L);
  const S = mod(r + k * a, L);

  return concatBytes(R, leBigIntToBytes(S, 32));
}

export function ed25519Verify(
  message: Uint8Array,
  signature: Uint8Array,
  publicKey: Uint8Array,
): boolean {
  if (signature.length !== 64 || publicKey.length !== 32) return false;
  const A = decodePoint(publicKey);
  const R = decodePoint(signature.slice(0, 32));
  if (!A || !R) return false;

  const S = bytesToLeBigInt(signature.slice(32, 64));
  if (S >= L) return false;

  const kHash = sha512(concatBytes(signature.slice(0, 32), publicKey, message));
  const k = mod(bytesToLeBigInt(kHash), L);

  const lhs = encodePoint(scalarMul(BASE_POINT, S));
  const rhs = encodePoint(pointAdd(R, scalarMul(A, k)));
  for (let i = 0; i < 32; i++) {
    if (lhs[i] !== rhs[i]) return false;
  }
  return true;
}

// ── Portable `phx_id_` Seed Codec & Safe Fingerprint ────────────────

const IDENTITY_SEED_PREFIX = 'phx_id_';

export function encodeIdentitySeed(seed: Uint8Array): string {
  if (seed.length !== 32) throw new Error('Identity seed must be 32 bytes');
  const checksum = sha512(concatBytes(utf8ToBytes(IDENTITY_SEED_PREFIX), seed)).slice(0, 2);
  return `${IDENTITY_SEED_PREFIX}${bytesToHex(concatBytes(seed, checksum))}`;
}

export function decodeIdentitySeed(encoded: string): Uint8Array | null {
  const clean = encoded.trim().toLowerCase();
  if (!clean.startsWith(IDENTITY_SEED_PREFIX)) return null;
  const hex = clean.slice(IDENTITY_SEED_PREFIX.length);
  if (hex.length !== 68) return null;
  try {
    const raw = hexToBytes(hex);
    const seed = raw.slice(0, 32);
    const checksum = raw.slice(32, 34);
    const expected = sha512(concatBytes(utf8ToBytes(IDENTITY_SEED_PREFIX), seed)).slice(0, 2);
    if (checksum[0] !== expected[0] || checksum[1] !== expected[1]) return null;
    return seed;
  } catch {
    return null;
  }
}

export function computeKeyFingerprint(publicKey: Uint8Array | string): string {
  const bytes = typeof publicKey === 'string' ? hexToBytes(publicKey) : publicKey;
  return bytesToHex(sha512(bytes).slice(0, 8));
}
