#!/usr/bin/env node
/**
 * Reproducible FlowCyto numerical & codec validation benchmark.
 * Run: node scripts/run-validation-benchmark.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  generatePbmcStarterBundle,
  generateSpectralAuroraBundle,
} from '@flowcyto/cyto-data';
import {
  LogicleScale,
  applyCompensation,
  buildCompensationMatrix,
  evaluateGateDag,
  extractSpectralSignatures,
  parseFcs,
  parseGatingMl,
  parseWsp,
  proposeGatingStrategy,
  unmixSpectral,
  verifyGatingReproducibility,
  writeGatingMl,
  writeWsp,
} from '@flowcyto/cyto-core';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// 1. Parks/Moore Logicle forward -> inverse roundtrip precision across negative, zero, and positive decades
const logicleScale = new LogicleScale({ type: 'logicle', T: 262144, W: 0.5, M: 4.5, A: 0 });
const logiclePoints = [];
const nLogicle = 400;
for (let i = 0; i < nLogicle; i++) {
  const frac = i / (nLogicle - 1);
  // Span -1000 to +262144 smoothly (linear near 0, log-spaced across positive decades)
  const raw =
    frac < 0.2
      ? -1000 + (frac / 0.2) * 1000
      : Math.pow(10, ((frac - 0.2) / 0.8) * Math.log10(262144)) - 1;
  const display = logicleScale.scale(raw);
  const inv = logicleScale.inverse(display);
  const absErr = Math.abs(inv - raw);
  const relErr = absErr / Math.max(1, Math.abs(raw));
  logiclePoints.push({ raw, display, absErr, relErr });
}
const maxLogicleAbsErr = Math.max(...logiclePoints.map((p) => p.absErr));
const maxLogicleRelErr = Math.max(...logiclePoints.map((p) => p.relErr));
const medianLogicleRelErr = [...logiclePoints.map((p) => p.relErr)].sort((a, b) => a - b)[
  Math.floor(logiclePoints.length / 2)
];

// 2. FlowJo .wsp, Gating-ML 2.0, .flowcyto.json, and 5-repeat gating parity across all 6 gate primitives
const pbmcBundle = generatePbmcStarterBundle(12000);
const rawBytes = pbmcBundle.files['PBMC_Healthy_Donor1.fcs'];
const rawDs = parseFcs(rawBytes);
const comp = buildCompensationMatrix(rawDs.spillover, 'comp_pbmc', 'PBMC Comp');
const compDs = applyCompensation(rawDs, comp);
const proposed = proposeGatingStrategy(compDs).map((p) => p.gate);

const allSixGates = [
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

const transforms = {
  'FITC-A': { type: 'logicle', T: 262144, W: 0.5, M: 4.5, A: 0 },
  'PE-A': { type: 'logicle', T: 262144, W: 0.5, M: 4.5, A: 0 },
  'APC-A': { type: 'logicle', T: 262144, W: 0.5, M: 4.5, A: 0 },
};

const origEval = evaluateGateDag(compDs, allSixGates, { transforms });

const wspXml = writeWsp({
  samples: [
    {
      sampleId: '1',
      name: compDs.sampleName,
      gates: allSixGates,
      spillover: rawDs.spillover,
      transforms,
    },
  ],
});
const wspParsed = parseWsp(wspXml);
const wspEval = evaluateGateDag(compDs, wspParsed.gates, { transforms: wspParsed.transforms });

const gmlXml = writeGatingMl(allSixGates, transforms);
const gmlParsed = parseGatingMl(gmlXml);
const gmlEval = evaluateGateDag(compDs, gmlParsed.gates, { transforms: gmlParsed.transforms });

const verifyRes = verifyGatingReproducibility({
  dataset: compDs,
  rawDataset: rawDs,
  gates: allSixGates,
  compensation: comp,
  transforms,
  fileBytes: rawBytes,
  repeats: 5,
});

const gateParity = allSixGates.map((g) => {
  const orig = origEval.counts.get(g.id) ?? 0;
  const wsp = wspEval.counts.get(g.id) ?? 0;
  const gml = gmlEval.counts.get(g.id) ?? 0;
  return {
    id: g.id,
    name: g.name,
    type: g.type,
    orig,
    wsp,
    gml,
    wspDrift: Math.abs(wsp - orig),
    gmlDrift: Math.abs(gml - orig),
  };
});

// 3. Full-Spectrum Unmixing (16-detector synthetic Cytek Aurora): OLS vs WLS vs NNLS, with & without AF
const spectralBundle = generateSpectralAuroraBundle(6000);
const gt = spectralBundle.groundTruth.spectralSignatures;
const sampleSpectral = parseFcs(spectralBundle.files['Spectral_Aurora_PBMC.fcs']);
const unstained = parseFcs(spectralBundle.files['Spectral_Unstained.fcs']);
const singleStains = {
  BV421: parseFcs(spectralBundle.files['Spectral_Ref_BV421.fcs']),
  FITC: parseFcs(spectralBundle.files['Spectral_Ref_FITC.fcs']),
  PE: parseFcs(spectralBundle.files['Spectral_Ref_PE.fcs']),
  APC: parseFcs(spectralBundle.files['Spectral_Ref_APC.fcs']),
};

const spectralSummary = [];
for (const includeAutofluorescence of [false, true]) {
  const model = extractSpectralSignatures({
    unstained,
    singleStains,
    detectors: gt.detectors,
    includeAutofluorescence,
  });
  for (const solver of ['ols', 'wls', 'nnls']) {
    const unmixed = unmixSpectral(sampleSpectral, model, solver);
    const residuals = unmixed.rmsResiduals ?? unmixed.residuals;
    const meanRms =
      residuals && residuals.length
        ? residuals.reduce((acc, v) => acc + v, 0) / residuals.length
        : 0;
    const sorted = residuals ? Array.from(residuals).sort((a, b) => a - b) : [0];
    const medianRms = sorted[Math.floor(sorted.length / 2)];
    spectralSummary.push({
      solver: solver.toUpperCase(),
      af: includeAutofluorescence,
      label: `${solver.toUpperCase()}${includeAutofluorescence ? ' + AF' : ''}`,
      detectors: model.detectors.length,
      endmembers: model.endmembers.length,
      meanRms,
      medianRms,
    });
  }
}

const results = {
  generatedAt: new Date().toISOString(),
  eventCount: compDs.eventCount,
  logicle: {
    nPoints: nLogicle,
    maxAbsErr: maxLogicleAbsErr,
    maxRelErr: maxLogicleRelErr,
    medianRelErr: medianLogicleRelErr,
    samplePoints: logiclePoints.filter((_, i) => i % 4 === 0),
  },
  gateParity,
  verify: {
    passed: verifyRes.passed,
    fileSha256: verifyRes.fileSha256.slice(0, 16),
    datasetSha256: verifyRes.datasetSha256.slice(0, 16),
    recipeSha256: verifyRes.recipeSha256.slice(0, 16),
    repeatMaxDrift: verifyRes.checks.deterministicRepeat.maxEventDrift,
    jsonMaxDrift: verifyRes.checks.workspaceJsonRoundtrip.maxEventDrift,
    gatingMlMaxDrift: verifyRes.checks.gatingMlRoundtrip.maxEventDrift,
    wspMaxDrift: Math.max(...gateParity.map((g) => g.wspDrift)),
  },
  spectral: spectralSummary,
};

const outPath = path.join(__dirname, 'validation-results.json');
fs.writeFileSync(outPath, JSON.stringify(results, null, 2));
console.log(
  JSON.stringify(
    {
      eventCount: results.eventCount,
      logicle: {
        maxAbsErr: results.logicle.maxAbsErr,
        maxRelErr: results.logicle.maxRelErr,
      },
      verify: results.verify,
      gateCount: results.gateParity.length,
      spectral: results.spectral,
    },
    null,
    2,
  ),
);
