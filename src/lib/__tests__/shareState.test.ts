import { describe, expect, it } from 'vitest';

import type { BuildProject, ComponentSpec } from '../../types/schema';
import { buildShareUrl, decodeBuildFromHash, encodeBuildToHash } from '../shareState';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const customResistor: ComponentSpec = {
  id: 'custom-resistor-220',
  name: '220Ω Carbon Film Resistor ±5%',
  short_name: '220Ω',
  manufacturer: 'Generic',
  category: 'passive',
  description: 'Current-limiting resistor for a 5 V → LED branch (≈ 14 mA).',
  price_usd: 0.05,
  purchase_url: 'https://example.com/parts/220-ohm?pack=10&tol=5%25',
  source_badge: 'Imported',
  mechanical: { dimensions_mm: [6.3, 2.4, 2.4], weight_g: 0.2, pin_pitch_mm: 2.54, breadboard_friendly: true },
  supported_sdks: ['HardwareOnly'],
  tags: ['resistor', 'µA-safe'],
};

const customBoost: ComponentSpec = {
  id: 'custom-boost-5v',
  name: 'Mystery Boost Converter — 5 V',
  short_name: 'Boost 5V',
  manufacturer: 'NoName 深圳',
  sku: 'MT3608-ADJ',
  category: 'regulator',
  description: 'Adjustable step-up module.',
  price_usd: 1.2,
  purchase_url: 'https://example.com/boost',
  datasheet_url: 'https://example.com/boost.pdf',
  image_url: 'https://example.com/boost.png',
  power_in: { min_v: 2, max_v: 24, nominal_v: 3.7, typical_current_ma: 5, max_current_ma: 2000, connector: 'solder_pads' },
  power_out: {
    min_v: 5,
    max_v: 28,
    nominal_v: 5,
    adjustable: true,
    adjustable_min_v: 5,
    adjustable_max_v: 28,
    max_current_ma: 1000,
    efficiency_pct: 88,
    topology: 'boost',
    polarity: 'standard',
  },
  mechanical: { dimensions_mm: [36, 17, 14], weight_g: 5 },
  supported_sdks: ['HardwareOnly'],
  notes: 'Turn the trimpot ↺ to lower V_out.',
};

const customSensor: ComponentSpec = {
  id: 'custom-imu',
  name: 'Clone IMU breakout',
  short_name: 'IMU',
  manufacturer: 'Generic',
  category: 'sensor',
  description: '6-DoF IMU with selectable address.',
  price_usd: 3.5,
  purchase_url: '',
  power_in: { min_v: 3, max_v: 5.5, nominal_v: 3.3, typical_current_ma: 4, max_current_ma: 10 },
  driver: { max_load_v: 5, max_load_current_ma: 20, min_gate_logic_v: 1.8, role: 'level_shifter' },
  signal: {
    logic_level_v: 3.3,
    five_v_tolerant: false,
    protocols: ['I2C', 'SPI'],
    i2c: { role: 'slave', default_addresses: ['0x68'], configurable_addresses: ['0x68', '0x69'], has_onboard_pullups: true },
  },
  mechanical: { dimensions_mm: [20, 16, 3], weight_g: 1.1, mounting_holes_mm: 2.5 },
  supported_sdks: ['Arduino', 'CircuitPython', 'ESP-IDF'],
};

const unusedPart: ComponentSpec = {
  ...customResistor,
  id: 'custom-unused-1k',
  name: '1kΩ resistor that is not on the canvas',
  short_name: '1kΩ',
};

const project: BuildProject = {
  id: 'proj-42',
  name: 'Lámpara 💡 "220Ω" — בדיקה',
  description: 'LiPo → boost → MCU, with an IMU on I²C and a 220Ω-limited LED.',
  target_sdk: 'CircuitPython',
  nodes: [
    { instanceId: 'n1', componentId: 'lipo-1200mah', label: 'Battery', position: { x: 40, y: 120 } },
    {
      instanceId: 'n2',
      componentId: 'custom-boost-5v',
      label: 'Boost → 5 V',
      configured_v_out: 5.1,
      position: { x: 260.5, y: 118.25 },
    },
    { instanceId: 'n3', componentId: 'qtpy-esp32-s3', position: { x: 480, y: -32 } },
    {
      instanceId: 'n4',
      componentId: 'custom-imu',
      configured_i2c_address: '0x69',
      position: { x: 700, y: 0 },
    },
    { instanceId: 'n5', componentId: 'custom-resistor-220', label: '220Ω' },
    { instanceId: 'n6', componentId: 'custom-resistor-220', label: '220Ω (spare)' },
  ],
  edges: [
    { id: 'e1', fromInstanceId: 'n1', toInstanceId: 'n2', type: 'power', label: '3.7 V' },
    { id: 'e2', fromInstanceId: 'n2', toInstanceId: 'n3', type: 'power' },
    { id: 'e3', fromInstanceId: 'n3', toInstanceId: 'n4', type: 'i2c', label: 'STEMMA QT' },
    { id: 'e4', fromInstanceId: 'n3', toInstanceId: 'n5', type: 'gpio' },
    { id: 'e5', fromInstanceId: 'n3', toInstanceId: 'n6', type: 'pwm' },
  ],
};

const referencedParts = [customBoost, customSensor, customResistor];

/** Builds a `#b=` hash from arbitrary data, bypassing the encoder's guarantees. */
function rawHash(value: unknown): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return `#b=${Buffer.from(text, 'utf8').toString('base64url')}`;
}

function rawBytesHash(bytes: number[]): string {
  return `#b=${Buffer.from(bytes).toString('base64url')}`;
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('encodeBuildToHash', () => {
  it('produces a URL-safe, unpadded #b= fragment', () => {
    const hash = encodeBuildToHash(project, referencedParts);
    expect(hash).toMatch(/^#b=[A-Za-z0-9_-]+$/);
    // Survives the URL parser untouched.
    expect(new URL(`https://pinbridge.app/${hash}`).hash).toBe(hash);
  });

  it('does not mutate its inputs', () => {
    const projectBefore = clone(project);
    const partsBefore = clone([...referencedParts, unusedPart]);
    encodeBuildToHash(project, [...referencedParts, unusedPart]);
    expect(project).toEqual(projectBefore);
    expect([...referencedParts, unusedPart]).toEqual(partsBefore);
  });
});

describe('roundtrip', () => {
  it('restores a full multi-node project and its referenced custom parts', () => {
    const decoded = decodeBuildFromHash(encodeBuildToHash(project, referencedParts));
    expect(decoded).not.toBeNull();
    expect(decoded?.project).toEqual(project);
    expect(decoded?.customParts).toEqual(referencedParts);
  });

  it('preserves per-node configuration and positions', () => {
    const decoded = decodeBuildFromHash(encodeBuildToHash(project, referencedParts));
    const nodes = decoded?.project.nodes ?? [];
    expect(nodes.find((n) => n.instanceId === 'n2')).toMatchObject({
      configured_v_out: 5.1,
      position: { x: 260.5, y: 118.25 },
    });
    expect(nodes.find((n) => n.instanceId === 'n4')).toMatchObject({
      configured_i2c_address: '0x69',
      position: { x: 700, y: 0 },
    });
    expect(nodes.find((n) => n.instanceId === 'n3')?.position).toEqual({ x: 480, y: -32 });
    expect(nodes.find((n) => n.instanceId === 'n5')).not.toHaveProperty('position');
  });

  it('preserves Unicode in names, labels and custom parts', () => {
    const decoded = decodeBuildFromHash(encodeBuildToHash(project, referencedParts));
    expect(decoded?.project.name).toBe('Lámpara 💡 "220Ω" — בדיקה');
    expect(decoded?.project.nodes[4].label).toBe('220Ω');
    const resistor = decoded?.customParts.find((part) => part.id === 'custom-resistor-220');
    expect(resistor?.short_name).toBe('220Ω');
    expect(resistor?.name).toBe('220Ω Carbon Film Resistor ±5%');
    expect(decoded?.customParts.find((part) => part.id === 'custom-boost-5v')?.manufacturer).toBe('NoName 深圳');
  });

  it('roundtrips a project with no custom parts', () => {
    const minimal: BuildProject = { id: 'p', name: 'Empty', nodes: [], edges: [] };
    expect(decodeBuildFromHash(encodeBuildToHash(minimal))).toEqual({ project: minimal, customParts: [] });
  });

  it('roundtrips a large build without overflowing the call stack', () => {
    const big: BuildProject = {
      id: 'big',
      name: 'Big Ω build',
      nodes: Array.from({ length: 1500 }, (_, i) => ({
        instanceId: `n${i}`,
        componentId: 'custom-resistor-220',
        label: `R${i} 220Ω`,
        position: { x: i * 10, y: i * 5 },
      })),
      edges: [],
    };
    const decoded = decodeBuildFromHash(encodeBuildToHash(big, [customResistor]));
    expect(decoded?.project).toEqual(big);
    expect(decoded?.customParts).toEqual([customResistor]);
  });

  it('accepts the hash without "#", after other params, inside a full URL and percent-encoded', () => {
    const hash = encodeBuildToHash(project, referencedParts);
    const expected = { project, customParts: referencedParts };
    expect(decodeBuildFromHash(hash.slice(1))).toEqual(expected);
    expect(decodeBuildFromHash(`#view=graph&${hash.slice(1)}&theme=dark`)).toEqual(expected);
    expect(decodeBuildFromHash(`https://pinbridge.app/build?x=1${hash}`)).toEqual(expected);
    expect(decodeBuildFromHash(`#b%3D${hash.slice(3)}`)).toBeNull();
    expect(decodeBuildFromHash(`#b=${encodeURIComponent(`${hash.slice(3)}==`)}`)).toEqual(expected);
  });
});

describe('custom part filtering', () => {
  it('drops custom parts that no node references', () => {
    const decoded = decodeBuildFromHash(encodeBuildToHash(project, [unusedPart, ...referencedParts, unusedPart]));
    expect(decoded?.customParts.map((part) => part.id)).toEqual([
      'custom-boost-5v',
      'custom-imu',
      'custom-resistor-220',
    ]);
  });

  it('keeps the URL exactly as short as if the unused parts were never passed', () => {
    const lean = encodeBuildToHash(project, referencedParts);
    const withUnused = encodeBuildToHash(project, [...referencedParts, unusedPart]);
    expect(withUnused).toBe(lean);
    expect(Buffer.from(withUnused.slice(3), 'base64url').toString('utf8')).not.toContain('custom-unused-1k');
  });

  it('embeds a part used by several nodes only once, and de-duplicates repeated ids', () => {
    const hash = encodeBuildToHash(project, [customResistor, customResistor, ...referencedParts]);
    const decoded = decodeBuildFromHash(hash);
    expect(decoded?.customParts.filter((part) => part.id === 'custom-resistor-220')).toHaveLength(1);
  });

  it('omits custom parts entirely when the build only uses catalog parts', () => {
    const catalogOnly: BuildProject = {
      id: 'p',
      name: 'Catalog only',
      nodes: [{ instanceId: 'n1', componentId: 'qtpy-esp32-s3' }],
      edges: [],
    };
    const hash = encodeBuildToHash(catalogOnly, [customResistor, customBoost, unusedPart]);
    expect(hash).toBe(encodeBuildToHash(catalogOnly));
    expect(decodeBuildFromHash(hash)).toEqual({ project: catalogOnly, customParts: [] });
  });

  it('ignores unreferenced custom parts smuggled into a hand-made hash', () => {
    const decoded = decodeBuildFromHash(rawHash({ v: 1, p: project, c: [...referencedParts, unusedPart] }));
    expect(decoded?.customParts).toEqual(referencedParts);
  });
});

describe('decodeBuildFromHash with invalid input', () => {
  it('returns null for empty or payload-less hashes', () => {
    for (const hash of ['', '#', '#b=', 'b=', '#b', '#build=abc', '#view=graph', '   ', 'https://pinbridge.app/']) {
      expect(decodeBuildFromHash(hash), JSON.stringify(hash)).toBeNull();
    }
  });

  it('returns null for every truncation of a valid hash', () => {
    const hash = encodeBuildToHash(project, referencedParts);
    for (let length = 0; length < hash.length; length += 1) {
      expect(decodeBuildFromHash(hash.slice(0, length)), `length ${length}`).toBeNull();
    }
  });

  it('returns null when the payload is not base64url', () => {
    for (const hash of ['#b=!!!not-base64!!!', '#b=abc def', '#b=a', '#b=%E0%A4%A', '#b=<script>', '#b=ä']) {
      expect(decodeBuildFromHash(hash), hash).toBeNull();
    }
  });

  it('returns null when the payload is not valid UTF-8 or not JSON', () => {
    expect(decodeBuildFromHash(rawBytesHash([0xff, 0xfe, 0xfd]))).toBeNull();
    expect(decodeBuildFromHash(rawBytesHash([0x7b, 0x22, 0xe2, 0x84]))).toBeNull();
    expect(decodeBuildFromHash(rawHash('not json at all'))).toBeNull();
    expect(decodeBuildFromHash(rawHash('{"v":1,"p":'))).toBeNull();
  });

  it('returns null for JSON of the wrong shape', () => {
    const wrongShapes: unknown[] = [
      null,
      42,
      'string',
      [],
      {},
      { v: 1 },
      { v: 1, p: null },
      { v: 1, p: [] },
      { v: 2, p: project },
      { v: '1', p: project },
      { p: project },
      { v: 1, p: { ...project, id: 7 } },
      { v: 1, p: { ...project, name: undefined } },
      { v: 1, p: { ...project, nodes: undefined } },
      { v: 1, p: { ...project, nodes: {} } },
      { v: 1, p: { ...project, edges: 'none' } },
      { v: 1, p: { ...project, target_sdk: 'Rust' } },
      { v: 1, p: { ...project, nodes: [null] } },
      { v: 1, p: { ...project, nodes: [{ instanceId: 1, componentId: 'x' }] } },
      { v: 1, p: { ...project, nodes: [{ instanceId: 'n1' }] } },
      { v: 1, p: { ...project, nodes: [{ instanceId: 'n1', componentId: 'x', configured_v_out: '5' }] } },
      { v: 1, p: { ...project, nodes: [{ instanceId: 'n1', componentId: 'x', configured_i2c_address: 0x68 }] } },
      { v: 1, p: { ...project, nodes: [{ instanceId: 'n1', componentId: 'x', position: { x: 1 } }] } },
      { v: 1, p: { ...project, nodes: [{ instanceId: 'n1', componentId: 'x', position: [1, 2] }] } },
      { v: 1, p: { ...project, edges: [{ id: 'e1', fromInstanceId: 'n1', toInstanceId: 'n2', type: 'wifi' }] } },
      { v: 1, p: { ...project, edges: [{ id: 'e1', fromInstanceId: 'n1', type: 'power' }] } },
      { v: 1, p: project, c: 'parts' },
      { v: 1, p: project, c: [{ id: 'custom-imu' }] },
      { v: 1, p: project, c: [{ ...customSensor, category: 'gadget' }] },
      { v: 1, p: project, c: [{ ...customSensor, price_usd: 'free' }] },
      { v: 1, p: project, c: [{ ...customSensor, supported_sdks: ['Arduino', 'Scratch'] }] },
      { v: 1, p: project, c: [{ ...customSensor, mechanical: { dimensions_mm: [1, 2], weight_g: 1 } }] },
      { v: 1, p: project, c: [{ ...customSensor, mechanical: undefined }] },
      { v: 1, p: project, c: [{ ...customSensor, power_in: { min_v: 3 } }] },
      { v: 1, p: project, c: [{ ...customSensor, signal: { i2c: { role: 'spectator' } } }] },
      { v: 1, p: project, c: [{ ...customBoost, power_out: { ...customBoost.power_out, topology: 'magic' } }] },
    ];
    for (const shape of wrongShapes) {
      expect(decodeBuildFromHash(rawHash(shape)), JSON.stringify(shape)?.slice(0, 120)).toBeNull();
    }
  });

  it('never throws, whatever it is given', () => {
    const garbage: unknown[] = [
      undefined,
      null,
      123,
      {},
      [],
      '#b=%',
      '#b=%ZZ',
      '\u0000',
      '#b=' + 'A'.repeat(300_000),
      '#b=' + 'A'.repeat(2_000_001),
      '#'.repeat(1000),
      rawHash('{"__proto__":{"polluted":true},"v":1}'),
    ];
    for (const input of garbage) {
      expect(() => decodeBuildFromHash(input as string)).not.toThrow();
      expect(decodeBuildFromHash(input as string)).toBeNull();
    }
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});

describe('decodeBuildFromHash sanitising', () => {
  it('strips keys that are not part of the schema', () => {
    const tampered = {
      v: 1,
      extra: 'top-level',
      p: {
        ...project,
        isAdmin: true,
        nodes: project.nodes.map((node) => ({ ...node, onClick: 'alert(1)' })),
        edges: project.edges.map((edge) => ({ ...edge, weight: 3 })),
      },
      c: referencedParts.map((part) => ({ ...part, dangerouslySetInnerHTML: { __html: '<b>x</b>' } })),
    };
    expect(decodeBuildFromHash(rawHash(tampered))).toEqual({ project, customParts: referencedParts });
  });

  it('treats null optional fields as absent', () => {
    const withNulls = {
      v: 1,
      p: {
        ...project,
        description: null,
        nodes: [{ instanceId: 'n1', componentId: 'x', label: null, configured_v_out: null, position: null }],
        edges: [],
      },
      c: null,
    };
    expect(decodeBuildFromHash(rawHash(withNulls))?.project).toEqual({
      id: project.id,
      name: project.name,
      target_sdk: project.target_sdk,
      nodes: [{ instanceId: 'n1', componentId: 'x' }],
      edges: [],
    });
  });

  it('blanks script URLs on custom parts but keeps ordinary links', () => {
    const hostile = {
      ...customBoost,
      purchase_url: 'javascript:alert(document.cookie)',
      datasheet_url: ' JaVa\tScRiPt:alert(1)',
      image_url: 'data:text/html,<script>alert(1)</script>',
    };
    const decoded = decodeBuildFromHash(rawHash({ v: 1, p: project, c: [hostile, customSensor, customResistor] }));
    const boost = decoded?.customParts.find((part) => part.id === 'custom-boost-5v');
    expect(boost?.purchase_url).toBe('');
    expect(boost?.datasheet_url).toBe('');
    expect(boost?.image_url).toBe('');
    expect(decoded?.customParts.find((part) => part.id === 'custom-resistor-220')?.purchase_url).toBe(
      customResistor.purchase_url,
    );

    const inlineImage = { ...customBoost, image_url: 'data:image/png;base64,iVBORw0KGgo=' };
    const kept = decodeBuildFromHash(rawHash({ v: 1, p: project, c: [inlineImage] }));
    expect(kept?.customParts[0].image_url).toBe('data:image/png;base64,iVBORw0KGgo=');
  });
});

describe('buildShareUrl', () => {
  it('appends the encoded build to the current URL', () => {
    const url = buildShareUrl('https://pinbridge.app/', project, referencedParts);
    expect(url).toBe(`https://pinbridge.app/${encodeBuildToHash(project, referencedParts)}`);
    expect(decodeBuildFromHash(new URL(url).hash)).toEqual({ project, customParts: referencedParts });
  });

  it('keeps path and query, and replaces any existing hash', () => {
    const fresh = encodeBuildToHash(project, referencedParts);
    const stale = encodeBuildToHash({ id: 'old', name: 'Old', nodes: [], edges: [] });
    expect(buildShareUrl(`http://localhost:3000/build?tab=graph&q=220%CE%A9${stale}`, project, referencedParts)).toBe(
      `http://localhost:3000/build?tab=graph&q=220%CE%A9${fresh}`,
    );
    expect(buildShareUrl('https://pinbridge.app/build#', project, referencedParts)).toBe(
      `https://pinbridge.app/build${fresh}`,
    );
  });

  it('filters unreferenced custom parts and defaults to none', () => {
    expect(buildShareUrl('https://pinbridge.app/', project, [...referencedParts, unusedPart])).toBe(
      buildShareUrl('https://pinbridge.app/', project, referencedParts),
    );
    const url = buildShareUrl('https://pinbridge.app/', project);
    expect(decodeBuildFromHash(url)).toEqual({ project, customParts: [] });
  });
});
