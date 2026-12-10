/**
 * PinBridge canonical schema.
 *
 * This file is the shared contract between the component catalog (src/data),
 * the validation engine (src/engine), scrapers (scripts) and the UI.
 * Do NOT rename fields — parallel modules depend on these exact names.
 */

// ---------------------------------------------------------------------------
// Enumerations
// ---------------------------------------------------------------------------

export type ComponentCategory =
  | 'power_source'
  | 'regulator'
  | 'driver'
  | 'mcu'
  | 'sensor'
  | 'actuator'
  | 'input'
  | 'display'
  | 'bridge'
  | 'passive'
  | 'mechanical';

export type ConnectionType = 'power' | 'gpio' | 'i2c' | 'spi' | 'uart' | 'pwm' | 'adc' | 'mechanical';

export type ConnectorType =
  | 'jst_ph_2pin'
  | 'jst_ph_2pin_reversed'
  | 'jst_xh_2pin'
  | 'jst_sh_stemma_qt'
  | 'header_2_54mm'
  | 'header_2_00mm'
  | 'usb_c'
  | 'barrel_jack_5_5mm'
  | 'screw_terminal'
  | 'solder_pads'
  | 'bare_leads'
  | 'servo_3pin'
  | 'smd_only';

export type SdkType = 'Arduino' | 'CircuitPython' | 'MicroPython' | 'ESP-IDF' | 'RaspberryPiOS' | 'HardwareOnly';

// ---------------------------------------------------------------------------
// Component specification
// ---------------------------------------------------------------------------

export interface PowerInputSpec {
  min_v: number;
  max_v: number;
  nominal_v: number;
  typical_current_ma: number;
  max_current_ma: number;
  idle_current_ma?: number;
  inrush_multiplier?: number;
  polarity_protected?: boolean;
  is_inductive?: boolean;
  requires_current_limiting?: boolean;
  forward_voltage_v?: number;
  connector?: ConnectorType;
  accepts_raw_battery?: boolean;
}

export interface PowerOutputSpec {
  min_v: number;
  max_v: number;
  nominal_v: number;
  sag_min_v?: number;
  adjustable?: boolean;
  adjustable_min_v?: number;
  adjustable_max_v?: number;
  max_current_ma: number;
  peak_current_ma?: number;
  efficiency_pct?: number;
  topology?: 'battery' | 'wall' | 'usb' | 'boost' | 'buck' | 'buck_boost' | 'ldo' | 'switch' | 'onboard_reg';
  capacity_mah?: number;
  c_rating?: number;
  dual_rail_negative?: boolean;
  connector?: ConnectorType;
  polarity?: 'standard' | 'reversed';
}

export interface SwitchDriverSpec {
  max_load_v: number;
  max_load_current_ma: number;
  min_gate_logic_v: number;
  max_gate_logic_v?: number;
  has_flyback_diode?: boolean;
  channels?: number;
  pwm_capable?: boolean;
  role: 'mosfet_switch' | 'motor_driver' | 'relay' | 'level_shifter' | 'i2c_mux';
}

export interface I2CSpec {
  role: 'master' | 'slave' | 'mux';
  default_addresses?: string[];
  configurable_addresses?: string[];
  channels?: number;
  bus_count?: number;
  requires_pullups?: boolean;
  has_onboard_pullups?: boolean;
}

export interface SignalSpec {
  logic_level_v?: number;
  five_v_tolerant?: boolean;
  gpio_count?: number;
  gpio_max_ma?: number;
  pwm_count?: number;
  adc_count?: number;
  spi_count?: number;
  uart_count?: number;
  requires_gpio?: number;
  requires_pwm?: number;
  requires_adc?: number;
  requires_spi?: boolean;
  requires_uart?: boolean;
  i2c?: I2CSpec;
  protocols?: Array<'I2C' | 'SPI' | 'UART' | 'PWM' | 'ADC' | 'GPIO' | 'OneWire' | 'NeoPixel'>;
}

export interface MechanicalSpec {
  dimensions_mm: [number, number, number];
  weight_g: number;
  pin_pitch_mm?: number;
  breadboard_friendly?: boolean;
  mounting_holes_mm?: number;
  outer_diameter_mm?: number;
  inner_diameter_mm?: number;
  is_perfboard?: boolean;
}

export interface ComponentSpec {
  id: string;
  name: string;
  short_name: string;
  manufacturer: string;
  sku?: string;
  category: ComponentCategory;
  description: string;
  price_usd: number;
  purchase_url: string;
  datasheet_url?: string;
  image_url?: string;
  source_badge?:
    | 'Adafruit'
    | 'SparkFun'
    | 'Pololu'
    | 'Seeed'
    | 'DigiKey'
    | 'Unilight'
    | 'Generic'
    | 'Imported'
    | 'LCSC'
    | 'Parametrek';
  /** Finer-grained bucket inside `category`, e.g. `flashlight`, `mosfet`, `lipo`. */
  subcategory?: string;
  /** Free-form parametric attributes from large catalogs (Parametrek, LCSC) shown in the spec sheet. */
  specs_meta?: Record<string, string | number>;
  power_in?: PowerInputSpec;
  power_out?: PowerOutputSpec;
  driver?: SwitchDriverSpec;
  signal?: SignalSpec;
  mechanical: MechanicalSpec;
  supported_sdks: SdkType[];
  tags?: string[];
  notes?: string;
}

// ---------------------------------------------------------------------------
// Build graph
// ---------------------------------------------------------------------------

export interface BuildNode {
  instanceId: string;
  componentId: string;
  label?: string;
  configured_v_out?: number;
  configured_i2c_address?: string;
  /**
   * User-configured steady-state load current (mA), e.g. a flashlight on its
   * Medium mode. Overrides the datasheet typical/max draw in the power budget.
   */
  configured_load_ma?: number;
  /** Human label for the configured operating mode, e.g. `Low`, `High`, `Turbo`, `Custom`. */
  configured_mode?: string;
  position?: { x: number; y: number };
}

export interface BuildEdge {
  id: string;
  fromInstanceId: string;
  toInstanceId: string;
  type: ConnectionType;
  label?: string;
}

export interface BuildProject {
  id: string;
  name: string;
  description?: string;
  target_sdk?: SdkType;
  nodes: BuildNode[];
  edges: BuildEdge[];
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

export type ValidationSeverity = 'error' | 'warning' | 'info' | 'pass';

export type ValidationDomain =
  | 'voltage'
  | 'power_budget'
  | 'design_margin'
  | 'logic_level'
  | 'gpio_drive'
  | 'inductive_load'
  | 'common_ground'
  | 'protocol_bus'
  | 'pin_allocation'
  | 'connector_polarity'
  | 'mechanical'
  | 'software';

export interface BridgeSuggestion {
  bridgeComponentId: string;
  bridgeName: string;
  reason: string;
  actionType: 'insert_between' | 'add_parallel' | 'add_series_resistor' | 'configure_address';
  targetEdgeId?: string;
  fromInstanceId?: string;
  toInstanceId?: string;
  configured_v_out?: number;
  configured_i2c_address?: string;
  targetInstanceId?: string;
  calculatedResistorOhms?: number;
}

export interface ValidationIssue {
  id: string;
  severity: ValidationSeverity;
  domain: ValidationDomain;
  title: string;
  summary: string;
  explanation: string;
  formula?: string;
  affectedInstanceIds: string[];
  affectedEdgeIds: string[];
  glossaryTerms?: string[];
  suggestions: BridgeSuggestion[];
}

export interface PowerNodeMetrics {
  instanceId: string;
  componentName: string;
  railVoltageV: number;
  downstreamLoadMa: number;
  inputDrawNominalMa: number;
  inputDrawWorstCaseMa: number;
  ratedMaxMa?: number;
  utilizationPct?: number;
  marginPct?: number;
  efficiencyPct?: number;
  formula?: string;
}

export interface PinBudgetSummary {
  mcuInstanceId: string;
  mcuName: string;
  gpio: { used: number; available: number };
  pwm: { used: number; available: number };
  adc: { used: number; available: number };
  spi: { used: number; available: number };
  uart: { used: number; available: number };
  i2cDevices: Array<{ instanceId: string; name: string; address: string; collision: boolean }>;
}

export interface ValidationReport {
  status: 'pass' | 'warning' | 'error';
  errorCount: number;
  warningCount: number;
  infoCount: number;
  passCount: number;
  issues: ValidationIssue[];
  powerMetrics: PowerNodeMetrics[];
  totalSystemDrawNominalMa: number;
  totalSystemDrawWorstCaseMa: number;
  estimatedRuntimeHours?: number;
  totalCostUsd: number;
  totalWeightG: number;
  pinBudgets: PinBudgetSummary[];
  sharedSdks: SdkType[];
}

export interface CompatibilityFilterResult {
  componentId: string;
  status: 'compatible' | 'needs_bridge' | 'incompatible';
  score: number;
  reason: string;
  requiredBridgeHint?: string;
}

export interface GlossaryEntry {
  term: string;
  short: string;
  explanation: string;
  example: string;
}
