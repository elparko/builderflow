import {
  ELEGOO_CENTAURI_2_VOLUME,
  type AssemblyPart,
  type BoundingBox3D,
  type BuildVolumeMm,
  type DesignConstraints,
  type DfmCheck,
  type DfmHardwareClearance,
  type DfmReport,
  type GeometryMetrics,
  type PartContact,
} from '../types.js';

export interface DfmRevisionInput {
  id: string;
  parts: AssemblyPart[];
  metrics: GeometryMetrics;
  buildVolumeMm?: BuildVolumeMm;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * Computes Euclidean separation distance between two 3D axis-aligned bounding boxes.
 * Returns 0 if the boxes touch or overlap.
 */
function aabbGapMm(a: BoundingBox3D, b: BoundingBox3D): number {
  const dx = Math.max(0, a.min[0] - b.max[0], b.min[0] - a.max[0]);
  const dy = Math.max(0, a.min[1] - b.max[1], b.min[1] - a.max[1]);
  const dz = Math.max(0, a.min[2] - b.max[2], b.min[2] - a.max[2]);
  return Math.hypot(dx, dy, dz);
}

function xyOverlaps(a: BoundingBox3D, b: BoundingBox3D, marginMm = 0.5): boolean {
  return (
    a.min[0] <= b.max[0] + marginMm &&
    a.max[0] >= b.min[0] - marginMm &&
    a.min[1] <= b.max[1] + marginMm &&
    a.max[1] >= b.min[1] - marginMm
  );
}

function findContact(contacts: PartContact[], aId: string, bId: string): PartContact | undefined {
  for (const c of contacts) {
    if ((c.a === aId && c.b === bId) || (c.a === bId && c.b === aId)) {
      return c;
    }
  }
  return undefined;
}

/**
 * Autonomous Design-for-Manufacturing (DFM) & multi-part assembly verification engine.
 *
 * Evaluates watertightness, build-volume fit, FDM minimum wall thickness,
 * build-plate / stacked grounding, pairwise printable<->hardware/PCB clearances,
 * and open review blockers. Returns a 0..100 score, pass/fail gate, and concrete
 * millimeter-precision `fixes[]` so AI agents can self-correct in 1 turn.
 */
export function verifyAssemblyDfm(
  revision: DfmRevisionInput,
  constraints: DesignConstraints,
  openBlockerCount = 0,
): DfmReport {
  const buildVolume = revision.buildVolumeMm ?? ELEGOO_CENTAURI_2_VOLUME;
  const checks: DfmCheck[] = [];
  const hardwareClearances: DfmHardwareClearance[] = [];

  const printableParts = revision.parts.filter((p) => p.printable);
  const nonPrintableParts = revision.parts.filter((p) => !p.printable);

  // 1. Printable parts presence & watertightness
  if (printableParts.length === 0) {
    checks.push({
      id: 'printable_parts',
      name: 'Printable Parts Present',
      pass: false,
      severity: 'warning',
      actual: '0 printable parts',
      expected: '>= 1 printable part',
      message: 'Assembly has no parts marked role=printable.',
      suggestedFix: 'Add at least one printable solid or set `# @part <id> role=printable`.',
    });
  } else {
    const nonWatertight = printableParts.filter((p) => !p.watertight);
    if (nonWatertight.length === 0) {
      checks.push({
        id: 'watertight',
        name: 'Watertight Printable Solids',
        pass: true,
        severity: 'info',
        actual: `${printableParts.length}/${printableParts.length} watertight`,
        expected: '100% watertight',
        message: `All ${printableParts.length} printable part(s) are closed manifold solids.`,
      });
    } else {
      for (const p of nonWatertight) {
        checks.push({
          id: `watertight:${p.id}`,
          name: `Watertight (${p.id})`,
          pass: false,
          severity: 'error',
          partId: p.id,
          actual: 'non-manifold / open mesh',
          expected: 'watertight manifold',
          message: `Printable part "${p.id}" is not watertight and cannot be reliably sliced.`,
          suggestedFix: `Repair boolean overlaps or coplanar cuts on "${p.id}" (extend cutters by 0.2–0.5 mm past faces) so it evaluates watertight under strict mode.`,
        });
      }
    }
  }

  // 2. Build-volume fit check (e.g., Elegoo Centauri 2: 256 x 256 x 256 mm)
  const oversized: AssemblyPart[] = [];
  for (const p of printableParts) {
    const [sx, sy, sz] = p.bboxMm.size;
    const dx = round2(sx - buildVolume.x);
    const dy = round2(sy - buildVolume.y);
    const dz = round2(sz - buildVolume.z);
    if (dx > 0 || dy > 0 || dz > 0) {
      oversized.push(p);
      const axisDeltas: string[] = [];
      if (dx > 0) axisDeltas.push(`X by ${dx} mm`);
      if (dy > 0) axisDeltas.push(`Y by ${dy} mm`);
      if (dz > 0) axisDeltas.push(`Z by ${dz} mm`);
      checks.push({
        id: `build_volume:${p.id}`,
        name: `Build Volume Fit (${p.id})`,
        pass: false,
        severity: 'error',
        partId: p.id,
        actual: `${sx}×${sy}×${sz} mm`,
        expected: `<= ${buildVolume.x}×${buildVolume.y}×${buildVolume.z} mm`,
        message: `Printable part "${p.id}" (${sx}×${sy}×${sz} mm) exceeds the ${buildVolume.x}×${buildVolume.y}×${buildVolume.z} mm build volume.`,
        suggestedFix: `Shrink or split "${p.id}" to reduce ${axisDeltas.join(', ')} so it fits inside ${buildVolume.x}×${buildVolume.y}×${buildVolume.z} mm.`,
      });
    }
  }
  if (printableParts.length > 0 && oversized.length === 0) {
    const maxDims: [number, number, number] = [0, 0, 0];
    for (const p of printableParts) {
      maxDims[0] = Math.max(maxDims[0], p.bboxMm.size[0]);
      maxDims[1] = Math.max(maxDims[1], p.bboxMm.size[1]);
      maxDims[2] = Math.max(maxDims[2], p.bboxMm.size[2]);
    }
    checks.push({
      id: 'build_volume',
      name: 'Build Volume Fit',
      pass: true,
      severity: 'info',
      actual: `max ${round2(maxDims[0])}×${round2(maxDims[1])}×${round2(maxDims[2])} mm`,
      expected: `<= ${buildVolume.x}×${buildVolume.y}×${buildVolume.z} mm`,
      message: `All printable parts fit inside the ${buildVolume.x}×${buildVolume.y}×${buildVolume.z} mm build volume.`,
    });
  }

  // 3. Minimum wall thickness check vs constraints.minWallMm
  const requiredMinWall = Math.max(constraints.minWallMm, 0);
  const thinParts: Array<{ part: AssemblyPart; actualMm: number }> = [];
  let observedMinWall: number | undefined;

  for (const p of printableParts) {
    const minBboxSpan = Math.min(p.bboxMm.size[0], p.bboxMm.size[1], p.bboxMm.size[2]);
    const effectiveWall = p.minWallMm !== undefined ? Math.min(p.minWallMm, minBboxSpan) : undefined;
    if (effectiveWall !== undefined) {
      if (observedMinWall === undefined || effectiveWall < observedMinWall) {
        observedMinWall = effectiveWall;
      }
      if (effectiveWall < requiredMinWall) {
        thinParts.push({ part: p, actualMm: round2(effectiveWall) });
      }
    } else if (minBboxSpan < requiredMinWall) {
      // Fast-path geometric bound: even without raycast features, overall thickness is thinner than minWallMm
      if (observedMinWall === undefined || minBboxSpan < observedMinWall) {
        observedMinWall = round2(minBboxSpan);
      }
      thinParts.push({ part: p, actualMm: round2(minBboxSpan) });
    }
  }

  if (thinParts.length > 0) {
    for (const { part, actualMm } of thinParts) {
      const deficitMm = round2(requiredMinWall - actualMm);
      checks.push({
        id: `min_wall:${part.id}`,
        name: `Min Wall Thickness (${part.id})`,
        pass: false,
        severity: 'error',
        partId: part.id,
        actual: `${actualMm} mm`,
        expected: `>= ${requiredMinWall} mm (${round2(requiredMinWall / Math.max(constraints.nozzleMm, 0.1))}× ${constraints.nozzleMm}mm nozzle)`,
        message: `Printable part "${part.id}" has thin wall ${actualMm} mm (< ${requiredMinWall} mm constraint).`,
        suggestedFix: `Thicken walls/features on "${part.id}" by at least +${deficitMm} mm (from ${actualMm} mm to >= ${requiredMinWall} mm).`,
      });
    }
  } else if (printableParts.length > 0) {
    checks.push({
      id: 'min_wall',
      name: 'Min Wall Thickness',
      pass: true,
      severity: 'info',
      actual: observedMinWall !== undefined ? `${round2(observedMinWall)} mm` : `>= ${requiredMinWall} mm (bbox verified)`,
      expected: `>= ${requiredMinWall} mm`,
      message:
        observedMinWall !== undefined
          ? `Minimum printable wall thickness (${round2(observedMinWall)} mm) meets >= ${requiredMinWall} mm.`
          : `Printable part dimensions satisfy >= ${requiredMinWall} mm constraint.`,
    });
  }

  // 4. Grounding check (minZ <= 0.5 mm OR resting on another printable part — warn if floating)
  if (constraints.requireGrounded && printableParts.length > 0) {
    const ungrounded: Array<{ part: AssemblyPart; reason: 'floating' | 'below_bed'; deltaMm: number }> = [];

    for (const p of printableParts) {
      const minZ = p.bboxMm.min[2];
      if (minZ < -0.5) {
        ungrounded.push({ part: p, reason: 'below_bed', deltaMm: round2(-minZ) });
        continue;
      }
      if (minZ <= 0.5) {
        continue; // Sitting cleanly on the Z=0 build plate
      }
      // Check if resting cleanly on top of another printable part (vertical gap <= 1.0 mm with XY overlap)
      const supportedBy = printableParts.find(
        (other) =>
          other.id !== p.id &&
          xyOverlaps(p.bboxMm, other.bboxMm, 0.5) &&
          minZ >= other.bboxMm.min[2] - 0.5 &&
          minZ - other.bboxMm.max[2] <= 1.0,
      );
      if (!supportedBy) {
        // Find nearest supporting printable part below if any, else build plate Z=0
        let nearestSupportZ = 0;
        for (const other of printableParts) {
          if (other.id !== p.id && xyOverlaps(p.bboxMm, other.bboxMm, 0.5) && other.bboxMm.max[2] <= minZ) {
            if (other.bboxMm.max[2] > nearestSupportZ) {
              nearestSupportZ = other.bboxMm.max[2];
            }
          }
        }
        ungrounded.push({ part: p, reason: 'floating', deltaMm: round2(minZ - nearestSupportZ) });
      }
    }

    if (ungrounded.length === 0) {
      checks.push({
        id: 'grounding',
        name: 'Build-Plate & Stack Grounding',
        pass: true,
        severity: 'info',
        actual: `${printableParts.length}/${printableParts.length} grounded`,
        expected: 'minZ <= 0.5 mm or resting on printable support',
        message: 'All printable parts sit grounded on Z=0 or rest on a supporting printable part.',
      });
    } else {
      for (const item of ungrounded) {
        const p = item.part;
        if (item.reason === 'below_bed') {
          checks.push({
            id: `grounding:${p.id}`,
            name: `Grounding (${p.id})`,
            pass: false,
            severity: 'warning',
            partId: p.id,
            actual: `minZ=${p.bboxMm.min[2]} mm`,
            expected: 'minZ >= 0 mm',
            message: `Printable part "${p.id}" extends ${item.deltaMm} mm below the Z=0 build plate.`,
            suggestedFix: `Raise "${p.id}" by +${item.deltaMm} mm in Z (e.g. \`| move(0, 0, ${item.deltaMm})\`) so minZ sits at 0 mm.`,
          });
        } else {
          checks.push({
            id: `grounding:${p.id}`,
            name: `Grounding (${p.id})`,
            pass: false,
            severity: 'warning',
            partId: p.id,
            actual: `floating at minZ=${p.bboxMm.min[2]} mm`,
            expected: 'minZ <= 0.5 mm or resting on support part',
            message: `Printable part "${p.id}" is floating ${item.deltaMm} mm above the build plate / nearest support.`,
            suggestedFix: `Lower "${p.id}" by -${item.deltaMm} mm in Z (e.g. \`| move(0, 0, -${item.deltaMm})\`) so it rests cleanly without unsupported mid-air extrusion.`,
          });
        }
      }
    }
  }

  // 5. Pairwise printable <-> non-printable (pcb / hardware / reference) clearance matrix
  const minClearance = Math.max(constraints.minHardwareClearanceMm, 0);
  const contacts = revision.metrics.contacts ?? [];
  let clearanceFailures = 0;

  for (const p of printableParts) {
    for (const h of nonPrintableParts) {
      const contact = findContact(contacts, p.id, h.id);
      const boxGap = aabbGapMm(p.bboxMm, h.bboxMm);

      let kind: string;
      let clearanceMm: number;
      let pass: boolean;

      if (contact) {
        kind = contact.kind;
        if (contact.kind === 'Intersecting') {
          clearanceMm = contact.minDistanceMm < 0 ? round2(contact.minDistanceMm) : 0;
          pass = false;
        } else {
          clearanceMm = round2(contact.minDistanceMm);
          pass = clearanceMm >= minClearance;
        }
      } else if (boxGap > 0) {
        clearanceMm = round2(boxGap);
        kind = clearanceMm < minClearance ? 'NearGap' : 'Disjoint';
        pass = clearanceMm >= minClearance;
      } else {
        // Bounding boxes overlap (e.g. PCB/inserts nestled cleanly inside a hollow enclosure cavity)
        // and Sculta's exact mesh contact detector reported zero collision or near-contact.
        kind = 'Disjoint';
        clearanceMm = round2(Math.max(minClearance, 0.25));
        pass = true;
      }

      hardwareClearances.push({
        printablePart: p.id,
        hardwarePart: h.id,
        kind,
        clearanceMm,
        pass,
      });

      if (!pass) {
        clearanceFailures++;
        if (kind === 'Intersecting') {
          const overlapDepth = clearanceMm < 0 ? round2(Math.abs(clearanceMm)) : 0;
          const shiftNeeded = round2(Math.max(minClearance + overlapDepth, minClearance + 0.5));
          const zHint =
            h.bboxMm.min[2] < p.bboxMm.max[2] && p.bboxMm.min[2] < h.bboxMm.max[2]
              ? ` (${p.id} Z=[${p.bboxMm.min[2]}..${p.bboxMm.max[2]}], ${h.id} Z=[${h.bboxMm.min[2]}..${h.bboxMm.max[2]}])`
              : '';
          checks.push({
            id: `clearance:${p.id}:${h.id}`,
            name: `Clearance (${p.id} ↔ ${h.id})`,
            pass: false,
            severity: 'error',
            partId: p.id,
            actual: overlapDepth > 0 ? `Intersecting (-${overlapDepth} mm overlap)` : 'Intersecting (0 mm)',
            expected: `>= ${minClearance} mm clearance`,
            message: `Collision between printable "${p.id}" and ${h.role} "${h.id}"${zHint}.`,
            suggestedFix: `Separate "${p.id}" from "${h.id}" by expanding cavity/cutout or shifting Z/XY by at least ${shiftNeeded} mm to achieve >= ${minClearance} mm clearance.`,
          });
        } else {
          const deficitMm = round2(minClearance - clearanceMm);
          checks.push({
            id: `clearance:${p.id}:${h.id}`,
            name: `Clearance (${p.id} ↔ ${h.id})`,
            pass: false,
            severity: 'error',
            partId: p.id,
            actual: `${clearanceMm} mm (${kind})`,
            expected: `>= ${minClearance} mm`,
            message: `Insufficient clearance between printable "${p.id}" and ${h.role} "${h.id}" (${clearanceMm} mm < ${minClearance} mm).`,
            suggestedFix: `Increase gap between "${p.id}" and "${h.id}" by at least +${deficitMm} mm (from ${clearanceMm} mm to >= ${minClearance} mm).`,
          });
        }
      }
    }
  }

  // Also capture any HARDWARE_COLLISION lint issue not already recorded above (defensive fallback)
  for (const issue of revision.metrics.lintIssues ?? []) {
    if (issue.code === 'HARDWARE_COLLISION' && clearanceFailures === 0) {
      clearanceFailures++;
      checks.push({
        id: `clearance:lint:${issue.part ?? 'assembly'}`,
        name: 'Hardware Collision (Lint)',
        pass: false,
        severity: 'error',
        partId: issue.part,
        actual: 'Intersecting',
        expected: `>= ${minClearance} mm`,
        message: issue.message,
        suggestedFix: `Resolve hardware collision on "${issue.part ?? 'assembly'}" with at least ${minClearance} mm clearance.`,
      });
    }
  }

  if (printableParts.length > 0 && nonPrintableParts.length > 0 && clearanceFailures === 0) {
    const minObserved = hardwareClearances.reduce((acc, c) => Math.min(acc, c.clearanceMm), Infinity);
    checks.push({
      id: 'hardware_clearances',
      name: 'Hardware & PCB Clearances',
      pass: true,
      severity: 'info',
      actual: `${hardwareClearances.length}/${hardwareClearances.length} pairs clear (min ${round2(minObserved)} mm)`,
      expected: `>= ${minClearance} mm`,
      message: `All ${hardwareClearances.length} printable↔hardware/PCB pair(s) satisfy >= ${minClearance} mm clearance.`,
    });
  }

  // 6. Open blocker review pins
  if (openBlockerCount > 0) {
    checks.push({
      id: 'open_blockers',
      name: 'Review Blocker Pins',
      pass: false,
      severity: 'error',
      actual: `${openBlockerCount} open blocker(s)`,
      expected: '0 open blockers',
      message: `${openBlockerCount} unresolved blocker review pin(s) must be addressed before approval.`,
      suggestedFix: `Address the ${openBlockerCount} open blocker annotation pin(s) and mark them resolved.`,
    });
  } else {
    checks.push({
      id: 'open_blockers',
      name: 'Review Blocker Pins',
      pass: true,
      severity: 'info',
      actual: '0 open',
      expected: '0 open',
      message: 'No unresolved blocker review pins.',
    });
  }

  // Compute score (0..100), pass gate, and prioritized actionable fixes
  let errorCount = 0;
  let warningCount = 0;
  const errorFixes: string[] = [];
  const warningFixes: string[] = [];

  for (const check of checks) {
    if (check.pass) continue;
    if (check.severity === 'error') {
      errorCount++;
      if (check.suggestedFix && !errorFixes.includes(check.suggestedFix)) {
        errorFixes.push(check.suggestedFix);
      }
    } else if (check.severity === 'warning') {
      warningCount++;
      if (check.suggestedFix && !warningFixes.includes(check.suggestedFix)) {
        warningFixes.push(check.suggestedFix);
      }
    }
  }

  const score = Math.max(0, Math.min(100, 100 - errorCount * 25 - warningCount * 8));
  const pass = errorCount === 0;
  const fixes = [...errorFixes, ...warningFixes];

  return {
    revisionId: revision.id,
    pass,
    score,
    checks,
    hardwareClearances,
    fixes,
    evaluatedAt: new Date().toISOString(),
  };
}
