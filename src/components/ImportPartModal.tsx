'use client';

import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import {
  ArrowLeft,
  ClipboardPaste,
  Globe,
  Link as LinkIcon,
  LoaderCircle,
  Plus,
  Search,
  TriangleAlert,
  X,
} from 'lucide-react';
import { clsx } from 'clsx';
import type {
  ComponentCategory,
  ComponentSpec,
  ConnectorType,
  I2CSpec,
  MechanicalSpec,
  PowerInputSpec,
  PowerOutputSpec,
  SdkType,
  SignalSpec,
} from '@/types/schema';
import { CATEGORY_SINGULAR, CONNECTOR_LABELS, trimNumber } from './PartPickerSidebar';

// ---------------------------------------------------------------------------
// Public contract
// ---------------------------------------------------------------------------

export interface ImportPartModalProps {
  open: boolean;
  onClose: () => void;
  onImportPart: (part: ComponentSpec, addToBuild: boolean) => void;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const IMPORT_ENDPOINT = '/api/import-part';

type Mode = 'url' | 'search' | 'text';

const MODES: Array<{ value: Mode; label: string; icon: typeof Globe }> = [
  { value: 'url', label: 'From product URL', icon: LinkIcon },
  { value: 'search', label: 'Search web catalog', icon: Search },
  { value: 'text', label: 'Paste specs / manual', icon: ClipboardPaste },
];

/** Live product pages, so the scraper can be tried with one click. */
const SAMPLE_URLS: Array<{ vendor: string; product: string; url: string }> = [
  { vendor: 'Adafruit', product: 'BME280 sensor', url: 'https://www.adafruit.com/product/2652' },
  { vendor: 'Pololu', product: 'DRV8833 motor driver', url: 'https://www.pololu.com/product/2130' },
  { vendor: 'SparkFun', product: 'Logic level converter', url: 'https://www.sparkfun.com/products/12009' },
];

const CATEGORY_VALUES = Object.keys(CATEGORY_SINGULAR) as ComponentCategory[];
const CONNECTOR_VALUES = Object.keys(CONNECTOR_LABELS) as ConnectorType[];

const SDK_OPTIONS: Array<{ value: SdkType; label: string }> = [
  { value: 'Arduino', label: 'Arduino' },
  { value: 'CircuitPython', label: 'CircuitPython' },
  { value: 'MicroPython', label: 'MicroPython' },
  { value: 'ESP-IDF', label: 'ESP-IDF' },
  { value: 'RaspberryPiOS', label: 'Raspberry Pi OS' },
  { value: 'HardwareOnly', label: 'No code needed' },
];
const SDK_VALUES = SDK_OPTIONS.map((option) => option.value);

const SOURCE_BADGES: Array<NonNullable<ComponentSpec['source_badge']>> = [
  'Adafruit',
  'SparkFun',
  'Pololu',
  'Seeed',
  'DigiKey',
  'Unilight',
  'Generic',
  'Imported',
];

// ---------------------------------------------------------------------------
// Draft model: what the review card edits
// ---------------------------------------------------------------------------

type TriState = 'unknown' | 'yes' | 'no';

interface Draft {
  name: string;
  manufacturer: string;
  category: ComponentCategory | '';
  price: string;
  inMin: string;
  inNom: string;
  inMax: string;
  inMaxMa: string;
  inductive: boolean;
  outNom: string;
  outMaxMa: string;
  logicV: string;
  fiveVTolerant: TriState;
  i2cAddress: string;
  connector: ConnectorType | '';
  pinPitch: string;
  sdks: SdkType[];
}

type FieldKey = keyof Draft;

const FIELD_KEYS: FieldKey[] = [
  'name',
  'manufacturer',
  'category',
  'price',
  'inMin',
  'inNom',
  'inMax',
  'inMaxMa',
  'inductive',
  'outNom',
  'outMaxMa',
  'logicV',
  'fiveVTolerant',
  'i2cAddress',
  'connector',
  'pinPitch',
  'sdks',
];

/**
 * Names the import service may use when it reports which fields it extracted.
 * Compared after lowercasing and stripping punctuation, so `power_in.min_v`,
 * `powerIn.minV` and `min_v` all land on the same key.
 */
const FIELD_ALIASES: Record<FieldKey, string[]> = {
  name: ['name', 'title'],
  manufacturer: ['manufacturer', 'brand', 'vendor'],
  category: ['category'],
  price: ['priceusd', 'price'],
  inMin: ['powerinminv', 'minv', 'inputminv', 'vinmin'],
  inNom: ['powerinnominalv', 'nominalv', 'inputnominalv', 'operatingvoltage', 'voltage', 'vin'],
  inMax: ['powerinmaxv', 'maxv', 'inputmaxv', 'vinmax'],
  inMaxMa: ['powerinmaxcurrentma', 'powerintypicalcurrentma', 'powerinpeakcurrentma', 'maxcurrentma', 'currentma'],
  inductive: ['powerinisinductive', 'isinductive', 'inductive', 'inductiveload'],
  outNom: ['poweroutnominalv', 'outputnominalv', 'outputvoltage', 'vout'],
  outMaxMa: ['poweroutmaxcurrentma', 'outputmaxcurrentma', 'outputcurrent'],
  logicV: ['signallogiclevelv', 'logiclevelv', 'logiclevel'],
  fiveVTolerant: ['signalfivevtolerant', 'fivevtolerant', '5vtolerant'],
  i2cAddress: [
    'signali2cdefaultaddresses',
    'i2cdefaultaddresses',
    'defaultaddresses',
    'i2caddresses',
    'i2caddress',
    'signali2c',
    'i2c',
  ],
  connector: ['powerinconnector', 'poweroutconnector', 'connectors', 'connector'],
  pinPitch: ['mechanicalpinpitchmm', 'pinpitchmm', 'pinpitch'],
  sdks: ['supportedsdks', 'sdks', 'sdk'],
};

interface Review {
  base: Partial<ComponentSpec>;
  draft: Draft;
  extracted: Set<FieldKey>;
  edited: Set<FieldKey>;
  warnings: string[];
  sourceLabel: string;
  sourceUrl: string;
  /** 0..1 as reported by the parser, when it reports one. */
  confidence?: number;
  /** The service recognised this page as a part the built-in catalog already has. */
  alreadyInCatalog: boolean;
}

// ---------------------------------------------------------------------------
// Tolerant JSON helpers. The import service is a sibling module, so responses are
// read defensively rather than trusted to match one exact shape.
// ---------------------------------------------------------------------------

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function normKey(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '');
}

/** The response itself plus the wrappers a service commonly nests payloads in. */
function containersOf(json: Json): Json[] {
  return [json, json.data, json.result, json.results].filter(isRecord);
}

function firstDefined(containers: Json[], keys: string[]): unknown {
  for (const container of containers) {
    for (const key of keys) {
      if (container[key] !== undefined && container[key] !== null) return container[key];
    }
  }
  return undefined;
}

function looksLikePart(value: unknown): value is Json {
  return isRecord(value) && typeof value.name === 'string' && ('category' in value || 'mechanical' in value);
}

function pickPart(json: Json): Json | null {
  const containers = containersOf(json);
  const direct = firstDefined(containers, ['part', 'component', 'spec']);
  if (isRecord(direct)) return direct;
  return containers.find(looksLikePart) ?? null;
}

function stringList(value: unknown): string[] | null {
  if (Array.isArray(value)) {
    return value
      .map((item) => (isRecord(item) ? (asString(item.message) ?? asString(item.field)) : asString(item)))
      .filter((item): item is string => item !== undefined);
  }
  if (isRecord(value)) return Object.keys(value).filter((key) => Boolean(value[key]));
  return null;
}

function errorMessageOf(json: unknown): string | undefined {
  if (!isRecord(json)) return undefined;
  const error = json.error ?? json.message;
  return isRecord(error) ? asString(error.message) : asString(error);
}

class ImportError extends Error {
  constructor(
    message: string,
    /** False when pasting the page text would not help either, e.g. a malformed URL. */
    readonly suggestPaste = true,
  ) {
    super(message);
  }
}

async function postImport(body: Json, signal: AbortSignal): Promise<Json> {
  let response: Response;
  try {
    response = await fetch(IMPORT_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    });
  } catch (cause) {
    if (signal.aborted) throw cause;
    throw new ImportError('The import service could not be reached. Check your connection and try again.');
  }

  let json: unknown = null;
  try {
    json = await response.json();
  } catch {
    json = null;
  }

  if (!response.ok || (isRecord(json) && (json.ok === false || json.success === false))) {
    throw new ImportError(
      errorMessageOf(json) ?? `The import service answered with HTTP ${response.status}.`,
      !(isRecord(json) && json.suggestPasteText === false),
    );
  }
  if (!isRecord(json)) throw new ImportError('The import service sent a response that could not be read.');
  return json;
}

// ---------------------------------------------------------------------------
// Search results
// ---------------------------------------------------------------------------

interface SearchHit {
  key: string;
  kind: 'web' | 'catalog';
  title: string;
  url?: string;
  snippet?: string;
  source?: string;
  priceUsd?: number;
  part?: Json;
}

const HIT_LIST_KEYS = [
  'results',
  'hits',
  'items',
  'web',
  'webResults',
  'web_results',
  'webHits',
  'catalog',
  'catalogResults',
  'catalog_results',
  'catalogHits',
  'catalogMatches',
];

function hostOf(url: string): string | undefined {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return undefined;
  }
}

function normalizeHits(json: Json): SearchHit[] {
  const hits: SearchHit[] = [];
  const seen = new Set<string>();

  for (const container of containersOf(json)) {
    for (const listKey of HIT_LIST_KEYS) {
      const list = container[listKey];
      if (!Array.isArray(list)) continue;

      for (const item of list) {
        if (!isRecord(item)) continue;
        const part = isRecord(item.part)
          ? item.part
          : isRecord(item.component)
            ? item.component
            : looksLikePart(item)
              ? item
              : undefined;
        const url =
          asString(item.url) ??
          asString(item.link) ??
          asString(item.href) ??
          asString(item.purchase_url) ??
          asString(item.purchaseUrl) ??
          asString(part?.purchase_url);
        if (!url && !part) continue;

        const declaredKind = normKey(
          asString(item.kind) ?? asString(item.type) ?? asString(item.origin) ?? asString(item.sourceType) ?? '',
        );
        const kind: SearchHit['kind'] = /catalog/i.test(listKey)
          ? 'catalog'
          : /web/i.test(listKey)
            ? 'web'
            : declaredKind.includes('catalog') ||
                item.inLocalCatalog === true ||
                item.inCatalog === true ||
                asString(item.existingId) !== undefined ||
                (part && !declaredKind.includes('web'))
              ? 'catalog'
              : 'web';

        const title = asString(item.title) ?? asString(item.name) ?? asString(part?.name) ?? url ?? 'Untitled part';
        const key = `${kind}:${url ?? title}`;
        if (seen.has(key)) continue;
        seen.add(key);

        hits.push({
          key,
          kind,
          title,
          url,
          part,
          snippet: asString(item.snippet) ?? asString(item.summary) ?? asString(item.description),
          source:
            asString(item.source) ??
            asString(item.site) ??
            asString(item.source_badge) ??
            asString(item.manufacturer) ??
            (url ? hostOf(url) : undefined),
          priceUsd: asNumber(item.price_usd ?? item.priceUsd ?? item.price),
        });
      }
    }
  }
  return hits;
}

// ---------------------------------------------------------------------------
// Response -> review draft
// ---------------------------------------------------------------------------

function sanitizeBase(raw: Json): Partial<ComponentSpec> {
  const part = raw as Partial<ComponentSpec>;
  return {
    ...part,
    category: part.category && CATEGORY_VALUES.includes(part.category) ? part.category : undefined,
    source_badge: part.source_badge && SOURCE_BADGES.includes(part.source_badge) ? part.source_badge : undefined,
    power_in: isRecord(part.power_in) ? part.power_in : undefined,
    power_out: isRecord(part.power_out) ? part.power_out : undefined,
    driver: isRecord(part.driver) ? part.driver : undefined,
    signal: isRecord(part.signal) ? part.signal : undefined,
    mechanical: isRecord(part.mechanical) ? part.mechanical : undefined,
    supported_sdks: Array.isArray(part.supported_sdks)
      ? part.supported_sdks.filter((sdk) => SDK_VALUES.includes(sdk))
      : undefined,
    tags: Array.isArray(part.tags) ? part.tags.filter((tag) => typeof tag === 'string') : undefined,
  };
}

/** Zero and negative values are how scrapers say "unknown", so they render as empty. */
function numberText(value: unknown): string {
  const parsed = asNumber(value);
  return parsed !== undefined && parsed > 0 ? trimNumber(parsed, 3) : '';
}

function draftFromBase(base: Partial<ComponentSpec>, nameHint?: string): Draft {
  const price = asNumber(base.price_usd);
  const addresses = base.signal?.i2c?.default_addresses;
  const connector = base.power_in?.connector ?? base.power_out?.connector;
  const fiveV = base.signal?.five_v_tolerant;

  return {
    name: asString(base.name) ?? nameHint?.trim() ?? '',
    manufacturer: asString(base.manufacturer) ?? '',
    category: base.category ?? '',
    price: price !== undefined && price > 0 ? price.toFixed(2) : '',
    inMin: numberText(base.power_in?.min_v),
    inNom: numberText(base.power_in?.nominal_v),
    inMax: numberText(base.power_in?.max_v),
    inMaxMa: numberText(base.power_in?.max_current_ma),
    inductive: base.power_in?.is_inductive === true,
    outNom: numberText(base.power_out?.nominal_v),
    outMaxMa: numberText(base.power_out?.max_current_ma),
    logicV: numberText(base.signal?.logic_level_v),
    fiveVTolerant: fiveV === true ? 'yes' : fiveV === false ? 'no' : 'unknown',
    i2cAddress: Array.isArray(addresses) ? addresses.filter((a) => typeof a === 'string').join(', ') : '',
    connector: connector && CONNECTOR_VALUES.includes(connector) ? connector : '',
    pinPitch: numberText(base.mechanical?.pin_pitch_mm),
    sdks: base.supported_sdks ?? [],
  };
}

function isFilled(draft: Draft, key: FieldKey): boolean {
  const value = draft[key];
  if (typeof value === 'boolean') return value;
  if (Array.isArray(value)) return value.length > 0;
  return value !== '' && value !== 'unknown';
}

function resolveExtracted(draft: Draft, base: Partial<ComponentSpec>, reported: string[] | null): Set<FieldKey> {
  const filled = FIELD_KEYS.filter((key) => isFilled(draft, key));
  let extracted = filled;
  if (reported && reported.length > 0) {
    const names = new Set(reported.map(normKey));
    const matched = filled.filter((key) => FIELD_ALIASES[key].some((alias) => names.has(alias)));
    // No overlap at all means the service names its fields differently; fall back to "whatever it returned".
    if (matched.length > 0) extracted = matched;
  }
  const result = new Set(extracted);
  if (!asString(base.name)) result.delete('name');
  return result;
}

interface ReviewSource {
  sourceLabel: string;
  sourceUrl: string;
  nameHint?: string;
}

function reviewFromPart(
  rawPart: Json,
  reported: string[] | null,
  warnings: string[],
  source: ReviewSource,
): Review {
  const base = sanitizeBase(rawPart);
  const draft = draftFromBase(base, source.nameHint);
  return {
    base,
    draft,
    extracted: resolveExtracted(draft, base, reported),
    edited: new Set(),
    warnings,
    sourceLabel: source.sourceLabel,
    sourceUrl: source.sourceUrl,
    alreadyInCatalog: false,
  };
}

function reviewFromResponse(json: Json, source: ReviewSource): Review | null {
  const part = pickPart(json);
  if (!part) return null;
  const containers = containersOf(json);
  const reported = stringList(
    firstDefined(containers, ['extractedFields', 'extracted_fields', 'extracted', 'fields', 'autoFields']),
  );
  const warnings = stringList(firstDefined(containers, ['warnings', 'parserWarnings', 'parser_warnings'])) ?? [];
  const confidence = asNumber(firstDefined(containers, ['confidence']));
  return {
    ...reviewFromPart(part, reported, warnings, source),
    confidence: confidence !== undefined && confidence >= 0 && confidence <= 1 ? confidence : undefined,
    alreadyInCatalog: asString(firstDefined(containers, ['existingId', 'existing_id'])) !== undefined,
  };
}

function blankReview(source: ReviewSource): Review {
  const draft = draftFromBase({}, source.nameHint);
  return {
    base: {},
    draft,
    extracted: new Set(),
    edited: new Set(),
    warnings: [],
    sourceLabel: source.sourceLabel,
    sourceUrl: source.sourceUrl,
    alreadyInCatalog: false,
  };
}

// ---------------------------------------------------------------------------
// Draft -> validated ComponentSpec
// ---------------------------------------------------------------------------

/** undefined = left empty, null = not a usable number. */
function parseField(raw: string): number | undefined | null {
  const text = raw.trim().replace(',', '.');
  if (text === '') return undefined;
  const parsed = Number(text);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function parseAddresses(raw: string): { values: string[]; invalid: boolean } {
  const values: string[] = [];
  let invalid = false;
  for (const token of raw.split(/[\s,;/]+/).filter(Boolean)) {
    const match = /^(?:0x)?([0-9a-f]{1,2})$/i.exec(token);
    if (!match) {
      invalid = true;
      continue;
    }
    const address = `0x${match[1].toUpperCase().padStart(2, '0')}`;
    if (!values.includes(address)) values.push(address);
  }
  return { values, invalid };
}

const NUMERIC_FIELDS = ['price', 'inMin', 'inNom', 'inMax', 'inMaxMa', 'outNom', 'outMaxMa', 'logicV', 'pinPitch'] as const;

type DraftErrors = Partial<Record<FieldKey, string>>;

function validateDraft(draft: Draft): DraftErrors {
  const errors: DraftErrors = {};
  if (draft.name.trim() === '') errors.name = 'Give the part a name.';
  if (draft.category === '') errors.category = 'Choose a category.';

  for (const key of NUMERIC_FIELDS) {
    if (parseField(draft[key]) === null) errors[key] = 'Use a positive number.';
  }

  const inMin = parseField(draft.inMin);
  const inNom = parseField(draft.inNom);
  const inMax = parseField(draft.inMax);
  const inMaxMa = parseField(draft.inMaxMa);
  const hasInputVoltage = [inMin, inNom, inMax].some((value) => typeof value === 'number');
  if (typeof inMaxMa === 'number' && !hasInputVoltage && !errors.inNom) {
    errors.inNom = 'Add the supply voltage.';
  }
  if (typeof inMin === 'number' && typeof inMax === 'number' && inMin > inMax) {
    errors.inMin = 'Min is above max.';
  } else {
    if (typeof inMin === 'number' && typeof inNom === 'number' && inMin > inNom) errors.inMin = 'Min is above nominal.';
    if (typeof inMax === 'number' && typeof inNom === 'number' && inMax < inNom) errors.inMax = 'Max is below nominal.';
  }

  const outNom = parseField(draft.outNom);
  const outMaxMa = parseField(draft.outMaxMa);
  if (typeof outMaxMa === 'number' && outNom === undefined) errors.outNom = 'Add the output voltage.';

  if (parseAddresses(draft.i2cAddress).invalid) errors.i2cAddress = 'Use hex addresses such as 0x76.';
  return errors;
}

function slugify(text: string): string {
  return (
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'part'
  );
}

function shortenName(name: string): string {
  return name.length <= 32 ? name : `${name.slice(0, 31).trimEnd()}…`;
}

/** Call only with a draft that passed validateDraft. */
function buildPart(review: Review): ComponentSpec {
  const { base, draft, edited } = review;
  const value = (raw: string): number | undefined => parseField(raw) ?? undefined;
  const name = draft.name.trim();
  const connector = draft.connector === '' ? undefined : draft.connector;

  // Power input
  const inMin = value(draft.inMin);
  const inNom = value(draft.inNom);
  const inMax = value(draft.inMax);
  const inMaxMa = value(draft.inMaxMa);
  let powerIn: PowerInputSpec | undefined;
  if (inMin !== undefined || inNom !== undefined || inMax !== undefined) {
    const nominal =
      inNom ?? (inMin !== undefined && inMax !== undefined ? (inMin + inMax) / 2 : (inMin ?? inMax ?? 0));
    const maxCurrent = inMaxMa ?? 0;
    const typicalBase = asNumber(base.power_in?.typical_current_ma);
    powerIn = {
      ...base.power_in,
      min_v: inMin ?? Math.min(nominal, inMax ?? nominal),
      max_v: inMax ?? Math.max(nominal, inMin ?? nominal),
      nominal_v: nominal,
      max_current_ma: maxCurrent,
      typical_current_ma: typicalBase !== undefined && typicalBase <= maxCurrent ? typicalBase : maxCurrent,
      is_inductive: draft.inductive,
      connector,
    };
  }

  // Power output
  const outNom = value(draft.outNom);
  let powerOut: PowerOutputSpec | undefined;
  if (outNom !== undefined) {
    const baseOut = base.power_out;
    const baseMin = asNumber(baseOut?.min_v);
    const baseMax = asNumber(baseOut?.max_v);
    const rangeStillFits = baseMin !== undefined && baseMax !== undefined && baseMin <= outNom && outNom <= baseMax;
    powerOut = {
      ...baseOut,
      nominal_v: outNom,
      min_v: rangeStillFits ? baseMin : outNom,
      max_v: rangeStillFits ? baseMax : outNom,
      max_current_ma: value(draft.outMaxMa) ?? 0,
      connector: powerIn ? baseOut?.connector : connector,
    };
  }

  // Logic and bus
  const logicV = value(draft.logicV);
  const addresses = parseAddresses(draft.i2cAddress).values;
  const baseI2c = base.signal?.i2c;
  let i2c: I2CSpec | undefined;
  if (addresses.length > 0) {
    i2c = { ...baseI2c, role: baseI2c?.role ?? 'slave', default_addresses: addresses };
  } else if (baseI2c && !baseI2c.default_addresses?.length) {
    i2c = baseI2c; // a controller or mux with no address of its own
  }
  let signal: SignalSpec | undefined;
  if (base.signal || logicV !== undefined || draft.fiveVTolerant !== 'unknown' || i2c) {
    const protocols = base.signal?.protocols;
    signal = {
      ...base.signal,
      logic_level_v: logicV,
      five_v_tolerant: draft.fiveVTolerant === 'unknown' ? undefined : draft.fiveVTolerant === 'yes',
      i2c,
      protocols: i2c && protocols && !protocols.includes('I2C') ? [...protocols, 'I2C'] : protocols,
    };
  }

  // Mechanical
  const dimensions = base.mechanical?.dimensions_mm;
  const mechanical: MechanicalSpec = {
    ...base.mechanical,
    dimensions_mm:
      Array.isArray(dimensions) && dimensions.length === 3 && dimensions.every((d) => typeof d === 'number')
        ? dimensions
        : [0, 0, 0],
    weight_g: asNumber(base.mechanical?.weight_g) ?? 0,
    pin_pitch_mm: value(draft.pinPitch),
  };

  const host = review.sourceUrl ? hostOf(review.sourceUrl) : undefined;
  const tags = base.tags ?? [];
  const connectorTag = connector && !powerIn && !powerOut ? CONNECTOR_LABELS[connector] : undefined;

  return {
    ...base,
    id: asString(base.id) ?? `imported-${slugify(name)}-${Date.now().toString(36)}`,
    name,
    short_name: !edited.has('name') && asString(base.short_name) ? (base.short_name as string) : shortenName(name),
    manufacturer: draft.manufacturer.trim() || 'Generic',
    category: draft.category === '' ? 'passive' : draft.category,
    description: asString(base.description) ?? (host ? `Imported from ${host}.` : 'Imported part.'),
    price_usd: value(draft.price) ?? 0,
    purchase_url: asString(base.purchase_url) ?? review.sourceUrl,
    source_badge: base.source_badge ?? 'Imported',
    power_in: powerIn,
    power_out: powerOut,
    signal,
    mechanical,
    supported_sdks: draft.sdks,
    tags: connectorTag && !tags.includes(connectorTag) ? [...tags, connectorTag] : base.tags,
  };
}

// ---------------------------------------------------------------------------
// URL helpers
// ---------------------------------------------------------------------------

function normalizeUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    return parsed.hostname.includes('.') ? parsed.toString() : null;
  } catch {
    return null;
  }
}

function prettyUrl(url: string): string {
  try {
    const parsed = new URL(url);
    const text = `${parsed.hostname.replace(/^www\./, '')}${parsed.pathname === '/' ? '' : parsed.pathname}`;
    return text.length > 52 ? `${text.slice(0, 51)}…` : text;
  } catch {
    return url;
  }
}

// ---------------------------------------------------------------------------
// Small form controls
// ---------------------------------------------------------------------------

const INPUT_CLASS =
  'h-9 w-full min-w-0 rounded-md border border-line bg-bg px-2.5 text-base text-ink placeholder:text-muted hover:border-line-strong sm:text-[13px]';

const PRIMARY_BUTTON =
  'inline-flex h-9 cursor-pointer items-center justify-center gap-1.5 rounded-md bg-teal px-3.5 text-[13px] font-semibold text-on-accent hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:brightness-100';

const SECONDARY_BUTTON =
  'inline-flex h-9 cursor-pointer items-center justify-center gap-1.5 rounded-md border border-teal/60 px-3.5 text-[13px] font-semibold text-teal hover:border-teal hover:bg-teal-soft disabled:cursor-not-allowed disabled:opacity-50';

const QUIET_BUTTON =
  'inline-flex h-9 cursor-pointer items-center justify-center gap-1.5 rounded-md border border-line px-3 text-[13px] font-medium text-ink hover:border-line-strong hover:bg-surface-2 disabled:cursor-not-allowed disabled:opacity-50';

type Marker = 'auto' | 'edited' | null;

function FieldLabel({ htmlFor, children, marker }: { htmlFor?: string; children: ReactNode; marker: Marker }) {
  return (
    <span className="mb-1 flex min-h-5 items-center gap-1.5">
      {htmlFor ? (
        <label htmlFor={htmlFor} className="min-w-0 truncate text-xs font-medium text-ink-2">
          {children}
        </label>
      ) : (
        <span className="min-w-0 truncate text-xs font-medium text-ink-2">{children}</span>
      )}
      {marker === 'auto' ? (
        <span className="shrink-0 rounded-sm bg-teal-soft px-1 text-[10px] leading-4 font-semibold text-teal">
          Auto
        </span>
      ) : marker === 'edited' ? (
        <span className="shrink-0 rounded-sm bg-surface-2 px-1 text-[10px] leading-4 font-medium text-muted">
          Edited
        </span>
      ) : null}
    </span>
  );
}

interface TextFieldProps {
  label: string;
  value: string;
  onChange: (value: string) => void;
  marker: Marker;
  error?: string;
  unit?: string;
  prefix?: string;
  numeric?: boolean;
  mono?: boolean;
  placeholder?: string;
  className?: string;
  inputRef?: React.Ref<HTMLInputElement>;
}

function TextField({
  label,
  value,
  onChange,
  marker,
  error,
  unit,
  prefix,
  numeric,
  mono,
  placeholder,
  className,
  inputRef,
}: TextFieldProps) {
  const id = useId();
  const errorId = `${id}-error`;
  return (
    <div className={clsx('min-w-0', className)}>
      <FieldLabel htmlFor={id} marker={marker}>
        {label}
      </FieldLabel>
      <div className="relative">
        {prefix ? (
          <span className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 font-mono text-[13px] text-muted">
            {prefix}
          </span>
        ) : null}
        <input
          ref={inputRef}
          id={id}
          type="text"
          inputMode={numeric ? 'decimal' : undefined}
          autoComplete="off"
          spellCheck={false}
          value={value}
          placeholder={placeholder}
          onChange={(event) => onChange(event.target.value)}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? errorId : undefined}
          className={clsx(
            INPUT_CLASS,
            (numeric || mono) && 'font-mono',
            prefix && 'pl-6',
            unit && 'pr-9',
            error && 'border-crimson hover:border-crimson',
          )}
        />
        {unit ? (
          <span className="pointer-events-none absolute top-1/2 right-2.5 -translate-y-1/2 font-mono text-xs text-muted">
            {unit}
          </span>
        ) : null}
      </div>
      {error ? (
        <p id={errorId} className="mt-1 text-xs text-crimson">
          {error}
        </p>
      ) : null}
    </div>
  );
}

function Segmented<T extends string>({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  options: Array<{ value: T; label: string }>;
  value: T;
  onChange: (value: T) => void;
}) {
  return (
    <div role="group" aria-label={label} className="flex h-9 rounded-md border border-line bg-surface-2 p-0.5">
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          aria-pressed={value === option.value}
          onClick={() => onChange(option.value)}
          className={clsx(
            'min-w-0 flex-1 cursor-pointer truncate rounded-[5px] px-2 text-[13px] font-medium',
            value === option.value ? 'bg-surface text-ink shadow-bench' : 'text-muted hover:text-ink',
          )}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

function Fieldset({ title, hint, children }: { title: string; hint?: string; children: ReactNode }) {
  return (
    <fieldset className="min-w-0 border-t border-line pt-4">
      <legend className="float-left mb-3 w-full">
        <span className="text-sm font-semibold text-ink">{title}</span>
        {hint ? <span className="mt-0.5 block text-xs text-muted">{hint}</span> : null}
      </legend>
      <div className="clear-both grid grid-cols-2 gap-x-3 gap-y-3 sm:grid-cols-4">{children}</div>
    </fieldset>
  );
}

function ErrorNotice({ message, children }: { message: string; children?: ReactNode }) {
  return (
    <div role="alert" className="mt-3 rounded-md border border-crimson/30 bg-crimson-soft px-3 py-2.5">
      <p className="text-[13px] break-words text-crimson">{message}</p>
      {children}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Modal content (mounted only while open, so every open starts clean)
// ---------------------------------------------------------------------------

interface BusyState {
  kind: 'url' | 'search' | 'text';
  hitKey?: string;
}

interface ErrorState {
  message: string;
  failedUrl?: string;
}

function ImportPartContent({ onClose, onImportPart }: Omit<ImportPartModalProps, 'open'>) {
  const [mode, setMode] = useState<Mode>('url');
  const [url, setUrl] = useState('');
  const [query, setQuery] = useState('');
  const [searchedQuery, setSearchedQuery] = useState('');
  const [hits, setHits] = useState<SearchHit[] | null>(null);
  const [searchWarnings, setSearchWarnings] = useState<string[]>([]);
  const [manualName, setManualName] = useState('');
  const [manualUrl, setManualUrl] = useState('');
  const [rawText, setRawText] = useState('');
  const [busy, setBusy] = useState<BusyState | null>(null);
  const [error, setError] = useState<ErrorState | null>(null);
  const [review, setReview] = useState<Review | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const urlInputRef = useRef<HTMLInputElement>(null);
  const nameInputRef = useRef<HTMLInputElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const urlFieldId = useId();
  const searchFieldId = useId();
  const textFieldId = useId();
  const manualNameId = useId();
  const manualUrlId = useId();
  const categoryId = useId();
  const connectorId = useId();

  // The dialog is shown by the parent's effect, which runs after this one; wait a frame before focusing.
  useEffect(() => {
    const frame = requestAnimationFrame(() => urlInputRef.current?.focus());
    return () => {
      cancelAnimationFrame(frame);
      abortRef.current?.abort();
    };
  }, []);

  const reviewing = review !== null;
  useEffect(() => {
    if (!reviewing) return;
    scrollRef.current?.scrollTo({ top: 0 });
    nameInputRef.current?.focus({ preventScroll: true });
  }, [reviewing]);

  const run = async (job: BusyState, failedUrl: string | undefined, task: (signal: AbortSignal) => Promise<void>) => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setBusy(job);
    setError(null);
    try {
      await task(controller.signal);
    } catch (cause) {
      if (controller.signal.aborted) return;
      const known = cause instanceof ImportError ? cause : null;
      setError({
        message: known?.message ?? 'Something went wrong while importing. Try again in a moment.',
        failedUrl: known && !known.suggestPaste ? undefined : failedUrl,
      });
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
        setBusy(null);
      }
    }
  };

  const scrapeUrl = (rawUrl: string, from: BusyState) => {
    const target = normalizeUrl(rawUrl);
    if (!target) {
      setError({ message: 'Enter the full address of a product page, such as https://www.adafruit.com/product/2652.' });
      return;
    }
    void run(from, target, async (signal) => {
      const json = await postImport({ mode: 'url', url: target }, signal);
      const next = reviewFromResponse(json, { sourceLabel: prettyUrl(target), sourceUrl: target });
      if (!next) {
        throw new ImportError(
          errorMessageOf(json) ?? 'The page loaded, but no part specs could be read from it.',
        );
      }
      setReview(next);
    });
  };

  const submitUrl = (event: FormEvent) => {
    event.preventDefault();
    scrapeUrl(url, { kind: 'url' });
  };

  const submitSearch = (event: FormEvent) => {
    event.preventDefault();
    const term = query.trim();
    if (!term) return;
    void run({ kind: 'search' }, undefined, async (signal) => {
      const json = await postImport({ mode: 'search', query: term }, signal);
      setHits(normalizeHits(json));
      setSearchWarnings(stringList(firstDefined(containersOf(json), ['warnings'])) ?? []);
      setSearchedQuery(term);
    });
  };

  const submitText = (event: FormEvent) => {
    event.preventDefault();
    const text = rawText.trim();
    if (!text) return;
    const purchaseUrl = normalizeUrl(manualUrl) ?? '';
    const name = manualName.trim();
    void run({ kind: 'text' }, undefined, async (signal) => {
      const json = await postImport({ mode: 'text', name, rawText: text, purchaseUrl }, signal);
      const next = reviewFromResponse(json, { sourceLabel: 'Pasted specs', sourceUrl: purchaseUrl, nameHint: name });
      if (!next) {
        throw new ImportError(
          errorMessageOf(json) ?? 'No specs could be read from that text. Start from a blank sheet and fill it in.',
        );
      }
      setReview(next);
    });
  };

  const startBlank = () => {
    abortRef.current?.abort();
    setError(null);
    setReview(
      blankReview({
        sourceLabel: 'Blank spec sheet',
        sourceUrl: normalizeUrl(manualUrl) ?? '',
        nameHint: manualName,
      }),
    );
  };

  const pasteInstead = (failedUrl: string) => {
    setManualUrl(failedUrl);
    setMode('text');
    setError(null);
  };

  const changeMode = (next: Mode) => {
    abortRef.current?.abort();
    setError(null);
    setMode(next);
  };

  const backToSource = () => {
    setReview(null);
    setError(null);
  };

  const update = <K extends FieldKey>(key: K, value: Draft[K]) => {
    setReview((current) =>
      current
        ? { ...current, draft: { ...current.draft, [key]: value }, edited: new Set(current.edited).add(key) }
        : current,
    );
  };

  const errors = review ? validateDraft(review.draft) : {};
  const errorCount = Object.keys(errors).length;

  const finish = (addToBuild: boolean) => {
    if (!review || errorCount > 0) return;
    onImportPart(buildPart(review), addToBuild);
    onClose();
  };

  const markerFor = (key: FieldKey): Marker => {
    if (!review) return null;
    if (review.edited.has(key)) return 'edited';
    return review.extracted.has(key) ? 'auto' : null;
  };

  const webHits = hits?.filter((hit) => hit.kind === 'web') ?? [];
  const catalogHits = hits?.filter((hit) => hit.kind === 'catalog') ?? [];

  const renderHit = (hit: SearchHit) => {
    const scraping = busy?.hitKey === hit.key;
    return (
      <li key={hit.key} className="flex min-w-0 flex-wrap items-start gap-x-3 gap-y-2 px-3 py-2.5">
        <div className="min-w-0 flex-1 basis-56">
          <p className="text-[13px] font-medium break-words text-ink">{hit.title}</p>
          <p className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-2 text-xs text-muted">
            {hit.source ? <span className="truncate">{hit.source}</span> : null}
            {hit.priceUsd && hit.priceUsd > 0 ? (
              <span className="font-mono text-ink-2 tabular-nums">${hit.priceUsd.toFixed(2)}</span>
            ) : null}
          </p>
          {hit.snippet ? <p className="mt-1 line-clamp-2 text-xs break-words text-ink-2">{hit.snippet}</p> : null}
        </div>
        {hit.part ? (
          <button
            type="button"
            className={clsx(QUIET_BUTTON, 'h-8 shrink-0 text-xs')}
            onClick={() => {
              const part = hit.part;
              if (!part) return;
              setError(null);
              setReview(
                reviewFromPart(part, null, [], {
                  sourceLabel: hit.kind === 'catalog' ? 'Catalog match' : hit.url ? prettyUrl(hit.url) : 'Search result',
                  sourceUrl: hit.url ?? '',
                }),
              );
            }}
          >
            Review specs
          </button>
        ) : hit.url ? (
          <button
            type="button"
            disabled={busy !== null}
            className={clsx(hit.kind === 'catalog' ? QUIET_BUTTON : SECONDARY_BUTTON, 'h-8 shrink-0 text-xs')}
            onClick={() => hit.url && scrapeUrl(hit.url, { kind: 'search', hitKey: hit.key })}
          >
            {scraping ? <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" /> : null}
            {scraping ? 'Scraping' : hit.kind === 'catalog' ? 'Import a copy' : 'Scrape & import'}
          </button>
        ) : null}
      </li>
    );
  };

  return (
    <div className="flex h-full min-h-0 flex-col font-sans">
      <header className="flex shrink-0 items-start gap-3 border-b border-line px-4 pt-4 pb-3">
        <div className="min-w-0 flex-1">
          <h2 id="import-part-title" className="text-base font-semibold text-ink">
            {review ? 'Review specs before importing' : 'Import a part'}
          </h2>
          <p className="mt-0.5 text-[13px] text-muted">
            {review
              ? 'The checker relies on these numbers, so compare them with the product page.'
              : 'Pull specs from a product page, a web search, or pasted text.'}
          </p>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close import"
          className="-mt-1 -mr-1 inline-flex size-9 shrink-0 cursor-pointer items-center justify-center rounded text-muted hover:bg-surface-2 hover:text-ink"
        >
          <X className="size-4" aria-hidden="true" />
        </button>
      </header>

      {review ? (
        <>
          <div ref={scrollRef} className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain px-4 py-4">
            <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5">
              <button type="button" onClick={backToSource} className={clsx(QUIET_BUTTON, 'h-8 px-2.5 text-xs')}>
                <ArrowLeft className="size-3.5" aria-hidden="true" />
                Change source
              </button>
              <p className="min-w-0 flex-1 basis-40 truncate text-xs text-muted" title={review.sourceUrl || undefined}>
                Source: <span className="text-ink-2">{review.sourceLabel}</span>
              </p>
            </div>

            <p className="mt-3 text-[13px] text-ink-2">
              {review.extracted.size > 0 ? (
                <>
                  <span className="font-mono text-ink tabular-nums">{review.extracted.size}</span> of{' '}
                  <span className="font-mono text-ink tabular-nums">{FIELD_KEYS.length}</span> fields were filled
                  automatically and are marked Auto. Fill in what is missing; anything left empty
                  is treated as unknown.
                </>
              ) : (
                'Nothing was extracted automatically. Fill in what you know; anything left empty is treated as unknown.'
              )}
            </p>

            {review.confidence !== undefined ? (
              <p className="mt-1.5 text-[13px] text-ink-2">
                Parser confidence{' '}
                <span
                  className={clsx(
                    'font-mono tabular-nums',
                    review.confidence < 0.3 ? 'font-semibold text-amber' : 'text-ink',
                  )}
                >
                  {Math.round(review.confidence * 100)}%
                </span>
                {review.confidence < 0.3 ? ', so treat every value as a guess until you have checked it.' : null}
              </p>
            ) : null}

            {review.alreadyInCatalog ? (
              <p className="mt-3 rounded-md border border-cobalt/30 bg-cobalt-soft px-3 py-2 text-[13px] text-ink-2">
                This part is already in the built-in catalog. Importing it adds a second copy with the specs below.
              </p>
            ) : null}

            {review.warnings.length > 0 ? (
              <div className="mt-3 rounded-md border border-amber/30 bg-amber-soft px-3 py-2.5">
                <p className="flex items-center gap-1.5 text-[13px] font-semibold text-amber">
                  <TriangleAlert className="size-4 shrink-0" aria-hidden="true" />
                  {review.warnings.length === 1 ? 'Parser warning' : `${review.warnings.length} parser warnings`}
                </p>
                <ul className="mt-1.5 list-disc space-y-1 pl-5 text-[13px] text-ink-2">
                  {review.warnings.map((warning, index) => (
                    <li key={`${index}-${warning}`} className="break-words">
                      {warning}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}

            <div className="mt-4 space-y-5">
              <Fieldset title="Identity">
                <TextField
                  label="Name"
                  value={review.draft.name}
                  onChange={(next) => update('name', next)}
                  marker={markerFor('name')}
                  error={errors.name}
                  className="col-span-full"
                  inputRef={nameInputRef}
                />
                <TextField
                  label="Manufacturer"
                  value={review.draft.manufacturer}
                  onChange={(next) => update('manufacturer', next)}
                  marker={markerFor('manufacturer')}
                  className="col-span-2"
                />
                <div className="min-w-0">
                  <FieldLabel htmlFor={categoryId} marker={markerFor('category')}>
                    Category
                  </FieldLabel>
                  <select
                    id={categoryId}
                    value={review.draft.category}
                    onChange={(event) => update('category', event.target.value as ComponentCategory | '')}
                    aria-invalid={errors.category ? true : undefined}
                    className={clsx(INPUT_CLASS, 'cursor-pointer pr-1', errors.category && 'border-crimson')}
                  >
                    <option value="">Choose</option>
                    {CATEGORY_VALUES.map((category) => (
                      <option key={category} value={category}>
                        {CATEGORY_SINGULAR[category]}
                      </option>
                    ))}
                  </select>
                  {errors.category ? <p className="mt-1 text-xs text-crimson">{errors.category}</p> : null}
                </div>
                <TextField
                  label="Price USD"
                  value={review.draft.price}
                  onChange={(next) => update('price', next)}
                  marker={markerFor('price')}
                  error={errors.price}
                  prefix="$"
                  numeric
                />
              </Fieldset>

              <Fieldset title="Power input" hint="What the part needs from its supply. Leave empty for unpowered parts.">
                <TextField
                  label="Min voltage"
                  value={review.draft.inMin}
                  onChange={(next) => update('inMin', next)}
                  marker={markerFor('inMin')}
                  error={errors.inMin}
                  unit="V"
                  numeric
                />
                <TextField
                  label="Nominal voltage"
                  value={review.draft.inNom}
                  onChange={(next) => update('inNom', next)}
                  marker={markerFor('inNom')}
                  error={errors.inNom}
                  unit="V"
                  numeric
                />
                <TextField
                  label="Max voltage"
                  value={review.draft.inMax}
                  onChange={(next) => update('inMax', next)}
                  marker={markerFor('inMax')}
                  error={errors.inMax}
                  unit="V"
                  numeric
                />
                <TextField
                  label="Max current"
                  value={review.draft.inMaxMa}
                  onChange={(next) => update('inMaxMa', next)}
                  marker={markerFor('inMaxMa')}
                  error={errors.inMaxMa}
                  unit="mA"
                  numeric
                />
                <div className="col-span-2 min-w-0">
                  <FieldLabel marker={markerFor('inductive')}>Inductive load (motor, solenoid, relay coil)</FieldLabel>
                  <Segmented
                    label="Inductive load"
                    value={review.draft.inductive ? 'yes' : 'no'}
                    onChange={(next) => update('inductive', next === 'yes')}
                    options={[
                      { value: 'no', label: 'No' },
                      { value: 'yes', label: 'Yes' },
                    ]}
                  />
                </div>
              </Fieldset>

              <Fieldset title="Power output" hint="Only for batteries, regulators and boards that supply other parts.">
                <TextField
                  label="Nominal voltage"
                  value={review.draft.outNom}
                  onChange={(next) => update('outNom', next)}
                  marker={markerFor('outNom')}
                  error={errors.outNom}
                  unit="V"
                  numeric
                />
                <TextField
                  label="Max current"
                  value={review.draft.outMaxMa}
                  onChange={(next) => update('outMaxMa', next)}
                  marker={markerFor('outMaxMa')}
                  error={errors.outMaxMa}
                  unit="mA"
                  numeric
                />
              </Fieldset>

              <Fieldset title="Logic and bus">
                <TextField
                  label="Logic level"
                  value={review.draft.logicV}
                  onChange={(next) => update('logicV', next)}
                  marker={markerFor('logicV')}
                  error={errors.logicV}
                  unit="V"
                  numeric
                />
                <TextField
                  label="I2C address"
                  value={review.draft.i2cAddress}
                  onChange={(next) => update('i2cAddress', next)}
                  marker={markerFor('i2cAddress')}
                  error={errors.i2cAddress}
                  placeholder="0x76"
                  mono
                />
                <div className="col-span-2 min-w-0">
                  <FieldLabel marker={markerFor('fiveVTolerant')}>5V tolerant</FieldLabel>
                  <Segmented<TriState>
                    label="5V tolerant"
                    value={review.draft.fiveVTolerant}
                    onChange={(next) => update('fiveVTolerant', next)}
                    options={[
                      { value: 'unknown', label: 'Unknown' },
                      { value: 'yes', label: 'Yes' },
                      { value: 'no', label: 'No' },
                    ]}
                  />
                </div>
              </Fieldset>

              <Fieldset title="Physical">
                <div className="col-span-2 min-w-0">
                  <FieldLabel htmlFor={connectorId} marker={markerFor('connector')}>
                    Connector
                  </FieldLabel>
                  <select
                    id={connectorId}
                    value={review.draft.connector}
                    onChange={(event) => update('connector', event.target.value as ConnectorType | '')}
                    className={clsx(INPUT_CLASS, 'cursor-pointer pr-1')}
                  >
                    <option value="">Not specified</option>
                    {CONNECTOR_VALUES.map((connector) => (
                      <option key={connector} value={connector}>
                        {CONNECTOR_LABELS[connector]}
                      </option>
                    ))}
                  </select>
                </div>
                <TextField
                  label="Pin pitch"
                  value={review.draft.pinPitch}
                  onChange={(next) => update('pinPitch', next)}
                  marker={markerFor('pinPitch')}
                  error={errors.pinPitch}
                  unit="mm"
                  placeholder="2.54"
                  numeric
                />
                <div className="col-span-full min-w-0">
                  <FieldLabel marker={markerFor('sdks')}>Works with</FieldLabel>
                  <div role="group" aria-label="Supported SDKs" className="flex flex-wrap gap-1.5">
                    {SDK_OPTIONS.map((option) => {
                      const active = review.draft.sdks.includes(option.value);
                      return (
                        <button
                          key={option.value}
                          type="button"
                          aria-pressed={active}
                          onClick={() =>
                            update(
                              'sdks',
                              active
                                ? review.draft.sdks.filter((sdk) => sdk !== option.value)
                                : [...review.draft.sdks, option.value],
                            )
                          }
                          className={clsx(
                            'cursor-pointer rounded-full border px-2.5 py-1 text-xs',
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
              </Fieldset>
            </div>
          </div>

          <footer className="shrink-0 border-t border-line bg-surface px-4 py-3">
            {errorCount > 0 ? (
              <p className="mb-2 text-xs text-crimson" role="status">
                {errorCount === 1 ? 'Fix 1 field above to import.' : `Fix ${errorCount} fields above to import.`}
              </p>
            ) : null}
            <div className="flex flex-col gap-2 sm:flex-row sm:justify-end">
              <button
                type="button"
                disabled={errorCount > 0}
                onClick={() => finish(false)}
                className={clsx(SECONDARY_BUTTON, 'h-10 sm:h-9')}
              >
                Save to catalog only
              </button>
              <button
                type="button"
                disabled={errorCount > 0}
                onClick={() => finish(true)}
                className={clsx(PRIMARY_BUTTON, 'h-10 sm:h-9')}
              >
                <Plus className="size-4" aria-hidden="true" />
                Add to catalog &amp; build
              </button>
            </div>
          </footer>
        </>
      ) : (
        <div ref={scrollRef} className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain px-4 py-4">
          <div
            role="group"
            aria-label="Import method"
            className="flex rounded-md border border-line bg-surface-2 p-0.5"
          >
            {MODES.map((option) => {
              const Icon = option.icon;
              const active = mode === option.value;
              return (
                <button
                  key={option.value}
                  type="button"
                  aria-pressed={active}
                  onClick={() => changeMode(option.value)}
                  className={clsx(
                    'flex min-h-9 min-w-0 flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-[5px] px-1.5 py-1 text-center text-xs leading-tight font-medium text-balance sm:text-[13px]',
                    active ? 'bg-surface text-ink shadow-bench' : 'text-muted hover:text-ink',
                  )}
                >
                  <Icon className="hidden size-3.5 shrink-0 sm:block" aria-hidden="true" />
                  {option.label}
                </button>
              );
            })}
          </div>

          {mode === 'url' ? (
            <section className="mt-4" aria-label="Import from a product URL">
              <form onSubmit={submitUrl}>
                <label htmlFor={urlFieldId} className="mb-1 block text-xs font-medium text-ink-2">
                  Product page URL
                </label>
                <div className="flex flex-col gap-2 sm:flex-row">
                  <input
                    ref={urlInputRef}
                    id={urlFieldId}
                    type="url"
                    inputMode="url"
                    autoComplete="off"
                    spellCheck={false}
                    value={url}
                    onChange={(event) => setUrl(event.target.value)}
                    placeholder="https://www.adafruit.com/product/2652"
                    className={clsx(INPUT_CLASS, 'font-mono sm:flex-1')}
                  />
                  <button type="submit" disabled={busy !== null || url.trim() === ''} className={clsx(PRIMARY_BUTTON, 'shrink-0')}>
                    {busy?.kind === 'url' ? (
                      <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
                    ) : (
                      <Globe className="size-4" aria-hidden="true" />
                    )}
                    {busy?.kind === 'url' ? 'Fetching page' : 'Fetch & extract specs'}
                  </button>
                </div>
              </form>
              <p className="mt-2 text-xs text-muted">
                Works with Adafruit, SparkFun, Pololu, Seeed, DigiKey, Mouser and most other product pages.
              </p>

              <div className="mt-4">
                <p className="text-xs font-medium text-ink-2">Try it on a live page</p>
                <ul className="mt-1.5 flex flex-wrap gap-1.5">
                  {SAMPLE_URLS.map((sample) => (
                    <li key={sample.url} className="max-w-full">
                      <button
                        type="button"
                        disabled={busy !== null}
                        title={sample.url}
                        onClick={() => {
                          setUrl(sample.url);
                          scrapeUrl(sample.url, { kind: 'url' });
                        }}
                        className="flex max-w-full cursor-pointer items-center gap-1.5 rounded-full border border-line px-2.5 py-1 text-xs text-ink-2 hover:border-teal hover:text-teal disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        <span className="font-semibold">{sample.vendor}</span>
                        <span className="truncate">{sample.product}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            </section>
          ) : null}

          {mode === 'search' ? (
            <section className="mt-4" aria-label="Search the web catalog">
              <form onSubmit={submitSearch}>
                <label htmlFor={searchFieldId} className="mb-1 block text-xs font-medium text-ink-2">
                  Part name or number
                </label>
                <div className="flex gap-2">
                  <input
                    id={searchFieldId}
                    type="search"
                    autoComplete="off"
                    spellCheck={false}
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                    placeholder="BME280, 5V boost converter, TB6612"
                    className={clsx(INPUT_CLASS, 'flex-1')}
                  />
                  <button type="submit" disabled={busy !== null || query.trim() === ''} className={clsx(PRIMARY_BUTTON, 'shrink-0')}>
                    {busy?.kind === 'search' && !busy.hitKey ? (
                      <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
                    ) : (
                      <Search className="size-4" aria-hidden="true" />
                    )}
                    Search
                  </button>
                </div>
              </form>

              {hits !== null && searchWarnings.length > 0 ? (
                <ul className="mt-3 space-y-1 rounded-md border border-amber/30 bg-amber-soft px-3 py-2 text-xs text-ink-2">
                  {searchWarnings.map((warning) => (
                    <li key={warning} className="break-words">
                      {warning}
                    </li>
                  ))}
                </ul>
              ) : null}

              {hits === null ? (
                <p className="mt-2 text-xs text-muted">
                  Results come from distributor sites and the built-in catalog. Pick one to scrape its product page.
                </p>
              ) : hits.length === 0 ? (
                <p className="mt-4 text-[13px] text-ink-2">
                  Nothing found for <span className="font-medium text-ink">{searchedQuery}</span>. Try the manufacturer
                  part number, or paste the product URL instead.
                </p>
              ) : (
                <div className="mt-4 space-y-4" aria-live="polite">
                  {webHits.length > 0 ? (
                    <div>
                      <h3 className="text-xs font-semibold text-ink-2">
                        Web results <span className="font-mono font-normal text-muted">{webHits.length}</span>
                      </h3>
                      <ul className="mt-1.5 divide-y divide-line rounded-md border border-line">
                        {webHits.map(renderHit)}
                      </ul>
                    </div>
                  ) : null}
                  {catalogHits.length > 0 ? (
                    <div>
                      <h3 className="text-xs font-semibold text-ink-2">
                        Already in the catalog{' '}
                        <span className="font-mono font-normal text-muted">{catalogHits.length}</span>
                      </h3>
                      <ul className="mt-1.5 divide-y divide-line rounded-md border border-line">
                        {catalogHits.map(renderHit)}
                      </ul>
                    </div>
                  ) : null}
                </div>
              )}
            </section>
          ) : null}

          {mode === 'text' ? (
            <section className="mt-4" aria-label="Paste specs or enter them manually">
              <form onSubmit={submitText}>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div className="min-w-0">
                    <label htmlFor={manualNameId} className="mb-1 block text-xs font-medium text-ink-2">
                      Part name
                    </label>
                    <input
                      id={manualNameId}
                      type="text"
                      autoComplete="off"
                      value={manualName}
                      onChange={(event) => setManualName(event.target.value)}
                      placeholder="N20 gearmotor 6V"
                      className={INPUT_CLASS}
                    />
                  </div>
                  <div className="min-w-0">
                    <label htmlFor={manualUrlId} className="mb-1 block text-xs font-medium text-ink-2">
                      Product link, if you have one
                    </label>
                    <input
                      id={manualUrlId}
                      type="url"
                      inputMode="url"
                      autoComplete="off"
                      spellCheck={false}
                      value={manualUrl}
                      onChange={(event) => setManualUrl(event.target.value)}
                      placeholder="https://"
                      className={clsx(INPUT_CLASS, 'font-mono')}
                    />
                  </div>
                </div>
                <label htmlFor={textFieldId} className="mt-3 mb-1 block text-xs font-medium text-ink-2">
                  Specs text
                </label>
                <textarea
                  id={textFieldId}
                  value={rawText}
                  onChange={(event) => setRawText(event.target.value)}
                  rows={8}
                  spellCheck={false}
                  placeholder={
                    'Paste a datasheet paragraph, a spec table, or marketplace bullet points.\n\nOperating voltage: 3.3V to 5V\nCurrent draw: 80mA\nInterface: I2C (0x76)'
                  }
                  className="block min-h-40 w-full min-w-0 resize-y rounded-md border border-line bg-bg px-2.5 py-2 font-mono text-base leading-relaxed text-ink placeholder:text-muted hover:border-line-strong sm:text-[13px]"
                />
                <div className="mt-3 flex flex-col gap-2 sm:flex-row sm:items-center">
                  <button type="submit" disabled={busy !== null || rawText.trim() === ''} className={PRIMARY_BUTTON}>
                    {busy?.kind === 'text' ? <LoaderCircle className="size-4 animate-spin" aria-hidden="true" /> : null}
                    {busy?.kind === 'text' ? 'Parsing' : 'Parse specs'}
                  </button>
                  <button type="button" onClick={startBlank} className={QUIET_BUTTON}>
                    Start from a blank sheet
                  </button>
                </div>
              </form>
            </section>
          ) : null}

          {error ? (
            <ErrorNotice message={error.message}>
              {error.failedUrl ? (
                <button
                  type="button"
                  onClick={() => pasteInstead(error.failedUrl ?? '')}
                  className="mt-2 cursor-pointer text-[13px] font-semibold text-crimson underline underline-offset-2"
                >
                  Paste the specs from that page instead
                </button>
              ) : null}
            </ErrorNotice>
          ) : null}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Dialog shell
// ---------------------------------------------------------------------------

export function ImportPartModal({ open, onClose, onImportPart }: ImportPartModalProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const pressStartedOnBackdrop = useRef(false);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby="import-part-title"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClose={() => {
        // Also fires for closes the parent asked for; only report the ones it has not seen yet.
        if (open) onClose();
      }}
      onMouseDown={(event) => {
        pressStartedOnBackdrop.current = event.target === event.currentTarget;
      }}
      onClick={(event) => {
        // Requiring the press to start on the backdrop keeps a text-selection drag from closing the modal.
        if (event.target === event.currentTarget && pressStartedOnBackdrop.current) onClose();
      }}
      className="m-0 h-dvh max-h-none w-full max-w-none overflow-hidden bg-surface p-0 text-ink backdrop:bg-[#0D1117]/50 backdrop:backdrop-blur-[1px] sm:m-auto sm:h-[min(46rem,calc(100dvh-2rem))] sm:w-[min(44rem,calc(100vw-2rem))] sm:rounded-lg sm:border sm:border-line sm:shadow-xl"
    >
      {open ? <ImportPartContent onClose={onClose} onImportPart={onImportPart} /> : null}
    </dialog>
  );
}

export default ImportPartModal;
