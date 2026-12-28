import { describe, expect, it } from 'vitest';
import { formatFcsHeader, parseFcs, writeFcs } from '../src/index.js';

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
});
