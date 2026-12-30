// Load-test fixture: N users who all belong to one server with one text channel.
// Prints {channelId, tokens[]} for loadtest/run.js. Never run against production data.
//   docker compose exec -T server node scripts/loadtest-seed.js 1000 > loadtest/seed.json
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const User = require('../models/User');
const Server = require('../models/Server');
const Channel = require('../models/Channel');

(async () => {
    const n = Number(process.argv[2] || 1000);
    if (process.env.NODE_ENV === 'production' && !process.env.ALLOW_LOADTEST_SEED) {
        throw new Error('Refusing to seed in production (set ALLOW_LOADTEST_SEED=1 for a disposable database).');
    }
    await mongoose.connect(process.env.MONGODB_URI);
    await Promise.all([User.deleteMany({ email: /@loadtest\.local$/ }), Server.deleteMany({ name: 'loadtest' })]);

    // insertMany skips the bcrypt pre-save hook: these users never log in, they use signed tokens.
    const users = await User.insertMany(Array.from({ length: n }, (_, i) => ({
        username: `lt_user_${i}`, email: `lt_user_${i}@loadtest.local`, password: 'x'.repeat(60),
    })));
    const owner = users[0]._id;
    const members = users.map(u => ({ user: u._id, role: 'member' }));
    const server = await Server.create({ name: 'loadtest', owner, members });
    const channel = await Channel.create({ name: 'general', type: 'text', server: server._id, owner, members: [{ user: owner, role: 'owner' }] });
    server.channels.push(channel._id);
    await server.save();

    const tokens = users.map(u => jwt.sign({ id: u._id, username: u.username, role: 'user' }, process.env.JWT_SECRET, { expiresIn: '2h' }));
    process.stdout.write(JSON.stringify({ channelId: String(channel._id), tokens }));
    await mongoose.disconnect();
})().catch(error => { console.error(error); process.exit(1); });
