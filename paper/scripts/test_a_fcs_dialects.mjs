#!/usr/bin/env node
/**
 * Test A (FlowCyto TS driver):
 * 1) Decodes Zam36 YFP.fcs (Zenodo 19221995) with parseFcs (calls parseSingleFcsDataset),
 *    dumps raw column-major Float32 binary for exact per-channel verification, and records header metadata.
 * 2) Runs parseFcs (and parseLmd for .lmd/.LMD) across the Track 1 FCS 2.0–3.2 / .lmd dialect matrix,
 *    dumping per-dataset Float32 column binaries and recording exact metadata.
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseFcs, parseLmd } from '/scratch/jameslee/projects/FlowCyto/packages/cyto-core/dist/index.js';

const args = process.argv.slice(2);
if (args.length < 2) {
  console.error('Usage: node test_a_fcs_dialects.mjs <manifest_json> <out_dir>');
  process.exit(2);
}

const manifestPath = args[0];
const outDir = args[1];
fs.mkdirSync(outDir, { recursive: true });
const dumpDir = path.join(outDir, 'ts_bins');
fs.mkdirSync(dumpDir, { recursive: true });

const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

function summarizeDataset(ds, dumpFile) {
  const nEvents = ds.eventCount;
  const nCh = ds.channels.length;
  let nonFiniteTotal = 0;
  let subnormalTotal = 0;
  const perChannelStats = [];

  if (dumpFile) {
    // Write column-major float32 little-endian: channels x events
    const fd = fs.openSync(dumpFile, 'w');
    for (let c = 0; c < nCh; c++) {
      const col = ds.columns[c];
      const buf = Buffer.from(col.buffer, col.byteOffset, col.byteLength);
      fs.writeSync(fd, buf);
    }
    fs.closeSync(fd);
  }

  const f32Buf = new ArrayBuffer(4);
  const f32View = new DataView(f32Buf);
  for (let c = 0; c < nCh; c++) {
    const col = ds.columns[c];
    let nonFin = 0;
    let subnorm = 0;
    let mn = Infinity;
    let mx = -Infinity;
    for (let e = 0; e < nEvents; e++) {
      const v = col[e];
      if (!Number.isFinite(v)) {
        nonFin++;
      } else {
        if (v < mn) mn = v;
        if (v > mx) mx = v;
        if (v !== 0) {
          f32View.setFloat32(0, v, true);
          const bits = f32View.getUint32(0, true);
          if (((bits >>> 23) & 0xff) === 0 && (bits & 0x7fffff) !== 0) {
            subnorm++;
          }
        }
      }
    }
    nonFiniteTotal += nonFin;
    subnormalTotal += subnorm;
    perChannelStats.push({
      index_1based: c + 1,
      name: ds.channels[c].name,
      stain: ds.channels[c].stain,
      bits: ds.channels[c].bits,
      range: ds.channels[c].range,
      gain: ds.channels[c].gain,
      amplification: ds.channels[c].amplification,
      pn_datatype_kw: ds.keywords[`$P${c + 1}DATATYPE`] ?? null,
      non_finite_count: nonFin,
      subnormal_count: subnorm,
      min: Number.isFinite(mn) ? mn : null,
      max: Number.isFinite(mx) ? mx : null,
    });
  }

  return {
    version: ds.version,
    dataType: ds.dataType,
    byteOrder: ds.byteOrder,
    delimiter: ds.delimiter,
    eventCount: nEvents,
    channelCount: nCh,
    channelNames: ds.channels.map((c) => c.name),
    modality: ds.modality,
    timestep: ds.timestep ?? null,
    spillover: ds.spillover
      ? {
          sourceKeyword: ds.spillover.sourceKeyword,
          dim: ds.spillover.channels.length,
          channels: ds.spillover.channels,
        }
      : null,
    keywords_subset: {
      $DATATYPE: ds.keywords.$DATATYPE ?? null,
      $BYTEORD: ds.keywords.$BYTEORD ?? null,
      $TOT: ds.keywords.$TOT ?? null,
      $PAR: ds.keywords.$PAR ?? null,
      $MODE: ds.keywords.$MODE ?? null,
      $NEXTDATA: ds.keywords.$NEXTDATA ?? null,
      $BEGINDATA: ds.keywords.$BEGINDATA ?? null,
      $ENDDATA: ds.keywords.$ENDDATA ?? null,
      $CYT: ds.keywords.$CYT ?? null,
      $SPILLOVER_present: '$SPILLOVER' in ds.keywords,
      $SPILL_present: '$SPILL' in ds.keywords,
      SPILL_present: 'SPILL' in ds.keywords,
      FLOWCYTO_NONFINITE_VALUES: ds.keywords.FLOWCYTO_NONFINITE_VALUES ?? null,
      FLOWCYTO_STEXT_WARNING: ds.keywords.FLOWCYTO_STEXT_WARNING ?? null,
    },
    nonFiniteTotal,
    subnormalTotal,
    dumpFile: dumpFile ?? null,
    channels: perChannelStats,
  };
}

const results = [];

for (const item of manifest.files) {
  const { id, group, path: filePath } = item;
  const isLmd = /\.lmd$/i.test(filePath);
  const entry = {
    id,
    group,
    path: filePath,
    is_lmd: isLmd,
    ok: false,
    error: null,
    dataset_count: 0,
    primary_index: 0,
    datasets: [],
  };

  try {
    const bytes = fs.readFileSync(filePath);
    if (isLmd) {
      const arc = parseLmd(bytes);
      entry.ok = true;
      entry.dataset_count = arc.datasets.length;
      entry.primary_index = arc.primaryIndex;
      for (let di = 0; di < arc.datasets.length; di++) {
        const dumpPath = path.join(dumpDir, `${id}__ds${di}.f32`);
        entry.datasets.push(summarizeDataset(arc.datasets[di], dumpPath));
      }
    } else {
      const primary = parseFcs(bytes);
      const allDs = [primary, ...(primary.extraDatasets ?? [])];
      entry.ok = true;
      entry.dataset_count = allDs.length;
      entry.primary_index = 0;
      for (let di = 0; di < allDs.length; di++) {
        const dumpPath = path.join(dumpDir, `${id}__ds${di}.f32`);
        entry.datasets.push(summarizeDataset(allDs[di], dumpPath));
      }
    }
  } catch (err) {
    entry.ok = false;
    entry.error = err instanceof Error ? err.message : String(err);
  }

  results.push(entry);
}

const outJson = path.join(outDir, 'ts_results.json');
fs.writeFileSync(outJson, JSON.stringify({ generated_at: new Date().toISOString(), results }, null, 2));
console.log(`Wrote ${results.length} TS parse results to ${outJson}`);
