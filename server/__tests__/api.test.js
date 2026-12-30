const request = require('supertest');
const Message = require('../models/Message');
const { startStack, stopStack, resetDb, makeUser, makeServerChannel, makeDm } = require('./helpers');

let app;
beforeAll(async () => { ({ app } = await startStack()); });
afterAll(stopStack);
beforeEach(resetDb);

const authed = (token) => ({ Authorization: `Bearer ${token}` });

describe('health', () => {
    test('reports ok with the database up', async () => {
        const res = await request(app).get('/api/health');
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ status: 'ok', checks: { db: 'up' } });
    });
});

describe('auth', () => {
    test('register then login returns tokens; wrong password is rejected', async () => {
        const reg = await request(app).post('/api/auth/register')
            .send({ username: 'alice', email: 'alice@test.local', password: 'password123' });
        expect(reg.status).toBe(201);
        expect(reg.body.accessToken).toBeTruthy();
        expect(reg.body.user.password).toBeUndefined();

        const ok = await request(app).post('/api/auth/login').send({ email: 'alice@test.local', password: 'password123' });
        expect(ok.status).toBe(200);
        expect(ok.body.accessToken).toBeTruthy();

        const bad = await request(app).post('/api/auth/login').send({ email: 'alice@test.local', password: 'wrong-password' });
        expect(bad.status).toBe(401);
    });

    test('protected routes need a valid token', async () => {
        expect((await request(app).get('/api/auth/me')).status).toBe(401);
        expect((await request(app).get('/api/auth/me').set(authed('not-a-jwt'))).status).toBe(401);
    });
});

describe('message authorization', () => {
    test('only DM members can read a DM', async () => {
        const a = await makeUser(), b = await makeUser(), outsider = await makeUser();
        const dm = await makeDm(a.user, b.user);
        await Message.create({ content: 'secret', sender: a.user._id, channel: dm._id });

        const member = await request(app).get(`/api/messages/channel/${dm._id}`).set(authed(b.token));
        expect(member.status).toBe(200);
        expect(member.body.messages.map(m => m.content)).toEqual(['secret']);

        const denied = await request(app).get(`/api/messages/channel/${dm._id}`).set(authed(outsider.token));
        expect(denied.status).toBe(403);
    });

    test('non-members cannot post into a private server channel', async () => {
        const owner = await makeUser(), outsider = await makeUser();
        const { channel } = await makeServerChannel({ owner: owner.user });

        const denied = await request(app).post(`/api/messages/channel/${channel._id}`)
            .set(authed(outsider.token)).send({ content: 'hi' });
        expect(denied.status).toBe(403);
        expect(await Message.countDocuments()).toBe(0);

        const ok = await request(app).post(`/api/messages/channel/${channel._id}`)
            .set(authed(owner.token)).send({ content: 'hi' });
        expect(ok.status).toBe(201);
    });

    test('public server channels are readable but not writable by visitors', async () => {
        const owner = await makeUser(), visitor = await makeUser();
        const { channel } = await makeServerChannel({ owner: owner.user, isPublic: true });

        expect((await request(app).get(`/api/messages/channel/${channel._id}`).set(authed(visitor.token))).status).toBe(200);
        expect((await request(app).post(`/api/messages/channel/${channel._id}`)
            .set(authed(visitor.token)).send({ content: 'hi' })).status).toBe(403);
    });

    test('search never returns messages from channels the user cannot read', async () => {
        const a = await makeUser(), b = await makeUser(), outsider = await makeUser();
        const dm = await makeDm(a.user, b.user);
        await Message.create({ content: 'launch codes', sender: a.user._id, channel: dm._id });
        await Message.syncIndexes();

        const own = await request(app).get('/api/messages/search?q=launch').set(authed(a.token));
        expect(own.body.messages).toHaveLength(1);

        const other = await request(app).get('/api/messages/search?q=launch').set(authed(outsider.token));
        expect(other.status).toBe(200);
        expect(other.body.messages).toHaveLength(0);

        const direct = await request(app).get(`/api/messages/search?q=launch&channelId=${dm._id}`).set(authed(outsider.token));
        expect(direct.status).toBe(403);
    });

    test('thread replies are hidden from outsiders', async () => {
        const a = await makeUser(), b = await makeUser(), outsider = await makeUser();
        const dm = await makeDm(a.user, b.user);
        const parent = await Message.create({ content: 'root', sender: a.user._id, channel: dm._id });
        expect((await request(app).get(`/api/messages/thread/${parent._id}`).set(authed(outsider.token))).status).toBe(403);
        expect((await request(app).get(`/api/messages/thread/${parent._id}`).set(authed(b.token))).status).toBe(200);
    });
});

describe('rate limiting', () => {
    test('REST message posting is limited to 5 per second', async () => {
        const owner = await makeUser();
        const { channel } = await makeServerChannel({ owner: owner.user });
        const statuses = [];
        for (let i = 0; i < 8; i++) {
            const res = await request(app).post(`/api/messages/channel/${channel._id}`)
                .set(authed(owner.token)).send({ content: `m${i}` });
            statuses.push(res.status);
        }
        expect(statuses.filter(s => s === 201).length).toBeLessThanOrEqual(5);
        expect(statuses).toContain(429);
    });
});
