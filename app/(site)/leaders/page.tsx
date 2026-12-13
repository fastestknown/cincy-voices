import { Suspense } from 'react';
import type { Metadata } from 'next';
import { getAllTopics } from '@/lib/queries';
import { dailyOrder, dayKey } from '@/lib/directory';
import { getDirectoryLeaders } from '@/lib/directory-data';
import { Directory } from '@/components/directory/directory';
import { LeaderRows } from '@/components/directory/leader-row';
import { ScrollReveal } from '@/components/shared/scroll-reveal';

export const revalidate = 3600;

export const metadata: Metadata = {
  title: 'Leaders',
  description: 'Meet the Cincinnati leaders sharing their stories.',
};

export default async function LeadersPage() {
  const [people, topics] = await Promise.all([getDirectoryLeaders(), getAllTopics()]);
  // Today's order: different every day, so no one is always first
  const leaders = dailyOrder(people, person => person.id, `directory|${dayKey(new Date())}`);
  const topicOptions = topics.map(topic => ({ slug: topic.slug, name: topic.name, color: topic.color }));

  return (
    <div className="bg-cv-cream min-h-screen">
      <section className="pt-20 sm:pt-24 pb-6 sm:pb-8 px-4 sm:px-6">
        <div className="max-w-content mx-auto">
          <ScrollReveal>
            <span className="font-mono-label text-cv-muted text-xs tracking-widest">THE VOICES</span>
            <h1 className="font-display text-fluid-hero font-bold text-cv-charcoal mt-2">
              Meet the Leaders
            </h1>
            <p className="text-cv-muted font-body text-lg mt-3 max-w-2xl">
              Cincinnati&apos;s fractional leaders in unscripted, unfiltered conversation.
            </p>
          </ScrollReveal>
        </div>
      </section>
      <section className="px-4 sm:px-6 pb-16 sm:pb-24">
        <div className="max-w-bleed mx-auto">
          {/* Without JavaScript, or before it loads, everyone is listed in today's order */}
          <Suspense fallback={<LeaderRows leaders={leaders} />}>
            <Directory leaders={leaders} topics={topicOptions} focusOptions={[]} />
          </Suspense>
        </div>
      </section>
    </div>
  );
}
