import fs from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { AssemblyPart, DesignRevision, SlicePreset, SliceResult } from '../types.js';
import { materializeScultaArtifact } from '../engines/sculta.js';

const execFileAsync = promisify(execFile);

export interface SliceInput {
  revision: DesignRevision;
  preset: SlicePreset;
  /** Optional subset of printable part IDs to slice; defaults to all printable parts */
  partIds?: string[];
  outputDir: string;
  /** Optional materializer callback to lazily generate a printable part's .3mf/.stl path on demand */
  materializePart?: (partId: string) => Promise<string>;
}

interface DetectedSlicer {
  engine: 'elegooslicer' | 'orcaslicer';
  bin: string;
}

let cachedSlicerEnvKey: string | null = null;
let cachedDetectedSlicer: DetectedSlicer | null = null;

async function isExecutable(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function detectLocalSlicer(): Promise<DetectedSlicer | null> {
  const envBin = process.env.BUILDERFLOW_SLICER_BIN ?? '';
  const pathEnv = process.env.PATH ?? '';
  const envKey = `${envBin}|${pathEnv}`;
  if (cachedSlicerEnvKey === envKey) {
    return cachedDetectedSlicer;
  }

  let found: DetectedSlicer | null = null;
  if (envBin && (await isExecutable(envBin))) {
    const engine = envBin.toLowerCase().includes('elegoo') ? 'elegooslicer' : 'orcaslicer';
    found = { engine, bin: envBin };
  } else {
    const candidates: Array<{ bin: string; engine: 'elegooslicer' | 'orcaslicer' }> = [
      { bin: 'elegoo-slicer', engine: 'elegooslicer' },
      { bin: 'ElegooSlicer', engine: 'elegooslicer' },
      { bin: 'orca-slicer', engine: 'orcaslicer' },
      { bin: 'OrcaSlicer', engine: 'orcaslicer' },
    ];
    const pathDirs = pathEnv.split(path.delimiter).filter(Boolean);
    outer: for (const c of candidates) {
      for (const dir of pathDirs) {
        const candidatePath = path.join(dir, c.bin);
        if (await isExecutable(candidatePath)) {
          found = { engine: c.engine, bin: candidatePath };
          break outer;
        }
      }
    }
  }

  cachedSlicerEnvKey = envKey;
  cachedDetectedSlicer = found;
  return found;
}

function parseDurationToSeconds(text: string): number {
  let total = 0;
  const d = text.match(/(\d+)\s*d/);
  const h = text.match(/(\d+)\s*h/);
  const m = text.match(/(\d+)\s*m(?!m)/);
  const s = text.match(/(\d+)\s*s/);
  if (d) total += Number(d[1]) * 86400;
  if (h) total += Number(h[1]) * 3600;
  if (m) total += Number(m[1]) * 60;
  if (s) total += Number(s[1]);
  return total;
}

function parseGcodeHeaderStats(gcode: string): {
  estimatedTimeSec?: number;
  filamentGrams?: number;
  filamentMeters?: number;
  layerCount?: number;
} {
  const timeMatch = gcode.match(/;\s*estimated printing time[^=]*=\s*(.+)/i);
  const gramsMatch = gcode.match(/;\s*total filament used \[g\]\s*=\s*([\d.]+)/i);
  const mmMatch = gcode.match(/;\s*total filament used \[mm\]\s*=\s*([\d.]+)/i);
  const layersMatch = gcode.match(/;\s*total layer number\s*[:=]\s*(\d+)/i);

  return {
    estimatedTimeSec: timeMatch ? parseDurationToSeconds(timeMatch[1]) : undefined,
    filamentGrams: gramsMatch ? Number(gramsMatch[1]) : undefined,
    filamentMeters: mmMatch ? Math.round((Number(mmMatch[1]) / 1000) * 100) / 100 : undefined,
    layerCount: layersMatch ? Number(layersMatch[1]) : undefined,
  };
}

function selectPrintableParts(revision: DesignRevision, requestedPartIds?: string[]): AssemblyPart[] {
  const printableParts = revision.parts.filter((p) => p.printable);
  if (printableParts.length === 0) {
    throw new Error(
      `Revision ${revision.id} has no printable parts (all ${revision.parts.length} parts are marked PCB/hardware/reference).`,
    );
  }

  if (!requestedPartIds || requestedPartIds.length === 0) {
    return printableParts;
  }

  const selected: AssemblyPart[] = [];
  for (const id of requestedPartIds) {
    const part = revision.parts.find((p) => p.id === id);
    if (!part) {
      throw new Error(`Part "${id}" does not exist in revision ${revision.id}.`);
    }
    if (!part.printable) {
      throw new Error(
        `Refusing to slice non-printable part "${part.label}" (role=${part.role}). Only printable parts can be sent to the Elegoo Centauri 2.`,
      );
    }
    selected.push(part);
  }
  return selected;
}

function filamentDensity(filament: SlicePreset['filament']): number {
  switch (filament) {
    case 'PLA':
      return 1.24;
    case 'PETG':
      return 1.27;
    case 'ABS':
      return 1.04;
    case 'ASA':
      return 1.07;
    case 'TPU':
      return 1.21;
  }
}

function filamentTemps(filament: SlicePreset['filament']): { nozzle: number; bed: number } {
  switch (filament) {
    case 'PLA':
      return { nozzle: 215, bed: 60 };
    case 'PETG':
      return { nozzle: 245, bed: 80 };
    case 'ABS':
      return { nozzle: 265, bed: 100 };
    case 'ASA':
      return { nozzle: 260, bed: 100 };
    case 'TPU':
      return { nozzle: 225, bed: 50 };
  }
}

/**
 * Slices printable parts of a revision for the Elegoo Centauri 2 using headless
 * ElegooSlicer / OrcaSlicer CLI when available, or a deterministic physical estimator
 * + Centauri 2 dry-run G-code generator for offline/pre-hardware iteration.
 */
export async function sliceRevisionForCentauri2(input: SliceInput): Promise<SliceResult> {
  const selectedParts = selectPrintableParts(input.revision, input.partIds);
  const warnings: string[] = [];

  await fs.mkdir(input.outputDir, { recursive: true });
  const sliceId = `slice-${Date.now().toString(36)}`;
  const partSlug =
    selectedParts.length === 1
      ? selectedParts[0].id
      : `plate_${selectedParts.length}parts`;
  const gcodePath = path.join(input.outputDir, `${input.revision.id}_${partSlug}_${input.preset.id}.gcode`);

  // Check build volume fit
  for (const part of selectedParts) {
    if (part.bboxMm.size[0] > 256 || part.bboxMm.size[1] > 256 || part.bboxMm.size[2] > 256) {
      warnings.push(
        `Part "${part.label}" (${part.bboxMm.size.join('×')} mm) exceeds Elegoo Centauri 2 256×256×256 mm build cube.`,
      );
    }
    if (part.minWallMm !== undefined && part.minWallMm < input.preset.nozzleMm * 2) {
      warnings.push(
        `Part "${part.label}" has thin walls (${part.minWallMm} mm < ${(input.preset.nozzleMm * 2).toFixed(2)} mm recommended for ${input.preset.nozzleMm} mm nozzle).`,
      );
    }
  }

  // Flag any non-printable collisions before slicing
  for (const issue of input.revision.metrics.lintIssues) {
    if (issue.code === 'HARDWARE_COLLISION') {
      warnings.push(issue.message);
    }
  }

  const detected = await detectLocalSlicer();
  const inputModelPaths: string[] = [];

  if (detected) {
    const revBaseDir = input.revision.artifacts.sourcePath
      ? path.dirname(input.revision.artifacts.sourcePath)
      : input.outputDir;
    const lazyPartsDir = path.join(revBaseDir, 'parts');

    for (const part of selectedParts) {
      let modelPath = part.threeMfPath ?? part.stlPath;
      if (modelPath) {
        try {
          await fs.access(modelPath);
        } catch {
          modelPath = undefined;
        }
      }

      if (!modelPath && input.materializePart) {
        try {
          modelPath = await input.materializePart(part.id);
        } catch (err) {
          warnings.push(
            `Failed to lazily materialize part "${part.id}" for ${detected.engine}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      } else if (!modelPath && input.revision.sourceCode) {
        try {
          const safeId = part.id.replace(/[^a-zA-Z0-9_-]/g, '_');
          const outPath = path.join(lazyPartsDir, `${safeId}.3mf`);
          await materializeScultaArtifact({
            code: input.revision.sourceCode,
            kind: '3mf',
            partId: part.id,
            outputPath: outPath,
          });
          part.threeMfPath = outPath;
          modelPath = outPath;
        } catch (err) {
          warnings.push(
            `Failed to materialize "${part.id}.3mf" from Sculta source: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      if (modelPath) {
        inputModelPaths.push(modelPath);
      }
    }
  }

  if (detected && inputModelPaths.length > 0) {
    const settingsJsonPath = path.join(input.outputDir, `${sliceId}_overrides.json`);
    const settingsPayload = {
      type: 'process',
      name: input.preset.name,
      layer_height: String(input.preset.layerHeightMm),
      wall_loops: String(input.preset.wallLoops),
      sparse_infill_density: `${input.preset.infillPercent}%`,
      enable_support: input.preset.enableSupports ? '1' : '0',
      // Known Elegoo Centauri 2 OrcaSlicer quirk: ensure exclude_object is enabled
      exclude_object: '1',
      ...(input.preset.overrides ?? {}),
    };
    await fs.writeFile(settingsJsonPath, JSON.stringify(settingsPayload, null, 2), 'utf8');

    try {
      await execFileAsync(
        detected.bin,
        [
          '--slice',
          '0',
          '--load-settings',
          settingsJsonPath,
          '--outputdir',
          input.outputDir,
          ...inputModelPaths,
        ],
        { timeout: 120_000 },
      );

      // Find generated .gcode file
      const files = await fs.readdir(input.outputDir);
      const generated = files
        .filter((f) => f.endsWith('.gcode'))
        .map((f) => path.join(input.outputDir, f))
        .sort()
        .pop();

      if (generated) {
        if (generated !== gcodePath) {
          await fs.rename(generated, gcodePath);
        }
        const gcodeContent = await fs.readFile(gcodePath, 'utf8');
        const parsed = parseGcodeHeaderStats(gcodeContent);
        return {
          id: sliceId,
          revisionId: input.revision.id,
          partIds: selectedParts.map((p) => p.id),
          createdAt: new Date().toISOString(),
          preset: input.preset,
          engine: detected.engine,
          gcodePath,
          estimatedTimeSec: parsed.estimatedTimeSec ?? 1800,
          filamentGrams: parsed.filamentGrams ?? 25,
          filamentMeters: parsed.filamentMeters ?? 8.4,
          layerCount: parsed.layerCount ?? 100,
          warnings,
          bedClearConfirmed: false,
          approvedForPrint: false,
        };
      }
    } catch (err) {
      warnings.push(
        `Headless ${detected.engine} invocation failed (${err instanceof Error ? err.message : String(err)}); fell back to offline estimator.`,
      );
    }
  } else {
    warnings.push(
      'ElegooSlicer / OrcaSlicer CLI not detected on PATH — generated offline Centauri 2 estimate & dry-run G-code. Install OrcaSlicer or set BUILDERFLOW_SLICER_BIN for physical toolpaths.',
    );
  }

  // Deterministic physical FDM estimator (shell + infill volumetric model tuned to Centauri 2 CoreXY speeds)
  const maxZ = Math.max(...selectedParts.map((p) => p.bboxMm.size[2]), input.preset.layerHeightMm);
  const layerCount = Math.max(1, Math.ceil(maxZ / input.preset.layerHeightMm));
  const totalVolumeMm3 = selectedParts.reduce((acc, p) => acc + Math.max(p.volumeMm3, 1), 0);
  const totalSurfaceMm2 = selectedParts.reduce((acc, p) => acc + Math.max(p.surfaceAreaMm2, 1), 0);

  const shellThicknessMm = input.preset.wallLoops * input.preset.nozzleMm;
  const approxShellMm3 = Math.min(totalVolumeMm3, totalSurfaceMm2 * shellThicknessMm * 0.52);
  const approxCoreMm3 = Math.max(0, totalVolumeMm3 - approxShellMm3);
  const effectiveExtrudedMm3 =
    approxShellMm3 + approxCoreMm3 * (input.preset.infillPercent / 100) * (input.preset.enableSupports ? 1.14 : 1.0);

  const density = filamentDensity(input.preset.filament); // g/cm^3
  const filamentGrams = Math.max(0.5, Math.round((effectiveExtrudedMm3 / 1000) * density * 10) / 10);
  // 1.75mm filament cross-sectional area = pi * (0.875)^2 = 2.405 mm^2
  const filamentMeters = Math.max(0.2, Math.round((effectiveExtrudedMm3 / 2.405 / 1000) * 100) / 100);

  // Centauri 2 CoreXY average volumetric flow ~12 mm^3/s + 240s warm-up & auto bed level
  const avgVolFlowMm3PerSec = input.preset.layerHeightMm >= 0.2 ? 13.5 : 9.5;
  const estimatedTimeSec = Math.round(240 + effectiveExtrudedMm3 / avgVolFlowMm3PerSec + layerCount * 1.4);

  const temps = filamentTemps(input.preset.filament);
  const dryRunGcode = [
    `; generated by BuilderFlow Offline Estimator (Elegoo Centauri 2)`,
    `; revision = ${input.revision.id}`,
    `; parts = ${selectedParts.map((p) => p.id).join(', ')}`,
    `; excluded_non_printable = ${input.revision.parts.filter((p) => !p.printable).map((p) => p.id).join(', ') || 'none'}`,
    `; printer_model = ${input.preset.printer}`,
    `; filament_type = ${input.preset.filament}`,
    `; layer_height = ${input.preset.layerHeightMm}`,
    `; wall_loops = ${input.preset.wallLoops}`,
    `; sparse_infill_density = ${input.preset.infillPercent}%`,
    `; total layer number: ${layerCount}`,
    `; total filament used [g] = ${filamentGrams}`,
    `; total filament used [mm] = ${Math.round(filamentMeters * 1000)}`,
    `; estimated printing time (normal mode) = ${Math.floor(estimatedTimeSec / 3600)}h ${Math.floor((estimatedTimeSec % 3600) / 60)}m ${estimatedTimeSec % 60}s`,
    `M140 S${temps.bed} ; set bed temp`,
    `M104 S${temps.nozzle} ; set nozzle temp`,
    `G28 ; home all axes`,
    `M190 S${temps.bed} ; wait for bed`,
    `M109 S${temps.nozzle} ; wait for nozzle`,
    `; --- DRY-RUN ESTIMATE ONLY: Install OrcaSlicer / ElegooSlicer for physical toolpaths ---`,
    `M104 S0`,
    `M140 S0`,
    `M84`,
    '',
  ].join('\n');

  await fs.writeFile(gcodePath, dryRunGcode, 'utf8');

  return {
    id: sliceId,
    revisionId: input.revision.id,
    partIds: selectedParts.map((p) => p.id),
    createdAt: new Date().toISOString(),
    preset: input.preset,
    engine: 'estimator',
    gcodePath,
    estimatedTimeSec,
    filamentGrams,
    filamentMeters,
    layerCount,
    warnings,
    bedClearConfirmed: false,
    approvedForPrint: false,
  };
}
