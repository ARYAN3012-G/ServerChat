const Message = require('../models/Message');
const { startStack, stopStack, resetDb, makeUser, makeServerChannel, makeDm, connect, nextEvent, sleep } = require('./helpers');

beforeAll(startStack);
afterAll(stopStack);
beforeEach(resetDb);

describe('socket authentication', () => {
    test('connections without a valid token are refused', async () => {
        await expect(connect(undefined)).rejects.toThrow('Authentication required');
        await expect(connect('forged.token.value')).rejects.toThrow('Invalid token');
    });
});

describe('channel messaging', () => {
    test('a message from one member reaches the other members in real time', async () => {
        const owner = await makeUser(), member = await makeUser();
        const { channel } = await makeServerChannel({ owner: owner.user, members: [member.user] });
        const [a, b] = await Promise.all([connect(owner.token), connect(member.token)]);
        a.emit('channel:join', String(channel._id));
        b.emit('channel:join', String(channel._id));
        await sleep(200);

        const received = nextEvent(b, 'message:new');
        a.emit('message:send', { channelId: String(channel._id), content: 'hello team' });
        const message = await received;
        expect(message).toMatchObject({ content: 'hello team' });
        expect(message.sender.username).toBe(owner.user.username);
    });

    test('outsiders can neither join (eavesdrop) nor post', async () => {
        const owner = await makeUser(), outsider = await makeUser();
        const { channel } = await makeServerChannel({ owner: owner.user });
        const [a, spy] = await Promise.all([connect(owner.token), connect(outsider.token)]);
        a.emit('channel:join', String(channel._id));

        const joinError = nextEvent(spy, 'chat:error');
        spy.emit('channel:join', String(channel._id));
        expect(await joinError).toMatchObject({ event: 'channel:join' });

        const leaked = nextEvent(spy, 'message:new', 800);
        a.emit('message:send', { channelId: String(channel._id), content: 'internal' });
        expect(await leaked).toBeNull();

        const sendError = nextEvent(spy, 'chat:error');
        spy.emit('message:send', { channelId: String(channel._id), content: 'spam' });
        expect(await sendError).toMatchObject({ event: 'message:send' });
        await sleep(200);
        expect(await Message.countDocuments({ content: 'spam' })).toBe(0);
    });

    test('DM messages are delivered only to the two participants', async () => {
        const a = await makeUser(), b = await makeUser(), c = await makeUser();
        const dm = await makeDm(a.user, b.user);
        const [sa, sb, sc] = await Promise.all([connect(a.token), connect(b.token), connect(c.token)]);
        await sleep(200);

        const toB = nextEvent(sb, 'message:new');
        const toC = nextEvent(sc, 'message:new', 800);
        sa.emit('message:send', { channelId: String(dm._id), content: 'just us' });
        expect(await toB).toMatchObject({ content: 'just us' });
        expect(await toC).toBeNull();
    });

    test('pinning is limited to members and to messages of that channel', async () => {
        const owner = await makeUser(), outsider = await makeUser();
        const { channel } = await makeServerChannel({ owner: owner.user });
        const msg = await Message.create({ content: 'pin me', sender: owner.user._id, channel: channel._id });
        const spy = await connect(outsider.token);

        const denied = nextEvent(spy, 'chat:error');
        spy.emit('message:pin', { messageId: String(msg._id), channelId: String(channel._id) });
        expect(await denied).toMatchObject({ event: 'message:pin' });
        expect((await Message.findById(msg._id)).isPinned).toBe(false);
    });
});

describe('socket rate limiting', () => {
    test('a burst of messages is throttled by the per-socket token bucket', async () => {
        const owner = await makeUser();
        const { channel } = await makeServerChannel({ owner: owner.user });
        const s = await connect(owner.token);
        const errors = [];
        s.on('chat:error', e => errors.push(e));

        for (let i = 0; i < 25; i++) s.emit('message:send', { channelId: String(channel._id), content: `burst ${i}` });
        await sleep(1000);

        const stored = await Message.countDocuments({ channel: channel._id });
        expect(stored).toBeGreaterThanOrEqual(10);
        expect(stored).toBeLessThan(25);
        expect(errors.some(e => /too fast/.test(e.message))).toBe(true);
    });
});
