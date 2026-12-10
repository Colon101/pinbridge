import { describe, expect, it } from 'vitest';
import { ALL_CATALOG_PARTS } from '@/data/catalog';
import { PRESET_PROJECTS } from '@/data/presets';
import { analyzePower, ownDraw, supportsConfiguredLoad } from '@/engine/powerBudget';
import type { BuildProject } from '@/types/schema';

const fixed = PRESET_PROJECTS.find((p) => p.id === 'larp-glove-fixed')!;
const byId = Object.fromEntries(ALL_CATALOG_PARTS.map((c) => [c.id, c]));

function withSpotLoad(ma: number | undefined): BuildProject {
  return {
    ...fixed,
    nodes: fixed.nodes.map((n) => (n.instanceId === 'spot' ? { ...n, configured_load_ma: ma, configured_mode: ma === undefined ? undefined : 'Custom' } : n)),
  };
}

describe('configured_load_ma', () => {
  const spotNode = fixed.nodes.find((n) => n.instanceId === 'spot')!;
  const spot = byId[spotNode.componentId];

  it('lets a light / load be configured but not a regulator', () => {
    expect(supportsConfiguredLoad(spot)).toBe(true);
    const boost = byId[fixed.nodes.find((n) => n.instanceId === 'boost')!.componentId];
    expect(supportsConfiguredLoad(boost)).toBe(false);
  });

  it('replaces the datasheet draw: typical = configured, worst = configured × inrush', () => {
    const inrush = Math.max(1, spot.power_in!.inrush_multiplier ?? 1);
    const d = ownDraw(spot, { configured_load_ma: 40 });
    expect(d.nom).toBe(40);
    expect(d.cont).toBe(40);
    expect(d.worst).toBeCloseTo(40 * inrush);
    expect(ownDraw(spot).nom).toBe(spot.power_in!.typical_current_ma);
  });

  it('propagates through the boost converter, total draw and runtime', () => {
    const base = analyzePower(withSpotLoad(undefined), ALL_CATALOG_PARTS);
    const low = analyzePower(withSpotLoad(spot.power_in!.max_current_ma * 0.25), ALL_CATALOG_PARTS);
    const boostId = 'boost';
    expect(low.details.get(boostId)!.inputDraw.nom).toBeLessThan(base.details.get(boostId)!.inputDraw.nom);
    expect(low.totalSystemDrawNominalMa).toBeLessThan(base.totalSystemDrawNominalMa);
    if (base.estimatedRuntimeHours !== undefined) {
      expect(low.estimatedRuntimeHours!).toBeGreaterThan(base.estimatedRuntimeHours);
    }
  });
});
