import { describe, expect, it } from 'vitest';
import {
  applyCompensation,
  formatFcsHeader,
  parseFcs,
  parseFcsTextSegment,
  parseLmd,
  writeFcs,
  writeLmd,
  writeMultiDatasetFcs,
  type FcsDataset,
} from '../src/index.js';

const encoder = new TextEncoder();

function buildRawFcs32(
  keywords: Record<string, string>,
  dataBytes: Uint8Array,
): Uint8Array {
  const delimiter = '/';
  const textStart = 256;
  const kw: Record<string, string> = {
    $BEGINANALYSIS: '0',
    $ENDANALYSIS: '0',
    $BEGINSTEXT: '0',
    $ENDSTEXT: '0',
    $MODE: 'L',
    $NEXTDATA: '0',
    ...keywords,
  };

  let beginData = 0;
  let endData = 0;
  let textBytes = new Uint8Array(0);
  for (let pass = 0; pass < 10; pass++) {
    kw.$BEGINDATA = String(beginData);
    kw.$ENDDATA = String(endData);
    const parts: string[] = [delimiter];
    for (const [k, v] of Object.entries(kw)) {
      parts.push(k, delimiter, v, delimiter);
    }
    textBytes = encoder.encode(parts.join(''));
    const textEnd = textStart + textBytes.length - 1;
    const nextBegin = dataBytes.length > 0 ? textEnd + 1 : 0;
    const nextEnd = dataBytes.length > 0 ? nextBegin + dataBytes.length - 1 : 0;
    if (nextBegin === beginData && nextEnd === endData) break;
    beginData = nextBegin;
    endData = nextEnd;
  }

  const textEnd = textStart + textBytes.length - 1;
  const totalLen = dataBytes.length > 0 ? beginData + dataBytes.length : textEnd + 1;
  const out = new Uint8Array(totalLen);
  const header = formatFcsHeader('FCS3.2', textStart, textEnd, beginData, endData, 0, 0);
  const headerBytes = encoder.encode(header);
  out.set(headerBytes, 0);
  out.fill(0x20, headerBytes.length, textStart);
  out.set(textBytes, textStart);
  if (dataBytes.length > 0) {
    out.set(dataBytes, beginData);
  }
  return out;
}

describe('FCS 3.2 mixed-type per-channel $PnDATATYPE dispatch', () => {
  for (const littleEndian of [true, false]) {
    it(`decodes mixed F/I/D channels accurately (${littleEndian ? 'LE' : 'BE'}) with $PnR masking and $PnG/$PnE scaling on integer channels only`, () => {
      const tot = 3;
      const keywords: Record<string, string> = {
        $DATATYPE: 'F',
        $BYTEORD: littleEndian ? '1,2,3,4' : '4,3,2,1',
        $PAR: '8',
        $TOT: String(tot),

        // P1: float32 explicit, $P1G=4 MUST be ignored
        $P1N: 'FSC-A',
        $P1B: '32',
        $P1R: '262144',
        $P1E: '0,0',
        $P1G: '4',
        $P1DATATYPE: 'F',

        // P2: uint32 (like BD FACSDiscover S8 EventLabel / Protocol), unmasked linear
        $P2N: 'EventLabel',
        $P2B: '32',
        $P2R: '4294967296',
        $P2E: '0,0',
        $P2DATATYPE: ' i ',

        // P3: uint16 with 10-bit $P3R=1024 bitmask and $P3G=2 linear gain
        $P3N: 'ADC-Masked',
        $P3B: '16',
        $P3R: '1024',
        $P3E: '0,0',
        $P3G: '2',
        $P3DATATYPE: 'I',

        // P4: uint16 with $P4E=4,1 log amplification
        $P4N: 'FL-Log',
        $P4B: '16',
        $P4R: '1024',
        $P4E: '4,1',
        $P4DATATYPE: 'I',

        // P5: float64 explicit (lowercase), $P5G=5 MUST be ignored
        $P5N: 'Time-F64',
        $P5B: '64',
        $P5R: '1000000',
        $P5E: '0,0',
        $P5G: '5',
        $P5DATATYPE: ' d ',

        // P6: omitted $P6DATATYPE -> falls back to global $DATATYPE=F
        $P6N: 'Fallback-F32',
        $P6B: '32',
        $P6R: '262144',
        $P6E: '0,0',

        // P7: uint8
        $P7N: 'Flags-U8',
        $P7B: '8',
        $P7R: '256',
        $P7E: '0,0',
        $P7DATATYPE: 'I',

        // P8: uint24
        $P8N: 'Counter-U24',
        $P8B: '24',
        $P8R: '16777216',
        $P8E: '0,0',
        $P8DATATYPE: 'I',
      };

      // Per-event byte stride: 4 + 4 + 2 + 2 + 8 + 4 + 1 + 3 = 28 bytes
      const stride = 28;
      const dataBytes = new Uint8Array(tot * stride);
      const view = new DataView(dataBytes.buffer);

      const p1 = [1234.5, -42.25, 98765.0];
      const p2 = [1, 402_653_272, 3_186_724_541];
      // Upper garbage bits 0xFC00 must be masked off to 10-bit 0x03FF before dividing by gain 2
      const p3Raw = [0xf000 | 100, 0xfc00 | 512, 0x8000 | 1023];
      const p4Raw = [0, 256, 512]; // 10^(4*raw/1024) => 1, 10, 100
      const p5 = [0.25, 12345.5, -999.125];
      const p6 = [10.5, 20.25, 30.75];
      const p7 = [0, 17, 255];
      const p8 = [0, 0x010203, 0x7abcde];

      let off = 0;
      for (let e = 0; e < tot; e++) {
        view.setFloat32(off, p1[e], littleEndian);
        off += 4;
        view.setUint32(off, p2[e] >>> 0, littleEndian);
        off += 4;
        view.setUint16(off, p3Raw[e], littleEndian);
        off += 2;
        view.setUint16(off, p4Raw[e], littleEndian);
        off += 2;
        view.setFloat64(off, p5[e], littleEndian);
        off += 8;
        view.setFloat32(off, p6[e], littleEndian);
        off += 4;
        view.setUint8(off, p7[e]);
        off += 1;
        if (littleEndian) {
          view.setUint8(off, p8[e] & 0xff);
          view.setUint8(off + 1, (p8[e] >>> 8) & 0xff);
          view.setUint8(off + 2, (p8[e] >>> 16) & 0xff);
        } else {
          view.setUint8(off, (p8[e] >>> 16) & 0xff);
          view.setUint8(off + 1, (p8[e] >>> 8) & 0xff);
          view.setUint8(off + 2, p8[e] & 0xff);
        }
        off += 3;
      }

      const rawFcs = buildRawFcs32(keywords, dataBytes);
      const parsed = parseFcs(rawFcs);

      expect(parsed.version).toBe('FCS3.2');
      expect(parsed.eventCount).toBe(tot);
      expect(parsed.channels.map((c) => c.dataType)).toEqual([
        'F',
        'I',
        'I',
        'I',
        'D',
        'F',
        'I',
        'I',
      ]);

      // Float32 channel not scaled by $P1G and uncorrupted
      expect(Array.from(parsed.columns[0])).toEqual(p1.map((v) => Math.fround(v)));
      // Uint32 channel decoded to exact Math.fround(u32), not IEEE-754 bit-reinterpreted
      expect(Array.from(parsed.columns[1])).toEqual(p2.map((v) => Math.fround(v)));
      // Uint16 masked & divided by gain=2
      expect(Array.from(parsed.columns[2])).toEqual([50, 256, 511.5]);
      // Uint16 log amplification
      expect(parsed.columns[3][0]).toBeCloseTo(1, 5);
      expect(parsed.columns[3][1]).toBeCloseTo(10, 4);
      expect(parsed.columns[3][2]).toBeCloseTo(100, 3);
      // Float64 channel not scaled by $P5G
      expect(Array.from(parsed.columns[4])).toEqual(p5.map((v) => Math.fround(v)));
      // Fallback float32 channel
      expect(Array.from(parsed.columns[5])).toEqual(p6.map((v) => Math.fround(v)));
      // Uint8 & Uint24 channels
      expect(Array.from(parsed.columns[6])).toEqual(p7);
      expect(Array.from(parsed.columns[7])).toEqual(p8);
    });
  }

  it('roundtrips mixed-type FCS 3.2 via writeFcs by upgrading to homogeneous float32 and stripping stale $PnDATATYPE', () => {
    const dataBytes = new Uint8Array(2 * 8);
    const view = new DataView(dataBytes.buffer);
    // Event 0: float 42.5, uint32 3186724541
    view.setFloat32(0, 42.5, true);
    view.setUint32(4, 3_186_724_541, true);
    // Event 1: float -3.25, uint32 1
    view.setFloat32(8, -3.25, true);
    view.setUint32(12, 1, true);

    const rawFcs = buildRawFcs32(
      {
        $DATATYPE: 'F',
        $BYTEORD: '1,2,3,4',
        $PAR: '2',
        $TOT: '2',
        $P1N: 'FSC-A',
        $P1B: '32',
        $P1R: '262144',
        $P1E: '0,0',
        $P1DATATYPE: 'F',
        $P2N: 'EventLabel',
        $P2B: '32',
        $P2R: '4294967296',
        $P2E: '0,0',
        $P2DATATYPE: 'I',
      },
      dataBytes,
    );

    const parsed = parseFcs(rawFcs);
    expect(parsed.channels[1].dataType).toBe('I');
    expect(parsed.columns[1][0]).toBe(Math.fround(3_186_724_541));
    expect(parsed.columns[1][1]).toBe(1);

    const exportedBytes = writeFcs(parsed);
    const reparsed = parseFcs(exportedBytes);

    expect(reparsed.dataType).toBe('F');
    expect(reparsed.keywords.$DATATYPE).toBe('F');
    expect(reparsed.keywords.$P1DATATYPE).toBeUndefined();
    expect(reparsed.keywords.$P2DATATYPE).toBeUndefined();
    expect(reparsed.channels.map((c) => c.dataType)).toEqual(['F', 'F']);
    expect(reparsed.channels.map((c) => c.bits)).toEqual([32, 32]);
    expect(Array.from(reparsed.columns[0])).toEqual(Array.from(parsed.columns[0]));
    expect(Array.from(reparsed.columns[1])).toEqual(Array.from(parsed.columns[1]));
  });

  it('rejects invalid $PnDATATYPE, mismatched $PnB, and mixed ASCII+binary channels', () => {
    const emptyData = new Uint8Array(0);

    const badType = buildRawFcs32(
      {
        $DATATYPE: 'F',
        $BYTEORD: '1,2,3,4',
        $PAR: '1',
        $TOT: '0',
        $P1N: 'X',
        $P1B: '32',
        $P1DATATYPE: 'Q',
      },
      emptyData,
    );
    expect(() => parseFcs(badType)).toThrow(/Unsupported \$P1DATATYPE/i);

    const badBits = buildRawFcs32(
      {
        $DATATYPE: 'F',
        $BYTEORD: '1,2,3,4',
        $PAR: '1',
        $TOT: '0',
        $P1N: 'X',
        $P1B: '32',
        $P1DATATYPE: 'D',
      },
      emptyData,
    );
    expect(() => parseFcs(badBits)).toThrow(/Unsupported \$P1B="32" for \$P1DATATYPE=D/i);

    const mixedAscii = buildRawFcs32(
      {
        $DATATYPE: 'F',
        $BYTEORD: '1,2,3,4',
        $PAR: '2',
        $TOT: '0',
        $P1N: 'X',
        $P1B: '32',
        $P1DATATYPE: 'F',
        $P2N: 'Y',
        $P2B: '*',
        $P2DATATYPE: 'A',
      },
      emptyData,
    );
    expect(() => parseFcs(mixedAscii)).toThrow(/cannot combine ASCII/i);
  });

  it('R01-P0-01: records FLOWCYTO_FLOAT32_NARROWING_CHANNELS when uint32/uint64/float64 lose precision in Float32Array', () => {
    const stride = 8 + 8 + 4 + 4; // D + I64 + I32 + F32
    const tot = 2;
    const data = new Uint8Array(tot * stride);
    const dv = new DataView(data.buffer);

    // Event 0: EpochTime-D loses sub-second precision, BigId-I64 > 2^53 loses bits, DropId-I32 > 2^24 loses bits
    dv.setFloat64(0, 1735400000.123456, true);
    dv.setBigUint64(8, 9007199254740993n, true);
    dv.setUint32(16, 3_186_724_541, true);
    dv.setFloat32(20, 42.5, true);

    // Event 1: exact representable values
    dv.setFloat64(24, 1.5, true);
    dv.setBigUint64(32, 42n, true);
    dv.setUint32(40, 16_777_216, true); // exactly 2^24 -> exact in f32
    dv.setFloat32(44, -1.25, true);

    const raw = buildRawFcs32(
      {
        $DATATYPE: 'F',
        $BYTEORD: '1,2,3,4',
        $PAR: '4',
        $TOT: String(tot),
        $P1N: 'EpochTime',
        $P1B: '64',
        $P1R: '2000000000',
        $P1E: '0,0',
        $P1DATATYPE: 'D',
        $P2N: 'BigId',
        $P2B: '64',
        $P2R: '18446744073709551616',
        $P2E: '0,0',
        $P2DATATYPE: 'I',
        $P3N: 'DropId',
        $P3B: '32',
        $P3R: '4294967296',
        $P3E: '0,0',
        $P3DATATYPE: 'I',
        $P4N: 'FSC-A',
        $P4B: '32',
        $P4R: '262144',
        $P4E: '0,0',
        $P4DATATYPE: 'F',
      },
      data,
    );
    const parsed = parseFcs(raw);
    expect(parsed.keywords.FLOWCYTO_FLOAT32_NARROWING_CHANNELS).toBe(
      'EpochTime:1,BigId:1,DropId:1',
    );
  });

  it('R01-P0-02: strips $PnG, expands $PnR for linearized/compensated float exports, and upgrades FCS2.0 to FCS3.1', () => {
    const data = new Uint8Array(2 * 6);
    const dv = new DataView(data.buffer);
    // Ev0: FSC-H raw=323 (/3.67 => 88.01), FL1-H log raw=512 (10^2=100), FL4-H log raw=1023 (~9910.46)
    dv.setUint16(0, 323, true);
    dv.setUint16(2, 512, true);
    dv.setUint16(4, 1023, true);
    // Ev1: FSC-H raw=1023 (/3.67 => 278.75), FL1-H log raw=256 (10), FL4-H log raw=768 (1000)
    dv.setUint16(6, 1023, true);
    dv.setUint16(8, 256, true);
    dv.setUint16(10, 768, true);

    // Build an FCS 2.0 integer dataset with gain and 4-decade log amplification
    const fcs20Bytes = writeFcs(
      {
        version: 'FCS2.0',
        keywords: {
          $DATATYPE: 'I',
          $BYTEORD: '1,2,3,4',
          $PAR: '3',
          $TOT: '2',
          $P1G: '3.67',
        },
        channels: [
          {
            index: 1,
            name: 'FSC-H',
            stain: '',
            label: 'FSC-H',
            range: 1024,
            bits: 16,
            dataType: 'I',
            amplification: [0, 0],
            gain: 3.67,
            isScatterOrTime: true,
          },
          {
            index: 2,
            name: 'FL1-H',
            stain: '',
            label: 'FL1-H',
            range: 1024,
            bits: 16,
            dataType: 'I',
            amplification: [4, 1],
            gain: 1,
            isScatterOrTime: false,
          },
          {
            index: 3,
            name: 'FL4-H',
            stain: '',
            label: 'FL4-H',
            range: 1024,
            bits: 16,
            dataType: 'I',
            amplification: [4, 1],
            gain: 1,
            isScatterOrTime: false,
          },
        ],
        columns: [
          new Float32Array([323 / 3.67, 1023 / 3.67]),
          new Float32Array([100, 10]),
          new Float32Array([9910.459, 1000]),
        ],
        eventCount: 2,
        modality: 'conventional',
        byteOrder: 'LE',
        dataType: 'I',
        delimiter: '/',
        sampleName: 'data1_like.fcs',
      },
      { version: 'FCS2.0', dataType: 'I' },
    );
    const ds = parseFcs(fcs20Bytes);
    expect(ds.version).toBe('FCS2.0');
    expect(ds.channels[0].gain).toBeCloseTo(3.67, 4);

    // 1) Direct writeFcs to float32
    const floatExport = parseFcs(writeFcs(ds, { dataType: 'F' }));
    expect(floatExport.version).toBe('FCS3.1');
    expect(floatExport.keywords.$P1G).toBeUndefined();
    expect(floatExport.keywords.$P2G).toBeUndefined();
    expect(floatExport.keywords.$P3G).toBeUndefined();
    expect(floatExport.channels[2].range).toBeGreaterThanOrEqual(9911);
    expect(Number(floatExport.keywords.$P3R)).toBeGreaterThanOrEqual(9911);
    expect(floatExport.columns[2][0]).toBeCloseTo(9910.459, 0);

    // 2) applyCompensation -> writeFcs upgrades FCS2.0 -> FCS3.1, strips $PnG, expands $PnR
    const compDs = applyCompensation(ds, {
      channels: ['FL1-H', 'FL4-H'],
      matrix: [
        [1, 0.1],
        [0.05, 1],
      ],
    });
    expect(compDs.version).toBe('FCS3.1');
    expect(compDs.channels[0].gain).toBe(1);
    expect(compDs.channels[2].range).toBeGreaterThanOrEqual(9911);
    const compExport = parseFcs(writeFcs(compDs));
    expect(compExport.version).toBe('FCS3.1');
    expect(compExport.keywords.$P1G).toBeUndefined();
    expect(Number(compExport.keywords.$P3R)).toBeGreaterThanOrEqual(compExport.columns[2][0]);

    // 3) writeLmd with includeFcs20Header strips $PnG and expands $PnR on primary FCS 3.0
    const lmd = parseLmd(writeLmd([ds], { includeFcs20Header: true }));
    expect(lmd.datasets[0].version).toBe('FCS2.0');
    expect(lmd.primary.version).toBe('FCS3.0');
    expect(lmd.primary.keywords.$P1G).toBeUndefined();
    expect(Number(lmd.primary.keywords.$P3R)).toBeGreaterThanOrEqual(9911);
    // FCS 2.0 preview should scale proportionally without clipping 9910 to 1023
    expect(lmd.datasets[0].columns[2][0]).toBeGreaterThan(lmd.datasets[0].columns[2][1] * 5);
  });

  it('R01-P0-03: exports homogeneous $PnDATATYPE=F/D overrides under global $DATATYPE=I as float32 without integer clamping', () => {
    const f32Data = new Uint8Array(3 * 8);
    const dv = new DataView(f32Data.buffer);
    const x = [-125.75, 0.125, 42.625];
    const y = [-0.5, 3.1415927, 999.875];
    for (let e = 0; e < 3; e++) {
      dv.setFloat32(e * 8, x[e], true);
      dv.setFloat32(e * 8 + 4, y[e], true);
    }
    const rawF = buildRawFcs32(
      {
        $DATATYPE: 'I',
        $BYTEORD: '1,2,3,4',
        $PAR: '2',
        $TOT: '3',
        $P1N: 'CD3',
        $P1B: '32',
        $P1R: '262144',
        $P1E: '0,0',
        $P1DATATYPE: 'F',
        $P2N: 'CD4',
        $P2B: '32',
        $P2R: '262144',
        $P2E: '0,0',
        $P2DATATYPE: 'F',
      },
      f32Data,
    );
    const parsedF = parseFcs(rawF);
    const reparsedF = parseFcs(writeFcs(parsedF));
    expect(reparsedF.dataType).toBe('F');
    expect(reparsedF.keywords.$DATATYPE).toBe('F');
    expect(Array.from(reparsedF.columns[0])).toEqual(x.map((v) => Math.fround(v)));
    expect(Array.from(reparsedF.columns[1])).toEqual(y.map((v) => Math.fround(v)));

    // Also test homogeneous $PnDATATYPE=D under global $DATATYPE=I
    const f64Data = new Uint8Array(2 * 8);
    const dv64 = new DataView(f64Data.buffer);
    dv64.setFloat64(0, -12.375, true);
    dv64.setFloat64(8, 0.625, true);
    const rawD = buildRawFcs32(
      {
        $DATATYPE: 'I',
        $BYTEORD: '1,2,3,4',
        $PAR: '1',
        $TOT: '2',
        $P1N: 'CD8',
        $P1B: '64',
        $P1R: '262144',
        $P1E: '0,0',
        $P1DATATYPE: 'D',
      },
      f64Data,
    );
    const reparsedD = parseFcs(writeFcs(parseFcs(rawD)));
    expect(reparsedD.dataType).toBe('F');
    expect(Array.from(reparsedD.columns[0])).toEqual([-12.375, 0.625]);
  });

  it('R01-P1-01/P1-02/P1-07: guards XML slash heuristic, rejects $ delimiter, preserves $MY/KEY, and rejects textEnd > 99,999,999', () => {
    const baseDs: FcsDataset = {
      version: 'FCS3.1',
      keywords: {
        A_FILTER: 'CD4 <',
        Z_MARKER: 'positive',
        A_EXPR: 'x < 5',
        '>THRESHOLD': '1000',
        '$MY/KEY': 'hello',
      },
      channels: [
        {
          index: 1,
          name: 'FSC-A',
          stain: '',
          label: 'FSC-A',
          range: 262144,
          bits: 32,
          dataType: 'F',
          amplification: [0, 0],
          gain: 1,
          isScatterOrTime: true,
        },
      ],
      columns: [new Float32Array([1.0])],
      eventCount: 1,
      modality: 'conventional',
      byteOrder: 'LE',
      dataType: 'F',
      delimiter: '/',
      sampleName: 'xml_trap.fcs',
    };

    const rt = parseFcs(writeFcs(baseDs, { delimiter: '/' }));
    expect(rt.keywords.A_FILTER).toBe('CD4 <');
    expect(rt.keywords.Z_MARKER).toBe('positive');
    expect(rt.keywords.A_EXPR).toBe('x < 5');
    expect(rt.keywords['>THRESHOLD']).toBe('1000');
    expect(rt.keywords['$MY/KEY']).toBe('hello');

    // Legacy $-delimited text segment with value ending in '$' before non-$ key parses accurately
    const dollarSeg = encoder.encode('$$$PAR$1$$$TOT$0$A_PRICE$5$$$MYKEY$val2$');
    const parsedDollar = parseFcsTextSegment(dollarSeg);
    expect(parsedDollar.keywords.$PAR).toBe('1');
    expect(parsedDollar.keywords.A_PRICE).toBe('5$');
    expect(parsedDollar.keywords.MYKEY).toBe('val2');

    // writeFcs rejects delimiter '$' per FCS 3.1 §3.2.5
    expect(() => writeFcs(baseDs, { delimiter: '$' })).toThrow(/delimiter "\$"/i);

    // formatFcsHeader rejects textEnd > 99,999,999 instead of silently emitting 0
    expect(() =>
      formatFcsHeader('FCS3.1', 256, 100_000_005, 100_000_006, 100_000_009),
    ).toThrow(/TEXT offsets/i);
  });

  it('R01-P1-04/P1-05/P1-08: masks 64-bit $PnR > 2^53-1 and $PnR=1, clamps 64-bit linear writes and $PnE f32 overflow', () => {
    const data = new Uint8Array(2 * (8 + 2 + 2));
    const dv = new DataView(data.buffer);
    // Ev0: P1 (64-bit, $PnR=2^56) has bit 60 set | 12345 -> masks to 12345;
    //      P2 ($P2E=38,100, raw=1023) overflows f32 -> finite 3.4e38;
    //      P3 ($P3R=1, raw=0xABCD) -> masks to 0
    dv.setBigUint64(0, (1n << 60n) | 12345n, true);
    dv.setUint16(8, 1023, true);
    dv.setUint16(10, 0xabcd, true);
    // Ev1: P1 all-ones -> masks to 2^56 - 1; P2 raw=0 -> 100; P3 raw=1 -> 0
    dv.setBigUint64(12, 0xffffffffffffffffn, true);
    dv.setUint16(20, 0, true);
    dv.setUint16(22, 1, true);

    const raw = buildRawFcs32(
      {
        $DATATYPE: 'I',
        $BYTEORD: '1,2,3,4',
        $PAR: '3',
        $TOT: '2',
        $P1N: 'Mask64',
        $P1B: '64',
        $P1R: '72057594037927936', // 2^56 > Number.MAX_SAFE_INTEGER
        $P1E: '0,0',
        $P2N: 'LogOverflow',
        $P2B: '16',
        $P2R: '1024',
        $P2E: '38,100',
        $P3N: 'RangeOne',
        $P3B: '16',
        $P3R: '1',
        $P3E: '0,0',
      },
      data,
    );
    const parsed = parseFcs(raw);
    expect(parsed.columns[0][0]).toBe(12345);
    expect(parsed.columns[0][1]).toBe(Math.fround(Number((1n << 56n) - 1n)));
    expect(Number.isFinite(parsed.columns[1][0])).toBe(true);
    expect(parsed.columns[1][0]).toBe(Math.fround(3.4e38));
    expect(parsed.keywords.FLOWCYTO_NONFINITE_VALUES).toBe('1');
    expect(parsed.columns[2][0]).toBe(0);
    expect(parsed.columns[2][1]).toBe(0);

    // 64-bit linear writeFcs clamps value 2000 to 1023 when $P1R=1024 (never wraps to 976)
    const u64Ds: FcsDataset = {
      version: 'FCS3.1',
      keywords: { $DATATYPE: 'I', $BYTEORD: '1,2,3,4', $PAR: '1', $TOT: '1' },
      channels: [
        {
          index: 1,
          name: 'BigIntCh',
          stain: '',
          label: 'BigIntCh',
          range: 1024,
          bits: 64,
          dataType: 'I',
          amplification: [0, 0],
          gain: 1,
          isScatterOrTime: false,
        },
      ],
      columns: [new Float32Array([2000])],
      eventCount: 1,
      modality: 'conventional',
      byteOrder: 'LE',
      dataType: 'I',
      delimiter: '/',
      sampleName: 'u64wrap.fcs',
    };
    const u64Rt = parseFcs(writeFcs(u64Ds, { dataType: 'I' }));
    expect(u64Rt.columns[0][0]).toBe(1023);

    // Non-power-of-2 $PnR=1000 log writeFcs clamps raw code <= 999
    const np2LogBytes = writeFcs(
      {
        ...u64Ds,
        channels: [{ ...u64Ds.channels[0], bits: 16, range: 1000, amplification: [4, 1] }],
        columns: [new Float32Array([10500])],
      },
      { dataType: 'I' },
    );
    const bd = Number.parseInt(new TextDecoder().decode(np2LogBytes.subarray(26, 34)).trim(), 10);
    const rawCode = new DataView(np2LogBytes.buffer, np2LogBytes.byteOffset + bd, 2).getUint16(
      0,
      true,
    );
    expect(rawCode).toBe(999);

    // parseLmd prefers higher-precision D over F within FCS 3.x
    const dsF: FcsDataset = {
      ...u64Ds,
      version: 'FCS3.0',
      dataType: 'F',
      channels: [{ ...u64Ds.channels[0], bits: 32, dataType: 'F' }],
      columns: [new Float32Array([10])],
    };
    const dsD: FcsDataset = {
      ...dsF,
      dataType: 'D',
      channels: [{ ...u64Ds.channels[0], bits: 64, dataType: 'D' }],
      columns: [new Float32Array([20])],
    };
    const lmdPref = parseLmd(writeMultiDatasetFcs([dsF, dsD]));
    expect(lmdPref.primaryIndex).toBe(1);
    expect(lmdPref.primary.dataType).toBe('D');
  });
});
