const request = require('supertest');
const { startStack, stopStack, resetDb, makeUser, makeServerChannel, makeDm, connect, sleep } = require('./helpers');
const { invalidateChannelAccess } = require('../utils/channelAccess');
const { hasPro, expireLapsedPlans } = require('../services/subscription');
const User = require('../models/User');
const Server = require('../models/Server');
const ReadState = require('../models/ReadState');
const Message = require('../models/Message');

let app;
beforeAll(async () => { ({ app } = await startStack()); });
afterAll(stopStack);
beforeEach(resetDb);

const bearer = (token) => ({ Authorization: `Bearer ${token}` });
const DAY = 24 * 60 * 60 * 1000;
const makePro = (overrides = {}) => makeUser({ subscription: { tier: 'pro', expiresAt: new Date(Date.now() + 20 * DAY) }, ...overrides });

describe('who has Pro', () => {
    test('a site admin always has Pro, free, with nothing to cancel; the tier is written back', async () => {
        const admin = await makeUser({ role: 'admin' });
        const res = await request(app).get('/api/payments/subscription').set(bearer(admin.token));
        expect(res.body.subscription).toMatchObject({ tier: 'pro', status: 'active', complimentary: true, cancelAtPeriodEnd: false });
        expect((await User.findById(admin.user._id)).subscription.tier).toBe('pro');   // badges etc. see it too
        const checkout = await request(app).post('/api/payments/checkout').set(bearer(admin.token));
        expect(checkout.status).toBe(400);
    });

    test('a paid plan that ended (past the grace period) falls back to Free on the next request', async () => {
        const { user, token } = await makeUser({ subscription: { tier: 'pro', expiresAt: new Date(Date.now() - 10 * DAY) } });
        expect(hasPro(user)).toBe(false);
        await request(app).get('/api/auth/me').set(bearer(token));
        expect((await User.findById(user._id)).subscription.tier).toBe('free');
    });

    test('the hourly sweep expires lapsed plans of inactive users, never admins', async () => {
        const lapsed = await makeUser({ subscription: { tier: 'pro', expiresAt: new Date(Date.now() - 10 * DAY) } });
        const admin = await makeUser({ role: 'admin', subscription: { tier: 'pro', expiresAt: new Date(Date.now() - 10 * DAY) } });
        const active = await makePro();
        expect(await expireLapsedPlans()).toBe(1);
        expect((await User.findById(lapsed.user._id)).subscription.tier).toBe('free');
        expect((await User.findById(admin.user._id)).subscription.tier).toBe('pro');
        expect((await User.findById(active.user._id)).subscription.tier).toBe('pro');
    });
});

describe('profile options are enforced by the server', () => {
    const put = (token, body) => request(app).put('/api/users/profile').set(bearer(token)).send(body);

    test('saving the profile keeps hasPassword (the settings page uses it to show Change vs Set password)', async () => {
        const { token } = await makeUser();
        const res = await put(token, { bio: 'hello' });
        expect(res.status).toBe(200);
        expect(res.body.user.hasPassword).toBe(true);
        expect(res.body.user.password).toBeUndefined();
        expect(res.body.user.faceImageUrl).toBeUndefined();
    });

    test('bio: 200 characters on Free, 500 on Pro', async () => {
        const free = await makeUser(), pro = await makePro();
        expect((await put(free.token, { bio: 'x'.repeat(201) })).status).toBe(400);
        expect((await put(free.token, { bio: 'x'.repeat(200) })).status).toBe(200);
        expect((await put(pro.token, { bio: 'x'.repeat(500) })).status).toBe(200);
        expect((await put(pro.token, { bio: 'x'.repeat(501) })).status).toBe(400);
    });

    test('banner and accent colour: Pro only, validated; unchanged values never block a save', async () => {
        const free = await makeUser(), pro = await makePro();
        expect((await put(free.token, { banner: 'https://example.com/b.png' })).body.code).toBe('PRO_REQUIRED');
        expect((await put(free.token, { accentColor: '#ff0000' })).body.code).toBe('PRO_REQUIRED');
        expect((await put(free.token, { banner: '', accentColor: '#6366f1', bio: 'hi' })).status).toBe(200);

        expect((await put(pro.token, { banner: 'javascript:alert(1)' })).status).toBe(400);
        expect((await put(pro.token, { banner: 'https://x.com/a.png) , url(https://evil' })).status).toBe(400);
        expect((await put(pro.token, { accentColor: 'red; color: blue' })).status).toBe(400);
        const ok = await put(pro.token, { banner: 'https://example.com/b.gif', accentColor: '#ff8800' });
        expect(ok.status).toBe(200);
        expect(ok.body.user).toMatchObject({ banner: 'https://example.com/b.gif', accentColor: '#ff8800' });
    });

    test('backgrounds: free presets for all, premium presets and image URLs for Pro', async () => {
        const free = await makeUser(), pro = await makePro();
        const bg = (token, background) => put(token, { preferences: { background } });
        expect((await bg(free.token, 'stars')).status).toBe(200);
        expect((await bg(free.token, 'aurora')).body.code).toBe('PRO_REQUIRED');
        expect((await bg(free.token, 'https://example.com/bg.gif')).body.code).toBe('PRO_REQUIRED');
        expect((await bg(free.token, 'cyber punk')).status).toBe(400);
        expect((await bg(pro.token, 'aurora')).status).toBe(200);
        const url = await bg(pro.token, 'https://example.com/bg.gif');
        expect(url.body.user.preferences.background).toBe('https://example.com/bg.gif');
        expect((await bg(pro.token, '')).body.user.preferences.background).toBe('');
    });
});

describe('Server Boost', () => {
    test('a Free owner\'s server is full at 100 members; a Pro owner\'s server allows up to 500', async () => {
        const freeOwner = await makeUser(), proOwner = await makePro(), joiner = await makeUser();
        const { server: small } = await makeServerChannel({ owner: freeOwner.user, isPublic: true });
        const { server: boosted } = await makeServerChannel({ owner: proOwner.user, isPublic: true });
        await Server.updateMany({ _id: { $in: [small._id, boosted._id] } }, { $set: { memberCount: 100 } });

        const full = await request(app).post(`/api/servers/join/${small.inviteCode}`).set(bearer(joiner.token));
        expect(full.status).toBe(400);
        expect(full.body.code).toBe('SERVER_FULL');
        const ok = await request(app).post(`/api/servers/join/${boosted.inviteCode}`).set(bearer(joiner.token));
        expect(ok.status).toBe(200);
    });
});

describe('Read receipts (Pro)', () => {
    test('Pro senders see who read their message; Free senders and other people cannot', async () => {
        const pro = await makePro(), reader = await makeUser(), other = await makeUser(), outsider = await makeUser();
        const { channel } = await makeServerChannel({ owner: pro.user, members: [reader.user, other.user] });
        const msg = await request(app).post(`/api/messages/channel/${channel._id}`).set(bearer(pro.token)).send({ content: 'read me' });
        const id = msg.body._id || msg.body.message?._id;
        await sleep(20);
        await request(app).post(`/api/messages/channel/${channel._id}/read`).set(bearer(reader.token));

        const res = await request(app).get(`/api/messages/${id}/readers`).set(bearer(pro.token));
        expect(res.status).toBe(200);
        expect(res.body.readers.map(r => r.username)).toEqual([reader.user.username]);

        expect((await request(app).get(`/api/messages/${id}/readers`).set(bearer(other.token))).status).toBe(403);   // not their message
        expect((await request(app).get(`/api/messages/${id}/readers`).set(bearer(outsider.token))).status).toBe(403);

        const freeSender = await makeUser();
        await Server.updateOne({ _id: channel.server }, { $push: { members: { user: freeSender.user._id, role: 'member' } } });
        invalidateChannelAccess();
        const fm = await request(app).post(`/api/messages/channel/${channel._id}`).set(bearer(freeSender.token)).send({ content: 'free' });
        const fr = await request(app).get(`/api/messages/${fm.body._id || fm.body.message?._id}/readers`).set(bearer(freeSender.token));
        expect(fr.body.code).toBe('PRO_REQUIRED');
    });
});

describe('Custom emoji everywhere (Pro)', () => {
    test('a Pro member can use another server\'s emoji in a DM; a Free member cannot', async () => {
        const pro = await makePro(), free = await makeUser(), friend = await makeUser();
        const { server } = await makeServerChannel({ owner: pro.user, members: [free.user] });
        await Server.updateOne({ _id: server._id }, { $push: { emojis: { name: 'party_cat', url: 'https://res.cloudinary.com/x/party.png', createdBy: pro.user._id } } });

        const dmPro = await makeDm(pro.user, friend.user);
        const dmFree = await makeDm(free.user, friend.user);
        const a = await request(app).post(`/api/messages/channel/${dmPro._id}`).set(bearer(pro.token)).send({ content: 'hi :party_cat: :unknown_one:' });
        const b = await request(app).post(`/api/messages/channel/${dmFree._id}`).set(bearer(free.token)).send({ content: 'hi :party_cat:' });
        const ma = await Message.findById(a.body._id || a.body.message?._id).lean();
        const mb = await Message.findById(b.body._id || b.body.message?._id).lean();
        expect(ma.emojis).toEqual([{ name: 'party_cat', url: 'https://res.cloudinary.com/x/party.png' }]);
        expect(mb.emojis).toBeUndefined();

        const mine = await request(app).get('/api/users/me/emojis').set(bearer(pro.token));
        expect(mine.body.emojis.map(e => e.name)).toEqual(['party_cat']);
        expect((await request(app).get('/api/users/me/emojis').set(bearer(free.token))).body).toEqual({ pro: false, emojis: [] });
    });
});

describe('Music room priority (Pro)', () => {
    test('a Pro request goes ahead of earlier Free requests in the queue', async () => {
        const MusicSession = require('../models/MusicSession');
        const host = await makeUser(), free = await makeUser(), pro = await makePro();
        const { server } = await makeServerChannel({ owner: host.user, members: [free.user, pro.user] });
        const session = await MusicSession.create({ name: 'room', server: server._id, host: host.user._id });
        const roomId = String(session._id);
        const [sh, sf, sp] = await Promise.all([connect(host.token), connect(free.token), connect(pro.token)]);
        for (const s of [sh, sf, sp]) s.emit('stream:join', { roomId });
        await sleep(200);
        let queue = [];
        sh.on('music:queue-updated', (d) => { queue = d.queue; });
        sf.emit('music:queue-request', { roomId, track: { id: 'f1', title: 'Free 1', url: 'https://x/f1.mp3' } });
        await sleep(150);
        sf.emit('music:queue-request', { roomId, track: { id: 'f2', title: 'Free 2', url: 'https://x/f2.mp3' } });
        await sleep(150);
        sp.emit('music:queue-request', { roomId, track: { id: 'p1', title: 'Pro 1', url: 'https://x/p1.mp3' } });
        await sleep(300);
        expect(queue.map(q => q.title)).toEqual(['Pro 1', 'Free 1', 'Free 2']);
        expect(queue[0].priority).toBe(true);
    });
});

describe('profiles', () => {
    test('another user\'s profile shows public fields only (no email or phone)', async () => {
        const a = await makeUser({ phone: '+919999999999' }), b = await makeUser();
        const res = await request(app).get(`/api/users/${a.user._id}`).set(bearer(b.token));
        expect(res.status).toBe(200);
        expect(res.body.user.username).toBe(a.user.username);
        expect(res.body.user.email).toBeUndefined();
        expect(res.body.user.phone).toBeUndefined();
        expect(res.body.user.preferences).toBeUndefined();
        const own = await request(app).get(`/api/users/${a.user._id}`).set(bearer(a.token));
        expect(own.body.user.email).toBe(a.user.email);
    });
});
