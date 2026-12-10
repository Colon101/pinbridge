'use client';

import { Fragment } from 'react';
import clsx from 'clsx';
import { ArrowRight, CircleAlert, CircleCheck, Info, Plus, Replace, Trash2, TriangleAlert, X } from 'lucide-react';
import { isSwapSuggestion } from '@/engine';
import type {
  BridgeSuggestion,
  BuildEdge,
  BuildNode,
  ComponentSpec,
  ConnectionType,
  ValidationDomain,
  ValidationIssue,
  ValidationSeverity,
} from '@/types/schema';
import { CONNECTION_LABELS, CONNECTION_TONE, CONNECTION_TYPES, type TraceTone } from '@/lib/graphLayout';

// ---------------------------------------------------------------------------
// Shared trace styling (also used by SystemGraphCanvas)
// ---------------------------------------------------------------------------

export type WireTone = TraceTone | 'crimson';

/** Stroke/fill colours for traces. Fallbacks are the light-mode spec values. */
export const TONE_COLOR: Record<WireTone, string> = {
  amber: 'var(--pb-amber, #B45309)',
  teal: 'var(--pb-teal, #0E6B53)',
  cobalt: 'var(--pb-cobalt, #1D4ED8)',
  crimson: 'var(--pb-crimson, #C81E1E)',
  neutral: 'var(--pb-muted, #677283)',
};

export const TONE_TEXT: Record<WireTone, string> = {
  amber: 'text-amber',
  teal: 'text-teal',
  cobalt: 'text-cobalt',
  crimson: 'text-crimson',
  neutral: 'text-muted',
};

// ---------------------------------------------------------------------------
// ValueText — sets electrical values (3.7V, 80mA, 0x76, 2.54mm) in mono
// ---------------------------------------------------------------------------

const VALUE_PATTERN =
  /((?<![A-Za-z0-9.])(?:0x[0-9A-Fa-f]{2,}|\d+(?:\.\d+)?(?:\s?[–-]\s?\d+(?:\.\d+)?)?\s?(?:mAh|mA|µA|uA|mV|kV|mW|kΩ|MΩ|kHz|MHz|Hz|mm|°C|Ω|V|A|W|%))(?![A-Za-z0-9]))/;

export function ValueText({ text }: { text: string }) {
  const parts = text.split(VALUE_PATTERN);
  return (
    <>
      {parts.map((part, i) =>
        i % 2 === 1 ? (
          <span key={i} className="font-mono text-[0.96em]">
            {part}
          </span>
        ) : (
          <Fragment key={i}>{part}</Fragment>
        ),
      )}
    </>
  );
}

// ---------------------------------------------------------------------------
// Bridge-fix labels
// ---------------------------------------------------------------------------

function shorten(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

function formatVolts(v: number): string {
  return `${Number.isInteger(v) ? v : v.toFixed(1)}V`;
}

function formatOhms(ohms: number): string {
  if (ohms >= 1_000_000) return `${+(ohms / 1_000_000).toFixed(1)}MΩ`;
  if (ohms >= 1000) return `${+(ohms / 1000).toFixed(1)}kΩ`;
  return `${Math.round(ohms)}Ω`;
}

/** Button text for a bridge fix: says exactly what one click will do. */
/** `Replace` glyph for swap suggestions, `+` for everything that adds a part. */
export function SuggestionIcon({
  suggestion,
  size,
  strokeWidth,
}: {
  suggestion: BridgeSuggestion;
  size: number;
  strokeWidth: number;
}) {
  const Icon = isSwapSuggestion(suggestion) ? Replace : Plus;
  return <Icon size={size} strokeWidth={strokeWidth} aria-hidden />;
}

export function suggestionActionLabel(
  suggestion: BridgeSuggestion,
  catalogMap: Record<string, ComponentSpec>,
  maxNameLength = 26,
): string {
  const name = shorten(catalogMap[suggestion.bridgeComponentId]?.short_name ?? suggestion.bridgeName, maxNameLength);
  switch (suggestion.actionType) {
    case 'insert_between': {
      const setTo = suggestion.configured_v_out != null ? ` @ ${formatVolts(suggestion.configured_v_out)}` : '';
      return isSwapSuggestion(suggestion) ? `Replace w/ ${name}${setTo}` : `Insert ${name}${setTo}`;
    }
    case 'add_parallel':
      return `Add ${name}`;
    case 'add_series_resistor':
      return suggestion.calculatedResistorOhms != null
        ? `Add ${formatOhms(suggestion.calculatedResistorOhms)} resistor`
        : `Add ${name}`;
    case 'configure_address':
      return suggestion.configured_i2c_address ? `Use address ${suggestion.configured_i2c_address}` : `Reconfigure ${name}`;
  }
}

// ---------------------------------------------------------------------------
// ConnectionTypePicker — segmented wire-type control
// ---------------------------------------------------------------------------

export type WireTypeChoice = ConnectionType | 'auto';

interface ConnectionTypePickerProps<T extends WireTypeChoice> {
  value: T;
  onChange: (value: T) => void;
  /** Adds an "Auto" segment that lets the canvas infer the type from the two parts. */
  includeAuto?: boolean;
  label: string;
  className?: string;
}

export function ConnectionTypePicker<T extends WireTypeChoice>({
  value,
  onChange,
  includeAuto = false,
  label,
  className,
}: ConnectionTypePickerProps<T>) {
  const options: WireTypeChoice[] = includeAuto ? ['auto', ...CONNECTION_TYPES] : [...CONNECTION_TYPES];
  return (
    <div
      role="radiogroup"
      aria-label={label}
      className={clsx('inline-flex shrink-0 items-center gap-0.5 rounded-[6px] border border-line bg-surface p-0.5', className)}
    >
      {options.map((option) => {
        const selected = option === value;
        const tone = option === 'auto' ? null : CONNECTION_TONE[option];
        return (
          <button
            key={option}
            type="button"
            role="radio"
            aria-checked={selected}
            onClick={() => onChange(option as T)}
            className={clsx(
              'inline-flex h-6 items-center gap-1.5 rounded-[4px] px-2 text-[11.5px] whitespace-nowrap transition-colors',
              selected
                ? 'bg-surface-2 font-semibold text-ink shadow-[inset_0_0_0_1px_var(--pb-line-strong)]'
                : 'font-medium text-ink-2 hover:bg-surface-2 hover:text-ink',
            )}
          >
            {tone && (
              <span
                aria-hidden
                className="h-[3px] w-2.5 rounded-full"
                style={
                  option === 'mechanical'
                    ? { backgroundImage: `linear-gradient(90deg, ${TONE_COLOR[tone]} 55%, transparent 55%)`, backgroundSize: '5px 3px' }
                    : { backgroundColor: TONE_COLOR[tone] }
                }
              />
            )}
            {option === 'auto' ? 'Auto' : CONNECTION_LABELS[option]}
          </button>
        );
      })}
    </div>
  );
}

// ---------------------------------------------------------------------------
// WireInspectorPopover
// ---------------------------------------------------------------------------

const SEVERITY_ORDER: Record<ValidationSeverity, number> = { error: 0, warning: 1, info: 2, pass: 3 };

const DOMAIN_LABEL: Record<ValidationDomain, string> = {
  voltage: 'Voltage',
  power_budget: 'Power budget',
  design_margin: 'Design margin',
  logic_level: 'Logic level',
  gpio_drive: 'GPIO drive',
  inductive_load: 'Inductive load',
  common_ground: 'Common ground',
  protocol_bus: 'Bus protocol',
  pin_allocation: 'Pin allocation',
  connector_polarity: 'Connector and polarity',
  mechanical: 'Mechanical fit',
  software: 'Software',
};

function SeverityIcon({ severity }: { severity: ValidationSeverity }) {
  const common = { size: 15, strokeWidth: 2.25, 'aria-hidden': true } as const;
  switch (severity) {
    case 'error':
      return <CircleAlert {...common} className="text-crimson" />;
    case 'warning':
      return <TriangleAlert {...common} className="text-amber" />;
    case 'info':
      return <Info {...common} className="text-cobalt" />;
    case 'pass':
      return <CircleCheck {...common} className="text-[color:var(--sg-green,#15803D)]" />;
  }
}

const SEVERITY_WORD: Record<ValidationSeverity, string> = {
  error: 'Error',
  warning: 'Warning',
  info: 'Note',
  pass: 'Pass',
};

function summarize(issues: ValidationIssue[]): string {
  const errors = issues.filter((i) => i.severity === 'error').length;
  const warnings = issues.filter((i) => i.severity === 'warning').length;
  if (!errors && !warnings) return issues.length ? 'This wire passes its interface checks' : 'No checks flag this wire';
  const parts: string[] = [];
  if (errors) parts.push(`${errors} error${errors === 1 ? '' : 's'}`);
  if (warnings) parts.push(`${warnings} warning${warnings === 1 ? '' : 's'}`);
  return `${parts.join(' and ')} on this wire`;
}

export interface WireInspectorPopoverProps {
  edge: BuildEdge;
  fromNode?: BuildNode;
  toNode?: BuildNode;
  catalogMap: Record<string, ComponentSpec>;
  /** Every validation issue that references this wire. */
  issues: ValidationIssue[];
  onChangeType: (type: ConnectionType) => void;
  onApplySuggestion: (suggestion: BridgeSuggestion) => void;
  onDeleteEdge: (edgeId: string) => void;
  onInspectComponent: (componentId: string) => void;
  onClose: () => void;
  className?: string;
}

export function WireInspectorPopover({
  edge,
  fromNode,
  toNode,
  catalogMap,
  issues,
  onChangeType,
  onApplySuggestion,
  onDeleteEdge,
  onInspectComponent,
  onClose,
  className,
}: WireInspectorPopoverProps) {
  const sorted = [...issues].sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
  const hasError = sorted.some((i) => i.severity === 'error');
  const hasWarning = sorted.some((i) => i.severity === 'warning');

  const endpoint = (node: BuildNode | undefined) => {
    const spec = node ? catalogMap[node.componentId] : undefined;
    const name = node?.label?.trim() || spec?.short_name || 'Unknown part';
    if (!node || !spec) return <span className="truncate">{name}</span>;
    return (
      <button
        type="button"
        onClick={() => onInspectComponent(node.componentId)}
        title={`Open specs for ${spec.name}`}
        className="min-w-0 truncate rounded-[3px] underline decoration-line-strong decoration-1 underline-offset-[3px] hover:decoration-ink"
      >
        {name}
      </button>
    );
  };

  return (
    <section
      role="dialog"
      aria-label="Wire inspector"
      data-canvas-overlay
      onPointerDown={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onDragStart={(e) => e.preventDefault()}
      className={clsx(
        'absolute bottom-3 left-1/2 z-40 flex max-h-[min(52%,320px)] w-[min(600px,calc(100%-24px))] -translate-x-1/2 flex-col rounded-[6px] border border-line-strong bg-surface text-ink shadow-[0_10px_30px_-8px_rgb(20_24_31/0.28),0_2px_6px_rgb(20_24_31/0.08)] select-none',
        className,
      )}
    >
      <header className="flex items-start gap-3 border-b border-line px-3.5 pt-2.5 pb-2">
        <div className="min-w-0 flex-1">
          <h3 className="flex min-w-0 items-center gap-1.5 text-[13.5px] leading-5 font-semibold">
            {endpoint(fromNode)}
            <ArrowRight size={14} strokeWidth={2} className="shrink-0 text-muted" aria-label="to" />
            {endpoint(toNode)}
          </h3>
          <p
            className={clsx(
              'mt-0.5 text-[12px] leading-4',
              hasError ? 'text-crimson' : hasWarning ? 'text-amber' : 'text-muted',
            )}
          >
            {summarize(sorted)}
          </p>
        </div>
        <div className="-mr-1 flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={() => onDeleteEdge(edge.id)}
            title="Delete this wire (Delete key)"
            className="inline-flex h-7 items-center gap-1.5 rounded-[5px] border border-crimson/40 bg-crimson-soft px-2 text-[12px] font-semibold text-crimson hover:border-crimson hover:bg-crimson hover:text-on-accent"
          >
            <Trash2 size={13} aria-hidden />
            Delete wire
          </button>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close wire inspector"
            title="Close (Esc)"
            className="flex size-7 items-center justify-center rounded-[4px] text-muted hover:bg-surface-2 hover:text-ink"
          >
            <X size={15} aria-hidden />
          </button>
        </div>
      </header>

      <div className="flex items-center gap-2.5 overflow-x-auto border-b border-line px-3.5 py-2">
        <span className="shrink-0 text-[12px] text-muted">Wire type</span>
        <ConnectionTypePicker label="Wire type" value={edge.type} onChange={onChangeType} />
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        {sorted.length === 0 ? (
          <p className="px-3.5 py-3 text-[12.5px] leading-relaxed text-ink-2">
            Nothing in the current checks refers to this wire. Change the wire type above if it carries something
            else, and the checks rerun straight away.
          </p>
        ) : (
          <ul className="divide-y divide-line">
            {sorted.map((issue) => (
              <li key={issue.id} className="flex gap-2.5 px-3.5 py-2.5">
                <span className="mt-[2px] shrink-0">
                  <SeverityIcon severity={issue.severity} />
                </span>
                <div className="min-w-0 flex-1">
                  <p className="text-[13px] leading-snug font-semibold text-ink">
                    <span className="sr-only">{SEVERITY_WORD[issue.severity]}: </span>
                    <ValueText text={issue.title} />
                  </p>
                  <p className="mt-0.5 text-[11.5px] text-muted">{DOMAIN_LABEL[issue.domain] ?? issue.domain}</p>
                  {issue.summary && (
                    <p className="mt-1.5 text-[12.5px] leading-relaxed text-ink-2">
                      <ValueText text={issue.summary} />
                    </p>
                  )}
                  {issue.formula && (
                    <pre className="mt-2 overflow-x-auto rounded-[4px] border border-line bg-surface-2 px-2.5 py-1.5 font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap text-ink select-text">
                      {issue.formula}
                    </pre>
                  )}
                  {issue.explanation && issue.explanation !== issue.summary && (
                    <p className="mt-2 text-[12.5px] leading-relaxed text-ink-2">
                      <ValueText text={issue.explanation} />
                    </p>
                  )}
                  {issue.suggestions.length > 0 && (
                    <ul className="mt-2.5 flex flex-col gap-2">
                      {issue.suggestions.map((suggestion, i) => (
                        <li key={`${suggestion.bridgeComponentId}-${suggestion.actionType}-${i}`} className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
                          <button
                            type="button"
                            onClick={() => onApplySuggestion(suggestion)}
                            className="inline-flex h-7 shrink-0 items-center gap-1 rounded-[5px] bg-teal px-2.5 text-[12px] font-semibold text-on-accent hover:brightness-110 active:brightness-95"
                          >
                            <SuggestionIcon suggestion={suggestion} size={13} strokeWidth={2.5} />
                            <ValueText text={suggestionActionLabel(suggestion, catalogMap, 34)} />
                          </button>
                          {suggestion.reason && (
                            <span className="min-w-[12ch] flex-1 text-[12px] leading-snug text-muted">
                              <ValueText text={suggestion.reason} />
                            </span>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>

      <footer className="flex items-center justify-between gap-3 border-t border-line px-3.5 py-2">
        <span className="truncate text-[12px] text-muted">{edge.label ?? `${CONNECTION_LABELS[edge.type]} wire`}</span>
        <button
          type="button"
          onClick={() => onDeleteEdge(edge.id)}
          className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-[5px] px-2 text-[12px] font-semibold text-crimson hover:bg-crimson-soft"
        >
          <Trash2 size={13} aria-hidden />
          Delete wire
        </button>
      </footer>
    </section>
  );
}

export default WireInspectorPopover;
