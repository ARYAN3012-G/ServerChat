'use client';

import { Fragment } from 'react';

/**
 * Message text with:
 *   @mentions highlighted (stronger when it is you or @everyone)
 *   :custom_emoji: from the current server rendered as images
 *   http(s) links clickable (opened in a new tab, no referrer)
 * Everything is rendered as React text nodes, never as HTML, so message content cannot inject markup.
 */
const TOKEN_RE = /(https?:\/\/[^\s<>"']+|@\w+|:[a-z0-9_]{2,32}:)/gi;

export default function MessageContent({ content, emojis = [], me, className = '' }) {
    if (!content) return null;
    const emojiMap = new Map((emojis || []).map(e => [e.name, e.url]));
    const parts = content.split(TOKEN_RE);
    const onlyEmoji = parts.every(p => !p.trim() || (/^:[a-z0-9_]{2,32}:$/i.test(p) && emojiMap.has(p.slice(1, -1).toLowerCase())));

    return (
        <p className={`text-white/70 text-sm mt-0.5 whitespace-pre-wrap break-words ${className}`}>
            {parts.map((part, i) => {
                if (!part) return null;
                if (/^https?:\/\//i.test(part)) {
                    const trimmed = part.replace(/[.,!?)]+$/, '');
                    const rest = part.slice(trimmed.length);
                    return (
                        <Fragment key={i}>
                            <a href={trimmed} target="_blank" rel="noopener noreferrer nofollow" className="text-indigo-300 hover:underline break-all">{trimmed}</a>
                            {rest}
                        </Fragment>
                    );
                }
                if (part.startsWith('@') && part.length > 1) {
                    const name = part.slice(1);
                    const strong = name === me || name === 'everyone' || name === 'here';
                    return (
                        <span key={i} className={`px-1 rounded font-medium ${strong ? 'bg-amber-500/25 text-amber-200' : 'bg-indigo-500/20 text-indigo-300'}`}>{part}</span>
                    );
                }
                if (/^:[a-z0-9_]{2,32}:$/i.test(part)) {
                    const url = emojiMap.get(part.slice(1, -1).toLowerCase());
                    if (url) {
                        return <img key={i} src={url} alt={part} title={part} className={`inline-block align-text-bottom object-contain ${onlyEmoji ? 'w-12 h-12' : 'w-5 h-5'}`} />;
                    }
                }
                return <Fragment key={i}>{part}</Fragment>;
            })}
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
