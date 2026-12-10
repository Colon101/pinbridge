/**
 * PinBridge deterministic multi-domain validator.
 *
 * validateBuild() runs 12 engineering checks over the build graph and returns
 * a ValidationReport with errors / warnings / info / pass items, power metrics,
 * pin budgets and 1-click BridgeSuggestions (see graphMutations.ts).
 *
 * Swap convention: a suggestion with actionType 'insert_between', a
 * `targetInstanceId` and NO from/to instance IDs means "replace that node's
 * part with bridgeComponentId, keeping its wiring".
 */
import type {
  BridgeSuggestion,
  BuildEdge,
  BuildProject,
  ComponentSpec,
  PinBudgetSummary,
  SdkType,
  ValidationIssue,
  ValidationReport,
  ValidationSeverity,
} from '@/types/schema';
import {
  calcCurrentLimitingResistor,
  findBoostConverter,
  findBuckConverter,
  findClearanceHousing,
  findConnectorAdapter,
  findFlybackDiode,
  findHigherRatedReplacement,
  findI2cMux,
  findLevelShifter,
  findLoadSwitch,
  findMotorDriver,
  findResistor,
  findStandardPolarityBattery,
  type BusKind,
  type RankedBridge,
} from './bridgeFinder';
import {
  buildContext,
  displayName,
  edgesOf,
  EPS_V,
  vTol,
  batteryInputConnector,
  fmt,
  type GraphContext,
  hasKeyword,
  isDataDrivenLoad,
  isFlybackDiode,
  isI2cMux,
  isLevelShifter,
  isMcu,
  isPassThrough,
  isPowerSource,
  isRegulator,
  isResistor,
  isSwitchDriver,
  logicLevel,
  normalizeI2cAddress,
  otherEnd,
  type ResolvedNode,
  round,
  SIGNAL_EDGE_TYPES,
} from './graphUtils';
import { analyzePower, type PowerAnalysis, type Rail } from './powerBudget';

/** Design-margin rule of thumb: keep ≥25% headroom on every rating. */
export const DESIGN_MARGIN_UTILIZATION = 0.75;
/** Pin budget warning threshold. */
export const PIN_WARNING_UTILIZATION = 0.85;
/** Minimum diametral clearance for a press-free slip fit. */
export const MIN_CLEARANCE_MM = 0.3;
/** LDO dissipation above which a small SOT-223/TO-92 package needs attention. */
export const LDO_HEAT_WARNING_W = 0.75;
const DEFAULT_GPIO_MAX_MA = 12;

const SEVERITY_ORDER: Record<ValidationSeverity, number> = { error: 0, warning: 1, info: 2, pass: 3 };

/** Mating power plugs where a mismatch genuinely needs an adapter (servo/STEMMA/header carry power on mixed cables). */
const PLUG_CONNECTORS = new Set(['jst_ph_2pin', 'jst_ph_2pin_reversed', 'jst_xh_2pin', 'usb_c', 'barrel_jack_5_5mm']);

interface Checker {
  ctx: GraphContext;
  power: PowerAnalysis;
  catalog: ComponentSpec[];
  issues: ValidationIssue[];
  add(issue: Omit<ValidationIssue, 'suggestions' | 'affectedEdgeIds'> & Partial<Pick<ValidationIssue, 'suggestions' | 'affectedEdgeIds'>>): void;
  name(id: string): string;
  r(id: string): ResolvedNode;
}

export function validateBuild(project: BuildProject, catalog: ComponentSpec[]): ValidationReport {
  const ctx = buildContext(project, catalog);
  const power = analyzePower(project, catalog, ctx);
  const issues: ValidationIssue[] = [];
  const ids = new Set<string>();
  const ck: Checker = {
    ctx,
    power,
    catalog,
    issues,
    add(issue) {
      let id = issue.id;
      for (let n = 2; ids.has(id); n++) id = `${issue.id}-${n}`;
      ids.add(id);
      issues.push({ affectedEdgeIds: [], suggestions: [], ...issue, id });
    },
    name: (id) => displayName(ctx.resolved.get(id)),
    r: (id) => ctx.resolved.get(id)!,
  };

  for (const n of ctx.unresolved) {
    ck.add({
      id: `unknown-part-${n.instanceId}`,
      severity: 'info',
      domain: 'software',
      title: `Unknown part "${n.componentId}"`,
      summary: `${n.label ?? n.instanceId} is not in the loaded catalog, so it was skipped by every check.`,
      explanation: 'Import or add this part to the catalog so PinBridge can read its electrical and mechanical specs.',
      affectedInstanceIds: [n.instanceId],
    });
  }

  checkVoltage(ck); // 1
  checkPowerBudget(ck); // 2
  checkGpioDrive(ck); // 3
  checkGateThreshold(ck); // 4
  checkInductive(ck); // 5
  checkLogicLevels(ck); // 6
  checkCommonGround(ck); // 7
  const pinBudgets = checkI2cAndPins(ck); // 8 + 9
  checkConnectors(ck); // 10
  checkMechanical(ck); // 11
  const sharedSdks = checkSoftware(ck); // 12

  issues.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
  const count = (s: ValidationSeverity) => issues.filter((i) => i.severity === s).length;
  const errorCount = count('error');
  const warningCount = count('warning');

  let totalCost = 0;
  let totalWeight = 0;
  for (const { comp } of ctx.resolved.values()) {
    totalCost += comp.price_usd ?? 0;
    totalWeight += comp.mechanical?.weight_g ?? 0;
  }

  return {
    status: errorCount > 0 ? 'error' : warningCount > 0 ? 'warning' : 'pass',
    errorCount,
    warningCount,
    infoCount: count('info'),
    passCount: count('pass'),
    issues,
    powerMetrics: power.metrics,
    totalSystemDrawNominalMa: power.totalSystemDrawNominalMa,
    totalSystemDrawWorstCaseMa: power.totalSystemDrawWorstCaseMa,
    estimatedRuntimeHours: power.estimatedRuntimeHours,
    totalCostUsd: round(totalCost, 2),
    totalWeightG: round(totalWeight, 1),
    pinBudgets,
    sharedSdks,
  };
}

// ════════════════════════════ helpers ════════════════════════════

function toSuggestion(b: RankedBridge | undefined, reason: string, extra: Partial<BridgeSuggestion>): BridgeSuggestion[] {
  if (!b) return [];
  return [
    {
      bridgeComponentId: b.comp.id,
      bridgeName: b.comp.name,
      reason: `${reason} — ${b.why}`,
      actionType: 'insert_between',
      ...(b.configured_v_out !== undefined ? { configured_v_out: b.configured_v_out } : {}),
      ...extra,
    },
  ];
}

function swapSuggestion(b: RankedBridge | undefined, targetInstanceId: string, reason: string): BridgeSuggestion[] {
  if (!b) return [];
  return [
    {
      bridgeComponentId: b.comp.id,
      bridgeName: b.comp.name,
      reason: `${reason} — ${b.why}`,
      actionType: 'insert_between',
      targetInstanceId,
      ...(b.configured_v_out !== undefined ? { configured_v_out: b.configured_v_out } : {}),
    },
  ];
}

const isSwitchLike = (c: ComponentSpec) => isSwitchDriver(c) || c.power_out?.topology === 'switch';

/** When the source of an edge is a load switch, regulators belong upstream of that switch. */
function upstreamConverterEdge(ck: Checker, edge: BuildEdge): BuildEdge {
  let e = edge;
  const seen = new Set<string>();
  while (!seen.has(e.id)) {
    seen.add(e.id);
    const src = ck.ctx.resolved.get(e.fromInstanceId);
    if (!src || !isSwitchLike(src.comp)) break;
    const up = ck.power.primarySupplyEdge.get(e.fromInstanceId);
    if (!up) break;
    e = up;
  }
  return e;
}

function loadWorstMa(ck: Checker, id: string): number {
  return ck.power.details.get(id)?.inputDraw.worst ?? ck.r(id).comp.power_in?.max_current_ma ?? 0;
}

function voltageSuggestions(ck: Checker, edge: BuildEdge, rail: Rail, sink: ResolvedNode, dir: 'boost' | 'buck'): BridgeSuggestion[] {
  const pin = sink.comp.power_in!;
  const target = upstreamConverterEdge(ck, edge);
  const loadMa = Math.max(loadWorstMa(ck, sink.node.instanceId), pin.max_current_ma);
  const finder = dir === 'boost' ? findBoostConverter : findBuckConverter;
  const best = finder(ck.catalog, rail, pin, loadMa);
  const configured = best?.configured_v_out ?? (best?.comp.power_out?.adjustable ? pin.nominal_v : undefined);
  return toSuggestion(
    best ? { ...best, configured_v_out: configured } : undefined,
    dir === 'boost' ? `Step ${fmt(rail.nominal)}V up to ${fmt(configured ?? best?.comp.power_out?.nominal_v ?? pin.nominal_v)}V` : `Step ${fmt(rail.max)}V down to ${fmt(configured ?? best?.comp.power_out?.nominal_v ?? pin.nominal_v)}V`,
    { targetEdgeId: target.id, fromInstanceId: target.fromInstanceId, toInstanceId: target.toInstanceId },
  );
}

function mcuLogic(c: ComponentSpec): number {
  return c.signal?.logic_level_v ?? 3.3;
}

function mcuGpioMax(c: ComponentSpec): number {
  return c.signal?.gpio_max_ma ?? DEFAULT_GPIO_MAX_MA;
}

// ════════════════════════════ 1. voltage ════════════════════════════

function checkVoltage(ck: Checker): void {
  const { ctx, power } = ck;
  let ok = 0;
  let problems = 0;
  for (const e of ctx.edges) {
    if (e.type !== 'power') continue;
    const src = ck.r(e.fromInstanceId);
    const sink = ck.r(e.toInstanceId);
    const rail = power.outputRail(e.fromInstanceId);
    if (!rail) {
      if (sink.comp.power_in && !isPassThrough(src.comp) && src.comp.category !== 'passive' && !sink.comp.power_in.requires_current_limiting) {
        ck.add({
          id: `voltage-norail-${e.id}`,
          severity: 'info',
          domain: 'voltage',
          title: `${ck.name(e.fromInstanceId)} has no power output`,
          summary: `The power wire into ${ck.name(e.toInstanceId)} starts at a part that does not supply a rail.`,
          explanation: 'Power edges point from a supply (battery, regulator, MCU 3V3/5V pin, load switch) to the part it feeds. Reverse or re-route this wire.',
          affectedInstanceIds: [e.fromInstanceId, e.toInstanceId],
          affectedEdgeIds: [e.id],
          glossaryTerms: ['voltage'],
        });
      } else if (isSwitchLike(src.comp) && sink.comp.power_in) {
        ck.add({
          id: `voltage-switch-unfed-${e.id}`,
          severity: 'warning',
          domain: 'voltage',
          title: `${ck.name(e.fromInstanceId)} switches nothing — it has no supply rail`,
          summary: `Connect a battery or regulator to ${ck.name(e.fromInstanceId)} so it can pass power through to ${ck.name(e.toInstanceId)}.`,
          explanation: 'A load switch only connects/disconnects an existing rail; it does not generate voltage.',
          affectedInstanceIds: [e.fromInstanceId, e.toInstanceId],
          affectedEdgeIds: [e.id],
          glossaryTerms: ['mosfet'],
        });
        problems++;
      }
      continue;
    }

    // Load switch on the rail: check its drain/contact voltage rating.
    if (isSwitchDriver(sink.comp)) {
      const d = sink.comp.driver!;
      if (rail.max > d.max_load_v + EPS_V) {
        problems++;
        ck.add({
          id: `voltage-switch-rating-${e.id}`,
          severity: 'error',
          domain: 'voltage',
          title: `${fmt(rail.max)}V rail exceeds ${ck.name(e.toInstanceId)}'s ${d.max_load_v}V rating`,
          summary: `The switch will break down (avalanche) and fail shorted.`,
          explanation: `${ck.name(e.toInstanceId)} can block at most ${d.max_load_v}V, but the rail from ${ck.name(e.fromInstanceId)} reaches ${fmt(rail.max)}V.`,
          formula: `V_rail(max) = ${fmt(rail.max)}V > V_DS(max) = ${d.max_load_v}V`,
          affectedInstanceIds: [e.fromInstanceId, e.toInstanceId],
          affectedEdgeIds: [e.id],
          glossaryTerms: ['mosfet', 'voltage'],
          suggestions: swapSuggestion(
            findLoadSwitch(ck.catalog, { logicV: d.min_gate_logic_v, loadV: rail.max, loadMa: loadWorstMa(ck, e.toInstanceId) }),
            e.toInstanceId,
            'Replace with a higher-voltage switch',
          ),
        });
      } else ok++;
      continue;
    }
    const pin = sink.comp.power_in;
    if (!pin || isPassThrough(sink.comp) || pin.requires_current_limiting) continue;

    const from = ck.name(e.fromInstanceId);
    const to = ck.name(e.toInstanceId);
    const range = `${pin.min_v}–${pin.max_v}V`;
    if (rail.max > pin.max_v + vTol(pin.max_v)) {
      problems++;
      ck.add({
        id: `voltage-over-${e.id}`,
        severity: 'error',
        domain: 'voltage',
        title: `Overvoltage: ${fmt(rail.max)}V into ${to} (max ${pin.max_v}V)`,
        summary: `${from} will permanently damage ${to}.`,
        explanation: `${to} accepts ${range}, but ${from} can deliver up to ${fmt(rail.max)}V${rail.unregulated ? ' (fully charged / unloaded)' : ''}. Exceeding absolute-maximum voltage breaks down the input regulator or silicon instantly. Add a step-down (buck) converter or LDO between them.`,
        formula: `V_source(max) = ${fmt(rail.max, 2)}V > V_in(max) = ${pin.max_v}V`,
        affectedInstanceIds: [e.fromInstanceId, e.toInstanceId],
        affectedEdgeIds: [e.id],
        glossaryTerms: ['voltage', 'buck_converter'],
        suggestions: voltageSuggestions(ck, e, rail, sink, 'buck'),
      });
    } else if (rail.nominal < pin.min_v - vTol(pin.min_v)) {
      problems++;
      ck.add({
        id: `voltage-under-${e.id}`,
        severity: 'error',
        domain: 'voltage',
        title: `Undervoltage: ${fmt(rail.nominal)}V cannot run ${to} (needs ${range})`,
        summary: `${to} will not turn on (or will flicker/reset) from ${from}.`,
        explanation: `${from} supplies ${fmt(rail.min)}–${fmt(rail.max)}V (nominal ${fmt(rail.nominal)}V), but ${to} needs at least ${pin.min_v}V. A boost (step-up) converter set to ${pin.nominal_v}V fixes this; remember its input current will be higher than the load current.`,
        formula: `V_source(nom) = ${fmt(rail.nominal, 2)}V < V_in(min) = ${pin.min_v}V`,
        affectedInstanceIds: [e.fromInstanceId, e.toInstanceId],
        affectedEdgeIds: [e.id],
        glossaryTerms: ['voltage', 'boost_converter'],
        suggestions: voltageSuggestions(ck, e, rail, sink, 'boost'),
      });
    } else if (rail.sag < pin.min_v - EPS_V && !(pin.accepts_raw_battery && rail.unregulated && rail.min >= pin.min_v - 0.5)) {
      problems++;
      ck.add({
        id: `voltage-sag-${e.id}`,
        severity: 'warning',
        domain: 'voltage',
        title: `Brownout risk: ${from} sags to ${fmt(rail.sag)}V, below ${to}'s ${pin.min_v}V minimum`,
        summary: `Works on a fresh battery, then resets or dims as it discharges / under load spikes.`,
        explanation: `Batteries sag under load and as they discharge. ${from} is ${fmt(rail.nominal)}V nominal but drops to ${fmt(rail.sag)}V. Use a buck-boost/boost regulator for a stable rail, or a part rated down to ${fmt(rail.sag)}V.`,
        formula: `V_sag = ${fmt(rail.sag, 2)}V < V_in(min) = ${pin.min_v}V ≤ V_nom = ${fmt(rail.nominal, 2)}V`,
        affectedInstanceIds: [e.fromInstanceId, e.toInstanceId],
        affectedEdgeIds: [e.id],
        glossaryTerms: ['voltage', 'boost_converter'],
        suggestions: voltageSuggestions(ck, e, rail, sink, 'boost'),
      });
    } else ok++;
  }

  // Unpowered parts & implicit flat-list mismatches.
  const sources = [...ctx.resolved.values()].filter((r) => isPowerSource(r.comp) && r.comp.power_out);
  const hasRegulator = [...ctx.resolved.values()].some((r) => isRegulator(r.comp));
  for (const [id, r] of ctx.resolved) {
    const pin = r.comp.power_in;
    if (!pin || isPowerSource(r.comp) || isPassThrough(r.comp) || isLevelShifter(r.comp) || isI2cMux(r.comp)) continue;
    if (r.comp.category === 'passive' || r.comp.category === 'mechanical' || pin.requires_current_limiting) continue;
    if ((ctx.incoming.get(id) ?? []).some((e) => e.type === 'power')) continue;
    if (pin.max_current_ma <= 1 && r.comp.category === 'input') continue; // buttons etc. live off a GPIO pull-up

    if (!hasRegulator && sources.length > 0) {
      const maxSrc = sources.reduce((a, s) => (s.comp.power_out!.max_v > a.comp.power_out!.max_v ? s : a));
      const minSrc = sources.reduce((a, s) => (s.comp.power_out!.min_v < a.comp.power_out!.min_v ? s : a));
      const po = maxSrc.comp.power_out!;
      if (pin.min_v > po.max_v + EPS_V) {
        problems++;
        const rail: Rail = { nominal: po.nominal_v, min: po.min_v, max: po.max_v, sag: po.sag_min_v ?? po.min_v, originInstanceId: maxSrc.node.instanceId, unregulated: true };
        const b = findBoostConverter(ck.catalog, rail, pin, pin.max_current_ma);
        ck.add({
          id: `voltage-implicit-under-${id}`,
          severity: 'warning',
          domain: 'voltage',
          title: `No regulator: ${ck.name(id)} needs ${pin.min_v}V but the highest supply is ${fmt(po.max_v)}V`,
          summary: `Nothing in this parts list can produce the voltage ${ck.name(id)} needs.`,
          explanation: `${displayName(maxSrc)} tops out at ${fmt(po.max_v)}V; ${ck.name(id)} runs on ${pin.min_v}–${pin.max_v}V. Add a boost converter set to ${pin.nominal_v}V.`,
          formula: `V_supply(max) = ${fmt(po.max_v)}V < V_in(min) = ${pin.min_v}V`,
          affectedInstanceIds: [maxSrc.node.instanceId, id],
          glossaryTerms: ['boost_converter', 'voltage'],
          suggestions: toSuggestion(b ? { ...b, configured_v_out: b.configured_v_out } : undefined, `Step up to ${pin.nominal_v}V`, {
            fromInstanceId: maxSrc.node.instanceId,
            toInstanceId: id,
          }),
        });
        continue;
      }
      const lo = minSrc.comp.power_out!;
      if (lo.min_v > pin.max_v + EPS_V) {
        problems++;
        const rail: Rail = { nominal: lo.nominal_v, min: lo.min_v, max: lo.max_v, sag: lo.sag_min_v ?? lo.min_v, originInstanceId: minSrc.node.instanceId, unregulated: true };
        const b = findBuckConverter(ck.catalog, rail, pin, pin.max_current_ma);
        ck.add({
          id: `voltage-implicit-over-${id}`,
          severity: 'warning',
          domain: 'voltage',
          title: `No regulator: every supply exceeds ${ck.name(id)}'s ${pin.max_v}V maximum`,
          summary: `Wiring ${ck.name(id)} straight to the supply would destroy it.`,
          explanation: `The lowest supply (${displayName(minSrc)}) is ${fmt(lo.min_v)}–${fmt(lo.max_v)}V. Add a buck converter or LDO set to ${pin.nominal_v}V.`,
          affectedInstanceIds: [minSrc.node.instanceId, id],
          glossaryTerms: ['buck_converter'],
          suggestions: toSuggestion(b, `Step down to ${pin.nominal_v}V`, { fromInstanceId: minSrc.node.instanceId, toInstanceId: id }),
        });
        continue;
      }
    }
    const signalToMcu = edgesOf(ctx, id, ['gpio', 'pwm', 'i2c', 'spi', 'uart', 'adc']).some((e) => isMcu(ck.r(otherEnd(e, id)).comp));
    ck.add({
      id: `voltage-unpowered-${id}`,
      severity: 'info',
      domain: 'voltage',
      title: `${ck.name(id)} has no power wire`,
      summary: signalToMcu
        ? `Assumed fed from the MCU's 3V3/5V pin (e.g. via STEMMA QT/header). Add a power edge so its ${pin.typical_current_ma}mA is budgeted.`
        : `${ck.name(id)} needs ${pin.min_v}–${pin.max_v}V at up to ${pin.max_current_ma}mA. Connect it to a supply.`,
      explanation: 'Every powered part needs a supply wire. Drawing the power edge lets PinBridge verify voltage, current budget and battery runtime for it.',
      affectedInstanceIds: [id],
      glossaryTerms: ['voltage', 'current'],
    });
  }

  if (ok > 0 && problems === 0) {
    ck.add({
      id: 'voltage-pass',
      severity: 'pass',
      domain: 'voltage',
      title: 'Voltage rails matched',
      summary: `All ${ok} power connection${ok === 1 ? '' : 's'} sit inside each part's rated input window, including battery sag.`,
      explanation: 'Every supply rail (min/max/sag) falls within the receiving part\'s min/max input voltage.',
      affectedInstanceIds: [],
      glossaryTerms: ['voltage'],
    });
  }
}

// ════════════════════════════ 2. power budget & design margin ════════════════════════════

function checkPowerBudget(ck: Checker): void {
  const { power } = ck;
  let checked = 0;
  let flagged = 0;
  for (const m of power.metrics) {
    const d = power.details.get(m.instanceId)!;
    const r = ck.r(m.instanceId);
    const rated = d.ratedMaxMa;
    if (!rated || d.downstream.worst <= 0) continue;
    checked++;
    const cont = d.downstream.cont;
    const worst = d.downstream.worst;
    const utilWorst = worst / rated;
    const name = ck.name(m.instanceId);
    const what =
      d.kind === 'source' ? 'supply' : d.kind === 'pass_through' ? 'switch' : d.kind === 'mcu_regulator' ? 'onboard 3V3/5V regulator' : 'regulator';
    const consequence =
      d.kind === 'source'
        ? 'The battery/supply voltage will collapse (brownout resets), and LiPos over their C-rating overheat and age fast.'
        : d.kind === 'pass_through'
          ? 'The switch will overheat and can fail shorted (load stuck ON) or open.'
          : 'The regulator will hit current limit / thermal shutdown and its output will droop.';
    const formula = `Utilization = I_worst / I_rated = ${fmt(worst)}mA / ${rated}mA = ${fmt(utilWorst * 100)}% → headroom ${fmt((1 - utilWorst) * 100)}%${
      d.formula ? `; ${d.formula}` : ''
    }`;
    const replacement = () =>
      swapSuggestion(findHigherRatedReplacement(ck.catalog, r.comp, cont), m.instanceId, `Swap for a higher-rated ${what}`);
    const glossary = d.kind === 'source' ? ['design_margin', 'c_rating', 'inrush_current'] : ['design_margin', 'inrush_current', 'current'];

    const peak = Math.max(rated, d.peakRatedMa ?? rated);
    if (d.downstream.nom > rated || cont > peak) {
      flagged++;
      ck.add({
        id: `power-overcurrent-${m.instanceId}`,
        severity: 'error',
        domain: 'power_budget',
        title: `Overcurrent: ${name} asked for ${fmt(cont)}mA, rated ${rated}mA`,
        summary: `${fmt((cont / rated) * 100, 0)}% of the ${what}'s continuous rating${peak > rated ? ` (and beyond its ${peak}mA peak rating)` : ''}. ${consequence}`,
        explanation: `Downstream loads draw ${fmt(d.downstream.nom)}mA typical and up to ${fmt(cont)}mA continuous (${fmt(worst)}mA with startup inrush) from this ${what}, which is rated ${rated}mA.`,
        formula,
        affectedInstanceIds: [m.instanceId],
        glossaryTerms: glossary,
        suggestions: replacement(),
      });
    } else if (utilWorst > DESIGN_MARGIN_UTILIZATION) {
      flagged++;
      const inrushOver = worst > rated;
      ck.add({
        id: `margin-${m.instanceId}`,
        severity: 'warning',
        domain: 'design_margin',
        title:
          cont > rated
            ? `${name} runs beyond its continuous rating: ${fmt(cont)}mA on ${rated}mA (peak ${peak}mA)`
            : `Thin design margin on ${name}: ${fmt((1 - utilWorst) * 100, 0)}% headroom (want ≥25%)`,
        summary:
          cont > rated
            ? `Sustained ${fmt(cont)}mA exceeds the ${rated}mA continuous rating and only survives on the ${peak}mA peak rating — fine for bursts, not for sustained load.`
            : inrushOver
              ? `Steady state fits, but startup inrush (${fmt(worst)}mA) exceeds the ${rated}mA rating.`
              : `${fmt(worst)}mA worst-case on a ${rated}mA ${what} — it works on paper but has no safety buffer.`,
        explanation: `Parts run at their nominal rating fail in practice: startup/inrush current, battery sag (which raises converter input current), thermal derating as the part warms up, and ±10–20% manufacturing tolerances all eat into the rating. Keep worst-case load ≤75% of the rating.`,
        formula,
        affectedInstanceIds: [m.instanceId],
        glossaryTerms: glossary,
        suggestions: replacement(),
      });
    }
  }

  // LDO / onboard regulator heat.
  for (const [id, d] of power.details) {
    if (d.heatW === undefined || d.heatW <= LDO_HEAT_WARNING_W) continue;
    flagged++;
    ck.add({
      id: `power-ldo-heat-${id}`,
      severity: 'warning',
      domain: 'power_budget',
      title: `${ck.name(id)} dissipates ${fmt(d.heatW, 2)}W as heat`,
      summary: 'Linear regulators burn the voltage difference as heat; small packages overheat above ~0.75W.',
      explanation: 'Every milliamp through a linear regulator drops (V_in − V_out) across it. Use a switching buck converter, lower the input voltage, or add heatsinking.',
      formula: d.heatFormula,
      affectedInstanceIds: [id],
      glossaryTerms: ['buck_converter', 'design_margin'],
    });
  }

  // Overkill notes.
  for (const [id, r] of ck.ctx.resolved) {
    if (r.comp.power_out?.dual_rail_negative) {
      const rail = ck.power.supplyRail(id);
      const out = ck.power.outputRail(id);
      const better =
        rail && out
          ? findBoostConverter(
              ck.catalog.filter((c) => !c.power_out?.dual_rail_negative),
              rail,
              { min_v: out.nominal - 0.2, max_v: out.nominal + 0.2, nominal_v: out.nominal },
              Math.max(1, d0(ck, id)),
            )
          : undefined;
      ck.add({
        id: `overkill-dual-rail-${id}`,
        severity: 'info',
        domain: 'power_budget',
        title: `${ck.name(id)}'s negative rail is unused`,
        summary: 'This is a split ± supply; only the positive output is wired. A single-rail boost is smaller, cheaper and more efficient.',
        explanation: 'Dual-rail converters (e.g. TPS65131) exist for op-amps/audio that need −V. For a single positive load, the negative-rail charge pump is wasted board area and quiescent current.',
        affectedInstanceIds: [id],
        glossaryTerms: ['boost_converter'],
        suggestions: better ? swapSuggestion({ ...better, configured_v_out: out?.nominal }, id, 'Optional: swap for a single-rail boost') : [],
      });
    }
    if (isMcu(r.comp) && (hasKeyword(r.comp, 'overkill_sbc') || (r.comp.tags ?? []).includes('overkill_sbc'))) {
      const peripherals = new Set(edgesOf(ck.ctx, id, SIGNAL_EDGE_TYPES).map((e) => otherEnd(e, id)));
      if (peripherals.size <= 2) {
        ck.add({
          id: `overkill-sbc-${id}`,
          severity: 'info',
          domain: 'power_budget',
          title: `${ck.name(id)} is overkill for ${peripherals.size || 'no'} simple peripheral${peripherals.size === 1 ? '' : 's'}`,
          summary: 'A Linux single-board computer draws watts, needs a clean shutdown and boots slowly. A $5–20 microcontroller does this job on milliwatts.',
          explanation: 'Use an SBC when you need a full OS (camera, networking stack, desktop). For blinking LEDs, reading buttons or a few sensors, an RP2040/ESP32 board is cheaper, lower-power and starts instantly.',
          affectedInstanceIds: [id],
          glossaryTerms: ['gpio'],
        });
      }
    }
  }

  if (checked > 0 && flagged === 0) {
    ck.add({
      id: 'margin-pass',
      severity: 'pass',
      domain: 'design_margin',
      title: 'Design margin ≥ 25% on every supply',
      summary: `All ${checked} supplies/regulators/switches run at ≤75% of their rating, including inrush and battery-sag conversion losses.`,
      explanation: 'Worst-case current (with startup inrush and converter input current at minimum battery voltage) stays under 75% of each rating.',
      affectedInstanceIds: [],
      glossaryTerms: ['design_margin'],
    });
  }
}

function d0(ck: Checker, id: string): number {
  return ck.power.details.get(id)?.downstream.worst ?? 0;
}

// ════════════════════════════ 3. GPIO drive & current-limited LEDs ════════════════════════════

function checkGpioDrive(ck: Checker): void {
  const { ctx } = ck;
  let ok = 0;
  let bad = 0;
  for (const e of ctx.edges) {
    if (e.type !== 'gpio' && e.type !== 'pwm') continue;
    const a = ck.r(e.fromInstanceId);
    const b = ck.r(e.toInstanceId);
    const mcu = isMcu(a.comp) ? a : isMcu(b.comp) ? b : undefined;
    if (!mcu) continue;
    const load = mcu === a ? b : a;
    const c = load.comp;
    const pin = c.power_in;
    if (!pin || isMcu(c) || isSwitchDriver(c) || isLevelShifter(c) || isI2cMux(c) || isPassThrough(c)) continue;
    if (c.category === 'sensor' || c.category === 'input' || c.category === 'passive' || c.category === 'mechanical') continue;
    if (isDataDrivenLoad(c) || pin.requires_current_limiting) continue;

    const gpioMax = mcuGpioMax(mcu.comp);
    const logic = mcuLogic(mcu.comp);
    const worst = pin.max_current_ma * Math.max(1, pin.inrush_multiplier ?? 1);
    const overCurrent = pin.max_current_ma > gpioMax;
    const overVoltage = pin.nominal_v > logic + 0.5;
    if (!overCurrent && !overVoltage) {
      ok++;
      continue;
    }
    bad++;
    const reasons: string[] = [];
    if (overCurrent) reasons.push(`it draws up to ${pin.max_current_ma}mA but a GPIO pin can source only ~${gpioMax}mA`);
    if (overVoltage) reasons.push(`it runs on ${pin.nominal_v}V but the pin only outputs ${logic}V`);
    const inductive = !!pin.is_inductive;
    const need = { logicV: logic, loadV: pin.nominal_v, loadMa: worst, inductive };
    const motorish = inductive && hasKeyword(c, 'motor', 'pump', 'fan');
    const suggestions = [
      ...(motorish
        ? toSuggestion(findMotorDriver(ck.catalog, need), 'Drive it through a motor driver', {
            targetEdgeId: e.id,
            fromInstanceId: mcu.node.instanceId,
            toInstanceId: load.node.instanceId,
          })
        : []),
      ...toSuggestion(findLoadSwitch(ck.catalog, need), `Insert a ${logic}V logic-level MOSFET load switch`, {
        targetEdgeId: e.id,
        fromInstanceId: mcu.node.instanceId,
        toInstanceId: load.node.instanceId,
      }),
    ];
    ck.add({
      id: `gpio-drive-${e.id}`,
      severity: 'error',
      domain: 'gpio_drive',
      title: `GPIO can't power ${displayName(load)} directly`,
      summary: `${displayName(mcu)}'s pin would be destroyed or the load won't turn on: ${reasons.join('; ')}.`,
      explanation: `A microcontroller pin is a signal, not a power supply. Use the GPIO to switch a logic-level MOSFET (gate threshold ≤ ${logic}V), which connects ${displayName(load)} to its own ${pin.nominal_v}V rail. Tie all grounds together.`,
      formula: `I_load = ${pin.max_current_ma}mA vs I_GPIO(max) = ${gpioMax}mA; V_load = ${pin.nominal_v}V vs V_logic = ${logic}V`,
      affectedInstanceIds: [mcu.node.instanceId, load.node.instanceId],
      affectedEdgeIds: [e.id],
      glossaryTerms: ['gpio', 'mosfet', 'current', 'common_ground'],
      suggestions,
    });
  }

  // Raw LEDs without a series resistor.
  for (const [id, r] of ctx.resolved) {
    const pin = r.comp.power_in;
    if (!pin?.requires_current_limiting) continue;
    const touching = edgesOf(ctx, id);
    if (touching.some((e) => isResistor(ck.r(otherEnd(e, id)).comp))) {
      ok++;
      continue;
    }
    const gpioEdge = touching.find((e) => (e.type === 'gpio' || e.type === 'pwm') && isMcu(ck.r(otherEnd(e, id)).comp));
    const powerEdge = (ctx.incoming.get(id) ?? []).find((e) => e.type === 'power' && ck.power.outputRail(e.fromInstanceId));
    const drive = gpioEdge ?? powerEdge;
    if (!drive) continue;
    const driverId = otherEnd(drive, id);
    const driverR = ck.r(driverId);
    const vf = pin.forward_voltage_v ?? pin.nominal_v;
    let vSupply: number;
    let target = pin.typical_current_ma;
    if (drive === gpioEdge) {
      vSupply = mcuLogic(driverR.comp);
      target = Math.min(target, mcuGpioMax(driverR.comp));
    } else vSupply = ck.power.outputRail(driverId)!.max;
    bad++;
    if (vSupply <= vf + 0.02) {
      ck.add({
        id: `led-underdriven-${id}`,
        severity: 'warning',
        domain: drive === gpioEdge ? 'gpio_drive' : 'voltage',
        title: `${ck.name(id)} needs more than ${fmt(vSupply, 2)}V to light`,
        summary: `Its forward voltage is ${vf}V; the ${fmt(vSupply, 2)}V drive leaves no room for a current-limiting resistor, so it will be dim or dark.`,
        explanation: 'Drive the LED from a higher rail through a MOSFET plus resistor, or use a lower-Vf (red/yellow) LED.',
        affectedInstanceIds: [driverId, id],
        affectedEdgeIds: [drive.id],
        glossaryTerms: ['current_limiting_resistor'],
      });
      continue;
    }
    const calc = calcCurrentLimitingResistor(vSupply, vf, target);
    const res = findResistor(ck.catalog);
    ck.add({
      id: `led-resistor-${id}`,
      severity: 'error',
      domain: drive === gpioEdge ? 'gpio_drive' : 'voltage',
      title: `${ck.name(id)} needs a ${calc.standardOhms}Ω current-limiting resistor`,
      summary: `An LED is not a resistor: without one in series it pulls uncontrolled current and burns out${drive === gpioEdge ? ' (and can kill the GPIO pin)' : ''}.`,
      explanation: `LEDs have an almost vertical I-V curve above V_f = ${vf}V, so even ${fmt(vSupply - vf, 2)}V of excess drives huge current. A series resistor sets the current to ≈${fmt(calc.actualCurrentMa)}mA.`,
      formula: calc.formula,
      affectedInstanceIds: [driverId, id],
      affectedEdgeIds: [drive.id],
      glossaryTerms: ['current_limiting_resistor', 'current'],
      suggestions: res
        ? [
            {
              bridgeComponentId: res.comp.id,
              bridgeName: res.comp.name,
              reason: `Add a ${calc.standardOhms}Ω resistor in series (≈${fmt(calc.actualCurrentMa)}mA)`,
              actionType: 'add_series_resistor',
              targetEdgeId: drive.id,
              fromInstanceId: drive.fromInstanceId,
              toInstanceId: drive.toInstanceId,
              targetInstanceId: id,
              calculatedResistorOhms: calc.standardOhms,
            },
          ]
        : [],
    });
  }

  if (ok > 0 && bad === 0) {
    ck.add({
      id: 'gpio-drive-pass',
      severity: 'pass',
      domain: 'gpio_drive',
      title: 'GPIO pins only drive signals',
      summary: 'No pin is asked to power a load beyond its source-current rating.',
      explanation: 'Every GPIO/PWM line connects to a logic input, a current-limited LED or a load switch.',
      affectedInstanceIds: [],
      glossaryTerms: ['gpio'],
    });
  }
}

// ════════════════════════════ 4. MOSFET gate threshold ════════════════════════════

function checkGateThreshold(ck: Checker): void {
  let ok = 0;
  let bad = 0;
  for (const e of ck.ctx.edges) {
    if (e.type !== 'gpio' && e.type !== 'pwm') continue;
    const a = ck.r(e.fromInstanceId);
    const b = ck.r(e.toInstanceId);
    const mcu = isMcu(a.comp) ? a : isMcu(b.comp) ? b : undefined;
    const drv = mcu === a ? b : a;
    if (!mcu || !isSwitchDriver(drv.comp)) continue;
    const d = drv.comp.driver!;
    const logic = mcuLogic(mcu.comp);
    if (logic + 1e-6 >= d.min_gate_logic_v) {
      ok++;
      continue;
    }
    bad++;
    const drvId = drv.node.instanceId;
    const rail = ck.power.outputRail(drvId);
    const loadMa = Math.max(d0(ck, drvId), 1);
    const loadV = rail?.max ?? d.max_load_v / 1.25;
    const inductive = (ck.ctx.outgoing.get(drvId) ?? []).some((x) => x.type === 'power' && ck.r(x.toInstanceId).comp.power_in?.is_inductive);
    const replacement =
      d.role === 'motor_driver'
        ? findMotorDriver(ck.catalog, { logicV: logic, loadV, loadMa, inductive })
        : findLoadSwitch(ck.catalog, { logicV: logic, loadV, loadMa, inductive });
    ck.add({
      id: `gate-threshold-${e.id}`,
      severity: 'error',
      domain: 'logic_level',
      title: `${displayName(drv)} won't fully turn on from ${logic}V logic`,
      summary: `It needs ≥${d.min_gate_logic_v}V on the gate/input; ${displayName(mcu)} only outputs ${logic}V. The MOSFET will sit half-on, run hot and starve the load.`,
      explanation: `MOSFET datasheets list V_GS(th) as the voltage where it *starts* conducting — full, low-resistance turn-on needs well above that. Standard parts like the IRF520 need ~10V for rated R_DS(on). Use a logic-level MOSFET specified at ${logic}V, or level-shift the gate drive up.`,
      formula: `V_GPIO = ${logic}V < V_gate(required) = ${d.min_gate_logic_v}V`,
      affectedInstanceIds: [mcu.node.instanceId, drvId],
      affectedEdgeIds: [e.id],
      glossaryTerms: ['vgs_threshold', 'mosfet', 'logic_level'],
      suggestions: [
        ...swapSuggestion(replacement, drvId, `Replace with a ${logic}V logic-level ${d.role === 'motor_driver' ? 'driver' : 'MOSFET'}`),
        ...toSuggestion(findLevelShifter(ck.catalog, 'gpio', logic, Math.max(5, d.min_gate_logic_v)), `Or level-shift the gate drive to ${Math.max(5, d.min_gate_logic_v)}V`, {
          targetEdgeId: e.id,
          fromInstanceId: e.fromInstanceId,
          toInstanceId: e.toInstanceId,
        }),
      ],
    });
  }
  if (ok > 0 && bad === 0) {
    ck.add({
      id: 'gate-threshold-pass',
      severity: 'pass',
      domain: 'logic_level',
      title: 'Switch gate thresholds match logic level',
      summary: `All ${ok} GPIO-driven switch${ok === 1 ? '' : 'es'} fully turn on at the MCU's logic voltage.`,
      explanation: 'Each driver\'s minimum gate/input voltage is at or below the microcontroller\'s logic HIGH.',
      affectedInstanceIds: [],
      glossaryTerms: ['vgs_threshold'],
    });
  }
}

// ════════════════════════════ 5. inductive loads ════════════════════════════

function checkInductive(ck: Checker): void {
  let ok = 0;
  let bad = 0;
  for (const [id, r] of ck.ctx.resolved) {
    if (!r.comp.power_in?.is_inductive || isDataDrivenLoad(r.comp)) continue;
    const touching = edgesOf(ck.ctx, id);
    const hasDiode = touching.some((e) => isFlybackDiode(ck.r(otherEnd(e, id)).comp));
    const directGpio = touching.find((e) => (e.type === 'gpio' || e.type === 'pwm') && isMcu(ck.r(otherEnd(e, id)).comp));
    const unprotectedSwitchEdge = (ck.ctx.incoming.get(id) ?? []).find(
      (e) => e.type === 'power' && isSwitchDriver(ck.r(e.fromInstanceId).comp) && !ck.r(e.fromInstanceId).comp.driver!.has_flyback_diode,
    );
    const culprit = directGpio ?? (hasDiode ? undefined : unprotectedSwitchEdge);
    if (!culprit) {
      const switched = (ck.ctx.incoming.get(id) ?? []).some((e) => e.type === 'power' && isSwitchDriver(ck.r(e.fromInstanceId).comp));
      if (switched) ok++;
      continue;
    }
    bad++;
    const driverId = otherEnd(culprit, id);
    const diode = findFlybackDiode(ck.catalog);
    const pin = r.comp.power_in;
    const logic = isMcu(ck.r(driverId).comp) ? mcuLogic(ck.r(driverId).comp) : 3.3;
    const need = { logicV: logic, loadV: pin.nominal_v, loadMa: pin.max_current_ma * Math.max(1, pin.inrush_multiplier ?? 1), inductive: true };
    const suggestions: BridgeSuggestion[] = [];
    if (diode && !hasDiode) {
      suggestions.push({
        bridgeComponentId: diode.comp.id,
        bridgeName: diode.comp.name,
        reason: `Add a flyback diode across ${ck.name(id)} (cathode to +V) — ${diode.why}`,
        actionType: 'add_parallel',
        targetInstanceId: id,
        fromInstanceId: driverId,
        toInstanceId: id,
      });
    }
    if (culprit === directGpio) {
      const md = hasKeyword(r.comp, 'motor', 'pump', 'fan') ? findMotorDriver(ck.catalog, need) : undefined;
      suggestions.push(
        ...toSuggestion(md ?? findLoadSwitch(ck.catalog, need), 'Drive it through a driver with built-in flyback protection', {
          targetEdgeId: culprit.id,
          fromInstanceId: culprit.fromInstanceId,
          toInstanceId: culprit.toInstanceId,
        }),
      );
    } else {
      suggestions.push(...swapSuggestion(findLoadSwitch(ck.catalog, need), driverId, 'Or swap for a switch with an onboard flyback diode'));
    }
    ck.add({
      id: `inductive-${id}`,
      severity: 'error',
      domain: 'inductive_load',
      title: `${ck.name(id)} has no flyback protection`,
      summary: `When ${ck.name(driverId)} switches this coil off, the collapsing magnetic field spikes to tens or hundreds of volts and destroys the ${directGpio ? 'GPIO pin' : 'transistor'}.`,
      explanation: 'Motors, solenoids, relays and pumps are inductors: V = L·di/dt. Interrupting their current instantly creates a large reverse voltage (back-EMF). A diode across the coil (cathode to +) gives that current a safe loop to decay through.',
      affectedInstanceIds: [driverId, id],
      affectedEdgeIds: [culprit.id],
      glossaryTerms: ['flyback_diode', 'mosfet'],
      suggestions,
    });
  }
  if (ok > 0 && bad === 0) {
    ck.add({
      id: 'inductive-pass',
      severity: 'pass',
      domain: 'inductive_load',
      title: 'Inductive loads are clamped',
      summary: 'Every switched motor/coil has a flyback diode or a driver with integrated protection.',
      explanation: 'Back-EMF from switching inductive loads has a safe path.',
      affectedInstanceIds: [],
      glossaryTerms: ['flyback_diode'],
    });
  }
}

// ════════════════════════════ 6. logic level & 5V tolerance ════════════════════════════

function busKindOf(type: BuildEdge['type'], c: ComponentSpec): BusKind {
  if (!isMcu(c) && (c.signal?.protocols ?? []).includes('NeoPixel') || hasKeyword(c, 'neopixel', 'ws2812')) return 'neopixel';
  return (type === 'adc' || type === 'power' || type === 'mechanical' ? 'gpio' : type) as BusKind;
}

function isInputOnly(c: ComponentSpec): boolean {
  if (isMcu(c)) return false;
  return c.category === 'actuator' || (c.signal?.protocols ?? []).includes('NeoPixel') || hasKeyword(c, 'neopixel', 'ws2812', 'servo');
}

function checkLogicLevels(ck: Checker): void {
  let ok = 0;
  let bad = 0;
  for (const e of ck.ctx.edges) {
    if (!SIGNAL_EDGE_TYPES.includes(e.type)) continue;
    const a = ck.r(e.fromInstanceId);
    const b = ck.r(e.toInstanceId);
    if ([a, b].some((x) => isLevelShifter(x.comp) || isSwitchDriver(x.comp) || isResistor(x.comp))) continue;
    const la = logicLevel(a.comp) ?? (isMcu(a.comp) ? 3.3 : undefined);
    const lb = logicLevel(b.comp) ?? (isMcu(b.comp) ? 3.3 : undefined);
    if (la === undefined || lb === undefined) continue;
    if (Math.abs(la - lb) <= 0.5) {
      ok++;
      continue;
    }
    const [lo, loV, hi, hiV] = la < lb ? [a, la, b, lb] : [b, lb, a, la];
    const bus = busKindOf(e.type, hi.comp);
    const shifter = () =>
      toSuggestion(findLevelShifter(ck.catalog, bus, loV, hiV), `Insert a ${loV}V↔${hiV}V level shifter`, {
        targetEdgeId: e.id,
        fromInstanceId: e.fromInstanceId,
        toInstanceId: e.toInstanceId,
      });
    if (!lo.comp.signal?.five_v_tolerant && !isInputOnly(hi.comp)) {
      bad++;
      ck.add({
        id: `logic-level-${e.id}`,
        severity: 'error',
        domain: 'logic_level',
        title: `${hiV}V signal will damage ${displayName(lo)}'s ${loV}V pin`,
        summary: `${displayName(hi)} drives ${e.type.toUpperCase()} lines to ${hiV}V; ${displayName(lo)} is not ${hiV}V-tolerant. This forward-biases its ESD diodes and slowly (or instantly) kills the pin.`,
        explanation: `Absolute max on a ${loV}V I/O pin is typically V_DD + 0.3V ≈ ${fmt(loV + 0.3)}V. Use a bidirectional level shifter (BSS138 for I2C/UART, TXB0104/74AHCT for SPI/fast GPIO) between the two.`,
        formula: `V_OH(${displayName(hi)}) = ${hiV}V > V_max(${displayName(lo)}) ≈ ${fmt(loV + 0.3)}V`,
        affectedInstanceIds: [lo.node.instanceId, hi.node.instanceId],
        affectedEdgeIds: [e.id],
        glossaryTerms: ['logic_level'],
        suggestions: shifter(),
      });
    } else if (hiV * 0.7 > loV + 1e-6) {
      bad++;
      ck.add({
        id: `logic-threshold-${e.id}`,
        severity: 'warning',
        domain: 'logic_level',
        title: `${loV}V HIGH may not register on ${displayName(hi)} (${hiV}V logic)`,
        summary: `CMOS inputs at ${hiV}V usually need ≥0.7×V_DD = ${fmt(hiV * 0.7, 2)}V for a reliable HIGH; ${loV}V sits below that.`,
        explanation: `It may work on the bench and glitch in the field (temperature, long wires). Shift ${displayName(lo)}'s output up to ${hiV}V for a clean margin${bus === 'neopixel' ? ' — a 74AHCT125 is the classic NeoPixel fix' : ''}.`,
        formula: `V_IH(min) ≈ 0.7 × ${hiV}V = ${fmt(hiV * 0.7, 2)}V > V_OH = ${loV}V`,
        affectedInstanceIds: [lo.node.instanceId, hi.node.instanceId],
        affectedEdgeIds: [e.id],
        glossaryTerms: ['logic_level'],
        suggestions: shifter(),
      });
    } else ok++;
  }
  if (ok > 0 && bad === 0) {
    ck.add({
      id: 'logic-level-pass',
      severity: 'pass',
      domain: 'logic_level',
      title: 'Logic levels compatible',
      summary: `All ${ok} signal connection${ok === 1 ? '' : 's'} share a logic level or are 5V-tolerant.`,
      explanation: 'No signal line exceeds the receiving pin\'s voltage rating.',
      affectedInstanceIds: [],
      glossaryTerms: ['logic_level'],
    });
  }
}

// ════════════════════════════ 7. common ground ════════════════════════════

function checkCommonGround(ck: Checker): void {
  const { ctx, power } = ck;
  const domain = (id: string): string | undefined =>
    power.supplyRail(id)?.originInstanceId ?? power.outputRail(id)?.originInstanceId;
  const regulators = [...ctx.resolved.values()].filter((r) => isRegulator(r.comp)).length;
  const sources = [...ctx.resolved.values()].filter((r) => isPowerSource(r.comp)).length;
  const signals = ctx.edges.filter((e) => SIGNAL_EDGE_TYPES.includes(e.type));
  if (signals.length === 0) return;
  const crossing = signals.filter((e) => {
    const da = domain(e.fromInstanceId);
    const db = domain(e.toInstanceId);
    return da !== undefined && db !== undefined && da !== db;
  });
  if ((regulators > 0 || sources > 1) && crossing.length > 0) {
    const rails = new Set<string>();
    for (const e of crossing) {
      rails.add(domain(e.fromInstanceId)!);
      rails.add(domain(e.toInstanceId)!);
    }
    const railNames = [...rails].map((r) => `${ck.name(r)} (${fmt(power.outputRail(r)?.nominal ?? 0)}V)`);
    ck.add({
      id: 'common-ground',
      severity: 'info',
      domain: 'common_ground',
      title: 'Checklist: tie every GND together',
      summary: `Signals cross between ${rails.size} power domains: ${railNames.join(', ')}. All their grounds must be one common net.`,
      explanation:
        'Voltage is always measured *relative to ground*. A 3.3V GPIO HIGH only means "3.3V above the MCU\'s GND" — if the MOSFET, driver or sensor on another rail has a separate ground, it sees a floating, meaningless voltage and the circuit misbehaves or the signal current finds a destructive return path. Wire battery −, every converter GND, the MCU GND and every driver/load GND to one shared ground bus (star or thick common rail).',
      affectedInstanceIds: [...new Set(crossing.flatMap((e) => [e.fromInstanceId, e.toInstanceId]))],
      affectedEdgeIds: crossing.map((e) => e.id),
      glossaryTerms: ['common_ground'],
    });
  } else {
    ck.add({
      id: 'common-ground-pass',
      severity: 'pass',
      domain: 'common_ground',
      title: 'Single ground reference',
      summary: 'Signal-connected parts share one power domain, so their grounds are inherently common.',
      explanation: 'Still double-check every module\'s GND pin is actually wired.',
      affectedInstanceIds: [],
      glossaryTerms: ['common_ground'],
    });
  }
}

// ════════════════════════════ 8 + 9. I2C bus & pin budget ════════════════════════════

function i2cAddressOf(r: ResolvedNode): string | undefined {
  return normalizeI2cAddress(r.node.configured_i2c_address ?? r.comp.signal?.i2c?.default_addresses?.[0]);
}

function i2cOptions(c: ComponentSpec): string[] {
  const i = c.signal?.i2c;
  if (!i) return [];
  return [...new Set([...(i.default_addresses ?? []), ...(i.configurable_addresses ?? [])].map((a) => normalizeI2cAddress(a)!).filter(Boolean))];
}

function checkI2cAndPins(ck: Checker): PinBudgetSummary[] {
  const { ctx } = ck;
  const budgets: PinBudgetSummary[] = [];
  let busesOk = 0;
  let busesBad = 0;
  let pinsOk = 0;
  let pinsBad = 0;

  for (const [mcuId, m] of ctx.resolved) {
    if (!isMcu(m.comp)) continue;
    const sig = m.comp.signal ?? {};

    // ── I2C bus walk (through level shifters, stopping at muxes / other MCUs) ──
    const busNodes: string[] = [];
    const seen = new Set<string>([mcuId]);
    const queue = [mcuId];
    while (queue.length) {
      const cur = queue.shift()!;
      for (const e of edgesOf(ctx, cur, ['i2c'])) {
        const nx = otherEnd(e, cur);
        if (seen.has(nx)) continue;
        seen.add(nx);
        const c = ck.r(nx).comp;
        if (isMcu(c)) continue;
        if (isLevelShifter(c)) {
          queue.push(nx);
          continue;
        }
        busNodes.push(nx);
        if (!isI2cMux(c)) queue.push(nx);
      }
    }
    const devices = busNodes
      .map((id) => ({ id, r: ck.r(id), addr: i2cAddressOf(ck.r(id)) }))
      .filter((d) => d.r.comp.signal?.i2c || (d.r.comp.signal?.protocols ?? []).includes('I2C'));
    const byAddr = new Map<string, typeof devices>();
    for (const d of devices) if (d.addr) byAddr.set(d.addr, [...(byAddr.get(d.addr) ?? []), d]);
    const collided = new Set<string>();
    const used = new Set(devices.map((d) => d.addr).filter(Boolean) as string[]);
    const fixes: BridgeSuggestion[] = [];
    const stuck: typeof devices = [];
    for (const [addr, group] of byAddr) {
      if (group.length < 2) continue;
      group.forEach((g) => collided.add(g.id));
      for (const d of group.slice(1)) {
        const free = i2cOptions(d.r.comp).find((a) => !used.has(a));
        if (free) {
          used.add(free);
          fixes.push({
            bridgeComponentId: d.r.comp.id,
            bridgeName: `${displayName(d.r)} address jumper`,
            reason: `Bridge ${displayName(d.r)}'s address jumper (ADDR/SDO/A0) to move it from ${addr} to ${free}`,
            actionType: 'configure_address',
            targetInstanceId: d.id,
            configured_i2c_address: free,
          });
        } else stuck.push(d);
      }
    }
    if (collided.size > 0) {
      busesBad++;
      const dupes = [...byAddr].filter(([, g]) => g.length > 1);
      const desc = dupes.map(([a, g]) => `${g.map((x) => displayName(x.r)).join(' + ')} @ ${a}`).join('; ');
      const affected = [...collided];
      if (stuck.length > 0) {
        const mux = findI2cMux(ck.catalog, [...used]);
        const muxSugs: BridgeSuggestion[] = mux
          ? stuck.map((d) => {
              const edge =
                edgesOf(ctx, d.id, ['i2c']).find((e) => otherEnd(e, d.id) === mcuId) ??
                edgesOf(ctx, d.id, ['i2c']).find((e) => seen.has(otherEnd(e, d.id)));
              return {
                bridgeComponentId: mux.comp.id,
                bridgeName: mux.comp.name,
                reason: `Put ${displayName(d.r)} on its own I2C channel behind a multiplexer — ${mux.why}`,
                actionType: 'insert_between' as const,
                targetEdgeId: edge?.id,
                fromInstanceId: mcuId,
                toInstanceId: d.id,
              };
            })
          : [];
        ck.add({
          id: `i2c-collision-${mcuId}`,
          severity: 'error',
          domain: 'protocol_bus',
          title: `I2C address collision on ${displayName(m)}: ${desc}`,
          summary: `${stuck.map((d) => displayName(d.r)).join(', ')} ${stuck.length === 1 ? 'has' : 'have'} no free alternate address. Both chips answer at once and corrupt every read.`,
          explanation:
            'Every device on an I2C bus needs a unique 7-bit address. When the address is fixed in silicon (e.g. SHT40 @ 0x44), the fix is an I2C multiplexer like the TCA9548A, which gives each identical sensor its own channel.',
          affectedInstanceIds: affected,
          affectedEdgeIds: affected.flatMap((id) => edgesOf(ctx, id, ['i2c']).map((e) => e.id)),
          glossaryTerms: ['i2c_address'],
          suggestions: [...muxSugs, ...fixes],
        });
      } else {
        ck.add({
          id: `i2c-collision-${mcuId}`,
          severity: 'warning',
          domain: 'protocol_bus',
          title: `I2C address collision on ${displayName(m)}: ${desc}`,
          summary: `Fixable with a solder jumper: ${fixes.map((f) => `${ck.name(f.targetInstanceId!)} → ${f.configured_i2c_address}`).join(', ')}.`,
          explanation: 'Every device on an I2C bus needs a unique address. These boards expose an address jumper/pin (ADDR, SDO, A0) that selects an alternate address.',
          affectedInstanceIds: affected,
          affectedEdgeIds: affected.flatMap((id) => edgesOf(ctx, id, ['i2c']).map((e) => e.id)),
          glossaryTerms: ['i2c_address'],
          suggestions: fixes,
        });
      }
    } else if (devices.length > 0) {
      busesOk++;
    }
    if (devices.length > 0 && devices.every((d) => d.r.comp.signal?.i2c?.has_onboard_pullups === false) && devices.some((d) => d.r.comp.signal?.i2c?.requires_pullups)) {
      ck.add({
        id: `i2c-pullups-${mcuId}`,
        severity: 'warning',
        domain: 'protocol_bus',
        title: `I2C bus on ${displayName(m)} has no pull-up resistors`,
        summary: 'Add 4.7kΩ pull-ups from SDA and SCL to the logic rail, or the bus will never read HIGH.',
        explanation: 'I2C is open-drain: devices only pull lines LOW. Breakout boards usually include pull-ups; bare chips do not.',
        affectedInstanceIds: devices.map((d) => d.id),
        glossaryTerms: ['i2c_address'],
      });
    }

    // ── pin budget (direct neighbours only) ──
    const neighbours = new Map<string, Set<string>>();
    for (const e of edgesOf(ctx, mcuId, ['gpio', 'pwm', 'adc', 'spi', 'uart', 'i2c'])) {
      const nx = otherEnd(e, mcuId);
      if (isMcu(ck.r(nx).comp)) continue;
      neighbours.set(nx, (neighbours.get(nx) ?? new Set()).add(e.type));
    }
    let digital = 0;
    let pwm = 0;
    let adc = 0;
    let spiDevs = 0;
    let uartDevs = 0;
    let i2cUsed = false;
    for (const [nx, types] of neighbours) {
      const s = ck.r(nx).comp.signal ?? {};
      const reqPwm = s.requires_pwm ?? 0;
      const reqAdc = s.requires_adc ?? 0;
      if (types.has('pwm')) pwm += reqPwm || 1;
      else if (types.has('gpio') && reqPwm) pwm += reqPwm;
      if (types.has('adc')) adc += reqAdc || 1;
      else if (types.has('gpio') && reqAdc) adc += reqAdc;
      if (types.has('gpio')) digital += s.requires_gpio ?? (reqPwm || reqAdc ? 0 : 1);
      if (types.has('spi')) spiDevs++;
      if (types.has('uart')) uartDevs++;
      if (types.has('i2c')) i2cUsed = true;
    }
    const gpioUsed = digital + pwm + adc + spiDevs + (spiDevs > 0 ? 3 : 0) + uartDevs * 2 + (i2cUsed ? 2 : 0);
    const budget: PinBudgetSummary = {
      mcuInstanceId: mcuId,
      mcuName: displayName(m),
      gpio: { used: gpioUsed, available: sig.gpio_count ?? 0 },
      pwm: { used: pwm, available: sig.pwm_count ?? sig.gpio_count ?? 0 },
      adc: { used: adc, available: sig.adc_count ?? 0 },
      spi: { used: spiDevs, available: (sig.spi_count ?? 0) > 0 ? sig.gpio_count ?? sig.spi_count ?? 0 : 0 },
      uart: { used: uartDevs, available: sig.uart_count ?? 0 },
      i2cDevices: devices.map((d) => ({ instanceId: d.id, name: displayName(d.r), address: d.addr ?? '?', collision: collided.has(d.id) })),
    };
    budgets.push(budget);

    const checks: Array<[string, { used: number; available: number }, boolean]> = [
      ['GPIO', budget.gpio, sig.gpio_count !== undefined],
      ['PWM', budget.pwm, sig.pwm_count !== undefined || sig.gpio_count !== undefined],
      ['ADC', budget.adc, true],
      ['UART', budget.uart, true],
    ];
    let thisBad = false;
    for (const [label, b, known] of checks) {
      if (!known || b.used === 0) continue;
      if (b.used > b.available) {
        thisBad = true;
        ck.add({
          id: `pins-${label.toLowerCase()}-${mcuId}`,
          severity: 'error',
          domain: 'pin_allocation',
          title: `${displayName(m)} is out of ${label} pins: ${b.used} needed, ${b.available} available`,
          summary: `Pick a bigger MCU, move peripherals to I2C, or add an expander.`,
          explanation: `Counted per peripheral: digital GPIOs, PWM channels, ADC inputs, SPI (SCK/MOSI/MISO + one CS each), UART (TX/RX each) and I2C (SDA/SCL).`,
          formula: `${label}: ${b.used} / ${b.available}`,
          affectedInstanceIds: [mcuId, ...neighbours.keys()],
          glossaryTerms: ['gpio'],
        });
      } else if (label !== 'UART' && b.available >= 4 && b.used / b.available > PIN_WARNING_UTILIZATION) {
        thisBad = true;
        ck.add({
          id: `pins-${label.toLowerCase()}-${mcuId}`,
          severity: 'warning',
          domain: 'pin_allocation',
          title: `${displayName(m)} ${label} nearly full: ${b.used}/${b.available} (${fmt((b.used / b.available) * 100, 0)}%)`,
          summary: 'Little room for expansion or debugging pins; some pins are also strapping/boot pins.',
          explanation: 'Keep ~15% of pins free for later additions, status LEDs and boot-mode pins you should avoid.',
          formula: `${label}: ${b.used} / ${b.available}`,
          affectedInstanceIds: [mcuId],
          glossaryTerms: ['gpio'],
        });
      }
    }
    if (spiDevs > 0 && (sig.spi_count ?? 0) === 0 && sig.spi_count !== undefined) {
      thisBad = true;
      ck.add({
        id: `pins-spi-${mcuId}`,
        severity: 'error',
        domain: 'pin_allocation',
        title: `${displayName(m)} has no SPI peripheral`,
        summary: `${spiDevs} SPI device(s) connected, but this board exposes no hardware SPI.`,
        explanation: 'Bit-banged SPI is possible but slow; choose a board with hardware SPI.',
        affectedInstanceIds: [mcuId],
        glossaryTerms: ['gpio'],
      });
    }
    if (thisBad) pinsBad++;
    else if (neighbours.size > 0) pinsOk++;
  }

  if (busesOk > 0 && busesBad === 0) {
    ck.add({
      id: 'i2c-pass',
      severity: 'pass',
      domain: 'protocol_bus',
      title: 'I2C bus clear',
      summary: 'Every I2C device has a unique address.',
      explanation: 'No two devices on the same bus segment answer to the same 7-bit address.',
      affectedInstanceIds: [],
      glossaryTerms: ['i2c_address'],
    });
  }
  if (pinsOk > 0 && pinsBad === 0) {
    const b = budgets.find((x) => x.gpio.used > 0) ?? budgets[0];
    ck.add({
      id: 'pins-pass',
      severity: 'pass',
      domain: 'pin_allocation',
      title: 'Pin budget OK',
      summary: b ? `${b.mcuName}: ${b.gpio.used}/${b.gpio.available} GPIO, ${b.pwm.used}/${b.pwm.available} PWM, ${b.adc.used}/${b.adc.available} ADC in use.` : 'Enough pins for all peripherals.',
      explanation: 'All peripherals fit the microcontroller with expansion headroom.',
      affectedInstanceIds: [],
      glossaryTerms: ['gpio'],
    });
  }
  return budgets;
}

// ════════════════════════════ 10. connectors & polarity ════════════════════════════

function checkConnectors(ck: Checker): void {
  let ok = 0;
  let bad = 0;
  for (const e of ck.ctx.edges) {
    if (e.type !== 'power') continue;
    const src = ck.r(e.fromInstanceId);
    const sink = ck.r(e.toInstanceId);
    const sConn = src.comp.power_out?.connector;
    const fromBattery = isPowerSource(src.comp) && (sConn === 'jst_ph_2pin' || sConn === 'jst_ph_2pin_reversed');
    const dConn = fromBattery ? batteryInputConnector(sink.comp) : sink.comp.power_in?.connector;
    const reversed = sConn === 'jst_ph_2pin_reversed' || src.comp.power_out?.polarity === 'reversed';
    if (reversed && dConn === 'jst_ph_2pin') {
      bad++;
      // A board's polarity protection usually covers its main (USB/barrel) input, not a JST LiPo socket derived from tags.
      const protectedIn = !!sink.comp.power_in?.polarity_protected && sink.comp.power_in?.connector === dConn;
      const replacement = findStandardPolarityBattery(ck.catalog, src.comp, d0(ck, e.fromInstanceId));
      ck.add({
        id: `polarity-${e.id}`,
        severity: protectedIn ? 'warning' : 'error',
        domain: 'connector_polarity',
        title: protectedIn
          ? `Reversed JST-PH polarity: ${displayName(src)} won't power ${displayName(sink)}`
          : `DESTRUCTIVE REVERSE POLARITY: ${displayName(src)} → ${displayName(sink)}`,
        summary: protectedIn
          ? 'The board\'s reverse-polarity protection blocks it, so nothing turns on.'
          : 'The plug fits, but + and − are swapped. Plugging it in instantly fries the charger/regulator.',
        explanation:
          'Standard Adafruit/SparkFun JST-PH has + on the left (looking at the connector, latch up); many generic RC/hobby LiPos use the same housing with the wires reversed. Always check with a multimeter, or re-pin the connector (lift the crimp tabs and swap wires).',
        formula: `${sConn ?? 'source'} (${src.comp.power_out?.polarity ?? 'reversed'}) → ${dConn} (standard)`,
        affectedInstanceIds: [e.fromInstanceId, e.toInstanceId],
        affectedEdgeIds: [e.id],
        glossaryTerms: ['jst_polarity'],
        suggestions: swapSuggestion(replacement, e.fromInstanceId, 'Swap for a standard-polarity JST-PH battery'),
      });
      continue;
    }
    if (sConn && dConn && sConn !== dConn && PLUG_CONNECTORS.has(sConn) && PLUG_CONNECTORS.has(dConn)) {
      const family = (c: string) => c.replace('_reversed', '');
      if (family(sConn) === family(dConn)) {
        ok++;
        continue;
      }
      bad++;
      const adapter = findConnectorAdapter(ck.catalog, sConn, dConn);
      ck.add({
        id: `connector-${e.id}`,
        severity: 'warning',
        domain: 'connector_polarity',
        title: `Connector mismatch: ${sConn} → ${dConn}`,
        summary: `${displayName(src)} won't plug into ${displayName(sink)} without an adapter or soldering.`,
        explanation: 'Similar-looking connectors have different pitches (JST-PH 2.0mm vs JST-XH 2.5mm) and won\'t mate. Use an adapter lead, or cut and re-terminate — and verify polarity afterwards.',
        affectedInstanceIds: [e.fromInstanceId, e.toInstanceId],
        affectedEdgeIds: [e.id],
        glossaryTerms: ['jst_polarity', 'pin_pitch'],
        suggestions: toSuggestion(adapter, 'Insert an adapter cable', { targetEdgeId: e.id, fromInstanceId: e.fromInstanceId, toInstanceId: e.toInstanceId }),
      });
      continue;
    }
    if (sConn || dConn) ok++;
  }
  if (ok > 0 && bad === 0) {
    ck.add({
      id: 'connector-pass',
      severity: 'pass',
      domain: 'connector_polarity',
      title: 'Connectors & polarity match',
      summary: 'Every plug-in power connection uses a matching connector with standard polarity.',
      explanation: 'No reversed JST-PH or mismatched connector families detected.',
      affectedInstanceIds: [],
      glossaryTerms: ['jst_polarity'],
    });
  }
}

// ════════════════════════════ 11. mechanical ════════════════════════════

function checkMechanical(ck: Checker): void {
  const { ctx } = ck;
  let ok = 0;
  let bad = 0;
  const pairs: Array<{ od: ResolvedNode; id: ResolvedNode; edge?: BuildEdge }> = [];
  for (const e of ctx.edges) {
    if (e.type !== 'mechanical') continue;
    const a = ck.r(e.fromInstanceId);
    const b = ck.r(e.toInstanceId);
    if (a.comp.mechanical?.outer_diameter_mm !== undefined && b.comp.mechanical?.inner_diameter_mm !== undefined) pairs.push({ od: a, id: b, edge: e });
    else if (b.comp.mechanical?.outer_diameter_mm !== undefined && a.comp.mechanical?.inner_diameter_mm !== undefined) pairs.push({ od: b, id: a, edge: e });
  }
  // Implicit: exactly one round part and one housing, neither mechanically wired yet.
  const noMech = (r: ResolvedNode) => edgesOf(ctx, r.node.instanceId, ['mechanical']).length === 0;
  const ods = [...ctx.resolved.values()].filter((r) => r.comp.mechanical?.outer_diameter_mm !== undefined && noMech(r));
  const idsP = [...ctx.resolved.values()].filter((r) => r.comp.mechanical?.inner_diameter_mm !== undefined && noMech(r));
  if (ods.length === 1 && idsP.length === 1 && ods[0] !== idsP[0]) pairs.push({ od: ods[0], id: idsP[0] });

  for (const p of pairs) {
    const od = p.od.comp.mechanical.outer_diameter_mm!;
    const inner = p.id.comp.mechanical.inner_diameter_mm!;
    const clearance = inner - od;
    const housingId = p.id.node.instanceId;
    const affected = [p.od.node.instanceId, housingId];
    const formula = `Clearance = ID − OD = ${inner.toFixed(2)}mm − ${od.toFixed(2)}mm = ${clearance.toFixed(2)}mm (want ≥ ${MIN_CLEARANCE_MM}mm)`;
    const sug = () => swapSuggestion(findClearanceHousing(ck.catalog, od, MIN_CLEARANCE_MM, p.id.comp.id), housingId, 'Swap for a housing with slip-fit clearance');
    if (clearance < -1e-6) {
      bad++;
      ck.add({
        id: `mech-interference-${housingId}`,
        severity: 'error',
        domain: 'mechanical',
        title: `Won't fit: ${displayName(p.od)} (${od}mm OD) is larger than ${displayName(p.id)} (${inner}mm ID)`,
        summary: 'Physical interference — the part cannot be inserted.',
        explanation: 'Choose a housing with a larger bore, or bore it out on a lathe.',
        formula,
        affectedInstanceIds: affected,
        affectedEdgeIds: p.edge ? [p.edge.id] : [],
        glossaryTerms: ['clearance_tolerance'],
        suggestions: sug(),
      });
    } else if (clearance < MIN_CLEARANCE_MM - 1e-6) {
      bad++;
      ck.add({
        id: `mech-clearance-${housingId}`,
        severity: 'warning',
        domain: 'mechanical',
        title: `Zero-clearance fit: ${od}mm part into ${inner}mm bore`,
        summary: `Nominal ${od}mm into nominal ${inner}mm will bind — real parts are made to ±0.05–0.2mm tolerances${p.edge ? '' : ' (assumed mating pair)'}.`,
        explanation: `"10mm" on a datasheet means 10mm ± tolerance. If the light is +0.1mm and the tube −0.1mm, it jams (or needs force that cracks the lens/potting). Aim for 0.3–0.5mm diametral clearance, e.g. a ${(od + 0.5).toFixed(1)}mm ID housing, and fix the part with a dab of glue or an O-ring.`,
        formula,
        affectedInstanceIds: affected,
        affectedEdgeIds: p.edge ? [p.edge.id] : [],
        glossaryTerms: ['clearance_tolerance'],
        suggestions: sug(),
      });
    } else ok++;
  }

  // Pin pitch on perfboards/breadboards.
  for (const [boardId, board] of ctx.resolved) {
    const isBoard = board.comp.mechanical?.is_perfboard || hasKeyword(board.comp, 'breadboard', 'perfboard', 'protoboard');
    if (!isBoard) continue;
    const pitch = board.comp.mechanical?.pin_pitch_mm ?? 2.54;
    for (const e of edgesOf(ctx, boardId, ['mechanical'])) {
      const partId = otherEnd(e, boardId);
      const part = ck.r(partId);
      const mech = part.comp.mechanical;
      const pp = mech?.pin_pitch_mm;
      const mismatch = mech?.breadboard_friendly === false || (pp !== undefined && Math.abs(pp - pitch) > 0.01);
      if (!mismatch) {
        ok++;
        continue;
      }
      bad++;
      ck.add({
        id: `mech-pitch-${e.id}`,
        severity: 'warning',
        domain: 'mechanical',
        title: `${displayName(part)} doesn't fit the ${pitch}mm grid of ${displayName(board)}`,
        summary: pp !== undefined && Math.abs(pp - pitch) > 0.01 ? `Its pins are on a ${pp}mm pitch.` : 'It is not breadboard/perfboard friendly (SMD, wide body or flying leads).',
        explanation: `Use a breakout/adapter board that converts it to ${pitch}mm headers, or mount it off-board and run wires.`,
        affectedInstanceIds: [boardId, partId],
        affectedEdgeIds: [e.id],
        glossaryTerms: ['pin_pitch'],
      });
    }
  }

  if (ok > 0 && bad === 0) {
    ck.add({
      id: 'mechanical-pass',
      severity: 'pass',
      domain: 'mechanical',
      title: 'Mechanical fit OK',
      summary: 'Housings clear their parts by ≥0.3mm and board pitches match.',
      explanation: 'No interference, zero-clearance fits or pin-pitch mismatches detected.',
      affectedInstanceIds: [],
      glossaryTerms: ['clearance_tolerance'],
    });
  }
}

// ════════════════════════════ 12. software / SDK ════════════════════════════

function checkSoftware(ck: Checker): SdkType[] {
  const parts = [...ck.ctx.resolved.values()].filter((r) => (r.comp.supported_sdks ?? []).some((s) => s !== 'HardwareOnly'));
  if (parts.length === 0) return [];
  const sdkSets = parts.map((r) => new Set<SdkType>(r.comp.supported_sdks.filter((s) => s !== 'HardwareOnly')));
  const all = [...new Set(parts.flatMap((r) => r.comp.supported_sdks))].filter((s) => s !== 'HardwareOnly') as SdkType[];
  const shared = all.filter((s) => sdkSets.every((set) => set.has(s)));
  const target = ck.ctx.project.target_sdk;
  let warned = false;

  if (target && target !== 'HardwareOnly') {
    const lacking = parts.filter((r) => !(r.comp.supported_sdks as SdkType[]).includes(target));
    if (lacking.length > 0) {
      warned = true;
      ck.add({
        id: 'software-target',
        severity: 'warning',
        domain: 'software',
        title: `${lacking.length} part${lacking.length === 1 ? '' : 's'} lack ${target} support`,
        summary: `No official ${target} library for: ${lacking.map((r) => displayName(r)).join(', ')}.`,
        explanation: 'You may need to port a driver, use a community library, or switch SDK. Check each part\'s library ecosystem before buying.',
        affectedInstanceIds: lacking.map((r) => r.node.instanceId),
      });
    }
  }
  if (shared.length === 0 && parts.length > 1) {
    warned = true;
    const counts = all.map((s) => [s, sdkSets.filter((set) => set.has(s)).length] as const).sort((a, b) => b[1] - a[1]);
    const best = counts[0]?.[0];
    const lacking = best ? parts.filter((r) => !(r.comp.supported_sdks as SdkType[]).includes(best)) : parts;
    ck.add({
      id: 'software-no-common-sdk',
      severity: 'warning',
      domain: 'software',
      title: 'No single SDK supports every part',
      summary: best ? `${best} covers the most parts; missing: ${lacking.map((r) => displayName(r)).join(', ')}.` : 'Parts have disjoint SDK support.',
      explanation: 'Mixing SDKs means two firmware stacks. Prefer parts with drivers in the SDK your MCU uses.',
      affectedInstanceIds: lacking.map((r) => r.node.instanceId),
    });
  }
  if (!warned) {
    ck.add({
      id: 'software-pass',
      severity: 'pass',
      domain: 'software',
      title: 'Software stack shared',
      summary: `All ${parts.length} programmable part${parts.length === 1 ? '' : 's'} support ${(target && target !== 'HardwareOnly' ? [target] : shared).join(', ')}.`,
      explanation: 'Every part has a library in a common SDK.',
      affectedInstanceIds: [],
    });
  }
  return shared;
}

