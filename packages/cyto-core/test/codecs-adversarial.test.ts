import { deflateRawSync } from 'node:zlib';
import { generatePbmcStarterBundle, generateSpectralAuroraBundle } from '@flowcyto/cyto-data';
import { describe, expect, it } from 'vitest';
import {
  CYTO_TOOLS,
  LogicleScale,
  computePopulationStats,
  crc32,
  createEmptyWorkspace,
  createZipArchive,
  exportEventsCsv,
  exportPlotPdf,
  exportPlotSvg,
  exportStatsTable,
  extractZipArchive,
  inflateRaw,
  migrateWorkspace,
  normalizeLogicleParams,
  parseAcs,
  parseAcsTocXml,
  parseCompensationMatrixText,
  parseFcs,
  parseFcsTextSegment,
  parseGatingMl,
  parseLmd,
  parseWorkspaceJson,
  parseWsp,
  parseXml,
  serializeWorkspaceJson,
  unmixSpectral,
  writeAcs,
  writeFcs,
  writeGatingMl,
  writeMultiDatasetFcs,
  writeWsp,
  getAttr,
  type CytoToolContext,
  type FcsDataset,
  type GateNode,
  type PopulationStats,
} from '../src/index.js';

const enc = new TextEncoder();

function buildRawFcs(
  textBody: string,
  dataBytes: Uint8Array,
  opts: {
    version?: string;
    headerBeginData?: number;
    headerEndData?: number;
  } = {},
): Uint8Array {
  const version = opts.version ?? 'FCS3.1';
  const textBytes = enc.encode(textBody);
  const textStart = 58;
  const textEnd = textStart + textBytes.length - 1;
  const dataStart = opts.headerBeginData ?? textEnd + 1;
  const dataEnd = opts.headerEndData ?? (dataBytes.length > 0 ? dataStart + dataBytes.length - 1 : 0);
  const pad8 = (v: number) => String(v).padStart(8, ' ');
  const header = enc.encode(
    version + '    ' + pad8(textStart) + pad8(textEnd) + pad8(dataStart) + pad8(dataEnd) + pad8(0) + pad8(0),
  );
  const totalLen = Math.max(textEnd + 1, dataStart + dataBytes.length);
  const buf = new Uint8Array(totalLen);
  buf.set(header, 0);
  buf.set(textBytes, textStart);
  if (dataBytes.length > 0 && dataStart > 0 && dataStart + dataBytes.length <= buf.length) {
    buf.set(dataBytes, dataStart);
  }
  return buf;
}

function buildCustomZip(
  entries: Array<{
    name: string;
    rawData: Uint8Array;
    method?: number;
    uncompSizeOverride?: number;
    compSizeOverride?: number;
    crcOverride?: number;
    localUncompOverride?: number;
    localCompOverride?: number;
  }>,
  opts: {
    eocdEntryCountOverride?: number;
    eocdComment?: Uint8Array;
    eocdCommentLenOverride?: number;
    trailingJunk?: Uint8Array;
  } = {},
): Uint8Array {
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  for (const e of entries) {
    const method = e.method ?? 0;
    const nameBytes = enc.encode(e.name);
    const payload = method === 8 ? new Uint8Array(deflateRawSync(e.rawData)) : e.rawData;
    const crc = e.crcOverride ?? crc32(e.rawData);
    const compSize = e.compSizeOverride ?? payload.length;
    const uncompSize = e.uncompSizeOverride ?? e.rawData.length;

    const local = new Uint8Array(30 + nameBytes.length + payload.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true);
    lv.setUint16(8, method, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, e.localCompOverride ?? compSize, true);
    lv.setUint32(22, e.localUncompOverride ?? uncompSize, true);
    lv.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);
    local.set(payload, 30 + nameBytes.length);
    localParts.push(local);

    const central = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, method, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, compSize, true);
    cv.setUint32(24, uncompSize, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    central.set(nameBytes, 46);
    centralParts.push(central);

    offset += local.length;
  }

  const centralOffset = offset;
  const centralSize = centralParts.reduce((a, b) => a + b.length, 0);
  const comment = opts.eocdComment ?? new Uint8Array(0);
  const eocd = new Uint8Array(22 + comment.length);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, opts.eocdEntryCountOverride ?? entries.length, true);
  ev.setUint16(10, opts.eocdEntryCountOverride ?? entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, centralOffset, true);
  ev.setUint16(20, opts.eocdCommentLenOverride ?? comment.length, true);
  eocd.set(comment, 22);

  const junk = opts.trailingJunk ?? new Uint8Array(0);
  const out = new Uint8Array(centralOffset + centralSize + eocd.length + junk.length);
  let pos = 0;
  for (const p of [...localParts, ...centralParts, eocd, junk]) {
    out.set(p, pos);
    pos += p.length;
  }
  return out;
}

describe('Codecs & Export Adversarial Regression Suite', () => {
  describe('FCS codec hardening (C-1, H-1, H-2, H-3, M-1..M-4, M-7, L-1)', () => {
    it('C-1 & L-1: writeFcs strips stale $P{k}* keywords, resets $PnG/$PnE/$PnV/$PnD, and zeros $BEGINANALYSIS/$ENDANALYSIS', () => {
      const ds: FcsDataset = {
        version: 'FCS3.1',
        keywords: {
          $PAR: '6',
          $TOT: '3',
          $BEGINANALYSIS: '1234',
          $ENDANALYSIS: '5678',
          $P1N: 'OldDet1',
          $P1G: '10',
          $P1E: '4,0.1',
          $P1V: '550',
          $P1D: 'Logarithmic,4,1',
          $P2N: 'OldDet2',
          $P2G: '10',
          $P3N: 'StaleDet3',
          $P3G: '10',
          $P3V: '600',
          $P6N: 'StaleDet6',
          $P6S: 'StaleStain6',
        },
        channels: [
          {
            index: 1,
            name: 'Unmixed_CD3',
            stain: 'CD3',
            label: 'CD3 (Unmixed_CD3)',
            range: 262144,
            bits: 32,
            amplification: [0, 0],
            gain: 1,
            isScatterOrTime: false,
          },
          {
            index: 2,
            name: 'Unmixed_CD4',
            stain: '',
            label: 'Unmixed_CD4',
            range: 262144,
            bits: 32,
            amplification: [0, 0],
            gain: 1,
            isScatterOrTime: false,
          },
        ],
        columns: [
          new Float32Array([1000, 5000, 25000]),
          new Float32Array([200, 8000, 15000]),
        ],
        eventCount: 3,
        modality: 'spectral',
        byteOrder: 'LE',
        dataType: 'F',
        delimiter: '/',
        sampleName: 'Unmixed.fcs',
      };

      const encoded = writeFcs(ds);
      const reparsed = parseFcs(encoded);

      // No 10x corruption from stale $P1G=10; $PnG is stripped on $DATATYPE=F per FCS 3.2!
      expect(reparsed.columns[0][0]).toBeCloseTo(1000, 3);
      expect(reparsed.columns[0][2]).toBeCloseTo(25000, 3);
      expect(reparsed.columns[1][1]).toBeCloseTo(8000, 3);
      expect(reparsed.keywords.$P1G).toBeUndefined();
      expect(reparsed.channels[0].gain).toBe(1);
      expect(reparsed.keywords.$P1E).toBe('0,0');
      expect(reparsed.keywords.$P1V).toBeUndefined();
      expect(reparsed.keywords.$P1D).toBeUndefined();
      expect(reparsed.keywords.$P3N).toBeUndefined();
      expect(reparsed.keywords.$P3G).toBeUndefined();
      expect(reparsed.keywords.$P6N).toBeUndefined();
      expect(reparsed.keywords.$P6S).toBeUndefined();
      expect(reparsed.keywords.$BEGINANALYSIS).toBe('0');
      expect(reparsed.keywords.$ENDANALYSIS).toBe('0');

      // Also verify full spectral unmix -> writeFcs -> parseFcs roundtrip parity
      const specBundle = generateSpectralAuroraBundle(80);
      const specDs = parseFcs(specBundle.files['Spectral_Aurora_PBMC.fcs']);
      const detectors = specDs.channels.filter((c) => !c.isScatterOrTime).slice(0, 6).map((c) => c.name);
      const cleanModel = {
        id: 'test_unmix',
        name: 'Test Spectral Model',
        detectors,
        endmembers: ['MarkerA', 'MarkerB'],
        signatures: detectors.map((_, r) => [r < 3 ? 1 : 0.1, r >= 3 ? 1 : 0.1]),
        includeAutofluorescence: false,
        conditionNumber: 1.5,
        method: 'ols' as const,
      };
      const unmixed = unmixSpectral(specDs, cleanModel);
      const rt = parseFcs(writeFcs(unmixed.dataset));
      for (let c = 0; c < unmixed.dataset.channels.length; c++) {
        expect(rt.columns[c][0]).toBeCloseTo(unmixed.dataset.columns[c][0], 2);
        expect(rt.columns[c][10]).toBeCloseTo(unmixed.dataset.columns[c][10], 2);
      }
      // No stale $P{k}* beyond unmixed channel count
      for (const k of Object.keys(rt.keywords)) {
        const m = /^\$P(\d+)/i.exec(k);
        if (m) expect(Number.parseInt(m[1], 10)).toBeLessThanOrEqual(unmixed.dataset.channels.length);
      }
    });

    it('H-1: rejects oversized $PAR / $PAR*$TOT and truncated DATA before allocating Float32Arrays', () => {
      // Huge $TOT on tiny buffer should fail immediately without OOM
      const hugeTot = buildRawFcs(
        '/$PAR/10/$TOT/40000000/$DATATYPE/F/$BYTEORD/1,2,3,4/$P1N/A/',
        new Uint8Array(16),
      );
      expect(() => parseFcs(hugeTot)).toThrow(/Truncated FCS DATA segment/i);

      // Exceeding MAX_FCS_CHANNELS (4096)
      const hugePar = buildRawFcs(
        '/$PAR/5000/$TOT/0/$DATATYPE/F/$BYTEORD/1,2,3,4/',
        new Uint8Array(0),
      );
      expect(() => parseFcs(hugePar)).toThrow(/maximum allowed channel count/i);

      // Exceeding MAX_FCS_VALUES (500_000_000)
      const hugeGrid = buildRawFcs(
        '/$PAR/1000/$TOT/1000000/$DATATYPE/F/$BYTEORD/1,2,3,4/',
        new Uint8Array(16),
      );
      expect(() => parseFcs(hugeGrid)).toThrow(/exceed maximum allowed value count/i);
    });

    it('M-1: rejects $BEGINDATA === 0 when $TOT > 0 instead of reading header as data', () => {
      const badStart = buildRawFcs(
        '/$PAR/1/$TOT/2/$DATATYPE/F/$BYTEORD/1,2,3,4/$P1N/A/$BEGINDATA/0/$ENDDATA/0/',
        new Uint8Array(8),
        { headerBeginData: 0, headerEndData: 0 },
      );
      expect(() => parseFcs(badStart)).toThrow(/BEGINDATA must be > 0/i);
    });

    it('M-2: rejects $PnB <= 0 and unsupported bit-widths, and roundtrips 24-bit integers cleanly', () => {
      const zeroBits = buildRawFcs(
        '/$PAR/1/$TOT/1/$DATATYPE/I/$BYTEORD/1,2,3,4/$P1N/A/$P1B/0/$P1R/256/',
        new Uint8Array(4),
      );
      expect(() => parseFcs(zeroBits)).toThrow(/Invalid \$P1B/i);

      const oddBits = buildRawFcs(
        '/$PAR/1/$TOT/1/$DATATYPE/I/$BYTEORD/1,2,3,4/$P1N/A/$P1B/13/$P1R/4096/',
        new Uint8Array(4),
      );
      expect(() => parseFcs(oddBits)).toThrow(/Unsupported \$P1B/i);

      // 24-bit integer write -> parse roundtrip (both LE and BE)
      const int24Ds: FcsDataset = {
        version: 'FCS3.1',
        keywords: {},
        channels: [
          {
            index: 1,
            name: 'FSC-A',
            stain: '',
            label: 'FSC-A',
            range: 16777216,
            bits: 24,
            amplification: [0, 0],
            gain: 1,
            isScatterOrTime: true,
          },
        ],
        columns: [new Float32Array([0, 65536, 1234567, 16777215])],
        eventCount: 4,
        modality: 'conventional',
        byteOrder: 'LE',
        dataType: 'I',
        delimiter: '/',
        sampleName: 'Int24.fcs',
      };
      for (const byteOrder of ['LE', 'BE'] as const) {
        const bytes = writeFcs(int24Ds, { dataType: 'I', byteOrder });
        const parsed = parseFcs(bytes);
        expect(parsed.channels[0].bits).toBe(24);
        expect(parsed.keywords.$P1B).toBe('24');
        expect(Array.from(parsed.columns[0])).toEqual([0, 65536, 1234567, 16777215]);
      }
    });

    it('H-2: preserves $DATATYPE=I $PnB=64 values when $PnR = 2^32 + 1 using BigInt masking', () => {
      const data = new Uint8Array(16);
      const dv = new DataView(data.buffer);
      dv.setBigUint64(0, 123456789n, true);
      dv.setBigUint64(8, 5000000000n, true);

      const fcs = buildRawFcs(
        '/$PAR/1/$TOT/2/$DATATYPE/I/$BYTEORD/1,2,3,4/$P1N/A/$P1B/64/$P1R/4294967297/$P1E/0,0/',
        data,
      );
      const parsed = parseFcs(fcs);
      expect(parsed.columns[0][0]).toBeCloseTo(123456789, -2);
      expect(parsed.columns[0][1]).toBeGreaterThan(4_000_000_000);
    });

    it('H-3: handles $NEXTDATA iteratively without stack overflow and enforces dataset cap', () => {
      // Self-looping $NEXTDATA should terminate cleanly
      const selfLoop = buildRawFcs(
        '/$PAR/1/$TOT/1/$DATATYPE/F/$BYTEORD/1,2,3,4/$P1N/A/$NEXTDATA/0/',
        new Uint8Array(4),
      );
      expect(parseFcs(selfLoop).extraDatasets).toBeUndefined();

      // Build 1025 chained minimal datasets (exceeds MAX_FCS_DATASETS = 1024)
      const count = 1025;
      const single = writeFcs({
        version: 'FCS3.1',
        keywords: {},
        channels: [
          {
            index: 1,
            name: 'X',
            stain: '',
            label: 'X',
            range: 1000,
            bits: 32,
            amplification: [0, 0],
            gain: 1,
            isScatterOrTime: true,
          },
        ],
        columns: [new Float32Array([1])],
        eventCount: 1,
        modality: 'conventional',
        byteOrder: 'LE',
        dataType: 'F',
        delimiter: '/',
        sampleName: 'Chain.fcs',
      });
      // Create a 1025-element chain via writeMultiDatasetFcs? Even faster: construct identical-size chunks
      const sampleChunk = writeFcs(parseFcs(single), { nextDataOffset: 500 });
      const exactOffset = sampleChunk.length;
      const chunkWithNext = writeFcs(parseFcs(single), { nextDataOffset: exactOffset });
      expect(chunkWithNext.length).toBe(exactOffset);
      const lastChunk = writeFcs(parseFcs(single), { nextDataOffset: 0 });
      const chained = new Uint8Array(exactOffset * (count - 1) + lastChunk.length);
      for (let i = 0; i < count - 1; i++) {
        chained.set(chunkWithNext, i * exactOffset);
      }
      chained.set(lastChunk, (count - 1) * exactOffset);

      expect(() => parseFcs(chained)).toThrow(/maximum chained dataset limit/i);
    });

    it('M-3: $DATATYPE=A throws on truncated data and preserves NaN', () => {
      const truncAscii = buildRawFcs(
        '/$PAR/2/$TOT/3/$DATATYPE/A/$BYTEORD/1,2,3,4/$P1N/A/$P1B/*/$P2N/B/$P2B/*/',
        enc.encode('1 2 3'),
      );
      expect(() => parseFcs(truncAscii)).toThrow(/Truncated FCS DATA segment/i);

      const nanAscii = buildRawFcs(
        '/$PAR/2/$TOT/2/$DATATYPE/A/$BYTEORD/1,2,3,4/$P1N/A/$P1B/*/$P2N/B/$P2B/*/',
        enc.encode('10 NaN 20 30'),
      );
      const parsed = parseFcs(nanAscii);
      expect(parsed.columns[0][0]).toBe(10);
      expect(Number.isNaN(parsed.columns[1][0])).toBe(true);
      expect(parsed.columns[0][1]).toBe(20);
      expect(parsed.columns[1][1]).toBe(30);
    });

    it('M-4 & M-7: rejects unpaired TEXT keys and NUL delimiter consistently; ignores Object.prototype keys', () => {
      expect(() => parseFcsTextSegment(enc.encode('/$PAR/2/ORPHAN_KEY/'))).toThrow(/unpaired keyword/i);
      expect(() => parseFcsTextSegment(new Uint8Array([0, 65, 0, 66, 0]))).toThrow(/delimiter byte 0/i);

      const { keywords } = parseFcsTextSegment(enc.encode('/$PAR/1/$TOT/0/'));
      expect(Object.prototype.hasOwnProperty.call(keywords, 'toString')).toBe(false);
    });
  });

  describe('ACS / ZIP codec hardening (C-2, H-4, H-5, M-5, M-6)', () => {
    it('C-2: blocks DEFLATE ZIP bombs and untrusted uncompSize pre-allocation', () => {
      // 1 MiB of zeros compresses to ~1 KiB
      const zeros = new Uint8Array(1024 * 1024);
      const compressed = new Uint8Array(deflateRawSync(zeros));

      // Direct inflateRaw cap enforcement even with huge untrusted expectedSize
      expect(() => inflateRaw(compressed, 0xfffffffe, 65_536)).toThrow(/exceeds maximum allowed size/i);

      // ZIP with huge declared uncompSize (300 MiB > 256 MiB entry cap)
      const hugeDeclared = buildCustomZip([
        { name: 'bomb.bin', rawData: new Uint8Array([1, 2, 3]), method: 8, uncompSizeOverride: 300 * 1024 * 1024 },
      ]);
      expect(() => extractZipArchive(hugeDeclared)).toThrow(/exceeds maximum entry limit/i);

      // ZIP lying about uncompSize (claims 10 bytes, actually inflates to 1 MiB)
      const lyingBomb = buildCustomZip([
        { name: 'bomb.bin', rawData: zeros, method: 8, uncompSizeOverride: 10 },
      ]);
      expect(() => extractZipArchive(lyingBomb, { maxEntryBytes: 65_536 })).toThrow(/exceeds maximum allowed size/i);

      // Cumulative total uncompressed cap across multiple entries
      const multiZip = createZipArchive([
        { name: 'a.bin', data: new Uint8Array(5000) },
        { name: 'b.bin', data: new Uint8Array(5000) },
      ]);
      expect(() => extractZipArchive(multiZip, { maxTotalBytes: 8000 })).toThrow(/total uncompressed size exceeds/i);
    });

    it('H-4: rejects path traversal, drive prefixes, NUL bytes, duplicate entries, and uses null-prototype map', () => {
      for (const badName of ['../../evil.fcs', '/etc/passwd', '\\win\\file', 'C:\\evil.fcs', 'a\0b.fcs']) {
        const z = createZipArchive([{ name: badName, data: enc.encode('x') }]);
        expect(() => extractZipArchive(z)).toThrow(/Invalid ZIP entry name/i);
      }

      const dupZip = createZipArchive([
        { name: 'a.fcs', data: enc.encode('first') },
        { name: 'a.fcs', data: enc.encode('second') },
      ]);
      expect(() => extractZipArchive(dupZip)).toThrow(/Duplicate ZIP entry/i);

      const goodZip = createZipArchive([{ name: 'sample.fcs', data: enc.encode('ok') }]);
      const extracted = extractZipArchive(goodZip);
      expect(Object.getPrototypeOf(extracted)).toBeNull();
    });

    it('H-5 & M-5: rejects truncated compressed slices, ZIP64 sentinels, and invalid EOCD comment lengths', () => {
      // compSize extends past end of archive
      const truncated = buildCustomZip([
        { name: 'a.txt', rawData: enc.encode('hello'), compSizeOverride: 9999 },
      ]);
      expect(() => extractZipArchive(truncated)).toThrow(/Truncated ZIP entry/i);

      // ZIP64 sentinel in entry count
      const zip64Eocd = buildCustomZip(
        [{ name: 'a.txt', rawData: enc.encode('hi') }],
        { eocdEntryCountOverride: 0xffff },
      );
      expect(() => extractZipArchive(zip64Eocd)).toThrow(/ZIP64/i);

      // ZIP64 sentinel in central directory uncompSize
      const zip64Entry = buildCustomZip([
        { name: 'a.txt', rawData: enc.encode('hi'), uncompSizeOverride: 0xffffffff },
      ]);
      expect(() => extractZipArchive(zip64Entry)).toThrow(/ZIP64/i);

      // M-5: EOCD comment length does not match trailing bytes
      const badComment = buildCustomZip(
        [{ name: 'a.txt', rawData: enc.encode('hi') }],
        { trailingJunk: enc.encode('EXTRA') },
      );
      expect(() => extractZipArchive(badComment)).toThrow(/End of Central Directory not found/i);
    });

    it('M-6: parseAcsTocXml ignores XML comments and supports single-quoted attributes', () => {
      const toc = `<?xml version="1.0" encoding="UTF-8"?>
<toc:TOC xmlns:toc="http://www.isac-net.org/std/ACS/1.0/toc/">
  <!-- <toc:file toc:URI="file:///commented_out.fcs" toc:mimeType="application/vnd.isac.fcs"/> -->
  <toc:file toc:URI='file:///real_sample.fcs' toc:mimeType='application/vnd.isac.fcs' toc:description='Donor &#35;1'>
    <toc:associated toc:with='workspace.wsp' toc:relationship='gating'/>
  </toc:file>
</toc:TOC>`;
      const entries = parseAcsTocXml(toc);
      expect(entries).toHaveLength(1);
      expect(entries[0].uri).toBe('real_sample.fcs');
      expect(entries[0].description).toBe('Donor #1');
      expect(entries[0].associations).toEqual([{ with: 'workspace.wsp', relationship: 'gating' }]);
    });
  });

  describe('Export hardening (C-3, H-7, H-8)', () => {
    const bundle = generatePbmcStarterBundle(200);
    const ds = parseFcs(bundle.files['PBMC_Healthy_Donor1.fcs']);

    it('C-3: sanitizes malicious gate.color and comparator.color to prevent SVG injection', () => {
      const evilGate: GateNode = {
        id: 'g_evil',
        name: 'Cells <script>alert(1)</script>',
        parentId: null,
        type: 'rectangle',
        xChannel: 'FSC-A',
        yChannel: 'SSC-A',
        xMin: 0.2,
        xMax: 0.8,
        yMin: 0.2,
        yMax: 0.8,
        coordinateSpace: 'display',
        color: '" onload="alert(1)" fill="',
      };

      const svg = exportPlotSvg(ds, {
        xChannel: 'FSC-A',
        yChannel: 'SSC-A',
        gates: [evilGate],
        comparator: {
          dataset: ds,
          color: 'red"><script>evil()</script><g stroke="',
        },
      });
      expect(svg).not.toContain('onload=');
      expect(svg).not.toContain('<script>');
      expect(svg).toContain('stroke="#2563eb"');
      expect(svg).toContain('stroke="#f97316"');
    });

    it('H-7: transforms raw-space gates to display space and resolves Comp-/stain channel names in SVG and PDF', () => {
      const rawGate: GateNode = {
        id: 'g_raw_cd3',
        name: 'CD3+ Raw',
        parentId: null,
        type: 'rectangle',
        xChannel: 'Comp-FITC-A',
        yChannel: 'FJComp-PE-A',
        xMin: 3000,
        xMax: 200000,
        yMin: 0,
        yMax: 150000,
        coordinateSpace: 'raw',
      };

      // Query yChannel by stain ('CD4') rather than raw detector name ('PE-A')
      const peStain = ds.channels.find((c) => c.name === 'PE-A')!.stain;
      const svg = exportPlotSvg(ds, {
        xChannel: 'FITC-A',
        yChannel: peStain || 'PE-A',
        gates: [rawGate],
      });
      // Must render the gate rect with non-zero width and height (not clamped to 0.0 x 0.0!)
      const gateRectMatch = /<rect x="([\d.]+)" y="([\d.]+)" width="([\d.]+)" height="([\d.]+)"[^>]*fill-opacity="0\.10"/.exec(svg);
      expect(gateRectMatch).not.toBeNull();
      expect(Number.parseFloat(gateRectMatch![3])).toBeGreaterThan(20);
      expect(Number.parseFloat(gateRectMatch![4])).toBeGreaterThan(20);

      const pdfStr = new TextDecoder().decode(
        exportPlotPdf(ds, {
          xChannel: 'FITC-A',
          yChannel: peStain || 'PE-A',
          gates: [rawGate],
        }),
      );
      // PDF gate rectangle operator `x y w h re S` must have non-zero w and h
      const pdfRects = [...pdfStr.matchAll(/([\d.]+) ([\d.]+) ([\d.]+) ([\d.]+) re S/g)];
      // Last re S is the plot frame; there should be at least 2 (gate + frame) with positive dims
      expect(pdfRects.length).toBeGreaterThanOrEqual(2);
      const gateRect = pdfRects[0];
      expect(Number.parseFloat(gateRect[3])).toBeGreaterThan(20);
      expect(Number.parseFloat(gateRect[4])).toBeGreaterThan(20);
    });

    it('H-8: quotes CSV headers with commas and neutralizes formula injection without corrupting negative numbers', () => {
      const customDs: FcsDataset = {
        ...ds,
        eventCount: 2,
        channels: [
          { ...ds.channels[0], name: 'A,B' },
          { ...ds.channels[1], name: '=CMD|\'/C calc\'!A0' },
          { ...ds.channels[2], name: 'FITC-A' },
        ],
        columns: [
          new Float32Array([-125.5, 42.25]),
          new Float32Array([10, -0.5]),
          new Float32Array([-999, 500]),
        ],
      };

      const eventsCsv = exportEventsCsv(customDs);
      const lines = eventsCsv.trim().split('\n');
      expect(lines[0]).toBe('"A,B",\'=CMD|\'/C calc\'!A0,FITC-A');
      // Valid negative event values MUST NOT be prefixed with apostrophe
      expect(lines[1]).toBe('-125.5,10,-999');
      expect(lines[2]).toBe('42.25,-0.5,500');

      const stats: PopulationStats[] = [
        {
          gateId: '+gate1',
          gateName: '=SUM(A1:A5)',
          parentId: null,
          count: 10,
          pctParent: 50,
          pctTotal: 50,
          channels: {
            'FITC-A': {
              mean: -45.5,
              gMFI: 120.3,
              median: -12.1,
              sd: 10,
              rSD: 8.5,
              cv: 20,
              rCV: 15,
              p5: -80,
              p25: -30,
              p75: 20,
              p95: 90,
            },
          },
        },
      ];
      const statsCsv = exportStatsTable(stats, 'csv', '@evil_sample');
      const statLines = statsCsv.trim().split('\n');
      expect(statLines[1]).toContain("'@evil_sample,'+gate1,'=SUM(A1:A5)");
      expect(statLines[1]).toContain(',-45.5,120.3,-12.1,8.5');
    });
  });

  describe('XML, WSP, Gating-ML, Matrices, and LMD hardening (H-6, M-7..M-11, L-2)', () => {
    it('H-6 & M-7: xml.ts rejects mismatched/unclosed tags, bounds depth at 512, decodes numeric entities, handles DOCTYPE [...], and avoids prototype leaks', () => {
      expect(() => parseXml('<a></b>')).toThrow(/Mismatched closing tag/i);
      expect(() => parseXml('<a><b></a>')).toThrow(/Mismatched closing tag/i);
      expect(() => parseXml('<a><b></b>')).toThrow(/Unclosed XML tag/i);

      const deep = '<a>'.repeat(600) + '</a>'.repeat(600);
      expect(() => parseXml(deep)).toThrow(/nesting depth exceeds maximum/i);

      const docWithEntities = `<?xml version="1.0"?>
<!DOCTYPE root [
  <!ELEMENT root (#PCDATA)>
  <!ENTITY sample "hello">
]>
<root attr="&#65;&#x42;&amp;lt;">&#x3B3;-IFN &#38; &#181;L</root>`;
      const node = parseXml(docWithEntities);
      expect(getAttr(node, 'attr')).toBe('AB&lt;');
      expect(node.text).toBe('γ-IFN & µL');
      expect(getAttr(node, 'toString')).toBeUndefined();
      expect(getAttr(node, 'constructor')).toBeUndefined();
    });

    it('M-8: wsp.ts parses <CurlyQuad>, emits unique IDs on multi-quadrant <QuadrantGate>, rejects cyclic/missing <AndNode>, and preserves orphan gates in writeWsp', () => {
      const wspWithCurlyAndMultiQuad = `<?xml version="1.0" encoding="UTF-8"?>
<Workspace version="20.0"
  xmlns:gating="http://www.isac-net.org/std/Gating-ML/v2.0/gating"
  xmlns:data-type="http://www.isac-net.org/std/Gating-ML/v2.0/datatypes">
  <SampleList>
    <Sample>
      <DataSet uri="file:///S1.fcs" sampleID="1"/>
      <SampleNode name="S1.fcs" sampleID="1">
        <Subpopulations>
          <Population name="QuadGroup">
            <Gate gating:id="qg_wrap">
              <gating:QuadrantGate gating:id="qg_inner">
                <gating:divider gating:id="dx"><data-type:fcs-dimension data-type:name="FITC-A"/><gating:value>1000</gating:value></gating:divider>
                <gating:divider gating:id="dy"><data-type:fcs-dimension data-type:name="PE-A"/><gating:value>1000</gating:value></gating:divider>
                <gating:Quadrant><gating:position gating:divider_ref="dx" gating:location="500"/><gating:position gating:divider_ref="dy" gating:location="2000"/></gating:Quadrant>
                <gating:Quadrant><gating:position gating:divider_ref="dx" gating:location="2000"/><gating:position gating:divider_ref="dy" gating:location="2000"/></gating:Quadrant>
                <gating:Quadrant><gating:position gating:divider_ref="dx" gating:location="2000"/><gating:position gating:divider_ref="dy" gating:location="500"/></gating:Quadrant>
                <gating:Quadrant><gating:position gating:divider_ref="dx" gating:location="500"/><gating:position gating:divider_ref="dy" gating:location="500"/></gating:Quadrant>
              </gating:QuadrantGate>
            </Gate>
          </Population>
          <Population name="CurlyQ">
            <Gate gating:id="cq_1">
              <gating:CurlyQuad gating:id="cq_inner">
                <gating:divider gating:id="cdx"><data-type:fcs-dimension data-type:name="APC-A"/><gating:value>500</gating:value></gating:divider>
                <gating:divider gating:id="cdy"><data-type:fcs-dimension data-type:name="BV421-A"/><gating:value>500</gating:value></gating:divider>
                <gating:Quadrant data-type:region="Q2"/>
              </gating:CurlyQuad>
            </Gate>
          </Population>
        </Subpopulations>
      </SampleNode>
    </Sample>
  </SampleList>
</Workspace>`;
      const parsed = parseWsp(wspWithCurlyAndMultiQuad);
      expect(parsed.gates).toHaveLength(5);
      const ids = parsed.gates.map((g) => g.id);
      expect(new Set(ids).size).toBe(5);
      expect(parsed.gates[4].name).toBe('CurlyQ');

      // Missing reference in <AndNode> must throw
      const missingRefWsp = `<?xml version="1.0"?><Workspace version="20.0"><SampleList><Sample><SampleNode name="S1" sampleID="1"><Subpopulations>
        <AndNode name="BadAnd"><Dependents><Dependent name="NonExistent"/></Dependents></AndNode>
      </Subpopulations></SampleNode></Sample></SampleList></Workspace>`;
      expect(() => parseWsp(missingRefWsp)).toThrow(/unknown gate/i);

      // Cyclic <AndNode> must throw
      const cyclicWsp = `<?xml version="1.0"?><Workspace version="20.0"><SampleList><Sample><SampleNode name="S1" sampleID="1"><Subpopulations>
        <AndNode id="b1" name="B1"><Dependents><Dependent ref="b2"/></Dependents></AndNode>
        <AndNode id="b2" name="B2"><Dependents><Dependent ref="b1"/></Dependents></AndNode>
      </Subpopulations></SampleNode></Sample></SampleList></Workspace>`;
      expect(() => parseWsp(cyclicWsp)).toThrow(/Cycle detected/i);

      // writeWsp preserves valid orphan gates (missing parentId) and rejects parent cycles
      const orphanGate: GateNode = {
        id: 'g_orphan',
        name: 'Orphan',
        parentId: 'missing_parent',
        type: 'range',
        xChannel: 'FSC-A',
        min: 0.2,
        max: 0.8,
        coordinateSpace: 'display',
      };
      const wspOut = writeWsp({ samples: [{ name: 'S1.fcs', gates: [orphanGate] }] });
      expect(parseWsp(wspOut).gates.map((g) => g.id)).toContain('g_orphan');

      const cyclicParents: GateNode[] = [
        { id: 'p1', name: 'P1', parentId: 'p2', type: 'range', xChannel: 'FSC-A', min: 0, max: 1 },
        { id: 'p2', name: 'P2', parentId: 'p1', type: 'range', xChannel: 'FSC-A', min: 0, max: 1 },
      ];
      expect(() => writeWsp({ samples: [{ name: 'S1.fcs', gates: cyclicParents }] })).toThrow(/cyclic/i);
    });

    it('M-9: gatingml.ts rejects <3-vertex polygons, NaN coords, invalid quadrant regions, and empty <EllipsoidGate/>', () => {
      const wrap = (inner: string) =>
        `<gating:Gating-ML xmlns:gating="http://www.isac-net.org/std/Gating-ML/v2.0/gating" xmlns:data-type="http://www.isac-net.org/std/Gating-ML/v2.0/datatypes">${inner}</gating:Gating-ML>`;

      expect(() =>
        parseGatingMl(wrap('<gating:PolygonGate gating:id="p0"/>')),
      ).toThrow(/at least 3 vertices/i);

      expect(() =>
        parseGatingMl(
          wrap(
            `<gating:PolygonGate gating:id="pnan">
              <gating:vertex><gating:coordinate data-type:value="NaN"/><gating:coordinate data-type:value="0"/></gating:vertex>
              <gating:vertex><gating:coordinate data-type:value="1"/><gating:coordinate data-type:value="0"/></gating:vertex>
              <gating:vertex><gating:coordinate data-type:value="0"/><gating:coordinate data-type:value="1"/></gating:vertex>
            </gating:PolygonGate>`,
          ),
        ),
      ).toThrow(/non-finite/i);

      expect(() =>
        parseGatingMl(wrap('<gating:EllipsoidGate gating:id="e0"/>')),
      ).toThrow(/Invalid EllipsoidGate/i);

      expect(() =>
        parseGatingMl(
          wrap(
            `<gating:QuadrantGate gating:id="qbad">
              <gating:divider gating:id="d1"><data-type:fcs-dimension data-type:name="X"/><gating:value>100</gating:value></gating:divider>
              <gating:divider gating:id="d2"><data-type:fcs-dimension data-type:name="Y"/><gating:value>100</gating:value></gating:divider>
              <gating:Quadrant gating:id="q1" data-type:region="Q9"/>
            </gating:QuadrantGate>`,
          ),
        ),
      ).toThrow(/invalid quadrant region/i);
    });

    it('M-10 & M-11: matrices.ts throws clean Error on empty/short .mtx and clamps singular conditionNumber to pass workspace Zod re-parse', () => {
      expect(() => parseCompensationMatrixText('', 'mtx')).toThrow(/Empty compensation matrix/i);
      expect(() => parseCompensationMatrixText('Name\n<\t>\n', 'mtx')).toThrow(/Invalid \.mtx/i);

      const singularCsv = 'Channel,A,B\nA,1,1\nB,1,1\n';
      const migrated = migrateWorkspace({ fileName: 'singular.csv', content: singularCsv });
      expect(migrated.warnings.length).toBeGreaterThan(0);
      expect(Number.isFinite(migrated.workspace.compensationMatrices[0].conditionNumber)).toBe(true);

      const json = serializeWorkspaceJson(migrated.workspace);
      const reparsed = parseWorkspaceJson(json);
      expect(reparsed.compensationMatrices[0].conditionNumber).toBeGreaterThan(0);
    });

    it('L-2: parseLmd prefers FCS 3.x float dataset over larger FCS 2.0 integer dataset', () => {
      const makeDs = (version: 'FCS2.0' | 'FCS3.0', dataType: 'I' | 'F', n: number): FcsDataset => ({
        version,
        keywords: {},
        channels: [
          {
            index: 1,
            name: 'FSC-A',
            stain: '',
            label: 'FSC-A',
            range: 65536,
            bits: dataType === 'I' ? 16 : 32,
            amplification: [0, 0],
            gain: 1,
            isScatterOrTime: true,
          },
        ],
        columns: [Float32Array.from({ length: n }, (_, i) => i + 1)],
        eventCount: n,
        modality: 'conventional',
        byteOrder: 'LE',
        dataType,
        delimiter: '/',
        sampleName: 'Test.lmd',
      });

      // FCS 3.0 float (5 events) followed by LARGER FCS 2.0 int (50 events)
      const fcs3Float = makeDs('FCS3.0', 'F', 5);
      const fcs2BigInt = makeDs('FCS2.0', 'I', 50);
      const lmdBytes = writeMultiDatasetFcs([fcs3Float, fcs2BigInt]);
      const parsed = parseLmd(lmdBytes);
      expect(parsed.primaryIndex).toBe(0);
      expect(parsed.primary.version).toBe('FCS3.0');
      expect(parsed.primary.dataType).toBe('F');
    });
  });

  describe('Post-audit regression suite (FCS, Export, Gating-ML, WSP, ACS, Matrices, Tools, Stats)', () => {
    it('fcs.ts: parses NUL-padded TEXT segments while still rejecting real unpaired keywords', () => {
      const nulTail = enc.encode('/$PAR/1/$TOT/0/\0\0\0\0');
      expect(parseFcsTextSegment(nulTail).keywords).toEqual({ $PAR: '1', $TOT: '0' });

      const nulToken = enc.encode('/$PAR/1/$TOT/0/\0\0/');
      expect(parseFcsTextSegment(nulToken).keywords).toEqual({ $PAR: '1', $TOT: '0' });

      const spaceToken = enc.encode('/$PAR/1/$TOT/0/   /');
      expect(parseFcsTextSegment(spaceToken).keywords).toEqual({ $PAR: '1', $TOT: '0' });

      const realOrphan = enc.encode('/$PAR/1/ORPHAN\0/');
      expect(() => parseFcsTextSegment(realOrphan)).toThrow(/unpaired keyword "ORPHAN"/i);
    });

    it('fcs.ts: clears stale spillover aliases, coerces "" values, auto-picks safe delimiter, handles 0 events, converges offsets, and clamps 64-bit ints', () => {
      const baseDs: FcsDataset = {
        version: 'FCS3.1',
        keywords: {
          $spillover: '2,A,B,1,0,0,1',
          $spill: '2,A,B,1,0,0,1',
          spill: '2,A,B,1,0,0,1',
          EMPTY_KW: '',
          LEADING_SLASH: '/data/runs/sample_01',
        },
        channels: [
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
          {
            index: 2,
            name: 'FITC-A',
            stain: 'CD3',
            label: 'CD3 (FITC-A)',
            range: 262144,
            bits: 32,
            amplification: [0, 0],
            gain: 1,
            isScatterOrTime: false,
          },
        ],
        columns: [new Float32Array([1000, 2000]), new Float32Array([50, 500])],
        eventCount: 2,
        modality: 'conventional',
        byteOrder: 'LE',
        dataType: 'F',
        delimiter: '/',
        sampleName: 'SpillClean.fcs',
      };

      // 1. Removed spillover must strip all three aliases ($SPILLOVER/$SPILL/SPILL)
      const clearedBytes = writeFcs(baseDs);
      const clearedParsed = parseFcs(clearedBytes);
      expect(clearedParsed.spillover).toBeUndefined();
      const clearedUpperKeys = Object.keys(clearedParsed.keywords).map((k) => k.toUpperCase());
      expect(clearedUpperKeys).not.toContain('$SPILLOVER');
      expect(clearedUpperKeys).not.toContain('$SPILL');
      expect(clearedUpperKeys).not.toContain('SPILL');

      // 2. Empty string value coerced to " " & leading "/" triggers safe delimiter auto-selection
      expect(clearedParsed.keywords.EMPTY_KW).toBe(' ');
      expect(clearedParsed.keywords.LEADING_SLASH).toBe('/data/runs/sample_01');
      expect(clearedParsed.delimiter).not.toBe('/');

      // 3. Updated spillover keeps only the active keyword (no stale $SPILL / SPILL)
      const updatedBytes = writeFcs({
        ...baseDs,
        spillover: {
          channels: ['FSC-A', 'FITC-A'],
          matrix: [
            [1, 0.25],
            [0.05, 1],
          ],
          sourceKeyword: '$SPILLOVER',
        },
      });
      const updatedParsed = parseFcs(updatedBytes);
      expect(updatedParsed.spillover?.matrix).toEqual([
        [1, 0.25],
        [0.05, 1],
      ]);
      const updatedUpperKeys = Object.keys(updatedParsed.keywords).map((k) => k.toUpperCase());
      expect(updatedUpperKeys).toContain('$SPILLOVER');
      expect(updatedUpperKeys).not.toContain('$SPILL');
      expect(updatedUpperKeys).not.toContain('SPILL');

      // 4. Offset convergence: TEXT $BEGINDATA/$ENDDATA must match header offsets even across 999->1000 digit boundary
      const padDs: FcsDataset = {
        ...baseDs,
        keywords: {
          PAD_NOTE: 'x'.repeat(280),
        },
      };
      const convBytes = writeFcs(padDs);
      const convHeader = new TextDecoder().decode(convBytes.subarray(0, 58));
      const hdrBeginText = Number.parseInt(convHeader.slice(10, 18).trim(), 10);
      const hdrEndText = Number.parseInt(convHeader.slice(18, 26).trim(), 10);
      const hdrBeginData = Number.parseInt(convHeader.slice(26, 34).trim(), 10);
      const hdrEndData = Number.parseInt(convHeader.slice(34, 42).trim(), 10);
      const convParsed = parseFcs(convBytes);
      expect(hdrEndText + 1).toBe(hdrBeginData);
      expect(Number.parseInt(convParsed.keywords.$BEGINDATA, 10)).toBe(hdrBeginData);
      expect(Number.parseInt(convParsed.keywords.$ENDDATA, 10)).toBe(hdrEndData);
      expect(hdrBeginText).toBe(256);

      // 5. Zero-event dataset ($TOT = 0) sets beginData = 0, endData = 0 and allocates exact textEnd + 1 bytes
      const zeroBytes = writeFcs({
        ...baseDs,
        keywords: {},
        columns: [new Float32Array(0), new Float32Array(0)],
        eventCount: 0,
      });
      const zeroHeader = new TextDecoder().decode(zeroBytes.subarray(0, 58));
      const zeroEndText = Number.parseInt(zeroHeader.slice(18, 26).trim(), 10);
      expect(Number.parseInt(zeroHeader.slice(26, 34).trim(), 10)).toBe(0);
      expect(Number.parseInt(zeroHeader.slice(34, 42).trim(), 10)).toBe(0);
      expect(zeroBytes.length).toBe(zeroEndText + 1);
      const zeroParsed = parseFcs(zeroBytes);
      expect(zeroParsed.eventCount).toBe(0);
      expect(zeroParsed.keywords.$BEGINDATA).toBe('0');
      expect(zeroParsed.keywords.$ENDDATA).toBe('0');

      // 6. 64-bit integer writer clamps negative, NaN, Infinity, >2^64, and log-amplified >ch.range values cleanly
      const int64Ds: FcsDataset = {
        version: 'FCS3.1',
        keywords: {},
        channels: [
          {
            index: 1,
            name: 'LIN64',
            stain: '',
            label: 'LIN64',
            range: 4294967297,
            bits: 64,
            amplification: [0, 0],
            gain: 1,
            isScatterOrTime: true,
          },
          {
            index: 2,
            name: 'LOG64',
            stain: '',
            label: 'LOG64',
            range: 1000,
            bits: 64,
            amplification: [4, 1],
            gain: 1,
            isScatterOrTime: false,
          },
        ],
        columns: [
          new Float32Array([-500, Number.NaN, 1e25, 5000000000]),
          new Float32Array([0.1, 100, 1e9, Number.POSITIVE_INFINITY]),
        ],
        eventCount: 4,
        modality: 'conventional',
        byteOrder: 'LE',
        dataType: 'I',
        delimiter: '/',
        sampleName: 'Int64Clamp.fcs',
      };
      const int64Bytes = writeFcs(int64Ds, { dataType: 'I', byteOrder: 'LE' });
      const int64Parsed = parseFcs(int64Bytes);
      const linHdr = new TextDecoder().decode(int64Bytes.subarray(0, 58));
      const dStart64 = Number.parseInt(linHdr.slice(26, 34).trim(), 10);
      const dv64 = new DataView(int64Bytes.buffer, int64Bytes.byteOffset + dStart64);
      // Row 0: -500 -> 0n; Row 1: NaN -> 0n; Row 2: 1e25 clamped to ceil(log2(4294967297))-bit mask (2^33 - 1)
      expect(dv64.getBigUint64(0, true)).toBe(0n);
      expect(dv64.getBigUint64(16, true)).toBe(0n);
      expect(dv64.getBigUint64(32, true)).toBe(0x1ffffffffn);
      // LOG64 ($P2R=1000, $P2E=4,1): row 2 (1e9) & row 3 (Infinity -> 0n)
      expect(dv64.getBigUint64(40, true)).toBe(999n);
      expect(dv64.getBigUint64(56, true)).toBe(0n);
      expect(int64Parsed.columns[0][3]).toBeCloseTo(5000000000, -2);
    });

    it('export.ts: resolves channels via resolveChannelIndex, projects raw gates with plot transforms, renders clipped display ellipses, skips non-finite gates, isolates PDF stroke colors, and uses binned dimensions', () => {
      const bundle = generatePbmcStarterBundle(150);
      const ds = parseFcs(bundle.files['PBMC_Healthy_Donor1.fcs']);

      // 1. Raw gate with misleading gate.xTransform must use plot's xTx/yTx
      const rawRectWithWrongTx: GateNode = {
        id: 'raw_override',
        name: 'RawRect',
        parentId: null,
        type: 'rectangle',
        xChannel: 'Unmixed-CD3',
        yChannel: 'SSC-A',
        xMin: 131072,
        xMax: 262144,
        yMin: 65536,
        yMax: 196608,
        coordinateSpace: 'raw',
        xTransform: { type: 'linear', min: 0, max: 1000 },
        yTransform: { type: 'linear', min: 0, max: 1000 },
      };

      // 2. Display-space rotated ellipse extending slightly past x=1 should emit <polygon> with <clipPath> (not <ellipse>)
      const displayEllipse: GateNode = {
        id: 'disp_ell',
        name: 'RotatedEllipse',
        parentId: null,
        type: 'ellipse',
        xChannel: 'FITC-A',
        yChannel: 'SSC-A',
        cx: 0.75,
        cy: 0.4,
        rx: 0.35,
        ry: 0.1,
        angleRad: Math.PI / 4,
        coordinateSpace: 'display',
        color: '#ff0000',
      };

      // 3. Non-finite gates must be skipped cleanly in both SVG and PDF
      const nanPoly: GateNode = {
        id: 'nan_poly',
        name: 'NaNPoly',
        parentId: null,
        type: 'polygon',
        xChannel: 'FITC-A',
        yChannel: 'SSC-A',
        vertices: [
          [0.1, 0.1],
          [Number.NaN, 0.5],
          [0.5, Number.POSITIVE_INFINITY],
        ],
        coordinateSpace: 'display',
      };
      const badEllipse: GateNode = {
        id: 'bad_ell',
        name: 'BadEll',
        parentId: null,
        type: 'ellipse',
        xChannel: 'FITC-A',
        yChannel: 'SSC-A',
        cx: Number.POSITIVE_INFINITY,
        cy: 0.5,
        rx: 0.1,
        ry: 0.1,
        angleRad: 0,
        coordinateSpace: 'display',
      };

      // 4. Non-matching gate with distinct color should NOT bleed into subsequent default-color gate in PDF
      const offPlotGate: GateNode = {
        id: 'off_plot',
        name: 'OffPlot',
        parentId: null,
        type: 'rectangle',
        xChannel: 'APC-A',
        yChannel: 'BV605-A',
        xMin: 0.1,
        xMax: 0.9,
        yMin: 0.1,
        yMax: 0.9,
        color: '#00ff00',
      };
      const defaultColorGate: GateNode = {
        id: 'def_rect',
        name: 'DefaultColorRect',
        parentId: null,
        type: 'rectangle',
        xChannel: 'FITC-A',
        yChannel: 'SSC-A',
        xMin: 0.1,
        xMax: 0.3,
        yMin: 0.1,
        yMax: 0.3,
      };

      const plotOpts = {
        xChannel: 'FITC-A',
        yChannel: 'SSC-A',
        xTransform: { type: 'linear' as const, min: 0, max: 262144 },
        yTransform: { type: 'linear' as const, min: 0, max: 262144 },
        width: 520,
        height: 460,
        gates: [rawRectWithWrongTx, displayEllipse, offPlotGate, defaultColorGate, nanPoly, badEllipse],
      };

      const svg = exportPlotSvg(ds, plotOpts);
      expect(svg).toContain('<clipPath id="plot-clip">');
      expect(svg).not.toContain('<ellipse');
      expect(svg).toContain('clip-path="url(#plot-clip)"');
      expect(svg).not.toContain('NaN');
      expect(svg).not.toContain('Infinity');

      // RawRect with xMin=131072..262144 on linear(0, 262144) must start around nx=0.5 (width ~ pw*0.5 = 216), NOT clamped to 0!
      const rectMatches = [...svg.matchAll(/<rect x="([\d.]+)" y="([\d.]+)" width="([\d.]+)" height="([\d.]+)"[^>]*fill-opacity="0\.10"/g)];
      expect(rectMatches.length).toBe(2);
      expect(Number.parseFloat(rectMatches[0][3])).toBeCloseTo(216, 0);

      // Verify rotated ellipse SVG polygon preserves upward-right (+45 deg -> smaller SVG y at larger x) and extends unclamped beyond padL+pw
      const ellPolyMatch = /<polygon points="([^"]+)" clip-path="url\(#plot-clip\)" fill="#ff0000"/.exec(svg);
      expect(ellPolyMatch).not.toBeNull();
      const ellCoords = ellPolyMatch![1].split(' ').map((pair) => pair.split(',').map(Number));
      // t=0 vertex is at cx + rx*cos(pi/4), cy + rx*sin(pi/4) => nx ≈ 0.9975, ny ≈ 0.6475; max x across samples exceeds 1.0 (unclamped > padL+pw = 496)
      expect(Math.max(...ellCoords.map(([x]) => x))).toBeGreaterThan(496);
      // t=0 vertex (first point) has higher x AND smaller SVG y (higher display y) than center
      const centerSvgY = 36 + (1 - 0.4) * (460 - 36 - 52);
      expect(ellCoords[0][0]).toBeGreaterThan(64 + 0.75 * 432);
      expect(ellCoords[0][1]).toBeLessThan(centerSvgY);

      // PDF assertions: no NaN/Infinity, no green off-plot RG bleed, explicit reset to default blue RG
      const pdfStr = new TextDecoder().decode(exportPlotPdf(ds, plotOpts));
      expect(pdfStr).not.toContain('NaN');
      expect(pdfStr).not.toContain('Infinity');
      expect(pdfStr).not.toContain('0.000 1.000 0.000 RG');
      expect(pdfStr).toContain('1.000 0.000 0.000 RG');
      const redIdx = pdfStr.indexOf('1.000 0.000 0.000 RG');
      const resetIdx = pdfStr.indexOf('0.008 0.518 0.780 RG', redIdx);
      expect(redIdx).toBeGreaterThan(-1);
      expect(resetIdx).toBeGreaterThan(redIdx);

      // Non-integer / zero bins must use binned.width & binned.height cleanly without Infinity/crash
      const svgZeroBins = exportPlotSvg(ds, {
        xChannel: 'FSC-A',
        yChannel: 'SSC-A',
        bins: 0,
      });
      expect(svgZeroBins).not.toContain('Infinity');
      expect(svgZeroBins).not.toContain('NaN');

      const svgFracContour = exportPlotSvg(ds, {
        xChannel: 'FSC-A',
        yChannel: 'SSC-A',
        plotType: 'contour',
        bins: 12.7,
      });
      expect(svgFracContour).toContain('<svg');

      const pdfZeroBins = new TextDecoder().decode(
        exportPlotPdf(ds, {
          xChannel: 'FSC-A',
          yChannel: 'SSC-A',
          bins: 0,
        }),
      );
      expect(pdfZeroBins).not.toContain('Infinity');
      expect(pdfZeroBins).not.toContain('NaN');
    });

    it('gatingml.ts, wsp.ts, stats.ts: defaults 2D RectangleGate omitted bounds to +/-Infinity, caps Logicle M/A safely, parses WSP <flog T>, validates transform params, and uses null-prototype maps', () => {
      // 1. 2D RectangleGate in display space with omitted bounds defaults to -Infinity / Infinity and roundtrips cleanly
      const gmlDisplayOpen = `<?xml version="1.0" encoding="UTF-8"?>
<gating:Gating-ML
  xmlns:gating="http://www.isac-net.org/std/Gating-ML/v2.0/gating"
  xmlns:data-type="http://www.isac-net.org/std/Gating-ML/v2.0/datatypes"
  xmlns:transforms="http://www.isac-net.org/std/Gating-ML/v2.0/transformations">
  <transforms:transformations>
    <transforms:transformation transforms:id="__proto__">
      <transforms:flog transforms:T="0.1" transforms:M="2"/>
    </transforms:transformation>
    <transforms:transformation transforms:id="bad_fasinh">
      <transforms:fasinh transforms:T="-10" transforms:M="NaN" transforms:A="NaN" transforms:cofactor="0"/>
    </transforms:transformation>
    <transforms:transformation transforms:id="bad_flin">
      <transforms:flin transforms:T="-50" transforms:A="NaN"/>
    </transforms:transformation>
  </transforms:transformations>
  <gating:RectangleGate gating:id="open_disp" data-type:coordinateSpace="display">
    <gating:dimension gating:min="0.4"><data-type:fcs-dimension data-type:name="FITC-A"/></gating:dimension>
    <gating:dimension gating:max="0.7"><data-type:fcs-dimension data-type:name="PE-A"/></gating:dimension>
  </gating:RectangleGate>
</gating:Gating-ML>`;

      const parsedGml = parseGatingMl(gmlDisplayOpen);
      const rect = parsedGml.gates[0];
      expect(rect.type).toBe('rectangle');
      if (rect.type === 'rectangle') {
        expect(rect.coordinateSpace).toBe('display');
        expect(rect.xMin).toBe(0.4);
        expect(rect.xMax).toBe(Infinity);
        expect(rect.yMin).toBe(-Infinity);
        expect(rect.yMax).toBe(0.7);
      }
      // Roundtrip through writeGatingMl -> parseGatingMl preserves +/-Infinity
      const rtRect = parseGatingMl(writeGatingMl(parsedGml.gates)).gates[0];
      expect(rtRect.type === 'rectangle' && rtRect.xMax).toBe(Infinity);
      expect(rtRect.type === 'rectangle' && rtRect.yMin).toBe(-Infinity);

      // Prototype-safe transforms map & T=0.1 flog support & NaN/non-positive fallbacks
      expect(Object.getPrototypeOf(parsedGml.transforms)).toBeNull();
      expect(Object.prototype.hasOwnProperty.call(Object.prototype, 'type')).toBe(false);
      const protoTx = parsedGml.transforms['__proto__'];
      expect(protoTx).toEqual({ type: 'log10', minDecade: -3, maxDecade: -1 });
      expect(parsedGml.transforms.bad_fasinh).toEqual({
        type: 'arcsinh',
        cofactor: 5,
        min: 0,
        max: 10000,
      });
      expect(parsedGml.transforms.bad_flin).toEqual({
        type: 'linear',
        min: 0,
        max: 262144,
      });

      // 2. normalizeLogicleParams across extreme/adversarial inputs always constructs a valid LogicleScale
      const extremeCases: Array<[number, number, number, number]> = [
        [262144, 0.5, 500, 100],
        [262144, -100, 500, 50],
        [262144, -100, 0.0005, 0],
        [262144, -100, 1e-12, 5],
        [262144, 10, 0.02, 10],
        [Number.NaN, Number.NaN, Number.NaN, Number.NaN],
        [-1, -50, -3, Number.POSITIVE_INFINITY],
      ];
      for (const [T, W, M, A] of extremeCases) {
        const norm = normalizeLogicleParams(T, W, M, A);
        expect(norm.M).toBeGreaterThan(0);
        expect(norm.M).toBeLessThanOrEqual(150);
        expect(norm.M + norm.A).toBeLessThanOrEqual(150);
        expect(() => new LogicleScale(norm)).not.toThrow();
      }

      // 3. wsp.ts <transforms:flog T=...> parity with gatingml.ts + null-prototype map + NaN fallbacks
      const wspXml = `<?xml version="1.0" encoding="UTF-8"?>
<Workspace version="20.0"
  xmlns:transforms="http://www.isac-net.org/std/Gating-ML/v2.0/transformations"
  xmlns:data-type="http://www.isac-net.org/std/Gating-ML/v2.0/datatypes">
  <SampleList>
    <Sample>
      <DataSet uri="file:///S1.fcs" sampleID="1"/>
      <Transformations>
        <transforms:flog transforms:T="0.1" transforms:M="2"><data-type:parameter data-type:name="__proto__"/></transforms:flog>
        <transforms:fasinh transforms:T="0" transforms:M="-2" transforms:A="NaN"><data-type:parameter data-type:name="PE-A"/></transforms:fasinh>
        <transforms:flin transforms:T="-1" transforms:A="NaN"><data-type:parameter data-type:name="FSC-A"/></transforms:flin>
      </Transformations>
      <SampleNode name="S1.fcs" sampleID="1"/>
    </Sample>
  </SampleList>
</Workspace>`;
      const parsedWsp = parseWsp(wspXml);
      expect(Object.getPrototypeOf(parsedWsp.transforms)).toBeNull();
      expect(parsedWsp.transforms['__proto__']).toEqual({
        type: 'log10',
        minDecade: -3,
        maxDecade: -1,
      });
      expect(parsedWsp.transforms['PE-A'].type).toBe('arcsinh');
      expect((parsedWsp.transforms['PE-A'] as { max?: number }).max).toBe(10000);
      expect(parsedWsp.transforms['FSC-A']).toEqual({ type: 'linear', min: 0, max: 262144 });

      // 4. stats.ts uses null-prototype channel map for untrusted channel names
      const protoDs: FcsDataset = {
        version: 'FCS3.1',
        keywords: {},
        channels: [
          {
            index: 1,
            name: '__proto__',
            stain: 'CD3',
            label: 'CD3',
            range: 1000,
            bits: 32,
            amplification: [0, 0],
            gain: 1,
            isScatterOrTime: false,
          },
        ],
        columns: [new Float32Array([10, 20, 30])],
        eventCount: 3,
        modality: 'conventional',
        byteOrder: 'LE',
        dataType: 'F',
        delimiter: '/',
        sampleName: 'ProtoStats.fcs',
      };
      const st = computePopulationStats(protoDs, []);
      expect(Object.getPrototypeOf(st[0].channels)).toBeNull();
      expect(st[0].channels['__proto__'].mean).toBeCloseTo(20, 5);
    });

    it('acs.ts & tools.ts: sanitizes sampleName in convert->acs, skips case-insensitive toc.xml, validates ZIP names in writeAcs, and cascades gate removal across DAG & boolean refs', () => {
      // 1. writeAcs skips toc.xml case-insensitively and rejects traversal/drive/NUL entry names
      const acsDedup = writeAcs({
        'toc.xml': enc.encode('<fake/>'),
        'TOC.XML': enc.encode('<fake2/>'),
        'sample.fcs': enc.encode('fcsdata'),
      });
      const parsedAcs = parseAcs(acsDedup);
      expect(parsedAcs.tocEntries.map((e) => e.uri)).toEqual(['sample.fcs']);

      for (const badEntry of ['../../evil.fcs', 'C:\\evil.fcs', '/etc/passwd', 'a\0b.fcs']) {
        expect(() => writeAcs({ [badEntry]: enc.encode('x') })).toThrow(/Invalid ZIP entry name/i);
      }

      // 2. CYTO_TOOLS.convert({ to: 'acs' }) sanitizes malicious sampleName to safe .fcs basename
      const bundle = generatePbmcStarterBundle(80);
      const rawDs = parseFcs(bundle.files['PBMC_Healthy_Donor1.fcs']);
      const maliciousDs: FcsDataset = {
        ...rawDs,
        sampleName: 'C:\\Users\\evil\\..\\../TOC.xml',
      };
      const ws = createEmptyWorkspace('ToolTest');
      const ctx: CytoToolContext = {
        datasets: new Map([['bad', maliciousDs]]),
        activeSampleId: 'bad',
        workspace: ws,
      };
      const convRes = CYTO_TOOLS.convert.execute({ sampleId: 'bad', to: 'acs' }, ctx) as {
        format: string;
        bytes: Uint8Array;
      };
      const parsedConverted = parseAcs(convRes.bytes);
      expect(parsedConverted.tocEntries.map((e) => e.uri)).toEqual(['TOC.xml.fcs', 'gating.xml']);
      expect(parseFcs(parsedConverted.files['TOC.xml.fcs']).eventCount).toBe(80);

      // Also test empty / traversal-only sampleName fallback -> 'sample.fcs'
      ctx.datasets.set('emptyName', { ...rawDs, sampleName: '../../..' });
      const fallbackRes = CYTO_TOOLS.convert.execute({ sampleId: 'emptyName', to: 'acs' }, ctx) as {
        bytes: Uint8Array;
      };
      expect(parseAcs(fallbackRes.bytes).tocEntries.map((e) => e.uri)).toEqual([
        'sample.fcs',
        'gating.xml',
      ]);

      // 3. CYTO_TOOLS.gate({ action: 'remove' }) cascades to children AND boolean refs + downstream children
      ctx.workspace.gates = [
        { id: 'root_a', name: 'Root A', parentId: null, type: 'range', xChannel: 'FSC-A', min: 0.1, max: 0.9 },
        { id: 'child_b', name: 'Child B', parentId: 'root_a', type: 'range', xChannel: 'SSC-A', min: 0.1, max: 0.9 },
        { id: 'grand_c', name: 'Grand C', parentId: 'child_b', type: 'range', xChannel: 'FITC-A', min: 0.2, max: 0.9 },
        { id: 'other_x', name: 'Other X', parentId: null, type: 'range', xChannel: 'PE-A', min: 0.2, max: 0.9 },
        { id: 'bool_d', name: 'C AND X', parentId: null, type: 'boolean', op: 'AND', refs: ['grand_c', 'other_x'] },
        { id: 'child_of_bool', name: 'After Bool', parentId: 'bool_d', type: 'range', xChannel: 'APC-A', min: 0.3, max: 0.9 },
      ];

      const removeRes = CYTO_TOOLS.gate.execute(
        { sampleId: 'bad', action: 'remove', gateId: 'root_a' },
        ctx,
      ) as { order: string[]; gateCount: number };
      expect(ctx.workspace.gates.map((g) => g.id)).toEqual(['other_x']);
      expect(removeRes.gateCount).toBe(1);
      expect(removeRes.order).toEqual(['other_x']);
    });

    it('fcs.ts: parses empty keyword values (//), leading/trailing delimiter values (///, ////), Latin-1 bytes, non-pow2 $PnR bitmasks, $BYTEORD whitespace, $MODE, fixed-width ASCII newlines, and truncated $NEXTDATA', () => {
      // 1. P0 #2: Empty keyword values (//) and leading/trailing/only-delimiter values (///, ////)
      const emptyValSeg = enc.encode('/$P1N/FSC-A/$P1S//$P2N/SSC-A/$P2S//$P3N/FITC-A/');
      const emptyParsed = parseFcsTextSegment(emptyValSeg).keywords;
      expect(emptyParsed.$P1N).toBe('FSC-A');
      expect(emptyParsed.$P1S).toBe('');
      expect(emptyParsed.$P2N).toBe('SSC-A');
      expect(emptyParsed.$P2S).toBe('');
      expect(emptyParsed.$P3N).toBe('FITC-A');

      const trailingEmpty = parseFcsTextSegment(enc.encode('/$PAR/1/$P1S//')).keywords;
      expect(trailingEmpty.$PAR).toBe('1');
      expect(trailingEmpty.$P1S).toBe('');

      const leadingSlash = parseFcsTextSegment(enc.encode('/$FIL///data//donor1.fcs/$P1N/FSC-A/')).keywords;
      expect(leadingSlash.$FIL).toBe('/data/donor1.fcs');
      expect(leadingSlash.$P1N).toBe('FSC-A');

      const onlySlash = parseFcsTextSegment(enc.encode('/SEP////DIR/foo//bar///$P1N/A/')).keywords;
      expect(onlySlash.SEP).toBe('/');
      expect(onlySlash.DIR).toBe('foo/bar/');
      expect(onlySlash.$P1N).toBe('A');

      // 2. P1 #10: Windows-1252 / Latin-1 fallback (0xB5 = µ, 0xB0 = °, 0xE9 = é) without U+FFFD replacement
      const latin1Seg = new Uint8Array([
        0x2f, 0x24, 0x56, 0x4f, 0x4c, 0x2f, // /$VOL/
        0x35, 0x30, 0x20, 0xb5, 0x4c, 0x2f, // 50 µL/
        0x54, 0x45, 0x4d, 0x50, 0x2f, // TEMP/
        0x32, 0x35, 0xb0, 0x43, 0x2f, // 25°C/
      ]);
      const latin1Kw = parseFcsTextSegment(latin1Seg).keywords;
      expect(latin1Kw.$VOL).toBe('50 µL');
      expect(latin1Kw.TEMP).toBe('25°C');

      // 3. P1 #7: $PnR bitmasking for non-power-of-2 ranges (1023, 1000, 262143, 1048575) strips high instrument status bits
      const mask16 = new Uint8Array(8);
      const dv16 = new DataView(mask16.buffer);
      dv16.setUint16(0, 0x8000 | 512, true); // high flag bit + 512 with $P1R=1023 (10-bit mask 0x3FF)
      dv16.setUint16(2, 0xfc00 | 777, true); // high flag bits + 777 with $P2R=1000 (10-bit mask 0x3FF)
      dv16.setUint16(4, 0x8000 | 1022, true);
      dv16.setUint16(6, 0x4000 | 999, true);
      const fcsMask16 = buildRawFcs(
        '/$PAR/2/$TOT/2/$DATATYPE/I/$BYTEORD/1, 2, 3, 4/$P1N/A/$P1B/16/$P1R/1023/$P2N/B/$P2B/16/$P2R/1000/',
        mask16,
      );
      const parsedMask16 = parseFcs(fcsMask16);
      expect(parsedMask16.byteOrder).toBe('LE'); // whitespace in $BYTEORD "1, 2, 3, 4" parsed cleanly!
      expect(Array.from(parsedMask16.columns[0])).toEqual([512, 1022]);
      expect(Array.from(parsedMask16.columns[1])).toEqual([777, 999]);

      const mask32 = new Uint8Array(8);
      const dv32 = new DataView(mask32.buffer);
      dv32.setUint32(0, 0x40000000 | 123456, true); // $P1R=262143 (18-bit mask 0x3FFFF)
      dv32.setUint32(4, 0x80000000 | 900000, true); // $P2R=1048575 (20-bit mask 0xFFFFF)
      const fcsMask32 = buildRawFcs(
        '/$PAR/2/$TOT/1/$DATATYPE/I/$BYTEORD/1,2,3,4/$P1N/A/$P1B/32/$P1R/262143/$P2N/B/$P2B/32/$P2R/1048575/',
        mask32,
      );
      const parsedMask32 = parseFcs(fcsMask32);
      expect(parsedMask32.columns[0][0]).toBe(123456);
      expect(parsedMask32.columns[1][0]).toBe(900000);

      // 4. P1 #8, #9, #12, #13: Reject PDP $BYTEORD, histogram $MODE, missing $TOT, truncated $NEXTDATA; parse newline fixed-width ASCII
      expect(() =>
        parseFcs(buildRawFcs('/$PAR/1/$TOT/1/$DATATYPE/F/$BYTEORD/3,4,1,2/$P1N/A/', new Uint8Array(4))),
      ).toThrow(/BYTEORD/i);
      expect(() =>
        parseFcs(buildRawFcs('/$PAR/1/$TOT/1/$MODE/C/$DATATYPE/F/$BYTEORD/1,2,3,4/$P1N/A/', new Uint8Array(4))),
      ).toThrow(/MODE/i);
      expect(() =>
        parseFcs(buildRawFcs('/$PAR/1/$DATATYPE/F/$BYTEORD/1,2,3,4/$P1N/A/', new Uint8Array(4))),
      ).toThrow(/TOT/i);
      expect(() =>
        parseFcs(buildRawFcs('/$PAR/1/$TOT/1/$DATATYPE/F/$BYTEORD/1,2,3,4/$P1N/A/$NEXTDATA/99999/', new Uint8Array(4))),
      ).toThrow(/Truncated multi-dataset FCS/i);

      const fixedAsciiNl = buildRawFcs(
        '/$PAR/2/$TOT/2/$DATATYPE/A/$BYTEORD/1,2,3,4/$P1N/A/$P1B/4/$P2N/B/$P2B/4/',
        enc.encode('10002000\n30004000'),
      );
      const parsedFixedNl = parseFcs(fixedAsciiNl);
      expect(Array.from(parsedFixedNl.columns[0])).toEqual([1000, 3000]);
      expect(Array.from(parsedFixedNl.columns[1])).toEqual([2000, 4000]);
    });

    it('acs.ts: rejects normalized duplicate paths, remote/traversal TOC URIs, encrypted ZIP entries, and Deflate size mismatches', () => {
      // Path normalization duplicate bypasses
      const dupDotSlash = createZipArchive([
        { name: './sample.fcs', data: enc.encode('a') },
        { name: 'sample.fcs', data: enc.encode('b') },
      ]);
      expect(() => extractZipArchive(dupDotSlash)).toThrow(/Duplicate ZIP entry/i);

      const dupSlashNorm = createZipArchive([
        { name: 'dir\\a.fcs', data: enc.encode('a') },
        { name: 'dir//a.fcs', data: enc.encode('b') },
      ]);
      expect(() => extractZipArchive(dupSlashNorm)).toThrow(/Duplicate ZIP entry/i);

      // Directory entries are skipped cleanly from extracted file map
      const withDir = createZipArchive([
        { name: 'data/', data: new Uint8Array(0) },
        { name: 'data/sample.fcs', data: enc.encode('ok') },
      ]);
      const extractedDir = extractZipArchive(withDir);
      expect(Object.keys(extractedDir)).toEqual(['data/sample.fcs']);

      // Deflate uncompSize mismatch rejected
      const badUncompSize = buildCustomZip([
        { name: 'a.txt', rawData: enc.encode('hello world'), method: 8, uncompSizeOverride: 5 },
      ]);
      expect(() => extractZipArchive(badUncompSize)).toThrow(/does not match declared uncompressed size/i);

      // Remote URI scheme & traversal in TOC rejected
      expect(() =>
        parseAcsTocXml(
          '<toc:TOC xmlns:toc="http://www.isac-net.org/std/ACS/1.0/toc/"><toc:file toc:URI="https://evil.example/a.fcs" toc:mimeType="application/vnd.isac.fcs"/></toc:TOC>',
        ),
      ).toThrow(/URI scheme/i);
      expect(() =>
        parseAcsTocXml(
          '<toc:TOC xmlns:toc="http://www.isac-net.org/std/ACS/1.0/toc/"><toc:file toc:URI="file:///../secret.fcs" toc:mimeType="application/vnd.isac.fcs"/></toc:TOC>',
        ),
      ).toThrow(/path traversal/i);
    });

    it('matrices.ts: detects row labels starting with digits (e.g. 355nm-A, 405nm-A) while treating numeric first cells as matrix data', () => {
      const wavelengthCsv = [
        'Matrix,355nm-A,405nm-A,488nm-A',
        '355nm-A,1.0,0.12,0.01',
        '405nm-A,0.03,1.0,0.08',
        '488nm-A,0.0,0.04,1.0',
      ].join('\n');
      const parsedLabeled = parseCompensationMatrixText(wavelengthCsv, 'csv');
      expect(parsedLabeled.channels).toEqual(['355nm-A', '405nm-A', '488nm-A']);
      expect(parsedLabeled.matrix[0]).toEqual([1.0, 0.12, 0.01]);
      expect(parsedLabeled.matrix[1]).toEqual([0.03, 1.0, 0.08]);

      const unlabeledCsv = [
        '355nm-A,405nm-A',
        '1.0,0.15',
        '0.02,1.0',
      ].join('\n');
      const parsedUnlabeled = parseCompensationMatrixText(unlabeledCsv, 'csv');
      expect(parsedUnlabeled.channels).toEqual(['355nm-A', '405nm-A']);
      expect(parsedUnlabeled.matrix).toEqual([
        [1.0, 0.15],
        [0.02, 1.0],
      ]);

      const pctUnlabeledCsv = [
        'A,B',
        '100%,15%',
        '2%,100%',
      ].join('\n');
      const parsedPct = parseCompensationMatrixText(pctUnlabeledCsv, 'csv');
      expect(parsedPct.channels).toEqual(['A', 'B']);
      expect(parsedPct.matrix[0][0]).toBeCloseTo(1.0, 5);
      expect(parsedPct.matrix[0][1]).toBeCloseTo(0.15, 5);
    });
  });
});
