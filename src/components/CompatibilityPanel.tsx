'use client';

import { useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import {
  BookOpen,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  ExternalLink,
  FileDown,
  Info,
  Plus,
  Replace,
  Search,
  TriangleAlert,
  Wrench,
  X,
} from 'lucide-react';
import type {
  BridgeSuggestion,
  BuildNode,
  BuildProject,
  ComponentSpec,
  PinBudgetSummary,
  ValidationDomain,
  ValidationIssue,
  ValidationReport,
  ValidationSeverity,
} from '@/types/schema';
import { isSwapSuggestion } from '@/engine';
import { PowerBudgetView } from './PowerBudgetView';

export interface CompatibilityPanelProps {
  project: BuildProject;
  catalogMap: Record<string, ComponentSpec>;
  report: ValidationReport;
  onApplySuggestion: (suggestion: BridgeSuggestion) => void;
  onHighlightNodes: (instanceIds: string[]) => void;
  onSelectNode: (instanceId: string) => void;
  onOpenGlossary: (term?: string) => void;
  onOpenExport: () => void;
  onRemoveNode: (instanceId: string) => void;
}

// ---------------------------------------------------------------------------
// Labels & formatting
// ---------------------------------------------------------------------------

const DOMAIN_LABEL: Record<ValidationDomain, string> = {
  voltage: 'Voltage mismatch',
  power_budget: 'Power budget',
  design_margin: 'Design margin',
  logic_level: 'Logic level',
  gpio_drive: 'GPIO drive strength',
  inductive_load: 'Inductive load',
  common_ground: 'Common ground',
  protocol_bus: 'I2C bus',
  pin_allocation: 'Pin allocation',
  connector_polarity: 'Reverse polarity',
  mechanical: 'Mechanical clearance',
  software: 'Software support',
};

const SEVERITY_META: Record<
  ValidationSeverity,
  { label: string; badge: string; rail: string; icon: typeof CircleAlert }
> = {
  error: {
    label: 'Error',
    badge: 'bg-crimson-soft text-crimson border-crimson/30',
    rail: 'border-l-crimson',
    icon: CircleAlert,
  },
  warning: {
    label: 'Warning',
    badge: 'bg-amber-soft text-amber border-amber/30',
    rail: 'border-l-amber',
    icon: TriangleAlert,
  },
  info: {
    label: 'Note',
    badge: 'bg-cobalt-soft text-cobalt border-cobalt/30',
    rail: 'border-l-cobalt',
    icon: Info,
  },
  pass: {
    label: 'Pass',
    badge: 'bg-teal-soft text-teal border-teal/30',
    rail: 'border-l-teal',
    icon: CircleCheck,
  },
};

const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });

function fmtWeight(g: number): string {
  return `${g.toFixed(1)}g`;
}

function prettyTerm(term: string): string {
  const spaced = term.includes(' ') ? term : term.replace(/[_-]+/g, ' ');
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

/** Names the bridge with its output setpoint once: "… S7V8A (set to 8V)" at 8.0V reads "… S7V8A, set to 8V". */
function bridgeWithSetpoint(s: BridgeSuggestion): string {
  if (s.configured_v_out === undefined) return s.bridgeName;
  const base = s.bridgeName.replace(/\s*\((?:set|adjusted|configured)\s+(?:to|at)\s+[^)]*\)\s*$/i, '');
  return `${base}, set to ${Number(s.configured_v_out.toFixed(1))}V`;
}

function suggestionLabel(s: BridgeSuggestion): string {
  switch (s.actionType) {
    case 'configure_address':
      return s.configured_i2c_address ? `Switch I2C address to ${s.configured_i2c_address}` : `Reconfigure ${s.bridgeName}`;
    case 'add_series_resistor':
      return s.calculatedResistorOhms
        ? `Add ${s.calculatedResistorOhms} Ω series resistor`
        : `Add ${s.bridgeName}`;
    case 'add_parallel':
      return `Add ${s.bridgeName}`;
    case 'insert_between':
    default: {
      return isSwapSuggestion(s) ? `Replace with ${bridgeWithSetpoint(s)}` : `Insert ${bridgeWithSetpoint(s)}`;
    }
  }
}

function nodeName(node: BuildNode | undefined, catalogMap: Record<string, ComponentSpec>, fallbackId: string): string {
  if (!node) return fallbackId;
  return node.label || catalogMap[node.componentId]?.short_name || catalogMap[node.componentId]?.name || node.componentId;
}

// ---------------------------------------------------------------------------
// Shared bits
// ---------------------------------------------------------------------------

function SeverityBadge({ severity }: { severity: ValidationSeverity }) {
  const meta = SEVERITY_META[severity];
  const Icon = meta.icon;
  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1 rounded border px-1.5 py-0.5 text-[11px] font-medium ${meta.badge}`}
    >
      <Icon className="size-3" aria-hidden />
      {meta.label}
    </span>
  );
}

function EmptyState({ children }: { children: ReactNode }) {
  return (
    <p className="rounded-md border border-dashed border-line bg-surface-2 px-3 py-4 text-sm text-muted">{children}</p>
  );
}

// ---------------------------------------------------------------------------
// Verdict banner
// ---------------------------------------------------------------------------

function VerdictBanner({ report }: { report: ValidationReport }) {
  const { status, errorCount, warningCount, passCount } = report;
  const verdict =
    status === 'error'
      ? {
          title: `Incompatible — ${errorCount} hard error${errorCount === 1 ? '' : 's'}`,
          body: 'Fix the errors below before you power this build.',
          tone: 'border-crimson/40 bg-crimson-soft',
          text: 'text-crimson',
          Icon: CircleAlert,
        }
      : status === 'warning'
        ? {
            title: `Tight margins — ${warningCount} warning${warningCount === 1 ? '' : 's'}`,
            body: 'The build works on paper, but some interfaces run close to their limits.',
            tone: 'border-amber/40 bg-amber-soft',
            text: 'text-amber',
            Icon: TriangleAlert,
          }
        : {
            title: 'All interfaces verified',
            body: `${passCount} check${passCount === 1 ? '' : 's'} passed with healthy margins.`,
            tone: 'border-teal/40 bg-teal-soft',
            text: 'text-teal',
            Icon: CircleCheck,
          };
  const Icon = verdict.Icon;

  return (
    <section aria-live="polite" className={`min-w-0 rounded-md border ${verdict.tone} p-3`}>
      <div className="flex min-w-0 items-start gap-2">
        <Icon className={`mt-0.5 size-5 shrink-0 ${verdict.text}`} aria-hidden />
        <div className="min-w-0">
          <h2 className={`text-base font-semibold ${verdict.text}`}>{verdict.title}</h2>
          <p className="mt-0.5 text-sm text-ink-2">{verdict.body}</p>
        </div>
      </div>
      <dl className="mt-3 grid grid-cols-2 gap-2">
        <div className="min-w-0 rounded border border-line bg-surface px-2.5 py-1.5">
          <dt className="text-[11px] text-muted">BOM cost</dt>
          <dd className="font-mono text-sm font-semibold text-ink tabular">{usd.format(report.totalCostUsd)}</dd>
        </div>
        <div className="min-w-0 rounded border border-line bg-surface px-2.5 py-1.5">
          <dt className="text-[11px] text-muted">Total weight</dt>
          <dd className="font-mono text-sm font-semibold text-ink tabular">{fmtWeight(report.totalWeightG)}</dd>
        </div>
        <div className="col-span-2 flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1 rounded border border-line bg-surface px-2.5 py-1.5">
          <dt className="shrink-0 text-[11px] text-muted">Shared SDKs</dt>
          <dd className="flex min-w-0 flex-wrap gap-1">
            {report.sharedSdks.length === 0 ? (
              <span className="text-sm text-crimson">No SDK supports every part</span>
            ) : (
              report.sharedSdks.map((sdk) => (
                <span
                  key={sdk}
                  className="rounded border border-line bg-surface-2 px-1.5 py-px font-mono text-xs text-ink-2"
                >
                  {sdk}
                </span>
              ))
            )}
          </dd>
        </div>
      </dl>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Checks tab
// ---------------------------------------------------------------------------

interface IssueCardProps {
  issue: ValidationIssue;
  project: BuildProject;
  catalogMap: Record<string, ComponentSpec>;
  onApplySuggestion: (s: BridgeSuggestion) => void;
  onHighlightNodes: (ids: string[]) => void;
  onSelectNode: (id: string) => void;
  onOpenGlossary: (term?: string) => void;
}

function IssueCard({
  issue,
  project,
  catalogMap,
  onApplySuggestion,
  onHighlightNodes,
  onSelectNode,
  onOpenGlossary,
}: IssueCardProps) {
  const [expanded, setExpanded] = useState(false);
  const detailsId = useId();
  const meta = SEVERITY_META[issue.severity];
  const nodesById = useMemo(() => new Map(project.nodes.map((n) => [n.instanceId, n])), [project.nodes]);
  const highlight = () => onHighlightNodes(issue.affectedInstanceIds);
  const clear = () => onHighlightNodes([]);

  return (
    <li
      className={`min-w-0 rounded-md border border-line border-l-[3px] ${meta.rail} bg-surface p-3 transition-shadow hover:shadow-bench`}
      onMouseEnter={highlight}
      onMouseLeave={clear}
      onFocus={highlight}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) clear();
      }}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <SeverityBadge severity={issue.severity} />
        <span className="min-w-0 truncate text-xs text-muted">{DOMAIN_LABEL[issue.domain] ?? issue.domain}</span>
      </div>

      <h4 className="mt-1.5 text-sm font-semibold break-words text-ink">{issue.title}</h4>
      <p className="mt-1 text-sm break-words text-ink-2">{issue.summary}</p>

      {issue.formula ? (
        <code className="mt-2 block rounded border border-line bg-surface-2 px-2.5 py-1.5 font-mono text-xs leading-relaxed whitespace-pre-wrap break-words text-ink-2">
          {issue.formula}
        </code>
      ) : null}

      {issue.affectedInstanceIds.length > 0 ? (
        <div className="mt-2 flex min-w-0 flex-wrap items-center gap-1">
          <span className="text-[11px] text-muted">Affects</span>
          {issue.affectedInstanceIds.map((id) => (
            <button
              key={id}
              type="button"
              onClick={() => onSelectNode(id)}
              className="max-w-full truncate rounded border border-line bg-surface-2 px-1.5 py-px text-xs text-ink-2 hover:border-cobalt hover:text-cobalt"
            >
              {nodeName(nodesById.get(id), catalogMap, id)}
            </button>
          ))}
        </div>
      ) : null}

      {issue.suggestions.length > 0 ? (
        <ul className="mt-3 space-y-1.5">
          {issue.suggestions.map((s, i) => {
            const Icon = s.actionType === 'configure_address' ? Wrench : isSwapSuggestion(s) ? Replace : Plus;
            return (
              <li key={`${s.bridgeComponentId}-${s.actionType}-${i}`} className="min-w-0">
                <button
                  type="button"
                  onClick={() => onApplySuggestion(s)}
                  className="flex w-full min-w-0 items-center gap-2 rounded-md bg-teal px-3 py-2 text-left text-sm font-medium text-on-accent shadow-bench hover:brightness-110 active:brightness-95"
                >
                  <Icon className="size-4 shrink-0" aria-hidden />
                  <span className="min-w-0 break-words">{suggestionLabel(s)}</span>
                </button>
                {s.reason ? <p className="mt-1 px-0.5 text-xs break-words text-muted">{s.reason}</p> : null}
              </li>
            );
          })}
        </ul>
      ) : null}

      {issue.explanation || (issue.glossaryTerms && issue.glossaryTerms.length > 0) ? (
        <div className="mt-2.5 border-t border-line pt-2">
          <button
            type="button"
            aria-expanded={expanded}
            aria-controls={detailsId}
            onClick={() => setExpanded((v) => !v)}
            className="inline-flex items-center gap-1 rounded text-xs font-medium text-cobalt hover:underline"
          >
            {expanded ? <ChevronDown className="size-3.5" aria-hidden /> : <ChevronRight className="size-3.5" aria-hidden />}
            Why this matters
          </button>
          <div id={detailsId} hidden={!expanded} className="mt-1.5">
            {issue.explanation ? (
              <p className="text-sm leading-relaxed break-words text-ink-2">{issue.explanation}</p>
            ) : null}
            {issue.glossaryTerms && issue.glossaryTerms.length > 0 ? (
              <div className="mt-2 flex min-w-0 flex-wrap gap-1">
                {issue.glossaryTerms.map((term) => (
                  <button
                    key={term}
                    type="button"
                    onClick={() => onOpenGlossary(term)}
                    className="inline-flex max-w-full items-center gap-1 rounded-full border border-cobalt/30 bg-cobalt-soft px-2 py-0.5 text-xs text-cobalt hover:border-cobalt"
                  >
                    <BookOpen className="size-3 shrink-0" aria-hidden />
                    <span className="truncate">{prettyTerm(term)}</span>
                  </button>
                ))}
              </div>
            ) : null}
          </div>
        </div>
      ) : null}
    </li>
  );
}

function IssueGroup({
  title,
  count,
  defaultOpen,
  tone,
  children,
}: {
  title: string;
  count: number;
  defaultOpen: boolean;
  tone: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const bodyId = useId();
  if (count === 0) return null;
  return (
    <section className="min-w-0">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={() => setOpen((v) => !v)}
        className="flex w-full min-w-0 items-center gap-1.5 rounded py-1 text-left text-sm font-semibold text-ink hover:text-cobalt"
      >
        {open ? <ChevronDown className="size-4 shrink-0" aria-hidden /> : <ChevronRight className="size-4 shrink-0" aria-hidden />}
        <span className="min-w-0 truncate">{title}</span>
        <span className={`ml-auto shrink-0 rounded px-1.5 font-mono text-xs tabular ${tone}`}>{count}</span>
      </button>
      <div id={bodyId} hidden={!open} className="mt-1.5">
        {children}
      </div>
    </section>
  );
}

function ChecksTab(props: Omit<IssueCardProps, 'issue'> & { report: ValidationReport }) {
  const { report, ...cardProps } = props;
  const [query, setQuery] = useState('');
  const q = query.trim().toLowerCase();

  const filtered = useMemo(() => {
    if (!q) return report.issues;
    return report.issues.filter((i) =>
      [i.title, i.summary, DOMAIN_LABEL[i.domain] ?? i.domain, i.formula ?? '']
        .join(' ')
        .toLowerCase()
        .includes(q),
    );
  }, [report.issues, q]);

  const by = (sev: ValidationSeverity) => filtered.filter((i) => i.severity === sev);
  const groups: Array<{ sev: ValidationSeverity; title: string; open: boolean; tone: string }> = [
    { sev: 'error', title: 'Hard errors', open: true, tone: 'bg-crimson-soft text-crimson' },
    { sev: 'warning', title: 'Margin & interface warnings', open: true, tone: 'bg-amber-soft text-amber' },
    { sev: 'info', title: 'Design notes', open: true, tone: 'bg-cobalt-soft text-cobalt' },
    { sev: 'pass', title: 'Verified passes', open: false, tone: 'bg-teal-soft text-teal' },
  ];

  return (
    <div className="min-w-0 space-y-3">
      <label className="relative block min-w-0">
        <span className="sr-only">Filter checks</span>
        <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted" aria-hidden />
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Filter by part, domain, or formula"
          className="w-full min-w-0 rounded-md border border-line bg-surface py-1.5 pr-2.5 pl-8 text-sm text-ink placeholder:text-muted focus:border-cobalt focus:outline-none"
        />
      </label>

      {report.issues.length === 0 ? (
        <EmptyState>Add components and wire them together to run the compatibility checks.</EmptyState>
      ) : filtered.length === 0 ? (
        <EmptyState>No checks match “{query}”.</EmptyState>
      ) : (
        groups.map((g) => {
          const items = by(g.sev);
          return (
            <IssueGroup key={g.sev} title={g.title} count={items.length} defaultOpen={g.open} tone={g.tone}>
              <ul className="space-y-2">
                {items.map((issue) => (
                  <IssueCard key={issue.id} issue={issue} {...cardProps} />
                ))}
              </ul>
            </IssueGroup>
          );
        })
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Pins & buses tab
// ---------------------------------------------------------------------------

function UsageBar({ label, used, available }: { label: string; used: number; available: number }) {
  const over = used > available;
  const pct = available > 0 ? Math.min((used / available) * 100, 100) : used > 0 ? 100 : 0;
  const tight = !over && available > 0 && used / available > 0.75;
  const bar = over ? 'bg-crimson' : tight ? 'bg-amber' : 'bg-cobalt';
  return (
    <div className="min-w-0">
      <div className="flex items-baseline justify-between gap-2 text-xs">
        <span className="text-ink-2">{label}</span>
        <span className={`font-mono tabular ${over ? 'font-semibold text-crimson' : 'text-ink'}`}>
          {used} / {available}
        </span>
      </div>
      <div
        role="meter"
        aria-label={`${label} pins used`}
        aria-valuemin={0}
        aria-valuemax={available}
        aria-valuenow={used}
        aria-valuetext={`${used} of ${available} used${over ? ', over budget' : ''}`}
        className="mt-1 h-1.5 overflow-hidden rounded-sm bg-surface-2 ring-1 ring-line ring-inset"
      >
        <div className={`h-full ${bar}`} style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

function PinBudgetCard({ pb, onSelectNode }: { pb: PinBudgetSummary; onSelectNode: (id: string) => void }) {
  const collisions = pb.i2cDevices.filter((d) => d.collision).length;
  return (
    <li className="min-w-0 rounded-md border border-line bg-surface p-3">
      <button
        type="button"
        onClick={() => onSelectNode(pb.mcuInstanceId)}
        className="max-w-full truncate text-left text-sm font-semibold text-ink hover:text-cobalt hover:underline"
      >
        {pb.mcuName}
      </button>
      <div className="mt-2.5 grid grid-cols-1 gap-x-4 gap-y-2.5 @sm:grid-cols-2">
        <UsageBar label="GPIO" {...pb.gpio} />
        <UsageBar label="PWM" {...pb.pwm} />
        <UsageBar label="ADC" {...pb.adc} />
        <UsageBar label="SPI" {...pb.spi} />
        <UsageBar label="UART" {...pb.uart} />
      </div>

      <div className="mt-4">
        <div className="mb-1.5 flex flex-wrap items-baseline justify-between gap-x-2">
          <h4 className="text-sm font-semibold text-ink">I2C address table</h4>
          {collisions > 0 ? (
            <span className="text-xs font-medium text-crimson">
              {collisions} device{collisions === 1 ? '' : 's'} share an address
            </span>
          ) : pb.i2cDevices.length > 0 ? (
            <span className="text-xs text-teal">No collisions</span>
          ) : null}
        </div>
        {pb.i2cDevices.length === 0 ? (
          <p className="text-xs text-muted">No I2C devices on this controller.</p>
        ) : (
          <table className="w-full table-fixed border-collapse text-sm">
            <thead>
              <tr className="border-b border-line text-left text-[11px] text-muted">
                <th scope="col" className="w-[4.5rem] py-1 pr-2 font-normal">
                  Address
                </th>
                <th scope="col" className="py-1 pr-2 font-normal">
                  Device
                </th>
                <th scope="col" className="w-[5.5rem] py-1 text-right font-normal">
                  Status
                </th>
              </tr>
            </thead>
            <tbody>
              {[...pb.i2cDevices]
                .sort((a, b) => parseInt(a.address, 16) - parseInt(b.address, 16))
                .map((d) => (
                  <tr
                    key={d.instanceId}
                    className={`border-b border-line last:border-0 ${d.collision ? 'bg-crimson-soft' : ''}`}
                  >
                    <td className={`py-1.5 pr-2 font-mono tabular ${d.collision ? 'font-semibold text-crimson' : 'text-ink'}`}>
                      {d.address}
                    </td>
                    <td className="truncate py-1.5 pr-2">
                      <button
                        type="button"
                        onClick={() => onSelectNode(d.instanceId)}
                        className="max-w-full truncate text-left text-ink-2 hover:text-cobalt hover:underline"
                      >
                        {d.name}
                      </button>
                    </td>
                    <td className={`py-1.5 text-right text-xs ${d.collision ? 'font-medium text-crimson' : 'text-teal'}`}>
                      {d.collision ? 'Collision' : 'Unique'}
                    </td>
                  </tr>
                ))}
            </tbody>
          </table>
        )}
      </div>
    </li>
  );
}

function PinsTab({ report, onSelectNode }: { report: ValidationReport; onSelectNode: (id: string) => void }) {
  if (report.pinBudgets.length === 0) {
    return <EmptyState>Add a microcontroller to see GPIO, PWM, ADC, SPI, UART, and I2C address usage.</EmptyState>;
  }
  return (
    <ul className="min-w-0 space-y-2">
      {report.pinBudgets.map((pb) => (
        <PinBudgetCard key={pb.mcuInstanceId} pb={pb} onSelectNode={onSelectNode} />
      ))}
    </ul>
  );
}

// ---------------------------------------------------------------------------
// BOM tab
// ---------------------------------------------------------------------------

function BomTab({
  project,
  catalogMap,
  report,
  onSelectNode,
  onRemoveNode,
  onOpenExport,
}: {
  project: BuildProject;
  catalogMap: Record<string, ComponentSpec>;
  report: ValidationReport;
  onSelectNode: (id: string) => void;
  onRemoveNode: (id: string) => void;
  onOpenExport: () => void;
}) {
  const rows = useMemo(() => {
    const map = new Map<string, { spec?: ComponentSpec; componentId: string; nodes: BuildNode[] }>();
    for (const n of project.nodes) {
      const row = map.get(n.componentId) ?? { spec: catalogMap[n.componentId], componentId: n.componentId, nodes: [] };
      row.nodes.push(n);
      map.set(n.componentId, row);
    }
    return [...map.values()];
  }, [project.nodes, catalogMap]);

  const exportButton = (
    <button
      type="button"
      onClick={onOpenExport}
      className="inline-flex w-full items-center justify-center gap-2 rounded-md bg-teal px-3 py-2 text-sm font-medium text-on-accent shadow-bench hover:brightness-110 @sm:w-auto"
    >
      <FileDown className="size-4" aria-hidden />
      Export BOM & wiring checklist
    </button>
  );

  if (rows.length === 0) {
    return <EmptyState>Your bill of materials is empty. Add parts from the catalog to start a build.</EmptyState>;
  }

  return (
    <div className="min-w-0 space-y-3">
      <div className="overflow-hidden rounded-md border border-line bg-surface">
        <table className="w-full table-fixed border-collapse text-sm">
          <caption className="sr-only">Bill of materials for {project.name}</caption>
          <thead className="bg-surface-2">
            <tr className="text-left text-[11px] text-muted">
              <th scope="col" className="px-2.5 py-1.5 font-normal">
                Item
              </th>
              <th scope="col" className="w-10 px-1 py-1.5 text-right font-normal">
                Qty
              </th>
              <th scope="col" className="w-[4.75rem] px-2.5 py-1.5 text-right font-normal">
                Subtotal
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map(({ spec, componentId, nodes }) => {
              const unit = spec?.price_usd ?? 0;
              const name = spec?.name ?? componentId;
              return (
                <tr key={componentId} className="border-t border-line align-top">
                  <td className="min-w-0 px-2.5 py-2">
                    <div className="flex min-w-0 items-start gap-1">
                      <span className="min-w-0 font-medium break-words text-ink">{name}</span>
                      {spec?.purchase_url ? (
                        <a
                          href={spec.purchase_url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="mt-0.5 shrink-0 text-muted hover:text-cobalt"
                          aria-label={`Buy ${name} from ${spec.manufacturer} (opens in a new tab)`}
                          title={`Buy from ${spec.manufacturer}`}
                        >
                          <ExternalLink className="size-3.5" aria-hidden />
                        </a>
                      ) : null}
                    </div>
                    <p className="mt-0.5 text-xs text-muted">
                      <span className="font-mono tabular">{usd.format(unit)}</span> each
                      {spec?.manufacturer ? <> from {spec.manufacturer}</> : null}
                    </p>
                    <ul className="mt-1.5 flex min-w-0 flex-wrap gap-1" aria-label={`Instances of ${name}`}>
                      {nodes.map((n) => {
                        const label = nodeName(n, catalogMap, n.instanceId);
                        return (
                          <li
                            key={n.instanceId}
                            className="inline-flex max-w-full min-w-0 items-center rounded border border-line bg-surface-2 text-xs"
                          >
                            <button
                              type="button"
                              onClick={() => onSelectNode(n.instanceId)}
                              className="min-w-0 truncate py-px pr-1 pl-1.5 text-ink-2 hover:text-cobalt"
                            >
                              {label}
                            </button>
                            <button
                              type="button"
                              onClick={() => onRemoveNode(n.instanceId)}
                              className="shrink-0 rounded-r border-l border-line px-1 py-0.5 text-muted hover:bg-crimson-soft hover:text-crimson"
                              aria-label={`Remove ${label} from the build`}
                              title="Remove from build"
                            >
                              <X className="size-3" aria-hidden />
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  </td>
                  <td className="px-1 py-2 text-right font-mono text-ink tabular">{nodes.length}</td>
                  <td className="px-2.5 py-2 text-right font-mono text-ink tabular">
                    {usd.format(unit * nodes.length)}
                  </td>
                </tr>
              );
            })}
          </tbody>
          <tfoot className="border-t-2 border-line-strong bg-surface-2">
            <tr>
              <th scope="row" className="px-2.5 py-2 text-left text-sm font-semibold text-ink">
                Total
                <span className="ml-1.5 font-mono text-xs font-normal text-muted tabular">
                  {fmtWeight(report.totalWeightG)}
                </span>
              </th>
              <td className="px-1 py-2 text-right font-mono text-ink tabular">{project.nodes.length}</td>
              <td className="px-2.5 py-2 text-right font-mono font-semibold text-ink tabular">
                {usd.format(report.totalCostUsd)}
              </td>
            </tr>
          </tfoot>
        </table>
      </div>
      {exportButton}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Panel
// ---------------------------------------------------------------------------

type TabKey = 'checks' | 'power' | 'pins' | 'bom';

export function CompatibilityPanel({
  project,
  catalogMap,
  report,
  onApplySuggestion,
  onHighlightNodes,
  onSelectNode,
  onOpenGlossary,
  onOpenExport,
  onRemoveNode,
}: CompatibilityPanelProps) {
  const [tab, setTab] = useState<TabKey>('checks');
  const baseId = useId();
  const tabRefs = useRef<Record<TabKey, HTMLButtonElement | null>>({ checks: null, power: null, pins: null, bom: null });

  const collisionCount = report.pinBudgets.reduce((n, pb) => n + pb.i2cDevices.filter((d) => d.collision).length, 0);
  const powerFlag = report.powerMetrics.some((m) => {
    const u = m.utilizationPct ?? (m.ratedMaxMa ? (m.downstreamLoadMa / m.ratedMaxMa) * 100 : undefined);
    return u !== undefined && u > 75;
  });

  const tabs: Array<{ key: TabKey; label: string; badge?: string; flag?: boolean }> = [
    {
      key: 'checks',
      label: 'Checks',
      badge: report.errorCount + report.warningCount > 0 ? String(report.errorCount + report.warningCount) : undefined,
      flag: report.errorCount > 0,
    },
    { key: 'power', label: 'Power & Margin', flag: powerFlag },
    { key: 'pins', label: 'Pins & Buses', flag: collisionCount > 0 },
    { key: 'bom', label: 'BOM', badge: project.nodes.length > 0 ? String(project.nodes.length) : undefined },
  ];

  const onTabKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const idx = tabs.findIndex((t) => t.key === tab);
    let next = idx;
    if (e.key === 'ArrowRight') next = (idx + 1) % tabs.length;
    else if (e.key === 'ArrowLeft') next = (idx - 1 + tabs.length) % tabs.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = tabs.length - 1;
    else return;
    e.preventDefault();
    const key = tabs[next].key;
    setTab(key);
    tabRefs.current[key]?.focus();
  };

  return (
    <div className="@container flex min-w-0 flex-col gap-3 font-sans text-ink">
      <VerdictBanner report={report} />

      <div
        role="tablist"
        aria-label="Compatibility report views"
        onKeyDown={onTabKey}
        className="grid grid-cols-2 gap-0.5 rounded-md border border-line bg-surface-2 p-0.5 @md:grid-cols-4"
      >
        {tabs.map((t) => {
          const selected = tab === t.key;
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
              aria-controls={`${baseId}-panel-${t.key}`}
              tabIndex={selected ? 0 : -1}
              onClick={() => setTab(t.key)}
              className={`relative flex min-w-0 items-center justify-center gap-1.5 rounded px-2 py-1.5 text-sm transition-colors ${
                selected ? 'bg-surface font-medium text-ink shadow-bench' : 'text-muted hover:text-ink'
              }`}
            >
              <span className="truncate">{t.label}</span>
              {t.badge ? (
                <span
                  className={`shrink-0 rounded px-1 font-mono text-[11px] tabular ${
                    t.flag ? 'bg-crimson-soft text-crimson' : 'bg-surface-2 text-muted'
                  }`}
                >
                  {t.badge}
                </span>
              ) : t.flag ? (
                <span className="size-1.5 shrink-0 rounded-full bg-amber" aria-label="needs attention" />
              ) : null}
            </button>
          );
        })}
      </div>

      <div
        role="tabpanel"
        id={`${baseId}-panel-${tab}`}
        aria-labelledby={`${baseId}-tab-${tab}`}
        tabIndex={0}
        className="min-w-0 rounded focus-visible:outline-offset-4"
      >
        {tab === 'checks' ? (
          <ChecksTab
            report={report}
            project={project}
            catalogMap={catalogMap}
            onApplySuggestion={onApplySuggestion}
            onHighlightNodes={onHighlightNodes}
            onSelectNode={onSelectNode}
            onOpenGlossary={onOpenGlossary}
          />
        ) : tab === 'power' ? (
          <PowerBudgetView report={report} onSelectNode={onSelectNode} onOpenGlossary={onOpenGlossary} />
        ) : tab === 'pins' ? (
          <PinsTab report={report} onSelectNode={onSelectNode} />
        ) : (
          <BomTab
            project={project}
            catalogMap={catalogMap}
            report={report}
            onSelectNode={onSelectNode}
            onRemoveNode={onRemoveNode}
            onOpenExport={onOpenExport}
          />
        )}
      </div>

      <button
        type="button"
        onClick={() => onOpenGlossary()}
        className="inline-flex items-center gap-1.5 self-start rounded text-xs text-muted hover:text-cobalt"
      >
        <BookOpen className="size-3.5" aria-hidden />
        Open the engineering glossary
      </button>
    </div>
  );
}

export default CompatibilityPanel;
