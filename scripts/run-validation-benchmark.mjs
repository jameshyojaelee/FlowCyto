#!/usr/bin/env node
/**
 * Comprehensive, large-scale FlowCyto validation & reproducibility benchmark.
 * Tests >1.5M total events across Conventional, Full-Spectrum (+AF), CyTOF, and PeacoQC.
 * Run: node scripts/run-validation-benchmark.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import {
  PBMC_COMP_CHANNELS,
  PBMC_GROUND_TRUTH_SPILLOVER,
  generateCytofFixture,
  generatePbmcStarterBundle,
  generateSpectralAuroraBundle,
} from '@flowcyto/cyto-data';
import {
  LogicleScale,
  applyCompensation,
  buildCompensationMatrix,
  computeSpilloverFromControls,
  evaluateGateDag,
  extractSpectralSignatures,
  parseFcs,
  parseGatingMl,
  parseWsp,
  proposeGatingStrategy,
  runTimeSeriesQc,
  unmixSpectral,
  verifyGatingReproducibility,
  writeGatingMl,
  writeWsp,
} from '@flowcyto/cyto-core';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function buildSixPrimitiveGates(compDs) {
  const proposed = proposeGatingStrategy(compDs).map((p) => p.gate);
  return [
    ...proposed,
    {
      id: 'val_rect',
      name: 'Scatter Box (Rect)',
      parentId: null,
      type: 'rectangle',
      xChannel: 'FSC-A',
      yChannel: 'SSC-A',
      xMin: 55000,
      xMax: 175000,
      yMin: 15000,
      yMax: 115000,
      coordinateSpace: 'raw',
    },
    {
      id: 'val_ellipse',
      name: 'Lymphocytes (Ellipse)',
      parentId: null,
      type: 'ellipse',
      xChannel: 'FSC-A',
      yChannel: 'SSC-A',
      cx: 100000,
      cy: 60000,
      rx: 45000,
      ry: 35000,
      angleRad: 0.25,
      coordinateSpace: 'raw',
    },
    {
      id: 'val_range',
      name: 'CD3 High (Range)',
      parentId: proposed[0].id,
      type: 'range',
      xChannel: 'FITC-A',
      min: 4000,
      max: 220000,
      coordinateSpace: 'raw',
    },
    {
      id: 'val_quad',
      name: 'CD4+CD8- (Quad Q2)',
      parentId: proposed[0].id,
      type: 'quadrant',
      xChannel: 'PE-A',
      yChannel: 'APC-A',
      cx: 3500,
      cy: 3500,
      region: 'Q2',
      coordinateSpace: 'raw',
    },
    {
      id: 'val_bool',
      name: 'Cells AND Ellipse (Bool)',
      parentId: null,
      type: 'boolean',
      op: 'AND',
      refs: [proposed[0].id, 'val_ellipse'],
    },
  ];
}

const stdTransforms = {
  'FITC-A': { type: 'logicle', T: 262144, W: 0.5, M: 4.5, A: 0 },
  'PE-A': { type: 'logicle', T: 262144, W: 0.5, M: 4.5, A: 0 },
  'APC-A': { type: 'logicle', T: 262144, W: 0.5, M: 4.5, A: 0 },
};

// ---------------------------------------------------------------------------
// 1. Large-Scale Cohort FlowJo .wsp & Gating-ML 2.0 Parity (500,000 events)
//    10 tubes × 50,000 events across healthy, stimulated, FMO & single-stain files
// ---------------------------------------------------------------------------
const cohortBundle = generatePbmcStarterBundle(50000);
const cohortNames = Object.keys(cohortBundle.files).slice(0, 10);
const primaryRaw = parseFcs(cohortBundle.files['PBMC_Healthy_Donor1.fcs']);
const primaryComp = buildCompensationMatrix(primaryRaw.spillover, 'comp_pbmc', 'PBMC Comp');
const primaryCompDs = applyCompensation(primaryRaw, primaryComp);
const cohortGates = buildSixPrimitiveGates(primaryCompDs);

const cohortGateParity = [];
let totalCohortEvents = 0;
let maxWspDrift = 0;
let maxGmlDrift = 0;
let maxRepeatDrift = 0;
let maxJsonDrift = 0;

for (const fileName of cohortNames) {
  const bytes = cohortBundle.files[fileName];
  const rawDs = parseFcs(bytes);
  totalCohortEvents += rawDs.eventCount;
  const ds = rawDs.spillover ? applyCompensation(rawDs, primaryComp) : rawDs;

  const origEval = evaluateGateDag(ds, cohortGates, { transforms: stdTransforms });

  const wspXml = writeWsp({
    samples: [
      {
        sampleId: fileName,
        name: ds.sampleName,
        gates: cohortGates,
        spillover: rawDs.spillover,
        transforms: stdTransforms,
      },
    ],
  });
  const wspParsed = parseWsp(wspXml);
  const wspEval = evaluateGateDag(ds, wspParsed.gates, { transforms: wspParsed.transforms });

  const gmlXml = writeGatingMl(cohortGates, stdTransforms);
  const gmlParsed = parseGatingMl(gmlXml);
  const gmlEval = evaluateGateDag(ds, gmlParsed.gates, { transforms: gmlParsed.transforms });

  for (const g of cohortGates) {
    const orig = origEval.counts.get(g.id) ?? 0;
    const wsp = wspEval.counts.get(g.id) ?? 0;
    const gml = gmlEval.counts.get(g.id) ?? 0;
    const wspDrift = Math.abs(wsp - orig);
    const gmlDrift = Math.abs(gml - orig);
    if (wspDrift > maxWspDrift) maxWspDrift = wspDrift;
    if (gmlDrift > maxGmlDrift) maxGmlDrift = gmlDrift;
    cohortGateParity.push({
      sample: fileName,
      id: g.id,
      type: g.type,
      orig,
      wsp,
      gml,
      wspDrift,
      gmlDrift,
    });
  }
}

// Full cryptographic verification on the 50,000-event primary donor (5 repeats)
const verify50k = verifyGatingReproducibility({
  dataset: primaryCompDs,
  rawDataset: primaryRaw,
  gates: cohortGates,
  compensation: primaryComp,
  transforms: stdTransforms,
  fileBytes: cohortBundle.files['PBMC_Healthy_Donor1.fcs'],
  repeats: 5,
});
maxRepeatDrift = verify50k.checks.deterministicRepeat.maxEventDrift;
maxJsonDrift = verify50k.checks.workspaceJsonRoundtrip.maxEventDrift;

// ---------------------------------------------------------------------------
// 2. 8x8 Compensation Spillover Matrix Recovery (50,000 events/control = 450k events)
// ---------------------------------------------------------------------------
const unstainedComp = parseFcs(cohortBundle.files['Unstained_Control.fcs']);
const compSingleStains = {};
let compControlEvents = unstainedComp.eventCount;
for (const ch of PBMC_COMP_CHANNELS) {
  const safe = ch.replace(/[^a-zA-Z0-9]/g, '');
  compSingleStains[ch] = parseFcs(cohortBundle.files[`Comp_${safe}.fcs`]);
  compControlEvents += compSingleStains[ch].eventCount;
}
const recoveredComp = computeSpilloverFromControls({
  unstained: unstainedComp,
  singleStains: compSingleStains,
  channels: PBMC_COMP_CHANNELS,
});

const spilloverPairs = [];
for (let r = 0; r < PBMC_COMP_CHANNELS.length; r++) {
  for (let c = 0; c < PBMC_COMP_CHANNELS.length; c++) {
    if (r === c) continue;
    const truth = PBMC_GROUND_TRUTH_SPILLOVER[r][c];
    const est = recoveredComp.spillover[r][c];
    spilloverPairs.push({
      primary: PBMC_COMP_CHANNELS[r],
      secondary: PBMC_COMP_CHANNELS[c],
      truth,
      estimated: est,
      absErr: Math.abs(est - truth),
    });
  }
}
const compMae = spilloverPairs.reduce((s, p) => s + p.absErr, 0) / spilloverPairs.length;
const compMaxErr = Math.max(...spilloverPairs.map((p) => p.absErr));
const meanT = spilloverPairs.reduce((s, p) => s + p.truth, 0) / spilloverPairs.length;
const meanE = spilloverPairs.reduce((s, p) => s + p.estimated, 0) / spilloverPairs.length;
const cov = spilloverPairs.reduce((s, p) => s + (p.truth - meanT) * (p.estimated - meanE), 0);
const varT = spilloverPairs.reduce((s, p) => s + (p.truth - meanT) ** 2, 0);
const varE = spilloverPairs.reduce((s, p) => s + (p.estimated - meanE) ** 2, 0);
const compR = cov / Math.sqrt(varT * varE);

// ---------------------------------------------------------------------------
// 3. Large-Scale Parks/Moore Logicle Precision (10,000 points, -10^3 to 2.6e5)
// ---------------------------------------------------------------------------
const logicleScale = new LogicleScale({ type: 'logicle', T: 262144, W: 0.5, M: 4.5, A: 0 });
const nLogicle = 10000;
let maxLogicleRelErr = 0;
let maxLogicleAbsErr = 0;
for (let i = 0; i < nLogicle; i++) {
  const frac = i / (nLogicle - 1);
  const raw =
    frac < 0.2
      ? -1000 + (frac / 0.2) * 1000
      : Math.pow(10, ((frac - 0.2) / 0.8) * Math.log10(262144)) - 1;
  const inv = logicleScale.inverse(logicleScale.scale(raw));
  const absErr = Math.abs(inv - raw);
  const relErr = absErr / Math.max(1, Math.abs(raw));
  if (absErr > maxLogicleAbsErr) maxLogicleAbsErr = absErr;
  if (relErr > maxLogicleRelErr) maxLogicleRelErr = relErr;
}

// ---------------------------------------------------------------------------
// 4. Full-Spectrum Unmixing (+ AF) at 50,000 events (16-detector Aurora)
// ---------------------------------------------------------------------------
const spectral50k = generateSpectralAuroraBundle(50000);
const gtSpec = spectral50k.groundTruth.spectralSignatures;
const sampleSpec50k = parseFcs(spectral50k.files['Spectral_Aurora_PBMC.fcs']);
const unstainedSpec50k = parseFcs(spectral50k.files['Spectral_Unstained.fcs']);
const specRefs50k = {
  BV421: parseFcs(spectral50k.files['Spectral_Ref_BV421.fcs']),
  FITC: parseFcs(spectral50k.files['Spectral_Ref_FITC.fcs']),
  PE: parseFcs(spectral50k.files['Spectral_Ref_PE.fcs']),
  APC: parseFcs(spectral50k.files['Spectral_Ref_APC.fcs']),
};
const spectralSummary = [];
for (const includeAutofluorescence of [false, true]) {
  const model = extractSpectralSignatures({
    unstained: unstainedSpec50k,
    singleStains: specRefs50k,
    detectors: gtSpec.detectors,
    includeAutofluorescence,
  });
  for (const solver of ['ols', 'wls', 'nnls']) {
    const unmixed = unmixSpectral(sampleSpec50k, model, solver);
    const res = unmixed.rmsResiduals ?? unmixed.residuals ?? [];
    const meanRms = res.length ? res.reduce((a, b) => a + b, 0) / res.length : 0;
    spectralSummary.push({
      solver: solver.toUpperCase(),
      af: includeAutofluorescence,
      meanRms,
    });
  }
}

// ---------------------------------------------------------------------------
// 5. Scaling & Throughput Benchmark (10k -> 50k -> 100k -> 250k -> 500k events/file)
// ---------------------------------------------------------------------------
// Single JIT warmup pass (excluded from timings)
{
  const warmPbmc = generatePbmcStarterBundle(5000);
  const wp = parseFcs(warmPbmc.files['PBMC_Healthy_Donor1.fcs']);
  const wc = applyCompensation(wp, buildCompensationMatrix(wp.spillover, 'w', 'w'));
  evaluateGateDag(wc, cohortGates, { transforms: stdTransforms });
  runTimeSeriesQc(wc);
  const warmSpec = generateSpectralAuroraBundle(5000);
  const ws = parseFcs(warmSpec.files['Spectral_Aurora_PBMC.fcs']);
  const wm = extractSpectralSignatures({
    unstained: unstainedSpec50k,
    singleStains: specRefs50k,
    detectors: gtSpec.detectors,
    includeAutofluorescence: true,
  });
  unmixSpectral(ws, wm, 'ols');
  const warmCy = generateCytofFixture(5000);
  const wcy = parseFcs(Object.values(warmCy.files)[0]);
  evaluateGateDag(wcy, proposeGatingStrategy(wcy).map((p) => p.gate));
}

const scalingSizes = [10000, 50000, 100000, 250000, 500000];
const scaling = [];
let scalingTotalEvents = 0;

// Pre-extract spectral model once for scaling timing
const specModelAf = extractSpectralSignatures({
  unstained: unstainedSpec50k,
  singleStains: specRefs50k,
  detectors: gtSpec.detectors,
  includeAutofluorescence: true,
});

for (const n of scalingSizes) {
  // Conventional: FCS parse + comp + 19-gate DAG + repeat drift check
  const pbmcN = generatePbmcStarterBundle(n);
  const fcsBytes = pbmcN.files['PBMC_Healthy_Donor1.fcs'];
  const t0 = performance.now();
  const parsed = parseFcs(fcsBytes);
  const cMat = buildCompensationMatrix(parsed.spillover, 'c', 'c');
  const comped = applyCompensation(parsed, cMat);
  const ev1 = evaluateGateDag(comped, cohortGates, { transforms: stdTransforms });
  const convMs = performance.now() - t0;
  const ev2 = evaluateGateDag(comped, cohortGates, { transforms: stdTransforms });
  let convDrift = 0;
  for (const g of cohortGates) {
    convDrift = Math.max(convDrift, Math.abs((ev1.counts.get(g.id) ?? 0) - (ev2.counts.get(g.id) ?? 0)));
  }

  // PeacoQC time-series QC
  const tQc0 = performance.now();
  const qcRes = runTimeSeriesQc(comped);
  const qcMs = performance.now() - tQc0;

  // Spectral OLS + AF unmixing
  const specN = generateSpectralAuroraBundle(n);
  const specDs = parseFcs(specN.files['Spectral_Aurora_PBMC.fcs']);
  const tSpec0 = performance.now();
  unmixSpectral(specDs, specModelAf, 'ols');
  const spectralMs = performance.now() - tSpec0;

  // CyTOF parse + Arcsinh gating
  const cytofN = generateCytofFixture(n);
  const cytofBytes = Object.values(cytofN.files)[0];
  const tCy0 = performance.now();
  const cyDs = parseFcs(cytofBytes);
  const cyGates = proposeGatingStrategy(cyDs).map((p) => p.gate);
  const cyEv1 = evaluateGateDag(cyDs, cyGates);
  const cytofMs = performance.now() - tCy0;
  const cyEv2 = evaluateGateDag(cyDs, cyGates);
  let cyDrift = 0;
  for (const g of cyGates) {
    cyDrift = Math.max(cyDrift, Math.abs((cyEv1.counts.get(g.id) ?? 0) - (cyEv2.counts.get(g.id) ?? 0)));
  }

  scalingTotalEvents += parsed.eventCount + specDs.eventCount + cyDs.eventCount;

  scaling.push({
    events: parsed.eventCount,
    convMs: Number(convMs.toFixed(1)),
    qcMs: Number(qcMs.toFixed(1)),
    spectralMs: Number(spectralMs.toFixed(1)),
    cytofMs: Number(cytofMs.toFixed(1)),
    convDrift,
    cyDrift,
    qcGoodFraction: Number(qcRes.goodEventFraction.toFixed(4)),
  });
}

const totalEventsValidated =
  totalCohortEvents + compControlEvents + sampleSpec50k.eventCount + scalingTotalEvents;

const results = {
  generatedAt: new Date().toISOString(),
  totalEventsValidated,
  cohort: {
    samples: cohortNames.length,
    eventsPerSample: 50000,
    totalEvents: totalCohortEvents,
    totalGateEvaluations: cohortGateParity.length,
    gatesPerSample: cohortGates.length,
    maxWspDrift,
    maxGmlDrift,
    maxRepeatDrift,
    maxJsonDrift,
    verifyPassed: verify50k.passed,
    recipeSha256: verify50k.recipeSha256.slice(0, 16),
    gateParity: cohortGateParity,
  },
  compensation: {
    channels: PBMC_COMP_CHANNELS.length,
    eventsPerControl: 50000,
    offDiagonalPairs: spilloverPairs.length,
    mae: compMae,
    maxErr: compMaxErr,
    pearsonR: compR,
    conditionNumber: recoveredComp.conditionNumber,
    pairs: spilloverPairs,
  },
  logicle: {
    nPoints: nLogicle,
    maxAbsErr: maxLogicleAbsErr,
    maxRelErr: maxLogicleRelErr,
  },
  spectral: {
    events: 50000,
    detectors: gtSpec.detectors.length,
    solvers: spectralSummary,
  },
  scaling,
};

const outPath = path.join(__dirname, 'benchmarks', 'validation-results.json');
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, JSON.stringify(results, null, 2));

console.log(
  JSON.stringify(
    {
      totalEventsValidated,
      cohort: { ...results.cohort, gateParity: `[${cohortGateParity.length} pairs]` },
      compensation: { ...results.compensation, pairs: `[${spilloverPairs.length} pairs]` },
      logicle: results.logicle,
      spectral: results.spectral,
      scaling: results.scaling,
    },
    null,
    2,
  ),
);
