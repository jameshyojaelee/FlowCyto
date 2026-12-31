#!/usr/bin/env node
/**
 * FlowCyto Paper Phase 1B — Test C (FlowCyto Engine + Reproducibility Contract P0 Proofs)
 *
 * Runs FlowCyto@61d4305fc29cfa6795c941803c913831db8a0feb (read-only) on:
 *   1. whitews/FlowKit 8_color_ICS.wsp (3 LSR II FCS 3.1 files = 859,431 events)
 *   2. whitews/FlowKit 8_color_ICS_with_ellipse.wsp (same 3 files, ellipse gate)
 *   3. Bioconductor flowWorkspaceData CytoTrol manual.xml (FlowJo v9.5.2, 2 FCS files)
 *   4. Zenodo 19221995 20250815.wsp & 20250307.wsp (FlowJo v10.10.0 on FCS 3.2)
 *
 * Also executes all 3 Reproducibility Contract P0 proofs:
 *   - Proof 1: sampleGates override bug in CLI `flowcyto verify` and MCP `verify_reproducibility`
 *   - Proof 2: computeRecipeFingerprint invariance to rootMask / --exclude-qc
 *   - Proof 3: verifyGatingReproducibility raw-bytes non-replay proof
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import {
  applyCompensation,
  buildCompensationMatrix,
  computeRecipeFingerprint,
  evaluateGateDag,
  migrateWorkspace,
  parseFcs,
  parseWsp,
  runTimeSeriesQc,
  serializeWorkspaceJson,
  verifyGatingReproducibility,
} from '../../packages/cyto-core/dist/index.js';
import { FlowCytoMcpEngine } from '../../packages/mcp-server/dist/server.js';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DATA_ROOT = process.env.FLOWCYTO_PAPER_DATA || path.join(os.tmpdir(), 'flowcyto-paper-data');
const NODE_BIN = process.env.NODE_BIN || process.execPath;
const CLI_JS = path.resolve(SCRIPT_DIR, '../../packages/cli/dist/index.js');
const WORK_DIR = path.join(DATA_ROOT, 'phase1', 'work_cd');
const MASK_DIR = path.join(WORK_DIR, 'masks_fc');
fs.mkdirSync(MASK_DIR, { recursive: true });

const FLOWKIT_8_DIR = path.join(
  DATA_ROOT,
  'raw',
  'track3_wsp',
  'flowkit',
  'extracted',
  'FlowKit-f2159043b6a56e527d4baacf97490caf8354618e',
  'data',
  '8_color_data_set',
);
const CYTOTROL_DIR = path.join(
  DATA_ROOT,
  'envs',
  'r-ref',
  'lib',
  'R',
  'library',
  'flowWorkspaceData',
  'extdata',
);
const ZENODO_19221995_DIR = path.join(DATA_ROOT, 'raw', 'track1_fcs', 'zenodo_19221995', 'files');

function sanitizeId(s) {
  return String(s).replace(/[^A-Za-z0-9._-]+/g, '_');
}

function medianOfMasked(col, mask) {
  let cnt = 0;
  for (let i = 0; i < mask.length; i++) {
    if (mask[i] && Number.isFinite(col[i])) cnt++;
  }
  if (cnt === 0) return null;
  const vals = new Float32Array(cnt);
  let k = 0;
  for (let i = 0; i < mask.length; i++) {
    if (mask[i]) {
      const v = col[i];
      if (Number.isFinite(v)) vals[k++] = v;
    }
  }
  vals.sort();
  const mid = cnt >> 1;
  return cnt % 2 === 1 ? vals[mid] : 0.5 * (vals[mid - 1] + vals[mid]);
}

function buildGatePathMap(gates) {
  const byId = new Map(gates.map((g) => [g.id, g]));
  const pathMap = new Map();
  function getPath(id) {
    if (pathMap.has(id)) return pathMap.get(id);
    const g = byId.get(id);
    if (!g) return '';
    const p = g.parentId && byId.has(g.parentId) ? `${getPath(g.parentId)}/${g.name}` : `/${g.name}`;
    pathMap.set(id, p);
    return p;
  }
  for (const g of gates) getPath(g.id);
  return pathMap;
}

function selectCompForSample(ws, sampleEntry, rawDs) {
  if (sampleEntry?.compensationId) {
    const found = ws.compensationMatrices.find((m) => m.id === sampleEntry.compensationId);
    if (found) return found;
  }
  // Match by channel overlap
  const dsChs = new Set(rawDs.channels.map((c) => c.name));
  for (const m of ws.compensationMatrices) {
    const overlap = m.channels.filter((c) => dsChs.has(c)).length;
    if (overlap >= Math.min(3, m.channels.length)) return m;
  }
  if (rawDs.spillover) {
    return buildCompensationMatrix(rawDs.spillover, `embedded_${rawDs.sampleName}`, 'Embedded');
  }
  return null;
}

function evaluateDatasetWsp({ datasetKey, wspPath, fcsMap, maskPrefix, explicitSampleIdMap }) {
  const xml = fs.readFileSync(wspPath, 'utf8');
  const migrated = migrateWorkspace({
    fileName: path.basename(wspPath),
    content: xml,
    sourceType: 'wsp',
  });
  const ws = migrated.workspace;
  const parsedWsp = parseWsp(xml);

  const out = {
    datasetKey,
    wspPath,
    importedGates: migrated.importedGates,
    importedMatrices: migrated.importedMatrices,
    importedSamples: migrated.importedSamples,
    warnings: migrated.warnings,
    sampleGatesKeys: migrated.sampleGates ? Object.keys(migrated.sampleGates) : [],
    wspSummary: {
      sampleCount: parsedWsp.samples.length,
      globalGateCount: ws.gates.length,
      compensationMatrixCount: ws.compensationMatrices.length,
    },
    samples: {},
  };

  for (const [sampleName, fcsPath] of Object.entries(fcsMap)) {
    const bytes = new Uint8Array(fs.readFileSync(fcsPath));
    let rawDs;
    try {
      rawDs = parseFcs(bytes, sampleName);
    } catch (err) {
      out.samples[sampleName] = {
        fcsPath,
        parseError: err instanceof Error ? err.message : String(err),
      };
      continue;
    }

    // Match sample entry in workspace
    let sampleEntry = null;
    if (explicitSampleIdMap && explicitSampleIdMap[sampleName]) {
      sampleEntry = ws.samples.find((s) => s.id === explicitSampleIdMap[sampleName]) ?? null;
    }
    if (!sampleEntry) {
      sampleEntry =
        ws.samples.find(
          (s) =>
            s.name === sampleName ||
            (s.filePath && path.basename(s.filePath) === sampleName) ||
            s.name === sampleName.replace(/\.fcs$/i, ''),
        ) ?? null;
    }

    const sampleId = sampleEntry?.id ?? null;
    const comp = selectCompForSample(ws, sampleEntry, rawDs);
    let evalDs = rawDs;
    let compApplied = false;
    let compError = null;
    if (comp) {
      try {
        evalDs = applyCompensation(rawDs, comp);
        compApplied = true;
      } catch (err) {
        compError = err instanceof Error ? err.message : String(err);
      }
    }

    // Evaluate BOTH sample-specific sampleGates (if present) and global ws.gates
    const sampleSpecificGates =
      sampleId && migrated.sampleGates && migrated.sampleGates[sampleId]
        ? migrated.sampleGates[sampleId]
        : null;

    const evalModes = {};
    for (const [modeName, gateList] of [
      ['sample_specific', sampleSpecificGates ?? ws.gates],
      ['global_ws_gates', ws.gates],
    ]) {
      const evalRes = evaluateGateDag(evalDs, gateList, { transforms: ws.transforms });
      const pathMap = buildGatePathMap(gateList);
      const gateRows = [];

      // Collect fluorescence channels for MFI computation
      const fluorChannels = evalDs.channels
        .map((ch, idx) => ({ idx, name: ch.name, stain: ch.stain, isScatter: ch.isScatterOrTime }))
        .filter((ch) => !ch.isScatter && !/^(FSC|SSC|Time)/i.test(ch.name));

      for (const g of gateList) {
        const gPath = pathMap.get(g.id);
        const mask = evalRes.masks.get(g.id);
        const count = evalRes.counts.get(g.id) ?? 0;
        const parentCount = g.parentId
          ? (evalRes.counts.get(g.parentId) ?? evalDs.eventCount)
          : evalDs.eventCount;

        // Save binary mask for exact F1 comparison (only for sample_specific, and for global_ws_gates if distinct)
        let maskFile = null;
        if (mask && modeName === 'sample_specific') {
          const fname = `${maskPrefix}__${sanitizeId(sampleName)}__${sanitizeId(gPath)}.u8`;
          maskFile = path.join(MASK_DIR, fname);
          fs.writeFileSync(maskFile, mask);
        }

        // Compute MFIs on compensated fluorescence channels for sample_specific (skip on >100ch spectral imaging files)
        let mfis = undefined;
        if (mask && modeName === 'sample_specific' && count > 0 && fluorChannels.length <= 100) {
          mfis = {};
          for (const ch of fluorChannels) {
            mfis[ch.name] = medianOfMasked(evalDs.columns[ch.idx], mask);
          }
        }

        gateRows.push({
          gateId: g.id,
          gateName: g.name,
          gatePath: gPath,
          parentId: g.parentId,
          type: g.type,
          coordinateSpace: g.coordinateSpace,
          xChannel: g.xChannel ?? null,
          yChannel: g.yChannel ?? null,
          xTransform: g.xTransform ?? null,
          yTransform: g.yTransform ?? null,
          count,
          parentCount,
          pctParent: parentCount > 0 ? (count / parentCount) * 100 : 0,
          pctTotal: evalDs.eventCount > 0 ? (count / evalDs.eventCount) * 100 : 0,
          maskFile,
          mfis,
        });
      }
      evalModes[modeName] = {
        gateCount: gateList.length,
        usedSampleSpecific: modeName === 'sample_specific' && sampleSpecificGates !== null,
        gates: gateRows,
      };
    }

    out.samples[sampleName] = {
      fcsPath,
      sampleId,
      eventCount: evalDs.eventCount,
      channelCount: evalDs.channels.length,
      channels: evalDs.channels.map((c) => ({ name: c.name, stain: c.stain, range: c.range })),
      timestepKeyword: rawDs.keywords.$TIMESTEP ?? null,
      compApplied,
      compMatrixName: comp?.name ?? null,
      compMatrixChannels: comp?.channels ?? null,
      compError,
      hasSampleGatesOverride: sampleSpecificGates !== null,
      evaluations: evalModes,
    };
  }

  return { out, migrated };
}

async function runReproducibilityProofs(eightColorMig, cytotrolMig) {
  const proofs = {};

  // ---------------------------------------------------------------------------
  // PROOF 1: sampleGates override silently ignored by CLI `verify` & MCP `verify_reproducibility`
  // ---------------------------------------------------------------------------
  const ws8Path = path.join(WORK_DIR, '8_color_ICS.flowcyto.json');
  const fcsE05 = path.join(FLOWKIT_8_DIR, 'fcs_files', '101_DEN084Y5_15_E05_010_clean.fcs');
  const fcsE01 = path.join(FLOWKIT_8_DIR, 'fcs_files', '101_DEN084Y5_15_E01_008_clean.fcs');

  // 1a. Native 8_color_ICS.flowcyto.json on E05_010 (sampleId="2", native Time gate xMax=17581.25 vs global xMax=17895.34)
  const cli8Raw = execFileSync(
    NODE_BIN,
    [CLI_JS, 'verify', fcsE05, '--workspace', ws8Path, '--json'],
    { encoding: 'utf8' },
  );
  const cli8Json = JSON.parse(cli8Raw);

  // Also test a real migrated CytoTrol workspace on CytoTrol_CytoTrol_1.fcs (global ws.gates = B-cell panel; sampleGates["19"] = T-cell panel!)
  const wsCytoPath = path.join(WORK_DIR, 'CytoTrol_manual.flowcyto.json');
  const fcsCyto1 = path.join(CYTOTROL_DIR, 'CytoTrol_CytoTrol_1.fcs');
  const cliCytoRaw = execFileSync(
    NODE_BIN,
    [CLI_JS, 'verify', fcsCyto1, '--workspace', wsCytoPath, '--json'],
    { encoding: 'utf8' },
  );
  const cliCytoJson = JSON.parse(cliCytoRaw);

  // Also test MCP `verify_reproducibility` on the exact same 8_color_ICS.flowcyto.json + E05_010
  // Note: MCP workspaceRoot must encompass the files; set workspaceRoot to DATA_ROOT
  const mcpEngine = new FlowCytoMcpEngine({
    workspaceRoot: DATA_ROOT,
    preloadStarterFixture: false,
  });
  const relWs8 = path.relative(DATA_ROOT, ws8Path);
  const relFcs8Dir = path.relative(
    DATA_ROOT,
    path.join(FLOWKIT_8_DIR, 'fcs_files'),
  );

  const loadWsResp = await mcpEngine.handleRequestAsync({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'load_workspace', arguments: { filePath: relWs8 } },
  });
  const loadFcsResp = await mcpEngine.handleRequestAsync({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'load_folder', arguments: { dir: relFcs8Dir } },
  });
  const mcpVerifyResp = await mcpEngine.handleRequestAsync({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: {
      name: 'verify_reproducibility',
      arguments: { sampleId: '101_DEN084Y5_15_E05_010_clean.fcs', repeats: 2 },
    },
  });

  function extractMcpJson(resp) {
    if (!resp || resp.error) return { mcpError: resp?.error ?? 'null response' };
    if (resp.result?.structuredContent && typeof resp.result.structuredContent === 'object') {
      return resp.result.structuredContent;
    }
    const items = resp.result?.content ?? [];
    for (const item of items) {
      if (typeof item?.text === 'string') {
        try {
          const parsed = JSON.parse(item.text);
          if (parsed && typeof parsed === 'object') return parsed;
        } catch {
          // continue checking other content items
        }
      }
    }
    return { rawText: items[0]?.text, isError: resp.result?.isError };
  }
  const mcpVerifyData = extractMcpJson(mcpVerifyResp);

  // Compute ground-truth sampleGates["2"] evaluation on E05_010 for direct comparison
  const e05Bytes = new Uint8Array(fs.readFileSync(fcsE05));
  const e05Raw = parseFcs(e05Bytes, '101_DEN084Y5_15_E05_010_clean.fcs');
  const e05Comp = applyCompensation(e05Raw, eightColorMig.workspace.compensationMatrices[0]);
  const e05GlobalEval = evaluateGateDag(e05Comp, eightColorMig.workspace.gates, {
    transforms: eightColorMig.workspace.transforms,
  });
  const e05SampleGates = eightColorMig.sampleGates['2'];
  const e05SampleEval = evaluateGateDag(e05Comp, e05SampleGates, {
    transforms: eightColorMig.workspace.transforms,
  });

  const globalPathMap = buildGatePathMap(eightColorMig.workspace.gates);
  const samplePathMap = buildGatePathMap(e05SampleGates);
  const globalIdByPath = new Map([...globalPathMap.entries()].map(([id, p]) => [p, id]));

  const e05PopComparison = e05SampleGates.map((g) => {
    const gPath = samplePathMap.get(g.id);
    const matchingGlobalId = globalIdByPath.get(gPath);
    const cliPop = cli8Json.results[0].populations.find((p) => p.gateId === matchingGlobalId);
    const mcpPop = (mcpVerifyData.populations ?? []).find((p) => p.gateId === matchingGlobalId);
    const actualSampleCount = e05SampleEval.counts.get(g.id) ?? 0;
    const globalCount = matchingGlobalId ? (e05GlobalEval.counts.get(matchingGlobalId) ?? 0) : 0;
    return {
      gatePath: gPath,
      sampleGateId: g.id,
      globalGateId: matchingGlobalId ?? null,
      gateName: g.name,
      actualSampleGateCount: actualSampleCount,
      globalWsGateCount: globalCount,
      cliVerifyReportedCount: cliPop?.count ?? null,
      mcpVerifyReportedCount: mcpPop?.count ?? null,
      cliDeltaVsSampleGate: cliPop ? cliPop.count - actualSampleCount : null,
      mcpDeltaVsSampleGate: mcpPop ? mcpPop.count - actualSampleCount : null,
    };
  });

  // Also compare CytoTrol CLI verify vs sampleGates["19"] (T-cell panel)
  const cyto1Bytes = new Uint8Array(fs.readFileSync(fcsCyto1));
  const cyto1Raw = parseFcs(cyto1Bytes, 'CytoTrol_CytoTrol_1.fcs');
  const cyto1SampleEntry = cytotrolMig.workspace.samples.find((s) => s.id === '19');
  const cyto1CompMat = selectCompForSample(cytotrolMig.workspace, cyto1SampleEntry, cyto1Raw);
  const cyto1Comp = cyto1CompMat ? applyCompensation(cyto1Raw, cyto1CompMat) : cyto1Raw;
  const cyto1SampleGates = cytotrolMig.sampleGates['19'];
  const cyto1SampleEval = evaluateGateDag(cyto1Comp, cyto1SampleGates, {
    transforms: cytotrolMig.workspace.transforms,
  });

  proofs.proof1_sampleGates_override = {
    eightColor_E05_010: {
      sampleName: '101_DEN084Y5_15_E05_010_clean.fcs',
      sampleId: '2',
      globalTimeGateBounds: {
        xMin: eightColorMig.workspace.gates[0].xMin,
        xMax: eightColorMig.workspace.gates[0].xMax,
      },
      sampleSpecificTimeGateBounds: {
        xMin: e05SampleGates[0].xMin,
        xMax: e05SampleGates[0].xMax,
      },
      cliVerifyPassed: cli8Json.passed,
      cliVerifyMaxDrift: cli8Json.results[0].checks.deterministicRepeat.maxEventDrift,
      cliVerifySummary: cli8Json.results[0].summary,
      mcpLoadWsOk: !loadWsResp?.error && !loadWsResp?.result?.isError,
      mcpLoadFcsOk: !loadFcsResp?.error && !loadFcsResp?.result?.isError,
      mcpVerifyPassed: mcpVerifyData.passed ?? null,
      mcpVerifyMaxDrift: mcpVerifyData.checks?.deterministicRepeat?.maxEventDrift ?? null,
      mcpVerifySummary: mcpVerifyData.summary ?? null,
      mcpErrorOrRaw: mcpVerifyData.passed === undefined ? mcpVerifyData : undefined,
      populations: e05PopComparison,
      nonZeroMismatchGates: e05PopComparison.filter((p) => p.cliDeltaVsSampleGate !== 0).length,
      maxAbsCliCountErrorVsSampleGate: Math.max(
        ...e05PopComparison.map((p) => Math.abs(p.cliDeltaVsSampleGate)),
      ),
    },
    cytotrol_Tcell_sample19: {
      sampleName: 'CytoTrol_CytoTrol_1.fcs',
      sampleId: '19',
      globalWsGateNames: cytotrolMig.workspace.gates.map((g) => g.name),
      sample19GateNames: cyto1SampleGates.map((g) => g.name),
      cliVerifyPassed: cliCytoJson.passed,
      cliVerifyGateCount: cliCytoJson.results[0].gateCount,
      cliVerifySummary: cliCytoJson.results[0].summary,
      cliVerifyEvaluatedWrongPanel:
        cliCytoJson.results[0].populations.map((p) => p.gateName).join(',') !==
        cyto1SampleGates.map((g) => g.name).join(','),
      sample19GateCount: cyto1SampleGates.length,
      sample19NotDebrisCount: cyto1SampleEval.counts.get(cyto1SampleGates[0].id) ?? null,
    },
  };

  // ---------------------------------------------------------------------------
  // PROOF 2: computeRecipeFingerprint ignores rootMask / excludeQc
  // ---------------------------------------------------------------------------
  const e01Bytes = new Uint8Array(fs.readFileSync(fcsE01));
  const e01Raw = parseFcs(e01Bytes, '101_DEN084Y5_15_E01_008_clean.fcs');
  const e01Comp = applyCompensation(e01Raw, eightColorMig.workspace.compensationMatrices[0]);
  const qcRes = runTimeSeriesQc(e01Raw);
  const qcGoodCount = qcRes.mask.reduce((a, b) => a + (b ? 1 : 0), 0);

  // Explicit 50% rootMask (first half of events)
  const halfMask = new Uint8Array(e01Raw.eventCount);
  halfMask.fill(1, 0, Math.floor(e01Raw.eventCount / 2));

  const verNoQc = verifyGatingReproducibility({
    dataset: e01Comp,
    rawDataset: e01Raw,
    gates: eightColorMig.workspace.gates,
    transforms: eightColorMig.workspace.transforms,
    compensation: eightColorMig.workspace.compensationMatrices[0],
    workspace: eightColorMig.workspace,
    fileBytes: e01Bytes,
    repeats: 2,
    rootMask: undefined,
  });
  const verWithQc = verifyGatingReproducibility({
    dataset: e01Comp,
    rawDataset: e01Raw,
    gates: eightColorMig.workspace.gates,
    transforms: eightColorMig.workspace.transforms,
    compensation: eightColorMig.workspace.compensationMatrices[0],
    workspace: eightColorMig.workspace,
    fileBytes: e01Bytes,
    repeats: 2,
    rootMask: qcRes.mask,
  });
  const verHalfMask = verifyGatingReproducibility({
    dataset: e01Comp,
    rawDataset: e01Raw,
    gates: eightColorMig.workspace.gates,
    transforms: eightColorMig.workspace.transforms,
    compensation: eightColorMig.workspace.compensationMatrices[0],
    workspace: eightColorMig.workspace,
    fileBytes: e01Bytes,
    repeats: 2,
    rootMask: halfMask,
  });

  // Also verify via CLI --exclude-qc vs without --exclude-qc
  const cliNoQc = JSON.parse(
    execFileSync(NODE_BIN, [CLI_JS, 'verify', fcsE01, '--workspace', ws8Path, '--json'], {
      encoding: 'utf8',
    }),
  );
  const cliWithQc = JSON.parse(
    execFileSync(
      NODE_BIN,
      [CLI_JS, 'verify', fcsE01, '--workspace', ws8Path, '--exclude-qc', '--json'],
      { encoding: 'utf8' },
    ),
  );

  const directFp = computeRecipeFingerprint({
    gates: eightColorMig.workspace.gates,
    transforms: eightColorMig.workspace.transforms,
    compensation: eightColorMig.workspace.compensationMatrices[0],
  });

  proofs.proof2_recipeFingerprint_rootMask_invariance = {
    sampleName: '101_DEN084Y5_15_E01_008_clean.fcs',
    totalEvents: e01Raw.eventCount,
    qcGoodEvents: qcGoodCount,
    qcRemovedEvents: e01Raw.eventCount - qcGoodCount,
    directComputeRecipeFingerprint: directFp,
    noQc: {
      recipeSha256: verNoQc.recipeSha256,
      datasetSha256: verNoQc.datasetSha256,
      timeCount: verNoQc.populations.find((p) => p.gateName === 'Time')?.count,
      cd4Count: verNoQc.populations.find((p) => p.gateName === 'CD4+')?.count,
    },
    withQcMask: {
      recipeSha256: verWithQc.recipeSha256,
      datasetSha256: verWithQc.datasetSha256,
      timeCount: verWithQc.populations.find((p) => p.gateName === 'Time')?.count,
      cd4Count: verWithQc.populations.find((p) => p.gateName === 'CD4+')?.count,
    },
    withHalfRootMask: {
      recipeSha256: verHalfMask.recipeSha256,
      datasetSha256: verHalfMask.datasetSha256,
      timeCount: verHalfMask.populations.find((p) => p.gateName === 'Time')?.count,
      cd4Count: verHalfMask.populations.find((p) => p.gateName === 'CD4+')?.count,
    },
    cliNoQcRecipeSha256: cliNoQc.results[0].recipeSha256,
    cliWithQcRecipeSha256: cliWithQc.results[0].recipeSha256,
    cliNoQcCd4Count: cliNoQc.results[0].populations.find((p) => p.gateName === 'CD4+')?.count,
    cliWithQcCd4Count: cliWithQc.results[0].populations.find((p) => p.gateName === 'CD4+')?.count,
    recipeShaIdenticalAcrossAllRootMasks:
      verNoQc.recipeSha256 === verWithQc.recipeSha256 &&
      verNoQc.recipeSha256 === verHalfMask.recipeSha256 &&
      cliNoQc.results[0].recipeSha256 === cliWithQc.results[0].recipeSha256,
    bugConfirmed:
      verNoQc.recipeSha256 === verHalfMask.recipeSha256 &&
      verNoQc.populations.find((p) => p.gateName === 'CD4+')?.count !==
        verHalfMask.populations.find((p) => p.gateName === 'CD4+')?.count,
  };

  // ---------------------------------------------------------------------------
  // PROOF 3: verifyGatingReproducibility does NOT re-parse raw fileBytes
  // ---------------------------------------------------------------------------
  const corruptedBytes = new Uint8Array(64);
  corruptedBytes.fill(0xde);
  const verCorruptedBytes = verifyGatingReproducibility({
    dataset: e01Comp,
    rawDataset: e01Raw,
    gates: eightColorMig.workspace.gates,
    transforms: eightColorMig.workspace.transforms,
    compensation: eightColorMig.workspace.compensationMatrices[0],
    workspace: eightColorMig.workspace,
    fileBytes: corruptedBytes,
    repeats: 3,
  });

  const verWrongFileBytes = verifyGatingReproducibility({
    dataset: e01Comp,
    rawDataset: e01Raw,
    gates: eightColorMig.workspace.gates,
    transforms: eightColorMig.workspace.transforms,
    compensation: eightColorMig.workspace.compensationMatrices[0],
    workspace: eightColorMig.workspace,
    fileBytes: e05Bytes,
    repeats: 3,
  });

  proofs.proof3_raw_bytes_no_replay = {
    sourceEvidence: 'packages/cyto-core/src/verify.ts:404-432 (fileBytes only passed to sha256Hex; parseFcs is never imported or called; evalDataset object reused across all repeats and roundtrips)',
    authenticFileSha256: verNoQc.fileSha256,
    corrupted64BytesFileSha256: verCorruptedBytes.fileSha256,
    corrupted64BytesPassed: verCorruptedBytes.passed,
    corrupted64BytesMaxDrift: verCorruptedBytes.checks.deterministicRepeat.maxEventDrift,
    corrupted64BytesCd4Count: verCorruptedBytes.populations.find((p) => p.gateName === 'CD4+')?.count,
    wrongSampleBytesFileSha256: verWrongFileBytes.fileSha256,
    wrongSampleBytesPassed: verWrongFileBytes.passed,
    wrongSampleBytesMaxDrift: verWrongFileBytes.checks.deterministicRepeat.maxEventDrift,
    bugConfirmed:
      verCorruptedBytes.passed === true &&
      verCorruptedBytes.checks.deterministicRepeat.maxEventDrift === 0 &&
      verCorruptedBytes.fileSha256 !== verNoQc.fileSha256,
  };

  return proofs;
}

async function main() {
  const fcs8 = {
    '101_DEN084Y5_15_E01_008_clean.fcs': path.join(FLOWKIT_8_DIR, 'fcs_files', '101_DEN084Y5_15_E01_008_clean.fcs'),
    '101_DEN084Y5_15_E03_009_clean.fcs': path.join(FLOWKIT_8_DIR, 'fcs_files', '101_DEN084Y5_15_E03_009_clean.fcs'),
    '101_DEN084Y5_15_E05_010_clean.fcs': path.join(FLOWKIT_8_DIR, 'fcs_files', '101_DEN084Y5_15_E05_010_clean.fcs'),
  };

  console.log('[FlowCyto Test C] Evaluating 8_color_ICS.wsp...');
  const res8 = evaluateDatasetWsp({
    datasetKey: '8_color_ICS',
    wspPath: path.join(FLOWKIT_8_DIR, '8_color_ICS.wsp'),
    fcsMap: fcs8,
    maskPrefix: '8color',
  });

  console.log('[FlowCyto Test C] Evaluating 8_color_ICS_with_ellipse.wsp...');
  const res8Ell = evaluateDatasetWsp({
    datasetKey: '8_color_ICS_with_ellipse',
    wspPath: path.join(FLOWKIT_8_DIR, '8_color_ICS_with_ellipse.wsp'),
    fcsMap: fcs8,
    maskPrefix: '8color_ell',
  });

  console.log('[FlowCyto Test C] Evaluating CytoTrol manual.xml (FlowJo v9.5.2)...');
  const resCyto = evaluateDatasetWsp({
    datasetKey: 'CytoTrol_manual_v9',
    wspPath: path.join(CYTOTROL_DIR, 'manual.xml'),
    fcsMap: {
      'CytoTrol_CytoTrol_1.fcs': path.join(CYTOTROL_DIR, 'CytoTrol_CytoTrol_1.fcs'),
      'CytoTrol_CytoTrol_2.fcs': path.join(CYTOTROL_DIR, 'CytoTrol_CytoTrol_2.fcs'),
    },
    maskPrefix: 'cytotrol',
    explicitSampleIdMap: {
      'CytoTrol_CytoTrol_1.fcs': '19',
      'CytoTrol_CytoTrol_2.fcs': '20',
    },
  });

  console.log('[FlowCyto Test C] Evaluating Zenodo 19221995 20250815.wsp...');
  const resZen0815 = evaluateDatasetWsp({
    datasetKey: 'zenodo_19221995_20250815',
    wspPath: path.join(ZENODO_19221995_DIR, '20250815.wsp'),
    fcsMap: {
      'Zam47.fcs': path.join(ZENODO_19221995_DIR, 'Zam47.fcs'),
      'Zam47_2.fcs': path.join(ZENODO_19221995_DIR, 'Zam47_2.fcs'),
    },
    maskPrefix: 'zen0815',
  });

  console.log('[FlowCyto Test C] Running 3 Reproducibility Contract P0 Proofs...');
  const reproProofs = await runReproducibilityProofs(res8.migrated, resCyto.migrated);

  const payload = {
    engine: 'FlowCyto',
    commit: '61d4305fc29cfa6795c941803c913831db8a0feb',
    datasets: {
      '8_color_ICS': res8.out,
      '8_color_ICS_with_ellipse': res8Ell.out,
      CytoTrol_manual_v9: resCyto.out,
      zenodo_19221995_20250815: resZen0815.out,
    },
    reproducibility_p0_proofs: reproProofs,
  };

  const outPath = path.join(WORK_DIR, 'test_c_flowcyto.json');
  fs.writeFileSync(outPath, JSON.stringify(payload, null, 2) + '\n');
  console.log(`[FlowCyto Test C] Wrote ${outPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
