import React, { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import {
  Box,
  Crosshair,
  Eye,
  EyeOff,
  Layers,
  MapPin,
  Scissors,
  Tag,
} from 'lucide-react';
import type { AnnotationPin, AssemblyPart, DesignRevision } from '../types';

export interface PendingPinDraft {
  partId?: string;
  positionMm: [number, number, number];
  normal?: [number, number, number];
}

interface ProjectedLabel {
  id: string;
  label: string;
  role: AssemblyPart['role'];
  x: number;
  y: number;
  visible: boolean;
}

interface ProjectedPin {
  pin: AnnotationPin;
  index: number;
  x: number;
  y: number;
  visible: boolean;
}

interface Viewport3DProps {
  revision?: DesignRevision;
  selectedPartId?: string;
  hiddenParts: Record<string, boolean>;
  soloPartId?: string;
  annotations: AnnotationPin[];
  explodeFactor: number;
  onExplodeChange: (val: number) => void;
  onSelectPart: (partId?: string) => void;
  onCreatePin: (draft: PendingPinDraft & { text: string; severity: 'note' | 'change_request' | 'blocker'; sendToAgent: boolean }) => Promise<void>;
}

const ROLE_COLORS: Record<AssemblyPart['role'], string> = {
  printable: '#f59e0b',
  pcb: '#22c55e',
  hardware: '#94a3b8',
  reference: '#38bdf8',
};

export const Viewport3D: React.FC<Viewport3DProps> = ({
  revision,
  selectedPartId,
  hiddenParts,
  soloPartId,
  annotations,
  explodeFactor,
  onExplodeChange,
  onSelectPart,
  onCreatePin,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const sceneRef = useRef<THREE.Scene | null>(null);
  const cameraRef = useRef<THREE.PerspectiveCamera | null>(null);
  const controlsRef = useRef<OrbitControls | null>(null);
  const rendererRef = useRef<THREE.WebGLRenderer | null>(null);
  const modelRootRef = useRef<THREE.Group | null>(null);
  const partNodesRef = useRef<Map<string, { object: THREE.Object3D; basePos: THREE.Vector3; part: AssemblyPart }>>(new Map());
  const leaderGroupRef = useRef<THREE.Group | null>(null);
  const clipPlaneRef = useRef<THREE.Plane>(new THREE.Plane(new THREE.Vector3(0, -1, 0), 300));
  const bedGroupRef = useRef<THREE.Group | null>(null);
  const scaleFactorRef = useRef<number>(1);

  const [showLabels, setShowLabels] = useState(true);
  const [showBed, setShowBed] = useState(true);
  const [shading, setShading] = useState<'shaded' | 'clay' | 'wireframe'>('shaded');
  const [roleFilter, setRoleFilter] = useState<'all' | 'printable' | 'non-printable'>('all');
  const [pinMode, setPinMode] = useState(false);
  const [cutHeightMm, setCutHeightMm] = useState<number>(120);
  const [cutEnabled, setCutEnabled] = useState(false);

  const [projectedLabels, setProjectedLabels] = useState<ProjectedLabel[]>([]);
  const [projectedPins, setProjectedPins] = useState<ProjectedPin[]>([]);
  const [pinDraft, setPinDraft] = useState<PendingPinDraft | null>(null);
  const [pinText, setPinText] = useState('');
  const [pinSeverity, setPinSeverity] = useState<'note' | 'change_request' | 'blocker'>('change_request');
  const [loadingModel, setLoadingModel] = useState(false);

  const propsRef = useRef({
    revision,
    selectedPartId,
    hiddenParts,
    soloPartId,
    annotations,
    explodeFactor,
    showLabels,
    roleFilter,
    pinMode,
    shading,
    cutEnabled,
    cutHeightMm,
  });
  propsRef.current = {
    revision,
    selectedPartId,
    hiddenParts,
    soloPartId,
    annotations,
    explodeFactor,
    showLabels,
    roleFilter,
    pinMode,
    shading,
    cutEnabled,
    cutHeightMm,
  };

  // Initialize Three.js scene once
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const scene = new THREE.Scene();
    sceneRef.current = scene;

    const camera = new THREE.PerspectiveCamera(42, container.clientWidth / container.clientHeight, 0.5, 2500);
    camera.position.set(115, 92, 130);
    cameraRef.current = camera;

    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.setSize(container.clientWidth, container.clientHeight);
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.1;
    renderer.localClippingEnabled = true;
    container.appendChild(renderer.domElement);
    rendererRef.current = renderer;

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.target.set(0, 14, 0);
    controls.update();
    controlsRef.current = controls;

    // Industrial studio lighting rig
    const hemi = new THREE.HemisphereLight(0xeef2f7, 0x1e222a, 0.9);
    scene.add(hemi);

    const key = new THREE.DirectionalLight(0xfff7ed, 1.45);
    key.position.set(140, 210, 120);
    scene.add(key);

    const rim = new THREE.DirectionalLight(0x93c5fd, 0.55);
    rim.position.set(-150, 90, -140);
    scene.add(rim);

    const fill = new THREE.DirectionalLight(0xfde68a, 0.3);
    fill.position.set(0, -80, 90);
    scene.add(fill);

    // Elegoo Centauri 2 256x256x256 mm build plate + subtle envelope
    const bedGroup = new THREE.Group();
    const plateGeo = new THREE.PlaneGeometry(256, 256);
    const plateMat = new THREE.MeshStandardMaterial({
      color: 0x181c22,
      roughness: 0.85,
      metalness: 0.15,
      side: THREE.DoubleSide,
    });
    const plate = new THREE.Mesh(plateGeo, plateMat);
    plate.rotation.x = -Math.PI / 2;
    plate.position.y = -0.15;
    bedGroup.add(plate);

    const grid = new THREE.GridHelper(256, 16, 0x3b4454, 0x252b35);
    grid.position.y = -0.05;
    bedGroup.add(grid);

    const borderGeo = new THREE.EdgesGeometry(new THREE.BoxGeometry(256, 256, 256));
    const borderMat = new THREE.LineBasicMaterial({ color: 0x475569, transparent: true, opacity: 0.25 });
    const volumeBox = new THREE.LineSegments(borderGeo, borderMat);
    volumeBox.position.y = 128;
    bedGroup.add(volumeBox);

    const axes = new THREE.AxesHelper(26);
    axes.position.set(-124, 0.2, 124);
    bedGroup.add(axes);

    scene.add(bedGroup);
    bedGroupRef.current = bedGroup;

    const leaderGroup = new THREE.Group();
    scene.add(leaderGroup);
    leaderGroupRef.current = leaderGroup;

    let rafId = 0;
    let frameCounter = 0;

    const projectScreen = (world: THREE.Vector3, w: number, h: number) => {
      const v = world.clone().project(camera);
      return {
        x: (v.x * 0.5 + 0.5) * w,
        y: (-v.y * 0.5 + 0.5) * h,
        visible: v.z >= -1 && v.z <= 1,
      };
    };

    const animate = () => {
      rafId = requestAnimationFrame(animate);
      controls.update();
      renderer.render(scene, camera);

      // Update projected 3D labels & annotation pin overlays at ~20fps for crisp zero-jank HUD tracking
      frameCounter += 1;
      if (frameCounter % 3 === 0) {
        const w = container.clientWidth;
        const h = container.clientHeight;
        const cur = propsRef.current;

        if (cur.showLabels && partNodesRef.current.size > 0) {
          const nextLabels: ProjectedLabel[] = [];
          const box = new THREE.Box3();
          const center = new THREE.Vector3();

          partNodesRef.current.forEach(({ object, part }) => {
            if (!object.visible) return;
            box.setFromObject(object);
            if (box.isEmpty()) return;
            box.getCenter(center);
            // Anchor slightly above part's top edge
            center.y = box.max.y + 3;
            const p = projectScreen(center, w, h);
            nextLabels.push({
              id: part.id,
              label: part.label,
              role: part.role,
              x: p.x,
              y: p.y,
              visible: p.visible,
            });
          });

          // Screen-space de-overlap pass so stacked/exploded part callouts never occlude each other
          nextLabels.sort((a, b) => a.y - b.y);
          const minDx = 155;
          const minDy = 28;
          for (let i = 1; i < nextLabels.length; i++) {
            for (let j = 0; j < i; j++) {
              const prev = nextLabels[j];
              const cur = nextLabels[i];
              if (Math.abs(cur.x - prev.x) < minDx && Math.abs(cur.y - prev.y) < minDy) {
                cur.y = prev.y + minDy;
              }
            }
          }

          setProjectedLabels(nextLabels);
        } else {
          setProjectedLabels([]);
        }

        if (cur.revision && cur.annotations.length > 0) {
          const revPins = cur.annotations.filter((a) => a.revisionId === cur.revision?.id);
          const nextPins: ProjectedPin[] = revPins.map((pin, idx) => {
            // Convert Sculta Z-up mm -> Three.js Y-up mm and apply target part explode offset
            let ox = 0;
            let oy = 0;
            let oz = 0;
            if (pin.partId) {
              const entry = partNodesRef.current.get(pin.partId);
              const ev = entry?.part.explodeVectorMm;
              if (ev) {
                ox = ev[0] * cur.explodeFactor;
                oy = ev[2] * cur.explodeFactor;
                oz = -ev[1] * cur.explodeFactor;
              }
            }
            const world = new THREE.Vector3(
              pin.positionMm[0] + ox,
              pin.positionMm[2] + oy,
              -pin.positionMm[1] + oz,
            );
            const p = projectScreen(world, w, h);
            return { pin, index: idx + 1, x: p.x, y: p.y, visible: p.visible };
          });
          setProjectedPins(nextPins);
        } else {
          setProjectedPins([]);
        }
      }
    };
    animate();

    const onResize = () => {
      if (!container) return;
      camera.aspect = container.clientWidth / container.clientHeight;
      camera.updateProjectionMatrix();
      renderer.setSize(container.clientWidth, container.clientHeight);
    };
    window.addEventListener('resize', onResize);

    return () => {
      cancelAnimationFrame(rafId);
      window.removeEventListener('resize', onResize);
      controls.dispose();
      renderer.dispose();
      if (renderer.domElement.parentNode === container) {
        container.removeChild(renderer.domElement);
      }
    };
  }, []);

  // Load revision GLB whenever active revision changes
  useEffect(() => {
    const scene = sceneRef.current;
    if (!scene || !revision) return;

    let cancelled = false;
    setLoadingModel(true);

    const loader = new GLTFLoader();
    const url = `/api/revisions/${encodeURIComponent(revision.id)}/artifacts/glb?v=${encodeURIComponent(revision.createdAt)}`;

    loader.load(
      url,
      (gltf) => {
        if (cancelled) return;

        if (modelRootRef.current) {
          scene.remove(modelRootRef.current);
          modelRootRef.current = null;
        }
        partNodesRef.current.clear();

        const root = new THREE.Group();
        root.add(gltf.scene);

        // Normalize glTF meters -> mm (Sculta writes glTF 2.0 in meters when units("mm") is used)
        const rawBox = new THREE.Box3().setFromObject(gltf.scene);
        const rawSize = new THREE.Vector3();
        rawBox.getSize(rawSize);
        const maxRawDim = Math.max(rawSize.x, rawSize.y, rawSize.z);
        const expectedMaxMm = Math.max(...revision.metrics.bboxMm.size);
        const scale = maxRawDim > 0 && expectedMaxMm > 5 && maxRawDim < expectedMaxMm * 0.05 ? 1000 : 1;
        scaleFactorRef.current = scale;
        gltf.scene.scale.setScalar(scale);
        gltf.scene.updateMatrixWorld(true);

        // Map every named glTF node to its AssemblyPart record
        const partsById = new Map(revision.parts.map((p) => [p.id, p]));
        const matched = new Set<string>();

        gltf.scene.traverse((obj) => {
          if (obj.name && partsById.has(obj.name) && !matched.has(obj.name)) {
            matched.add(obj.name);
            partNodesRef.current.set(obj.name, {
              object: obj,
              basePos: obj.position.clone(),
              part: partsById.get(obj.name)!,
            });
          }
        });

        // Fallback: if exporter flattened mesh names with suffixes (e.g. "esp32_pcb_mesh"), match prefix
        if (matched.size < revision.parts.length) {
          gltf.scene.traverse((obj) => {
            if (!obj.name) return;
            for (const part of revision.parts) {
              if (!matched.has(part.id) && (obj.name === part.id || obj.name.startsWith(`${part.id}_`))) {
                matched.add(part.id);
                partNodesRef.current.set(part.id, {
                  object: obj,
                  basePos: obj.position.clone(),
                  part,
                });
              }
            }
          });
        }

        // Tag every mesh with its owning partId for raycast selection & 3D pinning
        partNodesRef.current.forEach(({ object, part }) => {
          object.traverse((child) => {
            child.userData.partId = part.id;
            if ((child as THREE.Mesh).isMesh) {
              const mesh = child as THREE.Mesh;
              mesh.userData.originalMaterial = mesh.material;
            }
          });
        });

        scene.add(root);
        modelRootRef.current = root;

        // Frame camera nicely on first load
        const fittedBox = new THREE.Box3().setFromObject(root);
        const center = new THREE.Vector3();
        const size = new THREE.Vector3();
        fittedBox.getCenter(center);
        fittedBox.getSize(size);
        const maxDim = Math.max(size.x, size.y, size.z, 40);
        if (controlsRef.current && cameraRef.current) {
          controlsRef.current.target.copy(center);
          cameraRef.current.position.set(
            center.x + maxDim * 1.45,
            center.y + maxDim * 1.15,
            center.z + maxDim * 1.55,
          );
          controlsRef.current.update();
        }
        setLoadingModel(false);
      },
      undefined,
      () => {
        if (!cancelled) setLoadingModel(false);
      },
    );

    return () => {
      cancelled = true;
    };
  }, [revision?.id, revision?.createdAt]);

  // Apply explode offsets, leader lines, visibility, selection highlight, shading, and cutaway plane
  useEffect(() => {
    const scale = scaleFactorRef.current || 1;
    const leaderGroup = leaderGroupRef.current;
    if (leaderGroup) {
      while (leaderGroup.children.length > 0) {
        leaderGroup.remove(leaderGroup.children[0]);
      }
    }

    if (bedGroupRef.current) {
      bedGroupRef.current.visible = showBed;
    }

    const activeClipPlanes = cutEnabled ? [clipPlaneRef.current] : [];
    clipPlaneRef.current.constant = cutHeightMm;

    // Keep part metadata synced if role/explodeVector changed in place
    if (revision) {
      for (const p of revision.parts) {
        const entry = partNodesRef.current.get(p.id);
        if (entry) entry.part = p;
      }
    }

    partNodesRef.current.forEach(({ object, basePos, part }) => {
      const hiddenByUser = Boolean(hiddenParts[part.id]);
      const hiddenBySolo = Boolean(soloPartId && soloPartId !== part.id);
      const hiddenByFilter =
        (roleFilter === 'printable' && !part.printable) ||
        (roleFilter === 'non-printable' && part.printable);

      object.visible = !hiddenByUser && !hiddenBySolo && !hiddenByFilter;

      // Explode offset (Sculta Z-up mm -> Three.js Y-up local space divided by glTF scale)
      const ev = part.explodeVectorMm ?? [0, 0, 0];
      const dx = (ev[0] * explodeFactor) / scale;
      const dy = (ev[2] * explodeFactor) / scale;
      const dz = (-ev[1] * explodeFactor) / scale;
      object.position.set(basePos.x + dx, basePos.y + dy, basePos.z + dz);

      // Subtle dashed leader line when exploded
      if (leaderGroup && object.visible && explodeFactor > 0.02 && (ev[0] !== 0 || ev[1] !== 0 || ev[2] !== 0)) {
        const home = new THREE.Vector3(part.centerMm[0], part.centerMm[2], -part.centerMm[1]);
        const exploded = new THREE.Vector3(
          part.centerMm[0] + ev[0] * explodeFactor,
          part.centerMm[2] + ev[2] * explodeFactor,
          -part.centerMm[1] - ev[1] * explodeFactor,
        );
        const geo = new THREE.BufferGeometry().setFromPoints([home, exploded]);
        const mat = new THREE.LineDashedMaterial({
          color: ROLE_COLORS[part.role],
          dashSize: 2.5,
          gapSize: 2.0,
          transparent: true,
          opacity: selectedPartId === part.id ? 0.9 : 0.35,
        });
        const line = new THREE.Line(geo, mat);
        line.computeLineDistances();
        leaderGroup.add(line);
      }

      const isSelected = selectedPartId === part.id;
      const dimmed = Boolean(selectedPartId && !isSelected);

      object.traverse((child) => {
        if (!(child as THREE.Mesh).isMesh) return;
        const mesh = child as THREE.Mesh;
        const orig = mesh.userData.originalMaterial as THREE.Material | undefined;

        if (shading === 'clay') {
          mesh.material = new THREE.MeshStandardMaterial({
            color: isSelected ? 0xf59e0b : part.printable ? 0xcfd6e0 : 0x7a9688,
            roughness: 0.72,
            metalness: 0.05,
            transparent: dimmed,
            opacity: dimmed ? 0.35 : 1,
            clippingPlanes: activeClipPlanes,
          });
        } else if (shading === 'wireframe') {
          mesh.material = new THREE.MeshBasicMaterial({
            color: isSelected ? 0xf59e0b : ROLE_COLORS[part.role],
            wireframe: true,
            transparent: dimmed,
            opacity: dimmed ? 0.28 : 0.9,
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
            mat.opacity = 0.32;
          }
          mesh.material = mat;
        }
      });
    });
  }, [revision, explodeFactor, selectedPartId, hiddenParts, soloPartId, roleFilter, shading, showBed, cutEnabled, cutHeightMm]);

  const setCameraPreset = (preset: 'iso' | 'top' | 'front' | 'right') => {
    const cam = cameraRef.current;
    const ctrl = controlsRef.current;
    if (!cam || !ctrl) return;
    const target = ctrl.target.clone();
    const dist = 165;
    if (preset === 'iso') cam.position.set(target.x + dist * 0.72, target.y + dist * 0.62, target.z + dist * 0.78);
    if (preset === 'top') cam.position.set(target.x, target.y + dist * 1.15, target.z + 0.01);
    if (preset === 'front') cam.position.set(target.x, target.y + 12, target.z + dist * 1.1);
    if (preset === 'right') cam.position.set(target.x + dist * 1.1, target.y + 12, target.z);
    ctrl.update();
  };

  const handleCanvasClick = (e: React.MouseEvent<HTMLDivElement>) => {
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
      // Remove current explode offset so the stored 3D coordinate is in canonical assembled mm!
      const entry = hitPartId ? partNodesRef.current.get(hitPartId) : undefined;
      const ev = entry?.part.explodeVectorMm ?? [0, 0, 0];
      const worldPt = hit.point;
      const assembledMm: [number, number, number] = [
        Math.round((worldPt.x - ev[0] * explodeFactor) * 100) / 100,
        Math.round((-worldPt.z - ev[1] * explodeFactor) * 100) / 100,
        Math.round((worldPt.y - ev[2] * explodeFactor) * 100) / 100,
      ];
      setPinDraft({
        partId: hitPartId,
        positionMm: assembledMm,
        normal: hit.face ? [hit.face.normal.x, -hit.face.normal.z, hit.face.normal.y] : undefined,
      });
      setPinText('');
    }
  };

  const submitPinDraft = async (sendToAgent: boolean) => {
    if (!pinDraft || !pinText.trim()) return;
    await onCreatePin({
      ...pinDraft,
      text: pinText.trim(),
      severity: pinSeverity,
      sendToAgent,
    });
    setPinDraft(null);
    setPinText('');
    setPinMode(false);
  };

  return (
    <div className="viewport-stage">
      <div
        ref={containerRef}
        className="viewport-canvas-wrap"
        style={{ cursor: pinMode ? 'crosshair' : 'grab' }}
        onClick={handleCanvasClick}
      />

      {/* Projected 3D Part Callout Labels & Pinned Review Markers */}
      <div className="labels-layer">
        {projectedLabels.map(
          (lbl) =>
            lbl.visible && (
              <button
                key={lbl.id}
                type="button"
                className={`part-callout ${selectedPartId === lbl.id ? 'selected' : ''}`}
                style={{ left: `${lbl.x}px`, top: `${lbl.y}px` }}
                onClick={(e) => {
                  e.stopPropagation();
                  onSelectPart(lbl.id);
                }}
              >
                <span className="status-dot" style={{ background: ROLE_COLORS[lbl.role] }} />
                <span>{lbl.label}</span>
                <span className={`role-pill role-${lbl.role}`}>
                  {lbl.role === 'printable' ? 'PRINT' : lbl.role.toUpperCase()}
                </span>
              </button>
            ),
        )}

        {projectedPins.map(
          (item) =>
            item.visible && (
              <button
                key={item.pin.id}
                type="button"
                title={`${item.pin.partId ? `[${item.pin.partId}] ` : ''}${item.pin.text}`}
                className={`pin-marker ${item.pin.status === 'resolved' ? 'resolved' : ''}`}
                style={{ left: `${item.x}px`, top: `${item.y}px` }}
                onClick={(e) => {
                  e.stopPropagation();
                  if (item.pin.partId) onSelectPart(item.pin.partId);
                }}
              >
                {item.index}
              </button>
            ),
        )}
      </div>

      {/* Top CAD Viewport Toolbar */}
      <div className="viewport-overlay-top">
        <div className="toolbar-group">
          <button type="button" onClick={() => setCameraPreset('iso')}>ISO</button>
          <button type="button" onClick={() => setCameraPreset('top')}>Top</button>
          <button type="button" onClick={() => setCameraPreset('front')}>Front</button>
          <button type="button" onClick={() => setCameraPreset('right')}>Right</button>
        </div>

        <div className="toolbar-group">
          <button
            type="button"
            className={shading === 'shaded' ? 'btn-active' : ''}
            onClick={() => setShading('shaded')}
          >
            Shaded
          </button>
          <button
            type="button"
            className={shading === 'clay' ? 'btn-active' : ''}
            onClick={() => setShading('clay')}
          >
            Clay
          </button>
          <button
            type="button"
            className={shading === 'wireframe' ? 'btn-active' : ''}
            onClick={() => setShading('wireframe')}
          >
            Wire
          </button>
        </div>

        <div className="toolbar-group">
          <button
            type="button"
            className={roleFilter === 'all' ? 'btn-active' : ''}
            onClick={() => setRoleFilter('all')}
          >
            All Parts
          </button>
          <button
            type="button"
            className={roleFilter === 'printable' ? 'btn-active' : ''}
            onClick={() => setRoleFilter('printable')}
          >
            Printable Only
          </button>
          <button
            type="button"
            className={roleFilter === 'non-printable' ? 'btn-active' : ''}
            onClick={() => setRoleFilter('non-printable')}
          >
            PCB / HW Only
          </button>
        </div>

        <div className="toolbar-group">
          <button
            type="button"
            className={showLabels ? 'btn-active' : ''}
            onClick={() => setShowLabels((v) => !v)}
            title="Toggle 3D part labels"
          >
            <Tag size={13} /> Labels
          </button>
          <button
            type="button"
            className={showBed ? 'btn-active' : ''}
            onClick={() => setShowBed((v) => !v)}
            title="Toggle Elegoo Centauri 2 256mm build plate"
          >
            <Box size={13} /> 256mm Bed
          </button>
          <button
            type="button"
            className={pinMode ? 'btn-primary' : ''}
            onClick={() => setPinMode((v) => !v)}
            title="Click any part surface to drop a 3D comment pin for your agent"
          >
            <MapPin size={13} /> {pinMode ? 'Click Part to Pin…' : 'Pin Note'}
          </button>
        </div>
      </div>

      {/* Inline 3D Pin Composer Modal */}
      {pinDraft && (
        <div className="pin-composer" onClick={(e) => e.stopPropagation()}>
          <div className="card-row">
            <strong style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <Crosshair size={14} color="#f59e0b" />
              Pin 3D Feedback {pinDraft.partId ? `on ${pinDraft.partId}` : ''}
            </strong>
            <span className="mono" style={{ fontSize: 11, color: '#9aa4b2' }}>
              [{pinDraft.positionMm.join(', ')}] mm
            </span>
          </div>
          <textarea
            rows={3}
            autoFocus
            placeholder="e.g. Widen the USB-C cutout by 1.5mm and add a 1mm chamfer on the lid lip..."
            value={pinText}
            onChange={(e) => setPinText(e.target.value)}
          />
          <div className="card-row">
            <select
              value={pinSeverity}
              onChange={(e) => setPinSeverity(e.target.value as 'note' | 'change_request' | 'blocker')}
              style={{ width: 150 }}
            >
              <option value="change_request">Change Request</option>
              <option value="blocker">Blocker (Must Fix)</option>
              <option value="note">Design Note</option>
            </select>
            <div style={{ display: 'flex', gap: 6 }}>
              <button type="button" onClick={() => setPinDraft(null)}>
                Cancel
              </button>
              <button type="button" onClick={() => void submitPinDraft(false)} disabled={!pinText.trim()}>
                Save Pin
              </button>
              <button
                type="button"
                className="btn-primary"
                onClick={() => void submitPinDraft(true)}
                disabled={!pinText.trim()}
              >
                Send to Agent
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Bottom Explode & Section Cutaway Dock */}
      <div className="viewport-overlay-bottom">
        <div className="explode-dock">
          <Layers size={14} color="#f59e0b" />
          <span className="slider-label">EXPLODE {Math.round(explodeFactor * 100)}%</span>
          <input
            type="range"
            min={0}
            max={100}
            value={Math.round(explodeFactor * 100)}
            onChange={(e) => onExplodeChange(Number(e.target.value) / 100)}
          />
          <button
            type="button"
            className={explodeFactor === 0 ? 'btn-active' : ''}
            onClick={() => onExplodeChange(0)}
          >
            Assembled
          </button>
          <button
            type="button"
            className={explodeFactor > 0.3 && explodeFactor < 0.8 ? 'btn-active' : ''}
            onClick={() => onExplodeChange(0.55)}
          >
            Exploded
          </button>
          <button
            type="button"
            className={explodeFactor >= 0.95 ? 'btn-active' : ''}
            onClick={() => onExplodeChange(1)}
          >
            Full
          </button>
        </div>

        <div className="explode-dock">
          <button
            type="button"
            className={cutEnabled ? 'btn-active' : ''}
            onClick={() => setCutEnabled((v) => !v)}
          >
            <Scissors size={13} /> Z-Cutaway
          </button>
          {cutEnabled && (
            <>
              <input
                type="range"
                min={0}
                max={120}
                value={cutHeightMm}
                onChange={(e) => setCutHeightMm(Number(e.target.value))}
              />
              <span className="slider-label">Z ≤ {cutHeightMm}mm</span>
            </>
          )}
          {soloPartId && (
            <button type="button" className="btn-primary" onClick={() => onSelectPart(undefined)}>
              <Eye size={13} /> Exit Solo ({soloPartId})
            </button>
          )}
          {loadingModel && <span className="slider-label">Loading GLB…</span>}
        </div>
      </div>

      {/* Subtle hint badge */}
      {!pinDraft && (
        <div
          style={{
            position: 'absolute',
            bottom: 58,
            left: 14,
            fontSize: 11,
            color: 'rgba(154,164,178,0.68)',
            pointerEvents: 'none',
          }}
        >
          Click any part or label to inspect individually · Shift+Click to drop a 3D comment pin
        </div>
      )}
    </div>
  );
};
