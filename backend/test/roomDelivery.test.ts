import { EventEmitter } from 'node:events';
import type { FastifyBaseLogger } from 'fastify';
import type Redis from 'ioredis';
import WebSocket from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ServiceContainer } from '../src/container';
import { RoomBus } from '../src/pubsub/roomBus';
import { ChatGateway } from '../src/ws/chatGateway';
import { ChatConnection } from '../src/ws/connection';
import { RoomSubscriptions } from '../src/ws/roomSubscriptions';

const rooms = [7, 8];
const gateways: ChatGateway[] = [];
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function setup(instance = 'api1') {
  const subscriber = Object.assign(new EventEmitter(), {
    subscribe: vi.fn(async () => 1),
    unsubscribe: vi.fn(async () => 1),
  });
  const publish = vi.fn(async (_channel: string, _message: string) => 1);
  const redis = { duplicate: () => subscriber, publish } as unknown as Redis;
  const warn = vi.fn();
  const bus = new RoomBus(redis, instance, warn);
  const subscriptions = new RoomSubscriptions();
  const presence = {
    roomIdsOf: vi.fn(async (_userId: number) => rooms),
    buildFrame: vi.fn((userId: number, online: boolean, lastSeenAt: Date | null) => ({
      userId, online, lastSeenAt,
    })),
  };
  const container = {
    getBus: () => bus,
    getSubscriptions: () => subscriptions,
    getPresence: () => presence,
  } as unknown as ServiceContainer;
  const gateway = new ChatGateway(container, { warn } as unknown as FastifyBaseLogger);
  gateways.push(gateway);

  function connect(id: string, userId: number, roomIds = rooms) {
    const send = vi.fn<(frame: string) => void>();
    const socket = { readyState: WebSocket.OPEN, send } as unknown as WebSocket;
    const conn = new ChatConnection(id, socket, userId);
    subscriptions.addConnection(conn);
    for (const roomId of roomIds) {
      subscriptions.subscribe(roomId, conn);
    }
    return { conn, send };
  }

  return { gateway, subscriber, publish, presence, connect, warn };
}

afterEach(() => {
  for (const gateway of gateways.splice(0)) {
    gateway.wss.close();
  }
  vi.restoreAllMocks();
});

const payload = { message: { id: 21, content: 'Привет' } };
const frame = JSON.stringify({ type: 'new_message', payload });

function incoming(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    origin: 'api2',
    eventId: 'remote-event',
    type: 'new_message',
    payload,
    exceptConnId: null,
    exceptUserId: null,
    dedupe: false,
    ...overrides,
  });
}

describe('Рассылка комнат: получатели, Redis-конверт и дедупликация', () => {
  it('исключает только исходное подключение, но не другую вкладку того же пользователя', () => {
    const h = setup();
    const sender = h.connect('sender', 1);
    const otherTab = h.connect('tab', 1);
    const peer = h.connect('peer', 2);
    const outside = h.connect('outside', 3, [8]);

    h.gateway.broadcast(7, sender.conn, 'new_message', payload);

    expect(sender.send).not.toHaveBeenCalled();
    expect(otherTab.send).toHaveBeenCalledTimes(1);
    expect(otherTab.send).toHaveBeenCalledWith(frame);
    expect(peer.send).toHaveBeenCalledTimes(1);
    expect(peer.send).toHaveBeenCalledWith(frame);
    expect(outside.send).not.toHaveBeenCalled();
    expect(h.publish).toHaveBeenCalledTimes(1);
    const [channel, raw] = h.publish.mock.calls[0];
    expect(channel).toBe('room:7');
    expect(JSON.parse(raw)).toEqual({
      origin: 'api1', eventId: expect.stringMatching(uuidPattern), type: 'new_message',
      payload, exceptConnId: 'sender', exceptUserId: null, dedupe: false,
    });
  });

  it('без исключений доставляет событие всем подписчикам комнаты', () => {
    const h = setup();
    const a = h.connect('a', 1);
    const b = h.connect('b', 2);
    h.gateway.broadcast(7, null, 'new_message', payload);
    expect(a.send).toHaveBeenCalledTimes(1);
    expect(a.send).toHaveBeenCalledWith(frame);
    expect(b.send).toHaveBeenCalledTimes(1);
    expect(b.send).toHaveBeenCalledWith(frame);
    expect(JSON.parse(h.publish.mock.calls[0][1])).toMatchObject({
      exceptConnId: null, exceptUserId: null, dedupe: false,
    });
  });

  it('исключает все подключения пользователя при broadcastToOthers', () => {
    const h = setup();
    const a = h.connect('a', 1);
    const b = h.connect('b', 1);
    const c = h.connect('c', 2);
    h.gateway.broadcastToOthers(7, 1, 'new_message', payload);
    expect(a.send).not.toHaveBeenCalled();
    expect(b.send).not.toHaveBeenCalled();
    expect(c.send).toHaveBeenCalledTimes(1);
    expect(c.send).toHaveBeenCalledWith(frame);
    expect(JSON.parse(h.publish.mock.calls[0][1])).toMatchObject({
      exceptConnId: null, exceptUserId: 1, dedupe: false,
    });
  });

  it('обычные рассылки создают разные идентификаторы и не подавляют повтор', () => {
    const h = setup();
    const peer = h.connect('peer', 2);
    h.gateway.broadcast(7, null, 'new_message', payload);
    h.gateway.broadcast(7, null, 'new_message', payload);
    expect(peer.send).toHaveBeenCalledTimes(2);
    const messages = h.publish.mock.calls.map(([, raw]) => JSON.parse(raw));
    expect(messages.map((message) => message.dedupe)).toEqual([false, false]);
    expect(messages[0].eventId).toMatch(uuidPattern);
    expect(messages[1].eventId).toMatch(uuidPattern);
    expect(messages[0].eventId).not.toBe(messages[1].eventId);
  });

  it('статус использует общий eventId во всех комнатах и доставляется каждой вкладке один раз', async () => {
    const h = setup();
    const owner = h.connect('owner', 1);
    const peer = h.connect('peer', 2);
    const tab = h.connect('tab', 2);
    const otherRoom = h.connect('other', 3, [8]);
    const date = new Date('2026-01-01T00:00:00Z');
    await h.gateway.announcePresence(1, false, date);

    const data = { userId: 1, online: false, lastSeenAt: date.toISOString() };
    const expected = JSON.stringify({ type: 'presence_update', payload: data });
    expect(owner.send).not.toHaveBeenCalled();
    expect(peer.send).toHaveBeenCalledTimes(1);
    expect(peer.send).toHaveBeenCalledWith(expected);
    expect(tab.send).toHaveBeenCalledTimes(1);
    expect(tab.send).toHaveBeenCalledWith(expected);
    expect(otherRoom.send).toHaveBeenCalledTimes(1);
    expect(otherRoom.send).toHaveBeenCalledWith(expected);
    expect(h.publish.mock.calls.map(([channel]) => channel)).toEqual(['room:7', 'room:8']);
    const messages = h.publish.mock.calls.map(([, raw]) => JSON.parse(raw));
    expect(messages[0]).toEqual({
      origin: 'api1', eventId: expect.stringMatching(uuidPattern), type: 'presence_update',
      payload: data, exceptConnId: null, exceptUserId: 1, dedupe: true,
    });
    expect(messages[1]).toEqual(messages[0]);
  });

  it('следующее изменение статуса имеет новый eventId и снова доходит до подписчика', async () => {
    const h = setup();
    const peer = h.connect('peer', 2);
    await h.gateway.announcePresence(1, true, null);
    await h.gateway.announcePresence(1, false, null);
    expect(peer.send).toHaveBeenCalledTimes(2);
    const ids = h.publish.mock.calls.map(([, raw]) => JSON.parse(raw).eventId);
    expect(ids[0]).toBe(ids[1]);
    expect(ids[2]).toBe(ids[3]);
    expect(ids[0]).not.toBe(ids[2]);
  });

  it('входящий Redis-конверт исключает и подключение, и пользователя', () => {
    const h = setup();
    const a = h.connect('a', 1);
    const b = h.connect('b', 1);
    const c = h.connect('c', 2);
    const d = h.connect('d', 3);
    h.subscriber.emit('message', 'room:7', incoming({ exceptConnId: 'c', exceptUserId: 1 }));
    expect(a.send).not.toHaveBeenCalled();
    expect(b.send).not.toHaveBeenCalled();
    expect(c.send).not.toHaveBeenCalled();
    expect(d.send).toHaveBeenCalledTimes(1);
    expect(d.send).toHaveBeenCalledWith(frame);
    expect(h.publish).not.toHaveBeenCalled();
  });

  it('свои Redis-события не рассылаются второй раз', () => {
    const h = setup();
    const peer = h.connect('peer', 2);
    h.gateway.broadcast(7, null, 'new_message', payload);
    h.subscriber.emit('message', ...h.publish.mock.calls[0]);
    expect(peer.send).toHaveBeenCalledTimes(1);
    expect(peer.send).toHaveBeenCalledWith(frame);
  });

  it('чужое событие с dedupe=true через две комнаты доставляется ровно один раз каждому', () => {
    const h = setup();
    const peer = h.connect('peer', 2);
    const onlySecond = h.connect('second', 3, [8]);
    const raw = incoming({ dedupe: true });
    h.subscriber.emit('message', 'room:7', raw);
    h.subscriber.emit('message', 'room:8', raw);
    h.subscriber.emit('message', 'room:8', raw);
    expect(peer.send).toHaveBeenCalledTimes(1);
    expect(peer.send).toHaveBeenCalledWith(frame);
    expect(onlySecond.send).toHaveBeenCalledTimes(1);
    expect(onlySecond.send).toHaveBeenCalledWith(frame);
  });

  it('чужие события с dedupe=false не подавляются даже с одинаковым eventId', () => {
    const h = setup();
    const peer = h.connect('peer', 2);
    const raw = incoming();
    h.subscriber.emit('message', 'room:7', raw);
    h.subscriber.emit('message', 'room:8', raw);
    expect(peer.send).toHaveBeenCalledTimes(2);
  });

  it('после истечения окна дедупликации тот же идентификатор доставляется снова', () => {
    const h = setup();
    const peer = h.connect('peer', 2);
    const now = vi.spyOn(Date, 'now').mockReturnValue(1000);
    const raw = incoming({ dedupe: true });
    h.subscriber.emit('message', 'room:7', raw);
    now.mockReturnValue(11000);
    h.subscriber.emit('message', 'room:8', raw);
    expect(peer.send).toHaveBeenCalledTimes(1);
    expect(peer.send).toHaveBeenCalledWith(frame);
    now.mockReturnValue(11001);
    h.subscriber.emit('message', 'room:8', raw);
    expect(peer.send).toHaveBeenCalledTimes(2);
  });

  it('публикация первого инстанса доставляется на второй с исходным фильтром', () => {
    const local = setup('api1');
    const remote = setup('api2');
    const sender = local.connect('sender', 1);
    const otherTab = remote.connect('remote-tab', 1);
    const recipient = remote.connect('recipient', 2);

    local.gateway.broadcastToOthers(7, sender.conn.userId, 'new_message', payload);
    remote.subscriber.emit('message', ...local.publish.mock.calls[0]);

    expect(sender.send).not.toHaveBeenCalled();
    expect(otherTab.send).not.toHaveBeenCalled();
    expect(recipient.send).toHaveBeenCalledTimes(1);
    expect(recipient.send).toHaveBeenCalledWith(frame);
    expect(remote.publish).not.toHaveBeenCalled();
  });
});
