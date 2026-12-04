// The small year label on cards, profiles and clips. The years come from data
// (see leaderYears and yearMark in lib/clips.ts). Renders nothing when there is no
// year to show, which is the case until a leader from a later year is public.

interface YearMarkProps {
  years: number[];
  className?: string;
}

export function YearMark({ years, className = '' }: YearMarkProps) {
  if (!years.length) return null;

  return (
    <span data-year-mark={years.join(' ')} className={`font-mono-label text-xs tracking-widest ${className}`}>
      <span className="sr-only">Cincy Voices </span>
      {years.join(' · ')}
    </span>
  );
}
