'use client';

import { createContext, useContext, useState, useRef, useEffect, useCallback } from 'react';
import toast from 'react-hot-toast';

const MusicPlayerContext = createContext(null);

export function useMusicPlayer() {
    const ctx = useContext(MusicPlayerContext);
    if (!ctx) throw new Error('useMusicPlayer must be used within MusicPlayerProvider');
    return ctx;
}

export default function MusicPlayerProvider({ children }) {
    const [currentTrack, setCurrentTrack] = useState(null);
    const [isPlaying, setIsPlaying] = useState(false);
    const [progress, setProgress] = useState(0);
    const [duration, setDuration] = useState(0);
    const [volume, setVolume] = useState(80);
    const [muted, setMuted] = useState(false);
    const [queue, setQueue] = useState([]);
    const [repeatMode, setRepeatMode] = useState('off'); // 'off' | 'one' | 'all'
    const [activeSessionId, setActiveSessionId] = useState(null);
    // The browser refused to start audio without a click (autoplay policy): show a "tap to play" button
    const [blocked, setBlocked] = useState(false);
    const audioRef = useRef(null);

    // Start playback and report why it failed instead of failing silently
    const tryPlay = useCallback((audio) => {
        if (!audio) return;
        audio.play().then(() => setBlocked(false)).catch((e) => {
            if (e?.name === 'NotAllowedError') { setBlocked(true); setIsPlaying(false); }
            else if (e?.name !== 'AbortError') { setIsPlaying(false); toast.error('Could not play this song'); }
        });
    }, []);
    const repeatRef = useRef(repeatMode);

    // Keep ref synced so the event listener always sees current value
    useEffect(() => { repeatRef.current = repeatMode; }, [repeatMode]);

    // Create audio element once (persists across page navigations)
    useEffect(() => {
        if (!audioRef.current) {
            audioRef.current = new Audio();
            audioRef.current.volume = volume / 100;
        }

        const audio = audioRef.current;
        const onTime = () => { setProgress(audio.currentTime); setDuration(audio.duration || 0); };
        const onEnd = () => {
            if (repeatRef.current === 'one') {
                // Replay same song
                audio.currentTime = 0;
                tryPlay(audio);
            } else {
                setIsPlaying(false);
                // playNext handles 'all' wrap-around
                playNextRef.current();
            }
        };
        const onPlay = () => { setIsPlaying(true); setBlocked(false); };
        const onPause = () => setIsPlaying(false);
        const onError = () => {
            if (!audio.getAttribute('src')) return; // cleared on stop
            setIsPlaying(false);
            toast.error('This song could not be loaded');
        };

        audio.addEventListener('timeupdate', onTime);
        audio.addEventListener('ended', onEnd);
        audio.addEventListener('play', onPlay);
        audio.addEventListener('pause', onPause);
        audio.addEventListener('error', onError);

        return () => {
            audio.removeEventListener('timeupdate', onTime);
            audio.removeEventListener('ended', onEnd);
            audio.removeEventListener('play', onPlay);
            audio.removeEventListener('pause', onPause);
            audio.removeEventListener('error', onError);
        };
    }, []);

    useEffect(() => {
        if (audioRef.current) audioRef.current.volume = muted ? 0 : volume / 100;
    }, [volume, muted]);

    const playSong = useCallback((song, songList = []) => {
        if (!song?.url) return;
        const audio = audioRef.current;
        if (!audio) return;

        setCurrentTrack(song);
        if (songList.length > 0) setQueue(songList);

        audio.src = song.url;
        setIsPlaying(true);
        tryPlay(audio);
    }, [tryPlay]);

    const togglePlay = useCallback(() => {
        const audio = audioRef.current;
        if (!audio || !currentTrack) return;
        if (isPlaying) audio.pause();
        else tryPlay(audio);
    }, [isPlaying, currentTrack, tryPlay]);

    const playNext = useCallback(() => {
        if (!currentTrack || queue.length === 0) return;
        const idx = queue.findIndex(s => s.url === currentTrack.url);
        if (idx >= 0 && idx < queue.length - 1) {
            playSong(queue[idx + 1], queue);
        } else if (repeatRef.current === 'all' && queue.length > 0) {
            // Wrap around to beginning on repeat-all
            playSong(queue[0], queue);
        }
    }, [currentTrack, queue, playSong]);

    // Keep a ref to playNext so the event listener always calls the latest version
    const playNextRef = useRef(playNext);
    useEffect(() => { playNextRef.current = playNext; }, [playNext]);

    const playPrev = useCallback(() => {
        if (!currentTrack || queue.length === 0) return;
        const idx = queue.findIndex(s => s.url === currentTrack.url);
        if (idx > 0) {
            playSong(queue[idx - 1], queue);
        } else if (repeatRef.current === 'all' && queue.length > 0) {
            playSong(queue[queue.length - 1], queue);
        }
    }, [currentTrack, queue, playSong]);

    const seekTo = useCallback((pct) => {
        const audio = audioRef.current;
        if (audio && duration) audio.currentTime = pct * duration;
    }, [duration]);

    const stopMusic = useCallback(() => {
        const audio = audioRef.current;
        if (audio) { audio.pause(); audio.removeAttribute('src'); audio.load(); }
        setBlocked(false);
        setCurrentTrack(null);
        setIsPlaying(false);
        setProgress(0);
        setDuration(0);
        setActiveSessionId(null);
    }, []);

    const toggleRepeat = useCallback(() => {
        setRepeatMode(prev => prev === 'off' ? 'one' : prev === 'one' ? 'all' : 'off');
    }, []);

    const value = {
        currentTrack, isPlaying, progress, duration, volume, muted, queue, repeatMode, activeSessionId,
        playSong, togglePlay, playNext, playPrev, seekTo, stopMusic, toggleRepeat, setActiveSessionId,
        setVolume, setMuted, setQueue,
    };

    return (
        <MusicPlayerContext.Provider value={value}>
            {children}
            {blocked && currentTrack && (
                <button type="button"
                    onClick={() => { const a = audioRef.current; if (a) { setIsPlaying(true); tryPlay(a); } }}
                    className="fixed bottom-24 left-1/2 -translate-x-1/2 z-[100] flex items-center gap-2 px-5 py-3 rounded-full bg-pink-500 hover:bg-pink-600 text-white text-sm font-semibold shadow-2xl animate-pulse">
                    ▶ Tap to start the music
                    <span className="font-normal opacity-80 max-w-[40vw] truncate">· {currentTrack.title}</span>
                </button>
            )}
        </MusicPlayerContext.Provider>
    );
}
