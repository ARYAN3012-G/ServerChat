const { startStack, stopStack, resetDb, makeUser, makeDm, connect, nextEvent } = require('./helpers');
const CallSession = require('../models/CallSession');

beforeAll(startStack);
afterAll(stopStack);
beforeEach(resetDb);

async function twoUsers() {
    const a = await makeUser(), b = await makeUser();
    const dm = await makeDm(a.user, b.user);
    const [sa, sb] = await Promise.all([connect(a.token), connect(b.token)]);
    return { a, b, dm, sa, sb };
}

async function ring({ a, b, dm, sa, sb }, type = 'voice') {
    const incoming = nextEvent(sb, 'call:incoming');
    const ringing = nextEvent(sa, 'call:ringing');
    sa.emit('call:initiate', { targetUserId: String(b.user._id), channelId: String(dm._id), type });
    const [inc, rng] = await Promise.all([incoming, ringing]);
    return { sessionId: String(inc.session._id), inc, rng };
}

describe('call signalling', () => {
    test('the caller learns the session id while it rings; only the caller is told the call was answered', async () => {
        const t = await twoUsers();
        const { sessionId, rng } = await ring(t);
        expect(String(rng.sessionId)).toBe(sessionId);

        const toCaller = nextEvent(t.sa, 'call:answered');
        const toAnswerer = nextEvent(t.sb, 'call:answered', 800);
        t.sb.emit('call:answer', { sessionId });
        expect(await toCaller).not.toBeNull();
        expect(await toAnswerer).toBeNull();   // the answerer must not start a second offer
    });

    test('hanging up while it still rings stops the ringing on the other side and records a missed call', async () => {
        const t = await twoUsers();
        const { sessionId } = await ring(t);
        const ended = nextEvent(t.sb, 'call:ended');
        t.sa.emit('call:end', { sessionId });
        expect(await ended).toMatchObject({ sessionId });
        expect((await CallSession.findById(sessionId)).status).toBe('missed');
    });

    test('a second call works after the first one ended; old call events do not reach the new call', async () => {
        const t = await twoUsers();
        const first = await ring(t);
        t.sb.emit('call:answer', { sessionId: first.sessionId });
        await nextEvent(t.sa, 'call:answered');
        const end1 = nextEvent(t.sb, 'call:ended');
        t.sa.emit('call:end', { sessionId: first.sessionId });
        await end1;

        const second = await ring(t, 'video');
        expect(second.sessionId).not.toBe(first.sessionId);
        // ending the old call again must not touch the new one: nobody is left in the old room
        const stray = nextEvent(t.sb, 'call:ended', 800);
        t.sa.emit('call:end', { sessionId: first.sessionId });
        expect(await stray).toBeNull();
        const answered = nextEvent(t.sa, 'call:answered');
        t.sb.emit('call:answer', { sessionId: second.sessionId });
        expect(await answered).not.toBeNull();
    });
});
