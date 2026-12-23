import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Bell,
  Camera,
  Check,
  CheckCircle2,
  ChevronDown,
  CornerDownLeft,
  Cpu,
  Crosshair,
  Eye,
  EyeOff,
  Focus,
  GitCommit,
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
  Sliders,
  Square,
  Terminal,
  Wrench,
  X,
  XCircle,
} from 'lucide-react';
import { Viewport3D, type PendingPinDraft } from './components/Viewport3D';
import { McpModal } from './components/McpModal';
import type {
  AgentCyclePhase,
  AssemblyPart,
  DesignConstraints,
  DfmReport,
  DrawerTab,
  HardwareCatalogMeta,
  PartRole,
  PrinterConfig,
  PrinterTelemetry,
  ProjectState,
  ProjectSummary,
  SlicePreset,
  UiControlState,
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
    message: 'Ready for agent cycle',
    updatedAt: new Date(0).toISOString(),
  },
};

const ROLE_COLORS: Record<PartRole, string> = {
  printable: '#f59e0b',
  pcb: '#22c55e',
  hardware: '#94a3b8',
  reference: '#38bdf8',
};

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

  // Project switcher popover
  const [showProjectMenu, setShowProjectMenu] = useState(false);
  const [showNewProjectForm, setShowNewProjectForm] = useState(false);
  const [newProjectName, setNewProjectName] = useState('');
  const [newProjectDesc, setNewProjectDesc] = useState('');
  const [newProjectSeed, setNewProjectSeed] = useState(true);
  const [projectBusy, setProjectBusy] = useState(false);
  const switcherRef = useRef<HTMLDivElement | null>(null);

  // Local viewport helpers
  const [hiddenParts, setHiddenParts] = useState<Record<string, boolean>>({});
  const [pinMode, setPinMode] = useState(false);
  const [pendingPin, setPendingPin] = useState<PendingPinDraft | null>(null);

  // Unified bottom command/feedback bar
  const [commandText, setCommandText] = useState('');
  const [commandBusy, setCommandBusy] = useState(false);
  const commandInputRef = useRef<HTMLInputElement | null>(null);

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
      } catch {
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
            setShowProjectMenu(false);
            setShowNewProjectForm(false);
            if (nextState?.name) {
              showToast(`Switched project · ${nextState.name}`);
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

  // Keyboard Escape handler: close popover / drawer / pin draft cleanly
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (showMcpModal) return; // handled by McpModal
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
      if (uiState.activeDrawer !== 'none') {
        const tag = (document.activeElement?.tagName ?? '').toLowerCase();
        if (tag !== 'input' && tag !== 'textarea' && tag !== 'select') {
          handleUiPatch({ activeDrawer: 'none' });
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [showMcpModal, showProjectMenu, pendingPin, pinMode, uiState.activeDrawer, handleUiPatch]);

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
    const next: DrawerTab = uiState.activeDrawer === tab ? 'none' : tab;
    handleUiPatch({ activeDrawer: next });
  };

  const handleSelectPart = useCallback(
    (partId?: string) => {
      handleUiPatch({
        focusPartId: partId ?? null,
        ...(!partId ? { soloPartId: null } : {}),
      });
    },
    [handleUiPatch],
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
      showToast(`Queued for agent · ${targetPartId ?? 'assembly-wide'}`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      setCommandBusy(false);
    }
  };

  const handleSwitchProject = async (projectId: string) => {
    if (!project || projectId === project.id) {
      setShowProjectMenu(false);
      return;
    }
    setProjectBusy(true);
    try {
      await apiPost(`/api/projects/${encodeURIComponent(projectId)}/switch`);
      setShowProjectMenu(false);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      setProjectBusy(false);
    }
  };

  const handleCreateProject = async (e: React.FormEvent) => {
    e.preventDefault();
    const name = newProjectName.trim();
    if (!name || projectBusy) return;
    setProjectBusy(true);
    try {
      const res = await apiPost('/api/projects', {
        name,
        description: newProjectDesc.trim() || undefined,
        seedDemo: newProjectSeed,
        switchTo: true,
      });
      setNewProjectName('');
      setNewProjectDesc('');
      setShowNewProjectForm(false);
      setShowProjectMenu(false);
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
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      setProjectBusy(false);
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
          ? `DFM verified · Score ${report.score}/100`
          : `DFM flagged ${failCount} ${failCount === 1 ? 'issue' : 'issues'}`,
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
      showToast(`Queued ${res.sent.length} note(s) in MCP`);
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
      showToast(`Updated ${partId}`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  };

  const handleAddCatalogItem = async (catalogId: string) => {
    try {
      const rev = await apiPost('/api/catalog/add', { catalogId });
      setShowCatalogPicker(false);
      showToast(`Added component to ${rev.id}`);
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
        summary: codeSummary.trim() || 'Edited Sculta assembly from Oversight UI',
        strict: true,
      });
      setCodeSummary('');
      showToast(`Built ${rev.id} (${rev.parts.length} parts)`);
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
        `Sliced ${slice.partIds.join(', ')} (${formatDuration(slice.estimatedTimeSec)}, ${slice.filamentGrams}g)`,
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
        Connecting to BuilderFlow local daemon…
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
    parts: { title: 'Assembly', icon: <Layers size={14} color="#f59e0b" /> },
    review: { title: 'Review & DFM', icon: <ShieldCheck size={14} color={activeDfm?.pass === false ? '#ef4444' : '#22c55e'} /> },
    alerts: { title: 'Build Alerts', icon: <Bell size={14} color={criticalAlertCount > 0 ? '#ef4444' : '#f59e0b'} /> },
    slice: { title: 'Centauri 2 Slicer', icon: <Sliders size={14} color="#f59e0b" /> },
    printer: { title: telemetry.model, icon: <Printer size={14} color="#f59e0b" /> },
  };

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
        {/* Left: BF mark + inline Project Switcher */}
        <div className="hud-topbar-left">
          <div className="brand-badge" title={`BuilderFlow (${wsConnected ? 'WS Live' : 'Reconnecting'})`}>
            BF
            <span
              className="ws-indicator"
              style={{ background: wsConnected ? '#22c55e' : '#ef4444' }}
            />
          </div>

          <div className="project-switcher" ref={switcherRef}>
            <button
              type="button"
              className="project-switcher-trigger"
              onClick={() => setShowProjectMenu((v) => !v)}
              title="Switch or create project"
            >
              <span className="project-switcher-name">{project.name}</span>
              <ChevronDown size={13} color="var(--text-muted)" />
            </button>

            {showProjectMenu && (
              <div className="project-popover">
                <div className="section-header" style={{ padding: '2px 4px' }}>
                  <span>Projects ({projects.length || 1})</span>
                  <button
                    type="button"
                    className="btn-ghost"
                    style={{ padding: '2px 6px', fontSize: 11 }}
                    onClick={() => setShowNewProjectForm((v) => !v)}
                  >
                    <Plus size={12} /> New Project
                  </button>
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
                      placeholder="Project name (e.g. Sensor Pod V2)"
                      value={newProjectName}
                      onChange={(e) => setNewProjectName(e.target.value)}
                    />
                    <input
                      type="text"
                      placeholder="Short description (optional)"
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
                      Seed starter multi-part enclosure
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
            title={`${cyclePhase.toUpperCase()}: ${uiState.agentCycle.message}`}
          >
            <span
              className={`pulse-dot ${
                isPrintingPhase ? 'printing' : isPhasePulsing ? 'pulsing' : ''
              }`}
              style={
                cyclePhase === 'awaiting_approval' ? { background: 'var(--accent-amber-bright)' } : undefined
              }
            />
            <span className="agent-cycle-phase">{cyclePhase.replace(/_/g, ' ')}</span>
            <span className="agent-cycle-msg">{uiState.agentCycle.message}</span>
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
                    ? `DFM Score ${activeDfm.score}/100${isDfmStale ? ' (stale — click to verify)' : ''} · Click to open scorecard`
                    : 'Run DFM verification'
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
                    ? `Revision ${activeRevision.id} evaluated in ${Math.round(activeRevision.evalMs)}ms · Click for history`
                    : 'View revision history'
                }
                onClick={() => {
                  setPartsSubTab('revisions');
                  handleUiPatch({ activeDrawer: 'parts' });
                }}
              >
                <GitCommit size={11} />
                <span>{activeRevision.id}</span>
                {typeof activeRevision.evalMs === 'number' && (
                  <span className="rev-eval-ms">· {Math.round(activeRevision.evalMs)}ms</span>
                )}
              </button>
            </>
          )}
        </div>

        {/* Right: Compact Printer Readout + Slim Icon Toggle Rail */}
        <div className="hud-topbar-right">
          <button
            type="button"
            className="printer-readout"
            title={`${telemetry.model} · ${telemetry.status.toUpperCase()}`}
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
              className={`rail-btn ${uiState.activeDrawer === 'review' ? 'active' : ''}`}
              title={`Review & Lint (${openPins.length} open)`}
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
              title={`Build Alerts (${unackAlerts.length} unacknowledged)`}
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
              title="Centauri 2 Slicer"
              onClick={() => toggleDrawer('slice')}
            >
              <Sliders size={15} />
            </button>

            <button
              type="button"
              className={`rail-btn ${uiState.activeDrawer === 'printer' ? 'active' : ''}`}
              title="Printer Telemetry & Camera"
              onClick={() => toggleDrawer('printer')}
            >
              <Printer size={15} />
            </button>

            <button
              type="button"
              className={`rail-btn ${showMcpModal ? 'active' : ''}`}
              title="MCP Live Sync Config"
              onClick={() => setShowMcpModal(true)}
            >
              <Terminal size={15} />
            </button>
          </nav>
        </div>
      </header>

      {/* ZERO-CLICK AUTO-SURFACING SINGLE SLIDE-OVER DRAWER */}
      <aside className={`hud-drawer ${drawerOpen ? 'open' : ''}`} aria-hidden={!drawerOpen}>
        {uiState.activeDrawer !== 'none' && (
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
                      BOM
                    </button>
                    <button
                      type="button"
                      className={`drawer-subtab ${partsSubTab === 'revisions' ? 'active' : ''}`}
                      onClick={() => setPartsSubTab('revisions')}
                    >
                      Rev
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
                  title="Close drawer (Esc)"
                  onClick={() => handleUiPatch({ activeDrawer: 'none' })}
                >
                  <X size={15} />
                </button>
              </div>
            </div>

            <div className="drawer-scroll">
              {/* DRAWER: PARTS / BOM / REVISIONS / SCULTA */}
              {uiState.activeDrawer === 'parts' && activeRevision && partsSubTab === 'bom' && (
                <>
                  <div className="section-header">
                    <span>
                      {activeRevision.metrics.printablePartCount} Print ·{' '}
                      {activeRevision.metrics.nonPrintablePartCount} PCB/HW
                    </span>
                    <button
                      type="button"
                      style={{ padding: '2px 7px', fontSize: 11 }}
                      onClick={() => setShowCatalogPicker((v) => !v)}
                    >
                      <Plus size={11} /> PCB / HW
                    </button>
                  </div>

                  {showCatalogPicker && (
                    <div className="inspector-box">
                      <div className="section-header">
                        <span>Offline Hardware Library</span>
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
                                <span className={`role-pill role-${item.category}`}>{item.category}</span>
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
                        >
                          <div className="part-main">
                            <div className="part-name-line">
                              <span className="status-dot" style={{ background: ROLE_COLORS[part.role] }} />
                              <span className="part-label">{part.label}</span>
                              <span className={`role-pill role-${part.role}`}>
                                {part.role === 'printable' ? 'PRINT' : part.role.toUpperCase()}
                              </span>
                            </div>
                            <span className="part-sub">
                              {part.id} · {part.bboxMm.size.map((n) => n.toFixed(1)).join('×')} mm
                            </span>
                          </div>
                          <div className="part-actions" onClick={(e) => e.stopPropagation()}>
                            <button
                              type="button"
                              className={`icon-btn ${isSolo ? 'btn-active' : ''}`}
                              title="Solo part"
                              onClick={() =>
                                handleUiPatch({ soloPartId: isSolo ? null : part.id })
                              }
                            >
                              <Focus size={13} />
                            </button>
                            <button
                              type="button"
                              className="icon-btn"
                              title={isHidden ? 'Show part' : 'Hide part'}
                              onClick={() =>
                                setHiddenParts((prev) => ({ ...prev, [part.id]: !prev[part.id] }))
                              }
                            >
                              {isHidden ? <EyeOff size={13} /> : <Eye size={13} />}
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>

                  {selectedPart && (
                    <div className="inspector-box">
                      <div className="section-header">
                        <span>{selectedPart.id}</span>
                        <span className={`role-pill role-${selectedPart.role}`}>
                          {selectedPart.printable ? 'Printable' : 'Non-Printable'}
                        </span>
                      </div>

                      <div className="field">
                        <label>Display Label</label>
                        <input
                          type="text"
                          defaultValue={selectedPart.label}
                          key={`${selectedPart.id}-label`}
                          onBlur={(e) => {
                            if (e.target.value !== selectedPart.label) {
                              void handleUpdatePart(selectedPart.id, { label: e.target.value });
                            }
                          }}
                        />
                      </div>

                      <div className="field-grid">
                        <div className="field">
                          <label>Role</label>
                          <select
                            value={selectedPart.role}
                            onChange={(e) =>
                              void handleUpdatePart(selectedPart.id, { role: e.target.value as PartRole })
                            }
                          >
                            <option value="printable">3D Printable</option>
                            <option value="pcb">PCB / Electronics</option>
                            <option value="hardware">Hardware</option>
                            <option value="reference">Reference</option>
                          </select>
                        </div>
                        <div className="field">
                          <label>Material</label>
                          <input
                            type="text"
                            defaultValue={selectedPart.material ?? ''}
                            key={`${selectedPart.id}-mat`}
                            onBlur={(e) => {
                              if (e.target.value !== (selectedPart.material ?? '')) {
                                void handleUpdatePart(selectedPart.id, { material: e.target.value });
                              }
                            }}
                          />
                        </div>
                      </div>

                      <div className="metric-grid">
                        <div className="metric-tile">
                          <span className="metric-label">Size (mm)</span>
                          <span className="metric-val" style={{ fontSize: 11.5 }}>
                            {selectedPart.bboxMm.size.map((n) => n.toFixed(1)).join(' × ')}
                          </span>
                        </div>
                        <div className="metric-tile">
                          <span className="metric-label">Min Wall · Vol</span>
                          <span className="metric-val" style={{ fontSize: 11.5 }}>
                            {selectedPart.minWallMm ? `${selectedPart.minWallMm}mm` : '—'} ·{' '}
                            {(selectedPart.volumeMm3 / 1000).toFixed(1)}cm³
                          </span>
                        </div>
                      </div>

                      {selectedPart.printable && (
                        <button
                          type="button"
                          onClick={() => {
                            setSliceScope('selected_only');
                            handleUiPatch({ activeDrawer: 'slice' });
                          }}
                        >
                          <Sliders size={12} /> Slice This Part
                        </button>
                      )}
                    </div>
                  )}
                </>
              )}

              {uiState.activeDrawer === 'parts' && partsSubTab === 'revisions' && (
                <>
                  <div className="section-header">
                    <span>Git-Backed Revisions ({project.revisions.length})</span>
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
                            {rev.id}
                          </span>
                          <span className="role-pill role-hardware">{rev.author}</span>
                          {rev.metrics.lintIssues.some((l) => l.severity === 'error') && (
                            <span
                              className="role-pill"
                              style={{ background: 'rgba(239,68,68,0.2)', color: '#fca5a5' }}
                            >
                              LINT
                            </span>
                          )}
                        </div>
                        <span style={{ fontSize: 12, color: 'var(--text-primary)', marginTop: 2 }}>
                          {rev.summary}
                        </span>
                        <span className="part-sub">
                          {rev.parts.length} parts ({rev.metrics.printablePartCount} print)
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
                    <span>Sculta Source (mm)</span>
                    <span className="mono" style={{ fontSize: 10 }}>
                      # @part id role=...
                    </span>
                  </div>
                  <textarea
                    className="code-editor"
                    value={codeDraft}
                    onChange={(e) => setCodeDraft(e.target.value)}
                    spellCheck={false}
                  />
                  <input
                    type="text"
                    placeholder="Revision summary…"
                    value={codeSummary}
                    onChange={(e) => setCodeSummary(e.target.value)}
                  />
                  <button
                    type="button"
                    className="btn-primary"
                    disabled={evalBusy}
                    onClick={() => void handleEvaluateCode()}
                  >
                    <RefreshCw size={12} /> {evalBusy ? 'Evaluating…' : 'Evaluate Revision'}
                  </button>
                </>
              )}

              {/* DRAWER: REVIEW, DFM SCORECARD & CONSTRAINTS */}
              {uiState.activeDrawer === 'review' && (
                <>
                  {/* LIVE DFM SCORECARD */}
                  <div className="section-header">
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                      <span>DFM Scorecard</span>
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
                          {activeDfm.pass ? `PASS · ${activeDfm.score}` : `FAIL · ${activeDfm.score}`}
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
                      <RefreshCw size={11} /> {dfmBusy ? 'Verifying…' : 'Verify Now'}
                    </button>
                  </div>

                  {!activeDfm ? (
                    <div className="card-item" style={{ color: 'var(--text-secondary)', fontSize: 12 }}>
                      No DFM verification recorded for this revision yet. Click <strong>Verify Now</strong> to
                      check wall thickness, grounding, build volume, and hardware clearances.
                    </div>
                  ) : (
                    <div className="card-item dfm-card">
                      {isDfmStale && (
                        <div className="dfm-stale-banner">
                          <span>
                            Report is from <span className="mono">{activeDfm.revisionId}</span> (active:{' '}
                            <span className="mono">{activeRevision?.id}</span>)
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
                                {chk.partId && <span className="dfm-part-tag">{chk.partId}</span>}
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
                                <span>{chk.message}</span>
                                {chk.suggestedFix && (
                                  <span className="dfm-fix-hint">Fix: {chk.suggestedFix}</span>
                                )}
                              </div>
                            )}
                          </div>
                        ))}
                      </div>

                      {activeDfm.hardwareClearances.length > 0 && (
                        <div className="dfm-clearance-block">
                          <div className="dfm-sublabel">Printable ↔ PCB / Hardware Clearances</div>
                          <table className="dfm-table">
                            <thead>
                              <tr>
                                <th>Printable</th>
                                <th>Hardware / PCB</th>
                                <th style={{ textAlign: 'right' }}>Gap</th>
                              </tr>
                            </thead>
                            <tbody>
                              {activeDfm.hardwareClearances.map((row, idx) => (
                                <tr
                                  key={`${row.printablePart}-${row.hardwarePart}-${idx}`}
                                  className={row.pass ? 'row-pass' : 'row-fail'}
                                  onClick={() => handleSelectPart(row.printablePart)}
                                  title={`${row.kind} · Click to focus ${row.printablePart}`}
                                >
                                  <td className="mono">{row.printablePart}</td>
                                  <td className="mono">{row.hardwarePart}</td>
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
                          <div className="dfm-sublabel">Actionable Fixes</div>
                          {activeDfm.fixes.map((fix, idx) => (
                            <div key={idx} className="dfm-fix-line">
                              • {fix}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}

                  {/* ACTIVE DESIGN CONSTRAINTS SUMMARY */}
                  <div className="card-item dfm-constraints-card">
                    <div className="section-header">
                      <span>Design Constraints</span>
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
                        <span className="metric-label">HW Clearance</span>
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
                    <span>3D Review Pins ({openPins.length} open)</span>
                    {unsentPinsCount > 0 && (
                      <button
                        type="button"
                        className="btn-primary"
                        style={{ padding: '2px 7px', fontSize: 11 }}
                        onClick={() => void handleSendAllToAgent()}
                      >
                        <Send size={11} /> Queue ({unsentPinsCount})
                      </button>
                    )}
                  </div>

                  {project.annotations.length === 0 ? (
                    <div className="card-item" style={{ color: 'var(--text-secondary)', fontSize: 12 }}>
                      No feedback pins yet. Type in the bottom bar and hit Enter (or Shift+Click any mesh to
                      target exact mm).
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
                          <span className="mono" style={{ fontSize: 10.5, color: '#fcd34d' }}>
                            {pin.partId ? `${pin.partId} · ` : ''}[{pin.positionMm.join(', ')}]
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
                            {pin.status.replace(/_/g, ' ')}
                          </span>
                        </div>
                        <div style={{ fontSize: 12 }}>{pin.text}</div>
                        {pin.resolutionNote && (
                          <div style={{ fontSize: 11, color: '#86efac' }}>
                            Resolved ({pin.resolvedInRevisionId}): {pin.resolutionNote}
                          </div>
                        )}
                        {pin.status !== 'resolved' && (
                          <div style={{ display: 'flex', gap: 5, justifyContent: 'flex-end' }}>
                            {pin.partId && (
                              <button
                                type="button"
                                style={{ padding: '2px 7px', fontSize: 11 }}
                                onClick={() => handleSelectPart(pin.partId)}
                              >
                                Focus
                              </button>
                            )}
                            <button
                              type="button"
                              style={{ padding: '2px 7px', fontSize: 11 }}
                              onClick={() =>
                                void apiPost(`/api/annotations/${encodeURIComponent(pin.id)}/resolve`, {
                                  resolutionNote: 'Resolved in Oversight UI',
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
                        <span>Fitment & Clearance Lint</span>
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
                            <CheckCircle2 size={14} /> Watertight · 0 Hardware Collisions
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
                                className="mono"
                                style={{
                                  fontSize: 11,
                                  color: issue.severity === 'error' ? '#fca5a5' : '#fcd34d',
                                }}
                              >
                                {issue.code}
                              </strong>
                              {issue.part && <span className="mono" style={{ fontSize: 10.5 }}>{issue.part}</span>}
                            </div>
                            <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{issue.message}</span>
                          </div>
                        ))
                      )}
                    </>
                  )}

                  {project.activity.length > 0 && (
                    <details className="drawer-details">
                      <summary>
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                          <Activity size={11} /> Recent MCP Activity ({project.activity.length})
                        </span>
                      </summary>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                        {project.activity.slice(0, 8).map((ev) => (
                          <div key={ev.id} style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
                            <span className="mono" style={{ fontSize: 10.5, color: '#f59e0b' }}>
                              {ev.tool ?? ev.source}
                            </span>{' '}
                            {ev.summary}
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
                    <span>{unackAlerts.length} Unacknowledged</span>
                    {unackAlerts.length > 0 && (
                      <button
                        type="button"
                        style={{ padding: '2px 7px', fontSize: 11 }}
                        onClick={() => void apiPost('/api/alerts/ack-all')}
                      >
                        Ack All
                      </button>
                    )}
                  </div>

                  {project.alerts.length === 0 ? (
                    <div className="card-item" style={{ color: 'var(--text-secondary)', fontSize: 12 }}>
                      All clear. Critical collisions, thin walls, stale slices, and printer faults surface here
                      automatically.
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
                          <span className="mono" style={{ fontSize: 10, color: 'var(--text-muted)' }}>
                            {alert.category.toUpperCase()}
                          </span>
                        </div>
                        <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{alert.message}</div>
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
                                  showToast('Escalated alert to agent MCP queue');
                                }}
                              >
                                <Send size={10} /> Escalate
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
                                Ack
                              </button>
                            )}
                          </div>
                        </div>
                      </div>
                    ))
                  )}
                </>
              )}

              {/* DRAWER: SLICER & HUMAN SAFETY GATE */}
              {uiState.activeDrawer === 'slice' && activeRevision && (
                <>
                  <div className="card-item">
                    <div className="field">
                      <label>Printable Scope</label>
                      <select
                        value={sliceScope}
                        onChange={(e) => setSliceScope(e.target.value as 'all_printable' | 'selected_only')}
                      >
                        <option value="all_printable">
                          All Printable ({activeRevision.metrics.printablePartCount}) — excludes{' '}
                          {activeRevision.metrics.nonPrintablePartCount} PCB/HW
                        </option>
                        <option value="selected_only" disabled={!selectedPart?.printable}>
                          Selected Only {selectedPart?.printable ? `(${selectedPart.label})` : '(none selected)'}
                        </option>
                      </select>
                    </div>

                    <div className="field">
                      <label>Centauri 2 Profile</label>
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
                      <Sliders size={13} /> {sliceBusy ? 'Slicing…' : 'Slice Printable Parts'}
                    </button>
                  </div>

                  {latestSliceForActive && (
                    <div className="card-item">
                      <div className="card-row">
                        <strong style={{ fontSize: 12 }}>Latest Slice ({latestSliceForActive.engine})</strong>
                        <span className="mono" style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>
                          {latestSliceForActive.id}
                        </span>
                      </div>
                      <div className="mono" style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                        {latestSliceForActive.partIds.join(', ')}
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
                          Build plate clear & filament loaded
                        </span>
                      </label>

                      <button
                        type="button"
                        className="btn-primary"
                        disabled={!latestSliceForActive.approvedForPrint}
                        onClick={() => void handleStartPrint(latestSliceForActive.id)}
                      >
                        <Play size={13} /> Upload LAN & Start Print
                      </button>
                    </div>
                  )}
                </>
              )}

              {/* DRAWER: PRINTER TELEMETRY & CAMERA */}
              {uiState.activeDrawer === 'printer' && (
                <>
                  <div className="camera-frame">
                    <img
                      src={`/api/printer/camera/snapshot?t=${cameraTick}`}
                      alt="Elegoo Centauri 2 chamber camera"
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
                      <strong style={{ fontSize: 12 }}>{telemetry.activeFile ?? 'Idle — Ready'}</strong>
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
                        <span>CANVAS Spools</span>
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
                        <span>Fault Test Toggles (Sim)</span>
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
                        <span>LAN Connection</span>
                        <span className="mono" style={{ fontSize: 10, color: 'var(--text-muted)' }}>
                          {telemetry.mode === 'mock' ? 'SIM' : telemetry.host}
                        </span>
                      </summary>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                        <div className="field">
                          <label>Adapter Mode</label>
                          <select
                            value={printerForm.mode}
                            onChange={(e) =>
                              setPrinterForm({
                                ...printerForm,
                                mode: e.target.value as PrinterConfig['mode'],
                              })
                            }
                          >
                            <option value="mock">Virtual Centauri 2 Simulator</option>
                            <option value="cc2-mqtt">Real Centauri 2 (LAN MQTT 1883)</option>
                          </select>
                        </div>

                        {printerForm.mode === 'cc2-mqtt' && (
                          <>
                            <div className="field-grid">
                              <div className="field">
                                <label>LAN / Tunnel IP</label>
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
                                  placeholder="Optional on LAN"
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
                                  <option value="stock">Stock (:80)</option>
                                  <option value="opencentauri">OpenCentauri (:8080)</option>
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
                              <Cpu size={12} /> Scan LAN (UDP 52700)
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
                              showToast(`Switched printer to ${printerForm.mode}`);
                            } catch (err) {
                              showToast(err instanceof Error ? err.message : String(err));
                            }
                          }}
                        >
                          <Wrench size={12} /> Apply & Connect
                        </button>
                      </div>
                    </details>
                  )}
                </>
              )}
            </div>
          </>
        )}
      </aside>

      {/* UNIFIED FLOATING BOTTOM COMMAND / FEEDBACK BAR */}
      <form
        className={`hud-command-bar ${pendingPin ? 'has-pin' : ''}`}
        onSubmit={(e) => void handleSubmitCommand(e)}
      >
        <button
          type="button"
          className={`cmd-pin-toggle ${pinMode ? 'active' : ''}`}
          title={pinMode ? 'Pin Mode active — click 3D mesh' : 'Toggle 3D Pin Mode (or Shift+Click mesh)'}
          onClick={() => setPinMode((v) => !v)}
        >
          <Crosshair size={15} />
        </button>

        {pendingPin ? (
          <span className="cmd-context-pill targeted" title="Exact 3D surface pin target">
            <span className="cmd-context-text">
              {pendingPin.partId ?? 'point'} @ [
              {pendingPin.positionMm.map((n) => n.toFixed(1)).join(', ')}] mm
            </span>
            <button
              type="button"
              className="cmd-context-clear"
              title="Clear pinned coordinate"
              onClick={() => setPendingPin(null)}
            >
              <X size={11} />
            </button>
          </span>
        ) : selectedPart ? (
          <span className="cmd-context-pill targeted" title={`Selected part: ${selectedPart.label}`}>
            <span className="status-dot" style={{ background: ROLE_COLORS[selectedPart.role] }} />
            <span className="cmd-context-text">{selectedPart.id}</span>
            <button
              type="button"
              className="cmd-context-clear"
              title="Clear part selection"
              onClick={() => handleSelectPart(undefined)}
            >
              <X size={11} />
            </button>
          </span>
        ) : (
          <span className="cmd-context-pill">
            <span className="cmd-context-text">Assembly-wide</span>
          </span>
        )}

        <input
          ref={commandInputRef}
          type="text"
          className="cmd-input"
          placeholder={
            pinMode
              ? 'Click any 3D part surface to drop a coordinate pin…'
              : 'Send design change or note to agent (Enter)…'
          }
          value={commandText}
          onChange={(e) => setCommandText(e.target.value)}
        />

        <button
          type="submit"
          className={`cmd-submit-btn ${commandText.trim() ? 'ready' : ''}`}
          disabled={!commandText.trim() || commandBusy}
          title="Queue note for agent (Enter)"
        >
          <CornerDownLeft size={14} />
        </button>
      </form>

      {showMcpModal && (
        <McpModal
          wsConnected={wsConnected}
          onClose={() => setShowMcpModal(false)}
          nudgeConfig={project.nudgeConfig}
          onSaveNudge={async (cfg) => {
            await apiPost('/api/nudge/config', cfg);
            showToast('Saved local nudge & alert webhook settings');
          }}
        />
      )}

      {toast && <div className="toast">{toast}</div>}
    </div>
  );
};
