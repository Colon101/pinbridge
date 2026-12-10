import { lookup } from 'node:dns/promises';
import { getAllCatalogParts, queryCatalog, searchLiveJlcpcb } from '@/lib/catalogStore';
import {
  extractSpecsFromText,
  isPrivateIp,
  parseProductHtml,
  parseSearchResultsHtml,
  validateExternalUrl,
  type SearchHit,
} from '@/lib/urlParser';
import type { ComponentSpec } from '@/types/schema';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 30;

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const MAX_BYTES = 1.5 * 1024 * 1024;
const PAGE_TIMEOUT_MS = 10_000;
const SEARCH_TIMEOUT_MS = 6_000;
const MAX_REDIRECTS = 5;
const MAX_TEXT_CHARS = 100_000;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

type ErrorCode =
  | 'bad_request'
  | 'invalid_url'
  | 'blocked'
  | 'timeout'
  | 'not_found'
  | 'upstream_error'
  | 'not_html'
  | 'network_error';

class FetchFailure extends Error {
  constructor(
    public code: ErrorCode,
    message: string,
    public status?: number,
  ) {
    super(message);
  }
}

function fail(code: ErrorCode, error: string, httpStatus: number, extra: Record<string, unknown> = {}) {
  return Response.json({ ok: false, code, error, ...extra }, { status: httpStatus });
}

const PASTE_HINT =
  'Open the product page in your browser, copy the description / technical-details / specifications text, and paste it into the "Paste spec text" box — PinBridge will extract the same fields offline.';

/** Resolves the hostname and rejects private / loopback targets (defends against DNS tricks). */
async function assertPublicHost(url: URL): Promise<void> {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isPrivateIp(host)) throw new FetchFailure('invalid_url', 'Private network addresses are not allowed.');
  if (/^[\d.]+$/.test(host) || host.includes(':')) return; // literal public IP, already checked
  let addrs: Array<{ address: string }> = [];
  try {
    addrs = await lookup(host, { all: true, verbatim: true });
  } catch {
    throw new FetchFailure('network_error', `Could not resolve host "${host}".`);
  }
  if (!addrs.length) throw new FetchFailure('network_error', `Host "${host}" has no addresses.`);
  if (addrs.some((a) => isPrivateIp(a.address))) {
    throw new FetchFailure('invalid_url', `Host "${host}" resolves to a private network address.`);
  }
}

/**
 * SSRF-safe fetch: validates every redirect hop, enforces a timeout and a
 * response-size ceiling (the body is truncated, not rejected, past MAX_BYTES).
 */
async function safeFetchText(
  rawUrl: string,
  timeoutMs: number,
): Promise<{ text: string; finalUrl: string; truncated: boolean; contentType: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let current = validateExternalUrl(rawUrl);
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      await assertPublicHost(current);
      let res: Response;
      try {
        res = await fetch(current, {
          redirect: 'manual',
          signal: controller.signal,
          headers: {
            'User-Agent': USER_AGENT,
            Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,text/plain;q=0.8,*/*;q=0.5',
            'Accept-Language': 'en-US,en;q=0.9',
            'Cache-Control': 'no-cache',
          },
        });
      } catch (err) {
        if (controller.signal.aborted) throw new FetchFailure('timeout', `The site took longer than ${timeoutMs / 1000}s to respond.`);
        throw new FetchFailure('network_error', `Network error contacting ${current.hostname}: ${(err as Error).message}`);
      }

      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location');
        if (!loc) throw new FetchFailure('upstream_error', `Redirect (${res.status}) without a Location header.`, res.status);
        current = validateExternalUrl(new URL(loc, current).toString());
        continue;
      }
      if (res.status === 401 || res.status === 403 || res.status === 429 || res.status === 503) {
        throw new FetchFailure(
          'blocked',
          `${current.hostname} refused the automated request (HTTP ${res.status}). Many stores block server-side scrapers or require a browser challenge.`,
          res.status,
        );
      }
      if (res.status === 404 || res.status === 410) throw new FetchFailure('not_found', `Page not found (HTTP ${res.status}).`, res.status);
      if (!res.ok) throw new FetchFailure('upstream_error', `${current.hostname} returned HTTP ${res.status}.`, res.status);

      const contentType = res.headers.get('content-type') ?? '';
      if (contentType && !/html|xml|text\/plain/i.test(contentType)) {
        throw new FetchFailure(
          'not_html',
          `The URL returned "${contentType.split(';')[0]}" rather than a web page${/pdf/i.test(contentType) ? ' (PDF datasheets cannot be parsed yet — paste the key specs as text instead)' : ''}.`,
        );
      }
      const declared = Number(res.headers.get('content-length') ?? 0);

      // Stream the body up to MAX_BYTES.
      const reader = res.body?.getReader();
      if (!reader) return { text: await res.text(), finalUrl: current.toString(), truncated: false, contentType };
      const chunks: Uint8Array[] = [];
      let received = 0;
      let truncated = declared > MAX_BYTES;
      while (true) {
        let r: ReadableStreamReadResult<Uint8Array>;
        try {
          r = await reader.read();
        } catch {
          if (controller.signal.aborted) {
            if (received > 0) {
              truncated = true;
              break;
            }
            throw new FetchFailure('timeout', `The site took longer than ${timeoutMs / 1000}s to send the page.`);
          }
          throw new FetchFailure('network_error', 'Connection dropped while downloading the page.');
        }
        if (r.done) break;
        const remaining = MAX_BYTES - received;
        if (r.value.byteLength > remaining) {
          chunks.push(r.value.subarray(0, remaining));
          received += remaining;
          truncated = true;
          await reader.cancel().catch(() => undefined);
          break;
        }
        chunks.push(r.value);
        received += r.value.byteLength;
      }
      const buf = new Uint8Array(received);
      let off = 0;
      for (const c of chunks) {
        buf.set(c, off);
        off += c.byteLength;
      }
      const charset = contentType.match(/charset=([\w-]+)/i)?.[1] ?? 'utf-8';
      let text: string;
      try {
        text = new TextDecoder(charset, { fatal: false }).decode(buf);
      } catch {
        text = new TextDecoder('utf-8').decode(buf);
      }
      return { text, finalUrl: current.toString(), truncated, contentType };
    }
    throw new FetchFailure('upstream_error', `Too many redirects (>${MAX_REDIRECTS}).`);
  } catch (err) {
    if (err instanceof FetchFailure) throw err;
    throw new FetchFailure('invalid_url', (err as Error).message);
  } finally {
    clearTimeout(timer);
  }
}

function looksLikeBotWall(html: string): boolean {
  const head = html.slice(0, 20_000).toLowerCase();
  return (
    /captcha|cf-chl|challenge-platform|attention required|access denied|are you a robot|robot check|px-captcha|enable javascript and cookies/.test(head) &&
    !/application\/ld\+json[^<]*"@type"\s*:\s*"product"/.test(head)
  );
}

function localMatches(query: string, limit = 10): ComponentSpec[] {
  return queryCatalog({ q: query, limit, page: 1 }).items;
}

function productKey(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const u = new URL(url);
    const host = u.hostname.replace(/^www\./, '');
    const pid = u.pathname.match(/\/product\/(\d+)/)?.[1];
    return pid ? `${host}#${pid}` : `${host}${u.pathname.replace(/\/$/, '')}`;
  } catch {
    return undefined;
  }
}

async function searchSite(label: string, searchUrl: string): Promise<{ hits: SearchHit[]; error?: string }> {
  try {
    const { text, finalUrl } = await safeFetchText(searchUrl, SEARCH_TIMEOUT_MS);
    return { hits: parseSearchResultsHtml(text, finalUrl, label, 8) };
  } catch (err) {
    const msg = err instanceof FetchFailure ? err.message : (err as Error).message;
    return { hits: [], error: `${label} search unavailable: ${msg}` };
  }
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

async function handleUrl(rawUrl: unknown) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return fail('bad_request', 'Provide a product page "url".', 400);
  let url: URL;
  try {
    url = validateExternalUrl(rawUrl);
  } catch (err) {
    return fail('invalid_url', (err as Error).message, 400);
  }

  const isPololuProduct = /(^|\.)pololu\.com$/i.test(url.hostname) && /^\/product\/\d+\/?$/.test(url.pathname);
  try {
    // Pololu keeps its specification table on /product/<id>/specs — fetch both in parallel.
    const [page, specs] = await Promise.all([
      safeFetchText(url.toString(), PAGE_TIMEOUT_MS),
      isPololuProduct
        ? safeFetchText(`${url.origin}${url.pathname.replace(/\/$/, '')}/specs`, PAGE_TIMEOUT_MS).catch(() => undefined)
        : Promise.resolve(undefined),
    ]);

    if (looksLikeBotWall(page.text)) {
      return fail(
        'blocked',
        `${url.hostname} served a bot-check / CAPTCHA page instead of the product page, so its specs could not be read automatically.`,
        422,
        { hint: PASTE_HINT, suggestPasteText: true, url: page.finalUrl },
      );
    }

    const warnings: string[] = [];
    if (page.truncated) warnings.push('Page was larger than 1.5 MB — only the first 1.5 MB was parsed.');
    if (/text\/plain/i.test(page.contentType)) {
      const r = extractSpecsFromText(page.text.slice(0, MAX_TEXT_CHARS), '', page.finalUrl, { warnings });
      return Response.json({ ok: true, part: r.part, confidence: r.confidence, extractedFields: r.extractedFields, warnings: r.warnings, sourceTitle: r.sourceTitle });
    }
    const html = specs?.text ? `${specs.text}\n${page.text}` : page.text;
    const result = parseProductHtml(html, page.finalUrl, warnings);
    const part = { ...result.part, purchase_url: page.finalUrl };

    const existing = getAllCatalogParts().find((p) => productKey(p.purchase_url) && productKey(p.purchase_url) === productKey(page.finalUrl));
    if (result.confidence < 0.3) {
      result.warnings.push('Low confidence: few specs were found on this page. Consider pasting the datasheet/spec text for a better import.');
    }
    return Response.json({
      ok: true,
      part,
      confidence: result.confidence,
      extractedFields: result.extractedFields,
      warnings: result.warnings,
      sourceTitle: result.sourceTitle,
      existingId: existing?.id,
    });
  } catch (err) {
    if (err instanceof FetchFailure) {
      const status = err.code === 'invalid_url' ? 400 : err.code === 'blocked' || err.code === 'not_html' ? 422 : err.code === 'timeout' ? 504 : 502;
      return fail(err.code, err.message, status, {
        hint: PASTE_HINT,
        suggestPasteText: err.code !== 'invalid_url',
        upstreamStatus: err.status,
        url: url.toString(),
      });
    }
    return fail('upstream_error', `Unexpected error while importing: ${(err as Error).message}`, 500, { hint: PASTE_HINT, suggestPasteText: true });
  }
}

function handleText(body: Record<string, unknown>) {
  const rawText = typeof body.rawText === 'string' ? body.rawText : '';
  if (!rawText.trim()) return fail('bad_request', 'Provide "rawText" with the spec / datasheet text to parse.', 400);
  const name = typeof body.name === 'string' ? body.name.trim().slice(0, 160) : '';
  const warnings: string[] = [];
  let purchaseUrl: string | undefined;
  if (typeof body.purchaseUrl === 'string' && body.purchaseUrl.trim()) {
    try {
      purchaseUrl = validateExternalUrl(body.purchaseUrl).toString();
    } catch (err) {
      warnings.push(`Ignored purchase URL: ${(err as Error).message}`);
    }
  }
  if (rawText.length > MAX_TEXT_CHARS) warnings.push(`Text was longer than ${MAX_TEXT_CHARS.toLocaleString()} characters and was truncated.`);
  const r = extractSpecsFromText(rawText.slice(0, MAX_TEXT_CHARS), name, purchaseUrl, { source: 'text', warnings });
  // Keep the badge "Imported" for pasted text but credit the store if a purchase URL was given.
  const part: ComponentSpec = { ...r.part, purchase_url: purchaseUrl ?? '' };
  return Response.json({
    ok: true,
    part,
    confidence: r.confidence,
    extractedFields: r.extractedFields,
    warnings: r.warnings,
    sourceTitle: r.sourceTitle,
  });
}

async function handleSearch(rawQuery: unknown) {
  const query = typeof rawQuery === 'string' ? rawQuery.trim().slice(0, 120) : '';
  if (query.length < 2) return fail('bad_request', 'Provide a "query" of at least 2 characters.', 400);

  const local = localMatches(query, 10);
  const q = encodeURIComponent(query);
  const [jlcParts, ada, pololu] = await Promise.all([
    searchLiveJlcpcb(query, 12),
    searchSite('Adafruit', `https://www.adafruit.com/search?q=${q}`),
    searchSite('Pololu', `https://www.pololu.com/search?query=${q}`),
  ]);

  const allParts = getAllCatalogParts();
  const catalogByKey = new Map<string, ComponentSpec>();
  for (const p of allParts) {
    const k = productKey(p.purchase_url);
    if (k) catalogByKey.set(k, p);
  }

  type Result = {
    title: string;
    url: string;
    price_usd?: number;
    source: string;
    snippet: string;
    inLocalCatalog?: boolean;
    existingId?: string;
    image_url?: string;
    part?: ComponentSpec;
  };

  const results: Result[] = local.map((p) => ({
    title: p.name,
    url: p.purchase_url,
    price_usd: p.price_usd,
    source: p.source_badge ? `PinBridge (${p.source_badge})` : 'PinBridge catalog',
    snippet: p.description.slice(0, 220),
    inLocalCatalog: true,
    existingId: p.id,
    image_url: p.image_url,
    part: p,
  }));
  const seen = new Set(results.map((r) => productKey(r.url)).filter(Boolean) as string[]);
  const seenIds = new Set(results.map((r) => r.existingId).filter(Boolean) as string[]);

  // Live JLCSearch / LCSC hits with pre-parsed ComponentSpec for instant one-click import
  for (const p of jlcParts) {
    const key = productKey(p.purchase_url);
    if (seenIds.has(p.id) || (key && seen.has(key))) continue;
    seenIds.add(p.id);
    if (key) seen.add(key);
    const existing = key ? catalogByKey.get(key) : undefined;
    results.push({
      title: p.name,
      url: p.purchase_url,
      price_usd: p.price_usd,
      source: 'LCSC (Live)',
      snippet: p.description.slice(0, 220),
      inLocalCatalog: existing ? true : undefined,
      existingId: existing?.id,
      part: p,
    });
  }

  // Interleave live Adafruit & Pololu web search results
  const live: SearchHit[] = [];
  for (let i = 0; i < Math.max(ada.hits.length, pololu.hits.length); i++) {
    if (ada.hits[i]) live.push(ada.hits[i]);
    if (pololu.hits[i]) live.push(pololu.hits[i]);
  }
  for (const h of live) {
    const key = productKey(h.url);
    if (key && seen.has(key)) continue;
    if (key) seen.add(key);
    const existing = key ? catalogByKey.get(key) : undefined;
    results.push({
      title: h.title,
      url: h.url,
      price_usd: h.price_usd,
      source: h.source,
      snippet: h.snippet,
      inLocalCatalog: existing ? true : undefined,
      existingId: existing?.id,
      image_url: h.image_url,
    });
  }

  const warnings = [ada.error, pololu.error].filter(Boolean) as string[];
  return Response.json({ ok: true, query, results, warnings });
}

export async function POST(request: Request) {
  let body: Record<string, unknown>;
  try {
    const parsed = await request.json();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
    body = parsed as Record<string, unknown>;
  } catch {
    return fail('bad_request', 'Request body must be a JSON object.', 400);
  }

  switch (body.mode) {
    case 'url':
      return handleUrl(body.url);
    case 'text':
      return handleText(body);
    case 'search':
      return handleSearch(body.query);
    default:
      return fail('bad_request', 'Unknown "mode". Use "url", "text", or "search".', 400, { modes: ['url', 'text', 'search'] });
  }
}

export async function GET() {
  return Response.json({
    ok: true,
    usage: {
      'POST { mode: "url", url }': 'Fetch a product page and extract a ComponentSpec.',
      'POST { mode: "text", rawText, name?, purchaseUrl? }': 'Extract a ComponentSpec from pasted spec text.',
      'POST { mode: "search", query }': 'Search the full ~9,900-part PinBridge catalog plus live LCSC, Adafruit & Pololu results.',
    },
  });
}
