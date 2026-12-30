// Socket.IO load test of ServerChat's real message path.
// N users connect (JWT handshake) and join one channel; messages are sent with `message:send`
// at a fixed total rate (spread over many users, so the per-user limit is never hit);
// every client records send -> `message:new` latency. Each message is saved to MongoDB and
// broadcast to the channel room, exactly as in production.
//
//   node run.js <seed.json> <users> <msgsPerSec> <seconds> [url1,url2,...]
// With several URLs, clients are spread across instances (round-robin) to verify that the
// Redis adapter delivers messages across them.
const fs = require('fs');
const { io } = require('socket.io-client');

const [seedPath, usersArg, rateArg, secondsArg, urlsArg = 'http://localhost:5000'] = process.argv.slice(2);
if (!seedPath) {
    console.error('usage: node run.js <seed.json> <users> <msgsPerSec> <seconds> [url1,url2]');
    process.exit(1);
}
const seed = JSON.parse(fs.readFileSync(seedPath, 'utf8'));
const N = Number(usersArg), RATE = Number(rateArg), SECONDS = Number(secondsArg);
const URLS = urlsArg.split(',');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const pct = (a, p) => a[Math.min(a.length - 1, Math.floor((p / 100) * a.length))];

(async () => {
    const sockets = [], latencies = [];
    let connectFailed = 0, deliveries = 0, sent = 0, errors = 0;
    const started = Date.now();

    await Promise.all(seed.tokens.slice(0, N).map((token, i) => new Promise(resolve => {
        const s = io(URLS[i % URLS.length], { auth: { token }, transports: ['websocket'], reconnection: false, timeout: 20000 });
        s.on('connect', () => { s.emit('channel:join', seed.channelId); sockets[i] = s; resolve(); });
        s.on('connect_error', () => { connectFailed++; resolve(); });
        s.on('chat:error', () => { errors++; });
        s.on('message:new', m => {
            const match = /^lt:(\d+)$/.exec(m.content || '');
            if (match) { latencies.push(Date.now() - Number(match[1])); deliveries++; }
        });
    })));
    const connected = sockets.filter(Boolean);
    const connectSeconds = (Date.now() - started) / 1000;
    await sleep(2000);   // let every channel:join land before sending

    const interval = 1000 / RATE, end = Date.now() + SECONDS * 1000;
    for (let k = 0; Date.now() < end; k++) {
        connected[k % connected.length].emit('message:send', { channelId: seed.channelId, content: `lt:${Date.now()}` });
        sent++;
        await sleep(interval);
    }
    await sleep(5000);   // drain in-flight deliveries

    latencies.sort((a, b) => a - b);
    const expected = sent * connected.length;
    console.log(JSON.stringify({
        instances: URLS.length, users: N, connected: connected.length, connectFailed, connectSeconds,
        msgsPerSec: RATE, seconds: SECONDS, sent, expectedDeliveries: expected, deliveries, chatErrors: errors,
        deliveryRatePct: +((deliveries / expected) * 100).toFixed(2),
        deliveriesPerSec: Math.round(deliveries / SECONDS),
        latencyMs: { p50: pct(latencies, 50), p95: pct(latencies, 95), p99: pct(latencies, 99), max: latencies[latencies.length - 1] },
    }));
    connected.forEach(s => s.close());
    process.exit(0);
})();
