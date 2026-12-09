import { cookies, draftMode } from 'next/headers';
import { NextResponse } from 'next/server';
import { PREVIEW_COOKIE, previewCookieFor, readPreviewLink } from '@/lib/preview-token';
import { previewSecret } from '@/lib/staged-preview';

// Turns on the private preview (plan decisions 37 and 40). The link carries an expiry, who it is
// for (everyone staged, or one leader) and a signature made with the server setting over both;
// nothing else opens the preview. A good link turns on Next.js draft mode and sets a preview
// cookie for the same audience, then sends the browser to the site.
export const dynamic = 'force-dynamic';

const HEADERS: Record<string, string> = {
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Robots-Tag': 'noindex',
};

// Only a path on this site, so a link can never send anyone elsewhere.
function landingPath(value: string | null): string {
  return value && /^\/(?!\/)[A-Za-z0-9/_-]*$/.test(value) ? value : '/';
}

export async function GET(request: Request) {
  const url = new URL(request.url);
  const secret = previewSecret();
  const exp = url.searchParams.get('exp');
  const now = Date.now();

  const audience = secret ? await readPreviewLink(secret, exp, url.searchParams.get('sig'), url.searchParams.get('who'), now) : null;
  if (!secret || !audience) {
    return new NextResponse('This preview link is not valid or has expired.', {
      status: 403,
      headers: { ...HEADERS, 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }

  const cookie = await previewCookieFor(secret, Number(exp), now, audience);
  draftMode().enable();
  cookies().set(PREVIEW_COOKIE, cookie.value, {
    httpOnly: true,
    secure: process.env.NODE_ENV !== 'development',
    sameSite: 'lax',
    path: '/',
    expires: cookie.expires,
  });

  const response = NextResponse.redirect(new URL(landingPath(url.searchParams.get('to')), url), 303);
  for (const [name, value] of Object.entries(HEADERS)) response.headers.set(name, value);
  return response;
}
