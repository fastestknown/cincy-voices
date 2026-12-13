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
} from '@/lib/queries';
import { dayKey, sameTopics } from '@/lib/directory';
import { directoryLeaderOf, getDirectoryLeaders } from '@/lib/directory-data';
import { getEditorialArticleForLeader } from '@/lib/editorial';
import { SITE } from '@/lib/constants';
import { PROFILE_COPY } from '@/lib/site-copy';
import { ProfileHero } from '@/components/leader/profile-hero';
import { ClipSequence } from '@/components/leader/clip-sequence';
import { QuoteMosaic } from '@/components/leader/quote-mosaic';
import { TopicMap } from '@/components/leader/topic-map';
import { ConnectionSection, type Connection } from '@/components/leader/connection-list';
import { ScrollReveal } from '@/components/shared/scroll-reveal';
import { RecommendationProvider, RecommendationButton } from '@/components/shared/recommendation-form';
import { RECOMMENDATION_LEADERS } from '@/lib/recommendations';

export const revalidate = 3600;

// How many people "Talks About the Same Things" shows.
const SAME_TOPICS_LIMIT = 6;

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

  const [clips, quotes, relatedLeaders, topicCounts, stats, everyone] = await Promise.all([
    getLeaderClips(leader.id),
    getLeaderQuotes(leader.id),
    getRelatedLeaders(leader.id),
    getLeaderTopicCounts(leader.id),
    getLeaderStats(leader.id),
    getDirectoryLeaders(),
  ]);
  const editorialArticle = getEditorialArticleForLeader(leader.slug);

  // The people around them, from what is on record only: who recorded the same 2025 episode,
  // then whose clips are on the same topics. Nothing says or implies that anyone vouches for,
  // or has worked with, anyone else.
  const byId = new Map(everyone.map(person => [person.id, person]));
  const recordedTogether: Connection[] = relatedLeaders.flatMap(({ leader: other, shared_source }) => {
    const person = byId.get(other.id);
    return person ? [{ leader: person, line: PROFILE_COPY.recordedTogether.line(shared_source) }] : [];
  });
  const me = byId.get(leader.id) ?? directoryLeaderOf({ ...leader, topic_tags: [], year_mark: [] });
  const sameTopicPeople: Connection[] = sameTopics(me, everyone, {
    seed: dayKey(new Date()),
    limit: SAME_TOPICS_LIMIT,
    exclude: new Set(recordedTogether.map(connection => connection.leader.id)),
  }).map(match => ({ leader: match.leader, line: PROFILE_COPY.sameTopics.line(match.shared.slice(0, 2).map(topic => topic.name)) }));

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

      {/* Who recorded the same 2025 episode */}
      <ConnectionSection
        kind="recorded-together"
        eyebrow={PROFILE_COPY.recordedTogether.eyebrow}
        heading={PROFILE_COPY.recordedTogether.heading}
        connections={recordedTogether}
      />

      {/* Whose clips are on the same topics, a few at a time */}
      <ConnectionSection
        kind="same-topics"
        eyebrow={PROFILE_COPY.sameTopics.eyebrow}
        heading={PROFILE_COPY.sameTopics.heading}
        connections={sameTopicPeople}
      />
    </>
  );
  return recommendationsEnabled ? <RecommendationProvider name={leader.name} slug={leader.slug}>{content}</RecommendationProvider> : content;
}
