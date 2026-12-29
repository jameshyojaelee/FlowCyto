const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const textEncoder = new TextEncoder();

/**
 * Incremental FIPS 180-4 SHA-256 accumulator (zero DOM / Node crypto dependencies).
 * Streams arbitrarily large byte buffers / Float32Array columns in 64-byte blocks
 * with O(1) auxiliary memory, producing bit-identical digests to `sha256Hex`.
 */
export class Sha256Hasher {
  private h0 = 0x6a09e667;
  private h1 = 0xbb67ae85;
  private h2 = 0x3c6ef372;
  private h3 = 0xa54ff53a;
  private h4 = 0x510e527f;
  private h5 = 0x9b05688c;
  private h6 = 0x1f83d9ab;
  private h7 = 0x5be0cd19;
  private readonly w = new Uint32Array(64);
  private readonly block = new Uint8Array(64);
  private readonly blockView = new DataView(this.block.buffer);
  private blockLen = 0;
  private totalBytes = 0;

  private compressBlock(view: DataView, offset: number): void {
    const w = this.w;
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 =
        ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^
        ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^
        (w[i - 15] >>> 3);
      const s1 =
        ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^
        ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^
        (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = this.h0;
    let b = this.h1;
    let c = this.h2;
    let d = this.h3;
    let e = this.h4;
    let f = this.h5;
    let g = this.h6;
    let h = this.h7;

    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    this.h0 = (this.h0 + a) >>> 0;
    this.h1 = (this.h1 + b) >>> 0;
    this.h2 = (this.h2 + c) >>> 0;
    this.h3 = (this.h3 + d) >>> 0;
    this.h4 = (this.h4 + e) >>> 0;
    this.h5 = (this.h5 + f) >>> 0;
    this.h6 = (this.h6 + g) >>> 0;
    this.h7 = (this.h7 + h) >>> 0;
  }

  update(bytes: Uint8Array): this {
    const len = bytes.length;
    if (len === 0) return this;
    this.totalBytes += len;

    let pos = 0;
    if (this.blockLen > 0) {
      const take = Math.min(64 - this.blockLen, len);
      this.block.set(bytes.subarray(0, take), this.blockLen);
      this.blockLen += take;
      pos += take;
      if (this.blockLen === 64) {
        this.compressBlock(this.blockView, 0);
        this.blockLen = 0;
      }
    }

    if (pos + 64 <= len) {
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      while (pos + 64 <= len) {
        this.compressBlock(view, pos);
        pos += 64;
      }
    }

    if (pos < len) {
      const rem = len - pos;
      this.block.set(bytes.subarray(pos), 0);
      this.blockLen = rem;
    }
    return this;
  }

  digestHex(): string {
    const bitLenHi = Math.floor(this.totalBytes / 0x20000000);
    const bitLenLo = (this.totalBytes << 3) >>> 0;

    this.block[this.blockLen++] = 0x80;
    if (this.blockLen > 56) {
      this.block.fill(0, this.blockLen, 64);
      this.compressBlock(this.blockView, 0);
      this.blockLen = 0;
    }
    this.block.fill(0, this.blockLen, 56);
    this.blockView.setUint32(56, bitLenHi, false);
    this.blockView.setUint32(60, bitLenLo, false);
    this.compressBlock(this.blockView, 0);

    return [this.h0, this.h1, this.h2, this.h3, this.h4, this.h5, this.h6, this.h7]
      .map((n) => n.toString(16).padStart(8, '0'))
      .join('');
  }
}

/**
 * Pure-TS FIPS 180-4 SHA-256 (zero DOM / Node crypto dependencies) so identical
 * digests are computed in Browser, Web Worker, CLI, and MCP Server.
 */
export function sha256Hex(input: Uint8Array | string): string {
  const bytes = typeof input === 'string' ? textEncoder.encode(input) : input;
  return new Sha256Hasher().update(bytes).digestHex();
}

/**
 * Recursive sorted-key canonical JSON serializer (preserving ±Infinity tokens)
 * so recipe fingerprints are invariant to key insertion order and formatting.
 */
export function canonicalJsonStringify(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'number') {
    if (value === Infinity) return '"Infinity"';
    if (value === -Infinity) return '"-Infinity"';
    if (Number.isNaN(value)) return 'null';
    return JSON.stringify(Object.is(value, -0) ? 0 : value);
  }
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return '[' + value.map((item) => canonicalJsonStringify(item)).join(',') + ']';
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return (
    '{' +
    keys.map((k) => `${JSON.stringify(k)}:${canonicalJsonStringify(obj[k])}`).join(',') +
    '}'
  );
}

/**
 * Deterministic SHA-256 provenance digest for a SpectralUnmixingModel's mathematical definition,
 * embedded into `FLOWCYTO_APPLIED_UNMIXING_SHA256` on unmixed FCS datasets and checked during replay.
 */
export function computeUnmixingModelFingerprint(model: {
  method: string;
  detectors: readonly string[];
  endmembers: readonly string[];
  includeAutofluorescence?: boolean;
  signatures: readonly (readonly number[])[];
  autofluorescenceSignature?: readonly number[];
}): string {
  return sha256Hex(
    canonicalJsonStringify({
      method: model.method,
      detectors: model.detectors,
      endmembers: model.endmembers,
      includeAutofluorescence: Boolean(model.includeAutofluorescence),
      signatures: model.signatures,
      autofluorescenceSignature: model.autofluorescenceSignature ?? null,
    }),
  );
}
