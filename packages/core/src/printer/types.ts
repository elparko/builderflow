import type { PrinterTelemetry } from '../types.js';

export interface PrinterCameraFrame {
  mimeType: string;
  data: Buffer;
  capturedAt: string;
}

export interface PrinterAdapter {
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  getTelemetry(): PrinterTelemetry;
  onTelemetry(listener: (telemetry: PrinterTelemetry) => void): () => void;
  listFiles(): Promise<string[]>;
  uploadGcode(localFilePath: string, remoteFileName?: string): Promise<{ remoteFileName: string; bytes: number }>;
  startPrint(remoteFileName: string, opts?: { revisionId?: string; partIds?: string[]; totalLayers?: number; estimatedTimeSec?: number; bedLeveling?: boolean }): Promise<void>;
  pausePrint(): Promise<void>;
  resumePrint(): Promise<void>;
  stopPrint(): Promise<void>;
  setLight(on: boolean): Promise<void>;
  setSpeedMode(mode: 'silent' | 'standard' | 'sport' | 'ludicrous'): Promise<void>;
  captureCameraSnapshot(): Promise<PrinterCameraFrame>;
  /** Only supported in Mock Centauri 2 mode for testing agent recovery workflows */
  triggerMockFault?(fault: 'filament_runout' | 'thermal_warning' | 'spaghetti_detected' | 'clear'): Promise<void>;
}
