#!/usr/bin/env python3
"""
PinBridge Massive 100%-Free Multi-Source Catalog Harvester.

Harvests thousands of real, buyable, configurable electronic components from
100% free public sources using ONLY the Python 3 standard library (no pip
dependencies — safe for free weekly GitHub Actions cron runs):

  - Source A: Parametrek Flashlights (http://flashlights.parametrek.com/flashlights.now.json)
  - Source B: Parametrek Batteries   (http://batteries.parametrek.com/batteries.now.json)
  - Source C: Adafruit Active API    (https://www.adafruit.com/api/products)
  - Source D: JLCSearch / LCSC       (https://jlcsearch.tscircuit.com/<ep>/list.json)
  - Source E: Pololu Compare Tables  (https://www.pololu.com/search/compare/<cat>)

Outputs compact JSON to `src/data/generated-catalog.json` (default).
If any individual source fails or times out, previously harvested parts from
that source in the existing output file are preserved cleanly.

Usage:
  python3 scripts/harvest_catalog.py
  python3 scripts/harvest_catalog.py --quick
  python3 scripts/harvest_catalog.py --sources parametrek_flashlights,adafruit
"""

from __future__ import annotations

import argparse
import gzip
import html as html_lib
import json
import math
import os
import re
import sys
import time
import urllib.error
import urllib.request
from collections import Counter
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path
from typing import Any, Optional

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_OUT = ROOT / "src" / "data" / "generated-catalog.json"

USER_AGENT = (
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 PinBridgeHarvester/1.0"
)

ALL_SOURCES = [
    "parametrek_flashlights",
    "parametrek_batteries",
    "adafruit",
    "lcsc",
    "pololu",
]

# ---------------------------------------------------------------------------
# Generic helpers
# ---------------------------------------------------------------------------


def fetch_bytes(url: str, timeout: int = 25, retries: int = 2, backoff: float = 2.0) -> bytes:
    last_err: Optional[Exception] = None
    for attempt in range(retries + 1):
        try:
            req = urllib.request.Request(
                url,
                headers={
                    "User-Agent": USER_AGENT,
                    "Accept": "application/json,text/html,*/*;q=0.8",
                    "Accept-Encoding": "gzip, identity",
                    "Accept-Language": "en-US,en;q=0.9",
                },
            )
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                raw = resp.read()
                if resp.headers.get("Content-Encoding", "").lower() == "gzip":
                    raw = gzip.decompress(raw)
                return raw
        except urllib.error.HTTPError as e:
            last_err = e
            if e.code in (429, 500, 502, 503, 504) and attempt < retries:
                wait = backoff * (2 ** attempt)
                time.sleep(wait)
                continue
            raise
        except Exception as e:
            last_err = e
            if attempt < retries:
                time.sleep(backoff * (attempt + 1))
                continue
            raise
    raise last_err or RuntimeError(f"Failed to fetch {url}")


def fetch_text(url: str, timeout: int = 25, retries: int = 2, backoff: float = 2.0) -> str:
    return fetch_bytes(url, timeout=timeout, retries=retries, backoff=backoff).decode("utf-8", errors="replace")


def fetch_json(url: str, timeout: int = 25, retries: int = 2, backoff: float = 2.0) -> Any:
    return json.loads(fetch_text(url, timeout=timeout, retries=retries, backoff=backoff))


def slugify(text: str, max_len: int = 48) -> str:
    s = re.sub(r"[^a-z0-9]+", "-", (text or "").lower()).strip("-")
    return s[:max_len].strip("-") or "part"


def clean_str(val: Any) -> str:
    if val is None:
        return ""
    s = str(val)
    s = html_lib.unescape(s)
    s = s.replace("\u00ad", "").replace("\u00a0", " ")
    return re.sub(r"\s+", " ", s).strip()


def first_float(val: Any) -> Optional[float]:
    if val is None or val == "":
        return None
    if isinstance(val, (int, float)):
        if math.isnan(val) or math.isinf(val):
            return None
        return float(val)
    if isinstance(val, list):
        for item in val:
            f = first_float(item)
            if f is not None:
                return f
        return None
    m = re.search(r"-?\d+(?:\.\d+)?", str(val).replace(",", ""))
    if m:
        try:
            return float(m.group(0))
        except ValueError:
            return None
    return None


def max_float_in_list(val: Any) -> Optional[float]:
    if isinstance(val, (int, float)):
        return float(val) if not math.isnan(val) else None
    if isinstance(val, list):
        nums = [first_float(x) for x in val]
        nums = [n for n in nums if n is not None]
        return max(nums) if nums else None
    return first_float(val)


def clamp(v: float, lo: float, hi: float) -> float:
    return max(lo, min(hi, v))


def shorten(text: str, max_len: int = 38) -> str:
    t = clean_str(text)
    if len(t) <= max_len:
        return t
    return t[: max_len - 1].rstrip(" -/,(") + "…"


def compact_dict(d: Any) -> Any:
    """Recursively strip None, false optional flags, and empty containers."""
    if isinstance(d, dict):
        out = {}
        for k, v in d.items():
            if v is None:
                continue
            if v is False and k in ("breadboard_friendly", "five_v_tolerant", "adjustable", "is_inductive", "requires_current_limiting"):
                continue
            cv = compact_dict(v)
            if cv == "" and k not in ("description", "purchase_url", "name", "short_name", "manufacturer"):
                continue
            if cv == [] and k not in ("supported_sdks", "dimensions_mm"):
                continue
            if cv == {}:
                continue
            out[k] = cv
        return out
    if isinstance(d, list):
        return [compact_dict(x) for x in d if x is not None]
    return d


def load_curated_ids_and_urls() -> tuple[set[str], set[str], set[str]]:
    """Read curated TS catalog files to avoid ID / product-ID duplicates."""
    curated_ids: set[str] = set()
    curated_ada_pids: set[str] = set()
    curated_pololu_pids: set[str] = set()
    for p in (ROOT / "src" / "data").glob("catalog-*.ts"):
        try:
            txt = p.read_text(encoding="utf-8", errors="ignore")
            curated_ids.update(re.findall(r"\bid:\s*['\"]([^'\"]+)['\"]", txt))
            curated_ada_pids.update(re.findall(r"adafruit\.com/product/(\d+)", txt))
            curated_pololu_pids.update(re.findall(r"pololu\.com/product/(\d+)", txt))
        except Exception:
            pass
    return curated_ids, curated_ada_pids, curated_pololu_pids


# ---------------------------------------------------------------------------
# Source A: Parametrek Flashlights
# ---------------------------------------------------------------------------


def parse_flashlight_battery(batteries: list[str]) -> tuple[float, float, float, str]:
    """Map Parametrek battery list into (min_v, max_v, nominal_v, primary_label)."""
    clean_bats = [clean_str(b) for b in batteries if clean_str(b) and not str(b).startswith("//")]
    if not clean_bats:
        return 3.0, 4.2, 3.7, "Li-Ion"

    primary = clean_bats[0]
    b = primary.lower()
    m_cnt = re.match(r"^(\d+)\s*x\s*(.+)$", b)
    count = int(m_cnt.group(1)) if m_cnt else 1
    chem = m_cnt.group(2).strip() if m_cnt else b

    # Cap series count realistically for multi-cell lights (many 4x+ lights run parallel/2S)
    eff_count = min(count, 4)

    li_ion_tokens = (
        "18650", "21700", "14500", "26650", "16340", "18350", "10440", "10180",
        "26800", "16650", "18500", "20700", "26350", "32650", "46950", "lipo",
        "li-ion", "built-in", "usb", "rcr123", "proprietary", "pack",
    )
    if any(t in chem for t in li_ion_tokens):
        # 1x -> 3.0-4.2 (3.7), 2x -> 6.0-8.4 (7.4), etc.
        s = min(eff_count, 2) if count >= 3 and "built-in" not in chem else eff_count
        if count == 2:
            s = 2
        elif count == 1:
            s = 1
        return round(3.0 * s, 2), round(4.2 * s, 2), round(3.7 * s, 2), primary

    if re.search(r"\b(aa|aaa|aaaa|c|d|nimh)\b", chem):
        return round(0.9 * eff_count, 2), round(1.5 * eff_count, 2), round(1.2 * eff_count, 2), primary

    if any(t in chem for t in ("cr123", "cr2", "cr2016", "cr2032", "cr2025", "cr1616", "cr1620", "cr1632", "lithium")):
        return round(2.0 * eff_count, 2), round(3.2 * eff_count, 2), round(3.0 * eff_count, 2), primary

    if any(t in chem for t in ("lr44", "lr41", "ag13", "ag3", "lr1", "a23", "alkaline")):
        if "a23" in chem:
            return 9.0, 12.6, 12.0, primary
        return round(1.0 * eff_count, 2), round(1.5 * eff_count, 2), round(1.5 * eff_count, 2), primary

    if "9v" in chem:
        return 6.0, 9.6, 9.0, primary

    return 3.0, 4.2, 3.7, primary


def harvest_parametrek_flashlights(quick: bool = False) -> list[dict[str, Any]]:
    url = "http://flashlights.parametrek.com/flashlights.now.json"
    payload = fetch_json(url, timeout=30)
    head = payload.get("head", [])
    data = payload.get("data", [])
    idx = {name: i for i, name in enumerate(head)}

    def col(row: list[Any], name: str, default: Any = None) -> Any:
        i = idx.get(name)
        if i is None or i >= len(row):
            return default
        return row[i]

    out: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    rows = data[:250] if quick else data

    for row in rows:
        model = clean_str(col(row, "model"))
        brand = clean_str(col(row, "brand"))
        if not model or not brand:
            continue

        types = [clean_str(x) for x in (col(row, "type") or []) if clean_str(x) and not str(x).startswith("//")]
        leds = [clean_str(x) for x in (col(row, "led") or []) if clean_str(x) and not str(x).startswith("//")]
        bats = [clean_str(x) for x in (col(row, "battery") or []) if clean_str(x) and not str(x).startswith("//")]
        switches = [clean_str(x) for x in (col(row, "switch") or []) if clean_str(x) and not str(x).startswith("//")]
        envs = [clean_str(x) for x in (col(row, "environment") or []) if clean_str(x) and not str(x).startswith("//")]
        feats = [clean_str(x) for x in (col(row, "features") or []) if clean_str(x) and not str(x).startswith("//")]

        min_v, max_v, nom_v, primary_bat = parse_flashlight_battery(bats)

        lumens = max_float_in_list(col(row, "lumens"))
        if not lumens or lumens <= 0:
            modes = col(row, "modes") or []
            mode_str = " ".join(str(m) for m in modes) if isinstance(modes, list) else str(modes)
            m_lum = re.findall(r"(\d+(?:\.\d+)?)\s*lum", mode_str, re.I)
            lumens = max((float(x) for x in m_lum), default=120.0)

        watts = max(0.2, lumens / 100.0)
        max_curr = int(clamp(round((watts / max(nom_v, 0.9)) * 1000.0), 20, 12000))
        typ_curr = max(10, round(max_curr * 0.35))

        length = first_float(col(row, "length")) or 100.0
        bezel = first_float(col(row, "bezel_size"))
        body = first_float(col(row, "body_size"))
        diam = first_float(col(row, "diam"))
        outer_d = bezel or body or diam or 24.0
        weight = first_float(col(row, "weight")) or 85.0
        throw_m = first_float(col(row, "throw"))
        price = first_float(col(row, "price"))
        price_usd = round(price, 2) if price and price > 0 else 0.0

        purchase_links = col(row, "purchase") or []
        info_links = col(row, "info") or []
        purchase_url = ""
        for lst in (purchase_links, info_links):
            if isinstance(lst, list):
                for u in lst:
                    if isinstance(u, str) and u.startswith("http"):
                        purchase_url = u
                        break
            if purchase_url:
                break
        if not purchase_url:
            purchase_url = "http://flashlights.parametrek.com/"

        base_id = f"fl-{slugify(brand, 20)}-{slugify(model, 32)}"
        cid = base_id
        n = 2
        while cid in seen_ids:
            cid = f"{base_id}-{n}"
            n += 1
        seen_ids.add(cid)

        full_name = f"{brand} {model}" if not model.lower().startswith(brand.lower()) else model

        desc_parts = [f"{int(round(lumens))} lm LED flashlight"]
        if throw_m and throw_m > 0:
            desc_parts.append(f"{int(round(throw_m))}m throw")
        if leds:
            desc_parts.append(f"LED: {leds[0]}")
        if bats:
            desc_parts.append(f"Battery: {', '.join(bats[:2])}")
        if switches:
            desc_parts.append(f"Switch: {', '.join(switches[:2])}")
        if envs:
            desc_parts.append(", ".join(envs[:2]))
        if types:
            desc_parts.append(f"Type: {', '.join(types[:3])}")
        description = ". ".join(desc_parts) + "."

        tags = ["flashlight", "spotlight", brand.lower()]
        for lst in (types, leds, bats, envs[:2]):
            for item in lst[:4]:
                t = item.lower()
                if t and t not in tags:
                    tags.append(t)

        specs_meta: dict[str, Any] = {
            "lumens": int(round(lumens)),
            "battery": primary_bat,
        }
        if throw_m and throw_m > 0:
            specs_meta["throw_m"] = int(round(throw_m))
        if leds:
            specs_meta["led"] = leds[0]
        if switches:
            specs_meta["switch"] = switches[0]
        if envs:
            specs_meta["ip_rating"] = envs[0]
        if feats:
            specs_meta["features"] = ", ".join(feats[:4])

        part = compact_dict({
            "id": cid,
            "name": full_name,
            "short_name": shorten(full_name, 34),
            "manufacturer": brand,
            "category": "actuator",
            "subcategory": "flashlight",
            "description": description,
            "price_usd": price_usd,
            "purchase_url": purchase_url,
            "source_badge": "Parametrek",
            "power_in": {
                "min_v": min_v,
                "max_v": max_v,
                "nominal_v": nom_v,
                "typical_current_ma": typ_curr,
                "max_current_ma": max_curr,
                "accepts_raw_battery": True,
            },
            "mechanical": {
                "dimensions_mm": [round(length, 1), round(outer_d, 1), round(outer_d, 1)],
                "weight_g": round(weight, 1),
                "outer_diameter_mm": round(outer_d, 1),
            },
            "supported_sdks": ["HardwareOnly"],
            "tags": tags[:12],
            "specs_meta": specs_meta,
        })
        out.append(part)

    return out


# ---------------------------------------------------------------------------
# Source B: Parametrek Batteries
# ---------------------------------------------------------------------------


def harvest_parametrek_batteries(quick: bool = False) -> list[dict[str, Any]]:
    url = "http://batteries.parametrek.com/batteries.now.json"
    payload = fetch_json(url, timeout=30)
    head = payload.get("head", [])
    data = payload.get("data", [])
    idx = {name: i for i, name in enumerate(head)}

    def col(row: list[Any], name: str, default: Any = None) -> Any:
        i = idx.get(name)
        if i is None or i >= len(row):
            return default
        return row[i]

    # Deduplicate same (brand, model, size, mah) keeping lowest positive price
    best_by_key: dict[tuple[str, str, str, int], dict[str, Any]] = {}
    rows = data[:120] if quick else data

    for row in rows:
        model = clean_str(col(row, "model"))
        brand = clean_str(col(row, "brand"))
        if not model or not brand:
            continue

        size = clean_str(col(row, "size")) or "cell"
        chems = [clean_str(x) for x in (col(row, "chemistry") or []) if clean_str(x) and not str(x).startswith("//")]
        feats = [clean_str(x) for x in (col(row, "features") or []) if clean_str(x) and not str(x).startswith("//")]
        volt_str = clean_str(col(row, "voltage"))
        nom_v = first_float(volt_str)
        chem_blob = " ".join(chems).lower()

        if "lifepo4" in chem_blob or "lfp" in chem_blob or (nom_v is not None and 3.0 <= nom_v <= 3.35):
            nom_v = nom_v or 3.2
            min_v, max_v, sag_v = 2.5, 3.65, 2.8
        elif "nimh" in chem_blob or "nicd" in chem_blob or (nom_v is not None and nom_v <= 1.6):
            nom_v = nom_v or 1.2
            min_v, max_v, sag_v = 1.0, 1.45, 1.1
        else:
            nom_v = nom_v or 3.7
            min_v, max_v, sag_v = 2.8, 4.2, 3.2

        mah = first_float(col(row, "mah")) or 0.0
        wh = first_float(col(row, "wh"))
        discharge_a = first_float(col(row, "discharge"))
        pulse_a = first_float(col(row, "pulse"))

        if discharge_a and discharge_a > 0:
            max_ma = int(round(discharge_a * 1000))
            peak_ma = int(round((pulse_a if pulse_a and pulse_a > discharge_a else discharge_a * 1.5) * 1000))
        elif mah > 0:
            max_ma = int(round(mah * 2))
            peak_ma = int(round(mah * 3))
        else:
            max_ma = 2000
            peak_ma = 3000

        length = first_float(col(row, "length")) or 65.0
        diam = first_float(col(row, "diameter")) or 18.3
        weight = first_float(col(row, "weight")) or 46.0
        price = first_float(col(row, "price"))
        price_usd = round(price, 2) if price and price > 0 else 0.0

        purchase_url = ""
        for field in ("purchase", "info"):
            lst = col(row, field) or []
            if isinstance(lst, list):
                for u in lst:
                    if isinstance(u, str) and u.startswith("http"):
                        purchase_url = u
                        break
            if purchase_url:
                break
        if not purchase_url:
            purchase_url = "http://batteries.parametrek.com/"

        key = (brand.lower(), model.lower(), size.lower(), int(round(mah)))
        prev = best_by_key.get(key)
        if prev is not None:
            prev_p = prev["price_usd"]
            if prev_p > 0 and (price_usd <= 0 or price_usd >= prev_p):
                continue

        cid = f"bat-{slugify(brand, 18)}-{slugify(model, 32)}"
        full_name = f"{brand} {model} {size} ({int(round(mah))}mAh)" if mah > 0 else f"{brand} {model} {size}"

        desc_parts = [f"{size} {nom_v}V rechargeable cell"]
        if mah > 0:
            desc_parts.append(f"{int(round(mah))}mAh")
        if discharge_a and discharge_a > 0:
            desc_parts.append(f"{discharge_a:g}A continuous discharge")
        if chems:
            desc_parts.append(f"Chemistry: {'/'.join(chems[:2])}")
        if feats:
            desc_parts.append(", ".join(feats[:3]))
        description = ". ".join(desc_parts) + "."

        tags = ["battery", "cell", size.lower(), brand.lower()]
        for lst in (chems, feats):
            for item in lst[:4]:
                t = item.lower()
                if t and t not in tags:
                    tags.append(t)

        specs_meta: dict[str, Any] = {
            "size": size,
            "nominal_v": nom_v,
        }
        if mah > 0:
            specs_meta["capacity_mah"] = int(round(mah))
        if discharge_a and discharge_a > 0:
            specs_meta["discharge_a"] = round(discharge_a, 2)
        if pulse_a and pulse_a > 0:
            specs_meta["pulse_a"] = round(pulse_a, 2)
        if wh and wh > 0:
            specs_meta["wh"] = round(wh, 2)
        if chems:
            specs_meta["chemistry"] = chems[0]

        best_by_key[key] = compact_dict({
            "id": cid,
            "name": full_name,
            "short_name": shorten(f"{brand} {model}", 34),
            "manufacturer": brand,
            "sku": model,
            "category": "power_source",
            "subcategory": "battery",
            "description": description,
            "price_usd": price_usd,
            "purchase_url": purchase_url,
            "source_badge": "Parametrek",
            "power_out": {
                "min_v": min_v,
                "max_v": max_v,
                "nominal_v": nom_v,
                "sag_min_v": sag_v,
                "max_current_ma": max_ma,
                "peak_current_ma": peak_ma,
                "topology": "battery",
                "capacity_mah": int(round(mah)) if mah > 0 else None,
            },
            "mechanical": {
                "dimensions_mm": [round(length, 1), round(diam, 1), round(diam, 1)],
                "weight_g": round(weight, 1),
                "outer_diameter_mm": round(diam, 1),
            },
            "supported_sdks": ["HardwareOnly"],
            "tags": tags[:12],
            "specs_meta": specs_meta,
        })

    # Ensure unique IDs if different sizes share brand+model
    out: list[dict[str, Any]] = []
    seen: set[str] = set()
    for part in best_by_key.values():
        cid = part["id"]
        n = 2
        while cid in seen:
            cid = f"{part['id']}-{n}"
            n += 1
        part["id"] = cid
        seen.add(cid)
        out.append(part)
    return out


# ---------------------------------------------------------------------------
# Source C: Adafruit Full Active Catalog
# ---------------------------------------------------------------------------

SWAG_RE = re.compile(
    r"\b("
    r"sticker|stickers|decal|book|handbook|magazine|make:|coloring|crayon|crayons|"
    r"t-shirt|shirt|hoodie|sweatshirt|apparel|beanie|hat|cap|socks|scarf|apron|"
    r"plush|plushie|stuffed|gift certificate|gift card|puzzle|enamel pin|lapel pin|"
    r"iron-on|sew-on|patch|tote bag|backpack|mug|coaster|poster|postcard|calendar|"
    r"bookmark|lanyard|figurine|doll|adabox|subscription|greeting card|wrapping paper|"
    r"badge reel|earrings|necklace|bracelet|pendant|keycap set|pencil|pen set|eraser|"
    r"notebook|journal|sketchbook|ruler\b.*pcb"
    r")\b",
    re.I,
)


def classify_adafruit(name: str, alt: str) -> tuple[str, str]:
    blob = f"{name} {alt}".lower()

    if any(k in blob for k in (
        "feather", "qt py", "metro ", "itsybitsy", "trinket", "circuit playground",
        "raspberry pi", "pico ", "esp32", "esp8266", "rp2040", "rp2350", "arduino",
        "teensy", "micro:bit", "beaglebone", "jetson", "matrixportal", "magtag",
        "pyportal", "pybadge", "pygamer", "funhouse", "clue ", "hallween",
        "macropad", "kb2040", "flora ", "gemma ", "grand central", "nrf52",
        "samd21", "samd51", "atmega", "stm32", "microcontroller", "dev board",
    )):
        if not any(k in name.lower() for k in ("case", "enclosure", "cable", "heatsink", "fan ", "power supply", "hat ", "bonnet", "featherwing", "shield", "header", "adapter")):
            return "mcu", "dev_board"

    if any(k in blob for k in (
        "display", "oled", "tft", "lcd", "e-ink", "eink", "epaper", "e-paper",
        "7-segment", "seven-segment", "alphanumeric", "led matrix", "dotstar matrix",
        "neopixel matrix", "charlieplex", "monochrome", "ips ", "hdmi monitor", "touchscreen",
    )):
        return "display", "display"

    if any(k in blob for k in (
        "lipo", "lithium ion", "li-ion", "battery pack", "battery -", "alkaline",
        "coin cell", "power supply", "wall adapter", "solar panel", "usb power",
        "aa battery", "aaa battery", "18650", "9v battery",
    )) and not any(k in name.lower() for k in ("holder", "charger", "monitor", "gauge", "boost", "buck")):
        return "power_source", "power_source"

    if any(k in blob for k in (
        "powerboost", "buck", "boost", "step-up", "step-down", "regulator", "ldo",
        "voltage converter", "dc-dc", "dc/dc", "charger", "bql", "mcp73831", "tps6",
        "lm2596", "mt3608", "ubec", "poe splitter", "usb pd",
    )):
        return "regulator", "regulator"

    if any(k in blob for k in (
        "sensor", "accelerometer", "gyroscope", "imu", "magnetometer", "compass",
        "barometric", "pressure", "temperature", "humidity", "thermistor", "thermocouple",
        "time-of-flight", "tof", "lidar", "ultrasonic", "pir ", "motion", "proximity",
        "light sensor", "lux", "color sensor", "uv ", "gas", "co2", "voc", "air quality",
        "bme", "bmp", "sht", "vl53", "mpu", "bno", "lsm", "lis3", "ina2", "current sensor",
        "hall effect", "load cell", "strain", "force sensitive", "fsr", "flex sensor",
        "microphone", "gps", "gnss", "rfid", "nfc", "fingerprint", "camera", "thermal",
        "soil moisture", "water level", "flow meter", "photocell", "ir receiver", "photodiode",
    )):
        return "sensor", "sensor"

    if any(k in blob for k in (
        "motor driver", "stepper", "h-bridge", "drv88", "tb6612", "l293", "l298",
        "mosfet", "relay", "solenoid driver", "servo driver", "pca9685", "led driver",
        "uln2803", "darlington", "triac", "optoisolator", "optocoupler", "motor bonnet",
        "motor shield", "motor featherwing", "crickit",
    )):
        return "driver", "driver"

    if any(k in blob for k in (
        "level shifter", "logic level", "multiplexer", "mux", "tca9548", "i2c",
        "expander", "mcp23017", "pcf8574", "shift register", "74hc595", "adc", "dac",
        "ads1115", "ads1015", "mcp3008", "mcp4725", "rtc", "ds3231", "pcf8523",
        "usb to serial", "ftdi", "cp210", "ch340", "uart", "rs485", "can bus",
        "ethernet", "lora", "rfm", "xbee", "bluetooth", "wifi", "sd card", "microsd",
        "fram", "eeprom", "flash breakout", "amplifier", "amp", "i2s", "audio",
    )):
        return "bridge", "interface"

    if any(k in blob for k in (
        "neopixel", "dotstar", "ws2812", "led strip", "led ring", "led stick",
        "rgb led", "led ", "leds", "servo", "motor", "pump", "solenoid", "fan ",
        "blower", "buzzer", "speaker", "piezo", "vibrating", "haptic", "actuator",
        "linear actuator", "laser", "peltier", "heater", "flashlight", "el wire",
    )):
        return "actuator", "actuator"

    if any(k in blob for k in (
        "button", "switch", "tactile", "pushbutton", "rotary encoder", "encoder",
        "potentiometer", "joystick", "keypad", "keyboard", "keyswitch", "toggle",
        "dip switch", "slide switch", "limit switch", "reed switch", "touch",
        "arcade", "thumbstick", "foot pedal", "trackball",
    )):
        return "input", "input"

    if any(k in blob for k in (
        "resistor", "capacitor", "inductor", "diode", "crystal", "oscillator",
        "fuse", "varistor", "ferrite", "trimpot", "breadboard", "perma-proto",
        "protoboard", "perfboard", "pcb",
    )):
        return "passive", "passive"

    return "mechanical", "hardware"


def extract_adafruit_specs(p: dict[str, Any], category: str) -> dict[str, Any]:
    name = clean_str(p.get("product_name"))
    alt = clean_str(p.get("product_image_alt"))
    blob = f"{name} {alt}"
    bl = blob.lower()

    # Extract voltage hints
    v_range = re.search(r"(\d+(?:\.\d+)?)\s*(?:v)?\s*[-–~to]+\s*(\d+(?:\.\d+)?)\s*v\b", bl)
    single_v = re.findall(r"\b(\d+(?:\.\d+)?)\s*v(?:dc)?\b", bl)
    voltages = [float(x) for x in single_v if 0.5 <= float(x) <= 60.0]

    # Extract current hints
    ma_vals = [float(x) for x in re.findall(r"\b(\d+(?:\.\d+)?)\s*ma\b", bl)]
    a_vals = [float(x) * 1000.0 for x in re.findall(r"\b(\d+(?:\.\d+)?)\s*a(?:mp|mps)?\b", bl) if float(x) <= 50.0]
    mah_vals = [int(float(x)) for x in re.findall(r"\b(\d+(?:\.\d+)?)\s*mah\b", bl)]

    # Connector hints
    connector = None
    if "stemma qt" in bl or "qwiic" in bl:
        connector = "jst_sh_stemma_qt"
    elif "usb-c" in bl or "usb c" in bl or "type c" in bl or "type-c" in bl:
        connector = "usb_c"
    elif "jst-ph" in bl or "jst ph" in bl or "lipoly" in bl or "lipo" in bl:
        connector = "jst_ph_2pin"
    elif "barrel" in bl or "dc jack" in bl:
        connector = "barrel_jack_5_5mm"
    elif "servo" in bl:
        connector = "servo_3pin"
    elif "screw terminal" in bl or "terminal block" in bl:
        connector = "screw_terminal"
    elif "breakout" in bl or "feather" in bl or "shield" in bl or "header" in bl:
        connector = "header_2_54mm"

    # Protocols
    protocols: list[str] = []
    if any(k in bl for k in ("i2c", "stemma qt", "qwiic", "bme", "bmp", "sht", "vl53", "mpu", "bno", "ina2", "ads1115", "ssd1306", "pca9685", "tca9548")):
        protocols.append("I2C")
    if any(k in bl for k in ("spi", "tft", "sd card", "microsd", "lora", "rfm", "max318")):
        protocols.append("SPI")
    if any(k in bl for k in ("uart", "serial", "gps", "gnss", "rs232", "rs485", "midi")):
        protocols.append("UART")
    if any(k in bl for k in ("neopixel", "ws2812", "sk6812")):
        protocols.append("NeoPixel")
    if any(k in bl for k in ("pwm", "servo", "motor driver")):
        protocols.append("PWM")
    if any(k in bl for k in ("analog", "adc", "potentiometer", "thermistor", "photocell")):
        protocols.append("ADC")
    if "onewire" in bl or "1-wire" in bl or "ds18b20" in bl:
        protocols.append("OneWire")

    # Logic voltage
    logic_v = 3.3
    five_v_tol = True
    if any(k in bl for k in ("arduino uno", "metro 328", "atmega328", "5v logic", "5v only", "neopixel")):
        logic_v = 5.0
    elif any(k in bl for k in ("feather", "qt py", "esp32", "rp2040", "rp2350", "pico", "nrf52", "samd", "raspberry pi")):
        logic_v = 3.3
        five_v_tol = False

    power_in = None
    power_out = None
    driver = None
    signal = None

    max_curr = max(ma_vals + a_vals) if (ma_vals or a_vals) else None

    if category == "power_source":
        nom_v = voltages[0] if voltages else (3.7 if "lipo" in bl or "lithium" in bl else 5.0)
        is_bat = any(k in bl for k in ("lipo", "lithium", "battery", "alkaline", "coin cell", "18650", "nimh"))
        cap = mah_vals[0] if mah_vals else (1000 if is_bat else None)
        out_ma = int(max_curr) if max_curr else (int(cap * 1.5) if cap else 2000)
        power_out = {
            "min_v": round(nom_v * 0.82, 2) if is_bat else round(nom_v * 0.95, 2),
            "max_v": 4.2 if (is_bat and 3.5 <= nom_v <= 3.85) else round(nom_v * 1.05, 2),
            "nominal_v": nom_v,
            "sag_min_v": round(nom_v * 0.86, 2) if is_bat else None,
            "max_current_ma": max(50, out_ma),
            "topology": "battery" if is_bat else ("usb" if "usb" in bl else "wall"),
            "capacity_mah": cap,
            "connector": connector,
        }
    elif category == "regulator":
        topo = "boost" if "boost" in bl or "step-up" in bl else (
            "buck_boost" if ("buck-boost" in bl or "step-up/step-down" in bl) else (
                "buck" if "buck" in bl or "step-down" in bl else "ldo"
            )
        )
        out_v = voltages[0] if voltages else 5.0
        in_min = float(v_range.group(1)) if v_range else (1.8 if topo == "boost" else round(out_v + 1.0, 1))
        in_max = float(v_range.group(2)) if v_range else (5.5 if topo == "boost" else max(12.0, round(out_v * 2.5, 1)))
        out_ma = int(max_curr) if max_curr else 1000
        power_in = {
            "min_v": min(in_min, in_max),
            "max_v": max(in_min, in_max),
            "nominal_v": round((in_min + in_max) / 2, 1),
            "typical_current_ma": max(20, int(out_ma * 0.3)),
            "max_current_ma": max(50, out_ma),
            "connector": connector,
        }
        power_out = {
            "min_v": round(out_v * 0.97, 2),
            "max_v": round(out_v * 1.03, 2),
            "nominal_v": out_v,
            "adjustable": "adjustable" in bl,
            "max_current_ma": max(50, out_ma),
            "efficiency_pct": 88 if topo != "ldo" else 65,
            "topology": topo,
            "connector": connector,
        }
    elif category == "driver":
        role = "motor_driver" if any(k in bl for k in ("motor", "stepper", "h-bridge", "drv88", "tb6612")) else (
            "relay" if "relay" in bl else "mosfet_switch"
        )
        max_v = max(voltages) if voltages else (24.0 if role != "relay" else 30.0)
        max_a = int(max_curr) if max_curr else 2000
        driver = {
            "max_load_v": max(5.0, max_v),
            "max_load_current_ma": max(100, max_a),
            "min_gate_logic_v": 2.5 if logic_v == 3.3 else 4.5,
            "pwm_capable": role != "relay",
            "has_flyback_diode": "flyback" in bl or role == "motor_driver",
            "role": role,
        }
        power_in = {
            "min_v": 3.0,
            "max_v": 5.5,
            "nominal_v": logic_v,
            "typical_current_ma": 15,
            "max_current_ma": 50,
            "connector": connector,
        }
        signal = {
            "logic_level_v": logic_v,
            "five_v_tolerant": True,
            "protocols": protocols or ["GPIO", "PWM"],
        }
    elif category == "mcu":
        power_in = {
            "min_v": 3.3 if logic_v == 3.3 else 4.5,
            "max_v": 5.5,
            "nominal_v": 5.0,
            "typical_current_ma": 80 if any(k in bl for k in ("esp32", "wifi", "pi")) else 30,
            "max_current_ma": 350 if any(k in bl for k in ("esp32", "wifi", "pi")) else 120,
            "connector": connector or "usb_c",
        }
        power_out = {
            "min_v": 3.2,
            "max_v": 3.4,
            "nominal_v": 3.3,
            "max_current_ma": 500,
            "topology": "onboard_reg",
        }
        signal = {
            "logic_level_v": logic_v,
            "five_v_tolerant": five_v_tol,
            "gpio_count": 20,
            "gpio_max_ma": 12 if logic_v == 3.3 else 20,
            "pwm_count": 8,
            "adc_count": 6,
            "spi_count": 1,
            "uart_count": 1,
            "i2c": {"role": "master", "bus_count": 1},
            "protocols": list(dict.fromkeys(["I2C", "SPI", "UART", "GPIO", "PWM", "ADC"] + protocols)),
        }
    elif category in ("sensor", "display", "bridge"):
        min_v = float(v_range.group(1)) if v_range else 3.0
        max_v = float(v_range.group(2)) if v_range else 5.5
        if min_v > max_v:
            min_v, max_v = max_v, min_v
        nom_v = voltages[0] if voltages else (3.3 if min_v <= 3.3 <= max_v else min_v)
        typ_ma = int(max_curr * 0.5) if max_curr else (40 if category == "display" else 10)
        max_ma = int(max_curr) if max_curr else (120 if category == "display" else 30)
        power_in = {
            "min_v": round(min_v, 2),
            "max_v": round(max_v, 2),
            "nominal_v": round(nom_v, 2),
            "typical_current_ma": max(1, typ_ma),
            "max_current_ma": max(5, max_ma),
            "connector": connector,
        }
        if not protocols:
            protocols = ["I2C"] if ("stemma" in bl or "qwiic" in bl) else ["GPIO"]
        i2c_spec = {"role": "slave", "has_onboard_pullups": True} if "I2C" in protocols else None
        signal = {
            "logic_level_v": logic_v,
            "five_v_tolerant": max_v >= 5.0,
            "i2c": i2c_spec,
            "protocols": protocols,
        }
    elif category == "actuator":
        nom_v = voltages[0] if voltages else 5.0
        min_v = float(v_range.group(1)) if v_range else round(nom_v * 0.85, 2)
        max_v = float(v_range.group(2)) if v_range else round(nom_v * 1.15, 2)
        if min_v > max_v:
            min_v, max_v = max_v, min_v
        max_ma = int(max_curr) if max_curr else (500 if any(k in bl for k in ("motor", "servo", "solenoid", "pump", "strip")) else 60)
        power_in = {
            "min_v": round(min_v, 2),
            "max_v": round(max_v, 2),
            "nominal_v": round(nom_v, 2),
            "typical_current_ma": max(10, int(max_ma * 0.4)),
            "max_current_ma": max(20, max_ma),
            "is_inductive": any(k in bl for k in ("motor", "solenoid", "relay", "pump", "fan", "vibrat")),
            "connector": connector,
        }
        if protocols:
            signal = {"logic_level_v": logic_v, "five_v_tolerant": True, "protocols": protocols}
    elif category == "input":
        signal = {"logic_level_v": 3.3, "five_v_tolerant": True, "protocols": protocols or ["GPIO"]}

    # Supported SDKs
    sdks: list[str] = []
    if category in ("mcu", "sensor", "display", "bridge") or "neopixel" in bl or "stemma" in bl:
        sdks = ["Arduino", "CircuitPython"]
        if "esp32" in bl:
            sdks.append("ESP-IDF")
        if "raspberry pi" in bl or "bonnet" in bl or "hat" in bl:
            sdks.append("RaspberryPiOS")
        if "micropython" in bl or "pico" in bl or "rp2040" in bl:
            sdks.append("MicroPython")
    else:
        sdks = ["HardwareOnly"]

    # Shipping weight in grams (Adafruit reports grams)
    raw_w = first_float(p.get("product_shipping_weight"))
    weight_g = round(clamp(raw_w * 0.65, 1.0, 2000.0), 1) if raw_w and raw_w > 0 else 12.0

    # Dimensions heuristic from product name if present (e.g. 50mm x 30mm)
    m_dim = re.search(r"(\d+(?:\.\d+)?)\s*(?:mm)?\s*[x×]\s*(\d+(?:\.\d+)?)\s*mm", bl)
    if m_dim:
        dims = [round(float(m_dim.group(1)), 1), round(float(m_dim.group(2)), 1), 6.0]
    elif category == "mcu":
        dims = [51.0, 23.0, 8.0]
    elif category == "sensor":
        dims = [25.4, 17.8, 5.0]
    elif category == "display":
        dims = [45.0, 32.0, 7.0]
    else:
        dims = [30.0, 20.0, 8.0]

    return {
        "power_in": power_in,
        "power_out": power_out,
        "driver": driver,
        "signal": signal,
        "mechanical": {
            "dimensions_mm": dims,
            "weight_g": weight_g,
            "breadboard_friendly": any(k in bl for k in ("breakout", "feather", "qt py", "breadboard", "dip")),
        },
        "supported_sdks": sdks,
        "protocols": protocols,
    }


def harvest_adafruit(curated_ada_pids: set[str], quick: bool = False) -> list[dict[str, Any]]:
    data = fetch_json("https://www.adafruit.com/api/products", timeout=35)
    out: list[dict[str, Any]] = []
    count = 0

    for p in data:
        if not isinstance(p, dict):
            continue
        disc = clean_str(p.get("discontinue_status"))
        if disc and disc.lower() != "none":
            continue
        if str(p.get("products_virtual", "0")) == "1":
            continue

        pid = clean_str(p.get("product_id"))
        if not pid or pid in curated_ada_pids:
            continue

        name = clean_str(p.get("product_name"))
        alt = clean_str(p.get("product_image_alt"))
        if not name or SWAG_RE.search(name):
            continue

        price = first_float(p.get("product_price"))
        if price is None or price <= 0:
            continue

        category, subcat = classify_adafruit(name, alt)
        specs = extract_adafruit_specs(p, category)
        mfr = clean_str(p.get("product_manufacturer")) or "Adafruit"
        mpn = clean_str(p.get("product_mpn")) or f"ADA{pid}"
        purl = clean_str(p.get("product_url")) or f"https://www.adafruit.com/product/{pid}"
        img = clean_str(p.get("product_image")) or None
        stock = first_float(p.get("product_stock"))

        desc = alt if (alt and len(alt) >= 18) else f"{name} ({mfr} {mpn})."
        if alt and name.lower() not in alt.lower():
            desc = f"{name}. {alt}"

        tags = [category, subcat, mfr.lower()]
        for proto in specs["protocols"]:
            tags.append(proto.lower())
        for kw in ("stemma qt", "qwiic", "feather", "qt py", "neopixel", "usb-c", "lipo", "boost", "buck", "oled", "tft", "esp32", "rp2040"):
            if kw in name.lower() and kw not in tags:
                tags.append(kw)

        specs_meta: dict[str, Any] = {"mpn": mpn}
        if stock is not None:
            specs_meta["stock"] = int(stock)

        part = compact_dict({
            "id": f"ada-{pid}",
            "name": name,
            "short_name": shorten(name, 34),
            "manufacturer": mfr,
            "sku": mpn,
            "category": category,
            "subcategory": subcat,
            "description": desc[:260],
            "price_usd": round(price, 2),
            "purchase_url": purl,
            "image_url": img,
            "source_badge": "Adafruit",
            "power_in": specs["power_in"],
            "power_out": specs["power_out"],
            "driver": specs["driver"],
            "signal": specs["signal"],
            "mechanical": specs["mechanical"],
            "supported_sdks": specs["supported_sdks"],
            "tags": list(dict.fromkeys(tags))[:12],
            "specs_meta": specs_meta,
        })
        out.append(part)
        count += 1
        if quick and count >= 250:
            break

    return out


# ---------------------------------------------------------------------------
# Source D: JLCSearch / LCSC Parametric Database
# ---------------------------------------------------------------------------

JLC_ENDPOINTS: list[tuple[str, str, str]] = [
    # (endpoint, category, subcategory)
    ("boost_converters", "regulator", "boost_converter"),
    ("buck_boost_converters", "regulator", "buck_boost_converter"),
    ("voltage_regulators", "regulator", "voltage_regulator"),
    ("ldos", "regulator", "ldo"),
    ("mosfets", "driver", "mosfet"),
    ("bjt_transistors", "driver", "bjt"),
    ("leds", "actuator", "led"),
    ("led_drivers", "driver", "led_driver"),
    ("led_with_ic", "actuator", "addressable_led"),
    ("microcontrollers", "mcu", "microcontroller"),
    ("wifi_modules", "mcu", "wifi_module"),
    ("ble_modules", "mcu", "ble_module"),
    ("accelerometers", "sensor", "accelerometer"),
    ("gyroscopes", "sensor", "gyroscope"),
    ("gas_sensors", "sensor", "gas_sensor"),
    ("optical_sensors", "sensor", "optical_sensor"),
    ("adcs", "bridge", "adc"),
    ("dacs", "bridge", "dac"),
    ("io_expanders", "bridge", "io_expander"),
    ("stepper_motor_drivers", "driver", "stepper_driver"),
    ("relays", "driver", "relay"),
    ("switches", "input", "switch"),
    ("buzzers", "actuator", "buzzer"),
    ("oled_display", "display", "oled"),
    ("lcd_display", "display", "lcd"),
    ("jst_connectors", "mechanical", "connector"),
    ("usb_c_connectors", "mechanical", "usb_c"),
    ("barrel_jacks", "mechanical", "barrel_jack"),
    ("battery_holders", "mechanical", "battery_holder"),
    ("diodes", "passive", "diode"),
    ("fuses", "passive", "fuse"),
    ("potentiometers", "input", "potentiometer"),
]


def parse_jlc_protocols(text: str) -> list[str]:
    t = (text or "").upper()
    out = []
    for p in ("I2C", "SPI", "UART", "PWM", "ADC", "GPIO"):
        if re.search(rf"\b{p}\b", t):
            out.append(p)
    return out


def parse_jlc_voltage_range(text: str) -> tuple[Optional[float], Optional[float]]:
    m = re.search(r"(\d+(?:\.\d+)?)\s*V?\s*[~-]\s*(\d+(?:\.\d+)?)\s*V", text or "")
    if m:
        lo, hi = float(m.group(1)), float(m.group(2))
        if 0.3 <= lo <= hi <= 100.0:
            return lo, hi
    return None, None


def convert_jlc_item(item: dict[str, Any], ep: str, category: str, subcat: str) -> Optional[dict[str, Any]]:
    lcsc = item.get("lcsc")
    if not lcsc:
        return None
    mfr_part = clean_str(item.get("mfr")) or f"C{lcsc}"
    mfr = clean_str(item.get("manufacturer")) or "LCSC"
    desc = clean_str(item.get("description"))
    pkg = clean_str(item.get("package"))
    price = first_float(item.get("price1"))
    price_usd = round(price, 4) if price and price > 0 else 0.05
    stock = int(first_float(item.get("stock")) or 0)

    power_in = None
    power_out = None
    driver = None
    signal = None
    specs_meta: dict[str, Any] = {"lcsc": f"C{lcsc}", "stock": stock}
    if pkg and pkg != "-":
        specs_meta["package"] = pkg

    protocols = parse_jlc_protocols(f"{desc} {item.get('protocol', '')}")
    v_lo_txt, v_hi_txt = parse_jlc_voltage_range(desc)

    if ep in ("boost_converters", "buck_boost_converters", "voltage_regulators", "ldos"):
        vin_min = first_float(item.get("input_voltage_min")) or v_lo_txt or 2.7
        vin_max = first_float(item.get("input_voltage_max")) or v_hi_txt or 18.0
        vout_min = first_float(item.get("output_voltage_min")) or first_float(item.get("output_voltage")) or 3.3
        vout_max = first_float(item.get("output_voltage_max")) or vout_min
        if vin_min > vin_max:
            vin_min, vin_max = vin_max, vin_min
        if vout_min > vout_max:
            vout_min, vout_max = vout_max, vout_min

        out_a = first_float(item.get("output_current_max")) or first_float(item.get("max_output_current"))
        if out_a is None:
            m_i = re.search(r"(\d+(?:\.\d+)?)\s*(mA|A)\b", desc)
            if m_i:
                out_a = float(m_i.group(1)) / (1000.0 if m_i.group(2) == "mA" else 1.0)
        out_ma = int(clamp((out_a or 0.5) * 1000, 20, 30000))
        topo = "boost" if ep == "boost_converters" else (
            "buck_boost" if ep == "buck_boost_converters" else (
                "ldo" if ep == "ldos" or "ldo" in desc.lower() or "linear" in desc.lower() else "buck"
            )
        )
        adj = vout_max > vout_min + 0.2 or "adjustable" in desc.lower()
        power_in = {
            "min_v": round(vin_min, 2),
            "max_v": round(vin_max, 2),
            "nominal_v": round((vin_min + vin_max) / 2, 2),
            "typical_current_ma": max(5, int(out_ma * 0.25)),
            "max_current_ma": out_ma,
            "connector": "smd_only" if any(x in pkg.upper() for x in ("SOT", "SOIC", "QFN", "DFN", "SOP", "TSSOP")) else "header_2_54mm",
        }
        power_out = {
            "min_v": round(vout_min, 2),
            "max_v": round(vout_max, 2),
            "nominal_v": round(vout_min if not adj else min(5.0, max(vout_min, 3.3)), 2),
            "adjustable": adj,
            "adjustable_min_v": round(vout_min, 2) if adj else None,
            "adjustable_max_v": round(vout_max, 2) if adj else None,
            "max_current_ma": out_ma,
            "efficiency_pct": 88 if topo != "ldo" else 68,
            "topology": topo,
        }
        specs_meta["v_in"] = f"{vin_min:g}-{vin_max:g}V"
        specs_meta["v_out"] = f"{vout_min:g}-{vout_max:g}V" if adj else f"{vout_min:g}V"
        specs_meta["i_out_ma"] = out_ma

    elif ep == "mosfets":
        vds = first_float(item.get("drain_source_voltage")) or 30.0
        id_a = first_float(item.get("continuous_drain_current")) or 2.0
        vgs_th = first_float(item.get("gate_threshold_voltage")) or 2.0
        driver = {
            "max_load_v": round(abs(vds), 1),
            "max_load_current_ma": int(clamp(abs(id_a) * 1000, 50, 200000)),
            "min_gate_logic_v": round(abs(vgs_th), 2),
            "pwm_capable": True,
            "role": "mosfet_switch",
        }
        specs_meta["vds_v"] = round(abs(vds), 1)
        specs_meta["id_a"] = round(abs(id_a), 2)
        specs_meta["vgs_th_v"] = round(abs(vgs_th), 2)

    elif ep == "bjt_transistors":
        vce = first_float(item.get("collector_emitter_voltage")) or 40.0
        ic_a = first_float(item.get("collector_current")) or 0.5
        driver = {
            "max_load_v": round(abs(vce), 1),
            "max_load_current_ma": int(clamp(abs(ic_a) * 1000, 20, 50000)),
            "min_gate_logic_v": 0.7,
            "pwm_capable": True,
            "role": "mosfet_switch",
        }
        specs_meta["vce_v"] = round(abs(vce), 1)
        specs_meta["ic_a"] = round(abs(ic_a), 3)

    elif ep in ("stepper_motor_drivers", "relays", "led_drivers"):
        v_min = first_float(item.get("supply_voltage_min")) or v_lo_txt or 3.3
        v_max = first_float(item.get("supply_voltage_max")) or first_float(item.get("coil_voltage")) or v_hi_txt or 24.0
        if v_min > v_max:
            v_min, v_max = v_max, v_min
        out_a = first_float(item.get("output_current_max")) or 1.5
        role = "relay" if ep == "relays" else ("motor_driver" if ep == "stepper_motor_drivers" else "mosfet_switch")
        driver = {
            "max_load_v": round(max(v_max, 12.0), 1),
            "max_load_current_ma": int(clamp(out_a * 1000, 100, 30000)),
            "min_gate_logic_v": 3.0 if ep != "relays" else round(first_float(item.get("coil_voltage")) or 5.0, 1),
            "pwm_capable": ep != "relays",
            "role": role,
        }
        power_in = {
            "min_v": round(v_min, 2),
            "max_v": round(v_max, 2),
            "nominal_v": round(min(v_max, max(v_min, 5.0)), 2),
            "typical_current_ma": 25,
            "max_current_ma": 120,
            "is_inductive": ep == "relays",
        }

    elif ep in ("leds", "led_with_ic", "buzzers"):
        vf = first_float(item.get("forward_voltage"))
        if vf is None:
            m_vf = re.search(r"(\d+(?:\.\d+)?)\s*V\b", desc)
            vf = float(m_vf.group(1)) if m_vf else (5.0 if ep == "led_with_ic" else 2.2)
        if_a = first_float(item.get("forward_current"))
        if_ma = int(if_a * 1000) if (if_a and if_a < 5) else (int(if_a) if if_a else (60 if ep == "led_with_ic" else 20))
        power_in = {
            "min_v": round(max(1.5, vf * 0.9), 2),
            "max_v": round(max(vf * 1.15, 5.2 if ep == "led_with_ic" else vf + 0.5), 2),
            "nominal_v": round(vf, 2),
            "typical_current_ma": max(5, int(if_ma * 0.5)),
            "max_current_ma": max(10, if_ma),
            "requires_current_limiting": ep == "leds",
            "forward_voltage_v": round(vf, 2) if ep == "leds" else None,
        }
        if ep == "led_with_ic":
            signal = {"logic_level_v": 5.0, "five_v_tolerant": True, "protocols": ["NeoPixel"]}
        if item.get("color"):
            specs_meta["color"] = clean_str(item.get("color"))

    elif ep in ("microcontrollers", "wifi_modules", "ble_modules"):
        v_min = first_float(item.get("supply_voltage_min")) or v_lo_txt or 2.0
        v_max = first_float(item.get("supply_voltage_max")) or v_hi_txt or 3.6
        if v_min > v_max:
            v_min, v_max = v_max, v_min
        logic_v = 5.0 if v_min >= 4.0 else 3.3
        power_in = {
            "min_v": round(v_min, 2),
            "max_v": round(v_max, 2),
            "nominal_v": logic_v,
            "typical_current_ma": 60 if ep != "microcontrollers" else 25,
            "max_current_ma": 250 if ep != "microcontrollers" else 80,
        }
        signal = {
            "logic_level_v": logic_v,
            "five_v_tolerant": v_max >= 5.0,
            "gpio_count": int(first_float(item.get("gpio_count")) or 16),
            "gpio_max_ma": 12,
            "i2c": {"role": "master", "bus_count": 1},
            "protocols": list(dict.fromkeys(protocols + ["I2C", "SPI", "UART", "GPIO"])),
        }
        if item.get("cpu_core"):
            specs_meta["core"] = clean_str(item.get("cpu_core"))

    elif ep in ("accelerometers", "gyroscopes", "gas_sensors", "optical_sensors", "adcs", "dacs", "io_expanders", "oled_display", "lcd_display"):
        v_min = first_float(item.get("supply_voltage_min")) or v_lo_txt or 2.4
        v_max = first_float(item.get("supply_voltage_max")) or v_hi_txt or 3.6
        if v_min > v_max:
            v_min, v_max = v_max, v_min
        logic_v = 5.0 if v_min >= 4.0 else 3.3
        power_in = {
            "min_v": round(v_min, 2),
            "max_v": round(v_max, 2),
            "nominal_v": logic_v,
            "typical_current_ma": 15 if category == "display" else 3,
            "max_current_ma": 60 if category == "display" else 15,
        }
        if not protocols:
            protocols = ["I2C"] if ep in ("accelerometers", "gyroscopes", "io_expanders", "oled_display") else ["ADC"]
        signal = {
            "logic_level_v": logic_v,
            "five_v_tolerant": v_max >= 5.0,
            "i2c": {"role": "slave"} if "I2C" in protocols else None,
            "protocols": protocols,
        }
        for mk in ("pixel_resolution", "resolution", "resolution_bits", "num_gpios", "sensor_type"):
            if item.get(mk):
                specs_meta[mk] = item[mk]

    elif ep in ("switches", "potentiometers"):
        signal = {"logic_level_v": 3.3, "five_v_tolerant": True, "protocols": ["ADC" if ep == "potentiometers" else "GPIO"]}
        if item.get("max_resistance"):
            specs_meta["resistance_ohm"] = item["max_resistance"]

    elif ep in ("diodes", "fuses"):
        if item.get("forward_voltage"):
            specs_meta["vf_v"] = item["forward_voltage"]
        if item.get("reverse_voltage"):
            specs_meta["vr_v"] = item["reverse_voltage"]
        if item.get("current_rating"):
            specs_meta["i_rating_a"] = item["current_rating"]

    elif ep in ("jst_connectors", "usb_c_connectors", "barrel_jacks", "battery_holders"):
        for mk in ("pitch_mm", "num_pins", "battery_type", "current_rating_a"):
            if item.get(mk):
                specs_meta[mk] = item[mk]

    nice_type = subcat.replace("_", " ").title()
    name = f"{mfr_part} ({nice_type})" if nice_type.lower() not in mfr_part.lower() else mfr_part
    if pkg and pkg != "-" and len(name) < 55:
        name = f"{mfr_part} {pkg} {nice_type}"

    tags = ["lcsc", f"c{lcsc}", category, subcat.replace("_", " ")]
    if mfr and mfr != "LCSC":
        tags.append(mfr.lower())
    if pkg and pkg != "-":
        tags.append(pkg.lower())
    for pr in protocols:
        tags.append(pr.lower())

    sdks = ["Arduino", "CircuitPython"] if category in ("mcu", "sensor", "display", "bridge") else ["HardwareOnly"]

    return compact_dict({
        "id": f"lcsc-c{lcsc}",
        "name": name,
        "short_name": shorten(mfr_part, 32),
        "manufacturer": mfr,
        "sku": f"C{lcsc}",
        "category": category,
        "subcategory": subcat,
        "description": desc[:240] if desc else f"{mfr_part} {nice_type} ({pkg})",
        "price_usd": price_usd,
        "purchase_url": f"https://www.lcsc.com/product-detail/C{lcsc}.html",
        "source_badge": "LCSC",
        "power_in": power_in,
        "power_out": power_out,
        "driver": driver,
        "signal": signal,
        "mechanical": {
            "dimensions_mm": [5.0, 4.0, 2.0],
            "weight_g": 0.5,
            "breadboard_friendly": any(k in pkg.upper() for k in ("DIP", "TO-92", "TO-220", "THROUGH", "PLUGIN")),
        },
        "supported_sdks": sdks,
        "tags": list(dict.fromkeys(tags))[:12],
        "specs_meta": specs_meta,
    })


def harvest_lcsc(quick: bool = False) -> list[dict[str, Any]]:
    eps = JLC_ENDPOINTS[:8] if quick else JLC_ENDPOINTS
    limit = 30 if quick else 200

    def fetch_ep(entry: tuple[str, str, str]) -> list[dict[str, Any]]:
        ep, cat, subcat = entry
        url = f"https://jlcsearch.tscircuit.com/{ep}/list.json?limit={limit}"
        try:
            data = fetch_json(url, timeout=20, retries=2)
            if not isinstance(data, dict) or not data:
                return []
            first_key = next(iter(data.keys()))
            rows = data.get(first_key, [])
            if not isinstance(rows, list):
                return []
            converted = []
            for item in rows:
                if not isinstance(item, dict):
                    continue
                part = convert_jlc_item(item, ep, cat, subcat)
                if part:
                    converted.append(part)
            return converted
        except Exception as e:
            print(f"  [LCSC warn] {ep}: {e}", file=sys.stderr)
            return []

    by_id: dict[str, dict[str, Any]] = {}
    with ThreadPoolExecutor(max_workers=6) as pool:
        futs = {pool.submit(fetch_ep, e): e[0] for e in eps}
        for fut in as_completed(futs):
            for part in fut.result():
                if part["id"] not in by_id:
                    by_id[part["id"]] = part

    return list(by_id.values())


# ---------------------------------------------------------------------------
# Source E: Pololu Parametric Category Pages
# ---------------------------------------------------------------------------

POLOLU_CATEGORIES: list[tuple[int, str, str, Optional[str]]] = [
    # (cat_id, category, subcategory, topology_or_role)
    (132, "regulator", "boost_converter", "boost"),
    (131, "regulator", "buck_converter", "buck"),
    (133, "regulator", "buck_boost_converter", "buck_boost"),
    (11, "driver", "motor_driver", "motor_driver"),
    (120, "driver", "stepper_driver", "motor_driver"),
    (121, "driver", "power_switch", "mosfet_switch"),
    (7, "sensor", "sensor", None),
    (79, "sensor", "distance_sensor", None),
    (80, "sensor", "imu_sensor", None),
    (23, "actuator", "servo", None),
    (143, "actuator", "servo", None),
]


def strip_html_cell(cell_html: str) -> str:
    s = re.sub(r"<sup[^>]*>.*?</sup>", "", cell_html, flags=re.S | re.I)
    s = re.sub(r"<[^>]+>", " ", s)
    return clean_str(s)


def parse_pololu_size_mm(size_str: str) -> list[float]:
    nums = [float(x) for x in re.findall(r"\d+(?:\.\d+)?", size_str)]
    if not nums:
        return [25.0, 15.0, 5.0]
    is_inch = "″" in size_str or '"' in size_str or "in" in size_str.lower()
    scale = 25.4 if is_inch else 1.0
    dims = [round(n * scale, 1) for n in nums[:3]]
    while len(dims) < 3:
        dims.append(5.0)
    return dims


def parse_current_ma(text: str, default_ma: int = 1000) -> int:
    if not text:
        return default_ma
    m_ma = re.search(r"(\d+(?:\.\d+)?)\s*mA", text, re.I)
    if m_ma:
        return int(round(float(m_ma.group(1))))
    m_a = re.search(r"(\d+(?:\.\d+)?)\s*A\b", text, re.I)
    if m_a:
        return int(round(float(m_a.group(1)) * 1000))
    return default_ma


def make_pololu_part(
    pid: str,
    name: str,
    category: str,
    subcat: str,
    topo_or_role: Optional[str],
    price_usd: float = 0.0,
    vmin: Optional[float] = None,
    vmax: Optional[float] = None,
    vout_min: Optional[float] = None,
    vout_max: Optional[float] = None,
    i_ma: int = 1000,
    dims: Optional[list[float]] = None,
    weight_g: float = 5.0,
    img_url: Optional[str] = None,
    extra_desc: str = "",
) -> dict[str, Any]:
    power_in = None
    power_out = None
    driver = None
    signal = None
    specs_meta: dict[str, Any] = {"pololu_id": f"#{pid}"}
    nl = name.lower()

    if category == "regulator":
        in_min = vmin if vmin is not None else (2.5 if topo_or_role != "buck" else 4.5)
        in_max = vmax if vmax is not None else (18.0 if topo_or_role == "boost" else 36.0)
        if vout_min is None:
            m_v = re.search(r"\b(\d+(?:\.\d+)?)\s*V\b", name)
            vout_min = float(m_v.group(1)) if m_v else 5.0
        if vout_max is None:
            vout_max = vout_min
        if in_min > in_max:
            in_min, in_max = in_max, in_min
        adj = (vout_max > vout_min + 0.2) or ("adjustable" in nl)
        power_in = {
            "min_v": round(in_min, 2),
            "max_v": round(in_max, 2),
            "nominal_v": round((in_min + in_max) / 2, 2),
            "typical_current_ma": max(20, int(i_ma * 0.3)),
            "max_current_ma": max(50, i_ma),
            "connector": "header_2_54mm",
        }
        power_out = {
            "min_v": round(vout_min, 2),
            "max_v": round(vout_max, 2),
            "nominal_v": round(vout_min, 2),
            "adjustable": adj,
            "adjustable_min_v": round(vout_min, 2) if adj else None,
            "adjustable_max_v": round(vout_max, 2) if adj else None,
            "max_current_ma": max(50, i_ma),
            "efficiency_pct": 88,
            "topology": topo_or_role or "buck",
            "connector": "header_2_54mm",
        }
        specs_meta["v_in"] = f"{in_min:g}-{in_max:g}V"
        specs_meta["v_out"] = f"{vout_min:g}-{vout_max:g}V" if adj else f"{vout_min:g}V"
        specs_meta["i_max_ma"] = i_ma
    elif category == "driver":
        in_min = vmin if vmin is not None else 3.0
        in_max = vmax if vmax is not None else 30.0
        driver = {
            "max_load_v": round(max(in_max, 5.0), 1),
            "max_load_current_ma": max(200, i_ma),
            "min_gate_logic_v": 2.5,
            "pwm_capable": True,
            "has_flyback_diode": True,
            "role": topo_or_role or "motor_driver",
        }
        power_in = {
            "min_v": round(in_min, 2),
            "max_v": round(max(in_max, in_min + 1.0), 2),
            "nominal_v": round(min(max(in_max, 5.0), 12.0), 1),
            "typical_current_ma": 20,
            "max_current_ma": 100,
            "connector": "header_2_54mm",
        }
        signal = {"logic_level_v": 3.3, "five_v_tolerant": True, "protocols": ["PWM", "GPIO"]}
        specs_meta["v_range"] = f"{in_min:g}-{in_max:g}V"
        specs_meta["i_max_ma"] = i_ma
    elif category == "sensor":
        in_min = vmin if vmin is not None else 2.7
        in_max = vmax if vmax is not None else 5.5
        protos = ["I2C"] if any(k in nl for k in ("i2c", "vl53", "imu", "altimu", "minimu", "lsm", "lis", "lps", "tof")) else ["ADC", "GPIO"]
        power_in = {
            "min_v": round(in_min, 2),
            "max_v": round(in_max, 2),
            "nominal_v": 3.3 if in_min <= 3.3 <= in_max else round(in_min, 2),
            "typical_current_ma": 10,
            "max_current_ma": 40,
            "connector": "header_2_54mm",
        }
        signal = {
            "logic_level_v": 3.3,
            "five_v_tolerant": in_max >= 5.0,
            "i2c": {"role": "slave", "has_onboard_pullups": True} if "I2C" in protos else None,
            "protocols": protos,
        }
    elif category == "actuator":
        in_min = vmin if vmin is not None else 4.8
        in_max = vmax if vmax is not None else 6.0
        power_in = {
            "min_v": round(in_min, 2),
            "max_v": round(in_max, 2),
            "nominal_v": round((in_min + in_max) / 2, 1),
            "typical_current_ma": 250,
            "max_current_ma": max(500, i_ma),
            "is_inductive": True,
            "connector": "servo_3pin",
        }
        signal = {"logic_level_v": 3.3, "five_v_tolerant": True, "protocols": ["PWM"]}

    desc_bits = [f"Pololu #{pid} {name}"]
    if extra_desc:
        desc_bits.append(extra_desc[:140])
    elif vmin is not None and vmax is not None:
        desc_bits.append(f"Operating voltage: {vmin:g}V–{vmax:g}V, max current {i_ma}mA")

    tags = ["pololu", category, subcat.replace("_", " ")]
    if topo_or_role:
        tags.append(topo_or_role.replace("_", " "))
    for kw in ("boost", "buck", "step-up", "step-down", "stepper", "servo", "mosfet", "switch", "sensor", "motor"):
        if kw in nl and kw not in tags:
            tags.append(kw)

    full_name = name if nl.startswith("pololu") else f"Pololu {name}"
    return compact_dict({
        "id": f"pololu-{pid}",
        "name": full_name,
        "short_name": shorten(name, 34),
        "manufacturer": "Pololu",
        "sku": f"POLOLU-{pid}",
        "category": category,
        "subcategory": subcat,
        "description": ". ".join(desc_bits)[:220],
        "price_usd": round(price_usd, 2) if price_usd and price_usd > 0 else 0.0,
        "purchase_url": f"https://www.pololu.com/product/{pid}",
        "image_url": img_url,
        "source_badge": "Pololu",
        "power_in": power_in,
        "power_out": power_out,
        "driver": driver,
        "signal": signal,
        "mechanical": {
            "dimensions_mm": dims or [20.0, 15.0, 5.0],
            "weight_g": round(weight_g, 1),
            "breadboard_friendly": True,
        },
        "supported_sdks": ["Arduino", "CircuitPython"] if category in ("sensor", "driver", "actuator") else ["HardwareOnly"],
        "tags": list(dict.fromkeys(tags))[:10],
        "specs_meta": specs_meta,
    })


def parse_pololu_category_page(
    page_html: str,
    category: str,
    subcat: str,
    topo_or_role: Optional[str],
    curated_pololu_pids: set[str],
) -> list[dict[str, Any]]:
    by_pid: dict[str, dict[str, Any]] = {}
    tables = re.findall(r"<table[^>]*>.*?</table>", page_html, re.S)

    # 1. Regulator family voltage-option matrix tables (cat 132, 131, 133)
    for t in tables:
        if "Output voltage options" in t:
            trs = re.findall(r"<tr[^>]*>.*?</tr>", t, re.S)
            if len(trs) < 4:
                continue
            r0 = [strip_html_cell(c).lower() for c in re.findall(r"<t[hd][^>]*>.*?</t[hd]>", trs[0], re.S)]
            r1 = [strip_html_cell(c) for c in re.findall(r"<t[hd][^>]*>.*?</t[hd]>", trs[1], re.S)]
            # Voltage columns start at index 2 of r1
            v_cols = r1[2:]
            # Trailing headers after "output voltage options" in r0
            trail_idx = next((i for i, h in enumerate(r0) if "output voltage" in h), -1)
            trail_headers = r0[trail_idx + 1 :] if trail_idx >= 0 else []

            for tr in trs[2:]:
                cells = re.findall(r"<t[hd][^>]*>.*?</t[hd]>", tr, re.S)
                if len(cells) < len(v_cols) + 2:
                    continue
                fam = strip_html_cell(cells[1]).replace("family", "").strip()
                if not fam or fam.lower() == "regulator":
                    continue
                m_img = re.search(r'<img[^>]+src="([^"]+)"', cells[0])
                img_url = m_img.group(1) if m_img else None

                trail_cells = [strip_html_cell(c) for c in cells[2 + len(v_cols) :]]
                trail_map = {trail_headers[i]: trail_cells[i] for i in range(min(len(trail_headers), len(trail_cells)))}

                i_str = next((v for k, v in trail_map.items() if "current" in k), "")
                vmin_str = next((v for k, v in trail_map.items() if "min" in k and "voltage" in k), "")
                vmax_str = next((v for k, v in trail_map.items() if "max" in k and "voltage" in k), "")
                size_str = next((v for k, v in trail_map.items() if "size" in k), "")
                price_str = next((v for k, v in trail_map.items() if "price" in k), "")

                i_ma = parse_current_ma(i_str, 1000)
                vmin = first_float(vmin_str)
                vmax = first_float(vmax_str)
                dims = parse_pololu_size_mm(size_str)
                price = first_float(price_str) or 0.0
                topo_label = {"boost": "Step-Up", "buck": "Step-Down", "buck_boost": "Step-Up/Step-Down"}.get(topo_or_role or "", "Voltage")

                for vi, v_label in enumerate(v_cols):
                    cell = cells[2 + vi]
                    m_pid = re.search(r'href="/product/(\d+)"', cell)
                    if not m_pid:
                        continue
                    pid = m_pid.group(1)
                    if pid in curated_pololu_pids or pid in by_pid:
                        continue
                    cell_txt = strip_html_cell(cell)
                    if "adj" in v_label.lower():
                        nums = [float(x) for x in re.findall(r"\d+(?:\.\d+)?", cell_txt)]
                        vo_lo = nums[0] if nums else 2.5
                        vo_hi = nums[1] if len(nums) > 1 else max(vo_lo + 5.0, 12.0)
                        name = f"{fam} {vo_lo:g}-{vo_hi:g}V Adjustable {topo_label} Regulator"
                    else:
                        vo_lo = first_float(v_label) or 5.0
                        vo_hi = vo_lo
                        name = f"{fam} {vo_lo:g}V {topo_label} Voltage Regulator"
                    by_pid[pid] = make_pololu_part(
                        pid, name, category, subcat, topo_or_role,
                        price_usd=price, vmin=vmin, vmax=vmax, vout_min=vo_lo, vout_max=vo_hi,
                        i_ma=i_ma, dims=dims, img_url=img_url,
                    )

        # 2. Simple row-per-regulator tables (e.g. table[1] on cat 132/131/133)
        elif "Output voltage" in t and "Regulator" in t:
            trs = re.findall(r"<tr[^>]*>.*?</tr>", t, re.S)
            if len(trs) < 2:
                continue
            hdrs = [strip_html_cell(c).lower() for c in re.findall(r"<t[hd][^>]*>.*?</t[hd]>", trs[0], re.S)]
            for tr in trs[1:]:
                m_pid = re.search(r'href="/product/(\d+)"', tr)
                if not m_pid:
                    continue
                pid = m_pid.group(1)
                if pid in curated_pololu_pids or pid in by_pid:
                    continue
                cells = [strip_html_cell(c) for c in re.findall(r"<t[hd][^>]*>.*?</t[hd]>", tr, re.S)]
                rmap = {hdrs[i]: cells[i] for i in range(min(len(hdrs), len(cells)))}
                raw_name = re.sub(r"^#\d+:?\s*", "", cells[0]).strip()
                vo_str = next((v for k, v in rmap.items() if "output voltage" in k), "")
                vo_nums = [float(x) for x in re.findall(r"\d+(?:\.\d+)?", vo_str)]
                vo_lo = vo_nums[0] if vo_nums else None
                vo_hi = vo_nums[1] if len(vo_nums) > 1 else vo_lo
                i_ma = parse_current_ma(next((v for k, v in rmap.items() if "current" in k), ""), 1000)
                vmin = first_float(next((v for k, v in rmap.items() if "min" in k and "voltage" in k), ""))
                vmax = first_float(next((v for k, v in rmap.items() if "max" in k and "voltage" in k), ""))
                dims = parse_pololu_size_mm(next((v for k, v in rmap.items() if "size" in k), ""))
                price = first_float(next((v for k, v in rmap.items() if "price" in k), "")) or 0.0
                by_pid[pid] = make_pololu_part(
                    pid, raw_name, category, subcat, topo_or_role,
                    price_usd=price, vmin=vmin, vmax=vmax, vout_min=vo_lo, vout_max=vo_hi,
                    i_ma=i_ma, dims=dims,
                )

        # 3. Transposed motor/stepper driver comparison tables (cat 11, 120)
        elif ("operating voltage" in t.lower() or "motor channels" in t.lower() or "current per phase" in t.lower()):
            trs = re.findall(r"<tr[^>]*>.*?</tr>", t, re.S)
            prod_row_idx = None
            col_prods: list[tuple[int, str, str, Optional[str]]] = []
            for ri, tr in enumerate(trs[:6]):
                cells = re.findall(r"<t[hd][^>]*>.*?</t[hd]>", tr, re.S)
                found = []
                for ci, cell in enumerate(cells):
                    m_pid = re.search(r'href="/product/(\d+)"', cell)
                    if m_pid:
                        m_img = re.search(r'<img[^>]+src="([^"]+)"', cell)
                        found.append((ci, m_pid.group(1), strip_html_cell(cell), m_img.group(1) if m_img else None))
                if len(found) >= 2:
                    prod_row_idx = ri
                    col_prods = found
                    break
            if prod_row_idx is None:
                continue

            specs_by_col: dict[int, dict[str, str]] = {ci: {} for ci, _, _, _ in col_prods}
            for tr in trs[prod_row_idx + 1 :]:
                cells = [strip_html_cell(c) for c in re.findall(r"<t[hd][^>]*>.*?</t[hd]>", tr, re.S)]
                if len(cells) < 2:
                    continue
                label = cells[0].lower()
                for ci, _, _, _ in col_prods:
                    if ci < len(cells):
                        specs_by_col[ci][label] = cells[ci]

            for ci, pid, col_name, img_url in col_prods:
                if pid in curated_pololu_pids or pid in by_pid or not col_name:
                    continue
                smap = specs_by_col[ci]
                vmin = first_float(next((v for k, v in smap.items() if "min" in k and "voltage" in k), ""))
                vmax = first_float(next((v for k, v in smap.items() if "max" in k and "voltage" in k), ""))
                if vmin is None:
                    vr = next((v for k, v in smap.items() if "operating voltage" in k), "")
                    vnums = [float(x) for x in re.findall(r"\d+(?:\.\d+)?", vr)]
                    if len(vnums) >= 2:
                        vmin, vmax = vnums[0], vnums[1]
                i_str = next((v for k, v in smap.items() if "continuous" in k or "current per phase" in k or "current" in k), "")
                i_ma = parse_current_ma(i_str, 1500)
                dims = parse_pololu_size_mm(next((v for k, v in smap.items() if "size" in k), ""))
                price = first_float(next((v for k, v in smap.items() if "price" in k), "")) or 0.0
                nice_label = "Stepper Motor Driver" if subcat == "stepper_driver" else "Motor Driver"
                full = f"{col_name} {nice_label}" if "driver" not in col_name.lower() else col_name
                by_pid[pid] = make_pololu_part(
                    pid, full, category, subcat, topo_or_role,
                    price_usd=price, vmin=vmin, vmax=vmax, i_ma=i_ma, dims=dims, img_url=img_url,
                )

    # 4. Standard `<div class='category_product'>` cards (cat 121, 7, 79, 80, 23, 143, etc.)
    blocks = re.split(r"<div class=['\"]category_product['\"]>", page_html)[1:]
    for blk in blocks:
        m_pid = re.search(r"data-product-id=['\"](\d+)['\"]", blk)
        if not m_pid:
            continue
        pid = m_pid.group(1)
        if pid in curated_pololu_pids or pid in by_pid:
            continue
        m_title = re.search(r'title="Go to ([^"]+)"', blk) or re.search(rf'href="/product/{pid}"[^>]*>([^<]{{4,140}})</a>', blk)
        if not m_title:
            continue
        name = clean_str(m_title.group(1))
        m_img = re.search(r'<img[^>]+src="(https://a\.pololu-files\.com/picture/[^"]+)"', blk)
        img_url = m_img.group(1) if m_img else None
        m_price = re.search(r"\$(\d+(?:\.\d{2})?)", blk)
        price = float(m_price.group(1)) if m_price else 0.0
        # Grab paragraph description inside the card
        m_p = re.search(r"<p[^>]*>(.*?)</p>", blk, re.S)
        desc_txt = strip_html_cell(m_p.group(1)) if m_p else ""
        # Extract voltage/current hints from name + desc
        hint = f"{name} {desc_txt}"
        vnums = [float(x) for x in re.findall(r"(\d+(?:\.\d+)?)\s*(?:V|volts?)\b", hint, re.I) if 0.5 <= float(x) <= 60.0]
        vmin = min(vnums) if len(vnums) >= 2 else None
        vmax = max(vnums) if len(vnums) >= 2 else (vnums[0] if vnums else None)
        i_ma = parse_current_ma(hint, 1000)
        by_pid[pid] = make_pololu_part(
            pid, name, category, subcat, topo_or_role,
            price_usd=price, vmin=vmin, vmax=vmax, i_ma=i_ma, img_url=img_url, extra_desc=desc_txt,
        )

    return list(by_pid.values())


def harvest_pololu(curated_pololu_pids: set[str], quick: bool = False) -> list[dict[str, Any]]:
    cats = POLOLU_CATEGORIES[:3] if quick else POLOLU_CATEGORIES
    by_id: dict[str, dict[str, Any]] = {}
    for idx, (cat_id, cat, subcat, topo) in enumerate(cats):
        if idx > 0:
            time.sleep(0.8)
        url = f"https://www.pololu.com/category/{cat_id}"
        try:
            req = urllib.request.Request(
                url,
                headers={
                    "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
                    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
                    "Accept-Language": "en-US,en;q=0.9",
                },
            )
            with urllib.request.urlopen(req, timeout=25) as resp:
                raw = resp.read()
                if resp.headers.get("Content-Encoding", "").lower() == "gzip":
                    raw = gzip.decompress(raw)
                page_html = raw.decode("utf-8", errors="replace")
            items = parse_pololu_category_page(page_html, cat, subcat, topo, curated_pololu_pids)
            for item in items:
                if item["id"] not in by_id:
                    by_id[item["id"]] = item
        except Exception as e:
            print(f"  [Pololu warn] cat {cat_id}: {e}", file=sys.stderr)
    return list(by_id.values())


# ---------------------------------------------------------------------------
# Main orchestrator
# ---------------------------------------------------------------------------


def source_bucket(part: dict[str, Any]) -> str:
    pid = part.get("id", "")
    if pid.startswith("fl-"):
        return "parametrek_flashlights"
    if pid.startswith("bat-"):
        return "parametrek_batteries"
    if pid.startswith("ada-"):
        return "adafruit"
    if pid.startswith("lcsc-"):
        return "lcsc"
    if pid.startswith("pololu-"):
        return "pololu"
    return "other"


def main() -> int:
    ap = argparse.ArgumentParser(description="Harvest PinBridge free multi-source component catalog.")
    ap.add_argument("--out", default=str(DEFAULT_OUT), help="Output JSON file path")
    ap.add_argument("--quick", action="store_true", help="Fast smoke-test mode (smaller subset)")
    ap.add_argument("--sources", default="", help="Comma-separated subset of sources to run")
    args = ap.parse_args()

    out_path = Path(args.out)
    selected = [s.strip() for s in args.sources.split(",") if s.strip()] if args.sources else list(ALL_SOURCES)

    curated_ids, curated_ada_pids, curated_pololu_pids = load_curated_ids_and_urls()
    print(f"Curated catalog guard: {len(curated_ids)} IDs, {len(curated_ada_pids)} Adafruit PIDs, {len(curated_pololu_pids)} Pololu PIDs")

    # Load existing generated catalog so failed sources fall back cleanly
    existing_by_source: dict[str, list[dict[str, Any]]] = {s: [] for s in ALL_SOURCES}
    if out_path.exists():
        try:
            prev = json.loads(out_path.read_text(encoding="utf-8"))
            if isinstance(prev, list):
                for item in prev:
                    b = source_bucket(item)
                    existing_by_source.setdefault(b, []).append(item)
        except Exception:
            pass

    results_by_source: dict[str, list[dict[str, Any]]] = {}
    t_total = time.time()

    def run_source(src: str) -> list[dict[str, Any]]:
        t0 = time.time()
        print(f"Harvesting {src}...", flush=True)
        try:
            if src == "parametrek_flashlights":
                items = harvest_parametrek_flashlights(quick=args.quick)
            elif src == "parametrek_batteries":
                items = harvest_parametrek_batteries(quick=args.quick)
            elif src == "adafruit":
                items = harvest_adafruit(curated_ada_pids, quick=args.quick)
            elif src == "lcsc":
                items = harvest_lcsc(quick=args.quick)
            elif src == "pololu":
                items = harvest_pololu(curated_pololu_pids, quick=args.quick)
            else:
                raise ValueError(f"Unknown source: {src}")
            if not items and existing_by_source.get(src):
                print(f"  [fallback] {src} returned 0 items; keeping {len(existing_by_source[src])} cached items")
                return existing_by_source[src]
            print(f"  [ok] {src}: {len(items)} items ({time.time() - t0:.1f}s)", flush=True)
            return items
        except Exception as e:
            print(f"  [ERROR] {src} failed: {e}", file=sys.stderr)
            cached = existing_by_source.get(src, [])
            if cached:
                print(f"  [fallback] keeping {len(cached)} cached items for {src}", file=sys.stderr)
            return cached

    # Run independent sources in parallel (Pololu paces internally)
    with ThreadPoolExecutor(max_workers=len(selected)) as pool:
        futs = {pool.submit(run_source, s): s for s in selected}
        for fut in as_completed(futs):
            src = futs[fut]
            results_by_source[src] = fut.result()

    # Preserve non-selected sources from existing file if running a subset
    for src in ALL_SOURCES:
        if src not in results_by_source:
            results_by_source[src] = existing_by_source.get(src, [])

    # Merge & deduplicate (never colliding with curated IDs)
    merged: list[dict[str, Any]] = []
    seen_ids: set[str] = set(curated_ids)
    for src in ALL_SOURCES:
        for item in results_by_source.get(src, []):
            cid = item.get("id")
            if not cid or cid in seen_ids:
                continue
            seen_ids.add(cid)
            merged.append(item)

    if not merged:
        print("FATAL: Zero components harvested across all sources.", file=sys.stderr)
        return 1

    out_path.parent.mkdir(parents=True, exist_ok=True)
    raw_json = json.dumps(merged, separators=(",", ":"), ensure_ascii=False)
    out_path.write_text(raw_json, encoding="utf-8")

    size_mb = len(raw_json.encode("utf-8")) / (1024 * 1024)
    by_badge = Counter(p.get("source_badge", "Unknown") for p in merged)
    by_cat = Counter(p.get("category", "unknown") for p in merged)
    by_src = Counter(source_bucket(p) for p in merged)

    print("\n=== PinBridge Harvest Summary ===")
    print(f"Total generated parts : {len(merged):,}")
    print(f"Output file           : {out_path} ({size_mb:.2f} MB)")
    print(f"Elapsed               : {time.time() - t_total:.1f}s")
    print("\nBy source:")
    for k, v in by_src.most_common():
        print(f"  {k:24s} {v:5,}")
    print("\nBy source_badge:")
    for k, v in by_badge.most_common():
        print(f"  {k:24s} {v:5,}")
    print("\nBy category:")
    for k, v in by_cat.most_common():
        print(f"  {k:24s} {v:5,}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
