/**
 * Shared, pure graph helpers for the PinBridge engine.
 *
 * Everything here is deterministic and side-effect free: the same
 * project + catalog always yields the same resolved graph.
 */
import type {
  BuildEdge,
  BuildNode,
  BuildProject,
  ComponentSpec,
  ConnectionType,
  ConnectorType,
} from '@/types/schema';

export interface ResolvedNode {
  node: BuildNode;
  comp: ComponentSpec;
}

export interface GraphContext {
  project: BuildProject;
  catalog: ComponentSpec[];
  compById: Map<string, ComponentSpec>;
  /** Only nodes whose componentId resolves in the catalog. */
  resolved: Map<string, ResolvedNode>;
  /** Nodes whose componentId is unknown to the catalog. */
  unresolved: BuildNode[];
  /** Edges whose both ends resolve. */
  edges: BuildEdge[];
  outgoing: Map<string, BuildEdge[]>;
  incoming: Map<string, BuildEdge[]>;
}

export const SIGNAL_EDGE_TYPES: ConnectionType[] = ['gpio', 'i2c', 'spi', 'uart', 'pwm'];
export const SWITCH_DRIVER_ROLES = ['mosfet_switch', 'relay', 'motor_driver'] as const;

export function buildContext(project: BuildProject, catalog: ComponentSpec[]): GraphContext {
  const compById = new Map<string, ComponentSpec>();
  for (const c of catalog) if (!compById.has(c.id)) compById.set(c.id, c);

  const resolved = new Map<string, ResolvedNode>();
  const unresolved: BuildNode[] = [];
  for (const node of project.nodes ?? []) {
    const comp = compById.get(node.componentId);
    if (comp) resolved.set(node.instanceId, { node, comp });
    else unresolved.push(node);
  }

  const edges = (project.edges ?? []).filter(
    (e) => resolved.has(e.fromInstanceId) && resolved.has(e.toInstanceId) && e.fromInstanceId !== e.toInstanceId,
  );
  const outgoing = new Map<string, BuildEdge[]>();
  const incoming = new Map<string, BuildEdge[]>();
  for (const id of resolved.keys()) {
    outgoing.set(id, []);
    incoming.set(id, []);
  }
  for (const e of edges) {
    outgoing.get(e.fromInstanceId)!.push(e);
    incoming.get(e.toInstanceId)!.push(e);
  }
  return { project, catalog, compById, resolved, unresolved, edges, outgoing, incoming };
}

/** All edges touching a node (either direction), optionally filtered by type. */
export function edgesOf(ctx: GraphContext, instanceId: string, types?: ConnectionType[]): BuildEdge[] {
  const all = [...(ctx.outgoing.get(instanceId) ?? []), ...(ctx.incoming.get(instanceId) ?? [])];
  return types ? all.filter((e) => types.includes(e.type)) : all;
}

export function otherEnd(edge: BuildEdge, instanceId: string): string {
  return edge.fromInstanceId === instanceId ? edge.toInstanceId : edge.fromInstanceId;
}

export function displayName(r: ResolvedNode | undefined): string {
  if (!r) return 'Unknown part';
  return r.node.label?.trim() || r.comp.short_name || r.comp.name;
}

// ───────────────────────── component classification ─────────────────────────

function haystack(comp: ComponentSpec): string {
  return [comp.id, comp.name, comp.short_name, ...(comp.tags ?? [])].join(' ').toLowerCase();
}

export function hasKeyword(comp: ComponentSpec, ...words: string[]): boolean {
  const h = haystack(comp);
  return words.some((w) => h.includes(w.toLowerCase()));
}

export const isMcu = (c: ComponentSpec): boolean => c.category === 'mcu';

export function isSwitchDriver(c: ComponentSpec): boolean {
  return !!c.driver && (SWITCH_DRIVER_ROLES as readonly string[]).includes(c.driver.role);
}

export const isLevelShifter = (c: ComponentSpec): boolean => c.driver?.role === 'level_shifter';

export const isI2cMux = (c: ComponentSpec): boolean =>
  c.driver?.role === 'i2c_mux' || c.signal?.i2c?.role === 'mux';

export const isResistor = (c: ComponentSpec): boolean =>
  c.category === 'passive' && hasKeyword(c, 'resistor');

export const isFlybackDiode = (c: ComponentSpec): boolean =>
  c.category === 'passive' && hasKeyword(c, 'flyback', 'diode', '1n400', '1n58');

/** Pure connector adapters: a bridge part with no electrical behaviour of its own. */
export const isConnectorAdapter = (c: ComponentSpec): boolean =>
  c.category === 'bridge' && !c.power_in && !c.power_out && !c.driver;

/**
 * Parts that pass the upstream rail straight through to their load
 * (MOSFET / relay / motor-driver load switches, load-switch ICs, series resistors, adapters).
 */
export function isPassThrough(c: ComponentSpec): boolean {
  return isSwitchDriver(c) || c.power_out?.topology === 'switch' || isResistor(c) || isConnectorAdapter(c);
}

export function isPowerSource(c: ComponentSpec): boolean {
  const t = c.power_out?.topology;
  return c.category === 'power_source' || t === 'battery' || t === 'wall' || t === 'usb';
}

export function isSwitchingRegulator(c: ComponentSpec): boolean {
  const t = c.power_out?.topology;
  if (t === 'boost' || t === 'buck' || t === 'buck_boost') return true;
  if (t) return false;
  return c.category === 'regulator' && !!c.power_out && c.power_out.efficiency_pct !== undefined;
}

export function isLinearRegulator(c: ComponentSpec): boolean {
  const t = c.power_out?.topology;
  if (t === 'ldo' || t === 'onboard_reg') return true;
  if (t) return false;
  return c.category === 'regulator' && !!c.power_out && c.power_out.efficiency_pct === undefined;
}

export const isRegulator = (c: ComponentSpec): boolean =>
  !isPassThrough(c) && (isSwitchingRegulator(c) || (isLinearRegulator(c) && !isMcu(c)));

/** Loads whose GPIO link is a data line (servo signal, NeoPixel data, bus) rather than the load's power. */
export function isDataDrivenLoad(c: ComponentSpec): boolean {
  const protos = c.signal?.protocols ?? [];
  if (protos.some((p) => p === 'NeoPixel' || p === 'I2C' || p === 'SPI' || p === 'UART' || p === 'OneWire')) return true;
  if (c.signal?.i2c) return true;
  if (c.power_in?.connector === 'servo_3pin') return true;
  return hasKeyword(c, 'servo', 'neopixel', 'ws2812', 'ws2811', 'sk6812');
}

export function logicLevel(c: ComponentSpec): number | undefined {
  return c.signal?.logic_level_v;
}

/** Normalises '0x3c', '3C', 60 → '0x3C'. Returns the raw string if unparsable. */
export function normalizeI2cAddress(addr: string | undefined | null): string | undefined {
  if (addr === undefined || addr === null) return undefined;
  const s = String(addr).trim();
  if (!s) return undefined;
  const n = /^0x/i.test(s) ? parseInt(s.slice(2), 16) : /^[0-9a-f]+$/i.test(s) ? parseInt(s, 16) : NaN;
  if (Number.isNaN(n)) return s;
  return `0x${n.toString(16).toUpperCase().padStart(2, '0')}`;
}

// ───────────────────────── formatting ─────────────────────────

export function fmt(n: number, digits = 1): string {
  if (!Number.isFinite(n)) return '∞';
  return n.toFixed(digits);
}

export function round(n: number, digits = 1): number {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

export const EPS_V = 0.05;

/** Voltage tolerance for a rating: 50mV or 2% of the rating, whichever is larger. */
export function vTol(ratingV: number): number {
  return Math.max(EPS_V, Math.abs(ratingV) * 0.02);
}

/**
 * The connector a battery actually plugs into. Dev boards list USB-C as their
 * main power input but also carry a JST-PH LiPo socket (flagged via
 * accepts_raw_battery + a jst_ph / lipo_charger tag).
 */
export function batteryInputConnector(c: ComponentSpec): ConnectorType | undefined {
  const pin = c.power_in;
  if (!pin) return undefined;
  if (pin.connector === 'jst_ph_2pin' || pin.connector === 'jst_ph_2pin_reversed') return pin.connector;
  if (pin.accepts_raw_battery && hasKeyword(c, 'jst_ph', 'jst-ph', 'jst ph', 'lipo_charger', 'lipo charger', 'lipo-charger')) return 'jst_ph_2pin';
  return pin.connector;
}
