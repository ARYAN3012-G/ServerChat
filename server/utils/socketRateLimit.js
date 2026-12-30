/**
 * Per-socket token bucket for Socket.IO events (express-rate-limit only covers HTTP).
 * `capacity` events may burst; the bucket then refills at `refillPerSec`.
 * Returns a function: allow() -> true if the event may proceed.
 */
function tokenBucket({ capacity, refillPerSec }) {
    let tokens = capacity;
    let last = Date.now();
    return function allow() {
        const now = Date.now();
        tokens = Math.min(capacity, tokens + ((now - last) / 1000) * refillPerSec);
        last = now;
        if (tokens < 1) return false;
        tokens -= 1;
        return true;
    };
}

// Message writes (send / edit / react / pin): bursts of 10, then 5 per second.
const MESSAGE_LIMIT = { capacity: 10, refillPerSec: 5 };

module.exports = { tokenBucket, MESSAGE_LIMIT };
