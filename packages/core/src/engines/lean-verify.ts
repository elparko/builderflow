import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { DesignRevision, DfmCheck, DfmReport } from '../types.js';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

export interface LeanVerifyChecks {
  assemblyVerified?: boolean;
  safetyGateVerified?: boolean;
  pcbDatumVerified?: boolean;
  fitVerified?: boolean;
  toleranceVerified?: boolean;
}

export interface LeanDynamicSpec {
  revision: string;
  envXUm: number;
  envYUm: number;
  envZUm: number;
  minWallUm: number;
  minHardwareClearanceUm: number;
  collisionCount: number;
  watertight: boolean;
  openBlockers: number;
}

export interface LeanVerifyOptions {
  binaryPath?: string;
  timeoutMs?: number;
  dynamicSpec?: LeanDynamicSpec;
}

export interface LeanVerifyCertificate {
  ok: boolean;
  leanVersion?: string;
  revision?: string;
  mode?: 'static' | 'dynamic';
  theorems: string[];
  theoremCount: number;
  sorryCount: number;
  checks?: LeanVerifyChecks;
  error?: string;
}

export type LeanVerifyStatus = 'verified' | 'unregistered' | 'failed' | 'unavailable';

export interface LeanVerifyResult extends LeanVerifyCertificate {
  status: LeanVerifyStatus;
  binaryPath: string | null;
}

export const LEAN_DFM_CHECK_ID = 'lean_formal_fit';

/**
 * Locates the compiled `builderflow-verify` binary relative to `@builderflow/core`
 * (or via `BUILDERFLOW_VERIFY_LEAN_BIN`). Returns `null` if not built on this host.
 */
export function resolveLeanVerifyBinary(overridePath?: string): string | null {
  const candidates = [
    overridePath,
    process.env.BUILDERFLOW_VERIFY_LEAN_BIN,
    path.resolve(__dirname, '../../../verify-lean/.lake/build/bin/builderflow-verify'),
    path.resolve(__dirname, '../../../../verify-lean/.lake/build/bin/builderflow-verify'),
    path.resolve(process.cwd(), 'packages/verify-lean/.lake/build/bin/builderflow-verify'),
  ].filter((p): p is string => Boolean(p && p.trim()));

  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // ignore stat errors and continue searching
    }
  }
  return null;
}

/**
 * Extracts exact integer-micron metrics from a revision and optional DFM report
 * so Lean 4 can dynamically evaluate formally verified predicates on any revision.
 */
export function extractLeanDynamicSpec(
  rev: Pick<DesignRevision, 'id' | 'parts' | 'metrics'>,
  dfmReport?: Pick<DfmReport, 'hardwareClearances'> | null,
  openBlockers = 0,
  fallbackMinClearanceMm = 0.25,
): LeanDynamicSpec {
  const [sx, sy, sz] = rev.metrics.bboxMm.size;
  const printableParts = rev.parts.filter((p) => p.printable);

  let minWallMm = 0;
  if (printableParts.length > 0) {
    let observed = Infinity;
    for (const p of printableParts) {
      const minBboxSpan = Math.min(p.bboxMm.size[0], p.bboxMm.size[1], p.bboxMm.size[2]);
      const effectiveWall = p.minWallMm !== undefined ? Math.min(p.minWallMm, minBboxSpan) : minBboxSpan;
      if (effectiveWall < observed) {
        observed = effectiveWall;
      }
    }
    minWallMm = Number.isFinite(observed) ? observed : 0;
  }

  const clearances = dfmReport?.hardwareClearances ?? [];
  let minHardwareClearanceMm: number;
  if (clearances.length > 0) {
    minHardwareClearanceMm = clearances.reduce((acc, c) => Math.min(acc, c.clearanceMm), Infinity);
  } else {
    minHardwareClearanceMm = Math.max(fallbackMinClearanceMm, 0.25);
  }

  const lintCollisions = (rev.metrics.lintIssues ?? []).filter(
    (it) => it.code === 'HARDWARE_COLLISION',
  ).length;
  const contactCollisions =
    clearances.length > 0
      ? clearances.filter((c) => c.kind === 'Intersecting').length
      : (rev.metrics.contacts ?? []).filter((c) => c.kind === 'Intersecting').length;
  const collisionCount = Math.max(lintCollisions, contactCollisions);

  const watertight =
    Boolean(rev.metrics.watertight) && printableParts.every((p) => p.watertight);

  return {
    revision: rev.id,
    envXUm: Math.round(sx * 1000),
    envYUm: Math.round(sy * 1000),
    envZUm: Math.round(sz * 1000),
    minWallUm: Math.round(minWallMm * 1000),
    minHardwareClearanceUm: Math.round(minHardwareClearanceMm * 1000),
    collisionCount,
    watertight,
    openBlockers: Math.max(0, Math.round(openBlockers)),
  };
}

function isLeanDynamicSpec(value: LeanVerifyOptions | LeanDynamicSpec): value is LeanDynamicSpec {
  return 'envXUm' in value && 'minWallUm' in value;
}

/**
 * Runs the Lean 4 formal verifier (`builderflow-verify`).
 * When a `dynamicSpec` is provided, writes it to a temporary JSON file (cleaned up
 * in `finally`) and invokes `builderflow-verify --spec-json <tmpfile>` so every
 * new revision is verified automatically against the proved Lean 4 predicates.
 */
export async function runLeanVerify(
  revisionId: string,
  optionsOrSpec: LeanVerifyOptions | LeanDynamicSpec = {},
): Promise<LeanVerifyResult> {
  const options: LeanVerifyOptions = isLeanDynamicSpec(optionsOrSpec)
    ? { dynamicSpec: optionsOrSpec }
    : optionsOrSpec;
  const dynamicSpec = options.dynamicSpec;
  const cleanRev = revisionId.trim();
  if (!/^[a-zA-Z0-9._-]+$/.test(cleanRev)) {
    return {
      status: 'failed',
      ok: false,
      revision: cleanRev,
      theorems: [],
      theoremCount: 0,
      sorryCount: 0,
      error: `Invalid revision identifier: ${cleanRev}`,
      binaryPath: null,
    };
  }

  const binaryPath = resolveLeanVerifyBinary(options.binaryPath);
  if (!binaryPath) {
    return {
      status: 'unavailable',
      ok: false,
      revision: cleanRev,
      theorems: [],
      theoremCount: 0,
      sorryCount: 0,
      error: 'Lean 4 verifier binary (builderflow-verify) is not built on this host.',
      binaryPath: null,
    };
  }

  const parseCert = (raw: string): LeanVerifyCertificate | null => {
    try {
      const parsed = JSON.parse(raw.trim()) as Partial<LeanVerifyCertificate>;
      const theorems = Array.isArray(parsed.theorems)
        ? parsed.theorems.filter((t): t is string => typeof t === 'string')
        : [];
      return {
        ok: Boolean(parsed.ok),
        leanVersion: typeof parsed.leanVersion === 'string' ? parsed.leanVersion : undefined,
        revision: typeof parsed.revision === 'string' ? parsed.revision : cleanRev,
        mode: parsed.mode === 'dynamic' || parsed.mode === 'static' ? parsed.mode : undefined,
        theorems,
        theoremCount: typeof parsed.theoremCount === 'number' ? parsed.theoremCount : theorems.length,
        sorryCount: typeof parsed.sorryCount === 'number' ? parsed.sorryCount : 0,
        checks: parsed.checks,
        error: typeof parsed.error === 'string' ? parsed.error : undefined,
      };
    } catch {
      return null;
    }
  };

  const classify = (cert: LeanVerifyCertificate): LeanVerifyResult => {
    if (
      cert.ok &&
      cert.sorryCount === 0 &&
      cert.checks?.fitVerified !== false &&
      cert.checks?.assemblyVerified !== false &&
      cert.checks?.safetyGateVerified !== false &&
      cert.checks?.pcbDatumVerified !== false &&
      cert.checks?.toleranceVerified !== false
    ) {
      return { ...cert, status: 'verified', binaryPath };
    }
    if (cert.error && cert.error.toLowerCase().includes('no formal assemblyspec registered')) {
      return { ...cert, status: 'unregistered', binaryPath };
    }
    return { ...cert, status: 'failed', binaryPath };
  };

  let tmpSpecPath: string | null = null;
  try {
    let args: string[];
    if (dynamicSpec) {
      tmpSpecPath = path.join(os.tmpdir(), `builderflow-lean-spec-${crypto.randomUUID()}.json`);
      const payload: LeanDynamicSpec = {
        ...dynamicSpec,
        revision: dynamicSpec.revision || cleanRev,
      };
      await fs.promises.writeFile(tmpSpecPath, JSON.stringify(payload), 'utf8');
      args = ['--spec-json', tmpSpecPath];
    } else {
      args = ['--check-rev', cleanRev];
    }

    const { stdout } = await execFileAsync(binaryPath, args, {
      timeout: options.timeoutMs ?? 10_000,
      maxBuffer: 1024 * 1024,
    });
    const cert = parseCert(stdout);
    if (!cert) {
      return {
        status: 'failed',
        ok: false,
        revision: cleanRev,
        theorems: [],
        theoremCount: 0,
        sorryCount: 0,
        error: 'Failed to parse JSON output from builderflow-verify.',
        binaryPath,
      };
    }
    return classify(cert);
  } catch (err) {
    const execErr = err as { code?: string; stdout?: string; stderr?: string; message?: string };
    if (execErr.stdout) {
      const cert = parseCert(execErr.stdout);
      if (cert) {
        return classify(cert);
      }
    }
    if (execErr.code === 'ENOENT') {
      return {
        status: 'unavailable',
        ok: false,
        revision: cleanRev,
        theorems: [],
        theoremCount: 0,
        sorryCount: 0,
        error: 'Lean 4 verifier binary (builderflow-verify) could not be executed.',
        binaryPath,
      };
    }
    return {
      status: 'failed',
      ok: false,
      revision: cleanRev,
      theorems: [],
      theoremCount: 0,
      sorryCount: 0,
      error: execErr.stderr?.trim() || execErr.message || String(err),
      binaryPath,
    };
  } finally {
    if (tmpSpecPath) {
      try {
        await fs.promises.rm(tmpSpecPath, { force: true });
      } catch {
        // ignore cleanup errors
      }
    }
  }
}

/**
 * Converts a `LeanVerifyResult` into a `DfmCheck` entry suitable for display
 * directly inside BuilderFlow's DFM panel alongside wall thickness and collisions.
 */
export function leanResultToDfmCheck(result: LeanVerifyResult): DfmCheck {
  if (result.status === 'verified') {
    const c = result.checks ?? {};
    const statusLabel =
      c.fitVerified && c.assemblyVerified && c.safetyGateVerified && c.pcbDatumVerified
        ? c.toleranceVerified === false
          ? 'fit/assembly/safety/datum OK'
          : 'fit/assembly/safety/datum/tol OK'
        : 'verified';
    return {
      id: LEAN_DFM_CHECK_ID,
      name: 'Lean 4 Formal Fit & Safety Proof',
      pass: true,
      severity: 'info',
      actual: `${result.theoremCount} theorems (${statusLabel})`,
      expected: 'all theorems proved, 0 sorry',
      message: `Lean 4${result.leanVersion ? ` ${result.leanVersion}` : ''} verified ${result.revision ?? 'revision'}${result.mode ? ` [${result.mode}]` : ''}: ${result.theoremCount} theorems proved, ${result.sorryCount} sorry (fit=${Boolean(c.fitVerified)}, assembly=${Boolean(c.assemblyVerified)}, safety=${Boolean(c.safetyGateVerified)}, datum=${Boolean(c.pcbDatumVerified)}, tolerance=${Boolean(c.toleranceVerified)}).`,
    };
  }

  if (result.status === 'unavailable') {
    return {
      id: LEAN_DFM_CHECK_ID,
      name: 'Lean 4 Formal Fit & Safety Proof',
      pass: false,
      severity: 'warning',
      actual: 'verifier unavailable',
      expected: 'builderflow-verify binary built',
      message: result.error ?? 'Lean 4 verifier binary is not built on this host; skipped formal proof check.',
      suggestedFix: 'Run `npm run verify:lean` to build and execute the Lean 4 proof package.',
    };
  }

  if (result.status === 'unregistered') {
    return {
      id: LEAN_DFM_CHECK_ID,
      name: 'Lean 4 Formal Fit & Safety Proof',
      pass: false,
      severity: 'warning',
      actual: `no formal spec (${result.revision ?? 'unknown'})`,
      expected: 'registered AssemblySpec & AssemblyFitSpec',
      message: result.error ?? `No formal Lean 4 fit spec registered for revision "${result.revision ?? 'unknown'}".`,
      suggestedFix: `Register an AssemblySpec and AssemblyFitSpec for "${result.revision ?? 'unknown'}" in packages/verify-lean/BuilderFlow/.`,
    };
  }

  return {
    id: LEAN_DFM_CHECK_ID,
    name: 'Lean 4 Formal Fit & Safety Proof',
    pass: false,
    severity: 'error',
    actual:
      result.sorryCount > 0
        ? `${result.sorryCount} sorry / proof incomplete`
        : 'proof verification failed',
    expected: 'fit/assembly/safety/datum OK, 0 sorry',
    message: result.error ?? `Lean 4 formal verification failed for revision "${result.revision ?? 'unknown'}".`,
    suggestedFix: 'Inspect `npm run verify:lean` output and resolve failing containment, non-overlap, seating, hole, or cutout checks.',
  };
}

/**
 * Replaces or appends the `lean_formal_fit` check on a `DfmReport` and recomputes
 * `pass`, `score`, and `fixes` using the same scoring rules as `verifyAssemblyDfm`.
 */
export function attachLeanDfmCheck(report: DfmReport, check: DfmCheck): DfmReport {
  const checks = [...report.checks.filter((c) => c.id !== LEAN_DFM_CHECK_ID), check];
  let errorCount = 0;
  let warningCount = 0;
  const errorFixes: string[] = [];
  const warningFixes: string[] = [];

  for (const item of checks) {
    if (item.pass) continue;
    if (item.severity === 'error') {
      errorCount++;
      if (item.suggestedFix && !errorFixes.includes(item.suggestedFix)) {
        errorFixes.push(item.suggestedFix);
      }
    } else if (item.severity === 'warning') {
      warningCount++;
      if (item.suggestedFix && !warningFixes.includes(item.suggestedFix)) {
        warningFixes.push(item.suggestedFix);
      }
    }
  }

  return {
    ...report,
    checks,
    pass: errorCount === 0,
    score: Math.max(0, Math.min(100, 100 - errorCount * 25 - warningCount * 8)),
    fixes: [...errorFixes, ...warningFixes],
  };
}
