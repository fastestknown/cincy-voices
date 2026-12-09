'use client';

import { useState, useCallback } from 'react';
import Image from 'next/image';
import Link from 'next/link';
import { ScrollReveal } from '@/components/shared/scroll-reveal';
import { YearMark } from '@/components/shared/year-mark';
import { FocusedOverlay } from '@/components/leader/focused-overlay';
import { headshotPosition } from '@/lib/headshot-position';
import { headshotSrc } from '@/lib/headshots';
import { PROFILE_COPY, TOPIC_COPY } from '@/lib/site-copy';
import type { Clip } from '@/lib/clips';
import type { Leader, Topic } from '@/lib/types';

type ClipEntry = { clip: Clip; leader: Leader };

interface YearClipGroupProps {
  clips: ClipEntry[];
  topic: Topic;
}

// Keyboard focus ring of a thumbnail. The card clips anything drawn outside the button, and
// the picture covers the button's own outline, so the ring is drawn over the picture, just
// inside the edge: a dark band with a white one inside it, so it shows on any frame.
const THUMBNAIL_FOCUS_RING =
  'focus-visible:outline-none focus-visible:after:absolute focus-visible:after:inset-0 ' +
  'focus-visible:after:rounded-t-2xl focus-visible:after:border-2 focus-visible:after:border-cv-charcoal ' +
  'focus-visible:after:outline focus-visible:after:outline-2 focus-visible:after:-outline-offset-4 ' +
  'focus-visible:after:outline-white';

// The 2026 clips filed under a topic, shown after the 2025 conversation. The page draws this
// only when there is at least one clip. Cards follow the timeline's styles.
export function YearClipGroup({ clips, topic }: YearClipGroupProps) {
  const [focused, setFocused] = useState<ClipEntry | null>(null);
  const [scrollPos, setScrollPos] = useState(0);

  // The overlay holds the page still while it is open and, when it closes, hands focus back
  // to the thumbnail that opened it
  const openFocus = useCallback((entry: ClipEntry) => {
    setScrollPos(window.scrollY);
    setFocused(entry);
  }, []);

  const closeFocus = useCallback(() => {
    setFocused(null);
    window.scrollTo(0, scrollPos);
  }, [scrollPos]);

  return (
    <section data-year-group="2026" aria-labelledby="year-group-heading" className="bg-cv-cream pb-12 sm:pb-20 px-4 sm:px-6">
      <div className="max-w-[800px] mx-auto relative">
        <ScrollReveal>
          <div className="mb-8 sm:mb-12 pl-14 md:pl-[56px]">
            <span className="font-mono-label text-cv-muted text-xs tracking-widest">
              {TOPIC_COPY.yearGroup.eyebrow}
            </span>
            <h2 id="year-group-heading" className="font-display text-[22px] sm:text-[28px] font-bold text-cv-charcoal mt-1">
              {TOPIC_COPY.yearGroup.heading}
            </h2>
          </div>
        </ScrollReveal>

        {/* Vertical line */}
        <div
          className="timeline-line hidden md:block"
          style={{
            left: '2.375rem',
            background: `linear-gradient(to bottom, ${topic.color}, ${topic.color}18)`,
          }}
        />

        <div className="space-y-8 sm:space-y-12">
          {clips.map((entry, i) => {
            const { clip, leader } = entry;
            const titleId = `year-clip-title-${clip.id}`;

            return (
              <ScrollReveal key={clip.id} delay={i * 0.04}>
                <div className="flex gap-3 sm:gap-6 relative">
                  {/* Avatar column */}
                  <div className="flex-shrink-0 flex flex-col items-center w-[52px] md:w-[72px]">
                    <Link
                      href={`/leaders/${leader.slug}`}
                      className="relative w-10 h-10 md:w-[52px] md:h-[52px] rounded-full overflow-hidden z-10 transition-transform hover:scale-110"
                      style={{ border: `3px solid ${topic.color}` }}
                    >
                      <Image
                        src={headshotSrc(leader)}
                        alt={leader.name}
                        fill
                        sizes="52px"
                        className="object-cover"
                        style={{ objectPosition: headshotPosition(leader.slug) }}
                      />
                    </Link>
                  </div>

                  {/* Content */}
                  <div className="flex-1 min-w-0">
                    {/* Name, role and year */}
                    <div className="flex flex-col sm:flex-row sm:items-baseline gap-0.5 sm:gap-2 mb-2">
                      <Link
                        href={`/leaders/${leader.slug}`}
                        className="font-semibold text-[15px] text-cv-charcoal hover:text-cv-navy transition-colors"
                      >
                        {leader.name}
                      </Link>
                      {leader.role && (
                        <span className="text-cv-muted text-xs">{leader.role}</span>
                      )}
                      <YearMark years={[clip.eventYear]} className="text-cv-muted" />
                    </div>

                    {/* Video card */}
                    <div className="rounded-2xl overflow-hidden bg-white border border-black/[0.06] hover:translate-x-1 hover:shadow-[0_12px_40px_rgba(0,0,0,0.1)] transition-all duration-400">
                      <button
                        type="button"
                        onClick={() => openFocus(entry)}
                        aria-describedby={clip.title ? titleId : undefined}
                        className={`relative block w-full aspect-video overflow-hidden group ${THUMBNAIL_FOCUS_RING}`}
                      >
                        <Image
                          src={`https://image.mux.com/${clip.playbackId}/thumbnail.jpg?time=2&width=640`}
                          alt={`${leader.name} speaking`}
                          fill
                          sizes="(max-width: 768px) 100vw, 640px"
                          className="object-cover transition-transform duration-600 group-hover:scale-105"
                        />
                        {/* Gradient overlay */}
                        <div className="absolute inset-0 bg-gradient-to-t from-cv-navy/60 via-transparent to-transparent" />
                        {/* Play button */}
                        <div
                          className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[52px] h-[52px] rounded-full flex items-center justify-center opacity-85 group-hover:opacity-100 group-hover:scale-110 transition-all duration-300"
                          style={{
                            background: topic.color,
                            boxShadow: `0 4px 20px ${topic.color}66`,
                          }}
                        >
                          <svg className="w-4 h-4 text-white ml-0.5" fill="currentColor" viewBox="0 0 20 20" aria-hidden="true">
                            <path d="M6.3 2.841A1.5 1.5 0 004 4.11V15.89a1.5 1.5 0 002.3 1.269l9.344-5.89a1.5 1.5 0 000-2.538L6.3 2.84z" />
                          </svg>
                        </div>
                      </button>

                      <div className="px-5 py-4">
                        {clip.title && (
                          <h3 id={titleId} className="font-display text-[15px] font-semibold text-cv-charcoal leading-snug">
                            {clip.title}
                          </h3>
                        )}
                        {/* The words as text, for screen readers and search */}
                        <details data-transcript="" className={clip.title ? 'mt-3' : undefined}>
                          <summary className="cursor-pointer text-sm font-medium text-cv-muted hover:text-cv-charcoal transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-4">
                            {PROFILE_COPY.transcriptLabel}
                          </summary>
                          <p className="mt-3 text-cv-charcoal/85 font-body text-sm leading-relaxed">
                            {clip.text}
                          </p>
                        </details>
                      </div>
                    </div>
                  </div>
                </div>
              </ScrollReveal>
            );
          })}
        </div>
      </div>

      {/* Focused overlay for the clip that was opened */}
      {focused && (
        <FocusedOverlay
          clip={focused.clip}
          leaderName={focused.leader.name}
          onClose={closeFocus}
        />
      )}
    </section>
  );
}
