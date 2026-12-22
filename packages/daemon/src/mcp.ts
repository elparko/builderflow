import fs from 'node:fs/promises';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  DEFAULT_SLICE_PRESETS,
  HARDWARE_CATALOG,
  discoverCc2Printers,
  getScultaSpec,
} from '@builderflow/core';
import type { BuilderFlowRuntime } from './runtime.js';

function jsonText(data: unknown): { content: Array<{ type: 'text'; text: string }> } {
  return {
    content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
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
    },
    async ({ code, summary, agentClient, strict, commitGit }) => {
      const rev = await runtime.store.evaluateScultaRevision({
        code,
        summary,
        author: 'agent',
        agentClient: agentClient ?? 'mcp',
        strict,
        commitGit,
      });

      return jsonText({
        revisionId: rev.id,
        revNumber: rev.revNumber,
        gitCommit: rev.gitCommit,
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

      const slice = await runtime.store.sliceRevision({
        revisionId: targetId,
        presetId,
        presetOverride,
        partIds,
        source: 'mcp',
      });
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

  return server;
}
