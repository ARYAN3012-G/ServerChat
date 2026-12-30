'use client';

import { useState } from 'react';
import { FiPlus, FiTrash2 } from 'react-icons/fi';
import Modal, { inputClass, primaryButton } from './Modal';

const DURATIONS = [{ h: 1, label: '1 hour' }, { h: 24, label: '1 day' }, { h: 72, label: '3 days' }, { h: 168, label: '1 week' }];

export default function CreatePollModal({ onClose, onCreate }) {
    const [question, setQuestion] = useState('');
    const [options, setOptions] = useState(['', '']);
    const [multi, setMulti] = useState(false);
    const [durationHours, setDurationHours] = useState(24);
    const [busy, setBusy] = useState(false);

    const filled = options.map(o => o.trim()).filter(Boolean);
    const duplicate = new Set(filled.map(o => o.toLowerCase())).size !== filled.length;
    const valid = question.trim() && filled.length >= 2 && !duplicate;

    const submit = async () => {
        if (!valid || busy) return;
        setBusy(true);
        const ok = await onCreate({ question: question.trim(), options: filled, multi, durationHours });
        setBusy(false);
        if (ok) onClose();
    };

    return (
        <Modal title="Create a poll" onClose={onClose}>
            <label className="text-[11px] font-semibold text-white/40 uppercase tracking-wider">Question</label>
            <input value={question} onChange={e => setQuestion(e.target.value)} maxLength={300} autoFocus
                placeholder="Where should we go for the team lunch?" className={`${inputClass} mt-1.5 mb-4`} />

            <label className="text-[11px] font-semibold text-white/40 uppercase tracking-wider">Options</label>
            <div className="mt-1.5 space-y-2">
                {options.map((opt, i) => (
                    <div key={i} className="flex gap-2">
                        <input value={opt} maxLength={100} placeholder={`Option ${i + 1}`} className={inputClass}
                            onChange={e => setOptions(options.map((o, j) => (j === i ? e.target.value : o)))} />
                        {options.length > 2 && (
                            <button onClick={() => setOptions(options.filter((_, j) => j !== i))} aria-label="Remove option"
                                className="p-2 rounded-lg text-white/30 hover:text-red-400 hover:bg-red-500/10"><FiTrash2 className="w-4 h-4" /></button>
                        )}
                    </div>
                ))}
            </div>
            {options.length < 10 && (
                <button onClick={() => setOptions([...options, ''])} className="mt-2 flex items-center gap-1 text-xs text-indigo-400 hover:text-indigo-300">
                    <FiPlus className="w-3.5 h-3.5" /> Add option
                </button>
            )}
            {duplicate && <p className="mt-2 text-xs text-red-400">Options must be different.</p>}

            <div className="mt-4 flex flex-wrap items-center gap-4">
                <label className="flex items-center gap-2 text-xs text-white/60 cursor-pointer">
                    <input type="checkbox" checked={multi} onChange={e => setMulti(e.target.checked)} className="accent-indigo-500" />
                    Allow multiple answers
                </label>
                <label className="flex items-center gap-2 text-xs text-white/60">
                    Closes in
                    <select value={durationHours} onChange={e => setDurationHours(Number(e.target.value))}
                        className="bg-dark-950 border border-white/10 rounded-lg px-2 py-1 text-xs text-white outline-none">
                        {DURATIONS.map(d => <option key={d.h} value={d.h}>{d.label}</option>)}
                    </select>
                </label>
            </div>

            <div className="mt-5 flex justify-end gap-2">
                <button onClick={onClose} className="px-4 py-2 text-sm text-white/40 hover:text-white">Cancel</button>
                <button onClick={submit} disabled={!valid || busy} className={primaryButton}>{busy ? 'Posting…' : 'Post poll'}</button>
            </div>
        </Modal>
    );
}
