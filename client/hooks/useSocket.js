'use client';

import { useEffect, useCallback, useState } from 'react';
import { useSelector, useDispatch } from 'react-redux';
import toast from 'react-hot-toast';
import { connectSocket, getSocket } from '../services/socket';
import {
    addMessage, addPendingMessage, confirmMessage, setMessageStatus, discardMessage, updateMessage, removeMessage,
    setTypingUser, addOnlineUser, removeOnlineUser, updateReactions, setLinkPreview, setPoll, addReadReceipt, setConnected,
} from '../redux/chatSlice';
import { updateServerSession } from '../redux/gameSlice';

/**
 * Reliable sending
 * ----------------
 * Every message gets a clientId. It is shown at once as "sending", then:
 *   ack ok           -> replaced by the stored message ("sent")
 *   no ack in 8 s    -> sent again with the same clientId (the server stores it only once)
 *   rate limited     -> waits and retries
 *   refused / 4 tries failed -> marked "failed" with a Retry button
 */
const ACK_TIMEOUT_MS = 8000;
const MAX_ATTEMPTS = 4;
const outbox = new Map();   // clientId -> payload, for retries

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
export const newClientId = () =>
    (typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2, 12)}`);

export function useSocket() {
    const dispatch = useDispatch();
    const { token, user } = useSelector((state) => state.auth);
    const [voiceUsers, setVoiceUsers] = useState({});
    const [musicRoom, setMusicRoom] = useState(null);

    useEffect(() => {
        if (!token) return;

        const socket = connectSocket(token);

        // Define handler references
        const handleNewMessage = (message) => dispatch(addMessage(message));
        const handleUpdatedMessage = (message) => dispatch(updateMessage(message));
        const handleDeletedMessage = ({ messageId }) => dispatch(removeMessage(messageId));
        const handleTypingStart = ({ userId, username, channelId }) => dispatch(setTypingUser({ channelId, userId, username, isTyping: true }));
        const handleTypingStop = ({ userId, channelId }) => dispatch(setTypingUser({ channelId, userId, isTyping: false }));
        const handleReactedMessage = ({ messageId, reactions }) => dispatch(updateReactions({ messageId, reactions }));
        const handlePresenceOnline = ({ userId }) => dispatch(addOnlineUser(userId));
        const handlePresenceOffline = ({ userId }) => dispatch(removeOnlineUser(userId));
        const handleGameUpdated = ({ session }) => { dispatch(updateServerSession(session)); };
        const handleGameCreated = ({ session }) => { dispatch(updateServerSession(session)); };
        const handleGameRematch = ({ session }) => { dispatch(updateServerSession(session)); };
        const handleVoiceJoined = ({ channelId, userId, username }) => setVoiceUsers(prev => ({ ...prev, [channelId]: [...(prev[channelId] || []).filter(u => u.userId !== userId), { userId, username }] }));
        const handleVoiceLeft = ({ channelId, userId }) => setVoiceUsers(prev => ({ ...prev, [channelId]: (prev[channelId] || []).filter(u => u.userId !== userId) }));
        const handleMusicSync = (data) => setMusicRoom(prev => ({ ...prev, ...data }));
        const handleStreamJoined = ({ userId, username, users, hostUserId, ownerUserId }) => setMusicRoom(prev => prev ? { ...prev, users: users || [...(prev.users || []), { userId, username }], hostUserId: hostUserId || prev.hostUserId, ownerUserId: ownerUserId || prev.ownerUserId } : prev);
        const handleStreamLeft = ({ userId }) => setMusicRoom(prev => prev ? { ...prev, users: (prev.users || []).filter(u => u.userId !== userId) } : prev);
        const handleHostChanged = ({ hostUserId, users }) => setMusicRoom(prev => prev ? { ...prev, hostUserId, users: users || prev.users } : prev);
        const handleStatusChanged = ({ userId, status }) => {
            // Keep user in online list (they're still connected), status change is cosmetic
            if (status !== 'offline') {
                dispatch(addOnlineUser(userId));
            } else {
                dispatch(removeOnlineUser(userId));
            }
        };
        const handleMessagePinned = ({ messageId }) => dispatch(updateMessage({ _id: messageId, isPinned: true }));
        const handleMessageUnpinned = ({ messageId }) => dispatch(updateMessage({ _id: messageId, isPinned: false }));
        const handlePreview = ({ messageId, linkPreview }) => dispatch(setLinkPreview({ messageId, linkPreview }));
        const handlePoll = ({ messageId, poll }) => dispatch(setPoll({ messageId, poll }));
        const handleRead = ({ messageId, userId }) => dispatch(addReadReceipt({ messageId, userId }));
        // Server refused an action (no channel access, or sending too fast); one toast per reason
        const handleChatError = ({ message }) => {
            if (message) toast.error(message, { id: `chat-error:${message}` });
        };
        const handleConnect = () => dispatch(setConnected(true));
        const handleDisconnect = () => dispatch(setConnected(false));
        const handleKicked = ({ serverName }) => toast.error(`You were removed from ${serverName}`);
        const handleBanned = ({ serverName, reason }) => toast.error(`You were banned from ${serverName}${reason ? `: ${reason}` : ''}`);
        const handleTimeout = ({ serverName, until }) => {
            if (until) toast.error(`You are timed out in ${serverName} until ${new Date(until).toLocaleTimeString()}`);
            else toast.success(`Your timeout in ${serverName} was lifted`);
        };
        const handleScheduledFailed = ({ error }) => toast.error(`A scheduled message could not be sent: ${error}`);

        // Attach listeners
        const handlers = {
            'message:new': handleNewMessage,
            'message:updated': handleUpdatedMessage,
            'message:deleted': handleDeletedMessage,
            'message:preview': handlePreview,
            'message:read': handleRead,
            'poll:updated': handlePoll,
            'typing:start': handleTypingStart,
            'typing:stop': handleTypingStop,
            'message:reacted': handleReactedMessage,
            'presence:online': handlePresenceOnline,
            'presence:offline': handlePresenceOffline,
            'game:updated': handleGameUpdated,
            'game:created': handleGameCreated,
            'game:rematch': handleGameRematch,
            'voice:user-joined': handleVoiceJoined,
            'voice:user-left': handleVoiceLeft,
            'music:sync': handleMusicSync,
            'stream:user-joined': handleStreamJoined,
            'stream:user-left': handleStreamLeft,
            'music:host-changed': handleHostChanged,
            'presence:status-changed': handleStatusChanged,
            'message:pinned': handleMessagePinned,
            'message:unpinned': handleMessageUnpinned,
            'chat:error': handleChatError,
            'server:kicked': handleKicked,
            'server:banned': handleBanned,
            'server:timeout': handleTimeout,
            'scheduled:failed': handleScheduledFailed,
            connect: handleConnect,
            disconnect: handleDisconnect,
        };
        Object.entries(handlers).forEach(([event, fn]) => socket.on(event, fn));
        dispatch(setConnected(socket.connected));

        // The browser knows about lost connectivity long before a heartbeat times out (up to ~45 s):
        // drop the socket at once, and reconnect (then catch up on missed messages) when back online
        const goOffline = () => {
            dispatch(setConnected(false));
            if (socket.connected) socket.disconnect();
        };
        const goOnline = () => { if (!socket.connected) socket.connect(); };
        window.addEventListener('offline', goOffline);
        window.addEventListener('online', goOnline);

        return () => {
            Object.entries(handlers).forEach(([event, fn]) => socket.off(event, fn));
            window.removeEventListener('offline', goOffline);
            window.removeEventListener('online', goOnline);
        };
    }, [token, dispatch]);

    /** Send with acknowledgement and retries; resolves to the stored message or null. */
    const deliver = useCallback(async (clientId) => {
        const payload = outbox.get(clientId);
        if (!payload) return null;
        const event = payload.type === 'poll' ? 'poll:create' : 'message:send';
        for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
            const socket = getSocket();
            if (!socket) break;
            try {
                const res = await socket.timeout(ACK_TIMEOUT_MS).emitWithAck(event, payload);
                if (res?.ok) {
                    outbox.delete(clientId);
                    dispatch(confirmMessage({ clientId, message: res.message }));
                    return res.message;
                }
                if (res?.code === 'RATE_LIMITED' && attempt < MAX_ATTEMPTS) {
                    await sleep((res.retryAfter || 1) * 1000);
                    continue;
                }
                dispatch(setMessageStatus({ clientId, status: 'failed', error: res?.message || 'Not sent' }));
                if (res?.message) toast.error(res.message, { id: `send:${res.code}` });
                return null;
            } catch {
                // No ack in time (offline or slow): retry with the same clientId, backing off
                if (attempt < MAX_ATTEMPTS) await sleep(500 * 2 ** attempt);
            }
        }
        dispatch(setMessageStatus({ clientId, status: 'failed', error: 'Could not reach the server' }));
        return null;
    }, [dispatch]);

    // Chat functions
    const sendMessage = useCallback((channelId, content, type = 'text', attachments = [], replyTo = null, threadId = null) => {
        const clientId = newClientId();
        const payload = { channelId, content, type, attachments, replyTo, threadId, clientId };
        outbox.set(clientId, payload);
        // Thread replies are shown in the thread panel, not the main timeline
        if (!threadId && type !== 'system') {
            dispatch(addPendingMessage({
                _id: `pending:${clientId}`, clientId, channel: channelId, content, type, attachments,
                sender: user ? { _id: user._id, username: user.username, avatar: user.avatar, subscription: user.subscription } : null,
                createdAt: new Date().toISOString(), reactions: [], readBy: [],
            }));
        }
        return deliver(clientId);
    }, [deliver, dispatch, user]);

    const retryMessage = useCallback((clientId) => {
        if (!outbox.has(clientId)) return;
        dispatch(setMessageStatus({ clientId, status: 'sending' }));
        deliver(clientId);
    }, [deliver, dispatch]);

    const discardFailedMessage = useCallback((clientId) => {
        outbox.delete(clientId);
        dispatch(discardMessage(clientId));
    }, [dispatch]);

    const createPoll = useCallback(async (channelId, { question, options, multi, durationHours }) => {
        const clientId = newClientId();
        outbox.set(clientId, { channelId, type: 'poll', question, options, multi, durationHours, clientId });
        return deliver(clientId);
    }, [deliver]);

    const votePoll = useCallback(async (messageId, option) => {
        const socket = getSocket();
        if (!socket) return;
        try {
            const res = await socket.timeout(ACK_TIMEOUT_MS).emitWithAck('poll:vote', { messageId, option });
            if (res?.ok) dispatch(setPoll({ messageId, poll: res.poll }));
            else if (res?.message) toast.error(res.message);
        } catch {
            toast.error('Could not reach the server');
        }
    }, [dispatch]);

    /** Clear the unread badge of a channel (on all of this user's devices). */
    const markChannelRead = useCallback((channelId, messageId) => {
        const socket = getSocket();
        if (socket && channelId) socket.emit('channel:read', { channelId, messageId });
    }, []);

    const markMessageRead = useCallback((channelId, messageId) => {
        const socket = getSocket();
        if (socket && channelId && messageId && !String(messageId).startsWith('pending:')) {
            socket.emit('message:read', { channelId, messageId });
        }
    }, []);

    const subscribeServer = useCallback((serverId) => {
        const socket = getSocket();
        if (socket && serverId) socket.emit('server:subscribe', serverId);
    }, []);

    const joinChannel = useCallback((channelId) => {
        const socket = getSocket();
        if (socket) socket.emit('channel:join', channelId);
    }, []);

    const leaveChannel = useCallback((channelId) => {
        const socket = getSocket();
        if (socket) socket.emit('channel:leave', channelId);
    }, []);

    const startTyping = useCallback((channelId) => {
        const socket = getSocket();
        if (socket) socket.emit('typing:start', channelId);
    }, []);

    const stopTyping = useCallback((channelId) => {
        const socket = getSocket();
        if (socket) socket.emit('typing:stop', channelId);
    }, []);

    const reactToMessage = useCallback((messageId, emoji) => {
        const socket = getSocket();
        if (socket) socket.emit('message:react', { messageId, emoji });
    }, []);

    /** Emit with an ack and surface a refusal as a toast; resolves to true on success. */
    const request = useCallback(async (event, data) => {
        const socket = getSocket();
        if (!socket) return false;
        try {
            const res = await socket.timeout(ACK_TIMEOUT_MS).emitWithAck(event, data);
            if (!res?.ok && res?.message) toast.error(res.message);
            return Boolean(res?.ok);
        } catch {
            toast.error('Could not reach the server');
            return false;
        }
    }, []);

    // Voice channel functions
    const joinVoiceChannel = useCallback((channelId) => {
        const socket = getSocket();
        if (socket) socket.emit('voice:join', { channelId });
    }, []);

    const leaveVoiceChannel = useCallback((channelId) => {
        const socket = getSocket();
        if (socket) socket.emit('voice:leave', { channelId });
    }, []);

    // Game functions
    const createGame = useCallback((game, channelId) => {
        const socket = getSocket();
        if (socket) socket.emit('game:create', { game, channelId });
    }, []);

    const joinGame = useCallback((sessionId) => {
        const socket = getSocket();
        if (socket) socket.emit('game:join', { sessionId });
    }, []);

    const makeGameMove = useCallback((sessionId, move) => {
        const socket = getSocket();
        if (socket) socket.emit('game:move', { sessionId, move });
    }, []);

    const requestRematch = useCallback((sessionId) => {
        const socket = getSocket();
        if (socket) socket.emit('game:rematch', { sessionId });
    }, []);

    // Music/Stream functions
    const joinMusicRoom = useCallback((roomId, isServerOwner = false) => {
        const socket = getSocket();
        if (socket) {
            socket.emit('stream:join', { roomId, isServerOwner });
            setMusicRoom({ roomId, users: [], track: null, isPlaying: false, currentTime: 0, hostUserId: null, ownerUserId: null });
        }
    }, []);

    const syncMusic = useCallback((roomId, track, currentTime, isPlaying) => {
        const socket = getSocket();
        if (socket) socket.emit('music:sync', { roomId, track, currentTime, isPlaying });
    }, []);

    const leaveMusicRoom = useCallback((roomId) => {
        const socket = getSocket();
        if (socket) socket.emit('stream:leave', { roomId });
        setMusicRoom(null);
    }, []);

    return {
        sendMessage, retryMessage, discardFailedMessage, createPoll, votePoll, markChannelRead, markMessageRead,
        subscribeServer, request,
        joinChannel, leaveChannel, startTyping, stopTyping, reactToMessage,
        joinVoiceChannel, leaveVoiceChannel, voiceUsers,
        createGame, joinGame, makeGameMove, requestRematch,
        joinMusicRoom, syncMusic, leaveMusicRoom, musicRoom,
    };
}
