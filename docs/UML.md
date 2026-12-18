# UML-диаграммы бэкенда

Диаграммы нарисованы в формате Mermaid: GitHub показывает их прямо на странице. Они описывают бэкенд (`backend/src`) и показывают, из каких классов он состоит и как они связаны. Общая схема системы (браузер, Nginx, два инстанса, Redis, PostgreSQL) приведена в [README](../README.md#архитектура).

Обозначения: `<|--` наследование, `*--` композиция (один объект создаёт и хранит другой), `-->` ассоциация (класс держит ссылку на другой и вызывает его), `..>` зависимость (класс только пользуется другим).

## 1. Слои: маршруты, сервисы, репозитории

Маршруты Fastify получают зависимости из `ServiceContainer`. Сервисы выполняют бизнес-логику, репозитории выполняют SQL в PostgreSQL. HTTP-маршруты комнат используют `RoomService` напрямую; маршруты профиля и поиска пользователей вызывают `UserRepository` напрямую, так как отдельного поведения между ними нет. Маршрут `/health` проверяет PostgreSQL через `ServiceContainer.checkDatabase()`, не обращаясь к внутренним объектам сервиса комнат.

```mermaid
classDiagram
    direction TB

    class Routes {
        <<module>>
    }
    note for Routes "auth, users, rooms, health: HTTP-маршруты Fastify"

    class ServiceContainer {
        +checkDatabase()
        +getAuthService()
        +getRoomService()
        +getUserRepository()
        +getMessageService()
        +getPresence()
        +getBus()
        +getRateLimiter()
        +getSubscriptions()
    }

    class PgPool {
        <<external>>
        +query(sql)
    }

    class AuthService {
        +register(username, email, password)
        +login(email, password)
        +refresh(rawToken)
        +logout(rawToken)
        +verifyAccessToken(token)
    }
    class RoomService {
        +createGroup(userId, name, type)
        +openDirect(userId, peerId)
        +join(roomId, userId)
        +leave(roomId, userId)
        +invite(roomId, inviterId, targetUserId)
        +listForUser(userId)
        +listPublic(query, cursor)
        +getMembers(roomId, requesterId)
    }
    class MessageService {
        +send(params: SendMessageParams)
        +edit(messageId, userId, content)
        +remove(messageId, userId)
        +markRead(roomId, userId, messageId)
        +getHistory(roomId, userId, beforeId, limit)
        +search(roomId, userId, query)
        +toggleReaction(messageId, userId, emoji)
    }
    class PresenceService {
        +connected(userId, connId)
        +disconnected(userId, connId)
        +onlineMap(userIds)
        +isOnline(userId)
    }
    class RateLimiter {
        +allow(key, limit, windowMs)
    }
    class RoomBus {
        +publishRoom(roomId, type, payload, options)
        +publishMembership(kind, roomId, userId)
        +subscribeRoom(roomId)
    }
    class RoomSubscriptions {
        +subscribe(roomId, conn)
        +subscribeUser(roomId, userId)
        +connectionsOf(roomId)
    }

    class BaseRepository~T~ {
        <<abstract>>
        +findAll(limit)
        +count()
        +mapRow(row)
    }
    class UserRepository {
        +findById(id)
        +getUserByMail(email)
        +findByUsername(username)
        +create(username, email, hash, displayName)
        +updateProfile(id, fields)
        +search(query, excludeId, limit)
    }
    class RoomRepository {
        +findById(id)
        +createGroup(type, name, createdBy)
        +createDirect(userId, peerId)
        +addMember(roomId, userId, role)
        +getMember(roomId, userId)
        +listPublic(query, cursor, limit)
        +listForUser(userId)
        +markRead(roomId, userId, messageId)
    }
    class SendMessageParams {
        <<interface>>
        roomId
        senderId
        content
        clientMsgId
    }
    class MessageRepository {
        +insertIdempotent(params: SendMessageParams)
        +history(roomId, beforeId, limit)
        +search(roomId, query, beforeId, limit)
        +updateContent(id, content)
        +softDelete(id)
    }
    class ReactionRepository {
        +toggle(messageId, userId, emoji)
        +listForMessages(messageIds)
    }
    class TokenRepository {
        +save(userId, tokenHash, expiresAt)
        +findActive(tokenHash)
        +revoke(id)
        +revokeByHash(tokenHash)
    }

    Routes ..> ServiceContainer : app.container
    Routes ..> UserRepository : профиль и поиск

    ServiceContainer --> PgPool : checkDatabase()
    ServiceContainer *-- AuthService
    ServiceContainer *-- RoomService
    ServiceContainer *-- UserRepository
    ServiceContainer *-- MessageService
    ServiceContainer *-- PresenceService
    ServiceContainer *-- RateLimiter
    ServiceContainer *-- RoomBus
    ServiceContainer *-- RoomSubscriptions

    AuthService --> UserRepository
    AuthService --> TokenRepository
    RoomService --> RoomRepository
    RoomService --> UserRepository
    RoomService --> PresenceService
    RoomService --> RoomSubscriptions
    MessageService --> MessageRepository
    MessageService ..> SendMessageParams : передаёт
    MessageRepository ..> SendMessageParams : читает
    MessageService --> RoomRepository
    MessageService --> ReactionRepository
    PresenceService --> UserRepository
    PresenceService --> RoomRepository

    BaseRepository <|-- UserRepository
    BaseRepository <|-- RoomRepository
```

## 2. Правила комнат и заголовки комнат по типам

Для трёх типов комнат (публичная, приватная, личный диалог) есть две отдельные иерархии: правила (кто может войти, пригласить, выйти) и заголовок в списке комнат. Нужный класс выбирают фабричные функции `createRoomPolicy(type)` и `createRoomPresenter(type)`.

```mermaid
classDiagram
    direction LR

    class RoomService
    class RoomPolicy {
        <<abstract>>
        +canSelfJoin()
        +canInvite(role)
        +canLeave()
    }
    class PublicRoomPolicy
    class PrivateRoomPolicy
    class DirectRoomPolicy

    class RoomPresenter {
        <<abstract>>
        +title(row, peer)
    }
    class PublicRoomPresenter
    class PrivateRoomPresenter
    class DirectRoomPresenter

    RoomPolicy <|-- PublicRoomPolicy
    RoomPolicy <|-- PrivateRoomPolicy
    RoomPolicy <|-- DirectRoomPolicy

    RoomPresenter <|-- PublicRoomPresenter
    RoomPresenter <|-- PrivateRoomPresenter
    RoomPresenter <|-- DirectRoomPresenter

    RoomService ..> RoomPolicy : createRoomPolicy(type)
    RoomService ..> RoomPresenter : createRoomPresenter(type)
```

## 3. WebSocket: шлюз, подключения и обработчики событий

`ChatGateway` принимает кадры от клиентов, разбирает конверт `{ type, payload }` и передаёт событие нужному обработчику. Шлюз выбирает обработчик из реестра по типу события. Общий метод `ChatEventHandler.execute` вызывает `parse` и `handle` нужного класса-наследника, а ошибки преобразует шлюз. Рассылку подключениям комнаты и по шине между инстансами выполняет шлюз. Локальная доставка и публикация в Redis используют общий объект параметров `RoomDeliveryOptions`; формат сообщения `BusMessage` в Redis остаётся прежним. Шлюз и обработчик подтверждения отправки используют общий статический метод `FrameEncoder.encode` для сериализации исходящих кадров.

```mermaid
classDiagram
    direction TB

    class ChatGateway {
        +attach(server)
        +processFrame(conn, raw)
        -handlers
        -dispatch(conn, type, payload)
        -deliverLocal(roomId, type, payload, options)
        +broadcast(roomId, except, type, payload)
        +broadcastToOthers(roomId, userId, type, payload)
        +sendFrame(conn, type, payload)
        +shutdown()
    }
    class ChatConnection {
        id
        userId
        rooms
        +getSession()
    }
    class ChatSession {
        +getSocket()
    }
    class RoomSubscriptions {
        +subscribe(roomId, conn)
        +unsubscribe(roomId, conn)
        +connectionsOf(roomId)
    }
    class ServiceContainer
    class RoomBus {
        +publishRoom(roomId, type, payload, options)
    }
    class RoomDeliveryOptions {
        <<interface>>
        exceptConnId
        exceptUserId
        dedupe
        eventId
    }
    class BusMessage {
        <<interface>>
        origin
        eventId
        type
        payload
    }

    class ChatEventHandler~E~ {
        <<abstract>>
        +execute(conn, payload)
        +parse(payload) E
        +handle(conn, event)
    }
    class JoinRoomHandler
    class LeaveRoomHandler
    class SendMessageHandler
    class EditMessageHandler
    class DeleteMessageHandler
    class TypingHandler
    class MarkReadHandler
    class ToggleReactionHandler
    class PingHandler
    class FrameEncoder {
        +encode(type, payload) string$
    }

    ChatGateway --> ServiceContainer
    ChatGateway --> RoomSubscriptions
    ChatGateway --> RoomBus : публикует события комнаты
    ChatGateway ..> RoomDeliveryOptions : параметры доставки
    RoomBus ..> RoomDeliveryOptions : параметры публикации
    RoomBus ..> BusMessage : конверт Redis
    RoomDeliveryOptions <|-- BusMessage : расширяет
    ChatGateway o-- ChatConnection : подключения клиентов
    ChatConnection *-- ChatSession
    RoomSubscriptions o-- ChatConnection : подписчики комнат

    ChatGateway *-- ChatEventHandler : реестр по типу события
    ChatEventHandler --> ChatGateway

    ChatEventHandler <|-- JoinRoomHandler
    ChatEventHandler <|-- LeaveRoomHandler
    ChatEventHandler <|-- SendMessageHandler
    ChatEventHandler <|-- EditMessageHandler
    ChatEventHandler <|-- DeleteMessageHandler
    ChatEventHandler <|-- TypingHandler
    ChatEventHandler <|-- MarkReadHandler
    ChatEventHandler <|-- ToggleReactionHandler
    ChatEventHandler <|-- PingHandler
    ChatGateway ..> FrameEncoder : исходящие кадры
    SendMessageHandler ..> FrameEncoder : message_ack
```

## 4. Модели данных

Записи таблиц БД (`UserRecord`, `RoomRecord`, `MemberRecord`, `MessageRecord`) и объекты, которые сервисы отдают клиентам (`RoomSummaryDto`, `MemberInfoDto`).

```mermaid
classDiagram
    direction LR

    class UserRecord {
        id
        username
        email
        passwordHash
        displayName
        avatarUrl
        lastSeenAt
        createdAt
    }
    class RoomRecord {
        id
        type
        name
        createdBy
        directKey
        createdAt
    }
    class MemberRecord {
        roomId
        userId
        role
        lastReadMessageId
        joinedAt
    }
    class MessageRecord {
        id
        roomId
        senderId
        clientMsgId
        content
        createdAt
        editedAt
        deletedAt
    }

    class RoomSummaryDto {
        id
        type
        title
        role
        unread
    }
    class PeerDto {
        id
        username
        displayName
        avatarUrl
    }
    class LastMessageDto {
        id
        senderId
        content
        createdAt
    }
    class MemberInfoDto {
        userId
        username
        role
        online
        lastSeenAt
        lastReadMessageId
    }

    UserRecord "1" --> "*" MemberRecord : состоит в комнатах
    RoomRecord "1" --> "*" MemberRecord : участники
    RoomRecord "1" --> "*" MessageRecord : сообщения
    UserRecord "1" --> "*" MessageRecord : отправитель

    RoomSummaryDto --> PeerDto : собеседник в личном диалоге
    RoomSummaryDto --> LastMessageDto : последнее сообщение
```

## 5. Последовательность: отправка сообщения

Клиент отправляет `send_message` по WebSocket на один инстанс, а получатель подключён ко второму. Сообщение сохраняется один раз, отправитель получает `message_ack`, остальные подключения комнаты на первом инстансе получают `new_message` напрямую, а на втором через Redis Pub/Sub.

```mermaid
sequenceDiagram
    autonumber
    actor A as Клиент, вкладка 1
    participant GW as ChatGateway (api1)
    participant H as SendMessageHandler
    participant RL as RateLimiter
    participant MS as MessageService
    participant MR as MessageRepository
    participant DB as PostgreSQL
    participant L as Другие подключения комнаты (api1)
    participant BUS as RoomBus
    participant R as Redis Pub/Sub
    participant GW2 as ChatGateway (api2)
    actor B as Клиент на другом инстансе

    A->>GW: send_message (roomId, content, clientMsgId)
    GW->>H: execute(conn, payload)
    Note over H: parse(payload), затем handle(conn, event)
    H->>RL: allow (не более 20 за 10 секунд)
    RL-->>H: разрешено
    Note over H,MS: SendMessageParams: roomId, senderId, content, clientMsgId
    H->>MS: send(params)
    MS->>DB: проверка членства в комнате
    MS->>MR: insertIdempotent(params)
    MR->>DB: INSERT ON CONFLICT DO NOTHING
    DB-->>MR: сохранённое сообщение или конфликт
    opt повторный clientMsgId
        MR->>DB: SELECT исходного сообщения по senderId и clientMsgId
        DB-->>MR: исходное сообщение
    end
    MR-->>MS: message и duplicate
    MS-->>H: message и признак duplicate
    alt это не повторная отправка
        H->>GW: broadcast(roomId, кроме отправителя, new_message)
        GW-->>L: new_message
        GW->>BUS: publishRoom(roomId, type, payload, options)
        BUS->>R: PUBLISH room:roomId
        R-->>GW2: событие комнаты
        GW2-->>B: new_message
    end
    H->>H: FrameEncoder.encode(message_ack, payload)
    H-->>A: message_ack (clientMsgId, message)
```

## 6. Публичное представление пользователя

Авторизация и маршруты собственного профиля используют один статический метод `UserMapper.toPublic`. Он возвращает семь публичных полей из `UserRecord` без хеша пароля. Поиск других пользователей по-прежнему формирует отдельный сокращённый ответ без email.

```mermaid
classDiagram
    direction LR
    class AuthService
    class UsersRoutes {
        <<module>>
    }
    class UserMapper {
        +toPublic(user) PublicUser$
    }
    class UserRecord
    class PublicUser {
        <<interface>>
    }
    AuthService ..> UserMapper : register / login / refresh
    UsersRoutes ..> UserMapper : GET / PATCH me
    UserMapper ..> UserRecord : читает
    UserMapper ..> PublicUser : возвращает
```
