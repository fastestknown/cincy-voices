import { getLeadersWithTopics, getTopicsWithStats, getBrollPlaybackIds, getFeaturedQuotes, hasPublic2026 } from '@/lib/queries';
import { dailyOrder, dayKey } from '@/lib/directory';
import { directoryLeaderOf } from '@/lib/directory-data';
import { BrollHero } from '@/components/homepage/broll-hero';
import { QuoteTicker } from '@/components/homepage/quote-ticker';
import { MeetTheLeaders } from '@/components/homepage/meet-the-leaders';
import { TopicRow } from '@/components/homepage/topic-row';
import { FooterQuote } from '@/components/homepage/footer-quote';
import { OriginStrip } from '@/components/homepage/origin-strip';

export const revalidate = 3600;

// How many leaders the homepage shows each day.
const FEATURED_COUNT = 6;

export default async function HomePage() {
  const [leaders, topics, brollIds, quotes, has2026] = await Promise.all([
    getLeadersWithTopics(),
    getTopicsWithStats(),
    getBrollPlaybackIds(),
    getFeaturedQuotes(),
    hasPublic2026(),
  ]);

  const footerTopic = topics.find(t => t.lead_quote);
  const footerQuote = footerTopic?.lead_quote ?? 'Real conversations. Real leaders. Real Cincinnati.';

  // A few people, a different few each day, instead of a grid of everyone
  const people = leaders.map(directoryLeaderOf);
  const featured = dailyOrder(people, person => person.id, `featured|${dayKey(new Date())}`).slice(0, FEATURED_COUNT);

  return (
    <>
      {/* B-roll hero - rotating background videos with centered title */}
      <BrollHero playbackIds={brollIds} />

      {/* Origin strip - who these leaders are */}
      <OriginStrip classSize={has2026 ? 'multi' : 'first'} />

      {/* Quote ticker marquee: a different mix of people each day */}
      <QuoteTicker quotes={quotes} />

      {/* A way in to the people: search, everyone, and a few each day */}
      <MeetTheLeaders featured={featured} total={people.length} directoryHref="/leaders" />

      {/* Topic thread cards */}
      <TopicRow topics={topics} />

      {/* Dark footer quote */}
      <FooterQuote
        quote={footerQuote}
        leaderName={footerTopic ? `on ${footerTopic.name}` : 'Cincy Voices'}
      />
    </>
  );
}
