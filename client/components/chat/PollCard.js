'use client';

import { FiBarChart2, FiCheck } from 'react-icons/fi';

/** A poll message: live results, your vote highlighted, closed polls read-only. */
export default function PollCard({ message, userId, onVote }) {
    const poll = message.poll;
    if (!poll?.options?.length) return null;
    const total = poll.options.reduce((n, o) => n + (o.votes?.length || 0), 0);
    const closed = poll.closesAt && new Date(poll.closesAt) < new Date();
    const pending = Boolean(message.status);
    const voters = new Set(poll.options.flatMap(o => (o.votes || []).map(String)));

    return (
        <div className="mt-2 max-w-md rounded-xl border border-white/10 bg-white/[0.03] p-3">
            <div className="flex items-center gap-2 mb-2">
                <FiBarChart2 className="w-4 h-4 text-indigo-400" />
                <p className="text-sm font-semibold text-white">{poll.question}</p>
            </div>
            <div className="space-y-1.5">
                {poll.options.map((opt, i) => {
                    const count = opt.votes?.length || 0;
                    const pct = total ? Math.round((count / total) * 100) : 0;
                    const mine = (opt.votes || []).some(v => String(v) === String(userId));
                    return (
                        <button key={i} disabled={closed || pending} onClick={() => onVote?.(message._id, i)}
                            className={`relative w-full overflow-hidden rounded-lg border text-left transition-colors disabled:cursor-default ${mine ? 'border-indigo-500/60' : 'border-white/10 hover:border-white/25'}`}>
                            <div className={`absolute inset-y-0 left-0 ${mine ? 'bg-indigo-500/30' : 'bg-white/[0.06]'} transition-all`} style={{ width: `${pct}%` }} />
                            <div className="relative flex items-center gap-2 px-3 py-1.5 text-xs">
                                {mine && <FiCheck className="w-3.5 h-3.5 text-indigo-300 flex-shrink-0" />}
                                <span className="flex-1 text-white/80 truncate">{opt.text}</span>
                                <span className="text-white/40 tabular-nums">{count} · {pct}%</span>
                            </div>
                        </button>
                    );
                })}
            </div>
            <p className="mt-2 text-[10px] text-white/30">
                {voters.size} {voters.size === 1 ? 'voter' : 'voters'}
                {poll.multi ? ' · multiple choice' : ''}
                {' · '}
                {closed ? 'Poll closed' : `Closes ${new Date(poll.closesAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}`}
            </p>
        </div>
    );
}
