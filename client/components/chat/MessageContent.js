'use client';

import { Fragment } from 'react';

/**
 * Message text with:
 *   @mentions highlighted (stronger when it is you or @everyone)
 *   :custom_emoji: from the current server rendered as images
 *   http(s) links clickable (opened in a new tab, no referrer)
 *   basic formatting: `code`, **bold**, *italic*, ~~strike~~
 * Everything is rendered as React text nodes, never as HTML, so message content cannot inject markup.
 */
const TOKEN_RE = /(https?:\/\/[^\s<>"']+|@\w+|:[a-z0-9_]{2,32}:)/gi;

// Basic formatting: `code`, **bold**, ~~strike~~, *italic* (code first, so nothing inside it is formatted)
const FORMAT_RE = /(`[^`\n]+`|\*\*[^*\n]+?\*\*|~~[^~\n]+?~~|\*[^*\s][^*\n]*?\*)/g;

export default function MessageContent({ content, emojis = [], me, className = '' }) {
    if (!content) return null;
    const emojiMap = new Map((emojis || []).map(e => [e.name, e.url]));
    const tokenParts = content.split(TOKEN_RE);
    const onlyEmoji = tokenParts.every(p => !p.trim() || (/^:[a-z0-9_]{2,32}:$/i.test(p) && emojiMap.has(p.slice(1, -1).toLowerCase())));

    // Links, mentions and custom emoji inside a run of plain text
    const renderTokens = (text, keyPrefix) => text.split(TOKEN_RE).map((part, i) => {
        const key = `${keyPrefix}-${i}`;
        if (!part) return null;
        if (/^https?:\/\//i.test(part)) {
            const trimmed = part.replace(/[.,!?)]+$/, '');
            const rest = part.slice(trimmed.length);
            return (
                <Fragment key={key}>
                    <a href={trimmed} target="_blank" rel="noopener noreferrer nofollow" className="text-indigo-300 hover:underline break-all">{trimmed}</a>
                    {rest}
                </Fragment>
            );
        }
        if (part.startsWith('@') && part.length > 1) {
            const name = part.slice(1);
            const strong = name === me || name === 'everyone' || name === 'here';
            return (
                <span key={key} className={`px-1 rounded font-medium ${strong ? 'bg-amber-500/25 text-amber-200' : 'bg-indigo-500/20 text-indigo-300'}`}>{part}</span>
            );
        }
        if (/^:[a-z0-9_]{2,32}:$/i.test(part)) {
            const url = emojiMap.get(part.slice(1, -1).toLowerCase());
            if (url) {
                return <img key={key} src={url} alt={part} title={part} className={`inline-block align-text-bottom object-contain ${onlyEmoji ? 'w-12 h-12' : 'w-5 h-5'}`} />;
            }
        }
        return <Fragment key={key}>{part}</Fragment>;
    });

    const renderFormatted = (text, keyPrefix) => text.split(FORMAT_RE).map((part, i) => {
        const key = `${keyPrefix}.${i}`;
        if (!part) return null;
        if (part.length > 2 && part.startsWith('`') && part.endsWith('`')) {
            return <code key={key} className="px-1 py-0.5 rounded bg-white/10 text-[0.85em] font-mono text-pink-200">{part.slice(1, -1)}</code>;
        }
        if (part.length > 4 && part.startsWith('**') && part.endsWith('**')) {
            return <strong key={key} className="font-semibold text-white/90">{renderFormatted(part.slice(2, -2), key)}</strong>;
        }
        if (part.length > 4 && part.startsWith('~~') && part.endsWith('~~')) {
            return <s key={key}>{renderFormatted(part.slice(2, -2), key)}</s>;
        }
        if (part.length > 2 && part.startsWith('*') && part.endsWith('*') && !part.startsWith('**')) {
            return <em key={key}>{renderFormatted(part.slice(1, -1), key)}</em>;
        }
        return <Fragment key={key}>{renderTokens(part, key)}</Fragment>;
    });

    return (
        <p className={`text-white/70 text-sm mt-0.5 whitespace-pre-wrap break-words ${className}`}>
            {renderFormatted(content, 'm')}
        </p>
    );
}

/** A reaction or emoji string: custom emoji (":name:") as an image, otherwise the native character. */
export function EmojiGlyph({ value, emojis = [], size = 'w-4 h-4' }) {
    const m = typeof value === 'string' && value.match(/^:([a-z0-9_]{2,32}):$/i);
    const url = m && (emojis || []).find(e => e.name === m[1].toLowerCase())?.url;
    if (url) return <img src={url} alt={value} title={value} className={`inline-block object-contain ${size}`} />;
    return <span>{value}</span>;
}
