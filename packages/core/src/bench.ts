import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { STARTER_ASSEMBLY_CODE } from './demo/starter-assembly.js';
import {
  clearScultaCaches,
  evaluateScultaAssembly,
  getScultaBenchBaseline,
  getScultaCacheStats,
  materializeScultaArtifact,
  patchScultaPart,
  preloadScultaEngine,
} from './engines/sculta.js';
import { verifyAssemblyDfm } from './engines/dfm.js';
import { sliceRevisionForCentauri2 } from './slicer/orca.js';
import {
  createDefaultConstraints,
  DEFAULT_SLICE_PRESETS,
  ELEGOO_CENTAURI_2_VOLUME,
  type DesignRevision,
} from './types.js';

interface BenchStats {
  label: string;
  samples: number[];
  meanMs: number;
  p50Ms: number;
  p95Ms: number;
  minMs: number;
}

function summarize(label: string, samples: number[]): BenchStats {
  const sorted = [...samples].sort((a, b) => a - b);
  const sum = sorted.reduce((a, b) => a + b, 0);
  const meanMs = sum / sorted.length;
  const p50Ms = sorted[Math.floor((sorted.length - 1) * 0.5)];
  const p95Ms = sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)];
  const minMs = sorted[0];
  return { label, samples, meanMs, p50Ms, p95Ms, minMs };
}

function fmt(n: number): string {
  return n < 10 ? n.toFixed(2) : n.toFixed(1);
}

function mutateLidCode(baseCode: string, iter: number): string {
  const height = (4.2 + (iter + 1) * 0.15).toFixed(2);
  const patched = patchScultaPart(
    baseCode,
    'enclosure_lid',
    `enclosure_lid = box(74, 46, ${height}, z0=18.2)
  | bevel("vertical", 2.0, segs=3)
  | cut(box(25.2, 14.8, 8.0, z0=17.4))
  | cut(cyl(1.7, 8.0, z0=17.4), at=[(-32, -18, 0), (32, -18, 0), (-32, 18, 0), (32, 18, 0)])
  | mat("pla_amber", color=(0.82, 0.45, 0.12), roughness=0.52)`,
  );
  return patched.code;
}

function mutateOledCode(baseCode: string, iter: number): string {
  const z0 = (13.4 + (iter % 4) * 0.05 + iter * 0.01).toFixed(3);
  const z1 = (Number(z0) + 1.6).toFixed(3);
  const patched = patchScultaPart(
    baseCode,
    'oled_module',
    `oled_module = box(27.3, 27.8, 1.6, z0=${z0})
  | add(box(24.5, 14.0, 1.6, z0=${z1}), at=(0, 0, 0))
  | mat("oled_blue", color=(0.14, 0.34, 0.72), roughness=0.32)`,
  );
  return patched.code;
}

function mutateAllPartsCode(baseCode: string, iter: number): string {
  const dx = ((iter + 1) * 0.25).toFixed(2);
  return baseCode.replace('box(74, 46, 18, z0=0)', `box(${(74 + Number(dx)).toFixed(2)}, 46, 18, z0=0)`);
}

async function runBenchmark(): Promise<void> {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'builderflow-bench-'));
  const constraints = createDefaultConstraints();
  const ITERATIONS = 7;

  try {
    console.log('BuilderFlow Modeling + DFM Engine Benchmark');
    console.log('===========================================');

    // Warm up WASM JIT & module compilation
    await preloadScultaEngine();
    for (let w = 0; w < 2; w++) {
      await evaluateScultaAssembly({
        code: STARTER_ASSEMBLY_CODE,
        outputDir: path.join(tmpDir, `warmup-${w}`),
        mode: 'full',
        bypassCache: true,
      });
    }
    clearScultaCaches();

    // 1. Legacy Full Eager Baseline (mode: 'full', bypassCache: true)
    const fullTimes: number[] = [];
    for (let i = 0; i < ITERATIONS; i++) {
      const code = mutateAllPartsCode(STARTER_ASSEMBLY_CODE, i);
      const outDir = path.join(tmpDir, `full-${i}`);
      const res = await getScultaBenchBaseline(code, outDir, ELEGOO_CENTAURI_2_VOLUME);
      fullTimes.push(res.elapsedMs);
    }
    const fullStats = summarize('Legacy Full Eager (mode=full)', fullTimes);

    // 2. Fast-Path Fresh Uncached Full Assembly (mode: 'fast', bypassCache: true)
    clearScultaCaches();
    const fastFreshTimes: number[] = [];
    for (let i = 0; i < ITERATIONS; i++) {
      const code = mutateAllPartsCode(STARTER_ASSEMBLY_CODE, i + 100);
      const outDir = path.join(tmpDir, `fast-fresh-${i}`);
      const t0 = performance.now();
      const out = await evaluateScultaAssembly({
        code,
        outputDir: outDir,
        mode: 'fast',
        bypassCache: true,
      });
      fastFreshTimes.push(performance.now() - t0);
      if (out.glbBytes.length < 1000) {
        throw new Error('Expected non-empty GLB bytes in fast mode');
      }
    }
    const fastFreshStats = summarize('Fast-Path Fresh Full (uncached)', fastFreshTimes);

    // 3a. Incremental Surgical Agent Loop (Complex CSG Lid): patchScultaPart + fast eval + DFM
    clearScultaCaches();
    const seedOut = await evaluateScultaAssembly({
      code: STARTER_ASSEMBLY_CODE,
      outputDir: path.join(tmpDir, 'inc-seed'),
      mode: 'fast',
    });
    if (seedOut.parts.length !== 5) {
      throw new Error(`Expected 5 parts, got ${seedOut.parts.length}`);
    }

    const incrementalLidTimes: number[] = [];
    let currentCode = STARTER_ASSEMBLY_CODE;
    let incHits = 0;
    for (let i = 0; i < ITERATIONS; i++) {
      const outDir = path.join(tmpDir, `inc-lid-${i}`);
      const t0 = performance.now();
      const nextCode = mutateLidCode(currentCode, i);
      const out = await evaluateScultaAssembly({
        code: nextCode,
        outputDir: outDir,
        mode: 'fast',
      });
      const dfm = verifyAssemblyDfm(
        {
          id: `rev-inc-lid-${i}`,
          parts: out.parts,
          metrics: out.metrics,
          buildVolumeMm: ELEGOO_CENTAURI_2_VOLUME,
        },
        constraints,
      );
      incrementalLidTimes.push(performance.now() - t0);
      if (out.incrementalHit) incHits++;
      if (!dfm.pass) {
        throw new Error(`Unexpected DFM failure during incremental lid loop: ${dfm.fixes.join('; ')}`);
      }
      currentCode = nextCode;
    }
    const incLidStats = summarize('Surgical Lid CSG + Fast + DFM', incrementalLidTimes);

    // 3b. Incremental Surgical Agent Loop (Hardware/OLED placement): patchScultaPart + fast eval + DFM
    const incrementalOledTimes: number[] = [];
    for (let i = 0; i < ITERATIONS; i++) {
      const outDir = path.join(tmpDir, `inc-oled-${i}`);
      const t0 = performance.now();
      const nextCode = mutateOledCode(currentCode, i);
      const out = await evaluateScultaAssembly({
        code: nextCode,
        outputDir: outDir,
        mode: 'fast',
      });
      const dfm = verifyAssemblyDfm(
        {
          id: `rev-inc-oled-${i}`,
          parts: out.parts,
          metrics: out.metrics,
          buildVolumeMm: ELEGOO_CENTAURI_2_VOLUME,
        },
        constraints,
      );
      incrementalOledTimes.push(performance.now() - t0);
      if (out.incrementalHit) incHits++;
      if (!dfm.pass) {
        throw new Error(`Unexpected DFM failure during incremental OLED loop: ${dfm.fixes.join('; ')}`);
      }
      currentCode = nextCode;
    }
    const incOledStats = summarize('Surgical Placement + Fast + DFM', incrementalOledTimes);

    // 4. Content-Hash Cache Hit (same dir + new dir)
    const cacheSameDirTimes: number[] = [];
    const lastDir = path.join(tmpDir, `inc-oled-${ITERATIONS - 1}`);
    for (let i = 0; i < ITERATIONS; i++) {
      const t0 = performance.now();
      const out = await evaluateScultaAssembly({
        code: currentCode,
        outputDir: lastDir,
        mode: 'fast',
      });
      cacheSameDirTimes.push(performance.now() - t0);
      if (!out.cacheHit) {
        throw new Error('Expected content-hash cache hit');
      }
    }
    const cacheSameStats = summarize('Content-Hash Cache Hit (RAM)', cacheSameDirTimes);

    const cacheNewDirTimes: number[] = [];
    for (let i = 0; i < ITERATIONS; i++) {
      const t0 = performance.now();
      const out = await evaluateScultaAssembly({
        code: currentCode,
        outputDir: path.join(tmpDir, `cache-newdir-${i}`),
        mode: 'fast',
      });
      cacheNewDirTimes.push(performance.now() - t0);
      if (!out.cacheHit) {
        throw new Error('Expected content-hash cache hit on new outputDir');
      }
    }
    const cacheNewDirStats = summarize('Content-Hash Cache Hit (new dir)', cacheNewDirTimes);

    // 5. Lazy On-Demand Materialization (STEP from warm session) + Offline Slicer Estimator
    const lazyStepTimes: number[] = [];
    for (let i = 0; i < 3; i++) {
      const t0 = performance.now();
      const bytes = await materializeScultaArtifact({
        code: currentCode,
        kind: 'step',
        outputPath: path.join(tmpDir, `lazy-${i}.step`),
      });
      lazyStepTimes.push(performance.now() - t0);
      if (bytes.length < 500) {
        throw new Error('Expected non-empty STEP bytes');
      }
    }
    const lazyStepStats = summarize('Lazy Materialize STEP (warm)', lazyStepTimes);

    const fakeRevision: DesignRevision = {
      id: 'rev-bench',
      revNumber: 1,
      createdAt: new Date().toISOString(),
      author: 'agent',
      summary: 'bench',
      engine: 'sculta',
      sourceCode: currentCode,
      parts: seedOut.parts,
      metrics: seedOut.metrics,
      artifacts: seedOut.artifacts,
      status: 'awaiting_review',
    };
    const sliceTimes: number[] = [];
    for (let i = 0; i < ITERATIONS; i++) {
      const t0 = performance.now();
      await sliceRevisionForCentauri2({
        revision: fakeRevision,
        preset: DEFAULT_SLICE_PRESETS[0],
        outputDir: path.join(tmpDir, 'slices'),
      });
      sliceTimes.push(performance.now() - t0);
    }
    const sliceStats = summarize('Offline Slicer Estimator', sliceTimes);

    // Print crisp summary table
    const rows = [
      fullStats,
      fastFreshStats,
      incLidStats,
      incOledStats,
      cacheNewDirStats,
      cacheSameStats,
      lazyStepStats,
      sliceStats,
    ];

    const header =
      'Benchmark'.padEnd(36) +
      'Mean'.padStart(10) +
      'p50'.padStart(10) +
      'p95'.padStart(10) +
      'Speedup'.padStart(12);
    console.log('');
    console.log(header);
    console.log('-'.repeat(header.length));

    for (const r of rows) {
      const speedup = fullStats.meanMs / Math.max(r.meanMs, 0.01);
      const speedupStr = r === fullStats ? '1.0x' : `${speedup.toFixed(1)}x`;
      console.log(
        r.label.padEnd(36) +
          `${fmt(r.meanMs)} ms`.padStart(10) +
          `${fmt(r.p50Ms)} ms`.padStart(10) +
          `${fmt(r.p95Ms)} ms`.padStart(10) +
          speedupStr.padStart(12),
      );
    }

    const fastFreshSpeedup = fullStats.meanMs / fastFreshStats.meanMs;
    const incLidSpeedup = fullStats.meanMs / incLidStats.meanMs;
    const incOledSpeedup = fullStats.meanMs / incOledStats.meanMs;
    const cacheSpeedup = fullStats.meanMs / cacheSameStats.meanMs;
    const cacheNewDirSpeedup = fullStats.meanMs / cacheNewDirStats.meanMs;

    console.log('');
    console.log(`Incremental hits: ${incHits}/${ITERATIONS * 2}`);
    console.log('Cache stats:', getScultaCacheStats());
    console.log(
      `Key speedups vs legacy full (${fmt(fullStats.meanMs)} ms): ` +
        `fresh-fast=${fastFreshSpeedup.toFixed(1)}x, ` +
        `surgical-lid+DFM=${incLidSpeedup.toFixed(1)}x, ` +
        `surgical-placement+DFM=${incOledSpeedup.toFixed(1)}x, ` +
        `cache-newdir=${cacheNewDirSpeedup.toFixed(1)}x, ` +
        `cache-ram=${cacheSpeedup.toFixed(1)}x`,
    );

    // Assert strong real speedups
    if (incLidSpeedup < 3.5) {
      throw new Error(`Expected >= 3.5x speedup on surgical CSG lid + DFM loop, got ${incLidSpeedup.toFixed(1)}x`);
    }
    if (incOledSpeedup < 6.0) {
      throw new Error(`Expected >= 6x speedup on surgical placement + DFM loop, got ${incOledSpeedup.toFixed(1)}x`);
    }
    if (cacheNewDirSpeedup < 20.0) {
      throw new Error(`Expected >= 20x speedup on cached eval, got ${cacheNewDirSpeedup.toFixed(1)}x`);
    }
    if (cacheSameStats.meanMs >= 5.0) {
      throw new Error(`Expected < 5ms on RAM cache hit, got ${cacheSameStats.meanMs.toFixed(2)}ms`);
    }

    console.log('\nPASS: All speed and correctness assertions met!');
  } finally {
    clearScultaCaches();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}

runBenchmark().catch((err) => {
  console.error('Benchmark failed:', err);
  process.exitCode = 1;
});
