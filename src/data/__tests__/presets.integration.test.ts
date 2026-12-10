import { describe, expect, it } from 'vitest';
import { ALL_CATALOG_PARTS, CATALOG_MAP } from '@/data/catalog';
import { PRESET_PROJECTS } from '@/data/presets';
import { ENGINEERING_GLOSSARY } from '@/data/glossary';
import { validateBuild } from '@/engine';
import { decodeBuildFromHash, encodeBuildToHash } from '@/lib/shareState';

const preset = (id: string) => {
  const p = PRESET_PROJECTS.find((x) => x.id === id);
  if (!p) throw new Error(`missing preset ${id}`);
  return p;
};

const count = (id: string) => {
  const r = validateBuild(preset(id), ALL_CATALOG_PARTS);
  return { errors: r.errorCount, warnings: r.warningCount, report: r };
};

describe('catalog integration', () => {
  it('merges core, power/bridge and extended catalogs into 129 unique parts', () => {
    expect(ALL_CATALOG_PARTS).toHaveLength(129);
    expect(new Set(ALL_CATALOG_PARTS.map((p) => p.id)).size).toBe(129);
  });

  it('every preset node references a real catalog part', () => {
    for (const p of PRESET_PROJECTS) {
      for (const n of p.nodes) expect(CATALOG_MAP[n.componentId], `${p.id}/${n.instanceId}`).toBeDefined();
    }
  });
});

describe('preset validation severities', () => {
  it('ships all 5 presets', () => {
    expect(PRESET_PROJECTS.map((p) => p.id)).toEqual([
      'larp-glove-broken',
      'larp-glove-fixed',
      'i2c-collision-demo',
      'voltage-logic-hazard',
      'inductive-margin-trap',
    ]);
  });

  it('larp-glove-broken surfaces the real traps as errors', () => {
    const { errors, report } = count('larp-glove-broken');
    expect(errors).toBeGreaterThan(0);
    expect(report.status).toBe('error');
    const ids = report.issues.map((i) => i.id);
    expect(ids).toContain('voltage-under-e-bat-spot');
    expect(ids).toContain('gpio-drive-e-mcu-spot');
    expect(preset('larp-glove-broken').nodes.find((n) => n.instanceId === 'bat')?.componentId).toBe('lipo-1s-500mah-jst-ph');
  });

  it('larp-glove-fixed passes with 0 errors and 0 warnings', () => {
    const { errors, warnings, report } = count('larp-glove-fixed');
    expect(errors).toBe(0);
    expect(warnings).toBe(0);
    expect(report.issues.map((i) => i.id)).toContain('margin-pass');
    expect(preset('larp-glove-fixed').nodes.find((n) => n.instanceId === 'bat')?.componentId).toBe('lipo-1s-1200mah-jst-ph');
  });

  it('i2c-collision-demo reports the address collision', () => {
    const { errors, report } = count('i2c-collision-demo');
    expect(errors).toBeGreaterThan(0);
    expect(report.issues.some((i) => i.id.startsWith('i2c-collision') && i.severity === 'error')).toBe(true);
  });

  it('voltage-logic-hazard and inductive-margin-trap report errors', () => {
    expect(count('voltage-logic-hazard').errors).toBeGreaterThan(0);
    expect(count('inductive-margin-trap').errors).toBeGreaterThan(0);
  });

  it('every glossary term referenced by preset issues exists in the glossary', () => {
    for (const p of PRESET_PROJECTS) {
      for (const issue of validateBuild(p, ALL_CATALOG_PARTS).issues) {
        for (const term of issue.glossaryTerms ?? []) expect(ENGINEERING_GLOSSARY[term], `${issue.id}:${term}`).toBeDefined();
      }
    }
  });

  it('every preset survives a share-link round trip', () => {
    for (const p of PRESET_PROJECTS) {
      const decoded = decodeBuildFromHash(encodeBuildToHash(p));
      expect(decoded?.project.nodes.map((n) => n.componentId)).toEqual(p.nodes.map((n) => n.componentId));
      expect(decoded?.project.edges).toHaveLength(p.edges.length);
    }
  });
});
