import { FastifyInstance } from 'fastify';
import {
  createRoomSchema,
  historyQuerySchema,
  idParamSchema,
  publicRoomsQuerySchema,
  searchMessagesQuerySchema,
  userIdBodySchema,
} from '../schemas';

function buildRoomJson(id: number, type: string, name: string | null, createdBy: number | null) {
  return { id, type, name, createdBy };
}

export async function roomsRoutes(app: FastifyInstance): Promise<void> {
  const roomService = app.container.getRoomService();

  app.get('/api/rooms', async (request) => {
    return { items: await roomService.listForUser(request.userId) };
  });

  app.get('/api/rooms/public', async (request) => {
    const q = publicRoomsQuerySchema.parse(request.query);
    const page = await roomService.listPublic(q.query ?? '', q.cursor ?? null);
    return {
      items: page.rooms.map((r) => buildRoomJson(r.id, r.type, r.name, r.createdBy)),
      hasMore: page.hasMore,
      nextCursor: page.nextCursor,
    };
  });

  app.post('/api/rooms', async (request, reply) => {
    const body = createRoomSchema.parse(request.body);
    const room = await roomService.createGroup(request.userId, body.name, body.type);
    return reply
      .status(201)
      .send({ room: buildRoomJson(room.id, room.type, room.name, room.createdBy) });
  });

  app.post('/api/rooms/direct', async (request) => {
    const body = userIdBodySchema.parse(request.body);
    const room = await roomService.openDirect(request.userId, body.userId);
    return { room: buildRoomJson(room.id, room.type, room.name, room.createdBy) };
  });

  app.post('/api/rooms/:id/join', async (request) => {
    const { id } = idParamSchema.parse(request.params);
    const room = await roomService.join(id, request.userId);
    return { room: buildRoomJson(room.id, room.type, room.name, room.createdBy) };
  });

  app.post('/api/rooms/:id/leave', async (request, reply) => {
    const { id } = idParamSchema.parse(request.params);
    await roomService.leave(id, request.userId);
    return reply.status(204).send();
  });

  app.post('/api/rooms/:id/invite', async (request, reply) => {
    const { id } = idParamSchema.parse(request.params);
    const body = userIdBodySchema.parse(request.body);
    await roomService.invite(id, request.userId, body.userId);
    return reply.status(204).send();
  });

  app.get('/api/rooms/:id/messages', async (request) => {
    const { id } = idParamSchema.parse(request.params);
    const q = historyQuerySchema.parse(request.query);
    return app.container.getMessageService().getHistory(id, request.userId, q.before_id, q.limit);
  });

  // Полнотекстовый поиск по сообщениям комнаты: ?query=текст&before_id=&limit=20
  app.get('/api/rooms/:id/search', async (request) => {
    const { id } = idParamSchema.parse(request.params);
    const q = searchMessagesQuerySchema.parse(request.query);
    return app.container
      .getMessageService()
      .search(id, request.userId, q.query, q.before_id, q.limit);
  });

  app.get('/api/rooms/:id/members', async (request) => {
    const { id } = idParamSchema.parse(request.params);
    return { items: await roomService.getMembers(id, request.userId) };
  });
}
