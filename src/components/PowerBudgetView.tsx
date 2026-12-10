'use client';

import { CircleHelp } from 'lucide-react';
import type { PowerNodeMetrics, ValidationReport } from '@/types/schema';

export interface PowerBudgetViewProps {
  report: ValidationReport;
  onSelectNode: (instanceId: string) => void;
  onOpenGlossary: (term?: string) => void;
}

/** Utilization above this leaves less than the recommended 25% design margin. */
const MARGIN_THRESHOLD_PCT = 75;
/** The gauge spans 0–125% so overloads stay visible past the 100% line. */
const GAUGE_MAX_PCT = 125;

type MarginTone = 'ok' | 'thin' | 'over' | 'unknown';

function fmtMa(ma: number): string {
  if (!Number.isFinite(ma)) return '—';
  if (Math.abs(ma) >= 1000) return `${(ma / 1000).toFixed(2)}A`;
  return `${ma < 10 ? ma.toFixed(1) : Math.round(ma)}mA`;
}

function fmtV(v: number): string {
  return Number.isFinite(v) ? `${v.toFixed(1)}V` : '—';
}

function resolveUtilization(m: PowerNodeMetrics): number | undefined {
  if (typeof m.utilizationPct === 'number' && Number.isFinite(m.utilizationPct)) return m.utilizationPct;
  if (m.ratedMaxMa && m.ratedMaxMa > 0) return (m.downstreamLoadMa / m.ratedMaxMa) * 100;
  return undefined;
}

function toneFor(util: number | undefined): MarginTone {
  if (util === undefined) return 'unknown';
  if (util > 100) return 'over';
  if (util > MARGIN_THRESHOLD_PCT) return 'thin';
  return 'ok';
}

const TONE_BAR: Record<MarginTone, string> = {
  ok: 'bg-[#15803D] dark:bg-[#22A55A]',
  thin: 'bg-amber',
  over: 'bg-crimson',
  unknown: 'bg-line-strong',
};

const TONE_TEXT: Record<MarginTone, string> = {
  ok: 'text-[#15803D] dark:text-[#4ADE80]',
  thin: 'text-amber',
  over: 'text-crimson',
  unknown: 'text-muted',
};

function toneLabel(tone: MarginTone, util: number | undefined): string {
  if (util === undefined) return 'No rated limit on file';
  const headroom = 100 - util;
  switch (tone) {
    case 'ok':
      return `${headroom.toFixed(0)}% headroom`;
    case 'thin':
      return `Thin margin — ${headroom.toFixed(0)}% headroom`;
    case 'over':
      return `Overloaded by ${(util - 100).toFixed(0)}%`;
    default:
      return '';
  }
}

function MetricTile({ label, value, unit, hint }: { label: string; value: string; unit?: string; hint: string }) {
  return (
    <div className="min-w-0 rounded-md border border-line bg-surface px-3 py-2.5">
      <p className="text-xs leading-snug text-muted">{label}</p>
      <p className="mt-1 flex min-w-0 items-baseline gap-1 font-mono text-lg font-semibold text-ink tabular">
        <span className="truncate">{value}</span>
        {unit ? <span className="text-xs font-normal text-muted">{unit}</span> : null}
      </p>
      <p className="mt-0.5 text-[11px] leading-snug text-muted">{hint}</p>
    </div>
  );
}

export function MarginGauge({
  utilizationPct,
  onOpenGlossary,
  label,
}: {
  utilizationPct: number | undefined;
  onOpenGlossary: (term?: string) => void;
  label: string;
}) {
  const tone = toneFor(utilizationPct);
  const fill = utilizationPct === undefined ? 0 : Math.min(Math.max(utilizationPct, 0), GAUGE_MAX_PCT);
  const pctOf = (p: number) => `${(p / GAUGE_MAX_PCT) * 100}%`;
  const offScale = utilizationPct !== undefined && utilizationPct > GAUGE_MAX_PCT;

  return (
    <div className="min-w-0">
      <div className="mb-1 flex min-w-0 items-center justify-between gap-2 text-xs">
        <span className="flex min-w-0 items-center gap-1 text-ink-2">
          <span className="truncate">Design margin</span>
          <button
            type="button"
            onClick={() => onOpenGlossary('design_margin')}
            className="inline-flex size-5 shrink-0 items-center justify-center rounded text-muted hover:bg-surface-2 hover:text-cobalt"
            aria-label="What is design margin?"
            title="What is design margin?"
          >
            <CircleHelp className="size-3.5" aria-hidden />
          </button>
        </span>
        <span className={`shrink-0 font-mono tabular ${TONE_TEXT[tone]}`}>
          {utilizationPct === undefined ? '—' : `${utilizationPct.toFixed(0)}% used`}
        </span>
      </div>

      <div
        role="meter"
        aria-label={`${label} design margin`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={utilizationPct === undefined ? undefined : Math.round(utilizationPct)}
        aria-valuetext={toneLabel(tone, utilizationPct)}
        className="relative h-2.5 w-full overflow-hidden rounded-sm border border-line bg-surface-2"
      >
        {/* Overload zone past 100% */}
        <div
          className="absolute inset-y-0 right-0 bg-crimson-soft"
          style={{ left: pctOf(100) }}
          aria-hidden
        />
        <div
          className={`absolute inset-y-0 left-0 ${TONE_BAR[tone]} ${offScale ? 'bg-[repeating-linear-gradient(135deg,transparent_0_4px,rgb(255_255_255/0.35)_4px_8px)]' : ''}`}
          style={{ width: pctOf(fill) }}
          aria-hidden
        />
        {/* 25% design-margin threshold at 75% utilization */}
        <div
          className="absolute -inset-y-px w-0.5 bg-ink"
          style={{ left: `calc(${pctOf(MARGIN_THRESHOLD_PCT)} - 1px)` }}
          aria-hidden
        />
        {/* Rated limit at 100% */}
        <div
          className="absolute -inset-y-px w-px bg-crimson"
          style={{ left: pctOf(100) }}
          aria-hidden
        />
      </div>

      <div className="relative mt-1 h-3.5 font-mono text-[10px] text-muted tabular" aria-hidden>
        <span className="absolute left-0">0%</span>
        <span className="absolute -translate-x-1/2" style={{ left: pctOf(MARGIN_THRESHOLD_PCT) }}>
          75%
        </span>
        <span className="absolute -translate-x-1/2" style={{ left: pctOf(100) }}>
          100%
        </span>
      </div>
      <p className={`mt-0.5 text-xs ${TONE_TEXT[tone]}`}>{toneLabel(tone, utilizationPct)}</p>
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0">
      <dt className="text-[11px] leading-snug text-muted">{label}</dt>
      <dd className="truncate font-mono text-sm text-ink tabular">{value}</dd>
    </div>
  );
}

function PowerRow({
  m,
  onSelectNode,
  onOpenGlossary,
}: {
  m: PowerNodeMetrics;
  onSelectNode: (instanceId: string) => void;
  onOpenGlossary: (term?: string) => void;
}) {
  const util = resolveUtilization(m);
  const tone = toneFor(util);
  const borderTone =
    tone === 'over' ? 'border-l-crimson' : tone === 'thin' ? 'border-l-amber' : tone === 'ok' ? 'border-l-[#15803D] dark:border-l-[#22A55A]' : 'border-l-line-strong';

  return (
    <li className={`min-w-0 rounded-md border border-line border-l-[3px] ${borderTone} bg-surface p-3`}>
      <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <button
          type="button"
          onClick={() => onSelectNode(m.instanceId)}
          className="min-w-0 max-w-full truncate text-left text-sm font-semibold text-ink underline-offset-2 hover:text-cobalt hover:underline"
          title={`Select ${m.componentName} on the canvas`}
        >
          {m.componentName}
        </button>
        <span className="flex shrink-0 items-baseline gap-2 font-mono text-sm tabular">
          {typeof m.efficiencyPct === 'number' ? (
            <span className="text-xs text-muted">{m.efficiencyPct.toFixed(0)}% efficient</span>
          ) : null}
          <span className="font-semibold text-amber">{fmtV(m.railVoltageV)} rail</span>
        </span>
      </div>

      <dl className="mt-2 grid grid-cols-2 gap-x-3 gap-y-2 @sm:grid-cols-4">
        <Stat label="Load" value={fmtMa(m.downstreamLoadMa)} />
        <Stat label="Input, nominal" value={fmtMa(m.inputDrawNominalMa)} />
        <Stat label="Input, at sag" value={fmtMa(m.inputDrawWorstCaseMa)} />
        <Stat label="Rated max" value={m.ratedMaxMa ? fmtMa(m.ratedMaxMa) : '—'} />
      </dl>

      {m.formula ? (
        <code className="mt-2.5 block rounded border border-line bg-surface-2 px-2.5 py-1.5 font-mono text-xs leading-relaxed whitespace-pre-wrap break-words text-ink-2">
          {m.formula}
        </code>
      ) : null}

      <div className="mt-3">
        <MarginGauge utilizationPct={util} onOpenGlossary={onOpenGlossary} label={m.componentName} />
      </div>
    </li>
  );
}

export function PowerBudgetView({ report, onSelectNode, onOpenGlossary }: PowerBudgetViewProps) {
  const runtime = report.estimatedRuntimeHours;
  const hasRuntime = typeof runtime === 'number' && Number.isFinite(runtime) && runtime > 0;
  const sagDelta = report.totalSystemDrawWorstCaseMa - report.totalSystemDrawNominalMa;

  return (
    <div className="@container min-w-0 space-y-4">
      <div className="grid grid-cols-1 gap-2 @xs:grid-cols-3">
        <MetricTile
          label="Nominal draw"
          value={fmtMa(report.totalSystemDrawNominalMa).replace(/m?A$/, '')}
          unit={Math.abs(report.totalSystemDrawNominalMa) >= 1000 ? 'A' : 'mA'}
          hint="Typical, at the source"
        />
        <MetricTile
          label="Worst-case draw"
          value={fmtMa(report.totalSystemDrawWorstCaseMa).replace(/m?A$/, '')}
          unit={Math.abs(report.totalSystemDrawWorstCaseMa) >= 1000 ? 'A' : 'mA'}
          hint={sagDelta > 0 ? `+${fmtMa(sagDelta)} at low battery` : 'Peak draw at minimum input'}
        />
        <MetricTile
          label="Battery runtime"
          value={hasRuntime ? (runtime < 1 ? `${Math.round(runtime * 60)}` : runtime.toFixed(1)) : 'Wall/USB'}
          unit={hasRuntime ? (runtime < 1 ? 'min' : 'hrs') : undefined}
          hint={hasRuntime ? 'Capacity at nominal draw' : 'No battery in the build'}
        />
      </div>

      <section aria-labelledby="power-tree-heading" className="min-w-0">
        <div className="mb-2 flex min-w-0 flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
          <h3 id="power-tree-heading" className="text-sm font-semibold text-ink">
            Rail-by-rail power tree
          </h3>
          <p className="flex items-center gap-1.5 text-xs text-muted">
            <span className="inline-block h-3 w-0.5 bg-ink" aria-hidden />
            25% margin line at 75% load
          </p>
        </div>

        {report.powerMetrics.length === 0 ? (
          <p className="rounded-md border border-dashed border-line bg-surface-2 px-3 py-4 text-sm text-muted">
            Add a battery, wall adapter, or regulator and wire a power edge to see per-rail loads and margins.
          </p>
        ) : (
          <ol className="space-y-2">
            {/* The engine walks loads first; show the tree source-first, the way current flows. */}
            {[...report.powerMetrics].reverse().map((m) => (
              <PowerRow key={m.instanceId} m={m} onSelectNode={onSelectNode} onOpenGlossary={onOpenGlossary} />
            ))}
          </ol>
        )}
      </section>
    </div>
  );
}

export default PowerBudgetView;
