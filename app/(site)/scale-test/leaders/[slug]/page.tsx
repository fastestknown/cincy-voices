import { notFound } from 'next/navigation';
import { dayKey, sameTopics } from '@/lib/directory';
import { makeScaleTest, scaleTestEnabled } from '@/lib/scale-test';
import { PROFILE_COPY } from '@/lib/site-copy';
import { ConnectionSection, type Connection } from '@/components/leader/connection-list';

// A made-up profile at scale. Beside what real profiles have, it shows what the real data does
// not yet hold: what they help with, who they serve, and who vouches for whom. All made up.
export default async function ScaleTestProfile({ params }: { params: Promise<{ slug: string }> }) {
  if (!scaleTestEnabled(process.env)) notFound();
  const { slug } = await params;
  const test = makeScaleTest();
  const person = test.people.find(p => p.slug === slug);
  if (!person) notFound();

  const byId = new Map(test.people.map(p => [p.id, p]));
  const recordedTogether: Connection[] = test.people
    .filter(other => other.id !== person.id && other.episode === person.episode)
    .map(other => ({ leader: other, line: PROFILE_COPY.recordedTogether.line(other.episode) }));
  const vouchedForBy: Connection[] = test.people
    .filter(other => other.vouchesFor.includes(person.id))
    .map(other => ({ leader: other, line: `Vouches for ${person.name} (made up)` }));
  const vouchesFor: Connection[] = person.vouchesFor
    .map(id => byId.get(id)!)
    .map(other => ({ leader: other, line: `${person.name} vouches for them (made up)` }));
  const shown = new Set([...recordedTogether, ...vouchedForBy, ...vouchesFor].map(c => c.leader.id));
  const sameTopicPeople: Connection[] = sameTopics(person, test.people, { seed: dayKey(new Date()), limit: 6, exclude: shown })
    .map(match => ({ leader: match.leader, line: PROFILE_COPY.sameTopics.line(match.shared.slice(0, 2).map(topic => topic.name)) }));

  return (
    <>
      <section className="bg-cv-navy">
        <div className="max-w-bleed mx-auto flex flex-col lg:flex-row min-h-[50vh]">
          <div className="lg:w-[45%] aspect-[4/3] lg:aspect-auto bg-white/10" aria-label="Placeholder picture" />
          <div className="lg:w-[55%] flex flex-col justify-center px-4 sm:px-8 lg:px-16 py-10">
            <h1 className="font-display text-4xl lg:text-6xl font-bold text-cv-light-text">{person.name}</h1>
            <p className="text-cv-light-text/50 text-lg mt-3">{person.roleLine}</p>
            <dl className="mt-8 grid grid-cols-1 sm:grid-cols-2 gap-6 max-w-lg">
              <div>
                <dt className="font-mono-label text-cv-gold/70 text-xs tracking-widest">WHAT THEY HELP WITH</dt>
                <dd className="text-cv-light-text/80 mt-2">{person.focus.join(', ')}</dd>
              </div>
              <div>
                <dt className="font-mono-label text-cv-gold/70 text-xs tracking-widest">WHO THEY SERVE</dt>
                <dd className="text-cv-light-text/80 mt-2">{person.serves.join(', ')}</dd>
              </div>
            </dl>
            <p className="text-cv-light-text/40 text-xs mt-6">These two facts are not on record for real leaders yet. They are made up here to show what they would add.</p>
          </div>
        </div>
      </section>

      <section className="bg-cv-cream py-10 sm:py-16 px-4 sm:px-6">
        <div className="max-w-content mx-auto">
          <span className="font-mono-label text-cv-muted text-xs tracking-widest">BIO</span>
          <p className="mt-4 text-cv-charcoal/85 font-body text-lg max-w-3xl">{person.bio}</p>
          <span className="block mt-12 font-mono-label text-cv-muted text-xs tracking-widest">CLIPS</span>
          <ul className="mt-4 grid grid-cols-1 sm:grid-cols-3 gap-4">
            {[1, 2, 3].map(k => (
              <li key={k} className="aspect-video rounded-xl bg-cv-border flex items-center justify-center text-cv-muted text-sm">Placeholder clip {k}</li>
            ))}
          </ul>
        </div>
      </section>

      <ConnectionSection kind="recorded-together" eyebrow={PROFILE_COPY.recordedTogether.eyebrow} heading={PROFILE_COPY.recordedTogether.heading} connections={recordedTogether} />
      <ConnectionSection kind="vouched-for-by" eyebrow="TRUST (MADE UP)" heading="Who Vouches for Them" connections={vouchedForBy} />
      <ConnectionSection kind="vouches-for" eyebrow="TRUST (MADE UP)" heading="Who They Vouch For" connections={vouchesFor} />
      <ConnectionSection kind="same-topics" eyebrow={PROFILE_COPY.sameTopics.eyebrow} heading={PROFILE_COPY.sameTopics.heading} connections={sameTopicPeople} />
    </>
  );
}
