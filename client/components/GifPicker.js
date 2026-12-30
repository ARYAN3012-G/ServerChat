import { useState, useEffect, useRef } from 'react';
import { FiSearch } from 'react-icons/fi';
import api from '../services/api';

export default function GifPicker({ onSelect }) {
    const [query, setQuery] = useState('');
    const [gifs, setGifs] = useState([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState(null);
    const debounceRef = useRef(null);
    const requestRef = useRef(0);

    const load = async (q) => {
        const id = ++requestRef.current;
        setLoading(true);
        setError(null);
        try {
            const { data } = q
                ? await api.get(`/gifs/search?q=${encodeURIComponent(q)}&limit=24`)
                : await api.get('/gifs/trending?limit=24');
            if (id !== requestRef.current) return; // a newer search finished first
            setGifs(data.results || []);
        } catch (e) {
            if (id !== requestRef.current) return;
            setGifs([]);
            setError(e.response?.data?.code === 'NOT_CONFIGURED'
                ? 'GIFs are not set up on this server yet.'
                : (e.response?.data?.message || 'Could not load GIFs. Try again.'));
        } finally {
            if (id === requestRef.current) setLoading(false);
        }
    };

    useEffect(() => { load(''); }, []);

    // Search as you type (debounced)
    const onChange = (e) => {
        const value = e.target.value;
        setQuery(value);
        clearTimeout(debounceRef.current);
        debounceRef.current = setTimeout(() => load(value.trim()), 350);
    };
    useEffect(() => () => clearTimeout(debounceRef.current), []);

    return (
        <div className="w-[320px] max-w-[calc(100vw-1.5rem)] h-[400px] max-h-[60vh] bg-dark-800 border border-white/10 rounded-xl flex flex-col overflow-hidden shadow-2xl" role="dialog" aria-label="GIF picker">
            <div className="p-2 border-b border-white/5 bg-dark-900">
                <form onSubmit={(e) => { e.preventDefault(); clearTimeout(debounceRef.current); load(query.trim()); }} className="relative">
                    <FiSearch className="absolute left-3 top-1/2 -translate-y-1/2 text-white/40" />
                    <input
                        type="text"
                        autoFocus
                        value={query}
                        onChange={onChange}
                        placeholder="Search GIPHY"
                        aria-label="Search GIFs"
                        className="w-full bg-dark-800 text-sm text-white rounded-lg pl-9 pr-3 py-2 outline-none border border-white/5 focus:border-indigo-500 transition-colors"
                    />
                </form>
            </div>
            <div className="flex-1 overflow-y-auto p-2 bg-dark-900">
                {loading ? (
                    <div className="text-center text-white/40 text-sm mt-4">Loading GIFs...</div>
                ) : error ? (
                    <div className="text-center text-white/50 text-sm mt-6 px-4">{error}</div>
                ) : gifs.length === 0 ? (
                    <div className="text-center text-white/40 text-sm mt-6">No GIFs found</div>
                ) : (
                    <div className="columns-2 gap-2 space-y-2">
                        {gifs.map((gif) => (
                            <button key={gif.id} type="button" onClick={() => onSelect(gif.url)} title={gif.title}
                                className="block w-full rounded overflow-hidden hover:opacity-80 transition-opacity focus:outline-none focus:ring-2 focus:ring-indigo-500">
                                <img src={gif.preview} alt={gif.title} loading="lazy" className="w-full" />
                            </button>
                        ))}
                    </div>
                )}
            </div>
            <div className="px-2 py-1 text-[10px] text-white/30 text-right bg-dark-900 border-t border-white/5">Powered by GIPHY</div>
        </div>
    );
}
