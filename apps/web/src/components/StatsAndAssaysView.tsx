import type { jobs } from '../workers/engine';
import { useEffect, useMemo, useRef, useState } from 'react';
import * as c from '@flowcyto/cyto-core';
import type { Sample, Study } from '../store/model';
import { gatesHaveCompRef } from '../store/model';
import { inferConditionFromText } from '../store/sampleNaming';
import { useStudio } from '../store/workspaceStore';
import { run, useResult } from '../store/compute';

import { Channel, Icon, num, save } from './UI';
import {
  PipelineDagBar,
  type PipelineCohortSummary,
  type PipelineCytoNormSummary,
  type PipelineSection,
} from './PipelineDagBar';
import {
  buildSigCurveHandoff,
  sendHandoffToSigCurve,
  stableHandoffId,
} from '../store/sigcurveHandoff';
import './pipeline-stats.css';

const syncedHandoffIds = new Set<string>();

const headers = [
  'Population',
  'Count',
  '% Parent',
  '% Total',
  'MFI',
  'gMFI',
  'Median',
  'rSD',
  'CV%',
  'rCV%',
  'Stain Index',
];

type Result = ReturnType<typeof jobs.stats>;
type StudioTab = 'metadata' | 'cohort-stats' | 'cytonorm';
type CohortMetric = 'pctParent' | 'pctTotal' | 'mfi' | 'median';

interface BatchAnchorEntry {
  id: string;
  batchId: string;
  sampleIdx: number;
}

interface AlignmentPreviewState {
  sampleIdx: number;
  sampleName: string;
  batchId: string;
  applied: c.ApplyCytoNormResult;
  clusterCounts: number[];
  channelDetails: Array<{
    channel: string;
    stain: string;
    meanDelta: number;
    sampleW1: number;
    anchorEmdReduction?: number;
    preMedian: number;
    postMedian: number;
  }>;
}

const CSV_FORMULA_PREFIX_RE = /^[=+\-@\t\r]/;

function csvEscape(v: string | number | boolean | null | undefined): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : '';
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
  let s = String(v);
  if (CSV_FORMULA_PREFIX_RE.test(s)) s = `'${s}`;
  return '"' + s.replaceAll('"', '""') + '"';
}

function formatPValue(p: number | null): string {
  if (p === null || !Number.isFinite(p)) return '—';
  if (p < 0.0001) return p.toExponential(2);
  return p.toFixed(4);
}

function sigBadge(q: number | null, alpha: number): { label: string; tone: 'pass' | 'warn' | 'neutral' } {
  if (q === null || !Number.isFinite(q)) return { label: '—', tone: 'neutral' };
  if (q < 0.001) return { label: '***', tone: 'pass' };
  if (q < 0.01) return { label: '**', tone: 'pass' };
  if (q < alpha) return { label: '*', tone: 'pass' };
  return { label: 'ns', tone: 'neutral' };
}

function sampleStableId(sample: Sample, idx: number, allSamples: readonly Sample[]): string {
  const rawName = sample.raw.sampleName?.trim() || sample.fileName?.trim() || `Sample_${idx + 1}`;
  const duplicates = allSamples.filter(
    (item) => (item.raw.sampleName?.trim() || item.fileName?.trim()) === rawName,
  ).length;
  return duplicates > 1 ? `${rawName}#${idx + 1}` : rawName;
}

export function inferMetadataFromSample(
  sample: Sample,
  idx: number,
  allSamples: readonly Sample[],
): c.SampleMetadataRow {
  const sampleId = sampleStableId(sample, idx, allSamples);
  const combined = [sample.name, sample.fileName, sample.raw.sampleName].filter(Boolean).join(' ');
  const normalized = combined.replace(/\.(fcs|lmd)$/i, '');
  const tokenized = normalized.replace(/[._-]+/g, ' ');

  // Condition heuristic aligned with HighDimExplorer via shared CONDITION_RULES
  let condition: string;
  if (sample.role === 'fmo' || /\bfmo\b/i.test(tokenized)) {
    condition = 'FMO';
  } else if (sample.role === 'unstained' || /\bunstained\b/i.test(tokenized)) {
    condition = 'Unstained';
  } else if (sample.role === 'single_stain') {
    condition = 'Single Stain';
  } else {
    condition = inferConditionFromText(combined, 'Unassigned');
  }

  // Donor heuristic
  const donorMatch =
    normalized.match(/(?:donor|patient|subj(?:ect)?|pt|hd)[_\s-]?(\d+[a-z]?)/i) ??
    normalized.match(/(?:^|[\s_-])D(\d+)(?:$|[\s_-])/);
  const donor = donorMatch ? `Donor ${donorMatch[1]}` : '';

  // Timepoint heuristic
  const tpMatch = normalized.match(
    /(?:^|[\s_-])(T\d+|Day[\s_-]?\d+|Wk[\s_-]?\d+|W\d+|\d+\s?(?:h|hr|hrs|min|wk)|Pre|Post|Baseline)(?:$|[\s_-])/i,
  );
  const timepoint = tpMatch ? tpMatch[1].replace(/[_-]+/g, ' ') : '';

  // Batch heuristic
  const batchMatch = normalized.match(/(?:batch|plate|exp(?:eriment)?|run)[_\s-]?([a-z0-9]+)/i);
  const batch = batchMatch ? `Batch ${batchMatch[1].toUpperCase()}` : 'Batch 1';

  // Well heuristic (FCS keywords or filename token like A01..H12)
  const kwWell = (sample.raw.keywords['WELL ID'] ?? sample.raw.keywords['$WELLID'] ?? '').trim();
  const wellMatch = normalized.match(/(?:^|[\s_-])([A-H](?:0?[1-9]|1[0-2]))(?:$|[\s_-])/);
  const well = kwWell || (wellMatch ? wellMatch[1] : '');

  return {
    sampleId,
    sampleName: sample.name || sample.raw.sampleName || `Sample ${idx + 1}`,
    condition,
    donor: donor || undefined,
    timepoint: timepoint || undefined,
    batch: batch || undefined,
    well: well || undefined,
  };
}

function buildMetadataRows(study: Study, includeControls: boolean): c.SampleMetadataRow[] {
  const bioIndices = study.samples
    .map((sample, idx) => ({ sample, idx }))
    .filter(({ sample }) => includeControls || sample.role === 'sample');
  const targets = bioIndices.length > 0 ? bioIndices : study.samples.map((sample, idx) => ({ sample, idx }));
  const saved = study.workspace.sampleMetadata ?? [];

  return targets.map(({ sample, idx }) => {
    const inferred = inferMetadataFromSample(sample, idx, study.samples);
    const existing = saved.find(
      (row) =>
        row.sampleId === inferred.sampleId ||
        row.sampleName === sample.name ||
        row.sampleName === sample.raw.sampleName ||
        (sample.fileName && row.sampleName === sample.fileName),
    );
    if (!existing) return inferred;
    return {
      ...existing,
      sampleId: inferred.sampleId,
      sampleName: sample.name || existing.sampleName,
    };
  });
}

function parseDelimitedTable(text: string): string[][] {
  const lines = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n').filter((l) => l.trim().length > 0);
  if (lines.length === 0) return [];
  const delimiter = lines[0].includes('\t') && !lines[0].includes(',') ? '\t' : ',';
  const rows: string[][] = [];
  for (const line of lines) {
    const cols: string[] = [];
    let cur = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (inQuotes) {
        if (ch === '"' && line[i + 1] === '"') {
          cur += '"';
          i++;
        } else if (ch === '"') {
          inQuotes = false;
        } else {
          cur += ch;
        }
      } else if (ch === '"') {
        inQuotes = true;
      } else if (ch === delimiter) {
        cols.push(cur.trim());
        cur = '';
      } else {
        cur += ch;
      }
    }
    cols.push(cur.trim());
    rows.push(cols);
  }
  return rows;
}

function normalizeKey(s: string): string {
  return s
    .trim()
    .toLowerCase()
    .replace(/\.(fcs|lmd)$/i, '')
    .replace(/[\s_-]+/g, '');
}

function cleanMetadataForWorkspace(rows: readonly c.SampleMetadataRow[]): c.SampleMetadataRow[] {
  return rows.map((row) => {
    const out: c.SampleMetadataRow = {
      sampleId: row.sampleId,
      sampleName: row.sampleName,
      condition: row.condition.trim() || 'Unassigned',
    };
    if (row.donor?.trim()) out.donor = row.donor.trim();
    if (row.timepoint?.trim()) out.timepoint = row.timepoint.trim();
    if (row.batch?.trim()) out.batch = row.batch.trim();
    if (row.well?.trim()) out.well = row.well.trim();
    if (typeof row.replicate === 'number' && Number.isFinite(row.replicate)) out.replicate = row.replicate;
    return out;
  });
}

function deriveBatchAnchors(
  study: Study,
  metadataRows: readonly c.SampleMetadataRow[],
  sampleIndexById: ReadonlyMap<string, number>,
): BatchAnchorEntry[] {
  const byBatch = new Map<string, number>();
  for (const row of metadataRows) {
    const b = row.batch?.trim();
    const idx = sampleIndexById.get(row.sampleId);
    if (b && idx !== undefined && !byBatch.has(b)) {
      byBatch.set(b, idx);
    }
  }
  if (byBatch.size >= 2) {
    return Array.from(byBatch.entries()).map(([batchId, sampleIdx], i) => ({
      id: `anchor_${i}_${batchId}`,
      batchId,
      sampleIdx,
    }));
  }
  if (study.samples.length >= 2) {
    return [
      { id: 'anchor_0', batchId: 'Batch 1', sampleIdx: 0 },
      { id: 'anchor_1', batchId: 'Batch 2', sampleIdx: 1 },
    ];
  }
  return study.samples.length === 1 ? [{ id: 'anchor_0', batchId: 'Batch 1', sampleIdx: 0 }] : [];
}

function quickMedian(col: Float32Array): number {
  const finite: number[] = [];
  const step = Math.max(1, Math.floor(col.length / 8000));
  for (let i = 0; i < col.length; i += step) {
    if (Number.isFinite(col[i])) finite.push(col[i]);
  }
  if (!finite.length) return NaN;
  finite.sort((a, b) => a - b);
  const mid = finite.length >> 1;
  return finite.length % 2 === 1 ? finite[mid] : (finite[mid - 1] + finite[mid]) / 2;
}

function effectSizeLabel(name: c.CohortStatisticsResult['effectSizeName']): string {
  switch (name) {
    case 'hedges-g':
      return "Hedges' g";
    case 'cohens-dz':
      return "Cohen's dz";
    case 'rank-biserial':
      return 'Rank-biserial r';
    case 'eta-squared':
      return 'η²';
    case 'epsilon-squared':
      return 'ε²';
  }
}

function Assays({ cycle: a, proliferation: b, beads }: Result) {
  if (a || b)
    return (
      <div className={'grid gap-3 assayFit ' + (a && b ? 'grid-cols-2' : 'grid-cols-1')}>
        {a && (
          <section className="card blockPanel">
            <h2>Cell-Cycle DNA Fit (Broadened-Polynomial Model)</h2>
            <p>
              {a.dnaChannel} · Fitted fractions: G0/G1 {num(a.pctG0G1, 1)}% · S {num(a.pctS, 1)}% · G2/M{' '}
              {num(a.pctG2M, 1)}%
            </p>
            <svg viewBox="0 0 480 170" role="img" aria-label="Cell-cycle DNA intensity histogram and model fit">
              {(['observed', 'fitted', 'g0g1', 's', 'g2m'] as const).map((key, i) => {
                const max = Math.max(...a.fitCurve.map((p) => Math.max(p.observed, p.fitted)), 1);
                return (
                  <polyline
                    key={key}
                    fill="none"
                    stroke={['#85858e', '#5475ad', '#37836d', '#b57025', '#8b68ad'][i]}
                    strokeWidth="2"
                    points={a.fitCurve
                      .map((p, j) => [(j * 480) / a.fitCurve.length, 164 - (p[key] * 155) / max].join(','))
                      .join(' ')}
                  />
                );
              })}
            </svg>
            <p>
              X: DNA intensity · Y: relative count · Observed (gray) · Fit (blue) · G0/G1 (green) · S (amber) ·
              G2/M (purple) · G2/G1 {num(a.g2g1Ratio, 2)} · CV G1 {num(a.cvG1, 2)}% · Model fractions differ from
              hard 1D gate boundaries.
            </p>
          </section>
        )}
        {b && (
          <section className="card blockPanel">
            <h2>CFSE Proliferation Generations</h2>
            <p>
              {b.dyeChannel} · Division index {num(b.divisionIndex, 2)} · Proliferation index{' '}
              {num(b.proliferationIndex, 2)} · Expansion index {num(b.expansionIndex, 2)} · Replication index{' '}
              {num(b.replicationIndex, 2)} · {num(b.percentDivided, 1)}% precursor-weighted divided (bars show
              fitted event fraction per generation, distinct from raw CFSE-low gate %)
            </p>
            {b.generations.map((g) => {
              const maxFrac = Math.max(...b.generations.map((q) => q.fraction), 1e-6);
              return (
                <div className="barRow" key={g.generation}>
                  G{g.generation}
                  <div className="microBar" role="progressbar" aria-valuenow={g.fraction} aria-valuemax={maxFrac}>
                    <i style={{ width: Math.min(100, (g.fraction / maxFrac) * 100) + '%' }} />
                  </div>
                  <code>{num(100 * g.fraction, 1)}%</code>
                </div>
              );
            })}
          </section>
        )}
      </div>
    );
  if (beads)
    return (
      <section className="card blockPanel">
        <h2>Multiplex Cytokine Bead Assay</h2>
        <p className="smallText">
          Relative PE bars normalized to highest analyte median (
          {num(Math.max(...beads.analytes.map((x) => x.peMedian), 1))} RFU).
        </p>
        <table>
          <thead>
            <tr>
              <th>Analyte</th>
              <th>Events</th>
              <th>APC median</th>
              <th>PE median</th>
              <th>PE gMFI</th>
              <th>PE median intensity</th>
            </tr>
          </thead>
          <tbody>
            {beads.analytes.map((a) => (
              <tr key={a.id}>
                <th>{a.name}</th>
                <td>{a.count}</td>
                <td>{num(a.apcMedian)}</td>
                <td>{num(a.peMedian)}</td>
                <td>{num(a.peGMFI)}</td>
                <td>
                  {(() => {
                    const maxPe = Math.max(...beads.analytes.map((x) => x.peMedian), 1);
                    return (
                      <div className="microBar" role="progressbar" aria-valuenow={a.peMedian} aria-valuemax={maxPe}>
                        <i style={{ width: Math.min(100, (a.peMedian / maxPe) * 100) + '%' }} />
                      </div>
                    );
                  })()}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    );
  return null;
}

export function StatsAndAssaysView() {
  const s = useStudio(),
    { data, gates, study, root } = s;
  const [channel, set] = useState(s.view.x);
  const activeChannel = data.channels.some((ch) => ch.name === channel)
    ? channel
    : (data.channels[0]?.name ?? s.view.x);
  const [sort, order] = useState({ i: -1, d: 1 });
  const activeTransforms = s.sample.transforms ?? study.workspace.transforms;
  const { value, error } = useResult(
    () =>
      run('stats', data, gates, activeChannel, root, activeTransforms, {
        compensationMatrices: study.workspace.compensationMatrices,
        unmixingModels: study.workspace.unmixingModels,
        ...(gatesHaveCompRef(gates) ? { uncompensatedDataset: s.sample.raw } : {}),
      }),
    [
      data,
      s.sample.raw,
      gates,
      activeChannel,
      root,
      activeTransforms,
      study.workspace.compensationMatrices,
      study.workspace.unmixingModels,
    ],
  );
  const rows = value?.rows ?? [];
  const table = rows.map((r) => {
    const m = r.channels[activeChannel];
    return [
      r.gateName,
      r.count,
      r.pctParent,
      r.pctTotal,
      m?.mean ?? NaN,
      m?.gMFI ?? NaN,
      m?.median ?? NaN,
      m?.rSD ?? NaN,
      m?.cv ?? NaN,
      m?.rCV ?? NaN,
      r.stain,
    ];
  });
  if (sort.i >= 0)
    table.sort(
      (a, b) =>
        sort.d * (sort.i ? Number(a[sort.i]) - Number(b[sort.i]) : String(a[0]).localeCompare(String(b[0]))),
    );
  const [batch, toggle] = useState(false);
  const [sigcurveBusy, setSigcurveBusy] = useState(false);
  const [fcsGateId, setFcsGateId] = useState<string>(() => s.gateId ?? 'root');
  const [fcsRawEvents, setFcsRawEvents] = useState<boolean>(false);
  useEffect(() => {
    setFcsGateId((prev) => {
      if (prev === 'root') return s.gateId ?? 'root';
      return gates.some((g) => g.id === prev) ? prev : (s.gateId ?? 'root');
    });
  }, [s.gateId, gates]);
  const bioSampleCount = study.samples.filter((sm) => sm.role === 'sample').length;
  const fcsTargetGate = fcsGateId !== 'root' ? gates.find((g) => g.id === fcsGateId) : undefined;
  const fcsTargetCount = fcsTargetGate ? s.count(fcsTargetGate.id) : s.count();
  const group = useResult(
    async () =>
      batch
        ? run('groupStats', study.samples, activeChannel, s.exclude, study.workspace.transforms, {
            compensationMatrices: study.workspace.compensationMatrices,
            unmixingModels: study.workspace.unmixingModels,
          })
        : undefined,
    [
      batch,
      study.samples,
      activeChannel,
      s.exclude,
      study.workspace.transforms,
      study.workspace.compensationMatrices,
      study.workspace.unmixingModels,
    ],
  );
  const bioSampleIds = study.samples
    .filter((x) => x.role === 'sample')
    .map((x) => x.eventKey ?? x.raw.sampleName);
  const handoffId = stableHandoffId(
    study.workspace.id,
    study.fixture,
    bioSampleIds.length ? bioSampleIds : [s.sample.eventKey ?? s.sample.raw.sampleName],
  );
  const [hasSyncedSigCurve, setHasSyncedSigCurve] = useState(() => syncedHandoffIds.has(handoffId));
  const alreadySynced = hasSyncedSigCurve || syncedHandoffIds.has(handoffId);

  // ---------------------------------------------------------------------------
  // Wave 2C Studio State: Sample Metadata, Cohort Stats, CytoNorm Batch Alignment
  // ---------------------------------------------------------------------------
  const studioRef = useRef<HTMLElement>(null);
  const csvFileRef = useRef<HTMLInputElement>(null);
  const [studioOpen, setStudioOpen] = useState(true);
  const [studioTab, setStudioTab] = useState<StudioTab>('metadata');
  const [includeControls, setIncludeControls] = useState(false);

  const studyIdentity = `${study.workspace.id}|${study.fixture}|${study.samples.map((x) => x.raw.sampleName).join(',')}`;
  const [metadataRows, setMetadataRows] = useState<c.SampleMetadataRow[]>(() =>
    buildMetadataRows(study, false),
  );
  const [metadataDirty, setMetadataDirty] = useState(false);

  const sampleIndexById = useMemo(() => {
    const map = new Map<string, number>();
    study.samples.forEach((sample, idx) => {
      map.set(sampleStableId(sample, idx, study.samples), idx);
    });
    return map;
  }, [study.samples]);

  // Cohort Hypothesis Testing state
  const [design, setDesign] = useState<c.CohortDesign>('two-group-unpaired');
  const [nonParametric, setNonParametric] = useState(false);
  const [postHoc, setPostHoc] = useState<'tukey' | 'dunnett'>('tukey');
  const [baselineCondition, setBaselineCondition] = useState<string>('');
  const [treatmentCondition, setTreatmentCondition] = useState<string>('');
  const [cohortMetric, setCohortMetric] = useState<CohortMetric>('pctParent');
  const [alpha, setAlpha] = useState<number>(0.05);
  const [expandedFeatures, setExpandedFeatures] = useState<Record<string, boolean>>({});

  // CytoNorm Multi-Batch Alignment state
  const [batchAnchors, setBatchAnchors] = useState<BatchAnchorEntry[]>(() =>
    deriveBatchAnchors(study, buildMetadataRows(study, false), sampleIndexById),
  );
  const [includeScatterNorm, setIncludeScatterNorm] = useState(false);
  const availableNormChannels = useMemo(
    () =>
      data.channels.filter(
        (ch) => (includeScatterNorm || !ch.isScatterOrTime) && !ch.name.startsWith('Cluster_'),
      ),
    [data.channels, includeScatterNorm],
  );
  const [selectedNormChannels, setSelectedNormChannels] = useState<string[]>(() =>
    data.channels
      .filter((ch) => !ch.isScatterOrTime && !ch.name.startsWith('Cluster_'))
      .map((ch) => ch.name),
  );
  const [numClusters, setNumClusters] = useState<number>(5);
  const [cytoSeed, setCytoSeed] = useState<number>(42);
  const [fittedModel, setFittedModel] = useState<c.CytoNormModel | null>(
    () => study.workspace.batchNormModels?.at(-1)?.model ?? null,
  );
  const [modelName, setModelName] = useState<string>('CytoNorm Batch Model');
  const [cytoError, setCytoError] = useState<string>('');
  const [previewSampleIdx, setPreviewSampleIdx] = useState<number>(s.index);
  const [previewBatchId, setPreviewBatchId] = useState<string>('');
  const [alignmentPreview, setAlignmentPreview] = useState<AlignmentPreviewState | null>(null);

  // Re-initialize metadata, channels, and CytoNorm anchors when switching studies
  useEffect(() => {
    const nextMeta = buildMetadataRows(study, includeControls);
    setMetadataRows(nextMeta);
    setMetadataDirty(false);
    const idxMap = new Map<string, number>();
    study.samples.forEach((sample, idx) => idxMap.set(sampleStableId(sample, idx, study.samples), idx));
    setBatchAnchors(deriveBatchAnchors(study, nextMeta, idxMap));
    const defaultChs = (study.samples[0]?.data.channels ?? [])
      .filter((ch) => !ch.isScatterOrTime && !ch.name.startsWith('Cluster_'))
      .map((ch) => ch.name);
    setSelectedNormChannels(defaultChs);
    const latestSaved = study.workspace.batchNormModels?.at(-1);
    setFittedModel(latestSaved?.model ?? null);
    setModelName(latestSaved?.name ?? 'CytoNorm Batch Model');
    setCytoError('');
    setAlignmentPreview(null);
    setPreviewSampleIdx(0);
    setExpandedFeatures({});
  }, [studyIdentity, includeControls]);

  const distinctConditions = useMemo(
    () => Array.from(new Set(metadataRows.map((r) => r.condition.trim()).filter(Boolean))),
    [metadataRows],
  );

  const effectiveBaseline = distinctConditions.includes(baselineCondition)
    ? baselineCondition
    : (distinctConditions[0] ?? '');
  const effectiveTreatment =
    distinctConditions.includes(treatmentCondition) && treatmentCondition !== effectiveBaseline
      ? treatmentCondition
      : (distinctConditions.find((cond) => cond !== effectiveBaseline) ?? '');

  // Keep preview batch aligned with active model
  const activeModel = fittedModel ?? study.workspace.batchNormModels?.at(-1)?.model ?? null;
  const effectivePreviewSampleIdx = Math.min(previewSampleIdx, Math.max(0, study.samples.length - 1));
  const effectivePreviewBatchId =
    activeModel && activeModel.batches.some((b) => b.batchId === previewBatchId)
      ? previewBatchId
      : (activeModel?.batches[0]?.batchId ?? '');

  // Compute per-sample feature matrix for cohort statistics
  const cohortMatrix = useMemo(() => {
    const featureMeta = new Map<string, { name: string; parentId: string | null }>();
    const perSample = new Map<string, Map<string, number>>();

    for (const row of metadataRows) {
      const idx = sampleIndexById.get(row.sampleId);
      if (idx === undefined) continue;
      const sample = study.samples[idx];
      if (!sample) continue;
      try {
        const sampleTx = sample.transforms ?? study.workspace.transforms;
        const rootMask = s.exclude ? sample.qc.mask : undefined;
        const evaluation = c.evaluateGateDag(sample.data, sample.gates, {
          rootMask,
          transforms: sampleTx,
          compensationMatrices: study.workspace.compensationMatrices,
          unmixingModels: study.workspace.unmixingModels,
          uncompensatedDataset: sample.raw,
        });
        const stats = c.computePopulationStats(sample.data, sample.gates, {
          rootMask,
          channels: [activeChannel],
          transforms: sampleTx,
          evaluation,
          includeRoot: false,
        });
        const values = new Map<string, number>();
        for (const pop of stats) {
          if (!featureMeta.has(pop.gateId)) {
            featureMeta.set(pop.gateId, { name: pop.gateName, parentId: pop.parentId ?? null });
          }
          let val = NaN;
          if (cohortMetric === 'pctParent') {
            val = pop.parentCount > 0 && pop.pctParent !== null ? pop.pctParent : NaN;
          } else if (cohortMetric === 'pctTotal') {
            val = pop.totalCount > 0 && pop.pctTotal !== null ? pop.pctTotal : NaN;
          } else if (cohortMetric === 'mfi') {
            val = pop.channels[activeChannel]?.mean ?? NaN;
          } else {
            val = pop.channels[activeChannel]?.median ?? NaN;
          }
          values.set(pop.gateId, val);
        }
        perSample.set(row.sampleId, values);
      } catch {
        perSample.set(row.sampleId, new Map());
      }
    }

    const ids = Array.from(featureMeta.keys());
    const nameCounts = new Map<string, number>();
    for (const id of ids) {
      const name = featureMeta.get(id)!.name;
      nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
    }

    const preliminary = ids.map((id) => {
      const info = featureMeta.get(id)!;
      const parentName = info.parentId ? featureMeta.get(info.parentId)?.name : undefined;
      return (nameCounts.get(info.name) ?? 0) > 1 && parentName ? `${parentName} / ${info.name}` : info.name;
    });
    const prelimCounts = new Map<string, number>();
    for (const lbl of preliminary) prelimCounts.set(lbl, (prelimCounts.get(lbl) ?? 0) + 1);

    return ids.map((id, idx) => {
      const baseLabel = preliminary[idx];
      const label = (prelimCounts.get(baseLabel) ?? 0) > 1 ? `${baseLabel} (${id})` : baseLabel;
      const valuesBySample: Record<string, number> = {};
      for (const row of metadataRows) {
        const val = perSample.get(row.sampleId)?.get(id);
        if (val !== undefined && Number.isFinite(val)) {
          valuesBySample[row.sampleId] = val;
        }
      }
      return { feature: label, valuesBySample };
    });
  }, [
    metadataRows,
    sampleIndexById,
    study.samples,
    study.workspace.transforms,
    study.workspace.compensationMatrices,
    study.workspace.unmixingModels,
    activeChannel,
    s.exclude,
    cohortMetric,
  ]);

  // Execute runCohortStatisticalSuite live
  const cohortSuite = useMemo<{
    result: c.CohortStatisticsResult | null;
    error: string | null;
  }>(() => {
    if (cohortMatrix.length === 0) {
      return {
        result: null,
        error: 'No gated populations found. Draw or apply gates on Canvas to run cohort hypothesis testing.',
      };
    }
    if (distinctConditions.length < 2) {
      return {
        result: null,
        error:
          'Assign at least 2 distinct Conditions in the Sample Metadata table to compare groups (e.g. Healthy vs. Stimulated).',
      };
    }
    const cleanMeta = cleanMetadataForWorkspace(metadataRows);
    const isTwoGroup = design === 'two-group-unpaired' || design === 'two-group-paired';
    const opts: c.CohortStatisticsOptions = {
      design,
      nonParametric: design === 'multi-group-kruskal' ? true : design === 'multi-group-anova' ? false : nonParametric,
      alpha,
      aggregateByDonor: true,
    };
    if (isTwoGroup) {
      opts.baselineCondition = effectiveBaseline;
      opts.treatmentCondition = effectiveTreatment;
    } else {
      opts.baselineCondition = effectiveBaseline || undefined;
      if (design === 'multi-group-anova') {
        opts.postHoc = postHoc;
      }
    }
    try {
      const result = c.runCohortStatisticalSuite(cohortMatrix, cleanMeta, opts);
      return { result, error: null };
    } catch (e) {
      return { result: null, error: e instanceof Error ? e.message : String(e) };
    }
  }, [
    cohortMatrix,
    distinctConditions.length,
    metadataRows,
    design,
    nonParametric,
    postHoc,
    effectiveBaseline,
    effectiveTreatment,
    alpha,
  ]);

  const cohortSummary: PipelineCohortSummary = useMemo(
    () => ({
      testedFeatures: cohortSuite.result?.testedFeatures ?? 0,
      significantCount: cohortSuite.result?.rows.filter((r) => r.significant).length ?? 0,
      conditionCount: distinctConditions.length,
      metadataCount: metadataRows.length,
    }),
    [cohortSuite.result, distinctConditions.length, metadataRows.length],
  );

  const cytoNormSummary: PipelineCytoNormSummary | undefined = useMemo(() => {
    if (!activeModel) return undefined;
    return {
      batchCount: activeModel.batches.length,
      channelCount: activeModel.channels.length,
      maxCv: activeModel.clusterAbundanceCv.length ? Math.max(...activeModel.clusterAbundanceCv) : 0,
      savedCount: study.workspace.batchNormModels?.length ?? 0,
    };
  }, [activeModel, study.workspace.batchNormModels?.length]);

  const handleSelectPipelineSection = (section: PipelineSection) => {
    if (section === 'populations') return;
    setStudioOpen(true);
    setStudioTab(section);
    requestAnimationFrame(() => {
      studioRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  };

  const syncMetadataToWorkspace = (rows: readonly c.SampleMetadataRow[]) => {
    const cleaned = cleanMetadataForWorkspace(rows);
    const byId = new Map(cleaned.map((r) => [r.sampleId, r]));
    const existing = study.workspace.sampleMetadata ?? [];
    const merged = [...cleaned, ...existing.filter((r) => !byId.has(r.sampleId))];
    s.setStudy({
      ...study,
      workspace: {
        ...study.workspace,
        sampleMetadata: merged,
        updatedAt: new Date().toISOString(),
      },
    });
    return cleaned;
  };

  // Metadata Handlers
  const updateMetadataCell = (
    sampleId: string,
    field: 'condition' | 'donor' | 'timepoint' | 'batch' | 'well',
    val: string,
  ) => {
    const nextRows = metadataRows.map((row) =>
      row.sampleId === sampleId ? { ...row, [field]: val } : row,
    );
    setMetadataRows(nextRows);
    setMetadataDirty(false);
    syncMetadataToWorkspace(nextRows);
  };

  const saveMetadataToWorkspace = () => {
    const cleaned = syncMetadataToWorkspace(metadataRows);
    setMetadataRows(cleaned);
    setMetadataDirty(false);
    s.notify(`Saved metadata for ${cleaned.length} sample${cleaned.length === 1 ? '' : 's'} to workspace`);
  };

  const importMetadataCsv = async (file: File) => {
    const text = await file.text();
    const parsed = parseDelimitedTable(text);
    if (parsed.length < 2) {
      s.notify('CSV must include a header row and at least one data row.', 'warn');
      return;
    }
    const headerRow = parsed[0].map((h) => h.trim().toLowerCase().replace(/[\s_-]+/g, ''));
    const findCol = (aliases: string[]) => headerRow.findIndex((h) => aliases.includes(h));
    const sampleCol = findCol(['sampleid', 'sample', 'samplename', 'file', 'filename', 'name']);
    const condCol = findCol(['condition', 'group', 'treatment', 'arm', 'cohort', 'status']);
    const donorCol = findCol(['donor', 'subject', 'patient', 'donorid', 'subjectid', 'individual']);
    const tpCol = findCol(['timepoint', 'time', 'visit', 'day', 'tp']);
    const batchCol = findCol(['batch', 'plate', 'run', 'experiment', 'batchid']);
    const wellCol = findCol(['well', 'wellid', 'position']);

    if (sampleCol < 0) {
      s.notify('Could not find a Sample / SampleName / SampleID column in CSV.', 'warn');
      return;
    }

    const csvLookup = new Map<string, string[]>();
    for (let r = 1; r < parsed.length; r++) {
      const row = parsed[r];
      const key = normalizeKey(row[sampleCol] ?? '');
      if (key) csvLookup.set(key, row);
    }

    let matched = 0;
    const nextRows = metadataRows.map((row) => {
      const idx = sampleIndexById.get(row.sampleId);
      const sample = idx !== undefined ? study.samples[idx] : undefined;
      const candidates = [row.sampleId, row.sampleName, sample?.fileName, sample?.raw.sampleName]
        .filter((v): v is string => Boolean(v))
        .map(normalizeKey);
      const hit = candidates.map((k) => csvLookup.get(k)).find(Boolean);
      if (!hit) return row;
      matched++;
      return {
        ...row,
        condition: condCol >= 0 && hit[condCol] !== undefined ? hit[condCol] || row.condition : row.condition,
        donor: donorCol >= 0 ? hit[donorCol] || undefined : row.donor,
        timepoint: tpCol >= 0 ? hit[tpCol] || undefined : row.timepoint,
        batch: batchCol >= 0 ? hit[batchCol] || undefined : row.batch,
        well: wellCol >= 0 ? hit[wellCol] || undefined : row.well,
      };
    });

    if (matched === 0) {
      s.notify(`No rows in "${file.name}" matched loaded sample names.`, 'warn');
      return;
    }
    setMetadataRows(nextRows);
    setMetadataDirty(false);
    syncMetadataToWorkspace(nextRows);
    s.notify(`Imported CSV metadata for ${matched}/${metadataRows.length} samples from ${file.name}`);
  };

  const exportMetadataCsv = async () => {
    const header = ['SampleID', 'SampleName', 'Condition', 'Donor', 'Timepoint', 'Batch', 'Well'];
    const body = metadataRows.map((r) => [
      r.sampleId,
      r.sampleName,
      r.condition,
      r.donor ?? '',
      r.timepoint ?? '',
      r.batch ?? '',
      r.well ?? '',
    ]);
    const csvStr = [header, ...body].map((row) => row.map(csvEscape).join(',')).join('\n') + '\n';
    await save('sample-metadata.csv', csvStr, 'text/csv');
  };

  // Cohort Stats Handlers
  const handleDesignChange = (nextDesign: c.CohortDesign) => {
    setDesign(nextDesign);
    if (nextDesign === 'multi-group-anova') setNonParametric(false);
    if (nextDesign === 'multi-group-kruskal') setNonParametric(true);
  };

  const handleParametricToggle = (nextNonParametric: boolean) => {
    setNonParametric(nextNonParametric);
    if (design === 'multi-group-anova' && nextNonParametric) setDesign('multi-group-kruskal');
    else if (design === 'multi-group-kruskal' && !nextNonParametric) setDesign('multi-group-anova');
  };

  const exportCohortStatsCsv = async () => {
    const res = cohortSuite.result;
    if (!res) return;
    const condHeaders = res.conditions.flatMap((cond) =>
      nonParametric || res.design === 'multi-group-kruskal'
        ? [`${cond} Median`, `${cond} n`]
        : [`${cond} Mean`, `${cond} SD`, `${cond} n`],
    );
    const header = [
      'Population',
      'Metric',
      'Test',
      'N',
      ...condHeaders,
      'Delta',
      res.statisticName,
      'DF',
      'DF_Within',
      effectSizeLabel(res.effectSizeName),
      'PValue',
      'BH_FDR_QValue',
      'Significant',
      'PostHoc_Summary',
    ];
    const metricLabel =
      cohortMetric === 'pctParent'
        ? '% Parent'
        : cohortMetric === 'pctTotal'
          ? '% Total'
          : cohortMetric === 'mfi'
            ? `MFI (${activeChannel})`
            : `Median (${activeChannel})`;
    const body = res.rows.map((row) => {
      const condCells = res.conditions.flatMap((cond) => {
        const gs = row.groupSummaries.find((g) => g.group === cond);
        if (nonParametric || res.design === 'multi-group-kruskal') {
          return [gs?.median ?? '', gs?.n ?? 0];
        }
        return [gs?.mean ?? '', gs?.sd ?? '', gs?.n ?? 0];
      });
      const postHocStr = row.comparisons
        .map(
          (cmp) =>
            `${cmp.groupA} vs ${cmp.groupB}: p_adj=${formatPValue(cmp.adjustedPValue)}${cmp.significant ? '*' : ''}`,
        )
        .join(' ; ');
      return [
        row.feature,
        metricLabel,
        res.test,
        row.n,
        ...condCells,
        row.delta ?? '',
        row.statistic ?? '',
        row.df ?? '',
        row.dfWithin ?? '',
        row.effectSize ?? '',
        row.pValue ?? '',
        row.qValue ?? '',
        row.significant,
        postHocStr,
      ];
    });
    const csvStr = [header, ...body].map((row) => row.map(csvEscape).join(',')).join('\n') + '\n';
    await save('cohort-statistics.csv', csvStr, 'text/csv');
  };

  // CytoNorm Handlers
  const toggleNormChannel = (chName: string) => {
    setSelectedNormChannels((prev) =>
      prev.includes(chName) ? prev.filter((x) => x !== chName) : [...prev, chName],
    );
  };

  const fitCytoNorm = () => {
    setCytoError('');
    setAlignmentPreview(null);
    const anchorControlsByBatch: Record<string, c.FcsDataset> = {};
    for (const entry of batchAnchors) {
      const batchId = entry.batchId.trim();
      if (!batchId) {
        setCytoError('Every batch anchor row needs a non-empty Batch ID.');
        return;
      }
      if (Object.hasOwn(anchorControlsByBatch, batchId)) {
        setCytoError(`Duplicate Batch ID "${batchId}". Assign one unique anchor control per batch.`);
        return;
      }
      const sample = study.samples[entry.sampleIdx];
      if (!sample) {
        setCytoError(`Missing sample for batch "${batchId}".`);
        return;
      }
      anchorControlsByBatch[batchId] = sample.data;
    }
    const batchCount = Object.keys(anchorControlsByBatch).length;
    if (batchCount < 2) {
      setCytoError('CytoNorm requires anchor/bridge control samples from at least 2 batches.');
      return;
    }
    const validChannels = selectedNormChannels.filter((ch) =>
      data.channels.some((meta) => meta.name === ch),
    );
    if (validChannels.length === 0) {
      setCytoError('Select at least one marker channel to normalize.');
      return;
    }
    try {
      const k = Math.max(1, Math.min(50, Math.round(numClusters) || 5));
      const model = c.fitCytoNormModel({
        anchorControlsByBatch,
        channels: validChannels,
        transforms: study.workspace.transforms,
        numClusters: k,
        seed: Number.isFinite(cytoSeed) ? Math.round(cytoSeed) : 42,
      });
      setFittedModel(model);
      setModelName(`CytoNorm (${model.batches.length} batches, k=${model.numClusters})`);
      setPreviewBatchId(model.batches[0]?.batchId ?? '');
      const maxCv = model.clusterAbundanceCv.length ? Math.max(...model.clusterAbundanceCv) : 0;
      s.notify(
        maxCv > 0.5
          ? `Fitted CytoNorm model (max cluster CV ${maxCv.toFixed(2)} > 0.50 — consider lowering clusters)`
          : `Fitted CytoNorm model across ${model.batches.length} batches and ${model.channels.length} channels`,
        maxCv > 0.5 ? 'warn' : 'info',
      );
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setCytoError(msg);
      s.notify('CytoNorm fit failed: ' + msg, 'error');
    }
  };

  const saveCytoNormModel = () => {
    if (!activeModel) return;
    const trimmedName = modelName.trim() || `CytoNorm (${activeModel.batches.length} batches)`;
    const existing = study.workspace.batchNormModels ?? [];
    const entry = {
      id: `cytonorm_${Date.now().toString(36)}`,
      name: trimmedName,
      model: activeModel,
    };
    const nextModels = [...existing.filter((m) => m.name !== trimmedName), entry];
    s.setStudy({
      ...study,
      workspace: {
        ...study.workspace,
        batchNormModels: nextModels,
        updatedAt: new Date().toISOString(),
      },
    });
    s.notify(`Saved "${trimmedName}" to workspace (.flowcyto.json)`);
  };

  const removeSavedCytoNormModel = (id: string) => {
    const nextModels = (study.workspace.batchNormModels ?? []).filter((m) => m.id !== id);
    s.setStudy({
      ...study,
      workspace: {
        ...study.workspace,
        batchNormModels: nextModels,
        updatedAt: new Date().toISOString(),
      },
    });
    s.notify('Removed saved CytoNorm model from workspace');
  };

  const runAlignmentPreview = () => {
    if (!activeModel || !effectivePreviewBatchId) return;
    const sample = study.samples[effectivePreviewSampleIdx];
    if (!sample) return;
    setCytoError('');
    try {
      const applied = c.applyCytoNorm(sample.data, effectivePreviewBatchId, activeModel);
      const clusterCounts = new Array<number>(activeModel.numClusters).fill(0);
      for (let i = 0; i < applied.clusterAssignments.length; i++) {
        const cid = applied.clusterAssignments[i];
        if (cid < clusterCounts.length) clusterCounts[cid]++;
      }
      const channelDetails = activeModel.channels.map((ch) => {
        const chIdx = c.resolveChannelIndex(sample.data, ch);
        const chMeta = chIdx >= 0 ? sample.data.channels[chIdx] : undefined;
        const preCol = chIdx >= 0 ? sample.data.columns[chIdx] : new Float32Array();
        const postCol = chIdx >= 0 ? applied.dataset.columns[chIdx] : new Float32Array();
        const tx = activeModel.transforms[ch];
        // Compute exact 1D Wasserstein shift on subsampled transformed values for instant preview
        const maxN = 10_000;
        const step = Math.max(1, Math.floor(preCol.length / maxN));
        const len = Math.ceil(preCol.length / step);
        const preTx = new Float32Array(len);
        const postTx = new Float32Array(len);
        for (let k = 0, i = 0; i < preCol.length; i += step, k++) {
          preTx[k] = tx ? c.forwardTransformValue(preCol[i], tx) : preCol[i];
          postTx[k] = tx ? c.forwardTransformValue(postCol[i], tx) : postCol[i];
        }
        const sampleW1 = len > 0 ? c.computeWasserstein1D(preTx, postTx) : NaN;
        const shift = applied.channelShifts[ch];
        return {
          channel: ch,
          stain: chMeta?.stain && chMeta.stain !== ch ? chMeta.stain : ch,
          meanDelta: shift?.meanDelta ?? 0,
          sampleW1,
          anchorEmdReduction: shift?.emdReduction,
          preMedian: quickMedian(preCol),
          postMedian: quickMedian(postCol),
        };
      });
      setAlignmentPreview({
        sampleIdx: effectivePreviewSampleIdx,
        sampleName: sample.name,
        batchId: effectivePreviewBatchId,
        applied,
        clusterCounts,
        channelDetails,
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setCytoError(msg);
      s.notify('Alignment preview failed: ' + msg, 'error');
    }
  };

  const applyPreviewToSample = () => {
    if (!alignmentPreview || !activeModel) return;
    const { sampleIdx, applied, sampleName, batchId } = alignmentPreview;
    if (!study.samples[sampleIdx]) return;
    const existingModels = study.workspace.batchNormModels ?? [];
    const matchedEntry = existingModels.find((m) => m.model === activeModel);
    const modelId = matchedEntry?.id ?? `cytonorm_${Date.now().toString(36)}`;
    const trimmedName = modelName.trim() || `CytoNorm (${activeModel.batches.length} batches)`;
    const nextModels = matchedEntry
      ? existingModels
      : [
          ...existingModels.filter((m) => m.name !== trimmedName),
          { id: modelId, name: trimmedName, model: activeModel },
        ];
    const nextSamples = study.samples.map((item, idx) =>
      idx === sampleIdx
        ? { ...item, data: applied.dataset, cytoNorm: { modelId, batchId } }
        : item,
    );
    s.setStudy({
      ...study,
      samples: nextSamples,
      workspace: {
        ...study.workspace,
        batchNormModels: nextModels,
        updatedAt: new Date().toISOString(),
      },
    });
    s.notify(`Applied CytoNorm (${batchId}) alignment to ${sampleName}`);
  };

  // Existing SigCurve + Export handlers (kept 100% intact)
  const sendToSigCurve = async () => {
    if (sigcurveBusy) return;
    setSigcurveBusy(true);
    try {
      const groupTable =
        group.value ??
        (await run('groupStats', study.samples, activeChannel, s.exclude, study.workspace.transforms, {
          compensationMatrices: study.workspace.compensationMatrices,
          unmixingModels: study.workspace.unmixingModels,
        }));
      let pzfxXml: string | undefined;
      try {
        pzfxXml = await run('batchExport', groupTable, 'prism');
      } catch {
        pzfxXml = undefined;
      }
      const sampleStats = study.samples
        .filter((sm) => sm.role === 'sample')
        .map((sm) => {
          const sampleTx = sm.transforms ?? study.workspace.transforms;
          const rootMask = s.exclude ? sm.qc.mask : undefined;
          const evaluation = c.evaluateGateDag(sm.data, sm.gates, {
            transforms: sampleTx,
            rootMask,
            compensationMatrices: study.workspace.compensationMatrices,
            unmixingModels: study.workspace.unmixingModels,
            uncompensatedDataset: sm.raw,
          });
          return {
            sampleId: sm.fileName || sm.name,
            sampleName: sm.name,
            role: sm.role,
            qcPassed: sm.qc.passed,
            stats: c.computePopulationStats(sm.data, sm.gates, {
              transforms: sampleTx,
              rootMask,
              evaluation,
            }),
          };
        });
      const payload = buildSigCurveHandoff({
        handoffId,
        studyTitle: study.workspace.name || (study.fixture === 'local' ? 'FlowCyto Study' : study.fixture),
        metricChannel: activeChannel,
        groupTable,
        pzfxXml,
        sampleMetadata: study.workspace.sampleMetadata,
        sampleStats,
        workspaceId: study.workspace.id,
        qcFilterApplied: s.exclude,
      });
      const res = await sendHandoffToSigCurve(payload);
      syncedHandoffIds.add(handoffId);
      setHasSyncedSigCurve(true);
      const msgByTransport: Record<string, string> = {
        'desktop-ws': 'Synced live to SigCurve Desktop',
        'desktop-launch': 'Launched SigCurve Desktop with workspace tables',
        'web-broadcast': 'Synced live to open SigCurve tab',
        'web-hash': 'Opened workspace tables in SigCurve Web Studio',
      };
      s.notify(msgByTransport[res.transport] ?? 'Sent workspace tables to SigCurve');
    } catch (e) {
      s.notify('Could not send to SigCurve: ' + (e instanceof Error ? e.message : String(e)), 'error');
    } finally {
      setSigcurveBusy(false);
    }
  };
  const wsp = () =>
    c.writeWsp({
      samples: [
        {
          name: s.sample.raw.sampleName,
          gates,
          spillover: study.comp
            ? { channels: study.comp.channels, matrix: study.comp.spillover }
            : s.sample.raw.spillover,
          transforms: study.workspace.transforms,
        },
      ],
    });
  const exportSingleFcs = async () => {
    const res = await run('fcsExport', data, s.sample.raw, gates, activeTransforms, s.sample.qc.mask, {
      gateId: fcsGateId === 'root' ? null : fcsGateId,
      excludeQc: s.exclude,
      rawEvents: fcsRawEvents,
      sampleLabel: s.sample.name,
      compensationMatrices: study.workspace.compensationMatrices,
      unmixingModels: study.workspace.unmixingModels,
      spillover: study.comp ? { channels: study.comp.channels, matrix: study.comp.spillover } : undefined,
    });
    await save(res.fileName, res.bytes, 'application/octet-stream');
    s.notify(
      `Exported ${res.fileName} (${num(res.eventCount)} / ${num(res.parentEventCount)} events${res.compensated ? ', compensated float32' : ', raw'})`,
    );
  };
  const exportBatchFcs = async () => {
    const res = await run('batchFcsExport', study.samples, study.workspace.transforms, {
      gateId: fcsGateId === 'root' ? null : fcsGateId,
      excludeQc: s.exclude,
      rawEvents: fcsRawEvents,
      compensationMatrices: study.workspace.compensationMatrices,
      unmixingModels: study.workspace.unmixingModels,
      spillover: study.comp ? { channels: study.comp.channels, matrix: study.comp.spillover } : undefined,
    });
    await save(res.fileName, res.bytes, 'application/zip');
    const warnSuffix = res.warnings.length ? ` · ${res.warnings.join(' · ')}` : '';
    s.notify(
      `Exported ${res.sampleCount} FCS 3.1 files (${num(res.totalEvents)} total events) -> ${res.fileName}${warnSuffix}`,
      res.warnings.length ? 'warn' : 'info',
    );
  };
  const exports = {
    'Tidy CSV': async () => {
      await save('populations.csv', await run('csv', data, rows, activeChannel, s.sample.name), 'text/csv');
    },
    'GraphPad Prism': async () => {
      await save(
        'populations.pzfx',
        c.exportPrismPzfx([
          { groupName: 'Samples', samples: [{ sampleName: s.sample.name, stats: rows }] },
        ]),
        'application/xml',
      );
    },
    'Python AnnData / FlowKit': async () => {
      await save('flowcyto-python.zip', await run('python', data, s.sample.raw, wsp()), 'application/zip');
    },
    'R flowCore': async () => {
      await save(
        'flowCore.R',
        c.exportRFlowCoreScript(data, {
          fcsFileName: (s.sample.fileName ?? s.sample.raw.sampleName).replace(/[^a-zA-Z0-9_. -]/g, '_'),
        }),
        'text/plain',
      );
    },
    'FlowJo .wsp': async () => {
      await save('workspace.wsp', wsp(), 'application/xml');
    },
    'Gating-ML 2.0': async () => {
      await save('gates.xml', c.writeGatingMl(gates, study.workspace.transforms), 'application/xml');
    },
    '.flowcyto.json': async () => {
      await s.saveWorkspaceFile(true);
    },
  };

  const maxAbundanceCv = activeModel?.clusterAbundanceCv.length
    ? Math.max(...activeModel.clusterAbundanceCv)
    : 0;
  const highCvClusters = activeModel
    ? activeModel.clusterAbundanceCv
        .map((cv, idx) => ({ cluster: idx + 1, cv }))
        .filter((item) => item.cv > 0.5)
    : [];
  const isTwoGroupDesign = design === 'two-group-unpaired' || design === 'two-group-paired';
  const isMultiParametric = design === 'multi-group-anova';
  const showNonParametricStats = nonParametric || design === 'multi-group-kruskal';
  const hasPostHocComparisons = Boolean(cohortSuite.result?.rows.some((r) => r.comparisons.length > 0));

  return (
    <div className="page">
      <PipelineDagBar
        activeSection={studioOpen ? studioTab : null}
        onSelectSection={handleSelectPipelineSection}
        cohortSummary={cohortSummary}
        cytoNormSummary={cytoNormSummary}
      />

      <div className="row spread wrap">
        <div>
          <h1>Stats &amp; Assays</h1>
          <p className="tabSubtitle">
            Population counts, % Parent, and MFI/rSD with 1-click export to GraphPad Prism (.pzfx), FlowJo (.wsp), R/Python scripts, and Notion ELN.
          </p>
        </div>
        <button aria-pressed={batch} className={batch ? 'active' : ''} onClick={() => toggle(!batch)}>
          Batch Group Table
        </button>
        <Channel ds={data} value={activeChannel} onChange={set} axis="Marker" />
      </div>
      {batch ? (
        <section className="card blockPanel">
          <div className="row wrap">
            <h2>Group · {s.exclude ? 'QC retained' : 'All events'}</h2>
            <button
              type="button"
              className="primary"
              data-testid="send-to-sigcurve-batch"
              disabled={!group.value || sigcurveBusy}
              title={
                alreadySynced
                  ? 'Live-update SigCurve tables in-place while preserving plot styles and significance brackets'
                  : 'Send % Parent and MFI tables directly to SigCurve for publication-ready statistics & plots'
              }
              onClick={() => void sendToSigCurve()}
            >
              {alreadySynced ? 'Sync to SigCurve ↻' : 'Send to SigCurve →'}
            </button>
            {(['csv', 'prism'] as const).map((format) => (
              <button
                key={format}
                disabled={!group.value}
                onClick={() =>
                  s.task(async () => {
                    await save(
                      'group.' + (format === 'csv' ? 'csv' : 'pzfx'),
                      await run('batchExport', group.value!, format),
                      format === 'csv' ? 'text/csv' : 'application/xml',
                    );
                  })
                }
              >
                {format === 'csv' ? 'Export group CSV' : 'Export group Prism'}
              </button>
            ))}
          </div>
          <p>
            Populations align by gate ID. Missing gates, markers and undefined statistics are blank in
            exports.
          </p>
          {group.value ? (
            <div className="tableScroll">
              <table data-testid="batch-table">
                <thead>
                  <tr>
                    {group.value.headers.map((h, i) => (
                      <th key={i}>{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {group.value.rows.map((row, i) => (
                    <tr key={i}>
                      {row.map((v, j) => (
                        <td key={j}>{typeof v === 'number' ? num(v, 2) : v}</td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            (group.error ?? 'Computing group…')
          )}
        </section>
      ) : (
        <>
          <div className="row wrap">
            <button
              type="button"
              className="primary"
              data-testid="send-to-sigcurve"
              disabled={!value || sigcurveBusy}
              title={
                alreadySynced
                  ? 'Live-update SigCurve tables in-place while preserving plot styles and significance brackets'
                  : 'Send % Parent and MFI tables directly to SigCurve for publication-ready statistics & plots'
              }
              onClick={() => void sendToSigCurve()}
            >
              {alreadySynced ? 'Sync to SigCurve ↻' : 'Send to SigCurve →'}
            </button>
            {Object.entries(exports).map(([k, fn]) => {
              const scopeTitle: Record<string, string> = {
                'Tidy CSV': 'Export all population stats (% Parent, MFI, rSD) for the active sample with displayed QC filter',
                'GraphPad Prism': 'Export % Parent table (.pzfx) for the active sample · Use Batch Group Table for multi-sample Prism',
                'Python AnnData / FlowKit': 'Download ZIP with compensated/raw .fcs, .wsp, and runnable Python script for active sample',
                'R flowCore': 'Download runnable R flowCore script referencing the active sample FCS',
                'FlowJo .wsp': 'Export FlowJo XML workspace for active sample gates + FCS filename reference',
                'Gating-ML 2.0': 'Export ISAC Gating-ML 2.0 XML gates + transforms',
                '.flowcyto.json': 'Save full FlowCyto workspace (all samples, gates, transforms, layouts)',
              };
              return (
                <button key={k} title={scopeTitle[k]} disabled={!value} onClick={() => s.task(fn)}>
                  {k}
                </button>
              );
            })}
            <button data-testid="export-notion" onClick={() => s.setDialog('notion')}>
              <Icon name="export" size={14} />
              Notion Report
            </button>
          </div>
          <section className="card blockPanel" data-testid="fcs-export-panel" style={{ padding: '10px 14px' }}>
            <div className="row spread wrap" style={{ gap: 10, alignItems: 'center' }}>
              <div className="row wrap" style={{ gap: 8, alignItems: 'center' }}>
                <strong>Export Pre-Gated / Compensated .fcs</strong>
                <label className="smallText row" style={{ gap: 5, alignItems: 'center' }}>
                  <span>Population</span>
                  <select
                    data-testid="fcs-export-gate-select"
                    aria-label="Population to export as FCS"
                    value={fcsTargetGate ? fcsTargetGate.id : 'root'}
                    onChange={(e) => setFcsGateId(e.target.value)}
                  >
                    <option value="root">All Events ({num(s.count())})</option>
                    {gates.map((g) => (
                      <option key={g.id} value={g.id}>
                        {g.name} ({num(s.count(g.id))})
                      </option>
                    ))}
                  </select>
                </label>
                <label className="smallText row" style={{ gap: 5, alignItems: 'center' }}>
                  <span>Values</span>
                  <select
                    data-testid="fcs-export-mode-select"
                    aria-label="FCS data mode"
                    value={fcsRawEvents ? 'raw' : 'compensated'}
                    onChange={(e) => setFcsRawEvents(e.target.value === 'raw')}
                  >
                    <option value="compensated">Compensated / Unmixed (float32)</option>
                    <option value="raw">Raw (+ $SPILLOVER)</option>
                  </select>
                </label>
              </div>
              <div className="row wrap" style={{ gap: 6 }}>
                <button
                  type="button"
                  className="primary"
                  data-testid="export-fcs-single"
                  disabled={!value}
                  title="Download a standard FCS 3.1 file for the selected gate (ready for Python FlowKit/Scanpy or R flowCore)"
                  onClick={() => s.task(exportSingleFcs)}
                >
                  Export .fcs ({num(fcsTargetCount)} events)
                </button>
                {bioSampleCount >= 2 && (
                  <button
                    type="button"
                    data-testid="export-fcs-batch"
                    disabled={!value}
                    title="Download a ZIP containing pre-gated/compensated FCS 3.1 files for all biological samples"
                    onClick={() => s.task(exportBatchFcs)}
                  >
                    Batch .fcs ({bioSampleCount} samples .zip)
                  </button>
                )}
              </div>
            </div>
            <p className="smallText" style={{ marginTop: 6, marginBottom: 0 }}>
              Writes standard <strong>FCS 3.1</strong> ({s.exclude ? 'PeacoQC-filtered' : 'all QC bins'}) with{' '}
              <code>$TOT</code>, <code>FLOWCYTO_GATE</code>, and{' '}
              {fcsRawEvents
                ? 'raw detector values + embedded $SPILLOVER'
                : 'compensated/unmixed float32 values ($SPILLOVER stripped so Python/R never double-compensate)'}
              .
            </p>
          </section>
          <p className="smallText">
            Export scope: <strong>CSV / Prism</strong> export active sample (% Parent &amp; MFI,{' '}
            {s.exclude ? 'QC-filtered' : 'all events'}) · <strong>FlowJo .wsp</strong> exports active sample gates
            + FCS reference · Switch to <strong>Batch Group Table</strong> for multi-sample CSV/Prism tables.
          </p>
          {value ? (
            <>
              <Assays {...value} />
              <section className="card blockPanel">
                <h2>
                  {s.sample.name} · {num(s.count())} events
                </h2>
                <p>
                  Stain index uses the rest of each parent as the negative reference. CSV and Prism use the
                  displayed QC filter. Event and workspace exports retain all events.
                </p>
                <div className="tableScroll">
                  <table data-testid="stats-table">
                    <thead>
                      <tr>
                        {headers.map((name, i) => (
                          <th key={i}>
                            <button
                              className="flat"
                              onClick={() => order({ i, d: sort.i === i ? -sort.d : 1 })}
                            >
                              {name}
                              {i === sort.i ? (sort.d > 0 ? ' ↑' : ' ↓') : ''}
                            </button>
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {table.map((row, i) => (
                        <tr key={i}>
                          {row.map((v, j) => (
                            <td key={j}>{typeof v === 'string' ? v : num(v, j === 1 ? 0 : 2)}</td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>
            </>
          ) : (
            (error ?? 'Computing statistics…')
          )}
        </>
      )}

      {/* Wave 2C Studio: Sample Metadata, Multi-Design Cohort Hypothesis Testing & CytoNorm Alignment */}
      <section ref={studioRef} className="card cohortStudio" data-testid="cohort-studio">
        <div className="cohortStudioHeader">
          <div>
            <h2>Cohort Metadata, Statistical Testing &amp; CytoNorm Batch Alignment</h2>
            <p className="smallText">
              Annotate experimental factors, run BH-FDR multi-design hypothesis tests across gated populations, and align multi-batch panels with CytoNorm quantile splines.
            </p>
          </div>
          <button
            type="button"
            aria-expanded={studioOpen}
            onClick={() => setStudioOpen((open) => !open)}
          >
            <Icon name={studioOpen ? 'down' : 'right'} size={13} />
            {studioOpen ? 'Collapse Studio' : 'Expand Studio'}
          </button>
        </div>

        {studioOpen && (
          <>
            <div className="cohortSubTabs" role="tablist" aria-label="Cohort & batch analysis modules">
              <button
                type="button"
                role="tab"
                data-testid="studio-tab-metadata"
                aria-selected={studioTab === 'metadata'}
                className={`cohortSubTab${studioTab === 'metadata' ? ' active' : ''}`}
                onClick={() => setStudioTab('metadata')}
              >
                Sample Metadata
                <span className={`pipelinePill ${metadataDirty ? 'warn' : 'neutral'}`}>
                  {metadataRows.length} {metadataDirty ? '· Unsaved' : 'samples'}
                </span>
              </button>
              <button
                type="button"
                role="tab"
                data-testid="studio-tab-cohort-stats"
                aria-selected={studioTab === 'cohort-stats'}
                className={`cohortSubTab${studioTab === 'cohort-stats' ? ' active' : ''}`}
                onClick={() => setStudioTab('cohort-stats')}
              >
                Cohort Hypothesis Testing
                <span
                  className={`pipelinePill ${
                    cohortSummary.significantCount > 0 ? 'pass' : 'neutral'
                  }`}
                >
                  {cohortSummary.testedFeatures > 0
                    ? `${cohortSummary.significantCount}/${cohortSummary.testedFeatures} sig`
                    : `${distinctConditions.length} groups`}
                </span>
              </button>
              <button
                type="button"
                role="tab"
                data-testid="studio-tab-cytonorm"
                aria-selected={studioTab === 'cytonorm'}
                className={`cohortSubTab${studioTab === 'cytonorm' ? ' active' : ''}`}
                onClick={() => setStudioTab('cytonorm')}
              >
                CytoNorm Batch Alignment
                <span
                  className={`pipelinePill ${
                    !activeModel ? 'neutral' : maxAbundanceCv > 0.5 ? 'warn' : 'pass'
                  }`}
                >
                  {activeModel
                    ? `${activeModel.batches.length} batches${maxAbundanceCv > 0.5 ? ' · CV!' : ''}`
                    : 'Off'}
                </span>
              </button>
            </div>

            {/* PANEL A: Sample Metadata Table */}
            {studioTab === 'metadata' && (
              <div data-testid="metadata-panel">
                <div className="cohortControlsGrid">
                  <button
                    type="button"
                    data-testid="import-metadata-csv"
                    onClick={() => csvFileRef.current?.click()}
                  >
                    <Icon name="import" size={14} />
                    Import CSV Metadata
                  </button>
                  <input
                    ref={csvFileRef}
                    type="file"
                    accept=".csv,.tsv,.txt"
                    className="sr-only"
                    onChange={(e) => {
                      const file = e.target.files?.[0];
                      if (file) void importMetadataCsv(file);
                      e.target.value = '';
                    }}
                  />
                  <button
                    type="button"
                    className="primary"
                    data-testid="save-metadata-workspace"
                    onClick={saveMetadataToWorkspace}
                  >
                    <Icon name="save" size={14} />
                    Save Metadata to Workspace
                  </button>
                  <button type="button" onClick={() => void exportMetadataCsv()}>
                    <Icon name="export" size={14} />
                    Export Metadata CSV
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      const inferred = study.samples
                        .map((sample, idx) => ({ sample, idx }))
                        .filter(({ sample }) => includeControls || sample.role === 'sample')
                        .map(({ sample, idx }) => inferMetadataFromSample(sample, idx, study.samples));
                      const nextRows = inferred.length ? inferred : buildMetadataRows(study, true);
                      setMetadataRows(nextRows);
                      setMetadataDirty(false);
                      syncMetadataToWorkspace(nextRows);
                      s.notify('Re-inferred sample metadata from sample names');
                    }}
                  >
                    Auto-Detect from Names
                  </button>
                  <label className="smallText">
                    <input
                      type="checkbox"
                      checked={includeControls}
                      onChange={(e) => setIncludeControls(e.target.checked)}
                    />
                    Include controls (FMO / Unstained / Comp)
                  </label>
                </div>

                <div className="tableScroll" style={{ marginTop: 10 }}>
                  <table className="metaTable" data-testid="sample-metadata-table">
                    <thead>
                      <tr>
                        <th>Sample</th>
                        <th>Condition</th>
                        <th>Donor</th>
                        <th>Timepoint</th>
                        <th>Batch</th>
                        <th>Well</th>
                      </tr>
                    </thead>
                    <tbody>
                      {metadataRows.map((row) => (
                        <tr key={row.sampleId}>
                          <td>
                            <div className="metaSampleCell">
                              <span className="metaSampleName">{row.sampleName}</span>
                              <span className="metaSampleSub">{row.sampleId}</span>
                            </div>
                          </td>
                          <td>
                            <input
                              className="metaInput"
                              aria-label={`Condition for ${row.sampleName}`}
                              value={row.condition}
                              placeholder="e.g. Healthy"
                              onChange={(e) => updateMetadataCell(row.sampleId, 'condition', e.target.value)}
                            />
                          </td>
                          <td>
                            <input
                              className="metaInput"
                              aria-label={`Donor for ${row.sampleName}`}
                              value={row.donor ?? ''}
                              placeholder="e.g. Donor 1"
                              onChange={(e) => updateMetadataCell(row.sampleId, 'donor', e.target.value)}
                            />
                          </td>
                          <td>
                            <input
                              className="metaInput"
                              aria-label={`Timepoint for ${row.sampleName}`}
                              value={row.timepoint ?? ''}
                              placeholder="e.g. T0, Day 7"
                              onChange={(e) => updateMetadataCell(row.sampleId, 'timepoint', e.target.value)}
                            />
                          </td>
                          <td>
                            <input
                              className="metaInput"
                              aria-label={`Batch for ${row.sampleName}`}
                              value={row.batch ?? ''}
                              placeholder="e.g. Batch 1"
                              onChange={(e) => updateMetadataCell(row.sampleId, 'batch', e.target.value)}
                            />
                          </td>
                          <td>
                            <input
                              className="metaInput"
                              aria-label={`Well for ${row.sampleName}`}
                              value={row.well ?? ''}
                              placeholder="e.g. A01"
                              onChange={(e) => updateMetadataCell(row.sampleId, 'well', e.target.value)}
                            />
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {/* PANEL B: Multi-Design Cohort Hypothesis Testing */}
            {studioTab === 'cohort-stats' && (
              <div data-testid="cohort-stats-panel" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                <div className="cohortControlsGrid">
                  <label className="cohortField">
                    <span>Experimental Design</span>
                    <select
                      aria-label="Cohort statistical design"
                      data-testid="cohort-design-select"
                      value={design}
                      onChange={(e) => handleDesignChange(e.target.value as c.CohortDesign)}
                    >
                      <option value="two-group-unpaired">Two-Group Unpaired (Welch / Mann-Whitney)</option>
                      <option value="two-group-paired">Donor-Matched Paired (Paired t / Wilcoxon)</option>
                      <option value="multi-group-anova">
                        Multi-Group Parametric (One-Way ANOVA + Tukey / Dunnett)
                      </option>
                      <option value="multi-group-kruskal">
                        Multi-Group Non-Parametric (Kruskal-Wallis + Dunn)
                      </option>
                    </select>
                  </label>

                  <div className="cohortField">
                    <span>Test Family</span>
                    <div className="cohortSegmented" role="group" aria-label="Parametric or non-parametric">
                      <button
                        type="button"
                        data-testid="cohort-parametric-btn"
                        className={!showNonParametricStats ? 'active' : ''}
                        onClick={() => handleParametricToggle(false)}
                      >
                        Parametric
                      </button>
                      <button
                        type="button"
                        data-testid="cohort-nonparametric-btn"
                        className={showNonParametricStats ? 'active' : ''}
                        onClick={() => handleParametricToggle(true)}
                      >
                        Non-Parametric
                      </button>
                    </div>
                  </div>

                  {isMultiParametric && (
                    <label className="cohortField">
                      <span>Post-Hoc Comparison</span>
                      <select
                        aria-label="Post-hoc comparison method"
                        data-testid="cohort-posthoc-select"
                        value={postHoc}
                        onChange={(e) => setPostHoc(e.target.value as 'tukey' | 'dunnett')}
                      >
                        <option value="tukey">Tukey HSD (All Pairs)</option>
                        <option value="dunnett">Dunnett vs Control</option>
                      </select>
                    </label>
                  )}

                  {(isTwoGroupDesign || (isMultiParametric && postHoc === 'dunnett')) &&
                    distinctConditions.length > 0 && (
                      <label className="cohortField">
                        <span>{isTwoGroupDesign ? 'Baseline (Control)' : 'Control Group'}</span>
                        <select
                          aria-label="Baseline condition"
                          value={effectiveBaseline}
                          onChange={(e) => setBaselineCondition(e.target.value)}
                        >
                          {distinctConditions.map((cond) => (
                            <option key={cond} value={cond}>
                              {cond}
                            </option>
                          ))}
                        </select>
                      </label>
                    )}

                  {isTwoGroupDesign && distinctConditions.length >= 2 && (
                    <label className="cohortField">
                      <span>Treatment Group</span>
                      <select
                        aria-label="Treatment condition"
                        value={effectiveTreatment}
                        onChange={(e) => setTreatmentCondition(e.target.value)}
                      >
                        {distinctConditions
                          .filter((cond) => cond !== effectiveBaseline)
                          .map((cond) => (
                            <option key={cond} value={cond}>
                              {cond}
                            </option>
                          ))}
                      </select>
                    </label>
                  )}

                  <label className="cohortField">
                    <span>Feature Metric</span>
                    <select
                      aria-label="Cohort feature metric"
                      value={cohortMetric}
                      onChange={(e) => setCohortMetric(e.target.value as CohortMetric)}
                    >
                      <option value="pctParent">% Parent</option>
                      <option value="pctTotal">% Total</option>
                      <option value="mfi">MFI ({activeChannel})</option>
                      <option value="median">Median ({activeChannel})</option>
                    </select>
                  </label>

                  <label className="cohortField">
                    <span>FDR α</span>
                    <select
                      aria-label="FDR significance threshold"
                      value={String(alpha)}
                      onChange={(e) => setAlpha(Number(e.target.value))}
                    >
                      <option value="0.05">0.05</option>
                      <option value="0.01">0.01</option>
                      <option value="0.1">0.10</option>
                    </select>
                  </label>

                  <button
                    type="button"
                    data-testid="export-cohort-csv"
                    disabled={!cohortSuite.result}
                    onClick={() => void exportCohortStatsCsv()}
                  >
                    <Icon name="export" size={14} />
                    Export Cohort CSV
                  </button>
                </div>

                {cohortSuite.error ? (
                  <div className="pipelineAlert warn" role="status">
                    <div className="pipelineAlertBody">
                      <strong>Cohort test requires valid group metadata</strong>
                      <span>{cohortSuite.error}</span>
                    </div>
                  </div>
                ) : cohortSuite.result ? (
                  <>
                    <div className="row spread wrap">
                      <div className="row wrap">
                        <span className="pipelinePill neutral">Test: {cohortSuite.result.test}</span>
                        <span className="pipelinePill neutral">
                          Effect size: {effectSizeLabel(cohortSuite.result.effectSizeName)}
                        </span>
                        {cohortSuite.result.postHocMethod && (
                          <span className="pipelinePill neutral">
                            Post-hoc: {cohortSuite.result.postHocMethod}
                          </span>
                        )}
                        <span
                          className={`pipelinePill ${
                            cohortSummary.significantCount > 0 ? 'pass' : 'neutral'
                          }`}
                        >
                          {cohortSummary.significantCount} / {cohortSuite.result.testedFeatures} significant (BH FDR q &lt;{' '}
                          {alpha})
                        </span>
                      </div>
                      {hasPostHocComparisons && (
                        <button
                          type="button"
                          onClick={() => {
                            const allExpanded = cohortSuite.result!.rows.every(
                              (r) => r.comparisons.length === 0 || expandedFeatures[r.feature],
                            );
                            if (allExpanded) setExpandedFeatures({});
                            else {
                              const next: Record<string, boolean> = {};
                              for (const r of cohortSuite.result!.rows) {
                                if (r.comparisons.length > 0) next[r.feature] = true;
                              }
                              setExpandedFeatures(next);
                            }
                          }}
                        >
                          {cohortSuite.result.rows.every(
                            (r) => r.comparisons.length === 0 || expandedFeatures[r.feature],
                          )
                            ? 'Collapse All Post-Hoc'
                            : 'Expand All Post-Hoc'}
                        </button>
                      )}
                    </div>

                    {cohortSuite.result.warnings.length > 0 && (
                      <div className="pipelineAlert warn" role="status">
                        <div className="pipelineAlertBody">
                          <strong>Statistical notes</strong>
                          {cohortSuite.result.warnings.map((w, idx) => (
                            <span key={idx}>• {w}</span>
                          ))}
                        </div>
                      </div>
                    )}

                    <div className="tableScroll">
                      <table className="cohortTable" data-testid="cohort-stats-table">
                        <thead>
                          <tr>
                            <th>Population</th>
                            <th>{design === 'two-group-paired' ? 'Pairs' : 'n'}</th>
                            {cohortSuite.result.conditions.map((cond) => (
                              <th key={cond}>
                                {cond} ({showNonParametricStats ? 'Median' : 'Mean ± SD'})
                              </th>
                            ))}
                            {isTwoGroupDesign && (
                              <th>
                                Δ ({cohortMetric === 'pctParent' || cohortMetric === 'pctTotal' ? '%' : 'Δ'})
                              </th>
                            )}
                            <th>{effectSizeLabel(cohortSuite.result.effectSizeName)}</th>
                            <th>{cohortSuite.result.statisticName}</th>
                            <th>Exact p</th>
                            <th>BH FDR q</th>
                            <th>Sig</th>
                          </tr>
                        </thead>
                        <tbody>
                          {cohortSuite.result.rows.map((row) => {
                            const badge = sigBadge(row.qValue, alpha);
                            const canExpand = row.comparisons.length > 0;
                            const isExpanded = Boolean(expandedFeatures[row.feature]);
                            const totalColSpan =
                              cohortSuite.result!.conditions.length + (isTwoGroupDesign ? 7 : 6);
                            return [
                              <tr key={row.feature}>
                                <td>
                                  <span className="cohortFeatureCell">
                                    {canExpand && (
                                      <button
                                        type="button"
                                        className="cohortExpandBtn"
                                        aria-expanded={isExpanded}
                                        aria-label={`Toggle pairwise comparisons for ${row.feature}`}
                                        onClick={() =>
                                          setExpandedFeatures((prev) => ({
                                            ...prev,
                                            [row.feature]: !prev[row.feature],
                                          }))
                                        }
                                      >
                                        {isExpanded ? '▾' : '▸'} {row.comparisons.length}
                                      </button>
                                    )}
                                    <span>{row.feature}</span>
                                  </span>
                                </td>
                                <td className="monoCell">{row.n}</td>
                                {cohortSuite.result!.conditions.map((cond) => {
                                  const gs = row.groupSummaries.find((g) => g.group === cond);
                                  if (!gs || gs.n === 0) return <td key={cond}>—</td>;
                                  if (showNonParametricStats) {
                                    return (
                                      <td key={cond} className="monoCell">
                                        {gs.median !== null ? num(gs.median, 2) : '—'}
                                      </td>
                                    );
                                  }
                                  return (
                                    <td key={cond} className="monoCell">
                                      {gs.mean !== null ? num(gs.mean, 2) : '—'}
                                      {gs.sd !== null ? ` ± ${num(gs.sd, 2)}` : ''}
                                    </td>
                                  );
                                })}
                                {isTwoGroupDesign && (
                                  <td
                                    className={`monoCell ${
                                      row.delta !== null
                                        ? row.delta > 0
                                          ? 'cohortDeltaPos'
                                          : row.delta < 0
                                            ? 'cohortDeltaNeg'
                                            : ''
                                        : ''
                                    }`}
                                  >
                                    {row.delta !== null
                                      ? `${row.delta > 0 ? '+' : ''}${num(row.delta, 2)}${
                                          cohortMetric === 'pctParent' || cohortMetric === 'pctTotal' ? '%' : ''
                                        }`
                                      : '—'}
                                  </td>
                                )}
                                <td className="monoCell">
                                  {row.effectSize !== null ? num(row.effectSize, 2) : '—'}
                                </td>
                                <td className="monoCell">
                                  {row.statistic !== null ? num(row.statistic, 2) : '—'}
                                </td>
                                <td className="monoCell">{formatPValue(row.pValue)}</td>
                                <td className="monoCell">{formatPValue(row.qValue)}</td>
                                <td>
                                  <span className={`pipelinePill ${badge.tone}`}>{badge.label}</span>
                                </td>
                              </tr>,
                              canExpand && isExpanded ? (
                                <tr key={`${row.feature}__posthoc`} className="cohortPostHocRow">
                                  <td colSpan={totalColSpan}>
                                    <div className="cohortPostHocWrap">
                                      <span className="cohortPostHocTitle">
                                        Pairwise Post-Hoc ({cohortSuite.result!.postHocMethod}) · {row.feature}
                                      </span>
                                      <table className="cohortPostHocTable">
                                        <thead>
                                          <tr>
                                            <th>Comparison</th>
                                            {cohortSuite.result!.postHocMethod !== 'dunn-bh' && <th>Mean Diff</th>}
                                            <th>Statistic</th>
                                            <th>Adj. p-value</th>
                                            <th>Sig</th>
                                          </tr>
                                        </thead>
                                        <tbody>
                                          {row.comparisons.map((cmp) => {
                                            const cmpBadge = sigBadge(cmp.adjustedPValue, alpha);
                                            return (
                                              <tr key={`${cmp.groupA}__${cmp.groupB}`}>
                                                <td>
                                                  {cmp.groupA} vs {cmp.groupB}
                                                </td>
                                                {cohortSuite.result!.postHocMethod !== 'dunn-bh' && (
                                                  <td className="monoCell">
                                                    {cmp.meanDiff !== null
                                                      ? `${cmp.meanDiff > 0 ? '+' : ''}${num(cmp.meanDiff, 2)}`
                                                      : '—'}
                                                  </td>
                                                )}
                                                <td className="monoCell">{num(cmp.stat, 2)}</td>
                                                <td className="monoCell">{formatPValue(cmp.adjustedPValue)}</td>
                                                <td>
                                                  <span className={`pipelinePill ${cmpBadge.tone}`}>
                                                    {cmpBadge.label}
                                                  </span>
                                                </td>
                                              </tr>
                                            );
                                          })}
                                        </tbody>
                                      </table>
                                    </div>
                                  </td>
                                </tr>
                              ) : null,
                            ];
                          })}
                        </tbody>
                      </table>
                    </div>
                  </>
                ) : null}
              </div>
            )}

            {/* PANEL C: CytoNorm Multi-Batch Alignment */}
            {studioTab === 'cytonorm' && (
              <div data-testid="cytonorm-panel" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                <div className="cytoNormGrid">
                  {/* Left: Anchor controls per batch */}
                  <div className="cytoNormBox">
                    <div className="row spread wrap">
                      <h3>1. Batch Anchor / Bridge Controls</h3>
                      <div className="row wrap">
                        <button
                          type="button"
                          onClick={() =>
                            setBatchAnchors(deriveBatchAnchors(study, metadataRows, sampleIndexById))
                          }
                        >
                          Sync from Metadata
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            setBatchAnchors((prev) => [
                              ...prev,
                              {
                                id: `anchor_${Date.now().toString(36)}`,
                                batchId: `Batch ${prev.length + 1}`,
                                sampleIdx: Math.min(prev.length, Math.max(0, study.samples.length - 1)),
                              },
                            ])
                          }
                        >
                          <Icon name="plus" size={13} />
                          Add Batch
                        </button>
                      </div>
                    </div>
                    <p className="smallText" style={{ margin: 0 }}>
                      Assign one replicate bridge/anchor control sample acquired in each batch. Study samples are warped using their batch spline only, preserving true biological shifts.
                    </p>
                    {batchAnchors.map((entry) => (
                      <div className="cytoNormAnchorRow" key={entry.id}>
                        <input
                          className="metaInput"
                          aria-label="Batch ID"
                          value={entry.batchId}
                          placeholder="Batch ID"
                          onChange={(e) =>
                            setBatchAnchors((prev) =>
                              prev.map((x) => (x.id === entry.id ? { ...x, batchId: e.target.value } : x)),
                            )
                          }
                        />
                        <select
                          aria-label={`Anchor sample for ${entry.batchId}`}
                          value={String(entry.sampleIdx)}
                          onChange={(e) =>
                            setBatchAnchors((prev) =>
                              prev.map((x) =>
                                x.id === entry.id ? { ...x, sampleIdx: Number(e.target.value) } : x,
                              ),
                            )
                          }
                        >
                          {study.samples.map((sample, idx) => (
                            <option key={idx} value={String(idx)}>
                              {sample.name} ({sample.role})
                            </option>
                          ))}
                        </select>
                        <button
                          type="button"
                          aria-label={`Remove ${entry.batchId}`}
                          disabled={batchAnchors.length <= 2}
                          onClick={() => setBatchAnchors((prev) => prev.filter((x) => x.id !== entry.id))}
                        >
                          <Icon name="trash" size={13} />
                        </button>
                      </div>
                    ))}
                    {study.samples.length < 2 && (
                      <span className="smallText">
                        Load at least 2 FCS files from separate batches to fit a CytoNorm batch alignment model.
                      </span>
                    )}
                  </div>

                  {/* Right: Channels & clustering parameters */}
                  <div className="cytoNormBox">
                    <div className="row spread wrap">
                      <h3>2. Channels &amp; Clustering</h3>
                      <div className="row wrap">
                        <button
                          type="button"
                          onClick={() =>
                            setSelectedNormChannels(availableNormChannels.map((ch) => ch.name))
                          }
                        >
                          All ({availableNormChannels.length})
                        </button>
                        <button type="button" onClick={() => setSelectedNormChannels([])}>
                          Clear
                        </button>
                      </div>
                    </div>
                    <div className="cytoNormChannelGrid">
                      {availableNormChannels.map((ch) => {
                        const selected = selectedNormChannels.includes(ch.name);
                        return (
                          <button
                            type="button"
                            key={ch.name}
                            aria-pressed={selected}
                            className={`cytoNormChannelChip${selected ? ' selected' : ''}`}
                            onClick={() => toggleNormChannel(ch.name)}
                          >
                            {ch.stain && ch.stain !== ch.name ? `${ch.stain} · ${ch.name}` : ch.name}
                          </button>
                        );
                      })}
                    </div>
                    <div className="row wrap" style={{ alignItems: 'flex-end' }}>
                      <label className="cohortField">
                        <span>Clusters (k)</span>
                        <input
                          type="number"
                          min={1}
                          max={50}
                          value={numClusters}
                          data-testid="cytonorm-clusters-input"
                          style={{ width: 78 }}
                          onChange={(e) => setNumClusters(Math.max(1, Number(e.target.value) || 1))}
                        />
                      </label>
                      <label className="cohortField">
                        <span>Seed</span>
                        <input
                          type="number"
                          value={cytoSeed}
                          style={{ width: 78 }}
                          onChange={(e) => setCytoSeed(Number(e.target.value) || 42)}
                        />
                      </label>
                      <label className="smallText">
                        <input
                          type="checkbox"
                          checked={includeScatterNorm}
                          onChange={(e) => setIncludeScatterNorm(e.target.checked)}
                        />
                        Include scatter
                      </label>
                      <button
                        type="button"
                        className="primary"
                        data-testid="fit-cytonorm"
                        disabled={batchAnchors.length < 2 || selectedNormChannels.length === 0 || study.samples.length < 2}
                        onClick={fitCytoNorm}
                      >
                        Fit CytoNorm Model
                      </button>
                    </div>
                    <span className="smallText">
                      Default <strong>5 clusters</strong> — lower cluster counts avoid splitting populations by batch effect instead of cell type.
                    </span>
                  </div>
                </div>

                {cytoError && (
                  <div className="pipelineAlert danger" role="alert">
                    <div className="pipelineAlertBody">
                      <strong>CytoNorm error</strong>
                      <span>{cytoError}</span>
                    </div>
                  </div>
                )}

                {/* Saved Models Strip */}
                {(study.workspace.batchNormModels?.length ?? 0) > 0 && (
                  <div className="cytoNormBox">
                    <h3>Saved Workspace Batch Models ({study.workspace.batchNormModels!.length})</h3>
                    <div className="savedModelList">
                      {study.workspace.batchNormModels!.map((item) => (
                        <div className="savedModelCard" key={item.id}>
                          <strong>{item.name}</strong>
                          <span className="smallText">
                            {item.model.batches.length} batches · k={item.model.numClusters} ·{' '}
                            {item.model.channels.length} ch
                          </span>
                          <button
                            type="button"
                            onClick={() => {
                              setFittedModel(item.model);
                              setModelName(item.name);
                              setPreviewBatchId(item.model.batches[0]?.batchId ?? '');
                              setAlignmentPreview(null);
                            }}
                          >
                            Inspect
                          </button>
                          <button
                            type="button"
                            aria-label={`Delete ${item.name}`}
                            onClick={() => removeSavedCytoNormModel(item.id)}
                          >
                            <Icon name="trash" size={13} />
                          </button>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {/* Active Fitted Model Diagnostics & EMD Table */}
                {activeModel && (
                  <>
                    {/* clusterAbundanceCv Diagnostic Banner */}
                    <div
                      className={`pipelineAlert ${maxAbundanceCv > 0.5 ? 'warn' : 'pass'}`}
                      role={maxAbundanceCv > 0.5 ? 'alert' : 'status'}
                      data-testid="cytonorm-cv-diagnostic"
                    >
                      <div className="pipelineAlertBody">
                        <strong>
                          {maxAbundanceCv > 0.5
                            ? `Cluster abundance CV warning: max CV = ${maxAbundanceCv.toFixed(2)} (> 0.50)`
                            : `Cluster abundance balanced across batches: max CV = ${maxAbundanceCv.toFixed(2)} (≤ 0.50)`}
                        </strong>
                        <span>
                          {maxAbundanceCv > 0.5
                            ? `Cluster${highCvClusters.length === 1 ? '' : 's'} ${highCvClusters
                                .map((cItem) => `C${cItem.cluster} (CV ${cItem.cv.toFixed(2)})`)
                                .join(', ')} vary strongly across anchor replicates, indicating clusters may be splitting by batch effect. Lower numClusters (e.g. to ${Math.max(1, activeModel.numClusters - 2)}) and re-fit.`
                            : 'Bridge control cluster proportions agree across batches — quantile splines are aligned within matched cell populations.'}
                        </span>
                        <div className="cytoNormCvStrip" style={{ marginTop: 4 }}>
                          {activeModel.clusterAbundanceCv.map((cv, idx) => (
                            <span
                              key={idx}
                              className={`pipelinePill ${cv > 0.5 ? 'warn' : 'pass'}`}
                            >
                              C{idx + 1}: CV {cv.toFixed(2)}
                            </span>
                          ))}
                        </div>
                      </div>
                    </div>

                    {/* Save Model Bar */}
                    <div className="cohortControlsGrid">
                      <label className="cohortField" style={{ flex: '1 1 220px' }}>
                        <span>Workspace Model Name</span>
                        <input
                          className="metaInput"
                          value={modelName}
                          onChange={(e) => setModelName(e.target.value)}
                          placeholder="CytoNorm Model Name"
                        />
                      </label>
                      <button
                        type="button"
                        className="primary"
                        data-testid="save-cytonorm-model"
                        onClick={saveCytoNormModel}
                      >
                        <Icon name="save" size={14} />
                        Save Model to Workspace
                      </button>
                    </div>

                    {/* Pre vs Post Wasserstein-1D EMD Reduction Table */}
                    <div className="tableScroll">
                      <table data-testid="cytonorm-emd-table">
                        <thead>
                          <tr>
                            <th>Channel</th>
                            <th>Pre-Norm EMD (W1)</th>
                            <th>Post-Norm EMD (W1)</th>
                            <th>EMD Reduction (%)</th>
                            <th>Per-Batch Anchor Reduction</th>
                          </tr>
                        </thead>
                        <tbody>
                          {activeModel.channels.map((ch) => {
                            const align = activeModel.alignment[ch];
                            const chMeta = data.channels.find((m) => m.name === ch);
                            const redPct =
                              align?.emdReduction !== null && align?.emdReduction !== undefined
                                ? align.emdReduction * 100
                                : null;
                            const fillTone =
                              redPct === null
                                ? ''
                                : redPct < 0
                                  ? ' danger'
                                  : redPct < 20
                                    ? ' warn'
                                    : '';
                            return (
                              <tr key={ch}>
                                <td>
                                  <strong>
                                    {chMeta?.stain && chMeta.stain !== ch ? `${chMeta.stain} · ${ch}` : ch}
                                  </strong>
                                </td>
                                <td className="monoCell">{align ? num(align.emdBefore, 4) : '—'}</td>
                                <td className="monoCell">{align ? num(align.emdAfter, 4) : '—'}</td>
                                <td>
                                  {redPct === null ? (
                                    <span className="smallText">Identical (0%)</span>
                                  ) : (
                                    <div className="emdBarCell">
                                      <div className="emdTrack">
                                        <span
                                          className={`emdFill${fillTone}`}
                                          style={{
                                            width: `${Math.max(4, Math.min(100, Math.abs(redPct)))}%`,
                                          }}
                                        />
                                      </div>
                                      <span className="monoCell">
                                        {redPct >= 0 ? '+' : ''}
                                        {redPct.toFixed(1)}%
                                      </span>
                                    </div>
                                  )}
                                </td>
                                <td className="monoCell">
                                  {align
                                    ? align.byBatch
                                        .map(
                                          (b) =>
                                            `${b.batchId}: ${
                                              b.emdReduction === null
                                                ? '0%'
                                                : `${(b.emdReduction * 100).toFixed(0)}%`
                                            }`,
                                        )
                                        .join(' · ')
                                    : '—'}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>

                    {/* Alignment Preview on Selected Sample */}
                    <div className="cytoNormBox">
                      <div className="row spread wrap">
                        <h3>3. Alignment Preview on Selected Sample</h3>
                        <div className="row wrap">
                          <select
                            aria-label="Sample for CytoNorm preview"
                            value={String(effectivePreviewSampleIdx)}
                            onChange={(e) => {
                              const nextIdx = Number(e.target.value);
                              setPreviewSampleIdx(nextIdx);
                              const sid = sampleStableId(study.samples[nextIdx], nextIdx, study.samples);
                              const metaBatch = metadataRows.find((r) => r.sampleId === sid)?.batch?.trim();
                              if (metaBatch && activeModel.batches.some((b) => b.batchId === metaBatch)) {
                                setPreviewBatchId(metaBatch);
                              }
                            }}
                          >
                            {study.samples.map((sample, idx) => (
                              <option key={idx} value={String(idx)}>
                                {sample.name}
                              </option>
                            ))}
                          </select>
                          <select
                            aria-label="Batch model for preview"
                            value={effectivePreviewBatchId}
                            onChange={(e) => setPreviewBatchId(e.target.value)}
                          >
                            {activeModel.batches.map((b) => (
                              <option key={b.batchId} value={b.batchId}>
                                {b.batchId} ({num(b.anchorEvents)} anchor ev)
                              </option>
                            ))}
                          </select>
                          <button
                            type="button"
                            data-testid="preview-cytonorm"
                            onClick={runAlignmentPreview}
                          >
                            Preview Alignment
                          </button>
                          {alignmentPreview && (
                            <button
                              type="button"
                              className="primary"
                              onClick={applyPreviewToSample}
                            >
                              Apply to Sample
                            </button>
                          )}
                        </div>
                      </div>

                      {alignmentPreview && (
                        <>
                          <div>
                            <div className="row spread wrap" style={{ marginBottom: 4 }}>
                              <span className="smallText">
                                Assigned cluster distribution for <strong>{alignmentPreview.sampleName}</strong> ({alignmentPreview.batchId})
                              </span>
                              <span className="smallText">
                                {alignmentPreview.clusterCounts
                                  .map((cnt, i) => {
                                    const total = alignmentPreview.applied.dataset.eventCount || 1;
                                    return `C${i + 1}: ${((cnt / total) * 100).toFixed(1)}%`;
                                  })
                                  .join(' · ')}
                              </span>
                            </div>
                            <div className="clusterDistBar" role="img" aria-label="Cluster assignment distribution">
                              {alignmentPreview.clusterCounts.map((cnt, i) => {
                                const total = alignmentPreview.applied.dataset.eventCount || 1;
                                const pctW = (cnt / total) * 100;
                                return (
                                  <span
                                    key={i}
                                    className="clusterDistSeg"
                                    style={{
                                      width: `${pctW}%`,
                                      background: `hsl(${(205 + i * 57) % 360} 62% 52%)`,
                                    }}
                                    title={`C${i + 1}: ${num(cnt)} events (${pctW.toFixed(1)}%)`}
                                  />
                                );
                              })}
                            </div>
                          </div>

                          <div className="tableScroll">
                            <table data-testid="cytonorm-preview-table">
                              <thead>
                                <tr>
                                  <th>Channel</th>
                                  <th>Mean Shift (tx units)</th>
                                  <th>Sample W1 Shift</th>
                                  <th>Raw Median (Pre → Post)</th>
                                  <th>Batch Anchor EMD Red.</th>
                                </tr>
                              </thead>
                              <tbody>
                                {alignmentPreview.channelDetails.map((d) => (
                                  <tr key={d.channel}>
                                    <td>
                                      <strong>
                                        {d.stain !== d.channel ? `${d.stain} · ${d.channel}` : d.channel}
                                      </strong>
                                    </td>
                                    <td className="monoCell">
                                      {d.meanDelta >= 0 ? '+' : ''}
                                      {num(d.meanDelta, 4)}
                                    </td>
                                    <td className="monoCell">{num(d.sampleW1, 4)}</td>
                                    <td className="monoCell">
                                      {num(d.preMedian, 1)} → {num(d.postMedian, 1)}
                                    </td>
                                    <td className="monoCell">
                                      {d.anchorEmdReduction !== undefined
                                        ? `${(d.anchorEmdReduction * 100).toFixed(1)}%`
                                        : '—'}
                                    </td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        </>
                      )}
                    </div>
                  </>
                )}
              </div>
            )}
          </>
        )}
      </section>
    </div>
  );
}
