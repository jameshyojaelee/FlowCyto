import { describe, expect, it } from 'vitest';
import {
  migrateWorkspace,
  parseCompensationMatrixText,
  parseFcs,
  parseGatingMl,
  parseSpectralMatrixText,
  parseSpectralSpilloverKeyword,
  parseSpilloverKeyword,
  parseWsp,
  unmixSpectral,
  writeFcs,
  type ChannelMeta,
  type FcsDataset,
} from '../src/index.js';

/**
 * Build a realistic BD FACSDiscover S8 7 x 78 spectral signature fixture:
 * 5 lasers (22 UV, 20 Violet, 16 Blue, 12 Yellow-Green, 8 Red = 78 fluorescence detectors)
 * resolving 6 fluorescent markers + Autofluorescence.
 */
function createFacsDiscoverS8Fixture() {
  const detectors: string[] = [
    ...Array.from({ length: 22 }, (_, i) => `UV${i + 1} (${375 + i * 20})-A`),
    ...Array.from({ length: 20 }, (_, i) => `V${i + 1} (${420 + i * 20})-A`),
    ...Array.from({ length: 16 }, (_, i) => `B${i + 1} (${500 + i * 20})-A`),
    ...Array.from({ length: 12 }, (_, i) => `YG${i + 1} (${575 + i * 20})-A`),
    ...Array.from({ length: 8 }, (_, i) => `R${i + 1} (${660 + i * 25})-A`),
  ];
  expect(detectors).toHaveLength(78);

  const markers = [
    'LiveDead Calcein Violet AM*-A',
    'eGFP-A',
    'eYFP-A',
    'mCherry-A',
    'mKO2*-A',
    'DRAQ5*-A',
  ];
  const afName = 'Autofluorescence-A';
  const endmembers = [...markers, afName];
  expect(endmembers).toHaveLength(7);

  // Peak detector centers and Gaussian widths across the 78 detectors so columns are well-conditioned
  const peaks = [
    { center: 24, width: 3.5 }, // Calcein Violet (Violet)
    { center: 43, width: 3.2 }, // eGFP (Blue)
    { center: 46, width: 3.2 }, // eYFP (Blue, overlapping eGFP)
    { center: 62, width: 3.5 }, // mCherry (YG)
    { center: 59, width: 3.0 }, // mKO2 (YG)
    { center: 73, width: 3.0 }, // DRAQ5 (Red)
    { center: 8, width: 9.0 },  // Autofluorescence (broad UV/Violet)
  ];

  // N x M (7 endmembers x 78 detectors), peak-normalized to 1.0
  const endmemberByDetector: number[][] = peaks.map(({ center, width }) => {
    const raw = detectors.map((_, d) => {
      const z = (d - center) / width;
      return Math.exp(-0.5 * z * z) + 0.005 * Math.exp(-0.5 * ((d - (center + 15)) / 8) ** 2);
    });
    const peak = Math.max(...raw);
    return raw.map((v) => Number((v / peak).toFixed(8)));
  });

  return { detectors, markers, afName, endmembers, endmemberByDetector };
}

function pearsonR(a: ArrayLike<number>, b: ArrayLike<number>): number {
  const n = a.length;
  let sa = 0;
  let sb = 0;
  for (let i = 0; i < n; i++) {
    sa += a[i];
    sb += b[i];
  }
  const ma = sa / n;
  const mb = sb / n;
  let num = 0;
  let da = 0;
  let db = 0;
  for (let i = 0; i < n; i++) {
    const xa = a[i] - ma;
    const xb = b[i] - mb;
    num += xa * xb;
    da += xa * xa;
    db += xb * xb;
  }
  return num / Math.sqrt(da * db);
}

describe('rectangular N x M spectral matrices (BD FACSDiscover S8 7 x 78)', () => {
  it('parses FlowJo .wsp 7 x 78 <transforms:spilloverMatrix> as a full SpectralUnmixingModel without truncating to 7 x 7', () => {
    const { detectors, markers, endmembers, endmemberByDetector } = createFacsDiscoverS8Fixture();

    const paramsXml = endmembers
      .map(
        (em, idx) =>
          `      <data-type:parameter data-type:name="${detectors[idx]}" userProvidedCompInfix="${em} (SW-unmix)"/>`,
      )
      .join('\n');

    const rowsXml = endmembers
      .map((em, r) => {
        const coeffs = detectors
          .map(
            (det, c) =>
              `        <transforms:coefficient data-type:parameter="${det}" transforms:value="${endmemberByDetector[r][c]}"/>`,
          )
          .join('\n');
        return `      <transforms:spillover data-type:parameter="${detectors[r]}" userProvidedCompInfix="${em} (SW-unmix)">\n${coeffs}\n      </transforms:spillover>`;
      })
      .join('\n');

    const wspXml = `<?xml version="1.0" encoding="UTF-8"?>
<Workspace version="20.0" xmlns:transforms="http://www.isac-net.org/std/Gating-ML/v2.0/transformations" xmlns:data-type="http://www.isac-net.org/std/Gating-ML/v2.0/datatypes">
  <Matrices>
    <transforms:spilloverMatrix spectral="1" weightOptAlgorithmType="OLS" prefix="Comp-" name="Acquisition-defined" transforms:id="s8_spectral_mat">
      <data-type:parameters>
${paramsXml}
      </data-type:parameters>
${rowsXml}
    </transforms:spilloverMatrix>
  </Matrices>
  <SampleList>
    <Sample>
      <DataSet uri="file:/data/S8_Sample.fcs" sampleID="1"/>
      <SampleNode name="S8_Sample.fcs" sampleID="1" count="5000"/>
    </Sample>
  </SampleList>
</Workspace>`;

    const wsp = parseWsp(wspXml);
    expect(wsp.spilloverMatrices).toHaveLength(0);
    expect(wsp.unmixingModels).toHaveLength(1);

    const mig = migrateWorkspace({
      sourceType: 'wsp',
      fileName: 's8_20250815.wsp',
      content: wspXml,
    });
    expect(mig.workspace.compensationMatrices).toHaveLength(0);
    expect(mig.workspace.unmixingModels).toHaveLength(1);
    expect(mig.importedMatrices).toBe(1);

    const model = mig.workspace.unmixingModels[0];
    expect(model.detectors).toHaveLength(78);
    expect(model.endmembers).toHaveLength(7);
    expect(model.fluorophores).toHaveLength(6);
    expect(model.fluorophores!.map((f) => f.replace(/\s*\(SW-unmix\)$/, ''))).toEqual(markers);
    expect(model.includeAutofluorescence).toBe(true);
    expect(model.autofluorescenceSignature).toHaveLength(78);
    expect(model.signatures).toHaveLength(78);
    expect(model.signatures[0]).toHaveLength(7);
    expect(model.method).toBe('ols');
    expect(model.signatures[73][5]).toBeCloseTo(endmemberByDetector[5][73], 6);
    expect(model.autofluorescenceSignature![8]).toBeCloseTo(endmemberByDetector[6][8], 6);
  });

  it('parses ISAC Gating-ML 2.0 7 x 78 <transforms:spectrumMatrix> into a full SpectralUnmixingModel', () => {
    const { detectors, markers, endmembers, endmemberByDetector } = createFacsDiscoverS8Fixture();

    const fluorXml = endmembers
      .map((em) => `      <data-type:fcs-dimension data-type:name="${em}"/>`)
      .join('\n');
    const detXml = detectors
      .map((det) => `      <data-type:fcs-dimension data-type:name="${det}"/>`)
      .join('\n');
    const specXml = endmemberByDetector
      .map(
        (row) =>
          `    <transforms:spectrum>\n${row
            .map((v) => `      <transforms:coefficient transforms:value="${v}"/>`)
            .join('\n')}\n    </transforms:spectrum>`,
      )
      .join('\n');

    const gmlXml = `<?xml version="1.0" encoding="UTF-8"?>
<gating:Gating-ML xmlns:gating="http://www.isac-net.org/std/Gating-ML/v2.0/gating" xmlns:transforms="http://www.isac-net.org/std/Gating-ML/v2.0/transformations" xmlns:data-type="http://www.isac-net.org/std/Gating-ML/v2.0/datatypes">
  <transforms:spectrumMatrix transforms:id="s8_gml_spec">
    <transforms:fluorochromes>
${fluorXml}
    </transforms:fluorochromes>
    <transforms:detectors>
${detXml}
    </transforms:detectors>
${specXml}
  </transforms:spectrumMatrix>
</gating:Gating-ML>`;

    const parsed = parseGatingMl(gmlXml);
    expect(parsed.spilloverMatrices).toBeUndefined();
    expect(parsed.unmixingModels).toHaveLength(1);

    const mig = migrateWorkspace({
      sourceType: 'gatingml',
      fileName: 's8_spectrum.xml',
      content: gmlXml,
    });
    expect(mig.workspace.compensationMatrices).toHaveLength(0);
    expect(mig.workspace.unmixingModels).toHaveLength(1);
    const model = mig.workspace.unmixingModels[0];
    expect(model.detectors).toEqual(detectors);
    expect(model.endmembers).toEqual(endmembers);
    expect(model.fluorophores).toEqual(markers);
    expect(model.includeAutofluorescence).toBe(true);
    expect(model.autofluorescenceSignature).toHaveLength(78);
    expect(model.signatures).toHaveLength(78);
    expect(model.signatures[43][1]).toBeCloseTo(endmemberByDetector[1][43], 6);
  });

  it('parses CSV and TSV in both 7 x 78 and 78 x 7 orientations identically and refuses silent truncation in parseCompensationMatrixText', () => {
    const { detectors, markers, endmembers, endmemberByDetector } = createFacsDiscoverS8Fixture();

    // Orientation 1: 7 endmember rows x 78 detector columns
    const csv7x78 = [
      ['Marker', ...detectors].join(','),
      ...endmembers.map((em, r) => [em, ...endmemberByDetector[r]].join(',')),
    ].join('\n');
    const tsv7x78 = [
      ['Marker', ...detectors].join('\t'),
      ...endmembers.map((em, r) => [em, ...endmemberByDetector[r]].join('\t')),
    ].join('\n');

    // Orientation 2: 78 detector rows x 7 endmember columns
    const csv78x7 = [
      ['Detector', ...endmembers].join(','),
      ...detectors.map((det, d) =>
        [det, ...endmembers.map((_, f) => endmemberByDetector[f][d])].join(','),
      ),
    ].join('\n');
    const tsv78x7 = [
      ['Detector', ...endmembers].join('\t'),
      ...detectors.map((det, d) =>
        [det, ...endmembers.map((_, f) => endmemberByDetector[f][d])].join('\t'),
      ),
    ].join('\n');

    // parseCompensationMatrixText MUST reject rectangular matrices instead of truncating 78 x 7 to 7 x 7!
    expect(() => parseCompensationMatrixText(csv78x7, 'csv')).toThrow(/rectangular/i);
    expect(() => parseCompensationMatrixText(tsv78x7, 'tsv')).toThrow(/rectangular/i);
    expect(() => parseCompensationMatrixText(csv7x78, 'csv')).toThrow(/rectangular/i);
    expect(() => parseCompensationMatrixText(tsv7x78, 'tsv')).toThrow(/rectangular/i);

    const mCsv7x78 = parseSpectralMatrixText(csv7x78, 'csv');
    const mTsv7x78 = parseSpectralMatrixText(tsv7x78, 'tsv');
    const mCsv78x7 = parseSpectralMatrixText(csv78x7, 'csv');
    const mTsv78x7 = parseSpectralMatrixText(tsv78x7, 'tsv');

    for (const m of [mCsv7x78, mTsv7x78, mCsv78x7, mTsv78x7]) {
      expect(m.detectors).toEqual(detectors);
      expect(m.endmembers).toEqual(endmembers);
      expect(m.fluorophores).toEqual(markers);
      expect(m.includeAutofluorescence).toBe(true);
      expect(m.autofluorescenceSignature).toHaveLength(78);
      expect(m.signatures).toEqual(mCsv7x78.signatures);
    }

    // migrateWorkspace auto-routes rectangular CSV/TSV into workspace.unmixingModels
    const migCsv = migrateWorkspace({ fileName: 's8_78x7.csv', content: csv78x7 });
    expect(migCsv.workspace.compensationMatrices).toHaveLength(0);
    expect(migCsv.workspace.unmixingModels).toHaveLength(1);
    expect(migCsv.workspace.unmixingModels[0].detectors).toHaveLength(78);
    expect(migCsv.workspace.unmixingModels[0].fluorophores).toHaveLength(6);

    const migTsv = migrateWorkspace({ fileName: 's8_7x78.tsv', content: tsv7x78 });
    expect(migTsv.workspace.compensationMatrices).toHaveLength(0);
    expect(migTsv.workspace.unmixingModels).toHaveLength(1);
    expect(migTsv.workspace.unmixingModels[0].signatures).toEqual(mCsv7x78.signatures);
  });

  it('guards FCS $SPILLOVER against silent truncation and parses rectangular $SPILLOVER and BD S8 BDSPECTRAL keywords into dataset.spectralModel', () => {
    const { detectors, markers, endmembers, endmemberByDetector } = createFacsDiscoverS8Fixture();

    // Variant 1 rectangular $SPILLOVER: <nF>,<f1..nF>,<nD>,<d1..nD>,<nF*nD values>
    const rectKwV1 = [
      String(endmembers.length),
      ...endmembers,
      String(detectors.length),
      ...detectors,
      ...endmemberByDetector.flat().map(String),
    ].join(',');

    // Variant 2 rectangular $SPILLOVER: <nR>,<nC>,<r1..nR>,<c1..nC>,<nR*nC values>
    const rectKwV2 = [
      String(endmembers.length),
      String(detectors.length),
      ...endmembers,
      ...detectors,
      ...endmemberByDetector.flat().map(String),
    ].join(',');

    // parseSpilloverKeyword MUST NOT silently truncate rectangular 7 x 78 to 7 x 7
    expect(() => parseSpilloverKeyword(rectKwV1, '$SPILLOVER')).toThrow(/rectangular/i);
    expect(() => parseSpilloverKeyword(rectKwV2, '$SPILLOVER')).toThrow(/rectangular/i);

    const mV1 = parseSpectralSpilloverKeyword(rectKwV1, '$SPILLOVER');
    const mV2 = parseSpectralSpilloverKeyword(rectKwV2, '$SPILLOVER');
    expect(mV1).toBeDefined();
    expect(mV2).toBeDefined();
    expect(mV1!.detectors).toEqual(detectors);
    expect(mV1!.endmembers).toEqual(endmembers);
    expect(mV1!.fluorophores).toEqual(markers);
    expect(mV1!.includeAutofluorescence).toBe(true);
    expect(mV1!.signatures).toEqual(mV2!.signatures);

    // End-to-end writeFcs -> parseFcs with rectangular $SPILLOVER AND BD FACSDiscover S8 BDSPECTRAL keywords
    const channels: ChannelMeta[] = detectors.map((name, i) => ({
      index: i + 1,
      name,
      stain: '',
      label: name,
      range: 262144,
      bits: 32,
      amplification: [0, 0],
      gain: 1,
      isScatterOrTime: false,
    }));
    const dummyCols = channels.map(() => new Float32Array([100, 200]));
    const baseDs: FcsDataset = {
      version: 'FCS3.1',
      keywords: {
        $SPILLOVER: rectKwV1,
      },
      channels,
      columns: dummyCols,
      eventCount: 2,
      modality: 'spectral',
      byteOrder: 'LE',
      dataType: 'F',
      delimiter: '/',
      sampleName: 'S8_RectSpill.fcs',
    };
    // Verify parseFcs directly on raw FCS bytes containing a rectangular $SPILLOVER keyword
    const rawNoSpill = writeFcs(
      { ...baseDs, keywords: { $CYT: 'BD FACSDiscover S8' } },
      { version: 'FCS3.1' },
    );
    const hdrText = new TextDecoder('ascii').decode(rawNoSpill.subarray(0, 58));
    const textStart = Number(hdrText.slice(10, 18).trim());
    const textEnd = Number(hdrText.slice(18, 26).trim());
    const dataStart = Number(hdrText.slice(26, 34).trim());
    const dataEnd = Number(hdrText.slice(34, 42).trim());
    const origText = new TextDecoder('utf-8').decode(rawNoSpill.subarray(textStart, textEnd + 1));
    const origData = rawNoSpill.subarray(dataStart, dataEnd + 1);
    const delim = origText[0];
    const injectedTextStr = `${origText}$SPILLOVER${delim}${rectKwV1}${delim}`;
    const injectedTextBytes = new TextEncoder().encode(injectedTextStr);
    const newTextEnd = textStart + injectedTextBytes.length - 1;
    const newDataStart = newTextEnd + 1;
    const newDataEnd = newDataStart + origData.length - 1;
    const patchedTextStr = injectedTextStr
      .replace(new RegExp(`(\\$BEGINDATA\\${delim})\\d+`), `$1${newDataStart}`)
      .replace(new RegExp(`(\\$ENDDATA\\${delim})\\d+`), `$1${newDataEnd}`);
    const patchedTextBytes = new TextEncoder().encode(patchedTextStr);
    const finalTextEnd = textStart + patchedTextBytes.length - 1;
    const finalDataStart = finalTextEnd + 1;
    const finalDataEnd = finalDataStart + origData.length - 1;
    const finalTextStr = injectedTextStr
      .replace(new RegExp(`(\\$BEGINDATA\\${delim})\\d+`), `$1${finalDataStart}`)
      .replace(new RegExp(`(\\$ENDDATA\\${delim})\\d+`), `$1${finalDataEnd}`);
    const finalTextBytes = new TextEncoder().encode(finalTextStr);
    const rawRectFcs = new Uint8Array(finalDataEnd + 1);
    const pad8 = (v: number) => String(v).padStart(8, ' ');
    const newHeader = `FCS3.1    ${pad8(textStart)}${pad8(finalTextEnd)}${pad8(finalDataStart)}${pad8(finalDataEnd)}${pad8(0)}${pad8(0)}`;
    rawRectFcs.set(new TextEncoder().encode(newHeader), 0);
    rawRectFcs.fill(0x20, newHeader.length, textStart);
    rawRectFcs.set(finalTextBytes, textStart);
    rawRectFcs.set(origData, finalDataStart);

    const parsedRectSpillFcs = parseFcs(rawRectFcs);
    expect(parsedRectSpillFcs.spillover).toBeUndefined();
    expect(parsedRectSpillFcs.spectralModel).toBeDefined();
    expect(parsedRectSpillFcs.spectralModel!.detectors).toEqual(detectors);
    expect(parsedRectSpillFcs.spectralModel!.endmembers).toEqual(endmembers);
    expect(parsedRectSpillFcs.spectralModel!.fluorophores).toEqual(markers);
    expect(parsedRectSpillFcs.spectralModel!.includeAutofluorescence).toBe(true);

    // Also verify $UNMIXING roundtrip via writeFcs -> parseFcs
    const dsWithUnmixing: FcsDataset = {
      ...baseDs,
      keywords: { $UNMIXING: rectKwV1 },
    };
    const reparsedUnmix = parseFcs(writeFcs(dsWithUnmixing, { version: 'FCS3.1' }));
    expect(reparsedUnmix.spectralModel).toBeDefined();
    expect(reparsedUnmix.spectralModel!.detectors).toHaveLength(78);
    expect(reparsedUnmix.spectralModel!.fluorophores).toHaveLength(6);
    expect(reparsedUnmix.spectralModel!.includeAutofluorescence).toBe(true);

    // Also test BD FACSDiscover S8 real-world 78x78 padded SPILL + BDSPECTRAL IDX + BDSPECTRAL UNMIXED
    const padded78 = Array.from({ length: 78 }, (_, r) =>
      r < 7
        ? [...endmemberByDetector[r]]
        : Array.from({ length: 78 }, (_, c) => (r === c ? 1 : 0)),
    );
    const s8Ds: FcsDataset = {
      ...baseDs,
      keywords: {
        'BDSPECTRAL IDX': '0,1,2,3,4,5,6',
        'BDSPECTRAL UNMIXED': endmembers.join(','),
        'BDSPECTRAL UNMIXING METHOD': 'SpectralFX',
      },
      spillover: {
        channels: detectors,
        matrix: padded78,
        sourceKeyword: 'SPILL',
      },
    };
    const reparsedS8 = parseFcs(writeFcs(s8Ds, { version: 'FCS3.1' }));
    expect(reparsedS8.spectralModel).toBeDefined();
    expect(reparsedS8.spectralModel!.detectors).toEqual(detectors);
    expect(reparsedS8.spectralModel!.endmembers).toEqual(endmembers);
    expect(reparsedS8.spectralModel!.fluorophores).toEqual(markers);
    expect(reparsedS8.spectralModel!.includeAutofluorescence).toBe(true);
    expect(reparsedS8.spectralModel!.autofluorescenceSignature).toHaveLength(78);
  });

  it('recovers all 6 fluorescent markers and Autofluorescence via end-to-end OLS unmixing (r > 0.999) on a 78-detector dataset', () => {
    const { detectors, endmembers, endmemberByDetector } = createFacsDiscoverS8Fixture();

    const csv7x78 = [
      ['Marker', ...detectors].join(','),
      ...endmembers.map((em, r) => [em, ...endmemberByDetector[r]].join(',')),
    ].join('\n');
    const model = parseSpectralMatrixText(csv7x78, 'csv');

    // Deterministic synthetic 78-detector dataset with known true abundances + low detector noise
    const nEvents = 800;
    let seed = 1337;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0x100000000;
    };
    const randn = () => {
      const u1 = Math.max(1e-9, rand());
      const u2 = rand();
      return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
    };

    const trueAbundances: Float32Array[] = endmembers.map(() => new Float32Array(nEvents));
    for (let e = 0; e < nEvents; e++) {
      for (let f = 0; f < endmembers.length; f++) {
        const base = f === 6 ? 1500 : rand() < 0.45 ? 12000 : 800;
        trueAbundances[f][e] = Math.max(0, base + randn() * (f === 6 ? 300 : 2500));
      }
    }

    const detColumns: Float32Array[] = detectors.map((_, d) => {
      const col = new Float32Array(nEvents);
      for (let e = 0; e < nEvents; e++) {
        let val = 0;
        for (let f = 0; f < endmembers.length; f++) {
          val += model.signatures[d][f] * trueAbundances[f][e];
        }
        col[e] = val + randn() * 15;
      }
      return col;
    });

    const channels: ChannelMeta[] = [
      {
        index: 1,
        name: 'FSC-A',
        stain: '',
        label: 'FSC-A',
        range: 262144,
        bits: 32,
        amplification: [0, 0],
        gain: 1,
        isScatterOrTime: true,
      },
      ...detectors.map((name, i) => ({
        index: i + 2,
        name,
        stain: '',
        label: name,
        range: 262144,
        bits: 32,
        amplification: [0, 0] as [number, number],
        gain: 1,
        isScatterOrTime: false,
      })),
    ];

    const syntheticDs: FcsDataset = {
      version: 'FCS3.1',
      keywords: { $CYT: 'BD FACSDiscover S8' },
      channels,
      columns: [new Float32Array(nEvents).fill(100000), ...detColumns],
      eventCount: nEvents,
      modality: 'spectral',
      byteOrder: 'LE',
      dataType: 'F',
      delimiter: '/',
      sampleName: 'S8_Synthetic_78Det.fcs',
    };

    const unmixed = unmixSpectral(syntheticDs, model, 'ols');
    expect(unmixed.unobservableEventCount).toBe(0);
    expect(Number.isFinite(unmixed.meanRmsResidual)).toBe(true);
    expect(unmixed.meanRmsResidual).toBeLessThan(30);

    for (let f = 0; f < endmembers.length; f++) {
      const chIdx = unmixed.dataset.channels.findIndex((c) => c.name === endmembers[f]);
      expect(chIdx).toBeGreaterThanOrEqual(0);
      const r = pearsonR(trueAbundances[f], unmixed.dataset.columns[chIdx]);
      expect(r).toBeGreaterThan(0.999);
    }
  });
});
