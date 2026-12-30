import { describe, expect, it } from 'vitest';
import {
  GateNodeSchema,
  applyGateTemplate,
  createEmptyWorkspace,
  parseFcs,
  parseWorkspaceJson,
  sanitizeLegacyGateNode,
  serializeWorkspaceJson,
  type GateNode,
} from '../src/index.js';
import { generatePbmcStarterBundle } from '@flowcyto/cyto-data';

describe('range gate schema hygiene and legacy workspace compatibility (issue #10)', () => {
  it('strips legacy yChannel from range gates in top-level gates, sampleGates, and provenance params on parseWorkspaceJson', () => {
    const base = createEmptyWorkspace('Legacy Range Gate Workspace');
    const legacyRange = {
      id: 'gate_syto',
      name: 'Syto',
      parentId: null,
      type: 'range',
      xChannel: 'FITC-A',
      yChannel: 'SSC-A',
      xTransform: { type: 'logicle', T: 262144, W: 0.5, M: 4.5, A: 0 },
      coordinateSpace: 'display',
      min: 0.3,
      max: 0.85,
    };
    const rectGate = {
      id: 'gate_cells',
      name: 'Cells',
      parentId: null,
      type: 'rectangle',
      xChannel: 'FSC-A',
      yChannel: 'SSC-A',
      xMin: 0.1,
      xMax: 0.9,
      yMin: 0.1,
      yMax: 0.9,
      coordinateSpace: 'display',
    };

    const rawLegacyWorkspace = {
      ...base,
      gates: [rectGate, legacyRange],
      sampleGates: {
        '0': [rectGate, legacyRange],
        '1': [rectGate, { ...legacyRange, id: 'gate_syto_s1' }],
      },
      provenance: [
        {
          timestamp: '2026-04-01T00:00:00.000Z',
          tool: 'flowcyto.studio.v1',
          actor: 'user',
          summary: 'Studio workspace state',
          params: {
            index: 0,
            gateId: 'gate_syto',
            fixture: 'pbmc',
            exclude: false,
            sampleGates: {
              '0': [rectGate, legacyRange],
              '1': [rectGate, { ...legacyRange, id: 'gate_syto_s1' }],
            },
            derived: [[], []],
            views: {},
          },
        },
      ],
    };

    const parsed = parseWorkspaceJson(JSON.stringify(rawLegacyWorkspace));

    // Original input object is untouched when passed directly
    const parsedFromObj = parseWorkspaceJson(rawLegacyWorkspace);
    expect('yChannel' in legacyRange).toBe(true);

    for (const ws of [parsed, parsedFromObj]) {
      const topRange = ws.gates.find((g) => g.id === 'gate_syto');
      expect(topRange?.type).toBe('range');
      expect('yChannel' in (topRange as unknown as Record<string, unknown>)).toBe(false);

      // 2D gates keep yChannel intact
      const topRect = ws.gates.find((g) => g.id === 'gate_cells');
      expect(topRect && 'yChannel' in topRect ? topRect.yChannel : undefined).toBe('SSC-A');

      // sampleGates stripped
      const sg1 = ws.sampleGates?.['1']?.find((g) => g.id === 'gate_syto_s1');
      expect(sg1?.type).toBe('range');
      expect('yChannel' in (sg1 as unknown as Record<string, unknown>)).toBe(false);

      // provenance[].params.sampleGates stripped
      const provSampleGates = ws.provenance[0]?.params?.sampleGates as Record<string, unknown[]>;
      const provRange0 = provSampleGates['0'][1] as Record<string, unknown>;
      const provRange1 = provSampleGates['1'][1] as Record<string, unknown>;
      expect(provRange0.type).toBe('range');
      expect('yChannel' in provRange0).toBe(false);
      expect(provRange1.type).toBe('range');
      expect('yChannel' in provRange1).toBe(false);

      // Re-serializing produces strict, valid workspace JSON
      const serialized = serializeWorkspaceJson(ws);
      expect(() => parseWorkspaceJson(serialized)).not.toThrow();
    }
  });

  it('keeps strict rejection of non-yChannel unknown keys on range gates', () => {
    const ws = createEmptyWorkspace('Strict Validation Check');
    const badRaw = {
      ...ws,
      gates: [
        {
          id: 'gate_bad',
          name: 'Bad Range',
          parentId: null,
          type: 'range',
          xChannel: 'FSC-A',
          yChannel: 'SSC-A',
          extraUnexpectedKey: true,
          min: 0.2,
          max: 0.8,
        },
      ],
    };

    expect(() => parseWorkspaceJson(badRaw)).toThrow(/extraUnexpectedKey|unrecognized/i);
    expect(
      GateNodeSchema.safeParse({
        id: 'gate_bad',
        name: 'Bad Range',
        parentId: null,
        type: 'range',
        xChannel: 'FSC-A',
        min: 0.2,
        max: 0.8,
        yChannel: 'SSC-A',
      }).success,
    ).toBe(false);
  });

  it('strips legacy yChannel when applying a gate list template across samples', () => {
    const bundle = generatePbmcStarterBundle(200);
    const ds = parseFcs(Object.values(bundle.files)[0]);
    const legacyRange = {
      id: 'syto',
      name: 'Syto',
      parentId: null,
      type: 'range',
      xChannel: 'FITC-A',
      yChannel: 'SSC-A',
      min: 0.2,
      max: 0.9,
      coordinateSpace: 'display',
    } as unknown as GateNode;

    const applied = applyGateTemplate(ds, [legacyRange]);
    expect(applied.skippedSteps).toEqual([]);
    expect(applied.gates).toHaveLength(1);
    expect(applied.gates[0].type).toBe('range');
    expect('yChannel' in (applied.gates[0] as unknown as Record<string, unknown>)).toBe(false);
    expect(() => GateNodeSchema.parse(applied.gates[0])).not.toThrow();

    // sanitizeLegacyGateNode leaves non-range gates untouched
    const rect: GateNode = {
      id: 'r1',
      name: 'Rect',
      parentId: null,
      type: 'rectangle',
      xChannel: 'FSC-A',
      yChannel: 'SSC-A',
      xMin: 0.1,
      xMax: 0.9,
      yMin: 0.1,
      yMax: 0.9,
    };
    expect(sanitizeLegacyGateNode(rect)).toBe(rect);
  });
});
