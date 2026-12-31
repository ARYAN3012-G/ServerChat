import { io } from 'socket.io-client';
import { refreshAccessToken, forceLogout } from './api';

const SOCKET_URL = process.env.NEXT_PUBLIC_SOCKET_URL || 'http://localhost:5000';

let socket = null;

export const connectSocket = (token) => {
    if (socket) return socket;

    socket = io(SOCKET_URL, {
        // Read the token on every (re)connect: access tokens last 15 minutes, so the one from
        // page load is usually expired by the time the connection drops and comes back
        auth: (cb) => cb({ token: (typeof window !== 'undefined' && localStorage.getItem('token')) || token }),
        transports: ['websocket', 'polling'],
        // Keep trying (with backoff up to 10 s) so a dropped connection always recovers;
        // missed messages are fetched again on reconnect
        reconnection: true,
        reconnectionAttempts: Infinity,
        reconnectionDelay: 1000,
        reconnectionDelayMax: 10000,
    });

    socket.on('connect', () => {
        console.log('🔌 Socket connected:', socket.id);
    });

    socket.on('disconnect', (reason) => {
        console.log('🔌 Socket disconnected:', reason);
    });

    let authRetries = 0;
    socket.on('connect', () => { authRetries = 0; });
    socket.on('connect_error', async (error) => {
        console.error('Socket connection error:', error.message);
        // socket.active is false when the server itself refused us (expired/invalid token):
        // Socket.IO does not retry that on its own, so refresh the token and connect again
        if (socket.active) return;
        const s = socket;
        authRetries += 1;
        try {
            await refreshAccessToken();
        } catch (e) {
            if (e.fatal) { forceLogout(); return; }
        }
        const delay = Math.min(1000 * 2 ** Math.min(authRetries - 1, 4), 15000);
        setTimeout(() => { if (socket === s && !s.connected) s.connect(); }, delay);
    });

    return socket;
};

export const getSocket = () => socket;

export const disconnectSocket = () => {
    if (socket) {
        socket.disconnect();
        socket = null;
    }
};

export default { connectSocket, getSocket, disconnectSocket };
