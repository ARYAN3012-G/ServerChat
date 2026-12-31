# ServerChat 🚀

> A full-stack real-time communication platform (servers, channels, DMs, voice/video, games)
> built with **Next.js 14**, **Express.js**, **Socket.IO**, **MongoDB** and **Redis**.

[![CI](https://github.com/ARYAN3012-G/ServerChat/actions/workflows/ci.yml/badge.svg)](https://github.com/ARYAN3012-G/ServerChat/actions/workflows/ci.yml)
![License](https://img.shields.io/badge/license-MIT-blue) ![Node](https://img.shields.io/badge/node-18%2B-green) ![Next.js](https://img.shields.io/badge/next.js-14-black) ![Socket.IO](https://img.shields.io/badge/socket.io-4.7-purple)

**Live demo:** https://server-chat-chi.vercel.app

| Highlights | |
|---|---|
| Scale tested | **1,000 concurrent users**, 38.6K message deliveries/s, **p95 33 ms** on 2 instances ([load test](loadtest/README.md)) |
| Horizontal scaling | Socket.IO **Redis adapter** + **Nginx** load balancing across API instances |
| Security | Channel-level authorization on every REST route and socket event, JWT, TOTP 2FA, OAuth, rate limits |
| Quality | 55 Jest tests (REST + Socket.IO + unit) on in-memory MongoDB; GitHub Actions workflow included |
| Codebase | 122 REST endpoints · 58 Socket.IO events · 14 MongoDB collections |

---

## ✨ Features

### 💬 Communication
- **Real-time chat**: servers, channels, DMs, group chats, threads, reactions, pins, file sharing
- **Voice & video calls**: WebRTC with screen sharing (signalling over Socket.IO, STUN/TURN)
- **Typing indicators, read receipts, presence** (online users tracked in Redis)
- **Message search** limited to channels the user can read
- **Reliable delivery**: each message has a client id; the server acknowledges it, retries are
  de-duplicated, and the UI shows sending / sent / seen, with Retry when a send fails
- **Offline catch-up**: reconnects automatically and fetches anything missed while offline
- **Unread badges and @mentions** (`@user`, `@everyone`, `@here`) per channel and per server
- **Infinite scroll and jump to message** (cursor-based paging, deep links to one message)
- **Polls** (single or multiple choice, optional closing time) with live results
- **Scheduled messages and personal reminders** ("remind me about this message")
- **Link previews** (Open Graph; fetched server-side with SSRF protection)
- **Custom server emoji**, **edit history**, drag-and-drop / paste uploads with progress
- **Browser push notifications** (Web Push, only sent when you're offline) and an
  **installable PWA** with an offline page

### 🎮 Entertainment
- **Games** (16 types, e.g. multiplayer chess validated server-side with chess.js, quiz, Connect 4)
- **Music rooms and watch parties**: synced playback with host transfer and vote-skip

### 🔒 Security
- **JWT** access and refresh tokens; JWT-authenticated Socket.IO handshake
- **Channel authorization**: only members can read or post (see [Security model](#security-model))
- **2FA (TOTP)**, **Google & GitHub OAuth**, face login (Face++ comparison)
- **Rate limiting** for logins, REST messages and socket messages
- **HMAC-verified Razorpay payments**

### 👑 Administration and support
- Admin dashboard, ban/unban with audit log, owner/admin/moderator/member roles
- **Server moderation**: role hierarchy (no one can act on an equal or higher role), kick, ban,
  timeout, slow mode, announcement channels (who may post), and a per-server **audit log**
- **Invite links** with expiry and use limits, listed and revocable by admins
- **ServerChat Pro** (Razorpay, ₹50/month), enforced on the server: 100 MB uploads, GIF avatars,
  500-character bio, profile banner and accent colour, premium and custom backgrounds, HD screen
  share, 500-member servers (Free: 100), music-queue priority, "read by" receipts, and custom emoji
  usable in any server or DM. Site admins always have Pro; lapsed plans return to Free automatically
- **Gemini support assistant** with a "talk to a human" hand-off to admins

---

## 🏗️ Architecture (HLD)

```mermaid
flowchart LR
    B[Browser<br/>Next.js 14 + Redux] -->|HTTPS REST| N[Nginx<br/>reverse proxy, ip_hash]
    B <-->|WebSocket| N
    B <-.->|WebRTC media, peer to peer| B2[Other browser]
    N --> A1[API instance 1<br/>Express + Socket.IO]
    N --> A2[API instance 2<br/>Express + Socket.IO]
    A1 <-->|pub/sub: room broadcasts| R[(Redis<br/>adapter + presence)]
    A2 <--> R
    A1 --> M[(MongoDB<br/>14 collections)]
    A2 --> M
    A1 --> X[Cloudinary · Razorpay · Gemini · Face++ · Resend]
```

- **Stateless API instances.** Any instance can serve any request: auth is a JWT and state lives
  in MongoDB and Redis. Adding instances adds capacity.
- **Real-time fan-out across instances.** With `SOCKET_ADAPTER=redis`, a broadcast to
  `channel:<id>` on one instance is published through Redis and delivered by every instance to
  its own sockets. Single-instance deployments leave it off and skip the Redis hop.
- **Nginx** terminates client traffic, routes `/` to Next.js and `/api` + `/socket.io` to the API
  pool, upgrades WebSockets, and uses `ip_hash` so the long-polling fallback stays sticky.
- **Media never touches the server.** Calls are peer-to-peer WebRTC; the server only relays the
  signalling messages (offer, answer, ICE candidates).

Production today runs the client on **Vercel** and one API instance on **Render**; the
`docker-compose.yml` stack runs the full multi-instance topology locally.

---

## 🔍 Detailed design (LLD)

### Sending a channel message

```mermaid
sequenceDiagram
    participant C as Client
    participant S as Socket.IO handler
    participant A as channelAccess (30 s cache)
    participant DB as MongoDB
    participant R as Redis adapter
    C->>S: message:send {channelId, content}
    S->>S: token bucket (10 burst, 5/s per socket)
    S->>A: can(user, channel, write)?
    A-->>S: yes (cached) / no -> chat:error
    S->>DB: insert message, populate sender, update channel.lastMessage
    S->>R: emit to room channel:<id>
    R-->>C: message:new to every member on every instance
```

### Security model

| Channel type | Read | Write |
|---|---|---|
| DM / group DM | members only | members only |
| Server channel | server members; anyone for a non-private channel of a **public** server | server members |
| Standalone channel | members; anyone unless private | members |
| Site admin | all | all |

One function, `server/utils/channelAccess.js`, applies these rules for **both** REST routes
(`middleware/channelAccess.js`) and socket events (`channel:join`, `message:send`, typing, read
receipts, reactions, pins, voice join). Decisions are cached per user and channel for 30 seconds,
so a busy channel costs no extra database reads per message; the trade-off is that a removed
member can keep access for up to 30 s (`invalidateChannelAccess` clears it at once).

### Rate limits

| Scope | Limit | Where |
|---|---|---|
| Login, register, 2FA, password reset, face login | 10 per 15 min per IP | `middleware/rateLimiter.js` |
| REST message post / edit / react | 5 per second per IP | `middleware/rateLimiter.js` |
| Socket message send / edit / react / pin | burst 10, then 5 per second per connection | `utils/socketRateLimit.js` |

### Data model (MongoDB, 14 collections)

| Model | Purpose |
|-------|---------|
| **User** | Auth, profile, 2FA, OAuth, friends, subscription |
| **Server** | Members and roles, channels, invites, public/private |
| **Channel** | Text/voice/video channels and DMs, members, pins |
| **Message** | Text, media, threads, reactions, read receipts; indexed on `(channel, createdAt)` |
| **GameSession**, **MusicSession**, **CallSession** | Real-time session state |
| **FriendRequest**, **JoinRequest** | Request lifecycles |
| **Subscription**, **Payment** | Billing |
| **SupportTicket** | AI support chat and human hand-off |
| **ActivityLog**, **AdminLog** | Audit trails |

Full field-level documentation: [server/models/DATABASE_DOCS.md](server/models/DATABASE_DOCS.md).

---

## 📈 Performance

Load test of the real message path (auth, access check, MongoDB write, room broadcast),
1,000 concurrent users, 30 s per run, on one laptop (i7-13700H). Details and how to rerun:
[loadtest/README.md](loadtest/README.md).

| API instances | Messages/s | Deliveries/s | Delivered | p50 | p95 | p99 |
|---|---|---|---|---|---|---|
| 1 | 20 | 16.4K | 100% | 25 ms | 52 ms | 421 ms |
| 1 | 40 | 38.2K | 100% | 591 ms | 807 ms | 866 ms |
| **2** | **40** | **38.6K** | **100%** | **23 ms** | **33 ms** | **41 ms** |

One instance saturates around 38K deliveries/s; a second instance behind the Redis adapter
restores p95 latency to 33 ms at the same load.

---

## ✅ Tests

```bash
cd server && npm test
```

Jest with an in-memory MongoDB (`mongodb-memory-server`), the real Express app and a real
Socket.IO server on a random port. The suite covers:

- **Auth**: register, login, wrong password, token-protected routes
- **Authorization**: DM privacy, non-members blocked from reading, posting, joining (eavesdropping)
  and pinning; read-only access to public servers; search and threads scoped to readable channels
- **Real-time**: delivery to channel members and to DM participants only
- **Rate limiting**: REST 429s and the socket token bucket
- **Health check**
- **Chat features**: acknowledged sends and duplicate retries, slow mode, timeouts, bans (with
  room eviction), role hierarchy, announcement channels, unread and mention counts (no leaks to
  non-readers), cursor paging, edit history, polls, the scheduler (each item sent exactly once),
  link-preview SSRF guards, custom emoji, invites, push

55 tests in 6 suites. A browser test (Puppeteer, two users) was also run against a local
build: unread and mention badges, seen receipts, live polls, link previews, custom emoji,
edit history, jump to message, scheduled messages, reminders, announcement lock, timeout,
admin tabs, and offline catch-up all passed (18/18).

CI (`.github/workflows/ci.yml`) runs the server tests and a production build of the client on
every push and pull request.

---

## 🚀 Getting started

### Prerequisites
- Node.js 18+
- MongoDB (local or Atlas)
- Redis (optional for one instance; required for `SOCKET_ADAPTER=redis`)

### Local development

```bash
git clone https://github.com/ARYAN3012-G/ServerChat.git
cd ServerChat
cp .env.example .env        # fill in your credentials
npm run install:all
npm run dev                 # API http://localhost:5000 · client http://localhost:3000
```

### Full stack with Docker (two API instances + Nginx)

```bash
docker compose up -d --build
# App: http://localhost (Nginx) · API instances: :5000 and :5001
curl localhost:5000/api/health   # {"status":"ok","checks":{"db":"up","redis":"up"},"instance":"server-1",...}
```

### Environment variables (main ones)

| Variable | Purpose |
|---|---|
| `MONGODB_URI`, `REDIS_URL` | Databases |
| `JWT_SECRET`, `JWT_REFRESH_SECRET`, `SESSION_SECRET` | Token and session signing (required in production) |
| `SOCKET_ADAPTER=redis` | Share Socket.IO rooms across instances |
| `CLIENT_URL` | Allowed CORS origin |
| `GIPHY_API_KEY` | GIF search (free key from developers.giphy.com; Tenor's API was shut down) |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` | Browser push (generate with `npx web-push generate-vapid-keys`; push is off without them) |
| Cloudinary, Razorpay, OAuth, Gemini keys | Optional integrations |

---

## 📡 API (selection)

| Route | Description |
|-------|-------------|
| `POST /api/auth/register`, `POST /api/auth/login` | Account and login (rate limited) |
| `POST /api/auth/verify-2fa` | Two-factor verification |
| `GET /api/servers/me`, `GET /api/servers/discover` | My servers, public servers |
| `GET /api/messages/channel/:id` | Channel history (read access required) |
| `POST /api/messages/channel/:id` | Post a message (write access, 5/s) |
| `GET /api/messages/search?q=` | Search within readable channels |
| `GET /api/messages/channel/:id?before=&after=&around=` | Cursor paging and jump to message |
| `GET /api/messages/unread`, `POST /api/messages/channel/:id/read` | Unread and mention counts |
| `GET /api/messages/:id/history`, `POST /api/messages/:id/vote` | Edit history, poll votes |
| `POST/GET/DELETE /api/scheduled` | Scheduled messages and reminders |
| `POST /api/servers/:id/members/:userId/timeout`, `GET/POST/DELETE /api/servers/:id/bans` | Moderation |
| `GET /api/servers/:id/audit-log`, `/invites`, `/emojis` | Audit log, invite and emoji management |
| `GET /api/push/public-key`, `POST /api/push/subscribe` | Web Push |
| `POST /api/friends/request` | Friend request |
| `GET /api/admin/dashboard` | Admin analytics |
| `GET /api/health` | Liveness and dependency status (503 if MongoDB is down) |

## 🔌 Socket events (selection)

| Event | Direction | Purpose |
|-------|-----------|---------|
| `channel:join` | Client → Server | Subscribe to a channel (read access required) |
| `message:send` / `message:new` | Client → Server / Server → Client | Send and receive messages |
| `chat:error` | Server → Client | Action refused, with a code (`FORBIDDEN`, `TIMED_OUT`, `SLOW_MODE`, `RATE_LIMITED`, …) |
| `channel:activity`, `channel:read` | Server → Client | Unread badges across a server |
| `poll:create`, `poll:vote` / `poll:updated` | Bidirectional | Polls |
| `message:preview` | Server → Client | Link preview ready |
| `reminder`, `scheduled:sent`, `scheduled:failed` | Server → Client | Scheduler results |
| `server:kicked`, `server:banned`, `server:timeout`, `server:emojis`, `channel:updated` | Server → Client | Moderation and settings changes |
| `typing:start/stop`, `message:read` | Bidirectional | Typing indicators, read receipts |
| `presence:online/offline` | Server → Client | User status |
| `voice:*`, `call:*` | Bidirectional | WebRTC signalling |
| `game:*`, `music:*`, `stream:*` | Bidirectional | Games and synced playback |

---

## 🛠️ Tech stack

**Frontend:** Next.js 14 · React 18 · Redux Toolkit · Tailwind CSS · Framer Motion · Socket.IO client
**Backend:** Express.js · Socket.IO (+ Redis adapter) · Mongoose · ioredis · JWT · bcrypt · Winston
**Services:** MongoDB · Redis · Cloudinary · Razorpay · Gemini · Face++
**DevOps & quality:** Docker Compose · Nginx · GitHub Actions · Jest · Supertest

---

## 📄 License

MIT License.

---

<p align="center">Built with ❤️ by <a href="https://github.com/ARYAN3012-G">ARYAN3012-G</a></p>
