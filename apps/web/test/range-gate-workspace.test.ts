import { describe, expect, it } from 'vitest';
import * as c from '@flowcyto/cyto-core';
import { jobs } from '../src/workers/engine';
import { restoreStudio, studioState } from '../src/workers/restore';
import { snapshot, studioKey, type View } from '../src/store/model';
import { mergeGates, replaceGate } from '../src/store/gates';
import { createGateShape, move, nudge, translateGate } from '../src/components/plots/GateOverlay';

const testView: View = {
  x: 'FITC-A',
  y: 'SSC-A',
  tx: { type: 'logicle', T: 262144, W: 0.5, M: 4.5, A: 0 },
  ty: { type: 'linear', min: 0, max: 262144 },
  type: 'histogram',
};

describe('Studio range gate creation, Apply Gates to Group, save/reload, and legacy recovery (issue #10)', () => {
  it('creating and editing a range gate never emits yChannel', () => {
    const created = createGateShape('range', testView, [0.25, 0.1], [0.75, 0.9], {
      id: 'gate_syto',
      name: 'Syto',
      parentId: null,
      gateCount: 1,
    });

    expect(created.type).toBe('range');
    expect('yChannel' in created).toBe(false);
    expect('yTransform' in created).toBe(false);
    expect(() => c.GateNodeSchema.parse(created)).not.toThrow();

    // 2D gate creation still includes yChannel & yTransform
    const rect = createGateShape('rectangle', { ...testView, type: 'density' }, [0.2, 0.2], [0.8, 0.8], {
      id: 'gate_rect',
      parentId: null,
      gateCount: 2,
    });
    expect(rect.type).toBe('rectangle');
    expect('yChannel' in rect && rect.yChannel).toBe('SSC-A');
    expect(rect.yTransform).toEqual(testView.ty);
    expect(() => c.GateNodeSchema.parse(rect)).not.toThrow();

    // Editing a range gate via move, translateGate, nudge, replaceGate, and mergeGates strips any legacy yChannel
    const legacyPoisoned = {
      ...created,
      yChannel: 'SSC-A',
    } as unknown as Exclude<c.GateNode, { type: 'boolean' }>;

    const moved = move(legacyPoisoned, 1, [0.82, 0.5]);
    expect('yChannel' in moved).toBe(false);
    expect(() => c.GateNodeSchema.parse(moved)).not.toThrow();

    const translated = translateGate(legacyPoisoned, [0.5, 0.5], [0.55, 0.5]);
    expect('yChannel' in translated).toBe(false);
    expect(() => c.GateNodeSchema.parse(translated)).not.toThrow();

    const nudged = nudge(legacyPoisoned, testView, testView, 'ArrowRight', 0.02);
    expect('yChannel' in nudged).toBe(false);
    expect(() => c.GateNodeSchema.parse(nudged)).not.toThrow();

    const replaced = replaceGate([created], legacyPoisoned);
    expect('yChannel' in replaced[0]).toBe(false);
    expect(() => c.GateNodeSchema.parse(replaced[0])).not.toThrow();

    const merged = mergeGates([], [legacyPoisoned]);
    expect('yChannel' in merged[0]).toBe(false);
    expect(() => c.GateNodeSchema.parse(merged[0])).not.toThrow();
  });

  it('Apply Gates to Group + save + reload round-trips cleanly with range gates', () => {
    const study = jobs.fixture('pbmc');
    const bioIndices = study.samples
      .map((s, i) => ({ s, i }))
      .filter(({ s }) => s.role === 'sample')
      .map(({ i }) => i);
    expect(bioIndices.length).toBeGreaterThanOrEqual(2);

    const rangeGate = createGateShape('range', testView, [0.3, 0.2], [0.85, 0.8], {
      id: 'gate_syto',
      name: 'Syto',
      parentId: study.samples[0].gates[0]?.id ?? null,
      gateCount: study.samples[0].gates.length,
    });

    const withRange = {
      ...study,
      samples: study.samples.map((s, i) =>
        i === 0 ? { ...s, gates: [...s.gates, rangeGate] } : s,
      ),
    };

    // Apply Gates to Group
    const batchLists = jobs.batch(withRange, 0);
    const appliedStudy = {
      ...withRange,
      samples: withRange.samples.map((s, i) => ({ ...s, gates: batchLists[i] })),
    };

    for (const idx of bioIndices) {
      const syto = appliedStudy.samples[idx].gates.find((g) => g.id === 'gate_syto');
      expect(syto?.type).toBe('range');
      expect('yChannel' in (syto as unknown as Record<string, unknown>)).toBe(false);
    }

    const expectedCounts = bioIndices.map((idx) =>
      jobs.evaluate(appliedStudy.samples[idx].data, appliedStudy.samples[idx].gates).counts.get('gate_syto'),
    );

    // Save workspace JSON
    const ws = snapshot(appliedStudy, 0, false, 'gate_syto', testView);
    const json = c.serializeWorkspaceJson(ws);
    const rawSaved = JSON.parse(json) as Record<string, unknown>;
    const savedStudioEntry = (rawSaved.provenance as Array<{ tool: string; params?: Record<string, unknown> }>).find(
      (p) => p.tool === studioKey,
    );
    const savedProvSampleGates = savedStudioEntry?.params?.sampleGates as Record<string, Array<Record<string, unknown>>>;
    for (const idx of bioIndices) {
      const sytoProv = savedProvSampleGates[String(idx)].find((g) => g.id === 'gate_syto');
      expect(sytoProv?.type).toBe('range');
      expect('yChannel' in sytoProv!).toBe(false);
    }

    // Reload workspace JSON
    const reopened = jobs.migrate(
      [{ name: 'syto.flowcyto.json', bytes: new TextEncoder().encode(json) }],
      jobs.fixture('pbmc'),
      0,
    );

    bioIndices.forEach((idx, pos) => {
      const restoredSyto = reopened.study.samples[idx].gates.find((g) => g.id === 'gate_syto');
      expect(restoredSyto?.type).toBe('range');
      expect('yChannel' in (restoredSyto as unknown as Record<string, unknown>)).toBe(false);
      const count = jobs
        .evaluate(reopened.study.samples[idx].data, reopened.study.samples[idx].gates)
        .counts.get('gate_syto');
      expect(count).toBe(expectedCounts[pos]);
    });
  });

  it('loads legacy/corrupted workspace JSON with yChannel on range gates in gates and provenance.params.sampleGates', () => {
    const study = jobs.fixture('pbmc');
    const rangeGate: c.RangeGateNode = {
      id: 'gate_syto',
      name: 'Syto',
      parentId: study.samples[0].gates[0]?.id ?? null,
      type: 'range',
      xChannel: 'FITC-A',
      xTransform: testView.tx,
      coordinateSpace: 'display',
      min: 0.3,
      max: 0.85,
    };
    const withRange = {
      ...study,
      samples: study.samples.map((s) =>
        s.role === 'sample' ? { ...s, gates: [...s.gates, rangeGate] } : s,
      ),
    };
    const cleanJson = c.serializeWorkspaceJson(snapshot(withRange, 0, false, 'gate_syto', testView));

    // Scenario A: legacy yChannel present in top-level gates, top-level sampleGates, AND provenance[].params.sampleGates
    const corruptedBoth = JSON.parse(cleanJson) as Record<string, unknown>;
    const poisonRangeGates = (arr: unknown) => {
      if (!Array.isArray(arr)) return;
      for (const g of arr) {
        if (g && typeof g === 'object' && (g as Record<string, unknown>).type === 'range') {
          (g as Record<string, unknown>).yChannel = 'SSC-A';
        }
      }
    };
    poisonRangeGates(corruptedBoth.gates);
    const provA = (corruptedBoth.provenance as Array<{ tool: string; params?: Record<string, unknown> }>).find(
      (p) => p.tool === studioKey,
    )!;
    const provSampleGatesA = provA.params!.sampleGates as Record<string, unknown[]>;
    for (const list of Object.values(provSampleGatesA)) poisonRangeGates(list);
    corruptedBoth.sampleGates = structuredClone(provSampleGatesA);

    const reopenedA = jobs.migrate(
      [{ name: 'legacy-both.flowcyto.json', bytes: new TextEncoder().encode(JSON.stringify(corruptedBoth)) }],
      jobs.fixture('pbmc'),
      0,
    );
    expect(reopenedA.study.samples[0].gates.some((g) => g.id === 'gate_syto')).toBe(true);
    expect(reopenedA.study.samples[1].gates.some((g) => g.id === 'gate_syto')).toBe(true);
    for (const s of reopenedA.study.samples) {
      for (const g of s.gates) {
        if (g.type === 'range') {
          expect('yChannel' in (g as unknown as Record<string, unknown>)).toBe(false);
        }
      }
    }
    // Re-saving succeeds cleanly
    expect(() => c.serializeWorkspaceJson(snapshot(reopenedA.study, 0))).not.toThrow();

    // Scenario B: exact issue #10 report — range gate deleted from active sample (top-level gates clean,
    // no top-level sampleGates), while provenance[].params.sampleGates["1"] still contains legacy yChannel
    const corruptedProvOnly = JSON.parse(cleanJson) as Record<string, unknown>;
    corruptedProvOnly.gates = (corruptedProvOnly.gates as Array<{ id: string }>).filter(
      (g) => g.id !== 'gate_syto',
    );
    delete corruptedProvOnly.sampleGates;
    const provB = (corruptedProvOnly.provenance as Array<{ tool: string; params?: Record<string, unknown> }>).find(
      (p) => p.tool === studioKey,
    )!;
    const provSampleGatesB = provB.params!.sampleGates as Record<string, Array<{ id: string }>>;
    provSampleGatesB['0'] = provSampleGatesB['0'].filter((g) => g.id !== 'gate_syto');
    poisonRangeGates(provSampleGatesB['1']);

    const reopenedB = jobs.migrate(
      [{ name: 'legacy-prov.flowcyto.json', bytes: new TextEncoder().encode(JSON.stringify(corruptedProvOnly)) }],
      jobs.fixture('pbmc'),
      0,
    );
    expect(reopenedB.study.samples[0].gates.some((g) => g.id === 'gate_syto')).toBe(false);
    const sample1Syto = reopenedB.study.samples[1].gates.find((g) => g.id === 'gate_syto');
    expect(sample1Syto?.type).toBe('range');
    expect('yChannel' in (sample1Syto as unknown as Record<string, unknown>)).toBe(false);

    // Direct restoreStudio() call (even if workspace object bypassed parseWorkspaceJson) also strips legacy yChannel
    const directWs = corruptedProvOnly as unknown as c.FlowCytoWorkspace;
    const directSaved = studioState(directWs)!;
    const directRestored = restoreStudio(jobs.fixture('pbmc'), directWs, directSaved);
    const directSyto = directRestored.samples[1].gates.find((g) => g.id === 'gate_syto');
    expect(directSyto?.type).toBe('range');
    expect('yChannel' in (directSyto as unknown as Record<string, unknown>)).toBe(false);

    // Unrelated unknown keys in provenance.params.sampleGates are still strictly rejected
    const badExtraKey = structuredClone(corruptedProvOnly) as unknown as c.FlowCytoWorkspace;
    const badProv = studioState(badExtraKey)!;
    (badProv.sampleGates['1'].find((g) => g.id === 'gate_syto') as unknown as Record<string, unknown>).bogusKey = 1;
    expect(() => restoreStudio(jobs.fixture('pbmc'), badExtraKey, badProv)).toThrow(/bogusKey|unrecognized/i);
  });
});
