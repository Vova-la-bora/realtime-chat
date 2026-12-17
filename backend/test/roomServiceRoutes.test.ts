import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppError } from '../src/errors';
import { MemberInfoDto, RoomRecord, RoomSummaryDto } from '../src/models';
import { createTestApp } from './helpers';

const USER_ID = 7;
const ROOM_ID = 12;
const PEER_ID = 9;
const headers = { authorization: 'Bearer test-token' };

function room(overrides: Partial<RoomRecord> = {}): RoomRecord {
  return Object.assign(new RoomRecord(), {
    id: ROOM_ID,
    type: 'public',
    name: 'Комната',
    createdBy: USER_ID,
    ...overrides,
  });
}

function roomJson(value: RoomRecord) {
  return { id: value.id, type: value.type, name: value.name, createdBy: value.createdBy };
}

describe('HTTP-маршруты комнат: контракт с RoomService', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await createTestApp();
  });

  beforeEach(() => {
    vi.spyOn(app.container.getAuthService(), 'verifyAccessToken').mockReturnValue(USER_ID);
  });

  afterEach(() => vi.restoreAllMocks());

  afterAll(async () => {
    await app.close();
  });

  it('список комнат запрашивается один раз для авторизованного пользователя', async () => {
    const item = Object.assign(new RoomSummaryDto(), {
      id: ROOM_ID, type: 'public', title: 'Комната', role: 'owner',
    });
    const list = vi.spyOn(app.container.getRoomService(), 'listForUser').mockResolvedValue([item]);
    const response = await app.inject({ method: 'GET', url: '/api/rooms', headers });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ items: [item] });
    expect(list).toHaveBeenCalledTimes(1);
    expect(list).toHaveBeenCalledWith(USER_ID);
  });

  it('каталог передаёт поисковую строку и курсор, сохраняет пагинацию', async () => {
    const value = room();
    const list = vi.spyOn(app.container.getRoomService(), 'listPublic').mockResolvedValue({
      rooms: [value], hasMore: true, nextCursor: ROOM_ID,
    });
    const response = await app.inject({
      method: 'GET', url: '/api/rooms/public?query=%20test%20&cursor=15', headers,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      items: [roomJson(value)], hasMore: true, nextCursor: ROOM_ID,
    });
    expect(list).toHaveBeenCalledTimes(1);
    expect(list).toHaveBeenCalledWith('test', 15);
  });

  it('каталог без параметров передаёт пустой запрос и null', async () => {
    const list = vi.spyOn(app.container.getRoomService(), 'listPublic').mockResolvedValue({
      rooms: [], hasMore: false, nextCursor: null,
    });
    const response = await app.inject({ method: 'GET', url: '/api/rooms/public', headers });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ items: [], hasMore: false, nextCursor: null });
    expect(list).toHaveBeenCalledTimes(1);
    expect(list).toHaveBeenCalledWith('', null);
  });

  it('создание группы передаёт нормализованное имя и возвращает 201', async () => {
    const value = room({ type: 'private' });
    const create = vi.spyOn(app.container.getRoomService(), 'createGroup').mockResolvedValue(value);
    const response = await app.inject({
      method: 'POST', url: '/api/rooms', headers,
      payload: { name: ' Комната ', type: 'private' },
    });
    expect(response.statusCode).toBe(201);
    expect(response.json()).toEqual({ room: roomJson(value) });
    expect(create).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledWith(USER_ID, 'Комната', 'private');
  });

  it('открытие личного диалога передаёт обоих пользователей', async () => {
    const value = room({ type: 'direct', name: null, directKey: '7:9' });
    const open = vi.spyOn(app.container.getRoomService(), 'openDirect').mockResolvedValue(value);
    const response = await app.inject({
      method: 'POST', url: '/api/rooms/direct', headers, payload: { userId: PEER_ID },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ room: roomJson(value) });
    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith(USER_ID, PEER_ID);
  });

  it('вступление передаёт номер комнаты и текущего пользователя', async () => {
    const value = room();
    const join = vi.spyOn(app.container.getRoomService(), 'join').mockResolvedValue(value);
    const response = await app.inject({
      method: 'POST', url: `/api/rooms/${ROOM_ID}/join`, headers,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ room: roomJson(value) });
    expect(join).toHaveBeenCalledTimes(1);
    expect(join).toHaveBeenCalledWith(ROOM_ID, USER_ID);
  });

  it('выход передаёт нужные ID и возвращает 204 без тела', async () => {
    const leave = vi.spyOn(app.container.getRoomService(), 'leave').mockResolvedValue(undefined);
    const response = await app.inject({
      method: 'POST', url: `/api/rooms/${ROOM_ID}/leave`, headers,
    });
    expect(response.statusCode).toBe(204);
    expect(response.body).toBe('');
    expect(leave).toHaveBeenCalledTimes(1);
    expect(leave).toHaveBeenCalledWith(ROOM_ID, USER_ID);
  });

  it('приглашение передаёт комнату, приглашающего и адресата', async () => {
    const invite = vi.spyOn(app.container.getRoomService(), 'invite').mockResolvedValue(undefined);
    const response = await app.inject({
      method: 'POST', url: `/api/rooms/${ROOM_ID}/invite`, headers,
      payload: { userId: PEER_ID },
    });
    expect(response.statusCode).toBe(204);
    expect(response.body).toBe('');
    expect(invite).toHaveBeenCalledTimes(1);
    expect(invite).toHaveBeenCalledWith(ROOM_ID, USER_ID, PEER_ID);
  });

  it('участники возвращаются для запрошенной комнаты и пользователя', async () => {
    const member = Object.assign(new MemberInfoDto(), {
      userId: USER_ID, username: 'owner', role: 'owner', online: true,
    });
    const getMembers = vi.spyOn(app.container.getRoomService(), 'getMembers')
      .mockResolvedValue([member]);
    const response = await app.inject({
      method: 'GET', url: `/api/rooms/${ROOM_ID}/members`, headers,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ items: [member] });
    expect(getMembers).toHaveBeenCalledTimes(1);
    expect(getMembers).toHaveBeenCalledWith(ROOM_ID, USER_ID);
  });

  it('ошибка прав при вступлении сохраняет статус и код', async () => {
    const error = new AppError(403, 'invite_only', 'В приватную комнату можно войти только по приглашению');
    const join = vi.spyOn(app.container.getRoomService(), 'join').mockRejectedValue(error);
    const response = await app.inject({
      method: 'POST', url: `/api/rooms/${ROOM_ID}/join`, headers,
    });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toEqual({ error: { code: error.code, message: error.message } });
    expect(join).toHaveBeenCalledTimes(1);
    expect(join).toHaveBeenCalledWith(ROOM_ID, USER_ID);
  });

  it('ошибка отсутствующей комнаты сохраняет статус и код', async () => {
    const error = new AppError(404, 'room_not_found', 'Комната не найдена');
    const getMembers = vi.spyOn(app.container.getRoomService(), 'getMembers')
      .mockRejectedValue(error);
    const response = await app.inject({
      method: 'GET', url: `/api/rooms/${ROOM_ID}/members`, headers,
    });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: { code: error.code, message: error.message } });
    expect(getMembers).toHaveBeenCalledTimes(1);
  });

  it('несуществующий адресат приглашения возвращает исходную ошибку', async () => {
    const error = new AppError(404, 'user_not_found', 'Пользователь не найден');
    const invite = vi.spyOn(app.container.getRoomService(), 'invite').mockRejectedValue(error);
    const response = await app.inject({
      method: 'POST', url: `/api/rooms/${ROOM_ID}/invite`, headers,
      payload: { userId: PEER_ID },
    });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: { code: error.code, message: error.message } });
    expect(invite).toHaveBeenCalledTimes(1);
  });

  it('некорректный тип группы отклоняется до обращения к сервису', async () => {
    const create = vi.spyOn(app.container.getRoomService(), 'createGroup');
    const response = await app.inject({
      method: 'POST', url: '/api/rooms', headers, payload: { name: 'Комната', type: 'direct' },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe('validation_error');
    expect(create).not.toHaveBeenCalled();
  });

  it('некорректный номер комнаты отклоняется до обращения к сервису', async () => {
    const leave = vi.spyOn(app.container.getRoomService(), 'leave');
    const response = await app.inject({ method: 'POST', url: '/api/rooms/0/leave', headers });
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe('validation_error');
    expect(leave).not.toHaveBeenCalled();
  });

  it('некорректный ID собеседника отклоняется до открытия диалога', async () => {
    const open = vi.spyOn(app.container.getRoomService(), 'openDirect');
    const response = await app.inject({
      method: 'POST', url: '/api/rooms/direct', headers, payload: { userId: 0 },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe('validation_error');
    expect(open).not.toHaveBeenCalled();
  });

  it('запрос без токена не обращается к сервису комнат', async () => {
    const list = vi.spyOn(app.container.getRoomService(), 'listForUser');
    const response = await app.inject({ method: 'GET', url: '/api/rooms' });
    expect(response.statusCode).toBe(401);
    expect(response.json().error.code).toBe('unauthorized');
    expect(list).not.toHaveBeenCalled();
  });
});
