/**
 * Pure TypeScript Archival Cytometry Standard (.acs) reader & writer.
 * Implements a zero-dependency ZIP archive (Store method 0 + RFC 1951 Deflate method 8 inflate + CRC32)
 * containing the ISAC `TOC.xml` manifest alongside `.fcs`, `.wsp`, Gating-ML, and `.flowcyto.json` files.
 */

import { findChildren, findDescendants, getAttr, parseXml } from './xml.js';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8');

export const MAX_ZIP_ENTRY_BYTES = 256 * 1024 * 1024; // 256 MiB per entry
export const MAX_ZIP_TOTAL_BYTES = 512 * 1024 * 1024; // 512 MiB total uncompressed
const MAX_INITIAL_INFLATE_ALLOC = 1024 * 1024; // Never pre-allocate > 1 MiB from untrusted headers

const LEN_BASE = new Uint16Array([
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131,
  163, 195, 227, 258,
]);
const LEN_EXTRA = new Uint8Array([
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
]);
const DIST_BASE = new Uint16Array([
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049,
  3073, 4097, 6145, 8193, 12289, 16385, 24577,
]);
const DIST_EXTRA = new Uint8Array([
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
]);
const CODE_LEN_ORDER = new Uint8Array([
  16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15,
]);

interface HuffmanTable {
  table: Int32Array;
  bits: number;
  mask: number;
}

function reverseBits(code: number, len: number): number {
  let rev = 0;
  for (let i = 0; i < len; i++) {
    rev = (rev << 1) | (code & 1);
    code >>>= 1;
  }
  return rev;
}

function buildHuffmanTable(lengths: Uint8Array, count: number): HuffmanTable {
  let maxBits = 0;
  const blCount = new Uint16Array(16);
  for (let i = 0; i < count; i++) {
    const l = lengths[i];
    if (l > 0) {
      blCount[l]++;
      if (l > maxBits) maxBits = l;
    }
  }
  if (maxBits === 0) {
    return { table: new Int32Array(1), bits: 0, mask: 0 };
  }

  // Enforce Kraft inequality to reject oversubscribed Huffman trees
  let left = 1;
  for (let bits = 1; bits <= maxBits; bits++) {
    left = (left << 1) - blCount[bits];
    if (left < 0) {
      throw new Error('Invalid DEFLATE Huffman code: oversubscribed tree');
    }
  }

  const nextCode = new Uint16Array(16);
  let code = 0;
  for (let bits = 1; bits <= maxBits; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }

  const tableSize = 1 << maxBits;
  const table = new Int32Array(tableSize);
  for (let sym = 0; sym < count; sym++) {
    const len = lengths[sym];
    if (len === 0) continue;
    const c = nextCode[len]++;
    const rev = reverseBits(c, len);
    const step = 1 << len;
    const entry = (sym << 5) | len;
    for (let idx = rev; idx < tableSize; idx += step) {
      table[idx] = entry;
    }
  }

  return { table, bits: maxBits, mask: tableSize - 1 };
}

const FIXED_LIT_TABLE: HuffmanTable = (() => {
  const lens = new Uint8Array(288);
  lens.fill(8, 0, 144);
  lens.fill(9, 144, 256);
  lens.fill(7, 256, 280);
  lens.fill(8, 280, 288);
  return buildHuffmanTable(lens, 288);
})();

const FIXED_DIST_TABLE: HuffmanTable = (() => {
  const lens = new Uint8Array(32);
  lens.fill(5);
  return buildHuffmanTable(lens, 32);
})();

/**
 * Pure-TypeScript RFC 1951 raw DEFLATE decompressor (supports stored, fixed Huffman,
 * and dynamic Huffman blocks with zero Node-only dependencies for browser/worker parity).
 */
export function inflateRaw(
  src: Uint8Array,
  expectedSize = 0,
  maxOutputBytes = MAX_ZIP_ENTRY_BYTES,
): Uint8Array {
  const srcLen = src.length;
  let inPos = 0;
  let bitBuf = 0;
  let bitCnt = 0;

  // Never blindly pre-allocate from untrusted expectedSize; start proportional to srcLen and cap at 1 MiB
  const cap = Math.max(0, Math.floor(maxOutputBytes));
  const hint = expectedSize > 0 ? Math.min(expectedSize, Math.max(256, srcLen * 8)) : srcLen * 2;
  const initSize = Math.min(cap, Math.max(Math.min(256, cap), Math.min(hint, MAX_INITIAL_INFLATE_ALLOC)));
  let out = new Uint8Array(initSize);
  let outPos = 0;

  const ensureOut = (extra: number) => {
    const needed = outPos + extra;
    if (needed > cap) {
      throw new Error(
        `DEFLATE output exceeds maximum allowed size (${cap} bytes)`,
      );
    }
    if (needed <= out.length) return;
    let newLen = Math.max(256, out.length * 2);
    while (newLen < needed) newLen *= 2;
    if (newLen > cap) newLen = cap;
    const next = new Uint8Array(newLen);
    next.set(out.subarray(0, outPos));
    out = next;
  };

  const readBits = (n: number): number => {
    while (bitCnt < n) {
      if (inPos >= srcLen) throw new Error('Unexpected end of DEFLATE stream');
      bitBuf |= src[inPos++] << bitCnt;
      bitCnt += 8;
    }
    const val = bitBuf & ((1 << n) - 1);
    bitBuf >>>= n;
    bitCnt -= n;
    return val;
  };

  const alignByte = () => {
    const drop = bitCnt & 7;
    if (drop > 0) {
      bitBuf >>>= drop;
      bitCnt -= drop;
    }
    while (bitCnt >= 8) {
      inPos--;
      bitCnt -= 8;
    }
    bitBuf = 0;
    bitCnt = 0;
  };

  const decodeSym = (ht: HuffmanTable): number => {
    while (bitCnt < ht.bits && inPos < srcLen) {
      bitBuf |= src[inPos++] << bitCnt;
      bitCnt += 8;
    }
    const entry = ht.table[bitBuf & ht.mask];
    const len = entry & 0x1f;
    if (len === 0 || len > bitCnt) {
      throw new Error('Invalid or truncated DEFLATE Huffman code');
    }
    bitBuf >>>= len;
    bitCnt -= len;
    return entry >>> 5;
  };

  let isFinal = 0;
  while (isFinal === 0) {
    isFinal = readBits(1);
    const btype = readBits(2);

    if (btype === 0) {
      // Uncompressed stored block
      alignByte();
      if (inPos + 4 > srcLen) throw new Error('Truncated DEFLATE stored block header');
      const len = src[inPos] | (src[inPos + 1] << 8);
      const nlen = src[inPos + 2] | (src[inPos + 3] << 8);
      inPos += 4;
      if ((len ^ nlen) !== 0xffff) {
        throw new Error('Corrupt DEFLATE stored block length complement');
      }
      if (inPos + len > srcLen) {
        throw new Error('Truncated DEFLATE stored block payload');
      }
      ensureOut(len);
      out.set(src.subarray(inPos, inPos + len), outPos);
      inPos += len;
      outPos += len;
    } else if (btype === 1 || btype === 2) {
      let litTable = FIXED_LIT_TABLE;
      let distTable = FIXED_DIST_TABLE;

      if (btype === 2) {
        const hlit = readBits(5) + 257;
        const hdist = readBits(5) + 1;
        const hclen = readBits(4) + 4;
        if (hlit > 286 || hdist > 30) {
          throw new Error(
            `Invalid DEFLATE dynamic Huffman header (hlit=${hlit}, hdist=${hdist})`,
          );
        }
        const codeLens = new Uint8Array(19);
        for (let i = 0; i < hclen; i++) {
          codeLens[CODE_LEN_ORDER[i]] = readBits(3);
        }
        const clTable = buildHuffmanTable(codeLens, 19);

        const totalCodes = hlit + hdist;
        const lengths = new Uint8Array(totalCodes);
        let idx = 0;
        while (idx < totalCodes) {
          const sym = decodeSym(clTable);
          if (sym < 16) {
            lengths[idx++] = sym;
          } else if (sym === 16) {
            if (idx === 0) throw new Error('Invalid DEFLATE repeat-previous length at index 0');
            const repeat = readBits(2) + 3;
            if (idx + repeat > totalCodes) {
              throw new Error('DEFLATE code-length repeat exceeds table size');
            }
            const prev = lengths[idx - 1];
            for (let r = 0; r < repeat; r++) lengths[idx++] = prev;
          } else if (sym === 17) {
            const repeat = readBits(3) + 3;
            if (idx + repeat > totalCodes) {
              throw new Error('DEFLATE zero-length repeat exceeds table size');
            }
            for (let r = 0; r < repeat; r++) lengths[idx++] = 0;
          } else if (sym === 18) {
            const repeat = readBits(7) + 11;
            if (idx + repeat > totalCodes) {
              throw new Error('DEFLATE zero-length repeat exceeds table size');
            }
            for (let r = 0; r < repeat; r++) lengths[idx++] = 0;
          } else {
            throw new Error(`Invalid DEFLATE code-length symbol ${sym}`);
          }
        }

        litTable = buildHuffmanTable(lengths.subarray(0, hlit), hlit);
        distTable = buildHuffmanTable(lengths.subarray(hlit, totalCodes), hdist);
      }

      // Decode LZ77 literal/length + distance pairs until EOB (256)
      for (;;) {
        const sym = decodeSym(litTable);
        if (sym < 256) {
          ensureOut(1);
          out[outPos++] = sym;
        } else if (sym === 256) {
          break;
        } else {
          const lenIdx = sym - 257;
          if (lenIdx < 0 || lenIdx >= LEN_BASE.length) {
            throw new Error(`Invalid DEFLATE length symbol ${sym}`);
          }
          const extraLen = LEN_EXTRA[lenIdx];
          const matchLen = LEN_BASE[lenIdx] + (extraLen > 0 ? readBits(extraLen) : 0);

          const distSym = decodeSym(distTable);
          if (distSym >= DIST_BASE.length) {
            throw new Error(`Invalid DEFLATE distance symbol ${distSym}`);
          }
          const extraDist = DIST_EXTRA[distSym];
          const dist = DIST_BASE[distSym] + (extraDist > 0 ? readBits(extraDist) : 0);
          if (dist > outPos) {
            throw new Error(`DEFLATE back-reference distance ${dist} exceeds output position ${outPos}`);
          }

          ensureOut(matchLen);
          let copySrc = outPos - dist;
          for (let k = 0; k < matchLen; k++) {
            out[outPos++] = out[copySrc++];
          }
        }
      }
    } else {
      throw new Error(`Invalid DEFLATE block type ${btype}`);
    }
  }

  return out.subarray(0, outPos);
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    crc = CRC32_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export interface ZipEntry {
  name: string;
  data: Uint8Array;
}

/** Create a standard ZIP archive using Store (compression method 0) and exact CRC32. */
export function createZipArchive(entries: readonly ZipEntry[]): Uint8Array {
  if (entries.length > 0xfffe) {
    throw new Error(`ZIP archive entry count (${entries.length}) exceeds non-ZIP64 limit (65534)`);
  }
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = textEncoder.encode(entry.name);
    if (nameBytes.length > 0xffff) {
      throw new Error(`ZIP entry name exceeds 65535 bytes: "${entry.name.slice(0, 64)}..."`);
    }
    const crc = crc32(entry.data);
    const size = entry.data.length;
    if (size > 0xfffffffe) {
      throw new Error(`ZIP entry "${entry.name}" size (${size}) exceeds non-ZIP64 4 GiB limit`);
    }
    if (offset > 0xfffffffe) {
      throw new Error(`ZIP archive offset (${offset}) exceeds non-ZIP64 4 GiB limit`);
    }

    // Local file header (30 bytes + name)
    const local = new Uint8Array(30 + nameBytes.length + size);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true); // Local file header signature
    lv.setUint16(4, 20, true); // Version needed to extract (2.0)
    lv.setUint16(6, 0x0800, true); // UTF-8 filename flag
    lv.setUint16(8, 0, true); // Method: Store
    lv.setUint16(10, 0, true); // Mod time
    lv.setUint16(12, 0x5821, true); // Mod date
    lv.setUint32(14, crc, true);
    lv.setUint32(18, size, true);
    lv.setUint32(22, size, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true); // Extra field len
    local.set(nameBytes, 30);
    local.set(entry.data, 30 + nameBytes.length);
    localParts.push(local);

    // Central directory header (46 bytes + name)
    const central = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true); // Central directory signature
    cv.setUint16(4, 20, true); // Version made by
    cv.setUint16(6, 20, true); // Version needed
    cv.setUint16(8, 0x0800, true); // UTF-8 flag
    cv.setUint16(10, 0, true); // Method: Store
    cv.setUint16(12, 0, true);
    cv.setUint16(14, 0x5821, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, size, true);
    cv.setUint32(24, size, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true); // Extra
    cv.setUint16(32, 0, true); // Comment
    cv.setUint16(34, 0, true); // Disk number
    cv.setUint16(36, 0, true); // Internal attrs
    cv.setUint32(38, 0, true); // External attrs
    cv.setUint32(42, offset, true); // Relative offset of local header
    central.set(nameBytes, 46);
    centralParts.push(central);

    offset += local.length;
  }

  const centralOffset = offset;
  const centralSize = centralParts.reduce((a, b) => a + b.length, 0);
  if (centralOffset > 0xfffffffe || centralSize > 0xfffffffe) {
    throw new Error('ZIP archive exceeds non-ZIP64 4 GiB central directory limit');
  }

  // End of Central Directory record (22 bytes)
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, centralOffset, true);
  ev.setUint16(20, 0, true);

  const totalLen = centralOffset + centralSize + eocd.length;
  const out = new Uint8Array(totalLen);
  let pos = 0;
  for (const p of localParts) {
    out.set(p, pos);
    pos += p.length;
  }
  for (const p of centralParts) {
    out.set(p, pos);
    pos += p.length;
  }
  out.set(eocd, pos);
  return out;
}

function validateZipEntryName(name: string): void {
  if (!name || name.length === 0) {
    throw new Error('Invalid ZIP entry name: empty name');
  }
  if (name.includes('\0')) {
    throw new Error(`Invalid ZIP entry name "${name}": contains null byte`);
  }
  if (name.startsWith('/') || name.startsWith('\\')) {
    throw new Error(`Invalid ZIP entry name "${name}": absolute path is not allowed`);
  }
  if (/^[a-zA-Z]:/.test(name)) {
    throw new Error(`Invalid ZIP entry name "${name}": drive prefix is not allowed`);
  }
  const segments = name.split(/[/\\]/);
  for (const seg of segments) {
    if (seg === '..') {
      throw new Error(`Invalid ZIP entry name "${name}": path traversal ("..") is not allowed`);
    }
  }
}

function normalizeZipEntryName(name: string): { normalized: string; isDirectory: boolean } {
  validateZipEntryName(name);
  const isDirectory = name.endsWith('/') || name.endsWith('\\');
  const rawSegments = name.replaceAll('\\', '/').split('/');
  const cleanSegments: string[] = [];
  for (const seg of rawSegments) {
    if (seg === '' || seg === '.') continue;
    cleanSegments.push(seg);
  }
  const normalized = cleanSegments.join('/');
  if (!isDirectory && normalized.length === 0) {
    throw new Error(`Invalid ZIP entry name "${name}": resolves to empty path`);
  }
  return { normalized, isDirectory };
}

/** Extract entries from a ZIP archive (supports Store method 0 and Deflate method 8; validates CRC32). */
export function extractZipArchive(
  input: Uint8Array | ArrayBuffer,
  options: { maxEntryBytes?: number; maxTotalBytes?: number } = {},
): Record<string, Uint8Array> {
  const maxEntryBytes = options.maxEntryBytes ?? MAX_ZIP_ENTRY_BYTES;
  const maxTotalBytes = options.maxTotalBytes ?? MAX_ZIP_TOTAL_BYTES;
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  // Locate EOCD signature 0x06054b50 from end, ensuring comment length matches trailing bytes
  let eocdPos = -1;
  const minEocd = Math.max(0, bytes.length - 65557);
  for (let i = bytes.length - 22; i >= minEocd; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      const commentLen = view.getUint16(i + 20, true);
      if (i + 22 + commentLen === bytes.length) {
        eocdPos = i;
        break;
      }
    }
  }
  if (eocdPos < 0) {
    throw new Error('Invalid ZIP/ACS archive: End of Central Directory not found');
  }

  const diskNum = view.getUint16(eocdPos + 4, true);
  const cdDisk = view.getUint16(eocdPos + 6, true);
  const diskEntries = view.getUint16(eocdPos + 8, true);
  const entryCount = view.getUint16(eocdPos + 10, true);
  const centralSize = view.getUint32(eocdPos + 12, true);
  const centralOffset = view.getUint32(eocdPos + 16, true);

  if (
    diskNum === 0xffff ||
    cdDisk === 0xffff ||
    diskEntries === 0xffff ||
    entryCount === 0xffff ||
    centralSize === 0xffffffff ||
    centralOffset === 0xffffffff
  ) {
    throw new Error('Unsupported ZIP64 archive');
  }
  if (diskNum !== 0 || cdDisk !== 0 || diskEntries !== entryCount) {
    throw new Error('Unsupported multi-disk ZIP archive');
  }
  if (centralOffset > eocdPos || centralSize > eocdPos - centralOffset) {
    throw new Error(
      `Invalid ZIP central directory bounds (offset ${centralOffset}, size ${centralSize}, EOCD ${eocdPos})`,
    );
  }

  const cdEnd = centralOffset + centralSize;
  const files: Record<string, Uint8Array> = Object.create(null);
  let pos = centralOffset;
  let totalUncompressed = 0;

  for (let i = 0; i < entryCount; i++) {
    if (pos + 46 > cdEnd || view.getUint32(pos, true) !== 0x02014b50) {
      throw new Error(`Invalid ZIP central directory entry at offset ${pos}`);
    }
    const gpFlags = view.getUint16(pos + 8, true);
    const method = view.getUint16(pos + 10, true);
    const expectedCrc = view.getUint32(pos + 16, true);
    const compSize = view.getUint32(pos + 20, true);
    const uncompSize = view.getUint32(pos + 24, true);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    const localOffset = view.getUint32(pos + 42, true);

    if (pos + 46 + nameLen + extraLen + commentLen > cdEnd) {
      throw new Error(`Truncated ZIP central directory entry at offset ${pos}`);
    }

    const name = textDecoder.decode(bytes.subarray(pos + 46, pos + 46 + nameLen));
    pos += 46 + nameLen + extraLen + commentLen;

    const { normalized: normName, isDirectory } = normalizeZipEntryName(name);
    if ((gpFlags & 0x0001) !== 0) {
      throw new Error(`Unsupported encrypted ZIP entry "${name}"`);
    }
    if (isDirectory && uncompSize === 0 && compSize === 0) {
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(files, normName)) {
      throw new Error(`Duplicate ZIP entry "${name}"`);
    }

    if (
      compSize === 0xffffffff ||
      uncompSize === 0xffffffff ||
      localOffset === 0xffffffff
    ) {
      throw new Error(`Unsupported ZIP64 entry "${name}"`);
    }

    if (method !== 0 && method !== 8) {
      throw new Error(
        `Unsupported ZIP compression method ${method} for entry "${name}" (supports Store method 0 and Deflate method 8)`,
      );
    }

    if (localOffset + 30 > bytes.length || view.getUint32(localOffset, true) !== 0x04034b50) {
      throw new Error(`Invalid local file header for "${name}"`);
    }
    const localCompSize = view.getUint32(localOffset + 18, true);
    const localUncompSize = view.getUint32(localOffset + 22, true);
    if (localCompSize === 0xffffffff || localUncompSize === 0xffffffff) {
      throw new Error(`Unsupported ZIP64 local header for "${name}"`);
    }
    const localNameLen = view.getUint16(localOffset + 26, true);
    const localExtraLen = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    if (dataStart > bytes.length || compSize > bytes.length - dataStart) {
      throw new Error(
        `Truncated ZIP entry "${name}": data range [${dataStart}, ${dataStart + compSize}] exceeds archive length ${bytes.length}`,
      );
    }

    const remainingBudget = maxTotalBytes - totalUncompressed;
    const entryBudget = Math.min(maxEntryBytes, remainingBudget);
    if (uncompSize > maxEntryBytes) {
      throw new Error(
        `ZIP entry "${name}" uncompressed size (${uncompSize} bytes) exceeds maximum entry limit (${maxEntryBytes} bytes)`,
      );
    }
    if (uncompSize > remainingBudget) {
      throw new Error(
        `ZIP archive total uncompressed size exceeds maximum limit (${maxTotalBytes} bytes)`,
      );
    }

    let data: Uint8Array;
    if (method === 8) {
      const rawSlice = bytes.subarray(dataStart, dataStart + compSize);
      const inflated = inflateRaw(rawSlice, 0, entryBudget);
      if (inflated.length !== uncompSize) {
        throw new Error(
          `ZIP entry "${name}" decompressed size (${inflated.length} bytes) does not match declared uncompressed size (${uncompSize} bytes)`,
        );
      }
      data = new Uint8Array(inflated);
    } else {
      if (compSize !== uncompSize) {
        throw new Error(
          `Invalid stored ZIP entry "${name}": compressed size (${compSize}) does not match uncompressed size (${uncompSize})`,
        );
      }
      if (compSize > entryBudget) {
        throw new Error(
          `ZIP entry "${name}" size (${compSize} bytes) exceeds maximum allowed limit (${entryBudget} bytes)`,
        );
      }
      data = bytes.slice(dataStart, dataStart + compSize);
    }

    totalUncompressed += data.length;
    if (totalUncompressed > maxTotalBytes) {
      throw new Error(
        `ZIP archive total uncompressed size exceeds maximum limit (${maxTotalBytes} bytes)`,
      );
    }

    const actualCrc = crc32(data);
    if (actualCrc !== expectedCrc) {
      throw new Error(
        `CRC32 mismatch for "${name}": expected 0x${expectedCrc.toString(16)}, got 0x${actualCrc.toString(16)}`,
      );
    }

    files[normName] = data;
  }

  return files;
}

export interface AcsTocFileEntry {
  uri: string;
  mimeType: string;
  description?: string;
  associations?: Array<{ with: string; relationship: string }>;
}

export interface AcsArchive {
  tocXml: string;
  tocEntries: AcsTocFileEntry[];
  files: Record<string, Uint8Array>;
}

function escapeXmlAttr(s: string): string {
  return s
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function isMacOsMetadataPath(path: string): boolean {
  const base = path.split('/').pop() ?? path;
  return /(?:^|\/)__MACOSX\//i.test(path) || base === '.DS_Store' || base.startsWith('._');
}

function inferMimeType(fileName: string, data?: Uint8Array): string {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.fcs') || lower.endsWith('.lmd') || (data && isFcsBytes(data))) {
    return 'application/vnd.isac.fcs';
  }
  if (lower.endsWith('.xml') && data) {
    const head = textDecoder.decode(data.subarray(0, Math.min(data.length, 512)));
    if (head.includes('Gating-ML')) return 'application/vnd.isac.gating-ml+xml';
  }
  if (lower.endsWith('.wsp') || lower.endsWith('.xml')) return 'application/xml';
  if (lower.endsWith('.json')) return 'application/json';
  if (lower.endsWith('.csv')) return 'text/csv';
  if (lower.endsWith('.svg')) return 'image/svg+xml';
  if (lower.endsWith('.pdf')) return 'application/pdf';
  return 'application/octet-stream';
}

export function buildAcsTocXml(entries: readonly AcsTocFileEntry[]): string {
  const lines: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<toc:TOC xmlns:toc="http://www.isac-net.org/std/ACS/1.0/toc/">',
  ];
  for (const e of entries) {
    const uri = /^(?:file:\/\/\/|https?:\/\/|urn:)/i.test(e.uri)
      ? e.uri
      : `file:///${e.uri
          .replace(/^\/+/, '')
          .split('/')
          .map((seg) => encodeURIComponent(seg))
          .join('/')}`;
    const descAttr = e.description ? ` toc:description="${escapeXmlAttr(e.description)}"` : '';
    if (!e.associations || e.associations.length === 0) {
      lines.push(
        `  <toc:file toc:URI="${escapeXmlAttr(uri)}" toc:mimeType="${escapeXmlAttr(e.mimeType)}"${descAttr}/>`,
      );
    } else {
      lines.push(
        `  <toc:file toc:URI="${escapeXmlAttr(uri)}" toc:mimeType="${escapeXmlAttr(e.mimeType)}"${descAttr}>`,
      );
      for (const a of e.associations) {
        lines.push(
          `    <toc:associated toc:with="${escapeXmlAttr(a.with)}" toc:relationship="${escapeXmlAttr(a.relationship)}"/>`,
        );
      }
      lines.push('  </toc:file>');
    }
  }
  lines.push('</toc:TOC>');
  return lines.join('\n') + '\n';
}

export interface ParseAcsTocOptions {
  allowExternalUris?: boolean;
}

export function parseAcsTocXml(
  xml: string,
  options: ParseAcsTocOptions = {},
): AcsTocFileEntry[] {
  const root = parseXml(xml);
  const fileNodes =
    root.localName.toLowerCase() === 'file' ? [root] : findDescendants(root, 'file');
  const entries: AcsTocFileEntry[] = [];

  for (const fileNode of fileNodes) {
    const rawUri = getAttr(fileNode, 'URI');
    if (!rawUri) continue;
    const rawMime = getAttr(fileNode, 'mimeType');
    const mimeType = rawMime ?? 'application/octet-stream';
    const description = getAttr(fileNode, 'description');

    const associations: Array<{ with: string; relationship: string }> = [];
    for (const assocNode of findChildren(fileNode, 'associated')) {
      const w = getAttr(assocNode, 'with');
      const r = getAttr(assocNode, 'relationship');
      if (w && r) {
        associations.push({ with: w, relationship: r });
      }
    }

    const trimmedUri = rawUri.trim();
    const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(trimmedUri);
    if (schemeMatch && !/^file:\/\/\//i.test(trimmedUri)) {
      const scheme = schemeMatch[1].toLowerCase();
      if (scheme === 'urn') {
        entries.push({
          uri: trimmedUri,
          mimeType,
          description,
          associations: associations.length > 0 ? associations : undefined,
        });
        continue;
      }
      if (scheme === 'http' || scheme === 'https') {
        const isRemoteDataFile =
          mimeType.toLowerCase() === 'application/vnd.isac.fcs' ||
          /\.(?:fcs|lmd|wsp|xit)(?:[?#].*)?$/i.test(trimmedUri);
        const permitted =
          options.allowExternalUris === true ||
          (options.allowExternalUris !== false && !isRemoteDataFile);
        if (!permitted) {
          throw new Error(`Unsupported or unsafe ACS TOC URI scheme: "${trimmedUri}"`);
        }
        entries.push({
          uri: trimmedUri,
          mimeType,
          description,
          associations: associations.length > 0 ? associations : undefined,
        });
        continue;
      }
      throw new Error(`Unsupported or unsafe ACS TOC URI scheme: "${trimmedUri}"`);
    }
    const strippedUri = trimmedUri.replace(/^file:\/\/\//i, '');
    let decodedUri: string;
    try {
      decodedUri = decodeURIComponent(strippedUri);
    } catch {
      // FlowJo ToC.xml writes unencoded filenames that may contain literal '%' (e.g. "100%_stained.fcs")
      decodedUri = strippedUri;
    }
    const { normalized: safeUri } = normalizeZipEntryName(decodedUri);

    entries.push({
      uri: safeUri,
      mimeType,
      description,
      associations: associations.length > 0 ? associations : undefined,
    });
  }
  return entries;
}

const ACS_TOC_REGEX = /^toc(\d*)\.xml$/i;

export interface WriteAcsOptions {
  associations?: Record<string, Array<{ with: string; relationship: string }>>;
  mimeTypes?: Record<string, string>;
  tocEntries?: readonly AcsTocFileEntry[];
}

/**
 * Create an ISAC Archival Cytometry Standard (`.acs`) binary archive (ISAC ACS 1.0 `TOC1.xml`).
 */
export function writeAcs(
  files: Record<string, Uint8Array>,
  descriptions?: Record<string, string>,
  options?: WriteAcsOptions,
): Uint8Array {
  const tocEntries: AcsTocFileEntry[] = [];
  const zipEntries: ZipEntry[] = [];
  const seenNames = new Set<string>();
  const existingTocByUri = new Map<string, AcsTocFileEntry>();
  if (options?.tocEntries) {
    for (const te of options.tocEntries) {
      existingTocByUri.set(te.uri.replace(/^file:\/\/\//i, ''), te);
    }
  }

  for (const [name, data] of Object.entries(files)) {
    if (ACS_TOC_REGEX.test(name)) continue;
    const { normalized: safeName, isDirectory } = normalizeZipEntryName(name);
    if (isDirectory || ACS_TOC_REGEX.test(safeName) || isMacOsMetadataPath(safeName)) continue;
    if (seenNames.has(safeName)) {
      throw new Error(`Duplicate ACS entry "${name}" (normalized to "${safeName}")`);
    }
    seenNames.add(safeName);
    const prevEntry = existingTocByUri.get(safeName) ?? existingTocByUri.get(name);
    const explicitMime =
      options?.mimeTypes && Object.prototype.hasOwnProperty.call(options.mimeTypes, name)
        ? options.mimeTypes[name]
        : options?.mimeTypes && Object.prototype.hasOwnProperty.call(options.mimeTypes, safeName)
          ? options.mimeTypes[safeName]
          : prevEntry?.mimeType;
    const explicitDesc =
      descriptions && Object.prototype.hasOwnProperty.call(descriptions, name)
        ? descriptions[name]
        : prevEntry?.description;
    const explicitAssocs =
      options?.associations && Object.prototype.hasOwnProperty.call(options.associations, name)
        ? options.associations[name]
        : options?.associations && Object.prototype.hasOwnProperty.call(options.associations, safeName)
          ? options.associations[safeName]
          : prevEntry?.associations;
    tocEntries.push({
      uri: safeName,
      mimeType: explicitMime ?? inferMimeType(safeName, data),
      description: explicitDesc,
      associations: explicitAssocs && explicitAssocs.length > 0 ? explicitAssocs : undefined,
    });
    zipEntries.push({ name: safeName, data });
  }

  // Also preserve external URI entries (http/https/urn) passed via options.tocEntries
  if (options?.tocEntries) {
    for (const te of options.tocEntries) {
      if (/^(?:https?:\/\/|urn:)/i.test(te.uri) && !seenNames.has(te.uri)) {
        seenNames.add(te.uri);
        tocEntries.push(te);
      }
    }
  }

  const tocXml = buildAcsTocXml(tocEntries);
  zipEntries.unshift({ name: 'TOC1.xml', data: textEncoder.encode(tocXml) });
  return createZipArchive(zipEntries);
}

/**
 * Parse an ISAC Archival Cytometry Standard (`.acs`) binary archive.
 * Follows ISAC ACS 1.0 by resolving the highest-numbered `TOC<n>.xml` manifest,
 * with backward-compatible fallback to legacy `TOC.xml`.
 */
export function parseAcs(input: Uint8Array | ArrayBuffer): AcsArchive {
  const rawFiles = extractZipArchive(input);
  let bestTocKey: string | undefined;
  let bestTocVersion = -1;
  let legacyTocKey: string | undefined;

  for (const k of Object.keys(rawFiles)) {
    const match = ACS_TOC_REGEX.exec(k);
    if (!match) continue;
    if (match[1].length === 0) {
      legacyTocKey = k;
    } else {
      const ver = Number.parseInt(match[1], 10);
      if (Number.isSafeInteger(ver) && ver > bestTocVersion) {
        bestTocVersion = ver;
        bestTocKey = k;
      }
    }
  }

  const tocKey = bestTocKey ?? legacyTocKey;
  if (!tocKey) {
    throw new Error('Invalid ACS archive: missing TOC1.xml / TOC.xml manifest');
  }
  const tocXml = textDecoder.decode(rawFiles[tocKey]);
  const tocEntries = parseAcsTocXml(tocXml);
  const files: Record<string, Uint8Array> = Object.create(null);
  for (const [k, v] of Object.entries(rawFiles)) {
    if (!ACS_TOC_REGEX.test(k)) files[k] = v;
  }
  return { tocXml, tocEntries, files };
}

/**
 * Check whether raw bytes start with an ISAC FCS 2.0 / 3.0 / 3.1 / 3.2 magic signature.
 * Real Cytobank and ISAC `.acs` archives frequently store FCS files without a `.fcs` extension
 * (e.g., `experiments/3637/fcs_files/16567` or `20071001-u937.001`).
 */
export function isFcsBytes(bytes: Uint8Array): boolean {
  if (bytes.length < 58) return false;
  return (
    bytes[0] === 0x46 && // F
    bytes[1] === 0x43 && // C
    bytes[2] === 0x53 && // S
    (bytes[3] === 0x32 || bytes[3] === 0x33) && // 2 or 3
    bytes[4] === 0x2e && // .
    (bytes[5] === 0x30 || bytes[5] === 0x31 || bytes[5] === 0x32) // 0, 1, or 2
  );
}

/**
 * List all FCS file keys inside a parsed `.acs` archive, matching `.fcs` extensions,
 * TOC `application/vnd.isac.fcs` MIME entries, or FCS magic bytes (ignoring macOS metadata).
 */
export function listAcsFcsKeys(archive: AcsArchive): string[] {
  const tocFcsPaths = new Set<string>();
  for (const entry of archive.tocEntries) {
    if (entry.mimeType?.toLowerCase() === 'application/vnd.isac.fcs') {
      tocFcsPaths.add(entry.uri.replace(/^file:\/+/i, ''));
    }
  }
  const keys: string[] = [];
  for (const [k, content] of Object.entries(archive.files)) {
    if (isMacOsMetadataPath(k)) continue;
    if (
      /\.fcs$/i.test(k) ||
      tocFcsPaths.has(k) ||
      tocFcsPaths.has(k.replace(/^\/+/, '')) ||
      isFcsBytes(content)
    ) {
      keys.push(k);
    }
  }
  return keys;
}
