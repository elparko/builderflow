import * as THREE from 'three';
import type { PcbComponent, PcbLayoutData } from './PcbBoardExplorer';

export interface PcbHighlightDetail {
  ref?: string | null;
  net?: string | null;
}

export interface Pcb3DOverlayAppearance {
  shading: 'shaded' | 'clay' | 'wireframe';
  partSelected: boolean;
  partDimmed: boolean;
}

export interface Pcb3DOverlayController {
  applyHighlight: (detail: PcbHighlightDetail) => void;
  setClippingPlanes: (planes: THREE.Plane[]) => void;
  setAppearance: (appearance: Pcb3DOverlayAppearance) => void;
  dispose: () => void;
}

export interface Pcb3DGroup extends THREE.Group {
  userData: THREE.Group['userData'] & {
    isPcbOverlayRoot?: boolean;
    pcbController?: Pcb3DOverlayController;
  };
}

const COPPER_BASE = new THREE.Color('#d8a24a');
const HIGHLIGHT_BLUE = new THREE.Color('#3b82f6');
const HIGHLIGHT_BLUE_BRIGHT = new THREE.Color('#60a5fa');
const SELECT_AMBER = new THREE.Color('#6b3508');

interface ManagedMaterialState {
  material: THREE.MeshStandardMaterial;
  baseColor: THREE.Color;
  baseEmissive: THREE.Color;
  baseEmissiveIntensity: number;
  baseOpacity: number;
  baseTransparent: boolean;
  baseWireframe: boolean;
  pcbRef?: string;
  pcbNet?: string;
  isSubstrate?: boolean;
  isKeepout?: boolean;
}

function mixNetColor(hex: string | undefined, factor: number): THREE.Color {
  if (!hex) return COPPER_BASE.clone();
  try {
    return COPPER_BASE.clone().lerp(new THREE.Color(hex), factor);
  } catch {
    return COPPER_BASE.clone();
  }
}

function isUnconnectedNet(netName: string): boolean {
  const n = netName.trim().toUpperCase();
  return !n || n === 'NC' || n === 'UNCONNECTED';
}

/**
 * Build the exact FR-4 board silhouette in PCB XY space (mm),
 * carving concave corner relief arcs matching `cornerReliefCenters`
 * and drilling the 4× M3 mounting holes.
 */
function createFr4BoardGeometry(board: PcbLayoutData['board']): THREE.ExtrudeGeometry {
  const hw = board.widthMm / 2;
  const hh = board.heightMm / 2;
  const r = board.cornerReliefRadiusMm;

  const shape = new THREE.Shape();

  if (r > 0 && board.cornerReliefCenters.length === 4) {
    // Expect corner centers near (±cx, ±cy)
    const cxAbs = Math.abs(board.cornerReliefCenters[0][0]);
    const cyAbs = Math.abs(board.cornerReliefCenters[0][1]);
    const dxEdge = hw - cxAbs;
    const dyEdge = hh - cyAbs;
    const canArc = dxEdge >= 0 && dxEdge < r && dyEdge >= 0 && dyEdge < r;

    if (canArc) {
      const yInt = Math.sqrt(Math.max(0, r * r - dxEdge * dxEdge));
      const xInt = Math.sqrt(Math.max(0, r * r - dyEdge * dyEdge));

      // Trace CCW in XY plane:
      // Bottom edge -> BR relief -> Right edge -> TR relief -> Top edge -> TL relief -> Left edge -> BL relief
      const brCenter = { x: cxAbs, y: -cyAbs };
      const trCenter = { x: cxAbs, y: cyAbs };
      const tlCenter = { x: -cxAbs, y: cyAbs };
      const blCenter = { x: -cxAbs, y: -cyAbs };

      shape.moveTo(-cxAbs + xInt, -hh);
      shape.lineTo(cxAbs - xInt, -hh);

      // BR concave arc around (cxAbs, -cyAbs)
      shape.absarc(
        brCenter.x,
        brCenter.y,
        r,
        Math.atan2(-hh - brCenter.y, cxAbs - xInt - brCenter.x),
        Math.atan2(-cyAbs + yInt - brCenter.y, hw - brCenter.x),
        true,
      );

      // Right edge up to TR arc
      shape.lineTo(hw, cyAbs - yInt);
      shape.absarc(
        trCenter.x,
        trCenter.y,
        r,
        Math.atan2(cyAbs - yInt - trCenter.y, hw - trCenter.x),
        Math.atan2(hh - trCenter.y, cxAbs - xInt - trCenter.x),
        true,
      );

      // Top edge left to TL arc
      shape.lineTo(-cxAbs + xInt, hh);
      shape.absarc(
        tlCenter.x,
        tlCenter.y,
        r,
        Math.atan2(hh - tlCenter.y, -cxAbs + xInt - tlCenter.x),
        Math.atan2(cyAbs - yInt - tlCenter.y, -hw - tlCenter.x),
        true,
      );

      // Left edge down to BL arc
      shape.lineTo(-hw, -cyAbs + yInt);
      shape.absarc(
        blCenter.x,
        blCenter.y,
        r,
        Math.atan2(-cyAbs + yInt - blCenter.y, -hw - blCenter.x),
        Math.atan2(-hh - blCenter.y, -cxAbs + xInt - blCenter.x),
        true,
      );
      shape.closePath();
    } else {
      shape.moveTo(-hw, -hh);
      shape.lineTo(hw, -hh);
      shape.lineTo(hw, hh);
      shape.lineTo(-hw, hh);
      shape.closePath();
    }
  } else {
    shape.moveTo(-hw, -hh);
    shape.lineTo(hw, -hh);
    shape.lineTo(hw, hh);
    shape.lineTo(-hw, hh);
    shape.closePath();
  }

  for (const hole of board.mountingHoles) {
    const holePath = new THREE.Path();
    holePath.absarc(hole.x, hole.y, hole.drillMm / 2, 0, Math.PI * 2, true);
    shape.holes.push(holePath);
  }

  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: board.thicknessMm,
    bevelEnabled: false,
    curveSegments: 24,
  });

  // Rotate so shape (x, y) and extrusion z map to Three.js (x, z, -y) while
  // preserving ExtrudeGeometry's exact analytic flat cap & side normals.
  geo.rotateX(-Math.PI / 2);
  geo.computeBoundingBox();
  return geo;
}

/**
 * Create a tiny crisp procedural silkscreen label texture for the ESP32-S3 RF shield can.
 */
function createWroomShieldTexture(): THREE.CanvasTexture | null {
  if (typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 512;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  // Brushed aluminum base
  const grad = ctx.createLinearGradient(0, 0, 512, 512);
  grad.addColorStop(0, '#cfd6df');
  grad.addColorStop(0.5, '#b8c1cc');
  grad.addColorStop(1, '#cdd4dd');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 512, 512);

  // Subtle horizontal brushed grain
  ctx.fillStyle = 'rgba(255,255,255,0.06)';
  for (let y = 0; y < 512; y += 4) {
    ctx.fillRect(0, y, 512, 1);
  }

  // Subtle recessed border frame
  ctx.strokeStyle = 'rgba(71, 85, 105, 0.35)';
  ctx.lineWidth = 6;
  ctx.strokeRect(24, 24, 464, 464);

  // Laser-etched marking
  ctx.fillStyle = 'rgba(30, 41, 59, 0.72)';
  ctx.font = 'bold 46px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('ESP32-S3', 256, 210);
  ctx.font = '600 32px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.fillText('WROOM-1', 256, 266);
  ctx.fillStyle = 'rgba(51, 65, 85, 0.52)';
  ctx.font = '500 22px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.fillText('N16R8 · Wi-Fi / BLE 5', 256, 326);

  // Pin 1 dimple indicator in bottom-right (Wait: pin 1 is at +X,+Y corner in PCB coords -> top-right in UV)
  ctx.fillStyle = 'rgba(30, 41, 59, 0.55)';
  ctx.beginPath();
  ctx.arc(438, 74, 14, 0, Math.PI * 2);
  ctx.fill();

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

/**
 * Create a clean subtle silkscreen texture for the FR-4 top face board ID & component outline hints.
 */
function createBoardSilkscreenGroup(
  board: PcbLayoutData['board'],
  topY: number,
  clippingPlanes: THREE.Plane[],
): THREE.Group {
  const group = new THREE.Group();
  group.name = 'pcb_silkscreen_and_keepout';

  // RF keepout dashed perimeter + diagonal hatch
  if (board.rfKeepout) {
    const rf = board.rfKeepout;
    const xMin = rf.xMin;
    const xMax = rf.xMax;
    const zMin = -rf.yMax;
    const zMax = -rf.yMin;
    const y = topY + 0.025;

    const borderPts = [
      new THREE.Vector3(xMin, y, zMin),
      new THREE.Vector3(xMax, y, zMin),
      new THREE.Vector3(xMax, y, zMax),
      new THREE.Vector3(xMin, y, zMax),
    ];
    const borderGeo = new THREE.BufferGeometry().setFromPoints(borderPts);
    const borderMat = new THREE.LineDashedMaterial({
      color: 0xf59e0b,
      dashSize: 0.9,
      gapSize: 0.55,
      transparent: true,
      opacity: 0.72,
      clippingPlanes,
    });
    const borderLoop = new THREE.LineLoop(borderGeo, borderMat);
    borderLoop.computeLineDistances();
    group.add(borderLoop);

    // Subtle 45° diagonal hatch lines inside keepout box
    const hatchVerts: number[] = [];
    const w = xMax - xMin;
    const h = zMax - zMin;
    const step = 1.8;
    for (let d = -h; d <= w; d += step) {
      let x0 = xMin + d;
      let z0 = zMin;
      let x1 = xMin + d + h;
      let z1 = zMax;
      if (x0 < xMin) {
        z0 += xMin - x0;
        x0 = xMin;
      }
      if (x1 > xMax) {
        z1 -= x1 - xMax;
        x1 = xMax;
      }
      if (x0 <= xMax && x1 >= xMin && z0 <= zMax && z1 >= zMin) {
        hatchVerts.push(x0, y, z0, x1, y, z1);
      }
    }
    if (hatchVerts.length > 0) {
      const hatchGeo = new THREE.BufferGeometry();
      hatchGeo.setAttribute('position', new THREE.Float32BufferAttribute(hatchVerts, 3));
      const hatchMat = new THREE.LineBasicMaterial({
        color: 0xf59e0b,
        transparent: true,
        opacity: 0.28,
        clippingPlanes,
      });
      group.add(new THREE.LineSegments(hatchGeo, hatchMat));
    }
  }

  return group;
}

/**
 * Construct a high-craft procedural 3D PCB assembly aligned 1:1 with `custom_carrier_pcb`.
 * Coordinates inside the returned group are in **mm** in Three.js Y-up space:
 *   threeX = pcbX, threeY = scultaZ, threeZ = -pcbY
 */
export function buildPcb3DGroup(
  layout: PcbLayoutData,
  pcbBounds: THREE.Box3,
  clippingPlanes: THREE.Plane[] = [],
  ownerPartId = 'custom_carrier_pcb',
): Pcb3DGroup {
  const root = new THREE.Group() as Pcb3DGroup;
  root.name = 'pcb_3d_overlay';
  root.userData.isPcbOverlayRoot = true;

  const { board, components, nets, traces, vias } = layout;
  const bottomY = Number.isFinite(pcbBounds.min.y) ? pcbBounds.min.y : 6.6;
  const topY = bottomY + board.thicknessMm;
  const pcbBoundsMaxY = Number.isFinite(pcbBounds.max.y) ? pcbBounds.max.y : topY + 5.2;
  const j2RiserHeight = Math.max(5.2, pcbBoundsMaxY - topY);

  const managedMaterials: ManagedMaterialState[] = [];
  const registerMat = (
    material: THREE.MeshStandardMaterial,
    meta: { pcbRef?: string; pcbNet?: string; isSubstrate?: boolean; isKeepout?: boolean } = {},
  ) => {
    material.clippingPlanes = clippingPlanes;
    material.clipShadows = true;
    managedMaterials.push({
      material,
      baseColor: material.color.clone(),
      baseEmissive: material.emissive ? material.emissive.clone() : new THREE.Color(0x000000),
      baseEmissiveIntensity: material.emissiveIntensity ?? 0,
      baseOpacity: material.opacity,
      baseTransparent: material.transparent,
      baseWireframe: material.wireframe,
      ...meta,
    });
    return material;
  };

  const tagMesh = (
    mesh: THREE.Object3D,
    extra?: { pcbRef?: string; pcbComponent?: PcbComponent; pcbNet?: string; pcbLayer?: string },
  ) => {
    mesh.userData.isPcbOverlay = true;
    mesh.userData.partId = ownerPartId;
    if (extra) Object.assign(mesh.userData, extra);
  };

  const netByName = new Map(nets.map((n) => [n.name, n]));
  const componentConnectedNets = new Map<string, Set<string>>();
  const netConnectedRefs = new Map<string, Set<string>>();

  for (const c of components) {
    const cNets = new Set<string>();
    for (const p of c.pins) {
      if (isUnconnectedNet(p.net)) continue;
      cNets.add(p.net);
      const rSet = netConnectedRefs.get(p.net) ?? new Set<string>();
      rSet.add(c.ref);
      netConnectedRefs.set(p.net, rSet);
    }
    componentConnectedNets.set(c.ref, cNets);
  }
  for (const n of nets) {
    const rSet = netConnectedRefs.get(n.name) ?? new Set<string>();
    for (const r of n.components) rSet.add(r);
    netConnectedRefs.set(n.name, rSet);
  }

  // ---------------------------------------------------------------------------
  // 1. Crisp FR-4 Substrate with Corner Relief Cutouts & 4× M3 Drilled Holes
  // ---------------------------------------------------------------------------
  const fr4Geo = createFr4BoardGeometry(board);
  const soldermaskMat = registerMat(
    new THREE.MeshStandardMaterial({
      color: 0x171a20,
      roughness: 0.72,
      metalness: 0.06,
      side: THREE.FrontSide,
    }),
    { isSubstrate: true },
  );
  const fr4EdgeMat = registerMat(
    new THREE.MeshStandardMaterial({
      color: 0x7a7158,
      roughness: 0.82,
      metalness: 0.02,
      side: THREE.FrontSide,
    }),
    { isSubstrate: true },
  );
  const fr4Mesh = new THREE.Mesh(fr4Geo, [soldermaskMat, fr4EdgeMat]);
  fr4Mesh.position.y = bottomY;
  fr4Mesh.name = 'pcb_fr4_substrate';
  tagMesh(fr4Mesh);
  root.add(fr4Mesh);

  // Subtle RF Keepout frame & hatch on F.Cu
  const keepoutGroup = createBoardSilkscreenGroup(board, topY, clippingPlanes);
  root.add(keepoutGroup);

  // ---------------------------------------------------------------------------
  // 2. Shared Metallic Materials (copper traces per net/layer, gold ENIG, drill)
  // ---------------------------------------------------------------------------
  const traceMatCache = new Map<string, THREE.MeshStandardMaterial>();
  const getTraceMaterial = (netName: string, layer: 'F.Cu' | 'B.Cu') => {
    const key = `${layer}::${netName}`;
    let mat = traceMatCache.get(key);
    if (!mat) {
      const net = netByName.get(netName);
      const tinted = mixNetColor(net?.color, layer === 'F.Cu' ? 0.3 : 0.42);
      mat = registerMat(
        new THREE.MeshStandardMaterial({
          color: tinted,
          metalness: 0.72,
          roughness: 0.3,
          polygonOffset: true,
          polygonOffsetFactor: -1,
          polygonOffsetUnits: -1,
        }),
        { pcbNet: netName },
      );
      traceMatCache.set(key, mat);
    }
    return mat;
  };

  const goldPadMatCache = new Map<string, THREE.MeshStandardMaterial>();
  const getPadMaterial = (netName: string, ownerRef?: string) => {
    const key = `${ownerRef ?? ''}::${netName}`;
    let mat = goldPadMatCache.get(key);
    if (!mat) {
      mat = registerMat(
        new THREE.MeshStandardMaterial({
          color: 0xdcb352,
          metalness: 0.85,
          roughness: 0.25,
          polygonOffset: true,
          polygonOffsetFactor: -2,
          polygonOffsetUnits: -2,
        }),
        { pcbNet: isUnconnectedNet(netName) ? undefined : netName, pcbRef: ownerRef },
      );
      goldPadMatCache.set(key, mat);
    }
    return mat;
  };

  const sharedGoldRingMat = registerMat(
    new THREE.MeshStandardMaterial({
      color: 0xdcb352,
      metalness: 0.85,
      roughness: 0.25,
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    }),
    { isSubstrate: true },
  );

  const sharedDrillMat = registerMat(
    new THREE.MeshStandardMaterial({
      color: 0x0a0d0c,
      metalness: 0.15,
      roughness: 0.85,
    }),
    { isSubstrate: true },
  );

  // ---------------------------------------------------------------------------
  // 3. Top (F.Cu) & Bottom (B.Cu) 3D Copper Traces
  // ---------------------------------------------------------------------------
  const tracesGroup = new THREE.Group();
  tracesGroup.name = 'pcb_copper_traces';
  const traceHeight = 0.05;
  const unitBoxGeo = new THREE.BoxGeometry(1, 1, 1);
  const unitCylGeo = new THREE.CylinderGeometry(0.5, 0.5, 1, 12);

  for (const trace of traces) {
    const isTop = trace.layer === 'F.Cu';
    const yCenter = isTop ? topY + 0.035 : bottomY - 0.035;
    const width = Math.max(0.18, trace.widthMm);
    const mat = getTraceMaterial(trace.net, trace.layer);

    for (let i = 1; i < trace.points.length; i++) {
      const [x0, y0] = trace.points[i - 1];
      const [x1, y1] = trace.points[i];
      const dx = x1 - x0;
      const dz = -y1 - -y0;
      const len = Math.hypot(dx, dz);
      if (len < 0.005) continue;

      const segMesh = new THREE.Mesh(unitBoxGeo, mat);
      segMesh.scale.set(len, traceHeight, width);
      segMesh.position.set((x0 + x1) * 0.5, yCenter, -(y0 + y1) * 0.5);
      segMesh.rotation.y = -Math.atan2(dz, dx);
      tagMesh(segMesh, { pcbNet: trace.net, pcbLayer: trace.layer });
      tracesGroup.add(segMesh);

      // Rounded bend cap at each vertex for crisp copper traces
      if (i > 1) {
        const cap = new THREE.Mesh(unitCylGeo, mat);
        cap.scale.set(width, traceHeight + 0.0008, width);
        cap.position.set(x0, yCenter, -y0);
        tagMesh(cap, { pcbNet: trace.net, pcbLayer: trace.layer });
        tracesGroup.add(cap);
      }
    }

    // End caps
    for (const endIdx of [0, trace.points.length - 1]) {
      const [ex, ey] = trace.points[endIdx];
      const cap = new THREE.Mesh(unitCylGeo, mat);
      cap.scale.set(width, traceHeight + 0.0008, width);
      cap.position.set(ex, yCenter, -ey);
      tagMesh(cap, { pcbNet: trace.net, pcbLayer: trace.layer });
      tracesGroup.add(cap);
    }
  }
  root.add(tracesGroup);

  // ---------------------------------------------------------------------------
  // 4. Gold ENIG Mounting Hole Rings (4× M3) & Plated Barrels
  // ---------------------------------------------------------------------------
  const holesGroup = new THREE.Group();
  holesGroup.name = 'pcb_mounting_holes';
  for (const hole of board.mountingHoles) {
    const innerR = hole.drillMm / 2;
    const outerR = innerR + Math.max(0.75, hole.drillMm * 0.25);

    const ringGeo = new THREE.RingGeometry(innerR, outerR, 28);
    ringGeo.rotateX(-Math.PI / 2);

    const topRing = new THREE.Mesh(ringGeo, sharedGoldRingMat);
    topRing.position.set(hole.x, topY + 0.015, -hole.y);
    tagMesh(topRing);
    holesGroup.add(topRing);

    const botRing = new THREE.Mesh(ringGeo, sharedGoldRingMat);
    botRing.position.set(hole.x, bottomY - 0.015, -hole.y);
    tagMesh(botRing);
    holesGroup.add(botRing);

    const barrelGeo = new THREE.CylinderGeometry(innerR - 0.012, innerR - 0.012, board.thicknessMm + 0.02, 24, 1, true);
    const barrel = new THREE.Mesh(barrelGeo, sharedGoldRingMat);
    barrel.position.set(hole.x, (bottomY + topY) * 0.5, -hole.y);
    tagMesh(barrel);
    holesGroup.add(barrel);
  }
  root.add(holesGroup);

  // ---------------------------------------------------------------------------
  // 5. 34 Plated Vias (Gold Annular Cylinder + Dark Drill Center)
  // ---------------------------------------------------------------------------
  const viasGroup = new THREE.Group();
  viasGroup.name = 'pcb_vias';
  const viaMatCache = new Map<string, THREE.MeshStandardMaterial>();
  const getViaMat = (netName: string) => {
    let mat = viaMatCache.get(netName);
    if (!mat) {
      mat = registerMat(
        new THREE.MeshStandardMaterial({
          color: 0xdcb352,
          metalness: 0.85,
          roughness: 0.25,
          polygonOffset: true,
          polygonOffsetFactor: -2,
          polygonOffsetUnits: -2,
        }),
        { pcbNet: netName },
      );
      viaMatCache.set(netName, mat);
    }
    return mat;
  };

  const viaSpan = board.thicknessMm + 0.085;
  const viaMidY = (bottomY + topY) * 0.5;
  for (const via of vias) {
    const outerD = Math.max(0.42, via.sizeMm);
    const drillD = Math.max(0.18, via.drillMm);
    const outerMesh = new THREE.Mesh(unitCylGeo, getViaMat(via.net));
    outerMesh.scale.set(outerD, viaSpan, outerD);
    outerMesh.position.set(via.x, viaMidY, -via.y);
    tagMesh(outerMesh, { pcbNet: via.net });
    viasGroup.add(outerMesh);

    const drillMesh = new THREE.Mesh(unitCylGeo, sharedDrillMat);
    drillMesh.scale.set(drillD, viaSpan + 0.02, drillD);
    drillMesh.position.set(via.x, viaMidY, -via.y);
    tagMesh(drillMesh, { pcbNet: via.net });
    viasGroup.add(drillMesh);
  }
  root.add(viasGroup);

  // ---------------------------------------------------------------------------
  // 6. Gold ENIG Component Pads
  // ---------------------------------------------------------------------------
  const padsGroup = new THREE.Group();
  padsGroup.name = 'pcb_pads';
  for (const comp of components) {
    for (const pin of comp.pins) {
      const isEpad = pin.name.toUpperCase().includes('EPAD');
      const isShield = pin.name.toUpperCase().startsWith('SHD');
      const padMat = getPadMaterial(pin.net, comp.ref);
      const padY = topY + 0.038;

      if (isEpad) {
        const epad = new THREE.Mesh(unitBoxGeo, padMat);
        epad.scale.set(3.8, 0.055, 3.8);
        epad.position.set(pin.x, padY, -pin.y);
        tagMesh(epad, { pcbRef: comp.ref, pcbNet: pin.net, pcbComponent: comp });
        padsGroup.add(epad);
      } else if (comp.ref === 'U2' && pin.num === '4') {
        const tabPad = new THREE.Mesh(unitBoxGeo, padMat);
        tabPad.scale.set(3.3, 0.055, 1.5);
        tabPad.position.set(pin.x, padY, -pin.y);
        tagMesh(tabPad, { pcbRef: comp.ref, pcbNet: pin.net, pcbComponent: comp });
        padsGroup.add(tabPad);
      } else if (isShield) {
        const sPad = new THREE.Mesh(unitBoxGeo, padMat);
        sPad.scale.set(1.2, 0.06, 0.9);
        sPad.position.set(pin.x, padY, -pin.y);
        tagMesh(sPad, { pcbRef: comp.ref, pcbNet: pin.net, pcbComponent: comp });
        padsGroup.add(sPad);
      } else if (comp.ref === 'J2') {
        const thtRing = new THREE.Mesh(unitCylGeo, padMat);
        thtRing.scale.set(1.65, 0.06, 1.65);
        thtRing.position.set(pin.x, padY, -pin.y);
        tagMesh(thtRing, { pcbRef: comp.ref, pcbNet: pin.net, pcbComponent: comp });
        padsGroup.add(thtRing);
      } else if (comp.ref === 'U1') {
        const castPad = new THREE.Mesh(unitBoxGeo, padMat);
        const onSide = Math.abs(pin.x - (comp.x - comp.widthMm / 2)) < 1.2;
        castPad.scale.set(onSide ? 1.05 : 0.72, 0.06, onSide ? 0.72 : 1.05);
        castPad.position.set(pin.x, padY, -pin.y);
        tagMesh(castPad, { pcbRef: comp.ref, pcbNet: pin.net, pcbComponent: comp });
        padsGroup.add(castPad);
      } else if (comp.category === 'passive' || comp.category === 'led') {
        const is0805 = comp.footprint.includes('0805');
        const rotRad = (comp.rotationDeg * Math.PI) / 180;
        const pMesh = new THREE.Mesh(unitBoxGeo, padMat);
        pMesh.scale.set(is0805 ? 0.95 : 0.75, 0.055, is0805 ? 1.4 : 0.92);
        pMesh.position.set(pin.x, padY, -pin.y);
        pMesh.rotation.y = rotRad;
        tagMesh(pMesh, { pcbRef: comp.ref, pcbNet: pin.net, pcbComponent: comp });
        padsGroup.add(pMesh);
      } else {
        const pMesh = new THREE.Mesh(unitBoxGeo, padMat);
        pMesh.scale.set(0.7, 0.055, 0.55);
        pMesh.position.set(pin.x, padY, -pin.y);
        tagMesh(pMesh, { pcbRef: comp.ref, pcbNet: pin.net, pcbComponent: comp });
        padsGroup.add(pMesh);
      }
    }
  }
  root.add(padsGroup);

  // ---------------------------------------------------------------------------
  // 7. Procedural 3D Models for All 19 Components (seated flush on F.Cu topY)
  // ---------------------------------------------------------------------------
  const compsGroup = new THREE.Group();
  compsGroup.name = 'pcb_components';

  const makeCompMats = (ref: string) => ({
    darkBody: () =>
      registerMat(new THREE.MeshStandardMaterial({ color: 0x1b1f25, roughness: 0.62, metalness: 0.08 }), {
        pcbRef: ref,
      }),
    darkFr4: () =>
      registerMat(new THREE.MeshStandardMaterial({ color: 0x1a1d23, roughness: 0.68, metalness: 0.06 }), {
        pcbRef: ref,
      }),
    brushedSteel: () =>
      registerMat(new THREE.MeshStandardMaterial({ color: 0xcbd5e1, roughness: 0.28, metalness: 0.88 }), {
        pcbRef: ref,
      }),
    aluminumCan: (map?: THREE.Texture | null) =>
      registerMat(
        new THREE.MeshStandardMaterial({
          color: 0xd1d5db,
          map: map ?? undefined,
          roughness: 0.3,
          metalness: 0.82,
        }),
        { pcbRef: ref },
      ),
    gold: () =>
      registerMat(new THREE.MeshStandardMaterial({ color: 0xdcb352, roughness: 0.24, metalness: 0.9 }), {
        pcbRef: ref,
      }),
    silverLead: () =>
      registerMat(new THREE.MeshStandardMaterial({ color: 0xdbe2ea, roughness: 0.24, metalness: 0.92 }), {
        pcbRef: ref,
      }),
    ceramic: () =>
      registerMat(new THREE.MeshStandardMaterial({ color: 0xb99156, roughness: 0.42, metalness: 0.08 }), {
        pcbRef: ref,
      }),
    charcoal: () =>
      registerMat(new THREE.MeshStandardMaterial({ color: 0x22262c, roughness: 0.58, metalness: 0.1 }), {
        pcbRef: ref,
      }),
    buttonCap: () =>
      registerMat(new THREE.MeshStandardMaterial({ color: 0xe6d4a8, roughness: 0.36, metalness: 0.35 }), {
        pcbRef: ref,
      }),
    blackPlastic: () =>
      registerMat(new THREE.MeshStandardMaterial({ color: 0x171a1f, roughness: 0.68, metalness: 0.04 }), {
        pcbRef: ref,
      }),
  });

  const wroomLabelTex = createWroomShieldTexture();

  for (const comp of components) {
    const cGroup = new THREE.Group();
    cGroup.name = `pcb_comp_${comp.ref}`;
    cGroup.position.set(comp.x, topY, -comp.y);
    cGroup.rotation.y = (comp.rotationDeg * Math.PI) / 180;
    cGroup.userData.pcbRef = comp.ref;
    cGroup.userData.pcbComponent = comp;
    cGroup.userData.partId = ownerPartId;

    const mats = makeCompMats(comp.ref);
    const addPart = (mesh: THREE.Mesh) => {
      tagMesh(mesh, { pcbRef: comp.ref, pcbComponent: comp });
      cGroup.add(mesh);
      return mesh;
    };

    if (comp.ref === 'U1') {
      // ESP32-S3-WROOM-1 (25.5 × 18.0 mm; antenna overhang on +X)
      const baseMat = mats.darkFr4();
      const base = new THREE.Mesh(unitBoxGeo, baseMat);
      base.scale.set(25.5, 0.8, 18.0);
      base.position.set(0, 0.4, 0);
      addPart(base);

      // Brushed silver-aluminum RF shield can on -X side (leaving castellated pads & +X antenna clear)
      const canW = 15.8;
      const canH = 2.4;
      const canD = 15.8;
      const canSideMat = mats.aluminumCan();
      const canTopMat = mats.aluminumCan(wroomLabelTex);
      const canGeo = new THREE.BoxGeometry(canW, canH, canD);
      const can = new THREE.Mesh(canGeo, [
        canSideMat,
        canSideMat,
        canTopMat,
        canSideMat,
        canSideMat,
        canSideMat,
      ]);
      can.position.set(-3.75, 0.8 + canH / 2, 0);
      addPart(can);

      // Subtle bevel rim around RF shield base
      const rim = new THREE.Mesh(unitBoxGeo, canSideMat);
      rim.scale.set(canW + 0.35, 0.22, canD + 0.35);
      rim.position.set(-3.75, 0.91, 0);
      addPart(rim);

      // Exposed gold meandering PCB antenna on +X overhang (local X ≈ +6.8 .. +12.0)
      const antMat = mats.gold();
      const antSegs: [number, number, number, number][] = [
        // [centerX, centerZ, sizeX, sizeZ]
        [7.4, 3.2, 0.55, 6.2],
        [8.9, 6.0, 3.4, 0.55],
        [10.4, 2.2, 0.55, 7.6],
        [11.3, -1.6, 2.2, 0.55],
        [12.1, 2.8, 0.55, 9.2],
        [10.4, -5.2, 3.9, 0.55],
        [8.6, -2.5, 0.55, 5.4],
        [7.5, 0.0, 2.2, 0.55],
      ];
      for (const [ax, az, sx, sz] of antSegs) {
        const seg = new THREE.Mesh(unitBoxGeo, antMat);
        seg.scale.set(sx, 0.06, sz);
        seg.position.set(ax, 0.83, az);
        addPart(seg);
      }

      // Castellated edge half-pads along top, bottom, and -X edges
      const castMat = mats.gold();
      for (let i = 0; i < 14; i++) {
        const lx = -11.3 + i * 1.27;
        for (const side of [-1, 1]) {
          const pad = new THREE.Mesh(unitBoxGeo, castMat);
          pad.scale.set(0.58, 0.55, 0.5);
          pad.position.set(lx, 0.28, side * 8.95);
          addPart(pad);
        }
      }
      for (let i = 0; i < 11; i++) {
        const lz = -6.35 + i * 1.27;
        const pad = new THREE.Mesh(unitBoxGeo, castMat);
        pad.scale.set(0.5, 0.55, 0.58);
        pad.position.set(-12.7, 0.28, lz);
        addPart(pad);
      }
    } else if (comp.ref === 'J1') {
      // USB-C 16P Receptacle (7.35 × 3.16 × 8.94 mm), recessed mouth facing -X
      const shellMat = mats.brushedSteel();
      const darkInMat = mats.blackPlastic();
      const goldMat = mats.gold();
      const L = 7.35;
      const H = 3.16;
      const W = 8.94;
      const wall = 0.38;

      // Top & bottom plates
      const topPlate = new THREE.Mesh(unitBoxGeo, shellMat);
      topPlate.scale.set(L, wall, W);
      topPlate.position.set(0, H - wall / 2, 0);
      addPart(topPlate);

      const botPlate = new THREE.Mesh(unitBoxGeo, shellMat);
      botPlate.scale.set(L, wall, W);
      botPlate.position.set(0, wall / 2, 0);
      addPart(botPlate);

      // Left & right side walls
      for (const s of [-1, 1]) {
        const sideWall = new THREE.Mesh(unitBoxGeo, shellMat);
        sideWall.scale.set(L, H, wall);
        sideWall.position.set(0, H / 2, s * (W / 2 - wall / 2));
        addPart(sideWall);

        // Rounded front side ear accents
        const lip = new THREE.Mesh(unitCylGeo, shellMat);
        lip.scale.set(0.75, L, 0.75);
        lip.rotation.z = Math.PI / 2;
        lip.position.set(0, H - 0.38, s * (W / 2 - 0.38));
        addPart(lip);
      }

      // Rear closure plate
      const rearWall = new THREE.Mesh(unitBoxGeo, shellMat);
      rearWall.scale.set(wall, H, W);
      rearWall.position.set(L / 2 - wall / 2, H / 2, 0);
      addPart(rearWall);

      // Recessed dark cavity backing
      const cavity = new THREE.Mesh(unitBoxGeo, darkInMat);
      cavity.scale.set(L - 0.9, H - 0.88, W - 0.88);
      cavity.position.set(0.25, H / 2, 0);
      addPart(cavity);

      // Inner USB-C tongue wafer facing -X
      const tongue = new THREE.Mesh(unitBoxGeo, darkInMat);
      tongue.scale.set(5.2, 0.52, 6.6);
      tongue.position.set(-0.9, H / 2, 0);
      addPart(tongue);

      // Tiny gold contact fingers along top/bottom of tongue
      for (let i = -3; i <= 3; i++) {
        const finger = new THREE.Mesh(unitBoxGeo, goldMat);
        finger.scale.set(1.8, 0.58, 0.24);
        finger.position.set(-2.35, H / 2, i * 0.62);
        addPart(finger);
      }

      // Front metallic lip trim around -X port opening
      for (const s of [-1, 1]) {
        const trim = new THREE.Mesh(unitBoxGeo, shellMat);
        trim.scale.set(0.32, 0.18, W + 0.36);
        trim.position.set(-L / 2 + 0.1, s > 0 ? H + 0.04 : 0.09, 0);
        addPart(trim);
      }

      // Shield mounting legs
      for (const lx of [-1.2, 2.2]) {
        for (const lz of [-4.3, 4.3]) {
          const leg = new THREE.Mesh(unitBoxGeo, shellMat);
          leg.scale.set(1.0, 0.65, 0.45);
          leg.position.set(lx, 0.32, lz);
          addPart(leg);
        }
      }
    } else if (comp.ref === 'J2') {
      // 4-pin 2.54 mm OLED riser header dynamically sized to meet OLED underside
      const plasticMat = mats.blackPlastic();
      const goldMat = mats.gold();
      const housingH = Math.max(0.5, j2RiserHeight - 0.3);
      const body = new THREE.Mesh(unitBoxGeo, plasticMat);
      body.scale.set(10.16, housingH, 2.54);
      body.position.set(0, housingH / 2, 0);
      addPart(body);

      // Subtle slot ribs & 4× gold pin tips reaching OLED underside (j2RiserHeight)
      for (let i = 0; i < 4; i++) {
        const px = -3.81 + i * 2.54;
        const rim = new THREE.Mesh(unitBoxGeo, plasticMat);
        rim.scale.set(2.15, 0.14, 2.74);
        rim.position.set(px, housingH - 0.1, 0);
        addPart(rim);

        const pinTip = new THREE.Mesh(unitBoxGeo, goldMat);
        pinTip.scale.set(0.64, 0.55, 0.64);
        pinTip.position.set(px, housingH + 0.025, 0);
        addPart(pinTip);
      }
    } else if (comp.ref === 'U2') {
      // AMS1117-3.3 SOT-223 (body 6.5 × 1.6 × 3.5 mm, wide tab at local -Z / pcb +Y, 3 leads at local +Z / pcb -Y)
      const bodyMat = mats.darkBody();
      const leadMat = mats.silverLead();

      const body = new THREE.Mesh(unitBoxGeo, bodyMat);
      body.scale.set(6.5, 1.55, 3.5);
      body.position.set(0, 0.875, 0);
      addPart(body);

      // Pin 1 dimple
      const dot = new THREE.Mesh(unitCylGeo, leadMat);
      dot.scale.set(0.65, 0.08, 0.65);
      dot.position.set(-2.3, 1.66, 0.9);
      addPart(dot);

      // Wide thermal tab at local -Z (world y = -10.6 -> local z = -2.9)
      const tab = new THREE.Mesh(unitBoxGeo, leadMat);
      tab.scale.set(3.05, 0.28, 1.55);
      tab.position.set(0, 0.14, -2.35);
      addPart(tab);

      const tabStep = new THREE.Mesh(unitBoxGeo, leadMat);
      tabStep.scale.set(3.05, 0.62, 0.38);
      tabStep.position.set(0, 0.45, -1.78);
      addPart(tabStep);

      // 3× gull-wing leads at local +Z (x = -2.3, 0, +2.3)
      for (const lx of [-2.3, 0, 2.3]) {
        const horizTop = new THREE.Mesh(unitBoxGeo, leadMat);
        horizTop.scale.set(0.75, 0.22, 0.72);
        horizTop.position.set(lx, 0.68, 2.02);
        addPart(horizTop);

        const vert = new THREE.Mesh(unitBoxGeo, leadMat);
        vert.scale.set(0.75, 0.62, 0.24);
        vert.position.set(lx, 0.39, 2.36);
        addPart(vert);

        const foot = new THREE.Mesh(unitBoxGeo, leadMat);
        foot.scale.set(0.75, 0.2, 0.75);
        foot.position.set(lx, 0.1, 2.66);
        addPart(foot);
      }
    } else if (comp.ref === 'D1') {
      // USBLC6-2SC6 SOT-23-6 (local 2.9 × 1.0 × 1.6 mm; parent rotated 90°)
      const bodyMat = mats.darkBody();
      const leadMat = mats.silverLead();

      const body = new THREE.Mesh(unitBoxGeo, bodyMat);
      body.scale.set(2.9, 0.96, 1.6);
      body.position.set(0, 0.56, 0);
      addPart(body);

      const dot = new THREE.Mesh(unitCylGeo, leadMat);
      dot.scale.set(0.36, 0.06, 0.36);
      dot.position.set(-0.95, 1.05, 0.42);
      addPart(dot);

      for (const lx of [-0.95, 0, 0.95]) {
        for (const side of [-1, 1]) {
          const pin = new THREE.Mesh(unitBoxGeo, leadMat);
          pin.scale.set(0.38, 0.52, 0.55);
          pin.position.set(lx, 0.26, side * 1.05);
          addPart(pin);
        }
      }
    } else if (comp.ref === 'SW1' || comp.ref === 'SW2') {
      // Tactile switch: dark base + silver frame + raised brass/white cylindrical button cap (1.5mm tall)
      const baseMat = mats.blackPlastic();
      const frameMat = mats.brushedSteel();
      const capMat = mats.buttonCap();

      const base = new THREE.Mesh(unitBoxGeo, baseMat);
      base.scale.set(4.1, 0.92, 3.1);
      base.position.set(0, 0.46, 0);
      addPart(base);

      const frame = new THREE.Mesh(unitBoxGeo, frameMat);
      frame.scale.set(4.25, 0.24, 3.25);
      frame.position.set(0, 0.96, 0);
      addPart(frame);

      // Corner metal wrap tabs
      for (const sx of [-1, 1]) {
        for (const sz of [-1, 1]) {
          const leg = new THREE.Mesh(unitBoxGeo, frameMat);
          leg.scale.set(0.65, 0.98, 0.72);
          leg.position.set(sx * 2.1, 0.49, sz * 1.0);
          addPart(leg);
        }
      }

      // Raised cylindrical tactile button cap
      const cap = new THREE.Mesh(unitCylGeo, capMat);
      cap.scale.set(1.75, 1.05, 1.75);
      cap.position.set(0, 1.08 + 0.525, 0);
      addPart(cap);

      // Subtle bevel ring around actuator
      const collar = new THREE.Mesh(unitCylGeo, baseMat);
      collar.scale.set(2.05, 0.14, 2.05);
      collar.position.set(0, 1.12, 0);
      addPart(collar);
    } else if (comp.ref === 'D2') {
      // Green 0603 LED: silver end-caps + glowing translucent emerald lens
      const subMat = registerMat(
        new THREE.MeshStandardMaterial({ color: 0xe5e7eb, roughness: 0.45, metalness: 0.05 }),
        { pcbRef: comp.ref },
      );
      const endMat = mats.silverLead();
      const lensMat = registerMat(
        new THREE.MeshStandardMaterial({
          color: 0x22c55e,
          emissive: 0x16a34a,
          emissiveIntensity: 1.25,
          roughness: 0.18,
          metalness: 0.05,
          transparent: true,
          opacity: 0.9,
        }),
        { pcbRef: comp.ref },
      );

      const base = new THREE.Mesh(unitBoxGeo, subMat);
      base.scale.set(1.6, 0.22, 0.8);
      base.position.set(0, 0.11, 0);
      addPart(base);

      for (const sx of [-1, 1]) {
        const cap = new THREE.Mesh(unitBoxGeo, endMat);
        cap.scale.set(0.32, 0.46, 0.82);
        cap.position.set(sx * 0.68, 0.23, 0);
        addPart(cap);
      }

      const lens = new THREE.Mesh(unitBoxGeo, lensMat);
      lens.scale.set(1.06, 0.52, 0.78);
      lens.position.set(0, 0.48, 0);
      addPart(lens);
    } else if (comp.category === 'passive' && comp.ref.startsWith('R')) {
      // 0603 Resistors: dark charcoal body (0.45mm tall) + silver end terminations
      const bodyMat = mats.charcoal();
      const endMat = mats.silverLead();
      const L = comp.widthMm || 1.6;
      const W = comp.heightMm || 0.8;
      const H = 0.45;
      const capL = 0.32;

      const body = new THREE.Mesh(unitBoxGeo, bodyMat);
      body.scale.set(L - capL * 1.4, H, W * 0.96);
      body.position.set(0, H / 2, 0);
      addPart(body);

      for (const sx of [-1, 1]) {
        const cap = new THREE.Mesh(unitBoxGeo, endMat);
        cap.scale.set(capL, H + 0.03, W);
        cap.position.set(sx * (L / 2 - capL / 2), (H + 0.03) / 2, 0);
        addPart(cap);
      }
    } else if (comp.category === 'passive' && comp.ref.startsWith('C')) {
      // 0603 / 0805 MLCC Capacitors: tan/ochre ceramic body (0.6-0.9mm tall) + silver end terminations
      const is0805 = comp.footprint.includes('0805');
      const bodyMat = mats.ceramic();
      const endMat = mats.silverLead();
      const L = comp.widthMm || (is0805 ? 2.0 : 1.6);
      const W = comp.heightMm || (is0805 ? 1.25 : 0.8);
      const H = is0805 ? 0.9 : 0.62;
      const capL = is0805 ? 0.4 : 0.3;

      const body = new THREE.Mesh(unitBoxGeo, bodyMat);
      body.scale.set(L - capL * 1.4, H, W * 0.96);
      body.position.set(0, H / 2, 0);
      addPart(body);

      for (const sx of [-1, 1]) {
        const cap = new THREE.Mesh(unitBoxGeo, endMat);
        cap.scale.set(capL, H + 0.03, W);
        cap.position.set(sx * (L / 2 - capL / 2), (H + 0.03) / 2, 0);
        addPart(cap);
      }
    }

    compsGroup.add(cGroup);
  }
  root.add(compsGroup);

  // ---------------------------------------------------------------------------
  // State Controllers: Highlighting, Clipping Planes, Shading Modes & Disposal
  // ---------------------------------------------------------------------------
  let activeHighlight: PcbHighlightDetail = { ref: null, net: null };
  let activeAppearance: Pcb3DOverlayAppearance = {
    shading: 'shaded',
    partSelected: false,
    partDimmed: false,
  };
  let activeClipPlanes: THREE.Plane[] = clippingPlanes;

  const syncMaterials = () => {
    const hRef = activeHighlight.ref || null;
    const hNet = activeHighlight.net || null;
    const hasHighlight = Boolean(hRef || hNet);

    const refNets = hRef ? componentConnectedNets.get(hRef) : undefined;
    const netRefs = hNet ? netConnectedRefs.get(hNet) : undefined;

    for (const entry of managedMaterials) {
      const m = entry.material;
      m.clippingPlanes = activeClipPlanes;

      if (activeAppearance.shading === 'wireframe') {
        m.wireframe = true;
        m.color.copy(activeAppearance.partSelected ? new THREE.Color(0xf59e0b) : new THREE.Color(0x22c55e));
        m.emissive.setHex(0x000000);
        m.emissiveIntensity = 0;
        const opacity = activeAppearance.partDimmed ? 0.25 : 0.88;
        m.transparent = opacity < 0.99;
        m.opacity = opacity;
        m.needsUpdate = true;
        continue;
      }

      if (activeAppearance.shading === 'clay') {
        m.wireframe = false;
        m.color.setHex(activeAppearance.partSelected ? 0xf59e0b : entry.isSubstrate ? 0x5c7c6d : 0x8ea398);
        m.emissive.setHex(0x000000);
        m.emissiveIntensity = 0;
        const opacity = activeAppearance.partDimmed ? 0.34 : 1;
        m.transparent = opacity < 0.99;
        m.opacity = opacity;
        m.needsUpdate = true;
        continue;
      }

      // Shaded mode (default rich PCB look)
      m.wireframe = entry.baseWireframe;
      m.color.copy(entry.baseColor);
      let emissiveColor = entry.baseEmissive;
      let emissiveIntensity = entry.baseEmissiveIntensity;
      let opacity = entry.baseOpacity;

      if (hasHighlight) {
        let matched = false;
        let isPrimary = false;

        if (hRef) {
          if (entry.pcbRef === hRef) {
            matched = true;
            isPrimary = true;
          } else if (entry.pcbNet && refNets?.has(entry.pcbNet)) {
            matched = true;
          }
        } else if (hNet) {
          if (entry.pcbNet === hNet) {
            matched = true;
            isPrimary = true;
          } else if (entry.pcbRef && netRefs?.has(entry.pcbRef)) {
            matched = true;
          }
        }

        if (entry.isSubstrate) {
          // Keep board readable behind highlighted traces/parts
          opacity = activeAppearance.partDimmed ? 0.28 : 0.88;
        } else if (isPrimary) {
          emissiveColor = hNet ? HIGHLIGHT_BLUE_BRIGHT : HIGHLIGHT_BLUE;
          emissiveIntensity = hNet ? 0.95 : 0.65;
          opacity = entry.baseOpacity;
        } else if (matched) {
          emissiveColor = HIGHLIGHT_BLUE;
          emissiveIntensity = 0.38;
          opacity = entry.baseOpacity;
        } else {
          opacity = Math.min(entry.baseOpacity, 0.22);
        }
      } else if (activeAppearance.partSelected && entry.isSubstrate) {
        emissiveColor = SELECT_AMBER;
        emissiveIntensity = 0.35;
      }

      if (activeAppearance.partDimmed) {
        opacity = Math.min(opacity, 0.3);
      }

      m.emissive.copy(emissiveColor);
      m.emissiveIntensity = emissiveIntensity;
      const shouldBeTransparent = entry.baseTransparent || opacity < 0.99;
      if (m.transparent !== shouldBeTransparent) {
        m.transparent = shouldBeTransparent;
        m.needsUpdate = true;
      }
      m.opacity = opacity;
    }

    // Update keepout lines clipping planes + dimming
    keepoutGroup.traverse((obj) => {
      const lineMat = (obj as THREE.Line).material as THREE.Material | undefined;
      if (lineMat) {
        lineMat.clippingPlanes = activeClipPlanes;
        if ('opacity' in lineMat && typeof lineMat.opacity === 'number') {
          if (lineMat.userData.baseOpacity === undefined) {
            lineMat.userData.baseOpacity = lineMat.opacity;
          }
          const baseOp = lineMat.userData.baseOpacity as number;
          const dimFactor = activeAppearance.partDimmed ? 0.28 : hasHighlight ? 0.35 : 1;
          lineMat.opacity = baseOp * dimFactor;
        }
      }
    });
  };

  const controller: Pcb3DOverlayController = {
    applyHighlight(detail: PcbHighlightDetail) {
      activeHighlight = {
        ref: detail.ref ?? null,
        net: detail.net ?? null,
      };
      syncMaterials();
    },
    setClippingPlanes(planes: THREE.Plane[]) {
      activeClipPlanes = planes;
      syncMaterials();
    },
    setAppearance(appearance: Pcb3DOverlayAppearance) {
      activeAppearance = appearance;
      syncMaterials();
    },
    dispose() {
      const disposedGeos = new Set<THREE.BufferGeometry>();
      const disposedMats = new Set<THREE.Material>();
      const disposedTexs = new Set<THREE.Texture>();
      root.traverse((obj) => {
        const geo = (obj as THREE.Mesh | THREE.Line).geometry as THREE.BufferGeometry | undefined;
        if (geo && !disposedGeos.has(geo)) {
          disposedGeos.add(geo);
          geo.dispose();
        }
        const mat = (obj as THREE.Mesh | THREE.Line).material;
        const list = Array.isArray(mat) ? mat : mat ? [mat] : [];
        for (const m of list) {
          if (disposedMats.has(m)) continue;
          disposedMats.add(m);
          for (const val of Object.values(m)) {
            if (val && typeof val === 'object' && (val as THREE.Texture).isTexture) {
              const t = val as THREE.Texture;
              if (!disposedTexs.has(t)) {
                disposedTexs.add(t);
                t.dispose();
              }
            }
          }
          m.dispose();
        }
      });
    },
  };

  root.userData.pcbController = controller;
  return root;
}
