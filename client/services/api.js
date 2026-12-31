import axios from 'axios';

const API_URL = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:5000';

const api = axios.create({
    baseURL: `${API_URL}/api`,
    headers: {
        'Content-Type': 'application/json',
    },
});

// Request interceptor - attach token
api.interceptors.request.use(
    (config) => {
        if (typeof window !== 'undefined') {
            const token = localStorage.getItem('token');
            if (token) {
                config.headers.Authorization = `Bearer ${token}`;
            }
        }
        return config;
    },
    (error) => Promise.reject(error)
);

// One refresh at a time: parallel 401s (and the socket) share the same request
let refreshPromise = null;
export function refreshAccessToken() {
    if (!refreshPromise) {
        refreshPromise = (async () => {
            const refreshToken = localStorage.getItem('refreshToken');
            if (!refreshToken) throw Object.assign(new Error('No refresh token'), { fatal: true });
            try {
                const { data } = await axios.post(`${API_URL}/api/auth/refresh-token`, { refreshToken });
                localStorage.setItem('token', data.accessToken);
                localStorage.setItem('refreshToken', data.refreshToken);
                return data.accessToken;
            } catch (e) {
                // Only a rejected refresh token means "logged out"; a network error or a sleeping server does not
                if (e.response && [400, 401, 403].includes(e.response.status)) e.fatal = true;
                throw e;
            }
        })().finally(() => { refreshPromise = null; });
    }
    return refreshPromise;
}

export function forceLogout() {
    localStorage.removeItem('token');
    localStorage.removeItem('refreshToken');
    // Only redirect if NOT already on the login page (prevents OAuth token processing interruption)
    if (typeof window !== 'undefined' && !window.location.pathname.startsWith('/login')) {
        window.location.href = '/login';
    }
}

// Response interceptor - handle token refresh
api.interceptors.response.use(
    (response) => response,
    async (error) => {
        const originalRequest = error.config;

        // A 401 from a sign-in call (wrong password, bad 2FA code...) is the answer itself, not an expired session:
        // pass the server's message through instead of trying to refresh.
        const isSignInCall = /^\/?auth\/(login|register|verify-2fa|face-login|phone-login|forgot-password|reset-password|refresh-token)\b/.test(originalRequest?.url || '');
        if (error.response?.status === 401 && !originalRequest._retry && !isSignInCall) {
            originalRequest._retry = true;
            try {
                const accessToken = await refreshAccessToken();
                originalRequest.headers.Authorization = `Bearer ${accessToken}`;
                return api(originalRequest);
            } catch (refreshError) {
                if (refreshError.fatal) forceLogout();
                return Promise.reject(refreshError);
            }
        }

        return Promise.reject(error);
    }
);

export default api;
