import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ALL_CATALOG_PARTS } from '@/data/catalog';
import type { ComponentCategory, ComponentSpec, SignalSpec } from '@/types/schema';

export type CatalogSort = 'relevance' | 'price_asc' | 'price_desc' | 'current_desc';

export interface CatalogQueryParams {
  q?: string;
  category?: string;
  subcategory?: string;
  source?: string;
  minV?: number;
  maxV?: number;
  maxPrice?: number;
  logicV?: number;
  protocol?: string;
  sort?: CatalogSort;
  page?: number;
  limit?: number;
}

export interface CatalogFacets {
  categories: Record<string, number>;
  sources: Record<string, number>;
}

export interface CatalogQueryResult {
  total: number;
  filteredCount: number;
  page: number;
  limit: number;
  hasMore: boolean;
  items: ComponentSpec[];
  facets: CatalogFacets;
}

interface IndexedPart {
  part: ComponentSpec;
  isCurated: boolean;
  nameLower: string;
  shortNameLower: string;
  skuLower: string;
  mfrLower: string;
  subcatLower: string;
  sourceLower: string;
  tagsLower: string[];
  blob: string;
  vRanges: Array<[number, number]>;
  protocolsUpper: Set<string>;
  maxCurrentMa: number;
}

interface CatalogStoreCache {
  parts: ComponentSpec[];
  indexed: IndexedPart[];
  byId: Map<string, ComponentSpec>;
  curatedCount: number;
}

let cachedStore: CatalogStoreCache | null = null;

function loadGeneratedCatalog(): ComponentSpec[] {
  const candidates = [
    path.join(process.cwd(), 'src', 'data', 'generated-catalog.json'),
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'data', 'generated-catalog.json'),
  ];
  for (const filePath of candidates) {
    try {
      const raw = readFileSync(/*turbopackIgnore: true*/ filePath, 'utf-8');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed as ComponentSpec[];
    } catch {
      // try next path
    }
  }
  return [];
}

function buildProtocols(part: ComponentSpec): Set<string> {
  const out = new Set<string>();
  const sig = part.signal;
  if (!sig) return out;
  if (sig.protocols) {
    for (const p of sig.protocols) out.add(p.toUpperCase());
  }
  if (sig.i2c) out.add('I2C');
  if (sig.spi_count || sig.requires_spi) out.add('SPI');
  if (sig.uart_count || sig.requires_uart) out.add('UART');
  if (sig.pwm_count || sig.requires_pwm) out.add('PWM');
  if (sig.adc_count || sig.requires_adc) out.add('ADC');
  if (sig.gpio_count || sig.requires_gpio) out.add('GPIO');
  return out;
}

function buildVoltageRanges(part: ComponentSpec): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  if (part.power_in) {
    ranges.push([part.power_in.min_v, part.power_in.max_v]);
  }
  if (part.power_out) {
    const lo = part.power_out.adjustable_min_v ?? part.power_out.min_v;
    const hi = part.power_out.adjustable_max_v ?? part.power_out.max_v;
    ranges.push([lo, hi]);
  }
  if (!ranges.length && part.driver) {
    ranges.push([0, part.driver.max_load_v]);
  }
  return ranges;
}

function buildMaxCurrentMa(part: ComponentSpec): number {
  return Math.max(
    part.power_out?.max_current_ma ?? 0,
    part.driver?.max_load_current_ma ?? 0,
    part.power_in?.max_current_ma ?? 0,
  );
}

function indexPart(part: ComponentSpec, isCurated: boolean): IndexedPart {
  const nameLower = (part.name ?? '').toLowerCase();
  const shortNameLower = (part.short_name ?? '').toLowerCase();
  const skuLower = (part.sku ?? '').toLowerCase();
  const mfrLower = (part.manufacturer ?? '').toLowerCase();
  const subcatLower = (part.subcategory ?? '').toLowerCase();
  const sourceLower = (part.source_badge ?? '').toLowerCase();
  const tagsLower = (part.tags ?? []).map((t) => t.toLowerCase());
  const metaVals = part.specs_meta ? Object.values(part.specs_meta).map((v) => String(v)) : [];

  const blob = [
    part.id,
    part.name,
    part.short_name,
    part.manufacturer,
    part.sku,
    part.category,
    part.subcategory,
    part.source_badge,
    part.description,
    ...(part.tags ?? []),
    ...metaVals,
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();

  return {
    part,
    isCurated,
    nameLower,
    shortNameLower,
    skuLower,
    mfrLower,
    subcatLower,
    sourceLower,
    tagsLower,
    blob,
    vRanges: buildVoltageRanges(part),
    protocolsUpper: buildProtocols(part),
    maxCurrentMa: buildMaxCurrentMa(part),
  };
}

function getStore(): CatalogStoreCache {
  if (cachedStore) return cachedStore;

  const byId = new Map<string, ComponentSpec>();
  const parts: ComponentSpec[] = [];
  const indexed: IndexedPart[] = [];

  for (const p of ALL_CATALOG_PARTS) {
    if (!p?.id || byId.has(p.id)) continue;
    byId.set(p.id, p);
    parts.push(p);
    indexed.push(indexPart(p, true));
  }
  const curatedCount = parts.length;

  const generated = loadGeneratedCatalog();
  for (const p of generated) {
    if (!p?.id || byId.has(p.id)) continue;
    byId.set(p.id, p);
    parts.push(p);
    indexed.push(indexPart(p, false));
  }

  cachedStore = { parts, indexed, byId, curatedCount };
  return cachedStore;
}

export function getCatalogTotalCount(): number {
  return getStore().parts.length;
}

export function getCatalogPartById(id: string): ComponentSpec | undefined {
  return getStore().byId.get(id);
}

export function getAllCatalogParts(): ComponentSpec[] {
  return getStore().parts;
}

function matchesSubcategory(item: IndexedPart, subcats: string[]): boolean {
  if (!subcats.length) return true;
  for (const sc of subcats) {
    if (item.subcatLower === sc) return true;
    if (sc === 'flashlight') {
      if (item.tagsLower.includes('flashlight') || item.tagsLower.includes('spotlight')) return true;
    } else if (item.tagsLower.includes(sc) || item.subcatLower.includes(sc)) {
      return true;
    }
  }
  return false;
}

function matchesSource(item: IndexedPart, sources: string[]): boolean {
  if (!sources.length) return true;
  for (const s of sources) {
    if (s === 'curated') {
      if (item.isCurated) return true;
    } else if (item.sourceLower === s) {
      return true;
    }
  }
  return false;
}

function matchesVoltage(item: IndexedPart, minV?: number, maxV?: number): boolean {
  if (minV === undefined && maxV === undefined) return true;
  if (!item.vRanges.length) return false;
  const qMin = minV ?? -Infinity;
  const qMax = maxV ?? Infinity;
  return item.vRanges.some(([lo, hi]) => hi >= qMin && lo <= qMax);
}

function matchesLogicV(item: IndexedPart, logicV?: number): boolean {
  if (logicV === undefined) return true;
  const lv = item.part.signal?.logic_level_v;
  if (lv !== undefined && Math.abs(lv - logicV) <= 0.4) return true;
  if (logicV === 5 && item.part.signal?.five_v_tolerant) return true;
  return false;
}

function matchesProtocols(item: IndexedPart, protocols: string[]): boolean {
  if (!protocols.length) return true;
  return protocols.every((p) => item.protocolsUpper.has(p));
}

function scoreMatch(item: IndexedPart, qLower: string, tokens: string[]): number {
  let score = item.isCurated ? 25 : 0;

  if (item.nameLower === qLower || item.shortNameLower === qLower || (item.skuLower && item.skuLower === qLower)) {
    score += 120;
  } else if (item.nameLower.startsWith(qLower) || item.shortNameLower.startsWith(qLower)) {
    score += 60;
  } else if (item.nameLower.includes(qLower)) {
    score += 35;
  }

  for (const t of tokens) {
    if (item.skuLower && item.skuLower === t) {
      score += 45;
    } else if (item.nameLower.startsWith(t) || item.nameLower.includes(` ${t}`) || item.nameLower.includes(`-${t}`)) {
      score += 18;
    } else if (item.nameLower.includes(t)) {
      score += 11;
    } else if (item.subcatLower === t || item.tagsLower.includes(t)) {
      score += 8;
    } else if (item.mfrLower.includes(t)) {
      score += 6;
    } else {
      score += 2;
    }
  }

  if (item.part.price_usd > 0) score += 3;
  return score;
}

export function queryCatalog(params: CatalogQueryParams = {}): CatalogQueryResult {
  const store = getStore();
  const qLower = (params.q ?? '').trim().toLowerCase();
  const tokens = qLower ? qLower.split(/\s+/).filter(Boolean) : [];

  const categories = (params.category ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const categorySet = categories.length ? new Set(categories) : null;

  const subcategories = (params.subcategory ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  const sources = (params.source ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  const protocols = (params.protocol ?? '')
    .split(',')
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);

  const minV = typeof params.minV === 'number' && Number.isFinite(params.minV) ? params.minV : undefined;
  const maxV = typeof params.maxV === 'number' && Number.isFinite(params.maxV) ? params.maxV : undefined;
  const maxPrice = typeof params.maxPrice === 'number' && Number.isFinite(params.maxPrice) ? params.maxPrice : undefined;
  const logicV = typeof params.logicV === 'number' && Number.isFinite(params.logicV) ? params.logicV : undefined;

  const sort: CatalogSort = params.sort ?? 'relevance';
  const page = Math.max(1, Math.floor(params.page ?? 1));
  const limit = Math.min(150, Math.max(1, Math.floor(params.limit ?? 40)));

  const catFacets: Record<string, number> = {};
  const srcFacets: Record<string, number> = {};
  const matched: Array<{ item: IndexedPart; score: number }> = [];

  for (const item of store.indexed) {
    // 1. Text token AND filter
    if (tokens.length) {
      let ok = true;
      for (let i = 0; i < tokens.length; i++) {
        if (!item.blob.includes(tokens[i])) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;
    }

    // 2. Parametric filters (always applied)
    if (subcategories.length && !matchesSubcategory(item, subcategories)) continue;
    if (minV !== undefined || maxV !== undefined) {
      if (!matchesVoltage(item, minV, maxV)) continue;
    }
    if (maxPrice !== undefined && !(item.part.price_usd > 0 && item.part.price_usd <= maxPrice)) continue;
    if (logicV !== undefined && !matchesLogicV(item, logicV)) continue;
    if (protocols.length && !matchesProtocols(item, protocols)) continue;

    const catOk = !categorySet || categorySet.has(item.part.category);
    const srcOk = matchesSource(item, sources);

    // Update facets (cross-filtered so sibling category/source pills remain accurate)
    if (srcOk) {
      catFacets[item.part.category] = (catFacets[item.part.category] ?? 0) + 1;
    }
    if (catOk) {
      const badge = item.part.source_badge ?? 'Generic';
      srcFacets[badge] = (srcFacets[badge] ?? 0) + 1;
      if (item.isCurated) {
        srcFacets['Curated'] = (srcFacets['Curated'] ?? 0) + 1;
      }
    }

    if (catOk && srcOk) {
      const score = tokens.length ? scoreMatch(item, qLower, tokens) : item.isCurated ? 10 : 0;
      matched.push({ item, score });
    }
  }

  // Sort results
  if (sort === 'price_asc') {
    matched.sort((a, b) => {
      const pa = a.item.part.price_usd > 0 ? a.item.part.price_usd : Number.MAX_SAFE_INTEGER;
      const pb = b.item.part.price_usd > 0 ? b.item.part.price_usd : Number.MAX_SAFE_INTEGER;
      return pa - pb || b.score - a.score;
    });
  } else if (sort === 'price_desc') {
    matched.sort((a, b) => b.item.part.price_usd - a.item.part.price_usd || b.score - a.score);
  } else if (sort === 'current_desc') {
    matched.sort((a, b) => b.item.maxCurrentMa - a.item.maxCurrentMa || b.score - a.score);
  } else {
    // relevance: higher score first; ties preserve curated-first order
    matched.sort((a, b) => b.score - a.score);
  }

  const filteredCount = matched.length;
  const start = (page - 1) * limit;
  const slice = matched.slice(start, start + limit).map((m) => m.item.part);

  return {
    total: store.parts.length,
    filteredCount,
    page,
    limit,
    hasMore: start + slice.length < filteredCount,
    items: slice,
    facets: {
      categories: catFacets,
      sources: srcFacets,
    },
  };
}

// ---------------------------------------------------------------------------
// Live JLCSearch / LCSC Real-Time Search (hundreds of thousands of parts FREE)
// ---------------------------------------------------------------------------

interface JlcRawComponent {
  lcsc?: number;
  mfr?: string;
  package?: string;
  description?: string;
  stock?: number;
  price?: number | string;
  price1?: number;
  manufacturer?: string;
  category?: string;
  subcategory?: string;
}

function parseJlcPrice(raw: JlcRawComponent): number {
  if (typeof raw.price1 === 'number' && Number.isFinite(raw.price1) && raw.price1 > 0) return raw.price1;
  if (typeof raw.price === 'number' && Number.isFinite(raw.price) && raw.price > 0) return raw.price;
  if (typeof raw.price === 'string') {
    const tier = raw.price.match(/:(\d+(?:\.\d+)?)/) ?? raw.price.match(/(\d+(?:\.\d+)?)/);
    if (tier) {
      const n = Number(tier[1]);
      if (Number.isFinite(n) && n > 0) return n;
    }
  }
  return 0.05;
}

function inferJlcCategory(desc: string, mfr: string): ComponentCategory {
  const b = `${mfr} ${desc}`.toLowerCase();
  if (/\b(mcu|microcontroller|stm32|esp32|rp2040|atmega|attiny|nrf52|wifi module|ble module|bluetooth module)\b/.test(b)) {
    return 'mcu';
  }
  if (/\b(boost|buck|ldo|voltage regulator|dc-dc|dc\/dc|switching regulator)\b/.test(b)) {
    return 'regulator';
  }
  if (/\b(mosfet|transistor|motor driver|stepper|h-bridge|relay|led driver|gate driver)\b/.test(b)) {
    return 'driver';
  }
  if (/\b(oled|lcd|tft|display|e-paper|7-segment)\b/.test(b)) {
    return 'display';
  }
  if (/\b(sensor|accelerometer|gyroscope|imu|barometer|humidity|temperature|photodiode|hall effect|tof|lidar)\b/.test(b)) {
    return 'sensor';
  }
  if (/\b(adc|dac|expander|level shift|multiplexer|transceiver|usb to uart|can bus|rs485|rtc|eeprom|flash)\b/.test(b)) {
    return 'bridge';
  }
  if (/\b(led|buzzer|speaker|servo|motor|solenoid|ws2812|sk6812)\b/.test(b)) {
    return 'actuator';
  }
  if (/\b(switch|button|tactile|potentiometer|encoder|joystick)\b/.test(b)) {
    return 'input';
  }
  if (/\b(battery|li-ion|lipo|cell|power supply)\b/.test(b) && !/holder|charger|monitor/.test(b)) {
    return 'power_source';
  }
  if (/\b(connector|header|jst|usb|barrel jack|holder|socket|terminal|standoff)\b/.test(b)) {
    return 'mechanical';
  }
  return 'passive';
}

function convertLiveJlcToSpec(raw: JlcRawComponent): ComponentSpec | null {
  if (!raw.lcsc) return null;
  const lcscCode = `C${raw.lcsc}`;
  const mfrPart = (raw.mfr ?? lcscCode).trim();
  const desc = (raw.description ?? '').trim();
  const pkg = (raw.package ?? '').trim();
  const category = inferJlcCategory(`${raw.category ?? ''} ${raw.subcategory ?? ''} ${desc}`, mfrPart);
  const price = parseJlcPrice(raw);
  const stock = typeof raw.stock === 'number' ? raw.stock : 0;

  // Extract voltage range from description like "2V~3.6V" or "3.3V"
  const vRange = desc.match(/(\d+(?:\.\d+)?)\s*V?\s*[~-]\s*(\d+(?:\.\d+)?)\s*V/i);
  const singleV = desc.match(/\b(\d+(?:\.\d+)?)\s*V\b/);
  const minV = vRange ? Math.min(Number(vRange[1]), Number(vRange[2])) : singleV ? Number(singleV[1]) : 3.0;
  const maxV = vRange ? Math.max(Number(vRange[1]), Number(vRange[2])) : singleV ? Number(singleV[1]) : 5.5;

  // Extract current hint like "1.5A" or "250mA"
  const curMatch = desc.match(/\b(\d+(?:\.\d+)?)\s*(mA|A)\b/);
  const maxMa = curMatch
    ? Math.max(10, Math.round(Number(curMatch[1]) * (curMatch[2] === 'A' ? 1000 : 1)))
    : category === 'mcu'
      ? 200
      : 500;

  const protocols: NonNullable<SignalSpec['protocols']> = [];
  for (const proto of ['I2C', 'SPI', 'UART', 'PWM', 'ADC', 'GPIO'] as const) {
    if (new RegExp(`\\b${proto}\\b`, 'i').test(desc)) protocols.push(proto);
  }

  const spec: ComponentSpec = {
    id: `lcsc-c${raw.lcsc}`,
    name: pkg && pkg !== '-' ? `${mfrPart} (${pkg})` : mfrPart,
    short_name: mfrPart.slice(0, 34),
    manufacturer: raw.manufacturer?.trim() || 'LCSC',
    sku: lcscCode,
    category,
    description: desc.slice(0, 240) || `${mfrPart} (${lcscCode})`,
    price_usd: Math.round(Math.max(0.001, price) * 10000) / 10000,
    purchase_url: `https://www.lcsc.com/product-detail/${lcscCode}.html`,
    source_badge: 'LCSC',
    mechanical: {
      dimensions_mm: [6, 5, 2],
      weight_g: 0.5,
      breadboard_friendly: /\b(DIP|TO-92|TO-220|THRU|THROUGH)\b/i.test(pkg),
    },
    supported_sdks: category === 'mcu' || category === 'sensor' || category === 'display' ? ['Arduino', 'CircuitPython'] : ['HardwareOnly'],
    tags: ['lcsc', lcscCode.toLowerCase(), category, ...(pkg && pkg !== '-' ? [pkg.toLowerCase()] : [])],
    specs_meta: {
      lcsc: lcscCode,
      stock,
      ...(pkg && pkg !== '-' ? { package: pkg } : {}),
    },
  };

  if (category === 'regulator') {
    const topo = /boost/i.test(desc) && /buck/i.test(desc)
      ? 'buck_boost'
      : /boost/i.test(desc)
        ? 'boost'
        : /ldo|linear/i.test(desc)
          ? 'ldo'
          : 'buck';
    spec.power_in = {
      min_v: minV,
      max_v: Math.max(maxV, minV + 1),
      nominal_v: Math.round(((minV + maxV) / 2) * 10) / 10,
      typical_current_ma: Math.max(10, Math.round(maxMa * 0.3)),
      max_current_ma: maxMa,
    };
    spec.power_out = {
      min_v: 3.3,
      max_v: 5.0,
      nominal_v: 3.3,
      adjustable: /adjustable/i.test(desc),
      max_current_ma: maxMa,
      efficiency_pct: topo === 'ldo' ? 68 : 88,
      topology: topo,
    };
  } else if (category === 'driver') {
    spec.driver = {
      max_load_v: Math.max(12, maxV),
      max_load_current_ma: maxMa,
      min_gate_logic_v: 2.5,
      pwm_capable: !/relay/i.test(desc),
      role: /relay/i.test(desc) ? 'relay' : /motor|stepper/i.test(desc) ? 'motor_driver' : 'mosfet_switch',
    };
  } else if (category === 'mcu' || category === 'sensor' || category === 'display' || category === 'bridge' || category === 'actuator') {
    spec.power_in = {
      min_v: minV,
      max_v: Math.max(maxV, minV),
      nominal_v: minV <= 3.3 && maxV >= 3.3 ? 3.3 : minV,
      typical_current_ma: Math.max(5, Math.round(maxMa * 0.4)),
      max_current_ma: maxMa,
    };
    if (protocols.length || category === 'mcu') {
      spec.signal = {
        logic_level_v: minV >= 4.0 ? 5.0 : 3.3,
        five_v_tolerant: maxV >= 5.0,
        protocols: protocols.length ? protocols : ['I2C', 'SPI', 'UART', 'GPIO'],
      };
    }
  }

  return spec;
}

export async function searchLiveJlcpcb(query: string, limit = 20): Promise<ComponentSpec[]> {
  const q = query.trim();
  if (q.length < 2) return [];
  const capped = Math.min(50, Math.max(1, limit));
  const url = `https://jlcsearch.tscircuit.com/components/list.json?search=${encodeURIComponent(q)}&limit=${capped}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'PinBridge/1.0 (+https://pinbridge.app)',
        Accept: 'application/json',
      },
    });
    if (!res.ok) return [];
    const data = (await res.json()) as { components?: JlcRawComponent[] };
    const rows = Array.isArray(data?.components) ? data.components : [];
    const out: ComponentSpec[] = [];
    for (const row of rows.slice(0, capped)) {
      const converted = convertLiveJlcToSpec(row);
      if (converted) out.push(converted);
    }
    return out;
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}
