'use client';

import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { CircleCheck, CircleHelp, CircleX, ExternalLink, FileText, Plus, TriangleAlert, X } from 'lucide-react';
import { clsx } from 'clsx';
import type {
  CompatibilityFilterResult,
  ComponentCategory,
  ComponentSpec,
  I2CSpec,
  PowerOutputSpec,
  SdkType,
  SwitchDriverSpec,
} from '@/types/schema';
import {
  CATEGORY_ICONS,
  CATEGORY_SINGULAR,
  CONNECTOR_LABELS,
  formatMilliamps,
  formatPrice,
  formatVolts,
  trimNumber,
} from './PartPickerSidebar';

// ---------------------------------------------------------------------------
// Public contract
// ---------------------------------------------------------------------------

export interface ComponentSpecDrawerProps {
  component: ComponentSpec | null;
  compat?: CompatibilityFilterResult;
  onClose: () => void;
  onAddComponent: (component: ComponentSpec) => void;
  onOpenGlossary: (term?: string) => void;
}

/** Glossary keys passed to `onOpenGlossary`. */
const GLOSSARY = {
  logicLevel: 'logic_level',
  vgsThreshold: 'vgs_threshold',
  inrush: 'inrush_current',
  i2cAddress: 'i2c_address',
  flybackDiode: 'flyback_diode',
  pinPitch: 'pin_pitch',
} as const;

const EXIT_MS = 200;

// ---------------------------------------------------------------------------
// Labels
// ---------------------------------------------------------------------------

const TOPOLOGY_LABELS: Record<NonNullable<PowerOutputSpec['topology']>, string> = {
  battery: 'Battery',
  wall: 'Wall adapter',
  usb: 'USB supply',
  boost: 'Boost converter',
  buck: 'Buck converter',
  buck_boost: 'Buck-boost converter',
  ldo: 'Linear regulator (LDO)',
  switch: 'Load switch',
  onboard_reg: 'Onboard regulator',
};

const DRIVER_ROLE_LABELS: Record<SwitchDriverSpec['role'], string> = {
  mosfet_switch: 'MOSFET switch',
  motor_driver: 'Motor driver',
  relay: 'Relay',
  level_shifter: 'Level shifter',
  i2c_mux: 'I2C multiplexer',
};

const I2C_ROLE_LABELS: Record<I2CSpec['role'], string> = {
  master: 'Controller (master)',
  slave: 'Peripheral (slave)',
  mux: 'Multiplexer',
};

const SDK_LABELS: Record<SdkType, string> = {
  Arduino: 'Arduino',
  CircuitPython: 'CircuitPython',
  MicroPython: 'MicroPython',
  'ESP-IDF': 'ESP-IDF',
  RaspberryPiOS: 'Raspberry Pi OS',
  HardwareOnly: 'No code needed',
};

// ---------------------------------------------------------------------------
// Spec rows
// ---------------------------------------------------------------------------

interface SpecRow {
  label: ReactNode;
  value: string;
  /** Numbers and bus values are monospace; plain words are not. */
  mono: boolean;
  tone?: 'warning';
  help?: { term: string; name: string };
}

type RowOptions = Pick<SpecRow, 'tone' | 'help'>;

/** A measured value. Skipped when the spec does not carry it. */
function spec(label: ReactNode, value: string | undefined, options: RowOptions = {}): SpecRow | null {
  return value === undefined ? null : { label, value, mono: true, ...options };
}

/** A worded value such as a role or a connector name. */
function word(label: ReactNode, value: string | undefined, options: RowOptions = {}): SpecRow | null {
  return value === undefined ? null : { label, value, mono: false, ...options };
}

function flag(label: ReactNode, value: boolean | undefined, options: RowOptions = {}): SpecRow | null {
  return value === undefined ? null : { label, value: value ? 'Yes' : 'No', mono: false, ...options };
}

function compact(rows: Array<SpecRow | null>): SpecRow[] {
  return rows.filter((row): row is SpecRow => row !== null);
}

function volts(value: number | undefined): string | undefined {
  return value === undefined ? undefined : formatVolts(value);
}

function milliamps(value: number | undefined): string | undefined {
  return value === undefined ? undefined : formatMilliamps(value);
}

function unit(value: number | undefined, suffix: string): string | undefined {
  return value === undefined ? undefined : `${trimNumber(value)}${suffix}`;
}

function count(value: number | undefined): string | undefined {
  return value === undefined ? undefined : String(value);
}

function powerInputRows(component: ComponentSpec): SpecRow[] {
  const p = component.power_in;
  if (!p) return [];
  return compact([
    spec('Min voltage', volts(p.min_v)),
    spec('Nominal voltage', volts(p.nominal_v)),
    spec('Max voltage', volts(p.max_v)),
    spec('Typical current', milliamps(p.typical_current_ma)),
    spec('Max current', milliamps(p.max_current_ma)),
    spec('Idle current', milliamps(p.idle_current_ma)),
    spec('Inrush multiplier', p.inrush_multiplier === undefined ? undefined : `×${trimNumber(p.inrush_multiplier)}`, {
      help: { term: GLOSSARY.inrush, name: 'inrush' },
    }),
    spec('LED forward voltage', volts(p.forward_voltage_v)),
    flag('Needs current limiting', p.requires_current_limiting),
    flag('Polarity protected', p.polarity_protected, {
      tone: p.polarity_protected === false ? 'warning' : undefined,
    }),
    flag('Inductive load', p.is_inductive, {
      help: p.is_inductive ? { term: GLOSSARY.flybackDiode, name: 'a flyback diode' } : undefined,
    }),
    flag('Accepts raw battery', p.accepts_raw_battery),
    word('Connector', p.connector ? CONNECTOR_LABELS[p.connector] : undefined),
  ]);
}

function powerOutputRows(component: ComponentSpec): SpecRow[] {
  const o = component.power_out;
  if (!o) return [];

  let adjustable: string | undefined;
  if (o.adjustable === true) {
    adjustable =
      o.adjustable_min_v !== undefined && o.adjustable_max_v !== undefined
        ? `${trimNumber(o.adjustable_min_v)}–${trimNumber(o.adjustable_max_v)}V`
        : 'Yes';
  } else if (o.adjustable === false) {
    adjustable = 'Fixed';
  }

  return compact([
    word('Topology', o.topology ? TOPOLOGY_LABELS[o.topology] : undefined),
    spec('Nominal voltage', volts(o.nominal_v)),
    spec('Voltage range', o.min_v !== o.max_v ? `${trimNumber(o.min_v)}–${trimNumber(o.max_v)}V` : undefined),
    adjustable === undefined
      ? null
      : { label: 'Adjustable', value: adjustable, mono: o.adjustable === true && adjustable !== 'Yes' },
    spec('Sag min voltage', volts(o.sag_min_v)),
    spec('Max current', milliamps(o.max_current_ma)),
    spec('Peak current', milliamps(o.peak_current_ma)),
    spec('Efficiency', unit(o.efficiency_pct, '%')),
    spec('Capacity', unit(o.capacity_mah, 'mAh')),
    spec('C-rating', unit(o.c_rating, 'C')),
    word('Polarity', o.polarity === undefined ? undefined : o.polarity === 'reversed' ? 'Reversed' : 'Standard', {
      tone: o.polarity === 'reversed' ? 'warning' : undefined,
    }),
    flag('Negative rail', o.dual_rail_negative),
    word('Connector', o.connector ? CONNECTOR_LABELS[o.connector] : undefined),
  ]);
}

function driverRows(component: ComponentSpec): SpecRow[] {
  const d = component.driver;
  if (!d) return [];
  return compact([
    word('Role', DRIVER_ROLE_LABELS[d.role]),
    spec('Channels', count(d.channels)),
    spec('Max load voltage', volts(d.max_load_v)),
    spec('Max load current', milliamps(d.max_load_current_ma)),
    spec(
      <>
        Min gate logic voltage{' '}
        <span className="font-mono text-xs whitespace-nowrap text-muted">
          V<sub>GS(th)</sub>
        </span>
      </>,
      volts(d.min_gate_logic_v),
      { help: { term: GLOSSARY.vgsThreshold, name: 'Vgs threshold' } },
    ),
    spec('Max gate logic voltage', volts(d.max_gate_logic_v)),
    word('Flyback diode', d.has_flyback_diode === undefined ? undefined : d.has_flyback_diode ? 'Built in' : 'Not included', {
      tone: d.has_flyback_diode === false ? 'warning' : undefined,
      help: { term: GLOSSARY.flybackDiode, name: 'a flyback diode' },
    }),
    flag('PWM capable', d.pwm_capable),
  ]);
}

function signalRows(component: ComponentSpec): SpecRow[] {
  const s = component.signal;
  if (!s) return [];
  const i2c = s.i2c;

  let pullups: string | undefined;
  if (i2c?.has_onboard_pullups) pullups = 'On board';
  else if (i2c?.requires_pullups) pullups = 'External needed';
  else if (i2c?.has_onboard_pullups === false) pullups = 'None on board';

  return compact([
    spec('Logic level', volts(s.logic_level_v), { help: { term: GLOSSARY.logicLevel, name: 'logic level' } }),
    flag('5V tolerant', s.five_v_tolerant),
    spec('GPIO pins', count(s.gpio_count)),
    spec('PWM outputs', count(s.pwm_count)),
    spec('ADC inputs', count(s.adc_count)),
    spec('SPI buses', count(s.spi_count)),
    spec('UART ports', count(s.uart_count)),
    spec('Per-pin max current', milliamps(s.gpio_max_ma)),
    spec('Needs GPIO pins', count(s.requires_gpio)),
    spec('Needs PWM pins', count(s.requires_pwm)),
    spec('Needs ADC pins', count(s.requires_adc)),
    flag('Needs an SPI bus', s.requires_spi),
    flag('Needs a UART', s.requires_uart),
    spec('Protocols', s.protocols?.length ? s.protocols.join(', ') : undefined),
    word('I2C role', i2c ? I2C_ROLE_LABELS[i2c.role] : undefined),
    spec('I2C address', i2c?.default_addresses?.length ? i2c.default_addresses.join(', ') : undefined, {
      help: { term: GLOSSARY.i2cAddress, name: 'an I2C address' },
    }),
    spec(
      'Selectable addresses',
      i2c?.configurable_addresses?.length ? i2c.configurable_addresses.join(', ') : undefined,
    ),
    spec('Mux channels', count(i2c?.channels)),
    spec('I2C buses', count(i2c?.bus_count)),
    word('I2C pull-ups', pullups),
  ]);
}

function mechanicalRows(component: ComponentSpec): SpecRow[] {
  const m = component.mechanical;
  const [length, width, height] = m.dimensions_mm;
  const hasDimensions = [length, width, height].some((side) => side > 0);
  return compact([
    spec(
      'Dimensions L×W×H',
      hasDimensions ? `${trimNumber(length)} × ${trimNumber(width)} × ${trimNumber(height)}mm` : undefined,
    ),
    spec('Weight', m.weight_g > 0 ? unit(m.weight_g, 'g') : undefined),
    spec('Pin pitch', unit(m.pin_pitch_mm, 'mm'), { help: { term: GLOSSARY.pinPitch, name: 'pin pitch' } }),
    flag('Breadboard friendly', m.breadboard_friendly),
    spec('Mounting holes', unit(m.mounting_holes_mm, 'mm')),
    spec('Outer diameter', unit(m.outer_diameter_mm, 'mm')),
    spec('Inner diameter', unit(m.inner_diameter_mm, 'mm')),
    flag('Perfboard', m.is_perfboard),
  ]);
}

// ---------------------------------------------------------------------------
// Pieces
// ---------------------------------------------------------------------------

function safeHref(url: string | undefined): string | undefined {
  return url && /^https?:\/\//i.test(url) ? url : undefined;
}

function SpecTable({
  title,
  rows,
  onOpenGlossary,
}: {
  title: string;
  rows: SpecRow[];
  onOpenGlossary: (term?: string) => void;
}) {
  if (rows.length === 0) return null;
  return (
    <section className="overflow-hidden rounded-md border border-line">
      <h3 className="border-b border-line bg-surface-2 px-3 py-1.5 text-[13px] font-semibold text-ink">{title}</h3>
      <dl className="divide-y divide-line">
        {rows.map((row, index) => (
          <div key={index} className="flex min-w-0 items-baseline justify-between gap-4 px-3 py-1.5">
            <dt className="flex min-w-0 items-center gap-1 text-[13px] text-ink-2">
              <span className="min-w-0">{row.label}</span>
              {row.help ? (
                <button
                  type="button"
                  onClick={() => onOpenGlossary(row.help?.term)}
                  aria-label={`What is ${row.help.name}?`}
                  title={`What is ${row.help.name}?`}
                  className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted hover:text-cobalt"
                >
                  <CircleHelp className="size-3.5" aria-hidden="true" />
                </button>
              ) : null}
            </dt>
            <dd
              className={clsx(
                'max-w-[60%] min-w-0 text-right text-[13px] break-words',
                row.mono ? 'font-mono tabular-nums' : 'font-medium',
                row.tone === 'warning' ? 'text-amber' : 'text-ink',
              )}
            >
              {row.value}
            </dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

function PartPhoto({ src, category }: { src: string | undefined; category: ComponentCategory }) {
  const [failed, setFailed] = useState(false);
  const Icon = CATEGORY_ICONS[category];
  const href = safeHref(src);

  if (!href || failed) {
    return (
      <div className="bg-drafting-grid flex size-[72px] shrink-0 items-center justify-center rounded-md border border-line text-muted">
        <Icon className="size-7" strokeWidth={1.5} aria-hidden="true" />
      </div>
    );
  }
  return (
    // The title sits right next to the photo, so the image itself is decorative.
    <img
      src={href}
      alt=""
      loading="lazy"
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
      className="size-[72px] shrink-0 rounded-md border border-line bg-white object-contain"
    />
  );
}

function Verdict({ compat }: { compat: CompatibilityFilterResult }) {
  const styles = {
    compatible: {
      Icon: CircleCheck,
      title: 'Compatible with this build',
      box: 'border-[#15803D]/30 bg-[#E9F6EE] dark:border-[#3FB950]/30 dark:bg-[#12301C]',
      text: 'text-[#15803D] dark:text-[#3FB950]',
    },
    needs_bridge: {
      Icon: TriangleAlert,
      title: compat.requiredBridgeHint || 'Needs a bridge part',
      box: 'border-amber/30 bg-amber-soft',
      text: 'text-amber',
    },
    incompatible: {
      Icon: CircleX,
      title: 'Not compatible with this build',
      box: 'border-crimson/30 bg-crimson-soft',
      text: 'text-crimson',
    },
  }[compat.status];
  const { Icon } = styles;

  return (
    <div className={clsx('flex min-w-0 items-start gap-2 rounded-md border px-3 py-2.5', styles.box)}>
      <Icon className={clsx('mt-0.5 size-4 shrink-0', styles.text)} aria-hidden="true" />
      <div className="min-w-0">
        <p className={clsx('text-[13px] font-semibold', styles.text)}>{styles.title}</p>
        {compat.reason ? <p className="mt-0.5 text-[13px] break-words text-ink-2">{compat.reason}</p> : null}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Drawer
// ---------------------------------------------------------------------------

interface Shown {
  component: ComponentSpec;
  compat: CompatibilityFilterResult | undefined;
}

export function ComponentSpecDrawer({
  component,
  compat,
  onClose,
  onAddComponent,
  onOpenGlossary,
}: ComponentSpecDrawerProps) {
  const titleId = useId();
  const panelRef = useRef<HTMLElement>(null);
  // Keeps the last part on screen while the panel slides out.
  const [lingering, setLingering] = useState<Shown | null>(null);
  const isOpen = component !== null;

  useEffect(() => {
    if (component) {
      setLingering({ component, compat });
      return undefined;
    }
    const timer = window.setTimeout(() => setLingering(null), EXIT_MS);
    return () => window.clearTimeout(timer);
  }, [component, compat]);

  // Move focus into the sheet when it opens and hand it back when it closes.
  useEffect(() => {
    if (!isOpen) return undefined;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const panel = panelRef.current;
    panel?.focus({ preventScroll: true });
    return () => {
      const active = document.activeElement;
      const focusWasInside = !active || active === document.body || Boolean(panel?.contains(active));
      if (focusWasInside && opener?.isConnected) opener.focus({ preventScroll: true });
    };
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      // A modal dialog on top (glossary, import) handles its own Escape.
      if (document.querySelector('dialog[open]')) return;
      onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [isOpen, onClose]);

  const shown: Shown | null = component ? { component, compat } : lingering;
  if (!shown) return null;

  const part = shown.component;
  const closing = !isOpen;
  const CategoryIcon = CATEGORY_ICONS[part.category];
  const price = formatPrice(part.price_usd);
  const distributorUrl = safeHref(part.purchase_url);
  const datasheetUrl = safeHref(part.datasheet_url);
  const badge = part.source_badge;
  const showManufacturer =
    part.manufacturer.trim() !== '' && part.manufacturer.trim().toLowerCase() !== badge?.toLowerCase();

  const sections = [
    { title: 'Power input', rows: powerInputRows(part) },
    { title: 'Power output', rows: powerOutputRows(part) },
    { title: 'Driver / switch', rows: driverRows(part) },
    { title: 'Logic & signals', rows: signalRows(part) },
    { title: 'Mechanical', rows: mechanicalRows(part) },
  ].filter((section) => section.rows.length > 0);

  return (
    <div className="pointer-events-none fixed inset-0 z-40 flex items-end justify-end sm:items-stretch">
      <div
        aria-hidden="true"
        onClick={onClose}
        className={clsx(
          'absolute inset-0 bg-[#0D1117]/45 transition-opacity duration-200 sm:hidden starting:opacity-0',
          closing ? 'opacity-0' : 'pointer-events-auto',
        )}
      />

      <aside
        ref={panelRef}
        role="dialog"
        aria-modal="false"
        aria-labelledby={titleId}
        aria-hidden={closing || undefined}
        tabIndex={-1}
        className={clsx(
          'relative flex h-[92dvh] w-full min-w-0 flex-col rounded-t-xl border-t border-line bg-surface font-sans text-ink shadow-xl focus:outline-none',
          'sm:h-full sm:w-[28rem] sm:max-w-[calc(100vw-3rem)] sm:rounded-none sm:border-t-0 sm:border-l',
          'transition-transform duration-200 ease-out',
          'starting:translate-y-full sm:starting:translate-x-full sm:starting:translate-y-0',
          closing ? 'translate-y-full sm:translate-x-full sm:translate-y-0' : 'pointer-events-auto',
        )}
      >
        <header className="shrink-0 border-b border-line px-4 pt-3 pb-4">
          <div className="flex items-center justify-between gap-2">
            <p className="flex min-w-0 items-center gap-1.5 text-xs font-medium text-muted">
              <CategoryIcon className="size-3.5 shrink-0" aria-hidden="true" />
              <span className="truncate">{CATEGORY_SINGULAR[part.category]} spec sheet</span>
            </p>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close spec sheet"
              className="-mr-1.5 inline-flex size-9 shrink-0 cursor-pointer items-center justify-center rounded text-muted hover:bg-surface-2 hover:text-ink"
            >
              <X className="size-4" aria-hidden="true" />
            </button>
          </div>

          <div className="mt-1 flex min-w-0 items-start gap-3">
            <PartPhoto key={part.id} src={part.image_url} category={part.category} />
            <div className="min-w-0 flex-1">
              <h2 id={titleId} className="text-base leading-snug font-semibold break-words text-ink">
                {part.name}
              </h2>
              <p className="mt-1 flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-muted">
                {showManufacturer ? <span className="max-w-full truncate">{part.manufacturer}</span> : null}
                {badge ? (
                  <span
                    className={clsx(
                      'shrink-0 rounded-sm border px-1 text-[11px] leading-4 font-medium',
                      badge === 'Imported' ? 'border-cobalt/40 bg-cobalt-soft text-cobalt' : 'border-line text-ink-2',
                    )}
                  >
                    {badge}
                  </span>
                ) : null}
                {part.sku ? (
                  <span className="max-w-full truncate">
                    SKU <span className="font-mono text-ink-2">{part.sku}</span>
                  </span>
                ) : null}
              </p>
              {price ? (
                <p className="mt-1.5 font-mono text-lg leading-none font-semibold text-ink tabular-nums">{price}</p>
              ) : (
                <p className="mt-1.5 text-xs text-muted">No price on file</p>
              )}
            </div>
          </div>

          <div className="mt-3 flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => onAddComponent(part)}
              className="inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-md bg-teal pr-3.5 pl-3 text-[13px] font-semibold text-on-accent hover:brightness-110"
            >
              <Plus className="size-4" aria-hidden="true" />
              Add to build
            </button>
            {distributorUrl ? (
              <a
                href={distributorUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex h-9 items-center gap-1.5 rounded-md border border-line px-2.5 text-[13px] font-medium text-ink hover:border-line-strong hover:bg-surface-2"
              >
                View distributor page
                <ExternalLink className="size-3.5 text-muted" aria-hidden="true" />
                <span className="sr-only">(opens in a new tab)</span>
              </a>
            ) : null}
            {datasheetUrl ? (
              <a
                href={datasheetUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex h-9 items-center gap-1.5 rounded-md border border-line px-2.5 text-[13px] font-medium text-ink hover:border-line-strong hover:bg-surface-2"
              >
                <FileText className="size-3.5 text-muted" aria-hidden="true" />
                Datasheet
                <span className="sr-only">(opens in a new tab)</span>
              </a>
            ) : null}
          </div>
        </header>

        <div
          key={part.id}
          className="min-h-0 flex-1 space-y-4 overflow-x-hidden overflow-y-auto overscroll-contain px-4 pt-4 pb-6"
        >
          {shown.compat ? <Verdict compat={shown.compat} /> : null}

          {part.description ? (
            <p className="text-[13px] leading-relaxed break-words text-ink-2">{part.description}</p>
          ) : null}

          {sections.map((section) => (
            <SpecTable key={section.title} title={section.title} rows={section.rows} onOpenGlossary={onOpenGlossary} />
          ))}

          {sections.length === 0 ? (
            <p className="rounded-md border border-dashed border-line px-3 py-3 text-[13px] text-ink-2">
              No electrical or mechanical specs are on file for this part, so the checker cannot verify it.
            </p>
          ) : null}

          <section className="overflow-hidden rounded-md border border-line">
            <h3 className="border-b border-line bg-surface-2 px-3 py-1.5 text-[13px] font-semibold text-ink">
              Software / SDKs
            </h3>
            {part.supported_sdks.length > 0 ? (
              <ul className="flex flex-wrap gap-1.5 px-3 py-2.5">
                {part.supported_sdks.map((sdk) => (
                  <li
                    key={sdk}
                    className="rounded-full border border-line bg-surface-2 px-2.5 py-0.5 text-xs font-medium text-ink-2"
                  >
                    {SDK_LABELS[sdk] ?? sdk}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="px-3 py-2.5 text-[13px] text-muted">No SDK support is listed for this part.</p>
            )}
          </section>

          {part.notes ? (
            <section className="border-l-2 border-cobalt pl-3">
              <h3 className="text-[13px] font-semibold text-ink">Bench notes</h3>
              <p className="mt-0.5 text-[13px] leading-relaxed break-words text-ink-2">{part.notes}</p>
            </section>
          ) : null}
        </div>
      </aside>
    </div>
  );
}

export default ComponentSpecDrawer;
