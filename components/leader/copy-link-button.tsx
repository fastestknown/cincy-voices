'use client';

import { useEffect, useRef, useState } from 'react';
import { PROFILE_COPY } from '@/lib/site-copy';

// Copies the address of the page being viewed, without its query string or hash, and says so
// in place. Screen readers hear the same message through a polite status region.

type Outcome = 'done' | 'failed';

// How long the message replaces the label. The failure note is longer, so it stays longer.
const SHOW_MS: Record<Outcome, number> = { done: 2000, failed: 6000 };

const MESSAGES: Record<Outcome, string> = {
  done: PROFILE_COPY.copyLink.done,
  failed: PROFILE_COPY.copyLink.failed,
};

interface CopyLinkButtonProps {
  className?: string;
}

export function CopyLinkButton({ className = '' }: CopyLinkButtonProps) {
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);

  const show = (next: Outcome) => {
    if (timer.current) clearTimeout(timer.current);
    setOutcome(next);
    timer.current = setTimeout(() => setOutcome(null), SHOW_MS[next]);
  };

  const copy = async () => {
    const address = window.location.origin + window.location.pathname;
    try {
      // No clipboard API (an insecure page or an old browser) counts as a refusal
      if (!navigator.clipboard?.writeText) throw new Error('clipboard unavailable');
      await navigator.clipboard.writeText(address);
      show('done');
    } catch {
      show('failed');
    }
  };

  const message = outcome ? MESSAGES[outcome] : '';

  return (
    <>
      <button type="button" data-copy-link="" onClick={copy} className={className}>
        {message || PROFILE_COPY.copyLink.label}
      </button>
      <span role="status" className="sr-only">
        {message}
      </span>
    </>
  );
}
