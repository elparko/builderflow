export type ModelingEngineKind = 'sculta' | 'solidcraft' | 'import';

export type EvalMode = 'fast' | 'full';

export type ScultaArtifactKind = 'glb' | 'step' | 'stl' | '3mf' | 'preview' | 'blueprint';

export type PartRole = 'printable' | 'pcb' | 'hardware' | 'reference';

export interface DesignConstraints {
  nozzleMm: number;
  minWallMm: number;
  minHardwareClearanceMm: number;
  requireGrounded: boolean;
  maxPrintTimeMin?: number;
  maxFilamentGrams?: number;
  customRules: string[];
}

export interface DfmCheck {
  id: string;
  name: string;
  pass: boolean;
  severity: 'error' | 'warning' | 'info';
  partId?: string;
  actual?: string;
  expected?: string;
  message: string;
  suggestedFix?: string;
}

export interface DfmHardwareClearance {
  printablePart: string;
  hardwarePart: string;
  kind: string;
  clearanceMm: number;
  pass: boolean;
}

export interface DfmReport {
  revisionId: string;
  pass: boolean;
  score: number;
  checks: DfmCheck[];
  hardwareClearances: DfmHardwareClearance[];
  fixes: string[];
  evaluatedAt: string;
}

export function createDefaultConstraints(): DesignConstraints {
  return {
    nozzleMm: 0.4,
    minWallMm: 0.8,
    minHardwareClearanceMm: 0.2,
    requireGrounded: true,
    customRules: [],
  };
}

export interface BuildVolumeMm {
  x: number;
  y: number;
  z: number;
}

export const ELEGOO_CENTAURI_2_VOLUME: BuildVolumeMm = {
  x: 256,
  y: 256,
  z: 256,
};

export interface BoundingBox3D {
  min: [number, number, number];
  max: [number, number, number];
  size: [number, number, number];
}

export interface LintIssue {
  severity: 'info' | 'warning' | 'error';
  code: string;
  part?: string;
  message: string;
}

export interface PartContact {
  a: string;
  b: string;
  kind: 'Intersecting' | 'FlushContact' | 'NearGap' | 'Disjoint';
  minDistanceMm: number;
}

export interface AssemblyPart {
  /** Exact Sculta / glTF node name (e.g. "case_bottom", "esp32_pcb", "m3_screw_fl") */
  id: string;
  /** Human-readable display label shown on the 3D callout pin */
  label: string;
  /** Controls slicing inclusion, BOM categorization, and visual styling */
  role: PartRole;
  /** Printable parts are exported to .3mf/.stl for slicing; PCB/hardware/reference are excluded */
  printable: boolean;
  /** Optional material/finish label (e.g., "PLA Matte Charcoal", "FR-4 Green PCB", "Stainless Steel") */
  material?: string;
  /** Optional display tint hex for UI badges and fallback rendering */
  colorHex?: string;
  /** Optional supplier / part number / notes for pre-bought COTS hardware or PCBs */
  notes?: string;
  /** Custom explode vector [dx, dy, dz] in mm at 100% explode; auto-computed from centroid if omitted */
  explodeVectorMm?: [number, number, number];
  /** Individual geometry invariants in mm */
  bboxMm: BoundingBox3D;
  centerMm: [number, number, number];
  volumeMm3: number;
  surfaceAreaMm2: number;
  triangles: number;
  watertight: boolean;
  minWallMm?: number;
  /** Per-part exported STL/3MF path (for printable parts so each can be sliced/edited individually) */
  stlPath?: string;
  threeMfPath?: string;
}

export interface PartMetadataOverride {
  id: string;
  label?: string;
  role?: PartRole;
  material?: string;
  colorHex?: string;
  notes?: string;
  explodeVectorMm?: [number, number, number];
}

export interface HardwareCatalogItem {
  id: string;
  name: string;
  category: 'pcb' | 'hardware' | 'reference';
  dimensionsMm: [number, number, number];
  summary: string;
  material: string;
  colorHex: string;
  /** Sculta-Pipe snippet generator for a given variable name and [x, y, z] placement in mm */
  scultaSnippet: (varName: string, at: [number, number, number]) => string;
}

export interface GeometryMetrics {
  bboxMm: BoundingBox3D;
  printableBboxMm?: BoundingBox3D;
  fitsBuildVolume: boolean;
  volumeMm3?: number;
  surfaceAreaMm2?: number;
  triangles?: number;
  watertight: boolean;
  minWallMm?: number;
  partCount: number;
  printablePartCount: number;
  nonPrintablePartCount: number;
  lintIssues: LintIssue[];
  contacts: PartContact[];
  rawInspect?: string;
}

export interface RevisionArtifactPaths {
  sourcePath?: string;
  glbPath?: string;
  stlPath?: string;
  threeMfPath?: string;
  stepPath?: string;
  previewPngPath?: string;
  blueprintSvgPath?: string;
}

export type RevisionStatus =
  | 'draft'
  | 'awaiting_review'
  | 'changes_requested'
  | 'approved'
  | 'sliced'
  | 'printing'
  | 'printed';

export interface DesignRevision {
  id: string;
  revNumber: number;
  version?: string;
  parentId?: string;
  createdAt: string;
  author: 'agent' | 'human';
  agentClient?: string;
  summary: string;
  engine: ModelingEngineKind;
  sourceCode?: string;
  gitCommit?: string;
  parts: AssemblyPart[];
  partOverrides?: Record<string, PartMetadataOverride>;
  metrics: GeometryMetrics;
  artifacts: RevisionArtifactPaths;
  status: RevisionStatus;
  evalMs?: number;
}

export interface AnnotationReply {
  id: string;
  author: 'human' | 'agent';
  text: string;
  createdAt: string;
}

export interface AnnotationPin {
  id: string;
  revisionId: string;
  /** Optional part ID if the annotation targets a specific part in the assembly */
  partId?: string;
  createdAt: string;
  author: 'human' | 'agent';
  positionMm: [number, number, number];
  normal?: [number, number, number];
  cameraView?: string;
  text: string;
  severity: 'note' | 'change_request' | 'blocker';
  status: 'open' | 'sent_to_agent' | 'resolved';
  resolvedInRevisionId?: string;
  resolutionNote?: string;
  replies: AnnotationReply[];
}

export interface SlicePreset {
  id: string;
  name: string;
  printer: string;
  filament: 'PLA' | 'PETG' | 'ABS' | 'ASA' | 'TPU';
  nozzleMm: number;
  layerHeightMm: number;
  wallLoops: number;
  infillPercent: number;
  enableSupports: boolean;
  bedType: 'Textured PEI Plate' | 'Smooth PEI Plate' | 'Cool Plate' | 'Engineering Plate';
  overrides?: Record<string, string>;
}

export interface SliceResult {
  id: string;
  revisionId: string;
  /** If omitted, slices all printable parts (excluding PCBs/hardware/reference); if set, slices only these part IDs */
  partIds: string[];
  createdAt: string;
  preset: SlicePreset;
  engine: 'orcaslicer' | 'elegooslicer' | 'estimator';
  gcodePath: string;
  estimatedTimeSec: number;
  filamentGrams: number;
  filamentMeters: number;
  layerCount: number;
  warnings: string[];
  bedClearConfirmed: boolean;
  approvedForPrint: boolean;
  approvedAt?: string;
}

export type PrinterConnectionMode = 'mock' | 'cc2-mqtt' | 'elegoo-web';

export type PrinterStatusCode =
  | 'offline'
  | 'idle'
  | 'heating'
  | 'homing'
  | 'leveling'
  | 'printing'
  | 'paused'
  | 'completed'
  | 'error';

export interface CanvasSlot {
  slot: number;
  material: string;
  colorHex: string;
  remainingPercent: number;
  active: boolean;
}

export interface PrinterTelemetry {
  mode: PrinterConnectionMode;
  connected: boolean;
  model: string;
  host?: string;
  lanOnly: boolean;
  status: PrinterStatusCode;
  activeFile?: string;
  activeRevisionId?: string;
  activePartIds?: string[];
  progressPercent: number;
  currentLayer: number;
  totalLayers: number;
  elapsedSec: number;
  remainingSec: number;
  nozzleTempC: number;
  nozzleTargetC: number;
  bedTempC: number;
  bedTargetC: number;
  chamberTempC: number;
  fanPercent: number;
  speedMode: 'silent' | 'standard' | 'sport' | 'ludicrous';
  lightOn: boolean;
  cameraAvailable: boolean;
  cameraUrl?: string;
  canvasSlots?: CanvasSlot[];
  lastError?: string;
  updatedAt: string;
}

export interface PrinterConfig {
  mode: PrinterConnectionMode;
  host: string;
  port: number;
  httpPort: number;
  accessCode: string;
  serialNumber?: string;
  firmware: 'stock' | 'opencentauri';
  elegooWebUrl?: string;
}

export interface NudgeConfig {
  command?: string;
  webhookUrl?: string;
}

export interface AgentActivityEvent {
  id: string;
  timestamp: string;
  source: 'mcp' | 'ui' | 'printer' | 'slicer' | 'system';
  tool?: string;
  summary: string;
  detail?: unknown;
  status: 'ok' | 'pending' | 'error';
}

export type AlertSeverity = 'info' | 'warning' | 'critical';
export type AlertCategory = 'design' | 'slicer' | 'printer' | 'review';

export interface BuildAlert {
  id: string;
  code: string;
  severity: AlertSeverity;
  category: AlertCategory;
  title: string;
  message: string;
  partId?: string;
  revisionId?: string;
  createdAt: string;
  acknowledged: boolean;
  acknowledgedAt?: string;
  escalatedToAgent?: boolean;
}

export type AgentCyclePhase =
  | 'idle'
  | 'designing'
  | 'linting'
  | 'slicing'
  | 'awaiting_approval'
  | 'printing'
  | 'monitoring'
  | 'iterating';

export type UiDrawerKind = 'none' | 'parts' | 'shop' | 'review' | 'alerts' | 'slice' | 'printer';

export interface UiControlState {
  cameraPreset: 'iso' | 'top' | 'front' | 'right' | 'custom';
  focusPartId?: string | null;
  soloPartId?: string | null;
  explodeFactor: number;
  showLabels: boolean;
  shading: 'shaded' | 'clay' | 'wireframe';
  roleFilter: 'all' | 'printable' | 'non-printable';
  cutEnabled: boolean;
  cutHeightMm: number;
  activeDrawer: UiDrawerKind;
  labelOffsets: Record<string, { dx: number; dy: number }>;
  agentCycle: {
    phase: AgentCyclePhase;
    message: string;
    updatedAt: string;
  };
}

export interface ProjectSummary {
  id: string;
  name: string;
  description: string;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectsIndex {
  activeProjectId: string;
  projects: ProjectSummary[];
}

export function createDefaultUiControlState(): UiControlState {
  return {
    cameraPreset: 'iso',
    focusPartId: null,
    soloPartId: null,
    explodeFactor: 0.55,
    showLabels: true,
    shading: 'shaded',
    roleFilter: 'all',
    cutEnabled: false,
    cutHeightMm: 24,
    activeDrawer: 'none',
    labelOffsets: {},
    agentCycle: {
      phase: 'idle',
      message: 'Ready for agent cycle',
      updatedAt: new Date().toISOString(),
    },
  };
}

export interface ProjectState {
  id: string;
  name: string;
  description: string;
  workspaceDir: string;
  buildVolumeMm: BuildVolumeMm;
  activeRevisionId?: string;
  revisions: DesignRevision[];
  annotations: AnnotationPin[];
  slices: SliceResult[];
  alerts: BuildAlert[];
  printerConfig: PrinterConfig;
  nudgeConfig: NudgeConfig;
  activity: AgentActivityEvent[];
  uiState: UiControlState;
  constraints: DesignConstraints;
  lastDfm?: DfmReport;
}

export interface SurgicalPartEditInput {
  partId: string;
  code: string;
  directive?: string;
}

export interface EvaluateScultaInput {
  code: string;
  summary: string;
  author?: 'agent' | 'human';
  agentClient?: string;
  partOverrides?: Record<string, PartMetadataOverride>;
  strict?: boolean;
  commitGit?: boolean;
  exportFull?: boolean;
  bump?: 'minor' | 'major';
}

export interface BuildStepInput {
  code?: string;
  partEdit?: SurgicalPartEditInput;
  summary?: string;
  author?: 'agent' | 'human';
  agentClient?: string;
  strict?: boolean;
  exportFull?: boolean;
  rollbackOnFail?: boolean;
  autoSlice?: boolean;
  presetId?: string;
  partIds?: string[];
  focusPartId?: string | null;
  commitGit?: boolean;
  bump?: 'minor' | 'major';
}

export interface BuildStepResult {
  ok: boolean;
  rolledBack: boolean;
  revisionId: string;
  activeRevisionId?: string;
  evalMs: number;
  dfm: DfmReport;
  changedParts: string[];
  slice?: SliceResult;
  revision?: DesignRevision;
}

export const DEFAULT_SLICE_PRESETS: SlicePreset[] = [
  {
    id: 'cc2-pla-draft',
    name: 'Centauri 2 · PLA Fast Prototype (0.20mm)',
    printer: 'Elegoo Centauri 2 0.4 nozzle',
    filament: 'PLA',
    nozzleMm: 0.4,
    layerHeightMm: 0.2,
    wallLoops: 3,
    infillPercent: 15,
    enableSupports: false,
    bedType: 'Textured PEI Plate',
  },
  {
    id: 'cc2-pla-structural',
    name: 'Centauri 2 · PLA Functional (0.16mm, 4 walls)',
    printer: 'Elegoo Centauri 2 0.4 nozzle',
    filament: 'PLA',
    nozzleMm: 0.4,
    layerHeightMm: 0.16,
    wallLoops: 4,
    infillPercent: 30,
    enableSupports: false,
    bedType: 'Textured PEI Plate',
  },
  {
    id: 'cc2-petg-bracket',
    name: 'Centauri 2 · PETG Mechanical Bracket (0.20mm)',
    printer: 'Elegoo Centauri 2 0.4 nozzle',
    filament: 'PETG',
    nozzleMm: 0.4,
    layerHeightMm: 0.2,
    wallLoops: 4,
    infillPercent: 35,
    enableSupports: true,
    bedType: 'Textured PEI Plate',
  },
  {
    id: 'cc2-abs-enclosure',
    name: 'Centauri 2 · ABS High-Temp Enclosure (0.20mm)',
    printer: 'Elegoo Centauri 2 0.4 nozzle',
    filament: 'ABS',
    nozzleMm: 0.4,
    layerHeightMm: 0.2,
    wallLoops: 4,
    infillPercent: 25,
    enableSupports: false,
    bedType: 'Engineering Plate',
  },
];
