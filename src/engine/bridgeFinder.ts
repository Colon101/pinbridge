/**
 * Bridge finder: scores the *loaded* catalog (seeded, scraped or imported
 * parts alike) to pick the best "missing part" for a given failure.
 * Nothing here hard-codes a part ID — every finder is a ranked filter.
 */
import type { ComponentSpec, ConnectorType } from '@/types/schema';
import { hasKeyword, isFlybackDiode, isI2cMux, isLevelShifter, isPowerSource, isResistor } from './graphUtils';

export interface RankedBridge {
  comp: ComponentSpec;
  score: number;
  /** For adjustable converters: the output voltage to dial in. */
  configured_v_out?: number;
  why: string;
}

const volume = (c: ComponentSpec): number => {
  const [l, w, h] = c.mechanical?.dimensions_mm ?? [0, 0, 0];
  return Math.max(1, l * w * h);
};

function best(cands: RankedBridge[]): RankedBridge | undefined {
  return [...cands].sort((a, b) => b.score - a.score || a.comp.price_usd - b.comp.price_usd || a.comp.id.localeCompare(b.comp.id))[0];
}

function ranked(cands: RankedBridge[]): RankedBridge[] {
  return [...cands].sort((a, b) => b.score - a.score || a.comp.price_usd - b.comp.price_usd || a.comp.id.localeCompare(b.comp.id));
}

// ───────────────────────── voltage converters ─────────────────────────

export interface SupplyWindow {
  /** Lowest the source will sag to under load. */
  sag: number;
  min: number;
  nominal: number;
  max: number;
}

export interface LoadWindow {
  min_v: number;
  max_v: number;
  nominal_v: number;
}

/** Can this converter produce `v`? Returns the voltage to configure (or undefined for a fixed part already in range). */
function outputFor(c: ComponentSpec, sink: LoadWindow): { ok: boolean; configured?: number; vOut: number } {
  const po = c.power_out!;
  if (po.adjustable) {
    const lo = po.adjustable_min_v ?? po.min_v;
    const hi = po.adjustable_max_v ?? po.max_v;
    if (sink.nominal_v >= lo - 1e-6 && sink.nominal_v <= hi + 1e-6) return { ok: true, configured: sink.nominal_v, vOut: sink.nominal_v };
    return { ok: false, vOut: po.nominal_v };
  }
  const v = po.nominal_v;
  return { ok: v >= sink.min_v - 1e-6 && v <= sink.max_v + 1e-6, vOut: v };
}

function rankConverters(
  catalog: ComponentSpec[],
  source: SupplyWindow,
  sink: LoadWindow,
  loadMa: number,
  direction: 'boost' | 'buck',
): RankedBridge[] {
  const out: RankedBridge[] = [];
  for (const c of catalog) {
    const po = c.power_out;
    const pin = c.power_in;
    if (!po || !pin || isPowerSource(c) || c.category === 'mcu') continue;
    const topo = po.topology ?? (c.category === 'regulator' ? (po.efficiency_pct ? 'buck_boost' : 'ldo') : undefined);
    if (!topo || topo === 'switch' || topo === 'onboard_reg') continue;
    const allowed = direction === 'boost' ? ['boost', 'buck_boost'] : ['buck', 'ldo', 'buck_boost'];
    if (!allowed.includes(topo)) continue;
    // input window must cover the source from sag to full charge
    if (pin.min_v > source.sag + 1e-6 || pin.max_v < source.max - 1e-6) continue;
    const o = outputFor(c, sink);
    if (!o.ok) continue;
    if (direction === 'boost' && o.vOut <= source.nominal) continue;
    if (po.max_current_ma < loadMa) continue;

    let score = 100;
    const reasons: string[] = [];
    const headroom = loadMa > 0 ? po.max_current_ma / loadMa : 10;
    if (headroom >= 1.25) {
      score += 15;
      reasons.push(`${Math.round((1 - loadMa / po.max_current_ma) * 100)}% current headroom`);
    } else {
      score -= 25;
      reasons.push('thin current headroom');
    }
    if (headroom > 20) score -= 5; // gross overkill
    const eff = po.efficiency_pct ?? (topo === 'ldo' ? 0 : 85);
    score += topo === 'ldo' ? 0 : (eff - 80) * 1.5; // every % is battery life
    if (topo !== direction && !(direction === 'buck' && topo === 'ldo')) score -= 2; // buck-boost works fine, slightly less direct
    if (c.mechanical?.breadboard_friendly) score += 3;
    if (po.dual_rail_negative) {
      score -= 30;
      reasons.push('dual ± rail is overkill');
    }
    if (topo === 'ldo') {
      const heat = ((source.max - o.vOut) * loadMa) / 1000;
      if (heat > 0.75) score -= 60;
      else score += 5; // simple, quiet, cheap
      reasons.push(`linear, dissipates ≈${heat.toFixed(2)}W`);
    }
    if (pin.min_v <= source.min) score += 4; // runs the battery all the way down
    score -= Math.min(15, c.price_usd * 0.6);
    score -= Math.min(12, Math.log10(volume(c)) * 3);
    out.push({
      comp: c,
      score,
      configured_v_out: o.configured,
      why: `${c.short_name || c.name}: ${pin.min_v}–${pin.max_v}V in → ${fmtV(o.vOut)} out, ${po.max_current_ma}mA${
        po.efficiency_pct ? `, ${po.efficiency_pct}% efficient` : ''
      }${reasons.length ? ` (${reasons.join(', ')})` : ''}`,
    });
  }
  return ranked(out);
}

const fmtV = (v: number) => `${Number(v.toFixed(2))}V`;

/** Best step-up converter for an undervoltage (source.max < sink.min). */
export function findBoostConverter(catalog: ComponentSpec[], source: SupplyWindow, sink: LoadWindow, loadMa: number): RankedBridge | undefined {
  return best(rankConverters(catalog, source, sink, loadMa, 'boost'));
}

/** Best step-down converter or LDO for an overvoltage (source.min > sink.max). */
export function findBuckConverter(catalog: ComponentSpec[], source: SupplyWindow, sink: LoadWindow, loadMa: number): RankedBridge | undefined {
  return best(rankConverters(catalog, source, sink, loadMa, 'buck'));
}

export function rankBoostConverters(catalog: ComponentSpec[], source: SupplyWindow, sink: LoadWindow, loadMa: number): RankedBridge[] {
  return rankConverters(catalog, source, sink, loadMa, 'boost');
}

// ───────────────────────── switches & drivers ─────────────────────────

export interface SwitchNeed {
  logicV: number;
  loadV: number;
  loadMa: number;
  inductive?: boolean;
}

/** Best logic-level load switch (MOSFET preferred, relay as fallback). */
export function findLoadSwitch(catalog: ComponentSpec[], need: SwitchNeed): RankedBridge | undefined {
  const out: RankedBridge[] = [];
  for (const c of catalog) {
    const d = c.driver;
    if (!d || (d.role !== 'mosfet_switch' && d.role !== 'relay')) continue;
    if (d.min_gate_logic_v > need.logicV + 1e-6) continue;
    if (d.max_gate_logic_v !== undefined && d.max_gate_logic_v < need.logicV - 1e-6) continue;
    if (d.max_load_v < need.loadV || d.max_load_current_ma < need.loadMa) continue;
    let score = 100;
    const vOk = d.max_load_v >= need.loadV * 1.25;
    const iOk = d.max_load_current_ma >= need.loadMa * 1.25;
    score += vOk ? 15 : -30;
    score += iOk ? 15 : -30;
    if (d.role === 'mosfet_switch') score += 10;
    if (d.pwm_capable) score += 4;
    if (need.inductive) score += d.has_flyback_diode ? 20 : -10;
    else if (d.has_flyback_diode) score += 3;
    score += Math.min(8, (need.logicV - d.min_gate_logic_v) * 6); // gate overdrive margin
    score -= Math.min(15, c.price_usd * 0.8);
    out.push({
      comp: c,
      score,
      why: `${c.short_name || c.name}: turns fully on at ${d.min_gate_logic_v}V gate (your logic is ${need.logicV}V), rated ${d.max_load_v}V / ${d.max_load_current_ma}mA vs load ${fmtV(need.loadV)} / ${Math.round(need.loadMa)}mA${
        d.has_flyback_diode ? ', built-in flyback diode' : ''
      }`,
    });
  }
  return best(out);
}

/** Best H-bridge / motor driver (with integrated flyback) for inductive loads. */
export function findMotorDriver(catalog: ComponentSpec[], need: SwitchNeed): RankedBridge | undefined {
  const out: RankedBridge[] = [];
  for (const c of catalog) {
    const d = c.driver;
    if (!d || d.role !== 'motor_driver') continue;
    if (d.min_gate_logic_v > need.logicV + 1e-6) continue;
    if (d.max_load_v < need.loadV || d.max_load_current_ma < need.loadMa) continue;
    let score = 100;
    if (d.has_flyback_diode) score += 25;
    score += d.max_load_v >= need.loadV * 1.25 ? 10 : -10;
    score += d.max_load_current_ma >= need.loadMa * 1.25 ? 10 : -15;
    if (d.pwm_capable !== false) score += 3;
    score -= Math.min(15, c.price_usd * 0.6);
    out.push({
      comp: c,
      score,
      why: `${c.short_name || c.name}: ${d.max_load_v}V / ${d.max_load_current_ma}mA per channel, logic ≥${d.min_gate_logic_v}V${
        d.has_flyback_diode ? ', internal flyback protection' : ''
      }`,
    });
  }
  return best(out);
}

export type BusKind = 'i2c' | 'uart' | 'spi' | 'gpio' | 'pwm' | 'neopixel';

/** Best bidirectional level shifter: BSS138-style for open-drain I2C/UART, push-pull (TXB/AHCT) for SPI/GPIO. */
export function findLevelShifter(catalog: ComponentSpec[], bus: BusKind, lowV: number, highV: number): RankedBridge | undefined {
  const out: RankedBridge[] = [];
  const openDrain = bus === 'i2c' || bus === 'uart';
  for (const c of catalog) {
    if (!isLevelShifter(c)) continue;
    if (bus === 'i2c' && hasKeyword(c, 'not-for-i2c', 'not for i2c', 'not_for_i2c')) continue;
    const d = c.driver!;
    if (d.max_load_v + 1e-6 < highV) continue;
    if (d.min_gate_logic_v > lowV + 1e-6) continue;
    let score = 100;
    const bss = hasKeyword(c, 'bss138', 'i2c-safe', 'i2c safe', 'open-drain', 'open drain') || (c.signal?.protocols ?? []).includes('I2C');
    const pushPull = hasKeyword(c, 'txb', 'ahct', '74hct', 'spi', 'push-pull', 'neopixel', 'fast');
    if (openDrain) score += bss ? 20 : pushPull && hasKeyword(c, 'txb') ? -15 : 0;
    else score += pushPull ? 20 : bss ? -5 : 0;
    if (bus === 'neopixel' && hasKeyword(c, 'ahct', 'neopixel')) score += 15;
    score += Math.min(6, (d.channels ?? 1) * 1.5);
    score -= Math.min(12, c.price_usd * 0.8);
    out.push({
      comp: c,
      score,
      why: `${c.short_name || c.name}: ${d.channels ?? '?'}-channel ${lowV}V↔${highV}V translator${openDrain ? ' (open-drain friendly for ' + bus.toUpperCase() + ')' : ''}`,
    });
  }
  return best(out);
}

/** Best I2C multiplexer for address collisions. */
export function findI2cMux(catalog: ComponentSpec[], avoidAddresses: string[] = []): RankedBridge | undefined {
  const out: RankedBridge[] = [];
  for (const c of catalog) {
    if (!isI2cMux(c)) continue;
    const ch = c.signal?.i2c?.channels ?? c.driver?.channels ?? 2;
    let score = 100 + Math.min(16, ch * 2) - Math.min(12, c.price_usd * 0.8);
    const addrs = [...(c.signal?.i2c?.default_addresses ?? []), ...(c.signal?.i2c?.configurable_addresses ?? [])];
    if (addrs.length && addrs.every((a) => avoidAddresses.includes(a))) score -= 80;
    out.push({ comp: c, score, why: `${c.short_name || c.name}: 1-to-${ch} I2C switch — puts identical addresses on separate channels` });
  }
  return best(out);
}

export function findFlybackDiode(catalog: ComponentSpec[]): RankedBridge | undefined {
  return best(
    catalog
      .filter(isFlybackDiode)
      .map((c) => ({
        comp: c,
        score: 100 + (hasKeyword(c, 'flyback') ? 10 : 0) + (hasKeyword(c, '1n4007', '1n400', '1n58') ? 5 : 0) - c.price_usd,
        why: `${c.short_name || c.name}: reverse-biased across the coil to clamp back-EMF`,
      })),
  );
}

export function findResistor(catalog: ComponentSpec[]): RankedBridge | undefined {
  return best(
    catalog
      .filter(isResistor)
      .map((c) => ({
        comp: c,
        score: 100 + (hasKeyword(c, 'kit', 'assortment') ? 5 : 0) + (hasKeyword(c, 'current') ? 5 : 0) - c.price_usd,
        why: `${c.short_name || c.name}`,
      })),
  );
}

// ───────────────────────── resistor math ─────────────────────────

const E12 = [1.0, 1.2, 1.5, 1.8, 2.2, 2.7, 3.3, 3.9, 4.7, 5.6, 6.8, 8.2];

/** Rounds *up* to the next E12 standard value (so LED current never exceeds target). */
export function roundUpToE12(ohms: number): number {
  if (!(ohms > 0)) return 10;
  const decade = Math.floor(Math.log10(ohms));
  for (let d = decade; d <= decade + 1; d++) {
    for (const m of E12) {
      const v = Number((m * 10 ** d).toPrecision(3));
      if (v >= ohms - 1e-9) return v;
    }
  }
  return Number((10 ** (decade + 1)).toPrecision(3));
}

export interface ResistorCalc {
  exactOhms: number;
  standardOhms: number;
  actualCurrentMa: number;
  powerW: number;
  formula: string;
}

/** R = (V_supply − V_f) / I_f, rounded up to E12. */
export function calcCurrentLimitingResistor(vSupply: number, vForward: number, targetMa: number): ResistorCalc {
  const headroom = Math.max(0.01, vSupply - vForward);
  const exact = headroom / (targetMa / 1000);
  const std = roundUpToE12(exact);
  const actual = (headroom / std) * 1000;
  const p = (headroom * actual) / 1000;
  return {
    exactOhms: exact,
    standardOhms: std,
    actualCurrentMa: actual,
    powerW: p,
    formula: `R = (V_supply − V_f) / I_f = (${vSupply.toFixed(2)}V − ${vForward.toFixed(2)}V) / ${targetMa.toFixed(1)}mA = ${exact.toFixed(1)}Ω → nearest E12 ≥ ${std}Ω (≈${actual.toFixed(1)}mA, ${(p * 1000).toFixed(0)}mW)`,
  };
}

// ───────────────────────── mechanical & connectors ─────────────────────────

/** Housing/tube whose inner diameter clears `odMm` by at least `minClearance` (ideally 0.3–0.8mm). */
export function findClearanceHousing(catalog: ComponentSpec[], odMm: number, minClearance = 0.3, excludeId?: string): RankedBridge | undefined {
  const out: RankedBridge[] = [];
  for (const c of catalog) {
    const id = c.mechanical?.inner_diameter_mm;
    if (id === undefined || c.id === excludeId) continue;
    const clearance = id - odMm;
    if (clearance < minClearance - 1e-6) continue;
    let score = 100 - Math.abs(clearance - 0.5) * 30 - Math.min(10, c.price_usd * 0.3);
    if (clearance > 2) score -= 30; // sloppy fit
    out.push({ comp: c, score, why: `${c.short_name || c.name}: ${id}mm ID gives ${clearance.toFixed(2)}mm diametral clearance for a ${odMm}mm OD part` });
  }
  return best(out);
}

const FAMILY: Partial<Record<ConnectorType, string[]>> = {
  jst_ph_2pin: ['ph', 'jst-ph', 'jst ph'],
  jst_ph_2pin_reversed: ['ph', 'jst-ph', 'reversed', 'polarity'],
  jst_xh_2pin: ['xh', 'jst-xh', 'jst xh'],
  jst_sh_stemma_qt: ['stemma', 'qwiic', 'jst-sh'],
  usb_c: ['usb-c', 'usb c', 'usb'],
  barrel_jack_5_5mm: ['barrel', 'dc jack', '5.5mm'],
  servo_3pin: ['servo'],
};

/** Adapter cable/bridge part that mentions both connector families. */
export function findConnectorAdapter(catalog: ComponentSpec[], a: ConnectorType, b: ConnectorType): RankedBridge | undefined {
  const fa = FAMILY[a] ?? [a];
  const fb = FAMILY[b] ?? [b];
  const out: RankedBridge[] = [];
  for (const c of catalog) {
    if (c.category !== 'bridge' && c.category !== 'mechanical' && c.category !== 'passive') continue;
    if (!hasKeyword(c, 'adapter', 'cable', 'pigtail', 'converter lead')) continue;
    const okA = fa.some((k) => hasKeyword(c, k));
    const okB = fb.some((k) => hasKeyword(c, k));
    if (!okA || !okB) continue;
    out.push({ comp: c, score: 100 - c.price_usd, why: `${c.short_name || c.name}: mates ${a} to ${b}` });
  }
  return best(out);
}

/** A battery with the same chemistry/voltage but standard JST-PH polarity. */
export function findStandardPolarityBattery(catalog: ComponentSpec[], bad: ComponentSpec, minCurrentMa = 0): RankedBridge | undefined {
  const po = bad.power_out;
  if (!po) return undefined;
  const out: RankedBridge[] = [];
  for (const c of catalog) {
    const p = c.power_out;
    if (!p || c.id === bad.id || !isPowerSource(c)) continue;
    if (p.polarity === 'reversed' || p.connector === 'jst_ph_2pin_reversed') continue;
    if (Math.abs(p.nominal_v - po.nominal_v) > 0.3) continue;
    if (p.max_current_ma < minCurrentMa) continue;
    let score = 100;
    if (p.connector === 'jst_ph_2pin') score += 20;
    if (po.capacity_mah && p.capacity_mah) score -= Math.min(20, Math.abs(p.capacity_mah - po.capacity_mah) / 50);
    score -= Math.min(10, c.price_usd * 0.4);
    out.push({ comp: c, score, why: `${c.short_name || c.name}: ${p.nominal_v}V${p.capacity_mah ? ` ${p.capacity_mah}mAh` : ''}, standard Adafruit JST-PH polarity` });
  }
  return best(out);
}

/** Same-role part with a higher current rating (swap-in replacement for overloaded sources/regulators/switches). */
export function findHigherRatedReplacement(catalog: ComponentSpec[], current: ComponentSpec, requiredMa: number): RankedBridge | undefined {
  const out: RankedBridge[] = [];
  const target = requiredMa * 1.25;
  for (const c of catalog) {
    if (c.id === current.id || c.category !== current.category) continue;
    if (current.driver) {
      const d = c.driver;
      if (!d || d.role !== current.driver.role) continue;
      if (d.max_load_current_ma < target || d.max_load_v < current.driver.max_load_v * 0.99) continue;
      if (d.min_gate_logic_v > current.driver.min_gate_logic_v + 1e-6) continue;
      out.push({ comp: c, score: 100 - c.price_usd - d.max_load_current_ma / 1000, why: `${c.short_name || c.name}: rated ${d.max_load_current_ma}mA (needs ≥${Math.ceil(target)}mA for 25% margin)` });
    } else if (current.power_out) {
      const p = c.power_out;
      const cur = current.power_out;
      if (!p || p.max_current_ma < target) continue;
      if ((p.topology ?? '') !== (cur.topology ?? '')) continue;
      if (Math.abs(p.nominal_v - cur.nominal_v) > 0.3 && !(p.adjustable && (p.adjustable_min_v ?? p.min_v) <= cur.nominal_v && (p.adjustable_max_v ?? p.max_v) >= cur.nominal_v)) continue;
      if (p.polarity === 'reversed' || p.connector === 'jst_ph_2pin_reversed') continue;
      if (current.power_in && c.power_in && (c.power_in.min_v > current.power_in.min_v + 0.3 || c.power_in.max_v < current.power_in.max_v - 0.3)) continue;
      let score = 100 - Math.min(20, c.price_usd * 0.5) - Math.min(10, (c.mechanical?.weight_g ?? 0) / 10);
      if (p.dual_rail_negative) score -= 20;
      out.push({ comp: c, score, why: `${c.short_name || c.name}: rated ${p.max_current_ma}mA (needs ≥${Math.ceil(target)}mA for 25% margin)` });
    }
  }
  return best(out);
}
