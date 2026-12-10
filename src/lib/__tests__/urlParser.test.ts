import { describe, expect, it } from 'vitest';
import {
  classifyCategory,
  detectSource,
  extractSpecsFromText,
  isPrivateIp,
  normalizeText,
  parseDimensionsMm,
  parseProductHtml,
  parseSearchResultsHtml,
  parseVoltages,
  validateExternalUrl,
} from '../urlParser';

// ---------------------------------------------------------------------------
// Fixtures (trimmed versions of real page structures)
// ---------------------------------------------------------------------------

const ADAFRUIT_FEATHER_HTML = `<!doctype html><html><head>
<title>Adafruit ESP32-S3 Feather with 4MB Flash 2MB PSRAM - STEMMA QT / Qwiic : ID 5477 : Adafruit Industries, Unique &amp; fun DIY electronics and kits</title>
<meta property="og:image" content="https://cdn-shop.adafruit.com/970x728/5477-00.jpg">
<meta name="description" content="The ESP32-S3 has arrived in Feather format.">
<script type="application/ld+json">
{"@context":"https://schema.org","@type":"Product","name":"Adafruit ESP32-S3 Feather with 4MB Flash 2MB PSRAM - STEMMA QT / Qwiic",
 "image":["https://cdn-shop.adafruit.com/970x728/5477-00.jpg"],"sku":"5477",
 "description":"The ESP32-S3 has arrived in Feather format - and what a great way to get started with this powerful new chip from Espressif!",
 "brand":{"@type":"Brand","name":"Adafruit"},
 "offers":{"@type":"Offer","price":"17.50","priceCurrency":"USD"}}
</script></head><body>
<nav>Shop: Batteries 18650 3.7V 2200mAh $9.95</nav>
<div class="product-info">
  <h1 class="products_name">Adafruit ESP32-S3 Feather with 4MB Flash 2MB PSRAM - STEMMA QT / Qwiic</h1>
  <div class="product_id">Product ID: <span>5477</span></div>
  <div id="prod-price"><span itemprop="price" content="17.5000">$17.50</span></div>
</div>
<section id="description"><div id="tab-description-content">
  <p>The ESP32-S3 Feather has native USB, dual-core 240 MHz, WiFi and Bluetooth LE.</p>
  <ul>
    <li>USB-C connector for power and data, plus a JST-PH 2-pin connector for a 3.7V LiPo battery with built-in LiPo charger (200mA charge rate).</li>
    <li>3.3V regulator with 500mA peak current output.</li>
    <li>21 GPIO pins, all PWM capable; 14 analog inputs; 2 UARTs.</li>
    <li>STEMMA QT connector for I2C devices, with on-board pull-up resistors.</li>
    <li>Works with Arduino, CircuitPython and MicroPython / ESP-IDF.</li>
    <li>3.3V logic - not 5V tolerant.</li>
  </ul>
</div></section>
<section id="technical-details"><h2>Technical Details</h2>
  <div id="tab-technical-details-content"><p>Product Dimensions: 51.0mm x 22.8mm x 7.2mm / 2.0" x 0.9" x 0.3"</p>
  <p>Product Weight: 5.6g / 0.2oz</p></div>
</section>
<div id="related">Related: MPL115A2 sensor 12V 5A power supply</div>
</body></html>`;

const POLOLU_BOOST_HTML = `<!DOCTYPE html><html lang="en"><head>
<meta property="og:title" content="Pololu 5V Step-Up Voltage Regulator U1V11F5" />
<meta property="og:image" content="https://a.pololu-files.com/picture/0J4611.1200x627.jpg" />
<script type="application/ld+json">{"@context":"https://schema.org","@type":"BreadcrumbList","itemListElement":[
 {"@type":"ListItem","position":1,"name":"Voltage Regulators and Power Supplies"},
 {"@type":"ListItem","position":2,"name":"Step-Up (Boost) Voltage Regulators"}]}</script>
<script type="application/ld+json">{"@context":"https://schema.org","@type":"Product","name":"Pololu 5V Step-Up Voltage Regulator U1V11F5",
 "description":"This compact (0.45″×0.6″) U1V11F5 switching step-up (or boost) voltage regulator efficiently generates 5 V from input voltages as low as 0.5 V. The pins have a 0.1″ spacing, making this board compatible with standard solderless breadboards.",
 "sku":2562,"offers":{"@type":"Offer","price":"5.95","priceCurrency":"USD"}}</script>
</head><body>
<h1 id="page_title">Pololu 5V Step-Up Voltage Regulator U1V11F5</h1>
<table class="part_number_and_stock"><tr><td><span class="label">Pololu item #:</span> <span class="value">2562</span></td></tr></table>
<div class="tab_page">
<h2>Dimensions</h2>
<table class='specifications'>
<tr class='even'><th>Size:</th><td>0.45″ × 0.6″ × 0.1″<sup><a href="#note1">1</a></sup></td></tr>
<tr class='odd'><th>Weight:</th><td>0.7 g<sup>1</sup></td></tr>
</table>
<h2>General specifications</h2>
<table class='specifications'>
<tr class='even'><th>Minimum operating voltage:</th><td>0.5 V</td></tr>
<tr class='odd'><th>Maximum operating voltage:</th><td>5.5 V</td></tr>
<tr class='even'><th>Maximum output current:</th><td>1.2 A<sup>2</sup></td></tr>
<tr class='odd'><th>Output voltage:</th><td>5 V</td></tr>
<tr class='even'><th>Reverse voltage protection?:</th><td>N</td></tr>
<tr class='odd'><th>Maximum quiescent current:</th><td>3 mA</td></tr>
</table>
<p>The regulator has a typical efficiency between 70% to 90%.</p>
</div>
<div id="small_related_items"><a href="/product/2560">Pololu Adjustable Step-Up Voltage Regulator U1V11A 2.5-9.5V 3A</a></div>
</body></html>`;

const SPARKFUN_SENSOR_HTML = `<!doctype html><html><head>
<title>SparkFun Environmental Sensor - BME688 (Qwiic) - SEN-19096 - SparkFun Electronics</title>
<meta property="og:title" content="SparkFun Environmental Sensor - BME688 (Qwiic)">
<meta property="og:image" content="https://cdn.sparkfun.com/assets/parts/1/9/0/9/6/19096-01.jpg">
<script type="application/ld+json">{"@context":"http://schema.org","@graph":[{"@type":"Product","name":"SparkFun Environmental Sensor - BME688 (Qwiic)",
 "sku":"SEN-19096","brand":"SparkFun","offers":[{"@type":"Offer","price":"24.95","priceCurrency":"USD"}]}]}</script>
</head><body>
<h1 itemprop="name">SparkFun Environmental Sensor - BME688 (Qwiic)</h1>
<div id="description-tab"><p>The SparkFun Environmental Sensor breakout uses the Bosch BME688 to measure gas, temperature, humidity and pressure over I2C or SPI.</p></div>
<div id="features-tab"><ul>
  <li>Operating Voltage: 1.71V to 3.6V</li>
  <li>Current Consumption: 2.1 mA</li>
  <li>Sleep current: 0.15 uA</li>
  <li>I2C Address: 0x77 (Default), 0x76 (Jumper)</li>
  <li>2x Qwiic connectors</li>
  <li>Logic level: 3.3V</li>
  <li>Board dimensions: 1.0 x 1.0 in</li>
</ul>
<p>Arduino library and Python examples for Raspberry Pi available.</p></div>
</body></html>`;

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('parseProductHtml — Adafruit Feather', () => {
  const r = parseProductHtml(ADAFRUIT_FEATHER_HTML, 'https://www.adafruit.com/product/5477');
  const p = r.part;

  it('extracts identity fields from JSON-LD / DOM', () => {
    expect(r.source).toBe('adafruit');
    expect(p.name).toBe('Adafruit ESP32-S3 Feather with 4MB Flash 2MB PSRAM - STEMMA QT / Qwiic');
    expect(p.sku).toBe('5477');
    expect(p.price_usd).toBe(17.5);
    expect(p.manufacturer).toBe('Adafruit');
    expect(p.source_badge).toBe('Adafruit');
    expect(p.image_url).toBe('https://cdn-shop.adafruit.com/970x728/5477-00.jpg');
    expect(p.purchase_url).toBe('https://www.adafruit.com/product/5477');
    expect(p.id).toMatch(/^imported-adafruit-5477/);
  });

  it('classifies as an MCU with 3.3V logic, I2C/STEMMA QT and SDKs', () => {
    expect(p.category).toBe('mcu');
    expect(p.signal?.logic_level_v).toBe(3.3);
    expect(p.signal?.five_v_tolerant).toBe(false);
    expect(p.signal?.protocols).toEqual(expect.arrayContaining(['I2C', 'PWM', 'UART']));
    expect(p.signal?.gpio_count).toBe(21);
    expect(p.signal?.adc_count).toBe(14);
    expect(p.signal?.uart_count).toBe(2);
    expect(p.signal?.i2c?.role).toBe('master');
    expect(p.supported_sdks).toEqual(expect.arrayContaining(['Arduino', 'CircuitPython', 'MicroPython', 'ESP-IDF']));
    expect(p.tags).toEqual(expect.arrayContaining(['stemma-qt', 'qwiic']));
  });

  it('reads the on-board regulator and LiPo/USB power path', () => {
    expect(p.power_out?.topology).toBe('onboard_reg');
    expect(p.power_out?.nominal_v).toBe(3.3);
    expect(p.power_out?.max_current_ma).toBe(500);
    expect(p.power_in?.accepts_raw_battery).toBe(true);
    expect(p.power_in?.connector).toBe('usb_c');
    expect(p.power_in?.min_v).toBeLessThanOrEqual(3.7);
    expect(p.power_in?.max_v).toBeGreaterThanOrEqual(5);
  });

  it('prefers metric dimensions and parses weight', () => {
    expect(p.mechanical.dimensions_mm).toEqual([51, 22.8, 7.2]);
    expect(p.mechanical.weight_g).toBe(5.6);
    expect(r.extractedFields).toEqual(expect.arrayContaining(['price_usd', 'mechanical.dimensions_mm', 'mechanical.weight_g', 'sku']));
    expect(r.confidence).toBeGreaterThan(0.6);
  });

  it('ignores nav / related-product noise', () => {
    expect(p.power_in?.max_current_ma).toBeLessThan(5000);
    expect(p.category).not.toBe('power_source');
  });
});

describe('parseProductHtml — Pololu boost converter spec table', () => {
  const r = parseProductHtml(POLOLU_BOOST_HTML, 'https://www.pololu.com/product/2562');
  const p = r.part;

  it('classifies as a boost regulator', () => {
    expect(r.source).toBe('pololu');
    expect(p.category).toBe('regulator');
    expect(p.power_out?.topology).toBe('boost');
    expect(p.short_name).toBe('5V Step-Up Voltage Regulator');
  });

  it('maps the specification table to input/output rails', () => {
    expect(p.power_in?.min_v).toBe(0.5);
    expect(p.power_in?.max_v).toBe(5.5);
    expect(p.power_in?.idle_current_ma).toBe(3);
    expect(p.power_in?.polarity_protected).toBe(false);
    expect(p.power_out?.nominal_v).toBe(5);
    expect(p.power_out?.min_v).toBe(5);
    expect(p.power_out?.max_v).toBe(5);
    expect(p.power_out?.adjustable).toBeUndefined();
    expect(p.power_out?.max_current_ma).toBe(1200);
    expect(p.power_out?.efficiency_pct).toBe(80);
  });

  it('converts inch dimensions and reads weight, price, SKU', () => {
    expect(p.mechanical.dimensions_mm).toEqual([11.4, 15.2, 2.5]);
    expect(p.mechanical.weight_g).toBe(0.7);
    expect(p.mechanical.breadboard_friendly).toBe(true);
    expect(p.price_usd).toBe(5.95);
    expect(p.sku).toBe('2562');
    expect(p.supported_sdks).toEqual(['HardwareOnly']);
    expect(r.confidence).toBeGreaterThan(0.7);
  });
});

describe('parseProductHtml — SparkFun I2C sensor', () => {
  const r = parseProductHtml(SPARKFUN_SENSOR_HTML, 'https://www.sparkfun.com/products/19096');
  const p = r.part;

  it('extracts identity from @graph JSON-LD', () => {
    expect(r.source).toBe('sparkfun');
    expect(p.name).toBe('SparkFun Environmental Sensor - BME688 (Qwiic)');
    expect(p.sku).toBe('SEN-19096');
    expect(p.price_usd).toBe(24.95);
    expect(p.manufacturer).toBe('SparkFun');
    expect(p.source_badge).toBe('SparkFun');
  });

  it('classifies as an I2C sensor with addresses and Qwiic connector', () => {
    expect(p.category).toBe('sensor');
    expect(p.signal?.protocols).toEqual(expect.arrayContaining(['I2C', 'SPI']));
    expect(p.signal?.i2c?.role).toBe('slave');
    expect(p.signal?.i2c?.default_addresses).toEqual(['0x77']);
    expect(p.signal?.i2c?.configurable_addresses).toEqual(['0x76']);
    expect(p.signal?.logic_level_v).toBe(3.3);
    expect(p.power_in?.connector).toBe('jst_sh_stemma_qt');
    expect(p.tags).toContain('qwiic');
  });

  it('reads supply range and currents', () => {
    expect(p.power_in?.min_v).toBe(1.71);
    expect(p.power_in?.max_v).toBe(3.6);
    expect(p.power_in?.typical_current_ma).toBe(2.1);
    expect(p.power_in?.idle_current_ma).toBeCloseTo(0.00015, 6);
    expect(p.mechanical.dimensions_mm).toEqual([25.4, 25.4, 0]);
    expect(p.supported_sdks).toEqual(expect.arrayContaining(['Arduino', 'RaspberryPiOS']));
  });
});

describe('extractSpecsFromText — pasted text', () => {
  it('parses a raw spotlight spec line', () => {
    const r = extractSpecsFromText('8V 80mA 10mm diameter', 'Unilight LED Spotlight');
    const p = r.part;
    expect(r.source).toBe('text');
    expect(p.category).toBe('actuator');
    expect(p.source_badge).toBe('Imported');
    expect(p.power_in?.nominal_v).toBe(8);
    expect(p.power_in?.min_v).toBeCloseTo(7.2);
    expect(p.power_in?.max_v).toBeCloseTo(8.8);
    expect(p.power_in?.typical_current_ma).toBe(80);
    expect(p.mechanical.outer_diameter_mm).toBe(10);
    expect(p.supported_sdks).toEqual(['HardwareOnly']);
    expect(r.warnings.some((w) => /±10%/.test(w))).toBe(true);
  });

  it('parses ranges, amps, logic and price from pasted text', () => {
    const r = extractSpecsFromText(
      'Dual TB6612 motor driver\nMotor voltage: 4.5V - 13.5V\nLogic: 2.7V to 5.5V\nContinuous output current: 1.2A per channel, 3A peak\nPrice $4.95',
      '',
    );
    const p = r.part;
    expect(p.category).toBe('driver');
    expect(p.driver?.role).toBe('motor_driver');
    expect(p.driver?.max_load_v).toBe(13.5);
    expect(p.driver?.max_load_current_ma).toBe(1200);
    expect(p.driver?.channels).toBe(2);
    expect(p.signal?.logic_level_v).toBe(2.7);
    expect(p.signal?.five_v_tolerant).toBe(true);
    expect(p.price_usd).toBe(4.95);
  });

  it('infers a 2S LiPo battery window', () => {
    const r = extractSpecsFromText('2S LiPo battery pack 7.4V 1000mAh 20C discharge, JST-XH balance + XT30', '');
    const p = r.part;
    expect(p.category).toBe('power_source');
    expect(p.power_out?.nominal_v).toBe(7.4);
    expect(p.power_out?.min_v).toBe(6);
    expect(p.power_out?.max_v).toBe(8.4);
    expect(p.power_out?.capacity_mah).toBe(1000);
    expect(p.power_out?.c_rating).toBe(20);
    expect(p.power_out?.max_current_ma).toBe(20000);
  });
});

describe('helpers', () => {
  it('parses voltage ranges and singles without matching part numbers', () => {
    expect(parseVoltages('2.7V to 5.5V')).toMatchObject([{ min: 2.7, max: 5.5, isRange: true }]);
    expect(parseVoltages('7.4–8.4V')).toMatchObject([{ min: 7.4, max: 8.4 }]);
    expect(parseVoltages('12V DC')).toMatchObject([{ min: 12, max: 12 }]);
    expect(parseVoltages(normalizeText('3V3 logic'))[0]?.min).toBe(3.3);
    expect(parseVoltages('U1V11F5 regulator')).toEqual([]);
  });

  it('parses dimensions in mm and inches', () => {
    expect(parseDimensionsMm('25.2mm x 18.0mm x 4.6mm')).toEqual([25.2, 18, 4.6]);
    expect(parseDimensionsMm('1.0" x 0.7" x 0.2"')).toEqual([25.4, 17.8, 5.1]);
    expect(parseDimensionsMm('128x64 OLED')).toBeUndefined();
  });

  it('classifies common categories', () => {
    expect(classifyCategory('Adafruit Perma-Proto Half-sized Breadboard PCB', '').category).toBe('mechanical');
    expect(classifyCategory('4-channel I2C-safe Bi-directional Logic Level Converter - BSS138', '').category).toBe('bridge');
    expect(classifyCategory('Monochrome 0.96" 128x64 OLED Graphic Display', '').category).toBe('display');
    expect(classifyCategory('Micro Servo - TowerPro SG92R', '').category).toBe('actuator');
    expect(classifyCategory('Aluminum tube 10mm OD', '').category).toBe('mechanical');
  });

  it('detects sources', () => {
    expect(detectSource('https://www.digikey.com/en/products/detail/x')).toBe('digikey');
    expect(detectSource('https://www.seeedstudio.com/Grove-x.html')).toBe('seeed');
    expect(detectSource(undefined)).toBe('text');
  });

  it('parses live-search result pages', () => {
    const html = `<ul class="productListing"><li itemscope itemtype="https://schema.org/Product">
      <a href="/product/2652"><div class="sr-only">Adafruit BME280 Sensor - STEMMA QT. </div></a>
      <h2><a href="/product/2652" data-name="Adafruit BME280 Sensor - STEMMA QT">Adafruit BME280 Sensor - STEMMA QT</a></h2>
      <div itemprop="offers"><meta itemprop="price" content="14.9500"/></div></li></ul>
      <dl><dt><a href="/product/2562">Pololu item 2562: Pololu 5V Step-Up Voltage Regulator U1V11F5</a></dt><dd>Compact boost regulator.</dd></dl>`;
    const ada = parseSearchResultsHtml(html, 'https://www.adafruit.com/search?q=bme', 'Adafruit');
    expect(ada[0]).toMatchObject({ title: 'Adafruit BME280 Sensor - STEMMA QT', url: 'https://www.adafruit.com/product/2652', price_usd: 14.95 });
    const pol = parseSearchResultsHtml(html.split('</ul>')[1], 'https://www.pololu.com/search?query=boost', 'Pololu');
    expect(pol[0]).toMatchObject({ title: 'Pololu 5V Step-Up Voltage Regulator U1V11F5', url: 'https://www.pololu.com/product/2562', snippet: 'Compact boost regulator.' });
  });
});

describe('validateExternalUrl — SSRF protection', () => {
  it.each([
    'http://127.0.0.1',
    'http://127.0.0.1:8080/admin',
    'file:///etc/passwd',
    'http://169.254.169.254/latest/meta-data/',
    'http://localhost:3000',
    'http://10.0.0.5',
    'http://172.16.4.2',
    'http://192.168.1.1',
    'http://0.0.0.0',
    'http://[::1]/',
    'http://printer.local',
    'http://metadata.internal',
    'http://2130706433/',
    'http://0x7f000001/',
    'ftp://example.com/file',
    'javascript:alert(1)',
    'http://user:pass@adafruit.com/',
  ])('rejects %s', (u) => {
    expect(() => validateExternalUrl(u)).toThrow();
  });

  it('accepts public product URLs and adds https:// when missing', () => {
    expect(validateExternalUrl('https://www.adafruit.com/product/5477').hostname).toBe('www.adafruit.com');
    expect(validateExternalUrl('www.pololu.com/product/2562').protocol).toBe('https:');
    expect(validateExternalUrl('http://172.32.0.1/').hostname).toBe('172.32.0.1');
  });

  it('flags private IP literals', () => {
    expect(isPrivateIp('::ffff:127.0.0.1')).toBe(true);
    expect(isPrivateIp('fd12:3456::1')).toBe(true);
    expect(isPrivateIp('fe80::1')).toBe(true);
    expect(isPrivateIp('8.8.8.8')).toBe(false);
    expect(isPrivateIp('2606:4700::1111')).toBe(false);
  });
});
