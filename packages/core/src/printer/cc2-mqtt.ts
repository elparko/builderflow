import crypto from 'node:crypto';
import dgram from 'node:dgram';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import mqtt, { type MqttClient } from 'mqtt';
import type { PrinterConfig, PrinterStatusCode, PrinterTelemetry } from '../types.js';
import type { PrinterAdapter, PrinterCameraFrame } from './types.js';

export interface DiscoveredCc2Printer {
  ip: string;
  serialNumber: string;
  name?: string;
  firmwareVersion?: string;
  lanOnly?: boolean;
}

/**
 * Discovers Elegoo Centauri 2 / Centauri Carbon 2 printers on the local LAN
 * via UDP broadcast on port 52700 (`{"id":0,"method":7000}`). 100% offline.
 */
export async function discoverCc2Printers(timeoutMs = 3000): Promise<DiscoveredCc2Printer[]> {
  return new Promise((resolve) => {
    const found = new Map<string, DiscoveredCc2Printer>();
    const socket = dgram.createSocket('udp4');

    socket.on('message', (msg, rinfo) => {
      try {
        const parsed = JSON.parse(msg.toString('utf8'));
        const res = parsed?.result ?? parsed?.Data ?? parsed;
        const sn = res?.sn ?? res?.serial_number ?? res?.MainboardID;
        if (sn) {
          found.set(rinfo.address, {
            ip: rinfo.address,
            serialNumber: String(sn),
            name: res?.name ?? res?.machine_name ?? 'Elegoo Centauri 2',
            firmwareVersion: res?.fw_version ?? res?.firmware_version,
            lanOnly: res?.lan_status === 1,
          });
        }
      } catch {
        // ignore non-JSON UDP packets
      }
    });

    socket.on('error', () => {
      try {
        socket.close();
      } catch {
        // ignore
      }
      resolve(Array.from(found.values()));
    });

    socket.bind(() => {
      try {
        socket.setBroadcast(true);
        const payload = Buffer.from(JSON.stringify({ id: 0, method: 7000 }));
        socket.send(payload, 52700, '255.255.255.255');
      } catch {
        // ignore broadcast failure in restricted containers
      }
    });

    setTimeout(() => {
      try {
        socket.close();
      } catch {
        // ignore
      }
      resolve(Array.from(found.values()));
    }, timeoutMs);
  });
}

function mapCc2MachineStatus(code: unknown): PrinterStatusCode {
  switch (Number(code)) {
    case 0:
    case 1:
      return 'idle';
    case 2:
    case 3:
      return 'heating';
    case 4:
      return 'homing';
    case 5:
      return 'leveling';
    case 6:
    case 13:
      return 'printing';
    case 7:
    case 8:
      return 'paused';
    case 9:
      return 'completed';
    case 10:
    case 11:
      return 'error';
    default:
      return 'idle';
  }
}

function mapSpeedModeToCode(mode: 'silent' | 'standard' | 'sport' | 'ludicrous'): number {
  switch (mode) {
    case 'silent':
      return 0;
    case 'standard':
      return 1;
    case 'sport':
      return 2;
    case 'ludicrous':
      return 3;
  }
}

/**
 * Native 100% LAN-Only Elegoo Centauri 2 / Centauri Carbon 2 adapter.
 *
 * Implements the inverted CC2 MQTT architecture (printer hosts MQTT broker on port 1883),
 * ElegooLink v1.3.6 chunked HTTP `PUT /upload` (port 80 stock / 8080 OpenCentauri),
 * and single-upstream MJPEG camera frame capture so unlimited local clients can watch
 * over a LAN or private WireGuard/Tailscale tunnel with zero outside internet access.
 */
export class ElegooCc2MqttAdapter implements PrinterAdapter {
  private client: MqttClient | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private listeners = new Set<(t: PrinterTelemetry) => void>();
  private pendingRpc = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private seq = 1;
  private clientId = `bf${crypto.randomBytes(4).toString('hex')}`;
  private serialNumber: string;
  private telemetry: PrinterTelemetry;
  private latestFrame: PrinterCameraFrame | null = null;

  constructor(private readonly config: PrinterConfig) {
    this.serialNumber = config.serialNumber || '';
    this.telemetry = {
      mode: 'cc2-mqtt',
      connected: false,
      model: 'Elegoo Centauri 2 (LAN MQTT)',
      host: config.host,
      lanOnly: true,
      status: 'offline',
      progressPercent: 0,
      currentLayer: 0,
      totalLayers: 0,
      elapsedSec: 0,
      remainingSec: 0,
      nozzleTempC: 0,
      nozzleTargetC: 0,
      bedTempC: 0,
      bedTargetC: 0,
      chamberTempC: 0,
      fanPercent: 0,
      speedMode: 'standard',
      lightOn: false,
      cameraAvailable: false,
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
    if (!this.config.host) {
      throw new Error('Elegoo Centauri 2 LAN host IP is not configured.');
    }

    if (!this.serialNumber) {
      const discovered = await discoverCc2Printers(2000);
      const match = discovered.find((d) => d.ip === this.config.host) ?? discovered[0];
      if (match) {
        this.serialNumber = match.serialNumber;
      } else {
        throw new Error(
          `Could not auto-discover serial number for ${this.config.host} on UDP 52700. Enter the printer serial number in Printer Settings (required for LAN tunnels where UDP broadcast does not cross subnets).`,
        );
      }
    }

    const brokerUrl = `mqtt://${this.config.host}:${this.config.port || 1883}`;
    await new Promise<void>((resolve, reject) => {
      const client = mqtt.connect(brokerUrl, {
        clientId: this.clientId,
        username: 'elegoo',
        password: this.config.accessCode || '123456',
        protocolVersion: 4,
        connectTimeout: 8000,
        reconnectPeriod: 5000,
      });

      const onConnect = async () => {
        client.off('error', onInitialError);
        this.client = client;
        try {
          await this.registerClient();
          this.subscribeTopics();
          this.startHeartbeat();
          this.telemetry.connected = true;
          this.telemetry.status = 'idle';
          this.telemetry.cameraAvailable = true;
          this.telemetry.lastError = undefined;
          this.emit();
          // Fetch initial attributes and full status
          void this.sendCommand(1001, {}).catch(() => {});
          void this.sendCommand(1002, {}).catch(() => {});
          resolve();
        } catch (err) {
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      };

      const onInitialError = (err: Error) => {
        client.end(true);
        reject(new Error(`MQTT connect to ${brokerUrl} failed: ${err.message}`));
      };

      client.once('connect', onConnect);
      client.once('error', onInitialError);

      client.on('close', () => {
        this.telemetry.connected = false;
        this.telemetry.status = 'offline';
        this.emit();
      });

      client.on('message', (topic, payload) => {
        this.handleMessage(topic, payload.toString('utf8'));
      });
    });
  }

  private async registerClient(): Promise<void> {
    if (!this.client) throw new Error('MQTT client not connected');
    const requestId = crypto.randomBytes(12).toString('hex');
    const respTopic = `elegoo/${this.serialNumber}/${requestId}/register_response`;
    const reqTopic = `elegoo/${this.serialNumber}/api_register`;

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CC2 MQTT registration timed out (3s)')), 3500);
      const handler = (topic: string, buf: Buffer) => {
        if (topic !== respTopic) return;
        clearTimeout(timer);
        this.client?.off('message', handler);
        try {
          const msg = JSON.parse(buf.toString('utf8'));
          if (msg.error === 'ok') {
            resolve();
          } else {
            reject(new Error(`CC2 registration rejected: ${msg.error}`));
          }
        } catch (e) {
          reject(e instanceof Error ? e : new Error(String(e)));
        }
      };

      this.client!.on('message', handler);
      this.client!.subscribe(respTopic, (err) => {
        if (err) {
          clearTimeout(timer);
          reject(err);
          return;
        }
        this.client!.publish(
          reqTopic,
          JSON.stringify({ client_id: this.clientId, request_id: requestId }),
        );
      });
    });
  }

  private subscribeTopics(): void {
    if (!this.client) return;
    this.client.subscribe(`elegoo/${this.serialNumber}/api_status`);
    this.client.subscribe(`elegoo/${this.serialNumber}/${this.clientId}/api_response`);
  }

  private startHeartbeat(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = setInterval(() => {
      if (!this.client?.connected) return;
      this.client.publish(
        `elegoo/${this.serialNumber}/${this.clientId}/api_request`,
        JSON.stringify({ type: 'PING' }),
      );
    }, 10_000);
  }

  private handleMessage(topic: string, raw: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }

    if (msg.type === 'PONG') return;

    // RPC response correlation
    if (typeof msg.id === 'number' && this.pendingRpc.has(msg.id)) {
      const pending = this.pendingRpc.get(msg.id)!;
      this.pendingRpc.delete(msg.id);
      if (msg.error) {
        pending.reject(new Error(JSON.stringify(msg.error)));
      } else {
        pending.resolve(msg.result ?? msg);
      }
    }

    // Delta status update (topic api_status or method 6000 / 1002 result)
    const statusObj =
      topic.endsWith('/api_status')
        ? ((msg.result as Record<string, unknown>) ?? msg)
        : msg.method === 6000
          ? ((msg.params as Record<string, unknown>) ?? msg)
          : undefined;

    if (statusObj && typeof statusObj === 'object') {
      this.mergeDeltaStatus(statusObj);
    }
  }

  private mergeDeltaStatus(data: Record<string, unknown>): void {
    const num = (v: unknown): number | undefined =>
      typeof v === 'number' && Number.isFinite(v) ? v : undefined;

    if (data.machine_status !== undefined) {
      this.telemetry.status = mapCc2MachineStatus(data.machine_status);
    }
    const extruder = (data.extruder ?? data.temp) as Record<string, unknown> | undefined;
    if (extruder) {
      const cur = num(extruder.temperature ?? extruder.nozzle);
      const tgt = num(extruder.target ?? extruder.nozzle_target);
      if (cur !== undefined) this.telemetry.nozzleTempC = Math.round(cur * 10) / 10;
      if (tgt !== undefined) this.telemetry.nozzleTargetC = Math.round(tgt * 10) / 10;
    }
    const bed = data.heater_bed as Record<string, unknown> | undefined;
    if (bed) {
      const cur = num(bed.temperature);
      const tgt = num(bed.target);
      if (cur !== undefined) this.telemetry.bedTempC = Math.round(cur * 10) / 10;
      if (tgt !== undefined) this.telemetry.bedTargetC = Math.round(tgt * 10) / 10;
    }
    const chamber = num((data.chamber as Record<string, unknown> | undefined)?.temperature ?? data.box_temp);
    if (chamber !== undefined) this.telemetry.chamberTempC = Math.round(chamber * 10) / 10;

    const printStatus = data.print_status as Record<string, unknown> | undefined;
    if (printStatus) {
      const pct = num(printStatus.progress);
      if (pct !== undefined) this.telemetry.progressPercent = Math.round(pct * 10) / 10;
      const curLayer = num(printStatus.current_layer);
      const totLayers = num(printStatus.total_layer);
      if (curLayer !== undefined) this.telemetry.currentLayer = curLayer;
      if (totLayers !== undefined) this.telemetry.totalLayers = totLayers;
      const elapsed = num(printStatus.print_duration);
      const total = num(printStatus.total_duration);
      if (elapsed !== undefined) this.telemetry.elapsedSec = Math.round(elapsed);
      if (total !== undefined && elapsed !== undefined) {
        this.telemetry.remainingSec = Math.max(0, Math.round(total - elapsed));
      }
      if (typeof printStatus.filename === 'string') {
        this.telemetry.activeFile = printStatus.filename;
      }
    }

    this.emit();
  }

  private async sendCommand(method: number, params: Record<string, unknown>): Promise<unknown> {
    if (!this.client?.connected) {
      throw new Error('Elegoo Centauri 2 MQTT client is not connected.');
    }
    const id = this.seq++;
    const topic = `elegoo/${this.serialNumber}/${this.clientId}/api_request`;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpc.delete(id);
        reject(new Error(`CC2 MQTT method ${method} timed out`));
      }, 10_000);

      this.pendingRpc.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });

      this.client!.publish(topic, JSON.stringify({ id, method, params }));
    });
  }

  async disconnect(): Promise<void> {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.client) {
      this.client.end(true);
      this.client = null;
    }
    this.telemetry.connected = false;
    this.telemetry.status = 'offline';
    this.emit();
  }

  async listFiles(): Promise<string[]> {
    const res = (await this.sendCommand(1044, { storage_media: 'local', path: '/' })) as Record<string, unknown>;
    const list = (res?.list ?? res?.files ?? []) as Array<string | { name?: string; filename?: string }>;
    return list.map((item) => (typeof item === 'string' ? item : item.name ?? item.filename ?? '')).filter(Boolean);
  }

  /**
   * Chunked HTTP `PUT /upload` matching ElegooLink SDK v1.3.6 (1 MB chunks,
   * port 80 on Stock firmware, port 8080 on OpenCentauri).
   */
  async uploadGcode(
    localFilePath: string,
    remoteFileName?: string,
  ): Promise<{ remoteFileName: string; bytes: number }> {
    const data = await fs.readFile(localFilePath);
    const fileName = remoteFileName ?? path.basename(localFilePath);
    const md5 = crypto.createHash('md5').update(data).digest('hex');
    const uploadPort = this.config.httpPort || (this.config.firmware === 'opencentauri' ? 8080 : 80);
    const chunkSize = 1024 * 1024; // 1 MB max per CC2 spec

    for (let offset = 0; offset < data.length; offset += chunkSize) {
      const end = Math.min(offset + chunkSize, data.length);
      const chunk = data.subarray(offset, end);

      await new Promise<void>((resolve, reject) => {
        const req = http.request(
          {
            hostname: this.config.host,
            port: uploadPort,
            path: `/upload?offset=${offset}`,
            method: 'PUT',
            headers: {
              'User-Agent': 'ElegooLink/1.3.6',
              Accept: 'application/json',
              'Accept-Encoding': '',
              'Content-Type': 'application/octet-stream',
              'Content-Length': chunk.length,
              'Content-Range': `bytes ${offset}-${end - 1}/${data.length}`,
              'X-File-Name': fileName,
              'X-File-MD5': md5,
              'X-Token': this.config.accessCode || '123456',
            },
          },
          (res) => {
            let body = '';
            res.on('data', (d) => (body += d));
            res.on('end', () => {
              if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
                resolve();
              } else {
                reject(new Error(`CC2 upload failed (${res.statusCode}): ${body}`));
              }
            });
          },
        );
        req.on('error', reject);
        req.write(chunk);
        req.end();
      });
    }

    return { remoteFileName: fileName, bytes: data.length };
  }

  async startPrint(
    remoteFileName: string,
    opts?: { revisionId?: string; partIds?: string[]; bedLeveling?: boolean },
  ): Promise<void> {
    if (this.telemetry.status !== 'idle' && this.telemetry.status !== 'completed') {
      throw new Error(`Printer is currently "${this.telemetry.status}". Refusing to start print unless idle.`);
    }
    await this.sendCommand(1020, {
      storage_media: 'local',
      filename: remoteFileName,
      auto_bed_leveling: opts?.bedLeveling ? 1 : 0,
    });
    this.telemetry.activeFile = remoteFileName;
    this.telemetry.activeRevisionId = opts?.revisionId;
    this.telemetry.activePartIds = opts?.partIds;
    this.emit();
  }

  async pausePrint(): Promise<void> {
    await this.sendCommand(1021, {});
  }

  async resumePrint(): Promise<void> {
    await this.sendCommand(1023, {});
  }

  async stopPrint(): Promise<void> {
    await this.sendCommand(1022, {});
  }

  async setLight(on: boolean): Promise<void> {
    await this.sendCommand(1029, { brightness: on ? 255 : 0 });
    this.telemetry.lightOn = on;
    this.emit();
  }

  async setSpeedMode(mode: 'silent' | 'standard' | 'sport' | 'ludicrous'): Promise<void> {
    await this.sendCommand(1031, { mode: mapSpeedModeToCode(mode) });
    this.telemetry.speedMode = mode;
    this.emit();
  }

  /**
   * Captures a single JPEG frame from the CC2 MJPEG stream on port 8080,
   * automatically enabling video streaming via MQTT method 1042 first.
   */
  async captureCameraSnapshot(): Promise<PrinterCameraFrame> {
    try {
      await this.sendCommand(1042, { enable: true });
    } catch {
      // ignore if already enabled
    }

    const jpeg = await new Promise<Buffer>((resolve, reject) => {
      const req = http.get(
        {
          hostname: this.config.host,
          port: 8080,
          path: '/?action=stream',
          timeout: 6000,
        },
        (res) => {
          const chunks: Buffer[] = [];
          let total = 0;
          res.on('data', (chunk: Buffer) => {
            chunks.push(chunk);
            total += chunk.length;
            const buf = Buffer.concat(chunks);
            const soi = buf.indexOf(Buffer.from([0xff, 0xd8]));
            const eoi = soi >= 0 ? buf.indexOf(Buffer.from([0xff, 0xd9]), soi + 2) : -1;
            if (soi >= 0 && eoi > soi) {
              req.destroy();
              resolve(buf.subarray(soi, eoi + 2));
            } else if (total > 4 * 1024 * 1024) {
              req.destroy();
              reject(new Error('Camera MJPEG frame exceeded 4 MB without JPEG terminator'));
            }
          });
          res.on('error', reject);
        },
      );
      req.on('error', reject);
      req.on('timeout', () => {
        req.destroy();
        reject(new Error('Timed out reading CC2 MJPEG camera stream on port 8080'));
      });
    });

    this.latestFrame = {
      mimeType: 'image/jpeg',
      data: jpeg,
      capturedAt: new Date().toISOString(),
    };
    return this.latestFrame;
  }
}
