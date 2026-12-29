import type { CytometryModality } from '@flowcyto/cyto-data';
import { buildSpectralUnmixingModel } from '../compensation.js';
import type {
  ChannelMeta,
  FcsByteOrder,
  FcsDataset,
  FcsDataType,
  FcsVersion,
  SpectralUnmixingModel,
  SpilloverMatrixData,
} from '../types.js';

const textDecoder = new TextDecoder('utf-8');
const utf8StrictDecoder = new TextDecoder('utf-8', { fatal: true });
const win1252Decoder = (() => {
  try {
    return new TextDecoder('windows-1252');
  } catch {
    return null;
  }
})();
const textEncoder = new TextEncoder();

function decodeAscii(bytes: Uint8Array, start: number, end: number): string {
  return textDecoder.decode(bytes.subarray(start, end));
}

function decodeTextBytes(bytes: Uint8Array): string {
  try {
    return utf8StrictDecoder.decode(bytes);
  } catch {
    let decoded: string;
    if (win1252Decoder) {
      decoded = win1252Decoder.decode(bytes);
    } else {
      let out = '';
      for (let i = 0; i < bytes.length; i++) out += String.fromCharCode(bytes[i]);
      decoded = out;
    }
    // Legacy BD CellQuest / classic Mac OS FCS 2.0 headers encode MacRoman 0xAA ('™') which
    // windows-1252 decodes as feminine ordinal 'ª' (\u00AA) immediately after ASCII names (e.g. "CELLQuestª 3.3").
    return decoded.includes('\u00aa') ? decoded.replace(/([A-Za-z0-9])\u00aa/g, '$1\u2122') : decoded;
  }
}

function ceilLog2BigInt(n: bigint): bigint {
  if (n <= 1n) return 0n;
  let k = 0n;
  let v = n - 1n;
  while (v > 0n) {
    v >>= 1n;
    k++;
  }
  return k;
}

const KNOWN_DOLLAR_FCS_KEY_RE =
  /^\$(?:P\d+[A-Z0-9_]*|PAR|TOT|DATATYPE|MODE|BYTEORD|BEGINDATA|ENDDATA|BEGINANALYSIS|ENDANALYSIS|BEGINSTEXT|ENDSTEXT|NEXTDATA|FIL|SYS|CYT|CYTSN|DATE|BTIM|ETIM|OP|INST|SRC|SMNO|COM|EXP|PROJ|CELLS|VOL|TR|ABRT|LOST|GATING|TIMESTEP|SPILLOVER|SPILL|UNMIXING|COMP|DFC\d+TO\d+|PK[A-Z0-9_]*|CSMODE|CSVBITS|PLATEID|PLATENAME|WELLID|TUBE|LAST_MODIFIED|LAST_MODIFIER|ORIGINALITY|UNICODE)$/i;

function isXmlTagStartByte(b: number): boolean {
  return (b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a) || b === 0x5f;
}

function isXmlTagNameByte(b: number): boolean {
  return (
    isXmlTagStartByte(b) ||
    (b >= 0x30 && b <= 0x39) ||
    b === 0x2d ||
    b === 0x2e ||
    b === 0x3a
  );
}

/**
 * Guarded tolerance for unescaped single '/' inside embedded XML tags (e.g. Millipore easyCyte
 * GTI$SUBREGIONLIST containing </InCyteSubRegionList> or <SubRegion .../>), without swallowing
 * terminating '/' on normal values ending in '<' (e.g. "CD4 <") or before keys starting with '>'.
 */
function isUnescapedXmlSlash(
  buf: readonly number[],
  segment: Uint8Array,
  runEnd: number,
): boolean {
  if (buf.length === 0 || runEnd >= segment.length) return false;

  // Case 1: Closing XML tag "</TagName>" where "<TagName" already appeared in buf
  if (buf[buf.length - 1] === 0x3c && isXmlTagStartByte(segment[runEnd])) {
    let p = runEnd + 1;
    while (p < segment.length && isXmlTagNameByte(segment[p])) p++;
    const nameEnd = p;
    while (p < segment.length && (segment[p] === 0x20 || segment[p] === 0x09)) p++;
    if (p < segment.length && segment[p] === 0x3e) {
      const nameLen = nameEnd - runEnd;
      for (let j = 0; j + 1 + nameLen <= buf.length - 1; j++) {
        if (buf[j] !== 0x3c) continue;
        let matched = true;
        for (let k = 0; k < nameLen; k++) {
          if (buf[j + 1 + k] !== segment[runEnd + k]) {
            matched = false;
            break;
          }
        }
        if (matched) {
          const afterIdx = j + 1 + nameLen;
          if (
            afterIdx < buf.length &&
            (buf[afterIdx] === 0x3e ||
              buf[afterIdx] === 0x20 ||
              buf[afterIdx] === 0x09 ||
              buf[afterIdx] === 0x0a ||
              buf[afterIdx] === 0x0d)
          ) {
            return true;
          }
        }
      }
    }
    return false;
  }

  // Case 2: Self-closing XML tag "<Tag .../>" where an unclosed "<Tag" starts in buf
  // and the byte after '>' is '<', '/', whitespace, or end-of-segment.
  if (segment[runEnd] === 0x3e) {
    let ltIdx = -1;
    for (let j = buf.length - 1; j >= 0; j--) {
      if (buf[j] === 0x3e) return false;
      if (buf[j] === 0x3c) {
        ltIdx = j;
        break;
      }
    }
    if (ltIdx < 0 || ltIdx + 1 >= buf.length || !isXmlTagStartByte(buf[ltIdx + 1])) {
      return false;
    }
    const nextAfterGt = runEnd + 1 < segment.length ? segment[runEnd + 1] : -1;
    return (
      nextAfterGt === -1 ||
      nextAfterGt === 0x3c ||
      nextAfterGt === 0x2f ||
      nextAfterGt === 0x20 ||
      nextAfterGt === 0x09 ||
      nextAfterGt === 0x0a ||
      nextAfterGt === 0x0d
    );
  }

  return false;
}

const FLOAT32_MAX_FINITE = 3.4028234663852886e38;
const FLOAT32_CLAMP_FINITE = 3.4e38;

function parseRangeAsBigInt(rawRangeKw: string | undefined, rangeNum: number): bigint | null {
  const trimmed = rawRangeKw?.trim();
  if (trimmed && /^\d+$/.test(trimmed)) {
    try {
      const val = BigInt(trimmed);
      return val > 0n ? val : null;
    } catch {
      return null;
    }
  }
  if (Number.isFinite(rangeNum) && rangeNum >= 1 && rangeNum < 18446744073709551616) {
    return BigInt(Math.round(rangeNum));
  }
  return null;
}

/**
 * Per FCS 3.1 §3.2.25, compute the unsigned integer ADC bitmask for a channel:
 * - `$PnR == 1` => 0-bit mask (`0n`), masking every raw value to `0`
 * - `$PnR > 1` with `ceil(log2($PnR)) < bits` => `(1n << ceil(log2($PnR))) - 1n`
 * Uses BigInt directly so 64-bit integer ranges above `2^53 - 1` (e.g. `2^56`) are masked accurately.
 */
function computeIntBitmask(
  rawRangeKw: string | undefined,
  rangeNum: number,
  bits: number,
): bigint | null {
  const rBig = parseRangeAsBigInt(rawRangeKw, rangeNum);
  if (rBig === null) return null;
  if (rBig === 1n) {
    return bits > 0 ? 0n : null;
  }
  const maskBits = ceilLog2BigInt(rBig);
  if (maskBits > 0n && maskBits < BigInt(bits)) {
    return (1n << maskBits) - 1n;
  }
  return null;
}

/**
 * Compute a safe `$PnR` for float32/float64 exports so linearized `$PnE` log channels
 * or compensated channels are never truncated by external tools (e.g. flowCore `truncate_max_range`).
 */
function computeFloatExportRange(ch: ChannelMeta, col: Float32Array | undefined): number {
  let outRange = Number.isFinite(ch.range) && ch.range > 0 ? ch.range : 262144;
  const f1 = Number.isFinite(ch.amplification?.[0]) ? ch.amplification[0] : 0;
  const f2 = Number.isFinite(ch.amplification?.[1]) ? ch.amplification[1] : 0;
  if (f1 > 0) {
    const f2Eff = f2 > 0 ? f2 : 1;
    const theoreticalMax = f2Eff * Math.pow(10, f1);
    if (Number.isFinite(theoreticalMax) && theoreticalMax <= FLOAT32_MAX_FINITE) {
      outRange = Math.max(outRange, theoreticalMax);
    }
  }
  if (col && col.length > 0) {
    let maxObserved = -Infinity;
    for (let e = 0; e < col.length; e++) {
      const v = col[e];
      if (Number.isFinite(v) && v > maxObserved) maxObserved = v;
    }
    if (maxObserved > outRange) {
      outRange = Math.min(FLOAT32_MAX_FINITE, Math.ceil(maxObserved + 1));
    }
  }
  return outRange;
}

function buildKeywordLookupMap(keywords: Record<string, string>): Map<string, string> {
  const map = new Map<string, string>();
  for (const [k, v] of Object.entries(keywords)) {
    const upper = k.toUpperCase();
    if (!map.has(upper)) map.set(upper, v);
  }
  return map;
}

function getKeywordCI(
  keywords: Record<string, string>,
  name: string,
  lookupMap?: ReadonlyMap<string, string>,
): string | undefined {
  if (Object.prototype.hasOwnProperty.call(keywords, name)) return keywords[name];
  if (lookupMap) return lookupMap.get(name.toUpperCase());
  const upper = name.toUpperCase();
  for (const [k, v] of Object.entries(keywords)) {
    if (k.toUpperCase() === upper) return v;
  }
  return undefined;
}

function parseAsciiNumber(rawTok: string): number {
  const tok = rawTok.trim();
  if (tok.length === 0) {
    throw new Error('Invalid empty numeric token in FCS DATA segment (type A)');
  }
  const lower = tok.toLowerCase();
  if (lower === 'nan') return Number.NaN;
  if (lower === 'infinity' || lower === '+infinity' || lower === 'inf' || lower === '+inf') {
    return Number.POSITIVE_INFINITY;
  }
  if (lower === '-infinity' || lower === '-inf') return Number.NEGATIVE_INFINITY;
  const v = Number(tok);
  if (Number.isNaN(v)) {
    throw new Error(`Invalid numeric token "${tok}" in FCS DATA segment (type A)`);
  }
  return v;
}

/**
 * Parse an FCS TEXT segment respecting arbitrary single-byte delimiter and
 * ISAC doubled-delimiter escaping inside keys and values.
 *
 * When `forcedDelimiterByte` is supplied (e.g. primary TEXT delimiter reused for STEXT per
 * FCS 3.1 §3.2.15), segments that omit the leading delimiter are still parsed cleanly.
 */
export function parseFcsTextSegment(
  segment: Uint8Array,
  forcedDelimiterByte?: number,
): {
  delimiter: string;
  keywords: Record<string, string>;
} {
  if (segment.length < 2) {
    throw new Error('Invalid FCS TEXT segment: too short');
  }
  let delimByte: number;
  let startIdx: number;
  if (forcedDelimiterByte !== undefined) {
    if (forcedDelimiterByte < 1 || forcedDelimiterByte > 127) {
      throw new Error(
        `Invalid FCS TEXT delimiter byte ${forcedDelimiterByte}: must be a single ASCII character (1..127)`,
      );
    }
    delimByte = forcedDelimiterByte;
    startIdx = segment[0] === delimByte ? 1 : 0;
  } else {
    delimByte = segment[0];
    if (delimByte < 1 || delimByte > 127) {
      throw new Error(
        `Invalid FCS TEXT delimiter byte ${delimByte}: must be a single ASCII character (1..127)`,
      );
    }
    startIdx = 1;
  }
  const delimiter = String.fromCharCode(delimByte);

  // Detect legacy empty-value style (e.g. /$P1S//$P2N/ or \$COM\\$OP\) so doubled delimiters
  // after non-$ keys in legacy FCS 2.0 files stay empty values rather than merged keys,
  // while writeFcs outputs (which coerce "" -> " " and never emit empty $ values) preserve
  // doubled delimiters inside custom keys symmetrically (e.g. #Part ##1# # or $BD$$WORD0$0$).
  let hasLegacyEmptyDollarValues = false;
  if (delimByte !== 0x24) {
    for (let k = startIdx; k + 2 < segment.length; k++) {
      if (segment[k] === 0x24 && (k === startIdx || segment[k - 1] === delimByte)) {
        // Scan to end of this $-keyword
        let j = k + 1;
        while (j < segment.length && segment[j] !== delimByte) j++;
        if (
          j + 1 < segment.length &&
          segment[j] === delimByte &&
          segment[j + 1] === delimByte &&
          (j + 2 >= segment.length || segment[j + 2] !== delimByte)
        ) {
          const nextIsDollar = j + 2 >= segment.length || segment[j + 2] === 0x24;
          const candidateKey = decodeAscii(segment, k, j);
          if (nextIsDollar || KNOWN_DOLLAR_FCS_KEY_RE.test(candidateKey)) {
            hasLegacyEmptyDollarValues = true;
            break;
          }
        }
        k = j;
      }
    }
  }

  const tokens: string[] = [];
  let buf: number[] = [];
  let expectingKey = true;
  let i = startIdx;
  while (i < segment.length) {
    const b = segment[i];
    if (b === delimByte) {
      let runEnd = i;
      while (runEnd < segment.length && segment[runEnd] === delimByte) {
        runEnd++;
      }
      const runLen = runEnd - i;

      if (expectingKey) {
        if (buf.length === 0) {
          if (runLen >= 2 && (runLen & 1) === 0) {
            // Leading doubled delimiter inside a key (e.g. $$$PAR$ when delimiter is '$', or &&5... when '&')
            const literalCount = runLen >>> 1;
            for (let k = 0; k < literalCount; k++) buf.push(delimByte);
          }
          // Single stray delimiter before key is ignored
          i = runEnd;
          continue;
        }

        if (runLen === 1) {
          // Standard single delimiter terminating key
          tokens.push(decodeTextBytes(new Uint8Array(buf)));
          buf = [];
          expectingKey = false;
          i = runEnd;
        } else if (runLen >= 3) {
          // Run >= 3 (e.g. /$FIL///data/tube.fcs/ or /SEP////DIR/): 1st delimiter ends key,
          // remaining (runLen - 1) delimiters are decoded in VALUE state (e.g. /// -> literal '/' + end).
          tokens.push(decodeTextBytes(new Uint8Array(buf)));
          buf = [];
          expectingKey = false;
          i = i + 1;
        } else {
          // runLen === 2 after non-empty key buffer:
          // Distinguish legacy empty value (/$P1S//$P2N/) from escaped delimiter inside key (#Part ##1# # or $MY//KEY).
          const isKnownStdDollarKey =
            buf[0] === 0x24 && KNOWN_DOLLAR_FCS_KEY_RE.test(decodeTextBytes(new Uint8Array(buf)));
          const isEmptyValue =
            delimByte !== 0x24 &&
            (isKnownStdDollarKey ||
              runEnd >= segment.length ||
              segment[runEnd] === 0x24 ||
              hasLegacyEmptyDollarValues);
          if (isEmptyValue) {
            tokens.push(decodeTextBytes(new Uint8Array(buf)));
            buf = [];
            expectingKey = false;
            i = i + 1;
          } else {
            buf.push(delimByte);
            i = runEnd;
          }
        }
      } else {
        // In VALUE state, tolerate unescaped single '/' inside embedded XML tags (e.g. Millipore easyCyte
        // GTI$SUBREGIONLIST containing </InCyteSubRegionList> or <SubRegion .../>)
        if (delimByte === 0x2f && runLen === 1 && isUnescapedXmlSlash(buf, segment, runEnd)) {
          buf.push(delimByte);
          i = runEnd;
          continue;
        }

        // When delimiter is '$' and VALUE state hits an odd run >= 3 (e.g. $$$PAR$),
        // only split the trailing '$$' to start the next key when the token following runEnd
        // is a known standard FCS $-keyword; otherwise '$$' is a literal '$' inside the value.
        if (
          delimByte === 0x24 &&
          runLen >= 3 &&
          (runLen & 1) === 1 &&
          runEnd < segment.length &&
          ((segment[runEnd] >= 0x41 && segment[runEnd] <= 0x5a) ||
            (segment[runEnd] >= 0x61 && segment[runEnd] <= 0x7a))
        ) {
          let kwEnd = runEnd;
          while (kwEnd < segment.length && segment[kwEnd] !== delimByte) kwEnd++;
          const nextDollarKey = '$' + decodeAscii(segment, runEnd, kwEnd).trim();
          if (KNOWN_DOLLAR_FCS_KEY_RE.test(nextDollarKey)) {
            const valLiteralCount = (runLen - 3) >>> 1;
            for (let k = 0; k < valLiteralCount; k++) {
              buf.push(delimByte);
            }
            tokens.push(decodeTextBytes(new Uint8Array(buf)));
            buf = [];
            expectingKey = true;
            i = runEnd - 2;
            continue;
          }
        }

        // Standard VALUE state: floor(runLen / 2) literal delimiters, and if runLen is odd, terminate value.
        const literalCount = runLen >>> 1;
        for (let k = 0; k < literalCount; k++) {
          buf.push(delimByte);
        }
        if ((runLen & 1) === 1) {
          tokens.push(decodeTextBytes(new Uint8Array(buf)));
          buf = [];
          expectingKey = true;
        }
        i = runEnd;
      }
    } else {
      buf.push(b);
      i++;
    }
  }

  // Handle trailing non-delimited bytes gracefully:
  // - If !expectingKey (we have an open key awaiting its final value, e.g. older FCS 2.0 missing final delimiter),
  //   commit the trimmed tail as that value.
  // - If expectingKey (all prior key/value pairs were already delimiter-terminated), ignore trailing padding/stray
  //   non-delimiter bytes (e.g. space padding in Day 3.fcs or 1-byte MATLAB/PengQiu CyTOF boundary bleed).
  if (buf.length > 0 && !expectingKey) {
    const tail = decodeTextBytes(new Uint8Array(buf)).replace(/\0+$/g, '').trim();
    if (tail.length > 0) tokens.push(tail);
  }

  if (
    tokens.length % 2 !== 0 &&
    tokens[tokens.length - 1].replace(/\0/g, '').trim().length > 0
  ) {
    throw new Error(
      `Invalid FCS TEXT segment: unpaired keyword "${tokens[tokens.length - 1].replace(/\0/g, '').trim()}"`,
    );
  }

  const keywords: Record<string, string> = {};
  for (let t = 0; t + 1 < tokens.length; t += 2) {
    const rawKey = tokens[t].trim();
    const rawVal = tokens[t + 1];
    if (rawKey.length > 0) {
      Object.defineProperty(keywords, rawKey, {
        value: rawVal,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  return { delimiter, keywords };
}

/**
 * Parse $SPILLOVER / $SPILL / SPILL keyword value into a SpilloverMatrixData object.
 * Standard format: "<N>,<ch1>,...,<chN>,<m00>,<m01>,..."
 * When `datasetChannels` is supplied, 1-based numeric channel indices (FCS 3.0 §3.2.25,
 * e.g. Beckman Coulter Navios EX / Gallios `.lmd`) are resolved to actual `$PnN` channel names.
 */
const STRICT_FINITE_FLOAT_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
const STRICT_UNSIGNED_INT_RE = /^\d+$/;

function parseStrictUnsignedInt(raw: string | undefined, label: string): number {
  const trimmed = (raw ?? '').trim();
  if (!STRICT_UNSIGNED_INT_RE.test(trimmed)) {
    throw new Error(`Invalid ${label}: "${raw}" (expected unsigned decimal integer)`);
  }
  const v = Number(trimmed);
  if (!Number.isSafeInteger(v) || v < 0) {
    throw new Error(`Out-of-range ${label}: "${raw}"`);
  }
  return v;
}

function resolveSpilloverChannelTokens(
  tokens: readonly string[],
  datasetChannels?: readonly ChannelMeta[],
): string[] {
  if (!datasetChannels || datasetChannels.length === 0) return [...tokens];
  const exactNames = new Set(datasetChannels.map((c) => c.name));
  return tokens.map((tok) => {
    if (exactNames.has(tok)) return tok;
    if (/^\d+$/.test(tok)) {
      const idx = Number.parseInt(tok, 10);
      if (idx >= 1 && idx <= datasetChannels.length) {
        return datasetChannels[idx - 1].name;
      }
    }
    return tok;
  });
}

/**
 * Parse a rectangular spectral unmixing matrix encoded in an FCS `$SPILLOVER` / `$UNMIXING` keyword:
 * - Variant 1: `<nEndmembers>,<e1..eN>,<nDetectors>,<d1..dM>,<N*M row-major values>`
 * - Variant 2: `<nRows>,<nCols>,<r1..rR>,<c1..cC>,<R*C row-major values>` (with `nRows !== nCols`)
 * Returns `undefined` if the keyword is a standard square `N x N` spillover keyword or unrecognized.
 */
export function parseSpectralSpilloverKeyword(
  raw: string,
  sourceKeyword = '$SPILLOVER',
  datasetChannels?: readonly ChannelMeta[],
): SpectralUnmixingModel | undefined {
  const parts = raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (parts.length < 5) return undefined;
  if (!STRICT_UNSIGNED_INT_RE.test(parts[0])) return undefined;
  const n1 = Number(parts[0]);
  if (!Number.isSafeInteger(n1) || n1 <= 0) return undefined;

  // Standard square N x N -> leave to parseSpilloverKeyword
  if (parts.length === 1 + n1 + n1 * n1) return undefined;

  const parseNumericBlock = (
    startIdx: number,
    rows: number,
    cols: number,
  ): number[][] | null => {
    if (startIdx + rows * cols !== parts.length) return null;
    const mat: number[][] = [];
    let idx = startIdx;
    for (let r = 0; r < rows; r++) {
      const row: number[] = [];
      for (let c = 0; c < cols; c++) {
        const cellStr = parts[idx++];
        if (!STRICT_FINITE_FLOAT_RE.test(cellStr)) return null;
        const v = Number(cellStr);
        if (!Number.isFinite(v)) return null;
        row.push(v);
      }
      mat.push(row);
    }
    return mat;
  };

  // Variant 1: <nF>,<f1..nF>,<nD>,<d1..nD>,<nF*nD values> (supports rectangular and square N x N spectral matrices)
  if (1 + n1 < parts.length && STRICT_UNSIGNED_INT_RE.test(parts[1 + n1])) {
    const n2 = Number(parts[1 + n1]);
    if (Number.isSafeInteger(n2) && n2 > 0 && parts.length === 2 + n1 + n2 + n1 * n2) {
      const mat = parseNumericBlock(2 + n1 + n2, n1, n2);
      if (mat) {
        const names1 = resolveSpilloverChannelTokens(parts.slice(1, 1 + n1), datasetChannels);
        const names2 = resolveSpilloverChannelTokens(
          parts.slice(2 + n1, 2 + n1 + n2),
          datasetChannels,
        );
        const detectors = n2 >= n1 ? names2 : names1;
        const endmembers = n2 >= n1 ? names1 : names2;
        const signatures =
          n2 >= n1
            ? Array.from({ length: n2 }, (_, d) => Array.from({ length: n1 }, (_, f) => mat[f][d]))
            : mat;
        return buildSpectralUnmixingModel({
          id: `fcs_${sourceKeyword.replace(/[^a-z0-9]/gi, '').toLowerCase() || 'spectral'}`,
          name: `Embedded ${sourceKeyword} (${endmembers.length}x${detectors.length})`,
          detectors,
          endmembers,
          signatures,
          method: 'ols',
        });
      }
    }
  }

  // Variant 2: <nRows>,<nCols>,<r1..nR>,<c1..nC>,<nR*nC values> (supports rectangular and square N x N spectral matrices)
  if (STRICT_UNSIGNED_INT_RE.test(parts[1])) {
    const n2 = Number(parts[1]);
    if (Number.isSafeInteger(n2) && n2 > 0 && parts.length === 2 + n1 + n2 + n1 * n2) {
      const mat = parseNumericBlock(2 + n1 + n2, n1, n2);
      if (mat) {
        const rowNames = resolveSpilloverChannelTokens(parts.slice(2, 2 + n1), datasetChannels);
        const colNames = resolveSpilloverChannelTokens(
          parts.slice(2 + n1, 2 + n1 + n2),
          datasetChannels,
        );
        const detectors = n2 >= n1 ? colNames : rowNames;
        const endmembers = n2 >= n1 ? rowNames : colNames;
        const signatures =
          n2 >= n1
            ? Array.from({ length: n2 }, (_, d) => Array.from({ length: n1 }, (_, f) => mat[f][d]))
            : mat;
        return buildSpectralUnmixingModel({
          id: `fcs_${sourceKeyword.replace(/[^a-z0-9]/gi, '').toLowerCase() || 'spectral'}`,
          name: `Embedded ${sourceKeyword} (${endmembers.length}x${detectors.length})`,
          detectors,
          endmembers,
          signatures,
          method: 'ols',
        });
      }
    }
  }

  return undefined;
}

function extractBdSpectralModel(
  spillover: SpilloverMatrixData,
  getKw: (name: string) => string | undefined,
): SpectralUnmixingModel | undefined {
  const idxRaw = getKw('BDSPECTRAL IDX')?.trim();
  const namesRaw = (getKw('BDSPECTRAL UNMIXED') ?? getKw('BDSPECTRAL PROBES'))?.trim();
  if (!idxRaw || !namesRaw) return undefined;

  const rowIndices = idxRaw
    .split(',')
    .map((s) => Number.parseInt(s.trim(), 10))
    .filter((v) => Number.isSafeInteger(v) && v >= 0 && v < spillover.matrix.length);
  const endmembers = namesRaw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  const M = spillover.channels.length;
  const N = rowIndices.length;
  if (N === 0 || N >= M || endmembers.length !== N) return undefined;

  const signatures: number[][] = Array.from({ length: M }, (_, d) =>
    Array.from({ length: N }, (_, f) => spillover.matrix[rowIndices[f]][d] ?? 0),
  );
  const methodRaw = (getKw('BDSPECTRAL UNMIXING METHOD') ?? '').toUpperCase();
  const method: 'ols' | 'wls' | 'nnls' = methodRaw.includes('WLS')
    ? 'wls'
    : methodRaw.includes('NNLS')
      ? 'nnls'
      : 'ols';

  return buildSpectralUnmixingModel({
    id: 'bd_spectral_embedded',
    name: `BD Spectral (${N}x${M})`,
    detectors: spillover.channels,
    endmembers,
    signatures,
    method,
  });
}

export function parseSpilloverKeyword(
  raw: string,
  sourceKeyword: SpilloverMatrixData['sourceKeyword'] = '$SPILLOVER',
  datasetChannels?: readonly ChannelMeta[],
): SpilloverMatrixData | undefined {
  const parts = raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (parts.length < 3) return undefined;
  if (!STRICT_UNSIGNED_INT_RE.test(parts[0])) {
    throw new Error(`Corrupt ${sourceKeyword} keyword: invalid dimension "${parts[0]}"`);
  }
  const n = Number(parts[0]);
  if (!Number.isSafeInteger(n) || n <= 0) return undefined;
  const expectedSquareLen = 1 + n + n * n;
  if (parts.length !== expectedSquareLen) {
    const rectangular = parseSpectralSpilloverKeyword(raw, sourceKeyword, datasetChannels);
    if (rectangular) {
      throw new Error(
        `Rectangular ${rectangular.endmembers.length}x${rectangular.detectors.length} spectral matrix in ${sourceKeyword} cannot be parsed as a square ${n}x${n} spillover matrix; use parseSpectralSpilloverKeyword() instead.`,
      );
    }
    throw new Error(
      `Corrupt ${sourceKeyword} keyword: expected exactly ${expectedSquareLen} comma-separated tokens for ${n}x${n} matrix, got ${parts.length}`,
    );
  }

  const channels = resolveSpilloverChannelTokens(parts.slice(1, 1 + n), datasetChannels);

  const matrix: number[][] = [];
  let idx = 1 + n;
  for (let r = 0; r < n; r++) {
    const row: number[] = [];
    for (let c = 0; c < n; c++) {
      const cellStr = parts[idx++];
      if (!STRICT_FINITE_FLOAT_RE.test(cellStr)) {
        throw new Error(
          `Corrupt ${sourceKeyword} keyword: non-finite or unparseable entry "${cellStr}" at [${r}, ${c}]`,
        );
      }
      const val = Number(cellStr);
      if (!Number.isFinite(val)) {
        throw new Error(
          `Corrupt ${sourceKeyword} keyword: overflowed entry "${cellStr}" at [${r}, ${c}]`,
        );
      }
      row.push(val);
    }
    matrix.push(row);
  }
  return { channels, matrix, sourceKeyword };
}

export function formatSpilloverKeyword(spill: SpilloverMatrixData): string {
  const n = spill.channels.length;
  const flat: string[] = [String(n), ...spill.channels];
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      const v = spill.matrix[r]?.[c] ?? (r === c ? 1 : 0);
      flat.push(Number.isFinite(v) ? String(Number(v.toPrecision(12))) : r === c ? '1' : '0');
    }
  }
  return flat.join(',');
}

const CYTOF_ISOTOPE_CHANNEL_RE =
  /(?:^|[^a-z0-9])(?:\(?(?:Y89|Rh103|Pd10[24568]|Pd110|Cd106|Cd11[012346]|In11[35]|I127|Xe131|Cs133|Ba13[45678]|La139|Ce14[02]|Pr141|Nd14[234568]|Nd150|Sm14[79]|Sm15[024]|Eu15[13]|Gd15[245678]|Gd160|Tb159|Dy16[1234]|Ho165|Er16[678]|Er170|Tm169|Yb17[12346]|Lu175|Os189|Ir19[13]|Pt19[4568]|Au197|Bi209)\)?D[id]|(?:89Y|102Pd|103Rh|104Pd|105Pd|106Pd|106Cd|108Pd|110Pd|110Cd|111Cd|112Cd|113In|113Cd|114Cd|115In|116Cd|127I|131Xe|133Cs|138Ba|139La|140Ce|141Pr|142Nd|142Ce|143Nd|144Nd|145Nd|146Nd|147Sm|148Nd|149Sm|150Nd|150Sm|151Eu|152Sm|153Eu|154Sm|155Gd|156Gd|157Gd|158Gd|159Tb|160Gd|161Dy|162Dy|163Dy|164Dy|165Ho|166Er|167Er|168Er|169Tm|170Er|171Yb|172Yb|173Yb|174Yb|175Lu|176Yb|189Os|190BCKG|191Ir|193Ir|194Pt|195Pt|196Pt|198Pt|209Bi)(?:D[id]|$|[^a-z0-9]))/i;

/**
 * Auto-detect cytometry modality from FCS keywords and channel naming conventions.
 */
export function detectModality(
  keywords: Record<string, string>,
  channels: readonly ChannelMeta[],
): CytometryModality {
  const kwMap = buildKeywordLookupMap(keywords);
  const explicit = getKeywordCI(keywords, 'FLOWCYTO_MODALITY', kwMap)?.toLowerCase();
  if (
    explicit === 'conventional' ||
    explicit === 'spectral' ||
    explicit === 'cytof' ||
    explicit === 'bead' ||
    explicit === 'cell_cycle'
  ) {
    return explicit;
  }

  const cyt = (getKeywordCI(keywords, '$CYT', kwMap) ?? '').toLowerCase();
  const fil = getKeywordCI(keywords, '$FIL', kwMap) ?? '';
  const names = channels.map((c) => `${c.name} ${c.stain}`.toLowerCase());

  // 1. CyTOF / Mass Cytometry detection:
  // Handles CyTOF, CyTOF2, CyTOF XT, Helios, Fluidigm, DVS Sciences, Standard BioTools,
  // bare/parenthesized/prefixed isotopes (Ir191Di, (Ir191)Di, Marker(ElMass)Dd, 141Pr_CD45, Cd/Ce/Ba/I/Xe),
  // Event_length / Cell_length, and the Helios Gaussian quartet (Center/Offset/Width/Residual).
  const isotopeMatches = channels.filter(
    (c) =>
      /^[A-Z][a-z]?\d{2,3}D[id]$/i.test(c.name) ||
      /\([A-Z][a-z]?\d{2,3}\)D[id]$/i.test(c.name) ||
      CYTOF_ISOTOPE_CHANNEL_RE.test(c.name),
  ).length;
  const heliosGaussianCount = channels.filter((c) =>
    /^(?:center|offset|width|residual)$/i.test(c.name),
  ).length;
  if (
    /\bcytof(?:\d+|\s*xt)?\b/i.test(cyt) ||
    cyt.includes('helios') ||
    cyt.includes('fluidigm') ||
    /\bdvs(?:\s*sciences|sciences)?\b/i.test(cyt) ||
    cyt.includes('standard biotools') ||
    isotopeMatches >= 3 ||
    channels.some((c) => /^(?:event|cell)[\s_-]*length$/i.test(c.name)) ||
    heliosGaussianCount >= 3
  ) {
    return 'cytof';
  }

  // 2. Full-spectrum detection:
  // Avoids false positives on conventional wavelength-named cytometers (BD LSR II B515-A/V450-A,
  // Agilent NovoCyte Penteon UV667-A/B525-A) and Miltenyi MACSQuant Tyto (-A/-H double-counting),
  // recognizes BD FACSDiscover S8, Sony SA3800, and Sony ID7000 (355CH*-A) detectors, and never
  // tags already-unmixed spectral files as raw 'spectral'.
  const isExplicitlyUnmixed =
    getKeywordCI(keywords, 'FLOWCYTO_UNMIXED', kwMap)?.toLowerCase() === 'true' ||
    /(?:^|[\s_-])unmixed(?:$|[\s_.-])/i.test(fil);

  const cytekUniqueDets = new Set<string>();
  const sonyUniqueDets = new Set<string>();
  const bdSpectralUniqueDets = new Set<string>();
  let nonScatterFluoroCount = 0;

  for (const c of channels) {
    const base = c.name.replace(/-(?:A|H|W)$/i, '').toUpperCase();
    if (/^(?:UV|V|B|YG|R)(?:[1-9]|1\d|2[0-4])$/i.test(base)) {
      cytekUniqueDets.add(base);
    } else if (/^(?:320|355|405|488|561|637|640|808)CH\d+$/i.test(base)) {
      sonyUniqueDets.add(base);
    } else if (/^(?:UV|V|B|YG|R)\d{1,2}\s*\(\d{3}\)$/i.test(base)) {
      bdSpectralUniqueDets.add(base);
    }
    if (!isScatterOrTimeName(c.name) && !/^ratio/i.test(c.name)) {
      nonScatterFluoroCount++;
    }
  }
  const totalRawSpectralDets =
    cytekUniqueDets.size + sonyUniqueDets.size + bdSpectralUniqueDets.size;

  const isKnownConventionalCyt =
    /\b(?:lsr|lsrii|fortessa|facsaria|facscanto|facscalibur|facsverse|facscelesta|novocyte|macsquant|cytoflex|dxflex|attune|navios|gallios|moflo|cyan|accuri|stratedigm|s3)\b/i.test(
      cyt,
    ) && !cyt.includes('a5 se') && !cyt.includes('discover s8');

  const isRawDetectorOnlySpectralCyt =
    cyt.includes('aurora') || cyt.includes('northern lights') || cyt.includes('id7000');
  const isOtherSpectralCyt =
    cyt.includes('a5 se') ||
    cyt.includes('facsdiscover s8') ||
    cyt.includes('discover s8') ||
    cyt.includes('sa3800') ||
    cyt.includes('sp6800');

  if (!isExplicitlyUnmixed && !isKnownConventionalCyt) {
    if (totalRawSpectralDets >= 12) {
      return 'spectral';
    }
    if (isOtherSpectralCyt) {
      return 'spectral';
    }
    if (isRawDetectorOnlySpectralCyt) {
      // Already-unmixed Aurora / Northern Lights / ID7000 files carry fluorophore channel names
      // (e.g. BV421-A, PE-A) with 0 raw spectral detector channels -> keep 'conventional'.
      const looksUnmixed = nonScatterFluoroCount >= 4 && totalRawSpectralDets === 0;
      if (!looksUnmixed) {
        return 'spectral';
      }
    }
  }

  // 3. Multiplex bead detection (require explicit multiplex assay terms; guard CBA/J inbred mouse strain)
  const multiplexChannelPattern =
    /legendplex|cytometric[\s_-]*bead|bead-apc|reporter-pe|(?:^|[^a-z0-9])cba(?:$|[^a-z0-9])/i;
  const multiplexFilStrongPattern = /legendplex|cytometric[\s_-]*bead|bead[\s_-]*array|flex[\s_-]*set/i;
  const isCbaMouseStrain =
    /(?:^|[^a-z0-9])cba[\s_/-]*j(?=$|[^a-z0-9])|(?:^|[^a-z0-9])(?:mouse|mice|murine|spleen|splenocyt\w*|thym\w*|pbmc|liver|lung|brain|blood|bm|bone[\s_-]*marrow)(?=[^a-z0-9]).*[^a-z0-9]cba(?=$|[^a-z0-9])|(?:^|[^a-z0-9])cba(?=[^a-z0-9]).*[^a-z0-9](?:mouse|mice|murine|spleen|splenocyt\w*|thym\w*|wt|ko|het|cd[348]|cd45|t[\s_-]*cell|b[\s_-]*cell)(?=$|[^a-z0-9])/i.test(
      fil,
    );
  const filHasCba = /(?:^|[^a-z0-9])cba(?:$|[^a-z0-9])/i.test(fil) && !isCbaMouseStrain;
  if (
    names.some((n) => multiplexChannelPattern.test(n)) ||
    multiplexFilStrongPattern.test(fil) ||
    filHasCba
  ) {
    return 'bead';
  }

  // 4. Cell cycle / proliferation detection:
  // Support explicit DNA stains, PI-A/PI-H or PI-A/PI-W (and DAPI-A/H/W) pairs when not an
  // immunophenotyping/viability panel, and CFSE/CellTrace dyes even in >8-channel panels.
  const hasDnaStain = channels.some(
    (c) =>
      /(?:\bdna\b|fxcycle|vybrant[\s_-]*dye|draq5|hoechst[\s_-]*33342|\bedu\b|\bbrdu\b)/i.test(
        c.stain,
      ) && !/viab|live|dead/i.test(c.stain),
  );
  const hasDnaPair =
    (channels.some((c) => /^PI-A$/i.test(c.name) && !/viab|live|dead/i.test(c.stain)) &&
      channels.some((c) => /^PI-[HW]$/i.test(c.name))) ||
    (channels.some((c) => /^DAPI-A$/i.test(c.name) && !/viab|live|dead/i.test(c.stain)) &&
      channels.some((c) => /^DAPI-[HW]$/i.test(c.name)));
  const hasCfse = channels.some((c) =>
    /(?:^|[^a-z0-9])(?:cfse|ctv|celltrace)(?:$|[^a-z0-9])/i.test(`${c.name} ${c.stain}`),
  );
  const hasSurfaceOrViabilityMarker = channels.some((c) =>
    /(?:\b(?:viab|live|dead|annexin|7-?aad|hla-?|mhc|tcr|ly6[cg]|epcam|b220|nk1\.1)\b|\bcd\d{1,3}\b)/i.test(
      `${c.name} ${c.stain}`,
    ),
  );

  if ((hasDnaStain || hasCfse) && channels.length <= 20) {
    return 'cell_cycle';
  }
  if (hasDnaPair && !hasSurfaceOrViabilityMarker && nonScatterFluoroCount <= 4) {
    return 'cell_cycle';
  }

  return 'conventional';
}

function isScatterOrTimeName(name: string): boolean {
  return /^(?:FSC|SSC|VSSC|BSSC|405-?SSC|488-?SSC|FS|SS|Time|Event_length|Cell_length|Center|Offset|Width|Residual)/i.test(
    name,
  );
}

const MAX_FCS_CHANNELS = 4096;
const MAX_FCS_VALUES = 500_000_000;
const MAX_FCS_DATASETS = 1024;
const SUPPORTED_INT_BIT_WIDTHS = new Set([8, 16, 24, 32, 64]);

function isLikelyBinaryBlob(slice: Uint8Array, primaryDelimByte: number): boolean {
  if (slice.length >= 4) {
    // ZIP local file header / EOCD / spanned archive (e.g. Partec CyFlow Cube 8 PK\x03\x04)
    if (
      slice[0] === 0x50 &&
      slice[1] === 0x4b &&
      (slice[2] === 0x03 || slice[2] === 0x05 || slice[2] === 0x07) &&
      (slice[3] === 0x04 || slice[3] === 0x06 || slice[3] === 0x08)
    ) {
      return true;
    }
    // GZIP (\x1f\x8b) or PDF (%PDF)
    if (
      (slice[0] === 0x1f && slice[1] === 0x8b) ||
      (slice[0] === 0x25 && slice[1] === 0x50 && slice[2] === 0x44 && slice[3] === 0x46)
    ) {
      return true;
    }
  }
  const probeLen = Math.min(64, slice.length);
  let nonPrintable = 0;
  for (let i = 0; i < probeLen; i++) {
    const b = slice[i];
    if (b === primaryDelimByte || b === 0x09 || b === 0x0a || b === 0x0d) continue;
    if (b === 0x00) return true;
    if (b < 0x20 || b === 0x7f) nonPrintable++;
  }
  return probeLen > 0 && nonPrintable / probeLen > 0.15;
}

interface ParseSingleDatasetOptions {
  headerOnly?: boolean;
  filename?: string;
}

function parseSingleFcsDataset(
  bytes: Uint8Array,
  baseOffset: number,
  options: ParseSingleDatasetOptions = {},
): { dataset: FcsDataset; nextDataRel: number } {
  if (baseOffset < 0 || baseOffset + 58 > bytes.length) {
    throw new Error(`Invalid FCS header offset ${baseOffset} (file length ${bytes.length})`);
  }

  const versionStr = decodeAscii(bytes, baseOffset, baseOffset + 6).trim() as FcsVersion;
  if (!/^FCS[23]\.[012]$/.test(versionStr)) {
    throw new Error(`Unsupported or invalid FCS version header: "${versionStr}"`);
  }

  const readHeaderInt = (relStart: number, relEnd: number, label: string): number => {
    const s = decodeAscii(bytes, baseOffset + relStart, baseOffset + relEnd).trim();
    if (!s) return 0;
    return parseStrictUnsignedInt(s, `FCS HEADER ${label}`);
  };

  const beginText = readHeaderInt(10, 18, 'beginText');
  const endText = readHeaderInt(18, 26, 'endText');
  const headerBeginData = readHeaderInt(26, 34, 'beginData');
  const headerEndData = readHeaderInt(34, 42, 'endData');

  if (beginText < 58 || endText < beginText || baseOffset + endText >= bytes.length) {
    throw new Error(
      `Invalid FCS TEXT offsets [${beginText}, ${endText}] at base ${baseOffset} (length ${bytes.length})`,
    );
  }

  // MATLAB fca_writefcs / PengQiu CyTOF writer sets endText === headerBeginData;
  // do not slice 1 byte into DATA when endText equals headerBeginData.
  const textSliceEnd =
    headerBeginData > beginText && endText === headerBeginData
      ? headerBeginData
      : endText + 1;
  const { delimiter, keywords } = parseFcsTextSegment(
    bytes.subarray(baseOffset + beginText, baseOffset + textSliceEnd),
  );

  // Build O(1) case-insensitive keyword maps once to prevent O(PAR^2) scans on high-channel files
  const kwUpperToKey = new Map<string, string>();
  const kwMap = new Map<string, string>();
  for (const [k, v] of Object.entries(keywords)) {
    const upper = k.toUpperCase();
    kwUpperToKey.set(upper, k);
    kwMap.set(upper, v);
  }
  const getKw = (name: string): string | undefined => getKeywordCI(keywords, name, kwMap);

  // Merge Supplemental TEXT segment if present ($BEGINSTEXT / $ENDSTEXT)
  const rawBeginSText = getKw('$BEGINSTEXT');
  const rawEndSText = getKw('$ENDSTEXT');
  const beginSText =
    rawBeginSText !== undefined && rawBeginSText.trim().length > 0
      ? parseStrictUnsignedInt(rawBeginSText, '$BEGINSTEXT')
      : 0;
  const endSText =
    rawEndSText !== undefined && rawEndSText.trim().length > 0
      ? parseStrictUnsignedInt(rawEndSText, '$ENDSTEXT')
      : 0;
  let stextParseWarning: string | undefined;
  if ((Number.isFinite(beginSText) && beginSText > 0) || (Number.isFinite(endSText) && endSText > 0)) {
    if (
      !Number.isSafeInteger(beginSText) ||
      !Number.isSafeInteger(endSText) ||
      beginSText < 58 ||
      endSText < beginSText ||
      baseOffset + endSText >= bytes.length
    ) {
      throw new Error(
        `Invalid or truncated FCS supplemental TEXT offsets [${beginSText}, ${endSText}] at base ${baseOffset} (length ${bytes.length})`,
      );
    }
    // Skip empty 1-byte sentinels (e.g. $BEGINSTEXT=58/$ENDSTEXT=58 on Agilent NovoCyte/Penteon)
    // and identical primary-TEXT echoes (e.g. BD Accuri C6).
    const sTextLen = endSText - beginSText + 1;
    const isSameAsPrimary = beginSText === beginText && endSText === endText;
    if (sTextLen >= 3 && !isSameAsPrimary) {
      const suppSlice = bytes.subarray(baseOffset + beginSText, baseOffset + endSText + 1);
      const primaryDelimByte = delimiter.charCodeAt(0);
      const isZipVendorCfg = (getKw('P$CFGTYPE') ?? '').trim().toUpperCase() === 'ZIP';
      const skipBinarySText = isZipVendorCfg || isLikelyBinaryBlob(suppSlice, primaryDelimByte);

      if (!skipBinarySText) {
        const startsWithPrimaryDelim = suppSlice[0] === primaryDelimByte;
        const containsPrimaryDelim = startsWithPrimaryDelim || suppSlice.includes(primaryDelimByte);
        if (containsPrimaryDelim) {
          try {
            // Per FCS 3.1 §3.2.15, STEXT uses the primary TEXT delimiter (even when omitting a
            // leading delimiter as on Bio-Rad S3 / FlowIO M0_WM278_S1.fcs).
            const supp = parseFcsTextSegment(suppSlice, primaryDelimByte);
            for (const [sk, sv] of Object.entries(supp.keywords)) {
              const upper = sk.toUpperCase();
              const prevKey = kwUpperToKey.get(upper);
              if (prevKey !== undefined && prevKey !== sk) {
                delete keywords[prevKey];
              }
              Object.defineProperty(keywords, sk, {
                value: sv,
                enumerable: true,
                writable: true,
                configurable: true,
              });
              kwUpperToKey.set(upper, sk);
              kwMap.set(upper, sv);
            }
          } catch (stextErr) {
            stextParseWarning =
              stextErr instanceof Error ? stextErr.message : String(stextErr);
          }
        }
      }
    }
  }

  const rawMode = (getKw('$MODE') ?? 'L').trim().toUpperCase();
  if (rawMode !== 'L') {
    throw new Error(`Unsupported FCS $MODE "${rawMode}": only list-mode ('L') datasets are supported`);
  }

  const parRaw = getKw('$PAR');
  const totRaw = getKw('$TOT');
  const par =
    parRaw !== undefined && STRICT_UNSIGNED_INT_RE.test(parRaw.trim())
      ? Number(parRaw.trim())
      : Number.NaN;
  const tot =
    totRaw !== undefined && STRICT_UNSIGNED_INT_RE.test(totRaw.trim())
      ? Number(totRaw.trim())
      : Number.NaN;
  if (!Number.isSafeInteger(par) || par <= 0) {
    throw new Error(`Invalid or missing $PAR keyword: "${parRaw}"`);
  }
  if (par > MAX_FCS_CHANNELS) {
    throw new Error(`$PAR (${par}) exceeds maximum allowed channel count (${MAX_FCS_CHANNELS})`);
  }
  if (!Number.isSafeInteger(tot) || tot < 0) {
    throw new Error(`Invalid or missing $TOT keyword: "${totRaw}"`);
  }
  const rawNextData = getKw('$NEXTDATA');
  if (rawNextData !== undefined && rawNextData.trim().startsWith('-')) {
    throw new Error(`Invalid negative $NEXTDATA keyword: "${rawNextData}"`);
  }
  const nextDataRel =
    rawNextData !== undefined && rawNextData.trim().length > 0
      ? parseStrictUnsignedInt(rawNextData, '$NEXTDATA')
      : 0;
  if (!options.headerOnly && par * tot > MAX_FCS_VALUES) {
    throw new Error(
      `FCS dataset dimensions ($PAR=${par} x $TOT=${tot}) exceed maximum allowed value count (${MAX_FCS_VALUES})`,
    );
  }

  const rawDataType = (getKw('$DATATYPE') ?? 'F').trim().toUpperCase();
  if (rawDataType !== 'F' && rawDataType !== 'D' && rawDataType !== 'I' && rawDataType !== 'A') {
    throw new Error(`Unsupported $DATATYPE "${rawDataType}"`);
  }
  const dataType: FcsDataType = rawDataType;

  const byteOrdRaw = (getKw('$BYTEORD') ?? '1,2,3,4').trim();
  const byteOrdNorm = byteOrdRaw.replace(/\s+/g, '');
  let isLittleEndian: boolean;
  if (
    byteOrdNorm === '1,2,3,4' ||
    byteOrdNorm === '1,2' ||
    byteOrdNorm === '1,2,3,4,5,6,7,8' ||
    byteOrdNorm === '1'
  ) {
    isLittleEndian = true;
  } else if (
    byteOrdNorm === '4,3,2,1' ||
    byteOrdNorm === '2,1' ||
    byteOrdNorm === '8,7,6,5,4,3,2,1'
  ) {
    isLittleEndian = false;
  } else {
    throw new Error(`Unsupported or invalid $BYTEORD "${byteOrdRaw}"`);
  }
  const byteOrder: FcsByteOrder = isLittleEndian ? 'LE' : 'BE';

  // Build channel metadata and validate $PnDATATYPE / $PnB bit-widths BEFORE allocating columnar arrays
  const channels: ChannelMeta[] = [];
  const paramBitWidths: number[] = [];
  const paramDataTypes: FcsDataType[] = [];
  const rawRangeKeywords: Array<string | undefined> = [];
  let hasMixedDataTypes = false;
  for (let i = 1; i <= par; i++) {
    const rawName = getKw(`$P${i}N`);
    const name = rawName && rawName.trim().length > 0 ? rawName.trim() : `P${i}`;
    const stain = (getKw(`$P${i}S`) ?? '').trim();
    const rawRangeKw = getKw(`$P${i}R`);
    rawRangeKeywords.push(rawRangeKw);
    const range = Number.parseFloat(rawRangeKw ?? '262144');

    const rawPnDataType = getKw(`$P${i}DATATYPE`)?.trim().toUpperCase();
    let chDataType: FcsDataType;
    if (rawPnDataType !== undefined && rawPnDataType.length > 0) {
      if (
        rawPnDataType !== 'F' &&
        rawPnDataType !== 'D' &&
        rawPnDataType !== 'I' &&
        rawPnDataType !== 'A'
      ) {
        throw new Error(`Unsupported $P${i}DATATYPE "${rawPnDataType}"`);
      }
      chDataType = rawPnDataType;
    } else {
      chDataType = dataType;
    }
    if (chDataType !== dataType) {
      hasMixedDataTypes = true;
    }
    paramDataTypes.push(chDataType);

    const bitsKw = getKw(`$P${i}B`);
    const bitsRaw = (bitsKw ?? (chDataType === 'D' ? '64' : chDataType === 'A' ? '*' : '32')).trim();
    let bits: number;
    if (chDataType === 'A') {
      if (bitsRaw === '*') {
        bits = 0;
      } else {
        const parsedBits = Number(bitsRaw);
        if (!Number.isInteger(parsedBits) || parsedBits <= 0 || parsedBits > 1024) {
          throw new Error(`Invalid $P${i}B="${bitsRaw}" for $P${i}DATATYPE=A`);
        }
        bits = parsedBits;
      }
    } else {
      const parsedBits = Number(bitsRaw);
      if (!Number.isInteger(parsedBits) || parsedBits <= 0) {
        throw new Error(`Invalid $P${i}B="${bitsRaw}": bit width must be a positive integer`);
      }
      if (chDataType === 'F' && parsedBits !== 32) {
        throw new Error(`Unsupported $P${i}B="${bitsRaw}" for $P${i}DATATYPE=F (expected 32)`);
      }
      if (chDataType === 'D' && parsedBits !== 64) {
        throw new Error(`Unsupported $P${i}B="${bitsRaw}" for $P${i}DATATYPE=D (expected 64)`);
      }
      if (chDataType === 'I' && !SUPPORTED_INT_BIT_WIDTHS.has(parsedBits)) {
        throw new Error(
          `Unsupported $P${i}B="${bitsRaw}" for $P${i}DATATYPE=I (supported: 8, 16, 24, 32, 64)`,
        );
      }
      bits = parsedBits;
    }
    paramBitWidths.push(bits);

    const ampRaw = (getKw(`$P${i}E`) ?? '0,0').split(',');
    const f1Parsed = Number.parseFloat(ampRaw[0] ?? '0');
    const f2Parsed = Number.parseFloat(ampRaw[1] ?? '0');
    const f1 = Number.isFinite(f1Parsed) && f1Parsed >= 0 && f1Parsed <= 100 ? f1Parsed : 0;
    const f2 = Number.isFinite(f2Parsed) && f2Parsed >= 0 && f2Parsed <= 1e12 ? f2Parsed : 0;

    const gainParsed = Number.parseFloat(getKw(`$P${i}G`) ?? '1');
    const gain = Number.isFinite(gainParsed) && gainParsed > 0 && gainParsed <= 1e12 ? gainParsed : 1;
    const voltageRaw = getKw(`$P${i}V`);
    const voltage = voltageRaw !== undefined ? Number.parseFloat(voltageRaw) : undefined;
    const display = getKw(`$P${i}D`);
    const filter = getKw(`$P${i}F`);
    const exRaw = getKw(`$P${i}L`);
    const excitationNm = exRaw !== undefined ? Number.parseFloat(exRaw.split(',')[0]) : undefined;

    const label = stain && stain.toLowerCase() !== name.toLowerCase() ? `${stain} (${name})` : name;

    channels.push({
      index: i,
      name,
      stain,
      label,
      range: Number.isFinite(range) && range > 0 ? range : 262144,
      bits,
      dataType: chDataType,
      amplification: [f1, f2],
      gain,
      voltage: voltage !== undefined && Number.isFinite(voltage) ? voltage : undefined,
      display,
      filter,
      excitationNm: excitationNm !== undefined && Number.isFinite(excitationNm) ? excitationNm : undefined,
      isScatterOrTime: isScatterOrTimeName(name),
    });
  }

  const allAscii = paramDataTypes.every((t) => t === 'A');
  const anyAscii = paramDataTypes.some((t) => t === 'A');
  if (anyAscii && !allAscii) {
    throw new Error(
      'Unsupported mixed FCS $PnDATATYPE: cannot combine ASCII ("A") with binary ("F"/"D"/"I") channels',
    );
  }
  const allSameType = paramDataTypes.every((t) => t === paramDataTypes[0]);
  const effectiveHomogeneousType: FcsDataType | null = allSameType ? paramDataTypes[0] : null;
  const isBinaryLayout = !allAscii;

  let columns: Float32Array[];
  let nonFiniteValueCount = 0;
  let float64OverflowCount = 0;
  const narrowedEventCounts = new Uint32Array(par);

  if (options.headerOnly) {
    columns = [];
  } else {
    const rawKwBeginData = getKw('$BEGINDATA');
    const rawKwEndData = getKw('$ENDDATA');
    const kwBeginData =
      rawKwBeginData !== undefined && rawKwBeginData.trim().length > 0
        ? parseStrictUnsignedInt(rawKwBeginData, '$BEGINDATA')
        : 0;
    const kwEndData =
      rawKwEndData !== undefined && rawKwEndData.trim().length > 0
        ? parseStrictUnsignedInt(rawKwEndData, '$ENDDATA')
        : 0;

    const bytesPerEvent = isBinaryLayout
      ? paramBitWidths.reduce((acc, b) => acc + b / 8, 0)
      : 0;
    const requiredBinaryBytes = tot === 0 ? 0 : tot * bytesPerEvent;

    const datasetUpperBound =
      nextDataRel > 0 && baseOffset + nextDataRel <= bytes.length
        ? baseOffset + nextDataRel
        : bytes.length;

    const calcSpan = (b: number, e: number): number => {
      if (!Number.isSafeInteger(b) || b < 58 || baseOffset + b >= datasetUpperBound) return -1;
      let absE = e > 0 ? baseOffset + e + 1 : datasetUpperBound;
      if (absE === datasetUpperBound + 1) absE = datasetUpperBound;
      if (e > 0 && (e < b || absE > datasetUpperBound)) return -1;
      return absE - (baseOffset + b);
    };

    const hdrIsSentinel =
      headerBeginData === 0 ||
      headerEndData === 0 ||
      headerBeginData === 99_999_999 ||
      headerEndData === 99_999_999;
    const kwIsSentinel =
      kwBeginData === 99_999_999 || kwEndData === 99_999_999;
    const hdrOverlapsText = headerBeginData > 0 && headerBeginData < endText;
    const hdrSpan = !hdrIsSentinel ? calcSpan(headerBeginData, headerEndData) : -1;
    const kwSpan = kwBeginData > 0 && !kwIsSentinel ? calcSpan(kwBeginData, kwEndData) : -1;
    const hdrInsufficient =
      hdrSpan < 0 || (requiredBinaryBytes > 0 && hdrSpan < requiredBinaryBytes);
    const kwValid =
      kwSpan >= 0 && (requiredBinaryBytes === 0 || kwSpan >= requiredBinaryBytes);

    // P1-FC-1: Detect dual-view HEADER vs TEXT $BEGINDATA/$ENDDATA tampering when both are valid
    // non-sentinel segments and neither is the documented Beckman Coulter CyAn +46B footer shift.
    if (!hdrIsSentinel && !hdrOverlapsText && !hdrInsufficient && kwBeginData > 0 && !kwIsSentinel) {
      const beginDiff = kwBeginData !== headerBeginData;
      const endDiff =
        kwEndData > 0 &&
        headerEndData > 0 &&
        Math.abs(kwEndData - headerEndData) > 1;
      if (beginDiff || endDiff) {
        const isBeckmanCyanPlus46Quirk =
          headerBeginData === endText + 1 &&
          hdrSpan === requiredBinaryBytes &&
          kwBeginData === headerBeginData + 46;
        if (!isBeckmanCyanPlus46Quirk) {
          throw new Error(
            `FCS_HEADER_CONFLICT: Conflicting FCS HEADER DATA offsets [${headerBeginData}, ${headerEndData}] vs TEXT $BEGINDATA/$ENDDATA [${kwBeginData}, ${kwEndData}]`,
          );
        }
      }
    }

    const preferKwDataOffsets =
      hdrIsSentinel || ((hdrOverlapsText || hdrInsufficient) && kwValid);
    const beginData = preferKwDataOffsets
      ? kwBeginData > 0
        ? kwBeginData
        : headerBeginData
      : headerBeginData > 0
        ? headerBeginData
        : kwBeginData;
    const endData = preferKwDataOffsets
      ? kwEndData > 0
        ? kwEndData
        : headerEndData
      : headerEndData > 0
        ? headerEndData
        : kwEndData;

    // Validate DATA segment bounds and required byte count BEFORE allocating columnar Float32Array buffers
    let absBeginData = 0;
    let absEndData = 0;
    let availBytes = 0;

    if (tot > 0) {
      if (!Number.isSafeInteger(beginData) || beginData <= 0) {
        throw new Error(`Invalid FCS DATA start offset ${beginData}: $BEGINDATA must be > 0 when $TOT > 0`);
      }
      if (beginData < 58) {
        throw new Error(`Invalid FCS DATA start offset ${beginData}: overlaps FCS header`);
      }
      absBeginData = baseOffset + beginData;
      if (absBeginData >= datasetUpperBound) {
        throw new Error(
          `Invalid FCS DATA start offset ${absBeginData} (dataset bound ${datasetUpperBound})`,
        );
      }
      if (endData > 0) {
        if (endData < beginData) {
          throw new Error(`Invalid FCS DATA offsets [${beginData}, ${endData}]`);
        }
        absEndData = baseOffset + endData + 1;
        // Tolerate cytometers that write exclusive $ENDDATA === datasetUpperBound (off-by-1)
        if (absEndData === datasetUpperBound + 1) {
          absEndData = datasetUpperBound;
        }
        if (absEndData > datasetUpperBound) {
          throw new Error(
            `Truncated FCS DATA segment: end offset ${absEndData} exceeds dataset bound ${datasetUpperBound}`,
          );
        }
      } else {
        absEndData = datasetUpperBound;
      }

      availBytes = absEndData - absBeginData;

      if (isBinaryLayout) {
        if (availBytes < requiredBinaryBytes) {
          throw new Error(
            `Truncated FCS DATA segment (type ${hasMixedDataTypes ? 'mixed' : dataType}): expected ${requiredBinaryBytes} bytes for ${tot} events x ${par} channels, got ${availBytes}`,
          );
        }
        // P1-FC-1: Refuse downward $TOT tampering when explicit $ENDDATA/HEADER endData declares >= 1 extra whole event
        if (
          endData > 0 &&
          bytesPerEvent > 0 &&
          availBytes - requiredBinaryBytes >= bytesPerEvent
        ) {
          throw new Error(
            `FCS_DATA_SIZE_MISMATCH: Declared DATA segment [${beginData}, ${endData}] spans ${availBytes} bytes, exceeding $TOT=${tot} x ${bytesPerEvent} = ${requiredBinaryBytes} bytes by >= 1 event`,
          );
        }
      } else {
        if (availBytes <= 0) {
          throw new Error(
            `Truncated FCS DATA segment (type A): empty DATA segment for ${tot} events`,
          );
        }
      }
    }

    // Allocate strictly columnar Float32Array buffers after all bounds checks pass
    columns = Array.from({ length: par }, () => new Float32Array(tot));

    if (tot > 0) {
      if (effectiveHomogeneousType === 'F') {
        // Per FCS 3.0/3.1/3.2, $PnG applies ONLY to linear integer ($DATATYPE=I) channels, never float32
        const view = new DataView(bytes.buffer, bytes.byteOffset + absBeginData, availBytes);
        let off = 0;
        for (let e = 0; e < tot; e++) {
          for (let c = 0; c < par; c++) {
            const v = view.getFloat32(off, isLittleEndian);
            if (!Number.isFinite(v)) nonFiniteValueCount++;
            columns[c][e] = v;
            off += 4;
          }
        }
      } else if (effectiveHomogeneousType === 'D') {
        // Per FCS 3.0/3.1/3.2, $PnG applies ONLY to linear integer ($DATATYPE=I) channels, never float64
        const view = new DataView(bytes.buffer, bytes.byteOffset + absBeginData, availBytes);
        let off = 0;
        for (let e = 0; e < tot; e++) {
          for (let c = 0; c < par; c++) {
            const v64 = view.getFloat64(off, isLittleEndian);
            off += 8;
            if (!Number.isFinite(v64)) {
              nonFiniteValueCount++;
              columns[c][e] = v64;
            } else {
              const v32 = Math.fround(v64);
              if (v32 !== v64) {
                narrowedEventCounts[c]++;
              }
              if (!Number.isFinite(v32)) {
                float64OverflowCount++;
                nonFiniteValueCount++;
              }
              columns[c][e] = v32;
            }
          }
        }
      } else if (effectiveHomogeneousType === 'I') {
        const view = new DataView(bytes.buffer, bytes.byteOffset + absBeginData, availBytes);
        // Per FCS 3.1 §3.2.25, mask integer ADC data to ceil(log2($PnR)) bits whenever ceil(log2($PnR)) < $PnB
        const masks: Array<bigint | null> = channels.map((ch, c) =>
          computeIntBitmask(rawRangeKeywords[c], ch.range, ch.bits),
        );
        const invGains = channels.map((ch) =>
          ch.amplification[0] === 0 && ch.gain > 0 && ch.gain !== 1 ? 1 / ch.gain : 1,
        );
        let off = 0;
        for (let e = 0; e < tot; e++) {
          for (let c = 0; c < par; c++) {
            const bits = paramBitWidths[c];
            const mask = masks[c];
            let rawVal = 0;
            if (bits === 8) {
              rawVal = view.getUint8(off);
              off += 1;
              if (mask !== null) rawVal = (rawVal & Number(mask)) >>> 0;
            } else if (bits === 16) {
              rawVal = view.getUint16(off, isLittleEndian);
              off += 2;
              if (mask !== null) rawVal = (rawVal & Number(mask)) >>> 0;
            } else if (bits === 24) {
              rawVal = isLittleEndian
                ? view.getUint8(off) | (view.getUint8(off + 1) << 8) | (view.getUint8(off + 2) << 16)
                : (view.getUint8(off) << 16) | (view.getUint8(off + 1) << 8) | view.getUint8(off + 2);
              off += 3;
              if (mask !== null) rawVal = (rawVal & Number(mask)) >>> 0;
            } else if (bits === 32) {
              rawVal = view.getUint32(off, isLittleEndian);
              off += 4;
              if (mask !== null) rawVal = (rawVal & Number(mask)) >>> 0;
              if (rawVal > 16777216 && Math.fround(rawVal) !== rawVal) {
                narrowedEventCounts[c]++;
              }
            } else if (bits === 64) {
              let bigVal = view.getBigUint64(off, isLittleEndian);
              off += 8;
              if (mask !== null) bigVal &= mask;
              rawVal = Number(bigVal);
              if (bigVal > 16777216n && BigInt(Math.fround(rawVal)) !== bigVal) {
                narrowedEventCounts[c]++;
              }
            }
            const [f1, f2] = channels[c].amplification;
            if (f1 > 0) {
              // ISAC FCS $PnE log-decade decoding: f2 * 10^(f1 * raw / R) (f2 defaults to 1 if 0), clamped against Float32 Infinity
              const f2Eff = f2 > 0 ? f2 : 1;
              const exp = (f1 * rawVal) / channels[c].range;
              const decoded = exp > 308 ? Number.POSITIVE_INFINITY : f2Eff * Math.pow(10, exp);
              const f32Val = Math.fround(decoded);
              if (Number.isFinite(f32Val)) {
                columns[c][e] = f32Val;
              } else {
                columns[c][e] = FLOAT32_CLAMP_FINITE;
                nonFiniteValueCount++;
              }
            } else {
              columns[c][e] = invGains[c] === 1 ? rawVal : rawVal * invGains[c];
            }
          }
        }
      } else if (isBinaryLayout) {
        // FCS 3.2 §3.2.21 mixed-type binary dispatch ($PnDATATYPE combining F / D / I channels).
        // $PnR bitmasking and $PnE / $PnG scaling apply ONLY to integer ('I') channels.
        const view = new DataView(bytes.buffer, bytes.byteOffset + absBeginData, availBytes);
        const KIND_F32 = 0;
        const KIND_F64 = 1;
        const KIND_U8 = 2;
        const KIND_U16 = 3;
        const KIND_U24 = 4;
        const KIND_U32 = 5;
        const KIND_U64 = 6;
        const chKinds = new Uint8Array(par);
        const masks: Array<bigint | null> = new Array(par).fill(null);
        const invGains = new Float64Array(par);
        invGains.fill(1);
        for (let c = 0; c < par; c++) {
          const dt = paramDataTypes[c];
          const bits = paramBitWidths[c];
          if (dt === 'F') {
            chKinds[c] = KIND_F32;
          } else if (dt === 'D') {
            chKinds[c] = KIND_F64;
          } else {
            chKinds[c] =
              bits === 8
                ? KIND_U8
                : bits === 16
                  ? KIND_U16
                  : bits === 24
                    ? KIND_U24
                    : bits === 32
                      ? KIND_U32
                      : KIND_U64;
            const ch = channels[c];
            masks[c] = computeIntBitmask(rawRangeKeywords[c], ch.range, ch.bits);
            if (ch.amplification[0] === 0 && ch.gain > 0 && ch.gain !== 1) {
              invGains[c] = 1 / ch.gain;
            }
          }
        }
        let off = 0;
        for (let e = 0; e < tot; e++) {
          for (let c = 0; c < par; c++) {
            const kind = chKinds[c];
            if (kind === KIND_F32) {
              const v = view.getFloat32(off, isLittleEndian);
              off += 4;
              if (!Number.isFinite(v)) nonFiniteValueCount++;
              columns[c][e] = v;
            } else if (kind === KIND_F64) {
              const v64 = view.getFloat64(off, isLittleEndian);
              off += 8;
              if (!Number.isFinite(v64)) {
                nonFiniteValueCount++;
                columns[c][e] = v64;
              } else {
                const v32 = Math.fround(v64);
                if (v32 !== v64) {
                  narrowedEventCounts[c]++;
                }
                if (!Number.isFinite(v32)) {
                  float64OverflowCount++;
                  nonFiniteValueCount++;
                }
                columns[c][e] = v32;
              }
            } else {
              const mask = masks[c];
              let rawVal = 0;
              if (kind === KIND_U8) {
                rawVal = view.getUint8(off);
                off += 1;
                if (mask !== null) rawVal = (rawVal & Number(mask)) >>> 0;
              } else if (kind === KIND_U16) {
                rawVal = view.getUint16(off, isLittleEndian);
                off += 2;
                if (mask !== null) rawVal = (rawVal & Number(mask)) >>> 0;
              } else if (kind === KIND_U24) {
                rawVal = isLittleEndian
                  ? view.getUint8(off) | (view.getUint8(off + 1) << 8) | (view.getUint8(off + 2) << 16)
                  : (view.getUint8(off) << 16) | (view.getUint8(off + 1) << 8) | view.getUint8(off + 2);
                off += 3;
                if (mask !== null) rawVal = (rawVal & Number(mask)) >>> 0;
              } else if (kind === KIND_U32) {
                rawVal = view.getUint32(off, isLittleEndian);
                off += 4;
                if (mask !== null) rawVal = (rawVal & Number(mask)) >>> 0;
                if (rawVal > 16777216 && Math.fround(rawVal) !== rawVal) {
                  narrowedEventCounts[c]++;
                }
              } else {
                let bigVal = view.getBigUint64(off, isLittleEndian);
                off += 8;
                if (mask !== null) bigVal &= mask;
                rawVal = Number(bigVal);
                if (bigVal > 16777216n && BigInt(Math.fround(rawVal)) !== bigVal) {
                  narrowedEventCounts[c]++;
                }
              }
              const [f1, f2] = channels[c].amplification;
              if (f1 > 0) {
                const f2Eff = f2 > 0 ? f2 : 1;
                const exp = (f1 * rawVal) / channels[c].range;
                const decoded = exp > 308 ? Number.POSITIVE_INFINITY : f2Eff * Math.pow(10, exp);
                const f32Val = Math.fround(decoded);
                if (Number.isFinite(f32Val)) {
                  columns[c][e] = f32Val;
                } else {
                  columns[c][e] = FLOAT32_CLAMP_FINITE;
                  nonFiniteValueCount++;
                }
              } else {
                const invGain = invGains[c];
                columns[c][e] = invGain === 1 ? rawVal : rawVal * invGain;
              }
            }
          }
        }
      } else {
        const asciiData = decodeAscii(bytes, absBeginData, absEndData);
        const allFixed = paramBitWidths.every((b) => b > 0);
        const invGains = channels.map((ch) =>
          ch.amplification[0] === 0 && ch.gain > 0 && ch.gain !== 1 ? 1 / ch.gain : 1,
        );
        const applyAsciiScaling = (rawVal: number, c: number): number => {
          if (!Number.isFinite(rawVal)) return rawVal;
          const [f1, f2] = channels[c].amplification;
          if (f1 > 0) {
            const f2Eff = f2 > 0 ? f2 : 1;
            const exp = (f1 * rawVal) / channels[c].range;
            const decoded = exp > 308 ? Number.POSITIVE_INFINITY : f2Eff * Math.pow(10, exp);
            const f32Val = Math.fround(decoded);
            if (Number.isFinite(f32Val)) return f32Val;
            nonFiniteValueCount++;
            return FLOAT32_CLAMP_FINITE;
          }
          return invGains[c] === 1 ? rawVal : rawVal * invGains[c];
        };

        let decodedFixed = false;
        if (allFixed) {
          const rowChars = paramBitWidths.reduce((a, b) => a + b, 0);
          const compactAscii = asciiData.replace(/[\r\n]+/g, '');
          const requiredChars = tot * rowChars;
          if (compactAscii.length >= requiredChars) {
            // Honor fixed-width $PnB fields before falling back to delimited tokenization
            let pos = 0;
            let fixedOk = true;
            for (let e = 0; e < tot && fixedOk; e++) {
              for (let c = 0; c < par; c++) {
                const w = paramBitWidths[c];
                const slice = compactAscii.slice(pos, pos + w).trim();
                pos += w;
                if (slice.length === 0) {
                  fixedOk = false;
                  break;
                }
                const lower = slice.toLowerCase();
                if (lower === 'nan') {
                  columns[c][e] = Number.NaN;
                } else {
                  const v = Number(slice);
                  if (Number.isNaN(v)) {
                    fixedOk = false;
                    break;
                  }
                  columns[c][e] = applyAsciiScaling(v, c);
                }
              }
            }
            decodedFixed = fixedOk;
          }
        }

        if (!decodedFixed) {
          const trimmedAscii = asciiData.trim();
          const tokens = trimmedAscii.length > 0 ? trimmedAscii.split(/[\s,;]+/) : [];
          const expectedValues = tot * par;
          if (tokens.length < expectedValues) {
            throw new Error(
              `Truncated FCS DATA segment (type A): expected ${expectedValues} values for ${tot} events x ${par} channels, got ${tokens.length}`,
            );
          }
          let idx = 0;
          for (let e = 0; e < tot; e++) {
            for (let c = 0; c < par; c++) {
              const rawVal = parseAsciiNumber(tokens[idx++]);
              columns[c][e] = applyAsciiScaling(rawVal, c);
            }
          }
        }
      }
    }
  }

  // Parse spillover or rectangular spectral matrix if present ($SPILLOVER, $SPILL, SPILL, $UNMIXING),
  // resolving 1-based numeric channel indices and BD FACSDiscover S8 BDSPECTRAL metadata
  let spillover: SpilloverMatrixData | undefined;
  let spectralModel: SpectralUnmixingModel | undefined;
  const kwSpillover = getKw('$SPILLOVER');
  const kwSpillDollar = getKw('$SPILL');
  const kwSpillPlain = getKw('SPILL');
  const kwUnmixing = getKw('$UNMIXING');

  const parseSpillOrSpectral = (
    raw: string,
    kwName: SpilloverMatrixData['sourceKeyword'],
  ): void => {
    const rect = parseSpectralSpilloverKeyword(raw, kwName, channels);
    if (rect) {
      spectralModel = rect;
      return;
    }
    spillover = parseSpilloverKeyword(raw, kwName, channels);
  };

  if (kwSpillover) {
    parseSpillOrSpectral(kwSpillover, '$SPILLOVER');
  } else if (kwSpillDollar) {
    parseSpillOrSpectral(kwSpillDollar, '$SPILL');
  } else if (kwSpillPlain) {
    parseSpillOrSpectral(kwSpillPlain, 'SPILL');
  }

  if (!spectralModel && kwUnmixing) {
    spectralModel = parseSpectralSpilloverKeyword(kwUnmixing, '$UNMIXING', channels);
  }
  if (!spectralModel && spillover) {
    const bdSpectral = extractBdSpectralModel(spillover, getKw);
    if (bdSpectral) {
      spectralModel = bdSpectral;
      // Clear BD FACSDiscover S8's zero/identity-padded 78x78 SPILL container from dataset.spillover
      // (raw SPILL keyword remains in dataset.keywords for provenance) so downstream consumers
      // treat the file as a spectral dataset with `spectralModel` instead of broken 78x78 compensation.
      spillover = undefined;
    }
  }

  const timestepRaw = getKw('$TIMESTEP');
  const timestep =
    timestepRaw !== undefined && Number.isFinite(Number.parseFloat(timestepRaw))
      ? Number.parseFloat(timestepRaw)
      : undefined;

  const sampleName =
    getKw('$FIL')?.trim() ||
    getKw('$SMNO')?.trim() ||
    options.filename?.trim() ||
    'Untitled.fcs';

  const modality = detectModality(keywords, channels);

  if (stextParseWarning) {
    Object.defineProperty(keywords, 'FLOWCYTO_STEXT_WARNING', {
      value: stextParseWarning,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  if (nonFiniteValueCount > 0) {
    Object.defineProperty(keywords, 'FLOWCYTO_NONFINITE_VALUES', {
      value: String(nonFiniteValueCount),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  if (float64OverflowCount > 0) {
    Object.defineProperty(keywords, 'FLOWCYTO_FLOAT64_OVERFLOW_VALUES', {
      value: String(float64OverflowCount),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  const narrowedSummary: string[] = [];
  for (let c = 0; c < par; c++) {
    if (narrowedEventCounts[c] > 0) {
      narrowedSummary.push(`${channels[c].name}:${narrowedEventCounts[c]}`);
    }
  }
  if (narrowedSummary.length > 0) {
    Object.defineProperty(keywords, 'FLOWCYTO_FLOAT32_NARROWING_CHANNELS', {
      value: narrowedSummary.join(','),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }

  const dataset: FcsDataset = {
    version: versionStr,
    keywords,
    channels,
    columns,
    eventCount: tot,
    modality,
    spillover,
    ...(spectralModel ? { spectralModel } : {}),
    byteOrder,
    dataType,
    delimiter,
    timestep,
    sampleName,
  };

  return { dataset, nextDataRel };
}

function parseFcsInternal(
  input: Uint8Array | ArrayBuffer,
  options: ParseSingleDatasetOptions = {},
): FcsDataset {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const visitedOffsets = new Set<number>();
  const datasets: FcsDataset[] = [];
  let currentOffset = 0;

  for (;;) {
    visitedOffsets.add(currentOffset);
    const { dataset, nextDataRel } = parseSingleFcsDataset(bytes, currentOffset, options);
    datasets.push(dataset);

    if (nextDataRel < 0) {
      throw new Error(
        `Invalid or cyclic negative $NEXTDATA offset ${nextDataRel} at offset ${currentOffset}`,
      );
    }
    if (nextDataRel === 0) break;
    const nextAbs = currentOffset + nextDataRel;
    if (visitedOffsets.has(nextAbs)) {
      throw new Error(`Cyclic $NEXTDATA offset ${nextAbs} detected in FCS file`);
    }
    if (nextAbs < 0 || nextAbs + 58 > bytes.length) {
      if (options.headerOnly) break;
      throw new Error(
        `Truncated multi-dataset FCS: $NEXTDATA offset ${nextAbs} exceeds file length ${bytes.length}`,
      );
    }
    if (datasets.length >= MAX_FCS_DATASETS) {
      throw new Error(`FCS file exceeds maximum chained dataset limit (${MAX_FCS_DATASETS})`);
    }
    currentOffset = nextAbs;
  }

  const primary = datasets[0];
  if (datasets.length > 1) {
    primary.extraDatasets = datasets.slice(1);
  }
  return primary;
}

/**
 * Parse any FCS 2.0, 3.0, 3.1, or 3.2 binary buffer (including multi-dataset $NEXTDATA files).
 */
export function parseFcs(input: Uint8Array | ArrayBuffer): FcsDataset {
  return parseFcsInternal(input);
}

/**
 * Parse only FCS headers (TEXT, STEXT, channels, keywords, spillover, modality, eventCount,
 * and chained extraDatasets headers) WITHOUT allocating or decoding DATA Float32Array columns.
 * Returns `columns: []` and `eventCount` from `$TOT`.
 */
export function parseFcsHeaderOnly(
  bytes: Uint8Array | ArrayBuffer,
  filename?: string,
): FcsDataset {
  return parseFcsInternal(bytes, { headerOnly: true, filename });
}

export interface SubsetDatasetOptions {
  /** Optional gate display name written to the `FLOWCYTO_GATE` FCS keyword */
  gateName?: string;
  /** Optional gate ID written to the `FLOWCYTO_GATE_ID` FCS keyword */
  gateId?: string;
  /** Whether PeacoQC exclusion was applied when creating this subset */
  qcExcluded?: boolean;
  /** Optional maximum number of kept events to retain (in acquisition order) */
  maxEvents?: number;
  /** Optional override sampleName / `$FIL` keyword for the exported dataset */
  sampleName?: string;
}

/**
 * Create a new FcsDataset containing only events where `mask[e] !== 0` (or all events if
 * `mask` is null/undefined), preserving acquisition order, channel metadata, and keywords
 * while stamping FlowCyto gating/QC provenance keywords (`FLOWCYTO_GATE`, `FLOWCYTO_PARENT_TOT`).
 */
export function subsetDataset(
  dataset: FcsDataset,
  mask: Uint8Array | null | undefined,
  options: SubsetDatasetOptions = {},
): FcsDataset {
  const total = dataset.eventCount;
  if (mask && mask.length !== total) {
    throw new Error(
      `subsetDataset mask length (${mask.length}) does not match dataset eventCount (${total})`,
    );
  }
  const cap =
    options.maxEvents !== undefined && Number.isFinite(options.maxEvents)
      ? Math.max(0, Math.floor(options.maxEvents))
      : total;

  let kept = 0;
  if (mask) {
    for (let e = 0; e < total && kept < cap; e++) {
      if (mask[e] !== 0) kept++;
    }
  } else {
    kept = Math.min(total, cap);
  }

  const par = dataset.channels.length;
  const newColumns: Float32Array[] = new Array(par);
  for (let c = 0; c < par; c++) {
    const src = dataset.columns[c];
    const dst = new Float32Array(kept);
    if (mask) {
      let w = 0;
      for (let e = 0; e < total && w < kept; e++) {
        if (mask[e] !== 0) {
          dst[w++] = src[e];
        }
      }
    } else if (kept > 0) {
      dst.set(src.subarray(0, kept));
    }
    newColumns[c] = dst;
  }

  const newKeywords: Record<string, string> = { ...dataset.keywords };
  newKeywords.FLOWCYTO_EXPORTED = 'true';
  newKeywords.FLOWCYTO_PARENT_TOT = String(total);
  if (options.gateName && options.gateName.trim().length > 0) {
    newKeywords.FLOWCYTO_GATE = options.gateName.trim();
  }
  if (options.gateId && options.gateId.trim().length > 0) {
    newKeywords.FLOWCYTO_GATE_ID = options.gateId.trim();
  }
  if (options.qcExcluded) {
    newKeywords.FLOWCYTO_QC_FILTERED = 'true';
  }
  const nextSampleName =
    options.sampleName && options.sampleName.trim().length > 0
      ? options.sampleName.trim()
      : dataset.sampleName;
  if (options.sampleName && options.sampleName.trim().length > 0) {
    newKeywords.$FIL = nextSampleName;
  }

  return {
    ...dataset,
    sampleName: nextSampleName,
    eventCount: kept,
    columns: newColumns,
    keywords: newKeywords,
    extraDatasets: undefined,
  };
}

export interface WriteFcsOptions {
  version?: FcsVersion;
  dataType?: FcsDataType;
  byteOrder?: FcsByteOrder;
  delimiter?: string;
  /** Byte offset for $NEXTDATA relative to start of this dataset */
  nextDataOffset?: number;
  /** Optional event selection mask (1 = keep, 0 = exclude) for exporting gated/QC-filtered FCS files */
  mask?: Uint8Array | null;
  /** Optional gate name recorded in FLOWCYTO_GATE keyword when subsetting */
  gateName?: string;
  /** Optional gate ID recorded in FLOWCYTO_GATE_ID keyword when subsetting */
  gateId?: string;
  /** Whether PeacoQC exclusion was applied to this export */
  qcExcluded?: boolean;
  /** Optional cap on exported events */
  maxEvents?: number;
  /** Optional override sampleName / $FIL keyword */
  sampleName?: string;
}

export function formatFcsHeader(
  version: FcsVersion,
  textStart: number,
  textEnd: number,
  beginData: number,
  endData: number,
  beginAnalysis = 0,
  endAnalysis = 0,
): string {
  if (
    !Number.isSafeInteger(textStart) ||
    !Number.isSafeInteger(textEnd) ||
    textStart < 0 ||
    textEnd < 0 ||
    textStart > 99_999_999 ||
    textEnd > 99_999_999
  ) {
    throw new Error(
      `Invalid FCS HEADER TEXT offsets [${textStart}, ${textEnd}]: primary TEXT must fit within 8-digit header bounds (0..99,999,999)`,
    );
  }
  const pad8 = (n: number): string => String(n > 99_999_999 ? 0 : n).padStart(8, ' ');
  // Per FCS 3.1 §3.2.15, when DATA offsets exceed 99,999,999 bytes, BOTH header beginData and endData MUST be 0
  const dataExceedsHeader = beginData > 99_999_999 || endData > 99_999_999;
  const hdrBeginData = dataExceedsHeader ? 0 : beginData;
  const hdrEndData = dataExceedsHeader ? 0 : endData;
  const analysisExceedsHeader = beginAnalysis > 99_999_999 || endAnalysis > 99_999_999;
  const hdrBeginAnalysis = analysisExceedsHeader ? 0 : beginAnalysis;
  const hdrEndAnalysis = analysisExceedsHeader ? 0 : endAnalysis;
  return (
    version +
    '    ' +
    pad8(textStart) +
    pad8(textEnd) +
    pad8(hdrBeginData) +
    pad8(hdrEndData) +
    pad8(hdrBeginAnalysis) +
    pad8(hdrEndAnalysis)
  );
}

function serializeSingleFcs(dataset: FcsDataset, options: WriteFcsOptions = {}): Uint8Array {
  const hasFloatTransform =
    dataset.keywords.FLOWCYTO_COMPENSATED?.toLowerCase() === 'true' ||
    dataset.keywords.FLOWCYTO_UNMIXED?.toLowerCase() === 'true' ||
    Boolean(dataset.keywords.FLOWCYTO_BATCH_NORMALIZED);
  const kwUpperLookup = buildKeywordLookupMap(dataset.keywords);
  const distinctChannelDataTypes = new Set<FcsDataType>();
  for (let i = 0; i < dataset.channels.length; i++) {
    const ch = dataset.channels[i];
    const chDtRaw =
      ch.dataType ??
      kwUpperLookup.get(`$P${i + 1}DATATYPE`)?.trim().toUpperCase() ??
      (dataset.dataType ?? 'F');
    if (chDtRaw === 'F' || chDtRaw === 'D' || chDtRaw === 'I' || chDtRaw === 'A') {
      distinctChannelDataTypes.add(chDtRaw);
    }
  }
  const hasHeterogeneousChannelTypes = distinctChannelDataTypes.size > 1;
  const singleChannelType: FcsDataType | null =
    distinctChannelDataTypes.size === 1 ? ([...distinctChannelDataTypes][0] as FcsDataType) : null;
  // When every channel overrides global $DATATYPE via $PnDATATYPE (e.g. global I, all channels F/D),
  // honor the channel type and emit float32 ('F') rather than clamping to unsigned integers.
  const effectiveChannelType: FcsDataType =
    singleChannelType === 'D' && dataset.dataType !== 'D'
      ? 'F'
      : (singleChannelType ?? dataset.dataType ?? 'F');
  const defaultDataType: FcsDataType =
    hasHeterogeneousChannelTypes || (hasFloatTransform && effectiveChannelType !== 'D')
      ? 'F'
      : effectiveChannelType;
  const dataType: FcsDataType = options.dataType ?? defaultDataType;

  // Upgrade FCS2.0 headers to FCS3.1 when writing float/double data or FCS 3.x keywords so
  // external strict validators (e.g. pyreflow) do not fail with FCS2.0 ExtraKeywordErrors.
  const rawVersion: FcsVersion = options.version ?? dataset.version ?? 'FCS3.1';
  const needsFcs3Upgrade =
    options.version === undefined &&
    rawVersion === 'FCS2.0' &&
    (dataType === 'F' ||
      dataType === 'D' ||
      hasFloatTransform ||
      Boolean(dataset.spillover) ||
      kwUpperLookup.has('$SPILLOVER') ||
      kwUpperLookup.has('FLOWCYTO_APPLIED_SPILLOVER'));
  const version: FcsVersion = needsFcs3Upgrade ? 'FCS3.1' : rawVersion;

  const byteOrder: FcsByteOrder = options.byteOrder ?? dataset.byteOrder ?? 'LE';
  let delimiter = options.delimiter ?? dataset.delimiter ?? '/';
  if (delimiter === '$') {
    if (options.delimiter === '$') {
      throw new Error(
        'Invalid FCS delimiter "$": violates FCS 3.1 §3.2.5 because standard FCS keywords begin with "$"',
      );
    }
    delimiter = '/';
  }
  if (delimiter.length !== 1 || delimiter.charCodeAt(0) === 0 || delimiter.charCodeAt(0) > 127) {
    throw new Error(`FCS delimiter must be a single ASCII character (1..127), got "${delimiter}"`);
  }

  const par = dataset.channels.length;
  const tot = dataset.eventCount;
  const isLittleEndian = byteOrder === 'LE';

  // Start from ALL existing keywords to ensure lossless preservation; maintain O(1) case-insensitive index.
  // Normalize standard `$`-prefixed FCS keywords (e.g. `$p1o`, `$fil`, `$date`) to canonical UPPERCASE
  // per ISAC FCS 3.1/3.2 convention while preserving custom/vendor non-`$` keyword casing verbatim.
  const kw: Record<string, string> = {};
  const upperToKey = new Map<string, string>();
  for (const [rawKey, v] of Object.entries(dataset.keywords)) {
    const k = rawKey.startsWith('$') ? rawKey.toUpperCase() : rawKey;
    const upper = k.toUpperCase();
    const prev = upperToKey.get(upper);
    if (prev !== undefined && prev !== k) {
      delete kw[prev];
    }
    Object.defineProperty(kw, k, {
      value: v,
      enumerable: true,
      writable: true,
      configurable: true,
    });
    upperToKey.set(upper, k);
  }

  const getKw = (key: string): string | undefined => {
    if (Object.prototype.hasOwnProperty.call(kw, key)) return kw[key];
    const orig = upperToKey.get(key.toUpperCase());
    return orig !== undefined ? kw[orig] : undefined;
  };
  const deleteKw = (key: string) => {
    const upper = key.toUpperCase();
    const orig = upperToKey.get(upper);
    if (orig !== undefined) {
      delete kw[orig];
      upperToKey.delete(upper);
    }
  };
  const setKw = (key: string, val: string) => {
    const upper = key.toUpperCase();
    const orig = upperToKey.get(upper);
    if (orig !== undefined && orig !== key) {
      delete kw[orig];
    }
    Object.defineProperty(kw, key, {
      value: val,
      enumerable: true,
      writable: true,
      configurable: true,
    });
    upperToKey.set(upper, key);
  };

  // Strip all stale $P{k}* parameter keywords for k > channels.length (prevents stale detector metadata after unmixing/subsetting)
  for (const key of Object.keys(kw)) {
    const match = /^\$P(\d+)/i.exec(key);
    if (match && Number.parseInt(match[1], 10) > par) {
      deleteKw(key);
    }
  }

  // Always reset analysis offsets to 0 because writeFcs emits no ANALYSIS segment
  setKw('$BEGINANALYSIS', '0');
  setKw('$ENDANALYSIS', '0');
  setKw('$BEGINSTEXT', '0');
  setKw('$ENDSTEXT', '0');
  setKw('$DATATYPE', dataType);
  setKw('$MODE', getKw('$MODE') ?? 'L');
  setKw('$PAR', String(par));
  setKw('$TOT', String(tot));
  setKw('$NEXTDATA', String(options.nextDataOffset ?? 0));

  // Per ISAC FCS 3.0/3.1/3.2, $BYTEORD MUST be 1,2,3,4 or 4,3,2,1 (never 1,2 / 2,1 which are FCS 2.0-only).
  if (dataType === 'F' || dataType === 'D' || dataType === 'I') {
    if (
      dataType === 'I' &&
      version === 'FCS2.0' &&
      dataset.channels.every((c) => c.bits === 16)
    ) {
      const origByteOrd = getKw('$BYTEORD')?.replace(/\s+/g, '');
      if (origByteOrd === '1,2' || origByteOrd === '2,1') {
        setKw('$BYTEORD', isLittleEndian ? '1,2' : '2,1');
      } else {
        setKw('$BYTEORD', isLittleEndian ? '1,2,3,4' : '4,3,2,1');
      }
    } else {
      setKw('$BYTEORD', isLittleEndian ? '1,2,3,4' : '4,3,2,1');
    }
  } else {
    setKw('$BYTEORD', '1,2,3,4');
  }

  if (dataset.timestep !== undefined && !getKw('$TIMESTEP')) {
    setKw('$TIMESTEP', String(dataset.timestep));
  }

  // Synchronize spillover keyword with dataset.spillover:
  // - When dataset.spillover is present, clear stale aliases and emit using its original sourceKeyword.
  // - When dataset.spillover is undefined, strip stale valid spillover matrices while preserving
  //   non-matrix vendor metadata strings (e.g. Miltenyi header-only $SPILLOVER="6,FL2-A,...").
  if (dataset.spillover) {
    deleteKw('$SPILLOVER');
    deleteKw('$SPILL');
    deleteKw('SPILL');
    const spillKey = dataset.spillover.sourceKeyword ?? '$SPILLOVER';
    setKw(spillKey, formatSpilloverKeyword(dataset.spillover));
  } else if (!dataset.spectralModel) {
    for (const alias of ['$SPILLOVER', '$SPILL', 'SPILL'] as const) {
      const existing = getKw(alias);
      if (existing === undefined) continue;
      let shouldDelete = false;
      try {
        shouldDelete =
          parseSpectralSpilloverKeyword(existing, alias) !== undefined ||
          parseSpilloverKeyword(existing, alias) !== undefined;
      } catch {
        shouldDelete = false;
      }
      if (shouldDelete) {
        deleteKw(alias);
      }
    }
    if (getKw('FLOWCYTO_UNMIXED')?.toLowerCase() === 'true') {
      deleteKw('$UNMIXING');
      deleteKw('UNMIXING');
      for (const key of Object.keys(kw)) {
        if (key.toUpperCase().startsWith('BDSPECTRAL')) {
          deleteKw(key);
        }
      }
    }
  }

  // Synchronize parameter metadata keywords with dataset.channels without lossy mutations
  const hasAnyStain = dataset.channels.some((c) => Boolean(c.stain && c.stain.trim().length > 0));
  const paramBytesPerVal: number[] = [];
  for (let i = 0; i < par; i++) {
    const ch = dataset.channels[i];
    const idx = i + 1;
    setKw(`$P${idx}N`, ch.name);
    if (ch.stain && ch.stain.trim().length > 0) {
      setKw(`$P${idx}S`, ch.stain);
    } else if (!hasAnyStain) {
      // Per ISAC FCS 3.1 §3.2.4, blank keyword values use a single space " ".
      // Emitting blank $PnS when no channel carries a stain label keeps exports
      // directly readable by strict Python readers (e.g. laminlabs/readfcs) that
      // require a PnS column, while flowCore/readfcs/FlowCyto trim " " back to empty/NA.
      setKw(`$P${idx}S`, ' ');
    } else {
      deleteKw(`$P${idx}S`);
    }
    if (dataType === 'F' || dataType === 'D') {
      const outRange = computeFloatExportRange(ch, dataset.columns[i]);
      setKw(`$P${idx}R`, String(outRange));
      // Per FCS 3.1 §3.2.20 & FCS 3.2, float ('F') / double ('D') datasets MUST emit $PnE=0,0
      // and omit $PnG so external readers (FlowIO / flowCore) never double-divide gain.
      setKw(`$P${idx}E`, '0,0');
      deleteKw(`$P${idx}G`);
    } else {
      setKw(`$P${idx}R`, String(ch.range));
      const f1 = Number.isFinite(ch.amplification?.[0]) ? ch.amplification[0] : 0;
      const f2 = Number.isFinite(ch.amplification?.[1]) ? ch.amplification[1] : 0;
      setKw(`$P${idx}E`, `${f1},${f2}`);
      const gainVal = Number.isFinite(ch.gain) && ch.gain > 0 ? ch.gain : 1;
      const hadGainKw = getKw(`$P${idx}G`) !== undefined;
      if (hadGainKw || gainVal !== 1) {
        setKw(`$P${idx}G`, String(gainVal));
      }
    }
    if (ch.voltage !== undefined && Number.isFinite(ch.voltage)) {
      setKw(`$P${idx}V`, String(ch.voltage));
    } else {
      // Preserve non-numeric vendor strings (e.g. $P1V="NA"), but delete stale numeric voltages
      const existingV = getKw(`$P${idx}V`);
      if (existingV !== undefined && Number.isFinite(Number.parseFloat(existingV))) {
        deleteKw(`$P${idx}V`);
      }
    }
    if (ch.display) {
      setKw(`$P${idx}D`, ch.display);
    } else {
      deleteKw(`$P${idx}D`);
    }
    if (ch.filter) {
      setKw(`$P${idx}F`, ch.filter);
    } else {
      deleteKw(`$P${idx}F`);
    }
    if (ch.excitationNm !== undefined && Number.isFinite(ch.excitationNm)) {
      if (!getKw(`$P${idx}L`)) {
        setKw(`$P${idx}L`, String(ch.excitationNm));
      }
    } else {
      const existingL = getKw(`$P${idx}L`);
      if (existingL !== undefined && Number.isFinite(Number.parseFloat(existingL.split(',')[0]))) {
        deleteKw(`$P${idx}L`);
      }
    }

    // Strip per-channel $PnDATATYPE since writeFcs always emits a homogeneous DATA layout matching $DATATYPE
    deleteKw(`$P${idx}DATATYPE`);

    if (dataType === 'F') {
      setKw(`$P${idx}B`, '32');
      paramBytesPerVal.push(4);
    } else if (dataType === 'D') {
      setKw(`$P${idx}B`, '64');
      paramBytesPerVal.push(8);
    } else if (dataType === 'I') {
      const b = SUPPORTED_INT_BIT_WIDTHS.has(ch.bits) ? ch.bits : 16;
      setKw(`$P${idx}B`, String(b));
      paramBytesPerVal.push(b / 8);
    } else {
      setKw(`$P${idx}B`, '*');
      paramBytesPerVal.push(0);
    }
  }

  // Build DATA buffer first so its exact byte length is known
  let dataBytes: Uint8Array;
  if (dataType === 'A') {
    const writeAsciiGains = dataset.channels.map((ch) =>
      ch.amplification[0] === 0 && ch.gain > 0 && ch.gain !== 1 ? ch.gain : 1,
    );
    const parts: string[] = [];
    for (let e = 0; e < tot; e++) {
      const row: string[] = [];
      for (let c = 0; c < par; c++) {
        const val = dataset.columns[c][e];
        const ch = dataset.channels[c];
        const [f1, f2] = ch.amplification;
        let outVal = val;
        if (Number.isFinite(val)) {
          if (f1 > 0) {
            const f2Eff = f2 > 0 ? f2 : 1;
            const clamped = Math.max(f2Eff, val);
            outVal = (Math.log10(clamped / f2Eff) * ch.range) / f1;
          } else if (writeAsciiGains[c] !== 1) {
            outVal = val * writeAsciiGains[c];
          }
        }
        row.push(String(outVal));
      }
      parts.push(row.join(' '));
    }
    dataBytes = textEncoder.encode(parts.join('\n'));
  } else {
    const stride = paramBytesPerVal.reduce((a, b) => a + b, 0);
    dataBytes = new Uint8Array(tot * stride);
    const view = new DataView(dataBytes.buffer, dataBytes.byteOffset, dataBytes.byteLength);
    // Per FCS 3.0/3.1/3.2, $PnG applies ONLY to linear integer ($DATATYPE=I) channels
    const writeIntGains = dataset.channels.map((ch) =>
      ch.amplification[0] === 0 && ch.gain > 0 && ch.gain !== 1 ? ch.gain : 1,
    );
    // Precompute integer bitmask ceilings 2^ceil(log2($PnR)) - 1 matching parseFcs §3.2.25
    // so non-power-of-2 ranges (e.g. Time $PnR=11209599 -> mask 2^24-1) roundtrip losslessly
    // while power-of-2 ranges (e.g. 1024 -> 1023) still clamp without wrapping to 0.
    const intMaxCodes = dataset.channels.map((ch, c) => {
      const b = paramBytesPerVal[c];
      const bitMax = b === 1 ? 0xff : b === 2 ? 0xffff : b === 3 ? 0xffffff : 0xffffffff;
      if (Number.isFinite(ch.range) && ch.range >= 1) {
        const rounded = Math.round(ch.range);
        if (rounded === 1) return 0;
        if (ch.amplification[0] > 0) {
          return Math.min(bitMax, Math.max(0, rounded - 1));
        }
        if (Number.isSafeInteger(rounded) && rounded > 1) {
          const maskBits = ceilLog2BigInt(BigInt(rounded));
          const maskMax = maskBits < 32n ? Number((1n << maskBits) - 1n) : 0xffffffff;
          return Math.min(bitMax, maskMax);
        }
      }
      return bitMax;
    });
    const int64MaxCodes: bigint[] = dataset.channels.map((ch) => {
      const rBig = parseRangeAsBigInt(undefined, ch.range);
      if (rBig === null) return 0xffffffffffffffffn;
      if (rBig === 1n) return 0n;
      if (ch.amplification[0] > 0) {
        const logMax = rBig - 1n;
        return logMax > 0xffffffffffffffffn ? 0xffffffffffffffffn : logMax;
      }
      const maskBits = ceilLog2BigInt(rBig);
      return maskBits < 64n ? (1n << maskBits) - 1n : 0xffffffffffffffffn;
    });
    let off = 0;
    for (let e = 0; e < tot; e++) {
      for (let c = 0; c < par; c++) {
        const val = dataset.columns[c][e];
        const ch = dataset.channels[c];
        if (dataType === 'F') {
          view.setFloat32(off, val, isLittleEndian);
          off += 4;
        } else if (dataType === 'D') {
          view.setFloat64(off, val, isLittleEndian);
          off += 8;
        } else {
          const b = paramBytesPerVal[c];
          const [f1, f2] = ch.amplification;
          let rawCode: number;
          if (f1 > 0) {
            // Invert ISAC FCS $PnE log-decade scaling back to integer ADC code
            const f2Eff = f2 > 0 ? f2 : 1;
            const clamped = Math.max(f2Eff, val);
            rawCode = (Math.log10(clamped / f2Eff) * ch.range) / f1;
          } else {
            rawCode = writeIntGains[c] === 1 ? val : val * writeIntGains[c];
          }
          if (b === 8) {
            const cappedMaxBig = int64MaxCodes[c];
            let bigCode: bigint;
            if (!Number.isFinite(rawCode) || rawCode <= 0) {
              bigCode = 0n;
            } else if (rawCode >= 18446744073709551616) {
              bigCode = cappedMaxBig;
            } else {
              bigCode = BigInt(Math.round(rawCode));
              if (bigCode < 0n) bigCode = 0n;
              else if (bigCode > cappedMaxBig) bigCode = cappedMaxBig;
            }
            view.setBigUint64(off, bigCode, isLittleEndian);
          } else {
            const maxCode = intMaxCodes[c];
            const uval = Number.isFinite(rawCode)
              ? Math.max(0, Math.min(maxCode, Math.round(rawCode)))
              : 0;
            if (b === 1) {
              view.setUint8(off, uval);
            } else if (b === 2) {
              view.setUint16(off, uval, isLittleEndian);
            } else if (b === 3) {
              if (isLittleEndian) {
                view.setUint8(off, uval & 0xff);
                view.setUint8(off + 1, (uval >>> 8) & 0xff);
                view.setUint8(off + 2, (uval >>> 16) & 0xff);
              } else {
                view.setUint8(off, (uval >>> 16) & 0xff);
                view.setUint8(off + 1, (uval >>> 8) & 0xff);
                view.setUint8(off + 2, uval & 0xff);
              }
            } else {
              view.setUint32(off, uval >>> 0, isLittleEndian);
            }
          }
          off += b;
        }
      }
    }
  }

  // Coerce empty keyword values "" to " " per FCS 3.1 §3.2.4 so // is never parsed as an escaped delimiter
  for (const key of Object.keys(kw)) {
    if (key.length === 0) {
      deleteKw(key);
    } else if (kw[key] === '') {
      kw[key] = ' ';
    }
  }
  setKw('$BEGINDATA', '0');
  setKw('$ENDDATA', '0');

  // If delimiter was not explicitly requested and any key contains delimiter or any token starts with delimiter, pick a safe ASCII delimiter
  const kwKeys = Object.keys(kw);
  const allTokens = [...kwKeys, ...Object.values(kw), '$BEGINDATA', '$ENDDATA'];
  if (
    options.delimiter === undefined &&
    (kwKeys.some((k) => k.includes(delimiter)) || allTokens.some((s) => s.startsWith(delimiter)))
  ) {
    const candidates = ['/', '\x0c', '|', '\x1e', '\x1f', '!', '^', '~', '\\'];
    const completelyUnused = candidates.find((d) => allTokens.every((s) => !s.includes(d)));
    const safeStart =
      completelyUnused ??
      candidates.find(
        (d) => kwKeys.every((k) => !k.includes(d)) && allTokens.every((s) => !s.startsWith(d)),
      );
    if (safeStart) {
      delimiter = safeStart;
    }
  }

  // Use function replacer so delimiter === '$' does not trigger JS's '$$' special replacement pattern
  const escapeStr = (s: string): string => s.replaceAll(delimiter, () => delimiter + delimiter);

  const encodeTextSegment = (): Uint8Array => {
    const parts: string[] = [delimiter];
    for (const [k, v] of Object.entries(kw)) {
      const safeVal = v === '' ? ' ' : v;
      parts.push(escapeStr(k), delimiter, escapeStr(safeVal), delimiter);
    }
    return textEncoder.encode(parts.join(''));
  };

  const textStart = 256;
  let beginData = 0;
  let endData = 0;
  let textEnd = textStart;
  let textBytes: Uint8Array = new Uint8Array(0);

  if (dataBytes.length === 0) {
    setKw('$BEGINDATA', '0');
    setKw('$ENDDATA', '0');
    textBytes = encodeTextSegment();
    textEnd = textStart + textBytes.length - 1;
  } else {
    // Converge $BEGINDATA / $ENDDATA and only break after textBytes is encoded using converged offsets
    for (let pass = 0; pass < 10; pass++) {
      setKw('$BEGINDATA', String(beginData));
      setKw('$ENDDATA', String(endData));
      // Encode TEXT segment as UTF-8 so Unicode marker labels (IFN-γ, TNF-α, µL) roundtrip losslessly
      textBytes = encodeTextSegment();
      textEnd = textStart + textBytes.length - 1;
      const nextBegin = textEnd + 1;
      const nextEnd = nextBegin + dataBytes.length - 1;
      if (nextBegin === beginData && nextEnd === endData) {
        break;
      }
      beginData = nextBegin;
      endData = nextEnd;
    }
  }

  const totalLen = dataBytes.length > 0 ? beginData + dataBytes.length : textEnd + 1;
  const out = new Uint8Array(totalLen);

  const headerStr = formatFcsHeader(version, textStart, textEnd, beginData, endData, 0, 0);
  const headerBytes = textEncoder.encode(headerStr);
  out.set(headerBytes, 0);
  out.fill(0x20, headerBytes.length, textStart);
  out.set(textBytes, textStart);
  if (dataBytes.length > 0) {
    out.set(dataBytes, beginData);
  }
  return out;
}

/**
 * Serialize one FcsDataset (or a chained multi-dataset FcsDataset with extraDatasets)
 * into a lossless binary FCS file.
 */
export function writeFcs(dataset: FcsDataset, options: WriteFcsOptions = {}): Uint8Array {
  const needsSubset =
    options.mask !== undefined && options.mask !== null ||
    options.maxEvents !== undefined ||
    options.gateName !== undefined ||
    options.gateId !== undefined ||
    options.qcExcluded === true ||
    options.sampleName !== undefined;
  const targetDs = needsSubset
    ? subsetDataset(dataset, options.mask, {
        gateName: options.gateName,
        gateId: options.gateId,
        qcExcluded: options.qcExcluded,
        maxEvents: options.maxEvents,
        sampleName: options.sampleName,
      })
    : dataset;
  if (!targetDs.extraDatasets || targetDs.extraDatasets.length === 0) {
    return serializeSingleFcs(targetDs, options);
  }
  return writeMultiDatasetFcs([targetDs, ...targetDs.extraDatasets], options);
}

/**
 * Serialize multiple FcsDatasets chained via $NEXTDATA offsets (used for multi-dataset FCS & .lmd).
 */
export function writeMultiDatasetFcs(
  datasets: readonly FcsDataset[],
  options: WriteFcsOptions = {},
): Uint8Array {
  if (datasets.length === 0) {
    throw new Error('Cannot write empty multi-dataset FCS');
  }
  if (datasets.length === 1) {
    return serializeSingleFcs(datasets[0], options);
  }

  const chunks: Uint8Array[] = new Array(datasets.length);
  // Serialize from last to first so each chunk knows its exact byte size for $NEXTDATA
  for (let i = datasets.length - 1; i >= 0; i--) {
    const ds = datasets[i];
    const isLast = i === datasets.length - 1;
    if (isLast) {
      chunks[i] = serializeSingleFcs(ds, { ...options, nextDataOffset: 0 });
    } else {
      // Two passes because changing $NEXTDATA digit length can slightly shift chunk length
      let est = serializeSingleFcs(ds, { ...options, nextDataOffset: 1000 }).length;
      let chunk = serializeSingleFcs(ds, { ...options, nextDataOffset: est });
      for (let pass = 0; pass < 3 && chunk.length !== est; pass++) {
        est = chunk.length;
        chunk = serializeSingleFcs(ds, { ...options, nextDataOffset: est });
      }
      chunks[i] = chunk;
    }
  }

  const totalLen = chunks.reduce((acc, c) => acc + c.length, 0);
  const out = new Uint8Array(totalLen);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}
