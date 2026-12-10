'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { BookOpen, Search, X } from 'lucide-react';
import type { GlossaryEntry } from '@/types/schema';
import { ENGINEERING_GLOSSARY } from '@/data/glossary';

export interface GlossaryModalProps {
  open: boolean;
  initialTerm?: string;
  onClose: () => void;
}

/** Normalizes "Design margin", "design_margin" and "design-margin" to the same key. */
function normKey(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '');
}

function prettyTerm(term: string): string {
  const spaced = term.includes(' ') ? term : term.replace(/[_-]+/g, ' ');
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

function entryDomId(key: string): string {
  return `glossary-${normKey(key)}`;
}

/** A glossary entry paired with its record key (e.g. `vgs_threshold`). */
type KeyedEntry = GlossaryEntry & { key: string };

/**
 * Resolves a requested term: exact record key first, then the normalized record
 * key, then the normalized display name, then a loose containment match.
 */
function findEntry(entries: KeyedEntry[], term: string | undefined): KeyedEntry | undefined {
  if (!term) return undefined;
  const raw = term.trim();
  const key = normKey(raw);
  if (!key) return undefined;
  return (
    entries.find((e) => e.key === raw) ??
    entries.find((e) => normKey(e.key) === key) ??
    entries.find((e) => normKey(e.term) === key) ??
    entries.find((e) => normKey(e.term).includes(key) || key.includes(normKey(e.key)))
  );
}

export function GlossaryModal({ open, initialTerm, onClose }: GlossaryModalProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState('');
  const openRef = useRef(open);
  openRef.current = open;

  const entries = useMemo(
    () =>
      Object.entries(ENGINEERING_GLOSSARY)
        .map(([key, entry]): KeyedEntry => ({ ...entry, key }))
        .sort((a, b) => prettyTerm(a.term).localeCompare(prettyTerm(b.term))),
    [],
  );

  const target = useMemo(() => findEntry(entries, initialTerm), [entries, initialTerm]);
  const activeKey = target?.key;

  const close = () => {
    setQuery('');
    onClose();
  };

  // Sync the native <dialog> with the `open` prop and focus the requested term.
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open) {
      if (!dialog.open) dialog.showModal();
      const raf = requestAnimationFrame(() => {
        if (target) {
          const el = document.getElementById(entryDomId(target.key));
          el?.scrollIntoView({ block: 'center' });
          el?.focus({ preventScroll: true });
        } else {
          listRef.current?.scrollTo({ top: 0 });
          searchRef.current?.focus();
        }
      });
      return () => cancelAnimationFrame(raf);
    }
    if (dialog.open) dialog.close();
    setQuery('');
    return undefined;
  }, [open, target]);

  const q = normKey(query);
  const visible = useMemo(() => {
    if (!q) return entries;
    const raw = query.trim().toLowerCase();
    return entries.filter(
      (e) =>
        normKey(e.term).includes(q) ||
        normKey(e.key).includes(q) ||
        e.short.toLowerCase().includes(raw) ||
        e.explanation.toLowerCase().includes(raw),
    );
  }, [entries, q, query]);

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby="glossary-title"
      onClose={() => {
        // Fires for programmatic closes too; only report closes the parent has not requested yet.
        if (openRef.current) close();
      }}
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) close();
      }}
      className="m-auto h-[min(44rem,calc(100dvh-2rem))] w-[min(40rem,calc(100vw-2rem))] max-w-none overflow-hidden rounded-lg border border-line bg-surface p-0 text-ink shadow-xl backdrop:bg-[#0D1117]/50 backdrop:backdrop-blur-[1px]"
    >
      {open ? (
        <div className="flex h-full min-h-0 flex-col font-sans">
          <header className="flex min-w-0 items-start gap-3 border-b border-line px-4 pt-4 pb-3">
            <BookOpen className="mt-0.5 size-5 shrink-0 text-cobalt" aria-hidden />
            <div className="min-w-0 flex-1">
              <h2 id="glossary-title" className="text-base font-semibold text-ink">
                Engineering interface glossary
              </h2>
              <p className="mt-0.5 text-sm text-muted">
                Plain-language definitions for every check PinBridge runs.
              </p>
            </div>
            <button
              type="button"
              onClick={close}
              className="-mt-1 -mr-1 inline-flex size-8 shrink-0 items-center justify-center rounded text-muted hover:bg-surface-2 hover:text-ink"
              aria-label="Close glossary"
            >
              <X className="size-4" aria-hidden />
            </button>
          </header>

          <div className="border-b border-line bg-surface-2 px-4 py-2.5">
            <label className="relative block">
              <span className="sr-only">Search the glossary</span>
              <Search
                className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted"
                aria-hidden
              />
              <input
                ref={searchRef}
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search terms, e.g. flyback, pull-up, LDO"
                className="w-full min-w-0 rounded-md border border-line bg-surface py-1.5 pr-2.5 pl-8 text-sm text-ink placeholder:text-muted focus:border-cobalt focus:outline-none"
              />
            </label>
            <p className="mt-1.5 text-xs text-muted" aria-live="polite">
              {visible.length} of {entries.length} terms
            </p>
          </div>

          <div ref={listRef} className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
            {visible.length === 0 ? (
              <p className="rounded-md border border-dashed border-line bg-surface-2 px-3 py-4 text-sm text-muted">
                No terms match “{query}”. Try a shorter word such as “ground” or “I2C”.
              </p>
            ) : (
              <dl className="space-y-2.5">
                {visible.map((e) => {
                  const active = activeKey === e.key;
                  return (
                    <div
                      key={e.key}
                      id={entryDomId(e.key)}
                      tabIndex={-1}
                      className={`min-w-0 scroll-my-4 rounded-md border p-3 outline-none ${
                        active
                          ? 'border-cobalt bg-cobalt-soft ring-2 ring-cobalt/30'
                          : 'border-line bg-surface'
                      }`}
                    >
                      <dt className="flex min-w-0 flex-wrap items-baseline gap-x-2">
                        <span className="text-sm font-semibold break-words text-ink">{prettyTerm(e.term)}</span>
                        <span className="min-w-0 text-sm break-words text-ink-2">{e.short}</span>
                      </dt>
                      <dd className="mt-1.5 text-sm leading-relaxed break-words text-ink-2">{e.explanation}</dd>
                      {e.example ? (
                        <dd className="mt-2 rounded border border-line bg-surface-2 px-2.5 py-1.5">
                          <span className="block text-[11px] text-muted">Example</span>
                          <span className="block font-mono text-xs leading-relaxed whitespace-pre-wrap break-words text-ink">
                            {e.example}
                          </span>
                        </dd>
                      ) : null}
                    </div>
                  );
                })}
              </dl>
            )}
          </div>
        </div>
      ) : null}
    </dialog>
  );
}

export default GlossaryModal;
