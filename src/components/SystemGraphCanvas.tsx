'use client';

import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type {
  CSSProperties,
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent,
  ReactNode,
} from 'react';
import clsx from 'clsx';
import {
  Cable,
  CircleAlert,
  FileText,
  Maximize,
  Minus,
  Plus,
  SlidersHorizontal,
  Trash2,
  TriangleAlert,
  Workflow,
  X,
} from 'lucide-react';
import type {
  BridgeSuggestion,
  BuildEdge,
  BuildNode,
  BuildProject,
  ComponentCategory,
  ComponentSpec,
  ConnectionType,
  PowerNodeMetrics,
  ValidationDomain,
  ValidationIssue,
  ValidationReport,
} from '@/types/schema';
import {
  COLUMN_X,
  CONNECTION_LABELS,
  CONNECTION_TONE,
  CONNECTION_TYPES,
  LAYOUT_TOP,
  NODE_HEIGHT,
  NODE_WIDTH,
  ROW_PITCH,
  computeAutoLayout,
  cubicBetween,
  inferBestConnectionType,
  isPlausibleConnection,
  placeEdgeLabels,
  portPoint,
  routeEdges,
  snapToGrid,
  type Point,
  type PortSide,
} from '@/lib/graphLayout';
import {
  ConnectionTypePicker,
  TONE_COLOR,
  TONE_TEXT,
  ValueText,
  WireInspectorPopover,
  SuggestionIcon,
  suggestionActionLabel,
  type WireTone,
  type WireTypeChoice,
} from '@/components/WireInspectorPopover';
import { NodeConfiguratorPopover, type NodeConfigPatch } from '@/components/NodeConfiguratorPopover';

// ---------------------------------------------------------------------------
// Props contract
// ---------------------------------------------------------------------------

export interface SystemGraphCanvasProps {
  project: BuildProject;
  catalogMap: Record<string, ComponentSpec>;
  report: ValidationReport;
  selectedNodeId: string | null;
  selectedEdgeId: string | null;
  highlightedNodeIds?: string[];
  /** Change this number to make the canvas re-fit the build (e.g. after a fix re-flows the layout). */
  fitSignal?: number;
  onSelectNode: (instanceId: string | null) => void;
  onSelectEdge: (edgeId: string | null) => void;
  onMoveNode: (instanceId: string, pos: { x: number; y: number }) => void;
  onAddEdge: (fromInstanceId: string, toInstanceId: string, type: ConnectionType) => void;
  onDeleteEdge: (edgeId: string) => void;
  /** Atomically changes a wire's type (one undo step); merges into an identical existing wire. */
  onUpdateEdgeType: (edgeId: string, type: ConnectionType) => void;
  onDeleteNode: (instanceId: string) => void;
  onUpdateNodeConfig: (instanceId: string, patch: NodeConfigPatch) => void;
  onApplySuggestion: (suggestion: BridgeSuggestion) => void;
  onInspectComponent: (componentId: string) => void;
  onAutoLayout: () => void;
  onOpenQuickLink: () => void;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const MIN_ZOOM = 0.25;
/** A port press that travels less than this is a click (sticky click-to-wire); more is a drag-to-connect. */
const WIRE_DRAG_THRESHOLD = 6;
const MAX_ZOOM = 1.5;
const GREEN = 'var(--sg-green, #15803D)';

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

/** Left accent strip: the electrical domain a part lives in, matching the trace colours. */
const CATEGORY_ACCENT: Record<ComponentCategory, string> = {
  power_source: TONE_COLOR.amber,
  regulator: TONE_COLOR.amber,
  driver: TONE_COLOR.teal,
  actuator: TONE_COLOR.teal,
  input: TONE_COLOR.teal,
  sensor: TONE_COLOR.cobalt,
  display: TONE_COLOR.cobalt,
  mcu: 'var(--pb-ink, #131920)',
  bridge: 'var(--pb-ink-2, #3a4250)',
  passive: 'var(--pb-line-strong, #b4bdca)',
  mechanical: 'var(--pb-line-strong, #b4bdca)',
};

/** Short fault names for the on-wire chip when the engine's title is a full sentence. */
const DOMAIN_SHORT: Record<ValidationDomain, string> = {
  voltage: 'Voltage mismatch',
  power_budget: 'Over budget',
  design_margin: 'Thin margin',
  logic_level: 'Logic level mismatch',
  gpio_drive: 'GPIO overload',
  inductive_load: 'No flyback diode',
  common_ground: 'Ground check',
  protocol_bus: 'Bus conflict',
  pin_allocation: 'Out of pins',
  connector_polarity: 'Connector mismatch',
  mechanical: 'Fit problem',
  software: 'SDK gap',
};

const VALUE_DOMAINS = new Set<ValidationDomain>(['voltage', 'power_budget', 'design_margin', 'logic_level']);
const FIRST_VALUE = /(?<![A-Za-z0-9.])\d+(?:\.\d+)?\s?(?:mAh|mA|mV|V|A|W|%)(?![A-Za-z0-9])/;

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

function trimNum(value: number, digits = 2): string {
  return String(+value.toFixed(digits));
}

function fmtVolts(v: number): string {
  return `${trimNum(v)}V`;
}

function fmtRange(min: number, max: number): string {
  return min === max ? fmtVolts(min) : `${trimNum(min)}–${trimNum(max)}V`;
}

function fmtCurrent(ma: number): string {
  return ma >= 1000 ? `${trimNum(ma / 1000)}A` : `${trimNum(ma, ma < 10 ? 1 : 0)}mA`;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** Pointer capture keeps a drag alive outside the element; it is best-effort (throws for inactive pointers). */
function capturePointer(el: Element, pointerId: number) {
  try {
    el.setPointerCapture(pointerId);
  } catch {
    /* the drag still works while the pointer stays over the element */
  }
}

function sameAddress(a: string | undefined, b: string | undefined): boolean {
  return !!a && !!b && a.toLowerCase() === b.toLowerCase();
}

// ---------------------------------------------------------------------------
// Node content
// ---------------------------------------------------------------------------

/** Every I2C address a part can be strapped to: its default plus the alternates, in catalog order. */
function selectableAddresses(spec: ComponentSpec | undefined): string[] {
  const i2c = spec?.signal?.i2c;
  if (!i2c) return [];
  const out: string[] = [];
  for (const address of [...(i2c.default_addresses ?? []), ...(i2c.configurable_addresses ?? [])]) {
    if (!out.some((a) => sameAddress(a, address))) out.push(address);
  }
  return out;
}

const PILL_BUDGET_PX = 196;

/** Key electrical values for a part, most important first, trimmed to one row. */
function buildPills(spec: ComponentSpec | undefined, node: BuildNode, hasAddressControl: boolean): string[] {
  if (!spec) return [];
  const all: string[] = [];
  const { power_out: out, power_in: inp, signal: sig, mechanical: mech } = spec;
  const supply = spec.category === 'power_source' || spec.category === 'regulator';

  if (supply && out) {
    if (out.adjustable) {
      if (inp) all.push(`${fmtRange(inp.min_v, inp.max_v)} in`);
    } else {
      all.push(spec.category === 'regulator' ? `${fmtVolts(out.nominal_v)} out` : fmtRange(out.min_v, out.max_v));
    }
    all.push(out.capacity_mah ? `${out.capacity_mah}mAh` : `${fmtCurrent(out.max_current_ma)} max`);
  } else if (inp) {
    if (node.configured_load_ma !== undefined) {
      const mode = node.configured_mode && node.configured_mode !== 'Custom' ? `${node.configured_mode} ` : '';
      all.push(`${mode}${fmtCurrent(node.configured_load_ma)}`);
    } else {
      all.push(
        spec.category === 'mcu' && inp.min_v !== inp.max_v
          ? `${fmtRange(inp.min_v, inp.max_v)} in`
          : `${fmtVolts(inp.nominal_v)} · ${fmtCurrent(inp.typical_current_ma)}`,
      );
    }
  }
  if (spec.driver) {
    all.push(`${fmtVolts(spec.driver.max_load_v)} · ${fmtCurrent(spec.driver.max_load_current_ma)} max`);
  }
  if (sig?.logic_level_v) all.push(`${fmtVolts(sig.logic_level_v)} logic`);
  if (sig?.i2c && sig.i2c.role !== 'master' && !hasAddressControl) {
    const address = node.configured_i2c_address ?? sig.i2c.default_addresses?.[0];
    if (address) all.push(`I2C ${address}`);
  }
  if (mech.outer_diameter_mm) all.push(`${trimNum(mech.outer_diameter_mm)}mm OD`);
  if (mech.inner_diameter_mm) all.push(`${trimNum(mech.inner_diameter_mm)}mm ID`);
  if (spec.category === 'mechanical' && mech.pin_pitch_mm) all.push(`${trimNum(mech.pin_pitch_mm)}mm pitch`);

  const fit: string[] = [];
  let used = 0;
  for (const pill of all) {
    const width = pill.length * 6.4 + 14 + (fit.length ? 4 : 0);
    if (used + width > PILL_BUDGET_PX || fit.length === 3) continue;
    fit.push(pill);
    used += width;
  }
  return fit;
}

/** Output voltages a stepper walks through: half-volt steps plus the common logic rails. */
function voltageLadder(min: number, max: number): number[] {
  const round = (v: number) => Math.round(v * 100) / 100;
  const step = max - min > 12 ? 1 : 0.5;
  const values = new Set<number>([round(min), round(max)]);
  for (let v = Math.ceil(min / step) * step; v <= max + 1e-9; v += step) values.add(round(v));
  for (const rail of [1.8, 3.3]) if (rail > min && rail < max) values.add(rail);
  return [...values].sort((a, b) => a - b);
}

interface NodeStatus {
  level: 'error' | 'warning' | 'pass';
  count: number;
}

type WiringRole = 'source' | 'likely' | 'unlikely' | null;

interface StepperProps {
  label: string;
  value: string;
  onPrev?: () => void;
  onNext?: () => void;
}

function Stepper({ label, value, onPrev, onNext }: StepperProps) {
  const button =
    'flex size-[22px] items-center justify-center text-ink-2 hover:bg-surface-2 hover:text-ink disabled:cursor-not-allowed disabled:text-line-strong disabled:hover:bg-transparent';
  return (
    <div
      data-nodrag
      role="group"
      aria-label={label}
      className="inline-flex h-6 cursor-default items-center overflow-hidden rounded-[4px] border border-line bg-surface"
    >
      <button type="button" aria-label={`Lower ${label.toLowerCase()}`} disabled={!onPrev} onClick={onPrev} className={button}>
        <Minus size={12} strokeWidth={2.25} aria-hidden />
      </button>
      <span aria-live="polite" className="min-w-[46px] border-x border-line px-1.5 text-center font-mono text-[11.5px] leading-[22px] font-medium text-ink">
        {value}
      </span>
      <button type="button" aria-label={`Raise ${label.toLowerCase()}`} disabled={!onNext} onClick={onNext} className={button}>
        <Plus size={12} strokeWidth={2.25} aria-hidden />
      </button>
    </div>
  );
}

interface GraphNodeProps {
  node: BuildNode;
  spec: ComponentSpec | undefined;
  pos: Point;
  status: NodeStatus;
  selected: boolean;
  highlighted: boolean;
  dragging: boolean;
  wiringRole: WiringRole;
  wiringActive: boolean;
  configuring: boolean;
  activePort: 'left' | 'right' | null;
  onPointerDown: (e: ReactPointerEvent<HTMLDivElement>) => void;
  onPointerMove: (e: ReactPointerEvent<HTMLDivElement>) => void;
  onPointerUp: (e: ReactPointerEvent<HTMLDivElement>) => void;
  onPointerCancel: () => void;
  onKeyDown: (e: ReactKeyboardEvent<HTMLDivElement>) => void;
  onPortPointerDown: (e: ReactPointerEvent<HTMLButtonElement>, side: 'left' | 'right') => void;
  onPortKeyDown: (e: ReactKeyboardEvent<HTMLButtonElement>, side: 'left' | 'right') => void;
  onInspect: () => void;
  onConfigure: () => void;
  onDelete: () => void;
  onUpdateConfig: (patch: NodeConfigPatch) => void;
}

function GraphNode({
  node,
  spec,
  pos,
  status,
  selected,
  highlighted,
  dragging,
  wiringRole,
  wiringActive,
  configuring,
  activePort,
  onPointerDown,
  onPointerMove,
  onPointerUp,
  onPointerCancel,
  onKeyDown,
  onPortPointerDown,
  onPortKeyDown,
  onInspect,
  onConfigure,
  onDelete,
  onUpdateConfig,
}: GraphNodeProps) {
  const name = node.label?.trim() || spec?.short_name || 'Unknown part';
  const customLabel = !!node.label?.trim() && node.label.trim() !== spec?.short_name;
  const subtitle = spec ? (customLabel ? spec.short_name : spec.manufacturer) : node.componentId;

  // Adjustable regulator: output voltage stepper.
  const out = spec?.power_out;
  // Pass-through switch boards carry their input voltage, so they get no stepper.
  const ladder = out?.adjustable && out.topology !== 'switch'
    ? voltageLadder(out.adjustable_min_v ?? out.min_v, out.adjustable_max_v ?? out.max_v)
    : null;
  const currentV = node.configured_v_out ?? out?.nominal_v ?? 0;
  const lowerV = ladder ? [...ladder].reverse().find((v) => v < currentV - 1e-6) : undefined;
  const higherV = ladder?.find((v) => v > currentV + 1e-6);

  // Configurable I2C part: address toggle.
  const i2c = spec?.signal?.i2c;
  const addressOptions = selectableAddresses(spec);
  const addresses = !ladder && addressOptions.length > 1 ? addressOptions : null;
  const currentAddress = node.configured_i2c_address ?? i2c?.default_addresses?.[0] ?? addresses?.[0];
  const addressIndex = addresses ? Math.max(0, addresses.findIndex((a) => sameAddress(a, currentAddress))) : 0;

  const pills = buildPills(spec, node, !!addresses);

  const statusColor = status.level === 'error' ? TONE_COLOR.crimson : status.level === 'warning' ? TONE_COLOR.amber : GREEN;
  const statusLabel =
    status.level === 'pass'
      ? 'Passes all checks'
      : `${status.count} ${status.level}${status.count === 1 ? '' : 's'}`;

  const port = (side: 'left' | 'right') => (
    <button
      type="button"
      data-nodrag
      aria-label={side === 'left' ? `Start a wire into ${name}` : `Start a wire from ${name}`}
      title={side === 'left' ? 'Input port: click or drag to wire into this part' : 'Output port: click or drag to wire from this part'}
      draggable={false}
      onDragStart={(e) => e.preventDefault()}
      onPointerDown={(e) => onPortPointerDown(e, side)}
      onKeyDown={(e) => onPortKeyDown(e, side)}
      className={clsx(
        'group/port absolute top-1/2 flex size-6 -translate-y-1/2 cursor-crosshair items-center justify-center rounded-full',
        side === 'left' ? 'left-0 -translate-x-1/2' : 'right-0 translate-x-1/2',
      )}
    >
      <span
        className={clsx(
          'size-[11px] rounded-full border-[1.5px] transition-transform duration-100 group-hover/port:scale-125',
          activePort === side
            ? 'scale-125 border-cobalt bg-cobalt'
            : 'border-line-strong bg-surface group-hover:border-ink-2 group-hover/port:border-cobalt',
        )}
      />
    </button>
  );

  return (
    <div
      role="group"
      tabIndex={0}
      aria-label={`${name}. ${spec ? CATEGORY_LABEL[spec.category] : 'Unknown part'}. ${statusLabel}`}
      aria-current={selected ? 'true' : undefined}
      data-node-id={node.instanceId}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel}
      onLostPointerCapture={onPointerCancel}
      onDragStart={(e) => e.preventDefault()}
      onKeyDown={onKeyDown}
      onDoubleClick={(e) => {
        if (!(e.target as HTMLElement).closest('[data-nodrag]')) onInspect();
      }}
      className={clsx(
        'group absolute top-0 left-0 rounded-[6px] border bg-surface transition-[border-color,box-shadow,opacity] duration-150',
        dragging ? 'z-30 cursor-grabbing shadow-[0_12px_26px_-10px_rgb(20_24_31/0.4)]' : selected ? 'z-[15]' : 'z-10',
        !dragging && (wiringActive ? 'cursor-crosshair' : 'cursor-grab'),
        selected
          ? 'border-ink shadow-[0_0_0_1px_var(--pb-ink),0_6px_18px_-8px_rgb(20_24_31/0.3)]'
          : status.level === 'error'
            ? 'border-crimson/55 shadow-bench'
            : 'border-line shadow-bench hover:border-line-strong',
        highlighted && !selected && (wiringActive ? 'ring-2 ring-teal' : 'ring-2 ring-cobalt/70 ring-offset-2 ring-offset-bg'),
        wiringRole === 'source' && 'ring-2 ring-cobalt',
        wiringRole === 'likely' && !highlighted && 'ring-1 ring-teal/70',
        wiringRole === 'unlikely' && 'opacity-60 hover:opacity-100',
      )}
      style={{ width: NODE_WIDTH, height: NODE_HEIGHT, transform: `translate(${pos.x}px, ${pos.y}px)`, touchAction: 'none' }}
    >
      <span
        aria-hidden
        className="absolute -top-px -bottom-px -left-px w-[3px] rounded-l-[6px]"
        style={{ background: spec ? CATEGORY_ACCENT[spec.category] : TONE_COLOR.crimson }}
      />

      <div className="flex h-full flex-col py-2 pr-3 pl-3.5">
        <div className="flex items-start gap-2">
          <p className="min-w-0 flex-1 truncate text-[13px] leading-[18px] font-semibold text-ink" title={spec?.name ?? name}>
            {name}
          </p>
          <span className="mt-1 flex shrink-0 items-center gap-1" title={statusLabel}>
            {status.level !== 'pass' && (
              <span className="text-[10.5px] leading-none font-semibold tabular-nums" style={{ color: statusColor }}>
                {status.count}
              </span>
            )}
            <span
              aria-hidden
              className="size-[9px] rounded-full"
              style={{ background: statusColor, boxShadow: `0 0 0 3px color-mix(in srgb, ${statusColor} 16%, transparent)` }}
            />
            <span className="sr-only">{statusLabel}</span>
          </span>
        </div>
        <p className="truncate text-[11px] leading-[15px] text-muted">{subtitle}</p>

        <div className="mt-1.5 flex h-5 items-center gap-1 overflow-hidden">
          {pills.map((pill) => (
            <span
              key={pill}
              className="shrink-0 rounded-[3px] border border-line bg-surface-2 px-1.5 font-mono text-[10.5px] leading-[18px] text-ink-2"
            >
              {pill}
            </span>
          ))}
        </div>

        <div className="mt-auto flex h-6 items-center gap-2">
          {ladder ? (
            <Stepper
              label="Output voltage"
              value={`${currentV.toFixed(1)}V`}
              onPrev={lowerV !== undefined ? () => onUpdateConfig({ configured_v_out: lowerV }) : undefined}
              onNext={higherV !== undefined ? () => onUpdateConfig({ configured_v_out: higherV }) : undefined}
            />
          ) : addresses && addresses.length <= 2 ? (
            <div
              data-nodrag
              role="radiogroup"
              aria-label="I2C address"
              className="inline-flex h-6 cursor-default items-center gap-0.5 rounded-[4px] border border-line bg-surface p-[2px]"
            >
              {addresses.map((address) => {
                const active = sameAddress(address, currentAddress);
                return (
                  <button
                    key={address}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    onClick={() => !active && onUpdateConfig({ configured_i2c_address: address })}
                    className={clsx(
                      'h-[18px] rounded-[2px] px-1.5 font-mono text-[11px] leading-[18px]',
                      active ? 'bg-cobalt font-medium text-on-accent' : 'text-ink-2 hover:bg-surface-2 hover:text-ink',
                    )}
                  >
                    {address}
                  </button>
                );
              })}
            </div>
          ) : addresses ? (
            <Stepper
              label="I2C address"
              value={currentAddress ?? addresses[0]}
              onPrev={() =>
                onUpdateConfig({ configured_i2c_address: addresses[(addressIndex - 1 + addresses.length) % addresses.length] })
              }
              onNext={() => onUpdateConfig({ configured_i2c_address: addresses[(addressIndex + 1) % addresses.length] })}
            />
          ) : (
            <span className="truncate text-[11px] text-muted">{spec ? CATEGORY_LABEL[spec.category] : 'Not in catalog'}</span>
          )}

          <div
            className={clsx(
              'ml-auto flex shrink-0 items-center gap-0.5 transition-opacity duration-100',
              selected || configuring ? 'opacity-100' : 'opacity-0 group-focus-within:opacity-100 group-hover:opacity-100',
            )}
          >
            {spec && (
              <button
                type="button"
                data-nodrag
                onClick={onConfigure}
                aria-pressed={configuring}
                title="Configure label, voltage, load mode, I2C address"
                className={clsx(
                  'inline-flex h-6 min-w-6 items-center justify-center gap-1 rounded-[4px] px-1.5 text-[11.5px] font-medium',
                  configuring ? 'bg-cobalt-soft text-cobalt' : 'text-ink-2 hover:bg-surface-2 hover:text-ink',
                )}
              >
                <SlidersHorizontal size={12} aria-hidden />
                {/* Inline steppers already fill the row; keep the button icon-only beside them. */}
                <span className={clsx((ladder || addresses) && 'sr-only')}>Configure</span>
              </button>
            )}
            {spec && (
              <button
                type="button"
                data-nodrag
                onClick={onInspect}
                aria-label={`Open the spec sheet for ${name}`}
                title="Open the spec sheet"
                className="flex size-6 items-center justify-center rounded-[4px] text-ink-2 hover:bg-surface-2 hover:text-ink"
              >
                <FileText size={12} aria-hidden />
              </button>
            )}
            <button
              type="button"
              data-nodrag
              onClick={onDelete}
              aria-label={`Remove ${name}`}
              title="Remove from build"
              className="flex size-6 items-center justify-center rounded-[4px] text-muted hover:bg-crimson-soft hover:text-crimson"
            >
              <Trash2 size={13} aria-hidden />
            </button>
          </div>
        </div>
      </div>

      {port('left')}
      {port('right')}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Wire visuals
// ---------------------------------------------------------------------------

interface EdgeVisual {
  edge: BuildEdge;
  severity: 'error' | 'warning' | null;
  issue: ValidationIssue | null;
  suggestion: BridgeSuggestion | null;
  tone: WireTone;
  typeLabel: string;
  compactLabel: string;
  /** Electrical values for a clean wire, e.g. "8.0V · 80mA". */
  detail: string;
  faultLabel: string;
  actionLabel: string | null;
  w: number;
  h: number;
  compactW: number;
}

function shortFaultLabel(issue: ValidationIssue): string {
  const title = issue.title.trim();
  const colon = title.indexOf(':');
  if (colon > 2 && colon <= 22) {
    const head = title.slice(0, colon);
    const value = VALUE_DOMAINS.has(issue.domain) ? title.slice(colon).match(FIRST_VALUE)?.[0] : undefined;
    return value ? `${head} ${value}` : head;
  }
  return title.length <= 26 ? title : DOMAIN_SHORT[issue.domain] ?? 'Check failed';
}

function wireDetail(
  edge: BuildEdge,
  from: { node: BuildNode; spec?: ComponentSpec } | undefined,
  to: { node: BuildNode; spec?: ComponentSpec } | undefined,
  metrics: Map<string, PowerNodeMetrics>,
): string {
  if (!from || !to) return '';
  if (edge.type === 'power') {
    const volts =
      metrics.get(edge.fromInstanceId)?.railVoltageV ?? from.node.configured_v_out ?? from.spec?.power_out?.nominal_v;
    const toMetrics = metrics.get(edge.toInstanceId);
    const current = toMetrics?.inputDrawNominalMa ?? to.spec?.power_in?.typical_current_ma;
    const parts: string[] = [];
    if (volts !== undefined && volts > 0) parts.push(`${volts.toFixed(1)}V`);
    if (current !== undefined && current > 0) parts.push(fmtCurrent(current));
    return parts.join(' · ');
  }
  if (edge.type === 'mechanical') return '';
  if (edge.type === 'i2c') {
    for (const end of [to, from]) {
      const i2c = end.spec?.signal?.i2c;
      if (i2c && i2c.role === 'slave') {
        const address = end.node.configured_i2c_address ?? i2c.default_addresses?.[0];
        if (address) return address;
      }
    }
  }
  const controller = from.spec?.category === 'mcu' ? from : to.spec?.category === 'mcu' ? to : from;
  const logic = controller.spec?.signal?.logic_level_v;
  return logic ? fmtVolts(logic) : '';
}

function buildEdgeVisual(
  edge: BuildEdge,
  issues: ValidationIssue[],
  nodeInfo: (id: string) => { node: BuildNode; spec?: ComponentSpec } | undefined,
  catalogMap: Record<string, ComponentSpec>,
  metrics: Map<string, PowerNodeMetrics>,
): EdgeVisual {
  const fixFor = (issue: ValidationIssue) =>
    issue.suggestions.find((s) => s.targetEdgeId === edge.id) ?? issue.suggestions.find((s) => !s.targetEdgeId) ?? null;

  const faults = issues
    .filter((i) => i.severity === 'error' || i.severity === 'warning')
    .sort(
      (a, b) =>
        Number(b.severity === 'error') - Number(a.severity === 'error') || Number(!!fixFor(b)) - Number(!!fixFor(a)),
    );
  const issue = faults[0] ?? null;
  const severity = issue ? (issue.severity === 'error' ? 'error' : 'warning') : null;
  const suggestion = issue ? fixFor(issue) : null;

  const typeLabel = CONNECTION_LABELS[edge.type];
  const compactLabel = edge.type === 'mechanical' ? 'Fit' : typeLabel;
  const detail = wireDetail(edge, nodeInfo(edge.fromInstanceId), nodeInfo(edge.toInstanceId), metrics);
  const faultLabel = issue ? shortFaultLabel(issue) : '';
  const actionLabel = suggestion ? suggestionActionLabel(suggestion, catalogMap, 22) : null;

  const tone: WireTone = severity === 'error' ? 'crimson' : severity === 'warning' ? 'amber' : CONNECTION_TONE[edge.type];

  // Estimated sizes, only used to keep labels clear of nodes and each other.
  const w = issue
    ? 32 + faultLabel.length * 6.4 + (actionLabel ? 32 + actionLabel.length * 6.4 : 0)
    : 16 + typeLabel.length * 6.3 + (detail ? 5 + detail.length * 6.5 : 0);
  const compactW = issue ? 26 + (actionLabel ? 26 : 0) : 16 + compactLabel.length * 6.3;

  return {
    edge,
    severity,
    issue,
    suggestion,
    tone,
    typeLabel,
    compactLabel,
    detail,
    faultLabel,
    actionLabel,
    w,
    h: issue ? 24 : 20,
    compactW,
  };
}

interface EdgeChipProps {
  visual: EdgeVisual;
  x: number;
  y: number;
  compact: boolean;
  selected: boolean;
  muted: boolean;
  onSelect: () => void;
  onApply: (suggestion: BridgeSuggestion) => void;
  onDelete: () => void;
  onContextMenu: (e: ReactMouseEvent<HTMLElement>) => void;
}

/**
 * The label that rides on every wire: quiet values on a clean wire, a fault and its one-click fix on a bad one.
 * Hovering or selecting it reveals a crimson × that deletes the wire in one click; right-click opens the wire menu.
 */
function EdgeChip({ visual, x, y, compact, selected, muted, onSelect, onApply, onDelete, onContextMenu }: EdgeChipProps) {
  const { edge, issue, severity, suggestion, actionLabel } = visual;
  const stop = (e: ReactPointerEvent) => e.stopPropagation();
  const collapsed = compact && !selected;
  // Collapsed chips show their text on hover or keyboard focus.
  const reveal = collapsed ? 'hidden group-focus-within/chip:inline group-hover/chip:inline' : undefined;

  const deleteButton = (
    <button
      type="button"
      draggable={false}
      onPointerDown={stop}
      onClick={(e) => {
        e.stopPropagation();
        onDelete();
      }}
      aria-label={`Delete ${visual.typeLabel} wire`}
      title="Delete wire (Delete key)"
      className={clsx(
        'absolute -top-[9px] -right-[9px] z-[1] size-[18px] items-center justify-center rounded-full border border-crimson bg-surface text-crimson shadow-[0_1px_3px_rgb(20_24_31/0.25)] hover:bg-crimson hover:text-on-accent focus-visible:flex',
        selected ? 'flex' : 'hidden group-focus-within/chip:flex group-hover/chip:flex',
      )}
    >
      <X size={11} strokeWidth={3} aria-hidden />
    </button>
  );

  const wrapper = (children: ReactNode, extra?: string) => (
    <div
      data-edge-chip={edge.id}
      onPointerDown={stop}
      onDoubleClick={(e) => e.stopPropagation()}
      onContextMenu={onContextMenu}
      onDragStart={(e) => e.preventDefault()}
      style={{ left: x, top: y }}
      className={clsx(
        'group/chip absolute top-0 left-0 flex -translate-x-1/2 -translate-y-1/2 items-stretch whitespace-nowrap transition-opacity',
        muted ? 'z-20 opacity-35 hover:opacity-100' : selected ? 'z-[26]' : 'z-20 focus-within:z-[27] hover:z-[27]',
        extra,
      )}
    >
      {children}
      {deleteButton}
    </div>
  );

  if (!issue || !severity) {
    const title = [edge.label, `${visual.typeLabel} wire`, visual.detail].filter(Boolean).join(' · ');
    return wrapper(
      <button
        type="button"
        draggable={false}
        onClick={onSelect}
        title={`${title}. Click to edit, right-click for options`}
        aria-label={`${title}. Open wire inspector`}
        aria-pressed={selected}
        className={clsx(
          'inline-flex h-5 items-center gap-1 rounded-[4px] border bg-surface px-1.5 text-[10.5px] leading-none',
          selected ? 'border-ink shadow-[0_0_0_1px_var(--pb-ink)]' : 'border-line hover:border-line-strong',
        )}
      >
        <span className={clsx('font-semibold', TONE_TEXT[visual.tone])}>{collapsed ? visual.compactLabel : visual.typeLabel}</span>
        {visual.detail && <span className={clsx('font-mono text-ink-2', reveal)}>{visual.detail}</span>}
      </button>,
    );
  }

  const Icon = severity === 'error' ? CircleAlert : TriangleAlert;
  return wrapper(
    <>
      <button
        type="button"
        draggable={false}
        onClick={onSelect}
        title={`${issue.title}. Open wire inspector for the full check`}
        aria-pressed={selected}
        className={clsx(
          'inline-flex h-6 items-center gap-1 px-1.5 text-[11px] font-semibold text-on-accent',
          severity === 'error' ? 'bg-crimson' : 'bg-amber',
          suggestion ? 'rounded-l-[5px]' : 'rounded-[5px]',
        )}
      >
        <Icon size={13} strokeWidth={2.4} aria-hidden />
        <span className={clsx('pr-0.5', reveal)}>
          <ValueText text={visual.faultLabel} />
        </span>
        <span className="sr-only">{collapsed ? issue.title : `(${severity})`}</span>
      </button>
      {suggestion && actionLabel && (
        <button
          type="button"
          draggable={false}
          onClick={() => onApply(suggestion)}
          title={suggestion.reason || actionLabel}
          aria-label={`${actionLabel}. ${suggestion.reason}`}
          className={clsx(
            'inline-flex h-6 items-center gap-0.5 rounded-r-[5px] border border-l-0 bg-surface px-1.5 text-[11px] font-semibold text-teal hover:bg-teal hover:text-on-accent',
            severity === 'error' ? 'border-crimson' : 'border-amber',
          )}
        >
          <SuggestionIcon suggestion={suggestion} size={13} strokeWidth={2.6} />
          <span className={clsx('pr-0.5', reveal)}>
            <ValueText text={actionLabel} />
          </span>
        </button>
      )}
    </>,
    clsx('rounded-[6px] shadow-[0_1px_3px_rgb(20_24_31/0.18)]', selected && 'outline-2 outline-offset-2 outline-ink'),
  );
}

// ---------------------------------------------------------------------------
// Canvas chrome
// ---------------------------------------------------------------------------

const TOOL_BUTTON =
  'inline-flex h-8 items-center gap-1.5 rounded-[6px] border px-2.5 text-[12.5px] font-medium shadow-bench transition-colors disabled:cursor-not-allowed disabled:opacity-50';
const TOOL_NEUTRAL = 'border-line bg-surface text-ink hover:border-line-strong hover:bg-surface-2';
const TOOL_PRIMARY = 'border-teal bg-teal text-on-accent hover:brightness-110';

function Overlay({ className, children }: { className?: string; children: ReactNode }) {
  return (
    <div data-canvas-overlay onPointerDown={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()} className={className}>
      {children}
    </div>
  );
}

function LegendItem({ tone, label, dashed }: { tone: WireTone; label: string; dashed?: boolean }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <svg width="18" height="6" aria-hidden>
        <line
          x1="1"
          y1="3"
          x2="17"
          y2="3"
          stroke={TONE_COLOR[tone]}
          strokeWidth="2"
          strokeLinecap="round"
          strokeDasharray={dashed ? '1 4.5' : undefined}
        />
      </svg>
      {label}
    </span>
  );
}

const GHOST_STAGES = ['Power source', 'Regulator or driver', 'Microcontroller', 'Sensors and loads'];

function EmptyBench({ onOpenQuickLink }: { onOpenQuickLink: () => void }) {
  return (
    <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-7 px-6">
      <ol aria-label="How a build reads from left to right" className="hidden items-center sm:flex">
        {GHOST_STAGES.map((stage, i) => (
          <li key={stage} className="flex items-center">
            {i > 0 && <span aria-hidden className="h-px w-7 border-t border-dashed border-line-strong lg:w-10" />}
            <span className="flex h-[58px] w-[128px] items-center justify-center rounded-[6px] border border-dashed border-line-strong bg-surface/60 px-3 text-center text-[12px] leading-tight text-muted lg:w-[148px]">
              {stage}
            </span>
          </li>
        ))}
      </ol>
      <div className="max-w-[440px] text-center">
        <h2 className="text-[17px] leading-snug font-semibold text-ink">
          Add components from the catalog or load a preset build to begin wiring
        </h2>
        <p className="mt-2 text-[13px] leading-relaxed text-ink-2">
          Parts land in signal-flow order, power on the left and loads on the right. Drag between the round ports to
          wire two parts, and every wire is checked as you go.
        </p>
        <div className="pointer-events-auto mt-4 flex justify-center">
          <Overlay>
            <button type="button" onClick={onOpenQuickLink} className={clsx(TOOL_BUTTON, TOOL_PRIMARY)}>
              <Cable size={14} aria-hidden />
              Link parts
            </button>
          </Overlay>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// SystemGraphCanvas
// ---------------------------------------------------------------------------

interface ViewState {
  x: number;
  y: number;
  k: number;
}

interface WiringState {
  nodeId: string;
  /** Right port: this part is the wire's source. Left port: it is the target. */
  side: 'left' | 'right';
  type: WireTypeChoice;
}

export function SystemGraphCanvas({
  project,
  catalogMap,
  report,
  selectedNodeId,
  selectedEdgeId,
  highlightedNodeIds,
  fitSignal = 0,
  onSelectNode,
  onSelectEdge,
  onMoveNode,
  onAddEdge,
  onDeleteEdge,
  onUpdateEdgeType,
  onDeleteNode,
  onUpdateNodeConfig,
  onApplySuggestion,
  onInspectComponent,
  onAutoLayout,
  onOpenQuickLink,
}: SystemGraphCanvasProps) {
  const { nodes, edges } = project;
  const rootRef = useRef<HTMLDivElement>(null);
  const markerPrefix = `pb-arrow-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;

  const [view, setView] = useState<ViewState>({ x: 0, y: 0, k: 1 });
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [drag, setDrag] = useState<{ id: string; x: number; y: number } | null>(null);
  const [panning, setPanning] = useState(false);
  const [wiring, setWiring] = useState<WiringState | null>(null);
  const [cursor, setCursor] = useState<Point | null>(null);
  const [hoverEdgeId, setHoverEdgeId] = useState<string | null>(null);
  const [fitRequest, setFitRequest] = useState(0);
  /** Right-click wire menu, in canvas (screen) coordinates. */
  const [wireMenu, setWireMenu] = useState<{ edgeId: string; x: number; y: number } | null>(null);
  /** Part whose configurator popover is open. */
  const [configNodeId, setConfigNodeId] = useState<string | null>(null);

  const dragRef = useRef<{
    id: string;
    pointerId: number;
    sx: number;
    sy: number;
    ox: number;
    oy: number;
    x: number;
    y: number;
    moved: boolean;
  } | null>(null);
  const panRef = useRef<{ pointerId: number; sx: number; sy: number; vx: number; vy: number; moved: boolean } | null>(null);
  /** Port press in progress: becomes a drag-to-connect once it moves past WIRE_DRAG_THRESHOLD. */
  const wireDragRef = useRef<{ pointerId: number; sx: number; sy: number; moved: boolean } | null>(null);

  // ---- Geometry ----------------------------------------------------------
  const nodeById = useMemo(() => new Map(nodes.map((n) => [n.instanceId, n])), [nodes]);

  const fallbackLayout = useMemo(
    () => (nodes.every((n) => n.position) ? {} : computeAutoLayout(nodes, edges, catalogMap)),
    [nodes, edges, catalogMap],
  );

  const positions = useMemo(() => {
    const out: Record<string, Point> = {};
    const taken: Point[] = [];
    for (const n of nodes) if (n.position) taken.push(n.position);
    for (const n of nodes) {
      if (n.position) {
        out[n.instanceId] = n.position;
        continue;
      }
      // A node without a saved position takes its auto-layout slot, nudged down past anything already there.
      let p = fallbackLayout[n.instanceId] ?? { x: COLUMN_X[0], y: LAYOUT_TOP };
      for (let guard = 0; guard < 40; guard++) {
        const clash = taken.some((t) => Math.abs(t.x - p.x) < NODE_WIDTH && Math.abs(t.y - p.y) < NODE_HEIGHT);
        if (!clash) break;
        p = { x: p.x, y: p.y + ROW_PITCH };
      }
      taken.push(p);
      out[n.instanceId] = p;
    }
    if (drag && out[drag.id]) out[drag.id] = { x: drag.x, y: drag.y };
    return out;
  }, [nodes, fallbackLayout, drag]);

  const routes = useMemo(() => routeEdges(edges, positions), [edges, positions]);

  // ---- Validation lookups ------------------------------------------------
  const nodeStatus = useMemo(() => {
    const map = new Map<string, NodeStatus>();
    for (const issue of report.issues) {
      if (issue.severity !== 'error' && issue.severity !== 'warning') continue;
      for (const id of issue.affectedInstanceIds) {
        const current = map.get(id);
        if (!current) map.set(id, { level: issue.severity, count: 1 });
        else {
          current.count += 1;
          if (issue.severity === 'error') current.level = 'error';
        }
      }
    }
    return map;
  }, [report.issues]);

  const edgeIssues = useMemo(() => {
    const map = new Map<string, ValidationIssue[]>();
    const add = (edgeId: string, issue: ValidationIssue) => {
      const list = map.get(edgeId);
      if (!list) map.set(edgeId, [issue]);
      else if (!list.includes(issue)) list.push(issue);
    };
    for (const issue of report.issues) {
      for (const id of issue.affectedEdgeIds) add(id, issue);
      for (const s of issue.suggestions) if (s.targetEdgeId) add(s.targetEdgeId, issue);
    }
    return map;
  }, [report.issues]);

  const edgeVisuals = useMemo(() => {
    const metrics = new Map(report.powerMetrics.map((m) => [m.instanceId, m]));
    const info = (id: string) => {
      const node = nodeById.get(id);
      return node ? { node, spec: catalogMap[node.componentId] } : undefined;
    };
    return edges.map((edge) => buildEdgeVisual(edge, edgeIssues.get(edge.id) ?? [], info, catalogMap, metrics));
  }, [edges, edgeIssues, nodeById, catalogMap, report.powerMetrics]);

  const labels = useMemo(
    () =>
      placeEdgeLabels(
        edgeVisuals.map((v) => ({
          id: v.edge.id,
          w: v.w,
          h: v.h,
          compactW: v.compactW,
          priority: v.severity === 'error' ? 2 : v.severity === 'warning' ? 1 : 0,
        })),
        routes,
        positions,
      ),
    [edgeVisuals, routes, positions],
  );

  const bounds = useMemo(() => {
    const ids = Object.keys(positions);
    if (!ids.length) return null;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const id of ids) {
      const p = positions[id];
      minX = Math.min(minX, p.x);
      minY = Math.min(minY, p.y);
      maxX = Math.max(maxX, p.x + NODE_WIDTH);
      maxY = Math.max(maxY, p.y + NODE_HEIGHT);
    }
    for (const v of edgeVisuals) {
      const label = labels[v.edge.id];
      if (!label) continue;
      const w = label.compact ? v.compactW : v.w;
      minX = Math.min(minX, label.x - w / 2);
      maxX = Math.max(maxX, label.x + w / 2);
      minY = Math.min(minY, label.y - v.h / 2);
      maxY = Math.max(maxY, label.y + v.h / 2);
    }
    return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
  }, [positions, edgeVisuals, labels]);

  // ---- View: pan, zoom, fit ----------------------------------------------
  const toWorld = (clientX: number, clientY: number): Point => {
    const rect = rootRef.current?.getBoundingClientRect();
    return { x: (clientX - (rect?.left ?? 0) - view.x) / view.k, y: (clientY - (rect?.top ?? 0) - view.y) / view.k };
  };

  const zoomBy = (factor: number) => {
    const cx = size.w / 2;
    const cy = size.h / 2;
    setView((v) => {
      const k = clamp(Math.round(v.k * factor * 100) / 100, MIN_ZOOM, MAX_ZOOM);
      const ratio = k / v.k;
      return { k, x: cx - (cx - v.x) * ratio, y: cy - (cy - v.y) * ratio };
    });
  };

  const applyFit = () => {
    const el = rootRef.current;
    if (!el) return;
    const w = el.clientWidth;
    const h = el.clientHeight;
    if (!bounds || !w || !h) {
      setView({ x: 0, y: 0, k: 1 });
      return;
    }
    const padX = w < 640 ? 20 : 48;
    const padTop = 64;
    const padBottom = 52;
    const k = clamp(Math.min((w - padX * 2) / bounds.w, (h - padTop - padBottom) / bounds.h), MIN_ZOOM, 1);
    setView({
      k,
      x: (w - bounds.w * k) / 2 - bounds.x * k,
      y: padTop + (h - padTop - padBottom - bounds.h * k) / 2 - bounds.y * k,
    });
  };

  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const update = () => setSize({ w: el.clientWidth, h: el.clientHeight });
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // Wheel zoom needs a non-passive listener so the page behind does not scroll.
  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if ((e.target as Element | null)?.closest?.('[data-canvas-overlay]')) return;
      e.preventDefault();
      setWireMenu(null); // its screen position would no longer match the wire
      const rect = el.getBoundingClientRect();
      const cx = e.clientX - rect.left;
      const cy = e.clientY - rect.top;
      const delta = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
      setView((v) => {
        const k = clamp(v.k * Math.exp(-delta * 0.0016), MIN_ZOOM, MAX_ZOOM);
        const ratio = k / v.k;
        return { k, x: cx - (cx - v.x) * ratio, y: cy - (cy - v.y) * ratio };
      });
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  // Fit on first measure, when a different build loads, and on request. Adding
  // or removing a single part leaves the view where the person put it.
  const sized = size.w > 0 && size.h > 0;
  const fitKey = fitRequest + fitSignal; // both only ever count up
  const lastFit = useRef<{ sized: boolean; projectId: string | null; ids: Set<string>; request: number }>({
    sized: false,
    projectId: null,
    ids: new Set(),
    request: 0,
  });
  useEffect(() => {
    if (!sized) return;
    const prev = lastFit.current;
    const ids = new Set(nodes.map((n) => n.instanceId));
    let added = 0;
    ids.forEach((id) => {
      if (!prev.ids.has(id)) added += 1;
    });
    const shouldFit =
      !prev.sized ||
      prev.projectId !== project.id ||
      prev.request !== fitKey ||
      added >= 2 ||
      (prev.ids.size === 0 && ids.size > 0);
    lastFit.current = { sized: true, projectId: project.id, ids, request: fitKey };
    if (shouldFit) applyFit();
    // applyFit reads this render's bounds; it must not retrigger the effect.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sized, project.id, nodes, fitKey]);

  // ---- Selection ---------------------------------------------------------
  const selectNode = (id: string) => {
    if (selectedEdgeId) onSelectEdge(null);
    onSelectNode(id);
  };
  const selectEdge = (id: string) => {
    if (selectedNodeId) onSelectNode(null);
    setConfigNodeId(null);
    onSelectEdge(id);
  };
  const clearSelection = () => {
    if (selectedNodeId) onSelectNode(null);
    if (selectedEdgeId) onSelectEdge(null);
  };
  const openConfigurator = (id: string) => {
    setWireMenu(null);
    if (configNodeId === id) {
      setConfigNodeId(null);
      return;
    }
    if (selectedEdgeId) onSelectEdge(null);
    onSelectNode(id);
    setConfigNodeId(id);
  };

  // ---- Wiring mode -------------------------------------------------------
  const wiringCtx = useMemo(() => {
    if (!wiring) return null;
    const source = nodeById.get(wiring.nodeId);
    if (!source) return null;
    const sourceSpec = catalogMap[source.componentId];
    const targets = new Map<string, { type: ConnectionType; plausible: boolean }>();
    for (const n of nodes) {
      if (n.instanceId === wiring.nodeId) continue;
      const spec = catalogMap[n.componentId];
      const fromSpec = wiring.side === 'right' ? sourceSpec : spec;
      const toSpec = wiring.side === 'right' ? spec : sourceSpec;
      const type =
        wiring.type === 'auto' ? (fromSpec && toSpec ? inferBestConnectionType(fromSpec, toSpec) : 'gpio') : wiring.type;
      targets.set(n.instanceId, {
        type,
        plausible: fromSpec && toSpec ? isPlausibleConnection(fromSpec, toSpec, type) : true,
      });
    }
    return { ...wiring, source, sourceSpec, targets };
  }, [wiring, nodes, nodeById, catalogMap]);

  const releaseRootCapture = (pointerId?: number) => {
    const el = rootRef.current;
    if (!el || pointerId === undefined) return;
    try {
      if (el.hasPointerCapture(pointerId)) el.releasePointerCapture(pointerId);
    } catch {
      /* already released */
    }
  };

  const cancelWiring = () => {
    releaseRootCapture(wireDragRef.current?.pointerId);
    wireDragRef.current = null;
    setWiring(null);
    setCursor(null);
  };

  const completeWiring = (targetId: string) => {
    if (!wiringCtx) return;
    const target = wiringCtx.targets.get(targetId);
    if (!target) return;
    const fromId = wiringCtx.side === 'right' ? wiringCtx.nodeId : targetId;
    const toId = wiringCtx.side === 'right' ? targetId : wiringCtx.nodeId;
    cancelWiring();
    onAddEdge(fromId, toId, target.type);
  };

  const hitNode = (world: Point, excludeId?: string): string | null => {
    for (let i = nodes.length - 1; i >= 0; i--) {
      const id = nodes[i].instanceId;
      const p = positions[id];
      if (id === excludeId || !p) continue;
      if (world.x >= p.x && world.x <= p.x + NODE_WIDTH && world.y >= p.y && world.y <= p.y + NODE_HEIGHT) return id;
    }
    return null;
  };

  const hoverTargetId = wiringCtx && cursor ? hitNode(cursor, wiringCtx.nodeId) : null;

  const wiringActive = wiringCtx !== null;
  useEffect(() => {
    if (!wiringActive) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      wireDragRef.current = null;
      setWiring(null);
      setCursor(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [wiringActive]);

  // ---- Wire retyping (atomic, one undo step) -----------------------------
  const retypeEdge = (edge: BuildEdge, type: ConnectionType) => {
    setWireMenu(null);
    if (type !== edge.type) onUpdateEdgeType(edge.id, type);
  };

  const deleteEdge = (edgeId: string) => {
    setWireMenu(null);
    setHoverEdgeId((id) => (id === edgeId ? null : id));
    onDeleteEdge(edgeId);
  };

  /** Clicking a wire or its chip: always escapes wiring mode first, then selects the wire. */
  const handleWireClick = (edgeId: string) => {
    setWireMenu(null);
    if (wiring) cancelWiring();
    selectEdge(edgeId);
  };

  const openWireMenu = (e: ReactMouseEvent<Element>, edgeId: string) => {
    e.preventDefault();
    e.stopPropagation();
    if (wiring) cancelWiring();
    const rect = rootRef.current?.getBoundingClientRect();
    const x = e.clientX - (rect?.left ?? 0);
    const y = e.clientY - (rect?.top ?? 0);
    const w = rect?.width ?? 0;
    const h = rect?.height ?? 0;
    // Keep the 200×~290 menu inside the canvas.
    setWireMenu({ edgeId, x: Math.max(8, Math.min(x, w - 208)), y: Math.max(8, Math.min(y, h - 300)) });
  };

  // ---- Pointer handlers: background --------------------------------------
  const handleRootPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (wireMenu) setWireMenu(null);
    if (e.button !== 0 && e.button !== 1) return;
    // Middle-click must not trigger browser autoscroll.
    if (e.button === 1) e.preventDefault();
    panRef.current = { pointerId: e.pointerId, sx: e.clientX, sy: e.clientY, vx: view.x, vy: view.y, moved: false };
    capturePointer(e.currentTarget, e.pointerId);
  };

  const handleRootPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const pan = panRef.current;
    if (pan && pan.pointerId === e.pointerId) {
      const dx = e.clientX - pan.sx;
      const dy = e.clientY - pan.sy;
      if (!pan.moved && Math.hypot(dx, dy) < 3) return;
      if (!pan.moved) {
        pan.moved = true;
        setPanning(true);
      }
      setView((v) => ({ ...v, x: pan.vx + dx, y: pan.vy + dy }));
      return;
    }
    if (wiringCtx) {
      const wireDrag = wireDragRef.current;
      if (
        wireDrag &&
        wireDrag.pointerId === e.pointerId &&
        !wireDrag.moved &&
        Math.hypot(e.clientX - wireDrag.sx, e.clientY - wireDrag.sy) > WIRE_DRAG_THRESHOLD
      ) {
        wireDrag.moved = true;
      }
      setCursor(toWorld(e.clientX, e.clientY));
    }
  };

  const handleRootPointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    const pan = panRef.current;
    if (pan && pan.pointerId === e.pointerId) {
      panRef.current = null;
      setPanning(false);
      releaseRootCapture(e.pointerId);
      if (!pan.moved) {
        if (wiringCtx) cancelWiring();
        else {
          clearSelection();
          setConfigNodeId(null);
        }
      }
      return;
    }
    // Drag-to-connect: a wire dragged out of a port and released over a part.
    const wireDrag = wireDragRef.current;
    if (wireDrag && wireDrag.pointerId === e.pointerId) {
      wireDragRef.current = null;
      releaseRootCapture(e.pointerId);
      if (wireDrag.moved && wiringCtx) {
        const target = hitNode(toWorld(e.clientX, e.clientY), wiringCtx.nodeId);
        if (target) completeWiring(target);
        else cancelWiring(); // dropped on empty space: clean cancel, never a stuck wiring bar
      }
      // Not moved: a plain click on a port keeps click-to-wire mode until a part, a wire, the background or Esc.
    }
  };

  /** Capture lost (alt-tab, touch cancel): end any pan, and drop a half-dragged wire. */
  const handleRootPointerCancel = () => {
    panRef.current = null;
    setPanning(false);
    const wireDrag = wireDragRef.current;
    if (wireDrag) {
      wireDragRef.current = null;
      if (wireDrag.moved) cancelWiring();
    }
  };

  const handleRootKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    if (target.closest('input, textarea, select, [contenteditable="true"]')) return;
    if (e.key === 'Escape') {
      if (wireMenu) setWireMenu(null);
      else if (wiringCtx) cancelWiring();
      else if (configNodeId) setConfigNodeId(null);
      else clearSelection();
    }
    // Delete / Backspace are handled by the window listener below so they work wherever focus sits.
  };

  // Delete / Backspace remove the selected wire or part, even when focus is on a chip button or
  // inside the wire inspector — but never while typing, and never under another app modal.
  const deleteKeyRef = useRef<{ edge: string | null; node: string | null }>({ edge: null, node: null });
  deleteKeyRef.current = { edge: selectedEdgeId, node: selectedNodeId };
  const deleteHandlersRef = useRef({ deleteEdge, onDeleteNode });
  deleteHandlersRef.current = { deleteEdge, onDeleteNode };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Delete' && e.key !== 'Backspace') return;
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest?.('input, textarea, select, [contenteditable="true"], [contenteditable=""]')) return;
      const root = rootRef.current;
      if (!root) return;
      const active = document.activeElement;
      const focusOk = !active || active === document.body || root.contains(active);
      if (!focusOk) return;
      // Another app dialog (import, quick link, glossary…) owns the keyboard.
      const modal = document.querySelector('[aria-modal="true"]');
      if (modal && !root.contains(modal)) return;
      const { edge, node } = deleteKeyRef.current;
      if (edge) {
        e.preventDefault();
        deleteHandlersRef.current.deleteEdge(edge);
      } else if (node) {
        e.preventDefault();
        deleteHandlersRef.current.onDeleteNode(node);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // Esc closes the wire menu wherever focus is.
  useEffect(() => {
    if (!wireMenu) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setWireMenu(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [wireMenu]);

  // Close popovers whose subject disappeared (deleted, undone).
  useEffect(() => {
    if (configNodeId && !nodeById.has(configNodeId)) setConfigNodeId(null);
    if (wireMenu && !edges.some((e) => e.id === wireMenu.edgeId)) setWireMenu(null);
  }, [configNodeId, nodeById, wireMenu, edges]);

  // ---- Pointer handlers: nodes -------------------------------------------
  const handleNodePointerDown = (e: ReactPointerEvent<HTMLDivElement>, id: string) => {
    // Never let a press on a part reach the background: no pan, no deselect.
    e.stopPropagation();
    panRef.current = null;
    if (panning) setPanning(false);
    if (wireMenu) setWireMenu(null);
    if (e.button !== 0) return;
    if ((e.target as HTMLElement).closest('[data-nodrag]')) return;
    if (wiringCtx) {
      if (id !== wiringCtx.nodeId) completeWiring(id);
      else cancelWiring();
      return;
    }
    const pos = positions[id];
    if (!pos) return;
    capturePointer(e.currentTarget, e.pointerId);
    dragRef.current = {
      id,
      pointerId: e.pointerId,
      sx: e.clientX,
      sy: e.clientY,
      ox: pos.x,
      oy: pos.y,
      x: pos.x,
      y: pos.y,
      moved: false,
    };
  };

  const handleNodePointerMove = (e: ReactPointerEvent<HTMLDivElement>, id: string) => {
    const d = dragRef.current;
    if (!d || d.id !== id || d.pointerId !== e.pointerId) return;
    const dx = e.clientX - d.sx;
    const dy = e.clientY - d.sy;
    if (!d.moved && Math.hypot(dx, dy) < 4) return;
    d.moved = true;
    const x = snapToGrid(d.ox + dx / view.k);
    const y = snapToGrid(d.oy + dy / view.k);
    if (x !== d.x || y !== d.y || !drag) {
      d.x = x;
      d.y = y;
      setDrag({ id, x, y });
    }
  };

  const handleNodePointerUp = (e: ReactPointerEvent<HTMLDivElement>, id: string) => {
    const d = dragRef.current;
    if (!d || d.id !== id || d.pointerId !== e.pointerId) return;
    dragRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    if (d.moved) {
      onMoveNode(id, { x: d.x, y: d.y });
      setDrag(null);
    } else {
      selectNode(id);
    }
  };

  /** Capture lost mid-drag (touch cancelled, window blurred): keep the part where it was dropped. */
  const handleNodePointerCancel = (id: string) => {
    const d = dragRef.current;
    if (!d || d.id !== id) return;
    dragRef.current = null;
    if (d.moved) onMoveNode(id, { x: d.x, y: d.y });
    setDrag(null);
  };

  const handleNodeKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>, id: string) => {
    if (e.target !== e.currentTarget) return;
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      if (wiringCtx) {
        if (id !== wiringCtx.nodeId) completeWiring(id);
      } else selectNode(id);
      return;
    }
    const step = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
    const pos = positions[id];
    if (step && pos && !wiringCtx) {
      e.preventDefault();
      onMoveNode(id, { x: snapToGrid(pos.x) + step[0] * 12, y: snapToGrid(pos.y) + step[1] * 12 });
    }
  };

  const startWiring = (id: string, side: 'left' | 'right') => {
    if (wiringCtx) {
      if (wiringCtx.nodeId !== id) completeWiring(id);
      else cancelWiring();
      return false;
    }
    setWiring({ nodeId: id, side, type: 'auto' });
    return true;
  };

  const handlePortPointerDown = (e: ReactPointerEvent<HTMLButtonElement>, id: string, side: 'left' | 'right') => {
    e.stopPropagation();
    panRef.current = null;
    if (wireMenu) setWireMenu(null);
    if (e.button !== 0) return;
    // No focus steal, no text selection, no native drag from the press.
    e.preventDefault();
    if (!startWiring(id, side)) return;
    // Capture on the canvas root so the preview wire tracks the pointer anywhere (over parts,
    // popovers, even outside the canvas) and the release always lands in handleRootPointerUp.
    if (rootRef.current) capturePointer(rootRef.current, e.pointerId);
    wireDragRef.current = { pointerId: e.pointerId, sx: e.clientX, sy: e.clientY, moved: false };
    setCursor(toWorld(e.clientX, e.clientY));
  };

  const handlePortKeyDown = (e: ReactKeyboardEvent<HTMLButtonElement>, id: string, side: 'left' | 'right') => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    e.stopPropagation();
    startWiring(id, side);
  };

  // ---- Derived render data -----------------------------------------------
  const highlighted = useMemo(() => new Set(highlightedNodeIds ?? []), [highlightedNodeIds]);
  const selectedEdge = selectedEdgeId ? edges.find((e) => e.id === selectedEdgeId) : undefined;
  const configNode = configNodeId ? nodeById.get(configNodeId) : undefined;
  const menuEdge = wireMenu ? edges.find((e) => e.id === wireMenu.edgeId) : undefined;

  const minor = 24 * view.k;
  const major = 120 * view.k;
  const dot = Math.max(0.75, 1 * view.k);
  const gridStyle: CSSProperties = {
    backgroundColor: 'var(--pb-bg, #F5F7F9)',
    backgroundImage: [
      `radial-gradient(circle, var(--pb-line-strong, #b4bdca) ${dot}px, transparent ${dot + 0.5}px)`,
      'linear-gradient(var(--pb-grid, #E2E7EE) 1px, transparent 1px)',
      'linear-gradient(90deg, var(--pb-grid, #E2E7EE) 1px, transparent 1px)',
    ].join(', '),
    backgroundSize: `${minor}px ${minor}px, ${major}px ${major}px, ${major}px ${major}px`,
    backgroundPosition: `${view.x - minor / 2}px ${view.y - minor / 2}px, ${view.x}px ${view.y}px, ${view.x}px ${view.y}px`,
  };

  // Live preview wire while linking.
  let preview: { d: string; color: string } | null = null;
  if (wiringCtx && positions[wiringCtx.nodeId] && (cursor || hoverTargetId)) {
    const side: PortSide = wiringCtx.side;
    const start = portPoint(positions[wiringCtx.nodeId], side);
    const targetSide: PortSide = side === 'right' ? 'left' : 'right';
    const hoverPos = hoverTargetId ? positions[hoverTargetId] : undefined;
    const tip = hoverPos ? portPoint(hoverPos, targetSide) : cursor;
    if (tip) {
      const type = hoverTargetId ? wiringCtx.targets.get(hoverTargetId)?.type : wiringCtx.type === 'auto' ? undefined : wiringCtx.type;
      preview = {
        d: cubicBetween(start, side, tip, hoverPos ? targetSide : null).d,
        color: type ? TONE_COLOR[CONNECTION_TONE[type]] : 'var(--pb-ink-2, #3a4250)',
      };
    }
  }

  const hoverTarget = hoverTargetId ? wiringCtx?.targets.get(hoverTargetId) : undefined;
  const sourceName = wiringCtx ? wiringCtx.source.label?.trim() || wiringCtx.sourceSpec?.short_name || 'this part' : '';
  const markerTones: WireTone[] = ['amber', 'teal', 'cobalt', 'crimson', 'neutral'];

  return (
    <div
      ref={rootRef}
      role="group"
      aria-label="Circuit graph canvas. Drag the background to pan, scroll to zoom."
      tabIndex={0}
      onPointerDown={handleRootPointerDown}
      onPointerMove={handleRootPointerMove}
      onPointerUp={handleRootPointerUp}
      onPointerCancel={handleRootPointerCancel}
      onLostPointerCapture={handleRootPointerCancel}
      onDragStart={(e) => e.preventDefault()}
      onKeyDown={handleRootKeyDown}
      className={clsx(
        'relative h-full min-h-0 w-full flex-1 touch-none overflow-hidden select-none [--sg-green:#15803D] focus-visible:-outline-offset-2 dark:[--sg-green:#3FB950]',
        wiringCtx ? 'cursor-crosshair' : panning ? 'cursor-grabbing' : 'cursor-grab',
      )}
      style={gridStyle}
    >
      <style>{`@keyframes pb-trace-flow{to{stroke-dashoffset:-28}}.pb-trace-flow{animation:pb-trace-flow 1.6s linear infinite}@media (prefers-reduced-motion:reduce){.pb-trace-flow{animation:none}}`}</style>

      {/* World layer: everything inside pans and zooms together. */}
      <div
        className="absolute top-0 left-0 size-0 origin-top-left"
        style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.k})` }}
      >
        <svg width="1" height="1" className="pointer-events-none absolute top-0 left-0 overflow-visible" aria-hidden>
          <defs>
            {markerTones.map((tone) => (
              <marker
                key={tone}
                id={`${markerPrefix}-${tone}`}
                viewBox="0 0 10 10"
                markerWidth="10"
                markerHeight="10"
                markerUnits="userSpaceOnUse"
                refX="5"
                refY="5"
                orient="auto"
              >
                <path d="M1.5 1.4 L10 5 L1.5 8.6 Z" fill={TONE_COLOR[tone]} />
              </marker>
            ))}
          </defs>

          {edgeVisuals.map((visual) => {
            const { edge, tone } = visual;
            const route = routes[edge.id];
            if (!route) return null;
            const color = TONE_COLOR[tone];
            const selected = edge.id === selectedEdgeId;
            const hovered = edge.id === hoverEdgeId;
            const isPower = edge.type === 'power';
            const isMechanical = edge.type === 'mechanical';
            const width = (isPower ? 2.25 : 1.75) + (selected ? 0.75 : hovered ? 0.5 : 0);
            const label = labels[edge.id];
            return (
              <g key={edge.id} opacity={wiringCtx ? 0.45 : 1}>
                {(selected || hovered) && (
                  <path d={route.d} fill="none" stroke={color} strokeOpacity={selected ? 0.2 : 0.12} strokeWidth={9} strokeLinecap="round" />
                )}
                {label?.displaced && (
                  <>
                    <line x1={route.mid.x} y1={route.mid.y} x2={label.x} y2={label.y} stroke={color} strokeOpacity={0.55} strokeWidth={1} />
                    <circle cx={route.mid.x} cy={route.mid.y} r={2.4} fill={color} />
                  </>
                )}
                <path
                  d={route.d}
                  fill="none"
                  stroke={color}
                  strokeWidth={width}
                  strokeLinecap="round"
                  strokeDasharray={isMechanical ? '1.5 5' : undefined}
                  markerEnd={isMechanical ? undefined : `url(#${markerPrefix}-${tone})`}
                />
                {isPower && visual.severity !== 'error' && (
                  <path
                    d={route.d}
                    className="pb-trace-flow"
                    fill="none"
                    stroke="var(--pb-surface, #fff)"
                    strokeOpacity={0.7}
                    strokeWidth={1}
                    strokeDasharray="5 9"
                  />
                )}
                <circle cx={route.start.x} cy={route.start.y} r={2.6} fill={color} />
                <path
                  d={route.d}
                  fill="none"
                  stroke="transparent"
                  strokeWidth={18}
                  strokeLinecap="round"
                  className="cursor-pointer"
                  style={{ pointerEvents: 'stroke' }}
                  onPointerDown={(e) => {
                    e.stopPropagation();
                    if (wireMenu) setWireMenu(null);
                  }}
                  onPointerEnter={() => setHoverEdgeId(edge.id)}
                  onPointerLeave={() => setHoverEdgeId((id) => (id === edge.id ? null : id))}
                  onClick={() => handleWireClick(edge.id)}
                  onContextMenu={(e) => openWireMenu(e, edge.id)}
                >
                  <title>{`${visual.typeLabel} wire. Click to edit, right-click for options`}</title>
                </path>
              </g>
            );
          })}

          {preview && (
            <path d={preview.d} fill="none" stroke={preview.color} strokeWidth={2} strokeLinecap="round" strokeDasharray="6 5" />
          )}
        </svg>

        {nodes.map((node) => {
          const id = node.instanceId;
          const pos = positions[id];
          if (!pos) return null;
          const target = wiringCtx?.targets.get(id);
          const wiringRole: WiringRole = !wiringCtx
            ? null
            : id === wiringCtx.nodeId
              ? 'source'
              : target?.plausible
                ? 'likely'
                : 'unlikely';
          return (
            <GraphNode
              key={id}
              node={node}
              spec={catalogMap[node.componentId]}
              pos={pos}
              status={nodeStatus.get(id) ?? { level: 'pass', count: 0 }}
              selected={id === selectedNodeId}
              highlighted={highlighted.has(id) || id === hoverTargetId}
              dragging={drag?.id === id}
              wiringRole={wiringRole}
              wiringActive={wiringActive}
              configuring={configNodeId === id}
              activePort={wiringCtx?.nodeId === id ? wiringCtx.side : null}
              onPointerDown={(e) => handleNodePointerDown(e, id)}
              onPointerMove={(e) => handleNodePointerMove(e, id)}
              onPointerUp={(e) => handleNodePointerUp(e, id)}
              onPointerCancel={() => handleNodePointerCancel(id)}
              onKeyDown={(e) => handleNodeKeyDown(e, id)}
              onPortPointerDown={(e, side) => handlePortPointerDown(e, id, side)}
              onPortKeyDown={(e, side) => handlePortKeyDown(e, id, side)}
              onInspect={() => onInspectComponent(node.componentId)}
              onConfigure={() => openConfigurator(id)}
              onDelete={() => onDeleteNode(id)}
              onUpdateConfig={(patch) => onUpdateNodeConfig(id, patch)}
            />
          );
        })}

        {edgeVisuals.map((visual) => {
          const label = labels[visual.edge.id];
          if (!label) return null;
          return (
            <EdgeChip
              key={visual.edge.id}
              visual={visual}
              x={label.x}
              y={label.y}
              compact={label.compact}
              selected={visual.edge.id === selectedEdgeId}
              muted={wiringActive}
              onSelect={() => handleWireClick(visual.edge.id)}
              onApply={onApplySuggestion}
              onDelete={() => deleteEdge(visual.edge.id)}
              onContextMenu={(e) => openWireMenu(e, visual.edge.id)}
            />
          );
        })}
      </div>

      {nodes.length === 0 && <EmptyBench onOpenQuickLink={onOpenQuickLink} />}

      {/* Toolbars */}
      <Overlay className="absolute top-3 left-3 z-30 flex items-center gap-1.5">
        <button
          type="button"
          onClick={onOpenQuickLink}
          title="Pick two parts and wire them"
          className={clsx(TOOL_BUTTON, nodes.length ? TOOL_PRIMARY : TOOL_NEUTRAL)}
        >
          <Cable size={14} aria-hidden />
          Link parts
        </button>
        <button
          type="button"
          disabled={nodes.length === 0}
          onClick={() => {
            onAutoLayout();
            setFitRequest((n) => n + 1);
          }}
          title="Arrange parts left to right by signal flow"
          className={clsx(TOOL_BUTTON, TOOL_NEUTRAL)}
        >
          <Workflow size={14} aria-hidden />
          Auto-layout
        </button>
      </Overlay>

      <Overlay className="absolute top-3 right-3 z-30 flex items-center gap-1.5">
        <div className="flex h-8 items-center rounded-[6px] border border-line bg-surface shadow-bench">
          <button
            type="button"
            aria-label="Zoom out"
            disabled={view.k <= MIN_ZOOM + 0.001}
            onClick={() => zoomBy(1 / 1.2)}
            className="flex size-[30px] items-center justify-center rounded-l-[5px] text-ink-2 hover:bg-surface-2 hover:text-ink disabled:cursor-not-allowed disabled:text-line-strong"
          >
            <Minus size={14} aria-hidden />
          </button>
          <span className="w-11 border-x border-line text-center text-[11.5px] leading-[30px] text-ink-2 tabular-nums" aria-live="polite">
            {Math.round(view.k * 100)}%
          </span>
          <button
            type="button"
            aria-label="Zoom in"
            disabled={view.k >= MAX_ZOOM - 0.001}
            onClick={() => zoomBy(1.2)}
            className="flex size-[30px] items-center justify-center rounded-r-[5px] text-ink-2 hover:bg-surface-2 hover:text-ink disabled:cursor-not-allowed disabled:text-line-strong"
          >
            <Plus size={14} aria-hidden />
          </button>
        </div>
        <button
          type="button"
          disabled={nodes.length === 0}
          onClick={() => setFitRequest((n) => n + 1)}
          title="Fit the whole build in view"
          className={clsx(TOOL_BUTTON, TOOL_NEUTRAL)}
        >
          <Maximize size={14} aria-hidden />
          <span className="hidden sm:inline">Fit view</span>
          <span className="sr-only sm:hidden">Fit view</span>
        </button>
      </Overlay>

      {/* Wiring bar: top-centre so it never covers parts or the wire inspector. */}
      {wiringCtx && (
        <Overlay className="absolute top-[52px] left-1/2 z-40 flex max-w-[calc(100%-24px)] -translate-x-1/2 items-center gap-2.5 overflow-x-auto rounded-[8px] border border-cobalt/50 bg-surface py-1.5 pr-1.5 pl-3 shadow-[0_8px_24px_-8px_rgb(20_24_31/0.3)]">
          <p className="shrink-0 text-[12.5px] whitespace-nowrap text-ink-2">
            {wiringCtx.side === 'right' ? 'Wire from' : 'Wire into'} <span className="font-semibold text-ink">{sourceName}</span>
            <span className="text-muted">
              {hoverTarget
                ? `, links as ${CONNECTION_LABELS[hoverTarget.type]}${hoverTarget.plausible ? '' : ' (unusual pairing)'}`
                : ', click a part'}
            </span>
          </p>
          <ConnectionTypePicker
            label="Wire type for the new link"
            includeAuto
            value={wiringCtx.type}
            onChange={(type: WireTypeChoice) => setWiring((w) => (w ? { ...w, type } : w))}
          />
          <button
            type="button"
            onClick={cancelWiring}
            title="Cancel wiring (Esc)"
            className="inline-flex h-7 shrink-0 items-center gap-1 rounded-[5px] border border-line px-2 text-[12px] font-semibold whitespace-nowrap text-ink hover:border-crimson/50 hover:bg-crimson-soft hover:text-crimson"
          >
            <X size={13} aria-hidden />
            Cancel wiring <kbd className="font-mono text-[10.5px] font-normal text-muted">Esc</kbd>
          </button>
        </Overlay>
      )}

      {/* Trace legend */}
      {nodes.length > 0 && !selectedEdge && !wiringCtx && (
        <div className="pointer-events-none absolute bottom-3 left-3 z-20 hidden items-center gap-3.5 rounded-[6px] border border-line bg-surface/90 px-2.5 py-1.5 text-[11px] text-ink-2 md:flex">
          <LegendItem tone="amber" label="Power" />
          <LegendItem tone="teal" label="GPIO, PWM, ADC" />
          <LegendItem tone="cobalt" label="I2C, SPI, UART" />
          <LegendItem tone="neutral" label="Mechanical" dashed />
          <LegendItem tone="crimson" label="Fault" />
        </div>
      )}

      {selectedEdge && !wiringCtx && (
        <WireInspectorPopover
          key={selectedEdge.id}
          edge={selectedEdge}
          fromNode={nodeById.get(selectedEdge.fromInstanceId)}
          toNode={nodeById.get(selectedEdge.toInstanceId)}
          catalogMap={catalogMap}
          issues={edgeIssues.get(selectedEdge.id) ?? []}
          onChangeType={(type) => retypeEdge(selectedEdge, type)}
          onApplySuggestion={onApplySuggestion}
          onDeleteEdge={deleteEdge}
          onInspectComponent={onInspectComponent}
          onClose={() => onSelectEdge(null)}
        />
      )}

      {configNode && !wiringCtx && (
        <NodeConfiguratorPopover
          key={configNode.instanceId}
          node={configNode}
          spec={catalogMap[configNode.componentId]}
          report={report}
          onUpdate={(patch) => onUpdateNodeConfig(configNode.instanceId, patch)}
          onRemove={() => {
            setConfigNodeId(null);
            onDeleteNode(configNode.instanceId);
          }}
          onInspect={() => onInspectComponent(configNode.componentId)}
          onClose={() => setConfigNodeId(null)}
        />
      )}

      {menuEdge && wireMenu && (
        <div
          role="menu"
          aria-label="Wire options"
          data-canvas-overlay
          onPointerDown={(e) => e.stopPropagation()}
          onContextMenu={(e) => e.preventDefault()}
          onDragStart={(e) => e.preventDefault()}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.stopPropagation();
              setWireMenu(null);
            }
          }}
          style={{ left: wireMenu.x, top: wireMenu.y }}
          className="absolute z-50 w-[200px] rounded-[6px] border border-line-strong bg-surface py-1 text-ink shadow-[0_10px_30px_-8px_rgb(20_24_31/0.35)] select-none"
        >
          <p className="px-2.5 pt-1 pb-1.5 text-[11px] font-semibold tracking-wide text-muted uppercase">Wire type</p>
          {CONNECTION_TYPES.map((type) => {
            const active = menuEdge.type === type;
            return (
              <button
                key={type}
                type="button"
                role="menuitemradio"
                aria-checked={active}
                onClick={() => retypeEdge(menuEdge, type)}
                className={clsx(
                  'flex h-7 w-full items-center gap-2 px-2.5 text-left text-[12.5px] hover:bg-surface-2',
                  active ? 'font-semibold text-ink' : 'text-ink-2',
                )}
              >
                <span
                  aria-hidden
                  className="h-[3px] w-3 shrink-0 rounded-full"
                  style={{ backgroundColor: TONE_COLOR[CONNECTION_TONE[type]] }}
                />
                <span className="flex-1">{CONNECTION_LABELS[type]}</span>
                {active && <span className="text-[11px] text-muted">current</span>}
              </button>
            );
          })}
          <div className="my-1 border-t border-line" />
          <button
            type="button"
            role="menuitem"
            onClick={() => deleteEdge(menuEdge.id)}
            className="flex h-8 w-full items-center gap-2 px-2.5 text-left text-[12.5px] font-semibold text-crimson hover:bg-crimson-soft"
          >
            <Trash2 size={13} aria-hidden />
            Delete wire
            <kbd className="ml-auto font-mono text-[10.5px] font-normal text-muted">Del</kbd>
          </button>
        </div>
      )}
    </div>
  );
}

export default SystemGraphCanvas;
