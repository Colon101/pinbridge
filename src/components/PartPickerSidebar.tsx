'use client';

import { memo, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  Activity,
  BatteryCharging,
  Cable,
  Cog,
  ChevronDown,
  Cpu,
  FileText,
  Flashlight,
  Globe,
  Loader2,
  Joystick,
  Link as LinkIcon,
  Monitor,
  Plus,
  Ruler,
  Search,
  SlidersHorizontal,
  Thermometer,
  ToggleLeft,
  X,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import { clsx } from 'clsx';
import type {
  BuildProject,
  CompatibilityFilterResult,
  ComponentCategory,
  ComponentSpec,
  ConnectorType,
} from '@/types/schema';
import { evaluateCatalogCompatibility } from '@/engine';

// ---------------------------------------------------------------------------
// Shared presentation helpers (also used by ImportPartModal and ComponentSpecDrawer)
// ---------------------------------------------------------------------------

/** Plural labels, used for filter pills. */
export const CATEGORY_LABELS: Record<ComponentCategory, string> = {
  power_source: 'Power',
  regulator: 'Regulators',
  driver: 'Drivers',
  mcu: 'MCUs',
  sensor: 'Sensors',
  display: 'Displays',
  actuator: 'Actuators',
  input: 'Inputs',
  bridge: 'Bridges',
  passive: 'Passives',
  mechanical: 'Mechanical',
};

/** Singular labels, used when describing one part. */
export const CATEGORY_SINGULAR: Record<ComponentCategory, string> = {
  power_source: 'Power source',
  regulator: 'Regulator',
  driver: 'Driver',
  mcu: 'Microcontroller',
  sensor: 'Sensor',
  display: 'Display',
  actuator: 'Actuator',
  input: 'Input',
  bridge: 'Bridge',
  passive: 'Passive',
  mechanical: 'Mechanical part',
};

export const CATEGORY_ICONS: Record<ComponentCategory, LucideIcon> = {
  power_source: BatteryCharging,
  regulator: Zap,
  driver: ToggleLeft,
  mcu: Cpu,
  sensor: Thermometer,
  display: Monitor,
  actuator: Cog,
  input: Joystick,
  bridge: Cable,
  passive: Activity,
  mechanical: Ruler,
};

export const CONNECTOR_LABELS: Record<ConnectorType, string> = {
  jst_ph_2pin: 'JST-PH',
  jst_ph_2pin_reversed: 'JST-PH reversed',
  jst_xh_2pin: 'JST-XH',
  jst_sh_stemma_qt: 'STEMMA QT',
  header_2_54mm: '2.54mm header',
  header_2_00mm: '2.00mm header',
  usb_c: 'USB-C',
  barrel_jack_5_5mm: '5.5mm barrel',
  screw_terminal: 'Screw terminal',
  solder_pads: 'Solder pads',
  bare_leads: 'Bare leads',
  servo_3pin: 'Servo 3-pin',
  smd_only: 'SMD only',
};

/** 3.30 -> "3.3", 5 -> "5", 0.125 -> "0.13" */
export function trimNumber(value: number, digits = 2): string {
  return Number(value.toFixed(digits)).toString();
}

export function formatVolts(volts: number): string {
  return `${trimNumber(volts)}V`;
}

export function formatMilliamps(milliamps: number): string {
  return milliamps >= 1000 ? `${trimNumber(milliamps / 1000)}A` : `${trimNumber(milliamps, 1)}mA`;
}

/** Returns null when a part has no usable price (imported parts often don't). */
export function formatPrice(usd: number): string | null {
  return Number.isFinite(usd) && usd > 0 ? `$${usd.toFixed(2)}` : null;
}

// ---------------------------------------------------------------------------
// Props
// ---------------------------------------------------------------------------

export interface PartPickerSidebarProps {
  /** Every part the app can resolve locally (curated + imported + cached remote). Offline fallback. */
  catalog: ComponentSpec[];
  /** The person's own imported parts: always searched locally and listed first. */
  pinnedParts?: ComponentSpec[];
  /** Compatibility for `catalog`; remote pages get their own live evaluation. */
  compatMap: Record<string, CompatibilityFilterResult>;
  project: BuildProject;
  onAddComponent: (component: ComponentSpec) => void;
  onInspectComponent: (component: ComponentSpec) => void;
  onOpenImportModal: () => void;
}

type StatusFilter = 'all' | 'compatible' | 'needs_bridge';
type ChipKey = ComponentCategory | 'all' | 'flashlight';
type SourceKey = 'all' | 'curated' | 'Parametrek' | 'Adafruit' | 'LCSC' | 'Pololu' | 'SparkFun';
type LogicKey = 'any' | '3.3' | '5';
type ProtocolKey = 'any' | 'I2C' | 'SPI' | 'UART' | 'PWM';
type SortKey = 'relevance' | 'price_asc' | 'price_desc' | 'current_desc';

interface Filters {
  source: SourceKey;
  minV: string;
  maxV: string;
  maxPrice: string;
  logicV: LogicKey;
  protocol: ProtocolKey;
  sort: SortKey;
}

const DEFAULT_FILTERS: Filters = {
  source: 'all',
  minV: '',
  maxV: '',
  maxPrice: '',
  logicV: 'any',
  protocol: 'any',
  sort: 'relevance',
};

interface IndexedPart {
  part: ComponentSpec;
  haystack: string;
  tags: string[];
}

/** `/api/catalog` response contract. */
interface CatalogResponse {
  total: number;
  filteredCount: number;
  page: number;
  limit: number;
  hasMore: boolean;
  items: ComponentSpec[];
  facets?: { categories?: Record<string, number>; sources?: Record<string, number> };
  liveResults?: ComponentSpec[];
}

const PAGE_SIZE = 40;
const NO_PARTS: ComponentSpec[] = [];
const DEBOUNCE_MS = 160;

const CHIP_ORDER: ComponentCategory[] = [
  'power_source',
  'regulator',
  'driver',
  'mcu',
  'sensor',
  'display',
  'actuator',
  'input',
  'bridge',
  'mechanical',
  'passive',
];

const SOURCE_OPTIONS: Array<{ value: SourceKey; label: string }> = [
  { value: 'all', label: 'All' },
  { value: 'curated', label: 'Curated' },
  { value: 'Parametrek', label: 'Parametrek' },
  { value: 'Adafruit', label: 'Adafruit' },
  { value: 'LCSC', label: 'LCSC' },
  { value: 'Pololu', label: 'Pololu' },
  { value: 'SparkFun', label: 'SparkFun' },
];

const LOGIC_OPTIONS: Array<{ value: LogicKey; label: string }> = [
  { value: 'any', label: 'Any' },
  { value: '3.3', label: '3.3V' },
  { value: '5', label: '5V' },
];

const PROTOCOL_OPTIONS: Array<{ value: ProtocolKey; label: string }> = [
  { value: 'any', label: 'Any' },
  { value: 'I2C', label: 'I2C' },
  { value: 'SPI', label: 'SPI' },
  { value: 'UART', label: 'UART' },
  { value: 'PWM', label: 'PWM' },
];

const SORT_OPTIONS: Array<{ value: SortKey; label: string }> = [
  { value: 'relevance', label: 'Best match' },
  { value: 'price_asc', label: 'Price ↑' },
  { value: 'price_desc', label: 'Price ↓' },
  { value: 'current_desc', label: 'Current ↓' },
];

const PASS_TEXT = 'text-[#15803D] dark:text-[#3FB950]';
const PASS_BG = 'bg-[#15803D] dark:bg-[#3FB950]';

const REMOTE_BADGES = new Set<ComponentSpec['source_badge']>(['LCSC', 'Parametrek', 'Imported']);

// ---------------------------------------------------------------------------
// Indexing & local (offline) querying
// ---------------------------------------------------------------------------

function buildSpecTags(part: ComponentSpec): string[] {
  const tags: string[] = [];
  const { power_in: powerIn, power_out: powerOut, driver, signal } = part;

  if (powerOut) {
    tags.push(
      powerOut.capacity_mah
        ? `${formatVolts(powerOut.nominal_v)} ${trimNumber(powerOut.capacity_mah, 0)}mAh`
        : `${formatVolts(powerOut.nominal_v)} ${formatMilliamps(powerOut.max_current_ma)} out`,
    );
  }

  if (powerIn) {
    if (powerOut) {
      tags.push(
        powerIn.min_v === powerIn.max_v
          ? `${formatVolts(powerIn.nominal_v)} in`
          : `${trimNumber(powerIn.min_v)}–${trimNumber(powerIn.max_v)}V in`,
      );
    } else {
      const current = powerIn.typical_current_ma > 0 ? powerIn.typical_current_ma : powerIn.max_current_ma;
      tags.push(
        current > 0 ? `${formatVolts(powerIn.nominal_v)} ${formatMilliamps(current)}` : formatVolts(powerIn.nominal_v),
      );
    }
  }

  if (driver) {
    tags.push(`${formatVolts(driver.max_load_v)} ${formatMilliamps(driver.max_load_current_ma)} load`);
  }

  if (
    signal?.logic_level_v !== undefined &&
    (part.category === 'mcu' || !powerIn || powerIn.nominal_v !== signal.logic_level_v)
  ) {
    tags.push(`${formatVolts(signal.logic_level_v)} logic`);
  }

  if (signal?.i2c) {
    const addresses = signal.i2c.default_addresses ?? [];
    if (addresses.length === 0) tags.push('I2C');
    else tags.push(`I2C ${addresses[0]}${addresses.length > 1 ? ` +${addresses.length - 1}` : ''}`);
  } else if (signal?.protocols) {
    for (const protocol of signal.protocols.filter((p) => p !== 'GPIO').slice(0, 2)) tags.push(protocol);
  }

  if (powerIn?.is_inductive) tags.push('Inductive');

  const connector = powerIn?.connector ?? powerOut?.connector;
  if (connector) tags.push(CONNECTOR_LABELS[connector]);
  else if (part.mechanical?.pin_pitch_mm) tags.push(`${trimNumber(part.mechanical.pin_pitch_mm)}mm`);

  return tags.slice(0, 4);
}

function buildHaystack(part: ComponentSpec, tags: string[]): string {
  const { power_in: powerIn, power_out: powerOut, signal } = part;
  const words: Array<string | undefined> = [
    part.name,
    part.short_name,
    part.manufacturer,
    part.sku,
    part.source_badge,
    part.subcategory,
    part.description,
    CATEGORY_LABELS[part.category],
    CATEGORY_SINGULAR[part.category],
    ...(part.tags ?? []),
    ...tags,
    ...(part.supported_sdks ?? []),
    ...(signal?.protocols ?? []),
    ...(signal?.i2c ? ['i2c', ...(signal.i2c.default_addresses ?? []), ...(signal.i2c.configurable_addresses ?? [])] : []),
    powerIn ? formatVolts(powerIn.nominal_v) : undefined,
    powerOut ? formatVolts(powerOut.nominal_v) : undefined,
    powerOut?.topology,
    signal?.logic_level_v !== undefined ? formatVolts(signal.logic_level_v) : undefined,
    signal?.five_v_tolerant ? '5v tolerant' : undefined,
  ];
  return words
    .filter((word): word is string => Boolean(word))
    .join(' ')
    .toLowerCase();
}

function indexPart(part: ComponentSpec): IndexedPart {
  const tags = buildSpecTags(part);
  return { part, tags, haystack: buildHaystack(part, tags) };
}

function isFlashlight(entry: IndexedPart): boolean {
  if (entry.part.subcategory?.toLowerCase() === 'flashlight') return true;
  return /flashlight|torch|headlamp|spotlight/.test(entry.haystack);
}

function voltageRange(part: ComponentSpec): [number, number] | null {
  const ranges: Array<[number, number]> = [];
  if (part.power_in) ranges.push([part.power_in.min_v, part.power_in.max_v]);
  if (part.power_out) ranges.push([part.power_out.min_v, part.power_out.max_v]);
  if (!ranges.length) return null;
  return [Math.min(...ranges.map((r) => r[0])), Math.max(...ranges.map((r) => r[1]))];
}

function peakCurrent(part: ComponentSpec): number {
  return Math.max(
    part.power_out?.max_current_ma ?? 0,
    part.power_in?.max_current_ma ?? 0,
    part.driver?.max_load_current_ma ?? 0,
  );
}

function parseNum(raw: string): number | undefined {
  if (raw.trim() === '') return undefined;
  const n = Number(raw.replace(',', '.'));
  return Number.isFinite(n) ? n : undefined;
}

function matchesFilters(entry: IndexedPart, tokens: string[], chip: ChipKey, f: Filters): boolean {
  const { part } = entry;
  if (chip === 'flashlight' ? !isFlashlight(entry) : chip !== 'all' && part.category !== chip) return false;
  if (f.source === 'curated' ? REMOTE_BADGES.has(part.source_badge) : f.source !== 'all' && part.source_badge !== f.source) {
    return false;
  }
  const minV = parseNum(f.minV);
  const maxV = parseNum(f.maxV);
  if (minV !== undefined || maxV !== undefined) {
    const range = voltageRange(part);
    if (!range) return false;
    if (minV !== undefined && range[1] < minV) return false;
    if (maxV !== undefined && range[0] > maxV) return false;
  }
  const maxPrice = parseNum(f.maxPrice);
  if (maxPrice !== undefined && !(part.price_usd > 0 && part.price_usd <= maxPrice)) return false;
  if (f.logicV !== 'any') {
    const want = Number(f.logicV);
    const logic = part.signal?.logic_level_v;
    const ok = (logic !== undefined && Math.abs(logic - want) < 0.25) || (want === 5 && !!part.signal?.five_v_tolerant);
    if (!ok) return false;
  }
  if (f.protocol !== 'any') {
    const protocols = part.signal?.protocols ?? [];
    const ok = protocols.includes(f.protocol) || (f.protocol === 'I2C' && !!part.signal?.i2c);
    if (!ok) return false;
  }
  return tokens.every((token) => entry.haystack.includes(token));
}

function sortEntries(entries: IndexedPart[], sort: SortKey): IndexedPart[] {
  if (sort === 'relevance') return entries;
  const priced = (p: ComponentSpec, fallback: number) => (p.price_usd > 0 ? p.price_usd : fallback);
  const out = [...entries];
  if (sort === 'price_asc') out.sort((a, b) => priced(a.part, Infinity) - priced(b.part, Infinity));
  else if (sort === 'price_desc') out.sort((a, b) => priced(b.part, -1) - priced(a.part, -1));
  else out.sort((a, b) => peakCurrent(b.part) - peakCurrent(a.part));
  return out;
}

function catalogUrl(params: Record<string, string>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== '') sp.set(k, v);
  return `/api/catalog?${sp.toString()}`;
}

function isCatalogResponse(v: unknown): v is CatalogResponse {
  return !!v && typeof v === 'object' && Array.isArray((v as CatalogResponse).items);
}

/** Drops malformed items so one bad row from the server can never crash the list or the engine. */
function sanitizeItems(items: unknown[]): ComponentSpec[] {
  return items.filter(
    (p): p is ComponentSpec =>
      !!p &&
      typeof p === 'object' &&
      typeof (p as ComponentSpec).id === 'string' &&
      typeof (p as ComponentSpec).name === 'string' &&
      typeof (p as ComponentSpec).category === 'string' &&
      !!(p as ComponentSpec).mechanical,
  );
}

function formatTotal(count: number): string {
  if (count >= 1000) return `${(Math.floor(count / 100) * 100).toLocaleString('en-US')}+`;
  return String(count);
}

function dedupe(parts: ComponentSpec[]): ComponentSpec[] {
  const seen = new Set<string>();
  return parts.filter((p) => (seen.has(p.id) ? false : (seen.add(p.id), true)));
}

const STATUS_RANK: Record<CompatibilityFilterResult['status'], number> = {
  compatible: 0,
  needs_bridge: 2,
  incompatible: 3,
};

function statusRank(compat: CompatibilityFilterResult | undefined): number {
  return compat ? STATUS_RANK[compat.status] : 1;
}

// ---------------------------------------------------------------------------
// Row pieces
// ---------------------------------------------------------------------------

/** Engine reasons are "clause; clause; clause". The first clause is the headline. */
function headline(reason: string): string {
  return reason.split(';')[0].trim();
}

function CompatIndicator({
  compat,
  quiet,
}: {
  compat: CompatibilityFilterResult | undefined;
  /** Skip the caption for plain "compatible" results, e.g. while the build is still empty. */
  quiet: boolean;
}) {
  if (!compat) return <span className="min-w-0 flex-1" />;
  const hints = compat.requiredBridgeHint
    ? compat.requiredBridgeHint
        .split(' + ')
        .map((hint) => hint.trim())
        .filter(Boolean)
    : [];

  if (compat.status === 'compatible') {
    if (quiet && hints.length === 0) return <span className="min-w-0 flex-1" />;
    const caption = headline(compat.reason) || 'Compatible';
    return (
      <span className="flex min-w-0 flex-1 items-start gap-1.5 text-xs leading-snug" title={compat.reason || undefined}>
        <span className={clsx('mt-[5px] size-1.5 shrink-0 rounded-full', PASS_BG)} aria-hidden="true" />
        <span className="sr-only">Compatible: </span>
        <span className="line-clamp-2 min-w-0 break-words text-muted">
          {hints.length > 0 ? `${caption}. ${hints.join(', ')}.` : caption}
        </span>
      </span>
    );
  }

  if (compat.status === 'needs_bridge') {
    const pills = hints.length > 0 ? hints : ['Needs bridge'];
    return (
      <span className="flex min-w-0 flex-1 flex-wrap items-center gap-1 text-xs" title={compat.reason || undefined}>
        <span className="sr-only">Needs a bridge: </span>
        {pills.map((pill) => (
          <span key={pill} className="max-w-full truncate rounded bg-amber-soft px-1.5 py-0.5 font-medium text-amber">
            {pill}
          </span>
        ))}
      </span>
    );
  }

  return (
    <span className="flex min-w-0 flex-1 items-center text-xs leading-snug" title={compat.reason || undefined}>
      <span className="sr-only">Incompatible: </span>
      <span className="line-clamp-2 min-w-0 rounded bg-crimson-soft px-1.5 py-0.5 font-medium break-words text-crimson">
        {headline(compat.reason) || 'Incompatible'}
      </span>
    </span>
  );
}

interface PartRowProps {
  entry: IndexedPart;
  compat: CompatibilityFilterResult | undefined;
  quietCompat: boolean;
  inBuildCount: number;
  live?: boolean;
  onAddComponent: (component: ComponentSpec) => void;
  onInspectComponent: (component: ComponentSpec) => void;
}

const PartRow = memo(function PartRow({
  entry,
  compat,
  quietCompat,
  inBuildCount,
  live = false,
  onAddComponent,
  onInspectComponent,
}: PartRowProps) {
  const { part, tags } = entry;
  const Icon = CATEGORY_ICONS[part.category] ?? Activity;
  const price = formatPrice(part.price_usd);
  const badge = live ? 'Live LCSC' : part.source_badge;
  const showManufacturer =
    !!part.manufacturer?.trim() && part.manufacturer.trim().toLowerCase() !== part.source_badge?.toLowerCase();

  return (
    <li className={clsx('border-b border-line px-3 py-2 transition-colors hover:bg-surface-2/50', live && 'bg-cobalt-soft/30')}>
      <div className="flex items-start justify-between gap-2">
        <button
          type="button"
          tabIndex={-1}
          onClick={() => onInspectComponent(part)}
          title={part.name}
          className="min-w-0 cursor-pointer text-left text-[13px] leading-snug font-medium text-ink hover:text-teal"
        >
          <span className="line-clamp-2 break-words">{part.name}</span>
        </button>
        {price ? (
          <span className="shrink-0 font-mono text-[13px] leading-snug text-ink tabular-nums">{price}</span>
        ) : (
          <span className="shrink-0 text-xs leading-snug text-muted">No price</span>
        )}
      </div>

      <div className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-muted">
        <span className="shrink-0" title={CATEGORY_SINGULAR[part.category]}>
          <Icon className="size-3.5" aria-hidden="true" />
          <span className="sr-only">{CATEGORY_SINGULAR[part.category]}</span>
        </span>
        {showManufacturer ? <span className="max-w-full truncate">{part.manufacturer}</span> : null}
        {badge ? (
          <span
            className={clsx(
              'shrink-0 rounded-sm border px-1 text-[11px] leading-4 font-medium',
              live
                ? 'border-cobalt bg-cobalt text-on-accent'
                : badge === 'Imported'
                  ? 'border-cobalt/40 bg-cobalt-soft text-cobalt'
                  : badge === 'LCSC' || badge === 'Parametrek'
                    ? 'border-amber/40 bg-amber-soft text-amber'
                    : 'border-line text-ink-2',
            )}
          >
            {badge}
          </span>
        ) : null}
        {part.subcategory && part.subcategory !== part.category ? (
          <span className="shrink-0 rounded-sm bg-surface-2 px-1 text-[11px] leading-4 text-ink-2">{part.subcategory}</span>
        ) : null}
        {inBuildCount > 0 ? (
          <span className="ml-auto shrink-0 font-medium text-teal">
            In build <span className="font-mono tabular-nums">(×{inBuildCount})</span>
          </span>
        ) : null}
      </div>

      {tags.length > 0 ? (
        <ul className="mt-1.5 flex flex-wrap gap-1" aria-label="Key specs">
          {tags.map((tag) => (
            <li
              key={tag}
              className="max-w-full truncate rounded-sm bg-surface-2 px-1 py-px font-mono text-[11px] leading-[18px] text-ink-2"
            >
              {tag}
            </li>
          ))}
        </ul>
      ) : null}

      <div className="mt-1.5 flex items-center gap-1.5">
        <CompatIndicator compat={compat} quiet={quietCompat} />
        <button
          type="button"
          onClick={() => onInspectComponent(part)}
          aria-label={`Specs for ${part.name}`}
          title="Specs"
          className="flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-md border border-line text-ink-2 hover:border-line-strong hover:bg-surface-2 hover:text-ink lg:size-7"
        >
          <FileText className="size-4" aria-hidden="true" />
        </button>
        <button
          type="button"
          onClick={() => onAddComponent(part)}
          aria-label={`Add ${part.name} to build`}
          className="flex h-8 shrink-0 cursor-pointer items-center gap-1 rounded-md border border-teal/50 pr-2.5 pl-2 text-xs font-semibold text-teal hover:border-teal hover:bg-teal-soft lg:h-7"
        >
          <Plus className="size-3.5" aria-hidden="true" />
          Add
        </button>
      </div>
    </li>
  );
});

// ---------------------------------------------------------------------------
// Small controls
// ---------------------------------------------------------------------------

function Segmented<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: Array<{ value: T; label: string }>;
  onChange: (value: T) => void;
}) {
  return (
    <div className="flex items-center gap-2">
      <span className="w-[62px] shrink-0 text-[11.5px] text-muted">{label}</span>
      <div role="radiogroup" aria-label={label} className="flex min-w-0 flex-1 flex-wrap gap-1">
        {options.map((option) => {
          const active = option.value === value;
          return (
            <button
              key={option.value}
              type="button"
              role="radio"
              aria-checked={active}
              onClick={() => onChange(option.value)}
              className={clsx(
                'h-6 cursor-pointer rounded-full border px-2 text-[11.5px] whitespace-nowrap',
                active
                  ? 'border-teal bg-teal-soft font-semibold text-teal'
                  : 'border-line font-medium text-ink-2 hover:border-line-strong hover:text-ink',
              )}
            >
              {option.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function CompactNumber({
  label,
  value,
  onChange,
  placeholder,
  prefix,
  suffix,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  prefix?: string;
  suffix?: string;
}) {
  return (
    <label className="flex h-7 min-w-0 flex-1 items-center overflow-hidden rounded-md border border-line bg-bg focus-within:border-teal">
      <span className="sr-only">{label}</span>
      {prefix ? <span className="pl-1.5 font-mono text-[11.5px] text-muted">{prefix}</span> : null}
      <input
        type="text"
        inputMode="decimal"
        value={value}
        onChange={(e) => onChange(e.target.value.replace(/[^0-9.,]/g, ''))}
        placeholder={placeholder}
        className="h-full w-full min-w-0 bg-transparent px-1.5 font-mono text-base text-ink outline-none placeholder:font-sans placeholder:text-muted md:text-[12px]"
      />
      {suffix ? <span className="pr-1.5 font-mono text-[11.5px] text-muted">{suffix}</span> : null}
    </label>
  );
}

function CategoryPill({
  label,
  count,
  active,
  icon: Icon,
  onClick,
}: {
  label: string;
  count?: number;
  active: boolean;
  icon?: LucideIcon;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={clsx(
        'flex cursor-pointer items-center gap-1 rounded-full border px-2 py-0.5 text-xs whitespace-nowrap',
        active
          ? 'border-teal bg-teal-soft font-semibold text-teal'
          : 'border-line font-medium text-ink-2 hover:border-line-strong hover:text-ink',
        !active && count === 0 && 'opacity-55',
      )}
    >
      {Icon ? <Icon className="size-3" aria-hidden="true" /> : null}
      {label}
      {count !== undefined ? (
        <span className={clsx('font-mono text-[11px] tabular-nums', active ? 'text-teal' : 'text-muted')}>
          {count.toLocaleString('en-US')}
        </span>
      ) : null}
    </button>
  );
}

// ---------------------------------------------------------------------------
// Sidebar
// ---------------------------------------------------------------------------

interface RemoteState {
  /** Query key this state belongs to. */
  key: string;
  status: 'ok' | 'offline';
  items: ComponentSpec[];
  total: number;
  filteredCount: number;
  hasMore: boolean;
  page: number;
  facets: CatalogResponse['facets'] | null;
}

interface LiveState {
  query: string;
  status: 'loading' | 'ok' | 'error';
  items: ComponentSpec[];
}

export function PartPickerSidebar({
  catalog,
  pinnedParts = NO_PARTS,
  project,
  onAddComponent,
  onInspectComponent,
  onOpenImportModal,
}: PartPickerSidebarProps) {
  const [query, setQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [chip, setChip] = useState<ChipKey>('all');
  const [filters, setFilters] = useState<Filters>(DEFAULT_FILTERS);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [remote, setRemote] = useState<RemoteState | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [localLimit, setLocalLimit] = useState(PAGE_SIZE);
  const [live, setLive] = useState<LiveState | null>(null);
  const headingId = useId();
  const filtersId = useId();
  const moreCtrl = useRef<AbortController | null>(null);

  useEffect(() => {
    const t = setTimeout(() => setDebouncedQuery(query.trim()), DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [query]);

  const setFilter = <K extends keyof Filters>(key: K, value: Filters[K]) => setFilters((f) => ({ ...f, [key]: value }));

  // ---- Server query ------------------------------------------------------
  const baseParams = useMemo<Record<string, string>>(() => {
    const minV = parseNum(filters.minV);
    const maxV = parseNum(filters.maxV);
    const maxPrice = parseNum(filters.maxPrice);
    return {
      q: debouncedQuery,
      category: chip !== 'all' && chip !== 'flashlight' ? chip : '',
      subcategory: chip === 'flashlight' ? 'flashlight' : '',
      source: filters.source === 'all' ? '' : filters.source,
      minV: minV !== undefined ? String(minV) : '',
      maxV: maxV !== undefined ? String(maxV) : '',
      maxPrice: maxPrice !== undefined ? String(maxPrice) : '',
      logicV: filters.logicV === 'any' ? '' : filters.logicV,
      protocol: filters.protocol === 'any' ? '' : filters.protocol,
      sort: filters.sort,
      limit: String(PAGE_SIZE),
    };
  }, [debouncedQuery, chip, filters]);
  const paramsKey = useMemo(() => catalogUrl(baseParams), [baseParams]);

  useEffect(() => {
    const ctrl = new AbortController();
    fetch(catalogUrl({ ...baseParams, page: '1' }), { signal: ctrl.signal })
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json: unknown = await res.json();
        if (!isCatalogResponse(json)) throw new Error('Unexpected /api/catalog response');
        setRemote({
          key: paramsKey,
          status: 'ok',
          items: sanitizeItems(json.items),
          total: Number(json.total) || 0,
          filteredCount: Number(json.filteredCount) || 0,
          hasMore: !!json.hasMore,
          page: 1,
          facets: json.facets ?? null,
        });
      })
      .catch(() => {
        if (ctrl.signal.aborted) return;
        setRemote({ key: paramsKey, status: 'offline', items: [], total: 0, filteredCount: 0, hasMore: false, page: 1, facets: null });
      });
    moreCtrl.current?.abort();
    return () => ctrl.abort();
  }, [paramsKey, baseParams]);

  // A new query starts the local list from the top again (reset during render, no effect needed).
  const [localKey, setLocalKey] = useState(paramsKey);
  if (localKey !== paramsKey) {
    setLocalKey(paramsKey);
    setLocalLimit(PAGE_SIZE);
    setLoadingMore(false);
  }

  const loading = !remote || remote.key !== paramsKey;
  const online = remote?.status === 'ok';

  const loadMore = () => {
    if (!online || !remote) {
      setLocalLimit((n) => n + PAGE_SIZE);
      return;
    }
    if (!remote.hasMore || loadingMore) return;
    const nextPage = remote.page + 1;
    const key = remote.key;
    const ctrl = new AbortController();
    moreCtrl.current?.abort();
    moreCtrl.current = ctrl;
    setLoadingMore(true);
    fetch(catalogUrl({ ...baseParams, page: String(nextPage) }), { signal: ctrl.signal })
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json: unknown = await res.json();
        if (!isCatalogResponse(json)) throw new Error('Unexpected /api/catalog response');
        setRemote((r) =>
          r && r.key === key
            ? {
                ...r,
                items: dedupe([...r.items, ...sanitizeItems(json.items)]),
                hasMore: !!json.hasMore,
                page: nextPage,
                filteredCount: Number(json.filteredCount) || r.filteredCount,
              }
            : r,
        );
      })
      .catch(() => {
        /* keep what is loaded; the button stays so the person can retry */
      })
      .finally(() => {
        if (moreCtrl.current === ctrl) setLoadingMore(false);
      });
  };

  const searchLive = () => {
    const q = debouncedQuery || query.trim();
    if (!q) return;
    setLive({ query: q, status: 'loading', items: [] });
    fetch(catalogUrl({ q, live: '1', limit: '20', page: '1' }))
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json: unknown = await res.json();
        const raw = json && typeof json === 'object' ? (json as CatalogResponse).liveResults : undefined;
        const items = Array.isArray(raw) ? sanitizeItems(raw) : [];
        setLive((l) => (l && l.query === q ? { query: q, status: 'ok', items } : l));
      })
      .catch(() => setLive((l) => (l && l.query === q ? { query: q, status: 'error', items: [] } : l)));
  };

  // ---- Local index (pinned imports + offline fallback) ------------------
  const localIndex = useMemo(() => catalog.map(indexPart), [catalog]);
  const pinnedIds = useMemo(() => new Set(pinnedParts.map((p) => p.id)), [pinnedParts]);
  const tokens = useMemo(() => debouncedQuery.toLowerCase().split(/\s+/).filter(Boolean), [debouncedQuery]);

  const localMatches = useMemo(
    () => sortEntries(localIndex.filter((entry) => matchesFilters(entry, tokens, chip, filters)), filters.sort),
    [localIndex, tokens, chip, filters],
  );

  const localCategoryCounts = useMemo(() => {
    const counts = new Map<string, number>();
    let flash = 0;
    for (const entry of localIndex) {
      if (!matchesFilters(entry, tokens, 'all', filters)) continue;
      counts.set(entry.part.category, (counts.get(entry.part.category) ?? 0) + 1);
      if (isFlashlight(entry)) flash += 1;
    }
    counts.set('flashlight', flash);
    return counts;
  }, [localIndex, tokens, filters]);

  // ---- What the list shows ----------------------------------------------
  const remoteIndexed = useMemo(() => (remote?.status === 'ok' ? remote.items.map(indexPart) : []), [remote]);

  const loaded = useMemo<IndexedPart[]>(() => {
    if (online) {
      // The person's own imports are not on the server: list matching ones first.
      const pinned = localMatches.filter((e) => pinnedIds.has(e.part.id));
      const ids = new Set(pinned.map((e) => e.part.id));
      return [...pinned, ...remoteIndexed.filter((e) => !ids.has(e.part.id))];
    }
    // Offline / initial load: search the local catalog.
    return localMatches.slice(0, localLimit);
  }, [online, localMatches, pinnedIds, remoteIndexed, localLimit]);

  const liveIndexed = useMemo(
    () => (live && live.query === (debouncedQuery || query.trim()) ? live.items.map(indexPart) : []),
    [live, debouncedQuery, query],
  );

  // ---- Compatibility, evaluated only on what is loaded (fast at any catalog size) ----
  const buildParts = useMemo(() => {
    const used = new Set(project.nodes.map((n) => n.componentId));
    return catalog.filter((c) => used.has(c.id));
  }, [catalog, project.nodes]);

  const compatMap = useMemo<Record<string, CompatibilityFilterResult>>(() => {
    try {
      return evaluateCatalogCompatibility(
        project,
        dedupe([...buildParts, ...loaded.map((e) => e.part), ...liveIndexed.map((e) => e.part)]),
      );
    } catch (err) {
      console.error('[PinBridge] evaluateCatalogCompatibility failed', err);
      return {};
    }
  }, [project, buildParts, loaded, liveIndexed]);

  const inBuildCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const node of project.nodes) counts.set(node.componentId, (counts.get(node.componentId) ?? 0) + 1);
    return counts;
  }, [project.nodes]);

  const statusCounts = useMemo(() => {
    let fits = 0;
    let needsBridge = 0;
    for (const { part } of loaded) {
      const status = compatMap[part.id]?.status;
      if (status !== 'incompatible') fits += 1;
      if (status === 'needs_bridge') needsBridge += 1;
    }
    return { all: loaded.length, compatible: fits, needs_bridge: needsBridge };
  }, [loaded, compatMap]);

  const visible = useMemo(() => {
    if (statusFilter === 'all') return loaded;
    const byScore = (a: IndexedPart, b: IndexedPart) =>
      (compatMap[b.part.id]?.score ?? 0) - (compatMap[a.part.id]?.score ?? 0);
    if (statusFilter === 'needs_bridge') {
      return loaded.filter((entry) => compatMap[entry.part.id]?.status === 'needs_bridge').sort(byScore);
    }
    return loaded
      .filter((entry) => compatMap[entry.part.id]?.status !== 'incompatible')
      .sort((a, b) => statusRank(compatMap[a.part.id]) - statusRank(compatMap[b.part.id]) || byScore(a, b));
  }, [loaded, statusFilter, compatMap]);

  // ---- Counts & labels ---------------------------------------------------
  const totalParts = online && remote ? Math.max(remote.total, catalog.length) : catalog.length;
  const matchCount = online && remote ? remote.filteredCount + loaded.filter((e) => pinnedIds.has(e.part.id)).length : localMatches.length;
  const hasMore = online && remote ? remote.hasMore : localMatches.length > localLimit;

  const chipCount = (key: ChipKey): number | undefined => {
    if (online && remote) {
      if (key === 'all') return undefined;
      return remote.facets?.categories?.[key];
    }
    if (key === 'all') return localMatches.length;
    return localCategoryCounts.get(key) ?? 0;
  };

  const activeFilterCount =
    Number(filters.source !== 'all') +
    Number(filters.minV.trim() !== '') +
    Number(filters.maxV.trim() !== '') +
    Number(filters.maxPrice.trim() !== '') +
    Number(filters.logicV !== 'any') +
    Number(filters.protocol !== 'any');

  const hiddenIncompatible = statusCounts.all - statusCounts.compatible;
  const emptyBuild = project.nodes.length === 0;
  const filtersActive =
    query.trim() !== '' || statusFilter !== 'all' || chip !== 'all' || activeFilterCount > 0 || filters.sort !== 'relevance';

  const clearFilters = () => {
    setQuery('');
    setDebouncedQuery('');
    setStatusFilter('all');
    setChip('all');
    setFilters(DEFAULT_FILTERS);
  };

  const statusOptions: Array<{ value: StatusFilter; label: string; title: string }> = [
    { value: 'all', label: 'All', title: 'Every loaded part, in result order' },
    {
      value: 'compatible',
      label: 'Compatible',
      title: 'Hides loaded parts that cannot work with this build and lists the best matches first',
    },
    { value: 'needs_bridge', label: 'Needs bridge', title: 'Loaded parts that work once a bridge part is added' },
  ];

  let resultSummary: string;
  if (loading && loaded.length === 0) {
    resultSummary = 'Searching the catalog…';
  } else if (visible.length === 0) {
    resultSummary = 'No matching parts';
  } else if (statusFilter === 'compatible') {
    resultSummary =
      hiddenIncompatible > 0
        ? `Best match first, ${hiddenIncompatible} incompatible hidden of ${loaded.length} loaded`
        : `Best match first, nothing hidden of ${loaded.length} loaded`;
  } else if (statusFilter === 'needs_bridge') {
    resultSummary = 'Each of these works once its bridge part is added';
  } else if (emptyBuild && !filtersActive) {
    resultSummary = `Showing ${loaded.length} of ${matchCount.toLocaleString('en-US')}. Add an MCU or power source to see what fits.`;
  } else {
    resultSummary = `Showing ${loaded.length} of ${matchCount.toLocaleString('en-US')} matches`;
  }

  const chips: Array<{ key: ChipKey; label: string; icon?: LucideIcon }> = [
    { key: 'all', label: 'All' },
    { key: 'flashlight', label: 'Flashlights', icon: Flashlight },
    ...CHIP_ORDER.map((c) => ({ key: c as ChipKey, label: CATEGORY_LABELS[c] })),
  ];

  const liveForQuery = live && live.query === (debouncedQuery || query.trim()) ? live : null;

  return (
    <section
      aria-labelledby={headingId}
      className="flex h-full min-h-0 w-full min-w-0 flex-col overflow-x-clip bg-surface text-ink"
    >
      <div className="sticky top-0 z-10 shrink-0 border-b border-line bg-surface px-3 pt-3 pb-2.5">
        <div className="flex items-center justify-between gap-2">
          <h2 id={headingId} className="flex min-w-0 items-baseline gap-1.5 text-sm font-semibold text-ink">
            <span className="truncate">Part catalog</span>
            <span aria-hidden className="text-muted">·</span>
            <span className="font-mono text-xs font-normal text-muted tabular-nums" title={`${totalParts.toLocaleString('en-US')} parts`}>
              {formatTotal(totalParts)}
            </span>
            {!loading && !online ? (
              <span className="rounded-sm bg-surface-2 px-1 text-[10.5px] font-medium text-muted" title="Catalog API unreachable, searching the local catalog">
                offline
              </span>
            ) : null}
          </h2>
          <button
            type="button"
            onClick={onOpenImportModal}
            title="Pull specs from any product page"
            className="flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-md bg-teal px-2.5 text-xs font-semibold text-on-accent hover:brightness-110"
          >
            <LinkIcon className="size-3.5" aria-hidden="true" />
            Import URL
          </button>
        </div>

        <div className="relative mt-2.5">
          {loading ? (
            <Loader2
              className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 animate-spin text-muted"
              aria-hidden="true"
            />
          ) : (
            <Search
              className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted"
              aria-hidden="true"
            />
          )}
          <input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={`Search ${formatTotal(totalParts)} flashlights, batteries, MCUs, MOSFETs, sensors...`}
            aria-label="Search parts"
            autoComplete="off"
            spellCheck={false}
            className="h-9 w-full min-w-0 rounded-md border border-line bg-bg pr-8 pl-8 text-base text-ink placeholder:text-muted hover:border-line-strong md:text-[13px] [&::-webkit-search-cancel-button]:appearance-none"
          />
          {query ? (
            <button
              type="button"
              onClick={() => setQuery('')}
              aria-label="Clear search"
              className="absolute top-1/2 right-1 flex size-7 -translate-y-1/2 cursor-pointer items-center justify-center rounded text-muted hover:text-ink"
            >
              <X className="size-4" aria-hidden="true" />
            </button>
          ) : null}
        </div>

        <div role="group" aria-label="Category" className="mt-2.5 flex flex-wrap gap-1">
          {chips.map(({ key, label, icon }) => (
            <CategoryPill
              key={key}
              label={label}
              icon={icon}
              count={chipCount(key)}
              active={chip === key}
              onClick={() => setChip(key)}
            />
          ))}
        </div>

        <div className="mt-2.5 flex flex-col gap-1.5">
          <div role="group" aria-label="Compatibility with this build" className="flex w-full rounded-md border border-line bg-surface-2 p-0.5">
            {statusOptions.map((option) => {
              const active = statusFilter === option.value;
              const count = statusCounts[option.value];
              return (
                <button
                  key={option.value}
                  type="button"
                  aria-pressed={active}
                  title={option.title}
                  onClick={() => setStatusFilter(option.value)}
                  className={clsx(
                    'flex min-w-0 flex-1 cursor-pointer items-center justify-center gap-1 rounded-[5px] px-1.5 py-1 text-[11.5px] font-medium whitespace-nowrap',
                    active ? 'bg-surface text-ink shadow-bench' : 'text-muted hover:text-ink',
                  )}
                >
                  <span>{option.label}</span>
                  <span
                    className={clsx(
                      'font-mono text-[10.5px] tabular-nums',
                      option.value === 'needs_bridge' && count > 0
                        ? 'text-amber'
                        : option.value === 'compatible' && active
                          ? PASS_TEXT
                          : 'text-muted',
                    )}
                  >
                    {count}
                  </span>
                </button>
              );
            })}
          </div>
          <div className="flex items-center justify-between gap-2">
            <button
              type="button"
              aria-expanded={filtersOpen}
              aria-controls={filtersId}
              onClick={() => setFiltersOpen((o) => !o)}
              className={clsx(
                'flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-full border px-2.5 text-xs font-semibold',
                filtersOpen || activeFilterCount > 0
                  ? 'border-teal bg-teal-soft text-teal'
                  : 'border-line text-ink-2 hover:border-line-strong hover:text-ink',
              )}
            >
              <SlidersHorizontal className="size-3.5" aria-hidden="true" />
              Parametric filters
              {activeFilterCount > 0 ? (
                <span className="min-w-4 rounded-full bg-teal px-1 font-mono text-[10.5px] leading-4 text-on-accent tabular-nums">
                  {activeFilterCount}
                </span>
              ) : null}
              <ChevronDown className={clsx('size-3.5 transition-transform', filtersOpen && 'rotate-180')} aria-hidden="true" />
            </button>
            {activeFilterCount > 0 || filters.sort !== 'relevance' ? (
              <button
                type="button"
                onClick={() => setFilters(DEFAULT_FILTERS)}
                className="cursor-pointer text-[11.5px] font-medium text-teal hover:underline"
              >
                Reset
              </button>
            ) : null}
          </div>
        </div>

        {filtersOpen ? (
          <div id={filtersId} className="mt-2 flex flex-col gap-2 rounded-md border border-line bg-bg/60 p-2">
            <Segmented label="Source" value={filters.source} options={SOURCE_OPTIONS} onChange={(v) => setFilter('source', v)} />
            <div className="flex items-center gap-2">
              <span className="w-[62px] shrink-0 text-[11.5px] text-muted">Voltage</span>
              <div className="flex min-w-0 flex-1 items-center gap-1">
                <CompactNumber label="Minimum voltage" value={filters.minV} onChange={(v) => setFilter('minV', v)} placeholder="Min" suffix="V" />
                <span className="text-xs text-muted">to</span>
                <CompactNumber label="Maximum voltage" value={filters.maxV} onChange={(v) => setFilter('maxV', v)} placeholder="Max" suffix="V" />
              </div>
            </div>
            <div className="flex items-center gap-2">
              <span className="w-[62px] shrink-0 text-[11.5px] text-muted">Max price</span>
              <div className="flex min-w-0 flex-1">
                <CompactNumber label="Maximum price in US dollars" value={filters.maxPrice} onChange={(v) => setFilter('maxPrice', v)} placeholder="Any" prefix="$" />
              </div>
            </div>
            <Segmented label="Logic" value={filters.logicV} options={LOGIC_OPTIONS} onChange={(v) => setFilter('logicV', v)} />
            <Segmented label="Protocol" value={filters.protocol} options={PROTOCOL_OPTIONS} onChange={(v) => setFilter('protocol', v)} />
            <Segmented label="Sort" value={filters.sort} options={SORT_OPTIONS} onChange={(v) => setFilter('sort', v)} />
            {activeFilterCount > 0 || filters.sort !== 'relevance' ? (
              <button
                type="button"
                onClick={() => setFilters(DEFAULT_FILTERS)}
                className="self-end text-[11.5px] font-medium text-teal hover:underline"
              >
                Reset filters
              </button>
            ) : null}
          </div>
        ) : null}
      </div>

      <p className="shrink-0 border-b border-line bg-bg px-3 py-1.5 text-xs text-muted" aria-live="polite">
        {resultSummary}
      </p>

      <div className={clsx('min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain', loading && loaded.length > 0 && 'opacity-70')}>
        {visible.length > 0 ? (
          <ul>
            {visible.map((entry) => (
              <PartRow
                key={entry.part.id}
                entry={entry}
                compat={compatMap[entry.part.id]}
                quietCompat={emptyBuild}
                inBuildCount={inBuildCounts.get(entry.part.id) ?? 0}
                onAddComponent={onAddComponent}
                onInspectComponent={onInspectComponent}
              />
            ))}
          </ul>
        ) : !loading ? (
          <div className="px-4 py-8">
            <p className="text-sm font-medium text-ink">
              {totalParts === 0 ? 'The catalog is empty' : 'No parts match these filters'}
            </p>
            <p className="mt-1 text-[13px] leading-relaxed text-ink-2">
              {totalParts === 0
                ? 'Import a part from any product page to start building.'
                : 'Loosen the filters, search live LCSC, or import the part you need from its product page.'}
            </p>
            <div className="mt-4 flex flex-wrap gap-2">
              {filtersActive ? (
                <button
                  type="button"
                  onClick={clearFilters}
                  className="h-8 cursor-pointer rounded-md border border-line px-3 text-xs font-semibold text-ink hover:border-line-strong hover:bg-surface-2"
                >
                  Clear filters
                </button>
              ) : null}
              <button
                type="button"
                onClick={onOpenImportModal}
                className="flex h-8 cursor-pointer items-center gap-1.5 rounded-md border border-teal/50 px-3 text-xs font-semibold text-teal hover:border-teal hover:bg-teal-soft"
              >
                <LinkIcon className="size-3.5" aria-hidden="true" />
                Import from URL
              </button>
            </div>
          </div>
        ) : null}

        {hasMore && statusFilter === 'all' ? (
          <div className="border-b border-line px-3 py-2.5">
            <button
              type="button"
              onClick={loadMore}
              disabled={loadingMore}
              className="flex h-8 w-full cursor-pointer items-center justify-center gap-1.5 rounded-md border border-line text-xs font-semibold text-ink hover:border-line-strong hover:bg-surface-2 disabled:cursor-wait disabled:opacity-60"
            >
              {loadingMore ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : null}
              Load more
              <span className="font-mono font-normal text-muted tabular-nums">
                ({loaded.length.toLocaleString('en-US')} of {matchCount.toLocaleString('en-US')})
              </span>
            </button>
          </div>
        ) : null}

        {query.trim() ? (
          <div className="px-3 py-2.5">
            <button
              type="button"
              onClick={searchLive}
              disabled={liveForQuery?.status === 'loading'}
              title="Query LCSC's live catalog for this search"
              className="flex h-8 w-full cursor-pointer items-center justify-center gap-1.5 rounded-md border border-cobalt/50 text-xs font-semibold text-cobalt hover:border-cobalt hover:bg-cobalt-soft disabled:cursor-wait disabled:opacity-60"
            >
              {liveForQuery?.status === 'loading' ? (
                <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <Globe className="size-3.5" aria-hidden="true" />
              )}
              Search live LCSC (500k+ parts)
            </button>
            {liveForQuery?.status === 'error' ? (
              <p className="mt-1.5 text-xs text-crimson">Live LCSC search is unavailable right now. Try again in a moment.</p>
            ) : null}
            {liveForQuery?.status === 'ok' && liveIndexed.length === 0 ? (
              <p className="mt-1.5 text-xs text-muted">No live LCSC results for “{liveForQuery.query}”.</p>
            ) : null}
          </div>
        ) : null}

        {liveIndexed.length > 0 ? (
          <div className="border-t border-line">
            <p className="bg-cobalt-soft/50 px-3 py-1.5 text-xs font-semibold text-cobalt">
              Live LCSC · {liveIndexed.length} result{liveIndexed.length === 1 ? '' : 's'}
            </p>
            <ul>
              {liveIndexed.map((entry) => (
                <PartRow
                  key={`live-${entry.part.id}`}
                  entry={entry}
                  live
                  compat={compatMap[entry.part.id]}
                  quietCompat={emptyBuild}
                  inBuildCount={inBuildCounts.get(entry.part.id) ?? 0}
                  onAddComponent={onAddComponent}
                  onInspectComponent={onInspectComponent}
                />
              ))}
            </ul>
          </div>
        ) : null}
      </div>
    </section>
  );
}

export default PartPickerSidebar;
