'use client';

import { useEffect, useState } from 'react';
import api from '../services/api';

/** Pro: custom emoji from every server you are in, usable in any server or DM. Free: []. */
export default function useMyEmojis(enabled) {
    const [emojis, setEmojis] = useState([]);
    useEffect(() => {
        if (!enabled) { setEmojis([]); return; }
        let cancelled = false;
        api.get('/users/me/emojis')
            .then(({ data }) => { if (!cancelled) setEmojis(data.emojis || []); })
            .catch(() => {});
        return () => { cancelled = true; };
    }, [enabled]);
    return emojis;
}
