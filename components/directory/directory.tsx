'use client';

import { useMemo, useState } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { byLastName, filterLeaders, type DirectoryLeader } from '@/lib/directory';
import { DIRECTORY_COPY } from '@/lib/site-copy';
import { LeaderRows } from './leader-row';

interface DirectoryProps {
  /** Everyone, in the day's order. */
  leaders: DirectoryLeader[];
  /** The topics to filter by, in the site's order. */
  topics: { slug: string; name: string; color: string }[];
  /** What people help with, when it is on record. Empty hides that filter. */
  focusOptions: string[];
}

type Order = 'daily' | 'az';

const chip = (on: boolean) =>
  `px-3 py-1.5 rounded-full text-sm font-body border transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-cv-gold ${
    on
      ? 'bg-cv-charcoal text-cv-light-text border-cv-charcoal'
      : 'bg-white text-cv-charcoal/80 border-cv-border hover:border-cv-charcoal/40'
  }`;

// The directory: search, a filter by topic (and by what people help with, once that is on
// record), and two orders. The filters live in the address, so the homepage can link to a
// filtered view and a filtered view can be shared.
export function Directory({ leaders, topics, focusOptions }: DirectoryProps) {
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();

  const topicSlugs = useMemo(() => new Set(topics.map(topic => topic.slug)), [topics]);
  const given = (key: string, allowed: (value: string) => boolean) => {
    const value = params.get(key);
    return value && allowed(value) ? value : null;
  };

  const [query, setQuery] = useState(params.get('q') ?? '');
  const [topic, setTopic] = useState<string | null>(given('topic', value => topicSlugs.has(value)));
  const [focus, setFocus] = useState<string | null>(given('focus', value => focusOptions.includes(value)));
  const [order, setOrder] = useState<Order>(params.get('order') === 'az' ? 'az' : 'daily');

  // Keep the address in step, without a new history entry for every keystroke.
  const remember = (next: { q?: string; topic?: string | null; focus?: string | null; order?: Order }) => {
    const state = { q: query, topic, focus, order, ...next };
    const search = new URLSearchParams();
    if (state.q.trim()) search.set('q', state.q.trim());
    if (state.topic) search.set('topic', state.topic);
    if (state.focus) search.set('focus', state.focus);
    if (state.order === 'az') search.set('order', 'az');
    const qs = search.toString();
    router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
  };

  const shown = useMemo(() => {
    const matching = filterLeaders(leaders, { query, topic, focus });
    return order === 'az' ? [...matching].sort(byLastName) : matching;
  }, [leaders, query, topic, focus, order]);

  const filtered = Boolean(query.trim() || topic || focus);

  return (
    <div>
      <div className="bg-white rounded-2xl border border-cv-border/60 p-4 sm:p-6 space-y-5">
        <div role="search">
          <label htmlFor="directory-search" className="font-mono-label text-cv-muted text-xs tracking-widest uppercase">
            {DIRECTORY_COPY.searchLabel}
          </label>
          <input
            id="directory-search"
            type="search"
            value={query}
            placeholder={DIRECTORY_COPY.searchPlaceholder}
            autoComplete="off"
            onChange={event => {
              setQuery(event.target.value);
              remember({ q: event.target.value });
            }}
            className="mt-2 w-full rounded-xl border border-cv-border bg-cv-cream/40 px-4 py-3 font-body text-base text-cv-charcoal placeholder:text-cv-muted/70 focus:outline-none focus:border-cv-charcoal/50"
          />
        </div>

        {focusOptions.length > 0 && (
          <fieldset>
            <legend className="font-mono-label text-cv-muted text-xs tracking-widest uppercase">{DIRECTORY_COPY.focusLabel}</legend>
            <div className="flex flex-wrap gap-2 mt-2">
              <button type="button" aria-pressed={focus === null} className={chip(focus === null)} onClick={() => { setFocus(null); remember({ focus: null }); }}>
                {DIRECTORY_COPY.allFocus}
              </button>
              {focusOptions.map(option => (
                <button
                  key={option}
                  type="button"
                  aria-pressed={focus === option}
                  className={chip(focus === option)}
                  onClick={() => { const next = focus === option ? null : option; setFocus(next); remember({ focus: next }); }}
                >
                  {option}
                </button>
              ))}
            </div>
          </fieldset>
        )}

        <fieldset>
          <legend className="font-mono-label text-cv-muted text-xs tracking-widest uppercase">{DIRECTORY_COPY.topicLabel}</legend>
          <div className="flex flex-wrap gap-2 mt-2">
            <button type="button" aria-pressed={topic === null} className={chip(topic === null)} onClick={() => { setTopic(null); remember({ topic: null }); }}>
              {DIRECTORY_COPY.allTopics}
            </button>
            {topics.map(option => (
              <button
                key={option.slug}
                type="button"
                aria-pressed={topic === option.slug}
                className={chip(topic === option.slug)}
                onClick={() => { const next = topic === option.slug ? null : option.slug; setTopic(next); remember({ topic: next }); }}
              >
                <span className="inline-block w-2 h-2 rounded-full mr-2 align-middle" style={{ backgroundColor: option.color }} aria-hidden="true" />
                {option.name}
              </button>
            ))}
          </div>
        </fieldset>

        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 pt-1 border-t border-cv-border/50">
          <p className="pt-3 text-sm text-cv-charcoal font-body" aria-live="polite">
            {DIRECTORY_COPY.count(shown.length, leaders.length)}
            {filtered && (
              <button
                type="button"
                className="ml-3 text-cv-muted underline underline-offset-2 hover:text-cv-charcoal"
                onClick={() => { setQuery(''); setTopic(null); setFocus(null); remember({ q: '', topic: null, focus: null }); }}
              >
                {DIRECTORY_COPY.clear}
              </button>
            )}
          </p>
          <div className="pt-1 sm:pt-3 flex items-center gap-2" role="group" aria-label={DIRECTORY_COPY.orderLabel}>
            <span className="text-xs text-cv-muted font-mono-label tracking-widest uppercase mr-1">{DIRECTORY_COPY.orderLabel}</span>
            <button type="button" aria-pressed={order === 'daily'} className={chip(order === 'daily')} onClick={() => { setOrder('daily'); remember({ order: 'daily' }); }}>
              {DIRECTORY_COPY.orderDaily}
            </button>
            <button type="button" aria-pressed={order === 'az'} className={chip(order === 'az')} onClick={() => { setOrder('az'); remember({ order: 'az' }); }}>
              {DIRECTORY_COPY.orderAZ}
            </button>
          </div>
        </div>
        {order === 'daily' && <p className="text-xs text-cv-muted -mt-2">{DIRECTORY_COPY.orderNote}</p>}
      </div>

      <div className="mt-6 sm:mt-8">
        {shown.length > 0 ? (
          <LeaderRows leaders={shown} />
        ) : (
          <p className="text-cv-muted font-body text-lg py-12 text-center">{DIRECTORY_COPY.empty}</p>
        )}
      </div>
    </div>
  );
}
