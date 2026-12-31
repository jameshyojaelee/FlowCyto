#!/usr/bin/env node
/**
 * Test B (FlowCyto TS driver):
 * 1) Evaluates FlowCyto's parseGatingMl + evaluateGateDag against ALL 80 official ISAC Gating-ML 2.0
 *    compliance masks (50 in Set 1 on data1.fcs + 30 in Set 2 on data2.fcs).
 *    Runs TWO evaluation modes to cleanly separate evaluator gaps from parser/transform gaps:
 *      - Mode A (native_as_is): Direct evaluateGateDag(rawDs, parsed.gates, { transforms: parsed.transforms })
 *        — what FlowCyto actually does out of the box when given parseFcs + parseGatingMl.
 *      - Mode B (with_gate_level_comp_dispatch): Honors gate.compensationRef via applyCompensation
 *        (FCS spillover or parsed.spilloverMatrices) per gate, isolating Hyperlog->Logicle coercion,
 *        fratio(...) unresolved virtual dimension, firstCompRef mixed-dim collapse, dropped gates, etc.
 * 2) Exports representative FlowCyto workspaces via writeGatingMl(gates, transforms) to XML files
 *    for strict XSD validation against the 3 official ISAC Gating-ML 2.0 XSD schemas.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  applyCompensation,
  buildCompensationMatrix,
  evaluateGateDag,
  parseFcs,
  parseGatingMl,
  topologicalSortGates,
  writeGatingMl,
} from '../../packages/cyto-core/dist/index.js';

const DATA_ROOT = process.env.FLOWCYTO_PAPER_DATA || path.join(os.tmpdir(), 'flowcyto-paper-data');
const ISAC_ROOT = path.join(
  DATA_ROOT,
  'raw',
  'track2_gatingml',
  'isac_gatingml_2_0',
  'extracted',
  'Gating-ML 2.0 Full 20130122',
);
const COMP_DIR = path.join(ISAC_ROOT, 'Compliance tests');
const BIOC_GML2_EXP_DIR = path.join(
  DATA_ROOT,
  'envs',
  'r-ref',
  'lib',
  'R',
  'library',
  'gatingMLData',
  'extdata',
  'Gml2',
  'ExpectedResults',
);
const OUT_DIR = path.join(DATA_ROOT, 'phase1', 'test_b_work');
const EXPORT_DIR = path.join(OUT_DIR, 'exported_xml');
fs.mkdirSync(EXPORT_DIR, { recursive: true });

function readCsvSummary(csvPath) {
  const lines = fs.readFileSync(csvPath, 'utf8').trim().split(/\r?\n/);
  const headers = lines[0].split(',').map((s) => s.trim());
  return lines.slice(1).map((line) => {
    const cols = line.split(',').map((s) => s.trim());
    const row = {};
    headers.forEach((h, i) => {
      row[h] = cols[i] ?? '';
    });
    return row;
  });
}

function readExpectedMask(filePath) {
  const txt = fs.readFileSync(filePath, 'utf8').trim();
  const lines = txt.split(/\r?\n/);
  const arr = new Uint8Array(lines.length);
  let ones = 0;
  for (let i = 0; i < lines.length; i++) {
    const v = lines[i].trim() === '1' ? 1 : 0;
    arr[i] = v;
    ones += v;
  }
  return { mask: arr, count: ones, total: lines.length };
}

function compareMasks(actual, expected) {
  const n = expected.length;
  let tp = 0;
  let fp = 0;
  let fn = 0;
  let tn = 0;
  for (let i = 0; i < n; i++) {
    const a = actual[i] ? 1 : 0;
    const e = expected[i] ? 1 : 0;
    if (a === 1 && e === 1) tp++;
    else if (a === 1 && e === 0) fp++;
    else if (a === 0 && e === 1) fn++;
    else tn++;
  }
  const mismatches = fp + fn;
  const f1 = 2 * tp + fp + fn === 0 ? 1.0 : (2 * tp) / (2 * tp + fp + fn);
  return {
    exact_match: mismatches === 0,
    expected_in: tp + fn,
    actual_in: tp + fp,
    delta_count: tp + fp - (tp + fn),
    tp,
    fp,
    fn,
    tn,
    mismatches,
    total_events: n,
    f1,
  };
}

function evalSet(setFolder, fcsName, xmlName, summaryRows) {
  const setDir = path.join(COMP_DIR, setFolder);
  const fcsPath = path.join(setDir, fcsName);
  const xmlPath = path.join(setDir, xmlName);

  const rawDs = parseFcs(fs.readFileSync(fcsPath));
  const xmlText = fs.readFileSync(xmlPath, 'utf8');
  const parsed = parseGatingMl(xmlText);

  const parsedGateById = new Map(parsed.gates.map((g) => [g.id, g]));

  // Build compensated datasets for Mode B (gate-level compensationRef dispatch)
  const compDatasets = new Map();
  compDatasets.set('uncompensated', rawDs);
  if (rawDs.spillover) {
    const fcsComp = buildCompensationMatrix(rawDs.spillover, 'FCS', 'FCS Spillover');
    compDatasets.set('FCS', applyCompensation(rawDs, fcsComp));
  } else {
    compDatasets.set('FCS', rawDs);
  }
  for (const sm of parsed.spilloverMatrices ?? []) {
    const mat = buildCompensationMatrix(sm.spillover, sm.id, sm.name);
    compDatasets.set(sm.id, applyCompensation(rawDs, mat));
  }

  // Try whole-DAG native evaluation first to record if whole DAG crashes (e.g. due to fratio)
  let wholeDagNativeError = null;
  let wholeDagNativeResult = null;
  try {
    wholeDagNativeResult = evaluateGateDag(rawDs, parsed.gates, {
      transforms: parsed.transforms,
    });
  } catch (err) {
    wholeDagNativeError = err instanceof Error ? err.message : String(err);
  }

  // Evaluate every parsed gate individually (in topological order, propagating dependency masks)
  // so one failing gate (e.g. RatRange1 throwing on fratio) does not mask the results of other gates!
  const sortedGates = topologicalSortGates(parsed.gates);

  function runIncremental(useGateCompDispatch) {
    const masks = new Map();
    const errors = new Map();

    for (const gate of sortedGates) {
      // Check if parent or boolean refs failed
      const deps = [];
      if (gate.parentId && gate.parentId !== 'root') deps.push(gate.parentId);
      if (gate.type === 'boolean') deps.push(...gate.refs);
      const failedDep = deps.find((d) => errors.has(d) || !masks.has(d));
      if (failedDep) {
        errors.set(gate.id, `dependency "${failedDep}" failed: ${errors.get(failedDep) ?? 'missing'}`);
        continue;
      }

      try {
        const compKey = useGateCompDispatch ? (gate.compensationRef ?? 'uncompensated') : 'uncompensated';
        const targetDs = compDatasets.get(compKey) ?? rawDs;

        // If gate is boolean, evaluate against already-computed dependency masks using a tiny synthetic DAG
        if (gate.type === 'boolean') {
          const n = rawDs.eventCount;
          const pMask = gate.parentId && gate.parentId !== 'root' ? masks.get(gate.parentId) : null;
          const refMasks = gate.refs.map((r) => masks.get(r));
          const out = new Uint8Array(n);
          if (gate.op === 'AND') {
            for (let i = 0; i < n; i++) {
              if (pMask && !pMask[i]) continue;
              let ok = 1;
              for (let r = 0; r < refMasks.length; r++) {
                if (!refMasks[r][i]) {
                  ok = 0;
                  break;
                }
              }
              if (ok) out[i] = 1;
            }
          } else if (gate.op === 'OR') {
            for (let i = 0; i < n; i++) {
              if (pMask && !pMask[i]) continue;
              let ok = 0;
              for (let r = 0; r < refMasks.length; r++) {
                if (refMasks[r][i]) {
                  ok = 1;
                  break;
                }
              }
              if (ok) out[i] = 1;
            }
          } else {
            for (let i = 0; i < n; i++) {
              if (pMask && !pMask[i]) continue;
              let anyIn = 0;
              for (let r = 0; r < refMasks.length; r++) {
                if (refMasks[r][i]) {
                  anyIn = 1;
                  break;
                }
              }
              if (!anyIn) out[i] = 1;
            }
          }
          if (gate.complement) {
            for (let i = 0; i < n; i++) {
              if (pMask && !pMask[i]) {
                out[i] = 0;
              } else {
                out[i] = out[i] ? 0 : 1;
              }
            }
          }
          masks.set(gate.id, out);
        } else {
          // Non-boolean gate: pass parentMask via rootMask into evaluateGateDag([detachedGate])
          const pMask = gate.parentId && gate.parentId !== 'root' ? masks.get(gate.parentId) : null;
          const detached = { ...gate, parentId: null };
          const ev = evaluateGateDag(targetDs, [detached], {
            transforms: parsed.transforms,
            rootMask: pMask,
          });
          masks.set(gate.id, ev.masks.get(gate.id));
        }
      } catch (err) {
        errors.set(gate.id, err instanceof Error ? err.message : String(err));
      }
    }
    return { masks, errors };
  }

  const nativeInc = runIncremental(false);
  const compInc = runIncremental(true);

  const gateResults = [];
  const biocSubdir = setFolder === 'set 1' ? 'set_1' : 'set_2';
  for (const row of summaryRows) {
    // Handle two known naming quirks in ISAC 20130122 Summary.csv:
    //  1) Set 2 Summary.csv writes "RectMix1.txt" for gating:id="RectMix1"
    //  2) Set 1 Summary.csv writes "Polygon4" (Results_Polygon4.txt) while gates1.xml uses gating:id="Polygon3"
    const summaryGateName = row['Gate'];
    let gateId = summaryGateName.endsWith('.txt')
      ? summaryGateName.replace(/\.txt$/, '')
      : summaryGateName;
    let idAliasNote = null;
    if (setFolder === 'set 1' && gateId === 'Polygon4' && !parsedGateById.has('Polygon4') && parsedGateById.has('Polygon3')) {
      gateId = 'Polygon3';
      idAliasNote = 'ISAC 20130122 gates1.xml uses gating:id="Polygon3" for Summary.csv row "Polygon4" (Results_Polygon4.txt)';
    }

    let expectedFile = path.join(setDir, row['Expected result details file']);
    if (!fs.existsSync(expectedFile) && row['Expected result details file'] === 'Results_Poly1ul.txt') {
      // Official ISAC 20130122 zip names Results_Poly1ul.txt as Results_Poly1l.txt
      expectedFile = path.join(setDir, 'Results_Poly1l.txt');
    }
    const exp = readExpectedMask(expectedFile);

    // Also load errata-corrected Bioconductor gatingMLData Gml2 mask when present (and different from 20130122)
    // Note: Exclude Results_Polygon4.txt from Bioc override because Bioc added a synthetic uncompensated Polygon4!
    const biocMaskPath = path.join(BIOC_GML2_EXP_DIR, biocSubdir, row['Expected result details file']);
    let expErrata = exp;
    let errataOverrideApplied = false;
    if (
      row['Expected result details file'] !== 'Results_Polygon4.txt' &&
      fs.existsSync(biocMaskPath)
    ) {
      const biocExp = readExpectedMask(biocMaskPath);
      if (biocExp.total === exp.total) {
        let differs = false;
        for (let i = 0; i < exp.total; i++) {
          if (biocExp.mask[i] !== exp.mask[i]) {
            differs = true;
            break;
          }
        }
        if (differs) {
          expErrata = biocExp;
          errataOverrideApplied = true;
        }
      }
    }

    const parsedGate = parsedGateById.get(gateId) ?? null;

    const nativeErr = nativeInc.errors.get(gateId) ?? null;
    const nativeMask = nativeInc.masks.get(gateId) ?? null;
    const nativeCmp = nativeMask ? compareMasks(nativeMask, exp.mask) : null;
    const nativeCmpErrata = nativeMask ? compareMasks(nativeMask, expErrata.mask) : null;

    const compErr = compInc.errors.get(gateId) ?? null;
    const compMask = compInc.masks.get(gateId) ?? null;
    const compCmp = compMask ? compareMasks(compMask, exp.mask) : null;
    const compCmpErrata = compMask ? compareMasks(compMask, expErrata.mask) : null;

    // Classify root cause(s) precisely (using errata-corrected masks for true FlowCyto defect classification)
    const rootCauses = [];
    const scaleStr = row['Scale'];
    const compStr = row['Compensation'];
    const usesComplementXml = ['And3', 'Or2', 'ParAnd3', 'RectchAndNotRectcl', 'RectclAgain'].includes(gateId);
    const dependsOnHyperlogBool = ['RectclOrRectch', 'RectchAndNotRectcl', 'RectchAndNotRectcl2'].includes(gateId);

    if (!parsedGate) {
      rootCauses.push('silently_dropped_by_parseGatingMl');
    } else {
      if (nativeErr && /fratio\(/i.test(nativeErr)) {
        rootCauses.push('fratio_unresolved_virtual_channel');
      } else if (nativeErr) {
        rootCauses.push(`eval_error:${nativeErr}`);
      }
      if (/hyperlog/i.test(scaleStr) || (scaleStr === 'Mixed' && gateId === 'HyperCube1')) {
        rootCauses.push('hyperlog_coerced_to_logicle');
      }
      if (dependsOnHyperlogBool) {
        rootCauses.push('downstream_of_hyperlog_coercion');
      }
      if (usesComplementXml) {
        rootCauses.push('use_as_complement_double_negation_noop');
      }
      if (compStr === 'Mixed') {
        rootCauses.push('firstCompRef_mixed_dim_collapse');
      }
      if (
        (compStr === 'FCS' || compStr === 'Gating-ML' || compStr === 'Mixed' || ['RectclAndRectch', 'NotRectcl'].includes(gateId)) &&
        nativeCmpErrata &&
        !nativeCmpErrata.exact_match
      ) {
        if (!compCmpErrata || compCmpErrata.exact_match || compCmpErrata.mismatches < nativeCmpErrata.mismatches) {
          rootCauses.push('evaluateGateDag_ignores_compensationRef');
        }
      }
      if (compCmpErrata && !compCmpErrata.exact_match && rootCauses.length === 0) {
        rootCauses.push('other_transform_or_geometry_mismatch');
      }
    }

    gateResults.push({
      folder: setFolder,
      gate_id: gateId,
      summary_gate_col: summaryGateName,
      id_alias_note: idAliasNote,
      gate_type_summary: row['Gate type'],
      dimensions_summary: row['Dimensions'],
      scale_summary: scaleStr,
      compensation_summary: compStr,
      expected_events_summary: Number(row['Events in']),
      expected_events_isac2013: exp.count,
      expected_events_errata_corrected: expErrata.count,
      isac2013_errata_differs_from_bioc_gml2: errataOverrideApplied,
      total_events: exp.total,
      parsed_present: Boolean(parsedGate),
      parsed_type: parsedGate?.type ?? null,
      parsed_compensation_ref: parsedGate?.compensationRef ?? null,
      parsed_coordinate_space: parsedGate?.coordinateSpace ?? null,
      parsed_channels:
        parsedGate && parsedGate.type !== 'boolean'
          ? [
              parsedGate.xChannel,
              ...(parsedGate.yChannel ? [parsedGate.yChannel] : []),
              ...((parsedGate.extraDimensions ?? []).map((d) => d.channel)),
            ]
          : null,
      native_as_is: {
        ok: nativeErr === null && parsedGate !== null,
        error: nativeErr,
        comparison_isac2013: nativeCmp,
        comparison_errata_corrected: nativeCmpErrata,
      },
      with_gate_comp_dispatch: {
        ok: compErr === null && parsedGate !== null,
        error: compErr,
        comparison_isac2013: compCmp,
        comparison_errata_corrected: compCmpErrata,
      },
      root_causes: rootCauses,
    });
  }

  return {
    folder: setFolder,
    fcs_file: fcsName,
    xml_file: xmlName,
    event_count: rawDs.eventCount,
    channel_count: rawDs.channels.length,
    fcs_has_spillover: Boolean(rawDs.spillover),
    parsed_gate_count: parsed.gates.length,
    parsed_transform_ids: Object.keys(parsed.transforms),
    parsed_ratio_transform_ids: Object.keys(parsed.ratioTransforms ?? {}),
    parsed_spillover_matrix_ids: (parsed.spilloverMatrices ?? []).map((s) => s.id),
    whole_dag_native_error: wholeDagNativeError,
    gates: gateResults,
  };
}

// 1. Run official 80-mask ISAC Gating-ML 2.0 compliance suite
const summaryRows = readCsvSummary(path.join(COMP_DIR, 'Summary.csv'));
const set1Rows = summaryRows.filter((r) => r['Folder'] === 'set 1');
const set2Rows = summaryRows.filter((r) => r['Folder'] === 'set 2');

const set1Res = evalSet('set 1', 'data1.fcs', 'gates1.xml', set1Rows);
const set2Res = evalSet('set 2', 'data2.fcs', 'gates2.xml', set2Rows);

// 2. Test FlowCyto's parseGatingMl silently dropping unlinked gates
const unlinkedXml = `<?xml version="1.0" encoding="UTF-8"?>
<gating:Gating-ML
  xmlns:gating="http://www.isac-net.org/std/Gating-ML/v2.0/gating"
  xmlns:data-type="http://www.isac-net.org/std/Gating-ML/v2.0/datatypes"
  xmlns:transforms="http://www.isac-net.org/std/Gating-ML/v2.0/transformations">
  <gating:RectangleGate gating:id="RootOK">
    <gating:dimension gating:compensation-ref="uncompensated" gating:min="10" gating:max="200">
      <data-type:fcs-dimension data-type:name="FSC-A"/>
    </gating:dimension>
  </gating:RectangleGate>
  <gating:RectangleGate gating:id="OrphanChild" gating:parent_id="MissingParentGate">
    <gating:dimension gating:compensation-ref="uncompensated" gating:min="50" gating:max="150">
      <data-type:fcs-dimension data-type:name="SSC-A"/>
    </gating:dimension>
  </gating:RectangleGate>
  <gating:BooleanGate gating:id="OrphanBool">
    <gating:and>
      <gating:gateReference gating:ref="RootOK"/>
      <gating:gateReference gating:ref="MissingRefGate"/>
    </gating:and>
  </gating:BooleanGate>
</gating:Gating-ML>`;
const unlinkedParsed = parseGatingMl(unlinkedXml);

// 3. Export representative workspaces via writeGatingMl for strict XSD validation
const exportCases = [
  {
    id: 'ws_uncompensated_all_gate_types',
    description: 'Uncompensated workspace with polygon, rectangle, range, ellipse, quadrant, boolean AND/OR/NOT gates and linear/logicle/arcsinh/log10 transforms',
    transforms: {
      'FSC-A': { type: 'linear', min: 0, max: 262144 },
      'SSC-A': { type: 'linear', min: 0, max: 262144 },
      'FL1-A': { type: 'logicle', T: 262144, W: 0.5, M: 4.5, A: 0 },
      'FL2-A': { type: 'arcsinh', cofactor: 150, min: -100, max: 262144 },
      'FL3-A': { type: 'log10', minDecade: 1, maxDecade: 5.5 },
    },
    gates: [
      {
        id: 'G_Poly',
        name: 'Lymphocytes',
        parentId: null,
        type: 'polygon',
        xChannel: 'FSC-A',
        yChannel: 'SSC-A',
        vertices: [[40000, 10000], [180000, 10000], [180000, 120000], [40000, 120000]],
        coordinateSpace: 'raw',
      },
      {
        id: 'G_Rect',
        name: 'Singlets',
        parentId: 'G_Poly',
        type: 'rectangle',
        xChannel: 'FSC-A',
        yChannel: 'SSC-A',
        xMin: 50000,
        xMax: 150000,
        yMin: 20000,
        yMax: 100000,
        coordinateSpace: 'raw',
      },
      {
        id: 'G_Range',
        name: 'CD3+',
        parentId: 'G_Rect',
        type: 'range',
        xChannel: 'FL1-A',
        min: 0.35,
        max: 0.95,
        coordinateSpace: 'display',
        xTransform: { type: 'logicle', T: 262144, W: 0.5, M: 4.5, A: 0 },
      },
      {
        id: 'G_Ellipse',
        name: 'CD4_CD8_Ellipse',
        parentId: 'G_Range',
        type: 'ellipse',
        xChannel: 'FL1-A',
        yChannel: 'FL2-A',
        cx: 0.5,
        cy: 0.5,
        rx: 0.2,
        ry: 0.15,
        angleRad: 0.3,
        coordinateSpace: 'display',
      },
      {
        id: 'G_Quad',
        name: 'CD4+CD8+',
        parentId: 'G_Range',
        type: 'quadrant',
        xChannel: 'FL1-A',
        yChannel: 'FL2-A',
        cx: 0.5,
        cy: 0.5,
        region: 'Q2',
        coordinateSpace: 'display',
      },
      {
        id: 'G_BoolAnd',
        name: 'Ellipse_AND_Quad',
        parentId: null,
        type: 'boolean',
        op: 'AND',
        refs: ['G_Ellipse', 'G_Quad'],
        coordinateSpace: 'raw',
      },
      {
        id: 'G_BoolNot',
        name: 'NOT_Ellipse',
        parentId: 'G_Range',
        type: 'boolean',
        op: 'NOT',
        refs: ['G_Ellipse'],
        coordinateSpace: 'raw',
      },
    ],
  },
  {
    id: 'ws_fcs_compensated',
    description: 'FCS-compensated workspace (compensationRef="FCS") with polygon, rectangle, ellipse, quadrant',
    transforms: {
      'FL1-A': { type: 'logicle', T: 262144, W: 0.5, M: 4.5, A: 0 },
      'FL2-A': { type: 'logicle', T: 262144, W: 0.5, M: 4.5, A: 0 },
    },
    gates: [
      {
        id: 'G_CompPoly',
        name: 'CompPoly',
        parentId: null,
        type: 'polygon',
        xChannel: 'FL1-A',
        yChannel: 'FL2-A',
        vertices: [[0.2, 0.2], [0.8, 0.2], [0.8, 0.8], [0.2, 0.8]],
        coordinateSpace: 'display',
        compensationRef: 'FCS',
      },
      {
        id: 'G_CompRect',
        name: 'CompRect',
        parentId: 'G_CompPoly',
        type: 'rectangle',
        xChannel: 'FL1-A',
        yChannel: 'FL2-A',
        xMin: 0.3,
        xMax: 0.7,
        yMin: 0.3,
        yMax: 0.7,
        coordinateSpace: 'display',
        compensationRef: 'FCS',
      },
    ],
  },
  {
    id: 'ws_custom_spillover_matrix',
    description: 'Custom spillover matrix workspace (compensationRef="MySpill") — tests whether writeGatingMl emits <transforms:spectrumMatrix> or leaves dangling compensation-ref',
    transforms: {
      'PE-A': { type: 'logicle', T: 262144, W: 0.5, M: 4.5, A: 0 },
      'APC-A': { type: 'logicle', T: 262144, W: 0.5, M: 4.5, A: 0 },
    },
    gates: [
      {
        id: 'G_CustomSpill',
        name: 'CustomSpillGate',
        parentId: null,
        type: 'rectangle',
        xChannel: 'PE-A',
        yChannel: 'APC-A',
        xMin: 0.2,
        xMax: 0.8,
        yMin: 0.2,
        yMax: 0.8,
        coordinateSpace: 'display',
        compensationRef: 'MySpill',
      },
    ],
  },
  {
    id: 'ws_roundtrip_isac_set1',
    description: 'Round-trip export of parseGatingMl(gates1.xml) via writeGatingMl',
    transforms: parseGatingMl(fs.readFileSync(path.join(COMP_DIR, 'set 1/gates1.xml'), 'utf8')).transforms,
    gates: parseGatingMl(fs.readFileSync(path.join(COMP_DIR, 'set 1/gates1.xml'), 'utf8')).gates,
  },
];

const exportedFiles = [];
for (const c of exportCases) {
  const xml = writeGatingMl(c.gates, c.transforms);
  const fp = path.join(EXPORT_DIR, `${c.id}.xml`);
  fs.writeFileSync(fp, xml, 'utf8');
  exportedFiles.push({
    id: c.id,
    description: c.description,
    xml_path: fp,
    gate_count: c.gates.length,
    byte_length: Buffer.byteLength(xml, 'utf8'),
  });
}

const out = {
  generated_at_utc: new Date().toISOString(),
  set1: set1Res,
  set2: set2Res,
  unlinked_gate_silent_drop_probe: {
    input_gate_ids: ['RootOK', 'OrphanChild', 'OrphanBool'],
    returned_gate_ids: unlinkedParsed.gates.map((g) => g.id),
    silently_dropped_ids: ['RootOK', 'OrphanChild', 'OrphanBool'].filter(
      (id) => !unlinkedParsed.gates.some((g) => g.id === id),
    ),
    threw_error: false,
  },
  exported_xml_cases: exportedFiles,
};

const outPath = path.join(OUT_DIR, 'test_b_ts_results.json');
fs.writeFileSync(outPath, JSON.stringify(out, null, 2));
console.log(`Wrote Test B TS results to ${outPath}`);
