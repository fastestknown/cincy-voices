import Link from 'next/link';
import Image from 'next/image';
import type { DirectoryLeader } from '@/lib/directory';

interface LeaderRowProps {
  leader: DirectoryLeader;
  /** How many topics to name under the role line. */
  topicLimit?: number;
}

// One person as a compact row: a small picture, the name, the role line and the topics they
// talk about most. Rows instead of big cards keep a list of a hundred people readable.
export function LeaderRow({ leader, topicLimit = 3 }: LeaderRowProps) {
  const topics = leader.topics.slice(0, topicLimit);

  return (
    <Link
      href={leader.href}
      data-directory-row={leader.slug}
      className="group flex h-full items-center gap-4 p-3 sm:p-4 rounded-xl bg-white border border-cv-border/50 hover:border-cv-gold/50 hover:shadow-md transition-all duration-200 focus-visible:outline focus-visible:outline-2 focus-visible:outline-cv-gold"
    >
      <div className="relative w-14 h-14 rounded-full overflow-hidden flex-shrink-0 bg-cv-border">
        {leader.photo && (
          <Image
            src={leader.photo}
            alt=""
            fill
            sizes="56px"
            className="object-cover"
            style={{ objectPosition: leader.photoPosition }}
          />
        )}
      </div>
      <div className="min-w-0 flex-1">
        <p className="font-display font-bold text-cv-charcoal leading-snug group-hover:text-cv-navy transition-colors">
          {leader.name}
        </p>
        {leader.roleLine && (
          <p className="text-cv-muted text-sm leading-snug mt-0.5 line-clamp-2">{leader.roleLine}</p>
        )}
        {leader.focus.length > 0 && (
          <p className="text-cv-charcoal/70 text-xs mt-1.5">{leader.focus.join(' · ')}</p>
        )}
        {topics.length > 0 && (
          <ul className="flex flex-wrap gap-x-3 gap-y-1 mt-1.5" aria-label="Topics">
            {topics.map(topic => (
              <li key={topic.slug} className="inline-flex items-center gap-1.5 text-xs text-cv-muted">
                <span className="w-1.5 h-1.5 rounded-full" style={{ backgroundColor: topic.color }} aria-hidden="true" />
                {topic.name}
              </li>
            ))}
          </ul>
        )}
      </div>
    </Link>
  );
}

// The same rows in a responsive grid: one column on phones, up to three on wide screens.
export function LeaderRows({ leaders }: { leaders: DirectoryLeader[] }) {
  return (
    <ul className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3 sm:gap-4">
      {leaders.map(leader => (
        <li key={leader.id}>
          <LeaderRow leader={leader} />
        </li>
      ))}
    </ul>
  );
}
