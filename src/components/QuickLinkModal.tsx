'use client';

import { useEffect, useId, useMemo, useRef, useState } from 'react';
import clsx from 'clsx';
import { ArrowLeftRight, CircleCheck, Link2, OctagonX, Plus, Search, TriangleAlert, X } from 'lucide-react';
import type {
  BridgeSuggestion,
  BuildNode,
  BuildProject,
  ComponentCategory,
  ComponentSpec,
  ConnectionType,
  ValidationIssue,
} from '@/types/schema';
import { isSwapSuggestion, validateBuild } from '@/engine';
import { inferBestConnectionType } from '@/lib/graphLayout';

// ---------------------------------------------------------------------------
// Public contract
// ---------------------------------------------------------------------------

/** One side of a quick link: an instance already on the canvas, or a fresh part from the catalog. */
export type QuickLinkEndpoint = { kind: 'node'; instanceId: string } | { kind: 'catalog'; componentId: string };

export interface QuickLinkRequest {
  from: QuickLinkEndpoint;
  to: QuickLinkEndpoint;
  type: ConnectionType;
  /**
   * Bridge fix to apply right after linking. Its instance/edge IDs refer to the
   * preview graph (see `QUICKLINK_PREVIEW_IDS`); remap them with
   * `remapPreviewSuggestion` once the real IDs exist.
   */
  autoBridgeSuggestion?: BridgeSuggestion | null;
}

export interface QuickLinkModalProps {
  open: boolean;
  project: BuildProject;
  catalog: ComponentSpec[];
  catalogMap: Record<string, ComponentSpec>;
  /** Pre-fill the source side, e.g. with the currently selected canvas node. */
  initialFromInstanceId?: string | null;
  onClose: () => void;
  onLink: (request: QuickLinkRequest) => void;
}

export const QUICKLINK_PREVIEW_IDS = {
  from: 'quicklink-preview-a',
  to: 'quicklink-preview-b',
  edge: 'quicklink-preview-edge',
} as const;

/** Rewrites preview-graph IDs inside a suggestion to the real IDs in the build. */
export function remapPreviewSuggestion(
  s: BridgeSuggestion,
  ids: { from: string; to: string; edge: string },
): BridgeSuggestion {
  const map: Record<string, string> = {
    [QUICKLINK_PREVIEW_IDS.from]: ids.from,
    [QUICKLINK_PREVIEW_IDS.to]: ids.to,
    [QUICKLINK_PREVIEW_IDS.edge]: ids.edge,
  };
  const r = (v?: string) => (v === undefined ? undefined : (map[v] ?? v));
  return {
    ...s,
    targetEdgeId: r(s.targetEdgeId),
    fromInstanceId: r(s.fromInstanceId),
    toInstanceId: r(s.toInstanceId),
    targetInstanceId: r(s.targetInstanceId),
  };
}

// ---------------------------------------------------------------------------
// Display helpers
// ---------------------------------------------------------------------------

export const CONNECTION_TYPES: Array<{ value: ConnectionType; label: string }> = [
  { value: 'power', label: 'Power' },
  { value: 'gpio', label: 'GPIO' },
  { value: 'i2c', label: 'I2C' },
  { value: 'spi', label: 'SPI' },
  { value: 'uart', label: 'UART' },
  { value: 'pwm', label: 'PWM' },
  { value: 'adc', label: 'ADC' },
  { value: 'mechanical', label: 'Mechanical' },
];

const CONNECTION_LABEL = Object.fromEntries(CONNECTION_TYPES.map((t) => [t.value, t.label])) as Record<
  ConnectionType,
  string
>;

const CATEGORY_LABEL: Record<ComponentCategory, string> = {
  power_source: 'Power source',
  regulator: 'Regulator',
  driver: 'Driver',
  mcu: 'Microcontroller',
  sensor: 'Sensor',
  actuator: 'Actuator',
  input: 'Input',
  display: 'Display',
  bridge: 'Bridge',
  passive: 'Passive',
  mechanical: 'Mechanical',
};

function fmtV(v: number) {
  return `${Number.isInteger(v) ? v.toFixed(1) : +v.toFixed(2)}V`;
}

/** Up to three compact electrical facts for a part, rendered in mono. */
export function specFacts(c: ComponentSpec, node?: BuildNode): string[] {
  const facts: string[] = [];
  if (c.power_out) {
    const v = node?.configured_v_out ?? c.power_out.nominal_v;
    facts.push(`${fmtV(v)} out, ${c.power_out.max_current_ma}mA`);
  }
  if (c.power_in && facts.length < 2) {
    const range =
      c.power_in.min_v === c.power_in.max_v
        ? fmtV(c.power_in.nominal_v)
        : `${+c.power_in.min_v.toFixed(2)}–${fmtV(c.power_in.max_v)}`;
    facts.push(`${range} in, ${c.power_in.max_current_ma}mA`);
  }
  if (c.signal?.logic_level_v) facts.push(`${fmtV(c.signal.logic_level_v)} logic`);
  const addr = node?.configured_i2c_address ?? c.signal?.i2c?.default_addresses?.[0];
  if (addr && c.signal?.i2c?.role === 'slave') facts.push(`I2C ${addr}`);
  if (c.driver && facts.length < 3) facts.push(`${c.driver.max_load_current_ma}mA switch`);
  if (c.mechanical.outer_diameter_mm && facts.length < 3) facts.push(`${c.mechanical.outer_diameter_mm}mm OD`);
  if (c.mechanical.inner_diameter_mm && facts.length < 3) facts.push(`${c.mechanical.inner_diameter_mm}mm ID`);
  return facts.slice(0, 3);
}

function nodeDisplayName(node: BuildNode, comp?: ComponentSpec) {
  return node.label || comp?.short_name || comp?.name || node.componentId;
}

// ---------------------------------------------------------------------------
// Pairwise analysis
// ---------------------------------------------------------------------------

type Verdict = 'compatible' | 'warning' | 'incompatible';

interface PairAnalysis {
  verdict: Verdict;
  problems: ValidationIssue[];
  notes: ValidationIssue[];
  passes: ValidationIssue[];
  suggestions: BridgeSuggestion[];
  failed?: string;
}

function resolvePreviewNode(
  ep: QuickLinkEndpoint,
  instanceId: string,
  project: BuildProject,
): BuildNode | null {
  if (ep.kind === 'catalog') return { instanceId, componentId: ep.componentId };
  const real = project.nodes.find((n) => n.instanceId === ep.instanceId);
  if (!real) return null;
  // Keep the user's per-instance config (boost voltage, I2C jumper) in the preview.
  return { ...real, instanceId, position: undefined };
}

function analyzePair(
  from: BuildNode,
  to: BuildNode,
  type: ConnectionType,
  project: BuildProject,
  catalog: ComponentSpec[],
): PairAnalysis {
  const preview: BuildProject = {
    id: 'quicklink-preview',
    name: 'Quick link preview',
    target_sdk: project.target_sdk,
    nodes: [from, to],
    edges: [{ id: QUICKLINK_PREVIEW_IDS.edge, fromInstanceId: from.instanceId, toInstanceId: to.instanceId, type }],
  };

  let report;
  try {
    report = validateBuild(preview, catalog);
  } catch (err) {
    return {
      verdict: 'warning',
      problems: [],
      notes: [],
      passes: [],
      suggestions: [],
      failed: err instanceof Error ? err.message : 'The checker could not evaluate this pair.',
    };
  }

  // Only keep findings about this wire or about both parts together; single-part
  // findings ("not powered yet") are noise inside a two-part preview.
  const relevant = report.issues.filter(
    (i) =>
      i.affectedEdgeIds.includes(QUICKLINK_PREVIEW_IDS.edge) ||
      (i.affectedInstanceIds.includes(from.instanceId) && i.affectedInstanceIds.includes(to.instanceId)),
  );
  const errors = relevant.filter((i) => i.severity === 'error');
  const warnings = relevant.filter((i) => i.severity === 'warning');
  const problems = [...errors, ...warnings];

  const seen = new Set<string>();
  const suggestions: BridgeSuggestion[] = [];
  for (const issue of problems) {
    for (const s of issue.suggestions) {
      const key = `${s.actionType}:${s.bridgeComponentId}:${s.configured_i2c_address ?? ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      suggestions.push(s);
    }
  }

  return {
    verdict: errors.length ? 'incompatible' : warnings.length ? 'warning' : 'compatible',
    problems,
    notes: relevant.filter((i) => i.severity === 'info'),
    passes: relevant.filter((i) => i.severity === 'pass'),
    suggestions,
  };
}

/** Names the bridge with its output setpoint once: "… S7V8A (set to 8V)" at 8.0V reads "… S7V8A, set to 8V". */
function bridgeWithSetpoint(s: BridgeSuggestion): string {
  if (s.configured_v_out === undefined) return s.bridgeName;
  const base = s.bridgeName.replace(/\s*\((?:set|adjusted|configured)\s+(?:to|at)\s+[^)]*\)\s*$/i, '');
  return `${base}, set to ${Number(s.configured_v_out.toFixed(1))}V`;
}

function suggestionLabel(s: BridgeSuggestion) {
  if (s.actionType === 'configure_address') return `Set address to ${s.configured_i2c_address ?? 'free slot'}`;
  if (s.actionType === 'add_series_resistor')
    return `Add ${s.calculatedResistorOhms ? `${s.calculatedResistorOhms}Ω ` : ''}${s.bridgeName}`;
  return isSwapSuggestion(s) ? `Replace with ${bridgeWithSetpoint(s)}` : `Insert ${bridgeWithSetpoint(s)}`;
}

// ---------------------------------------------------------------------------
// Endpoint picker
// ---------------------------------------------------------------------------

function EndpointPicker({
  title,
  value,
  onChange,
  project,
  catalog,
  catalogMap,
  disabledInstanceId,
}: {
  title: string;
  value: QuickLinkEndpoint | null;
  onChange: (v: QuickLinkEndpoint | null) => void;
  project: BuildProject;
  catalog: ComponentSpec[];
  catalogMap: Record<string, ComponentSpec>;
  disabledInstanceId?: string;
}) {
  const hasNodes = project.nodes.length > 0;
  const [source, setSource] = useState<'build' | 'catalog'>(hasNodes ? 'build' : 'catalog');
  const [query, setQuery] = useState('');
  const headingId = useId();

  const selected = useMemo(() => {
    if (!value) return null;
    if (value.kind === 'catalog') {
      const comp = catalogMap[value.componentId];
      return comp ? { comp, node: undefined, name: comp.short_name || comp.name, origin: 'From catalog' } : null;
    }
    const node = project.nodes.find((n) => n.instanceId === value.instanceId);
    const comp = node ? catalogMap[node.componentId] : undefined;
    return node && comp ? { comp, node, name: nodeDisplayName(node, comp), origin: 'On canvas' } : null;
  }, [value, catalogMap, project.nodes]);

  const q = query.trim().toLowerCase();
  const catalogHits = useMemo(() => {
    if (source !== 'catalog') return [];
    const list = q
      ? catalog.filter((c) =>
          [c.name, c.short_name, c.manufacturer, c.sku ?? '', CATEGORY_LABEL[c.category], ...(c.tags ?? [])]
            .join(' ')
            .toLowerCase()
            .includes(q),
        )
      : catalog;
    return list.slice(0, 80);
  }, [catalog, q, source]);

  const nodeHits = useMemo(() => {
    if (source !== 'build') return [];
    return project.nodes
      .map((n) => ({ node: n, comp: catalogMap[n.componentId] }))
      .filter(({ node, comp }) => {
        if (!comp) return false;
        if (!q) return true;
        return `${nodeDisplayName(node, comp)} ${comp.name} ${comp.manufacturer}`.toLowerCase().includes(q);
      });
  }, [project.nodes, catalogMap, q, source]);

  if (selected) {
    return (
      <section aria-labelledby={headingId} className="min-w-0">
        <h3 id={headingId} className="mb-1.5 text-xs font-medium text-muted">
          {title}
        </h3>
        <div className="flex min-w-0 items-start gap-3 rounded-md border border-teal/40 bg-teal-soft/40 p-3">
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-semibold text-ink">{selected.name}</p>
            <p className="truncate text-xs text-muted">
              {selected.comp.manufacturer}, {CATEGORY_LABEL[selected.comp.category].toLowerCase()}.{' '}
              {selected.origin}
            </p>
            <div className="mt-2 flex flex-wrap gap-1">
              {specFacts(selected.comp, selected.node).map((f) => (
                <span
                  key={f}
                  className="rounded border border-line bg-surface px-1.5 py-0.5 font-mono text-[11px] text-ink-2"
                >
                  {f}
                </span>
              ))}
            </div>
          </div>
          <button
            type="button"
            onClick={() => onChange(null)}
            className="shrink-0 rounded-md border border-line bg-surface px-2 py-1 text-xs font-medium text-ink-2 hover:border-line-strong hover:text-ink"
          >
            Change
          </button>
        </div>
      </section>
    );
  }

  return (
    <section aria-labelledby={headingId} className="min-w-0">
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <h3 id={headingId} className="text-xs font-medium text-muted">
          {title}
        </h3>
        <div role="tablist" aria-label={`${title} source`} className="flex rounded-md border border-line p-0.5 text-xs">
          {(
            [
              ['build', `In build (${project.nodes.length})`],
              ['catalog', 'Catalog'],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={source === key}
              disabled={key === 'build' && !hasNodes}
              onClick={() => setSource(key)}
              className={clsx(
                'rounded px-2 py-0.5 font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-40',
                source === key ? 'bg-ink text-bg' : 'text-ink-2 hover:text-ink',
              )}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      <div className="overflow-hidden rounded-md border border-line bg-surface">
        <label className="flex items-center gap-2 border-b border-line px-2.5">
          <Search className="size-4 shrink-0 text-muted" aria-hidden="true" />
          <span className="sr-only">Search {source === 'build' ? 'parts in this build' : 'the catalog'}</span>
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={source === 'build' ? 'Filter parts on the canvas' : `Search ${catalog.length} parts`}
            className="h-9 min-w-0 flex-1 bg-transparent text-sm text-ink placeholder:text-muted focus:outline-none"
          />
        </label>
        <ul className="max-h-52 overflow-y-auto overscroll-contain py-1" role="listbox" aria-label={title}>
          {source === 'build' &&
            nodeHits.map(({ node, comp }) => {
              const disabled = node.instanceId === disabledInstanceId;
              return (
                <li key={node.instanceId} role="option" aria-selected={false} aria-disabled={disabled}>
                  <button
                    type="button"
                    disabled={disabled}
                    onClick={() => onChange({ kind: 'node', instanceId: node.instanceId })}
                    className="flex w-full min-w-0 items-center gap-2 px-2.5 py-1.5 text-left hover:bg-surface-2 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm text-ink">{nodeDisplayName(node, comp)}</span>
                      <span className="block truncate font-mono text-[11px] text-muted">
                        {specFacts(comp!, node).join(', ') || CATEGORY_LABEL[comp!.category]}
                      </span>
                    </span>
                    {disabled && <span className="shrink-0 text-[11px] text-muted">Other side</span>}
                  </button>
                </li>
              );
            })}
          {source === 'catalog' &&
            catalogHits.map((c) => (
              <li key={c.id} role="option" aria-selected={false}>
                <button
                  type="button"
                  onClick={() => onChange({ kind: 'catalog', componentId: c.id })}
                  className="flex w-full min-w-0 items-center gap-2 px-2.5 py-1.5 text-left hover:bg-surface-2"
                >
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm text-ink">{c.short_name || c.name}</span>
                    <span className="block truncate text-[11px] text-muted">
                      {c.manufacturer}
                      <span className="font-mono">{specFacts(c).length ? `  ${specFacts(c).join(', ')}` : ''}</span>
                    </span>
                  </span>
                  <span className="shrink-0 font-mono text-[11px] text-muted">${c.price_usd.toFixed(2)}</span>
                </button>
              </li>
            ))}
          {((source === 'build' && nodeHits.length === 0) || (source === 'catalog' && catalogHits.length === 0)) && (
            <li className="px-2.5 py-3 text-xs text-muted">No parts match “{query}”.</li>
          )}
        </ul>
      </div>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Verdict panel
// ---------------------------------------------------------------------------

function IssueRow({ issue }: { issue: ValidationIssue }) {
  const isError = issue.severity === 'error';
  const Icon = isError ? OctagonX : TriangleAlert;
  return (
    <li className="flex gap-2.5 py-2.5 first:pt-0 last:pb-0">
      <Icon className={clsx('mt-0.5 size-4 shrink-0', isError ? 'text-crimson' : 'text-amber')} aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium text-ink">{issue.title}</p>
        <p className="mt-0.5 text-sm text-ink-2">{issue.summary}</p>
        {issue.formula && (
          <pre className="mt-1.5 overflow-x-auto rounded border border-line bg-surface-2 px-2 py-1 font-mono text-[11.5px] whitespace-pre-wrap text-ink-2">
            {issue.formula}
          </pre>
        )}
      </div>
    </li>
  );
}

function VerdictPanel({ analysis, typeLabel }: { analysis: PairAnalysis; typeLabel: string }) {
  const { verdict, problems, notes, passes, failed } = analysis;
  const errorCount = problems.filter((p) => p.severity === 'error').length;
  const warnCount = problems.length - errorCount;

  const banner =
    verdict === 'incompatible'
      ? {
          Icon: OctagonX,
          title: 'Incompatible',
          sub: `${errorCount} hard ${errorCount === 1 ? 'fault' : 'faults'} on this ${typeLabel} link${warnCount ? `, plus ${warnCount} ${warnCount === 1 ? 'warning' : 'warnings'}` : ''}.`,
          cls: 'border-crimson/35 bg-crimson-soft text-crimson',
        }
      : verdict === 'warning'
        ? {
            Icon: TriangleAlert,
            title: failed ? 'Check unavailable' : 'Tight margin warning',
            sub: failed ?? `Works, with ${warnCount} ${warnCount === 1 ? 'caveat' : 'caveats'} to review before you build.`,
            cls: 'border-amber/35 bg-amber-soft text-amber',
          }
        : {
            Icon: CircleCheck,
            title: 'Compatible',
            sub: passes.length
              ? `${passes.length} ${passes.length === 1 ? 'check' : 'checks'} passed on this ${typeLabel} link.`
              : `No faults found on this ${typeLabel} link.`,
            cls: 'border-teal/35 bg-teal-soft text-teal',
          };

  return (
    <div className="overflow-hidden rounded-lg border border-line bg-surface" aria-live="polite">
      <div className={clsx('flex items-start gap-2.5 border-b px-3.5 py-3', banner.cls)}>
        <banner.Icon className="mt-0.5 size-5 shrink-0" aria-hidden="true" />
        <div className="min-w-0">
          <p className="text-[15px] font-semibold">{banner.title}</p>
          <p className="text-sm text-ink-2">{banner.sub}</p>
        </div>
      </div>
      {(problems.length > 0 || notes.length > 0 || passes.length > 0) && (
        <div className="space-y-3 px-3.5 py-3">
          {problems.length > 0 && <ul className="divide-y divide-line">{problems.map((i) => <IssueRow key={i.id} issue={i} />)}</ul>}
          {notes.length > 0 && (
            <ul className="space-y-1 text-xs text-muted">
              {notes.map((n) => (
                <li key={n.id}>
                  <span className="font-medium text-ink-2">{n.title}.</span> {n.summary}
                </li>
              ))}
            </ul>
          )}
          {passes.length > 0 && (
            <ul className="flex flex-wrap gap-1.5">
              {passes.map((p) => (
                <li
                  key={p.id}
                  className="inline-flex items-center gap-1 rounded-full bg-teal-soft px-2 py-0.5 text-[11.5px] text-teal"
                >
                  <CircleCheck className="size-3" aria-hidden="true" />
                  {p.title}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Modal
// ---------------------------------------------------------------------------

export function QuickLinkModal({
  open,
  project,
  catalog,
  catalogMap,
  initialFromInstanceId,
  onClose,
  onLink,
}: QuickLinkModalProps) {
  const initialFrom: QuickLinkEndpoint | null =
    initialFromInstanceId && project.nodes.some((n) => n.instanceId === initialFromInstanceId)
      ? { kind: 'node', instanceId: initialFromInstanceId }
      : null;

  const [from, setFrom] = useState<QuickLinkEndpoint | null>(initialFrom);
  const [to, setTo] = useState<QuickLinkEndpoint | null>(null);
  const [typeOverride, setTypeOverride] = useState<ConnectionType | null>(null);
  const [suggestionIdx, setSuggestionIdx] = useState(0);
  const dialogRef = useRef<HTMLDivElement>(null);
  const titleId = useId();

  // Escape to close, lock page scroll, focus the dialog.
  useEffect(() => {
    if (!open) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    dialogRef.current?.focus();
    return () => {
      document.body.style.overflow = prevOverflow;
      document.removeEventListener('keydown', onKey);
    };
  }, [open, onClose]);

  const fromNode = useMemo(
    () => (from ? resolvePreviewNode(from, QUICKLINK_PREVIEW_IDS.from, project) : null),
    [from, project],
  );
  const toNode = useMemo(() => (to ? resolvePreviewNode(to, QUICKLINK_PREVIEW_IDS.to, project) : null), [to, project]);
  const fromComp = fromNode ? catalogMap[fromNode.componentId] : undefined;
  const toComp = toNode ? catalogMap[toNode.componentId] : undefined;

  const inferredType = useMemo<ConnectionType | null>(() => {
    if (!fromComp || !toComp) return null;
    try {
      return inferBestConnectionType(fromComp, toComp);
    } catch {
      return 'power';
    }
  }, [fromComp, toComp]);
  const type: ConnectionType = typeOverride ?? inferredType ?? 'power';

  const analysis = useMemo(() => {
    if (!fromNode || !toNode || !fromComp || !toComp) return null;
    return analyzePair(fromNode, toNode, type, project, catalog);
  }, [fromNode, toNode, fromComp, toComp, type, project, catalog]);

  const sameInstance = from?.kind === 'node' && to?.kind === 'node' && from.instanceId === to.instanceId;
  const alreadyWired =
    from?.kind === 'node' &&
    to?.kind === 'node' &&
    project.edges.some(
      (e) => e.fromInstanceId === from.instanceId && e.toInstanceId === to.instanceId && e.type === type,
    );

  const suggestions = analysis?.suggestions ?? [];
  const chosen = suggestions[Math.min(suggestionIdx, suggestions.length - 1)] ?? null;
  const ready = Boolean(analysis) && !sameInstance;

  // Power should flow from a source into a load; flag a likely reversed pick.
  const looksReversed =
    type === 'power' &&
    !!fromComp &&
    !!toComp &&
    !fromComp.power_out &&
    !!toComp.power_out &&
    toComp.category === 'power_source';

  const resetDerived = () => {
    setTypeOverride(null);
    setSuggestionIdx(0);
  };
  const changeFrom = (v: QuickLinkEndpoint | null) => {
    setFrom(v);
    resetDerived();
  };
  const changeTo = (v: QuickLinkEndpoint | null) => {
    setTo(v);
    resetDerived();
  };
  const swap = () => {
    setFrom(to);
    setTo(from);
    setSuggestionIdx(0);
  };

  const submit = (withBridge: boolean) => {
    if (!from || !to || !ready) return;
    onLink({ from, to, type, autoBridgeSuggestion: withBridge ? chosen : null });
  };

  if (!open) return null;

  const fromInstanceId = from?.kind === 'node' ? from.instanceId : undefined;
  const toInstanceId = to?.kind === 'node' ? to.instanceId : undefined;

  return (
    <div className="fixed inset-0 z-[70] flex items-stretch justify-center sm:items-center sm:p-4">
      <div className="absolute inset-0 bg-ink/40 backdrop-blur-[2px] dark:bg-black/60" onClick={onClose} aria-hidden="true" />
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className="relative flex h-dvh w-full flex-col overflow-hidden bg-bg shadow-2xl focus:outline-none sm:h-auto sm:max-h-[min(860px,92dvh)] sm:max-w-3xl sm:rounded-xl sm:border sm:border-line"
      >
        {/* Header */}
        <div className="flex shrink-0 items-start gap-3 border-b border-line bg-surface px-4 py-3.5 sm:px-5">
          <div className="flex size-9 shrink-0 items-center justify-center rounded-md bg-teal-soft text-teal">
            <Link2 className="size-5" aria-hidden="true" />
          </div>
          <div className="min-w-0 flex-1">
            <h2 id={titleId} className="text-base font-semibold text-ink">
              Link two parts
            </h2>
            <p className="text-sm text-muted">
              Pick any two components. PinBridge checks the connection and names the bridge part you need before you
              buy.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="-mt-1 -mr-1 flex size-9 shrink-0 items-center justify-center rounded-md text-muted hover:bg-surface-2 hover:text-ink"
          >
            <X className="size-5" aria-hidden="true" />
          </button>
        </div>

        {/* Body */}
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain px-4 py-4 sm:px-5">
          <div className="grid min-w-0 grid-cols-1 items-start gap-3 md:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)]">
            <EndpointPicker
              title="Source part"
              value={from}
              onChange={changeFrom}
              project={project}
              catalog={catalog}
              catalogMap={catalogMap}
              disabledInstanceId={toInstanceId}
            />
            <div className="flex justify-center md:pt-7">
              <button
                type="button"
                onClick={swap}
                disabled={!from && !to}
                title="Swap source and target"
                aria-label="Swap source and target"
                className="flex size-8 items-center justify-center rounded-full border border-line bg-surface text-muted transition-colors hover:border-line-strong hover:text-ink disabled:opacity-40"
              >
                <ArrowLeftRight className="size-4 rotate-90 md:rotate-0" aria-hidden="true" />
              </button>
            </div>
            <EndpointPicker
              title="Target part"
              value={to}
              onChange={changeTo}
              project={project}
              catalog={catalog}
              catalogMap={catalogMap}
              disabledInstanceId={fromInstanceId}
            />
          </div>

          {/* Connection type */}
          <fieldset className="min-w-0">
            <legend className="mb-1.5 flex flex-wrap items-center gap-x-2 text-xs font-medium text-muted">
              Connection type
              {inferredType && (
                <span className="font-normal">
                  {typeOverride && typeOverride !== inferredType ? (
                    <button
                      type="button"
                      onClick={() => setTypeOverride(null)}
                      className="text-cobalt underline-offset-2 hover:underline"
                    >
                      Reset to suggested {CONNECTION_LABEL[inferredType]}
                    </button>
                  ) : (
                    <>Suggested from the two parts</>
                  )}
                </span>
              )}
            </legend>
            <div className="flex flex-wrap gap-1.5">
              {CONNECTION_TYPES.map((t) => {
                const active = t.value === type;
                return (
                  <button
                    key={t.value}
                    type="button"
                    aria-pressed={active}
                    onClick={() => {
                      setTypeOverride(t.value);
                      setSuggestionIdx(0);
                    }}
                    className={clsx(
                      'h-8 rounded-md border px-2.5 text-sm font-medium transition-colors',
                      active
                        ? 'border-ink bg-ink text-bg'
                        : 'border-line bg-surface text-ink-2 hover:border-line-strong hover:text-ink',
                    )}
                  >
                    {t.label}
                    {inferredType === t.value && !active && <span className="sr-only"> (suggested)</span>}
                  </button>
                );
              })}
            </div>
          </fieldset>

          {/* Live verdict */}
          {sameInstance ? (
            <p className="rounded-md border border-line bg-surface px-3 py-2.5 text-sm text-ink-2">
              Pick two different parts. A part cannot be wired to itself.
            </p>
          ) : analysis ? (
            <>
              {looksReversed && (
                <p className="flex items-center gap-2 rounded-md border border-cobalt/30 bg-cobalt-soft px-3 py-2 text-sm text-ink-2">
                  <span className="min-w-0 flex-1">Power flows from source to target. The target here looks like the supply.</span>
                  <button type="button" onClick={swap} className="shrink-0 font-medium text-cobalt hover:underline">
                    Swap
                  </button>
                </p>
              )}
              {alreadyWired && (
                <p className="rounded-md border border-line bg-surface px-3 py-2 text-sm text-ink-2">
                  These parts already share a {CONNECTION_LABEL[type]} wire. Linking again keeps a single wire.
                </p>
              )}
              <VerdictPanel analysis={analysis} typeLabel={CONNECTION_LABEL[type]} />
              {suggestions.length > 1 && (
                <fieldset className="min-w-0">
                  <legend className="mb-1.5 text-xs font-medium text-muted">Choose the bridge to insert</legend>
                  <div className="space-y-1.5">
                    {suggestions.map((s, i) => (
                      <label
                        key={`${s.actionType}-${s.bridgeComponentId}-${i}`}
                        className={clsx(
                          'flex cursor-pointer items-start gap-2.5 rounded-md border px-3 py-2 transition-colors',
                          i === suggestionIdx ? 'border-teal bg-teal-soft/50' : 'border-line bg-surface hover:border-line-strong',
                        )}
                      >
                        <input
                          type="radio"
                          name="quicklink-bridge"
                          checked={i === suggestionIdx}
                          onChange={() => setSuggestionIdx(i)}
                          className="mt-1 accent-[var(--pb-teal)]"
                        />
                        <span className="min-w-0">
                          <span className="block text-sm font-medium text-ink">{suggestionLabel(s)}</span>
                          <span className="block text-xs text-muted">{s.reason}</span>
                        </span>
                      </label>
                    ))}
                  </div>
                </fieldset>
              )}
              {suggestions.length === 1 && chosen && (
                <p className="text-xs text-muted">
                  <span className="font-medium text-ink-2">Recommended fix:</span> {chosen.reason}
                </p>
              )}
            </>
          ) : (
            <div className="rounded-lg border border-dashed border-line-strong px-4 py-6 text-center">
              <p className="text-sm font-medium text-ink">
                {!from && !to ? 'Pick a source and a target part' : !from ? 'Now pick the source part' : 'Now pick the target part'}
              </p>
              <p className="mt-1 text-sm text-muted">
                Try a 1S LiPo into an 8V spotlight, or a 5V Arduino into a 3.3V OLED.
              </p>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex shrink-0 flex-col-reverse gap-2 border-t border-line bg-surface px-4 py-3 sm:flex-row sm:items-center sm:justify-end sm:px-5">
          <button
            type="button"
            onClick={onClose}
            className="h-10 rounded-md px-3 text-sm font-medium text-ink-2 hover:bg-surface-2 hover:text-ink sm:mr-auto"
          >
            Cancel
          </button>
          {chosen && ready ? (
            <>
              <button
                type="button"
                onClick={() => submit(false)}
                className="h-10 rounded-md border border-line bg-surface px-3 text-sm font-medium text-ink-2 hover:border-line-strong hover:text-ink"
              >
                Link without bridge
              </button>
              <button
                type="button"
                onClick={() => submit(true)}
                className="inline-flex h-10 min-w-0 items-center justify-center gap-1.5 rounded-md bg-teal px-3.5 text-sm font-medium text-on-accent shadow-bench hover:brightness-110"
              >
                <Plus className="size-4 shrink-0" aria-hidden="true" />
                <span className="truncate">
                  Link with {catalogMap[chosen.bridgeComponentId]?.short_name || chosen.bridgeName}
                </span>
              </button>
            </>
          ) : (
            <button
              type="button"
              disabled={!ready}
              onClick={() => submit(false)}
              className={clsx(
                'inline-flex h-10 items-center justify-center gap-1.5 rounded-md px-3.5 text-sm font-medium shadow-bench disabled:cursor-not-allowed disabled:opacity-40',
                analysis?.verdict === 'incompatible'
                  ? 'border border-crimson/40 bg-surface text-crimson hover:bg-crimson-soft'
                  : 'bg-teal text-on-accent hover:brightness-110',
              )}
            >
              <Link2 className="size-4" aria-hidden="true" />
              {analysis?.verdict === 'incompatible' ? 'Link anyway' : 'Link parts'}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

export default QuickLinkModal;
