'use client';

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

export function FocusedOverlay({ clip, leaderName, onClose }: FocusedOverlayProps) {
  // A 2026 clip: captions are in the picture, and the clip goes by its title
  const finished = clip.origin === 'public_clip';

  return (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      className="fixed inset-0 z-50 bg-cv-cinematic/95 flex items-center justify-center p-3 sm:p-6"
      onClick={onClose}
    >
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
            <p className="font-display text-lg text-cv-light-text/80">
              {clip.title}
            </p>
          ) : (
            <p className="font-display text-lg text-cv-light-text/80">
              &ldquo;{clip.text.slice(0, 150)}{clip.text.length > 150 ? '...' : ''}&rdquo;
            </p>
          )}
          <p className="text-cv-light-text/50 text-sm mt-2">&mdash; {leaderName}</p>
        </div>
      </motion.div>
    </motion.div>
  );
}
