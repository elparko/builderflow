import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AssemblyPart, DesignRevision } from '@builderflow/core';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export type ShoppingCategory = 'hardware' | 'pcb_bom';
export type ShoppingLinkStatus = 'verified' | 'mismatch' | 'unverified';

export interface SavedShoppingLink {
  url: string;
  vendor: string;
  verifiedAt: string;
  status: ShoppingLinkStatus;
  reason: string;
  pageTitle: string | null;
}

export type ShoppingLinksStore = Record<string, SavedShoppingLink>;

export interface ShoppingItem {
  partKey: string;
  category: ShoppingCategory;
  name: string;
  qty: number;
  spec: string;
  refs?: string[];
  value?: string;
  footprint?: string;
  lcsc?: string;
  mpn?: string;
  description?: string;
  searchUrls: {
    amazon: string;
    lcsc: string;
  };
  link: SavedShoppingLink | null;
}

export interface ShoppingSummary {
  total: number;
  verified: number;
  mismatch: number;
  unverified: number;
  missing: number;
}

export interface ShoppingListResponse {
  items: ShoppingItem[];
  summary: ShoppingSummary;
  pcbBomCount: number;
}

export interface BulkAssignment {
  url: string;
  partKey: string;
  partName: string;
  score: number;
  status: ShoppingLinkStatus;
  reason: string;
}

export interface BulkImportSummary {
  totalUrls: number;
  matched: number;
  unmatched: number;
  assignments: BulkAssignment[];
  unmatchedUrls: string[];
}

export interface BulkImportResponse extends ShoppingListResponse {
  imported: BulkImportSummary;
}

const DEFAULT_BOM_CSV_PATH =
  process.env.BUILDERFLOW_BOM_CSV ||
  path.resolve(__dirname, '../../web/public/fab/pcb/bom.csv');
const DEFAULT_SHOPPING_LINKS_PATH =
  process.env.BUILDERFLOW_SHOPPING_LINKS ||
  path.resolve(process.cwd(), '.builderflow/shopping_links.json');

const VERIFY_TIMEOUT_MS = 3500;
const MAX_TITLE_BYTES = 49152; // 48 KB is plenty to capture <title>

const STANDARD_HARDWARE_ITEMS: Array<{
  partKey: string;
  name: string;
  qty: number;
  spec: string;
  description: string;
  amazonQuery: string;
  lcscQuery: string;
}> = [
  {
    partKey: 'hw:m3_screws',
    name: 'M3 Socket Head Screws (6mm/8mm)',
    qty: 8,
    spec: 'M3×6mm & M3×8mm · 4× lid + 4× PCB',
    description: 'Stainless or black-oxide M3 socket head cap screws for lid and carrier PCB mounting.',
    amazonQuery: 'M3 socket head cap screw assortment kit 6mm 8mm',
    lcscQuery: 'M3 socket head screw',
  },
  {
    partKey: 'hw:female_header_4p',
    name: '4-Pin 2.54mm Female Header',
    qty: 1,
    spec: '1×4 single-row · 2.54mm pitch OLED riser',
    description: '4-pin 2.54mm female pin header socket for plug-in SSD1306 I2C OLED display.',
    amazonQuery: '2.54mm 4 pin female header single row',
    lcscQuery: '2.54mm 4P female header',
  },
  {
    partKey: 'hw:pla_filament',
    name: '1.75mm PLA Filament',
    qty: 1,
    spec: '1.75mm · Matte Charcoal PLA (Centauri 2)',
    description: '1.75mm PLA filament spool for printing the enclosure base and bezel lid.',
    amazonQuery: 'Elegoo matte black PLA filament 1.75mm',
    lcscQuery: 'PLA filament 1.75mm',
  },
];

// Minimal RFC-4180 CSV parser supporting quoted fields and escaped quotes ("")
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field.trim());
      field = '';
    } else if (ch === '\r') {
      if (text[i + 1] === '\n') i += 1;
      row.push(field.trim());
      if (row.some((c) => c.length > 0)) rows.push(row);
      row = [];
      field = '';
    } else if (ch === '\n') {
      row.push(field.trim());
      if (row.some((c) => c.length > 0)) rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }

  row.push(field.trim());
  if (row.some((c) => c.length > 0)) rows.push(row);
  return rows;
}

function shortFootprint(fp: string): string {
  const trimmed = fp.trim();
  const afterColon = trimmed.includes(':') ? trimmed.split(':').slice(1).join(':') : trimmed;
  if (/0603/i.test(afterColon)) return '0603';
  if (/0805/i.test(afterColon)) return '0805';
  if (/0402/i.test(afterColon)) return '0402';
  if (/1206/i.test(afterColon)) return '1206';
  if (/SOT-223/i.test(afterColon)) return 'SOT-223';
  if (/SOT-23-6/i.test(afterColon)) return 'SOT-23-6';
  if (/TL3342/i.test(afterColon)) return 'TL3342';
  if (/USB4105/i.test(afterColon)) return 'USB4105';
  if (/PinSocket_1x04_P2\.54mm/i.test(afterColon)) return '1×4 2.54mm';
  if (/ESP32-S3-WROOM-1/i.test(afterColon)) return 'WROOM-1';
  return afterColon;
}

function parseLeadingQty(label: string): { qty: number; cleanName: string } {
  const match = label.trim().match(/^(\d+)\s*[x×]\s+(.+)$/i);
  if (!match) return { qty: 1, cleanName: label.trim() };
  const qty = Math.max(1, Number.parseInt(match[1], 10) || 1);
  return { qty, cleanName: match[2].trim() };
}

function isCustomCarrierPcbPart(part: AssemblyPart): boolean {
  const id = part.id.toLowerCase();
  const label = part.label.toLowerCase();
  return (
    id.includes('carrier_pcb') ||
    id === 'custom_pcb' ||
    (part.role === 'pcb' && label.includes('carrier') && label.includes('pcb'))
  );
}

function amazonSearchUrl(query: string): string {
  return `https://www.amazon.com/s?k=${encodeURIComponent(query)}`;
}

function lcscSearchUrl(query: string): string {
  return `https://www.lcsc.com/search?q=${encodeURIComponent(query)}`;
}

function cleanBomDisplayName(
  refs: string[],
  values: string[],
  footprint: string,
  mpn: string,
): string {
  const valJoined = values.join(' / ');
  const fp = shortFootprint(footprint);
  if (/^ESP32-S3-WROOM-1/i.test(valJoined)) return 'ESP32-S3-WROOM-1-N16R8';
  if (refs.every((r) => /^SW\d+$/i.test(r))) return 'SMD Tactile Switch (BOOT / RESET)';
  if (refs.every((r) => /^R\d+$/i.test(r))) {
    const cleanVal = values[0].replace(/\s*1%$/i, '');
    return `${cleanVal} ${fp} Resistor`;
  }
  if (refs.every((r) => /^C\d+$/i.test(r))) {
    const cleanVal = values[0].split(/\s+/)[0];
    return `${cleanVal} ${fp} Capacitor`;
  }
  if (valJoined.toLowerCase() === 'led_green') return `Green ${fp} SMD LED`;
  if (/1x4_P2\.54mm/i.test(valJoined)) return '1×4 2.54mm Female Header (J2)';
  if (mpn && !valJoined.toLowerCase().includes(mpn.toLowerCase()) && valJoined.length < 18) {
    return valJoined;
  }
  return valJoined || mpn || refs.join(', ');
}

function buildBomSpec(
  refs: string[],
  values: string[],
  footprint: string,
  lcsc: string,
  mpn: string,
): string {
  const parts: string[] = [];
  const fp = shortFootprint(footprint);
  const valJoined = values.join(' / ');

  if (/ESP32-S3-WROOM-1-N16R8/i.test(valJoined)) {
    parts.push('N16R8');
  } else if (fp && !valJoined.toLowerCase().includes(fp.toLowerCase())) {
    parts.push(fp);
  }
  if (refs.length > 1) {
    parts.push(refs.join(', '));
  } else if (refs.length === 1) {
    parts.push(refs[0]);
  }
  if (lcsc) parts.push(lcsc);
  if (parts.length === 0 && mpn) parts.push(mpn);
  return parts.join(' · ');
}

export async function loadBomShoppingItems(
  bomCsvPath: string = DEFAULT_BOM_CSV_PATH,
): Promise<Omit<ShoppingItem, 'link'>[]> {
  let raw: string;
  try {
    raw = await fs.readFile(bomCsvPath, 'utf8');
  } catch {
    return [];
  }

  const rows = parseCsv(raw);
  if (rows.length < 2) return [];

  const header = rows[0].map((h) => h.trim().toLowerCase());
  const col = (name: string) => header.indexOf(name.toLowerCase());
  const idxRef = col('designator');
  const idxQty = col('qty');
  const idxValue = col('value');
  const idxFootprint = col('footprint');
  const idxDesc = col('description');
  const idxMpn = col('example_mpn');
  const idxLcsc = col('lcsc_ref');

  interface GroupAccum {
    partKey: string;
    refs: string[];
    qty: number;
    values: string[];
    footprint: string;
    descriptions: string[];
    mpn: string;
    lcsc: string;
  }

  const groups = new Map<string, GroupAccum>();
  for (const r of rows.slice(1)) {
    const ref = idxRef >= 0 ? (r[idxRef] ?? '').trim() : '';
    if (!ref) continue;
    const qty = Math.max(1, Number.parseInt(idxQty >= 0 ? (r[idxQty] ?? '1') : '1', 10) || 1);
    const value = idxValue >= 0 ? (r[idxValue] ?? '').trim() : '';
    const footprint = idxFootprint >= 0 ? (r[idxFootprint] ?? '').trim() : '';
    const description = idxDesc >= 0 ? (r[idxDesc] ?? '').trim() : '';
    const mpn = idxMpn >= 0 ? (r[idxMpn] ?? '').trim() : '';
    const lcsc = (idxLcsc >= 0 ? (r[idxLcsc] ?? '').trim() : '').toUpperCase();

    const groupId = lcsc || `${value.toLowerCase()}|${shortFootprint(footprint).toLowerCase()}|${mpn.toLowerCase()}`;
    const existing = groups.get(groupId);
    if (existing) {
      if (!existing.refs.includes(ref)) existing.refs.push(ref);
      existing.qty += qty;
      if (value && !existing.values.includes(value)) existing.values.push(value);
      if (description && !existing.descriptions.includes(description)) {
        existing.descriptions.push(description);
      }
      if (!existing.mpn && mpn) existing.mpn = mpn;
    } else {
      groups.set(groupId, {
        partKey: lcsc ? `bom:${lcsc}` : `bom:${ref.toLowerCase()}`,
        refs: [ref],
        qty,
        values: value ? [value] : [],
        footprint,
        descriptions: description ? [description] : [],
        mpn,
        lcsc,
      });
    }
  }

  const items: Omit<ShoppingItem, 'link'>[] = [];
  for (const g of groups.values()) {
    const name = cleanBomDisplayName(g.refs, g.values, g.footprint, g.mpn);
    const spec = buildBomSpec(g.refs, g.values, g.footprint, g.lcsc, g.mpn);
    const amazonQ = [g.mpn || g.values[0] || name, shortFootprint(g.footprint)]
      .filter(Boolean)
      .join(' ')
      .replace(/Generic\s+/i, '');
    const lcscQ = g.lcsc || g.mpn || g.values[0] || name;

    items.push({
      partKey: g.partKey,
      category: 'pcb_bom',
      name,
      qty: g.qty,
      spec,
      refs: g.refs,
      value: g.values.join(' / '),
      footprint: shortFootprint(g.footprint),
      lcsc: g.lcsc || undefined,
      mpn: g.mpn || undefined,
      description: g.descriptions.join(' '),
      searchUrls: {
        amazon: amazonSearchUrl(amazonQ),
        lcsc: lcscSearchUrl(lcscQ),
      },
    });
  }

  return items;
}

function buildHardwareSpec(part: AssemblyPart): string {
  const text = `${part.label} ${part.notes ?? ''} ${part.material ?? ''}`.toLowerCase();
  if (text.includes('oled') || text.includes('ssd1306')) {
    return 'SSD1306 128×64 · I2C 4-pin · 3.3V';
  }
  if (text.includes('insert') && text.includes('m3')) {
    const sizeMatch = (part.notes ?? '').match(/M3\s*[x×]\s*[\d.]+\s*(?:mm)?/i);
    return `${sizeMatch ? sizeMatch[0].replace(/\s+/g, '') : 'M3×5.7mm'} · Knurled Brass`;
  }
  if (part.material && part.notes) {
    const trimmed = part.notes.length > 48 ? `${part.notes.slice(0, 47).trim()}…` : part.notes;
    return `${part.material} · ${trimmed}`;
  }
  return part.material || part.notes || part.role;
}

function buildHardwareItems(activeRevision?: DesignRevision | null): Omit<ShoppingItem, 'link'>[] {
  const items: Omit<ShoppingItem, 'link'>[] = [];
  const seenKeys = new Set<string>();

  for (const part of activeRevision?.parts ?? []) {
    if (part.printable) continue;
    if (part.role === 'reference') continue;
    if (isCustomCarrierPcbPart(part)) continue;

    const partKey = `hw:${part.id}`;
    if (seenKeys.has(partKey)) continue;
    seenKeys.add(partKey);

    const { qty, cleanName } = parseLeadingQty(part.label);
    const spec = buildHardwareSpec(part);
    const lower = `${part.id} ${part.label} ${part.notes ?? ''}`.toLowerCase();
    const amazonQ = lower.includes('oled')
      ? '0.96 inch I2C OLED SSD1306 128x64 4 pin'
      : lower.includes('insert') && lower.includes('m3')
        ? 'M3 heat set brass threaded inserts'
        : `${cleanName} ${part.material ?? ''}`.trim();
    const lcscQ = lower.includes('oled')
      ? 'SSD1306 0.96 OLED I2C'
      : cleanName;

    items.push({
      partKey,
      category: 'hardware',
      name: cleanName,
      qty,
      spec,
      description: part.notes,
      searchUrls: {
        amazon: amazonSearchUrl(amazonQ),
        lcsc: lcscSearchUrl(lcscQ),
      },
    });
  }

  // Append standard fastener / header / filament items
  for (const std of STANDARD_HARDWARE_ITEMS) {
    if (seenKeys.has(std.partKey)) continue;
    seenKeys.add(std.partKey);
    items.push({
      partKey: std.partKey,
      category: 'hardware',
      name: std.name,
      qty: std.qty,
      spec: std.spec,
      description: std.description,
      searchUrls: {
        amazon: amazonSearchUrl(std.amazonQuery),
        lcsc: lcscSearchUrl(std.lcscQuery),
      },
    });
  }

  return items;
}

export async function loadShoppingLinks(
  linksPath: string = DEFAULT_SHOPPING_LINKS_PATH,
): Promise<ShoppingLinksStore> {
  try {
    const raw = await fs.readFile(linksPath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed as ShoppingLinksStore;
  } catch {
    return {};
  }
}

export async function saveShoppingLinks(
  links: ShoppingLinksStore,
  linksPath: string = DEFAULT_SHOPPING_LINKS_PATH,
): Promise<void> {
  await fs.mkdir(path.dirname(linksPath), { recursive: true });
  const tmpPath = `${linksPath}.tmp-${process.pid}-${Date.now()}`;
  await fs.writeFile(tmpPath, JSON.stringify(links, null, 2) + '\n', 'utf8');
  await fs.rename(tmpPath, linksPath);
}

export function identifyVendor(rawUrl: string): string {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase().replace(/^www\./, '');
    if (/(^|\.)amazon\./.test(host) || host === 'amzn.to' || host === 'a.co') return 'Amazon';
    if (/(^|\.)lcsc\.com$/.test(host) || /(^|\.)jlcpcb\.com$/.test(host)) return 'LCSC';
    if (/(^|\.)digikey\./.test(host)) return 'DigiKey';
    if (/(^|\.)mouser\./.test(host)) return 'Mouser';
    if (/(^|\.)aliexpress\./.test(host)) return 'AliExpress';
    if (/(^|\.)adafruit\.com$/.test(host)) return 'Adafruit';
    if (/(^|\.)mcmaster\.com$/.test(host)) return 'McMaster-Carr';
    return host || 'Link';
  } catch {
    return 'Invalid URL';
  }
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&times;/gi, '×')
    .replace(/&mu;|&#181;/gi, 'u')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    })
    .replace(/\s+/g, ' ')
    .trim();
}

async function fetchPageTitle(url: string): Promise<string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), VERIFY_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: 'GET',
      redirect: 'follow',
      signal: controller.signal,
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
      },
    });
    if (!res.ok) return null;
    const contentType = res.headers.get('content-type') || '';
    if (contentType && !/html|xml|text/i.test(contentType)) return null;

    const reader = res.body?.getReader();
    let html = '';
    if (reader) {
      const decoder = new TextDecoder('utf-8');
      let totalBytes = 0;
      while (totalBytes < MAX_TITLE_BYTES) {
        const { done, value } = await reader.read();
        if (done) break;
        totalBytes += value.byteLength;
        html += decoder.decode(value, { stream: true });
        if (/<\/title>/i.test(html)) break;
      }
      void reader.cancel().catch(() => {});
    } else {
      html = (await res.text()).slice(0, MAX_TITLE_BYTES);
    }

    const match = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    if (!match) return null;
    const title = decodeHtmlEntities(match[1]);
    if (!title) return null;
    // Filter out obvious bot/captcha/block page titles
    if (/^(robot check|just a moment|access denied|attention required|sorry!|captcha)/i.test(title)) {
      return null;
    }
    return title.slice(0, 180);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function normalizeForMatch(text: string): string {
  let decoded = text;
  try {
    decoded = decodeURIComponent(text);
  } catch {
    // keep raw text
  }
  return decoded
    .toLowerCase()
    .replace(/µ/g, 'u')
    .replace(/ω/g, 'ohm')
    .replace(/[×]/g, 'x')
    .replace(/[_/\\|+]+/g, ' ')
    .replace(/\s+/g, ' ');
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function containsToken(haystack: string, token: string): boolean {
  const t = token.toLowerCase().trim();
  if (!t) return false;
  const re = new RegExp(`(?:^|[^a-z0-9])${escapeRe(t)}(?:$|[^a-z0-9])`, 'i');
  return re.test(haystack);
}

function confirmSpecHint(part: Omit<ShoppingItem, 'link'>): string {
  if (part.lcsc) return `${part.value || part.name} (${part.lcsc})`;
  if (part.partKey === 'hw:m3_inserts') return 'M3×4–5.7mm';
  if (part.partKey === 'hw:m3_screws') return 'M3×6mm/8mm';
  if (part.partKey === 'hw:oled_module') return '0.96" SSD1306 I2C';
  if (part.partKey === 'hw:female_header_4p') return '4-pin 2.54mm';
  if (part.partKey === 'hw:pla_filament') return '1.75mm PLA';
  return part.spec || part.name;
}

function buildPositiveSpecTokens(part: Omit<ShoppingItem, 'link'>): Array<{ label: string; token: string; strong?: boolean }> {
  const tokens: Array<{ label: string; token: string; strong?: boolean }> = [];
  const seen = new Set<string>();
  const add = (label: string, token: string, strong = false) => {
    const key = token.toLowerCase().trim();
    if (!key || key.length < 2 || seen.has(key)) return;
    seen.add(key);
    tokens.push({ label, token: key, strong });
  };

  if (part.lcsc) {
    add(`LCSC ${part.lcsc}`, part.lcsc, true);
  }
  if (part.mpn) {
    const mpnParts = part.mpn.split(/\s*\/\s*|\s+/).filter((p) => p.length >= 4);
    for (const mp of mpnParts) {
      if (/^(generic|espressif|yageo|samsung|uni-royal|stmicro|everlight|ams|gct|c&k|\(5\.2mm|riser\))$/i.test(mp)) {
        continue;
      }
      add(mp, mp, true);
    }
  }
  if (part.name.includes('ESP32-S3-WROOM-1')) {
    add('ESP32-S3-WROOM-1', 'esp32-s3-wroom-1', true);
    add('N16R8', 'n16r8', true);
    add('ESP32-S3', 'esp32-s3', true);
  }
  if (part.value) {
    const valClean = part.value.toLowerCase();
    const ohmMatch = valClean.match(/\b(\d+(?:\.\d+)?)\s*k\b/);
    if (ohmMatch) {
      add(`${ohmMatch[1]}k`, `${ohmMatch[1]}k`, false);
    }
    const capMatch = valClean.match(/\b(\d+(?:\.\d+)?)\s*(uf|nf|pf)\b/);
    if (capMatch) {
      add(`${capMatch[1]}${capMatch[2]}`, `${capMatch[1]}${capMatch[2]}`, false);
    }
    if (valClean.includes('3.3')) add('3.3V', '3.3', false);
    if (valClean.includes('green')) add('green', 'green', false);
    if (valClean.includes('led')) add('LED', 'led', false);
    if (valClean.includes('ams1117')) add('AMS1117', 'ams1117', true);
    if (valClean.includes('usblc6')) add('USBLC6', 'usblc6', true);
    if (valClean.includes('usb4105')) add('USB4105', 'usb4105', true);
  }
  if (part.footprint) {
    const fp = part.footprint.toLowerCase();
    if (/^(0402|0603|0805|1206)$/.test(fp)) add(fp, fp, false);
    if (fp.includes('sot-223')) add('SOT-223', 'sot-223', false);
    if (fp.includes('sot-23-6')) add('SOT-23-6', 'sot-23-6', false);
    if (fp.includes('tl3342')) add('TL3342', 'tl3342', true);
  }

  const lowerAll = `${part.partKey} ${part.name} ${part.spec}`.toLowerCase();
  if (lowerAll.includes('oled')) {
    add('OLED', 'oled', true);
    add('SSD1306', 'ssd1306', true);
    add('128x64', '128x64', false);
    add('0.96', '0.96', false);
  }
  if (lowerAll.includes('insert')) {
    add('M3', 'm3', false);
    add('insert', 'insert', true);
    add('brass', 'brass', false);
    add('heat-set', 'heat set', true);
    add('heat-set', 'heat-set', true);
  }
  if (lowerAll.includes('screw')) {
    add('M3', 'm3', false);
    add('screw', 'screw', true);
    add('socket', 'socket', false);
  }
  if (lowerAll.includes('header')) {
    add('2.54mm', '2.54', false);
    add('female header', 'female', false);
    add('header', 'header', true);
    add('4-pin', '4 pin', false);
    add('4-pin', '4p', false);
    add('1x4', '1x4', false);
  }
  if (lowerAll.includes('filament') || lowerAll.includes('pla')) {
    add('PLA', 'pla', true);
    add('1.75mm', '1.75', false);
    add('filament', 'filament', true);
  }
  if (lowerAll.includes('tactile') || lowerAll.includes('switch')) {
    add('tactile', 'tactile', false);
    add('switch', 'switch', false);
  }
  if (lowerAll.includes('usb')) {
    add('USB-C', 'usb-c', false);
    add('Type-C', 'type-c', false);
    add('16-pin', '16p', false);
  }

  return tokens;
}

function detectMismatch(
  part: Omit<ShoppingItem, 'link'>,
  haystack: string,
  vendor: string,
): string | null {
  const isKitOrAssortment = /\b(kit|assortment|sample\s*book|bundle|pack\s*of.*values)\b/i.test(haystack);

  // 1. Different LCSC code on an LCSC URL (or explicit C-code mismatch)
  if (part.lcsc) {
    const expected = part.lcsc.toUpperCase();
    const lcscMatches: string[] = haystack.toUpperCase().match(/\bC\d{4,8}\b/g) ?? [];
    if (
      (vendor === 'LCSC' || lcscMatches.length > 0) &&
      lcscMatches.length > 0 &&
      !lcscMatches.includes(expected)
    ) {
      return `Check: link references LCSC ${lcscMatches[0]} but BOM specifies ${expected}`;
    }
  }

  // 2. Imperial SMD footprint conflict (e.g. URL mentions 0805 but BOM specifies 0603)
  if (part.footprint && /^(0402|0603|0805|1206)$/.test(part.footprint)) {
    const expected = part.footprint;
    const foundSizes = ['0201', '0402', '0603', '0805', '1206', '1210'].filter((sz) =>
      containsToken(haystack, sz),
    );
    if (foundSizes.length > 0 && !foundSizes.includes(expected)) {
      return `Check: link mentions ${foundSizes[0]} but BOM specifies ${expected}`;
    }
  }

  // 3. ESP32 variant / flash-PSRAM conflict
  if (/esp32-s3/i.test(part.name)) {
    const wrongEsp = ['esp32-c3', 'esp32-c6', 'esp32-s2', 'esp32-h2', 'esp32-wroom-32'].find((v) =>
      containsToken(haystack, v),
    );
    if (wrongEsp && !containsToken(haystack, 'esp32-s3')) {
      return `Check: link mentions ${wrongEsp.toUpperCase()} but BOM specifies ESP32-S3`;
    }
    const wrongMem = ['n8r8', 'n8r2', 'n4r2', 'n4r8', 'n16r2', 'n16'].find(
      (m) => containsToken(haystack, m) && !containsToken(haystack, 'n16r8'),
    );
    if (wrongMem && wrongMem !== 'n16') {
      return `Check: link mentions ${wrongMem.toUpperCase()} but BOM specifies N16R8`;
    }
  }

  // 4. AMS1117 voltage conflict
  if (/ams1117-3\.3/i.test(`${part.name} ${part.value ?? ''}`)) {
    const wrongV = ['1.2', '1.5', '1.8', '2.5', '2.85', '5.0'].find((v) =>
      new RegExp(`ams1117[\\s-]*${escapeRe(v)}`, 'i').test(haystack),
    );
    if (wrongV && !/3\.3|3v3/i.test(haystack)) {
      return `Check: link mentions AMS1117-${wrongV}V but BOM specifies 3.3V`;
    }
  }

  // 5. Fastener thread size conflict (M3 vs M2/M2.5/M4/M5/M6)
  if (part.partKey === 'hw:m3_inserts' || part.partKey === 'hw:m3_screws') {
    const wrongThread = ['m2.5', 'm2', 'm4', 'm5', 'm6', 'm8'].find((t) =>
      containsToken(haystack, t),
    );
    if (wrongThread && !containsToken(haystack, 'm3')) {
      return `Check: link mentions ${wrongThread.toUpperCase()} but assembly requires M3`;
    }
  }

  // 6. OLED display size / controller conflict
  if (part.partKey === 'hw:oled_module' || /oled/i.test(part.name)) {
    const wrongSize = ['0.91', '1.3', '1.54', '2.42'].find((s) =>
      new RegExp(`\\b${escapeRe(s)}\\s*(?:in|inch|"|'')?\\b`, 'i').test(haystack),
    );
    if (wrongSize && !containsToken(haystack, '0.96')) {
      return `Check: link mentions ${wrongSize}" display but enclosure fits 0.96"`;
    }
    if (containsToken(haystack, 'sh1106') && !containsToken(haystack, 'ssd1306')) {
      return 'Check: link mentions SH1106 but project uses SSD1306';
    }
  }

  // 7. Resistor value conflict (skip kits/sample books)
  if (!isKitOrAssortment && part.refs?.every((r) => /^R\d+$/i.test(r)) && part.value) {
    const expectedMatch = part.value.toLowerCase().match(/(\d+(?:\.\d+)?)\s*k/);
    if (expectedMatch) {
      const expNum = expectedMatch[1];
      const expToken = `${expNum}k`;
      const hasExpected =
        containsToken(haystack, expToken) ||
        containsToken(haystack, `${expNum}kohm`) ||
        containsToken(haystack, `${expNum}k ohm`);
      if (!hasExpected) {
        const foundOther = [...haystack.matchAll(/(?:^|[^a-z0-9.])(\d+(?:\.\d+)?)\s*k(?:ohm|\s*ohm)?(?=$|[^a-z0-9])/gi)]
          .map((m) => m[1])
          .filter((n) => n !== expNum && ['1', '2.2', '3.3', '4.7', '5.1', '10', '22', '47', '100'].includes(n));
        if (foundOther.length > 0) {
          return `Check: link mentions ${foundOther[0]}k but BOM specifies ${expNum}k`;
        }
      }
    }
  }

  // 8. Capacitor value conflict (skip kits/sample books)
  if (!isKitOrAssortment && part.refs?.every((r) => /^C\d+$/i.test(r)) && part.value) {
    const expectedMatch = part.value.toLowerCase().match(/(\d+(?:\.\d+)?)\s*(uf|nf|pf)/);
    if (expectedMatch) {
      const expVal = `${expectedMatch[1]}${expectedMatch[2]}`;
      const hasExpected = containsToken(haystack, expVal) || containsToken(haystack, `${expectedMatch[1]} ${expectedMatch[2]}`);
      if (!hasExpected) {
        const foundOther = [...haystack.matchAll(/(?:^|[^a-z0-9.])(\d+(?:\.\d+)?)\s*(uf|nf|pf)(?=$|[^a-z0-9])/gi)]
          .map((m) => `${m[1]}${m[2].toLowerCase()}`)
          .filter((v) => v !== expVal);
        if (foundOther.length > 0) {
          return `Check: link mentions ${foundOther[0]} but BOM specifies ${expVal}`;
        }
      }
    }
  }

  return null;
}

export async function verifyShoppingLink(
  part: Omit<ShoppingItem, 'link'>,
  rawUrl: string,
  options?: { fetchTitle?: boolean },
): Promise<SavedShoppingLink> {
  const trimmed = rawUrl.trim();
  const verifiedAt = new Date().toISOString();

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      url: trimmed,
      vendor: 'Invalid URL',
      verifiedAt,
      status: 'mismatch',
      reason: 'Invalid URL — must start with https:// or http://',
      pageTitle: null,
    };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      url: trimmed,
      vendor: 'Invalid URL',
      verifiedAt,
      status: 'mismatch',
      reason: 'Invalid URL protocol — use https:// or http://',
      pageTitle: null,
    };
  }

  const vendor = identifyVendor(parsed.toString());
  const shouldFetch = options?.fetchTitle !== false;
  const pageTitle = shouldFetch ? await fetchPageTitle(parsed.toString()) : null;

  const urlNorm = normalizeForMatch(`${parsed.hostname} ${parsed.pathname} ${parsed.search} ${parsed.hash}`);
  const titleNorm = pageTitle ? normalizeForMatch(pageTitle) : '';
  const haystack = `${urlNorm} ${titleNorm}`.trim();

  // Check for explicit spec mismatches first
  const mismatch = detectMismatch(part, haystack, vendor);
  if (mismatch) {
    return {
      url: parsed.toString(),
      vendor,
      verifiedAt,
      status: 'mismatch',
      reason: mismatch,
      pageTitle,
    };
  }

  // Match positive spec tokens
  const specTokens = buildPositiveSpecTokens(part);
  const matchedLabels: string[] = [];
  let hasStrongMatch = false;

  for (const st of specTokens) {
    if (containsToken(haystack, st.token) || (st.token.length >= 6 && haystack.includes(st.token))) {
      if (!matchedLabels.includes(st.label)) {
        matchedLabels.push(st.label);
      }
      if (st.strong) hasStrongMatch = true;
    }
  }

  if (hasStrongMatch || matchedLabels.length >= 2) {
    const shown = matchedLabels.slice(0, 3).join(' & ');
    return {
      url: parsed.toString(),
      vendor,
      verifiedAt,
      status: 'verified',
      reason: `Matches ${shown}`,
      pageTitle,
    };
  }

  return {
    url: parsed.toString(),
    vendor,
    verifiedAt,
    status: 'unverified',
    reason: `Valid ${vendor} link — confirm ${confirmSpecHint(part)} spec`,
    pageTitle,
  };
}

function summarizeItems(items: ShoppingItem[]): ShoppingSummary {
  let verified = 0;
  let mismatch = 0;
  let unverified = 0;
  let missing = 0;

  for (const item of items) {
    if (!item.link) {
      missing += 1;
    } else if (item.link.status === 'verified') {
      verified += 1;
    } else if (item.link.status === 'mismatch') {
      mismatch += 1;
    } else {
      unverified += 1;
    }
  }

  return {
    total: items.length,
    verified,
    mismatch,
    unverified,
    missing,
  };
}

export async function buildShoppingList(options?: {
  activeRevision?: DesignRevision | null;
  bomCsvPath?: string;
  linksPath?: string;
  includePcbBom?: boolean;
}): Promise<ShoppingListResponse> {
  const includePcbBom = options?.includePcbBom === true;
  const [bomItems, links] = await Promise.all([
    loadBomShoppingItems(options?.bomCsvPath),
    loadShoppingLinks(options?.linksPath),
  ]);
  const hwItems = buildHardwareItems(options?.activeRevision);
  const allBase = includePcbBom ? [...hwItems, ...bomItems] : [...hwItems];

  const items: ShoppingItem[] = allBase.map((base) => ({
    ...base,
    link: links[base.partKey] ?? null,
  }));

  return {
    items,
    summary: summarizeItems(items),
    pcbBomCount: bomItems.length,
  };
}

export async function setShoppingLink(
  partKey: string,
  url: string,
  options?: {
    activeRevision?: DesignRevision | null;
    bomCsvPath?: string;
    linksPath?: string;
    includePcbBom?: boolean;
  },
): Promise<ShoppingListResponse> {
  const list = await buildShoppingList(options);
  const item = list.items.find((it) => it.partKey === partKey);
  if (!item) {
    throw new Error(`Unknown shopping part key: ${partKey}`);
  }

  const links = await loadShoppingLinks(options?.linksPath);
  const trimmed = url.trim();
  if (!trimmed) {
    delete links[partKey];
  } else {
    links[partKey] = await verifyShoppingLink(item, trimmed);
  }
  await saveShoppingLinks(links, options?.linksPath);
  return buildShoppingList(options);
}

export async function verifyAllShoppingLinks(options?: {
  activeRevision?: DesignRevision | null;
  bomCsvPath?: string;
  linksPath?: string;
  includePcbBom?: boolean;
}): Promise<ShoppingListResponse> {
  const includePcbBom = options?.includePcbBom === true;
  const [bomItems, links] = await Promise.all([
    loadBomShoppingItems(options?.bomCsvPath),
    loadShoppingLinks(options?.linksPath),
  ]);
  const hwItems = buildHardwareItems(options?.activeRevision);
  const allBase = includePcbBom ? [...hwItems, ...bomItems] : [...hwItems];
  const byKey = new Map(allBase.map((it) => [it.partKey, it]));

  const entries = Object.entries(links);
  await Promise.all(
    entries.map(async ([key, saved]) => {
      const part = byKey.get(key);
      if (!part || !saved?.url) return;
      links[key] = await verifyShoppingLink(part, saved.url);
    }),
  );

  await saveShoppingLinks(links, options?.linksPath);
  const items: ShoppingItem[] = allBase.map((base) => ({
    ...base,
    link: links[base.partKey] ?? null,
  }));
  return {
    items,
    summary: summarizeItems(items),
    pcbBomCount: bomItems.length,
  };
}

interface ExtractedUrl {
  url: string;
  hint: string;
}

function cleanTrailingPunctuation(raw: string): string {
  return raw.replace(/[),.;:!?\]>'"`]+$/g, '');
}

export function extractUrlsWithHints(text: string): ExtractedUrl[] {
  const seen = new Map<string, string>();
  const lines = text.split(/\r?\n/);

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    // 1. Markdown links: [label](https://...)
    const mdRe = /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/gi;
    let mdMatch: RegExpExecArray | null;
    const mdUrlsInLine = new Set<string>();
    while ((mdMatch = mdRe.exec(trimmed)) !== null) {
      const label = mdMatch[1].trim();
      const url = cleanTrailingPunctuation(mdMatch[2]);
      mdUrlsInLine.add(url);
      const prev = seen.get(url) ?? '';
      const combined = `${prev} ${label}`.trim();
      seen.set(url, combined);
    }

    // 2. Plain URLs in line (with surrounding line text as hint)
    const plainRe = /https?:\/\/[^\s<>"')\]]+/gi;
    let plainMatch: RegExpExecArray | null;
    const urlHits: string[] = [];
    while ((plainMatch = plainRe.exec(trimmed)) !== null) {
      const url = cleanTrailingPunctuation(plainMatch[0]);
      if (!mdUrlsInLine.has(url)) {
        urlHits.push(url);
      }
    }

    if (urlHits.length === 1) {
      const url = urlHits[0];
      const hint = trimmed
        .replace(url, '')
        .replace(/^[-*•\d.)]+\s*/, '')
        .replace(/[:\-–—|]+$/, '')
        .trim();
      const prev = seen.get(url) ?? '';
      seen.set(url, `${prev} ${hint}`.trim());
    } else {
      for (const url of urlHits) {
        if (!seen.has(url)) seen.set(url, '');
      }
    }
  }

  return [...seen.entries()].map(([url, hint]) => ({ url, hint }));
}

function scoreUrlForPart(entry: ExtractedUrl, part: Omit<ShoppingItem, 'link'>): number {
  const urlNorm = normalizeForMatch(entry.url);
  const hintNorm = normalizeForMatch(entry.hint);
  const combined = `${hintNorm} ${urlNorm}`.trim();
  let score = 0;

  if (part.lcsc && containsToken(combined, part.lcsc)) score += 100;
  if (combined.includes(part.partKey.toLowerCase())) score += 90;

  // Refdes match (higher weight in hint to avoid accidental URL path collisions)
  for (const ref of part.refs ?? []) {
    if (containsToken(hintNorm, ref)) score += 65;
    else if (ref.length >= 2 && containsToken(urlNorm, ref)) score += 20;
  }

  // Exact MPN tokens
  if (part.mpn) {
    for (const mp of part.mpn.split(/\s*\/\s*|\s+/)) {
      if (mp.length < 4) continue;
      if (/^(generic|espressif|yageo|samsung|uni-royal|stmicro|everlight|ams|gct|c&k|riser)$/i.test(mp)) {
        continue;
      }
      if (containsToken(combined, mp) || combined.includes(mp.toLowerCase())) {
        score += 55;
      }
    }
  }

  // Spec / keyword overlap
  const tokens = buildPositiveSpecTokens(part);
  for (const st of tokens) {
    if (st.token === part.lcsc?.toLowerCase()) continue;
    if (containsToken(combined, st.token) || (st.token.length >= 6 && combined.includes(st.token))) {
      score += st.strong ? 26 : 12;
    }
  }

  // Slight tie-breaker for part name words
  const nameWords = part.name
    .toLowerCase()
    .split(/[^a-z0-9.]+/)
    .filter((w) => w.length >= 3 && !['smd', 'pin', 'for', 'and', 'head', 'the'].includes(w));
  for (const w of nameWords) {
    if (containsToken(combined, w)) score += 6;
  }

  // Penalize clear value mismatches so 4.7k doesn't steal 5.1k's slot
  const mismatch = detectMismatch(part, combined, identifyVendor(entry.url));
  if (mismatch && !part.lcsc) score -= 25;
  else if (mismatch && (!part.lcsc || !containsToken(combined, part.lcsc))) score -= 25;

  return score;
}

export async function importBulkLinks(
  bulkText: string,
  options?: {
    activeRevision?: DesignRevision | null;
    bomCsvPath?: string;
    linksPath?: string;
    includePcbBom?: boolean;
  },
): Promise<BulkImportResponse> {
  const includePcbBom = options?.includePcbBom === true;
  const extracted = extractUrlsWithHints(bulkText);
  const [bomItems, links] = await Promise.all([
    loadBomShoppingItems(options?.bomCsvPath),
    loadShoppingLinks(options?.linksPath),
  ]);
  const hwItems = buildHardwareItems(options?.activeRevision);
  const allBase = includePcbBom ? [...hwItems, ...bomItems] : [...hwItems];

  const bestByPart = new Map<string, { entry: ExtractedUrl; part: Omit<ShoppingItem, 'link'>; score: number }>();
  const unmatchedUrls: string[] = [];

  for (const entry of extracted) {
    let bestPart: Omit<ShoppingItem, 'link'> | null = null;
    let bestScore = 0;

    for (const part of allBase) {
      const s = scoreUrlForPart(entry, part);
      if (s > bestScore) {
        bestScore = s;
        bestPart = part;
      }
    }

    if (bestPart && bestScore >= 12) {
      const existing = bestByPart.get(bestPart.partKey);
      if (!existing || bestScore > existing.score) {
        if (existing) unmatchedUrls.push(existing.entry.url);
        bestByPart.set(bestPart.partKey, { entry, part: bestPart, score: bestScore });
      } else {
        unmatchedUrls.push(entry.url);
      }
    } else {
      unmatchedUrls.push(entry.url);
    }
  }

  const assignments: BulkAssignment[] = [];
  await Promise.all(
    [...bestByPart.values()].map(async ({ entry, part, score }) => {
      const verified = await verifyShoppingLink(part, entry.url);
      links[part.partKey] = verified;
      assignments.push({
        url: verified.url,
        partKey: part.partKey,
        partName: part.name,
        score,
        status: verified.status,
        reason: verified.reason,
      });
    }),
  );

  if (assignments.length > 0) {
    await saveShoppingLinks(links, options?.linksPath);
  }

  const items: ShoppingItem[] = allBase.map((base) => ({
    ...base,
    link: links[base.partKey] ?? null,
  }));

  return {
    items,
    summary: summarizeItems(items),
    pcbBomCount: bomItems.length,
    imported: {
      totalUrls: extracted.length,
      matched: assignments.length,
      unmatched: unmatchedUrls.length,
      assignments,
      unmatchedUrls,
    },
  };
}
