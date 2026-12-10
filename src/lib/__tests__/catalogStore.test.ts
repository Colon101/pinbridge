import { describe, expect, it } from 'vitest';
import { GET as catalogRouteGet } from '@/app/api/catalog/route';
import {
  getAllCatalogParts,
  getCatalogPartById,
  getCatalogTotalCount,
  queryCatalog,
} from '@/lib/catalogStore';

describe('catalogStore (massive multi-source catalog)', () => {
  it('loads more than 5,000 deduplicated real components across all sources', () => {
    const total = getCatalogTotalCount();
    expect(total).toBeGreaterThan(5000);

    const all = getAllCatalogParts();
    const ids = new Set(all.map((p) => p.id));
    expect(ids.size).toBe(total);

    const res = queryCatalog({ limit: 10 });
    expect(res.total).toBe(total);
    expect(res.facets.sources['Curated']).toBeGreaterThanOrEqual(100);
    expect(res.facets.sources['Parametrek']).toBeGreaterThan(2000);
    expect(res.facets.sources['Adafruit']).toBeGreaterThan(1500);
    expect(res.facets.sources['LCSC']).toBeGreaterThan(1500);
    expect(res.facets.sources['Pololu']).toBeGreaterThan(100);
  });

  it('searching "flashlight" returns hundreds of real flashlights with valid voltages & dimensions', () => {
    const res = queryCatalog({ q: 'flashlight', limit: 60 });
    expect(res.filteredCount).toBeGreaterThan(500);
    expect(res.items.length).toBe(60);
    expect(res.hasMore).toBe(true);

    const sub = queryCatalog({ subcategory: 'flashlight', limit: 40 });
    expect(sub.filteredCount).toBeGreaterThan(2000);

    for (const fl of sub.items) {
      expect(fl.power_in).toBeDefined();
      expect(fl.power_in!.min_v).toBeGreaterThan(0);
      expect(fl.power_in!.max_v).toBeGreaterThanOrEqual(fl.power_in!.min_v);
      expect(fl.power_in!.max_current_ma).toBeGreaterThan(0);
      expect(fl.mechanical.dimensions_mm).toHaveLength(3);
      expect(fl.mechanical.dimensions_mm[0]).toBeGreaterThan(0);
      expect(fl.mechanical.outer_diameter_mm).toBeGreaterThan(0);
    }
  });

  it('searching "18650" returns real batteries with valid mAh & discharge ratings', () => {
    const res = queryCatalog({ q: '18650', category: 'power_source', limit: 50 });
    expect(res.filteredCount).toBeGreaterThan(50);

    const withMah = res.items.filter((b) => (b.power_out?.capacity_mah ?? 0) >= 1000);
    expect(withMah.length).toBeGreaterThan(20);
    for (const b of withMah) {
      expect(b.power_out!.nominal_v).toBeGreaterThanOrEqual(3.0);
      expect(b.power_out!.nominal_v).toBeLessThanOrEqual(4.2);
      expect(b.power_out!.max_current_ma).toBeGreaterThanOrEqual(1000);
      expect(b.power_out!.topology).toBe('battery');
    }
  });

  it('searching "boost" returns Pololu, Adafruit, and LCSC boost converters', () => {
    const res = queryCatalog({ q: 'boost', category: 'regulator', limit: 150 });
    expect(res.filteredCount).toBeGreaterThan(80);

    const sources = new Set(Object.keys(res.facets.sources));
    expect(sources.has('Pololu')).toBe(true);
    expect(sources.has('Adafruit')).toBe(true);
    expect(sources.has('LCSC')).toBe(true);
  });

  it('supports parametric filters (minV/maxV, maxPrice, logicV, protocol, source, sort)', () => {
    // Voltage range filter
    const vRes = queryCatalog({ minV: 12, maxV: 24, category: 'regulator', limit: 40 });
    expect(vRes.filteredCount).toBeGreaterThan(30);
    for (const p of vRes.items) {
      const ranges: Array<[number, number]> = [];
      if (p.power_in) ranges.push([p.power_in.min_v, p.power_in.max_v]);
      if (p.power_out) {
        ranges.push([
          p.power_out.adjustable_min_v ?? p.power_out.min_v,
          p.power_out.adjustable_max_v ?? p.power_out.max_v,
        ]);
      }
      expect(ranges.some(([lo, hi]) => hi >= 12 && lo <= 24)).toBe(true);
    }

    // Price cap + price_asc sorting
    const cheap = queryCatalog({ maxPrice: 10, sort: 'price_asc', limit: 40 });
    expect(cheap.filteredCount).toBeGreaterThan(1000);
    for (let i = 0; i < cheap.items.length; i++) {
      expect(cheap.items[i].price_usd).toBeGreaterThan(0);
      expect(cheap.items[i].price_usd).toBeLessThanOrEqual(10);
      if (i > 0) {
        expect(cheap.items[i].price_usd).toBeGreaterThanOrEqual(cheap.items[i - 1].price_usd);
      }
    }

    // Logic voltage filter
    const logic33 = queryCatalog({ logicV: 3.3, category: 'mcu', limit: 30 });
    expect(logic33.filteredCount).toBeGreaterThan(50);
    for (const mcu of logic33.items) {
      expect(Math.abs((mcu.signal?.logic_level_v ?? 0) - 3.3)).toBeLessThanOrEqual(0.4);
    }

    // Protocol filter
    const i2c = queryCatalog({ protocol: 'I2C', category: 'sensor', limit: 30 });
    expect(i2c.filteredCount).toBeGreaterThan(50);
    for (const s of i2c.items) {
      const hasI2c = s.signal?.protocols?.includes('I2C') || Boolean(s.signal?.i2c);
      expect(hasI2c).toBe(true);
    }

    // Source filter: Curated vs LCSC
    const curated = queryCatalog({ source: 'Curated', limit: 150 });
    expect(curated.filteredCount).toBe(129);

    const lcscOnly = queryCatalog({ source: 'LCSC', limit: 30 });
    expect(lcscOnly.filteredCount).toBeGreaterThan(1500);
    for (const p of lcscOnly.items) {
      expect(p.source_badge).toBe('LCSC');
    }

    // Single lookup by ID
    const first = lcscOnly.items[0];
    expect(getCatalogPartById(first.id)?.id).toBe(first.id);
  });

  it('executes warm parametric queries in under 50ms each', () => {
    // Warm the index once
    queryCatalog({ q: 'fenix', limit: 20 });

    const queries = [
      { q: 'flashlight', limit: 40 },
      { q: '18650', category: 'power_source', limit: 40 },
      { q: 'boost 12v', category: 'regulator', minV: 3, maxV: 12, limit: 40 },
      { q: 'mosfet', category: 'driver', maxPrice: 5, sort: 'price_asc' as const, limit: 40 },
      { protocol: 'I2C', logicV: 3.3, limit: 40 },
    ];

    for (const q of queries) {
      const t0 = performance.now();
      const res = queryCatalog(q);
      const elapsedMs = performance.now() - t0;
      expect(res.total).toBeGreaterThan(5000);
      expect(elapsedMs).toBeLessThan(50);
    }
  });

  it('serves GET /api/catalog for parametric queries and single-part ?id= lookup', async () => {
    const res = await catalogRouteGet(
      new Request('http://localhost/api/catalog?q=flashlight&subcategory=flashlight&page=1&limit=10'),
    );
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.ok).toBe(true);
    expect(json.total).toBeGreaterThan(5000);
    expect(json.filteredCount).toBeGreaterThan(500);
    expect(json.items).toHaveLength(10);
    expect(json.hasMore).toBe(true);

    const firstId = json.items[0].id as string;
    const byIdRes = await catalogRouteGet(
      new Request(`http://localhost/api/catalog?id=${encodeURIComponent(firstId)}`),
    );
    expect(byIdRes.status).toBe(200);
    const byIdJson = await byIdRes.json();
    expect(byIdJson.ok).toBe(true);
    expect(byIdJson.item.id).toBe(firstId);

    const badCat = await catalogRouteGet(
      new Request('http://localhost/api/catalog?category=not_a_real_category'),
    );
    expect(badCat.status).toBe(400);
  });
});
