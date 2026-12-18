import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { pool } from '../src/db';
import { UserRepository } from '../src/repositories/userRepository';
import { authHeader, createTestApp, registerUser, resetDb } from './helpers';

describe('HTTP-профиль и поиск: контракт с UserRepository и PostgreSQL', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await createTestApp();
  });

  beforeEach(async () => {
    await resetDb();
  });

  afterEach(() => vi.restoreAllMocks());

  afterAll(async () => {
    await app.close();
  });

  it('профиль читает запись текущего пользователя ровно один раз и не отдаёт хеш', async () => {
    const user = await registerUser(app, 'alice');
    const find = vi.spyOn(UserRepository.prototype, 'findById');

    const response = await app.inject({
      method: 'GET', url: '/api/users/me', headers: authHeader(user),
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      user: {
        id: user.id,
        username: 'alice',
        email: 'alice@example.com',
        displayName: 'alice',
        avatarUrl: null,
        lastSeenAt: null,
        createdAt: expect.any(String),
      },
    });
    expect(find).toHaveBeenCalledTimes(1);
    expect(find).toHaveBeenCalledWith(user.id);
  });

  it('изменение имени и аватара сохраняется в БД для текущего пользователя', async () => {
    const user = await registerUser(app, 'alice');
    const other = await registerUser(app, 'bob');
    const update = vi.spyOn(UserRepository.prototype, 'updateProfile');
    const fields = { displayName: 'Новое имя', avatarUrl: 'https://example.com/avatar.png' };

    const response = await app.inject({
      method: 'PATCH', url: '/api/users/me', headers: authHeader(user),
      payload: { ...fields, userId: other.id },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().user).toMatchObject({ id: user.id, ...fields });
    expect(response.json().user).not.toHaveProperty('passwordHash');
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith(user.id, fields);
    const result = await pool.query(
      'SELECT id, display_name, avatar_url FROM users ORDER BY id',
    );
    expect(result.rows).toEqual([
      { id: user.id, display_name: fields.displayName, avatar_url: fields.avatarUrl },
      { id: other.id, display_name: 'bob', avatar_url: null },
    ]);
  });

  it('явный null очищает аватар, не меняя имя', async () => {
    const user = await registerUser(app, 'alice');
    await pool.query("UPDATE users SET avatar_url = 'https://example.com/old.png' WHERE id = $1", [user.id]);
    const update = vi.spyOn(UserRepository.prototype, 'updateProfile');

    const response = await app.inject({
      method: 'PATCH', url: '/api/users/me', headers: authHeader(user),
      payload: { avatarUrl: null },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().user).toMatchObject({ displayName: 'alice', avatarUrl: null });
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith(user.id, { avatarUrl: null });
    const row = await pool.query('SELECT display_name, avatar_url FROM users WHERE id = $1', [user.id]);
    expect(row.rows[0]).toEqual({ display_name: 'alice', avatar_url: null });
  });

  it('пустое обновление возвращает профиль без изменения его данных', async () => {
    const user = await registerUser(app, 'alice');
    const update = vi.spyOn(UserRepository.prototype, 'updateProfile');
    const find = vi.spyOn(UserRepository.prototype, 'findById');

    const response = await app.inject({
      method: 'PATCH', url: '/api/users/me', headers: authHeader(user), payload: {},
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().user).toMatchObject({ id: user.id, displayName: 'alice', avatarUrl: null });
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith(user.id, {});
    expect(find).toHaveBeenCalledTimes(1);
    expect(find).toHaveBeenCalledWith(user.id);
  });

  it('поиск по имени и логину исключает текущего пользователя и не раскрывает email', async () => {
    const self = await registerUser(app, 'alice_reader');
    const named = await registerUser(app, 'bob');
    const login = await registerUser(app, 'alice_peer');
    await pool.query("UPDATE users SET display_name = 'ALICE' WHERE id = $1", [named.id]);
    const search = vi.spyOn(UserRepository.prototype, 'search');

    const response = await app.inject({
      method: 'GET', url: '/api/users?query=%20alice%20', headers: authHeader(self),
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      items: [
        { id: login.id, username: login.username, displayName: login.username, avatarUrl: null, lastSeenAt: null },
        { id: named.id, username: named.username, displayName: 'ALICE', avatarUrl: null, lastSeenAt: null },
      ],
    });
    expect(search).toHaveBeenCalledTimes(1);
    expect(search).toHaveBeenCalledWith('alice', self.id, 20);
  });

  it('знак процента в поиске воспринимается буквально, а не как SQL-шаблон', async () => {
    const self = await registerUser(app, 'alice');
    const matched = await registerUser(app, 'bob');
    await registerUser(app, 'charlie');
    await pool.query("UPDATE users SET display_name = 'Скидка 50%' WHERE id = $1", [matched.id]);
    const search = vi.spyOn(UserRepository.prototype, 'search');

    const response = await app.inject({
      method: 'GET', url: '/api/users?query=%25', headers: authHeader(self),
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().items).toEqual([
      { id: matched.id, username: matched.username, displayName: 'Скидка 50%', avatarUrl: null, lastSeenAt: null },
    ]);
    expect(search).toHaveBeenCalledTimes(1);
    expect(search).toHaveBeenCalledWith('%', self.id, 20);
  });

  it('после удаления записи пользователя действующий JWT не превращает 404 в успех', async () => {
    const user = await registerUser(app, 'alice');
    await resetDb();
    const find = vi.spyOn(UserRepository.prototype, 'findById');
    const update = vi.spyOn(UserRepository.prototype, 'updateProfile');

    const read = await app.inject({
      method: 'GET', url: '/api/users/me', headers: authHeader(user),
    });
    const patch = await app.inject({
      method: 'PATCH', url: '/api/users/me', headers: authHeader(user),
      payload: { displayName: 'Новое имя' },
    });

    expect(read.statusCode).toBe(404);
    expect(read.json().error.code).toBe('user_not_found');
    expect(patch.statusCode).toBe(404);
    expect(patch.json().error.code).toBe('user_not_found');
    expect(find).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith(user.id, { displayName: 'Новое имя' });
  });

  it('невалидное обновление и пустой поисковый запрос не вызывают репозиторий', async () => {
    const user = await registerUser(app, 'alice');
    const update = vi.spyOn(UserRepository.prototype, 'updateProfile');
    const search = vi.spyOn(UserRepository.prototype, 'search');

    const patch = await app.inject({
      method: 'PATCH', url: '/api/users/me', headers: authHeader(user),
      payload: { displayName: '' },
    });
    const query = await app.inject({
      method: 'GET', url: '/api/users?query=%20', headers: authHeader(user),
    });

    expect(patch.statusCode).toBe(400);
    expect(patch.json().error.code).toBe('validation_error');
    expect(query.statusCode).toBe(400);
    expect(query.json().error.code).toBe('validation_error');
    expect(update).not.toHaveBeenCalled();
    expect(search).not.toHaveBeenCalled();
  });

  it('все три маршрута защищены и не вызывают репозиторий без токена', async () => {
    const find = vi.spyOn(UserRepository.prototype, 'findById');
    const update = vi.spyOn(UserRepository.prototype, 'updateProfile');
    const search = vi.spyOn(UserRepository.prototype, 'search');

    const responses = await Promise.all([
      app.inject({ method: 'GET', url: '/api/users/me' }),
      app.inject({ method: 'PATCH', url: '/api/users/me', payload: { displayName: 'Новое имя' } }),
      app.inject({ method: 'GET', url: '/api/users?query=alice' }),
    ]);

    for (const response of responses) {
      expect(response.statusCode).toBe(401);
      expect(response.json().error.code).toBe('unauthorized');
    }
    expect(find).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(search).not.toHaveBeenCalled();
  });

  it('отказ репозитория возвращает общий 500 без раскрытия внутренней ошибки', async () => {
    const user = await registerUser(app, 'alice');
    const find = vi.spyOn(UserRepository.prototype, 'findById')
      .mockRejectedValueOnce(new Error('private database failure'));

    const response = await app.inject({
      method: 'GET', url: '/api/users/me', headers: authHeader(user),
    });

    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({
      error: { code: 'internal_error', message: 'Внутренняя ошибка сервера' },
    });
    expect(response.body).not.toContain('private database failure');
    expect(find).toHaveBeenCalledTimes(1);
    expect(find).toHaveBeenCalledWith(user.id);
  });
});
