import Link from 'next/link';
import { LeaderRows } from '@/components/directory/leader-row';
import { ScrollReveal } from '@/components/shared/scroll-reveal';
import { getYearLeaders, hasPublic2026 } from '@/lib/queries';
import { dailyOrder, dayKey } from '@/lib/directory';
import { directoryLeaderOf } from '@/lib/directory-data';
import { YEAR_PAGE_COPY, YEAR_PAGE_SHARED_COPY } from '@/lib/site-copy';
import type { EventYear } from '@/lib/site-copy';

interface YearPageProps {
  year: EventYear;
}

// The archive of one gathering, shared by /2025 and /2026: what happened that day, who recorded
// (as compact rows, in the day's order), a link to the other gathering when its page exists,
// and the invitation to a future round. A year is never a heading over people elsewhere.
export async function YearPage({ year }: YearPageProps) {
  const copy = YEAR_PAGE_COPY[year];
  const otherYear: EventYear = year === 2025 ? 2026 : 2025;

  const [yearLeaders, has2026] = await Promise.all([getYearLeaders(year), hasPublic2026()]);
  const leaders = dailyOrder(yearLeaders.map(directoryLeaderOf), person => person.id, `gathering-${year}|${dayKey(new Date())}`);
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

      <section className="max-w-bleed mx-auto px-4 sm:px-6 py-10 sm:py-16">
        <ScrollReveal>
          <h2 className="font-display text-fluid-h2 font-bold text-cv-charcoal mb-6 sm:mb-10 max-w-content mx-auto">
            {copy.leadersHeading}
          </h2>
        </ScrollReveal>
        <LeaderRows leaders={leaders} />
      </section>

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
