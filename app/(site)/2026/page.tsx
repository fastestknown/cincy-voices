import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { YearPage } from '@/components/year/year-page';
import { hasPublic2026 } from '@/lib/queries';
import { YEAR_PAGE_COPY } from '@/lib/site-copy';

export const revalidate = 3600;

// Until a 2026 leader is public this page does not exist, so it sets no title or description.
export async function generateMetadata(): Promise<Metadata> {
  if (!(await hasPublic2026())) return {};

  return {
    title: YEAR_PAGE_COPY[2026].metaTitle,
    description: YEAR_PAGE_COPY[2026].metaDescription,
  };
}

export default async function Class2026Page() {
  if (!(await hasPublic2026())) notFound();

  return <YearPage year={2026} />;
}
