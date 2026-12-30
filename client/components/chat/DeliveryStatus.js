'use client';

import { FiCheck, FiClock, FiAlertCircle } from 'react-icons/fi';

/**
 * Ticks on your own messages:
 *   clock        sending (waiting for the server's acknowledgement)
 *   one tick     sent (stored on the server)
 *   two ticks    seen by someone else
 *   red          failed, with Retry / Discard
 */
export default function DeliveryStatus({ message, userId, onRetry, onDiscard }) {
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
    if (seen) {
        return (
            <span className="text-indigo-400 flex" title="Seen" aria-label="Seen">
                <FiCheck className="w-3 h-3 -mr-1.5" /><FiCheck className="w-3 h-3" />
            </span>
        );
    }
    return <span className="text-white/30 flex" title="Sent" aria-label="Sent"><FiCheck className="w-3 h-3" /></span>;
}
