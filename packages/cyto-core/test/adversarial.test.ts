import {
  BUILTIN_FLUOROPHORES,
  BUILTIN_GATING_TEMPLATES,
  mergeFluorophorePacks,
  mergeGatingTemplates,
  parseCustomFluorophoresPack,
  parseCustomTemplatesPack,
  SeededRng,
} from '@flowcyto/cyto-data';
import { describe, expect, it } from 'vitest';
import {
  applyGateTemplate,
  bin2D,
  buildCompensationMatrix,
  computePopulationStats,
  computeStainIndex,
  evaluateGateDag,
  exportPrismPzfx,
  exportStatsTable,
  invertMatrix,
  parseFcs,
  type FcsDataset,
  type GateNode,
} from '../src/index.js';

describe('Adversarial scientific, codec, and numerical edge cases', () => {
  it('(a) handles 250,000-event columnar Float32Array 512x512 2D binning and gating mask stability', () => {
    const n = 250_000;
    const rng = new SeededRng(250000);
    const fsc = new Float32Array(n);
    const ssc = new Float32Array(n);
    const cd3 = new Float32Array(n);

    for (let i = 0; i < n; i++) {
      fsc[i] = Math.max(0, Math.min(262144, rng.normal(120000, 35000)));
      ssc[i] = Math.max(0, Math.min(262144, rng.normal(55000, 22000)));
      cd3[i] = i % 2 === 0 ? rng.logNormal(18000, 0.3) : rng.normal(80, 40);
    }

    const ds: FcsDataset = {
      version: 'FCS3.1',
      keywords: { $PAR: '3', $TOT: String(n) },
      channels: [
        {
          index: 1,
          name: 'FSC-A',
          stain: 'FSC-A',
          label: 'FSC-A',
          range: 262144,
          bits: 32,
          amplification: [0, 0],
          gain: 1,
          isScatterOrTime: true,
        },
        {
          index: 2,
          name: 'SSC-A',
          stain: 'SSC-A',
          label: 'SSC-A',
          range: 262144,
          bits: 32,
          amplification: [0, 0],
          gain: 1,
          isScatterOrTime: true,
        },
        {
          index: 3,
          name: 'FITC-A',
          stain: 'CD3',
          label: 'CD3 (FITC-A)',
          range: 262144,
          bits: 32,
          amplification: [0, 0],
          gain: 1,
          isScatterOrTime: false,
        },
      ],
      columns: [fsc, ssc, cd3],
      eventCount: n,
      modality: 'conventional',
      byteOrder: 'LE',
      dataType: 'F',
      delimiter: '/',
      sampleName: 'Stress250k.fcs',
    };

    const binned = bin2D(fsc, ssc, null, {
      bins: 512,
      xTransform: { type: 'linear', min: 0, max: 262144 },
      yTransform: { type: 'linear', min: 0, max: 262144 },
    });
    expect(binned.counts).toBeInstanceOf(Uint32Array);
    expect(binned.counts.length).toBe(512 * 512);
    expect(binned.totalPlotted).toBe(n);
    let binSum = 0;
    for (let i = 0; i < binned.counts.length; i++) binSum += binned.counts[i];
    expect(binSum).toBe(n);

    const gates: GateNode[] = [
      {
        id: 'cells',
        name: 'Cells',
        parentId: null,
        type: 'polygon',
        xChannel: 'FSC-A',
        yChannel: 'SSC-A',
        vertices: [
          [0.15, 0.02],
          [0.95, 0.02],
          [0.95, 0.85],
          [0.15, 0.85],
        ],
        coordinateSpace: 'display',
      },
      {
        id: 'cd3_pos',
        name: 'CD3+',
        parentId: 'cells',
        type: 'range',
        xChannel: 'FITC-A',
        min: 0.45,
        max: 1.0,
        coordinateSpace: 'display',
      },
      {
        id: 'cd3_neg',
        name: 'CD3-',
        parentId: 'cells',
        type: 'boolean',
        op: 'NOT',
        refs: ['cd3_pos'],
      },
    ];

    const ev = evaluateGateDag(ds, gates);
    const cellsMask = ev.masks.get('cells')!;
    expect(cellsMask).toBeInstanceOf(Uint8Array);
    expect(cellsMask.length).toBe(n);
    // Partition conservation: CD3+ + CD3- === Cells
    expect(ev.counts.get('cd3_pos')! + ev.counts.get('cd3_neg')!).toBe(ev.counts.get('cells')!);
    expect(ev.counts.get('cells')!).toBeGreaterThan(200_000);
  });

  it('(b) decodes FCS 2.0 big-endian 16-bit integer data with $PnE log-decade amplification', () => {
    // Construct a standards-compliant FCS 2.0 big-endian 16-bit integer file from scratch:
    // Channel 1: linear FSC ($P1E=0,0, $P1R=1024, $P1B=16)
    // Channel 2: 4-decade log FL1 ($P2E=4,1, $P2R=1024, $P2B=16) -> 1 * 10^(4 * raw / 1024)
    // Channel 3: 4-decade log FL2 ($P3E=4,0.1, $P3R=1024, $P3B=16) -> 0.1 * 10^(4 * raw / 1024)
    const rawEvents: Array<[number, number, number]> = [
      [500, 0, 0], // raw=0 -> 1.0 and 0.1
      [750, 256, 512], // 256/1024*4 = 1 -> 10.0; 512/1024*4 = 2 -> 0.1*100 = 10.0
      [1000, 768, 1023], // 768/1024*4 = 3 -> 1000.0; 1023/1024*4 ≈ 3.996 -> ~991.05
    ];

    const textStr =
      '/$PAR/3/$TOT/3/$DATATYPE/I/$MODE/L/$BYTEORD/2,1/' +
      '$P1N/FSC/$P1B/16/$P1R/1024/$P1E/0,0/' +
      '$P2N/FL1/$P2B/16/$P2R/1024/$P2E/4,1/' +
      '$P3N/FL2/$P3B/16/$P3R/1024/$P3E/4,0.1/';
    const enc = new TextEncoder();
    const textBytes = enc.encode(textStr);
    const textStart = 58;
    const textEnd = textStart + textBytes.length - 1;
    const dataStart = textEnd + 1;
    const dataLen = rawEvents.length * 3 * 2;
    const dataEnd = dataStart + dataLen - 1;

    const pad8 = (v: number) => String(v).padStart(8, ' ');
    const header = enc.encode(
      'FCS2.0    ' + pad8(textStart) + pad8(textEnd) + pad8(dataStart) + pad8(dataEnd) + pad8(0) + pad8(0),
    );
    const buf = new Uint8Array(dataStart + dataLen);
    buf.set(header, 0);
    buf.set(textBytes, textStart);

    const view = new DataView(buf.buffer, dataStart, dataLen);
    let off = 0;
    for (const [c0, c1, c2] of rawEvents) {
      view.setUint16(off, c0, false); // Big-Endian!
      view.setUint16(off + 2, c1, false);
      view.setUint16(off + 4, c2, false);
      off += 6;
    }

    const parsed = parseFcs(buf);
    expect(parsed.version).toBe('FCS2.0');
    expect(parsed.byteOrder).toBe('BE');
    expect(parsed.dataType).toBe('I');
    expect(parsed.eventCount).toBe(3);

    // Channel 1 (linear)
    expect(parsed.columns[0][0]).toBe(500);
    expect(parsed.columns[0][2]).toBe(1000);
    // Channel 2 ($P2E=4,1)
    expect(parsed.columns[1][0]).toBeCloseTo(1.0, 4);
    expect(parsed.columns[1][1]).toBeCloseTo(10.0, 4);
    expect(parsed.columns[1][2]).toBeCloseTo(1000.0, 2);
    // Channel 3 ($P3E=4,0.1)
    expect(parsed.columns[2][0]).toBeCloseTo(0.1, 4);
    expect(parsed.columns[2][1]).toBeCloseTo(10.0, 4);
    expect(parsed.columns[2][2]).toBeCloseTo(0.1 * Math.pow(10, (4 * 1023) / 1024), 1);
  });

  it('(c) rejects malformed and truncated FCS buffers with descriptive errors', () => {
    const enc = new TextEncoder();

    // Too short (< 58 bytes)
    expect(() => parseFcs(enc.encode('FCS3.1'))).toThrow(/Invalid FCS header offset/i);

    // Invalid version magic
    expect(() => parseFcs(enc.encode('NOTFCS' + ' '.repeat(100)))).toThrow(
      /Unsupported or invalid FCS version/i,
    );

    // Out-of-bounds TEXT offsets
    const badTextHdr = enc.encode(
      'FCS3.1    ' + '     256' + '    9999' + '   10000' + '   10010' + '       0' + '       0' + ' '.repeat(30),
    );
    expect(() => parseFcs(badTextHdr)).toThrow(/Invalid FCS TEXT offsets/i);

    // Truncated DATA segment (claims 100 events x 2 float32 = 800 bytes, only 8 bytes provided)
    const textBytes = enc.encode('/$PAR/2/$TOT/100/$DATATYPE/F/$BYTEORD/1,2,3,4/$P1N/A/$P2N/B/');
    const tStart = 58;
    const tEnd = tStart + textBytes.length - 1;
    const dStart = tEnd + 1;
    const pad8 = (v: number) => String(v).padStart(8, ' ');
    const truncHdr = enc.encode(
      'FCS3.1    ' + pad8(tStart) + pad8(tEnd) + pad8(dStart) + pad8(dStart + 799) + pad8(0) + pad8(0),
    );
    const truncBuf = new Uint8Array(dStart + 8);
    truncBuf.set(truncHdr, 0);
    truncBuf.set(textBytes, tStart);
    expect(() => parseFcs(truncBuf)).toThrow(/Truncated FCS DATA segment/i);
  });

  it('(d) throws descriptive errors on singular or rank-deficient spillover matrices', () => {
    const singular = [
      [1.0, 0.5, 0.2],
      [1.0, 0.5, 0.2], // identical row -> rank-deficient
      [0.0, 0.0, 1.0],
    ];
    expect(() => invertMatrix(singular)).toThrow(/singular/i);
    expect(() =>
      buildCompensationMatrix({ channels: ['A', 'B', 'C'], matrix: singular }),
    ).toThrow(/singular/i);

    const nearSingular = [
      [1.0, 1.0],
      [1.0, 1.0 + 1e-15],
    ];
    expect(() => invertMatrix(nearSingular)).toThrow(/singular/i);
  });

  it('(e) detects and rejects cyclic gate DAGs (self-loop, 3-node cycle, boolean cycle)', () => {
    const ds: FcsDataset = {
      version: 'FCS3.1',
      keywords: { $PAR: '1', $TOT: '5' },
      channels: [
        {
          index: 1,
          name: 'X',
          stain: 'X',
          label: 'X',
          range: 100,
          bits: 32,
          amplification: [0, 0],
          gain: 1,
          isScatterOrTime: true,
        },
      ],
      columns: [new Float32Array([10, 20, 30, 40, 50])],
      eventCount: 5,
      modality: 'conventional',
      byteOrder: 'LE',
      dataType: 'F',
      delimiter: '/',
      sampleName: 'Cycle.fcs',
    };

    // Self-loop
    expect(() =>
      evaluateGateDag(ds, [
        { id: 'self', name: 'Self', parentId: 'self', type: 'range', xChannel: 'X', min: 0, max: 1 },
      ]),
    ).toThrow(/Cycle detected/);

    // 3-node parent cycle A -> B -> C -> A
    expect(() =>
      evaluateGateDag(ds, [
        { id: 'a', name: 'A', parentId: 'c', type: 'range', xChannel: 'X', min: 0, max: 1 },
        { id: 'b', name: 'B', parentId: 'a', type: 'range', xChannel: 'X', min: 0, max: 1 },
        { id: 'c', name: 'C', parentId: 'b', type: 'range', xChannel: 'X', min: 0, max: 1 },
      ]),
    ).toThrow(/Cycle detected/);

    // Boolean mutual reference cycle
    expect(() =>
      evaluateGateDag(ds, [
        { id: 'b1', name: 'B1', parentId: null, type: 'boolean', op: 'AND', refs: ['b2'] },
        { id: 'b2', name: 'B2', parentId: null, type: 'boolean', op: 'OR', refs: ['b1'] },
      ]),
    ).toThrow(/Cycle detected/);
  });

  it('(f) returns NaN (not fake zeros) for undefined 0-event empty gate statistics and blank CSV/Prism cells', () => {
    const ds: FcsDataset = {
      version: 'FCS3.1',
      keywords: { $PAR: '2', $TOT: '20' },
      channels: [
        {
          index: 1,
          name: 'FSC-A',
          stain: 'FSC-A',
          label: 'FSC-A',
          range: 1000,
          bits: 32,
          amplification: [0, 0],
          gain: 1,
          isScatterOrTime: true,
        },
        {
          index: 2,
          name: 'FITC-A',
          stain: 'CD3',
          label: 'CD3',
          range: 1000,
          bits: 32,
          amplification: [0, 0],
          gain: 1,
          isScatterOrTime: false,
        },
      ],
      columns: [
        Float32Array.from({ length: 20 }, (_, i) => i * 10),
        Float32Array.from({ length: 20 }, (_, i) => i * 5),
      ],
      eventCount: 20,
      modality: 'conventional',
      byteOrder: 'LE',
      dataType: 'F',
      delimiter: '/',
      sampleName: 'EmptyGateTest.fcs',
    };

    const emptyGates: GateNode[] = [
      {
        id: 'empty_parent',
        name: 'Impossible Gate',
        parentId: null,
        type: 'range',
        xChannel: 'FSC-A',
        min: 5000,
        max: 9000,
        coordinateSpace: 'raw',
      },
      {
        id: 'empty_child',
        name: 'Child of Empty',
        parentId: 'empty_parent',
        type: 'range',
        xChannel: 'FITC-A',
        min: 0,
        max: 1000,
        coordinateSpace: 'raw',
      },
    ];

    const stats = computePopulationStats(ds, emptyGates);
    // P0-FC-6: empty_parent has non-zero parent (root) -> pctParent === 0 & estimable === true,
    // while empty_child has parentCount === 0 -> pctParent === null & estimable === false (never fake 0%)!
    const emptyParentSt = stats.find((s) => s.gateId === 'empty_parent')!;
    const emptyChildSt = stats.find((s) => s.gateId === 'empty_child')!;
    expect(emptyParentSt.count).toBe(0);
    expect(emptyParentSt.estimable).toBe(true);
    expect(emptyParentSt.pctParent).toBe(0);
    expect(emptyParentSt.pctTotal).toBe(0);
    expect(emptyChildSt.count).toBe(0);
    expect(emptyChildSt.parentCount).toBe(0);
    expect(emptyChildSt.estimable).toBe(false);
    expect(emptyChildSt.pctParent).toBeNull();
    expect(emptyChildSt.pctTotal).toBe(0);

    for (const st of stats.slice(1)) {
      expect(st.count).toBe(0);
      expect(st.maskDigest).toMatch(/^[0-9a-f]{64}$/);
      for (const ch of Object.values(st.channels)) {
        for (const metric of [
          ch.mean,
          ch.gMFI,
          ch.median,
          ch.sd,
          ch.rSD,
          ch.cv,
          ch.rCV,
          ch.p5,
          ch.p25,
          ch.p75,
          ch.p95,
        ]) {
          expect(Number.isNaN(metric)).toBe(true);
        }
      }
    }

    // Exported CSV/TSV must emit empty cells (never "0" or "NaN") for 0-event channel stats
    const csv = exportStatsTable(stats, 'csv', ds.sampleName);
    expect(csv).not.toContain('NaN');
    const emptyRow = csv.trim().split('\n')[2];
    const cols = emptyRow.split(',');
    // Trailing 8 columns = 2 channels x (MFI, gMFI, Median, rSD) must all be empty strings
    expect(cols.slice(-8)).toEqual(['', '', '', '', '', '', '', '']);

    // Prism export must never emit "NaN"
    const pzfx = exportPrismPzfx([{ groupName: 'G1', samples: [{ sampleName: ds.sampleName, stats }] }]);
    expect(pzfx).not.toContain('NaN');

    const emptyMask = new Uint8Array(20);
    const nonEmptyMask = new Uint8Array(20).fill(1);
    expect(Number.isNaN(computeStainIndex(ds.columns[1], emptyMask, emptyMask))).toBe(true);
    expect(Number.isNaN(computeStainIndex(ds.columns[1], nonEmptyMask, emptyMask))).toBe(true);
    expect(Number.isNaN(computeStainIndex(ds.columns[1], emptyMask, nonEmptyMask))).toBe(true);
  });

  it('(g) parses, validates, merges, and executes custom .flowcyto/templates.json & fluorophores.json packs', () => {
    const customTemplates = parseCustomTemplatesPack(
      JSON.stringify({
        templates: [
          {
            id: 'custom-car-t',
            name: 'CAR-T QC Panel',
            version: '2.0.0',
            modality: 'conventional',
            description: 'Custom CAR-T gating pack',
            recommendedTransform: 'logicle',
            steps: [
              {
                id: 'ct_cells',
                name: 'Cells',
                parentId: null,
                xMarker: 'FSC-A',
                yMarker: 'SSC-A',
                gateType: 'polygon',
                description: 'Scatter gate',
              },
              {
                id: 'ct_t',
                name: 'CD3+ T',
                parentId: 'ct_cells',
                xMarker: 'CD3',
                gateType: 'range',
                description: 'CD3+ T cells',
              },
            ],
          },
        ],
      }),
    );

    const mergedT = mergeGatingTemplates(customTemplates);
    expect(mergedT.length).toBe(BUILTIN_GATING_TEMPLATES.length + 1);
    expect(mergedT.some((t) => t.id === 'custom-car-t')).toBe(true);

    const customFluors = parseCustomFluorophoresPack(
      JSON.stringify({
        fluorophores: [
          {
            id: 'NovaFluorB530',
            name: 'NovaFluor Blue 530',
            aliases: ['NFB530'],
            exMaxNm: 496,
            emMaxNm: 530,
            recommendedLaserNm: 488,
            colorHex: '#22c55e',
            stainIndex: 'bright',
            emissionSpectrum: BUILTIN_FLUOROPHORES[0].emissionSpectrum,
            excitationSpectrum: BUILTIN_FLUOROPHORES[0].excitationSpectrum,
          },
        ],
      }),
    );
    const mergedF = mergeFluorophorePacks(customFluors);
    expect(mergedF.length).toBe(BUILTIN_FLUOROPHORES.length + 1);

    // Apply custom template pack to synthetic dataset
    const ds: FcsDataset = {
      version: 'FCS3.1',
      keywords: { $PAR: '3', $TOT: '100' },
      channels: [
        { index: 1, name: 'FSC-A', stain: 'FSC-A', label: 'FSC-A', range: 262144, bits: 32, amplification: [0, 0], gain: 1, isScatterOrTime: true },
        { index: 2, name: 'SSC-A', stain: 'SSC-A', label: 'SSC-A', range: 262144, bits: 32, amplification: [0, 0], gain: 1, isScatterOrTime: true },
        { index: 3, name: 'FITC-A', stain: 'CD3', label: 'CD3', range: 262144, bits: 32, amplification: [0, 0], gain: 1, isScatterOrTime: false },
      ],
      columns: [
        Float32Array.from({ length: 100 }, () => 120000),
        Float32Array.from({ length: 100 }, () => 40000),
        Float32Array.from({ length: 100 }, (_, i) => (i < 50 ? 50 : 25000)),
      ],
      eventCount: 100,
      modality: 'conventional',
      byteOrder: 'LE',
      dataType: 'F',
      delimiter: '/',
      sampleName: 'CarT.fcs',
    };
    const applied = applyGateTemplate(ds, customTemplates[0]);
    expect(applied.gates).toHaveLength(2);
    expect(applied.skippedSteps).toHaveLength(0);
    expect(applied.evaluation.counts.get('ct_t')).toBeGreaterThan(30);

    // Reject malformed JSON pack
    expect(() => parseCustomTemplatesPack('{not valid json')).toThrow(/Failed to parse/);
    expect(() => parseCustomFluorophoresPack({ wrongKey: [] })).toThrow(/Invalid custom fluorophores pack/);
  });
});
