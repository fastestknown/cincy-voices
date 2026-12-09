import type { Metadata } from 'next';
import { YearPage } from '@/components/year/year-page';
import { YEAR_PAGE_COPY } from '@/lib/site-copy';

export const revalidate = 3600;

export const metadata: Metadata = {
  title: YEAR_PAGE_COPY[2025].metaTitle,
  description: YEAR_PAGE_COPY[2025].metaDescription,
};

export default function Class2025Page() {
  return <YearPage year={2025} />;
}
