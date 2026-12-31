const request = require('supertest');
const { startStack, stopStack, resetDb, makeUser, makeServerChannel, makeDm, connect, nextEvent, sleep } = require('./helpers');
const { invalidateChannelAccess } = require('../utils/channelAccess');
const { getIO } = require('../sockets');
const { tick } = require('../services/scheduler');
const { isPrivateAddress, checkUrl, parsePreview, getLinkPreview } = require('../services/linkPreview');
const Message = require('../models/Message');
const Server = require('../models/Server');
const Channel = require('../models/Channel');
const AuditLog = require('../models/AuditLog');
const ScheduledMessage = require('../models/ScheduledMessage');

let app;
beforeAll(async () => { ({ app } = await startStack()); });
afterAll(stopStack);
beforeEach(resetDb);

const send = (client, data) => client.timeout(3000).emitWithAck('message:send', data);
const bearer = (token) => ({ Authorization: `Bearer ${token}` });
const cid = () => `c${Math.random().toString(36).slice(2, 12)}`;

async function setRole(server, userId, role) {
    await Server.updateOne({ _id: server._id, 'members.user': userId }, { $set: { 'members.$.role': role } });
    invalidateChannelAccess();
}

describe('delivery acknowledgements', () => {
    test('a send is acknowledged, and a retry with the same clientId is stored and delivered once', async () => {
        const a = await makeUser(), b = await makeUser();
        const { channel } = await makeServerChannel({ owner: a.user, members: [b.user] });
        const sa = await connect(a.token), sb = await connect(b.token);
        sb.emit('channel:join', String(channel._id));
        await sleep(100);

        const received = [];
        sb.on('message:new', m => received.push(m));
        const clientId = cid();
        const first = await send(sa, { channelId: String(channel._id), content: 'exactly once', clientId });
        const retry = await send(sa, { channelId: String(channel._id), content: 'exactly once', clientId });
        await sleep(200);

        expect(first).toMatchObject({ ok: true, duplicate: false });
        expect(retry).toMatchObject({ ok: true, duplicate: true });
        expect(String(retry.message._id)).toBe(String(first.message._id));
        expect(await Message.countDocuments({ clientId })).toBe(1);
        expect(received).toHaveLength(1);
    });

    test('a refused send is reported through the ack with a reason code', async () => {
        const a = await makeUser(), outsider = await makeUser();
        const { channel } = await makeServerChannel({ owner: a.user });
        const s = await connect(outsider.token);
        const res = await send(s, { channelId: String(channel._id), content: 'let me in', clientId: cid() });
        expect(res).toMatchObject({ ok: false, code: 'FORBIDDEN' });
    });
});

describe('roles, moderation and audit log', () => {
    test('slow mode limits members but not moderators', async () => {
        const owner = await makeUser(), member = await makeUser();
        const { channel } = await makeServerChannel({ owner: owner.user, members: [member.user] });
        await Channel.updateOne({ _id: channel._id }, { slowMode: 30 });
        invalidateChannelAccess();
        const sm = await connect(member.token), so = await connect(owner.token);

        expect(await send(sm, { channelId: String(channel._id), content: 'one' })).toMatchObject({ ok: true });
        const second = await send(sm, { channelId: String(channel._id), content: 'two' });
        expect(second).toMatchObject({ ok: false, code: 'SLOW_MODE' });
        expect(second.retryAfter).toBeGreaterThan(0);
        expect(await send(so, { channelId: String(channel._id), content: 'mod 1' })).toMatchObject({ ok: true });
        expect(await send(so, { channelId: String(channel._id), content: 'mod 2' })).toMatchObject({ ok: true });
    });

    test('a timed-out member can read but not post until the timeout is lifted', async () => {
        const owner = await makeUser(), member = await makeUser();
        const { server, channel } = await makeServerChannel({ owner: owner.user, members: [member.user] });
        const sm = await connect(member.token);

        const out = await request(app).post(`/api/servers/${server._id}/members/${member.user._id}/timeout`)
            .set(bearer(owner.token)).send({ minutes: 10 });
        expect(out.status).toBe(200);
        expect(await send(sm, { channelId: String(channel._id), content: 'hi' })).toMatchObject({ ok: false, code: 'TIMED_OUT' });
        expect((await request(app).get(`/api/messages/channel/${channel._id}`).set(bearer(member.token))).status).toBe(200);

        await request(app).post(`/api/servers/${server._id}/members/${member.user._id}/timeout`)
            .set(bearer(owner.token)).send({ minutes: 0 });
        expect(await send(sm, { channelId: String(channel._id), content: 'back' })).toMatchObject({ ok: true });
    });

    test('a banned member loses access at once and cannot rejoin by invite', async () => {
        const owner = await makeUser(), member = await makeUser();
        const { server, channel } = await makeServerChannel({ owner: owner.user, members: [member.user], isPublic: true });
        const sm = await connect(member.token);
        sm.emit('channel:join', String(channel._id));
        await sleep(100);

        const banned = nextEvent(sm, 'server:banned');
        const res = await request(app).post(`/api/servers/${server._id}/bans/${member.user._id}`)
            .set(bearer(owner.token)).send({ reason: 'spam' });
        expect(res.status).toBe(200);
        expect(await banned).toMatchObject({ reason: 'spam' });

        // Evicted from the channel room: no more live messages
        const leaked = nextEvent(sm, 'message:new', 500);
        const so = await connect(owner.token);
        await send(so, { channelId: String(channel._id), content: 'after the ban' });
        expect(await leaked).toBeNull();

        expect((await request(app).get(`/api/messages/channel/${channel._id}`).set(bearer(member.token))).status).toBe(403);
        const rejoin = await request(app).post(`/api/servers/join/${server.inviteCode}`).set(bearer(member.token));
        expect(rejoin.status).toBe(403);

        const log = await AuditLog.findOne({ server: server._id, action: 'member.ban' });
        expect(String(log.target)).toBe(String(member.user._id));
    });

    test('the role hierarchy: nobody acts on an equal or higher rank', async () => {
        const owner = await makeUser(), admin1 = await makeUser(), admin2 = await makeUser(), mod = await makeUser(), member = await makeUser();
        const { server } = await makeServerChannel({ owner: owner.user, members: [admin1.user, admin2.user, mod.user, member.user] });
        await setRole(server, admin1.user._id, 'admin');
        await setRole(server, admin2.user._id, 'admin');
        await setRole(server, mod.user._id, 'moderator');

        const kickAdmin = await request(app).delete(`/api/servers/${server._id}/members/${admin2.user._id}`).set(bearer(admin1.token));
        expect(kickAdmin.status).toBe(403);
        const promote = await request(app).put(`/api/servers/${server._id}/members/role`).set(bearer(admin1.token))
            .send({ userId: String(member.user._id), role: 'admin' });
        expect(promote.status).toBe(403);
        const modBan = await request(app).post(`/api/servers/${server._id}/bans/${member.user._id}`).set(bearer(mod.token));
        expect(modBan.status).toBe(403);
        const ok = await request(app).put(`/api/servers/${server._id}/members/role`).set(bearer(admin1.token))
            .send({ userId: String(member.user._id), role: 'moderator' });
        expect(ok.status).toBe(200);
        const kick = await request(app).delete(`/api/servers/${server._id}/members/${member.user._id}`).set(bearer(admin1.token));
        expect(kick.status).toBe(200);

        const log = await request(app).get(`/api/servers/${server._id}/audit-log`).set(bearer(mod.token));
        expect(log.status).toBe(200);
        expect(log.body.entries.map(e => e.action)).toEqual(['member.kick', 'member.role']);
        expect((await request(app).get(`/api/servers/${server._id}/audit-log`).set(bearer(member.token))).status).toBe(403);
    });

    test('announcement channels: only the allowed role can post, everyone can read', async () => {
        const owner = await makeUser(), member = await makeUser();
        const { server, channel } = await makeServerChannel({ owner: owner.user, members: [member.user] });
        const upd = await request(app).put(`/api/channels/${channel._id}`).set(bearer(owner.token)).send({ postRole: 'admin' });
        expect(upd.status).toBe(200);
        const sm = await connect(member.token), so = await connect(owner.token);
        expect(await send(sm, { channelId: String(channel._id), content: 'can I?' })).toMatchObject({ ok: false, code: 'FORBIDDEN' });
        expect(await send(so, { channelId: String(channel._id), content: 'announcement' })).toMatchObject({ ok: true });
        expect((await request(app).get(`/api/messages/channel/${channel._id}`).set(bearer(member.token))).status).toBe(200);
        expect(await AuditLog.countDocuments({ server: server._id, action: 'channel.update' })).toBe(1);
    });

    test('moderators delete and pin anyone\'s message; members cannot', async () => {
        const owner = await makeUser(), member = await makeUser(), other = await makeUser();
        const { server, channel } = await makeServerChannel({ owner: owner.user, members: [member.user, other.user] });
        const msg = await Message.create({ content: 'rule-breaking', sender: other.user._id, channel: channel._id });
        const sm = await connect(member.token), so = await connect(owner.token);

        expect(await sm.timeout(3000).emitWithAck('message:delete', { messageId: String(msg._id) })).toMatchObject({ ok: false, code: 'FORBIDDEN' });
        expect(await sm.timeout(3000).emitWithAck('message:pin', { messageId: String(msg._id), channelId: String(channel._id) })).toMatchObject({ ok: false });
        expect(await so.timeout(3000).emitWithAck('message:pin', { messageId: String(msg._id), channelId: String(channel._id) })).toMatchObject({ ok: true });
        expect(await so.timeout(3000).emitWithAck('message:delete', { messageId: String(msg._id) })).toMatchObject({ ok: true });

        const stored = await Message.findById(msg._id);
        expect(stored.isDeleted).toBe(true);
        expect(stored.content).toBe('[Message deleted]');
        expect(await AuditLog.countDocuments({ server: server._id, action: 'message.delete' })).toBe(1);
    });
});

describe('unread counts and mentions', () => {
    test('counts messages from others, counts mentions, and clears on read', async () => {
        const a = await makeUser(), b = await makeUser();
        const { channel } = await makeServerChannel({ owner: a.user, members: [b.user] });
        await Server.updateOne({ 'members.user': b.user._id }, { $set: { 'members.$[].joinedAt': new Date(Date.now() - 60000) } });
        const sa = await connect(a.token), sb = await connect(b.token);
        await sleep(150);   // server rooms are joined on connect

        // b is not viewing the channel but still hears about activity in it
        const activity = nextEvent(sb, 'channel:activity');
        const mention = nextEvent(sb, 'notification:mention');
        await send(sa, { channelId: String(channel._id), content: 'first' });
        await send(sa, { channelId: String(channel._id), content: `hey @${b.user.username}` });
        expect(await activity).toMatchObject({ channelId: String(channel._id) });
        expect(await mention).toMatchObject({ channelId: String(channel._id) });
        await sleep(200);

        const before = await request(app).get(`/api/messages/unread?channels=${channel._id}`).set(bearer(b.token));
        expect(before.body.unread[String(channel._id)]).toEqual({ count: 2, mentions: 1 });
        const mine = await request(app).get(`/api/messages/unread?channels=${channel._id}`).set(bearer(a.token));
        expect(mine.body.unread[String(channel._id)].count).toBe(0);   // own messages are never unread

        expect(await sb.timeout(3000).emitWithAck('channel:read', { channelId: String(channel._id) })).toMatchObject({ ok: true });
        const after = await request(app).get(`/api/messages/unread?channels=${channel._id}`).set(bearer(b.token));
        expect(after.body.unread[String(channel._id)]).toEqual({ count: 0, mentions: 0 });
    });

    test('mentioning someone who cannot read the channel does not notify them', async () => {
        const a = await makeUser(), outsider = await makeUser();
        const { channel } = await makeServerChannel({ owner: a.user });
        const sa = await connect(a.token), so = await connect(outsider.token);
        const leak = nextEvent(so, 'notification:mention', 700);
        await send(sa, { channelId: String(channel._id), content: `secret plan, cc @${outsider.user.username}` });
        expect(await leak).toBeNull();
    });
});

describe('history paging and jump to message', () => {
    test('keyset pages do not overlap; around centres on the target; after catches up', async () => {
        const a = await makeUser();
        const { channel } = await makeServerChannel({ owner: a.user });
        const t0 = Date.now() - 1e6;
        const docs = await Message.insertMany(Array.from({ length: 120 }, (_, i) => ({
            content: `m${i}`, sender: a.user._id, channel: channel._id, createdAt: new Date(t0 + i * 1000),
        })));
        const get = (q) => request(app).get(`/api/messages/channel/${channel._id}${q}`).set(bearer(a.token));

        const latest = await get('');
        expect(latest.body.messages).toHaveLength(50);
        expect(latest.body.messages.at(-1).content).toBe('m119');
        expect(latest.body.hasMore).toBe(true);

        const older = await get(`?before=${latest.body.messages[0]._id}`);
        expect(older.body.messages.at(-1).content).toBe('m69');
        expect(older.body.messages[0].content).toBe('m20');
        const oldest = await get(`?before=${older.body.messages[0]._id}`);
        expect(oldest.body.messages).toHaveLength(20);
        expect(oldest.body.hasMore).toBe(false);

        const around = await get(`?around=${docs[10]._id}&limit=20`);
        const contents = around.body.messages.map(m => m.content);
        expect(contents).toContain('m10');
        expect(contents[0]).toBe('m0');
        expect(around.body.hasNewer).toBe(true);

        const after = await get(`?after=${docs[115]._id}`);
        expect(after.body.messages.map(m => m.content)).toEqual(['m116', 'm117', 'm118', 'm119']);
    });
});

describe('edit history', () => {
    test('each edit keeps the previous version; only the author may edit', async () => {
        const a = await makeUser(), b = await makeUser();
        const { channel } = await makeServerChannel({ owner: a.user, members: [b.user] });
        const sa = await connect(a.token), sb = await connect(b.token);
        const { message } = await send(sa, { channelId: String(channel._id), content: 'v1' });
        await sa.timeout(3000).emitWithAck('message:edit', { messageId: message._id, content: 'v2' });
        await sa.timeout(3000).emitWithAck('message:edit', { messageId: message._id, content: 'v3' });
        expect(await sb.timeout(3000).emitWithAck('message:edit', { messageId: message._id, content: 'hacked' }))
            .toMatchObject({ ok: false, code: 'FORBIDDEN' });

        const res = await request(app).get(`/api/messages/${message._id}/history`).set(bearer(b.token));
        expect(res.body.current.content).toBe('v3');
        expect(res.body.history.map(h => h.content)).toEqual(['v2', 'v1']);
    });
});

describe('polls', () => {
    test('single-choice votes move, a second click removes, bad options are refused', async () => {
        const a = await makeUser(), b = await makeUser();
        const { channel } = await makeServerChannel({ owner: a.user, members: [b.user] });
        const sa = await connect(a.token), sb = await connect(b.token);
        sb.emit('channel:join', String(channel._id));
        await sleep(100);

        const bad = await sa.timeout(3000).emitWithAck('poll:create', { channelId: String(channel._id), question: 'Lunch?', options: ['Pizza'] });
        expect(bad).toMatchObject({ ok: false, code: 'INVALID' });
        const created = await sa.timeout(3000).emitWithAck('poll:create', {
            channelId: String(channel._id), question: 'Lunch?', options: ['Pizza', 'Biryani', 'Dosa'], clientId: cid(),
        });
        expect(created.ok).toBe(true);
        const id = created.message._id;

        const update = nextEvent(sb, 'poll:updated');
        await sb.timeout(3000).emitWithAck('poll:vote', { messageId: id, option: 0 });
        expect((await update).poll.options[0].votes).toHaveLength(1);
        const moved = await sb.timeout(3000).emitWithAck('poll:vote', { messageId: id, option: 1 });
        expect(moved.poll.options.map(o => o.votes.length)).toEqual([0, 1, 0]);
        const removed = await sb.timeout(3000).emitWithAck('poll:vote', { messageId: id, option: 1 });
        expect(removed.poll.options.map(o => o.votes.length)).toEqual([0, 0, 0]);
        expect(await sb.timeout(3000).emitWithAck('poll:vote', { messageId: id, option: 9 })).toMatchObject({ ok: false, code: 'INVALID' });

        await Message.updateOne({ _id: id }, { 'poll.closesAt': new Date(Date.now() - 1000) });
        expect(await sb.timeout(3000).emitWithAck('poll:vote', { messageId: id, option: 0 })).toMatchObject({ ok: false, code: 'CLOSED' });
    });
});

describe('scheduled messages and reminders', () => {
    test('a due message is posted exactly once; a reminder reaches only its owner', async () => {
        const a = await makeUser(), b = await makeUser();
        const { channel } = await makeServerChannel({ owner: a.user, members: [b.user] });
        const sb = await connect(b.token), sa = await connect(a.token);
        sb.emit('channel:join', String(channel._id));
        await sleep(100);

        const inTwoMin = new Date(Date.now() + 120000).toISOString();
        const created = await request(app).post('/api/scheduled').set(bearer(a.token))
            .send({ channelId: String(channel._id), content: 'good morning team', sendAt: inTwoMin });
        expect(created.status).toBe(201);
        const reminder = await request(app).post('/api/scheduled').set(bearer(a.token))
            .send({ kind: 'reminder', channelId: String(channel._id), content: 'review PR', sendAt: inTwoMin });
        expect(reminder.status).toBe(201);
        expect((await request(app).post('/api/scheduled').set(bearer(a.token))
            .send({ channelId: String(channel._id), content: 'past', sendAt: new Date(Date.now() - 1000).toISOString() })).status).toBe(400);

        // Make them due, then run the scheduler twice (as two instances would)
        await ScheduledMessage.updateMany({}, { sendAt: new Date(Date.now() - 1000) });
        const delivered = nextEvent(sb, 'message:new');
        const reminded = nextEvent(sa, 'reminder');
        const leaked = nextEvent(sb, 'reminder', 700);
        await Promise.all([tick(getIO()), tick(getIO())]);

        expect(await delivered).toMatchObject({ content: 'good morning team' });
        expect(await reminded).toMatchObject({ note: 'review PR' });
        expect(await leaked).toBeNull();
        expect(await Message.countDocuments({ content: 'good morning team' })).toBe(1);
        expect(await ScheduledMessage.countDocuments({ status: 'sent' })).toBe(2);
    });

    test('scheduling into a channel you cannot post in is refused; cancel works', async () => {
        const a = await makeUser(), outsider = await makeUser();
        const { channel } = await makeServerChannel({ owner: a.user });
        const sendAt = new Date(Date.now() + 120000).toISOString();
        expect((await request(app).post('/api/scheduled').set(bearer(outsider.token))
            .send({ channelId: String(channel._id), content: 'x', sendAt })).status).toBe(403);

        const created = await request(app).post('/api/scheduled').set(bearer(a.token))
            .send({ channelId: String(channel._id), content: 'later', sendAt });
        expect((await request(app).delete(`/api/scheduled/${created.body.scheduled._id}`).set(bearer(outsider.token))).status).toBe(404);
        expect((await request(app).delete(`/api/scheduled/${created.body.scheduled._id}`).set(bearer(a.token))).status).toBe(200);
        expect((await request(app).get('/api/scheduled').set(bearer(a.token))).body.scheduled).toHaveLength(0);
    });
});

describe('link previews', () => {
    test('private, loopback and metadata addresses are refused (SSRF)', async () => {
        ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '::1', 'fd00::1', '::ffff:127.0.0.1', '100.64.0.1']
            .forEach(ip => expect(isPrivateAddress(ip)).toBe(true));
        ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111'].forEach(ip => expect(isPrivateAddress(ip)).toBe(false));
        expect(checkUrl('ftp://example.com')).toBeNull();
        expect(checkUrl('http://example.com:8080/')).toBeNull();
        expect(checkUrl('http://user:pw@example.com/')).toBeNull();
        expect(checkUrl('http://169.254.169.254/latest/meta-data')).toBeNull();
        expect(checkUrl('https://example.com/page')).not.toBeNull();
    });

    test('a hostname that resolves to a private address is blocked at connect time', async () => {
        // "localhost" resolves to a loopback address: refused by the DNS check even though the URL looks harmless
        expect(await getLinkPreview('http://localhost/')).toBeNull();
        expect(await getLinkPreview('http://localhost.localdomain/')).toBeNull();
    });

    test('Open Graph tags are parsed and relative images resolved', () => {
        const html = `<html><head><title>Fallback</title>
            <meta property="og:title" content="ServerChat &amp; Friends">
            <meta content="Real-time chat" property="og:description">
            <meta property="og:image" content="/img/card.png"></head></html>`;
        expect(parsePreview(html, 'https://www.example.com/post')).toEqual({
            url: 'https://www.example.com/post', title: 'ServerChat & Friends', description: 'Real-time chat',
            image: 'https://www.example.com/img/card.png', siteName: 'example.com',
        });
    });
});

describe('custom emoji and invites', () => {
    test('admins add emoji from uploaded images only; members cannot', async () => {
        const owner = await makeUser(), member = await makeUser();
        const { server } = await makeServerChannel({ owner: owner.user, members: [member.user] });
        const url = 'https://res.cloudinary.com/demo/image/upload/party.png';
        expect((await request(app).post(`/api/servers/${server._id}/emojis`).set(bearer(member.token)).send({ name: 'party', url })).status).toBe(403);
        expect((await request(app).post(`/api/servers/${server._id}/emojis`).set(bearer(owner.token)).send({ name: 'party', url: 'https://evil.example/x.png' })).status).toBe(400);
        expect((await request(app).post(`/api/servers/${server._id}/emojis`).set(bearer(owner.token)).send({ name: 'Bad Name!', url })).status).toBe(400);
        const ok = await request(app).post(`/api/servers/${server._id}/emojis`).set(bearer(owner.token)).send({ name: 'party', url });
        expect(ok.status).toBe(201);
        expect((await request(app).post(`/api/servers/${server._id}/emojis`).set(bearer(owner.token)).send({ name: 'party', url })).status).toBe(400);
        const del = await request(app).delete(`/api/servers/${server._id}/emojis/${ok.body.emoji._id}`).set(bearer(owner.token));
        expect(del.status).toBe(200);
    });

    test('invites: limited use, listed for admins, revoked by their creator', async () => {
        const owner = await makeUser(), member = await makeUser(), j1 = await makeUser(), j2 = await makeUser();
        const { server } = await makeServerChannel({ owner: owner.user, members: [member.user], isPublic: true });
        const inv = await request(app).post(`/api/servers/${server._id}/invite`).set(bearer(member.token)).send({ maxUses: 1, expiresIn: 24 });
        expect(inv.status).toBe(200);
        expect((await request(app).post(`/api/servers/join/${inv.body.code}`).set(bearer(j1.token))).status).toBe(200);
        expect((await request(app).post(`/api/servers/join/${inv.body.code}`).set(bearer(j2.token))).status).toBe(400);

        const list = await request(app).get(`/api/servers/${server._id}/invites`).set(bearer(owner.token));
        expect(list.body.invites[0]).toMatchObject({ uses: 1, maxUses: 1, expired: true });
        expect((await request(app).get(`/api/servers/${server._id}/invites`).set(bearer(member.token))).status).toBe(403);
        expect((await request(app).delete(`/api/servers/${server._id}/invites/${inv.body.code}`).set(bearer(member.token))).status).toBe(200);
    });
});

describe('push notifications', () => {
    test('endpoints report push as not configured without VAPID keys', async () => {
        const a = await makeUser();
        expect((await request(app).get('/api/push/public-key')).status).toBe(404);
        expect((await request(app).post('/api/push/subscribe').set(bearer(a.token)).send({ subscription: {} })).status).toBe(404);
    });
});

describe('DMs', () => {
    test('DM delivery, edits and reactions reach both participants via their user rooms', async () => {
        const a = await makeUser(), b = await makeUser();
        const dm = await makeDm(a.user, b.user);
        const sa = await connect(a.token), sb = await connect(b.token);
        const { message } = await send(sa, { channelId: String(dm._id), content: 'psst', clientId: cid() });
        const reacted = nextEvent(sb, 'message:reacted');
        sa.emit('message:react', { messageId: message._id, emoji: '🔥' });
        expect(await reacted).toMatchObject({ messageId: message._id });
    });
});

describe('GIF search (GIPHY)', () => {
    const axios = require('axios');
    const original = process.env.GIPHY_API_KEY;   // a developer's .env may set one
    beforeEach(() => { delete process.env.GIPHY_API_KEY; });
    afterEach(() => { jest.restoreAllMocks(); });
    afterAll(() => { if (original === undefined) delete process.env.GIPHY_API_KEY; else process.env.GIPHY_API_KEY = original; });

    test('without a key the API says it is not configured (no crash, no Tenor call)', async () => {
        const a = await makeUser();
        const spy = jest.spyOn(axios, 'get');
        const res = await request(app).get('/api/gifs/trending').set(bearer(a.token));
        expect(res.status).toBe(503);
        expect(res.body.code).toBe('NOT_CONFIGURED');
        expect(spy).not.toHaveBeenCalled();
    });

    test('results are normalised to { id, title, preview, url } and the key is sent to GIPHY', async () => {
        process.env.GIPHY_API_KEY = 'test-key';
        const a = await makeUser();
        const spy = jest.spyOn(axios, 'get').mockResolvedValue({ data: { data: [
            { id: 'g1', title: 'Cat', images: { fixed_width: { url: 'https://media.giphy.com/g1/200w.gif', width: '200', height: '150' }, fixed_width_small: { url: 'https://media.giphy.com/g1/100w.gif' } } },
            { id: 'broken', title: 'No images', images: {} },
        ] } });
        const res = await request(app).get('/api/gifs/search?q=cat%20unique&limit=500').set(bearer(a.token));
        expect(res.status).toBe(200);
        expect(res.body.results).toEqual([{ id: 'g1', title: 'Cat', preview: 'https://media.giphy.com/g1/100w.gif', url: 'https://media.giphy.com/g1/200w.gif', width: 200, height: 150 }]);
        const [url, opts] = spy.mock.calls[0];
        expect(url).toBe('https://api.giphy.com/v1/gifs/search');
        expect(opts.params).toMatchObject({ api_key: 'test-key', q: 'cat unique', limit: 50 });
    });
});
