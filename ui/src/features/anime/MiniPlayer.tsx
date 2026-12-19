/**
 * Mini-player: janela flutuante (Electron) que toca o mesmo stream HLS do
 * player principal. O player principal manda o estado por IPC e esta janela
 * devolve comandos (play/pause/seek/tempo) para manter as duas em sincronia.
 *
 * Params: url (stream no proxy), title (nome do episódio), sub (anime),
 * t (segundos), p=1 (começa pausado). Sem o Layout do app.
 */

import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import Hls from 'hls.js';
import {
  Maximize2,
  Pause,
  Play,
  RotateCcw,
  RotateCw,
  Volume1,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';

const params = new URLSearchParams(window.location.search);
const streamUrl = params.get('url') || '';
const windowTitle = params.get('title') || 'Hiraku';
const startAt = Number(params.get('t') || 0);
const startPaused = params.get('p') === '1';

function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export default function MiniPlayer() {
  const videoRef = useRef<HTMLVideoElement>(null);
  const lastSent = useRef(0);
  const remoteSeek = useRef(false);
  const remoteVolume = useRef(false);
  const hideTimer = useRef<number | null>(null);

  const [playing, setPlaying] = useState(false);
  const [muted, setMuted] = useState(false);
  const [volume, setVolume] = useState(1);
  const [current, setCurrent] = useState(0);
  const [duration, setDuration] = useState(0);
  const [showControls, setShowControls] = useState(true);

  // Título nativo da janela (taskbar/alt-tab): nome do episódio, nunca a URL
  useEffect(() => {
    document.title = windowTitle;
  }, []);

  // ── Stream + sincronização com a janela principal ────────────────────────
  useEffect(() => {
    const video = videoRef.current;
    const api = window.electronAPI;
    if (!video || !streamUrl) return;

    let hls: Hls | null = null;
    if (Hls.isSupported()) {
      hls = new Hls();
      hls.loadSource(streamUrl);
      hls.attachMedia(video);
    } else {
      video.src = streamUrl;
    }

    const onLoaded = () => {
      if (startAt > 0) video.currentTime = startAt;
      if (!startPaused) video.play().catch(() => {});
      setDuration(video.duration || 0);
    };
    video.addEventListener('loadedmetadata', onLoaded);

    const send = (cmd: { type: 'play' | 'pause' | 'seek' | 'time' | 'volume'; time?: number; volume?: number; muted?: boolean }) =>
      api?.sendMiniCommand?.(cmd);
    const onPlay = () => {
      setPlaying(true);
      send({ type: 'play', time: video.currentTime });
    };
    const onPause = () => {
      setPlaying(false);
      send({ type: 'pause', time: video.currentTime });
    };
    const onSeeked = () => {
      if (remoteSeek.current) {
        remoteSeek.current = false;
        return;
      }
      send({ type: 'seek', time: video.currentTime });
    };
    const onTime = () => {
      setCurrent(video.currentTime);
      const now = Date.now();
      if (now - lastSent.current < 1000) return;
      lastSent.current = now;
      send({ type: 'time', time: video.currentTime });
    };
    const onDuration = () => setDuration(video.duration || 0);
    const onVolume = () => {
      setMuted(video.muted);
      setVolume(video.volume);
      if (remoteVolume.current) {
        remoteVolume.current = false;
        return;
      }
      send({ type: 'volume', volume: video.volume, muted: video.muted });
    };
    video.addEventListener('play', onPlay);
    video.addEventListener('pause', onPause);
    video.addEventListener('seeked', onSeeked);
    video.addEventListener('timeupdate', onTime);
    video.addEventListener('durationchange', onDuration);
    video.addEventListener('volumechange', onVolume);

    const offState = api?.onPlayerState?.((state) => {
      if (state.type === 'pause') {
        if (!video.paused) video.pause();
      } else if (state.type === 'sync' || state.type === 'seek') {
        if (typeof state.time === 'number' && Math.abs(video.currentTime - state.time) > 1.5) {
          remoteSeek.current = true;
          video.currentTime = state.time;
        }
      } else if (state.type === 'volume' && typeof state.volume === 'number') {
        const nextMuted = state.muted === true;
        if (video.volume !== state.volume || video.muted !== nextMuted) {
          remoteVolume.current = true;
          video.volume = state.volume;
          video.muted = nextMuted;
        }
      }
    });

    return () => {
      video.removeEventListener('loadedmetadata', onLoaded);
      video.removeEventListener('play', onPlay);
      video.removeEventListener('pause', onPause);
      video.removeEventListener('seeked', onSeeked);
      video.removeEventListener('timeupdate', onTime);
      video.removeEventListener('durationchange', onDuration);
      video.removeEventListener('volumechange', onVolume);
      offState?.();
      hls?.destroy();
    };
  }, []);

  // ── Controles ────────────────────────────────────────────────────────────
  const revealControls = useCallback(() => {
    setShowControls(true);
    if (hideTimer.current) window.clearTimeout(hideTimer.current);
    hideTimer.current = window.setTimeout(() => {
      if (!videoRef.current?.paused) setShowControls(false);
    }, 2500);
  }, []);

  useEffect(() => {
    revealControls();
    return () => {
      if (hideTimer.current) window.clearTimeout(hideTimer.current);
    };
  }, [revealControls]);

  const togglePlay = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    if (video.paused) video.play().catch(() => {});
    else video.pause();
  }, []);

  const skip = useCallback((delta: number) => {
    const video = videoRef.current;
    if (!video) return;
    const max = Number.isFinite(video.duration) ? video.duration : Infinity;
    video.currentTime = Math.max(0, Math.min(max, video.currentTime + delta));
  }, []);

  const setVolumeTo = useCallback((value: number) => {
    const video = videoRef.current;
    if (!video) return;
    video.muted = value === 0;
    video.volume = value;
  }, []);

  const toggleMute = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    video.muted = !video.muted;
  }, []);

  const onSeek = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    const video = videoRef.current;
    if (!video || !Number.isFinite(video.duration) || video.duration <= 0) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const fraction = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
    video.currentTime = fraction * video.duration;
  }, []);

  // Volta para a reprodução normal: devolve o tempo ao player principal,
  // manda ele tocar e fecha esta janela (como sair do PiP).
  const restoreToApp = useCallback(() => {
    const video = videoRef.current;
    window.electronAPI?.sendMiniCommand?.({ type: 'restore', time: video?.currentTime ?? 0 });
    window.electronAPI?.closeMini?.();
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === ' ' || e.key === 'k') {
        e.preventDefault();
        togglePlay();
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        skip(-10);
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        skip(10);
      } else if (e.key === 'Escape') {
        window.electronAPI?.closeMini?.();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [togglePlay, skip]);

  const progress = duration > 0 ? Math.min(100, (current / duration) * 100) : 0;
  const dragArea = { WebkitAppRegion: 'drag' } as CSSProperties;
  const noDrag = { WebkitAppRegion: 'no-drag' } as CSSProperties;

  return (
    <div className="fixed inset-0 bg-black flex flex-col select-none" onMouseMove={revealControls}>
      {/* Cabeçalho sobreposto ao vídeo (arrastável, sem tarja) */}
      <div
        className={`absolute top-0 inset-x-0 z-30 h-8 flex items-center gap-2 px-2 bg-transparent transition-opacity duration-300 ${
          showControls || !playing ? 'opacity-100' : 'opacity-0 pointer-events-none'
        }`}
        style={dragArea}
      >
        <img src="/logo.png" alt="" className="w-4 h-4 object-contain drop-shadow" />
        <span className="font-display text-[11px] tracking-wide text-gray-100 truncate drop-shadow-[0_1px_2px_rgba(0,0,0,0.9)]">
          {windowTitle}
        </span>
        <span className="flex-1" />
        <button
          type="button"
          onClick={restoreToApp}
          title="Voltar ao player"
          className="p-1 rounded text-gray-300 hover:text-white hover:bg-white/10 transition-colors"
          style={noDrag}
        >
          <Maximize2 size={13} />
        </button>
        <button
          type="button"
          onClick={() => window.electronAPI?.closeMini?.()}
          title="Fechar"
          className="p-1 rounded text-gray-300 hover:text-white hover:bg-white/10 transition-colors"
          style={noDrag}
        >
          <X size={14} />
        </button>
      </div>

      {/* Vídeo + controles próprios */}
      <div className="relative flex-1 min-h-0" onDoubleClick={togglePlay}>
        <video
          ref={videoRef}
          onClick={togglePlay}
          playsInline
          disablePictureInPicture
          className="absolute inset-0 w-full h-full object-contain bg-black"
        />

        <div
          className={`absolute inset-x-0 bottom-0 z-20 px-3 pb-2 pt-10 bg-gradient-to-t from-black/90 to-transparent transition-opacity duration-300 ${
            showControls || !playing ? 'opacity-100' : 'opacity-0 pointer-events-none'
          }`}
        >
          {/* Barra de progresso */}
          <div
            onClick={onSeek}
            className="h-1.5 rounded-full bg-white/20 cursor-pointer group relative mb-2"
          >
            <div
              className="absolute inset-y-0 left-0 rounded-full bg-accent"
              style={{ width: `${progress}%` }}
            />
            <div
              className="absolute top-1/2 -translate-y-1/2 w-3 h-3 rounded-full bg-accent opacity-0 group-hover:opacity-100 transition-opacity"
              style={{ left: `calc(${progress}% - 6px)` }}
            />
          </div>

          {/* Botões */}
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={togglePlay}
              className="p-1.5 rounded-full bg-white/10 hover:bg-white/20 text-white transition-colors"
            >
              {playing ? <Pause size={16} /> : <Play size={16} />}
            </button>
            <button
              type="button"
              onClick={() => skip(-10)}
              title="-10s"
              className="p-1.5 rounded-full text-gray-300 hover:text-white hover:bg-white/10 transition-colors"
            >
              <RotateCcw size={15} />
            </button>
            <button
              type="button"
              onClick={() => skip(10)}
              title="+10s"
              className="p-1.5 rounded-full text-gray-300 hover:text-white hover:bg-white/10 transition-colors"
            >
              <RotateCw size={15} />
            </button>
            <span className="text-[11px] font-mono tabular-nums text-gray-300">
              {formatTime(current)} / {formatTime(duration)}
            </span>
            <span className="flex-1" />
            <button
              type="button"
              onClick={toggleMute}
              title="Mudo"
              className="p-1.5 rounded-full text-gray-300 hover:text-white hover:bg-white/10 transition-colors"
            >
              {muted || volume === 0 ? (
                <VolumeX size={15} />
              ) : volume < 0.5 ? (
                <Volume1 size={15} />
              ) : (
                <Volume2 size={15} />
              )}
            </button>
            <input
              type="range"
              min={0}
              max={1}
              step={0.05}
              value={muted ? 0 : volume}
              onChange={(e) => setVolumeTo(Number(e.target.value))}
              className="w-16 accent-accent cursor-pointer"
              aria-label="Volume"
            />
          </div>
        </div>
      </div>
    </div>
  );
}
