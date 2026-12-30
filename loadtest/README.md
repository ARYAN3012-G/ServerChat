# Load test

Measures ServerChat's real chat path under load: users connect over Socket.IO with a JWT,
join one channel, and messages are sent with `message:send`. Every message goes through the
same code as production: channel access check, rate limiter, MongoDB insert + populate, channel
update and a room broadcast. Each connected user records how long every message took to arrive.

## Run it

```bash
# 1. Start MongoDB, Redis and two API instances (ports 5000 and 5001)
cp .env.example .env            # set JWT_SECRET etc.; add ALLOW_LOADTEST_SEED=1
docker compose up -d --build mongo redis server server-2

# 2. Create 1,000 test users in one channel (disposable database only)
docker compose exec -T server node scripts/loadtest-seed.js 1000 > loadtest/seed.json

# 3. Run: <seed> <users> <messages per second> <seconds> [instance URLs]
cd loadtest && npm install
node run.js seed.json 1000 40 30 http://localhost:5000                        # one instance
node run.js seed.json 1000 40 30 http://localhost:5000,http://localhost:5001  # two instances
```

With two URLs, users are split evenly across the instances, so a message sent on one instance
must reach half its audience through the Redis adapter.

## Results (30 s per run, 1,000 concurrent users)

Machine: Intel Core i7-13700H laptop, 16 GB RAM, Docker Desktop. The load generator ran on the
same machine, so latencies exclude internet round-trips.

| API instances | Messages/s | Deliveries/s | Delivered | p50 | p95 | p99 |
|---|---|---|---|---|---|---|
| 1 | 20 | 16.4K | 100% | 25 ms | 52 ms | 421 ms |
| 2 | 20 | 16.6K | 100% | 27 ms | 48 ms | 58 ms |
| 1 | 40 | 38.2K | 100% | 591 ms | 807 ms | 866 ms |
| **2** | **40** | **38.6K** | **100%** | **23 ms** | **33 ms** | **41 ms** |

"Deliveries" counts each message once per receiving user (40 messages/s x 1,000 users = 40K/s).

**Reading:** one Node.js instance keeps up at ~16K deliveries/s, but at ~38K/s its event loop
saturates and p95 latency climbs to ~0.8 s. Adding a second instance behind the Redis adapter
brings p95 back to 33 ms at the same load, with every message delivered across instances.
At 60 messages/s (53K deliveries/s) latency rose again; at that point the single-process load
generator (1,000 sockets receiving 53K events/s) is itself a likely bottleneck, so higher loads
need a distributed load generator.

## What the run exercises

- JWT authentication on every connection (`io.use` middleware)
- channel authorization (`utils/channelAccess.js`, cached 30 s per user and channel)
- per-socket token-bucket rate limit (`utils/socketRateLimit.js`): the test spreads sends over many
  users, so `chatErrors` stays 0
- MongoDB writes and reads per message, Socket.IO room fan-out, Redis pub/sub between instances
