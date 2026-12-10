# PinBridge

**PinBridge** is an interactive electronic component compatibility checker, circuit graph workbench, and parametric hardware catalog. Wire together batteries, regulators, MOSFETs, microcontrollers, sensors, displays, actuators, and flashlights — PinBridge validates voltages, power budgets, design margins, logic levels, GPIO current drive, inductive flyback protection, common ground, I²C address conflicts, connector polarity, and mechanical fit in real time, and suggests one-click bridge fixes when parts clash.

**Live Production App:** [https://pinbridge.vercel.app](https://pinbridge.vercel.app)

---

## Features

- **Interactive Circuit Graph Canvas**:
  - Drag from any output port to an input port (or click-to-wire) with automatic connection-type inference (`Power`, `GPIO`, `I2C`, `SPI`, `UART`, `PWM`, `ADC`, `Mechanical`).
  - One-click **Wire Inspector** for atomic wire-type switching, detailed formula breakdowns, and one-click bridge-part insertion (`Insert`, `Replace`, `Add resistor`, `Reconfigure I2C address`).
  - Right-click wire context menu, hover `×` wire delete, and `Delete` / `Backspace` keyboard shortcuts.
  - **Node Configurator** for per-instance custom labels, adjustable regulator output voltages, flashlight/actuator brightness & load operating modes (Low / Medium / High / Turbo or custom mA) with live system draw, runtime, and margin recalculation, plus strap-selectable or custom I²C addresses.
- **9,900+ Part Parametric Catalog (100% Free, Zero Paid APIs)**:
  - Combines hand-curated electronics specs with a harvested multi-source catalog (`src/data/generated-catalog.json`):
    - **Parametrek Flashlights** & **Parametrek Batteries**
    - **Adafruit** active product catalog API
    - **JLCSearch / LCSC** components (plus optional on-demand live LCSC search across 500k+ parts)
    - **Pololu** regulator, driver, and sensor comparison tables
  - Filter by category, subcategory (including dedicated **Flashlights** chip), source, voltage range, max price, logic level (`3.3V` / `5V`), protocol (`I2C`, `SPI`, `UART`, `PWM`), and live compatibility with your active build.
- **URL & Spec-Text Importer**: Paste any product URL or raw datasheet text into `/api/import-part` to parse specs directly into your local build catalog.
- **Shareable Builds & Exports**: Share builds via compressed URL hash (`#build=...`), export BOM / wiring lists, and undo any edit cleanly.

---

## Architecture

| Layer | Path | Purpose |
| --- | --- | --- |
| Validation Engine | `src/engine/` | Power budget, voltage/margin checks, logic levels, inductive loads, bus & pin allocation, bridge solver |
| Catalog Store & API | `src/lib/catalogStore.ts`, `src/app/api/catalog/route.ts` | Server-side indexed search & facets across curated + `src/data/generated-catalog.json` + live LCSC |
| Part Importer API | `src/app/api/import-part/route.ts`, `src/lib/urlParser.ts` | SSRF-safe product page & raw datasheet text parser |
| Workbench UI | `src/components/` | `Workbench`, `SystemGraphCanvas`, `PartPickerSidebar`, `NodeConfiguratorPopover`, `WireInspectorPopover`, `CompatibilityPanel` |
| Catalog Harvester | `scripts/harvest_catalog.py` | Zero-dependency Python 3 stdlib harvester refreshing `src/data/generated-catalog.json` |

---

## Local Development

**Requirements:** Node.js 22+ and Python 3 (only needed if running the catalog harvester).

```bash
# Install dependencies
npm ci

# Start local dev server
npm run dev

# Type-check, run unit/integration tests, and create a production build
npm run typecheck
npm test
npm run build
```

---

## Free Automated Weekly Catalog Refresh

Because this repository is public, `.github/workflows/refresh-catalog.yml` runs on **GitHub-hosted `ubuntu-latest` runners for free**:

- **Schedule:** Every Sunday at `04:00 UTC` (`0 4 * * 0`), plus manual `workflow_dispatch`.
- **Steps:** Runs `python3 scripts/harvest_catalog.py` (Python 3 stdlib only, no API keys required), installs Node dependencies (`npm ci`), verifies `npm run typecheck` and `npm test`, and commits + pushes `src/data/generated-catalog.json` back to `main` only when catalog data changes.
- Individual upstream source hiccups preserve previously harvested entries for that source so the catalog never regresses.
