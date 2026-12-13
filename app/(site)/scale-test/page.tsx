import Link from 'next/link';
import { notFound } from 'next/navigation';
import { dailyOrder, dayKey, rotateQuotes } from '@/lib/directory';
import { SCALE_TEST_BASE, makeScaleTest, scaleTestEnabled } from '@/lib/scale-test';
import { QuoteTicker } from '@/components/homepage/quote-ticker';
import { MeetTheLeaders } from '@/components/homepage/meet-the-leaders';

// The homepage at scale: the same blocks as the real one, with made-up people.
export default function ScaleTestHome() {
  if (!scaleTestEnabled(process.env)) notFound();
  const test = makeScaleTest();
  const today = dayKey(new Date());
  const featured = dailyOrder(test.people, person => person.id, `featured|${today}`).slice(0, 6);
  const quotes = rotateQuotes(
    test.people.flatMap(person => person.quotes.map(quote => ({ id: quote.id, leaderId: person.id, text: quote.text, name: person.name }))),
    today,
    20
  ).map(quote => ({ quote_text: quote.text, leader_name: quote.name }));
  const directory = `${SCALE_TEST_BASE}/leaders`;

  return (
    <>
      {/* Stands in for the video hero */}
      <section className="bg-cv-navy min-h-[40vh] flex items-center justify-center px-4">
        <div className="text-center">
          <div className="mx-auto w-64 h-36 rounded-xl bg-white/10 mb-6" aria-hidden="true" />
          <h1 className="font-display text-fluid-hero font-bold text-cv-light-text">Cincy Voices</h1>
          <p className="text-cv-light-text/50 font-body mt-2">Placeholder hero. The real one plays video.</p>
        </div>
      </section>

      <QuoteTicker quotes={quotes} />

      <MeetTheLeaders featured={featured} total={test.people.length} directoryHref={directory} focusOptions={test.focusOptions} />

      <section className="py-12 sm:py-20 bg-cv-cream px-4 sm:px-6 border-t border-cv-border/40">
        <div className="max-w-content mx-auto">
          <h2 className="font-display text-fluid-h2 font-bold text-cv-charcoal mb-8">Explore by Topic</h2>
          <ul className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            {test.topics.map(topic => {
              const count = test.people.filter(person => person.topics.some(t => t.slug === topic.slug)).length;
              return (
                <li key={topic.slug}>
                  <Link
                    href={`${directory}?topic=${topic.slug}`}
                    className="block p-6 rounded-2xl bg-white border border-cv-border/60 hover:shadow-md transition-shadow"
                    style={{ borderLeftWidth: 4, borderLeftColor: topic.color }}
                  >
                    <p className="font-display font-bold text-cv-charcoal">{topic.name}</p>
                    <p className="text-cv-muted text-xs mt-2 font-mono-label">{count} leaders</p>
                  </Link>
                </li>
              );
            })}
          </ul>
        </div>
      </section>
    </>
  );
}
