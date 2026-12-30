const dns = require('dns');
const net = require('net');
const http = require('http');
const https = require('https');

/**
 * Open Graph link previews, fetched safely.
 *
 * Fetching a URL a user typed is a classic SSRF hole: "http://169.254.169.254/" or a domain
 * that resolves to 10.x would let anyone probe the server's private network. So:
 *   - only http/https on ports 80/443
 *   - the DNS answer is checked inside the socket's own `lookup`, so the address that is
 *     validated is the address that is connected to (no DNS-rebinding gap)
 *   - every redirect hop goes through the same checks (max 3)
 *   - 4 s timeout, 512 KB read limit, HTML only
 * Results (including failures) are cached in memory for 6 hours.
 */
const TIMEOUT_MS = 4000;
const MAX_BYTES = 512 * 1024;
const MAX_REDIRECTS = 3;
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const CACHE_MAX = 1000;

const URL_RE = /\bhttps?:\/\/[^\s<>"')\]]+/i;

function isPrivateAddress(address) {
    if (net.isIPv4(address)) {
        const [a, b] = address.split('.').map(Number);
        return a === 0 || a === 10 || a === 127 || a >= 224 ||
            (a === 100 && b >= 64 && b <= 127) ||          // carrier-grade NAT
            (a === 169 && b === 254) ||                     // link-local, cloud metadata
            (a === 172 && b >= 16 && b <= 31) ||
            (a === 192 && b === 168) ||
            (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19));
    }
    if (net.isIPv6(address)) {
        const v6 = address.toLowerCase();
        if (v6.startsWith('::ffff:')) return isPrivateAddress(v6.slice(7));   // IPv4-mapped
        return v6 === '::' || v6 === '::1' || /^f[cd]/.test(v6) || /^fe[89ab]/.test(v6) || v6.startsWith('ff');
    }
    return true;
}

/** dns.lookup replacement that refuses private addresses. */
function safeLookup(hostname, options, callback) {
    dns.lookup(hostname, { all: true }, (err, addresses) => {
        if (err) return callback(err);
        if (!addresses.length || addresses.some(a => isPrivateAddress(a.address))) {
            const blocked = new Error(`Blocked private address for ${hostname}`);
            blocked.code = 'EBLOCKED';
            return callback(blocked);
        }
        if (options && options.all) return callback(null, addresses);
        return callback(null, addresses[0].address, addresses[0].family);
    });
}

function checkUrl(raw) {
    let url;
    try { url = new URL(raw); } catch { return null; }
    if (!['http:', 'https:'].includes(url.protocol)) return null;
    if (url.port && !['80', '443'].includes(url.port)) return null;
    if (url.username || url.password) return null;
    if (net.isIP(url.hostname.replace(/^\[|\]$/g, '')) && isPrivateAddress(url.hostname.replace(/^\[|\]$/g, ''))) return null;
    return url;
}

function fetchHtml(rawUrl, redirectsLeft = MAX_REDIRECTS) {
    return new Promise((resolve) => {
        const url = checkUrl(rawUrl);
        if (!url) return resolve(null);
        const lib = url.protocol === 'https:' ? https : http;
        const req = lib.get(url, {
            lookup: safeLookup,
            timeout: TIMEOUT_MS,
            headers: {
                'User-Agent': 'ServerChatBot/1.0 (link preview)',
                Accept: 'text/html,application/xhtml+xml',
            },
        }, (res) => {
            const { statusCode, headers } = res;
            if (statusCode >= 300 && statusCode < 400 && headers.location) {
                res.resume();
                if (redirectsLeft <= 0) return resolve(null);
                let next;
                try { next = new URL(headers.location, url).toString(); } catch { return resolve(null); }
                return resolve(fetchHtml(next, redirectsLeft - 1));
            }
            if (statusCode !== 200 || !/text\/html|xhtml/i.test(headers['content-type'] || '')) {
                res.resume();
                return resolve(null);
            }
            let size = 0;
            const chunks = [];
            res.on('data', (chunk) => {
                size += chunk.length;
                chunks.push(chunk);
                if (size >= MAX_BYTES) res.destroy();
            });
            const done = () => resolve({ html: Buffer.concat(chunks).toString('utf8'), finalUrl: url.toString() });
            res.on('end', done);
            res.on('close', done);
            res.on('error', () => resolve(null));
        });
        req.on('timeout', () => req.destroy(new Error('timeout')));
        req.on('error', () => resolve(null));
    });
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };
const decode = (s) => s
    .replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) => {
        if (e[0] === '#') {
            const code = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
            return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : m;
        }
        return ENTITIES[e.toLowerCase()] ?? m;
    })
    .replace(/\s+/g, ' ')
    .trim();

function metaContent(html, names) {
    for (const name of names) {
        const re = new RegExp(
            `<meta[^>]+(?:property|name)=["']${name}["'][^>]*content=["']([^"']*)["']|` +
            `<meta[^>]+content=["']([^"']*)["'][^>]*(?:property|name)=["']${name}["']`, 'i');
        const m = html.match(re);
        const value = m && (m[1] ?? m[2]);
        if (value) return decode(value);
    }
    return '';
}

function parsePreview(html, pageUrl) {
    const head = html.slice(0, MAX_BYTES);
    const title = metaContent(head, ['og:title', 'twitter:title']) ||
        decode((head.match(/<title[^>]*>([^<]*)<\/title>/i) || [])[1] || '');
    if (!title) return null;
    const description = metaContent(head, ['og:description', 'twitter:description', 'description']);
    let image = metaContent(head, ['og:image', 'og:image:url', 'twitter:image']);
    try {
        image = image ? new URL(image, pageUrl).toString() : '';
        if (image && !/^https?:/i.test(image)) image = '';
    } catch { image = ''; }
    const siteName = metaContent(head, ['og:site_name']) || new URL(pageUrl).hostname.replace(/^www\./, '');
    return {
        url: pageUrl,
        title: title.slice(0, 200),
        description: description.slice(0, 300),
        image: image.slice(0, 1000),
        siteName: siteName.slice(0, 100),
    };
}

const cache = new Map();

async function getLinkPreview(rawUrl) {
    const key = String(rawUrl).slice(0, 2000);
    const hit = cache.get(key);
    if (hit && hit.expires > Date.now()) return hit.value;

    const page = await fetchHtml(key);
    const value = page ? parsePreview(page.html, page.finalUrl) : null;
    if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
    cache.set(key, { value, expires: Date.now() + CACHE_TTL_MS });
    return value;
}

const firstUrl = (text) => (typeof text === 'string' ? (text.match(URL_RE) || [])[0] || null : null);

module.exports = { getLinkPreview, firstUrl, parsePreview, isPrivateAddress, checkUrl };
