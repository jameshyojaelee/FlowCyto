import { describe, expect, it } from 'vitest';
import {
  analyzeStudy,
  classifySampleRole,
  diagnosePanel,
} from '../src/agentic.js';
import {
  analyzeCellCycle,
  analyzeMultiplexBeads,
  analyzeProliferation,
} from '../src/assays.js';
import { parseAcs } from '../src/codecs/acs.js';
import { exportPrismPzfx, exportPrismTablesPzfx } from '../src/codecs/export.js';
import { parseGatingMl, writeGatingMl } from '../src/codecs/gatingml.js';
import { buildNotionBlockTree, exportNotionMarkdown } from '../src/codecs/notion.js';
import { createEmptyWorkspace } from '../src/codecs/workspace.js';
import { buildCompensationMatrix } from '../src/compensation.js';
import { runFlowSom, runPca } from '../src/dimred.js';
import {
  evaluateGateDag,
  proposeGatingStrategy,
  resolveChannelIndex,
} from '../src/gating.js';
import { CYTO_TOOLS, type CytoToolContext } from '../src/tools.js';
import type { ChannelMeta, FcsDataset, GateNode, TransformSpec } from '../src/types.js';
import { verifyGatingReproducibility } from '../src/verify.js';

function makeRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function makeGaussian(rng: () => number): () => number {
  let spare: number | null = null;
  return () => {
    if (spare !== null) {
      const v = spare;
      spare = null;
      return v;
    }
    const u1 = Math.max(1e-12, rng());
    const u2 = rng();
    const r = Math.sqrt(-2 * Math.log(u1));
    const theta = 2 * Math.PI * u2;
    spare = r * Math.sin(theta);
    return r * Math.cos(theta);
  };
}

function makeDataset(
  specs: Array<{
    name: string;
    stain?: string;
    range?: number;
    isScatterOrTime?: boolean;
  }>,
  columns: Float32Array[],
  opts: {
    sampleName?: string;
    modality?: FcsDataset['modality'];
    keywords?: Record<string, string>;
  } = {},
): FcsDataset {
  const eventCount = columns[0]?.length ?? 0;
  const channels: ChannelMeta[] = specs.map((s, i) => ({
    index: i + 1,
    name: s.name,
    stain: s.stain ?? '',
    label: s.stain ? `${s.name} (${s.stain})` : s.name,
    range: s.range ?? 262144,
    bits: 32,
    gain: 1,
    amplification: [0, 0],
    display: s.isScatterOrTime ? 'LIN' : 'LOG',
    isScatterOrTime: s.isScatterOrTime ?? false,
  }));
  return {
    version: 'FCS3.1',
    sampleName: opts.sampleName ?? 'synthetic.fcs',
    modality: opts.modality ?? 'conventional',
    eventCount,
    channels,
    columns,
    keywords: opts.keywords ?? {},
  };
}

describe('Gating, Bio-Modality, Assay, Agentic, Tools & Export Stress Regressions', () => {
  describe('gating.ts: ISAC Gating-ML 2.0 extensions (GateExt)', () => {
    it('supports halfOpenMax on Range and Rectangle while preserving inclusive default', () => {
      const x = new Float32Array([10, 20, 50, 80, 90]);
      const y = new Float32Array([5, 10, 15, 20, 25]);
      const ds = makeDataset(
        [
          { name: 'Time', isScatterOrTime: true, range: 100 },
          { name: 'FSC-A', isScatterOrTime: true, range: 100 },
        ],
        [x, y],
      );

      const rangeInclusive: GateNode = {
        id: 'r_inc',
        name: 'Range Inclusive',
        parentId: null,
        type: 'range',
        xChannel: 'Time',
        min: 20,
        max: 80,
        coordinateSpace: 'raw',
      };
      const rangeHalfOpen = {
        ...rangeInclusive,
        id: 'r_ho',
        halfOpenMax: true,
      } as GateNode;

      const rectInclusive: GateNode = {
        id: 'rect_inc',
        name: 'Rect Inclusive',
        parentId: null,
        type: 'rectangle',
        xChannel: 'Time',
        yChannel: 'FSC-A',
        xMin: 20,
        xMax: 80,
        yMin: 10,
        yMax: 20,
        coordinateSpace: 'raw',
      };
      const rectHalfOpen = {
        ...rectInclusive,
        id: 'rect_ho',
        halfOpenMax: true,
      } as GateNode;

      const res = evaluateGateDag(ds, [rangeInclusive, rangeHalfOpen, rectInclusive, rectHalfOpen]);
      expect(res.counts.get('r_inc')).toBe(3); // 20, 50, 80
      expect(res.counts.get('r_ho')).toBe(2); // 20, 50 (excludes 80)
      expect(res.counts.get('rect_inc')).toBe(3); // (20,10), (50,15), (80,20)
      expect(res.counts.get('rect_ho')).toBe(2); // excludes (80,20)
    });

    it('supports complement:true within parentMask', () => {
      const x = new Float32Array([1, 2, 3, 4, 5, 6]);
      const ds = makeDataset([{ name: 'X', isScatterOrTime: true, range: 10 }], [x]);
      const parent: GateNode = {
        id: 'p',
        name: 'Parent',
        parentId: null,
        type: 'range',
        xChannel: 'X',
        min: 2,
        max: 5,
        coordinateSpace: 'raw',
      };
      const childComp = {
        id: 'c_comp',
        name: 'Child Complement',
        parentId: 'p',
        type: 'range',
        xChannel: 'X',
        min: 3,
        max: 4,
        coordinateSpace: 'raw',
        complement: true,
      } as GateNode;

      const res = evaluateGateDag(ds, [parent, childComp]);
      expect(res.counts.get('p')).toBe(4); // 2,3,4,5
      expect(res.counts.get('c_comp')).toBe(2); // 2,5 (complement within parent, NOT 1 or 6)
      expect(Array.from(res.masks.get('c_comp')!)).toEqual([0, 1, 0, 0, 1, 0]);
    });

    it('supports 3D/4D extraDimensions with boundMin/boundMax clipping', () => {
      const c1 = new Float32Array([5, 5, 5, 5]);
      const c2 = new Float32Array([5, 5, 5, 5]);
      const c3 = new Float32Array([1, 10, 50, 100]);
      const c4 = new Float32Array([-20, 5, 5, 5]);
      const ds = makeDataset(
        [
          { name: 'C1', isScatterOrTime: true, range: 100 },
          { name: 'C2', isScatterOrTime: true, range: 100 },
          { name: 'C3', isScatterOrTime: true, range: 100 },
          { name: 'C4', isScatterOrTime: true, range: 100 },
        ],
        [c1, c2, c3, c4],
      );

      const gate4d = {
        id: 'cube_4d',
        name: '4D Hypercube',
        parentId: null,
        type: 'rectangle',
        xChannel: 'C1',
        yChannel: 'C2',
        xMin: 0,
        xMax: 10,
        yMin: 0,
        yMax: 10,
        coordinateSpace: 'raw',
        extraDimensions: [
          { channel: 'C3', min: 10, max: 60 },
          { channel: 'C4', min: 0, max: 10, boundMin: 0 }, // clamps -20 -> 0 so idx 0 would pass C4 but fails C3
        ],
      } as GateNode;

      const res = evaluateGateDag(ds, [gate4d]);
      expect(res.counts.get('cube_4d')).toBe(2); // indices 1 (c3=10) and 2 (c3=50)
      expect(Array.from(res.masks.get('cube_4d')!)).toEqual([0, 1, 1, 0]);
    });

    it('supports 3D ndEllipsoid with correlated covariance matrix', () => {
      // Mean (0,0,0), cov = [[4, 1, 0], [1, 4, 0], [0, 0, 9]], distanceSquare = 1
      // At (0,0,0): q = 0 <= 1 (IN)
      // At (0,0,3): q = 9/9 = 1 <= 1 (IN)
      // At (0,0,3.1): q = 9.61/9 > 1 (OUT)
      // At (2,2,0): inv([[4,1],[1,4]]) = (1/15)[[4,-1],[-1,4]], q = (1/15)*(4*4 - 8 + 4*4) = 24/15 = 1.6 > 1 (OUT)
      // At (1,1,0): q = (1/15)*(4 - 2 + 4) = 6/15 = 0.4 <= 1 (IN)
      const x = new Float32Array([0, 0, 0, 2, 1]);
      const y = new Float32Array([0, 0, 0, 2, 1]);
      const z = new Float32Array([0, 3, 3.1, 0, 0]);
      const ds = makeDataset(
        [
          { name: 'X', isScatterOrTime: true, range: 10 },
          { name: 'Y', isScatterOrTime: true, range: 10 },
          { name: 'Z', isScatterOrTime: true, range: 10 },
        ],
        [x, y, z],
      );

      const ell3d = {
        id: 'ell3d',
        name: '3D Ellipsoid',
        parentId: null,
        type: 'ellipse',
        xChannel: 'X',
        yChannel: 'Y',
        cx: 0,
        cy: 0,
        rx: 1,
        ry: 1,
        angleRad: 0,
        coordinateSpace: 'raw',
        ndEllipsoid: {
          channels: ['X', 'Y', 'Z'],
          mean: [0, 0, 0],
          covariance: [
            [4, 1, 0],
            [1, 4, 0],
            [0, 0, 9],
          ],
          distanceSquare: 1,
        },
      } as GateNode;

      const res = evaluateGateDag(ds, [ell3d]);
      expect(res.counts.get('ell3d')).toBe(3);
      expect(Array.from(res.masks.get('ell3d')!)).toEqual([1, 1, 0, 0, 1]);
    });
  });

  describe('gating.ts & agentic.ts: prototype-pollution channel name safety', () => {
    it('handles __proto__ and constructor channel names without crash or roundtrip drift', () => {
      const n = 200;
      const rng = makeRng(7);
      const colProto = new Float32Array(n);
      const colCtor = new Float32Array(n);
      const colToStr = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        colProto[i] = i < 100 ? 500 + rng() * 200 : 50000 + rng() * 10000;
        colCtor[i] = i < 100 ? 300 + rng() * 100 : 60000 + rng() * 10000;
        colToStr[i] = 10000 + rng() * 5000;
      }
      const ds = makeDataset(
        [
          { name: '__proto__', range: 262144 },
          { name: 'constructor', range: 262144 },
          { name: 'toString', range: 262144 },
        ],
        [colProto, colCtor, colToStr],
      );

      // Plain {} transforms must behave identically to Object.create(null) for __proto__
      const gate: GateNode = {
        id: 'g_proto',
        name: 'Proto Positive',
        parentId: null,
        type: 'range',
        xChannel: '__proto__',
        min: 0.4,
        max: 1.0,
        coordinateSpace: 'display',
      };
      const evPlain = evaluateGateDag(ds, [gate], { transforms: {} });
      const evNullProto = evaluateGateDag(ds, [gate], {
        transforms: Object.create(null) as Record<string, TransformSpec>,
      });
      expect(evPlain.counts.get('g_proto')).toBe(evNullProto.counts.get('g_proto'));
      expect(evPlain.counts.get('g_proto')).toBeGreaterThan(50);

      // analyzeStudy must not throw on constructor/__proto__ channel names
      const ws = createEmptyWorkspace('ProtoStudy');
      const study = analyzeStudy({
        datasets: new Map([['s1', ds]]),
        workspace: ws,
        runComparison: false,
      });
      expect(study.populationStats.length).toBeGreaterThanOrEqual(0);
    });
  });

  describe('gating.ts: CyTOF singlets, viability, Arcsinh, barcodes & inverted gate fixes', () => {
    it('does not collapse Helios Event_length ($PnR=4096, values 10..43) to 0 singlets, selects Pt198Di over empty Pt195Di, recovers CD3+ T cells, and excludes barcodes/beads', () => {
      const n = 1200;
      const rng = makeRng(42);
      const gauss = makeGaussian(rng);

      const evLen = new Float32Array(n);
      const ir191 = new Float32Array(n);
      const ir193 = new Float32Array(n);
      const pt195 = new Float32Array(n); // unstained empty
      const pt198 = new Float32Array(n); // 198Pt_Dead real stain
      const cd45 = new Float32Array(n);
      const cd3 = new Float32Array(n); // moderate cytofkit-like ion counts 15..160
      const cd19 = new Float32Array(n);
      const bc1 = new Float32Array(n); // bimodal mass-tag barcode (MUST be excluded!)
      const ce140 = new Float32Array(n); // bimodal EQ bead (MUST be excluded!)
      const ba138 = new Float32Array(n); // bimodal barium contaminant (MUST be excluded!)

      for (let i = 0; i < n; i++) {
        // Helios Event_length in [14..42] with $PnR=4096 (normalizes to [0.0034..0.0103] < 0.02!)
        evLen[i] = i < 1100 ? Math.max(10, 24 + gauss() * 4) : 70 + gauss() * 5;
        ir191[i] = Math.max(1, 200 + gauss() * 35);
        ir193[i] = Math.max(1, 250 + gauss() * 40);
        pt195[i] = 0; // empty
        pt198[i] = i < 1000 ? Math.max(0, 3 + gauss() * 1.5) : 150 + gauss() * 30;
        cd45[i] = Math.max(1, 120 + gauss() * 25);
        // Unimodal bright CD3+ T cells at moderate ion counts (45..120, matching cytofkit/cytofkit2)
        cd3[i] = Math.max(15, 70 + gauss() * 18);
        cd19[i] = Math.max(0, 1 + gauss() * 0.5);
        // Strongly bimodal non-biological technical channels that previously leaked into auto-gating
        bc1[i] = i % 2 === 0 ? 0.5 : 300;
        ce140[i] = i % 2 === 0 ? 0.5 : 400;
        ba138[i] = i % 2 === 0 ? 0.5 : 250;
      }

      const ds = makeDataset(
        [
          { name: 'Event_length', isScatterOrTime: true, range: 4096 },
          { name: 'Ir191Di', stain: '191Ir_DNA1', range: 10000 },
          { name: 'Ir193Di', stain: '193Ir_DNA2', range: 10000 },
          { name: 'Pt195Di', stain: '195Pt', range: 10000 },
          { name: 'Pt198Di', stain: '198Pt_Dead', range: 10000 },
          { name: 'Y89Di', stain: '89Y_CD45', range: 10000 },
          { name: 'Er170Di', stain: '170Er_CD3', range: 10000 },
          { name: 'Nd142Di', stain: '142Nd_CD19', range: 10000 },
          { name: 'BC1(Pd102)Dd', stain: 'BC1', range: 10000 },
          { name: 'Ce140Di', stain: '140Ce', range: 10000 },
          { name: 'Ba138Di', stain: '138Ba', range: 10000 },
        ],
        [evLen, ir191, ir193, pt195, pt198, cd45, cd3, cd19, bc1, ce140, ba138],
        { modality: 'cytof', sampleName: 'krieg_helios_sim.fcs' },
      );

      const proposed = proposeGatingStrategy(ds);
      const singlets = proposed.find((p) => p.gate.id === 'ai_cytof_singlets');
      const live = proposed.find((p) => p.gate.id === 'ai_cytof_live');
      const tCells = proposed.find((p) => p.gate.id === 'ai_cytof_t');

      expect(singlets).toBeDefined();
      expect(singlets!.estimatedCount).toBeGreaterThan(800); // NOT 0!
      expect(live).toBeDefined();
      expect(live!.gate.type === 'rectangle' && live!.gate.xChannel).toBe('Pt198Di');
      expect(tCells).toBeDefined();
      expect(tCells!.estimatedCount).toBeGreaterThan(500);

      // No auto-gate may target BC1, Ce140Di, or Ba138Di
      for (const p of proposed) {
        if (p.gate.type === 'boolean') continue;
        expect(p.gate.xChannel).not.toMatch(/BC1|Pd102|Ce140|Ba138/i);
      }
    });

    it('supports CyTOF1 Cell_length for singlet gating and recognizes Aqua Amine as viability dye', () => {
      const n = 400;
      const rng = makeRng(13);
      const gauss = makeGaussian(rng);
      const cellLen = new Float32Array(n);
      const dna1 = new Float32Array(n);
      const dna2 = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        cellLen[i] = Math.max(10, 22 + gauss() * 3);
        dna1[i] = Math.max(1, 150 + gauss() * 20);
        dna2[i] = Math.max(1, 180 + gauss() * 25);
      }
      const cytof1 = makeDataset(
        [
          { name: 'Cell_length', isScatterOrTime: false, range: 2048 },
          { name: 'Ir191Di', stain: 'DNA1', range: 10000 },
          { name: 'Ir193Di', stain: 'DNA2', range: 10000 },
        ],
        [cellLen, dna1, dna2],
        { modality: 'cytof' },
      );
      const cytofProposed = proposeGatingStrategy(cytof1);
      const singlets = cytofProposed.find((p) => p.gate.id === 'ai_cytof_singlets');
      expect(singlets).toBeDefined();
      expect(singlets!.estimatedCount).toBeGreaterThan(250);

      // Conventional panel with Aqua Amine FLR-A
      const fsc = new Float32Array(n);
      const ssc = new Float32Array(n);
      const aqua = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        fsc[i] = 100000 + gauss() * 12000;
        ssc[i] = 60000 + gauss() * 10000;
        aqua[i] = i < 340 ? Math.max(10, 200 + gauss() * 60) : 80000 + gauss() * 15000;
      }
      const convDs = makeDataset(
        [
          { name: 'FSC-A', isScatterOrTime: true },
          { name: 'SSC-A', isScatterOrTime: true },
          { name: 'Aqua Amine FLR-A', stain: 'Aqua Amine' },
        ],
        [fsc, ssc, aqua],
      );
      expect(resolveChannelIndex(convDs, 'Live/Dead')).toBe(2);
      const convProposed = proposeGatingStrategy(convDs);
      const liveGate = convProposed.find((p) => p.gate.id === 'ai_live');
      expect(liveGate).toBeDefined();
      expect(liveGate!.gate.type === 'rectangle' && liveGate!.gate.xChannel).toBe('Aqua Amine FLR-A');
      // Must NOT emit a positive Aqua Amine dead-cell gate
      expect(convProposed.some((p) => /aqua.*pos/i.test(p.gate.id))).toBe(false);
    });

    it('never emits inverted RectangleGate bounds on low-SSC datasets (FlowIO 100715 scenario)', () => {
      const n = 1000;
      const rng = makeRng(19);
      const gauss = makeGaussian(rng);
      const fsc = new Float32Array(n);
      const ssc = new Float32Array(n);
      const cd14 = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        fsc[i] = 90000 + gauss() * 15000;
        // Very low SSC-A relative to $PnR=262144 -> p99.5 ≈ 0.045 (< 0.08!)
        ssc[i] = Math.max(500, 6000 + gauss() * 1800);
        cd14[i] = i < 700 ? Math.max(10, 200 + gauss() * 50) : 60000 + gauss() * 10000;
      }
      const ds = makeDataset(
        [
          { name: 'FSC-A', isScatterOrTime: true, range: 262144 },
          { name: 'SSC-A', isScatterOrTime: true, range: 262144 },
          { name: 'APC-A', stain: 'CD14', range: 262144 },
        ],
        [fsc, ssc, cd14],
      );

      const proposed = proposeGatingStrategy(ds);
      const mono = proposed.find((p) => p.gate.id === 'ai_monocytes');
      expect(mono).toBeDefined();
      for (const p of proposed) {
        if (p.gate.type === 'rectangle') {
          expect(p.gate.xMin).toBeLessThan(p.gate.xMax);
          expect(p.gate.yMin).toBeLessThan(p.gate.yMax);
        }
      }
      // Must roundtrip cleanly through Gating-ML & verifyGatingReproducibility
      const gml = writeGatingMl(proposed.map((p) => p.gate));
      expect(() => parseGatingMl(gml)).not.toThrow();
      const verify = verifyGatingReproducibility({ dataset: ds, gates: proposed.map((p) => p.gate) });
      expect(verify.passed).toBe(true);
    });

    it('deterministically subsamples >200k events for fitting while returning exact full-dataset counts', () => {
      const n = 220_000;
      const fsc = new Float32Array(n);
      const ssc = new Float32Array(n);
      const cd3 = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        fsc[i] = 110000 + ((i * 7919) % 30000);
        ssc[i] = 70000 + ((i * 6271) % 25000);
        cd3[i] = i % 2 === 0 ? 250 + (i % 100) : 55000 + (i % 15000);
      }
      const ds = makeDataset(
        [
          { name: 'FSC-A', isScatterOrTime: true },
          { name: 'SSC-A', isScatterOrTime: true },
          { name: 'FITC-A', stain: 'CD3' },
        ],
        [fsc, ssc, cd3],
      );

      const t0 = performance.now();
      const p1 = proposeGatingStrategy(ds);
      const elapsedMs = performance.now() - t0;
      const p2 = proposeGatingStrategy(ds);

      expect(p1.length).toBeGreaterThan(0);
      expect(elapsedMs).toBeLessThan(5000);
      // 100% deterministic
      expect(p1.map((p) => p.estimatedCount)).toEqual(p2.map((p) => p.estimatedCount));
      // Exact full-dataset count parity with evaluateGateDag
      const fullEval = evaluateGateDag(ds, p1.map((p) => p.gate));
      for (const p of p1) {
        expect(p.estimatedCount).toBe(fullEval.counts.get(p.gate.id));
      }
    });
  });

  describe('dimred.ts: excludes CyTOF technical channels from default selection', () => {
    it('excludes Cell_length, barcodes, beads, DNA, beadDist, file_number, Ba138, and Gaussian quartet while keeping bio markers', () => {
      const n = 120;
      const rng = makeRng(99);
      const col = () => Float32Array.from({ length: n }, () => rng() * 100 + 1);
      const specs = [
        { name: 'Time', isScatterOrTime: true },
        { name: 'Cell_length', isScatterOrTime: false },
        { name: 'Event_length', isScatterOrTime: true },
        { name: 'Center', isScatterOrTime: false },
        { name: 'Offset', isScatterOrTime: false },
        { name: 'Width', isScatterOrTime: false },
        { name: 'Residual', isScatterOrTime: false },
        { name: 'BC1(Pd102)Dd', stain: 'BC1' },
        { name: 'Pd104Di', stain: '104Pd' },
        { name: 'Ce140Di', stain: '140Ce' },
        { name: 'Eu151Di', stain: '151Eu' },
        { name: 'Eu153Di', stain: '153Eu' },
        { name: 'Lu175Di', stain: '175Lu_Bead' },
        { name: 'Ir191Di', stain: 'DNA-1' },
        { name: 'Ir193Di', stain: 'DNA-2' },
        { name: 'beadDist' },
        { name: 'file_number' },
        { name: 'Ba138Di', stain: '138Ba' },
        // Real biological markers (including Ho165Di conjugated to CD45RO!)
        { name: 'Er170Di', stain: 'CD3' },
        { name: 'Nd145Di', stain: 'CD4' },
        { name: 'Ho165Di', stain: 'CD45RO' },
      ];
      const ds = makeDataset(specs, specs.map(col), { modality: 'cytof' });

      const pca = runPca(ds, { seed: 42, maxEvents: 100 });
      expect(pca.channels).toEqual(['Er170Di', 'Nd145Di', 'Ho165Di']);

      const som = runFlowSom(ds, { seed: 42, maxEvents: 100, gridSize: 4, metaClusters: 3 });
      expect(som.channels).toEqual(['Er170Di', 'Nd145Di', 'Ho165Di']);
    });
  });

  describe('assays.ts: Cell Cycle, Proliferation & Multiplex Bead hardening', () => {
    it('analyzeCellCycle ignores sub-G1 debris peak and high aggregate tail on ungated DNA data', () => {
      const n = 4000;
      const rng = makeRng(2026);
      const gauss = makeGaussian(rng);
      const pi = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        if (i < 700) {
          // Sharp sub-G1 debris spike near 2,700
          pi[i] = Math.max(200, 2700 + gauss() * 300);
        } else if (i < 2400) {
          // 2N G0/G1 at 50,000
          pi[i] = Math.max(1000, 50000 + gauss() * 3500);
        } else if (i < 3100) {
          // S phase 50,000..100,000
          pi[i] = 50000 + rng() * 50000;
        } else if (i < 3920) {
          // 4N G2/M at 100,000
          pi[i] = Math.max(1000, 100000 + gauss() * 5500);
        } else {
          // 2% extreme aggregate tail at 850,000
          pi[i] = 750000 + rng() * 200000;
        }
      }
      const ds = makeDataset([{ name: 'PI-A', stain: 'PI', range: 1048576 }], [pi], {
        modality: 'cell_cycle',
      });

      const res = analyzeCellCycle(ds, { dnaChannel: 'PI-A' });
      expect(res.g0g1Mean).toBeGreaterThan(40000);
      expect(res.g0g1Mean).toBeLessThan(60000);
      expect(res.g2mMean).toBeGreaterThan(85000);
      expect(res.g2mMean).toBeLessThan(115000);
      expect(res.g2g1Ratio).toBeGreaterThan(1.8);
      expect(res.g2g1Ratio).toBeLessThan(2.2);
      expect(res.rSquared).toBeGreaterThan(0.65);
    });

    it('analyzeProliferation handles DAC-saturated G0 peak and guards unstained controls from reporting good', () => {
      const rng = makeRng(314);
      const gauss = makeGaussian(rng);

      // 1. DAC-saturated G0 peak at 262,143 + 3 halving generations
      const nSat = 3000;
      const cfseSat = new Float32Array(nSat);
      for (let i = 0; i < nSat; i++) {
        if (i < 900) {
          // G0 clipped at 18-bit ceiling 262,143 (~10% saturated)
          const raw = Math.pow(2, 17.85 + gauss() * 0.22);
          cfseSat[i] = Math.min(262143, raw);
        } else if (i < 1700) {
          cfseSat[i] = Math.pow(2, 16.85 + gauss() * 0.22);
        } else if (i < 2400) {
          cfseSat[i] = Math.pow(2, 15.85 + gauss() * 0.22);
        } else {
          cfseSat[i] = Math.pow(2, 14.85 + gauss() * 0.22);
        }
      }
      const satDs = makeDataset([{ name: 'FITC-A', stain: 'CFSE', range: 262144 }], [cfseSat]);
      const satRes = analyzeProliferation(satDs, { dyeChannel: 'FITC-A', maxGenerations: 6 });
      expect(satRes.generations[0].peakIntensity).toBeGreaterThan(180000);
      expect(satRes.rSquared).toBeGreaterThan(0.6);

      // 2. Unstained broad autofluorescence control (median ~400, wide sdL > 0.6)
      const nUnst = 2000;
      const unst = new Float32Array(nUnst);
      for (let i = 0; i < nUnst; i++) {
        unst[i] = Math.max(2, Math.pow(2, 8.7 + gauss() * 0.85));
      }
      const unstDs = makeDataset([{ name: 'FITC-A', stain: 'CFSE', range: 262144 }], [unst]);
      const unstRes = analyzeProliferation(unstDs, { dyeChannel: 'FITC-A' });
      expect(unstRes.fitQuality).not.toBe('good');
      expect(unstRes.warnings.length).toBeGreaterThan(0);
    });

    it('analyzeMultiplexBeads prefers -A over -H, trims scatter outliers for 2D A/B split, and aligns blank peGMFI/peRCV with stats.ts', () => {
      const n = 1200;
      const rng = makeRng(77);
      const gauss = makeGaussian(rng);

      const fscH = new Float32Array(n);
      const fscA = new Float32Array(n);
      const peH = new Float32Array(n);
      const peA = new Float32Array(n);
      const apcH = new Float32Array(n);
      const apcA = new Float32Array(n);

      for (let i = 0; i < n; i++) {
        const isB = i >= 600;
        const sub = Math.floor((i % 600) / 300); // 2 APC levels in A, 2 in B
        // Inject 10 extreme aggregate outliers (~20M) in FSC-A
        const fscVal =
          i >= n - 10 ? 20_000_000 + rng() * 5_000_000 : (isB ? 520_000 : 270_000) + gauss() * 18_000;
        fscA[i] = fscVal;
        fscH[i] = fscVal * 0.8;
        const apcVal = sub === 0 ? 5000 + gauss() * 400 : 80000 + gauss() * 6000;
        apcA[i] = Math.max(10, apcVal);
        apcH[i] = Math.max(10, apcVal * 0.7);
        // Inject a negative baseline-restored PE event in a bright cluster AND an all-negative cluster
        let peVal = isB ? (sub === 0 ? 12000 : 40000) : (sub === 0 ? -50 : 6000);
        if (i === 950) peVal = -120; // single negative event in bright 40k cluster!
        peA[i] = peVal + gauss() * 20;
        peH[i] = peA[i] * 0.7;
      }

      // List -H BEFORE -A (like Beckman CytoFLEX)
      const ds = makeDataset(
        [
          { name: 'FSC-H', isScatterOrTime: true },
          { name: 'FSC-A', isScatterOrTime: true },
          { name: 'FL2-H', stain: 'PE-H' },
          { name: 'FL2-A', stain: 'PE-A' },
          { name: 'FL6-H', stain: 'APC-H' },
          { name: 'FL6-A', stain: 'APC-A' },
        ],
        [fscH, fscA, peH, peA, apcH, apcA],
      );

      const res = analyzeMultiplexBeads(ds, { analyteCount: 4 });
      expect(res.apcChannel).toBe('FL6-A');
      expect(res.peChannel).toBe('FL2-A');
      expect(res.analytes.filter((a) => a.sizeClass === 'A').length).toBe(2);
      expect(res.analytes.filter((a) => a.sizeClass === 'B').length).toBe(2);
      for (const a of res.analytes) {
        expect(Number.isFinite(a.apcMedian)).toBe(true);
        expect(Number.isFinite(a.peMedian)).toBe(true);
        if (a.peMedian > 0) {
          expect(Number.isFinite(a.peGMFI)).toBe(true);
          expect(Number.isFinite(a.peRCV)).toBe(true);
        } else {
          // All-negative blank bead reports NaN peGMFI & peRCV (aligned with stats.ts)
          expect(Number.isNaN(a.peGMFI)).toBe(true);
          expect(Number.isNaN(a.peRCV)).toBe(true);
        }
      }
      // Bright cluster with 1 negative PE outlier retains ~40k peGMFI instead of NaN
      const brightB = res.analytes.find((a) => a.peMedian > 30000);
      expect(brightB).toBeDefined();
      expect(brightB!.peGMFI).toBeGreaterThan(35000);
    });
  });

  describe('agentic.ts: CyTOF FMO skip, 100%-NaN/Inf detection, and spectral control classification', () => {
    it('skips fluorescence FMO recommendations on CyTOF modality and detects 100%-NaN/Inf channels', () => {
      const n = 200;
      const okCol = Float32Array.from({ length: n }, (_, i) => i + 1);
      const cytofDs = makeDataset(
        [
          { name: 'Gd158Di', stain: 'CD69', range: 10000 },
          { name: 'Yb176Di', stain: 'FoxP3', range: 10000 },
          { name: 'Er170Di', stain: 'PD-1', range: 10000 },
        ],
        [okCol, okCol, okCol],
        { modality: 'cytof' },
      );
      const cytofDiag = diagnosePanel(cytofDs);
      expect(cytofDiag.issues.some((i) => i.category === 'controls')).toBe(false);
      expect(cytofDiag.score).toBe(100);

      const nanCol = new Float32Array(n).fill(Number.NaN);
      const infCol = new Float32Array(n).fill(Number.POSITIVE_INFINITY);
      const corruptDs = makeDataset(
        [
          { name: 'FITC-A', stain: 'CD3' },
          { name: 'PE-A', stain: 'CD4' },
        ],
        [nanCol, infCol],
      );
      const corruptDiag = diagnosePanel(corruptDs);
      expect(corruptDiag.status).toBe('fail');
      expect(corruptDiag.score).toBeLessThan(100);
      expect(corruptDiag.issues.filter((i) => i.severity === 'error').length).toBeGreaterThanOrEqual(2);
    });

    it('broadens classifySampleRole for Cytek Aurora and Sony single-stain control filenames', () => {
      const makeNamed = (sampleName: string, keywords: Record<string, string> = {}) =>
        makeDataset([{ name: 'FSC-A', isScatterOrTime: true }], [new Float32Array([100])], {
          sampleName,
          keywords,
        });

      expect(classifySampleRole(makeNamed('Reference Group/A1 FITC (Beads).fcs'))).toBe('single_stain');
      expect(classifySampleRole(makeNamed('A1 BV421 (Beads).fcs'))).toBe('single_stain');
      expect(classifySampleRole(makeNamed('Spark Blue 550 (Cells).fcs'))).toBe('single_stain');
      expect(classifySampleRole(makeNamed('B02 Comp Beads PE-Cy7.fcs'))).toBe('single_stain');
      expect(classifySampleRole(makeNamed('Single Stain CD4_APC.fcs'))).toBe('single_stain');
      expect(classifySampleRole(makeNamed('Well_A01.fcs', { 'GROUP NAME': 'Reference Group' }))).toBe(
        'single_stain',
      );
      expect(classifySampleRole(makeNamed('Reference Group_Unstained.fcs'))).toBe('unstained');
      expect(classifySampleRole(makeNamed('FMO_PD1.fcs'))).toBe('fmo');
      // Biological / multicolor samples must remain 'sample'
      expect(classifySampleRole(makeNamed('PBMC_Healthy_Donor1.fcs'))).toBe('sample');
      expect(classifySampleRole(makeNamed('3FITC_4PE_004.fcs'))).toBe('sample');
    });
  });

  describe('tools.ts: MCP gate rollback, ACS convert workspace inclusion & binary migrate', () => {
    it('does not poison ctx.workspace.gates when gate add/update fails DAG validation', () => {
      const ds = makeDataset(
        [{ name: 'FSC-A', isScatterOrTime: true, range: 262144 }],
        [new Float32Array([50000, 100000, 150000])],
      );
      const ctx: CytoToolContext = {
        datasets: new Map([['s1', ds]]),
        activeSampleId: 's1',
        workspace: createEmptyWorkspace('RollbackTest'),
      };

      // Invalid gate with reserved ID "root" must throw and NOT stay in ctx.workspace.gates
      expect(() =>
        CYTO_TOOLS.gate.execute(
          {
            sampleId: 's1',
            action: 'add',
            gate: {
              id: 'root',
              name: 'Bad Root',
              parentId: null,
              type: 'range',
              xChannel: 'FSC-A',
              min: 0.1,
              max: 0.9,
            },
          },
          ctx,
        ),
      ).toThrow(/Reserved gate ID/i);
      expect(ctx.workspace.gates).toHaveLength(0);
      expect(ctx.workspace.provenance).toHaveLength(0);

      // Subsequent valid gate add must succeed cleanly
      const okRes = CYTO_TOOLS.gate.execute(
        {
          sampleId: 's1',
          action: 'add',
          gate: {
            id: 'g_valid',
            name: 'Valid Gate',
            parentId: null,
            type: 'range',
            xChannel: 'FSC-A',
            min: 0.1,
            max: 0.9,
          },
        },
        ctx,
      );
      expect(okRes.gateCount).toBe(1);
    });

    it('convert({ to: "acs" }) includes workspace.flowcyto.json and migrate accepts binary ACS bytes', () => {
      const ds = makeDataset(
        [
          { name: 'FSC-A', isScatterOrTime: true },
          { name: 'FITC-A', stain: 'CD3' },
          { name: 'PE-A', stain: 'CD4' },
        ],
        [
          new Float32Array([100000, 120000]),
          new Float32Array([500, 40000]),
          new Float32Array([300, 20000]),
        ],
        { sampleName: 'tube1.fcs' },
      );
      const ws = createEmptyWorkspace('AcsRoundtrip');
      ws.gates.push({
        id: 'g1',
        name: 'CD3+',
        parentId: null,
        type: 'range',
        xChannel: 'FITC-A',
        min: 0.3,
        max: 1.0,
      });
      ws.compensationMatrices.push(
        buildCompensationMatrix(
          {
            channels: ['FITC-A', 'PE-A'],
            matrix: [
              [1, 0.12],
              [0.02, 1],
            ],
          },
          'comp1',
          'TestComp',
        ),
      );

      const ctx: CytoToolContext = {
        datasets: new Map([['s1', ds]]),
        activeSampleId: 's1',
        workspace: ws,
      };
      const conv = CYTO_TOOLS.convert.execute({ sampleId: 's1', to: 'acs' }, ctx) as {
        format: string;
        bytes: Uint8Array;
      };
      const parsed = parseAcs(conv.bytes);
      expect(Object.keys(parsed.files)).toContain('workspace.flowcyto.json');
      expect(Object.keys(parsed.files)).toContain('gating.xml');

      // Migrate back via binary contentBytes and contentBase64
      const migCtx: CytoToolContext = {
        datasets: new Map(),
        workspace: createEmptyWorkspace('Target'),
      };
      const rep = CYTO_TOOLS.migrate.execute(
        {
          fileName: 'bundle.acs',
          contentBytes: conv.bytes,
          applyToWorkspace: true,
        },
        migCtx,
      );
      expect(rep.sourceType).toBe('acs');
      expect(rep.importedGates).toBe(1);
      expect(rep.importedMatrices).toBe(1);
      expect(migCtx.workspace.gates).toHaveLength(1);
      expect(migCtx.workspace.compensationMatrices).toHaveLength(1);

      // Base64 input also works
      const b64 = Buffer.from(conv.bytes).toString('base64');
      const repB64 = CYTO_TOOLS.migrate.execute(
        {
          fileName: 'bundle.acs',
          contentBase64: b64,
        },
        migCtx,
      );
      expect(repB64.importedGates).toBe(1);
    });
  });

  describe('codecs/notion.ts & codecs/export.ts: qValue, Markdown escaping & Prism version', () => {
    it('includes FDR qValue in Notion comparison tables and escapes | and newlines in Markdown cells', () => {
      const input = {
        title: 'Stress Report',
        sampleName: 'sample|with|pipes\nline2.fcs',
        modality: 'cytof',
        eventCount: 1000,
        gates: [],
        stats: [
          {
            gateId: 'g1',
            gateName: 'CD45+ | CD11b+\nLine2',
            parentId: null,
            count: 500,
            parentCount: 1000,
            totalCount: 1000,
            pctParent: 50,
            pctTotal: 50,
            channels: {},
          },
        ],
        comparison: {
          baselineNames: ['ctrl|1'],
          treatmentNames: ['stim|1'],
          topShifts: [
            {
              gateId: 'g1',
              gateName: 'B cells | pS6+\nShift',
              baselineMeanPct: 11.43,
              treatmentMeanPct: 4.53,
              deltaPctParent: -6.9,
              log2FoldChange: -1.34,
              pValue: 0.00083,
              qValue: 0.00332,
            },
          ],
        },
      };

      const md = exportNotionMarkdown(input);
      expect(md).toContain('| p-value | q-value |');
      expect(md).toContain('3.32e-3');
      expect(md).toContain('sample\\|with\\|pipes line2.fcs');
      expect(md).toContain('CD45+ \\| CD11b+ Line2');
      expect(md).toContain('B cells \\| pS6+ Shift');
      // Verify no raw newline broke a Markdown table row
      const tableLines = md.split('\n').filter((l) => l.startsWith('|'));
      for (const row of tableLines) {
        expect(row.endsWith('|')).toBe(true);
      }

      const blocks = buildNotionBlockTree(input);
      const compTable = blocks.find(
        (b) => b.type === 'table' && JSON.stringify(b).includes('q-value'),
      );
      expect(compTable).toBeDefined();
      expect(JSON.stringify(compTable)).toContain('3.32e-3');
    });

    it('emits CreatedByVersion="0.1.17" in Prism .pzfx exports', () => {
      const pzfx = exportPrismPzfx([
        {
          groupName: 'Control',
          samples: [
            {
              sampleName: 's1.fcs',
              stats: [
                {
                  gateId: 'g1',
                  gateName: 'T cells',
                  parentId: null,
                  count: 100,
                  parentCount: 200,
                  totalCount: 200,
                  pctParent: 50,
                  pctTotal: 50,
                  channels: {},
                },
              ],
            },
          ],
        },
      ]);
      expect(pzfx).toContain('CreatedByVersion="0.1.17"');
      expect(pzfx).not.toContain('CreatedByVersion="0.1.0"');

      const pzfxTables = exportPrismTablesPzfx([
        {
          id: 'T1',
          title: 'Summary',
          rowTitles: ['T cells'],
          columns: [{ title: 'Control', values: [50] }],
        },
      ]);
      expect(pzfxTables).toContain('CreatedByVersion="0.1.17"');
      expect(pzfxTables).not.toContain('CreatedByVersion="0.1.0"');
    });
  });
});
