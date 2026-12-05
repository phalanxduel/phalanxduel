import { describe, expect, it, vi, afterEach } from 'vitest';
import { createClientUuid } from '../src/uuid.js';

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

describe('createClientUuid', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('uses crypto.randomUUID when available', () => {
    const id = createClientUuid();
    expect(id).toMatch(UUID_V4_RE);
  });

  it('falls back to crypto.getRandomValues when randomUUID is unavailable', () => {
    vi.stubGlobal('crypto', {
      getRandomValues: (arr: Uint8Array) => {
        arr.fill(0xab);
        return arr;
      },
    });
    const id = createClientUuid();
    expect(id).toMatch(UUID_V4_RE);
  });

  it('falls back to Math.random when crypto is unavailable', () => {
    vi.stubGlobal('crypto', undefined);
    const id = createClientUuid();
    expect(id).toMatch(UUID_V4_RE);
  });
});
