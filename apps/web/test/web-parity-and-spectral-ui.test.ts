import { describe, it, expect } from 'vitest';
import * as c from '@flowcyto/cyto-core';
import * as d from '@flowcyto/cyto-data';
import { jobs } from '../src/workers/engine';
import { groupStats, python, fcsExport, batchFcsExport } from '../src/workers/exports';
import { figure } from '../src/workers/layout';
import { restoreStudio, studioState } from '../src/workers/restore';
import { snapshot } from '../src/store/model';
import { inferConditionFromText, isBaselineCondition } from '../src/store/sampleNaming';
import { isValidTransform } from '../src/components/GateInspector';
import { spectralColor } from '../src/components/CompensationEditor';
import { translateGate } from '../src/components/plots/GateOverlay';

describe('Web Studio cross-surface parity, CytoNorm persistence, and 78-detector spectral UI', () => {
  it('P0-R13-01: evaluates Gating-ML per-dimension compensation-ref with 0 XOR events and plots virtual fratio channels', () => {
    const N = 1000;
    const fl1 = new Float32Array(N);
    const fl2 = new Float32Array(N);
    let seed = 1337;
    const rand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 2 ** 32;
    };
    for (let i = 0; i < N; i++) {
      const true1 = i < 500 ? 100 + rand() * 300 : 8000 + rand() * 4000;
      const true2 = i % 2 === 0 ? 80 + rand() * 150 : 2500 + rand() * 1500;
      fl1[i] = true1 + 0.02 * true2;
      fl2[i] = true2 + 0.35 * true1;
    }

    const rawDs: c.FcsDataset = {
      version: 'FCS3.1',
      keywords: { $PAR: '2', $TOT: String(N), $FIL: 'gml_comp_ref.fcs' },
      channels: [
        {
          index: 1,
          name: 'FL1-A',
          stain: 'FITC',
          label: 'FITC (FL1-A)',
          range: 262144,
          bits: 32,
          amplification: [0, 0],
          gain: 1,
          isScatterOrTime: false,
        },
        {
          index: 2,
          name: 'FL2-A',
          stain: 'PE',
          label: 'PE (FL2-A)',
          range: 262144,
          bits: 32,
          amplification: [0, 0],
          gain: 1,
          isScatterOrTime: false,
        },
      ],
      columns: [fl1, fl2],
      eventCount: N,
      modality: 'conventional',
      spillover: {
        channels: ['FL1-A', 'FL2-A'],
        matrix: [
          [1.0, 0.35],
          [0.02, 1.0],
        ],
        sourceKeyword: '$SPILLOVER',
      },
      byteOrder: 'LE',
      dataType: 'F',
      delimiter: '/',
      sampleName: 'gml_comp_ref.fcs',
    };
    const fcsBytes = c.writeFcs(rawDs);
    const gmlXml = `<?xml version="1.0" encoding="UTF-8"?>
<gating:Gating-ML xmlns:gating="http://www.isac-net.org/std/Gating-ML/v2.0/gating"
  xmlns:transforms="http://www.isac-net.org/std/Gating-ML/v2.0/transformations"
  xmlns:data-type="http://www.isac-net.org/std/Gating-ML/v2.0/datatypes">
  <transforms:spectrumMatrix transforms:id="CompA">
    <transforms:fluorochromes>
      <data-type:fcs-dimension data-type:name="FL1-A"/>
      <data-type:fcs-dimension data-type:name="FL2-A"/>
    </transforms:fluorochromes>
    <transforms:detectors>
      <data-type:fcs-dimension data-type:name="FL1-A"/>
      <data-type:fcs-dimension data-type:name="FL2-A"/>
    </transforms:detectors>
    <transforms:spectrum><transforms:coefficient transforms:value="1"/><transforms:coefficient transforms:value="0.15"/></transforms:spectrum>
    <transforms:spectrum><transforms:coefficient transforms:value="0.02"/><transforms:coefficient transforms:value="1"/></transforms:spectrum>
  </transforms:spectrumMatrix>
  <transforms:spectrumMatrix transforms:id="CompB">
    <transforms:fluorochromes>
      <data-type:fcs-dimension data-type:name="FL1-A"/>
      <data-type:fcs-dimension data-type:name="FL2-A"/>
    </transforms:fluorochromes>
    <transforms:detectors>
      <data-type:fcs-dimension data-type:name="FL1-A"/>
      <data-type:fcs-dimension data-type:name="FL2-A"/>
    </transforms:detectors>
    <transforms:spectrum><transforms:coefficient transforms:value="1"/><transforms:coefficient transforms:value="0.60"/></transforms:spectrum>
    <transforms:spectrum><transforms:coefficient transforms:value="0.02"/><transforms:coefficient transforms:value="1"/></transforms:spectrum>
  </transforms:spectrumMatrix>
  <gating:RectangleGate gating:id="Gate_Uncomp">
    <gating:dimension gating:min="5000" gating:compensation-ref="uncompensated">
      <data-type:fcs-dimension data-type:name="FL1-A"/>
    </gating:dimension>
    <gating:dimension gating:max="3200" gating:compensation-ref="uncompensated">
      <data-type:fcs-dimension data-type:name="FL2-A"/>
    </gating:dimension>
  </gating:RectangleGate>
  <gating:RectangleGate gating:id="Gate_FCS">
    <gating:dimension gating:min="5000" gating:compensation-ref="FCS">
      <data-type:fcs-dimension data-type:name="FL1-A"/>
    </gating:dimension>
    <gating:dimension gating:max="2000" gating:compensation-ref="FCS">
      <data-type:fcs-dimension data-type:name="FL2-A"/>
    </gating:dimension>
  </gating:RectangleGate>
  <gating:RectangleGate gating:id="Gate_CompB">
    <gating:dimension gating:min="5000" gating:compensation-ref="CompB">
      <data-type:fcs-dimension data-type:name="FL1-A"/>
    </gating:dimension>
    <gating:dimension gating:max="2000" gating:compensation-ref="CompB">
      <data-type:fcs-dimension data-type:name="FL2-A"/>
    </gating:dimension>
  </gating:RectangleGate>
</gating:Gating-ML>`;

    const parsedGml = c.parseGatingMl(gmlXml);
    const parsedRaw = c.parseFcs(fcsBytes);
    const coreEv = c.evaluateGateDag(parsedRaw, parsedGml.gates, {
      transforms: parsedGml.transforms,
      compensationMatrices: parsedGml.spilloverMatrices,
      uncompensatedDataset: parsedRaw,
    });

    const base = jobs.fixture('pbmc');
    const imported = jobs.migrate(
      [
        { name: 'gml_comp_ref.fcs', bytes: fcsBytes },
        { name: 'gates.xml', bytes: new TextEncoder().encode(gmlXml) },
      ],
      base,
      0,
    ).study;
    const sample = imported.samples[0];
    const webEv = jobs.evaluate(
      sample.data,
      sample.gates,
      undefined,
      imported.workspace.transforms,
      {
        compensationMatrices: imported.workspace.compensationMatrices,
        unmixingModels: imported.workspace.unmixingModels,
        uncompensatedDataset: sample.raw,
      },
    );

    for (const gId of ['Gate_Uncomp', 'Gate_FCS', 'Gate_CompB']) {
      expect(webEv.counts.get(gId)).toBe(coreEv.counts.get(gId));
      const mCore = coreEv.masks.get(gId)!;
      const mWeb = webEv.masks.get(gId)!;
      let xor = 0;
      for (let i = 0; i < N; i++) if (mCore[i] !== mWeb[i]) xor++;
      expect(xor).toBe(0);
    }

    expect(webEv.counts.get('Gate_Uncomp')).toBe(45);
    expect(webEv.counts.get('Gate_FCS')).toBe(250);
    expect(webEv.counts.get('Gate_CompB')).toBe(500);

    // Virtual fratio(...) channels plot cleanly
    const plotRes = jobs.plot(sample.data, {
      x: 'fratio(FL1-A,FL2-A,1,0,0)',
      y: 'FL2-A',
      tx: { type: 'linear', min: 0, max: 10 },
      ty: { type: 'linear', min: 0, max: 262144 },
      type: 'density',
    });
    expect(plotRes.events).toBe(N);
    expect(plotRes.density).toBeDefined();
  });

  it('P0-R13-02: resolves per-sample .wsp sampleGates on import and writes top-level sampleGates on snapshot', () => {
    const bundle = d.generatePbmcStarterBundle(500);
    const fcs1 = bundle.files['PBMC_Healthy_Donor1.fcs'];
    const fcs2 = bundle.files['PBMC_Stimulated_Donor1.fcs'];
    const ds1 = c.parseFcs(fcs1);
    const ds2 = c.parseFcs(fcs2);

    const gateWide: c.GateNode = {
      id: 'g_fsc',
      name: 'Cells',
      parentId: null,
      type: 'range',
      xChannel: 'FSC-A',
      min: 20000,
      max: 250000,
      coordinateSpace: 'raw',
    };
    const gateTight: c.GateNode = {
      id: 'g_fsc',
      name: 'Cells',
      parentId: null,
      type: 'range',
      xChannel: 'FSC-A',
      min: 95000,
      max: 135000,
      coordinateSpace: 'raw',
    };

    const multiWsp = c.writeWsp({
      samples: [
        { name: 'PBMC_Healthy_Donor1.fcs', gates: [gateWide] },
        { name: 'PBMC_Stimulated_Donor1.fcs', gates: [gateTight] },
      ],
    });
    const migCore = c.migrateWorkspace({ fileName: 'multi.wsp', content: multiWsp, sourceType: 'wsp' });
    const coreS2 = c.resolveWorkspaceSampleGates(migCore.workspace, ds2, 'PBMC_Stimulated_Donor1.fcs');
    const coreS2Count = c.evaluateGateDag(ds2, coreS2.gates).counts.get(coreS2.gates[0].id)!;

    const base = jobs.fixture('pbmc');
    const webLoaded = jobs.migrate(
      [
        { name: 'PBMC_Healthy_Donor1.fcs', bytes: fcs1 },
        { name: 'PBMC_Stimulated_Donor1.fcs', bytes: fcs2 },
        { name: 'multi.wsp', bytes: new TextEncoder().encode(multiWsp) },
      ],
      base,
      0,
    ).study;
    const webS2Count = jobs.evaluate(webLoaded.samples[1].data, webLoaded.samples[1].gates).counts.get(
      webLoaded.samples[1].gates[0].id,
    )!;
    expect(webS2Count).toBe(coreS2Count);

    // Save while viewing Sample 1 (index = 1); CLI verify / resolveWorkspaceSampleGates on Sample 0 must match Web Studio
    const snap = snapshot(webLoaded, 1, false, webLoaded.samples[1].gates[0].id);
    const reparsed = c.parseWorkspaceJson(c.serializeWorkspaceJson(snap));
    expect(reparsed.sampleGates?.['0']).toBeDefined();
    expect(reparsed.sampleGates?.['1']).toBeDefined();
    const resolvedS0 = c.resolveWorkspaceSampleGates(reparsed, ds1, 'PBMC_Healthy_Donor1.fcs');
    expect(resolvedS0.usingSampleGates).toBe(true);
    const coreS0Count = c.evaluateGateDag(ds1, resolvedS0.gates).counts.get(resolvedS0.gates[0].id)!;
    const webS0Count = jobs.evaluate(webLoaded.samples[0].data, webLoaded.samples[0].gates).counts.get(
      webLoaded.samples[0].gates[0].id,
    )!;
    expect(coreS0Count).toBe(webS0Count);
  });

  it('P0-R13-03: threads workspace.transforms identically through stats, groupStats, figure, fmoCheck, and dim', () => {
    const study = jobs.fixture('pbmc');
    const wsTransforms: Record<string, c.TransformSpec> = {
      'APC-A': { type: 'linear', min: 0, max: 262144 },
    };
    const displayGate: c.GateNode = {
      id: 'g_apc_disp',
      name: 'APC Positive',
      parentId: null,
      type: 'range',
      xChannel: 'APC-A',
      min: 0.05,
      max: 0.95,
    };
    const customStudy = {
      ...study,
      workspace: { ...study.workspace, transforms: wsTransforms },
      samples: study.samples.map((s) => ({ ...s, gates: [displayGate] })),
    };
    const s0 = customStudy.samples[0];

    const singleRow = jobs
      .stats(s0.data, s0.gates, 'APC-A', undefined, wsTransforms)
      .rows.find((r) => r.gateId === 'g_apc_disp')!;
    const batchTbl = groupStats(customStudy.samples, 'APC-A', false, wsTransforms);
    const pctCol = batchTbl.headers.indexOf('APC Positive % Parent');
    const mfiCol = batchTbl.headers.indexOf('APC Positive MFI (APC-A)');
    expect(pctCol).toBeGreaterThan(0);
    expect(mfiCol).toBeGreaterThan(0);
    expect(Number((batchTbl.rows[0][pctCol] as number).toFixed(2))).toBe(
      Number(singleRow.pctParent!.toFixed(2)),
    );
    expect(Number((batchTbl.rows[0][mfiCol] as number).toFixed(2))).toBe(
      Number(singleRow.channels['APC-A'].mean.toFixed(2)),
    );

    const figSvg = figure(
      customStudy.samples,
      {
        marker: 'APC-A',
        overlay: false,
        dark: false,
        view: {
          x: 'APC-A',
          y: 'FSC-A',
          tx: wsTransforms['APC-A'],
          ty: { type: 'linear', min: 0, max: 262144 },
          type: 'histogram',
        },
        panels: [{ title: 'P1', sample: 0, gateId: 'g_apc_disp', histogram: true }],
      },
      false,
      'preview',
      { transforms: wsTransforms },
    ).images![0];
    expect(figSvg).toContain(`${singleRow.pctParent!.toFixed(1)}%`);

    const fmoSample = customStudy.samples.find((s) => s.role === 'fmo')!;
    const fmoRes = jobs.fmoCheck(fmoSample.data, 'BV605-A', [displayGate], 'g_apc_disp', undefined, wsTransforms);
    const expectedFmoCount = c.evaluateGateDag(fmoSample.data, [displayGate], { transforms: wsTransforms }).counts.get(
      'g_apc_disp',
    );
    expect(fmoRes?.eventCount).toBe(expectedFmoCount);

    // dim accepts workspace.transforms and alters PCA projection vs default Logicle
    const dimDefault = jobs.dim(s0.data, ['APC-A', 'FITC-A'], 200, 'pca', 'flowsom');
    const dimLinear = jobs.dim(s0.data, ['APC-A', 'FITC-A'], 200, 'pca', 'flowsom', undefined, wsTransforms);
    expect(dimLinear.embedding.embedding[0]).not.toEqual(dimDefault.embedding.embedding[0]);
  });

  it('P0-R13-04: excludes ephemeral Cluster_* gates from top-level workspace.gates while preserving Web Studio restore', () => {
    const study = jobs.fixture('pbmc');
    const s0 = study.samples[0];
    const { derived, channel, column } = jobs.promote(
      s0.data,
      new Uint32Array([0, 1, 2, 3, 4]),
      new Int32Array([0, 1, 0, 1, 0]),
      'Cluster_999',
    );
    const gSampled: c.GateNode = {
      id: 'Cluster_999_sample',
      name: 'flowsom subsample',
      type: 'range',
      xChannel: 'Cluster_999',
      min: -0.5,
      max: 1.5,
      parentId: null,
      coordinateSpace: 'raw',
    };
    const gCluster: c.GateNode = {
      id: 'Cluster_999',
      name: 'C1 · FlowSOM (frozen)',
      type: 'range',
      xChannel: 'Cluster_999',
      min: -0.5,
      max: 0.5,
      parentId: 'Cluster_999_sample',
      coordinateSpace: 'raw',
    };
    const nextStudy = {
      ...study,
      samples: study.samples.map((sm, idx) =>
        idx === 0
          ? {
              ...sm,
              derived: [derived],
              data: { ...sm.data, channels: [...sm.data.channels, channel], columns: [...sm.data.columns, column] },
              gates: [...sm.gates.slice(0, 1), gSampled, gCluster],
            }
          : sm,
      ),
    };
    const snap = snapshot(nextStudy, 0, false, 'Cluster_999');
    // Top-level workspace.gates and sampleGates must not contain Cluster_999 so CLI/MCP never crashes
    expect(snap.gates.some((g) => g.id.startsWith('Cluster_999'))).toBe(false);
    expect(snap.sampleGates?.['0']?.some((g) => g.id.startsWith('Cluster_999'))).toBe(false);
    expect(() => c.evaluateGateDag(s0.data, snap.gates, { transforms: snap.transforms })).not.toThrow();

    // Web Studio restore still recovers Cluster_999 intact on the active sample
    const parsed = c.parseWorkspaceJson(c.serializeWorkspaceJson(snap));
    const reopened = restoreStudio(study, parsed, studioState(parsed)!);
    expect(reopened.samples[0].gates.some((g) => g.id === 'Cluster_999')).toBe(true);
    expect(jobs.evaluate(reopened.samples[0].data, reopened.samples[0].gates).counts.get('Cluster_999')).toBe(3);

    // Cohort promotion above 5,000 events (e.g. 6,000 events) is accepted without truncation
    const idx6k = Uint32Array.from({ length: 6000 }, (_, i) => i);
    const cls6k = Int32Array.from({ length: 6000 }, (_, i) => i % 4);
    expect(() => jobs.promote(s0.data, idx6k, cls6k, 'Cluster_6000')).not.toThrow();
  });

  it('P0-R13-05: persists CytoNorm alignment (0-event drift), all compensation matrices, and multi-dataset removeSample reopen', () => {
    const study = jobs.fixture('pbmc');
    const s0Raw = study.samples[0].raw;
    // Shift raw APC-A before compensation so both pre-save and post-reopen share the exact raw -> comp -> CytoNorm pipeline
    const s1RawShifted: c.FcsDataset = {
      ...study.samples[1].raw,
      sampleName: 's1.fcs',
      keywords: { ...study.samples[1].raw.keywords, $FIL: 's1.fcs' },
      columns: study.samples[1].raw.columns.map((col, idx) =>
        study.samples[1].raw.channels[idx].name === 'APC-A'
          ? Float32Array.from(col, (v) => v * 3.5 + 800)
          : col,
      ),
    };
    const s0Comp = c.applyCompensation(s0Raw, study.comp!);
    const s1Comp = c.applyCompensation(s1RawShifted, study.comp!);
    const cytoModel = c.fitCytoNormModel({
      anchorControlsByBatch: { 'Batch 1': s0Comp, 'Batch 2': s1Comp },
      channels: ['APC-A', 'FITC-A'],
      transforms: study.workspace.transforms,
      numClusters: 3,
      seed: 42,
    });
    const alignedS1 = c.applyCytoNorm(s1Comp, 'Batch 2', cytoModel);
    const apcGate: c.GateNode = {
      id: 'g_apc_norm',
      name: 'APC+',
      parentId: null,
      type: 'range',
      xChannel: 'APC-A',
      min: 2000,
      max: 262144,
      coordinateSpace: 'raw',
    };
    const countBeforeSave = jobs.evaluate(alignedS1.dataset, [apcGate]).counts.get('g_apc_norm')!;

    const secondComp = c.buildCompensationMatrix(
      { channels: study.comp!.channels, matrix: study.comp!.spillover },
      'comp_panel_2',
      'Panel 2 Matrix',
    );
    const localStudy = {
      ...study,
      fixture: 'local' as const,
      workspace: {
        ...study.workspace,
        compensationMatrices: [study.comp!, secondComp],
        batchNormModels: [{ id: 'cn_1', name: 'BatchModel', model: cytoModel }],
      },
      samples: [
        { ...study.samples[0], raw: s0Raw, data: s0Comp, gates: [apcGate], fileName: 's0.fcs' },
        {
          ...study.samples[1],
          raw: s1RawShifted,
          data: alignedS1.dataset,
          cytoNorm: { modelId: 'cn_1', batchId: 'Batch 2' },
          gates: [apcGate],
          fileName: 's1.fcs',
        },
      ],
    };
    const snapped = snapshot(localStudy, 1);
    expect(snapped.compensationMatrices).toHaveLength(2);

    const cytoJson = c.serializeWorkspaceJson(snapped);
    const reopened = jobs.migrate(
      [
        { name: 's0.fcs', bytes: c.writeFcs(s0Raw) },
        { name: 's1.fcs', bytes: c.writeFcs(s1RawShifted) },
        { name: 'cyto.flowcyto.json', bytes: new TextEncoder().encode(cytoJson) },
      ],
      study,
      0,
    ).study;
    const countAfterReopen = jobs.evaluate(reopened.samples[1].data, reopened.samples[1].gates).counts.get(
      'g_apc_norm',
    )!;
    expect(countAfterReopen).toBe(countBeforeSave);
    expect(reopened.samples[1].cytoNorm).toEqual({ modelId: 'cn_1', batchId: 'Batch 2' });
    expect(reopened.workspace.compensationMatrices).toHaveLength(2);

    // Multi-dataset LMD reopen after removing 1 dataset must succeed cleanly without throwing "Unexpected samples"
    const small1 = c.parseFcs(Object.values(d.generatePbmcStarterBundle(100).files)[0]);
    const small2 = c.parseFcs(Object.values(d.generatePbmcStarterBundle(120).files)[1]);
    const multiLmdBytes = c.writeLmd([small1, small2], { includeFcs20Header: true });
    const lmdLoaded = jobs.migrate([{ name: 'multi.lmd', bytes: multiLmdBytes }], study, 0).study;
    expect(lmdLoaded.samples).toHaveLength(2);
    const keptSample = lmdLoaded.samples[0];
    const afterRemove = {
      ...lmdLoaded,
      samples: [keptSample],
      removedEventKeys: [lmdLoaded.samples[1].eventKey!],
    };
    const lmdSnapJson = c.serializeWorkspaceJson(snapshot(afterRemove, 0));
    const lmdReopened = jobs.migrate(
      [
        { name: 'multi.lmd', bytes: multiLmdBytes },
        { name: 'after-remove.flowcyto.json', bytes: new TextEncoder().encode(lmdSnapJson) },
      ],
      study,
      0,
    );
    expect(lmdReopened.study.samples).toHaveLength(1);
    expect(lmdReopened.study.samples[0].raw.eventCount).toBe(keptSample.raw.eventCount);
    expect(lmdReopened.study.samples[0].eventKey).toBe(keptSample.eventKey);

    // Renamed $FIL-less file on disk matches unambiguously via exact IEEE-754 eventKey
    const noFilKeywords = { ...small1.keywords };
    delete noFilKeywords.$FIL;
    const noFilBytes = c.writeFcs({ ...small1, sampleName: 'orig_no_fil.fcs', keywords: noFilKeywords });
    const noFilLoaded = jobs.migrate([{ name: 'orig_no_fil.fcs', bytes: noFilBytes }], study, 0).study;
    const noFilSnap = c.serializeWorkspaceJson(snapshot(noFilLoaded, 0));
    const renamedReopen = jobs.migrate(
      [
        { name: 'renamed_on_disk.fcs', bytes: noFilBytes },
        { name: 'ws.flowcyto.json', bytes: new TextEncoder().encode(noFilSnap) },
      ],
      study,
      0,
    );
    expect(renamedReopen.study.samples).toHaveLength(1);
    expect(renamedReopen.study.samples[0].eventKey).toBe(noFilLoaded.samples[0].eventKey);
  });

  it('P0-R11-3 & P1-R13-07 & P1-R11-3: auto-loads embedded 78-detector spectralModel, toggles AF without controls, clears model on raw, and colors all endmembers', () => {
    const detectors = Array.from({ length: 78 }, (_, i) => `Det${i + 1}-A`);
    const endmembers = ['M1', 'M2', 'M3', 'M4', 'M5', 'M6', 'Autofluorescence-A'];
    const signatures = detectors.map((_, dIdx) =>
      endmembers.map((__, fIdx) => Math.exp(-0.5 * ((dIdx - (8 + fIdx * 10)) / 3.5) ** 2)),
    );
    const model78 = c.buildSpectralUnmixingModel({
      id: 's8_78',
      name: '78-Detector S8',
      detectors,
      endmembers,
      signatures,
      method: 'ols',
    });

    // Cyclic palette must produce defined colors for every endmember >= 6
    const palette = endmembers.map((_, j) => spectralColor(j));
    expect(palette.every((col) => typeof col === 'string' && col.startsWith('#'))).toBe(true);
    expect(new Set(palette).size).toBe(endmembers.length);

    // Raw FCS carrying embedded $UNMIXING rectangular spectral model auto-loads into Spectral Unmixing mode
    const raw78: c.FcsDataset = {
      version: 'FCS3.1',
      keywords: {
        $PAR: '78',
        $TOT: '12',
        $UNMIXING: [
          String(endmembers.length),
          String(detectors.length),
          ...endmembers,
          ...detectors,
          ...endmembers.flatMap((_, fIdx) => detectors.map((__, dIdx) => signatures[dIdx][fIdx].toFixed(6))),
        ].join(','),
      },
      channels: detectors.map((name, i) => ({
        index: i + 1,
        name,
        stain: '',
        label: name,
        range: 262144,
        bits: 32,
        amplification: [0, 0],
        gain: 1,
        isScatterOrTime: false,
      })),
      columns: detectors.map((_, dIdx) => Float32Array.from({ length: 12 }, (__, e) => 100 + dIdx * 5 + e * 20)),
      eventCount: 12,
      modality: 'spectral',
      byteOrder: 'LE',
      dataType: 'F',
      delimiter: '/',
      sampleName: 'embedded_s8.fcs',
    };
    const fcsBytes = c.writeFcs(raw78);
    const reparsed = c.parseFcs(fcsBytes);
    expect(reparsed.spectralModel).toBeDefined();

    const base = jobs.fixture('pbmc');
    const autoLoaded = jobs.migrate([{ name: 'embedded_s8.fcs', bytes: fcsBytes }], base, 0);
    expect(autoLoaded.study.model).toBeDefined();
    expect(autoLoaded.study.model!.detectors).toHaveLength(78);
    expect(autoLoaded.study.model!.endmembers).toHaveLength(7);
    expect(autoLoaded.study.workspace.unmixingModels).toHaveLength(1);

    // Toggling AF off then back on works without single-stain control tubes
    const afOff = jobs.correct(autoLoaded.study, { af: false, solver: 'ols' });
    expect(afOff.model?.includeAutofluorescence).toBe(false);
    expect(afOff.model?.endmembers).toHaveLength(6);
    const afBackOn = jobs.correct(afOff, { af: true, solver: 'nnls' });
    expect(afBackOn.model?.includeAutofluorescence).toBe(true);
    expect(afBackOn.model?.method).toBe('nnls');
    expect(afBackOn.model?.endmembers).toHaveLength(7);

    // action === 'raw' clears both comp and model
    const rawReset = jobs.correct(afBackOn, 'raw');
    expect(rawReset.comp).toBeUndefined();
    expect(rawReset.model).toBeUndefined();

    // mergeWorkspaceCandidate preserves unmixingModels across multi-file / ACS migration
    const wsWithModel = c.createEmptyWorkspace('S8');
    wsWithModel.unmixingModels = [model78];
    const gmlOnly = c.writeGatingMl([]);
    const mergedMig = jobs.migrate(
      [
        { name: 'sample.fcs', bytes: fcsBytes },
        { name: '01_ws.flowcyto.json', bytes: new TextEncoder().encode(c.serializeWorkspaceJson(wsWithModel)) },
        { name: '02_gates.xml', bytes: new TextEncoder().encode(gmlOnly) },
      ],
      base,
      0,
    );
    expect(mergedMig.study.workspace.unmixingModels).toHaveLength(1);
    expect(mergedMig.study.model?.detectors).toHaveLength(78);
  });

  it('P1-R13-06, P1-R13-08 & P1-R13-09: fixes condition inference, Notion arms, hyperlog bounds/ticks/drag, and exports', () => {
    // 1. Condition inference: zero baseline-to-treatment arm inversions
    const expectedBaselines: Record<string, string> = {
      'Unstimulated_Donor1.fcs': 'Control',
      'Non_Stimulated_Donor1.fcs': 'Control',
      'Non-Stimulated_Donor1.fcs': 'Control',
      'Un-Stimulated_Donor1.fcs': 'Control',
      'Non-Treated_Donor1.fcs': 'Control',
      'DMSO_Treated_Donor1.fcs': 'Vehicle',
      'Vehicle_Treated_Donor1.fcs': 'Vehicle',
      'Patient_01_Healthy.fcs': 'Healthy',
      'Patient_02_Vehicle.fcs': 'Vehicle',
      'Wild_Type_Donor1.fcs': 'Control',
      'Placebo_Donor1.fcs': 'Control',
      'Unstim1_Donor1.fcs': 'Control',
      'Ctrl1_Donor1.fcs': 'Control',
    };
    for (const [name, expected] of Object.entries(expectedBaselines)) {
      const cond = inferConditionFromText(name);
      expect(cond).toBe(expected);
      expect(isBaselineCondition(cond)).toBe(true);
    }
    expect(inferConditionFromText('Stim1_Donor1.fcs')).toBe('Stimulated');
    expect(isBaselineCondition('Stimulated')).toBe(false);

    // 2. Notion report splits donor-ordered cohort by condition (Control vs Stimulated), not Donor 1 vs Donor 2
    const bundle = d.generatePbmcStarterBundle(200);
    const ctrlBytes = bundle.files['PBMC_Healthy_Donor1.fcs'];
    const stimBytes = bundle.files['PBMC_Stimulated_Donor1.fcs'];
    const fourStudy = jobs.migrate(
      [
        { name: 'Donor1_Control.fcs', bytes: ctrlBytes },
        { name: 'Donor1_Stimulated.fcs', bytes: stimBytes },
        { name: 'Donor2_Control.fcs', bytes: ctrlBytes },
        { name: 'Donor2_Stimulated.fcs', bytes: stimBytes },
      ],
      jobs.fixture('pbmc'),
      0,
    ).study;
    const gate: c.GateNode = {
      id: 'g1',
      name: 'Cells',
      parentId: null,
      type: 'range',
      xChannel: 'FSC-A',
      min: 50000,
      max: 250000,
      coordinateSpace: 'raw',
    };
    const withGate = { ...fourStudy, samples: fourStudy.samples.map((s) => ({ ...s, gates: [gate] })) };
    const notionRep = jobs.notionReport(withGate, 0, { includeComparison: true });
    expect(notionRep.markdown).toContain('Baseline (Donor1_Control, Donor2_Control)');
    expect(notionRep.markdown).toContain('Treatment (Donor1_Stimulated, Donor2_Stimulated)');

    // 3. Hyperlog boundary 2*W === M, W = 0.01, ticks (-10^1 and T=1), and raw-gate body drag preservation
    expect(isValidTransform({ type: 'hyperlog', T: 10000, W: 2, M: 4, A: 0 })).toBe(true);
    expect(isValidTransform({ type: 'hyperlog', T: 1000, W: 0.01, M: 4, A: 1 })).toBe(true);
    const table9Ticks = c.generateAxisTicks({ type: 'hyperlog', T: 1000, W: 1, M: 4, A: 0 }).filter((t) => t.major);
    expect(table9Ticks.some((t) => t.value === -10)).toBe(true);
    const smallTTicks = c.generateAxisTicks({ type: 'hyperlog', T: 1, W: 0.5, M: 4.5, A: 0 }).filter((t) => t.major);
    expect(smallTTicks.length).toBeGreaterThan(2);

    const hyperSpec: c.TransformSpec = { type: 'hyperlog', T: 262144, W: 0.5, M: 4.5, A: 0 };
    const rawRect: Extract<c.GateNode, { type: 'rectangle' }> = {
      id: 'raw_gml_rect',
      name: 'GML Rect',
      parentId: null,
      type: 'rectangle',
      xChannel: 'FL1-A',
      yChannel: 'FL2-A',
      coordinateSpace: 'raw',
      xMin: 100,
      xMax: 1000,
      yMin: 100,
      yMax: 1000,
    };
    const mapHyper = ([x, y]: [number, number], rev = false): [number, number] =>
      rev
        ? [c.inverseTransformValue(x, hyperSpec), c.inverseTransformValue(y, hyperSpec)]
        : [c.forwardTransformValue(x, hyperSpec), c.forwardTransformValue(y, hyperSpec)];
    const widthBefore = mapHyper([rawRect.xMax, 0])[0] - mapHyper([rawRect.xMin, 0])[0];
    const fromSaved: [number, number] = [500, 500];
    const toSaved = mapHyper([mapHyper(fromSaved)[0] + 0.25, mapHyper(fromSaved)[1]], true);
    const dragged = translateGate(rawRect, fromSaved, toSaved, undefined, mapHyper) as Extract<
      c.GateNode,
      { type: 'rectangle' }
    >;
    const widthAfter = mapHyper([dragged.xMax, 0])[0] - mapHyper([dragged.xMin, 0])[0];
    expect(widthAfter).toBeCloseTo(widthBefore, 5);

    // 4. Exports: python() ZIP parity, batchFcsExport gate skipping + accurate naming, fcsExport extraDatasets stripping
    const study = jobs.fixture('pbmc');
    const editedMatrix = study.comp!.spillover.map((row, i) =>
      row.map((v, j) => (i === 0 && j === 1 ? 0.45 : v)),
    );
    const editedComp = c.buildCompensationMatrix(
      { channels: study.comp!.channels, matrix: editedMatrix },
      'edited',
      'Edited',
    );
    const restudied = jobs.correct(study, editedComp);
    const pyZip = python(
      restudied.samples[0].data,
      restudied.samples[0].raw,
      c.writeWsp({
        samples: [
          {
            name: restudied.samples[0].raw.sampleName,
            gates: restudied.samples[0].gates,
          },
        ],
      }),
    );
    const pyFiles = c.extractZipArchive(pyZip);
    const exportedPyFcs = c.parseFcs(pyFiles['sample.fcs']);
    const csvLines = new TextDecoder().decode(pyFiles['events.csv']).trim().split('\n');
    const peIdx = csvLines[0].split(',').indexOf(editedComp.channels[1]);
    const csvVal = Number(csvLines[1].split(',')[peIdx]);
    const fcsVal = exportedPyFcs.columns[c.resolveChannelIndex(exportedPyFcs, editedComp.channels[1])][0];
    expect(fcsVal).toBeCloseTo(csvVal, 1);
    expect(exportedPyFcs.keywords.FLOWCYTO_COMPENSATED).toBe('true');

    // batchFcsExport skips samples missing requested gateId with warning
    const cohort = [study.samples[0], { ...study.samples[1], gates: [] }];
    const batchRes = batchFcsExport(cohort, study.workspace.transforms, { gateId: 'ai_cd4_t' });
    expect(batchRes.sampleCount).toBe(1);
    expect(batchRes.skippedSamples).toHaveLength(1);
    expect(batchRes.warnings.length).toBeGreaterThan(0);

    // fcsExport strips extraDatasets on All Events compensated export & avoids false _comp on raw + Cluster_*
    const chained = c.parseFcs(c.writeMultiDatasetFcs([study.samples[0].raw, study.samples[1].raw]));
    const compChained = c.applyCompensation(chained, study.comp!);
    const allExp = fcsExport(compChained, chained, [], {}, null, { sampleLabel: 'Sample1' });
    const reparsedAll = c.parseFcs(allExp.bytes);
    expect(reparsedAll.extraDatasets ?? []).toHaveLength(0);

    const rawStudy = jobs.correct(study, 'raw');
    const rawBatch = batchFcsExport(rawStudy.samples.slice(0, 2), {}, { rawEvents: false });
    expect(rawBatch.fileName).toBe('flowcyto-fcs.zip');
    const rawSm = rawStudy.samples[0];
    const promoted = jobs.promote(rawSm.data, new Uint32Array([0, 1]), new Int32Array([0, 1]), 'Cluster_1');
    const rawWithCluster: c.FcsDataset = {
      ...rawSm.data,
      channels: [...rawSm.data.channels, promoted.channel],
      columns: [...rawSm.data.columns, promoted.column],
    };
    const rawClusterExp = fcsExport(rawWithCluster, rawSm.raw, [], {}, null, { rawEvents: false });
    expect(rawClusterExp.compensated).toBe(false);
    expect(rawClusterExp.fileName).not.toContain('_comp');
  });
});
