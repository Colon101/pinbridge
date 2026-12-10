/**
 * Power tree analysis: rail voltages, upstream current propagation through
 * switching / linear regulators and pass-through load switches, design margin
 * and battery runtime.
 *
 * Power edges are directed supplier → consumer. Every consumer is attributed to
 * exactly one *primary* supplier (its first incoming power edge whose source
 * actually provides a rail) so currents are never double counted.
 */
import type { BuildEdge, BuildNode, BuildProject, ComponentSpec, PowerNodeMetrics } from '@/types/schema';
import {
  buildContext,
  displayName,
  fmt,
  type GraphContext,
  isLinearRegulator,
  isMcu,
  isPassThrough,
  isPowerSource,
  isSwitchingRegulator,
  round,
} from './graphUtils';

export interface Rail {
  nominal: number;
  min: number;
  max: number;
  /** Lowest voltage under load / near end of discharge. */
  sag: number;
  /** Instance that originates this rail (battery, regulator, MCU 3V3 pin…). */
  originInstanceId: string;
  /** True if it is an unregulated source (battery, wall wart…). */
  unregulated: boolean;
}

export interface Current {
  /** Typical steady-state draw. */
  nom: number;
  /** Max continuous draw (no inrush). */
  cont: number;
  /** Max draw including startup / stall inrush. */
  worst: number;
}

const ZERO: Current = { nom: 0, cont: 0, worst: 0 };
const add = (a: Current, b: Current): Current => ({ nom: a.nom + b.nom, cont: a.cont + b.cont, worst: a.worst + b.worst });

export interface NodePowerDetail {
  instanceId: string;
  kind: 'source' | 'switching_regulator' | 'linear_regulator' | 'pass_through' | 'mcu_regulator' | 'load';
  outputRail?: Rail;
  supplyRail?: Rail;
  /** Current delivered on the output side (sum of attributed children). */
  downstream: Current;
  /** Current pulled from this node's supplier. */
  inputDraw: Current;
  ratedMaxMa?: number;
  peakRatedMa?: number;
  efficiencyPct?: number;
  formula?: string;
  /** Linear regulator heat in watts (worst case). */
  heatW?: number;
  heatFormula?: string;
}

export interface PowerAnalysis {
  ctx: GraphContext;
  details: Map<string, NodePowerDetail>;
  metrics: PowerNodeMetrics[];
  primarySupplyEdge: Map<string, BuildEdge>;
  totalSystemDrawNominalMa: number;
  totalSystemDrawWorstCaseMa: number;
  estimatedRuntimeHours?: number;
  outputRail(instanceId: string): Rail | undefined;
  supplyRail(instanceId: string): Rail | undefined;
}

function fixedRail(v: number, origin: string): Rail {
  return { nominal: v, min: v, max: v, sag: v, originInstanceId: origin, unregulated: false };
}

/** Effective configured output of a regulator/source node. */
export function effectiveOutputVoltage(comp: ComponentSpec, configured?: number): number | undefined {
  if (!comp.power_out) return undefined;
  return configured ?? comp.power_out.nominal_v;
}

/** A usable user-configured load current, or undefined when the node runs at datasheet values. */
export function configuredLoadMa(node?: Pick<BuildNode, 'configured_load_ma'>): number | undefined {
  const v = node?.configured_load_ma;
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
}

/**
 * True when a part's operating current can be user-configured (flashlights,
 * LEDs, motors, sensors, MCUs…). Regulators and load switches only forward
 * their children's current, so a configured load would be meaningless there.
 */
export function supportsConfiguredLoad(comp: ComponentSpec): boolean {
  const pin = comp.power_in;
  if (!pin || !(pin.max_current_ma > 0)) return false;
  if (isPassThrough(comp)) return false;
  if (!isMcu(comp) && (isSwitchingRegulator(comp) || isLinearRegulator(comp))) return false;
  return true;
}

/**
 * Own (non-forwarded) draw of a component at its input. When the placed node
 * carries a `configured_load_ma` (e.g. a flashlight on Medium), that value
 * replaces the datasheet typical/max draw: typical = configured, worst =
 * configured × inrush multiplier.
 */
export function ownDraw(comp: ComponentSpec, node?: Pick<BuildNode, 'configured_load_ma'>): Current {
  const pin = comp.power_in;
  if (!pin) return ZERO;
  if (isPassThrough(comp)) {
    const q = pin.idle_current_ma ?? 0;
    return { nom: q, cont: q, worst: q };
  }
  if (!isMcu(comp) && (isSwitchingRegulator(comp) || isLinearRegulator(comp))) {
    const q = pin.idle_current_ma ?? 0;
    return { nom: q, cont: q, worst: q };
  }
  const inrush = Math.max(1, pin.inrush_multiplier ?? 1);
  const configured = configuredLoadMa(node);
  if (configured !== undefined) return { nom: configured, cont: configured, worst: configured * inrush };
  return { nom: pin.typical_current_ma, cont: pin.max_current_ma, worst: pin.max_current_ma * inrush };
}

export function analyzePower(project: BuildProject, catalog: ComponentSpec[], ctxIn?: GraphContext): PowerAnalysis {
  const ctx = ctxIn ?? buildContext(project, catalog);
  const powerIn = (id: string) => (ctx.incoming.get(id) ?? []).filter((e) => e.type === 'power');
  const powerOut = (id: string) => (ctx.outgoing.get(id) ?? []).filter((e) => e.type === 'power');

  // ── rails (memoised, cycle safe) ──
  const outMemo = new Map<string, Rail | undefined>();
  const supplyEdgeMemo = new Map<string, BuildEdge | undefined>();
  const visiting = new Set<string>();

  function primaryEdge(id: string): BuildEdge | undefined {
    if (supplyEdgeMemo.has(id)) return supplyEdgeMemo.get(id);
    let found: BuildEdge | undefined;
    for (const e of powerIn(id)) {
      if (outputRail(e.fromInstanceId)) {
        found = e;
        break;
      }
    }
    supplyEdgeMemo.set(id, found);
    return found;
  }

  function supplyRail(id: string): Rail | undefined {
    const e = primaryEdge(id);
    return e ? outputRail(e.fromInstanceId) : undefined;
  }

  function outputRail(id: string): Rail | undefined {
    if (outMemo.has(id)) return outMemo.get(id);
    if (visiting.has(id)) return undefined; // cycle guard
    const r = ctx.resolved.get(id);
    if (!r) return undefined;
    visiting.add(id);
    let rail: Rail | undefined;
    const { comp, node } = r;
    if (isPassThrough(comp)) {
      rail = supplyRail(id);
      if (!rail && comp.power_out && comp.power_out.topology !== 'switch') {
        rail = fixedRail(node.configured_v_out ?? comp.power_out.nominal_v, id);
      }
    } else if (comp.power_out) {
      const po = comp.power_out;
      if (node.configured_v_out !== undefined) rail = fixedRail(node.configured_v_out, id);
      else if (isPowerSource(comp)) {
        rail = {
          nominal: po.nominal_v,
          min: po.min_v,
          max: po.max_v,
          sag: po.sag_min_v ?? po.min_v,
          originInstanceId: id,
          unregulated: true,
        };
      } else rail = fixedRail(po.nominal_v, id);
    }
    visiting.delete(id);
    outMemo.set(id, rail);
    return rail;
  }

  for (const id of ctx.resolved.keys()) outputRail(id);

  // ── currents (memoised, cycle safe) ──
  const details = new Map<string, NodePowerDetail>();
  const drawMemo = new Map<string, Current>();
  const drawVisiting = new Set<string>();

  function children(id: string): string[] {
    return powerOut(id)
      .filter((e) => primaryEdge(e.toInstanceId)?.id === e.id)
      .map((e) => e.toInstanceId);
  }

  function inputDraw(id: string): Current {
    if (drawMemo.has(id)) return drawMemo.get(id)!;
    if (drawVisiting.has(id)) return ZERO;
    const r = ctx.resolved.get(id);
    if (!r) return ZERO;
    drawVisiting.add(id);
    const { comp, node } = r;
    let downstream = ZERO;
    for (const c of children(id)) downstream = add(downstream, inputDraw(c));
    const own = ownDraw(comp, node);
    const outRail = outputRail(id);
    const inRail = supplyRail(id);
    const detail: NodePowerDetail = { instanceId: id, kind: 'load', downstream, inputDraw: own, outputRail: outRail, supplyRail: inRail };

    if (isPassThrough(comp)) {
      detail.kind = 'pass_through';
      detail.inputDraw = add(downstream, own);
      detail.ratedMaxMa = comp.driver?.max_load_current_ma ?? comp.power_out?.max_current_ma;
      detail.peakRatedMa = comp.power_out?.peak_current_ma;
    } else if (isPowerSource(comp) && !comp.power_in) {
      detail.kind = 'source';
      detail.inputDraw = downstream;
      detail.ratedMaxMa = comp.power_out?.max_current_ma;
      detail.peakRatedMa = comp.power_out?.peak_current_ma;
    } else if (isSwitchingRegulator(comp) && comp.power_out) {
      detail.kind = 'switching_regulator';
      const eff = comp.power_out.efficiency_pct ?? 85;
      const eta = eff / 100;
      const vOut = outRail?.nominal ?? comp.power_out.nominal_v;
      const vInNom = inRail?.nominal ?? comp.power_in?.nominal_v ?? vOut;
      const vInSag = inRail?.sag ?? comp.power_in?.min_v ?? vInNom;
      const conv: Current = {
        nom: (vOut * downstream.nom) / (vInNom * eta),
        cont: (vOut * downstream.cont) / (vInSag * eta),
        worst: (vOut * downstream.worst) / (vInSag * eta),
      };
      detail.inputDraw = add(conv, own);
      detail.efficiencyPct = eff;
      detail.ratedMaxMa = comp.power_out.max_current_ma;
      detail.peakRatedMa = comp.power_out.peak_current_ma;
      if (downstream.worst > 0) {
        detail.formula =
          `I_in = (V_out × I_out) / (V_in × η): ` +
          `nominal (${fmt(vOut)}V × ${fmt(downstream.nom)}mA) / (${fmt(vInNom)}V × ${fmt(eta, 2)}) = ${fmt(conv.nom)}mA; ` +
          `worst-case at battery sag (${fmt(vOut)}V × ${fmt(downstream.worst)}mA) / (${fmt(vInSag)}V × ${fmt(eta, 2)}) = ${fmt(conv.worst)}mA`;
      }
    } else if (comp.power_out && (isLinearRegulator(comp) || isMcu(comp) || comp.category === 'regulator')) {
      detail.kind = isMcu(comp) ? 'mcu_regulator' : 'linear_regulator';
      detail.inputDraw = add(downstream, own);
      detail.ratedMaxMa = comp.power_out.max_current_ma;
      detail.peakRatedMa = comp.power_out.peak_current_ma;
      const vOut = outRail?.nominal ?? comp.power_out.nominal_v;
      const vIn = inRail?.max ?? comp.power_in?.nominal_v;
      const iOut = detail.kind === 'mcu_regulator' ? downstream.cont + own.cont : downstream.cont;
      if (vIn !== undefined && iOut > 0 && vIn > vOut) {
        detail.heatW = ((vIn - vOut) * iOut) / 1000;
        detail.heatFormula = `P_heat = (V_in − V_out) × I_out = (${fmt(vIn, 2)}V − ${fmt(vOut, 2)}V) × ${fmt(iOut)}mA = ${fmt(detail.heatW, 3)}W`;
      }
      if (downstream.worst > 0) {
        const q = own.cont;
        detail.formula = `I_in = I_out + I_q = ${fmt(downstream.cont)}mA + ${fmt(q)}mA = ${fmt(downstream.cont + q)}mA (linear: input current ≈ output current)`;
      }
    } else if (comp.power_out) {
      // power_out on an otherwise unclassified part — treat as a source.
      detail.kind = 'source';
      detail.inputDraw = add(downstream, own);
      detail.ratedMaxMa = comp.power_out.max_current_ma;
    }
    details.set(id, detail);
    drawVisiting.delete(id);
    drawMemo.set(id, detail.inputDraw);
    return detail.inputDraw;
  }

  for (const id of ctx.resolved.keys()) inputDraw(id);

  // ── metrics ──
  const metrics: PowerNodeMetrics[] = [];
  for (const [id, d] of details) {
    const r = ctx.resolved.get(id)!;
    const inPowerGraph = powerIn(id).length > 0 || powerOut(id).length > 0;
    const relevant =
      d.kind === 'source' ||
      d.kind === 'switching_regulator' ||
      d.kind === 'linear_regulator' ||
      (d.kind === 'pass_through' && inPowerGraph && d.ratedMaxMa !== undefined) ||
      (d.kind === 'mcu_regulator' && children(id).length > 0);
    if (!relevant || (isMcu(r.comp) && children(id).length === 0)) continue;
    const rail = d.outputRail;
    const m: PowerNodeMetrics = {
      instanceId: id,
      componentName: displayName(r),
      railVoltageV: round(rail?.nominal ?? r.comp.power_out?.nominal_v ?? 0, 2),
      downstreamLoadMa: round(d.downstream.worst, 1),
      inputDrawNominalMa: round(d.inputDraw.nom, 1),
      inputDrawWorstCaseMa: round(d.inputDraw.worst, 1),
    };
    if (d.ratedMaxMa !== undefined && d.ratedMaxMa > 0) {
      // Sources: what they deliver *is* their draw. Regulators/switches: judge the output side.
      const load = d.downstream.worst;
      m.ratedMaxMa = d.ratedMaxMa;
      m.utilizationPct = round((load / d.ratedMaxMa) * 100, 1);
      m.marginPct = round(((d.ratedMaxMa - load) / d.ratedMaxMa) * 100, 1);
    }
    if (d.efficiencyPct !== undefined) m.efficiencyPct = d.efficiencyPct;
    if (d.formula) m.formula = d.formula;
    metrics.push(m);
  }

  // ── totals ──
  const roots = [...ctx.resolved.keys()].filter((id) => {
    const d = details.get(id);
    return !!d && !primaryEdge(id) && outputRail(id) !== undefined && children(id).length > 0;
  });
  let total = ZERO;
  if (roots.length > 0) for (const id of roots) total = add(total, details.get(id)!.inputDraw);
  else {
    // Flat parts list (no power edges yet): rough estimate = sum of every consumer's own draw.
    for (const [, r] of ctx.resolved) if (!isPowerSource(r.comp)) total = add(total, ownDraw(r.comp, r.node));
  }

  const capacity = [...ctx.resolved.values()]
    .filter((r) => isPowerSource(r.comp) && (r.comp.power_out?.capacity_mah ?? 0) > 0)
    .filter((r) => roots.length === 0 || roots.includes(r.node.instanceId))
    .reduce((s, r) => s + (r.comp.power_out!.capacity_mah ?? 0), 0);
  const estimatedRuntimeHours = capacity > 0 && total.nom > 0 ? round((capacity * 0.85) / total.nom, 2) : undefined;

  const primarySupplyEdge = new Map<string, BuildEdge>();
  for (const id of ctx.resolved.keys()) {
    const e = primaryEdge(id);
    if (e) primarySupplyEdge.set(id, e);
  }

  return {
    ctx,
    details,
    metrics,
    primarySupplyEdge,
    totalSystemDrawNominalMa: round(total.nom, 1),
    totalSystemDrawWorstCaseMa: round(total.worst, 1),
    estimatedRuntimeHours,
    outputRail,
    supplyRail,
  };
}

/** Convenience: boost/buck input-current math used by the UI and tests. */
export function converterInputCurrentMa(vOut: number, iOutMa: number, vIn: number, efficiencyPct = 85): number {
  return (vOut * iOutMa) / (vIn * (efficiencyPct / 100));
}
