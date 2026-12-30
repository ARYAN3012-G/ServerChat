'use client';

import { useCallback, useEffect, useState } from 'react';
import api from '../services/api';

/** Register the service worker once (needed for push and for installing the app). */
export async function registerServiceWorker() {
    if (typeof window === 'undefined' || !('serviceWorker' in navigator)) return null;
    try {
        return await navigator.serviceWorker.register('/sw.js');
    } catch {
        return null;
    }
}

const urlBase64ToUint8Array = (base64) => {
    const padding = '='.repeat((4 - (base64.length % 4)) % 4);
    const raw = atob((base64 + padding).replace(/-/g, '+').replace(/_/g, '/'));
    return Uint8Array.from([...raw].map(c => c.charCodeAt(0)));
};

/**
 * Web Push on this device.
 * status: 'unsupported' | 'unavailable' (server has no VAPID keys) | 'denied' | 'off' | 'on'
 */
export function usePush() {
    const [status, setStatus] = useState('off');
    const [busy, setBusy] = useState(false);

    const refresh = useCallback(async () => {
        if (typeof window === 'undefined' || !('serviceWorker' in navigator) || !('PushManager' in window)) {
            setStatus('unsupported');
            return;
        }
        if (Notification.permission === 'denied') {
            setStatus('denied');
            return;
        }
        try {
            await api.get('/push/public-key');
        } catch {
            setStatus('unavailable');
            return;
        }
        const reg = await navigator.serviceWorker.getRegistration();
        const sub = await reg?.pushManager.getSubscription();
        setStatus(sub ? 'on' : 'off');
    }, []);

    useEffect(() => { refresh(); }, [refresh]);

    const enable = useCallback(async () => {
        setBusy(true);
        try {
            const permission = await Notification.requestPermission();
            if (permission !== 'granted') {
                setStatus(permission === 'denied' ? 'denied' : 'off');
                return false;
            }
            const reg = (await registerServiceWorker()) || (await navigator.serviceWorker.ready);
            const { data } = await api.get('/push/public-key');
            const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlBase64ToUint8Array(data.publicKey) });
            await api.post('/push/subscribe', { subscription: sub.toJSON() });
            setStatus('on');
            return true;
        } catch {
            await refresh();
            return false;
        } finally {
            setBusy(false);
        }
    }, [refresh]);

    const disable = useCallback(async () => {
        setBusy(true);
        try {
            const reg = await navigator.serviceWorker.getRegistration();
            const sub = await reg?.pushManager.getSubscription();
            if (sub) {
                await api.post('/push/unsubscribe', { endpoint: sub.endpoint }).catch(() => {});
                await sub.unsubscribe();
            }
            setStatus('off');
        } finally {
            setBusy(false);
        }
    }, []);

    return { status, busy, enable, disable };
}

/** "Install app" prompt (Chrome/Edge/Android). Returns null when the browser does not offer it. */
export function useInstallPrompt() {
    const [prompt, setPrompt] = useState(null);
    const [installed, setInstalled] = useState(false);
    useEffect(() => {
        const onPrompt = (e) => { e.preventDefault(); setPrompt(e); };
        const onInstalled = () => { setInstalled(true); setPrompt(null); };
        window.addEventListener('beforeinstallprompt', onPrompt);
        window.addEventListener('appinstalled', onInstalled);
        if (window.matchMedia?.('(display-mode: standalone)').matches) setInstalled(true);
        return () => {
            window.removeEventListener('beforeinstallprompt', onPrompt);
            window.removeEventListener('appinstalled', onInstalled);
        };
    }, []);
    const install = useCallback(async () => {
        if (!prompt) return;
        prompt.prompt();
        await prompt.userChoice;
        setPrompt(null);
    }, [prompt]);
    return { canInstall: Boolean(prompt) && !installed, installed, install };
}
