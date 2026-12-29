import { describe, it, expect } from 'vitest';
import * as c from '@flowcyto/cyto-core';
import { generatePbmcStarterBundle } from '@flowcyto/cyto-data';
import { jobs } from '../src/workers/engine';
import { viewFor, adaptViewForSample } from '../src/store/workspaceStore';
import { linked, partition, replaceGate, quadrantLabels, mergeGates } from '../src/store/gates';
import { snapshot, viewKey } from '../src/store/model';
import { move } from '../src/components/plots/GateOverlay';
import { vectorFigure, pdfFigure } from '../src/workers/layout';

describe('studio worker kernels', () => {
  const study = jobs.fixture('pbmc');
  const { data, qc, gates } = study.samples[0];
  it('keeps cached gate counts identical to core and changes the QC denominator', () => {
    const result = jobs.evaluate(data, gates, qc.mask);
    const direct = c.evaluateGateDag(data, gates, { rootMask: qc.mask });
    expect(result.counts).toEqual(direct.counts);
    expect(result.counts.get('root')).toBe(qc.goodEvents);
    expect(qc.goodEvents).toBeGreaterThan(9500);
    expect(qc.goodEvents).toBeLessThan(11500);
    expect(qc.bins.filter((b) => b.flagged).length).toBeGreaterThanOrEqual(3);
    const rows = jobs.stats(data, gates, 'APC-A', qc.mask).rows;
    expect(rows.find((r) => r.gateId === 'ai_cd4_cm')?.parentCount).toBe(result.counts.get('ai_cd4_t'));
    expect(jobs.propose(data, study.samples[2].data).check?.fmoTotalCount).toBeGreaterThan(0);
  });
  it('retains native geometry across raw and transformed gates, including flipped corners', () => {
    const g = gates.find((g) => g.type === 'rectangle')!;
    const resized = move(g, 0, [0.99, 0.98]);
    const mixed: c.GateNode[] = [
      ...gates.filter((a) => a.id !== g.id),
      resized,
      {
        id: 'raw',
        parentId: g.id,
        name: 'raw',
        type: 'range',
        coordinateSpace: 'raw',
        min: 0,
        max: 80000,
        xChannel: 'FSC-A',
      },
      {
        id: 'log',
        parentId: null,
        name: 'log',
        type: 'range',
        xChannel: 'FSC-A',
        xTransform: { type: 'log10' },
        min: 0.1,
        max: 0.7,
      },
    ];
    expect(jobs.evaluate(data, mixed).counts).toEqual(c.evaluateGateDag(data, mixed).counts);
    expect(() => jobs.evaluate(data, [...gates, g])).toThrow();
  });
  it('round-trips workspace JSON and rebuilds the inverse for migrated matrices', () => {
    const upload = (name: string, s: string) => ({ name, bytes: new TextEncoder().encode(s) });
    const json = c.serializeWorkspaceJson(snapshot(study, 0));
    const opened = jobs.migrate([upload('file.flowcyto.json', json)], study, 0);
    expect(opened.study.samples[0].gates).toHaveLength(gates.length);
    const files = generatePbmcStarterBundle().files;
    const imported = jobs.migrate(
      [
        { name: 'sample.fcs', bytes: Object.values(files)[0] },
        upload(
          'matrix.csv',
          c.writeCompensationMatrixText(
            study.comp
              ? { channels: study.comp.channels, matrix: study.comp.spillover }
              : study.samples[0].raw.spillover!,
          ),
        ),
      ],
      study,
      0,
    );
    expect(imported.study.comp!.inverse[0][1]).toBeCloseTo(study.comp!.inverse[0][1], 5);
    expect(imported.study.samples[0].data.columns[3][42]).toBeCloseTo(data.columns[3][42], 2);
  });
  it('unmixes both ways and uses the same subsample for clustering and projection', () => {
    const aurora = jobs.fixture('spectral');
    const next = jobs.correct(aurora, { solver: 'nnls', af: false });
    const weighted = jobs.correct(aurora, { solver: 'wls', af: true });
    expect(weighted.model?.method).toBe('wls');
    expect(weighted.samples[0].data.columns.at(-1)!.every(Number.isFinite)).toBe(true);
    expect(weighted.samples[0].data.columns.at(-1)).not.toEqual(aurora.samples[0].data.columns.at(-1));
    expect(aurora.model?.detectors).toHaveLength(16);
    expect(next.model?.endmembers).toHaveLength(4);
    expect(next.samples[0].data.columns.at(-1)!.every((v) => v >= 0)).toBe(true);
    const { embedding, clusters } = jobs.dim(data, ['FITC-A', 'APC-A'], 100, 'pca', 'flowsom', qc.mask);
    expect(embedding.sampleIndices).toEqual(clusters.sampleIndices);
    expect(embedding.sampleIndices.every((i) => qc.mask[i] === 1)).toBe(true);
  });
  it('opens a stored ACS, an LMD chain and the built-in assay fixtures', () => {
    const small = c.parseFcs(Object.values(generatePbmcStarterBundle(150).files).at(0)!);
    const lmd = jobs.migrate(
      [{ name: 'sample.lmd', bytes: c.writeLmd([small], { includeFcs20Header: true }) }],
      study,
      0,
    );
    expect(lmd.study.samples[0].data.version).toBe('FCS3.0');
    expect(lmd.study.samples).toHaveLength(1);
    // 3-dataset LMD skips the FCS 2.0 compat copy and deduplicates genuine extra datasets cleanly
    const lmdMulti = jobs.migrate(
      [{ name: 'multi.lmd', bytes: c.writeLmd([small, small], { includeFcs20Header: true }) }],
      study,
      0,
    );
    expect(lmdMulti.study.samples).toHaveLength(2);
    expect(lmdMulti.study.samples.map((s) => s.fileName)).toEqual(['multi.lmd', 'multi #2.lmd']);
    const acs = jobs.migrate(
      [{ name: 'sample.acs', bytes: c.writeAcs({ 'sample.fcs': c.writeFcs(small) }) }],
      study,
      0,
    );
    expect(acs.study.samples[0].data.eventCount).toBe(150);
    const cycleProlif = jobs.stats(jobs.fixture('cycle').samples[0].data, [], 'PI-A').proliferation;
    expect(cycleProlif?.generations.length).toBeGreaterThanOrEqual(6);
    expect(cycleProlif?.generations.length).toBeLessThanOrEqual(10);
    expect(jobs.stats(jobs.fixture('beads').samples[0].data, [], 'PE-A').beads?.analytes).toHaveLength(6);
  });
  it('renders four distinct panels and valid PDF object offsets', () => {
    const panels = Array.from({ length: 4 }, (_, i) => ({
      ds: data,
      options: { xChannel: 'APC-A', title: 'Panel ' + i, width: 480, height: 380 },
    }));
    const svg = vectorFigure(panels);
    expect(svg.match(/<g id="panel-\d+"/g)).toHaveLength(4);
    expect(svg.match(/<svg\b/g)).toHaveLength(1);
    const pdf = new TextDecoder().decode(pdfFigure(panels));
    expect(pdf.match(/Panel [0-3]/g)).toHaveLength(4);
    expect(pdf.indexOf('xref')).toBe(Number(pdf.match(/startxref\n(\d+)/)?.[1]));
  });
  it('partitions each parent exactly once after any quadrant moves', () => {
    for (const sample of [study.samples[0], jobs.fixture('spectral').samples[0]]) {
      const original = sample.gates.find((g) => g.type === 'quadrant')!;
      for (const tree of [sample.gates, partition({ ...original, parentId: null, id: 'custom' })]) {
        for (const g of tree) {
          if (g.type !== 'quadrant') continue;
          const moved = replaceGate(tree, { ...g, cx: 0.34, cy: 0.58 });
          expect(
            mergeGates(tree, [{ ...g, cx: 0.34, cy: 0.58 }])
              .filter((a) => linked(g, a))
              .every((a) => a.type === 'quadrant' && a.cx === 0.34 && a.cy === 0.58),
          ).toBe(true);
          const siblings = moved.filter((a) => linked(g, a));
          expect(siblings).toHaveLength(4);
          const { counts, masks } = jobs.evaluate(sample.data, moved, sample.qc.mask);
          const parent = g.parentId ? masks.get(g.parentId)! : sample.qc.mask;
          expect(parent.every((v, i) => siblings.reduce((n, a) => n + masks.get(a.id)![i], 0) === v)).toBe(
            true,
          );
          expect(
            quadrantLabels(moved, g, (id) => counts.get(id ?? 'root')!).reduce(
              (n, x) => n + parseFloat(x.label),
              0,
            ),
          ).toBeCloseTo(100, 8);
        }
      }
    }
  });
  it('round-trips independent trees, sparse cluster membership, scales, layout and QC', () => {
    const name = 'Cluster_42';
    const { derived, channel, column } = jobs.promote(
      data,
      new Uint32Array([0, 1, 2]),
      new Int32Array([0, 1, 0]),
      name,
    );
    const parent: c.GateNode = {
      type: 'range',
      id: 'sampled',
      name: 'Subsample',
      parentId: null,
      xChannel: name,
      coordinateSpace: 'raw',
      min: -0.5,
      max: 1.5,
    };
    const child = { ...parent, id: 'promoted', name: 'Cluster 1', parentId: 'sampled', max: 0.5 };
    const samples = study.samples.slice();
    samples[0] = {
      ...samples[0],
      derived: [derived],
      data: { ...data, columns: [...data.columns, column], channels: [...data.channels, channel] },
      gates: [parent, child],
    };
    samples[1] = { ...samples[1], gates: [] };
    const view = viewFor(data);
    const layout = {
      view,
      panels: [{ title: 'Custom', sample: 0, histogram: false, gateId: 'promoted' }],
      marker: view.x,
      overlay: true,
      dark: false,
    };
    const ws = snapshot({ ...study, samples, layout }, 1, true, 'root', view);
    const json = c.serializeWorkspaceJson(c.parseWorkspaceJson(c.serializeWorkspaceJson(ws)));
    const result = jobs.migrate(
      [{ name: 'workspace.flowcyto.json', bytes: new TextEncoder().encode(json) }],
      jobs.fixture('cycle'),
      0,
    );
    expect(result.current).toBe(1);
    expect(result.study.restored?.exclude).toBe(true);
    expect(result.study.views?.[viewKey(1, 'root')]).toEqual(view);
    expect(result.study.layout).toEqual(layout);
    expect(result.study.samples[1].gates).toEqual([]);
    const reopened = result.study.samples[0];
    const counts = jobs.evaluate(reopened.data, reopened.gates).counts;
    expect(counts.get('promoted')).toBe(2);
    expect(counts.get('sampled')).toBe(3);
  });
  it('uses distinct non-Time axes with empty stains and the same QC counts in stats, batch and console', () => {
    const channels = ['Time', 'B', 'A'].map((name, i) => ({
      ...data.channels[i],
      name,
      stain: '',
      label: name,
    }));
    expect(viewFor({ ...data, channels })).toMatchObject({ x: 'B', y: 'A' });
    const stats = jobs.stats(data, gates, 'APC-A', qc.mask);
    const consoleRows = (
      jobs.repl(study, 0, 'stats {"channels":["APC-A"]}', true) as { stats: c.PopulationStats[] }
    ).stats;
    expect(consoleRows.map((r) => r.count)).toEqual(stats.rows.map((r) => r.count));
    const table = jobs.groupStats(study.samples, 'APC-A', true);
    expect(table.rows).toHaveLength(2);
    expect(table.rows[0][2]).toBe(stats.rows[0].channels['APC-A'].mean);
    expect(jobs.batchExport(table, 'prism')).toContain('MFI (APC-A)');
  });
  it('exports distinct, gated quadrant panels with identical titles', () => {
    const q1 = gates.find((g) => g.type === 'quadrant' && g.region === 'Q1')!;
    const q2 = gates.find((g) => g.type === 'quadrant' && g.region === 'Q2')!;
    const view = viewFor(data, q1);
    const layout = {
      marker: view.x,
      view,
      panels: [q1, q2].map((g) => ({ sample: 0, gateId: g.id, histogram: false, title: 'Same' })),
      dark: false,
      overlay: false,
    };
    const [a, b] = jobs.figure(study.samples, layout, false, 'preview').images!;
    expect(a).not.toEqual(b);
    expect(a).toContain('>Q1<');
    expect(b).toContain('>Q2<');
  });
  it('rejects non-event workspace files and incompatible panels in append mode without corrupting compensation', () => {
    const pbmcFiles = generatePbmcStarterBundle().files;
    const pbmcFcs = Object.values(pbmcFiles)[0];
    const wsp = c.writeWsp({
      samples: [
        {
          name: 'Donor1.fcs',
          gates,
          spillover: study.comp
            ? { channels: study.comp.channels, matrix: study.comp.spillover }
            : study.samples[0].raw.spillover,
          transforms: study.workspace.transforms,
        },
      ],
    });
    const localComp = jobs.migrate(
      [
        { name: 'Donor1.fcs', bytes: pbmcFcs },
        { name: 'study.wsp', bytes: new TextEncoder().encode(wsp) },
      ],
      study,
      0,
      undefined,
      'replace',
    ).study;
    expect(localComp.fixture).toBe('local');
    expect(localComp.comp).toBeDefined();

    // 1. WSP + FCS must be rejected in append mode
    expect(() =>
      jobs.migrate(
        [
          { name: 'Donor2.fcs', bytes: pbmcFcs },
          { name: 'study.wsp', bytes: new TextEncoder().encode(wsp) },
        ],
        localComp,
        0,
        undefined,
        'append',
      ),
    ).toThrow(/Add Samples only accepts \.fcs or \.lmd/i);

    // 2. Incompatible CyTOF panel must be rejected in append mode rather than clearing compensation
    const cytofStudy = jobs.fixture('cytof');
    const cytofBytes = c.writeFcs(cytofStudy.samples[0].raw);
    expect(() =>
      jobs.migrate([{ name: 'cytof.fcs', bytes: cytofBytes }], localComp, 0, undefined, 'append'),
    ).toThrow(/Cannot append incompatible panel/i);
    // Original compensated study remains untouched
    expect(localComp.comp).toBeDefined();
    expect(localComp.samples).toHaveLength(1);
  });

  it('handles mixed-panel ACS, non-gating XML, corrupt FCS, colliding basenames, ZIP order, and singular spillover gracefully', () => {
    const small = c.parseFcs(Object.values(generatePbmcStarterBundle(120).files)[0]);
    const validFcs = c.writeFcs(small);
    // Create a concatenated FJComp-* dataset whose channel names do not match the comp matrix
    const concatDs: c.FcsDataset = {
      ...small,
      sampleName: 'concat_1.fcs',
      channels: small.channels.map((ch, idx) =>
        idx >= 2 ? { ...ch, name: `FJComp-${ch.name}`, label: `FJComp-${ch.name}` } : ch,
      ),
    };
    const concatFcs = c.writeFcs(concatDs);
    const wsp = c.writeWsp({
      samples: [
        {
          name: 'valid.fcs',
          gates: gates.slice(0, 2),
          spillover: study.comp
            ? { channels: study.comp.channels, matrix: study.comp.spillover }
            : study.samples[0].raw.spillover,
          transforms: study.workspace.transforms,
        },
      ],
    });
    const acsMixed = c.writeAcs({
      'data/original/tube.fcs': validFcs,
      'data/preprocessed/tube.fcs': validFcs,
      'concat_1.fcs': concatFcs,
      'corrupt_tube.fcs': new Uint8Array([0x46, 0x43, 0x53, 0x33, 0x2e, 0x30]),
      'metadata.xml': new TextEncoder().encode('<ExperimentMetadata><Note>hello</Note></ExperimentMetadata>'),
      'study.wsp': new TextEncoder().encode(wsp),
    });
    const mig = jobs.migrate([{ name: 'mixed.acs', bytes: acsMixed }], study, 0, undefined, 'replace');
    expect(mig.study.samples).toHaveLength(3);
    expect(mig.study.samples.map((s) => s.fileName)).toEqual([
      'original - tube.fcs',
      'preprocessed - tube.fcs',
      'concat_1.fcs',
    ]);
    // Compensation applied to matching tubes, skipped safely on FJComp-* concat tube
    expect(mig.study.samples[0].data).not.toBe(mig.study.samples[0].raw);
    expect(mig.study.samples[2].data).toBe(mig.study.samples[2].raw);
    expect(mig.warnings.some((w) => /Skipped compensation.*concat_1/i.test(w))).toBe(true);
    expect(mig.warnings.some((w) => /Skipped non-gating XML/i.test(w))).toBe(true);
    expect(mig.warnings.some((w) => /corrupt_tube\.fcs/i.test(w))).toBe(true);

    // ZIP entry order: workspace.flowcyto.json BEFORE gating.xml must preserve comp matrices
    const wsWithComp = snapshot(
      { ...study, fixture: 'local', samples: [{ ...study.samples[0], raw: small, data: small, fileName: 'a.fcs' }] },
      0,
    );
    // Strip studioKey so it takes the non-restored workspace merge path too
    const wsPlain = {
      ...wsWithComp,
      provenance: [],
      gates: gates.slice(0, 2),
    };
    const gatingXml = c.writeGatingMl(gates.slice(0, 2));
    const acsOrdered = c.writeAcs({
      '01_workspace.flowcyto.json': new TextEncoder().encode(c.serializeWorkspaceJson(wsPlain)),
      '02_gating.xml': new TextEncoder().encode(gatingXml),
      'a.fcs': validFcs,
    });
    const ordMig = jobs.migrate([{ name: 'ordered.acs', bytes: acsOrdered }], study, 0, undefined, 'replace');
    expect(ordMig.study.comp).toBeDefined();
    expect(ordMig.study.workspace.compensationMatrices.length).toBeGreaterThan(0);

    // Singular spillover matrix in saved workspace warns instead of crashing import
    const singularWs = {
      ...wsPlain,
      compensationMatrices: [
        {
          id: 'sing',
          name: 'Singular',
          channels: ['FITC-A', 'PE-A'],
          spillover: [
            [1, 1],
            [1, 1],
          ],
          inverse: [
            [1, 0],
            [0, 1],
          ],
          conditionNumber: 1,
        },
      ],
    };
    const singMig = jobs.migrate(
      [
        { name: 'a.fcs', bytes: validFcs },
        { name: 'sing.flowcyto.json', bytes: new TextEncoder().encode(c.serializeWorkspaceJson(singularWs)) },
      ],
      study,
      0,
      undefined,
      'replace',
    );
    expect(singMig.study.comp).toBeUndefined();
    expect(singMig.study.samples[0].gates.length).toBe(2);
    expect(singMig.warnings.some((w) => /Skipped invalid compensation matrix/i.test(w))).toBe(true);
  });

  it('matches core evaluateGateDag with workspace.transforms, $TIMESTEP linear scaling, raw QC, filePath snapshot, and heterogeneous-range axis adaptation', () => {
    // 1. workspace.transforms parity
    const wsTransforms: Record<string, c.TransformSpec> = {
      'APC-A': { type: 'linear', min: 0, max: 262144 },
    };
    const rangeGate: c.GateNode = {
      id: 'g_ws_tx',
      parentId: null,
      name: 'APC+ ws tx',
      type: 'range',
      xChannel: 'APC-A',
      min: 0.05,
      max: 0.95,
    };
    const studioEv = jobs.evaluate(data, [rangeGate], undefined, wsTransforms);
    const coreEv = c.evaluateGateDag(data, [rangeGate], { transforms: wsTransforms });
    expect(studioEv.counts.get('g_ws_tx')).toBe(coreEv.counts.get('g_ws_tx'));
    // Must differ from default Logicle transform
    const defaultEv = jobs.evaluate(data, [rangeGate]);
    expect(studioEv.counts.get('g_ws_tx')).not.toBe(defaultEv.counts.get('g_ws_tx'));

    // 2. $TIMESTEP linear scaling parity (e.g. FlowKit Time flin max=72s with $TIMESTEP=0.01)
    const timeValues = new Float32Array(200);
    for (let i = 0; i < 200; i++) timeValues[i] = i * 30; // 0..5970 ticks -> 0..59.7s
    const timeDs: c.FcsDataset = {
      ...data,
      eventCount: 200,
      timestep: 0.01,
      channels: [
        { ...data.channels[0], index: 1, name: 'Time', stain: '', label: 'Time', range: 262144, isScatterOrTime: true },
        { ...data.channels[0], index: 2 },
      ],
      columns: [timeValues, data.columns[0].subarray(0, 200)],
    };
    const timeGate: c.GateNode = {
      id: 'g_time',
      parentId: null,
      name: 'Time',
      type: 'range',
      xChannel: 'Time',
      xTransform: { type: 'linear', min: 0, max: 72 },
      min: 0.1,
      max: 0.9,
    };
    expect(jobs.evaluate(timeDs, [timeGate]).counts.get('g_time')).toBe(
      c.evaluateGateDag(timeDs, [timeGate]).counts.get('g_time'),
    );
    expect(jobs.evaluate(timeDs, [timeGate]).counts.get('g_time')).toBeGreaterThan(100);

    // 3. Raw QC parity: sample.qc matches runTimeSeriesQc(sample.raw)
    expect(study.samples[0].qc.goodEvents).toBe(c.runTimeSeriesQc(study.samples[0].raw).goodEvents);

    // 4. snapshot() preserves samples[].filePath when present
    const withPathStudy = {
      ...study,
      samples: study.samples.map((s, i) => (i === 0 ? { ...s, filePath: '/abs/data/donor1.fcs' } : s)),
    };
    const snap = snapshot(withPathStudy, 0);
    expect(snap.samples[0].filePath).toBe('/abs/data/donor1.fcs');

    // 5. adaptViewForSample resets axis range when switching 10-bit (1024) -> 18-bit (262144)
    const ds10bit: c.FcsDataset = {
      ...data,
      channels: data.channels.map((ch) => ({ ...ch, range: 1024 })),
    };
    const ds18bit: c.FcsDataset = {
      ...data,
      channels: data.channels.map((ch) => ({ ...ch, range: 262144 })),
    };
    const v10 = viewFor(ds10bit);
    expect(v10.tx).toMatchObject({ type: 'linear', max: 1024 });
    const adapted = adaptViewForSample(v10, ds10bit, ds18bit);
    expect(adapted.tx).toMatchObject({ type: 'linear', max: 262144 });
    expect(adapted.ty).toMatchObject({ type: 'linear', max: 262144 });
    // Preserves custom transform when ranges match
    const custom18: typeof v10 = { ...adapted, tx: { type: 'arcsinh', cofactor: 150, min: -100, max: 262144 } };
    expect(adaptViewForSample(custom18, ds18bit, ds18bit)).toBe(custom18);
  });

  it('exports pre-gated and compensated/raw FCS 3.1 files for single sample and batch ZIP', () => {
    const sample = study.samples[0];
    const targetGate = sample.gates[0];
    expect(targetGate).toBeDefined();

    const ev = c.evaluateGateDag(sample.data, sample.gates, {
      transforms: study.workspace.transforms,
      rootMask: sample.qc.mask,
    });
    const expectedCount = ev.counts.get(targetGate.id)!;
    expect(expectedCount).toBeGreaterThan(0);
    expect(expectedCount).toBeLessThan(sample.raw.eventCount);

    // 1. Single-sample compensated + pre-gated FCS 3.1
    const singleComp = jobs.fcsExport(
      sample.data,
      sample.raw,
      sample.gates,
      study.workspace.transforms,
      sample.qc.mask,
      { gateId: targetGate.id, excludeQc: true, rawEvents: false, sampleLabel: sample.name },
    );
    expect(singleComp.eventCount).toBe(expectedCount);
    expect(singleComp.compensated).toBe(true);
    expect(singleComp.fileName.endsWith('.fcs')).toBe(true);
    const reparsedComp = c.parseFcs(singleComp.bytes);
    expect(reparsedComp.version).toBe('FCS3.1');
    expect(reparsedComp.dataType).toBe('F');
    expect(reparsedComp.eventCount).toBe(expectedCount);
    expect(reparsedComp.spillover).toBeUndefined();
    expect(reparsedComp.keywords.FLOWCYTO_COMPENSATED).toBe('true');
    expect(reparsedComp.keywords.FLOWCYTO_GATE).toBe(targetGate.name);
    expect(reparsedComp.keywords.FLOWCYTO_QC_FILTERED).toBe('true');

    // 2. Single-sample raw + pre-gated FCS 3.1 retains raw spillover
    const singleRaw = jobs.fcsExport(
      sample.data,
      sample.raw,
      sample.gates,
      study.workspace.transforms,
      sample.qc.mask,
      { gateId: targetGate.id, excludeQc: true, rawEvents: true, sampleLabel: sample.name },
    );
    expect(singleRaw.eventCount).toBe(expectedCount);
    expect(singleRaw.compensated).toBe(false);
    const reparsedRaw = c.parseFcs(singleRaw.bytes);
    expect(reparsedRaw.eventCount).toBe(expectedCount);
    expect(reparsedRaw.spillover).toBeDefined();

    // 3. Batch pre-gated + compensated ZIP across all biological samples
    const batchZip = jobs.batchFcsExport(study.samples, study.workspace.transforms, {
      gateId: targetGate.id,
      excludeQc: true,
      rawEvents: false,
    });
    const bioCount = study.samples.filter((sm) => sm.role === 'sample').length;
    expect(batchZip.sampleCount).toBe(bioCount);
    expect(batchZip.fileName.endsWith('.zip')).toBe(true);
    const archive = c.extractZipArchive(batchZip.bytes);
    const fcsEntries = Object.entries(archive).filter(([k]) => k.endsWith('.fcs'));
    expect(fcsEntries).toHaveLength(bioCount);
    for (const [, fcsBytes] of fcsEntries) {
      const ds = c.parseFcs(fcsBytes);
      expect(ds.eventCount).toBeGreaterThan(0);
      expect(ds.keywords.FLOWCYTO_COMPENSATED).toBe('true');
      expect(ds.keywords.FLOWCYTO_GATE).toBe(targetGate.name);
    }
  });
});
