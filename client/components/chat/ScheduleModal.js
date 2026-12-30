'use client';

import { useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import { FiClock, FiTrash2, FiBell } from 'react-icons/fi';
import api from '../../services/api';
import Modal, { inputClass, primaryButton } from './Modal';
import { presetTimes, toLocalInput } from '../../utils/chat';

/**
 * Schedule the typed message for later, and see / cancel everything you have scheduled
 * (messages and reminders).
 */
export default function ScheduleModal({ channelId, channelName, initialContent = '', onClose, onScheduled }) {
    const [content, setContent] = useState(initialContent);
    const [when, setWhen] = useState(toLocalInput(presetTimes()[1].date));
    const [busy, setBusy] = useState(false);
    const [pending, setPending] = useState([]);

    const load = async () => {
        try {
            const { data } = await api.get('/scheduled');
            setPending(data.scheduled || []);
        } catch { /* list is optional */ }
    };
    useEffect(() => { load(); }, []);

    const schedule = async () => {
        if (!content.trim() || busy) return;
        setBusy(true);
        try {
            await api.post('/scheduled', { kind: 'message', channelId, content: content.trim(), sendAt: new Date(when).toISOString() });
            toast.success(`Scheduled for ${new Date(when).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}`);
            onScheduled?.();
            onClose();
        } catch (e) {
            toast.error(e.response?.data?.message || 'Could not schedule');
        }
        setBusy(false);
    };

    const cancel = async (id) => {
        try {
            await api.delete(`/scheduled/${id}`);
            setPending(p => p.filter(x => x._id !== id));
        } catch (e) {
            toast.error(e.response?.data?.message || 'Could not cancel');
        }
    };

    return (
        <Modal title={`Schedule a message${channelName ? ` in #${channelName}` : ''}`} onClose={onClose} width="max-w-[480px]">
            <textarea value={content} onChange={e => setContent(e.target.value)} rows={3} maxLength={4000} autoFocus
                placeholder="Message to send later" className={`${inputClass} resize-none`} />
            <div className="mt-3 flex flex-wrap gap-2">
                {presetTimes().map(p => (
                    <button key={p.label} onClick={() => setWhen(toLocalInput(p.date))}
                        className="px-2.5 py-1 rounded-lg bg-white/5 hover:bg-white/10 text-[11px] text-white/60">{p.label}</button>
                ))}
            </div>
            <input type="datetime-local" value={when} min={toLocalInput(new Date(Date.now() + 60000))}
                onChange={e => setWhen(e.target.value)} className={`${inputClass} mt-3`} />
            <div className="mt-4 flex justify-end gap-2">
                <button onClick={onClose} className="px-4 py-2 text-sm text-white/40 hover:text-white">Cancel</button>
                <button onClick={schedule} disabled={!content.trim() || busy} className={primaryButton}>{busy ? 'Scheduling…' : 'Schedule'}</button>
            </div>

            <div className="mt-6 border-t border-white/5 pt-4">
                <p className="text-[11px] font-semibold text-white/40 uppercase tracking-wider mb-2">Your scheduled items</p>
                {pending.length === 0 && <p className="text-xs text-white/25">Nothing scheduled.</p>}
                <div className="space-y-2">
                    {pending.map(item => (
                        <div key={item._id} className="flex items-start gap-2 rounded-xl bg-dark-950/60 border border-white/5 px-3 py-2">
                            {item.kind === 'reminder' ? <FiBell className="w-3.5 h-3.5 mt-0.5 text-amber-400" /> : <FiClock className="w-3.5 h-3.5 mt-0.5 text-indigo-400" />}
                            <div className="min-w-0 flex-1">
                                <p className="text-xs text-white/80 truncate">{item.content || 'Reminder'}</p>
                                <p className="text-[10px] text-white/30">
                                    {item.kind === 'reminder' ? 'Reminder' : `#${item.channel?.name || 'channel'}`} · {new Date(item.sendAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}
                                </p>
                            </div>
                            <button onClick={() => cancel(item._id)} aria-label="Cancel" className="p-1 rounded text-white/30 hover:text-red-400"><FiTrash2 className="w-3.5 h-3.5" /></button>
                        </div>
                    ))}
                </div>
            </div>
        </Modal>
    );
}

/** "Remind me about this message" presets, shown from a message's hover toolbar. */
export function ReminderMenu({ message, channelId, onClose }) {
    const remind = async (date, label) => {
        try {
            await api.post('/scheduled', {
                kind: 'reminder', channelId, messageId: message._id, sendAt: date.toISOString(),
                content: (message.content || '').slice(0, 200),
            });
            toast.success(`I'll remind you ${label.toLowerCase()}`);
        } catch (e) {
            toast.error(e.response?.data?.message || 'Could not set reminder');
        }
        onClose();
    };
    return (
        <>
            <div className="fixed inset-0 z-40" onClick={onClose} />
            <div className="absolute right-0 top-8 z-50 w-44 rounded-xl border border-white/10 bg-dark-800 p-1 shadow-2xl">
                <p className="px-2 py-1 text-[9px] font-semibold uppercase text-white/30">Remind me</p>
                {presetTimes().map(p => (
                    <button key={p.label} onClick={() => remind(p.date, p.label)}
                        className="w-full rounded-lg px-2.5 py-1.5 text-left text-xs text-white/70 hover:bg-white/5 hover:text-white">{p.label}</button>
                ))}
            </div>
        </>
    );
}
