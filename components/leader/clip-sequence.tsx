'use client';

import { useState, useCallback } from 'react';
import { CinematicPlayer } from '@/components/video/cinematic-player';
import { ScrollReveal } from '@/components/shared/scroll-reveal';
import { FocusedOverlay } from './focused-overlay';
import { FIRST_EVENT_YEAR, groupClipsByYear } from '@/lib/clips';
import type { Clip } from '@/lib/clips';
import { trackEvent } from '@/lib/analytics';
import { ANALYTICS_EVENTS } from '@/lib/constants';
import { extractPullQuote } from '@/lib/pull-quote';
import { PROFILE_COPY } from '@/lib/site-copy';

interface ClipSequenceProps {
  clips: Clip[];
  leaderName: string;
  heroSegmentId?: string | null;
}

// A 2026 clip: a finished video with its captions in the picture, so its words also
// sit under it as text.
function isFinished(clip: Clip): boolean {
  return clip.origin === 'public_clip';
}

function durationSec(clip: Clip): number {
  return Math.round(clip.durationMs / 1000);
}

function thumbnailUrl(clip: Clip): string | null {
  if (!clip.playbackId) return null;
  const t = clip.trimStartMs ? Math.floor(clip.trimStartMs / 1000) : 0;
  return `https://image.mux.com/${clip.playbackId}/thumbnail.jpg?time=${t}&width=640`;
}

// The words of a 2026 clip, folded away under a native disclosure.
function Transcript({ clip, className = '' }: { clip: Clip; className?: string }) {
  return (
    <details data-transcript="" className={className}>
      <summary className="cursor-pointer text-sm font-medium text-cv-muted hover:text-cv-charcoal transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-4">
        {PROFILE_COPY.transcriptLabel}
      </summary>
      <p className="mt-3 text-cv-charcoal/85 font-body text-sm leading-relaxed">
        {clip.text}
      </p>
    </details>
  );
}

// Thumbnail and label of a card. A 2026 clip shows its title, a 2025 clip a pull quote.
function ClipCardBody({ clip }: { clip: Clip }) {
  const thumb = thumbnailUrl(clip);
  const dur = durationSec(clip);
  const playable = !!clip.playbackId;

  return (
    <>
      {/* Thumbnail */}
      <div className="relative aspect-video overflow-hidden bg-cv-cinematic/10">
        {thumb ? (
          <img
            src={thumb}
            alt=""
            className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300"
          />
        ) : (
          <div className="w-full h-full flex items-center justify-center">
            <span className="text-cv-muted text-xs">No video</span>
          </div>
        )}

        {/* Play overlay on hover */}
        {playable && (
          <div className="absolute inset-0 flex items-center justify-center bg-black/25 opacity-0 group-hover:opacity-100 transition-opacity">
            <div className="w-11 h-11 rounded-full bg-cv-gold/90 flex items-center justify-center shadow-lg">
              <svg viewBox="0 0 24 24" className="w-4 h-4 ml-0.5 text-white fill-current">
                <polygon points="5,3 19,12 5,21" />
              </svg>
            </div>
          </div>
        )}

        {/* Duration badge */}
        <div className="absolute bottom-2 right-2 bg-black/60 text-white text-xs px-1.5 py-0.5 rounded font-mono leading-none">
          {dur}s
        </div>
      </div>

      {/* Quote preview, or a 2026 clip's title */}
      <div className="p-3 sm:p-4">
        {clip.title ? (
          <p className="text-cv-charcoal text-sm leading-snug line-clamp-2 font-body">
            {clip.title}
          </p>
        ) : (
          <p className="text-cv-charcoal text-sm leading-snug line-clamp-2 font-body">
            &ldquo;{extractPullQuote(clip.text)}&rdquo;
          </p>
        )}
      </div>
    </>
  );
}

interface ClipCardProps {
  clip: Clip;
  onOpen: () => void;
}

function ClipCard({ clip, onOpen }: ClipCardProps) {
  const playable = !!clip.playbackId;

  // 2025: the card is one button, as before
  if (!isFinished(clip)) {
    return (
      <button
        data-clip-origin={clip.origin}
        onClick={() => playable && onOpen()}
        disabled={!playable}
        className={`group text-left w-full bg-white/40 rounded-xl overflow-hidden border border-cv-border/50 transition-all duration-200 ${
          playable ? 'hover:border-cv-gold/50 hover:shadow-lg cursor-pointer' : 'opacity-60 cursor-default'
        }`}
      >
        <ClipCardBody clip={clip} />
      </button>
    );
  }

  // 2026: the same card, with the transcript under the button that plays it. The button
  // clips its own top corners, so nothing around it hides its focus ring.
  return (
    <div
      data-clip-origin={clip.origin}
      className={`bg-white/40 rounded-xl border border-cv-border/50 transition-all duration-200 ${
        playable ? 'hover:border-cv-gold/50 hover:shadow-lg' : 'opacity-60'
      }`}
    >
      <button
        type="button"
        onClick={() => playable && onOpen()}
        disabled={!playable}
        className={`group text-left w-full rounded-t-xl overflow-hidden ${playable ? 'cursor-pointer' : 'cursor-default'}`}
      >
        <ClipCardBody clip={clip} />
      </button>
      <Transcript clip={clip} className="px-3 sm:px-4 pb-3 sm:pb-4" />
    </div>
  );
}

interface FeaturedClipProps {
  clip: Clip;
  leaderName: string;
  onOpen: () => void;
}

function FeaturedClip({ clip, leaderName, onOpen }: FeaturedClipProps) {
  const finished = isFinished(clip);

  return (
    <ScrollReveal>
      <div
        data-clip-origin={clip.origin}
        className="grid grid-cols-1 md:grid-cols-2 gap-6 sm:gap-10 items-center mb-12 sm:mb-16"
      >
        <div
          className={clip.playbackId ? 'cursor-pointer' : undefined}
          onClick={() => clip.playbackId && onOpen()}
          role={clip.playbackId ? 'button' : undefined}
          tabIndex={clip.playbackId ? 0 : undefined}
          onKeyDown={(e) => { if (e.key === 'Enter' && clip.playbackId) onOpen(); }}
        >
          {clip.playbackId ? (
            <CinematicPlayer
              playbackId={clip.playbackId}
              words={clip.words}
              trimStartMs={clip.trimStartMs}
              trimEndMs={clip.trimEndMs}
              autoPlay
              muted
              eventYear={clip.eventYear}
              finished={finished}
            />
          ) : (
            <div className="aspect-video bg-cv-cinematic/10 rounded-xl flex items-center justify-center">
              <p className="text-cv-muted text-sm">Video coming soon</p>
            </div>
          )}
        </div>

        <div>
          {clip.title ? (
            <p className="font-display text-xl md:text-2xl font-bold text-cv-charcoal leading-relaxed">
              {clip.title}
            </p>
          ) : (
            <blockquote className="font-display text-xl md:text-2xl font-bold text-cv-charcoal leading-relaxed">
              &ldquo;{extractPullQuote(clip.text)}&rdquo;
            </blockquote>
          )}
          <p className="text-cv-muted text-sm mt-3">-- {leaderName}</p>
          {clip.playbackId && (
            <button
              onClick={onOpen}
              className="mt-5 inline-flex items-center gap-2 text-sm font-medium text-cv-sage hover:text-cv-sage/70 transition-colors"
            >
              <span className="w-7 h-7 rounded-full bg-cv-sage/15 flex items-center justify-center">
                <svg viewBox="0 0 24 24" className="w-3 h-3 ml-0.5 fill-cv-sage">
                  <polygon points="5,3 19,12 5,21" />
                </svg>
              </span>
              Watch with sound
            </button>
          )}
          {finished && <Transcript clip={clip} className="mt-5" />}
        </div>
      </div>
    </ScrollReveal>
  );
}

interface ClipGridProps {
  clips: Clip[];
  // "MORE CLIPS" above the grid, when it follows a featured clip
  label: boolean;
  onOpen: (clip: Clip) => void;
}

function ClipGrid({ clips, label, onOpen }: ClipGridProps) {
  return (
    <ScrollReveal delay={0.1}>
      {label && (
        <p className="font-mono-label text-cv-muted text-xs tracking-widest mb-5">
          MORE CLIPS
        </p>
      )}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
        {clips.map((clip) => (
          <ClipCard
            key={clip.id}
            clip={clip}
            onOpen={() => onOpen(clip)}
          />
        ))}
      </div>
    </ScrollReveal>
  );
}

export function ClipSequence({ clips, leaderName, heroSegmentId }: ClipSequenceProps) {
  const [focusedClip, setFocusedClip] = useState<Clip | null>(null);
  const [scrollPosition, setScrollPosition] = useState(0);

  // The overlay holds the page still while it is open and hands focus back when it closes
  const openFocus = useCallback((clip: Clip) => {
    setScrollPosition(window.scrollY);
    setFocusedClip(clip);
    trackEvent(ANALYTICS_EVENTS.CLIP_FOCUS_OPEN, { segment_id: clip.id });
  }, []);

  const closeFocus = useCallback(() => {
    trackEvent(ANALYTICS_EVENTS.CLIP_FOCUS_CLOSE);
    setFocusedClip(null);
    window.scrollTo(0, scrollPosition);
  }, [scrollPosition]);

  // Newest year first. Year headings only when there are clips from more than one year.
  const groups = groupClipsByYear(clips);

  // Featured: the first clip of the newest year when that is later than 2025. Otherwise, as
  // before: hero_segment_id match, else highest quality (first in sorted list).
  const newest = groups[0];
  const featured =
    newest && newest.year > FIRST_EVENT_YEAR
      ? newest.clips[0]
      : clips.find(c => c.id === heroSegmentId) ?? clips[0];

  if (!featured) return null;

  const overlay = focusedClip && (
    <FocusedOverlay
      clip={focusedClip}
      leaderName={leaderName}
      onClose={closeFocus}
    />
  );

  // One year: the featured clip, then the rest, with no heading
  if (groups.length < 2) {
    const gridClips = clips.filter(c => c.id !== featured.id);
    return (
      <>
        {/* Zone 1 - Featured clip */}
        <FeaturedClip clip={featured} leaderName={leaderName} onOpen={() => openFocus(featured)} />

        {/* Zone 2 - Clip grid */}
        {gridClips.length > 0 && <ClipGrid clips={gridClips} label onOpen={openFocus} />}

        {/* Focused overlay */}
        {overlay}
      </>
    );
  }

  // Both years: each under a small "Recorded ..." label, newest first. The featured clip leads its year.
  return (
    <>
      {groups.map((group, i) => {
        const leads = group.clips.some(c => c.id === featured.id);
        const gridClips = group.clips.filter(c => c.id !== featured.id);
        return (
          <div key={group.year} className={i > 0 ? 'mt-12 sm:mt-16' : undefined}>
            <ScrollReveal>
              {/* The year is a detail of when the clips were recorded, not a heading over the person */}
              <h3
                data-year-heading={group.year}
                className="font-mono-label text-cv-muted text-xs tracking-widest uppercase mb-6"
              >
                {PROFILE_COPY.clipYearHeading(group.year)}
              </h3>
            </ScrollReveal>
            {leads && (
              <FeaturedClip clip={featured} leaderName={leaderName} onOpen={() => openFocus(featured)} />
            )}
            {gridClips.length > 0 && <ClipGrid clips={gridClips} label={leads} onOpen={openFocus} />}
          </div>
        );
      })}

      {/* Focused overlay */}
      {overlay}
    </>
  );
}
