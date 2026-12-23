import fs from 'node:fs/promises';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  DEFAULT_SLICE_PRESETS,
  HARDWARE_CATALOG,
  discoverCc2Printers,
  getScultaSpec,
  type DesignConstraints,
  type UiControlState,
} from '@builderflow/core';
import type { BuilderFlowRuntime } from './runtime.js';
import { loadPcbDimensions } from './pcb.js';

function jsonText(data: unknown): { content: Array<{ type: 'text'; text: string }> } {
  return {
    content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
  };
}

function compactJsonText(data: unknown): { content: Array<{ type: 'text'; text: string }> } {
  return {
    content: [{ type: 'text', text: JSON.stringify(data) }],
  };
}

function buildCompactHarnessContext(runtime: BuilderFlowRuntime) {
  const state = runtime.store.getState();
  const active = runtime.store.getActiveRevision();
  const telemetry = runtime.printer.getTelemetry();
  const openPins = state.annotations
    .filter((a) => a.status !== 'resolved')
    .slice(0, 12)
    .map((a) => ({
      id: a.id,
      partId: a.partId,
      sev: a.severity,
      posMm: a.positionMm,
      text: a.text.slice(0, 120),
    }));
  const unackAlerts = state.alerts
    .filter((a) => !a.acknowledged)
    .slice(0, 8)
    .map((a) => ({
      id: a.id,
      code: a.code,
      sev: a.severity,
      partId: a.partId,
      msg: a.message.slice(0, 120),
    }));

  const dfm = state.lastDfm;

  return {
    project: {
      id: state.id,
      name: state.name,
      activeRev: active?.id ?? null,
      revCount: state.revisions.length,
      evalMs: active?.evalMs,
      volumeMm: [state.buildVolumeMm.x, state.buildVolumeMm.y, state.buildVolumeMm.z],
    },
    constraints: state.constraints,
    parts: active
      ? active.parts.map((p) => ({
          id: p.id,
          role: p.role,
          sizeMm: p.bboxMm.size,
          centerMm: p.centerMm,
          ...(p.minWallMm !== undefined ? { minWallMm: p.minWallMm } : {}),
        }))
      : [],
    dfm: dfm
      ? {
          pass: dfm.pass,
          score: dfm.score,
          fixes: dfm.fixes,
        }
      : null,
    pins: openPins,
    alerts: unackAlerts,
    printer: {
      mode: telemetry.mode,
      status: telemetry.status,
      progress: telemetry.progressPercent,
      nozzleC: telemetry.nozzleTempC,
      bedC: telemetry.bedTempC,
      ...(telemetry.lastError ? { err: telemetry.lastError } : {}),
    },
  };
}

/**
 * Creates the unified BuilderFlow MCP Server consumed by t3code, Antigravity,
 * Claude Code, Codex, or any MCP-compatible agent.
 *
 * Designed for low token overhead and full end-to-end autonomy with explicit
 * human oversight & print-safety gates.
 */
export function createBuilderFlowMcpServer(runtime: BuilderFlowRuntime): McpServer {
  const server = new McpServer({
    name: 'builderflow',
    version: '0.1.0',
  });

  // ---------------------------------------------------------------------------
  // MCP Resources (read-only live harness context, active source, latest DFM)
  // ---------------------------------------------------------------------------
  server.resource(
    'harness-context',
    'builderflow://context',
    {
      description: 'Live compact BuilderFlow agent harness context (project, constraints, parts, DFM, pins, alerts, printer).',
      mimeType: 'application/json',
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: 'application/json',
          text: JSON.stringify(buildCompactHarnessContext(runtime)),
        },
      ],
    }),
  );

  server.resource(
    'active-source',
    'builderflow://source',
    {
      description: 'Active revision Sculta-Pipe (.sculta) source code.',
      mimeType: 'text/plain',
    },
    async (uri) => {
      const active = runtime.store.getActiveRevision();
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'text/plain',
            text: active?.sourceCode ?? '',
          },
        ],
      };
    },
  );

  server.resource(
    'latest-dfm',
    'builderflow://dfm',
    {
      description: 'Latest DFM verification report JSON for the active revision.',
      mimeType: 'application/json',
    },
    async (uri) => {
      let report = runtime.store.getState().lastDfm;
      if (!report && runtime.store.getActiveRevision()) {
        report = await runtime.store.verifyRevisionDfm();
      }
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: JSON.stringify(report ?? null),
          },
        ],
      };
    },
  );

  // ---------------------------------------------------------------------------
  // High-Leverage AI Agent Build Harness Tools
  // ---------------------------------------------------------------------------
  server.tool(
    'harness_context',
    '1-call compact agent bootstrap: project, constraints, parts table (id, role, sizeMm, centerMm), DFM scorecard, open pins, unack alerts, printer.',
    {},
    async () => compactJsonText(buildCompactHarnessContext(runtime)),
  );

  server.tool(
    'build_step',
    'Fused 1-turn build-verify-slice step: eval full code or surgical partEdit in fast-path, run DFM, auto-rollback on DFM fail if requested, optional autoSlice.',
    {
      code: z.string().optional().describe('Full Sculta script (omit if using partEdit or verify-only)'),
      partEdit: z
        .object({
          partId: z.string().min(1),
          code: z.string().min(1).describe('Sculta assignment for this part (e.g. "lid = box(40, 30, 5)")'),
          directive: z.string().optional().describe('Optional "# @part <id> ..." directive line'),
        })
        .optional()
        .describe('Surgical single-part replacement'),
      summary: z.string().optional().default('Agent build step').describe('Short change summary'),
      rollbackOnFail: z
        .boolean()
        .optional()
        .default(false)
        .describe('If true and DFM fails, discard candidate without modifying active revision'),
      autoSlice: z.boolean().optional().default(false).describe('Auto-slice printable parts when build succeeds'),
      presetId: z
        .enum(['cc2-pla-draft', 'cc2-pla-structural', 'cc2-petg-bracket', 'cc2-abs-enclosure'])
        .optional()
        .describe('Optional slice preset when autoSlice is true'),
      partIds: z.array(z.string()).optional().describe('Optional printable part subset for autoSlice'),
      focusPartId: z.string().nullable().optional().describe('Optional part ID to focus in Oversight UI'),
      strict: z.boolean().optional().default(true),
      commitGit: z.boolean().optional().default(false),
    },
    async ({ code, partEdit, summary, rollbackOnFail, autoSlice, presetId, partIds, focusPartId, strict, commitGit }) => {
      const res = await runtime.runDesignJob(
        'build_step',
        summary || 'MCP build_step',
        () =>
          runtime.store.runBuildStep({
            code,
            partEdit,
            summary,
            author: 'agent',
            agentClient: 'mcp',
            rollbackOnFail,
            autoSlice,
            presetId,
            partIds,
            focusPartId,
            strict,
            commitGit,
          }),
        'mcp',
      );

      return compactJsonText({
        ok: res.ok,
        rolledBack: res.rolledBack,
        revisionId: res.revisionId,
        activeRevisionId: res.activeRevisionId,
        evalMs: res.evalMs,
        dfm: {
          pass: res.dfm.pass,
          score: res.dfm.score,
          fixes: res.dfm.fixes,
          hardwareClearances: res.dfm.hardwareClearances,
        },
        changedParts: res.changedParts,
        ...(res.slice
          ? {
              slice: {
                id: res.slice.id,
                partIds: res.slice.partIds,
                estimatedTimeSec: res.slice.estimatedTimeSec,
                filamentGrams: res.slice.filamentGrams,
                layerCount: res.slice.layerCount,
                warnings: res.slice.warnings,
              },
            }
          : {}),
      });
    },
  );

  server.tool(
    'design_edit_part',
    'Surgically replace (or append) one named part in the active Sculta script, fast-eval, and verify DFM.',
    {
      partId: z.string().min(1).describe('Target part variable name'),
      code: z.string().min(1).describe('Replacement Sculta assignment (multi-line pipe ok)'),
      directive: z.string().optional().describe('Optional "# @part <id> ..." directive line'),
      summary: z.string().optional().describe('Short summary'),
      rollbackOnFail: z.boolean().optional().default(false),
      strict: z.boolean().optional().default(true),
      focusPartId: z.string().nullable().optional(),
    },
    async ({ partId, code, directive, summary, rollbackOnFail, strict, focusPartId }) => {
      const res = await runtime.runDesignJob(
        'design_edit_part',
        summary || `Edit part ${partId}`,
        () =>
          runtime.store.editPartSurgical({
            partId,
            code,
            directive,
            summary,
            author: 'agent',
            agentClient: 'mcp',
            rollbackOnDfmFail: rollbackOnFail,
            strict,
            focusPartId,
          }),
        'mcp',
      );

      const updatedPart = res.revision?.parts.find((p) => p.id === partId);
      return compactJsonText({
        ok: res.ok,
        rolledBack: res.rolledBack,
        replaced: res.replaced,
        revisionId: res.revisionId,
        activeRevisionId: res.activeRevisionId,
        evalMs: res.evalMs,
        ...(updatedPart
          ? {
              part: {
                id: updatedPart.id,
                role: updatedPart.role,
                sizeMm: updatedPart.bboxMm.size,
                centerMm: updatedPart.centerMm,
                minWallMm: updatedPart.minWallMm,
              },
            }
          : {}),
        dfm: {
          pass: res.dfm.pass,
          score: res.dfm.score,
          fixes: res.dfm.fixes,
          hardwareClearances: res.dfm.hardwareClearances,
        },
        changedParts: res.changedParts,
      });
    },
  );

  server.tool(
    'design_rollback',
    'Roll back the active project to an earlier revisionId and refresh DFM + live Oversight UI.',
    {
      revisionId: z.string().min(1).describe('Target prior revision ID (e.g. "rev-0001")'),
      reason: z.string().optional().describe('Optional rollback reason'),
    },
    async ({ revisionId, reason }) => {
      const rev = await runtime.store.rollbackToRevision(revisionId, reason);
      const dfm = runtime.store.getState().lastDfm;
      return compactJsonText({
        activeRevisionId: rev.id,
        revNumber: rev.revNumber,
        summary: rev.summary,
        partCount: rev.parts.length,
        dfm: dfm ? { pass: dfm.pass, score: dfm.score, fixes: dfm.fixes } : null,
      });
    },
  );

  server.tool(
    'verify_build',
    'Run full DFM, hardware clearance, grounding, wall-thickness, and constraint check on active or named revision.',
    {
      revisionId: z.string().optional().describe('Defaults to active revision'),
    },
    async ({ revisionId }) => {
      const report = await runtime.store.verifyRevisionDfm(revisionId);
      return compactJsonText(report);
    },
  );

  server.tool(
    'spec_set',
    'Update persistent project DesignConstraints (nozzle, minWallMm, minHardwareClearanceMm, requireGrounded, budgets, customRules).',
    {
      nozzleMm: z.number().positive().optional(),
      minWallMm: z.number().positive().optional(),
      minHardwareClearanceMm: z.number().min(0).optional(),
      requireGrounded: z.boolean().optional(),
      maxPrintTimeMin: z.number().positive().optional(),
      maxFilamentGrams: z.number().positive().optional(),
      customRules: z.array(z.string()).optional(),
    },
    async (args) => {
      const patch: Partial<DesignConstraints> = {};
      if (args.nozzleMm !== undefined) patch.nozzleMm = args.nozzleMm;
      if (args.minWallMm !== undefined) patch.minWallMm = args.minWallMm;
      if (args.minHardwareClearanceMm !== undefined) patch.minHardwareClearanceMm = args.minHardwareClearanceMm;
      if (args.requireGrounded !== undefined) patch.requireGrounded = args.requireGrounded;
      if (args.maxPrintTimeMin !== undefined) patch.maxPrintTimeMin = args.maxPrintTimeMin;
      if (args.maxFilamentGrams !== undefined) patch.maxFilamentGrams = args.maxFilamentGrams;
      if (args.customRules !== undefined) patch.customRules = args.customRules;

      const constraints = await runtime.store.setConstraints(patch);
      const dfm = runtime.store.getState().lastDfm;
      return compactJsonText({
        constraints,
        dfm: dfm ? { pass: dfm.pass, score: dfm.score, fixes: dfm.fixes } : null,
      });
    },
  );

  server.tool(
    'spec_get',
    'Read active project DesignConstraints and printer build volume.',
    {},
    async () => {
      const state = runtime.store.getState();
      return compactJsonText({
        constraints: state.constraints,
        buildVolumeMm: state.buildVolumeMm,
      });
    },
  );

  server.tool(
    'project_status',
    'Get active BuilderFlow project state: active revision, all labeled assembly parts (printable vs PCB/hardware), pending 3D human review pins, latest slice, and live Elegoo Centauri 2 telemetry.',
    {},
    async () => {
      const state = runtime.store.getState();
      const active = runtime.store.getActiveRevision();
      const pendingPins = state.annotations.filter((a) => a.status !== 'resolved');
      const latestSlice = state.slices.at(-1);
      const telemetry = runtime.printer.getTelemetry();

      return jsonText({
        project: {
          id: state.id,
          name: state.name,
          workspaceDir: state.workspaceDir,
          buildVolumeMm: state.buildVolumeMm,
          revisionCount: state.revisions.length,
        },
        activeRevision: active
          ? {
              id: active.id,
              revNumber: active.revNumber,
              summary: active.summary,
              status: active.status,
              engine: active.engine,
              gitCommit: active.gitCommit,
              metrics: {
                bboxMm: active.metrics.bboxMm,
                fitsBuildVolume: active.metrics.fitsBuildVolume,
                watertight: active.metrics.watertight,
                minWallMm: active.metrics.minWallMm,
                printablePartCount: active.metrics.printablePartCount,
                nonPrintablePartCount: active.metrics.nonPrintablePartCount,
                lintIssues: active.metrics.lintIssues,
                contacts: active.metrics.contacts,
              },
              parts: active.parts.map((p) => ({
                id: p.id,
                label: p.label,
                role: p.role,
                printable: p.printable,
                material: p.material,
                sizeMm: p.bboxMm.size,
                centerMm: p.centerMm,
                explodeVectorMm: p.explodeVectorMm,
                minWallMm: p.minWallMm,
              })),
              artifacts: active.artifacts,
            }
          : null,
        pendingReviewPins: pendingPins,
        unacknowledgedAlerts: state.alerts.filter((a) => !a.acknowledged),
        latestSlice: latestSlice ?? null,
        uiState: state.uiState,
        projects: runtime.listProjects(),
        printer: telemetry,
      });
    },
  );

  server.tool(
    'sculta_spec',
    'Return the compact Sculta-Pipe modeling specification plus BuilderFlow `# @part` multi-part assembly metadata directives (role=printable|pcb|hardware|reference, label, material, explode).',
    {
      topic: z
        .enum(['deform', 'curves', 'uv', 'remesh', 'scene'])
        .optional()
        .describe('Optional progressive Sculta topic'),
    },
    async ({ topic }) => {
      const spec = await getScultaSpec(topic);
      const directiveHelp = [
        'BuilderFlow Multi-Part Assembly Directives (place as # comments in your Sculta script):',
        '  # @part <var_name> role=printable|pcb|hardware|reference label="Human Label" material="PLA" color="#d97706" explode=(dx, dy, dz) notes="..."',
        'Notes:',
        '  - Every top-level named variable (not starting with _) becomes an independently selectable, labeled, explodable 3D part.',
        '  - Use role=pcb or role=hardware for pre-bought electronics, screws, inserts, bearings, and fans.',
        '  - Non-printable parts participate in collision/clearance checks (`contacts` & `HARDWARE_COLLISION` lint) and are automatically excluded from slicing.',
      ].join('\n');

      return {
        content: [{ type: 'text', text: `${directiveHelp}\n\n${spec}` }],
      };
    },
  );

  server.tool(
    'design_eval',
    'Evaluate a Sculta-Pipe multi-part assembly (mm units, strict watertightness), check build volume & hardware collisions, export GLB/STEP/per-part 3MF/STL + 4-view PNG, checkpoint a new revision, and update the Oversight UI live.',
    {
      code: z.string().describe('Complete Sculta-Pipe script (include `# @part` directives for labels, roles, and explode vectors)'),
      summary: z.string().describe('Short summary of what changed in this revision'),
      agentClient: z.string().optional().describe('Name of calling agent client (e.g. t3code, antigravity)'),
      strict: z.boolean().optional().default(true).describe('Enforce strict watertight manifold verification'),
      commitGit: z.boolean().optional().default(false).describe('Auto-commit design.sculta to workspace git repo'),
      exportFull: z.boolean().optional().default(false).describe('Eagerly export STEP/STL/3MF/PNG/SVG instead of fast-path'),
    },
    async ({ code, summary, agentClient, strict, commitGit, exportFull }) => {
      const rev = await runtime.runDesignJob(
        'design_eval',
        summary || 'MCP design_eval',
        () =>
          runtime.store.evaluateScultaRevision({
            code,
            summary,
            author: 'agent',
            agentClient: agentClient ?? 'mcp',
            strict,
            commitGit,
            exportFull,
          }),
        agentClient ?? 'mcp',
      );
      const dfm = runtime.store.getState().lastDfm;

      return jsonText({
        revisionId: rev.id,
        revNumber: rev.revNumber,
        evalMs: rev.evalMs,
        gitCommit: rev.gitCommit,
        dfm: dfm ? { pass: dfm.pass, score: dfm.score, fixes: dfm.fixes } : null,
        parts: rev.parts.map((p) => ({
          id: p.id,
          label: p.label,
          role: p.role,
          printable: p.printable,
          sizeMm: p.bboxMm.size,
          minWallMm: p.minWallMm,
        })),
        metrics: {
          bboxMm: rev.metrics.bboxMm,
          fitsBuildVolume: rev.metrics.fitsBuildVolume,
          watertight: rev.metrics.watertight,
          minWallMm: rev.metrics.minWallMm,
          lintIssues: rev.metrics.lintIssues,
          contacts: rev.metrics.contacts,
        },
        artifacts: rev.artifacts,
      });
    },
  );

  server.tool(
    'design_import',
    'Import an external CAD/mesh file (.glb, .stl, .obj, .step/.stp, or SolidCraft .sc) as a named assembly part (e.g. a KiCad PCB export or SolidCraft mechanical part).',
    {
      filePath: z.string().describe('Absolute path to the local .glb, .stl, .obj, .step, or SolidCraft .sc file'),
      partId: z.string().describe('Identifier for the imported part (e.g. "main_pcb", "motor_mount")'),
      role: z.enum(['printable', 'pcb', 'hardware', 'reference']).default('pcb'),
      label: z.string().optional(),
      material: z.string().optional(),
      notes: z.string().optional(),
      summary: z.string().optional(),
    },
    async (args) => {
      const rev = await runtime.store.importExternalPartRevision({
        ...args,
        author: 'agent',
      });
      return jsonText({
        revisionId: rev.id,
        parts: rev.parts,
        metrics: rev.metrics,
        artifacts: rev.artifacts,
      });
    },
  );

  server.tool(
    'assembly_list_catalog',
    'List built-in offline non-printable PCBs and pre-bought COTS hardware models (ESP32, RPi Zero, OLED, 4010 fan, 608 bearing, M3 inserts/screws, 18650 cell) available to drop into an assembly.',
    {},
    async () => {
      return jsonText(
        HARDWARE_CATALOG.map((item) => ({
          id: item.id,
          name: item.name,
          category: item.category,
          dimensionsMm: item.dimensionsMm,
          material: item.material,
          summary: item.summary,
        })),
      );
    },
  );

  server.tool(
    'assembly_add_hardware',
    'Insert a pre-bought non-printable PCB or COTS hardware component from the offline catalog into the active assembly at [x, y, z] mm and re-evaluate clearances.',
    {
      catalogId: z.string().describe('Catalog item ID from assembly_list_catalog (e.g. "esp32_s3_devkit", "fan_4010", "m3_insert")'),
      varName: z.string().optional().describe('Optional Sculta variable name for this instance'),
      at: z.tuple([z.number(), z.number(), z.number()]).optional().describe('Placement [x, y, z] in mm'),
      explodeVectorMm: z.tuple([z.number(), z.number(), z.number()]).optional().describe('Explode offset [dx, dy, dz] in mm'),
    },
    async (args) => {
      const rev = await runtime.store.addCatalogComponent({
        ...args,
        author: 'agent',
      });
      return jsonText({
        revisionId: rev.id,
        summary: rev.summary,
        parts: rev.parts.map((p) => ({ id: p.id, label: p.label, role: p.role, sizeMm: p.bboxMm.size })),
        lintIssues: rev.metrics.lintIssues,
        contacts: rev.metrics.contacts,
      });
    },
  );

  server.tool(
    'assembly_update_part',
    'Update a single part label, role (printable/pcb/hardware/reference), material, notes, or explode vector on a revision.',
    {
      revisionId: z.string().optional().describe('Defaults to active revision'),
      partId: z.string().describe('Part ID to update'),
      label: z.string().optional(),
      role: z.enum(['printable', 'pcb', 'hardware', 'reference']).optional(),
      material: z.string().optional(),
      notes: z.string().optional(),
      explodeVectorMm: z.tuple([z.number(), z.number(), z.number()]).optional(),
    },
    async ({ revisionId, partId, ...patch }) => {
      const targetId = revisionId ?? runtime.store.getActiveRevision()?.id;
      if (!targetId) throw new Error('No active revision.');
      const rev = await runtime.store.updatePartMetadata(targetId, partId, patch);
      return jsonText({
        revisionId: rev.id,
        part: rev.parts.find((p) => p.id === partId),
      });
    },
  );

  server.tool(
    'design_inspect',
    'Inspect detailed geometry metrics, source code, per-part dimensions, hardware contacts, and visual preview paths of a revision — or diff two revisions.',
    {
      revisionId: z.string().optional().describe('Revision to inspect (defaults to active)'),
      compareWithRevisionId: z.string().optional().describe('Optional earlier revision ID to compute a delta diff'),
      includeSource: z.boolean().optional().default(true),
    },
    async ({ revisionId, compareWithRevisionId, includeSource }) => {
      const rev = revisionId ? runtime.store.getRevision(revisionId) : runtime.store.getActiveRevision();
      if (!rev) throw new Error('Revision not found.');

      const diff = compareWithRevisionId ? runtime.store.compareRevisions(compareWithRevisionId, rev.id) : undefined;
      return jsonText({
        revision: {
          ...rev,
          sourceCode: includeSource ? rev.sourceCode : undefined,
        },
        diff,
      });
    },
  );

  server.tool(
    'review_list',
    'List human review annotations pinned in the 3D Oversight UI (includes target partId, exact 3D [x,y,z] mm coordinates, severity, and request text).',
    {
      status: z.enum(['all', 'open', 'sent_to_agent', 'resolved']).optional().default('all'),
    },
    async ({ status }) => {
      const state = runtime.store.getState();
      const filtered =
        status === 'all' ? state.annotations : state.annotations.filter((a) => a.status === status);
      return jsonText({
        count: filtered.length,
        activeRevisionId: state.activeRevisionId,
        annotations: filtered,
      });
    },
  );

  server.tool(
    'review_resolve',
    'Mark a human 3D review annotation as resolved after creating a new revision that addresses it.',
    {
      pinId: z.string(),
      resolutionNote: z.string(),
      resolvedInRevisionId: z.string().optional(),
    },
    async ({ pinId, resolutionNote, resolvedInRevisionId }) => {
      const pin = await runtime.store.resolveAnnotation(pinId, resolutionNote, resolvedInRevisionId);
      return jsonText(pin);
    },
  );

  server.tool(
    'slice_part',
    'Slice printable parts of a revision for the Elegoo Centauri 2 (automatically excludes non-printable PCB/hardware parts). Optionally pass `partIds` to slice one printable part at a time.',
    {
      revisionId: z.string().optional().describe('Defaults to active revision'),
      presetId: z
        .enum(['cc2-pla-draft', 'cc2-pla-structural', 'cc2-petg-bracket', 'cc2-abs-enclosure'])
        .optional()
        .default('cc2-pla-draft'),
      partIds: z.array(z.string()).optional().describe('Optional subset of printable part IDs to slice'),
      layerHeightMm: z.number().optional(),
      wallLoops: z.number().int().optional(),
      infillPercent: z.number().min(0).max(100).optional(),
      enableSupports: z.boolean().optional(),
    },
    async ({ revisionId, presetId, partIds, layerHeightMm, wallLoops, infillPercent, enableSupports }) => {
      const targetId = revisionId ?? runtime.store.getActiveRevision()?.id;
      if (!targetId) throw new Error('No active revision.');

      const presetOverride: Record<string, unknown> = {};
      if (layerHeightMm !== undefined) presetOverride.layerHeightMm = layerHeightMm;
      if (wallLoops !== undefined) presetOverride.wallLoops = wallLoops;
      if (infillPercent !== undefined) presetOverride.infillPercent = infillPercent;
      if (enableSupports !== undefined) presetOverride.enableSupports = enableSupports;

      const slice = await runtime.runSlicerJob(
        'slice_part',
        `MCP slice ${targetId}`,
        () =>
          runtime.store.sliceRevision({
            revisionId: targetId,
            presetId,
            presetOverride,
            partIds,
            source: 'mcp',
          }),
        'mcp',
      );
      return jsonText({
        slice,
        availablePresets: DEFAULT_SLICE_PRESETS.map((p) => ({ id: p.id, name: p.name })),
      });
    },
  );

  server.tool(
    'printer_status',
    'Get live Elegoo Centauri 2 LAN MQTT (or Virtual Mock) status, nozzle/bed/chamber temperatures, print progress, layer count, CANVAS filament slots, and errors.',
    {},
    async () => {
      return jsonText(runtime.printer.getTelemetry());
    },
  );

  server.tool(
    'printer_discover',
    'Broadcast a LAN-only UDP discovery packet on port 52700 to find Elegoo Centauri 2 / CC2 printers on the local subnet (zero external internet required).',
    {},
    async () => {
      const printers = await discoverCc2Printers(2500);
      return jsonText({ discovered: printers });
    },
  );

  server.tool(
    'printer_camera_snapshot',
    'Capture a chamber camera snapshot from the Elegoo Centauri 2 (or Virtual Mock simulator) so the agent can visually inspect print adhesion, overhangs, or faults.',
    {},
    async () => {
      const frame = await runtime.printer.captureCameraSnapshot();
      const ext = frame.mimeType.includes('svg') ? 'svg' : 'jpg';
      const snapPath = path.join(runtime.store.getStateDir(), `camera_latest.${ext}`);
      await fs.writeFile(snapPath, frame.data);

      const content: Array<
        | { type: 'text'; text: string }
        | { type: 'image'; data: string; mimeType: string }
      > = [
        {
          type: 'text',
          text: JSON.stringify({
            savedPath: snapPath,
            mimeType: frame.mimeType,
            capturedAt: frame.capturedAt,
            telemetry: runtime.printer.getTelemetry(),
          }),
        },
      ];

      if (frame.mimeType === 'image/jpeg' || frame.mimeType === 'image/png') {
        content.push({
          type: 'image',
          data: frame.data.toString('base64'),
          mimeType: frame.mimeType,
        });
      }

      return { content };
    },
  );

  server.tool(
    'printer_upload_and_print',
    'Upload a sliced G-code file to the Elegoo Centauri 2 over LAN (`PUT /upload`) and start printing via MQTT method 1020. Enforces the human bed-clear + approval safety gate unless testing in Mock mode.',
    {
      sliceId: z.string().describe('Slice ID returned by slice_part'),
      bedLeveling: z.boolean().optional().default(true),
      bypassApprovalInMock: z
        .boolean()
        .optional()
        .default(false)
        .describe('Only allowed when connected to the Virtual Mock Centauri 2 simulator'),
    },
    async ({ sliceId, bedLeveling, bypassApprovalInMock }) => {
      const result = await runtime.uploadAndStartSlice(sliceId, {
        bedLeveling,
        bypassApprovalInMock,
      });
      return jsonText(result);
    },
  );

  server.tool(
    'printer_control',
    'Control the Elegoo Centauri 2 (pause, resume, stop, chamber light, speed mode) or inject/clear faults in Virtual Mock mode.',
    {
      action: z.enum(['pause', 'resume', 'stop', 'light_on', 'light_off', 'speed', 'mock_fault']),
      speedMode: z.enum(['silent', 'standard', 'sport', 'ludicrous']).optional(),
      mockFault: z.enum(['filament_runout', 'thermal_warning', 'spaghetti_detected', 'clear']).optional(),
    },
    async ({ action, speedMode, mockFault }) => {
      switch (action) {
        case 'pause':
          await runtime.printer.pausePrint();
          break;
        case 'resume':
          await runtime.printer.resumePrint();
          break;
        case 'stop':
          await runtime.printer.stopPrint();
          break;
        case 'light_on':
          await runtime.printer.setLight(true);
          break;
        case 'light_off':
          await runtime.printer.setLight(false);
          break;
        case 'speed':
          await runtime.printer.setSpeedMode(speedMode ?? 'standard');
          break;
        case 'mock_fault':
          if (!runtime.printer.triggerMockFault) {
            throw new Error('mock_fault is only available when connected to the Virtual Centauri 2 simulator.');
          }
          await runtime.printer.triggerMockFault(mockFault ?? 'clear');
          break;
      }
      await runtime.store.logActivity({
        source: 'mcp',
        tool: 'printer_control',
        summary: `Executed printer action: ${action}${speedMode ? ` (${speedMode})` : ''}${mockFault ? ` (${mockFault})` : ''}`,
        status: 'ok',
      });
      return jsonText(runtime.printer.getTelemetry());
    },
  );

  server.tool(
    'alerts_list',
    'List build management alerts (hardware/PCB collisions, thin walls, stale slices, filament runout, thermal warnings, print completion).',
    {
      unacknowledgedOnly: z.boolean().optional().default(true),
    },
    async ({ unacknowledgedOnly }) => {
      const state = runtime.store.getState();
      const alerts = unacknowledgedOnly ? state.alerts.filter((a) => !a.acknowledged) : state.alerts;
      return jsonText({ count: alerts.length, alerts });
    },
  );

  server.tool(
    'alerts_ack',
    'Acknowledge a specific build management alert (or all alerts if alertId is omitted) once inspected or resolved.',
    {
      alertId: z.string().optional().describe('Alert ID to acknowledge; omit to acknowledge all'),
    },
    async ({ alertId }) => {
      if (alertId) {
        const alert = await runtime.store.acknowledgeAlert(alertId);
        return jsonText({ acknowledged: 1, alert });
      }
      const count = await runtime.store.acknowledgeAllAlerts();
      return jsonText({ acknowledged: count });
    },
  );

  server.tool(
    'projects_list',
    'List all BuilderFlow projects in the workspace and show which project is currently active.',
    {},
    async () => {
      const projects = runtime.listProjects();
      return jsonText({
        activeProjectId: runtime.store.getActiveProjectId(),
        count: projects.length,
        projects,
      });
    },
  );

  server.tool(
    'project_create',
    'Create a new BuilderFlow project in the workspace and seamlessly switch all connected Oversight UI browsers to it (0 clicks).',
    {
      name: z.string().min(1).describe('Human-readable project name (e.g. "Drone Gimbal Mount")'),
      description: z.string().optional().describe('Optional project description'),
      seedDemo: z
        .boolean()
        .optional()
        .default(false)
        .describe('If true, seed the new project with the starter ESP32 enclosure assembly'),
    },
    async ({ name, description, seedDemo }) => {
      const state = await runtime.createProject({ name, description, seedDemo });
      const projects = runtime.listProjects();
      return jsonText({
        activeProjectId: state.id,
        project: projects.find((p) => p.id === state.id),
        projects,
        uiState: state.uiState,
      });
    },
  );

  server.tool(
    'project_switch',
    'Switch the active BuilderFlow project by projectId or name and broadcast the switch live to all connected Oversight UI browsers.',
    {
      projectId: z.string().optional().describe('Project ID to switch to (e.g. "esp32-smart-enclosure")'),
      name: z.string().optional().describe('Project name to switch to (used if projectId is omitted)'),
    },
    async ({ projectId, name }) => {
      const target = projectId ?? name;
      if (!target) {
        throw new Error('Provide either "projectId" or "name" to switch projects.');
      }
      const state = await runtime.switchProject(target);
      return jsonText({
        activeProjectId: state.id,
        project: {
          id: state.id,
          name: state.name,
          description: state.description,
          revisionCount: state.revisions.length,
          activeRevisionId: state.activeRevisionId ?? null,
        },
        projects: runtime.listProjects(),
        uiState: state.uiState,
      });
    },
  );

  server.tool(
    'ui_set_view',
    'Directly control the live 3D Oversight UI viewport and drawer over WebSocket (camera preset, explode factor, labels, shading, role filter, section cut, and slide-over drawer).',
    {
      cameraPreset: z.enum(['iso', 'top', 'front', 'right', 'custom']).optional(),
      explodeFactor: z.number().min(0).max(2).optional().describe('Explode factor (0 = assembled, 0.55 = default, 1.0 = full)'),
      showLabels: z.boolean().optional(),
      shading: z.enum(['shaded', 'clay', 'wireframe']).optional(),
      roleFilter: z.enum(['all', 'printable', 'non-printable']).optional(),
      cutEnabled: z.boolean().optional(),
      cutHeightMm: z.number().optional(),
      activeDrawer: z.enum(['none', 'parts', 'shop', 'review', 'alerts', 'slice', 'printer']).optional(),
    },
    async ({
      cameraPreset,
      explodeFactor,
      showLabels,
      shading,
      roleFilter,
      cutEnabled,
      cutHeightMm,
      activeDrawer,
    }) => {
      const patch: Partial<UiControlState> = {};
      if (cameraPreset !== undefined) patch.cameraPreset = cameraPreset;
      if (explodeFactor !== undefined) patch.explodeFactor = explodeFactor;
      if (showLabels !== undefined) patch.showLabels = showLabels;
      if (shading !== undefined) patch.shading = shading;
      if (roleFilter !== undefined) patch.roleFilter = roleFilter;
      if (cutEnabled !== undefined) patch.cutEnabled = cutEnabled;
      if (cutHeightMm !== undefined) patch.cutHeightMm = cutHeightMm;
      if (activeDrawer !== undefined) patch.activeDrawer = activeDrawer;

      const uiState = await runtime.updateUiState(patch);
      return jsonText({ uiState });
    },
  );

  server.tool(
    'ui_focus_part',
    'Smoothly glide the 3D viewport camera to focus on a specific assembly part (or pass partId: null to clear focus/solo).',
    {
      partId: z.string().nullable().describe('Part ID to focus on (e.g. "esp32_pcb"), or null to clear focus and solo'),
      solo: z.boolean().optional().describe('If true, isolate only this part in the 3D viewport'),
      explodeFactor: z.number().min(0).max(2).optional().describe('Optional explode factor to apply alongside focus'),
    },
    async ({ partId, solo, explodeFactor }) => {
      const patch: Partial<UiControlState> =
        partId === null
          ? { focusPartId: null, soloPartId: null }
          : { focusPartId: partId, soloPartId: solo ? partId : null };
      if (explodeFactor !== undefined) {
        patch.explodeFactor = explodeFactor;
      }
      const uiState = await runtime.updateUiState(patch);
      return jsonText({ uiState });
    },
  );

  server.tool(
    'ui_move_label',
    'Reposition a 3D part callout label offset (dx, dy in screen pixels) or reset it to automatic perimeter placement, persisting to project state and broadcasting live.',
    {
      partId: z.string().min(1).describe('Part ID whose callout label should be moved'),
      dx: z.number().optional().describe('Horizontal pixel offset from auto-placed callout position'),
      dy: z.number().optional().describe('Vertical pixel offset from auto-placed callout position'),
      reset: z.boolean().optional().default(false).describe('If true, reset this part label offset back to auto-placement'),
    },
    async ({ partId, dx, dy, reset }) => {
      const current = runtime.store.getState().uiState.labelOffsets;
      const next = { ...current };
      if (reset) {
        delete next[partId];
      } else {
        next[partId] = {
          dx: dx ?? current[partId]?.dx ?? 0,
          dy: dy ?? current[partId]?.dy ?? 0,
        };
      }
      const uiState = await runtime.updateUiState({ labelOffsets: next });
      return jsonText({
        partId,
        offset: uiState.labelOffsets[partId] ?? null,
        labelOffsets: uiState.labelOffsets,
        uiState,
      });
    },
  );

  server.tool(
    'agent_cycle_status',
    'Update the live Agent Cycle HUD pill in the Oversight UI so the user sees what phase the autonomous agent is currently executing.',
    {
      phase: z.enum([
        'idle',
        'designing',
        'linting',
        'slicing',
        'awaiting_approval',
        'printing',
        'monitoring',
        'iterating',
      ]),
      message: z.string().min(1).describe('Concise status message shown in the top HUD pill'),
    },
    async ({ phase, message }) => {
      const uiState = await runtime.updateUiState({
        agentCycle: {
          phase,
          message,
          updatedAt: new Date().toISOString(),
        },
      });
      return jsonText({ agentCycle: uiState.agentCycle, uiState });
    },
  );

  server.tool(
    'pcb_component_dimensions',
    'Return exact 3D datasheet dimensions (L × W × H mm), topZMm, bbox3dMm, and keepoutNote for every component on the active PCB for enclosure, lid, and cutout design.',
    {
      ref: z
        .string()
        .optional()
        .describe('Optional reference designator filter (e.g. "U1", "J1")'),
    },
    async ({ ref }) => {
      const payload = await loadPcbDimensions();
      const needle = ref?.trim().toUpperCase();
      const components = (needle
        ? payload.components.filter((c) => c.ref.toUpperCase() === needle)
        : payload.components
      ).map((c) => ({
        ...c,
        size3dMm:
          c.zHeightMm !== null
            ? `${c.widthMm} × ${c.heightMm} × ${c.zHeightMm} mm`
            : `${c.widthMm} × ${c.heightMm} mm`,
      }));
      return jsonText({
        source: payload.source,
        board: payload.board,
        componentCount: components.length,
        components,
      });
    },
  );

  server.tool(
    'coordinator_status',
    'Inspect active/queued BuilderFlow jobs across design, slicer, and printer lanes, active leases, and connected Mac clients.',
    {},
    async () => {
      return jsonText(runtime.coordinator.getSnapshot());
    },
  );

  return server;
}
