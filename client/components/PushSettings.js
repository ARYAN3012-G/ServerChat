'use client';

import toast from 'react-hot-toast';
import { FiBell, FiDownload } from 'react-icons/fi';
import { usePush, useInstallPrompt } from '../hooks/usePush';

const STATUS_TEXT = {
    unsupported: 'This browser does not support push notifications.',
    unavailable: 'Push notifications are not enabled on this server yet.',
    denied: 'Notifications are blocked for this site. Allow them in your browser settings.',
    off: 'Get DMs and @mentions even when ServerChat is closed.',
    on: 'On for this device. DMs and @mentions arrive even when the app is closed.',
};

/** Settings card: Web Push on this device, and "Install app". */
export default function PushSettings() {
    const { status, busy, enable, disable } = usePush();
    const { canInstall, installed, install } = useInstallPrompt();
    const available = status === 'on' || status === 'off';

    const toggle = async () => {
        if (status === 'on') {
            await disable();
            toast.success('Push notifications turned off on this device');
        } else if (await enable()) {
            toast.success('Push notifications are on');
        }
    };

    return (
        <div className="mt-6 bg-[var(--sc-bg-surface)] rounded-2xl border border-[var(--sc-border)] p-8 space-y-5">
            <div className="flex items-center justify-between gap-4">
                <div className="flex items-start gap-3">
                    <FiBell className="w-5 h-5 mt-0.5 text-indigo-400" />
                    <div>
                        <p className="font-medium">Push notifications</p>
                        <p className="text-sm text-[var(--sc-text-muted)]">{STATUS_TEXT[status]}</p>
                    </div>
                </div>
                <button onClick={toggle} disabled={!available || busy} aria-label="Toggle push notifications"
                    className={`w-12 h-7 rounded-full flex-shrink-0 transition-all duration-200 disabled:opacity-40 ${status === 'on' ? 'bg-indigo-500' : 'bg-[var(--sc-bg-elevated)]'}`}>
                    <div className={`w-5 h-5 bg-white rounded-full transition-transform duration-200 ml-1 shadow ${status === 'on' ? 'translate-x-5' : ''}`} />
                </button>
            </div>
            <div className="flex items-center justify-between gap-4">
                <div className="flex items-start gap-3">
                    <FiDownload className="w-5 h-5 mt-0.5 text-emerald-400" />
                    <div>
                        <p className="font-medium">Install ServerChat</p>
                        <p className="text-sm text-[var(--sc-text-muted)]">
                            {installed ? 'Installed on this device.' : canInstall ? 'Add ServerChat to your home screen or desktop like a native app.' : 'Use your browser menu → “Install app” / “Add to Home Screen”.'}
                        </p>
                    </div>
                </div>
                {canInstall && (
                    <button onClick={install} className="px-4 py-2 rounded-xl bg-emerald-500 hover:bg-emerald-600 text-white text-sm font-semibold flex-shrink-0">Install</button>
                )}
            </div>
        </div>
    );
}
