import { describe, expect, it } from 'vitest';
import * as c from '@flowcyto/cyto-core';
import { generatePbmcStarterBundle } from '@flowcyto/cyto-data';
import { jobs } from '../src/workers/engine';
import { snapshot } from '../src/store/model';
import {
  applySampleNaming,
  isOpaqueSampleName,
  listDisplayableKeywords,
  resolveSampleName,
} from '../src/store/sampleNaming';

function makeFcsWithKeywords(extraKeywords: Record<string, string>, seedOffset = 0): Uint8Array {
  const baseBytes = Object.values(generatePbmcStarterBundle(120).files)[0];
  const parsed = c.parseFcs(baseBytes);
  const cols = parsed.columns.map((col, ci) => {
    const out = new Float32Array(col.length);
    for (let i = 0; i < col.length; i++) out[i] = col[i] + seedOffset * (ci + 1);
    return out;
  });
  return c.writeFcs({
    ...parsed,
    columns: cols,
    keywords: { ...parsed.keywords, ...extraKeywords },
  });
}

describe('sample display name customization', () => {
  it('detects numeric, timestamp, and UUID/hex opaque sample IDs without flagging normal labels', () => {
    expect(isOpaqueSampleName('142857.fcs')).toBe(true);
    expect(isOpaqueSampleName('20260412_001.fcs')).toBe(true);
    expect(isOpaqueSampleName('20260412T143022Z.fcs')).toBe(true);
    expect(isOpaqueSampleName('2026-04-12T14-30-22.fcs')).toBe(true);
    expect(isOpaqueSampleName('00001-002')).toBe(true);
    expect(isOpaqueSampleName('a1b2c3d4-e5f6-7890-abcd-ef1234567890.fcs')).toBe(true);
    expect(isOpaqueSampleName('Untitled.fcs')).toBe(true);
    expect(isOpaqueSampleName('Donor1_Stim.fcs')).toBe(false);
    expect(isOpaqueSampleName('Sample_1.fcs')).toBe(false);
    expect(isOpaqueSampleName('GFP-CCR5.fcs')).toBe(false);
  });

  it('handles keepExtension + stripSuffix, demo prefix trim, cytometer keywords, empty $FIL, and multi-dataset LMD', () => {
    const baseStudy = jobs.fixture('pbmc');

    // Empty/whitespace $FIL falls back cleanly to $SMNO in parseFcs
    const emptyFilBytes = makeFcsWithKeywords({ $FIL: '   ', $SMNO: 'FallbackTube' }, 1);
    expect(c.parseFcs(emptyFilBytes).sampleName).toBe('FallbackTube');

    // Cytek GROUPNAME, Beckman @SAMPLEID1, and ISO timestamp opaque filename
    const cytekBytes = makeFcsWithKeywords(
      { $FIL: '20260412T143022Z.fcs', GROUPNAME: 'Cohort1', 'TUBE NAME': 'Stim_001' },
      2,
    );
    const beckmanBytes = makeFcsWithKeywords(
      { $FIL: '638512345678901234.fcs', '@SAMPLEID1': 'Patient_42' },
      3,
    );
    const { study } = jobs.migrate(
      [
        { name: '20260412T143022Z.fcs', bytes: cytekBytes },
        { name: '638512345678901234.fcs', bytes: beckmanBytes },
      ],
      baseStudy,
      0,
      undefined,
      'replace',
    );
    expect(study.samples.map((s) => s.name)).toEqual(['Cohort1 · Stim_001', 'Patient_42']);

    // keepExtension + stripSuffix trims suffix from stem before keeping .fcs
    expect(
      resolveSampleName(
        study.samples[0],
        { mode: 'auto', keepExtension: true, stripSuffix: '_001' },
        true,
      ),
    ).toBe('Cohort1 · Stim.fcs');

    // Built-in demo dataset preserves pretty demo label when applying stripPrefix
    expect(
      resolveSampleName(
        baseStudy.samples[0],
        { mode: 'auto', stripPrefix: 'Healthy ' },
        false,
      ),
    ).toBe('Donor 1');

    // Standard 2-dataset Beckman Coulter .lmd (FCS 2.0 + FCS 3.0) with numeric $FIL preserves disk filename
    const parsed = c.parseFcs(makeFcsWithKeywords({ $FIL: '00004821.LMD' }, 4));
    const lmdBytes = c.writeLmd([parsed], { includeFcs20Header: true });
    const lmdStudy = jobs.migrate(
      [{ name: 'PlateA_WT_Control.lmd', bytes: lmdBytes }],
      baseStudy,
      0,
      undefined,
      'replace',
    ).study;
    expect(lmdStudy.samples[0].fileName).toBe('PlateA_WT_Control.lmd');
    expect(lmdStudy.samples[0].name).toBe('PlateA_WT_Control');
  });

  it('propagates customized sample names to diagnostics, REPL inspect, and numeric-$FIL FMO detection', () => {
    const baseStudy = jobs.fixture('pbmc');
    const richBundle = Object.values(generatePbmcStarterBundle(1500).files);
    const sampleParsed = c.parseFcs(richBundle[0]);
    const sampleBytes = c.writeFcs({
      ...sampleParsed,
      keywords: { ...sampleParsed.keywords, $FIL: '100001.fcs', 'TUBE NAME': 'WT_Donor1' },
    });
    const fmoBytes = c.writeFcs({
      ...sampleParsed,
      keywords: { ...sampleParsed.keywords, $FIL: '100099.fcs' },
    });

    const { study } = jobs.migrate(
      [
        { name: '100001.fcs', bytes: sampleBytes },
        { name: 'FMO_CD4_PE.fcs', bytes: fmoBytes },
      ],
      baseStudy,
      0,
      undefined,
      'replace',
    );

    const customStudy = {
      ...study,
      samples: study.samples.map((s, i) => (i === 0 ? { ...s, customName: 'My Custom Tube', name: 'My Custom Tube' } : s)),
    };

    expect(customStudy.samples[1].role).toBe('fmo');
    const diag = jobs.diagnose(customStudy, 0);
    expect(diag.sampleName).toBe('My Custom Tube');

    const inspected = jobs.repl(customStudy, 0, 'inspect') as { sampleName: string };
    expect(inspected.sampleName).toBe('My Custom Tube');

    const proposed = jobs.propose(
      customStudy.samples[0].data,
      customStudy.samples[1].data,
      undefined,
      undefined,
      [customStudy.samples[1].fileName!, customStudy.samples[1].name, customStudy.samples[1].raw.sampleName],
    );
    expect(proposed.check?.channel).toBe('PE-A');
  });

  it('prefers meaningful disk filename over numeric $FIL and falls back to FCS metadata when disk filename is also numeric', () => {
    const baseStudy = jobs.fixture('pbmc');

    const renamedOnDisk = makeFcsWithKeywords(
      { $FIL: '99887766.fcs', 'TUBE NAME': 'InternalTube', 'SPECIMEN NAME': 'SpecA' },
      1,
    );
    const numericDiskWithTube = makeFcsWithKeywords(
      {
        $FIL: '142857001.fcs',
        'SPECIMEN NAME': 'Donor1',
        'TUBE NAME': 'CD8_Stim',
        'WELL ID': 'B04',
        $SMNO: 'SM_42',
      },
      2,
    );
    const numericDiskWithSmno = makeFcsWithKeywords(
      { $FIL: '142857002.fcs', $SMNO: 'Mouse04_Spleen', $SRC: 'C57BL6' },
      3,
    );

    const { study } = jobs.migrate(
      [
        { name: 'WT_Vehicle.fcs', bytes: renamedOnDisk },
        { name: '142857001.fcs', bytes: numericDiskWithTube },
        { name: '142857002.fcs', bytes: numericDiskWithSmno },
      ],
      baseStudy,
      0,
      undefined,
      'replace',
    );

    expect(study.samples.map((s) => s.name)).toEqual([
      'WT_Vehicle',
      'Donor1 · CD8_Stim',
      'Mouse04_Spleen',
    ]);
    // Raw internal $FIL remains intact for lossless interop
    expect(study.samples.map((s) => s.raw.sampleName)).toEqual([
      '99887766.fcs',
      '142857001.fcs',
      '142857002.fcs',
    ]);

    // Switching workspace display modes updates all samples cleanly
    expect(
      applySampleNaming(study.samples, { mode: 'fil', keepExtension: true }, true).map((s) => s.name),
    ).toEqual(['99887766.fcs', '142857001.fcs', '142857002.fcs']);

    expect(
      applySampleNaming(study.samples, { mode: 'filename' }, true).map((s) => s.name),
    ).toEqual(['WT_Vehicle', '142857001', '142857002']);

    expect(
      applySampleNaming(study.samples, { mode: 'tube' }, true).map((s) => s.name),
    ).toEqual(['InternalTube', 'CD8_Stim', 'Mouse04_Spleen']);

    expect(
      applySampleNaming(
        study.samples,
        { mode: 'template', template: '{WELL ID} · {TUBE NAME}', stripPrefix: 'CD8_' },
        true,
      ).map((s) => s.name),
    ).toEqual(['InternalTube', 'B04 · CD8_Stim', '142857002']);

    expect(
      resolveSampleName(
        study.samples[0],
        { mode: 'filename', stripPrefix: 'WT_' },
        true,
      ),
    ).toBe('Vehicle');

    // Discovered keywords filter out technical $P* / $BEGINDATA fields and expose useful tokens
    const discovered = listDisplayableKeywords(study.samples);
    const keys = discovered.map((k) => k.key);
    expect(keys).toContain('FILENAME');
    expect(keys).toContain('$FIL');
    expect(keys).toContain('TUBE NAME');
    expect(keys).toContain('SPECIMEN NAME');
    expect(keys).toContain('WELL ID');
    expect(keys.some((k) => /^\$P\d+/i.test(k))).toBe(false);
    expect(keys.some((k) => /^\$BEGINDATA$/i.test(k))).toBe(false);
  });

  it('propagates custom display names to CSV & group stats and roundtrips through saved .flowcyto.json', () => {
    const baseStudy = jobs.fixture('pbmc');
    const f1 = makeFcsWithKeywords({ $FIL: '100001.fcs', 'TUBE NAME': 'Vehicle_Rep1' }, 10);
    const f2 = makeFcsWithKeywords({ $FIL: '100002.fcs', 'TUBE NAME': 'Drug_Rep1' }, 20);

    const migrated = jobs.migrate(
      [
        { name: '100001.fcs', bytes: f1 },
        { name: '100002.fcs', bytes: f2 },
      ],
      baseStudy,
      0,
      undefined,
      'replace',
    ).study;

    const naming = { mode: 'tube' as const, stripSuffix: '_Rep1' };
    const renamedSamples = applySampleNaming(
      migrated.samples.map((s, i) => (i === 1 ? { ...s, customName: 'Drug 10uM' } : s)),
      naming,
      true,
    );
    const updatedStudy = { ...migrated, sampleNaming: naming, samples: renamedSamples };

    expect(updatedStudy.samples.map((s) => s.name)).toEqual(['Vehicle', 'Drug 10uM']);

    // Group stats & CSV emit the customized display names (not "100001.fcs")
    const group = jobs.groupStats(updatedStudy.samples, 'FSC-A', false);
    expect(group.rows.map((r) => r[0])).toEqual(['Vehicle', 'Drug 10uM']);

    const singleCsv = jobs.csv(updatedStudy.samples[0].data, [], 'FSC-A', updatedStudy.samples[0].name);
    expect(singleCsv).toContain('Sample,GateID');

    // Save & restore workspace preserves both sampleNaming rule and custom per-sample overrides
    const wsJson = c.serializeWorkspaceJson(snapshot(updatedStudy, 0));
    const restored = jobs.migrate(
      [
        { name: '100001.fcs', bytes: f1 },
        { name: '100002.fcs', bytes: f2 },
        { name: 'study.flowcyto.json', bytes: new TextEncoder().encode(wsJson) },
      ],
      baseStudy,
      0,
      undefined,
      'replace',
    ).study;

    expect(restored.sampleNaming).toEqual(naming);
    expect(restored.samples.map((s) => s.name)).toEqual(['Vehicle', 'Drug 10uM']);
    expect(restored.samples[1].customName).toBe('Drug 10uM');
  });
});
