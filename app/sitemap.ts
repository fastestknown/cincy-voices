import { MetadataRoute } from 'next';
import { getAllLeaderSlugs, getAllTopicSlugs, hasPublic2026 } from '@/lib/queries';
import { SITE } from '@/lib/constants';

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const [leaderSlugs, topicSlugs, has2026] = await Promise.all([
    getAllLeaderSlugs(),
    getAllTopicSlugs(),
    // Never the staged items, even in the owner's private preview.
    hasPublic2026({ preview: false }),
  ]);

  const staticRoutes: MetadataRoute.Sitemap = [
    { url: SITE.url, lastModified: new Date(), changeFrequency: 'weekly', priority: 1 },
    { url: `${SITE.url}/leaders`, lastModified: new Date(), changeFrequency: 'weekly', priority: 0.9 },
    { url: `${SITE.url}/topics`, lastModified: new Date(), changeFrequency: 'weekly', priority: 0.9 },
    { url: `${SITE.url}/about`, lastModified: new Date(), changeFrequency: 'monthly', priority: 0.7 },
    { url: `${SITE.url}/connect`, lastModified: new Date(), changeFrequency: 'monthly', priority: 0.6 },
  ];

  // /2025 always exists. /2026 exists only once a 2026 leader is public.
  const yearRoutes: MetadataRoute.Sitemap = [2025, ...(has2026 ? [2026] : [])].map(year => ({
    url: `${SITE.url}/${year}`,
    lastModified: new Date(),
    changeFrequency: 'monthly',
    priority: 0.7,
  }));

  const leaderRoutes: MetadataRoute.Sitemap = leaderSlugs.map(slug => ({
    url: `${SITE.url}/leaders/${slug}`,
    lastModified: new Date(),
    changeFrequency: 'monthly',
    priority: 0.8,
  }));

  const topicRoutes: MetadataRoute.Sitemap = topicSlugs.map(slug => ({
    url: `${SITE.url}/topics/${slug}`,
    lastModified: new Date(),
    changeFrequency: 'monthly',
    priority: 0.8,
  }));

  return [...staticRoutes, ...yearRoutes, ...leaderRoutes, ...topicRoutes];
}
