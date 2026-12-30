'use client';

import { useEffect, useRef, useState } from 'react';
import toast from 'react-hot-toast';
import { FiHash, FiTrash2, FiUpload, FiCopy, FiUserX, FiClock, FiSlash, FiRefreshCw } from 'react-icons/fi';
import api from '../services/api';
import { outranks, isTimedOut } from '../utils/chat';

const card = 'bg-dark-950/50 border border-white/5 rounded-xl';
const select = 'bg-dark-900 border border-white/10 rounded-lg px-2 py-1 text-xs text-white outline-none focus:border-indigo-500/50';
const fmt = (d) => new Date(d).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });

// ── Channels: who can post, slow mode ─────────────────────────

const SLOW_MODES = [0, 5, 10, 30, 60, 300, 900, 3600];
const slowLabel = (s) => (s === 0 ? 'Off' : s < 60 ? `${s}s` : s < 3600 ? `${s / 60}m` : `${s / 3600}h`);
const POST_ROLES = [
    { value: 'member', label: 'Everyone' },
    { value: 'moderator', label: 'Moderators+' },
    { value: 'admin', label: 'Admins only' },
];

export function ChannelsTab({ server, onServerUpdate }) {
    const channels = (server?.channels || []).filter(c => c.type === 'text');
    const save = async (channel, patch) => {
        try {
            const { data } = await api.put(`/channels/${channel._id}`, patch);
            onServerUpdate?.({ ...server, channels: server.channels.map(c => (c._id === channel._id ? { ...c, ...data.channel } : c)) });
            toast.success(`#${channel.name} updated`);
        } catch (e) {
            toast.error(e.response?.data?.message || 'Update failed');
        }
    };
    return (
        <div className="space-y-2">
            <p className="text-xs text-white/30 mb-3">Choose who can post in each channel and how often members may send messages. Moderators are never slowed down.</p>
            {channels.map(ch => (
                <div key={ch._id} className={`${card} px-3 py-2.5 flex flex-wrap items-center gap-3`}>
                    <div className="flex items-center gap-1.5 flex-1 min-w-[120px]">
                        <FiHash className="w-3.5 h-3.5 text-white/30" />
                        <span className="text-sm text-white truncate">{ch.name}</span>
                    </div>
                    <label className="flex items-center gap-1.5 text-[11px] text-white/40">
                        Can post
                        <select className={select} value={ch.postRole || 'member'} onChange={e => save(ch, { postRole: e.target.value })}>
                            {POST_ROLES.map(r => <option key={r.value} value={r.value}>{r.label}</option>)}
                        </select>
                    </label>
                    <label className="flex items-center gap-1.5 text-[11px] text-white/40">
                        Slow mode
                        <select className={select} value={ch.slowMode || 0} onChange={e => save(ch, { slowMode: Number(e.target.value) })}>
                            {SLOW_MODES.map(s => <option key={s} value={s}>{slowLabel(s)}</option>)}
                        </select>
                    </label>
                </div>
            ))}
            {channels.length === 0 && <p className="text-xs text-white/25">No text channels.</p>}
        </div>
    );
}

// ── Custom emoji ──────────────────────────────────────────────

export function EmojiTab({ server, onServerUpdate }) {
    const [name, setName] = useState('');
    const [busy, setBusy] = useState(false);
    const fileRef = useRef(null);
    const emojis = server?.emojis || [];

    const upload = async () => {
        const file = fileRef.current?.files?.[0];
        const clean = name.trim().toLowerCase();
        if (!file || !/^[a-z0-9_]{2,32}$/.test(clean)) {
            toast.error('Pick an image and a name (2-32 lowercase letters, numbers or _)');
            return;
        }
        if (!file.type.startsWith('image/') || file.size > 512 * 1024) {
            toast.error('Emoji must be an image under 512 KB');
            return;
        }
        setBusy(true);
        try {
            const form = new FormData();
            form.append('file', file);
            const { data: up } = await api.post('/upload', form, { headers: { 'Content-Type': 'multipart/form-data' } });
            const { data } = await api.post(`/servers/${server._id}/emojis`, { name: clean, url: up.url });
            onServerUpdate?.({ ...server, emojis: [...emojis, data.emoji] });
            setName('');
            if (fileRef.current) fileRef.current.value = '';
            toast.success(`:${clean}: added`);
        } catch (e) {
            toast.error(e.response?.data?.message || 'Upload failed');
        }
        setBusy(false);
    };

    const remove = async (emoji) => {
        try {
            await api.delete(`/servers/${server._id}/emojis/${emoji._id}`);
            onServerUpdate?.({ ...server, emojis: emojis.filter(e => e._id !== emoji._id) });
        } catch (e) {
            toast.error(e.response?.data?.message || 'Delete failed');
        }
    };

    return (
        <div className="space-y-4">
            <div className={`${card} p-4`}>
                <p className="text-xs text-white/40 mb-3">Members type <code className="text-indigo-300">:name:</code> to use an emoji. Up to 50 per server.</p>
                <div className="flex flex-col sm:flex-row gap-2">
                    <input ref={fileRef} type="file" accept="image/png,image/gif,image/webp,image/jpeg" className="text-xs text-white/50 file:mr-2 file:rounded-lg file:border-0 file:bg-white/10 file:px-3 file:py-1.5 file:text-xs file:text-white" />
                    <input value={name} onChange={e => setName(e.target.value)} placeholder="name" maxLength={32}
                        className="flex-1 bg-dark-900 border border-white/10 rounded-lg px-3 py-1.5 text-xs text-white outline-none" />
                    <button onClick={upload} disabled={busy} className="px-3 py-1.5 bg-indigo-500 hover:bg-indigo-600 rounded-lg text-xs text-white flex items-center gap-1 disabled:opacity-40">
                        <FiUpload className="w-3.5 h-3.5" /> {busy ? 'Uploading…' : 'Add'}
                    </button>
                </div>
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                {emojis.map(e => (
                    <div key={e._id} className={`${card} flex items-center gap-2 px-2.5 py-2`}>
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img src={e.url} alt={e.name} className="w-7 h-7 object-contain" />
                        <span className="text-xs text-white/70 truncate flex-1">:{e.name}:</span>
                        <button onClick={() => remove(e)} aria-label={`Delete ${e.name}`} className="text-white/20 hover:text-red-400"><FiTrash2 className="w-3.5 h-3.5" /></button>
                    </div>
                ))}
            </div>
            {emojis.length === 0 && <p className="text-xs text-white/25">No custom emoji yet.</p>}
        </div>
    );
}

// ── Bans ──────────────────────────────────────────────────────

export function BansTab({ server }) {
    const [bans, setBans] = useState(null);
    const load = () => api.get(`/servers/${server._id}/bans`).then(({ data }) => setBans(data.bans)).catch(() => setBans([]));
    useEffect(() => { load(); }, [server?._id]);

    const unban = async (userId) => {
        try {
            await api.delete(`/servers/${server._id}/bans/${userId}`);
            setBans(b => b.filter(x => (x.user?._id || x.user) !== userId));
            toast.success('Unbanned');
        } catch (e) {
            toast.error(e.response?.data?.message || 'Failed');
        }
    };

    if (!bans) return <div className="w-5 h-5 border-2 border-indigo-500/30 border-t-indigo-500 rounded-full animate-spin mx-auto" />;
    return (
        <div className="space-y-2">
            {bans.length === 0 && <p className="text-xs text-white/25">Nobody is banned.</p>}
            {bans.map(b => (
                <div key={b.user?._id || b.user} className={`${card} px-3 py-2.5 flex items-center gap-3`}>
                    <FiSlash className="w-4 h-4 text-red-400" />
                    <div className="flex-1 min-w-0">
                        <p className="text-sm text-white truncate">{b.user?.username || 'Unknown user'}</p>
                        <p className="text-[10px] text-white/30 truncate">
                            {b.reason ? `“${b.reason}” · ` : ''}by {b.bannedBy?.username || '—'} · {fmt(b.bannedAt)}
                        </p>
                    </div>
                    <button onClick={() => unban(b.user?._id || b.user)} className="px-2.5 py-1 rounded-lg bg-white/5 hover:bg-white/10 text-[11px] text-white/60">Unban</button>
                </div>
            ))}
        </div>
    );
}

// ── Audit log ─────────────────────────────────────────────────

const ACTION_TEXT = {
    'member.kick': 'kicked', 'member.ban': 'banned', 'member.unban': 'unbanned', 'member.timeout': 'timed out',
    'member.role': 'changed the role of', 'message.delete': 'deleted a message from', 'message.pin': 'pinned a message from',
    'message.unpin': 'unpinned a message from', 'channel.update': 'updated channel', 'invite.create': 'created an invite',
    'invite.revoke': 'revoked an invite', 'emoji.create': 'added emoji', 'emoji.delete': 'removed emoji',
};

function describe(e) {
    const d = e.details || {};
    if (e.action === 'member.role') return `${d.from} → ${d.to}`;
    if (e.action === 'member.timeout') return d.minutes ? `for ${d.minutes} min` : '(lifted)';
    if (e.action === 'channel.update') return Object.entries(d).map(([k, v]) => `${k}: ${v}`).join(', ');
    if (e.action.startsWith('emoji.')) return `:${d.name}:`;
    if (e.action.startsWith('invite.')) return d.code;
    return d.reason ? `“${d.reason}”` : '';
}

export function AuditTab({ server }) {
    const [entries, setEntries] = useState([]);
    const [hasMore, setHasMore] = useState(false);
    const [loading, setLoading] = useState(true);

    const load = async (before) => {
        setLoading(true);
        try {
            const { data } = await api.get(`/servers/${server._id}/audit-log`, { params: before ? { before } : {} });
            setEntries(prev => (before ? [...prev, ...data.entries] : data.entries));
            setHasMore(data.hasMore);
        } catch (e) {
            toast.error(e.response?.data?.message || 'Could not load the audit log');
        }
        setLoading(false);
    };
    useEffect(() => { load(); }, [server?._id]);

    return (
        <div className="space-y-2">
            <div className="flex justify-between items-center mb-1">
                <p className="text-xs text-white/30">Moderation actions from the last 90 days.</p>
                <button onClick={() => load()} className="text-white/30 hover:text-white" aria-label="Refresh"><FiRefreshCw className="w-3.5 h-3.5" /></button>
            </div>
            {entries.map(e => (
                <div key={e._id} className={`${card} px-3 py-2`}>
                    <p className="text-xs text-white/80">
                        <strong className="text-white">{e.actor?.username || 'Someone'}</strong> {ACTION_TEXT[e.action] || e.action}{' '}
                        {e.target && <strong className="text-white">{e.target.username}</strong>}
                        {e.channel && <span className="text-indigo-300"> #{e.channel.name}</span>}
                        {' '}<span className="text-white/40">{describe(e)}</span>
                    </p>
                    <p className="text-[10px] text-white/25 mt-0.5">{fmt(e.createdAt)}</p>
                </div>
            ))}
            {!loading && entries.length === 0 && <p className="text-xs text-white/25">No moderation actions yet.</p>}
            {hasMore && (
                <button onClick={() => load(entries[entries.length - 1].createdAt)} disabled={loading}
                    className="w-full py-2 text-xs text-indigo-400 hover:text-indigo-300">Load older</button>
            )}
        </div>
    );
}

// ── Invites: create with limits, list, revoke ─────────────────

const EXPIRY = [{ h: 0, label: 'Never' }, { h: 1, label: '1 hour' }, { h: 24, label: '1 day' }, { h: 168, label: '7 days' }];
const USES = [0, 1, 5, 10, 25, 100];

export function InviteManager({ server, isAdmin, getInviteUrl }) {
    const [expiresIn, setExpiresIn] = useState(24);
    const [maxUses, setMaxUses] = useState(0);
    const [invites, setInvites] = useState(null);

    const load = async () => {
        if (!isAdmin) {
            setInvites((server?.inviteLinks || []).map(l => ({ ...l, expired: (l.expiresAt && new Date(l.expiresAt) < new Date()) || (l.maxUses > 0 && l.uses >= l.maxUses) })));
            return;
        }
        try {
            const { data } = await api.get(`/servers/${server._id}/invites`);
            setInvites(data.invites);
        } catch { setInvites([]); }
    };
    useEffect(() => { load(); }, [server?._id]);

    const create = async () => {
        try {
            const { data } = await api.post(`/servers/${server._id}/invite`, { expiresIn, maxUses });
            navigator.clipboard?.writeText(getInviteUrl(data.code));
            toast.success('Invite created and copied');
            if (isAdmin) load();
            else setInvites(prev => [{ code: data.code, uses: 0, maxUses, expiresAt: data.expiresAt }, ...(prev || [])]);
        } catch (e) {
            toast.error(e.response?.data?.message || 'Could not create invite');
        }
    };

    const revoke = async (code) => {
        try {
            await api.delete(`/servers/${server._id}/invites/${code}`);
            setInvites(list => list.filter(i => i.code !== code));
            toast.success('Invite revoked');
        } catch (e) {
            toast.error(e.response?.data?.message || 'Could not revoke');
        }
    };

    return (
        <div className={`${card} p-4`}>
            <p className="text-xs font-semibold text-white/40 uppercase tracking-wider mb-3">Create an invite link</p>
            <div className="flex flex-wrap items-center gap-3">
                <label className="flex items-center gap-1.5 text-[11px] text-white/40">Expires
                    <select className={select} value={expiresIn} onChange={e => setExpiresIn(Number(e.target.value))}>
                        {EXPIRY.map(x => <option key={x.h} value={x.h}>{x.label}</option>)}
                    </select>
                </label>
                <label className="flex items-center gap-1.5 text-[11px] text-white/40">Max uses
                    <select className={select} value={maxUses} onChange={e => setMaxUses(Number(e.target.value))}>
                        {USES.map(u => <option key={u} value={u}>{u === 0 ? 'No limit' : u}</option>)}
                    </select>
                </label>
                <button onClick={create} className="ml-auto px-3 py-1.5 bg-indigo-500 hover:bg-indigo-600 rounded-lg text-xs text-white">Create link</button>
            </div>
            {invites?.length > 0 && (
                <div className="mt-4 space-y-1.5">
                    {invites.map(inv => (
                        <div key={inv.code} className={`flex items-center gap-2 rounded-lg px-3 py-2 bg-dark-900 ${inv.expired ? 'opacity-50' : ''}`}>
                            <code className="text-xs text-white/60 font-mono">{inv.code}</code>
                            <span className="text-[10px] text-white/30 flex-1 truncate">
                                {inv.uses}{inv.maxUses ? `/${inv.maxUses}` : ''} uses
                                {inv.expiresAt ? ` · ${inv.expired ? 'expired' : `expires ${fmt(inv.expiresAt)}`}` : ' · never expires'}
                                {inv.createdBy?.username ? ` · by ${inv.createdBy.username}` : ''}
                            </span>
                            <button onClick={() => { navigator.clipboard?.writeText(getInviteUrl(inv.code)); toast.success('Copied'); }}
                                aria-label="Copy invite" className="text-indigo-400 hover:text-indigo-300"><FiCopy className="w-3.5 h-3.5" /></button>
                            <button onClick={() => revoke(inv.code)} aria-label="Revoke invite" className="text-white/30 hover:text-red-400"><FiTrash2 className="w-3.5 h-3.5" /></button>
                        </div>
                    ))}
                </div>
            )}
        </div>
    );
}

// ── Per-member moderation buttons (members tab) ───────────────

const TIMEOUTS = [{ m: 5, label: '5 min' }, { m: 60, label: '1 hour' }, { m: 1440, label: '1 day' }, { m: 10080, label: '1 week' }];

export function MemberModActions({ server, member, myRole, onServerUpdate }) {
    const [open, setOpen] = useState(false);
    const target = member.user?._id;
    if (!outranks(myRole, member.role)) return null;
    const canBan = ['owner', 'admin'].includes(myRole);
    const timedOut = isTimedOut(member);

    const timeout = async (minutes) => {
        setOpen(false);
        try {
            const { data } = await api.post(`/servers/${server._id}/members/${target}/timeout`, { minutes });
            onServerUpdate?.({ ...server, members: server.members.map(m => (m.user?._id === target ? { ...m, timeoutUntil: data.until } : m)) });
            toast.success(data.message);
        } catch (e) {
            toast.error(e.response?.data?.message || 'Failed');
        }
    };

    const ban = async () => {
        const reason = window.prompt(`Ban ${member.user?.username}? Optional reason:`, '');
        if (reason === null) return;
        try {
            await api.post(`/servers/${server._id}/bans/${target}`, { reason });
            onServerUpdate?.({ ...server, members: server.members.filter(m => m.user?._id !== target) });
            toast.success('Member banned');
        } catch (e) {
            toast.error(e.response?.data?.message || 'Failed');
        }
    };

    return (
        <div className="relative flex items-center gap-1">
            {timedOut && <span className="text-[9px] px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-400" title={`Until ${fmt(member.timeoutUntil)}`}>timed out</span>}
            <button onClick={() => setOpen(!open)} title="Time out" aria-label="Time out"
                className="p-1.5 rounded-lg bg-white/5 hover:bg-amber-500/20 text-white/20 hover:text-amber-400 transition-colors"><FiClock className="w-3 h-3" /></button>
            {canBan && (
                <button onClick={ban} title="Ban" aria-label="Ban"
                    className="p-1.5 rounded-lg bg-white/5 hover:bg-red-500/20 text-white/20 hover:text-red-400 transition-colors"><FiUserX className="w-3 h-3" /></button>
            )}
            {open && (
                <>
                    <div className="fixed inset-0 z-10" onClick={() => setOpen(false)} />
                    <div className="absolute right-0 top-8 z-20 w-32 rounded-xl border border-white/10 bg-dark-800 p-1 shadow-2xl">
                        {TIMEOUTS.map(t => (
                            <button key={t.m} onClick={() => timeout(t.m)} className="w-full rounded-lg px-2.5 py-1.5 text-left text-xs text-white/70 hover:bg-white/5">{t.label}</button>
                        ))}
                        {timedOut && <button onClick={() => timeout(0)} className="w-full rounded-lg px-2.5 py-1.5 text-left text-xs text-emerald-400 hover:bg-white/5">Remove timeout</button>}
                    </div>
                </>
            )}
        </div>
    );
}
