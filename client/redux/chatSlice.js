import { createSlice } from '@reduxjs/toolkit';

const initialState = {
    channels: [],
    currentChannel: null,
    messages: [],
    // Paging state of the open channel's timeline
    hasMore: false,         // older messages exist (infinite scroll up)
    hasNewer: false,        // we jumped into history; newer messages exist below
    directMessages: [],
    typingUsers: {},
    onlineUsers: [],
    // channelId -> { count, mentions }
    unread: {},
    unreadCounts: {},
    connected: true,
    // The channel whose timeline is on screen (server channel or DM); live messages for others are ignored
    viewingChannelId: null,
};

const sameId = (a, b) => a != null && b != null && String(a) === String(b);
const findIndex = (messages, msg) => messages.findIndex(m =>
    sameId(m._id, msg._id) || (msg.clientId && m.clientId && m.clientId === msg.clientId));

const chatSlice = createSlice({
    name: 'chat',
    initialState,
    reducers: {
        setChannels: (state, action) => {
            state.channels = action.payload;
        },
        setCurrentChannel: (state, action) => {
            state.currentChannel = action.payload;
        },
        addChannel: (state, action) => {
            state.channels.push(action.payload);
        },
        setMessages: (state, action) => {
            // Accepts an array (legacy) or { messages, hasMore, hasNewer }
            const p = action.payload;
            if (Array.isArray(p)) {
                state.messages = p;
                state.hasMore = false;
                state.hasNewer = false;
            } else {
                state.messages = p.messages || [];
                state.hasMore = Boolean(p.hasMore);
                state.hasNewer = Boolean(p.hasNewer);
            }
        },
        /** Older page loaded by scrolling up. */
        prependMessages: (state, action) => {
            const { messages, hasMore } = action.payload;
            const known = new Set(state.messages.map(m => String(m._id)));
            state.messages = [...messages.filter(m => !known.has(String(m._id))), ...state.messages];
            state.hasMore = Boolean(hasMore);
        },
        /** Newer page (scrolling down from history) or messages missed while offline. */
        appendMessages: (state, action) => {
            const { messages, hasNewer } = action.payload;
            messages.forEach((msg) => {
                const i = findIndex(state.messages, msg);
                if (i === -1) state.messages.push(msg);
                else state.messages[i] = { ...state.messages[i], ...msg, status: undefined };
            });
            state.messages.sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
            if (hasNewer !== undefined) state.hasNewer = Boolean(hasNewer);
        },
        /**
         * A live message. Replaces our own optimistic copy (same clientId) instead of duplicating it,
         * and ignores it while we are looking at older history (the "Jump to present" bar shows instead).
         */
        addMessage: (state, action) => {
            const msg = action.payload;
            const i = findIndex(state.messages, msg);
            if (i !== -1) {
                state.messages[i] = { ...msg, status: undefined };
                return;
            }
            if (state.hasNewer) return;
            // DMs arrive via the user room even when another conversation is on screen
            if (state.viewingChannelId && msg.channel && !sameId(msg.channel?._id || msg.channel, state.viewingChannelId)) return;
            state.messages.push(msg);
        },
        /** Our message as sent, before the server confirms it. */
        addPendingMessage: (state, action) => {
            if (!state.hasNewer) state.messages.push({ ...action.payload, status: 'sending' });
        },
        confirmMessage: (state, action) => {
            const { clientId, message } = action.payload;
            const i = state.messages.findIndex(m => m.clientId === clientId || sameId(m._id, message?._id));
            if (i !== -1) state.messages[i] = { ...message, status: undefined };
        },
        setMessageStatus: (state, action) => {
            const { clientId, status, error } = action.payload;
            const msg = state.messages.find(m => m.clientId === clientId && m.status);
            if (msg) {
                msg.status = status;
                msg.error = error;
            }
        },
        discardMessage: (state, action) => {
            state.messages = state.messages.filter(m => m.clientId !== action.payload || !m.status);
        },
        /** Merge fields into a message (pin flag, read receipt...). */
        updateMessage: (state, action) => {
            const index = state.messages.findIndex(m => sameId(m._id, action.payload._id));
            if (index !== -1) state.messages[index] = { ...state.messages[index], ...action.payload };
        },
        removeMessage: (state, action) => {
            state.messages = state.messages.filter(m => !sameId(m._id, action.payload));
        },
        setLinkPreview: (state, action) => {
            const msg = state.messages.find(m => sameId(m._id, action.payload.messageId));
            if (msg) msg.linkPreview = action.payload.linkPreview;
        },
        setPoll: (state, action) => {
            const msg = state.messages.find(m => sameId(m._id, action.payload.messageId));
            if (msg) msg.poll = action.payload.poll;
        },
        addReadReceipt: (state, action) => {
            const { messageId, userId } = action.payload;
            const msg = state.messages.find(m => sameId(m._id, messageId));
            if (msg && !(msg.readBy || []).some(r => sameId(r.user?._id || r.user, userId))) {
                msg.readBy = [...(msg.readBy || []), { user: userId, readAt: new Date().toISOString() }];
            }
        },
        setTypingUser: (state, action) => {
            const { channelId, userId, username, isTyping } = action.payload;
            if (!state.typingUsers[channelId]) state.typingUsers[channelId] = {};
            if (isTyping) {
                state.typingUsers[channelId][userId] = username;
            } else {
                delete state.typingUsers[channelId][userId];
            }
        },
        setOnlineUsers: (state, action) => {
            state.onlineUsers = action.payload;
        },
        addOnlineUser: (state, action) => {
            if (!state.onlineUsers.includes(action.payload)) {
                state.onlineUsers.push(action.payload);
            }
        },
        removeOnlineUser: (state, action) => {
            state.onlineUsers = state.onlineUsers.filter(id => id !== action.payload);
        },
        setUnreadCount: (state, action) => {
            const { channelId, count } = action.payload;
            state.unreadCounts[channelId] = count;
        },
        /** Server-computed counts: { channelId: { count, mentions } } */
        setUnread: (state, action) => {
            state.unread = { ...state.unread, ...action.payload };
        },
        bumpUnread: (state, action) => {
            const { channelId, mention } = action.payload;
            const cur = state.unread[channelId] || { count: 0, mentions: 0 };
            state.unread[channelId] = { count: Math.min(cur.count + 1, 100), mentions: cur.mentions + (mention ? 1 : 0) };
        },
        clearUnread: (state, action) => {
            state.unread[action.payload] = { count: 0, mentions: 0 };
        },
        setConnected: (state, action) => {
            state.connected = action.payload;
        },
        setViewingChannel: (state, action) => {
            state.viewingChannelId = action.payload || null;
        },
        updateReactions: (state, action) => {
            const { messageId, reactions } = action.payload;
            const msg = state.messages.find(m => sameId(m._id, messageId));
            if (msg) msg.reactions = reactions;
        },
    },
});

export const {
    setChannels, setCurrentChannel, addChannel,
    setMessages, prependMessages, appendMessages, addMessage, addPendingMessage, confirmMessage,
    setMessageStatus, discardMessage, updateMessage, removeMessage, setLinkPreview, setPoll, addReadReceipt,
    setTypingUser, setOnlineUsers, addOnlineUser, removeOnlineUser,
    setUnreadCount, setUnread, bumpUnread, clearUnread, setConnected, setViewingChannel, updateReactions,
} = chatSlice.actions;
export default chatSlice.reducer;
