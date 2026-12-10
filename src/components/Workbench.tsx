'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import clsx from 'clsx';
import { CircleCheck, OctagonX, X } from 'lucide-react';
import type {
  BridgeSuggestion,
  BuildEdge,
  BuildNode,
  BuildProject,
  CompatibilityFilterResult,
  ComponentSpec,
  ConnectionType,
  ValidationReport,
} from '@/types/schema';
import { ALL_CATALOG_PARTS } from '@/data/catalog';
import { PRESET_PROJECTS } from '@/data/presets';
import { applyBridgeSuggestion, evaluateCatalogCompatibility, validateBuild } from '@/engine';
import { computeAutoLayout } from '@/lib/graphLayout';
import { buildShareUrl, decodeBuildFromHash, type DecodedBuild } from '@/lib/shareState';
import { TopBar } from './TopBar';
import { QuickLinkModal, remapPreviewSuggestion, type QuickLinkEndpoint, type QuickLinkRequest } from './QuickLinkModal';
import { PartPickerSidebar } from './PartPickerSidebar';
import { SystemGraphCanvas } from './SystemGraphCanvas';
import { CompatibilityPanel } from './CompatibilityPanel';
import { ImportPartModal } from './ImportPartModal';
import { ComponentSpecDrawer } from './ComponentSpecDrawer';
import { GlossaryModal } from './GlossaryModal';
import { ExportModal } from './ExportModal';
import type { NodeConfigPatch } from './NodeConfiguratorPopover';

// ---------------------------------------------------------------------------
// Constants & pure helpers
// ---------------------------------------------------------------------------

const CUSTOM_PARTS_KEY = 'pinbridge_custom_parts_v1';
/** Parts pulled from /api/catalog (Parametrek, LCSC…) that the person added or inspected. */
const FETCHED_PARTS_KEY = 'pinbridge_fetched_parts_v1';
/** Cap on remembered remote parts; parts placed in the build are always kept. */
const FETCHED_PARTS_LIMIT = 200;
const ACTIVE_PROJECT_KEY = 'pinbridge_active_project_v1';
const UNDO_LIMIT = 25;
/** Repeated moves of the same node inside this window collapse into one undo step. */
const COALESCE_MS = 1500;

/** Footprint used for overlap checks; matches the canvas node size with breathing room. */
const BOX_W = 224;
const BOX_H = 118;
const GAP_X = 40;
const GAP_Y = 36;

type MobileView = 'parts' | 'graph' | 'checks';
type Pos = { x: number; y: number };

interface ToastItem {
  id: number;
  message: string;
  tone: 'success' | 'error' | 'info';
}

let idCounter = 0;
function uid(prefix: string) {
  idCounter += 1;
  return `${prefix}-${Date.now().toString(36)}-${idCounter.toString(36)}${Math.random().toString(36).slice(2, 5)}`;
}

function cloneProject(p: BuildProject): BuildProject {
  return {
    ...p,
    nodes: p.nodes.map((n) => ({ ...n, position: n.position ? { ...n.position } : undefined })),
    edges: p.edges.map((e) => ({ ...e })),
  };
}

function safeLayout(project: BuildProject, catalogMap: Record<string, ComponentSpec>): Record<string, Pos> {
  try {
    return computeAutoLayout(project.nodes, project.edges, catalogMap);
  } catch {
    // Fallback grid so the canvas is never empty-handed.
    const out: Record<string, Pos> = {};
    project.nodes.forEach((n, i) => {
      out[n.instanceId] = { x: 60 + (i % 4) * (BOX_W + 56), y: 60 + Math.floor(i / 4) * (BOX_H + 56) };
    });
    return out;
  }
}

/** Fills in positions for any node that lacks one. */
function withLayout(project: BuildProject, catalogMap: Record<string, ComponentSpec>): BuildProject {
  if (project.nodes.every((n) => n.position)) return project;
  const layout = safeLayout(project, catalogMap);
  return {
    ...project,
    nodes: project.nodes.map((n) => (n.position ? n : { ...n, position: layout[n.instanceId] ?? { x: 60, y: 60 } })),
  };
}

function overlaps(a: Pos, b: Pos) {
  return Math.abs(a.x - b.x) < BOX_W + GAP_X / 2 && Math.abs(a.y - b.y) < BOX_H + GAP_Y / 2;
}

/** Nudges `start` down (then right) until it clears every placed node. */
function findFreeSpot(start: Pos, nodes: BuildNode[], ignoreId?: string): Pos {
  const placed = nodes.filter((n) => n.position && n.instanceId !== ignoreId).map((n) => n.position!);
  for (let col = 0; col < 6; col++) {
    for (let row = 0; row < 14; row++) {
      // Alternate below/above the target so a bridge hugs its wire.
      const dy = row === 0 ? 0 : Math.ceil(row / 2) * (BOX_H + GAP_Y) * (row % 2 === 1 ? 1 : -1);
      const p = { x: Math.round(start.x + col * (BOX_W + GAP_X)), y: Math.round(start.y + dy) };
      if (p.y < 20) continue;
      if (!placed.some((q) => overlaps(p, q))) return p;
    }
  }
  return { x: start.x, y: start.y + placed.length * 24 };
}

/** Picks a tidy, non-overlapping slot for a new part in its signal-flow column. */
function placeNewNode(
  project: BuildProject,
  node: BuildNode,
  catalogMap: Record<string, ComponentSpec>,
): Pos {
  const layout = safeLayout({ ...project, nodes: [...project.nodes, node] }, catalogMap);
  const column = layout[node.instanceId] ?? { x: 60, y: 60 };
  const sameColumn = project.nodes.filter((n) => n.position && Math.abs(n.position.x - column.x) < BOX_W / 2);
  const top = sameColumn.length ? Math.min(...sameColumn.map((n) => n.position!.y)) : 60;
  return findFreeSpot({ x: column.x, y: Math.max(40, top) }, project.nodes);
}

/** After a bridge insert, settle each new node between the parts it bridges without overlapping. */
function tidyInsertedNodes(before: BuildProject, after: BuildProject, suggestion: BridgeSuggestion): BuildProject {
  const prevIds = new Set(before.nodes.map((n) => n.instanceId));
  const added = after.nodes.filter((n) => !prevIds.has(n.instanceId));
  if (!added.length) return after;

  const posOf = (id?: string) => (id ? before.nodes.find((n) => n.instanceId === id)?.position : undefined);
  const edge = suggestion.targetEdgeId ? before.edges.find((e) => e.id === suggestion.targetEdgeId) : undefined;
  const a = posOf(suggestion.fromInstanceId ?? edge?.fromInstanceId);
  const b = posOf(suggestion.toInstanceId ?? edge?.toInstanceId ?? suggestion.targetInstanceId);

  let anchor: Pos;
  if (a && b) {
    anchor = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    // If the endpoints sit in the same column, park the bridge beside them.
    if (Math.abs(a.x - b.x) < BOX_W) anchor = { x: Math.max(a.x, b.x) + BOX_W + GAP_X, y: anchor.y };
  } else {
    const ref = a ?? b;
    anchor = ref ? { x: ref.x + BOX_W + GAP_X, y: ref.y + BOX_H / 2 } : { x: 340, y: 60 };
  }

  const nodes = after.nodes.map((n) => ({ ...n }));
  added.forEach((addedNode, i) => {
    const target = nodes.find((n) => n.instanceId === addedNode.instanceId)!;
    const start = { x: anchor.x, y: anchor.y + i * (BOX_H + GAP_Y) };
    target.position = findFreeSpot(start, nodes, target.instanceId);
  });
  return { ...after, nodes };
}

const samePos = (a?: Pos, b?: Pos) => !!a && !!b && Math.abs(a.x - b.x) < 1 && Math.abs(a.y - b.y) < 1;

/**
 * True while nobody has hand-arranged the canvas: every part still sits where
 * its preset or the auto-layout put it. Fixes may then re-flow the whole build.
 */
function isPristineLayout(project: BuildProject, catalogMap: Record<string, ComponentSpec>): boolean {
  if (!project.nodes.length) return true;
  const preset = PRESET_PROJECTS.find((p) => p.id === project.id);
  if (
    preset &&
    project.nodes.every((n) => samePos(n.position, preset.nodes.find((q) => q.instanceId === n.instanceId)?.position))
  ) {
    return true;
  }
  const auto = safeLayout(project, catalogMap);
  return project.nodes.every((n) => samePos(n.position, auto[n.instanceId]));
}

/**
 * Positions the parts a fix inserted. An untouched layout is re-flowed by
 * signal flow so the new bridge lands in line with its rail; a hand-arranged
 * one is left alone and the bridge is tucked between the parts it joins.
 */
function settleInsertedNodes(
  before: BuildProject,
  after: BuildProject,
  suggestion: BridgeSuggestion,
  catalogMap: Record<string, ComponentSpec>,
  /** The layout the person last saw; defaults to `before`. */
  basis: BuildProject = before,
): { project: BuildProject; reflowed: boolean } {
  const grew = after.nodes.some((n) => !before.nodes.some((o) => o.instanceId === n.instanceId));
  if (grew && isPristineLayout(basis, catalogMap)) {
    const layout = safeLayout(after, catalogMap);
    return {
      project: { ...after, nodes: after.nodes.map((n) => ({ ...n, position: layout[n.instanceId] ?? n.position })) },
      reflowed: true,
    };
  }
  return { project: withLayout(tidyInsertedNodes(before, after, suggestion), catalogMap), reflowed: false };
}

/** Remote-catalog parts embedded in a share link go back to the fetched cache, not the user's imports. */
function isRemoteCatalogPart(p: ComponentSpec): boolean {
  return p.source_badge === 'LCSC' || p.source_badge === 'Parametrek';
}

function isComponentSpec(p: unknown): p is ComponentSpec {
  return !!p && typeof p === 'object' && typeof (p as ComponentSpec).id === 'string' && !!(p as ComponentSpec).mechanical;
}

function readStoredParts(key: string): ComponentSpec[] {
  try {
    const raw = localStorage.getItem(key);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter(isComponentSpec) : [];
  } catch {
    return [];
  }
}

/** Shared custom parts override same-id local ones; everything else is kept. */
function mergeCustomParts(local: ComponentSpec[], shared: ComponentSpec[]): ComponentSpec[] {
  if (!shared.length) return local;
  const ids = new Set(shared.map((p) => p.id));
  return [...shared, ...local.filter((p) => !ids.has(p.id))];
}

/** Drops the `#b=…` fragment so a reload restores the (possibly edited) build from localStorage. */
function clearShareHash() {
  try {
    const { pathname, search } = window.location;
    window.history.replaceState(window.history.state, '', pathname + search);
  } catch {
    /* sandboxed history — harmless to leave the hash */
  }
}

function isBuildProject(v: unknown): v is BuildProject {
  if (!v || typeof v !== 'object') return false;
  const p = v as Partial<BuildProject>;
  return typeof p.id === 'string' && typeof p.name === 'string' && Array.isArray(p.nodes) && Array.isArray(p.edges);
}

/** Drops nodes whose part no longer exists (and their wires) so the engine never sees dangling IDs. */
function pruneUnknown(project: BuildProject, catalogMap: Record<string, ComponentSpec>): BuildProject {
  const nodes = project.nodes.filter((n) => catalogMap[n.componentId]);
  if (nodes.length === project.nodes.length) return project;
  const ids = new Set(nodes.map((n) => n.instanceId));
  return { ...project, nodes, edges: project.edges.filter((e) => ids.has(e.fromInstanceId) && ids.has(e.toInstanceId)) };
}

function emptyReport(): ValidationReport {
  return {
    status: 'pass',
    errorCount: 0,
    warningCount: 0,
    infoCount: 0,
    passCount: 0,
    issues: [],
    powerMetrics: [],
    totalSystemDrawNominalMa: 0,
    totalSystemDrawWorstCaseMa: 0,
    totalCostUsd: 0,
    totalWeightG: 0,
    pinBudgets: [],
    sharedSdks: [],
  };
}

function partName(c?: ComponentSpec) {
  return c ? c.name : 'part';
}

const CONNECTION_LABEL: Record<ConnectionType, string> = {
  power: 'power',
  gpio: 'GPIO',
  i2c: 'I2C',
  spi: 'SPI',
  uart: 'UART',
  pwm: 'PWM',
  adc: 'ADC',
  mechanical: 'mechanical',
};

function fixToast(s: BridgeSuggestion) {
  switch (s.actionType) {
    case 'configure_address':
      return `Moved ${s.bridgeName} to address ${s.configured_i2c_address ?? 'a free slot'}`;
    case 'add_series_resistor':
      return `Added ${s.calculatedResistorOhms ? `${s.calculatedResistorOhms}Ω ` : ''}${s.bridgeName} in series`;
    case 'add_parallel':
      return `Added ${s.bridgeName} across the load`;
    default:
      return `Inserted ${s.bridgeName} and rewired the link`;
  }
}

// ---------------------------------------------------------------------------
// Workbench
// ---------------------------------------------------------------------------

interface HistoryState {
  project: BuildProject;
  past: BuildProject[];
}

const BASE_CATALOG_MAP: Record<string, ComponentSpec> = Object.fromEntries(ALL_CATALOG_PARTS.map((c) => [c.id, c]));

function initialProject(): BuildProject {
  const first = PRESET_PROJECTS[0];
  const base: BuildProject = first ? cloneProject(first) : { id: 'blank', name: 'Untitled build', nodes: [], edges: [] };
  return withLayout(pruneUnknown(base, BASE_CATALOG_MAP), BASE_CATALOG_MAP);
}

export function Workbench() {
  // ---- Catalog -----------------------------------------------------------
  const [customParts, setCustomParts] = useState<ComponentSpec[]>([]);
  // Parts from the 10k-part server catalog / live LCSC the person added or inspected.
  const [fetchedParts, setFetchedParts] = useState<ComponentSpec[]>([]);
  // Priority: user imports > curated base catalog > fetched remote parts. Bridge finding and
  // validation see every curated bridge plus anything the person brought in.
  const fullCatalog = useMemo(() => {
    const seen = new Set<string>();
    const out: ComponentSpec[] = [];
    for (const list of [customParts, ALL_CATALOG_PARTS, fetchedParts]) {
      for (const c of list) {
        if (seen.has(c.id)) continue;
        seen.add(c.id);
        out.push(c);
      }
    }
    return out;
  }, [customParts, fetchedParts]);
  const catalogMap = useMemo<Record<string, ComponentSpec>>(
    () => Object.fromEntries(fullCatalog.map((c) => [c.id, c])),
    [fullCatalog],
  );

  // ---- Project + undo history -----------------------------------------
  const [history, setHistory] = useState<HistoryState>(() => ({ project: initialProject(), past: [] }));
  const project = history.project;
  const coalesceRef = useRef<{ key: string | null; at: number }>({ key: null, at: 0 });

  /**
   * Applies `update` to the current project and records an undo snapshot.
   * Pass `coalesceKey` for high-frequency edits (node drags) so one gesture is one undo step.
   */
  const commit = useCallback((update: (p: BuildProject) => BuildProject, coalesceKey?: string) => {
    const now = Date.now();
    const last = coalesceRef.current;
    const coalesce = !!coalesceKey && last.key === coalesceKey && now - last.at < COALESCE_MS;
    coalesceRef.current = { key: coalesceKey ?? null, at: now };
    setHistory((h) => {
      const next = update(h.project);
      if (next === h.project) return h;
      return {
        project: next,
        past: coalesce ? h.past : [...h.past, h.project].slice(-UNDO_LIMIT),
      };
    });
  }, []);

  const canUndo = history.past.length > 0;

  // ---- Selection & UI state --------------------------------------------
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null);
  const [highlightedNodeIds, setHighlightedNodeIds] = useState<string[]>([]);
  const [mobileView, setMobileView] = useState<MobileView>('graph');
  const [inspected, setInspected] = useState<ComponentSpec | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [glossary, setGlossary] = useState<{ open: boolean; term?: string }>({ open: false });
  const [quickLink, setQuickLink] = useState<{ open: boolean; session: number; fromId: string | null }>({
    open: false,
    session: 0,
    fromId: null,
  });

  // Bumped whenever a fix re-flows the layout so the canvas re-fits the build.
  const [fitSignal, setFitSignal] = useState(0);

  // ---- Toasts ------------------------------------------------------------
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const toastTimers = useRef(new Map<number, ReturnType<typeof setTimeout>>());
  const dismissToast = useCallback((id: number) => {
    setToasts((t) => t.filter((x) => x.id !== id));
    const timer = toastTimers.current.get(id);
    if (timer) clearTimeout(timer);
    toastTimers.current.delete(id);
  }, []);
  const toast = useCallback(
    (message: string, tone: ToastItem['tone'] = 'success') => {
      const id = ++idCounter;
      setToasts((t) => [...t.slice(-1), { id, message, tone }]);
      toastTimers.current.set(
        id,
        setTimeout(() => dismissToast(id), tone === 'error' ? 7000 : 4500),
      );
    },
    [dismissToast],
  );
  useEffect(() => {
    const timers = toastTimers.current;
    return () => timers.forEach((t) => clearTimeout(t));
  }, []);

  // ---- Persistence -------------------------------------------------------
  const [hydrated, setHydrated] = useState(false);
  // Guards the one-time restore: StrictMode re-runs mount effects, and the share hash is consumed on first run.
  const restoredRef = useRef(false);
  useEffect(() => {
    // Restore after mount so server and first client render agree.
    if (restoredRef.current) return;
    restoredRef.current = true;
    // Corrupt or unavailable storage simply starts with the stock catalog.
    let restoredParts = readStoredParts(CUSTOM_PARTS_KEY);
    let restoredFetched = readStoredParts(FETCHED_PARTS_KEY);
    // A share link in the URL wins over whatever this browser had open.
    const shared = typeof window !== 'undefined' ? decodeBuildFromHash(window.location.hash) : null;
    if (shared) {
      restoredParts = mergeCustomParts(restoredParts, shared.customParts.filter((p) => !isRemoteCatalogPart(p)));
      restoredFetched = mergeCustomParts(restoredFetched, shared.customParts.filter(isRemoteCatalogPart));
    }
    if (restoredParts.length) setCustomParts(restoredParts);
    if (restoredFetched.length) setFetchedParts(restoredFetched);
    const map = {
      ...Object.fromEntries(restoredFetched.map((c) => [c.id, c])),
      ...BASE_CATALOG_MAP,
      ...Object.fromEntries(restoredParts.map((c) => [c.id, c])),
    };

    if (shared) {
      setHistory({ project: withLayout(pruneUnknown(shared.project, map), map), past: [] });
      clearShareHash();
      toast('Loaded shared build', 'info');
    } else {
      try {
        const raw = localStorage.getItem(ACTIVE_PROJECT_KEY);
        const parsed: unknown = raw ? JSON.parse(raw) : null;
        if (isBuildProject(parsed)) {
          setHistory({ project: withLayout(pruneUnknown(parsed, map), map), past: [] });
        }
      } catch {
        /* ignore — keep the default preset */
      }
    }
    setHydrated(true);
  }, [toast]);

  useEffect(() => {
    if (!hydrated) return;
    try {
      localStorage.setItem(ACTIVE_PROJECT_KEY, JSON.stringify(project));
    } catch {
      /* quota or private mode — the build still works in memory */
    }
  }, [project, hydrated]);

  useEffect(() => {
    if (!hydrated) return;
    try {
      localStorage.setItem(CUSTOM_PARTS_KEY, JSON.stringify(customParts));
    } catch {
      /* ignore */
    }
  }, [customParts, hydrated]);

  useEffect(() => {
    if (!hydrated) return;
    try {
      localStorage.setItem(FETCHED_PARTS_KEY, JSON.stringify(fetchedParts));
    } catch {
      /* ignore — the parts stay cached in memory */
    }
  }, [fetchedParts, hydrated]);

  /** Caches a part from /api/catalog or live LCSC so reloads, undo and share links can resolve it. */
  const rememberPart = useCallback(
    (comp: ComponentSpec) => {
      if (BASE_CATALOG_MAP[comp.id] || customParts.some((p) => p.id === comp.id)) return;
      setFetchedParts((prev) => {
        if (prev.some((p) => p.id === comp.id)) return prev;
        return [comp, ...prev];
      });
    },
    [customParts],
  );

  // A share link pasted into this already-open tab only changes the hash, so listen for it.
  const loadSharedBuild = useCallback(
    (shared: DecodedBuild) => {
      const merged = mergeCustomParts(customParts, shared.customParts.filter((p) => !isRemoteCatalogPart(p)));
      const mergedFetched = mergeCustomParts(fetchedParts, shared.customParts.filter(isRemoteCatalogPart));
      const map = {
        ...Object.fromEntries(mergedFetched.map((c) => [c.id, c])),
        ...BASE_CATALOG_MAP,
        ...Object.fromEntries(merged.map((c) => [c.id, c])),
      };
      setCustomParts(merged);
      setFetchedParts(mergedFetched);
      commit(() => withLayout(pruneUnknown(shared.project, map), map));
      setSelectedNodeId(null);
      setSelectedEdgeId(null);
      setHighlightedNodeIds([]);
      setMobileView('graph');
      clearShareHash();
      toast('Loaded shared build', 'info');
    },
    [customParts, fetchedParts, commit, toast],
  );
  useEffect(() => {
    if (!hydrated) return;
    const onHashChange = () => {
      const shared = decodeBuildFromHash(window.location.hash);
      if (shared) loadSharedBuild(shared);
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, [hydrated, loadSharedBuild]);

  // The hash written by Share is a snapshot; once the build changes, drop it so a reload keeps the latest edits.
  const sharedSnapshotRef = useRef<BuildProject | null>(null);
  useEffect(() => {
    if (sharedSnapshotRef.current && sharedSnapshotRef.current !== project) {
      sharedSnapshotRef.current = null;
      clearShareHash();
    }
  }, [project]);

  const handleShare = useCallback(async (): Promise<boolean> => {
    let url: string;
    try {
      // Only parts the build references are embedded, so remote-catalog parts ride along safely.
      url = buildShareUrl(window.location.href, project, [...customParts, ...fetchedParts]);
    } catch (err) {
      console.error('[PinBridge] buildShareUrl failed', err);
      toast('Could not create a share link for this build', 'error');
      return false;
    }
    try {
      window.history.replaceState(window.history.state, '', url);
      sharedSnapshotRef.current = project;
    } catch {
      /* the clipboard copy below is what matters */
    }
    try {
      await navigator.clipboard.writeText(url);
      toast('Copied shareable build link');
      return true;
    } catch {
      toast('Clipboard is blocked here. Copy the link from the address bar instead', 'error');
      return false;
    }
  }, [project, customParts, fetchedParts, toast]);

  // Keep the remote-part cache bounded: parts in the build always stay.
  useEffect(() => {
    if (fetchedParts.length <= FETCHED_PARTS_LIMIT) return;
    const used = new Set(project.nodes.map((n) => n.componentId));
    const keep = fetchedParts.filter((p, i) => used.has(p.id) || i < FETCHED_PARTS_LIMIT);
    if (keep.length !== fetchedParts.length) setFetchedParts(keep);
  }, [fetchedParts, project.nodes]);

  // ---- Engine ------------------------------------------------------------
  const report = useMemo<ValidationReport>(() => {
    try {
      return validateBuild(project, fullCatalog);
    } catch (err) {
      console.error('[PinBridge] validateBuild failed', err);
      return emptyReport();
    }
  }, [project, fullCatalog]);

  const compatMap = useMemo<Record<string, CompatibilityFilterResult>>(() => {
    try {
      return evaluateCatalogCompatibility(project, fullCatalog);
    } catch (err) {
      console.error('[PinBridge] evaluateCatalogCompatibility failed', err);
      return {};
    }
  }, [project, fullCatalog]);

  const openIssueCount = report.errorCount + report.warningCount;

  // ---- Handlers: undo / presets -----------------------------------------
  const handleUndo = useCallback(() => {
    setHistory((h) => {
      if (!h.past.length) return h;
      return { project: h.past[h.past.length - 1], past: h.past.slice(0, -1) };
    });
    coalesceRef.current = { key: null, at: 0 };
    setSelectedEdgeId(null);
    setHighlightedNodeIds([]);
  }, []);

  const resetSelection = () => {
    setSelectedNodeId(null);
    setSelectedEdgeId(null);
    setHighlightedNodeIds([]);
  };

  const handleSelectPreset = useCallback(
    (presetId: string) => {
      const preset = PRESET_PROJECTS.find((p) => p.id === presetId);
      if (!preset) return;
      commit(() => withLayout(pruneUnknown(cloneProject(preset), catalogMap), catalogMap));
      resetSelection();
      setMobileView('graph');
      toast(`Loaded ${preset.name}`, 'info');
    },
    [commit, catalogMap, toast],
  );

  const handleNewBlank = useCallback(() => {
    commit(() => ({ id: uid('build'), name: 'Untitled build', target_sdk: undefined, nodes: [], edges: [] }));
    resetSelection();
    setMobileView('parts');
    toast('Started a blank build. Add parts from the catalog', 'info');
  }, [commit, toast]);

  // ---- Handlers: parts ---------------------------------------------------
  const handleAddComponent = useCallback(
    (comp: ComponentSpec) => {
      rememberPart(comp);
      const map = catalogMap[comp.id] ? catalogMap : { ...catalogMap, [comp.id]: comp };
      const instanceId = uid(comp.id);
      commit((p) => {
        const node: BuildNode = { instanceId, componentId: comp.id };
        node.position = placeNewNode(p, node, map);
        return { ...p, nodes: [...p.nodes, node] };
      });
      setSelectedNodeId(instanceId);
      setSelectedEdgeId(null);
      toast(`Added ${comp.name}. Drag a port to wire it or click Link two parts`);
    },
    [catalogMap, commit, toast, rememberPart],
  );

  const handleInspectPart = useCallback(
    (comp: ComponentSpec) => {
      rememberPart(comp);
      setInspected(comp);
    },
    [rememberPart],
  );

  const handleImportPart = useCallback(
    (part: ComponentSpec, addToBuild: boolean) => {
      setCustomParts((prev) => [part, ...prev.filter((p) => p.id !== part.id)]);
      setImportOpen(false);
      if (addToBuild) handleAddComponent(part);
      else toast(`Saved ${part.name} to your catalog`);
    },
    [handleAddComponent, toast],
  );

  const handleRemoveNode = useCallback(
    (instanceId: string) => {
      const node = project.nodes.find((n) => n.instanceId === instanceId);
      commit((p) => ({
        ...p,
        nodes: p.nodes.filter((n) => n.instanceId !== instanceId),
        edges: p.edges.filter((e) => e.fromInstanceId !== instanceId && e.toInstanceId !== instanceId),
      }));
      setSelectedNodeId((s) => (s === instanceId ? null : s));
      setSelectedEdgeId(null);
      setHighlightedNodeIds((ids) => ids.filter((id) => id !== instanceId));
      if (node) toast(`Removed ${partName(catalogMap[node.componentId])}. Undo restores it`, 'info');
    },
    [project.nodes, catalogMap, commit, toast],
  );

  const handleMoveNode = useCallback(
    (instanceId: string, pos: Pos) => {
      commit(
        (p) => ({
          ...p,
          nodes: p.nodes.map((n) => (n.instanceId === instanceId ? { ...n, position: { x: pos.x, y: pos.y } } : n)),
        }),
        `move:${instanceId}`,
      );
    },
    [commit],
  );

  const handleUpdateNodeConfig = useCallback(
    (instanceId: string, patch: NodeConfigPatch) => {
      commit(
        (p) => {
          let changed = false;
          const nodes = p.nodes.map((n) => {
            if (n.instanceId !== instanceId) return n;
            const next: BuildNode = { ...n };
            for (const [key, value] of Object.entries(patch) as Array<[keyof NodeConfigPatch, unknown]>) {
              // `undefined` means "back to the datasheet value": drop the key entirely.
              if (value === undefined) {
                if (key in next) {
                  delete next[key];
                  changed = true;
                }
              } else if (next[key] !== value) {
                (next as unknown as Record<string, unknown>)[key] = value;
                changed = true;
              }
            }
            return next;
          });
          return changed ? { ...p, nodes } : p;
        },
        `config:${instanceId}:${Object.keys(patch).sort().join(',')}`,
      );
    },
    [commit],
  );

  const handleAutoLayout = useCallback(() => {
    commit((p) => {
      const layout = safeLayout(p, catalogMap);
      return { ...p, nodes: p.nodes.map((n) => ({ ...n, position: layout[n.instanceId] ?? n.position })) };
    });
    toast('Arranged parts by signal flow', 'info');
  }, [catalogMap, commit, toast]);

  // ---- Handlers: wires ---------------------------------------------------
  const handleAddEdge = useCallback(
    (fromInstanceId: string, toInstanceId: string, type: ConnectionType) => {
      if (fromInstanceId === toInstanceId) return;
      const exists = project.edges.find(
        (e) => e.fromInstanceId === fromInstanceId && e.toInstanceId === toInstanceId && e.type === type,
      );
      if (exists) {
        setSelectedEdgeId(exists.id);
        toast(`These parts already share a ${CONNECTION_LABEL[type]} wire`, 'info');
        return;
      }
      const edge: BuildEdge = { id: uid('edge'), fromInstanceId, toInstanceId, type };
      commit((p) => ({ ...p, edges: [...p.edges, edge] }));
      setSelectedEdgeId(edge.id);
      const a = project.nodes.find((n) => n.instanceId === fromInstanceId);
      const b = project.nodes.find((n) => n.instanceId === toInstanceId);
      toast(
        `Wired ${catalogMap[a?.componentId ?? '']?.short_name ?? 'part'} to ${catalogMap[b?.componentId ?? '']?.short_name ?? 'part'} over ${CONNECTION_LABEL[type]}`,
      );
    },
    [project.edges, project.nodes, catalogMap, commit, toast],
  );

  /** Changes a wire's type in one commit (one undo step, one toast). Merges into an identical twin if one exists. */
  const handleUpdateEdgeType = useCallback(
    (edgeId: string, type: ConnectionType) => {
      const edge = project.edges.find((e) => e.id === edgeId);
      if (!edge || edge.type === type) return;
      const twin = project.edges.find(
        (e) =>
          e.id !== edgeId &&
          e.fromInstanceId === edge.fromInstanceId &&
          e.toInstanceId === edge.toInstanceId &&
          e.type === type,
      );
      commit((p) => {
        const current = p.edges.find((e) => e.id === edgeId);
        if (!current || current.type === type) return p;
        const dupe = p.edges.some(
          (e) =>
            e.id !== edgeId &&
            e.fromInstanceId === current.fromInstanceId &&
            e.toInstanceId === current.toInstanceId &&
            e.type === type,
        );
        return {
          ...p,
          edges: dupe ? p.edges.filter((e) => e.id !== edgeId) : p.edges.map((e) => (e.id === edgeId ? { ...e, type } : e)),
        };
      });
      setSelectedNodeId(null);
      setSelectedEdgeId(twin ? twin.id : edgeId);
      toast(
        twin
          ? `Merged into the existing ${CONNECTION_LABEL[type]} wire`
          : `Changed wire to ${CONNECTION_LABEL[type]}. Checks updated`,
        'info',
      );
    },
    [project.edges, commit, toast],
  );

  const handleDeleteEdge = useCallback(
    (edgeId: string) => {
      commit((p) => ({ ...p, edges: p.edges.filter((e) => e.id !== edgeId) }));
      setSelectedEdgeId((s) => (s === edgeId ? null : s));
      toast('Removed wire. Undo restores it', 'info');
    },
    [commit, toast],
  );

  // ---- Handlers: bridge fixes --------------------------------------------
  const handleApplySuggestion = useCallback(
    (suggestion: BridgeSuggestion) => {
      let next: BuildProject;
      try {
        const applied = applyBridgeSuggestion(project, suggestion, fullCatalog);
        const settled = settleInsertedNodes(project, applied, suggestion, catalogMap);
        next = settled.project;
        if (settled.reflowed) setFitSignal((n) => n + 1);
      } catch (err) {
        console.error('[PinBridge] applyBridgeSuggestion failed', err);
        toast(`Could not apply that fix: ${err instanceof Error ? err.message : 'unknown error'}`, 'error');
        return;
      }
      commit(() => next);
      const added = next.nodes.find((n) => !project.nodes.some((o) => o.instanceId === n.instanceId));
      if (added) setSelectedNodeId(added.instanceId);
      setSelectedEdgeId(null);
      setHighlightedNodeIds([]);
      toast(fixToast(suggestion));
    },
    [project, fullCatalog, catalogMap, commit, toast],
  );

  // ---- Handlers: quick link ----------------------------------------------
  const openQuickLink = useCallback(() => {
    setQuickLink((q) => ({ open: true, session: q.session + 1, fromId: selectedNodeId }));
  }, [selectedNodeId]);

  const closeQuickLink = useCallback(() => setQuickLink((q) => ({ ...q, open: false })), []);

  const handleQuickLink = useCallback(
    ({ from, to, type, autoBridgeSuggestion }: QuickLinkRequest) => {
      let next = project;
      const resolve = (ep: QuickLinkEndpoint): string | null => {
        if (ep.kind === 'node') return next.nodes.some((n) => n.instanceId === ep.instanceId) ? ep.instanceId : null;
        const comp = catalogMap[ep.componentId];
        if (!comp) return null;
        const node: BuildNode = { instanceId: uid(comp.id), componentId: comp.id };
        node.position = placeNewNode(next, node, catalogMap);
        next = { ...next, nodes: [...next.nodes, node] };
        return node.instanceId;
      };

      const fromId = resolve(from);
      const toId = resolve(to);
      if (!fromId || !toId || fromId === toId) {
        toast('Pick two different parts to link', 'error');
        return;
      }

      let edge = next.edges.find((e) => e.fromInstanceId === fromId && e.toInstanceId === toId && e.type === type);
      if (!edge) {
        edge = { id: uid('edge'), fromInstanceId: fromId, toInstanceId: toId, type };
        next = { ...next, edges: [...next.edges, edge] };
      }

      const fromName = catalogMap[next.nodes.find((n) => n.instanceId === fromId)!.componentId]?.short_name ?? 'part';
      const toName = catalogMap[next.nodes.find((n) => n.instanceId === toId)!.componentId]?.short_name ?? 'part';
      let message = `Linked ${fromName} to ${toName} over ${CONNECTION_LABEL[type]}`;
      let tone: ToastItem['tone'] = 'success';
      let selectId: string | null = null;

      if (autoBridgeSuggestion) {
        const remapped = remapPreviewSuggestion(autoBridgeSuggestion, { from: fromId, to: toId, edge: edge.id });
        try {
          const applied = applyBridgeSuggestion(next, remapped, fullCatalog);
          const settled = settleInsertedNodes(next, applied, remapped, catalogMap, project);
          const tidied = settled.project;
          if (settled.reflowed) setFitSignal((n) => n + 1);
          selectId = tidied.nodes.find((n) => !next.nodes.some((o) => o.instanceId === n.instanceId))?.instanceId ?? null;
          next = tidied;
          message = `Linked ${fromName} to ${toName}. ${fixToast(remapped)}`;
        } catch (err) {
          console.error('[PinBridge] quick-link bridge failed', err);
          message = `Linked ${fromName} to ${toName}, but the bridge could not be inserted. Use the fix on the wire`;
          tone = 'error';
        }
      }

      const finalProject = next;
      commit(() => finalProject);
      setQuickLink((q) => ({ ...q, open: false }));
      setSelectedNodeId(selectId);
      setSelectedEdgeId(selectId ? null : edge.id);
      setHighlightedNodeIds([fromId, toId]);
      setMobileView('graph');
      toast(message, tone);
    },
    [project, catalogMap, fullCatalog, commit, toast],
  );

  // ---- Inspect / glossary ------------------------------------------------
  const handleInspectComponentId = useCallback(
    (componentId: string) => setInspected(catalogMap[componentId] ?? null),
    [catalogMap],
  );
  const openGlossary = useCallback((term?: string) => setGlossary({ open: true, term }), []);

  const handleSelectNodeFromPanel = useCallback((instanceId: string) => {
    setSelectedNodeId(instanceId);
    setSelectedEdgeId(null);
    setHighlightedNodeIds([instanceId]);
    setMobileView('graph');
  }, []);

  // ---- Keyboard: Ctrl/Cmd+Z ---------------------------------------------
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.key.toLowerCase() !== 'z') return;
      const t = e.target as HTMLElement | null;
      if (t && (t.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(t.tagName))) return;
      e.preventDefault();
      handleUndo();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [handleUndo]);

  // ---- Render ------------------------------------------------------------
  const viewTabs: Array<{ key: MobileView; label: string }> = [
    { key: 'parts', label: 'Parts' },
    { key: 'graph', label: 'Graph' },
    { key: 'checks', label: 'Checks' },
  ];

  return (
    <div className="flex h-dvh w-full flex-col overflow-hidden bg-bg text-ink">
      <TopBar
        project={project}
        presets={PRESET_PROJECTS}
        report={report}
        canUndo={canUndo}
        onSelectPreset={handleSelectPreset}
        onNewBlank={handleNewBlank}
        onUndo={handleUndo}
        onOpenQuickLink={openQuickLink}
        onOpenImport={() => setImportOpen(true)}
        onOpenGlossary={() => openGlossary()}
        onOpenExport={() => setExportOpen(true)}
        onShare={handleShare}
        onStatusClick={() => setMobileView('checks')}
      />

      {/* Mobile / tablet view switcher */}
      <nav
        aria-label="Workbench view"
        className="flex shrink-0 border-b border-line bg-surface px-3 py-2 lg:hidden"
      >
        <div role="tablist" className="grid w-full grid-cols-3 gap-1 rounded-lg bg-surface-2 p-1">
          {viewTabs.map(({ key, label }) => {
            const active = mobileView === key;
            return (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={active}
                aria-controls={`pane-${key}`}
                onClick={() => setMobileView(key)}
                className={clsx(
                  'inline-flex h-8 items-center justify-center gap-1.5 rounded-md text-sm font-medium transition-colors',
                  active ? 'bg-surface text-ink shadow-bench' : 'text-muted hover:text-ink',
                )}
              >
                {label}
                {key === 'checks' && project.nodes.length > 0 && (
                  <span
                    className={clsx(
                      'min-w-5 rounded-full px-1.5 font-mono text-[11px] leading-5 tabular',
                      report.errorCount > 0
                        ? 'bg-crimson text-on-accent'
                        : report.warningCount > 0
                          ? 'bg-amber text-on-accent'
                          : 'bg-teal-soft text-teal',
                    )}
                  >
                    {openIssueCount > 0 ? openIssueCount : <CircleCheck className="inline size-3 align-[-2px]" aria-label="All clear" />}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </nav>

      {/* Panes */}
      <main className="flex min-h-0 w-full flex-1 overflow-hidden">
        <aside
          id="pane-parts"
          aria-label="Parts catalog"
          className={clsx(
            'min-h-0 w-full min-w-0 flex-col overflow-y-auto overscroll-contain bg-surface lg:flex lg:w-[310px] lg:shrink-0 lg:border-r lg:border-line xl:w-[330px]',
            mobileView === 'parts' ? 'flex' : 'hidden',
          )}
        >
          <PartPickerSidebar
            catalog={fullCatalog}
            pinnedParts={customParts}
            compatMap={compatMap}
            project={project}
            onAddComponent={handleAddComponent}
            onInspectComponent={handleInspectPart}
            onOpenImportModal={() => setImportOpen(true)}
          />
        </aside>

        <section
          id="pane-graph"
          aria-label="Circuit graph"
          className={clsx(
            'relative min-h-0 w-full min-w-0 flex-1 flex-col overflow-hidden lg:flex',
            mobileView === 'graph' ? 'flex' : 'hidden',
          )}
        >
          <SystemGraphCanvas
            project={project}
            catalogMap={catalogMap}
            report={report}
            selectedNodeId={selectedNodeId}
            selectedEdgeId={selectedEdgeId}
            highlightedNodeIds={highlightedNodeIds}
            fitSignal={fitSignal}
            onSelectNode={(id) => {
              setSelectedNodeId(id);
              if (id) setSelectedEdgeId(null);
            }}
            onSelectEdge={(id) => {
              setSelectedEdgeId(id);
              if (id) setSelectedNodeId(null);
            }}
            onMoveNode={handleMoveNode}
            onAddEdge={handleAddEdge}
            onDeleteEdge={handleDeleteEdge}
            onUpdateEdgeType={handleUpdateEdgeType}
            onDeleteNode={handleRemoveNode}
            onUpdateNodeConfig={handleUpdateNodeConfig}
            onApplySuggestion={handleApplySuggestion}
            onInspectComponent={handleInspectComponentId}
            onAutoLayout={handleAutoLayout}
            onOpenQuickLink={openQuickLink}
          />
        </section>

        <aside
          id="pane-checks"
          aria-label="Compatibility checks"
          className={clsx(
            'min-h-0 w-full min-w-0 flex-col overflow-y-auto overscroll-contain bg-surface lg:flex lg:w-[360px] lg:shrink-0 lg:border-l lg:border-line xl:w-[390px]',
            mobileView === 'checks' ? 'flex' : 'hidden',
          )}
        >
          <CompatibilityPanel
            project={project}
            catalogMap={catalogMap}
            report={report}
            onApplySuggestion={handleApplySuggestion}
            onHighlightNodes={setHighlightedNodeIds}
            onSelectNode={handleSelectNodeFromPanel}
            onOpenGlossary={openGlossary}
            onOpenExport={() => setExportOpen(true)}
            onRemoveNode={handleRemoveNode}
          />
        </aside>
      </main>

      {/* Overlays */}
      <ComponentSpecDrawer
        component={inspected}
        compat={inspected ? compatMap[inspected.id] : undefined}
        onClose={() => setInspected(null)}
        onAddComponent={(c) => {
          handleAddComponent(c);
          setInspected(null);
        }}
        onOpenGlossary={openGlossary}
      />
      <ImportPartModal open={importOpen} onClose={() => setImportOpen(false)} onImportPart={handleImportPart} />
      <GlossaryModal open={glossary.open} initialTerm={glossary.term} onClose={() => setGlossary({ open: false })} />
      <ExportModal
        open={exportOpen}
        project={project}
        catalog={fullCatalog}
        report={report}
        onClose={() => setExportOpen(false)}
      />
      {quickLink.open && (
        <QuickLinkModal
          key={quickLink.session}
          open
          project={project}
          catalog={fullCatalog}
          catalogMap={catalogMap}
          initialFromInstanceId={quickLink.fromId}
          onClose={closeQuickLink}
          onLink={handleQuickLink}
        />
      )}

      {/* Toasts */}
      <div
        aria-live="polite"
        aria-atomic="false"
        className="pointer-events-none fixed inset-x-0 top-[62px] z-[80] flex flex-col items-center gap-2 px-3 lg:left-auto lg:right-4 lg:items-end"
      >
        {toasts.map((t) => (
          <div
            key={t.id}
            role={t.tone === 'error' ? 'alert' : 'status'}
            className={clsx(
              'pointer-events-auto flex w-full max-w-md items-start gap-2.5 rounded-lg border bg-surface px-3 py-2.5 text-sm text-ink shadow-lg',
              t.tone === 'error' ? 'border-crimson/40' : 'border-line',
            )}
          >
            {t.tone === 'error' ? (
              <OctagonX className="mt-0.5 size-4 shrink-0 text-crimson" aria-hidden="true" />
            ) : (
              <CircleCheck
                className={clsx('mt-0.5 size-4 shrink-0', t.tone === 'success' ? 'text-teal' : 'text-cobalt')}
                aria-hidden="true"
              />
            )}
            <p className="min-w-0 flex-1">{t.message}</p>
            <button
              type="button"
              onClick={() => dismissToast(t.id)}
              aria-label="Dismiss"
              className="-my-0.5 -mr-1 flex size-6 shrink-0 items-center justify-center rounded text-muted hover:bg-surface-2 hover:text-ink"
            >
              <X className="size-3.5" aria-hidden="true" />
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}

export default Workbench;
