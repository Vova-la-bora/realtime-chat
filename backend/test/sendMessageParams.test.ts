import type { Pool } from 'pg';
import type WebSocket from 'ws';
import { describe, expect, it, vi } from 'vitest';
import { MessageRepository } from '../src/repositories/messageRepository';
import { ReactionRepository } from '../src/repositories/reactionRepository';
import { RoomRepository } from '../src/repositories/roomRepository';
import { MessageService } from '../src/services/messageService';
import type { ChatGateway } from '../src/ws/chatGateway';
import { ChatConnection } from '../src/ws/connection';
import { SendMessageHandler } from '../src/ws/handlers';

const roomId = 72;
const senderId = 19;
const clientMsgId = '123e4567-e89b-42d3-a456-426614174000';
const content = 'Привет, мир! 🌍';
const date = new Date('2026-01-01T10:00:00Z');

function setup() {
  // Настоящие обработчик, сервис и репозитории; заглушки только внешних ресурсов.
  const query = vi.fn<(sql: string, values: unknown[]) => Promise<{ rows: unknown[] }>>();
  const pool = { query } as unknown as Pool;
  const service = new MessageService(
    new MessageRepository(pool),
    new RoomRepository(pool),
    new ReactionRepository(pool),
  );
  const allow = vi.fn<(key: string, limit: number, windowMs: number) => Promise<boolean>>()
    .mockResolvedValue(true);
  const broadcast = vi.fn<ChatGateway['broadcast']>();
  const socketSend = vi.fn<(frame: string) => void>();
  const gateway = {
    container: {
      getRateLimiter: () => ({ allow }),
      getMessageService: () => service,
    },
    broadcast,
    log: { warn: vi.fn() },
  } as unknown as ChatGateway;
  const conn = new ChatConnection('connection-19', { send: socketSend } as unknown as WebSocket, senderId);
  const handler = new SendMessageHandler(gateway);
  const member = {
    room_id: roomId, user_id: senderId, role: 'member', last_read_message_id: 0, joined_at: date,
  };
  const stored = {
    id: 501, room_id: roomId, sender_id: senderId, client_msg_id: clientMsgId,
    content, created_at: date, edited_at: null, deleted_at: null,
  };
  const payload = { roomId, content, clientMsgId };

  return { query, allow, broadcast, socketSend, conn, handler, member, stored, payload };
}

const expectedMessage = {
  id: 501, roomId, senderId, clientMsgId, content, createdAt: date,
  editedAt: null, deleted: false, reactions: [],
};

describe('Отправка сообщения: контракт обработчика, сервиса и SQL-репозитория', () => {
  it('передаёт правильные ID в проверку членства, затем в INSERT с правильным порядком параметров', async () => {
    const h = setup();
    h.query.mockResolvedValueOnce({ rows: [h.member] }).mockResolvedValueOnce({ rows: [h.stored] });
    await h.handler.execute(h.conn, h.payload);

    expect(h.query).toHaveBeenCalledTimes(2);
    expect(h.query).toHaveBeenNthCalledWith(
      1, 'SELECT * FROM room_members WHERE room_id = $1 AND user_id = $2', [roomId, senderId],
    );
    expect(h.query).toHaveBeenNthCalledWith(
      2, expect.stringContaining('ON CONFLICT (sender_id, client_msg_id) DO NOTHING'),
      [roomId, senderId, clientMsgId, content],
    );
    expect(h.query.mock.calls[1][0]).toContain('(room_id, sender_id, client_msg_id, content)');
  });

  it('идентификатор отправителя берётся из соединения, а не из полей клиента', async () => {
    const h = setup();
    h.query.mockResolvedValueOnce({ rows: [h.member] }).mockResolvedValueOnce({ rows: [h.stored] });
    await h.handler.execute(h.conn, { ...h.payload, senderId: 999, userId: 888 });
    expect(h.query.mock.calls[0][1]).toEqual([roomId, senderId]);
    expect(h.query.mock.calls[1][1]).toEqual([roomId, senderId, clientMsgId, content]);
    expect(JSON.parse(h.socketSend.mock.calls[0][0]).payload.message.senderId).toBe(senderId);
  });

  it('новое сообщение рассылается и получает подтверждение с исходным clientMsgId', async () => {
    const h = setup();
    h.query.mockResolvedValueOnce({ rows: [h.member] }).mockResolvedValueOnce({ rows: [h.stored] });
    await h.handler.execute(h.conn, h.payload);
    expect(h.broadcast).toHaveBeenCalledTimes(1);
    expect(h.broadcast).toHaveBeenCalledWith(roomId, h.conn, 'new_message', { message: expectedMessage });
    expect(h.socketSend).toHaveBeenCalledTimes(1);
    expect(h.socketSend).toHaveBeenCalledWith(JSON.stringify({
      type: 'message_ack', payload: { clientMsgId, message: expectedMessage },
    }));
    expect(h.broadcast.mock.invocationCallOrder[0]).toBeLessThan(h.socketSend.mock.invocationCallOrder[0]);
  });

  it('повторная отправка ищет исходную запись по senderId и clientMsgId, не рассылает её повторно', async () => {
    const h = setup();
    const changedContent = 'Другой текст при повторе';
    h.query.mockResolvedValueOnce({ rows: [h.member] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [h.stored] });
    await h.handler.execute(h.conn, { ...h.payload, content: changedContent });

    expect(h.query).toHaveBeenCalledTimes(3);
    expect(h.query.mock.calls[1][1]).toEqual([roomId, senderId, clientMsgId, changedContent]);
    expect(h.query).toHaveBeenNthCalledWith(
      3, expect.stringContaining('WHERE sender_id = $1 AND client_msg_id = $2'),
      [senderId, clientMsgId],
    );
    expect(h.broadcast).not.toHaveBeenCalled();
    expect(h.socketSend).toHaveBeenCalledTimes(1);
    expect(h.socketSend).toHaveBeenCalledWith(JSON.stringify({
      type: 'message_ack', payload: { clientMsgId, message: expectedMessage },
    }));
  });

  it('текст с кавычками, переносами, Unicode и SQL-подобным содержимым остаётся параметром SQL', async () => {
    const h = setup();
    const text = "Привет '; DROP TABLE messages; --\n🙂";
    h.query.mockResolvedValueOnce({ rows: [h.member] })
      .mockResolvedValueOnce({ rows: [{ ...h.stored, content: text }] });
    await h.handler.execute(h.conn, { ...h.payload, content: text });
    expect(h.query.mock.calls[1][0]).not.toContain(text);
    expect(h.query.mock.calls[1][1]).toEqual([roomId, senderId, clientMsgId, text]);
    expect(JSON.parse(h.socketSend.mock.calls[0][0]).payload.message.content).toBe(text);
  });

  it('граница длины текста 4000 символов сохраняется без обрезки', async () => {
    const h = setup();
    const text = 'я'.repeat(4000);
    h.query.mockResolvedValueOnce({ rows: [h.member] })
      .mockResolvedValueOnce({ rows: [{ ...h.stored, content: text }] });
    await h.handler.execute(h.conn, { ...h.payload, content: text });
    expect(h.query.mock.calls[1][1][3]).toBe(text);
    expect(JSON.parse(h.socketSend.mock.calls[0][0]).payload.message.content).toBe(text);
  });

  it('неучастник комнаты получает прежнюю ошибку и не вызывает INSERT', async () => {
    const h = setup();
    h.query.mockResolvedValueOnce({ rows: [] });
    await expect(h.handler.execute(h.conn, h.payload)).rejects.toMatchObject({
      statusCode: 403, code: 'not_a_member', message: 'Вы не участник этой комнаты',
    });
    expect(h.query).toHaveBeenCalledTimes(1);
    expect(h.broadcast).not.toHaveBeenCalled();
    expect(h.socketSend).not.toHaveBeenCalled();
  });

  it('при отказе сохранения нет рассылки и подтверждения', async () => {
    const h = setup();
    const error = new Error('database unavailable');
    h.query.mockResolvedValueOnce({ rows: [h.member] }).mockRejectedValueOnce(error);
    await expect(h.handler.execute(h.conn, h.payload)).rejects.toBe(error);
    expect(h.query).toHaveBeenCalledTimes(2);
    expect(h.broadcast).not.toHaveBeenCalled();
    expect(h.socketSend).not.toHaveBeenCalled();
  });

  it('превышение лимита блокирует обращение к SQL', async () => {
    const h = setup();
    h.allow.mockResolvedValueOnce(false);
    await expect(h.handler.execute(h.conn, h.payload)).rejects.toMatchObject({
      statusCode: 429, code: 'rate_limited',
    });
    expect(h.allow).toHaveBeenCalledWith('rl:msg:' + senderId, 20, 10000);
    expect(h.query).not.toHaveBeenCalled();
    expect(h.broadcast).not.toHaveBeenCalled();
    expect(h.socketSend).not.toHaveBeenCalled();
  });

  it.each([
    { roomId: 0 },
    { content: '' },
    { content: 'x'.repeat(4001) },
    { clientMsgId: 'not-a-uuid' },
  ])('невалидный входной параметр отклоняется до ограничителя и SQL (%#)', async (invalid) => {
    const h = setup();
    await expect(h.handler.execute(h.conn, { ...h.payload, ...invalid })).rejects.toMatchObject({
      name: 'ZodError',
    });
    expect(h.allow).not.toHaveBeenCalled();
    expect(h.query).not.toHaveBeenCalled();
    expect(h.broadcast).not.toHaveBeenCalled();
    expect(h.socketSend).not.toHaveBeenCalled();
  });
});
