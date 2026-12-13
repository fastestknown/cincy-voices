import Link from 'next/link';
import { ScrollReveal } from '@/components/shared/scroll-reveal';
import { HOME_COPY } from '@/lib/site-copy';
import type { DirectoryLeader } from '@/lib/directory';
import { FeaturedCard } from './featured-card';

interface MeetTheLeadersProps {
  /** The few to show today. */
  featured: DirectoryLeader[];
  /** How many leaders the directory has. */
  total: number;
  /** The directory's address. */
  directoryHref: string;
  /** What people help with, when it is on record. Empty hides those links. */
  focusOptions?: string[];
}

// The homepage's way in to the people: a search box, a link to everyone, and a few leaders who
// change each day. It replaces a grid of everyone, which stops working as the site grows.
export function MeetTheLeaders({ featured, total, directoryHref, focusOptions = [] }: MeetTheLeadersProps) {
  const copy = HOME_COPY.leaders;
  if (!featured.length) return null;

  return (
    <section data-meet-the-leaders className="bg-cv-cream py-12 sm:py-20 px-4 sm:px-6">
      <div className="max-w-bleed mx-auto">
        <ScrollReveal>
          <div className="max-w-content mx-auto flex flex-col lg:flex-row lg:items-end lg:justify-between gap-6 mb-8 sm:mb-12">
            <div>
              <span className="font-mono-label text-cv-muted text-xs tracking-widest">{copy.eyebrow}</span>
              <h2 className="font-display text-fluid-h2 font-bold text-cv-charcoal mt-2">{copy.heading}</h2>
              <p className="text-cv-muted font-body text-lg mt-2">{copy.note}</p>
            </div>
            <div className="w-full lg:w-auto">
              <form action={directoryHref} method="get" role="search" className="flex gap-2">
                <label htmlFor="home-search" className="sr-only">{copy.searchLabel}</label>
                <input
                  id="home-search"
                  name="q"
                  type="search"
                  placeholder={copy.searchPlaceholder}
                  autoComplete="off"
                  className="flex-1 lg:w-72 rounded-full border border-cv-border bg-white px-4 py-2.5 font-body text-sm text-cv-charcoal placeholder:text-cv-muted/70 focus:outline-none focus:border-cv-charcoal/50"
                />
                <button type="submit" className="px-5 py-2.5 rounded-full bg-cv-charcoal text-cv-light-text text-sm hover:bg-cv-navy transition-colors">
                  {copy.searchButton}
                </button>
              </form>
              <Link
                href={directoryHref}
                className="inline-block mt-3 text-cv-charcoal font-body font-medium border-b border-cv-gold/60 hover:border-cv-gold transition-colors"
              >
                {copy.seeAll(total)} &rarr;
              </Link>
            </div>
          </div>
        </ScrollReveal>

        {focusOptions.length > 0 && (
          <div className="max-w-content mx-auto mb-8">
            <p className="font-display text-xl font-bold text-cv-charcoal">{copy.needHeading}</p>
            <div className="flex flex-wrap gap-2 mt-3">
              {focusOptions.map(option => (
                <Link
                  key={option}
                  href={`${directoryHref}?focus=${encodeURIComponent(option)}`}
                  className="px-4 py-2 rounded-full bg-white border border-cv-border text-sm text-cv-charcoal hover:border-cv-charcoal/40 transition-colors"
                >
                  {option}
                </Link>
              ))}
            </div>
          </div>
        )}

        <ul className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4 sm:gap-6">
          {featured.map((leader, i) => (
            <li key={leader.id}>
              <ScrollReveal delay={i * 0.08} className="h-full">
                <FeaturedCard leader={leader} />
              </ScrollReveal>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
