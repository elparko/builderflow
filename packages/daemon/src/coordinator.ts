import crypto from 'node:crypto';
import os from 'node:os';

export type CoordinatorLane = 'design' | 'slicer' | 'printer';

export interface CoordinatedJob {
  id: string;
  lane: CoordinatorLane;
  kind: string;
  label: string;
  owner: string;
  projectId?: string;
  status: 'queued' | 'running' | 'completed' | 'failed';
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  error?: string;
}

export interface CoordinatorLease {
  lane: CoordinatorLane;
  owner: string;
  reason?: string;
  acquiredAt: string;
  expiresAt: string;
}

export interface ConnectedClientInfo {
  id: string;
  label: string;
  host: string;
  connectedAt: string;
  lastSeenAt: string;
}

export interface CoordinatorSnapshot {
  serverHost: string;
  activeJobs: CoordinatedJob[];
  queuedJobs: CoordinatedJob[];
  recentJobs: CoordinatedJob[];
  leases: CoordinatorLease[];
  connectedClients: ConnectedClientInfo[];
}

export class JobCoordinator {
  private readonly laneTails = new Map<CoordinatorLane, Promise<unknown>>();
  private readonly active = new Map<CoordinatorLane, CoordinatedJob>();
  private readonly queued: CoordinatedJob[] = [];
  private readonly recent: CoordinatedJob[] = [];
  private readonly leases = new Map<CoordinatorLane, CoordinatorLease>();
  private readonly clients = new Map<string, ConnectedClientInfo>();
  private readonly listeners = new Set<(snapshot: CoordinatorSnapshot) => void>();
  private readonly serverHost = os.hostname();

  onChange(listener: (snapshot: CoordinatorSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(): void {
    const snap = this.getSnapshot();
    for (const listener of this.listeners) {
      listener(snap);
    }
  }

  private pruneExpiredLeases(): void {
    const now = Date.now();
    let changed = false;
    for (const [lane, lease] of this.leases.entries()) {
      if (Date.parse(lease.expiresAt) <= now) {
        this.leases.delete(lane);
        changed = true;
      }
    }
    if (changed) this.emit();
  }

  getSnapshot(): CoordinatorSnapshot {
    this.pruneExpiredLeases();
    return {
      serverHost: this.serverHost,
      activeJobs: Array.from(this.active.values()).map((j) => ({ ...j })),
      queuedJobs: this.queued.map((j) => ({ ...j })),
      recentJobs: this.recent.slice(0, 25).map((j) => ({ ...j })),
      leases: Array.from(this.leases.values()).map((l) => ({ ...l })),
      connectedClients: Array.from(this.clients.values()).map((c) => ({ ...c })),
    };
  }

  registerClient(info: { id: string; label?: string; host?: string }): ConnectedClientInfo {
    const now = new Date().toISOString();
    const existing = this.clients.get(info.id);
    const record: ConnectedClientInfo = {
      id: info.id,
      label: info.label || existing?.label || 'Client',
      host: info.host || existing?.host || 'unknown',
      connectedAt: existing?.connectedAt || now,
      lastSeenAt: now,
    };
    this.clients.set(info.id, record);
    this.emit();
    return record;
  }

  unregisterClient(id: string): void {
    if (this.clients.delete(id)) {
      this.emit();
    }
  }

  acquireLease(input: {
    lane: CoordinatorLane;
    owner: string;
    reason?: string;
    ttlMs?: number;
  }): { ok: boolean; lease: CoordinatorLease; conflict?: boolean } {
    this.pruneExpiredLeases();
    const existing = this.leases.get(input.lane);
    if (existing && existing.owner !== input.owner) {
      return { ok: false, lease: { ...existing }, conflict: true };
    }
    const now = Date.now();
    const ttl = Math.max(5_000, Math.min(input.ttlMs ?? 5 * 60_000, 30 * 60_000));
    const lease: CoordinatorLease = {
      lane: input.lane,
      owner: input.owner,
      reason: input.reason,
      acquiredAt: existing?.acquiredAt ?? new Date(now).toISOString(),
      expiresAt: new Date(now + ttl).toISOString(),
    };
    this.leases.set(input.lane, lease);
    this.emit();
    return { ok: true, lease: { ...lease } };
  }

  releaseLease(lane: CoordinatorLane, owner?: string): boolean {
    const existing = this.leases.get(lane);
    if (!existing) return false;
    if (owner && existing.owner !== owner) return false;
    this.leases.delete(lane);
    this.emit();
    return true;
  }

  /**
   * Serializes mutating work on a named lane (design | slicer | printer) in strict FIFO order
   * so multiple Macs or concurrent agents never overlap writes, clobber revisions, or race on the printer.
   */
  async run<T>(
    lane: CoordinatorLane,
    meta: { kind: string; label: string; owner?: string; projectId?: string },
    fn: () => Promise<T>,
  ): Promise<T> {
    this.pruneExpiredLeases();
    const owner = meta.owner?.trim() || this.serverHost;
    const activeLease = this.leases.get(lane);
    if (activeLease && activeLease.owner !== owner) {
      throw new Error(
        `Lane "${lane}" is currently leased by "${activeLease.owner}"${activeLease.reason ? ` (${activeLease.reason})` : ''} until ${activeLease.expiresAt}.`,
      );
    }

    const job: CoordinatedJob = {
      id: `job-${crypto.randomBytes(4).toString('hex')}`,
      lane,
      kind: meta.kind,
      label: meta.label,
      owner,
      projectId: meta.projectId,
      status: 'queued',
      createdAt: new Date().toISOString(),
    };
    this.queued.push(job);
    this.emit();

    const prevTail = this.laneTails.get(lane) ?? Promise.resolve();
    let releaseTail!: () => void;
    const nextTail = new Promise<void>((resolve) => {
      releaseTail = resolve;
    });
    this.laneTails.set(lane, prevTail.then(() => nextTail));

    await prevTail;

    const qIdx = this.queued.findIndex((j) => j.id === job.id);
    if (qIdx >= 0) this.queued.splice(qIdx, 1);

    job.status = 'running';
    job.startedAt = new Date().toISOString();
    this.active.set(lane, job);
    this.emit();

    try {
      const result = await fn();
      job.status = 'completed';
      job.finishedAt = new Date().toISOString();
      return result;
    } catch (err) {
      job.status = 'failed';
      job.finishedAt = new Date().toISOString();
      job.error = err instanceof Error ? err.message : String(err);
      throw err;
    } finally {
      if (this.active.get(lane)?.id === job.id) {
        this.active.delete(lane);
      }
      this.recent.unshift({ ...job });
      if (this.recent.length > 50) {
        this.recent.length = 50;
      }
      this.emit();
      releaseTail();
    }
  }
}
