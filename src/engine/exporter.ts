/**
 * BOM (CSV) and printable Markdown wiring / assembly checklist export.
 */
import type { BuildProject, ComponentSpec, ValidationReport } from '@/types/schema';
import { buildContext, displayName, fmt, isMcu, normalizeI2cAddress } from './graphUtils';
import { analyzePower } from './powerBudget';

function csvCell(v: string | number | undefined | null): string {
  const s = v === undefined || v === null ? '' : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

interface BomLine {
  comp: ComponentSpec;
  qty: number;
  instances: string[];
  notes: string[];
}

function bomLines(project: BuildProject, catalog: ComponentSpec[]): BomLine[] {
  const ctx = buildContext(project, catalog);
  const lines = new Map<string, BomLine>();
  for (const { node, comp } of ctx.resolved.values()) {
    const line = lines.get(comp.id) ?? { comp, qty: 0, instances: [], notes: [] };
    line.qty++;
    line.instances.push(node.label?.trim() || node.instanceId);
    if (node.configured_v_out !== undefined) line.notes.push(`set output to ${node.configured_v_out}V`);
    if (node.configured_i2c_address) line.notes.push(`I2C addr ${normalizeI2cAddress(node.configured_i2c_address)}`);
    if (node.label && /Ω/.test(node.label)) line.notes.push(node.label);
    lines.set(comp.id, line);
  }
  return [...lines.values()];
}

export function exportBomCsv(project: BuildProject, catalog: ComponentSpec[]): string {
  const header = ['Qty', 'Part ID', 'Name', 'Manufacturer', 'SKU', 'Category', 'Unit Price (USD)', 'Line Total (USD)', 'Source', 'Purchase URL', 'Datasheet URL', 'Notes'];
  const rows = [header.map(csvCell).join(',')];
  let total = 0;
  for (const l of bomLines(project, catalog)) {
    const lineTotal = l.comp.price_usd * l.qty;
    total += lineTotal;
    rows.push(
      [
        l.qty,
        l.comp.id,
        l.comp.name,
        l.comp.manufacturer,
        l.comp.sku ?? '',
        l.comp.category,
        l.comp.price_usd.toFixed(2),
        lineTotal.toFixed(2),
        l.comp.source_badge ?? '',
        l.comp.purchase_url,
        l.comp.datasheet_url ?? '',
        [...new Set(l.notes)].join('; '),
      ]
        .map(csvCell)
        .join(','),
    );
  }
  rows.push(['', '', 'TOTAL', '', '', '', '', total.toFixed(2), '', '', '', ''].map(csvCell).join(','));
  return rows.join('\n') + '\n';
}

const md = (s: string) => s.replace(/\|/g, '\\|').replace(/\n/g, ' ');
const ICON = { error: '⛔', warning: '⚠️', info: 'ℹ️', pass: '✅' } as const;

export function exportWiringChecklistMarkdown(project: BuildProject, catalog: ComponentSpec[], report: ValidationReport): string {
  const ctx = buildContext(project, catalog);
  const power = analyzePower(project, catalog, ctx);
  const name = (id: string) => displayName(ctx.resolved.get(id));
  const out: string[] = [];

  out.push(`# ${project.name} — Assembly & Wiring Checklist`, '');
  if (project.description) out.push(`> ${project.description}`, '');
  const statusLabel = report.status === 'pass' ? '✅ PASS' : report.status === 'warning' ? '⚠️ WARNINGS' : '⛔ ERRORS';
  out.push(
    `**Status:** ${statusLabel} — ${report.errorCount} error(s), ${report.warningCount} warning(s), ${report.passCount} check(s) passed  `,
    `**Total cost:** $${report.totalCostUsd.toFixed(2)} · **Weight:** ${report.totalWeightG.toFixed(1)} g  `,
    `**System draw:** ${fmt(report.totalSystemDrawNominalMa)} mA typical / ${fmt(report.totalSystemDrawWorstCaseMa)} mA worst-case` +
      (report.estimatedRuntimeHours !== undefined ? ` · **Est. runtime:** ${fmt(report.estimatedRuntimeHours, 1)} h (85% usable capacity)` : ''),
    '',
  );
  if (project.target_sdk || report.sharedSdks.length) {
    out.push(`**Firmware:** ${project.target_sdk ?? report.sharedSdks.join(' / ')}`, '');
  }

  // BOM
  out.push('## 1. Bill of Materials', '', '| ✓ | Qty | Part | Manufacturer | Unit | Line | Notes |', '|---|---:|---|---|---:|---:|---|');
  let total = 0;
  for (const l of bomLines(project, catalog)) {
    const lt = l.comp.price_usd * l.qty;
    total += lt;
    const link = l.comp.purchase_url ? `[${md(l.comp.name)}](${l.comp.purchase_url})` : md(l.comp.name);
    const ds = l.comp.datasheet_url ? ` · [datasheet](${l.comp.datasheet_url})` : '';
    out.push(`| ☐ | ${l.qty} | ${link}${ds} | ${md(l.comp.manufacturer)} | $${l.comp.price_usd.toFixed(2)} | $${lt.toFixed(2)} | ${md([...new Set(l.notes)].join('; '))} |`);
  }
  out.push(`| | | **Total** | | | **$${total.toFixed(2)}** | |`, '');

  // Power rails
  const powerEdges = ctx.edges.filter((e) => e.type === 'power');
  out.push('## 2. Power Wiring (rail by rail)', '');
  if (powerEdges.length === 0) out.push('_No power connections drawn yet._', '');
  else {
    out.push('| ✓ | From | To | Rail | Load (typ / worst) | Note |', '|---|---|---|---:|---:|---|');
    for (const e of powerEdges) {
      const rail = power.outputRail(e.fromInstanceId);
      const d = power.details.get(e.toInstanceId);
      const load = d ? `${fmt(d.inputDraw.nom)} / ${fmt(d.inputDraw.worst)} mA` : '—';
      const railTxt = rail ? (rail.unregulated ? `${fmt(rail.min)}–${fmt(rail.max)}V` : `${fmt(rail.nominal)}V`) : '—';
      out.push(`| ☐ | ${md(name(e.fromInstanceId))} (+) | ${md(name(e.toInstanceId))} (VIN) | ${railTxt} | ${load} | ${md(e.label ?? '')} |`);
    }
    out.push('');
  }

  // Signals
  const signalEdges = ctx.edges.filter((e) => e.type !== 'power' && e.type !== 'mechanical');
  out.push('## 3. Signal Wiring', '');
  if (signalEdges.length === 0) out.push('_No signal connections drawn yet._', '');
  else {
    out.push('| ✓ | Type | From | To | Detail |', '|---|---|---|---|---|');
    for (const e of signalEdges) {
      const to = ctx.resolved.get(e.toInstanceId);
      const from = ctx.resolved.get(e.fromInstanceId);
      const dev = from && isMcu(from.comp) ? to : from;
      let detail = e.label ?? '';
      if (e.type === 'i2c' && dev) {
        const a = normalizeI2cAddress(dev.node.configured_i2c_address ?? dev.comp.signal?.i2c?.default_addresses?.[0]);
        detail = [detail, a ? `SDA/SCL, addr ${a}` : 'SDA/SCL'].filter(Boolean).join(' · ');
      } else if (e.type === 'spi') detail = [detail, 'SCK/MOSI/MISO + dedicated CS'].filter(Boolean).join(' · ');
      else if (e.type === 'uart') detail = [detail, 'TX→RX, RX→TX (crossed)'].filter(Boolean).join(' · ');
      out.push(`| ☐ | ${e.type.toUpperCase()} | ${md(name(e.fromInstanceId))} | ${md(name(e.toInstanceId))} | ${md(detail)} |`);
    }
    out.push('');
  }

  // Mechanical
  const mechEdges = ctx.edges.filter((e) => e.type === 'mechanical');
  if (mechEdges.length) {
    out.push('## 4. Mechanical Assembly', '');
    for (const e of mechEdges) out.push(`- [ ] Fit **${md(name(e.fromInstanceId))}** into/onto **${md(name(e.toInstanceId))}**${e.label ? ` — ${md(e.label)}` : ''}`);
    out.push('');
  }

  // Ground
  out.push('## 5. Common Ground Checklist', '');
  const grounded = [...new Set(ctx.edges.filter((e) => e.type !== 'mechanical').flatMap((e) => [e.fromInstanceId, e.toInstanceId]))];
  for (const id of grounded) {
    const c = ctx.resolved.get(id)?.comp;
    if (!c || c.category === 'mechanical') continue;
    if (c.power_in || c.power_out || c.signal) out.push(`- [ ] **${md(name(id))}** GND tied to the common ground bus`);
  }
  out.push('- [ ] Continuity-test GND between the battery (−) and every module before first power-up', '');

  // Margins
  out.push('## 6. Power Budget & Design Margins', '');
  if (report.powerMetrics.length === 0) out.push('_No power tree yet._', '');
  else {
    out.push('| Supply / regulator / switch | Rail | Load (worst) | Draw at input (typ / worst) | Rating | Headroom |', '|---|---:|---:|---:|---:|---:|');
    for (const m of report.powerMetrics) {
      const head = m.marginPct === undefined ? '—' : `${m.marginPct < 25 ? '⚠️ ' : ''}${fmt(m.marginPct, 0)}%`;
      out.push(
        `| ${md(m.componentName)} | ${fmt(m.railVoltageV)}V | ${fmt(m.downstreamLoadMa)} mA | ${fmt(m.inputDrawNominalMa)} / ${fmt(m.inputDrawWorstCaseMa)} mA | ${m.ratedMaxMa ?? '—'} mA | ${head} |`,
      );
    }
    out.push('');
    for (const m of report.powerMetrics) if (m.formula) out.push(`- \`${m.componentName}\`: ${m.formula}`);
    out.push('');
  }

  // Pins
  if (report.pinBudgets.length) {
    out.push('## 7. Pin Budget', '');
    for (const b of report.pinBudgets) {
      out.push(`**${md(b.mcuName)}** — GPIO ${b.gpio.used}/${b.gpio.available} · PWM ${b.pwm.used}/${b.pwm.available} · ADC ${b.adc.used}/${b.adc.available} · SPI devices ${b.spi.used} · UART ${b.uart.used}/${b.uart.available}`);
      if (b.i2cDevices.length) out.push('', ...b.i2cDevices.map((d) => `- I2C ${d.address} — ${md(d.name)}${d.collision ? ' ⛔ collision' : ''}`));
      out.push('');
    }
  }

  // Issues
  const open = report.issues.filter((i) => i.severity === 'error' || i.severity === 'warning');
  out.push('## 8. Open Issues', '');
  if (open.length === 0) out.push('✅ No open errors or warnings.', '');
  for (const i of open) {
    out.push(`- [ ] ${ICON[i.severity]} **${md(i.title)}** — ${md(i.summary)}`);
    if (i.formula) out.push(`  - Math: \`${i.formula}\``);
    for (const s of i.suggestions) out.push(`  - Fix: ${md(s.reason)}`);
  }
  const notes = report.issues.filter((i) => i.severity === 'info');
  if (notes.length) {
    out.push('', '### Notes', '');
    for (const i of notes) out.push(`- ${ICON.info} **${md(i.title)}** — ${md(i.summary)}`);
  }
  const passes = report.issues.filter((i) => i.severity === 'pass');
  if (passes.length) {
    out.push('', '### Passed checks', '');
    for (const i of passes) out.push(`- ${ICON.pass} ${md(i.title)}`);
  }
  out.push('', '---', '_Generated by PinBridge — deterministic checks; always verify against datasheets before powering up._', '');
  return out.join('\n');
}
