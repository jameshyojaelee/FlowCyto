import type { CytometryModality } from '@flowcyto/cyto-data';
import type { FlowSomCodebook } from './cohort-dimred.js';
import type { CytoNormModel } from './batch-norm.js';
import type { SampleMetadataRow } from './cohort-stats.js';

export type FcsVersion = 'FCS2.0' | 'FCS3.0' | 'FCS3.1' | 'FCS3.2';
export type FcsDataType = 'F' | 'D' | 'I' | 'A';
export type FcsByteOrder = 'LE' | 'BE';

export interface ChannelMeta {
  /** 1-based parameter index ($Pn) */
  index: number;
  /** Short channel name ($PnN), e.g. FITC-A, FSC-A, Gd156Di */
  name: string;
  /** Stain / marker label ($PnS), e.g. CD3, Live/Dead */
  stain: string;
  /** Display label combining stain and channel name */
  label: string;
  /** Parameter range ($PnR) */
  range: number;
  /** Bit width ($PnB) */
  bits: number;
  /** Per-channel data type ($PnDATATYPE, FCS 3.2 §3.2.21), falling back to global $DATATYPE */
  dataType?: FcsDataType;
  /** Amplification type ($PnE) e.g. "0,0" or "4,0.1" */
  amplification: [number, number];
  /** Amplifier gain ($PnG) */
  gain: number;
  /** Detector voltage ($PnV) */
  voltage?: number;
  /** Suggested display scale ($PnD) */
  display?: string;
  /** Optical filter ($PnF) */
  filter?: string;
  /** Excitation wavelength ($PnL) */
  excitationNm?: number;
  /** Whether this channel is typically linear (scatter, Time, Event_length) */
  isScatterOrTime: boolean;
}

export interface SpilloverMatrixData {
  channels: string[];
  /** Row i = fluorophore i spillover into detector j (diagonal = 1.0) */
  matrix: number[][];
  sourceKeyword?: '$SPILLOVER' | '$SPILL' | 'SPILL' | 'computed' | 'imported';
}

export interface FcsDataset {
  version: FcsVersion;
  keywords: Record<string, string>;
  channels: ChannelMeta[];
  /** Strictly columnar Float32Array buffers, one per channel */
  columns: Float32Array[];
  eventCount: number;
  modality: CytometryModality;
  spillover?: SpilloverMatrixData;
  /** Rectangular spectral unmixing model parsed from FCS spectral metadata or rectangular $SPILLOVER/$UNMIXING */
  spectralModel?: SpectralUnmixingModel;
  byteOrder: FcsByteOrder;
  dataType: FcsDataType;
  delimiter: string;
  timestep?: number;
  sampleName: string;
  /** Additional chained datasets parsed via $NEXTDATA (e.g., Beckman Coulter .lmd) */
  extraDatasets?: FcsDataset[];
}

export type TransformSpec =
  | {
      type: 'linear';
      min?: number;
      max?: number;
      gain?: number;
      boundMin?: number;
      boundMax?: number;
    }
  | {
      type: 'log10';
      minDecade?: number;
      maxDecade?: number;
      floor?: number;
      boundMin?: number;
      boundMax?: number;
    }
  | {
      type: 'arcsinh';
      cofactor: number;
      min?: number;
      max?: number;
      boundMin?: number;
      boundMax?: number;
    }
  | {
      type: 'logicle';
      /** Top of scale (default 262144) */
      T: number;
      /** Linearization width in decades (default 0.5) */
      W: number;
      /** Asymptotic log decades (default 4.5) */
      M: number;
      /** Additional negative decades (default 0) */
      A: number;
      boundMin?: number;
      boundMax?: number;
    }
  | {
      type: 'hyperlog';
      /** Top of scale (default 262144) */
      T: number;
      /** Linearization width in decades (> 0, <= M/2) */
      W: number;
      /** Asymptotic log decades (> 0) */
      M: number;
      /** Additional negative decades (-W <= A <= M - 2W) */
      A: number;
      boundMin?: number;
      boundMax?: number;
    };

export interface AxisTick {
  /** Normalized display position in [0, 1] */
  position: number;
  /** Data-space value */
  value: number;
  /** Human-readable label (e.g. "0", "10^3", "200k") */
  label: string;
  major: boolean;
}

export type GateCoordinateSpace = 'display' | 'raw';

export interface BaseGateNode {
  id: string;
  name: string;
  parentId: string | null;
  color?: string;
  coordinateSpace?: GateCoordinateSpace;
  xTransform?: TransformSpec;
  yTransform?: TransformSpec;
  complement?: boolean;
  halfOpenMax?: boolean;
  compensationRef?: string;
  xCompensationRef?: string;
  yCompensationRef?: string;
  extraDimensions?: Array<{
    channel: string;
    min?: number;
    max?: number;
    transform?: TransformSpec;
    boundMin?: number;
    boundMax?: number;
    compensationRef?: string;
  }>;
  ndEllipsoid?: {
    channels: string[];
    mean: number[];
    covariance: number[][];
    distanceSquare: number;
    transforms?: Array<TransformSpec | undefined>;
    compensationRefs?: Array<string | undefined>;
  };
  metadata?: {
    confidence?: number;
    rationale?: string;
    proposedBy?: 'user' | 'ai' | 'template' | 'wsp' | 'gatingml' | 'xit';
    fmoChecked?: boolean;
  };
}

export interface PolygonGateNode extends BaseGateNode {
  type: 'polygon';
  xChannel: string;
  yChannel: string;
  vertices: Array<[number, number]>;
}

export interface RectangleGateNode extends BaseGateNode {
  type: 'rectangle';
  xChannel: string;
  yChannel: string;
  xMin: number;
  xMax: number;
  yMin: number;
  yMax: number;
}

export interface EllipseGateNode extends BaseGateNode {
  type: 'ellipse';
  xChannel: string;
  yChannel: string;
  cx: number;
  cy: number;
  rx: number;
  ry: number;
  /** Rotation angle in radians */
  angleRad: number;
}

export type QuadrantRegion = 'Q1' | 'Q2' | 'Q3' | 'Q4';

/**
 * Quadrant gate splitting 2D space around (cx, cy):
 * - Q1: x < cx,  y >= cy (top-left, -/+)
 * - Q2: x >= cx, y >= cy (top-right, +/+)
 * - Q3: x >= cx, y < cy  (bottom-right, +/-)
 * - Q4: x < cx,  y < cy  (bottom-left, -/-)
 */
export interface QuadrantGateNode extends BaseGateNode {
  type: 'quadrant';
  xChannel: string;
  yChannel: string;
  cx: number;
  cy: number;
  /** Which quadrant region this node selects (defaults to Q2 if omitted) */
  region: QuadrantRegion;
}

export interface RangeGateNode extends BaseGateNode {
  type: 'range';
  xChannel: string;
  min: number;
  max: number;
}

export interface BooleanGateNode extends BaseGateNode {
  type: 'boolean';
  op: 'AND' | 'OR' | 'NOT';
  refs: string[];
  /** Optional per-reference complement flags matching `refs` (ISAC Gating-ML 2.0 `use-as-complement`). */
  refComplements?: boolean[];
}

export type GateNode =
  | PolygonGateNode
  | RectangleGateNode
  | EllipseGateNode
  | QuadrantGateNode
  | RangeGateNode
  | BooleanGateNode;

export type CompensationQcStatus = 'pass' | 'warn' | 'fail';

export interface CompensationMatrix {
  id: string;
  name: string;
  channels: string[];
  /** Spillover matrix S (row i = fluorophore i spillover into detector j) */
  spillover: number[][];
  /** Precomputed inverse S^{-1} */
  inverse: number[][];
  conditionNumber: number;
  determinant?: number;
  scaledDeterminant?: number;
  qcStatus?: CompensationQcStatus;
  qcWarnings?: string[];
  regularized?: boolean;
  ssm?: number[][];
  /** Optional ISAC Gating-ML `<spectrumMatrix>` fluorochrome-to-detector channel alias map */
  fluorochromeToDetector?: Record<string, string>;
}

export interface SpectralUnmixingModel {
  id: string;
  name: string;
  detectors: string[];
  endmembers: string[];
  /** Non-autofluorescence fluorescent markers (excludes autofluorescence when detected) */
  fluorophores?: string[];
  /** Signature matrix M (rows = detectors, cols = endmembers) */
  signatures: number[][];
  includeAutofluorescence: boolean;
  /** Primary autofluorescence signature vector across `detectors` when `includeAutofluorescence` is true */
  autofluorescenceSignature?: number[];
  /** All autofluorescence signature vectors across `detectors` when one or more AF endmembers exist */
  autofluorescenceSignatures?: number[][];
  /** Reference detector voltages ($PnV) recorded on the single-stain controls when available */
  referenceVoltages?: number[];
  conditionNumber: number;
  method: 'ols' | 'wls' | 'nnls';
  /** Diagnostic warnings emitted when building/parsing the spectral model (e.g. suspected pre-inverted matrix) */
  warnings?: string[];
}

export interface QcAnomalyInterval {
  startTime: number;
  endTime: number;
  startBin: number;
  endBin: number;
  reasons: Array<'flow_rate' | 'signal_drift' | 'margin'>;
  severity: number;
}

export interface QcBinSummary {
  binIndex: number;
  startTime: number;
  endTime: number;
  eventCount: number;
  flowRate: number;
  flowRateZ: number;
  maxSignalDriftZ: number;
  marginFraction: number;
  flagged: boolean;
  reasons: Array<'flow_rate' | 'signal_drift' | 'margin'>;
}

export interface QcResult {
  sampleName: string;
  totalEvents: number;
  goodEvents: number;
  goodEventFraction: number;
  marginEvents: number;
  flaggedBinCount: number;
  totalBins: number;
  passed: boolean;
  minGoodFraction: number;
  /** Per-event Uint8Array mask (1 = good, 0 = excluded) */
  mask: Uint8Array;
  anomalousIntervals: QcAnomalyInterval[];
  bins: QcBinSummary[];
  flaggedChannels: string[];
}

export interface ChannelStats {
  channel: string;
  stain: string;
  mean: number;
  gMFI: number;
  median: number;
  sd: number;
  rSD: number;
  cv: number;
  rCV: number;
  p5: number;
  p25: number;
  p75: number;
  p95: number;
}

export interface PopulationStats {
  gateId: string;
  gateName: string;
  parentId: string | null;
  count: number;
  parentCount: number;
  totalCount: number;
  pctParent: number | null;
  pctTotal: number | null;
  estimable: boolean;
  maskDigest?: string;
  channels: Record<string, ChannelStats>;
}

export interface FmoValidationResult {
  gateId: string;
  channel: string;
  fmoPositiveCount: number;
  fmoTotalCount: number;
  fmoLeakagePct: number;
  maxAllowedPct: number;
  passed: boolean;
  suggestedThresholdRaw?: number;
  suggestedThresholdDisplay?: number;
  message: string;
}

export interface ProposedGate {
  gate: GateNode;
  confidence: number;
  rationale: string;
  estimatedCount: number;
  estimatedPctParent: number;
}

export interface DimRedResult {
  method: 'pca' | 'umap';
  channels: string[];
  sampleIndices: Uint32Array;
  /** Columnar embedding coordinates [dim0, dim1, ...] */
  embedding: Float32Array[];
  explainedVarianceRatio?: number[];
  loadings?: number[][];
}

export interface ClusterResult {
  method: 'flowsom' | 'leiden';
  channels: string[];
  sampleIndices: Uint32Array;
  clusterIds: Int32Array;
  clusterCount: number;
  clusterSizes: number[];
  /** rows = clusters, cols = channels (median expression) */
  heatmapMedians: number[][];
  /** rows = clusters, cols = channels (column-wise z-score) */
  heatmapZScores: number[][];
}

export interface CellCycleResult {
  dnaChannel: string;
  totalEvents: number;
  pctG0G1: number;
  pctS: number;
  pctG2M: number;
  g0g1Mean: number;
  g0g1Sd: number;
  g2mMean: number;
  g2mSd: number;
  g2g1Ratio: number;
  cvG1: number;
  cvG2M: number;
  fitCurve: Array<{ x: number; observed: number; fitted: number; g0g1: number; s: number; g2m: number }>;
}

export interface ProliferationGeneration {
  generation: number;
  peakIntensity: number;
  count: number;
  fraction: number;
}

export interface ProliferationResult {
  dyeChannel: string;
  totalEvents: number;
  generations: ProliferationGeneration[];
  /** Average number of divisions per original cell (including undivided) */
  divisionIndex: number;
  /** Average number of divisions among cells that divided at least once */
  proliferationIndex: number;
  /** Fold expansion of the total population (sum(N_i) / sum(N_i / 2^i), Roederer 2011) */
  expansionIndex: number;
  /** Fold expansion of dividing cells (sum_{i>=1}(N_i) / sum_{i>=1}(N_i / 2^i), Roederer 2011) */
  replicationIndex: number;
  /** Percentage of original precursor cells that divided at least once */
  percentDivided: number;
  /** Percentage of final observed cells in generations >= 1 */
  percentDividedEvents: number;
  /** Effective per-generation fluorescence halving ratio fitted in log2 space (nominal 2.0) */
  halvingRatio?: number;
}

export type FourPLWeighting = '1/y^2' | '1/y' | 'none';

export type FourPLInterpolationStatus =
  | 'in_range'
  | 'below_asymptote'
  | 'above_asymptote'
  | 'below_lloq'
  | 'above_uloq'
  | 'invalid_params'
  | 'invalid_input';

export interface FourPLInterpolationResult {
  concentration?: number;
  status: FourPLInterpolationStatus;
}

export interface FourPLStandardPoint {
  concentration: number;
  response: number;
}

export interface FourPLFitOptions {
  /** Heteroscedastic weighting scheme (default: '1/y^2' for bead immunoassays) */
  weighting?: FourPLWeighting;
  /** Maximum damped Levenberg-Marquardt iterations per start (default: 150) */
  maxIterations?: number;
  /** Curve direction: increasing (sandwich assay), decreasing (competitive), or auto-detected */
  monotonic?: 'increasing' | 'decreasing' | 'auto';
  /** Fractional back-calculated recovery tolerance for LLOQ/ULOQ (default: 0.20 => 80-120%) */
  recoveryTolerance?: number;
}

export interface BeadAnalyteResult {
  id: string;
  name: string;
  sizeClass: 'A' | 'B';
  count: number;
  apcMedian: number;
  peMedian: number;
  peGMFI: number;
  peRCV: number;
  concentration?: number;
  concentrationStatus?: FourPLInterpolationStatus;
}

export interface FourPLParams {
  /** Bottom asymptote (response at x -> 0 for b > 0) */
  a: number;
  /** Hill slope */
  b: number;
  /** EC50 inflection */
  c: number;
  /** Top asymptote (response at x -> +Inf for b > 0) */
  d: number;
  /** Lower Limit of Quantification in concentration units */
  lloq?: number;
  /** Upper Limit of Quantification in concentration units */
  uloq?: number;
  /** Limit of Detection estimated from blank standards */
  lod?: number;
}

export interface FourPLFitResult extends FourPLParams {
  /** Weighted coefficient of determination (R^2) */
  rSquared: number;
  /** Weighting scheme used during regression */
  weighting: FourPLWeighting;
  /** Lower Limit of Quantification */
  lloq: number;
  /** Upper Limit of Quantification */
  uloq: number;
  /** Limit of Detection estimated from blank standards, if blanks were supplied */
  lod?: number;
  /** True when Levenberg-Marquardt reached step/gradient convergence */
  converged: boolean;
  /** Back-calculated recovery percentages for positive standards */
  standardRecoveries?: Array<{
    concentration: number;
    response: number;
    backCalculated?: number;
    recoveryPct?: number;
  }>;
}

export interface BeadAssayResult {
  apcChannel: string;
  peChannel: string;
  totalEvents: number;
  analytes: BeadAnalyteResult[];
}

export interface WorkspaceSampleRef {
  id: string;
  name: string;
  filePath?: string;
  groupId: string;
  modality: CytometryModality;
  role?: 'sample' | 'unstained' | 'single_stain' | 'fmo' | 'control';
  compensationId?: string;
  unmixingId?: string;
  qcPassed?: boolean;
  qcGoodFraction?: number;
  eventCount?: number;
}

export interface WorkspaceGroup {
  id: string;
  name: string;
  color: string;
  description?: string;
}

export interface WorkspacePlotSpec {
  id: string;
  title: string;
  sampleId?: string;
  parentGateId: string | null;
  xChannel: string;
  yChannel?: string;
  plotType: 'density' | 'contour' | 'zebra' | 'dot' | 'histogram' | 'ridge';
  colormap?: 'viridis' | 'turbo' | 'plasma' | 'magma' | 'jet';
  xTransform?: TransformSpec;
  yTransform?: TransformSpec;
}

export interface ProvenanceEntry {
  timestamp: string;
  tool: string;
  actor: 'user' | 'cli' | 'mcp' | 'ai';
  summary: string;
  params?: Record<string, unknown>;
}

export interface FlowCytoWorkspace {
  schemaVersion: '1.0.0';
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  description?: string;
  groups: WorkspaceGroup[];
  samples: WorkspaceSampleRef[];
  gates: GateNode[];
  compensationMatrices: CompensationMatrix[];
  unmixingModels: SpectralUnmixingModel[];
  layouts: WorkspacePlotSpec[];
  transforms: Record<string, TransformSpec>;
  provenance: ProvenanceEntry[];
  sampleGates?: Record<string, GateNode[]>;
  /** Optional per-sample axis transforms overriding workspace.transforms */
  sampleTransforms?: Record<string, Record<string, TransformSpec>>;
  /** Persisted deterministic FlowSOM codebooks (0-event drift across reloads) */
  flowSomCodebooks?: Array<{ id: string; name: string; codebook: FlowSomCodebook }>;
  /** Persisted CytoNorm multi-batch quantile-spline models */
  batchNormModels?: Array<{ id: string; name: string; model: CytoNormModel }>;
  /** Per-sample experimental metadata (Condition, Donor, Timepoint, Batch, Well) */
  sampleMetadata?: SampleMetadataRow[];
}
