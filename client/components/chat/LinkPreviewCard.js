'use client';

/** Open Graph card for the first link in a message (filled in by the server after sending). */
export default function LinkPreviewCard({ preview }) {
    if (!preview?.title) return null;
    return (
        <a href={preview.url} target="_blank" rel="noopener noreferrer nofollow"
            className="mt-2 flex max-w-md overflow-hidden rounded-lg border border-white/10 border-l-4 border-l-indigo-500 bg-white/[0.03] hover:bg-white/[0.06] transition-colors">
            <div className="min-w-0 flex-1 p-3">
                {preview.siteName && <p className="text-[10px] uppercase tracking-wider text-white/30 truncate">{preview.siteName}</p>}
                <p className="text-sm font-semibold text-indigo-300 line-clamp-2">{preview.title}</p>
                {preview.description && <p className="mt-0.5 text-xs text-white/50 line-clamp-3">{preview.description}</p>}
            </div>
            {preview.image && (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={preview.image} alt="" loading="lazy" referrerPolicy="no-referrer"
                    className="w-24 h-24 object-cover flex-shrink-0 self-center m-2 rounded" onError={(e) => { e.currentTarget.style.display = 'none'; }} />
            )}
        </a>
    );
}
