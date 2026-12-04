'use client';

import { useRef, useEffect, useState, useCallback } from 'react';
import MuxPlayer from '@mux/mux-player-react';
import { trackEvent } from '@/lib/analytics';
import { ANALYTICS_EVENTS } from '@/lib/constants';
import type { WordTimestamp } from '@/lib/types';
import { generateVttUrl } from '@/lib/captions';

interface CinematicPlayerProps {
  playbackId: string;
  words?: WordTimestamp[] | null;
  trimStartMs?: number | null;
  trimEndMs?: number | null;
  autoPlay?: boolean;
  muted?: boolean;
  loop?: boolean;
  className?: string;
  onPlay?: () => void;
  onComplete?: () => void;
  focused?: boolean;
  onFocusClose?: () => void;
  /** The clip's event year. When given, the play and complete events carry it as event_year. */
  eventYear?: number;
  /**
   * A finished video, such as a 2026 clip: it plays whole, and its captions are part of the
   * picture. Trims and word timings are ignored, and the player's own captions stay off,
   * with no caption button and no caption hotkey.
   */
  finished?: boolean;
}

// Hides the player's caption control. A finished video has its captions in the picture.
const FINISHED_VIDEO_STYLE: Record<string, string> = {
  '--captions-button': 'none',
  '--captions-menu-button': 'none',
};

export function CinematicPlayer({
  playbackId,
  words,
  trimStartMs,
  trimEndMs,
  autoPlay = false,
  muted = true,
  loop = false,
  className = '',
  onPlay,
  onComplete,
  focused = false,
  onFocusClose,
  eventYear,
  finished = false,
}: CinematicPlayerProps) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const playerRef = useRef<any>(null);
  const [captionUrl, setCaptionUrl] = useState('');
  const [isPlaying, setIsPlaying] = useState(false);
  const seekedToStart = useRef(false);

  // A finished video has no trim window and no caption track of ours
  const trimStartSec = !finished && trimStartMs ? trimStartMs / 1000 : null;
  const trimEndSec = !finished && trimEndMs ? trimEndMs / 1000 : null;
  const captionWords = finished ? null : words;

  // Video events carry the clip's year when the caller passes it
  const trackVideoEvent = useCallback(
    (name: typeof ANALYTICS_EVENTS.VIDEO_PLAY | typeof ANALYTICS_EVENTS.VIDEO_COMPLETE) => {
      trackEvent(name, eventYear != null ? { event_year: eventYear } : undefined);
    },
    [eventYear]
  );

  useEffect(() => {
    if (captionWords?.length) {
      const url = generateVttUrl(captionWords);
      setCaptionUrl(url);
      return () => URL.revokeObjectURL(url);
    }
  }, [captionWords]);

  // Seek to trim start when metadata loads
  const handleLoadedMetadata = useCallback(() => {
    if (!trimStartSec || seekedToStart.current) return;
    const el = playerRef.current;
    if (!el) return;
    const media = el.media?.nativeEl ?? el;
    if (media) {
      media.currentTime = trimStartSec;
      seekedToStart.current = true;
    }
  }, [trimStartSec]);

  // Pause at trim end
  const handleTimeUpdate = useCallback(() => {
    if (!trimEndSec) return;
    const el = playerRef.current;
    if (!el) return;
    const media = el.media?.nativeEl ?? el;
    if (media && media.currentTime >= trimEndSec) {
      media.pause();
      setIsPlaying(false);
      onComplete?.();
      trackVideoEvent(ANALYTICS_EVENTS.VIDEO_COMPLETE);
    }
  }, [trimEndSec, onComplete, trackVideoEvent]);

  // Focused mode: unmute and play from trim start
  useEffect(() => {
    if (focused && playerRef.current) {
      const el = playerRef.current;
      const media = el.media?.nativeEl ?? el;
      if (media) {
        media.muted = false;
        media.volume = 1;
        if (trimStartSec) media.currentTime = trimStartSec;
        media.play?.().catch(() => {});
      }
    }
  }, [focused, trimStartSec]);

  // Escape key closes focused mode
  useEffect(() => {
    if (!focused || !onFocusClose) return;
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onFocusClose();
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [focused, onFocusClose]);

  const handlePlayClick = useCallback(() => {
    const el = playerRef.current;
    const media = el?.media?.nativeEl ?? el;
    if (media) {
      if (!muted) { media.muted = false; media.volume = 1; }
      if (trimStartSec && media.currentTime < trimStartSec - 0.5) {
        media.currentTime = trimStartSec;
      }
      media.play?.().catch(() => {});
    }
  }, [muted, trimStartSec]);

  return (
    <div className={`relative rounded-xl overflow-hidden border border-white/10 ${
      focused ? 'ring-2 ring-cv-gold/40' : ''
    } ${className}`}>
      <MuxPlayer
        ref={playerRef}
        playbackId={playbackId}
        streamType="on-demand"
        startTime={trimStartSec ?? undefined}
        autoPlay={autoPlay ? 'muted' : false}
        muted={muted}
        loop={loop}
        preload="metadata"
        // A finished video keeps the player's captions off: hidden by default, and the "c" key
        // that would turn them on is disabled. Nothing is set for any other video.
        defaultHiddenCaptions={finished || undefined}
        hotkeys={finished ? 'noc' : undefined}
        onLoadedMetadata={handleLoadedMetadata}
        onTimeUpdate={handleTimeUpdate}
        onPlay={() => { setIsPlaying(true); onPlay?.(); trackVideoEvent(ANALYTICS_EVENTS.VIDEO_PLAY); }}
        onEnded={() => { setIsPlaying(false); onComplete?.(); trackVideoEvent(ANALYTICS_EVENTS.VIDEO_COMPLETE); }}
        style={{
          aspectRatio: '16/9',
          '--controls': muted ? 'none' : undefined,
          '--media-object-fit': 'cover',
          ...(finished ? FINISHED_VIDEO_STYLE : {}),
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
        } as Record<string, string>}
      />

      {/* Custom captions overlay */}
      {captionUrl && !finished && (
        <track
          src={captionUrl}
          kind="captions"
          srcLang="en"
          default
        />
      )}

      {/* Play button overlay when paused */}
      {!isPlaying && !autoPlay && (
        <button
          onClick={handlePlayClick}
          className="absolute inset-0 flex items-center justify-center bg-gradient-to-t from-black/40 to-transparent"
          aria-label="Play video"
        >
          <div className="w-16 h-16 rounded-full bg-cv-gold/90 flex items-center justify-center animate-pulse-once">
            <svg viewBox="0 0 24 24" className="w-6 h-6 ml-1 text-white fill-current">
              <polygon points="5,3 19,12 5,21" />
            </svg>
          </div>
        </button>
      )}

      {/* Focus close button */}
      {focused && onFocusClose && (
        <button
          onClick={onFocusClose}
          className="absolute top-4 right-4 w-8 h-8 rounded-full bg-black/50 text-white flex items-center justify-center text-sm hover:bg-black/70 transition-colors"
          aria-label="Close focused view"
        >
          ✕
        </button>
      )}
    </div>
  );
}
