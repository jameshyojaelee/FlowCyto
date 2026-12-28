import { describe, expect, it } from 'vitest';
import {
  detectModality,
  formatFcsHeader,
  parseFcs,
  parseFcsHeaderOnly,
  parseFcsTextSegment,
  parseLmd,
  parseSpilloverKeyword,
  parseXit,
  writeFcs,
  writeMultiDatasetFcs,
  type ChannelMeta,
  type FcsDataset,
} from '../src/index.js';

const enc = new TextEncoder();

function buildCustomFcs(opts: {
  version?: string;
  textBytes: Uint8Array;
  dataBytes: Uint8Array;
  textStart?: number;
  headerEndText?: number;
  headerBeginData?: number;
  headerEndData?: number;
  extraSegments?: Array<{ offset: number; bytes: Uint8Array }>;
  totalLength?: number;
}): Uint8Array {
  const version = opts.version ?? 'FCS3.1';
  const textStart = opts.textStart ?? 58;
  const textEnd = opts.headerEndText ?? textStart + opts.textBytes.length - 1;
  const beginData = opts.headerBeginData ?? textStart + opts.textBytes.length;
  const endData =
    opts.headerEndData ?? (opts.dataBytes.length > 0 ? beginData + opts.dataBytes.length - 1 : 0);

  let maxLen = Math.max(textStart + opts.textBytes.length, beginData + opts.dataBytes.length);
  for (const seg of opts.extraSegments ?? []) {
    maxLen = Math.max(maxLen, seg.offset + seg.bytes.length);
  }
  const totalLen = Math.max(maxLen, opts.totalLength ?? 0);
  const buf = new Uint8Array(totalLen);
  buf.fill(0x20, 0, Math.min(textStart, totalLen));
  const hdr = formatFcsHeader(
    version as 'FCS2.0' | 'FCS3.0' | 'FCS3.1' | 'FCS3.2',
    textStart,
    textEnd,
    beginData,
    endData,
    0,
    0,
  );
  buf.set(enc.encode(hdr), 0);
  buf.set(opts.textBytes, textStart);
  if (opts.dataBytes.length > 0 && beginData > 0 && beginData + opts.dataBytes.length <= buf.length) {
    buf.set(opts.dataBytes, beginData);
  }
  for (const seg of opts.extraSegments ?? []) {
    buf.set(seg.bytes, seg.offset);
  }
  return buf;
}

function makeFloat32Data(values: number[], littleEndian = true): Uint8Array {
  const out = new Uint8Array(values.length * 4);
  const dv = new DataView(out.buffer);
  for (let i = 0; i < values.length; i++) {
    dv.setFloat32(i * 4, values[i], littleEndian);
  }
  return out;
}

function makeChannel(index: number, name: string, stain = ''): ChannelMeta {
  return {
    index,
    name,
    stain,
    label: stain ? `${stain} (${name})` : name,
    range: 262144,
    bits: 32,
    amplification: [0, 0],
    gain: 1,
    isScatterOrTime: /^(?:FSC|SSC|Time|Event_length|Cell_length|Center|Offset|Width|Residual)/i.test(
      name,
    ),
  };
}

// Minimal MS-NRBF helpers for CytExpert .xit regression tests
function nrbfHeader(): number[] {
  return [0x00, 0x01, 0x00, 0x00, 0x00, 0xff, 0xff, 0xff, 0xff, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00];
}
function varStr(s: string): number[] {
  const b = Array.from(enc.encode(s));
  const len: number[] = [];
  let n = b.length;
  do {
    let byte = n & 0x7f;
    n >>>= 7;
    if (n > 0) byte |= 0x80;
    len.push(byte);
  } while (n > 0);
  return [...len, ...b];
}
function i32(v: number): number[] {
  const buf = new ArrayBuffer(4);
  new DataView(buf).setInt32(0, v, true);
  return Array.from(new Uint8Array(buf));
}
function f32(v: number): number[] {
  const buf = new ArrayBuffer(4);
  new DataView(buf).setFloat32(0, v, true);
  return Array.from(new Uint8Array(buf));
}
function f64(v: number): number[] {
  const buf = new ArrayBuffer(8);
  new DataView(buf).setFloat64(0, v, true);
  return Array.from(new Uint8Array(buf));
}

describe('FCS / LMD / XIT Stress-Test Regressions', () => {
  describe('1. MATLAB / PengQiu CyTOF TEXT boundary bleed & trailing non-delimiter bytes', () => {
    it('parses MATLAB/PengQiu CyTOF files where endText === headerBeginData without reading into DATA', () => {
      // First float32 byte of 12345.0 in BE is 0x46 ('F') — previously threw `unpaired keyword "F"`
      const data = makeFloat32Data([12345.0, 67.5, 420.25, 19.0], false);
      expect(data[0]).toBe(0x46); // 'F'

      const textStr =
        '/$MODE/L/$PAR/2/$TOT/2/$DATATYPE/F/$BYTEORD/4,3,2,1/' +
        '$CYT/DVSSCIENCES-CYTOF-5.1.559/$P1N/Ir191Di/$P1B/32/$P1R/262144/$P1E/0,0/' +
        '$P2N/Cell_length/$P2B/32/$P2R/262144/$P2E/0,0/';
      const textBytes = enc.encode(textStr);
      const textStart = 58;
      const beginData = textStart + textBytes.length;

      // Simulate MATLAB fca_writefcs bug: header endText === headerBeginData
      const fcs = buildCustomFcs({
        version: 'FCS3.0',
        textBytes,
        dataBytes: data,
        textStart,
        headerEndText: beginData,
        headerBeginData: beginData,
        headerEndData: beginData + data.length - 1,
      });

      const parsed = parseFcs(fcs);
      expect(parsed.modality).toBe('cytof');
      expect(parsed.eventCount).toBe(2);
      expect(parsed.columns[0][0]).toBeCloseTo(12345.0, 2);
      expect(parsed.columns[1][0]).toBeCloseTo(67.5, 2);
      expect(parsed.columns[0][1]).toBeCloseTo(420.25, 2);
      expect(parsed.columns[1][1]).toBeCloseTo(19.0, 2);
      expect(parsed.channels[1].isScatterOrTime).toBe(true);
    });

    it('ignores trailing non-delimiter padding after final delimiter while still rejecting genuine orphan keys', () => {
      // Day 3.fcs style trailing space padding & single stray byte after closing delimiter
      const padded = parseFcsTextSegment(enc.encode('\\$PAR\\2\\$TOT\\1\\   '));
      expect(padded.keywords.$PAR).toBe('2');
      expect(padded.keywords.$TOT).toBe('1');

      const strayByte = parseFcsTextSegment(new Uint8Array([...enc.encode('/$PAR/1/$TOT/0/'), 0xbe]));
      expect(strayByte.keywords.$PAR).toBe('1');
      expect(strayByte.keywords.$TOT).toBe('0');

      // Genuine delimiter-terminated orphan key MUST still throw
      expect(() => parseFcsTextSegment(enc.encode('/$PAR/2/ORPHAN_KEY/'))).toThrow(
        /unpaired keyword/i,
      );
    });
  });

  describe('2. Supplemental TEXT (STEXT) variants (NovoCyte, CyFlow Cube 8, Bio-Rad S3)', () => {
    it('ignores empty sentinel $BEGINSTEXT=58/$ENDSTEXT=58 (Agilent NovoCyte / Penteon)', () => {
      const data = makeFloat32Data([1000, 2000]);
      const text = enc.encode(
        '/$MODE/L/$PAR/2/$TOT/1/$DATATYPE/F/$BYTEORD/1,2,3,4/' +
          '$CYT/NovoCyte Penteon/$BEGINSTEXT/58/$ENDSTEXT/58/' +
          '$P1N/FSC-A/$P1B/32/$P1R/262144/$P1E/0,0/$P2N/B525-A/$P2B/32/$P2R/262144/$P2E/0,0/',
      );
      const fcs = buildCustomFcs({ version: 'FCS3.1', textBytes: text, dataBytes: data });
      const parsed = parseFcs(fcs);
      expect(parsed.eventCount).toBe(1);
      expect(parsed.columns[0][0]).toBe(1000);
      expect(parsed.modality).toBe('conventional');
    });

    it('skips binary ZIP STEXT (PK\\x03\\x04 on Partec CyFlow Cube 8) cleanly', () => {
      const data = makeFloat32Data([100, 200]);
      const stextOffset = 500;
      const zipPayload = new Uint8Array([
        0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00, 0x08, 0x00,
        ...enc.encode('versions 2.0 PK\x05\x06'),
      ]);
      const stextEnd = stextOffset + zipPayload.length - 1;
      const text = enc.encode(
        `/$MODE/L/$PAR/2/$TOT/1/$DATATYPE/F/$BYTEORD/1,2,3,4/P$CFGTYPE/ZIP/` +
          `$BEGINSTEXT/${stextOffset}/$ENDSTEXT/${stextEnd}/` +
          `$P1N/FSC/$P1B/32/$P1R/65536/$P1E/0,0/$P2N/SSC/$P2B/32/$P2R/65536/$P2E/0,0/`,
      );
      const fcs = buildCustomFcs({
        version: 'FCS3.0',
        textBytes: text,
        dataBytes: data,
        extraSegments: [{ offset: stextOffset, bytes: zipPayload }],
      });
      const parsed = parseFcs(fcs);
      expect(parsed.eventCount).toBe(1);
      expect(parsed.columns[0][0]).toBe(100);
      expect(parsed.columns[1][0]).toBe(200);

      // Also skip binary ZIP STEXT even without P$CFGTYPE keyword
      const textNoHint = enc.encode(
        `/$MODE/L/$PAR/2/$TOT/1/$DATATYPE/F/$BYTEORD/1,2,3,4/` +
          `$BEGINSTEXT/${stextOffset}/$ENDSTEXT/${stextEnd}/` +
          `$P1N/FSC/$P1B/32/$P1R/65536/$P1E/0,0/$P2N/SSC/$P2B/32/$P2R/65536/$P2E/0,0/`,
      );
      const fcsNoHint = buildCustomFcs({
        version: 'FCS3.0',
        textBytes: textNoHint,
        dataBytes: data,
        extraSegments: [{ offset: stextOffset, bytes: zipPayload }],
      });
      expect(parseFcs(fcsNoHint).columns[0][0]).toBe(100);
    });

    it('falls back to primary TEXT delimiter when STEXT omits leading delimiter (Bio-Rad S3 / M0_WM278_S1)', () => {
      const data = makeFloat32Data([500, 600]);
      const stextOffset = 500;
      const stextPayload = enc.encode('SORTSTATS|AAEAAAD/////AQAA|CUSTOM_META|BioRadS3|');
      const stextEnd = stextOffset + stextPayload.length - 1;
      const text = enc.encode(
        `|$MODE|L|$PAR|2|$TOT|1|$DATATYPE|F|$BYTEORD|1,2,3,4|$CYT|S3|` +
          `$BEGINSTEXT|${stextOffset}|$ENDSTEXT|${stextEnd}|` +
          `$P1N|FSC-A|$P1B|32|$P1R|262144|$P1E|0,0|$P2N|SSC-A|$P2B|32|$P2R|262144|$P2E|0,0|`,
      );
      const fcs = buildCustomFcs({
        version: 'FCS3.1',
        textBytes: text,
        dataBytes: data,
        extraSegments: [{ offset: stextOffset, bytes: stextPayload }],
      });
      const parsed = parseFcs(fcs);
      expect(parsed.keywords.SORTSTATS).toBe('AAEAAAD/////AQAA');
      expect(parsed.keywords.CUSTOM_META).toBe('BioRadS3');
      // Must NOT split on 'S' and shred base64 into garbage keys
      expect(Object.keys(parsed.keywords).some((k) => k.includes('|'))).toBe(false);
    });
  });

  describe('3. DATA offset discrepancy heuristic & Millipore easyCyte XML slash', () => {
    it('prefers valid HEADER offsets over +46B shifted TEXT offsets (Beckman Coulter CyAn)', () => {
      // 2 events x 2 uint16 channels = 8 bytes
      const trueData = new Uint8Array(8);
      const dv = new DataView(trueData.buffer);
      dv.setUint16(0, 334, true);
      dv.setUint16(2, 11198, true);
      dv.setUint16(4, 412, true);
      dv.setUint16(6, 12264, true);

      const textStart = 58;
      // Reserve fixed text length so offsets are exact
      const placeholder = (b: number, e: number) =>
        `|$MODE|L|$PAR|2|$TOT|2|$DATATYPE|I|$BYTEORD|1,2,3,4|$BEGINDATA|${String(b).padStart(4, '0')}|$ENDDATA|${String(e).padStart(4, '0')}|` +
        `$P1N|TIME|$P1B|16|$P1R|65536|$P1E|0,0|$P2N|FS|$P2B|16|$P2R|65536|$P2E|0,0|`;
      const len = enc.encode(placeholder(0, 0)).length;
      const hdrBegin = textStart + len;
      const hdrEnd = hdrBegin + trueData.length - 1;
      // TEXT $BEGINDATA/$ENDDATA shifted +46 bytes into a trailing vendor footer
      const shiftedBegin = hdrBegin + 46;
      const shiftedEnd = shiftedBegin + trueData.length - 1;
      const textBytes = enc.encode(placeholder(shiftedBegin, shiftedEnd));

      const fcs = buildCustomFcs({
        version: 'FCS3.0',
        textBytes,
        dataBytes: trueData,
        textStart,
        headerBeginData: hdrBegin,
        headerEndData: hdrEnd,
        totalLength: shiftedEnd + 100, // trailing footer
      });

      const parsed = parseFcs(fcs);
      expect(Array.from(parsed.columns[0])).toEqual([334, 412]);
      expect(Array.from(parsed.columns[1])).toEqual([11198, 12264]);
    });

    it('prefers TEXT offsets when HEADER overlaps TEXT (data_start_offset_discrepancy_example)', () => {
      const trueData = makeFloat32Data([997.5, 5487.5]);
      const textStart = 58;
      const buildText = (b: number, e: number) =>
        `/$MODE/L/$PAR/2/$TOT/1/$DATATYPE/F/$BYTEORD/1,2,3,4/$BEGINDATA/${String(b).padStart(4, '0')}/$ENDDATA/${String(e).padStart(4, '0')}/` +
        `$P1N/FSC-A/$P1B/32/$P1R/262144/$P1E/0,0/$P2N/SSC-A/$P2B/32/$P2R/262144/$P2E/0,0/`;
      const len = enc.encode(buildText(0, 0)).length;
      const kwBegin = textStart + len;
      const kwEnd = kwBegin + trueData.length - 1;
      const textBytes = enc.encode(buildText(kwBegin, kwEnd));

      // Header beginData overlaps inside TEXT (100 < textEnd)!
      const fcs = buildCustomFcs({
        version: 'FCS3.0',
        textBytes,
        dataBytes: new Uint8Array(0),
        textStart,
        headerBeginData: 100,
        headerEndData: kwEnd,
        extraSegments: [{ offset: kwBegin, bytes: trueData }],
      });

      const parsed = parseFcs(fcs);
      expect(parsed.columns[0][0]).toBeCloseTo(997.5, 2);
      expect(parsed.columns[1][0]).toBeCloseTo(5487.5, 2);
    });

    it('tolerates unescaped / inside embedded XML tags (Millipore easyCyte GTI$SUBREGIONLIST)', () => {
      const data = makeFloat32Data([1180.5, 1106.25]);
      const xml = '<InCyteSubRegionList><SubRegion id="1" name="R1"/></InCyteSubRegionList>\n';
      const text = enc.encode(
        `/$MODE/L/$PAR/2/$TOT/1/$DATATYPE/F/$BYTEORD/1,2,3,4/` +
          `GTI$SUBREGIONLIST/${xml}/` +
          `$P1N/FSC-HLin/$P1B/32/$P1R/10000/$P1E/0,0/$P2N/SSC-HLin/$P2B/32/$P2R/10000/$P2E/0,0/`,
      );
      const fcs = buildCustomFcs({ version: 'FCS3.0', textBytes: text, dataBytes: data });
      const parsed = parseFcs(fcs);
      expect(parsed.keywords['GTI$SUBREGIONLIST']).toBe(xml);
      expect(parsed.channels.map((c) => c.name)).toEqual(['FSC-HLin', 'SSC-HLin']);
      expect(parsed.columns[0][0]).toBeCloseTo(1180.5, 2);
      expect(parsed.columns[1][0]).toBeCloseTo(1106.25, 2);
    });
  });

  describe('4. parseSpilloverKeyword 1-based numeric channel index resolution (Beckman Navios/Gallios)', () => {
    it('resolves 1-based numeric channel indices to actual $PnN names', () => {
      const chs = [
        makeChannel(1, 'FS-A'),
        makeChannel(2, 'SS-A'),
        makeChannel(3, 'FL1-A'),
        makeChannel(4, 'FL2-A'),
        makeChannel(5, 'TIME'),
      ];
      const spill = parseSpilloverKeyword('2,3,4,1,0.12,0.04,1', '$SPILLOVER', chs);
      expect(spill).toBeDefined();
      expect(spill!.channels).toEqual(['FL1-A', 'FL2-A']);
      expect(spill!.matrix).toEqual([
        [1, 0.12],
        [0.04, 1],
      ]);

      // Also verify end-to-end inside parseFcs
      const data = makeFloat32Data([100, 200, 300, 400, 1]);
      const text = enc.encode(
        '/$MODE/L/$PAR/5/$TOT/1/$DATATYPE/F/$BYTEORD/1,2,3,4/$SPILLOVER/2,3,4,1,0.15,0.03,1/' +
          '$P1N/FS-A/$P1B/32/$P1R/1048576/$P1E/0,0/' +
          '$P2N/SS-A/$P2B/32/$P2R/1048576/$P2E/0,0/' +
          '$P3N/FL1-A/$P3B/32/$P3R/1048576/$P3E/0,0/' +
          '$P4N/FL2-A/$P4B/32/$P4R/1048576/$P4E/0,0/' +
          '$P5N/TIME/$P5B/32/$P5R/1048576/$P5E/0,0/',
      );
      const parsed = parseFcs(buildCustomFcs({ version: 'FCS3.0', textBytes: text, dataBytes: data }));
      expect(parsed.spillover?.channels).toEqual(['FL1-A', 'FL2-A']);
    });
  });

  describe('5. O(PAR^2) DoS fix (PAR=2048 parse + write performance)', () => {
    it('parses and writes PAR=2048 FCS in well under 250ms', () => {
      const par = 2048;
      const parts: string[] = ['/$MODE/L/$PAR/2048/$TOT/1/$DATATYPE/F/$BYTEORD/1,2,3,4/'];
      for (let i = 1; i <= par; i++) {
        parts.push(`$P${i}N/C${i}/$P${i}B/32/$P${i}R/262144/$P${i}E/0,0/`);
      }
      const textBytes = enc.encode(parts.join(''));
      const dataBytes = new Uint8Array(par * 4);
      const fcs = buildCustomFcs({ version: 'FCS3.1', textBytes, dataBytes });

      const t0 = performance.now();
      const parsed = parseFcs(fcs);
      const parseMs = performance.now() - t0;

      const t1 = performance.now();
      const written = writeFcs(parsed);
      const writeMs = performance.now() - t1;

      expect(parsed.channels).toHaveLength(par);
      expect(written.length).toBeGreaterThan(dataBytes.length);
      expect(parseMs).toBeLessThan(500);
      expect(writeMs).toBeLessThan(500);
    });
  });

  describe('6. Safety, fidelity, ASCII $DATATYPE=A, MacRoman 0xAA, and parseFcsHeaderOnly', () => {
    it('falls back to P${i} on empty/whitespace $PnN and clamps unbounded $PnE/$PnG', () => {
      const data = new Uint8Array(6);
      const dv = new DataView(data.buffer);
      dv.setUint16(0, 500, true);
      dv.setUint16(2, 1000, true);
      dv.setUint16(4, 1023, true);
      const text = enc.encode(
        '/$MODE/L/$PAR/3/$TOT/1/$DATATYPE/I/$BYTEORD/1,2,3,4/' +
          '$P1N/   /$P1B/16/$P1R/1024/$P1E/NaN,Infinity/$P1G/-5/' +
          '$P2N//$P2B/16/$P2R/1024/$P2E/0,0/$P2G/Infinity/' +
          '$P3N/FL1/$P3B/16/$P3R/1024/$P3E/400,1/$P3G/1/',
      );
      const parsed = parseFcs(buildCustomFcs({ textBytes: text, dataBytes: data }));
      expect(parsed.channels[0].name).toBe('P1');
      expect(parsed.channels[1].name).toBe('P2');
      expect(parsed.channels[0].amplification).toEqual([0, 0]);
      expect(parsed.channels[0].gain).toBe(1);
      expect(parsed.channels[1].gain).toBe(1);
      expect(parsed.channels[2].amplification).toEqual([0, 1]);
      for (const col of parsed.columns) {
        expect(Number.isFinite(col[0])).toBe(true);
      }
    });

    it('rejects negative $NEXTDATA cleanly', () => {
      const data = makeFloat32Data([1]);
      const text = enc.encode(
        '/$MODE/L/$PAR/1/$TOT/1/$DATATYPE/F/$BYTEORD/1,2,3,4/$NEXTDATA/-4096/$P1N/A/$P1B/32/$P1R/1000/$P1E/0,0/',
      );
      expect(() => parseFcs(buildCustomFcs({ textBytes: text, dataBytes: data }))).toThrow(
        /negative \$NEXTDATA/i,
      );
    });

    it('roundtrips non-power-of-2 $PnR integer channels without -28.6% Time clipping and never emits FCS3.0 $BYTEORD=1,2', () => {
      // Simulate variable_int_example.fcs Time channel: $P1B=32, $P1R=11209599, $P1G=78125, rawVal=15691602
      const data = new Uint8Array(8);
      const dv = new DataView(data.buffer);
      dv.setUint32(0, 8265100, true);
      dv.setUint32(4, 15691602, true);
      const text = enc.encode(
        '/$MODE/L/$PAR/1/$TOT/2/$DATATYPE/I/$BYTEORD/1,2,3,4/' +
          '$P1N/Time/$P1B/32/$P1R/11209599/$P1G/78125/$P1E/0,0/',
      );
      const orig = parseFcs(buildCustomFcs({ version: 'FCS3.0', textBytes: text, dataBytes: data }));
      expect(orig.columns[0][1]).toBeCloseTo(15691602 / 78125, 3);

      const rt = parseFcs(writeFcs(orig, { version: 'FCS3.0', dataType: 'I' }));
      expect(rt.columns[0][1]).toBeCloseTo(orig.columns[0][1], 3);

      // FCS 3.0 16-bit integer MUST emit 1,2,3,4 (never spec-invalid 1,2)
      const int16Ds: FcsDataset = {
        ...orig,
        channels: [{ ...orig.channels[0], bits: 16, range: 65536, gain: 1 }],
        columns: [new Float32Array([100, 65535])],
      };
      const fcs30Int16 = parseFcs(writeFcs(int16Ds, { version: 'FCS3.0', dataType: 'I', byteOrder: 'LE' }));
      expect(fcs30Int16.keywords.$BYTEORD).toBe('1,2,3,4');
    });

    it('rejects writeFcs delimiter="$" per FCS 3.1 §3.2.5 and handles delimiter="#" symmetrically with parseFcsTextSegment', () => {
      const ds: FcsDataset = {
        version: 'FCS3.1',
        keywords: {
          $FIL: 'CellQuest_Test.fcs',
          '&5Data File Prefix Part #1': 'RunA',
          BD$WORD0: '42',
          $P1V: 'NA',
          $P1L: 'NA',
          SPILL: '2,FITC-A,PE-A,1,0.0000884157,0.05,1',
        },
        channels: [
          { ...makeChannel(1, 'FITC-A', 'CD3'), voltage: undefined, excitationNm: undefined },
          { ...makeChannel(2, 'PE-A', 'CD4'), voltage: undefined, excitationNm: undefined },
        ],
        columns: [new Float32Array([100, 200]), new Float32Array([300, 400])],
        eventCount: 2,
        modality: 'conventional',
        spillover: {
          channels: ['FITC-A', 'PE-A'],
          matrix: [
            [1, 0.0000884157],
            [0.05, 1],
          ],
          sourceKeyword: 'SPILL',
        },
        byteOrder: 'LE',
        dataType: 'F',
        delimiter: '/',
        sampleName: 'CellQuest_Test.fcs',
      };

      expect(() => writeFcs(ds, { delimiter: '$' })).toThrow(/delimiter "\$"/i);

      const bytes = writeFcs(ds, { delimiter: '#' });
      const rt = parseFcs(bytes);
      expect(rt.delimiter).toBe('#');
      expect(rt.keywords['&5Data File Prefix Part #1']).toBe('RunA');
      expect(rt.keywords['BD$WORD0']).toBe('42');
      // Preserves non-numeric $P1V/$P1L, SPILL keyword name, and high-precision spillover
      expect(rt.keywords.$P1V).toBe('NA');
      expect(rt.keywords.$P1L).toBe('NA');
      expect(rt.keywords.SPILL).toBeDefined();
      expect(rt.spillover?.sourceKeyword).toBe('SPILL');
      expect(rt.spillover?.matrix[0][1]).toBeCloseTo(0.0000884157, 9);
      expect(rt.columns[0][1]).toBe(200);
    });

    it('honors $PnE/$PnG and fixed-width $PnB on $DATATYPE=A and rejects garbage non-numeric tokens', () => {
      // 1. $PnG and $PnE log-decade decoding on ASCII read + lossless roundtrip on ASCII write
      const asciiPayload = enc.encode('200;400;256\n');
      const text = enc.encode(
        '/$MODE/L/$PAR/3/$TOT/1/$DATATYPE/A/$BYTEORD/1,2,3,4/' +
          '$P1N/FSC/$P1B/*/$P1R/1024/$P1G/2/$P1E/0,0/' +
          '$P2N/SSC/$P2B/*/$P2R/1024/$P2G/4/$P2E/0,0/' +
          '$P3N/FL1/$P3B/*/$P3R/1024/$P3G/1/$P3E/4,0/',
      );
      const parsed = parseFcs(buildCustomFcs({ version: 'FCS2.0', textBytes: text, dataBytes: asciiPayload }));
      expect(parsed.columns[0][0]).toBeCloseTo(100, 3);
      expect(parsed.columns[1][0]).toBeCloseTo(100, 3);
      expect(parsed.columns[2][0]).toBeCloseTo(10, 3);

      const rt = parseFcs(writeFcs(parsed, { version: 'FCS2.0', dataType: 'A' }));
      expect(rt.columns[0][0]).toBeCloseTo(100, 3);
      expect(rt.columns[1][0]).toBeCloseTo(100, 3);
      expect(rt.columns[2][0]).toBeCloseTo(10, 3);

      // 2. Fixed-width $PnB takes precedence over whitespace-split when touching fields + trailing tokens exist
      const fixedPayload = enc.encode('10001023 100 200 999 888');
      const fixedText = enc.encode(
        '/$MODE/L/$PAR/2/$TOT/2/$DATATYPE/A/$BYTEORD/1,2,3,4/' +
          '$P1N/A/$P1B/4/$P1R/1024/$P1E/0,0/$P2N/B/$P2B/4/$P2R/1024/$P2E/0,0/',
      );
      const fixedParsed = parseFcs(
        buildCustomFcs({ version: 'FCS2.0', textBytes: fixedText, dataBytes: fixedPayload }),
      );
      expect(Array.from(fixedParsed.columns[0])).toEqual([1000, 100]);
      expect(Array.from(fixedParsed.columns[1])).toEqual([1023, 200]);

      // 3. Garbage non-numeric token throws instead of silent NaN
      const badAscii = enc.encode('100 abc 300 400');
      const badText = enc.encode(
        '/$MODE/L/$PAR/2/$TOT/2/$DATATYPE/A/$BYTEORD/1,2,3,4/' +
          '$P1N/A/$P1B/*/$P1R/1024/$P1E/0,0/$P2N/B/$P2B/*/$P2R/1024/$P2E/0,0/',
      );
      expect(() =>
        parseFcs(buildCustomFcs({ version: 'FCS3.0', textBytes: badText, dataBytes: badAscii })),
      ).toThrow(/Invalid numeric token "abc"/i);
    });

    it('decodes legacy MacRoman 0xAA trademark safely as ™ in BD CellQuest headers', () => {
      const seg = new Uint8Array([
        0x2f, ...enc.encode('$SYS'), 0x2f,
        ...enc.encode('CELLQuest'), 0xaa, ...enc.encode(' 3.3'), 0x2f,
      ]);
      const { keywords } = parseFcsTextSegment(seg);
      expect(keywords.$SYS).toBe('CELLQuest™ 3.3');
    });

    it('parseFcsHeaderOnly parses headers without allocating DATA columns and works on header prefixes', () => {
      const ds1: FcsDataset = {
        version: 'FCS3.1',
        keywords: { $CYT: 'BD LSRFortessa' },
        channels: [makeChannel(1, 'FSC-A'), makeChannel(2, 'FITC-A', 'CD3')],
        columns: [new Float32Array([100, 200, 300]), new Float32Array([10, 20, 30])],
        eventCount: 3,
        modality: 'conventional',
        spillover: {
          channels: ['FSC-A', 'FITC-A'],
          matrix: [
            [1, 0.1],
            [0.02, 1],
          ],
          sourceKeyword: '$SPILLOVER',
        },
        byteOrder: 'LE',
        dataType: 'F',
        delimiter: '/',
        sampleName: 'Untitled.fcs',
      };
      const ds2: FcsDataset = { ...ds1, eventCount: 5, columns: [new Float32Array(5), new Float32Array(5)] };
      const multiBytes = writeMultiDatasetFcs([ds1, ds2]);

      const hdrOnly = parseFcsHeaderOnly(multiBytes, 'fallback_tube.fcs');
      expect(hdrOnly.columns).toEqual([]);
      expect(hdrOnly.eventCount).toBe(3);
      expect(hdrOnly.channels).toHaveLength(2);
      expect(hdrOnly.spillover?.matrix[0][1]).toBeCloseTo(0.1, 6);
      expect(hdrOnly.sampleName).toBe('fallback_tube.fcs');
      expect(hdrOnly.extraDatasets).toHaveLength(1);
      expect(hdrOnly.extraDatasets![0].columns).toEqual([]);
      expect(hdrOnly.extraDatasets![0].eventCount).toBe(5);

      // Header-only prefix (DATA bytes truncated away) still succeeds with parseFcsHeaderOnly!
      const singleBytes = writeFcs(ds1);
      const textEnd = Number.parseInt(new TextDecoder().decode(singleBytes.subarray(18, 26)).trim(), 10);
      const prefixOnly = singleBytes.subarray(0, textEnd + 1);
      const fromPrefix = parseFcsHeaderOnly(prefixOnly, 'prefix.fcs');
      expect(fromPrefix.eventCount).toBe(3);
      expect(fromPrefix.columns).toEqual([]);
      expect(fromPrefix.channels.map((c) => c.name)).toEqual(['FSC-A', 'FITC-A']);
    });
  });

  describe('7. detectModality accuracy across Spectral, CyTOF, Bead, and Cell Cycle panels', () => {
    it('prevents spectral false positives on BD LSR II, NovoCyte Penteon, and MACSQuant Tyto', () => {
      // BD LSR II (111.fcs wavelength names)
      const lsrChannels = [
        'FSC-A', 'SSC-A', 'B515-A', 'B710-A', 'R660-A', 'R710-A', 'R780-A',
        'V450-A', 'V545-A', 'V565-A', 'V585-A', 'V605-A', 'V655-A', 'V705-A', 'V800-A',
      ].map((n, i) => makeChannel(i + 1, n));
      expect(detectModality({ $CYT: 'LSRII' }, lsrChannels)).toBe('conventional');
      expect(detectModality({}, lsrChannels)).toBe('conventional');

      // Agilent NovoCyte Penteon
      const penteonChannels = [
        'FSC-A', 'SSC-A', 'B525-A', 'B615-A', 'B695-A', 'B725-A', 'R667-A', 'R725-A', 'R780-A',
        'UV445-A', 'UV525-A', 'UV586-A', 'UV615-A', 'UV667-A', 'UV725-A', 'V445-A', 'V586-A', 'V615-A',
      ].map((n, i) => makeChannel(i + 1, n));
      expect(detectModality({ $CYT: 'NovoCyte Penteon' }, penteonChannels)).toBe('conventional');

      // Miltenyi MACSQuant Tyto (8 detectors x -A/-H = 16 channels, only 8 unique detectors)
      const tytoChannels = [
        'B1-A', 'B1-H', 'B2-A', 'B2-H', 'B3-A', 'B3-H', 'B4-A', 'B4-H',
        'V1-A', 'V1-H', 'V2-A', 'V2-H', 'R1-A', 'R1-H', 'R2-A', 'R2-H',
      ].map((n, i) => makeChannel(i + 1, n));
      expect(detectModality({ $CYT: 'MACSQuant Tyto,1.1.1.0' }, tytoChannels)).toBe('conventional');
      expect(detectModality({}, tytoChannels)).toBe('conventional');
    });

    it('detects BD FACSDiscover S8, Sony SA3800, and Sony ID7000 raw, while excluding already-unmixed files', () => {
      const s8Channels = Array.from({ length: 14 }, (_, i) =>
        makeChannel(i + 1, `UV${i + 1} (${379 + i * 15})-A`),
      );
      expect(detectModality({ $CYT: 'FACSDiscover S8' }, s8Channels)).toBe('spectral');
      expect(detectModality({}, s8Channels)).toBe('spectral');
      expect(detectModality({ $CYT: 'SA3800', $FIL: 'G07 Well - G07 WLSM.fcs' }, [])).toBe('spectral');

      // Sony ID7000 raw without $CYT
      const id7000Raw = Array.from({ length: 16 }, (_, i) => makeChannel(i + 1, `355CH${i + 1}-A`));
      expect(detectModality({}, id7000Raw)).toBe('spectral');

      // Already-unmixed spectral files MUST NOT be tagged raw 'spectral'
      const unmixedFluorChs = ['FSC-A', 'SSC-A', 'BUV395-A', 'BV421-A', 'FITC-A', 'PE-A', 'APC-A'].map(
        (n, i) => makeChannel(i + 1, n),
      );
      expect(detectModality({ $CYT: 'Aurora', $FIL: 'PDT_033_Unmixed.fcs' }, unmixedFluorChs)).toBe(
        'conventional',
      );
      expect(detectModality({ $CYT: 'Aurora', $FIL: 'B_cells_donor4.fcs' }, unmixedFluorChs)).toBe(
        'conventional',
      );
      expect(
        detectModality({ $CYT: 'LE-ID7000C', $FIL: 'Single color PE unmixed.fcs' }, unmixedFluorChs),
      ).toBe('conventional');
      expect(
        detectModality({ $CYT: 'Aurora', FLOWCYTO_UNMIXED: 'true' }, id7000Raw),
      ).toBe('conventional');
    });

    it('detects CyTOF variants without $CYT (CyTOF2, (Ir191)Di, Marker(ElMass)Dd, 141Pr_CD45, Cd, Cell_length, Helios Gaussian)', () => {
      expect(detectModality({ $CYT: 'CyTOF2' }, [])).toBe('cytof');
      expect(
        detectModality(
          {},
          ['(Ir191)Di', '(Ir193)Di', '(La139)Di'].map((n, i) => makeChannel(i + 1, n)),
        ),
      ).toBe('cytof');
      expect(
        detectModality(
          {},
          ['CD45(Y89)Dd', 'pS6(Nd142)Dd', 'CD3(Sm154)Dd'].map((n, i) => makeChannel(i + 1, n)),
        ),
      ).toBe('cytof');
      expect(
        detectModality(
          {},
          ['141Pr_CD45', '106Cd_CD3', '111Cd_CD4'].map((n, i) => makeChannel(i + 1, n)),
        ),
      ).toBe('cytof');
      expect(detectModality({}, [makeChannel(1, 'Time'), makeChannel(2, 'Cell_length')])).toBe('cytof');
      expect(
        detectModality(
          {},
          ['Time', 'Center', 'Offset', 'Width', 'Residual'].map((n, i) => makeChannel(i + 1, n)),
        ),
      ).toBe('cytof');
    });

    it('guards CBA/J mouse $FIL & unlabeled PI-A/PI-H viability while detecting >8ch PI+EdU and CFSE panels', () => {
      const pbmcChs = ['FSC-A', 'SSC-A', 'FITC-A', 'PE-A'].map((n, i) => makeChannel(i + 1, n));
      expect(detectModality({ $FIL: 'CBA_J_spleen_CD4.fcs' }, pbmcChs)).toBe('conventional');
      expect(detectModality({ $FIL: 'Mouse_CBA_WT.fcs' }, pbmcChs)).toBe('conventional');
      expect(detectModality({ $FIL: 'BD_CBA_Cytokines.fcs' }, pbmcChs)).toBe('bead');

      // Unlabeled PI-A/PI-H viability panel with CD3 / Annexin V -> conventional
      const viabilityChs = [
        makeChannel(1, 'FSC-A'),
        makeChannel(2, 'SSC-A'),
        makeChannel(3, 'FITC-A', 'Annexin V'),
        makeChannel(4, 'APC-A', 'CD3'),
        makeChannel(5, 'PI-A', 'PI'),
        makeChannel(6, 'PI-H', 'PI'),
        makeChannel(7, 'Time'),
      ];
      expect(detectModality({}, viabilityChs)).toBe('conventional');

      // 9-channel FACSCelesta PI+EdU panel (PI-A + PI-W) -> cell_cycle
      const piEdu9Ch = [
        makeChannel(1, 'FSC-A'),
        makeChannel(2, 'FSC-H'),
        makeChannel(3, 'SSC-A'),
        makeChannel(4, 'SSC-H'),
        makeChannel(5, 'PI-A'),
        makeChannel(6, 'PI-W'),
        makeChannel(7, 'Alexa Fluor 647-A'),
        makeChannel(8, 'Ratio: FSC-A/FSC-H'),
        makeChannel(9, 'Time'),
      ];
      expect(detectModality({}, piEdu9Ch)).toBe('cell_cycle');

      // 15-channel LSRFortessa T-cell CFSE panel -> cell_cycle
      const cfse15Ch = [
        makeChannel(1, 'FSC-A'), makeChannel(2, 'FSC-H'), makeChannel(3, 'FSC-W'),
        makeChannel(4, 'SSC-A'), makeChannel(5, 'SSC-H'), makeChannel(6, 'SSC-W'),
        makeChannel(7, 'Time'),
        makeChannel(8, 'FITC-A', 'CFSE'),
        makeChannel(9, 'PE-A', 'CD3'), makeChannel(10, 'BV421-A', 'CD4'),
        makeChannel(11, 'APC-A', 'CD8'), makeChannel(12, 'APC-Cy7-A', 'DUMP'),
        makeChannel(13, 'BV510-A', 'CD45RA'), makeChannel(14, 'BV605-A', 'CCR7'),
        makeChannel(15, 'PE-Cy7-A', 'CD25'),
      ];
      expect(detectModality({}, cfse15Ch)).toBe('cell_cycle');
    });
  });

  describe('8. parseLmd header keyword merge from ds[0] into FCS 3.0 primary', () => {
    it('merges missing acquisition/sample keywords from ds[0] into primary without overwriting structural keywords', () => {
      const ds0: FcsDataset = {
        version: 'FCS2.0',
        keywords: {
          $FIL: '8Peaks Gallios 2010-12-28 158.LMD',
          $CYT: 'Gallios',
          $SMNO: '00052331',
          $DATE: '28-DEC-2010',
          $BTIM: '10:15:00',
          $ETIM: '10:16:30',
          $SRC: 'Patient_23',
          $INST: 'Core Facility',
          $OP: 'OperatorA',
          '@SAMPLEID1': '00052331',
          '@SAMPLEID2': 'sample_11mem',
        },
        channels: [makeChannel(1, 'FS INT LIN'), makeChannel(2, 'FL1 INT LOG')],
        columns: [new Float32Array([100, 200]), new Float32Array([50, 150])],
        eventCount: 2,
        modality: 'conventional',
        byteOrder: 'LE',
        dataType: 'I',
        delimiter: '/',
        sampleName: '8Peaks Gallios 2010-12-28 158.LMD',
      };
      // ds[1] (FCS 3.0 primary) omits all 11 metadata keywords like real Beckman .lmd files
      // and embeds 1-based numeric $SPILLOVER indices ("2", "3" -> FL1-A, FL2-A).
      const ds1: FcsDataset = {
        version: 'FCS3.0',
        keywords: {},
        channels: [makeChannel(1, 'FS-A'), makeChannel(2, 'FL1-A'), makeChannel(3, 'FL2-A')],
        columns: [
          new Float32Array([1000, 2000]),
          new Float32Array([300, 600]),
          new Float32Array([400, 800]),
        ],
        eventCount: 2,
        modality: 'conventional',
        spillover: {
          channels: ['2', '3'],
          matrix: [
            [1, 0.1],
            [0.05, 1],
          ],
          sourceKeyword: '$SPILLOVER',
        },
        byteOrder: 'LE',
        dataType: 'F',
        delimiter: '/',
        sampleName: 'Untitled.fcs',
      };

      const lmdBytes = writeMultiDatasetFcs([ds0, ds1]);
      const archive = parseLmd(lmdBytes);
      expect(archive.primaryIndex).toBe(1);
      expect(archive.primary.sampleName).toBe('8Peaks Gallios 2010-12-28 158.LMD');
      expect(archive.primary.keywords.$FIL).toBe('8Peaks Gallios 2010-12-28 158.LMD');
      expect(archive.primary.keywords.$CYT).toBe('Gallios');
      expect(archive.primary.keywords.$DATE).toBe('28-DEC-2010');
      expect(archive.primary.keywords.$BTIM).toBe('10:15:00');
      expect(archive.primary.keywords.$ETIM).toBe('10:16:30');
      expect(archive.primary.keywords.$SRC).toBe('Patient_23');
      expect(archive.primary.keywords.$INST).toBe('Core Facility');
      expect(archive.primary.keywords.$OP).toBe('OperatorA');
      expect(archive.primary.keywords['@SAMPLEID1']).toBe('00052331');
      expect(archive.primary.keywords['@SAMPLEID2']).toBe('sample_11mem');
      // Structural keywords remain ds1's own
      expect(archive.primary.keywords.$PAR).toBe('3');
      expect(archive.primary.keywords.$DATATYPE).toBe('F');
      // Numeric $SPILLOVER resolved cleanly to FL1-A / FL2-A
      expect(archive.primary.spillover?.channels).toEqual(['FL1-A', 'FL2-A']);
    });
  });

  describe('9. parseXit 1D histogram gates (GraphType=4), Count exclusion, cytometer.model, and comp channel normalization', () => {
    function buildSyntheticXit(): Uint8Array {
      // Stream 0: CytometerInfo with empty m_CytometerTypeName = ""
      const s0 = [
        ...nrbfHeader(),
        0x0c, ...i32(2), ...varStr('CTG_Cytometer_RDC, Version=1.0.0.0'),
        0x05, ...i32(1), ...varStr('CTG_Cytometer_RDC.CytometerInfo'),
        ...i32(3), ...varStr('m_CytometerTypeName'), ...varStr('m_Manufacturer'), ...varStr('m_SerialNO'),
        0x01, 0x01, 0x01, // 3 Strings
        ...i32(2),
        0x06, ...i32(3), ...varStr(''), // empty model -> fallback 'CytoFLEX'
        0x06, ...i32(4), ...varStr(''), // empty manufacturer -> fallback 'Beckman Coulter'
        0x06, ...i32(5), ...varStr('BG17015'),
        0x0b,
      ];

      // Stream 1: CompensationInfo with messy whitespace and lowercase suffix
      const s1 = [
        ...nrbfHeader(),
        0x0c, ...i32(2), ...varStr('CTG_Tube_RDC, Version=1.0.0.0'),
        0x05, ...i32(1), ...varStr('CTG_Tube_RDC.CompensationInfo'),
        ...i32(2), ...varStr('m_ArrayChannelName'), ...varStr('m_CompensationMatrix'),
        0x06, 0x02,
        ...i32(2),
        0x09, ...i32(3),
        0x09, ...i32(4),
        0x11, ...i32(3), ...i32(2),
        0x06, ...i32(5), ...varStr('  B525-FITC-a  '),
        0x06, ...i32(6), ...varStr(' Y585  PE '),
        0x07, ...i32(4), 0x02, ...i32(2), ...i32(2), ...i32(2), 0x00, 0x0b,
        ...f32(1.0), ...f32(0.18),
        ...f32(0.04), ...f32(1.0),
        0x0b,
      ];

      // Stream 2: List<PlotInfo> with X=B525-A and Y="Count" (must exclude "Count" from transforms)
      const s2 = [
        ...nrbfHeader(),
        0x0c, ...i32(2), ...varStr('CTG_Plot_RDC, Version=1.0.0.0'),
        0x05, ...i32(1), ...varStr('System.Collections.Generic.List`1[[CTG_Plot_RDC.PlotInfo]]'),
        ...i32(2), ...varStr('_items'), ...varStr('_size'),
        0x02, 0x00, 0x08, // Object, Int32
        ...i32(2),
        0x09, ...i32(3), // _items ref
        ...i32(1), // _size = 1
        0x10, ...i32(3), ...i32(1), // ArraySingleObject[1]
        0x09, ...i32(4), // PlotInfo ref
        0x05, ...i32(4), ...varStr('CTG_Plot_RDC.PlotInfo'),
        ...i32(2), ...varStr('m_CoordinateAxisX'), ...varStr('m_CoordinateAxisY'),
        0x02, 0x02,
        ...i32(2),
        0x09, ...i32(5), // AxisX
        0x09, ...i32(6), // AxisY ("Count")
        // AxisX
        0x05, ...i32(5), ...varStr('CTG_Plot_RDC.CoordinateAxisInfo'),
        ...i32(4), ...varStr('m_AxisID'), ...varStr('m_IsLog'), ...varStr('m_Min'), ...varStr('m_Max'),
        0x02, 0x00, 0x00, 0x00, // BinaryTypeEnums: Object, Primitive, Primitive, Primitive
        0x01, 0x06, 0x06, // AdditionalTypeInfo: Bool, Double, Double
        ...i32(2),
        0x09, ...i32(7), // SignalX
        1, // m_IsLog = true
        ...f64(0), ...f64(16777215),
        // AxisY ("Count")
        0x01, ...i32(6), ...i32(5), // ClassWithId referencing class 5
        0x09, ...i32(8), // SignalY ("Count")
        0, // m_IsLog = false
        ...f64(0), ...f64(1000),
        // SignalX ("B525-A")
        0x05, ...i32(7), ...varStr('CTG_Cytometer_RDC.SignalInfo'),
        ...i32(1), ...varStr('m_signalName'),
        0x01,
        ...i32(2),
        0x06, ...i32(9), ...varStr('B525-A'),
        // SignalY ("Count")
        0x01, ...i32(8), ...i32(7),
        0x06, ...i32(10), ...varStr('Count'),
        0x0b,
      ];

      // Stream 3: GraphInfo (GraphType=4, 2 points [[5000, 200], [85000, 200]])
      const s3 = [
        ...nrbfHeader(),
        0x0c, ...i32(2), ...varStr('CMN_Graph_2D, Version=1.0.0.0'),
        0x05, ...i32(1), ...varStr('CMN_Graph_2D.GraphInfo'),
        ...i32(2), ...varStr('m_Type'), ...varStr('m_ListPoint'),
        0x02, 0x02,
        ...i32(2),
        0x09, ...i32(3), // GraphType enum
        0x09, ...i32(4), // List<Point>
        // GraphType = 4
        0x05, ...i32(3), ...varStr('CMN_Graph_2D.GraphType'),
        ...i32(1), ...varStr('value__'),
        0x00, 0x08,
        ...i32(2),
        ...i32(4),
        // List<Point>
        0x05, ...i32(4), ...varStr('System.Collections.Generic.List`1[[Point]]'),
        ...i32(2), ...varStr('_items'), ...varStr('_size'),
        0x02, 0x00, 0x08,
        ...i32(2),
        0x09, ...i32(5),
        ...i32(2),
        0x10, ...i32(5), ...i32(2),
        0x09, ...i32(6),
        0x09, ...i32(7),
        0x05, ...i32(6), ...varStr('Point'),
        ...i32(2), ...varStr('x'), ...varStr('y'),
        0x00, 0x00, // BinaryTypeEnums: Primitive, Primitive
        0x06, 0x06, // AdditionalTypeInfo: Double, Double
        ...i32(2),
        ...f64(5000), ...f64(200),
        0x01, ...i32(7), ...i32(6),
        ...f64(85000), ...f64(200),
        0x0b,
      ];

      // Stream 4: GateInfo for 1D Histogram Range gate "P3" with m_SignalY = "Count"
      const s4 = [
        ...nrbfHeader(),
        0x0c, ...i32(2), ...varStr('CTG_Gate_RDC, Version=1.0.0.0'),
        0x05, ...i32(1), ...varStr('CTG_Gate_RDC.GateInfo'),
        ...i32(4), ...varStr('m_UID'), ...varStr('m_Name'), ...varStr('m_SignalX'), ...varStr('m_SignalY'),
        0x01, 0x01, 0x02, 0x02,
        ...i32(2),
        0x06, ...i32(3), ...varStr('uid_p3'),
        0x06, ...i32(4), ...varStr('P3'),
        0x09, ...i32(5),
        0x09, ...i32(6),
        0x05, ...i32(5), ...varStr('CTG_Cytometer_RDC.SignalInfo'),
        ...i32(1), ...varStr('m_signalName'),
        0x01,
        ...i32(2),
        0x06, ...i32(7), ...varStr('B525-A'),
        0x01, ...i32(6), ...i32(5),
        0x06, ...i32(8), ...varStr('Count'),
        0x0b,
      ];

      return new Uint8Array([...s0, ...s1, ...s2, ...s3, ...s4]);
    }

    it('preserves GraphType=4 1D histogram range gates, excludes Count from transforms, populates cytometer.model, and normalizes comp channels', () => {
      const parsed = parseXit(buildSyntheticXit(), 'cytoflex_lx.xit');

      // cytometer.model fallback when empty
      expect(parsed.cytometer?.model).toBe('CytoFLEX');
      expect(parsed.cytometer?.manufacturer).toBe('Beckman Coulter');
      expect(parsed.cytometer?.serialNumber).toBe('BG17015');

      // "Count" excluded from transforms, real axis preserved
      expect(parsed.transforms['Count']).toBeUndefined();
      expect(parsed.transforms['B525-A']).toBeDefined();
      expect(parsed.transforms['B525-A'].type).toBe('logicle');

      // Compensation channels normalized cleanly
      expect(parsed.spilloverMatrices).toHaveLength(1);
      expect(parsed.spilloverMatrices[0].spillover.channels).toEqual(['B525-FITC-A', 'Y585 PE-A']);

      // 1D Histogram Range gate (GraphType=4 with Y="Count") preserved!
      expect(parsed.gates).toHaveLength(1);
      expect(parsed.warnings).toHaveLength(0);
      const g = parsed.gates[0];
      expect(g.type).toBe('range');
      if (g.type === 'range') {
        expect(g.name).toBe('P3');
        expect(g.xChannel).toBe('B525-A');
        expect(g.min).toBe(5000);
        expect(g.max).toBe(85000);
      }
    });
  });
});
