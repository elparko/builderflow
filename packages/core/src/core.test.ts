import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { MockCentauri2Adapter, ProjectStore, formatNextVersion, lintGcode } from './index.js';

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
      assert.ok(store.getCachedGlb(rev.id), 'Expected GLB cached in RAM after fast-path eval');

      // Verify GLB exists and is non-empty
      const glbStat = await fs.stat(rev.artifacts.glbPath!);
      assert.ok(glbStat.size > 1000, 'Expected non-empty multi-part GLB');

      // Verify lazy preview PNG materializes on demand
      const preview = await store.ensureArtifact(rev.id, 'preview');
      assert.ok(preview.bytes.byteLength > 500, 'Expected non-empty lazy preview PNG');
      assert.ok(store.getRevision(rev.id)?.artifacts.previewPngPath);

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

  it('supports multi-project switching, isolated state, persistence, and updateUiState transitions', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'builderflow-multiproj-'));
    try {
      const store = new ProjectStore(tmpDir);
      const uiEvents: string[] = [];
      const switchEvents: string[] = [];

      store.onUiChange((ui) => {
        uiEvents.push(`${ui.agentCycle.phase}:${ui.activeDrawer}`);
      });
      store.onProjectSwitch((state, projects) => {
        switchEvents.push(`${state.id}(${projects.length})`);
      });

      const starter = await store.init({ seedDemo: true });
      assert.equal(starter.id, 'esp32-smart-enclosure');
      assert.equal(starter.uiState.cameraPreset, 'iso');
      assert.equal(starter.uiState.explodeFactor, 0.55);
      assert.equal(starter.uiState.showLabels, true);
      assert.equal(starter.uiState.shading, 'shaded');
      assert.equal(starter.uiState.roleFilter, 'all');
      assert.equal(starter.uiState.cutEnabled, false);
      assert.equal(starter.uiState.cutHeightMm, 24);
      assert.equal(starter.uiState.activeDrawer, 'none');
      assert.equal(starter.uiState.agentCycle.phase, 'idle');
      assert.equal(starter.uiState.agentCycle.message, 'Ready for agent cycle');

      assert.equal(store.listProjects().length, 1);
      assert.equal(store.listProjects()[0].id, 'esp32-smart-enclosure');

      // Update UI state (camera, focus, label offsets, agentCycle)
      const updatedUi = await store.updateUiState({
        cameraPreset: 'top',
        focusPartId: 'esp32_pcb',
        explodeFactor: 0.8,
        labelOffsets: { esp32_pcb: { dx: 42, dy: -18 } },
        agentCycle: {
          phase: 'linting',
          message: 'Checking wall thicknesses',
          updatedAt: new Date().toISOString(),
        },
      });
      assert.equal(updatedUi.cameraPreset, 'top');
      assert.equal(updatedUi.focusPartId, 'esp32_pcb');
      assert.equal(updatedUi.explodeFactor, 0.8);
      assert.deepEqual(updatedUi.labelOffsets.esp32_pcb, { dx: 42, dy: -18 });
      assert.equal(updatedUi.agentCycle.phase, 'linting');

      // Slicing auto-updates phase to awaiting_approval and surfaces slice drawer
      const rev = starter.revisions[0];
      await store.sliceRevision({ revisionId: rev.id, source: 'mcp' });
      const afterSlice = store.getState();
      assert.equal(afterSlice.uiState.activeDrawer, 'slice');
      assert.equal(afterSlice.uiState.agentCycle.phase, 'awaiting_approval');

      // Critical alert auto-surfaces alerts drawer
      await store.raiseAlert({
        code: 'THERMAL_RUNAWAY',
        severity: 'critical',
        category: 'printer',
        title: 'Thermal Fault',
        message: 'Nozzle temperature anomaly detected',
      });
      assert.equal(store.getState().uiState.activeDrawer, 'alerts');

      // Create a second project without demo seed and verify isolation + switch broadcast
      const second = await store.createProject({
        name: 'Drone Gimbal Mount',
        description: 'Lightweight carbon-compatible gimbal bracket',
        seedDemo: false,
      });
      assert.equal(second.id, 'drone-gimbal-mount');
      assert.equal(second.revisions.length, 0);
      assert.equal(second.uiState.activeDrawer, 'none');
      assert.deepEqual(second.uiState.labelOffsets, {});
      assert.equal(store.listProjects().length, 2);
      assert.ok(switchEvents.includes('drone-gimbal-mount(2)'));

      // Verify project directory structure on disk
      const indexRaw = JSON.parse(
        await fs.readFile(path.join(tmpDir, '.builderflow', 'projects.json'), 'utf8'),
      );
      assert.equal(indexRaw.activeProjectId, 'drone-gimbal-mount');
      assert.equal(indexRaw.projects.length, 2);

      // Switch back to starter project by ID and verify preserved revisions + uiState
      const switchedBack = await store.switchProject('esp32-smart-enclosure');
      assert.equal(switchedBack.id, 'esp32-smart-enclosure');
      assert.equal(switchedBack.revisions.length, 1);
      assert.deepEqual(switchedBack.uiState.labelOffsets.esp32_pcb, { dx: 42, dy: -18 });
      assert.equal(switchedBack.uiState.activeDrawer, 'alerts');

      // Switch to second project by Name (case-insensitive)
      const switchedByName = await store.switchProject('drone gimbal mount');
      assert.equal(switchedByName.id, 'drone-gimbal-mount');

      // Re-open workspace with a fresh ProjectStore instance and verify persistence
      const reopened = new ProjectStore(tmpDir);
      const restored = await reopened.init();
      assert.equal(restored.id, 'drone-gimbal-mount');
      assert.equal(reopened.listProjects().length, 2);

      // Verify uiEvents captured designing/slicing/awaiting_approval transitions
      assert.ok(uiEvents.some((e) => e.startsWith('slicing:')));
      assert.ok(uiEvents.some((e) => e === 'awaiting_approval:slice'));
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('migrates legacy single-project .builderflow/state.json into multi-project layout', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'builderflow-migrate-'));
    try {
      const legacyDir = path.join(tmpDir, '.builderflow');
      await fs.mkdir(path.join(legacyDir, 'revisions', 'rev-0001'), { recursive: true });
      await fs.mkdir(path.join(legacyDir, 'slices'), { recursive: true });
      await fs.writeFile(path.join(legacyDir, 'revisions', 'rev-0001', 'design.sculta'), 'units("mm")\n', 'utf8');

      const legacyState = {
        id: 'legacy-proj',
        name: 'Legacy Enclosure',
        description: 'Migrated workspace',
        workspaceDir: tmpDir,
        buildVolumeMm: { x: 256, y: 256, z: 256 },
        activeRevisionId: 'rev-0001',
        revisions: [
          {
            id: 'rev-0001',
            revNumber: 1,
            createdAt: '2026-01-01T00:00:00.000Z',
            author: 'agent',
            summary: 'Legacy rev',
            engine: 'sculta',
            parts: [],
            metrics: {
              bboxMm: { min: [0, 0, 0], max: [10, 10, 10], size: [10, 10, 10] },
              fitsBuildVolume: true,
              watertight: true,
              partCount: 0,
              printablePartCount: 0,
              nonPrintablePartCount: 0,
              lintIssues: [],
              contacts: [],
            },
            artifacts: {
              sourcePath: path.join(legacyDir, 'revisions', 'rev-0001', 'design.sculta'),
            },
            status: 'awaiting_review',
          },
        ],
        annotations: [],
        slices: [],
        alerts: [],
        printerConfig: {
          mode: 'mock',
          host: '192.168.1.150',
          port: 1883,
          httpPort: 80,
          accessCode: '123456',
          firmware: 'stock',
        },
        nudgeConfig: {},
        activity: [],
      };
      await fs.writeFile(path.join(legacyDir, 'state.json'), JSON.stringify(legacyState, null, 2), 'utf8');

      const store = new ProjectStore(tmpDir);
      const migrated = await store.init();
      assert.equal(migrated.id, 'legacy-proj');
      assert.equal(migrated.name, 'Legacy Enclosure');
      assert.equal(migrated.uiState.cameraPreset, 'iso');
      assert.equal(migrated.uiState.explodeFactor, 0.55);
      assert.equal(store.listProjects().length, 1);
      assert.equal(
        migrated.revisions[0].artifacts.sourcePath,
        path.join(legacyDir, 'projects', 'legacy-proj', 'revisions', 'rev-0001', 'design.sculta'),
      );
      const migratedSource = await fs.readFile(migrated.revisions[0].artifacts.sourcePath!, 'utf8');
      assert.equal(migratedSource, 'units("mm")\n');
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('runs fused build_step, collision rollbackOnFail, editPartSurgical, verifyRevisionDfm, lazy artifacts, and rollbackToRevision', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'builderflow-harness-'));
    try {
      const store = new ProjectStore(tmpDir);
      const initial = await store.init({ name: 'harness-test', seedDemo: true });
      assert.equal(initial.revisions.length, 1);
      const rev1 = initial.revisions[0];
      assert.equal(initial.activeRevisionId, rev1.id);
      assert.ok(initial.constraints.minWallMm > 0);
      assert.ok(initial.lastDfm, 'Expected initial DFM scorecard on init');
      assert.equal(typeof rev1.evalMs, 'number');

      // Fast-path skips eager STEP & preview PNG on disk
      assert.equal(rev1.artifacts.stepPath, undefined);
      assert.equal(rev1.artifacts.previewPngPath, undefined);
      assert.ok(store.getCachedGlb(rev1.id), 'Expected GLB cached in RAM');

      // Lazy artifact materialization: .step and preview .png
      const stepArt = await store.ensureArtifact(rev1.id, 'step');
      assert.ok(stepArt.bytes.byteLength > 100, 'Expected non-empty STEP bytes');
      assert.ok(store.getRevision(rev1.id)?.artifacts.stepPath);

      const pngArt = await store.ensureArtifact(rev1.id, 'preview');
      assert.ok(pngArt.bytes.byteLength > 500, 'Expected non-empty PNG bytes');
      assert.equal(pngArt.bytes[0], 0x89, 'Expected PNG magic header byte 0');
      assert.equal(pngArt.bytes[1], 0x50, 'Expected PNG magic header byte 1');
      assert.ok(store.getRevision(rev1.id)?.artifacts.previewPngPath);

      // Update constraints & verify DFM
      const updatedConstraints = await store.setConstraints({
        minWallMm: 1.0,
        minHardwareClearanceMm: 0.1,
        customRules: ['Maintain USB-C cable access'],
      });
      assert.equal(updatedConstraints.minWallMm, 1.0);
      assert.equal(updatedConstraints.minHardwareClearanceMm, 0.1);
      assert.deepEqual(updatedConstraints.customRules, ['Maintain USB-C cable access']);

      const dfm1 = await store.verifyRevisionDfm(rev1.id);
      assert.equal(dfm1.revisionId, rev1.id);
      assert.equal(dfm1.pass, true);
      assert.ok(dfm1.score >= 70);

      // 1) Intentional PCB collision with rollbackOnFail: true must NOT corrupt active revision
      const collidingStep = await store.runBuildStep({
        partEdit: {
          partId: 'enclosure_lid',
          code: `enclosure_lid = box(74, 46, 8.0, z0=7.0)
  | mat("pla_amber", color=(0.82, 0.45, 0.12), roughness=0.52)`,
        },
        summary: 'Bad lid colliding straight into ESP32 & OLED PCBs',
        rollbackOnFail: true,
      });
      assert.equal(collidingStep.ok, false);
      assert.equal(collidingStep.rolledBack, true);
      assert.equal(collidingStep.dfm.pass, false);
      assert.ok(collidingStep.dfm.fixes.length > 0, 'Expected actionable fixes on DFM failure');
      assert.equal(store.getActiveRevision()?.id, rev1.id, 'Active revision must remain rev-0001 after rollback');
      assert.equal(store.getState().revisions.length, 1, 'Failed rolled-back candidate must not pollute revisions[]');

      // 2) Surgical single-part edit: thicken enclosure_lid cleanly from 4.2mm -> 5.0mm
      const surgical = await store.editPartSurgical({
        partId: 'enclosure_lid',
        code: `enclosure_lid = box(74, 46, 5.0, z0=18.2)
  | bevel("vertical", 2.0, segs=3)
  | cut(box(25.2, 14.8, 7.0, z0=17.4))
  | cut(cyl(1.7, 7.0, z0=17.4), at=[(-32, -18, 0), (32, -18, 0), (-32, 18, 0), (32, 18, 0)])
  | mat("pla_amber", color=(0.82, 0.45, 0.12), roughness=0.52)`,
        summary: 'Thicken enclosure lid to 5.0mm',
        rollbackOnDfmFail: true,
      });
      assert.equal(surgical.ok, true);
      assert.equal(surgical.rolledBack, false);
      assert.equal(surgical.replaced, true);
      assert.equal(surgical.revisionId, 'rev-0002');
      assert.ok(surgical.changedParts.includes('enclosure_lid'));
      const lidPart = surgical.revision?.parts.find((p) => p.id === 'enclosure_lid');
      assert.ok(lidPart && Math.abs(lidPart.bboxMm.size[2] - 5.0) < 0.15, 'Expected lid height ~5.0mm');

      // 3) Fused build_step with autoSlice: true
      const slicedStep = await store.runBuildStep({
        partEdit: {
          partId: 'enclosure_lid',
          code: `enclosure_lid = box(74, 46, 5.4, z0=18.2)
  | bevel("vertical", 2.0, segs=3)
  | cut(box(25.2, 14.8, 7.4, z0=17.4))
  | cut(cyl(1.7, 7.4, z0=17.4), at=[(-32, -18, 0), (32, -18, 0), (-32, 18, 0), (32, 18, 0)])
  | mat("pla_amber", color=(0.82, 0.45, 0.12), roughness=0.52)`,
        },
        summary: 'Thicken lid to 5.4mm and auto-slice',
        rollbackOnFail: true,
        autoSlice: true,
        presetId: 'cc2-pla-draft',
      });
      assert.equal(slicedStep.ok, true);
      assert.equal(slicedStep.rolledBack, false);
      assert.equal(slicedStep.revisionId, 'rev-0003');
      assert.ok(slicedStep.slice, 'Expected autoSlice result');
      assert.deepEqual(slicedStep.slice!.partIds.sort(), ['enclosure_base', 'enclosure_lid']);
      assert.equal(store.getState().uiState.activeDrawer, 'slice');

      // 4) Roll back to rev-0001
      const rolled = await store.rollbackToRevision(rev1.id, 'Restore baseline geometry');
      assert.equal(rolled.id, rev1.id);
      assert.equal(store.getActiveRevision()?.id, rev1.id);
      assert.equal(store.getState().lastDfm?.revisionId, rev1.id);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('lints G-code build bounds, temperatures, headers, and EXCLUDE_OBJECT_DEFINE', () => {
    const validGcode = [
      '; generated by OrcaSlicer 2.2.0',
      '; printer_model = Elegoo Centauri 2',
      '; filament_type = PLA',
      'EXCLUDE_OBJECT_DEFINE NAME=enclosure_base CENTER=128,128 POLYGON=[[91,105],[165,105],[165,151],[91,151]]',
      'M140 S60 ; bed target',
      'M104 S215 ; nozzle target',
      'G28 ; home',
      'M190 S60',
      'M109 S215',
      'G90 ; absolute positioning',
      'G0 X91 Y105 Z0.2 F9000',
      'G1 X165 Y105 E12.4 F3000',
      'G1 X165 Y151 E24.8',
      'G1 Z18.0 F1200',
      'M104 S0',
      'M140 S0',
      'M84',
    ].join('\n');

    const okReport = lintGcode(validGcode);
    assert.equal(okReport.pass, true);
    assert.equal(okReport.errors.length, 0);
    assert.equal(okReport.stats.hasValidHeader, true);
    assert.equal(okReport.stats.hasExcludeObjectDefine, true);
    assert.equal(okReport.stats.maxNozzleTempSeenC, 215);
    assert.equal(okReport.stats.maxBedTempSeenC, 60);
    assert.equal(okReport.stats.moveCount, 4);
    assert.equal(okReport.stats.outOfBoundsMoveCount, 0);
    assert.deepEqual(okReport.stats.bounds, {
      minX: 91,
      maxX: 165,
      minY: 105,
      maxY: 151,
      minZ: 0.2,
      maxZ: 18,
    });

    const unsafeGcode = [
      '; generated by Test',
      'M140 S125',
      'M109 S275',
      'G90',
      'G0 X260 Y-4 Z270',
      'G91',
      'G1 X10',
    ].join('\n');

    const failReport = lintGcode(unsafeGcode);
    assert.equal(failReport.pass, false);
    assert.ok(failReport.errors.some((e) => e.code === 'OUT_OF_BOUNDS' && e.message.includes('X=260')));
    assert.ok(failReport.errors.some((e) => e.code === 'OUT_OF_BOUNDS' && e.message.includes('Y=-4')));
    assert.ok(failReport.errors.some((e) => e.code === 'OUT_OF_BOUNDS' && e.message.includes('Z=270')));
    assert.ok(failReport.errors.some((e) => e.code === 'OUT_OF_BOUNDS' && e.message.includes('X=270')));
    assert.ok(failReport.errors.some((e) => e.code === 'NOZZLE_OVER_TEMP'));
    assert.ok(failReport.errors.some((e) => e.code === 'BED_OVER_TEMP'));
    assert.equal(failReport.stats.hasExcludeObjectDefine, false);
    assert.ok(failReport.warnings.some((w) => w.code === 'MISSING_EXCLUDE_OBJECT_DEFINE'));
  });

  it('formats, backfills, and bumps hardware versions (V01.01 -> V01.02 -> V02.00)', async () => {
    assert.equal(formatNextVersion(undefined, 1, 'minor'), 'V01.01');
    assert.equal(formatNextVersion(undefined, 5, 'minor'), 'V01.05');
    assert.equal(formatNextVersion('V01.05', 6, 'minor'), 'V01.06');
    assert.equal(formatNextVersion('V01.05', 6, 'major'), 'V02.00');
    assert.equal(formatNextVersion('V01.99', 100, 'minor'), 'V02.00');
    assert.equal(formatNextVersion('V02.00', 7, 'minor'), 'V02.01');
    assert.equal(formatNextVersion('V02.03', 8, 'major'), 'V03.00');

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'builderflow-version-'));
    try {
      const store = new ProjectStore(tmpDir);
      const initial = await store.init({ name: 'version-test', seedDemo: true });
      assert.equal(initial.revisions[0].version, 'V01.01');

      const bumped = await store.bumpMajorVersion('Release candidate V02');
      assert.equal(bumped.revNumber, 2);
      assert.equal(bumped.version, 'V02.00');
      assert.equal(bumped.summary, 'Release candidate V02');

      const nextMinor = await store.evaluateScultaRevision({
        code: bumped.sourceCode!,
        summary: 'Minor tweak after V02.00',
      });
      assert.equal(nextMinor.revNumber, 3);
      assert.equal(nextMinor.version, 'V02.01');
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
