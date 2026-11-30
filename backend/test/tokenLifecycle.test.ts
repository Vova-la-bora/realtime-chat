import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { pool } from '../src/db';
import { createTestApp, registerUser, resetDb } from './helpers';

// Регрессия для Remove Middle Man: проверяем наблюдаемое поведение,
// а не наличие или внутреннее устройство TokenManager.
function hash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

describe('Жизненный цикл refresh-токена', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await createTestApp();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await resetDb();
  });

  async function storedToken(token: string) {
    const result = await pool.query(
      'SELECT user_id, token_hash, expires_at, revoked_at FROM refresh_tokens WHERE token_hash = $1',
      [hash(token)],
    );
    return result.rows[0];
  }

  function refresh(token: string) {
    return app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      cookies: { refresh_token: token },
    });
  }

  function logout(token: string) {
    return app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      cookies: { refresh_token: token },
    });
  }

  async function login() {
    const response = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'alice@example.com', password: 'password123' },
    });
    expect(response.statusCode).toBe(200);
    const token = response.cookies.find((cookie) => cookie.name === 'refresh_token')?.value;
    expect(token).toBeTruthy();
    return token!;
  }

  it('регистрация сохраняет хеш refresh-токена, а не исходный токен', async () => {
    const user = await registerUser(app, 'alice');
    const row = await storedToken(user.refreshToken);
    expect(row).toBeDefined();
    expect(Number(row.user_id)).toBe(user.id);
    expect(row.token_hash).toBe(hash(user.refreshToken));
    expect(row.token_hash).not.toBe(user.refreshToken);
    expect(row.revoked_at).toBeNull();
    expect(new Date(row.expires_at).getTime()).toBeGreaterThan(Date.now());
  });

  it('вход создаёт отдельный активный токен того же пользователя', async () => {
    const user = await registerUser(app, 'alice');
    const second = await login();
    expect(second).not.toBe(user.refreshToken);
    const row = await storedToken(second);
    expect(Number(row.user_id)).toBe(user.id);
    expect(row.revoked_at).toBeNull();
    expect((await storedToken(user.refreshToken)).revoked_at).toBeNull();
  });

  it('просроченный токен отклоняется без выдачи нового', async () => {
    const user = await registerUser(app, 'alice');
    await pool.query(
      "UPDATE refresh_tokens SET expires_at = now() - interval '1 second' WHERE token_hash = $1",
      [hash(user.refreshToken)],
    );
    const response = await refresh(user.refreshToken);
    expect(response.statusCode).toBe(401);
    expect(response.json().error.code).toBe('invalid_refresh_token');
    const count = await pool.query('SELECT count(*) FROM refresh_tokens');
    expect(Number(count.rows[0].count)).toBe(1);
  });

  it('неизвестный токен отклоняется без создания записи', async () => {
    const response = await refresh('unknown-token');
    expect(response.statusCode).toBe(401);
    expect(response.json().error.code).toBe('invalid_refresh_token');
    const count = await pool.query('SELECT count(*) FROM refresh_tokens');
    expect(Number(count.rows[0].count)).toBe(0);
  });

  it('обмен отзывает старый токен и сохраняет новый для того же пользователя', async () => {
    const user = await registerUser(app, 'alice');
    const response = await refresh(user.refreshToken);
    expect(response.statusCode).toBe(200);
    const next = response.cookies.find((cookie) => cookie.name === 'refresh_token')?.value;
    expect(next).toBeTruthy();
    expect(next).not.toBe(user.refreshToken);
    expect((await storedToken(user.refreshToken)).revoked_at).not.toBeNull();
    const row = await storedToken(next!);
    expect(Number(row.user_id)).toBe(user.id);
    expect(row.revoked_at).toBeNull();
  });

  it('выход отзывает токен в БД, а повторный обмен запрещён', async () => {
    const user = await registerUser(app, 'alice');
    expect((await logout(user.refreshToken)).statusCode).toBe(204);
    expect((await storedToken(user.refreshToken)).revoked_at).not.toBeNull();
    expect((await refresh(user.refreshToken)).statusCode).toBe(401);
  });

  it('выход из одной сессии не отзывает токен другой сессии', async () => {
    const user = await registerUser(app, 'alice');
    const second = await login();
    expect((await logout(user.refreshToken)).statusCode).toBe(204);
    expect((await storedToken(second)).revoked_at).toBeNull();
    expect((await refresh(second)).statusCode).toBe(200);
  });

  it('повторный выход не изменяет время отзыва токена', async () => {
    const user = await registerUser(app, 'alice');
    expect((await logout(user.refreshToken)).statusCode).toBe(204);
    const first = (await storedToken(user.refreshToken)).revoked_at;
    expect(first).not.toBeNull();
    expect((await logout(user.refreshToken)).statusCode).toBe(204);
    expect((await storedToken(user.refreshToken)).revoked_at).toEqual(first);
  });
});
