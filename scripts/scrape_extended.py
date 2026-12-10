#!/usr/bin/env python3
"""
PinBridge — extended catalog scraper (robotics, RF, industrial, power electronics).

Fetches live price / SKU / canonical URL / product image for the parts that back
`src/data/catalog-extended.ts` from Adafruit, Pololu, SparkFun and Seeed Studio.

Design goals
------------
* Standard library only (no pip install needed).
* Polite: honours robots.txt, sends a descriptive User-Agent, waits between
  requests to the same host, and backs off on 429/503 (Retry-After aware).
* Never fails the whole run: every target carries a curated fallback record,
  so a rate-limit, timeout or markup change degrades to `"status": "fallback"`
  instead of an exception.
* Generic / multi-vendor modules (L298N boards, HC-05, RC522, ...) are not sold
  by these four stores; they are emitted with `"status": "static"` and a
  typical street price.

Parsing strategy (in priority order)
------------------------------------
1. JSON-LD `Product` blocks (name, sku, image, offers.price) — all four stores.
2. OpenGraph / product meta tags (`og:title`, `og:image`, `og:url`,
   `product:price:amount`, itemprop=price).

Usage
-----
    python3 scripts/scrape_extended.py                 # JSON to stdout
    python3 scripts/scrape_extended.py --out data.json # JSON to file
    python3 scripts/scrape_extended.py --offline       # fallback data only
    python3 scripts/scrape_extended.py --only adafruit # one source

The JSON is a list of records keyed by PinBridge component id, consumed when
(re)generating `src/data/catalog-extended.ts`.
"""

from __future__ import annotations

import argparse
import html
import json
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import urllib.robotparser
from dataclasses import asdict, dataclass, field
from typing import Any

USER_AGENT = "Mozilla/5.0 (X11; Linux x86_64) PinBridgeCatalogBot/1.0 (+catalog price refresh; low volume)"
TIMEOUT_S = 20
HOST_DELAY_S = 1.5          # min gap between requests to the same host
MAX_RETRIES = 3
BACKOFF_BASE_S = 4.0


# ---------------------------------------------------------------------------
# Targets
# ---------------------------------------------------------------------------

@dataclass
class Target:
    id: str
    source: str                     # Adafruit | Pololu | SparkFun | Seeed | Generic
    url: str | None                 # product page (None => static only)
    fallback_price: float
    fallback_sku: str | None = None
    fallback_image: str | None = None
    expect: str | None = None       # substring that must appear in the scraped title (sanity check)


TARGETS: list[Target] = [
    # --- Robotics & motion -------------------------------------------------
    Target("nema17-stepper-12v", "Pololu", "https://www.pololu.com/product/1200", 19.95, "1200", expect="Stepper"),
    Target("pololu-a4988-stepper-driver", "Pololu", "https://www.pololu.com/product/1182", 8.95, "1182", expect="A4988"),
    Target("tmc2209-silent-stepper-driver", "Generic", None, 7.50, "BTT-TMC2209-V1.3"),
    Target("pololu-l298n-module", "Generic", None, 6.99, "L298N-MOD"),
    Target("bldc-esc-30a-5v-bec", "Generic", None, 14.99, "ESC-30A-BEC"),
    Target("linear-actuator-12v", "Pololu", "https://www.pololu.com/product/2302", 74.95, "2302", expect="LACT2"),
    Target("stepper-28byj48-5v", "Adafruit", "https://www.adafruit.com/product/858", 4.95, "858", expect="Stepper"),
    Target("uln2003-driver-board", "Generic", None, 2.50, "ULN2003-BRD"),
    # --- RF / wireless / buses ----------------------------------------------
    Target("rfm95w-lora-915mhz", "Generic", None, 11.50, "RFM95W-915S2"),
    Target("nrf24l01-transceiver", "Generic", None, 3.50, "NRF24L01P"),
    Target("mcp2515-can-bus-5v", "Seeed", "https://www.seeedstudio.com/CAN-BUS-Shield-V2.html", 25.90, "103030215", expect="CAN"),
    Target("max485-rs485-module", "Generic", None, 2.20, "MAX485-MOD"),
    Target("rc522-rfid-3v3", "Generic", None, 4.50, "RC522-MOD"),
    Target("hc05-bluetooth-uart", "Generic", None, 8.99, "HC-05"),
    # --- Specialised sensors & audio ---------------------------------------
    Target("hx711-load-cell-amp", "SparkFun", "https://www.sparkfun.com/products/13879", 11.50, "SEN-13879", expect="HX711"),
    Target("max98357a-i2s-amp", "Adafruit", "https://www.adafruit.com/product/3006", 5.95, "3006", expect="MAX98357"),
    Target("speaker-4ohm-3w", "Adafruit", "https://www.adafruit.com/product/4445", 1.95, "4445", expect="Speaker"),
    Target("aht20-temp-humidity", "Adafruit", "https://www.adafruit.com/product/4566", 4.50, "4566", expect="AHT20"),
    Target("ens160-air-quality", "SparkFun", "https://www.sparkfun.com/products/20844", 18.95, "SEN-20844", expect="ENS160"),
    Target("apds9960-gesture", "Adafruit", "https://www.adafruit.com/product/3595", 7.50, "3595", expect="APDS9960"),
    Target("hall-effect-a3144", "Generic", None, 0.60, "A3144"),
    Target("ir-receiver-tsop38238", "Adafruit", "https://www.adafruit.com/product/157", 1.95, "157", expect="TSOP38238"),
    Target("fingerprint-r503", "Adafruit", "https://www.adafruit.com/product/4651", 29.95, "4651", expect="R503"),
    Target("mq2-gas-sensor-5v", "Seeed", "https://www.seeedstudio.com/Grove-Gas-Sensor-MQ2.html", 7.90, "101020055", expect="MQ2"),
    # --- Power & industrial -------------------------------------------------
    Target("usb-c-pd-trigger-12v", "Generic", None, 4.99, "PD-TRIG-12V"),
    Target("usb-c-pd-trigger-9v", "Generic", None, 4.99, "PD-TRIG-9V"),
    Target("li-ion-18650-3000mah", "Generic", None, 6.50, "INR18650-30Q"),
    Target("tp4056-usb-c-charger", "Generic", None, 1.20, "TP4056-USBC"),
    Target("solar-panel-6v-2w", "Adafruit", "https://www.adafruit.com/product/200", 29.00, "200", expect="Solar"),
    Target("psu-24v-5a-industrial", "Generic", None, 24.00, "LRS-120-24"),
    Target("pololu-d36v28f5-buck-5v", "Pololu", "https://www.pololu.com/product/3782", 17.95, "3782", expect="D36V28F5"),
    Target("peltier-tec1-12706", "Generic", None, 6.99, "TEC1-12706"),
    Target("ssr-25a-solid-state-relay", "Generic", None, 9.50, "SSR-25DA"),
    Target("i2c-pullup-4k7-module", "Generic", None, 1.50, "I2C-PU-4K7"),
    # --- MCUs ----------------------------------------------------------------
    Target("arduino-mega-2560", "SparkFun", "https://www.sparkfun.com/products/11061", 48.40, "DEV-11061", expect="Mega"),
    Target("esp32-cam-ov2640", "Generic", None, 9.99, "ESP32-CAM"),
    Target("rpi-zero-2-w", "Adafruit", "https://www.adafruit.com/product/5291", 15.00, "5291", expect="Zero 2"),
]


# ---------------------------------------------------------------------------
# HTTP with politeness + backoff
# ---------------------------------------------------------------------------

_last_hit: dict[str, float] = {}
_robots: dict[str, urllib.robotparser.RobotFileParser | None] = {}
_rate_limited_hosts: set[str] = set()


def _robots_allows(url: str) -> bool:
    parts = urllib.parse.urlsplit(url)
    base = f"{parts.scheme}://{parts.netloc}"
    if base not in _robots:
        rp = urllib.robotparser.RobotFileParser()
        try:
            req = urllib.request.Request(base + "/robots.txt", headers={"User-Agent": USER_AGENT})
            with urllib.request.urlopen(req, timeout=TIMEOUT_S) as resp:
                rp.parse(resp.read().decode("utf-8", "replace").splitlines())
            _robots[base] = rp
        except Exception:
            _robots[base] = None        # unreachable robots.txt => assume allowed
    rp = _robots[base]
    return True if rp is None else rp.can_fetch(USER_AGENT, url)


def _throttle(host: str) -> None:
    wait = HOST_DELAY_S - (time.monotonic() - _last_hit.get(host, 0.0))
    if wait > 0:
        time.sleep(wait)
    _last_hit[host] = time.monotonic()


def fetch(url: str) -> tuple[str | None, str]:
    """Return (html, final_url) or (None, reason)."""
    host = urllib.parse.urlsplit(url).netloc
    if host in _rate_limited_hosts:
        return None, "host rate-limited earlier in this run"
    if not _robots_allows(url):
        return None, "disallowed by robots.txt"

    for attempt in range(MAX_RETRIES):
        _throttle(host)
        req = urllib.request.Request(url, headers={
            "User-Agent": USER_AGENT,
            "Accept": "text/html,application/xhtml+xml",
            "Accept-Language": "en-US,en;q=0.8",
        })
        try:
            with urllib.request.urlopen(req, timeout=TIMEOUT_S) as resp:
                body = resp.read().decode(resp.headers.get_content_charset() or "utf-8", "replace")
                return body, resp.geturl()
        except urllib.error.HTTPError as e:
            if e.code in (429, 503):
                retry_after = e.headers.get("Retry-After")
                delay = float(retry_after) if retry_after and retry_after.isdigit() else BACKOFF_BASE_S * (2 ** attempt)
                print(f"  ! {e.code} from {host}, backing off {delay:.0f}s", file=sys.stderr)
                time.sleep(min(delay, 60))
                continue
            return None, f"HTTP {e.code}"
        except (urllib.error.URLError, TimeoutError, OSError) as e:
            if attempt + 1 < MAX_RETRIES:
                time.sleep(BACKOFF_BASE_S * (attempt + 1))
                continue
            return None, f"network error: {e}"
    _rate_limited_hosts.add(host)       # stop hammering this host for the rest of the run
    return None, "rate-limited (retries exhausted)"


# ---------------------------------------------------------------------------
# Parsing
# ---------------------------------------------------------------------------

_JSONLD_RE = re.compile(r'<script[^>]+type=["\']application/ld\+json["\'][^>]*>(.*?)</script>', re.S | re.I)
_META_RE = re.compile(r'<meta\s+[^>]*>', re.I)
_ATTR_RE = re.compile(r'([a-zA-Z:_-]+)\s*=\s*("([^"]*)"|\'([^\']*)\')')
_TITLE_RE = re.compile(r'<title[^>]*>(.*?)</title>', re.S | re.I)


def _iter_jsonld_nodes(obj: Any):
    if isinstance(obj, list):
        for item in obj:
            yield from _iter_jsonld_nodes(item)
    elif isinstance(obj, dict):
        yield obj
        for key in ("@graph", "mainEntity", "itemListElement"):
            if key in obj:
                yield from _iter_jsonld_nodes(obj[key])


def _first(v: Any) -> Any:
    return v[0] if isinstance(v, list) and v else v


def _to_price(v: Any) -> float | None:
    try:
        p = float(str(v).replace(",", "").replace("$", "").strip())
        return p if 0 < p < 100000 else None
    except (TypeError, ValueError):
        return None


def parse_product(page: str) -> dict[str, Any]:
    out: dict[str, Any] = {}

    # 1) JSON-LD Product
    for raw in _JSONLD_RE.findall(page):
        try:
            data = json.loads(raw.strip())
        except json.JSONDecodeError:
            continue
        for node in _iter_jsonld_nodes(data):
            types = node.get("@type")
            types = types if isinstance(types, list) else [types]
            if "Product" not in types:
                continue
            out.setdefault("name", node.get("name"))
            if node.get("sku") is not None:
                out.setdefault("sku", str(node["sku"]))
            img = _first(node.get("image"))
            if isinstance(img, dict):
                img = img.get("url") or img.get("contentUrl")
            if img:
                out.setdefault("image_url", img)
            offers = node.get("offers")
            offer_list = offers if isinstance(offers, list) else [offers] if offers else []
            for off in offer_list:
                if not isinstance(off, dict):
                    continue
                price = _to_price(off.get("price") or off.get("lowPrice"))
                if price and off.get("priceCurrency", "USD") in ("USD", None):
                    out.setdefault("price_usd", price)
                    if off.get("availability"):
                        out.setdefault("availability", str(off["availability"]).rsplit("/", 1)[-1])
                    break

    # 2) meta tags
    meta: dict[str, str] = {}
    for tag in _META_RE.findall(page):
        attrs = {m[0].lower(): html.unescape(m[2] or m[3]) for m in _ATTR_RE.findall(tag)}
        key = attrs.get("property") or attrs.get("name") or attrs.get("itemprop")
        if key and "content" in attrs:
            meta.setdefault(key.lower(), attrs["content"])

    if "price_usd" not in out:
        p = _to_price(meta.get("product:price:amount") or meta.get("price"))
        if p:
            out["price_usd"] = p
    if "image_url" not in out and meta.get("og:image"):
        out["image_url"] = meta["og:image"]
    if meta.get("og:url"):
        out["canonical_url"] = meta["og:url"]
    m = _TITLE_RE.search(page)
    # full haystack for sanity checks (og:title sometimes drops the part number)
    out["_haystack"] = " ".join(filter(None, [out.get("name"), meta.get("og:title"),
                                              html.unescape(m.group(1)) if m else None]))
    if not out.get("name"):
        title = meta.get("og:title")
        if not title:
            m = _TITLE_RE.search(page)
            title = html.unescape(m.group(1)).strip() if m else None
        out["name"] = title
    if out.get("name"):
        out["name"] = re.sub(r"^Pololu - |\s*[:|-]\s*(Adafruit Industries.*|SparkFun Electronics|Seeed Studio)$", "", html.unescape(out["name"])).strip()
    return out


# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------

@dataclass
class Record:
    id: str
    source: str
    status: str                     # live | fallback | static
    price_usd: float
    sku: str | None
    purchase_url: str | None
    image_url: str | None
    scraped_name: str | None = None
    availability: str | None = None
    note: str | None = None
    fetched_at: str = field(default_factory=lambda: time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()))


def scrape_target(t: Target, offline: bool) -> Record:
    base = Record(t.id, t.source, "static" if t.url is None else "fallback", t.fallback_price,
                  t.fallback_sku, t.url, t.fallback_image)
    if t.url is None:
        base.note = "multi-vendor generic module; typical street price"
        return base
    if offline:
        base.note = "offline mode"
        return base

    page, info = fetch(t.url)
    if page is None:
        base.note = info
        return base
    data = parse_product(page)
    if t.expect and t.expect.lower() not in data.get("_haystack", "").lower():
        base.note = f"title sanity check failed: {data.get('name')!r}"
        return base
    if "price_usd" not in data:
        base.note = "no price found in markup"
        base.image_url = data.get("image_url") or base.image_url
        return base

    return Record(
        id=t.id, source=t.source, status="live",
        price_usd=round(data["price_usd"], 2),
        sku=data.get("sku") or t.fallback_sku,
        purchase_url=data.get("canonical_url") or info or t.url,
        image_url=data.get("image_url") or t.fallback_image,
        scraped_name=data.get("name"),
        availability=data.get("availability"),
    )


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--out", help="write JSON here instead of stdout")
    ap.add_argument("--offline", action="store_true", help="skip network, emit fallback data")
    ap.add_argument("--only", help="comma-separated sources to scrape (adafruit,pololu,sparkfun,seeed,generic)")
    args = ap.parse_args()

    only = {s.strip().lower() for s in args.only.split(",")} if args.only else None
    records: list[Record] = []
    for t in TARGETS:
        if only and t.source.lower() not in only:
            continue
        rec = scrape_target(t, args.offline)
        flag = {"live": "OK  ", "fallback": "FALL", "static": "STAT"}[rec.status]
        print(f"[{flag}] {t.source:8} {t.id:32} ${rec.price_usd:<7} {rec.note or rec.scraped_name or ''}", file=sys.stderr)
        records.append(rec)

    counts = {s: sum(r.status == s for r in records) for s in ("live", "fallback", "static")}
    print(f"\n{len(records)} targets: {counts['live']} live, {counts['fallback']} fallback, {counts['static']} static", file=sys.stderr)

    payload = json.dumps([asdict(r) for r in records], indent=2)
    if args.out:
        with open(args.out, "w", encoding="utf-8") as fh:
            fh.write(payload + "\n")
    else:
        print(payload)
    return 0


if __name__ == "__main__":
    sys.exit(main())
