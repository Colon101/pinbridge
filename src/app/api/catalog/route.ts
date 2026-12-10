import {
  getCatalogPartById,
  queryCatalog,
  searchLiveJlcpcb,
  type CatalogSort,
} from '@/lib/catalogStore';
import type { ComponentCategory } from '@/types/schema';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const VALID_CATEGORIES = new Set<ComponentCategory>([
  'power_source',
  'regulator',
  'driver',
  'mcu',
  'sensor',
  'actuator',
  'input',
  'display',
  'bridge',
  'passive',
  'mechanical',
]);

const VALID_SORTS = new Set<CatalogSort>(['relevance', 'price_asc', 'price_desc', 'current_desc']);

function parseOptionalNumber(raw: string | null): number | undefined {
  if (raw === null || raw.trim() === '') return undefined;
  const n = Number(raw.trim().replace(',', '.'));
  return Number.isFinite(n) ? n : undefined;
}

/**
 * GET /api/catalog
 *
 * Single-part lookup:
 *   GET /api/catalog?id=fl-fenix-pd36r-pro
 *   -> { ok: true, item }
 *
 * Parametric search & pagination:
 *   GET /api/catalog?q=flashlight&category=actuator&subcategory=flashlight&source=Parametrek
 *       &minV=3&maxV=5&maxPrice=50&logicV=3.3&protocol=I2C&sort=price_asc&page=1&limit=40&live=1
 *   -> { ok: true, total, filteredCount, page, limit, hasMore, items, facets, liveResults? }
 */
export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);

  // Single-component lookup by ID
  const singleId = (searchParams.get('id') ?? '').trim();
  if (singleId) {
    const item = getCatalogPartById(singleId);
    if (!item) {
      return Response.json({ ok: false, error: `Component "${singleId}" not found.` }, { status: 404 });
    }
    return Response.json(
      { ok: true, item },
      { headers: { 'Cache-Control': 'public, max-age=60, s-maxage=300' } },
    );
  }

  const categoryParam = (searchParams.get('category') ?? '').trim();
  if (categoryParam) {
    const cats = categoryParam
      .split(',')
      .map((c) => c.trim())
      .filter(Boolean);
    const invalid = cats.filter((c) => !VALID_CATEGORIES.has(c as ComponentCategory));
    if (invalid.length) {
      return Response.json(
        { ok: false, error: `Unknown category: ${invalid.join(', ')}`, validCategories: [...VALID_CATEGORIES] },
        { status: 400 },
      );
    }
  }

  const rawSort = (searchParams.get('sort') ?? 'relevance').trim() as CatalogSort;
  const sort: CatalogSort = VALID_SORTS.has(rawSort) ? rawSort : 'relevance';

  const q = (searchParams.get('q') ?? '').trim();
  const liveFlag = searchParams.get('live');
  const wantsLive = (liveFlag === '1' || liveFlag === 'true') && q.length >= 2;

  const page = parseOptionalNumber(searchParams.get('page')) ?? 1;
  const limit = parseOptionalNumber(searchParams.get('limit')) ?? 40;

  const queryParams = {
    q,
    category: categoryParam || undefined,
    subcategory: (searchParams.get('subcategory') ?? '').trim() || undefined,
    source: (searchParams.get('source') ?? '').trim() || undefined,
    minV: parseOptionalNumber(searchParams.get('minV')),
    maxV: parseOptionalNumber(searchParams.get('maxV')),
    maxPrice: parseOptionalNumber(searchParams.get('maxPrice')),
    logicV: parseOptionalNumber(searchParams.get('logicV')),
    protocol: (searchParams.get('protocol') ?? '').trim() || undefined,
    sort,
    page,
    limit,
  };

  const [result, liveResults] = await Promise.all([
    Promise.resolve(queryCatalog(queryParams)),
    wantsLive ? searchLiveJlcpcb(q, 20) : Promise.resolve(undefined),
  ]);

  const body: Record<string, unknown> = {
    ok: true,
    total: result.total,
    filteredCount: result.filteredCount,
    page: result.page,
    limit: result.limit,
    hasMore: result.hasMore,
    items: result.items,
    facets: result.facets,
  };

  if (liveResults !== undefined) {
    body.liveResults = liveResults;
  }

  if (searchParams.get('format') === 'legacy') {
    body.count = result.items.length;
    body.parts = result.items;
    body.categories = [...VALID_CATEGORIES];
  }

  return Response.json(body, {
    headers: { 'Cache-Control': wantsLive ? 'no-store' : 'public, max-age=60, s-maxage=300' },
  });
}
