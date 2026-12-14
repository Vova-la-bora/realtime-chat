import { UserRecord } from './models';
import { PublicUser } from './utils';

// Превращает запись пользователя из БД в публичное представление: без хеша пароля
export class UserMapper {
  static toPublic(user: UserRecord): PublicUser {
    return {
      id: user.id,
      username: user.username,
      email: user.email,
      displayName: user.displayName,
      avatarUrl: user.avatarUrl,
      lastSeenAt: user.lastSeenAt,
      createdAt: user.createdAt,
    };
  }
}
