import { z } from 'zod';
import type { FcsDataset, FlowCytoWorkspace, GateNode } from '../types.js';

const MAX_FINITE_CONDITION_NUMBER = 1e15;

const finiteNumber = z.number().finite();

const lowerBoundNumber = z.preprocess(
  (v) => (v === null || v === '-Infinity' ? -Infinity : v === 'Infinity' ? Infinity : v),
  z.number().refine((v) => v === -Infinity || Number.isFinite(v), {
    message: 'Expected finite number or -Infinity',
  }),
);

const upperBoundNumber = z.preprocess(
  (v) => (v === null || v === 'Infinity' ? Infinity : v === '-Infinity' ? -Infinity : v),
  z.number().refine((v) => v === Infinity || Number.isFinite(v), {
    message: 'Expected finite number or Infinity',
  }),
);

const finiteConditionNumber = z.preprocess(
  (v) =>
    v === null || v === 'Infinity' || v === Infinity || v === '-Infinity' || v === -Infinity
      ? MAX_FINITE_CONDITION_NUMBER
      : v,
  z.number().finite(),
);

export const TransformSpecSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('linear'),
      min: finiteNumber.optional(),
      max: finiteNumber.optional(),
      gain: finiteNumber.positive().optional(),
      boundMin: finiteNumber.optional(),
      boundMax: finiteNumber.optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('log10'),
      minDecade: finiteNumber.optional(),
      maxDecade: finiteNumber.optional(),
      floor: finiteNumber.optional(),
      boundMin: finiteNumber.optional(),
      boundMax: finiteNumber.optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('arcsinh'),
      cofactor: finiteNumber.positive(),
      min: finiteNumber.optional(),
      max: finiteNumber.optional(),
      boundMin: finiteNumber.optional(),
      boundMax: finiteNumber.optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('logicle'),
      T: finiteNumber.positive(),
      W: finiteNumber.min(0),
      M: finiteNumber.positive(),
      A: finiteNumber,
      boundMin: finiteNumber.optional(),
      boundMax: finiteNumber.optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('hyperlog'),
      T: finiteNumber.positive(),
      W: finiteNumber.positive(),
      M: finiteNumber.positive(),
      A: finiteNumber,
      boundMin: finiteNumber.optional(),
      boundMax: finiteNumber.optional(),
    })
    .strict(),
]);

const BaseGateSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  parentId: z.string().nullable(),
  color: z.string().optional(),
  coordinateSpace: z.enum(['display', 'raw']).optional(),
  xTransform: TransformSpecSchema.optional(),
  yTransform: TransformSpecSchema.optional(),
  complement: z.boolean().optional(),
  halfOpenMax: z.boolean().optional(),
  compensationRef: z.string().optional(),
  xCompensationRef: z.string().optional(),
  yCompensationRef: z.string().optional(),
  extraDimensions: z
    .array(
      z
        .object({
          channel: z.string().min(1),
          min: lowerBoundNumber.optional(),
          max: upperBoundNumber.optional(),
          transform: TransformSpecSchema.optional(),
          boundMin: finiteNumber.optional(),
          boundMax: finiteNumber.optional(),
          compensationRef: z.string().optional(),
        })
        .strict(),
    )
    .optional(),
  ndEllipsoid: z
    .object({
      channels: z.array(z.string().min(1)).min(2),
      mean: z.array(finiteNumber),
      covariance: z.array(z.array(finiteNumber)),
      distanceSquare: finiteNumber.positive(),
      transforms: z.array(TransformSpecSchema.optional()).optional(),
      compensationRefs: z.array(z.string().optional()).optional(),
    })
    .strict()
    .optional(),
  metadata: z
    .object({
      confidence: finiteNumber.optional(),
      rationale: z.string().optional(),
      proposedBy: z.enum(['user', 'ai', 'template', 'wsp', 'gatingml', 'xit']).optional(),
      fmoChecked: z.boolean().optional(),
    })
    .strict()
    .optional(),
});

export const GateNodeSchema: z.ZodType<GateNode, z.ZodTypeDef, unknown> = z.discriminatedUnion(
  'type',
  [
    BaseGateSchema.extend({
      type: z.literal('polygon'),
      xChannel: z.string().min(1),
      yChannel: z.string().min(1),
      vertices: z.array(z.tuple([finiteNumber, finiteNumber])).min(3),
    }).strict(),
    BaseGateSchema.extend({
      type: z.literal('rectangle'),
      xChannel: z.string().min(1),
      yChannel: z.string().min(1),
      xMin: lowerBoundNumber,
      xMax: upperBoundNumber,
      yMin: lowerBoundNumber,
      yMax: upperBoundNumber,
    }).strict(),
    BaseGateSchema.extend({
      type: z.literal('ellipse'),
      xChannel: z.string().min(1),
      yChannel: z.string().min(1),
      cx: finiteNumber,
      cy: finiteNumber,
      rx: finiteNumber.positive(),
      ry: finiteNumber.positive(),
      angleRad: finiteNumber,
    }).strict(),
    BaseGateSchema.extend({
      type: z.literal('quadrant'),
      xChannel: z.string().min(1),
      yChannel: z.string().min(1),
      cx: finiteNumber,
      cy: finiteNumber,
      region: z.enum(['Q1', 'Q2', 'Q3', 'Q4']),
    }).strict(),
    BaseGateSchema.extend({
      type: z.literal('range'),
      xChannel: z.string().min(1),
      min: lowerBoundNumber,
      max: upperBoundNumber,
    }).strict(),
    BaseGateSchema.extend({
      type: z.literal('boolean'),
      op: z.enum(['AND', 'OR', 'NOT']),
      refs: z.array(z.string().min(1)).min(1),
      refComplements: z.array(z.boolean()).optional(),
    }).strict(),
  ],
);

const CytoNormSplineSchema = z
  .object({
    x: z.array(finiteNumber).min(1),
    y: z.array(finiteNumber).min(1),
    m: z.array(finiteNumber).min(1),
    tailSlope: finiteNumber.positive(),
  })
  .strict()
  .superRefine((sp, ctx) => {
    if (sp.x.length !== sp.y.length || sp.x.length !== sp.m.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'CytoNorm spline x, y, and m arrays must have identical length',
      });
      return;
    }
    for (let i = 0; i < sp.x.length; i++) {
      if (sp.m[i] < 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `CytoNorm spline tangent m[${i}] must be non-negative for monotone warping`,
        });
        return;
      }
      if (i > 0) {
        if (!(sp.x[i] > sp.x[i - 1])) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: 'CytoNorm spline x knots must be strictly increasing',
          });
          return;
        }
        if (!(sp.y[i] >= sp.y[i - 1])) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: 'CytoNorm spline y knots must be monotone non-decreasing',
          });
          return;
        }
      }
    }
    for (let i = 0; i < sp.x.length - 1; i++) {
      const secant = (sp.y[i + 1] - sp.y[i]) / (sp.x[i + 1] - sp.x[i]);
      if (secant === 0) {
        if (sp.m[i] !== 0 || sp.m[i + 1] !== 0) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `CytoNorm spline flat interval [${i}, ${i + 1}] requires zero tangents`,
          });
          return;
        }
      } else {
        const r = Math.hypot(sp.m[i] / secant, sp.m[i + 1] / secant);
        if (r > 3 + 1e-4) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `CytoNorm spline interval [${i}, ${i + 1}] violates Fritsch-Carlson monotonicity bound`,
          });
          return;
        }
      }
    }
  });

export const CytoNormModelSchema = z
  .object({
    schemaVersion: z.literal('1.0.0'),
    method: z.literal('cytonorm-quantile-pchip'),
    channels: z.array(z.string().min(1)).min(1),
    clusterChannels: z.array(z.string().min(1)).min(1).optional(),
    limit: z.tuple([finiteNumber, finiteNumber]).nullable().optional(),
    preAlign: z.boolean().optional(),
    transforms: z.record(z.string(), TransformSpecSchema),
    quantiles: z.array(finiteNumber).min(1),
    numClusters: z.number().int().positive(),
    seed: z.number().int(),
    centroids: z.array(z.array(finiteNumber)).min(1),
    somCodebook: z.array(z.array(finiteNumber)).min(1).optional(),
    somNodeToCluster: z.array(z.number().int().nonnegative()).min(1).optional(),
    clusterScaling: z
      .object({
        lo: z.array(finiteNumber),
        hi: z.array(finiteNumber),
        invScale: z.array(finiteNumber.positive()),
      })
      .strict()
      .optional(),
    goalQuantiles: z.array(z.array(z.array(finiteNumber)).nullable()),
    batches: z
      .array(
        z
          .object({
            batchId: z.string().min(1),
            anchorEvents: z.number().int().nonnegative(),
            globalSplines: z.array(CytoNormSplineSchema).min(1),
            clusterMedianShifts: z.array(finiteNumber).optional(),
            clusters: z.array(
              z
                .object({
                  source: z.enum(['cluster', 'global', 'identity']),
                  anchorEvents: z.number().int().nonnegative(),
                  quantiles: z.array(z.array(finiteNumber)).nullable(),
                  splines: z.array(CytoNormSplineSchema).nullable(),
                })
                .strict(),
            ),
          })
          .strict(),
      )
      .min(1),
    clusterAbundanceCv: z.array(finiteNumber),
    clusterMaxBatchRatio: z.array(finiteNumber.nullable()).optional(),
    alignment: z.record(
      z.string(),
      z
        .object({
          emdBefore: finiteNumber,
          emdAfter: finiteNumber,
          emdReduction: finiteNumber.nullable(),
          withinClusterEmdBefore: finiteNumber.optional(),
          withinClusterEmdAfter: finiteNumber.optional(),
          withinClusterEmdReduction: finiteNumber.nullable().optional(),
          byBatch: z.array(
            z
              .object({
                batchId: z.string().min(1),
                emdBefore: finiteNumber,
                emdAfter: finiteNumber,
                emdReduction: finiteNumber.nullable(),
              })
              .strict(),
          ),
        })
        .strict(),
    ),
    warnings: z.array(z.string()).optional(),
  })
  .strict()
  .superRefine((m, ctx) => {
    const d = m.channels.length;
    const clusterChs = m.clusterChannels ?? m.channels;
    const dCluster = clusterChs.length;
    const k = m.centroids.length;
    for (const ch of new Set([...m.channels, ...clusterChs])) {
      if (!Object.hasOwn(m.transforms, ch)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `CytoNorm model missing transform for channel "${ch}"`,
        });
      }
    }
    if (m.centroids.some((row) => row.length !== dCluster)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'CytoNorm centroid dimension must match clusterChannels.length',
      });
    }
    if (m.somCodebook || m.somNodeToCluster) {
      if (!m.somCodebook || !m.somNodeToCluster || m.somCodebook.length !== m.somNodeToCluster.length) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'CytoNorm somCodebook and somNodeToCluster must have matching lengths',
        });
      } else if (
        m.somCodebook.some((row) => row.length !== dCluster) ||
        m.somNodeToCluster.some((cid) => cid >= k)
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'CytoNorm SOM codebook dimensions or metacluster indices are out of range',
        });
      }
    }
    for (const b of m.batches) {
      if (b.globalSplines.length !== d || b.clusters.length !== k) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `CytoNorm batch "${b.batchId}" globalSplines/clusters count mismatch`,
        });
      }
      if (b.clusters.some((c) => c.splines !== null && c.splines.length !== d)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `CytoNorm batch "${b.batchId}" cluster spline count must match channels.length`,
        });
      }
    }
  });

export const FlowCytoWorkspaceSchema = z.object({
  schemaVersion: z.literal('1.0.0'),
  id: z.string().min(1),
  name: z.string().min(1),
  createdAt: z.string(),
  updatedAt: z.string(),
  description: z.string().optional(),
  groups: z.array(
    z.object({
      id: z.string().min(1),
      name: z.string().min(1),
      color: z.string(),
      description: z.string().optional(),
    }),
  ),
  samples: z.array(
    z.object({
      id: z.string().min(1),
      name: z.string().min(1),
      filePath: z.string().optional(),
      groupId: z.string(),
      modality: z.enum(['conventional', 'spectral', 'cytof', 'bead', 'cell_cycle']),
      role: z.enum(['sample', 'unstained', 'single_stain', 'fmo', 'control']).optional(),
      compensationId: z.string().optional(),
      unmixingId: z.string().optional(),
      qcPassed: z.boolean().optional(),
      qcGoodFraction: finiteNumber.optional(),
      eventCount: finiteNumber.optional(),
    }),
  ),
  gates: z.array(GateNodeSchema),
  compensationMatrices: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      channels: z.array(z.string()),
      spillover: z.array(z.array(finiteNumber)),
      inverse: z.array(z.array(finiteNumber)),
      conditionNumber: finiteConditionNumber,
      determinant: finiteNumber.optional(),
      scaledDeterminant: finiteNumber.optional(),
      qcStatus: z.enum(['pass', 'warn', 'fail']).optional(),
      qcWarnings: z.array(z.string()).optional(),
      regularized: z.boolean().optional(),
      ssm: z.array(z.array(finiteNumber)).optional(),
      fluorochromeToDetector: z.record(z.string(), z.string()).optional(),
    }),
  ),
  unmixingModels: z.array(
    z
      .object({
        id: z.string(),
        name: z.string(),
        detectors: z.array(z.string()),
        endmembers: z.array(z.string()),
        fluorophores: z.array(z.string()).optional(),
        signatures: z.array(z.array(finiteNumber)),
        includeAutofluorescence: z.boolean(),
        autofluorescenceSignature: z.array(finiteNumber).optional(),
        autofluorescenceSignatures: z.array(z.array(finiteNumber)).optional(),
        conditionNumber: finiteConditionNumber,
        method: z.enum(['ols', 'wls', 'nnls']),
        warnings: z.array(z.string()).optional(),
      })
      .superRefine((m, ctx) => {
        const D = m.detectors.length;
        const F = m.endmembers.length;
        if (D === 0) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['detectors'],
            message: 'Spectral unmixing model must have at least one detector',
          });
        }
        if (F === 0) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['endmembers'],
            message: 'Spectral unmixing model must have at least one endmember',
          });
        }
        if (F > D) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['endmembers'],
            message: `Spectral unmixing model is underdetermined (${F} endmembers > ${D} detectors)`,
          });
        }
        if (new Set(m.detectors).size !== D) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['detectors'],
            message: 'Spectral unmixing model contains duplicate detector names',
          });
        }
        if (new Set(m.endmembers).size !== F) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['endmembers'],
            message: 'Spectral unmixing model contains duplicate endmember names',
          });
        }
        if (m.signatures.length !== D || m.signatures.some((row) => row.length !== F)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['signatures'],
            message: `Spectral signatures shape must be ${D}x${F} (detectors x endmembers)`,
          });
        }
        if (m.autofluorescenceSignature && m.autofluorescenceSignature.length !== D) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['autofluorescenceSignature'],
            message: `autofluorescenceSignature length (${m.autofluorescenceSignature.length}) must match detectors (${D})`,
          });
        }
        if (
          m.autofluorescenceSignatures &&
          m.autofluorescenceSignatures.some((sig) => sig.length !== D)
        ) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['autofluorescenceSignatures'],
            message: `Every entry in autofluorescenceSignatures must match detectors length (${D})`,
          });
        }
      }),
  ),
  layouts: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      sampleId: z.string().optional(),
      parentGateId: z.string().nullable(),
      xChannel: z.string(),
      yChannel: z.string().optional(),
      plotType: z.enum(['density', 'contour', 'zebra', 'dot', 'histogram', 'ridge']),
      colormap: z.enum(['viridis', 'turbo', 'plasma', 'magma', 'jet']).optional(),
      xTransform: TransformSpecSchema.optional(),
      yTransform: TransformSpecSchema.optional(),
    }),
  ),
  transforms: z.record(z.string(), TransformSpecSchema),
  provenance: z.array(
    z.object({
      timestamp: z.string(),
      tool: z.string(),
      actor: z.enum(['user', 'cli', 'mcp', 'ai']),
      summary: z.string(),
      params: z.record(z.string(), z.unknown()).optional(),
    }),
  ),
  sampleGates: z.record(z.string(), z.array(GateNodeSchema)).optional(),
  sampleTransforms: z.record(z.string(), z.record(z.string(), TransformSpecSchema)).optional(),
  flowSomCodebooks: z
    .array(
      z.object({
        id: z.string().min(1),
        name: z.string().min(1),
        codebook: z.object({
          schemaVersion: z.literal(1),
          channels: z.array(z.string()),
          stains: z.array(z.string()).optional(),
          compensated: z.boolean().optional(),
          transforms: z.record(z.string(), TransformSpecSchema),
          gridWidth: z.number().int().positive(),
          gridHeight: z.number().int().positive(),
          metaClusterCount: z.number().int().positive(),
          featureMeans: z.array(finiteNumber),
          featureSds: z.array(finiteNumber.nonnegative()),
          codebookWeights: z.array(z.array(finiteNumber)),
          nodeToMetaCluster: z.array(z.number().int().nonnegative()),
          seed: z.number().int(),
          clusterLabels: z.array(z.string()).optional(),
        }),
      }),
    )
    .optional(),
  batchNormModels: z
    .array(
      z.object({
        id: z.string().min(1),
        name: z.string().min(1),
        model: CytoNormModelSchema,
      }),
    )
    .optional(),
  sampleMetadata: z
    .array(
      z.object({
        sampleId: z.string().min(1),
        sampleName: z.string().min(1),
        condition: z.string(),
        donor: z.string().optional(),
        timepoint: z.string().optional(),
        batch: z.string().optional(),
        well: z.string().optional(),
        replicate: finiteNumber.optional(),
      }),
    )
    .optional(),
});

/**
 * Strip legacy `yChannel` keys erroneously emitted on 1D range gates by older
 * Studio builds without mutating the input object. Any other unrecognized key
 * is preserved so strict schema validation still rejects malformed gates.
 */
export function sanitizeLegacyGateNode<T>(gate: T): T {
  if (
    gate &&
    typeof gate === 'object' &&
    !Array.isArray(gate) &&
    (gate as Record<string, unknown>).type === 'range' &&
    Object.prototype.hasOwnProperty.call(gate, 'yChannel')
  ) {
    const { yChannel: _legacyYChannel, ...rest } = gate as Record<string, unknown>;
    return rest as T;
  }
  return gate;
}

function sanitizeLegacyGateArray(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  let changed = false;
  const next = value.map((item) => {
    const clean = sanitizeLegacyGateNode(item);
    if (clean !== item) changed = true;
    return clean;
  });
  return changed ? next : value;
}

function sanitizeLegacySampleGatesMap(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const record = value as Record<string, unknown>;
  let changed = false;
  const next: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(record)) {
    const clean = sanitizeLegacyGateArray(v);
    if (clean !== v) changed = true;
    next[k] = clean;
  }
  return changed ? next : value;
}

function sanitizeLegacyWorkspaceRaw(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const ws = raw as Record<string, unknown>;
  let changed = false;

  const cleanGates = sanitizeLegacyGateArray(ws.gates);
  if (cleanGates !== ws.gates) changed = true;

  const cleanSampleGates = sanitizeLegacySampleGatesMap(ws.sampleGates);
  if (cleanSampleGates !== ws.sampleGates) changed = true;

  let cleanProvenance = ws.provenance;
  if (Array.isArray(ws.provenance)) {
    let provChanged = false;
    const mappedProv = ws.provenance.map((entry) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
      const rec = entry as Record<string, unknown>;
      const params = rec.params;
      if (!params || typeof params !== 'object' || Array.isArray(params)) return entry;
      const paramsRec = params as Record<string, unknown>;
      let paramsChanged = false;
      const nextParams: Record<string, unknown> = { ...paramsRec };

      if (Object.prototype.hasOwnProperty.call(paramsRec, 'sampleGates')) {
        const cleanProvSampleGates = sanitizeLegacySampleGatesMap(paramsRec.sampleGates);
        if (cleanProvSampleGates !== paramsRec.sampleGates) {
          nextParams.sampleGates = cleanProvSampleGates;
          paramsChanged = true;
        }
      }
      if (Object.prototype.hasOwnProperty.call(paramsRec, 'gates')) {
        const cleanProvGates = sanitizeLegacyGateArray(paramsRec.gates);
        if (cleanProvGates !== paramsRec.gates) {
          nextParams.gates = cleanProvGates;
          paramsChanged = true;
        }
      }
      if (Object.prototype.hasOwnProperty.call(paramsRec, 'gate')) {
        const cleanProvGate = sanitizeLegacyGateNode(paramsRec.gate);
        if (cleanProvGate !== paramsRec.gate) {
          nextParams.gate = cleanProvGate;
          paramsChanged = true;
        }
      }
      if (!paramsChanged) return entry;
      provChanged = true;
      return { ...rec, params: nextParams };
    });
    if (provChanged) {
      cleanProvenance = mappedProv;
      changed = true;
    }
  }

  if (!changed) return raw;
  return {
    ...ws,
    ...(Object.prototype.hasOwnProperty.call(ws, 'gates') ? { gates: cleanGates } : {}),
    ...(Object.prototype.hasOwnProperty.call(ws, 'sampleGates') ? { sampleGates: cleanSampleGates } : {}),
    ...(Object.prototype.hasOwnProperty.call(ws, 'provenance') ? { provenance: cleanProvenance } : {}),
  };
}

export function parseWorkspaceJson(input: string | unknown): FlowCytoWorkspace {
  const raw = typeof input === 'string' ? JSON.parse(input) : input;
  return FlowCytoWorkspaceSchema.parse(sanitizeLegacyWorkspaceRaw(raw)) as FlowCytoWorkspace;
}

export function serializeWorkspaceJson(workspace: FlowCytoWorkspace): string {
  const validated = FlowCytoWorkspaceSchema.parse(workspace);
  return (
    JSON.stringify(
      validated,
      (_key, value) => {
        if (value === Infinity) return 'Infinity';
        if (value === -Infinity) return '-Infinity';
        return value;
      },
      2,
    ) + '\n'
  );
}

export function createEmptyWorkspace(name = 'Untitled FlowCyto Workspace'): FlowCytoWorkspace {
  const now = new Date().toISOString();
  return {
    schemaVersion: '1.0.0',
    id: `ws_${Date.now().toString(36)}`,
    name,
    createdAt: now,
    updatedAt: now,
    groups: [{ id: 'all_samples', name: 'All Samples', color: '#0ea5e9' }],
    samples: [],
    gates: [],
    compensationMatrices: [],
    unmixingModels: [],
    layouts: [],
    transforms: {},
    provenance: [],
  };
}

export interface FcsHeaderDiff {
  equal: boolean;
  versionChanged: boolean;
  eventCountDelta: number;
  addedChannels: string[];
  removedChannels: string[];
  changedKeywords: Array<{ key: string; before?: string; after?: string }>;
  spilloverChanged: boolean;
}

/** Semantic structural diff between two FCS datasets (used by `flowcyto diff` and Git diff driver). */
export function diffFcsHeaders(a: FcsDataset, b: FcsDataset): FcsHeaderDiff {
  const aNames = new Set(a.channels.map((c) => c.name));
  const bNames = new Set(b.channels.map((c) => c.name));
  const addedChannels = [...bNames].filter((c) => !aNames.has(c));
  const removedChannels = [...aNames].filter((c) => !bNames.has(c));

  const ignoreOffsetKeys = new Set(['$BEGINDATA', '$ENDDATA', '$BEGINSTEXT', '$ENDSTEXT']);
  const allKeys = new Set([...Object.keys(a.keywords), ...Object.keys(b.keywords)]);
  const changedKeywords: Array<{ key: string; before?: string; after?: string }> = [];
  for (const key of [...allKeys].sort()) {
    if (ignoreOffsetKeys.has(key.toUpperCase())) continue;
    const va = a.keywords[key];
    const vb = b.keywords[key];
    if (va !== vb) {
      changedKeywords.push({ key, before: va, after: vb });
    }
  }

  const spilloverChanged =
    JSON.stringify(a.spillover?.matrix ?? null) !== JSON.stringify(b.spillover?.matrix ?? null);

  const versionChanged = a.version !== b.version;
  const eventCountDelta = b.eventCount - a.eventCount;

  const equal =
    !versionChanged &&
    eventCountDelta === 0 &&
    addedChannels.length === 0 &&
    removedChannels.length === 0 &&
    changedKeywords.length === 0 &&
    !spilloverChanged;

  return {
    equal,
    versionChanged,
    eventCountDelta,
    addedChannels,
    removedChannels,
    changedKeywords,
    spilloverChanged,
  };
}

export interface WorkspaceDiff {
  equal: boolean;
  addedGates: string[];
  removedGates: string[];
  modifiedGates: string[];
  addedSamples: string[];
  removedSamples: string[];
  compensationChanged: boolean;
  unmixingChanged: boolean;
  transformsChanged: string[];
  sampleGatesChanged?: boolean;
  sampleTransformsChanged?: boolean;
}

/** Semantic diff between two `.flowcyto.json` workspaces for reproducible Git review. */
export function diffWorkspaces(a: FlowCytoWorkspace, b: FlowCytoWorkspace): WorkspaceDiff {
  const aGates = new Map(a.gates.map((g) => [g.id, g]));
  const bGates = new Map(b.gates.map((g) => [g.id, g]));

  const addedGates: string[] = [];
  const removedGates: string[] = [];
  const modifiedGates: string[] = [];

  for (const [id, bg] of bGates) {
    const ag = aGates.get(id);
    if (!ag) {
      addedGates.push(id);
    } else if (JSON.stringify(ag) !== JSON.stringify(bg)) {
      modifiedGates.push(id);
    }
  }
  for (const id of aGates.keys()) {
    if (!bGates.has(id)) removedGates.push(id);
  }

  const aSamples = new Set(a.samples.map((s) => s.id));
  const bSamples = new Set(b.samples.map((s) => s.id));
  const addedSamples = [...bSamples].filter((s) => !aSamples.has(s));
  const removedSamples = [...aSamples].filter((s) => !bSamples.has(s));

  const compensationChanged =
    JSON.stringify(a.compensationMatrices) !== JSON.stringify(b.compensationMatrices);
  const unmixingChanged =
    JSON.stringify(a.unmixingModels) !== JSON.stringify(b.unmixingModels);

  const allTx = new Set([...Object.keys(a.transforms), ...Object.keys(b.transforms)]);
  const transformsChanged = [...allTx].filter(
    (k) => JSON.stringify(a.transforms[k]) !== JSON.stringify(b.transforms[k]),
  );

  const sampleGatesChanged =
    JSON.stringify(a.sampleGates ?? null) !== JSON.stringify(b.sampleGates ?? null);
  const sampleTransformsChanged =
    JSON.stringify(a.sampleTransforms ?? null) !== JSON.stringify(b.sampleTransforms ?? null);

  const equal =
    addedGates.length === 0 &&
    removedGates.length === 0 &&
    modifiedGates.length === 0 &&
    addedSamples.length === 0 &&
    removedSamples.length === 0 &&
    !compensationChanged &&
    !unmixingChanged &&
    transformsChanged.length === 0 &&
    !sampleGatesChanged &&
    !sampleTransformsChanged;

  return {
    equal,
    addedGates,
    removedGates,
    modifiedGates,
    addedSamples,
    removedSamples,
    compensationChanged,
    unmixingChanged,
    transformsChanged,
    sampleGatesChanged,
    sampleTransformsChanged,
  };
}
