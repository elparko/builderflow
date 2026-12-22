import fs from 'node:fs/promises';
import path from 'node:path';
import { loadSculta, type ScultaInvariants, type ScultaLintReport } from 'sculta-3d';
import {
  ELEGOO_CENTAURI_2_VOLUME,
  type AssemblyPart,
  type BoundingBox3D,
  type BuildVolumeMm,
  type GeometryMetrics,
  type LintIssue,
  type PartContact,
  type PartMetadataOverride,
  type PartRole,
  type RevisionArtifactPaths,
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
}

export interface ScultaEvalOutput {
  parts: AssemblyPart[];
  metrics: GeometryMetrics;
  artifacts: RevisionArtifactPaths;
  elapsedMs: number;
  rawText: string;
}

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
  // Stacked/co-centric fallback: fan gently along Z so parts separate cleanly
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
  const engine = await loadSculta();
  if (topic) {
    return engine.specTopic(topic);
  }
  return engine.spec();
}

/**
 * Evaluates a Sculta-Pipe multi-part assembly in pure-Rust WASM (~10-25ms, 100% offline),
 * extracts per-part metrics & contact/clearance lint, and exports GLB + STEP + per-part 3MF/STL + studio PNG.
 */
export async function evaluateScultaAssembly(input: ScultaEvalInput): Promise<ScultaEvalOutput> {
  const buildVolume = input.buildVolumeMm ?? ELEGOO_CENTAURI_2_VOLUME;
  await fs.mkdir(input.outputDir, { recursive: true });
  const partsDir = path.join(input.outputDir, 'parts');
  await fs.mkdir(partsDir, { recursive: true });

  const engine = await loadSculta();
  const session = engine.createSession();

  try {
    session.setUnit('mm');
    if (input.assets) {
      for (const [assetName, bytes] of Object.entries(input.assets)) {
        session.insertAsset(assetName, bytes);
      }
    }

    const codeWithUnits = /\bunits\s*\(/.test(input.code)
      ? input.code
      : `units("mm")\n${input.code}`;

    const obs = session.eval(codeWithUnits, {
      strict: input.strict ?? true,
      unit: 'mm',
    });

    if (!obs.ok) {
      throw new Error(`Sculta evaluation failed:\n${obs.text}`);
    }

    const partNames = Object.keys(obs.parts);
    if (partNames.length === 0) {
      throw new Error('Sculta script produced 0 named parts. Assign at least one named solid (e.g. `base = box(40, 30, 5)`).');
    }

    const directives = parsePartDirectives(input.code);
    const mergedOverrides: Record<string, PartMetadataOverride> = {
      ...directives,
      ...(input.partOverrides ?? {}),
    };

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

    const parts: AssemblyPart[] = [];
    let minWallGlobal: number | undefined;
    let totalVol = 0;
    let totalArea = 0;
    let totalTris = 0;
    let allWatertight = true;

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
      try {
        const feat = session.features(id);
        if (feat?.features?.wall_thickness?.min && Number.isFinite(feat.features.wall_thickness.min)) {
          minWallMm = round2(feat.features.wall_thickness.min);
          if (printable && (minWallGlobal === undefined || minWallMm < minWallGlobal)) {
            minWallGlobal = minWallMm;
          }
        }
      } catch {
        // Wall thickness extraction is optional for very simple shapes
      }

      let stlPath: string | undefined;
      let threeMfPath: string | undefined;
      if (printable) {
        const safeId = id.replace(/[^a-zA-Z0-9_-]/g, '_');
        const stlBytes = session.exportBytes('stl', { part: id });
        stlPath = path.join(partsDir, `${safeId}.stl`);
        await fs.writeFile(stlPath, stlBytes);

        const threeMfBytes = session.exportBytes('3mf', { part: id });
        threeMfPath = path.join(partsDir, `${safeId}.3mf`);
        await fs.writeFile(threeMfPath, threeMfBytes);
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

    // Export full assembly GLB (preserving every named part as its own Three.js mesh node!),
    // STEP AP214, 4-view studio PNG, and SVG blueprint.
    const sourcePath = path.join(input.outputDir, 'design.sculta');
    await fs.writeFile(sourcePath, input.code, 'utf8');

    const glbPath = path.join(input.outputDir, 'assembly.glb');
    await fs.writeFile(glbPath, session.exportSceneBytes('glb'));

    let stepPath: string | undefined;
    try {
      const stepBytes = session.exportSceneBytes('step');
      stepPath = path.join(input.outputDir, 'assembly.step');
      await fs.writeFile(stepPath, stepBytes);
    } catch {
      stepPath = undefined;
    }

    const previewPngPath = path.join(input.outputDir, 'preview.png');
    await fs.writeFile(previewPngPath, session.exportScenePngBytes(768, 'quad'));

    let blueprintSvgPath: string | undefined;
    try {
      const svg = session.exportSceneSvg();
      blueprintSvgPath = path.join(input.outputDir, 'blueprint.svg');
      await fs.writeFile(blueprintSvgPath, svg, 'utf8');
    } catch {
      blueprintSvgPath = undefined;
    }

    // Export printable-only combined 3MF and STL if there are printable parts
    const printableParts = parts.filter((p) => p.printable);
    let combinedThreeMfPath: string | undefined;
    let combinedStlPath: string | undefined;

    if (printableParts.length === 1) {
      combinedThreeMfPath = printableParts[0].threeMfPath;
      combinedStlPath = printableParts[0].stlPath;
    } else if (printableParts.length > 1) {
      // Remove non-printable parts in a rollback-safe transaction to export a clean printable-only plate!
      session.tx('checkpoint', 'pre_printable_export');
      try {
        const nonPrintableIds = parts.filter((p) => !p.printable).map((p) => p.id);
        if (nonPrintableIds.length > 0) {
          const delScript = nonPrintableIds.map((id) => `del("${id}")`).join('\n');
          session.eval(delScript, { strict: false, unit: 'mm' });
        }
        combinedThreeMfPath = path.join(input.outputDir, 'printable.3mf');
        await fs.writeFile(combinedThreeMfPath, session.exportSceneBytes('3mf'));
        combinedStlPath = path.join(input.outputDir, 'printable.stl');
        await fs.writeFile(combinedStlPath, session.exportSceneBytes('stl'));
      } finally {
        session.tx('rollback', 'pre_printable_export');
      }
    }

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

    return {
      parts,
      metrics,
      artifacts,
      elapsedMs: round2(obs.elapsed_ms),
      rawText: obs.text,
    };
  } finally {
    session.free();
  }
}
