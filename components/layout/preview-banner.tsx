import { PREVIEW_COPY } from '@/lib/site-copy';
import { getPreviewState } from '@/lib/staged-preview';

// A line at the bottom of every page of the private preview. A leader's own preview (decision 40)
// has its own wording, because they see only their page's staged items. For every visitor the
// preview is off and this renders nothing. It is the last thing on the page and sticks to the
// bottom of the screen while scrolling, so it never covers the footer for good. "Leave preview"
// is a plain link, so the browser loads the next page fresh and keeps no preview page in memory.
export async function PreviewBanner() {
  const state = await getPreviewState();
  if (state.status === 'off') return null;

  const leader = state.audience.kind === 'leader';
  const message = state.status === 'on'
    ? (leader ? PREVIEW_COPY.leader : PREVIEW_COPY.everyone)
    : (leader ? PREVIEW_COPY.leaderError : PREVIEW_COPY.everyoneError);

  return (
    <div
      role="status"
      data-preview-banner={state.status}
      data-preview-for={state.audience.kind}
      className="sticky bottom-0 z-[60] border-t-2 border-cv-navy bg-cv-gold text-cv-navy shadow-lg"
    >
      <div className="max-w-bleed mx-auto px-4 sm:px-6 py-3 flex items-center justify-between gap-4 text-sm">
        <p>{message}</p>
        <a href="/api/preview/exit" className="shrink-0 font-semibold underline underline-offset-4">
          {PREVIEW_COPY.leave}
        </a>
      </div>
    </div>
  );
}
