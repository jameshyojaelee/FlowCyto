import { parseFcs, parseSpilloverKeyword } from './codecs/fcs.js';
import {
  parseGatingMl,
  writeGatingMl,
  type GatingMlSpilloverEntry,
} from './codecs/gatingml.js';
import { parseLmd } from './codecs/lmd.js';
import {
  createEmptyWorkspace,
  parseWorkspaceJson,
  serializeWorkspaceJson,
} from './codecs/workspace.js';
import { applyCompensation, buildCompensationMatrix, unmixSpectral } from './compensation.js';
import { evaluateGateDag, type EvaluateGateDagOptions } from './gating.js';
import {
  canonicalJsonStringify,
  computeUnmixingModelFingerprint,
  Sha256Hasher,
  sha256Hex,
} from './hash.js';
import type {
  CompensationMatrix,
  FcsDataset,
  FlowCytoWorkspace,
  GateNode,
  SpectralUnmixingModel,
  SpilloverMatrixData,
  TransformSpec,
  WorkspaceSampleRef,
} from './types.js';

export { canonicalJsonStringify, computeUnmixingModelFingerprint, Sha256Hasher, sha256Hex };

const textEncoder = new TextEncoder();

const IS_LITTLE_ENDIAN = new Uint8Array(new Uint32Array([0x01020304]).buffer)[0] === 0x04;

function utf16Compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function getKeywordCI(
  keywords: Record<string, string> | undefined,
  names: readonly string[],
): string | undefined {
  if (!keywords) return undefined;
  for (const name of names) {
    if (Object.prototype.hasOwnProperty.call(keywords, name)) {
      return keywords[name];
    }
  }
  const wanted = new Set(names.map((n) => n.trim().toUpperCase()));
  for (const [k, v] of Object.entries(keywords)) {
    if (wanted.has(k.trim().toUpperCase())) {
      return v;
    }
  }
  return undefined;
}

function extractProcessingKeywords(keywords: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!keywords) return out;
  const compVal = getKeywordCI(keywords, ['FLOWCYTO_COMPENSATED', '$FLOWCYTO_COMPENSATED']);
  if (compVal !== undefined && compVal.trim() !== '') {
    out.FLOWCYTO_COMPENSATED = compVal.trim().toLowerCase();
  }
  const appliedSpill = getKeywordCI(keywords, ['FLOWCYTO_APPLIED_SPILLOVER']);
  if (appliedSpill !== undefined && appliedSpill.trim() !== '') {
    out.FLOWCYTO_APPLIED_SPILLOVER = appliedSpill.trim();
  }
  const unmixVal = getKeywordCI(keywords, ['FLOWCYTO_UNMIXED', '$FLOWCYTO_UNMIXED']);
  if (unmixVal !== undefined && unmixVal.trim() !== '') {
    out.FLOWCYTO_UNMIXED = unmixVal.trim().toLowerCase();
  }
  const unmixMethod = getKeywordCI(keywords, ['FLOWCYTO_UNMIX_METHOD']);
  if (unmixMethod !== undefined && unmixMethod.trim() !== '') {
    out.FLOWCYTO_UNMIX_METHOD = unmixMethod.trim().toLowerCase();
  }
  const unmixAf = getKeywordCI(keywords, ['FLOWCYTO_UNMIX_AF']);
  if (unmixAf !== undefined && unmixAf.trim() !== '') {
    out.FLOWCYTO_UNMIX_AF = unmixAf.trim().toLowerCase();
  }
  const appliedUnmixSha = getKeywordCI(keywords, ['FLOWCYTO_APPLIED_UNMIXING_SHA256']);
  if (appliedUnmixSha !== undefined && appliedUnmixSha.trim() !== '') {
    out.FLOWCYTO_APPLIED_UNMIXING_SHA256 = appliedUnmixSha.trim().toLowerCase();
  }
  const batchNorm = getKeywordCI(keywords, ['FLOWCYTO_BATCH_NORMALIZED']);
  if (batchNorm !== undefined && batchNorm.trim() !== '') {
    out.FLOWCYTO_BATCH_NORMALIZED = batchNorm.trim();
  }
  return out;
}

/**
 * Deterministic SHA-256 fingerprint over a parsed FcsDataset's channel layout,
 * acquisition/compensation metadata (`timestep`, `spillover`, `spectralModel`,
 * processing state keywords), and exact IEEE-754 Float32 event matrix
 * (little-endian normalized across CPU architectures).
 */
export function computeDatasetFingerprint(dataset: FcsDataset): string {
  const processingKeywords = extractProcessingKeywords(dataset.keywords);
  const headerJson = canonicalJsonStringify({
    version: dataset.version,
    modality: dataset.modality,
    eventCount: dataset.eventCount,
    timestep: dataset.timestep ?? null,
    channels: dataset.channels.map((ch) => ({
      name: ch.name,
      stain: ch.stain,
      range: ch.range,
      gain: ch.gain ?? 1,
      amplification: ch.amplification ?? [0, 0],
    })),
    spillover: dataset.spillover
      ? {
          channels: dataset.spillover.channels,
          matrix: dataset.spillover.matrix,
        }
      : null,
    spectralModel: dataset.spectralModel
      ? {
          method: dataset.spectralModel.method,
          detectors: dataset.spectralModel.detectors,
          endmembers: dataset.spectralModel.endmembers,
          includeAutofluorescence: Boolean(dataset.spectralModel.includeAutofluorescence),
          signatures: dataset.spectralModel.signatures,
          autofluorescenceSignature: dataset.spectralModel.autofluorescenceSignature ?? null,
        }
      : null,
    ...(Object.keys(processingKeywords).length > 0 ? { processingKeywords } : {}),
  });
  const headerBytes = textEncoder.encode(headerJson);
  const hasher = new Sha256Hasher();
  hasher.update(headerBytes);

  const colCountBuf = new Uint8Array(4);
  new DataView(colCountBuf.buffer).setUint32(0, dataset.columns.length, true);
  hasher.update(colCountBuf);

  const eventCount = dataset.eventCount;
  let scratch: Uint8Array | null = null;
  let scratchView: DataView | null = null;

  for (const col of dataset.columns) {
    if (IS_LITTLE_ENDIAN && col.length >= eventCount) {
      hasher.update(new Uint8Array(col.buffer, col.byteOffset, eventCount * 4));
    } else {
      if (!scratch) {
        scratch = new Uint8Array(16384);
        scratchView = new DataView(scratch.buffer);
      }
      const chunkFloats = 4096;
      for (let base = 0; base < eventCount; base += chunkFloats) {
        const take = Math.min(chunkFloats, eventCount - base);
        for (let i = 0; i < take; i++) {
          scratchView!.setFloat32(i * 4, col[base + i], true);
        }
        hasher.update(take === chunkFloats ? scratch : scratch.subarray(0, take * 4));
      }
    }
  }
  return hasher.digestHex();
}

export interface RecipeFingerprintInput {
  gates: readonly GateNode[];
  transforms?: Record<string, TransformSpec>;
  compensation?: CompensationMatrix;
  unmixing?: SpectralUnmixingModel;
  /** Optional pool of custom compensation / spectrum matrices referenced by gate `compensationRef`. */
  compensationMatrices?: EvaluateGateDagOptions['compensationMatrices'];
  /** Optional pool of custom spectral unmixing models referenced by gate `compensationRef`. */
  unmixingModels?: EvaluateGateDagOptions['unmixingModels'];
  /** Whether automated time-series QC event filtering was applied before gating. */
  excludeQc?: boolean;
  /** Optional QC provenance/config included in the recipe identity when supplied. */
  qcConfig?: Record<string, unknown>;
  /** Optional root event mask (e.g. PeacoQC clean-event mask) included in the recipe identity. */
  rootMask?: Uint8Array;
}

function collectReferencedCompRefs(gates: readonly GateNode[]): string[] {
  const refs = new Set<string>();
  const addRef = (ref?: string): void => {
    if (!ref) return;
    const trimmed = ref.trim();
    if (!trimmed) return;
    if (trimmed.toLowerCase() === 'uncompensated' || trimmed === 'FCS') return;
    refs.add(trimmed);
  };
  for (const g of gates) {
    addRef(g.compensationRef);
    addRef(g.xCompensationRef);
    addRef(g.yCompensationRef);
    if (g.extraDimensions) {
      for (const dim of g.extraDimensions) addRef(dim.compensationRef);
    }
    if (g.ndEllipsoid?.compensationRefs) {
      for (const r of g.ndEllipsoid.compensationRefs) addRef(r);
    }
  }
  return [...refs].sort(utf16Compare);
}

type NormalizedCompEntry = CompensationMatrix | GatingMlSpilloverEntry;

function normalizeCompensationPool(
  sources: {
    compensationMatrices?: EvaluateGateDagOptions['compensationMatrices'];
    unmixingModels?: EvaluateGateDagOptions['unmixingModels'];
    workspace?: FlowCytoWorkspace;
    compensation?: CompensationMatrix;
    unmixing?: SpectralUnmixingModel;
  },
): {
  compById: Map<string, NormalizedCompEntry>;
  unmixById: Map<string, SpectralUnmixingModel>;
  evalCompList: NormalizedCompEntry[];
  evalUnmixList: SpectralUnmixingModel[];
} {
  const compById = new Map<string, NormalizedCompEntry>();
  const unmixById = new Map<string, SpectralUnmixingModel>();

  const registerCompEntry = (id: string, val: unknown): void => {
    if (!id || !val || typeof val !== 'object') return;
    if ('spectralModel' in val && (val as { spectralModel?: SpectralUnmixingModel }).spectralModel) {
      const sm = (val as { spectralModel: SpectralUnmixingModel }).spectralModel;
      if (!unmixById.has(id)) unmixById.set(id, sm);
      if (sm.id && !unmixById.has(sm.id)) unmixById.set(sm.id, sm);
    }
    if (compById.has(id)) return;
    if ('spillover' in val && (val as CompensationMatrix).spillover) {
      if (Array.isArray((val as CompensationMatrix).spillover)) {
        compById.set(id, val as CompensationMatrix);
      } else {
        const gml = val as GatingMlSpilloverEntry;
        compById.set(id, {
          ...gml,
          id,
          name: gml.name || id,
        });
      }
    } else if ('matrix' in val && 'channels' in val) {
      compById.set(id, {
        id,
        name: id,
        spillover: val as SpilloverMatrixData,
      });
    }
  };

  // Precedence: explicit options.compensationMatrices / unmixingModels > top-level compensation/unmixing > workspace matrices
  const addCompSource = (src?: EvaluateGateDagOptions['compensationMatrices']): void => {
    if (!src) return;
    if (Array.isArray(src)) {
      for (const item of src) {
        if (item && typeof item === 'object' && typeof item.id === 'string' && item.id.trim()) {
          registerCompEntry(item.id.trim(), item);
        }
      }
    } else {
      for (const [k, v] of Object.entries(src)) {
        if (k.trim()) registerCompEntry(k.trim(), v);
      }
    }
  };

  const addUnmixSource = (src?: EvaluateGateDagOptions['unmixingModels']): void => {
    if (!src) return;
    if (Array.isArray(src)) {
      for (const m of src) {
        if (m && typeof m === 'object' && typeof m.id === 'string' && m.id.trim()) {
          if (!unmixById.has(m.id.trim())) unmixById.set(m.id.trim(), m);
        }
      }
    } else {
      for (const [k, m] of Object.entries(src)) {
        if (k.trim() && m && typeof m === 'object') {
          if (!unmixById.has(k.trim())) unmixById.set(k.trim(), m);
          if (m.id && !unmixById.has(m.id)) unmixById.set(m.id, m);
        }
      }
    }
  };

  addCompSource(sources.compensationMatrices);
  addUnmixSource(sources.unmixingModels);
  if (sources.compensation?.id) {
    registerCompEntry(sources.compensation.id.trim(), sources.compensation);
  }
  if (sources.unmixing?.id) {
    if (!unmixById.has(sources.unmixing.id.trim())) {
      unmixById.set(sources.unmixing.id.trim(), sources.unmixing);
    }
  }
  if (sources.workspace?.compensationMatrices) {
    addCompSource(sources.workspace.compensationMatrices);
  }
  if (sources.workspace?.unmixingModels) {
    addUnmixSource(sources.workspace.unmixingModels);
  }

  return {
    compById,
    unmixById,
    evalCompList: [...compById.values()],
    evalUnmixList: [...unmixById.values()],
  };
}

function canonicalizeCompMatrix(entry: NormalizedCompEntry): Record<string, unknown> {
  if ('spillover' in entry && Array.isArray(entry.spillover)) {
    const cm = entry as CompensationMatrix;
    return {
      channels: cm.channels,
      spillover: cm.spillover,
      inverse: cm.inverse,
      regularized: Boolean(cm.regularized),
      ...(cm.fluorochromeToDetector ? { fluorochromeToDetector: cm.fluorochromeToDetector } : {}),
    };
  }
  const gml = entry as GatingMlSpilloverEntry;
  return {
    ...(gml.spillover
      ? {
          channels: gml.spillover.channels,
          spillover: gml.spillover.matrix,
        }
      : {}),
    ...(gml.fluorochromeToDetector ? { fluorochromeToDetector: gml.fluorochromeToDetector } : {}),
    ...(gml.spectralModel ? { spectralModel: canonicalizeUnmixingModel(gml.spectralModel) } : {}),
  };
}

function canonicalizeUnmixingModel(model: SpectralUnmixingModel): Record<string, unknown> {
  return {
    method: model.method,
    detectors: model.detectors,
    endmembers: model.endmembers,
    includeAutofluorescence: Boolean(model.includeAutofluorescence),
    signatures: model.signatures,
    ...(model.autofluorescenceSignature !== undefined
      ? { autofluorescenceSignature: model.autofluorescenceSignature }
      : {}),
    ...(model.fluorophores !== undefined ? { fluorophores: model.fluorophores } : {}),
  };
}

function computeRootMaskFingerprint(mask: Uint8Array): {
  totalCount: number;
  includedCount: number;
  packedBitsSha256: string;
} {
  const totalCount = mask.length;
  let includedCount = 0;
  const packed = new Uint8Array(Math.ceil(totalCount / 8));
  for (let i = 0; i < totalCount; i++) {
    if (mask[i]) {
      includedCount++;
      packed[i >> 3] |= 1 << (i & 7);
    }
  }
  return {
    totalCount,
    includedCount,
    packedBitsSha256: sha256Hex(packed),
  };
}

/**
 * Timestamp-free, workspace-ID-free canonical SHA-256 fingerprint of the gating recipe
 * (gate geometry, hierarchy, axis transforms, compensation/unmixing matrices, referenced
 * per-gate spectrum matrices, and optional QC / root-mask provenance).
 */
export function computeRecipeFingerprint(input: RecipeFingerprintInput): string {
  const canonicalGates = [...input.gates]
    .map((g) => {
      // Strip purely cosmetic color / rationale metadata from mathematical recipe identity
      // while preserving exact ID, parentId, type, channels, coordinates, coordinateSpace, and transforms.
      const { color: _c, metadata: _m, ...mathGate } = g;
      return mathGate;
    })
    .sort((a, b) => utf16Compare(a.id, b.id));

  const canonical: Record<string, unknown> = {
    schema: 'flowcyto.recipe.v1',
    gates: canonicalGates,
    transforms: input.transforms ?? {},
    compensation: input.compensation ? canonicalizeCompMatrix(input.compensation) : null,
    unmixing: input.unmixing ? canonicalizeUnmixingModel(input.unmixing) : null,
  };

  const referencedRefs = collectReferencedCompRefs(input.gates);
  if (referencedRefs.length > 0) {
    const { compById, unmixById } = normalizeCompensationPool({
      compensationMatrices: input.compensationMatrices,
      unmixingModels: input.unmixingModels,
      compensation: input.compensation,
      unmixing: input.unmixing,
    });
    const referencedMatrices: Record<string, unknown> = {};
    for (const refId of referencedRefs) {
      const compEntry = compById.get(refId);
      if (compEntry) {
        referencedMatrices[refId] = canonicalizeCompMatrix(compEntry);
      } else {
        const unmixEntry = unmixById.get(refId);
        if (unmixEntry) {
          referencedMatrices[refId] = canonicalizeUnmixingModel(unmixEntry);
        } else {
          referencedMatrices[refId] = { missing: true };
        }
      }
    }
    canonical.referencedCompensationMatrices = referencedMatrices;
  }

  if (input.excludeQc) {
    canonical.excludeQc = true;
  }
  if (input.qcConfig !== undefined) {
    canonical.qcConfig = input.qcConfig;
  }
  if (input.rootMask !== undefined) {
    canonical.rootMask = computeRootMaskFingerprint(input.rootMask);
  }
  return sha256Hex(canonicalJsonStringify(canonical));
}

export interface ResolvedWorkspaceSample {
  sampleRef?: WorkspaceSampleRef;
  matchedSampleKey?: string;
  gates: GateNode[];
  usingSampleGates: boolean;
  transforms: Record<string, TransformSpec>;
  /** True when multiple workspace samples shared the same bare basename without a deterministic disambiguator. */
  ambiguous?: boolean;
}

function normalizePathForMatch(raw: string): string {
  let cleaned = raw.trim().replace(/^file:(?:\/\/|\/)?/i, '');
  try {
    cleaned = decodeURIComponent(cleaned);
  } catch {
    // keep raw string if percent-encoding is malformed
  }
  cleaned = cleaned.replace(/\\/g, '/').replace(/\/+/g, '/');
  while (cleaned.startsWith('./')) cleaned = cleaned.slice(2);
  while (cleaned.length > 1 && cleaned.endsWith('/')) cleaned = cleaned.slice(0, -1);
  return cleaned;
}

function hasDirectoryComponent(raw: string): boolean {
  const norm = normalizePathForMatch(raw);
  const slashIdx = norm.indexOf('/');
  return slashIdx >= 0 && slashIdx < norm.length - 1;
}

function isExactOrSuffixPathMatch(samplePath: string, lookupPath: string): boolean {
  const a = normalizePathForMatch(samplePath);
  const b = normalizePathForMatch(lookupPath);
  if (!a || !b) return false;
  if (!a.includes('/') || !b.includes('/')) return false;
  const aTrim = a.replace(/^\/+/, '');
  const bTrim = b.replace(/^\/+/, '');
  if (!aTrim || !bTrim) return false;
  return (
    a === b ||
    aTrim === bTrim ||
    aTrim.endsWith(`/${bTrim}`) ||
    bTrim.endsWith(`/${aTrim}`)
  );
}

function normalizeSampleBaseName(raw: string): string {
  const norm = normalizePathForMatch(raw);
  const parts = norm.split('/').filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : norm;
}

function getFlowExtension(name: string): string {
  const m = /\.(fcs|lmd)$/i.exec(name.trim());
  return m ? m[0].toLowerCase() : '';
}

function stripFlowExtension(name: string): string {
  return name.replace(/\.(fcs|lmd)$/i, '');
}

function stemMatchesWithoutExtConflict(aBase: string, bBase: string): boolean {
  const extA = getFlowExtension(aBase);
  const extB = getFlowExtension(bBase);
  if (extA && extB && extA !== extB) return false;
  return stripFlowExtension(aBase).toLowerCase() === stripFlowExtension(bBase).toLowerCase();
}

function normalizeGateChannelName(name: string): string {
  return name
    .trim()
    .replace(/^<(.+)>$/, '$1')
    .replace(/^(?:FJ)?Comp-/i, '')
    .trim();
}

function gateChannelCompatibilityFraction(
  gates: readonly GateNode[],
  dataset: FcsDataset,
): number {
  const dsChannels = new Set<string>();
  for (const ch of dataset.channels) {
    dsChannels.add(ch.name);
    dsChannels.add(normalizeGateChannelName(ch.name));
    if (ch.stain) dsChannels.add(ch.stain.trim());
  }
  const required = new Set<string>();
  for (const g of gates) {
    if (g.type === 'boolean') continue;
    required.add(g.xChannel);
    if ('yChannel' in g && g.yChannel) required.add(g.yChannel);
    if (g.extraDimensions) {
      for (const dim of g.extraDimensions) required.add(dim.channel);
    }
    if (g.ndEllipsoid) {
      for (const ch of g.ndEllipsoid.channels) required.add(ch);
    }
  }
  if (required.size === 0) return 1;
  let matched = 0;
  for (const ch of required) {
    if (dsChannels.has(ch) || dsChannels.has(normalizeGateChannelName(ch))) {
      matched++;
    }
  }
  return matched / required.size;
}

/**
 * Resolve the sample entry and sample-specific gates (`workspace.sampleGates[key] ?? workspace.gates`)
 * for a dataset using strict tiered deterministic matching:
 *   1. Exact `sampleId`
 *   2. Exact / path-segment-suffix normalized `filePath` (strictly prioritized over bare basenames)
 *   3. Exact `sampleGates` key
 *   4. Primary identifier (`sampleKey`, `dataset.sampleName`) exact basename / case-insensitive basename / conflict-free stem
 *   5. `$FIL` fallback only when primary identifiers yield no candidate
 * Explicit empty `sampleGates[id] = []` entries are preserved as 0 gates (never falling back to
 * global `workspace.gates`). Unresolved ambiguous ties across different directories/samples fall back
 * safely to `workspace.gates` with `ambiguous: true` instead of silently selecting an arbitrary sample.
 */
export function resolveWorkspaceSampleGates(
  workspace: FlowCytoWorkspace,
  dataset: FcsDataset,
  sampleKey?: string,
): ResolvedWorkspaceSample {
  const sampleGatesMap = workspace.sampleGates;
  const sampleTransformsMap = workspace.sampleTransforms;
  const hasSampleGates = Boolean(sampleGatesMap && Object.keys(sampleGatesMap).length > 0);
  const trimmedKey = sampleKey?.trim() || undefined;
  const transformsFor = (id?: string): Record<string, TransformSpec> =>
    id && sampleTransformsMap && Object.prototype.hasOwnProperty.call(sampleTransformsMap, id)
      ? sampleTransformsMap[id]
      : workspace.transforms;

  const hasExplicitSampleGates = (id: string): boolean =>
    hasSampleGates && Object.prototype.hasOwnProperty.call(sampleGatesMap, id);

  const buildResultForRef = (ref: WorkspaceSampleRef): ResolvedWorkspaceSample => {
    const explicit = hasExplicitSampleGates(ref.id);
    return {
      sampleRef: ref,
      matchedSampleKey: ref.id,
      gates: explicit ? sampleGatesMap![ref.id] : workspace.gates,
      usingSampleGates: explicit,
      transforms: transformsFor(ref.id),
    };
  };

  const sampleBases = (s: WorkspaceSampleRef): string[] => {
    const out: string[] = [];
    if (s.filePath) out.push(normalizeSampleBaseName(s.filePath));
    if (s.name) out.push(normalizeSampleBaseName(s.name));
    if (s.id) out.push(normalizeSampleBaseName(s.id));
    return out.filter(Boolean);
  };

  const disambiguatePool = (candidates: WorkspaceSampleRef[]): ResolvedWorkspaceSample => {
    if (candidates.length === 0) {
      return {
        gates: workspace.gates,
        usingSampleGates: false,
        transforms: workspace.transforms,
      };
    }
    if (candidates.length === 1) {
      return buildResultForRef(candidates[0]);
    }

    let pool = candidates;

    // 1. Prefer candidates carrying explicit sampleGates entries (e.g. migrated entry id="2"
    //    vs load_folder shadow entry keyed by filename)
    if (hasSampleGates) {
      const withExplicit = pool.filter((s) => hasExplicitSampleGates(s.id));
      if (withExplicit.length > 0 && withExplicit.length < pool.length) {
        pool = withExplicit;
      }
    }
    if (pool.length === 1) return buildResultForRef(pool[0]);

    // 2. Disambiguate by exact eventCount metadata
    const byEventCount = pool.filter(
      (s) => typeof s.eventCount === 'number' && s.eventCount === dataset.eventCount,
    );
    if (byEventCount.length > 0 && byEventCount.length < pool.length) {
      pool = byEventCount;
    }
    if (pool.length === 1) return buildResultForRef(pool[0]);

    // 3. Disambiguate by deterministic gate-channel compatibility (only if strictly unique winner)
    if (hasSampleGates) {
      const scored = pool.map((cand) => ({
        cand,
        compat: gateChannelCompatibilityFraction(
          hasExplicitSampleGates(cand.id) ? sampleGatesMap![cand.id] : workspace.gates,
          dataset,
        ),
      }));
      const maxCompat = Math.max(...scored.map((x) => x.compat));
      const topCompat = scored.filter((x) => x.compat === maxCompat).map((x) => x.cand);
      if (topCompat.length > 0 && topCompat.length < pool.length) {
        pool = topCompat;
      }
    }
    if (pool.length === 1) return buildResultForRef(pool[0]);

    // 4. Disambiguate by FCS PANEL / TUBE NAME keyword matching workspace group name
    const kwPanel = String(
      dataset.keywords?.PANEL ?? dataset.keywords?.['TUBE NAME'] ?? '',
    )
      .trim()
      .toLowerCase();
    if (kwPanel) {
      const groupById = new Map(workspace.groups.map((g) => [g.id, g.name.trim().toLowerCase()]));
      const byGroup = pool.filter((cand) => {
        const gName = groupById.get(cand.groupId) ?? '';
        return gName.length > 0 && (kwPanel.includes(gName) || gName.includes(kwPanel));
      });
      if (byGroup.length === 1) return buildResultForRef(byGroup[0]);
    }

    // Refuse to silently pick an arbitrary candidate (e.g. plate1/A01.fcs for plate2/A01.fcs)
    return {
      gates: workspace.gates,
      usingSampleGates: false,
      transforms: workspace.transforms,
      ambiguous: true,
    };
  };

  // 1. Direct exact sampleId, exact/suffix filePath, or direct sampleGates key match
  if (trimmedKey) {
    const exactIdRef = workspace.samples.find((s) => s.id === trimmedKey);
    if (exactIdRef) {
      if (hasExplicitSampleGates(exactIdRef.id) || !hasSampleGates) {
        return buildResultForRef(exactIdRef);
      }
      // Only check for a shadowed migrated sample carrying sampleGates under the SAME filename/path
      // (never fall through to $FIL or unrelated samples!)
      const exactBases = new Set(sampleBases(exactIdRef).map((b) => b.toLowerCase()));
      const shadowedMatches = workspace.samples.filter(
        (s) =>
          s.id !== exactIdRef.id &&
          hasExplicitSampleGates(s.id) &&
          ((exactIdRef.filePath &&
            s.filePath &&
            isExactOrSuffixPathMatch(s.filePath, exactIdRef.filePath)) ||
            sampleBases(s).some((b) => exactBases.has(b.toLowerCase()))),
      );
      if (shadowedMatches.length === 1) {
        return buildResultForRef(shadowedMatches[0]);
      }
      if (shadowedMatches.length > 1) {
        return disambiguatePool(shadowedMatches);
      }
      return buildResultForRef(exactIdRef);
    }

    // Strictly tier directory-qualified filePath matches before bare basename matches
    if (hasDirectoryComponent(trimmedKey)) {
      const exactPathMatches = workspace.samples.filter(
        (s) => s.filePath !== undefined && isExactOrSuffixPathMatch(s.filePath, trimmedKey),
      );
      if (exactPathMatches.length > 0) {
        return disambiguatePool(exactPathMatches);
      }
    }

    if (hasExplicitSampleGates(trimmedKey)) {
      return {
        matchedSampleKey: trimmedKey,
        gates: sampleGatesMap![trimmedKey],
        usingSampleGates: true,
        transforms: transformsFor(trimmedKey),
      };
    }
  }

  // Match primary identifiers (sampleKey, dataset.sampleName) strictly BEFORE falling back to $FIL
  // so a renamed file ("Patient_B.fcs" with stale $FIL="Tube_001.fcs") matches Patient_B.fcs, not Tube_001.fcs.
  const findCandidatesForIdentifiers = (ids: Array<string | undefined>): WorkspaceSampleRef[] => {
    const rawList: string[] = [];
    const baseList: string[] = [];
    const rawL = new Set<string>();
    const baseL = new Set<string>();
    const baseLowerL = new Set<string>();
    for (const val of ids) {
      if (!val) continue;
      const t = val.trim();
      if (!t) continue;
      rawList.push(t);
      rawL.add(t);
      const b = normalizeSampleBaseName(t);
      if (b) {
        baseList.push(b);
        baseL.add(b);
        baseLowerL.add(b.toLowerCase());
      }
    }
    if (rawL.size === 0) return [];

    // Tier A: exact or path-segment-suffix filePath (when identifier has a directory component)
    const dirLookups = rawList.filter(hasDirectoryComponent);
    if (dirLookups.length > 0) {
      const pathHits = workspace.samples.filter(
        (s) =>
          s.filePath !== undefined &&
          dirLookups.some((dl) => isExactOrSuffixPathMatch(s.filePath!, dl)),
      );
      if (pathHits.length > 0) return pathHits;
    }

    // Tier A2: exact id match carrying explicit sampleGates
    let hits = workspace.samples.filter(
      (s) => rawL.has(s.id) && (!hasSampleGates || hasExplicitSampleGates(s.id)),
    );
    if (hits.length > 0) return hits;

    // Tier B: exact name or exact basename match
    hits = workspace.samples.filter(
      (s) => rawL.has(s.name) || sampleBases(s).some((b) => baseL.has(b)),
    );
    if (hits.length > 0) return hits;

    // Tier C: case-insensitive basename match
    hits = workspace.samples.filter((s) =>
      sampleBases(s).some((b) => baseLowerL.has(b.toLowerCase())),
    );
    if (hits.length > 0) return hits;

    // Tier D: case-insensitive stem match without conflicting flow extensions (.fcs vs .lmd)
    return workspace.samples.filter((s) =>
      sampleBases(s).some((sb) =>
        baseList.some((lb) => stemMatchesWithoutExtConflict(sb, lb)),
      ),
    );
  };

  let candidates = findCandidatesForIdentifiers([trimmedKey, dataset.sampleName]);
  if (candidates.length === 0) {
    candidates = findCandidatesForIdentifiers([dataset.keywords?.$FIL]);
  }

  // Fallback: match keys of workspace.sampleGates directly when workspace.samples has no hit
  if (candidates.length === 0 && hasSampleGates) {
    const matchGateKeys = (ids: Array<string | undefined>): string | undefined => {
      const rawList: string[] = [];
      const baseList: string[] = [];
      const rawL = new Set<string>();
      const baseL = new Set<string>();
      const baseLowerL = new Set<string>();
      for (const val of ids) {
        if (!val) continue;
        const t = val.trim();
        if (!t) continue;
        rawList.push(t);
        rawL.add(t);
        const b = normalizeSampleBaseName(t);
        if (b) {
          baseList.push(b);
          baseL.add(b);
          baseLowerL.add(b.toLowerCase());
        }
      }
      if (rawL.size === 0) return undefined;
      const gateKeys = Object.keys(sampleGatesMap!);
      const dirLookups = rawList.filter(hasDirectoryComponent);
      if (dirLookups.length > 0) {
        const pathMatches = gateKeys.filter((k) =>
          dirLookups.some((dl) => isExactOrSuffixPathMatch(k, dl)),
        );
        if (pathMatches.length === 1) return pathMatches[0];
        if (pathMatches.length > 1) return undefined;
      }
      const exactKey = gateKeys.filter((k) => rawL.has(k));
      if (exactKey.length === 1) return exactKey[0];
      const exactBase = gateKeys.filter((k) => baseL.has(normalizeSampleBaseName(k)));
      if (exactBase.length === 1) return exactBase[0];
      if (exactBase.length > 1) return undefined;
      const lowerBase = gateKeys.filter((k) =>
        baseLowerL.has(normalizeSampleBaseName(k).toLowerCase()),
      );
      if (lowerBase.length === 1) return lowerBase[0];
      if (lowerBase.length > 1) return undefined;
      const stemMatch = gateKeys.filter((k) =>
        baseList.some((lb) => stemMatchesWithoutExtConflict(normalizeSampleBaseName(k), lb)),
      );
      if (stemMatch.length === 1) return stemMatch[0];
      return undefined;
    };

    const matchedKey =
      matchGateKeys([trimmedKey, dataset.sampleName]) ??
      matchGateKeys([dataset.keywords?.$FIL]);
    if (matchedKey !== undefined) {
      return {
        matchedSampleKey: matchedKey,
        gates: sampleGatesMap![matchedKey],
        usingSampleGates: true,
        transforms: transformsFor(matchedKey),
      };
    }
    return {
      gates: workspace.gates,
      usingSampleGates: false,
      transforms: workspace.transforms,
    };
  }

  return disambiguatePool(candidates);
}

export interface ReproducibilityCheckSummary {
  passed: boolean;
  checkedGates: number;
  maxEventDrift: number;
  detail: string;
}

export interface ReproducibilityPopulationRow {
  gateId: string;
  gateName: string;
  parentId: string | null;
  count: number;
  pctParent: number;
  pctTotal: number;
}

export interface ReproducibilityVerificationResult {
  passed: boolean;
  sampleName: string;
  eventCount: number;
  gateCount: number;
  repeats: number;
  fileSha256?: string;
  datasetSha256: string;
  recipeSha256: string;
  checks: {
    deterministicRepeat: ReproducibilityCheckSummary;
    workspaceJsonRoundtrip: ReproducibilityCheckSummary;
    gatingMlRoundtrip: ReproducibilityCheckSummary;
    rawBytesReplay?: ReproducibilityCheckSummary;
  };
  populations: ReproducibilityPopulationRow[];
  summary: string;
}

export interface VerifyGatingReproducibilityOptions {
  /** Dataset to evaluate gates against (already compensated/unmixed if applicable). */
  dataset: FcsDataset;
  /** Optional raw (pre-compensation) dataset for datasetSha256 fingerprinting and uncompensated gate refs. */
  rawDataset?: FcsDataset;
  gates: readonly GateNode[];
  transforms?: Record<string, TransformSpec>;
  compensation?: CompensationMatrix;
  unmixing?: SpectralUnmixingModel;
  /** Optional custom compensation / spectrum matrices referenced by gate `compensationRef`. */
  compensationMatrices?: EvaluateGateDagOptions['compensationMatrices'];
  /** Optional custom spectral unmixing models referenced by gate `compensationRef`. */
  unmixingModels?: EvaluateGateDagOptions['unmixingModels'];
  workspace?: FlowCytoWorkspace;
  /** Optional raw .fcs / .lmd file bytes to record cryptographic input file SHA-256 and replay parsing */
  fileBytes?: Uint8Array;
  /** Optional override for display sample name in report */
  sampleName?: string;
  /** Number of independent evaluation repeats (default 2, max 10) */
  repeats?: number;
  /** Whether automated QC exclusion was enabled (hashed into recipeSha256) */
  excludeQc?: boolean;
  /** Optional QC config/provenance (hashed into recipeSha256 when provided) */
  qcConfig?: Record<string, unknown>;
  /** Optional root mask (e.g., PeacoQC clean-event mask; hashed into recipeSha256) */
  rootMask?: Uint8Array;
}

function compareEvaluations(
  baselineCounts: Map<string, number>,
  baselineMasks: Map<string, Uint8Array>,
  candidateCounts: Map<string, number>,
  candidateMasks: Map<string, Uint8Array>,
  gateIds: readonly string[],
): { maxDrift: number; maskMismatchGates: string[]; missingGates: string[] } {
  let maxDrift = 0;
  const maskMismatchGates: string[] = [];
  const missingGates: string[] = [];

  for (const id of gateIds) {
    if (!candidateCounts.has(id)) {
      missingGates.push(id);
      continue;
    }
    const baseCount = baselineCounts.get(id) ?? 0;
    const candCount = candidateCounts.get(id) ?? 0;
    const drift = Math.abs(baseCount - candCount);
    if (drift > maxDrift) maxDrift = drift;

    const bm = baselineMasks.get(id);
    const cm = candidateMasks.get(id);
    if (bm && cm) {
      if (bm.length !== cm.length) {
        maskMismatchGates.push(id);
      } else {
        for (let i = 0; i < bm.length; i++) {
          if (bm[i] !== cm[i]) {
            maskMismatchGates.push(id);
            break;
          }
        }
      }
    }
  }

  return { maxDrift, maskMismatchGates, missingGates };
}

function normalizeSpillChannel(ch: string): string {
  return ch.trim().replace(/^(?:FJ)?Comp-/i, '');
}

function spilloversMatch(
  applied: SpilloverMatrixData,
  supplied: CompensationMatrix,
): { ok: boolean; reason?: string } {
  if (applied.channels.length !== supplied.channels.length) {
    return {
      ok: false,
      reason: `channel count differs (applied=${applied.channels.length} vs supplied=${supplied.channels.length})`,
    };
  }
  const n = applied.channels.length;
  for (let i = 0; i < n; i++) {
    if (normalizeSpillChannel(applied.channels[i]) !== normalizeSpillChannel(supplied.channels[i])) {
      return {
        ok: false,
        reason: `channel[${i}] differs (applied="${applied.channels[i]}" vs supplied="${supplied.channels[i]}")`,
      };
    }
  }
  for (let r = 0; r < n; r++) {
    if (!applied.matrix[r] || !supplied.spillover[r] || applied.matrix[r].length !== n || supplied.spillover[r].length !== n) {
      return { ok: false, reason: `matrix dimensions differ at row ${r}` };
    }
    for (let c = 0; c < n; c++) {
      const a = applied.matrix[r][c];
      const b = supplied.spillover[r][c];
      const tol = 1e-6 * Math.max(1, Math.abs(a), Math.abs(b));
      if (!Number.isFinite(a) || !Number.isFinite(b) || Math.abs(a - b) > tol) {
        return {
          ok: false,
          reason: `spillover[${r},${c}] differs (applied=${a} vs supplied=${b})`,
        };
      }
    }
  }
  return { ok: true };
}

function verifyCompensationInverseIntegrity(
  comp: CompensationMatrix,
): { ok: boolean; fresh?: CompensationMatrix; reason?: string } {
  try {
    const fresh = buildCompensationMatrix(
      {
        channels: [...comp.channels],
        matrix: comp.spillover.map((r) => [...r]),
        sourceKeyword: 'computed',
      },
      comp.id,
      comp.name,
      comp.regularized ? { singularHandling: 'pseudoinverse' } : undefined,
    );
    if (!Array.isArray(comp.inverse) || comp.inverse.length !== fresh.inverse.length) {
      return {
        ok: false,
        fresh,
        reason: `compensation.inverse row count (${comp.inverse?.length ?? 0}) does not match spillover (${fresh.inverse.length})`,
      };
    }
    const n = fresh.inverse.length;
    for (let r = 0; r < n; r++) {
      if (!Array.isArray(comp.inverse[r]) || comp.inverse[r].length !== n) {
        return {
          ok: false,
          fresh,
          reason: `compensation.inverse row ${r} length does not match ${n}`,
        };
      }
      for (let c = 0; c < n; c++) {
        const expected = fresh.inverse[r][c];
        const actual = comp.inverse[r][c];
        const tol = 1e-6 * Math.max(1, Math.abs(expected));
        if (!Number.isFinite(actual) || Math.abs(actual - expected) > tol) {
          return {
            ok: false,
            fresh,
            reason: `compensation.inverse[${r},${c}] (${actual}) does not match inverse of compensation.spillover (${expected})`,
          };
        }
      }
    }
    return { ok: true, fresh };
  } catch (err) {
    return {
      ok: false,
      reason: `Failed to validate compensation.spillover inverse: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

function toWorkspaceCompMatrices(
  evalCompList: readonly NormalizedCompEntry[],
): CompensationMatrix[] {
  const out: CompensationMatrix[] = [];
  const seen = new Set<string>();
  for (const entry of evalCompList) {
    if (!entry?.id || seen.has(entry.id)) continue;
    if ('spillover' in entry && Array.isArray(entry.spillover)) {
      seen.add(entry.id);
      out.push(entry as CompensationMatrix);
    } else if ('spillover' in entry && entry.spillover && !Array.isArray(entry.spillover)) {
      const gml = entry as GatingMlSpilloverEntry;
      if (gml.spillover) {
        try {
          const built = buildCompensationMatrix(gml.spillover, gml.id, gml.name || gml.id);
          if (gml.fluorochromeToDetector) {
            built.fluorochromeToDetector = { ...gml.fluorochromeToDetector };
          }
          seen.add(gml.id);
          out.push(built);
        } catch {
          // non-invertible rectangular spectrumMatrix handled via unmixingModels
        }
      }
    }
  }
  return out;
}

/**
 * Deterministic gating reproducibility audit:
 * 1. Fingerprints raw input bytes (if provided), parsed Float32 dataset, and canonical gate/transform/comp recipe.
 * 2. Verifies raw fileBytes replay (including pre-compensated/pre-unmixed provenance and inverse integrity).
 * 3. Evaluates the gate DAG across `repeats` independent runs and checks 0-event & 0-bit mask drift.
 * 4. Roundtrips `.flowcyto.json` (serialize -> parse -> re-evaluate) and asserts 0-event drift.
 * 5. Roundtrips ISAC Gating-ML 2.0 XML (write -> parse -> re-evaluate) and asserts 0-event drift.
 */
export function verifyGatingReproducibility(
  options: VerifyGatingReproducibilityOptions,
): ReproducibilityVerificationResult {
  const {
    dataset,
    rawDataset,
    gates,
    transforms = {},
    compensation,
    unmixing,
    compensationMatrices,
    unmixingModels,
    workspace,
    fileBytes,
    excludeQc,
    qcConfig,
    rootMask,
  } = options;
  const repeats = Math.max(2, Math.min(10, Math.floor(options.repeats ?? 2)));
  const sampleName = options.sampleName?.trim() || dataset.sampleName;
  const evalDataset = dataset;
  const baseUncompDs = rawDataset ?? evalDataset;

  const { compById, unmixById, evalCompList, evalUnmixList } = normalizeCompensationPool({
    compensationMatrices,
    unmixingModels,
    workspace,
    compensation,
    unmixing,
  });

  const referencedCompRefs = collectReferencedCompRefs(gates);
  const unresolvedCompRefs = referencedCompRefs.filter(
    (refId) =>
      !compById.has(refId) &&
      !unmixById.has(refId) &&
      baseUncompDs.spectralModel?.id !== refId,
  );

  // Validate caller-supplied compensation.inverse integrity against spillover
  const compInverseCheck = compensation ? verifyCompensationInverseIntegrity(compensation) : { ok: true };

  const fileSha256 = fileBytes ? sha256Hex(fileBytes) : undefined;
  const datasetSha256 = computeDatasetFingerprint(baseUncompDs);
  const evalDatasetSha256 = rawDataset ? computeDatasetFingerprint(evalDataset) : datasetSha256;
  const recipeSha256 = computeRecipeFingerprint({
    gates,
    transforms,
    compensation,
    unmixing,
    compensationMatrices: evalCompList,
    unmixingModels: evalUnmixList,
    excludeQc,
    qcConfig,
    rootMask,
  });

  const baseline = evaluateGateDag(evalDataset, gates, {
    transforms,
    rootMask,
    compensationMatrices: evalCompList,
    unmixingModels: evalUnmixList,
    uncompensatedDataset: baseUncompDs,
  });
  const gateIds = gates.map((g) => g.id);

  // 0. Raw fileBytes replay (when raw bytes are provided, re-parse via parseFcs/parseLmd,
  //    verify pre-compensated/pre-unmixed provenance, and re-apply compensation/unmixing)
  let rawBytesReplay: ReproducibilityCheckSummary | undefined;
  let replayEvalDataset: FcsDataset = evalDataset;
  let replayUncompDataset: FcsDataset = baseUncompDs;
  if (fileBytes) {
    try {
      const prepareFromRaw = (
        candidateRaw: FcsDataset,
      ): {
        replayedEval: FcsDataset;
        provenanceErrors: string[];
      } => {
        const provenanceErrors: string[] = [];
        const rawAlreadyComp = /^(true|1)$/i.test(
          String(
            getKeywordCI(candidateRaw.keywords, ['FLOWCYTO_COMPENSATED', '$FLOWCYTO_COMPENSATED']) ??
              '',
          ).trim(),
        );
        const rawAlreadyUnmixed = /^(true|1)$/i.test(
          String(
            getKeywordCI(candidateRaw.keywords, ['FLOWCYTO_UNMIXED', '$FLOWCYTO_UNMIXED']) ?? '',
          ).trim(),
        );
        const rawBatchNorm = Boolean(
          getKeywordCI(candidateRaw.keywords, ['FLOWCYTO_BATCH_NORMALIZED'])?.trim(),
        );

        if (compensation && !compInverseCheck.ok) {
          provenanceErrors.push(
            `Tampered or inconsistent compensation.inverse: ${compInverseCheck.reason}`,
          );
        }

        if (rawAlreadyComp && compensation) {
          const appliedRaw = getKeywordCI(candidateRaw.keywords, ['FLOWCYTO_APPLIED_SPILLOVER']);
          if (!appliedRaw || !appliedRaw.trim()) {
            provenanceErrors.push(
              'Pre-compensated FCS lacks FLOWCYTO_APPLIED_SPILLOVER provenance to verify supplied compensation matrix',
            );
          } else {
            const parsedApplied = parseSpilloverKeyword(
              appliedRaw,
              '$SPILLOVER',
              candidateRaw.channels,
            );
            if (!parsedApplied) {
              provenanceErrors.push(
                'Pre-compensated FCS has unparseable FLOWCYTO_APPLIED_SPILLOVER keyword',
              );
            } else {
              const cmp = spilloversMatch(parsedApplied, compensation);
              if (!cmp.ok) {
                provenanceErrors.push(
                  `Pre-compensated FCS FLOWCYTO_APPLIED_SPILLOVER disagrees with supplied compensation matrix (${cmp.reason})`,
                );
              }
            }
          }
        }

        if (rawAlreadyUnmixed && unmixing) {
          const appliedUnmixSha = getKeywordCI(candidateRaw.keywords, [
            'FLOWCYTO_APPLIED_UNMIXING_SHA256',
          ]);
          const expectedUnmixSha = computeUnmixingModelFingerprint(unmixing);
          if (!appliedUnmixSha || !appliedUnmixSha.trim()) {
            provenanceErrors.push(
              'Pre-unmixed FCS lacks FLOWCYTO_APPLIED_UNMIXING_SHA256 provenance to verify supplied spectral unmixing model',
            );
          } else if (appliedUnmixSha.trim().toLowerCase() !== expectedUnmixSha) {
            provenanceErrors.push(
              `Pre-unmixed FCS FLOWCYTO_APPLIED_UNMIXING_SHA256 (${appliedUnmixSha.trim().slice(0, 12)}) disagrees with supplied spectral unmixing model (${expectedUnmixSha.slice(0, 12)})`,
            );
          }
          const appliedMethod = getKeywordCI(candidateRaw.keywords, ['FLOWCYTO_UNMIX_METHOD']);
          if (appliedMethod && appliedMethod.trim().toLowerCase() !== unmixing.method.toLowerCase()) {
            provenanceErrors.push(
              `Pre-unmixed FCS FLOWCYTO_UNMIX_METHOD ("${appliedMethod}") disagrees with supplied model method ("${unmixing.method}")`,
            );
          }
        }

        let replayedEval: FcsDataset = candidateRaw;
        if (!rawBatchNorm) {
          if (unmixing && !rawAlreadyUnmixed) {
            replayedEval = unmixSpectral(candidateRaw, unmixing).dataset;
          } else if (compensation && !rawAlreadyComp) {
            replayedEval = applyCompensation(candidateRaw, compInverseCheck.fresh ?? compensation);
          }
        }
        return { replayedEval, provenanceErrors };
      };

      const parsedFcs = parseFcs(fileBytes);
      let replayedRaw = parsedFcs;
      let prep = prepareFromRaw(replayedRaw);
      if (parsedFcs.extraDatasets && parsedFcs.extraDatasets.length > 0) {
        const matchesPrimary = rawDataset
          ? computeDatasetFingerprint(parsedFcs) === datasetSha256
          : computeDatasetFingerprint(prep.replayedEval) === evalDatasetSha256;
        if (!matchesPrimary) {
          const lmdPrimary = parseLmd(fileBytes).primary;
          replayedRaw = lmdPrimary;
          prep = prepareFromRaw(replayedRaw);
        }
      }

      const { replayedEval, provenanceErrors } = prep;
      const replayedRawSha256 = computeDatasetFingerprint(replayedRaw);
      const replayedEvalSha256 = computeDatasetFingerprint(replayedEval);
      const channelsMatch =
        replayedEval.channels.length === evalDataset.channels.length &&
        replayedEval.channels.every((c, idx) => c.name === evalDataset.channels[idx]?.name);
      const rawShaMatches = rawDataset ? replayedRawSha256 === datasetSha256 : true;
      const evalShaMatches = replayedEvalSha256 === evalDatasetSha256;

      if (
        provenanceErrors.length > 0 ||
        !rawShaMatches ||
        !evalShaMatches ||
        replayedEval.eventCount !== evalDataset.eventCount ||
        !channelsMatch
      ) {
        let measuredDrift = Math.abs(replayedEval.eventCount - evalDataset.eventCount);
        try {
          if (channelsMatch) {
            const replayMask =
              rootMask && rootMask.length === replayedEval.eventCount ? rootMask : undefined;
            const replayEv = evaluateGateDag(replayedEval, gates, {
              transforms,
              rootMask: replayMask,
              compensationMatrices: evalCompList,
              unmixingModels: evalUnmixList,
              uncompensatedDataset: replayedRaw,
            });
            const cmp = compareEvaluations(
              baseline.counts,
              baseline.masks,
              replayEv.counts,
              replayEv.masks,
              gateIds,
            );
            measuredDrift = Math.max(measuredDrift, cmp.maxDrift);
          }
        } catch {
          // keep eventCount delta when channel layout differs
        }
        const reasons: string[] = [...provenanceErrors];
        if (replayedEval.eventCount !== evalDataset.eventCount) {
          reasons.push(
            `eventCount mismatch (replayed=${replayedEval.eventCount} vs dataset=${evalDataset.eventCount})`,
          );
        }
        if (!channelsMatch) {
          reasons.push(
            `channel layout mismatch (replayed=${replayedEval.channels.length} vs dataset=${evalDataset.channels.length})`,
          );
        }
        if (!rawShaMatches) {
          reasons.push(
            `raw dataset SHA-256 mismatch (replayed=${replayedRawSha256.slice(0, 12)} vs expected=${datasetSha256.slice(0, 12)})`,
          );
        }
        if (!evalShaMatches) {
          reasons.push(
            `evaluated dataset SHA-256 mismatch (replayed=${replayedEvalSha256.slice(0, 12)} vs expected=${evalDatasetSha256.slice(0, 12)})`,
          );
        }
        rawBytesReplay = {
          passed: false,
          checkedGates: gateIds.length,
          maxEventDrift: measuredDrift,
          detail: `Replayed raw fileBytes did not match provided dataset: ${reasons.join('; ')}`,
        };
      } else {
        replayEvalDataset = replayedEval;
        replayUncompDataset = replayedRaw;
        const replayEv = evaluateGateDag(replayedEval, gates, {
          transforms,
          rootMask,
          compensationMatrices: evalCompList,
          unmixingModels: evalUnmixList,
          uncompensatedDataset: replayedRaw,
        });
        const cmp = compareEvaluations(
          baseline.counts,
          baseline.masks,
          replayEv.counts,
          replayEv.masks,
          gateIds,
        );
        const ok =
          cmp.maxDrift === 0 &&
          cmp.maskMismatchGates.length === 0 &&
          cmp.missingGates.length === 0;
        rawBytesReplay = {
          passed: ok,
          checkedGates: gateIds.length,
          maxEventDrift: cmp.maxDrift,
          detail: ok
            ? `Re-parsed raw fileBytes matched dataset SHA-256 with 0-event, bit-identical gate masks`
            : `Replayed fileBytes gate mismatch: max drift ${cmp.maxDrift}, missing=${cmp.missingGates.length}, maskDiff=${cmp.maskMismatchGates.length}`,
        };
      }
    } catch (err) {
      rawBytesReplay = {
        passed: false,
        checkedGates: gateIds.length,
        maxEventDrift: -1,
        detail: `Raw fileBytes parse/replay failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  // 1. Repeated independent evaluations (using freshly re-parsed dataset whenever fileBytes were supplied)
  let deterministicRepeat: ReproducibilityCheckSummary;
  if (rawBytesReplay && !rawBytesReplay.passed) {
    deterministicRepeat = {
      passed: false,
      checkedGates: gateIds.length,
      maxEventDrift: rawBytesReplay.maxEventDrift,
      detail: `Repeat verification failed raw fileBytes replay: ${rawBytesReplay.detail}`,
    };
  } else if (compensation && !compInverseCheck.ok) {
    deterministicRepeat = {
      passed: false,
      checkedGates: gateIds.length,
      maxEventDrift: -1,
      detail: `Compensation inverse verification failed: ${compInverseCheck.reason}`,
    };
  } else if (unresolvedCompRefs.length > 0) {
    deterministicRepeat = {
      passed: false,
      checkedGates: gateIds.length,
      maxEventDrift: -1,
      detail: `Unresolved gate compensationRef(s) missing from compensationMatrices/unmixingModels: ${unresolvedCompRefs.join(', ')}`,
    };
  } else {
    let repeatMaxDrift = 0;
    let repeatMaskMismatch = 0;
    for (let r = 1; r < repeats; r++) {
      const again = evaluateGateDag(replayEvalDataset, gates, {
        transforms,
        rootMask,
        compensationMatrices: evalCompList,
        unmixingModels: evalUnmixList,
        uncompensatedDataset: replayUncompDataset,
      });
      const cmp = compareEvaluations(
        baseline.counts,
        baseline.masks,
        again.counts,
        again.masks,
        gateIds,
      );
      repeatMaxDrift = Math.max(repeatMaxDrift, cmp.maxDrift);
      repeatMaskMismatch += cmp.maskMismatchGates.length + cmp.missingGates.length;
    }
    deterministicRepeat = {
      passed: repeatMaxDrift === 0 && repeatMaskMismatch === 0,
      checkedGates: gateIds.length,
      maxEventDrift: repeatMaxDrift,
      detail:
        repeatMaxDrift === 0 && repeatMaskMismatch === 0
          ? `0-event, bit-identical masks across ${repeats} independent runs${fileBytes ? ' (replayed from raw fileBytes)' : ''}`
          : `Drift detected (max ${repeatMaxDrift} events, ${repeatMaskMismatch} mask mismatches)`,
    };
  }

  // 2. .flowcyto.json roundtrip check
  let workspaceJsonRoundtrip: ReproducibilityCheckSummary;
  try {
    const wsCompList = toWorkspaceCompMatrices(evalCompList);
    const baseWs = workspace
      ? {
          ...workspace,
          gates: [...gates],
          transforms: { ...transforms },
          compensationMatrices: wsCompList.length > 0 ? wsCompList : workspace.compensationMatrices,
          unmixingModels: evalUnmixList.length > 0 ? evalUnmixList : workspace.unmixingModels,
        }
      : {
          ...createEmptyWorkspace('Reproducibility Audit'),
          gates: [...gates],
          transforms: { ...transforms },
          compensationMatrices: wsCompList,
          unmixingModels: evalUnmixList,
        };
    const serialized = serializeWorkspaceJson(baseWs);
    const reparsed = parseWorkspaceJson(serialized);
    const wsEval = evaluateGateDag(replayEvalDataset, reparsed.gates, {
      transforms: reparsed.transforms,
      rootMask,
      compensationMatrices: reparsed.compensationMatrices,
      unmixingModels: reparsed.unmixingModels,
      uncompensatedDataset: replayUncompDataset,
    });
    const cmp = compareEvaluations(
      baseline.counts,
      baseline.masks,
      wsEval.counts,
      wsEval.masks,
      gateIds,
    );
    const ok = cmp.maxDrift === 0 && cmp.maskMismatchGates.length === 0 && cmp.missingGates.length === 0;
    workspaceJsonRoundtrip = {
      passed: ok,
      checkedGates: gateIds.length,
      maxEventDrift: cmp.maxDrift,
      detail: ok
        ? `0-event drift after .flowcyto.json serialize -> parse (${gateIds.length} gates)`
        : `Roundtrip mismatch: max drift ${cmp.maxDrift}, missing=${cmp.missingGates.length}, maskDiff=${cmp.maskMismatchGates.length}`,
    };
  } catch (err) {
    workspaceJsonRoundtrip = {
      passed: false,
      checkedGates: gateIds.length,
      maxEventDrift: -1,
      detail: `Workspace JSON roundtrip failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  // 3. ISAC Gating-ML 2.0 roundtrip check
  let gatingMlRoundtrip: ReproducibilityCheckSummary;
  try {
    const xml = writeGatingMl(gates, transforms, {
      spilloverMatrices: evalCompList,
      unmixingModels: evalUnmixList,
    });
    const parsedMl = parseGatingMl(xml);
    const mlUnmixModels = [
      ...(parsedMl.unmixingModels ?? []),
      ...evalUnmixList,
    ];
    const mlEval = evaluateGateDag(replayEvalDataset, parsedMl.gates, {
      transforms: parsedMl.transforms,
      rootMask,
      compensationMatrices: parsedMl.spilloverMatrices,
      unmixingModels: mlUnmixModels,
      uncompensatedDataset: replayUncompDataset,
    });
    const cmp = compareEvaluations(
      baseline.counts,
      baseline.masks,
      mlEval.counts,
      mlEval.masks,
      gateIds,
    );
    const ok = cmp.maxDrift === 0 && cmp.maskMismatchGates.length === 0 && cmp.missingGates.length === 0;
    gatingMlRoundtrip = {
      passed: ok,
      checkedGates: gateIds.length,
      maxEventDrift: cmp.maxDrift,
      detail: ok
        ? `0-event drift after Gating-ML 2.0 XML write -> parse (${gateIds.length} gates)`
        : `Gating-ML roundtrip mismatch: max drift ${cmp.maxDrift}, missing=${cmp.missingGates.length}, maskDiff=${cmp.maskMismatchGates.length}`,
    };
  } catch (err) {
    gatingMlRoundtrip = {
      passed: false,
      checkedGates: gateIds.length,
      maxEventDrift: -1,
      detail: `Gating-ML 2.0 roundtrip failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const rootTotal = baseline.counts.get('root') ?? evalDataset.eventCount;
  const populations: ReproducibilityPopulationRow[] = gates.map((g) => {
    const count = baseline.counts.get(g.id) ?? 0;
    const parentCount = baseline.counts.get(g.parentId ?? 'root') ?? rootTotal;
    return {
      gateId: g.id,
      gateName: g.name,
      parentId: g.parentId,
      count,
      pctParent: parentCount > 0 ? Number(((count / parentCount) * 100).toFixed(4)) : 0,
      pctTotal: rootTotal > 0 ? Number(((count / rootTotal) * 100).toFixed(4)) : 0,
    };
  });

  const passed =
    deterministicRepeat.passed &&
    workspaceJsonRoundtrip.passed &&
    gatingMlRoundtrip.passed &&
    (rawBytesReplay ? rawBytesReplay.passed : true);

  const summary = passed
    ? `PASS: ${sampleName} (${evalDataset.eventCount} events, ${gates.length} gates) verified with 0-event drift across ${repeats} runs, .flowcyto.json, and Gating-ML 2.0 (recipe ${recipeSha256.slice(0, 12)})`
    : `FAIL: ${sampleName} failed reproducibility audit (${[
        rawBytesReplay && !rawBytesReplay.passed ? 'raw-bytes-replay' : null,
        !deterministicRepeat.passed ? 'repeat' : null,
        !workspaceJsonRoundtrip.passed ? 'workspace-json' : null,
        !gatingMlRoundtrip.passed ? 'gatingml' : null,
      ]
        .filter(Boolean)
        .join(', ')})`;

  return {
    passed,
    sampleName,
    eventCount: evalDataset.eventCount,
    gateCount: gates.length,
    repeats,
    fileSha256,
    datasetSha256,
    recipeSha256,
    checks: {
      deterministicRepeat,
      workspaceJsonRoundtrip,
      gatingMlRoundtrip,
      ...(rawBytesReplay ? { rawBytesReplay } : {}),
    },
    populations,
    summary,
  };
}
