import { forwardTransformValue, LogicleScale } from '../transforms.js';
import type {
  EllipseGateNode,
  GateNode,
  PolygonGateNode,
  QuadrantGateNode,
  RangeGateNode,
  RectangleGateNode,
  SpilloverMatrixData,
  TransformSpec,
} from '../types.js';

/**
 * Native Beckman Coulter CytExpert (.xit / .xitm / .xitc) Binary Parser.
 *
 * CytExpert experiment files are unencrypted sequences of Microsoft .NET
 * BinaryFormatter (MS-NRBF) streams containing:
 *   - `CTG_Cytometer_RDC.CytometerInfo` (instrument model, serial, 24-bit ADC range, channels)
 *   - `CTG_Tube_RDC.CompensationInfo` (N x N spillover matrix + detector names)
 *   - `CTG_Tube_RDC.TubeSummaryInfo` (companion .fcs filenames, sample names, event counts)
 *   - `CMN_Graph_2D.GraphInfo` + `CTG_Gate_RDC.GateInfo` (hierarchical gates, vertices, colors)
 *   - `CTG_Plot_RDC.PlotInfo` (plot axis channels, linear vs log/biexponential scales, display bounds)
 */

const NRBF_HEADER = [
  0x00, 0x01, 0x00, 0x00, 0x00, 0xff, 0xff, 0xff, 0xff, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  0x00,
] as const;

const MAX_NRBF_STREAMS = 4096;
const MAX_ARRAY_ELEMENTS = 2_000_000;
const MAX_STRING_BYTES = 16_000_000;
const MAX_RESOLVE_DEPTH = 24;

export interface XitCytometerInfo {
  model: string;
  manufacturer: string;
  serialNumber: string;
  channels: string[];
}

export interface XitTubeSummary {
  uid: string;
  name: string;
  fileName: string;
  sampleNo: string;
  eventCount: number;
  acquiredAt?: string;
  tubeType: number;
}

export interface ParsedXitWorkspace {
  fileMode: 'experiment' | 'template' | 'compensation' | 'unknown';
  cytometer?: XitCytometerInfo;
  samples: XitTubeSummary[];
  gates: GateNode[];
  spilloverMatrices: Array<{ id: string; name: string; spillover: SpilloverMatrixData }>;
  transforms: Record<string, TransformSpec>;
  warnings: string[];
}

/** Fast magic-bytes check for Beckman Coulter CytExpert .xit / .xitm / .xitc files. */
export function isXitBytes(bytes: Uint8Array): boolean {
  if (bytes.length < NRBF_HEADER.length + 16) return false;
  for (let i = 0; i < NRBF_HEADER.length; i++) {
    if (bytes[i] !== NRBF_HEADER[i]) return false;
  }
  const head = new TextDecoder('latin1').decode(bytes.subarray(0, Math.min(bytes.length, 4096)));
  return (
    head.includes('ASFlow_EDC') ||
    head.includes('SFlow_EDC') ||
    head.includes('CTG_Cytometer_RDC') ||
    head.includes('CTG_Gate_RDC') ||
    head.includes('CTG_Tube_RDC')
  );
}

// ---------------------------------------------------------------------------
// Minimal, bounded MS-NRBF (.NET BinaryFormatter) decoder
// ---------------------------------------------------------------------------

interface NrbfArrayBox {
  $array: true;
  lengths: number[];
  values: unknown[];
}

interface NrbfClassMeta {
  objectId: number;
  name: string;
  memberNames: string[];
  binTypes: number[];
  addInfos: unknown[];
}

class NrbfReader {
  private readonly dv: DataView;
  private readonly td = new TextDecoder('utf-8');
  off: number;

  constructor(
    private readonly buf: Uint8Array,
    offset = 0,
  ) {
    this.dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    this.off = offset;
  }

  private ensure(n: number): void {
    if (n < 0 || this.off + n > this.buf.length) {
      throw new Error(`Unexpected end of CytExpert NRBF stream at offset ${this.off} (need ${n} bytes)`);
    }
  }

  u8(): number {
    this.ensure(1);
    return this.buf[this.off++];
  }

  i8(): number {
    this.ensure(1);
    const v = this.dv.getInt8(this.off);
    this.off += 1;
    return v;
  }

  u16(): number {
    this.ensure(2);
    const v = this.dv.getUint16(this.off, true);
    this.off += 2;
    return v;
  }

  i16(): number {
    this.ensure(2);
    const v = this.dv.getInt16(this.off, true);
    this.off += 2;
    return v;
  }

  u32(): number {
    this.ensure(4);
    const v = this.dv.getUint32(this.off, true);
    this.off += 4;
    return v;
  }

  i32(): number {
    this.ensure(4);
    const v = this.dv.getInt32(this.off, true);
    this.off += 4;
    return v;
  }

  i64(): number {
    this.ensure(8);
    const v = this.dv.getBigInt64(this.off, true);
    this.off += 8;
    return Number(v);
  }

  u64(): number {
    this.ensure(8);
    const v = this.dv.getBigUint64(this.off, true);
    this.off += 8;
    return Number(v);
  }

  f32(): number {
    this.ensure(4);
    const v = this.dv.getFloat32(this.off, true);
    this.off += 4;
    return v;
  }

  f64(): number {
    this.ensure(8);
    const v = this.dv.getFloat64(this.off, true);
    this.off += 8;
    return v;
  }

  str(): string {
    let len = 0;
    let shift = 0;
    for (let i = 0; i < 5; i++) {
      const b = this.u8();
      len |= (b & 0x7f) << shift;
      if ((b & 0x80) === 0) break;
      shift += 7;
    }
    if (len < 0 || len > MAX_STRING_BYTES) {
      throw new Error(`Invalid NRBF string length ${len} at offset ${this.off}`);
    }
    this.ensure(len);
    const s = this.td.decode(this.buf.subarray(this.off, this.off + len));
    this.off += len;
    return s;
  }

  prim(code: number): unknown {
    switch (code) {
      case 1:
        return this.u8() !== 0;
      case 2:
        return this.u8();
      case 3: {
        this.ensure(1);
        const b0 = this.buf[this.off];
        let n = 1;
        if ((b0 & 0xe0) === 0xc0) n = 2;
        else if ((b0 & 0xf0) === 0xe0) n = 3;
        else if ((b0 & 0xf8) === 0xf0) n = 4;
        this.ensure(n);
        const s = this.td.decode(this.buf.subarray(this.off, this.off + n));
        this.off += n;
        return s;
      }
      case 5:
        return this.str(); // Decimal
      case 6:
        return this.f64();
      case 7:
        return this.i16();
      case 8:
        return this.i32();
      case 9:
        return this.i64();
      case 10:
        return this.i8();
      case 11:
        return this.f32();
      case 12:
        return this.i64(); // TimeSpan
      case 13:
        return this.i64(); // DateTime
      case 14:
        return this.u16();
      case 15:
        return this.u32();
      case 16:
        return this.u64();
      case 17:
        return null;
      case 18:
        return this.str();
      default:
        throw new Error(`Unsupported NRBF primitive type code ${code} at offset ${this.off}`);
    }
  }
}

function parseSingleNrbfStream(buf: Uint8Array, startOff: number): { root: unknown; nextOff: number } {
  const r = new NrbfReader(buf, startOff);
  const objects = new Map<number, unknown>();
  const classes = new Map<number, NrbfClassMeta>();
  let rootId: number | null = null;

  const readClassInfo = () => {
    const objectId = r.i32();
    const name = r.str();
    const memberCount = r.i32();
    if (memberCount < 0 || memberCount > 4096) {
      throw new Error(`Invalid NRBF member count ${memberCount} for class ${name}`);
    }
    const memberNames: string[] = [];
    for (let i = 0; i < memberCount; i++) memberNames.push(r.str());
    return { objectId, name, memberNames };
  };

  const readMemberTypeInfo = (count: number) => {
    const binTypes: number[] = [];
    for (let i = 0; i < count; i++) binTypes.push(r.u8());
    const addInfos: unknown[] = [];
    for (let i = 0; i < count; i++) {
      const bt = binTypes[i];
      if (bt === 0 || bt === 7) addInfos.push(r.u8());
      else if (bt === 3) addInfos.push(r.str());
      else if (bt === 4) addInfos.push({ name: r.str(), libId: r.i32() });
      else addInfos.push(null);
    }
    return { binTypes, addInfos };
  };

  const MAX_PARSE_DEPTH = 64;

  const readValueRecord = (depth = 0): unknown => {
    if (depth > MAX_PARSE_DEPTH) {
      throw new Error(`NRBF stream exceeds maximum nesting depth (${MAX_PARSE_DEPTH})`);
    }
    while (true) {
      const rec = readRecord(depth + 1);
      if (rec && typeof rec === 'object' && '$rec' in rec && (rec as { $rec?: string }).$rec === 'Library') {
        continue;
      }
      return rec;
    }
  };

  const readClassMembers = (cls: NrbfClassMeta, depth: number): Record<string, unknown> => {
    if (depth > MAX_PARSE_DEPTH) {
      throw new Error(`NRBF stream exceeds maximum nesting depth (${MAX_PARSE_DEPTH})`);
    }
    const obj: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    obj.$type = cls.name;
    objects.set(cls.objectId, obj);
    for (let i = 0; i < cls.memberNames.length; i++) {
      const bt = cls.binTypes[i];
      const val = bt === 0 ? r.prim(cls.addInfos[i] as number) : readValueRecord(depth + 1);
      const memberName = cls.memberNames[i];
      if (memberName === '__proto__' || memberName === 'constructor' || memberName === 'prototype') {
        continue;
      }
      Object.defineProperty(obj, memberName, {
        value: val,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return obj;
  };

  const readRecord = (depth = 0): unknown => {
    if (depth > MAX_PARSE_DEPTH) {
      throw new Error(`NRBF stream exceeds maximum nesting depth (${MAX_PARSE_DEPTH})`);
    }
    const rt = r.u8();
    switch (rt) {
      case 0: {
        // SerializedStreamHeader
        rootId = r.i32();
        r.i32();
        r.i32();
        r.i32();
        return { $rec: 'Header', rootId };
      }
      case 1: {
        // ClassWithId
        const objectId = r.i32();
        const metaId = r.i32();
        const meta = classes.get(metaId);
        if (!meta) throw new Error(`Missing NRBF class metadata ${metaId}`);
        return readClassMembers({ ...meta, objectId }, depth + 1);
      }
      case 2: {
        // SystemClassWithMembers
        const ci = readClassInfo();
        const cls: NrbfClassMeta = {
          ...ci,
          binTypes: ci.memberNames.map(() => 2),
          addInfos: ci.memberNames.map(() => null),
        };
        classes.set(ci.objectId, cls);
        return readClassMembers(cls, depth + 1);
      }
      case 3: {
        // ClassWithMembers
        const ci = readClassInfo();
        r.i32(); // libraryId
        const cls: NrbfClassMeta = {
          ...ci,
          binTypes: ci.memberNames.map(() => 2),
          addInfos: ci.memberNames.map(() => null),
        };
        classes.set(ci.objectId, cls);
        return readClassMembers(cls, depth + 1);
      }
      case 4: {
        // SystemClassWithMembersAndTypes
        const ci = readClassInfo();
        const mti = readMemberTypeInfo(ci.memberNames.length);
        const cls: NrbfClassMeta = { ...ci, ...mti };
        classes.set(ci.objectId, cls);
        return readClassMembers(cls, depth + 1);
      }
      case 5: {
        // ClassWithMembersAndTypes
        const ci = readClassInfo();
        const mti = readMemberTypeInfo(ci.memberNames.length);
        r.i32(); // libraryId
        const cls: NrbfClassMeta = { ...ci, ...mti };
        classes.set(ci.objectId, cls);
        return readClassMembers(cls, depth + 1);
      }
      case 6: {
        // BinaryObjectString
        const objectId = r.i32();
        const val = r.str();
        objects.set(objectId, val);
        return val;
      }
      case 7: {
        // BinaryArray
        const objectId = r.i32();
        const arrType = r.u8();
        const rank = r.i32();
        if (rank < 1 || rank > 16) throw new Error(`Invalid NRBF array rank ${rank}`);
        const lengths: number[] = [];
        for (let i = 0; i < rank; i++) lengths.push(r.i32());
        if (arrType === 3 || arrType === 4 || arrType === 5) {
          for (let i = 0; i < rank; i++) r.i32(); // lowerBounds
        }
        const bt = r.u8();
        let ai: unknown = null;
        if (bt === 0 || bt === 7) ai = r.u8();
        else if (bt === 3) ai = r.str();
        else if (bt === 4) ai = { name: r.str(), libId: r.i32() };
        let total = 1;
        for (const len of lengths) {
          if (len < 0) throw new Error(`Negative NRBF array dimension ${len}`);
          total *= len;
          if (total > MAX_ARRAY_ELEMENTS) {
            throw new Error(`NRBF array exceeds safety cap (${total} elements)`);
          }
        }
        const values: unknown[] = [];
        const box: NrbfArrayBox = { $array: true, lengths, values };
        objects.set(objectId, box);
        let i = 0;
        while (i < total) {
          if (bt === 0) {
            values.push(r.prim(ai as number));
            i++;
          } else {
            const v = readValueRecord(depth + 1);
            if (v && typeof v === 'object' && '$nullCount' in v) {
              const count = Math.min((v as { $nullCount: number }).$nullCount, total - i);
              for (let k = 0; k < count; k++) values.push(null);
              i += count;
            } else {
              values.push(v);
              i++;
            }
          }
        }
        return box;
      }
      case 8: {
        // MemberPrimitiveTyped
        const pt = r.u8();
        return r.prim(pt);
      }
      case 9: {
        // MemberReference
        return { $ref: r.i32() };
      }
      case 10:
        return null; // ObjectNull
      case 11:
        return { $end: true }; // MessageEnd
      case 12: {
        // BinaryLibrary
        const libId = r.i32();
        const libName = r.str();
        return { $rec: 'Library', libId, libName };
      }
      case 13:
        return { $nullCount: r.u8() }; // ObjectNullMultiple256
      case 14: {
        const count = r.i32();
        if (count < 0 || count > MAX_ARRAY_ELEMENTS) throw new Error(`Invalid null count ${count}`);
        return { $nullCount: count };
      }
      case 15: {
        // ArraySinglePrimitive
        const objectId = r.i32();
        const len = r.i32();
        if (len < 0 || len > MAX_ARRAY_ELEMENTS) throw new Error(`Invalid primitive array length ${len}`);
        const pt = r.u8();
        const arr: unknown[] = [];
        for (let i = 0; i < len; i++) arr.push(r.prim(pt));
        objects.set(objectId, arr);
        return arr;
      }
      case 16:
      case 17: {
        // ArraySingleObject / ArraySingleString
        const objectId = r.i32();
        const len = r.i32();
        if (len < 0 || len > MAX_ARRAY_ELEMENTS) throw new Error(`Invalid object array length ${len}`);
        const arr: unknown[] = [];
        objects.set(objectId, arr);
        let i = 0;
        while (i < len) {
          const v = readValueRecord(depth + 1);
          if (v && typeof v === 'object' && '$nullCount' in v) {
            const count = Math.min((v as { $nullCount: number }).$nullCount, len - i);
            for (let k = 0; k < count; k++) arr.push(null);
            i += count;
          } else {
            arr.push(v);
            i++;
          }
        }
        return arr;
      }
      default:
        throw new Error(`Unsupported NRBF record type ${rt} at offset ${r.off - 1}`);
    }
  };

  let firstObj: unknown = null;
  while (r.off < buf.length) {
    const rec = readRecord();
    if (rec && typeof rec === 'object' && '$end' in rec) break;
    if (firstObj === null && rec && typeof rec === 'object' && !('$rec' in rec)) {
      firstObj = rec;
    }
  }

  // Active recursion-stack cycle guard + memoization cache so shared non-cyclic MemberReference
  // DAG nodes (e.g. boxed SignalType enums, shared AxisInfo/Color objects) resolve intact on 2nd+ visits.
  const visiting = new WeakSet<object>();
  const resolvedCache = new WeakMap<object, unknown>();
  const resolve = (v: unknown, depth = 0): unknown => {
    if (depth > MAX_RESOLVE_DEPTH || !v || typeof v !== 'object') return v;
    if ('$ref' in v && typeof (v as { $ref?: unknown }).$ref === 'number') {
      const target = objects.get((v as { $ref: number }).$ref);
      return target === undefined ? null : resolve(target, depth + 1);
    }
    if (visiting.has(v)) return null;
    if (resolvedCache.has(v)) return resolvedCache.get(v);
    visiting.add(v);
    try {
      if (Array.isArray(v)) {
        const outArr = new Array<unknown>(v.length);
        for (let i = 0; i < v.length; i++) outArr[i] = resolve(v[i], depth + 1);
        resolvedCache.set(v, outArr);
        return outArr;
      }
      const out: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(v)) out[k] = resolve(val, depth + 1);
      resolvedCache.set(v, out);
      return out;
    } finally {
      visiting.delete(v);
    }
  };

  const rootTarget = rootId !== null && objects.has(rootId) ? objects.get(rootId) : firstObj;
  return { root: resolve(rootTarget), nextOff: r.off };
}

export function parseNrbfStreams(bytes: Uint8Array): unknown[] {
  const streams: unknown[] = [];
  let off = 0;
  while (off < bytes.length) {
    if (streams.length >= MAX_NRBF_STREAMS) {
      throw new Error(`CytExpert file exceeds maximum stream count (${MAX_NRBF_STREAMS})`);
    }
    if (bytes[off] !== 0x00) {
      break;
    }
    const { root, nextOff } = parseSingleNrbfStream(bytes, off);
    if (nextOff <= off) break;
    streams.push(root);
    off = nextOff;
  }
  return streams;
}

// ---------------------------------------------------------------------------
// CytExpert domain extraction helpers
// ---------------------------------------------------------------------------

type Rec = Record<string, unknown>;

function asRec(v: unknown): Rec | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Rec) : undefined;
}

function getTypeName(v: unknown): string {
  const r = asRec(v);
  return typeof r?.$type === 'string' ? r.$type : '';
}

function extractListItems(v: unknown): unknown[] {
  if (Array.isArray(v)) return v;
  const r = asRec(v);
  if (!r) return [];
  const size = typeof r._size === 'number' ? r._size : undefined;
  const items = r._items;
  let arr: unknown[] = [];
  if (Array.isArray(items)) {
    arr = items;
  } else {
    const box = asRec(items);
    if (box && Array.isArray(box.values)) arr = box.values;
  }
  return size !== undefined ? arr.slice(0, Math.max(0, size)) : arr;
}

function extractSignalName(sig: unknown): string {
  const r = asRec(sig);
  if (!r) return '';
  const direct = typeof r.m_signalName === 'string' ? r.m_signalName.trim() : '';
  if (direct) return direct;
  const ch = typeof r.m_ChannelName === 'string' ? r.m_ChannelName.trim() : '';
  if (!ch) return '';
  const sigType = asRec(r.m_ChannelSignalType)?.value__;
  const suffix = sigType === 1 ? '-A' : sigType === 2 ? '-H' : sigType === 3 ? '-W' : '';
  return suffix && !ch.endsWith(suffix) ? `${ch}${suffix}` : ch;
}

function extractColorHex(colorObj: unknown): string | undefined {
  const r = asRec(colorObj);
  if (!r) return undefined;
  const raw = typeof r.value === 'number' ? r.value >>> 0 : 0;
  if (raw === 0) return undefined;
  const rgb = raw & 0x00ffffff;
  return '#' + rgb.toString(16).padStart(6, '0');
}

function extractPoints(graphInfo: Rec): Array<[number, number]> {
  const items = extractListItems(graphInfo.m_ListPoint);
  const out: Array<[number, number]> = [];
  for (const pt of items) {
    const r = asRec(pt);
    if (!r) continue;
    const x = typeof r.x === 'number' ? r.x : Number.NaN;
    const y = typeof r.y === 'number' ? r.y : Number.NaN;
    if (Number.isFinite(x) && Number.isFinite(y)) out.push([x, y]);
  }
  return out;
}

function dedupeConsecutive(pts: Array<[number, number]>): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (const pt of pts) {
    const prev = out[out.length - 1];
    if (!prev || Math.abs(prev[0] - pt[0]) > 1e-6 || Math.abs(prev[1] - pt[1]) > 1e-6) {
      out.push(pt);
    }
  }
  if (
    out.length > 2 &&
    Math.abs(out[0][0] - out[out.length - 1][0]) <= 1e-6 &&
    Math.abs(out[0][1] - out[out.length - 1][1]) <= 1e-6
  ) {
    out.pop();
  }
  return out;
}

function quadrantRegionForPart(indexPart: number, name: string): 'Q1' | 'Q2' | 'Q3' | 'Q4' {
  const upper = name.toUpperCase();
  if (upper.endsWith('-UL') || upper.endsWith('_UL')) return 'Q1';
  if (upper.endsWith('-UR') || upper.endsWith('_UR')) return 'Q2';
  if (upper.endsWith('-LR') || upper.endsWith('_LR')) return 'Q3';
  if (upper.endsWith('-LL') || upper.endsWith('_LL')) return 'Q4';
  // CytExpert Hinged / Quadrant order: 0=UR (Q2), 1=UL (Q1), 2=LL (Q4), 3=LR (Q3)
  switch (indexPart) {
    case 0:
      return 'Q2';
    case 1:
      return 'Q1';
    case 2:
      return 'Q4';
    default:
      return 'Q3';
  }
}

function buildTransformFromAxis(axisInfo: Rec): { channel: string; spec: TransformSpec } | null {
  const sig = asRec(axisInfo.m_AxisID);
  const channel = extractSignalName(sig);
  if (!channel || /^count$/i.test(channel)) return null;
  const isLog = Boolean(axisInfo.m_IsLog);
  const minVal = typeof axisInfo.m_Min === 'number' && Number.isFinite(axisInfo.m_Min) ? axisInfo.m_Min : 0;
  const maxVal = typeof axisInfo.m_Max === 'number' && Number.isFinite(axisInfo.m_Max) ? axisInfo.m_Max : 0;
  const devMax =
    typeof sig?.m_RangeDeviceMax === 'number' && Number.isFinite(sig.m_RangeDeviceMax) && sig.m_RangeDeviceMax > 0
      ? sig.m_RangeDeviceMax
      : 16_777_215;

  if (isLog) {
    const top = Math.max(maxVal, devMax, 262_144);
    const decades = top > 1_000_000 ? 6.5 : 4.5;
    let W = 0.5;
    // Respect negative axis minimum m_Min by solving Logicle W such that inverse(0) ≈ m_Min
    if (minVal < 0) {
      const maxW = decades / 2 - 1e-4;
      let lo = 0.05;
      let hi = maxW;
      try {
        const invHi = new LogicleScale({ T: top, W: hi, M: decades, A: 0 }).inverse(0);
        if (minVal <= invHi) {
          W = hi;
        } else {
          const invLo = new LogicleScale({ T: top, W: lo, M: decades, A: 0 }).inverse(0);
          if (minVal >= invLo) {
            W = lo;
          } else {
            for (let iter = 0; iter < 32; iter++) {
              const mid = 0.5 * (lo + hi);
              const midInv = new LogicleScale({ T: top, W: mid, M: decades, A: 0 }).inverse(0);
              if (midInv > minVal) {
                lo = mid;
              } else {
                hi = mid;
              }
            }
            W = 0.5 * (lo + hi);
          }
        }
      } catch {
        W = 0.5;
      }
    }
    return {
      channel,
      spec: {
        type: 'logicle',
        T: top,
        W,
        M: decades,
        A: 0,
      },
    };
  }
  const hi = maxVal > minVal ? maxVal : devMax;
  return {
    channel,
    spec: {
      type: 'linear',
      min: minVal,
      max: hi > minVal ? hi : minVal + 1,
    },
  };
}

/**
 * Extend a CytExpert hinged-quadrant arm ray linearly along its terminal slope until it hits
 * the outer bounding box, returning the hit point and the perimeter side (0=right, 1=top, 2=left, 3=bottom).
 */
function intersectArmRayWithBounds(
  arm: Array<[number, number]>,
  bounds: { minX: number; maxX: number; minY: number; maxY: number },
): { pt: [number, number]; side: 0 | 1 | 2 | 3 } {
  const end = arm[arm.length - 1];
  let prev = arm.length >= 2 ? arm[arm.length - 2] : arm[0];
  let dx = end[0] - prev[0];
  let dy = end[1] - prev[1];
  if (Math.hypot(dx, dy) <= 1e-12 && arm.length >= 2) {
    prev = arm[0];
    dx = end[0] - prev[0];
    dy = end[1] - prev[1];
  }
  let bestT = Infinity;
  let bestPt: [number, number] = [end[0], end[1]];
  let bestSide: 0 | 1 | 2 | 3 = 0;

  const tryEdge = (t: number, x: number, y: number, side: 0 | 1 | 2 | 3): void => {
    if (!(t >= 0) || !Number.isFinite(t) || t >= bestT) return;
    if (
      x >= bounds.minX - 1e-6 &&
      x <= bounds.maxX + 1e-6 &&
      y >= bounds.minY - 1e-6 &&
      y <= bounds.maxY + 1e-6
    ) {
      bestT = t;
      bestPt = [
        Math.max(bounds.minX, Math.min(bounds.maxX, x)),
        Math.max(bounds.minY, Math.min(bounds.maxY, y)),
      ];
      bestSide = side;
    }
  };

  if (dx > 1e-12) {
    const t = (bounds.maxX - end[0]) / dx;
    tryEdge(t, bounds.maxX, end[1] + t * dy, 0);
  } else if (dx < -1e-12) {
    const t = (bounds.minX - end[0]) / dx;
    tryEdge(t, bounds.minX, end[1] + t * dy, 2);
  }
  if (dy > 1e-12) {
    const t = (bounds.maxY - end[1]) / dy;
    tryEdge(t, end[0] + t * dx, bounds.maxY, 1);
  } else if (dy < -1e-12) {
    const t = (bounds.minY - end[1]) / dy;
    tryEdge(t, end[0] + t * dx, bounds.minY, 3);
  }

  return { pt: bestPt, side: bestSide };
}

function buildHingedQuadrantPolygon(
  _region: 'Q1' | 'Q2' | 'Q3' | 'Q4',
  armA: Array<[number, number]>,
  armB: Array<[number, number]>,
  bounds: { minX: number; maxX: number; minY: number; maxY: number },
): Array<[number, number]> {
  // armA and armB both start at the quadrant center p0 and proceed outward along the two boundary arms
  // in CCW order (Q2: right->top, Q1: top->left, Q4: left->bottom, Q3: bottom->right).
  // Extend each arm linearly along its true slope to the bounding box, then walk CCW along the box perimeter.
  const hitA = intersectArmRayWithBounds(armA, bounds);
  const hitB = intersectArmRayWithBounds(armB, bounds);

  // CCW box corners encountered when leaving side s:
  // side 0 (right, going up) -> corner (maxX, maxY) -> side 1 (top, going left) -> (minX, maxY)
  // -> side 2 (left, going down) -> (minX, minY) -> side 3 (bottom, going right) -> (maxX, minY)
  const ccwCornerAfterSide: ReadonlyArray<[number, number]> = [
    [bounds.maxX, bounds.maxY],
    [bounds.minX, bounds.maxY],
    [bounds.minX, bounds.minY],
    [bounds.maxX, bounds.minY],
  ];

  const perimeterPosOnSide = (pt: [number, number], side: 0 | 1 | 2 | 3): number => {
    switch (side) {
      case 0:
        return pt[1]; // moving +y
      case 1:
        return -pt[0]; // moving -x
      case 2:
        return -pt[1]; // moving -y
      case 3:
        return pt[0]; // moving +x
    }
  };

  const corners: Array<[number, number]> = [hitA.pt];
  let curSide: 0 | 1 | 2 | 3 = hitA.side;
  const sameSideWrapped =
    hitA.side === hitB.side &&
    perimeterPosOnSide(hitB.pt, hitB.side) < perimeterPosOnSide(hitA.pt, hitA.side);
  let steps = 0;
  while ((curSide !== hitB.side || (sameSideWrapped && steps === 0)) && steps < 4) {
    corners.push(ccwCornerAfterSide[curSide]);
    curSide = ((curSide + 1) % 4) as 0 | 1 | 2 | 3;
    steps++;
  }
  corners.push(hitB.pt);

  const revB = [...armB].reverse().slice(0, Math.max(0, armB.length - 1));
  return dedupeConsecutive([...armA, ...corners, ...revB]);
}

function makeGateId(uid: string | undefined, fallbackIdx: number): string {
  const clean = (uid ?? '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
  return clean ? `xit_${clean}` : `xit_g${fallbackIdx}`;
}

/**
 * Parse a Beckman Coulter CytExpert `.xit` / `.xitm` / `.xitc` file into FlowCyto gates,
 * samples, spillover matrices, axis transforms, and cytometer metadata.
 */
export function parseXit(bytes: Uint8Array, fileName = 'experiment.xit'): ParsedXitWorkspace {
  if (!isXitBytes(bytes)) {
    throw new Error(
      `"${fileName}" is not a recognized unencrypted Beckman Coulter CytExpert .xit file (expected .NET NRBF stream header). If 21 CFR Part 11 Electronic Records Management encryption is enabled in CytExpert, export standard .fcs files from CytExpert first.`,
    );
  }

  const streams = parseNrbfStreams(bytes);
  const warnings: string[] = [];

  let fileMode: ParsedXitWorkspace['fileMode'] = 'unknown';
  let cytometer: XitCytometerInfo | undefined;
  const samples: XitTubeSummary[] = [];
  const spilloverMatrices: ParsedXitWorkspace['spilloverMatrices'] = [];
  const transforms: Record<string, TransformSpec> = {};
  const graphBlocks: Array<{ graphInfo: Rec; gateInfos: Rec[] }> = [];

  // Pass 1: extract cytometer, tubes, compensation, plot transforms, and (GraphInfo + GateInfo[]) groups
  for (let i = 0; i < streams.length; i++) {
    const s = streams[i];
    const typeName = getTypeName(s);
    const rec = asRec(s);
    if (!rec) continue;

    if (typeName.includes('CytExpertFileMode')) {
      const v = rec.value__;
      fileMode = v === 1 ? 'experiment' : v === 2 ? 'template' : v === 3 ? 'compensation' : 'experiment';
    } else if (typeName === 'CTG_Cytometer_RDC.CytometerInfo' && !cytometer) {
      const sigList = extractListItems(rec.m_ListSignal)
        .map((item) => extractSignalName(item))
        .filter((n) => n.length > 0 && !/^count$/i.test(n));
      cytometer = {
        model:
          (typeof rec.m_CytometerTypeName === 'string' ? rec.m_CytometerTypeName.trim() : '') ||
          'CytoFLEX',
        manufacturer:
          (typeof rec.m_Manufacturer === 'string' ? rec.m_Manufacturer.trim() : '') ||
          'Beckman Coulter',
        serialNumber: typeof rec.m_SerialNO === 'string' ? rec.m_SerialNO.trim() : '',
        channels: [...new Set(sigList)],
      };
    } else if (typeName.includes('List`1[[CTG_Tube_RDC.TubeSummaryInfo')) {
      for (const entry of extractListItems(rec)) {
        const t = asRec(entry);
        if (!t) continue;
        const name = typeof t.m_Name === 'string' ? t.m_Name.trim() : '';
        const fcsName = typeof t.m_FileName === 'string' ? t.m_FileName.trim() : '';
        if (!name && !fcsName) continue;
        samples.push({
          uid: typeof t.m_UID === 'string' ? t.m_UID : `tube_${samples.length + 1}`,
          name: name || fcsName.replace(/\.fcs$/i, ''),
          fileName: fcsName || `${name}.fcs`,
          sampleNo: typeof t.m_SampleNO === 'string' ? t.m_SampleNO.trim() : '',
          eventCount: typeof t.m_EventCount === 'number' ? t.m_EventCount : 0,
          acquiredAt: typeof t.m_DateTime === 'string' ? t.m_DateTime.trim() : undefined,
          tubeType: typeof asRec(t.m_tubeType)?.value__ === 'number' ? (asRec(t.m_tubeType)!.value__ as number) : 0,
        });
      }
    } else if (typeName === 'CTG_Tube_RDC.CompensationInfo') {
      const chNames = Array.isArray(rec.m_ArrayChannelName)
        ? (rec.m_ArrayChannelName as unknown[])
            .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
            .map((ch) => {
              const cleaned = ch.trim().replace(/\s+/g, ' ');
              if (/(?:-A|-H|-W)$/i.test(cleaned)) {
                return cleaned.replace(/(-[ahw])$/i, (m) => m.toUpperCase());
              }
              return `${cleaned}-A`;
            })
        : [];
      const matBox = asRec(rec.m_CompensationMatrix);
      const lengths = Array.isArray(matBox?.lengths) ? (matBox.lengths as number[]) : [];
      const vals = Array.isArray(matBox?.values) ? (matBox.values as number[]) : [];
      const n = chNames.length;
      if (n >= 2 && lengths[0] === n && lengths[1] === n && vals.length === n * n) {
        let hasOffDiag = false;
        let maxOffDiag = 0;
        const matrix: number[][] = [];
        for (let r = 0; r < n; r++) {
          const row: number[] = [];
          for (let c = 0; c < n; c++) {
            const v = Number(vals[r * n + c]);
            const clean = Number.isFinite(v) ? v : r === c ? 1 : 0;
            row.push(clean);
            if (r !== c && Math.abs(clean) > 1e-6) {
              hasOffDiag = true;
              maxOffDiag = Math.max(maxOffDiag, Math.abs(clean));
            }
          }
          matrix.push(row);
        }
        // CytExpert stores spillover matrices either as percentages (diagonal ~100) or fractions (diagonal ~1).
        // Valid fraction spillover matrices can legitimately have off-diagonal entries > 1.5 (e.g. bright violet/tandem
        // channels), so ONLY scale by 1/100 when the diagonal itself is in percentage units (diagAvg > 50).
        if (hasOffDiag) {
          const diagAvg = matrix.reduce((acc, row, idx) => acc + row[idx], 0) / n;
          if (diagAvg > 50) {
            for (let r = 0; r < n; r++) {
              for (let c = 0; c < n; c++) {
                matrix[r][c] = r === c ? 1 : matrix[r][c] / 100;
              }
            }
          }
          const sigKey = JSON.stringify({ channels: chNames, matrix });
          if (
            !spilloverMatrices.some(
              (m) =>
                JSON.stringify({ channels: m.spillover.channels, matrix: m.spillover.matrix }) === sigKey,
            )
          ) {
            spilloverMatrices.push({
              id: `xit_comp_${spilloverMatrices.length + 1}`,
              name: `CytExpert Compensation ${spilloverMatrices.length + 1}`,
              spillover: { channels: chNames, matrix },
            });
          }
        }
      }
    } else if (typeName.includes('List`1[[CTG_Plot_RDC.PlotInfo')) {
      for (const entry of extractListItems(rec)) {
        const plot = asRec(entry);
        if (!plot) continue;
        for (const axisKey of ['m_CoordinateAxisX', 'm_CoordinateAxisY']) {
          const axis = asRec(plot[axisKey]);
          if (!axis) continue;
          const parsedAxis = buildTransformFromAxis(axis);
          if (!parsedAxis) continue;
          // Store under both full signalName ("GFP B525-FITC-A") and bare detector name ("B525-FITC-A")
          if (!transforms[parsedAxis.channel]) {
            transforms[parsedAxis.channel] = parsedAxis.spec;
          }
          const sigObj = asRec(axis.m_AxisID);
          const chBase = typeof sigObj?.m_ChannelName === 'string' ? sigObj.m_ChannelName.trim() : '';
          const sigType = asRec(sigObj?.m_ChannelSignalType)?.value__;
          const suffix = sigType === 1 ? '-A' : sigType === 2 ? '-H' : sigType === 3 ? '-W' : '';
          if (chBase && suffix && !/^count$/i.test(chBase)) {
            const detName = chBase.endsWith(suffix) ? chBase : `${chBase}${suffix}`;
            if (!transforms[detName]) transforms[detName] = parsedAxis.spec;
          }
        }
      }
    } else if (typeName === 'CMN_Graph_2D.GraphInfo') {
      // Immediately followed by an Int32 part count and N consecutive `CTG_Gate_RDC.GateInfo` streams
      const gateInfos: Rec[] = [];
      let j = i + 1;
      if (j < streams.length && getTypeName(streams[j]) === 'System.Int32') {
        j++;
      }
      while (j < streams.length && getTypeName(streams[j]) === 'CTG_Gate_RDC.GateInfo') {
        const gi = asRec(streams[j]);
        if (gi) gateInfos.push(gi);
        j++;
      }
      if (gateInfos.length > 0) {
        graphBlocks.push({ graphInfo: rec, gateInfos });
        i = j - 1;
      }
    }
  }

  // Pass 2: build UID -> Gate ID lookup so parent references resolve cleanly
  const uidToId = new Map<string, string>();
  let seq = 1;
  for (const block of graphBlocks) {
    for (const gi of block.gateInfos) {
      const uid = typeof gi.m_UID === 'string' ? gi.m_UID.trim() : '';
      const id = makeGateId(uid, seq++);
      if (uid) uidToId.set(uid, id);
    }
  }

  // Pass 3: convert every CytExpert GraphInfo + GateInfo[] block into canonical FlowCyto GateNodes
  const gates: GateNode[] = [];
  const usedIds = new Set<string>();

  for (const { graphInfo, gateInfos } of graphBlocks) {
    const graphType =
      typeof asRec(graphInfo.m_Type)?.value__ === 'number'
        ? (asRec(graphInfo.m_Type)!.value__ as number)
        : -1;
    const interp =
      typeof graphInfo.m_PointCountInterpolation === 'number'
        ? Math.max(0, Math.trunc(graphInfo.m_PointCountInterpolation))
        : 0;
    const pts = extractPoints(graphInfo);
    const graphColor = extractColorHex(graphInfo.m_graphColor);

    const resolveParent = (gi: Rec): string | null => {
      const pUid = typeof gi.m_ParentGateUID === 'string' ? gi.m_ParentGateUID.trim() : '';
      return pUid && uidToId.has(pUid) ? uidToId.get(pUid)! : null;
    };

    const allocId = (gi: Rec): string => {
      const uid = typeof gi.m_UID === 'string' ? gi.m_UID.trim() : '';
      let id = (uid && uidToId.get(uid)) || makeGateId(uid, gates.length + 1);
      while (usedIds.has(id)) id = `${id}_${gates.length + 1}`;
      usedIds.add(id);
      return id;
    };

    // Case A: 4-part Quadrant or Hinged Quadrant (GraphType = 15 or any 4-part gate)
    if (gateInfos.length === 4 && pts.length >= 1) {
      const firstGi = gateInfos[0];
      const xChannel = extractSignalName(firstGi.m_SignalX);
      const yChannel = extractSignalName(firstGi.m_SignalY);
      if (!xChannel || !yChannel) {
        warnings.push(`Skipped CytExpert quadrant "${String(firstGi.m_Name ?? '')}" with missing axis channels.`);
        continue;
      }
      const xTransform = transforms[xChannel];
      const yTransform = transforms[yChannel];
      const center = pts[0];

      // Check whether GraphType=15 has valid arm polylines at pts[15..18] and whether any arm is slanted/hinged
      let hingedArms:
        | {
            left: Array<[number, number]>;
            right: Array<[number, number]>;
            top: Array<[number, number]>;
            bottom: Array<[number, number]>;
          }
        | null = null;
      let isSlanted = false;

      if (graphType === 15 && pts.length >= 19) {
        const armSlice = (metaIdx: number): Array<[number, number]> | null => {
          const start = Math.round(pts[metaIdx][0]);
          const count = Math.round(pts[metaIdx][1]);
          if (start >= 19 && count >= 2 && start + count <= pts.length) {
            return pts.slice(start, start + count);
          }
          return null;
        };
        const left = armSlice(15);
        const right = armSlice(16);
        const top = armSlice(17);
        const bottom = armSlice(18);
        if (left && right && top && bottom) {
          hingedArms = { left, right, top, bottom };
          const yScale = Math.max(Math.abs(center[1]), Math.abs(top[top.length - 1][1] - bottom[bottom.length - 1][1]), 1);
          const xScale = Math.max(Math.abs(center[0]), Math.abs(right[right.length - 1][0] - left[left.length - 1][0]), 1);
          const horizTilt =
            Math.max(
              Math.abs(left[left.length - 1][1] - center[1]),
              Math.abs(right[right.length - 1][1] - center[1]),
            ) / yScale;
          const vertTilt =
            Math.max(
              Math.abs(top[top.length - 1][0] - center[0]),
              Math.abs(bottom[bottom.length - 1][0] - center[0]),
            ) / xScale;
          isSlanted = horizTilt > 0.01 || vertTilt > 0.01;
        }
      }

      if (hingedArms && isSlanted) {
        const useDisplayHinged = Boolean(xTransform && yTransform);
        const project = (pt: [number, number]): [number, number] =>
          useDisplayHinged && xTransform && yTransform
            ? [forwardTransformValue(pt[0], xTransform), forwardTransformValue(pt[1], yTransform)]
            : pt;
        const armLine = (arm: Array<[number, number]>): Array<[number, number]> =>
          useDisplayHinged ? arm.map(project) : arm;
        const pLeft = armLine(hingedArms.left);
        const pRight = armLine(hingedArms.right);
        const pTop = armLine(hingedArms.top);
        const pBottom = armLine(hingedArms.bottom);

        const devX = (asRec(firstGi.m_SignalX)?.m_RangeDeviceMax as number) || 16_777_215;
        const devY = (asRec(firstGi.m_SignalY)?.m_RangeDeviceMax as number) || 16_777_215;
        const allPts = [...pLeft, ...pRight, ...pTop, ...pBottom];
        const bounds = useDisplayHinged
          ? {
              minX: Math.min(-2.0, ...allPts.map((p) => p[0])) - 0.5,
              maxX: Math.max(3.0, ...allPts.map((p) => p[0])) + 0.5,
              minY: Math.min(-2.0, ...allPts.map((p) => p[1])) - 0.5,
              maxY: Math.max(3.0, ...allPts.map((p) => p[1])) + 0.5,
            }
          : {
              minX: Math.min(-10_000_000, ...allPts.map((p) => p[0])) - 100_000,
              maxX: Math.max(devX * 2.0, ...allPts.map((p) => p[0])) + 100_000,
              minY: Math.min(-10_000_000, ...allPts.map((p) => p[1])) - 100_000,
              maxY: Math.max(devY * 2.0, ...allPts.map((p) => p[1])) + 100_000,
            };
        for (let pIdx = 0; pIdx < gateInfos.length; pIdx++) {
          const gi = gateInfos[pIdx];
          const name = typeof gi.m_Name === 'string' && gi.m_Name.trim() ? gi.m_Name.trim() : `H${gates.length + 1}`;
          const partNum = typeof gi.m_IndexPart === 'number' ? gi.m_IndexPart : pIdx;
          const region = quadrantRegionForPart(partNum, name);
          const vertices =
            region === 'Q2'
              ? buildHingedQuadrantPolygon('Q2', pRight, pTop, bounds)
              : region === 'Q1'
                ? buildHingedQuadrantPolygon('Q1', pTop, pLeft, bounds)
                : region === 'Q4'
                  ? buildHingedQuadrantPolygon('Q4', pLeft, pBottom, bounds)
                  : buildHingedQuadrantPolygon('Q3', pBottom, pRight, bounds);
          if (vertices.length < 3) continue;
          const node: PolygonGateNode = {
            id: allocId(gi),
            name,
            parentId: resolveParent(gi),
            type: 'polygon',
            xChannel,
            yChannel,
            vertices,
            coordinateSpace: useDisplayHinged ? 'display' : 'raw',
            ...(xTransform ? { xTransform } : {}),
            ...(yTransform ? { yTransform } : {}),
            color: extractColorHex(gi.m_Color) ?? graphColor,
            metadata: {
              proposedBy: 'xit',
              rationale: `Imported CytExpert hinged quadrant (${region}) preserving exact slanted arm geometry`,
            },
          };
          gates.push(node);
        }
      } else {
        for (let pIdx = 0; pIdx < gateInfos.length; pIdx++) {
          const gi = gateInfos[pIdx];
          const name = typeof gi.m_Name === 'string' && gi.m_Name.trim() ? gi.m_Name.trim() : `Q${pIdx + 1}`;
          const partNum = typeof gi.m_IndexPart === 'number' ? gi.m_IndexPart : pIdx;
          const region = quadrantRegionForPart(partNum, name);
          const node: QuadrantGateNode = {
            id: allocId(gi),
            name,
            parentId: resolveParent(gi),
            type: 'quadrant',
            xChannel,
            yChannel,
            cx: center[0],
            cy: center[1],
            region,
            coordinateSpace: 'raw',
            ...(xTransform ? { xTransform } : {}),
            ...(yTransform ? { yTransform } : {}),
            color: extractColorHex(gi.m_Color) ?? graphColor,
            metadata: { proposedBy: 'xit' },
          };
          gates.push(node);
        }
      }
      continue;
    }

    // Case B: Single-region gates (Polygon, Rectangle, Ellipse, 1D Histogram Range)
    for (const gi of gateInfos) {
      const name = typeof gi.m_Name === 'string' && gi.m_Name.trim() ? gi.m_Name.trim() : `Gate ${gates.length + 1}`;
      const xChannel = extractSignalName(gi.m_SignalX);
      const yChannel = extractSignalName(gi.m_SignalY);
      if (!xChannel) {
        warnings.push(`Skipped CytExpert gate "${name}" with missing X channel.`);
        continue;
      }
      const xTransform = transforms[xChannel];
      const yTransform = yChannel ? transforms[yChannel] : undefined;
      const color = extractColorHex(gi.m_Color) ?? graphColor;
      const parentId = resolveParent(gi);

      // 1D Histogram / Range gate (CytExpert GraphType=4 sets synthetic Y signal "Count")
      if (!yChannel || yChannel === xChannel || /^count$/i.test(yChannel) || graphType === 4) {
        if (pts.length < 2) {
          warnings.push(`Skipped 1D CytExpert gate "${name}" with insufficient coordinates.`);
          continue;
        }
        // First 2 points are the 1D range endpoints [xMin, y] and [xMax, y]; ignore trailing anchor/label points
        const xs = pts.slice(0, 2).map((p) => p[0]);
        const min = Math.min(...xs);
        const max = Math.max(...xs);
        if (!(max > min)) continue;
        const node: RangeGateNode = {
          id: allocId(gi),
          name,
          parentId,
          type: 'range',
          xChannel,
          min,
          max,
          coordinateSpace: 'raw',
          ...(xTransform ? { xTransform } : {}),
          color,
          metadata: { proposedBy: 'xit' },
        };
        gates.push(node);
        continue;
      }

      // Rectangle gate (GraphType === 1, or 4 axis-aligned corners with no interpolation)
      const isAxisAlignedRect =
        pts.length === 4 &&
        interp === 0 &&
        new Set(pts.map((p) => Math.round(p[0] * 100))).size === 2 &&
        new Set(pts.map((p) => Math.round(p[1] * 100))).size === 2;
      if ((graphType === 1 || isAxisAlignedRect) && pts.length >= 2) {
        const xs = pts.slice(0, 4).map((p) => p[0]);
        const ys = pts.slice(0, 4).map((p) => p[1]);
        const xMin = Math.min(...xs);
        const xMax = Math.max(...xs);
        const yMin = Math.min(...ys);
        const yMax = Math.max(...ys);
        if (xMax > xMin && yMax > yMin) {
          const node: RectangleGateNode = {
            id: allocId(gi),
            name,
            parentId,
            type: 'rectangle',
            xChannel,
            yChannel,
            xMin,
            xMax,
            yMin,
            yMax,
            coordinateSpace: 'raw',
            ...(xTransform ? { xTransform } : {}),
            ...(yTransform ? { yTransform } : {}),
            color,
            metadata: { proposedBy: 'xit' },
          };
          gates.push(node);
          continue;
        }
      }

      // Ellipse gate (GraphType === 3 with 2-point bounding box)
      if (graphType === 3 && pts.length === 2) {
        const usesNonLinearEllipseAxis =
          (xTransform && xTransform.type !== 'linear') ||
          (yTransform && yTransform.type !== 'linear');
        if (usesNonLinearEllipseAxis && xTransform && yTransform) {
          const dx0 = forwardTransformValue(pts[0][0], xTransform);
          const dy0 = forwardTransformValue(pts[0][1], yTransform);
          const dx1 = forwardTransformValue(pts[1][0], xTransform);
          const dy1 = forwardTransformValue(pts[1][1], yTransform);
          const cx = 0.5 * (dx0 + dx1);
          const cy = 0.5 * (dy0 + dy1);
          const rx = 0.5 * Math.abs(dx1 - dx0);
          const ry = 0.5 * Math.abs(dy1 - dy0);
          if (Number.isFinite(cx) && Number.isFinite(cy) && rx > 0 && ry > 0) {
            const node: EllipseGateNode = {
              id: allocId(gi),
              name,
              parentId,
              type: 'ellipse',
              xChannel,
              yChannel,
              cx,
              cy,
              rx,
              ry,
              angleRad: 0,
              coordinateSpace: 'display',
              xTransform,
              yTransform,
              color,
              metadata: { proposedBy: 'xit' },
            };
            gates.push(node);
            continue;
          }
        }
        const cx = (pts[0][0] + pts[1][0]) / 2;
        const cy = (pts[0][1] + pts[1][1]) / 2;
        const rx = Math.abs(pts[1][0] - pts[0][0]) / 2;
        const ry = Math.abs(pts[1][1] - pts[0][1]) / 2;
        if (rx > 0 && ry > 0) {
          const node: EllipseGateNode = {
            id: allocId(gi),
            name,
            parentId,
            type: 'ellipse',
            xChannel,
            yChannel,
            cx,
            cy,
            rx,
            ry,
            angleRad: 0,
            coordinateSpace: 'raw',
            ...(xTransform ? { xTransform } : {}),
            ...(yTransform ? { yTransform } : {}),
            color,
            metadata: { proposedBy: 'xit' },
          };
          gates.push(node);
          continue;
        }
      }

      // Polygon / Auto-Polygon (GraphType === 2, 26, or interpolated closed contour)
      const rawVertexCount =
        interp > 0 && pts.length - interp >= 3 ? pts.length - interp : pts.length;
      const rawVertices = dedupeConsecutive(pts.slice(0, rawVertexCount));
      if (rawVertices.length < 3) {
        warnings.push(`Skipped CytExpert gate "${name}" (GraphType=${graphType}, ${pts.length} points).`);
        continue;
      }

      const usesNonLinearAxis =
        (xTransform && xTransform.type !== 'linear') ||
        (yTransform && yTransform.type !== 'linear');

      if (usesNonLinearAxis && xTransform && yTransform) {
        // CytExpert polygon edges on log/biexponential axes are straight lines in display space;
        // project the clean corner vertices into display space so edges stay exact and editable.
        const displayVertices: Array<[number, number]> = rawVertices.map(([vx, vy]) => [
          forwardTransformValue(vx, xTransform),
          forwardTransformValue(vy, yTransform),
        ]);
        const node: PolygonGateNode = {
          id: allocId(gi),
          name,
          parentId,
          type: 'polygon',
          xChannel,
          yChannel,
          vertices: displayVertices,
          coordinateSpace: 'display',
          xTransform,
          yTransform,
          color,
          metadata: { proposedBy: 'xit' },
        };
        gates.push(node);
      } else {
        const node: PolygonGateNode = {
          id: allocId(gi),
          name,
          parentId,
          type: 'polygon',
          xChannel,
          yChannel,
          vertices: rawVertices,
          coordinateSpace: 'raw',
          ...(xTransform ? { xTransform } : {}),
          ...(yTransform ? { yTransform } : {}),
          color,
          metadata: { proposedBy: 'xit' },
        };
        gates.push(node);
      }
    }
  }

  return {
    fileMode,
    cytometer,
    samples,
    gates,
    spilloverMatrices,
    transforms,
    warnings,
  };
}
