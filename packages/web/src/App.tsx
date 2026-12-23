import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Bell,
  Camera,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CornerDownLeft,
  Cpu,
  Crosshair,
  Eye,
  EyeOff,
  Focus,
  GitCommit,
  Home,
  Layers,
  Lightbulb,
  MessageSquare,
  Pause,
  Play,
  Plus,
  Printer,
  RefreshCw,
  Send,
  ShieldCheck,
  ShoppingCart,
  Sliders,
  Square,
  Terminal,
  Wrench,
  X,
  XCircle,
} from 'lucide-react';
import { Viewport3D, type PendingPinDraft } from './components/Viewport3D';
import { McpModal } from './components/McpModal';
import { ComponentDetailView } from './components/ComponentDetailView';
import { ReadinessBadge } from './components/ReadinessBadge';
import { ShoppingListPanel } from './components/ShoppingListPanel';
import { ProjectLauncherModal, type CreateProjectInput } from './components/ProjectLauncherModal';
import {
  formatVersion,
  type AgentCyclePhase,
  type AssemblyPart,
  type DesignConstraints,
  type DfmReport,
  type DrawerTab,
  type HardwareCatalogMeta,
  type PartRole,
  type PrinterConfig,
  type PrinterTelemetry,
  type ProjectState,
  type ProjectSummary,
  type SlicePreset,
  type UiControlState,
} from './types';

const DEFAULT_UI_STATE: UiControlState = {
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
    message: '',
    updatedAt: new Date(0).toISOString(),
  },
};

const ROLE_COLORS: Record<PartRole, string> = {
  printable: '#f59e0b',
  pcb: '#22c55e',
  hardware: '#94a3b8',
  reference: '#38bdf8',
};

const ROLE_LABELS: Record<PartRole, string> = {
  printable: '3D Printed',
  pcb: 'Circuit Board',
  hardware: 'Hardware',
  reference: 'Reference',
};

const PHASE_LABELS: Record<AgentCyclePhase, string> = {
  idle: 'Ready',
  designing: 'Designing',
  linting: 'Checking',
  slicing: 'Slicing',
  awaiting_approval: 'Needs Review',
  printing: 'Printing',
  monitoring: 'Monitoring',
  iterating: 'Updating',
};

function formatRoleLabel(role: string): string {
  return ROLE_LABELS[role as PartRole] ?? role;
}

function formatAuthorLabel(author?: string, agentClient?: string): string {
  const raw = (agentClient || author || '').trim().toLowerCase();
  if (!raw) return 'AI Agent';
  if (raw === 'human' || raw === 'user' || raw === 'ui' || raw === 'oversight') return 'You';
  if (raw.includes('antigravity') || raw === 'agy') return 'Antigravity';
  if (raw.includes('t3code') || raw.includes('t3-code') || raw === 't3') return 'T3 Code';
  if (raw.includes('claude')) return 'Claude';
  if (raw.includes('cursor')) return 'Cursor';
  if (raw.includes('codex')) return 'Codex';
  if (raw === 'mcp' || raw === 'agent') return 'AI Agent';
  if (raw === 'printer') return 'Printer';
  if (raw === 'slicer') return 'Slicer';
  if (raw === 'daemon' || raw === 'system') return 'System';
  return agentClient || author || 'AI Agent';
}

function cleanHumanText(text: string): string {
  return text
    .replace(/\brev-0*(\d+)\b/gi, (_, n) => formatVersion({ revNumber: Number(n) }))
    .replace(/\bRev\s+(\d+)\b/g, (_, n) => formatVersion({ revNumber: Number(n) }))
    .replace(/\bmcp\b/gi, 'AI Agent')
    .replace(/\bt3code\b/gi, 'T3 Code')
    .trim();
}

function formatPinStatus(status: string): string {
  if (status === 'sent_to_agent') return 'Sent';
  if (status === 'resolved') return 'Resolved';
  return 'Open';
}

function formatSlicerEngine(engine: string): string {
  if (engine === 'orcaslicer') return 'OrcaSlicer';
  if (engine === 'elegooslicer') return 'ElegooSlicer';
  return 'Estimator';
}

const ACTIVE_PHASES = new Set<AgentCyclePhase>([
  'designing',
  'linting',
  'slicing',
  'monitoring',
  'iterating',
]);

function normalizeUiState(raw?: Partial<UiControlState> | null): UiControlState {
  if (!raw) return DEFAULT_UI_STATE;
  return {
    ...DEFAULT_UI_STATE,
    ...raw,
    labelOffsets: raw.labelOffsets ?? {},
    agentCycle: {
      ...DEFAULT_UI_STATE.agentCycle,
      ...(raw.agentCycle ?? {}),
    },
  };
}

const DEFAULT_CONSTRAINTS: DesignConstraints = {
  nozzleMm: 0.4,
  minWallMm: 0.8,
  minHardwareClearanceMm: 0.2,
  requireGrounded: true,
  customRules: [],
};

function mergeProjectState(
  rawState?: ProjectState | null,
  extraDfm?: DfmReport | null,
  extraConstraints?: DesignConstraints | null,
): ProjectState | null {
  if (!rawState) return null;
  return {
    ...rawState,
    constraints: rawState.constraints ?? extraConstraints ?? DEFAULT_CONSTRAINTS,
    lastDfm: rawState.lastDfm ?? extraDfm ?? undefined,
  };
}

function formatDuration(sec: number): string {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

export const App: React.FC = () => {
  const [project, setProject] = useState<ProjectState | null>(null);
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [uiState, setUiState] = useState<UiControlState>(DEFAULT_UI_STATE);
  const [telemetry, setTelemetry] = useState<PrinterTelemetry | null>(null);
  const [presets, setPresets] = useState<SlicePreset[]>([]);
  const [catalog, setCatalog] = useState<HardwareCatalogMeta[]>([]);
  const [wsConnected, setWsConnected] = useState(false);

  // Project switcher popover & launcher modal
  const [showProjectMenu, setShowProjectMenu] = useState(false);
  const [showLauncher, setShowLauncher] = useState(false);
  const [projectsLoaded, setProjectsLoaded] = useState(false);
  const [showNewProjectForm, setShowNewProjectForm] = useState(false);
  const [newProjectName, setNewProjectName] = useState('');
  const [newProjectDesc, setNewProjectDesc] = useState('');
  const [newProjectSeed, setNewProjectSeed] = useState(true);
  const [projectBusy, setProjectBusy] = useState(false);
  const [bumpBusy, setBumpBusy] = useState(false);
  const switcherRef = useRef<HTMLDivElement | null>(null);

  // Local viewport helpers
  const [hiddenParts, setHiddenParts] = useState<Record<string, boolean>>({});
  const [pinMode, setPinMode] = useState(false);
  const [pendingPin, setPendingPin] = useState<PendingPinDraft | null>(null);

  // Unified bottom command/feedback bar
  const [commandText, setCommandText] = useState('');
  const [commandBusy, setCommandBusy] = useState(false);
  const commandInputRef = useRef<HTMLInputElement | null>(null);

  // Component drill-down view state
  const [inspectedPartId, setInspectedPartId] = useState<string | null>(null);
  const preInspectSoloRef = useRef<string | null>(null);

  // Drawer sub-state
  const [partsSubTab, setPartsSubTab] = useState<'bom' | 'revisions' | 'code'>('bom');
  const [showCatalogPicker, setShowCatalogPicker] = useState(false);
  const [showMcpModal, setShowMcpModal] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [dfmBusy, setDfmBusy] = useState(false);

  // Code editor state
  const [codeDraft, setCodeDraft] = useState('');
  const [codeSummary, setCodeSummary] = useState('');
  const [evalBusy, setEvalBusy] = useState(false);

  // Slicer form state
  const [selectedPresetId, setSelectedPresetId] = useState('cc2-pla-draft');
  const [sliceScope, setSliceScope] = useState<'all_printable' | 'selected_only'>('all_printable');
  const [sliceBusy, setSliceBusy] = useState(false);

  // Printer LAN-only config form
  const [printerForm, setPrinterForm] = useState<PrinterConfig | null>(null);
  const [cameraTick, setCameraTick] = useState(0);
  const [discoveredPrinters, setDiscoveredPrinters] = useState<
    Array<{ ip: string; serialNumber: string; name?: string }>
  >([]);

  // Coalesced UI patch debounce refs for smooth continuous scrubbing
  const pendingPatchRef = useRef<Partial<UiControlState>>({});
  const patchTimerRef = useRef<number | null>(null);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    window.setTimeout(() => setToast((cur) => (cur === msg ? null : cur)), 3200);
  }, []);

  const apiPost = useCallback(async (url: string, body: unknown = {}) => {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    return data;
  }, []);

  const apiPatch = useCallback(async (url: string, body: unknown = {}) => {
    const res = await fetch(url, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    return data;
  }, []);

  const flushUiPatch = useCallback(() => {
    if (patchTimerRef.current !== null) {
      window.clearTimeout(patchTimerRef.current);
      patchTimerRef.current = null;
    }
    const payload = pendingPatchRef.current;
    pendingPatchRef.current = {};
    if (Object.keys(payload).length === 0) return;
    void apiPatch('/api/ui', payload).catch(() => {});
  }, [apiPatch]);

  const handleUiPatch = useCallback(
    (patch: Partial<UiControlState>) => {
      setUiState((prev) =>
        normalizeUiState({
          ...prev,
          ...patch,
          labelOffsets: patch.labelOffsets !== undefined ? patch.labelOffsets : prev.labelOffsets,
          agentCycle: patch.agentCycle
            ? { ...prev.agentCycle, ...patch.agentCycle }
            : prev.agentCycle,
        }),
      );

      pendingPatchRef.current = { ...pendingPatchRef.current, ...patch };
      const keys = Object.keys(patch);
      const isContinuousOnly =
        keys.length > 0 && keys.every((k) => k === 'explodeFactor' || k === 'cutHeightMm');

      if (isContinuousOnly) {
        if (patchTimerRef.current !== null) {
          window.clearTimeout(patchTimerRef.current);
        }
        patchTimerRef.current = window.setTimeout(flushUiPatch, 110);
      } else {
        flushUiPatch();
      }
    },
    [flushUiPatch],
  );

  // Load initial state and subscribe to live WebSocket updates
  useEffect(() => {
    let ws: WebSocket | null = null;
    let reconnectTimer: number | null = null;

    const loadInitial = async () => {
      try {
        const res = await fetch('/api/state');
        const data = await res.json();
        const merged = mergeProjectState(data.state, data.dfm, data.constraints);
        if (merged) setProject(merged);
        if (data.telemetry) setTelemetry(data.telemetry);
        setPresets(data.presets || []);
        setCatalog(data.catalog || []);
        setPrinterForm(data.state?.printerConfig ?? null);
        setUiState(normalizeUiState(data.uiState ?? data.state?.uiState));

        if (Array.isArray(data.projects)) {
          setProjects(data.projects);
        } else {
          try {
            const pRes = await fetch('/api/projects');
            const pData = await pRes.json();
            if (Array.isArray(pData.projects)) setProjects(pData.projects);
            else if (Array.isArray(pData)) setProjects(pData);
          } catch {
            // ignore
          }
        }
        setProjectsLoaded(true);
      } catch {
        setProjectsLoaded(true);
        // wait for ws reconnect
      }
    };

    const connectWs = () => {
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      ws = new WebSocket(`${proto}//${window.location.host}/ws`);
      ws.onopen = () => setWsConnected(true);
      ws.onclose = () => {
        setWsConnected(false);
        reconnectTimer = window.setTimeout(connectWs, 2500);
      };
      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(ev.data);
          if (msg.type === 'init') {
            const merged = mergeProjectState(msg.data.state, msg.data.dfm, msg.data.constraints);
            if (merged) setProject(merged);
            setTelemetry(msg.data.telemetry);
            setPresets(msg.data.presets || []);
            setCatalog(msg.data.catalog || []);
            if (Array.isArray(msg.data.projects)) setProjects(msg.data.projects);
            setProjectsLoaded(true);
            setUiState(normalizeUiState(msg.data.uiState ?? msg.data.state?.uiState));
            setPrinterForm((prev) => prev ?? msg.data.state?.printerConfig ?? null);
          } else if (msg.type === 'state') {
            const merged = mergeProjectState(msg.data);
            if (merged) setProject(merged);
            if (msg.data?.uiState) {
              setUiState(normalizeUiState(msg.data.uiState));
            }
          } else if (msg.type === 'telemetry') {
            setTelemetry(msg.data);
          } else if (msg.type === 'ui') {
            const nextUi = normalizeUiState(msg.data);
            setUiState(nextUi);
            setProject((prev) => (prev ? { ...prev, uiState: nextUi } : prev));
          } else if (msg.type === 'project_switched') {
            const nextState = mergeProjectState(msg.data?.state, msg.data?.dfm, msg.data?.constraints);
            if (nextState) {
              setProject(nextState);
              setPrinterForm(nextState.printerConfig ?? null);
            }
            if (msg.data?.telemetry) setTelemetry(msg.data.telemetry);
            if (Array.isArray(msg.data?.projects)) setProjects(msg.data.projects);
            setUiState(normalizeUiState(msg.data?.uiState ?? nextState?.uiState));
            setHiddenParts({});
            setPendingPin(null);
            setPinMode(false);
            setInspectedPartId(null);
            setShowProjectMenu(false);
            setShowNewProjectForm(false);
            setShowLauncher(false);
            if (nextState?.name) {
              showToast(`Switched to ${nextState.name}`);
            }
          }
        } catch {
          // ignore malformed messages
        }
      };
    };

    void loadInitial();
    connectWs();

    return () => {
      if (reconnectTimer) window.clearTimeout(reconnectTimer);
      if (patchTimerRef.current) window.clearTimeout(patchTimerRef.current);
      ws?.close();
    };
  }, [showToast]);

  // Close project switcher on outside click
  useEffect(() => {
    if (!showProjectMenu) return;
    const onPointerDown = (e: MouseEvent) => {
      if (switcherRef.current && !switcherRef.current.contains(e.target as Node)) {
        setShowProjectMenu(false);
        setShowNewProjectForm(false);
      }
    };
    window.addEventListener('mousedown', onPointerDown);
    return () => window.removeEventListener('mousedown', onPointerDown);
  }, [showProjectMenu]);

  const openPartDetail = useCallback(
    (partId: string) => {
      if (!inspectedPartId) {
        preInspectSoloRef.current = uiState.soloPartId ?? null;
      }
      setInspectedPartId(partId);
      handleUiPatch({
        focusPartId: partId,
        activeDrawer: 'parts',
      });
    },
    [inspectedPartId, uiState.soloPartId, handleUiPatch],
  );

  const closePartDetail = useCallback(() => {
    setInspectedPartId(null);
    handleUiPatch({
      soloPartId: preInspectSoloRef.current ?? null,
    });
    preInspectSoloRef.current = null;
  }, [handleUiPatch]);

  // Keyboard Escape handler: close popover / drawer / pin draft cleanly
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (showMcpModal || showLauncher) return; // handled by modals
      if (showProjectMenu) {
        setShowProjectMenu(false);
        setShowNewProjectForm(false);
        return;
      }
      if (pendingPin || pinMode) {
        setPendingPin(null);
        setPinMode(false);
        return;
      }
      if (inspectedPartId) {
        const tag = (document.activeElement?.tagName ?? '').toLowerCase();
        if (tag !== 'input' && tag !== 'textarea' && tag !== 'select') {
          closePartDetail();
        }
        return;
      }
      if (uiState.activeDrawer !== 'none') {
        const tag = (document.activeElement?.tagName ?? '').toLowerCase();
        if (tag !== 'input' && tag !== 'textarea' && tag !== 'select') {
          handleUiPatch({ activeDrawer: 'none' });
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    showMcpModal,
    showLauncher,
    showProjectMenu,
    pendingPin,
    pinMode,
    inspectedPartId,
    closePartDetail,
    uiState.activeDrawer,
    handleUiPatch,
  ]);

  // Refresh chamber camera image every 2.5s when Printer drawer is open
  useEffect(() => {
    if (uiState.activeDrawer !== 'printer') return;
    const id = window.setInterval(() => setCameraTick((t) => t + 1), 2500);
    return () => window.clearInterval(id);
  }, [uiState.activeDrawer]);

  const activeRevision = useMemo(() => {
    if (!project) return undefined;
    return project.revisions.find((r) => r.id === project.activeRevisionId) ?? project.revisions.at(-1);
  }, [project]);

  const formatRevById = useCallback(
    (revId?: string) => {
      if (!revId) return 'V—';
      const found = project?.revisions.find((r) => r.id === revId);
      return formatVersion(found ?? { id: revId });
    },
    [project?.revisions],
  );

  useEffect(() => {
    if (activeRevision?.sourceCode !== undefined) {
      setCodeDraft(activeRevision.sourceCode);
    }
  }, [activeRevision?.id, project?.id]);

  const selectedPartId = uiState.focusPartId ?? undefined;
  const soloPartId = uiState.soloPartId ?? undefined;

  const selectedPart: AssemblyPart | undefined = useMemo(
    () => activeRevision?.parts.find((p) => p.id === selectedPartId),
    [activeRevision, selectedPartId],
  );

  const inspectedPart: AssemblyPart | undefined = useMemo(
    () => activeRevision?.parts.find((p) => p.id === inspectedPartId),
    [activeRevision, inspectedPartId],
  );

  const partLabelById = useMemo(() => {
    const map = new Map<string, string>();
    for (const part of activeRevision?.parts ?? []) {
      map.set(part.id, part.label);
    }
    return map;
  }, [activeRevision]);

  const getPartLabel = useCallback(
    (partId?: string) => (partId ? (partLabelById.get(partId) ?? partId) : ''),
    [partLabelById],
  );

  const unackAlerts = useMemo(
    () => (project?.alerts ?? []).filter((a) => !a.acknowledged),
    [project?.alerts],
  );

  const criticalAlertCount = useMemo(
    () => unackAlerts.filter((a) => a.severity === 'critical').length,
    [unackAlerts],
  );

  const openPins = useMemo(
    () => (project?.annotations ?? []).filter((a) => a.status !== 'resolved'),
    [project?.annotations],
  );

  const unsentPinsCount = useMemo(
    () => (project?.annotations ?? []).filter((a) => a.status === 'open').length,
    [project?.annotations],
  );

  const latestSliceForActive = useMemo(() => {
    if (!project || !activeRevision) return undefined;
    return [...project.slices].reverse().find((s) => s.revisionId === activeRevision.id);
  }, [project, activeRevision]);

  const toggleDrawer = (tab: Exclude<DrawerTab, 'none'>) => {
    // Clicking the Parts tab a second time while a part is selected opens its detailed view
    if (tab === 'parts' && uiState.activeDrawer === 'parts' && selectedPartId && !inspectedPartId) {
      openPartDetail(selectedPartId);
      return;
    }
    const next: DrawerTab = uiState.activeDrawer === tab ? 'none' : tab;
    handleUiPatch({ activeDrawer: next });
  };

  const handleSelectPart = useCallback(
    (partId?: string) => {
      // Clicking an already-selected 3D part, floating callout label, or part row a second time opens Component Detail
      if (partId && partId === selectedPartId) {
        openPartDetail(partId);
        return;
      }
      handleUiPatch({
        focusPartId: partId ?? null,
        ...(!partId ? { soloPartId: null } : {}),
      });
    },
    [selectedPartId, openPartDetail, handleUiPatch],
  );

  const handleDropPin = useCallback((draft: PendingPinDraft) => {
    setPendingPin(draft);
    setPinMode(false);
    window.setTimeout(() => {
      commandInputRef.current?.focus();
    }, 20);
  }, []);

  const handleSubmitCommand = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    const text = commandText.trim();
    if (!text || !activeRevision || commandBusy) return;

    const targetPartId = pendingPin?.partId ?? selectedPart?.id;
    const defaultCenter: [number, number, number] = activeRevision.metrics.bboxMm.min.map((m, i) =>
      Math.round((m + activeRevision.metrics.bboxMm.size[i] / 2) * 100) / 100,
    ) as [number, number, number];
    const positionMm = pendingPin?.positionMm ?? selectedPart?.centerMm ?? defaultCenter;

    setCommandBusy(true);
    try {
      await apiPost('/api/annotations', {
        revisionId: activeRevision.id,
        partId: targetPartId,
        positionMm,
        normal: pendingPin?.normal,
        text,
        severity: 'change_request',
        sendToAgent: true,
      });
      setCommandText('');
      setPendingPin(null);
      setPinMode(false);
      showToast(`Sent to AI Agent · ${targetPartId ? getPartLabel(targetPartId) : 'All parts'}`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      setCommandBusy(false);
    }
  };

  const handleSwitchProject = async (projectId: string) => {
    if (project && projectId === project.id) {
      setShowProjectMenu(false);
      setShowLauncher(false);
      return;
    }
    setProjectBusy(true);
    try {
      await apiPost(`/api/projects/${encodeURIComponent(projectId)}/switch`);
      setShowProjectMenu(false);
      setShowLauncher(false);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      setProjectBusy(false);
    }
  };

  const createProjectDirect = async (input: CreateProjectInput) => {
    const name = input.name.trim();
    if (!name || projectBusy) return;
    setProjectBusy(true);
    try {
      const res = await apiPost('/api/projects', {
        name,
        description: input.description?.trim() || undefined,
        seedDemo: input.seedDemo,
        switchTo: true,
      });
      setNewProjectName('');
      setNewProjectDesc('');
      setShowNewProjectForm(false);
      setShowProjectMenu(false);
      setShowLauncher(false);
      if (Array.isArray(res?.projects)) setProjects(res.projects);
      const merged = mergeProjectState(res?.state, res?.dfm, res?.constraints);
      if (merged) {
        setProject(merged);
        setPrinterForm(merged.printerConfig ?? null);
      }
      if (res?.telemetry) setTelemetry(res.telemetry);
      if (res?.uiState ?? res?.state?.uiState) {
        setUiState(normalizeUiState(res.uiState ?? res.state?.uiState));
      }
      setHiddenParts({});
      setPendingPin(null);
      setPinMode(false);
      setInspectedPartId(null);
      showToast(`Created ${name}`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      setProjectBusy(false);
    }
  };

  const handleCreateProject = async (e: React.FormEvent) => {
    e.preventDefault();
    await createProjectDirect({
      name: newProjectName,
      description: newProjectDesc,
      seedDemo: newProjectSeed,
    });
  };

  const handleBumpMajor = async () => {
    if (bumpBusy || !activeRevision) return;
    setBumpBusy(true);
    try {
      const res = await apiPost('/api/revisions/bump-major', {});
      const merged = mergeProjectState(res?.state);
      if (merged) setProject(merged);
      const nextRev = res?.revision ?? (res?.version ? res : undefined);
      const ver = formatVersion(nextRev);
      showToast(ver !== 'V—' ? `Promoted to ${ver}` : 'Promoted major version');
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      setBumpBusy(false);
    }
  };

  const handleVerifyDfm = async () => {
    if (!activeRevision || dfmBusy) return;
    setDfmBusy(true);
    try {
      const report = (await apiPost('/api/dfm/verify', {
        revisionId: activeRevision.id,
      })) as DfmReport;
      setProject((prev) => (prev ? { ...prev, lastDfm: report } : prev));
      const failCount = report.checks.filter((c) => !c.pass && c.severity !== 'info').length;
      showToast(
        report.pass
          ? `DFM passed · ${report.score}/100`
          : `DFM found ${failCount} ${failCount === 1 ? 'issue' : 'issues'}`,
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      setDfmBusy(false);
    }
  };

  const handleSendAllToAgent = async () => {
    try {
      const res = await apiPost('/api/annotations/send', {});
      if (res.prompt) {
        navigator.clipboard?.writeText(res.prompt).catch(() => {});
      }
      showToast(`Sent ${res.sent.length} ${res.sent.length === 1 ? 'note' : 'notes'} to AI Agent`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  };

  const handleUpdatePart = async (partId: string, patch: Partial<AssemblyPart>) => {
    if (!activeRevision) return;
    try {
      await apiPatch(
        `/api/revisions/${encodeURIComponent(activeRevision.id)}/parts/${encodeURIComponent(partId)}`,
        patch,
      );
      showToast(`Updated ${getPartLabel(partId)}`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  };

  const handleAddCatalogItem = async (catalogId: string) => {
    try {
      const rev = await apiPost('/api/catalog/add', { catalogId });
      setShowCatalogPicker(false);
      showToast(`Added component (${formatVersion(rev)})`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  };

  const handleEvaluateCode = async () => {
    if (!codeDraft.trim()) return;
    setEvalBusy(true);
    try {
      const rev = await apiPost('/api/revisions/eval', {
        code: codeDraft,
        summary: codeSummary.trim() || 'Edited in BuilderFlow',
        strict: true,
      });
      setCodeSummary('');
      showToast(`Built ${formatVersion(rev)} (${rev.parts.length} parts)`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      setEvalBusy(false);
    }
  };

  const handleSlice = async () => {
    if (!activeRevision) return;
    setSliceBusy(true);
    try {
      const partIds =
        sliceScope === 'selected_only' && selectedPart?.printable ? [selectedPart.id] : undefined;
      const slice = await apiPost('/api/slices', {
        revisionId: activeRevision.id,
        presetId: selectedPresetId,
        partIds,
      });
      showToast(
        `Sliced ${slice.partIds.length} ${slice.partIds.length === 1 ? 'part' : 'parts'} · ${formatDuration(slice.estimatedTimeSec)} · ${slice.filamentGrams}g`,
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      setSliceBusy(false);
    }
  };

  const handleStartPrint = async (sliceId: string) => {
    try {
      const res = await apiPost('/api/printer/print', { sliceId, bedLeveling: true });
      showToast(`Started print on ${res.telemetry.model}`);
      handleUiPatch({ activeDrawer: 'printer' });
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  };

  if (projectsLoaded && projects.length === 0) {
    return (
      <div className="hud-shell">
        <ProjectLauncherModal
          projects={projects}
          activeProject={project}
          busy={projectBusy}
          canClose={false}
          onClose={() => {}}
          onSelectProject={handleSwitchProject}
          onCreateProject={createProjectDirect}
        />
        {toast && <div className="toast">{toast}</div>}
      </div>
    );
  }

  if (!project || !telemetry) {
    return (
      <div
        style={{
          display: 'grid',
          placeItems: 'center',
          height: '100vh',
          color: 'var(--text-secondary)',
          background: 'var(--bg-canvas)',
        }}
      >
        Connecting to BuilderFlow…
      </div>
    );
  }

  const cyclePhase = uiState.agentCycle.phase;
  const isPhasePulsing = ACTIVE_PHASES.has(cyclePhase);
  const isPrintingPhase = cyclePhase === 'printing' || telemetry.status === 'printing';
  const drawerOpen = uiState.activeDrawer !== 'none';

  const activeDfm = project.lastDfm;
  const activeConstraints = project.constraints ?? DEFAULT_CONSTRAINTS;
  const isDfmStale = Boolean(activeRevision && (!activeDfm || activeDfm.revisionId !== activeRevision.id));
  const dfmErrorCount = activeDfm
    ? activeDfm.checks.filter((c) => !c.pass && c.severity === 'error').length
    : 0;
  const dfmWarnCount = activeDfm
    ? activeDfm.checks.filter((c) => !c.pass && c.severity === 'warning').length
    : 0;
  const dfmIssueCount = dfmErrorCount + dfmWarnCount;

  const printerShortStatus =
    telemetry.status === 'printing' || telemetry.status === 'paused'
      ? `CC2 · ${telemetry.progressPercent.toFixed(0)}% · ${telemetry.nozzleTempC.toFixed(0)}°/${telemetry.bedTempC.toFixed(0)}°`
      : `CC2 · ${telemetry.nozzleTempC.toFixed(0)}°/${telemetry.bedTempC.toFixed(0)}°`;

  const drawerMeta: Record<Exclude<DrawerTab, 'none'>, { title: string; icon: React.ReactNode }> = {
    parts: { title: 'Parts', icon: <Layers size={14} color="#f59e0b" /> },
    shop: { title: 'Shop', icon: <ShoppingCart size={14} color="#4f8ff7" /> },
    review: { title: 'Review', icon: <ShieldCheck size={14} color={activeDfm?.pass === false ? '#ef4444' : '#22c55e'} /> },
    alerts: { title: 'Alerts', icon: <Bell size={14} color={criticalAlertCount > 0 ? '#ef4444' : '#f59e0b'} /> },
    slice: { title: 'Slice', icon: <Sliders size={14} color="#f59e0b" /> },
    printer: { title: telemetry.model, icon: <Printer size={14} color="#f59e0b" /> },
  };

  const cyclePhaseLabel = PHASE_LABELS[cyclePhase] ?? cyclePhase.replace(/_/g, ' ');
  const cleanedCycleMsg = cleanHumanText(uiState.agentCycle.message ?? '');
  const showCycleMsg =
    Boolean(cleanedCycleMsg) &&
    cleanedCycleMsg.toLowerCase() !== 'ready for agent cycle' &&
    cleanedCycleMsg.toLowerCase() !== cyclePhaseLabel.toLowerCase();

  const showingComponentDetail = uiState.activeDrawer === 'parts' && Boolean(inspectedPart);

  return (
    <div className="hud-shell">
      {/* FULL-BLEED 100% 3D CANVAS */}
      <Viewport3D
        projectId={project.id}
        revision={activeRevision}
        uiState={uiState}
        selectedPartId={selectedPartId}
        hiddenParts={hiddenParts}
        annotations={project.annotations}
        pinMode={pinMode}
        pendingPin={pendingPin}
        onUiPatch={handleUiPatch}
        onSelectPart={handleSelectPart}
        onDropPin={handleDropPin}
      />

      {/* SLIM FLOATING TOP BAR */}
      <header className="hud-topbar">
        {/* Left: BF mark + Home + inline Project Switcher */}
        <div className="hud-topbar-left">
          <div className="brand-badge" title={wsConnected ? 'BuilderFlow · Live' : 'BuilderFlow · Reconnecting'}>
            BF
            <span
              className="ws-indicator"
              style={{ background: wsConnected ? '#22c55e' : '#ef4444' }}
            />
          </div>

          <button
            type="button"
            className={`rail-btn ${showLauncher ? 'active' : ''}`}
            title="All Projects (Home)"
            aria-label="All Projects"
            onClick={() => {
              setShowProjectMenu(false);
              setShowLauncher(true);
            }}
          >
            <Home size={14} />
          </button>

          <div className="project-switcher" ref={switcherRef}>
            <button
              type="button"
              className="project-switcher-trigger"
              onClick={() => setShowProjectMenu((v) => !v)}
              title={`${project.name} · Switch project`}
              aria-label={`Switch project (${project.name})`}
            >
              <span className="project-switcher-name">{project.name}</span>
              <ChevronDown size={13} color="var(--text-muted)" />
            </button>

            {showProjectMenu && (
              <div className="project-popover">
                <div className="section-header" style={{ padding: '2px 4px' }}>
                  <span>Projects ({projects.length || 1})</span>
                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                    <button
                      type="button"
                      className="btn-ghost"
                      style={{ padding: '2px 6px', fontSize: 11 }}
                      onClick={() => {
                        setShowProjectMenu(false);
                        setShowNewProjectForm(false);
                        setShowLauncher(true);
                      }}
                    >
                      <Home size={11} /> All Projects
                    </button>
                    <button
                      type="button"
                      className="btn-ghost"
                      style={{ padding: '2px 6px', fontSize: 11 }}
                      onClick={() => setShowNewProjectForm((v) => !v)}
                    >
                      <Plus size={12} /> New
                    </button>
                  </div>
                </div>

                <div className="project-popover-list">
                  {(projects.length > 0
                    ? projects
                    : [
                        {
                          id: project.id,
                          name: project.name,
                          description: project.description,
                          createdAt: '',
                          updatedAt: '',
                        },
                      ]
                  ).map((p) => {
                    const isCurrent = p.id === project.id;
                    return (
                      <button
                        key={p.id}
                        type="button"
                        className={`project-option ${isCurrent ? 'active' : ''}`}
                        disabled={projectBusy}
                        onClick={() => void handleSwitchProject(p.id)}
                      >
                        <div className="project-option-meta">
                          <span className="project-option-title">{p.name}</span>
                          {p.description && <span className="project-option-desc">{p.description}</span>}
                        </div>
                        {isCurrent && <Check size={13} color="#f59e0b" />}
                      </button>
                    );
                  })}
                </div>

                {showNewProjectForm && (
                  <form className="project-create-form" onSubmit={(e) => void handleCreateProject(e)}>
                    <input
                      type="text"
                      autoFocus
                      placeholder="Project name"
                      value={newProjectName}
                      onChange={(e) => setNewProjectName(e.target.value)}
                    />
                    <input
                      type="text"
                      placeholder="Description (optional)"
                      value={newProjectDesc}
                      onChange={(e) => setNewProjectDesc(e.target.value)}
                    />
                    <label
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 6,
                        fontSize: 11.5,
                        color: 'var(--text-secondary)',
                        cursor: 'pointer',
                      }}
                    >
                      <input
                        type="checkbox"
                        checked={newProjectSeed}
                        onChange={(e) => setNewProjectSeed(e.target.checked)}
                      />
                      Start with sample enclosure
                    </label>
                    <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end' }}>
                      <button
                        type="button"
                        className="btn-ghost"
                        onClick={() => setShowNewProjectForm(false)}
                      >
                        Cancel
                      </button>
                      <button
                        type="submit"
                        className="btn-primary"
                        disabled={!newProjectName.trim() || projectBusy}
                      >
                        Create
                      </button>
                    </div>
                  </form>
                )}
              </div>
            )}
          </div>
        </div>

        {/* Center: Live Agent Cycle Pill + Active Revision Badge */}
        <div className="hud-topbar-center">
          <div
            className={`agent-cycle-pill ${
              isPhasePulsing || isPrintingPhase
                ? 'active-phase'
                : cyclePhase === 'awaiting_approval'
                  ? 'approval-phase'
                  : 'idle-phase'
            }`}
            title={showCycleMsg ? `${cyclePhaseLabel}: ${cleanedCycleMsg}` : cyclePhaseLabel}
          >
            <span
              className={`pulse-dot ${
                isPrintingPhase ? 'printing' : isPhasePulsing ? 'pulsing' : ''
              }`}
              style={
                cyclePhase === 'awaiting_approval' ? { background: 'var(--accent-amber-bright)' } : undefined
              }
            />
            <span className="agent-cycle-phase">{cyclePhaseLabel}</span>
            {showCycleMsg && <span className="agent-cycle-msg">{cleanedCycleMsg}</span>}
          </div>

          {activeRevision && (
            <>
              <button
                type="button"
                className={`dfm-pill ${
                  !activeDfm
                    ? 'dfm-neutral'
                    : activeDfm.pass
                      ? 'dfm-pass'
                      : dfmErrorCount > 0
                        ? 'dfm-fail'
                        : 'dfm-warn'
                } ${isDfmStale ? 'dfm-stale' : ''}`}
                title={
                  activeDfm
                    ? `DFM ${activeDfm.score}/100${isDfmStale ? ' (outdated)' : ''}`
                    : 'Run DFM check'
                }
                onClick={() => handleUiPatch({ activeDrawer: 'review' })}
              >
                <span className="dfm-dot" />
                <span>
                  {!activeDfm
                    ? 'DFM —'
                    : activeDfm.pass
                      ? `DFM ${activeDfm.score}`
                      : `DFM ${dfmIssueCount || 1} ${(dfmIssueCount || 1) === 1 ? 'issue' : 'issues'}`}
                </span>
              </button>

              <button
                type="button"
                className="rev-badge"
                title={
                  typeof activeRevision.evalMs === 'number'
                    ? `${formatVersion(activeRevision)} · ${Math.round(activeRevision.evalMs)}ms`
                    : 'Revision history'
                }
                onClick={() => {
                  setInspectedPartId(null);
                  setPartsSubTab('revisions');
                  handleUiPatch({ activeDrawer: 'parts' });
                }}
              >
                <GitCommit size={11} />
                <span>{formatVersion(activeRevision)}</span>
                {typeof activeRevision.evalMs === 'number' && (
                  <span className="rev-eval-ms">· {Math.round(activeRevision.evalMs)}ms</span>
                )}
              </button>

              <ReadinessBadge
                activeRevisionId={activeRevision?.id}
                activeVersion={formatVersion(activeRevision)}
                onOpenShop={() => handleUiPatch({ activeDrawer: 'shop' })}
              />
            </>
          )}
        </div>

        {/* Right: Compact Printer Readout + Slim Icon Toggle Rail */}
        <div className="hud-topbar-right">
          <button
            type="button"
            className="printer-readout"
            title={`${telemetry.model} · ${telemetry.status}`}
            onClick={() => toggleDrawer('printer')}
          >
            <span
              className="status-dot"
              style={{
                background: telemetry.lastError
                  ? '#ef4444'
                  : telemetry.connected
                    ? '#22c55e'
                    : '#646f80',
              }}
            />
            <span>{printerShortStatus}</span>
          </button>

          <span className="topbar-divider" />

          <nav className="hud-icon-rail" aria-label="Workspace panels">
            <button
              type="button"
              className={`rail-btn ${uiState.activeDrawer === 'parts' ? 'active' : ''}`}
              title={`Parts (${activeRevision?.parts.length ?? 0})`}
              onClick={() => toggleDrawer('parts')}
            >
              <Layers size={15} />
            </button>

            <button
              type="button"
              className={`rail-btn ${uiState.activeDrawer === 'shop' ? 'active' : ''}`}
              title="Shop & Verify Links"
              onClick={() => toggleDrawer('shop')}
            >
              <ShoppingCart size={15} />
            </button>

            <button
              type="button"
              className={`rail-btn ${uiState.activeDrawer === 'review' ? 'active' : ''}`}
              title={`Review (${openPins.length} open)`}
              onClick={() => toggleDrawer('review')}
            >
              <MessageSquare size={15} />
              {openPins.length > 0 && <span className="rail-badge">{openPins.length}</span>}
            </button>

            <button
              type="button"
              className={`rail-btn ${
                uiState.activeDrawer === 'alerts'
                  ? 'active'
                  : criticalAlertCount > 0
                    ? 'alert-critical'
                    : unackAlerts.length > 0
                      ? 'alert-warn'
                      : ''
              }`}
              title={`Alerts (${unackAlerts.length})`}
              onClick={() => toggleDrawer('alerts')}
            >
              <Bell size={15} />
              {unackAlerts.length > 0 && (
                <span className={`rail-badge ${criticalAlertCount > 0 ? 'critical' : ''}`}>
                  {unackAlerts.length}
                </span>
              )}
            </button>

            <button
              type="button"
              className={`rail-btn ${uiState.activeDrawer === 'slice' ? 'active' : ''}`}
              title="Slice"
              onClick={() => toggleDrawer('slice')}
            >
              <Sliders size={15} />
            </button>

            <button
              type="button"
              className={`rail-btn ${uiState.activeDrawer === 'printer' ? 'active' : ''}`}
              title="Printer"
              onClick={() => toggleDrawer('printer')}
            >
              <Printer size={15} />
            </button>

            <button
              type="button"
              className={`rail-btn ${showMcpModal ? 'active' : ''}`}
              title="Agent Connection"
              onClick={() => setShowMcpModal(true)}
            >
              <Terminal size={15} />
            </button>
          </nav>
        </div>
      </header>

      {/* SLIDE-OVER DRAWER */}
      <aside className={`hud-drawer ${drawerOpen ? 'open' : ''}`} aria-hidden={!drawerOpen}>
        {showingComponentDetail && inspectedPart ? (
          <ComponentDetailView
            part={inspectedPart}
            revision={activeRevision}
            dfmReport={activeDfm}
            annotations={project.annotations}
            alerts={project.alerts}
            isIsolated={soloPartId === inspectedPart.id}
            onBack={closePartDetail}
            onToggleIsolate={(partId) =>
              handleUiPatch({ soloPartId: soloPartId === partId ? null : partId })
            }
            onSlicePart={
              inspectedPart.printable
                ? (partId) => {
                    setInspectedPartId(null);
                    setSliceScope('selected_only');
                    handleUiPatch({
                      focusPartId: partId,
                      soloPartId: preInspectSoloRef.current ?? null,
                      activeDrawer: 'slice',
                    });
                    preInspectSoloRef.current = null;
                  }
                : undefined
            }
            onAddNote={(partId) => {
              handleUiPatch({ focusPartId: partId });
              window.setTimeout(() => commandInputRef.current?.focus(), 20);
            }}
            onUpdatePart={handleUpdatePart}
            onResolveAnnotation={async (annotationId) => {
              await apiPost(`/api/annotations/${encodeURIComponent(annotationId)}/resolve`, {
                resolutionNote: 'Resolved',
              });
            }}
            onAckAlert={async (alertId) => {
              await apiPost(`/api/alerts/${encodeURIComponent(alertId)}/ack`);
            }}
            onEscalateAlert={async (alertId) => {
              const res = await apiPost(`/api/alerts/${encodeURIComponent(alertId)}/escalate`);
              if (res.prompt) {
                navigator.clipboard?.writeText(res.prompt).catch(() => {});
              }
              showToast('Sent alert to AI Agent');
            }}
          />
        ) : uiState.activeDrawer !== 'none' ? (
          <>
            <div className="drawer-header">
              <div className="drawer-title">
                {drawerMeta[uiState.activeDrawer].icon}
                <span>{drawerMeta[uiState.activeDrawer].title}</span>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                {uiState.activeDrawer === 'parts' && (
                  <div className="drawer-subtabs">
                    <button
                      type="button"
                      className={`drawer-subtab ${partsSubTab === 'bom' ? 'active' : ''}`}
                      onClick={() => setPartsSubTab('bom')}
                    >
                      Parts
                    </button>
                    <button
                      type="button"
                      className={`drawer-subtab ${partsSubTab === 'revisions' ? 'active' : ''}`}
                      onClick={() => setPartsSubTab('revisions')}
                    >
                      History
                    </button>
                    <button
                      type="button"
                      className={`drawer-subtab ${partsSubTab === 'code' ? 'active' : ''}`}
                      onClick={() => setPartsSubTab('code')}
                    >
                      Code
                    </button>
                  </div>
                )}
                <button
                  type="button"
                  className="icon-btn"
                  title="Close"
                  onClick={() => handleUiPatch({ activeDrawer: 'none' })}
                >
                  <X size={15} />
                </button>
              </div>
            </div>

            <div className="drawer-scroll">
              {/* DRAWER: PARTS / HISTORY / CODE */}
              {uiState.activeDrawer === 'parts' && activeRevision && partsSubTab === 'bom' && (
                <>
                  <div className="section-header">
                    <span>
                      {activeRevision.metrics.printablePartCount} Printed ·{' '}
                      {activeRevision.metrics.nonPrintablePartCount} Hardware
                    </span>
                    <button
                      type="button"
                      style={{ padding: '2px 7px', fontSize: 11 }}
                      onClick={() => setShowCatalogPicker((v) => !v)}
                    >
                      <Plus size={11} /> Add Part
                    </button>
                  </div>

                  {showCatalogPicker && (
                    <div className="inspector-box">
                      <div className="section-header">
                        <span>Hardware Library</span>
                      </div>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 4, maxHeight: 190, overflowY: 'auto' }}>
                        {catalog.map((item) => (
                          <div
                            key={item.id}
                            className="part-row"
                            onClick={() => void handleAddCatalogItem(item.id)}
                          >
                            <div className="part-main">
                              <div className="part-name-line">
                                <span className="part-label">{item.name}</span>
                                <span className={`role-pill role-${item.category}`}>
                                  {formatRoleLabel(item.category)}
                                </span>
                              </div>
                              <span className="part-sub">
                                {item.dimensionsMm.join('×')} mm · {item.material}
                              </span>
                            </div>
                            <Plus size={12} color="#f59e0b" />
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  <div className="part-list">
                    {activeRevision.parts.map((part) => {
                      const isHidden = Boolean(hiddenParts[part.id]);
                      const isSolo = soloPartId === part.id;
                      const isSelected = selectedPartId === part.id;
                      return (
                        <div
                          key={part.id}
                          className={`part-row ${isSelected ? 'selected' : ''} ${isHidden ? 'hidden-part' : ''}`}
                          onClick={() => handleSelectPart(isSelected ? undefined : part.id)}
                          onDoubleClick={() => openPartDetail(part.id)}
                        >
                          <div className="part-main">
                            <div className="part-name-line">
                              <span className="status-dot" style={{ background: ROLE_COLORS[part.role] }} />
                              <span className="part-label">{part.label}</span>
                              <span className={`role-pill role-${part.role}`}>
                                {formatRoleLabel(part.role)}
                              </span>
                            </div>
                            <span className="part-sub">
                              {part.bboxMm.size.map((n) => n.toFixed(1)).join('×')} mm
                              {part.material ? ` · ${part.material}` : ''}
                            </span>
                          </div>
                          <div className="part-actions" onClick={(e) => e.stopPropagation()}>
                            <button
                              type="button"
                              className={`icon-btn ${isSolo ? 'btn-active' : ''}`}
                              title="Isolate"
                              onClick={() =>
                                handleUiPatch({ soloPartId: isSolo ? null : part.id })
                              }
                            >
                              <Focus size={13} />
                            </button>
                            <button
                              type="button"
                              className="icon-btn"
                              title={isHidden ? 'Show' : 'Hide'}
                              onClick={() =>
                                setHiddenParts((prev) => ({ ...prev, [part.id]: !prev[part.id] }))
                              }
                            >
                              {isHidden ? <EyeOff size={13} /> : <Eye size={13} />}
                            </button>
                            <button
                              type="button"
                              className="icon-btn"
                              title="Inspect component"
                              onClick={() => openPartDetail(part.id)}
                            >
                              <ChevronRight size={14} />
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>

                  {selectedPart && (
                    <div className="inspector-box">
                      <div className="section-header">
                        <span>{selectedPart.label}</span>
                        <span className={`role-pill role-${selectedPart.role}`}>
                          {formatRoleLabel(selectedPart.role)}
                        </span>
                      </div>

                      <div className="metric-grid">
                        <div className="metric-tile">
                          <span className="metric-label">Size</span>
                          <span className="metric-val" style={{ fontSize: 11.5 }}>
                            {selectedPart.bboxMm.size.map((n) => n.toFixed(1)).join(' × ')} mm
                          </span>
                        </div>
                        <div className="metric-tile">
                          <span className="metric-label">Volume</span>
                          <span className="metric-val" style={{ fontSize: 11.5 }}>
                            {(selectedPart.volumeMm3 / 1000).toFixed(1)} cm³
                          </span>
                        </div>
                      </div>

                      <div style={{ display: 'flex', gap: 6 }}>
                        <button
                          type="button"
                          className="btn-primary"
                          style={{ flex: 1 }}
                          onClick={() => openPartDetail(selectedPart.id)}
                        >
                          Inspect Component <ChevronRight size={12} />
                        </button>
                        {selectedPart.printable && (
                          <button
                            type="button"
                            onClick={() => {
                              setSliceScope('selected_only');
                              handleUiPatch({ activeDrawer: 'slice' });
                            }}
                          >
                            <Sliders size={12} /> Slice
                          </button>
                        )}
                      </div>
                    </div>
                  )}
                </>
              )}

              {uiState.activeDrawer === 'parts' && partsSubTab === 'revisions' && (
                <>
                  <div className="section-header">
                    <span>History ({project.revisions.length})</span>
                    <button
                      type="button"
                      className="bump-major-btn"
                      disabled={bumpBusy || !activeRevision}
                      title="Promote active version to the next major release (e.g. V01.05 → V02.00)"
                      onClick={() => void handleBumpMajor()}
                    >
                      {bumpBusy ? 'Promoting…' : 'Bump Major'}
                    </button>
                  </div>
                  {[...project.revisions].reverse().map((rev) => (
                    <div
                      key={rev.id}
                      className={`part-row ${activeRevision?.id === rev.id ? 'selected' : ''}`}
                      onClick={() =>
                        void apiPost(`/api/revisions/${encodeURIComponent(rev.id)}/activate`).catch(() => {})
                      }
                    >
                      <div className="part-main">
                        <div className="part-name-line">
                          <span className="mono" style={{ fontWeight: 700, fontSize: 12 }}>
                            {formatVersion(rev)}
                          </span>
                          <span className="role-pill role-hardware">
                            {formatAuthorLabel(rev.author, rev.agentClient)}
                          </span>
                          {rev.metrics.lintIssues.some((l) => l.severity === 'error') && (
                            <span
                              className="role-pill"
                              style={{ background: 'rgba(239,68,68,0.2)', color: '#fca5a5' }}
                            >
                              Issue
                            </span>
                          )}
                        </div>
                        <span style={{ fontSize: 12, color: 'var(--text-primary)', marginTop: 2 }}>
                          {cleanHumanText(rev.summary)}
                        </span>
                        <span className="part-sub">
                          {rev.parts.length} parts
                          {typeof rev.evalMs === 'number' ? ` · ${Math.round(rev.evalMs)}ms` : ''} ·{' '}
                          {new Date(rev.createdAt).toLocaleTimeString()}
                        </span>
                      </div>
                    </div>
                  ))}
                </>
              )}

              {uiState.activeDrawer === 'parts' && partsSubTab === 'code' && (
                <>
                  <div className="section-header">
                    <span>Sculta Source</span>
                  </div>
                  <textarea
                    className="code-editor"
                    value={codeDraft}
                    onChange={(e) => setCodeDraft(e.target.value)}
                    spellCheck={false}
                  />
                  <input
                    type="text"
                    placeholder="Change summary…"
                    value={codeSummary}
                    onChange={(e) => setCodeSummary(e.target.value)}
                  />
                  <button
                    type="button"
                    className="btn-primary"
                    disabled={evalBusy}
                    onClick={() => void handleEvaluateCode()}
                  >
                    <RefreshCw size={12} /> {evalBusy ? 'Building…' : 'Build'}
                  </button>
                </>
              )}

              {/* DRAWER: SHOPPING LIST & LINK VERIFIER */}
              {uiState.activeDrawer === 'shop' && (
                <ShoppingListPanel onToast={showToast} />
              )}

              {/* DRAWER: REVIEW & DFM */}
              {uiState.activeDrawer === 'review' && (
                <>
                  {/* LIVE DFM SCORECARD */}
                  <div className="section-header">
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                      <span>DFM Check</span>
                      {activeDfm && (
                        <span
                          className={`chip ${
                            activeDfm.pass
                              ? 'chip-ok'
                              : dfmErrorCount > 0
                                ? 'chip-err'
                                : 'chip-warn'
                          }`}
                        >
                          {activeDfm.pass ? `Pass · ${activeDfm.score}` : `Fail · ${activeDfm.score}`}
                        </span>
                      )}
                    </span>
                    <button
                      type="button"
                      className={isDfmStale ? 'btn-primary' : ''}
                      style={{ padding: '2px 7px', fontSize: 11 }}
                      disabled={dfmBusy || !activeRevision}
                      onClick={() => void handleVerifyDfm()}
                    >
                      <RefreshCw size={11} /> {dfmBusy ? 'Checking…' : 'Check'}
                    </button>
                  </div>

                  {!activeDfm ? (
                    <div className="card-item" style={{ color: 'var(--text-secondary)', fontSize: 12 }}>
                      Not checked yet.
                    </div>
                  ) : (
                    <div className="card-item dfm-card">
                      {isDfmStale && (
                        <div className="dfm-stale-banner">
                          <span>
                            From {formatRevById(activeDfm.revisionId)} (current:{' '}
                            {formatVersion(activeRevision)})
                          </span>
                        </div>
                      )}

                      <div className="dfm-checks-list">
                        {activeDfm.checks.map((chk) => (
                          <div
                            key={`${chk.id}-${chk.partId ?? 'all'}`}
                            className={`dfm-check-row ${
                              chk.pass
                                ? 'pass'
                                : chk.severity === 'error'
                                  ? 'fail-error'
                                  : 'fail-warn'
                            }`}
                          >
                            <div className="dfm-check-head">
                              <span className="dfm-check-title">
                                {chk.pass ? (
                                  <CheckCircle2 size={13} color="#22c55e" />
                                ) : chk.severity === 'error' ? (
                                  <XCircle size={13} color="#ef4444" />
                                ) : (
                                  <AlertTriangle size={13} color="#f59e0b" />
                                )}
                                <span>{chk.name}</span>
                              </span>
                              <span className="dfm-check-meta mono">
                                {chk.partId && <span className="dfm-part-tag">{getPartLabel(chk.partId)}</span>}
                                {chk.actual && (
                                  <span style={{ color: chk.pass ? 'var(--text-secondary)' : '#fca5a5' }}>
                                    {chk.actual}
                                    {chk.expected ? ` / ${chk.expected}` : ''}
                                  </span>
                                )}
                              </span>
                            </div>
                            {!chk.pass && (
                              <div className="dfm-check-detail">
                                <span>{cleanHumanText(chk.message)}</span>
                                {chk.suggestedFix && (
                                  <span className="dfm-fix-hint">Fix: {cleanHumanText(chk.suggestedFix)}</span>
                                )}
                              </div>
                            )}
                          </div>
                        ))}
                      </div>

                      {activeDfm.hardwareClearances.length > 0 && (
                        <div className="dfm-clearance-block">
                          <div className="dfm-sublabel">Clearances</div>
                          <table className="dfm-table">
                            <thead>
                              <tr>
                                <th>3D Printed</th>
                                <th>Component</th>
                                <th style={{ textAlign: 'right' }}>Gap</th>
                              </tr>
                            </thead>
                            <tbody>
                              {activeDfm.hardwareClearances.map((row, idx) => (
                                <tr
                                  key={`${row.printablePart}-${row.hardwarePart}-${idx}`}
                                  className={row.pass ? 'row-pass' : 'row-fail'}
                                  onClick={() => openPartDetail(row.printablePart)}
                                  title={`Inspect ${getPartLabel(row.printablePart)}`}
                                >
                                  <td>{getPartLabel(row.printablePart)}</td>
                                  <td>{getPartLabel(row.hardwarePart)}</td>
                                  <td className="mono" style={{ textAlign: 'right' }}>
                                    <span className={`dfm-gap-pill ${row.pass ? 'ok' : 'err'}`}>
                                      {row.clearanceMm.toFixed(2)}mm
                                    </span>
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      )}

                      {activeDfm.fixes.length > 0 && (
                        <div className="dfm-fixes-box">
                          <div className="dfm-sublabel">Suggested Fixes</div>
                          {activeDfm.fixes.map((fix, idx) => (
                            <div key={idx} className="dfm-fix-line">
                              • {cleanHumanText(fix)}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}

                  {/* ACTIVE DESIGN CONSTRAINTS SUMMARY */}
                  <div className="card-item dfm-constraints-card">
                    <div className="section-header">
                      <span>Constraints</span>
                      <span className="mono" style={{ fontSize: 10, color: 'var(--text-muted)' }}>
                        {project.buildVolumeMm.x}×{project.buildVolumeMm.y}×{project.buildVolumeMm.z}mm
                      </span>
                    </div>
                    <div className="constraints-grid">
                      <div className="metric-tile">
                        <span className="metric-label">Nozzle</span>
                        <span className="metric-val">{activeConstraints.nozzleMm.toFixed(2)}mm</span>
                      </div>
                      <div className="metric-tile">
                        <span className="metric-label">Min Wall</span>
                        <span className="metric-val">{activeConstraints.minWallMm.toFixed(2)}mm</span>
                      </div>
                      <div className="metric-tile">
                        <span className="metric-label">Clearance</span>
                        <span className="metric-val">
                          ≥ {activeConstraints.minHardwareClearanceMm.toFixed(2)}mm
                        </span>
                      </div>
                      <div className="metric-tile">
                        <span className="metric-label">Grounding</span>
                        <span className="metric-val">
                          {activeConstraints.requireGrounded ? 'Required' : 'Optional'}
                        </span>
                      </div>
                    </div>
                    {(activeConstraints.maxPrintTimeMin !== undefined ||
                      activeConstraints.maxFilamentGrams !== undefined ||
                      activeConstraints.customRules.length > 0) && (
                      <div className="constraints-extra">
                        {activeConstraints.maxPrintTimeMin !== undefined && (
                          <span className="chip">Max {activeConstraints.maxPrintTimeMin}m</span>
                        )}
                        {activeConstraints.maxFilamentGrams !== undefined && (
                          <span className="chip">Max {activeConstraints.maxFilamentGrams}g</span>
                        )}
                        {activeConstraints.customRules.map((rule, idx) => (
                          <div key={idx} className="constraint-rule">
                            • {rule}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  <div className="section-header" style={{ marginTop: 4 }}>
                    <span>Notes ({openPins.length})</span>
                    {unsentPinsCount > 0 && (
                      <button
                        type="button"
                        className="btn-primary"
                        style={{ padding: '2px 7px', fontSize: 11 }}
                        onClick={() => void handleSendAllToAgent()}
                      >
                        <Send size={11} /> Send ({unsentPinsCount})
                      </button>
                    )}
                  </div>

                  {project.annotations.length === 0 ? (
                    <div className="card-item" style={{ color: 'var(--text-secondary)', fontSize: 12 }}>
                      No notes yet.
                    </div>
                  ) : (
                    [...project.annotations].reverse().map((pin) => (
                      <div
                        key={pin.id}
                        className="card-item"
                        style={{
                          borderColor:
                            pin.status === 'sent_to_agent'
                              ? 'rgba(245, 158, 11, 0.45)'
                              : pin.status === 'resolved'
                                ? 'rgba(34, 197, 94, 0.32)'
                                : undefined,
                        }}
                      >
                        <div className="card-row">
                          <span style={{ fontSize: 11, color: '#fcd34d', fontWeight: 500 }}>
                            {pin.partId ? getPartLabel(pin.partId) : 'All parts'} ·{' '}
                            <span style={{ color: 'var(--text-muted)' }}>{formatAuthorLabel(pin.author)}</span>
                          </span>
                          <span
                            className={`role-pill ${
                              pin.status === 'resolved'
                                ? 'role-pcb'
                                : pin.status === 'sent_to_agent'
                                  ? 'role-printable'
                                  : 'role-hardware'
                            }`}
                          >
                            {formatPinStatus(pin.status)}
                          </span>
                        </div>
                        <div style={{ fontSize: 12 }}>{pin.text}</div>
                        {pin.resolutionNote && (
                          <div style={{ fontSize: 11, color: '#86efac' }}>
                            Resolved
                            {pin.resolvedInRevisionId ? ` (${formatRevById(pin.resolvedInRevisionId)})` : ''}:{' '}
                            {cleanHumanText(pin.resolutionNote)}
                          </div>
                        )}
                        {pin.status !== 'resolved' && (
                          <div style={{ display: 'flex', gap: 5, justifyContent: 'flex-end' }}>
                            {pin.partId && (
                              <button
                                type="button"
                                style={{ padding: '2px 7px', fontSize: 11 }}
                                onClick={() => openPartDetail(pin.partId!)}
                              >
                                Inspect
                              </button>
                            )}
                            <button
                              type="button"
                              style={{ padding: '2px 7px', fontSize: 11 }}
                              onClick={() =>
                                void apiPost(`/api/annotations/${encodeURIComponent(pin.id)}/resolve`, {
                                  resolutionNote: 'Resolved',
                                })
                              }
                            >
                              <Check size={11} /> Resolve
                            </button>
                          </div>
                        )}
                      </div>
                    ))
                  )}

                  {activeRevision && (
                    <>
                      <div className="section-header" style={{ marginTop: 4 }}>
                        <span>Geometry</span>
                      </div>
                      {activeRevision.metrics.lintIssues.length === 0 ? (
                        <div className="card-item" style={{ borderColor: 'rgba(34,197,94,0.3)' }}>
                          <span
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              gap: 6,
                              color: '#86efac',
                              fontSize: 12,
                            }}
                          >
                            <CheckCircle2 size={14} /> Watertight · No collisions
                          </span>
                        </div>
                      ) : (
                        activeRevision.metrics.lintIssues.map((issue, i) => (
                          <div
                            key={`${issue.code}-${i}`}
                            className="card-item"
                            style={{
                              borderColor:
                                issue.severity === 'error'
                                  ? 'rgba(239,68,68,0.48)'
                                  : 'rgba(245,158,11,0.4)',
                            }}
                          >
                            <div className="card-row">
                              <strong
                                style={{
                                  fontSize: 11.5,
                                  color: issue.severity === 'error' ? '#fca5a5' : '#fcd34d',
                                }}
                              >
                                {issue.code.replace(/_/g, ' ')}
                              </strong>
                              {issue.part && (
                                <span style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                                  {getPartLabel(issue.part)}
                                </span>
                              )}
                            </div>
                            <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                              {cleanHumanText(issue.message)}
                            </span>
                          </div>
                        ))
                      )}
                    </>
                  )}

                  {project.activity.length > 0 && (
                    <details className="drawer-details">
                      <summary>
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                          <Activity size={11} /> Activity ({project.activity.length})
                        </span>
                      </summary>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                        {project.activity.slice(0, 8).map((ev) => (
                          <div key={ev.id} style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
                            <span style={{ fontWeight: 600, color: '#f59e0b' }}>
                              {formatAuthorLabel(ev.source)}
                            </span>{' '}
                            {cleanHumanText(ev.summary)}
                          </div>
                        ))}
                      </div>
                    </details>
                  )}
                </>
              )}

              {/* DRAWER: ALERTS */}
              {uiState.activeDrawer === 'alerts' && (
                <>
                  <div className="section-header">
                    <span>{unackAlerts.length} Unread</span>
                    {unackAlerts.length > 0 && (
                      <button
                        type="button"
                        style={{ padding: '2px 7px', fontSize: 11 }}
                        onClick={() => void apiPost('/api/alerts/ack-all')}
                      >
                        Clear All
                      </button>
                    )}
                  </div>

                  {project.alerts.length === 0 ? (
                    <div className="card-item" style={{ color: 'var(--text-secondary)', fontSize: 12 }}>
                      No alerts.
                    </div>
                  ) : (
                    project.alerts.map((alert) => (
                      <div
                        key={alert.id}
                        className="card-item"
                        style={{
                          opacity: alert.acknowledged ? 0.52 : 1,
                          borderColor:
                            alert.severity === 'critical'
                              ? 'rgba(239,68,68,0.55)'
                              : alert.severity === 'warning'
                                ? 'rgba(245,158,11,0.45)'
                                : 'rgba(34,197,94,0.35)',
                        }}
                      >
                        <div className="card-row">
                          <strong style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 12 }}>
                            <AlertTriangle
                              size={13}
                              color={
                                alert.severity === 'critical'
                                  ? '#ef4444'
                                  : alert.severity === 'warning'
                                    ? '#f59e0b'
                                    : '#22c55e'
                              }
                            />
                            {alert.title}
                          </strong>
                          <span style={{ fontSize: 10.5, color: 'var(--text-muted)', textTransform: 'capitalize' }}>
                            {alert.category}
                          </span>
                        </div>
                        <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                          {cleanHumanText(alert.message)}
                        </div>
                        <div className="card-row">
                          <span className="mono" style={{ fontSize: 10, color: 'var(--text-muted)' }}>
                            {new Date(alert.createdAt).toLocaleTimeString()}
                          </span>
                          <div style={{ display: 'flex', gap: 5 }}>
                            {!alert.escalatedToAgent && alert.severity !== 'info' && (
                              <button
                                type="button"
                                className="btn-primary"
                                style={{ padding: '2px 7px', fontSize: 11 }}
                                onClick={async () => {
                                  const res = await apiPost(
                                    `/api/alerts/${encodeURIComponent(alert.id)}/escalate`,
                                  );
                                  if (res.prompt) {
                                    navigator.clipboard?.writeText(res.prompt).catch(() => {});
                                  }
                                  showToast('Sent alert to AI Agent');
                                }}
                              >
                                <Send size={10} /> Send to Agent
                              </button>
                            )}
                            {!alert.acknowledged && (
                              <button
                                type="button"
                                style={{ padding: '2px 7px', fontSize: 11 }}
                                onClick={() =>
                                  void apiPost(`/api/alerts/${encodeURIComponent(alert.id)}/ack`)
                                }
                              >
                                Dismiss
                              </button>
                            )}
                          </div>
                        </div>
                      </div>
                    ))
                  )}
                </>
              )}

              {/* DRAWER: SLICER */}
              {uiState.activeDrawer === 'slice' && activeRevision && (
                <>
                  <div className="card-item">
                    <div className="field">
                      <label>Scope</label>
                      <select
                        value={sliceScope}
                        onChange={(e) => setSliceScope(e.target.value as 'all_printable' | 'selected_only')}
                      >
                        <option value="all_printable">
                          All 3D Printed ({activeRevision.metrics.printablePartCount})
                        </option>
                        <option value="selected_only" disabled={!selectedPart?.printable}>
                          {selectedPart?.printable ? selectedPart.label : 'Selected Part (none)'}
                        </option>
                      </select>
                    </div>

                    <div className="field">
                      <label>Profile</label>
                      <select
                        value={selectedPresetId}
                        onChange={(e) => setSelectedPresetId(e.target.value)}
                      >
                        {presets.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.name}
                          </option>
                        ))}
                      </select>
                    </div>

                    <button
                      type="button"
                      className="btn-primary"
                      disabled={sliceBusy}
                      onClick={() => void handleSlice()}
                    >
                      <Sliders size={13} /> {sliceBusy ? 'Slicing…' : 'Slice'}
                    </button>
                  </div>

                  {latestSliceForActive && (
                    <div className="card-item">
                      <div className="card-row">
                        <strong style={{ fontSize: 12 }}>
                          Slice · {formatSlicerEngine(latestSliceForActive.engine)}
                        </strong>
                        <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                          {latestSliceForActive.preset.filament}
                        </span>
                      </div>
                      <div style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
                        {latestSliceForActive.partIds.map((id) => getPartLabel(id)).join(', ')}
                      </div>
                      <div className="metric-grid">
                        <div className="metric-tile">
                          <span className="metric-label">Print Time</span>
                          <span className="metric-val">
                            {formatDuration(latestSliceForActive.estimatedTimeSec)}
                          </span>
                        </div>
                        <div className="metric-tile">
                          <span className="metric-label">Filament</span>
                          <span className="metric-val">{latestSliceForActive.filamentGrams}g</span>
                        </div>
                        <div className="metric-tile">
                          <span className="metric-label">Layers</span>
                          <span className="metric-val">{latestSliceForActive.layerCount}</span>
                        </div>
                        <div className="metric-tile">
                          <span className="metric-label">Material</span>
                          <span className="metric-val">{latestSliceForActive.preset.filament}</span>
                        </div>
                      </div>

                      {latestSliceForActive.warnings.map((w, idx) => (
                        <div key={idx} style={{ fontSize: 11.5, color: '#fcd34d' }}>
                          • {w}
                        </div>
                      ))}

                      <label
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: 8,
                          fontSize: 12,
                          padding: '4px 0',
                          cursor: 'pointer',
                        }}
                      >
                        <input
                          type="checkbox"
                          checked={latestSliceForActive.bedClearConfirmed}
                          onChange={(e) =>
                            void apiPost(`/api/slices/${encodeURIComponent(latestSliceForActive.id)}/approve`, {
                              bedClearConfirmed: e.target.checked,
                            })
                          }
                        />
                        <span>
                          <ShieldCheck size={13} style={{ verticalAlign: 'middle', marginRight: 4 }} />
                          Bed clear &amp; filament ready
                        </span>
                      </label>

                      <button
                        type="button"
                        className="btn-primary"
                        disabled={!latestSliceForActive.approvedForPrint}
                        onClick={() => void handleStartPrint(latestSliceForActive.id)}
                      >
                        <Play size={13} /> Start Print
                      </button>
                    </div>
                  )}
                </>
              )}

              {/* DRAWER: PRINTER */}
              {uiState.activeDrawer === 'printer' && (
                <>
                  <div className="camera-frame">
                    <img
                      src={`/api/printer/camera/snapshot?t=${cameraTick}`}
                      alt="Printer chamber camera"
                    />
                    <div className="camera-overlay-actions">
                      <button type="button" onClick={() => setCameraTick((t) => t + 1)}>
                        <Camera size={11} />
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          void apiPost('/api/printer/control', {
                            action: telemetry.lightOn ? 'light_off' : 'light_on',
                          })
                        }
                      >
                        <Lightbulb size={11} /> {telemetry.lightOn ? 'On' : 'Off'}
                      </button>
                    </div>
                  </div>

                  <div className="card-item">
                    <div className="card-row">
                      <strong style={{ fontSize: 12 }}>{telemetry.activeFile ?? 'Idle'}</strong>
                      <span className="mono">{telemetry.progressPercent.toFixed(1)}%</span>
                    </div>
                    <div className="progress-track">
                      <div className="progress-fill" style={{ width: `${telemetry.progressPercent}%` }} />
                    </div>
                    <div className="card-row mono" style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                      <span>
                        Layer {telemetry.currentLayer}/{telemetry.totalLayers}
                      </span>
                      <span>ETA {formatDuration(telemetry.remainingSec)}</span>
                    </div>

                    {telemetry.lastError && (
                      <div style={{ fontSize: 11.5, color: '#fca5a5' }}>{telemetry.lastError}</div>
                    )}

                    <div className="metric-grid">
                      <div className="metric-tile">
                        <span className="metric-label">Nozzle</span>
                        <span className="metric-val">
                          {telemetry.nozzleTempC.toFixed(0)}° / {telemetry.nozzleTargetC}°
                        </span>
                      </div>
                      <div className="metric-tile">
                        <span className="metric-label">Bed</span>
                        <span className="metric-val">
                          {telemetry.bedTempC.toFixed(0)}° / {telemetry.bedTargetC}°
                        </span>
                      </div>
                      <div className="metric-tile">
                        <span className="metric-label">Chamber</span>
                        <span className="metric-val">{telemetry.chamberTempC.toFixed(0)}°C</span>
                      </div>
                      <div className="metric-tile">
                        <span className="metric-label">Fan</span>
                        <span className="metric-val">{telemetry.fanPercent}%</span>
                      </div>
                    </div>

                    <div style={{ display: 'flex', gap: 6 }}>
                      {telemetry.status === 'paused' ? (
                        <button
                          type="button"
                          className="btn-primary"
                          style={{ flex: 1 }}
                          onClick={() => void apiPost('/api/printer/control', { action: 'resume' })}
                        >
                          <Play size={12} /> Resume
                        </button>
                      ) : (
                        <button
                          type="button"
                          style={{ flex: 1 }}
                          onClick={() => void apiPost('/api/printer/control', { action: 'pause' })}
                        >
                          <Pause size={12} /> Pause
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn-danger"
                        style={{ flex: 1 }}
                        onClick={() => void apiPost('/api/printer/control', { action: 'stop' })}
                      >
                        <Square size={12} /> Stop
                      </button>
                    </div>
                  </div>

                  {telemetry.canvasSlots && (
                    <div className="card-item">
                      <div className="section-header">
                        <span>Spools</span>
                      </div>
                      {telemetry.canvasSlots.map((slot) => (
                        <div key={slot.slot} className="card-row" style={{ fontSize: 11.5 }}>
                          <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                            <span
                              className="status-dot"
                              style={{ background: slot.colorHex, border: '1px solid rgba(255,255,255,0.25)' }}
                            />
                            Slot {slot.slot}: {slot.material}
                          </span>
                          <span className="mono" style={{ color: slot.active ? '#fcd34d' : 'var(--text-muted)' }}>
                            {slot.remainingPercent}% {slot.active ? '●' : ''}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}

                  {telemetry.mode === 'mock' && (
                    <div className="card-item">
                      <div className="section-header">
                        <span>Test Faults</span>
                      </div>
                      <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap' }}>
                        <button
                          type="button"
                          style={{ fontSize: 11, padding: '3px 7px' }}
                          onClick={() =>
                            void apiPost('/api/printer/control', {
                              action: 'mock_fault',
                              mockFault: 'filament_runout',
                            })
                          }
                        >
                          Runout
                        </button>
                        <button
                          type="button"
                          style={{ fontSize: 11, padding: '3px 7px' }}
                          onClick={() =>
                            void apiPost('/api/printer/control', {
                              action: 'mock_fault',
                              mockFault: 'spaghetti_detected',
                            })
                          }
                        >
                          Spaghetti
                        </button>
                        <button
                          type="button"
                          style={{ fontSize: 11, padding: '3px 7px' }}
                          onClick={() =>
                            void apiPost('/api/printer/control', {
                              action: 'mock_fault',
                              mockFault: 'thermal_warning',
                            })
                          }
                        >
                          Thermal
                        </button>
                        <button
                          type="button"
                          style={{ fontSize: 11, padding: '3px 7px' }}
                          onClick={() =>
                            void apiPost('/api/printer/control', {
                              action: 'mock_fault',
                              mockFault: 'clear',
                            })
                          }
                        >
                          Clear
                        </button>
                      </div>
                    </div>
                  )}

                  {printerForm && (
                    <details className="drawer-details">
                      <summary>
                        <span>Connection</span>
                        <span className="mono" style={{ fontSize: 10, color: 'var(--text-muted)' }}>
                          {telemetry.mode === 'mock' ? 'Simulated' : telemetry.host}
                        </span>
                      </summary>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                        <div className="field">
                          <label>Mode</label>
                          <select
                            value={printerForm.mode}
                            onChange={(e) =>
                              setPrinterForm({
                                ...printerForm,
                                mode: e.target.value as PrinterConfig['mode'],
                              })
                            }
                          >
                            <option value="mock">Simulator</option>
                            <option value="cc2-mqtt">Centauri 2 (LAN)</option>
                          </select>
                        </div>

                        {printerForm.mode === 'cc2-mqtt' && (
                          <>
                            <div className="field-grid">
                              <div className="field">
                                <label>IP Address</label>
                                <input
                                  type="text"
                                  value={printerForm.host}
                                  onChange={(e) => setPrinterForm({ ...printerForm, host: e.target.value })}
                                />
                              </div>
                              <div className="field">
                                <label>Access Code</label>
                                <input
                                  type="password"
                                  value={printerForm.accessCode}
                                  onChange={(e) =>
                                    setPrinterForm({ ...printerForm, accessCode: e.target.value })
                                  }
                                />
                              </div>
                            </div>
                            <div className="field-grid">
                              <div className="field">
                                <label>Serial Number</label>
                                <input
                                  type="text"
                                  placeholder="Optional"
                                  value={printerForm.serialNumber ?? ''}
                                  onChange={(e) =>
                                    setPrinterForm({ ...printerForm, serialNumber: e.target.value })
                                  }
                                />
                              </div>
                              <div className="field">
                                <label>Firmware</label>
                                <select
                                  value={printerForm.firmware}
                                  onChange={(e) =>
                                    setPrinterForm({
                                      ...printerForm,
                                      firmware: e.target.value as 'stock' | 'opencentauri',
                                      httpPort: e.target.value === 'opencentauri' ? 8080 : 80,
                                    })
                                  }
                                >
                                  <option value="stock">Stock</option>
                                  <option value="opencentauri">OpenCentauri</option>
                                </select>
                              </div>
                            </div>

                            <button
                              type="button"
                              onClick={async () => {
                                const res = await apiPost('/api/printer/discover');
                                setDiscoveredPrinters(res.discovered || []);
                                showToast(`Found ${(res.discovered || []).length} printer(s)`);
                              }}
                            >
                              <Cpu size={12} /> Scan Network
                            </button>

                            {discoveredPrinters.map((d) => (
                              <div
                                key={d.ip}
                                className="part-row"
                                onClick={() =>
                                  setPrinterForm({ ...printerForm, host: d.ip, serialNumber: d.serialNumber })
                                }
                              >
                                <span className="mono" style={{ fontSize: 11 }}>
                                  {d.name ?? 'Centauri 2'} · {d.ip}
                                </span>
                              </div>
                            ))}
                          </>
                        )}

                        <button
                          type="button"
                          className="btn-primary"
                          onClick={async () => {
                            try {
                              await apiPost('/api/printer/config', printerForm);
                              showToast(
                                printerForm.mode === 'mock' ? 'Switched to simulator' : 'Connected to printer',
                              );
                            } catch (err) {
                              showToast(err instanceof Error ? err.message : String(err));
                            }
                          }}
                        >
                          <Wrench size={12} /> Connect
                        </button>
                      </div>
                    </details>
                  )}
                </>
              )}
            </div>
          </>
        ) : null}
      </aside>

      {/* FLOATING BOTTOM COMMAND BAR */}
      <form
        className={`hud-command-bar ${pendingPin ? 'has-pin' : ''}`}
        onSubmit={(e) => void handleSubmitCommand(e)}
      >
        <button
          type="button"
          className={`cmd-pin-toggle ${pinMode ? 'active' : ''}`}
          title={pinMode ? 'Click a part to place pin' : 'Drop 3D pin'}
          onClick={() => setPinMode((v) => !v)}
        >
          <Crosshair size={15} />
        </button>

        {pendingPin ? (
          <span className="cmd-context-pill targeted" title="3D pin target">
            <span className="cmd-context-text">
              {pendingPin.partId ? getPartLabel(pendingPin.partId) : 'Point'} @ [
              {pendingPin.positionMm.map((n) => n.toFixed(1)).join(', ')}] mm
            </span>
            <button
              type="button"
              className="cmd-context-clear"
              title="Clear pin"
              onClick={() => setPendingPin(null)}
            >
              <X size={11} />
            </button>
          </span>
        ) : selectedPart ? (
          <span className="cmd-context-pill targeted" title={selectedPart.label}>
            <span className="status-dot" style={{ background: ROLE_COLORS[selectedPart.role] }} />
            <span className="cmd-context-text">{selectedPart.label}</span>
            <button
              type="button"
              className="cmd-context-clear"
              title="Clear selection"
              onClick={() => handleSelectPart(undefined)}
            >
              <X size={11} />
            </button>
          </span>
        ) : (
          <span className="cmd-context-pill">
            <span className="cmd-context-text">All parts</span>
          </span>
        )}

        <input
          ref={commandInputRef}
          type="text"
          className="cmd-input"
          placeholder={
            pinMode
              ? 'Click a part to place a pin…'
              : 'Ask AI Agent to change the design…'
          }
          value={commandText}
          onChange={(e) => setCommandText(e.target.value)}
        />

        <button
          type="submit"
          className={`cmd-submit-btn ${commandText.trim() ? 'ready' : ''}`}
          disabled={!commandText.trim() || commandBusy}
          title="Send to AI Agent"
        >
          <CornerDownLeft size={14} />
        </button>
      </form>

      {showLauncher && (
        <ProjectLauncherModal
          projects={projects}
          activeProject={project}
          activeVersion={formatVersion(activeRevision)}
          activePartCount={activeRevision?.parts.length}
          busy={projectBusy}
          canClose={Boolean(project)}
          onClose={() => setShowLauncher(false)}
          onSelectProject={handleSwitchProject}
          onCreateProject={createProjectDirect}
        />
      )}

      {showMcpModal && (
        <McpModal
          wsConnected={wsConnected}
          onClose={() => setShowMcpModal(false)}
          nudgeConfig={project.nudgeConfig}
          onSaveNudge={async (cfg) => {
            await apiPost('/api/nudge/config', cfg);
            showToast('Notification settings saved');
          }}
        />
      )}

      {toast && <div className="toast">{toast}</div>}
    </div>
  );
};
