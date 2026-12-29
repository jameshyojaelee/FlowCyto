import { useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  buildColormapLut,
  computeClusterDifferentialStats,
  defaultTransformForChannel,
  resolveChannelIndex,
  transformColumn,
} from '@flowcyto/cyto-core';
import type {
  CohortDifferentialResult,
  CohortHighDimResult,
  FcsDataset,
  GateNode,
} from '@flowcyto/cyto-core';
import { matchMarkerOntology } from '@flowcyto/cyto-data';
import { getState } from '../store/windowManager';
import { gatesHaveCompRef, viewKey, type Study } from '../store/model';
import {
  CONDITION_RULES,
  inferConditionFromText,
  isBaselineCondition,
} from '../store/sampleNaming';
import { useStudio } from '../store/workspaceStore';
import { run, useResult } from '../store/compute';
import type { CohortDimSample } from '../workers/engine';
import { WebGlScatter } from './plots/WebGlScatter';
import { num } from './UI';
import './highdim.css';

type Rgb = [number, number, number];
const hue = (i: number) => (194 + i * 137) % 360;
const color = (i: number) => 'hsl(' + hue(i) + ' 71% 56%)';
/** The same color as `color`, as bytes. */
function clusterRgb(i: number): Rgb {
  const a = 0.71 * Math.min(0.56, 0.44);
  const channel = (n: number) => {
    const k = (n + hue(i) / 30) % 12;
    return Math.round(255 * (0.56 - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))));
  };
  return [channel(0), channel(8), channel(4)];
}
// Okabe-Ito: distinguishable with color vision deficiency.
const CONDITION_COLORS: Rgb[] = [
  [0, 114, 178],
  [213, 94, 0],
  [0, 158, 115],
  [204, 121, 167],
  [86, 180, 233],
  [230, 159, 0],
];
const conditionRgb = (i: number) => CONDITION_COLORS[i] ?? clusterRgb(i);
const css = (rgb: Rgb) => 'rgb(' + rgb.join(',') + ')';
const turbo = buildColormapLut('turbo');
function turboRgb(value: number): Rgb {
  if (!Number.isFinite(value)) return [turbo[0], turbo[1], turbo[2]];
  const k = 3 * Math.max(0, Math.min(255, Math.round(value * 255) || 0));
  return [turbo[k], turbo[k + 1], turbo[k + 2]];
}
function normalizeMarkerRange(values: ArrayLike<number>): { min: number; span: number } {
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (!Number.isFinite(v)) continue;
    if (v < min) min = v;
    if (v > max) max = v;
  }
  if (!Number.isFinite(min) || !Number.isFinite(max)) return { min: 0, span: 1 };
  if (min >= 0 && max <= 1) return { min: 0, span: 1 };
  return { min, span: max - min || 1 };
}
function paintPoints(n: number, at: (row: number) => Rgb) {
  const rgba = new Uint8Array(n * 4);
  for (let i = 0; i < n; i++) {
    rgba.set(at(i), i * 4);
    rgba[i * 4 + 3] = 255;
  }
  return rgba;
}
const ALL_POINTS = [{ key: 'all' }];
const ringColor = (light: boolean): Rgb => (light ? [24, 24, 27] : [255, 255, 255]);

// ---------------------------------------------------------------------------
// Suggested phenotypes
// ---------------------------------------------------------------------------
const NOT_A_PHENOTYPE =
  /live.?dead|\bL\/D\b|viab|zombie|\bFVS|cisplatin|dapi|7-?aad|hoechst|draq|\bDNA|\bPI\b|\bIr19[13]/i;
const DEFINING_Z = 0.5;
/** Least rise above the lowest cluster, on the 0-1 display scale. Z-scores alone turn noise into "positive". */
const DEFINING_RISE = 0.1;
const squash = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/g, '');
/** Ontology entry for an exact marker name. Partial matches would read CD38 as CD3. */
function knownMarker(label: string) {
  const entry = matchMarkerOntology(label);
  return entry && [entry.id, entry.symbol, ...entry.aliases].some((k) => squash(k) === squash(label))
    ? entry
    : undefined;
}
/** The two or three markers that most set a cluster apart from the other clusters in this run. */
function phenotype(cluster: number, zScores: number[][], medians: number[][], labels: string[]) {
  const high = zScores[cluster]
    .map((z, j) => ({ z, label: labels[j], rise: medians[cluster][j] - Math.min(...medians.map((m) => m[j])) }))
    .filter(({ z, rise }) => z >= DEFINING_Z && rise >= DEFINING_RISE)
    .sort((a, b) => b.z - a.z);
  const top = high.filter(({ label }) => !NOT_A_PHENOTYPE.test(label)).slice(0, 3);
  if (!top.length)
    return {
      text: '',
      detail: high.length
        ? 'Only ' + high.map(({ label }) => label).join(', ') + ' is high, which does not identify a cell type.'
        : 'No marker stands out from the other clusters.',
    };
  return {
    text: top.map(({ label }) => (knownMarker(label)?.symbol ?? label) + '+').join(' '),
    detail: top
      .map(({ label, z }) => {
        const typical = knownMarker(label)?.expectedPositivePopulations.join(', ');
        return label + ' z ' + num(z, 1) + (typical ? ' (seen on ' + typical + ')' : '');
      })
      .join(' · '),
  };
}

// ---------------------------------------------------------------------------
// Sample conditions (shared with StatsAndAssaysView and engine.ts via sampleNaming.ts)
// ---------------------------------------------------------------------------
const UNASSIGNED = 'Unassigned';
type SampleInfo = { condition: string; donor?: string; batch?: string; saved: boolean };
function sampleInfo({ samples, workspace }: Study, index: number): SampleInfo {
  const sample = samples[index];
  const names = (s: typeof sample) => [s.raw.sampleName, s.name, s.fileName];
  const raw = sample.raw.sampleName.trim() || sample.fileName?.trim() || 'Sample_' + (index + 1);
  const rows = workspace.sampleMetadata ?? [];
  // Stats & Assays saves the file name as the ID, plus a position when several files share that name.
  const row =
    rows.find((r) => r.sampleId === raw + '#' + (index + 1)) ??
    rows.find((r) =>
      [r.sampleId, r.sampleName].some(
        (id) => names(sample).includes(id) && samples.filter((s) => names(s).includes(id)).length === 1,
      ),
    );
  if (row)
    return {
      condition: row.condition.trim() || UNASSIGNED,
      donor: row.donor?.trim() || undefined,
      batch: row.batch?.trim() || undefined,
      saved: true,
    };
  const text = names(sample)
    .filter(Boolean)
    .map((name) => name!.replace(/\.(fcs|lmd)$/i, ''))
    .join(' ');
  const donor =
    text.match(/(?:donor|patient|subj(?:ect)?|pt|hd)[_\s-]?(\d+[a-z]?)/i) ??
    text.match(/(?:^|[\s_-])D(\d+)(?:$|[\s_-])/);
  return {
    condition: inferConditionFromText(text, UNASSIGNED),
    donor: donor ? 'Donor ' + donor[1] : undefined,
    saved: false,
  };
}
const looksLikeBaseline = (condition: string) => isBaselineCondition(condition);
void CONDITION_RULES;

// ---------------------------------------------------------------------------
// Cohort runs. The latest run lives outside React, because promoting a cluster or changing tabs unmounts
// this view and a large UMAP is slow to repeat.
// ---------------------------------------------------------------------------
type CohortConfig = {
  method: 'umap' | 'pca';
  cluster: 'flowsom' | 'leiden';
  channels: string[];
  id: string;
  eventsPerSample: number;
  mode: 'equal' | 'proportional';
  metaClusters: number;
  seed: number;
};
type CompletedCohort = {
  config: CohortConfig;
  result: CohortHighDimResult;
  /** Original events of each sample in the run. Positions in the study can shift later. */
  raws: FcsDataset[];
  /** Marker name of each channel in the analyzed (compensated or unmixed) data */
  labels: string[];
  /** Everything outside the controls that the result depends on */
  key: unknown[];
  excluded: string[];
};
type CohortState = {
  documentId?: string;
  running?: boolean;
  error?: string;
  done?: CompletedCohort;
};
let cohort: CohortState = {};
const cohortListeners = new Set<() => void>();
function setCohort(next: CohortState) {
  cohort = next;
  cohortListeners.forEach((fn) => fn());
}
const subscribeCohort = (fn: () => void) => {
  cohortListeners.add(fn);
  return () => {
    cohortListeners.delete(fn);
  };
};
/** A gate with every gate it depends on, or nothing if this sample does not have it. */
function gateWithParents(gates: GateNode[], id: string): GateNode[] | undefined {
  const kept = new Set<string>();
  const visit = (target: string): boolean => {
    if (kept.has(target)) return true;
    const gate = gates.find((g) => g.id === target);
    if (!gate) return false;
    kept.add(target);
    return [gate.parentId, ...(gate.type === 'boolean' ? gate.refs : [])].every((ref) => !ref || visit(ref));
  };
  return visit(id) ? gates.filter((g) => kept.has(g.id)) : undefined;
}
const cohortMembers = (study: Study) => study.samples.filter((sample) => sample.role === 'sample');
/** Identity of the events, gates and compensation behind a run. Conditions are applied afterwards. */
function cohortKey(study: Study, exclude: boolean, { channels, id }: CohortConfig): unknown[] {
  return [
    exclude,
    JSON.stringify(study.workspace.transforms),
    ...cohortMembers(study).flatMap((sample) => [
      sample.raw,
      JSON.stringify(id === 'root' ? null : gateWithParents(sample.gates, id)),
      ...channels.map((ch) => sample.data.columns[resolveChannelIndex(sample.data, ch)]),
    ]),
  ];
}
const channelLabel = (data: FcsDataset, name: string) =>
  data.channels[resolveChannelIndex(data, name)]?.stain || name;
const NO_VALUES = new Float32Array(0);
async function runCohort(study: Study, exclude: boolean, documentId: string, config: CohortConfig) {
  const previous = cohort.documentId === documentId ? cohort.done : undefined;
  setCohort({ documentId, running: true, done: previous });
  try {
    const { channels, id } = config;
    const { transforms } = study.workspace;
    const excluded: string[] = [];
    const raws: FcsDataset[] = [];
    const samples: CohortDimSample[] = [];
    for (const [index, sample] of study.samples.entries()) {
      if (sample.role !== 'sample') continue;
      const { data } = sample;
      let mask = exclude ? sample.qc.mask : undefined;
      if (id !== 'root') {
        const gates = gateWithParents(sample.gates, id);
        if (!gates) {
          excluded.push(sample.name);
          continue;
        }
        mask = (
          await run('evaluate', data, gates, mask, sample.transforms ?? transforms, {
            compensationMatrices: study.workspace.compensationMatrices,
            unmixingModels: study.workspace.unmixingModels,
            ...(gatesHaveCompRef(gates) ? { uncompensatedDataset: sample.raw } : {}),
          })
        ).masks.get(id);
        if (!mask) throw Error('Could not evaluate the selected population in ' + sample.name);
      }
      const { condition, donor, batch } = sampleInfo(study, index);
      const used = new Set(channels.map((ch) => resolveChannelIndex(data, ch)));
      raws.push(sample.raw);
      samples.push({
        sampleId: String(index),
        sampleName: sample.name,
        condition,
        donor,
        batch,
        mask,
        // Keep every channel name so names resolve as usual, but copy only the chosen events to the worker.
        data: { ...data, columns: data.columns.map((column, i) => (used.has(i) ? column : NO_VALUES)) },
      });
    }
    if (samples.length < 2) throw Error('Fewer than two samples have the selected population.');
    const { result } = await run('cohortDim', {
      samples,
      channels,
      transforms,
      eventsPerSample: config.eventsPerSample,
      mode: config.mode,
      embeddingMethod: config.method,
      clusterMethod: config.cluster,
      metaClusters: config.metaClusters,
      seed: config.seed,
    });
    if (cohort.documentId !== documentId) return;
    const labels = result.concat.channels.map((ch) => channelLabel(samples[0].data, ch));
    const key = cohortKey(study, exclude, config);
    setCohort({ documentId, done: { config, result, raws, labels, excluded, key } });
  } catch (e) {
    if (cohort.documentId !== documentId) return;
    setCohort({ documentId, done: previous, error: e instanceof Error ? e.message : String(e) });
  }
}

const mean = (values: number[]) => values.reduce((a, b) => a + b, 0) / values.length;
/** Mean percent of sample per cluster, weighting each donor once as the statistics do. */
function meanPercent(result: CohortHighDimResult, info: SampleInfo[], condition: string) {
  const donors = new Map<string, number[]>();
  info.forEach((sample, i) => {
    if (sample.condition !== condition || !result.concat.sampleSummaries[i].sampledCount) return;
    const key = sample.donor === undefined ? 'sample:' + i : 'donor:' + sample.donor;
    donors.set(key, [...(donors.get(key) ?? []), i]);
  });
  return result.clusterSizes.map((_, c) =>
    donors.size
      ? mean([...donors.values()].map((rows) => mean(rows.map((i) => result.sampleClusterPct[i][c]))))
      : NaN,
  );
}
const signed = (value: number | null, digits: number) =>
  value === null ? '—' : (value > 0 ? '+' : '') + num(value, digits);
const probability = (p: number | null) => (p === null ? '—' : p < 0.001 ? p.toExponential(1) : num(p, 3));
/** Match max cohort eventsPerSample (10,000) so cohort promotion never truncates sampled events. */
const PROMOTE_LIMIT = 10000;

/** Cluster × marker z-scores. Cohort runs add phenotype and abundance cells to each row. */
function ClusterHeatmap({
  channels,
  labels,
  zScores,
  medians,
  selected,
  colorBy,
  select,
  paint,
  extraHead,
  extraCells,
}: {
  channels: string[];
  labels: string[];
  zScores: number[][];
  medians: number[][];
  selected: number;
  colorBy: string;
  select: (cluster: number) => void;
  paint: (channel: string) => void;
  extraHead?: React.ReactNode;
  extraCells?: (cluster: number) => React.ReactNode;
}) {
  return (
    <div className="tableScroll">
      <table className="heatmap">
        <thead>
          <tr>
            <th>ID</th>
            {channels.map((ch, j) => (
              <th key={ch}>
                <button
                  type="button"
                  className={'flat ' + (colorBy === ch ? 'active' : '')}
                  title={'Color embedding by ' + labels[j]}
                  onClick={() => paint(colorBy === ch ? '' : ch)}
                >
                  {labels[j]}
                </button>
              </th>
            ))}
            {extraHead}
          </tr>
        </thead>
        <tbody>
          {zScores.map((row, i) => (
            <tr key={i} className={selected === i ? 'chosen' : ''}>
              <th>
                <button
                  type="button"
                  className="flat"
                  title={'Select cluster C' + (i + 1) + ' without changing marker color'}
                  onClick={() => select(i)}
                >
                  <span className="clusterSwatch" style={{ background: color(i) }} />
                  C{i + 1}
                </button>
              </th>
              {row.map((z, j) => (
                <td
                  key={j}
                  style={{
                    background:
                      'rgba(' +
                      (z > 0 ? '238,105,85,' : '44,142,223,') +
                      Math.min(0.9, 0.14 + Math.abs(z) * 0.36) +
                      ')',
                  }}
                >
                  <button
                    className="flat"
                    style={Math.abs(z) > 1.2 ? { color: '#ffffff' } : undefined}
                    title={
                      'C' +
                      (i + 1) +
                      ' · ' +
                      labels[j] +
                      ' · Median ' +
                      num(medians[i][j], 3) +
                      ' (click to select & color)'
                    }
                    onClick={() => {
                      select(i);
                      paint(channels[j]);
                    }}
                  >
                    {num(z, 1)}
                  </button>
                </td>
              ))}
              {extraCells?.(i)}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
function ClusterLegend({
  sizes,
  selected,
  select,
}: {
  sizes: number[];
  selected: number;
  select: (cluster: number) => void;
}) {
  return (
    <div className="clusterLegend" role="group" aria-label="Cluster legend">
      {sizes.map((size, i) => (
        <button
          key={i}
          type="button"
          className={'clusterPill ' + (selected === i ? 'active' : '')}
          onClick={() => select(i)}
        >
          <span className="clusterSwatch" style={{ background: color(i) }} />C{i + 1} · {num(size)}
        </button>
      ))}
    </div>
  );
}
function MarkerColorbar({ label, reset }: { label: string; reset: () => void }) {
  return (
    <div className="colorbarRow" data-testid="marker-colorbar">
      <span>{label} (transformed)</span>
      <span>Low</span>
      <span className="turboBar" aria-hidden />
      <span>High</span>
      <button type="button" className="flat" onClick={reset}>
        Color by clusters
      </button>
    </div>
  );
}

/** Freeze sampled cluster membership of the active sample as a gate. */
function usePromote() {
  const s = useStudio();
  const activeIndexRef = useRef(s.index);
  activeIndexRef.current = s.index;
  return (request: {
    method: 'flowsom' | 'leiden';
    clusterCount: number;
    selected: number;
    sampleIndices: Uint32Array;
    clusterIds: Int32Array;
    parent: string;
    rationale: string;
  }) => {
    const { method, clusterCount, selected, sampleIndices, clusterIds, parent, rationale } = request;
    const { data } = s;
    const channel = 'Cluster_' + Date.now();
    const originStudy = s.study;
    const originIndex = s.index;
    void s.task(async () => {
      const { derived, channel: ch, column } = await run('promote', data, sampleIndices, clusterIds, channel);
      if (getState().study !== originStudy || activeIndexRef.current !== originIndex) return;
      const tx = { type: 'linear' as const, min: -0.5, max: clusterCount - 0.5 };
      const sampled = {
        id: channel + '_sample',
        name: method + ' subsample',
        type: 'range' as const,
        xChannel: channel,
        xTransform: tx,
        min: -0.5,
        max: tx.max,
        parentId: parent === 'root' ? null : parent,
        coordinateSpace: 'raw' as const,
        metadata: { rationale },
      };
      const g = {
        ...sampled,
        id: channel,
        name: 'C' + (selected + 1) + ' · ' + (method === 'flowsom' ? 'FlowSOM' : 'Leiden') + ' (frozen)',
        min: selected - 0.5,
        max: selected + 0.5,
        parentId: sampled.id,
      };
      const gates = [...s.gates, sampled, g];
      const next = { ...data, channels: [...data.channels, ch], columns: [...data.columns, column] };
      const samples = s.study.samples.map((a, i) =>
        i === s.index ? { ...a, data: next, derived: [...(a.derived ?? []), derived] } : a,
      );
      const views = {
        ...s.study.views,
        [viewKey(s.index, g.id)]: s.view,
        [viewKey(s.index, sampled.id)]: s.view,
      };
      s.commit(gates, s.gates, { ...s.study, samples, views });
      s.select(g.id, gates, s.view);
      s.setTab('canvas');
      s.notify(
        num(clusterIds.reduce((n, id) => n + +(id === selected), 0)) +
          ' of ' +
          num(sampleIndices.length) +
          ' subsampled events. Membership is frozen.',
      );
    });
  };
}

function CohortView({
  done,
  stale,
  selected: requested,
  select,
  colorBy: requestedColor,
  paint,
}: {
  done: CompletedCohort;
  stale: boolean;
  selected: number;
  select: (cluster: number) => void;
  colorBy: string;
  paint: (color: string) => void;
}) {
  const s = useStudio(),
    { study } = s;
  const promote = usePromote();
  const { result, config, raws, labels, excluded } = done;
  const { concat, clusterIds, clusterCount, codebook } = result;
  const { channels, sampleIndices, eventIndices, sampleSummaries, totalEvents } = concat;
  const [split, setSplit] = useState(false),
    [baselineChoice, setBaseline] = useState(''),
    [treatmentChoice, setTreatment] = useState(''),
    [paired, setPaired] = useState(false);
  const selected = requested < clusterCount ? requested : 0;
  const colorBy = ['@condition', '@sample', ...channels].includes(requestedColor) ? requestedColor : '';

  // Condition edits and contrast changes reuse the finished embedding.
  const info = useMemo(
    () =>
      raws.map((raw, i): SampleInfo => {
        const index = study.samples.findIndex((sample) => sample.raw === raw);
        const { condition, donor, batch } = sampleSummaries[i];
        return index >= 0
          ? sampleInfo(study, index)
          : { condition: condition ?? UNASSIGNED, donor, batch, saved: false };
      }),
    [raws, sampleSummaries, study],
  );
  const conditions = useMemo(() => [...new Set(info.map((x) => x.condition))], [info]);
  const known = conditions.filter((x) => x !== UNASSIGNED);
  const baseline = conditions.includes(baselineChoice)
    ? baselineChoice
    : (known.find(looksLikeBaseline) ?? known[0] ?? UNASSIGNED);
  const treatment =
    conditions.includes(treatmentChoice) && treatmentChoice !== baseline
      ? treatmentChoice
      : (known.find((x) => x !== baseline) ?? conditions.find((x) => x !== baseline));
  const { differential, problem } = useMemo((): {
    differential?: CohortDifferentialResult;
    problem?: string;
  } => {
    if (!treatment) return { problem: 'All samples share one condition, so there is nothing to compare yet.' };
    try {
      return {
        differential: computeClusterDifferentialStats(
          {
            ...result,
            concat: {
              ...concat,
              sampleSummaries: sampleSummaries.map((sample, i) => ({
                ...sample,
                condition: info[i].condition,
                donor: info[i].donor,
              })),
            },
          },
          { baselineCondition: baseline, treatmentCondition: treatment, paired },
        ),
      };
    } catch (e) {
      return { problem: e instanceof Error ? e.message : String(e) };
    }
  }, [result, concat, sampleSummaries, info, baseline, treatment, paired]);
  const percents = useMemo(() => {
    const byCondition = new Map(conditions.map((x) => [x, meanPercent(result, info, x)]));
    // A paired test drops unmatched donors. Show the means it actually compared.
    if (differential) {
      byCondition.set(baseline, differential.differentialAbundance.map((row) => row.baselineMeanPct));
      byCondition.set(
        differential.treatmentCondition,
        differential.differentialAbundance.map((row) => row.treatmentMeanPct),
      );
    }
    return byCondition;
  }, [conditions, result, info, differential, baseline]);
  const phenotypes = useMemo(
    () => result.heatmapZScores.map((_, i) => phenotype(i, result.heatmapZScores, result.heatmapMedians, labels)),
    [result, labels],
  );

  const marker = channels.indexOf(colorBy);
  const rgba = useMemo(() => {
    let min = 0;
    let span = 1;
    if (marker >= 0) {
      let lo = Infinity;
      let hi = -Infinity;
      const stride = channels.length;
      for (let i = 0; i < totalEvents; i++) {
        const v = concat.data[i * stride + marker];
        if (!Number.isFinite(v)) continue;
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
      if (Number.isFinite(lo) && Number.isFinite(hi) && (lo < 0 || hi > 1)) {
        min = lo;
        span = hi - lo || 1;
      }
    }
    return paintPoints(totalEvents, (row) => {
      if (marker >= 0) return turboRgb((concat.data[row * channels.length + marker] - min) / span);
      if (colorBy === '@sample') return clusterRgb(sampleIndices[row]);
      if (colorBy === '@condition') return conditionRgb(conditions.indexOf(info[sampleIndices[row]].condition));
      return clusterRgb(clusterIds[row]);
    });
  }, [totalEvents, marker, concat, channels, colorBy, sampleIndices, conditions, info, clusterIds]);
  const facets = useMemo(() => {
    if (!split) return ALL_POINTS;
    const groups = conditions
      .map((condition) => {
        const rows: number[] = [];
        for (let i = 0; i < totalEvents; i++) if (info[sampleIndices[i]].condition === condition) rows.push(i);
        return { condition, rows };
      })
      .filter(({ rows }) => rows.length);
    // Equal counts keep point density comparable between panels.
    const shown = Math.min(...groups.map(({ rows }) => rows.length));
    return groups.map(({ condition, rows }) => {
      const members = info.filter((x) => x.condition === condition).length;
      return {
        key: condition,
        title: condition,
        caption:
          num(members) +
          (members === 1 ? ' sample · ' : ' samples · ') +
          (shown < rows.length ? num(shown) + ' of ' : '') +
          num(rows.length) +
          ' events',
        rows: Uint32Array.from({ length: shown }, (_, i) => rows[Math.floor((i * rows.length) / shown)]),
      };
    });
  }, [split, conditions, info, sampleIndices, totalEvents]);
  const panels = useMemo(
    () =>
      split
        ? facets.map((panel) => ({
            ...panel,
            caption:
              ('caption' in panel ? panel.caption + ' · ' : '') +
              'C' +
              (selected + 1) +
              ' ' +
              num(percents.get(panel.key)?.[selected] ?? NaN, 1) +
              '%',
          }))
        : ALL_POINTS,
    [split, facets, percents, selected],
  );

  const saved = useMemo(() => {
    const weights = JSON.stringify(codebook?.codebookWeights);
    return (study.workspace.flowSomCodebooks ?? []).find(
      (entry) => JSON.stringify(entry.codebook.codebookWeights) === weights,
    );
  }, [codebook, study.workspace.flowSomCodebooks]);
  function saveCodebook() {
    if (!codebook) return;
    const id = 'flowsom_' + Date.now();
    const name = 'FlowSOM · ' + clusterCount + ' clusters · seed ' + config.seed;
    const clusterLabels = phenotypes.map(({ text }, i) => 'C' + (i + 1) + (text ? ' · ' + text : ''));
    const entry = { id, name, codebook: { ...codebook, clusterLabels } };
    s.commit(s.gates, s.gates, {
      ...study,
      workspace: {
        ...study.workspace,
        flowSomCodebooks: [...(study.workspace.flowSomCodebooks ?? []), entry],
      },
    });
    // commit does nothing while another window is synchronizing.
    if (getState().study.workspace.flowSomCodebooks?.some((x) => x.id === id))
      s.notify('Added the codebook to this workspace. Save the workspace file to keep it.');
    else s.notify('Could not save the codebook while windows are synchronizing. Try again.', 'warn');
  }

  // Gates belong to one sample, so only the active sample's sampled events are promoted.
  const member = raws.indexOf(study.samples[s.index].raw);
  const rows = useMemo(() => {
    const all: number[] = [];
    for (let i = 0; i < totalEvents; i++) if (sampleIndices[i] === member) all.push(i);
    const kept = Math.min(PROMOTE_LIMIT, all.length);
    return {
      total: all.length,
      kept: Uint32Array.from({ length: kept }, (_, i) => all[Math.floor((i * all.length) / kept)]),
    };
  }, [member, sampleIndices, totalEvents]);
  const promoted = rows.kept.reduce((n, row) => n + +(clusterIds[row] === selected), 0);
  const parentMissing = config.id !== 'root' && !s.gates.some((g) => g.id === config.id);
  const blocked =
    member < 0
      ? 'The active sample is not part of this run.'
      : parentMissing
        ? 'The population used for this run no longer exists in the active sample.'
        : !promoted
          ? 'The active sample has no events in this cluster.'
          : '';

  const contrast = differential?.differentialAbundance;
  const clusterName = result.clusterMethod === 'flowsom' ? 'FlowSOM' : 'Leiden';
  const inferred = info.some((x) => !x.saved);
  const warnings = [
    ...(excluded.length ? ['Left out because they lack the selected population: ' + excluded.join(', ') + '.'] : []),
    ...concat.warnings.map((text) =>
      // Core warnings name samples by ID.
      text.replace(/: ([\d, ]+)\.$/, (_, ids: string) => {
        const name = (id: string) => sampleSummaries.find((x) => x.sampleId === id)?.sampleName ?? id;
        return ': ' + ids.split(', ').map(name).join(', ') + '.';
      }),
    ),
    ...(differential?.warnings ?? []).map((text) => text.replace('consider paired: true', 'consider Pair by donor')),
    ...(problem ? [problem] : []),
  ];
  const significant = (q: number | null) => (q !== null && q < 0.05 ? ' hdSignificant' : '');
  return (
    <div className={'hdCohort' + (split ? ' split' : '')} data-testid="cohort-view">
      <section className="card blockPanel">
        <div className="row spread wrap">
          <h2>
            {result.embeddingMethod.toUpperCase()} 1 × 2 · {num(totalEvents)} events · {raws.length} samples
          </h2>
          <div className="row wrap">
            <div className="hdMode" role="group" aria-label="Map layout">
              <button className={split ? '' : 'active'} aria-pressed={!split} onClick={() => setSplit(false)}>
                Combined Map
              </button>
              <button
                className={split ? 'active' : ''}
                aria-pressed={split}
                data-testid="split-by-condition"
                onClick={() => setSplit(true)}
              >
                Split by Condition
              </button>
            </div>
            <select aria-label="Color by" value={colorBy} onChange={(e) => paint(e.target.value)}>
              <option value="">Cluster</option>
              <option value="@condition">Condition</option>
              <option value="@sample">Sample</option>
              <optgroup label="Marker expression">
                {channels.map((ch, j) => (
                  <option key={ch} value={ch}>
                    {labels[j]}
                  </option>
                ))}
              </optgroup>
            </select>
          </div>
        </div>
        <WebGlScatter
          x={result.embedding[0]}
          y={result.embedding[1]}
          rgba={rgba}
          groups={clusterIds}
          selected={selected}
          ring={colorBy ? ringColor(s.light) : null}
          panels={panels}
          width={split ? 640 : 900}
          height={split ? 512 : 720}
          label={result.embeddingMethod.toUpperCase() + ' of the cohort'}
          describe={(row) =>
            'C' +
            (clusterIds[row] + 1) +
            ' · ' +
            sampleSummaries[sampleIndices[row]].sampleName +
            ' · ' +
            info[sampleIndices[row]].condition +
            (marker >= 0
              ? ' · ' + labels[marker] + ' ' + num(concat.data[row * channels.length + marker], 2)
              : '')
          }
          onSelect={select}
        />
        {split && (
          <p className="hdNote">
            Panels share both axes and show the same number of events. Percentages use every sampled event.
          </p>
        )}
        {marker >= 0 ? (
          <MarkerColorbar label={labels[marker]} reset={() => paint('')} />
        ) : colorBy ? (
          <div className="clusterLegend" role="group" aria-label="Color legend">
            {(colorBy === '@condition' ? conditions : sampleSummaries.map((x) => x.sampleName)).map((name, i) => (
              <span className="row hdNote" key={i}>
                <span
                  className="clusterSwatch"
                  style={{ background: css(colorBy === '@condition' ? conditionRgb(i) : clusterRgb(i)) }}
                />
                {name}
              </span>
            ))}
          </div>
        ) : (
          <ClusterLegend sizes={result.clusterSizes} selected={selected} select={select} />
        )}
      </section>

      <section className="card blockPanel" data-testid="cluster-inspector">
        <h2>
          Cluster C{selected + 1}
          {phenotypes[selected].text && ' · ' + phenotypes[selected].text}
        </h2>
        <p>
          {num(result.clusterSizes[selected])} of {num(totalEvents)} sampled events.{' '}
          {phenotypes[selected].detail}
        </p>
        <div className="row wrap">
          <label>
            Baseline
            <select value={baseline} onChange={(e) => setBaseline(e.target.value)}>
              {conditions.map((x) => (
                <option key={x}>{x}</option>
              ))}
            </select>
          </label>
          <label>
            Treatment
            <select value={treatment ?? ''} onChange={(e) => setTreatment(e.target.value)}>
              {!treatment && <option value="">None</option>}
              {conditions
                .filter((x) => x !== baseline)
                .map((x) => (
                  <option key={x}>{x}</option>
                ))}
            </select>
          </label>
          <label>
            <input type="checkbox" checked={paired} onChange={(e) => setPaired(e.target.checked)} />
            Pair by donor
          </label>
        </div>
        {warnings.length > 0 && (
          <div className="warnBanner" role="note" data-testid="cohort-warnings">
            {warnings.map((text) => (
              <div key={text}>{text}</div>
            ))}
          </div>
        )}
        {differential && (
          <>
            <h3>Differential state · C{selected + 1}</h3>
            <div className="tableScroll">
              <table className="hdStates" data-testid="differential-state">
                <thead>
                  <tr>
                    <th>Marker</th>
                    <th>{baseline}</th>
                    <th>{treatment}</th>
                    <th>Δ median</th>
                    <th>p</th>
                    <th>q (BH)</th>
                  </tr>
                </thead>
                <tbody>
                  {differential.differentialState
                    .filter((row) => row.cluster === selected)
                    .map((row) => (
                      <tr key={row.channel}>
                        <th>{labels[channels.indexOf(row.channel)]}</th>
                        <td>{num(row.baselineMedian ?? NaN, 3)}</td>
                        <td>{num(row.treatmentMedian ?? NaN, 3)}</td>
                        <td>{signed(row.deltaMedian, 3)}</td>
                        <td>{probability(row.pValue)}</td>
                        <td className={significant(row.qValue)}>{probability(row.qValue)}</td>
                      </tr>
                    ))}
                </tbody>
              </table>
            </div>
            <p className="hdNote">Mean of per-replicate medians, on the transformed scale (0 to 1).</p>
          </>
        )}
        <div className="row wrap">
          <button
            data-testid="promote-cluster"
            disabled={!!blocked || stale}
            title={blocked || (stale ? 'Run again to match the current data and settings first.' : undefined)}
            onClick={() =>
              promote({
                method: result.clusterMethod,
                clusterCount,
                selected,
                sampleIndices: Uint32Array.from(rows.kept, (row) => eventIndices[row]),
                clusterIds: Int32Array.from(rows.kept, (row) => clusterIds[row]),
                parent: config.id,
                rationale:
                  'Fixed event membership · cohort of ' +
                  raws.length +
                  ' samples · seed ' +
                  config.seed +
                  ' · ' +
                  channels.join(', '),
              })
            }
          >
            Promote C{selected + 1} to Gate · {num(promoted)}/{num(rows.kept.length)}
          </button>
          <button
            data-testid="save-codebook"
            disabled={!codebook || !!saved}
            title={
              codebook ? undefined : 'Leiden has no codebook. Cluster with FlowSOM to save one.'
            }
            onClick={saveCodebook}
          >
            {saved ? 'Codebook Saved' : 'Save Codebook to Workspace'}
          </button>
        </div>
        <p className="hdNote">
          {blocked ||
            'The gate applies to the active sample, ' +
              study.samples[s.index].name +
              (rows.kept.length < rows.total
                ? '. It holds an even selection of ' + num(PROMOTE_LIMIT) + ' of its ' + num(rows.total) + ' sampled events.'
                : '.')}
        </p>
      </section>

      <section className="card blockPanel hdWide">
        <h2>{clusterName} · Cluster × marker and differential abundance</h2>
        <p>
          Column z-scores of median expression, then mean percent of sample in each condition. Suggested labels
          rank markers against the other clusters in this run.
          {contrast && ' Differences are ' + treatment + ' minus ' + baseline + '.'}
        </p>
        <ClusterHeatmap
          channels={channels}
          labels={labels}
          zScores={result.heatmapZScores}
          medians={result.heatmapMedians}
          selected={selected}
          colorBy={colorBy}
          select={select}
          paint={paint}
          extraHead={
            <>
              <th className="hdStatHead hdPhenotype hdFirst">Suggested label</th>
              {conditions.map((x) => (
                <th key={x} className="hdStatHead">
                  {x} %
                </th>
              ))}
              {contrast && (
                <>
                  <th className="hdStatHead hdFirst" title="Difference in percentage points of sample">
                    Δ pp
                  </th>
                  <th className="hdStatHead">log2FC</th>
                  <th className="hdStatHead">{differential.test === 'paired' ? 'Paired p' : 'Welch p'}</th>
                  <th className="hdStatHead">q (BH)</th>
                </>
              )}
            </>
          }
          extraCells={(i) => (
            <>
              <td className="hdPhenotype hdFirst" title={phenotypes[i].detail}>
                {phenotypes[i].text || '—'}
              </td>
              {conditions.map((x) => (
                <td key={x} className="hdStat">
                  {num(percents.get(x)?.[i] ?? NaN, 1)}
                </td>
              ))}
              {contrast && (
                <>
                  <td className="hdStat hdFirst">{signed(contrast[i].deltaPct, 1)}</td>
                  <td className="hdStat">{signed(contrast[i].log2FoldChange, 2)}</td>
                  <td className="hdStat">{probability(contrast[i].pValue)}</td>
                  <td className={'hdStat' + significant(contrast[i].qValue)}>
                    {probability(contrast[i].qValue)}
                  </td>
                </>
              )}
            </>
          )}
        />
        <div className="row spread wrap">
          <div className="hdSampleList">
            {sampleSummaries.map((sample, i) => (
              <span key={sample.sampleId}>
                {sample.sampleName}{' '}
                <small>
                  {info[i].condition}
                  {info[i].donor && ' · ' + info[i].donor} · {num(sample.sampledCount)}
                </small>
              </span>
            ))}
          </div>
          <button className="flat" onClick={() => s.setTab('stats')}>
            Edit conditions
          </button>
        </div>
        {inferred && (
          <p className="hdNote">
            Some conditions and donors were guessed from sample names. Confirm them in Stats &amp; Assays before
            you rely on the statistics.
          </p>
        )}
      </section>
    </div>
  );
}

export function HighDimExplorer() {
  const s = useStudio(),
    { data, study } = s;
  const { documentId } = getState();
  const shared = useSyncExternalStore(subscribeCohort, () => cohort);
  const current: CohortState = shared.documentId === documentId ? shared : {};
  const { done } = current;
  const markers = data.channels.filter((c) => !c.isScatterOrTime && !c.name.startsWith('Cluster_'));
  const [view, setView] = useState<'single' | 'cohort'>(done || current.running ? 'cohort' : 'single');
  const isCohort = view === 'cohort';
  const [channels, check] = useState(done?.config.channels ?? markers.map((c) => c.name)),
    [n, setN] = useState(1200);
  const [method, setMethod] = useState<'umap' | 'pca'>(done?.config.method ?? 'pca'),
    [cluster, setCluster] = useState<'flowsom' | 'leiden'>(done?.config.cluster ?? 'flowsom');
  const [eventsPerSample, setEventsPerSample] = useState(done?.config.eventsPerSample ?? 2000),
    [mode, setMode] = useState<'equal' | 'proportional'>(done?.config.mode ?? 'equal'),
    [metaClusters, setMetaClusters] = useState(done?.config.metaClusters ?? 8),
    [seed, setSeed] = useState(done?.config.seed ?? 42);
  const [colorBy, paint] = useState(''),
    [selected, select] = useState(0);
  const [config, set] = useState({ method, cluster, n, channels, id: s.gateId });
  const mask = s.mask(config.id);
  const activeTransforms = s.sample.transforms ?? study.workspace.transforms;
  const { value, error } = useResult(
    async () =>
      s.ev && (config.id === 'root' || mask)
        ? run('dim', data, config.channels, config.n, config.method, config.cluster, mask, activeTransforms)
        : undefined,
    [data, config, mask, !!s.ev, activeTransforms],
  );
  // Cluster numbers from one mode mean nothing in the other.
  const show = (next: typeof view) => {
    setView(next);
    select(0);
  };
  const promote = usePromote();
  const c = value?.clusters;
  const marker = resolveChannelIndex(data, colorBy);
  const rgba = useMemo(() => {
    if (!value) return undefined;
    const { clusters, embedding } = value;
    if (marker < 0) return paintPoints(clusters.clusterIds.length, (i) => clusterRgb(clusters.clusterIds[i]));
    const ch = data.channels[marker];
    const expression = transformColumn(
      Float32Array.from(embedding.sampleIndices, (event) => data.columns[marker][event]),
      activeTransforms[ch.name] ?? defaultTransformForChannel(ch, data.modality),
    );
    const { min, span } = normalizeMarkerRange(expression);
    return paintPoints(expression.length, (i) => turboRgb((expression[i] - min) / span));
  }, [value, marker, data, activeTransforms]);

  // Cohort runs need every marker in every sample.
  const members = cohortMembers(study);
  const missing = useMemo(
    () =>
      new Set(
        markers
          .filter((m) => cohortMembers(study).some((x) => resolveChannelIndex(x.data, m.name) < 0))
          .map((m) => m.name),
      ),
    [data, study.samples],
  );
  const shownChannels = isCohort ? channels.filter((ch) => !missing.has(ch)) : channels;
  const requested: CohortConfig = {
    method,
    cluster,
    channels: shownChannels,
    id: s.gateId,
    eventsPerSample,
    mode,
    metaClusters,
    seed,
  };
  const controlsChanged = !!done && JSON.stringify(done.config) !== JSON.stringify(requested);
  const inputsChanged = useMemo(() => {
    if (!done) return false;
    const now = cohortKey(study, s.exclude, done.config);
    return now.length !== done.key.length || now.some((x, i) => x !== done.key[i]);
  }, [done, study.samples, study.workspace.transforms, s.exclude]);
  const integer = (x: number, min: number, max: number) => Number.isInteger(x) && x >= min && x <= max;
  const invalid =
    members.length < 2
      ? 'Cohort mode needs at least two biological samples. Controls are not included.'
      : shownChannels.length < 2
        ? 'Choose at least two markers.'
        : !integer(eventsPerSample, 20, 10000)
          ? 'Choose 20 to 10,000 events per sample.'
          : cluster === 'flowsom' && !integer(metaClusters, 2, 50)
            ? 'Choose 2 to 50 clusters.'
            : !integer(seed, 0, 2 ** 31 - 1)
              ? 'Use a whole number of zero or more as the seed.'
              : '';
  const population = s.gate?.name ?? 'All Events';
  const isStale =
    Boolean(c) &&
    (config.method !== method ||
      config.cluster !== cluster ||
      config.n !== n ||
      config.id !== s.gateId ||
      config.channels.join('|') !== channels.join('|'));
  const colorByLabel = colorBy ? markers.find((m) => m.name === colorBy)?.stain || colorBy : '';
  return (
    <div className="page">
      <div>
        <h1>High-Dim Explorer</h1>
        <p className="tabSubtitle">
          Run seeded PCA or UMAP with FlowSOM / Leiden clustering on the active population, inspect marker
          heatmaps, compare conditions across samples, and promote clusters into gates.
        </p>
      </div>
      <div className="hdMode" role="group" aria-label="Samples to analyze">
        <button className={isCohort ? '' : 'active'} aria-pressed={!isCohort} onClick={() => show('single')}>
          Single Sample
        </button>
        <button
          className={isCohort ? 'active' : ''}
          aria-pressed={isCohort}
          data-testid="cohort-mode"
          onClick={() => show('cohort')}
        >
          Concatenated Cohort (All Samples)
        </button>
      </div>
      <div className="row wrap hdControls">
        {(['pca', 'umap'] as const).map((m) => (
          <button className={m === method ? 'active' : ''} key={m} onClick={() => setMethod(m)}>
            {m.toUpperCase()}
          </button>
        ))}
        {(['flowsom', 'leiden'] as const).map((m) => (
          <button className={m === cluster ? 'active' : ''} key={m} onClick={() => setCluster(m)}>
            {m === 'flowsom' ? 'FlowSOM' : 'Leiden'}
          </button>
        ))}
        {isCohort ? (
          <>
            <label>
              Events per sample
              <input
                type="number"
                min={20}
                max={10000}
                value={eventsPerSample}
                onChange={(e) => setEventsPerSample(+e.target.value)}
              />
            </label>
            <label>
              Subsampling
              <select value={mode} onChange={(e) => setMode(e.target.value as typeof mode)}>
                <option value="equal">Equal</option>
                <option value="proportional">Proportional</option>
              </select>
            </label>
            {cluster === 'flowsom' && (
              <label>
                Clusters
                <input
                  type="number"
                  min={2}
                  max={50}
                  value={metaClusters}
                  onChange={(e) => setMetaClusters(+e.target.value)}
                />
              </label>
            )}
            <label>
              Seed
              <input type="number" min={0} value={seed} onChange={(e) => setSeed(+e.target.value)} />
            </label>
          </>
        ) : (
          <label>
            Events
            <input type="number" min={20} max={5000} value={n} onChange={(e) => setN(+e.target.value)} />
          </label>
        )}
        <button
          className="primary"
          data-testid="run-dimred"
          disabled={isCohort && (!!invalid || !!current.running)}
          onClick={() => {
            select(0);
            if (isCohort) void runCohort(study, s.exclude, documentId, requested);
            else set({ method, cluster, n, channels, id: s.gateId });
          }}
        >
          Run on {population}
          {isCohort && ' · ' + members.length + ' samples'}
        </button>
      </div>
      <div className="row wrap">
        {markers.map((m) => {
          const unavailable = isCohort && missing.has(m.name);
          return (
            <label key={m.name} title={unavailable ? 'Not measured in every sample' : undefined}>
              <input
                type="checkbox"
                disabled={unavailable}
                checked={channels.includes(m.name) && !unavailable}
                onChange={(e) =>
                  check(e.target.checked ? [...channels, m.name] : channels.filter((a) => a !== m.name))
                }
              />
              {m.stain || m.name}
            </label>
          );
        })}
      </div>
      {isCohort ? (
        <>
          {invalid && (
            <div className="warnBanner" role="note">
              {invalid}
            </div>
          )}
          {current.error && (
            <div className="hdError" role="alert">
              {current.error}
            </div>
          )}
          {current.running ? (
            <p role="status">
              Computing the shared map and clusters for up to {num(members.length * eventsPerSample)} events. Other
              plots update when this finishes.
            </p>
          ) : done && (controlsChanged || inputsChanged) ? (
            <div className="warnBanner" role="note" data-testid="highdim-stale-banner">
              <strong>{inputsChanged ? 'Data or gates changed' : 'Settings changed'}, not yet applied:</strong>{' '}
              these results are from the previous run. Click <strong>Run on {population}</strong> to update them.
            </div>
          ) : null}
          {done ? (
            <CohortView
              key={done.config.id + done.raws.length}
              done={done}
              stale={inputsChanged}
              selected={selected}
              select={select}
              colorBy={colorBy}
              paint={paint}
            />
          ) : (
            !current.running &&
            !invalid && (
              <p>
                Combine {members.length} samples into one map so clusters mean the same thing in each. Only the
                biological samples are included, not the controls.
              </p>
            )
          )}
        </>
      ) : (
        <>
          {isStale && c && (
            <div className="warnBanner" role="note" data-testid="highdim-stale-banner">
              <strong>Settings changed — not yet applied:</strong> displaying completed{' '}
              <code>{config.method.toUpperCase()}</code> +{' '}
              <code>{config.cluster === 'flowsom' ? 'FlowSOM' : 'Leiden'}</code> run (
              {num(c.sampleIndices.length)} events). Click <strong>Run on {population}</strong> to recompute with
              your new controls.
            </div>
          )}
          {value && c && rgba ? (
            <div className="grid grid-cols-2 gap-3">
              <section className="card blockPanel">
                <div className="row spread">
                  <h2>
                    {config.method.toUpperCase()} 1 × 2 · {num(c.sampleIndices.length)} events
                  </h2>
                  <select
                    aria-label="Color by"
                    value={marker < 0 ? '' : colorBy}
                    onChange={(e) => paint(e.target.value)}
                  >
                    <option value="">Cluster ID</option>
                    {markers.map((m) => (
                      <option key={m.name} value={m.name}>
                        {m.stain || m.name}
                      </option>
                    ))}
                  </select>
                </div>
                <WebGlScatter
                  x={value.embedding.embedding[0]}
                  y={value.embedding.embedding[1]}
                  rgba={rgba}
                  groups={c.clusterIds}
                  selected={selected}
                  ring={marker < 0 ? null : ringColor(s.light)}
                  panels={ALL_POINTS}
                  label={config.method.toUpperCase() + ' of ' + s.sample.name}
                  describe={(row) => 'C' + (c.clusterIds[row] + 1)}
                  onSelect={select}
                />
                {marker >= 0 ? (
                  <MarkerColorbar label={colorByLabel} reset={() => paint('')} />
                ) : (
                  <ClusterLegend sizes={c.clusterSizes} selected={selected} select={select} />
                )}
              </section>
              <section className="card blockPanel">
                <h2>{c.method === 'flowsom' ? 'FlowSOM' : 'Leiden'} · Cluster × marker</h2>
                <p>
                  Column z-scores of median expression (blue low / red high). Click a cluster row to select, or a
                  marker column header to color the plot.
                </p>
                <ClusterHeatmap
                  channels={c.channels}
                  labels={c.channels.map((ch) => channelLabel(data, ch))}
                  zScores={c.heatmapZScores}
                  medians={c.heatmapMedians}
                  selected={selected}
                  colorBy={colorBy}
                  select={select}
                  paint={paint}
                />
                <p>
                  Cluster C{selected + 1} · {num(c.clusterSizes[selected])} sampled events of{' '}
                  {num(c.sampleIndices.length)} ·{' '}
                  {num((100 * c.clusterSizes[selected]) / c.sampleIndices.length, 1)}% of subsample (membership is
                  frozen upon promotion)
                </p>
                <button
                  data-testid="promote-cluster"
                  onClick={() =>
                    promote({
                      method: c.method,
                      clusterCount: c.clusterCount,
                      selected,
                      sampleIndices: c.sampleIndices,
                      clusterIds: c.clusterIds,
                      parent: config.id,
                      rationale: 'Fixed event membership · seed 42 · ' + config.channels.join(', '),
                    })
                  }
                >
                  Create frozen {c.method === 'flowsom' ? 'FlowSOM' : 'Leiden'} C{selected + 1} gate ·{' '}
                  {num(c.clusterSizes[selected])}/{num(c.sampleIndices.length)}
                </button>
              </section>
            </div>
          ) : (
            (error ?? 'Computing embedding and clusters…')
          )}
        </>
      )}
    </div>
  );
}
