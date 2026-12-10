/**
 * 1-click graph mutations for BridgeSuggestions. Pure: returns a new project,
 * never mutates the input.
 *
 * Supported actions:
 * - insert_between      — splice a bridge part into an edge (regulator, load switch,
 *                          level shifter, I2C mux, adapter). Load switches re-route
 *                          the load's existing supply through the switch.
 * - insert_between + targetInstanceId and no from/to — SWAP: replace that node's
 *                          part, keeping its wiring (e.g. IRF520 → logic-level MOSFET,
 *                          10mm tube → 10.5mm tube, reversed LiPo → standard LiPo).
 * - configure_address   — set node.configured_i2c_address.
 * - add_parallel        — add a flyback diode across a load.
 * - add_series_resistor — splice a resistor (with computed Ω as label) into an edge.
 */
import type { BridgeSuggestion, BuildEdge, BuildNode, BuildProject, ComponentSpec, ConnectionType } from '@/types/schema';
import { isI2cMux, isMcu, isPassThrough, isPowerSource, isRegulator, isSwitchDriver } from './graphUtils';

export function isSwapSuggestion(s: BridgeSuggestion): boolean {
  return s.actionType === 'insert_between' && !!s.targetInstanceId && !s.fromInstanceId && !s.toInstanceId;
}

function uniqueId(prefix: string, taken: Set<string>): string {
  const base = prefix.replace(/[^a-zA-Z0-9_-]+/g, '-');
  let n = 1;
  while (taken.has(`${base}-${n}`)) n++;
  const id = `${base}-${n}`;
  taken.add(id);
  return id;
}

function midpoint(a?: BuildNode, b?: BuildNode): { x: number; y: number } | undefined {
  const pa = a?.position;
  const pb = b?.position;
  if (pa && pb) return { x: Math.round((pa.x + pb.x) / 2), y: Math.round((pa.y + pb.y) / 2) };
  if (pa) return { x: pa.x + 160, y: pa.y };
  if (pb) return { x: pb.x - 160, y: pb.y };
  return undefined;
}

class Draft {
  nodes: BuildNode[];
  edges: BuildEdge[];
  nodeIds: Set<string>;
  edgeIds: Set<string>;
  constructor(p: BuildProject) {
    this.nodes = p.nodes.map((n) => ({ ...n, position: n.position ? { ...n.position } : undefined }));
    this.edges = p.edges.map((e) => ({ ...e }));
    this.nodeIds = new Set(this.nodes.map((n) => n.instanceId));
    this.edgeIds = new Set(this.edges.map((e) => e.id));
  }
  node(id?: string) {
    return id ? this.nodes.find((n) => n.instanceId === id) : undefined;
  }
  addNode(componentId: string, near: [BuildNode | undefined, BuildNode | undefined], extra: Partial<BuildNode> = {}): BuildNode {
    const node: BuildNode = { instanceId: uniqueId(componentId, this.nodeIds), componentId, ...extra };
    const pos = midpoint(near[0], near[1]);
    if (pos) {
      // nudge if another node sits exactly here
      while (this.nodes.some((n) => n.position && n.position.x === pos.x && n.position.y === pos.y)) pos.y += 60;
      node.position = pos;
    }
    this.nodes.push(node);
    return node;
  }
  connect(from: string, to: string, type: ConnectionType, label?: string): void {
    if (from === to) return;
    if (this.edges.some((e) => e.fromInstanceId === from && e.toInstanceId === to && e.type === type)) return;
    this.edges.push({ id: uniqueId(`e-${type}`, this.edgeIds), fromInstanceId: from, toInstanceId: to, type, ...(label ? { label } : {}) });
  }
  removeEdge(id?: string): void {
    if (!id) return;
    this.edges = this.edges.filter((e) => e.id !== id);
  }
}

export function applyBridgeSuggestion(project: BuildProject, suggestion: BridgeSuggestion, catalog: ComponentSpec[]): BuildProject {
  const comps = new Map(catalog.map((c) => [c.id, c] as const));
  const d = new Draft(project);
  const bridge = comps.get(suggestion.bridgeComponentId);
  const compOf = (n?: BuildNode) => (n ? comps.get(n.componentId) : undefined);

  const finish = (): BuildProject => ({ ...project, nodes: d.nodes, edges: d.edges });

  // ── configure_address ──
  if (suggestion.actionType === 'configure_address') {
    const n = d.node(suggestion.targetInstanceId);
    if (n && suggestion.configured_i2c_address) n.configured_i2c_address = suggestion.configured_i2c_address;
    return finish();
  }

  if (!bridge) return project;

  // ── swap ──
  if (isSwapSuggestion(suggestion)) {
    const n = d.node(suggestion.targetInstanceId);
    if (!n) return project;
    n.componentId = bridge.id;
    delete n.label;
    delete n.configured_i2c_address;
    if (suggestion.configured_v_out !== undefined) n.configured_v_out = suggestion.configured_v_out;
    else delete n.configured_v_out;
    return finish();
  }

  const edge = suggestion.targetEdgeId ? d.edges.find((e) => e.id === suggestion.targetEdgeId) : undefined;
  const fromId = suggestion.fromInstanceId ?? edge?.fromInstanceId;
  const toId = suggestion.toInstanceId ?? edge?.toInstanceId;
  const A = d.node(fromId);
  const B = d.node(toId);

  // ── add_parallel (flyback diode across a load) ──
  if (suggestion.actionType === 'add_parallel') {
    const load = d.node(suggestion.targetInstanceId) ?? B;
    if (!load) return project;
    const diode = d.addNode(bridge.id, [load, A], { label: 'Flyback diode' });
    d.connect(load.instanceId, diode.instanceId, 'power', 'Flyback diode across load (cathode → +V)');
    return finish();
  }

  // ── add_series_resistor ──
  if (suggestion.actionType === 'add_series_resistor') {
    if (!A || !B) return project;
    const type: ConnectionType = edge?.type ?? 'power';
    const label = suggestion.calculatedResistorOhms ? `${suggestion.calculatedResistorOhms}Ω` : undefined;
    const res = d.addNode(bridge.id, [A, B], label ? { label: `${label} resistor` } : {});
    d.removeEdge(edge?.id);
    d.connect(A.instanceId, res.instanceId, type, label);
    d.connect(res.instanceId, B.instanceId, type, label);
    return finish();
  }

  // ── insert_between ──
  if (!A || !B) return project;
  const type: ConnectionType = edge?.type ?? (bridge.power_out || isSwitchDriver(bridge) ? 'power' : 'gpio');

  // I2C multiplexer: reuse an existing mux on this controller if present.
  if (isI2cMux(bridge)) {
    let mux = d.edges
      .filter((e) => e.type === 'i2c' && (e.fromInstanceId === A.instanceId || e.toInstanceId === A.instanceId))
      .map((e) => d.node(e.fromInstanceId === A.instanceId ? e.toInstanceId : e.fromInstanceId))
      .find((n) => n && compOf(n) && isI2cMux(compOf(n)!));
    if (!mux) {
      mux = d.addNode(bridge.id, [A, B]);
      d.connect(A.instanceId, mux.instanceId, 'i2c');
    }
    const busEdge = edge ?? d.edges.find((e) => e.type === 'i2c' && (e.toInstanceId === B.instanceId || e.fromInstanceId === B.instanceId));
    d.removeEdge(busEdge?.id);
    d.connect(mux.instanceId, B.instanceId, 'i2c', 'mux channel');
    return finish();
  }

  // Load switch driven from an MCU pin.
  const aComp = compOf(A);
  if (isSwitchDriver(bridge) && aComp && isMcu(aComp) && type !== 'power') {
    const sw = d.addNode(bridge.id, [A, B]);
    d.removeEdge(edge?.id);
    d.connect(A.instanceId, sw.instanceId, type === 'pwm' ? 'pwm' : 'gpio');
    // Re-route the load's existing supply through the switch.
    const feeds = d.edges.filter((e) => e.type === 'power' && e.toInstanceId === B.instanceId && e.fromInstanceId !== sw.instanceId);
    for (const f of feeds) {
      d.removeEdge(f.id);
      d.connect(f.fromInstanceId, sw.instanceId, 'power');
    }
    if (feeds.length === 0) {
      const supply = pickSupplyFor(d, comps, compOf(B), [A.instanceId, B.instanceId, sw.instanceId]);
      if (supply) d.connect(supply, sw.instanceId, 'power');
    }
    d.connect(sw.instanceId, B.instanceId, 'power', 'switched load');
    return finish();
  }

  // Generic splice: regulator / level shifter / adapter / driver on a power edge.
  const node = d.addNode(bridge.id, [A, B], suggestion.configured_v_out !== undefined ? { configured_v_out: suggestion.configured_v_out } : {});
  d.removeEdge(edge?.id);
  d.connect(A.instanceId, node.instanceId, type);
  d.connect(node.instanceId, B.instanceId, type);
  return finish();
}

/** Find a rail in the project that can feed a switched load: a regulator or source whose output sits in the load's input window. */
function pickSupplyFor(d: Draft, comps: Map<string, ComponentSpec>, load: ComponentSpec | undefined, exclude: string[]): string | undefined {
  const pin = load?.power_in;
  let best: { id: string; score: number } | undefined;
  for (const n of d.nodes) {
    if (exclude.includes(n.instanceId)) continue;
    const c = comps.get(n.componentId);
    if (!c?.power_out || isPassThrough(c) || isMcu(c)) continue;
    if (!isPowerSource(c) && !isRegulator(c)) continue;
    const v = n.configured_v_out ?? c.power_out.nominal_v;
    let score = 0;
    if (pin) {
      if (v >= pin.min_v - 0.05 && v <= pin.max_v + 0.05) score += 100;
      score -= Math.abs(v - pin.nominal_v);
    }
    if (isRegulator(c)) score += 5;
    if (!best || score > best.score) best = { id: n.instanceId, score };
  }
  return best?.id;
}

/** Apply several suggestions in order (each against the result of the previous). */
export function applyBridgeSuggestions(project: BuildProject, suggestions: BridgeSuggestion[], catalog: ComponentSpec[]): BuildProject {
  return suggestions.reduce((p, s) => applyBridgeSuggestion(p, s, catalog), project);
}
