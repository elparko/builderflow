import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { GLTFLoader, type GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { Ruler } from 'lucide-react';
import type { AnnotationPin, AssemblyPart, DesignRevision, UiControlState } from '../types';
import { buildPcb3DGroup, type Pcb3DGroup, type PcbHighlightDetail } from './Pcb3DOverlay';
import type { PcbLayoutData } from './PcbBoardExplorer';

export interface PendingPinDraft {
  partId?: string;
  positionMm: [number, number, number];
  normal?: [number, number, number];
}

export interface Viewport3DProps {
  projectId?: string;
  revision?: DesignRevision;
  uiState: UiControlState;
  selectedPartId?: string;
  hiddenParts: Record<string, boolean>;
  annotations: AnnotationPin[];
  pinMode: boolean;
  pendingPin?: PendingPinDraft | null;
  onUiPatch: (patch: Partial<UiControlState>) => void;
  onSelectPart: (partId?: string) => void;
  onDropPin: (draft: PendingPinDraft) => void;
}

interface PartNodeEntry {
  object: THREE.Object3D;
  basePos: THREE.Vector3;
  part: AssemblyPart;
}

interface LeaderDomRefs {
  group: SVGGElement;
  path: SVGPathElement;
  edgeDot: SVGCircleElement;
  anchorHalo: SVGCircleElement;
  anchorDot: SVGCircleElement;
}

interface CameraAnimState {
  active: boolean;
  startTime: number;
  durationMs: number;
  fromPos: THREE.Vector3;
  toPos: THREE.Vector3;
  fromTarget: THREE.Vector3;
  toTarget: THREE.Vector3;
}

interface LabelDragState {
  partId: string;
  pointerId: number;
  startClientX: number;
  startClientY: number;
  origDx: number;
  origDy: number;
  curDx: number;
  curDy: number;
  moved: boolean;
}

interface RawLabelItem {
  id: string;
  label: string;
  role: AssemblyPart['role'];
  ax: number;
  ay: number;
  pillW: number;
  side: 'left' | 'right';
  baseY: number;
}

const ROLE_COLORS: Record<AssemblyPart['role'], string> = {
  printable: '#f59e0b',
  pcb: '#22c55e',
  hardware: '#94a3b8',
  reference: '#38bdf8',
};

const PRESET_DIRS: Record<'iso' | 'top' | 'front' | 'right', THREE.Vector3> = {
  iso: new THREE.Vector3(0.74, 0.58, 0.80).normalize(),
  top: new THREE.Vector3(0, 1.0, 0.008).normalize(),
  front: new THREE.Vector3(0, 0.12, 1.0).normalize(),
  right: new THREE.Vector3(1.0, 0.12, 0).normalize(),
};

const LABEL_HEIGHT = 26;
const LABEL_MIN_GAP = 36; // >= 32px vertical spacing guaranteed
const MAX_GLB_CACHE_ENTRIES = 24;
const DIM_OFFSET_MM = 5;
const DIM_GAP_MM = 0.6;
const DIM_OVERHANG_MM = 1.5;
const DIM_ARROW_LEN_MM = 1.6;
const DIM_ARROW_HALF_W_MM = 0.75;
const DIM_VERTEX_COUNT = 42; // 3 axes × (1 main + 2 ext + 4 arrow prongs) × 2 vertices

// Client-side LRU cache for fetched GLB ArrayBuffers so revision history scrubbing is < 5ms
const glbBufferCache = new Map<string, ArrayBuffer>();

function getCachedGlbBuffer(key: string): ArrayBuffer | undefined {
  const buf = glbBufferCache.get(key);
  if (!buf) return undefined;
  glbBufferCache.delete(key);
  glbBufferCache.set(key, buf);
  return buf;
}

function setCachedGlbBuffer(key: string, buf: ArrayBuffer): void {
  if (glbBufferCache.has(key)) glbBufferCache.delete(key);
  glbBufferCache.set(key, buf);
  while (glbBufferCache.size > MAX_GLB_CACHE_ENTRIES) {
    const oldest = glbBufferCache.keys().next().value;
    if (oldest === undefined) break;
    glbBufferCache.delete(oldest);
  }
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function estimateLabelWidth(label: string, role: AssemblyPart['role']): number {
  const roleTagLen = role === 'printable' ? 5 : role.length;
  return Math.round(clamp(label.length * 6.8 + roleTagLen * 5.8 + 42, 108, 224));
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  return target.isContentEditable;
}

function disposeMaterialTree(
  mat: THREE.Material,
  disposedMaterials: Set<THREE.Material>,
  disposedTextures: Set<THREE.Texture>,
): void {
  if (disposedMaterials.has(mat)) return;
  disposedMaterials.add(mat);
  for (const val of Object.values(mat)) {
    if (val && typeof val === 'object' && (val as THREE.Texture).isTexture) {
      const tex = val as THREE.Texture;
      if (!disposedTextures.has(tex)) {
        disposedTextures.add(tex);
        tex.dispose();
      }
    }
  }
  mat.dispose();
}

function disposeObject3D(root: THREE.Object3D): void {
  const disposedGeometries = new Set<THREE.BufferGeometry>();
  const disposedMaterials = new Set<THREE.Material>();
  const disposedTextures = new Set<THREE.Texture>();

  const collectMaterial = (m: unknown) => {
    if (!m) return;
    if (Array.isArray(m)) {
      for (const item of m) {
        if (item && (item as THREE.Material).isMaterial) {
          disposeMaterialTree(item as THREE.Material, disposedMaterials, disposedTextures);
        }
      }
    } else if ((m as THREE.Material).isMaterial) {
      disposeMaterialTree(m as THREE.Material, disposedMaterials, disposedTextures);
    }
  };

  root.traverse((obj) => {
    const geo = (obj as THREE.Mesh | THREE.Line | THREE.Points).geometry as THREE.BufferGeometry | undefined;
    if (geo && !disposedGeometries.has(geo)) {
      disposedGeometries.add(geo);
      geo.dispose();
    }
    collectMaterial((obj as THREE.Mesh).material);
    if (obj.userData) {
      collectMaterial(obj.userData.originalMaterial);
      collectMaterial(obj.userData.tempMaterial);
      obj.userData.originalMaterial = undefined;
      obj.userData.tempMaterial = undefined;
    }
  });
}

function applyLeaderStyle(
  refs: LeaderDomRefs,
  role: AssemblyPart['role'],
  emphasized: boolean,
): void {
  const color = emphasized ? '#f59e0b' : ROLE_COLORS[role];
  const lineOpacity = emphasized ? '0.92' : '0.46';
  refs.path.setAttribute('stroke', color);
  refs.path.setAttribute('stroke-width', emphasized ? '1.5' : '1');
  refs.path.setAttribute('stroke-opacity', lineOpacity);

  refs.edgeDot.setAttribute('r', emphasized ? '2.2' : '1.7');
  refs.edgeDot.setAttribute('fill', color);
  refs.edgeDot.setAttribute('fill-opacity', emphasized ? '0.95' : '0.7');

  refs.anchorHalo.setAttribute('r', emphasized ? '5.5' : '4');
  refs.anchorHalo.setAttribute('stroke', color);
  refs.anchorHalo.setAttribute('stroke-opacity', emphasized ? '0.7' : '0.35');

  refs.anchorDot.setAttribute('r', emphasized ? '2.8' : '2.1');
  refs.anchorDot.setAttribute('fill', color);
  refs.anchorDot.setAttribute('fill-opacity', emphasized ? '1' : '0.9');
}

export const Viewport3D: React.FC<Viewport3DProps> = React.memo(({
  projectId,
  revision,
  uiState,
  selectedPartId,
  hiddenParts,
  annotations,
  pinMode,
  pendingPin,
  onUiPatch,
  onSelectPart,
  onDropPin,
}) => {
  const activeSelectedPartId = selectedPartId ?? uiState.focusPartId ?? undefined;

  const stageRef = useRef<HTMLDivElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const sceneRef = useRef<THREE.Scene | null>(null);
  const cameraRef = useRef<THREE.PerspectiveCamera | null>(null);
  const controlsRef = useRef<OrbitControls | null>(null);
  const rendererRef = useRef<THREE.WebGLRenderer | null>(null);
  const gltfLoaderRef = useRef<GLTFLoader | null>(null);
  const modelRootRef = useRef<THREE.Group | null>(null);
  const partNodesRef = useRef<Map<string, PartNodeEntry>>(new Map());
  const leaderGroupRef = useRef<THREE.Group | null>(null);
  const leaderLinesRef = useRef<Map<string, THREE.Line>>(new Map());
  const clipPlaneRef = useRef<THREE.Plane>(new THREE.Plane(new THREE.Vector3(0, -1, 0), 300));
  const cutGuideRef = useRef<THREE.LineLoop | null>(null);
  const dimGroupRef = useRef<THREE.Group | null>(null);
  const dimLinesRef = useRef<THREE.LineSegments | null>(null);
  const dimDirtyRef = useRef<boolean>(true);
  const dimStateRef = useRef({
    valid: false,
    midX: new THREE.Vector3(),
    midY: new THREE.Vector3(),
    midZ: new THREE.Vector3(),
    spanX: 0,
    spanY: 0,
    spanZ: 0,
  });
  const scaleFactorRef = useRef<number>(1);
  const framedProjectIdRef = useRef<string | null>(null);
  const loadSeqRef = useRef<number>(0);
  const pcbLayoutRef = useRef<PcbLayoutData | null>(null);
  const pcbOverlayRef = useRef<Pcb3DGroup | null>(null);
  const pcbHighlightRef = useRef<PcbHighlightDetail>({ ref: null, net: null });

  // Imperative DOM element ref maps for 60fps 0-React-re-render overlays
  const labelElsRef = useRef<Map<string, HTMLButtonElement>>(new Map());
  const leaderElsRef = useRef<Map<string, LeaderDomRefs>>(new Map());
  const pinElsRef = useRef<Map<string, HTMLButtonElement>>(new Map());
  const pendingPinElRef = useRef<HTMLDivElement | null>(null);
  const dimPillElsRef = useRef<{
    x: HTMLDivElement | null;
    y: HTMLDivElement | null;
    z: HTMLDivElement | null;
  }>({ x: null, y: null, z: null });
  const domWriteCacheRef = useRef<Map<string, string>>(new Map());

  // Pre-allocated scratch math objects (zero per-frame allocations inside RAF)
  const scratchRef = useRef({
    assemblyBox: new THREE.Box3(),
    partBox: new THREE.Box3(),
    dimBox: new THREE.Box3(),
    vecA: new THREE.Vector3(),
    vecB: new THREE.Vector3(),
  });

  // Smooth animation refs
  const currentExplodeRef = useRef<number>(uiState.explodeFactor ?? 0);
  const targetExplodeRef = useRef<number>(uiState.explodeFactor ?? 0);
  const cameraAnimRef = useRef<CameraAnimState>({
    active: false,
    startTime: 0,
    durationMs: 320,
    fromPos: new THREE.Vector3(),
    toPos: new THREE.Vector3(),
    fromTarget: new THREE.Vector3(),
    toTarget: new THREE.Vector3(),
  });
  const userOrbitingRef = useRef<boolean>(false);
  const orbitStartPosRef = useRef<THREE.Vector3>(new THREE.Vector3());
  const orbitStartTargetRef = useRef<THREE.Vector3>(new THREE.Vector3());
  const canvasPointerDownRef = useRef<{ x: number; y: number } | null>(null);
  const lastPointerDragEndRef = useRef<{ partId: string; moved: boolean; time: number } | null>(null);
  const projectionDirtyRef = useRef<boolean>(true);
  const lastCamStateRef = useRef({ px: NaN, py: NaN, pz: NaN, tx: NaN, ty: NaN, tz: NaN, w: 0, h: 0 });

  // Label measurement & drag refs (zero React state while dragging!)
  const labelWidthMapRef = useRef<Map<string, number>>(new Map());
  const dragRef = useRef<LabelDragState | null>(null);
  const optimisticOffsetsRef = useRef<Record<string, { dx: number; dy: number }>>({});

  // Revision currently mounted in the WebGL scene (swapped atomically with the new GLB for zero flicker)
  const [displayedRevision, setDisplayedRevision] = useState<DesignRevision | undefined>(undefined);
  const [loadingModel, setLoadingModel] = useState(false);
  const [showDimensions, setShowDimensions] = useState(false);

  // Keep latest props accessible inside Three.js RAF loop & listeners
  const latestRef = useRef({
    projectId,
    revision,
    displayedRevision,
    uiState,
    activeSelectedPartId,
    hiddenParts,
    annotations,
    pinMode,
    pendingPin,
    showDimensions,
    onUiPatch,
    onSelectPart,
    onDropPin,
  });
  latestRef.current = {
    projectId,
    revision,
    displayedRevision,
    uiState,
    activeSelectedPartId,
    hiddenParts,
    annotations,
    pinMode,
    pendingPin,
    showDimensions,
    onUiPatch,
    onSelectPart,
    onDropPin,
  };

  // Sync in-place metadata updates (e.g. label or role edited on the already-displayed revision)
  useEffect(() => {
    if (!revision) return;
    setDisplayedRevision((prev) => {
      if (prev && prev.id === revision.id && prev.createdAt === revision.createdAt) {
        return revision;
      }
      return prev;
    });
  }, [revision]);

  // Clear optimistic drag offsets whenever authoritative uiState.labelOffsets updates
  useEffect(() => {
    optimisticOffsetsRef.current = {};
    projectionDirtyRef.current = true;
  }, [uiState.labelOffsets]);

  // Keep target explode synced with uiState.explodeFactor
  useEffect(() => {
    targetExplodeRef.current = clamp(uiState.explodeFactor ?? 0, 0, 1);
    projectionDirtyRef.current = true;
  }, [uiState.explodeFactor]);

  // Mark projection & 3D dimensions dirty when overlay-affecting props change
  useEffect(() => {
    dimDirtyRef.current = true;
    projectionDirtyRef.current = true;
  }, [
    uiState.showLabels,
    uiState.activeDrawer,
    uiState.roleFilter,
    uiState.soloPartId,
    uiState.focusPartId,
    activeSelectedPartId,
    hiddenParts,
    annotations,
    pendingPin,
    displayedRevision,
    showDimensions,
  ]);

  // Helper: clear & dispose cached 3D explode dashed leader lines
  const clear3DLeaders = useCallback(() => {
    const leaderGroup = leaderGroupRef.current;
    if (leaderGroup) {
      while (leaderGroup.children.length > 0) {
        const child = leaderGroup.children[0] as THREE.Line;
        leaderGroup.remove(child);
        if (child.geometry) child.geometry.dispose();
        if (child.material) {
          if (Array.isArray(child.material)) {
            child.material.forEach((m) => m.dispose());
          } else {
            child.material.dispose();
          }
        }
      }
    }
    leaderLinesRef.current.clear();
  }, []);

  // Helper: update part explode positions & reuse 3D dashed leader geometries (0 per-frame GPU allocation)
  const applyExplodeState = useCallback((factor: number) => {
    const scale = scaleFactorRef.current || 1;
    const leaderGroup = leaderGroupRef.current;
    const selectedId = latestRef.current.activeSelectedPartId;

    partNodesRef.current.forEach(({ object, basePos, part }) => {
      const ev = part.explodeVectorMm ?? [0, 0, 0];
      const dx = (ev[0] * factor) / scale;
      const dy = (ev[2] * factor) / scale;
      const dz = (-ev[1] * factor) / scale;
      object.position.set(basePos.x + dx, basePos.y + dy, basePos.z + dz);

      const hasOffset = ev[0] !== 0 || ev[1] !== 0 || ev[2] !== 0;
      const shouldShow = Boolean(leaderGroup && object.visible && factor > 0.02 && hasOffset);

      let line = leaderLinesRef.current.get(part.id);
      if (shouldShow && leaderGroup) {
        if (!line) {
          const positions = new Float32Array(6);
          const geo = new THREE.BufferGeometry();
          geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
          const mat = new THREE.LineDashedMaterial({
            color: ROLE_COLORS[part.role],
            dashSize: 2.4,
            gapSize: 2.2,
            transparent: true,
            opacity: selectedId === part.id ? 0.85 : 0.28,
          });
          line = new THREE.Line(geo, mat);
          leaderGroup.add(line);
          leaderLinesRef.current.set(part.id, line);
        }

        const posAttr = line.geometry.getAttribute('position') as THREE.BufferAttribute;
        const arr = posAttr.array as Float32Array;
        arr[0] = part.centerMm[0];
        arr[1] = part.centerMm[2];
        arr[2] = -part.centerMm[1];
        arr[3] = part.centerMm[0] + ev[0] * factor;
        arr[4] = part.centerMm[2] + ev[2] * factor;
        arr[5] = -part.centerMm[1] - ev[1] * factor;
        posAttr.needsUpdate = true;
        line.computeLineDistances();

        const mat = line.material as THREE.LineDashedMaterial;
        const targetOpacity = selectedId === part.id ? 0.85 : 0.28;
        if (mat.opacity !== targetOpacity) {
          mat.opacity = targetOpacity;
        }
        line.visible = true;
      } else if (line) {
        line.visible = false;
      }
    });

    if (modelRootRef.current) {
      modelRootRef.current.updateMatrixWorld(true);
    }
    dimDirtyRef.current = true;
  }, []);

  // Helper: update live 3D CAD dimension lines & cached midpoints in-place (zero allocations)
  const updateDimensions3D = useCallback(() => {
    const dimGroup = dimGroupRef.current;
    const dimLines = dimLinesRef.current;
    const dimState = dimStateRef.current;
    const {
      showDimensions: isVisible,
      activeSelectedPartId: selId,
      uiState: curUi,
    } = latestRef.current;

    if (!dimGroup || !dimLines) return;
    if (!isVisible || partNodesRef.current.size === 0) {
      dimGroup.visible = false;
      dimState.valid = false;
      return;
    }

    const { dimBox, partBox } = scratchRef.current;
    dimBox.makeEmpty();

    const targetId = selId ?? curUi.soloPartId ?? undefined;
    if (targetId) {
      const targetEntry = partNodesRef.current.get(targetId);
      if (targetEntry) {
        partBox.setFromObject(targetEntry.object);
        if (!partBox.isEmpty()) {
          dimBox.union(partBox);
        }
      }
    }

    if (dimBox.isEmpty()) {
      partNodesRef.current.forEach((entry) => {
        if (!entry.object.visible) return;
        partBox.setFromObject(entry.object);
        if (!partBox.isEmpty()) {
          dimBox.union(partBox);
        }
      });
    }

    if (dimBox.isEmpty()) {
      dimGroup.visible = false;
      dimState.valid = false;
      return;
    }

    const minX = dimBox.min.x;
    const minY = dimBox.min.y;
    const minZ = dimBox.min.z;
    const maxX = dimBox.max.x;
    const maxY = dimBox.max.y;
    const maxZ = dimBox.max.z;

    const spanX = Math.max(0, maxX - minX);
    const spanThreeZ = Math.max(0, maxZ - minZ); // Sculta Y (depth)
    const spanThreeY = Math.max(0, maxY - minY); // Sculta Z (height)

    const off = DIM_OFFSET_MM;
    const gap = DIM_GAP_MM;
    const ov = DIM_OVERHANG_MM;
    const aw = DIM_ARROW_HALF_W_MM;

    const posAttr = dimLines.geometry.getAttribute('position') as THREE.BufferAttribute;
    const arr = posAttr.array as Float32Array;
    let i = 0;
    const seg = (
      x1: number,
      y1: number,
      z1: number,
      x2: number,
      y2: number,
      z2: number,
    ) => {
      arr[i++] = x1;
      arr[i++] = y1;
      arr[i++] = z1;
      arr[i++] = x2;
      arr[i++] = y2;
      arr[i++] = z2;
    };

    // X axis (front-bottom edge: y = minY, z = maxZ + off, minX -> maxX)
    const xLineZ = maxZ + off;
    const xArrow = Math.min(DIM_ARROW_LEN_MM, spanX * 0.25);
    seg(minX, minY, xLineZ, maxX, minY, xLineZ);
    seg(minX, minY, maxZ + gap, minX, minY, xLineZ + ov);
    seg(maxX, minY, maxZ + gap, maxX, minY, xLineZ + ov);
    seg(minX, minY, xLineZ, minX + xArrow, minY, xLineZ - aw);
    seg(minX, minY, xLineZ, minX + xArrow, minY, xLineZ + aw);
    seg(maxX, minY, xLineZ, maxX - xArrow, minY, xLineZ - aw);
    seg(maxX, minY, xLineZ, maxX - xArrow, minY, xLineZ + aw);

    // Z axis in Three.js = Sculta Y / Depth (right-bottom edge: y = minY, x = maxX + off, minZ -> maxZ)
    const zLineX = maxX + off;
    const zArrow = Math.min(DIM_ARROW_LEN_MM, spanThreeZ * 0.25);
    seg(zLineX, minY, minZ, zLineX, minY, maxZ);
    seg(maxX + gap, minY, minZ, zLineX + ov, minY, minZ);
    seg(maxX + gap, minY, maxZ, zLineX + ov, minY, maxZ);
    seg(zLineX, minY, minZ, zLineX - aw, minY, minZ + zArrow);
    seg(zLineX, minY, minZ, zLineX + aw, minY, minZ + zArrow);
    seg(zLineX, minY, maxZ, zLineX - aw, minY, maxZ - zArrow);
    seg(zLineX, minY, maxZ, zLineX + aw, minY, maxZ - zArrow);

    // Y axis in Three.js = Sculta Z / Height (right-back vertical edge: x = maxX + off, z = minZ, minY -> maxY)
    const yLineX = maxX + off;
    const yArrow = Math.min(DIM_ARROW_LEN_MM, spanThreeY * 0.25);
    seg(yLineX, minY, minZ, yLineX, maxY, minZ);
    seg(maxX + gap, minY, minZ, yLineX + ov, minY, minZ);
    seg(maxX + gap, maxY, minZ, yLineX + ov, maxY, minZ);
    seg(yLineX, minY, minZ, yLineX - aw, minY + yArrow, minZ);
    seg(yLineX, minY, minZ, yLineX + aw, minY + yArrow, minZ);
    seg(yLineX, maxY, minZ, yLineX - aw, maxY - yArrow, minZ);
    seg(yLineX, maxY, minZ, yLineX + aw, maxY - yArrow, minZ);

    posAttr.needsUpdate = true;

    dimState.midX.set((minX + maxX) * 0.5, minY, xLineZ);
    dimState.midY.set(zLineX, minY, (minZ + maxZ) * 0.5);
    dimState.midZ.set(yLineX, (minY + maxY) * 0.5, minZ);
    dimState.spanX = spanX;
    dimState.spanY = spanThreeZ; // Sculta Y
    dimState.spanZ = spanThreeY; // Sculta Z
    dimState.valid = true;
    dimGroup.visible = true;
  }, []);

  // Helper: attach procedural 3D PCB detail group to matching `custom_carrier_pcb` node
  const attachPcbOverlayIfMatched = useCallback(
    (nodes: Map<string, PartNodeEntry>, scale: number, activeClipPlanes: THREE.Plane[]) => {
      const layout = pcbLayoutRef.current;
      if (!layout) return null;

      let targetEntry: PartNodeEntry | undefined;
      nodes.forEach((entry) => {
        if (targetEntry) return;
        const p = entry.part;
        if (p.role !== 'pcb') return;
        const matchesId = p.id === 'custom_carrier_pcb';
        const matchesDims =
          Math.abs(p.bboxMm.size[0] - layout.board.widthMm) < 3.0 &&
          Math.abs(p.bboxMm.size[1] - layout.board.heightMm) < 3.0;
        if (matchesId || matchesDims) {
          targetEntry = entry;
        }
      });

      if (!targetEntry) {
        return null;
      }

      // Avoid duplicate overlay on the same node
      const existing = targetEntry.object.getObjectByName('pcb_3d_overlay') as Pcb3DGroup | undefined;
      if (existing) {
        existing.userData.pcbController?.setClippingPlanes(activeClipPlanes);
        existing.userData.pcbController?.applyHighlight(pcbHighlightRef.current);
        return existing;
      }

      // Hide coarse fused GLB proxy meshes so detailed FR-4, copper traces, pads, vias, and 19 components sit cleanly.
      // Note: targetEntry.object itself may be a THREE.Mesh, so setting object.visible = false would either hide child
      // overlay meshes or get overwritten by applyMaterialsToPartNodes (`object.visible = true`), causing green z-fighting!
      // Instead, make the proxy mesh material invisible (visible: false, depthWrite: false) while keeping the node visible.
      targetEntry.object.traverse((child) => {
        if ((child as THREE.Mesh).isMesh && !child.userData.isPcbOverlay) {
          const m = child as THREE.Mesh;
          if (child !== targetEntry!.object) {
            child.visible = false;
          } else {
            m.material = new THREE.MeshBasicMaterial({
              visible: false,
              colorWrite: false,
              depthWrite: false,
            });
            m.castShadow = false;
            m.receiveShadow = false;
          }
          child.userData.hiddenByPcbOverlay = true;
        }
      });

      // Convert Sculta Z-up bboxMm into Three.js Y-up mm Box3 (bottomY = FR-4 underside, e.g. 6.6mm)
      const bb = targetEntry.part.bboxMm;
      const pcbBounds = new THREE.Box3(
        new THREE.Vector3(bb.min[0], bb.min[2], -bb.max[1]),
        new THREE.Vector3(bb.max[0], bb.max[2], -bb.min[1]),
      );

      const overlay = buildPcb3DGroup(layout, pcbBounds, activeClipPlanes, targetEntry.part.id);
      overlay.scale.setScalar(1 / (scale || 1));
      targetEntry.object.add(overlay);
      overlay.userData.pcbController?.applyHighlight(pcbHighlightRef.current);
      return overlay;
    },
    [],
  );

  // Helper: apply visibility, shading, selection highlight, solo isolation, and cutaway plane to a node map
  const applyMaterialsToPartNodes = useCallback(
    (
      nodes: Map<string, PartNodeEntry>,
      curUi: UiControlState,
      curSelectedPartId: string | undefined,
      curHiddenParts: Record<string, boolean>,
    ) => {
      const activeClipPlanes = curUi.cutEnabled ? [clipPlaneRef.current] : [];
      clipPlaneRef.current.constant = curUi.cutHeightMm;

      if (cutGuideRef.current) {
        cutGuideRef.current.visible = Boolean(curUi.cutEnabled);
        cutGuideRef.current.position.y = curUi.cutHeightMm;
      }

      const soloId = curUi.soloPartId ?? undefined;

      nodes.forEach(({ object, part }) => {
        const hiddenByUser = Boolean(curHiddenParts[part.id]);
        const hiddenBySolo = Boolean(soloId && soloId !== part.id);
        const hiddenByFilter =
          (curUi.roleFilter === 'printable' && !part.printable) ||
          (curUi.roleFilter === 'non-printable' && part.printable);

        object.visible = !hiddenByUser && !hiddenBySolo && !hiddenByFilter;

        const isSelected = curSelectedPartId === part.id;
        const dimmed = Boolean(curSelectedPartId && !isSelected);

        const pcbOverlay = object.getObjectByName('pcb_3d_overlay') as Pcb3DGroup | undefined;
        if (pcbOverlay?.userData.pcbController) {
          pcbOverlay.userData.pcbController.setClippingPlanes(activeClipPlanes);
          pcbOverlay.userData.pcbController.setAppearance({
            shading: curUi.shading,
            partSelected: isSelected,
            partDimmed: dimmed,
          });
        }

        object.traverse((child) => {
          if (child.userData.isPcbOverlay || child.userData.isPcbOverlayRoot) return;
          if (!(child as THREE.Mesh).isMesh) return;
          if (child.userData.hiddenByPcbOverlay) return;
          const mesh = child as THREE.Mesh;
          const orig = mesh.userData.originalMaterial as THREE.Material | undefined;

          // Dispose only temporary cloned material (textures remain owned by orig until full model disposal)
          const prevTemp = mesh.userData.tempMaterial as THREE.Material | undefined;
          if (prevTemp && prevTemp !== orig) {
            prevTemp.dispose();
            mesh.userData.tempMaterial = undefined;
          }

          let nextMat: THREE.Material | undefined;
          if (curUi.shading === 'clay') {
            nextMat = new THREE.MeshStandardMaterial({
              color: isSelected ? 0xf59e0b : part.printable ? 0xcfd6e0 : 0x7a9688,
              roughness: 0.72,
              metalness: 0.05,
              transparent: dimmed,
              opacity: dimmed ? 0.34 : 1,
              clippingPlanes: activeClipPlanes,
            });
          } else if (curUi.shading === 'wireframe') {
            nextMat = new THREE.MeshBasicMaterial({
              color: isSelected ? 0xf59e0b : ROLE_COLORS[part.role],
              wireframe: true,
              transparent: dimmed,
              opacity: dimmed ? 0.25 : 0.88,
              clippingPlanes: activeClipPlanes,
            });
          } else if (orig) {
            const mat = (orig as THREE.MeshStandardMaterial).clone();
            mat.clippingPlanes = activeClipPlanes;
            mat.clipShadows = true;
            if (isSelected && mat.emissive) {
              mat.emissive = new THREE.Color(0x6b3508);
              mat.emissiveIntensity = 0.55;
            }
            if (dimmed) {
              mat.transparent = true;
              mat.opacity = 0.3;
            }
            nextMat = mat;
          }

          if (nextMat) {
            mesh.userData.tempMaterial = nextMat;
            mesh.material = nextMat;
          }
        });
      });
    },
    [],
  );

  // Helper: compute target world bounding box for a specific part or whole assembly at targetExplode
  const computeTargetWorldBox = useCallback((focusPartId?: string | null, explodeTarget?: number): THREE.Box3 => {
    const outBox = new THREE.Box3();
    const curFactor = currentExplodeRef.current;
    const tgtFactor = explodeTarget ?? targetExplodeRef.current;
    const deltaFactor = tgtFactor - curFactor;
    const tempBox = new THREE.Box3();
    const shift = new THREE.Vector3();

    const addEntry = (entry: PartNodeEntry) => {
      tempBox.setFromObject(entry.object);
      if (tempBox.isEmpty()) return;
      if (Math.abs(deltaFactor) > 0.0005 && entry.part.explodeVectorMm) {
        const ev = entry.part.explodeVectorMm;
        shift.set(ev[0] * deltaFactor, ev[2] * deltaFactor, -ev[1] * deltaFactor);
        tempBox.translate(shift);
      }
      outBox.union(tempBox);
    };

    if (focusPartId) {
      const entry = partNodesRef.current.get(focusPartId);
      if (entry) {
        addEntry(entry);
        if (!outBox.isEmpty()) return outBox;
      }
    }

    partNodesRef.current.forEach((entry) => {
      if (entry.object.visible) addEntry(entry);
    });

    if (outBox.isEmpty()) {
      partNodesRef.current.forEach((entry) => addEntry(entry));
    }
    return outBox;
  }, []);

  // Smoothly animate camera + controls.target to frame either a part or full assembly
  const animateCameraTo = useCallback(
    (
      preset: UiControlState['cameraPreset'],
      focusPartId?: string | null,
      explodeTarget?: number,
      immediate = false,
    ) => {
      const camera = cameraRef.current;
      const controls = controlsRef.current;
      if (!camera || !controls || partNodesRef.current.size === 0) return;

      const box = computeTargetWorldBox(focusPartId, explodeTarget);
      if (box.isEmpty()) return;

      const center = new THREE.Vector3();
      const size = new THREE.Vector3();
      box.getCenter(center);
      box.getSize(size);

      const isSinglePart = Boolean(focusPartId && partNodesRef.current.has(focusPartId));
      const maxDim = Math.max(size.x, size.y, size.z, isSinglePart ? 24 : 42);
      const dist = isSinglePart ? Math.max(maxDim * 2.25, 68) : Math.max(maxDim * 2.15, 115);

      let dir: THREE.Vector3;
      if (preset !== 'custom') {
        dir = PRESET_DIRS[preset].clone();
      } else {
        const curDir = camera.position.clone().sub(controls.target);
        dir = curDir.lengthSq() > 0.01 ? curDir.normalize() : PRESET_DIRS.iso.clone();
      }

      const toPos = center.clone().addScaledVector(dir, dist);

      if (immediate) {
        cameraAnimRef.current.active = false;
        controls.target.copy(center);
        camera.position.copy(toPos);
        controls.update();
        projectionDirtyRef.current = true;
        return;
      }

      cameraAnimRef.current = {
        active: true,
        startTime: performance.now(),
        durationMs: 320,
        fromPos: camera.position.clone(),
        toPos,
        fromTarget: controls.target.clone(),
        toTarget: center,
      };
    },
    [computeTargetWorldBox],
  );

  // Imperatively project & position perimeter callouts, SVG leaders, and 3D pins (0 React re-renders!)
  const updateOverlaysImperative = useCallback(() => {
    const container = containerRef.current;
    const camera = cameraRef.current;
    if (!container || !camera) return;

    const w = container.clientWidth;
    const h = container.clientHeight;
    if (w < 40 || h < 40) return;

    const {
      uiState: curUi,
      displayedRevision: curRev,
      annotations: curAnn,
      pendingPin: curPending,
    } = latestRef.current;
    const curExplode = currentExplodeRef.current;
    const { assemblyBox, partBox, vecA, vecB } = scratchRef.current;
    const writeCache = domWriteCacheRef.current;

    const hideAllLabels = () => {
      labelElsRef.current.forEach((btn, id) => {
        if (btn.style.display !== 'none') btn.style.display = 'none';
        writeCache.delete(`lbl:${id}`);
      });
      leaderElsRef.current.forEach((refs, id) => {
        if (refs.group.style.display !== 'none') refs.group.style.display = 'none';
        writeCache.delete(`ldr:${id}`);
      });
    };

    // 1. Smart Non-Overlapping Perimeter Callout Labels + SVG Leader Lines
    if (curUi.showLabels && partNodesRef.current.size > 0) {
      assemblyBox.makeEmpty();
      const rawItems: RawLabelItem[] = [];

      // Deduplicate floating 3D labels for symmetrical hardware clusters (e.g. m3_insert_fl/fr/bl/br -> 1 clean label)
      const seenHardwareGroups = new Set<string>();
      partNodesRef.current.forEach(({ object, part }) => {
        if (!object.visible) return;
        partBox.setFromObject(object);
        if (partBox.isEmpty()) return;
        assemblyBox.union(partBox);
        if (part.role === 'hardware') {
          const groupMatch = part.id.match(/^(.+)_(fl|fr|bl|br|[0-9]+)$/i);
          if (groupMatch && latestRef.current.activeSelectedPartId !== part.id && curUi.soloPartId !== part.id) {
            const key = groupMatch[1].toLowerCase();
            if (seenHardwareGroups.has(key)) return;
            seenHardwareGroups.add(key);
          }
        }
        partBox.getCenter(vecA);
        vecA.project(camera);
        if (vecA.z < -1 || vecA.z > 1) return;

        const ax = (vecA.x * 0.5 + 0.5) * w;
        const ay = (-vecA.y * 0.5 + 0.5) * h;
        if (ax < -60 || ax > w + 60 || ay < -60 || ay > h + 60) return;

        // Measure actual button width lazily if not yet cached
        let pillW = labelWidthMapRef.current.get(part.id);
        if (!pillW || pillW <= 40) {
          const btn = labelElsRef.current.get(part.id);
          if (btn) {
            if (btn.style.display === 'none') {
              btn.style.visibility = 'hidden';
              btn.style.display = 'inline-flex';
            }
            const measured = Math.ceil(btn.offsetWidth);
            if (measured > 40) {
              pillW = measured;
              labelWidthMapRef.current.set(part.id, measured);
            }
          }
        }
        if (!pillW || pillW <= 40) {
          pillW = estimateLabelWidth(part.label, part.role);
        }

        rawItems.push({
          id: part.id,
          label: part.label,
          role: part.role,
          ax,
          ay,
          pillW,
          side: 'left',
          baseY: ay,
        });
      });

      if (rawItems.length === 0) {
        hideAllLabels();
      } else {
        // Compute screen-space bounding box of visible 3D assembly from its 8 corners
        let modelMinX = w * 0.35;
        let modelMaxX = w * 0.65;
        if (!assemblyBox.isEmpty()) {
          let minX = Infinity;
          let maxX = -Infinity;
          const bMin = assemblyBox.min;
          const bMax = assemblyBox.max;
          for (let xi = 0; xi < 2; xi++) {
            for (let yi = 0; yi < 2; yi++) {
              for (let zi = 0; zi < 2; zi++) {
                vecB.set(xi ? bMax.x : bMin.x, yi ? bMax.y : bMin.y, zi ? bMax.z : bMin.z);
                vecB.project(camera);
                const sx = (vecB.x * 0.5 + 0.5) * w;
                if (sx < minX) minX = sx;
                if (sx > maxX) maxX = sx;
              }
            }
          }
          if (Number.isFinite(minX) && Number.isFinite(maxX)) {
            modelMinX = clamp(minX, 0, w);
            modelMaxX = clamp(maxX, 0, w);
          }
        }

        const assemblyMidX = (modelMinX + modelMaxX) * 0.5;
        const leftItems: RawLabelItem[] = [];
        const rightItems: RawLabelItem[] = [];
        const centerItems: RawLabelItem[] = [];

        for (const item of rawItems) {
          if (item.ax < assemblyMidX - 16) {
            item.side = 'left';
            leftItems.push(item);
          } else if (item.ax > assemblyMidX + 16) {
            item.side = 'right';
            rightItems.push(item);
          } else {
            centerItems.push(item);
          }
        }

        centerItems.sort((a, b) => a.ay - b.ay || a.id.localeCompare(b.id));
        for (const item of centerItems) {
          const pickLeft =
            leftItems.length < rightItems.length ||
            (leftItems.length === rightItems.length && item.ax <= assemblyMidX);
          if (pickLeft) {
            item.side = 'left';
            leftItems.push(item);
          } else {
            item.side = 'right';
            rightItems.push(item);
          }
        }

        const topBound = 76;
        const bottomBound = Math.max(topBound + 110, h - 98);
        const leftEdgePad = 18;
        const drawerOpen = Boolean(curUi.activeDrawer && curUi.activeDrawer !== 'none');
        const rightEdgePad = drawerOpen ? Math.min(392, Math.round(w * 0.34)) : 18;

        const tentativeMaxLeftW = leftItems.reduce((acc, it) => Math.max(acc, it.pillW), 140);
        const tentativeMaxRightW = rightItems.reduce((acc, it) => Math.max(acc, it.pillW), 140);
        const leftFreeSpace = modelMinX - 24 - leftEdgePad;
        const rightFreeSpace = w - rightEdgePad - (modelMaxX + 24);

        if (
          rightItems.length > 0 &&
          (drawerOpen || (rightFreeSpace < tentativeMaxRightW && leftFreeSpace > rightFreeSpace))
        ) {
          for (const item of rightItems) {
            item.side = 'left';
            leftItems.push(item);
          }
          rightItems.length = 0;
        } else if (
          !drawerOpen &&
          leftItems.length > 0 &&
          leftFreeSpace < tentativeMaxLeftW &&
          rightFreeSpace > leftFreeSpace
        ) {
          for (const item of leftItems) {
            item.side = 'right';
            rightItems.push(item);
          }
          leftItems.length = 0;
        }

        const maxLeftW = leftItems.reduce((acc, it) => Math.max(acc, it.pillW), 0);
        const maxRightW = rightItems.reduce((acc, it) => Math.max(acc, it.pillW), 0);

        const leftColMax = Math.max(leftEdgePad + maxLeftW, Math.min(w * 0.35, modelMinX - 28));
        const leftColRight = clamp(modelMinX - 30, leftEdgePad + maxLeftW, leftColMax);

        const maxRightLimit = Math.max(leftEdgePad + maxLeftW + 40, w - rightEdgePad);
        const rightColUpper = Math.max(leftEdgePad + 40, maxRightLimit - maxRightW);
        const rightColLower = Math.min(rightColUpper, Math.max(w * 0.62, modelMaxX + 28));
        const rightColLeft = clamp(modelMaxX + 30, rightColLower, rightColUpper);

        const distributeSide = (items: RawLabelItem[]) => {
          items.sort((a, b) => a.ay - b.ay || a.id.localeCompare(b.id));
          if (items.length === 0) return;

          const minY = topBound + LABEL_HEIGHT * 0.5;
          const maxY = bottomBound - LABEL_HEIGHT * 0.5;

          for (const it of items) {
            it.baseY = clamp(it.ay, minY, maxY);
          }
          for (let i = 1; i < items.length; i++) {
            if (items[i].baseY < items[i - 1].baseY + LABEL_MIN_GAP) {
              items[i].baseY = items[i - 1].baseY + LABEL_MIN_GAP;
            }
          }
          const last = items[items.length - 1];
          if (last.baseY > maxY) {
            last.baseY = maxY;
            for (let i = items.length - 2; i >= 0; i--) {
              if (items[i].baseY > items[i + 1].baseY - LABEL_MIN_GAP) {
                items[i].baseY = items[i + 1].baseY - LABEL_MIN_GAP;
              }
            }
          }
          if (items[0].baseY < minY) {
            const avail = Math.max(32, maxY - minY);
            const step = items.length > 1 ? Math.max(32, Math.min(LABEL_MIN_GAP, avail / (items.length - 1))) : 0;
            for (let i = 0; i < items.length; i++) {
              items[i].baseY = minY + i * step;
            }
          }
        };

        distributeSide(leftItems);
        distributeSide(rightItems);

        const activeDrag = dragRef.current;
        const storedOffsets = curUi.labelOffsets ?? {};
        const optOffsets = optimisticOffsetsRef.current;
        const visibleIds = new Set<string>();

        const applyItemToDom = (it: RawLabelItem) => {
          visibleIds.add(it.id);

          let dx = storedOffsets[it.id]?.dx ?? 0;
          let dy = storedOffsets[it.id]?.dy ?? 0;
          if (optOffsets[it.id]) {
            dx = optOffsets[it.id].dx;
            dy = optOffsets[it.id].dy;
          }
          if (activeDrag && activeDrag.partId === it.id && activeDrag.moved) {
            dx = activeDrag.curDx;
            dy = activeDrag.curDy;
          }

          const baseLeft = it.side === 'left' ? leftColRight - it.pillW : rightColLeft;
          const baseTop = it.baseY - LABEL_HEIGHT * 0.5;

          const boxX = Math.round(clamp(baseLeft + dx, 8, Math.max(8, w - it.pillW - 8)));
          const boxY = Math.round(clamp(baseTop + dy, 52, Math.max(52, h - LABEL_HEIGHT - 12)));
          const boxRight = boxX + it.pillW;
          const centerY = boxY + LABEL_HEIGHT * 0.5;

          let edgeX: number;
          let edgeY: number;
          let elbowX: number;
          let elbowY: number;

          if (it.ax >= boxRight + 6) {
            edgeX = boxRight;
            edgeY = centerY;
            elbowX = Math.min(it.ax, boxRight + 14);
            elbowY = centerY;
          } else if (it.ax <= boxX - 6) {
            edgeX = boxX;
            edgeY = centerY;
            elbowX = Math.max(it.ax, boxX - 14);
            elbowY = centerY;
          } else {
            edgeX = clamp(it.ax, boxX + 10, boxRight - 10);
            edgeY = it.ay < centerY ? boxY : boxY + LABEL_HEIGHT;
            elbowX = edgeX;
            elbowY = it.ay < centerY ? Math.max(it.ay, edgeY - 10) : Math.min(it.ay, edgeY + 10);
          }

          const btn = labelElsRef.current.get(it.id);
          if (btn) {
            const transformStr = `translate3d(${boxX}px, ${boxY}px, 0)`;
            if (btn.style.display !== 'inline-flex') btn.style.display = 'inline-flex';
            if (btn.style.visibility !== 'visible') btn.style.visibility = 'visible';
            if (writeCache.get(`lbl:${it.id}`) !== transformStr) {
              btn.style.transform = transformStr;
              writeCache.set(`lbl:${it.id}`, transformStr);
            }
          }

          const leaderRefs = leaderElsRef.current.get(it.id);
          if (leaderRefs) {
            const exStr = edgeX.toFixed(1);
            const eyStr = edgeY.toFixed(1);
            const axStr = it.ax.toFixed(1);
            const ayStr = it.ay.toFixed(1);
            const pathD = `M${exStr},${eyStr} L${elbowX.toFixed(1)},${elbowY.toFixed(1)} L${axStr},${ayStr}`;

            if (leaderRefs.group.style.display === 'none') {
              leaderRefs.group.style.display = '';
            }
            if (writeCache.get(`ldr:${it.id}`) !== pathD) {
              leaderRefs.path.setAttribute('d', pathD);
              leaderRefs.edgeDot.setAttribute('cx', exStr);
              leaderRefs.edgeDot.setAttribute('cy', eyStr);
              leaderRefs.anchorHalo.setAttribute('cx', axStr);
              leaderRefs.anchorHalo.setAttribute('cy', ayStr);
              leaderRefs.anchorDot.setAttribute('cx', axStr);
              leaderRefs.anchorDot.setAttribute('cy', ayStr);
              writeCache.set(`ldr:${it.id}`, pathD);
            }
          }
        };

        for (const it of leftItems) applyItemToDom(it);
        for (const it of rightItems) applyItemToDom(it);

        // Hide any parts that are currently hidden or clipped off-screen
        labelElsRef.current.forEach((btn, id) => {
          if (!visibleIds.has(id)) {
            if (btn.style.display !== 'none') btn.style.display = 'none';
            writeCache.delete(`lbl:${id}`);
          }
        });
        leaderElsRef.current.forEach((refs, id) => {
          if (!visibleIds.has(id)) {
            if (refs.group.style.display !== 'none') refs.group.style.display = 'none';
            writeCache.delete(`ldr:${id}`);
          }
        });
      }
    } else {
      hideAllLabels();
    }

    // 2. Imperatively position 3D Annotation Pins
    if (curRev && curAnn.length > 0) {
      for (const pin of curAnn) {
        if (pin.revisionId !== curRev.id) continue;
        const pinEl = pinElsRef.current.get(pin.id);
        if (!pinEl) continue;

        let ox = 0;
        let oy = 0;
        let oz = 0;
        if (pin.partId) {
          const entry = partNodesRef.current.get(pin.partId);
          const ev = entry?.part.explodeVectorMm;
          if (ev) {
            ox = ev[0] * curExplode;
            oy = ev[2] * curExplode;
            oz = -ev[1] * curExplode;
          }
        }
        vecA.set(pin.positionMm[0] + ox, pin.positionMm[2] + oy, -pin.positionMm[1] + oz);
        vecA.project(camera);
        const visible = vecA.z >= -1 && vecA.z <= 1;
        if (visible) {
          const px = (vecA.x * 0.5 + 0.5) * w;
          const py = (-vecA.y * 0.5 + 0.5) * h;
          const tr = `translate3d(${px.toFixed(1)}px, ${py.toFixed(1)}px, 0) translate(-50%, -50%)`;
          if (pinEl.style.display !== 'grid') pinEl.style.display = 'grid';
          if (writeCache.get(`pin:${pin.id}`) !== tr) {
            pinEl.style.transform = tr;
            writeCache.set(`pin:${pin.id}`, tr);
          }
        } else if (pinEl.style.display !== 'none') {
          pinEl.style.display = 'none';
          writeCache.delete(`pin:${pin.id}`);
        }
      }
    }

    // 3. Imperatively position Pending Pin Draft Marker
    const pendingEl = pendingPinElRef.current;
    if (pendingEl) {
      if (curPending) {
        let ox = 0;
        let oy = 0;
        let oz = 0;
        if (curPending.partId) {
          const entry = partNodesRef.current.get(curPending.partId);
          const ev = entry?.part.explodeVectorMm;
          if (ev) {
            ox = ev[0] * curExplode;
            oy = ev[2] * curExplode;
            oz = -ev[1] * curExplode;
          }
        }
        vecA.set(
          curPending.positionMm[0] + ox,
          curPending.positionMm[2] + oy,
          -curPending.positionMm[1] + oz,
        );
        vecA.project(camera);
        if (vecA.z >= -1 && vecA.z <= 1) {
          const px = (vecA.x * 0.5 + 0.5) * w;
          const py = (-vecA.y * 0.5 + 0.5) * h;
          const tr = `translate3d(${px.toFixed(1)}px, ${py.toFixed(1)}px, 0) translate(-50%, -50%)`;
          if (pendingEl.style.display !== 'grid') pendingEl.style.display = 'grid';
          if (writeCache.get('pending-pin') !== tr) {
            pendingEl.style.transform = tr;
            writeCache.set('pending-pin', tr);
          }
        } else if (pendingEl.style.display !== 'none') {
          pendingEl.style.display = 'none';
          writeCache.delete('pending-pin');
        }
      } else if (pendingEl.style.display !== 'none') {
        pendingEl.style.display = 'none';
        writeCache.delete('pending-pin');
      }
    }

    // 4. Imperatively project Live 3D Dimension Pills (0 React re-renders)
    const dimState = dimStateRef.current;
    const dimEls = dimPillElsRef.current;
    const projectDimPill = (
      axis: 'x' | 'y' | 'z',
      el: HTMLDivElement | null,
      worldPos: THREE.Vector3,
      spanMm: number,
    ) => {
      if (!el) return;
      if (!latestRef.current.showDimensions || !dimState.valid) {
        if (el.style.display !== 'none') el.style.display = 'none';
        writeCache.delete(`dim:${axis}`);
        return;
      }
      vecA.copy(worldPos).project(camera);
      if (vecA.z >= -1 && vecA.z <= 1) {
        const px = (vecA.x * 0.5 + 0.5) * w;
        const py = (-vecA.y * 0.5 + 0.5) * h;
        const tr = `translate3d(${px.toFixed(1)}px, ${py.toFixed(1)}px, 0) translate(-50%, -50%)`;
        if (el.style.display !== 'inline-flex') el.style.display = 'inline-flex';
        if (writeCache.get(`dim:${axis}`) !== tr) {
          el.style.transform = tr;
          writeCache.set(`dim:${axis}`, tr);
        }
        const valText = `${spanMm.toFixed(1)} mm`;
        const valKey = `dimtxt:${axis}`;
        if (writeCache.get(valKey) !== valText) {
          const valSpan = el.querySelector<HTMLElement>('[data-role="dim-val"]');
          if (valSpan) valSpan.textContent = valText;
          writeCache.set(valKey, valText);
        }
      } else if (el.style.display !== 'none') {
        el.style.display = 'none';
        writeCache.delete(`dim:${axis}`);
      }
    };
    projectDimPill('x', dimEls.x, dimState.midX, dimState.spanX);
    projectDimPill('y', dimEls.y, dimState.midY, dimState.spanY);
    projectDimPill('z', dimEls.z, dimState.midZ, dimState.spanZ);
  }, []);

  // Run an immediate synchronous layout pass whenever rendered parts/pins/visibility mount so frame 1 is exact
  useLayoutEffect(() => {
    domWriteCacheRef.current.clear();
    updateDimensions3D();
    dimDirtyRef.current = false;
    updateOverlaysImperative();
  }, [
    displayedRevision,
    uiState.showLabels,
    uiState.activeDrawer,
    uiState.soloPartId,
    uiState.roleFilter,
    hiddenParts,
    activeSelectedPartId,
    annotations,
    pendingPin,
    showDimensions,
    updateDimensions3D,
    updateOverlaysImperative,
  ]);

  // Initialize Three.js scene, studio lighting, Elegoo Centauri 2 256mm bed & 60fps RAF loop
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const scene = new THREE.Scene();
    sceneRef.current = scene;

    const camera = new THREE.PerspectiveCamera(
      40,
      Math.max(1, container.clientWidth) / Math.max(1, container.clientHeight),
      0.5,
      2500,
    );
    camera.position.set(115, 92, 130);
    cameraRef.current = camera;

    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.setSize(container.clientWidth, container.clientHeight);
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.12;
    renderer.localClippingEnabled = true;
    container.appendChild(renderer.domElement);
    rendererRef.current = renderer;

    gltfLoaderRef.current = new GLTFLoader();

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.target.set(0, 14, 0);
    controls.update();
    controlsRef.current = controls;

    // Cancel camera preset animation if user manually orbits or zooms
    const onControlStart = () => {
      userOrbitingRef.current = true;
      orbitStartPosRef.current.copy(camera.position);
      orbitStartTargetRef.current.copy(controls.target);
      cameraAnimRef.current.active = false;
    };
    const onControlEnd = () => {
      if (userOrbitingRef.current) {
        userOrbitingRef.current = false;
        const moved =
          camera.position.distanceTo(orbitStartPosRef.current) > 0.5 ||
          controls.target.distanceTo(orbitStartTargetRef.current) > 0.5;
        if (moved && latestRef.current.uiState.cameraPreset !== 'custom') {
          latestRef.current.onUiPatch({ cameraPreset: 'custom' });
        }
      }
    };
    controls.addEventListener('start', onControlStart);
    controls.addEventListener('end', onControlEnd);

    // Industrial studio lighting rig
    const hemi = new THREE.HemisphereLight(0xf1f5f9, 0x1b2029, 0.92);
    scene.add(hemi);

    const key = new THREE.DirectionalLight(0xfff8ef, 1.48);
    key.position.set(145, 215, 125);
    scene.add(key);

    const rim = new THREE.DirectionalLight(0x93c5fd, 0.58);
    rim.position.set(-155, 95, -145);
    scene.add(rim);

    const fill = new THREE.DirectionalLight(0xfde68a, 0.28);
    fill.position.set(0, -85, 95);
    scene.add(fill);

    // Refined Elegoo Centauri 2 256×256×256mm PEI build plate + subtle build envelope
    const bedGroup = new THREE.Group();

    const plateGeo = new THREE.PlaneGeometry(256, 256);
    const plateMat = new THREE.MeshStandardMaterial({
      color: 0x14181f,
      roughness: 0.88,
      metalness: 0.14,
      side: THREE.FrontSide,
    });
    const plate = new THREE.Mesh(plateGeo, plateMat);
    plate.rotation.x = -Math.PI / 2;
    plate.position.y = -0.18;
    bedGroup.add(plate);

    const plateBoxGeo = new THREE.BoxGeometry(256, 0.2, 256);
    const plateRimGeo = new THREE.EdgesGeometry(plateBoxGeo);
    plateBoxGeo.dispose();
    const plateRimMat = new THREE.LineBasicMaterial({
      color: 0x475569,
      transparent: true,
      opacity: 0.42,
      depthWrite: false,
    });
    const plateRim = new THREE.LineSegments(plateRimGeo, plateRimMat);
    plateRim.position.y = -0.1;
    bedGroup.add(plateRim);

    const grid = new THREE.GridHelper(256, 16, 0x333d4e, 0x1f2530);
    grid.position.y = -0.05;
    const gridMats = Array.isArray(grid.material) ? grid.material : [grid.material];
    for (const mat of gridMats) {
      mat.depthWrite = false;
    }
    bedGroup.add(grid);

    const volBoxGeo = new THREE.BoxGeometry(256, 256, 256);
    const borderGeo = new THREE.EdgesGeometry(volBoxGeo);
    volBoxGeo.dispose();
    const borderMat = new THREE.LineBasicMaterial({
      color: 0x475569,
      transparent: true,
      opacity: 0.16,
      depthWrite: false,
    });
    const volumeBox = new THREE.LineSegments(borderGeo, borderMat);
    volumeBox.position.y = 128;
    bedGroup.add(volumeBox);

    const axes = new THREE.AxesHelper(22);
    axes.position.set(-124, 0.2, 124);
    bedGroup.add(axes);

    scene.add(bedGroup);

    // Subtle visual cutaway plane hairline outline
    const cutRingPts = [
      new THREE.Vector3(-128, 0, -128),
      new THREE.Vector3(128, 0, -128),
      new THREE.Vector3(128, 0, 128),
      new THREE.Vector3(-128, 0, 128),
    ];
    const cutGuideGeo = new THREE.BufferGeometry().setFromPoints(cutRingPts);
    const cutGuideMat = new THREE.LineBasicMaterial({
      color: 0xf59e0b,
      transparent: true,
      opacity: 0.45,
    });
    const cutGuide = new THREE.LineLoop(cutGuideGeo, cutGuideMat);
    cutGuide.visible = false;
    scene.add(cutGuide);
    cutGuideRef.current = cutGuide;

    const leaderGroup = new THREE.Group();
    scene.add(leaderGroup);
    leaderGroupRef.current = leaderGroup;

    // Live 3D CAD Dimension Lines Group (precision blue, always readable through geometry)
    const dimGroup = new THREE.Group();
    dimGroup.name = 'cad_dimensions_group';
    dimGroup.visible = false;
    const dimGeo = new THREE.BufferGeometry();
    dimGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(DIM_VERTEX_COUNT * 3), 3));
    const dimMat = new THREE.LineBasicMaterial({
      color: 0x60a5fa,
      transparent: true,
      opacity: 0.85,
      depthTest: false,
      depthWrite: false,
    });
    const dimLines = new THREE.LineSegments(dimGeo, dimMat);
    dimLines.renderOrder = 999;
    dimLines.frustumCulled = false;
    dimGroup.add(dimLines);
    scene.add(dimGroup);
    dimGroupRef.current = dimGroup;
    dimLinesRef.current = dimLines;

    let rafId = 0;
    let lastTime = performance.now();

    const animate = (now: number) => {
      rafId = requestAnimationFrame(animate);
      const dt = Math.min(0.05, Math.max(0.001, (now - lastTime) / 1000));
      lastTime = now;

      // 1. Smooth camera + target lerp (~320ms cubic ease-out)
      const camAnim = cameraAnimRef.current;
      if (camAnim.active) {
        const rawT = clamp((now - camAnim.startTime) / camAnim.durationMs, 0, 1);
        const ease = 1 - Math.pow(1 - rawT, 3);
        camera.position.lerpVectors(camAnim.fromPos, camAnim.toPos, ease);
        controls.target.lerpVectors(camAnim.fromTarget, camAnim.toTarget, ease);
        projectionDirtyRef.current = true;
        if (rawT >= 1) {
          camAnim.active = false;
        }
      }

      // 2. Smooth explode factor lerp (reusing GPU buffers)
      const expDiff = targetExplodeRef.current - currentExplodeRef.current;
      if (Math.abs(expDiff) > 0.0008) {
        currentExplodeRef.current += expDiff * Math.min(1, dt * 13);
        applyExplodeState(currentExplodeRef.current);
        projectionDirtyRef.current = true;
      } else if (currentExplodeRef.current !== targetExplodeRef.current) {
        currentExplodeRef.current = targetExplodeRef.current;
        applyExplodeState(currentExplodeRef.current);
        projectionDirtyRef.current = true;
      }

      if (dimDirtyRef.current) {
        dimDirtyRef.current = false;
        updateDimensions3D();
        projectionDirtyRef.current = true;
      }

      controls.update();
      renderer.render(scene, camera);

      // 3. Zero-allocation numeric camera/viewport change check -> imperative DOM update only when dirty
      const lastCam = lastCamStateRef.current;
      const cw = container.clientWidth;
      const ch = container.clientHeight;
      const EPS = 1e-3;
      if (
        Math.abs(camera.position.x - lastCam.px) > EPS ||
        Math.abs(camera.position.y - lastCam.py) > EPS ||
        Math.abs(camera.position.z - lastCam.pz) > EPS ||
        Math.abs(controls.target.x - lastCam.tx) > EPS ||
        Math.abs(controls.target.y - lastCam.ty) > EPS ||
        Math.abs(controls.target.z - lastCam.tz) > EPS ||
        cw !== lastCam.w ||
        ch !== lastCam.h
      ) {
        lastCam.px = camera.position.x;
        lastCam.py = camera.position.y;
        lastCam.pz = camera.position.z;
        lastCam.tx = controls.target.x;
        lastCam.ty = controls.target.y;
        lastCam.tz = controls.target.z;
        lastCam.w = cw;
        lastCam.h = ch;
        projectionDirtyRef.current = true;
      }

      if (projectionDirtyRef.current) {
        projectionDirtyRef.current = false;
        updateOverlaysImperative();
      }
    };
    rafId = requestAnimationFrame(animate);

    const handleResize = () => {
      if (!container) return;
      const cw = Math.max(1, container.clientWidth);
      const ch = Math.max(1, container.clientHeight);
      camera.aspect = cw / ch;
      camera.updateProjectionMatrix();
      renderer.setSize(cw, ch);
      projectionDirtyRef.current = true;
    };

    const resizeObserver = new ResizeObserver(handleResize);
    resizeObserver.observe(container);
    window.addEventListener('resize', handleResize);

    return () => {
      cancelAnimationFrame(rafId);
      resizeObserver.disconnect();
      window.removeEventListener('resize', handleResize);
      controls.removeEventListener('start', onControlStart);
      controls.removeEventListener('end', onControlEnd);
      if (modelRootRef.current) {
        scene.remove(modelRootRef.current);
        disposeObject3D(modelRootRef.current);
        modelRootRef.current = null;
      }
      pcbOverlayRef.current = null;
      partNodesRef.current.clear();
      clear3DLeaders();
      disposeObject3D(bedGroup);
      disposeObject3D(cutGuide);
      disposeObject3D(dimGroup);
      dimGroupRef.current = null;
      dimLinesRef.current = null;
      controls.dispose();
      renderer.dispose();
      if (renderer.domElement.parentNode === container) {
        container.removeChild(renderer.domElement);
      }
    };
  }, [applyExplodeState, clear3DLeaders, updateDimensions3D, updateOverlaysImperative]);

  // Atomic zero-flicker revision GLB loader with client LRU cache & complete GPU disposal
  useEffect(() => {
    const scene = sceneRef.current;
    if (!scene) return;

    if (!revision) {
      if (modelRootRef.current) {
        scene.remove(modelRootRef.current);
        disposeObject3D(modelRootRef.current);
        modelRootRef.current = null;
      }
      pcbOverlayRef.current = null;
      partNodesRef.current.clear();
      clear3DLeaders();
      framedProjectIdRef.current = null;
      setDisplayedRevision(undefined);
      setLoadingModel(false);
      projectionDirtyRef.current = true;
      return;
    }

    const seq = ++loadSeqRef.current;
    let cancelled = false;
    const abortController = new AbortController();

    // Only display subtle loading hint on cold initial mount so rapid agent swaps never flicker
    if (!modelRootRef.current) {
      setLoadingModel(true);
    }

    const loader = gltfLoaderRef.current ?? new GLTFLoader();
    gltfLoaderRef.current = loader;

    const projectKey = projectId ?? '__default__';
    const cacheKey = `${projectKey}::${revision.id}::${revision.createdAt}`;
    const url = `/api/revisions/${encodeURIComponent(revision.id)}/artifacts/glb?v=${encodeURIComponent(revision.createdAt)}`;

    const handleParsedGltf = (gltf: GLTF) => {
      if (cancelled || seq !== loadSeqRef.current) {
        // Stale load completed after a newer revision superseded it — dispose immediately to prevent leaks
        disposeObject3D(gltf.scene);
        return;
      }

      const newRoot = new THREE.Group();
      newRoot.add(gltf.scene);

      // Normalize glTF meters -> mm
      const rawBox = new THREE.Box3().setFromObject(gltf.scene);
      const rawSize = new THREE.Vector3();
      rawBox.getSize(rawSize);
      const maxRawDim = Math.max(rawSize.x, rawSize.y, rawSize.z);
      const expectedMaxMm = Math.max(...revision.metrics.bboxMm.size);
      const scale = maxRawDim > 0 && expectedMaxMm > 5 && maxRawDim < expectedMaxMm * 0.05 ? 1000 : 1;
      gltf.scene.scale.setScalar(scale);
      gltf.scene.updateMatrixWorld(true);

      // Map every named glTF node to its AssemblyPart record
      const nextPartNodes = new Map<string, PartNodeEntry>();
      const partsById = new Map(revision.parts.map((p) => [p.id, p]));
      const matched = new Set<string>();

      gltf.scene.traverse((obj) => {
        if (obj.name && partsById.has(obj.name) && !matched.has(obj.name)) {
          matched.add(obj.name);
          nextPartNodes.set(obj.name, {
            object: obj,
            basePos: obj.position.clone(),
            part: partsById.get(obj.name)!,
          });
        }
      });

      if (matched.size < revision.parts.length) {
        gltf.scene.traverse((obj) => {
          if (!obj.name) return;
          for (const part of revision.parts) {
            if (!matched.has(part.id) && (obj.name === part.id || obj.name.startsWith(`${part.id}_`))) {
              matched.add(part.id);
              nextPartNodes.set(part.id, {
                object: obj,
                basePos: obj.position.clone(),
                part,
              });
            }
          }
        });
      }

      // Tag every mesh with its owning partId & stash original material
      nextPartNodes.forEach(({ object, part }) => {
        object.traverse((child) => {
          child.userData.partId = part.id;
          if ((child as THREE.Mesh).isMesh) {
            const mesh = child as THREE.Mesh;
            mesh.userData.originalMaterial = mesh.material;
          }
        });
      });

      // Prepare visibility, shading, 3D PCB overlay, and explode BEFORE mounting so the swap frame is 100% styled
      const curLatest = latestRef.current;
      const initClipPlanes = curLatest.uiState.cutEnabled ? [clipPlaneRef.current] : [];
      const nextOverlay = attachPcbOverlayIfMatched(nextPartNodes, scale, initClipPlanes);
      pcbOverlayRef.current = nextOverlay;
      applyMaterialsToPartNodes(
        nextPartNodes,
        curLatest.uiState,
        curLatest.activeSelectedPartId,
        curLatest.hiddenParts,
      );

      // Atomic single-frame swap in Three.js scene
      const oldRoot = modelRootRef.current;
      const hadPreviousModel = Boolean(oldRoot);
      const isProjectSwitch = framedProjectIdRef.current !== projectKey;

      if (oldRoot) {
        scene.remove(oldRoot);
      }
      clear3DLeaders();

      scaleFactorRef.current = scale;
      modelRootRef.current = newRoot;
      partNodesRef.current = nextPartNodes;
      scene.add(newRoot);

      const initExplode = clamp(curLatest.uiState.explodeFactor ?? 0, 0, 1);
      currentExplodeRef.current = initExplode;
      targetExplodeRef.current = initExplode;
      applyExplodeState(initExplode);

      // Dispose all old BufferGeometry, Material, and Texture GPU resources
      if (oldRoot) {
        disposeObject3D(oldRoot);
      }

      if (isProjectSwitch) {
        labelWidthMapRef.current.clear();
      }

      // Preserve camera position/target on revision updates of the SAME project!
      // Only auto-frame on initial load or when switching projects.
      if (!hadPreviousModel || isProjectSwitch) {
        framedProjectIdRef.current = projectKey;
        const initPreset = curLatest.uiState.cameraPreset;
        animateCameraTo(
          initPreset === 'custom' ? 'iso' : initPreset,
          curLatest.uiState.focusPartId,
          initExplode,
          true,
        );
      }

      // Render immediately in the same frame so there is zero flicker
      const renderer = rendererRef.current;
      const camera = cameraRef.current;
      if (renderer && camera) {
        renderer.render(scene, camera);
      }

      setDisplayedRevision(revision);
      setLoadingModel(false);
      projectionDirtyRef.current = true;
    };

    const parseBuffer = (buf: ArrayBuffer) => {
      loader.parse(
        buf,
        '',
        handleParsedGltf,
        () => {
          if (!cancelled && seq === loadSeqRef.current) {
            setLoadingModel(false);
          }
        },
      );
    };

    const cached = getCachedGlbBuffer(cacheKey);
    if (cached) {
      parseBuffer(cached);
    } else {
      fetch(url, { signal: abortController.signal })
        .then((res) => {
          if (!res.ok) throw new Error(`GLB HTTP ${res.status}`);
          return res.arrayBuffer();
        })
        .then((buf) => {
          if (cancelled || seq !== loadSeqRef.current) return;
          setCachedGlbBuffer(cacheKey, buf);
          parseBuffer(buf);
        })
        .catch(() => {
          if (!cancelled && seq === loadSeqRef.current) {
            setLoadingModel(false);
          }
        });
    }

    return () => {
      cancelled = true;
      abortController.abort();
    };
  }, [
    projectId,
    revision?.id,
    revision?.createdAt,
    animateCameraTo,
    applyExplodeState,
    applyMaterialsToPartNodes,
    attachPcbOverlayIfMatched,
    clear3DLeaders,
  ]);

  // Fetch /pcb-layout.json once & sync 2D↔3D PCB component/net highlight events
  useEffect(() => {
    let cancelled = false;
    fetch('/pcb-layout.json')
      .then((res) => (res.ok ? (res.json() as Promise<PcbLayoutData>) : null))
      .then((json) => {
        if (cancelled || !json) return;
        pcbLayoutRef.current = json;
        if (partNodesRef.current.size > 0) {
          const curLatest = latestRef.current;
          const activeClipPlanes = curLatest.uiState.cutEnabled ? [clipPlaneRef.current] : [];
          const overlay = attachPcbOverlayIfMatched(
            partNodesRef.current,
            scaleFactorRef.current || 1,
            activeClipPlanes,
          );
          if (overlay) {
            pcbOverlayRef.current = overlay;
            applyMaterialsToPartNodes(
              partNodesRef.current,
              curLatest.uiState,
              curLatest.activeSelectedPartId,
              curLatest.hiddenParts,
            );
            projectionDirtyRef.current = true;
          }
        }
      })
      .catch(() => {
        // PCB layout optional — fall back gracefully to base GLB mesh
      });

    const onPcbHighlight = (ev: Event) => {
      const detail = ((ev as CustomEvent<PcbHighlightDetail>).detail ?? {
        ref: null,
        net: null,
      }) as PcbHighlightDetail;
      pcbHighlightRef.current = {
        ref: detail.ref ?? null,
        net: detail.net ?? null,
      };
      pcbOverlayRef.current?.userData.pcbController?.applyHighlight(pcbHighlightRef.current);
    };

    window.addEventListener('builderflow:pcb-highlight', onPcbHighlight);
    return () => {
      cancelled = true;
      window.removeEventListener('builderflow:pcb-highlight', onPcbHighlight);
    };
  }, [applyMaterialsToPartNodes, attachPcbOverlayIfMatched]);

  // Apply visibility, shading, selection highlight, solo isolation, and cutaway plane on state changes
  useEffect(() => {
    if (displayedRevision) {
      for (const p of displayedRevision.parts) {
        const entry = partNodesRef.current.get(p.id);
        if (entry) entry.part = p;
      }
    }

    applyMaterialsToPartNodes(partNodesRef.current, uiState, activeSelectedPartId, hiddenParts);
    applyExplodeState(currentExplodeRef.current);
    projectionDirtyRef.current = true;
  }, [
    displayedRevision,
    activeSelectedPartId,
    hiddenParts,
    uiState.soloPartId,
    uiState.roleFilter,
    uiState.shading,
    uiState.cutEnabled,
    uiState.cutHeightMm,
    applyExplodeState,
    applyMaterialsToPartNodes,
  ]);

  // Agent-driven smooth camera glide when uiState.cameraPreset or uiState.focusPartId changes
  const prevPresetRef = useRef<UiControlState['cameraPreset']>(uiState.cameraPreset);
  const prevFocusRef = useRef<string | null | undefined>(uiState.focusPartId);

  useEffect(() => {
    const presetChanged = prevPresetRef.current !== uiState.cameraPreset;
    const focusChanged = prevFocusRef.current !== uiState.focusPartId;
    prevPresetRef.current = uiState.cameraPreset;
    prevFocusRef.current = uiState.focusPartId;

    if (!presetChanged && !focusChanged) return;
    if (partNodesRef.current.size === 0) return;

    if (presetChanged && uiState.cameraPreset === 'custom' && !focusChanged) {
      return;
    }

    const effectivePreset: UiControlState['cameraPreset'] =
      uiState.cameraPreset !== 'custom'
        ? uiState.cameraPreset
        : focusChanged && !uiState.focusPartId
          ? 'iso'
          : 'custom';

    animateCameraTo(effectivePreset, uiState.focusPartId, uiState.explodeFactor, false);
  }, [uiState.cameraPreset, uiState.focusPartId, uiState.explodeFactor, animateCameraTo]);

  // Power-user keyboard shortcuts (zero visual button clutter)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (isEditableTarget(e.target)) return;

      const cur = latestRef.current;
      const key = e.key.toLowerCase();

      if (key === '1') {
        e.preventDefault();
        animateCameraTo('iso', cur.uiState.focusPartId, cur.uiState.explodeFactor, false);
        cur.onUiPatch({ cameraPreset: 'iso' });
      } else if (key === '2') {
        e.preventDefault();
        animateCameraTo('top', cur.uiState.focusPartId, cur.uiState.explodeFactor, false);
        cur.onUiPatch({ cameraPreset: 'top' });
      } else if (key === '3') {
        e.preventDefault();
        animateCameraTo('front', cur.uiState.focusPartId, cur.uiState.explodeFactor, false);
        cur.onUiPatch({ cameraPreset: 'front' });
      } else if (key === '4') {
        e.preventDefault();
        animateCameraTo('right', cur.uiState.focusPartId, cur.uiState.explodeFactor, false);
        cur.onUiPatch({ cameraPreset: 'right' });
      } else if (key === 'e') {
        e.preventDefault();
        const nextExplode = cur.uiState.explodeFactor > 0.05 ? 0 : 0.55;
        targetExplodeRef.current = nextExplode;
        cur.onUiPatch({ explodeFactor: nextExplode });
      } else if (key === 'l') {
        e.preventDefault();
        cur.onUiPatch({ showLabels: !cur.uiState.showLabels });
      } else if (key === 'w') {
        e.preventDefault();
        cur.onUiPatch({ shading: cur.uiState.shading === 'wireframe' ? 'shaded' : 'wireframe' });
      } else if (key === 'm') {
        e.preventDefault();
        setShowDimensions((prev) => !prev);
      } else if (e.key === 'Escape') {
        if (cur.uiState.focusPartId || cur.uiState.soloPartId || cur.activeSelectedPartId) {
          cur.onUiPatch({ focusPartId: null, soloPartId: null });
          cur.onSelectPart(undefined);
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [animateCameraTo]);

  // Canvas pointer tracking so orbit drags never trigger accidental part selection or deselection
  const handleCanvasPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    canvasPointerDownRef.current = { x: e.clientX, y: e.clientY };
  };

  const handleCanvasClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const down = canvasPointerDownRef.current;
    canvasPointerDownRef.current = null;
    if (down && Math.hypot(e.clientX - down.x, e.clientY - down.y) > 5) {
      return;
    }

    const renderer = rendererRef.current;
    const camera = cameraRef.current;
    const root = modelRootRef.current;
    if (!renderer || !camera || !root) return;

    const rect = renderer.domElement.getBoundingClientRect();
    const mouse = new THREE.Vector2(
      ((e.clientX - rect.left) / rect.width) * 2 - 1,
      -((e.clientY - rect.top) / rect.height) * 2 + 1,
    );

    const raycaster = new THREE.Raycaster();
    raycaster.setFromCamera(mouse, camera);

    const visibleMeshes: THREE.Object3D[] = [];
    root.traverse((obj) => {
      if ((obj as THREE.Mesh).isMesh && obj.visible) {
        let cur: THREE.Object3D | null = obj;
        let allVis = true;
        while (cur) {
          if (!cur.visible) {
            allVis = false;
            break;
          }
          cur = cur.parent;
        }
        if (allVis) visibleMeshes.push(obj);
      }
    });

    const hits = raycaster.intersectObjects(visibleMeshes, false);
    if (hits.length === 0) {
      if (!pinMode) onSelectPart(undefined);
      return;
    }

    const hit = hits[0];
    const hitPartId = hit.object.userData.partId as string | undefined;
    if (hitPartId) {
      onSelectPart(hitPartId);
    }

    if (pinMode || e.shiftKey) {
      const entry = hitPartId ? partNodesRef.current.get(hitPartId) : undefined;
      const ev = entry?.part.explodeVectorMm ?? [0, 0, 0];
      const f = currentExplodeRef.current;
      const worldPt = hit.point;
      const assembledMm: [number, number, number] = [
        Math.round((worldPt.x - ev[0] * f) * 100) / 100,
        Math.round((-worldPt.z - ev[1] * f) * 100) / 100,
        Math.round((worldPt.y - ev[2] * f) * 100) / 100,
      ];
      onDropPin({
        partId: hitPartId,
        positionMm: assembledMm,
        normal: hit.face ? [hit.face.normal.x, -hit.face.normal.z, hit.face.normal.y] : undefined,
      });
    }
  };

  // Callout label pointer drag handlers (100% imperative — 0 React re-renders during drag!)
  const setDragVisualState = (partId: string, active: boolean) => {
    const btn = labelElsRef.current.get(partId);
    const isSelected = latestRef.current.activeSelectedPartId === partId;
    if (btn) {
      btn.classList.toggle('dragging', active);
      btn.style.cursor = active ? 'grabbing' : 'grab';
      btn.style.zIndex = active ? '10' : isSelected ? '6' : '4';
    }
    if (stageRef.current) {
      stageRef.current.style.userSelect = active ? 'none' : '';
    }
    const leaderRefs = leaderElsRef.current.get(partId);
    const part = partNodesRef.current.get(partId)?.part;
    if (leaderRefs && part) {
      applyLeaderStyle(leaderRefs, part.role, active || isSelected);
    }
  };

  const handleLabelPointerDown = (partId: string, e: React.PointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore if capture unsupported
    }

    const existing =
      optimisticOffsetsRef.current[partId] ??
      latestRef.current.uiState.labelOffsets?.[partId] ?? { dx: 0, dy: 0 };

    dragRef.current = {
      partId,
      pointerId: e.pointerId,
      startClientX: e.clientX,
      startClientY: e.clientY,
      origDx: existing.dx,
      origDy: existing.dy,
      curDx: existing.dx,
      curDy: existing.dy,
      moved: false,
    };
  };

  const handleLabelPointerMove = (partId: string, e: React.PointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.partId !== partId || drag.pointerId !== e.pointerId) return;
    e.stopPropagation();

    const deltaX = e.clientX - drag.startClientX;
    const deltaY = e.clientY - drag.startClientY;

    if (!drag.moved && Math.hypot(deltaX, deltaY) > 4) {
      drag.moved = true;
      setDragVisualState(partId, true);
    }

    if (drag.moved) {
      drag.curDx = Math.round(drag.origDx + deltaX);
      drag.curDy = Math.round(drag.origDy + deltaY);
      projectionDirtyRef.current = true;
    }
  };

  const finishLabelDrag = (partId: string, e: React.PointerEvent<HTMLButtonElement>, cancelled = false) => {
    const drag = dragRef.current;
    if (!drag || drag.partId !== partId || drag.pointerId !== e.pointerId) return;
    e.stopPropagation();

    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // ignore
    }

    const wasMoved = drag.moved;
    const finalDx = drag.curDx;
    const finalDy = drag.curDy;
    dragRef.current = null;
    if (wasMoved) {
      setDragVisualState(partId, false);
    }
    lastPointerDragEndRef.current = { partId, moved: wasMoved, time: performance.now() };

    if (cancelled) {
      projectionDirtyRef.current = true;
      return;
    }

    if (wasMoved) {
      const nextOffsets = {
        ...(latestRef.current.uiState.labelOffsets ?? {}),
        [partId]: { dx: finalDx, dy: finalDy },
      };
      optimisticOffsetsRef.current[partId] = { dx: finalDx, dy: finalDy };
      updateOverlaysImperative();
      latestRef.current.onUiPatch({ labelOffsets: nextOffsets });
    }
  };

  const handleLabelClick = (partId: string, e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    const recent = lastPointerDragEndRef.current;
    if (recent && recent.partId === partId && performance.now() - recent.time < 250 && recent.moved) {
      return;
    }
    latestRef.current.onSelectPart(partId);
  };

  const handleLabelDoubleClick = (partId: string, e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    e.preventDefault();
    const nextOffsets = {
      ...(latestRef.current.uiState.labelOffsets ?? {}),
      [partId]: { dx: 0, dy: 0 },
    };
    optimisticOffsetsRef.current[partId] = { dx: 0, dy: 0 };
    updateOverlaysImperative();
    latestRef.current.onUiPatch({ labelOffsets: nextOffsets });
  };

  const displayedParts = displayedRevision?.parts ?? [];

  const revisionPins = useMemo(() => {
    if (!displayedRevision) return [];
    return annotations.filter((a) => a.revisionId === displayedRevision.id);
  }, [annotations, displayedRevision?.id]);

  const explodePct = Math.round(clamp(uiState.explodeFactor ?? 0, 0, 1) * 100);

  return (
    <div
      ref={stageRef}
      className="viewport-stage"
      style={{
        position: 'relative',
        width: '100%',
        height: '100%',
        overflow: 'hidden',
      }}
    >
      <div
        ref={containerRef}
        className="viewport-canvas-wrap"
        style={{
          position: 'absolute',
          inset: 0,
          cursor: pinMode ? 'crosshair' : 'grab',
        }}
        onPointerDown={handleCanvasPointerDown}
        onClick={handleCanvasClick}
      />

      {/* Stable DOM Nodes for Perimeter Callout Labels, SVG Leader Paths & 3D Pins (positioned imperatively at 60fps) */}
      <div
        className="labels-layer"
        style={{
          position: 'absolute',
          inset: 0,
          pointerEvents: 'none',
          overflow: 'hidden',
          zIndex: 3,
        }}
      >
        {/* Crisp SVG Leader Paths & 3D Anchor Dots */}
        {uiState.showLabels && displayedParts.length > 0 && (
          <svg
            className="leaders-svg"
            style={{
              position: 'absolute',
              inset: 0,
              width: '100%',
              height: '100%',
              pointerEvents: 'none',
              overflow: 'visible',
            }}
          >
            {displayedParts.map((part) => {
              const isSelected = activeSelectedPartId === part.id;
              const color = isSelected ? '#f59e0b' : ROLE_COLORS[part.role];
              const lineOpacity = isSelected ? 0.92 : 0.46;

              return (
                <g
                  key={`leader-${part.id}`}
                  ref={(groupEl) => {
                    if (!groupEl) {
                      leaderElsRef.current.delete(part.id);
                      return;
                    }
                    if (!groupEl.dataset.imperativeInit) {
                      groupEl.dataset.imperativeInit = '1';
                      groupEl.style.display = 'none';
                    }
                    const path = groupEl.querySelector<SVGPathElement>('path[data-role="leader-path"]');
                    const edgeDot = groupEl.querySelector<SVGCircleElement>('circle[data-role="edge-dot"]');
                    const anchorHalo = groupEl.querySelector<SVGCircleElement>('circle[data-role="anchor-halo"]');
                    const anchorDot = groupEl.querySelector<SVGCircleElement>('circle[data-role="anchor-dot"]');
                    if (path && edgeDot && anchorHalo && anchorDot) {
                      leaderElsRef.current.set(part.id, {
                        group: groupEl,
                        path,
                        edgeDot,
                        anchorHalo,
                        anchorDot,
                      });
                    }
                  }}
                >
                  <path
                    data-role="leader-path"
                    fill="none"
                    stroke={color}
                    strokeWidth={isSelected ? 1.5 : 1}
                    strokeOpacity={lineOpacity}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                  <circle
                    data-role="edge-dot"
                    r={isSelected ? 2.2 : 1.7}
                    fill={color}
                    fillOpacity={isSelected ? 0.95 : 0.7}
                  />
                  <circle
                    data-role="anchor-halo"
                    r={isSelected ? 5.5 : 4}
                    fill="none"
                    stroke={color}
                    strokeWidth={1}
                    strokeOpacity={isSelected ? 0.7 : 0.35}
                  />
                  <circle
                    data-role="anchor-dot"
                    r={isSelected ? 2.8 : 2.1}
                    fill={color}
                    fillOpacity={isSelected ? 1 : 0.9}
                  />
                </g>
              );
            })}
          </svg>
        )}

        {/* Draggable Non-Overlapping Perimeter Callout Tags */}
        {uiState.showLabels &&
          displayedParts.map((part) => {
            const isSelected = activeSelectedPartId === part.id;

            return (
              <button
                key={part.id}
                ref={(el) => {
                  if (el) {
                    if (!el.dataset.imperativeInit) {
                      el.dataset.imperativeInit = '1';
                      el.style.visibility = 'hidden';
                      el.style.transform = 'translate3d(-9999px, -9999px, 0)';
                    }
                    labelElsRef.current.set(part.id, el);
                    const w = Math.ceil(el.offsetWidth);
                    if (w > 40 && Math.abs((labelWidthMapRef.current.get(part.id) ?? 0) - w) > 2) {
                      labelWidthMapRef.current.set(part.id, w);
                      projectionDirtyRef.current = true;
                    }
                  } else {
                    labelElsRef.current.delete(part.id);
                  }
                }}
                type="button"
                data-part-id={part.id}
                className={`part-callout ${isSelected ? 'selected' : ''}`}
                title="Click to inspect · Drag to reposition · Double-click to reset"
                style={{
                  position: 'absolute',
                  left: 0,
                  top: 0,
                  height: `${LABEL_HEIGHT}px`,
                  willChange: 'transform',
                  pointerEvents: 'auto',
                  cursor: 'grab',
                  touchAction: 'none',
                  userSelect: 'none',
                  zIndex: isSelected ? 6 : 4,
                }}
                onPointerDown={(e) => handleLabelPointerDown(part.id, e)}
                onPointerMove={(e) => handleLabelPointerMove(part.id, e)}
                onPointerUp={(e) => finishLabelDrag(part.id, e, false)}
                onPointerCancel={(e) => finishLabelDrag(part.id, e, true)}
                onClick={(e) => handleLabelClick(part.id, e)}
                onDoubleClick={(e) => handleLabelDoubleClick(part.id, e)}
              >
                <span
                  className="status-dot"
                  style={{
                    background: ROLE_COLORS[part.role],
                    width: 6,
                    height: 6,
                    borderRadius: '50%',
                    flexShrink: 0,
                  }}
                />
                <span>{part.label}</span>
                <span className={`role-pill role-${part.role}`}>
                  {part.role === 'printable' ? 'PRINT' : part.role.toUpperCase()}
                </span>
              </button>
            );
          })}

        {/* Pinned 3D Review Annotation Markers */}
        {revisionPins.map((pin, idx) => (
          <button
            key={pin.id}
            ref={(el) => {
              if (el) {
                if (!el.dataset.imperativeInit) {
                  el.dataset.imperativeInit = '1';
                  el.style.display = 'none';
                }
                pinElsRef.current.set(pin.id, el);
              } else {
                pinElsRef.current.delete(pin.id);
              }
            }}
            type="button"
            title={`${pin.partId ? `[${pin.partId}] ` : ''}${pin.text}`}
            className={`pin-marker ${pin.status === 'resolved' ? 'resolved' : ''}`}
            style={{
              position: 'absolute',
              left: 0,
              top: 0,
              willChange: 'transform',
              pointerEvents: 'auto',
            }}
            onClick={(e) => {
              e.stopPropagation();
              if (pin.partId) onSelectPart(pin.partId);
            }}
          >
            {idx + 1}
          </button>
        ))}

        {/* Active Pending Pin Draft Marker */}
        {pendingPin && (
          <div
            ref={(el) => {
              pendingPinElRef.current = el;
              if (el && !el.dataset.imperativeInit) {
                el.dataset.imperativeInit = '1';
                el.style.display = 'none';
              }
            }}
            className="pin-marker pending"
            title={pendingPin.partId ? `Pending pin on ${pendingPin.partId}` : 'Pending 3D pin'}
            style={{
              position: 'absolute',
              left: 0,
              top: 0,
              willChange: 'transform',
              pointerEvents: 'none',
            }}
          >
            +
          </div>
        )}

        {/* Live Projected 3D CAD Millimeter Dimension Pills */}
        {showDimensions && (
          <>
            {(['x', 'y', 'z'] as const).map((axis) => (
              <div
                key={`dim-pill-${axis}`}
                ref={(el) => {
                  dimPillElsRef.current[axis] = el;
                  if (el && !el.dataset.imperativeInit) {
                    el.dataset.imperativeInit = '1';
                    el.style.display = 'none';
                  }
                }}
                className="dim-pill"
              >
                <span className={`dim-pill-axis dim-axis-${axis}`}>{axis.toUpperCase()}</span>
                <span className="dim-pill-val" data-role="dim-val">
                  0.0 mm
                </span>
              </div>
            ))}
          </>
        )}
      </div>

      {/* Quiet Floating Bottom-Left Viewport Controls (Explode Scrubber + Live Dims Toggle) */}
      <div
        className="viewport-bottom-controls"
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="explode-scrubber" title="Explode assembly (Shortcut: E)">
          <input
            type="range"
            aria-label="Explode assembly"
            min={0}
            max={100}
            value={explodePct}
            onChange={(e) => {
              const nextVal = Number(e.target.value) / 100;
              targetExplodeRef.current = nextVal;
              onUiPatch({ explodeFactor: nextVal });
            }}
            style={{
              width: 90,
              height: 3,
              margin: 0,
              accentColor: '#f59e0b',
              cursor: 'pointer',
            }}
          />
          <span
            className="mono"
            style={{
              fontSize: 10.5,
              color: 'rgba(203, 213, 225, 0.85)',
              minWidth: 30,
              textAlign: 'right',
              letterSpacing: '0.02em',
            }}
          >
            {explodePct}%
          </span>
        </div>

        <button
          type="button"
          className={`dims-toggle-btn ${showDimensions ? 'active' : ''}`}
          aria-pressed={showDimensions}
          aria-label="Toggle live 3D dimensions"
          title="Toggle live 3D dimensions (M)"
          onClick={() => setShowDimensions((prev) => !prev)}
        >
          <Ruler size={13} />
          <span>Dims</span>
        </button>
      </div>

      {loadingModel && (
        <div
          className="mono"
          style={{
            position: 'absolute',
            left: 16,
            bottom: 52,
            zIndex: 6,
            fontSize: 10.5,
            color: 'rgba(154, 164, 178, 0.78)',
            pointerEvents: 'none',
          }}
        >
          Loading mesh…
        </div>
      )}
    </div>
  );
});
