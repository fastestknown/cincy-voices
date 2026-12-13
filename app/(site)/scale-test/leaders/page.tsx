import { Suspense } from 'react';
import { notFound } from 'next/navigation';
import { dailyOrder, dayKey } from '@/lib/directory';
import { makeScaleTest, scaleTestEnabled } from '@/lib/scale-test';
import { Directory } from '@/components/directory/directory';
import { LeaderRows } from '@/components/directory/leader-row';

// The directory at scale, with the "what they help with" filter the real data cannot drive yet.
export default function ScaleTestDirectory() {
  if (!scaleTestEnabled(process.env)) notFound();
  const test = makeScaleTest();
  const leaders = dailyOrder(test.people, person => person.id, `directory|${dayKey(new Date())}`);

  return (
    <div className="bg-cv-cream min-h-screen">
      <section className="pt-12 sm:pt-16 pb-6 sm:pb-8 px-4 sm:px-6">
        <div className="max-w-content mx-auto">
          <span className="font-mono-label text-cv-muted text-xs tracking-widest">THE VOICES</span>
          <h1 className="font-display text-fluid-hero font-bold text-cv-charcoal mt-2">Meet the Leaders</h1>
          <p className="text-cv-muted font-body text-lg mt-3 max-w-2xl">Placeholder introduction.</p>
        </div>
      </section>
      <section className="px-4 sm:px-6 pb-16 sm:pb-24">
        <div className="max-w-bleed mx-auto">
          <Suspense fallback={<LeaderRows leaders={leaders} />}>
            <Directory leaders={leaders} topics={test.topics} focusOptions={test.focusOptions} />
          </Suspense>
        </div>
      </section>
    </div>
  );
}
