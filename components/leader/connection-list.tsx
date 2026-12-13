import Link from 'next/link';
import Image from 'next/image';
import { ScrollReveal } from '@/components/shared/scroll-reveal';
import type { DirectoryLeader } from '@/lib/directory';

export interface Connection {
  leader: DirectoryLeader;
  /** The one line under the name that says how they are connected, from what is on record. */
  line: string;
}

interface ConnectionSectionProps {
  eyebrow: string;
  heading: string;
  connections: Connection[];
  /** For the page's checks. */
  kind: string;
}

// A profile's people: a few at a time, each with the one fact on record that links them, so a
// visitor moves from one person to the people around them without facing a list of everyone.
export function ConnectionSection({ eyebrow, heading, connections, kind }: ConnectionSectionProps) {
  if (!connections.length) return null;

  return (
    <section data-connections={kind} className="bg-cv-cream py-10 sm:py-16 px-4 sm:px-6 border-t border-cv-border/50">
      <div className="max-w-content mx-auto">
        <ScrollReveal>
          <span className="font-mono-label text-cv-muted text-xs tracking-widest">{eyebrow}</span>
          <h2 className="font-display text-fluid-h2 font-bold text-cv-charcoal mt-2 mb-8">{heading}</h2>
        </ScrollReveal>
        <ul className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-4 sm:gap-6">
          {connections.map(({ leader, line }, i) => (
            <li key={leader.id}>
              <ScrollReveal delay={i * 0.06} className="h-full">
                <Link
                  href={leader.href}
                  className="group flex h-full items-center gap-4 p-4 rounded-xl bg-white border border-cv-border/50 hover:shadow-md hover:border-cv-gold/50 transition-all focus-visible:outline focus-visible:outline-2 focus-visible:outline-cv-gold"
                >
                  <div className="relative w-12 h-12 rounded-full overflow-hidden flex-shrink-0 bg-cv-border">
                    {leader.photo && (
                      <Image src={leader.photo} alt="" fill sizes="48px" className="object-cover" style={{ objectPosition: leader.photoPosition }} />
                    )}
                  </div>
                  <div className="min-w-0">
                    <p className="font-display font-bold text-cv-charcoal text-sm group-hover:text-cv-navy transition-colors">{leader.name}</p>
                    <p className="text-cv-muted text-xs mt-0.5">{line}</p>
                  </div>
                </Link>
              </ScrollReveal>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
