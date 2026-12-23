import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  DEFAULT_SLICE_PRESETS,
  HARDWARE_CATALOG,
  LEAN_DFM_CHECK_ID,
  discoverCc2Printers,
  extractLeanDynamicSpec,
  resolveLeanVerifyBinary,
  runLeanVerify,
  verifyAssemblyDfm,
  type BuildStepInput,
  type DesignConstraints,
  type LeanDynamicSpec,
  type ScultaArtifactKind,
  type UiControlState,
} from '@builderflow/core';
import type { BuilderFlowRuntime } from './runtime.js';
import { createBuilderFlowMcpServer } from './mcp.js';
import {
  connectHarness,
  disconnectHarness,
  getHarnessStatus,
  isHarnessId,
} from './harness-setup.js';
import { isValidLcscCode, loadPcbDimensions, lookupLcscPart } from './pcb.js';
import {
  buildShoppingList,
  importBulkLinks,
  setShoppingLink,
  verifyAllShoppingLinks,
} from './shopping.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIST_DIR = path.resolve(__dirname, '../../web/dist');

const VALID_ARTIFACT_KINDS = new Set<string>([
  'glb',
  'step',
  'stl',
  '3mf',
  'preview',
  'blueprint',
  'source',
]);

const MIME_MAP: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.stl': 'model/stl',
  '.3mf': 'application/vnd.ms-package.3dmanufacturing-3dmodel+xml',
  '.step': 'application/step',
  '.gcode': 'text/plain; charset=utf-8',
  '.sculta': 'text/plain; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
};

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PATCH, PUT, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Accept, Mcp-Session-Id, If-None-Match, X-BuilderFlow-Client',
  'Access-Control-Expose-Headers': 'ETag',
};

function requestOwner(req: IncomingMessage): string | undefined {
  const raw = req.headers['x-builderflow-client'];
  if (!raw) return undefined;
  return (Array.isArray(raw) ? raw[0] : raw).trim() || undefined;
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    ...CORS_HEADERS,
  });
  res.end(body);
}

function matchesIfNoneMatch(req: IncomingMessage, etag: string): boolean {
  const raw = req.headers['if-none-match'];
  if (!raw) return false;
  const header = Array.isArray(raw) ? raw.join(',') : raw;
  const normalizedTarget = etag.replace(/^W\//, '').trim();
  return header
    .split(',')
    .map((part) => part.replace(/^W\//, '').trim())
    .some((tag) => tag === '*' || tag === normalizedTarget);
}

function sendBytesWithEtag(
  req: IncomingMessage,
  res: ServerResponse,
  bytes: Uint8Array,
  contentType: string,
  etag?: string,
): void {
  const tag =
    etag ?? `"${crypto.createHash('sha1').update(bytes).digest('hex').slice(0, 16)}-${bytes.byteLength}"`;
  if (matchesIfNoneMatch(req, tag)) {
    res.writeHead(304, {
      ETag: tag,
      'Cache-Control': 'public, max-age=60, must-revalidate',
      ...CORS_HEADERS,
    });
    res.end();
    return;
  }
  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': String(bytes.byteLength),
    ETag: tag,
    'Cache-Control': 'public, max-age=60, must-revalidate',
    ...CORS_HEADERS,
  });
  res.end(req.method === 'HEAD' ? undefined : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
}

async function readJsonBody<T = Record<string, unknown>>(req: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {} as T;
  return JSON.parse(raw) as T;
}

async function sendFile(res: ServerResponse, filePath: string): Promise<void> {
  try {
    const data = await fs.readFile(filePath);
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME_MAP[ext] ?? 'application/octet-stream',
      'Cache-Control': 'no-cache',
      'Access-Control-Allow-Origin': '*',
    });
    res.end(data);
  } catch {
    sendJson(res, 404, { error: `File not found: ${path.basename(filePath)}` });
  }
}

export interface DaemonServerOptions {
  host: string;
  port: number;
}

export async function startDaemonServer(
  runtime: BuilderFlowRuntime,
  opts: DaemonServerOptions,
): Promise<{ server: http.Server; close: () => Promise<void> }> {
  const wsClients = new Set<WebSocket>();

  const broadcast = (payload: unknown) => {
    const text = JSON.stringify(payload);
    for (const ws of wsClients) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(text);
      }
    }
  };

  const unsubState = runtime.onStateChange((state) => {
    broadcast({ type: 'state', data: state });
  });

  const unsubUi = runtime.onUiChange((uiState) => {
    broadcast({ type: 'ui', data: uiState });
  });

  const unsubProjectSwitch = runtime.onProjectSwitch((state, projects) => {
    broadcast({
      type: 'project_switched',
      data: {
        state,
        telemetry: runtime.printer.getTelemetry(),
        projects,
        uiState: state.uiState,
        dfm: state.lastDfm ?? null,
        constraints: state.constraints,
      },
    });
  });

  const unsubTelemetry = runtime.onTelemetry((telemetry) => {
    broadcast({ type: 'telemetry', data: telemetry });
  });

  const unsubCoordinator = runtime.onCoordinatorChange((coordinator) => {
    broadcast({ type: 'coordinator', data: coordinator });
  });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    const pathname = url.pathname;

    if (req.method === 'OPTIONS') {
      res.writeHead(204, CORS_HEADERS);
      res.end();
      return;
    }

    try {
      // Streamable HTTP MCP endpoint for t3code, Antigravity, and remote LAN/tunnel MCP clients
      if (pathname === '/mcp') {
        const mcpServer = createBuilderFlowMcpServer(runtime);
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
        });
        res.on('close', () => {
          void transport.close();
          void mcpServer.close();
        });
        await mcpServer.connect(transport);
        const body = req.method === 'POST' ? await readJsonBody(req) : undefined;
        await transport.handleRequest(req, res, body);
        return;
      }

      if (pathname === '/api/health' && req.method === 'GET') {
        const coord = runtime.coordinator.getSnapshot();
        sendJson(res, 200, {
          ok: true,
          workspaceDir: runtime.workspaceDir,
          lanOnly: true,
          serverHost: coord.serverHost,
          activeJobs: coord.activeJobs.length,
          queuedJobs: coord.queuedJobs.length,
          connectedClients: coord.connectedClients.length,
        });
        return;
      }

      if (pathname === '/api/coordinator' && req.method === 'GET') {
        sendJson(res, 200, runtime.coordinator.getSnapshot());
        return;
      }

      if (pathname === '/api/coordinator/lease' && req.method === 'POST') {
        const body = await readJsonBody<{
          lane?: 'design' | 'slicer' | 'printer';
          owner?: string;
          reason?: string;
          ttlMs?: number;
        }>(req);
        const lane = body.lane ?? 'design';
        const owner = body.owner?.trim() || requestOwner(req) || 'unknown-client';
        const result = runtime.coordinator.acquireLease({
          lane,
          owner,
          reason: body.reason,
          ttlMs: body.ttlMs,
        });
        sendJson(res, result.ok ? 200 : 409, result);
        return;
      }

      if (pathname === '/api/coordinator/lease' && req.method === 'DELETE') {
        const lane = (url.searchParams.get('lane') as 'design' | 'slicer' | 'printer' | null) ?? 'design';
        const owner = url.searchParams.get('owner') || requestOwner(req);
        const released = runtime.coordinator.releaseLease(lane, owner);
        sendJson(res, 200, { released, lane });
        return;
      }

      if (pathname === '/api/state' && req.method === 'GET') {
        const state = runtime.store.getState();
        sendJson(res, 200, {
          state,
          telemetry: runtime.printer.getTelemetry(),
          projects: runtime.listProjects(),
          uiState: state.uiState,
          dfm: state.lastDfm ?? null,
          constraints: state.constraints,
          presets: DEFAULT_SLICE_PRESETS,
          catalog: HARDWARE_CATALOG.map(({ scultaSnippet: _s, ...meta }) => meta),
          coordinator: runtime.coordinator.getSnapshot(),
        });
        return;
      }

      // Harness DFM, Design Constraints, and Fused Build-Step endpoints
      if (pathname === '/api/pcb/dimensions' && req.method === 'GET') {
        try {
          const payload = await loadPcbDimensions();
          sendJson(res, 200, {
            board: payload.board,
            components: payload.components,
          });
        } catch (err) {
          sendJson(res, 404, {
            error: err instanceof Error ? err.message : 'PCB dimensions unavailable',
          });
        }
        return;
      }

      if (pathname === '/api/pcb/lcsc' && req.method === 'GET') {
        const code = (url.searchParams.get('code') || '').trim();
        if (!isValidLcscCode(code)) {
          sendJson(res, 400, {
            ok: false,
            lcsc: code.toUpperCase(),
            title: null,
            package: null,
            dimensionsMm: null,
            lcscUrl: `https://www.lcsc.com/search?q=${encodeURIComponent(code)}`,
            amazonUrl: `https://www.amazon.com/s?k=${encodeURIComponent(code)}`,
            error: 'Invalid LCSC part code. Expected format matching /^C\\d+$/i (e.g. C2913202).',
          });
          return;
        }
        const result = await lookupLcscPart(code);
        sendJson(res, 200, result);
        return;
      }

      // Verified Shopping List & Part Link Matcher
      if (pathname === '/api/shopping' && req.method === 'GET') {
        const activeRevision = runtime.store.getActiveRevision();
        const includePcbBom =
          url.searchParams.get('includePcbBom') === '1' ||
          url.searchParams.get('includePcbBom') === 'true';
        const result = await buildShoppingList({ activeRevision, includePcbBom });
        sendJson(res, 200, result);
        return;
      }

      if (pathname === '/api/shopping/links' && req.method === 'POST') {
        const body = await readJsonBody<{
          partKey?: string;
          url?: string;
          bulkText?: string;
          includePcbBom?: boolean;
        }>(req);
        const activeRevision = runtime.store.getActiveRevision();
        const includePcbBom = body.includePcbBom === true;
        if (typeof body.bulkText === 'string' && body.bulkText.trim().length > 0) {
          const result = await importBulkLinks(body.bulkText, {
            activeRevision,
            includePcbBom,
          });
          sendJson(res, 200, result);
          return;
        }
        if (typeof body.partKey === 'string' && body.partKey.trim().length > 0) {
          const result = await setShoppingLink(body.partKey.trim(), body.url ?? '', {
            activeRevision,
            includePcbBom,
          });
          sendJson(res, 200, result);
          return;
        }
        sendJson(res, 400, {
          error: 'Provide either { partKey, url } or non-empty { bulkText }.',
        });
        return;
      }

      if (pathname === '/api/shopping/verify' && req.method === 'POST') {
        const body = await readJsonBody<{ includePcbBom?: boolean }>(req);
        const activeRevision = runtime.store.getActiveRevision();
        const includePcbBom = body.includePcbBom === true;
        const result = await verifyAllShoppingLinks({ activeRevision, includePcbBom });
        sendJson(res, 200, result);
        return;
      }

      if (pathname === '/api/dfm' && req.method === 'GET') {
        const revId = url.searchParams.get('revisionId') || undefined;
        const state = runtime.store.getState();
        if (
          !revId &&
          state.lastDfm &&
          state.lastDfm.revisionId === state.activeRevisionId &&
          state.lastDfm.checks.some((c) => c.id === LEAN_DFM_CHECK_ID)
        ) {
          sendJson(res, 200, { dfm: state.lastDfm, constraints: state.constraints });
          return;
        }
        const active = revId ? runtime.store.getRevision(revId) : runtime.store.getActiveRevision();
        if (!active) {
          sendJson(res, 200, { dfm: null, constraints: state.constraints });
          return;
        }
        const dfm = await runtime.store.verifyRevisionDfm(active.id);
        sendJson(res, 200, { dfm, constraints: state.constraints });
        return;
      }

      if (pathname === '/api/dfm/verify' && req.method === 'POST') {
        const body = await readJsonBody<{ revisionId?: string }>(req);
        const dfm = await runtime.store.verifyRevisionDfm(body.revisionId);
        sendJson(res, 200, dfm);
        return;
      }

      if (pathname === '/api/readiness' && req.method === 'GET') {
        const refresh =
          url.searchParams.get('refresh') === '1' || url.searchParams.get('refresh') === 'true';
        const state = runtime.store.getState();
        const activeRev = runtime.store.getActiveRevision();
        const activeRevId = activeRev?.id ?? state.activeRevisionId ?? 'rev-0004';
        const openBlockers = state.annotations.filter(
          (a) => a.status !== 'resolved' && a.severity === 'blocker',
        ).length;

        // Gate 2 prep (also supplies measured clearances for dynamic Lean 4 verification)
        let dfm =
          !refresh && state.lastDfm && state.lastDfm.revisionId === activeRevId
            ? state.lastDfm
            : null;
        if ((!dfm || refresh) && activeRev) {
          dfm = await runtime.store.verifyRevisionDfm(activeRev.id);
        }

        // Gate 1: Formal Fit & Tolerance Proof (Lean 4)
        const dynamicSpec = activeRev
          ? extractLeanDynamicSpec(
              activeRev,
              dfm,
              openBlockers,
              state.constraints.minHardwareClearanceMm,
            )
          : undefined;
        const leanResult = await runLeanVerify(
          activeRevId,
          dynamicSpec ? { dynamicSpec } : undefined,
        );
        const leanPass = leanResult.ok === true && leanResult.sorryCount === 0;
        const leanGate = {
          id: 'lean_formal',
          label: 'Formal Fit & Tolerance Proof',
          pass: leanPass,
          detail: leanPass
            ? `Lean 4${leanResult.leanVersion ? ` ${leanResult.leanVersion}` : ''} verified ${leanResult.theoremCount} theorems with 0 sorry for ${activeRevId}${leanResult.mode ? ` (${leanResult.mode})` : ''}.`
            : leanResult.error ?? `Formal verification failed (ok=${leanResult.ok}, sorry=${leanResult.sorryCount}).`,
          metrics: [
            `theorems=${leanResult.theoremCount}`,
            `sorry=${leanResult.sorryCount}`,
            ...(leanResult.mode ? [`mode=${leanResult.mode}`] : []),
            `fit=${Boolean(leanResult.checks?.fitVerified)}`,
            `assembly=${Boolean(leanResult.checks?.assemblyVerified)}`,
            `safety=${Boolean(leanResult.checks?.safetyGateVerified)}`,
            `datum=${Boolean(leanResult.checks?.pcbDatumVerified)}`,
            `tolerance=${Boolean(leanResult.checks?.toleranceVerified)}`,
          ],
        };

        // Gate 2: 3D Printability & Clearances (DFM)
        const collisionCount =
          activeRev?.metrics.lintIssues.filter((it) => it.code === 'HARDWARE_COLLISION').length ?? 0;
        const watertightCheck = dfm?.checks.find((c) => c.id === 'watertight');
        const clearanceCheck = dfm?.checks.find((c) => c.id === 'hardware_clearances');
        const isWatertight = Boolean(activeRev?.metrics.watertight) && (watertightCheck?.pass ?? false);
        const dfmPass = Boolean(dfm?.pass) && collisionCount === 0 && isWatertight;
        const dfmGate = {
          id: 'dfm_3d',
          label: '3D Printability & Clearances',
          pass: dfmPass,
          detail: dfmPass
            ? `DFM score ${dfm!.score}/100 — watertight manifold, 0 hardware collisions (${clearanceCheck?.actual ?? 'clear'}).`
            : !dfm
              ? `No active revision DFM report available for ${activeRevId}.`
              : `DFM pass=${dfm.pass}, score=${dfm.score}/100, collisions=${collisionCount}, watertight=${isWatertight}.`,
          metrics: dfm
            ? [
                `score=${dfm.score}/100`,
                `collisions=${collisionCount}`,
                `watertight=${watertightCheck?.actual ?? String(isWatertight)}`,
                `clearances=${clearanceCheck?.actual ?? 'n/a'}`,
              ]
            : ['dfm=missing'],
        };

        // Gate 3: Electrical, Thermal & Overhang Audit (engineering_report.json)
        const reportCandidates = [
          process.env.BUILDERFLOW_PCB_DIR
            ? path.join(process.env.BUILDERFLOW_PCB_DIR, 'engineering_report.json')
            : null,
          path.resolve(runtime.workspaceDir, 'pcb/engineering_report.json'),
          path.resolve(__dirname, '../../web/public/fab/pcb/engineering_report.json'),
        ].filter((p): p is string => Boolean(p));
        let engReport: {
          overallStatus?: string;
          summaryCounts?: { pass: number; warn: number; fail: number };
          checks?: Array<{
            id: string;
            status: string;
            summary?: string;
            metrics?: Record<string, any>;
          }>;
        } | null = null;
        let engReportPath: string | null = null;
        for (const candidate of reportCandidates) {
          try {
            const raw = await fs.readFile(candidate, 'utf8');
            engReport = JSON.parse(raw);
            engReportPath = candidate;
            break;
          } catch {
            // try fallback candidate
          }
        }
        const engPassCount = engReport?.summaryCounts?.pass ?? 0;
        const engWarnCount = engReport?.summaryCounts?.warn ?? 0;
        const engFailCount = engReport?.summaryCounts?.fail ?? -1;
        const engTotalCount = engReport?.checks?.length ?? 0;
        const engPass = engReport !== null && engFailCount === 0;
        const ldoCheck = engReport?.checks?.find((c) => c.id === 'ldo_thermal_budget');
        const skewCheck = engReport?.checks?.find((c) => c.id === 'usb_diff_pair_skew');
        const overhangCheck = engReport?.checks?.find((c) => c.id === 'fdm_overhang_analysis');
        const comCheck = engReport?.checks?.find((c) => c.id === 'center_of_mass_stability');
        const bomCheck = engReport?.checks?.find((c) => c.id === 'bom_sourcing_completeness');
        const engMetrics: string[] = [];
        if (engReport) {
          engMetrics.push(`checks=${engPassCount}/${engTotalCount} pass (${engWarnCount} warn, ${engFailCount} fail)`);
          if (ldoCheck?.metrics?.wifiTxPeakLoad?.tJunctionC !== undefined) {
            engMetrics.push(`LDO peak Tj=${ldoCheck.metrics.wifiTxPeakLoad.tJunctionC}°C`);
          }
          if (skewCheck?.metrics?.skewMm !== undefined) {
            engMetrics.push(`USB skew=${skewCheck.metrics.skewMm} mm`);
          }
          if (overhangCheck?.metrics?.supportsRecommendedOverall !== undefined) {
            engMetrics.push(
              `supports=${overhangCheck.metrics.supportsRecommendedOverall ? 'YES' : 'NO'}`,
            );
          }
          if (comCheck?.metrics?.tipOverAngleDeg !== undefined) {
            engMetrics.push(`tipAngle=${comCheck.metrics.tipOverAngleDeg}°`);
          }
          if (bomCheck?.metrics?.bomRowCount !== undefined) {
            engMetrics.push(`BOM=${bomCheck.metrics.bomRowCount} lines`);
          }
        } else {
          engMetrics.push('engineering_report.json missing');
        }
        const engGate = {
          id: 'electrical_pcb',
          label: 'Electrical, Thermal & Overhang Audit',
          pass: engPass,
          detail: engReport
            ? `${engPassCount}/${engTotalCount} checks passed (${engWarnCount} warn, ${engFailCount} fail) from ${path.basename(engReportPath!)}.`
            : 'engineering_report.json not found — run pcb/engineering_audit.mjs.',
          metrics: engMetrics,
        };

        // Gate 4: Fab Files & Sourcing Ready
        const pcbFabDir = process.env.BUILDERFLOW_FAB_DIR
          ? path.join(process.env.BUILDERFLOW_FAB_DIR, 'pcb')
          : path.resolve(__dirname, '../../web/public/fab/pcb');
        const fallbackPartsDir = process.env.BUILDERFLOW_FAB_DIR
          ? path.join(process.env.BUILDERFLOW_FAB_DIR, 'parts')
          : null;
        const activeRevDir = activeRev?.artifacts?.stlPath
          ? path.dirname(activeRev.artifacts.stlPath)
          : activeRev?.artifacts?.threeMfPath
            ? path.dirname(activeRev.artifacts.threeMfPath)
            : activeRev?.artifacts?.stepPath
              ? path.dirname(activeRev.artifacts.stepPath)
              : null;
        const requiredFabFiles: Array<{ key: string; candidates: string[] }> = [
          { key: 'gerbers.zip', candidates: [path.join(pcbFabDir, 'gerbers.zip')] },
          { key: 'bom.csv', candidates: [path.join(pcbFabDir, 'bom.csv')] },
          { key: 'cpl.csv', candidates: [path.join(pcbFabDir, 'cpl.csv')] },
          {
            key: 'esp32s3_oled_carrier.kicad_pcb',
            candidates: [path.join(pcbFabDir, 'esp32s3_oled_carrier.kicad_pcb')],
          },
          {
            key: 'enclosure_base.stl',
            candidates: [
              activeRevDir ? path.join(activeRevDir, 'parts', 'enclosure_base.stl') : null,
              fallbackPartsDir ? path.join(fallbackPartsDir, 'enclosure_base.stl') : null,
            ].filter((p): p is string => Boolean(p)),
          },
          {
            key: 'enclosure_lid.stl',
            candidates: [
              activeRevDir ? path.join(activeRevDir, 'parts', 'enclosure_lid.stl') : null,
              fallbackPartsDir ? path.join(fallbackPartsDir, 'enclosure_lid.stl') : null,
            ].filter((p): p is string => Boolean(p)),
          },
          {
            key: 'printable.3mf',
            candidates: [
              activeRev?.artifacts?.threeMfPath ?? null,
              fallbackPartsDir ? path.join(fallbackPartsDir, 'printable.3mf') : null,
            ].filter((p): p is string => Boolean(p)),
          },
          {
            key: 'assembly.step',
            candidates: [
              activeRev?.artifacts?.stepPath ?? null,
              fallbackPartsDir ? path.join(fallbackPartsDir, 'assembly.step') : null,
            ].filter((p): p is string => Boolean(p)),
          },
        ];
        const fabStatuses = await Promise.all(
          requiredFabFiles.map(async (entry) => {
            for (const filePath of entry.candidates) {
              try {
                const st = await fs.stat(filePath);
                if (st.isFile() && st.size > 0) {
                  return { key: entry.key, filePath, ok: true, bytes: st.size };
                }
              } catch {
                // try next candidate
              }
            }
            return { key: entry.key, filePath: entry.candidates[0] ?? '', ok: false, bytes: 0 };
          }),
        );
        const missingFab = fabStatuses.filter((f) => !f.ok).map((f) => f.key);
        const fabPass = missingFab.length === 0;
        const fabGate = {
          id: 'fab_sourcing',
          label: 'Fab Files & Sourcing Ready',
          pass: fabPass,
          detail: fabPass
            ? `All ${requiredFabFiles.length} PCB & enclosure fab deliverables present and non-empty.`
            : `Missing or empty fab deliverables: ${missingFab.join(', ')}.`,
          metrics: fabStatuses.map((f) => `${f.key}=${f.ok ? `${f.bytes}B` : 'MISSING'}`),
        };

        // Gate 5: Shopping List vs. Parts
        const shopping = await buildShoppingList({ activeRevision: activeRev, includePcbBom: false });
        const shSummary = shopping.summary;
        const shoppingPass = shSummary.mismatch === 0 && shSummary.missing === 0;
        const shoppingStatus: 'pass' | 'warn' | 'fail' =
          shSummary.mismatch > 0 ? 'fail' : shSummary.missing > 0 ? 'warn' : 'pass';
        const shoppingDetail =
          shSummary.mismatch > 0
            ? `${shSummary.mismatch} link mismatch${shSummary.mismatch === 1 ? '' : 'es'} — check Shop tab`
            : shSummary.missing > 0
              ? `${shSummary.verified}/${shSummary.total} parts linked — paste Amazon/LCSC links in Shop`
              : shSummary.unverified > 0
                ? `${shSummary.verified}/${shSummary.total} verified (${shSummary.unverified} unverified) — check Shop tab`
                : `${shSummary.verified}/${shSummary.total} parts verified against BOM & hardware`;
        const shoppingGate = {
          id: 'shopping_verified',
          label: 'Shopping List vs. Parts (Optional)',
          pass: shoppingPass,
          optional: true,
          status: shSummary.mismatch > 0 ? 'warn' : shSummary.missing > 0 ? 'warn' : 'pass',
          detail: shoppingDetail,
          metrics: [
            `verified=${shSummary.verified}/${shSummary.total}`,
            `mismatch=${shSummary.mismatch}`,
            `missing=${shSummary.missing}`,
            ...(shSummary.unverified > 0 ? [`unverified=${shSummary.unverified}`] : []),
          ],
        };

        const engineeringGates = [leanGate, dfmGate, engGate, fabGate];
        const gates = [...engineeringGates, shoppingGate];
        const passedCount = engineeringGates.filter((g) => g.pass).length;
        const totalCount = engineeringGates.length;
        const engAllPass = engineeringGates.every((g) => g.pass);
        const verdict = engAllPass ? 'GO' : 'NO-GO';
        const blockingLabels = engineeringGates.filter((g) => !g.pass).map((g) => g.label);

        sendJson(res, 200, {
          verdict,
          revisionId: activeRevId,
          version: activeRev?.version ?? null,
          passedCount,
          totalCount,
          summary:
            verdict === 'GO'
              ? `All ${totalCount} engineering & fab gates passed — safe to order & print`
              : `${passedCount}/${totalCount} gates passed — blocked on: ${blockingLabels.join(', ')}`,
          gates,
          exports: {
            gerbers: '/fab/pcb/gerbers.zip',
            bom: '/fab/pcb/bom.csv',
            cpl: '/fab/pcb/cpl.csv',
            kicad: '/fab/pcb/esp32s3_oled_carrier.kicad_pcb',
            baseStl: `/api/revisions/${activeRevId}/artifacts/stl?part=enclosure_base`,
            lidStl: `/api/revisions/${activeRevId}/artifacts/stl?part=enclosure_lid`,
            printable3mf: `/api/revisions/${activeRevId}/artifacts/3mf`,
            assemblyStep: `/api/revisions/${activeRevId}/artifacts/step`,
          },
        });
        return;
      }

      if (pathname === '/api/verify/lean' && (req.method === 'GET' || req.method === 'POST')) {
        const body =
          req.method === 'POST'
            ? await readJsonBody<{ rev?: string; revisionId?: string; spec?: LeanDynamicSpec }>(req)
            : {};
        const state = runtime.store.getState();
        const activeRev = runtime.store.getActiveRevision();
        const revParam =
          (req.method === 'POST'
            ? body.rev?.trim() || body.revisionId?.trim()
            : url.searchParams.get('rev')?.trim()) ||
          activeRev?.id ||
          state.activeRevisionId ||
          'rev-0004';
        if (!/^[a-zA-Z0-9._-]+$/.test(revParam)) {
          sendJson(res, 400, { ok: false, error: `Invalid revision identifier: ${revParam}` });
          return;
        }
        let dynamicSpec: LeanDynamicSpec | undefined = body.spec;
        if (!dynamicSpec) {
          const targetRev = runtime.store.getRevision(revParam);
          if (targetRev) {
            const openBlockers = state.annotations.filter(
              (a) => a.status !== 'resolved' && a.severity === 'blocker',
            ).length;
            const dfmForRev =
              state.lastDfm && state.lastDfm.revisionId === targetRev.id
                ? state.lastDfm
                : verifyAssemblyDfm(
                    {
                      id: targetRev.id,
                      parts: targetRev.parts,
                      metrics: targetRev.metrics,
                      buildVolumeMm: state.buildVolumeMm,
                    },
                    state.constraints,
                    openBlockers,
                  );
            dynamicSpec = extractLeanDynamicSpec(
              targetRev,
              dfmForRev,
              openBlockers,
              state.constraints.minHardwareClearanceMm,
            );
          }
        }
        const result = await runLeanVerify(
          revParam,
          dynamicSpec ? { dynamicSpec } : undefined,
        );
        const { status: leanStatus, binaryPath, ...certificate } = result;
        if (leanStatus === 'unavailable') {
          sendJson(res, 500, {
            ...certificate,
            binary: binaryPath ?? resolveLeanVerifyBinary(),
          });
          return;
        }
        sendJson(res, certificate.ok ? 200 : 422, certificate);
        return;
      }

      if (pathname === '/api/spec' && req.method === 'GET') {
        const state = runtime.store.getState();
        sendJson(res, 200, { constraints: state.constraints, buildVolumeMm: state.buildVolumeMm });
        return;
      }

      if (pathname === '/api/spec' && req.method === 'POST') {
        const body = await readJsonBody<Partial<DesignConstraints>>(req);
        const constraints = await runtime.store.setConstraints(body);
        const state = runtime.store.getState();
        sendJson(res, 200, { constraints, dfm: state.lastDfm ?? null });
        return;
      }

      if (pathname === '/api/build-step' && req.method === 'POST') {
        const body = await readJsonBody<BuildStepInput>(req);
        const result = await runtime.runDesignJob(
          'build_step',
          body.summary || 'Build step',
          () => runtime.store.runBuildStep(body),
          requestOwner(req),
        );
        sendJson(res, 200, result);
        return;
      }

      // Multi-project management endpoints
      if (pathname === '/api/projects' && req.method === 'GET') {
        sendJson(res, 200, {
          activeProjectId: runtime.store.getActiveProjectId(),
          projects: runtime.listProjects(),
        });
        return;
      }

      if (pathname === '/api/projects' && req.method === 'POST') {
        const body = await readJsonBody<{
          name: string;
          description?: string;
          seedDemo?: boolean;
          switchTo?: boolean;
        }>(req);
        if (!body.name || typeof body.name !== 'string') {
          sendJson(res, 400, { error: 'Field "name" is required.' });
          return;
        }
        const state = await runtime.createProject({
          name: body.name,
          description: body.description,
          seedDemo: body.seedDemo,
          switchTo: body.switchTo,
        });
        const projects = runtime.listProjects();
        sendJson(res, 200, {
          project: projects.find((p) => p.id === state.id),
          state,
          telemetry: runtime.printer.getTelemetry(),
          projects,
          uiState: state.uiState,
          dfm: state.lastDfm ?? null,
          constraints: state.constraints,
        });
        return;
      }

      const projectSwitchMatch = pathname.match(/^\/api\/projects\/([^/]+)\/switch$/);
      if (projectSwitchMatch && req.method === 'POST') {
        const targetId = decodeURIComponent(projectSwitchMatch[1]);
        const state = await runtime.switchProject(targetId);
        sendJson(res, 200, {
          state,
          telemetry: runtime.printer.getTelemetry(),
          projects: runtime.listProjects(),
          uiState: state.uiState,
          dfm: state.lastDfm ?? null,
          constraints: state.constraints,
        });
        return;
      }

      // Live UI control state patch (merges Partial<UiControlState> & broadcasts over WS)
      if (pathname === '/api/ui' && req.method === 'PATCH') {
        const body = await readJsonBody<Partial<UiControlState>>(req);
        const uiState = await runtime.updateUiState(body);
        sendJson(res, 200, uiState);
        return;
      }

      if (pathname === '/api/mcp/config' && req.method === 'GET') {
        const baseUrl = `http://${opts.host === '0.0.0.0' ? '127.0.0.1' : opts.host}:${opts.port}`;
        const cliPath = path.resolve(__dirname, 'mcp-stdio.js');
        sendJson(res, 200, {
          streamableHttpUrl: `${baseUrl}/mcp`,
          antigravityAndT3CodeHttp: {
            mcpServers: {
              builderflow: {
                url: `${baseUrl}/mcp`,
              },
            },
          },
          stdioFallback: {
            mcpServers: {
              builderflow: {
                command: 'node',
                args: [cliPath, '--workspace', runtime.workspaceDir],
              },
            },
          },
        });
        return;
      }

      if (pathname === '/api/harness/status' && req.method === 'GET') {
        const baseUrl = `http://${opts.host === '0.0.0.0' ? '127.0.0.1' : opts.host}:${opts.port}`;
        const status = await getHarnessStatus(runtime, `${baseUrl}/mcp`);
        sendJson(res, 200, status);
        return;
      }

      if (pathname === '/api/harness/connect' && req.method === 'POST') {
        const baseUrl = `http://${opts.host === '0.0.0.0' ? '127.0.0.1' : opts.host}:${opts.port}`;
        const body = await readJsonBody<{
          harness?: string;
          id?: string;
          mcpUrl?: string;
          webhookUrl?: string;
        }>(req);
        const target = body.harness ?? body.id;
        if (!isHarnessId(target)) {
          sendJson(res, 400, {
            ok: false,
            error: 'Field "harness" must be one of: antigravity, claude, cursor, webhook.',
          });
          return;
        }
        const result = await connectHarness(runtime, `${baseUrl}/mcp`, {
          harness: target,
          mcpUrl: body.mcpUrl,
          webhookUrl: body.webhookUrl,
        });
        sendJson(res, 200, result);
        return;
      }

      if (pathname === '/api/harness/disconnect' && req.method === 'POST') {
        const baseUrl = `http://${opts.host === '0.0.0.0' ? '127.0.0.1' : opts.host}:${opts.port}`;
        const body = await readJsonBody<{ harness?: string; id?: string }>(req);
        const target = body.harness ?? body.id;
        if (!isHarnessId(target)) {
          sendJson(res, 400, {
            ok: false,
            error: 'Field "harness" must be one of: antigravity, claude, cursor, webhook.',
          });
          return;
        }
        const result = await disconnectHarness(runtime, `${baseUrl}/mcp`, target);
        sendJson(res, 200, result);
        return;
      }

      // Bump major hardware version (creates a clean milestone revision like V02.00)
      if (pathname === '/api/revisions/bump-major' && req.method === 'POST') {
        const body = await readJsonBody<{ summary?: string }>(req);
        const rev = await runtime.runDesignJob(
          'bump_major',
          body.summary || 'Bump major hardware version',
          () => runtime.store.bumpMajorVersion(body.summary),
          requestOwner(req),
        );
        sendJson(res, 200, rev);
        return;
      }

      // Evaluate a Sculta revision from UI or external client
      if (pathname === '/api/revisions/eval' && req.method === 'POST') {
        const body = await readJsonBody<{
          code: string;
          summary?: string;
          strict?: boolean;
          commitGit?: boolean;
          bump?: 'minor' | 'major';
        }>(req);
        const rev = await runtime.runDesignJob(
          'design_eval',
          body.summary || 'Manual Sculta edit from Oversight UI',
          () =>
            runtime.store.evaluateScultaRevision({
              code: body.code,
              summary: body.summary || 'Manual Sculta edit from Oversight UI',
              author: 'human',
              strict: body.strict ?? true,
              commitGit: body.commitGit ?? false,
              bump: body.bump === 'major' ? 'major' : body.bump === 'minor' ? 'minor' : undefined,
            }),
          requestOwner(req),
        );
        sendJson(res, 200, rev);
        return;
      }

      // Switch active revision
      const activeMatch = pathname.match(/^\/api\/revisions\/([^/]+)\/activate$/);
      if (activeMatch && req.method === 'POST') {
        const rev = await runtime.store.setActiveRevision(activeMatch[1]);
        sendJson(res, 200, rev);
        return;
      }

      // Update single part metadata (role, label, material, explode vector)
      const partMetaMatch = pathname.match(/^\/api\/revisions\/([^/]+)\/parts\/([^/]+)$/);
      if (partMetaMatch && req.method === 'PATCH') {
        const body = await readJsonBody(req);
        const rev = await runtime.store.updatePartMetadata(partMetaMatch[1], partMetaMatch[2], body);
        sendJson(res, 200, rev);
        return;
      }

      // Serve revision artifacts (glb from RAM cache + ETag/304; lazy on-demand materialization for step/stl/3mf/preview/blueprint)
      const artifactMatch = pathname.match(/^\/api\/revisions\/([^/]+)\/artifacts\/([^/]+)$/);
      if (artifactMatch && (req.method === 'GET' || req.method === 'HEAD')) {
        const revId = artifactMatch[1];
        const rev = runtime.store.getRevision(revId);
        if (!rev) {
          sendJson(res, 404, { error: 'Revision not found' });
          return;
        }
        const kind = artifactMatch[2];
        if (!VALID_ARTIFACT_KINDS.has(kind)) {
          sendJson(res, 404, { error: `Artifact "${kind}" not available` });
          return;
        }
        const partId = url.searchParams.get('part') || undefined;

        // Ultra-fast RAM cache path for full assembly GLB (< 1ms + ETag/304)
        if (kind === 'glb' && !partId) {
          let cached = runtime.store.getCachedGlbEntry(revId);
          if (!cached) {
            try {
              const ensured = await runtime.store.ensureArtifact(revId, 'glb');
              cached =
                runtime.store.getCachedGlbEntry(revId) ??
                runtime.store.setCachedGlb(revId, ensured.bytes);
            } catch (err) {
              sendJson(res, 404, { error: err instanceof Error ? err.message : 'GLB not available' });
              return;
            }
          }
          sendBytesWithEtag(req, res, cached.bytes, MIME_MAP['.glb'], cached.etag);
          return;
        }

        try {
          const ensured = await runtime.store.ensureArtifact(
            revId,
            kind as ScultaArtifactKind | 'source',
            partId,
          );
          const ext = path.extname(ensured.path).toLowerCase();
          const mime = MIME_MAP[ext] ?? 'application/octet-stream';
          sendBytesWithEtag(req, res, ensured.bytes, mime);
        } catch (err) {
          sendJson(res, 404, {
            error: err instanceof Error ? err.message : `Artifact "${kind}" not available`,
          });
        }
        return;
      }

      // Add pre-bought COTS PCB / hardware from offline catalog
      if (pathname === '/api/catalog/add' && req.method === 'POST') {
        const body = await readJsonBody<{
          catalogId: string;
          varName?: string;
          at?: [number, number, number];
          explodeVectorMm?: [number, number, number];
        }>(req);
        const rev = await runtime.store.addCatalogComponent({ ...body, author: 'human' });
        sendJson(res, 200, rev);
        return;
      }

      // 3D Annotations & Send-to-Agent queue
      if (pathname === '/api/annotations' && req.method === 'POST') {
        const body = await readJsonBody<{
          revisionId: string;
          partId?: string;
          positionMm: [number, number, number];
          normal?: [number, number, number];
          cameraView?: string;
          text: string;
          severity?: 'note' | 'change_request' | 'blocker';
          sendToAgent?: boolean;
        }>(req);
        const pin = await runtime.store.addAnnotation({ ...body, author: 'human' });
        sendJson(res, 200, pin);
        return;
      }

      if (pathname === '/api/annotations/send' && req.method === 'POST') {
        const body = await readJsonBody<{ pinIds?: string[] }>(req);
        const result = await runtime.store.sendAnnotationsToAgent(body.pinIds);
        sendJson(res, 200, result);
        return;
      }

      const resolveMatch = pathname.match(/^\/api\/annotations\/([^/]+)\/resolve$/);
      if (resolveMatch && req.method === 'POST') {
        const body = await readJsonBody<{ resolutionNote?: string; resolvedInRevisionId?: string }>(req);
        const pin = await runtime.store.resolveAnnotation(
          resolveMatch[1],
          body.resolutionNote || 'Resolved in UI',
          body.resolvedInRevisionId,
        );
        sendJson(res, 200, pin);
        return;
      }

      // Slicing & Print Approval Gate
      if (pathname === '/api/slices' && req.method === 'POST') {
        const body = await readJsonBody<{
          revisionId: string;
          presetId?: string;
          partIds?: string[];
          presetOverride?: Record<string, unknown>;
        }>(req);
        const slice = await runtime.runSlicerJob(
          'slice_part',
          `Slice ${body.revisionId}`,
          () =>
            runtime.store.sliceRevision({
              revisionId: body.revisionId,
              presetId: body.presetId,
              partIds: body.partIds,
              presetOverride: body.presetOverride,
              source: 'ui',
            }),
          requestOwner(req),
        );
        sendJson(res, 200, slice);
        return;
      }

      const approveMatch = pathname.match(/^\/api\/slices\/([^/]+)\/approve$/);
      if (approveMatch && req.method === 'POST') {
        const body = await readJsonBody<{ bedClearConfirmed: boolean }>(req);
        const slice = await runtime.store.approveSliceForPrint(
          approveMatch[1],
          Boolean(body.bedClearConfirmed),
        );
        sendJson(res, 200, slice);
        return;
      }

      // Printer endpoints (100% LAN-only + Virtual Mock)
      if (pathname === '/api/printer/discover' && req.method === 'POST') {
        const printers = await discoverCc2Printers(2500);
        sendJson(res, 200, { discovered: printers });
        return;
      }

      if (pathname === '/api/printer/config' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const result = await runtime.updatePrinterConfig(body);
        sendJson(res, result.error ? 502 : 200, result);
        return;
      }

      if (pathname === '/api/printer/print' && req.method === 'POST') {
        const body = await readJsonBody<{ sliceId: string; bedLeveling?: boolean }>(req);
        const result = await runtime.uploadAndStartSlice(body.sliceId, {
          bedLeveling: body.bedLeveling ?? true,
          owner: requestOwner(req),
        });
        sendJson(res, 200, result);
        return;
      }

      if (pathname === '/api/printer/control' && req.method === 'POST') {
        const body = await readJsonBody<{
          action: 'pause' | 'resume' | 'stop' | 'light_on' | 'light_off' | 'speed' | 'mock_fault';
          speedMode?: 'silent' | 'standard' | 'sport' | 'ludicrous';
          mockFault?: 'filament_runout' | 'thermal_warning' | 'spaghetti_detected' | 'clear';
        }>(req);

        switch (body.action) {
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
            await runtime.printer.setSpeedMode(body.speedMode ?? 'standard');
            break;
          case 'mock_fault':
            if (runtime.printer.triggerMockFault) {
              await runtime.printer.triggerMockFault(body.mockFault ?? 'clear');
            }
            break;
        }
        sendJson(res, 200, runtime.printer.getTelemetry());
        return;
      }

      if (pathname === '/api/printer/camera/snapshot' && (req.method === 'GET' || req.method === 'HEAD')) {
        const frame = await runtime.printer.captureCameraSnapshot();
        res.writeHead(200, {
          'Content-Type': frame.mimeType,
          'Cache-Control': 'no-store',
          'Access-Control-Allow-Origin': '*',
        });
        res.end(req.method === 'HEAD' ? undefined : frame.data);
        return;
      }

      if (pathname === '/api/nudge/config' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const cfg = await runtime.store.updateNudgeConfig(body);
        sendJson(res, 200, cfg);
        return;
      }

      // Build Management Alerts endpoints
      if (pathname === '/api/alerts/ack-all' && req.method === 'POST') {
        const count = await runtime.store.acknowledgeAllAlerts();
        sendJson(res, 200, { acknowledged: count });
        return;
      }

      const alertAckMatch = pathname.match(/^\/api\/alerts\/([^/]+)\/ack$/);
      if (alertAckMatch && req.method === 'POST') {
        const alert = await runtime.store.acknowledgeAlert(alertAckMatch[1]);
        sendJson(res, 200, alert);
        return;
      }

      const alertEscalateMatch = pathname.match(/^\/api\/alerts\/([^/]+)\/escalate$/);
      if (alertEscalateMatch && req.method === 'POST') {
        const result = await runtime.store.escalateAlertToAgent(alertEscalateMatch[1]);
        sendJson(res, 200, result);
        return;
      }

      // Static Oversight UI serving (production build from packages/web/dist)
      if (!pathname.startsWith('/api/')) {
        const requested = pathname === '/' ? '/index.html' : pathname;
        const candidate = path.join(WEB_DIST_DIR, path.normalize(requested));
        if (candidate.startsWith(WEB_DIST_DIR)) {
          try {
            await fs.access(candidate);
            await sendFile(res, candidate);
            return;
          } catch {
            // SPA fallback to index.html
            try {
              await fs.access(path.join(WEB_DIST_DIR, 'index.html'));
              await sendFile(res, path.join(WEB_DIST_DIR, 'index.html'));
              return;
            } catch {
              sendJson(res, 200, {
                name: 'BuilderFlow Daemon',
                status: 'running',
                uiNote: 'Run `npm run build:web` or `npm run dev:web` to serve the 3D Oversight UI.',
                mcpUrl: `http://${opts.host}:${opts.port}/mcp`,
              });
              return;
            }
          }
        }
      }

      sendJson(res, 404, { error: `Unknown endpoint: ${req.method} ${pathname}` });
    } catch (err) {
      sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  const wss = new WebSocketServer({ server, path: '/ws' });
  wss.on('connection', (ws, req) => {
    wsClients.add(ws);
    const clientId = `ws-${crypto.randomBytes(4).toString('hex')}`;
    const remoteAddr = req.socket.remoteAddress || 'unknown';
    runtime.coordinator.registerClient({
      id: clientId,
      label: requestOwner(req) || 'Oversight UI',
      host: remoteAddr,
    });
    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(String(raw)) as { type?: string; label?: string; host?: string };
        if (msg.type === 'hello') {
          runtime.coordinator.registerClient({
            id: clientId,
            label: msg.label || 'Oversight UI',
            host: msg.host || remoteAddr,
          });
        }
      } catch {
        // ignore malformed client messages
      }
    });
    const state = runtime.store.getState();
    ws.send(
      JSON.stringify({
        type: 'init',
        data: {
          state,
          telemetry: runtime.printer.getTelemetry(),
          projects: runtime.listProjects(),
          uiState: state.uiState,
          dfm: state.lastDfm ?? null,
          constraints: state.constraints,
          presets: DEFAULT_SLICE_PRESETS,
          catalog: HARDWARE_CATALOG.map(({ scultaSnippet: _s, ...meta }) => meta),
          coordinator: runtime.coordinator.getSnapshot(),
        },
      }),
    );
    ws.on('close', () => {
      wsClients.delete(ws);
      runtime.coordinator.unregisterClient(clientId);
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(opts.port, opts.host, () => resolve());
  });

  return {
    server,
    close: async () => {
      unsubState();
      unsubUi();
      unsubProjectSwitch();
      unsubTelemetry();
      unsubCoordinator();
      for (const ws of wsClients) {
        ws.close();
      }
      wss.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
