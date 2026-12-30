'use client';

import { useState, useEffect, useRef } from 'react';
import { FiPlus } from 'react-icons/fi';

/**
 * Extra composer buttons (GIF, games, poll, schedule, ...).
 * Wide screens (xl and up): shown inline. Narrower screens: collected under one "+" menu,
 * so the text box keeps its room and nothing is cut off at the edge.
 * tools: [{ key, label, icon: <Icon/>, onClick, hover: 'hover:text-emerald-400' }]
 */
export default function ComposerTools({ tools }) {
    const [open, setOpen] = useState(false);
    const ref = useRef(null);

    useEffect(() => {
        if (!open) return;
        const close = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
        const esc = (e) => { if (e.key === 'Escape') setOpen(false); };
        document.addEventListener('mousedown', close);
        document.addEventListener('touchstart', close);
        document.addEventListener('keydown', esc);
        return () => {
            document.removeEventListener('mousedown', close);
            document.removeEventListener('touchstart', close);
            document.removeEventListener('keydown', esc);
        };
    }, [open]);

    if (!tools.length) return null;

    return (
        <>
            {/* Inline on wide screens */}
            <div className="hidden xl:flex items-center flex-shrink-0">
                {tools.map(t => (
                    <button key={t.key} type="button" onClick={t.onClick} title={t.label} aria-label={t.label}
                        className={`text-white/30 ${t.hover || 'hover:text-white'} transition-colors mr-2 flex items-center flex-shrink-0`}>
                        {t.icon}
                    </button>
                ))}
            </div>

            {/* "+" menu on narrower screens */}
            <div ref={ref} className="relative xl:hidden flex-shrink-0 mr-1 sm:mr-2">
                <button type="button" onClick={() => setOpen(o => !o)} aria-label="More options" aria-expanded={open} aria-haspopup="menu" title="More"
                    className={`w-7 h-7 rounded-full flex items-center justify-center transition-colors ${open ? 'bg-indigo-500 text-white rotate-45' : 'bg-white/10 text-white/60 hover:text-white'}`}
                    style={{ transitionProperty: 'transform, background-color, color' }}>
                    <FiPlus className="w-4 h-4" />
                </button>
                {open && (
                    <div role="menu" className="absolute bottom-11 left-0 z-50 min-w-[190px] py-1.5 rounded-xl bg-dark-800 border border-white/10 shadow-2xl">
                        {tools.map(t => (
                            <button key={t.key} type="button" role="menuitem"
                                onClick={() => { setOpen(false); t.onClick(); }}
                                className="w-full flex items-center gap-3 px-3 py-2.5 text-sm text-white/80 hover:bg-white/5 hover:text-white text-left">
                                <span className="w-6 flex justify-center text-white/60">{t.icon}</span>
                                {t.label}
                            </button>
                        ))}
                    </div>
                )}
            </div>
        </>
    );
}
