/**
 * PCPartPicker-style "compatibility filter": rates every catalog part against
 * the current build (MCU logic level, free pins, I2C addresses, available
 * rails, battery connector, SDK) without mutating anything.
 */
import type { BuildProject, CompatibilityFilterResult, ComponentSpec, SdkType } from '@/types/schema';
import { validateBuild } from './validator';
import {
  batteryInputConnector,
  buildContext,
  displayName,
  fmt,
  isDataDrivenLoad,
  isI2cMux,
  isLevelShifter,
  isMcu,
  isPassThrough,
  isPowerSource,
  isRegulator,
  isSwitchDriver,
  normalizeI2cAddress,
} from './graphUtils';
import { analyzePower, type Rail } from './powerBudget';

interface Finding {
  kind: 'incompatible' | 'bridge' | 'note' | 'good';
  text: string;
  hint?: string;
  penalty: number;
}

export function evaluateCatalogCompatibility(project: BuildProject, catalog: ComponentSpec[]): Record<string, CompatibilityFilterResult> {
  const ctx = buildContext(project, catalog);
  const power = analyzePower(project, catalog, ctx);
  const report = ctx.resolved.size > 0 ? validateBuild(project, catalog) : undefined;
  const nodes = [...ctx.resolved.values()];
  const inBuild = new Set(nodes.map((n) => n.comp.id));
  const mcuNode = nodes.find((n) => isMcu(n.comp));
  const mcu = mcuNode?.comp;
  const logic = mcu?.signal?.logic_level_v ?? (mcu ? 3.3 : undefined);
  const budget = report?.pinBudgets.find((b) => b.mcuInstanceId === mcuNode?.node.instanceId);
  const usedAddrs = new Set((budget?.i2cDevices ?? []).map((d) => normalizeI2cAddress(d.address)!).filter(Boolean));
  const hasCollision = (budget?.i2cDevices ?? []).some((d) => d.collision);

  // Rails available in the build (battery, regulators, MCU 3V3/5V pins).
  const rails: Array<{ rail: Rail; name: string; isBattery: boolean }> = [];
  for (const n of nodes) {
    const r = power.outputRail(n.node.instanceId);
    if (r && !isPassThrough(n.comp)) rails.push({ rail: r, name: displayName(n), isBattery: isPowerSource(n.comp) });
  }
  const batteries = nodes.filter((n) => isPowerSource(n.comp) && n.comp.power_out);
  const sdkTarget = project.target_sdk && project.target_sdk !== 'HardwareOnly' ? project.target_sdk : undefined;
  const sharedSdks = report?.sharedSdks ?? [];
  const odParts = nodes.filter((n) => n.comp.mechanical?.outer_diameter_mm !== undefined);
  const gateLoads = nodes.filter((n) => n.comp.power_in && !isDataDrivenLoad(n.comp) && n.comp.category === 'actuator');

  const out: Record<string, CompatibilityFilterResult> = {};
  for (const c of catalog) {
    const f: Finding[] = [];
    if (nodes.length === 0) {
      out[c.id] = { componentId: c.id, status: 'compatible', score: 70, reason: 'No build constraints yet — start with a brain (MCU) or power source.' };
      continue;
    }

    // ── supply voltage ──
    const pin = c.power_in;
    if (pin && !isPowerSource(c) && !isPassThrough(c) && !pin.requires_current_limiting && rails.length > 0) {
      const fits = rails.find((r) => r.rail.max <= pin.max_v + 0.05 && r.rail.nominal >= pin.min_v - 0.05);
      if (fits) f.push({ kind: 'good', text: `runs from ${fits.name} (${fmt(fits.rail.nominal)}V)`, penalty: 0 });
      else {
        const maxRail = Math.max(...rails.map((r) => r.rail.max));
        const minRail = Math.min(...rails.map((r) => r.rail.min));
        if (pin.min_v > maxRail) f.push({ kind: 'bridge', text: `needs ${pin.nominal_v}V, build tops out at ${fmt(maxRail)}V`, hint: `Needs boost to ${pin.nominal_v}V`, penalty: 25 });
        else if (pin.max_v < minRail) f.push({ kind: 'bridge', text: `max ${pin.max_v}V, lowest rail is ${fmt(minRail)}V`, hint: `Needs buck/LDO to ${pin.nominal_v}V`, penalty: 25 });
        else f.push({ kind: 'note', text: `no rail sits squarely inside ${pin.min_v}–${pin.max_v}V`, hint: `Needs regulator to ${pin.nominal_v}V`, penalty: 15 });
      }
    }

    // ── logic level vs MCU ──
    const pl = c.signal?.logic_level_v;
    if (logic !== undefined && pl !== undefined && !isMcu(c) && !isLevelShifter(c) && !isSwitchDriver(c)) {
      if (Math.abs(pl - logic) > 0.5) {
        const lowSide = pl < logic ? c : mcu!;
        const tolerant = !!lowSide.signal?.five_v_tolerant;
        if (!tolerant) f.push({ kind: 'bridge', text: `${pl}V logic vs ${logic}V MCU`, hint: `Needs ${Math.min(pl, logic)}V↔${Math.max(pl, logic)}V level shifter`, penalty: 30 });
        else if (Math.max(pl, logic) * 0.7 > Math.min(pl, logic)) f.push({ kind: 'note', text: `${Math.min(pl, logic)}V HIGH is marginal for ${Math.max(pl, logic)}V input`, hint: 'Level shifter recommended', penalty: 12 });
      } else f.push({ kind: 'good', text: `${pl}V logic matches`, penalty: 0 });
    }

    // ── MOSFET / driver gate threshold ──
    if (isSwitchDriver(c) && logic !== undefined) {
      const d = c.driver!;
      if (d.min_gate_logic_v > logic + 1e-6) f.push({ kind: 'incompatible', text: `gate needs ${d.min_gate_logic_v}V, MCU gives ${logic}V (won't fully turn on)`, hint: 'Pick a logic-level MOSFET', penalty: 70 });
      else f.push({ kind: 'good', text: `fully on at ${logic}V logic`, penalty: 0 });
      const heavy = gateLoads.find((l) => (l.comp.power_in?.max_current_ma ?? 0) * 1.25 > d.max_load_current_ma || (l.comp.power_in?.nominal_v ?? 0) > d.max_load_v);
      if (heavy) f.push({ kind: 'note', text: `under-rated for ${displayName(heavy)} (needs 25% margin)`, penalty: 20 });
    }

    // ── I2C address availability ──
    const i2c = c.signal?.i2c;
    if (i2c && i2c.role !== 'master' && mcu && !isI2cMux(c)) {
      const opts = [...(i2c.default_addresses ?? []), ...(i2c.configurable_addresses ?? [])].map((a) => normalizeI2cAddress(a)!).filter(Boolean);
      const def = normalizeI2cAddress(i2c.default_addresses?.[0]);
      if (def && usedAddrs.has(def)) {
        const free = opts.find((a) => !usedAddrs.has(a));
        if (free) f.push({ kind: 'note', text: `${def} is taken — bridge the address jumper to ${free}`, penalty: 8 });
        else f.push({ kind: 'bridge', text: `all addresses (${opts.join('/')}) taken on the I2C bus`, hint: 'Needs TCA9548A-style I2C mux', penalty: 30 });
      } else if (def) f.push({ kind: 'good', text: `I2C ${def} free`, penalty: 0 });
    }
    if (isI2cMux(c) && hasCollision) f.push({ kind: 'good', text: 'resolves the current I2C address collision', penalty: -15 });

    // ── pin budget ──
    if (budget && !isMcu(c)) {
      const s = c.signal ?? {};
      const free = (b: { used: number; available: number }) => b.available - b.used;
      if ((s.requires_pwm ?? 0) > free(budget.pwm)) f.push({ kind: 'incompatible', text: `needs ${s.requires_pwm} PWM, ${Math.max(0, free(budget.pwm))} free`, penalty: 70 });
      if ((s.requires_adc ?? 0) > free(budget.adc)) f.push({ kind: 'incompatible', text: `needs ${s.requires_adc} ADC, ${Math.max(0, free(budget.adc))} free`, penalty: 70 });
      const gpioNeed = (s.requires_gpio ?? 0) + (s.requires_pwm ?? 0) + (s.requires_adc ?? 0);
      if (gpioNeed > free(budget.gpio) && budget.gpio.available > 0) f.push({ kind: 'incompatible', text: `needs ${gpioNeed} GPIO, ${Math.max(0, free(budget.gpio))} free`, penalty: 70 });
      if (s.requires_uart && budget.uart.used >= budget.uart.available) f.push({ kind: 'bridge', text: 'no free hardware UART', hint: 'Needs UART expander or bigger MCU', penalty: 30 });
    }

    // ── GPIO drive (dumb loads need a switch) ──
    if (mcu && c.category === 'actuator' && pin && !isDataDrivenLoad(c) && !pin.requires_current_limiting) {
      const gpioMax = mcu.signal?.gpio_max_ma ?? 12;
      if (pin.max_current_ma > gpioMax || pin.nominal_v > (logic ?? 3.3) + 0.5) {
        f.push({ kind: 'bridge', text: `${pin.max_current_ma}mA @ ${pin.nominal_v}V is beyond a GPIO pin`, hint: pin.is_inductive ? 'Needs motor driver / MOSFET + flyback diode' : 'Needs logic-level MOSFET switch', penalty: 20 });
      }
    }
    if (pin?.requires_current_limiting) f.push({ kind: 'note', text: 'raw LED', hint: 'Needs series resistor', penalty: 5 });

    // ── MCU candidates vs existing battery ──
    if (isMcu(c) && batteries.length > 0 && pin) {
      const b = batteries[0].comp.power_out!;
      if (b.max_v > pin.max_v + 0.05) f.push({ kind: 'bridge', text: `battery ${fmt(b.max_v)}V exceeds ${pin.max_v}V input`, hint: `Needs buck to ${pin.nominal_v}V`, penalty: 25 });
      else if (b.nominal_v < pin.min_v - 0.05) f.push({ kind: 'bridge', text: `battery ${fmt(b.nominal_v)}V below ${pin.min_v}V input`, hint: `Needs boost to ${pin.nominal_v}V`, penalty: 25 });
      else f.push({ kind: 'good', text: `runs directly from ${displayName(batteries[0])}`, penalty: 0 });
      if ((b.connector === 'jst_ph_2pin_reversed' || b.polarity === 'reversed') && batteryInputConnector(c) === 'jst_ph_2pin') f.push({ kind: 'incompatible', text: 'existing battery has REVERSED JST-PH polarity', penalty: 60 });
    }

    // ── power sources vs existing loads & connectors ──
    if (isPowerSource(c) && c.power_out) {
      const po = c.power_out;
      const reversed = po.connector === 'jst_ph_2pin_reversed' || po.polarity === 'reversed';
      const jstSinks = nodes.filter((n) => batteryInputConnector(n.comp) === 'jst_ph_2pin');
      if (reversed && jstSinks.length > 0) f.push({ kind: 'incompatible', text: `reversed JST-PH polarity would fry ${displayName(jstSinks[0])}`, penalty: 80 });
      const loads = nodes.filter((n) => n.comp.power_in && !isPassThrough(n.comp) && !isPowerSource(n.comp) && !n.comp.power_in.requires_current_limiting);
      const direct = loads.filter((n) => po.max_v <= n.comp.power_in!.max_v + 0.05 && po.nominal_v >= n.comp.power_in!.min_v - 0.05);
      const needUp = loads.filter((n) => po.nominal_v < n.comp.power_in!.min_v - 0.05 && !isRegulator(n.comp));
      if (mcu?.power_in && direct.some((n) => n.comp === mcu)) f.push({ kind: 'good', text: `powers ${displayName(mcuNode)} directly`, penalty: 0 });
      if (needUp.length > 0) {
        const top = needUp.reduce((a, b) => (a.comp.power_in!.nominal_v > b.comp.power_in!.nominal_v ? a : b));
        f.push({ kind: 'bridge', text: `${displayName(top)} needs ${top.comp.power_in!.nominal_v}V`, hint: `Needs boost to ${top.comp.power_in!.nominal_v}V`, penalty: 15 });
      }
      const draw = report?.totalSystemDrawWorstCaseMa ?? 0;
      if (draw > 0 && po.max_current_ma < draw) f.push({ kind: 'incompatible', text: `${po.max_current_ma}mA max < ${fmt(draw, 0)}mA worst-case build draw`, penalty: 60 });
      else if (draw > 0 && po.max_current_ma * 0.75 < draw) f.push({ kind: 'note', text: `under 25% headroom for ${fmt(draw, 0)}mA draw`, penalty: 15 });
    }

    // ── regulators: input must accept an existing rail ──
    if (isRegulator(c) && c.power_in && rails.length > 0) {
      const ok = rails.find((r) => r.rail.sag >= c.power_in!.min_v - 0.05 && r.rail.max <= c.power_in!.max_v + 0.05);
      if (ok) f.push({ kind: 'good', text: `accepts ${ok.name} (${fmt(ok.rail.min)}–${fmt(ok.rail.max)}V)`, penalty: 0 });
      else f.push({ kind: 'incompatible', text: `input ${c.power_in.min_v}–${c.power_in.max_v}V doesn't match any rail`, penalty: 60 });
      if (c.power_out?.dual_rail_negative) f.push({ kind: 'note', text: 'dual ± rail is overkill for a single load', penalty: 10 });
    }

    // ── mechanical fit ──
    const idmm = c.mechanical?.inner_diameter_mm;
    if (idmm !== undefined && odParts.length > 0) {
      const od = Math.max(...odParts.map((n) => n.comp.mechanical.outer_diameter_mm!));
      const cl = idmm - od;
      if (cl < 0) f.push({ kind: 'incompatible', text: `${idmm}mm bore < ${od}mm part`, penalty: 80 });
      else if (cl < 0.3) f.push({ kind: 'bridge', text: `only ${cl.toFixed(2)}mm clearance for ${od}mm part`, hint: `Needs ≥${(od + 0.3).toFixed(1)}mm ID housing`, penalty: 30 });
      else f.push({ kind: 'good', text: `${cl.toFixed(2)}mm slip-fit clearance`, penalty: -5 });
    }

    // ── SDK ──
    const sdks: SdkType[] = (c.supported_sdks ?? []).filter((s) => s !== 'HardwareOnly');
    if (sdks.length > 0) {
      if (sdkTarget && !sdks.includes(sdkTarget)) f.push({ kind: 'note', text: `no ${sdkTarget} library`, penalty: 15 });
      else if (!sdkTarget && sharedSdks.length > 0 && !sharedSdks.some((s) => sdks.includes(s))) f.push({ kind: 'note', text: `no SDK in common with build (${sharedSdks.join('/')})`, penalty: 15 });
    }

    if (inBuild.has(c.id)) f.push({ kind: 'note', text: 'already in build', penalty: 0 });

    out[c.id] = summarize(c.id, f);
  }
  return out;
}

function summarize(componentId: string, f: Finding[]): CompatibilityFilterResult {
  const penalty = f.reduce((s, x) => s + x.penalty, 0);
  const incompatible = f.filter((x) => x.kind === 'incompatible');
  const bridges = f.filter((x) => x.kind === 'bridge');
  const notes = f.filter((x) => x.kind === 'note');
  const goods = f.filter((x) => x.kind === 'good');
  let score = Math.max(0, Math.min(100, Math.round(100 - penalty)));
  if (incompatible.length > 0) {
    score = Math.min(score, 20);
    return { componentId, status: 'incompatible', score, reason: cap(incompatible.map((x) => x.text).join('; ')) };
  }
  if (bridges.length > 0) {
    score = Math.min(score, 75);
    const hint = [...new Set(bridges.map((x) => x.hint).filter(Boolean))].join(' + ');
    return { componentId, status: 'needs_bridge', score, reason: cap(bridges.map((x) => x.text).join('; ')), requiredBridgeHint: hint || undefined };
  }
  const reasonParts = [...notes.map((x) => x.text), ...goods.map((x) => x.text)];
  const hint = notes.map((x) => x.hint).filter(Boolean)[0];
  return {
    componentId,
    status: 'compatible',
    score,
    reason: reasonParts.length ? cap(reasonParts.slice(0, 3).join('; ')) : 'No conflicts with the current build.',
    ...(hint ? { requiredBridgeHint: hint } : {}),
  };
}

const cap = (s: string) => (s ? s[0].toUpperCase() + s.slice(1) : s);
