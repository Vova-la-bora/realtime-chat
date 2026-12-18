import type { FastifyInstance } from 'fastify';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ZodError } from 'zod';
import { UserRecord } from '../src/models';
import { usersRoutes } from '../src/routes/users.routes';

interface RequestData {
  userId: number;
  body?: unknown;
  query?: unknown;
}

type Handler = (request: RequestData) => Promise<unknown>;
type ProfileFields = { displayName?: string; avatarUrl?: string | null };

const USER_ID = 7;

function makeUser(overrides: Partial<UserRecord> = {}): UserRecord {
  return Object.assign(new UserRecord(), {
    id: USER_ID,
    username: 'bob',
    email: 'bob@example.com',
    passwordHash: 'secret-hash',
    displayName: 'Боб',
    avatarUrl: 'https://example.com/bob.png',
    lastSeenAt: new Date('2026-02-01T12:00:00Z'),
    createdAt: new Date('2026-01-01T00:00:00Z'),
    ...overrides,
  });
}

function createRepository() {
  return {
    findById: vi.fn<(id: number) => Promise<UserRecord | null>>(),
    updateProfile: vi.fn<(id: number, fields: ProfileFields) => Promise<UserRecord | null>>(),
    search: vi.fn<(query: string, excludeId: number, limit: number) => Promise<UserRecord[]>>(),
  };
}

describe('Маршруты профиля: модульные тесты с мок-объектами', () => {
  let repository: ReturnType<typeof createRepository>;
  let handlers: Map<string, Handler>;

  beforeEach(async () => {
    repository = createRepository();
    handlers = new Map<string, Handler>();
    // Вместо HTTP-сервера сохраняем только переданные ему обработчики.
    const app = {
      container: { getUserRepository: () => repository },
      get: (url: string, handler: Handler) => handlers.set(`GET ${url}`, handler),
      patch: (url: string, handler: Handler) => handlers.set(`PATCH ${url}`, handler),
    };
    await usersRoutes(app as unknown as FastifyInstance);
  });

  async function invoke(route: string, request: RequestData): Promise<unknown> {
    const handler = handlers.get(route);
    if (!handler) {
      throw new Error(`Обработчик не зарегистрирован: ${route}`);
    }
    return handler(request);
  }

  it('GET me возвращает ровно семь публичных полей и запрашивает нужного пользователя', async () => {
    const user = makeUser();
    repository.findById.mockResolvedValue(user);

    expect(await invoke('GET /api/users/me', { userId: USER_ID })).toEqual({
      user: {
        id: USER_ID,
        username: 'bob',
        email: 'bob@example.com',
        displayName: 'Боб',
        avatarUrl: 'https://example.com/bob.png',
        lastSeenAt: new Date('2026-02-01T12:00:00Z'),
        createdAt: new Date('2026-01-01T00:00:00Z'),
      },
    });
    expect(repository.findById).toHaveBeenCalledTimes(1);
    expect(repository.findById).toHaveBeenCalledWith(USER_ID);
  });

  it('GET me сохраняет null в необязательных полях', async () => {
    repository.findById.mockResolvedValue(makeUser({
      displayName: null,
      avatarUrl: null,
      lastSeenAt: null,
    }));
    expect(await invoke('GET /api/users/me', { userId: USER_ID })).toMatchObject({
      user: { displayName: null, avatarUrl: null, lastSeenAt: null },
    });
  });

  it('GET me не читает хеш пароля и не возвращает внутренние поля', async () => {
    const readHash = vi.fn(() => 'secret-hash');
    const user = Object.assign(makeUser(), { internalNote: 'private' });
    Object.defineProperty(user, 'passwordHash', { get: readHash });
    repository.findById.mockResolvedValue(user);

    const result = await invoke('GET /api/users/me', { userId: USER_ID });
    expect(readHash).not.toHaveBeenCalled();
    expect(result).not.toHaveProperty('user.passwordHash');
    expect(result).not.toHaveProperty('user.internalNote');
  });

  it('GET me возвращает user_not_found, если записи нет', async () => {
    repository.findById.mockResolvedValue(null);
    await expect(invoke('GET /api/users/me', { userId: USER_ID })).rejects.toMatchObject({
      statusCode: 404,
      code: 'user_not_found',
    });
    expect(repository.findById).toHaveBeenCalledTimes(1);
  });

  it('PATCH me принимает имя максимальной длины и возвращает обновлённый публичный профиль', async () => {
    const body = { displayName: 'x'.repeat(50), avatarUrl: 'https://example.com/new.png' };
    repository.updateProfile.mockResolvedValue(makeUser(body));

    expect(await invoke('PATCH /api/users/me', { userId: USER_ID, body })).toEqual({
      user: {
        id: USER_ID,
        username: 'bob',
        email: 'bob@example.com',
        ...body,
        lastSeenAt: new Date('2026-02-01T12:00:00Z'),
        createdAt: new Date('2026-01-01T00:00:00Z'),
      },
    });
    expect(repository.updateProfile).toHaveBeenCalledTimes(1);
    expect(repository.updateProfile).toHaveBeenCalledWith(USER_ID, body);
  });

  it('PATCH me позволяет очистить аватар через null', async () => {
    const body = { avatarUrl: null };
    repository.updateProfile.mockResolvedValue(makeUser(body));
    expect(await invoke('PATCH /api/users/me', { userId: USER_ID, body })).toMatchObject({
      user: { avatarUrl: null },
    });
    expect(repository.updateProfile).toHaveBeenCalledWith(USER_ID, body);
  });

  it('PATCH me с пустым телом сохраняет текущий профиль', async () => {
    repository.updateProfile.mockResolvedValue(makeUser());
    expect(await invoke('PATCH /api/users/me', { userId: USER_ID, body: {} })).toMatchObject({
      user: { id: USER_ID, displayName: 'Боб' },
    });
    expect(repository.updateProfile).toHaveBeenCalledTimes(1);
    expect(repository.updateProfile).toHaveBeenCalledWith(USER_ID, {});
  });

  it.each([
    { displayName: '' },
    { displayName: 'x'.repeat(51) },
    { avatarUrl: 'not-a-url' },
  ])('PATCH me отклоняет некорректные данные %j до вызова репозитория', async (body) => {
    await expect(invoke('PATCH /api/users/me', { userId: USER_ID, body })).rejects.toBeInstanceOf(
      ZodError,
    );
    expect(repository.updateProfile).not.toHaveBeenCalled();
  });

  it('PATCH me возвращает user_not_found, если обновлять нечего', async () => {
    repository.updateProfile.mockResolvedValue(null);
    await expect(
      invoke('PATCH /api/users/me', { userId: USER_ID, body: { displayName: 'B' } }),
    ).rejects.toMatchObject({ statusCode: 404, code: 'user_not_found' });
    expect(repository.updateProfile).toHaveBeenCalledTimes(1);
  });

  it('поиск сохраняет ограниченный формат: не раскрывает email или хеш пароля', async () => {
    const peer = makeUser({ id: 8 });
    repository.search.mockResolvedValue([peer]);

    expect(await invoke('GET /api/users', { userId: USER_ID, query: { query: ' bob ' } })).toEqual({
      items: [{
        id: 8,
        username: peer.username,
        displayName: peer.displayName,
        avatarUrl: peer.avatarUrl,
        lastSeenAt: peer.lastSeenAt,
      }],
    });
    expect(repository.search).toHaveBeenCalledTimes(1);
    expect(repository.search).toHaveBeenCalledWith('bob', USER_ID, 20);
  });

  it('поиск с отсутствующими результатами возвращает пустой список', async () => {
    repository.search.mockResolvedValue([]);
    expect(await invoke('GET /api/users', { userId: USER_ID, query: { query: 'none' } })).toEqual({
      items: [],
    });
    expect(repository.search).toHaveBeenCalledTimes(1);
  });
});
