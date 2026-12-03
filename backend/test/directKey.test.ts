import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { pool } from '../src/db';
import { DirectKeyBuilder } from '../src/utils';
import { authHeader, createTestApp, registerUser, resetDb, type TestUser } from './helpers';

describe('Канонический ключ личного диалога', () => {
  it.each([
    [1, 2, '1:2'],
    [2, 1, '1:2'],
    [2, 10, '2:10'],
    [10, 2, '2:10'],
    [1, Number.MAX_SAFE_INTEGER, '1:9007199254740991'],
    [Number.MAX_SAFE_INTEGER, 1, '1:9007199254740991'],
  ] as const)('для ID %s и %s формируется ключ %s', (first, second, expected) => {
    expect(DirectKeyBuilder.build(first, second)).toBe(expected);
  });
});

describe('Открытие личных диалогов через HTTP и PostgreSQL', () => {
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

  function open(user: TestUser, peerId: number) {
    return app.inject({
      method: 'POST',
      url: '/api/rooms/direct',
      headers: authHeader(user),
      payload: { userId: peerId },
    });
  }

  async function openId(user: TestUser, peerId: number): Promise<number> {
    const response = await open(user, peerId);
    expect(response.statusCode).toBe(200);
    expect(response.json().room.type).toBe('direct');
    return response.json().room.id;
  }

  async function directRooms() {
    const result = await pool.query(
      "SELECT id, direct_key FROM rooms WHERE type = 'direct' ORDER BY id",
    );
    return result.rows;
  }

  it('сохраняет канонический ключ и двух участников', async () => {
    const alice = await registerUser(app, 'alice');
    const bob = await registerUser(app, 'bob');
    const roomId = await openId(alice, bob.id);
    expect(await directRooms()).toEqual([{ id: roomId, direct_key: '1:2' }]);
    const members = await pool.query(
      'SELECT user_id, role FROM room_members WHERE room_id = $1 ORDER BY user_id',
      [roomId],
    );
    expect(members.rows).toEqual([
      { user_id: alice.id, role: 'member' },
      { user_id: bob.id, role: 'member' },
    ]);
  });

  it('повторное открытие возвращает тот же диалог', async () => {
    const alice = await registerUser(app, 'alice');
    const bob = await registerUser(app, 'bob');
    const roomId = await openId(alice, bob.id);
    expect(await openId(alice, bob.id)).toBe(roomId);
    expect(await directRooms()).toHaveLength(1);
  });

  it('обратный порядок ID 10 и 2 сохраняет числовую сортировку', async () => {
    await registerUser(app, 'alice');
    const bob = await registerUser(app, 'bob');
    await pool.query("SELECT setval(pg_get_serial_sequence('users', 'id'), 9)");
    const charlie = await registerUser(app, 'charlie');
    expect(bob.id).toBe(2);
    expect(charlie.id).toBe(10);
    const roomId = await openId(charlie, bob.id);
    expect(await openId(bob, charlie.id)).toBe(roomId);
    expect(await directRooms()).toEqual([{ id: roomId, direct_key: '2:10' }]);
  });

  it('разные пары пользователей получают разные диалоги', async () => {
    const alice = await registerUser(app, 'alice');
    const bob = await registerUser(app, 'bob');
    const charlie = await registerUser(app, 'charlie');
    const first = await openId(alice, bob.id);
    const second = await openId(alice, charlie.id);
    expect(first).not.toBe(second);
    expect(await directRooms()).toEqual([
      { id: first, direct_key: '1:2' },
      { id: second, direct_key: '1:3' },
    ]);
  });

  it('одновременное открытие с двух сторон создаёт только одну комнату', async () => {
    const alice = await registerUser(app, 'alice');
    const bob = await registerUser(app, 'bob');
    const [first, second] = await Promise.all([
      openId(alice, bob.id),
      openId(bob, alice.id),
    ]);
    expect(first).toBe(second);
    expect(await directRooms()).toEqual([{ id: first, direct_key: '1:2' }]);
    const members = await pool.query('SELECT user_id FROM room_members WHERE room_id = $1', [
      first,
    ]);
    expect(members.rows).toHaveLength(2);
  });

  it('запрещает диалог с самим собой', async () => {
    const alice = await registerUser(app, 'alice');
    const response = await open(alice, alice.id);
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe('invalid_peer');
    expect(await directRooms()).toEqual([]);
  });

  it('не создаёт диалог с отсутствующим пользователем', async () => {
    const alice = await registerUser(app, 'alice');
    const response = await open(alice, 999);
    expect(response.statusCode).toBe(404);
    expect(response.json().error.code).toBe('user_not_found');
    expect(await directRooms()).toEqual([]);
  });
});
