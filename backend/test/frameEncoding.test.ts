import type WebSocket from 'ws';
import { describe, expect, it, vi } from 'vitest';
import { AppError } from '../src/errors';
import type { MessageJson, MessageService } from '../src/services/messageService';
import type { ChatGateway } from '../src/ws/chatGateway';
import { ChatConnection } from '../src/ws/connection';
import { SendMessageEvent } from '../src/ws/events';
import { SendMessageHandler } from '../src/ws/handlers';
import { FrameEncoder } from '../src/ws/protocol';

describe('FrameEncoder: модульные тесты сериализации исходящих кадров', () => {
  it('пустой pong имеет фиксированный формат конверта', () => {
    expect(FrameEncoder.encode('pong', {})).toBe('{"type":"pong","payload":{}}');
  });

  it('сохраняет тип события и вложенные данные', () => {
    expect(JSON.parse(FrameEncoder.encode('new_message', {
      message: { id: 12, content: 'Привет' },
      reactions: [],
    }))).toEqual({
      type: 'new_message',
      payload: { message: { id: 12, content: 'Привет' }, reactions: [] },
    });
  });

  it('корректно кодирует кавычки, обратные слеши, переносы строк и Unicode', () => {
    const content = 'Привет "мир"\\\n🙂';
    const encoded = FrameEncoder.encode('new_message', { content });
    expect(JSON.parse(encoded)).toEqual({ type: 'new_message', payload: { content } });
  });

  it('сохраняет null и не подменяет его пустым объектом', () => {
    expect(FrameEncoder.encode('example', null)).toBe('{"type":"example","payload":null}');
  });

  it('сохраняет пустые строки, false и нулевые значения', () => {
    expect(JSON.parse(FrameEncoder.encode('example', {
      text: '', flag: false, count: 0,
    }))).toEqual({ type: 'example', payload: { text: '', flag: false, count: 0 } });
  });

  it('не включает undefined и сохраняет остальные поля ошибки', () => {
    expect(JSON.parse(FrameEncoder.encode('error', {
      code: 'validation_error', message: 'Ошибка', refTo: undefined,
    }))).toEqual({
      type: 'error',
      payload: { code: 'validation_error', message: 'Ошибка' },
    });
  });

  it('даты в сообщении сериализуются в ISO, null остаётся null', () => {
    expect(JSON.parse(FrameEncoder.encode('message_ack', {
      createdAt: new Date('2026-01-01T00:00:00Z'), editedAt: null,
    }))).toEqual({
      type: 'message_ack',
      payload: { createdAt: '2026-01-01T00:00:00.000Z', editedAt: null },
    });
  });

  it('не меняет переданный объект и повторные вызовы дают одинаковую строку', () => {
    const payload = Object.freeze({ id: Number.MAX_SAFE_INTEGER, content: 'text' });
    const first = FrameEncoder.encode('example', payload);
    expect(FrameEncoder.encode('example', payload)).toBe(first);
    expect(JSON.parse(first).payload).toEqual({ id: Number.MAX_SAFE_INTEGER, content: 'text' });
    expect(payload).toEqual({ id: Number.MAX_SAFE_INTEGER, content: 'text' });
  });

  it('циклическую структуру нельзя сериализовать: выбрасывается TypeError', () => {
    const payload: { self?: unknown } = {};
    payload.self = payload;
    expect(() => FrameEncoder.encode('example', payload)).toThrow(TypeError);
  });
});

const CLIENT_MSG_ID = '123e4567-e89b-42d3-a456-426614174000';

function setup() {
  const message: MessageJson = {
    id: 12,
    roomId: 7,
    senderId: 3,
    clientMsgId: CLIENT_MSG_ID,
    content: 'Привет 🙂',
    createdAt: new Date('2026-01-01T00:00:00Z'),
    editedAt: null,
    deleted: false,
    reactions: [],
  };
  const allow = vi.fn<(key: string, limit: number, windowMs: number) => Promise<boolean>>()
    .mockResolvedValue(true);
  const persist = vi.fn<MessageService['send']>().mockResolvedValue({ message, duplicate: false });
  const broadcast = vi.fn<ChatGateway['broadcast']>();
  const socketSend = vi.fn<(data: string) => void>();
  const warn = vi.fn();
  const gateway = {
    container: {
      getRateLimiter: () => ({ allow }),
      getMessageService: () => ({ send: persist }),
    },
    broadcast,
    log: { warn },
  };
  const socket = { send: socketSend } as unknown as WebSocket;
  const conn = new ChatConnection('connection-1', socket, message.senderId);
  const handler = new SendMessageHandler(gateway as unknown as ChatGateway);
  const event = new SendMessageEvent(message.roomId, message.content, CLIENT_MSG_ID);
  return { message, allow, persist, broadcast, socketSend, warn, conn, handler, event };
}

describe('SendMessageHandler: подтверждение отправки с мок-объектами', () => {
  it('новое сообщение сохраняется, рассылается и подтверждается ровно один раз', async () => {
    const { message, allow, persist, broadcast, socketSend, conn, handler, event } = setup();
    await handler.handle(conn, event);

    expect(allow).toHaveBeenCalledTimes(1);
    expect(allow).toHaveBeenCalledWith('rl:msg:3', 20, 10000);
    expect(persist).toHaveBeenCalledTimes(1);
    expect(persist).toHaveBeenCalledWith({
      roomId: 7, senderId: 3, content: message.content, clientMsgId: CLIENT_MSG_ID,
    });
    expect(broadcast).toHaveBeenCalledTimes(1);
    expect(broadcast).toHaveBeenCalledWith(7, conn, 'new_message', { message });
    expect(socketSend).toHaveBeenCalledTimes(1);
    expect(JSON.parse(socketSend.mock.calls[0][0])).toEqual({
      type: 'message_ack',
      payload: {
        clientMsgId: CLIENT_MSG_ID,
        message: { ...message, createdAt: '2026-01-01T00:00:00.000Z' },
      },
    });
    expect(socketSend.mock.calls[0][0]).toBe(
      JSON.stringify({ type: 'message_ack', payload: { clientMsgId: CLIENT_MSG_ID, message } }),
    );
  });

  it('повторная отправка получает тот же ack без повторной рассылки', async () => {
    const { message, persist, broadcast, socketSend, conn, handler, event } = setup();
    persist.mockResolvedValue({ message, duplicate: true });
    await handler.handle(conn, event);

    expect(persist).toHaveBeenCalledTimes(1);
    expect(broadcast).not.toHaveBeenCalled();
    expect(socketSend).toHaveBeenCalledTimes(1);
    expect(JSON.parse(socketSend.mock.calls[0][0])).toEqual({
      type: 'message_ack',
      payload: {
        clientMsgId: CLIENT_MSG_ID,
        message: { ...message, createdAt: '2026-01-01T00:00:00.000Z' },
      },
    });
  });

  it('при превышении лимита нет сохранения, рассылки и подтверждения', async () => {
    const { allow, persist, broadcast, socketSend, conn, handler, event } = setup();
    allow.mockResolvedValue(false);
    await expect(handler.handle(conn, event)).rejects.toMatchObject({
      statusCode: 429,
      code: 'rate_limited',
    });
    expect(allow).toHaveBeenCalledTimes(1);
    expect(persist).not.toHaveBeenCalled();
    expect(broadcast).not.toHaveBeenCalled();
    expect(socketSend).not.toHaveBeenCalled();
  });

  it('ошибка сохранения не превращается в успешный ack', async () => {
    const { persist, broadcast, socketSend, conn, handler, event } = setup();
    const error = new AppError(403, 'not_a_member', 'Вы не участник этой комнаты');
    persist.mockRejectedValue(error);
    await expect(handler.handle(conn, event)).rejects.toBe(error);
    expect(persist).toHaveBeenCalledTimes(1);
    expect(broadcast).not.toHaveBeenCalled();
    expect(socketSend).not.toHaveBeenCalled();
  });

  it('если ограничитель временно недоступен, предупреждение не блокирует ack', async () => {
    const { allow, persist, broadcast, socketSend, warn, conn, handler, event } = setup();
    const error = new Error('Redis unavailable');
    allow.mockRejectedValue(error);
    await handler.handle(conn, event);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith({ err: error }, 'Ограничитель частоты недоступен');
    expect(persist).toHaveBeenCalledTimes(1);
    expect(broadcast).toHaveBeenCalledTimes(1);
    expect(socketSend).toHaveBeenCalledTimes(1);
    expect(JSON.parse(socketSend.mock.calls[0][0]).type).toBe('message_ack');
  });
});
