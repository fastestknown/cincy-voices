import { notFound } from 'next/navigation';
import type { Metadata } from 'next';
import Link from 'next/link';
import {
  getLeaderBySlug,
  getLeaderClips,
  getLeaderQuotes,
  getRelatedLeaders,
  getLeaderTopicCounts,
  getLeaderStats,
  getAllLeaderSlugs,
  getYearLeaders,
  hasPublic2026,
} from '@/lib/queries';
import { leaderYears, yearMark } from '@/lib/clips';
import { getEditorialArticleForLeader } from '@/lib/editorial';
import { SITE } from '@/lib/constants';
import { PROFILE_COPY } from '@/lib/site-copy';
import { ProfileHero } from '@/components/leader/profile-hero';
import { ClipSequence } from '@/components/leader/clip-sequence';
import { QuoteMosaic } from '@/components/leader/quote-mosaic';
import { TopicMap } from '@/components/leader/topic-map';
import { RelatedLeaders } from '@/components/leader/related-leaders';
import { ScrollReveal } from '@/components/shared/scroll-reveal';
import { RecommendationProvider, RecommendationButton } from '@/components/shared/recommendation-form';
import { RECOMMENDATION_LEADERS } from '@/lib/recommendations';

export const revalidate = 3600;

// The class shown in the row of other leaders, for someone with no 2025 related leaders.
const CLASS_ROW_YEAR = 2026;

export async function generateStaticParams() {
  const slugs = await getAllLeaderSlugs();
  return slugs.map(slug => ({ slug }));
}

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }): Promise<Metadata> {
  const { slug } = await params;
  const leader = await getLeaderBySlug(slug);
  if (!leader) return {};

  return {
    title: leader.name,
    description: leader.hero_quote ?? `${leader.name}, ${leader.role ?? 'fractional leader'} in Cincinnati`,
    openGraph: {
      title: `${leader.name} | ${SITE.name}`,
      description: leader.hero_quote ?? SITE.tagline,
      url: `${SITE.url}/leaders/${leader.slug}`,
    },
  };
}

export default async function LeaderProfilePage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const leader = await getLeaderBySlug(slug);
  if (!leader) notFound();

  const [clips, quotes, relatedLeaders, topicCounts, stats, siteHas2026] = await Promise.all([
    getLeaderClips(leader.id),
    getLeaderQuotes(leader.id),
    getRelatedLeaders(leader.id),
    getLeaderTopicCounts(leader.id),
    getLeaderStats(leader.id),
    hasPublic2026(),
  ]);
  const editorialArticle = getEditorialArticleForLeader(leader.slug);

  // The years this leader took part, from data. Shown only once the site has a 2026 leader.
  const publicClipYears = clips.filter(clip => clip.origin === 'public_clip').map(clip => clip.eventYear);
  const heroYearMark = yearMark(leaderYears(leader.cohort, publicClipYears), siteHas2026);

  // Someone with no related leaders from a 2025 conversation, but with 2026 clips, gets a row
  // of the other public 2026 leaders in its place.
  const classmates =
    relatedLeaders.length === 0 && clips.some(clip => clip.eventYear === CLASS_ROW_YEAR)
      ? (await getYearLeaders(CLASS_ROW_YEAR)).filter(other => other.id !== leader.id)
      : [];

  const recommendationsEnabled = process.env.RECOMMENDATIONS_ENABLED === 'true' && Object.hasOwn(RECOMMENDATION_LEADERS, leader.slug);
  const content = (
    <>
      {/* Cinematic hero - full-bleed photo left, dossier info right */}
      <ProfileHero
        leader={leader}
        clipCount={stats.clipCount}
        quoteCount={quotes.length}
        topicCount={topicCounts.length}
        totalMinutes={stats.totalMinutes}
        yearMark={heroYearMark}
      />

      {/* Bio section */}
      {leader.bio_summary && (
        <section className="bg-cv-cream py-10 sm:py-16 px-4 sm:px-6">
          <div className="max-w-content mx-auto">
            <ScrollReveal>
              <div className="max-w-3xl">
                <span className="font-mono-label text-cv-muted text-xs tracking-widest">BIO</span>
                <p className="mt-4 text-cv-charcoal/85 font-body text-lg leading-relaxed">
                  {leader.bio_summary}
                </p>
              </div>
            </ScrollReveal>
          </div>
        </section>
      )}

      {editorialArticle && (
        <section className="bg-cv-cream px-4 sm:px-6 pb-10 sm:pb-16">
          <div className="max-w-content mx-auto">
            <ScrollReveal>
              <Link
                href={`/editorial/${editorialArticle.slug}`}
                className="group block max-w-4xl border-y border-cv-border py-7 sm:py-9 transition-colors hover:border-cv-gold/60"
              >
                <span className="font-mono-label text-cv-muted text-xs tracking-widest">
                  EDITORIAL PROFILE
                </span>
                <div className="mt-3 flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
                  <div>
                    <h2 className="font-display text-2xl sm:text-3xl font-bold text-cv-charcoal">
                      {editorialArticle.title}
                    </h2>
                    <p className="text-cv-muted font-body text-base leading-relaxed mt-3 max-w-2xl">
                      {editorialArticle.dek}
                    </p>
                  </div>
                  <span className="shrink-0 text-sm font-medium text-cv-charcoal">
                    Read the story <span className="inline-block transition-transform group-hover:translate-x-1">-&gt;</span>
                  </span>
                </div>
              </Link>
            </ScrollReveal>
          </div>
        </section>
      )}

      {/* Quotes mosaic */}
      {recommendationsEnabled && <div className="max-w-content mx-auto px-4"><RecommendationButton /></div>}
      {quotes.length > 0 && (
        <section className="bg-cv-cream py-10 sm:py-16 px-4 sm:px-6 border-t border-cv-border/50">
          <div className="max-w-content mx-auto">
            <ScrollReveal>
              <span className="font-mono-label text-cv-muted text-xs tracking-widest">QUOTES</span>
              <h2 className="font-display text-fluid-h2 font-bold text-cv-charcoal mt-2 mb-8">
                In Their Words
              </h2>
            </ScrollReveal>
            <QuoteMosaic quotes={quotes} leaderName={leader.name} />
          </div>
        </section>
      )}

      {/* Video clips */}
      {clips.length > 0 && (
        <section className="bg-cv-cream py-10 sm:py-16 px-4 sm:px-6 border-t border-cv-border/50">
          <div className="max-w-content mx-auto">
            <ScrollReveal>
              <span className="font-mono-label text-cv-muted text-xs tracking-widest">CLIPS</span>
              <h2 className="font-display text-fluid-h2 font-bold text-cv-charcoal mt-2 mb-8">
                Watch &amp; Listen
              </h2>
            </ScrollReveal>
            <ClipSequence clips={clips} leaderName={leader.name} heroSegmentId={leader.hero_segment_id} />
          </div>
        </section>
      )}

      {/* Topic connections */}
      {topicCounts.length > 0 && (
        <section className="bg-cv-cream py-10 sm:py-16 px-4 sm:px-6 border-t border-cv-border/50">
          <div className="max-w-content mx-auto">
            <ScrollReveal>
              <span className="font-mono-label text-cv-muted text-xs tracking-widest">TOPICS</span>
              <h2 className="font-display text-fluid-h2 font-bold text-cv-charcoal mt-2 mb-8">
                What They Explore
              </h2>
            </ScrollReveal>
            <TopicMap topicCounts={topicCounts} />
          </div>
        </section>
      )}

      {/* Related leaders */}
      {relatedLeaders.length > 0 && (
        <section className="bg-cv-cream py-10 sm:py-16 px-4 sm:px-6 border-t border-cv-border/50">
          <div className="max-w-content mx-auto">
            <ScrollReveal>
              <span className="font-mono-label text-cv-muted text-xs tracking-widest">CONNECTIONS</span>
              <h2 className="font-display text-fluid-h2 font-bold text-cv-charcoal mt-2 mb-8">
                Also in the Conversation
              </h2>
            </ScrollReveal>
            <RelatedLeaders leaders={relatedLeaders} />
          </div>
        </section>
      )}

      {/* 2026 class: for someone with no related leaders above */}
      {classmates.length > 0 && (
        <section
          data-class-row={CLASS_ROW_YEAR}
          className="bg-cv-cream py-10 sm:py-16 px-4 sm:px-6 border-t border-cv-border/50"
        >
          <div className="max-w-content mx-auto">
            <ScrollReveal>
              <span className="font-mono-label text-cv-muted text-xs tracking-widest">{PROFILE_COPY.classRow.eyebrow}</span>
              <h2 className="font-display text-fluid-h2 font-bold text-cv-charcoal mt-2 mb-8">
                {PROFILE_COPY.classRow.heading}
              </h2>
            </ScrollReveal>
            <RelatedLeaders leaders={classmates.map(classmate => ({ leader: classmate }))} detail="role" />
          </div>
        </section>
      )}
    </>
  );
  return recommendationsEnabled ? <RecommendationProvider name={leader.name} slug={leader.slug}>{content}</RecommendationProvider> : content;
}
