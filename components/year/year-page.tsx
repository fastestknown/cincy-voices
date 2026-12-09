import Link from 'next/link';
import { LeaderGrid } from '@/components/homepage/leader-grid';
import { ScrollReveal } from '@/components/shared/scroll-reveal';
import { getYearLeaders, hasPublic2026 } from '@/lib/queries';
import { YEAR_PAGE_COPY, YEAR_PAGE_SHARED_COPY } from '@/lib/site-copy';
import type { EventYear } from '@/lib/site-copy';

interface YearPageProps {
  year: EventYear;
}

// One page per event year, shared by /2025 and /2026: the intro, that year's public leaders,
// a link to the other year when that page exists, and the invitation to a future round.
export async function YearPage({ year }: YearPageProps) {
  const copy = YEAR_PAGE_COPY[year];
  const otherYear: EventYear = year === 2025 ? 2026 : 2025;

  const [leaders, has2026] = await Promise.all([getYearLeaders(year), hasPublic2026()]);
  // /2025 always exists. /2026 exists only once a 2026 leader is public.
  const otherYearExists = otherYear === 2025 || has2026;

  return (
    <div className="bg-cv-cream min-h-screen">
      <section className="pt-20 sm:pt-24 pb-6 sm:pb-8 px-4 sm:px-6">
        <div className="max-w-content mx-auto">
          <ScrollReveal>
            <span className="font-mono-label text-cv-muted text-xs tracking-widest">{copy.eyebrow}</span>
            <h1 className="font-display text-fluid-hero font-bold text-cv-charcoal mt-2">
              {copy.heading}
            </h1>
            <p className="text-cv-muted font-body text-lg mt-3 max-w-2xl">
              {copy.intro}
            </p>
            {otherYearExists && (
              <Link
                href={`/${otherYear}`}
                className="inline-block mt-6 text-cv-charcoal font-body font-medium border-b border-cv-gold/60 hover:border-cv-gold transition-colors"
              >
                {YEAR_PAGE_SHARED_COPY.otherYearLink(otherYear)}
              </Link>
            )}
          </ScrollReveal>
        </div>
      </section>

      <LeaderGrid leaders={leaders} heading={copy.leadersHeading} />

      {/* Closing invitation */}
      <section className="max-w-content mx-auto px-4 sm:px-6 pb-16 sm:pb-24">
        <ScrollReveal>
          <div className="max-w-[800px] mx-auto bg-white rounded-2xl border border-cv-border/50 p-8 sm:p-12">
            <h2 className="font-display text-fluid-h2 font-bold text-cv-charcoal leading-snug mb-4">
              {YEAR_PAGE_SHARED_COPY.futureHeading}
            </h2>
            <p className="text-cv-muted font-body text-lg leading-relaxed mb-8">
              {YEAR_PAGE_SHARED_COPY.futureBody}
            </p>
            <Link
              href="/connect"
              className="inline-block px-6 py-3 bg-cv-charcoal text-cv-light-text rounded-full text-sm hover:bg-cv-navy transition-colors"
            >
              {YEAR_PAGE_SHARED_COPY.futureLink}
            </Link>
          </div>
        </ScrollReveal>
      </section>
    </div>
  );
}
