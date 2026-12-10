/**
 * PinBridge — plain-language engineering glossary.
 *
 * Keys are referenced by `ValidationIssue.glossaryTerms`. Every entry is written
 * for a maker who has never taken an electronics class.
 */
import type { GlossaryEntry } from '@/types/schema';

export const ENGINEERING_GLOSSARY: Record<string, GlossaryEntry> = {
  voltage: {
    term: 'Voltage (V)',
    short: 'How hard electricity is pushed through a circuit.',
    explanation:
      'Think of voltage as water pressure. Every part is built for a certain pressure: too little and it will not turn on, too much and something inside breaks. Parts that share a wire see the same voltage, so you always match the supply voltage to what the part expects.',
    example:
      'A LiPo gives about 3.7V. An 8V spotlight on that battery stays dark, while 8V sent into a 3.3V microcontroller pin would destroy it.',
  },
  current: {
    term: 'Current (mA / A)',
    short: 'How much electricity actually flows — what a part draws.',
    explanation:
      'If voltage is pressure, current is how much water flows through the pipe. Each part draws as much current as it needs, and every supply, regulator or pin has a limit on how much it can give. Add up what everything draws and check it stays under that limit.',
    example:
      'A spotlight that draws 80mA, a Feather at about 100mA and a TFT at 30mA need about 210mA in total. A 500mAh LiPo rated for 500mA handles that easily.',
  },
  boost_converter: {
    term: 'Boost Converter (Step-Up Regulator)',
    short: 'Turns a low voltage into a higher one.',
    explanation:
      'A small circuit that switches very fast to pump a low voltage up to a higher one. Energy is not free: to get more voltage out, it pulls more current from the input. Expect to lose 10–20% as heat along the way.',
    example:
      'Turning one 3.7V LiPo into 8V for a spotlight. If the light uses 80mA at 8V, the boost pulls about 8 × 0.08 ÷ 3.7 ÷ 0.85 ≈ 200mA from the battery.',
  },
  buck_converter: {
    term: 'Buck Converter (Step-Down Regulator)',
    short: 'Turns a high voltage into a lower one, efficiently.',
    explanation:
      'A switching regulator that steps voltage down while wasting very little energy (often 85–95% efficient). Unlike a linear regulator (LDO), it does not burn the extra voltage off as heat, so it stays cool and saves battery.',
    example:
      'Running a 5V Raspberry Pi Pico from a 12V wall adapter or a 3S LiPo through a Pololu D24V10F5.',
  },
  mosfet: {
    term: 'MOSFET (Transistor Switch)',
    short: 'An electronic switch that lets a tiny signal control a big load.',
    explanation:
      'A microcontroller pin can only supply a few milliamps. A MOSFET acts like a valve: a small voltage on its gate opens a path for a much larger current from a separate supply. The pin gives the order and the MOSFET does the heavy lifting.',
    example:
      'A 3.3V Feather pin tells an Adafruit MOSFET driver to switch on the 8V, 80mA spotlight. The pin itself carries almost no current.',
  },
  vgs_threshold: {
    term: 'Gate Threshold Voltage (Vgs)',
    short: 'The gate voltage a MOSFET needs before it really turns on.',
    explanation:
      'A MOSFET does not flip fully on the moment its gate sees voltage. Below its rated gate voltage it is only half-open, so it gets hot and wastes power. “Logic-level” MOSFETs are fully on at 2.5–3.3V. Older parts like the IRF520 need about 10V.',
    example:
      'An IRF520 module driven by a 3.3V ESP32 pin barely conducts and gets hot. A logic-level part such as the RFP30N06LE or the Adafruit MOSFET driver switches cleanly.',
  },
  design_margin: {
    term: 'Design Margin (Headroom)',
    short: 'Spare capacity between what you use and what a part is rated for.',
    explanation:
      'Ratings are best-case lab numbers. Heat, ageing, inrush and part-to-part variation eat into them. Good practice is to load parts to about 80% of their rating, or less. Running a part right at its limit works on the bench and fails in the field.',
    example:
      'An 80mA spotlight on an 85mA load switch uses 94% of the rating. It works, but with almost no headroom. A part rated for 1.5A leaves plenty of room.',
  },
  common_ground: {
    term: 'Common Ground',
    short: 'All parts must share the same 0V reference wire.',
    explanation:
      'Voltage is always measured between two points. If two boards have separate power supplies, their grounds must be connected. Otherwise a “3.3V HIGH” on one board has no meaning to the other, and signals become random or nothing happens at all.',
    example:
      'A servo on a 4×AA pack with PWM from an ESP32 on USB: connect the pack’s minus wire to the ESP32’s GND or the servo will jitter.',
  },
  logic_level: {
    term: 'Logic Level (3.3V vs 5V)',
    short: 'The voltage a chip uses for “1” on its signal pins.',
    explanation:
      'Modern chips (ESP32, RP2040, SAMD) use 3.3V signals and many cannot tolerate more. Older boards like the Arduino Uno use 5V. Sending 5V into a 3.3V-only pin can damage it right away or over time. A 3.3V signal may also be too weak for a 5V input to read as HIGH.',
    example:
      'The HC-SR04’s 5V echo pin wired into a 3.3V Feather GPIO risks damaging it. Put a BSS138 level shifter or a resistor divider in between.',
  },
  gpio: {
    term: 'GPIO (General-Purpose Input/Output)',
    short: 'A microcontroller pin you can read or switch on and off in code.',
    explanation:
      'GPIO pins are for signals, not for power. Each pin can safely source or sink only a small current, around 12–20mA on an ESP32 and up to about 20mA continuous on an Arduino Uno. Anything hungrier needs a transistor, MOSFET or driver in between.',
    example:
      'A GPIO can light a single LED through a resistor, but not a 300mA solenoid, a 90mA relay coil or an 80mA spotlight.',
  },
  i2c_address: {
    term: 'I2C Address',
    short: 'The ID number each device answers to on the shared I2C bus.',
    explanation:
      'I2C lets many devices share two wires (SDA and SCL). The controller calls a device by its 7-bit address, such as 0x44. Two devices with the same address answer at the same time and corrupt each other. Some parts let you change the address with a jumper. Others cannot change it.',
    example:
      'Two SHT40 sensors are both fixed at 0x44. Put each one on its own channel of a TCA9548A multiplexer and the conflict is gone.',
  },
  flyback_diode: {
    term: 'Flyback Diode',
    short: 'A diode that safely absorbs the voltage spike from motors, relays and solenoids.',
    explanation:
      'Coils store energy in a magnetic field. When you switch them off, that energy comes back as a sharp voltage spike, often tens of volts, that can kill transistors and microcontrollers. A diode placed backwards across the coil gives the spike a harmless path to fade away.',
    example:
      'Put a 1N4007 across a 12V solenoid with the stripe toward +12V. Motor drivers like the TB6612 and the Adafruit MOSFET board already include one.',
  },
  jst_polarity: {
    term: 'JST Connector Polarity',
    short: 'Which side of a battery plug is + and which is −.',
    explanation:
      'JST-PH plugs fit either way the wires are crimped, and there is no single standard. Adafruit and SparkFun use one layout, while many RC and marketplace batteries use the opposite. A reversed battery fits perfectly and can instantly destroy the charger chip or the whole board.',
    example:
      'Before plugging any battery into a Feather, check that the red wire lines up with the “+” mark on the board. If it does not, re-pin the connector first.',
  },
  pin_pitch: {
    term: 'Pin Pitch',
    short: 'The distance between neighbouring pins or holes.',
    explanation:
      'Breadboards, perfboards and standard headers use 2.54mm (0.1") spacing. Some small parts use 2.0mm or 1.27mm, which will not line up with standard holes. Matching the pitch decides whether a part plugs straight in or needs an adapter.',
    example:
      'A Feather’s 2.54mm headers solder straight onto a 2.54mm perfboard. A 2.0mm-pitch module needs a breakout adapter.',
  },
  inrush_current: {
    term: 'Inrush / Stall Current',
    short: 'The brief surge a part draws when it starts or gets stuck.',
    explanation:
      'Motors, servos, solenoids and big capacitors pull much more current for a moment when power is applied or the motor is blocked, often 2–5× their running current. Supplies and batteries must survive these spikes or the voltage dips and the microcontroller resets.',
    example:
      'An SG90 servo runs at about 250mA but spikes to about 550mA when it starts or stalls. Powered from a tiny LiPo, that dip browns out the ESP32.',
  },
  c_rating: {
    term: 'C-Rating (Battery Discharge Rate)',
    short: 'How fast a battery can safely be drained, relative to its capacity.',
    explanation:
      'Multiply the C-rating by the capacity to get the maximum safe continuous current. Pulling more makes the battery sag, heat up, trip its protection circuit, or in the worst case swell or catch fire.',
    example:
      'A 500mAh battery at 1C gives 500mA. A 150mAh battery at 1C gives only 150mA, so an ESP32 Wi-Fi burst alone can exceed it.',
  },
  current_limiting_resistor: {
    term: 'Current-Limiting Resistor',
    short: 'A resistor in series with an LED that sets how much current it draws.',
    explanation:
      'An LED holds a nearly fixed voltage across itself (the forward voltage) and will draw as much current as it can get. A series resistor sets the current: R = (supply voltage − LED forward voltage) ÷ desired current. Without one, the LED or the GPIO pin burns out.',
    example:
      'Red LED (2.0V) from a 3.3V pin at 10mA: (3.3 − 2.0) ÷ 0.010 = 130Ω, so use the next standard value up, 150Ω.',
  },
  clearance_tolerance: {
    term: 'Clearance & Tolerance',
    short: 'The gap you leave so parts actually fit together.',
    explanation:
      'Real parts are never exactly their nominal size. A 10mm part might measure 10.1mm, and a 10mm hole might measure 9.9mm. A part that should slide into a tube needs some extra room, typically 0.2–0.5mm, or it will jam, scratch, or need force.',
    example:
      'A 10mm-diameter spotlight in a 10mm ID tube has zero clearance and jams. A 10.5mm ID tube gives a 0.5mm sliding fit.',
  },
};

export default ENGINEERING_GLOSSARY;
