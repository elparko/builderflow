import type { HardwareCatalogItem, PartRole } from '../types.js';

/**
 * Built-in offline catalog of common non-printable PCBs, electronics modules,
 * and pre-bought COTS hardware components so agents and humans can assemble
 * complete real-world builds and verify physical clearances before printing.
 */
export const HARDWARE_CATALOG: HardwareCatalogItem[] = [
  {
    id: 'esp32_s3_devkit',
    name: 'ESP32-S3 DevKitC PCB',
    category: 'pcb',
    dimensionsMm: [55, 28, 5.2],
    summary: '55x28mm FR-4 board with RF shield can and dual USB-C ports',
    material: 'FR-4 Green PCB',
    colorHex: '#1f7a4c',
    scultaSnippet: (varName, [x, y, z]) =>
      `${varName} = box(55, 28, 1.6, z0=0) | add(box(18, 16, 3.2, at=(14, 0, 3.2))) | add(box(9, 7.5, 3.2, at=(-24, 0, 3.2))) | mat("pcb_green", color=(0.12, 0.48, 0.28), roughness=0.45) | move(${x}, ${y}, ${z})`,
  },
  {
    id: 'rpi_zero_2w',
    name: 'Raspberry Pi Zero 2 W',
    category: 'pcb',
    dimensionsMm: [65, 30, 5.0],
    summary: '65x30mm SBC with 4x M2.5 mounting holes (58x23mm pattern)',
    material: 'FR-4 Green PCB',
    colorHex: '#238636',
    scultaSnippet: (varName, [x, y, z]) =>
      `${varName} = box(65, 30, 1.6, z0=0) | cut(cyl(1.38, 4, z0=-1), at=[(-29, -11.5, 0), (29, -11.5, 0), (-29, 11.5, 0), (29, 11.5, 0)]) | add(box(12, 12, 2.2, at=(0, 0, 2.7))) | mat("rpi_pcb", color=(0.14, 0.52, 0.24), roughness=0.4) | move(${x}, ${y}, ${z})`,
  },
  {
    id: 'oled_096_i2c',
    name: '0.96" SSD1306 OLED Module',
    category: 'pcb',
    dimensionsMm: [27.3, 27.8, 4.2],
    summary: '27.3x27.8mm I2C OLED display breakout with active glass panel',
    material: 'Blue PCB + OLED Glass',
    colorHex: '#2563eb',
    scultaSnippet: (varName, [x, y, z]) =>
      `${varName} = box(27.3, 27.8, 1.6, z0=0) | add(box(25, 14.5, 1.8, at=(0, -1, 2.5))) | mat("oled_blue", color=(0.15, 0.36, 0.72), roughness=0.35) | move(${x}, ${y}, ${z})`,
  },
  {
    id: 'usbc_breakout',
    name: 'USB-C PD Breakout Board',
    category: 'pcb',
    dimensionsMm: [21, 14, 4.8],
    summary: 'Compact USB-C female receptacle breakout PCB',
    material: 'FR-4 Matte Black PCB',
    colorHex: '#334155',
    scultaSnippet: (varName, [x, y, z]) =>
      `${varName} = box(21, 14, 1.6, z0=0) | add(box(9, 7.5, 3.2, at=(-6.5, 0, 3.2))) | mat("usbc_pcb", color=(0.18, 0.22, 0.28), metallic=0.35, roughness=0.4) | move(${x}, ${y}, ${z})`,
  },
  {
    id: 'fan_4010',
    name: '4010 Axial Cooling Fan (40x40x10mm)',
    category: 'hardware',
    dimensionsMm: [40, 40, 10],
    summary: '40mm 24V axial fan with 32x32mm M3 mounting hole spacing',
    material: 'Black PBT / Copper',
    colorHex: '#475569',
    scultaSnippet: (varName, [x, y, z]) =>
      `${varName} = box(40, 40, 10, z0=0) | cut(cyl(18, 12, z0=-1)) | cut(cyl(1.7, 12, z0=-1), at=[(-16, -16, 0), (16, -16, 0), (-16, 16, 0), (16, 16, 0)]) | add(cyl(8, 8, z0=1)) | mat("fan_pbt", color=(0.22, 0.24, 0.27), roughness=0.55) | move(${x}, ${y}, ${z})`,
  },
  {
    id: 'bearing_608',
    name: '608-2RS Ball Bearing (22x8x7mm)',
    category: 'hardware',
    dimensionsMm: [22, 22, 7],
    summary: 'Standard skateboard / spool-holder bearing (OD 22mm, ID 8mm, W 7mm)',
    material: 'Chrome Steel',
    colorHex: '#94a3b8',
    scultaSnippet: (varName, [x, y, z]) =>
      `${varName} = cyl(11, 7, z0=0) | cut(cyl(4, 9, z0=-1)) | mat("chrome_steel", color=(0.72, 0.75, 0.79), metallic=0.92, roughness=0.22) | move(${x}, ${y}, ${z})`,
  },
  {
    id: 'm3_insert',
    name: 'M3x5.7 Brass Heat-Set Insert',
    category: 'hardware',
    dimensionsMm: [4.6, 4.6, 5.7],
    summary: 'Voron-spec M3 brass heat-set threaded insert (4.0mm hole)',
    material: 'Knurled Brass',
    colorHex: '#d97706',
    scultaSnippet: (varName, [x, y, z]) =>
      `${varName} = cyl(2.3, 5.7, z0=0) | cut(cyl(1.25, 7, z0=-0.6)) | mat("brass", color=(0.82, 0.62, 0.22), metallic=0.88, roughness=0.32) | move(${x}, ${y}, ${z})`,
  },
  {
    id: 'm3_screw_10',
    name: 'M3x10 SHCS Socket Head Bolt',
    category: 'hardware',
    dimensionsMm: [5.5, 5.5, 13],
    summary: 'ISO 4762 M3x10 stainless steel socket head cap screw',
    material: '304 Stainless Steel',
    colorHex: '#cbd5e1',
    scultaSnippet: (varName, [x, y, z]) =>
      `${varName} = cyl(1.5, 10, z0=0) | add(cyl(2.75, 3, z0=10)) | mat("steel_bolt", color=(0.76, 0.78, 0.82), metallic=0.9, roughness=0.25) | move(${x}, ${y}, ${z})`,
  },
  {
    id: 'cell_18650',
    name: '18650 Li-Ion Cylindrical Cell',
    category: 'hardware',
    dimensionsMm: [18.4, 18.4, 65.2],
    summary: 'Standard 18.4x65.2mm Li-Ion battery keepout volume',
    material: 'PVC Wrap / Nickel',
    colorHex: '#0284c7',
    scultaSnippet: (varName, [x, y, z]) =>
      `${varName} = cyl(9.2, 65.2, z0=0) | mat("liion_cell", color=(0.12, 0.52, 0.78), roughness=0.4) | translate(${x}, ${y}, ${z})`,
  },
];

export function findCatalogItem(id: string): HardwareCatalogItem | undefined {
  return HARDWARE_CATALOG.find((item) => item.id === id);
}

/**
 * Infer a part's role from naming conventions when no explicit `# @part` directive is present.
 */
export function inferPartRole(partId: string): PartRole {
  const lower = partId.toLowerCase();
  if (
    lower.startsWith('pcb_') ||
    lower.endsWith('_pcb') ||
    /(^|_)(pcb|board|devkit|esp32|rpi|pi_zero|arduino|oled|display|sensor|mcu|breakout|driver)(_|$)/.test(lower)
  ) {
    return 'pcb';
  }
  if (
    lower.startsWith('hw_') ||
    lower.startsWith('cots_') ||
    /(^|_)(screw|bolt|nut|washer|insert|bearing|fan|motor|stepper|servo|battery|cell|18650|magnet|spring|switch|button|connector|usbc|jack)(_|$)/.test(
      lower,
    )
  ) {
    return 'hardware';
  }
  if (
    lower.startsWith('ref_') ||
    lower.includes('keepout') ||
    lower.includes('reference') ||
    lower.includes('clearance_vol')
  ) {
    return 'reference';
  }
  return 'printable';
}

export function humanizePartName(partId: string): string {
  return partId
    .replace(/^(pcb|hw|cots|ref)_/i, '')
    .split(/[_-]+/)
    .filter(Boolean)
    .map((word) => {
      if (/^(pcb|esp32|oled|usb|usbc|m[2-8]|i2c|led|lcd|fan|cpu|rpi)$/i.test(word)) {
        return word.toUpperCase();
      }
      return word.charAt(0).toUpperCase() + word.slice(1);
    })
    .join(' ');
}

export function defaultColorForRole(role: PartRole): string {
  switch (role) {
    case 'printable':
      return '#d97706';
    case 'pcb':
      return '#16a34a';
    case 'hardware':
      return '#64748b';
    case 'reference':
      return '#0ea5e9';
  }
}
