import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { evaluateScultaAssembly, type ScultaEvalOutput } from './sculta.js';
import type { BuildVolumeMm, PartMetadataOverride, PartRole } from '../types.js';

const execFileAsync = promisify(execFile);

export interface ExternalImportInput {
  /** Absolute path to a .glb, .stl, .obj, .step, .stp, or SolidCraft .sc file */
  filePath: string;
  partId: string;
  role: PartRole;
  label?: string;
  material?: string;
  notes?: string;
  outputDir: string;
  buildVolumeMm?: BuildVolumeMm;
}

/**
 * Pluggable SolidCraft & external CAD import adapter.
 *
 * - For `.glb`, `.stl`, `.obj`: loads directly into Sculta via in-memory `insertAsset`
 *   so imported KiCad PCBs, McMaster-Carr hardware meshes, or SolidCraft exports participate
 *   in full multi-part assemblies, clearance checks, and explode views.
 * - For SolidCraft `.sc` / `.solidcraft` or `.step` files: checks if `solidcraft` or
 *   `sculta-cad` CLI is installed locally to convert to `.glb`/`.stl` offline.
 */
export async function importExternalModel(input: ExternalImportInput): Promise<ScultaEvalOutput> {
  const ext = path.extname(input.filePath).toLowerCase();
  const baseName = path.basename(input.filePath);
  const safeVar = input.partId.replace(/[^a-zA-Z0-9_]/g, '_');

  let meshPath = input.filePath;

  if (ext === '.sc' || ext === '.solidcraft') {
    const converted = path.join(input.outputDir, `${safeVar}.stl`);
    await fs.mkdir(input.outputDir, { recursive: true });
    try {
      await execFileAsync('solidcraft', ['export', input.filePath, '--out', converted], { timeout: 30_000 });
      meshPath = converted;
    } catch {
      throw new Error(
        `SolidCraft CLI not found on PATH to convert ${baseName}. Export to .glb or .stl from SolidCraft (or install solidcraft CLI) and re-import.`,
      );
    }
  } else if (ext === '.step' || ext === '.stp') {
    const converted = path.join(input.outputDir, `${safeVar}.glb`);
    await fs.mkdir(input.outputDir, { recursive: true });
    let ok = false;
    for (const [cmd, args] of [
      ['backplane-step2glb', [input.filePath, converted]],
      ['sculta-cad', ['convert', input.filePath, converted]],
    ] as const) {
      try {
        await execFileAsync(cmd, [...args], { timeout: 30_000 });
        meshPath = converted;
        ok = true;
        break;
      } catch {
        // Try next converter
      }
    }
    if (!ok) {
      throw new Error(
        `No offline STEP converter (backplane-step2glb or sculta-cad) found on PATH for ${baseName}. Export .glb/.stl or install sculta-cad.`,
      );
    }
  } else if (!['.glb', '.stl', '.obj'].includes(ext)) {
    throw new Error(`Unsupported import format "${ext}". Supported: .glb, .stl, .obj, .step/.stp, .sc/.solidcraft.`);
  }

  const assetBytes = new Uint8Array(await fs.readFile(meshPath));
  const assetName = path.basename(meshPath);

  const overrides: Record<string, PartMetadataOverride> = {
    [safeVar]: {
      id: safeVar,
      role: input.role,
      label: input.label,
      material: input.material,
      notes: input.notes ?? `Imported from ${baseName}`,
    },
  };

  const script = `units("mm")\n${safeVar} = load("${assetName}")\n`;

  return evaluateScultaAssembly({
    code: script,
    outputDir: input.outputDir,
    buildVolumeMm: input.buildVolumeMm,
    partOverrides: overrides,
    assets: { [assetName]: assetBytes },
    strict: false,
  });
}
