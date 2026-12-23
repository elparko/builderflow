import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export interface Bbox3dMm {
  xMin: number;
  xMax: number;
  yMin: number;
  yMax: number;
  zMin: number;
  zMax: number;
}

export interface PcbComponentDimension {
  ref: string;
  name: string;
  value: string;
  footprint: string;
  lcsc: string;
  widthMm: number;
  heightMm: number;
  zHeightMm: number | null;
  topZMm: number | null;
  bbox3dMm: Bbox3dMm | null;
  keepoutNote: string | null;
}

export interface PcbDimensionsPayload {
  source: string;
  board: Record<string, unknown>;
  components: PcbComponentDimension[];
}

export interface LcscLookupResult {
  ok: boolean;
  lcsc: string;
  title: string | null;
  package: string | null;
  dimensionsMm: {
    lengthMm: number | null;
    widthMm: number | null;
    heightMm: number | null;
    label: string | null;
    source: 'easyeda-3d' | 'easyeda-2d' | null;
  } | null;
  lcscUrl: string;
  amazonUrl: string;
  error?: string;
}

const PCB_DIMENSIONS_CANDIDATES = [
  process.env.BUILDERFLOW_PCB_DIR
    ? path.join(process.env.BUILDERFLOW_PCB_DIR, 'component_dimensions.json')
    : null,
  path.resolve(__dirname, '../../web/public/pcb-layout.json'),
  path.resolve(__dirname, '../../web/dist/pcb-layout.json'),
].filter((p): p is string => Boolean(p));

const LCSC_CODE_RE = /^C\d+$/i;
const EASYEDA_UNIT_TO_MM = 0.254; // 1 EasyEDA canvas unit = 10 mil = 0.254 mm

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function asFiniteNumber(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function normalizeBbox3d(raw: unknown): Bbox3dMm | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const xMin = asFiniteNumber(o.xMin);
  const xMax = asFiniteNumber(o.xMax);
  const yMin = asFiniteNumber(o.yMin);
  const yMax = asFiniteNumber(o.yMax);
  const zMin = asFiniteNumber(o.zMin);
  const zMax = asFiniteNumber(o.zMax);
  if (
    xMin === null ||
    xMax === null ||
    yMin === null ||
    yMax === null ||
    zMin === null ||
    zMax === null
  ) {
    return null;
  }
  return { xMin, xMax, yMin, yMax, zMin, zMax };
}

function computeBbox3d(
  comp: Record<string, unknown>,
  widthMm: number,
  heightMm: number,
  zHeightMm: number | null,
  boardThicknessMm: number,
): Bbox3dMm | null {
  const x = asFiniteNumber(comp.x);
  const y = asFiniteNumber(comp.y);
  if (x === null || y === null || zHeightMm === null) return null;

  const rotDeg = asFiniteNumber(comp.rotationDeg) ?? 0;
  const rad = (rotDeg * Math.PI) / 180;
  const cos = Math.abs(Math.cos(rad));
  const sin = Math.abs(Math.sin(rad));
  const effW = widthMm * cos + heightMm * sin;
  const effH = widthMm * sin + heightMm * cos;

  const isBottom = String(comp.layer ?? 'F.Cu') === 'B.Cu';
  const zMin = isBottom ? round2(-zHeightMm) : round2(boardThicknessMm);
  const zMax = isBottom ? 0 : round2(boardThicknessMm + zHeightMm);

  return {
    xMin: round2(x - effW / 2),
    xMax: round2(x + effW / 2),
    yMin: round2(y - effH / 2),
    yMax: round2(y + effH / 2),
    zMin,
    zMax,
  };
}

export async function loadPcbDimensions(): Promise<PcbDimensionsPayload> {
  let rawJson: Record<string, unknown> | null = null;
  let sourcePath = '';

  for (const candidate of PCB_DIMENSIONS_CANDIDATES) {
    try {
      const content = await fs.readFile(candidate, 'utf8');
      rawJson = JSON.parse(content) as Record<string, unknown>;
      sourcePath = candidate;
      break;
    } catch {
      // try next fallback
    }
  }

  if (!rawJson) {
    throw new Error('No PCB layout or component dimensions JSON found.');
  }

  const boardObj =
    rawJson.board && typeof rawJson.board === 'object'
      ? (rawJson.board as Record<string, unknown>)
      : {};
  const boardThicknessMm =
    asFiniteNumber(boardObj.thicknessMm) ??
    asFiniteNumber(rawJson.boardThicknessMm) ??
    1.6;

  const rawComponents = Array.isArray(rawJson.components)
    ? rawJson.components
    : [];

  const components: PcbComponentDimension[] = rawComponents.map((entry) => {
    const c = (entry && typeof entry === 'object' ? entry : {}) as Record<string, unknown>;
    const dims3d =
      c.dimensions3dMm && typeof c.dimensions3dMm === 'object'
        ? (c.dimensions3dMm as Record<string, unknown>)
        : null;
    const dims =
      c.dimensionsMm && typeof c.dimensionsMm === 'object'
        ? (c.dimensionsMm as Record<string, unknown>)
        : null;

    const existingBbox = normalizeBbox3d(c.bbox3dMm ?? c.bbox3d);

    const widthMm =
      asFiniteNumber(c.widthMm) ??
      asFiniteNumber(dims3d?.lengthMm) ??
      asFiniteNumber(dims?.lengthMm) ??
      asFiniteNumber(dims?.widthMm) ??
      (existingBbox ? round2(existingBbox.xMax - existingBbox.xMin) : 0);
    const heightMm =
      asFiniteNumber(c.heightMm) ??
      asFiniteNumber(dims3d?.widthMm) ??
      asFiniteNumber(dims?.widthMm) ??
      asFiniteNumber(dims?.heightMm) ??
      (existingBbox ? round2(existingBbox.yMax - existingBbox.yMin) : 0);
    const zHeightMm =
      asFiniteNumber(c.zHeightMm) ??
      asFiniteNumber(dims3d?.heightMm) ??
      asFiniteNumber(c.heightZMm) ??
      asFiniteNumber(c.zMm) ??
      asFiniteNumber(dims?.zHeightMm) ??
      asFiniteNumber(dims?.zMm) ??
      null;

    const bbox3dMm =
      existingBbox ??
      computeBbox3d(c, widthMm, heightMm, zHeightMm, boardThicknessMm);

    const topZMm =
      asFiniteNumber(c.topZMm) ??
      asFiniteNumber(c.zMaxMm) ??
      (bbox3dMm ? round2(bbox3dMm.zMax) : zHeightMm !== null ? round2(boardThicknessMm + zHeightMm) : null);

    const keepoutRaw = c.keepoutNote ?? c.keepout;
    const keepoutNote =
      typeof keepoutRaw === 'string' && keepoutRaw.trim().length > 0
        ? keepoutRaw.trim()
        : null;

    return {
      ref: String(c.ref ?? ''),
      name: String(c.name ?? ''),
      value: String(c.value ?? ''),
      footprint: String(c.footprint ?? ''),
      lcsc: String(c.lcsc ?? ''),
      widthMm: round2(widthMm),
      heightMm: round2(heightMm),
      zHeightMm: zHeightMm !== null ? round2(zHeightMm) : null,
      topZMm: topZMm !== null ? round2(topZMm) : null,
      bbox3dMm,
      keepoutNote,
    };
  });

  return {
    source: sourcePath,
    board: boardObj,
    components,
  };
}

export function isValidLcscCode(code: string): boolean {
  return LCSC_CODE_RE.test(code.trim());
}

function parseObjDimensions(objText: string): { lengthMm: number; widthMm: number; heightMm: number } | null {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  let count = 0;

  const lines = objText.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.startsWith('v ')) continue;
    const parts = line.trim().split(/\s+/);
    if (parts.length < 4) continue;
    const x = Number.parseFloat(parts[1]);
    const y = Number.parseFloat(parts[2]);
    const z = Number.parseFloat(parts[3]);
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
    count += 1;
  }

  if (count === 0) return null;
  const dx = maxX - minX;
  const dy = maxY - minY;
  const dz = maxZ - minZ;
  if (!Number.isFinite(dx) || !Number.isFinite(dy) || !Number.isFinite(dz)) return null;

  const lengthMm = round2(Math.max(dx, dy));
  const widthMm = round2(Math.min(dx, dy));
  const heightMm = round2(dz);
  if (lengthMm <= 0 && widthMm <= 0 && heightMm <= 0) return null;
  return { lengthMm, widthMm, heightMm };
}

function formatDimsLabel(lengthMm: number | null, widthMm: number | null, heightMm: number | null): string | null {
  if (lengthMm === null || widthMm === null) return null;
  if (heightMm !== null) {
    return `${lengthMm} × ${widthMm} × ${heightMm} mm`;
  }
  return `${lengthMm} × ${widthMm} mm`;
}

export async function lookupLcscPart(rawCode: string): Promise<LcscLookupResult> {
  const code = rawCode.trim().toUpperCase();
  const lcscUrl = `https://www.lcsc.com/search?q=${encodeURIComponent(code)}`;
  const fallbackAmazonUrl = `https://www.amazon.com/s?k=${encodeURIComponent(code)}`;

  if (!isValidLcscCode(code)) {
    return {
      ok: false,
      lcsc: code,
      title: null,
      package: null,
      dimensionsMm: null,
      lcscUrl,
      amazonUrl: fallbackAmazonUrl,
      error: `Invalid LCSC part code "${rawCode}". Expected format like C2913202.`,
    };
  }

  const deadline = Date.now() + 5000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);

  try {
    const res = await fetch(`https://easyeda.com/api/products/${encodeURIComponent(code)}/components`, {
      signal: controller.signal,
      headers: {
        Accept: 'application/json',
        'User-Agent': 'BuilderFlow/0.1',
      },
    });

    if (!res.ok) {
      return {
        ok: false,
        lcsc: code,
        title: null,
        package: null,
        dimensionsMm: null,
        lcscUrl,
        amazonUrl: fallbackAmazonUrl,
        error: `EasyEDA API returned HTTP ${res.status}`,
      };
    }

    const payload = (await res.json()) as {
      success?: boolean;
      result?: {
        title?: string;
        lcsc?: { number?: string };
        dataStr?: {
          head?: {
            c_para?: Record<string, string>;
          };
        };
        packageDetail?: {
          title?: string;
          dataStr?: {
            BBox?: { width?: number; height?: number };
            shape?: unknown[];
          };
        };
      };
    };

    const result = payload?.result;
    if (!payload?.success || !result) {
      return {
        ok: false,
        lcsc: code,
        title: null,
        package: null,
        dimensionsMm: null,
        lcscUrl,
        amazonUrl: fallbackAmazonUrl,
        error: `Part ${code} not found in EasyEDA/LCSC library`,
      };
    }

    const cPara = result.dataStr?.head?.c_para ?? {};
    const title = (result.title || cPara.name || cPara['Manufacturer Part'] || code).trim();
    const pkg = (cPara.package || result.packageDetail?.title || '').trim() || null;
    const mpn = (cPara['Manufacturer Part'] || title || code).trim();
    const amazonUrl = `https://www.amazon.com/s?k=${encodeURIComponent(mpn)}`;
    const resolvedCode = (result.lcsc?.number || code).toUpperCase();
    const resolvedLcscUrl = `https://www.lcsc.com/search?q=${encodeURIComponent(resolvedCode)}`;

    let modelUuid: string | null = null;
    let dim2d: { lengthMm: number; widthMm: number } | null = null;

    const shapes = result.packageDetail?.dataStr?.shape;
    if (Array.isArray(shapes)) {
      for (const s of shapes) {
        if (typeof s !== 'string' || !s.startsWith('SVGNODE~')) continue;
        try {
          const parsed = JSON.parse(s.slice('SVGNODE~'.length)) as {
            attrs?: { uuid?: string; c_width?: string | number; c_height?: string | number };
          };
          const attrs = parsed?.attrs;
          if (attrs?.uuid && typeof attrs.uuid === 'string') {
            modelUuid = attrs.uuid;
          }
          const cw = Number(attrs?.c_width);
          const ch = Number(attrs?.c_height);
          if (Number.isFinite(cw) && Number.isFinite(ch) && cw > 0 && ch > 0) {
            const wMm = round2(cw * EASYEDA_UNIT_TO_MM);
            const hMm = round2(ch * EASYEDA_UNIT_TO_MM);
            dim2d = {
              lengthMm: Math.max(wMm, hMm),
              widthMm: Math.min(wMm, hMm),
            };
          }
          break;
        } catch {
          // ignore malformed SVGNODE
        }
      }
    }

    if (!dim2d) {
      const bbox = result.packageDetail?.dataStr?.BBox;
      if (bbox && typeof bbox.width === 'number' && typeof bbox.height === 'number' && bbox.width > 0 && bbox.height > 0) {
        const wMm = round2(bbox.width * EASYEDA_UNIT_TO_MM);
        const hMm = round2(bbox.height * EASYEDA_UNIT_TO_MM);
        dim2d = {
          lengthMm: Math.max(wMm, hMm),
          widthMm: Math.min(wMm, hMm),
        };
      }
    }

    let dimensionsMm: LcscLookupResult['dimensionsMm'] = null;
    if (modelUuid && deadline - Date.now() > 600) {
      try {
        const objRes = await fetch(`https://modules.easyeda.com/3dmodel/${encodeURIComponent(modelUuid)}`, {
          signal: controller.signal,
          headers: { 'User-Agent': 'BuilderFlow/0.1' },
        });
        if (objRes.ok) {
          const objText = await objRes.text();
          const parsed3d = parseObjDimensions(objText);
          if (parsed3d) {
            dimensionsMm = {
              ...parsed3d,
              label: formatDimsLabel(parsed3d.lengthMm, parsed3d.widthMm, parsed3d.heightMm),
              source: 'easyeda-3d',
            };
          }
        }
      } catch {
        // gracefully fall back to 2D footprint dimensions
      }
    }

    if (!dimensionsMm && dim2d) {
      dimensionsMm = {
        lengthMm: dim2d.lengthMm,
        widthMm: dim2d.widthMm,
        heightMm: null,
        label: formatDimsLabel(dim2d.lengthMm, dim2d.widthMm, null),
        source: 'easyeda-2d',
      };
    }

    return {
      ok: true,
      lcsc: resolvedCode,
      title,
      package: pkg,
      dimensionsMm,
      lcscUrl: resolvedLcscUrl,
      amazonUrl,
    };
  } catch (err) {
    const message =
      err instanceof Error && err.name === 'AbortError'
        ? 'EasyEDA API lookup timed out (5s)'
        : err instanceof Error
          ? err.message
          : String(err);
    return {
      ok: false,
      lcsc: code,
      title: null,
      package: null,
      dimensionsMm: null,
      lcscUrl,
      amazonUrl: fallbackAmazonUrl,
      error: message,
    };
  } finally {
    clearTimeout(timer);
  }
}
