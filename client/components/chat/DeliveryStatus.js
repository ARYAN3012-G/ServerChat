'use client';

import { useState, useEffect, useRef } from 'react';
import { FiCheck, FiClock, FiAlertCircle, FiEye } from 'react-icons/fi';
import api from '../../services/api';

/**
 * Ticks on your own messages:
 *   clock        sending (waiting for the server's acknowledgement)
 *   one tick     sent (stored on the server)
 *   two ticks    seen by someone else
 *   red          failed, with Retry / Discard
 * With Pro (showReaders), the ticks are a button that lists who read the message and when.
 */
export default function DeliveryStatus({ message, userId, onRetry, onDiscard, showReaders = false }) {
    const senderId = message.sender?._id || message.sender;
    if (String(senderId) !== String(userId)) return null;

    if (message.status === 'sending') {
        return <span className="text-white/30 flex items-center" title="Sending…" aria-label="Sending"><FiClock className="w-3 h-3" /></span>;
    }
    if (message.status === 'failed') {
        return (
            <span className="flex items-center gap-1.5 text-red-400 text-[11px]" role="alert">
                <FiAlertCircle className="w-3 h-3" /> {message.error || 'Not sent'}
                <button onClick={() => onRetry?.(message.clientId)} className="underline hover:text-red-300">Retry</button>
                <button onClick={() => onDiscard?.(message.clientId)} className="text-white/30 hover:text-white">Discard</button>
            </span>
        );
    }
    const seen = (message.readBy || []).some(r => String(r.user?._id || r.user) !== String(userId));
    const ticks = seen
        ? <span className="text-indigo-400 flex" title="Seen" aria-label="Seen"><FiCheck className="w-3 h-3 -mr-1.5" /><FiCheck className="w-3 h-3" /></span>
        : <span className="text-white/30 flex" title="Sent" aria-label="Sent"><FiCheck className="w-3 h-3" /></span>;
    if (!showReaders || !message._id) return ticks;
    return <ReadersButton messageId={message._id}>{ticks}</ReadersButton>;
}

function ReadersButton({ messageId, children }) {
    const [open, setOpen] = useState(false);
    const [readers, setReaders] = useState(null);
    const [error, setError] = useState(null);
    const ref = useRef(null);

    useEffect(() => {
        if (!open) return;
        let cancelled = false;
        setReaders(null); setError(null);
        api.get(`/messages/${messageId}/readers`)
            .then(({ data }) => { if (!cancelled) setReaders(data.readers || []); })
            .catch((e) => { if (!cancelled) setError(e.response?.data?.message || 'Could not load read receipts'); });
        const close = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
        document.addEventListener('mousedown', close);
        return () => { cancelled = true; document.removeEventListener('mousedown', close); };
    }, [open, messageId]);

    return (
        <span ref={ref} className="relative inline-flex">
            <button type="button" onClick={() => setOpen(o => !o)} aria-label="Who read this" title="Who read this (Pro)"
                className="flex items-center gap-1 rounded px-0.5 hover:bg-white/10">
                {children}<FiEye className="w-3 h-3 text-amber-400/70" />
            </button>
            {open && (
                <span role="dialog" aria-label="Read by"
                    className="absolute z-50 top-5 left-0 w-56 max-h-64 overflow-y-auto rounded-xl bg-dark-800 border border-white/10 shadow-2xl p-2 text-xs">
                    <span className="block px-1 pb-1.5 text-[10px] font-bold uppercase tracking-wider text-amber-400/80">Read by</span>
                    {error ? <span className="block px-1 py-1 text-red-300">{error}</span>
                        : readers === null ? <span className="block px-1 py-1 text-white/40">Loading…</span>
                        : readers.length === 0 ? <span className="block px-1 py-1 text-white/40">Nobody yet</span>
                        : readers.map(r => (
                            <span key={r._id} className="flex items-center justify-between gap-2 px-1 py-1 rounded hover:bg-white/5">
                                <span className="text-white/80 truncate">{r.username}</span>
                                <span className="text-white/30 shrink-0">{new Date(r.readAt).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}</span>
                            </span>
                        ))}
                </span>
            )}
        </span>
    );
}
