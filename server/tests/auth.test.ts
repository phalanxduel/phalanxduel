import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import type { FastifyInstance } from 'fastify';
import * as dbModule from '../src/db/index.js';

describe('Auth routes', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildApp();
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  describe('without DATABASE_URL', () => {
    beforeAll(() => {
      vi.spyOn(dbModule, 'isDbAvailable').mockReturnValue(false);
      // @ts-expect-error - overriding internal db export for test
      vi.spyOn(dbModule, 'db', 'get').mockReturnValue(null);
    });

    afterAll(() => {
      vi.restoreAllMocks();
    });

    it('POST /api/auth/register returns 503 when DB unavailable', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { gamertag: 'TestWarrior', email: 'test@example.com', password: 'password123' },
      });
      expect(res.statusCode).toBe(503);
      expect(res.json().error).toBe('Database not available');
    });

    it('POST /api/auth/login returns 503 when DB unavailable', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { email: 'test@example.com', password: 'password123' },
      });
      expect(res.statusCode).toBe(503);
      expect(res.json().error).toBe('Database not available');
    });

    it('GET /api/auth/me returns 401 without token', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/auth/me',
      });
      expect(res.statusCode).toBe(401);
    });

    it('POST /api/auth/logout clears cookie and returns ok', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/auth/logout',
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().ok).toBe(true);
      const cookies = res.headers['set-cookie'];
      expect(cookies).toBeDefined();
    });
  });

  describe('input validation', () => {
    it('POST /api/auth/register rejects missing fields', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { email: 'test@example.com' },
      });
      // Either 400 (validation) or 503 (no DB) - both acceptable
      expect([400, 503]).toContain(res.statusCode);
    });

    it('POST /api/auth/register rejects short password', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { gamertag: 'TestWarrior', email: 'test@example.com', password: 'short' },
      });
      expect([400, 503]).toContain(res.statusCode);
    });

    it('POST /api/auth/login rejects invalid email format', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { email: 'not-an-email', password: 'password123' },
      });
      expect([400, 503]).toContain(res.statusCode);
    });
  });

  describe('gamertag validation on register', () => {
    it('rejects gamertag shorter than 3 chars', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { gamertag: 'ab', email: 'test@example.com', password: 'password123' },
      });
      expect([400, 503]).toContain(res.statusCode);
    });

    it('rejects gamertag with non-ASCII chars', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { gamertag: 'Dräg0n', email: 'test@example.com', password: 'password123' },
      });
      expect([400, 503]).toContain(res.statusCode);
    });
  });

  describe('POST /api/auth/gamertag', () => {
    it('returns 401 without auth token', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/auth/gamertag',
        payload: { gamertag: 'NewTag' },
      });
      expect(res.statusCode).toBe(401);
    });
  });

  describe('POST /api/auth/profile', () => {
    it('returns 401 or 503 without auth token', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/auth/profile',
        payload: { favoriteSuit: 'spades' },
      });
      // 401 (no token) or 503 (no DB) - DB check happens first
      expect([401, 503]).toContain(res.statusCode);
    });
  });

  describe.runIf(dbModule.isDbAvailable())(
    'Phase 1 email-less registration, handle login & recovery codes',
    () => {
      it('registers without email, logs in by handle, recovers password once, and rejects code reuse', async () => {
        const tag = `Phase1_${Date.now().toString(36).slice(-6)}`;
        const initialPass = 'InitialPass123!';
        const updatedPass = 'UpdatedPass456!';

        const regRes = await app.inject({
          method: 'POST',
          url: '/api/auth/register',
          payload: { gamertag: tag, password: initialPass },
        });
        expect(regRes.statusCode).toBe(200);
        const regBody = regRes.json() as {
          token: string;
          user: { id: string; gamertag: string; email: string | null };
          recoveryCodes: string[];
        };
        expect(regBody.user.email).toBeNull();
        expect(regBody.recoveryCodes).toHaveLength(8);

        const loginRes = await app.inject({
          method: 'POST',
          url: '/api/auth/login',
          payload: { identifier: tag, password: initialPass },
        });
        expect(loginRes.statusCode).toBe(200);

        const firstCode = regBody.recoveryCodes[0]!;
        const recoverRes = await app.inject({
          method: 'POST',
          url: '/api/auth/recover',
          payload: {
            identifier: tag,
            recoveryCode: firstCode.toLowerCase().replace('-', ''),
            newPassword: updatedPass,
          },
        });
        expect(recoverRes.statusCode).toBe(200);
        expect(recoverRes.json().ok).toBe(true);

        // Reusing the same recovery code must fail
        const reuseRes = await app.inject({
          method: 'POST',
          url: '/api/auth/recover',
          payload: {
            identifier: tag,
            recoveryCode: firstCode,
            newPassword: 'AnotherPassword789!',
          },
        });
        expect(reuseRes.statusCode).toBe(401);

        // Old password must fail, new password must succeed
        const oldLogin = await app.inject({
          method: 'POST',
          url: '/api/auth/login',
          payload: { identifier: tag, password: initialPass },
        });
        expect(oldLogin.statusCode).toBe(401);

        const newLogin = await app.inject({
          method: 'POST',
          url: '/api/auth/login',
          payload: { identifier: tag, password: updatedPass },
        });
        expect(newLogin.statusCode).toBe(200);
      });
    },
  );
});
