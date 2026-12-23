import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Code2,
  Copy,
  Download,
  ExternalLink,
  Focus,
  MessageSquarePlus,
  Send,
  Sliders,
  XCircle,
} from 'lucide-react';
import {
  formatVersion,
  type AnnotationPin,
  type AssemblyPart,
  type BuildAlert,
  type DesignRevision,
  type DfmReport,
  type PartRole,
} from '../types';
import { PcbBoardExplorer } from './PcbBoardExplorer';

export interface ComponentDetailViewProps {
  part: AssemblyPart;
  revision?: DesignRevision;
  dfmReport?: DfmReport;
  annotations: AnnotationPin[];
  alerts: BuildAlert[];
  isIsolated: boolean;
  onBack: () => void;
  onToggleIsolate: (partId: string) => void;
  onSlicePart?: (partId: string) => void;
  onAddNote: (partId: string) => void;
  onUpdatePart: (partId: string, patch: Partial<AssemblyPart>) => void | Promise<void>;
  onResolveAnnotation?: (annotationId: string) => void | Promise<void>;
  onAckAlert?: (alertId: string) => void | Promise<void>;
  onEscalateAlert?: (alertId: string) => void | Promise<void>;
}

const ROLE_LABELS: Record<PartRole, string> = {
  printable: '3D Printed',
  pcb: 'Circuit Board',
  hardware: 'Hardware',
  reference: 'Reference',
};

const ROLE_COLORS: Record<PartRole, string> = {
  printable: '#f59e0b',
  pcb: '#22c55e',
  hardware: '#94a3b8',
  reference: '#38bdf8',
};

function formatAuthor(author: 'human' | 'agent', agentClient?: string): string {
  if (author === 'human') return 'You';
  const raw = (agentClient ?? '').toLowerCase();
  if (raw.includes('antigravity') || raw.includes('agy')) return 'Antigravity';
  if (raw.includes('claude')) return 'Claude';
  if (raw.includes('cursor')) return 'Cursor';
  return 'Agent';
}

function formatAnnotationStatus(status: AnnotationPin['status']): string {
  if (status === 'resolved') return 'Resolved';
  if (status === 'sent_to_agent') return 'Queued';
  return 'Open';
}

function formatVolume(volumeMm3: number): string {
  if (!Number.isFinite(volumeMm3) || volumeMm3 <= 0) return '—';
  if (volumeMm3 >= 1000) return `${(volumeMm3 / 1000).toFixed(1)} cm³`;
  return `${Math.round(volumeMm3)} mm³`;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractPartSnippet(sourceCode: string | undefined, partId: string): string | null {
  if (!sourceCode || !partId) return null;
  const lines = sourceCode.split('\n');
  const escapedId = escapeRegExp(partId);
  const directiveRegex = new RegExp(`^\\s*#\\s*@part\\s+${escapedId}\\b`);
  const assignRegex = new RegExp(`^\\s*${escapedId}\\s*=`);

  const directiveLine = lines.find((line) => directiveRegex.test(line));

  let assignStart = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (assignRegex.test(lines[i])) {
      assignStart = i;
      break;
    }
  }

  const blockLines: string[] = [];
  if (assignStart !== -1) {
    blockLines.push(lines[assignStart]);
    for (let i = assignStart + 1; i < lines.length; i += 1) {
      const line = lines[i];
      if (/^\s*$/.test(line)) break;
      if (/^\s+/.test(line) || /^\s*\|/.test(line) || /^\s*[\)\]\}]/.test(line)) {
        blockLines.push(line);
      } else {
        break;
      }
    }
  }

  const sections: string[] = [];
  if (directiveLine) sections.push(directiveLine.trimEnd());
  if (blockLines.length > 0) sections.push(blockLines.join('\n').trimEnd());

  return sections.length > 0 ? sections.join('\n\n') : null;
}

export const ComponentDetailView: React.FC<ComponentDetailViewProps> = ({
  part,
  revision,
  dfmReport,
  annotations,
  alerts,
  isIsolated,
  onBack,
  onToggleIsolate,
  onSlicePart,
  onAddNote,
  onUpdatePart,
  onResolveAnnotation,
  onAckAlert,
  onEscalateAlert,
}) => {
  const [labelDraft, setLabelDraft] = useState(part.label);
  const [materialDraft, setMaterialDraft] = useState(part.material ?? '');
  const [notesDraft, setNotesDraft] = useState(part.notes ?? '');
  const [explodeDraft, setExplodeDraft] = useState<[string, string, string]>([
    String(part.explodeVectorMm?.[0] ?? 0),
    String(part.explodeVectorMm?.[1] ?? 0),
    String(part.explodeVectorMm?.[2] ?? 0),
  ]);
  const [codeExpanded, setCodeExpanded] = useState(false);
  const [copiedCode, setCopiedCode] = useState(false);

  // Sync local drafts when switching parts or receiving live updates
  useEffect(() => {
    setLabelDraft(part.label);
    setMaterialDraft(part.material ?? '');
    setNotesDraft(part.notes ?? '');
    setExplodeDraft([
      String(part.explodeVectorMm?.[0] ?? 0),
      String(part.explodeVectorMm?.[1] ?? 0),
      String(part.explodeVectorMm?.[2] ?? 0),
    ]);
  }, [
    part.id,
    part.label,
    part.material,
    part.notes,
    part.explodeVectorMm?.[0],
    part.explodeVectorMm?.[1],
    part.explodeVectorMm?.[2],
  ]);

  // Collapse code disclosure when switching to a different component
  useEffect(() => {
    setCodeExpanded(false);
    setCopiedCode(false);
  }, [part.id]);

  // Escape key returns to Assembly (or blurs active input first)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (document.querySelector('.modal-backdrop, .project-popover')) return;
      const active = document.activeElement as HTMLElement | null;
      const tag = (active?.tagName ?? '').toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select') {
        active?.blur();
        e.stopPropagation();
        return;
      }
      e.stopPropagation();
      onBack();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [onBack]);

  const scopedAnnotations = useMemo(
    () =>
      [...annotations]
        .filter((a) => a.partId === part.id)
        .reverse(),
    [annotations, part.id],
  );

  const scopedAlerts = useMemo(
    () => alerts.filter((a) => a.partId === part.id),
    [alerts, part.id],
  );

  const scopedDfm = useMemo(() => {
    const isFresh = Boolean(dfmReport && (!revision || dfmReport.revisionId === revision.id));
    const checks = (dfmReport?.checks ?? []).filter((c) => c.partId === part.id);
    const clearances = (dfmReport?.hardwareClearances ?? []).filter(
      (c) => c.printablePart === part.id || c.hardwarePart === part.id,
    );
    const lintIssues = (revision?.metrics.lintIssues ?? []).filter((l) => l.part === part.id);

    const errorCount =
      checks.filter((c) => !c.pass && c.severity === 'error').length +
      clearances.filter((c) => !c.pass).length +
      lintIssues.filter((l) => l.severity === 'error').length +
      (part.watertight ? 0 : 1);

    const warnCount =
      checks.filter((c) => !c.pass && c.severity === 'warning').length +
      lintIssues.filter((l) => l.severity === 'warning').length;

    let statusTone: 'pass' | 'warn' | 'fail' | 'neutral' = 'neutral';
    let statusText = 'Not checked';

    if (errorCount > 0) {
      statusTone = 'fail';
      statusText = `${errorCount} ${errorCount === 1 ? 'issue' : 'issues'}`;
    } else if (warnCount > 0) {
      statusTone = 'warn';
      statusText = `${warnCount} ${warnCount === 1 ? 'warning' : 'warnings'}`;
    } else if (isFresh || checks.length > 0 || clearances.length > 0) {
      statusTone = 'pass';
      statusText = 'Pass';
    } else if (part.watertight) {
      statusTone = 'pass';
      statusText = 'Watertight';
    }

    return { checks, clearances, lintIssues, statusTone, statusText };
  }, [dfmReport, revision, part.id, part.watertight]);

  const codeSnippet = useMemo(
    () => extractPartSnippet(revision?.sourceCode, part.id),
    [revision?.sourceCode, part.id],
  );

  const commitLabel = () => {
    const trimmed = labelDraft.trim();
    if (!trimmed) {
      setLabelDraft(part.label);
      return;
    }
    if (trimmed !== part.label) {
      void onUpdatePart(part.id, { label: trimmed });
    }
  };

  const commitMaterial = () => {
    const trimmed = materialDraft.trim();
    if (trimmed !== (part.material ?? '')) {
      void onUpdatePart(part.id, { material: trimmed || undefined });
    }
  };

  const commitNotes = () => {
    const trimmed = notesDraft.trim();
    if (trimmed !== (part.notes ?? '')) {
      void onUpdatePart(part.id, { notes: trimmed || undefined });
    }
  };

  const commitExplode = () => {
    const parsed: [number, number, number] = [
      Number.isFinite(Number(explodeDraft[0])) ? Number(explodeDraft[0]) : 0,
      Number.isFinite(Number(explodeDraft[1])) ? Number(explodeDraft[1]) : 0,
      Number.isFinite(Number(explodeDraft[2])) ? Number(explodeDraft[2]) : 0,
    ];
    const current = part.explodeVectorMm ?? [0, 0, 0];
    if (parsed[0] !== current[0] || parsed[1] !== current[1] || parsed[2] !== current[2]) {
      void onUpdatePart(part.id, { explodeVectorMm: parsed });
    }
  };

  const handleCopyCode = () => {
    if (!codeSnippet) return;
    navigator.clipboard?.writeText(codeSnippet).catch(() => {});
    setCopiedCode(true);
    window.setTimeout(() => setCopiedCode(false), 1800);
  };

  const [sizeX, sizeY, sizeZ] = part.bboxMm.size;
  const partColor = part.colorHex || ROLE_COLORS[part.role];
  const hasDfmDetails =
    scopedDfm.checks.some((c) => !c.pass) ||
    scopedDfm.clearances.length > 0 ||
    scopedDfm.lintIssues.length > 0;
  const partSearchQuery = part.label.trim();
  const amazonPartUrl = `https://www.amazon.com/s?k=${encodeURIComponent(partSearchQuery)}`;
  const lcscPartUrl = `https://www.lcsc.com/search?q=${encodeURIComponent(partSearchQuery)}`;

  return (
    <div className="cd-panel" role="region" aria-label={`Component details: ${part.label}`}>
      {/* Header: Breadcrumb, Title + Role Pill, Concise Actions */}
      <div className="cd-header">
        <div className="cd-breadcrumb-row">
          <button
            type="button"
            className="cd-back-btn"
            onClick={onBack}
            title="Back to Assembly (Esc)"
          >
            <ArrowLeft size={14} />
            <span>Back</span>
          </button>
          <div className="cd-breadcrumb" aria-label="Breadcrumb">
            <span className="cd-breadcrumb-root" onClick={onBack}>
              Assembly
            </span>
            <span className="cd-breadcrumb-sep">/</span>
            <span className="cd-breadcrumb-current">{part.label}</span>
          </div>
          {revision && (
            <span className="cd-version-pill" title={`Hardware version ${formatVersion(revision)}`}>
              {formatVersion(revision)}
            </span>
          )}
        </div>

        <div className="cd-title-row">
          <span className="cd-part-dot" style={{ background: partColor }} />
          <h2 className="cd-title">{part.label}</h2>
          <span className={`cd-role-pill cd-role-${part.role}`}>
            {ROLE_LABELS[part.role]}
          </span>
        </div>

        <div className="cd-actions">
          <button
            type="button"
            className={`cd-action-btn ${isIsolated ? 'cd-action-active' : ''}`}
            onClick={() => onToggleIsolate(part.id)}
          >
            <Focus size={13} />
            <span>{isIsolated ? 'Show All' : 'Isolate in 3D'}</span>
          </button>

          {part.role === 'printable' && onSlicePart && (
            <button
              type="button"
              className="cd-action-btn cd-action-primary"
              onClick={() => onSlicePart(part.id)}
            >
              <Sliders size={13} />
              <span>Slice Part</span>
            </button>
          )}

          <button
            type="button"
            className="cd-action-btn"
            onClick={() => onAddNote(part.id)}
          >
            <MessageSquarePlus size={13} />
            <span>Add Note</span>
          </button>
        </div>
      </div>

      {/* Scrollable Body */}
      <div className="cd-body">
        {part.role === 'printable' && revision?.id && (
          <section className="cd-section cd-export-section" aria-label="Export files">
            <div className="cd-section-header">
              <span>Export Files</span>
            </div>
            <div className="cd-export-grid cd-export-grid-3">
              <a
                className="cd-export-btn"
                href={`/api/revisions/${encodeURIComponent(revision.id)}/artifacts/stl?part=${encodeURIComponent(part.id)}`}
                download={`${part.id}.stl`}
              >
                <Download size={12} />
                <span>STL</span>
              </a>
              <a
                className="cd-export-btn"
                href={`/api/revisions/${encodeURIComponent(revision.id)}/artifacts/3mf?part=${encodeURIComponent(part.id)}`}
                download={`${part.id}.3mf`}
              >
                <Download size={12} />
                <span>3MF</span>
              </a>
              <a
                className="cd-export-btn"
                href={`/api/revisions/${encodeURIComponent(revision.id)}/artifacts/step`}
                download={`${formatVersion(revision).toLowerCase()}-assembly.step`}
              >
                <Download size={12} />
                <span>STEP</span>
              </a>
            </div>
          </section>
        )}

        {part.role === 'pcb' && !part.id.toLowerCase().includes('oled') && (
          <section className="cd-section cd-export-section" aria-label="Export fab files">
            <div className="cd-section-header">
              <span>Export Fab Files</span>
            </div>
            <div className="cd-export-grid cd-export-grid-2">
              <a
                className="cd-export-btn"
                href="/fab/pcb/gerbers.zip"
                download="gerbers.zip"
              >
                <Download size={12} />
                <span>Gerbers (.zip)</span>
              </a>
              <a
                className="cd-export-btn"
                href="/fab/pcb/bom.csv"
                download="bom.csv"
              >
                <Download size={12} />
                <span>BOM (.csv)</span>
              </a>
              <a
                className="cd-export-btn"
                href="/fab/pcb/cpl.csv"
                download="cpl.csv"
              >
                <Download size={12} />
                <span>Pick &amp; Place (.csv)</span>
              </a>
              <a
                className="cd-export-btn"
                href="/fab/pcb/esp32s3_oled_carrier.kicad_pcb"
                download="esp32s3_oled_carrier.kicad_pcb"
              >
                <Download size={12} />
                <span>KiCad (.kicad_pcb)</span>
              </a>
            </div>
          </section>
        )}

        {(part.role === 'hardware' || part.role === 'pcb') && (
          <div className="cd-buy-bar" aria-label="Buy part">
            <span className="cd-buy-label">Buy Part</span>
            <div className="cd-buy-links">
              <a
                className="cd-buy-pill cd-buy-pill-primary"
                href={amazonPartUrl}
                target="_blank"
                rel="noopener noreferrer"
              >
                <span>Amazon</span>
                <ExternalLink size={10} />
              </a>
              <a
                className="cd-buy-pill"
                href={lcscPartUrl}
                target="_blank"
                rel="noopener noreferrer"
              >
                <span>LCSC</span>
                <ExternalLink size={10} />
              </a>
            </div>
          </div>
        )}

        {part.role === 'pcb' && !part.id.toLowerCase().includes('oled') && (
          <section className="cd-section">
            <div className="cd-section-header">
              <span>Board &amp; Copper Explorer</span>
            </div>
            <PcbBoardExplorer boardTitle={part.label} />
          </section>
        )}

        {/* Physical Specs Grid */}
        <section className="cd-section">
          <div className="cd-section-header">
            <span>Specifications</span>
          </div>

          <div className="cd-metrics">
            <div className="cd-metric">
              <span className="cd-metric-label">Dimensions</span>
              <span className="cd-metric-value">
                {sizeX.toFixed(1)} × {sizeY.toFixed(1)} × {sizeZ.toFixed(1)} mm
              </span>
            </div>

            <div className="cd-metric">
              <span className="cd-metric-label">Volume</span>
              <span className="cd-metric-value">{formatVolume(part.volumeMm3)}</span>
              {part.minWallMm !== undefined && (
                <span className="cd-metric-sub">Min wall {part.minWallMm.toFixed(1)} mm</span>
              )}
            </div>

            <div className="cd-metric">
              <span className="cd-metric-label">Material</span>
              <span className="cd-metric-value">{part.material || 'Unassigned'}</span>
            </div>

            <div className="cd-metric">
              <span className="cd-metric-label">DFM & Clearance</span>
              <span className={`cd-metric-value cd-status-${scopedDfm.statusTone}`}>
                {scopedDfm.statusText}
              </span>
            </div>
          </div>

          {hasDfmDetails && (
            <div className="cd-dfm-list">
              {scopedDfm.checks
                .filter((c) => !c.pass)
                .map((chk) => (
                  <div
                    key={chk.id}
                    className={`cd-dfm-item ${chk.severity === 'error' ? 'cd-dfm-fail' : 'cd-dfm-warn'}`}
                  >
                    {chk.severity === 'error' ? (
                      <XCircle size={13} />
                    ) : (
                      <AlertTriangle size={13} />
                    )}
                    <span>
                      <strong>{chk.name}</strong> — {chk.message}
                    </span>
                  </div>
                ))}

              {scopedDfm.clearances.map((clr, idx) => {
                const other = clr.printablePart === part.id ? clr.hardwarePart : clr.printablePart;
                const otherLabel = revision?.parts.find((p) => p.id === other)?.label ?? other;
                return (
                  <div
                    key={`${clr.printablePart}-${clr.hardwarePart}-${idx}`}
                    className={`cd-dfm-item ${clr.pass ? 'cd-dfm-pass' : 'cd-dfm-fail'}`}
                  >
                    {clr.pass ? <CheckCircle2 size={13} /> : <XCircle size={13} />}
                    <span>
                      Clearance to <strong>{otherLabel}</strong>: {clr.clearanceMm.toFixed(2)} mm
                    </span>
                  </div>
                );
              })}

              {scopedDfm.lintIssues.map((issue, idx) => (
                <div
                  key={`${issue.code}-${idx}`}
                  className={`cd-dfm-item ${issue.severity === 'error' ? 'cd-dfm-fail' : 'cd-dfm-warn'}`}
                >
                  {issue.severity === 'error' ? (
                    <XCircle size={13} />
                  ) : (
                    <AlertTriangle size={13} />
                  )}
                  <span>{issue.message}</span>
                </div>
              ))}
            </div>
          )}
        </section>

        {/* Editable Properties */}
        <section className="cd-section">
          <div className="cd-section-header">
            <span>Properties</span>
          </div>

          <div className="cd-form">
            <div className="cd-field">
              <label className="cd-field-label" htmlFor={`cd-label-${part.id}`}>
                Name
              </label>
              <input
                id={`cd-label-${part.id}`}
                type="text"
                className="cd-input"
                value={labelDraft}
                onChange={(e) => setLabelDraft(e.target.value)}
                onBlur={commitLabel}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.currentTarget.blur();
                  }
                }}
              />
            </div>

            <div className="cd-field-row">
              <div className="cd-field">
                <label className="cd-field-label" htmlFor={`cd-role-${part.id}`}>
                  Role
                </label>
                <select
                  id={`cd-role-${part.id}`}
                  className="cd-select"
                  value={part.role}
                  onChange={(e) => {
                    const nextRole = e.target.value as PartRole;
                    void onUpdatePart(part.id, {
                      role: nextRole,
                      printable: nextRole === 'printable',
                    });
                  }}
                >
                  <option value="printable">3D Printed</option>
                  <option value="pcb">Circuit Board</option>
                  <option value="hardware">Hardware</option>
                  <option value="reference">Reference</option>
                </select>
              </div>

              <div className="cd-field">
                <label className="cd-field-label" htmlFor={`cd-material-${part.id}`}>
                  Material
                </label>
                <input
                  id={`cd-material-${part.id}`}
                  type="text"
                  className="cd-input"
                  placeholder="e.g. PLA Matte"
                  value={materialDraft}
                  onChange={(e) => setMaterialDraft(e.target.value)}
                  onBlur={commitMaterial}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.currentTarget.blur();
                    }
                  }}
                />
              </div>
            </div>

            <div className="cd-field">
              <label className="cd-field-label" htmlFor={`cd-notes-${part.id}`}>
                Notes
              </label>
              <textarea
                id={`cd-notes-${part.id}`}
                className="cd-textarea"
                rows={2}
                placeholder="Fitment or sourcing notes"
                value={notesDraft}
                onChange={(e) => setNotesDraft(e.target.value)}
                onBlur={commitNotes}
              />
            </div>

            <div className="cd-field">
              <span className="cd-field-label">Explode Offset (mm)</span>
              <div className="cd-explode-grid">
                {(['X', 'Y', 'Z'] as const).map((axis, idx) => (
                  <label key={axis} className="cd-explode-axis">
                    <span className="cd-explode-prefix">{axis}</span>
                    <input
                      type="number"
                      step="1"
                      className="cd-input"
                      aria-label={`Explode ${axis} in millimeters`}
                      value={explodeDraft[idx]}
                      onChange={(e) => {
                        const next: [string, string, string] = [...explodeDraft] as [
                          string,
                          string,
                          string,
                        ];
                        next[idx] = e.target.value;
                        setExplodeDraft(next);
                      }}
                      onBlur={commitExplode}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.currentTarget.blur();
                        }
                      }}
                    />
                  </label>
                ))}
              </div>
            </div>
          </div>
        </section>

        {/* Scoped Review Notes */}
        <section className="cd-section">
          <div className="cd-section-header">
            <span>Review Notes</span>
            {scopedAnnotations.length > 0 && (
              <span className="cd-section-count">{scopedAnnotations.length}</span>
            )}
          </div>

          {scopedAnnotations.length === 0 ? (
            <div className="cd-empty">No notes on this component.</div>
          ) : (
            <div className="cd-list">
              {scopedAnnotations.map((pin) => (
                <div
                  key={pin.id}
                  className={`cd-note-card ${
                    pin.status === 'resolved'
                      ? 'cd-note-resolved'
                      : pin.status === 'sent_to_agent'
                        ? 'cd-note-queued'
                        : ''
                  }`}
                >
                  <div className="cd-note-meta">
                    <span className="cd-author-label">
                      {formatAuthor(pin.author, revision?.agentClient)}
                    </span>
                    <span
                      className={`cd-status-pill ${
                        pin.status === 'resolved'
                          ? 'cd-status-resolved'
                          : pin.status === 'sent_to_agent'
                            ? 'cd-status-queued'
                            : 'cd-status-open'
                      }`}
                    >
                      {formatAnnotationStatus(pin.status)}
                    </span>
                  </div>

                  <div className="cd-note-text">{pin.text}</div>

                  {pin.resolutionNote && (
                    <div className="cd-note-resolution">{pin.resolutionNote}</div>
                  )}

                  {pin.status !== 'resolved' && onResolveAnnotation && (
                    <div className="cd-card-actions">
                      <button
                        type="button"
                        className="cd-mini-btn"
                        onClick={() => void onResolveAnnotation(pin.id)}
                      >
                        <Check size={11} />
                        <span>Resolve</span>
                      </button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </section>

        {/* Scoped Alerts */}
        <section className="cd-section">
          <div className="cd-section-header">
            <span>Alerts</span>
            {scopedAlerts.length > 0 && (
              <span className="cd-section-count">{scopedAlerts.length}</span>
            )}
          </div>

          {scopedAlerts.length === 0 ? (
            <div className="cd-empty">No active alerts.</div>
          ) : (
            <div className="cd-list">
              {scopedAlerts.map((alert) => (
                <div
                  key={alert.id}
                  className={`cd-alert-card cd-alert-${alert.severity} ${
                    alert.acknowledged ? 'cd-alert-ack' : ''
                  }`}
                >
                  <div className="cd-alert-head">
                    <span className="cd-alert-title">
                      <AlertTriangle size={13} />
                      <span>{alert.title}</span>
                    </span>
                  </div>
                  <div className="cd-alert-msg">{alert.message}</div>
                  {(!alert.acknowledged || (!alert.escalatedToAgent && alert.severity !== 'info')) && (
                    <div className="cd-card-actions">
                      {!alert.escalatedToAgent &&
                        alert.severity !== 'info' &&
                        onEscalateAlert && (
                          <button
                            type="button"
                            className="cd-mini-btn"
                            onClick={() => void onEscalateAlert(alert.id)}
                          >
                            <Send size={10} />
                            <span>Send to Agent</span>
                          </button>
                        )}
                      {!alert.acknowledged && onAckAlert && (
                        <button
                          type="button"
                          className="cd-mini-btn"
                          onClick={() => void onAckAlert(alert.id)}
                        >
                          <Check size={11} />
                          <span>Dismiss</span>
                        </button>
                      )}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </section>

        {/* Collapsible Source Code Disclosure (Collapsed by default) */}
        {codeSnippet && (
          <section className="cd-section">
            <div className="cd-code-disclosure">
              <button
                type="button"
                className="cd-code-toggle"
                aria-expanded={codeExpanded}
                onClick={() => setCodeExpanded((v) => !v)}
              >
                {codeExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                <Code2 size={13} />
                <span>Source Code</span>
              </button>

              {codeExpanded && (
                <div className="cd-code-body">
                  <button
                    type="button"
                    className="cd-code-copy"
                    onClick={handleCopyCode}
                    title="Copy snippet"
                  >
                    {copiedCode ? <Check size={12} /> : <Copy size={12} />}
                    <span>{copiedCode ? 'Copied' : 'Copy'}</span>
                  </button>
                  <pre className="cd-code-pre">
                    <code>{codeSnippet}</code>
                  </pre>
                </div>
              )}
            </div>
          </section>
        )}
      </div>
    </div>
  );
};
