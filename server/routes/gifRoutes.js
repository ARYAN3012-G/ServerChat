const express = require('express');
const router = express.Router();
const { auth } = require('../middleware/auth');
const axios = require('axios');

/**
 * GIF search through GIPHY (Tenor's public API was shut down by Google).
 * Needs GIPHY_API_KEY (free at developers.giphy.com). Results are normalised to
 * { id, title, preview, url, width, height } so the client never depends on the provider's format.
 */
const GIPHY = 'https://api.giphy.com/v1/gifs';
const cache = new Map(); // short cache: trending/searches are repeated a lot and GIPHY rate-limits
const CACHE_MS = 5 * 60 * 1000;

const clampLimit = (v) => Math.min(Math.max(parseInt(v, 10) || 20, 1), 50);

function normalise(gif) {
    const img = gif.images || {};
    const full = img.fixed_width || img.downsized || img.original || {};
    const small = img.fixed_width_small || img.preview_gif || full;
    return {
        id: gif.id,
        title: gif.title || 'GIF',
        preview: small.url,
        url: full.url,
        width: Number(full.width) || null,
        height: Number(full.height) || null,
    };
}

async function giphy(endpoint, params) {
    const key = `${endpoint}?${new URLSearchParams(params)}`;
    const hit = cache.get(key);
    if (hit && hit.expires > Date.now()) return hit.results;

    const { data } = await axios.get(`${GIPHY}/${endpoint}`, {
        params: { api_key: process.env.GIPHY_API_KEY, rating: 'pg-13', ...params },
        timeout: 8000,
    });
    const results = (data.data || []).map(normalise).filter(g => g.url && g.preview);
    if (cache.size > 200) cache.clear();
    cache.set(key, { results, expires: Date.now() + CACHE_MS });
    return results;
}

function notConfigured(res) {
    return res.status(503).json({ code: 'NOT_CONFIGURED', message: 'GIF search is not set up on this server', results: [] });
}

router.get('/trending', auth, async (req, res) => {
    if (!process.env.GIPHY_API_KEY) return notConfigured(res);
    try {
        res.json({ results: await giphy('trending', { limit: clampLimit(req.query.limit) }) });
    } catch (error) {
        console.error('GIPHY trending error:', error.message);
        res.status(502).json({ message: 'Could not load GIFs right now', results: [] });
    }
});

router.get('/search', auth, async (req, res) => {
    if (!process.env.GIPHY_API_KEY) return notConfigured(res);
    const q = String(req.query.q || '').trim().slice(0, 50);
    if (!q) return res.json({ results: [] });
    try {
        res.json({ results: await giphy('search', { q, limit: clampLimit(req.query.limit) }) });
    } catch (error) {
        console.error('GIPHY search error:', error.message);
        res.status(502).json({ message: 'Could not search GIFs right now', results: [] });
    }
});

module.exports = router;
