import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  RefreshCw,
  ShoppingCart,
  XCircle,
} from 'lucide-react';
import { formatVersion } from '../types';

export interface ReadinessGate {
  id: string;
  label: string;
  pass: boolean;
  status?: 'pass' | 'warn' | 'fail';
  detail: string;
  metrics?: string[];
}

export interface ReadinessReport {
  verdict: 'GO' | 'NO-GO';
  revisionId: string;
  version?: string;
  passedCount: number;
  totalCount: number;
  summary: string;
  gates: ReadinessGate[];
  exports?: {
    gerbers?: string;
    bom?: string;
    cpl?: string;
    kicad?: string;
    baseStl?: string;
    lidStl?: string;
    printable3mf?: string;
    assemblyStep?: string;
  };
}

interface ReadinessBadgeProps {
  activeRevisionId?: string;
  activeVersion?: string;
  onOpenShop?: () => void;
}

interface ExportAction {
  key: keyof NonNullable<ReadinessReport['exports']>;
  label: string;
  fallbackFilename: string;
}

const EXPORT_ACTIONS: ExportAction[] = [
  { key: 'gerbers', label: 'Gerbers', fallbackFilename: 'gerbers.zip' },
  { key: 'bom', label: 'BOM', fallbackFilename: 'bom.csv' },
  { key: 'cpl', label: 'Pick & Place', fallbackFilename: 'cpl.csv' },
  { key: 'baseStl', label: 'Base STL', fallbackFilename: 'base.stl' },
  { key: 'lidStl', label: 'Lid STL', fallbackFilename: 'lid.stl' },
  { key: 'printable3mf', label: '3MF', fallbackFilename: 'printable.3mf' },
];

function filenameFromUrl(url: string, fallback: string): string {
  try {
    const clean = url.split('?')[0].split('#')[0];
    const segment = clean.split('/').pop();
    if (segment && segment.includes('.')) return segment;
  } catch {
    // use fallback
  }
  return fallback;
}

export const ReadinessBadge: React.FC<ReadinessBadgeProps> = ({
  activeRevisionId,
  activeVersion,
  onOpenShop,
}) => {
  const [open, setOpen] = useState(false);
  const [report, setReport] = useState<ReadinessReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const fetchReadiness = useCallback(async (refresh = false) => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setLoading(true);
    setError(null);
    try {
      const res = await fetch(refresh ? '/api/readiness?refresh=1' : '/api/readiness', {
        cache: 'no-store',
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(`Status ${res.status}`);
      }
      const data = (await res.json()) as ReadinessReport;
      if (!controller.signal.aborted) {
        setReport(data);
      }
    } catch (err) {
      if ((err as Error)?.name === 'AbortError') return;
      if (!controller.signal.aborted) {
        setError(err instanceof Error ? err.message : 'Unavailable');
      }
    } finally {
      if (!controller.signal.aborted) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    void fetchReadiness();
    return () => {
      abortRef.current?.abort();
    };
  }, [activeRevisionId, fetchReadiness]);

  useEffect(() => {
    if (!open) return;

    const onPointerDown = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setOpen(false);
      }
    };

    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open]);

  const isGo = report?.verdict === 'GO';
  const hasWarnOnly =
    Boolean(report) &&
    isGo &&
    Boolean(report?.gates?.some((g) => g.status === 'warn'));
  const passedCount = report?.passedCount ?? 0;
  const totalCount = report?.totalCount ?? 5;
  const displayVersion = formatVersion({
    version: report?.version ?? activeVersion,
    id: report?.revisionId ?? activeRevisionId,
  });

  const pillStateClass = !report
    ? error
      ? 'readiness-nogo'
      : 'readiness-loading'
    : !isGo
      ? 'readiness-nogo'
      : hasWarnOnly
        ? 'readiness-warn'
        : 'readiness-go';

  const pillLabel = !report
    ? error
      ? 'NO-GO · —'
      : 'Checking…'
    : `${report.verdict} · ${passedCount}/${totalCount}`;

  const availableExports = report?.exports
    ? EXPORT_ACTIONS.filter((item) => Boolean(report.exports?.[item.key]))
    : [];

  return (
    <div className="readiness-wrap" ref={containerRef}>
      <button
        type="button"
        className={`readiness-pill ${pillStateClass} ${open ? 'is-open' : ''}`}
        aria-expanded={open}
        aria-haspopup="dialog"
        title={
          report
            ? `${report.verdict === 'GO' ? 'Ready to Build' : 'Needs Attention'} · ${passedCount}/${totalCount} gates passed`
            : error
              ? `Readiness check failed: ${error}`
              : 'Checking build readiness'
        }
        onClick={() => setOpen((v) => !v)}
      >
        <span className="readiness-dot" aria-hidden="true" />
        <span className="readiness-pill-text">{pillLabel}</span>
      </button>

      {open && (
        <div
          className="readiness-popover"
          role="dialog"
          aria-label="Build readiness"
        >
          <div className="readiness-header">
            <div className="readiness-header-main">
              <div className="readiness-title-row">
                <span
                  className={`readiness-status-mark ${
                    !report
                      ? error
                        ? 'is-nogo'
                        : 'is-neutral'
                      : !isGo
                        ? 'is-nogo'
                        : hasWarnOnly
                          ? 'is-warn'
                          : 'is-go'
                  }`}
                  aria-hidden="true"
                />
                <span className="readiness-title">
                  {!report
                    ? error
                      ? 'Needs Attention'
                      : 'Checking Readiness'
                    : isGo
                      ? 'Ready to Build'
                      : 'Needs Attention'}
                </span>
                {displayVersion !== 'V—' && (
                  <span className="readiness-version-tag">{displayVersion}</span>
                )}
                {report && (
                  <span
                    className={`readiness-verdict-chip ${
                      !isGo ? 'is-nogo' : hasWarnOnly ? 'is-warn' : 'is-go'
                    }`}
                  >
                    {report.verdict} · {passedCount}/{totalCount}
                  </span>
                )}
              </div>
              <p className="readiness-summary">
                {report
                  ? report.summary
                  : error
                    ? `Could not load readiness report (${error}).`
                    : 'Running formal, printability, PCB, and fab checks…'}
              </p>
            </div>

            <button
              type="button"
              className="readiness-recheck-btn"
              onClick={() => void fetchReadiness(true)}
              disabled={loading}
              title="Re-run live Lean 4 & DFM readiness checks"
            >
              <RefreshCw size={11} className={loading ? 'readiness-spin' : ''} />
              <span>{loading ? 'Checking…' : 'Re-check'}</span>
            </button>
          </div>

          {report?.gates && report.gates.length > 0 && (
            <div className="readiness-gates" role="list">
              {report.gates.map((gate) => {
                const status: 'pass' | 'warn' | 'fail' =
                  gate.status ?? (gate.pass ? 'pass' : 'fail');
                const isShopGate = gate.id === 'shopping_verified';
                return (
                  <div
                    key={gate.id}
                    className={`readiness-gate is-${status}`}
                    role="listitem"
                  >
                    <span className="readiness-gate-icon" aria-hidden="true">
                      {status === 'pass' ? (
                        <CheckCircle2 size={14} />
                      ) : status === 'warn' ? (
                        <AlertTriangle size={14} />
                      ) : (
                        <XCircle size={14} />
                      )}
                    </span>
                    <div className="readiness-gate-body">
                      <div className="readiness-gate-label-row">
                        <span className="readiness-gate-label">{gate.label}</span>
                        {isShopGate && onOpenShop && (
                          <button
                            type="button"
                            className="readiness-shop-btn"
                            onClick={() => {
                              setOpen(false);
                              onOpenShop();
                            }}
                          >
                            <ShoppingCart size={10} />
                            <span>Open Shop</span>
                          </button>
                        )}
                      </div>
                      <div className="readiness-gate-detail">{gate.detail}</div>
                      {gate.metrics && gate.metrics.length > 0 && (
                        <div className="readiness-gate-metrics">
                          {gate.metrics.map((metric, idx) => (
                            <span key={`${gate.id}-m-${idx}`} className="readiness-metric-tag">
                              {metric}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {availableExports.length > 0 && report?.exports && (
            <div className="readiness-downloads">
              <div className="readiness-downloads-label">Downloads</div>
              <div className="readiness-downloads-grid">
                {availableExports.map((item) => {
                  const href = report.exports![item.key]!;
                  return (
                    <a
                      key={item.key}
                      className="readiness-dl-btn"
                      href={href}
                      download={filenameFromUrl(href, item.fallbackFilename)}
                    >
                      <Download size={11} />
                      <span>{item.label}</span>
                    </a>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
