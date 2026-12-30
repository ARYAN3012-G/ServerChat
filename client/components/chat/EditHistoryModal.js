'use client';

import { useEffect, useState } from 'react';
import api from '../../services/api';
import Modal from './Modal';

/** Every earlier version of an edited message, newest first. */
export default function EditHistoryModal({ messageId, onClose }) {
    const [data, setData] = useState(null);
    const [error, setError] = useState('');

    useEffect(() => {
        api.get(`/messages/${messageId}/history`)
            .then(({ data: d }) => setData(d))
            .catch(e => setError(e.response?.data?.message || 'Could not load history'));
    }, [messageId]);

    const fmt = (d) => new Date(d).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });

    return (
        <Modal title="Edit history" onClose={onClose}>
            {error && <p className="text-sm text-red-400">{error}</p>}
            {!data && !error && <div className="w-5 h-5 border-2 border-indigo-500/30 border-t-indigo-500 rounded-full animate-spin mx-auto" />}
            {data && (
                <ol className="space-y-3">
                    <li className="rounded-xl border border-indigo-500/30 bg-indigo-500/5 p-3">
                        <p className="text-[10px] uppercase tracking-wider text-indigo-300 mb-1">Current · {fmt(data.current.editedAt)}</p>
                        <p className="text-sm text-white/80 whitespace-pre-wrap break-words">{data.current.content}</p>
                    </li>
                    {data.history.map((v, i) => (
                        <li key={i} className="rounded-xl border border-white/5 bg-dark-950/60 p-3">
                            <p className="text-[10px] uppercase tracking-wider text-white/30 mb-1">{i === data.history.length - 1 ? 'Original' : 'Earlier'} · {fmt(v.editedAt)}</p>
                            <p className="text-sm text-white/60 whitespace-pre-wrap break-words">{v.content}</p>
                        </li>
                    ))}
                </ol>
            )}
        </Modal>
    );
}
