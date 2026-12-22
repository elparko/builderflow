import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { MockCentauri2Adapter, ProjectStore } from './index.js';

describe('BuilderFlow core multi-part assembly pipeline', () => {
  it('evaluates starter assembly with printable + PCB + hardware parts, filters slicer, and runs mock CC2', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'builderflow-test-'));
    try {
      const store = new ProjectStore(tmpDir);
      const state = await store.init({ name: 'test-enclosure', seedDemo: true });

      assert.equal(state.revisions.length, 1);
      const rev = state.revisions[0];
      assert.equal(rev.parts.length, 5);

      const printable = rev.parts.filter((p) => p.printable);
      const nonPrintable = rev.parts.filter((p) => !p.printable);
      assert.equal(printable.length, 2);
      assert.equal(nonPrintable.length, 3);
      assert.ok(rev.artifacts.glbPath);
      assert.ok(rev.artifacts.previewPngPath);

      // Verify GLB exists and is non-empty
      const glbStat = await fs.stat(rev.artifacts.glbPath!);
      assert.ok(glbStat.size > 1000, 'Expected non-empty multi-part GLB');

      // Refuses slicing a non-printable PCB part
      await assert.rejects(
        () => store.sliceRevision({ revisionId: rev.id, partIds: ['esp32_pcb'] }),
        /non-printable/i,
      );

      // Slicing default plate includes ONLY printable parts
      const slice = await store.sliceRevision({ revisionId: rev.id });
      assert.deepEqual(slice.partIds.sort(), ['enclosure_base', 'enclosure_lid']);
      assert.ok(slice.estimatedTimeSec > 60);
      assert.ok(slice.filamentGrams > 1);

      // Add a COTS cooling fan from the offline catalog
      const rev2 = await store.addCatalogComponent({ catalogId: 'fan_4010', at: [0, 35, 6] });
      assert.equal(rev2.parts.length, 6);
      assert.equal(rev2.metrics.nonPrintablePartCount, 4);

      // Pin a 3D annotation on a single part and queue for agent
      const pin = await store.addAnnotation({
        revisionId: rev2.id,
        partId: 'enclosure_lid',
        positionMm: [12, 0, 22],
        text: 'Increase OLED window clearance by 0.4mm on all sides',
        sendToAgent: true,
      });
      assert.equal(pin.status, 'sent_to_agent');

      // Test build management alerts + escalation to agent MCP queue
      const alert = await store.raiseAlert({
        code: 'PRINTER_FAULT',
        severity: 'critical',
        category: 'printer',
        title: 'Spaghetti Detected',
        message: 'Detached extrusion detected on layer 18',
        revisionId: rev2.id,
        partId: 'enclosure_base',
      });
      assert.equal(alert.acknowledged, false);
      const escalated = await store.escalateAlertToAgent(alert.id);
      assert.equal(escalated.alert.escalatedToAgent, true);
      assert.equal(escalated.pin.status, 'sent_to_agent');
      const acked = await store.acknowledgeAlert(alert.id);
      assert.equal(acked.acknowledged, true);

      // Run mock Elegoo Centauri 2 upload + start + snapshot
      const printer = new MockCentauri2Adapter();
      await printer.connect();
      const uploaded = await printer.uploadGcode(slice.gcodePath);
      assert.ok(uploaded.bytes > 100);
      await printer.startPrint(uploaded.remoteFileName, {
        revisionId: rev.id,
        partIds: slice.partIds,
        totalLayers: slice.layerCount,
        estimatedTimeSec: slice.estimatedTimeSec,
      });
      assert.equal(printer.getTelemetry().status, 'heating');
      const frame = await printer.captureCameraSnapshot();
      assert.equal(frame.mimeType, 'image/svg+xml');
      assert.ok(frame.data.length > 200);
      await printer.disconnect();
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
