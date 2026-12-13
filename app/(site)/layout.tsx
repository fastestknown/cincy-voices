import { SiteHeader } from '@/components/layout/site-header';
import { SiteFooter } from '@/components/layout/site-footer';
import { PreviewBanner } from '@/components/layout/preview-banner';
import { hasPublic2026 } from '@/lib/queries';
import type { EventYear } from '@/lib/site-copy';

export default async function SiteLayout({ children }: { children: React.ReactNode }) {
  // The footer links each gathering's archive page. /2026 exists once a 2026 leader is public.
  const gatherings: EventYear[] = (await hasPublic2026()) ? [2025, 2026] : [2025];

  return (
    <div className="min-h-screen flex flex-col bg-cv-cream">
      <SiteHeader />
      <main className="flex-1 pt-14 sm:pt-16">{children}</main>
      <SiteFooter gatherings={gatherings} />
      <PreviewBanner />
    </div>
  );
}
