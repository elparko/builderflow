import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ClipboardPaste,
  ExternalLink,
  RefreshCw,
  ShoppingCart,
  Trash2,
} from 'lucide-react';
import type { ShoppingItem, ShoppingListResponse, ShoppingSummary } from '../types';

type ShopFilter = 'all' | 'hardware' | 'pcb_bom' | 'missing' | 'issues';

interface ShoppingListPanelProps {
  onToast?: (msg: string) => void;
}

const EMPTY_SUMMARY: ShoppingSummary = {
  total: 0,
  verified: 0,
  mismatch: 0,
  unverified: 0,
  missing: 0,
};

function getStatusBadge(item: ShoppingItem): { label: string; tone: 'verified' | 'check' | 'missing' } {
  if (!item.link) return { label: 'Missing', tone: 'missing' };
  if (item.link.status === 'verified') return { label: 'Verified', tone: 'verified' };
  return { label: 'Check', tone: 'check' };
}

export const ShoppingListPanel: React.FC<ShoppingListPanelProps> = ({ onToast }) => {
  const [items, setItems] = useState<ShoppingItem[]>([]);
  const [summary, setSummary] = useState<ShoppingSummary>(EMPTY_SUMMARY);
  const [pcbBomCount, setPcbBomCount] = useState<number>(0);
  const [includePcbBom, setIncludePcbBom] = useState<boolean>(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<ShopFilter>('all');

  const [showBulk, setShowBulk] = useState(false);
  const [bulkText, setBulkText] = useState('');
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkResult, setBulkResult] = useState<string | null>(null);

  const [verifyAllBusy, setVerifyAllBusy] = useState(false);
  const [savingKey, setSavingKey] = useState<string | null>(null);
  const [draftUrls, setDraftUrls] = useState<Record<string, string>>({});

  const applyResponse = useCallback((data: ShoppingListResponse) => {
    setItems(data.items);
    setSummary(data.summary);
    if (typeof data.pcbBomCount === 'number') {
      setPcbBomCount(data.pcbBomCount);
    }
    setDraftUrls(() => {
      const next: Record<string, string> = {};
      for (const it of data.items) {
        next[it.partKey] = it.link?.url ?? '';
      }
      return next;
    });
  }, []);

  const loadList = useCallback(
    async (withPcbBom: boolean) => {
      setLoading(true);
      setError(null);
      try {
        const endpoint = withPcbBom ? '/api/shopping?includePcbBom=1' : '/api/shopping';
        const res = await fetch(endpoint);
        const data = (await res.json()) as ShoppingListResponse & { error?: string };
        if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
        applyResponse(data);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Failed to load shopping list');
      } finally {
        setLoading(false);
      }
    },
    [applyResponse],
  );

  useEffect(() => {
    void loadList(includePcbBom);
  }, [includePcbBom, loadList]);

  const handleTogglePcbBom = useCallback(() => {
    setIncludePcbBom((prev) => {
      const next = !prev;
      if (!next) {
        setFilter((current) => (current === 'pcb_bom' ? 'all' : current));
      }
      return next;
    });
  }, []);

  const handleSaveLink = useCallback(
    async (partKey: string, rawUrl: string) => {
      const trimmed = rawUrl.trim();
      const currentSaved = items.find((i) => i.partKey === partKey)?.link?.url ?? '';
      if (trimmed === currentSaved) return;

      setSavingKey(partKey);
      setError(null);
      try {
        const res = await fetch('/api/shopping/links', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ partKey, url: trimmed, includePcbBom }),
        });
        const data = (await res.json()) as ShoppingListResponse & { error?: string };
        if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
        applyResponse(data);
        if (!trimmed) {
          onToast?.('Cleared link');
        } else {
          const updated = data.items.find((i) => i.partKey === partKey);
          if (updated?.link?.status === 'verified') onToast?.('Link verified');
          else if (updated?.link?.status === 'mismatch') onToast?.('Spec mismatch detected');
          else onToast?.('Link saved');
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Failed to save link');
      } finally {
        setSavingKey(null);
      }
    },
    [applyResponse, includePcbBom, items, onToast],
  );

  const handleBulkMatch = useCallback(async () => {
    if (!bulkText.trim()) return;
    setBulkBusy(true);
    setError(null);
    setBulkResult(null);
    try {
      const res = await fetch('/api/shopping/links', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ bulkText, includePcbBom }),
      });
      const data = (await res.json()) as ShoppingListResponse & { error?: string };
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      applyResponse(data);
      const imp = data.imported;
      if (imp) {
        const msg =
          imp.unmatched > 0
            ? `Matched ${imp.matched}/${imp.totalUrls} · ${imp.unmatched} unmatched`
            : `Matched ${imp.matched}/${imp.totalUrls} links`;
        setBulkResult(msg);
        onToast?.(msg);
        if (imp.matched > 0 && imp.unmatched === 0) {
          setBulkText('');
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Bulk match failed');
    } finally {
      setBulkBusy(false);
    }
  }, [applyResponse, bulkText, includePcbBom, onToast]);

  const handleVerifyAll = useCallback(async () => {
    setVerifyAllBusy(true);
    setError(null);
    try {
      const res = await fetch('/api/shopping/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ includePcbBom }),
      });
      const data = (await res.json()) as ShoppingListResponse & { error?: string };
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      applyResponse(data);
      onToast?.(`Verified ${data.summary.verified} of ${data.summary.total - data.summary.missing} links`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Verification failed');
    } finally {
      setVerifyAllBusy(false);
    }
  }, [applyResponse, includePcbBom, onToast]);

  const counts = useMemo(() => {
    let hardware = 0;
    let pcbBom = 0;
    let issues = 0;
    for (const it of items) {
      if (it.category === 'hardware') hardware += 1;
      else pcbBom += 1;
      if (it.link && (it.link.status === 'mismatch' || it.link.status === 'unverified')) {
        issues += 1;
      }
    }
    return { all: items.length, hardware, pcbBom, missing: summary.missing, issues };
  }, [items, summary.missing]);

  const filteredItems = useMemo(() => {
    return items.filter((it) => {
      if (filter === 'hardware') return it.category === 'hardware';
      if (filter === 'pcb_bom') return it.category === 'pcb_bom';
      if (filter === 'missing') return !it.link;
      if (filter === 'issues') {
        return Boolean(it.link && (it.link.status === 'mismatch' || it.link.status === 'unverified'));
      }
      return true;
    });
  }, [items, filter]);

  const hasSavedLinks = summary.total - summary.missing > 0;

  return (
    <div className="shop-panel">
      {/* Compact Summary Header */}
      <div className="shop-header">
        <div className="shop-summary">
          <span className="shop-summary-ok">{summary.verified} verified</span>
          <span className="shop-summary-sep">·</span>
          <span className="shop-summary-muted">{summary.missing} missing</span>
          {summary.mismatch > 0 && (
            <>
              <span className="shop-summary-sep">·</span>
              <span className="shop-summary-warn">{summary.mismatch} check</span>
            </>
          )}
        </div>
        <div className="shop-header-actions">
          <button
            type="button"
            className={`shop-btn ${showBulk ? 'active' : ''}`}
            onClick={() => {
              setShowBulk((v) => !v);
              setBulkResult(null);
            }}
          >
            <ClipboardPaste size={12} />
            Paste Links
          </button>
          <button
            type="button"
            className="shop-btn"
            disabled={verifyAllBusy || !hasSavedLinks}
            onClick={() => void handleVerifyAll()}
            title="Re-verify all saved product links"
          >
            <RefreshCw size={12} className={verifyAllBusy ? 'shop-spin' : ''} />
            Verify All
          </button>
        </div>
      </div>

      {/* Collapsible Bulk Paste Box */}
      {showBulk && (
        <div className="shop-bulk-box">
          <textarea
            className="shop-bulk-input"
            rows={4}
            placeholder="Paste Amazon, LCSC, DigiKey, or Mouser URLs — plain list, Markdown links, or U1: https://…"
            value={bulkText}
            onChange={(e) => setBulkText(e.target.value)}
          />
          <div className="shop-bulk-footer">
            {bulkResult ? (
              <span className="shop-bulk-result">{bulkResult}</span>
            ) : (
              <span className="shop-bulk-hint">Auto-matches by LCSC, MPN, ref, or keyword</span>
            )}
            <div className="shop-bulk-actions">
              <button
                type="button"
                className="shop-btn ghost"
                onClick={() => {
                  setShowBulk(false);
                  setBulkResult(null);
                }}
              >
                Close
              </button>
              <button
                type="button"
                className="shop-btn primary"
                disabled={bulkBusy || !bulkText.trim()}
                onClick={() => void handleBulkMatch()}
              >
                {bulkBusy ? 'Matching…' : 'Match & Verify'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Filter Pills */}
      <div className="shop-filters" role="tablist" aria-label="Shopping list filters">
        {(
          [
            { id: 'all', label: 'All', count: counts.all },
            { id: 'hardware', label: 'Hardware', count: counts.hardware },
            ...(includePcbBom ? [{ id: 'pcb_bom' as const, label: 'PCB BOM', count: counts.pcbBom }] : []),
            { id: 'missing', label: 'Missing', count: counts.missing },
            { id: 'issues', label: 'Issues', count: counts.issues },
          ] as Array<{ id: ShopFilter; label: string; count: number }>
        ).map((pill) => (
          <button
            key={pill.id}
            type="button"
            role="tab"
            aria-selected={filter === pill.id}
            className={`shop-pill ${filter === pill.id ? 'active' : ''}`}
            onClick={() => setFilter(pill.id)}
          >
            <span>{pill.label}</span>
            <span className="shop-pill-count">{pill.count}</span>
          </button>
        ))}
      </div>

      {/* Optional Hand-Solder PCB Parts Toggle */}
      {pcbBomCount > 0 && (
        <div className="shop-pcb-toggle-row">
          <button
            type="button"
            role="switch"
            aria-checked={includePcbBom}
            className={`shop-pcb-toggle ${includePcbBom ? 'active' : ''}`}
            onClick={handleTogglePcbBom}
            title="Include SMD PCB BOM parts for hand-soldering instead of PCBA fabrication"
          >
            <span className="shop-switch-track" aria-hidden="true">
              <span className="shop-switch-thumb" />
            </span>
            <span>Hand-Solder PCB Parts ({pcbBomCount})</span>
          </button>
        </div>
      )}

      {error && <div className="shop-error">{error}</div>}

      {/* Item List */}
      {loading ? (
        <div className="shop-empty">Loading parts list…</div>
      ) : filteredItems.length === 0 ? (
        <div className="shop-empty">
          <ShoppingCart size={16} />
          <span>No parts match this filter.</span>
        </div>
      ) : (
        <div className="shop-list">
          {filteredItems.map((item) => {
            const badge = getStatusBadge(item);
            const draft = draftUrls[item.partKey] ?? '';
            const isSaving = savingKey === item.partKey;

            return (
              <div key={item.partKey} className={`shop-row tone-${badge.tone}`}>
                <div className="shop-row-top">
                  <div className="shop-row-title-wrap">
                    <span className="shop-row-name">{item.name}</span>
                    <span className="shop-row-qty">×{item.qty}</span>
                  </div>
                  <span className={`shop-status shop-status-${badge.tone}`}>
                    {badge.tone === 'verified' && <CheckCircle2 size={10} />}
                    {badge.tone === 'check' && <AlertTriangle size={10} />}
                    {badge.label}
                  </span>
                </div>

                <div className="shop-row-spec">{item.spec}</div>

                {item.link && (
                  <div className={`shop-reason shop-reason-${item.link.status}`}>
                    {item.link.reason}
                  </div>
                )}

                <div className="shop-input-row">
                  <input
                    type="text"
                    className="shop-url-input"
                    placeholder="Paste Amazon/LCSC link…"
                    value={draft}
                    disabled={isSaving}
                    onChange={(e) =>
                      setDraftUrls((prev) => ({
                        ...prev,
                        [item.partKey]: e.target.value,
                      }))
                    }
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.currentTarget.blur();
                        void handleSaveLink(item.partKey, draft);
                      }
                    }}
                    onBlur={() => void handleSaveLink(item.partKey, draft)}
                  />
                  {item.link && (
                    <button
                      type="button"
                      className="shop-clear-btn"
                      title="Remove saved link"
                      disabled={isSaving}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => void handleSaveLink(item.partKey, '')}
                    >
                      <Trash2 size={12} />
                    </button>
                  )}
                </div>

                <div className="shop-links-row">
                  {item.link && (
                    <a
                      href={item.link.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="shop-ext-link primary"
                    >
                      Open · {item.link.vendor}
                      <ExternalLink size={10} />
                    </a>
                  )}
                  <a
                    href={item.searchUrls.amazon}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="shop-ext-link"
                  >
                    Amazon
                    <ExternalLink size={9} />
                  </a>
                  <a
                    href={item.searchUrls.lcsc}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="shop-ext-link"
                  >
                    LCSC
                    <ExternalLink size={9} />
                  </a>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
