'use client';

import { Fragment } from 'react';

/**
 * Message text with:
 *   @mentions highlighted (stronger when it is you or @everyone)
 *   :custom_emoji: from the current server rendered as images
 *   http(s) links clickable (opened in a new tab, no referrer)
 *   basic formatting: ```code blocks```, `code`, **bold**, *italic* / _italic_, ~~strike~~
 * Everything is rendered as React text nodes, never as HTML, so message content cannot inject markup.
 */
const TOKEN_RE = /(https?:\/\/[^\s<>"']+|@\w+|:[a-z0-9_]{2,32}:)/gi;

// Fenced code blocks: ```optional-language\n ... ```
const FENCE_RE = /```(?:[\w+#-]*\n)?([\s\S]*?)```/g;

// Basic formatting: links (kept whole, so * or _ inside a URL is never formatted), `code`, **bold**, ~~strike~~,
// *italic*, _italic_ (underscores only at word edges, so snake_case and @user_name stay as typed)
const URL_RE = /^https?:\/\//i;
const FORMAT_RE = /(https?:\/\/[^\s<>"']+|`[^`\n]+`|\*\*[^*\n]+?\*\*|~~[^~\n]+?~~|\*[^*\s][^*\n]*?\*|(?<![\w])_[^_\s][^_\n]*?_(?![\w]))/g;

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
        if (URL_RE.test(part)) return <Fragment key={key}>{renderTokens(part, key)}</Fragment>;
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
        if (part.length > 2 && part.startsWith('_') && part.endsWith('_')) {
            return <em key={key}>{renderFormatted(part.slice(1, -1), key)}</em>;
        }
        return <Fragment key={key}>{renderTokens(part, key)}</Fragment>;
    });

    // Split out fenced code blocks first; everything else gets inline formatting.
    const blocks = [];
    let last = 0, n = 0;
    for (const m of content.matchAll(FENCE_RE)) {
        if (m.index > last) blocks.push(<Fragment key={`t${n++}`}>{renderFormatted(content.slice(last, m.index).replace(/\n$/, ''), `t${n}`)}</Fragment>);
        blocks.push(
            <pre key={`c${n++}`} className="my-1 max-w-full overflow-x-auto rounded-lg bg-black/40 border border-white/10 px-3 py-2 text-[0.8rem] leading-relaxed font-mono text-pink-100 whitespace-pre">
                <code>{m[1].replace(/\n$/, '')}</code>
            </pre>
        );
        last = m.index + m[0].length;
    }
    if (last < content.length) blocks.push(<Fragment key={`t${n++}`}>{renderFormatted(content.slice(last).replace(/^\n/, ''), `t${n}`)}</Fragment>);

    return (
        <div className={`text-white/70 text-sm mt-0.5 whitespace-pre-wrap break-words min-w-0 ${className}`}>
            {blocks}
        </div>
    );
}

/** A reaction or emoji string: custom emoji (":name:") as an image, otherwise the native character. */
export function EmojiGlyph({ value, emojis = [], size = 'w-4 h-4' }) {
    const m = typeof value === 'string' && value.match(/^:([a-z0-9_]{2,32}):$/i);
    const url = m && (emojis || []).find(e => e.name === m[1].toLowerCase())?.url;
    if (url) return <img src={url} alt={value} title={value} className={`inline-block object-contain ${size}`} />;
    return <span>{value}</span>;
}
