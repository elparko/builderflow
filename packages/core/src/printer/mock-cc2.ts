import fs from 'node:fs/promises';
import path from 'node:path';
import type { PrinterTelemetry } from '../types.js';
import type { PrinterAdapter, PrinterCameraFrame } from './types.js';

/**
 * Realistic Virtual Elegoo Centauri 2 Simulator (100% offline).
 *
 * Lets you and your t3code / Antigravity agents test the complete end-to-end
 * loop (design -> slice -> approve -> upload -> heat -> level -> print ->
 * inspect camera -> recover from faults -> iterate) before the physical printer arrives.
 */
export class MockCentauri2Adapter implements PrinterAdapter {
  private listeners = new Set<(t: PrinterTelemetry) => void>();
  private tickTimer: NodeJS.Timeout | null = null;
  private storedFiles = new Map<string, number>();
  private telemetry: PrinterTelemetry;
  private faultState: 'none' | 'filament_runout' | 'thermal_warning' | 'spaghetti_detected' = 'none';

  constructor() {
    this.telemetry = {
      mode: 'mock',
      connected: true,
      model: 'Elegoo Centauri 2 (Virtual Simulator)',
      host: '127.0.0.1 (LAN Mock)',
      lanOnly: true,
      status: 'idle',
      progressPercent: 0,
      currentLayer: 0,
      totalLayers: 0,
      elapsedSec: 0,
      remainingSec: 0,
      nozzleTempC: 24.2,
      nozzleTargetC: 0,
      bedTempC: 23.5,
      bedTargetC: 0,
      chamberTempC: 24.8,
      fanPercent: 0,
      speedMode: 'standard',
      lightOn: true,
      cameraAvailable: true,
      cameraUrl: '/api/printer/camera/snapshot',
      canvasSlots: [
        { slot: 1, material: 'PLA Matte Charcoal', colorHex: '#2b2f36', remainingPercent: 84, active: true },
        { slot: 2, material: 'PLA Signal Amber', colorHex: '#d97706', remainingPercent: 62, active: false },
        { slot: 3, material: 'PETG Clear Slate', colorHex: '#64748b', remainingPercent: 91, active: false },
        { slot: 4, material: 'PLA Support White', colorHex: '#e2e8f0', remainingPercent: 48, active: false },
      ],
      updatedAt: new Date().toISOString(),
    };
  }

  getTelemetry(): PrinterTelemetry {
    return { ...this.telemetry };
  }

  onTelemetry(listener: (telemetry: PrinterTelemetry) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(): void {
    this.telemetry.updatedAt = new Date().toISOString();
    const snap = this.getTelemetry();
    for (const listener of this.listeners) {
      listener(snap);
    }
  }

  async connect(): Promise<void> {
    this.telemetry.connected = true;
    if (this.tickTimer) clearInterval(this.tickTimer);
    this.tickTimer = setInterval(() => this.tick(), 1000);
    this.tickTimer.unref();
    this.emit();
  }

  async disconnect(): Promise<void> {
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
    this.telemetry.connected = false;
    this.telemetry.status = 'offline';
    this.emit();
  }

  private tick(): void {
    const t = this.telemetry;
    const speedMultiplier =
      t.speedMode === 'silent' ? 0.65 : t.speedMode === 'sport' ? 1.35 : t.speedMode === 'ludicrous' ? 1.75 : 1.0;

    // Smooth thermal simulation
    const drift = (current: number, target: number, rate: number) => {
      if (Math.abs(target - current) <= rate) return Math.round(target * 10) / 10;
      return Math.round((current + Math.sign(target - current) * rate) * 10) / 10;
    };

    const effectiveNozzleTarget = t.nozzleTargetC > 0 ? t.nozzleTargetC : 24.0;
    const effectiveBedTarget = t.bedTargetC > 0 ? t.bedTargetC : 23.5;
    t.nozzleTempC = drift(t.nozzleTempC, effectiveNozzleTarget, t.nozzleTargetC > 0 ? 18.5 : 3.5);
    t.bedTempC = drift(t.bedTempC, effectiveBedTarget, t.bedTargetC > 0 ? 6.5 : 1.8);
    t.chamberTempC = drift(t.chamberTempC, t.bedTargetC > 0 ? 34.5 : 24.5, 0.4);

    if (t.status === 'heating') {
      t.elapsedSec += 1;
      if (t.nozzleTempC >= t.nozzleTargetC - 2 && t.bedTempC >= t.bedTargetC - 1) {
        t.status = 'homing';
      }
      this.emit();
      return;
    }

    if (t.status === 'homing') {
      t.elapsedSec += 1;
      if (t.elapsedSec % 3 === 0) {
        t.status = 'leveling';
      }
      this.emit();
      return;
    }

    if (t.status === 'leveling') {
      t.elapsedSec += 1;
      if (t.elapsedSec % 4 === 0) {
        t.status = 'printing';
        t.fanPercent = 75;
      }
      this.emit();
      return;
    }

    if (t.status === 'printing') {
      t.elapsedSec += 1;
      // Accelerated simulation (~35x real time) so users can observe full print runs interactively
      const stepPct = 1.8 * speedMultiplier;
      t.progressPercent = Math.min(100, Math.round((t.progressPercent + stepPct) * 10) / 10);
      t.currentLayer = Math.min(
        t.totalLayers,
        Math.max(1, Math.round((t.progressPercent / 100) * t.totalLayers)),
      );
      const fracLeft = Math.max(0, 1 - t.progressPercent / 100);
      t.remainingSec = Math.round(fracLeft * Math.max(60, t.totalLayers * 18));

      if (t.progressPercent >= 100) {
        t.status = 'completed';
        t.remainingSec = 0;
        t.nozzleTargetC = 0;
        t.bedTargetC = 0;
        t.fanPercent = 20;
      }
      this.emit();
      return;
    }

    if (t.status === 'idle' || t.status === 'completed') {
      if (t.nozzleTempC > 25 || t.bedTempC > 25) {
        this.emit();
      }
    }
  }

  async listFiles(): Promise<string[]> {
    return Array.from(this.storedFiles.keys());
  }

  async uploadGcode(
    localFilePath: string,
    remoteFileName?: string,
  ): Promise<{ remoteFileName: string; bytes: number }> {
    const stat = await fs.stat(localFilePath);
    const name = remoteFileName ?? path.basename(localFilePath);
    this.storedFiles.set(name, stat.size);
    return { remoteFileName: name, bytes: stat.size };
  }

  async startPrint(
    remoteFileName: string,
    opts?: {
      revisionId?: string;
      partIds?: string[];
      totalLayers?: number;
      estimatedTimeSec?: number;
      bedLeveling?: boolean;
    },
  ): Promise<void> {
    if (this.telemetry.status !== 'idle' && this.telemetry.status !== 'completed') {
      throw new Error(`Mock Centauri 2 is "${this.telemetry.status}"; stop or wait before starting a new print.`);
    }
    this.faultState = 'none';
    this.telemetry.activeFile = remoteFileName;
    this.telemetry.activeRevisionId = opts?.revisionId;
    this.telemetry.activePartIds = opts?.partIds;
    this.telemetry.totalLayers = opts?.totalLayers ?? 120;
    this.telemetry.currentLayer = 0;
    this.telemetry.progressPercent = 0;
    this.telemetry.elapsedSec = 0;
    this.telemetry.remainingSec = opts?.estimatedTimeSec ?? 1800;
    this.telemetry.nozzleTargetC = 215;
    this.telemetry.bedTargetC = 60;
    this.telemetry.lastError = undefined;
    this.telemetry.status = 'heating';
    this.emit();
  }

  async pausePrint(): Promise<void> {
    if (this.telemetry.status === 'printing' || this.telemetry.status === 'heating') {
      this.telemetry.status = 'paused';
      this.emit();
    }
  }

  async resumePrint(): Promise<void> {
    if (this.telemetry.status === 'paused') {
      this.faultState = 'none';
      this.telemetry.lastError = undefined;
      this.telemetry.status = 'printing';
      this.emit();
    }
  }

  async stopPrint(): Promise<void> {
    this.faultState = 'none';
    this.telemetry.status = 'idle';
    this.telemetry.nozzleTargetC = 0;
    this.telemetry.bedTargetC = 0;
    this.telemetry.fanPercent = 0;
    this.telemetry.progressPercent = 0;
    this.telemetry.remainingSec = 0;
    this.telemetry.lastError = undefined;
    this.emit();
  }

  async setLight(on: boolean): Promise<void> {
    this.telemetry.lightOn = on;
    this.emit();
  }

  async setSpeedMode(mode: 'silent' | 'standard' | 'sport' | 'ludicrous'): Promise<void> {
    this.telemetry.speedMode = mode;
    this.emit();
  }

  async triggerMockFault(
    fault: 'filament_runout' | 'thermal_warning' | 'spaghetti_detected' | 'clear',
  ): Promise<void> {
    if (fault === 'clear') {
      this.faultState = 'none';
      this.telemetry.lastError = undefined;
      if (this.telemetry.status === 'error') {
        this.telemetry.status = 'idle';
      }
      this.emit();
      return;
    }

    this.faultState = fault;
    if (fault === 'filament_runout') {
      this.telemetry.status = 'paused';
      this.telemetry.lastError = 'CANVAS Slot 1 filament runout sensor triggered — awaiting reload or auto-refill.';
    } else if (fault === 'thermal_warning') {
      this.telemetry.status = 'error';
      this.telemetry.lastError = 'Hotend thermistor deviation detected (+14°C above target) — heaters disabled.';
      this.telemetry.nozzleTargetC = 0;
    } else if (fault === 'spaghetti_detected') {
      this.telemetry.status = 'paused';
      this.telemetry.lastError = 'Local chamber vision detected detached overhang / spaghetti on current layer.';
    }
    this.emit();
  }

  /**
   * Generates a crisp real-time SVG chamber camera frame reflecting nozzle position,
   * layer height, bed lighting, and any simulated print fault.
   */
  async captureCameraSnapshot(): Promise<PrinterCameraFrame> {
    const t = this.telemetry;
    const progress = Math.max(0, Math.min(100, t.progressPercent));
    const printedH = Math.round((progress / 100) * 86);
    const nozzleX = 160 + Math.round(Math.sin(t.elapsedSec * 1.4) * 58);
    const nozzleY = 188 - printedH;
    const bg = t.lightOn ? '#17191d' : '#0b0c0e';
    const bedGlow = t.bedTempC > 40 ? '#b45309' : '#334155';

    const faultBanner =
      this.faultState !== 'none'
        ? `<rect x="16" y="14" width="288" height="24" rx="4" fill="#991b1b" opacity="0.92"/>
           <text x="160" y="30" fill="#fef2f2" font-family="monospace" font-size="10" text-anchor="middle">ALERT: ${this.faultState.toUpperCase()}</text>`
        : '';

    const spaghetti =
      this.faultState === 'spaghetti_detected'
        ? `<path d="M120 ${nozzleY + 8} Q150 ${nozzleY - 12} 175 ${nozzleY + 6} T215 ${nozzleY + 12}" stroke="#f59e0b" stroke-width="2" fill="none" stroke-dasharray="3 2"/>`
        : '';

    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 220" width="640" height="440">
      <rect width="320" height="220" fill="${bg}"/>
      <!-- Chamber walls -->
      <polygon points="24,18 296,18 274,196 46,196" fill="${t.lightOn ? '#1f2329' : '#111317'}" stroke="#2d333b" stroke-width="1"/>
      <!-- 256x256 PEI Build Plate -->
      <polygon points="56,196 264,196 286,214 34,214" fill="#262b33" stroke="${bedGlow}" stroke-width="1.5"/>
      <line x1="90" y1="196" x2="78" y2="214" stroke="#363d47" stroke-width="0.7"/>
      <line x1="160" y1="196" x2="160" y2="214" stroke="#363d47" stroke-width="0.7"/>
      <line x1="230" y1="196" x2="242" y2="214" stroke="#363d47" stroke-width="0.7"/>
      <!-- Printed Part Silhouette -->
      ${
        printedH > 0
          ? `<rect x="108" y="${196 - printedH}" width="104" height="${printedH}" rx="2" fill="#d97706" opacity="0.88" stroke="#f59e0b" stroke-width="0.8"/>`
          : ''
      }
      ${spaghetti}
      <!-- CoreXY Gantry & Toolhead -->
      <line x1="36" y1="${nozzleY - 16}" x2="284" y2="${nozzleY - 16}" stroke="#64748b" stroke-width="4"/>
      <rect x="${nozzleX - 14}" y="${nozzleY - 26}" width="28" height="20" rx="3" fill="#334155" stroke="#94a3b8" stroke-width="1"/>
      <polygon points="${nozzleX - 4},${nozzleY - 6} ${nozzleX + 4},${nozzleY - 6} ${nozzleX},${nozzleY + 2}" fill="${t.nozzleTempC > 120 ? '#f97316' : '#cbd5e1'}"/>
      ${faultBanner}
      <!-- HUD Overlay -->
      <rect x="8" y="198" width="304" height="18" rx="3" fill="#090a0c" opacity="0.82"/>
      <text x="14" y="210" fill="#e2e8f0" font-family="monospace" font-size="9">CC2 SIM · ${t.status.toUpperCase()} · L${t.currentLayer}/${t.totalLayers} (${progress.toFixed(0)}%)</text>
      <text x="306" y="210" fill="#f59e0b" font-family="monospace" font-size="9" text-anchor="end">N:${t.nozzleTempC.toFixed(0)}° B:${t.bedTempC.toFixed(0)}°</text>
    </svg>`;

    return {
      mimeType: 'image/svg+xml',
      data: Buffer.from(svg, 'utf8'),
      capturedAt: new Date().toISOString(),
    };
  }
}
