import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  DEFAULT_SLICE_PRESETS,
  ELEGOO_CENTAURI_2_VOLUME,
  type AgentActivityEvent,
  type AlertCategory,
  type AlertSeverity,
  type AnnotationPin,
  type BuildAlert,
  type DesignRevision,
  type NudgeConfig,
  type PartMetadataOverride,
  type PartRole,
  type PrinterConfig,
  type ProjectState,
  type SlicePreset,
  type SliceResult,
} from './types.js';
import { evaluateScultaAssembly } from './engines/sculta.js';
import { importExternalModel } from './engines/solidcraft.js';
import { findCatalogItem } from './catalog/hardware.js';
import { sliceRevisionForCentauri2 } from './slicer/orca.js';
import { STARTER_ASSEMBLY_CODE } from './demo/starter-assembly.js';

const execFileAsync = promisify(execFile);

export class ProjectStore {
  private state!: ProjectState;
  private readonly stateDir: string;
  private readonly stateFile: string;
  private readonly revisionsDir: string;
  private readonly slicesDir: string;
  private listeners = new Set<(state: ProjectState) => void>();

  constructor(private readonly workspaceDir: string) {
    this.stateDir = path.join(workspaceDir, '.builderflow');
    this.stateFile = path.join(this.stateDir, 'state.json');
    this.revisionsDir = path.join(this.stateDir, 'revisions');
    this.slicesDir = path.join(this.stateDir, 'slices');
  }

  onChange(listener: (state: ProjectState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(): void {
    const snap = this.getState();
    for (const listener of this.listeners) {
      listener(snap);
    }
  }

  getState(): ProjectState {
    return structuredClone(this.state);
  }

  getStateDir(): string {
    return this.stateDir;
  }

  async init(opts?: { name?: string; seedDemo?: boolean }): Promise<ProjectState> {
    await fs.mkdir(this.stateDir, { recursive: true });
    await fs.mkdir(this.revisionsDir, { recursive: true });
    await fs.mkdir(this.slicesDir, { recursive: true });

    try {
      const raw = await fs.readFile(this.stateFile, 'utf8');
      this.state = JSON.parse(raw) as ProjectState;
      this.state.workspaceDir = this.workspaceDir;
      if (!Array.isArray(this.state.alerts)) this.state.alerts = [];
      return this.getState();
    } catch {
      this.state = {
        id: `proj-${crypto.randomBytes(4).toString('hex')}`,
        name: opts?.name ?? path.basename(this.workspaceDir),
        description: 'Agent-forward 3D hardware assembly & Elegoo Centauri 2 print workbench',
        workspaceDir: this.workspaceDir,
        buildVolumeMm: { ...ELEGOO_CENTAURI_2_VOLUME },
        revisions: [],
        annotations: [],
        slices: [],
        alerts: [],
        printerConfig: {
          mode: 'mock',
          host: process.env.ELEGOO_HOST || '192.168.1.150',
          port: Number(process.env.ELEGOO_MQTT_PORT || 1883),
          httpPort: Number(process.env.ELEGOO_HTTP_PORT || 80),
          accessCode: process.env.ELEGOO_TOKEN || '123456',
          serialNumber: process.env.ELEGOO_SN || '',
          firmware: 'stock',
        },
        nudgeConfig: {
          command: process.env.BUILDERFLOW_NUDGE_CMD,
          webhookUrl: process.env.BUILDERFLOW_NUDGE_WEBHOOK,
        },
        activity: [],
      };
      await this.save();

      if (opts?.seedDemo !== false) {
        await this.evaluateScultaRevision({
          code: STARTER_ASSEMBLY_CODE,
          summary: 'Initial ESP32-S3 smart enclosure assembly (printable housing + pre-bought PCBs & M3 inserts)',
          author: 'agent',
          agentClient: 'builderflow-starter',
          commitGit: false,
        });
      }
      return this.getState();
    }
  }

  private async save(): Promise<void> {
    await fs.writeFile(this.stateFile, JSON.stringify(this.state, null, 2), 'utf8');
    this.emit();
  }

  async logActivity(event: Omit<AgentActivityEvent, 'id' | 'timestamp'>): Promise<void> {
    this.state.activity.unshift({
      id: `act-${crypto.randomBytes(4).toString('hex')}`,
      timestamp: new Date().toISOString(),
      ...event,
    });
    if (this.state.activity.length > 200) {
      this.state.activity.length = 200;
    }
    await this.save();
  }

  getActiveRevision(): DesignRevision | undefined {
    if (!this.state.activeRevisionId) return this.state.revisions.at(-1);
    return this.state.revisions.find((r) => r.id === this.state.activeRevisionId);
  }

  getRevision(revisionId: string): DesignRevision | undefined {
    return this.state.revisions.find((r) => r.id === revisionId);
  }

  async setActiveRevision(revisionId: string): Promise<DesignRevision> {
    const rev = this.getRevision(revisionId);
    if (!rev) throw new Error(`Revision "${revisionId}" not found.`);
    this.state.activeRevisionId = rev.id;
    await this.save();
    return rev;
  }

  private async tryGitCheckpoint(revId: string, summary: string): Promise<string | undefined> {
    try {
      await execFileAsync('git', ['-C', this.workspaceDir, 'rev-parse', '--is-inside-work-tree'], {
        timeout: 3000,
      });
      const revDirRel = path.relative(this.workspaceDir, path.join(this.revisionsDir, revId));
      await execFileAsync('git', ['-C', this.workspaceDir, 'add', path.join(revDirRel, 'design.sculta')], {
        timeout: 5000,
      });
      const { stdout: statusOut } = await execFileAsync(
        'git',
        ['-C', this.workspaceDir, 'status', '--porcelain', '--', path.join(revDirRel, 'design.sculta')],
        { timeout: 3000 },
      );
      if (!statusOut.trim()) return undefined;
      await execFileAsync(
        'git',
        ['-C', this.workspaceDir, 'commit', '-m', `builderflow(${revId}): ${summary.slice(0, 72)}`],
        { timeout: 5000 },
      );
      const { stdout } = await execFileAsync('git', ['-C', this.workspaceDir, 'rev-parse', '--short', 'HEAD'], {
        timeout: 3000,
      });
      return stdout.trim();
    } catch {
      return undefined;
    }
  }

  async evaluateScultaRevision(input: {
    code: string;
    summary: string;
    author?: 'agent' | 'human';
    agentClient?: string;
    partOverrides?: Record<string, PartMetadataOverride>;
    strict?: boolean;
    commitGit?: boolean;
  }): Promise<DesignRevision> {
    const revNumber = this.state.revisions.length + 1;
    const id = `rev-${String(revNumber).padStart(4, '0')}`;
    const outputDir = path.join(this.revisionsDir, id);

    const evaluated = await evaluateScultaAssembly({
      code: input.code,
      outputDir,
      buildVolumeMm: this.state.buildVolumeMm,
      partOverrides: input.partOverrides,
      strict: input.strict ?? true,
    });

    const gitCommit = input.commitGit ? await this.tryGitCheckpoint(id, input.summary) : undefined;

    const revision: DesignRevision = {
      id,
      revNumber,
      parentId: this.state.activeRevisionId,
      createdAt: new Date().toISOString(),
      author: input.author ?? 'agent',
      agentClient: input.agentClient,
      summary: input.summary,
      engine: 'sculta',
      sourceCode: input.code,
      gitCommit,
      parts: evaluated.parts,
      partOverrides: input.partOverrides,
      metrics: evaluated.metrics,
      artifacts: evaluated.artifacts,
      status: 'awaiting_review',
    };

    this.state.revisions.push(revision);
    this.state.activeRevisionId = revision.id;
    await this.logActivity({
      source: input.author === 'human' ? 'ui' : 'mcp',
      tool: 'design_eval',
      summary: `${id}: ${input.summary} (${evaluated.parts.length} parts, ${evaluated.elapsedMs} ms)`,
      detail: {
        revisionId: id,
        printableParts: evaluated.metrics.printablePartCount,
        nonPrintableParts: evaluated.metrics.nonPrintablePartCount,
        lintCount: evaluated.metrics.lintIssues.length,
      },
      status: 'ok',
    });

    await this.syncDesignAlertsForRevision(revision);
    return revision;
  }

  async importExternalPartRevision(input: {
    filePath: string;
    partId: string;
    role: PartRole;
    label?: string;
    material?: string;
    notes?: string;
    summary?: string;
    author?: 'agent' | 'human';
  }): Promise<DesignRevision> {
    const revNumber = this.state.revisions.length + 1;
    const id = `rev-${String(revNumber).padStart(4, '0')}`;
    const outputDir = path.join(this.revisionsDir, id);

    const evaluated = await importExternalModel({
      filePath: input.filePath,
      partId: input.partId,
      role: input.role,
      label: input.label,
      material: input.material,
      notes: input.notes,
      outputDir,
      buildVolumeMm: this.state.buildVolumeMm,
    });

    const revision: DesignRevision = {
      id,
      revNumber,
      parentId: this.state.activeRevisionId,
      createdAt: new Date().toISOString(),
      author: input.author ?? 'agent',
      summary: input.summary ?? `Imported ${path.basename(input.filePath)} as ${input.partId} (${input.role})`,
      engine: input.filePath.endsWith('.sc') || input.filePath.endsWith('.solidcraft') ? 'solidcraft' : 'import',
      parts: evaluated.parts,
      metrics: evaluated.metrics,
      artifacts: evaluated.artifacts,
      status: 'awaiting_review',
    };

    this.state.revisions.push(revision);
    this.state.activeRevisionId = revision.id;
    await this.logActivity({
      source: input.author === 'human' ? 'ui' : 'mcp',
      tool: 'design_import',
      summary: `${id}: Imported ${input.partId} (${input.role})`,
      status: 'ok',
    });

    return revision;
  }

  /**
   * Appends a built-in pre-bought PCB or COTS hardware item from the offline catalog
   * into the active revision's Sculta source and evaluates a new revision.
   */
  async addCatalogComponent(input: {
    catalogId: string;
    varName?: string;
    at?: [number, number, number];
    explodeVectorMm?: [number, number, number];
    author?: 'agent' | 'human';
  }): Promise<DesignRevision> {
    const item = findCatalogItem(input.catalogId);
    if (!item) {
      throw new Error(`Unknown hardware catalog item "${input.catalogId}".`);
    }
    const active = this.getActiveRevision();
    if (!active?.sourceCode) {
      throw new Error('Active revision does not have editable Sculta source code.');
    }

    const baseName = (input.varName ?? item.id).replace(/[^a-zA-Z0-9_]/g, '_');
    let uniqueName = baseName;
    let suffix = 2;
    while (active.parts.some((p) => p.id === uniqueName)) {
      uniqueName = `${baseName}_${suffix++}`;
    }

    const at = input.at ?? [0, 0, Math.round((active.metrics.bboxMm.max[2] + 4) * 10) / 10];
    const explode = input.explodeVectorMm ?? [0, 32, 18];
    const directive = `# @part ${uniqueName} role=${item.category} label="${item.name}" material="${item.material}" color="${item.colorHex}" explode=(${explode.join(', ')}) notes="${item.summary} (do not print)"`;
    const snippet = item.scultaSnippet(uniqueName, at);

    const updatedCode = `${active.sourceCode.trimEnd()}\n\n${directive}\n${snippet}\n`;

    return this.evaluateScultaRevision({
      code: updatedCode,
      summary: `Added non-printable ${item.name} (${uniqueName}) to assembly`,
      author: input.author ?? 'human',
      strict: false,
    });
  }

  /**
   * Updates a part's role (e.g. printable <-> pcb/hardware), label, material, or explode vector
   * without needing to rewrite geometry code.
   */
  async updatePartMetadata(revisionId: string, partId: string, patch: Partial<PartMetadataOverride>): Promise<DesignRevision> {
    const rev = this.getRevision(revisionId);
    if (!rev) throw new Error(`Revision "${revisionId}" not found.`);
    const part = rev.parts.find((p) => p.id === partId);
    if (!part) throw new Error(`Part "${partId}" not found in ${revisionId}.`);

    if (patch.label !== undefined) part.label = patch.label;
    if (patch.role !== undefined) {
      part.role = patch.role;
      part.printable = patch.role === 'printable';
    }
    if (patch.material !== undefined) part.material = patch.material;
    if (patch.colorHex !== undefined) part.colorHex = patch.colorHex;
    if (patch.notes !== undefined) part.notes = patch.notes;
    if (patch.explodeVectorMm !== undefined) part.explodeVectorMm = patch.explodeVectorMm;

    rev.metrics.printablePartCount = rev.parts.filter((p) => p.printable).length;
    rev.metrics.nonPrintablePartCount = rev.parts.length - rev.metrics.printablePartCount;

    await this.save();
    return rev;
  }

  async addAnnotation(input: {
    revisionId: string;
    partId?: string;
    positionMm: [number, number, number];
    normal?: [number, number, number];
    cameraView?: string;
    text: string;
    severity?: 'note' | 'change_request' | 'blocker';
    author?: 'human' | 'agent';
    sendToAgent?: boolean;
  }): Promise<AnnotationPin> {
    const rev = this.getRevision(input.revisionId);
    if (!rev) throw new Error(`Revision "${input.revisionId}" not found.`);

    const pin: AnnotationPin = {
      id: `pin-${crypto.randomBytes(4).toString('hex')}`,
      revisionId: input.revisionId,
      partId: input.partId,
      createdAt: new Date().toISOString(),
      author: input.author ?? 'human',
      positionMm: [
        Math.round(input.positionMm[0] * 100) / 100,
        Math.round(input.positionMm[1] * 100) / 100,
        Math.round(input.positionMm[2] * 100) / 100,
      ],
      normal: input.normal,
      cameraView: input.cameraView,
      text: input.text,
      severity: input.severity ?? 'change_request',
      status: input.sendToAgent ? 'sent_to_agent' : 'open',
      replies: [],
    };

    this.state.annotations.push(pin);
    if (pin.status === 'sent_to_agent') {
      rev.status = 'changes_requested';
    }

    await this.logActivity({
      source: input.author === 'agent' ? 'mcp' : 'ui',
      tool: 'review_pin',
      summary: `${pin.partId ? `[${pin.partId}] ` : ''}${pin.text.slice(0, 80)}`,
      detail: { pinId: pin.id, positionMm: pin.positionMm, status: pin.status },
      status: pin.status === 'sent_to_agent' ? 'pending' : 'ok',
    });

    if (input.sendToAgent) {
      await this.dispatchAgentNudge([pin]);
    }

    return pin;
  }

  async sendAnnotationsToAgent(pinIds?: string[]): Promise<{ sent: AnnotationPin[]; prompt: string; nudged: boolean }> {
    const targets = this.state.annotations.filter(
      (a) => a.status !== 'resolved' && (!pinIds || pinIds.includes(a.id)),
    );
    for (const pin of targets) {
      pin.status = 'sent_to_agent';
      const rev = this.getRevision(pin.revisionId);
      if (rev && rev.status !== 'printed') {
        rev.status = 'changes_requested';
      }
    }
    await this.save();

    const prompt = this.buildAgentReviewPrompt(targets);
    const nudged = await this.dispatchAgentNudge(targets);
    await this.logActivity({
      source: 'ui',
      tool: 'send_to_agent',
      summary: `Queued ${targets.length} annotation(s) for t3code / Antigravity MCP pickup`,
      detail: { pinIds: targets.map((t) => t.id), nudged },
      status: 'pending',
    });
    return { sent: targets, prompt, nudged };
  }

  buildAgentReviewPrompt(pins: AnnotationPin[]): string {
    const active = this.getActiveRevision();
    const lines = [
      `BuilderFlow review handoff for project "${this.state.name}" (active revision: ${active?.id ?? 'none'}):`,
      ...pins.map(
        (p, idx) =>
          `${idx + 1}. [${p.severity.toUpperCase()}]${p.partId ? ` part="${p.partId}"` : ''} @ (${p.positionMm.join(', ')}) mm — ${p.text} (pin_id=${p.id})`,
      ),
      `Call BuilderFlow MCP \`review_list\` to inspect details, update the Sculta assembly with \`design_eval\`, and mark pins resolved with \`review_resolve\`.`,
    ];
    return lines.join('\n');
  }

  private async dispatchAgentNudge(pins: AnnotationPin[]): Promise<boolean> {
    if (pins.length === 0) return false;
    let nudged = false;
    const prompt = this.buildAgentReviewPrompt(pins);

    if (this.state.nudgeConfig.webhookUrl) {
      try {
        await fetch(this.state.nudgeConfig.webhookUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            event: 'builderflow.review_requested',
            project: this.state.name,
            activeRevisionId: this.state.activeRevisionId,
            pins,
            prompt,
          }),
        });
        nudged = true;
      } catch {
        // non-fatal; MCP queue still holds the pins
      }
    }

    if (this.state.nudgeConfig.command) {
      try {
        const parts = this.state.nudgeConfig.command.split(/\s+/).filter(Boolean);
        if (parts.length > 0) {
          await execFileAsync(parts[0], [...parts.slice(1), prompt], { timeout: 10_000 });
          nudged = true;
        }
      } catch {
        // non-fatal
      }
    }

    return nudged;
  }

  async resolveAnnotation(pinId: string, resolutionNote: string, resolvedInRevisionId?: string): Promise<AnnotationPin> {
    const pin = this.state.annotations.find((a) => a.id === pinId);
    if (!pin) throw new Error(`Annotation "${pinId}" not found.`);
    pin.status = 'resolved';
    pin.resolutionNote = resolutionNote;
    pin.resolvedInRevisionId = resolvedInRevisionId ?? this.state.activeRevisionId;
    pin.replies.push({
      id: `rep-${crypto.randomBytes(3).toString('hex')}`,
      author: 'agent',
      text: resolutionNote,
      createdAt: new Date().toISOString(),
    });
    await this.save();
    return pin;
  }

  async sliceRevision(input: {
    revisionId: string;
    presetId?: string;
    presetOverride?: Partial<SlicePreset>;
    partIds?: string[];
    source?: 'mcp' | 'ui';
  }): Promise<SliceResult> {
    const rev = this.getRevision(input.revisionId);
    if (!rev) throw new Error(`Revision "${input.revisionId}" not found.`);

    const basePreset =
      DEFAULT_SLICE_PRESETS.find((p) => p.id === input.presetId) ?? DEFAULT_SLICE_PRESETS[0];
    const preset: SlicePreset = {
      ...basePreset,
      ...(input.presetOverride ?? {}),
    };

    const result = await sliceRevisionForCentauri2({
      revision: rev,
      preset,
      partIds: input.partIds,
      outputDir: this.slicesDir,
    });

    this.state.slices.push(result);
    rev.status = 'sliced';
    await this.logActivity({
      source: input.source ?? 'slicer',
      tool: 'slice_part',
      summary: `Sliced ${rev.id} (${result.partIds.join(', ')}) via ${result.engine}: ${Math.round(result.estimatedTimeSec / 60)}m, ${result.filamentGrams}g ${preset.filament}`,
      detail: { sliceId: result.id, partIds: result.partIds, warnings: result.warnings },
      status: 'ok',
    });

    return result;
  }

  async approveSliceForPrint(sliceId: string, bedClearConfirmed: boolean): Promise<SliceResult> {
    const slice = this.state.slices.find((s) => s.id === sliceId);
    if (!slice) throw new Error(`Slice "${sliceId}" not found.`);
    slice.bedClearConfirmed = bedClearConfirmed;
    slice.approvedForPrint = bedClearConfirmed;
    slice.approvedAt = bedClearConfirmed ? new Date().toISOString() : undefined;

    const rev = this.getRevision(slice.revisionId);
    if (rev && bedClearConfirmed) {
      rev.status = 'approved';
    }

    await this.logActivity({
      source: 'ui',
      tool: 'approve_print',
      summary: bedClearConfirmed
        ? `Human approved ${slice.id} for Elegoo Centauri 2 print (bed confirmed clear)`
        : `Revoked print approval for ${slice.id}`,
      status: 'ok',
    });

    return slice;
  }

  async updatePrinterConfig(patch: Partial<PrinterConfig>): Promise<PrinterConfig> {
    this.state.printerConfig = {
      ...this.state.printerConfig,
      ...patch,
    };
    await this.save();
    return this.state.printerConfig;
  }

  async updateNudgeConfig(patch: Partial<NudgeConfig>): Promise<NudgeConfig> {
    this.state.nudgeConfig = {
      ...this.state.nudgeConfig,
      ...patch,
    };
    await this.save();
    return this.state.nudgeConfig;
  }

  compareRevisions(fromId: string, toId: string): Record<string, unknown> {
    const a = this.getRevision(fromId);
    const b = this.getRevision(toId);
    if (!a || !b) {
      throw new Error(`Cannot diff revisions "${fromId}" -> "${toId}": revision not found.`);
    }
    const aParts = new Map(a.parts.map((p) => [p.id, p]));
    const bParts = new Map(b.parts.map((p) => [p.id, p]));

    const added = b.parts.filter((p) => !aParts.has(p.id)).map((p) => p.id);
    const removed = a.parts.filter((p) => !bParts.has(p.id)).map((p) => p.id);
    const changed = b.parts
      .filter((p) => aParts.has(p.id))
      .map((bp) => {
        const ap = aParts.get(bp.id)!;
        const deltaVol = Math.round((bp.volumeMm3 - ap.volumeMm3) * 100) / 100;
        const deltaSize = [
          Math.round((bp.bboxMm.size[0] - ap.bboxMm.size[0]) * 100) / 100,
          Math.round((bp.bboxMm.size[1] - ap.bboxMm.size[1]) * 100) / 100,
          Math.round((bp.bboxMm.size[2] - ap.bboxMm.size[2]) * 100) / 100,
        ];
        return { id: bp.id, role: bp.role, deltaVolMm3: deltaVol, deltaSizeMm: deltaSize };
      })
      .filter((c) => c.deltaVolMm3 !== 0 || c.deltaSizeMm.some((d) => d !== 0));

    return {
      from: a.id,
      to: b.id,
      addedParts: added,
      removedParts: removed,
      changedParts: changed,
      deltaLintCount: b.metrics.lintIssues.length - a.metrics.lintIssues.length,
    };
  }

  async raiseAlert(input: {
    code: string;
    severity: AlertSeverity;
    category: AlertCategory;
    title: string;
    message: string;
    partId?: string;
    revisionId?: string;
    dedupe?: boolean;
  }): Promise<BuildAlert> {
    if (input.dedupe !== false) {
      const existing = this.state.alerts.find(
        (a) =>
          !a.acknowledged &&
          a.code === input.code &&
          a.partId === input.partId &&
          a.revisionId === input.revisionId &&
          a.message === input.message,
      );
      if (existing) return existing;
    }

    const alert: BuildAlert = {
      id: `alt-${crypto.randomBytes(4).toString('hex')}`,
      code: input.code,
      severity: input.severity,
      category: input.category,
      title: input.title,
      message: input.message,
      partId: input.partId,
      revisionId: input.revisionId,
      createdAt: new Date().toISOString(),
      acknowledged: false,
    };

    this.state.alerts.unshift(alert);
    if (this.state.alerts.length > 120) {
      this.state.alerts.length = 120;
    }
    await this.save();

    // Optional offline LAN webhook dispatch (e.g. local ntfy / Home Assistant / Gotify)
    if (this.state.nudgeConfig.webhookUrl && input.severity !== 'info') {
      void fetch(this.state.nudgeConfig.webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ event: 'builderflow.alert', project: this.state.name, alert }),
      }).catch(() => {});
    }

    return alert;
  }

  async acknowledgeAlert(alertId: string): Promise<BuildAlert> {
    const alert = this.state.alerts.find((a) => a.id === alertId);
    if (!alert) throw new Error(`Alert "${alertId}" not found.`);
    alert.acknowledged = true;
    alert.acknowledgedAt = new Date().toISOString();
    await this.save();
    return alert;
  }

  async acknowledgeAllAlerts(): Promise<number> {
    let count = 0;
    const now = new Date().toISOString();
    for (const alert of this.state.alerts) {
      if (!alert.acknowledged) {
        alert.acknowledged = true;
        alert.acknowledgedAt = now;
        count += 1;
      }
    }
    await this.save();
    return count;
  }

  async escalateAlertToAgent(alertId: string): Promise<{ alert: BuildAlert; pin: AnnotationPin; prompt: string }> {
    const alert = this.state.alerts.find((a) => a.id === alertId);
    if (!alert) throw new Error(`Alert "${alertId}" not found.`);
    const targetRev = (alert.revisionId ? this.getRevision(alert.revisionId) : undefined) ?? this.getActiveRevision();
    if (!targetRev) throw new Error('No revision available to attach escalated alert.');

    const targetPart = alert.partId ? targetRev.parts.find((p) => p.id === alert.partId) : undefined;
    const pos: [number, number, number] = targetPart?.centerMm ?? [0, 0, targetRev.metrics.bboxMm.max[2]];

    const pin = await this.addAnnotation({
      revisionId: targetRev.id,
      partId: alert.partId,
      positionMm: pos,
      text: `[BUILD ALERT · ${alert.code}] ${alert.title}: ${alert.message}`,
      severity: alert.severity === 'critical' ? 'blocker' : 'change_request',
      author: 'human',
      sendToAgent: true,
    });

    alert.escalatedToAgent = true;
    await this.save();
    return { alert, pin, prompt: this.buildAgentReviewPrompt([pin]) };
  }

  async syncDesignAlertsForRevision(rev: DesignRevision): Promise<void> {
    for (const issue of rev.metrics.lintIssues) {
      if (issue.severity === 'error' || issue.code === 'HARDWARE_COLLISION' || issue.code === 'BUILD_VOLUME_EXCEEDED') {
        await this.raiseAlert({
          code: issue.code,
          severity: 'critical',
          category: 'design',
          title: issue.code === 'HARDWARE_COLLISION' ? 'Hardware / PCB Collision Detected' : 'Build Volume Exceeded',
          message: issue.message,
          partId: issue.part,
          revisionId: rev.id,
        });
      } else if (issue.code === 'THIN_WALL_FDM') {
        await this.raiseAlert({
          code: issue.code,
          severity: 'warning',
          category: 'design',
          title: 'Thin Wall Warning (FDM)',
          message: issue.message,
          partId: issue.part,
          revisionId: rev.id,
        });
      }
    }

    // Warn if an older slice is still approved while a newer revision was created
    const staleApproved = this.state.slices.find((s) => s.approvedForPrint && s.revisionId !== rev.id);
    if (staleApproved) {
      await this.raiseAlert({
        code: 'STALE_SLICE',
        severity: 'warning',
        category: 'slicer',
        title: 'Approved Slice Is Behind Latest Revision',
        message: `Slice ${staleApproved.id} targets ${staleApproved.revisionId}, but active revision is now ${rev.id}. Re-slice before printing.`,
        revisionId: rev.id,
      });
    }
  }
}

