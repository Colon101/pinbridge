/**
 * PinBridge — graph geometry for the benchtop schematic canvas.
 *
 * Pure functions only (no React, no DOM): signal-flow auto-layout, wire-type
 * inference, trace routing and wire-label placement. Everything works in
 * canvas "world" pixels, where a node is a NODE_WIDTH × NODE_HEIGHT box whose
 * `position` is its top-left corner.
 */
import type { BuildEdge, BuildNode, ComponentCategory, ComponentSpec, ConnectionType } from '@/types/schema';

// ---------------------------------------------------------------------------
// Shared constants
// ---------------------------------------------------------------------------

export const NODE_WIDTH = 224;
export const NODE_HEIGHT = 118;

/** Drag snap pitch. */
export const GRID_SNAP = 12;

/** Left edge of the four signal-flow columns: source, conditioning, controller, loads. */
export const COLUMN_X: readonly number[] = [60, 340, 620, 900];
/** Pitch used when a long power chain needs more than four columns. */
export const COLUMN_PITCH = 280;
/** Row pitch leaves a 62px lane between rows for wire labels and detoured traces. */
export const ROW_PITCH = 180;
export const LAYOUT_TOP = 72;

export interface Point {
  x: number;
  y: number;
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export function snapToGrid(value: number, step: number = GRID_SNAP): number {
  return Math.round(value / step) * step;
}

export function columnX(column: number): number {
  const last = COLUMN_X.length - 1;
  return column <= last ? COLUMN_X[Math.max(0, column)] : COLUMN_X[last] + (column - last) * COLUMN_PITCH;
}

// ---------------------------------------------------------------------------
// Connection types
// ---------------------------------------------------------------------------

export const CONNECTION_TYPES: readonly ConnectionType[] = [
  'power',
  'gpio',
  'i2c',
  'spi',
  'uart',
  'pwm',
  'adc',
  'mechanical',
];

export const CONNECTION_LABELS: Record<ConnectionType, string> = {
  power: 'Power',
  gpio: 'GPIO',
  i2c: 'I2C',
  spi: 'SPI',
  uart: 'UART',
  pwm: 'PWM',
  adc: 'ADC',
  mechanical: 'Mechanical',
};

/** Trace colour family: amber = power, teal = pin-level signals, cobalt = buses. */
export type TraceTone = 'amber' | 'teal' | 'cobalt' | 'neutral';

export const CONNECTION_TONE: Record<ConnectionType, TraceTone> = {
  power: 'amber',
  gpio: 'teal',
  pwm: 'teal',
  adc: 'teal',
  i2c: 'cobalt',
  spi: 'cobalt',
  uart: 'cobalt',
  mechanical: 'neutral',
};

type Protocol = 'I2C' | 'SPI' | 'UART' | 'PWM' | 'ADC' | 'GPIO';

function speaks(spec: ComponentSpec, protocol: Protocol): boolean {
  const s = spec.signal;
  if (!s) return false;
  if (s.protocols?.includes(protocol)) return true;
  switch (protocol) {
    case 'I2C':
      return !!s.i2c;
    case 'SPI':
      return !!s.requires_spi || (s.spi_count ?? 0) > 0;
    case 'UART':
      return !!s.requires_uart || (s.uart_count ?? 0) > 0;
    case 'PWM':
      return (s.requires_pwm ?? 0) > 0 || (s.pwm_count ?? 0) > 0;
    case 'ADC':
      return (s.requires_adc ?? 0) > 0 || (s.adc_count ?? 0) > 0;
    case 'GPIO':
      return (s.requires_gpio ?? 0) > 0 || (s.gpio_count ?? 0) > 0;
  }
}

function isSupply(category: ComponentCategory): boolean {
  return category === 'power_source' || category === 'regulator';
}

function isLoadSwitch(spec: ComponentSpec): boolean {
  const role = spec.driver?.role;
  return role === 'mosfet_switch' || role === 'motor_driver' || role === 'relay';
}

/**
 * Best guess for the wire a person means when they link `from` to `to`.
 * Supplies make power wires, housings make mechanical joints, a controller
 * talks to a peripheral over the richest bus both ends share, and anything
 * else a controller touches is a plain GPIO line.
 */
export function inferBestConnectionType(from: ComponentSpec, to: ComponentSpec): ConnectionType {
  const a = from.category;
  const b = to.category;

  if (a === 'mechanical' || b === 'mechanical') return 'mechanical';
  if (isSupply(a) || isSupply(b)) return 'power';

  if (a === 'mcu' && b === 'mcu') {
    if (speaks(from, 'UART') && speaks(to, 'UART')) return 'uart';
    if (speaks(from, 'I2C') && speaks(to, 'I2C')) return 'i2c';
    if (speaks(from, 'SPI') && speaks(to, 'SPI')) return 'spi';
    return 'gpio';
  }

  if (a === 'mcu' || b === 'mcu') {
    const other = a === 'mcu' ? to : from;
    const sig = other.signal;
    if (speaks(other, 'I2C')) return 'i2c';
    if (sig?.requires_spi || sig?.protocols?.includes('SPI')) return 'spi';
    if (sig?.requires_uart || sig?.protocols?.includes('UART')) return 'uart';
    if (other.driver) return 'gpio';
    if ((sig?.requires_pwm ?? 0) > 0) return 'pwm';
    if ((sig?.requires_adc ?? 0) > 0) return 'adc';
    if ((sig?.requires_gpio ?? 0) > 0) return 'gpio';
    if (sig?.protocols?.includes('PWM')) return 'pwm';
    if (sig?.protocols?.includes('ADC')) return 'adc';
    return 'gpio';
  }

  // Peripheral to peripheral: shared buses first (mux or level shifter to sensor).
  if (speaks(from, 'I2C') && speaks(to, 'I2C')) return 'i2c';
  if (speaks(from, 'SPI') && speaks(to, 'SPI')) return 'spi';
  if (speaks(from, 'UART') && speaks(to, 'UART')) return 'uart';
  // A switch feeding its load carries the switched rail.
  if (isLoadSwitch(from) && to.power_in) return 'power';
  if (isLoadSwitch(to) && from.power_in && !from.driver) return 'power';
  if (from.power_out && to.power_in) return 'power';
  if (to.power_out && from.power_in) return 'power';
  return 'gpio';
}

/**
 * Whether `type` is a sensible wire between the two parts. Used to hint likely
 * targets while wiring; implausible links stay allowed so the checker can
 * explain why they fail.
 */
export function isPlausibleConnection(from: ComponentSpec, to: ComponentSpec, type: ConnectionType): boolean {
  switch (type) {
    case 'power':
      return (!!from.power_out || isLoadSwitch(from)) && (!!to.power_in || !!to.driver);
    case 'i2c':
      return speaks(from, 'I2C') && speaks(to, 'I2C');
    case 'spi':
      return speaks(from, 'SPI') && speaks(to, 'SPI');
    case 'uart':
      return speaks(from, 'UART') && speaks(to, 'UART');
    case 'pwm':
      return (
        (speaks(from, 'PWM') || from.category === 'mcu' || to.category === 'mcu') &&
        (speaks(to, 'PWM') || speaks(from, 'PWM') || !!to.driver?.pwm_capable || !!from.driver?.pwm_capable)
      );
    case 'adc':
      return speaks(from, 'ADC') || speaks(to, 'ADC');
    case 'gpio':
      return from.category === 'mcu' || to.category === 'mcu' || speaks(from, 'GPIO') || speaks(to, 'GPIO');
    case 'mechanical':
      return true;
  }
}

// ---------------------------------------------------------------------------
// Auto-layout
// ---------------------------------------------------------------------------

const BASE_COLUMN: Record<ComponentCategory, number> = {
  power_source: 0,
  regulator: 1,
  driver: 1,
  bridge: 1,
  passive: 1,
  mcu: 2,
  sensor: 3,
  display: 3,
  actuator: 3,
  input: 3,
  mechanical: 3,
};

const CONDITIONING = new Set<ComponentCategory>(['regulator', 'driver', 'bridge', 'passive']);
const PERIPHERAL = new Set<ComponentCategory>(['sensor', 'display', 'actuator', 'input', 'mechanical']);

/**
 * Arranges a build left to right in signal-flow order.
 *
 * Columns start from the part category (source, conditioning, controller,
 * loads) and are then pushed right by power-chain depth, so
 * battery → boost → MOSFET → spotlight reads as one straight rail. A switch or
 * bridge that a controller drives shares the controller's column, which keeps
 * the control wire short and vertical instead of doubling back.
 *
 * Rows follow the neighbours already placed to the left (power wires weigh
 * double), so each chain stays on its own horizontal line.
 */
export function computeAutoLayout(
  nodes: BuildNode[],
  edges: BuildEdge[],
  catalogMap: Record<string, ComponentSpec>,
): Record<string, { x: number; y: number }> {
  const result: Record<string, { x: number; y: number }> = {};
  if (!nodes.length) return result;

  const order = new Map<string, number>();
  const category = new Map<string, ComponentCategory>();
  nodes.forEach((n, i) => {
    order.set(n.instanceId, i);
    category.set(n.instanceId, catalogMap[n.componentId]?.category ?? 'passive');
  });
  const live = edges.filter(
    (e) => order.has(e.fromInstanceId) && order.has(e.toInstanceId) && e.fromInstanceId !== e.toInstanceId,
  );

  // ---- Columns: category baseline, then relax along the power chain --------
  const col = new Map<string, number>();
  nodes.forEach((n) => col.set(n.instanceId, BASE_COLUMN[category.get(n.instanceId)!]));
  const maxCol = Math.max(COLUMN_X.length - 1, nodes.length - 1);

  for (let pass = 0; pass < nodes.length + 2; pass++) {
    let changed = false;
    const raise = (id: string, target: number) => {
      const next = Math.min(target, maxCol);
      if (next > col.get(id)!) {
        col.set(id, next);
        changed = true;
      }
    };
    for (const e of live) {
      const a = e.fromInstanceId;
      const b = e.toInstanceId;
      const ca = category.get(a)!;
      const cb = category.get(b)!;
      if (e.type === 'power') {
        if (cb !== 'power_source') raise(b, col.get(a)! + 1);
        continue;
      }
      if (e.type === 'mechanical') continue;
      if ((ca === 'mcu') === (cb === 'mcu')) continue;
      const mcu = ca === 'mcu' ? a : b;
      const other = ca === 'mcu' ? b : a;
      const co = category.get(other)!;
      if (CONDITIONING.has(co)) raise(other, col.get(mcu)!);
      else if (PERIPHERAL.has(co)) raise(other, col.get(mcu)! + 1);
    }
    if (!changed) break;
  }

  // ---- Rows: barycentre of already-placed neighbours ------------------------
  const neighbours = new Map<string, Array<{ id: string; power: boolean }>>();
  nodes.forEach((n) => neighbours.set(n.instanceId, []));
  for (const e of live) {
    const power = e.type === 'power';
    neighbours.get(e.fromInstanceId)!.push({ id: e.toInstanceId, power });
    neighbours.get(e.toInstanceId)!.push({ id: e.fromInstanceId, power });
  }

  const byColumn = new Map<number, string[]>();
  nodes.forEach((n) => {
    const c = col.get(n.instanceId)!;
    const list = byColumn.get(c);
    if (list) list.push(n.instanceId);
    else byColumn.set(c, [n.instanceId]);
  });

  const row = new Map<string, number>();
  const columns = [...byColumn.keys()].sort((p, q) => p - q);

  for (const c of columns) {
    const members = byColumn.get(c)!;
    const anchored: Array<{ id: string; want: number; anchorCol: number }> = [];
    const floating: string[] = [];

    for (const id of members) {
      let sum = 0;
      let weight = 0;
      let anchorCol = -1;
      for (const nb of neighbours.get(id)!) {
        const r = row.get(nb.id);
        if (r === undefined) continue;
        const w = nb.power ? 2 : 1;
        sum += r * w;
        weight += w;
        anchorCol = Math.max(anchorCol, col.get(nb.id)!);
      }
      if (weight > 0) anchored.push({ id, want: Math.round(sum / weight), anchorCol });
      else floating.push(id);
    }

    // Same wanted row: the part fed from the nearest column keeps the straight line.
    anchored.sort(
      (p, q) => p.want - q.want || q.anchorCol - p.anchorCol || order.get(p.id)! - order.get(q.id)!,
    );

    // Parts with no placed neighbour sit directly under a same-column partner
    // (a housing under the light it holds), otherwise at the end of the column.
    const sequence: Array<{ id: string; want: number | null }> = anchored.map((a) => ({ id: a.id, want: a.want }));
    for (const id of floating) {
      const partnerIndex = sequence.findIndex((s) => neighbours.get(id)!.some((nb) => nb.id === s.id));
      if (partnerIndex >= 0) sequence.splice(partnerIndex + 1, 0, { id, want: null });
      else sequence.push({ id, want: null });
    }

    let prevRow = -1;
    let i = 0;
    while (i < sequence.length) {
      const want = sequence[i].want;
      if (want === null) {
        prevRow += 1;
        row.set(sequence[i].id, prevRow);
        i += 1;
        continue;
      }
      // Fan a run of parts that want the same row around that row.
      let j = i;
      while (j + 1 < sequence.length && sequence[j + 1].want === want) j += 1;
      const count = j - i + 1;
      const start = Math.max(prevRow + 1, want - Math.floor((count - 1) / 2), 0);
      for (let k = 0; k < count; k++) row.set(sequence[i + k].id, start + k);
      prevRow = start + count - 1;
      i = j + 1;
    }
  }

  for (const n of nodes) {
    result[n.instanceId] = {
      x: columnX(col.get(n.instanceId)!),
      y: LAYOUT_TOP + (row.get(n.instanceId) ?? 0) * ROW_PITCH,
    };
  }
  return result;
}

// ---------------------------------------------------------------------------
// Trace routing
// ---------------------------------------------------------------------------

export type PortSide = 'left' | 'right' | 'top' | 'bottom';

export interface RoutedEdge {
  id: string;
  /** SVG path data. */
  d: string;
  /** Where the trace leaves the source node. */
  start: Point;
  /** Where the trace (arrow tip) meets the target node. */
  end: Point;
  /** Anchor for the wire label. */
  mid: Point;
  /** Points along the trace, used for hit and overlap tests. */
  samples: Point[];
  fromSide: PortSide;
  toSide: PortSide;
}

/** Gap left at the target end so the arrowhead tip, not the stroke, touches the node. */
export const ARROW_INSET = 5;

const SIDE_NORMAL: Record<PortSide, Point> = {
  left: { x: -1, y: 0 },
  right: { x: 1, y: 0 },
  top: { x: 0, y: -1 },
  bottom: { x: 0, y: 1 },
};

const LANE_CLEARANCE = 26;

export function portPoint(pos: Point, side: PortSide, offset = 0): Point {
  switch (side) {
    case 'left':
      return { x: pos.x, y: pos.y + NODE_HEIGHT / 2 + offset };
    case 'right':
      return { x: pos.x + NODE_WIDTH, y: pos.y + NODE_HEIGHT / 2 + offset };
    case 'top':
      return { x: pos.x + NODE_WIDTH / 2 + offset, y: pos.y };
    case 'bottom':
      return { x: pos.x + NODE_WIDTH / 2 + offset, y: pos.y + NODE_HEIGHT };
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function chooseSides(a: Point, b: Point): [PortSide, PortSide] {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  // Stacked in (roughly) one column: run the wire vertically.
  if (Math.abs(dx) < NODE_WIDTH * 0.6 && Math.abs(dy) >= NODE_HEIGHT * 0.5) {
    return dy >= 0 ? ['bottom', 'top'] : ['top', 'bottom'];
  }
  return dx >= 0 ? ['right', 'left'] : ['left', 'right'];
}

function cubicAt(p0: Point, p1: Point, p2: Point, p3: Point, t: number): Point {
  const u = 1 - t;
  const a = u * u * u;
  const b = 3 * u * u * t;
  const c = 3 * u * t * t;
  const d = t * t * t;
  return { x: a * p0.x + b * p1.x + c * p2.x + d * p3.x, y: a * p0.y + b * p1.y + c * p2.y + d * p3.y };
}

function sampleCubic(p0: Point, p1: Point, p2: Point, p3: Point, steps: number): Point[] {
  const out: Point[] = [];
  for (let i = 0; i <= steps; i++) out.push(cubicAt(p0, p1, p2, p3, i / steps));
  return out;
}

function fmt(p: Point): string {
  return `${Math.round(p.x * 10) / 10} ${Math.round(p.y * 10) / 10}`;
}

function nodeRect(pos: Point, pad = 0): Rect {
  return { x: pos.x - pad, y: pos.y - pad, w: NODE_WIDTH + pad * 2, h: NODE_HEIGHT + pad * 2 };
}

function rectContains(r: Rect, p: Point): boolean {
  return p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h;
}

function rectsIntersect(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
}

/**
 * A cubic from `start` (leaving along `fromSide`) to `tip` (arriving against
 * `toSide`, or free-floating when null). The control arms never reach past the
 * midpoint, so a steep wire between two close columns stays inside the gap
 * instead of bulging over its neighbours. `lane` (0..1, default centre) slides
 * the wire's vertical run sideways so parallel wires in one gap stay apart.
 */
export function cubicBetween(
  start: Point,
  fromSide: PortSide,
  tip: Point,
  toSide: PortSide | null,
  lane = 0.5,
): { d: string; p1: Point; p2: Point } {
  const n1 = SIDE_NORMAL[fromSide];
  const n2 = toSide ? SIDE_NORMAL[toSide] : { x: 0, y: 0 };
  const horizontal = n1.x !== 0;
  const travel = horizontal ? tip.x - start.x : tip.y - start.y;
  const forward = travel * (horizontal ? n1.x : n1.y) > 0;
  const reach = forward
    ? clamp(Math.abs(travel) * 0.5, 20, 120)
    : clamp(Math.hypot(tip.x - start.x, tip.y - start.y) * 0.4, 28, 100);
  const shift = forward ? (lane - 0.5) * Math.min(Math.abs(travel), 240) * Math.sign(travel) : 0;
  const p1 = { x: start.x + n1.x * reach, y: start.y + n1.y * reach };
  const p2 = { x: tip.x + n2.x * reach, y: tip.y + n2.y * reach };
  if (horizontal) {
    p1.x += shift;
    if (toSide) p2.x += shift;
  } else {
    p1.y += shift;
    if (toSide) p2.y += shift;
  }
  return { d: `M${fmt(start)} C${fmt(p1)} ${fmt(p2)} ${fmt(tip)}`, p1, p2 };
}

/**
 * Re-routes a left/right trace through the lane above or below the nodes it
 * would otherwise run behind: curve into the lane, run straight, curve out.
 */
function detour(
  start: Point,
  tip: Point,
  blockers: Rect[],
  obstacles: Rect[],
  laneUse: Map<number, number>,
): { d: string; mid: Point; samples: Point[] } | null {
  const dir = tip.x >= start.x ? 1 : -1;
  const left = Math.min(...blockers.map((r) => r.x)) - 12;
  const right = Math.max(...blockers.map((r) => r.x + r.w)) + 12;
  const top = Math.min(...blockers.map((r) => r.y));
  const bottom = Math.max(...blockers.map((r) => r.y + r.h));
  const x1 = dir > 0 ? left : right;
  const x2 = dir > 0 ? right : left;
  if ((x1 - start.x) * dir < 16 || (tip.x - x2) * dir < 16) return null;

  const lo = Math.min(x1, x2);
  const hi = Math.max(x1, x2);
  const candidates = [top - LANE_CLEARANCE, bottom + LANE_CLEARANCE]
    .map((y) => ({
      y,
      cost: Math.abs(start.y - y) + Math.abs(tip.y - y),
      blocked: obstacles.some((r) => y >= r.y - 6 && y <= r.y + r.h + 6 && r.x < hi && r.x + r.w > lo),
    }))
    .sort((p, q) => Number(p.blocked) - Number(q.blocked) || p.cost - q.cost);

  let laneY = candidates[0].y;
  const below = laneY > top;
  const key = Math.round(laneY);
  const used = laneUse.get(key) ?? 0;
  laneUse.set(key, used + 1);
  laneY += (below ? 1 : -1) * used * 10;

  const k1 = Math.abs(x1 - start.x) * 0.55;
  const k2 = Math.abs(tip.x - x2) * 0.55;
  const a1 = { x: start.x + dir * k1, y: start.y };
  const a2 = { x: x1 - dir * k1, y: laneY };
  const m1 = { x: x1, y: laneY };
  const m2 = { x: x2, y: laneY };
  const b1 = { x: x2 + dir * k2, y: laneY };
  const b2 = { x: tip.x - dir * k2, y: tip.y };

  const lane: Point[] = [];
  const span = Math.abs(x2 - x1);
  const steps = Math.max(2, Math.round(span / 32));
  for (let i = 1; i < steps; i++) lane.push({ x: x1 + ((x2 - x1) * i) / steps, y: laneY });

  return {
    d: `M${fmt(start)} C${fmt(a1)} ${fmt(a2)} ${fmt(m1)} L${fmt(m2)} C${fmt(b1)} ${fmt(b2)} ${fmt(tip)}`,
    mid: { x: (x1 + x2) / 2, y: laneY },
    samples: [...sampleCubic(start, a1, a2, m1, 8), ...lane, ...sampleCubic(m2, b1, b2, tip, 8)],
  };
}

/**
 * Routes every wire as a smooth cubic between the facing sides of its two
 * nodes. Wires sharing a node side are fanned out in the order of their far
 * ends so they never stack, and a wire that would pass behind an unrelated
 * node is detoured through the lane beside it.
 */
export function routeEdges(edges: BuildEdge[], positions: Record<string, Point>): Record<string, RoutedEdge> {
  const live = edges.filter(
    (e) => positions[e.fromInstanceId] && positions[e.toInstanceId] && e.fromInstanceId !== e.toInstanceId,
  );

  // 1. Pick sides and collect which wire ends share a node side.
  const sides = new Map<string, [PortSide, PortSide]>();
  interface Slot {
    edgeId: string;
    end: 'from' | 'to';
    /** Position of the far end along this side, for ordering the fan. */
    sort: number;
    /** How far the wire travels along this side's axis. */
    run: number;
  }
  const buckets = new Map<string, { side: PortSide; slots: Slot[] }>();
  const addSlot = (nodeId: string, side: PortSide, slot: Slot) => {
    const key = `${side}:${nodeId}`;
    const bucket = buckets.get(key);
    if (bucket) bucket.slots.push(slot);
    else buckets.set(key, { side, slots: [slot] });
  };
  for (const e of live) {
    const a = positions[e.fromInstanceId];
    const b = positions[e.toInstanceId];
    const [fromSide, toSide] = chooseSides(a, b);
    sides.set(e.id, [fromSide, toSide]);
    const vertical = fromSide === 'top' || fromSide === 'bottom';
    const run = vertical ? Math.abs(b.x - a.x) : Math.abs(b.y - a.y);
    addSlot(e.fromInstanceId, fromSide, {
      edgeId: e.id,
      end: 'from',
      sort: vertical ? b.x + b.y * 1e-4 : b.y + b.x * 1e-4,
      run,
    });
    addSlot(e.toInstanceId, toSide, {
      edgeId: e.id,
      end: 'to',
      sort: vertical ? a.x + a.y * 1e-4 : a.y + a.x * 1e-4,
      run,
    });
  }

  // 2. Spread the ends along each side, and give each wire leaving a side its
  //    own lane: the wire with the longest sideways run turns first, so a fan
  //    of wires nests instead of crossing.
  const fromOffset = new Map<string, number>();
  const toOffset = new Map<string, number>();
  const lane = new Map<string, number>();
  for (const { side, slots } of buckets.values()) {
    const outgoing = slots.filter((slot) => slot.end === 'from');
    if (outgoing.length > 1) {
      const step = Math.min(0.2, 0.5 / outgoing.length);
      [...outgoing]
        .sort((p, q) => q.run - p.run)
        .forEach((slot, i) => lane.set(slot.edgeId, 0.5 + (i - (outgoing.length - 1) / 2) * step));
    }
    const alongHeight = side === 'left' || side === 'right';
    const span = alongHeight ? NODE_HEIGHT : NODE_WIDTH;
    const gap = slots.length > 1 ? Math.min(alongHeight ? 16 : 24, (span - 40) / (slots.length - 1)) : 0;
    slots.sort((p, q) => p.sort - q.sort);
    slots.forEach((slot, i) => {
      const offset = (i - (slots.length - 1) / 2) * gap;
      (slot.end === 'from' ? fromOffset : toOffset).set(slot.edgeId, offset);
    });
  }

  // 3. Draw.
  const routed: Record<string, RoutedEdge> = {};
  const laneUse = new Map<number, number>();
  for (const e of live) {
    const [fromSide, toSide] = sides.get(e.id)!;
    const start = portPoint(positions[e.fromInstanceId], fromSide, fromOffset.get(e.id) ?? 0);
    const end = portPoint(positions[e.toInstanceId], toSide, toOffset.get(e.id) ?? 0);
    const inset = e.type === 'mechanical' ? 0 : ARROW_INSET;
    const normal = SIDE_NORMAL[toSide];
    const tip = { x: end.x + normal.x * inset, y: end.y + normal.y * inset };

    const curve = cubicBetween(start, fromSide, tip, toSide, lane.get(e.id) ?? 0.5);
    let d = curve.d;
    let samples = sampleCubic(start, curve.p1, curve.p2, tip, 16);
    let mid = cubicAt(start, curve.p1, curve.p2, tip, 0.5);

    if (fromSide === 'left' || fromSide === 'right') {
      const obstacles: Rect[] = [];
      for (const id of Object.keys(positions)) {
        if (id !== e.fromInstanceId && id !== e.toInstanceId) obstacles.push(nodeRect(positions[id]));
      }
      const blockers = obstacles.filter((r) => {
        const padded = { x: r.x - 6, y: r.y - 6, w: r.w + 12, h: r.h + 12 };
        return samples.some((p) => rectContains(padded, p));
      });
      if (blockers.length) {
        const alt = detour(start, tip, blockers, obstacles, laneUse);
        if (alt) {
          d = alt.d;
          samples = alt.samples;
          mid = alt.mid;
        }
      }
    }

    routed[e.id] = { id: e.id, d, start, end, mid, samples, fromSide, toSide };
  }
  return routed;
}

// ---------------------------------------------------------------------------
// Wire label placement
// ---------------------------------------------------------------------------

export interface EdgeLabelSpec {
  id: string;
  /** Estimated size of the full label. */
  w: number;
  h: number;
  /** Estimated width of the collapsed label used when the full one cannot fit nearby. */
  compactW: number;
  /** Higher priority labels (faults) claim the spot nearest their wire first. */
  priority: number;
}

export interface PlacedLabel {
  /** Label centre. */
  x: number;
  y: number;
  /** The label was moved off the wire and needs a leader line back to it. */
  displaced: boolean;
  /** The label had to collapse to its compact form. */
  compact: boolean;
}

const FULL_REACH = 132;
const COMPACT_REACH = 66;
const LABEL_STEP = 6;

/**
 * Finds a spot for each wire label: on the wire midpoint when there is room,
 * otherwise the nearest clear spot straight above or below it (drawn with a
 * leader line), otherwise a compact label on the wire. Labels never cover a
 * node or each other when any clear spot is within reach, and they prefer not
 * to sit on top of other wires.
 */
export function placeEdgeLabels(
  labels: EdgeLabelSpec[],
  routed: Record<string, RoutedEdge>,
  positions: Record<string, Point>,
): Record<string, PlacedLabel> {
  const nodeRects = Object.values(positions).map((p) => nodeRect(p, 6));
  const taken: Rect[] = [];
  const placed: Record<string, PlacedLabel> = {};
  const routes = Object.values(routed);
  const sorted = [...labels].sort((p, q) => q.priority - p.priority || p.id.localeCompare(q.id));

  const search = (route: RoutedEdge, w: number, h: number, reach: number): { rect: Rect; dy: number } | null => {
    let best: { rect: Rect; dy: number; score: number } | null = null;
    for (let step = 0; step * LABEL_STEP <= reach; step++) {
      const distance = step * LABEL_STEP;
      if (best && distance >= best.score) break;
      for (const dy of step === 0 ? [0] : [-distance, distance]) {
        const rect = { x: route.mid.x - w / 2, y: route.mid.y + dy - h / 2, w, h };
        if (nodeRects.some((r) => rectsIntersect(r, rect))) continue;
        if (taken.some((r) => rectsIntersect(r, rect))) continue;
        const crossesWire = routes.some((o) => o.id !== route.id && o.samples.some((p) => rectContains(rect, p)));
        const score = distance + (crossesWire ? 42 : 0);
        if (!best || score < best.score) best = { rect, dy, score };
      }
    }
    return best;
  };

  for (const label of sorted) {
    const route = routed[label.id];
    if (!route) continue;

    let compact = false;
    let hit = search(route, label.w, label.h, FULL_REACH);
    if (!hit) {
      compact = true;
      hit = search(route, label.compactW, label.h, COMPACT_REACH);
    }
    const rect = hit?.rect ?? {
      x: route.mid.x - label.compactW / 2,
      y: route.mid.y - label.h / 2,
      w: label.compactW,
      h: label.h,
    };
    const dy = hit?.dy ?? 0;
    taken.push({ x: rect.x - 6, y: rect.y - 4, w: rect.w + 12, h: rect.h + 8 });
    placed[label.id] = {
      x: route.mid.x,
      y: route.mid.y + dy,
      displaced: Math.abs(dy) > label.h / 2 + 1,
      compact,
    };
  }
  return placed;
}
