import { deflateRawSync } from 'node:zlib';
import {
  encodeSimpleFcs31,
  generateCellCycleAndProliferationFixture,
  generateCytofFixture,
  generateMultiplexBeadFixture,
  generatePbmcStarterBundle,
  generateSpectralAuroraBundle,
} from '@flowcyto/cyto-data';
import { encodeSimpleFcs31 as encodeSimpleFcs31Src } from '../../cyto-data/src/fcs-writer.js';
import { describe, expect, it } from 'vitest';
import {
  buildAcsTocXml,
  crc32,
  detectModality,
  formatFcsHeader,
  isFcsBytes,
  listAcsFcsKeys,
  parseAcs,
  parseFcs,
  parseLmd,
  writeAcs,
  writeFcs,
  writeLmd,
  type FcsDataset,
} from '../src/index.js';

describe('FCS 2.0/3.0/3.1/3.2, LMD, and ACS codecs', () => {
  it('losslessly roundtrips FCS 3.1 float32 LE & BE preserving all keywords, $SPILLOVER, and $TIMESTEP', () => {
    const bundle = generatePbmcStarterBundle(600);
    const rawBytes = bundle.files['PBMC_Healthy_Donor1.fcs'];
    const parsed = parseFcs(rawBytes);

    expect(parsed.version).toBe('FCS3.1');
    expect(parsed.eventCount).toBe(600);
    expect(parsed.channels.length).toBe(14);
    expect(parsed.modality).toBe('conventional');
    expect(parsed.timestep).toBeCloseTo(0.01, 6);
    expect(parsed.spillover).toBeDefined();
    expect(parsed.spillover!.channels.length).toBe(8);
    expect(parsed.columns[0]).toBeInstanceOf(Float32Array);

    // Inject custom vendor keywords containing the delimiter '/' to test doubled-delimiter escaping
    const augmented: FcsDataset = {
      ...parsed,
      keywords: {
        ...parsed.keywords,
        CUSTOM_PATH: 'lab/donor1/tube/A',
        $INST: 'NYGC/Core/Fortessa',
      },
    };

    // Roundtrip LE and BE
    for (const byteOrder of ['LE', 'BE'] as const) {
      const encoded = writeFcs(augmented, { version: 'FCS3.1', dataType: 'F', byteOrder });
      const re = parseFcs(encoded);
      expect(re.byteOrder).toBe(byteOrder);
      expect(re.eventCount).toBe(600);
      expect(re.keywords.CUSTOM_PATH).toBe('lab/donor1/tube/A');
      expect(re.keywords.$INST).toBe('NYGC/Core/Fortessa');
      expect(re.keywords.$FIL).toBe('PBMC_Healthy_Donor1.fcs');
      expect(re.timestep).toBeCloseTo(0.01, 6);
      expect(re.spillover!.matrix).toEqual(parsed.spillover!.matrix);
      for (let c = 0; c < parsed.channels.length; c++) {
        for (let e = 0; e < 25; e++) {
          expect(re.columns[c][e]).toBeCloseTo(parsed.columns[c][e], 3);
        }
      }
    }
  });

  it('supports FCS 2.0, 3.0, 3.2, D/I/A data types, and arbitrary TEXT delimiters', () => {
    const bundle = generatePbmcStarterBundle(200);
    const base = parseFcs(bundle.files['PBMC_Stimulated_Donor1.fcs']);

    // FCS 3.2 float64 ('D') with '|' delimiter
    const fcs32D = writeFcs(base, {
      version: 'FCS3.2',
      dataType: 'D',
      byteOrder: 'BE',
      delimiter: '|',
    });
    const parsed32D = parseFcs(fcs32D);
    expect(parsed32D.version).toBe('FCS3.2');
    expect(parsed32D.dataType).toBe('D');
    expect(parsed32D.byteOrder).toBe('BE');
    expect(parsed32D.delimiter).toBe('|');
    expect(parsed32D.columns[0][10]).toBeCloseTo(base.columns[0][10], 2);

    // FCS 2.0 integer ('I') with form-feed delimiter '\x0c'
    const intDataset: FcsDataset = {
      ...base,
      eventCount: 50,
      columns: base.columns.map((col) => {
        const out = new Float32Array(50);
        for (let i = 0; i < 50; i++) out[i] = Math.max(0, Math.min(60000, Math.round(col[i] / 5)));
        return out;
      }),
      channels: base.channels.map((ch) => ({ ...ch, bits: 16, range: 65536 })),
    };
    const fcs20I = writeFcs(intDataset, {
      version: 'FCS2.0',
      dataType: 'I',
      byteOrder: 'LE',
      delimiter: '\x0c',
    });
    const parsed20I = parseFcs(fcs20I);
    expect(parsed20I.version).toBe('FCS2.0');
    expect(parsed20I.dataType).toBe('I');
    expect(parsed20I.delimiter).toBe('\x0c');
    for (let e = 0; e < 50; e++) {
      expect(parsed20I.columns[0][e]).toBe(intDataset.columns[0][e]);
    }

    // FCS 3.0 ASCII ('A')
    const fcs30A = writeFcs(intDataset, { version: 'FCS3.0', dataType: 'A' });
    const parsed30A = parseFcs(fcs30A);
    expect(parsed30A.version).toBe('FCS3.0');
    expect(parsed30A.dataType).toBe('A');
    expect(parsed30A.eventCount).toBe(50);
    expect(parsed30A.columns[0][15]).toBeCloseTo(intDataset.columns[0][15], 1);
  });

  it('auto-detects all 5 cytometry modalities accurately', () => {
    expect(parseFcs(generatePbmcStarterBundle(300).files['PBMC_Healthy_Donor1.fcs']).modality).toBe(
      'conventional',
    );
    expect(
      parseFcs(generateSpectralAuroraBundle(300).files['Spectral_Aurora_PBMC.fcs']).modality,
    ).toBe('spectral');
    expect(parseFcs(generateCytofFixture(300).files['CyTOF_Helios_PBMC.fcs']).modality).toBe(
      'cytof',
    );
    expect(
      parseFcs(generateCellCycleAndProliferationFixture(300).files['CellCycle_PI_CFSE.fcs'])
        .modality,
    ).toBe('cell_cycle');
    expect(
      parseFcs(generateMultiplexBeadFixture(300).files['LEGENDplex_Cytokine_Beads.fcs']).modality,
    ).toBe('bead');
  });

  it('roundtrips Beckman Coulter .lmd multi-dataset $NEXTDATA archives', () => {
    const bundle = generatePbmcStarterBundle(200);
    const ds1 = parseFcs(bundle.files['PBMC_Healthy_Donor1.fcs']);
    const lmdBytes = writeLmd([ds1], { includeFcs20Header: true });
    const lmd = parseLmd(lmdBytes);

    expect(lmd.datasets).toHaveLength(2);
    expect(lmd.datasets[0].version).toBe('FCS2.0');
    expect(lmd.datasets[1].version).toBe('FCS3.0');
    expect(lmd.primaryIndex).toBe(1);
    expect(lmd.primary.eventCount).toBe(200);
    expect(lmd.primary.columns[0][25]).toBeCloseTo(ds1.columns[0][25], 2);
  });

  it('roundtrips ISAC Archival Cytometry Standard (.acs) ZIP + TOC.xml and validates CRC32', () => {
    const bundle = generatePbmcStarterBundle(150);
    const fcsBytes = bundle.files['PBMC_Healthy_Donor1.fcs'];
    const wsBytes = new TextEncoder().encode(JSON.stringify({ schemaVersion: '1.0.0' }));

    const acsBytes = writeAcs(
      {
        'PBMC_Healthy_Donor1.fcs': fcsBytes,
        'workspace.flowcyto.json': wsBytes,
      },
      { 'PBMC_Healthy_Donor1.fcs': 'Primary donor sample' },
    );

    const parsed = parseAcs(acsBytes);
    expect(parsed.tocEntries).toHaveLength(2);
    expect(parsed.tocEntries[0].description).toBe('Primary donor sample');
    expect(Buffer.compare(parsed.files['PBMC_Healthy_Donor1.fcs'], fcsBytes)).toBe(0);
    expect(Buffer.compare(parsed.files['workspace.flowcyto.json'], wsBytes)).toBe(0);

    // Flip a byte inside stored FCS payload to verify CRC32 integrity enforcement
    const corrupted = new Uint8Array(acsBytes);
    corrupted[Math.floor(corrupted.length / 2)] ^= 0xff;
    expect(() => parseAcs(corrupted)).toThrow(/CRC32 mismatch/);
  });

  it('correctly classifies Attune NxT and compensation beads as conventional (never CyTOF or multiplex bead)', () => {
    const baseChannels = parseFcs(generatePbmcStarterBundle(60).files['PBMC_Healthy_Donor1.fcs']).channels;

    expect(detectModality({ $CYT: 'Thermo Fisher Attune NxT', $FIL: 'Donor1.fcs' }, baseChannels)).toBe(
      'conventional',
    );
    expect(detectModality({ $CYT: 'Attune NxT Acoustic Focusing', $FIL: 'Sample.fcs' }, baseChannels)).toBe(
      'conventional',
    );
    expect(detectModality({ $CYT: 'BD LSRFortessa', $FIL: 'Comp_Beads_FITC.fcs' }, baseChannels)).toBe(
      'conventional',
    );
    expect(detectModality({ $CYT: 'BD FACSymphony', $FIL: 'UltraComp_eBeads_PE.fcs' }, baseChannels)).toBe(
      'conventional',
    );
    expect(detectModality({ $CYT: 'CyTOF XT', $FIL: 'MassCyto.fcs' }, baseChannels)).toBe('cytof');
    expect(detectModality({ $CYT: 'Fluidigm Helios', $FIL: 'MassCyto.fcs' }, baseChannels)).toBe('cytof');
    expect(detectModality({ $CYT: 'BD LSRFortessa', $FIL: 'BD_CBA_Cytokines.fcs' }, baseChannels)).toBe('bead');
  });

  it('preserves UTF-8 markers (IFN-γ, TNF-α, µL), keeps float $PnG as metadata, applies integer $PnG/$PnE, and handles >100MB offsets', () => {
    // 1. UTF-8 TEXT segment roundtrip + FCS 3.1 spec: $PnG does NOT divide float ('F') / double ('D') data
    const utf8Fcs = encodeSimpleFcs31({
      channels: [
        { name: 'FSC-A', stain: 'FSC-A', range: 262144, gain: 4 },
        { name: 'BV421-A', stain: 'IFN-γ', range: 262144, gain: 1 },
        { name: 'PE-A', stain: 'TNF-α', range: 262144, gain: 1 },
      ],
      columns: [
        new Float32Array([40000, 80000, 120000]),
        new Float32Array([100, 5000, 25000]),
        new Float32Array([200, 3000, 18000]),
      ],
      keywords: {
        $FIL: 'Cytokine_IFN-γ_TNF-α.fcs',
        $VOL: '50 µL',
      },
    });
    const parsedUtf8 = parseFcs(utf8Fcs);
    expect(parsedUtf8.channels[1].stain).toBe('IFN-γ');
    expect(parsedUtf8.channels[2].stain).toBe('TNF-α');
    expect(parsedUtf8.keywords.$VOL).toBe('50 µL');
    // Per FCS 3.0/3.1/3.2, $P1G=4 is stored as hardware gain metadata and MUST NOT divide $DATATYPE=F values
    expect(parsedUtf8.channels[0].gain).toBe(4);
    expect(parsedUtf8.columns[0][0]).toBeCloseTo(40000, 2);
    expect(parsedUtf8.columns[0][1]).toBeCloseTo(80000, 2);
    expect(parsedUtf8.columns[0][2]).toBeCloseTo(120000, 2);

    // Roundtrip via writeFcs in F and D data types preserves float/double values and strips $P1G per FCS 3.2
    // so external tools (FlowIO / flowCore) never double-divide float channels by hardware gain
    for (const dt of ['F', 'D'] as const) {
      const rewritten = writeFcs(parsedUtf8, { dataType: dt, version: 'FCS3.1' });
      const re = parseFcs(rewritten);
      expect(re.channels[1].stain).toBe('IFN-γ');
      expect(re.channels[2].stain).toBe('TNF-α');
      expect(re.keywords.$VOL).toBe('50 µL');
      expect(re.keywords.$P1G).toBeUndefined();
      expect(re.channels[0].gain).toBe(1);
      expect(re.columns[0][0]).toBeCloseTo(40000, 1);
      expect(re.columns[0][2]).toBeCloseTo(120000, 1);
    }

    // Roundtrip UTF-8 markers in integer ('I') mode with $P1G=4 where raw ADC (val*gain) fits in $PnR
    const intGainDs: FcsDataset = {
      ...parsedUtf8,
      columns: [
        new Float32Array([10000, 20000, 30000]),
        parsedUtf8.columns[1],
        parsedUtf8.columns[2],
      ],
    };
    const reInt = parseFcs(writeFcs(intGainDs, { dataType: 'I', version: 'FCS3.1' }));
    expect(reInt.channels[1].stain).toBe('IFN-γ');
    expect(reInt.channels[2].stain).toBe('TNF-α');
    expect(reInt.keywords.$VOL).toBe('50 µL');
    expect(reInt.columns[0][0]).toBeCloseTo(10000, 1);
    expect(reInt.columns[0][2]).toBeCloseTo(30000, 1);

    // 2. Integer $PnE log-decade write/read roundtrip
    const logIntDs: FcsDataset = {
      version: 'FCS3.0',
      keywords: {
        $PAR: '2',
        $TOT: '3',
        $P1E: '0,0',
        $P2E: '4,0.1',
      },
      channels: [
        {
          index: 1,
          name: 'FSC',
          stain: 'FSC',
          label: 'FSC',
          range: 1024,
          bits: 16,
          amplification: [0, 0],
          gain: 2,
          isScatterOrTime: true,
        },
        {
          index: 2,
          name: 'FL1',
          stain: 'CD3',
          label: 'CD3 (FL1)',
          range: 1024,
          bits: 16,
          amplification: [4, 0.1],
          gain: 1,
          isScatterOrTime: false,
        },
      ],
      columns: [
        new Float32Array([250, 375, 500]), // * gain 2 -> raw ADC [500, 750, 1000]
        new Float32Array([0.1, 10.0, 0.1 * Math.pow(10, (4 * 768) / 1024)]),
      ],
      eventCount: 3,
      modality: 'conventional',
      byteOrder: 'BE',
      dataType: 'I',
      delimiter: '/',
      sampleName: 'LogInt.fcs',
    };
    const logIntBytes = writeFcs(logIntDs, { version: 'FCS3.0', dataType: 'I', byteOrder: 'BE' });
    const reLogInt = parseFcs(logIntBytes);
    expect(reLogInt.columns[0][0]).toBeCloseTo(250, 3);
    expect(reLogInt.columns[0][2]).toBeCloseTo(500, 3);
    expect(reLogInt.columns[1][0]).toBeCloseTo(0.1, 4);
    expect(reLogInt.columns[1][1]).toBeCloseTo(10.0, 3);
    expect(reLogInt.columns[1][2]).toBeCloseTo(100.0, 2);

    // 3. >100MB FCS 3.1 header offset rule (both header beginData and endData MUST be 0)
    const bigHeader = formatFcsHeader('FCS3.1', 256, 1200, 1201, 150_000_000);
    expect(bigHeader.slice(26, 34).trim()).toBe('0');
    expect(bigHeader.slice(34, 42).trim()).toBe('0');

    // Parsing an FCS file whose header uses 0 / 99999999 sentinels while $BEGINDATA/$ENDDATA hold exact offsets
    const zeroHdrBytes = new Uint8Array(utf8Fcs);
    const enc = new TextEncoder();
    zeroHdrBytes.set(enc.encode('       0       0'), 26);
    const parsedZeroHdr = parseFcs(zeroHdrBytes);
    expect(parsedZeroHdr.eventCount).toBe(3);
    expect(parsedZeroHdr.columns[1][2]).toBeCloseTo(25000, 1);

    const sentinelHdrBytes = new Uint8Array(utf8Fcs);
    sentinelHdrBytes.set(enc.encode('       099999999'), 26);
    const parsedSentinel = parseFcs(sentinelHdrBytes);
    expect(parsedSentinel.eventCount).toBe(3);
    expect(parsedSentinel.columns[2][2]).toBeCloseTo(18000, 1);
  });

  it('extracts Deflate-compressed (ZIP method 8) .acs archives with exact CRC32 verification', () => {
    const bundle = generatePbmcStarterBundle(120);
    const fcsBytes = bundle.files['PBMC_Healthy_Donor1.fcs'];
    const jsonBytes = new TextEncoder().encode(
      JSON.stringify({ schemaVersion: '1.0.0', notes: 'FlowCyto '.repeat(250) }),
    );
    const tocXml = buildAcsTocXml([
      { uri: 'PBMC_Healthy_Donor1.fcs', mimeType: 'application/vnd.isac.fcs' },
      { uri: 'workspace.flowcyto.json', mimeType: 'application/json' },
    ]);
    const tocBytes = new TextEncoder().encode(tocXml);

    // Build a genuine Deflate method-8 ZIP archive using node:zlib deflateRawSync
    const rawEntries = [
      { name: 'TOC.xml', data: tocBytes },
      { name: 'PBMC_Healthy_Donor1.fcs', data: fcsBytes },
      { name: 'workspace.flowcyto.json', data: jsonBytes },
    ];
    const enc = new TextEncoder();
    const localParts: Uint8Array[] = [];
    const centralParts: Uint8Array[] = [];
    let offset = 0;

    for (const entry of rawEntries) {
      const nameBytes = enc.encode(entry.name);
      const compressed = new Uint8Array(deflateRawSync(entry.data));
      const crc = crc32(entry.data);

      const local = new Uint8Array(30 + nameBytes.length + compressed.length);
      const lv = new DataView(local.buffer);
      lv.setUint32(0, 0x04034b50, true);
      lv.setUint16(4, 20, true);
      lv.setUint16(6, 0x0800, true);
      lv.setUint16(8, 8, true); // Method 8 = Deflate!
      lv.setUint32(14, crc, true);
      lv.setUint32(18, compressed.length, true);
      lv.setUint32(22, entry.data.length, true);
      lv.setUint16(26, nameBytes.length, true);
      local.set(nameBytes, 30);
      local.set(compressed, 30 + nameBytes.length);
      localParts.push(local);

      const central = new Uint8Array(46 + nameBytes.length);
      const cv = new DataView(central.buffer);
      cv.setUint32(0, 0x02014b50, true);
      cv.setUint16(4, 20, true);
      cv.setUint16(6, 20, true);
      cv.setUint16(8, 0x0800, true);
      cv.setUint16(10, 8, true); // Method 8 = Deflate!
      cv.setUint32(16, crc, true);
      cv.setUint32(20, compressed.length, true);
      cv.setUint32(24, entry.data.length, true);
      cv.setUint16(28, nameBytes.length, true);
      cv.setUint32(42, offset, true);
      central.set(nameBytes, 46);
      centralParts.push(central);
      offset += local.length;
    }

    const centralOffset = offset;
    const centralSize = centralParts.reduce((a, b) => a + b.length, 0);
    const eocd = new Uint8Array(22);
    const ev = new DataView(eocd.buffer);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(8, rawEntries.length, true);
    ev.setUint16(10, rawEntries.length, true);
    ev.setUint32(12, centralSize, true);
    ev.setUint32(16, centralOffset, true);

    const zipBuf = new Uint8Array(centralOffset + centralSize + 22);
    let pos = 0;
    for (const p of [...localParts, ...centralParts, eocd]) {
      zipBuf.set(p, pos);
      pos += p.length;
    }

    const parsed = parseAcs(zipBuf);
    expect(parsed.tocEntries).toHaveLength(2);
    expect(Buffer.compare(parsed.files['PBMC_Healthy_Donor1.fcs'], fcsBytes)).toBe(0);
    expect(Buffer.compare(parsed.files['workspace.flowcyto.json'], jsonBytes)).toBe(0);
  });

  it('P0 regressions: float/double $PnG invariance, valid $PnE=0,0 on float export, linear int clamping, LMD 16-bit downscaling, encodeSimpleFcs31 convergence, and ACS 1.0 TOC1/TOCn', () => {
    // 1. P0 #1: Per-detector APD gains ($P1G=50, $P2G=500) on $DATATYPE=F/D must NOT divide data or break $SPILLOVER coordinates
    const apdFcs = encodeSimpleFcs31({
      channels: [
        { name: 'FITC-A', stain: 'CD3', range: 4194304, gain: 50 },
        { name: 'PE-A', stain: 'CD4', range: 4194304, gain: 500 },
      ],
      columns: [
        new Float32Array([10000, 50000]),
        new Float32Array([2000, 10000]),
      ],
      keywords: {
        $SPILLOVER: '2,FITC-A,PE-A,1,0.2,0,1',
      },
    });
    const parsedApd = parseFcs(apdFcs);
    expect(parsedApd.channels[0].gain).toBe(50);
    expect(parsedApd.channels[1].gain).toBe(500);
    expect(parsedApd.columns[0][0]).toBeCloseTo(10000, 2);
    expect(parsedApd.columns[1][0]).toBeCloseTo(2000, 2);
    // Double precision ('D') also keeps $PnG as metadata without dividing values
    const parsedApdD = parseFcs(writeFcs(parsedApd, { dataType: 'D' }));
    expect(parsedApdD.columns[0][1]).toBeCloseTo(50000, 2);
    expect(parsedApdD.columns[1][1]).toBeCloseTo(10000, 2);

    // 2. P0 #4a: Exporting a $PnE log-decoded integer dataset to $DATATYPE=F MUST emit $PnE=0,0
    const logInt: FcsDataset = {
      version: 'FCS3.0',
      keywords: {},
      channels: [
        {
          index: 1,
          name: 'FL1',
          stain: 'CD3',
          label: 'CD3 (FL1)',
          range: 1024,
          bits: 16,
          amplification: [4, 0.1],
          gain: 1,
          isScatterOrTime: false,
        },
      ],
      columns: [new Float32Array([0.1, 10, 500])],
      eventCount: 3,
      modality: 'conventional',
      byteOrder: 'LE',
      dataType: 'I',
      delimiter: '/',
      sampleName: 'LogToFloat.fcs',
    };
    const asFloat = parseFcs(writeFcs(logInt, { version: 'FCS3.1', dataType: 'F' }));
    expect(asFloat.keywords.$P1E).toBe('0,0');
    expect(asFloat.channels[0].amplification).toEqual([0, 0]);
    expect(asFloat.columns[0][1]).toBeCloseTo(10, 3);
    expect(asFloat.columns[0][2]).toBeCloseTo(500, 2);

    // 3. P0 #4b: Linear $DATATYPE=I clamps bright values to $PnR - 1 instead of wrapping to 0
    const wrapDs: FcsDataset = {
      ...logInt,
      channels: [{ ...logInt.channels[0], amplification: [0, 0], range: 1024, bits: 16 }],
      columns: [new Float32Array([0, 1023, 1024, 2500])],
      eventCount: 4,
    };
    const wrapParsed = parseFcs(writeFcs(wrapDs, { version: 'FCS3.1', dataType: 'I' }));
    expect(Array.from(wrapParsed.columns[0])).toEqual([0, 1023, 1023, 1023]);
    // FCS 3.1 16-bit int must emit 4-byte $BYTEORD=1,2,3,4 per §3.2.8
    expect(wrapParsed.keywords.$BYTEORD).toBe('1,2,3,4');

    // 4. P0 #4c: writeLmd with includeFcs20Header downscales 22-bit ranges into valid 16-bit compat and handles leading '/'
    const auroraLike: FcsDataset = {
      ...parsedApd,
      keywords: { ...parsedApd.keywords, $FIL: '/runs/donor1.fcs' },
      channels: [
        { ...parsedApd.channels[0], range: 4194304, amplification: [4, 0.1] },
        { ...parsedApd.channels[1], range: 4194304, amplification: [0, 0] },
      ],
      columns: [
        new Float32Array([-500, 2097152, 4194304]),
        new Float32Array([0, 1048576, 4194304]),
      ],
      eventCount: 3,
    };
    const lmdBytes = writeLmd([auroraLike], { includeFcs20Header: true });
    const parsedLmd = parseLmd(lmdBytes);
    expect(parsedLmd.datasets).toHaveLength(2);
    // FCS 2.0 compat dataset must have valid 16-bit range <= 65536 and proportional non-clipped mid-scale values
    expect(parsedLmd.datasets[0].channels[0].bits).toBe(16);
    expect(parsedLmd.datasets[0].channels[0].range).toBeLessThanOrEqual(65536);
    expect(parsedLmd.datasets[0].columns[0][0]).toBe(0);
    expect(parsedLmd.datasets[0].columns[0][1]).toBeGreaterThan(20000);
    expect(parsedLmd.datasets[0].columns[0][1]).toBeLessThan(40000);
    expect(parsedLmd.datasets[0].columns[0][2]).toBe(65535);
    // FCS 3.0 primary dataset must have $PnE=0,0 and lossless float values + preserved leading-'/' $FIL
    expect(parsedLmd.primary.keywords.$P1E).toBe('0,0');
    expect(parsedLmd.primary.keywords.$FIL).toBe('/runs/donor1.fcs');
    expect(parsedLmd.primary.columns[0][0]).toBeCloseTo(-500, 2);
    expect(parsedLmd.primary.columns[0][1]).toBeCloseTo(2097152, 0);

    // 5. P0 #5: encodeSimpleFcs31 converges $BEGINDATA/$ENDDATA across the 999->1000 digit boundary and handles 0 events
    const dec = new TextDecoder();
    for (let padLen = 360; padLen <= 460; padLen += 2) {
      const fcs = encodeSimpleFcs31Src({
        channels: [{ name: 'FSC-A', range: 262144 }],
        columns: [new Float32Array([1234.5, 98765.25])],
        keywords: { NOTE: 'A'.repeat(padLen), EMPTY: '', $FIL: '/data/tube.fcs' },
      });
      const hdr = dec.decode(fcs.subarray(0, 58));
      const hdrEndText = Number.parseInt(hdr.slice(18, 26).trim(), 10);
      const hdrBeginData = Number.parseInt(hdr.slice(26, 34).trim(), 10);
      const hdrEndData = Number.parseInt(hdr.slice(34, 42).trim(), 10);
      const parsed = parseFcs(fcs);
      expect(hdrEndText + 1).toBe(hdrBeginData);
      expect(Number.parseInt(parsed.keywords.$BEGINDATA, 10)).toBe(hdrBeginData);
      expect(Number.parseInt(parsed.keywords.$ENDDATA, 10)).toBe(hdrEndData);
      expect(parsed.columns[0][0]).toBeCloseTo(1234.5, 2);
      expect(parsed.columns[0][1]).toBeCloseTo(98765.25, 2);
      expect(parsed.keywords.$FIL).toBe('/data/tube.fcs');
    }
    const emptySimple = encodeSimpleFcs31Src({
      channels: [{ name: 'FSC-A', range: 262144 }],
      columns: [new Float32Array(0)],
    });
    const emptyHdr = dec.decode(emptySimple.subarray(0, 58));
    expect(Number.parseInt(emptyHdr.slice(26, 34).trim(), 10)).toBe(0);
    expect(Number.parseInt(emptyHdr.slice(34, 42).trim(), 10)).toBe(0);
    expect(parseFcs(emptySimple).eventCount).toBe(0);

    // 6. P0 #6: writeAcs emits ISAC ACS 1.0 TOC1.xml; parseAcs picks highest TOCn.xml and preserves percent-encoded URIs
    const sampleBytes = new TextEncoder().encode('FCSDATA');
    const acs = writeAcs({ 'Donor 1.fcs': sampleBytes }, { 'Donor 1.fcs': 'Spaced name' });
    // Verify TOC1.xml is present inside the ZIP header bytes
    expect(dec.decode(acs)).toContain('TOC1.xml');
    expect(dec.decode(acs)).toContain('file:///Donor%201.fcs');
    const parsedAcs = parseAcs(acs);
    expect(parsedAcs.tocEntries[0].uri).toBe('Donor 1.fcs');
    expect(Buffer.compare(parsedAcs.files['Donor 1.fcs'], sampleBytes)).toBe(0);

    // Multi-version TOC1.xml + TOC2.xml + TOC10.xml -> must pick TOC10.xml (highest numeric version, not lexicographic)
    const enc = new TextEncoder();
    const toc1 = enc.encode(buildAcsTocXml([{ uri: 'old.fcs', mimeType: 'application/vnd.isac.fcs' }]));
    const toc2 = enc.encode(buildAcsTocXml([{ uri: 'mid.fcs', mimeType: 'application/vnd.isac.fcs' }]));
    const toc10 = enc.encode(buildAcsTocXml([{ uri: 'latest.fcs', mimeType: 'application/vnd.isac.fcs' }]));
    const multiTocZip = (() => {
      // Reuse createZipArchive indirectly via raw Store ZIP layout using writeAcs then building via parseAcs?
      // Better: build clean ZIP directly using TOC1/TOC2/TOC10
      const entries = [
        { name: 'TOC1.xml', data: toc1 },
        { name: 'TOC2.xml', data: toc2 },
        { name: 'TOC10.xml', data: toc10 },
        { name: 'latest.fcs', data: sampleBytes },
      ];
      const localParts: Uint8Array[] = [];
      const centralParts: Uint8Array[] = [];
      let off = 0;
      for (const e of entries) {
        const nb = enc.encode(e.name);
        const c = crc32(e.data);
        const loc = new Uint8Array(30 + nb.length + e.data.length);
        const lv = new DataView(loc.buffer);
        lv.setUint32(0, 0x04034b50, true);
        lv.setUint16(4, 20, true);
        lv.setUint16(6, 0x0800, true);
        lv.setUint32(14, c, true);
        lv.setUint32(18, e.data.length, true);
        lv.setUint32(22, e.data.length, true);
        lv.setUint16(26, nb.length, true);
        loc.set(nb, 30);
        loc.set(e.data, 30 + nb.length);
        localParts.push(loc);

        const cd = new Uint8Array(46 + nb.length);
        const cv = new DataView(cd.buffer);
        cv.setUint32(0, 0x02014b50, true);
        cv.setUint16(4, 20, true);
        cv.setUint16(6, 20, true);
        cv.setUint16(8, 0x0800, true);
        cv.setUint32(16, c, true);
        cv.setUint32(20, e.data.length, true);
        cv.setUint32(24, e.data.length, true);
        cv.setUint16(28, nb.length, true);
        cv.setUint32(42, off, true);
        cd.set(nb, 46);
        centralParts.push(cd);
        off += loc.length;
      }
      const cdOff = off;
      const cdSize = centralParts.reduce((a, b) => a + b.length, 0);
      const eocd = new Uint8Array(22);
      const ev = new DataView(eocd.buffer);
      ev.setUint32(0, 0x06054b50, true);
      ev.setUint16(8, entries.length, true);
      ev.setUint16(10, entries.length, true);
      ev.setUint32(12, cdSize, true);
      ev.setUint32(16, cdOff, true);
      const out = new Uint8Array(cdOff + cdSize + 22);
      let p = 0;
      for (const part of [...localParts, ...centralParts, eocd]) {
        out.set(part, p);
        p += part.length;
      }
      return out;
    })();
    const multiTocParsed = parseAcs(multiTocZip);
    expect(multiTocParsed.tocEntries.map((e) => e.uri)).toEqual(['latest.fcs']);
    expect(Object.keys(multiTocParsed.files)).toEqual(['latest.fcs']);
  });

  it('handles out-of-bounds header endData when TEXT $ENDDATA fits, and detects extensionless ACS FCS entries', () => {
    const bundle = generatePbmcStarterBundle(40);
    const orig = new Uint8Array(bundle.files['PBMC_Healthy_Donor1.fcs']);
    // Corrupt header endData field (bytes 34..42) to exceed file length while leaving TEXT $ENDDATA valid
    const corrupted = new Uint8Array(orig);
    const badEnd = String(orig.length + 500).padStart(8, ' ');
    for (let i = 0; i < 8; i++) corrupted[34 + i] = badEnd.charCodeAt(i);
    const recovered = parseFcs(corrupted);
    expect(recovered.eventCount).toBe(40);
    expect(recovered.channels.length).toBe(14);
    expect(isFcsBytes(orig)).toBe(true);

    // Extensionless Cytobank-style ACS archive (e.g. experiments/3637/fcs_files/16567 and .001)
    const acsBytes = writeAcs({
      'experiments/3637/fcs_files/16567': orig,
      '20071001-u937.001': orig,
      '.DS_Store': new Uint8Array([0, 1, 2, 3]),
    });
    const parsedAcs = parseAcs(acsBytes);
    const fcsKeys = listAcsFcsKeys(parsedAcs);
    expect(fcsKeys).toEqual(['experiments/3637/fcs_files/16567', '20071001-u937.001']);
    expect(parseFcs(parsedAcs.files[fcsKeys[0]]).eventCount).toBe(40);
  });

  it('normalizes standard $-prefixed keywords to UPPERCASE and emits blank $PnS for unlabelled files (readfcs compat)', () => {
    const dec = new TextDecoder();
    const extractTextSegment = (bytes: Uint8Array) => {
      const hdr = dec.decode(bytes.subarray(0, 58));
      const tStart = Number.parseInt(hdr.slice(10, 18).trim(), 10);
      const tEnd = Number.parseInt(hdr.slice(18, 26).trim(), 10);
      return dec.decode(bytes.subarray(tStart, tEnd + 1));
    };

    // 1. Unlabelled dataset with inherited lowercase $-keywords (e.g. $p1o, $fil, $cyt, $date)
    const unlabelled = parseFcs(
      encodeSimpleFcs31Src({
        channels: [
          { name: 'FSC-A', range: 262144 },
          { name: 'FITC-A', range: 262144 },
        ],
        columns: [new Float32Array([1000, 2000]), new Float32Array([50, 500])],
        keywords: { $fil: 'lower.fcs', $cyt: 'LSRFortessa', $p1o: '50', CustomKey: 'keepCase' },
      }),
    );
    // Inject lowercase standard $-keys directly into dataset.keywords to test writeFcs normalization
    const withLowercaseInput = {
      ...unlabelled,
      channels: unlabelled.channels.map((ch) => ({ ...ch, stain: '' })),
      keywords: {
        ...unlabelled.keywords,
        $fil: 'lower2.fcs',
        $date: '29-DEC-2026',
        $p1o: '75',
        CustomVendorTag: 'PreserveCase',
      },
    };
    const outBytes = writeFcs(withLowercaseInput, { version: 'FCS3.1' });
    const rawText = extractTextSegment(outBytes);

    // Every standard $-keyword in raw TEXT segment MUST be uppercase (zero lowercase $p1n/$fil/$date/$p1o)
    expect(rawText).toContain('/$P1N/FSC-A/');
    expect(rawText).toContain('/$P1R/262144/');
    expect(rawText).toContain('/$P1B/32/');
    expect(rawText).toContain('/$P1S/ /');
    expect(rawText).toContain('/$P2N/FITC-A/');
    expect(rawText).toContain('/$P2S/ /');
    expect(rawText).toContain('/$FIL/lower2.fcs/');
    expect(rawText).toContain('/$DATE/29-DEC-2026/');
    expect(rawText).toContain('/$P1O/75/');
    expect(rawText).toContain('/CustomVendorTag/PreserveCase/');
    expect(rawText).not.toMatch(/\/\$[a-z0-9_]*[a-z][a-z0-9_]*\//);

    // Round-trip via parseFcs trims single-space $PnS cleanly back to stain === ''
    const rt = parseFcs(outBytes);
    expect(rt.channels.map((c) => c.stain)).toEqual(['', '']);
    expect(rt.keywords.$P1S).toBe(' ');
    expect(rt.keywords.$P2S).toBe(' ');

    // 2. Partially labelled dataset (at least one stain present): only stained channels emit $PnS
    const partial = {
      ...withLowercaseInput,
      channels: [
        { ...withLowercaseInput.channels[0], stain: '' },
        { ...withLowercaseInput.channels[1], stain: 'CD3' },
      ],
    };
    const partialBytes = writeFcs(partial, { version: 'FCS3.1' });
    const partialText = extractTextSegment(partialBytes);
    expect(partialText).not.toContain('/$P1S/');
    expect(partialText).toContain('/$P2S/CD3/');
  });
});
