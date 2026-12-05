import { cookies, draftMode } from 'next/headers';
import { NextResponse } from 'next/server';
import { PREVIEW_COOKIE, previewCookieFor, verifyPreviewLink } from '@/lib/preview-token';
import { previewSecret } from '@/lib/staged-preview';

// Turns on the owner's private preview (plan decision 37). The link carries an expiry and a
// signature made with the server setting; nothing else opens the preview. A good link turns on
// Next.js draft mode and sets the preview cookie, then sends the browser to the site.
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

  if (!secret || !(await verifyPreviewLink(secret, exp, url.searchParams.get('sig'), now))) {
    return new NextResponse('This preview link is not valid or has expired.', {
      status: 403,
      headers: { ...HEADERS, 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }

  const cookie = await previewCookieFor(secret, Number(exp), now);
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
