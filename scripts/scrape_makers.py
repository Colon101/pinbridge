#!/usr/bin/env python3
"""
PinBridge maker-catalog scraper.

Fetches live product metadata (title, price, canonical URL, image, SKU) for the
parts in `src/data/catalog-core.ts` (plus a few Pololu reference parts used by
the power catalog) from Adafruit, SparkFun, Seeed Studio and Pololu.

Sources, in order of preference per vendor:
  * Adafruit  -> JSON API  https://www.adafruit.com/api/product/{pid}
                 fallback  https://www.adafruit.com/product/{pid} (og/meta tags)
  * SparkFun  -> https://www.sparkfun.com/products/{id} (redirects to the
                 canonical .html page) parsed via JSON-LD / product meta tags
  * Seeed     -> product page, `product:price:amount` + og tags + JSON-LD
  * Pololu    -> https://www.pololu.com/product/{id}, schema.org JSON-LD offer
  * uniLIGHT  -> Odoo shop page (EUR), converted to USD with the live ECB rate
                 from api.frankfurter.app (fallback rate if that is unreachable)
  * Anything else (e.g. PJRC, Arduino store) -> generic og/JSON-LD parser

Every fetch is polite (delay between requests, retries with backoff on 429/5xx)
and degrades gracefully: if a page blocks us, rate-limits us, or the layout
changes, the target is reported with `status: "fallback"` and the curated
fallback values baked into this file are emitted instead, so the catalog build
never breaks because a store is down.

Stdlib only (no pip install needed).

Usage:
    python3 scripts/scrape_makers.py                    # table + JSON to stdout
    python3 scripts/scrape_makers.py --out prices.json  # JSON to a file
    python3 scripts/scrape_makers.py --only adafruit-bme280 rpi-pico-w
    python3 scripts/scrape_makers.py --offline          # skip network, fallbacks only
"""
from __future__ import annotations

import argparse
import gzip
import html
import json
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import asdict, dataclass, field
from typing import Any, Optional

USER_AGENT = (
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/131.0 Safari/537.36 PinBridgeCatalogBot/1.0"
)
TIMEOUT_S = 20
DELAY_S = 0.6  # politeness delay between requests to the same host
RETRIES = 3


# ---------------------------------------------------------------------------
# Targets: catalog id -> where to look it up live, plus fallback values that are
# used verbatim if the live lookup fails.
# ---------------------------------------------------------------------------
@dataclass
class Target:
    id: str
    vendor: str  # adafruit | sparkfun | seeed | pololu | url | none
    ref: str  # pid / product id / full URL
    fallback_price: float
    fallback_name: str
    fallback_url: str
    catalog: str = "core"  # core | reference (used by other catalog files)
    alt: list[tuple[str, str]] = field(default_factory=list)  # secondary sources


def ada(id_: str, pid: int, price: float, name: str, **kw: Any) -> Target:
    return Target(id_, "adafruit", str(pid), price, name,
                  f"https://www.adafruit.com/product/{pid}", **kw)


TARGETS: list[Target] = [
    # --- MCUs ---------------------------------------------------------------
    ada("adafruit-feather-esp32-s3", 5477, 17.50, "Adafruit ESP32-S3 Feather with 4MB Flash 2MB PSRAM"),
    ada("adafruit-feather-rp2040", 4884, 11.95, "Adafruit Feather RP2040"),
    Target("arduino-uno-r3", "sparkfun", "11021", 27.60, "Arduino Uno - R3",
           "https://www.sparkfun.com/arduino-uno-r3.html",
           alt=[("url", "https://store.arduino.cc/products/arduino-uno-rev3")]),
    Target("arduino-uno-r4-wifi", "sparkfun", "https://www.sparkfun.com/arduino-uno-r4-wifi.html",
           27.50, "Arduino Uno R4 WiFi", "https://www.sparkfun.com/arduino-uno-r4-wifi.html",
           alt=[("url", "https://store.arduino.cc/products/uno-r4-wifi")]),
    Target("arduino-nano-v3", "url", "https://store.arduino.cc/products/arduino-nano",
           27.20, "Arduino Nano", "https://store.arduino.cc/products/arduino-nano"),
    ada("rpi-pico-w", 5526, 6.00, "Raspberry Pi Pico W"),
    ada("esp32-devkit-v1", 3269, 15.00, "Espressif ESP32 Development Board - Developer Edition"),
    Target("seeed-xiao-esp32c3", "seeed", "https://www.seeedstudio.com/Seeed-XIAO-ESP32C3-p-5431.html",
           4.90, "Seeed Studio XIAO ESP32C3",
           "https://www.seeedstudio.com/Seeed-XIAO-ESP32C3-p-5431.html"),
    Target("teensy-4-1", "sparkfun", "https://www.sparkfun.com/teensy-4-1.html",
           31.50, "Teensy 4.1", "https://www.pjrc.com/store/teensy41.html",
           alt=[("adafruit", "4622"), ("url", "https://www.pjrc.com/store/teensy41.html")]),
    ada("rpi-5-sbc", 5812, 130.00, "Raspberry Pi 5 - 4 GB RAM"),
    # --- Sensors ------------------------------------------------------------
    ada("adafruit-bme280", 2652, 14.95, "Adafruit BME280 I2C or SPI Temperature Humidity Pressure Sensor"),
    ada("adafruit-bmp390", 4816, 10.95, "Adafruit BMP390 - Precision Barometric Pressure and Altimeter"),
    ada("adafruit-sht40", 4885, 5.95, "Adafruit Sensirion SHT40 Temperature & Humidity Sensor"),
    ada("adafruit-mpu6050", 3886, 12.95, "Adafruit MPU-6050 6-DoF Accel and Gyro Sensor - STEMMA QT Qwiic"),
    ada("adafruit-bno085", 4754, 29.50, "Adafruit 9-DOF Orientation IMU Fusion Breakout - BNO085 (BNO080)"),
    ada("adafruit-vl53l0x", 3317, 14.95, "Adafruit VL53L0X Time of Flight Distance Sensor - ~30 to 1000mm"),
    ada("adafruit-ads1115", 1085, 14.95, "ADS1115 16-Bit ADC - 4 Channel with Programmable Gain Amplifier"),
    ada("adafruit-ina219", 904, 9.95, "INA219 High Side DC Current Sensor Breakout - 26V ±3.2A Max"),
    ada("adafruit-bh1750", 4681, 4.50, "Adafruit BH1750 Light Sensor - STEMMA QT / Qwiic"),
    Target("hc-sr04-ultrasonic", "sparkfun", "13959", 5.25, "Ultrasonic Distance Sensor - 5V (HC-SR04)",
           "https://www.sparkfun.com/ultrasonic-distance-sensor-hc-sr04.html",
           alt=[("adafruit", "3942")]),
    ada("ds18b20-temp", 374, 3.95, "DS18B20 Digital temperature sensor + extras"),
    ada("adafruit-ultimate-gps", 746, 29.95, "Adafruit Ultimate GPS Breakout - 66 channel w/10 Hz updates"),
    # SparkFun retired the MAX30105 (product 14045); the URL redirects to its
    # Qwiic successor (MAX30101, SEN-16474) which keeps the same 0x57 address.
    Target("sparkfun-max30105", "sparkfun", "14045", 34.39,
           "SparkFun Photodetector Breakout - MAX30101 (Qwiic)",
           "https://www.sparkfun.com/sparkfun-photodetector-breakout-max30101-qwiic.html"),
    Target("sparkfun-soil-moisture", "sparkfun", "13322", 6.55, "SparkFun Soil Moisture Sensor",
           "https://www.sparkfun.com/sparkfun-soil-moisture-sensor.html"),
    ada("pir-hc-sr501", 189, 9.95, "PIR (motion) sensor"),
    Target("generic-bme280-3v3", "none", "", 3.50, "Generic GY-BME280 3.3V breakout (purple, no regulator)",
           "https://www.aliexpress.com/w/wholesale-gy-bme280-3.3.html"),
    # --- Displays -----------------------------------------------------------
    Target("ssd1306-oled-128x64-3v3", "none", "", 4.50, "Generic 0.96in SSD1306 128x64 I2C OLED (3.3V)",
           "https://www.aliexpress.com/w/wholesale-ssd1306-0.96-oled-i2c.html"),
    ada("adafruit-oled-128x64-stemma", 938, 19.95, "Monochrome 1.3\" 128x64 OLED graphic display - STEMMA QT / Qwiic"),
    ada("adafruit-st7789-tft-1-3", 4313, 16.95, "Adafruit 1.3\" 240x240 Wide Angle TFT LCD Display with MicroSD"),
    ada("adafruit-epaper-2-13", 4947, 19.95, "Adafruit 2.13\" 250x122 Tri-Color eInk / ePaper Display with SRAM"),
    Target("lcd-1602-i2c-5v", "none", "", 6.50, "Generic 1602 LCD with PCF8574 I2C backpack (5V)",
           "https://www.aliexpress.com/w/wholesale-1602-lcd-i2c.html"),
    ada("neopixel-ring-12", 1643, 8.95, "NeoPixel Ring - 12 x 5050 RGB LED with Integrated Drivers"),
    ada("adafruit-7seg-ht16k33", 878, 9.95, "Adafruit 0.56\" 4-Digit 7-Segment Display with I2C Backpack - Red"),
    # --- Inputs -------------------------------------------------------------
    ada("tactile-button-6mm", 1489, 4.95, "Tactile Switch Buttons (6mm slim) x 20 pack"),
    ada("spdt-slide-switch", 805, 0.95, "Breadboard-friendly SPDT Slide Switch"),
    ada("rotary-encoder-ec11", 377, 4.50, "Rotary Encoder + Extras"),
    ada("adafruit-joystick-2axis", 512, 5.95, "Analog 2-axis Thumb Joystick with Select Button + Breakout Board"),
    ada("adafruit-mpr121-touch", 1982, 7.95, "Adafruit 12-Key Capacitive Touch Sensor Breakout - MPR121"),
    # --- Mechanical / spotlight / bridges ----------------------------------
    Target("unilight-10mm-echo-spotlight", "unilight", "https://www.unilight.at/en/shop/10mm-eco-spotlight-1wx2-short-212",
           24.90, "uniLIGHT 10mm ECO-Spotlight, 1Wx2, SHORT",
           "https://www.unilight.at/en/shop/10mm-eco-spotlight-1wx2-short-212"),
    Target("aluminum-tube-10mm-id", "none", "", 3.50, "6061 Aluminum Tube 12mm OD x 10mm ID",
           "https://www.mcmaster.com/aluminum-tubing/"),
    Target("aluminum-tube-10-5mm-id", "none", "", 7.90, "Machined Aluminum Spotlight Housing 10.5mm ID",
           "https://www.mcmaster.com/aluminum-tubing/"),
    Target("perfboard-50x70-254mm", "none", "", 1.20, "Double-sided FR4 perfboard 50x70mm, 2.54mm pitch",
           "https://www.aliexpress.com/w/wholesale-double-sided-pcb-50x70.html"),
    ada("breadboard-half-400", 64, 4.95, "Half Sized Premium Breadboard - 400 Tie Points"),
    Target("jst-ph-to-xh-adapter", "none", "", 2.50, "JST-PH 2-pin to JST-XH 2-pin adapter cable",
           "https://www.aliexpress.com/w/wholesale-jst-ph-to-jst-xh-adapter.html"),
    ada("stemma-qt-cable-100mm", 4210, 0.95, "STEMMA QT / Qwiic JST SH 4-pin Cable - 100mm Long"),
    ada("microsd-breakout-spi", 254, 7.50, "MicroSD card breakout board+"),
    # --- Pololu / Seeed reference parts (consumed by the power/driver catalog) -
    Target("pololu-d24v50f5", "pololu", "2851", 32.95, "Pololu 5V, 5A Step-Down Voltage Regulator D24V50F5",
           "https://www.pololu.com/product/2851", catalog="reference"),
    Target("pololu-drv8833", "pololu", "2130", 10.95, "DRV8833 Dual Motor Driver Carrier",
           "https://www.pololu.com/product/2130", catalog="reference"),
    Target("pololu-s7v7f5", "pololu", "2119", 8.49, "Pololu 5V Step-Up/Step-Down Voltage Regulator S7V7F5",
           "https://www.pololu.com/product/2119", catalog="reference"),
    Target("seeed-grove-ultrasonic", "seeed", "https://www.seeedstudio.com/Grove-Ultrasonic-Distance-Sensor.html",
           4.50, "Grove - Ultrasonic Distance Sensor",
           "https://www.seeedstudio.com/Grove-Ultrasonic-Distance-Sensor.html", catalog="reference"),
]


# ---------------------------------------------------------------------------
# HTTP
# ---------------------------------------------------------------------------
class FetchError(Exception):
    pass


_last_hit: dict[str, float] = {}


def http_get(url: str) -> tuple[str, str]:
    """GET `url`, returning (final_url, body). Retries 429/5xx with backoff."""
    host = urllib.parse.urlsplit(url).netloc
    wait = DELAY_S - (time.time() - _last_hit.get(host, 0))
    if wait > 0:
        time.sleep(wait)
    last_err: Optional[Exception] = None
    for attempt in range(RETRIES):
        req = urllib.request.Request(url, headers={
            "User-Agent": USER_AGENT,
            "Accept": "text/html,application/json;q=0.9,*/*;q=0.8",
            "Accept-Encoding": "gzip",
            "Accept-Language": "en-US,en;q=0.8",
        })
        try:
            with urllib.request.urlopen(req, timeout=TIMEOUT_S) as resp:
                raw = resp.read()
                if resp.headers.get("Content-Encoding") == "gzip":
                    raw = gzip.decompress(raw)
                _last_hit[host] = time.time()
                charset = resp.headers.get_content_charset() or "utf-8"
                return resp.geturl(), raw.decode(charset, errors="replace")
        except urllib.error.HTTPError as e:
            _last_hit[host] = time.time()
            last_err = e
            if e.code in (429, 500, 502, 503, 504):
                retry_after = e.headers.get("Retry-After")
                delay = float(retry_after) if retry_after and retry_after.isdigit() else 2 ** attempt * 1.5
                time.sleep(min(delay, 15))
                continue
            raise FetchError(f"HTTP {e.code}") from e  # 403/404: blocked or gone
        except (urllib.error.URLError, TimeoutError, OSError) as e:
            last_err = e
            time.sleep(2 ** attempt)
    raise FetchError(f"network: {last_err}")


# ---------------------------------------------------------------------------
# Parsers
# ---------------------------------------------------------------------------
def _meta(page: str, key: str) -> Optional[str]:
    for pat in (
        rf'<meta[^>]+(?:property|name)=["\']{re.escape(key)}["\'][^>]*content=["\']([^"\']*)["\']',
        rf'<meta[^>]+content=["\']([^"\']*)["\'][^>]*(?:property|name)=["\']{re.escape(key)}["\']',
    ):
        m = re.search(pat, page, re.I)
        if m:
            return html.unescape(m.group(1)).strip()
    return None


def _jsonld_products(page: str) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for block in re.findall(r'<script[^>]+application/ld\+json[^>]*>(.*?)</script>', page, re.S | re.I):
        try:
            data = json.loads(block.strip())
        except json.JSONDecodeError:
            continue
        stack = data if isinstance(data, list) else [data]
        while stack:
            node = stack.pop()
            if isinstance(node, dict):
                if node.get("@type") == "Product" or node.get("@type") == ["Product"]:
                    out.append(node)
                stack.extend(v for v in node.values() if isinstance(v, (dict, list)))
            elif isinstance(node, list):
                stack.extend(node)
    return out


def _price_from_offers(offers: Any) -> Optional[float]:
    if isinstance(offers, list):
        prices = [p for p in (_price_from_offers(o) for o in offers) if p is not None]
        return min(prices) if prices else None
    if isinstance(offers, dict):
        for k in ("price", "lowPrice"):
            if offers.get(k) not in (None, ""):
                try:
                    return float(offers[k])
                except (TypeError, ValueError):
                    pass
    return None


def parse_generic(final_url: str, page: str) -> dict[str, Any]:
    """og/meta + JSON-LD parser shared by SparkFun, Seeed, Pololu and others."""
    rec: dict[str, Any] = {}
    prods = _jsonld_products(page)
    prod = prods[0] if prods else {}
    title = _meta(page, "og:title") or prod.get("name")
    if not title:
        m = re.search(r"<title>([^<]+)</title>", page, re.I)
        title = html.unescape(m.group(1)).strip() if m else None
    if title:
        rec["name"] = re.sub(r"\s*[-|]\s*(SparkFun Electronics|Seeed Studio)\s*$", "", title).strip()
    price = _meta(page, "product:price:amount") or _meta(page, "og:price:amount")
    if price:
        try:
            rec["price_usd"] = float(price)
        except ValueError:
            pass
    if "price_usd" not in rec and prod:
        p = _price_from_offers(prod.get("offers"))
        if p is not None:
            rec["price_usd"] = p
    img = _meta(page, "og:image") or (prod.get("image") if isinstance(prod.get("image"), str) else None)
    if isinstance(prod.get("image"), list) and not img:
        img = prod["image"][0]
    if img:
        rec["image_url"] = img
    sku = prod.get("sku") or prod.get("mpn")
    if sku:
        rec["sku"] = str(sku)
    rec["purchase_url"] = _meta(page, "og:url") or final_url
    return rec


def fetch_adafruit(pid: str) -> dict[str, Any]:
    try:
        _, body = http_get(f"https://www.adafruit.com/api/product/{pid}")
        d = json.loads(body)
        if not isinstance(d, dict) or not d.get("product_name"):
            raise FetchError("api: empty payload")
        return {
            "name": html.unescape(d["product_name"]).strip(),
            "price_usd": float(d["product_price"]),
            "purchase_url": d.get("product_url") or f"https://www.adafruit.com/product/{pid}",
            "image_url": d.get("product_image"),
            "sku": f"ADA{pid}",
            "discontinued": (d.get("discontinue_status") or "None") != "None",
            "source": "adafruit-api",
        }
    except (FetchError, ValueError, KeyError) as api_err:
        # Fall back to the HTML product page.
        final_url, page = http_get(f"https://www.adafruit.com/product/{pid}")
        rec = parse_generic(final_url, page)
        rec.setdefault("sku", f"ADA{pid}")
        rec["source"] = f"adafruit-html (api failed: {api_err})"
        return rec


def fetch_sparkfun(ref: str) -> dict[str, Any]:
    url = ref if ref.startswith("http") else f"https://www.sparkfun.com/products/{ref}"
    final_url, page = http_get(url)
    if "Page not found" in page[:20000]:
        raise FetchError("404 page")
    rec = parse_generic(final_url, page)
    m = re.search(r'"sku"\s*:\s*"([A-Z]{2,4}-\d{4,6})"', page)
    if m:
        rec["sku"] = m.group(1)
    if not ref.startswith("http") and ref not in rec.get("sku", ""):
        rec["redirected"] = True  # retired product -> successor page
    rec["source"] = "sparkfun-html"
    return rec


def fetch_seeed(ref: str) -> dict[str, Any]:
    final_url, page = http_get(ref)
    rec = parse_generic(final_url, page)
    rec["source"] = "seeed-html"
    return rec


def fetch_pololu(ref: str) -> dict[str, Any]:
    final_url, page = http_get(f"https://www.pololu.com/product/{ref}")
    rec = parse_generic(final_url, page)
    rec.setdefault("sku", f"POLOLU-{ref}")
    if not rec["sku"].startswith("POLOLU"):
        rec["sku"] = f"POLOLU-{rec['sku']}"
    rec["source"] = "pololu-jsonld"
    return rec


def fetch_url(ref: str) -> dict[str, Any]:
    final_url, page = http_get(ref)
    rec = parse_generic(final_url, page)
    rec["source"] = f"generic:{urllib.parse.urlsplit(final_url).netloc}"
    return rec


EUR_USD_FALLBACK = 1.08
_eur_usd: Optional[float] = None


def eur_to_usd() -> tuple[float, str]:
    global _eur_usd
    if _eur_usd is None:
        try:
            _, body = http_get("https://api.frankfurter.app/latest?from=EUR&to=USD")
            _eur_usd = float(json.loads(body)["rates"]["USD"])
            return _eur_usd, "ECB live"
        except Exception:
            _eur_usd = EUR_USD_FALLBACK
            return _eur_usd, "fallback"
    return _eur_usd, "ECB live" if _eur_usd != EUR_USD_FALLBACK else "fallback"


def fetch_unilight(ref: str) -> dict[str, Any]:
    final_url, page = http_get(ref)
    rec = parse_generic(final_url, page)
    m = re.search(r'oe_currency_value">\s*([0-9]+(?:[.,][0-9]{2})?)', page)
    if not m:
        raise FetchError("no price on page")
    eur = float(m.group(1).replace(",", "."))
    rate, how = eur_to_usd()
    rec["price_usd"] = round(eur * rate, 2)
    text = re.sub(r"\s+", " ", html.unescape(re.sub(r"<[^>]+>", " ", page)))
    specs = {k: re.search(p, text) for k, p in {
        "voltage": r"Voltage:\s*([0-9.]+\s*V)", "current": r"Current:\s*([0-9.]+\s*A)",
        "dimensions": r"Dimensions:\s*(D[0-9.]+x[0-9.]+mm)", "weight": r"Weight:\s*([0-9.]+\s*g)"}.items()}
    rec["spec_note"] = "listed EUR %.2f (x%.4f %s)" % (eur, rate, how) + "".join(
        f"; {k}={v.group(1)}" for k, v in specs.items() if v)
    rec["sku"] = "UNILIGHT-" + ref.rstrip("/").rsplit("-", 1)[-1]
    rec["source"] = "unilight-odoo"
    return rec


FETCHERS = {
    "adafruit": fetch_adafruit,
    "sparkfun": fetch_sparkfun,
    "seeed": fetch_seeed,
    "pololu": fetch_pololu,
    "unilight": fetch_unilight,
    "url": fetch_url,
}


# ---------------------------------------------------------------------------
# Driver
# ---------------------------------------------------------------------------
@dataclass
class Result:
    id: str
    catalog: str
    status: str  # live | fallback | static
    vendor: str
    name: str
    price_usd: float
    purchase_url: str
    image_url: Optional[str] = None
    sku: Optional[str] = None
    source: Optional[str] = None
    notes: list[str] = field(default_factory=list)


def scrape(t: Target, offline: bool) -> Result:
    base = Result(t.id, t.catalog, "static" if t.vendor == "none" else "fallback", t.vendor,
                  t.fallback_name, t.fallback_price, t.fallback_url)
    if t.vendor == "none":
        base.notes.append("no public live listing; curated static values")
        return base
    if offline:
        base.notes.append("offline mode")
        return base
    for vendor, ref in [(t.vendor, t.ref), *t.alt]:
        try:
            rec = FETCHERS[vendor](ref)
        except FetchError as e:
            base.notes.append(f"{vendor}:{ref[:60]} -> {e}")
            continue
        except Exception as e:  # layout change etc. — never crash the run
            base.notes.append(f"{vendor}:{ref[:60]} -> parse error {type(e).__name__}: {e}")
            continue
        if rec.get("price_usd") is None or not rec.get("name"):
            base.notes.append(f"{vendor}:{ref[:60]} -> missing price/name")
            continue
        r = Result(t.id, t.catalog, "live", vendor, rec["name"], round(float(rec["price_usd"]), 2),
                   rec.get("purchase_url") or t.fallback_url, rec.get("image_url"), rec.get("sku"),
                   rec.get("source"), base.notes)
        if rec.get("discontinued"):
            r.notes.append("vendor marks this listing discontinued")
        if rec.get("spec_note"):
            r.notes.append(rec["spec_note"])
        if rec.get("redirected"):
            r.notes.append("original product retired; redirected to successor")
        return r
    return base


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--out", help="write JSON results to this path (default: stdout)")
    ap.add_argument("--only", nargs="*", help="limit to these catalog ids")
    ap.add_argument("--offline", action="store_true", help="skip network; emit fallback values")
    args = ap.parse_args()

    targets = [t for t in TARGETS if not args.only or t.id in args.only]
    results: list[Result] = []
    for t in targets:
        r = scrape(t, args.offline)
        results.append(r)
        flag = {"live": "LIVE", "fallback": "FALL", "static": "STAT"}[r.status]
        print(f"[{flag}] {r.id:<30} ${r.price_usd:>7.2f}  {r.sku or '-':<12} {r.name[:60]}"
              + (f"   ({'; '.join(r.notes)})" if r.notes else ""), file=sys.stderr)

    live = sum(r.status == "live" for r in results)
    fb = sum(r.status == "fallback" for r in results)
    st = sum(r.status == "static" for r in results)
    by_vendor: dict[str, int] = {}
    for r in results:
        if r.status == "live":
            by_vendor[r.vendor] = by_vendor.get(r.vendor, 0) + 1
    print(f"\n{live} live / {fb} fallback / {st} static of {len(results)} targets; live by vendor: {by_vendor}",
          file=sys.stderr)

    payload = {
        "scraped_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "summary": {"live": live, "fallback": fb, "static": st, "live_by_vendor": by_vendor},
        "parts": [asdict(r) for r in results],
    }
    text = json.dumps(payload, indent=2, ensure_ascii=False)
    if args.out:
        with open(args.out, "w", encoding="utf-8") as f:
            f.write(text + "\n")
    else:
        print(text)
    return 0


if __name__ == "__main__":
    sys.exit(main())
