import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertTriangle,
  Check,
  Copy,
  Cpu,
  ExternalLink,
  GitBranch,
  Loader2,
  Maximize2,
  Minimize2,
  RotateCcw,
  Search,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';

export interface PcbLayoutData {
  board: {
    name: string;
    revision: string;
    widthMm: number;
    heightMm: number;
    thicknessMm: number;
    layers: number;
    cornerReliefRadiusMm: number;
    cornerReliefCenters: [number, number][];
    mountingHoles: { id: string; x: number; y: number; drillMm: number }[];
    rfKeepout: { xMin: number; xMax: number; yMin: number; yMax: number; label: string };
  };
  components: {
    ref: string;
    name: string;
    category: 'mcu' | 'connector' | 'power' | 'switch' | 'protection' | 'passive' | 'led';
    value: string;
    footprint: string;
    lcsc: string;
    x: number;
    y: number;
    widthMm: number;
    heightMm: number;
    zHeightMm?: number;
    topZMm?: number;
    bbox3dMm?: { xMin: number; xMax: number; yMin: number; yMax: number; zMin: number; zMax: number };
    keepoutNote?: string;
    rotationDeg: number;
    layer: 'F.Cu' | 'B.Cu';
    description: string;
    pins: { num: string; name: string; net: string; x: number; y: number }[];
  }[];
  nets: {
    name: string;
    kind: 'power' | 'ground' | 'signal' | 'diff_pair' | 'i2c';
    color: string;
    description: string;
    components: string[];
  }[];
  traces: {
    id: string;
    net: string;
    layer: 'F.Cu' | 'B.Cu';
    widthMm: number;
    points: [number, number][];
  }[];
  vias: {
    id: string;
    net: string;
    x: number;
    y: number;
    drillMm: number;
    sizeMm: number;
  }[];
}

export type PcbComponent = PcbLayoutData['components'][number];
export type PcbNet = PcbLayoutData['nets'][number];
export type PcbTrace = PcbLayoutData['traces'][number];

interface PcbDimensionsResponse {
  components?: {
    ref: string;
    zHeightMm?: number | null;
    topZMm?: number | null;
    bbox3dMm?: PcbComponent['bbox3dMm'] | null;
    keepoutNote?: string | null;
  }[];
}

interface LcscLookupResponse {
  ok: boolean;
  lcsc: string;
  title: string | null;
  package: string | null;
  dimensionsMm: {
    lengthMm: number | null;
    widthMm: number | null;
    heightMm: number | null;
    label: string | null;
    source: 'easyeda-3d' | 'easyeda-2d' | null;
  } | null;
  lcscUrl: string;
  amazonUrl: string;
  error?: string;
}

export interface PcbBoardExplorerProps {
  boardTitle?: string;
}

type LayerState = {
  topCu: boolean;
  bottomCu: boolean;
  parts: boolean;
  keepout: boolean;
};

type ActiveTab = 'components' | 'nets';
type SelectionState =
  | { kind: 'none' }
  | { kind: 'component'; ref: string }
  | { kind: 'net'; name: string };

const CATEGORY_LABELS: Record<PcbComponent['category'], string> = {
  mcu: 'MCU',
  connector: 'Conn',
  power: 'Power',
  switch: 'Switch',
  protection: 'Prot',
  passive: 'Passive',
  led: 'LED',
};

const NET_KIND_LABELS: Record<PcbNet['kind'], string> = {
  power: 'Power',
  ground: 'Ground',
  diff_pair: 'Diff Pair',
  i2c: 'I2C',
  signal: 'Signal',
};

const CATEGORY_ORDER: PcbComponent['category'][] = [
  'mcu',
  'connector',
  'power',
  'protection',
  'switch',
  'led',
  'passive',
];

const NET_KIND_ORDER: PcbNet['kind'][] = ['power', 'ground', 'diff_pair', 'i2c', 'signal'];

function componentBodyFill(category: PcbComponent['category']): string {
  switch (category) {
    case 'mcu':
      return '#171c23';
    case 'connector':
      return '#212730';
    case 'power':
      return '#1b2027';
    case 'protection':
      return '#1d1e26';
    case 'switch':
      return '#1d242b';
    case 'led':
      return '#1e2420';
    case 'passive':
    default:
      return '#231e1a';
  }
}

function componentStroke(category: PcbComponent['category']): string {
  switch (category) {
    case 'mcu':
      return 'rgba(203, 213, 225, 0.42)';
    case 'connector':
      return 'rgba(203, 213, 225, 0.5)';
    case 'switch':
      return 'rgba(186, 198, 212, 0.42)';
    case 'led':
      return 'rgba(110, 231, 183, 0.45)';
    default:
      return 'rgba(203, 213, 225, 0.3)';
  }
}

function isUnconnectedNet(netName: string): boolean {
  const normalized = netName.trim().toUpperCase();
  return !normalized || normalized === 'NC' || normalized === 'UNCONNECTED';
}

function computeBoardBounds(data: PcbLayoutData) {
  const { board, components, traces, vias } = data;
  const probeCoords: number[] = [];

  for (const [cx, cy] of board.cornerReliefCenters) {
    probeCoords.push(cx, cy);
  }
  for (const h of board.mountingHoles) {
    probeCoords.push(h.x, h.y);
  }
  if (board.rfKeepout) {
    probeCoords.push(
      board.rfKeepout.xMin,
      board.rfKeepout.xMax,
      board.rfKeepout.yMin,
      board.rfKeepout.yMax,
    );
  }
  const hasNegative = probeCoords.some((v) => v < -0.5);

  const boardMinX = hasNegative ? -board.widthMm / 2 : 0;
  const boardMaxX = hasNegative ? board.widthMm / 2 : board.widthMm;
  const boardMinY = hasNegative ? -board.heightMm / 2 : 0;
  const boardMaxY = hasNegative ? board.heightMm / 2 : board.heightMm;

  let contentMinX = boardMinX;
  let contentMaxX = boardMaxX;
  let contentMinY = boardMinY;
  let contentMaxY = boardMaxY;

  for (const c of components) {
    const hw = Math.max(c.widthMm, c.heightMm) / 2;
    contentMinX = Math.min(contentMinX, c.x - hw);
    contentMaxX = Math.max(contentMaxX, c.x + hw);
    contentMinY = Math.min(contentMinY, c.y - hw);
    contentMaxY = Math.max(contentMaxY, c.y + hw);
    for (const p of c.pins) {
      contentMinX = Math.min(contentMinX, p.x);
      contentMaxX = Math.max(contentMaxX, p.x);
      contentMinY = Math.min(contentMinY, p.y);
      contentMaxY = Math.max(contentMaxY, p.y);
    }
  }
  for (const t of traces) {
    for (const [x, y] of t.points) {
      contentMinX = Math.min(contentMinX, x);
      contentMaxX = Math.max(contentMaxX, x);
      contentMinY = Math.min(contentMinY, y);
      contentMaxY = Math.max(contentMaxY, y);
    }
  }
  for (const v of vias) {
    contentMinX = Math.min(contentMinX, v.x);
    contentMaxX = Math.max(contentMaxX, v.x);
    contentMinY = Math.min(contentMinY, v.y);
    contentMaxY = Math.max(contentMaxY, v.y);
  }

  const pad = Math.max(3.6, Math.min(6, Math.max(board.widthMm, board.heightMm) * 0.08));
  const yFlipSum = boardMinY + boardMaxY;
  const toSvgX = (x: number) => x;
  const toSvgY = (y: number) => yFlipSum - y;

  const svgMinX = contentMinX - pad;
  const svgMaxX = contentMaxX + pad;
  const svgMinY = toSvgY(contentMaxY) - pad;
  const svgMaxY = toSvgY(contentMinY) + pad;

  return {
    boardMinX,
    boardMaxX,
    boardMinY,
    boardMaxY,
    svgBoardX: toSvgX(boardMinX),
    svgBoardY: toSvgY(boardMaxY),
    viewBoxX: svgMinX,
    viewBoxY: svgMinY,
    viewBoxW: svgMaxX - svgMinX,
    viewBoxH: svgMaxY - svgMinY,
    toSvgX,
    toSvgY,
  };
}

function buildNetPathLengthMm(traces: PcbTrace[]): number {
  let total = 0;
  for (const t of traces) {
    for (let i = 1; i < t.points.length; i += 1) {
      const dx = t.points[i][0] - t.points[i - 1][0];
      const dy = t.points[i][1] - t.points[i - 1][1];
      total += Math.hypot(dx, dy);
    }
  }
  return total;
}

function formatCoord(n: number): string {
  return Number.isFinite(n) ? n.toFixed(1) : '0.0';
}

export const PcbBoardExplorer: React.FC<PcbBoardExplorerProps> = ({ boardTitle }) => {
  const [data, setData] = useState<PcbLayoutData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [layers, setLayers] = useState<LayerState>({
    topCu: true,
    bottomCu: true,
    parts: true,
    keepout: true,
  });
  const [activeTab, setActiveTab] = useState<ActiveTab>('components');
  const [selection, setSelection] = useState<SelectionState>({ kind: 'none' });
  const [searchQuery, setSearchQuery] = useState('');
  const [categoryFilter, setCategoryFilter] = useState<PcbComponent['category'] | 'all'>('all');
  const [netKindFilter, setNetKindFilter] = useState<PcbNet['kind'] | 'all'>('all');
  const [expanded, setExpanded] = useState(false);
  const [copiedLcsc, setCopiedLcsc] = useState<string | null>(null);
  const [lcscQuery, setLcscQuery] = useState('');
  const [lcscLoading, setLcscLoading] = useState(false);
  const [lcscResult, setLcscResult] = useState<LcscLookupResponse | null>(null);
  const [lcscError, setLcscError] = useState<string | null>(null);

  const [hoverInfo, setHoverInfo] = useState<{ label: string; detail?: string; accent?: string } | null>(null);
  const [view, setView] = useState<{ zoom: number; panX: number; panY: number }>({
    zoom: 1,
    panX: 0,
    panY: 0,
  });

  const dragRef = useRef<{
    active: boolean;
    pointerId: number;
    startClientX: number;
    startClientY: number;
    startPanX: number;
    startPanY: number;
    moved: boolean;
  } | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const instanceId = useRef(`pcb-${Math.random().toString(36).slice(2, 8)}`).current;

  const loadLayout = useCallback(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    fetch('/pcb-layout.json')
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json() as Promise<PcbLayoutData>;
      })
      .then((json) => {
        if (cancelled) return;
        setData(json);
        setLoading(false);
        // Merge live 3D datasheet dimensions from daemon (falls back silently if absent)
        fetch('/api/pcb/dimensions')
          .then((r) => (r.ok ? (r.json() as Promise<PcbDimensionsResponse>) : null))
          .then((dims) => {
            if (cancelled || !dims?.components?.length) return;
            const byRef = new Map(dims.components.map((d) => [d.ref, d]));
            setData((prev) => {
              if (!prev) return prev;
              return {
                ...prev,
                components: prev.components.map((c) => {
                  const d = byRef.get(c.ref);
                  if (!d) return c;
                  return {
                    ...c,
                    ...(typeof d.zHeightMm === 'number' ? { zHeightMm: d.zHeightMm } : {}),
                    ...(typeof d.topZMm === 'number' ? { topZMm: d.topZMm } : {}),
                    ...(d.bbox3dMm ? { bbox3dMm: d.bbox3dMm } : {}),
                    ...(typeof d.keepoutNote === 'string' && d.keepoutNote.trim()
                      ? { keepoutNote: d.keepoutNote.trim() }
                      : {}),
                  };
                }),
              };
            });
          })
          .catch(() => {
            // ignore optional enrichment fetch errors
          });
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : 'Unable to load layout');
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => loadLayout(), [loadLayout]);

  // Sync selected component or net with the 3D PCB overlay in Viewport3D
  useEffect(() => {
    const detail = {
      ref: selection.kind === 'component' ? selection.ref : null,
      net: selection.kind === 'net' ? selection.name : null,
    };
    window.dispatchEvent(new CustomEvent('builderflow:pcb-highlight', { detail }));
  }, [selection]);

  useEffect(() => {
    return () => {
      window.dispatchEvent(
        new CustomEvent('builderflow:pcb-highlight', { detail: { ref: null, net: null } }),
      );
    };
  }, []);

  // Collapse expanded modal on Escape without dismissing parent ComponentDetailView
  useEffect(() => {
    if (!expanded) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        e.preventDefault();
        setExpanded(false);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [expanded]);

  const bounds = useMemo(() => (data ? computeBoardBounds(data) : null), [data]);

  const componentByRef = useMemo(() => {
    const map = new Map<string, PcbComponent>();
    for (const c of data?.components ?? []) map.set(c.ref, c);
    return map;
  }, [data]);

  const netByName = useMemo(() => {
    const map = new Map<string, PcbNet>();
    for (const n of data?.nets ?? []) map.set(n.name, n);
    return map;
  }, [data]);

  const tracesByNet = useMemo(() => {
    const map = new Map<string, PcbTrace[]>();
    for (const t of data?.traces ?? []) {
      const list = map.get(t.net);
      if (list) list.push(t);
      else map.set(t.net, [t]);
    }
    return map;
  }, [data]);

  const viasByNet = useMemo(() => {
    const map = new Map<string, PcbLayoutData['vias']>();
    for (const v of data?.vias ?? []) {
      const list = map.get(v.net);
      if (list) list.push(v);
      else map.set(v.net, [v]);
    }
    return map;
  }, [data]);

  const componentsByNet = useMemo(() => {
    const map = new Map<string, Set<string>>();
    for (const n of data?.nets ?? []) {
      map.set(n.name, new Set(n.components));
    }
    for (const c of data?.components ?? []) {
      for (const p of c.pins) {
        if (isUnconnectedNet(p.net)) continue;
        const set = map.get(p.net) ?? new Set<string>();
        set.add(c.ref);
        map.set(p.net, set);
      }
    }
    return map;
  }, [data]);

  const selectedComponent =
    selection.kind === 'component' ? componentByRef.get(selection.ref) ?? null : null;
  const selectedNet =
    selection.kind === 'net' ? netByName.get(selection.name) ?? null : null;

  const activeNetNames = useMemo(() => {
    if (selection.kind === 'net') return new Set<string>([selection.name]);
    if (selection.kind === 'component' && selectedComponent) {
      const s = new Set<string>();
      for (const p of selectedComponent.pins) {
        if (!isUnconnectedNet(p.net)) s.add(p.net);
      }
      return s;
    }
    return null;
  }, [selection, selectedComponent]);

  const netConnectedRefs = useMemo(() => {
    if (selection.kind !== 'net') return null;
    return componentsByNet.get(selection.name) ?? new Set<string>();
  }, [selection, componentsByNet]);

  const availableCategories = useMemo(() => {
    const present = new Set<PcbComponent['category']>();
    for (const c of data?.components ?? []) present.add(c.category);
    return CATEGORY_ORDER.filter((cat) => present.has(cat));
  }, [data]);

  const availableNetKinds = useMemo(() => {
    const present = new Set<PcbNet['kind']>();
    for (const n of data?.nets ?? []) present.add(n.kind);
    return NET_KIND_ORDER.filter((k) => present.has(k));
  }, [data]);

  const filteredComponents = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return (data?.components ?? []).filter((c) => {
      if (categoryFilter !== 'all' && c.category !== categoryFilter) return false;
      if (!q) return true;
      return (
        c.ref.toLowerCase().includes(q) ||
        c.name.toLowerCase().includes(q) ||
        c.value.toLowerCase().includes(q) ||
        c.footprint.toLowerCase().includes(q) ||
        c.lcsc.toLowerCase().includes(q) ||
        c.pins.some((p) => p.net.toLowerCase().includes(q) || p.name.toLowerCase().includes(q))
      );
    });
  }, [data, categoryFilter, searchQuery]);

  const filteredNets = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return (data?.nets ?? []).filter((n) => {
      if (netKindFilter !== 'all' && n.kind !== netKindFilter) return false;
      if (!q) return true;
      return (
        n.name.toLowerCase().includes(q) ||
        n.kind.toLowerCase().includes(q) ||
        n.description.toLowerCase().includes(q) ||
        n.components.some((r) => r.toLowerCase().includes(q))
      );
    });
  }, [data, netKindFilter, searchQuery]);

  const selectComponent = useCallback((ref: string) => {
    setSelection((prev) =>
      prev.kind === 'component' && prev.ref === ref ? { kind: 'none' } : { kind: 'component', ref },
    );
    setActiveTab('components');
  }, []);

  const selectNet = useCallback((name: string) => {
    if (isUnconnectedNet(name)) return;
    setSelection((prev) =>
      prev.kind === 'net' && prev.name === name ? { kind: 'none' } : { kind: 'net', name },
    );
    setActiveTab('nets');
  }, []);

  const clearSelection = useCallback(() => {
    setSelection({ kind: 'none' });
  }, []);

  const resetView = useCallback(() => {
    setView({ zoom: 1, panX: 0, panY: 0 });
  }, []);

  const adjustZoom = useCallback((factor: number) => {
    setView((prev) => {
      const nextZoom = Math.min(6, Math.max(0.75, prev.zoom * factor));
      return { ...prev, zoom: nextZoom };
    });
  }, []);

  const handleCopyLcsc = (code: string) => {
    if (!code) return;
    navigator.clipboard?.writeText(code).catch(() => {});
    setCopiedLcsc(code);
    window.setTimeout(() => setCopiedLcsc(null), 1600);
  };

  const handleLcscLookup = async (e: React.FormEvent) => {
    e.preventDefault();
    const code = lcscQuery.trim().toUpperCase();
    if (!code) return;
    if (!/^C\d+$/i.test(code)) {
      setLcscError('Enter a valid LCSC # (e.g. C2913202)');
      setLcscResult(null);
      return;
    }
    setLcscLoading(true);
    setLcscError(null);
    setLcscResult(null);
    try {
      const res = await fetch(`/api/pcb/lcsc?code=${encodeURIComponent(code)}`);
      const payload = (await res.json()) as LcscLookupResponse;
      if (!res.ok) {
        setLcscError(payload.error || `Lookup failed (HTTP ${res.status})`);
        setLcscResult(null);
      } else {
        setLcscResult(payload);
        if (!payload.ok && payload.error) {
          setLcscError(payload.error);
        }
      }
    } catch (err) {
      setLcscError(err instanceof Error ? err.message : 'Network error during LCSC lookup');
    } finally {
      setLcscLoading(false);
    }
  };

  // Compute zoomed/panned SVG viewBox
  const currentViewBox = useMemo(() => {
    if (!bounds) return '0 0 100 100';
    const w = bounds.viewBoxW / view.zoom;
    const h = bounds.viewBoxH / view.zoom;
    const cx = bounds.viewBoxX + bounds.viewBoxW / 2 + view.panX;
    const cy = bounds.viewBoxY + bounds.viewBoxH / 2 + view.panY;
    return `${cx - w / 2} ${cy - h / 2} ${w} ${h}`;
  }, [bounds, view]);

  const handleSvgWheel = useCallback(
    (e: WheelEvent) => {
      if (!bounds) return;
      e.preventDefault();
      e.stopPropagation();
      const factor = e.deltaY < 0 ? 1.18 : 1 / 1.18;
      setView((prev) => {
        const nextZoom = Math.min(6, Math.max(0.75, prev.zoom * factor));
        return { ...prev, zoom: nextZoom };
      });
    },
    [bounds],
  );

  useEffect(() => {
    const el = svgRef.current;
    if (!el) return;
    el.addEventListener('wheel', handleSvgWheel, { passive: false });
    return () => el.removeEventListener('wheel', handleSvgWheel);
  }, [handleSvgWheel, expanded, data]);

  const handleSvgPointerDown = useCallback(
    (e: React.PointerEvent<SVGSVGElement>) => {
      if (e.button !== 0) return;
      dragRef.current = {
        active: true,
        pointerId: e.pointerId,
        startClientX: e.clientX,
        startClientY: e.clientY,
        startPanX: view.panX,
        startPanY: view.panY,
        moved: false,
      };
    },
    [view.panX, view.panY],
  );

  const handleSvgPointerMove = useCallback(
    (e: React.PointerEvent<SVGSVGElement>) => {
      const drag = dragRef.current;
      if (!drag || !drag.active || !svgRef.current || !bounds) return;
      const dxPx = e.clientX - drag.startClientX;
      const dyPx = e.clientY - drag.startClientY;
      if (!drag.moved && Math.hypot(dxPx, dyPx) > 4) {
        drag.moved = true;
        try {
          svgRef.current.setPointerCapture(drag.pointerId);
        } catch {
          // ignore if capture unavailable
        }
      }
      if (drag.moved) {
        const rect = svgRef.current.getBoundingClientRect();
        const scale = Math.max(
          (bounds.viewBoxW / view.zoom) / Math.max(rect.width, 1),
          (bounds.viewBoxH / view.zoom) / Math.max(rect.height, 1),
        );
        setView((prev) => ({
          ...prev,
          panX: drag.startPanX - dxPx * scale,
          panY: drag.startPanY - dyPx * scale,
        }));
      }
    },
    [bounds, view.zoom],
  );

  const handleSvgPointerUp = useCallback((e: React.PointerEvent<SVGSVGElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    const wasClickOnBoard =
      !drag.moved && (e.target === e.currentTarget || (e.target as Element).getAttribute('data-bg') === 'true');
    if (drag.moved && svgRef.current) {
      try {
        svgRef.current.releasePointerCapture(drag.pointerId);
      } catch {
        // ignore
      }
    }
    dragRef.current = null;
    if (wasClickOnBoard) {
      clearSelection();
    }
  }, [clearSelection]);

  const toggleLayer = (key: keyof LayerState) => {
    setLayers((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  if (loading) {
    return (
      <div className="pcb-explorer">
        <div className="pcb-explorer-head">
          <div className="pcb-head-title">
            <Cpu size={13} />
            <span>PCB Layout Explorer</span>
          </div>
        </div>
        <div className="pcb-status-box">Loading board layout…</div>
      </div>
    );
  }

  if (error || !data || !bounds) {
    return (
      <div className="pcb-explorer">
        <div className="pcb-explorer-head">
          <div className="pcb-head-title">
            <Cpu size={13} />
            <span>PCB Layout Explorer</span>
          </div>
        </div>
        <div className="pcb-status-box pcb-status-error">
          <span>Layout unavailable ({error ?? 'invalid data'}).</span>
          <button type="button" className="pcb-pill-btn" onClick={loadLayout}>
            Retry
          </button>
        </div>
      </div>
    );
  }

  const isIsolated = selection.kind !== 'none';
  const maskId = `${instanceId}-board-mask`;
  const clipId = `${instanceId}-board-clip`;
  const hatchId = `${instanceId}-rf-hatch`;
  const gridId = `${instanceId}-grid`;

  const topTraces = data.traces.filter((t) => t.layer === 'F.Cu');
  const bottomTraces = data.traces.filter((t) => t.layer === 'B.Cu');
  const sortedComponents = [...data.components].sort((a, b) => {
    // Draw passives above big pads? No: draw larger bodies first, smaller on top so all remain clickable
    const areaA = a.widthMm * a.heightMm;
    const areaB = b.widthMm * b.heightMm;
    return areaB - areaA;
  });

  const renderSvgViewport = (isWide: boolean) => (
    <div className={`pcb-viewport ${isWide ? 'pcb-viewport-wide' : ''}`}>
      <svg
        ref={svgRef}
        className="pcb-svg"
        viewBox={currentViewBox}
        preserveAspectRatio="xMidYMid meet"
        role="img"
        aria-label={`${data.board.name} PCB layout`}
        onPointerDown={handleSvgPointerDown}
        onPointerMove={handleSvgPointerMove}
        onPointerUp={handleSvgPointerUp}
        onPointerCancel={handleSvgPointerUp}
        onPointerLeave={() => setHoverInfo(null)}
      >
        <defs>
          <mask id={maskId}>
            <rect
              x={bounds.svgBoardX}
              y={bounds.svgBoardY}
              width={data.board.widthMm}
              height={data.board.heightMm}
              rx={data.board.cornerReliefRadiusMm > 0 ? 0.6 : 1.2}
              ry={data.board.cornerReliefRadiusMm > 0 ? 0.6 : 1.2}
              fill="white"
            />
            {data.board.cornerReliefRadiusMm > 0 &&
              data.board.cornerReliefCenters.map(([cx, cy], idx) => (
                <circle
                  key={idx}
                  cx={bounds.toSvgX(cx)}
                  cy={bounds.toSvgY(cy)}
                  r={data.board.cornerReliefRadiusMm}
                  fill="black"
                />
              ))}
          </mask>
          <clipPath id={clipId}>
            <rect
              x={bounds.svgBoardX}
              y={bounds.svgBoardY}
              width={data.board.widthMm}
              height={data.board.heightMm}
              rx={0.6}
              ry={0.6}
            />
          </clipPath>
          <pattern
            id={hatchId}
            width={1.8}
            height={1.8}
            patternUnits="userSpaceOnUse"
            patternTransform="rotate(45)"
          >
            <line
              x1={0}
              y1={0}
              x2={0}
              y2={1.8}
              stroke="rgba(245, 158, 11, 0.34)"
              strokeWidth={0.45}
            />
          </pattern>
          <pattern id={gridId} width={5} height={5} patternUnits="userSpaceOnUse">
            <path
              d="M 5 0 L 0 0 0 5"
              fill="none"
              stroke="rgba(255, 255, 255, 0.032)"
              strokeWidth={0.14}
            />
          </pattern>
        </defs>

        {/* Background click-to-clear surface */}
        <rect
          data-bg="true"
          x={bounds.viewBoxX - bounds.viewBoxW * 2}
          y={bounds.viewBoxY - bounds.viewBoxH * 2}
          width={bounds.viewBoxW * 5}
          height={bounds.viewBoxH * 5}
          fill="transparent"
        />

        {/* Board substrate & dark soldermask */}
        <g mask={`url(#${maskId})`} data-bg="true">
          <rect
            data-bg="true"
            x={bounds.svgBoardX}
            y={bounds.svgBoardY}
            width={data.board.widthMm}
            height={data.board.heightMm}
            fill="#0d1512"
          />
          <rect
            data-bg="true"
            x={bounds.svgBoardX}
            y={bounds.svgBoardY}
            width={data.board.widthMm}
            height={data.board.heightMm}
            fill={`url(#${gridId})`}
          />
          {/* Subtle inner edge outline */}
          <rect
            x={bounds.svgBoardX + 0.18}
            y={bounds.svgBoardY + 0.18}
            width={data.board.widthMm - 0.36}
            height={data.board.heightMm - 0.36}
            fill="none"
            stroke="rgba(52, 211, 153, 0.22)"
            strokeWidth={0.28}
            pointerEvents="none"
          />
        </g>

        {/* Crisp outer PCB border + corner relief rims */}
        <g pointerEvents="none">
          <rect
            x={bounds.svgBoardX}
            y={bounds.svgBoardY}
            width={data.board.widthMm}
            height={data.board.heightMm}
            rx={data.board.cornerReliefRadiusMm > 0 ? 0.6 : 1.2}
            ry={data.board.cornerReliefRadiusMm > 0 ? 0.6 : 1.2}
            fill="none"
            stroke="rgba(167, 243, 208, 0.22)"
            strokeWidth={0.26}
            mask={`url(#${maskId})`}
          />
          {data.board.cornerReliefRadiusMm > 0 && (
            <g clipPath={`url(#${clipId})`}>
              {data.board.cornerReliefCenters.map(([cx, cy], idx) => (
                <circle
                  key={idx}
                  cx={bounds.toSvgX(cx)}
                  cy={bounds.toSvgY(cy)}
                  r={data.board.cornerReliefRadiusMm}
                  fill="none"
                  stroke="rgba(167, 243, 208, 0.25)"
                  strokeWidth={0.26}
                />
              ))}
            </g>
          )}
        </g>

        {/* RF Keepout zone */}
        {layers.keepout && data.board.rfKeepout && (() => {
          const rf = data.board.rfKeepout;
          const x = bounds.toSvgX(rf.xMin);
          const y = bounds.toSvgY(rf.yMax);
          const w = Math.abs(rf.xMax - rf.xMin);
          const h = Math.abs(rf.yMax - rf.yMin);
          return (
            <g
              className="pcb-keepout-layer"
              style={{ opacity: isIsolated ? 0.28 : 0.92 }}
              pointerEvents="none"
            >
              <rect
                x={x}
                y={y}
                width={w}
                height={h}
                fill={`url(#${hatchId})`}
                stroke="rgba(245, 158, 11, 0.55)"
                strokeWidth={0.22}
                strokeDasharray="1.1 0.7"
                rx={0.4}
              />
              <text
                x={x + w / 2}
                y={y + h / 2}
                textAnchor="middle"
                dominantBaseline="central"
                fill="rgba(252, 211, 77, 0.78)"
                fontSize={Math.max(1.25, Math.min(1.85, h * 0.24))}
                fontWeight={600}
                letterSpacing={0.08}
                className="pcb-svg-label"
              >
                {rf.label}
              </text>
            </g>
          );
        })()}

        {/* Mounting Holes (ENIG gold-plated rings) */}
        <g pointerEvents="none">
          {data.board.mountingHoles.map((hole) => {
            const hx = bounds.toSvgX(hole.x);
            const hy = bounds.toSvgY(hole.y);
            const drillR = hole.drillMm / 2;
            const ringR = drillR + Math.max(0.65, hole.drillMm * 0.26);
            return (
              <g key={hole.id}>
                <circle
                  cx={hx}
                  cy={hy}
                  r={ringR}
                  fill="#b89242"
                  stroke="#e3c575"
                  strokeWidth={0.14}
                  opacity={isIsolated ? 0.45 : 0.95}
                />
                <circle
                  cx={hx}
                  cy={hy}
                  r={drillR}
                  fill="#090c0b"
                  stroke="rgba(255, 255, 255, 0.14)"
                  strokeWidth={0.12}
                />
                {isWide && (
                  <text
                    x={hx}
                    y={hy + ringR + 1.35}
                    textAnchor="middle"
                    fill="rgba(203, 213, 225, 0.55)"
                    fontSize={1.05}
                    className="pcb-svg-label"
                  >
                    {hole.id}
                  </text>
                )}
              </g>
            );
          })}
        </g>

        {/* Bottom Copper Traces (B.Cu) */}
        {layers.bottomCu && (
          <g className="pcb-layer-bcu">
            {bottomTraces.map((trace) => {
              const net = netByName.get(trace.net);
              const color = net?.color ?? '#60a5fa';
              const isHighlighted = activeNetNames ? activeNetNames.has(trace.net) : false;
              const dimmed = activeNetNames !== null && !isHighlighted;
              const pts = trace.points
                .map(([px, py]) => `${bounds.toSvgX(px)},${bounds.toSvgY(py)}`)
                .join(' ');
              const drawWidth = Math.max(trace.widthMm, 0.22) * (isHighlighted ? 1.45 : 1);
              return (
                <g
                  key={trace.id}
                  className="pcb-trace-hit"
                  style={{ opacity: dimmed ? 0.14 : isHighlighted ? 1 : 0.62 }}
                  onClick={(e) => {
                    e.stopPropagation();
                    selectNet(trace.net);
                  }}
                  onPointerEnter={() =>
                    setHoverInfo({
                      label: trace.net,
                      detail: `B.Cu · ${trace.widthMm.toFixed(2)} mm`,
                      accent: color,
                    })
                  }
                >
                  {isHighlighted && (
                    <polyline
                      points={pts}
                      fill="none"
                      stroke={color}
                      strokeWidth={drawWidth + 0.7}
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      opacity={0.26}
                    />
                  )}
                  <polyline
                    points={pts}
                    fill="none"
                    stroke={color}
                    strokeWidth={drawWidth}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeDasharray={isHighlighted ? undefined : '0.9 0.55'}
                  />
                  <polyline
                    points={pts}
                    fill="none"
                    stroke="transparent"
                    strokeWidth={Math.max(trace.widthMm + 1.2, 1.8)}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </g>
              );
            })}
          </g>
        )}

        {/* Top Copper Traces (F.Cu) */}
        {layers.topCu && (
          <g className="pcb-layer-fcu">
            {topTraces.map((trace) => {
              const net = netByName.get(trace.net);
              const color = net?.color ?? '#34d399';
              const isHighlighted = activeNetNames ? activeNetNames.has(trace.net) : false;
              const dimmed = activeNetNames !== null && !isHighlighted;
              const pts = trace.points
                .map(([px, py]) => `${bounds.toSvgX(px)},${bounds.toSvgY(py)}`)
                .join(' ');
              const drawWidth = Math.max(trace.widthMm, 0.24) * (isHighlighted ? 1.45 : 1);
              return (
                <g
                  key={trace.id}
                  className="pcb-trace-hit"
                  style={{ opacity: dimmed ? 0.14 : isHighlighted ? 1 : 0.84 }}
                  onClick={(e) => {
                    e.stopPropagation();
                    selectNet(trace.net);
                  }}
                  onPointerEnter={() =>
                    setHoverInfo({
                      label: trace.net,
                      detail: `F.Cu · ${trace.widthMm.toFixed(2)} mm`,
                      accent: color,
                    })
                  }
                >
                  {isHighlighted && (
                    <polyline
                      points={pts}
                      fill="none"
                      stroke={color}
                      strokeWidth={drawWidth + 0.75}
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      opacity={0.28}
                    />
                  )}
                  <polyline
                    points={pts}
                    fill="none"
                    stroke={color}
                    strokeWidth={drawWidth}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                  <polyline
                    points={pts}
                    fill="none"
                    stroke="transparent"
                    strokeWidth={Math.max(trace.widthMm + 1.2, 1.8)}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </g>
              );
            })}
          </g>
        )}

        {/* Vias */}
        {(layers.topCu || layers.bottomCu) && (
          <g className="pcb-layer-vias">
            {data.vias.map((via) => {
              const net = netByName.get(via.net);
              const color = net?.color ?? '#d4af37';
              const isHighlighted = activeNetNames ? activeNetNames.has(via.net) : false;
              const dimmed = activeNetNames !== null && !isHighlighted;
              const vx = bounds.toSvgX(via.x);
              const vy = bounds.toSvgY(via.y);
              const outerR = Math.max(via.sizeMm / 2, 0.34);
              const drillR = Math.max(via.drillMm / 2, 0.16);
              return (
                <g
                  key={via.id}
                  className="pcb-via-hit"
                  style={{ opacity: dimmed ? 0.14 : 1 }}
                  onClick={(e) => {
                    e.stopPropagation();
                    selectNet(via.net);
                  }}
                  onPointerEnter={() =>
                    setHoverInfo({
                      label: `${via.id} · ${via.net}`,
                      detail: `Via Ø${via.drillMm.toFixed(2)} / ${via.sizeMm.toFixed(2)} mm`,
                      accent: color,
                    })
                  }
                >
                  <circle
                    cx={vx}
                    cy={vy}
                    r={isHighlighted ? outerR * 1.35 : outerR}
                    fill={isHighlighted ? color : '#c2a152'}
                    stroke={isHighlighted ? '#ffffff' : 'rgba(255, 255, 255, 0.35)'}
                    strokeWidth={isHighlighted ? 0.18 : 0.08}
                  />
                  <circle cx={vx} cy={vy} r={drillR} fill="#0b100e" />
                </g>
              );
            })}
          </g>
        )}

        {/* Component Footprints & Labels */}
        {layers.parts && (
          <g className="pcb-layer-parts">
            {sortedComponents.map((comp) => {
              const cx = bounds.toSvgX(comp.x);
              const cy = bounds.toSvgY(comp.y);
              const isCompSelected =
                selection.kind === 'component' && selection.ref === comp.ref;
              const isCompInSelectedNet =
                selection.kind === 'net' && (netConnectedRefs?.has(comp.ref) ?? false);
              const highlighted = isCompSelected || isCompInSelectedNet;
              const dimmed = isIsolated && !highlighted;

              const highlightStroke = isCompSelected
                ? '#4f8ff7'
                : isCompInSelectedNet
                  ? selectedNet?.color ?? '#4f8ff7'
                  : componentStroke(comp.category);

              const minDim = Math.min(comp.widthMm, comp.heightMm);
              const fontSize = Math.max(
                0.92,
                Math.min(2.15, minDim * 0.42, (comp.widthMm / Math.max(comp.ref.length, 2)) * 0.92),
              );

              return (
                <g
                  key={comp.ref}
                  className="pcb-comp-group"
                  style={{ opacity: dimmed ? 0.14 : 1 }}
                  onClick={(e) => {
                    e.stopPropagation();
                    selectComponent(comp.ref);
                  }}
                  onPointerEnter={() =>
                    setHoverInfo({
                      label: `${comp.ref} · ${comp.name}`,
                      detail: `${comp.value} · (${formatCoord(comp.x)}, ${formatCoord(comp.y)}) mm`,
                      accent: '#4f8ff7',
                    })
                  }
                >
                  {/* Rotated package body */}
                  <g transform={`rotate(${-comp.rotationDeg} ${cx} ${cy})`}>
                    {highlighted && (
                      <rect
                        x={cx - comp.widthMm / 2 - 0.5}
                        y={cy - comp.heightMm / 2 - 0.5}
                        width={comp.widthMm + 1}
                        height={comp.heightMm + 1}
                        rx={0.55}
                        fill={highlightStroke}
                        opacity={0.14}
                      />
                    )}
                    <rect
                      x={cx - comp.widthMm / 2}
                      y={cy - comp.heightMm / 2}
                      width={comp.widthMm}
                      height={comp.heightMm}
                      rx={comp.category === 'passive' ? 0.25 : 0.45}
                      fill={componentBodyFill(comp.category)}
                      stroke={highlightStroke}
                      strokeWidth={highlighted ? 0.36 : 0.2}
                      strokeDasharray={comp.layer === 'B.Cu' && !highlighted ? '0.7 0.45' : undefined}
                    />
                    {/* Pin 1 orientation dot for ICs / connectors */}
                    {(comp.category === 'mcu' || comp.category === 'power' || comp.category === 'protection') && (
                      <circle
                        cx={cx - comp.widthMm / 2 + Math.min(1.1, comp.widthMm * 0.16)}
                        cy={cy - comp.heightMm / 2 + Math.min(1.1, comp.heightMm * 0.16)}
                        r={Math.max(0.24, Math.min(0.42, minDim * 0.06))}
                        fill="rgba(226, 232, 240, 0.55)"
                      />
                    )}
                  </g>

                  {/* Absolute-coordinate pin pads */}
                  {comp.pins.map((pin) => {
                    const px = bounds.toSvgX(pin.x);
                    const py = bounds.toSvgY(pin.y);
                    const pinMatchesNet =
                      selection.kind === 'net' && pin.net === selection.name;
                    const pinHighlighted =
                      pinMatchesNet || (isCompSelected && !isUnconnectedNet(pin.net));
                    const pinColor = pinMatchesNet
                      ? selectedNet?.color ?? '#4f8ff7'
                      : isCompSelected
                        ? netByName.get(pin.net)?.color ?? '#d4af37'
                        : '#b79753';
                    return (
                      <circle
                        key={`${comp.ref}-${pin.num}`}
                        cx={px}
                        cy={py}
                        r={pinHighlighted ? 0.44 : 0.26}
                        fill={pinColor}
                        stroke={pinHighlighted ? 'rgba(255,255,255,0.85)' : 'rgba(0,0,0,0.4)'}
                        strokeWidth={pinHighlighted ? 0.12 : 0.05}
                      />
                    );
                  })}

                  {/* Refdes label (kept upright for quick scanning) */}
                  <text
                    x={cx}
                    y={cy}
                    textAnchor="middle"
                    dominantBaseline="central"
                    fill={
                      highlighted
                        ? '#f8fafc'
                        : comp.category === 'mcu' || comp.category === 'connector'
                          ? 'rgba(241, 245, 249, 0.92)'
                          : 'rgba(226, 232, 240, 0.78)'
                    }
                    fontSize={fontSize}
                    fontWeight={highlighted || comp.category === 'mcu' ? 700 : 600}
                    className="pcb-svg-label"
                    pointerEvents="none"
                  >
                    {comp.ref}
                  </text>
                </g>
              );
            })}
          </g>
        )}
      </svg>

      {/* Subtle zoom & board metadata overlay */}
      <div className="pcb-viewport-hud-top">
        <span className="pcb-board-dims">
          {data.board.widthMm.toFixed(1)} × {data.board.heightMm.toFixed(1)} mm · {data.board.layers}L
        </span>
        <div className="pcb-zoom-controls">
          <button
            type="button"
            className="pcb-icon-btn"
            onClick={() => adjustZoom(1 / 1.25)}
            title="Zoom out"
            aria-label="Zoom out"
          >
            <ZoomOut size={12} />
          </button>
          <button
            type="button"
            className="pcb-icon-btn"
            onClick={() => adjustZoom(1.25)}
            title="Zoom in"
            aria-label="Zoom in"
          >
            <ZoomIn size={12} />
          </button>
          {(view.zoom !== 1 || view.panX !== 0 || view.panY !== 0) && (
            <button
              type="button"
              className="pcb-icon-btn"
              onClick={resetView}
              title="Reset zoom"
              aria-label="Reset zoom"
            >
              <RotateCcw size={11} />
            </button>
          )}
        </div>
      </div>

      {/* Hover status strip */}
      <div className="pcb-viewport-hud-bottom">
        {hoverInfo ? (
          <span className="pcb-hover-pill">
            {hoverInfo.accent && (
              <span className="pcb-dot" style={{ background: hoverInfo.accent }} />
            )}
            <strong>{hoverInfo.label}</strong>
            {hoverInfo.detail && <span className="pcb-hover-detail">{hoverInfo.detail}</span>}
          </span>
        ) : (
          <span className="pcb-hint-text">
            {isIsolated
              ? 'Click empty area or Show All to clear isolation'
              : 'Click a part or trace to isolate · Scroll to zoom'}
          </span>
        )}
      </div>
    </div>
  );

  const renderLayerBar = () => (
    <div className="pcb-layer-bar" role="group" aria-label="PCB layer visibility">
      <button
        type="button"
        className={`pcb-pill-btn ${layers.topCu ? 'active' : ''}`}
        onClick={() => toggleLayer('topCu')}
        aria-pressed={layers.topCu}
      >
        <span className="pcb-layer-swatch pcb-swatch-fcu" />
        <span>Top (F.Cu)</span>
      </button>
      <button
        type="button"
        className={`pcb-pill-btn ${layers.bottomCu ? 'active' : ''}`}
        onClick={() => toggleLayer('bottomCu')}
        aria-pressed={layers.bottomCu}
      >
        <span className="pcb-layer-swatch pcb-swatch-bcu" />
        <span>Bottom (B.Cu)</span>
      </button>
      <button
        type="button"
        className={`pcb-pill-btn ${layers.parts ? 'active' : ''}`}
        onClick={() => toggleLayer('parts')}
        aria-pressed={layers.parts}
      >
        <span>Parts</span>
      </button>
      <button
        type="button"
        className={`pcb-pill-btn ${layers.keepout ? 'active' : ''}`}
        onClick={() => toggleLayer('keepout')}
        aria-pressed={layers.keepout}
      >
        <span>Keepout</span>
      </button>

      {isIsolated && (
        <button
          type="button"
          className="pcb-pill-btn pcb-reset-btn"
          onClick={clearSelection}
        >
          <RotateCcw size={11} />
          <span>Show All</span>
        </button>
      )}
    </div>
  );

  const renderInspectorCard = () => {
    if (selectedComponent) {
      const amazonQuery = `${selectedComponent.name} ${selectedComponent.value}`.trim();
      const lcscQuery = (selectedComponent.lcsc || selectedComponent.name).trim();
      const amazonUrl = `https://www.amazon.com/s?k=${encodeURIComponent(amazonQuery)}`;
      const lcscUrl = `https://www.lcsc.com/search?q=${encodeURIComponent(lcscQuery)}`;

      return (
        <div className="pcb-inspector-card">
          <div className="pcb-inspector-head">
            <div className="pcb-inspector-title-group">
              <span className="pcb-ref-badge">{selectedComponent.ref}</span>
              <span className="pcb-inspector-title">{selectedComponent.name}</span>
            </div>
            <button
              type="button"
              className="pcb-icon-btn"
              onClick={clearSelection}
              title="Clear selection"
              aria-label="Clear selection"
            >
              <X size={12} />
            </button>
          </div>

          {selectedComponent.description && (
            <div className="pcb-inspector-desc">{selectedComponent.description}</div>
          )}

          <div className="pcb-kv-grid">
            <div className="pcb-kv">
              <span className="pcb-kv-label">Value</span>
              <span className="pcb-kv-val">{selectedComponent.value || '—'}</span>
            </div>
            <div className="pcb-kv">
              <span className="pcb-kv-label">Footprint</span>
              <span className="pcb-kv-val" title={selectedComponent.footprint}>
                {selectedComponent.footprint}
              </span>
            </div>
            <div className="pcb-kv">
              <span className="pcb-kv-label">LCSC</span>
              <span className="pcb-kv-val pcb-kv-copy">
                <span>{selectedComponent.lcsc || '—'}</span>
                {selectedComponent.lcsc && (
                  <button
                    type="button"
                    className="pcb-copy-btn"
                    onClick={() => handleCopyLcsc(selectedComponent.lcsc)}
                    title="Copy LCSC part number"
                    aria-label="Copy LCSC part number"
                  >
                    {copiedLcsc === selectedComponent.lcsc ? <Check size={10} /> : <Copy size={10} />}
                  </button>
                )}
              </span>
            </div>
            <div className="pcb-kv">
              <span className="pcb-kv-label">Position</span>
              <span className="pcb-kv-val">
                ({formatCoord(selectedComponent.x)}, {formatCoord(selectedComponent.y)}) mm · {selectedComponent.layer}
              </span>
            </div>
            <div className="pcb-kv">
              <span className="pcb-kv-label">3D Size</span>
              <span
                className="pcb-kv-val pcb-tabular"
                title={
                  selectedComponent.zHeightMm !== undefined
                    ? `${selectedComponent.widthMm} × ${selectedComponent.heightMm} × ${selectedComponent.zHeightMm} mm`
                    : `${selectedComponent.widthMm} × ${selectedComponent.heightMm} mm`
                }
              >
                {selectedComponent.zHeightMm !== undefined
                  ? `${selectedComponent.widthMm} × ${selectedComponent.heightMm} × ${selectedComponent.zHeightMm} mm`
                  : `${selectedComponent.widthMm} × ${selectedComponent.heightMm} mm`}
              </span>
            </div>
            <div className="pcb-kv">
              <span className="pcb-kv-label">Top Z</span>
              <span className="pcb-kv-val pcb-tabular">
                {selectedComponent.topZMm !== undefined ? `${selectedComponent.topZMm} mm` : '—'}
              </span>
            </div>
          </div>

          {selectedComponent.keepoutNote && (
            <div className="pcb-keepout-badge" role="note">
              <AlertTriangle size={11} />
              <span>{selectedComponent.keepoutNote}</span>
            </div>
          )}

          <div className="pcb-buy-row" aria-label="Buy component">
            <a
              className="pcb-buy-link pcb-buy-link-primary"
              href={amazonUrl}
              target="_blank"
              rel="noopener noreferrer"
            >
              <span>Amazon</span>
              <ExternalLink size={10} />
            </a>
            <a
              className="pcb-buy-link"
              href={lcscUrl}
              target="_blank"
              rel="noopener noreferrer"
            >
              <span>LCSC</span>
              <ExternalLink size={10} />
            </a>
          </div>

          {selectedComponent.pins.length > 0 && (
            <div className="pcb-pinout-wrap">
              <div className="pcb-subhead">
                <span>Pinout</span>
                <span className="pcb-subhead-hint">Click net to isolate</span>
              </div>
              <div className="pcb-pinout-scroll">
                <table className="pcb-pinout-table">
                  <thead>
                    <tr>
                      <th>Pin</th>
                      <th>Name</th>
                      <th>Net</th>
                    </tr>
                  </thead>
                  <tbody>
                    {selectedComponent.pins.map((pin) => {
                      const netObj = netByName.get(pin.net);
                      const disabled = isUnconnectedNet(pin.net);
                      return (
                        <tr key={`${pin.num}-${pin.name}`}>
                          <td className="pcb-pin-num">{pin.num}</td>
                          <td className="pcb-pin-name">{pin.name}</td>
                          <td>
                            {disabled ? (
                              <span className="pcb-net-nc">{pin.net || 'NC'}</span>
                            ) : (
                              <button
                                type="button"
                                className="pcb-net-link"
                                onClick={() => selectNet(pin.net)}
                                title={`Isolate net ${pin.net}`}
                              >
                                <span
                                  className="pcb-dot"
                                  style={{ background: netObj?.color ?? '#60a5fa' }}
                                />
                                <span>{pin.net}</span>
                              </button>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      );
    }

    if (selectedNet) {
      const netTraces = tracesByNet.get(selectedNet.name) ?? [];
      const netVias = viasByNet.get(selectedNet.name) ?? [];
      const totalLen = buildNetPathLengthMm(netTraces);
      const connectedRefs = Array.from(componentsByNet.get(selectedNet.name) ?? []);
      return (
        <div className="pcb-inspector-card">
          <div className="pcb-inspector-head">
            <div className="pcb-inspector-title-group">
              <span className="pcb-dot pcb-dot-lg" style={{ background: selectedNet.color }} />
              <span className="pcb-inspector-title pcb-mono-title">{selectedNet.name}</span>
              <span className="pcb-kind-badge">{NET_KIND_LABELS[selectedNet.kind]}</span>
            </div>
            <button
              type="button"
              className="pcb-icon-btn"
              onClick={clearSelection}
              title="Clear selection"
              aria-label="Clear selection"
            >
              <X size={12} />
            </button>
          </div>

          {selectedNet.description && (
            <div className="pcb-inspector-desc">{selectedNet.description}</div>
          )}

          <div className="pcb-kv-grid pcb-kv-grid-3">
            <div className="pcb-kv">
              <span className="pcb-kv-label">Traces</span>
              <span className="pcb-kv-val">{netTraces.length}</span>
            </div>
            <div className="pcb-kv">
              <span className="pcb-kv-label">Vias</span>
              <span className="pcb-kv-val">{netVias.length}</span>
            </div>
            <div className="pcb-kv">
              <span className="pcb-kv-label">Length</span>
              <span className="pcb-kv-val">{totalLen.toFixed(1)} mm</span>
            </div>
          </div>

          <div className="pcb-connected-wrap">
            <div className="pcb-subhead">
              <span>Connected Components ({connectedRefs.length})</span>
            </div>
            <div className="pcb-chip-list">
              {connectedRefs.map((ref) => {
                const c = componentByRef.get(ref);
                return (
                  <button
                    key={ref}
                    type="button"
                    className="pcb-comp-chip"
                    onClick={() => selectComponent(ref)}
                    title={c ? `${c.ref}: ${c.name} (${c.value})` : ref}
                  >
                    <span className="pcb-comp-chip-ref">{ref}</span>
                    {c && <span className="pcb-comp-chip-val">{c.value}</span>}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      );
    }

    return null;
  };

  const renderBrowserPanel = (isWide: boolean) => (
    <div className={`pcb-browser ${isWide ? 'pcb-browser-wide' : ''}`}>
      {/* Tabs */}
      <div className="pcb-tabs" role="tablist" aria-label="PCB browser">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'components'}
          className={`pcb-tab ${activeTab === 'components' ? 'active' : ''}`}
          onClick={() => setActiveTab('components')}
        >
          <Cpu size={12} />
          <span>Components</span>
          <span className="pcb-tab-count">{data.components.length}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'nets'}
          className={`pcb-tab ${activeTab === 'nets' ? 'active' : ''}`}
          onClick={() => setActiveTab('nets')}
        >
          <GitBranch size={12} />
          <span>Paths (Nets)</span>
          <span className="pcb-tab-count">{data.nets.length}</span>
        </button>
      </div>

      {/* Inline inspector card when something is isolated */}
      {renderInspectorCard()}

      {/* Search & filter row */}
      <div className="pcb-search-row">
        <Search size={12} className="pcb-search-icon" />
        <input
          type="text"
          className="pcb-search-input"
          placeholder={
            activeTab === 'components'
              ? 'Filter refdes, value, footprint, LCSC…'
              : 'Filter net name, component…'
          }
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
        />
        {searchQuery && (
          <button
            type="button"
            className="pcb-search-clear"
            onClick={() => setSearchQuery('')}
            aria-label="Clear filter"
          >
            <X size={11} />
          </button>
        )}
      </div>

      {activeTab === 'components' ? (
        <>
          <form className="pcb-lcsc-lookup" onSubmit={handleLcscLookup}>
            <input
              type="text"
              className="pcb-lcsc-input"
              placeholder="Lookup LCSC # (e.g. C2913202)"
              aria-label="Lookup LCSC part number"
              value={lcscQuery}
              onChange={(e) => setLcscQuery(e.target.value)}
            />
            <button
              type="submit"
              className="pcb-lcsc-btn"
              disabled={lcscLoading || !lcscQuery.trim()}
            >
              {lcscLoading ? <Loader2 size={11} className="pcb-spin" /> : null}
              <span>Lookup</span>
            </button>
          </form>

          {(lcscResult || lcscError) && (
            <div className={`pcb-lcsc-result ${lcscResult?.ok ? '' : 'pcb-lcsc-result-warn'}`}>
              <div className="pcb-lcsc-result-head">
                <span className="pcb-lcsc-result-title">
                  {lcscResult?.lcsc && (
                    <span className="pcb-ref-badge">{lcscResult.lcsc}</span>
                  )}
                  <span className="pcb-lcsc-name">
                    {lcscResult?.title || (lcscError ? 'Lookup unavailable' : 'Part')}
                  </span>
                </span>
                <button
                  type="button"
                  className="pcb-icon-btn"
                  onClick={() => {
                    setLcscResult(null);
                    setLcscError(null);
                  }}
                  title="Dismiss lookup result"
                  aria-label="Dismiss lookup result"
                >
                  <X size={11} />
                </button>
              </div>
              {lcscResult?.ok && (
                <div className="pcb-kv-grid">
                  <div className="pcb-kv">
                    <span className="pcb-kv-label">Package</span>
                    <span className="pcb-kv-val" title={lcscResult.package || undefined}>
                      {lcscResult.package || '—'}
                    </span>
                  </div>
                  <div className="pcb-kv">
                    <span className="pcb-kv-label">L × W × H</span>
                    <span className="pcb-kv-val pcb-tabular">
                      {lcscResult.dimensionsMm?.label || '—'}
                    </span>
                  </div>
                </div>
              )}
              {lcscError && <div className="pcb-lcsc-err-text">{lcscError}</div>}
              {lcscResult && (
                <div className="pcb-buy-row">
                  <a
                    className="pcb-buy-link pcb-buy-link-primary"
                    href={lcscResult.amazonUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    <span>Amazon</span>
                    <ExternalLink size={10} />
                  </a>
                  <a
                    className="pcb-buy-link"
                    href={lcscResult.lcscUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    <span>LCSC</span>
                    <ExternalLink size={10} />
                  </a>
                </div>
              )}
            </div>
          )}

          <div className="pcb-filter-chips">
            <button
              type="button"
              className={`pcb-filter-chip ${categoryFilter === 'all' ? 'active' : ''}`}
              onClick={() => setCategoryFilter('all')}
            >
              All
            </button>
            {availableCategories.map((cat) => (
              <button
                key={cat}
                type="button"
                className={`pcb-filter-chip ${categoryFilter === cat ? 'active' : ''}`}
                onClick={() => setCategoryFilter(cat)}
              >
                {CATEGORY_LABELS[cat]}
              </button>
            ))}
          </div>

          <div className="pcb-list">
            {filteredComponents.length === 0 ? (
              <div className="pcb-list-empty">No matching components.</div>
            ) : (
              filteredComponents.map((comp) => {
                const isSelected =
                  selection.kind === 'component' && selection.ref === comp.ref;
                const isInNet =
                  selection.kind === 'net' && (netConnectedRefs?.has(comp.ref) ?? false);
                return (
                  <button
                    key={comp.ref}
                    type="button"
                    className={`pcb-list-row ${isSelected ? 'selected' : ''} ${
                      isInNet ? 'related' : ''
                    }`}
                    onClick={() => selectComponent(comp.ref)}
                  >
                    <span className="pcb-row-ref">{comp.ref}</span>
                    <span className="pcb-row-main">
                      <span className="pcb-row-name">{comp.name}</span>
                      <span className="pcb-row-meta">
                        {comp.value} · {comp.footprint}
                      </span>
                    </span>
                    <span className="pcb-row-layer">{comp.layer}</span>
                  </button>
                );
              })
            )}
          </div>
        </>
      ) : (
        <>
          <div className="pcb-filter-chips">
            <button
              type="button"
              className={`pcb-filter-chip ${netKindFilter === 'all' ? 'active' : ''}`}
              onClick={() => setNetKindFilter('all')}
            >
              All
            </button>
            {availableNetKinds.map((kind) => (
              <button
                key={kind}
                type="button"
                className={`pcb-filter-chip ${netKindFilter === kind ? 'active' : ''}`}
                onClick={() => setNetKindFilter(kind)}
              >
                {NET_KIND_LABELS[kind]}
              </button>
            ))}
          </div>

          <div className="pcb-list">
            {filteredNets.length === 0 ? (
              <div className="pcb-list-empty">No matching copper paths.</div>
            ) : (
              filteredNets.map((net) => {
                const isSelected = selection.kind === 'net' && selection.name === net.name;
                const isOnComp =
                  selection.kind === 'component' && (activeNetNames?.has(net.name) ?? false);
                const traceCount = tracesByNet.get(net.name)?.length ?? 0;
                const viaCount = viasByNet.get(net.name)?.length ?? 0;
                return (
                  <button
                    key={net.name}
                    type="button"
                    className={`pcb-list-row ${isSelected ? 'selected' : ''} ${
                      isOnComp ? 'related' : ''
                    }`}
                    onClick={() => selectNet(net.name)}
                  >
                    <span className="pcb-dot" style={{ background: net.color }} />
                    <span className="pcb-row-main">
                      <span className="pcb-row-name pcb-row-net">{net.name}</span>
                      <span className="pcb-row-meta">
                        {NET_KIND_LABELS[net.kind]} · {traceCount}{' '}
                        {traceCount === 1 ? 'trace' : 'traces'}
                        {viaCount > 0 ? ` · ${viaCount} ${viaCount === 1 ? 'via' : 'vias'}` : ''}
                      </span>
                    </span>
                    <span className="pcb-row-count">{net.components.length}p</span>
                  </button>
                );
              })
            )}
          </div>
        </>
      )}
    </div>
  );

  const explorerBody = (isWide: boolean) => (
    <div className={`pcb-explorer ${isWide ? 'pcb-explorer-wide' : ''}`}>
      <div className="pcb-explorer-head">
        <div className="pcb-head-title">
          <Cpu size={13} />
          <span>{data.board.name || boardTitle || 'PCB Layout'}</span>
          {data.board.revision && (
            <span className="pcb-rev-tag">{data.board.revision}</span>
          )}
        </div>
        <button
          type="button"
          className="pcb-expand-btn"
          onClick={() => setExpanded((v) => !v)}
          title={isWide ? 'Collapse explorer (Esc)' : 'Expand PCB explorer'}
        >
          {isWide ? <Minimize2 size={12} /> : <Maximize2 size={12} />}
          <span>{isWide ? 'Collapse' : 'Expand'}</span>
        </button>
      </div>

      {renderLayerBar()}

      <div className={`pcb-workspace ${isWide ? 'pcb-workspace-wide' : ''}`}>
        {renderSvgViewport(isWide)}
        {renderBrowserPanel(isWide)}
      </div>
    </div>
  );

  if (expanded) {
    return (
      <>
        <div className="pcb-explorer pcb-explorer-placeholder">
          <div className="pcb-explorer-head">
            <div className="pcb-head-title">
              <Cpu size={13} />
              <span>{data.board.name || boardTitle || 'PCB Layout'}</span>
            </div>
            <button
              type="button"
              className="pcb-expand-btn"
              onClick={() => setExpanded(false)}
            >
              <Minimize2 size={12} />
              <span>Restore</span>
            </button>
          </div>
          <div className="pcb-status-box">Open in expanded view.</div>
        </div>
        {createPortal(
          <div
            className="pcb-expand-backdrop modal-backdrop"
            role="dialog"
            aria-modal="true"
            aria-label={`${data.board.name} PCB Explorer`}
            onClick={(e) => {
              if (e.target === e.currentTarget) setExpanded(false);
            }}
          >
            <div className="pcb-expand-modal">{explorerBody(true)}</div>
          </div>,
          document.body,
        )}
      </>
    );
  }

  return explorerBody(false);
};
