'use client';

import { useEffect, useRef } from 'react';
import { motion } from 'framer-motion';
import { FiX } from 'react-icons/fi';

/** Shared dialog shell used by the chat feature modals. */
export default function Modal({ title, onClose, children, width = 'max-w-[440px]' }) {
    // Escape closes the dialog (latest onClose, without re-binding on every render)
    const closeRef = useRef(onClose);
    closeRef.current = onClose;
    useEffect(() => {
        const onKey = (e) => { if (e.key === 'Escape') closeRef.current?.(); };
        document.addEventListener('keydown', onKey);
        return () => document.removeEventListener('keydown', onKey);
    }, []);
    return (
        <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
            className="fixed inset-0 bg-black/60 backdrop-blur-sm flex items-center justify-center z-[90] p-3" onClick={onClose}>
            <motion.div initial={{ scale: 0.95, opacity: 0 }} animate={{ scale: 1, opacity: 1 }}
                role="dialog" aria-modal="true" aria-label={title}
                className={`bg-dark-800 border border-white/10 rounded-2xl w-full ${width} max-h-[85vh] flex flex-col shadow-2xl`}
                onClick={(e) => e.stopPropagation()}>
                <div className="flex items-center justify-between px-5 py-3 border-b border-white/5">
                    <h2 className="text-sm font-semibold text-white">{title}</h2>
                    <button onClick={onClose} aria-label="Close" className="p-1.5 rounded-lg hover:bg-white/10 text-white/40 hover:text-white">
                        <FiX className="w-4 h-4" />
                    </button>
                </div>
                <div className="p-5 overflow-y-auto">{children}</div>
            </motion.div>
        </motion.div>
    );
}

export const inputClass = 'w-full bg-dark-950 border border-white/10 rounded-xl px-3 py-2 text-sm text-white outline-none focus:border-indigo-500/60 placeholder-white/20';
export const primaryButton = 'px-4 py-2 bg-indigo-500 hover:bg-indigo-600 text-white rounded-xl text-sm font-semibold disabled:opacity-40 disabled:cursor-not-allowed transition-colors';
