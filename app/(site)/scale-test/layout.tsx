import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { SCALE_TEST_PEOPLE, scaleTestEnabled } from '@/lib/scale-test';

// The scale test's pages exist only under `next dev` with CV_SCALE_TEST=1 (lib/scale-test.ts).
// Anywhere else, including every deployed build, they are not found.
export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Scale test',
  robots: { index: false, follow: false },
};

export default function ScaleTestLayout({ children }: { children: React.ReactNode }) {
  if (!scaleTestEnabled(process.env)) notFound();

  return (
    <>
      <div data-scale-test className="sticky top-14 sm:top-16 z-40 bg-cv-gold text-cv-charcoal text-center text-sm font-body px-4 py-2">
        Scale test: {SCALE_TEST_PEOPLE} made-up people. Nothing here is real, and it runs only on this computer.
      </div>
      {children}
    </>
  );
}
