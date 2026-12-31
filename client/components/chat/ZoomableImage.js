'use client';

import { useState, useEffect } from 'react';
import { createPortal } from 'react-dom';
import { FiX, FiExternalLink } from 'react-icons/fi';

/**
 * An image in a message. Clicking it opens a full-screen viewer inside the app
 * (close with ✕, Esc or a click outside) instead of navigating away to the image host.
 */
export default function ZoomableImage({ src, full, alt = 'Image', className = '' }) {
    const [open, setOpen] = useState(false);
    const large = full || src;

    useEffect(() => {
        if (!open) return;
        const onKey = (e) => { if (e.key === 'Escape') setOpen(false); };
        document.addEventListener('keydown', onKey);
        const prev = document.body.style.overflow;
        document.body.style.overflow = 'hidden';
        return () => { document.removeEventListener('keydown', onKey); document.body.style.overflow = prev; };
    }, [open]);

    return (
        <>
            <button type="button" onClick={() => setOpen(true)} className="block w-full cursor-zoom-in focus:outline-none focus:ring-2 focus:ring-indigo-500" aria-label={`View ${alt}`}>
                <img src={src} alt={alt} loading="lazy" className={className} />
            </button>
            {open && typeof document !== 'undefined' && createPortal(
                <div role="dialog" aria-modal="true" aria-label={alt}
                    className="fixed inset-0 z-[200] bg-black/85 backdrop-blur-sm flex items-center justify-center p-4"
                    onClick={() => setOpen(false)}>
                    <div className="absolute top-3 right-3 flex items-center gap-2">
                        <a href={large} target="_blank" rel="noopener noreferrer" onClick={(e) => e.stopPropagation()}
                            className="flex items-center gap-1.5 px-3 py-2 rounded-lg bg-white/10 hover:bg-white/20 text-white/80 text-xs" title="Open original in a new tab">
                            <FiExternalLink className="w-4 h-4" /> <span className="hidden sm:inline">Open original</span>
                        </a>
                        <button type="button" onClick={() => setOpen(false)} aria-label="Close"
                            className="p-2 rounded-lg bg-white/10 hover:bg-white/20 text-white"><FiX className="w-5 h-5" /></button>
                    </div>
                    <img src={large} alt={alt} onClick={(e) => e.stopPropagation()}
                        className="w-[min(560px,92vw)] max-w-[95vw] max-h-[85vh] object-contain rounded-lg shadow-2xl" />
                </div>,
                document.body
            )}
        </>
    );
}
