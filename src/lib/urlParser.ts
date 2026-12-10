/**
 * PinBridge — Universal Component Spec Extractor.
 *
 * Turns an electronics product page (HTML) or raw pasted datasheet / spec text
 * into a structured `ComponentSpec`, plus a confidence score, the list of
 * fields that were actually extracted, and human-readable warnings for every
 * value that had to be assumed.
 *
 * Everything in this module is pure and deterministic (no network access) so
 * it can be unit-tested and reused from API routes, scripts, or the client.
 */
import * as cheerio from 'cheerio';
import type {
  ComponentCategory,
  ComponentSpec,
  ConnectorType,
  MechanicalSpec,
  PowerInputSpec,
  PowerOutputSpec,
  SdkType,
  SignalSpec,
  SwitchDriverSpec,
} from '@/types/schema';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export type SourceKey =
  | 'adafruit'
  | 'sparkfun'
  | 'pololu'
  | 'seeed'
  | 'digikey'
  | 'mouser'
  | 'amazon'
  | 'aliexpress'
  | 'unilight'
  | 'generic'
  | 'text';

export interface ParseResult {
  part: ComponentSpec;
  /** 0..1 — how much of the spec came from real data vs. assumptions. */
  confidence: number;
  extractedFields: string[];
  warnings: string[];
  sourceTitle: string;
  source: SourceKey;
}

export interface PageMeta {
  title?: string;
  description?: string;
  price_usd?: number;
  sku?: string;
  image_url?: string;
  brand?: string;
  datasheet_url?: string;
  /** Category-ish breadcrumb labels (e.g. "Step-Up (Boost) Voltage Regulators"). */
  breadcrumbs?: string[];
}

export interface ExtractOptions {
  /** High-precision key/value pairs from spec tables (applied before free text). */
  specPairs?: Array<[string, string]>;
  meta?: PageMeta;
  source?: SourceKey;
  /** True when a site-specific parser located the product structure. */
  siteSpecific?: boolean;
  /** Extra warnings collected upstream (e.g. truncated download). */
  warnings?: string[];
}

export interface SearchHit {
  title: string;
  url: string;
  price_usd?: number;
  source: string;
  snippet: string;
  image_url?: string;
  sku?: string;
}

// ---------------------------------------------------------------------------
// SSRF safety
// ---------------------------------------------------------------------------

/** Returns true for loopback / private / link-local / reserved IPv4 & IPv6 literals. */
export function isPrivateIp(ip: string): boolean {
  let host = ip.trim().toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);

  // IPv4-mapped IPv6 (::ffff:127.0.0.1)
  const mapped = host.match(/^(?:0{0,4}:){0,5}ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return isPrivateIp(mapped[1]);

  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a === 192 && b === 0 && Number(v4[3]) === 0) return true; // 192.0.0.0/24 (IETF protocol assignments)
    if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
    if (a >= 224) return true; // multicast + reserved + broadcast
    return false;
  }

  if (host.includes(':')) {
    if (host === '::' || host === '::1' || /^0*:(0*:)*0*1?$/.test(host)) return true;
    if (/^f[cd][0-9a-f]{2}:/.test(host)) return true; // fc00::/7 unique local
    if (/^fe[89ab][0-9a-f]:/.test(host)) return true; // fe80::/10 link-local
    if (/^ff[0-9a-f]{2}:/.test(host)) return true; // multicast
    return false;
  }
  return false;
}

/**
 * Validates a user-supplied URL before the server fetches it.
 * Only http(s) on public hostnames is allowed. Throws `Error` with a
 * human-readable message otherwise.
 *
 * NOTE: this checks the literal hostname. Server code should ALSO resolve DNS
 * and re-check with `isPrivateIp` (see `/api/import-part`) to defeat
 * DNS-rebinding style tricks, and re-validate every redirect hop.
 */
export function validateExternalUrl(rawUrl: string): URL {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) throw new Error('URL is empty.');
  let candidate = rawUrl.trim();
  if (!/^[a-z][a-z0-9+.-]*:/i.test(candidate)) candidate = `https://${candidate}`;

  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    throw new Error('That does not look like a valid URL.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`Only http and https URLs are allowed (got "${url.protocol}").`);
  }
  if (url.username || url.password) throw new Error('URLs with embedded credentials are not allowed.');

  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (!host) throw new Error('URL has no hostname.');
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.lan') ||
    host.endsWith('.home.arpa') ||
    host === 'metadata.google.internal'
  ) {
    throw new Error('Local / internal hostnames are not allowed.');
  }
  if (isPrivateIp(host)) throw new Error('Private, loopback and link-local addresses are not allowed.');
  // Bare integer / hex IPv4 forms (http://2130706433, http://0x7f000001) are normalized by
  // WHATWG URL into dotted quads, which isPrivateIp already covered above.
  if (url.port && !['80', '443', '8080', '8443'].includes(url.port)) {
    throw new Error(`Port ${url.port} is not allowed.`);
  }
  return url;
}

// ---------------------------------------------------------------------------
// Source detection
// ---------------------------------------------------------------------------

export function detectSource(url?: string): SourceKey {
  if (!url) return 'text';
  let host = '';
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return 'generic';
  }
  if (host.endsWith('adafruit.com')) return 'adafruit';
  if (host.endsWith('sparkfun.com')) return 'sparkfun';
  if (host.endsWith('pololu.com')) return 'pololu';
  if (host.includes('seeedstudio.com') || host.endsWith('seeed.cc')) return 'seeed';
  if (host.includes('digikey.')) return 'digikey';
  if (host.includes('mouser.')) return 'mouser';
  if (host.includes('amazon.') || host === 'amzn.to') return 'amazon';
  if (host.includes('aliexpress.')) return 'aliexpress';
  if (host.includes('unilight')) return 'unilight';
  return 'generic';
}

const SOURCE_BADGE: Record<SourceKey, NonNullable<ComponentSpec['source_badge']>> = {
  adafruit: 'Adafruit',
  sparkfun: 'SparkFun',
  pololu: 'Pololu',
  seeed: 'Seeed',
  digikey: 'DigiKey',
  unilight: 'Unilight',
  mouser: 'Generic',
  amazon: 'Generic',
  aliexpress: 'Generic',
  generic: 'Generic',
  text: 'Imported',
};

const SOURCE_MANUFACTURER: Partial<Record<SourceKey, string>> = {
  adafruit: 'Adafruit',
  sparkfun: 'SparkFun',
  pololu: 'Pololu',
  seeed: 'Seeed Studio',
  unilight: 'Unilight',
};

const SOURCE_LABEL: Record<SourceKey, string> = {
  adafruit: 'Adafruit',
  sparkfun: 'SparkFun',
  pololu: 'Pololu',
  seeed: 'Seeed Studio',
  digikey: 'DigiKey',
  mouser: 'Mouser',
  amazon: 'Amazon',
  aliexpress: 'AliExpress',
  unilight: 'Unilight',
  generic: 'Web',
  text: 'Pasted text',
};

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------

const round = (n: number, d = 2) => Math.round(n * 10 ** d) / 10 ** d;

export function slugify(s: string): string {
  return s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/g, '');
}

/** Normalizes unicode punctuation so the regexes below can stay simple. */
export function normalizeText(s: string): string {
  return s
    .replace(/ | | | | /g, ' ')
    .replace(/[‐‑‒−]/g, '-')
    .replace(/[‘’]/g, "'")
    .replace(/[“”″]/g, '"')
    .replace(/µ|μ/g, 'u')
    .replace(/\b(\d)V(\d)\b/g, '$1.$2V') // 3V3 -> 3.3V
    .replace(/[ \t]+/g, ' ');
}

const NUM = String.raw`(\d+(?:\.\d+)?|\.\d+)`;
const V_UNIT = String.raw`(?:V(?:\s?DC|dc)?|[Vv]olts?)`;
const RANGE_SEP = String.raw`(?:-|–|—|to|~|\.\.|or|\/)`;

const VOLT_RANGE_RE = new RegExp(String.raw`(?<![\w.])${NUM}\s*(?:${V_UNIT})?\s*${RANGE_SEP}\s*${NUM}\s*${V_UNIT}(?![a-zA-Z0-9])`, 'g');
const VOLT_SINGLE_RE = new RegExp(String.raw`(?<![\w.\-])${NUM}\s*${V_UNIT}(?![a-zA-Z0-9])`, 'g');
const CURRENT_RE = /(?<![\w.])(\d+(?:\.\d+)?|\.\d+)\s*(mA|A|uA|[Aa]mps?|milliamps?)(?![a-zA-Z0-9])/g;

interface VoltMatch {
  min: number;
  max: number;
  isRange: boolean;
  index: number;
}

export function parseVoltages(s: string): VoltMatch[] {
  const out: VoltMatch[] = [];
  const spans: Array<[number, number]> = [];
  for (const m of s.matchAll(VOLT_RANGE_RE)) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    if (!(a > 0 && b > 0 && a <= 100 && b <= 100)) continue;
    out.push({ min: Math.min(a, b), max: Math.max(a, b), isRange: a !== b, index: m.index ?? 0 });
    spans.push([m.index ?? 0, (m.index ?? 0) + m[0].length]);
  }
  for (const m of s.matchAll(VOLT_SINGLE_RE)) {
    const idx = m.index ?? 0;
    if (spans.some(([a, b]) => idx >= a && idx < b)) continue;
    const v = Number(m[1]);
    if (!(v > 0 && v <= 100)) continue;
    out.push({ min: v, max: v, isRange: false, index: idx });
  }
  return out.sort((a, b) => a.index - b.index);
}

function toMa(value: number, unit: string): number {
  const u = unit.toLowerCase();
  if (u === 'ma' || u.startsWith('milliamp')) return value;
  if (u === 'ua') return value / 1000;
  return value * 1000; // A / amp / amps
}

export function parseCurrentsMa(s: string): Array<{ ma: number; index: number }> {
  const out: Array<{ ma: number; index: number }> = [];
  for (const m of s.matchAll(CURRENT_RE)) {
    const ma = toMa(Number(m[1]), m[2]);
    if (!(ma > 0 && ma <= 200_000)) continue;
    out.push({ ma: round(ma, 6), index: m.index ?? 0 });
  }
  return out;
}

const LEN_UNIT = String.raw`(mm|cm|in(?:ch(?:es)?)?(?![a-z])|"|'')`;
const DIM_RE = new RegExp(
  String.raw`(?<![\d.])${NUM}\s*${LEN_UNIT}?\s*[x×X*]\s*${NUM}\s*${LEN_UNIT}?(?:\s*[x×X*]\s*${NUM}\s*${LEN_UNIT}?)?`,
  'g',
);

function lenToMm(v: number, unit: string | undefined): number {
  if (!unit) return v;
  const u = unit.toLowerCase();
  if (u === 'mm') return v;
  if (u === 'cm') return v * 10;
  return v * 25.4; // in / inch / " / ''
}

/** Parses "51mm x 23mm x 7mm", "2.0\" x 0.9\" x 0.3\"", "0.45″ × 0.6″ × 0.1″", "25 x 18 mm". */
export function parseDimensionsMm(s: string, assumeMm = false): [number, number, number] | undefined {
  const text = normalizeText(s);
  let inchFallback: [number, number, number] | undefined;
  let unitlessFallback: [number, number, number] | undefined;
  for (const m of text.matchAll(DIM_RE)) {
    const units = [m[2], m[4], m[6]].filter(Boolean) as string[];
    const unit = units[units.length - 1];
    const nums = [m[1], m[3], m[5]].map((x) => (x === undefined ? undefined : Number(x)));
    const conv = (i: number) => {
      const n = nums[i];
      if (n === undefined) return 0;
      const u = [m[2], m[4], m[6]][i] ?? unit;
      return round(lenToMm(n, u), 1);
    };
    const dims: [number, number, number] = [conv(0), conv(1), conv(2)];
    if (dims[0] <= 0 || dims[1] <= 0 || dims[0] > 2000 || dims[1] > 2000) continue;
    if (unit && unit.toLowerCase() === 'mm') return dims;
    if (unit && unit.toLowerCase() === 'cm') return dims;
    if (unit && !inchFallback) inchFallback = dims;
    if (!unit && assumeMm && !unitlessFallback) unitlessFallback = dims;
  }
  return inchFallback ?? unitlessFallback;
}

export function parseWeightG(s: string, contextual = false): number | undefined {
  const text = normalizeText(s);
  const re = contextual
    ? /(\d+(?:\.\d+)?)\s*(kg|grams?|g|oz|ounces?)(?![a-zA-Z])/i
    : /(?:weight|weighs|mass)\b[^\d\n]{0,20}(\d+(?:\.\d+)?)\s*(kg|grams?|g|oz|ounces?)(?![a-zA-Z])/i;
  const m = text.match(re);
  if (!m) return undefined;
  const v = Number(m[1]);
  const u = m[2].toLowerCase();
  if (u === 'kg') return round(v * 1000, 1);
  if (u.startsWith('oz') || u.startsWith('ounce')) return round(v * 28.3495, 1);
  return round(v, 2);
}

function parsePrice(s: string): number | undefined {
  const text = normalizeText(s);
  const res = [
    /(?<!(?:over|above|under|orders|from)\s{0,3})(?:US\s?)?\$\s?(\d{1,5}(?:,\d{3})*(?:\.\d{1,2})?)/i,
    /\bUSD\s?\$?\s?(\d{1,5}(?:\.\d{1,2})?)/i,
    /(\d{1,5}\.\d{2})\s?USD\b/i,
  ];
  for (const re of res) {
    const m = text.match(re);
    if (m) {
      const v = Number(m[1].replace(/,/g, ''));
      if (v > 0 && v < 100_000) return round(v, 2);
    }
  }
  return undefined;
}

/** "92%" -> 92, "between 70% to 90%" -> 80 (midpoint of a typical range). */
function parseEfficiency(s: string): number | undefined {
  const nums = [...s.matchAll(/(\d{2}(?:\.\d+)?)\s*%/g)].map((m) => Number(m[1])).filter((n) => n >= 20 && n <= 100);
  if (!nums.length) return undefined;
  if (nums.length >= 2) return round((nums[0] + nums[1]) / 2, 1);
  return nums[0];
}

function toNumber(x: unknown): number | undefined {
  if (typeof x === 'number' && Number.isFinite(x)) return x;
  if (typeof x === 'string') {
    const n = Number(x.replace(/[^0-9.]/g, ''));
    return Number.isFinite(n) && n > 0 ? n : undefined;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Category classification
// ---------------------------------------------------------------------------

type Rule = [RegExp, number];

const CATEGORY_RULES: Record<ComponentCategory, Rule[]> = {
  regulator: [
    [/\bboost\b(?!\s*(?:your|the))/i, 3],
    [/\bstep[- ]?up\b/i, 3],
    [/\bstep[- ]?down\b/i, 3],
    [/\bbuck(?:[- ]boost)?\b/i, 3],
    [/\bLDO\b/i, 3],
    [/\b(?:voltage\s+)?regulators?\b/i, 2],
    [/\bdc[- ]?dc\b/i, 2],
    [/\bconverter\b(?!.*(?:logic|level))/i, 1],
    [/\b(?:lipo|li-?ion|battery)\s+charger\b/i, 2],
    [/\bpower\s+(?:boost|module)\b/i, 2],
  ],
  power_source: [
    [/\bli-?po(?:ly(?:mer)?)?\b(?!\s*(?:charger|charging|backpack|amigo))/i, 2],
    [/\blithium(?:[- ]ion| polymer)\b/i, 2],
    [/\bbatter(?:y|ies)\b(?!\s*(?:charger|charging|monitor|gauge|babysitter))/i, 2],
    [/\b18650\b|\b(?:AA|AAA)\s+batter/i, 3],
    [/\bbattery\s+(?:pack|holder|box)\b/i, 3],
    [/\b(?:wall\s+(?:adapter|wart)|power\s+supply|power\s+bank|ac\s+adapter)\b/i, 3],
    [/\b\d{3,5}\s*mAh\b/i, 2],
  ],
  driver: [
    [/\bmotor\s+(?:driver|controller|shield|featherwing)\b/i, 4],
    [/\bh[- ]bridge\b/i, 3],
    [/\bmosfet\b/i, 3],
    [/\brelay\b/i, 3],
    [/\b(?:DRV\d{4}|TB6612|L298N?|L293D?|A4988|TMC\d{4}|ULN2003|ULN2803)\b/i, 4],
    [/\bdarlington\b|\btransistor\b/i, 2],
    [/\b(?:servo|pwm)\s+driver\b/i, 3],
    [/\bled\s+driver\b/i, 3],
  ],
  bridge: [
    [/\blevel[- ]?shift(?:er|ing)?\b/i, 4],
    [/\blogic[- ]level\s+(?:converter|translator)\b/i, 4],
    [/\b(?:i2c|i²c)\s+(?:multiplexer|mux)\b/i, 4],
    [/\bmultiplexer\b|\bmux\b/i, 3],
    [/\b(?:TCA9548A?|PCA9548|TXB0108|TXB0104|BSS138|74AHCT125)\b/i, 4],
    [/\bisolator\b/i, 2],
  ],
  mcu: [
    [/\bfeather\b(?!\s*wing)/i, 3],
    [/\besp32(?:-[a-z0-9]+)?\b/i, 2],
    [/\besp8266\b/i, 2],
    [/\brp2040\b|\brp2350\b/i, 2],
    [/\barduino\s+(?:uno|nano|mega|leonardo|micro|due|zero)\b/i, 3],
    [/\bmicrocontroller\b/i, 3],
    [/\b(?:dev(?:elopment)?\s+board|devkit)\b/i, 2],
    [/\b(?:qt\s?py|itsybitsy|trinket|metro|teensy|xiao|pico|thing\s+plus|redboard)\b/i, 3],
    [/\b(?:samd21|samd51|nrf52\d*|stm32\w*|atmega\d+\w*)\b/i, 2],
  ],
  sensor: [
    [/\bsensors?\b/i, 2],
    [/\b(?:bme|bmp|bno|lsm|lis|mpu|icm|sht|scd|sgp|vl53|vl6|tsl|veml|apds|ina|ads|max3\d|hdc|aht|mcp98)\d+\w*\b/i, 3],
    [/\bimu\b|\baccelerometer\b|\bgyro(?:scope)?\b|\bmagnetometer\b/i, 3],
    [/\b(?:temperature|humidity|pressure|barometric|light|lux|distance|proximity|gas|co2|air quality|current)\s+sensor\b/i, 3],
    [/\b(?:thermocouple|lidar|time[- ]of[- ]flight|tof|ultrasonic|hall effect|gps)\b/i, 2],
  ],
  display: [
    [/\boled\b/i, 3],
    [/\btft\b/i, 3],
    [/\blcd\b/i, 3],
    [/\be-?ink\b|\bepaper\b|\be-paper\b/i, 3],
    [/\bdisplays?\b/i, 2],
    [/\b(?:7|seven)[- ]segment\b/i, 3],
    [/\bled\s+matrix\b/i, 2],
  ],
  actuator: [
    [/\bservos?\b(?!\s*(?:driver|controller|shield))/i, 3],
    [/\bmotors?\b(?!\s*(?:driver|controller|shield|featherwing))/i, 2],
    [/\bsolenoid\b/i, 3],
    [/\bspot\s?light\b|\bflashlight\b|\bheadlight\b/i, 3],
    [/\bleds?\b(?!\s*(?:driver|matrix|display))/i, 2],
    [/\bneopixels?\b|\bled\s+strip\b|\bws2812\w*\b|\bdotstar\b/i, 2],
    [/\b(?:buzzer|speaker|pump|fan|vibration|actuator|heater|laser)\b/i, 2],
  ],
  input: [
    [/\b(?:push\s?)?buttons?\b/i, 2],
    [/\bswitch(?:es)?\b(?!\s*(?:mode|ing))/i, 2],
    [/\bpotentiometer\b|\bjoystick\b|\bkeypad\b|\brotary\s+encoder\b|\btactile\b|\bslider\b/i, 3],
  ],
  passive: [
    [/\bresistors?\b|\bcapacitors?\b|\binductors?\b|\bdiodes?\b|\bfuses?\b|\bferrite\b|\bcrystal\b/i, 3],
    [/\b(?:resistor|capacitor)\s+kit\b/i, 3],
  ],
  mechanical: [
    [/\bperf\s?board\b|\bproto\s?board\b|\bperma[- ]?proto\b/i, 4],
    [/\bbreadboard\b(?![- ]?(?:friendly|compatible))/i, 2],
    [/\b(?:aluminum|aluminium|carbon fiber|brass|steel)\s+(?:tube|rod|bar|sheet|extrusion)\b/i, 4],
    [/\b(?:standoffs?|screws?|nuts?|spacers?|enclosure|case|heat\s?sink|bracket|mount(?:ing)? (?:plate|kit)|chassis|wheels?|tube|extrusion)\b/i, 2],
    [/\bheaders?\b(?=.*\b(?:pack|strip|kit)\b)/i, 2],
  ],
};

const CATEGORY_TIEBREAK: ComponentCategory[] = [
  'power_source',
  'regulator',
  'driver',
  'mcu',
  'sensor',
  'actuator',
  'input',
  'display',
  'bridge',
  'passive',
  'mechanical',
];

export function classifyCategory(
  title: string,
  body: string,
  extraTitleish: string[] = [],
): { category: ComponentCategory; score: number; scores: Record<ComponentCategory, number> } {
  const scores = Object.fromEntries(CATEGORY_TIEBREAK.map((c) => [c, 0])) as Record<ComponentCategory, number>;
  const t = normalizeText(title);
  const crumbs = normalizeText(extraTitleish.join(' \n '));
  const b = normalizeText(body).slice(0, 8000);
  for (const cat of CATEGORY_TIEBREAK) {
    for (const [re, w] of CATEGORY_RULES[cat]) {
      if (re.test(t)) scores[cat] += w * 5;
      if (crumbs && re.test(crumbs)) scores[cat] += w * 3;
      const g = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
      const hits = Math.min((b.match(g) ?? []).length, 3);
      scores[cat] += hits * w * 0.5;
    }
  }
  let best: ComponentCategory = 'passive';
  let bestScore = 0;
  for (const cat of CATEGORY_TIEBREAK) {
    if (scores[cat] > bestScore) {
      best = cat;
      bestScore = scores[cat];
    }
  }
  return { category: best, score: bestScore, scores };
}

// ---------------------------------------------------------------------------
// Feature detection
// ---------------------------------------------------------------------------

type Protocol = NonNullable<SignalSpec['protocols']>[number];

const PROTOCOL_RULES: Array<[Protocol, RegExp]> = [
  ['I2C', /\bi2c\b|\bi²c\b|\biic\b|\btwi\b|stemma\s?qt|\bqwiic\b/i],
  ['SPI', /\bspi\b/i],
  ['UART', /\buart\b|\bserial\s+(?:ttl|interface|port|uart)\b|\brx\/tx\b|\btx\/rx\b/i],
  ['PWM', /\bpwm\b/i],
  ['ADC', /\badc\b|\banalog\s+(?:output|input|signal|voltage)\b/i],
  ['OneWire', /\b1-?wire\b|\bone-?wire\b|\bDS18B20\b/i],
  ['NeoPixel', /\bneopixels?\b|\bws2812\w*\b|\bsk6812\b/i],
];

const CONNECTOR_RULES: Array<[ConnectorType, RegExp]> = [
  ['jst_sh_stemma_qt', /stemma\s?qt|\bqwiic\b|\bjst[- ]?sh\b/i],
  ['jst_ph_2pin', /\bjst[- ]?ph\b|\bjst\s+(?:2[- ]?pin\s+)?(?:battery\s+)?connector\b|\bph2\.0\b/i],
  ['jst_xh_2pin', /\bjst[- ]?xh\b|\bxh2\.54\b/i],
  ['usb_c', /\busb[- ]?c\b|\busb\s+type[- ]?c\b/i],
  ['barrel_jack_5_5mm', /\bbarrel\s+(?:jack|plug|connector)\b|\b5\.5\s?mm\s*(?:x|\/)\s*2\.[15]\s?mm\b|\bdc\s+jack\b/i],
  ['screw_terminal', /\bscrew\s+terminals?\b|\bterminal\s+blocks?\b/i],
  ['servo_3pin', /\bservo\s+(?:connector|header|cable|lead)\b|\b3[- ]pin\s+servo\b/i],
  ['header_2_00mm', /\b2\.0\s?mm\s+(?:pitch|header|spacing)\b/i],
  ['header_2_54mm', /\b2\.54\s?mm\b|\b0\.1"\s*(?:pitch|spacing|header|centers)?|\bpin\s+headers?\b|\bheader\s+pins\b/i],
  ['bare_leads', /\b(?:wire\s+leads|bare\s+(?:leads|wires)|flying\s+leads|tinned\s+leads|pigtails?)\b/i],
  ['solder_pads', /\bsolder\s+pads\b|\bcastellated\b/i],
];

const SDK_RULES: Array<[SdkType, RegExp]> = [
  ['Arduino', /\barduino\b/i],
  ['CircuitPython', /\bcircuit\s?python\b/i],
  ['MicroPython', /\bmicro\s?python\b/i],
  ['ESP-IDF', /\besp[- ]?idf\b/i],
  ['RaspberryPiOS', /\braspberry\s+pi\b(?!\s+pico)|\braspbian\b|\bblinka\b/i],
];

function uniq<T>(xs: T[]): T[] {
  return [...new Set(xs)];
}

function detectI2cAddresses(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/\b0x([0-7][0-9a-f])\b/gi)) {
    const v = parseInt(m[1], 16);
    if (v >= 0x03 && v <= 0x77) out.push(`0x${m[1].toUpperCase()}`);
  }
  return uniq(out);
}

// ---------------------------------------------------------------------------
// Facts accumulator
// ---------------------------------------------------------------------------

interface Facts {
  inMin?: number;
  inMax?: number;
  inNom?: number;
  inRangeFromText?: boolean;
  outMin?: number;
  outMax?: number;
  outAdjustable?: boolean;
  outMaxMa?: number;
  inMaxMa?: number;
  typMa?: number;
  maxMa?: number;
  peakMa?: number;
  idleMa?: number;
  genericMa?: number;
  regulatorMa?: number;
  efficiency?: number;
  logicV?: number;
  logicRange?: [number, number];
  fiveVTolerant?: boolean;
  capacityMah?: number;
  cRating?: number;
  cells?: number;
  dims?: [number, number, number];
  weightG?: number;
  outerDiameter?: number;
  innerDiameter?: number;
  pinPitch?: number;
  polarityProtected?: boolean;
  forwardV?: number;
  channels?: number;
  maxLoadV?: number;
  price?: number;
  sku?: string;
  manufacturer?: string;
  gpio?: number;
  adc?: number;
  pwm?: number;
  uart?: number;
  spi?: number;
  genericV?: VoltMatch;
}

type FieldSink = (name: string) => void;

function setOnce<K extends keyof Facts>(f: Facts, key: K, value: Facts[K] | undefined, mark: FieldSink, field: string) {
  if (value === undefined || value === null || (typeof value === 'number' && !Number.isFinite(value))) return;
  if (f[key] !== undefined) return;
  f[key] = value;
  mark(field);
}

function firstVolt(s: string): VoltMatch | undefined {
  return parseVoltages(normalizeText(s))[0];
}
function firstMa(s: string): number | undefined {
  return parseCurrentsMa(normalizeText(s))[0]?.ma;
}

/** Applies one spec-table key/value pair to the facts (high precision). */
function applySpecPair(rawKey: string, rawValue: string, f: Facts, mark: FieldSink) {
  const key = normalizeText(rawKey).toLowerCase().replace(/[:?]+\s*$/, '').trim();
  const value = normalizeText(rawValue).trim();
  if (!key || !value) return;

  const isCurrent = /current|amperage|\bamps?\b/.test(key);
  const isVoltage = /voltage|\bv(?:in|cc|dd|out|s)\b|^vin|^vcc|^supply$|^power$|^input$|^output$/.test(key) && !isCurrent;

  if (/reverse.*(?:protection|protected)|polarity\s+protection/.test(key)) {
    if (/^(?:y|yes|true|✓|✔)/i.test(value)) f.polarityProtected = true;
    else if (/^(?:n|no|none|false)\b/i.test(value)) f.polarityProtected = false;
    mark('power_in.polarity_protected');
    return;
  }
  if (/^(?:sku|mpn|part\s*(?:number|#|no)|product\s+id|item\s*#|pololu\s+item|manufacturer\s+(?:product|part)\s+number)/.test(key)) {
    setOnce(f, 'sku', value.split(/\s+/)[0], mark, 'sku');
    return;
  }
  if (/^(?:min(?:imum)?\.?)\s+(?:operating|input|supply)\s+voltage/.test(key)) {
    setOnce(f, 'inMin', firstVolt(value)?.min, mark, 'power_in.min_v');
    return;
  }
  if (/^(?:max(?:imum)?\.?)\s+(?:operating|input|supply)\s+voltage/.test(key)) {
    setOnce(f, 'inMax', firstVolt(value)?.max, mark, 'power_in.max_v');
    return;
  }
  if (/output\s+voltage|^vout|^v\s?out/.test(key) && isVoltage) {
    const v = firstVolt(value);
    if (v) {
      setOnce(f, 'outMin', v.min, mark, 'power_out.min_v');
      setOnce(f, 'outMax', v.max, mark, 'power_out.max_v');
      if (v.isRange || /adjust|selectable|programmable/i.test(value) || /range|adjust/.test(key)) f.outAdjustable = true;
    }
    return;
  }
  if (/logic|i\/o\s+voltage|signal\s+voltage|io\s+level/.test(key) && !isCurrent) {
    const v = firstVolt(value);
    if (v) {
      setOnce(f, 'logicV', v.min, mark, 'signal.logic_level_v');
      if (v.max >= 5 && v.min < 5 && f.fiveVTolerant === undefined) f.fiveVTolerant = true;
    }
    return;
  }
  if (/motor\s+(?:supply\s+)?voltage|load\s+voltage|^vm\b|drain[- ]source/.test(key) && isVoltage) {
    setOnce(f, 'maxLoadV', firstVolt(value)?.max, mark, 'driver.max_load_v');
    return;
  }
  if (isVoltage && /(?:input|operating|supply|working|rated|nominal)?\s*voltage|^vin|^vcc|^vdd|^supply|^power|^input/.test(key)) {
    const v = firstVolt(value);
    if (v) {
      if (/battery|nominal/.test(key) && !v.isRange) setOnce(f, 'inNom', v.min, mark, 'power_in.nominal_v');
      setOnce(f, 'inMin', v.min, mark, 'power_in.min_v');
      setOnce(f, 'inMax', v.max, mark, 'power_in.max_v');
      f.inRangeFromText = true;
    }
    return;
  }
  if (isCurrent) {
    const ma = firstMa(value);
    if (ma === undefined) return;
    if (/quiescent|standby|sleep|idle|shutdown|no[- ]load/.test(key)) setOnce(f, 'idleMa', ma, mark, 'power_in.idle_current_ma');
    else if (/peak|stall|surge|burst|inrush/.test(key)) setOnce(f, 'peakMa', ma, mark, 'peak_current_ma');
    else if (/input/.test(key)) setOnce(f, 'inMaxMa', ma, mark, 'power_in.max_current_ma');
    else if (/output|continuous|per\s+channel|load|drive|charge|discharge/.test(key)) setOnce(f, 'outMaxMa', ma, mark, 'power_out.max_current_ma');
    else if (/typical|operating|supply|working|consumption|draw|average/.test(key)) setOnce(f, 'typMa', ma, mark, 'power_in.typical_current_ma');
    else if (/max|rated|limit/.test(key)) setOnce(f, 'maxMa', ma, mark, 'max_current_ma');
    else setOnce(f, 'genericMa', ma, mark, 'current_ma');
    return;
  }
  if (/efficien/.test(key)) {
    setOnce(f, 'efficiency', parseEfficiency(value), mark, 'power_out.efficiency_pct');
    return;
  }
  if (/dimension|^size|board\s+size|footprint|^l\s*x\s*w/.test(key)) {
    setOnce(f, 'dims', parseDimensionsMm(value, true), mark, 'mechanical.dimensions_mm');
    return;
  }
  if (/weight|mass/.test(key)) {
    setOnce(f, 'weightG', parseWeightG(value, true), mark, 'mechanical.weight_g');
    return;
  }
  if (/diameter|^od$|^id$|^(?:outer|inner)\s+dia/.test(key)) {
    const m = value.match(/(\d+(?:\.\d+)?)\s*(mm|cm|in|")?/i);
    if (m) {
      const mm = round(lenToMm(Number(m[1]), m[2] ?? 'mm'), 2);
      if (/inner|inside|^id$/.test(key)) setOnce(f, 'innerDiameter', mm, mark, 'mechanical.inner_diameter_mm');
      else setOnce(f, 'outerDiameter', mm, mark, 'mechanical.outer_diameter_mm');
    }
    return;
  }
  if (/pitch|spacing/.test(key)) {
    const m = value.match(/(\d+(?:\.\d+)?)\s*(mm|in|")/i);
    if (m) setOnce(f, 'pinPitch', round(lenToMm(Number(m[1]), m[2]), 2), mark, 'mechanical.pin_pitch_mm');
    return;
  }
  if (/capacity/.test(key)) {
    const m = value.match(/(\d+(?:\.\d+)?)\s*(mAh|Ah)\b/i);
    if (m) setOnce(f, 'capacityMah', m[2].toLowerCase() === 'ah' ? Number(m[1]) * 1000 : Number(m[1]), mark, 'power_out.capacity_mah');
    return;
  }
  if (/forward\s+voltage|\bvf\b/.test(key)) {
    setOnce(f, 'forwardV', firstVolt(value)?.min, mark, 'power_in.forward_voltage_v');
    return;
  }
  if (/channels?/.test(key)) {
    const m = value.match(/\d+/);
    if (m) setOnce(f, 'channels', Number(m[0]), mark, 'channels');
    return;
  }
  if (/price|cost/.test(key)) {
    setOnce(f, 'price', parsePrice(value) ?? toNumber(value), mark, 'price_usd');
    return;
  }
  if (/^(?:manufacturer|brand|mfr)$/.test(key)) {
    setOnce(f, 'manufacturer', value.slice(0, 60), mark, 'manufacturer');
  }
}

// Context classifiers for free-text segments ----------------------------------

const CTX_IDLE = /quiescent|idle|sleep|standby|shutdown|no[- ]load|deep\s+sleep/i;
const CTX_OUT = /\boutput|\bvout\b|deliver|provid|generat|regulated\s+(?:to|at)|up\s+to\b.*\b(?:output|load)|boosts?\s+to|steps?\s+(?:up|down)\s+to|supplies\s+up\s+to/i;
const CTX_IN = /\binput|\bvin\b|\bsupply|operat|\bpower(?:ed)?\b|batter|works?\s+(?:with|from)|accepts?|\brange\b|\bfrom\b|\bvcc\b|\bvdd\b|as\s+low\s+as|run(?:s)?\s+(?:on|from)/i;
const CTX_LOGIC = /\blogic|\bi\/o\b|\bgpio|\bsignal|level|\b5\s?v[- ]?(?:safe|tolerant|compatible)/i;
const CTX_PEAK = /peak|stall|surge|burst|inrush|max(?:imum)?\b|up\s+to/i;
const CTX_REG = /regulator|\bldo\b/i;

function splitSegments(text: string): string[] {
  return text
    .split(/\n+|(?<=[^\d\s])\.(?=\s)|(?<=\d)\.(?=\s+[A-Z])|;|•|·|\||•/)
    .map((s) => s.trim())
    .filter((s) => s.length > 1 && s.length < 600);
}

const PROVIDER_CATEGORIES: ComponentCategory[] = ['power_source', 'regulator'];

function extractFreeText(text: string, f: Facts, category: ComponentCategory, mark: FieldSink) {
  const segments = splitSegments(text);
  const isProvider = PROVIDER_CATEGORIES.includes(category);

  for (const seg of segments) {
    const volts = parseVoltages(seg);
    const currents = parseCurrentsMa(seg);
    if (!volts.length && !currents.length) continue;
    const lower = seg.toLowerCase();

    const logicCtx = CTX_LOGIC.test(seg);
    const outCtx = CTX_OUT.test(seg);
    const inCtx = CTX_IN.test(seg);
    const powerWord = /\bpower|\bsupply|\bvin\b|batter|\binput/.test(lower);

    for (const v of volts) {
      // Look at the text right before the number for the tightest context.
      const before = seg.slice(Math.max(0, v.index - 48), v.index).toLowerCase();
      const after = seg.slice(v.index, v.index + 40).toLowerCase();
      const localLogic = /logic|i\/o|gpio|signal|level|tolerant|safe/.test(before + after);
      const localOut = /output|vout|generat|deliver|boost(?:s|ed)?\s+(?:it\s+)?(?:up\s+)?to|steps?\s+(?:up|down)\s+to|regulat\w*\s+(?:to|at)|provid/.test(before) || /\boutput\b/.test(after.slice(0, 18));
      const localIn = /input|vin|supply|operat|power|batter|from|as low as|accept|works?\s+with|run/.test(before) || /\binput\b/.test(after.slice(0, 18));

      if (/tolerant|safe/.test(after.slice(0, 20)) && v.max >= 5) {
        const negated = /\b(?:not|non|isn't|is not|aren't|never)[\s-]*$/.test(before);
        if (negated) f.fiveVTolerant = false;
        else if (f.fiveVTolerant === undefined) f.fiveVTolerant = true;
        mark('signal.five_v_tolerant');
        continue;
      }
      if ((localLogic || (logicCtx && !powerWord && !localIn)) && !localOut && v.max <= 5.5) {
        setOnce(f, 'logicV', v.min, mark, 'signal.logic_level_v');
        if (v.isRange && !f.logicRange) f.logicRange = [v.min, v.max];
        if (v.isRange && v.max >= 5 && v.min < 5 && f.fiveVTolerant === undefined) {
          f.fiveVTolerant = true;
          mark('signal.five_v_tolerant');
        }
        if (!(powerWord || /power\/logic|logic\/power/.test(lower))) continue;
      }
      if (localOut || (outCtx && !localIn && !inCtx)) {
        if (category === 'mcu' && CTX_REG.test(seg)) {
          setOnce(f, 'outMin', v.min, mark, 'power_out.min_v');
          setOnce(f, 'outMax', v.max, mark, 'power_out.max_v');
          continue;
        }
        setOnce(f, 'outMin', v.min, mark, 'power_out.min_v');
        setOnce(f, 'outMax', v.max, mark, 'power_out.max_v');
        if (v.isRange && /adjust/.test(lower)) f.outAdjustable = true;
        continue;
      }
      if (localIn || inCtx) {
        if (category === 'mcu' && CTX_REG.test(seg) && !/input|vin/.test(before)) {
          setOnce(f, 'outMin', v.min, mark, 'power_out.min_v');
          setOnce(f, 'outMax', v.max, mark, 'power_out.max_v');
          continue;
        }
        if (/as low as|down to|minimum|min\b/.test(before) && !v.isRange) {
          setOnce(f, 'inMin', v.min, mark, 'power_in.min_v');
          continue;
        }
        if (/up to|maximum|max\b/.test(before) && !v.isRange) {
          setOnce(f, 'inMax', v.max, mark, 'power_in.max_v');
          continue;
        }
        if (v.isRange) {
          setOnce(f, 'inMin', v.min, mark, 'power_in.min_v');
          setOnce(f, 'inMax', v.max, mark, 'power_in.max_v');
          f.inRangeFromText = true;
        } else {
          setOnce(f, 'inNom', v.min, mark, 'power_in.nominal_v');
        }
        continue;
      }
      if (!f.genericV || (v.isRange && !f.genericV.isRange)) f.genericV = v;
    }

    for (const c of currents) {
      const before = seg.slice(Math.max(0, c.index - 48), c.index).toLowerCase();
      const after = seg.slice(c.index, c.index + 30).toLowerCase();
      if (CTX_IDLE.test(before) || CTX_IDLE.test(after)) {
        setOnce(f, 'idleMa', c.ma, mark, 'power_in.idle_current_ma');
        continue;
      }
      if (category === 'mcu' && CTX_REG.test(seg)) {
        setOnce(f, 'regulatorMa', c.ma, mark, 'power_out.max_current_ma');
        continue;
      }
      if (/charg/.test(before) && category !== 'power_source') continue; // "500mA charge rate" is not a draw
      const local = before + after;
      if (/input\s+current/.test(local)) {
        setOnce(f, 'inMaxMa', c.ma, mark, 'power_in.max_current_ma');
        continue;
      }
      if (isProvider || category === 'driver' || category === 'bridge') {
        if (/output|continuous|deliver|provid|per\s+channel|load|discharge|up\s+to|max/.test(before) || /^[\d.\s]*(?:m?a|amps?)\s+(?:output|continuous|max)/.test(after)) {
          setOnce(f, 'outMaxMa', c.ma, mark, 'power_out.max_current_ma');
          if (/peak|burst|surge/.test(local)) setOnce(f, 'peakMa', c.ma, mark, 'power_out.peak_current_ma');
          continue;
        }
        setOnce(f, 'genericMa', c.ma, mark, 'current_ma');
        continue;
      }
      if (/stall|peak|surge|inrush|burst/.test(local)) {
        setOnce(f, 'peakMa', c.ma, mark, 'power_in.peak_current_ma');
        continue;
      }
      if (/max(?:imum)?\b|up\s+to/.test(before) || (CTX_PEAK.test(seg) && /max/.test(lower))) {
        setOnce(f, 'maxMa', c.ma, mark, 'power_in.max_current_ma');
        continue;
      }
      if (/typ|draw|consum|operat|uses|average|nominal|running|current/.test(local)) {
        setOnce(f, 'typMa', c.ma, mark, 'power_in.typical_current_ma');
        continue;
      }
      setOnce(f, 'genericMa', c.ma, mark, 'current_ma');
    }
  }
}

// ---------------------------------------------------------------------------
// Main deterministic extractor
// ---------------------------------------------------------------------------

/** Pulls "Key: Value" lines out of free text (for pasted datasheets / bullet lists). */
export function pairsFromText(text: string): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const line of normalizeText(text).split(/\n|•/)) {
    const m = line.trim().match(/^([A-Za-z][A-Za-z0-9 ()\/.,#?'-]{1,48}?)\s*[:=]\s*(.{1,200})$/);
    if (m && !/https?$/i.test(m[1])) out.push([m[1].trim(), m[2].trim()]);
  }
  return out;
}

export function cleanTitle(raw: string, source?: SourceKey): string {
  let t = normalizeText(raw).replace(/\s+/g, ' ').trim();
  t = t
    .replace(/\s*:\s*ID\s*\d+\s*:.*$/i, '') // Adafruit "<name> : ID 5477 : Adafruit Industries..."
    .replace(/\s*[|:–-]\s*Adafruit Industries.*$/i, '')
    .replace(/\s*[|–-]\s*SparkFun Electronics.*$/i, '')
    .replace(/^Pololu\s*-\s*/i, '')
    .replace(/\s*[|]\s*(?:Seeed Studio|DigiKey|Digi-Key|Mouser|Amazon\.com|AliExpress).*$/i, '')
    .replace(/^Amazon\.com\s*:\s*/i, '')
    .replace(/\s*:\s*(?:Electronics|Industrial & Scientific|Toys & Games).*$/i, '');
  if (source !== 'text' && t.includes(' | ')) {
    const parts = t.split(' | ').map((p) => p.trim());
    t = parts.sort((a, b) => b.length - a.length)[0];
  }
  return t.slice(0, 160);
}

function makeShortName(name: string, manufacturer: string): string {
  let s = name
    .replace(/\([^)]*\)/g, ' ')
    .replace(new RegExp(`^${manufacturer.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+`, 'i'), '')
    .replace(/^(?:Adafruit|SparkFun|Pololu|Seeed(?:\s+Studio)?|Grove\s*-)\s+/i, '')
    .replace(/\s+-\s+(?:STEMMA QT.*|Qwiic.*|with .*)$/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (s.length > 28) {
    const words = s.split(' ');
    let acc = '';
    for (const w of words) {
      if ((acc + ' ' + w).trim().length > 28) break;
      acc = (acc + ' ' + w).trim();
    }
    s = acc || s.slice(0, 28);
  }
  return s || name.slice(0, 28);
}

interface CategoryDefaults {
  min_v: number;
  max_v: number;
  nominal_v: number;
  typ_ma: number;
  max_ma: number;
}

const LOAD_DEFAULTS: Partial<Record<ComponentCategory, CategoryDefaults>> = {
  mcu: { min_v: 4.5, max_v: 5.5, nominal_v: 5, typ_ma: 50, max_ma: 250 },
  sensor: { min_v: 3.0, max_v: 5.5, nominal_v: 3.3, typ_ma: 1, max_ma: 5 },
  display: { min_v: 3.0, max_v: 5.5, nominal_v: 3.3, typ_ma: 20, max_ma: 50 },
  actuator: { min_v: 4.5, max_v: 5.5, nominal_v: 5, typ_ma: 100, max_ma: 500 },
  input: { min_v: 1.8, max_v: 5.5, nominal_v: 3.3, typ_ma: 0.1, max_ma: 1 },
  driver: { min_v: 2.7, max_v: 5.5, nominal_v: 3.3, typ_ma: 2, max_ma: 10 },
  bridge: { min_v: 1.65, max_v: 5.5, nominal_v: 3.3, typ_ma: 1, max_ma: 5 },
  regulator: { min_v: 2.7, max_v: 5.5, nominal_v: 3.7, typ_ma: 1, max_ma: 1000 },
};

const DEFAULT_DIMS: Record<ComponentCategory, [number, number, number]> = {
  power_source: [40, 30, 8],
  regulator: [15, 12, 4],
  driver: [25, 20, 5],
  mcu: [51, 23, 7],
  sensor: [25, 18, 4],
  actuator: [20, 20, 15],
  input: [12, 12, 6],
  display: [35, 25, 5],
  bridge: [20, 15, 3],
  passive: [10, 5, 3],
  mechanical: [50, 30, 5],
};

const DEFAULT_WEIGHT: Record<ComponentCategory, number> = {
  power_source: 25,
  regulator: 1,
  driver: 4,
  mcu: 6,
  sensor: 1.5,
  actuator: 10,
  input: 1,
  display: 6,
  bridge: 1,
  passive: 0.5,
  mechanical: 15,
};

/**
 * Deterministic spec extraction from free text. `title` is the product name
 * (or first line of pasted text). `url` is used for source detection and the
 * purchase link.
 */
export function extractSpecsFromText(text: string, title: string, url?: string, options: ExtractOptions = {}): ParseResult {
  const source: SourceKey = options.source ?? detectSource(url);
  const meta = options.meta ?? {};
  const warnings: string[] = [...(options.warnings ?? [])];
  const fields = new Set<string>();
  const mark: FieldSink = (n) => fields.add(n);
  const assumed: string[] = [];
  const assume = (msg: string) => {
    assumed.push(msg);
    warnings.push(msg);
  };

  const normText = normalizeText(text ?? '');
  const rawTitle = (title || meta.title || normText.split('\n').find((l) => l.trim().length > 2) || 'Imported part').trim();
  const name = cleanTitle(rawTitle, source) || 'Imported part';
  if (title || meta.title) mark('name');
  const haystack = `${name}\n${meta.description ?? ''}\n${normText}`;

  // ---- Category ------------------------------------------------------------
  const cls = classifyCategory(`${name}`, `${meta.description ?? ''}\n${normText}`, meta.breadcrumbs ?? []);
  let category = cls.category;
  if (cls.score === 0) {
    category = 'passive';
    assume('Could not classify this part from its text — defaulted category to "passive". Please review.');
  } else {
    mark('category');
  }

  // ---- Facts: structured pairs first, then free-text ------------------------
  const f: Facts = {};
  const pairs = [...(options.specPairs ?? []), ...pairsFromText(normText)];
  for (const [k, v] of pairs) applySpecPair(k, v, f, mark);
  extractFreeText(`${name}\n${normText}`, f, category, mark);

  // ---- Feature flags -----------------------------------------------------------
  const protocols = uniq(PROTOCOL_RULES.filter(([, re]) => re.test(haystack)).map(([p]) => p));
  const connectors = uniq(CONNECTOR_RULES.filter(([, re]) => re.test(haystack)).map(([c]) => c));
  const sdks = uniq(SDK_RULES.filter(([, re]) => re.test(haystack)).map(([s]) => s));
  const i2cAddrs = protocols.includes('I2C') || /address/i.test(haystack) ? detectI2cAddresses(haystack) : [];
  const stemma = /stemma\s?qt/i.test(haystack);
  const qwiic = /\bqwiic\b/i.test(haystack);
  const breadboardFriendly = /breadboard[- ]?(?:friendly|compatible)|compatible\s+with\s+(?:standard\s+)?(?:solderless\s+)?breadboards?|0\.1"\s*(?:spacing|pitch)|2\.54\s?mm\s*(?:spacing|pitch)/i.test(haystack);
  if (protocols.length) mark('signal.protocols');
  if (connectors.length) mark('connectors');
  if (sdks.length) mark('supported_sdks');
  if (i2cAddrs.length) mark('signal.i2c.default_addresses');

  if (f.efficiency === undefined) {
    const m = haystack.match(/efficien\w*[^\n%]{0,40}?\d{2}(?:\.\d+)?\s*%(?:\s*(?:to|-|–|and)\s*\d{2}(?:\.\d+)?\s*%)?|\d{2}(?:\.\d+)?\s*%(?:\s*(?:to|-|–)\s*\d{2}(?:\.\d+)?\s*%)?\s*(?:typical\s+)?efficien/i);
    if (m) setOnce(f, 'efficiency', parseEfficiency(m[0]), mark, 'power_out.efficiency_pct');
  }
  if (f.capacityMah === undefined) {
    const m = haystack.match(/(\d+(?:\.\d+)?)\s*(mAh|Ah)\b/);
    if (m) setOnce(f, 'capacityMah', m[2] === 'Ah' ? Number(m[1]) * 1000 : Number(m[1]), mark, 'power_out.capacity_mah');
  }
  {
    const m = haystack.match(/(\d{1,3})\s*C\s*(?:continuous|discharge|rat(?:ing|ed)|burst)|discharge\s+rate[^\d\n]{0,12}(\d{1,3})\s*C\b/i);
    if (m) setOnce(f, 'cRating', Number(m[1] ?? m[2]), mark, 'power_out.c_rating');
    const cells = haystack.match(/\b([1-6])\s?S(?:\d?P)?\b(?=[^a-z]|$)/);
    if (cells && category === 'power_source') f.cells = Number(cells[1]);
  }
  if (f.dims === undefined) {
    const dimLine = haystack.match(/(?:dimensions?|size|measures?)[^\n]{0,80}/i)?.[0];
    setOnce(f, 'dims', (dimLine && parseDimensionsMm(dimLine, true)) || parseDimensionsMm(haystack), mark, 'mechanical.dimensions_mm');
  }
  if (f.weightG === undefined) setOnce(f, 'weightG', parseWeightG(haystack), mark, 'mechanical.weight_g');
  if (f.outerDiameter === undefined) {
    const m =
      haystack.match(/(\d+(?:\.\d+)?)\s*mm\s*(?:outer\s+)?(?:diameter|dia\b\.?|OD\b|across)/i) ??
      haystack.match(/(?:outer\s+diameter|diameter|\bOD\b|Ø|⌀)\s*(?:of\s*)?[:=]?\s*(\d+(?:\.\d+)?)\s*mm/i);
    if (m) setOnce(f, 'outerDiameter', Number(m[1]), mark, 'mechanical.outer_diameter_mm');
  }
  if (f.innerDiameter === undefined) {
    const m = haystack.match(/(\d+(?:\.\d+)?)\s*mm\s*(?:inner\s+diameter|inside\s+diameter|ID\b)/) ?? haystack.match(/(?:inner|inside)\s+diameter\s*[:=]?\s*(\d+(?:\.\d+)?)\s*mm/i);
    if (m) setOnce(f, 'innerDiameter', Number(m[1]), mark, 'mechanical.inner_diameter_mm');
  }
  if (f.pinPitch === undefined) {
    if (/\b2\.54\s?mm\b|0\.1"\s*(?:pitch|spacing|header|centers)/i.test(haystack)) setOnce(f, 'pinPitch', 2.54, mark, 'mechanical.pin_pitch_mm');
    else if (/\b2\.0\s?mm\s+(?:pitch|header|spacing)/i.test(haystack)) setOnce(f, 'pinPitch', 2.0, mark, 'mechanical.pin_pitch_mm');
  }
  if (f.polarityProtected === undefined && /reverse[- ](?:voltage|polarity|battery)\s+protect/i.test(haystack)) {
    if (!/no\s+reverse|without\s+reverse|not\s+reverse/i.test(haystack)) {
      f.polarityProtected = true;
      mark('power_in.polarity_protected');
    }
  }
  if (f.forwardV === undefined) {
    const m = haystack.match(/(?:forward\s+voltage|\bVf\b)\s*(?:\(\w+\))?\s*[:=]?\s*(?:of\s+)?(?:about\s+|~)?(\d+(?:\.\d+)?)\s*V/i);
    if (m) setOnce(f, 'forwardV', Number(m[1]), mark, 'power_in.forward_voltage_v');
  }
  if (f.channels === undefined) {
    const m = haystack.match(/\b(\d{1,2})[- ]channel\b/i) ?? (/\bdual\b|\btwo[- ]channel\b/i.test(haystack) ? ['', '2'] : null);
    if (m) setOnce(f, 'channels', Number(m[1]), mark, 'channels');
  }
  if (category === 'mcu') {
    const g = haystack.match(/(\d{1,3})\s*(?:x\s*)?(?:GPIO|general[- ]purpose\s+I\/O|digital\s+(?:I\/O|pins)|I\/O\s+pins)/i);
    if (g) setOnce(f, 'gpio', Number(g[1]), mark, 'signal.gpio_count');
    const a = haystack.match(/(\d{1,2})\s*(?:x\s*)?(?:analog\s+(?:inputs?|pins)|ADC\s+(?:inputs?|pins|channels))/i);
    if (a) setOnce(f, 'adc', Number(a[1]), mark, 'signal.adc_count');
    const p = haystack.match(/(\d{1,2})\s*(?:x\s*)?PWM\s+(?:outputs?|pins|channels)/i);
    if (p) setOnce(f, 'pwm', Number(p[1]), mark, 'signal.pwm_count');
    const u = haystack.match(/(\d)\s*(?:x\s*)?(?:hardware\s+)?UARTs?/i);
    if (u) setOnce(f, 'uart', Number(u[1]), mark, 'signal.uart_count');
    const s = haystack.match(/(\d)\s*(?:x\s*)?SPI\b/i);
    if (s) setOnce(f, 'spi', Number(s[1]), mark, 'signal.spi_count');
  }

  // ---- Price / identity -------------------------------------------------------
  let price = meta.price_usd ?? f.price;
  if (price !== undefined) mark('price_usd');
  else {
    price = parsePrice(source === 'text' ? haystack : `${meta.description ?? ''}\n${normText.slice(0, 4000)}`);
    if (price !== undefined) {
      mark('price_usd');
      if (source !== 'text') warnings.push('Price was read from page text — double-check it is the single-unit price.');
    } else {
      price = 0;
      assume('No price found — set to $0.00.');
    }
  }

  let sku = meta.sku ?? f.sku;
  if (!sku) {
    const m =
      haystack.match(/Product\s+ID:?\s*(\d{2,6})\b/i) ??
      haystack.match(/(?:Pololu\s+)?item\s*#:?\s*(\d{2,6})\b/i) ??
      haystack.match(/\bSKU:?\s*([A-Z0-9][A-Z0-9-]{2,24})\b/i) ??
      (source === 'sparkfun' ? haystack.match(/\b([A-Z]{2,4}-\d{4,6})\b/) : null);
    if (m) sku = m[1];
  }
  if (!sku && url) {
    const m = url.match(/\/product\/(\d+)/) ?? url.match(/\/dp\/([A-Z0-9]{10})/) ?? url.match(/\/item\/(\d+)\.html/);
    if (m) sku = m[1];
  }
  if (sku) mark('sku');

  const manufacturer = meta.brand || f.manufacturer || SOURCE_MANUFACTURER[source] || (source === 'text' ? 'Unknown' : 'Generic');
  if (meta.brand || f.manufacturer) mark('manufacturer');

  // ---- Assemble power specs -------------------------------------------------------
  const lipo = /\bli-?po(?:ly(?:mer)?)?\b|\blithium[- ]?(?:ion|polymer)\b|\b18650\b/i;
  let power_in: PowerInputSpec | undefined;
  let power_out: PowerOutputSpec | undefined;
  let driver: SwitchDriverSpec | undefined;

  const pickPowerConnector = (prefs: ConnectorType[]): ConnectorType | undefined => prefs.find((c) => connectors.includes(c));

  if (category === 'power_source') {
    let min = f.outMin ?? f.inMin;
    let max = f.outMax ?? f.inMax;
    let nom = f.inNom;
    const gv = f.genericV;
    if (min === undefined && gv) {
      min = gv.min;
      max = gv.max;
    }
    const isLipo = lipo.test(haystack);
    if (isLipo) {
      const cells = f.cells ?? (min !== undefined && min >= 6.5 && min < 9 ? 2 : min !== undefined && min >= 10 && min < 13 ? 3 : 1);
      nom = nom ?? (min !== undefined && max === min ? min : round(3.7 * cells, 1));
      if (min === undefined || max === min) {
        min = round(3.0 * cells, 1);
        max = round(4.2 * cells, 1);
        assume(`LiPo voltage window assumed ${min}–${max} V (${cells}S).`);
      } else if (max !== undefined && min !== undefined && min > 3.2 * cells) {
        // Text gave nominal..full (e.g. 7.4–8.4V): sag floor is lower under load.
        nom = nom ?? round((min + max) / 2, 2);
      }
    }
    if (min === undefined || max === undefined) {
      min = min ?? max ?? 5;
      max = max ?? min;
      if (!fields.has('power_out.min_v')) assume(`Battery/supply voltage not found — assumed ${min} V.`);
    }
    nom = nom ?? (min === max ? min : round((min + max) / 2, 2));
    const maxMa = f.outMaxMa ?? f.maxMa ?? f.genericMa ?? (f.capacityMah && f.cRating ? f.capacityMah * f.cRating : undefined);
    power_out = {
      min_v: min,
      max_v: max,
      nominal_v: nom,
      max_current_ma: maxMa ?? (f.capacityMah ? f.capacityMah : 1000),
      topology: /usb|power\s+bank/i.test(name) ? 'usb' : /wall|adapter|power\s+supply/i.test(name) ? 'wall' : 'battery',
      connector: pickPowerConnector(['jst_ph_2pin', 'jst_xh_2pin', 'barrel_jack_5_5mm', 'usb_c', 'bare_leads', 'screw_terminal']),
    };
    if (isLipo) power_out.sag_min_v = round(min, 2);
    if (f.peakMa) power_out.peak_current_ma = f.peakMa;
    if (f.capacityMah) power_out.capacity_mah = f.capacityMah;
    if (f.cRating) power_out.c_rating = f.cRating;
    if (maxMa === undefined) assume(`Max discharge current not found — assumed ${power_out.max_current_ma} mA.`);
  } else if (category === 'regulator') {
    const topoOf = (s: string): PowerOutputSpec['topology'] | undefined =>
      /buck[- ]?boost|step[- ]?up\s*\/\s*(?:step[- ]?)?down|sepic/.test(s)
        ? 'buck_boost'
        : /\bboost\b|step[- ]?up/.test(s)
          ? 'boost'
          : /\bbuck\b|step[- ]?down/.test(s)
            ? 'buck'
            : /\bldo\b|low[- ]dropout|linear\s+regulator/.test(s)
              ? 'ldo'
              : undefined;
    const topology: PowerOutputSpec['topology'] =
      topoOf(name.toLowerCase()) ??
      topoOf((meta.breadcrumbs ?? []).join(' ').toLowerCase()) ??
      topoOf(`${meta.description ?? ''} ${normText.slice(0, 3000)}`.toLowerCase()) ??
      'buck';
    let outMin = f.outMin;
    let outMax = f.outMax;
    if (outMin === undefined) {
      const tm = name.match(/(\d+(?:\.\d+)?)\s*V\b/);
      if (tm) {
        outMin = outMax = Number(tm[1]);
        mark('power_out.nominal_v');
      }
    }
    if (outMin === undefined) {
      outMin = outMax = topology === 'boost' ? 5 : 3.3;
      assume(`Output voltage not found — assumed ${outMin} V.`);
    }
    outMax = outMax ?? outMin;
    const adjustable = Boolean(f.outAdjustable || /adjustable/i.test(name) || outMax !== outMin);
    let inMin = f.inMin;
    let inMax = f.inMax;
    if (inMin === undefined && inMax === undefined && f.genericV) {
      inMin = f.genericV.min;
      inMax = f.genericV.max;
    }
    if (inMin === undefined || inMax === undefined) {
      if (topology === 'boost') {
        inMin = inMin ?? 0.8;
        inMax = inMax ?? Math.max(outMin, 5.5);
      } else if (topology === 'ldo') {
        inMin = inMin ?? round(outMax + 0.3, 2);
        inMax = inMax ?? 6;
      } else {
        inMin = inMin ?? round(outMax + 1, 2);
        inMax = inMax ?? 36;
      }
      assume(`Input voltage window partially missing — assumed ${inMin}–${inMax} V for a ${topology} regulator.`);
    }
    // Free-text "nominal" voltages on regulator pages are usually the OUTPUT, so pick a typical source instead.
    const inNom = round(Math.min(inMax, Math.max(inMin, topology === 'boost' ? 3.7 : topology === 'ldo' ? 5 : 12)), 2);
    const eff = f.efficiency ?? (topology === 'ldo' ? round((outMin / inNom) * 100, 0) : 85);
    if (f.efficiency === undefined && topology !== 'ldo') assume('Efficiency not found — assumed 85%.');
    let outMa = f.outMaxMa ?? f.maxMa;
    if (outMa === undefined && f.inMaxMa !== undefined) {
      outMa = Math.round((f.inMaxMa * inNom * (eff / 100)) / Math.max(outMin, 0.1));
      if (topology !== 'boost') outMa = Math.min(outMa, f.inMaxMa);
      warnings.push(`Output current estimated at ${outMa} mA from the ${f.inMaxMa} mA input-current limit at ${inNom} V in.`);
    }
    if (outMa === undefined && f.genericMa !== undefined) {
      outMa = f.genericMa;
      warnings.push(`Output current taken from an unlabeled ${outMa} mA figure — please verify.`);
    }
    if (outMa === undefined) {
      outMa = 500;
      assume('Max output current not found — assumed 500 mA.');
    }
    const inMaxMa = f.inMaxMa ?? Math.round((outMax * outMa) / ((eff / 100) * Math.max(inMin, 0.5)));
    power_in = {
      min_v: inMin,
      max_v: inMax,
      nominal_v: inNom,
      typical_current_ma: f.idleMa ?? 1,
      max_current_ma: inMaxMa,
      idle_current_ma: f.idleMa,
      polarity_protected: f.polarityProtected,
      connector: pickPowerConnector(['jst_ph_2pin', 'screw_terminal', 'barrel_jack_5_5mm', 'usb_c', 'header_2_54mm', 'solder_pads']),
      accepts_raw_battery: inMin <= 3.0 && inMax >= 4.2 ? true : undefined,
    };
    power_out = {
      min_v: outMin,
      max_v: outMax,
      nominal_v: outMin,
      adjustable: adjustable || undefined,
      adjustable_min_v: adjustable ? outMin : undefined,
      adjustable_max_v: adjustable ? outMax : undefined,
      max_current_ma: outMa,
      peak_current_ma: f.peakMa,
      efficiency_pct: eff,
      topology,
    };
  } else if (category !== 'passive' && category !== 'mechanical') {
    const d = LOAD_DEFAULTS[category] ?? LOAD_DEFAULTS.sensor!;
    let min = f.inMin;
    let max = f.inMax;
    let nom = f.inNom;
    if (category === 'mcu' && min === undefined && max === undefined && lipo.test(haystack) && /charg/i.test(haystack)) {
      // Boards with a LiPo charger run from a 3.7 V cell or USB 5 V.
      min = 3.4;
      max = 6;
      nom = 5;
      warnings.push('Supply window inferred from USB + LiPo charger: 3.4–6 V.');
      mark('power_in.min_v');
    }
    if (min === undefined && max === undefined) {
      if (nom !== undefined) {
        min = round(nom * 0.9, 2);
        max = round(nom * 1.1, 2);
        warnings.push(`Only a nominal ${nom} V was given — assumed ±10% tolerance (${min}–${max} V).`);
      } else if (f.genericV) {
        if (f.genericV.isRange) {
          min = f.genericV.min;
          max = f.genericV.max;
        } else {
          nom = f.genericV.min;
          min = round(nom * 0.9, 2);
          max = round(nom * 1.1, 2);
          warnings.push(`Operating voltage ${nom} V found without a range — assumed ±10% tolerance (${min}–${max} V).`);
        }
        mark('power_in.nominal_v');
      }
    }
    if (min === undefined && max === undefined && f.logicRange && /regulator|level[- ]shift|3-5\s*V|3\.3-5\s*V/i.test(haystack) && category !== 'mcu') {
      [min, max] = f.logicRange;
      if (max >= 5 && max < 5.5) max = 5.5;
      warnings.push(`Supply window inferred from the on-board regulator / ${f.logicRange[0]}–${f.logicRange[1]} V logic compatibility.`);
      mark('power_in.min_v');
    }
    if (min === undefined || max === undefined) {
      min = min ?? (max !== undefined ? Math.min(d.min_v, max) : d.min_v);
      max = max ?? Math.max(d.max_v, min);
      assume(`Supply voltage not found — assumed ${min}–${max} V (typical for a ${category}).`);
    }
    nom = nom ?? (min === max ? min : min <= 3.3 && max >= 3.3 && ['sensor', 'display', 'bridge', 'input'].includes(category) ? 3.3 : max >= 5 && min <= 5 ? 5 : round((min + max) / 2, 2));

    let typ = f.typMa ?? f.genericMa;
    let mx = f.maxMa ?? f.peakMa;
    if (typ === undefined && mx === undefined) {
      typ = d.typ_ma;
      mx = d.max_ma;
      assume(`Current draw not found — assumed ${typ} mA typical / ${mx} mA max.`);
    }
    typ = typ ?? mx!;
    mx = Math.max(mx ?? typ, typ);

    const inductive = /\bmotors?\b(?!\s*driver)|\bsolenoid\b|\brelay\b|\bpump\b|\bservo\b|\bfan\b|\bcoil\b/i.test(name) && category === 'actuator';
    const bareLed = category === 'actuator' && /\bleds?\b/i.test(name) && (f.forwardV !== undefined || /current[- ]limit(?:ing)?\s+resistor|requires?\s+(?:a\s+)?resistor/i.test(haystack));

    power_in = {
      min_v: min,
      max_v: max,
      nominal_v: nom,
      typical_current_ma: typ,
      max_current_ma: mx,
      idle_current_ma: f.idleMa,
      inrush_multiplier: inductive && f.peakMa && typ ? round(f.peakMa / typ, 1) : inductive ? 3 : undefined,
      polarity_protected: f.polarityProtected,
      is_inductive: inductive || undefined,
      requires_current_limiting: bareLed || undefined,
      forward_voltage_v: f.forwardV,
      connector:
        category === 'mcu'
          ? pickPowerConnector(['usb_c', 'jst_ph_2pin', 'barrel_jack_5_5mm', 'header_2_54mm'])
          : pickPowerConnector(['jst_sh_stemma_qt', 'servo_3pin', 'jst_ph_2pin', 'jst_xh_2pin', 'barrel_jack_5_5mm', 'screw_terminal', 'bare_leads', 'header_2_54mm', 'usb_c', 'solder_pads']),
      accepts_raw_battery: category === 'mcu' && lipo.test(haystack) && /charg/i.test(haystack) ? true : undefined,
    };
    if (inductive && !f.peakMa) warnings.push('Inductive load — assumed 3× inrush/stall multiplier.');

    if (category === 'mcu' && (f.regulatorMa !== undefined || f.outMin !== undefined)) {
      const rv = f.outMin ?? f.logicV ?? 3.3;
      power_out = {
        min_v: rv,
        max_v: f.outMax ?? rv,
        nominal_v: rv,
        max_current_ma: f.regulatorMa ?? 250,
        topology: 'onboard_reg',
      };
      if (f.regulatorMa === undefined) assume('On-board regulator current not found — assumed 250 mA.');
    }

    if (category === 'driver' || category === 'bridge') {
      const lowerName = `${name} ${haystack.slice(0, 1500)}`.toLowerCase();
      const role: SwitchDriverSpec['role'] =
        category === 'bridge'
          ? /mux|multiplex|tca9548|pca9548/.test(lowerName)
            ? 'i2c_mux'
            : 'level_shifter'
          : /\brelay\b/.test(name.toLowerCase())
            ? 'relay'
            : /mosfet|transistor|darlington/.test(name.toLowerCase())
              ? 'mosfet_switch'
              : 'motor_driver';
      const loadV = f.maxLoadV ?? (role === 'level_shifter' || role === 'i2c_mux' ? 5.5 : f.outMax ?? max);
      const loadMa = f.outMaxMa ?? f.maxMa ?? (role === 'level_shifter' || role === 'i2c_mux' ? 20 : undefined);
      driver = {
        role,
        max_load_v: loadV,
        max_load_current_ma: loadMa ?? 1000,
        min_gate_logic_v: f.logicV !== undefined ? Math.min(f.logicV, 3.3) : role === 'relay' ? 3.3 : 3.0,
        max_gate_logic_v: f.fiveVTolerant || role === 'level_shifter' ? 5.5 : undefined,
        has_flyback_diode: /flyback|freewheel|kickback|snubber/i.test(haystack) || role === 'motor_driver' || undefined,
        channels: f.channels ?? (role === 'i2c_mux' ? 8 : role === 'level_shifter' ? 4 : undefined),
        pwm_capable: role === 'motor_driver' || role === 'mosfet_switch' || /\bpwm\b/i.test(haystack) || undefined,
      };
      if (loadMa === undefined) assume('Driver load current not found — assumed 1000 mA.');
      if (role === 'motor_driver' && f.maxLoadV === undefined && f.inMax !== undefined) {
        driver.max_load_v = f.inMax;
      }
    }
  }

  // ---- Signal ------------------------------------------------------------------
  let signal: SignalSpec | undefined;
  const signalish = ['mcu', 'sensor', 'display', 'driver', 'bridge', 'input', 'actuator'].includes(category);
  if (signalish && (protocols.length || f.logicV !== undefined || category === 'mcu' || category === 'sensor' || category === 'display')) {
    let logic = f.logicV;
    if (logic === undefined && ['mcu', 'sensor', 'display', 'bridge', 'driver'].includes(category)) {
      const isFiveVolt = /\barduino\s+(?:uno|mega|nano(?!\s*(?:33|esp32|every)))|atmega328|\b5\s?v\s+logic/i.test(haystack);
      logic = isFiveVolt ? 5 : 3.3;
      assume(`Logic level not stated — assumed ${logic} V.`);
    }
    signal = {
      logic_level_v: logic,
      five_v_tolerant: f.fiveVTolerant,
      protocols: protocols.length ? protocols : undefined,
    };
    if (category === 'mcu') {
      signal.gpio_count = f.gpio ?? 20;
      signal.adc_count = f.adc ?? 6;
      signal.pwm_count = f.pwm ?? Math.min(signal.gpio_count, 16);
      signal.uart_count = f.uart ?? 1;
      signal.spi_count = f.spi ?? 1;
      if (f.gpio === undefined) assume('GPIO count not found — assumed 20.');
      signal.protocols = uniq([...(signal.protocols ?? []), 'I2C', 'SPI', 'UART', 'PWM', 'ADC', 'GPIO'] as Protocol[]);
    } else {
      if (protocols.includes('SPI')) signal.requires_spi = true;
      if (protocols.includes('UART')) signal.requires_uart = true;
      if (category === 'actuator' && protocols.includes('PWM')) signal.requires_pwm = 1;
      if (category === 'actuator' && /servo/i.test(name)) signal.requires_pwm = 1;
      if (category === 'input') signal.requires_gpio = 1;
      if (category === 'sensor' && protocols.includes('ADC') && !protocols.includes('I2C')) signal.requires_adc = 1;
    }
    if (protocols.includes('I2C') || category === 'bridge') {
      const isMux = driver?.role === 'i2c_mux';
      signal.i2c = {
        role: category === 'mcu' ? 'master' : isMux ? 'mux' : 'slave',
        default_addresses: category === 'mcu' ? undefined : i2cAddrs.length ? i2cAddrs.slice(0, 1) : isMux ? ['0x70'] : undefined,
        configurable_addresses: category !== 'mcu' && i2cAddrs.length > 1 ? i2cAddrs.slice(1, 8) : undefined,
        channels: isMux ? driver?.channels ?? 8 : undefined,
        has_onboard_pullups: /pull-?ups?/i.test(haystack) && /(?:on-?board|built[- ]in|includes?|has)\b[^.\n]{0,40}pull-?ups?|pull-?ups?[^.\n]{0,30}(?:on-?board|included)/i.test(haystack) ? true : stemma || qwiic ? true : undefined,
      };
      if (!signal.i2c.default_addresses && category !== 'mcu' && protocols.includes('I2C')) warnings.push('I2C device but no 0x.. address found — add it manually to enable collision checks.');
    }
    if (protocols.includes('NeoPixel') && category === 'actuator') signal.requires_gpio = 1;
  }

  // ---- Mechanical ------------------------------------------------------------------
  let dims = f.dims;
  if (!dims) {
    if (f.outerDiameter) {
      dims = [f.outerDiameter, f.outerDiameter, 0];
      warnings.push(`Only a ${f.outerDiameter} mm diameter was found — length/height left at 0.`);
    } else {
      dims = DEFAULT_DIMS[category];
      assume(`Dimensions not found — assumed ${dims.join(' × ')} mm.`);
    }
  }
  let weight = f.weightG;
  if (weight === undefined) {
    weight = DEFAULT_WEIGHT[category];
    assume(`Weight not found — assumed ${weight} g.`);
  }
  const mechanical: MechanicalSpec = {
    dimensions_mm: dims,
    weight_g: weight,
    pin_pitch_mm: f.pinPitch,
    breadboard_friendly: breadboardFriendly || undefined,
    outer_diameter_mm: f.outerDiameter,
    inner_diameter_mm: f.innerDiameter,
    is_perfboard: /perf\s?board|proto\s?board|perma[- ]?proto/i.test(name) || undefined,
  };
  if (breadboardFriendly) mark('mechanical.breadboard_friendly');

  // ---- SDKs ------------------------------------------------------------------------
  let supported_sdks: SdkType[] = sdks;
  if (!supported_sdks.length) {
    supported_sdks = ['HardwareOnly'];
    if (['mcu', 'sensor', 'display'].includes(category)) warnings.push('No SDK/library support mentioned — marked HardwareOnly.');
  }

  // ---- Identity ---------------------------------------------------------------------
  const tags = uniq(
    [
      'imported',
      SOURCE_LABEL[source].toLowerCase().replace(/\s+/g, '-'),
      category,
      ...protocols.map((p) => p.toLowerCase()),
      stemma ? 'stemma-qt' : '',
      qwiic ? 'qwiic' : '',
      breadboardFriendly ? 'breadboard-friendly' : '',
      power_out?.topology ?? '',
      ...connectors.map((c) => `connector:${c}`),
    ].filter(Boolean),
  );

  const descSource = meta.description || normText.replace(/\s+/g, ' ').slice(0, 400);
  const description = (descSource.match(/^(.{40,280}?[.!])(\s|$)/)?.[1] ?? descSource.slice(0, 280)).trim();

  const idBase = sku ? `${slugify(sku)}-${slugify(name).slice(0, 24)}` : slugify(name);
  const id = `imported-${source === 'text' ? 'text' : slugify(SOURCE_LABEL[source])}-${idBase || 'part'}`.replace(/-+$/, '');

  const part: ComponentSpec = stripUndefined({
    id,
    name,
    short_name: makeShortName(name, manufacturer),
    manufacturer,
    sku: sku ? String(sku) : undefined,
    category,
    description: description || name,
    price_usd: price,
    purchase_url: url ?? '',
    datasheet_url: meta.datasheet_url,
    image_url: meta.image_url,
    source_badge: SOURCE_BADGE[source],
    power_in,
    power_out,
    driver,
    signal,
    mechanical,
    supported_sdks,
    tags,
    notes: assumed.length ? `Imported from ${SOURCE_LABEL[source]}. Assumed values: ${assumed.join(' ')}` : `Imported from ${SOURCE_LABEL[source]}.`,
  });
  if (meta.image_url) mark('image_url');
  if (meta.datasheet_url) mark('datasheet_url');

  // ---- Confidence ---------------------------------------------------------------------
  const keyFields = [
    'category',
    'price_usd',
    'power_in.min_v',
    'power_in.max_v',
    'power_out.min_v',
    'power_out.max_current_ma',
    'power_in.typical_current_ma',
    'signal.logic_level_v',
    'signal.protocols',
    'mechanical.dimensions_mm',
    'mechanical.weight_g',
    'supported_sdks',
  ];
  const keyHits = keyFields.filter((k) => fields.has(k)).length;
  let confidence = 0.15 + keyHits * 0.06 + Math.min(fields.size, 20) * 0.012 - assumed.length * 0.035;
  if (options.siteSpecific) confidence += 0.1;
  if (cls.score === 0) confidence -= 0.15;
  confidence = round(Math.max(0.05, Math.min(0.97, confidence)), 2);

  return {
    part,
    confidence,
    extractedFields: [...fields].sort(),
    warnings: uniq(warnings),
    sourceTitle: rawTitle,
    source,
  };
}

function stripUndefined<T>(obj: T): T {
  if (Array.isArray(obj)) return obj.map(stripUndefined) as unknown as T;
  if (obj && typeof obj === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      if (v === undefined) continue;
      out[k] = stripUndefined(v);
    }
    return out as T;
  }
  return obj;
}

// ---------------------------------------------------------------------------
// HTML parsing
// ---------------------------------------------------------------------------

type JsonObj = Record<string, unknown>;

function flattenJsonLd(node: unknown, out: JsonObj[] = []): JsonObj[] {
  if (Array.isArray(node)) node.forEach((n) => flattenJsonLd(n, out));
  else if (node && typeof node === 'object') {
    const o = node as JsonObj;
    out.push(o);
    if (o['@graph']) flattenJsonLd(o['@graph'], out);
    if (o.mainEntity) flattenJsonLd(o.mainEntity, out);
  }
  return out;
}

function typeIncludes(o: JsonObj, t: string): boolean {
  const ty = o['@type'];
  if (Array.isArray(ty)) return ty.some((x) => String(x).toLowerCase() === t.toLowerCase());
  return String(ty ?? '').toLowerCase() === t.toLowerCase();
}

function jsonLdImage(img: unknown): string | undefined {
  if (!img) return undefined;
  if (typeof img === 'string') return img;
  if (Array.isArray(img)) return jsonLdImage(img[0]);
  if (typeof img === 'object') return jsonLdImage((img as JsonObj).url ?? (img as JsonObj).contentUrl);
  return undefined;
}

function jsonLdPrice(offers: unknown): number | undefined {
  if (!offers) return undefined;
  if (Array.isArray(offers)) {
    for (const o of offers) {
      const p = jsonLdPrice(o);
      if (p !== undefined) return p;
    }
    return undefined;
  }
  if (typeof offers === 'object') {
    const o = offers as JsonObj;
    const cur = String(o.priceCurrency ?? 'USD').toUpperCase();
    const p = toNumber(o.price) ?? toNumber(o.lowPrice) ?? toNumber((o.priceSpecification as JsonObj | undefined)?.price);
    if (p !== undefined && (cur === 'USD' || !o.priceCurrency)) return round(p, 2);
    if (o.offers) return jsonLdPrice(o.offers);
  }
  return undefined;
}

function absolutize(href: string | undefined, base: string): string | undefined {
  if (!href) return undefined;
  try {
    return new URL(href, base).toString();
  } catch {
    return undefined;
  }
}

interface SiteRule {
  title?: string[];
  price?: string[];
  content?: string[];
  skuRe?: RegExp;
}

const SITE_RULES: Partial<Record<SourceKey, SiteRule>> = {
  adafruit: {
    title: ['h1.products_name', '#prod-right-side h1', 'h1.product-name-small', 'h1'],
    price: ['#prod-price [itemprop=price]', '[itemprop=price]', '#prod-price', '.product-price'],
    content: ['#description', '#tab-description-content', '#technical-details', '#tab-technical-details-content', '#prod-right-side', '.product-info'],
    skuRe: /Product\s+ID:?\s*(\d{2,6})/i,
  },
  sparkfun: {
    title: ['h1[itemprop=name]', 'h1.product-title', 'h1'],
    price: ['[itemprop=price]', '.product-price', '.price'],
    content: ['#description-tab', '#features-tab', '#specs-tab', '#documents-tab', '.product-description', '[itemprop=description]', '#product-tabs', 'main'],
    skuRe: /\bSKU:?\s*([A-Z]{2,4}-\d{4,6})\b/,
  },
  pololu: {
    title: ['h1#page_title', 'h1'],
    price: ['[itemprop=price]', '.price', '#price_table'],
    content: ['#contents', '.tab_page', 'table.specifications', '#product_description', 'main'],
    skuRe: /(?:Pololu\s+)?item\s*#:?\s*(\d{2,6})/i,
  },
  seeed: {
    title: ['h1.product-name', 'h1.page-title', 'h1'],
    price: ['[itemprop=price]', '.price', '.product-price'],
    content: ['.product-info-main', '#description', '.product.attribute.description', '#product-attribute-specs-table', 'main'],
    skuRe: /\bSKU:?\s*(\d{6,12})\b/i,
  },
  digikey: {
    title: ['h1', '[data-testid=product-overview-description]'],
    price: ['[data-testid=pricing-table] td', '[itemprop=price]'],
    content: ['[data-testid=product-attributes]', '#product-attributes', '#product-overview', 'main'],
  },
  mouser: {
    title: ['#spnManufacturerPartNumber', 'h1'],
    price: ['.pricing-table td', '[itemprop=price]'],
    content: ['#pdpProdInfo', '.specs-table', '#product-desc', 'main'],
  },
  amazon: {
    title: ['#productTitle', 'h1'],
    price: ['#corePrice_feature_div .a-offscreen', '.a-price .a-offscreen', '#priceblock_ourprice', '#price_inside_buybox'],
    content: ['#feature-bullets', '#productDetails_techSpec_section_1', '#productDetails_detailBullets_sections1', '#productOverview_feature_div', '#productDescription', '#detailBullets_feature_div'],
  },
  aliexpress: {
    title: ['h1[data-pl=product-title]', 'h1'],
    price: ['.product-price-value', '[class*=price--current]'],
    content: ['#product-description', '[class*=specification]', '#nav-specification', 'main'],
  },
};

/** Parses a fetched product page (any site) into a ComponentSpec. */
export function parseProductHtml(html: string, pageUrl: string, extraWarnings: string[] = []): ParseResult {
  const source = detectSource(pageUrl);
  const $ = cheerio.load(html);
  const rule = SITE_RULES[source] ?? {};
  const meta: PageMeta = {};
  let siteSpecific = false;

  // ---- JSON-LD ------------------------------------------------------------------
  const ldNodes: JsonObj[] = [];
  $('script[type="application/ld+json"]').each((_, el) => {
    const raw = $(el).contents().text().trim();
    if (!raw) return;
    try {
      flattenJsonLd(JSON.parse(raw), ldNodes);
    } catch {
      try {
        flattenJsonLd(JSON.parse(raw.replace(/[\u0000-\u001f]+/g, ' ')), ldNodes);
      } catch {
        /* ignore malformed JSON-LD */
      }
    }
  });
  const product = ldNodes.find((n) => typeIncludes(n, 'Product'));
  if (product) {
    meta.title = typeof product.name === 'string' ? product.name : undefined;
    meta.description = typeof product.description === 'string' ? cheerio.load(product.description).text().trim() : undefined;
    meta.image_url = absolutize(jsonLdImage(product.image), pageUrl);
    meta.price_usd = jsonLdPrice(product.offers);
    const sku = product.sku ?? product.mpn ?? product.productID;
    if (sku !== undefined && sku !== null && String(sku).trim()) meta.sku = String(sku).trim();
    const brand = product.brand ?? product.manufacturer;
    if (typeof brand === 'string') meta.brand = brand;
    else if (brand && typeof brand === 'object' && typeof (brand as JsonObj).name === 'string') meta.brand = String((brand as JsonObj).name);
  }
  const crumbs = ldNodes.find((n) => typeIncludes(n, 'BreadcrumbList'));
  if (crumbs && Array.isArray(crumbs.itemListElement)) {
    meta.breadcrumbs = (crumbs.itemListElement as JsonObj[])
      .map((i) => (typeof i.name === 'string' ? i.name : typeof (i.item as JsonObj | undefined)?.name === 'string' ? String((i.item as JsonObj).name) : ''))
      .filter(Boolean);
  }

  // ---- OpenGraph / meta / microdata -------------------------------------------------
  const metaContent = (sel: string) => $(sel).first().attr('content')?.trim() || undefined;
  meta.title = meta.title ?? metaContent('meta[property="og:title"]') ?? metaContent('meta[name="twitter:title"]');
  meta.description = meta.description ?? metaContent('meta[property="og:description"]') ?? metaContent('meta[name="description"]');
  meta.image_url = meta.image_url ?? absolutize(metaContent('meta[property="og:image"]') ?? metaContent('meta[name="twitter:image"]'), pageUrl);
  if (meta.price_usd === undefined) {
    const p = metaContent('meta[property="product:price:amount"]') ?? metaContent('meta[property="og:price:amount"]') ?? metaContent('meta[itemprop="price"]');
    const cur = metaContent('meta[property="product:price:currency"]') ?? metaContent('meta[property="og:price:currency"]') ?? 'USD';
    if (p && cur.toUpperCase() === 'USD') meta.price_usd = toNumber(p);
  }
  meta.brand = meta.brand ?? metaContent('meta[property="product:brand"]') ?? metaContent('meta[itemprop="brand"]');

  // ---- Site-specific selectors ----------------------------------------------------
  for (const sel of rule.title ?? []) {
    const t = $(sel).first().text().replace(/\s+/g, ' ').trim();
    if (t) {
      if (!meta.title || source === 'amazon') meta.title = t;
      siteSpecific = true;
      break;
    }
  }
  if (meta.price_usd === undefined) {
    for (const sel of rule.price ?? []) {
      const el = $(sel).first();
      if (!el.length) continue;
      const p = toNumber(el.attr('content')) ?? parsePrice(el.text());
      if (p !== undefined) {
        meta.price_usd = round(p, 2);
        break;
      }
    }
  }

  // Datasheet link
  $('a[href]').each((_, el) => {
    if (meta.datasheet_url) return;
    const href = $(el).attr('href') ?? '';
    const txt = $(el).text();
    if (/datasheet/i.test(txt) || /datasheet.*\.pdf|\.pdf$/i.test(href)) {
      if (/datasheet/i.test(txt + href)) meta.datasheet_url = absolutize(href, pageUrl);
    }
  });

  // ---- Clean DOM & extract spec pairs -----------------------------------------------
  $('script, style, noscript, svg, iframe, template, form select, sup').remove();
  $(
    'nav, header, footer, aside, #small_related_items, .linkable_item_list, [id*="related"], [class*="related"], [id*="recommend"], [class*="recommend"], [class*="also-bought"], [class*="upsell"], [class*="cross-sell"], [id*="recently"], [class*="recently"], [class*="mega-menu"], [class*="breadcrumb"]',
  ).remove();
  $('br').replaceWith('\n');

  const specPairs: Array<[string, string]> = [];
  $('tr').each((_, tr) => {
    const cells = $(tr).children('th, td');
    if (cells.length === 2) {
      const k = $(cells[0]).text().replace(/\s+/g, ' ').trim();
      const v = $(cells[1]).text().replace(/\s+/g, ' ').trim();
      if (k && v && k.length <= 80 && v.length <= 300) specPairs.push([k, v]);
    }
  });
  $('dl').each((_, dl) => {
    $(dl)
      .children('dt')
      .each((__, dt) => {
        const dd = $(dt).next('dd');
        const k = $(dt).text().replace(/\s+/g, ' ').trim();
        const v = dd.text().replace(/\s+/g, ' ').trim();
        if (k && v && k.length <= 80 && v.length <= 300) specPairs.push([k, v]);
      });
  });
  $('li').each((_, li) => {
    const t = $(li).text().replace(/\s+/g, ' ').trim();
    const m = t.match(/^([A-Za-z][A-Za-z0-9 ()\/.#?-]{1,48}?)\s*:\s*(.{1,200})$/);
    if (m) specPairs.push([m[1], m[2]]);
  });
  if (specPairs.some(([k]) => /operating voltage|output voltage|input voltage|output current/i.test(k))) siteSpecific = siteSpecific || source !== 'generic';

  // Block-level line breaks so text segmentation follows the page structure.
  $('p, li, tr, h1, h2, h3, h4, h5, h6, div, dt, dd, section, article, table').each((_, el) => {
    $(el).append('\n');
  });
  $('td, th').each((_, el) => {
    $(el).append(' ');
  });

  // ---- Main content text -------------------------------------------------------
  const chunks: string[] = [];
  for (const sel of rule.content ?? []) {
    $(sel).each((_, el) => {
      const t = $(el).text();
      if (t.trim()) chunks.push(t);
    });
  }
  // Heading-anchored sections: "Technical Details", "Specifications", "Features"...
  $('h2, h3, h4, strong, b').each((_, h) => {
    const ht = $(h).text().trim();
    if (!/^(technical\s+details|specifications?|specs|tech(?:nical)?\s+specs|features|product\s+details|key\s+features|parameters?)\b/i.test(ht)) return;
    const parts: string[] = [ht];
    let sib = $(h).next();
    let n = 0;
    while (sib.length && n < 12 && !/^h[1-4]$/i.test(sib.prop('tagName') ?? '')) {
      parts.push(sib.text());
      sib = sib.next();
      n++;
    }
    if (parts.length === 1) parts.push($(h).parent().text());
    chunks.push(parts.join('\n'));
  });
  if (!chunks.length) {
    const main = $('main, #content, #main, article, [role=main]').first();
    chunks.push((main.length ? main : $('body')).text());
  }
  if (chunks.length && rule.content?.length) siteSpecific = true;

  let text = chunks
    .join('\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n')
    .trim();
  if (text.length > 60_000) text = text.slice(0, 60_000);

  // Site-specific SKU from visible text
  if (!meta.sku && rule.skuRe) {
    const m = $('body').text().match(rule.skuRe);
    if (m) meta.sku = m[1];
  }
  if (!meta.sku && source === 'adafruit') {
    const m = $('title').text().match(/ID\s*(\d{2,6})/);
    if (m) meta.sku = m[1];
  }

  const htmlTitle = $('title').first().text().trim();
  const title = meta.title || htmlTitle || $('h1').first().text().trim();
  meta.title = title;

  const pairText = specPairs.map(([k, v]) => `${k.replace(/[:\s]+$/, '')}: ${v}`).join('\n');
  const fullText = `${meta.description ?? ''}\n${pairText}\n${text}`;
  return extractSpecsFromText(fullText, title, pageUrl, {
    specPairs,
    meta,
    source,
    siteSpecific,
    warnings: extraWarnings,
  });
}

// ---------------------------------------------------------------------------
// Search-result parsing (Adafruit / Pololu public search pages)
// ---------------------------------------------------------------------------

/** Extracts product hits from an Adafruit or Pololu search-results page. */
export function parseSearchResultsHtml(html: string, baseUrl: string, sourceLabel: string, limit = 8): SearchHit[] {
  const $ = cheerio.load(html);
  $('script, style, noscript, svg').remove();
  const hits = new Map<string, SearchHit>();
  const scopeEl = $('#productListing, #searchResults, .search-results, #search_results, #search-results, .productListing').first();
  const scope = scopeEl.length ? scopeEl : $('main').length ? $('main') : $('body');
  scope.find('a[href*="/product/"]').each((_, a) => {
    if (hits.size >= limit) return;
    const href = $(a).attr('href') ?? '';
    if (!/\/product\/\d+\/?(?:[?#].*)?$/.test(href)) return;
    const abs = absolutize(href, baseUrl);
    if (!abs) return;
    const key = abs.replace(/[?#].*$/, '').replace(/\/$/, '');

    let title =
      $(a).attr('data-name') ||
      $(a).attr('content') ||
      $(a).text().replace(/\s+/g, ' ').trim() ||
      $(a).find('img').attr('alt') ||
      $(a).attr('title') ||
      '';
    title = title
      .replace(/^Pololu item\s*\d+:\s*/i, '')
      .replace(/\.\s*$/, '')
      .replace(/\s*\$\s?\d[\d,]*(?:\.\d{2})?\s*$/, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!title || title.length < 4) {
      if (!hits.has(key)) return;
    }

    // Find the result "card" — the nearest ancestor containing a price or <dd> description.
    let container = $(a).parent();
    for (let i = 0; i < 5 && container.length; i++) {
      if (container.is('li, dt, article, tr') || container.find('[itemprop=price], .price').length) break;
      container = container.parent();
    }
    const priceAttr = container.find('[itemprop=price]').first().attr('content');
    const containerText = container.text().replace(/\s+/g, ' ').trim();
    const price = toNumber(priceAttr) ?? parsePrice(containerText);
    let snippet = '';
    if (container.is('dt')) snippet = container.next('dd').text().replace(/\s+/g, ' ').trim();
    if (!snippet) snippet = container.find('[itemprop=description], .productDescription, .description').first().text().replace(/\s+/g, ' ').trim();
    if (!snippet)
      snippet = containerText
        .split(title)
        .join(' ')
        .replace(/\b(?:Add to Cart|Notify Me|In stock|Out of stock|Discontinued)\b/gi, ' ')
        .replace(/\s+/g, ' ')
        .replace(/^[\s.,]+|[\s.,]+$/g, '');
    const img = container.find('img').first().attr('src');

    const prev = hits.get(key);
    if (prev) {
      if (!prev.title || prev.title.length < title.length) prev.title = title || prev.title;
      return;
    }
    hits.set(key, {
      title,
      url: key,
      price_usd: price !== undefined ? round(price, 2) : undefined,
      source: sourceLabel,
      snippet: snippet.slice(0, 220),
      image_url: absolutize(img, baseUrl),
      sku: key.match(/\/product\/(\d+)/)?.[1],
    });
  });
  return [...hits.values()].filter((h) => h.title);
}
