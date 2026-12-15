import { NextResponse } from 'next/server';
import { readClipsFeed } from '@/lib/clips-feed-data';

// GET /api/public/v1/leaders/<slug>/clips
// What this leader's public page already shows, for other WWM apps to read server to server.
// 200 may be kept for five minutes, so a clip taken off the site leaves the feed within that time.
export const dynamic = 'force-dynamic';

export async function GET(_request: Request, { params }: { params: { slug: string } }) {
  const result = /^[a-z0-9-]{1,80}$/.test(params.slug) ? await readClipsFeed(params.slug) : { status: 'not_found' as const };
  if (result.status === 'ok') {
    return NextResponse.json(result.feed, { headers: { 'Cache-Control': 'public, max-age=0, s-maxage=300' } });
  }
  const missing = result.status === 'not_found';
  return NextResponse.json(
    { error: missing ? 'No public leader page with that address.' : 'The clips could not be read. Try again shortly.' },
    { status: missing ? 404 : 503, headers: { 'Cache-Control': 'no-store' } }
  );
}
