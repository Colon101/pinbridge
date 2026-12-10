import { describe, expect, it } from 'vitest';
import type { BridgeSuggestion, BuildEdge, BuildNode, BuildProject, ComponentSpec, ValidationReport } from '@/types/schema';
import {
  analyzePower,
  applyBridgeSuggestion,
  calcCurrentLimitingResistor,
  converterInputCurrentMa,
  evaluateCatalogCompatibility,
  exportBomCsv,
  exportWiringChecklistMarkdown,
  isSwapSuggestion,
  roundUpToE12,
  validateBuild,
} from '@/engine';

// ═════════════════════════════ inline fixture catalog ═════════════════════════════

function part(p: Partial<ComponentSpec> & Pick<ComponentSpec, 'id' | 'category'>): ComponentSpec {
  return {
    name: p.id,
    short_name: p.id,
    manufacturer: 'Test',
    description: '',
    price_usd: 1,
    purchase_url: `https://example.com/${p.id}`,
    mechanical: { dimensions_mm: [10, 10, 2], weight_g: 1 },
    supported_sdks: ['HardwareOnly'],
    ...p,
  };
}

const CATALOG: ComponentSpec[] = [
  part({
    id: 'lipo-1200',
    name: '3.7V 1200mAh LiPo',
    category: 'power_source',
    price_usd: 9.95,
    power_out: { min_v: 3.0, max_v: 4.2, nominal_v: 3.7, sag_min_v: 3.3, max_current_ma: 1200, peak_current_ma: 2400, topology: 'battery', capacity_mah: 1200, c_rating: 1, connector: 'jst_ph_2pin', polarity: 'standard' },
  }),
  part({
    id: 'lipo-reversed',
    name: 'Generic RC LiPo (reversed)',
    category: 'power_source',
    power_out: { min_v: 3.0, max_v: 4.2, nominal_v: 3.7, sag_min_v: 3.3, max_current_ma: 1000, topology: 'battery', capacity_mah: 1000, connector: 'jst_ph_2pin_reversed', polarity: 'reversed' },
  }),
  part({
    id: 'wall-12v',
    category: 'power_source',
    power_out: { min_v: 11.8, max_v: 12.2, nominal_v: 12, max_current_ma: 2000, topology: 'wall', connector: 'barrel_jack_5_5mm' },
  }),
  part({
    id: 'usb-5v',
    category: 'power_source',
    power_out: { min_v: 4.75, max_v: 5.25, nominal_v: 5, max_current_ma: 3000, topology: 'usb', connector: 'usb_c' },
  }),
  part({
    id: 'feather',
    name: 'Feather ESP32-S3',
    short_name: 'Feather',
    category: 'mcu',
    price_usd: 17.5,
    power_in: { min_v: 3.5, max_v: 6, nominal_v: 5, typical_current_ma: 80, max_current_ma: 200, polarity_protected: true, connector: 'usb_c', accepts_raw_battery: true },
    power_out: { min_v: 3.2, max_v: 3.4, nominal_v: 3.3, max_current_ma: 600, topology: 'onboard_reg' },
    signal: { logic_level_v: 3.3, five_v_tolerant: false, gpio_count: 21, gpio_max_ma: 12, pwm_count: 8, adc_count: 8, spi_count: 1, uart_count: 1, i2c: { role: 'master' }, protocols: ['I2C', 'SPI', 'GPIO', 'PWM', 'NeoPixel'] },
    supported_sdks: ['Arduino', 'CircuitPython', 'ESP-IDF'],
    tags: ['jst_ph_battery_input', 'lipo_charger'],
  }),
  part({
    id: 'uno',
    name: 'Arduino Uno R3',
    category: 'mcu',
    power_in: { min_v: 7, max_v: 12, nominal_v: 9, typical_current_ma: 50, max_current_ma: 100, connector: 'barrel_jack_5_5mm' },
    power_out: { min_v: 4.8, max_v: 5.1, nominal_v: 5, max_current_ma: 400, topology: 'onboard_reg' },
    signal: { logic_level_v: 5, five_v_tolerant: true, gpio_count: 14, gpio_max_ma: 20, pwm_count: 6, adc_count: 6, spi_count: 1, uart_count: 1, i2c: { role: 'master' }, protocols: ['I2C', 'NeoPixel'] },
    supported_sdks: ['Arduino'],
  }),
  part({
    id: 'tiny-mcu',
    category: 'mcu',
    signal: { logic_level_v: 3.3, gpio_count: 3, gpio_max_ma: 12, pwm_count: 3, adc_count: 0, uart_count: 1 },
    supported_sdks: ['Arduino'],
  }),
  part({
    id: 'spotlight',
    name: 'Unilight 10mm Spotlight',
    category: 'actuator',
    price_usd: 24.9,
    power_in: { min_v: 7.4, max_v: 8.4, nominal_v: 8, typical_current_ma: 80, max_current_ma: 100, inrush_multiplier: 1.25, connector: 'bare_leads' },
    mechanical: { dimensions_mm: [14, 10, 10], weight_g: 4.5, outer_diameter_mm: 10, breadboard_friendly: false },
  }),
  part({ id: 'tube-10', name: '10mm ID tube', category: 'mechanical', mechanical: { dimensions_mm: [25, 12, 12], weight_g: 6, inner_diameter_mm: 10 } }),
  part({ id: 'tube-10-5', name: '10.5mm ID tube', category: 'mechanical', mechanical: { dimensions_mm: [25, 12, 12], weight_g: 6, inner_diameter_mm: 10.5 } }),
  part({ id: 'tube-9', name: '9mm ID tube', category: 'mechanical', mechanical: { dimensions_mm: [25, 12, 12], weight_g: 6, inner_diameter_mm: 9 } }),
  part({ id: 'button', name: 'Tactile button', category: 'input', signal: { requires_gpio: 1 }, mechanical: { dimensions_mm: [6, 6, 5], weight_g: 0.5, pin_pitch_mm: 2.54 } }),
  part({
    id: 'boost-dual',
    name: 'TPS65131 Split Boost',
    category: 'regulator',
    price_usd: 9.95,
    power_in: { min_v: 2.7, max_v: 5.5, nominal_v: 3.7, typical_current_ma: 1, max_current_ma: 2000, idle_current_ma: 0 },
    power_out: { min_v: 4.5, max_v: 15, nominal_v: 8, adjustable: true, adjustable_min_v: 4.5, adjustable_max_v: 15, max_current_ma: 250, efficiency_pct: 82, topology: 'boost', dual_rail_negative: true },
  }),
  part({
    id: 'boost-single',
    name: 'Compact 8V Boost',
    category: 'regulator',
    price_usd: 7.95,
    power_in: { min_v: 2.7, max_v: 8, nominal_v: 3.7, typical_current_ma: 1, max_current_ma: 2000, idle_current_ma: 0 },
    power_out: { min_v: 5, max_v: 12, nominal_v: 8, adjustable: true, adjustable_min_v: 5, adjustable_max_v: 12, max_current_ma: 600, efficiency_pct: 88, topology: 'boost' },
    mechanical: { dimensions_mm: [11, 17, 3], weight_g: 1, breadboard_friendly: true },
  }),
  part({
    id: 'ldo-3v3',
    name: '3.3V LDO',
    category: 'regulator',
    power_in: { min_v: 4.5, max_v: 12, nominal_v: 5, typical_current_ma: 5, max_current_ma: 800, idle_current_ma: 5 },
    power_out: { min_v: 3.3, max_v: 3.3, nominal_v: 3.3, max_current_ma: 500, topology: 'ldo' },
  }),
  part({
    id: 'mosfet-ll',
    name: 'Logic-Level MOSFET Switch',
    category: 'driver',
    price_usd: 3.95,
    power_out: { min_v: 3, max_v: 30, nominal_v: 12, max_current_ma: 1500, peak_current_ma: 3000, topology: 'switch' },
    driver: { max_load_v: 30, max_load_current_ma: 1500, min_gate_logic_v: 2.5, has_flyback_diode: true, pwm_capable: true, role: 'mosfet_switch' },
    signal: { logic_level_v: 3.3, five_v_tolerant: true, requires_gpio: 1 },
  }),
  part({
    id: 'mosfet-bare',
    name: 'Bare MOSFET (no diode)',
    category: 'driver',
    price_usd: 1,
    driver: { max_load_v: 30, max_load_current_ma: 3000, min_gate_logic_v: 2.0, has_flyback_diode: false, role: 'mosfet_switch' },
  }),
  part({
    id: 'irf520',
    name: 'IRF520 MOSFET Module',
    category: 'driver',
    driver: { max_load_v: 100, max_load_current_ma: 5000, min_gate_logic_v: 4.5, has_flyback_diode: false, role: 'mosfet_switch' },
  }),
  part({
    id: 'switch-85ma',
    name: '85mA Load Switch',
    category: 'driver',
    driver: { max_load_v: 15, max_load_current_ma: 85, min_gate_logic_v: 1.5, role: 'mosfet_switch' },
  }),
  part({
    id: 'motor-driver',
    name: 'Dual H-Bridge',
    category: 'driver',
    driver: { max_load_v: 13.5, max_load_current_ma: 1200, min_gate_logic_v: 2.7, has_flyback_diode: true, channels: 2, role: 'motor_driver' },
  }),
  part({
    id: 'lamp-80',
    name: '80mA Lamp',
    category: 'actuator',
    power_in: { min_v: 3.0, max_v: 4.3, nominal_v: 3.7, typical_current_ma: 80, max_current_ma: 80 },
  }),
  part({
    id: 'load-8v-100',
    name: '8V 100mA load',
    category: 'actuator',
    power_in: { min_v: 7.5, max_v: 8.5, nominal_v: 8, typical_current_ma: 100, max_current_ma: 100 },
  }),
  part({
    id: 'solenoid-12v',
    name: '12V Solenoid',
    category: 'actuator',
    power_in: { min_v: 10, max_v: 12.5, nominal_v: 12, typical_current_ma: 600, max_current_ma: 600, is_inductive: true },
  }),
  part({
    id: 'led-red',
    name: 'Raw red LED',
    category: 'actuator',
    power_in: { min_v: 1.8, max_v: 2.2, nominal_v: 2.0, typical_current_ma: 20, max_current_ma: 20, requires_current_limiting: true, forward_voltage_v: 2.0 },
  }),
  part({ id: 'resistor-kit', name: 'Resistor kit 220Ω–10kΩ', category: 'passive', price_usd: 1.5, tags: ['resistor', 'current-limiting'] }),
  part({ id: 'diode-1n4007', name: '1N4007 Flyback Diode', category: 'passive', price_usd: 0.25, tags: ['flyback', 'diode'] }),
  part({
    id: 'oled-3v3',
    name: 'SSD1306 OLED, 3.3V only',
    category: 'display',
    power_in: { min_v: 3.0, max_v: 3.6, nominal_v: 3.3, typical_current_ma: 12, max_current_ma: 20 },
    signal: { logic_level_v: 3.3, five_v_tolerant: false, i2c: { role: 'slave', default_addresses: ['0x3C'], configurable_addresses: ['0x3D'] }, protocols: ['I2C'] },
    supported_sdks: ['Arduino', 'CircuitPython'],
  }),
  part({
    id: 'lcd-5v',
    name: '1602 LCD (5V I2C)',
    category: 'display',
    power_in: { min_v: 4.5, max_v: 5.5, nominal_v: 5, typical_current_ma: 60, max_current_ma: 120 },
    signal: { logic_level_v: 5, five_v_tolerant: false, i2c: { role: 'slave', default_addresses: ['0x27'] }, protocols: ['I2C'] },
    supported_sdks: ['Arduino'],
  }),
  part({
    id: 'neopixel',
    name: 'NeoPixel ring',
    category: 'display',
    power_in: { min_v: 4.5, max_v: 5.5, nominal_v: 5, typical_current_ma: 100, max_current_ma: 720 },
    signal: { logic_level_v: 5, protocols: ['NeoPixel'] },
    supported_sdks: ['Arduino', 'CircuitPython'],
  }),
  part({
    id: 'bss138',
    name: 'BSS138 Level Shifter',
    category: 'bridge',
    driver: { max_load_v: 5.5, max_load_current_ma: 10, min_gate_logic_v: 1.8, channels: 4, role: 'level_shifter' },
    signal: { protocols: ['I2C', 'UART', 'GPIO'] },
    tags: ['bss138', 'i2c-safe'],
  }),
  part({
    id: 'txb0104',
    name: 'TXB0104 Level Shifter',
    category: 'bridge',
    driver: { max_load_v: 5.5, max_load_current_ma: 10, min_gate_logic_v: 1.2, channels: 4, role: 'level_shifter' },
    signal: { protocols: ['SPI', 'GPIO'] },
    tags: ['spi', 'fast', 'not-for-i2c'],
  }),
  part({
    id: 'sht40',
    name: 'SHT40',
    category: 'sensor',
    price_usd: 5.95,
    power_in: { min_v: 1.08, max_v: 3.6, nominal_v: 3.3, typical_current_ma: 0.4, max_current_ma: 0.5 },
    signal: { logic_level_v: 3.3, i2c: { role: 'slave', default_addresses: ['0x44'] }, protocols: ['I2C'] },
    supported_sdks: ['Arduino', 'CircuitPython'],
  }),
  part({
    id: 'bme280',
    name: 'BME280, comma, test',
    category: 'sensor',
    power_in: { min_v: 1.7, max_v: 3.6, nominal_v: 3.3, typical_current_ma: 1, max_current_ma: 1 },
    signal: { logic_level_v: 3.3, i2c: { role: 'slave', default_addresses: ['0x77'], configurable_addresses: ['0x76'] }, protocols: ['I2C'] },
    supported_sdks: ['Arduino', 'CircuitPython'],
  }),
  part({
    id: 'tca9548a',
    name: 'TCA9548A I2C Mux',
    category: 'bridge',
    driver: { max_load_v: 5.5, max_load_current_ma: 10, min_gate_logic_v: 1.65, channels: 8, role: 'i2c_mux' },
    signal: { logic_level_v: 3.3, five_v_tolerant: true, i2c: { role: 'mux', default_addresses: ['0x70'], configurable_addresses: ['0x71', '0x72'], channels: 8 }, protocols: ['I2C'] },
    supported_sdks: ['Arduino', 'CircuitPython'],
  }),
  part({ id: 'perfboard', name: 'Perfboard 2.54mm', category: 'mechanical', mechanical: { dimensions_mm: [70, 50, 1.6], weight_g: 10, pin_pitch_mm: 2.54, is_perfboard: true, breadboard_friendly: true } }),
  part({ id: 'smd-imu', name: 'Bare SMD IMU', category: 'sensor', mechanical: { dimensions_mm: [3, 3, 1], weight_g: 0.1, pin_pitch_mm: 0.5, breadboard_friendly: false } }),
  part({ id: 'micropython-only', name: 'MicroPython-only sensor', category: 'sensor', supported_sdks: ['MicroPython'] }),
];

// ═════════════════════════════ helpers ═════════════════════════════

let edgeSeq = 0;
function project(nodes: Array<[string, string, Partial<BuildNode>?]>, edges: Array<[string, string, BuildEdge['type'], string?]>, extra: Partial<BuildProject> = {}): BuildProject {
  return {
    id: 'p',
    name: 'Test build',
    nodes: nodes.map(([instanceId, componentId, rest], i) => ({ instanceId, componentId, position: { x: i * 200, y: 0 }, ...rest })),
    edges: edges.map(([from, to, type, id]) => ({ id: id ?? `e${++edgeSeq}`, fromInstanceId: from, toInstanceId: to, type })),
    ...extra,
  };
}

const run = (p: BuildProject) => validateBuild(p, CATALOG);
const errors = (r: ValidationReport) => r.issues.filter((i) => i.severity === 'error');
const byDomain = (r: ValidationReport, domain: string, severity?: string) =>
  r.issues.filter((i) => i.domain === domain && (!severity || i.severity === severity));
const firstSuggestion = (r: ValidationReport, pred: (s: BridgeSuggestion) => boolean) =>
  r.issues.flatMap((i) => i.suggestions).find(pred);

function larpBroken(): BuildProject {
  return project(
    [
      ['bat', 'lipo-1200'],
      ['mcu', 'feather'],
      ['spot', 'spotlight'],
      ['btn', 'button'],
      ['tube', 'tube-10'],
    ],
    [
      ['bat', 'mcu', 'power', 'e-bat-mcu'],
      ['bat', 'spot', 'power', 'e-bat-spot'],
      ['mcu', 'spot', 'gpio', 'e-mcu-spot'],
      ['mcu', 'btn', 'gpio', 'e-mcu-btn'],
      ['spot', 'tube', 'mechanical', 'e-spot-tube'],
    ],
    { name: 'LARP Glove' },
  );
}

// ═════════════════════════════ tests ═════════════════════════════

describe('LARP glove (dzuma build)', () => {
  it('broken state: catches 3.7V→8V undervoltage, GPIO overcurrent and 10mm-in-10mm clearance', () => {
    const r = run(larpBroken());
    expect(r.status).toBe('error');

    const under = r.issues.find((i) => i.id === 'voltage-under-e-bat-spot')!;
    expect(under.severity).toBe('error');
    expect(under.domain).toBe('voltage');
    expect(under.affectedEdgeIds).toEqual(['e-bat-spot']);
    // prefers the efficient single-rail boost over the dual-rail TPS65131
    expect(under.suggestions[0].bridgeComponentId).toBe('boost-single');
    expect(under.suggestions[0].configured_v_out).toBe(8);
    expect(under.suggestions[0].actionType).toBe('insert_between');

    const gpio = byDomain(r, 'gpio_drive', 'error')[0];
    expect(gpio.affectedEdgeIds).toEqual(['e-mcu-spot']);
    expect(gpio.summary).toMatch(/12mA/);
    expect(gpio.suggestions[0].bridgeComponentId).toBe('mosfet-ll');

    const mech = byDomain(r, 'mechanical', 'warning')[0];
    expect(mech.title).toMatch(/Zero-clearance/);
    expect(mech.formula).toContain('0.00mm');
    expect(mech.suggestions[0].bridgeComponentId).toBe('tube-10-5');
    expect(isSwapSuggestion(mech.suggestions[0])).toBe(true);
  });

  it('2 clicks (Insert Boost, Insert MOSFET) clear every error; housing swap gives a clean pass', () => {
    let p = larpBroken();
    const boost = firstSuggestion(run(p), (s) => s.bridgeComponentId === 'boost-single')!;
    p = applyBridgeSuggestion(p, boost, CATALOG);
    const mosfet = firstSuggestion(run(p), (s) => s.bridgeComponentId === 'mosfet-ll')!;
    p = applyBridgeSuggestion(p, mosfet, CATALOG);

    const r = run(p);
    expect(errors(r)).toEqual([]);
    expect(r.issues.find((i) => i.id === 'voltage-pass')).toBeDefined();
    expect(r.issues.find((i) => i.id === 'gate-threshold-pass')).toBeDefined();
    expect(r.issues.find((i) => i.id === 'common-ground')?.severity).toBe('info');

    // topology: battery → boost(8V) → MOSFET → spotlight, MCU → MOSFET gate
    const boostNode = p.nodes.find((n) => n.componentId === 'boost-single')!;
    const fetNode = p.nodes.find((n) => n.componentId === 'mosfet-ll')!;
    expect(boostNode.configured_v_out).toBe(8);
    const has = (f: string, t: string, type: string) => p.edges.some((e) => e.fromInstanceId === f && e.toInstanceId === t && e.type === type);
    expect(has('bat', boostNode.instanceId, 'power')).toBe(true);
    expect(has(boostNode.instanceId, fetNode.instanceId, 'power')).toBe(true);
    expect(has(fetNode.instanceId, 'spot', 'power')).toBe(true);
    expect(has('mcu', fetNode.instanceId, 'gpio')).toBe(true);
    expect(p.edges.some((e) => e.toInstanceId === 'spot' && e.fromInstanceId === 'mcu')).toBe(false);
    expect(boostNode.position).toBeDefined();

    const housing = firstSuggestion(r, (s) => s.bridgeComponentId === 'tube-10-5')!;
    p = applyBridgeSuggestion(p, housing, CATALOG);
    const final = run(p);
    expect(final.status).toBe('pass');
    expect(final.issues.find((i) => i.id === 'mechanical-pass')).toBeDefined();
    expect(final.issues.find((i) => i.id === 'margin-pass')).toBeDefined();
  });

  it('is order independent: MOSFET first, then boost lands upstream of the switch', () => {
    let p = larpBroken();
    p = applyBridgeSuggestion(p, firstSuggestion(run(p), (s) => s.bridgeComponentId === 'mosfet-ll')!, CATALOG);
    const r1 = run(p);
    const fet = p.nodes.find((n) => n.componentId === 'mosfet-ll')!.instanceId;
    const boost = firstSuggestion(r1, (s) => s.bridgeComponentId === 'boost-single')!;
    expect(boost.toInstanceId).toBe(fet); // inserted on battery → MOSFET, not after the switch
    p = applyBridgeSuggestion(p, boost, CATALOG);
    expect(errors(run(p))).toEqual([]);
  });

  it('flags the TPS65131 negative rail as overkill info', () => {
    const p = project(
      [
        ['bat', 'lipo-1200'],
        ['boost', 'boost-dual', { configured_v_out: 8 }],
        ['load', 'load-8v-100'],
      ],
      [
        ['bat', 'boost', 'power'],
        ['boost', 'load', 'power'],
      ],
    );
    const info = run(p).issues.find((i) => i.id === 'overkill-dual-rail-boost')!;
    expect(info.severity).toBe('info');
    expect(info.suggestions[0]?.bridgeComponentId).toBe('boost-single');
  });
});

describe('power budget math', () => {
  const tree = () =>
    project(
      [
        ['bat', 'lipo-1200'],
        ['boost', 'boost-dual', { configured_v_out: 8 }],
        ['load', 'load-8v-100'],
      ],
      [
        ['bat', 'boost', 'power'],
        ['boost', 'load', 'power'],
      ],
    );

  it('I_in = (V_out × I_out) / (V_in × η) at nominal and at battery sag', () => {
    const r = run(tree());
    const boost = r.powerMetrics.find((m) => m.instanceId === 'boost')!;
    expect(boost.railVoltageV).toBe(8);
    expect(boost.efficiencyPct).toBe(82);
    expect(boost.downstreamLoadMa).toBe(100);
    expect(boost.inputDrawNominalMa).toBeCloseTo((8 * 100) / (3.7 * 0.82), 1); // 263.7mA
    expect(boost.inputDrawWorstCaseMa).toBeCloseTo((8 * 100) / (3.3 * 0.82), 1); // 295.6mA at sag
    expect(boost.formula).toContain('295.6mA');
    expect(boost.utilizationPct).toBe(40);
    expect(boost.marginPct).toBe(60);
    expect(converterInputCurrentMa(8, 100, 3.3, 82)).toBeCloseTo(295.64, 2);

    const bat = r.powerMetrics.find((m) => m.instanceId === 'bat')!;
    expect(bat.inputDrawWorstCaseMa).toBeCloseTo(295.6, 1);
    expect(r.totalSystemDrawNominalMa).toBeCloseTo(263.7, 1);
    expect(r.estimatedRuntimeHours).toBeCloseTo((1200 * 0.85) / 263.7, 1);
  });

  it('applies inrush to worst case and propagates through pass-through switches', () => {
    const p = project(
      [
        ['bat', 'lipo-1200'],
        ['boost', 'boost-single', { configured_v_out: 8 }],
        ['fet', 'mosfet-ll'],
        ['spot', 'spotlight'],
      ],
      [
        ['bat', 'boost', 'power'],
        ['boost', 'fet', 'power'],
        ['fet', 'spot', 'power'],
      ],
    );
    const a = analyzePower(p, CATALOG);
    expect(a.outputRail('fet')?.nominal).toBe(8); // switch passes the 8V rail through
    expect(a.details.get('fet')!.inputDraw.worst).toBe(125); // 100mA × 1.25 inrush
    expect(a.details.get('fet')!.inputDraw.nom).toBe(80);
  });

  it('LDO: I_in = I_out + I_q and heat warning above 0.75W', () => {
    const p = project(
      [
        ['wall', 'wall-12v'],
        ['ldo', 'ldo-3v3'],
        ['oled', 'oled-3v3'],
        ['oled2', 'oled-3v3'],
      ],
      [
        ['wall', 'ldo', 'power'],
        ['ldo', 'oled', 'power'],
        ['ldo', 'oled2', 'power'],
      ],
    );
    const a = analyzePower(p, CATALOG);
    expect(a.details.get('ldo')!.inputDraw.cont).toBe(45); // 2×20 + 5 quiescent
    expect(a.details.get('ldo')!.heatW).toBeCloseTo((12.2 - 3.3) * 0.04, 3);

    expect(run(p).issues.some((i) => i.id === 'power-ldo-heat-ldo')).toBe(false); // 0.36W is fine

    const hot = project(
      [
        ['wall', 'wall-12v'],
        ['ldo', 'ldo-3v3'],
        ['l1', 'lamp-80'],
        ['l2', 'lamp-80'],
      ],
      [
        ['wall', 'ldo', 'power'],
        ['ldo', 'l1', 'power'],
        ['ldo', 'l2', 'power'],
      ],
    );
    const heat = run(hot).issues.find((i) => i.id === 'power-ldo-heat-ldo')!;
    expect(heat.severity).toBe('warning');
    expect(heat.formula).toContain('(12.20V − 3.30V) × 160.0mA = 1.424W');
  });

  it('survives power-edge cycles', () => {
    const p = project(
      [
        ['a', 'mosfet-ll'],
        ['b', 'mosfet-bare'],
      ],
      [
        ['a', 'b', 'power'],
        ['b', 'a', 'power'],
      ],
    );
    expect(() => run(p)).not.toThrow();
  });
});

describe('design margin (25% headroom rule)', () => {
  const build = (sw: string, load: string) =>
    project(
      [
        ['bat', 'lipo-1200'],
        ['mcu', 'feather'],
        ['sw', sw],
        ['load', load],
      ],
      [
        ['bat', 'mcu', 'power'],
        ['bat', 'sw', 'power'],
        ['mcu', 'sw', 'gpio'],
        ['sw', 'load', 'power'],
      ],
    );

  it('80mA on an 85mA switch → design_margin warning with exact headroom', () => {
    const r = run(build('switch-85ma', 'lamp-80'));
    const w = r.issues.find((i) => i.id === 'margin-sw')!;
    expect(w.severity).toBe('warning');
    expect(w.domain).toBe('design_margin');
    expect(w.title).toMatch(/6% headroom/);
    expect(w.formula).toContain('80.0mA / 85mA = 94.1%');
    expect(w.explanation).toMatch(/inrush/);
    expect(errors(r)).toEqual([]);
  });

  it('80mA on a 1500mA MOSFET → pass', () => {
    const r = run(build('mosfet-ll', 'lamp-80'));
    expect(r.issues.find((i) => i.id === 'margin-sw')).toBeUndefined();
    expect(r.issues.find((i) => i.id === 'margin-pass')).toBeDefined();
    expect(r.powerMetrics.find((m) => m.instanceId === 'sw')!.utilizationPct).toBeCloseTo(5.3, 1);
  });

  it('100mA on an 85mA switch → overcurrent error with a higher-rated swap', () => {
    const p = project(
      [
        ['wall', 'wall-12v'],
        ['boost', 'boost-single', { configured_v_out: 8 }],
        ['sw', 'switch-85ma'],
        ['load', 'load-8v-100'],
      ],
      [
        ['wall', 'sw', 'power'],
        ['sw', 'load', 'power'],
      ],
    );
    const e = run(p).issues.find((i) => i.id === 'power-overcurrent-sw')!;
    expect(e.severity).toBe('error');
    expect(e.domain).toBe('power_budget');
  });
});

describe('connector & polarity', () => {
  it('reversed JST-PH LiPo into a Feather is a destructive error', () => {
    const r = run(project([['bat', 'lipo-reversed'], ['mcu', 'feather']], [['bat', 'mcu', 'power', 'e-rev']]));
    const e = r.issues.find((i) => i.domain === 'connector_polarity')!;
    expect(e.severity).toBe('error');
    expect(e.title).toMatch(/DESTRUCTIVE REVERSE POLARITY/);
    expect(e.affectedEdgeIds).toEqual(['e-rev']);
    expect(e.suggestions[0].bridgeComponentId).toBe('lipo-1200');
    expect(isSwapSuggestion(e.suggestions[0])).toBe(true);
  });

  it('standard-polarity LiPo passes the connector check', () => {
    const r = run(project([['bat', 'lipo-1200'], ['mcu', 'feather']], [['bat', 'mcu', 'power']]));
    expect(r.issues.find((i) => i.id === 'connector-pass')).toBeDefined();
  });
});

describe('MOSFET gate threshold', () => {
  it('IRF520 + 3.3V Feather → logic_level error with logic-level MOSFET swap', () => {
    const p = project(
      [
        ['wall', 'wall-12v'],
        ['mcu', 'feather'],
        ['fet', 'irf520'],
        ['sol', 'solenoid-12v'],
        ['d', 'diode-1n4007'],
      ],
      [
        ['wall', 'fet', 'power'],
        ['mcu', 'fet', 'gpio', 'e-gate'],
        ['fet', 'sol', 'power'],
        ['sol', 'd', 'power'],
      ],
    );
    const r = run(p);
    const e = r.issues.find((i) => i.id === 'gate-threshold-e-gate')!;
    expect(e.severity).toBe('error');
    expect(e.domain).toBe('logic_level');
    expect(e.formula).toBe('V_GPIO = 3.3V < V_gate(required) = 4.5V');
    const swap = e.suggestions.find(isSwapSuggestion)!;
    expect(swap.bridgeComponentId).toBe('mosfet-ll');
    expect(swap.targetInstanceId).toBe('fet');
    expect(e.suggestions.some((s) => s.bridgeComponentId === 'txb0104')).toBe(true);

    const fixed = run(applyBridgeSuggestion(p, swap, CATALOG));
    expect(fixed.issues.find((i) => i.domain === 'logic_level' && i.severity === 'error')).toBeUndefined();
    expect(errors(fixed)).toEqual([]);
  });
});

describe('logic level & 5V tolerance', () => {
  it('5V Uno ↔ 3.3V non-tolerant OLED → destructive error + BSS138 (not TXB) suggestion', () => {
    const p = project(
      [
        ['uno', 'uno'],
        ['oled', 'oled-3v3'],
      ],
      [['uno', 'oled', 'i2c', 'e-i2c']],
    );
    const r = run(p);
    const e = r.issues.find((i) => i.id === 'logic-level-e-i2c')!;
    expect(e.severity).toBe('error');
    expect(e.title).toMatch(/5V signal will damage/);
    expect(e.suggestions[0].bridgeComponentId).toBe('bss138');
    expect(e.suggestions[0].targetEdgeId).toBe('e-i2c');

    const fixed = applyBridgeSuggestion(p, e.suggestions[0], CATALOG);
    expect(fixed.nodes.some((n) => n.componentId === 'bss138')).toBe(true);
    expect(run(fixed).issues.filter((i) => i.domain === 'logic_level' && i.severity === 'error')).toEqual([]);
  });

  it('3.3V MCU → 5V NeoPixel data → threshold warning (not an error)', () => {
    const r = run(project([['mcu', 'feather'], ['px', 'neopixel']], [['mcu', 'px', 'gpio', 'e-px']]));
    const w = r.issues.find((i) => i.id === 'logic-threshold-e-px')!;
    expect(w.severity).toBe('warning');
    expect(w.formula).toContain('3.50V');
    expect(r.issues.find((i) => i.id === 'logic-level-e-px')).toBeUndefined();
  });
});

describe('I2C bus', () => {
  it('dual SHT40 (fixed 0x44) → error + TCA9548A mux, 1-click fixes it', () => {
    const p = project(
      [
        ['mcu', 'feather'],
        ['s1', 'sht40'],
        ['s2', 'sht40'],
      ],
      [
        ['mcu', 's1', 'i2c'],
        ['mcu', 's2', 'i2c', 'e-s2'],
      ],
    );
    const r = run(p);
    const e = r.issues.find((i) => i.domain === 'protocol_bus')!;
    expect(e.severity).toBe('error');
    expect(e.title).toContain('0x44');
    expect(e.suggestions[0].bridgeComponentId).toBe('tca9548a');
    expect(e.suggestions[0].targetEdgeId).toBe('e-s2');
    expect(r.pinBudgets[0].i2cDevices.filter((d) => d.collision)).toHaveLength(2);

    const fixed = applyBridgeSuggestion(p, e.suggestions[0], CATALOG);
    const mux = fixed.nodes.find((n) => n.componentId === 'tca9548a')!;
    expect(fixed.edges.some((x) => x.fromInstanceId === mux.instanceId && x.toInstanceId === 's2' && x.type === 'i2c')).toBe(true);
    const r2 = run(fixed);
    expect(r2.issues.filter((i) => i.domain === 'protocol_bus' && i.severity !== 'pass')).toEqual([]);
    expect(r2.issues.find((i) => i.id === 'i2c-pass')).toBeDefined();
  });

  it('dual BME280 (0x77) → warning + address-jumper fix to 0x76', () => {
    const p = project(
      [
        ['mcu', 'feather'],
        ['b1', 'bme280'],
        ['b2', 'bme280'],
      ],
      [
        ['mcu', 'b1', 'i2c'],
        ['mcu', 'b2', 'i2c'],
      ],
    );
    const r = run(p);
    const w = r.issues.find((i) => i.domain === 'protocol_bus')!;
    expect(w.severity).toBe('warning');
    const fix = w.suggestions[0];
    expect(fix.actionType).toBe('configure_address');
    expect(fix.targetInstanceId).toBe('b2');
    expect(fix.configured_i2c_address).toBe('0x76');
    const fixed = applyBridgeSuggestion(p, fix, CATALOG);
    expect(fixed.nodes.find((n) => n.instanceId === 'b2')!.configured_i2c_address).toBe('0x76');
    expect(run(fixed).issues.find((i) => i.id === 'i2c-pass')).toBeDefined();
  });
});

describe('inductive loads', () => {
  it('switch without flyback diode → error; add_parallel diode clears it', () => {
    const p = project(
      [
        ['wall', 'wall-12v'],
        ['mcu', 'feather'],
        ['fet', 'mosfet-bare'],
        ['sol', 'solenoid-12v'],
      ],
      [
        ['wall', 'fet', 'power'],
        ['mcu', 'fet', 'gpio'],
        ['fet', 'sol', 'power'],
      ],
    );
    const r = run(p);
    const e = r.issues.find((i) => i.domain === 'inductive_load')!;
    expect(e.severity).toBe('error');
    const diode = e.suggestions.find((s) => s.actionType === 'add_parallel')!;
    expect(diode.bridgeComponentId).toBe('diode-1n4007');
    const r2 = run(applyBridgeSuggestion(p, diode, CATALOG));
    expect(r2.issues.filter((i) => i.domain === 'inductive_load' && i.severity === 'error')).toEqual([]);
    expect(r2.issues.find((i) => i.id === 'inductive-pass')).toBeDefined();
  });

  it('solenoid straight on a GPIO pin → inductive + gpio_drive errors', () => {
    const r = run(project([['mcu', 'feather'], ['sol', 'solenoid-12v']], [['mcu', 'sol', 'gpio']]));
    expect(byDomain(r, 'inductive_load', 'error')).toHaveLength(1);
    expect(byDomain(r, 'gpio_drive', 'error')).toHaveLength(1);
  });
});

describe('current-limiting resistor', () => {
  it('E12 rounding always rounds up', () => {
    expect(roundUpToE12(108.3)).toBe(120);
    expect(roundUpToE12(150)).toBe(150);
    expect(roundUpToE12(8.3)).toBe(10);
    expect(roundUpToE12(471)).toBe(560);
    expect(roundUpToE12(3300)).toBe(3300);
  });

  it('R = (V_supply − V_f) / I_f', () => {
    const c = calcCurrentLimitingResistor(5, 2, 20);
    expect(c.exactOhms).toBeCloseTo(150, 5);
    expect(c.standardOhms).toBe(150);
    expect(c.formula).toContain('150.0Ω');
  });

  it('raw LED on a 3.3V GPIO → error with 120Ω (GPIO-limited to 12mA); resistor fix clears it', () => {
    const p = project([['mcu', 'feather'], ['led', 'led-red']], [['mcu', 'led', 'gpio', 'e-led']]);
    const r = run(p);
    const e = r.issues.find((i) => i.id === 'led-resistor-led')!;
    expect(e.severity).toBe('error');
    const s = e.suggestions[0];
    expect(s.actionType).toBe('add_series_resistor');
    expect(s.calculatedResistorOhms).toBe(120); // (3.3 − 2.0) / 12mA = 108.3Ω → 120Ω
    expect(e.formula).toContain('108.3Ω');
    const fixed = applyBridgeSuggestion(p, s, CATALOG);
    expect(fixed.nodes.find((n) => n.componentId === 'resistor-kit')!.label).toBe('120Ω resistor');
    expect(run(fixed).issues.find((i) => i.id === 'led-resistor-led')).toBeUndefined();
  });

  it('raw LED on a 5V USB rail → 180Ω', () => {
    const r = run(project([['usb', 'usb-5v'], ['led', 'led-red']], [['usb', 'led', 'power']]));
    expect(r.issues.find((i) => i.id === 'led-resistor-led')!.suggestions[0].calculatedResistorOhms).toBe(180); // (5.25−2)/20mA = 162.5 → 180
  });
});

describe('other checks', () => {
  it('overvoltage → error + buck/LDO suggestion', () => {
    const r = run(project([['usb', 'usb-5v'], ['oled', 'oled-3v3']], [['usb', 'oled', 'power', 'e-ov']]));
    const e = r.issues.find((i) => i.id === 'voltage-over-e-ov')!;
    expect(e.severity).toBe('error');
    expect(e.suggestions[0].bridgeComponentId).toBe('ldo-3v3');
  });

  it('flat list: battery + 12V solenoid with no regulator → implicit voltage warning', () => {
    const r = run(project([['bat', 'lipo-1200'], ['sol', 'solenoid-12v']], []));
    const w = r.issues.find((i) => i.id === 'voltage-implicit-under-sol')!;
    expect(w.severity).toBe('warning');
    expect(w.suggestions[0].bridgeComponentId).toBe('boost-single');
    expect(w.suggestions[0].configured_v_out).toBe(12);
  });

  it('pin budget overflow → error', () => {
    const p = project(
      [['mcu', 'tiny-mcu'], ['b1', 'button'], ['b2', 'button'], ['b3', 'button'], ['b4', 'button']],
      ['b1', 'b2', 'b3', 'b4'].map((b) => ['mcu', b, 'gpio'] as [string, string, 'gpio']),
    );
    const r = run(p);
    expect(r.pinBudgets[0].gpio).toEqual({ used: 4, available: 3 });
    expect(r.issues.find((i) => i.id === 'pins-gpio-mcu')?.severity).toBe('error');
  });

  it('non-2.54mm part on a perfboard → pitch warning', () => {
    const r = run(project([['pb', 'perfboard'], ['imu', 'smd-imu']], [['imu', 'pb', 'mechanical']]));
    expect(r.issues.find((i) => i.id.startsWith('mech-pitch'))?.severity).toBe('warning');
  });

  it('OD > ID → interference error', () => {
    const r = run(project([['spot', 'spotlight'], ['tube', 'tube-9']], [['spot', 'tube', 'mechanical']]));
    expect(r.issues.find((i) => i.id === 'mech-interference-tube')?.severity).toBe('error');
  });

  it('target SDK unsupported → software warning', () => {
    const r = run(project([['mcu', 'feather'], ['s', 'micropython-only']], [['mcu', 's', 'gpio']], { target_sdk: 'CircuitPython' }));
    const w = r.issues.find((i) => i.id === 'software-target')!;
    expect(w.severity).toBe('warning');
    expect(w.affectedInstanceIds).toEqual(['s']);
  });

  it('report totals and shared SDKs', () => {
    const r = run(larpBroken());
    expect(r.totalCostUsd).toBeCloseTo(9.95 + 17.5 + 24.9 + 1 + 1, 2);
    expect(r.sharedSdks).toEqual(['Arduino', 'CircuitPython', 'ESP-IDF']);
    expect(r.errorCount).toBe(r.issues.filter((i) => i.severity === 'error').length);
    // sorted: errors first, passes last
    const order = r.issues.map((i) => ['error', 'warning', 'info', 'pass'].indexOf(i.severity));
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it('unknown component ids are reported, not thrown', () => {
    const r = run(project([['x', 'does-not-exist']], []));
    expect(r.issues[0].id).toBe('unknown-part-x');
  });
});

describe('compatibility filter', () => {
  const base = () => project([['bat', 'lipo-1200'], ['mcu', 'feather']], [['bat', 'mcu', 'power']]);

  it('rates every catalog part with status, score and hints', () => {
    const res = evaluateCatalogCompatibility(base(), CATALOG);
    expect(Object.keys(res).sort()).toEqual(CATALOG.map((c) => c.id).sort());
    for (const v of Object.values(res)) {
      expect(v.score).toBeGreaterThanOrEqual(0);
      expect(v.score).toBeLessThanOrEqual(100);
    }
    expect(res['oled-3v3'].status).toBe('compatible');
    expect(res['mosfet-ll'].status).toBe('compatible');
    expect(res['irf520'].status).toBe('incompatible');
    expect(res['lipo-reversed'].status).toBe('incompatible');
    expect(res['spotlight'].status).toBe('needs_bridge');
    expect(res['spotlight'].requiredBridgeHint).toMatch(/boost to 8V/);
    expect(res['lcd-5v'].status).toBe('needs_bridge');
    expect(res['lcd-5v'].requiredBridgeHint).toMatch(/3.3V↔5V level shifter/);
    expect(res['oled-3v3'].score).toBeGreaterThan(res['lcd-5v'].score);
    expect(res['lcd-5v'].score).toBeGreaterThan(res['irf520'].score);
  });

  it('knows about occupied I2C addresses', () => {
    const p = base();
    p.nodes.push({ instanceId: 's1', componentId: 'sht40' });
    p.edges.push({ id: 'e-s1', fromInstanceId: 'mcu', toInstanceId: 's1', type: 'i2c' });
    const res = evaluateCatalogCompatibility(p, CATALOG);
    expect(res['sht40'].status).toBe('needs_bridge');
    expect(res['sht40'].requiredBridgeHint).toMatch(/mux/i);
  });

  it('empty build → everything compatible', () => {
    const res = evaluateCatalogCompatibility(project([], []), CATALOG);
    expect(Object.values(res).every((r) => r.status === 'compatible')).toBe(true);
  });
});

describe('export', () => {
  it('BOM CSV aggregates quantities, escapes commas and totals', () => {
    const p = project(
      [
        ['mcu', 'feather'],
        ['b1', 'bme280'],
        ['b2', 'bme280', { configured_i2c_address: '0x76' }],
      ],
      [],
    );
    const csv = exportBomCsv(p, CATALOG);
    const lines = csv.trim().split('\n');
    expect(lines[0]).toBe('Qty,Part ID,Name,Manufacturer,SKU,Category,Unit Price (USD),Line Total (USD),Source,Purchase URL,Datasheet URL,Notes');
    const bme = lines.find((l) => l.includes(',bme280,'))!;
    expect(bme.startsWith('2,bme280,"BME280, comma, test"')).toBe(true);
    expect(bme).toContain('I2C addr 0x76');
    expect(lines.at(-1)).toContain('TOTAL');
    expect(lines.at(-1)).toContain('19.50');
  });

  it('Markdown checklist has BOM, rails, ground, margins and open issues', () => {
    const p = larpBroken();
    const r = run(p);
    const mdText = exportWiringChecklistMarkdown(p, CATALOG, r);
    expect(mdText).toContain('# LARP Glove — Assembly & Wiring Checklist');
    expect(mdText).toContain('## 1. Bill of Materials');
    expect(mdText).toContain('## 2. Power Wiring (rail by rail)');
    expect(mdText).toContain('## 5. Common Ground Checklist');
    expect(mdText).toContain('## 6. Power Budget & Design Margins');
    expect(mdText).toContain('## 8. Open Issues');
    expect(mdText).toMatch(/- \[ \] ⛔ \*\*Undervoltage/);
    expect(mdText).toContain('[Unilight 10mm Spotlight](https://example.com/spotlight)');
  });
});

// ─────────────── optional: real catalog + presets (skips if Wave-1 data is absent) ───────────────

describe('real catalog presets (integration)', async () => {
  const data = await Promise.all([import('@/data/catalog').catch(() => null), import('@/data/presets').catch(() => null)]);
  const catalog: ComponentSpec[] | undefined = (data[0] as { ALL_CATALOG_PARTS?: ComponentSpec[] } | null)?.ALL_CATALOG_PARTS;
  const presets: BuildProject[] | undefined = (data[1] as { PRESET_PROJECTS?: BuildProject[] } | null)?.PRESET_PROJECTS;
  const broken = presets?.find((p) => p.id === 'larp-glove-broken');

  it.skipIf(!catalog || !presets)('validates every preset without throwing', () => {
    for (const p of presets!) expect(() => validateBuild(p, catalog!)).not.toThrow();
  });

  it.skipIf(!catalog || !broken)('larp-glove-broken: Insert Boost + Insert MOSFET clears every error', () => {
    let p = broken!;
    const r0 = validateBuild(p, catalog!);
    expect(r0.errorCount).toBeGreaterThan(0);
    const boost = r0.issues.find((i) => i.domain === 'voltage' && i.severity === 'error')?.suggestions[0];
    expect(boost).toBeDefined();
    p = applyBridgeSuggestion(p, boost!, catalog!);
    const sw = validateBuild(p, catalog!).issues.find((i) => i.domain === 'gpio_drive' && i.severity === 'error')?.suggestions[0];
    expect(sw).toBeDefined();
    p = applyBridgeSuggestion(p, sw!, catalog!);
    expect(validateBuild(p, catalog!).errorCount).toBe(0);
  });
});
