'use client';

import Link from 'next/link';
import { SITE } from '@/lib/constants';
import { trackEvent } from '@/lib/analytics';
import { ANALYTICS_EVENTS } from '@/lib/constants';
import { FOOTER_COPY, GATHERINGS, type EventYear } from '@/lib/site-copy';

interface SiteFooterProps {
  /** The gatherings whose archive pages exist, oldest first. */
  gatherings?: EventYear[];
}

export function SiteFooter({ gatherings = [] }: SiteFooterProps) {
  return (
    <footer className="border-t border-cv-border bg-cv-navy text-cv-light-text/60 py-10 sm:py-16">
      <div className="max-w-content mx-auto px-4 sm:px-6 text-center">
        <p className="font-display text-lg text-cv-light-text/80 mb-2">{SITE.name}</p>
        <p className="text-sm">{SITE.tagline}</p>
        {gatherings.length > 0 && (
          <p data-footer-gatherings className="text-sm mt-6">
            {FOOTER_COPY.gatheringsLead}{' '}
            {gatherings.map((year, i) => (
              <span key={year}>
                {i > 0 && <span aria-hidden="true"> &middot; </span>}
                <Link href={`/${year}`} className="text-cv-light-text/80 hover:text-cv-light-text transition-colors underline underline-offset-2">
                  {GATHERINGS[year].date}
                </Link>
              </span>
            ))}
          </p>
        )}
        <p className="text-sm mt-6">
          Cincy Voices is a{' '}
          <a
            href="https://workwithmean.ing"
            onClick={() => trackEvent(ANALYTICS_EVENTS.OUTBOUND_CLICK, { destination: 'https://workwithmean.ing' })}
            className="text-cv-light-text/80 hover:text-cv-light-text transition-colors underline underline-offset-2"
          >
            Work With Meaning
          </a>
          {' '}project. Learn more &rarr;
        </p>
      </div>
    </footer>
  );
}
