'use client';

import { useId, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react';
import clsx from 'clsx';
import { BatteryMedium, FileText, Gauge, RotateCcw, SlidersHorizontal, Tag, Trash2, X, Zap } from 'lucide-react';
import type { BuildNode, ComponentSpec, ValidationReport } from '@/types/schema';
import { supportsConfiguredLoad } from '@/engine/powerBudget';

/** Every per-instance setting a placed part can carry. `undefined` resets that setting to the datasheet value. */
export type NodeConfigPatch = Partial<
  Pick<BuildNode, 'label' | 'configured_v_out' | 'configured_i2c_address' | 'configured_load_ma' | 'configured_mode'>
>;

export const RESET_NODE_CONFIG: NodeConfigPatch = {
  label: undefined,
  configured_v_out: undefined,
  configured_i2c_address: undefined,
  configured_load_ma: undefined,
  configured_mode: undefined,
};

const RAIL_PRESETS = [3.3, 5, 8, 9, 12];

interface LoadMode {
  key: string;
  label: string;
  fraction: number;
}

function loadModes(isLight: boolean): LoadMode[] {
  return [
    { key: 'Low', label: 'Low', fraction: 0.25 },
    { key: 'Medium', label: 'Medium', fraction: 0.5 },
    { key: 'High', label: 'High', fraction: 0.75 },
    { key: isLight ? 'Turbo' : 'Max', label: isLight ? 'Turbo' : 'Max', fraction: 1 },
  ];
}

function isLightSource(spec: ComponentSpec): boolean {
  if (spec.subcategory?.toLowerCase().includes('flashlight')) return true;
  const text = [spec.name, spec.short_name, spec.description, ...(spec.tags ?? [])].join(' ').toLowerCase();
  return /flashlight|torch|spotlight|headlamp|\bled\b|lumen/.test(text);
}

function trim(value: number, digits = 2): string {
  return String(+value.toFixed(digits));
}

function fmtMa(ma: number): string {
  return ma >= 1000 ? `${trim(ma / 1000)}A` : `${trim(ma, ma < 10 ? 1 : 0)}mA`;
}

function fmtHours(h: number): string {
  if (h >= 48) return `${trim(h / 24, 1)} days`;
  if (h >= 1) return `${trim(h, 1)} h`;
  return `${Math.round(h * 60)} min`;
}

function sameAddress(a: string | undefined, b: string | undefined): boolean {
  return !!a && !!b && a.toLowerCase() === b.toLowerCase();
}

function addressOptions(spec: ComponentSpec): string[] {
  const i2c = spec.signal?.i2c;
  if (!i2c) return [];
  const out: string[] = [];
  for (const a of [...(i2c.default_addresses ?? []), ...(i2c.configurable_addresses ?? [])]) {
    if (!out.some((x) => sameAddress(x, a))) out.push(a);
  }
  return out;
}

function normalizeHex(raw: string): string | null {
  const m = raw.trim().match(/^(?:0x)?([0-9a-f]{1,2})$/i);
  if (!m) return null;
  const n = parseInt(m[1], 16);
  if (n < 0x03 || n > 0x77) return null;
  return `0x${n.toString(16).toUpperCase().padStart(2, '0')}`;
}

// ---------------------------------------------------------------------------
// Small controls
// ---------------------------------------------------------------------------

/** Numeric input that only commits on blur / Enter so half-typed values never hit the engine. */
function NumberField({
  value,
  onCommit,
  min,
  max,
  step,
  suffix,
  label,
  className,
}: {
  value: number | undefined;
  onCommit: (value: number) => void;
  min: number;
  max: number;
  step: number;
  suffix: string;
  label: string;
  className?: string;
}) {
  const shown = value === undefined ? '' : trim(value, 3);
  const [draft, setDraft] = useState<{ base: string; text: string }>({ base: shown, text: shown });
  // Re-sync when the value changes from outside (preset click, undo).
  const text = draft.base === shown ? draft.text : shown;
  const commit = () => {
    const parsed = Number(text.replace(',', '.'));
    if (text.trim() === '' || !Number.isFinite(parsed)) {
      setDraft({ base: shown, text: shown });
      return;
    }
    const clamped = Math.min(max, Math.max(min, parsed));
    setDraft({ base: trim(clamped, 3), text: trim(clamped, 3) });
    if (value === undefined || Math.abs(clamped - value) > 1e-9) onCommit(clamped);
  };
  return (
    <label
      className={clsx(
        'inline-flex h-8 items-center overflow-hidden rounded-[5px] border border-line bg-bg focus-within:border-cobalt',
        className,
      )}
    >
      <span className="sr-only">{label}</span>
      <input
        type="number"
        inputMode="decimal"
        min={min}
        max={max}
        step={step}
        value={text}
        onChange={(e) => setDraft({ base: shown, text: e.target.value })}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            commit();
          }
        }}
        className="h-full w-full min-w-0 bg-transparent px-2 text-right font-mono text-[13px] text-ink outline-none [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
      />
      <span className="shrink-0 border-l border-line bg-surface-2 px-1.5 font-mono text-[11.5px] leading-[30px] text-muted">
        {suffix}
      </span>
    </label>
  );
}

function Section({
  icon: Icon,
  title,
  hint,
  children,
}: {
  icon: typeof Zap;
  title: string;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <section className="border-b border-line px-3.5 py-3 last:border-b-0">
      <h4 className="flex items-center gap-1.5 text-[12px] font-semibold tracking-wide text-ink-2 uppercase">
        <Icon size={13} aria-hidden className="text-muted" />
        {title}
      </h4>
      {hint && <p className="mt-0.5 text-[11.5px] leading-snug text-muted">{hint}</p>}
      <div className="mt-2">{children}</div>
    </section>
  );
}

const SEG = 'inline-flex h-7 flex-1 items-center justify-center rounded-[4px] px-1.5 text-[12px] whitespace-nowrap transition-colors';
const SEG_ON = 'bg-surface font-semibold text-ink shadow-[inset_0_0_0_1px_var(--pb-line-strong)]';
const SEG_OFF = 'font-medium text-ink-2 hover:bg-surface hover:text-ink';

// ---------------------------------------------------------------------------
// Popover
// ---------------------------------------------------------------------------

export interface NodeConfiguratorPopoverProps {
  node: BuildNode;
  spec: ComponentSpec | undefined;
  report: ValidationReport;
  onUpdate: (patch: NodeConfigPatch) => void;
  onRemove: () => void;
  onInspect: () => void;
  onClose: () => void;
  className?: string;
}

export function NodeConfiguratorPopover({
  node,
  spec,
  report,
  onUpdate,
  onRemove,
  onInspect,
  onClose,
  className,
}: NodeConfiguratorPopoverProps) {
  const headingId = useId();
  const [customHex, setCustomHex] = useState('');
  const [hexError, setHexError] = useState(false);

  const name = node.label?.trim() || spec?.short_name || 'Unknown part';

  // Output voltage (adjustable regulators, not pass-through switches).
  const out = spec?.power_out;
  const adjustable = !!out?.adjustable && out.topology !== 'switch';
  const vMin = out ? (out.adjustable_min_v ?? out.min_v) : 0;
  const vMax = out ? (out.adjustable_max_v ?? out.max_v) : 0;
  const vNow = node.configured_v_out ?? out?.nominal_v ?? 0;
  const presets = RAIL_PRESETS.filter((v) => v >= vMin - 1e-6 && v <= vMax + 1e-6);

  // Load current / brightness mode.
  const pin = spec?.power_in;
  const loadConfigurable = !!spec && supportsConfiguredLoad(spec);
  const ratedMax = pin?.max_current_ma ?? 0;
  const light = !!spec && isLightSource(spec);
  const modes = loadModes(light);
  const loadNow = node.configured_load_ma;
  const activeMode = node.configured_mode ?? (loadNow === undefined ? 'Datasheet' : 'Custom');

  // I2C address.
  const i2c = spec?.signal?.i2c;
  const addressable = !!i2c && i2c.role !== 'master';
  const addresses = spec ? addressOptions(spec) : [];
  const currentAddress = node.configured_i2c_address ?? i2c?.default_addresses?.[0];

  const configured =
    node.label !== undefined ||
    node.configured_v_out !== undefined ||
    node.configured_i2c_address !== undefined ||
    node.configured_load_ma !== undefined ||
    node.configured_mode !== undefined;

  // Live system readouts so every change shows its effect immediately.
  const tightest = report.powerMetrics
    .filter((m) => m.marginPct !== undefined)
    .reduce<number | undefined>((min, m) => (min === undefined || m.marginPct! < min ? m.marginPct : min), undefined);

  const applyHex = () => {
    const hex = normalizeHex(customHex);
    if (!hex) {
      setHexError(true);
      return;
    }
    setHexError(false);
    setCustomHex('');
    onUpdate({ configured_i2c_address: hex });
  };

  const stopKeys = (e: ReactKeyboardEvent) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      onClose();
    }
  };

  return (
    <section
      role="dialog"
      aria-labelledby={headingId}
      data-canvas-overlay
      onPointerDown={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onDragStart={(e) => e.preventDefault()}
      onKeyDown={stopKeys}
      className={clsx(
        'absolute top-[52px] right-3 z-40 flex max-h-[calc(100%-64px)] w-[min(340px,calc(100%-24px))] flex-col rounded-[6px] border border-line-strong bg-surface text-ink shadow-[0_10px_30px_-8px_rgb(20_24_31/0.28),0_2px_6px_rgb(20_24_31/0.08)] select-none',
        className,
      )}
    >
      <header className="flex items-start gap-2 border-b border-line px-3.5 pt-2.5 pb-2">
        <SlidersHorizontal size={15} className="mt-0.5 shrink-0 text-cobalt" aria-hidden />
        <div className="min-w-0 flex-1">
          <h3 id={headingId} className="truncate text-[13.5px] leading-5 font-semibold">
            Configure {name}
          </h3>
          <p className="truncate text-[11.5px] leading-4 text-muted" title={spec?.name}>
            {spec?.name ?? node.componentId}
          </p>
        </div>
        {spec && (
          <button
            type="button"
            onClick={onInspect}
            title="Open the spec sheet"
            className="inline-flex h-7 shrink-0 items-center gap-1 rounded-[4px] px-1.5 text-[12px] font-medium text-ink-2 hover:bg-surface-2 hover:text-ink"
          >
            <FileText size={13} aria-hidden />
            Specs
          </button>
        )}
        <button
          type="button"
          onClick={onClose}
          aria-label="Close configurator"
          title="Close (Esc)"
          className="-mr-1 flex size-7 shrink-0 items-center justify-center rounded-[4px] text-muted hover:bg-surface-2 hover:text-ink"
        >
          <X size={15} aria-hidden />
        </button>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        <Section icon={Tag} title="Label">
          <input
            type="text"
            value={node.label ?? ''}
            maxLength={48}
            placeholder={spec?.short_name ?? 'Custom label'}
            onChange={(e) => onUpdate({ label: e.target.value === '' ? undefined : e.target.value })}
            aria-label="Custom label"
            className="h-8 w-full rounded-[5px] border border-line bg-bg px-2 text-[13px] text-ink outline-none placeholder:text-muted focus:border-cobalt"
          />
        </Section>

        {adjustable && out && (
          <Section icon={Zap} title="Output voltage" hint={`Adjustable ${trim(vMin)}–${trim(vMax)}V`}>
            <div className="flex items-center gap-2">
              <input
                type="range"
                min={vMin}
                max={vMax}
                step={0.1}
                value={vNow}
                onChange={(e) => onUpdate({ configured_v_out: Number(e.target.value) })}
                aria-label="Output voltage"
                className="min-w-0 flex-1 accent-[var(--pb-amber)]"
              />
              <NumberField
                label="Output voltage in volts"
                value={vNow}
                min={vMin}
                max={vMax}
                step={0.1}
                suffix="V"
                onCommit={(v) => onUpdate({ configured_v_out: v })}
                className="w-[92px] shrink-0"
              />
            </div>
            {presets.length > 0 && (
              <div className="mt-2 flex flex-wrap gap-1" role="group" aria-label="Common rails">
                {presets.map((v) => {
                  const on = Math.abs(vNow - v) < 1e-6;
                  return (
                    <button
                      key={v}
                      type="button"
                      aria-pressed={on}
                      onClick={() => onUpdate({ configured_v_out: v })}
                      className={clsx(
                        'h-7 rounded-full border px-2.5 font-mono text-[12px]',
                        on ? 'border-amber bg-amber-soft font-semibold text-amber' : 'border-line text-ink-2 hover:border-line-strong hover:text-ink',
                      )}
                    >
                      {trim(v)}V
                    </button>
                  );
                })}
              </div>
            )}
          </Section>
        )}

        {loadConfigurable && pin && (
          <Section
            icon={Gauge}
            title={light ? 'Brightness mode' : 'Operating load'}
            hint={`Datasheet: ${fmtMa(pin.typical_current_ma)} typical, ${fmtMa(ratedMax)} max`}
          >
            <div role="radiogroup" aria-label="Operating mode" className="flex gap-0.5 rounded-[6px] border border-line bg-surface-2 p-0.5">
              {modes.map((mode) => {
                const ma = Math.round(ratedMax * mode.fraction);
                const on = activeMode === mode.key;
                return (
                  <button
                    key={mode.key}
                    type="button"
                    role="radio"
                    aria-checked={on}
                    title={`${mode.label}: ${Math.round(mode.fraction * 100)}% of ${fmtMa(ratedMax)} = ${fmtMa(ma)}`}
                    onClick={() => onUpdate({ configured_load_ma: ma, configured_mode: mode.key })}
                    className={clsx(SEG, 'flex-col !h-auto py-1 leading-tight', on ? SEG_ON : SEG_OFF)}
                  >
                    <span>{mode.label}</span>
                    <span className="font-mono text-[10.5px] text-muted">{fmtMa(ma)}</span>
                  </button>
                );
              })}
            </div>
            <div className="mt-2 flex items-center gap-2">
              <span className="text-[12px] text-ink-2">Exact load</span>
              <NumberField
                label="Exact load current in milliamps"
                value={loadNow ?? pin.typical_current_ma}
                min={0}
                max={Math.max(ratedMax * 2, 1)}
                step={1}
                suffix="mA"
                onCommit={(ma) => onUpdate({ configured_load_ma: Math.round(ma * 10) / 10, configured_mode: 'Custom' })}
                className="ml-auto w-[120px]"
              />
            </div>
            <p className="mt-1.5 text-[11.5px] leading-snug text-muted">
              {loadNow === undefined
                ? 'Using datasheet draw.'
                : `Running ${activeMode === 'Custom' ? 'a custom load' : activeMode} at ${fmtMa(loadNow)}${
                    loadNow > ratedMax ? ', above the rated maximum' : ''
                  }.`}{' '}
              {loadNow !== undefined && (
                <button
                  type="button"
                  onClick={() => onUpdate({ configured_load_ma: undefined, configured_mode: undefined })}
                  className="font-medium text-cobalt underline-offset-2 hover:underline"
                >
                  Use datasheet
                </button>
              )}
            </p>
          </Section>
        )}

        {addressable && (
          <Section icon={SlidersHorizontal} title="I2C address" hint={addresses.length > 1 ? 'Strap-selectable on this board' : undefined}>
            {addresses.length > 0 && (
              <div className="flex flex-wrap gap-1" role="radiogroup" aria-label="I2C address">
                {addresses.map((a) => {
                  const on = sameAddress(a, currentAddress);
                  return (
                    <button
                      key={a}
                      type="button"
                      role="radio"
                      aria-checked={on}
                      onClick={() => onUpdate({ configured_i2c_address: a })}
                      className={clsx(
                        'h-7 rounded-[4px] border px-2 font-mono text-[12px]',
                        on ? 'border-cobalt bg-cobalt font-semibold text-on-accent' : 'border-line text-ink-2 hover:border-line-strong hover:text-ink',
                      )}
                    >
                      {a}
                    </button>
                  );
                })}
              </div>
            )}
            <div className="mt-2 flex items-center gap-1.5">
              <input
                type="text"
                value={customHex}
                onChange={(e) => {
                  setCustomHex(e.target.value);
                  setHexError(false);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    applyHex();
                  }
                }}
                placeholder="Custom, e.g. 0x3D"
                aria-label="Custom I2C address"
                aria-invalid={hexError}
                className={clsx(
                  'h-8 min-w-0 flex-1 rounded-[5px] border bg-bg px-2 font-mono text-[12.5px] text-ink outline-none placeholder:font-sans placeholder:text-muted',
                  hexError ? 'border-crimson' : 'border-line focus:border-cobalt',
                )}
              />
              <button
                type="button"
                onClick={applyHex}
                className="h-8 shrink-0 rounded-[5px] border border-line px-2.5 text-[12px] font-semibold text-ink hover:border-line-strong hover:bg-surface-2"
              >
                Set
              </button>
            </div>
            {hexError && <p className="mt-1 text-[11.5px] text-crimson">Use a 7-bit hex address between 0x03 and 0x77.</p>}
          </Section>
        )}

        <Section icon={BatteryMedium} title="Live system impact">
          <dl className="grid grid-cols-3 gap-1.5 text-center">
            <div className="rounded-[5px] bg-surface-2 px-1.5 py-1.5">
              <dt className="text-[10.5px] text-muted">System draw</dt>
              <dd className="font-mono text-[12.5px] font-semibold tabular-nums">{fmtMa(report.totalSystemDrawNominalMa)}</dd>
            </div>
            <div className="rounded-[5px] bg-surface-2 px-1.5 py-1.5">
              <dt className="text-[10.5px] text-muted">Runtime</dt>
              <dd className="font-mono text-[12.5px] font-semibold tabular-nums">
                {report.estimatedRuntimeHours !== undefined ? fmtHours(report.estimatedRuntimeHours) : '—'}
              </dd>
            </div>
            <div className="rounded-[5px] bg-surface-2 px-1.5 py-1.5">
              <dt className="text-[10.5px] text-muted">Tightest margin</dt>
              <dd
                className={clsx(
                  'font-mono text-[12.5px] font-semibold tabular-nums',
                  tightest === undefined ? '' : tightest < 0 ? 'text-crimson' : tightest < 25 ? 'text-amber' : 'text-teal',
                )}
              >
                {tightest !== undefined ? `${trim(tightest, 0)}%` : '—'}
              </dd>
            </div>
          </dl>
        </Section>
      </div>

      <footer className="flex items-center justify-between gap-2 border-t border-line px-3.5 py-2">
        <button
          type="button"
          disabled={!configured}
          onClick={() => onUpdate(RESET_NODE_CONFIG)}
          className="inline-flex h-7 items-center gap-1.5 rounded-[5px] px-2 text-[12px] font-medium text-ink-2 hover:bg-surface-2 hover:text-ink disabled:cursor-not-allowed disabled:opacity-45"
        >
          <RotateCcw size={13} aria-hidden />
          Reset to datasheet defaults
        </button>
        <button
          type="button"
          onClick={onRemove}
          className="inline-flex h-7 items-center gap-1.5 rounded-[5px] px-2 text-[12px] font-semibold text-crimson hover:bg-crimson-soft"
        >
          <Trash2 size={13} aria-hidden />
          Remove
        </button>
      </footer>
    </section>
  );
}

export default NodeConfiguratorPopover;
