// Small helpers shared by the chat UI.

export const RANK = { member: 0, moderator: 1, admin: 2, owner: 3 };
export const atLeast = (role, minimum) => (RANK[role] ?? -1) >= RANK[minimum];
export const outranks = (a, b) => (RANK[a] ?? -1) > (RANK[b] ?? -1);

export const myServerRole = (server, userId) =>
    (server?.members || []).find(m => String(m.user?._id || m.user) === String(userId))?.role || null;

export const isTimedOut = (member) => Boolean(member?.timeoutUntil && new Date(member.timeoutUntil) > new Date());

/** Cloudinary images can be resized on the fly: request a small version for previews. */
export function thumbUrl(url, width = 480) {
    if (typeof url !== 'string' || !url.includes('res.cloudinary.com') || !url.includes('/upload/')) return url;
    if (/\/upload\/[^/]*w_\d+/.test(url)) return url;
    return url.replace('/upload/', `/upload/c_limit,w_${width},q_auto,f_auto/`);
}

export const formatBytes = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(0)} KB` : `${(n / 1048576).toFixed(1)} MB`);

export const isDirect = (channel) => channel?.type === 'dm' || channel?.type === 'group_dm';

/** "in 5 minutes", "tomorrow 9 AM" presets for reminders and scheduling. */
export function presetTimes(now = new Date()) {
    const at = (h, m = 0, addDays = 0) => {
        const d = new Date(now);
        d.setDate(d.getDate() + addDays);
        d.setHours(h, m, 0, 0);
        return d;
    };
    const tomorrow9 = at(9, 0, 1);
    return [
        { label: 'In 20 minutes', date: new Date(now.getTime() + 20 * 60000) },
        { label: 'In 1 hour', date: new Date(now.getTime() + 60 * 60000) },
        { label: 'In 3 hours', date: new Date(now.getTime() + 3 * 60 * 60000) },
        { label: 'Tomorrow 9:00 AM', date: tomorrow9 },
    ];
}

/** Value for <input type="datetime-local"> in local time. */
export function toLocalInput(date) {
    const d = new Date(date);
    const pad = (x) => String(x).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** ServerChat Pro on the client (site admins always have it; the server enforces the real limits). */
export const isProUser = (user) => user?.role === 'admin' || user?.subscription?.tier === 'pro';

/** HD Screen Share: Pro 1080p / 30 fps, Free capped at 720p / 15 fps. */
export function screenShareVideo(user) {
    return isProUser(user)
        ? { cursor: 'always', width: { ideal: 1920, max: 1920 }, height: { ideal: 1080, max: 1080 }, frameRate: { ideal: 30, max: 30 } }
        : { cursor: 'always', width: { ideal: 1280, max: 1280 }, height: { ideal: 720, max: 720 }, frameRate: { ideal: 15, max: 15 } };
}
