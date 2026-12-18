import { describe, expect, it } from 'vitest';
import { isXitBytes, parseXit } from '../src/codecs/xit.js';
import { detectModality } from '../src/codecs/fcs.js';
import { resolveChannelIndex } from '../src/gating.js';
import type { FcsDataset } from '../src/types.js';

/** Minimal synthetic MS-NRBF encoder for deterministic unit testing of Beckman CytExpert .xit streams. */
function makeNrbfHeader(): number[] {
  return [0x00, 0x01, 0x00, 0x00, 0x00, 0xff, 0xff, 0xff, 0xff, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00];
}

function writeVarLenStr(s: string): number[] {
  const bytes = Array.from(new TextEncoder().encode(s));
  const len: number[] = [];
  let n = bytes.length;
  do {
    let b = n & 0x7f;
    n >>>= 7;
    if (n > 0) b |= 0x80;
    len.push(b);
  } while (n > 0);
  return [...len, ...bytes];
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

function buildMinimalXitBytes(): Uint8Array {
  // Stream 0: CytExpertFileMode = 1 (experiment)
  const s0 = [
    ...makeNrbfHeader(),
    0x0c, ...i32(2), ...writeVarLenStr('ASFlow_EDC, Version=2.4.0.28'),
    0x05, ...i32(1), ...writeVarLenStr('SFlow_EDC.CTG_SFlow_ControlCenter+CytExpertFileMode'),
    ...i32(1), ...writeVarLenStr('value__'),
    0x00, 0x08, // Primitive Int32
    ...i32(2), // libId
    ...i32(1), // value__ = 1 (experiment)
    0x0b, // MessageEnd
  ];

  // Stream 1: CompensationInfo with non-identity 2x2 spillover matrix
  const s1 = [
    ...makeNrbfHeader(),
    0x0c, ...i32(2), ...writeVarLenStr('CTG_Tube_RDC, Version=1.0.0.0'),
    0x05, ...i32(1), ...writeVarLenStr('CTG_Tube_RDC.CompensationInfo'),
    ...i32(2), ...writeVarLenStr('m_ArrayChannelName'), ...writeVarLenStr('m_CompensationMatrix'),
    0x06, 0x02, // StringArray, Object
    ...i32(2), // libId
    0x09, ...i32(3), // ref -> ArraySingleString
    0x09, ...i32(4), // ref -> BinaryArray Single[,]
    0x11, ...i32(3), ...i32(2),
    0x06, ...i32(5), ...writeVarLenStr('B525-FITC'),
    0x06, ...i32(6), ...writeVarLenStr('Y585-PE'),
    0x07, ...i32(4), 0x02, ...i32(2), ...i32(2), ...i32(2), 0x00, 0x0b, // 2x2 Single[,]
    ...f32(1.0), ...f32(0.12),
    ...f32(0.03), ...f32(1.0),
    0x0b,
  ];

  return new Uint8Array([...s0, ...s1]);
}

describe('Beckman Coulter CytExpert .xit codec', () => {
  it('identifies valid CytExpert NRBF bytes and rejects arbitrary binary payloads', () => {
    const valid = buildMinimalXitBytes();
    expect(isXitBytes(valid)).toBe(true);
    expect(isXitBytes(new TextEncoder().encode('FCS3.1 not a xit'))).toBe(false);
    expect(() => parseXit(new Uint8Array([1, 2, 3, 4]), 'bad.xit')).toThrow(/not a recognized/i);
  });

  it('extracts experiment mode and non-identity spillover matrix with -A channel normalization', () => {
    const parsed = parseXit(buildMinimalXitBytes(), 'test.xit');
    expect(parsed.fileMode).toBe('experiment');
    expect(parsed.spilloverMatrices).toHaveLength(1);
    expect(parsed.spilloverMatrices[0].spillover.channels).toEqual(['B525-FITC-A', 'Y585-PE-A']);
    expect(parsed.spilloverMatrices[0].spillover.matrix[0][1]).toBeCloseTo(0.12, 4);
    expect(parsed.spilloverMatrices[0].spillover.matrix[1][0]).toBeCloseTo(0.03, 4);
  });

  it('resolves CytoFLEX detector names inside custom-labeled $PnS stains on whole-token boundaries', () => {
    const ds: FcsDataset = {
      version: 'FCS3.1',
      byteOrder: 'LE',
      dataType: 'F',
      delimiter: '/',
      sampleName: 'CONTROL.fcs',
      eventCount: 2,
      modality: 'conventional',
      channels: [
        {
          index: 1,
          name: 'FSC-A',
          stain: '',
          label: 'FSC-A',
          range: 16777216,
          bits: 32,
          amplification: [0, 0],
          gain: 1,
          isScatterOrTime: true,
        },
        {
          index: 2,
          name: 'FL1-A',
          stain: 'GFP B525-FITC-A',
          label: 'GFP B525-FITC-A (FL1-A)',
          range: 16777216,
          bits: 32,
          amplification: [0, 0],
          gain: 1,
          isScatterOrTime: false,
        },
        {
          index: 3,
          name: 'FL1-H',
          stain: 'GFP B525-FITC-H',
          label: 'GFP B525-FITC-H (FL1-H)',
          range: 16777216,
          bits: 32,
          amplification: [0, 0],
          gain: 1,
          isScatterOrTime: false,
        },
      ],
      columns: [new Float32Array([100, 200]), new Float32Array([50, 5000]), new Float32Array([40, 4000])],
      keywords: {},
    };
    expect(resolveChannelIndex(ds, 'B525-FITC-A')).toBe(1);
    expect(resolveChannelIndex(ds, 'B525-FITC-H')).toBe(2);
    expect(resolveChannelIndex(ds, 'B525-FITC-W')).toBe(-1);
  });

  it('does not misclassify Beckman CytoFLEX cytometers as CyTOF mass cytometry', () => {
    expect(detectModality({ $CYT: 'CytoFLEX LX' }, [])).toBe('conventional');
    expect(detectModality({ $CYT: 'CytoFLEX S' }, [])).toBe('conventional');
    expect(detectModality({ $CYT: 'CyTOF XT' }, [])).toBe('cytof');
    expect(detectModality({ $CYT: 'Helios CyTOF' }, [])).toBe('cytof');
  });
});
