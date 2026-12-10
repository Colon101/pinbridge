'use client';

import { useEffect, useId, useRef, useState } from 'react';
import clsx from 'clsx';
import {
  BookOpen,
  Check,
  ChevronDown,
  CircleCheck,
  Download,
  FilePlus2,
  Globe,
  Link2,
  Moon,
  OctagonX,
  Share2,
  Sun,
  TriangleAlert,
  Undo2,
} from 'lucide-react';
import type { BuildProject, ValidationReport } from '@/types/schema';

/** Same key the pre-paint script in `src/app/layout.tsx` reads. */
export const THEME_STORAGE_KEY = 'pinbridge-theme';

export interface TopBarProps {
  project: BuildProject;
  presets: BuildProject[];
  report: ValidationReport;
  canUndo: boolean;
  onSelectPreset: (presetId: string) => void;
  onNewBlank: () => void;
  onUndo: () => void;
  onOpenQuickLink: () => void;
  onOpenImport: () => void;
  onOpenGlossary: () => void;
  onOpenExport: () => void;
  /** Copies a shareable link to the current build; resolves `true` once it is on the clipboard. */
  onShare: () => Promise<boolean>;
  /** Optional: clicking the health pill jumps to the checks pane. */
  onStatusClick?: () => void;
}

// ---------------------------------------------------------------------------
// Brand mark — a PCB trace running into a plated via
// ---------------------------------------------------------------------------

function BrandMark() {
  return (
    <svg viewBox="0 0 28 28" className="size-7 shrink-0 text-teal" aria-hidden="true">
      <rect width="28" height="28" rx="6" fill="currentColor" />
      <g fill="none" stroke="var(--pb-on-accent)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M5.5 19.5H11l6-6v-3.4" />
        <circle cx="17" cy="7.6" r="2.5" />
        <path d="M19.5 7.6H23" />
      </g>
      <circle cx="5.5" cy="19.5" r="1.9" fill="var(--pb-on-accent)" />
    </svg>
  );
}

// ---------------------------------------------------------------------------
// Theme toggle (class on <html> + localStorage)
// ---------------------------------------------------------------------------

function useThemeToggle() {
  const [isDark, setIsDark] = useState(false);

  useEffect(() => {
    // Sync with whatever the pre-paint script decided.
    setIsDark(document.documentElement.classList.contains('dark'));
  }, []);

  const toggle = () => {
    const next = !document.documentElement.classList.contains('dark');
    document.documentElement.classList.toggle('dark', next);
    try {
      localStorage.setItem(THEME_STORAGE_KEY, next ? 'dark' : 'light');
    } catch {
      /* storage unavailable — theme still flips for this session */
    }
    setIsDark(next);
  };

  return { isDark, toggle };
}

// ---------------------------------------------------------------------------
// Build health pill
// ---------------------------------------------------------------------------

function plural(n: number, word: string) {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

function StatusPill({
  report,
  nodeCount,
  onClick,
}: {
  report: ValidationReport;
  nodeCount: number;
  onClick?: () => void;
}) {
  let tone: 'error' | 'warning' | 'pass' | 'empty';
  let label: string;
  if (nodeCount === 0) {
    tone = 'empty';
    label = 'Empty build';
  } else if (report.errorCount > 0) {
    tone = 'error';
    label = plural(report.errorCount, 'error');
  } else if (report.warningCount > 0) {
    tone = 'warning';
    label = plural(report.warningCount, 'warning');
  } else {
    tone = 'pass';
    label = 'Verified';
  }

  const Icon = tone === 'error' ? OctagonX : tone === 'warning' ? TriangleAlert : CircleCheck;
  const title =
    tone === 'empty'
      ? 'Add parts to start checking'
      : `${plural(report.errorCount, 'error')}, ${plural(report.warningCount, 'warning')}, ${report.passCount} passed`;

  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      aria-label={`Build health: ${label}. ${title}`}
      className={clsx(
        'inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border px-2.5 text-xs font-medium whitespace-nowrap transition-colors',
        tone === 'error' && 'border-crimson/30 bg-crimson-soft text-crimson',
        tone === 'warning' && 'border-amber/30 bg-amber-soft text-amber',
        tone === 'pass' && 'border-teal/30 bg-teal-soft text-teal',
        tone === 'empty' && 'border-line bg-surface-2 text-muted',
        onClick && 'cursor-pointer hover:brightness-95 dark:hover:brightness-110',
      )}
    >
      <Icon className="size-3.5" aria-hidden="true" />
      <span className="tabular">{label}</span>
      {tone === 'error' && report.warningCount > 0 && (
        <span className="hidden text-amber xl:inline">+{report.warningCount}</span>
      )}
    </button>
  );
}

// ---------------------------------------------------------------------------
// Preset selector
// ---------------------------------------------------------------------------

function PresetMenu({
  project,
  presets,
  onSelectPreset,
  onNewBlank,
}: {
  project: BuildProject;
  presets: BuildProject[];
  onSelectPreset: (id: string) => void;
  onNewBlank: () => void;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuId = useId();

  useEffect(() => {
    if (!open) return;
    const onPointer = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false);
        buttonRef.current?.focus();
      }
    };
    document.addEventListener('pointerdown', onPointer);
    document.addEventListener('keydown', onKey);
    // Move focus into the menu so keyboard users land on the active item.
    const active =
      menuRef.current?.querySelector<HTMLButtonElement>('[aria-checked="true"]') ??
      menuRef.current?.querySelector<HTMLButtonElement>('button');
    active?.focus();
    return () => {
      document.removeEventListener('pointerdown', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const onMenuKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const items = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('button') ?? []);
    const idx = items.indexOf(document.activeElement as HTMLButtonElement);
    const next = e.key === 'ArrowDown' ? (idx + 1) % items.length : (idx - 1 + items.length) % items.length;
    items[next]?.focus();
  };

  const choose = (fn: () => void) => {
    fn();
    setOpen(false);
    buttonRef.current?.focus();
  };

  return (
    <div ref={rootRef} className="relative min-w-0 flex-1 lg:max-w-[340px] lg:flex-initial">
      <button
        ref={buttonRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={menuId}
        onClick={() => setOpen((v) => !v)}
        className="flex h-9 w-full min-w-0 items-center gap-2 rounded-md border border-line bg-surface px-2.5 text-left text-sm text-ink shadow-bench transition-colors hover:border-line-strong lg:w-[300px] xl:w-[340px]"
      >
        <span className="hidden shrink-0 text-xs text-muted sm:inline">Build</span>
        <span className="min-w-0 flex-1 truncate font-medium">{project.name || 'Untitled build'}</span>
        <ChevronDown
          className={clsx('size-4 shrink-0 text-muted transition-transform', open && 'rotate-180')}
          aria-hidden="true"
        />
      </button>

      {open && (
        <div
          ref={menuRef}
          id={menuId}
          role="menu"
          aria-label="Load a build"
          onKeyDown={onMenuKeyDown}
          className="absolute top-full left-0 z-50 mt-1.5 w-[min(380px,calc(100vw-24px))] overflow-hidden rounded-lg border border-line bg-surface shadow-lg"
        >
          <p className="border-b border-line px-3 py-2 text-xs text-muted">Load a preset build</p>
          <div className="max-h-[min(420px,60dvh)] overflow-y-auto py-1">
            {presets.map((p) => {
              const active = p.id === project.id;
              return (
                <button
                  key={p.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={active}
                  onClick={() => choose(() => onSelectPreset(p.id))}
                  className={clsx(
                    'flex w-full items-start gap-2.5 px-3 py-2 text-left transition-colors hover:bg-surface-2 focus-visible:bg-surface-2 focus-visible:outline-none',
                    active && 'bg-teal-soft/60',
                  )}
                >
                  <span className="mt-0.5 flex size-4 shrink-0 items-center justify-center">
                    {active && <Check className="size-4 text-teal" aria-hidden="true" />}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block text-sm font-medium text-ink">{p.name}</span>
                    {p.description && (
                      <span className="mt-0.5 line-clamp-2 block text-xs text-muted">{p.description}</span>
                    )}
                    <span className="mt-1 block font-mono text-[11px] text-muted tabular">
                      {p.nodes.length} parts, {p.edges.length} wires
                    </span>
                  </span>
                </button>
              );
            })}
          </div>
          <div className="border-t border-line py-1">
            <button
              type="button"
              role="menuitem"
              onClick={() => choose(onNewBlank)}
              className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-sm text-ink transition-colors hover:bg-surface-2 focus-visible:bg-surface-2 focus-visible:outline-none"
            >
              <FilePlus2 className="size-4 text-muted" aria-hidden="true" />
              New blank build
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Tool button
// ---------------------------------------------------------------------------

function ToolButton({
  icon: Icon,
  label,
  onClick,
  disabled,
  shortcut,
  labelVisibility = 'hidden 2xl:inline',
}: {
  icon: React.ComponentType<{ className?: string; 'aria-hidden'?: boolean | 'true' }>;
  label: string;
  onClick: () => void;
  disabled?: boolean;
  shortcut?: string;
  /** Breakpoint classes for the text label (icon-only below it). */
  labelVisibility?: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={shortcut ? `${label} (${shortcut})` : label}
      aria-label={label}
      className="inline-flex h-9 min-w-9 shrink-0 items-center justify-center gap-1.5 rounded-md px-2 text-sm text-ink-2 transition-colors hover:bg-surface-2 hover:text-ink disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent"
    >
      <Icon className="size-4" aria-hidden="true" />
      <span className={labelVisibility}>{label}</span>
    </button>
  );
}

// ---------------------------------------------------------------------------
// TopBar
// ---------------------------------------------------------------------------

export function TopBar({
  project,
  presets,
  report,
  canUndo,
  onSelectPreset,
  onNewBlank,
  onUndo,
  onOpenQuickLink,
  onOpenImport,
  onOpenGlossary,
  onOpenExport,
  onShare,
  onStatusClick,
}: TopBarProps) {
  const { isDark, toggle } = useThemeToggle();
  const [shared, setShared] = useState(false);
  const sharedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (sharedTimer.current) clearTimeout(sharedTimer.current);
  }, []);
  const handleShare = async () => {
    const ok = await onShare();
    if (!ok) return;
    setShared(true);
    if (sharedTimer.current) clearTimeout(sharedTimer.current);
    sharedTimer.current = setTimeout(() => setShared(false), 2000);
  };

  return (
    <header className="relative z-40 flex shrink-0 flex-wrap items-center border-b border-line bg-surface lg:h-14 lg:flex-nowrap">
      {/* Brand */}
      <div className="order-1 flex h-14 shrink-0 items-center gap-2 pl-3 lg:pr-2 lg:pl-4">
        <BrandMark />
        <span className="text-[17px] font-semibold tracking-tight text-ink">PinBridge</span>
      </div>

      {/* Build selector + tools — second row on phones/tablets, inline on desktop */}
      <div className="order-3 flex h-12 w-full min-w-0 items-center gap-1 border-t border-line px-3 lg:order-2 lg:h-14 lg:w-auto lg:flex-1 lg:gap-2 lg:border-t-0 lg:px-2">
        <PresetMenu project={project} presets={presets} onSelectPreset={onSelectPreset} onNewBlank={onNewBlank} />
        <div className="hidden lg:block">
          <StatusPill report={report} nodeCount={project.nodes.length} onClick={onStatusClick} />
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-0.5">
          <ToolButton icon={Undo2} label="Undo" onClick={onUndo} disabled={!canUndo} shortcut="Ctrl+Z" />
          <ToolButton icon={Globe} label="Import URL" onClick={onOpenImport} />
          <ToolButton icon={BookOpen} label="Glossary" onClick={onOpenGlossary} />
          <ToolButton icon={Download} label="Export" onClick={onOpenExport} />
          <ToolButton
            icon={shared ? Check : Share2}
            label={shared ? 'Copied' : 'Share'}
            onClick={handleShare}
            labelVisibility="hidden md:inline"
          />
          <ToolButton icon={isDark ? Sun : Moon} label={isDark ? 'Light theme' : 'Dark theme'} onClick={toggle} />
        </div>
      </div>

      {/* Health + primary action */}
      <div className="order-2 ml-auto flex h-14 shrink-0 items-center gap-2 pr-3 lg:order-3 lg:ml-0 lg:border-l lg:border-line lg:pl-3 lg:pr-4">
        <div className="lg:hidden">
          <StatusPill report={report} nodeCount={project.nodes.length} onClick={onStatusClick} />
        </div>
        <button
          type="button"
          onClick={onOpenQuickLink}
          className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-md bg-teal px-3 text-sm font-medium whitespace-nowrap text-on-accent shadow-bench transition-[filter] hover:brightness-110 active:brightness-95"
        >
          <Link2 className="size-4" aria-hidden="true" />
          <span className="sm:hidden">Link parts</span>
          <span className="hidden sm:inline">Link two parts</span>
        </button>
      </div>
    </header>
  );
}

export default TopBar;
