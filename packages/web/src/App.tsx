import React, { useEffect, useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Bell,
  Camera,
  Check,
  CheckCircle2,
  Code2,
  Cpu,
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
} from 'lucide-react';
import { Viewport3D, type PendingPinDraft } from './components/Viewport3D';
import { McpModal } from './components/McpModal';
import type {
  AssemblyPart,
  HardwareCatalogMeta,
  PartRole,
  PrinterConfig,
  PrinterTelemetry,
  ProjectState,
  SlicePreset,
} from './types';

function formatDuration(sec: number): string {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

export const App: React.FC = () => {
  const [project, setProject] = useState<ProjectState | null>(null);
  const [telemetry, setTelemetry] = useState<PrinterTelemetry | null>(null);
  const [presets, setPresets] = useState<SlicePreset[]>([]);
  const [catalog, setCatalog] = useState<HardwareCatalogMeta[]>([]);
  const [wsConnected, setWsConnected] = useState(false);

  // Left pane state
  const [leftTab, setLeftTab] = useState<'bom' | 'revisions' | 'code'>('bom');
  const [selectedPartId, setSelectedPartId] = useState<string | undefined>(undefined);
  const [hiddenParts, setHiddenParts] = useState<Record<string, boolean>>({});
  const [soloPartId, setSoloPartId] = useState<string | undefined>(undefined);
  const [showCatalogPicker, setShowCatalogPicker] = useState(false);

  // Center viewport state (Exploded by default so parts are immediately visible and editable one-by-one!)
  const [explodeFactor, setExplodeFactor] = useState(0.55);

  // Right pane state
  const [rightTab, setRightTab] = useState<'review' | 'alerts' | 'slice' | 'printer'>('review');
  const [showMcpModal, setShowMcpModal] = useState(false);
  const [toast, setToast] = useState<string | null>(null);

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
  const [discoveredPrinters, setDiscoveredPrinters] = useState<Array<{ ip: string; serialNumber: string; name?: string }>>([]);

  const showToast = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast((cur) => (cur === msg ? null : cur)), 3400);
  };

  // Load initial state and subscribe to live WebSocket updates from BuilderFlow Daemon
  useEffect(() => {
    let ws: WebSocket | null = null;
    let reconnectTimer: number | null = null;

    const loadInitial = async () => {
      try {
        const res = await fetch('/api/state');
        const data = await res.json();
        setProject(data.state);
        setTelemetry(data.telemetry);
        setPresets(data.presets || []);
        setCatalog(data.catalog || []);
        setPrinterForm(data.state?.printerConfig ?? null);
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
            setProject(msg.data.state);
            setTelemetry(msg.data.telemetry);
            setPresets(msg.data.presets || []);
            setCatalog(msg.data.catalog || []);
            setPrinterForm((prev) => prev ?? msg.data.state?.printerConfig ?? null);
          } else if (msg.type === 'state') {
            setProject(msg.data);
          } else if (msg.type === 'telemetry') {
            setTelemetry(msg.data);
          }
        } catch {
          // ignore malformed messages
        }
      };
    };

    void loadInitial();
    connectWs();

    return () => {
      if (reconnectTimer) clearTimeout(reconnectTimer);
      ws?.close();
    };
  }, []);

  // Refresh chamber camera image every 2.5s when on Printer tab
  useEffect(() => {
    if (rightTab !== 'printer') return;
    const id = window.setInterval(() => setCameraTick((t) => t + 1), 2500);
    return () => clearInterval(id);
  }, [rightTab]);

  const activeRevision = useMemo(() => {
    if (!project) return undefined;
    return project.revisions.find((r) => r.id === project.activeRevisionId) ?? project.revisions.at(-1);
  }, [project]);

  useEffect(() => {
    if (activeRevision?.sourceCode !== undefined) {
      setCodeDraft(activeRevision.sourceCode);
    }
  }, [activeRevision?.id]);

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

  const latestSliceForActive = useMemo(() => {
    if (!project || !activeRevision) return undefined;
    return [...project.slices].reverse().find((s) => s.revisionId === activeRevision.id);
  }, [project, activeRevision]);

  const apiPost = async (url: string, body: unknown = {}) => {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    return data;
  };

  const apiPatch = async (url: string, body: unknown = {}) => {
    const res = await fetch(url, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    return data;
  };

  const handleCreatePin = async (
    draft: PendingPinDraft & { text: string; severity: 'note' | 'change_request' | 'blocker'; sendToAgent: boolean },
  ) => {
    if (!activeRevision) return;
    try {
      await apiPost('/api/annotations', {
        revisionId: activeRevision.id,
        partId: draft.partId,
        positionMm: draft.positionMm,
        normal: draft.normal,
        text: draft.text,
        severity: draft.severity,
        sendToAgent: draft.sendToAgent,
      });
      showToast(
        draft.sendToAgent
          ? `Pinned on ${draft.partId ?? 'assembly'} & queued for t3code / Antigravity MCP`
          : '3D annotation saved',
      );
      setRightTab('review');
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSendAllToAgent = async () => {
    try {
      const res = await apiPost('/api/annotations/send', {});
      if (res.prompt) {
        navigator.clipboard?.writeText(res.prompt).catch(() => {});
      }
      showToast(
        `Queued ${res.sent.length} note(s) in MCP${res.nudged ? ' + triggered local nudge' : ''} (handoff prompt copied)`,
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  };

  const handleUpdatePart = async (partId: string, patch: Partial<AssemblyPart>) => {
    if (!activeRevision) return;
    try {
      await apiPatch(`/api/revisions/${encodeURIComponent(activeRevision.id)}/parts/${encodeURIComponent(partId)}`, patch);
      showToast(`Updated ${partId}`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  };

  const handleAddCatalogItem = async (catalogId: string) => {
    try {
      const rev = await apiPost('/api/catalog/add', { catalogId });
      setShowCatalogPicker(false);
      showToast(`Added pre-bought component to ${rev.id}`);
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
      showToast(`Sliced ${slice.partIds.join(', ')} (${formatDuration(slice.estimatedTimeSec)}, ${slice.filamentGrams}g)`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      setSliceBusy(false);
    }
  };

  const handleStartPrint = async (sliceId: string) => {
    try {
      const res = await apiPost('/api/printer/print', { sliceId, bedLeveling: true });
      showToast(`Uploaded ${res.remoteFileName} & started print on ${res.telemetry.model}`);
      setRightTab('printer');
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  };

  if (!project || !telemetry) {
    return (
      <div style={{ display: 'grid', placeItems: 'center', height: '100vh', color: 'var(--text-secondary)' }}>
        Connecting to BuilderFlow local daemon…
      </div>
    );
  }

  return (
    <div className="workbench">
      {/* Top Workbench Header */}
      <header className="topbar">
        <div className="topbar-left">
          <div className="brand-mark">
            <span className="brand-badge">BF</span>
            <span>BuilderFlow</span>
          </div>
          <span style={{ color: 'var(--border-strong)' }}>/</span>
          <h1 className="project-title">{project.name}</h1>
          {activeRevision && (
            <span className="chip">
              <GitCommit size={12} /> {activeRevision.id}
            </span>
          )}
          {activeRevision && (
            <span className={`chip ${activeRevision.metrics.fitsBuildVolume ? 'chip-ok' : 'chip-err'}`}>
              {activeRevision.metrics.printablePartCount} Print · {activeRevision.metrics.nonPrintablePartCount} PCB/HW
            </span>
          )}
        </div>

        <div className="topbar-center">
          <span className={`chip ${telemetry.connected ? 'chip-ok' : 'chip-err'}`}>
            <span
              className="status-dot"
              style={{ background: telemetry.connected ? '#22c55e' : '#ef4444' }}
            />
            {telemetry.mode === 'mock' ? 'CC2 SIM (LAN)' : `CC2 LAN (${telemetry.host})`} ·{' '}
            {telemetry.status.toUpperCase()}
          </span>
          <span className="chip">
            N {telemetry.nozzleTempC.toFixed(0)}°C / B {telemetry.bedTempC.toFixed(0)}°C
          </span>
        </div>

        <div className="topbar-right">
          <button
            type="button"
            className={criticalAlertCount > 0 ? 'btn-danger' : unackAlerts.length > 0 ? 'btn-active' : ''}
            onClick={() => setRightTab('alerts')}
            title="Build management alerts"
          >
            <Bell size={13} />
            Alerts {unackAlerts.length > 0 ? `(${unackAlerts.length})` : ''}
          </button>

          <button type="button" onClick={() => setShowMcpModal(true)}>
            <Terminal size={13} /> MCP ({wsConnected ? 'Live' : 'Offline'})
          </button>

          <button
            type="button"
            className="btn-primary"
            disabled={openPins.length === 0}
            onClick={() => void handleSendAllToAgent()}
          >
            <Send size={13} /> Send to Agent ({openPins.length})
          </button>
        </div>
      </header>

      {/* Main 3-Pane Studio */}
      <main className="studio-body">
        {/* LEFT PANE: Multi-Part Assembly BOM, Per-Part Inspector, Revisions & Sculta Code */}
        <aside className="pane pane-left">
          <div className="pane-tabs">
            <button
              type="button"
              className={`pane-tab ${leftTab === 'bom' ? 'active' : ''}`}
              onClick={() => setLeftTab('bom')}
            >
              <Layers size={12} /> Parts ({activeRevision?.parts.length ?? 0})
            </button>
            <button
              type="button"
              className={`pane-tab ${leftTab === 'revisions' ? 'active' : ''}`}
              onClick={() => setLeftTab('revisions')}
            >
              <GitCommit size={12} /> History ({project.revisions.length})
            </button>
            <button
              type="button"
              className={`pane-tab ${leftTab === 'code' ? 'active' : ''}`}
              onClick={() => setLeftTab('code')}
            >
              <Code2 size={12} /> Sculta
            </button>
          </div>

          <div className="pane-scroll">
            {leftTab === 'bom' && activeRevision && (
              <>
                <div className="section-header">
                  <span>Assembly Tree (BOM)</span>
                  <button
                    type="button"
                    style={{ padding: '2px 7px', fontSize: 11 }}
                    onClick={() => setShowCatalogPicker((v) => !v)}
                  >
                    <Plus size={12} /> Add PCB / HW
                  </button>
                </div>

                {showCatalogPicker && (
                  <div className="inspector-box">
                    <div className="section-header">
                      <span>Offline Pre-Bought Hardware Library</span>
                    </div>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 5, maxHeight: 220, overflowY: 'auto' }}>
                      {catalog.map((item) => (
                        <div key={item.id} className="part-row" onClick={() => void handleAddCatalogItem(item.id)}>
                          <div className="part-main">
                            <div className="part-name-line">
                              <span className="part-label">{item.name}</span>
                              <span className={`role-pill role-${item.category}`}>{item.category}</span>
                            </div>
                            <span className="part-sub">
                              {item.dimensionsMm.join('×')} mm · {item.material}
                            </span>
                          </div>
                          <Plus size={13} color="#f59e0b" />
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                <div className="part-list">
                  {activeRevision.parts.map((part) => {
                    const isHidden = Boolean(hiddenParts[part.id]);
                    const isSolo = soloPartId === part.id;
                    return (
                      <div
                        key={part.id}
                        className={`part-row ${selectedPartId === part.id ? 'selected' : ''} ${isHidden ? 'hidden-part' : ''}`}
                        onClick={() => setSelectedPartId(part.id)}
                      >
                        <div className="part-main">
                          <div className="part-name-line">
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
                            title="Solo this part"
                            onClick={() => setSoloPartId(isSolo ? undefined : part.id)}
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

                {/* Per-Part Single-Item Editor */}
                {selectedPart ? (
                  <div className="inspector-box">
                    <div className="section-header">
                      <span>Selected Part · {selectedPart.id}</span>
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
                        <label>Part Role</label>
                        <select
                          value={selectedPart.role}
                          onChange={(e) =>
                            void handleUpdatePart(selectedPart.id, { role: e.target.value as PartRole })
                          }
                        >
                          <option value="printable">3D Printable</option>
                          <option value="pcb">PCB / Electronics</option>
                          <option value="hardware">Pre-Bought Hardware</option>
                          <option value="reference">Reference / Keepout</option>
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
                        <span className="metric-label">Dimensions (mm)</span>
                        <span className="metric-val" style={{ fontSize: 11.5 }}>
                          {selectedPart.bboxMm.size.map((n) => n.toFixed(1)).join(' × ')}
                        </span>
                      </div>
                      <div className="metric-tile">
                        <span className="metric-label">Min Wall / Vol</span>
                        <span className="metric-val" style={{ fontSize: 11.5 }}>
                          {selectedPart.minWallMm ? `${selectedPart.minWallMm}mm` : '—'} · {(selectedPart.volumeMm3 / 1000).toFixed(1)}cm³
                        </span>
                      </div>
                    </div>

                    {selectedPart.notes && (
                      <div style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>{selectedPart.notes}</div>
                    )}

                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                      <button
                        type="button"
                        className="btn-primary"
                        style={{ flex: 1 }}
                        onClick={() => {
                          const text = window.prompt(
                            `Request agent change specifically for "${selectedPart.label}" (${selectedPart.id}):`,
                          );
                          if (text?.trim()) {
                            void handleCreatePin({
                              partId: selectedPart.id,
                              positionMm: selectedPart.centerMm,
                              text: text.trim(),
                              severity: 'change_request',
                              sendToAgent: true,
                            });
                          }
                        }}
                      >
                        <Send size={12} /> Ask Agent to Edit Part
                      </button>
                      {selectedPart.printable && (
                        <button
                          type="button"
                          onClick={() => {
                            setSliceScope('selected_only');
                            setRightTab('slice');
                          }}
                        >
                          Slice Part
                        </button>
                      )}
                    </div>
                  </div>
                ) : (
                  <div className="card-item" style={{ color: 'var(--text-secondary)', fontSize: 12 }}>
                    Select any part in the list or click its 3D label to edit it individually, adjust its role
                    (Printable vs. PCB/Hardware), or send a targeted edit request to your agent.
                  </div>
                )}
              </>
            )}

            {leftTab === 'revisions' && (
              <>
                <div className="section-header">
                  <span>Design Revisions (Git-Backed)</span>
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
                        <span className="mono" style={{ fontWeight: 700 }}>{rev.id}</span>
                        <span className="role-pill role-hardware">{rev.author}</span>
                        {rev.metrics.lintIssues.some((l) => l.severity === 'error') && (
                          <span className="role-pill" style={{ background: 'rgba(239,68,68,0.2)', color: '#fca5a5' }}>
                            ALERT
                          </span>
                        )}
                      </div>
                      <span style={{ fontSize: 12, color: 'var(--text-primary)', marginTop: 2 }}>{rev.summary}</span>
                      <span className="part-sub">
                        {rev.parts.length} parts ({rev.metrics.printablePartCount} printable) ·{' '}
                        {new Date(rev.createdAt).toLocaleTimeString()}
                      </span>
                    </div>
                  </div>
                ))}
              </>
            )}

            {leftTab === 'code' && (
              <>
                <div className="section-header">
                  <span>Sculta-Pipe Source (mm)</span>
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
                  placeholder="Revision summary (e.g. widen USB-C cutout by 1.5mm)"
                  value={codeSummary}
                  onChange={(e) => setCodeSummary(e.target.value)}
                />
                <button
                  type="button"
                  className="btn-primary"
                  disabled={evalBusy}
                  onClick={() => void handleEvaluateCode()}
                >
                  <RefreshCw size={13} /> {evalBusy ? 'Evaluating in Rust WASM…' : 'Evaluate New Revision'}
                </button>
              </>
            )}
          </div>
        </aside>

        {/* CENTER STAGE: Interactive Explodable & Labeled Three.js 3D Viewport */}
        <Viewport3D
          revision={activeRevision}
          selectedPartId={selectedPartId}
          hiddenParts={hiddenParts}
          soloPartId={soloPartId}
          annotations={project.annotations}
          explodeFactor={explodeFactor}
          onExplodeChange={setExplodeFactor}
          onSelectPart={(id) => {
            setSelectedPartId(id);
            if (!id) setSoloPartId(undefined);
          }}
          onCreatePin={handleCreatePin}
        />

        {/* RIGHT PANE: Oversight Reviews, Build Alerts, Centauri 2 Slicer, and LAN-Only Printer Control */}
        <aside className="pane pane-right">
          <div className="pane-tabs">
            <button
              type="button"
              className={`pane-tab ${rightTab === 'review' ? 'active' : ''}`}
              onClick={() => setRightTab('review')}
            >
              <MessageSquare size={12} /> Review ({openPins.length})
            </button>
            <button
              type="button"
              className={`pane-tab ${rightTab === 'alerts' ? 'active' : ''}`}
              onClick={() => setRightTab('alerts')}
            >
              <Bell size={12} /> Alerts ({unackAlerts.length})
            </button>
            <button
              type="button"
              className={`pane-tab ${rightTab === 'slice' ? 'active' : ''}`}
              onClick={() => setRightTab('slice')}
            >
              <Sliders size={12} /> Slice
            </button>
            <button
              type="button"
              className={`pane-tab ${rightTab === 'printer' ? 'active' : ''}`}
              onClick={() => setRightTab('printer')}
            >
              <Printer size={12} /> Printer
            </button>
          </div>

          <div className="pane-scroll">
            {/* TAB 1: REVIEW PINS, COLLISION/CONTACT LINT & MCP ACTIVITY */}
            {rightTab === 'review' && (
              <>
                <div className="section-header">
                  <span>3D Pinned Feedback Queue</span>
                  <button
                    type="button"
                    className="btn-primary"
                    style={{ padding: '3px 8px', fontSize: 11 }}
                    disabled={openPins.length === 0}
                    onClick={() => void handleSendAllToAgent()}
                  >
                    <Send size={11} /> Send All
                  </button>
                </div>

                {project.annotations.length === 0 ? (
                  <div className="card-item" style={{ color: 'var(--text-secondary)', fontSize: 12 }}>
                    No 3D annotations yet. Click <strong>Pin Note</strong> (or Shift+Click any part) in the viewport to
                    pin exact millimeter coordinates and send edit instructions to t3code or Antigravity via MCP.
                  </div>
                ) : (
                  [...project.annotations].reverse().map((pin) => (
                    <div
                      key={pin.id}
                      className="card-item"
                      style={{
                        borderColor:
                          pin.status === 'sent_to_agent'
                            ? 'rgba(245, 158, 11, 0.5)'
                            : pin.status === 'resolved'
                              ? 'rgba(34, 197, 94, 0.35)'
                              : undefined,
                      }}
                    >
                      <div className="card-row">
                        <span className="mono" style={{ fontSize: 11, color: '#fcd34d' }}>
                          {pin.partId ? `${pin.partId} · ` : ''}[{pin.positionMm.join(', ')}] mm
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
                      <div style={{ fontSize: 12.5 }}>{pin.text}</div>
                      {pin.resolutionNote && (
                        <div style={{ fontSize: 11, color: '#86efac' }}>
                          Resolved ({pin.resolvedInRevisionId}): {pin.resolutionNote}
                        </div>
                      )}
                      {pin.status !== 'resolved' && (
                        <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end' }}>
                          {pin.partId && (
                            <button type="button" onClick={() => setSelectedPartId(pin.partId)}>
                              Focus Part
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() =>
                              void apiPost(`/api/annotations/${encodeURIComponent(pin.id)}/resolve`, {
                                resolutionNote: 'Resolved manually in Oversight UI',
                              })
                            }
                          >
                            <Check size={12} /> Resolve
                          </button>
                        </div>
                      )}
                    </div>
                  ))
                )}

                {activeRevision && (
                  <>
                    <div className="section-header" style={{ marginTop: 4 }}>
                      <span>Fitment & Hardware Clearance Checks</span>
                    </div>
                    {activeRevision.metrics.lintIssues.length === 0 ? (
                      <div className="card-item" style={{ borderColor: 'rgba(34,197,94,0.3)' }}>
                        <div className="card-row">
                          <span style={{ display: 'flex', alignItems: 'center', gap: 6, color: '#86efac' }}>
                            <CheckCircle2 size={14} /> Watertight & Zero Hardware Collisions
                          </span>
                        </div>
                      </div>
                    ) : (
                      activeRevision.metrics.lintIssues.map((issue, i) => (
                        <div
                          key={`${issue.code}-${i}`}
                          className="card-item"
                          style={{
                            borderColor:
                              issue.severity === 'error'
                                ? 'rgba(239,68,68,0.5)'
                                : 'rgba(245,158,11,0.4)',
                          }}
                        >
                          <div className="card-row">
                            <strong className="mono" style={{ fontSize: 11, color: issue.severity === 'error' ? '#fca5a5' : '#fcd34d' }}>
                              {issue.code}
                            </strong>
                            {issue.part && <span className="mono" style={{ fontSize: 10.5 }}>{issue.part}</span>}
                          </div>
                          <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{issue.message}</span>
                        </div>
                      ))
                    )}

                    {activeRevision.metrics.contacts.length > 0 && (
                      <div className="card-item">
                        <div className="section-header">
                          <span>Pairwise Assembly Contacts</span>
                        </div>
                        {activeRevision.metrics.contacts.slice(0, 8).map((c, idx) => (
                          <div key={idx} className="card-row mono" style={{ fontSize: 11 }}>
                            <span>{c.a} ↔ {c.b}</span>
                            <span
                              style={{
                                color:
                                  c.kind === 'Intersecting'
                                    ? '#fca5a5'
                                    : c.kind === 'FlushContact'
                                      ? '#86efac'
                                      : '#9aa4b2',
                              }}
                            >
                              {c.kind} ({c.minDistanceMm}mm)
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                  </>
                )}

                <div className="section-header" style={{ marginTop: 4 }}>
                  <span>
                    <Activity size={11} style={{ verticalAlign: 'middle', marginRight: 4 }} />
                    Live MCP & Build Activity
                  </span>
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                  {project.activity.slice(0, 10).map((ev) => (
                    <div key={ev.id} className="card-item" style={{ padding: '6px 8px' }}>
                      <div className="card-row">
                        <span className="mono" style={{ fontSize: 10.5, color: '#f59e0b' }}>
                          {ev.source}:{ev.tool ?? 'event'}
                        </span>
                        <span className="mono" style={{ fontSize: 10, color: 'var(--text-muted)' }}>
                          {new Date(ev.timestamp).toLocaleTimeString()}
                        </span>
                      </div>
                      <span style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>{ev.summary}</span>
                    </div>
                  ))}
                </div>
              </>
            )}

            {/* TAB 2: BUILD MANAGEMENT ALERTS */}
            {rightTab === 'alerts' && (
              <>
                <div className="section-header">
                  <span>Build Management Alerts</span>
                  <button
                    type="button"
                    style={{ padding: '3px 8px', fontSize: 11 }}
                    disabled={unackAlerts.length === 0}
                    onClick={() => void apiPost('/api/alerts/ack-all')}
                  >
                    Acknowledge All
                  </button>
                </div>

                {project.alerts.length === 0 ? (
                  <div className="card-item" style={{ color: 'var(--text-secondary)', fontSize: 12 }}>
                    All clear. BuilderFlow automatically raises alerts for PCB/hardware collisions, thin FDM walls,
                    stale slices, printer faults (filament runout, thermal deviation, spaghetti), low CANVAS spools,
                    and print completions.
                  </div>
                ) : (
                  project.alerts.map((alert) => (
                    <div
                      key={alert.id}
                      className="card-item"
                      style={{
                        opacity: alert.acknowledged ? 0.55 : 1,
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
                          {alert.code} · {new Date(alert.createdAt).toLocaleTimeString()}
                        </span>
                        <div style={{ display: 'flex', gap: 5 }}>
                          {!alert.escalatedToAgent && alert.severity !== 'info' && (
                            <button
                              type="button"
                              className="btn-primary"
                              style={{ padding: '3px 7px', fontSize: 11 }}
                              onClick={async () => {
                                const res = await apiPost(`/api/alerts/${encodeURIComponent(alert.id)}/escalate`);
                                if (res.prompt) navigator.clipboard?.writeText(res.prompt).catch(() => {});
                                showToast('Escalated alert to agent MCP queue');
                              }}
                            >
                              <Send size={11} /> Escalate to Agent
                            </button>
                          )}
                          {!alert.acknowledged && (
                            <button
                              type="button"
                              style={{ padding: '3px 7px', fontSize: 11 }}
                              onClick={() => void apiPost(`/api/alerts/${encodeURIComponent(alert.id)}/ack`)}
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

            {/* TAB 3: ELEGOO CENTAURI 2 SLICER & HUMAN SAFETY GATE */}
            {rightTab === 'slice' && activeRevision && (
              <>
                <div className="section-header">
                  <span>Elegoo Centauri 2 Slicer (Printable Only)</span>
                </div>

                <div className="card-item">
                  <div className="field">
                    <label>Target Scope</label>
                    <select
                      value={sliceScope}
                      onChange={(e) => setSliceScope(e.target.value as 'all_printable' | 'selected_only')}
                    >
                      <option value="all_printable">
                        All Printable Parts ({activeRevision.metrics.printablePartCount}) — excludes{' '}
                        {activeRevision.metrics.nonPrintablePartCount} PCB/HW
                      </option>
                      <option value="selected_only" disabled={!selectedPart?.printable}>
                        Selected Part Only{' '}
                        {selectedPart?.printable
                          ? `(${selectedPart.label})`
                          : '(select a printable part)'}
                      </option>
                    </select>
                  </div>

                  <div className="field">
                    <label>Centauri 2 Process Profile</label>
                    <select value={selectedPresetId} onChange={(e) => setSelectedPresetId(e.target.value)}>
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
                    <Sliders size={13} /> {sliceBusy ? 'Slicing for Centauri 2…' : 'Slice Printable Parts'}
                  </button>
                </div>

                {latestSliceForActive && (
                  <div className="card-item">
                    <div className="card-row">
                      <strong>Latest Slice ({latestSliceForActive.engine})</strong>
                      <span className="mono" style={{ fontSize: 11, color: '#9aa4b2' }}>
                        {latestSliceForActive.id}
                      </span>
                    </div>
                    <div style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
                      Parts: <span className="mono">{latestSliceForActive.partIds.join(', ')}</span>
                    </div>
                    <div className="metric-grid">
                      <div className="metric-tile">
                        <span className="metric-label">Print Time</span>
                        <span className="metric-val">{formatDuration(latestSliceForActive.estimatedTimeSec)}</span>
                      </div>
                      <div className="metric-tile">
                        <span className="metric-label">Filament</span>
                        <span className="metric-val">
                          {latestSliceForActive.filamentGrams}g ({latestSliceForActive.filamentMeters}m)
                        </span>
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
                        padding: '6px 0',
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
                        Build plate is clear & filament loaded (unlocks print)
                      </span>
                    </label>

                    <button
                      type="button"
                      className="btn-primary"
                      disabled={!latestSliceForActive.approvedForPrint}
                      onClick={() => void handleStartPrint(latestSliceForActive.id)}
                    >
                      <Play size={13} /> Upload over LAN & Start Print
                    </button>
                  </div>
                )}
              </>
            )}

            {/* TAB 4: LAN-ONLY ELEGOO CENTAURI 2 TELEMETRY, CAMERA & MOCK SIMULATOR */}
            {rightTab === 'printer' && (
              <>
                <div className="section-header">
                  <span>{telemetry.model}</span>
                  <span className="chip chip-ok">LAN-ONLY</span>
                </div>

                {/* Live Chamber Camera Proxy */}
                <div className="camera-frame">
                  <img
                    src={`/api/printer/camera/snapshot?t=${cameraTick}`}
                    alt="Elegoo Centauri 2 chamber camera"
                  />
                </div>
                <div className="card-row">
                  <button type="button" onClick={() => setCameraTick((t) => t + 1)}>
                    <Camera size={12} /> Refresh Frame
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      void apiPost('/api/printer/control', {
                        action: telemetry.lightOn ? 'light_off' : 'light_on',
                      })
                    }
                  >
                    <Lightbulb size={12} /> LED {telemetry.lightOn ? 'On' : 'Off'}
                  </button>
                </div>

                {/* Print Progress & Thermal Readout */}
                <div className="card-item">
                  <div className="card-row">
                    <strong>{telemetry.activeFile ?? 'Idle — Ready for job'}</strong>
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
                    <div style={{ fontSize: 11.5, color: '#fca5a5', padding: '4px 0' }}>
                      {telemetry.lastError}
                    </div>
                  )}

                  <div className="metric-grid">
                    <div className="metric-tile">
                      <span className="metric-label">Nozzle</span>
                      <span className="metric-val">
                        {telemetry.nozzleTempC.toFixed(1)}° / {telemetry.nozzleTargetC}°
                      </span>
                    </div>
                    <div className="metric-tile">
                      <span className="metric-label">Heated Bed</span>
                      <span className="metric-val">
                        {telemetry.bedTempC.toFixed(1)}° / {telemetry.bedTargetC}°
                      </span>
                    </div>
                    <div className="metric-tile">
                      <span className="metric-label">Chamber</span>
                      <span className="metric-val">{telemetry.chamberTempC.toFixed(1)}°C</span>
                    </div>
                    <div className="metric-tile">
                      <span className="metric-label">Part Fan</span>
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

                {/* CANVAS 4-Slot Filament Display */}
                {telemetry.canvasSlots && (
                  <div className="card-item">
                    <div className="section-header">
                      <span>CANVAS Filament Slots</span>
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

                {/* Virtual Simulator Fault Injection (for testing build management alerts!) */}
                {telemetry.mode === 'mock' && (
                  <div className="card-item">
                    <div className="section-header">
                      <span>Simulator Alert / Fault Injection</span>
                    </div>
                    <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap' }}>
                      <button
                        type="button"
                        onClick={() =>
                          void apiPost('/api/printer/control', {
                            action: 'mock_fault',
                            mockFault: 'filament_runout',
                          })
                        }
                      >
                        Filament Runout
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          void apiPost('/api/printer/control', {
                            action: 'mock_fault',
                            mockFault: 'spaghetti_detected',
                          })
                        }
                      >
                        Spaghetti Alert
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          void apiPost('/api/printer/control', {
                            action: 'mock_fault',
                            mockFault: 'thermal_warning',
                          })
                        }
                      >
                        Thermal Fault
                      </button>
                      <button
                        type="button"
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

                {/* LAN-Only / Tunnel Elegoo CC2 Connection Settings */}
                {printerForm && (
                  <div className="card-item">
                    <div className="section-header">
                      <span>Connection (100% LAN / Private Tunnel)</span>
                    </div>
                    <div className="field">
                      <label>Printer Adapter Mode</label>
                      <select
                        value={printerForm.mode}
                        onChange={(e) =>
                          setPrinterForm({
                            ...printerForm,
                            mode: e.target.value as PrinterConfig['mode'],
                          })
                        }
                      >
                        <option value="mock">Virtual Elegoo Centauri 2 Simulator</option>
                        <option value="cc2-mqtt">Real Elegoo Centauri 2 (LAN-Only MQTT 1883)</option>
                      </select>
                    </div>

                    {printerForm.mode === 'cc2-mqtt' && (
                      <>
                        <div className="field-grid">
                          <div className="field">
                            <label>Printer LAN / Tunnel IP</label>
                            <input
                              type="text"
                              value={printerForm.host}
                              onChange={(e) => setPrinterForm({ ...printerForm, host: e.target.value })}
                            />
                          </div>
                          <div className="field">
                            <label>Access Code (default 123456)</label>
                            <input
                              type="password"
                              value={printerForm.accessCode}
                              onChange={(e) => setPrinterForm({ ...printerForm, accessCode: e.target.value })}
                            />
                          </div>
                        </div>
                        <div className="field-grid">
                          <div className="field">
                            <label>Serial Number (for tunnels)</label>
                            <input
                              type="text"
                              placeholder="Optional on same subnet"
                              value={printerForm.serialNumber ?? ''}
                              onChange={(e) => setPrinterForm({ ...printerForm, serialNumber: e.target.value })}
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
                              <option value="stock">Stock Elegoo (Upload :80)</option>
                              <option value="opencentauri">OpenCentauri (Upload :8080)</option>
                            </select>
                          </div>
                        </div>

                        <button
                          type="button"
                          onClick={async () => {
                            const res = await apiPost('/api/printer/discover');
                            setDiscoveredPrinters(res.discovered || []);
                            showToast(`Found ${(res.discovered || []).length} printer(s) on LAN UDP 52700`);
                          }}
                        >
                          <Cpu size={12} /> Scan Local Subnet (UDP 52700)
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
                              {d.name ?? 'Centauri 2'} · {d.ip} ({d.serialNumber})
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
                )}
              </>
            )}
          </div>
        </aside>
      </main>

      {showMcpModal && (
        <McpModal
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
