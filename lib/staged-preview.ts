// The private preview, as the site's pages read it (plan decisions 36, 37 and 40).
//
// Staged items are shown only when all three hold for the request being rendered:
//   1. Next.js draft mode is on. Only the preview link turns it on, and Next.js then builds the
//      page fresh for this request, never from the page cache or the data cache, and never
//      stores it in either.
//   2. The preview cookie carries a valid signature that has not expired.
//   3. The server setting STAGED_PREVIEW_SECRET is present.
// For every visitor, draft mode is off, so step 1 ends the check before any cookie is read and
// the page is built exactly as before. The database adds its own check: its preview function
// refuses any call that does not carry the setting.
//
// The cookie also says who the preview is for. Everyone staged (the owner and the colleague who
// reviews with them) sees every staged item. A leader sees only their own staged items: the rest
// are dropped here, before any page reads them, so no page can show them another leader's.
import { cache } from 'react';
import { cookies, draftMode } from 'next/headers';
import { createClient } from '@supabase/supabase-js';
import { PUBLIC_CLIP_COLUMNS, PUBLIC_QUOTE_COLUMNS } from './clips';
import { PUBLIC_LEADER_COLUMNS } from './public-leader-columns';
import { MIN_SECRET_LENGTH, PREVIEW_COOKIE, readPreviewCookie } from './preview-token';
import type { PreviewAudience } from './preview-token';
import { parseStagedPreview, previewFor } from './staged-preview-merge';
import type { StagedPreview } from './staged-preview-merge';

export type PreviewState =
  | { status: 'off' }
  | { status: 'error'; audience: PreviewAudience }
  | { status: 'on'; audience: PreviewAudience; preview: StagedPreview };

// The setting that signs preview links and opens the database's preview function. Read on the
// server only; it never reaches a page.
export function previewSecret(): string | null {
  const secret = process.env.STAGED_PREVIEW_SECRET ?? '';
  return secret.length >= MIN_SECRET_LENGTH ? secret : null;
}

// Its own client, so every preview read goes to the database and none is kept in Next.js's
// data cache.
const previewClient = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
  {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: (input, init) => fetch(input, { ...init, cache: 'no-store' }) },
  }
);

function draftModeOn(): boolean {
  try {
    return draftMode().isEnabled;
  } catch {
    // Outside a request (a build step that prerenders nothing for anyone in particular).
    return false;
  }
}

// One answer per request, shared by every read on the page.
export const getPreviewState = cache(async (): Promise<PreviewState> => {
  if (!draftModeOn()) return { status: 'off' };
  const secret = previewSecret();
  if (!secret) return { status: 'off' };
  const audience = await readPreviewCookie(secret, cookies().get(PREVIEW_COOKIE)?.value, Date.now());
  if (!audience) return { status: 'off' };

  const { data, error } = await previewClient.rpc('cincy_voices_staged_preview', { p_secret: secret });
  if (error) {
    console.error('Could not read the staged preview:', error.message);
    return { status: 'error', audience };
  }
  const preview = parseStagedPreview(data, PUBLIC_LEADER_COLUMNS, PUBLIC_CLIP_COLUMNS, PUBLIC_QUOTE_COLUMNS);
  if (!preview) {
    console.error('The staged preview did not have the expected shape.');
    return { status: 'error', audience };
  }
  return { status: 'on', audience, preview: previewFor(preview, audience) };
});

// The staged items to lay over this page, or null when the preview is off or failed.
export async function getStagedPreview(): Promise<StagedPreview | null> {
  const state = await getPreviewState();
  return state.status === 'on' ? state.preview : null;
}
