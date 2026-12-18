import Fastify, { type FastifyInstance } from 'fastify';
import type Redis from 'ioredis';
import type { Pool } from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ServiceContainer } from '../src/container';
import { healthRoutes } from '../src/routes/health.routes';

function dependencies() {
  const query = vi.fn<(sql: string) => Promise<unknown>>().mockResolvedValue({
    rows: [{ '?column?': 1 }],
  });
  const ping = vi.fn<() => Promise<string>>().mockResolvedValue('PONG');
  // Конструктор шины создаёт подписчика, но сам запуск шины здесь не требуется.
  const subscriber = { on: vi.fn() };
  const redis = { ping, duplicate: () => subscriber } as unknown as Redis;
  const pool = { query } as unknown as Pool;
  return { query, ping, pool, redis };
}

async function makeApp(deps: ReturnType<typeof dependencies>, instanceId = 'health-test') {
  const app = Fastify({ logger: false });
  // Настоящий контейнер, маршрут и сервис присутствия, заглушки только внешних ресурсов.
  app.decorate('container', new ServiceContainer(deps.pool, deps.redis, instanceId, vi.fn()));
  await app.register(healthRoutes);
  await app.ready();
  return app;
}

describe('GET /health: контракт проверки PostgreSQL и Redis', () => {
  let app: FastifyInstance;
  let deps: ReturnType<typeof dependencies>;

  beforeEach(async () => {
    deps = dependencies();
    app = await makeApp(deps);
  });

  afterEach(async () => {
    await app.close();
  });

  it('при доступных ресурсах возвращает 200 и имя инстанса без авторизации', async () => {
    const response = await app.inject({ method: 'GET', url: '/health' });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'ok', instance: 'health-test' });
    expect(deps.query).toHaveBeenCalledTimes(1);
    expect(deps.query).toHaveBeenCalledWith('SELECT 1');
    expect(deps.ping).toHaveBeenCalledTimes(1);
    expect(deps.ping).toHaveBeenCalledWith();
    expect(deps.query.mock.invocationCallOrder[0]).toBeLessThan(deps.ping.mock.invocationCallOrder[0]);
  });

  it('при отказе PostgreSQL возвращает 503 и не обращается к Redis', async () => {
    deps.query.mockRejectedValueOnce(new Error('private database connection failure'));
    const response = await app.inject({ method: 'GET', url: '/health' });

    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ status: 'unavailable' });
    expect(response.body).not.toContain('private database connection failure');
    expect(deps.query).toHaveBeenCalledTimes(1);
    expect(deps.query).toHaveBeenCalledWith('SELECT 1');
    expect(deps.ping).not.toHaveBeenCalled();
  });

  it('при отказе Redis возвращает 503 после успешного SQL-запроса', async () => {
    deps.ping.mockRejectedValueOnce(new Error('private redis connection failure'));
    const response = await app.inject({ method: 'GET', url: '/health' });

    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ status: 'unavailable' });
    expect(response.body).not.toContain('private redis connection failure');
    expect(deps.query).toHaveBeenCalledTimes(1);
    expect(deps.ping).toHaveBeenCalledTimes(1);
    expect(deps.query.mock.invocationCallOrder[0]).toBeLessThan(deps.ping.mock.invocationCallOrder[0]);
  });

  it('дожидается результата SQL перед проверкой Redis', async () => {
    let started!: () => void;
    let release!: () => void;
    const began = new Promise<void>((resolve) => { started = resolve; });
    const waiting = new Promise<void>((resolve) => { release = resolve; });

    deps.query.mockImplementationOnce(async () => {
      started();
      await waiting;
      return { rows: [{ '?column?': 1 }] };
    });
    const pending = Promise.resolve(app.inject({ method: 'GET', url: '/health' }));
    try {
      await began;
      expect(deps.query).toHaveBeenCalledTimes(1);
      expect(deps.ping).not.toHaveBeenCalled();
    } finally {
      release();
      await pending;
    }
    const response = await pending;
    expect(response.statusCode).toBe(200);
    expect(deps.ping).toHaveBeenCalledTimes(1);
  });

  it('не кэширует успешную проверку и выполняет обе операции для каждого запроса', async () => {
    const first = await app.inject({ method: 'GET', url: '/health' });
    const second = await app.inject({ method: 'GET', url: '/health' });

    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    expect(deps.query).toHaveBeenCalledTimes(2);
    expect(deps.query).toHaveBeenNthCalledWith(1, 'SELECT 1');
    expect(deps.query).toHaveBeenNthCalledWith(2, 'SELECT 1');
    expect(deps.ping).toHaveBeenCalledTimes(2);
  });

  it('после временного отказа БД следующий запрос снова проверяет оба ресурса', async () => {
    deps.query.mockRejectedValueOnce(new Error('temporary database failure'));
    const first = await app.inject({ method: 'GET', url: '/health' });
    const second = await app.inject({ method: 'GET', url: '/health' });

    expect(first.statusCode).toBe(503);
    expect(second.statusCode).toBe(200);
    expect(second.json()).toEqual({ status: 'ok', instance: 'health-test' });
    expect(deps.query).toHaveBeenCalledTimes(2);
    expect(deps.ping).toHaveBeenCalledTimes(1);
  });

  it('после временного отказа Redis следующий запрос снова проверяет оба ресурса', async () => {
    deps.ping.mockRejectedValueOnce(new Error('temporary redis failure'));
    const first = await app.inject({ method: 'GET', url: '/health' });
    const second = await app.inject({ method: 'GET', url: '/health' });

    expect(first.statusCode).toBe(503);
    expect(second.statusCode).toBe(200);
    expect(second.json()).toEqual({ status: 'ok', instance: 'health-test' });
    expect(deps.query).toHaveBeenCalledTimes(2);
    expect(deps.ping).toHaveBeenCalledTimes(2);
  });

  it('каждый контейнер проверяет переданный ему пул, а не зависимость другого инстанса', async () => {
    const otherDeps = dependencies();
    const other = await makeApp(otherDeps, 'health-other');
    try {
      const first = await app.inject({ method: 'GET', url: '/health' });
      const second = await other.inject({ method: 'GET', url: '/health' });

      expect(first.json()).toEqual({ status: 'ok', instance: 'health-test' });
      expect(second.json()).toEqual({ status: 'ok', instance: 'health-other' });
      expect(deps.query).toHaveBeenCalledTimes(1);
      expect(otherDeps.query).toHaveBeenCalledTimes(1);
      expect(deps.query).toHaveBeenCalledWith('SELECT 1');
      expect(otherDeps.query).toHaveBeenCalledWith('SELECT 1');
      expect(deps.ping).toHaveBeenCalledTimes(1);
      expect(otherDeps.ping).toHaveBeenCalledTimes(1);
    } finally {
      await other.close();
    }
  });
});
