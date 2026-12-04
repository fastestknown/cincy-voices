'use client';

import Link from 'next/link';
import { motion } from 'framer-motion';
import { ScrollReveal } from '@/components/shared/scroll-reveal';
import type { Leader } from '@/lib/types';

interface RelatedLeadersProps {
  leaders: { leader: Leader; shared_source?: string }[];
  /**
   * The line under each name. 'shared_source', the default, reads "Appeared together in ...".
   * 'role' shows the leader's role and company instead, and no line when both are empty.
   */
  detail?: 'shared_source' | 'role';
}

// "Role, Company", or whichever of the two is set, as on the leader cards.
function roleAndCompany(leader: Leader): string {
  return [leader.role, leader.company].filter(Boolean).join(', ');
}

export function RelatedLeaders({ leaders, detail = 'shared_source' }: RelatedLeadersProps) {
  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-6">
      {leaders.map(({ leader, shared_source }, i) => {
        const role = detail === 'role' ? roleAndCompany(leader) : '';
        return (
          <ScrollReveal key={leader.id} delay={i * 0.1}>
            <Link href={`/leaders/${leader.slug}`} className="group">
              <motion.div
                layoutId={`avatar-${leader.slug}`}
                className="flex items-center gap-4 p-4 rounded-xl bg-white border border-cv-border/50 hover:shadow-md transition-shadow"
              >
                <div className="w-12 h-12 rounded-full overflow-hidden flex-shrink-0">
                  <div className="w-full h-full bg-gradient-to-br from-cv-navy/20 to-cv-gold/20" />
                </div>
                <div>
                  <p className="font-display font-bold text-cv-charcoal text-sm group-hover:text-cv-navy transition-colors">
                    {leader.name}
                  </p>
                  {detail === 'role' ? (
                    role ? <p className="text-cv-muted text-xs mt-0.5">{role}</p> : null
                  ) : (
                    <p className="text-cv-muted text-xs mt-0.5">
                      Appeared together in {shared_source}
                    </p>
                  )}
                </div>
              </motion.div>
            </Link>
          </ScrollReveal>
        );
      })}
    </div>
  );
}
