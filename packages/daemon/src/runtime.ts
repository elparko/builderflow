import path from 'node:path';
import {
  ElegooCc2MqttAdapter,
  MockCentauri2Adapter,
  ProjectStore,
  type PrinterAdapter,
  type PrinterConfig,
  type PrinterTelemetry,
  type ProjectState,
  type ProjectSummary,
  type UiControlState,
} from '@builderflow/core';

import { JobCoordinator, type CoordinatorSnapshot } from './coordinator.js';

function printerConfigsDiffer(a: PrinterConfig, b: PrinterConfig): boolean {
  return (
    a.mode !== b.mode ||
    a.host !== b.host ||
    a.port !== b.port ||
    a.httpPort !== b.httpPort ||
    a.accessCode !== b.accessCode ||
    a.firmware !== b.firmware
  );
}

export class BuilderFlowRuntime {
  readonly store: ProjectStore;
  readonly coordinator = new JobCoordinator();
  private printerAdapter: PrinterAdapter;
  private printerUnsub: (() => void) | null = null;
  private telemetryListeners = new Set<(t: PrinterTelemetry) => void>();

  constructor(readonly workspaceDir: string) {
    this.store = new ProjectStore(path.resolve(workspaceDir));
    this.printerAdapter = new MockCentauri2Adapter();
  }

  get printer(): PrinterAdapter {
    return this.printerAdapter;
  }

  onStateChange(listener: (state: ProjectState) => void): () => void {
    return this.store.onChange(listener);
  }

  onUiChange(listener: (uiState: UiControlState) => void): () => void {
    return this.store.onUiChange(listener);
  }

  onProjectSwitch(listener: (state: ProjectState, projects: ProjectSummary[]) => void): () => void {
    return this.store.onProjectSwitch(listener);
  }

  onTelemetry(listener: (telemetry: PrinterTelemetry) => void): () => void {
    this.telemetryListeners.add(listener);
    return () => this.telemetryListeners.delete(listener);
  }

  onCoordinatorChange(listener: (snapshot: CoordinatorSnapshot) => void): () => void {
    return this.coordinator.onChange(listener);
  }

  runDesignJob<T>(kind: string, label: string, fn: () => Promise<T>, owner?: string): Promise<T> {
    return this.coordinator.run(
      'design',
      { kind, label, owner, projectId: this.store.getActiveProjectId() },
      fn,
    );
  }

  runSlicerJob<T>(kind: string, label: string, fn: () => Promise<T>, owner?: string): Promise<T> {
    return this.coordinator.run(
      'slicer',
      { kind, label, owner, projectId: this.store.getActiveProjectId() },
      fn,
    );
  }

  runPrinterJob<T>(kind: string, label: string, fn: () => Promise<T>, owner?: string): Promise<T> {
    return this.coordinator.run(
      'printer',
      { kind, label, owner, projectId: this.store.getActiveProjectId() },
      fn,
    );
  }

  listProjects(): ProjectSummary[] {
    return this.store.listProjects();
  }

  async createProject(input: {
    name: string;
    description?: string;
    seedDemo?: boolean;
    switchTo?: boolean;
    owner?: string;
  }): Promise<ProjectState> {
    return this.runDesignJob(
      'project_create',
      `Create project "${input.name}"`,
      () => this.store.createProject(input),
      input.owner,
    );
  }

  async switchProject(projectIdOrName: string, owner?: string): Promise<ProjectState> {
    return this.runDesignJob(
      'project_switch',
      `Switch project to "${projectIdOrName}"`,
      async () => {
        const prevConfig = this.store.getState().printerConfig;
        const nextState = await this.store.switchProject(projectIdOrName);
        if (printerConfigsDiffer(prevConfig, nextState.printerConfig)) {
          try {
            await this.activatePrinter(nextState.printerConfig);
          } catch {
            // non-fatal during project switch; telemetry will reflect offline state
          }
        }
        return nextState;
      },
      owner,
    );
  }

  async updateUiState(patch: Partial<UiControlState>): Promise<UiControlState> {
    return this.store.updateUiState(patch);
  }

  private lastTelemetryStatus: string = 'idle';
  private lastTelemetryError: string | undefined;

  private bindPrinterEvents(): void {
    if (this.printerUnsub) {
      this.printerUnsub();
      this.printerUnsub = null;
    }
    this.printerUnsub = this.printerAdapter.onTelemetry((t) => {
      // Automatically emit build management alerts on critical printer state transitions
      if (t.lastError && t.lastError !== this.lastTelemetryError) {
        this.lastTelemetryError = t.lastError;
        void this.store.raiseAlert({
          code: 'PRINTER_FAULT',
          severity: 'critical',
          category: 'printer',
          title: `Elegoo Centauri 2 Fault (${t.status.toUpperCase()})`,
          message: t.lastError,
          revisionId: t.activeRevisionId,
        });
      } else if (!t.lastError) {
        this.lastTelemetryError = undefined;
      }

      if (t.status === 'completed' && this.lastTelemetryStatus !== 'completed') {
        void this.store.raiseAlert({
          code: 'PRINT_COMPLETED',
          severity: 'info',
          category: 'printer',
          title: 'Print Completed',
          message: `${t.activeFile ?? 'Active job'} finished (${t.totalLayers} layers). Allow bed to cool before removing part.`,
          revisionId: t.activeRevisionId,
        });
        void this.store.updateUiState({
          agentCycle: {
            phase: 'idle',
            message: `Print completed: ${t.activeFile ?? 'Active job'}`,
            updatedAt: new Date().toISOString(),
          },
        });
      }

      if (!t.connected && this.lastTelemetryStatus !== 'offline') {
        void this.store.raiseAlert({
          code: 'PRINTER_OFFLINE',
          severity: 'warning',
          category: 'printer',
          title: 'Printer LAN Connection Lost',
          message: `Lost local connection to ${t.model}. Verify LAN-only mode or tunnel reachability.`,
        });
      }

      const activeSlot = t.canvasSlots?.find((s) => s.active);
      if (activeSlot && activeSlot.remainingPercent <= 15) {
        void this.store.raiseAlert({
          code: 'LOW_FILAMENT',
          severity: 'warning',
          category: 'printer',
          title: `Low Filament on CANVAS Slot ${activeSlot.slot}`,
          message: `${activeSlot.material} is at ${activeSlot.remainingPercent}% remaining.`,
        });
      }

      this.lastTelemetryStatus = t.connected ? t.status : 'offline';

      for (const listener of this.telemetryListeners) {
        listener(t);
      }
    });
  }

  async start(opts?: { name?: string; seedDemo?: boolean }): Promise<void> {
    const state = await this.store.init(opts);
    await this.activatePrinter(state.printerConfig);
  }

  async stop(): Promise<void> {
    if (this.printerUnsub) {
      this.printerUnsub();
      this.printerUnsub = null;
    }
    await this.printerAdapter.disconnect();
  }

  async activatePrinter(config: PrinterConfig): Promise<PrinterTelemetry> {
    try {
      await this.printerAdapter.disconnect();
    } catch {
      // ignore disconnect errors during switch
    }

    if (config.mode === 'cc2-mqtt') {
      this.printerAdapter = new ElegooCc2MqttAdapter(config);
    } else {
      this.printerAdapter = new MockCentauri2Adapter();
    }

    this.bindPrinterEvents();
    try {
      await this.printerAdapter.connect();
    } catch (err) {
      await this.store.logActivity({
        source: 'printer',
        tool: 'printer_connect',
        summary: `Printer connection failed (${config.mode}): ${err instanceof Error ? err.message : String(err)}`,
        status: 'error',
      });
      throw err;
    }

    const telemetry = this.printerAdapter.getTelemetry();
    for (const listener of this.telemetryListeners) {
      listener(telemetry);
    }
    return telemetry;
  }

  async updatePrinterConfig(patch: Partial<PrinterConfig>): Promise<{ config: PrinterConfig; telemetry: PrinterTelemetry; error?: string }> {
    const config = await this.store.updatePrinterConfig(patch);
    try {
      const telemetry = await this.activatePrinter(config);
      await this.store.logActivity({
        source: 'printer',
        tool: 'printer_config',
        summary: `Connected to ${telemetry.model} (${config.mode}, LAN-only)`,
        status: 'ok',
      });
      return { config, telemetry };
    } catch (err) {
      return {
        config,
        telemetry: this.printerAdapter.getTelemetry(),
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async uploadAndStartSlice(
    sliceId: string,
    opts?: { bedLeveling?: boolean; bypassApprovalInMock?: boolean; owner?: string },
  ): Promise<{ remoteFileName: string; bytes: number; telemetry: PrinterTelemetry }> {
    return this.runPrinterJob(
      'printer_print',
      `Upload & print slice ${sliceId}`,
      async () => {
        const state = this.store.getState();
        const slice = state.slices.find((s) => s.id === sliceId);
        if (!slice) {
          throw new Error(`Slice "${sliceId}" not found.`);
        }

        const telemetryBefore = this.printerAdapter.getTelemetry();
        if (telemetryBefore.status === 'printing' || telemetryBefore.status === 'paused') {
          throw new Error(
            `Printer is already busy (${telemetryBefore.status}: ${telemetryBefore.activeFile ?? 'active job'}). Stop or wait for the current print before starting "${sliceId}".`,
          );
        }

        const allowBypass = Boolean(opts?.bypassApprovalInMock && telemetryBefore.mode === 'mock');

        if (!allowBypass && (!slice.approvedForPrint || !slice.bedClearConfirmed)) {
          throw new Error(
            `Safety gate blocked print start for "${sliceId}": human must confirm the build plate is clear and click "Approve for Print" in the BuilderFlow Oversight UI first.`,
          );
        }

        const uploaded = await this.printerAdapter.uploadGcode(slice.gcodePath);
        await this.printerAdapter.startPrint(uploaded.remoteFileName, {
          revisionId: slice.revisionId,
          partIds: slice.partIds,
          totalLayers: slice.layerCount,
          estimatedTimeSec: slice.estimatedTimeSec,
          bedLeveling: opts?.bedLeveling ?? true,
        });

        await this.store.updateUiState({
          activeDrawer: 'printer',
          agentCycle: {
            phase: 'printing',
            message: `Printing ${uploaded.remoteFileName} (${slice.partIds.join(', ')})`,
            updatedAt: new Date().toISOString(),
          },
        });

        await this.store.logActivity({
          source: 'printer',
          tool: 'printer_upload_and_print',
          summary: `Uploaded ${uploaded.remoteFileName} (${uploaded.bytes} bytes) and started print on ${telemetryBefore.model}`,
          detail: { sliceId, revisionId: slice.revisionId, partIds: slice.partIds },
          status: 'ok',
        });

        return {
          remoteFileName: uploaded.remoteFileName,
          bytes: uploaded.bytes,
          telemetry: this.printerAdapter.getTelemetry(),
        };
      },
      opts?.owner,
    );
  }
}
