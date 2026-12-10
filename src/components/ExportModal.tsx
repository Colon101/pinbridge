'use client';

import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { Check, Copy, Download, FileText, Sheet, X } from 'lucide-react';
import type { BuildProject, ComponentSpec, ValidationReport } from '@/types/schema';
import { exportBomCsv, exportWiringChecklistMarkdown } from '@/engine';

export interface ExportModalProps {
  open: boolean;
  project: BuildProject;
  catalog: ComponentSpec[];
  report: ValidationReport;
  onClose: () => void;
}

type ExportKind = 'markdown' | 'csv';

/** Uniform exporter shape; each tab adapts its engine helper's real signature. */
type Exporter = (project: BuildProject, catalog: ComponentSpec[], report: ValidationReport) => string;

const TABS: Array<{
  key: ExportKind;
  label: string;
  short: string;
  ext: string;
  mime: string;
  icon: typeof FileText;
  run: Exporter;
}> = [
  {
    key: 'markdown',
    label: 'Wiring & Assembly Checklist (Markdown)',
    short: 'Wiring checklist (.md)',
    ext: 'md',
    mime: 'text/markdown;charset=utf-8',
    icon: FileText,
    run: (project, catalog, report) => exportWiringChecklistMarkdown(project, catalog, report),
  },
  {
    key: 'csv',
    label: 'Bill of Materials (CSV)',
    short: 'BOM (.csv)',
    ext: 'csv',
    mime: 'text/csv;charset=utf-8',
    icon: Sheet,
    run: (project, catalog) => exportBomCsv(project, catalog),
  },
];

function slugify(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60) || 'pinbridge-build'
  );
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to the legacy path (e.g. insecure context).
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

function downloadText(text: string, filename: string, mime: string) {
  const blob = new Blob([text], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

export function ExportModal({ open, project, catalog, report, onClose }: ExportModalProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const tabRefs = useRef<Record<ExportKind, HTMLButtonElement | null>>({ markdown: null, csv: null });
  const [kind, setKind] = useState<ExportKind>('markdown');
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const baseId = useId();
  const openRef = useRef(open);
  openRef.current = open;

  const active = TABS.find((t) => t.key === kind) ?? TABS[0];

  const output = useMemo((): { text: string; error?: string } => {
    if (!open) return { text: '' };
    try {
      return { text: active.run(project, catalog, report) };
    } catch (err) {
      return {
        text: '',
        error: `The ${active.ext.toUpperCase()} export failed: ${err instanceof Error ? err.message : String(err)}. Check that every part in the build exists in the catalog, then reopen this dialog.`,
      };
    }
  }, [open, active, project, catalog, report]);

  const stats = useMemo(() => {
    const lines = output.text ? output.text.split('\n').length : 0;
    const bytes = new TextEncoder().encode(output.text).length;
    return { lines, kb: (bytes / 1024).toFixed(1) };
  }, [output.text]);

  const filename = `${slugify(project.name)}-${kind === 'markdown' ? 'wiring-checklist' : 'bom'}.${active.ext}`;

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);

  useEffect(() => {
    if (copyState === 'idle') return;
    const t = setTimeout(() => setCopyState('idle'), 2000);
    return () => clearTimeout(t);
  }, [copyState]);

  const selectTab = (k: ExportKind) => {
    setKind(k);
    setCopyState('idle');
  };

  const onTabKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
    e.preventDefault();
    const idx = TABS.findIndex((t) => t.key === kind);
    const next =
      e.key === 'Home' ? 0 : e.key === 'End' ? TABS.length - 1 : (idx + (e.key === 'ArrowRight' ? 1 : -1) + TABS.length) % TABS.length;
    const k = TABS[next].key;
    selectTab(k);
    tabRefs.current[k]?.focus();
  };

  const handleCopy = async () => {
    if (!output.text) return;
    setCopyState((await copyText(output.text)) ? 'copied' : 'failed');
  };

  const disabled = !output.text;

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={`${baseId}-title`}
      onClose={() => {
        if (openRef.current) onClose();
      }}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      className="m-auto h-[min(46rem,calc(100dvh-2rem))] w-[min(52rem,calc(100vw-2rem))] max-w-none overflow-hidden rounded-lg border border-line bg-surface p-0 text-ink shadow-xl backdrop:bg-[#0D1117]/50 backdrop:backdrop-blur-[1px]"
    >
      {open ? (
        <div className="flex h-full min-h-0 flex-col font-sans">
          <header className="flex min-w-0 items-start gap-3 border-b border-line px-4 pt-4 pb-3">
            <div className="min-w-0 flex-1">
              <h2 id={`${baseId}-title`} className="text-base font-semibold text-ink">
                Export {project.name || 'build'}
              </h2>
              <p className="mt-0.5 text-sm text-muted">
                Take the wiring checklist to the bench and the BOM to your supplier’s cart.
              </p>
            </div>
            <button
              type="button"
              onClick={onClose}
              className="-mt-1 -mr-1 inline-flex size-8 shrink-0 items-center justify-center rounded text-muted hover:bg-surface-2 hover:text-ink"
              aria-label="Close export"
            >
              <X className="size-4" aria-hidden />
            </button>
          </header>

          <div className="border-b border-line bg-surface-2 px-4 py-2.5">
            <div
              role="tablist"
              aria-label="Export format"
              onKeyDown={onTabKey}
              className="grid grid-cols-2 gap-0.5 rounded-md border border-line bg-surface p-0.5"
            >
              {TABS.map((t) => {
                const selected = t.key === kind;
                const Icon = t.icon;
                return (
                  <button
                    key={t.key}
                    ref={(el) => {
                      tabRefs.current[t.key] = el;
                    }}
                    type="button"
                    role="tab"
                    id={`${baseId}-tab-${t.key}`}
                    aria-selected={selected}
                    aria-controls={`${baseId}-panel`}
                    tabIndex={selected ? 0 : -1}
                    onClick={() => selectTab(t.key)}
                    className={`flex min-w-0 items-center justify-center gap-1.5 rounded px-2 py-1.5 text-sm transition-colors ${
                      selected ? 'bg-teal-soft font-medium text-teal' : 'text-muted hover:text-ink'
                    }`}
                  >
                    <Icon className="size-4 shrink-0" aria-hidden />
                    <span className="truncate sm:hidden">{t.short}</span>
                    <span className="hidden truncate sm:inline">{t.label}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <div
            role="tabpanel"
            id={`${baseId}-panel`}
            aria-labelledby={`${baseId}-tab-${kind}`}
            className="flex min-h-0 flex-1 flex-col gap-2 px-4 py-3"
          >
            <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 text-xs text-muted">
              <span className="min-w-0 truncate font-mono">{filename}</span>
              <span className="shrink-0 font-mono tabular">
                {stats.lines} lines, {stats.kb} KB
              </span>
            </div>

            {output.error ? (
              <p role="alert" className="rounded-md border border-crimson/40 bg-crimson-soft px-3 py-2.5 text-sm text-crimson">
                {output.error}
              </p>
            ) : (
              <pre
                tabIndex={0}
                aria-label={`${active.label} preview`}
                className="min-h-0 max-w-full flex-1 overflow-auto rounded-md border border-line bg-surface-2 p-3 font-mono text-xs leading-relaxed text-ink"
              >
                <code className={kind === 'markdown' ? 'whitespace-pre-wrap break-words' : 'whitespace-pre'}>
                  {output.text || 'Nothing to export yet. Add parts to the build first.'}
                </code>
              </pre>
            )}
          </div>

          <footer className="flex min-w-0 flex-col-reverse gap-2 border-t border-line px-4 py-3 sm:flex-row sm:items-center sm:justify-end">
            <span className="sr-only" aria-live="polite">
              {copyState === 'copied' ? 'Copied to clipboard' : copyState === 'failed' ? 'Copy failed' : ''}
            </span>
            <button
              type="button"
              onClick={handleCopy}
              disabled={disabled}
              className={`inline-flex items-center justify-center gap-2 rounded-md border px-3 py-2 text-sm font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                copyState === 'copied'
                  ? 'border-teal/40 bg-teal-soft text-teal'
                  : copyState === 'failed'
                    ? 'border-crimson/40 bg-crimson-soft text-crimson'
                    : 'border-line bg-surface text-ink hover:bg-surface-2'
              }`}
            >
              {copyState === 'copied' ? <Check className="size-4" aria-hidden /> : <Copy className="size-4" aria-hidden />}
              {copyState === 'copied'
                ? 'Copied'
                : copyState === 'failed'
                  ? 'Copy blocked — use download'
                  : 'Copy to clipboard'}
            </button>
            <button
              type="button"
              onClick={() => downloadText(output.text, filename, active.mime)}
              disabled={disabled}
              className="inline-flex items-center justify-center gap-2 rounded-md bg-teal px-3 py-2 text-sm font-medium text-on-accent shadow-bench hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Download className="size-4" aria-hidden />
              Download .{active.ext}
            </button>
          </footer>
        </div>
      ) : null}
    </dialog>
  );
}

export default ExportModal;
