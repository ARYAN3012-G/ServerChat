const { tokenBucket } = require('../utils/socketRateLimit');

describe('tokenBucket', () => {
    test('allows the burst capacity, then refills over time', () => {
        jest.useFakeTimers({ now: 0 });
        const allow = tokenBucket({ capacity: 3, refillPerSec: 2 });
        expect([allow(), allow(), allow(), allow()]).toEqual([true, true, true, false]);
        jest.setSystemTime(500);            // +0.5 s -> +1 token
        expect([allow(), allow()]).toEqual([true, false]);
        jest.setSystemTime(10_000);         // long idle never exceeds capacity
        expect([allow(), allow(), allow(), allow()]).toEqual([true, true, true, false]);
        jest.useRealTimers();
    });
});
