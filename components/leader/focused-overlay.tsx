'use client';

import { useEffect, useId, useRef, type KeyboardEvent } from 'react';
import { motion } from 'framer-motion';
import { CinematicPlayer } from '@/components/video/cinematic-player';
import type { Clip } from '@/lib/clips';

// Plays one clip full screen. Takes the shared clip shape, so a clip from either year works:
// a 2026 clip has no trims and no word timings, and plays as the finished video it is.
interface FocusedOverlayProps {
  clip: Clip;
  leaderName: string;
  onClose: () => void;
}

type End = 'first' | 'last';

// Marks the two empty elements that send Tab round from one end of the overlay to the other
const GUARD = 'data-focus-guard';

// Everything in the overlay that Tab might stop on, in the order Tab visits it. The walk goes
// into open shadow roots and through their slots, because the player keeps its controls in
// one. Some of these never take focus (hidden, or not focusable at all); focusFirstTaker
// passes over those, as Tab does.
function tabOrder(root: HTMLElement): HTMLElement[] {
  const found: HTMLElement[] = [];
  const visit = (node: Element | ShadowRoot) => {
    const children =
      node instanceof HTMLSlotElement ? node.assignedElements({ flatten: true }) : Array.from(node.children);
    for (const child of children) {
      if (child instanceof HTMLElement && child.tabIndex >= 0 && !child.hasAttribute(GUARD)) {
        found.push(child);
      }
      visit(child.shadowRoot ?? child);
    }
  };
  visit(root);
  return found;
}

// Focuses the first of these elements that takes focus, and says whether one did
function focusFirstTaker(elements: HTMLElement[]): boolean {
  return elements.some((element) => {
    element.focus({ preventScroll: true });
    return element.matches(':focus');
  });
}

// Focus to the overlay's first or last control, or to the overlay itself if none takes it
function focusEnd(dialog: HTMLElement, end: End) {
  const order = tabOrder(dialog);
  if (!focusFirstTaker(end === 'first' ? order : order.reverse())) {
    dialog.focus({ preventScroll: true });
  }
}

export function FocusedOverlay({ clip, leaderName, onClose }: FocusedOverlayProps) {
  // A 2026 clip: captions are in the picture, and the clip goes by its title
  const finished = clip.origin === 'public_clip';
  const dialogRef = useRef<HTMLDivElement>(null);
  // The overlay is named by words it already shows: the title or quote, and the leader
  const titleId = useId();
  const nameId = useId();

  // The page behind stays still while the overlay is open. The cleanup runs however the
  // overlay goes (closed, or the page left), so the page can always scroll again.
  useEffect(() => {
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = previousOverflow;
    };
  }, []);

  // Focus moves in to the overlay itself and stays inside while it is open. When the overlay
  // goes, focus returns to whatever had it before, such as the clip that opened it. Focus does
  // not start on the player's close button: some openers open on keydown, and the rest of that
  // same key press would then press the close button and shut the overlay at once.
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const active = document.activeElement;
    const previous = active instanceof HTMLElement && !dialog.contains(active) ? active : null;
    dialog.focus({ preventScroll: true });

    // Focus that reaches the page behind by any other route is brought back in
    const keepInside = (event: FocusEvent) => {
      if (event.target instanceof Node && !dialog.contains(event.target)) focusEnd(dialog, 'first');
    };
    document.addEventListener('focusin', keepInside);
    return () => {
      document.removeEventListener('focusin', keepInside);
      previous?.focus({ preventScroll: true });
    };
  }, []);

  // With focus on the overlay itself (as it opens, or after a click on its text), Tab goes to
  // the first control and Shift+Tab to the last, the close button, rather than out of it
  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Tab' || event.target !== event.currentTarget) return;
    event.preventDefault();
    focusEnd(event.currentTarget, event.shiftKey ? 'last' : 'first');
  };

  // Tab from the last control, or Shift+Tab from the first, lands on a guard, which sends
  // focus round to the other end
  const wrapTo = (end: End) => () => {
    if (dialogRef.current) focusEnd(dialogRef.current, end);
  };
  const guard = { tabIndex: 0, [GUARD]: '' };

  return (
    <motion.div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby={`${titleId} ${nameId}`}
      tabIndex={-1}
      onKeyDown={handleKeyDown}
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      className="fixed inset-0 z-50 bg-cv-cinematic/95 flex items-center justify-center p-3 sm:p-6 outline-none"
      onClick={onClose}
    >
      <span {...guard} onFocus={wrapTo('last')} />
      <motion.div
        initial={{ scale: 0.9, opacity: 0 }}
        animate={{ scale: 1, opacity: 1 }}
        transition={{ duration: 0.3, ease: [0.32, 0.72, 0, 1] as [number, number, number, number] }}
        className="w-full max-w-4xl"
        onClick={(e) => e.stopPropagation()}
      >
        <CinematicPlayer
          playbackId={clip.playbackId}
          words={clip.words}
          trimStartMs={clip.trimStartMs}
          trimEndMs={clip.trimEndMs}
          focused
          muted={false}
          onFocusClose={onClose}
          className="shadow-2xl"
          eventYear={clip.eventYear}
          finished={finished}
        />

        <div className="mt-6 text-center">
          {clip.title ? (
            <p id={titleId} className="font-display text-lg text-cv-light-text/80">
              {clip.title}
            </p>
          ) : (
            <p id={titleId} className="font-display text-lg text-cv-light-text/80">
              &ldquo;{clip.text.slice(0, 150)}{clip.text.length > 150 ? '...' : ''}&rdquo;
            </p>
          )}
          <p id={nameId} className="text-cv-light-text/50 text-sm mt-2">&mdash; {leaderName}</p>
        </div>
      </motion.div>
      <span {...guard} onFocus={wrapTo('first')} />
    </motion.div>
  );
}
