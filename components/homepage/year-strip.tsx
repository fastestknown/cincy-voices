import Link from 'next/link';
import { HOME_COPY } from '@/lib/site-copy';

// A slim band between the hero and the origin strip. The homepage draws it only once a 2026
// leader is public.
export function YearStrip() {
  return (
    <div data-year-strip className="bg-cv-navy border-t border-white/10 px-4 sm:px-6 py-3 sm:py-4 text-center">
      <p className="text-cv-light-text/70 font-body text-sm">
        {HOME_COPY.yearStrip.text}{' '}
        <Link
          href="/2026"
          className="text-cv-gold font-medium underline underline-offset-2 hover:text-cv-light-text transition-colors"
        >
          {HOME_COPY.yearStrip.link}
        </Link>
      </p>
    </div>
  );
}
