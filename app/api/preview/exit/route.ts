import { cookies, draftMode } from 'next/headers';
import { NextResponse } from 'next/server';
import { PREVIEW_COOKIE } from '@/lib/preview-token';

// Turns the private preview off in this browser: draft mode off, preview cookie gone, back to
// the live site.
export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  draftMode().disable();
  // Set with the same path it was made with, or the browser keeps the old one.
  cookies().set(PREVIEW_COOKIE, '', {
    httpOnly: true,
    secure: process.env.NODE_ENV !== 'development',
    sameSite: 'lax',
    path: '/',
    expires: new Date(0),
  });

  const response = NextResponse.redirect(new URL('/', request.url), 303);
  response.headers.set('Cache-Control', 'no-store');
  response.headers.set('X-Robots-Tag', 'noindex');
  return response;
}
