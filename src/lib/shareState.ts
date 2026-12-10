/**
 * Shareable build state: serialises a `BuildProject` (plus the custom parts it
 * actually uses) into a URL hash fragment, and parses it back defensively.
 *
 *   #b=<base64url( utf8( JSON({ v, p, c? }) ) )>
 *
 * A share link is untrusted input, so decoding never throws: anything that is
 * not a structurally valid payload yields `null`. Decoded objects are rebuilt
 * from the schema's known fields only, so unknown keys never reach the app.
 */

import type {
  BuildEdge,
  BuildNode,
  BuildProject,
  ComponentCategory,
  ComponentSpec,
  ConnectionType,
  ConnectorType,
  I2CSpec,
  MechanicalSpec,
  PowerInputSpec,
  PowerOutputSpec,
  SdkType,
  SignalSpec,
  SwitchDriverSpec,
} from '../types/schema';

/** Hash parameter that carries the encoded build. */
export const SHARE_HASH_KEY = 'b';

/** Bumped whenever the payload envelope changes incompatibly. */
const PAYLOAD_VERSION = 1;

/**
 * Refuse absurdly large fragments before spending time decoding them. Set at
 * the longest URL Chrome will carry, so anything a browser can open still decodes.
 */
const MAX_PAYLOAD_CHARS = 2_000_000;

export interface DecodedBuild {
  project: BuildProject;
  customParts: ComponentSpec[];
}

interface SharePayload {
  v: number;
  p: BuildProject;
  c?: ComponentSpec[];
}

// ---------------------------------------------------------------------------
// Base64url <-> UTF-8
// ---------------------------------------------------------------------------

function utf8ToBase64Url(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  // Chunked so large builds do not blow the argument limit of fromCharCode.
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlToUtf8(encoded: string): string | null {
  // Accept classic base64 too, in case something re-encoded the link.
  const base64 = encoded.replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, '');
  if (base64.length === 0 || base64.length % 4 === 1 || !/^[A-Za-z0-9+/]+$/.test(base64)) {
    return null;
  }
  const binary = atob(base64 + '='.repeat((4 - (base64.length % 4)) % 4));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  // `fatal` turns a cut-off multi-byte character into an error, not U+FFFD.
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

// ---------------------------------------------------------------------------
// Structural validation
// ---------------------------------------------------------------------------

const INVALID: unique symbol = Symbol('invalid');
type Invalid = typeof INVALID;
type Parser<T> = (value: unknown) => T | Invalid;

interface Field<T, R extends boolean> {
  required: R;
  parse: Parser<T>;
}

/**
 * One field descriptor per schema key. Adding, removing or re-typing a field in
 * `schema.ts` makes the matching shape below fail to compile, so the validator
 * cannot silently drift from the contract.
 */
type Shape<T> = {
  // eslint-disable-next-line @typescript-eslint/no-empty-object-type
  [K in keyof T]-?: {} extends Pick<T, K> ? Field<NonNullable<T[K]>, false> : Field<T[K], true>;
};

const req = <T>(parse: Parser<T>): Field<T, true> => ({ required: true, parse });
const opt = <T>(parse: Parser<T>): Field<T, false> => ({ required: false, parse });

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const str: Parser<string> = (value) => (typeof value === 'string' ? value : INVALID);
const num: Parser<number> = (value) =>
  typeof value === 'number' && Number.isFinite(value) ? value : INVALID;
const bool: Parser<boolean> = (value) => (typeof value === 'boolean' ? value : INVALID);

/** `members` is a `Record` so the compiler enforces that every union member is listed. */
function enumOf<T extends string>(members: Record<T, true>): Parser<T> {
  return (value) =>
    typeof value === 'string' && Object.hasOwn(members, value) ? (value as T) : INVALID;
}

function arrayOf<T>(item: Parser<T>): Parser<T[]> {
  return (value) => {
    if (!Array.isArray(value)) return INVALID;
    const out: T[] = [];
    for (const entry of value) {
      const parsed = item(entry);
      if (parsed === INVALID) return INVALID;
      out.push(parsed);
    }
    return out;
  };
}

function object<T extends object>(shape: Shape<T>): Parser<T> {
  const fields = Object.entries(shape) as Array<[string, Field<unknown, boolean>]>;
  return (value) => {
    if (!isRecord(value)) return INVALID;
    const out: Record<string, unknown> = {};
    for (const [key, field] of fields) {
      const raw = Object.hasOwn(value, key) ? value[key] : undefined;
      // JSON has no `undefined`; an optional `null` (e.g. a serialised NaN) is treated as absent.
      if (raw === undefined || (raw === null && !field.required)) {
        if (field.required) return INVALID;
        continue;
      }
      const parsed = field.parse(raw);
      if (parsed === INVALID) return INVALID;
      out[key] = parsed;
    }
    return out as T;
  };
}

/**
 * Part links end up in `href`/`src` attributes. A shared link must not be able
 * to smuggle in a script URL, so those are blanked rather than passed through.
 */
function urlField(options: { allowImageData?: boolean } = {}): Parser<string> {
  return (value) => {
    if (typeof value !== 'string') return INVALID;
    // Browsers ignore whitespace/control characters inside a scheme.
    const compact = value.replace(/[\u0000- \u007f-\u009f]/g, '');
    if (options.allowImageData && /^data:image\//i.test(compact)) return value;
    return /^(?:javascript|vbscript|data):/i.test(compact) ? '' : value;
  };
}

const dimensions: Parser<[number, number, number]> = (value) => {
  if (!Array.isArray(value) || value.length !== 3) return INVALID;
  const [x, y, z] = value.map(num);
  return x === INVALID || y === INVALID || z === INVALID ? INVALID : [x, y, z];
};

const connectionType = enumOf<ConnectionType>({
  power: true,
  gpio: true,
  i2c: true,
  spi: true,
  uart: true,
  pwm: true,
  adc: true,
  mechanical: true,
});

const connectorType = enumOf<ConnectorType>({
  jst_ph_2pin: true,
  jst_ph_2pin_reversed: true,
  jst_xh_2pin: true,
  jst_sh_stemma_qt: true,
  header_2_54mm: true,
  header_2_00mm: true,
  usb_c: true,
  barrel_jack_5_5mm: true,
  screw_terminal: true,
  solder_pads: true,
  bare_leads: true,
  servo_3pin: true,
  smd_only: true,
});

const sdkType = enumOf<SdkType>({
  Arduino: true,
  CircuitPython: true,
  MicroPython: true,
  'ESP-IDF': true,
  RaspberryPiOS: true,
  HardwareOnly: true,
});

const componentCategory = enumOf<ComponentCategory>({
  power_source: true,
  regulator: true,
  driver: true,
  mcu: true,
  sensor: true,
  actuator: true,
  input: true,
  display: true,
  bridge: true,
  passive: true,
  mechanical: true,
});

const powerInput = object<PowerInputSpec>({
  min_v: req(num),
  max_v: req(num),
  nominal_v: req(num),
  typical_current_ma: req(num),
  max_current_ma: req(num),
  idle_current_ma: opt(num),
  inrush_multiplier: opt(num),
  polarity_protected: opt(bool),
  is_inductive: opt(bool),
  requires_current_limiting: opt(bool),
  forward_voltage_v: opt(num),
  connector: opt(connectorType),
  accepts_raw_battery: opt(bool),
});

const powerOutput = object<PowerOutputSpec>({
  min_v: req(num),
  max_v: req(num),
  nominal_v: req(num),
  sag_min_v: opt(num),
  adjustable: opt(bool),
  adjustable_min_v: opt(num),
  adjustable_max_v: opt(num),
  max_current_ma: req(num),
  peak_current_ma: opt(num),
  efficiency_pct: opt(num),
  topology: opt(
    enumOf<NonNullable<PowerOutputSpec['topology']>>({
      battery: true,
      wall: true,
      usb: true,
      boost: true,
      buck: true,
      buck_boost: true,
      ldo: true,
      switch: true,
      onboard_reg: true,
    }),
  ),
  capacity_mah: opt(num),
  c_rating: opt(num),
  dual_rail_negative: opt(bool),
  connector: opt(connectorType),
  polarity: opt(
    enumOf<NonNullable<PowerOutputSpec['polarity']>>({ standard: true, reversed: true }),
  ),
});

const switchDriver = object<SwitchDriverSpec>({
  max_load_v: req(num),
  max_load_current_ma: req(num),
  min_gate_logic_v: req(num),
  max_gate_logic_v: opt(num),
  has_flyback_diode: opt(bool),
  channels: opt(num),
  pwm_capable: opt(bool),
  role: req(
    enumOf<SwitchDriverSpec['role']>({
      mosfet_switch: true,
      motor_driver: true,
      relay: true,
      level_shifter: true,
      i2c_mux: true,
    }),
  ),
});

const i2cSpec = object<I2CSpec>({
  role: req(enumOf<I2CSpec['role']>({ master: true, slave: true, mux: true })),
  default_addresses: opt(arrayOf(str)),
  configurable_addresses: opt(arrayOf(str)),
  channels: opt(num),
  bus_count: opt(num),
  requires_pullups: opt(bool),
  has_onboard_pullups: opt(bool),
});

const signalSpec = object<SignalSpec>({
  logic_level_v: opt(num),
  five_v_tolerant: opt(bool),
  gpio_count: opt(num),
  gpio_max_ma: opt(num),
  pwm_count: opt(num),
  adc_count: opt(num),
  spi_count: opt(num),
  uart_count: opt(num),
  requires_gpio: opt(num),
  requires_pwm: opt(num),
  requires_adc: opt(num),
  requires_spi: opt(bool),
  requires_uart: opt(bool),
  i2c: opt(i2cSpec),
  protocols: opt(
    arrayOf(
      enumOf<NonNullable<SignalSpec['protocols']>[number]>({
        I2C: true,
        SPI: true,
        UART: true,
        PWM: true,
        ADC: true,
        GPIO: true,
        OneWire: true,
        NeoPixel: true,
      }),
    ),
  ),
});

const mechanicalSpec = object<MechanicalSpec>({
  dimensions_mm: req(dimensions),
  weight_g: req(num),
  pin_pitch_mm: opt(num),
  breadboard_friendly: opt(bool),
  mounting_holes_mm: opt(num),
  outer_diameter_mm: opt(num),
  inner_diameter_mm: opt(num),
  is_perfboard: opt(bool),
});

/** Flat `{ key: string | number }` map; anything nested is rejected. */
const specsMeta: Parser<Record<string, string | number>> = (value) => {
  if (!isRecord(value)) return INVALID;
  const out: Record<string, string | number> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (typeof raw === 'string' || (typeof raw === 'number' && Number.isFinite(raw))) out[key] = raw;
  }
  return out;
};

const componentSpec = object<ComponentSpec>({
  id: req(str),
  name: req(str),
  short_name: req(str),
  manufacturer: req(str),
  sku: opt(str),
  category: req(componentCategory),
  description: req(str),
  price_usd: req(num),
  purchase_url: req(urlField()),
  datasheet_url: opt(urlField()),
  image_url: opt(urlField({ allowImageData: true })),
  source_badge: opt(
    enumOf<NonNullable<ComponentSpec['source_badge']>>({
      Adafruit: true,
      SparkFun: true,
      Pololu: true,
      Seeed: true,
      DigiKey: true,
      Unilight: true,
      Generic: true,
      Imported: true,
      LCSC: true,
      Parametrek: true,
    }),
  ),
  subcategory: opt(str),
  specs_meta: opt(specsMeta),
  power_in: opt(powerInput),
  power_out: opt(powerOutput),
  driver: opt(switchDriver),
  signal: opt(signalSpec),
  mechanical: req(mechanicalSpec),
  supported_sdks: req(arrayOf(sdkType)),
  tags: opt(arrayOf(str)),
  notes: opt(str),
});

const buildNode = object<BuildNode>({
  instanceId: req(str),
  componentId: req(str),
  label: opt(str),
  configured_v_out: opt(num),
  configured_i2c_address: opt(str),
  configured_load_ma: opt(num),
  configured_mode: opt(str),
  position: opt(object<NonNullable<BuildNode['position']>>({ x: req(num), y: req(num) })),
});

const buildEdge = object<BuildEdge>({
  id: req(str),
  fromInstanceId: req(str),
  toInstanceId: req(str),
  type: req(connectionType),
  label: opt(str),
});

const buildProject = object<BuildProject>({
  id: req(str),
  name: req(str),
  description: opt(str),
  target_sdk: opt(sdkType),
  nodes: req(arrayOf(buildNode)),
  edges: req(arrayOf(buildEdge)),
});

const sharePayload = object<SharePayload>({
  v: req(num),
  p: req(buildProject),
  c: opt(arrayOf(componentSpec)),
});

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** Custom parts that `project` places on the canvas, de-duplicated by id (first one wins). */
function pickReferencedParts(project: BuildProject, customParts: ComponentSpec[]): ComponentSpec[] {
  const referenced = new Set(project.nodes.map((node) => node.componentId));
  const seen = new Set<string>();
  return customParts.filter((part) => {
    if (!referenced.has(part.id) || seen.has(part.id)) return false;
    seen.add(part.id);
    return true;
  });
}

/** Pulls the raw `b` value out of `#b=...`, `b=...`, `#x=1&b=...` or a full URL. */
function extractPayload(input: string): string | null {
  const hashIndex = input.indexOf('#');
  const fragment = hashIndex >= 0 ? input.slice(hashIndex + 1) : input;
  const prefix = `${SHARE_HASH_KEY}=`;
  for (const part of fragment.split('&')) {
    if (part.startsWith(prefix)) {
      const raw = part.slice(prefix.length);
      // Some chat apps percent-encode fragments when they linkify.
      return raw.includes('%') ? decodeURIComponent(raw) : raw;
    }
  }
  return null;
}

/**
 * Encodes a build as a `#b=...` hash fragment (URL-safe base64, no padding).
 * Only the `customParts` referenced by `project.nodes` are embedded; catalog
 * parts travel by id alone, which keeps links short.
 */
export function encodeBuildToHash(project: BuildProject, customParts: ComponentSpec[] = []): string {
  const referenced = pickReferencedParts(project, customParts);
  const payload: SharePayload = { v: PAYLOAD_VERSION, p: project };
  if (referenced.length > 0) payload.c = referenced;
  return `#${SHARE_HASH_KEY}=${utf8ToBase64Url(JSON.stringify(payload))}`;
}

/**
 * Parses and structurally validates a `#b=...` hash. Returns `null` for
 * anything empty, truncated, corrupt, oversized or of an unknown version —
 * it never throws.
 */
export function decodeBuildFromHash(hash: string): DecodedBuild | null {
  try {
    if (typeof hash !== 'string') return null;
    const encoded = extractPayload(hash);
    if (!encoded || encoded.length > MAX_PAYLOAD_CHARS) return null;

    const json = base64UrlToUtf8(encoded);
    if (json === null) return null;

    const payload = sharePayload(JSON.parse(json));
    if (payload === INVALID || payload.v !== PAYLOAD_VERSION) return null;

    return {
      project: payload.p,
      customParts: pickReferencedParts(payload.p, payload.c ?? []),
    };
  } catch {
    return null;
  }
}

/** Returns `currentHref` with its hash replaced by the encoded build (path and query are kept). */
export function buildShareUrl(
  currentHref: string,
  project: BuildProject,
  customParts: ComponentSpec[] = [],
): string {
  const hashIndex = currentHref.indexOf('#');
  const base = hashIndex >= 0 ? currentHref.slice(0, hashIndex) : currentHref;
  return base + encodeBuildToHash(project, customParts);
}
