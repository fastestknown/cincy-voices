'use client';

import { useState } from 'react';
import Link from 'next/link';
import Image from 'next/image';
import { trackEvent } from '@/lib/analytics';
import { ANALYTICS_EVENTS } from '@/lib/constants';
import type { DirectoryLeader } from '@/lib/directory';

// A larger card for the few people the homepage shows each day: picture, name, role line and
// up to three topics. On a desktop, hovering plays their short silent clip when there is one.
export function FeaturedCard({ leader }: { leader: DirectoryLeader }) {
  const [hovered, setHovered] = useState(false);

  return (
    <Link
      href={leader.href}
      data-featured-leader={leader.slug}
      onClick={() => trackEvent(ANALYTICS_EVENTS.LEADER_CARD_OPEN, { leader_slug: leader.slug, source_page: 'homepage' })}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      className="group block h-full bg-white rounded-2xl overflow-hidden border border-cv-border/50 transition-all duration-300 hover:shadow-2xl hover:-translate-y-1 focus-visible:outline focus-visible:outline-2 focus-visible:outline-cv-gold"
    >
      <div className="relative aspect-[4/3] bg-cv-border overflow-hidden">
        {leader.photo && (
          <Image
            src={leader.photo}
            alt={leader.name}
            fill
            sizes="(max-width: 640px) 100vw, (max-width: 1024px) 50vw, 33vw"
            className="object-cover"
            style={{ objectPosition: leader.photoPosition }}
          />
        )}
        {hovered && leader.microClipUrl && (
          <video src={leader.microClipUrl} autoPlay muted loop playsInline className="absolute inset-0 w-full h-full object-cover" />
        )}
      </div>
      <div className="p-5">
        <h3 className="font-display text-xl font-bold text-cv-charcoal">{leader.name}</h3>
        {leader.roleLine && <p className="text-cv-muted text-sm mt-1 font-body">{leader.roleLine}</p>}
        {leader.focus.length > 0 && <p className="text-cv-charcoal/70 text-xs mt-2">{leader.focus.join(' · ')}</p>}
        {leader.topics.length > 0 && (
          <div className="flex flex-wrap gap-1.5 mt-3">
            {leader.topics.slice(0, 3).map(topic => (
              <span key={topic.slug} className="px-2.5 py-1 rounded-full text-xs font-medium text-white/90" style={{ backgroundColor: topic.color }}>
                {topic.name}
              </span>
            ))}
          </div>
        )}
      </div>
    </Link>
  );
}
