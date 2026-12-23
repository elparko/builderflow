import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  DEFAULT_SLICE_PRESETS,
  ELEGOO_CENTAURI_2_VOLUME,
  createDefaultConstraints,
  createDefaultUiControlState,
  type AgentActivityEvent,
  type AlertCategory,
  type AlertSeverity,
  type AnnotationPin,
  type BuildAlert,
  type BuildStepInput,
  type BuildStepResult,
  type DesignConstraints,
  type DesignRevision,
  type DfmReport,
  type EvaluateScultaInput,
  type NudgeConfig,
  type PartMetadataOverride,
  type PartRole,
  type PrinterConfig,
  type ProjectState,
  type ProjectSummary,
  type ProjectsIndex,
  type ScultaArtifactKind,
  type SlicePreset,
  type SliceResult,
  type UiControlState,
} from './types.js';
import {
  evaluateScultaAssembly,
  materializeScultaArtifact,
  patchScultaPart,
} from './engines/sculta.js';
import { verifyAssemblyDfm } from './engines/dfm.js';
import {
  attachLeanDfmCheck,
  extractLeanDynamicSpec,
  leanResultToDfmCheck,
  runLeanVerify,
} from './engines/lean-verify.js';
import { importExternalModel } from './engines/solidcraft.js';
import { findCatalogItem } from './catalog/hardware.js';
import { sliceRevisionForCentauri2 } from './slicer/orca.js';
import { STARTER_ASSEMBLY_CODE } from './demo/starter-assembly.js';

const execFileAsync = promisify(execFile);

const STARTER_PROJECT_ID = 'esp32-smart-enclosure';
const DEFAULT_PROJECT_DESCRIPTION = 'Agent-forward 3D hardware assembly & Elegoo Centauri 2 print workbench';
const GLB_CACHE_MAX_ENTRIES = 32;

export function formatNextVersion(
  prevVersion: string | undefined,
  revNumber: number,
  bump: 'minor' | 'major' = 'minor',
): string {
  const match = prevVersion?.trim().match(/^V(\d+)\.(\d+)$/i);
  const major = match ? Number.parseInt(match[1], 10) : 1;
  const minor = match ? Number.parseInt(match[2], 10) : Math.max(0, revNumber - 1);

  if (bump === 'major') {
    return `V${String(major + 1).padStart(2, '0')}.00`;
  }

  if (revNumber === 1 && !prevVersion) {
    return 'V01.01';
  }

  const nextMinor = minor + 1;
  if (nextMinor > 99) {
    return `V${String(major + 1).padStart(2, '0')}.00`;
  }
  return `V${String(major).padStart(2, '0')}.${String(nextMinor).padStart(2, '0')}`;
}

function slugifyProjectId(input: string): string {
  const slug = input
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return slug || `proj-${crypto.randomBytes(3).toString('hex')}`;
}

function normalizeUiState(raw?: Partial<UiControlState>): UiControlState {
  const defaults = createDefaultUiControlState();
  if (!raw) return defaults;
  return {
    cameraPreset: raw.cameraPreset ?? defaults.cameraPreset,
    focusPartId: raw.focusPartId ?? null,
    soloPartId: raw.soloPartId ?? null,
    explodeFactor:
      typeof raw.explodeFactor === 'number' && Number.isFinite(raw.explodeFactor)
        ? Math.max(0, Math.min(2, raw.explodeFactor))
        : defaults.explodeFactor,
    showLabels: typeof raw.showLabels === 'boolean' ? raw.showLabels : defaults.showLabels,
    shading: raw.shading ?? defaults.shading,
    roleFilter: raw.roleFilter ?? defaults.roleFilter,
    cutEnabled: typeof raw.cutEnabled === 'boolean' ? raw.cutEnabled : defaults.cutEnabled,
    cutHeightMm:
      typeof raw.cutHeightMm === 'number' && Number.isFinite(raw.cutHeightMm)
        ? raw.cutHeightMm
        : defaults.cutHeightMm,
    activeDrawer: raw.activeDrawer ?? defaults.activeDrawer,
    labelOffsets:
      raw.labelOffsets && typeof raw.labelOffsets === 'object' ? { ...raw.labelOffsets } : {},
    agentCycle: {
      phase: raw.agentCycle?.phase ?? defaults.agentCycle.phase,
      message: raw.agentCycle?.message ?? defaults.agentCycle.message,
      updatedAt: raw.agentCycle?.updatedAt ?? defaults.agentCycle.updatedAt,
    },
  };
}

function normalizeConstraints(raw?: Partial<DesignConstraints>): DesignConstraints {
  const defaults = createDefaultConstraints();
  if (!raw) return defaults;
  return {
    nozzleMm:
      typeof raw.nozzleMm === 'number' && Number.isFinite(raw.nozzleMm) && raw.nozzleMm > 0
        ? raw.nozzleMm
        : defaults.nozzleMm,
    minWallMm:
      typeof raw.minWallMm === 'number' && Number.isFinite(raw.minWallMm) && raw.minWallMm > 0
        ? raw.minWallMm
        : defaults.minWallMm,
    minHardwareClearanceMm:
      typeof raw.minHardwareClearanceMm === 'number' &&
      Number.isFinite(raw.minHardwareClearanceMm) &&
      raw.minHardwareClearanceMm >= 0
        ? raw.minHardwareClearanceMm
        : defaults.minHardwareClearanceMm,
    requireGrounded:
      typeof raw.requireGrounded === 'boolean' ? raw.requireGrounded : defaults.requireGrounded,
    maxPrintTimeMin:
      typeof raw.maxPrintTimeMin === 'number' && Number.isFinite(raw.maxPrintTimeMin) && raw.maxPrintTimeMin > 0
        ? raw.maxPrintTimeMin
        : undefined,
    maxFilamentGrams:
      typeof raw.maxFilamentGrams === 'number' && Number.isFinite(raw.maxFilamentGrams) && raw.maxFilamentGrams > 0
        ? raw.maxFilamentGrams
        : undefined,
    customRules: Array.isArray(raw.customRules)
      ? raw.customRules.filter((r): r is string => typeof r === 'string' && r.trim().length > 0)
      : [],
  };
}

function defaultPrinterConfig(): PrinterConfig {
  return {
    mode: 'mock',
    host: process.env.ELEGOO_HOST || '192.168.1.150',
    port: Number(process.env.ELEGOO_MQTT_PORT || 1883),
    httpPort: Number(process.env.ELEGOO_HTTP_PORT || 80),
    accessCode: process.env.ELEGOO_TOKEN || '123456',
    serialNumber: process.env.ELEGOO_SN || '',
    firmware: 'stock',
  };
}

function defaultNudgeConfig(): NudgeConfig {
  return {
    command: process.env.BUILDERFLOW_NUDGE_CMD,
    webhookUrl: process.env.BUILDERFLOW_NUDGE_WEBHOOK,
  };
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

function computeEtag(bytes: Uint8Array): string {
  const hash = crypto.createHash('sha1').update(bytes).digest('hex').slice(0, 16);
  return `"${hash}-${bytes.byteLength}"`;
}

export class ProjectStore {
  private state!: ProjectState;
  private index: ProjectsIndex = { activeProjectId: '', projects: [] };
  private readonly rootStateDir: string;
  private readonly projectsDir: string;
  private readonly indexFile: string;
  private activeProjectDir: string;
  private stateFile: string;
  private revisionsDir: string;
  private slicesDir: string;
  private listeners = new Set<(state: ProjectState) => void>();
  private uiListeners = new Set<(uiState: UiControlState) => void>();
  private projectSwitchListeners = new Set<(state: ProjectState, projects: ProjectSummary[]) => void>();
  private glbCache = new Map<string, { bytes: Uint8Array; etag: string }>();
  private inflightArtifacts = new Map<string, Promise<{ path: string; bytes: Uint8Array }>>();
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(private readonly workspaceDir: string) {
    this.rootStateDir = path.join(workspaceDir, '.builderflow');
    this.projectsDir = path.join(this.rootStateDir, 'projects');
    this.indexFile = path.join(this.rootStateDir, 'projects.json');
    this.activeProjectDir = path.join(this.projectsDir, STARTER_PROJECT_ID);
    this.stateFile = path.join(this.activeProjectDir, 'state.json');
    this.revisionsDir = path.join(this.activeProjectDir, 'revisions');
    this.slicesDir = path.join(this.activeProjectDir, 'slices');
  }

  private setActivePaths(projectId: string): void {
    this.activeProjectDir = path.join(this.projectsDir, projectId);
    this.stateFile = path.join(this.activeProjectDir, 'state.json');
    this.revisionsDir = path.join(this.activeProjectDir, 'revisions');
    this.slicesDir = path.join(this.activeProjectDir, 'slices');
  }

  private async ensureActiveProjectDirs(): Promise<void> {
    await fs.mkdir(this.activeProjectDir, { recursive: true });
    await fs.mkdir(this.revisionsDir, { recursive: true });
    await fs.mkdir(this.slicesDir, { recursive: true });
  }

  private glbCacheKey(revId: string): string {
    return `${this.getActiveProjectId()}:${revId}`;
  }

  getCachedGlb(revId: string): Uint8Array | undefined {
    return this.getCachedGlbEntry(revId)?.bytes;
  }

  getCachedGlbEntry(revId: string): { bytes: Uint8Array; etag: string } | undefined {
    const key = this.glbCacheKey(revId);
    const entry = this.glbCache.get(key);
    if (!entry) return undefined;
    // Touch LRU recency
    this.glbCache.delete(key);
    this.glbCache.set(key, entry);
    return entry;
  }

  setCachedGlb(revId: string, bytes: Uint8Array): { bytes: Uint8Array; etag: string } {
    const key = this.glbCacheKey(revId);
    const entry = { bytes, etag: computeEtag(bytes) };
    if (this.glbCache.has(key)) {
      this.glbCache.delete(key);
    }
    this.glbCache.set(key, entry);
    while (this.glbCache.size > GLB_CACHE_MAX_ENTRIES) {
      const oldestKey = this.glbCache.keys().next().value;
      if (oldestKey === undefined) break;
      this.glbCache.delete(oldestKey);
    }
    return entry;
  }

  onChange(listener: (state: ProjectState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onUiChange(listener: (uiState: UiControlState) => void): () => void {
    this.uiListeners.add(listener);
    return () => this.uiListeners.delete(listener);
  }

  onProjectSwitch(listener: (state: ProjectState, projects: ProjectSummary[]) => void): () => void {
    this.projectSwitchListeners.add(listener);
    return () => this.projectSwitchListeners.delete(listener);
  }

  private emit(): void {
    if (this.listeners.size === 0) return;
    const snap = this.getState();
    for (const listener of this.listeners) {
      listener(snap);
    }
  }

  private emitUi(): void {
    if (this.uiListeners.size === 0) return;
    const snap = structuredClone(this.state.uiState);
    for (const listener of this.uiListeners) {
      listener(snap);
    }
  }

  private emitProjectSwitch(): void {
    if (this.projectSwitchListeners.size === 0) return;
    const stateSnap = this.getState();
    const projectsSnap = this.listProjects();
    for (const listener of this.projectSwitchListeners) {
      listener(stateSnap, projectsSnap);
    }
  }

  getState(): ProjectState {
    return structuredClone(this.state);
  }

  getStateDir(): string {
    return this.activeProjectDir;
  }

  getRootStateDir(): string {
    return this.rootStateDir;
  }

  getActiveProjectId(): string {
    return this.state?.id || this.index.activeProjectId;
  }

  listProjects(): ProjectSummary[] {
    return structuredClone(this.index.projects);
  }

  private createFreshProjectState(opts: {
    id: string;
    name: string;
    description?: string;
    printerConfig?: PrinterConfig;
    nudgeConfig?: NudgeConfig;
  }): ProjectState {
    return {
      id: opts.id,
      name: opts.name,
      description: opts.description ?? DEFAULT_PROJECT_DESCRIPTION,
      workspaceDir: this.workspaceDir,
      buildVolumeMm: { ...ELEGOO_CENTAURI_2_VOLUME },
      revisions: [],
      annotations: [],
      slices: [],
      alerts: [],
      printerConfig: opts.printerConfig ? structuredClone(opts.printerConfig) : defaultPrinterConfig(),
      nudgeConfig: opts.nudgeConfig ? structuredClone(opts.nudgeConfig) : defaultNudgeConfig(),
      activity: [],
      uiState: createDefaultUiControlState(),
      constraints: createDefaultConstraints(),
    };
  }

  private normalizeLoadedState(raw: ProjectState, expectedId?: string): ProjectState {
    const revisions = Array.isArray(raw.revisions) ? raw.revisions : [];
    let prevVersion: string | undefined;
    for (let i = 0; i < revisions.length; i += 1) {
      const rev = revisions[i];
      const revNum = typeof rev.revNumber === 'number' && rev.revNumber > 0 ? rev.revNumber : i + 1;
      if (!rev.version || !/^V\d+\.\d+$/i.test(rev.version)) {
        rev.version = formatNextVersion(prevVersion, revNum, 'minor');
      }
      prevVersion = rev.version;
    }

    const normalized: ProjectState = {
      ...raw,
      id: raw.id || expectedId || STARTER_PROJECT_ID,
      workspaceDir: this.workspaceDir,
      buildVolumeMm: raw.buildVolumeMm ?? { ...ELEGOO_CENTAURI_2_VOLUME },
      revisions,
      annotations: Array.isArray(raw.annotations) ? raw.annotations : [],
      slices: Array.isArray(raw.slices) ? raw.slices : [],
      alerts: Array.isArray(raw.alerts) ? raw.alerts : [],
      activity: Array.isArray(raw.activity) ? raw.activity : [],
      printerConfig: raw.printerConfig ?? defaultPrinterConfig(),
      nudgeConfig: raw.nudgeConfig ?? defaultNudgeConfig(),
      uiState: normalizeUiState(raw.uiState),
      constraints: normalizeConstraints(raw.constraints),
      lastDfm: raw.lastDfm,
    };
    return normalized;
  }

  private rewriteMigratedPaths(state: ProjectState, oldRoot: string, newProjectDir: string): void {
    const remap = (p?: string): string | undefined => {
      if (!p) return p;
      const oldRevPrefix = path.join(oldRoot, 'revisions');
      const oldSlicePrefix = path.join(oldRoot, 'slices');
      if (p.startsWith(oldRevPrefix)) {
        return path.join(newProjectDir, 'revisions', p.slice(oldRevPrefix.length));
      }
      if (p.startsWith(oldSlicePrefix)) {
        return path.join(newProjectDir, 'slices', p.slice(oldSlicePrefix.length));
      }
      return p;
    };

    for (const rev of state.revisions) {
      rev.artifacts.sourcePath = remap(rev.artifacts.sourcePath);
      rev.artifacts.glbPath = remap(rev.artifacts.glbPath);
      rev.artifacts.stlPath = remap(rev.artifacts.stlPath);
      rev.artifacts.threeMfPath = remap(rev.artifacts.threeMfPath);
      rev.artifacts.stepPath = remap(rev.artifacts.stepPath);
      rev.artifacts.previewPngPath = remap(rev.artifacts.previewPngPath);
      rev.artifacts.blueprintSvgPath = remap(rev.artifacts.blueprintSvgPath);
      for (const part of rev.parts) {
        part.stlPath = remap(part.stlPath);
        part.threeMfPath = remap(part.threeMfPath);
      }
    }
    for (const slice of state.slices) {
      const remapped = remap(slice.gcodePath);
      if (remapped) slice.gcodePath = remapped;
    }
  }

  private async saveIndex(): Promise<void> {
    const payload = JSON.stringify(this.index);
    const target = this.indexFile;
    this.writeQueue = this.writeQueue.then(
      () => fs.writeFile(target, payload, 'utf8'),
      () => fs.writeFile(target, payload, 'utf8'),
    );
    await this.writeQueue;
  }

  private touchActiveProjectInIndex(): void {
    if (!this.state) return;
    const now = new Date().toISOString();
    const existing = this.index.projects.find((p) => p.id === this.state.id);
    if (existing) {
      existing.name = this.state.name;
      existing.description = this.state.description;
      existing.updatedAt = now;
    } else {
      this.index.projects.push({
        id: this.state.id,
        name: this.state.name,
        description: this.state.description,
        createdAt: now,
        updatedAt: now,
      });
    }
    this.index.activeProjectId = this.state.id;
  }

  private async writeStateFiles(): Promise<void> {
    this.touchActiveProjectInIndex();
    const statePayload = JSON.stringify(this.state);
    const indexPayload = JSON.stringify(this.index);
    const stateTarget = this.stateFile;
    const indexTarget = this.indexFile;
    const task = async () => {
      await Promise.all([
        fs.writeFile(stateTarget, statePayload, 'utf8'),
        fs.writeFile(indexTarget, indexPayload, 'utf8'),
      ]);
    };
    this.writeQueue = this.writeQueue.then(task, task);
    await this.writeQueue;
  }

  private async commit(opts?: { emitState?: boolean; emitUi?: boolean }): Promise<void> {
    await this.writeStateFiles();
    if (opts?.emitState !== false) {
      this.emit();
    }
    if (opts?.emitUi) {
      this.emitUi();
    }
  }

  async init(opts?: { name?: string; description?: string; seedDemo?: boolean }): Promise<ProjectState> {
    await fs.mkdir(this.rootStateDir, { recursive: true });
    await fs.mkdir(this.projectsDir, { recursive: true });

    // 1. Load existing multi-project index if present
    if (await pathExists(this.indexFile)) {
      try {
        const rawIndex = JSON.parse(await fs.readFile(this.indexFile, 'utf8')) as ProjectsIndex;
        if (Array.isArray(rawIndex.projects) && rawIndex.projects.length > 0) {
          this.index = rawIndex;
          const activeId = rawIndex.projects.some((p) => p.id === rawIndex.activeProjectId)
            ? rawIndex.activeProjectId
            : rawIndex.projects[0].id;
          this.index.activeProjectId = activeId;
          this.setActivePaths(activeId);
          await this.ensureActiveProjectDirs();
          const rawState = JSON.parse(await fs.readFile(this.stateFile, 'utf8')) as ProjectState;
          this.state = this.normalizeLoadedState(rawState, activeId);
          if (!this.state.lastDfm) {
            const active = this.getActiveRevision();
            if (active) {
              this.state.lastDfm = this.computeDfmForRevision(active);
            }
          }
          return this.getState();
        }
      } catch {
        // Fall through to migration or fresh starter seed
      }
    }

    // 2. Migrate legacy single-project layout (.builderflow/state.json) if present
    const legacyStateFile = path.join(this.rootStateDir, 'state.json');
    if (await pathExists(legacyStateFile)) {
      try {
        const rawLegacy = JSON.parse(await fs.readFile(legacyStateFile, 'utf8')) as ProjectState;
        const migratedId = slugifyProjectId(rawLegacy.id || STARTER_PROJECT_ID);
        this.setActivePaths(migratedId);
        await fs.mkdir(this.activeProjectDir, { recursive: true });

        const legacyRevDir = path.join(this.rootStateDir, 'revisions');
        const legacySliceDir = path.join(this.rootStateDir, 'slices');
        if (await pathExists(legacyRevDir)) {
          await fs.rename(legacyRevDir, this.revisionsDir);
        }
        if (await pathExists(legacySliceDir)) {
          await fs.rename(legacySliceDir, this.slicesDir);
        }
        await this.ensureActiveProjectDirs();

        this.state = this.normalizeLoadedState({ ...rawLegacy, id: migratedId }, migratedId);
        this.rewriteMigratedPaths(this.state, this.rootStateDir, this.activeProjectDir);

        const now = new Date().toISOString();
        this.index = {
          activeProjectId: migratedId,
          projects: [
            {
              id: migratedId,
              name: this.state.name || 'ESP32 Smart Enclosure',
              description: this.state.description || DEFAULT_PROJECT_DESCRIPTION,
              createdAt: this.state.revisions[0]?.createdAt ?? now,
              updatedAt: now,
            },
          ],
        };
        await this.writeStateFiles();
        await fs.rm(legacyStateFile, { force: true });
        return this.getState();
      } catch {
        // Fall through to fresh starter seed if legacy state is corrupted
      }
    }

    // 3. Seed the initial starter project automatically
    const starterId = STARTER_PROJECT_ID;
    const now = new Date().toISOString();
    this.setActivePaths(starterId);
    await this.ensureActiveProjectDirs();

    this.state = this.createFreshProjectState({
      id: starterId,
      name: opts?.name ?? 'ESP32 Smart Enclosure',
      description: opts?.description ?? DEFAULT_PROJECT_DESCRIPTION,
    });
    this.index = {
      activeProjectId: starterId,
      projects: [
        {
          id: starterId,
          name: this.state.name,
          description: this.state.description,
          createdAt: now,
          updatedAt: now,
        },
      ],
    };
    await this.writeStateFiles();

    if (opts?.seedDemo !== false) {
      await this.evaluateScultaRevision({
        code: STARTER_ASSEMBLY_CODE,
        summary: 'Initial ESP32-S3 smart enclosure assembly (printable housing + pre-bought PCBs & M3 inserts)',
        author: 'agent',
        agentClient: 'builderflow-starter',
        commitGit: false,
      });
      // Reset initial UI state so the starter workspace opens cleanly unobstructed
      this.state.uiState = createDefaultUiControlState();
      await this.writeStateFiles();
    }

    return this.getState();
  }

  async createProject(input: {
    name: string;
    description?: string;
    seedDemo?: boolean;
    switchTo?: boolean;
  }): Promise<ProjectState> {
    const trimmedName = input.name.trim();
    if (!trimmedName) {
      throw new Error('Project name must be a non-empty string.');
    }

    const baseSlug = slugifyProjectId(trimmedName);
    let candidateId = baseSlug;
    let suffix = 2;
    while (this.index.projects.some((p) => p.id === candidateId)) {
      candidateId = `${baseSlug}-${suffix++}`;
    }

    const previousState = this.state;
    const previousActiveId = this.index.activeProjectId;
    const shouldSwitch = input.switchTo !== false;
    const now = new Date().toISOString();

    const newState = this.createFreshProjectState({
      id: candidateId,
      name: trimmedName,
      description: input.description?.trim() || DEFAULT_PROJECT_DESCRIPTION,
      printerConfig: previousState?.printerConfig,
      nudgeConfig: previousState?.nudgeConfig,
    });

    const summary: ProjectSummary = {
      id: candidateId,
      name: newState.name,
      description: newState.description,
      createdAt: now,
      updatedAt: now,
    };
    this.index.projects.push(summary);

    this.setActivePaths(candidateId);
    await this.ensureActiveProjectDirs();
    this.state = newState;
    this.index.activeProjectId = candidateId;
    await this.writeStateFiles();

    if (input.seedDemo) {
      await this.evaluateScultaRevision({
        code: STARTER_ASSEMBLY_CODE,
        summary: 'Initial ESP32-S3 smart enclosure assembly (printable housing + pre-bought PCBs & M3 inserts)',
        author: 'agent',
        agentClient: 'builderflow-starter',
        commitGit: false,
      });
      this.state.uiState = createDefaultUiControlState();
      await this.writeStateFiles();
    }

    const createdSnapshot = this.getState();

    if (shouldSwitch) {
      this.emitProjectSwitch();
      return createdSnapshot;
    }

    // Restore previous active project when switchTo === false
    if (previousState && previousActiveId) {
      this.index.activeProjectId = previousActiveId;
      this.setActivePaths(previousActiveId);
      this.state = previousState;
      await this.saveIndex();
    }
    return createdSnapshot;
  }

  async switchProject(projectIdOrName: string): Promise<ProjectState> {
    const needle = projectIdOrName.trim();
    if (!needle) {
      throw new Error('Project ID or name is required to switch projects.');
    }
    const lower = needle.toLowerCase();
    const target =
      this.index.projects.find((p) => p.id === needle) ??
      this.index.projects.find((p) => p.id.toLowerCase() === lower) ??
      this.index.projects.find((p) => p.name.toLowerCase() === lower);

    if (!target) {
      const available = this.index.projects.map((p) => `${p.id} (${p.name})`).join(', ');
      throw new Error(`Project "${projectIdOrName}" not found. Available projects: ${available || 'none'}`);
    }

    this.setActivePaths(target.id);
    await this.ensureActiveProjectDirs();

    let loaded: ProjectState;
    try {
      const raw = JSON.parse(await fs.readFile(this.stateFile, 'utf8')) as ProjectState;
      loaded = this.normalizeLoadedState(raw, target.id);
    } catch {
      loaded = this.createFreshProjectState({
        id: target.id,
        name: target.name,
        description: target.description,
        printerConfig: this.state?.printerConfig,
        nudgeConfig: this.state?.nudgeConfig,
      });
      await fs.writeFile(this.stateFile, JSON.stringify(loaded, null, 2), 'utf8');
    }

    this.state = loaded;
    if (!this.state.lastDfm) {
      const active = this.getActiveRevision();
      if (active) {
        this.state.lastDfm = this.computeDfmForRevision(active);
      }
    }
    this.index.activeProjectId = target.id;
    await this.saveIndex();
    this.emitProjectSwitch();
    return this.getState();
  }

  async updateUiState(patch: Partial<UiControlState>): Promise<UiControlState> {
    const current = this.state.uiState ?? createDefaultUiControlState();
    const next: UiControlState = {
      ...current,
    };

    if (patch.cameraPreset !== undefined) next.cameraPreset = patch.cameraPreset;
    if (patch.focusPartId !== undefined) next.focusPartId = patch.focusPartId;
    if (patch.soloPartId !== undefined) next.soloPartId = patch.soloPartId;
    if (patch.explodeFactor !== undefined && Number.isFinite(patch.explodeFactor)) {
      next.explodeFactor = Math.max(0, Math.min(2, patch.explodeFactor));
    }
    if (patch.showLabels !== undefined) next.showLabels = patch.showLabels;
    if (patch.shading !== undefined) next.shading = patch.shading;
    if (patch.roleFilter !== undefined) next.roleFilter = patch.roleFilter;
    if (patch.cutEnabled !== undefined) next.cutEnabled = patch.cutEnabled;
    if (patch.cutHeightMm !== undefined && Number.isFinite(patch.cutHeightMm)) {
      next.cutHeightMm = patch.cutHeightMm;
    }
    if (patch.activeDrawer !== undefined) next.activeDrawer = patch.activeDrawer;
    if (patch.labelOffsets !== undefined && patch.labelOffsets && typeof patch.labelOffsets === 'object') {
      next.labelOffsets = { ...patch.labelOffsets };
    }
    if (patch.agentCycle !== undefined) {
      next.agentCycle = {
        phase: patch.agentCycle.phase ?? current.agentCycle.phase,
        message: patch.agentCycle.message ?? current.agentCycle.message,
        updatedAt: patch.agentCycle.updatedAt || new Date().toISOString(),
      };
    }

    this.state.uiState = next;
    await this.writeStateFiles();
    this.emitUi();
    return structuredClone(this.state.uiState);
  }

  private async save(): Promise<void> {
    await this.commit({ emitState: true });
  }

  private pushActivity(event: Omit<AgentActivityEvent, 'id' | 'timestamp'>): void {
    this.state.activity.unshift({
      id: `act-${crypto.randomBytes(4).toString('hex')}`,
      timestamp: new Date().toISOString(),
      ...event,
    });
    if (this.state.activity.length > 200) {
      this.state.activity.length = 200;
    }
  }

  private pushAlert(input: {
    code: string;
    severity: AlertSeverity;
    category: AlertCategory;
    title: string;
    message: string;
    partId?: string;
    revisionId?: string;
    dedupe?: boolean;
  }): { alert: BuildAlert; created: boolean; isCritical: boolean } {
    if (input.dedupe !== false) {
      const existing = this.state.alerts.find(
        (a) =>
          !a.acknowledged &&
          a.code === input.code &&
          a.partId === input.partId &&
          a.revisionId === input.revisionId &&
          a.message === input.message,
      );
      if (existing) {
        return { alert: existing, created: false, isCritical: false };
      }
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

    const isCritical = input.severity === 'critical';
    if (isCritical) {
      this.state.uiState = {
        ...this.state.uiState,
        activeDrawer: 'alerts',
      };
    }

    if (this.state.nudgeConfig.webhookUrl && input.severity !== 'info') {
      void fetch(this.state.nudgeConfig.webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ event: 'builderflow.alert', project: this.state.name, alert }),
      }).catch(() => {});
    }

    return { alert, created: true, isCritical };
  }

  private countOpenBlockerPins(): number {
    return this.state.annotations.filter(
      (a) => a.status !== 'resolved' && a.severity === 'blocker',
    ).length;
  }

  private computeDfmForRevision(rev: DesignRevision): DfmReport {
    return verifyAssemblyDfm(
      {
        id: rev.id,
        parts: rev.parts,
        metrics: rev.metrics,
        buildVolumeMm: this.state.buildVolumeMm,
      },
      this.state.constraints,
      this.countOpenBlockerPins(),
    );
  }

  private computeChangedParts(
    prevRev: DesignRevision | undefined,
    nextParts: DesignRevision['parts'],
  ): string[] {
    if (!prevRev) return nextParts.map((p) => p.id);
    const prevMap = new Map(prevRev.parts.map((p) => [p.id, p]));
    const nextMap = new Map(nextParts.map((p) => [p.id, p]));
    const changed = new Set<string>();

    for (const np of nextParts) {
      const pp = prevMap.get(np.id);
      if (!pp) {
        changed.add(np.id);
        continue;
      }
      const volDiff = Math.abs(np.volumeMm3 - pp.volumeMm3) > 0.01;
      const sizeDiff =
        Math.abs(np.bboxMm.size[0] - pp.bboxMm.size[0]) > 0.01 ||
        Math.abs(np.bboxMm.size[1] - pp.bboxMm.size[1]) > 0.01 ||
        Math.abs(np.bboxMm.size[2] - pp.bboxMm.size[2]) > 0.01;
      const centerDiff =
        Math.abs(np.centerMm[0] - pp.centerMm[0]) > 0.01 ||
        Math.abs(np.centerMm[1] - pp.centerMm[1]) > 0.01 ||
        Math.abs(np.centerMm[2] - pp.centerMm[2]) > 0.01;
      if (volDiff || sizeDiff || centerDiff || np.role !== pp.role) {
        changed.add(np.id);
      }
    }
    for (const pp of prevRev.parts) {
      if (!nextMap.has(pp.id)) {
        changed.add(pp.id);
      }
    }
    return Array.from(changed);
  }

  private syncDesignAlertsInMemory(rev: DesignRevision): { changed: boolean; hasCritical: boolean } {
    let changed = false;
    let hasCritical = false;

    for (const issue of rev.metrics.lintIssues) {
      if (
        issue.severity === 'error' ||
        issue.code === 'HARDWARE_COLLISION' ||
        issue.code === 'BUILD_VOLUME_EXCEEDED'
      ) {
        const res = this.pushAlert({
          code: issue.code,
          severity: 'critical',
          category: 'design',
          title:
            issue.code === 'HARDWARE_COLLISION'
              ? 'Hardware / PCB Collision Detected'
              : 'Build Volume Exceeded',
          message: issue.message,
          partId: issue.part,
          revisionId: rev.id,
        });
        if (res.created) changed = true;
        if (res.isCritical) hasCritical = true;
      } else if (issue.code === 'THIN_WALL_FDM') {
        const res = this.pushAlert({
          code: issue.code,
          severity: 'warning',
          category: 'design',
          title: 'Thin Wall Warning (FDM)',
          message: issue.message,
          partId: issue.part,
          revisionId: rev.id,
        });
        if (res.created) changed = true;
      }
    }

    const staleApproved = this.state.slices.find(
      (s) => s.approvedForPrint && s.revisionId !== rev.id,
    );
    if (staleApproved) {
      const res = this.pushAlert({
        code: 'STALE_SLICE',
        severity: 'warning',
        category: 'slicer',
        title: 'Approved Slice Is Behind Latest Revision',
        message: `Slice ${staleApproved.id} targets ${staleApproved.revisionId}, but active revision is now ${rev.id}. Re-slice before printing.`,
        revisionId: rev.id,
      });
      if (res.created) changed = true;
    }

    return { changed, hasCritical };
  }

  private syncDfmAlertsInMemory(report: DfmReport): { changed: boolean; hasCritical: boolean } {
    let changed = false;
    let hasCritical = false;
    for (const check of report.checks) {
      if (!check.pass && check.severity === 'error') {
        const res = this.pushAlert({
          code: `DFM_${check.id.toUpperCase()}`,
          severity: 'critical',
          category: 'design',
          title: `DFM Failure: ${check.name}`,
          message: check.suggestedFix ? `${check.message} Fix: ${check.suggestedFix}` : check.message,
          partId: check.partId,
          revisionId: report.revisionId,
        });
        if (res.created) changed = true;
        if (res.isCritical) hasCritical = true;
      }
    }
    return { changed, hasCritical };
  }

  async logActivity(event: Omit<AgentActivityEvent, 'id' | 'timestamp'>): Promise<void> {
    this.pushActivity(event);
    await this.commit({ emitState: true });
  }

  getActiveRevision(): DesignRevision | undefined {
    if (!this.state.activeRevisionId) return this.state.revisions.at(-1);
    return this.state.revisions.find((r) => r.id === this.state.activeRevisionId);
  }

  getRevision(revisionId: string): DesignRevision | undefined {
    return this.state.revisions.find((r) => r.id === revisionId);
  }

  getConstraints(): DesignConstraints {
    return structuredClone(this.state.constraints);
  }

  async setConstraints(patch: Partial<DesignConstraints>): Promise<DesignConstraints> {
    const merged: Partial<DesignConstraints> = {
      ...this.state.constraints,
      ...patch,
    };
    this.state.constraints = normalizeConstraints(merged);

    const active = this.getActiveRevision();
    if (active) {
      this.state.lastDfm = this.computeDfmForRevision(active);
    }

    this.pushActivity({
      source: 'mcp',
      tool: 'spec_set',
      summary: `Updated design constraints (nozzle=${this.state.constraints.nozzleMm}mm, minWall=${this.state.constraints.minWallMm}mm, clearance=${this.state.constraints.minHardwareClearanceMm}mm)`,
      detail: this.state.constraints,
      status: 'ok',
    });

    await this.commit({ emitState: true });
    return structuredClone(this.state.constraints);
  }

  async verifyRevisionDfm(revisionId?: string): Promise<DfmReport> {
    const rev = revisionId ? this.getRevision(revisionId) : this.getActiveRevision();
    if (!rev) {
      throw new Error(revisionId ? `Revision "${revisionId}" not found.` : 'No active revision to verify.');
    }

    const baseReport = this.computeDfmForRevision(rev);
    const dynamicSpec = extractLeanDynamicSpec(
      rev,
      baseReport,
      this.countOpenBlockerPins(),
      this.state.constraints.minHardwareClearanceMm,
    );
    const leanResult = await runLeanVerify(rev.id, dynamicSpec);
    const report = attachLeanDfmCheck(baseReport, leanResultToDfmCheck(leanResult));
    this.state.lastDfm = report;
    const { hasCritical } = this.syncDfmAlertsInMemory(report);
    await this.commit({ emitState: true, emitUi: hasCritical });
    return structuredClone(report);
  }

  async setActiveRevision(revisionId: string): Promise<DesignRevision> {
    const rev = this.getRevision(revisionId);
    if (!rev) throw new Error(`Revision "${revisionId}" not found.`);
    this.state.activeRevisionId = rev.id;
    this.state.lastDfm = this.computeDfmForRevision(rev);
    await this.commit({ emitState: true });
    return rev;
  }

  async rollbackToRevision(revisionId: string, reason?: string): Promise<DesignRevision> {
    const rev = this.getRevision(revisionId);
    if (!rev) throw new Error(`Revision "${revisionId}" not found.`);

    const prevActive = this.state.activeRevisionId;
    this.state.activeRevisionId = rev.id;
    this.state.lastDfm = this.computeDfmForRevision(rev);
    this.state.uiState = {
      ...this.state.uiState,
      activeDrawer: 'none',
      agentCycle: {
        phase: 'idle',
        message: reason
          ? `Rolled back to ${rev.id}: ${reason.slice(0, 64)}`
          : `Rolled back active revision to ${rev.id}`,
        updatedAt: new Date().toISOString(),
      },
    };
    this.pushActivity({
      source: 'mcp',
      tool: 'design_rollback',
      summary: `Rolled back ${prevActive ?? 'none'} → ${rev.id}${reason ? ` (${reason})` : ''}`,
      detail: { fromRevisionId: prevActive, toRevisionId: rev.id, reason },
      status: 'ok',
    });

    await this.commit({ emitState: true, emitUi: true });
    return rev;
  }

  async ensureArtifact(
    revisionId: string,
    kind: ScultaArtifactKind | 'source',
    partId?: string,
  ): Promise<{ path: string; bytes: Uint8Array }> {
    const rev = this.getRevision(revisionId);
    if (!rev) throw new Error(`Revision "${revisionId}" not found.`);

    // Ultra-fast RAM cache path for full assembly GLB
    if (kind === 'glb' && !partId) {
      const cached = this.getCachedGlbEntry(rev.id);
      if (cached) {
        return {
          path: rev.artifacts.glbPath ?? path.join(this.revisionsDir, rev.id, 'assembly.glb'),
          bytes: cached.bytes,
        };
      }
    }

    const dedupeKey = `${this.getActiveProjectId()}:${rev.id}:${kind}:${partId ?? ''}`;
    const inflight = this.inflightArtifacts.get(dedupeKey);
    if (inflight) return inflight;

    const job = this.ensureArtifactInternal(rev, kind, partId).finally(() => {
      this.inflightArtifacts.delete(dedupeKey);
    });
    this.inflightArtifacts.set(dedupeKey, job);
    return job;
  }

  private async ensureArtifactInternal(
    rev: DesignRevision,
    kind: ScultaArtifactKind | 'source',
    partId?: string,
  ): Promise<{ path: string; bytes: Uint8Array }> {
    const revDir = path.join(this.revisionsDir, rev.id);

    if (kind === 'source') {
      if (rev.artifacts.sourcePath && (await pathExists(rev.artifacts.sourcePath))) {
        const bytes = new Uint8Array(await fs.readFile(rev.artifacts.sourcePath));
        return { path: rev.artifacts.sourcePath, bytes };
      }
      if (rev.sourceCode !== undefined) {
        const outPath = path.join(revDir, 'design.sculta');
        await fs.mkdir(revDir, { recursive: true });
        await fs.writeFile(outPath, rev.sourceCode, 'utf8');
        rev.artifacts.sourcePath = outPath;
        await this.commit({ emitState: false });
        return { path: outPath, bytes: new TextEncoder().encode(rev.sourceCode) };
      }
      throw new Error(`Artifact "source" not available for ${rev.id}.`);
    }

    if (partId) {
      const part = rev.parts.find((p) => p.id === partId);
      if (!part) throw new Error(`Part "${partId}" not found in ${rev.id}.`);
      const existingPath = kind === '3mf' ? part.threeMfPath : kind === 'stl' ? part.stlPath : undefined;
      if (existingPath && (await pathExists(existingPath))) {
        const bytes = new Uint8Array(await fs.readFile(existingPath));
        return { path: existingPath, bytes };
      }
      if (!rev.sourceCode) {
        throw new Error(`No ${kind} artifact for part "${partId}" in ${rev.id}.`);
      }
      const safeId = partId.replace(/[^a-zA-Z0-9_-]/g, '_');
      const ext = kind === 'preview' ? 'png' : kind === 'blueprint' ? 'svg' : kind;
      const outPath = path.join(revDir, 'parts', `${safeId}.${ext}`);
      await fs.mkdir(path.dirname(outPath), { recursive: true });
      const bytes = await materializeScultaArtifact({
        code: rev.sourceCode,
        kind,
        partId,
        outputPath: outPath,
      });
      if (kind === 'stl') part.stlPath = outPath;
      if (kind === '3mf') part.threeMfPath = outPath;
      await this.commit({ emitState: false });
      return { path: outPath, bytes };
    }

    const existingMap: Record<ScultaArtifactKind, { existing?: string; filename: string }> = {
      glb: { existing: rev.artifacts.glbPath, filename: 'assembly.glb' },
      step: { existing: rev.artifacts.stepPath, filename: 'assembly.step' },
      stl: { existing: rev.artifacts.stlPath, filename: 'printable.stl' },
      '3mf': { existing: rev.artifacts.threeMfPath, filename: 'printable.3mf' },
      preview: { existing: rev.artifacts.previewPngPath, filename: 'preview.png' },
      blueprint: { existing: rev.artifacts.blueprintSvgPath, filename: 'blueprint.svg' },
    };

    const meta = existingMap[kind];
    if (!meta) {
      throw new Error(`Unsupported artifact kind "${kind}".`);
    }

    if (meta.existing && (await pathExists(meta.existing))) {
      const bytes = new Uint8Array(await fs.readFile(meta.existing));
      if (kind === 'glb') {
        this.setCachedGlb(rev.id, bytes);
      }
      return { path: meta.existing, bytes };
    }

    if (!rev.sourceCode) {
      throw new Error(`Artifact "${kind}" not available for ${rev.id}.`);
    }

    const outPath = path.join(revDir, meta.filename);
    await fs.mkdir(revDir, { recursive: true });
    const printableIds =
      kind === 'stl' || kind === '3mf'
        ? rev.parts.filter((p) => p.printable).map((p) => p.id)
        : undefined;

    const bytes = await materializeScultaArtifact({
      code: rev.sourceCode,
      kind,
      printableIds,
      outputPath: outPath,
    });

    switch (kind) {
      case 'glb':
        rev.artifacts.glbPath = outPath;
        this.setCachedGlb(rev.id, bytes);
        break;
      case 'step':
        rev.artifacts.stepPath = outPath;
        break;
      case 'stl':
        rev.artifacts.stlPath = outPath;
        break;
      case '3mf':
        rev.artifacts.threeMfPath = outPath;
        break;
      case 'preview':
        rev.artifacts.previewPngPath = outPath;
        break;
      case 'blueprint':
        rev.artifacts.blueprintSvgPath = outPath;
        break;
    }

    await this.commit({ emitState: false });
    return { path: outPath, bytes };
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

  async evaluateScultaRevision(input: EvaluateScultaInput): Promise<DesignRevision> {
    const revNumber = this.state.revisions.length + 1;
    const id = `rev-${String(revNumber).padStart(4, '0')}`;
    const version = formatNextVersion(
      this.state.revisions.at(-1)?.version,
      revNumber,
      input.bump ?? 'minor',
    );
    const outputDir = path.join(this.revisionsDir, id);

    this.state.uiState = {
      ...this.state.uiState,
      activeDrawer: 'none',
      agentCycle: {
        phase: 'designing',
        message: `Evaluating ${id}: ${input.summary.slice(0, 72)}`,
        updatedAt: new Date().toISOString(),
      },
    };
    this.emitUi();

    let evaluated: Awaited<ReturnType<typeof evaluateScultaAssembly>>;
    try {
      evaluated = await evaluateScultaAssembly({
        code: input.code,
        outputDir,
        buildVolumeMm: this.state.buildVolumeMm,
        partOverrides: input.partOverrides,
        strict: input.strict ?? true,
        mode: input.exportFull ? 'full' : 'fast',
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.state.uiState = {
        ...this.state.uiState,
        agentCycle: {
          phase: 'idle',
          message: `Design eval failed: ${msg.slice(0, 80)}`,
          updatedAt: new Date().toISOString(),
        },
      };
      await this.commit({ emitState: false, emitUi: true });
      throw err;
    }

    if (evaluated.glbBytes) {
      this.setCachedGlb(id, evaluated.glbBytes);
    }

    const gitCommit = input.commitGit ? await this.tryGitCheckpoint(id, input.summary) : undefined;

    const revision: DesignRevision = {
      id,
      revNumber,
      version,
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
      evalMs: evaluated.elapsedMs,
    };

    const dfm = this.computeDfmForRevision(revision);
    this.state.revisions.push(revision);
    this.state.activeRevisionId = revision.id;
    this.state.lastDfm = dfm;
    this.state.uiState = {
      ...this.state.uiState,
      activeDrawer: 'none',
      agentCycle: {
        phase: 'idle',
        message: `Evaluated ${id} (${evaluated.elapsedMs}ms, DFM ${dfm.score}): ${input.summary.slice(0, 64)}`,
        updatedAt: new Date().toISOString(),
      },
    };
    this.pushActivity({
      source: input.author === 'human' ? 'ui' : 'mcp',
      tool: 'design_eval',
      summary: `${id}: ${input.summary} (${evaluated.parts.length} parts, ${evaluated.elapsedMs} ms, DFM ${dfm.score})`,
      detail: {
        revisionId: id,
        printableParts: evaluated.metrics.printablePartCount,
        nonPrintableParts: evaluated.metrics.nonPrintablePartCount,
        lintCount: evaluated.metrics.lintIssues.length,
        dfmScore: dfm.score,
        dfmPass: dfm.pass,
      },
      status: 'ok',
    });

    this.syncDesignAlertsInMemory(revision);
    await this.commit({ emitState: true, emitUi: true });
    return revision;
  }

  async editPartSurgical(input: {
    partId: string;
    code: string;
    directive?: string;
    summary?: string;
    author?: 'agent' | 'human';
    agentClient?: string;
    strict?: boolean;
    rollbackOnDfmFail?: boolean;
    focusPartId?: string | null;
    commitGit?: boolean;
  }): Promise<BuildStepResult & { replaced: boolean }> {
    const active = this.getActiveRevision();
    if (!active?.sourceCode) {
      throw new Error('Active revision does not have editable Sculta source code.');
    }

    const patched = patchScultaPart(active.sourceCode, input.partId, input.code, input.directive);
    const result = await this.runBuildStep({
      code: patched.code,
      summary:
        input.summary ??
        `${patched.replaced ? 'Updated' : 'Added'} part "${input.partId}" surgically`,
      author: input.author ?? 'agent',
      agentClient: input.agentClient ?? 'mcp',
      strict: input.strict ?? true,
      rollbackOnFail: input.rollbackOnDfmFail ?? false,
      focusPartId: input.focusPartId,
      commitGit: input.commitGit,
    });

    return {
      ...result,
      replaced: patched.replaced,
    };
  }

  async runBuildStep(input: BuildStepInput): Promise<BuildStepResult> {
    const prevRev = this.getActiveRevision();
    let codeToEval: string | undefined;

    if (input.partEdit) {
      if (!prevRev?.sourceCode) {
        throw new Error('Active revision does not have editable Sculta source code for partEdit.');
      }
      const patched = patchScultaPart(
        prevRev.sourceCode,
        input.partEdit.partId,
        input.partEdit.code,
        input.partEdit.directive,
      );
      codeToEval = patched.code;
    } else if (input.code !== undefined) {
      codeToEval = input.code;
    }

    // Verify/slice-only mode when neither code nor partEdit is supplied
    if (codeToEval === undefined) {
      if (!prevRev) {
        throw new Error('Provide "code" or "partEdit" when no active revision exists.');
      }
      const dfm = this.computeDfmForRevision(prevRev);
      this.state.lastDfm = dfm;
      let slice: SliceResult | undefined;
      if (input.autoSlice && dfm.pass) {
        const basePreset =
          DEFAULT_SLICE_PRESETS.find((p) => p.id === input.presetId) ?? DEFAULT_SLICE_PRESETS[0];
        slice = await sliceRevisionForCentauri2({
          revision: prevRev,
          preset: basePreset,
          partIds: input.partIds,
          outputDir: this.slicesDir,
        });
        this.state.slices.push(slice);
        prevRev.status = 'sliced';
      }
      const nextUi: UiControlState = {
        ...this.state.uiState,
        activeDrawer: slice ? 'slice' : this.state.uiState.activeDrawer,
        agentCycle: {
          phase: slice ? 'awaiting_approval' : 'idle',
          message: slice
            ? `Verified & sliced ${prevRev.id} (DFM ${dfm.score})`
            : `Verified ${prevRev.id} (DFM ${dfm.score}${dfm.pass ? ' PASS' : ' FAIL'})`,
          updatedAt: new Date().toISOString(),
        },
      };
      if (input.focusPartId !== undefined) {
        nextUi.focusPartId = input.focusPartId;
      }
      this.state.uiState = nextUi;
      await this.commit({ emitState: true, emitUi: true });
      return {
        ok: dfm.pass,
        rolledBack: false,
        revisionId: prevRev.id,
        activeRevisionId: prevRev.id,
        evalMs: prevRev.evalMs ?? 0,
        dfm,
        changedParts: [],
        slice,
        revision: prevRev,
      };
    }

    const revNumber = this.state.revisions.length + 1;
    const id = `rev-${String(revNumber).padStart(4, '0')}`;
    const version = formatNextVersion(
      this.state.revisions.at(-1)?.version,
      revNumber,
      input.bump ?? 'minor',
    );
    const outputDir = path.join(this.revisionsDir, id);
    const summary =
      input.summary?.trim() ||
      (input.partEdit ? `Surgical edit on ${input.partEdit.partId}` : `Build step ${id}`);

    this.state.uiState = {
      ...this.state.uiState,
      agentCycle: {
        phase: 'designing',
        message: `Building ${id}: ${summary.slice(0, 64)}`,
        updatedAt: new Date().toISOString(),
      },
    };
    this.emitUi();

    let evaluated: Awaited<ReturnType<typeof evaluateScultaAssembly>>;
    try {
      evaluated = await evaluateScultaAssembly({
        code: codeToEval,
        outputDir,
        buildVolumeMm: this.state.buildVolumeMm,
        strict: input.strict ?? true,
        mode: input.exportFull ? 'full' : 'fast',
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.state.uiState = {
        ...this.state.uiState,
        agentCycle: {
          phase: 'idle',
          message: `Build failed: ${msg.slice(0, 80)}`,
          updatedAt: new Date().toISOString(),
        },
      };
      await this.commit({ emitState: false, emitUi: true });
      throw err;
    }

    const dfm = verifyAssemblyDfm(
      {
        id,
        parts: evaluated.parts,
        metrics: evaluated.metrics,
        buildVolumeMm: this.state.buildVolumeMm,
      },
      this.state.constraints,
      this.countOpenBlockerPins(),
    );

    const changedParts = this.computeChangedParts(prevRev, evaluated.parts);

    // Atomic rollback-on-fail: leave activeRevisionId, revisions[], and lastDfm untouched!
    if (!dfm.pass && input.rollbackOnFail) {
      await fs.rm(outputDir, { recursive: true, force: true }).catch(() => {});
      const errCount = dfm.checks.filter((c) => !c.pass && c.severity === 'error').length;
      this.state.uiState = {
        ...this.state.uiState,
        agentCycle: {
          phase: 'iterating',
          message: `Auto-rolled back (${errCount} DFM error${errCount === 1 ? '' : 's'})`,
          updatedAt: new Date().toISOString(),
        },
      };
      this.pushActivity({
        source: input.author === 'human' ? 'ui' : 'mcp',
        tool: 'build_step',
        summary: `Rolled back candidate ${id} (${evaluated.elapsedMs}ms, DFM ${dfm.score}, ${errCount} errors): ${summary}`,
        detail: { rolledBack: true, dfmScore: dfm.score, fixes: dfm.fixes, changedParts },
        status: 'error',
      });
      await this.commit({ emitState: true, emitUi: true });

      return {
        ok: false,
        rolledBack: true,
        revisionId: id,
        activeRevisionId: this.state.activeRevisionId,
        evalMs: evaluated.elapsedMs,
        dfm,
        changedParts,
      };
    }

    if (evaluated.glbBytes) {
      this.setCachedGlb(id, evaluated.glbBytes);
    }

    const gitCommit = input.commitGit ? await this.tryGitCheckpoint(id, summary) : undefined;

    const revision: DesignRevision = {
      id,
      revNumber,
      version,
      parentId: this.state.activeRevisionId,
      createdAt: new Date().toISOString(),
      author: input.author ?? 'agent',
      agentClient: input.agentClient ?? 'mcp',
      summary,
      engine: 'sculta',
      sourceCode: codeToEval,
      gitCommit,
      parts: evaluated.parts,
      metrics: evaluated.metrics,
      artifacts: evaluated.artifacts,
      status: 'awaiting_review',
      evalMs: evaluated.elapsedMs,
    };

    this.state.revisions.push(revision);
    this.state.activeRevisionId = revision.id;
    this.state.lastDfm = dfm;

    let slice: SliceResult | undefined;
    if (input.autoSlice && revision.parts.some((p) => p.printable)) {
      const basePreset =
        DEFAULT_SLICE_PRESETS.find((p) => p.id === input.presetId) ?? DEFAULT_SLICE_PRESETS[0];
      slice = await sliceRevisionForCentauri2({
        revision,
        preset: basePreset,
        partIds: input.partIds,
        outputDir: this.slicesDir,
      });
      this.state.slices.push(slice);
      revision.status = 'sliced';
    }

    const designAlerts = this.syncDesignAlertsInMemory(revision);
    const dfmAlerts = this.syncDfmAlertsInMemory(dfm);

    const nextUi: UiControlState = {
      ...this.state.uiState,
      activeDrawer: slice
        ? 'slice'
        : designAlerts.hasCritical || dfmAlerts.hasCritical
          ? 'alerts'
          : 'none',
      agentCycle: {
        phase: slice ? 'awaiting_approval' : 'idle',
        message: slice
          ? `Built & sliced ${id} (${evaluated.elapsedMs}ms, DFM ${dfm.score}) — awaiting approval`
          : `Built ${id} (${evaluated.elapsedMs}ms, DFM ${dfm.score}${dfm.pass ? '' : ' FAIL'})`,
        updatedAt: new Date().toISOString(),
      },
    };
    if (input.focusPartId !== undefined) {
      nextUi.focusPartId = input.focusPartId;
    }
    this.state.uiState = nextUi;

    this.pushActivity({
      source: input.author === 'human' ? 'ui' : 'mcp',
      tool: 'build_step',
      summary: `${id}: ${summary} (${evaluated.elapsedMs}ms, DFM ${dfm.score}${slice ? `, sliced ${Math.round(slice.estimatedTimeSec / 60)}m` : ''})`,
      detail: {
        revisionId: id,
        evalMs: evaluated.elapsedMs,
        dfmScore: dfm.score,
        dfmPass: dfm.pass,
        changedParts,
        sliceId: slice?.id,
      },
      status: dfm.pass ? 'ok' : 'error',
    });

    await this.commit({ emitState: true, emitUi: true });

    return {
      ok: dfm.pass,
      rolledBack: false,
      revisionId: revision.id,
      activeRevisionId: revision.id,
      evalMs: evaluated.elapsedMs,
      dfm,
      changedParts,
      slice,
      revision,
    };
  }

  async bumpMajorVersion(summary?: string): Promise<DesignRevision> {
    const active = this.getActiveRevision();
    if (!active) {
      throw new Error('No active revision to bump.');
    }
    if (!active.sourceCode) {
      throw new Error(
        `Active revision "${active.id}" does not have editable Sculta source code to bump.`,
      );
    }
    const nextRevNumber = this.state.revisions.length + 1;
    const nextVersion = formatNextVersion(
      this.state.revisions.at(-1)?.version,
      nextRevNumber,
      'major',
    );
    const milestoneSummary =
      summary?.trim() || `Major milestone ${nextVersion} (from ${active.version ?? active.id})`;
    return this.evaluateScultaRevision({
      code: active.sourceCode,
      summary: milestoneSummary,
      author: 'human',
      agentClient: 'ui',
      partOverrides: active.partOverrides ? structuredClone(active.partOverrides) : undefined,
      strict: true,
      commitGit: false,
      bump: 'major',
    });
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
    const version = formatNextVersion(this.state.revisions.at(-1)?.version, revNumber, 'minor');
    const outputDir = path.join(this.revisionsDir, id);

    this.state.uiState = {
      ...this.state.uiState,
      activeDrawer: 'none',
      agentCycle: {
        phase: 'designing',
        message: `Importing ${input.partId} (${input.role})...`,
        updatedAt: new Date().toISOString(),
      },
    };
    this.emitUi();

    let evaluated: Awaited<ReturnType<typeof importExternalModel>>;
    try {
      evaluated = await importExternalModel({
        filePath: input.filePath,
        partId: input.partId,
        role: input.role,
        label: input.label,
        material: input.material,
        notes: input.notes,
        outputDir,
        buildVolumeMm: this.state.buildVolumeMm,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.state.uiState = {
        ...this.state.uiState,
        agentCycle: {
          phase: 'idle',
          message: `Import failed: ${msg.slice(0, 80)}`,
          updatedAt: new Date().toISOString(),
        },
      };
      await this.commit({ emitState: false, emitUi: true });
      throw err;
    }

    const revision: DesignRevision = {
      id,
      revNumber,
      version,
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
    this.state.lastDfm = this.computeDfmForRevision(revision);
    this.state.uiState = {
      ...this.state.uiState,
      activeDrawer: 'none',
      agentCycle: {
        phase: 'idle',
        message: `Imported ${input.partId} (${id})`,
        updatedAt: new Date().toISOString(),
      },
    };
    this.pushActivity({
      source: input.author === 'human' ? 'ui' : 'mcp',
      tool: 'design_import',
      summary: `${id}: Imported ${input.partId} (${input.role})`,
      status: 'ok',
    });
    await this.commit({ emitState: true, emitUi: true });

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

    if (this.state.activeRevisionId === rev.id) {
      this.state.lastDfm = this.computeDfmForRevision(rev);
    }

    await this.commit({ emitState: true });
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
      this.state.uiState = {
        ...this.state.uiState,
        agentCycle: {
          phase: 'iterating',
          message: `Review pin queued${pin.partId ? ` (${pin.partId})` : ''}: ${pin.text.slice(0, 64)}`,
          updatedAt: new Date().toISOString(),
        },
      };
    }

    if (pin.severity === 'blocker') {
      const active = this.getActiveRevision();
      if (active) {
        this.state.lastDfm = this.computeDfmForRevision(active);
      }
    }

    this.pushActivity({
      source: input.author === 'agent' ? 'mcp' : 'ui',
      tool: 'review_pin',
      summary: `${pin.partId ? `[${pin.partId}] ` : ''}${pin.text.slice(0, 80)}`,
      detail: { pinId: pin.id, positionMm: pin.positionMm, status: pin.status },
      status: pin.status === 'sent_to_agent' ? 'pending' : 'ok',
    });

    await this.commit({ emitState: true, emitUi: pin.status === 'sent_to_agent' });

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
    if (targets.length > 0) {
      this.state.uiState = {
        ...this.state.uiState,
        agentCycle: {
          phase: 'iterating',
          message: `Queued ${targets.length} review pin(s) for agent pickup`,
          updatedAt: new Date().toISOString(),
        },
      };
    }

    const prompt = this.buildAgentReviewPrompt(targets);
    const nudged = await this.dispatchAgentNudge(targets);
    this.pushActivity({
      source: 'ui',
      tool: 'send_to_agent',
      summary: `Queued ${targets.length} annotation(s) for t3code / Antigravity MCP pickup`,
      detail: { pinIds: targets.map((t) => t.id), nudged },
      status: 'pending',
    });
    await this.commit({ emitState: true, emitUi: targets.length > 0 });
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
      `Call BuilderFlow MCP \`harness_context\` or \`review_list\` to inspect details, update via \`build_step\` or \`design_edit_part\`, and resolve with \`review_resolve\`.`,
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
    if (pin.severity === 'blocker') {
      const active = this.getActiveRevision();
      if (active) {
        this.state.lastDfm = this.computeDfmForRevision(active);
      }
    }
    await this.commit({ emitState: true });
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

    this.state.uiState = {
      ...this.state.uiState,
      agentCycle: {
        phase: 'slicing',
        message: `Slicing ${rev.id} (${preset.filament}) for Elegoo Centauri 2...`,
        updatedAt: new Date().toISOString(),
      },
    };
    this.emitUi();

    let result: SliceResult;
    try {
      result = await sliceRevisionForCentauri2({
        revision: rev,
        preset,
        partIds: input.partIds,
        outputDir: this.slicesDir,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.state.uiState = {
        ...this.state.uiState,
        agentCycle: {
          phase: 'idle',
          message: `Slice failed: ${msg.slice(0, 80)}`,
          updatedAt: new Date().toISOString(),
        },
      };
      await this.commit({ emitState: false, emitUi: true });
      throw err;
    }

    this.state.slices.push(result);
    rev.status = 'sliced';
    this.state.uiState = {
      ...this.state.uiState,
      activeDrawer: 'slice',
      agentCycle: {
        phase: 'awaiting_approval',
        message: `Sliced ${rev.id} (${Math.round(result.estimatedTimeSec / 60)}m, ${result.filamentGrams}g ${preset.filament}) — awaiting print approval`,
        updatedAt: new Date().toISOString(),
      },
    };
    this.pushActivity({
      source: input.source ?? 'slicer',
      tool: 'slice_part',
      summary: `Sliced ${rev.id} (${result.partIds.join(', ')}) via ${result.engine}: ${Math.round(result.estimatedTimeSec / 60)}m, ${result.filamentGrams}g ${preset.filament}`,
      detail: { sliceId: result.id, partIds: result.partIds, warnings: result.warnings },
      status: 'ok',
    });
    await this.commit({ emitState: true, emitUi: true });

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

    this.state.uiState = {
      ...this.state.uiState,
      agentCycle: {
        phase: bedClearConfirmed ? 'idle' : 'awaiting_approval',
        message: bedClearConfirmed
          ? `Approved ${slice.id} for print (bed confirmed clear)`
          : `Print approval revoked for ${slice.id}`,
        updatedAt: new Date().toISOString(),
      },
    };

    this.pushActivity({
      source: 'ui',
      tool: 'approve_print',
      summary: bedClearConfirmed
        ? `Human approved ${slice.id} for Elegoo Centauri 2 print (bed confirmed clear)`
        : `Revoked print approval for ${slice.id}`,
      status: 'ok',
    });
    await this.commit({ emitState: true, emitUi: true });

    return slice;
  }

  async updatePrinterConfig(patch: Partial<PrinterConfig>): Promise<PrinterConfig> {
    this.state.printerConfig = {
      ...this.state.printerConfig,
      ...patch,
    };
    await this.commit({ emitState: true });
    return this.state.printerConfig;
  }

  async updateNudgeConfig(patch: Partial<NudgeConfig>): Promise<NudgeConfig> {
    this.state.nudgeConfig = {
      ...this.state.nudgeConfig,
      ...patch,
    };
    await this.commit({ emitState: true });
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
    const { alert, created, isCritical } = this.pushAlert(input);
    if (!created) return alert;
    await this.commit({ emitState: true, emitUi: isCritical });
    return alert;
  }

  async acknowledgeAlert(alertId: string): Promise<BuildAlert> {
    const alert = this.state.alerts.find((a) => a.id === alertId);
    if (!alert) throw new Error(`Alert "${alertId}" not found.`);
    alert.acknowledged = true;
    alert.acknowledgedAt = new Date().toISOString();
    await this.commit({ emitState: true });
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
    if (count > 0) {
      await this.commit({ emitState: true });
    }
    return count;
  }

  async escalateAlertToAgent(alertId: string): Promise<{ alert: BuildAlert; pin: AnnotationPin; prompt: string }> {
    const alert = this.state.alerts.find((a) => a.id === alertId);
    if (!alert) throw new Error(`Alert "${alertId}" not found.`);
    const targetRev = (alert.revisionId ? this.getRevision(alert.revisionId) : undefined) ?? this.getActiveRevision();
    if (!targetRev) throw new Error('No revision available to attach escalated alert.');

    const targetPart = alert.partId ? targetRev.parts.find((p) => p.id === alert.partId) : undefined;
    const pos: [number, number, number] = targetPart?.centerMm ?? [0, 0, targetRev.metrics.bboxMm.max[2]];

    const pin: AnnotationPin = {
      id: `pin-${crypto.randomBytes(4).toString('hex')}`,
      revisionId: targetRev.id,
      partId: alert.partId,
      createdAt: new Date().toISOString(),
      author: 'human',
      positionMm: [
        Math.round(pos[0] * 100) / 100,
        Math.round(pos[1] * 100) / 100,
        Math.round(pos[2] * 100) / 100,
      ],
      text: `[BUILD ALERT · ${alert.code}] ${alert.title}: ${alert.message}`,
      severity: alert.severity === 'critical' ? 'blocker' : 'change_request',
      status: 'sent_to_agent',
      replies: [],
    };

    this.state.annotations.push(pin);
    targetRev.status = 'changes_requested';
    alert.escalatedToAgent = true;
    this.state.uiState = {
      ...this.state.uiState,
      agentCycle: {
        phase: 'iterating',
        message: `Review pin queued${pin.partId ? ` (${pin.partId})` : ''}: ${pin.text.slice(0, 64)}`,
        updatedAt: new Date().toISOString(),
      },
    };
    this.pushActivity({
      source: 'ui',
      tool: 'review_pin',
      summary: `${pin.partId ? `[${pin.partId}] ` : ''}${pin.text.slice(0, 80)}`,
      detail: { pinId: pin.id, positionMm: pin.positionMm, status: pin.status },
      status: 'pending',
    });

    await this.commit({ emitState: true, emitUi: true });
    await this.dispatchAgentNudge([pin]);
    return { alert, pin, prompt: this.buildAgentReviewPrompt([pin]) };
  }

  async syncDesignAlertsForRevision(rev: DesignRevision): Promise<void> {
    const { changed, hasCritical } = this.syncDesignAlertsInMemory(rev);
    if (changed) {
      await this.commit({ emitState: true, emitUi: hasCritical });
    }
  }
}

