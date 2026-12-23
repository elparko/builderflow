import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  loadSculta,
  type ScultaEngine,
  type ScultaInvariants,
  type ScultaLintReport,
  type ScultaObservation,
  type ScultaSession,
} from 'sculta-3d';
import {
  ELEGOO_CENTAURI_2_VOLUME,
  type AssemblyPart,
  type BoundingBox3D,
  type BuildVolumeMm,
  type EvalMode,
  type GeometryMetrics,
  type LintIssue,
  type PartContact,
  type PartMetadataOverride,
  type PartRole,
  type RevisionArtifactPaths,
  type ScultaArtifactKind,
} from '../types.js';
import { defaultColorForRole, humanizePartName, inferPartRole } from '../catalog/hardware.js';

export interface ScultaEvalInput {
  code: string;
  outputDir: string;
  buildVolumeMm?: BuildVolumeMm;
  partOverrides?: Record<string, PartMetadataOverride>;
  /** Optional binary assets (GLB/STL/OBJ from SolidCraft or KiCad) available to `load("name")` */
  assets?: Record<string, Uint8Array>;
  strict?: boolean;
  /**
   * Evaluation mode:
   * - `'fast'` (default): runs eval + lint + GLB in RAM, skips STEP / 4-view PNG / SVG / per-part STL+3MF
   *   and uses warm incremental sessions + content-addressed caching.
   * - `'full'`: full eager export of all formats and wall-thickness raycasts on every part.
   */
  mode?: EvalMode;
  /**
   * When true in `'fast'` mode, computes raycast wall thickness via `session.features(id)` for
   * printable parts (cached per part code hash; non-printable parts are always skipped).
   * Defaults to `false` in `'fast'` mode and `true` in `'full'` mode.
   */
  computeWallThickness?: boolean;
  /** Bypass evaluation caches (useful for benchmarking uncached performance). */
  bypassCache?: boolean;
}

export interface ScultaEvalOutput {
  parts: AssemblyPart[];
  metrics: GeometryMetrics;
  artifacts: RevisionArtifactPaths;
  /** Raw GLB bytes kept in RAM so ProjectStore / daemon can serve immediately with zero disk read. */
  glbBytes: Uint8Array;
  elapsedMs: number;
  cacheHit: boolean;
  incrementalHit: boolean;
  mode: EvalMode;
  rawText: string;
}

export interface MaterializeArtifactOptions {
  code: string;
  kind: ScultaArtifactKind;
  partId?: string;
  printableIds?: string[];
  outputPath: string;
  strict?: boolean;
  assets?: Record<string, Uint8Array>;
}

export interface PatchScultaPartResult {
  code: string;
  replaced: boolean;
}

// ---------------------------------------------------------------------------
// Warm Engine, Content-Addressed LRU Cache, Per-Part Feature Cache, & Session Pool
// ---------------------------------------------------------------------------

const MAX_EVAL_CACHE_ENTRIES = 64;
const MAX_PART_WALL_CACHE_ENTRIES = 256;
const MAX_WARM_SESSIONS = 4;

interface CachedEvalEntry {
  parts: AssemblyPart[];
  metrics: GeometryMetrics;
  glbBytes: Uint8Array;
  rawText: string;
  mode: EvalMode;
  lastOutputDir: string;
  artifacts: RevisionArtifactPaths;
}

interface ParsedStatement {
  kind: 'helper' | 'part';
  name: string;
  text: string;
  order: number;
  startLine: number;
  endLine: number;
  refs: Set<string>;
}

interface ParsedScultaScript {
  canIncremental: boolean;
  unit: string;
  helpers: Map<string, ParsedStatement>;
  parts: Map<string, ParsedStatement>;
  partEffectiveHashes: Map<string, string>;
}

interface WarmSessionEntry {
  key: string;
  strict: boolean;
  assetsHash: string;
  unit: string;
  session: ScultaSession;
  parsed: ParsedScultaScript;
  lastUsedAt: number;
}

let warmEnginePromise: Promise<ScultaEngine> | null = null;
const evalResultCache = new Map<string, CachedEvalEntry>();
const partWallCache = new Map<string, number | null>();
const warmSessionPool: WarmSessionEntry[] = [];

const cacheStats = {
  evalHits: 0,
  evalMisses: 0,
  incrementalHits: 0,
  wallCacheHits: 0,
  sessionReuseHits: 0,
};

async function getWarmEngine(): Promise<ScultaEngine> {
  if (!warmEnginePromise) {
    warmEnginePromise = loadSculta();
  }
  return warmEnginePromise;
}

/** Preloads and compiles the Sculta WASM module ahead of the first evaluation. */
export async function preloadScultaEngine(): Promise<void> {
  await getWarmEngine();
}

/** Clears all in-memory evaluation/feature caches and frees pooled WASM sessions. */
export function clearScultaCaches(): void {
  evalResultCache.clear();
  partWallCache.clear();
  while (warmSessionPool.length > 0) {
    const entry = warmSessionPool.pop();
    try {
      entry?.session.free();
    } catch {
      // ignore
    }
  }
  cacheStats.evalHits = 0;
  cacheStats.evalMisses = 0;
  cacheStats.incrementalHits = 0;
  cacheStats.wallCacheHits = 0;
  cacheStats.sessionReuseHits = 0;
}

export function getScultaCacheStats(): Readonly<typeof cacheStats> & {
  evalCacheSize: number;
  wallCacheSize: number;
  warmSessions: number;
} {
  return {
    ...cacheStats,
    evalCacheSize: evalResultCache.size,
    wallCacheSize: partWallCache.size,
    warmSessions: warmSessionPool.length,
  };
}

function lruGet<K, V>(map: Map<K, V>, key: K): V | undefined {
  const val = map.get(key);
  if (val === undefined) return undefined;
  map.delete(key);
  map.set(key, val);
  return val;
}

function lruSet<K, V>(map: Map<K, V>, key: K, val: V, maxSize: number): void {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= maxSize) {
    const oldestKey = map.keys().next().value;
    if (oldestKey !== undefined) {
      map.delete(oldestKey);
    }
  }
  map.set(key, val);
}

function sha256(text: string): string {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function normalizeCode(code: string): string {
  return code.replace(/\r\n/g, '\n').trim();
}

function hashAssets(assets?: Record<string, Uint8Array>): string {
  if (!assets) return 'no-assets';
  const keys = Object.keys(assets).sort();
  if (keys.length === 0) return 'no-assets';
  const h = crypto.createHash('sha256');
  for (const k of keys) {
    h.update(k);
    h.update(':');
    h.update(assets[k]);
    h.update(';');
  }
  return h.digest('hex');
}

function canonicalizeOverrides(overrides: Record<string, PartMetadataOverride>): string {
  const keys = Object.keys(overrides).sort();
  const ordered: Record<string, PartMetadataOverride> = {};
  for (const k of keys) {
    ordered[k] = overrides[k];
  }
  return JSON.stringify(ordered);
}

// ---------------------------------------------------------------------------
// Sculta-Pipe Multi-Line Statement Scanner & Surgical Part Patcher
// ---------------------------------------------------------------------------

/** Counts net unclosed parens/brackets on a single line, ignoring strings & `#` comments. */
function parenDelta(line: string): number {
  let delta = 0;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === '\\') {
        i++;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '#') break;
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '(' || ch === '[') {
      delta++;
    } else if (ch === ')' || ch === ']') {
      delta--;
    }
  }
  return delta;
}

/** Strips quoted string literals and `#` comments so identifier scanning is accurate. */
function stripStringsAndComments(text: string): string {
  let out = '';
  let quote: '"' | "'" | null = null;
  let inComment = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inComment) {
      if (ch === '\n') {
        inComment = false;
        out += '\n';
      }
      continue;
    }
    if (quote) {
      if (ch === '\\') {
        i++;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '#') {
      inComment = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ' ';
      continue;
    }
    out += ch;
  }
  return out;
}

function extractIdentifiers(rhsText: string): Set<string> {
  const cleaned = stripStringsAndComments(rhsText);
  const ids = new Set<string>();
  const re = /\b([A-Za-z_][A-Za-z0-9_]*)\b/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(cleaned)) !== null) {
    ids.add(m[1]);
  }
  return ids;
}

interface LineBlock {
  startLine: number;
  endLine: number;
  text: string;
  assignName?: string;
}

/** Scans a Sculta-Pipe script into logical top-level blocks with exact 0-indexed line spans. */
function scanLogicalBlocks(lines: string[]): LineBlock[] {
  const blocks: LineBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const trimmed = lines[i].trim();
    if (trimmed === '' || trimmed.startsWith('#')) {
      i++;
      continue;
    }

    const startLine = i;
    let depth = parenDelta(lines[i]);
    const assignMatch = lines[i].match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=(?!=)/);
    let endLine = i;
    i++;

    while (i < lines.length) {
      const nextTrimmed = lines[i].trim();
      if (depth > 0) {
        depth += parenDelta(lines[i]);
        endLine = i;
        i++;
        continue;
      }
      if (nextTrimmed.startsWith('|')) {
        depth += parenDelta(lines[i]);
        endLine = i;
        i++;
        continue;
      }
      break;
    }

    blocks.push({
      startLine,
      endLine,
      text: lines.slice(startLine, endLine + 1).join('\n'),
      assignName: assignMatch?.[1],
    });
  }

  return blocks;
}

function parseScultaScript(code: string): ParsedScultaScript {
  const normalized = code.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  const blocks = scanLogicalBlocks(lines);

  const helpers = new Map<string, ParsedStatement>();
  const parts = new Map<string, ParsedStatement>();
  let canIncremental = true;
  let unit = 'mm';
  let order = 0;

  for (const blk of blocks) {
    const trimmed = blk.text.trim();
    const unitMatch = trimmed.match(/^units\s*\(\s*["']([a-zA-Z]+)["']\s*\)$/);
    if (unitMatch) {
      unit = unitMatch[1];
      if (unit !== 'mm') canIncremental = false;
      continue;
    }

    if (!blk.assignName) {
      // Non-assignment top-level statement (e.g. del(), control flow) — disable incremental safely
      canIncremental = false;
      continue;
    }

    const name = blk.assignName;
    const isHelper = name.startsWith('_');
    const eqIdx = blk.text.indexOf('=');
    const rhs = eqIdx >= 0 ? blk.text.slice(eqIdx + 1) : blk.text;
    const refs = extractIdentifiers(rhs);
    refs.delete(name);

    const stmt: ParsedStatement = {
      kind: isHelper ? 'helper' : 'part',
      name,
      text: blk.text,
      order: order++,
      startLine: blk.startLine,
      endLine: blk.endLine,
      refs,
    };

    if (isHelper) {
      if (helpers.has(name)) {
        // Reassigned helper — conservative fallback to full eval
        canIncremental = false;
      }
      helpers.set(name, stmt);
    } else {
      if (parts.has(name)) {
        canIncremental = false;
      }
      parts.set(name, stmt);
    }
  }

  // Compute transitive effective hash for each part so any helper or upstream part change invalidates it
  const partEffectiveHashes = new Map<string, string>();
  for (const [partName, partStmt] of parts.entries()) {
    const visited = new Set<string>();
    const depStmts: ParsedStatement[] = [];

    const collectDeps = (stmt: ParsedStatement): void => {
      for (const ref of stmt.refs) {
        if (visited.has(ref)) continue;
        const dep = helpers.get(ref) ?? parts.get(ref);
        if (dep) {
          visited.add(ref);
          collectDeps(dep);
          depStmts.push(dep);
        }
      }
    };

    visited.add(partName);
    collectDeps(partStmt);
    depStmts.sort((a, b) => a.order - b.order);

    const canonical = [...depStmts.map((s) => s.text.trim()), partStmt.text.trim()].join('\n;;\n');
    partEffectiveHashes.set(partName, sha256(canonical));
  }

  return {
    canIncremental,
    unit,
    helpers,
    parts,
    partEffectiveHashes,
  };
}

/**
 * Surgically replaces a single part's `# @part <partId> ...` directive and multi-line
 * `<partId> = ...` assignment (including pipe `| ...` continuations) inside a `.sculta`
 * script, or appends it if the part does not yet exist.
 */
export function patchScultaPart(
  sourceCode: string,
  partId: string,
  newAssignmentCode: string,
  directiveLine?: string,
): PatchScultaPartResult {
  const cleanPartId = partId.trim();
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(cleanPartId)) {
    throw new Error(`Invalid Sculta part identifier "${partId}".`);
  }

  const normalizedSource = sourceCode.replace(/\r\n/g, '\n');
  let lines = normalizedSource.split('\n');

  // Extract any embedded `# @part <partId>` line from newAssignmentCode if directiveLine not given
  const rawNewLines = newAssignmentCode.replace(/\r\n/g, '\n').trim().split('\n');
  const directiveRegex = new RegExp(`^\\s*#\\s*@part\\s+${cleanPartId}\\b(.*)$`);
  let resolvedDirective = directiveLine?.trim();
  const filteredNewLines: string[] = [];

  for (const l of rawNewLines) {
    if (directiveRegex.test(l)) {
      if (!resolvedDirective) {
        resolvedDirective = l.trim();
      }
      continue;
    }
    filteredNewLines.push(l);
  }

  // Normalize directiveLine formatting
  if (resolvedDirective) {
    if (/^#\s*@part\b/.test(resolvedDirective)) {
      // already formatted
    } else if (/^@part\b/.test(resolvedDirective)) {
      resolvedDirective = `# ${resolvedDirective}`;
    } else {
      resolvedDirective = `# @part ${cleanPartId} ${resolvedDirective}`;
    }
  }

  // Ensure the replacement snippet binds `cleanPartId`
  const assignCheckRegex = new RegExp(`^\\s*${cleanPartId}\\s*=(?!=)`);
  const snippetText = filteredNewLines.join('\n').trim();
  const hasExplicitAssignment = filteredNewLines.some((l) => assignCheckRegex.test(l));
  const finalAssignmentLines = (
    hasExplicitAssignment ? snippetText : `${cleanPartId} = ${snippetText}`
  ).split('\n');

  // 1. Update or insert `# @part <partId>` directive if supplied
  if (resolvedDirective) {
    const existingDirIdx = lines.findIndex((l) => directiveRegex.test(l));
    if (existingDirIdx >= 0) {
      lines[existingDirIdx] = resolvedDirective;
    } else {
      // Insert after last `# @part` line, or after `units(...)`, or at top
      let insertIdx = -1;
      for (let i = 0; i < lines.length; i++) {
        if (/^\s*#\s*@part\b/.test(lines[i])) {
          insertIdx = i + 1;
        }
      }
      if (insertIdx < 0) {
        const unitsIdx = lines.findIndex((l) => /^\s*units\s*\(/.test(l));
        insertIdx = unitsIdx >= 0 ? unitsIdx + 1 : 0;
      }
      lines.splice(insertIdx, 0, resolvedDirective);
    }
  }

  // 2. Locate and replace existing multi-line `<partId> = ...` block, or append if new
  const blocks = scanLogicalBlocks(lines);
  const targetBlock = blocks.find((b) => b.assignName === cleanPartId);
  let replaced = false;

  if (targetBlock) {
    lines.splice(
      targetBlock.startLine,
      targetBlock.endLine - targetBlock.startLine + 1,
      ...finalAssignmentLines,
    );
    replaced = true;
  } else {
    // Remove trailing empty lines before appending cleanly
    while (lines.length > 0 && lines[lines.length - 1].trim() === '') {
      lines.pop();
    }
    if (lines.length > 0) {
      lines.push('');
    }
    lines.push(...finalAssignmentLines);
    lines.push('');
    replaced = false;
  }

  const out = lines.join('\n');
  return {
    code: out.endsWith('\n') ? out : `${out}\n`,
    replaced,
  };
}

// ---------------------------------------------------------------------------
// Directives, Geometry Helpers & Spec
// ---------------------------------------------------------------------------

/**
 * Parses inline BuilderFlow metadata comments from a `.sculta` script:
 *   # @part esp32_pcb role=pcb label="ESP32-S3 DevKit" material="FR-4" explode=(0,0,15) notes="Pre-bought"
 */
export function parsePartDirectives(code: string): Record<string, PartMetadataOverride> {
  const result: Record<string, PartMetadataOverride> = {};
  const lines = code.split(/\r?\n/);

  for (const rawLine of lines) {
    const match = rawLine.match(/^\s*#\s*@part\s+([A-Za-z_][A-Za-z0-9_]*)\s+(.*)$/);
    if (!match) continue;
    const id = match[1];
    const rest = match[2];
    const entry: PartMetadataOverride = { id };

    const kvRegex = /([a-zA-Z_]+)\s*=\s*(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|\(([^)]*)\)|([^\s]+))/g;
    let kv: RegExpExecArray | null;
    while ((kv = kvRegex.exec(rest)) !== null) {
      const key = kv[1].toLowerCase();
      const rawVal = kv[2] ?? kv[3] ?? kv[4] ?? kv[5] ?? '';
      const val = rawVal.replace(/\\"/g, '"').replace(/\\'/g, "'");
      if (key === 'role' && (val === 'printable' || val === 'pcb' || val === 'hardware' || val === 'reference')) {
        entry.role = val;
      } else if (key === 'label') {
        entry.label = val;
      } else if (key === 'material') {
        entry.material = val;
      } else if (key === 'color' || key === 'colorhex') {
        entry.colorHex = val;
      } else if (key === 'notes') {
        entry.notes = val;
      } else if (key === 'explode') {
        const nums = val.split(',').map((n) => Number(n.trim()));
        if (nums.length === 3 && nums.every((n) => Number.isFinite(n))) {
          entry.explodeVectorMm = [nums[0], nums[1], nums[2]];
        }
      }
    }
    result[id] = entry;
  }

  return result;
}

function combineBoundingBoxes(boxes: BoundingBox3D[]): BoundingBox3D {
  if (boxes.length === 0) {
    return { min: [0, 0, 0], max: [0, 0, 0], size: [0, 0, 0] };
  }
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (const b of boxes) {
    for (let i = 0; i < 3; i++) {
      if (b.min[i] < min[i]) min[i] = b.min[i];
      if (b.max[i] > max[i]) max[i] = b.max[i];
    }
  }
  return {
    min: [round2(min[0]), round2(min[1]), round2(min[2])],
    max: [round2(max[0]), round2(max[1]), round2(max[2])],
    size: [round2(max[0] - min[0]), round2(max[1] - min[1]), round2(max[2] - min[2])],
  };
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function autoExplodeVector(
  partCenter: [number, number, number],
  assemblyCenter: [number, number, number],
  assemblySize: [number, number, number],
  index: number,
  total: number,
): [number, number, number] {
  const dx = partCenter[0] - assemblyCenter[0];
  const dy = partCenter[1] - assemblyCenter[1];
  const dz = partCenter[2] - assemblyCenter[2];
  const len = Math.hypot(dx, dy, dz);
  const spread = Math.max(24, Math.max(assemblySize[0], assemblySize[1], assemblySize[2]) * 0.48);

  if (len > 1.5) {
    return [round2((dx / len) * spread), round2((dy / len) * spread), round2((dz / len) * spread)];
  }
  const offset = (index - (total - 1) / 2) * Math.max(18, assemblySize[2] * 0.55);
  return [0, 0, round2(offset)];
}

function toBbox(inv: ScultaInvariants): BoundingBox3D {
  return {
    min: [round2(inv.bbox_min[0]), round2(inv.bbox_min[1]), round2(inv.bbox_min[2])],
    max: [round2(inv.bbox_max[0]), round2(inv.bbox_max[1]), round2(inv.bbox_max[2])],
    size: [round2(inv.size[0]), round2(inv.size[1]), round2(inv.size[2])],
  };
}

export async function getScultaSpec(topic?: string): Promise<string> {
  const engine = await getWarmEngine();
  if (topic) {
    return engine.specTopic(topic);
  }
  return engine.spec();
}

// ---------------------------------------------------------------------------
// Warm Session Pool Management & Incremental Delta Evaluation
// ---------------------------------------------------------------------------

function makeSessionKey(codeWithUnits: string, strict: boolean, assetsHash: string): string {
  return sha256(`${normalizeCode(codeWithUnits)}|strict=${strict}|assets=${assetsHash}`);
}

function storeWarmSession(entry: WarmSessionEntry): void {
  const existingIdx = warmSessionPool.findIndex((e) => e.session === entry.session);
  if (existingIdx >= 0) {
    warmSessionPool[existingIdx] = entry;
  } else {
    // Also remove any duplicate key
    const dupIdx = warmSessionPool.findIndex((e) => e.key === entry.key);
    if (dupIdx >= 0) {
      const [dup] = warmSessionPool.splice(dupIdx, 1);
      try {
        dup.session.free();
      } catch {
        // ignore
      }
    }
    if (warmSessionPool.length >= MAX_WARM_SESSIONS) {
      // Evict least recently used
      let oldestIdx = 0;
      for (let i = 1; i < warmSessionPool.length; i++) {
        if (warmSessionPool[i].lastUsedAt < warmSessionPool[oldestIdx].lastUsedAt) {
          oldestIdx = i;
        }
      }
      const [evicted] = warmSessionPool.splice(oldestIdx, 1);
      try {
        evicted.session.free();
      } catch {
        // ignore
      }
    }
    warmSessionPool.push(entry);
  }
}

function findExactWarmSession(key: string): WarmSessionEntry | undefined {
  const found = warmSessionPool.find((e) => e.key === key);
  if (found) {
    found.lastUsedAt = Date.now();
  }
  return found;
}

function findBestIncrementalBase(
  parsed: ParsedScultaScript,
  strict: boolean,
  assetsHash: string,
): { entry: WarmSessionEntry; deltaCode: string; unchangedCount: number } | null {
  if (!parsed.canIncremental || parsed.parts.size === 0) return null;

  let best: { entry: WarmSessionEntry; deltaCode: string; unchangedCount: number } | null = null;

  for (const candidate of warmSessionPool) {
    if (
      !candidate.parsed.canIncremental ||
      candidate.strict !== strict ||
      candidate.assetsHash !== assetsHash ||
      candidate.unit !== parsed.unit
    ) {
      continue;
    }

    let unchangedCount = 0;
    const changedOrAdded: ParsedStatement[] = [];
    for (const [partName, partStmt] of parsed.parts.entries()) {
      const prevHash = candidate.parsed.partEffectiveHashes.get(partName);
      const nextHash = parsed.partEffectiveHashes.get(partName);
      if (prevHash !== undefined && prevHash === nextHash) {
        unchangedCount++;
      } else {
        changedOrAdded.push(partStmt);
      }
    }

    const removedParts: string[] = [];
    for (const prevPartName of candidate.parsed.parts.keys()) {
      if (!parsed.parts.has(prevPartName)) {
        removedParts.push(prevPartName);
      }
    }

    // Must actually skip at least one part to beat full evaluation
    if (unchangedCount === 0 || changedOrAdded.length >= parsed.parts.size) {
      continue;
    }

    // Collect transitive `_helper` definitions required by changedOrAdded parts
    const neededHelpers = new Map<string, ParsedStatement>();
    const visitHelpers = (stmt: ParsedStatement): void => {
      for (const ref of stmt.refs) {
        if (neededHelpers.has(ref)) continue;
        const helper = parsed.helpers.get(ref);
        if (helper) {
          neededHelpers.set(ref, helper);
          visitHelpers(helper);
        }
      }
    };
    for (const stmt of changedOrAdded) {
      visitHelpers(stmt);
    }

    const sortedHelpers = [...neededHelpers.values()].sort((a, b) => a.order - b.order);
    const sortedParts = [...changedOrAdded].sort((a, b) => a.order - b.order);

    const deltaLines: string[] = [];
    for (const removed of removedParts) {
      deltaLines.push(`del("${removed}")`);
    }
    for (const h of sortedHelpers) {
      deltaLines.push(h.text);
    }
    for (const p of sortedParts) {
      deltaLines.push(p.text);
    }

    const deltaCode = deltaLines.join('\n');
    if (!best || unchangedCount > best.unchangedCount) {
      best = { entry: candidate, deltaCode, unchangedCount };
    }
  }

  return best;
}

// ---------------------------------------------------------------------------
// Core Fast-Path & Full Evaluation Engine
// ---------------------------------------------------------------------------

/**
 * Evaluates a Sculta-Pipe multi-part assembly in pure-Rust WASM.
 *
 * - Default `'fast'` mode: uses warm engine, content-addressed LRU cache (< 5ms on hit),
 *   incremental single-part session diffing, in-RAM `glbBytes` return, and writes ONLY
 *   `design.sculta` + `assembly.glb` in parallel. Heavy formats (`.step`, `.png`, `.svg`,
 *   `.stl`, `.3mf`) are generated lazily on demand via `materializeScultaArtifact()`.
 * - `'full'` mode: preserves full eager export of all artifacts + wall thickness on all parts.
 */
export async function evaluateScultaAssembly(input: ScultaEvalInput): Promise<ScultaEvalOutput> {
  const tStart = performance.now();
  const mode: EvalMode = input.mode ?? 'fast';
  const strict = input.strict ?? true;
  const computeWallThickness = input.computeWallThickness ?? mode === 'full';
  const buildVolume = input.buildVolumeMm ?? ELEGOO_CENTAURI_2_VOLUME;

  const directives = parsePartDirectives(input.code);
  const mergedOverrides: Record<string, PartMetadataOverride> = {
    ...directives,
    ...(input.partOverrides ?? {}),
  };

  const codeWithUnits = /\bunits\s*\(/.test(input.code)
    ? input.code
    : `units("mm")\n${input.code}`;
  const assetsHash = hashAssets(input.assets);

  const evalCacheKey = sha256(
    [
      normalizeCode(codeWithUnits),
      `strict=${strict}`,
      'unit=mm',
      `mode=${mode}`,
      `wall=${computeWallThickness}`,
      `vol=${buildVolume.x}x${buildVolume.y}x${buildVolume.z}`,
      `overrides=${canonicalizeOverrides(mergedOverrides)}`,
      `assets=${assetsHash}`,
    ].join('|'),
  );

  // 1. Content-addressed LRU cache hit (returns in < 1-5ms)
  if (!input.bypassCache && mode === 'fast') {
    const cached = lruGet(evalResultCache, evalCacheKey);
    if (cached) {
      cacheStats.evalHits++;
      const sourcePath = path.join(input.outputDir, 'design.sculta');
      const glbPath = path.join(input.outputDir, 'assembly.glb');

      if (cached.lastOutputDir !== input.outputDir) {
        await fs.mkdir(input.outputDir, { recursive: true });
        await Promise.all([
          fs.writeFile(sourcePath, input.code, 'utf8'),
          fs.writeFile(glbPath, cached.glbBytes),
        ]);
      }

      const elapsedMs = round2(performance.now() - tStart);
      return {
        parts: structuredClone(cached.parts),
        metrics: structuredClone(cached.metrics),
        artifacts: {
          sourcePath,
          glbPath,
        },
        glbBytes: cached.glbBytes,
        elapsedMs,
        cacheHit: true,
        incrementalHit: false,
        mode,
        rawText: cached.rawText,
      };
    }
  }

  cacheStats.evalMisses++;

  const engine = await getWarmEngine();
  const parsed = parseScultaScript(codeWithUnits);
  const sessionKey = makeSessionKey(codeWithUnits, strict, assetsHash);

  let session: ScultaSession | null = null;
  let pooledSession = false;
  let incrementalHit = false;
  let obs: ScultaObservation;

  // 2. Try warm session reuse or incremental single-part delta eval in `'fast'` mode
  if (mode === 'fast' && !input.bypassCache) {
    const exactEntry = findExactWarmSession(sessionKey);
    if (exactEntry) {
      session = exactEntry.session;
      pooledSession = true;
      cacheStats.sessionReuseHits++;
      obs = session.inspect();
    } else {
      const incCandidate = findBestIncrementalBase(parsed, strict, assetsHash);
      if (incCandidate) {
        const candidateSession = incCandidate.entry.session;
        try {
          const incObs = candidateSession.eval(incCandidate.deltaCode, { strict, unit: 'mm' });
          if (incObs.ok && Object.keys(incObs.parts).length === parsed.parts.size) {
            candidateSession.tx('checkpoint', 'latest');
            incCandidate.entry.key = sessionKey;
            incCandidate.entry.parsed = parsed;
            incCandidate.entry.lastUsedAt = Date.now();
            session = candidateSession;
            pooledSession = true;
            incrementalHit = true;
            cacheStats.incrementalHits++;
            obs = incObs;
          } else {
            // Roll back candidate cleanly and fall back to fresh full eval
            candidateSession.tx('rollback', 'latest');
            obs = null as unknown as ScultaObservation;
          }
        } catch {
          try {
            candidateSession.tx('rollback', 'latest');
          } catch {
            // ignore
          }
          obs = null as unknown as ScultaObservation;
        }
      } else {
        obs = null as unknown as ScultaObservation;
      }
    }
  } else {
    obs = null as unknown as ScultaObservation;
  }

  // 3. Fresh session evaluation (if not served from warm/incremental session)
  if (!session) {
    const freshSession = engine.createSession();
    try {
      freshSession.setUnit('mm');
      if (input.assets) {
        for (const [assetName, bytes] of Object.entries(input.assets)) {
          freshSession.insertAsset(assetName, bytes);
        }
      }

      obs = freshSession.eval(codeWithUnits, {
        strict,
        unit: 'mm',
      });

      if (!obs.ok) {
        throw new Error(`Sculta evaluation failed:\n${obs.text}`);
      }

      session = freshSession;
      if (mode === 'fast' && !input.bypassCache) {
        freshSession.tx('checkpoint', 'latest');
        storeWarmSession({
          key: sessionKey,
          strict,
          assetsHash,
          unit: 'mm',
          session: freshSession,
          parsed,
          lastUsedAt: Date.now(),
        });
        pooledSession = true;
      }
    } catch (err) {
      freshSession.free();
      throw err;
    }
  }

  try {
    const partNames = Object.keys(obs.parts);
    if (partNames.length === 0) {
      throw new Error(
        'Sculta script produced 0 named parts. Assign at least one named solid (e.g. `base = box(40, 30, 5)`).',
      );
    }

    // Run deterministic craftsmanship lint + pairwise assembly contact graph
    let lintReport: ScultaLintReport | null = null;
    try {
      lintReport = session.lint();
    } catch {
      lintReport = null;
    }

    const allBoxes = partNames.map((name) => toBbox(obs.parts[name]));
    const overallBbox = combineBoundingBoxes(allBoxes);
    const assemblyCenter: [number, number, number] = [
      (overallBbox.min[0] + overallBbox.max[0]) / 2,
      (overallBbox.min[1] + overallBbox.max[1]) / 2,
      (overallBbox.min[2] + overallBbox.max[2]) / 2,
    ];

    await fs.mkdir(input.outputDir, { recursive: true });
    const partsDir = mode === 'full' ? path.join(input.outputDir, 'parts') : '';
    if (mode === 'full') {
      await fs.mkdir(partsDir, { recursive: true });
    }

    const parts: AssemblyPart[] = [];
    let minWallGlobal: number | undefined;
    let totalVol = 0;
    let totalArea = 0;
    let totalTris = 0;
    let allWatertight = true;

    const pendingWrites: Array<Promise<void>> = [];

    for (let idx = 0; idx < partNames.length; idx++) {
      const id = partNames[idx];
      const inv = obs.parts[id];
      const bbox = toBbox(inv);
      const center: [number, number, number] = [
        round2((bbox.min[0] + bbox.max[0]) / 2),
        round2((bbox.min[1] + bbox.max[1]) / 2),
        round2((bbox.min[2] + bbox.max[2]) / 2),
      ];

      const override = mergedOverrides[id];
      const role: PartRole = override?.role ?? inferPartRole(id);
      const printable = role === 'printable';

      let minWallMm: number | undefined;
      const partEffHash = parsed.partEffectiveHashes.get(id);
      const wallKey = partEffHash ? `${partEffHash}|strict=${strict}|assets=${assetsHash}` : undefined;

      if (mode === 'full') {
        // Full eager mode: compute features on all parts (bypass cache if bypassCache is set)
        const cachedWall = !input.bypassCache && wallKey ? lruGet(partWallCache, wallKey) : undefined;
        if (cachedWall !== undefined) {
          cacheStats.wallCacheHits++;
          minWallMm = cachedWall ?? undefined;
        } else {
          try {
            const feat = session.features(id);
            if (feat?.features?.wall_thickness?.min && Number.isFinite(feat.features.wall_thickness.min)) {
              minWallMm = round2(feat.features.wall_thickness.min);
            }
          } catch {
            // Optional for very simple shapes
          }
          if (wallKey && !input.bypassCache) {
            lruSet(partWallCache, wallKey, minWallMm ?? null, MAX_PART_WALL_CACHE_ENTRIES);
          }
        }
      } else if (printable) {
        // Fast mode: NEVER raycast non-printable parts; reuse cached per-part wall thickness when present
        const cachedWall = !input.bypassCache && wallKey ? lruGet(partWallCache, wallKey) : undefined;
        if (cachedWall !== undefined) {
          cacheStats.wallCacheHits++;
          minWallMm = cachedWall ?? undefined;
        } else if (computeWallThickness) {
          try {
            const feat = session.features(id);
            if (feat?.features?.wall_thickness?.min && Number.isFinite(feat.features.wall_thickness.min)) {
              minWallMm = round2(feat.features.wall_thickness.min);
            }
          } catch {
            // Optional
          }
          if (wallKey) {
            lruSet(partWallCache, wallKey, minWallMm ?? null, MAX_PART_WALL_CACHE_ENTRIES);
          }
        }
      }

      if (printable && minWallMm !== undefined && (minWallGlobal === undefined || minWallMm < minWallGlobal)) {
        minWallGlobal = minWallMm;
      }

      let stlPath: string | undefined;
      let threeMfPath: string | undefined;
      if (mode === 'full' && printable) {
        const safeId = id.replace(/[^a-zA-Z0-9_-]/g, '_');
        const stlBytes = session.exportBytes('stl', { part: id });
        stlPath = path.join(partsDir, `${safeId}.stl`);
        pendingWrites.push(fs.writeFile(stlPath, stlBytes));

        const threeMfBytes = session.exportBytes('3mf', { part: id });
        threeMfPath = path.join(partsDir, `${safeId}.3mf`);
        pendingWrites.push(fs.writeFile(threeMfPath, threeMfBytes));
      }

      const explodeVectorMm =
        override?.explodeVectorMm ??
        autoExplodeVector(center, assemblyCenter, overallBbox.size, idx, partNames.length);

      totalVol += inv.volume;
      totalArea += inv.surface_area;
      totalTris += inv.tris;
      if (!inv.watertight) allWatertight = false;

      parts.push({
        id,
        label: override?.label ?? humanizePartName(id),
        role,
        printable,
        material: override?.material ?? (role === 'printable' ? 'PLA' : role === 'pcb' ? 'FR-4 PCB' : 'COTS Hardware'),
        colorHex: override?.colorHex ?? defaultColorForRole(role),
        notes: override?.notes,
        explodeVectorMm,
        bboxMm: bbox,
        centerMm: center,
        volumeMm3: round2(inv.volume),
        surfaceAreaMm2: round2(inv.surface_area),
        triangles: inv.tris,
        watertight: inv.watertight,
        minWallMm,
        stlPath,
        threeMfPath,
      });
    }

    // Export GLB bytes directly in RAM and persist design.sculta + assembly.glb
    const sourcePath = path.join(input.outputDir, 'design.sculta');
    const glbPath = path.join(input.outputDir, 'assembly.glb');
    const glbBytes = session.exportSceneBytes('glb');

    pendingWrites.push(fs.writeFile(sourcePath, input.code, 'utf8'));
    pendingWrites.push(fs.writeFile(glbPath, glbBytes));

    let stepPath: string | undefined;
    let previewPngPath: string | undefined;
    let blueprintSvgPath: string | undefined;
    let combinedThreeMfPath: string | undefined;
    let combinedStlPath: string | undefined;

    const printableParts = parts.filter((p) => p.printable);

    if (mode === 'full') {
      try {
        const stepBytes = session.exportSceneBytes('step');
        stepPath = path.join(input.outputDir, 'assembly.step');
        pendingWrites.push(fs.writeFile(stepPath, stepBytes));
      } catch {
        stepPath = undefined;
      }

      previewPngPath = path.join(input.outputDir, 'preview.png');
      pendingWrites.push(fs.writeFile(previewPngPath, session.exportScenePngBytes(768, 'quad')));

      try {
        const svg = session.exportSceneSvg();
        blueprintSvgPath = path.join(input.outputDir, 'blueprint.svg');
        pendingWrites.push(fs.writeFile(blueprintSvgPath, svg, 'utf8'));
      } catch {
        blueprintSvgPath = undefined;
      }

      if (printableParts.length === 1) {
        combinedThreeMfPath = printableParts[0].threeMfPath;
        combinedStlPath = printableParts[0].stlPath;
      } else if (printableParts.length > 1) {
        session.tx('checkpoint', 'pre_printable_export');
        try {
          const nonPrintableIds = parts.filter((p) => !p.printable).map((p) => p.id);
          if (nonPrintableIds.length > 0) {
            const delScript = nonPrintableIds.map((id) => `del("${id}")`).join('\n');
            session.eval(delScript, { strict: false, unit: 'mm' });
          }
          combinedThreeMfPath = path.join(input.outputDir, 'printable.3mf');
          pendingWrites.push(fs.writeFile(combinedThreeMfPath, session.exportSceneBytes('3mf')));
          combinedStlPath = path.join(input.outputDir, 'printable.stl');
          pendingWrites.push(fs.writeFile(combinedStlPath, session.exportSceneBytes('stl')));
        } finally {
          session.tx('rollback', 'pre_printable_export');
        }
      }
    }

    await Promise.all(pendingWrites);

    const printableBbox =
      printableParts.length > 0 ? combineBoundingBoxes(printableParts.map((p) => p.bboxMm)) : undefined;

    const fitsBuildVolume = printableParts.every(
      (p) =>
        p.bboxMm.size[0] <= buildVolume.x &&
        p.bboxMm.size[1] <= buildVolume.y &&
        p.bboxMm.size[2] <= buildVolume.z,
    );

    const lintIssues: LintIssue[] = [];
    if (!fitsBuildVolume) {
      lintIssues.push({
        severity: 'error',
        code: 'BUILD_VOLUME_EXCEEDED',
        message: `One or more printable parts exceed the Elegoo Centauri 2 build volume (${buildVolume.x}x${buildVolume.y}x${buildVolume.z} mm).`,
      });
    }

    if (minWallGlobal !== undefined && minWallGlobal < 0.8) {
      lintIssues.push({
        severity: 'warning',
        code: 'THIN_WALL_FDM',
        message: `Minimum printable wall thickness is ${minWallGlobal} mm (< 0.8 mm / 2 perimeters on a 0.4 mm nozzle).`,
      });
    }

    const contacts: PartContact[] = [];
    if (lintReport) {
      for (const f of lintReport.findings) {
        lintIssues.push({
          severity: f.severity === 'warn' ? 'warning' : 'info',
          code: f.code,
          part: f.part,
          message: f.message,
        });
      }
      for (const c of lintReport.contacts) {
        contacts.push({
          a: c.a,
          b: c.b,
          kind: c.kind,
          minDistanceMm: round2(c.min_distance),
        });
        if (c.kind === 'Intersecting') {
          const partA = parts.find((p) => p.id === c.a);
          const partB = parts.find((p) => p.id === c.b);
          const involvesNonPrintable = (partA && !partA.printable) || (partB && !partB.printable);
          lintIssues.push({
            severity: involvesNonPrintable ? 'error' : 'warning',
            code: involvesNonPrintable ? 'HARDWARE_COLLISION' : 'PART_INTERSECTION',
            part: c.a,
            message: involvesNonPrintable
              ? `Collision detected between "${c.a}" and non-printable component "${c.b}" (overlap ${Math.abs(round2(c.min_distance))} mm).`
              : `Parts "${c.a}" and "${c.b}" intersect.`,
          });
        }
      }
    }

    const metrics: GeometryMetrics = {
      bboxMm: overallBbox,
      printableBboxMm: printableBbox,
      fitsBuildVolume,
      volumeMm3: round2(totalVol),
      surfaceAreaMm2: round2(totalArea),
      triangles: totalTris,
      watertight: allWatertight,
      minWallMm: minWallGlobal,
      partCount: parts.length,
      printablePartCount: printableParts.length,
      nonPrintablePartCount: parts.length - printableParts.length,
      lintIssues,
      contacts,
      rawInspect: obs.text,
    };

    const artifacts: RevisionArtifactPaths = {
      sourcePath,
      glbPath,
      stlPath: combinedStlPath,
      threeMfPath: combinedThreeMfPath,
      stepPath,
      previewPngPath,
      blueprintSvgPath,
    };

    if (mode === 'fast' && !input.bypassCache) {
      lruSet(
        evalResultCache,
        evalCacheKey,
        {
          parts: structuredClone(parts),
          metrics: structuredClone(metrics),
          glbBytes,
          rawText: obs.text,
          mode,
          lastOutputDir: input.outputDir,
          artifacts: { ...artifacts },
        },
        MAX_EVAL_CACHE_ENTRIES,
      );
    }

    const elapsedMs = round2(performance.now() - tStart);
    return {
      parts,
      metrics,
      artifacts,
      glbBytes,
      elapsedMs,
      cacheHit: false,
      incrementalHit,
      mode,
      rawText: obs.text,
    };
  } finally {
    if (!pooledSession && session) {
      session.free();
    }
  }
}

/**
 * Lazily materializes a single heavy artifact format (`.glb`, `.step`, `.stl`, `.3mf`,
 * 4-view `.png` preview, or `.svg` blueprint) on demand.
 *
 * Reuses a warm pooled `ScultaSession` whenever the script is already loaded in memory,
 * avoiding redundant WASM re-evaluation.
 */
export async function materializeScultaArtifact(opts: MaterializeArtifactOptions): Promise<Uint8Array> {
  const strict = opts.strict ?? true;
  const codeWithUnits = /\bunits\s*\(/.test(opts.code)
    ? opts.code
    : `units("mm")\n${opts.code}`;
  const assetsHash = hashAssets(opts.assets);
  const sessionKey = makeSessionKey(codeWithUnits, strict, assetsHash);

  let session: ScultaSession;
  let allPartIds: string[];

  const warm = findExactWarmSession(sessionKey);
  if (warm) {
    cacheStats.sessionReuseHits++;
    session = warm.session;
    allPartIds = Object.keys(session.inspect().parts);
  } else {
    const engine = await getWarmEngine();
    const fresh = engine.createSession();
    try {
      fresh.setUnit('mm');
      if (opts.assets) {
        for (const [assetName, bytes] of Object.entries(opts.assets)) {
          fresh.insertAsset(assetName, bytes);
        }
      }
      const obs = fresh.eval(codeWithUnits, { strict, unit: 'mm' });
      if (!obs.ok) {
        throw new Error(`Sculta materialization failed:\n${obs.text}`);
      }
      fresh.tx('checkpoint', 'latest');
      storeWarmSession({
        key: sessionKey,
        strict,
        assetsHash,
        unit: 'mm',
        session: fresh,
        parsed: parseScultaScript(codeWithUnits),
        lastUsedAt: Date.now(),
      });
      session = fresh;
      allPartIds = Object.keys(obs.parts);
    } catch (err) {
      fresh.free();
      throw err;
    }
  }

  let bytes: Uint8Array;
  switch (opts.kind) {
    case 'glb':
      bytes = session.exportSceneBytes('glb');
      break;
    case 'step':
      bytes = session.exportSceneBytes('step');
      break;
    case 'preview':
      bytes = session.exportScenePngBytes(768, 'quad');
      break;
    case 'blueprint':
      bytes = Buffer.from(session.exportSceneSvg(), 'utf8');
      break;
    case 'stl':
    case '3mf': {
      if (opts.partId) {
        bytes = session.exportBytes(opts.kind, { part: opts.partId });
      } else if (opts.printableIds && opts.printableIds.length > 0) {
        const keep = new Set(opts.printableIds);
        const toDelete = allPartIds.filter((id) => !keep.has(id));
        if (toDelete.length === 0) {
          bytes = session.exportSceneBytes(opts.kind);
        } else {
          session.tx('checkpoint', 'pre_materialize');
          try {
            const delScript = toDelete.map((id) => `del("${id}")`).join('\n');
            session.eval(delScript, { strict: false, unit: 'mm' });
            bytes = session.exportSceneBytes(opts.kind);
          } finally {
            session.tx('rollback', 'pre_materialize');
          }
        }
      } else {
        bytes = session.exportSceneBytes(opts.kind);
      }
      break;
    }
    default: {
      const exhaustive: never = opts.kind;
      throw new Error(`Unsupported artifact kind: ${String(exhaustive)}`);
    }
  }

  await fs.mkdir(path.dirname(opts.outputPath), { recursive: true });
  await fs.writeFile(opts.outputPath, bytes);
  return bytes;
}

/**
 * Helper to measure the legacy uncached full-eager evaluation baseline for benchmarks.
 */
export async function getScultaBenchBaseline(
  code: string,
  outputDir: string,
  buildVolumeMm?: BuildVolumeMm,
): Promise<{ elapsedMs: number; output: ScultaEvalOutput }> {
  const t0 = performance.now();
  const output = await evaluateScultaAssembly({
    code,
    outputDir,
    buildVolumeMm,
    mode: 'full',
    computeWallThickness: true,
    bypassCache: true,
  });
  return {
    elapsedMs: round2(performance.now() - t0),
    output,
  };
}
