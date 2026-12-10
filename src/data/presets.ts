/**
 * PinBridge — ready-made demo builds.
 *
 * Every `componentId` must exist in `catalog-core.ts` or `catalog-power.ts`.
 * Pass-through switches (MOSFET boards) carry `configured_v_out` equal to the
 * rail feeding them so the engine can propagate the voltage downstream.
 */
import type { BuildProject } from '@/types/schema';

export const PRESET_PROJECTS: BuildProject[] = [
  // ---------------------------------------------------------------------------
  // 1. The LARP glove exactly as first (naively) wired in the video.
  // ---------------------------------------------------------------------------
  {
    id: 'larp-glove-broken',
    name: 'LARP Glove — Raw Parts (See Errors!)',
    description:
      'The first, naive wiring of the LARP glove: the 3.7V LiPo feeds the 8V spotlight directly, a 3.3V GPIO pin tries to drive an 80mA load, and the 10mm spotlight is jammed into a 10mm tube. PinBridge flags every mistake and offers one-click bridge fixes.',
    target_sdk: 'Arduino',
    nodes: [
      { instanceId: 'bat', componentId: 'lipo-1s-500mah-jst-ph', label: '500mAh LiPo', position: { x: 60, y: 200 } },
      { instanceId: 'mcu', componentId: 'adafruit-feather-esp32-s3', label: 'Feather ESP32-S3', position: { x: 360, y: 120 } },
      { instanceId: 'spot', componentId: 'unilight-10mm-echo-spotlight', label: '8V Spotlight', position: { x: 680, y: 260 } },
      { instanceId: 'btn', componentId: 'tactile-button-6mm', label: 'Trigger Button', position: { x: 680, y: 40 } },
      { instanceId: 'tube', componentId: 'aluminum-tube-10mm-id', label: 'Barrel Tube (10mm ID)', position: { x: 680, y: 440 } },
    ],
    edges: [
      { id: 'e-bat-mcu', fromInstanceId: 'bat', toInstanceId: 'mcu', type: 'power', label: 'JST-PH battery port' },
      { id: 'e-bat-spot', fromInstanceId: 'bat', toInstanceId: 'spot', type: 'power', label: '3.7V straight into an 8V light' },
      { id: 'e-mcu-spot', fromInstanceId: 'mcu', toInstanceId: 'spot', type: 'gpio', label: 'GPIO drives spotlight directly' },
      { id: 'e-mcu-btn', fromInstanceId: 'mcu', toInstanceId: 'btn', type: 'gpio', label: 'Button input' },
      { id: 'e-spot-tube', fromInstanceId: 'spot', toInstanceId: 'tube', type: 'mechanical', label: '10mm OD into 10mm ID' },
    ],
  },

  // ---------------------------------------------------------------------------
  // 2. The finished, verified LARP glove.
  // ---------------------------------------------------------------------------
  {
    id: 'larp-glove-fixed',
    name: 'LARP Glove — Complete & Verified',
    description:
      'The working glove: the LiPo powers the Feather and a TPS65131 boost set to 8V; a logic-level MOSFET driver lets a 3.3V pin switch the 80mA spotlight; a TFT shows status; the spotlight sits in a 10.5mm ID tube with clearance, all on a 2.54mm perfboard.',
    target_sdk: 'Arduino',
    nodes: [
      { instanceId: 'bat', componentId: 'lipo-1s-1200mah-jst-ph', label: '1200mAh LiPo', position: { x: 40, y: 220 } },
      { instanceId: 'mcu', componentId: 'adafruit-feather-esp32-s3', label: 'Feather ESP32-S3', position: { x: 340, y: 80 } },
      {
        instanceId: 'boost',
        componentId: 'tps65131-split-boost',
        label: 'TPS65131 → 8V',
        configured_v_out: 8.0,
        position: { x: 340, y: 360 },
      },
      {
        instanceId: 'mosfet',
        componentId: 'adafruit-mosfet-driver-3v3',
        label: 'MOSFET Driver (8V rail)',
        configured_v_out: 8.0,
        position: { x: 640, y: 300 },
      },
      { instanceId: 'spot', componentId: 'unilight-10mm-echo-spotlight', label: '8V Spotlight', position: { x: 920, y: 300 } },
      { instanceId: 'btn', componentId: 'tactile-button-6mm', label: 'Trigger Button', position: { x: 640, y: 20 } },
      { instanceId: 'tft', componentId: 'adafruit-st7789-tft-1-3', label: '1.3" Status TFT', position: { x: 640, y: 150 } },
      { instanceId: 'tube', componentId: 'aluminum-tube-10-5mm-id', label: 'Barrel Tube (10.5mm ID)', position: { x: 920, y: 480 } },
      { instanceId: 'perf', componentId: 'perfboard-50x70-254mm', label: '50×70 Perfboard', position: { x: 40, y: 20 } },
    ],
    edges: [
      { id: 'e-bat-mcu', fromInstanceId: 'bat', toInstanceId: 'mcu', type: 'power', label: 'JST-PH battery port' },
      { id: 'e-bat-boost', fromInstanceId: 'bat', toInstanceId: 'boost', type: 'power', label: '3.7V in' },
      { id: 'e-boost-mosfet', fromInstanceId: 'boost', toInstanceId: 'mosfet', type: 'power', label: '8V rail' },
      { id: 'e-mcu-mosfet', fromInstanceId: 'mcu', toInstanceId: 'mosfet', type: 'gpio', label: '3.3V gate signal' },
      { id: 'e-mosfet-spot', fromInstanceId: 'mosfet', toInstanceId: 'spot', type: 'power', label: 'Switched 8V' },
      { id: 'e-mcu-btn', fromInstanceId: 'mcu', toInstanceId: 'btn', type: 'gpio', label: 'Button input' },
      { id: 'e-mcu-tft-pwr', fromInstanceId: 'mcu', toInstanceId: 'tft', type: 'power', label: '3V3 pin powers TFT' },
      { id: 'e-mcu-tft', fromInstanceId: 'mcu', toInstanceId: 'tft', type: 'spi', label: 'SPI display' },
      { id: 'e-spot-tube', fromInstanceId: 'spot', toInstanceId: 'tube', type: 'mechanical', label: '10mm OD into 10.5mm ID' },
      { id: 'e-mcu-perf', fromInstanceId: 'mcu', toInstanceId: 'perf', type: 'mechanical', label: '2.54mm headers on perfboard' },
    ],
  },

  // ---------------------------------------------------------------------------
  // 3. Two identical I2C sensors → address collision.
  // ---------------------------------------------------------------------------
  {
    id: 'i2c-collision-demo',
    name: 'Dual Sensor Weather Node (I2C Collision)',
    description:
      'A Pico W reads two SHT40 temperature/humidity sensors and shows data on an OLED. Both SHT40s are hard-wired to 0x44, so they collide on the bus — PinBridge suggests a TCA9548A I2C multiplexer.',
    target_sdk: 'MicroPython',
    nodes: [
      { instanceId: 'psu', componentId: 'usb-c-5v-3a-supply', label: 'USB-C 5V', position: { x: 40, y: 200 } },
      { instanceId: 'mcu', componentId: 'rpi-pico-w', label: 'Pico W', position: { x: 340, y: 200 } },
      {
        instanceId: 'sht-in',
        componentId: 'adafruit-sht40',
        label: 'SHT40 Indoor',
        configured_i2c_address: '0x44',
        position: { x: 660, y: 60 },
      },
      {
        instanceId: 'sht-out',
        componentId: 'adafruit-sht40',
        label: 'SHT40 Outdoor',
        configured_i2c_address: '0x44',
        position: { x: 660, y: 220 },
      },
      { instanceId: 'oled', componentId: 'adafruit-oled-128x64-stemma', label: 'OLED 128×64', position: { x: 660, y: 380 } },
    ],
    edges: [
      { id: 'e-psu-mcu', fromInstanceId: 'psu', toInstanceId: 'mcu', type: 'power', label: '5V VBUS' },
      { id: 'e-mcu-sht-in', fromInstanceId: 'mcu', toInstanceId: 'sht-in', type: 'i2c', label: 'STEMMA QT @ 0x44' },
      { id: 'e-mcu-sht-out', fromInstanceId: 'mcu', toInstanceId: 'sht-out', type: 'i2c', label: 'STEMMA QT @ 0x44 (collision!)' },
      { id: 'e-mcu-oled', fromInstanceId: 'mcu', toInstanceId: 'oled', type: 'i2c', label: 'STEMMA QT' },
    ],
  },

  // ---------------------------------------------------------------------------
  // 4. Logic-level and connector-polarity hazards.
  // ---------------------------------------------------------------------------
  {
    id: 'voltage-logic-hazard',
    name: '5V Arduino + 3.3V OLED & Reversed LiPo',
    description:
      'Three ways to fry parts: a 5V Arduino Uno drives a 3.3V-only OLED over I2C, a 5V HC-SR04 echo pin feeds a 3.3V Feather GPIO, and a marketplace LiPo with reversed JST-PH polarity is plugged into the Feather. Fix: BSS138 level shifters and a correctly-wired battery.',
    target_sdk: 'Arduino',
    nodes: [
      { instanceId: 'wall', componentId: 'wall-adapter-12v-2a', label: '12V Barrel', position: { x: 40, y: 60 } },
      { instanceId: 'uno', componentId: 'arduino-uno-r3', label: 'Arduino Uno (5V)', position: { x: 340, y: 60 } },
      { instanceId: 'oled', componentId: 'ssd1306-oled-128x64-3v3', label: '3.3V-only OLED', position: { x: 660, y: 60 } },
      { instanceId: 'rlipo', componentId: 'lipo-1s-1000mah-reversed-trap', label: 'Reversed-polarity LiPo', position: { x: 40, y: 320 } },
      { instanceId: 'feather', componentId: 'adafruit-feather-esp32-s3', label: 'Feather ESP32-S3 (3.3V)', position: { x: 340, y: 320 } },
      { instanceId: 'sonar', componentId: 'hc-sr04-ultrasonic', label: 'HC-SR04 (5V echo)', position: { x: 660, y: 320 } },
    ],
    edges: [
      { id: 'e-wall-uno', fromInstanceId: 'wall', toInstanceId: 'uno', type: 'power', label: '12V barrel jack' },
      { id: 'e-uno-oled', fromInstanceId: 'uno', toInstanceId: 'oled', type: 'i2c', label: '5V SDA/SCL into 3.3V OLED' },
      { id: 'e-rlipo-feather', fromInstanceId: 'rlipo', toInstanceId: 'feather', type: 'power', label: 'Reversed JST-PH!' },
      { id: 'e-feather-sonar', fromInstanceId: 'feather', toInstanceId: 'sonar', type: 'gpio', label: '5V echo into 3.3V GPIO' },
    ],
  },

  // ---------------------------------------------------------------------------
  // 5. Inductive loads, missing resistor and a tiny battery.
  // ---------------------------------------------------------------------------
  {
    id: 'inductive-margin-trap',
    name: 'Servo & Solenoid Power/Flyback Trap',
    description:
      'A 150mAh LiPo runs an ESP32 DevKit, a servo and — via a bare GPIO — a 12V solenoid and a raw white LED. Expect: battery overload, under-voltage, GPIO over-current, missing flyback diode and missing current-limiting resistor.',
    target_sdk: 'ESP-IDF',
    nodes: [
      { instanceId: 'bat', componentId: 'lipo-1s-150mah-tiny', label: '150mAh LiPo', position: { x: 40, y: 200 } },
      { instanceId: 'mcu', componentId: 'esp32-devkit-v1', label: 'ESP32 DevKit V1', position: { x: 340, y: 200 } },
      { instanceId: 'sol', componentId: 'solenoid-12v-mini', label: '12V Solenoid', position: { x: 680, y: 40 } },
      { instanceId: 'led', componentId: 'led-5mm-white-raw', label: 'Raw White LED', position: { x: 680, y: 200 } },
      { instanceId: 'servo', componentId: 'sg90-micro-servo', label: 'SG90 Servo', position: { x: 680, y: 360 } },
    ],
    edges: [
      { id: 'e-bat-mcu', fromInstanceId: 'bat', toInstanceId: 'mcu', type: 'power', label: '3.7V into VIN' },
      { id: 'e-mcu-sol', fromInstanceId: 'mcu', toInstanceId: 'sol', type: 'gpio', label: 'GPIO drives solenoid coil' },
      { id: 'e-mcu-led', fromInstanceId: 'mcu', toInstanceId: 'led', type: 'gpio', label: 'No series resistor' },
      { id: 'e-bat-servo', fromInstanceId: 'bat', toInstanceId: 'servo', type: 'power', label: '3.7V into 4.8–6V servo' },
      { id: 'e-mcu-servo', fromInstanceId: 'mcu', toInstanceId: 'servo', type: 'pwm', label: '50Hz servo PWM' },
    ],
  },
];

export default PRESET_PROJECTS;
