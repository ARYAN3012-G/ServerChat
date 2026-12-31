'use client';

import { createContext, useContext, useState, useRef, useCallback, useEffect } from 'react';
import { useSelector } from 'react-redux';
import { connectSocket, getSocket } from '../services/socket';
import CallModal from './CallModal';
import IncomingCallOverlay from './IncomingCallOverlay';
import { screenShareVideo } from '../utils/chat';

const CallContext = createContext(null);

export function useCall() {
    return useContext(CallContext);
}

const ICE_SERVERS = {
    iceServers: [
        { urls: 'stun:stun.l.google.com:19302' },
        { urls: 'stun:stun1.l.google.com:19302' },
        { urls: 'stun:stun2.l.google.com:19302' },
        {
            urls: 'turn:openrelay.metered.ca:80',
            username: 'openrelayproject',
            credential: 'openrelayproject',
        },
        {
            urls: 'turn:openrelay.metered.ca:443',
            username: 'openrelayproject',
            credential: 'openrelayproject',
        },
    ],
};

export default function CallProvider({ children }) {
    const { user, token } = useSelector((s) => s.auth);
    const userRef = useRef(user);
    useEffect(() => { userRef.current = user; }, [user]);
    const [incomingCall, setIncomingCall] = useState(null);
    const [activeCall, setActiveCall] = useState(null);
    const [callType, setCallType] = useState('voice');
    const [callStatus, setCallStatus] = useState('idle');
    const [remoteStream, setRemoteStream] = useState(null);

    const peerRef = useRef(null);
    const localStreamRef = useRef(null);
    const screenStreamRef = useRef(null);
    const incomingTimeoutRef = useRef(null);

    // Use refs to avoid stale closures in callbacks
    const activeCallRef = useRef(null);
    const callStatusRef = useRef('idle');
    const incomingCallRef = useRef(null);

    // Keep refs in sync with state
    useEffect(() => { activeCallRef.current = activeCall; }, [activeCall]);
    useEffect(() => { callStatusRef.current = callStatus; }, [callStatus]);
    useEffect(() => { incomingCallRef.current = incomingCall; }, [incomingCall]);

    // ── RTCPeerConnection factory ──
    const createPeerConnection = useCallback((targetUserId) => {
        const socket = getSocket();
        const pc = new RTCPeerConnection(ICE_SERVERS);

        // Collect ALL ICE candidates and send them (use ref to avoid stale closure)
        pc.onicecandidate = (event) => {
            if (event.candidate && socket) {
                socket.emit('call:ice-candidate', {
                    targetUserId,
                    candidate: event.candidate,
                    sessionId: activeCallRef.current?._id,
                });
            }
        };

        pc.ontrack = (event) => {
            console.log(`[CallProvider] ontrack received: ${event.track.kind}`, {
                streamCount: event.streams.length,
                trackId: event.track.id
            });
            
            setRemoteStream(prev => {
                const stream = prev || new MediaStream();
                // If the track is already in the stream, don't add it again
                if (stream.getTrackById(event.track.id)) return stream;
                
                stream.addTrack(event.track);
                // Return a new MediaStream instance to trigger React re-render
                return new MediaStream(stream.getTracks());
            });
            setCallStatus('active');
        };

        pc.oniceconnectionstatechange = () => {
            console.log('[CallProvider] ICE state:', pc.iceConnectionState);
            if (pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed') {
                setCallStatus('active');
            }
            if (pc.iceConnectionState === 'disconnected' || pc.iceConnectionState === 'failed') {
                cleanupCall();
            }
        };

        pc.onnegotiationneeded = async () => {
            console.log('[CallProvider] Negotiation needed');
        };

        return pc;
    }, []);

    // ── Get local media ──
    const getLocalMedia = useCallback(async (type) => {
        // If we already have a stream, return it
        if (localStreamRef.current) {
            const tracks = localStreamRef.current.getTracks();
            if (tracks.length > 0 && tracks.some(t => t.readyState === 'live')) {
                return localStreamRef.current;
            }
        }
        try {
            const stream = await navigator.mediaDevices.getUserMedia({
                audio: true,
                video: type === 'video',
            });
            localStreamRef.current = stream;
            return stream;
        } catch (err) {
            console.error('Media access error:', err);
            try {
                const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
                localStreamRef.current = stream;
                return stream;
            } catch (e) {
                console.error('Audio fallback failed:', e);
                return null;
            }
        }
    }, []);

    // ── Initiate a call ──
    const initiateCall = useCallback(async (targetUserId, channelId, type = 'voice') => {
        const socket = getSocket();
        console.log('[CallProvider] initiateCall', { targetUserId, channelId, type, socketExists: !!socket });

        if (!socket || !targetUserId) {
            console.error('[CallProvider] ABORTING: Missing socket or targetUserId');
            return;
        }

        setCallType(type);
        setCallStatus('ringing');

        // Get local media first
        const stream = await getLocalMedia(type);
        console.log('[CallProvider] Got local media:', stream?.getTracks().map(t => t.kind));

        // Tell the server to initiate
        socket.emit('call:initiate', { targetUserId, channelId, type });

        // Set a temporary active call
        const tempCall = {
            _id: 'pending',
            participants: [{ user: { _id: user?._id, username: user?.username } }],
            type,
            status: 'ringing',
            targetUserId,
        };
        setActiveCall(tempCall);

        // The `call:answered` handler in useEffect will handle creating the peer connection
    }, [user, getLocalMedia]);

    // ── Answer a call ──
    const answerCall = useCallback(async (sessionId) => {
        const socket = getSocket();
        if (!socket) return;

        clearTimeout(incomingTimeoutRef.current);

        const type = incomingCallRef.current?.session?.type || 'voice';
        setCallType(type);
        setCallStatus('connecting');

        // Get local media BEFORE telling server we answered
        const stream = await getLocalMedia(type);
        console.log('[CallProvider] Answerer got local media:', stream?.getTracks().map(t => t.kind));

        // Tell the server we answered
        socket.emit('call:answer', { sessionId });

        setActiveCall(incomingCallRef.current?.session || { _id: sessionId, participants: [] });
        setIncomingCall(null);
    }, [getLocalMedia]);

    // ── Reject a call ──
    const rejectCall = useCallback((sessionId) => {
        const socket = getSocket();
        if (!socket) return;

        clearTimeout(incomingTimeoutRef.current);
        socket.emit('call:reject', { sessionId });
        setIncomingCall(null);
        setCallStatus('idle');
    }, []);

    // ── End the active call ──
    const endCall = useCallback((sessionId) => {
        const socket = getSocket();
        if (socket && sessionId && sessionId !== 'pending') {
            socket.emit('call:end', { sessionId });
        }
        cleanupCall();
    }, []);

    // ── Toggle media ──
    const toggleMedia = useCallback((sessionId, type, enabled, newTrack = null) => {
        const socket = getSocket();
        if (socket) {
            socket.emit('call:toggle-media', { sessionId, type, enabled });
        }
        
        // Handle adding/replacing the physical WebRTC track if it's new
        if (type === 'video' && peerRef.current && newTrack) {
            const transceivers = peerRef.current.getTransceivers();
            const videoTransceiver = transceivers.find(t => t.receiver && t.receiver.track && t.receiver.track.kind === 'video');
            
            if (videoTransceiver && videoTransceiver.sender) {
                videoTransceiver.sender.replaceTrack(newTrack).catch(console.error);
                if (videoTransceiver.direction === 'recvonly') {
                    videoTransceiver.direction = 'sendrecv';
                }
            } else {
                // Fallback (triggers renegotiation if not handled, but we added transceivers upfront so we should be safe)
                peerRef.current.addTrack(newTrack, localStreamRef.current);
            }
        }
    }, []);

    // ── Screen share ──
    const startScreenShare = useCallback(async () => {
        try {
            const screenStream = await navigator.mediaDevices.getDisplayMedia({
                video: screenShareVideo(userRef.current),   // HD (1080p/30) for Pro, 720p/15 otherwise
                audio: true,
            });
            screenStreamRef.current = screenStream;

            const videoTrack = screenStream.getVideoTracks()[0];
            if (peerRef.current) {
                const transceivers = peerRef.current.getTransceivers();
                const videoTransceiver = transceivers.find(t => t.receiver && t.receiver.track && t.receiver.track.kind === 'video');
                
                if (videoTransceiver && videoTransceiver.sender) {
                    await videoTransceiver.sender.replaceTrack(videoTrack);
                    if (videoTransceiver.direction === 'recvonly') {
                        videoTransceiver.direction = 'sendrecv';
                    }
                } else {
                    // Fallback
                    peerRef.current.addTrack(videoTrack, screenStream);
                }
            }

            videoTrack.onended = () => {
                stopScreenShare();
            };

            return screenStream;
        } catch (err) {
            console.error('Screen share error:', err);
            return null;
        }
    }, []);

    const stopScreenShare = useCallback(async () => {
        screenStreamRef.current?.getTracks().forEach((t) => t.stop());
        screenStreamRef.current = null;

        const videoTrack = localStreamRef.current?.getVideoTracks()[0];
        if (peerRef.current) {
            const transceivers = peerRef.current.getTransceivers();
            const videoTransceiver = transceivers.find(t => t.receiver && t.receiver.track && t.receiver.track.kind === 'video');
            
            if (videoTransceiver && videoTransceiver.sender) {
                await videoTransceiver.sender.replaceTrack(videoTrack || null);
                if (!videoTrack && videoTransceiver.direction === 'sendrecv') {
                    // If we stopped screen share and have no camera, revert to recvonly
                    videoTransceiver.direction = 'recvonly';
                }
            }
        }
    }, []);

    // ── Cleanup ──
    const cleanupCall = useCallback(() => {
        console.log('[CallProvider] cleanupCall');
        peerRef.current?.close();
        peerRef.current = null;
        localStreamRef.current?.getTracks().forEach((t) => t.stop());
        localStreamRef.current = null;
        screenStreamRef.current?.getTracks().forEach((t) => t.stop());
        screenStreamRef.current = null;
        setRemoteStream(null);
        setActiveCall(null);
        setIncomingCall(null);
        setCallStatus('idle');
        setCallType('voice');
        clearTimeout(incomingTimeoutRef.current);
    }, []);

    // ── Socket listeners ──
    useEffect(() => {
        if (!token) return;
        const socket = connectSocket(token);
        if (!socket) return;

        console.log('[CallProvider] Attaching socket listeners for:', user?.username);

        const handleIncoming = (data) => {
            console.log('[CallProvider] INCOMING CALL!', data);
            setIncomingCall(data);
            setCallStatus('ringing');
            incomingTimeoutRef.current = setTimeout(() => {
                rejectCall(data.session?._id);
            }, 30000);
        };

        // When the callee answers → caller creates the WebRTC offer
        const myId = () => String(userRef.current?._id || '');
        const isCurrentCall = (sessionId) => {
            if (!sessionId) return true;
            const ids = [activeCallRef.current?._id, incomingCallRef.current?.session?._id].filter(Boolean).map(String);
            return ids.length === 0 || ids.includes(String(sessionId)) || activeCallRef.current?._id === 'pending';
        };

        const handleAnswered = async ({ session, userId }) => {
            console.log('[CallProvider] CALL ANSWERED!', { session, userId });
            // Only the caller reacts: the answerer already set up its side in answerCall.
            // Our other devices that were still ringing just stop ringing.
            if (String(userId) === myId()) {
                if (!activeCallRef.current) { clearTimeout(incomingTimeoutRef.current); setIncomingCall(null); setCallStatus('idle'); }
                return;
            }
            setCallType(session.type || 'voice');
            setActiveCall(session);
            setIncomingCall(null);
            setCallStatus('active');
            clearTimeout(incomingTimeoutRef.current);

            // Only the CALLER creates the offer (the one who initiated)
            const currentCall = activeCallRef.current;
            const targetUserId = currentCall?.targetUserId || userId;

            if (targetUserId) {
                try {
                    const pc = createPeerConnection(targetUserId);
                    peerRef.current = pc;

                    // Add local tracks to the connection
                    let hasVideo = false;
                    const stream = localStreamRef.current;
                    if (stream) {
                        stream.getTracks().forEach((track) => {
                            console.log('[CallProvider] Caller adding track:', track.kind);
                            pc.addTrack(track, stream);
                            if (track.kind === 'video') hasVideo = true;
                        });
                    }

                    // Force an empty video transceiver if we only started with audio.
                    // This allows mid-call upgrades (screen share / camera toggle) without renegotiating.
                    if (!hasVideo && typeof pc.addTransceiver === 'function') {
                        console.log('[CallProvider] Caller adding recvonly video transceiver');
                        pc.addTransceiver('video', { direction: 'recvonly' });
                    }

                    const offer = await pc.createOffer({
                        offerToReceiveAudio: true,
                        offerToReceiveVideo: true,
                    });
                    await pc.setLocalDescription(offer);

                    console.log('[CallProvider] Sending offer to:', targetUserId);
                    socket.emit('call:offer', {
                        targetUserId,
                        offer,
                        sessionId: session._id,
                    });

                    setCallStatus('connecting');
                } catch (err) {
                    console.error('[CallProvider] Create offer error:', err);
                }
            }
        };

        const handleEnded = ({ sessionId } = {}) => {
            if (!isCurrentCall(sessionId)) return;   // a late event from an earlier call
            console.log('[CallProvider] CALL ENDED');
            cleanupCall();
        };

        const handleRejected = ({ sessionId } = {}) => {
            if (!isCurrentCall(sessionId)) return;
            console.log('[CallProvider] CALL REJECTED');
            cleanupCall();
        };

        // Answerer receives the offer → creates answer
        const handleOffer = async ({ offer, sessionId, from }) => {
            console.log('[CallProvider] RECEIVED OFFER from:', from);
            if (String(from) === myId()) return;   // never answer our own offer
            if (!isCurrentCall(sessionId)) return;
            try {
                peerRef.current?.close();
                const pc = createPeerConnection(from);
                peerRef.current = pc;

                // Set remote description first
                await pc.setRemoteDescription(new RTCSessionDescription(offer));

                // Ensure we have local media
                let stream = localStreamRef.current;
                if (!stream || stream.getTracks().every(t => t.readyState !== 'live')) {
                    const type = activeCallRef.current?.type || 'voice';
                    stream = await navigator.mediaDevices.getUserMedia({
                        audio: true,
                        video: type === 'video',
                    }).catch(() => navigator.mediaDevices.getUserMedia({ audio: true }));
                    localStreamRef.current = stream;
                }

                let hasVideo = false;
                if (stream) {
                    stream.getTracks().forEach((track) => {
                        console.log('[CallProvider] Answerer adding track:', track.kind);
                        pc.addTrack(track, stream);
                        if (track.kind === 'video') hasVideo = true;
                    });
                }
                
                // If answerer replied with voice only, ensure a transceiver exists for later upgrades
                if (!hasVideo && typeof pc.addTransceiver === 'function') {
                    console.log('[CallProvider] Answerer adding recvonly video transceiver');
                    pc.addTransceiver('video', { direction: 'recvonly' });
                }

                const answer = await pc.createAnswer();
                await pc.setLocalDescription(answer);

                console.log('[CallProvider] Sending SDP answer to:', from);
                socket.emit('call:sdp-answer', {
                    targetUserId: from,
                    answer,
                    sessionId,
                });
                setCallStatus('active');
            } catch (err) {
                console.error('[CallProvider] Handle offer error:', err);
            }
        };

        const handleSdpAnswer = async ({ answer }) => {
            console.log('[CallProvider] RECEIVED SDP ANSWER');
            try {
                if (peerRef.current && peerRef.current.signalingState !== 'stable') {
                    await peerRef.current.setRemoteDescription(new RTCSessionDescription(answer));
                }
            } catch (err) {
                console.error('[CallProvider] Handle SDP answer error:', err);
            }
        };

        const handleIceCandidate = async ({ candidate }) => {
            try {
                if (peerRef.current && candidate) {
                    await peerRef.current.addIceCandidate(new RTCIceCandidate(candidate));
                }
            } catch (err) {
                // Ignore ICE candidate errors after connection is established
                if (peerRef.current?.iceConnectionState !== 'connected') {
                    console.error('[CallProvider] ICE candidate error:', err);
                }
            }
        };

        const handleMediaToggled = ({ userId, type, enabled }) => {
            console.log('[CallProvider] Media toggled:', { userId, type, enabled });
        };

        // Our call is ringing on the other side: keep its real id so hanging up now cancels it there too
        const handleRinging = ({ sessionId }) => {
            setActiveCall(prev => (prev && prev._id === 'pending' ? { ...prev, _id: sessionId } : prev));
        };

        socket.on('call:incoming', handleIncoming);
        socket.on('call:ringing', handleRinging);
        socket.on('call:answered', handleAnswered);
        socket.on('call:ended', handleEnded);
        socket.on('call:rejected', handleRejected);
        socket.on('call:offer', handleOffer);
        socket.on('call:sdp-answer', handleSdpAnswer);
        socket.on('call:ice-candidate', handleIceCandidate);
        socket.on('call:media-toggled', handleMediaToggled);

        return () => {
            socket.off('call:incoming', handleIncoming);
            socket.off('call:ringing', handleRinging);
            socket.off('call:answered', handleAnswered);
            socket.off('call:ended', handleEnded);
            socket.off('call:rejected', handleRejected);
            socket.off('call:offer', handleOffer);
            socket.off('call:sdp-answer', handleSdpAnswer);
            socket.off('call:ice-candidate', handleIceCandidate);
            socket.off('call:media-toggled', handleMediaToggled);
        };
    }, [token, cleanupCall, createPeerConnection, rejectCall]);

    const value = {
        incomingCall,
        activeCall,
        callType,
        callStatus,
        remoteStream,
        localStreamRef,
        screenStreamRef,
        initiateCall,
        answerCall,
        rejectCall,
        endCall,
        toggleMedia,
        startScreenShare,
        stopScreenShare,
    };

    return (
        <CallContext.Provider value={value}>
            {children}

            {/* Global Incoming Call Overlay */}
            {incomingCall && callStatus === 'ringing' && !activeCall && (
                <IncomingCallOverlay
                    callData={incomingCall}
                    onAnswer={() => answerCall(incomingCall.session?._id)}
                    onDecline={() => rejectCall(incomingCall.session?._id)}
                />
            )}

            {/* Global Call Modal */}
            {activeCall && (
                <CallModal
                    callSession={activeCall}
                    user={user}
                    type={callType}
                    callStatus={callStatus}
                    remoteStream={remoteStream}
                    localStreamRef={localStreamRef}
                    screenStreamRef={screenStreamRef}
                    onEnd={(id) => endCall(id)}
                    onToggleMedia={toggleMedia}
                    onStartScreenShare={startScreenShare}
                    onStopScreenShare={stopScreenShare}
                />
            )}
        </CallContext.Provider>
    );
}
