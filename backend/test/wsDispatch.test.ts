import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoom, createTestApp, registerUser, resetDb, TestUser } from './helpers';
import { WsTestClient } from './wsClient';

describe('WebSocket: маршрутизация входящих событий', () => {
  let app: FastifyInstance;
  let baseUrl: string;
  let user: TestUser;
  const clients: WsTestClient[] = [];

  async function connect(): Promise<WsTestClient> {
    const client = await WsTestClient.connect(`${baseUrl}/ws?token=${user.accessToken}`);
    clients.push(client);
    return client;
  }

  beforeAll(async () => {
    app = await createTestApp();
    await app.listen({ port: 0, host: '127.0.0.1' });
    baseUrl = `ws://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await resetDb();
    user = await registerUser(app, 'alice');
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    while (clients.length > 0) {
      const client = clients.pop();
      if (client) {
        client.close();
        await client.closed;
      }
    }
  });

  it.each([
    'join_room',
    'leave_room',
    'send_message',
    'edit_message',
    'delete_message',
    'typing',
    'mark_read',
    'toggle_reaction',
  ])('событие %s передаётся своему обработчику и проверяет обязательные поля', async (type) => {
    const client = await connect();
    client.send(type, {});
    const error = (await client.next('error')).payload;
    expect(error.code).toBe('validation_error');
    expect(error).not.toHaveProperty('refTo');
    await client.sync();
  });

  it('обработчик ping отвечает pong даже с дополнительными полями', async () => {
    const client = await connect();
    client.send('ping', { extra: true });
    expect((await client.next('pong')).payload).toEqual({});
  });

  it.each(['unknown_event', 'constructor', '__proto__', 'toString'])(
    'неизвестное событие %s возвращает unknown_type и не ломает очередь',
    async (type) => {
      const client = await connect();
      client.send(type, { clientMsgId: randomUUID() });
      expect((await client.next('error')).payload).toEqual({
        code: 'unknown_type',
        message: `Неизвестный тип события: ${type}`,
      });
      await client.sync();
    },
  );

  it('ошибка валидации send_message сохраняет исходный строковый clientMsgId', async () => {
    const client = await connect();
    const clientMsgId = 'not-a-uuid';
    client.send('send_message', { roomId: 1, content: '', clientMsgId });
    const error = (await client.next('error')).payload;
    expect(error.code).toBe('validation_error');
    expect(error.refTo).toBe(clientMsgId);
    await client.sync();
  });

  it('нестроковый clientMsgId не попадает в refTo', async () => {
    const client = await connect();
    client.send('send_message', { roomId: 1, content: 'текст', clientMsgId: 123 });
    const error = (await client.next('error')).payload;
    expect(error.code).toBe('validation_error');
    expect(error).not.toHaveProperty('refTo');
    await client.sync();
  });

  it('ошибка другого типа события не использует clientMsgId', async () => {
    const client = await connect();
    client.send('join_room', { roomId: 0, clientMsgId: randomUUID() });
    const error = (await client.next('error')).payload;
    expect(error.code).toBe('validation_error');
    expect(error).not.toHaveProperty('refTo');
    await client.sync();
  });

  it('неожиданная ошибка обработчика сохраняет код internal_error и refTo', async () => {
    const roomId = await createRoom(app, user, 'general');
    const client = await connect();
    const clientMsgId = randomUUID();
    vi.spyOn(app.container.getMessageService(), 'send').mockRejectedValueOnce(new Error('test'));
    client.send('send_message', { roomId, content: 'текст', clientMsgId });
    expect((await client.next('error')).payload).toEqual({
      code: 'internal_error',
      message: 'Внутренняя ошибка сервера',
      refTo: clientMsgId,
    });
    await client.sync();
  });
});
