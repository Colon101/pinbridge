#!/usr/bin/env python3
"""
PinBridge — power / bridge / actuator metadata scraper.

Fetches real product metadata (title, price, SKU, canonical URL, image URL)
from Pololu, Adafruit and SparkFun product pages for the parts used in
`src/data/catalog-power.ts`. Electrical specs are NOT scraped — they are
hand-entered from datasheets in the catalog; this script only keeps the
commercial metadata (price / URL / image / SKU) honest.

Parsing strategy (most reliable first):
  1. JSON-LD `Product` blocks  (name, sku, offers.price, image)
  2. OpenGraph / Twitter / `product:price:amount` meta tags
  3. `itemprop="price"` microdata, then a loose `"price": n` regex

Every target carries a hand-checked fallback (title + price), so the script
never fails the whole run: unreachable pages are reported with
`status: "fallback"` and the fallback values. Generic / no-brand parts
(MT3608, LM2596, IRF520 module, RC LiPos…) are marked `status: "generic"`
and are never fetched.

Usage:
  python3 scripts/scrape_power.py                     # JSON to stdout
  python3 scripts/scrape_power.py --out results.json  # JSON to a file
  python3 scripts/scrape_power.py --ts                # print a TS price map
  python3 scripts/scrape_power.py --only adafruit     # one vendor

Only the Python standard library is used.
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
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict, dataclass, field
from datetime import datetime, timezone
from typing import Any, Optional

USER_AGENT = (
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/120.0 Safari/537.36 PinBridgeCatalogBot/1.0"
)
TIMEOUT_S = 20
RETRIES = 2
WORKERS = 6

ADA = "https://www.adafruit.com/product/"
POL = "https://www.pololu.com/product/"
SFE = "https://www.sparkfun.com/products/"


@dataclass
class Target:
    id: str                      # PinBridge component id
    vendor: str                  # adafruit | pololu | sparkfun | generic
    url: str
    fallback_title: str
    fallback_price: float
    sku: Optional[str] = None
    kind: str = ""               # regulator | mosfet | battery | ... (informational)


@dataclass
class Result:
    id: str
    vendor: str
    kind: str
    status: str                  # ok | fallback | generic
    url: str
    title: str
    price_usd: float
    sku: Optional[str] = None
    image_url: Optional[str] = None
    http_status: Optional[int] = None
    error: Optional[str] = None
    sources: list[str] = field(default_factory=list)


# ---------------------------------------------------------------------------
# Target list — product IDs verified against the live stores (2026-12-10).
# ---------------------------------------------------------------------------

TARGETS: list[Target] = [
    # --- Power sources -----------------------------------------------------
    Target("lipo-1s-500mah-jst-ph", "adafruit", ADA + "1578", "Lithium Ion Polymer Battery - 3.7v 500mAh", 7.95, "1578", "battery"),
    Target("lipo-1s-1200mah-jst-ph", "adafruit", ADA + "258", "Lithium Ion Polymer Battery - 3.7v 1200mAh", 9.95, "258", "battery"),
    Target("lipo-1s-150mah-tiny", "adafruit", ADA + "1317", "Lithium Ion Polymer Battery - 3.7v 150mAh", 5.95, "1317", "battery"),
    Target("lipo-1s-1000mah-reversed-trap", "generic", "https://www.amazon.com/s?k=3.7V+1000mAh+lipo+JST+PH+2.0", "Generic RC 3.7V 1000mAh LiPo (reversed JST-PH)", 6.50, None, "battery"),
    Target("lipo-2s-7v4-1500mah", "generic", "https://www.amazon.com/s?k=7.4V+2S+1500mAh+lipo+JST-XH", "Generic 7.4V 2S 1500mAh 20C LiPo", 16.99, None, "battery"),
    Target("lipo-3s-11v1-2200mah", "generic", "https://www.amazon.com/s?k=11.1V+3S+2200mAh+25C+lipo", "Generic 11.1V 3S 2200mAh 25C LiPo", 22.99, None, "battery"),
    Target("usb-c-5v-3a-supply", "adafruit", ADA + "4298", "Official Raspberry Pi Power Supply 5.1V 3A with USB C", 8.74, "4298", "supply"),
    Target("wall-adapter-12v-2a", "generic", "https://www.amazon.com/s?k=12V+2A+power+adapter+5.5mm+barrel", "12V 2A Switching Wall Adapter (5.5x2.1mm barrel)", 9.99, None, "supply"),
    Target("battery-9v-alkaline", "adafruit", ADA + "1321", "Alkaline 9V Battery", 1.50, "1321", "battery"),
    Target("li-ion-18650-2200mah", "adafruit", ADA + "1781", "Lithium Ion Cylindrical Battery - 3.7v 2200mAh", 9.95, "1781", "battery"),
    Target("battery-4xaa-6v", "adafruit", ADA + "830", "4 x AA Battery Holder with On/Off Switch", 2.95, "830", "battery"),
    # --- Regulators ----------------------------------------------------------
    Target("tps65131-split-boost", "adafruit", ADA + "6280", "Adafruit TPS65131 Split Power Supply Boost Converter - +6~15 / -6V~-15V", 7.95, "6280", "regulator"),
    Target("pololu-u3v16f9-boost", "pololu", POL + "4944", "9V Step-Up Voltage Regulator U3V16F9", 7.95, "4944", "regulator"),
    Target("pololu-u3v40f8-boost-8v", "pololu", POL + "2118", "Pololu Adjustable Step-Up/Step-Down Voltage Regulator S7V8A", 9.95, "2118", "regulator"),
    Target("mt3608-boost-adjustable", "generic", "https://www.amazon.com/s?k=MT3608+boost+converter+module", "MT3608 2A Adjustable Boost Converter Module", 1.95, None, "regulator"),
    Target("adafruit-powerboost-1000c", "adafruit", ADA + "2465", "PowerBoost 1000 Charger - Rechargeable 5V Lipo USB Boost @ 1A", 19.95, "2465", "regulator"),
    Target("pololu-d24v10f5-buck-5v", "pololu", POL + "2831", "Pololu 5V, 1A Step-Down Voltage Regulator D24V10F5", 13.95, "2831", "regulator"),
    Target("pololu-d24v10f3-buck-3v3", "pololu", POL + "2830", "Pololu 3.3V, 1A Step-Down Voltage Regulator D24V10F3", 13.95, "2830", "regulator"),
    Target("lm2596-buck-adj", "generic", "https://www.amazon.com/s?k=LM2596+buck+converter+module", "LM2596 3A Adjustable Buck Converter Module", 2.50, None, "regulator"),
    Target("pololu-s7v8f5-buck-boost", "pololu", POL + "2119", "Pololu 5V Step-Up/Step-Down Voltage Regulator S7V7F5", 8.49, "2119", "regulator"),
    Target("ams1117-3v3-ldo", "generic", "https://www.amazon.com/s?k=AMS1117+3.3V+module", "AMS1117 3.3V LDO Regulator Module", 0.99, None, "regulator"),
    Target("tiny-85ma-load-switch", "generic", "https://www.digikey.com/en/products/filter/pmic-power-distribution-switches-load-drivers/726", "Mini 85mA Load Switch Breakout", 1.25, None, "regulator"),
    # --- Drivers & bridges -----------------------------------------------------
    Target("adafruit-mosfet-driver-3v3", "adafruit", ADA + "5648", "Adafruit MOSFET Driver - For Motors, Solenoids, LEDs, etc", 3.95, "5648", "mosfet"),
    Target("sparkfun-mosfet-power-control", "sparkfun", SFE + "12959", "SparkFun MOSFET Power Control Kit", 5.95, "KIT-12959", "mosfet"),
    Target("irf520-mosfet-module-trap", "generic", "https://www.amazon.com/s?k=IRF520+MOSFET+driver+module", "Generic IRF520 MOSFET Driver Module", 1.49, None, "mosfet"),
    Target("sparkfun-bss138-level-shifter", "sparkfun", SFE + "12009", "SparkFun Logic Level Converter - Bi-Directional", 3.95, "BOB-12009", "level_shifter"),
    Target("adafruit-txb0104-level-shifter", "adafruit", ADA + "1875", "TXB0104 Bi-Directional Level Shifter", 3.50, "1875", "level_shifter"),
    Target("adafruit-tca9548a-i2c-mux", "adafruit", ADA + "2717", "TCA9548A I2C Multiplexer", 6.95, "2717", "i2c_mux"),
    Target("adafruit-tb6612-motor-driver", "adafruit", ADA + "2448", "Adafruit TB6612 1.2A DC/Stepper Motor Driver Breakout Board", 6.95, "2448", "motor_driver"),
    Target("pololu-drv8833-motor-driver", "pololu", POL + "2130", "DRV8833 Dual Motor Driver Carrier", 10.95, "2130", "motor_driver"),
    Target("relay-module-5v-opto", "generic", "https://www.amazon.com/s?k=5V+1+channel+relay+module+optocoupler", "5V 1-Channel Optocoupled Relay Module", 2.49, None, "relay"),
    Target("bare-relay-coil-5v", "sparkfun", SFE + "100", "Relay SPDT Sealed", 2.50, "COM-00100", "relay"),
    Target("diode-1n4007-flyback", "sparkfun", SFE + "8589", "Diode Rectifier - 1A, 50V (1N4001)", 0.25, "COM-08589", "passive"),
    Target("resistor-kit-220-10k", "sparkfun", SFE + "10969", "Resistor Kit - 1/4W (500 total)", 9.95, "COM-10969", "passive"),
    # --- Actuators ---------------------------------------------------------------
    Target("sg90-micro-servo", "adafruit", ADA + "169", "Micro servo", 5.95, "169", "actuator"),
    Target("mg996r-metal-servo", "generic", "https://www.amazon.com/s?k=MG996R+servo", "MG996R High-Torque Metal Gear Servo", 9.99, None, "actuator"),
    Target("dc-gearmotor-6v", "pololu", POL + "2367", "100:1 Micro Metal Gearmotor MP 6V", 23.95, "2367", "actuator"),
    Target("dc-motor-12v-high-torque", "generic", "https://www.amazon.com/s?k=JGA25-370+12V+gear+motor", "12V DC Brushed Gear Motor (JGA25-370 class)", 12.99, None, "actuator"),
    Target("solenoid-12v-mini", "adafruit", ADA + "412", "Small Push-Pull Solenoid - 12VDC", 7.50, "412", "actuator"),
    Target("water-pump-5v-mini", "adafruit", ADA + "4546", "Submersible 3V DC Water Pump with 1 Meter Wire - Horizontal Type", 2.95, "4546", "actuator"),
    Target("led-5mm-white-raw", "adafruit", ADA + "754", "Super Bright White 5mm LED (25 pack)", 6.95, "754", "actuator"),
    Target("led-5mm-red-raw", "adafruit", ADA + "297", "Super Bright Red 5mm LED (25 pack)", 8.00, "297", "actuator"),
    Target("high-power-led-3w-cob", "generic", "https://www.amazon.com/s?k=3W+high+power+LED+star+white", "3W High-Power White LED on Star Heatsink", 1.20, None, "actuator"),
    Target("buzzer-5v-active", "adafruit", ADA + "1536", "Buzzer 5V - Breadboard friendly", 0.95, "1536", "actuator"),
    Target("vibration-motor-3v", "adafruit", ADA + "1201", "Vibrating Mini Motor Disc", 1.95, "1201", "actuator"),
    Target("ws2812b-strip-30led", "adafruit", ADA + "1376", "Adafruit NeoPixel Digital RGB LED Strip - White 30 LED", 16.95, "1376", "actuator"),
]


# ---------------------------------------------------------------------------
# Fetch + parse
# ---------------------------------------------------------------------------

def fetch(url: str) -> tuple[int, str, str]:
    """Return (status, final_url, body). Raises on network failure after retries."""
    last_err: Exception | None = None
    for attempt in range(RETRIES + 1):
        try:
            req = urllib.request.Request(
                url,
                headers={
                    "User-Agent": USER_AGENT,
                    "Accept": "text/html,application/xhtml+xml",
                    "Accept-Encoding": "gzip",
                    "Accept-Language": "en-US,en;q=0.9",
                },
            )
            with urllib.request.urlopen(req, timeout=TIMEOUT_S) as resp:
                raw = resp.read()
                if resp.headers.get("Content-Encoding") == "gzip":
                    raw = gzip.decompress(raw)
                charset = resp.headers.get_content_charset() or "utf-8"
                return resp.status, resp.geturl(), raw.decode(charset, errors="replace")
        except urllib.error.HTTPError as e:
            return e.code, url, ""
        except Exception as e:  # noqa: BLE001 — network errors are expected
            last_err = e
            time.sleep(1.0 + attempt)
    raise RuntimeError(f"fetch failed: {last_err}")


def _iter_jsonld(body: str):
    for m in re.finditer(r'<script[^>]+application/ld\+json[^>]*>(.*?)</script>', body, re.S | re.I):
        try:
            data = json.loads(m.group(1).strip())
        except json.JSONDecodeError:
            continue
        stack = [data]
        while stack:
            node = stack.pop()
            if isinstance(node, list):
                stack.extend(node)
            elif isinstance(node, dict):
                if "@graph" in node:
                    stack.append(node["@graph"])
                yield node


def _meta(body: str, *names: str) -> Optional[str]:
    for name in names:
        pat = rf'<meta\s+(?:property|name|itemprop)="{re.escape(name)}"\s+content="([^"]*)"'
        m = re.search(pat, body, re.I) or re.search(
            rf'<meta\s+content="([^"]*)"\s+(?:property|name|itemprop)="{re.escape(name)}"', body, re.I
        )
        if m and m.group(1).strip():
            return html.unescape(html.unescape(m.group(1).strip()))
    return None


def _to_price(v: Any) -> Optional[float]:
    try:
        p = round(float(str(v).replace("$", "").replace(",", "")), 2)
        return p if 0 < p < 10000 else None
    except (TypeError, ValueError):
        return None


def clean_title(title: str) -> str:
    title = html.unescape(title).strip()
    title = re.sub(r"\s*[-|:]\s*(SparkFun Electronics|Adafruit Industries.*)$", "", title)
    title = re.sub(r"^Pololu\s*-\s*", "", title)
    return re.sub(r"\s+", " ", title)


def parse(body: str) -> dict[str, Any]:
    out: dict[str, Any] = {"sources": []}
    for node in _iter_jsonld(body):
        types = node.get("@type")
        types = types if isinstance(types, list) else [types]
        if "Product" not in types:
            continue
        out.setdefault("title", node.get("name"))
        if node.get("sku") is not None:
            out.setdefault("sku", str(node.get("sku")))
        img = node.get("image")
        if isinstance(img, list) and img:
            img = img[0]
        if isinstance(img, dict):
            img = img.get("url")
        if isinstance(img, str):
            out.setdefault("image_url", img)
        offers = node.get("offers")
        offers = offers if isinstance(offers, list) else [offers]
        for off in offers:
            if isinstance(off, dict):
                p = _to_price(off.get("price") or off.get("lowPrice"))
                if p:
                    out.setdefault("price", p)
                    break
        out["sources"].append("json-ld")
        break

    if not out.get("title"):
        t = _meta(body, "og:title", "twitter:title")
        if not t:
            m = re.search(r"<title>(.*?)</title>", body, re.S | re.I)
            t = m.group(1) if m else None
        if t:
            out["title"] = t
            out["sources"].append("meta-title")
    if not out.get("image_url"):
        img = _meta(body, "og:image", "twitter:image:src", "twitter:image")
        if img:
            out["image_url"] = img
            out["sources"].append("meta-image")
    if not out.get("price"):
        p = _to_price(_meta(body, "product:price:amount", "og:price:amount", "price"))
        if p is None:
            m = re.search(r'itemprop="price"\s+content="([0-9.,]+)"', body) or re.search(
                r'"price"\s*:\s*"?([0-9]+(?:\.[0-9]+)?)', body
            )
            p = _to_price(m.group(1)) if m else None
        if p:
            out["price"] = p
            out["sources"].append("meta-price")
    if out.get("title"):
        out["title"] = clean_title(out["title"])
    return out


def scrape_one(t: Target) -> Result:
    base = Result(
        id=t.id, vendor=t.vendor, kind=t.kind, status="generic", url=t.url,
        title=t.fallback_title, price_usd=t.fallback_price, sku=t.sku,
    )
    if t.vendor == "generic":
        return base
    try:
        status, final_url, body = fetch(t.url)
    except RuntimeError as e:
        base.status, base.error = "fallback", str(e)
        return base
    base.http_status = status
    if status != 200 or not body:
        base.status, base.error = "fallback", f"HTTP {status}"
        return base
    data = parse(body)
    if not data.get("title") or "not find" in data["title"].lower() or "not found" in data["title"].lower():
        base.status, base.error = "fallback", "no product metadata on page"
        return base
    base.status = "ok"
    base.url = final_url
    base.title = data["title"]
    base.price_usd = data.get("price") or t.fallback_price
    base.image_url = data.get("image_url")
    base.sku = t.sku or data.get("sku")
    base.sources = data["sources"]
    if not data.get("price"):
        base.error = "price not found; using fallback"
    return base


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------

def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--out", help="write JSON results to this path instead of stdout")
    ap.add_argument("--only", choices=["adafruit", "pololu", "sparkfun", "generic"], help="limit to one vendor")
    ap.add_argument("--ts", action="store_true", help="print a TypeScript price/url map instead of JSON")
    args = ap.parse_args()

    targets = [t for t in TARGETS if not args.only or t.vendor == args.only]
    with ThreadPoolExecutor(WORKERS) as ex:
        results = list(ex.map(scrape_one, targets))

    stats = {
        "total": len(results),
        "ok": sum(r.status == "ok" for r in results),
        "fallback": sum(r.status == "fallback" for r in results),
        "generic": sum(r.status == "generic" for r in results),
        "with_image": sum(bool(r.image_url) for r in results),
        "by_vendor": {v: sum(r.vendor == v for r in results) for v in ("adafruit", "pololu", "sparkfun", "generic")},
    }
    print(
        f"[scrape_power] {stats['ok']}/{stats['total']} live, {stats['fallback']} fallback, "
        f"{stats['generic']} generic, {stats['with_image']} images",
        file=sys.stderr,
    )
    for r in results:
        if r.status == "fallback":
            print(f"  ! {r.id}: {r.error}", file=sys.stderr)

    if args.ts:
        lines = ["export const SCRAPED_POWER_META: Record<string, { title: string; price_usd: number; url: string; image_url?: string; sku?: string }> = {"]
        for r in results:
            entry = {"title": r.title, "price_usd": r.price_usd, "url": r.url}
            if r.image_url:
                entry["image_url"] = r.image_url
            if r.sku:
                entry["sku"] = r.sku
            lines.append(f"  {json.dumps(r.id)}: {json.dumps(entry)},")
        lines.append("};")
        output = "\n".join(lines) + "\n"
    else:
        output = json.dumps(
            {
                "generated_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
                "stats": stats,
                "results": [asdict(r) for r in results],
            },
            indent=2,
        ) + "\n"

    if args.out:
        with open(args.out, "w", encoding="utf-8") as fh:
            fh.write(output)
    else:
        sys.stdout.write(output)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
