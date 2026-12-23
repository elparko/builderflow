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
  discoverCc2Printers,
  type BuildStepInput,
  type DesignConstraints,
  type ScultaArtifactKind,
  type UiControlState,
} from '@builderflow/core';
import type { BuilderFlowRuntime } from './runtime.js';
import { createBuilderFlowMcpServer } from './mcp.js';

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
  'Access-Control-Allow-Headers': 'Content-Type, Accept, Mcp-Session-Id, If-None-Match',
  'Access-Control-Expose-Headers': 'ETag',
};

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
        sendJson(res, 200, { ok: true, workspaceDir: runtime.workspaceDir, lanOnly: true });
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
        });
        return;
      }

      // Harness DFM, Design Constraints, and Fused Build-Step endpoints
      if (pathname === '/api/dfm' && req.method === 'GET') {
        const revId = url.searchParams.get('revisionId') || undefined;
        const state = runtime.store.getState();
        if (!revId && state.lastDfm && state.lastDfm.revisionId === state.activeRevisionId) {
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
        const result = await runtime.store.runBuildStep(body);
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

      // Evaluate a Sculta revision from UI or external client
      if (pathname === '/api/revisions/eval' && req.method === 'POST') {
        const body = await readJsonBody<{
          code: string;
          summary?: string;
          strict?: boolean;
          commitGit?: boolean;
        }>(req);
        const rev = await runtime.store.evaluateScultaRevision({
          code: body.code,
          summary: body.summary || 'Manual Sculta edit from Oversight UI',
          author: 'human',
          strict: body.strict ?? true,
          commitGit: body.commitGit ?? false,
        });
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
        const slice = await runtime.store.sliceRevision({
          revisionId: body.revisionId,
          presetId: body.presetId,
          partIds: body.partIds,
          presetOverride: body.presetOverride,
          source: 'ui',
        });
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
  wss.on('connection', (ws) => {
    wsClients.add(ws);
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
        },
      }),
    );
    ws.on('close', () => wsClients.delete(ws));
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
      for (const ws of wsClients) {
        ws.close();
      }
      wss.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
