/**
 * PinBridge catalog index.
 *
 * Merges the curated core, power/bridge and extended catalogs into one
 * deduplicated list (first occurrence of an `id` wins) plus an id lookup map.
 */
import type { ComponentSpec } from '@/types/schema';
import { CORE_CATALOG_PARTS } from './catalog-core';
import { POWER_AND_BRIDGE_PARTS } from './catalog-power';
import { EXTENDED_CATALOG_PARTS } from './catalog-extended';

function dedupeById(parts: ComponentSpec[]): ComponentSpec[] {
  const seen = new Set<string>();
  const out: ComponentSpec[] = [];
  for (const p of parts) {
    if (!p || !p.id || seen.has(p.id)) continue;
    seen.add(p.id);
    out.push(p);
  }
  return out;
}

export const ALL_CATALOG_PARTS: ComponentSpec[] = dedupeById([
  ...CORE_CATALOG_PARTS,
  ...POWER_AND_BRIDGE_PARTS,
  ...EXTENDED_CATALOG_PARTS,
]);

export const CATALOG_MAP: Record<string, ComponentSpec> = Object.fromEntries(ALL_CATALOG_PARTS.map((p) => [p.id, p]));

/**
 * Looks up a component by id. `extra` (e.g. user-imported parts) is checked
 * first so imported overrides win over the built-in catalog.
 */
export function getComponentById(id: string, extra?: ComponentSpec[]): ComponentSpec | undefined {
  if (extra?.length) {
    const hit = extra.find((p) => p.id === id);
    if (hit) return hit;
  }
  return CATALOG_MAP[id];
}
