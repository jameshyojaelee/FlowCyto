import { useStudio } from '../store/workspaceStore';
import { Icon } from './UI';
import './pipeline-stats.css';

export type PipelineSection = 'metadata' | 'cohort-stats' | 'cytonorm' | 'populations';

export interface PipelineCohortSummary {
  testedFeatures: number;
  significantCount: number;
  conditionCount: number;
  metadataCount: number;
}

export interface PipelineCytoNormSummary {
  batchCount: number;
  channelCount: number;
  maxCv: number;
  savedCount: number;
}

export interface PipelineDagBarProps {
  activeSection?: PipelineSection | null;
  onSelectSection?: (section: PipelineSection) => void;
  cohortSummary?: PipelineCohortSummary;
  cytoNormSummary?: PipelineCytoNormSummary;
}

type NodeTone = 'pass' | 'warn' | 'neutral';

interface DagNodeSpec {
  id: string;
  step: string;
  meta: string;
  pill: string;
  tone: NodeTone;
  title: string;
  isCurrent: boolean;
  onClick: () => void;
}

function formatCompactCount(n: number): string {
  if (!Number.isFinite(n)) return '0';
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(1).replace(/\.0$/, '') + 'M';
  if (n >= 1_000) return (n / 1_000).toFixed(1).replace(/\.0$/, '') + 'k';
  return String(Math.round(n));
}

export function PipelineDagBar({
  activeSection,
  onSelectSection,
  cohortSummary,
  cytoNormSummary,
}: PipelineDagBarProps) {
  const s = useStudio();
  const { study, gates, tab } = s;

  const sampleCount = study.samples.length;
  const totalEvents = study.samples.reduce((sum, item) => sum + item.data.eventCount, 0);
  const bioSampleCount = study.samples.filter((item) => item.role === 'sample').length || sampleCount;

  // Stage 2: PeacoQC across loaded samples
  const avgGoodPct = sampleCount
    ? (study.samples.reduce((sum, item) => sum + item.qc.goodEventFraction, 0) / sampleCount) * 100
    : 100;
  const allQcPassed = sampleCount > 0 && study.samples.every((item) => item.qc.passed);
  const qcTone: NodeTone = !sampleCount ? 'neutral' : allQcPassed ? 'pass' : 'warn';

  // Stage 3: Comp / Spectral Unmix status
  let compMeta = 'Raw · None';
  let compPill = 'RAW';
  let compTone: NodeTone = 'neutral';
  if (study.model) {
    compMeta = `${study.model.method.toUpperCase()} · ${study.model.endmembers.length} em`;
    const illCond = study.model.conditionNumber > 100;
    compPill = illCond ? 'COND' : 'UNMIX';
    compTone = illCond ? 'warn' : 'pass';
  } else if (study.comp) {
    compMeta = `Matrix · ${study.comp.channels.length} ch`;
    const illCond = study.comp.conditionNumber > 100;
    compPill = illCond ? 'COND' : 'COMP';
    compTone = illCond ? 'warn' : 'pass';
  } else if (s.disabledComp) {
    compMeta = 'Bypassed (raw)';
    compPill = 'OFF';
    compTone = 'warn';
  }

  // Stage 4: CytoNorm multi-batch alignment
  const savedBatchModels = study.workspace.batchNormModels ?? [];
  const latestSavedModel = savedBatchModels.at(-1)?.model;
  const metaBatches = new Set(
    (study.workspace.sampleMetadata ?? [])
      .map((m) => m.batch?.trim())
      .filter((b): b is string => Boolean(b)),
  ).size;

  const activeNormBatchCount = cytoNormSummary?.batchCount ?? latestSavedModel?.batches.length ?? 0;
  const activeNormChannelCount = cytoNormSummary?.channelCount ?? latestSavedModel?.channels.length ?? 0;
  const activeNormMaxCv =
    cytoNormSummary?.maxCv ??
    (latestSavedModel?.clusterAbundanceCv.length
      ? Math.max(...latestSavedModel.clusterAbundanceCv)
      : 0);
  const hasNormModel = activeNormBatchCount >= 2;
  const normCvHigh = hasNormModel && activeNormMaxCv > 0.5;
  const normTone: NodeTone = !hasNormModel ? 'neutral' : normCvHigh ? 'warn' : 'pass';
  const normPill = !hasNormModel
    ? 'OFF'
    : normCvHigh
      ? 'CV WARN'
      : savedBatchModels.length > 0
        ? 'SAVED'
        : 'FITTED';
  const normMeta = hasNormModel
    ? `${activeNormBatchCount} batches · ${activeNormChannelCount} ch`
    : metaBatches >= 2
      ? `${metaBatches} batches · Off`
      : 'Off';

  // Stage 5: Gating DAG
  const gateCount = gates.length;
  const gateTone: NodeTone = gateCount > 0 ? 'pass' : 'neutral';

  // Stage 6: High-Dim (FlowSOM codebooks & derived clusters)
  const codebookCount = study.workspace.flowSomCodebooks?.length ?? 0;
  const derivedClusterCount = study.samples.reduce((sum, item) => sum + (item.derived?.length ?? 0), 0);
  const highDimTone: NodeTone = codebookCount > 0 || derivedClusterCount > 0 ? 'pass' : 'neutral';
  const highDimPill = codebookCount > 0 ? 'FROZEN' : derivedClusterCount > 0 ? 'ACTIVE' : 'IDLE';
  const highDimMeta =
    codebookCount > 0
      ? `${codebookCount} codebook${codebookCount === 1 ? '' : 's'}`
      : derivedClusterCount > 0
        ? `0 codebooks · ${derivedClusterCount} cls`
        : '0 codebooks';

  // Stage 7: Cohort Stats
  const wsMeta = study.workspace.sampleMetadata ?? [];
  const conditionCount =
    cohortSummary?.conditionCount ??
    new Set(wsMeta.map((r) => r.condition.trim()).filter(Boolean)).size;
  const testedFeatures = cohortSummary?.testedFeatures ?? 0;
  const significantCount = cohortSummary?.significantCount ?? 0;
  const cohortTone: NodeTone =
    testedFeatures > 0
      ? significantCount > 0
        ? 'pass'
        : 'neutral'
      : conditionCount >= 2
        ? 'pass'
        : 'neutral';
  const cohortPill =
    testedFeatures > 0
      ? significantCount > 0
        ? `${significantCount} SIG`
        : 'TESTED'
      : conditionCount >= 2
        ? 'READY'
        : 'SETUP';
  const cohortMeta =
    testedFeatures > 0
      ? `${significantCount}/${testedFeatures} FDR sig`
      : conditionCount >= 2
        ? `${conditionCount} groups · ${bioSampleCount} bio`
        : `${bioSampleCount} sample${bioSampleCount === 1 ? '' : 's'}`;

  const jumpToStatsSection = (section: PipelineSection) => {
    if (tab !== 'stats') s.setTab('stats');
    onSelectSection?.(section);
  };

  const nodes: DagNodeSpec[] = [
    {
      id: 'files',
      step: '1. Files',
      meta: `${sampleCount} ${sampleCount === 1 ? 'sample' : 'samples'} · ${formatCompactCount(totalEvents)} ev`,
      pill: sampleCount > 0 ? 'OK' : 'EMPTY',
      tone: sampleCount > 0 ? 'pass' : 'neutral',
      title: 'Jump to Canvas workspace and sample files',
      isCurrent: tab === 'canvas',
      onClick: () => s.setTab('canvas'),
    },
    {
      id: 'peacoqc',
      step: '2. PeacoQC',
      meta: `${avgGoodPct.toFixed(1)}% clean${s.exclude ? ' · Active' : ''}`,
      pill: allQcPassed ? 'PASS' : 'CHECK',
      tone: qcTone,
      title: 'Inspect PeacoQC time-series quality trace on Canvas',
      isCurrent: false,
      onClick: () => s.setTab('canvas'),
    },
    {
      id: 'comp',
      step: '3. Comp / Unmix',
      meta: compMeta,
      pill: compPill,
      tone: compTone,
      title: 'Open Compensation & Spectral Unmixing editor',
      isCurrent: tab === 'compensation',
      onClick: () => s.setTab('compensation'),
    },
    {
      id: 'cytonorm',
      step: '4. CytoNorm',
      meta: normMeta,
      pill: normPill,
      tone: normTone,
      title: 'Open CytoNorm multi-batch alignment panel',
      isCurrent: tab === 'stats' && activeSection === 'cytonorm',
      onClick: () => jumpToStatsSection('cytonorm'),
    },
    {
      id: 'gating',
      step: '5. Gating DAG',
      meta: `${gateCount} ${gateCount === 1 ? 'gate' : 'gates'}`,
      pill: gateCount > 0 ? 'READY' : 'NONE',
      tone: gateTone,
      title: 'Inspect gating hierarchy on Canvas',
      isCurrent: false,
      onClick: () => s.setTab('canvas'),
    },
    {
      id: 'highdim',
      step: '6. High-Dim',
      meta: highDimMeta,
      pill: highDimPill,
      tone: highDimTone,
      title: 'Open High-Dim Explorer (UMAP / FlowSOM / Leiden)',
      isCurrent: tab === 'highdim',
      onClick: () => s.setTab('highdim'),
    },
    {
      id: 'cohort-stats',
      step: '7. Cohort Stats',
      meta: cohortMeta,
      pill: cohortPill,
      tone: cohortTone,
      title: 'Open Cohort Hypothesis Testing & Sample Metadata',
      isCurrent: tab === 'stats' && (activeSection === 'cohort-stats' || activeSection === 'metadata'),
      onClick: () => jumpToStatsSection('cohort-stats'),
    },
  ];

  return (
    <nav className="pipelineDag card" aria-label="Reproducible analysis pipeline" data-testid="pipeline-dag-bar">
      <div className="pipelineDagHeader">
        <div className="pipelineDagTitle">
          <Icon name="tree" size={13} />
          <span>Reproducible Pipeline DAG</span>
          <span className="pipelinePill neutral">{study.workspace.name || study.fixture}</span>
        </div>
        <span className="pipelineDagHint">Click any stage to jump directly to its workspace panel</span>
      </div>
      <div className="pipelineDagTrack">
        {nodes.map((node, idx) => (
          <div className="pipelineDagItem" key={node.id}>
            <button
              type="button"
              data-testid={`pipeline-node-${node.id}`}
              className={`pipelineDagNode tone-${node.tone}${node.isCurrent ? ' isCurrent' : ''}`}
              title={node.title}
              onClick={node.onClick}
            >
              <span className="pipelineDagNodeTop">
                <span className="pipelineDagStep">{node.step}</span>
                <span className={`pipelinePill ${node.tone}`}>{node.pill}</span>
              </span>
              <span className="pipelineDagMeta">{node.meta}</span>
            </button>
            {idx < nodes.length - 1 && (
              <span className="pipelineDagArrow" aria-hidden="true">
                <Icon name="right" size={13} />
              </span>
            )}
          </div>
        ))}
      </div>
    </nav>
  );
}
