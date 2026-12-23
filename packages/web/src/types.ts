export type PartRole = 'printable' | 'pcb' | 'hardware' | 'reference';

export type EvalMode = 'fast' | 'full';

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
  id: string;
  label: string;
  role: PartRole;
  printable: boolean;
  material?: string;
  colorHex?: string;
  notes?: string;
  explodeVectorMm?: [number, number, number];
  bboxMm: BoundingBox3D;
  centerMm: [number, number, number];
  volumeMm3: number;
  surfaceAreaMm2: number;
  triangles: number;
  watertight: boolean;
  minWallMm?: number;
}

export interface DesignRevision {
  id: string;
  revNumber: number;
  version?: string;
  parentId?: string;
  createdAt: string;
  author: 'agent' | 'human';
  agentClient?: string;
  summary: string;
  engine: 'sculta' | 'solidcraft' | 'import';
  sourceCode?: string;
  gitCommit?: string;
  parts: AssemblyPart[];
  metrics: {
    bboxMm: BoundingBox3D;
    fitsBuildVolume: boolean;
    volumeMm3?: number;
    triangles?: number;
    watertight: boolean;
    minWallMm?: number;
    partCount: number;
    printablePartCount: number;
    nonPrintablePartCount: number;
    lintIssues: LintIssue[];
    contacts: PartContact[];
  };
  status: string;
  evalMs?: number;
}

export interface AnnotationPin {
  id: string;
  revisionId: string;
  partId?: string;
  createdAt: string;
  author: 'human' | 'agent';
  positionMm: [number, number, number];
  text: string;
  severity: 'note' | 'change_request' | 'blocker';
  status: 'open' | 'sent_to_agent' | 'resolved';
  resolvedInRevisionId?: string;
  resolutionNote?: string;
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
  bedType: string;
}

export interface SliceResult {
  id: string;
  revisionId: string;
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

export interface CanvasSlot {
  slot: number;
  material: string;
  colorHex: string;
  remainingPercent: number;
  active: boolean;
}

export interface PrinterTelemetry {
  mode: 'mock' | 'cc2-mqtt' | 'elegoo-web';
  connected: boolean;
  model: string;
  host?: string;
  lanOnly: boolean;
  status: string;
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
  canvasSlots?: CanvasSlot[];
  lastError?: string;
  updatedAt: string;
}

export interface PrinterConfig {
  mode: 'mock' | 'cc2-mqtt' | 'elegoo-web';
  host: string;
  port: number;
  httpPort: number;
  accessCode: string;
  serialNumber?: string;
  firmware: 'stock' | 'opencentauri';
}

export interface HardwareCatalogMeta {
  id: string;
  name: string;
  category: 'pcb' | 'hardware' | 'reference';
  dimensionsMm: [number, number, number];
  summary: string;
  material: string;
  colorHex: string;
}

export interface AgentActivityEvent {
  id: string;
  timestamp: string;
  source: string;
  tool?: string;
  summary: string;
  status: 'ok' | 'pending' | 'error';
}

export interface BuildAlert {
  id: string;
  code: string;
  severity: 'info' | 'warning' | 'critical';
  category: 'design' | 'slicer' | 'printer' | 'review';
  title: string;
  message: string;
  partId?: string;
  revisionId?: string;
  createdAt: string;
  acknowledged: boolean;
  acknowledgedAt?: string;
  escalatedToAgent?: boolean;
}

export type DrawerTab = 'none' | 'parts' | 'shop' | 'review' | 'alerts' | 'slice' | 'printer';

export type ShoppingCategory = 'hardware' | 'pcb_bom';
export type ShoppingLinkStatus = 'verified' | 'mismatch' | 'unverified';

export interface SavedShoppingLink {
  url: string;
  vendor: string;
  verifiedAt: string;
  status: ShoppingLinkStatus;
  reason: string;
  pageTitle: string | null;
}

export interface ShoppingItem {
  partKey: string;
  category: ShoppingCategory;
  name: string;
  qty: number;
  spec: string;
  refs?: string[];
  value?: string;
  footprint?: string;
  lcsc?: string;
  mpn?: string;
  description?: string;
  searchUrls: {
    amazon: string;
    lcsc: string;
  };
  link: SavedShoppingLink | null;
}

export interface ShoppingSummary {
  total: number;
  verified: number;
  mismatch: number;
  unverified: number;
  missing: number;
}

export interface ShoppingListResponse {
  items: ShoppingItem[];
  summary: ShoppingSummary;
  pcbBomCount: number;
  imported?: {
    totalUrls: number;
    matched: number;
    unmatched: number;
    assignments: Array<{
      url: string;
      partKey: string;
      partName: string;
      score: number;
      status: ShoppingLinkStatus;
      reason: string;
    }>;
    unmatchedUrls: string[];
  };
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
  activeDrawer: DrawerTab;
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
  description?: string;
  version?: string;
  revNumber?: number;
  activeRevisionId?: string;
  partCount?: number;
  createdAt: string;
  updatedAt: string;
}

export function formatVersion(rev?: { version?: string; revNumber?: number; id?: string }): string {
  if (!rev) return 'V—';
  if (typeof rev.version === 'string' && rev.version.trim()) {
    return rev.version.trim();
  }
  if (typeof rev.revNumber === 'number' && Number.isFinite(rev.revNumber) && rev.revNumber >= 0) {
    return `V01.${String(Math.floor(rev.revNumber)).padStart(2, '0')}`;
  }
  if (rev.id) {
    const trimmed = rev.id.trim();
    const revMatch = /^rev-0*(\d+)$/i.exec(trimmed);
    if (revMatch) {
      return `V01.${String(Number(revMatch[1])).padStart(2, '0')}`;
    }
    const verMatch = /^v(\d+)\.(\d+)$/i.exec(trimmed);
    if (verMatch) {
      return `V${String(Number(verMatch[1])).padStart(2, '0')}.${String(Number(verMatch[2])).padStart(2, '0')}`;
    }
    return trimmed;
  }
  return 'V—';
}

export interface ProjectState {
  id: string;
  name: string;
  description: string;
  workspaceDir: string;
  buildVolumeMm: { x: number; y: number; z: number };
  activeRevisionId?: string;
  revisions: DesignRevision[];
  annotations: AnnotationPin[];
  slices: SliceResult[];
  alerts: BuildAlert[];
  printerConfig: PrinterConfig;
  nudgeConfig: { command?: string; webhookUrl?: string };
  activity: AgentActivityEvent[];
  uiState: UiControlState;
  constraints?: DesignConstraints;
  lastDfm?: DfmReport;
}
