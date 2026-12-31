#!/usr/bin/env node
/**
 * FlowCyto Paper Phase 1B — Test D (FlowCyto 5L Aurora Full-Spectrum Unmixing)
 *
 * Dataset: Zenodo 23235346 (tumor_total_panel.zip)
 *   - Raw Tube_005.fcs: 2,965,560 events, 71 params (Time + 6 scatter + 64 fluorescence detectors)
 *   - SpectroFlo vendor-unmixed Tube_005.fcs: 2,965,560 events, 49 params (41 fluorophores + AF-A)
 *   - 41 single-stain bead controls + Unstained (Cells).fcs in raw/Reference Group/
 *
 * Executes:
 *   1. Extracts 64x42 (+AF) and 64x41 (noAF) reference signature matrices via `extractSpectralSignatures`.
 *   2. Saves exact signature matrices + stratified 100k event indices + 100k raw detector matrix
 *      so Python SciPy (`test_d_aurora_scipy.py`) solves the EXACT same mixing matrix & events.
 *   3. Runs FlowCyto `unmixSpectral` on:
 *      - 100k stratified events: OLS (+AF, noAF), WLS default (+AF, noAF), WLS explicit-var (+AF), NNLS (+AF, noAF)
 *      - Full 2,965,560 events: OLS (+AF), WLS (+AF) for wall-clock timing & peak RSS
 *      - >52 detector dropout cache-key stress test (compensation.ts:2640) on 64 detectors
 *      - meanRmsResidual edge-case proof (compensation.ts:3093) when finiteD < D (returns 0 instead of NaN)
 *      - 2nd & 3rd raw/unmixed pairs from the 43 pairs in tumor_total_panel.zip
 *        (`Unstained (Cells).fcs`, `PE-eFluor 610 (Beads).fcs`, `BUV395 (Beads).fcs`)
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  extractSpectralSignatures,
  matrixConditionNumber,
  parseFcs,
  unmixSpectral,
} from '../../packages/cyto-core/dist/index.js';

const DATA_ROOT = process.env.FLOWCYTO_PAPER_DATA || path.join(os.tmpdir(), 'flowcyto-paper-data');
const WORK_DIR = path.join(DATA_ROOT, 'phase1', 'work_cd', 'test_d');
fs.mkdirSync(WORK_DIR, { recursive: true });

const PANEL_BASE = path.join(
  DATA_ROOT,
  'raw',
  'track4_spectral',
  'zenodo_23235346',
  'extracted',
  'tumor_total_panel',
  'tumor_total_panel',
);
const RAW_T5 = path.join(PANEL_BASE, 'raw', 'Tube_005.fcs');
const UNM_T5 = path.join(PANEL_BASE, 'unmixed', 'Tube_005.fcs');
const RAW_REF_DIR = path.join(PANEL_BASE, 'raw', 'Reference Group');

function loadFcs(fp) {
  const buf = fs.readFileSync(fp);
  return parseFcs(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength), path.basename(fp));
}

function subsetByIndices(ds, indices) {
  const n = indices.length;
  const cols = ds.columns.map((col) => {
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) out[i] = col[indices[i]];
    return out;
  });
  return {
    ...ds,
    eventCount: n,
    columns: cols,
  };
}

function saveMatrixFloat32(ds, colNames, outPath) {
  const n = ds.eventCount;
  const k = colNames.length;
  const idxMap = new Map(ds.channels.map((c, i) => [c.name, i]));
  const flat = new Float32Array(n * k);
  for (let c = 0; c < k; c++) {
    const ci = idxMap.get(colNames[c]);
    if (ci === undefined) throw new Error(`Missing column ${colNames[c]}`);
    const col = ds.columns[ci];
    for (let e = 0; e < n; e++) {
      flat[e * k + c] = col[e];
    }
  }
  fs.writeFileSync(outPath, Buffer.from(flat.buffer, flat.byteOffset, flat.byteLength));
}

function main() {
  console.log('[FlowCyto Test D] Loading Tube_005 raw & unmixed headers/data...');
  const tLoad0 = performance.now();
  const rawT5 = loadFcs(RAW_T5);
  const unmT5 = loadFcs(UNM_T5);
  const loadMs = performance.now() - tLoad0;
  console.log(
    `[FlowCyto Test D] Loaded raw (${rawT5.eventCount}x${rawT5.channels.length}) and unmixed (${unmT5.eventCount}x${unmT5.channels.length}) in ${loadMs.toFixed(0)} ms`,
  );

  // Identify 64 fluorescence detectors in raw Tube_005
  const nonFluor = new Set(['Time', 'SSC-H', 'SSC-A', 'FSC-H', 'FSC-A', 'SSC-B-H', 'SSC-B-A']);
  const detectors = rawT5.channels.map((c) => c.name).filter((n) => !nonFluor.has(n));
  console.log(`[FlowCyto Test D] Detected ${detectors.length} fluorescence detectors`);

  // Identify 41 fluorophores in exact vendor-unmixed order (excluding AF-A)
  const vendorFluors = unmT5.channels
    .filter((c) => !nonFluor.has(c.name) && c.name !== 'AF-A')
    .map((c) => ({ channel: c.name, fluor: c.name.replace(/-A$/, ''), stain: c.stain }));

  // Load 41 single-stain reference controls + Unstained (Cells).fcs
  console.log(`[FlowCyto Test D] Loading ${vendorFluors.length} reference bead controls + Unstained (Cells).fcs...`);
  const singleStains = {};
  for (const vf of vendorFluors) {
    const fp = path.join(RAW_REF_DIR, `${vf.fluor} (Beads).fcs`);
    if (!fs.existsSync(fp)) throw new Error(`Missing reference bead file: ${fp}`);
    singleStains[vf.channel] = loadFcs(fp);
  }
  const unstainedCells = loadFcs(path.join(RAW_REF_DIR, 'Unstained (Cells).fcs'));

  // Extract 64x42 (+AF) and 64x41 (noAF) spectral signature models
  const tSig0 = performance.now();
  const modelWithAf = extractSpectralSignatures({
    unstained: unstainedCells,
    singleStains,
    detectors,
    includeAutofluorescence: true,
    id: 'aurora_5l_42_with_af',
    name: '5L Aurora 41-color + AF',
    method: 'ols',
  });
  const modelNoAf = extractSpectralSignatures({
    unstained: unstainedCells,
    singleStains,
    detectors,
    includeAutofluorescence: false,
    id: 'aurora_5l_41_no_af',
    name: '5L Aurora 41-color (no AF)',
    method: 'ols',
  });
  const sigMs = performance.now() - tSig0;
  console.log(
    `[FlowCyto Test D] Extracted signatures in ${sigMs.toFixed(0)} ms: +AF kappa=${modelWithAf.conditionNumber.toFixed(3)}, noAF kappa=${modelNoAf.conditionNumber.toFixed(3)}`,
  );

  // Stratified 100,000 events across full 2,965,560 events (deterministic evenly-spaced stride)
  const subN = 100000;
  const indices = new Int32Array(subN);
  for (let i = 0; i < subN; i++) {
    indices[i] = Math.floor((i * rawT5.eventCount) / subN);
  }
  fs.writeFileSync(
    path.join(WORK_DIR, 'subset_indices_100k.i32'),
    Buffer.from(indices.buffer, indices.byteOffset, indices.byteLength),
  );

  const rawSub = subsetByIndices(rawT5, indices);
  // Save raw 100k x 64 detector matrix for exact SciPy parity
  saveMatrixFloat32(rawSub, detectors, path.join(WORK_DIR, 'raw_sub_100k_64det.f32'));

  // Save signature matrices for SciPy
  fs.writeFileSync(
    path.join(WORK_DIR, 'signatures_models.json'),
    JSON.stringify(
      {
        detectors,
        vendorFluors,
        modelWithAf: {
          endmembers: modelWithAf.endmembers,
          conditionNumber: modelWithAf.conditionNumber,
          signatures: modelWithAf.signatures,
        },
        modelNoAf: {
          endmembers: modelNoAf.endmembers,
          conditionNumber: modelNoAf.conditionNumber,
          signatures: modelNoAf.signatures,
        },
      },
      null,
      2,
    ),
  );

  // Run fixed-signature solver suite on 100k stratified events
  const explicitNoiseVar = new Array(detectors.length).fill(1000.0);
  const explicitGains = new Array(detectors.length).fill(1.0);

  const runs100k = [
    { key: 'ols_af', model: { ...modelWithAf, method: 'ols' }, method: 'ols', opts: undefined },
    { key: 'wls_default_af', model: { ...modelWithAf, method: 'wls' }, method: 'wls', opts: undefined },
    {
      key: 'wls_explicit_af',
      model: { ...modelWithAf, method: 'wls' },
      method: 'wls',
      opts: { detectorNoiseVariance: explicitNoiseVar, detectorGains: explicitGains },
    },
    { key: 'nnls_af', model: { ...modelWithAf, method: 'nnls' }, method: 'nnls', opts: undefined },
    { key: 'ols_noaf', model: { ...modelNoAf, method: 'ols' }, method: 'ols', opts: undefined },
    { key: 'wls_default_noaf', model: { ...modelNoAf, method: 'wls' }, method: 'wls', opts: undefined },
    { key: 'nnls_noaf', model: { ...modelNoAf, method: 'nnls' }, method: 'nnls', opts: undefined },
  ];

  const subTimings = {};
  for (const r of runs100k) {
    console.log(`[FlowCyto Test D] Running 100k unmix: ${r.key}...`);
    const t0 = performance.now();
    const res = unmixSpectral(rawSub, r.model, r.method, r.opts);
    const dtMs = performance.now() - t0;
    const rssMb = process.memoryUsage().rss / (1024 * 1024);
    const outBin = path.join(WORK_DIR, `fc_100k_${r.key}.f32`);
    saveMatrixFloat32(res.dataset, r.model.endmembers, outBin);
    // Also save rmsResiduals for 100k
    fs.writeFileSync(
      path.join(WORK_DIR, `fc_100k_${r.key}_rms.f32`),
      Buffer.from(
        res.rmsResiduals.buffer,
        res.rmsResiduals.byteOffset,
        res.rmsResiduals.byteLength,
      ),
    );
    subTimings[r.key] = {
      method: res.method,
      includeAutofluorescence: r.model.includeAutofluorescence,
      nEvents: rawSub.eventCount,
      nDetectors: detectors.length,
      nEndmembers: r.model.endmembers.length,
      runtimeMs: Number(dtMs.toFixed(2)),
      eventsPerSec: Number(((rawSub.eventCount / dtMs) * 1000).toFixed(1)),
      rssMb: Number(rssMb.toFixed(1)),
      meanRmsResidual: res.meanRmsResidual,
      conditionNumber: res.conditionNumber,
      unobservableEventCount: res.unobservableEventCount,
      warnings: res.warnings,
      outputFile: outBin,
    };
    console.log(
      `  -> ${r.key}: ${dtMs.toFixed(0)} ms (${subTimings[r.key].eventsPerSec} ev/s), meanRMS=${res.meanRmsResidual.toFixed(3)}, RSS=${rssMb.toFixed(0)} MB`,
    );
  }

  // Full 2,965,560-event timing & throughput benchmark (OLS +AF and WLS +AF)
  console.log('[FlowCyto Test D] Running FULL 2.97M-event benchmark: OLS (+AF)...');
  const fullBench = {};
  for (const m of ['ols']) {
    const t0 = performance.now();
    const res = unmixSpectral(rawT5, { ...modelWithAf, method: m }, m);
    const dtMs = performance.now() - t0;
    const rssMb = process.memoryUsage().rss / (1024 * 1024);
    fullBench[`full_2965k_${m}_af`] = {
      method: m,
      nEvents: rawT5.eventCount,
      runtimeMs: Number(dtMs.toFixed(2)),
      runtimeSec: Number((dtMs / 1000).toFixed(3)),
      eventsPerSec: Number(((rawT5.eventCount / dtMs) * 1000).toFixed(1)),
      rssMb: Number(rssMb.toFixed(1)),
      meanRmsResidual: res.meanRmsResidual,
      unobservableEventCount: res.unobservableEventCount,
      warnings: res.warnings,
    };
    console.log(
      `  -> FULL ${m.toUpperCase()} (2.97M): ${(dtMs / 1000).toFixed(2)}s (${fullBench[`full_2965k_${m}_af`].eventsPerSec} ev/s), RSS=${rssMb.toFixed(0)} MB`,
    );
  }
  // Check WLS 100k runtime; run full 2.97M WLS if projected <= 180s, else run 500k WLS + exact throughput
  const wls100kMs = subTimings.wls_default_af.runtimeMs;
  const wlsProjected297MSec = (wls100kMs / 1000.0) * (rawT5.eventCount / 100000.0);
  if (wlsProjected297MSec <= 240) {
    console.log(`[FlowCyto Test D] Running FULL 2.97M-event WLS (+AF) (projected ${wlsProjected297MSec.toFixed(0)}s)...`);
    const t0 = performance.now();
    const res = unmixSpectral(rawT5, { ...modelWithAf, method: 'wls' }, 'wls');
    const dtMs = performance.now() - t0;
    const rssMb = process.memoryUsage().rss / (1024 * 1024);
    fullBench.full_2965k_wls_af = {
      method: 'wls',
      nEvents: rawT5.eventCount,
      runtimeMs: Number(dtMs.toFixed(2)),
      runtimeSec: Number((dtMs / 1000).toFixed(3)),
      eventsPerSec: Number(((rawT5.eventCount / dtMs) * 1000).toFixed(1)),
      rssMb: Number(rssMb.toFixed(1)),
      meanRmsResidual: res.meanRmsResidual,
      unobservableEventCount: res.unobservableEventCount,
      warnings: res.warnings,
    };
    console.log(
      `  -> FULL WLS (2.97M): ${(dtMs / 1000).toFixed(2)}s (${fullBench.full_2965k_wls_af.eventsPerSec} ev/s), RSS=${rssMb.toFixed(0)} MB`,
    );
  } else {
    console.log(`[FlowCyto Test D] WLS 2.97M projected ${wlsProjected297MSec.toFixed(0)}s (>240s); recording 100k measured throughput + projection.`);
    fullBench.full_2965k_wls_af_projected = {
      method: 'wls',
      measuredOnNEvents: rawSub.eventCount,
      measuredRuntimeSec: Number((wls100kMs / 1000).toFixed(3)),
      eventsPerSec: subTimings.wls_default_af.eventsPerSec,
      projected2965kSec: Number(wlsProjected297MSec.toFixed(1)),
      note: 'Full 2.97M WLS skipped due to per-event 64x42 Householder QR wall time in single-threaded JS; exact throughput measured on 100k real events.',
    };
  }

  // ---------------------------------------------------------------------------
  // Edge-case & >52-detector cache-key path tests (compensation.ts:2640 & 3093)
  // ---------------------------------------------------------------------------
  console.log('[FlowCyto Test D] Testing >52-detector cache-key path (64 det) & meanRmsResidual=0 edge case...');
  const edgeN = 500;
  const edgeIdx = new Int32Array(edgeN);
  for (let i = 0; i < edgeN; i++) edgeIdx[i] = i * 100;
  const edgeDs1 = subsetByIndices(rawT5, edgeIdx);

  // Clone detector columns so we can inject controlled NaN dropouts at detectors > 52 (indices 52..63)
  const detIdxInDs = detectors.map((d) => edgeDs1.channels.findIndex((c) => c.name === d));
  const cloneCols = edgeDs1.columns.map((c) => new Float32Array(c));

  // Pattern A (events 0..199): drop detector 53 (R-side / B14/YG) -> 63 finite dets (>= 42)
  // Pattern B (events 200..399): drop detector 60 -> 63 finite dets
  // Pattern C (events 400..449): drop detectors 53 AND 60 -> 62 finite dets
  // Pattern D (events 450..499): drop detectors 53, 55, 58, 63 -> 60 finite dets
  // Note: ALL 500 events have finiteD < 64 and >= 42 -> hits getReducedPlan (>52 string key) on EVERY event
  //       AND sets rmsResiduals[e] = NaN on EVERY event -> validRmsCount = 0 -> meanRmsResidual === 0!
  for (let e = 0; e < 200; e++) {
    cloneCols[detIdxInDs[53]][e] = Number.NaN;
  }
  for (let e = 200; e < 400; e++) {
    cloneCols[detIdxInDs[60]][e] = Number.NaN;
  }
  for (let e = 400; e < 450; e++) {
    cloneCols[detIdxInDs[53]][e] = Number.NaN;
    cloneCols[detIdxInDs[60]][e] = Number.NaN;
  }
  for (let e = 450; e < 500; e++) {
    cloneCols[detIdxInDs[53]][e] = Number.NaN;
    cloneCols[detIdxInDs[55]][e] = Number.NaN;
    cloneCols[detIdxInDs[58]][e] = Number.NaN;
    cloneCols[detIdxInDs[63]][e] = Number.NaN;
  }
  const edgeDropoutDs = { ...edgeDs1, columns: cloneCols };
  saveMatrixFloat32(edgeDropoutDs, detectors, path.join(WORK_DIR, 'edge_dropout_500_64det.f32'));

  const edgeOls1 = unmixSpectral(edgeDropoutDs, { ...modelWithAf, method: 'ols' }, 'ols');
  const edgeOls2 = unmixSpectral(edgeDropoutDs, { ...modelWithAf, method: 'ols' }, 'ols');
  const edgeWls = unmixSpectral(
    edgeDropoutDs,
    { ...modelWithAf, method: 'wls' },
    'wls',
    { detectorNoiseVariance: explicitNoiseVar, detectorGains: explicitGains },
  );
  const edgeNnls = unmixSpectral(edgeDropoutDs, { ...modelWithAf, method: 'nnls' }, 'nnls');

  saveMatrixFloat32(edgeOls1.dataset, modelWithAf.endmembers, path.join(WORK_DIR, 'fc_edge_dropout_ols.f32'));
  saveMatrixFloat32(edgeNnls.dataset, modelWithAf.endmembers, path.join(WORK_DIR, 'fc_edge_dropout_nnls.f32'));

  // Determinism check on >52-detector cache path
  let maxRepeatDiff = 0;
  for (let c = 0; c < edgeOls1.dataset.columns.length; c++) {
    const a = edgeOls1.dataset.columns[c];
    const b = edgeOls2.dataset.columns[c];
    for (let i = 0; i < a.length; i++) {
      const d = Math.abs(a[i] - b[i]);
      if (d > maxRepeatDiff) maxRepeatDiff = d;
    }
  }
  const nanRmsCountOls = Array.from(edgeOls1.rmsResiduals).filter((v) => Number.isNaN(v)).length;
  const nanRmsCountWls = Array.from(edgeWls.rmsResiduals).filter((v) => Number.isNaN(v)).length;
  const nanRmsCountNnls = Array.from(edgeNnls.rmsResiduals).filter((v) => Number.isNaN(v)).length;

  // Also test ALL-unobservable events (finiteD < F, e.g. 30 NaN detectors -> 34 finite < 42)
  const unobsCols = edgeDs1.columns.map((c) => new Float32Array(c.subarray(0, 50)));
  for (let e = 0; e < 50; e++) {
    for (let d = 0; d < 30; d++) unobsCols[detIdxInDs[d]][e] = Number.NaN;
  }
  const unobsDs = { ...edgeDs1, eventCount: 50, columns: unobsCols };
  const unobsOls = unmixSpectral(unobsDs, { ...modelWithAf, method: 'ols' }, 'ols');

  const edgeTests = {
    gt52_detector_dropout_test: {
      nEvents: edgeN,
      nDetectors: detectors.length,
      dropoutPatterns: [
        'events 0..199: drop det 53 (63/64 finite)',
        'events 200..399: drop det 60 (63/64 finite)',
        'events 400..449: drop dets 53,60 (62/64 finite)',
        'events 450..499: drop dets 53,55,58,63 (60/64 finite)',
      ],
      deterministicRepeatMaxAbsDiff: maxRepeatDiff,
      ols: {
        unobservableEventCount: edgeOls1.unobservableEventCount,
        nanRmsResidualsCount: nanRmsCountOls,
        meanRmsResidualReturned: edgeOls1.meanRmsResidual,
        bug_zero_rms_when_all_nan: nanRmsCountOls === edgeN && edgeOls1.meanRmsResidual === 0,
      },
      wls: {
        unobservableEventCount: edgeWls.unobservableEventCount,
        nanRmsResidualsCount: nanRmsCountWls,
        meanRmsResidualReturned: edgeWls.meanRmsResidual,
        bug_zero_rms_when_all_nan: nanRmsCountWls === edgeN && edgeWls.meanRmsResidual === 0,
      },
      nnls: {
        unobservableEventCount: edgeNnls.unobservableEventCount,
        nanRmsResidualsCount: nanRmsCountNnls,
        meanRmsResidualReturned: edgeNnls.meanRmsResidual,
        bug_zero_rms_when_all_nan: nanRmsCountNnls === edgeN && edgeNnls.meanRmsResidual === 0,
      },
    },
    all_unobservable_events_test: {
      nEvents: 50,
      unobservableEventCount: unobsOls.unobservableEventCount,
      meanRmsResidualReturned: unobsOls.meanRmsResidual,
      bug_zero_rms_when_all_unobservable:
        unobsOls.unobservableEventCount === 50 && unobsOls.meanRmsResidual === 0,
    },
  };

  // ---------------------------------------------------------------------------
  // 2nd & 3rd raw/unmixed pairs from the 43 pairs in tumor_total_panel.zip
  // ---------------------------------------------------------------------------
  console.log('[FlowCyto Test D] Unmixing 2nd & 3rd pairs from tumor_total_panel.zip...');
  const extraPairs = [
    { key: 'unstained_cells', rel: path.join('Reference Group', 'Unstained (Cells).fcs') },
    { key: 'pe_efluor610_beads', rel: path.join('Reference Group', 'PE-eFluor 610 (Beads).fcs') },
    { key: 'buv395_beads', rel: path.join('Reference Group', 'BUV395 (Beads).fcs') },
  ];
  const extraPairMeta = {};
  for (const ep of extraPairs) {
    const rawEp = loadFcs(path.join(PANEL_BASE, 'raw', ep.rel));
    const resOls = unmixSpectral(rawEp, { ...modelWithAf, method: 'ols' }, 'ols');
    const resWls = unmixSpectral(rawEp, { ...modelWithAf, method: 'wls' }, 'wls');
    const olsPath = path.join(WORK_DIR, `fc_pair_${ep.key}_ols_af.f32`);
    const wlsPath = path.join(WORK_DIR, `fc_pair_${ep.key}_wls_af.f32`);
    saveMatrixFloat32(resOls.dataset, modelWithAf.endmembers, olsPath);
    saveMatrixFloat32(resWls.dataset, modelWithAf.endmembers, wlsPath);
    extraPairMeta[ep.key] = {
      relPath: ep.rel,
      nEvents: rawEp.eventCount,
      olsMeanRms: resOls.meanRmsResidual,
      wlsMeanRms: resWls.meanRmsResidual,
      olsFile: olsPath,
      wlsFile: wlsPath,
    };
  }

  const outPayload = {
    engine: 'FlowCyto',
    commit: '61d4305fc29cfa6795c941803c913831db8a0feb',
    dataset: 'Zenodo 23235346 (tumor_total_panel.zip)',
    nEventsTotal: rawT5.eventCount,
    nDetectors: detectors.length,
    nFluorophores: vendorFluors.length,
    conditionNumber_flowcyto_with_af: modelWithAf.conditionNumber,
    conditionNumber_flowcyto_no_af: modelNoAf.conditionNumber,
    signatureExtractionMs: Number(sigMs.toFixed(2)),
    subset100k_runs: subTimings,
    full_2965k_runs: fullBench,
    edge_case_tests: edgeTests,
    extra_pairs: extraPairMeta,
  };

  const outPath = path.join(WORK_DIR, 'test_d_flowcyto.json');
  fs.writeFileSync(outPath, JSON.stringify(outPayload, null, 2) + '\n');
  console.log(`[FlowCyto Test D] Wrote ${outPath}`);
}

main();
