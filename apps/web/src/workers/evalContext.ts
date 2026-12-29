import type {
  CompensationMatrix,
  FcsDataset,
  SpectralUnmixingModel,
} from '@flowcyto/cyto-core';

export interface EvalContext {
  compensationMatrices?: readonly CompensationMatrix[];
  unmixingModels?: readonly SpectralUnmixingModel[];
  uncompensatedDataset?: FcsDataset;
}

const datasetEvalContexts = new WeakMap<FcsDataset, EvalContext>();

export function registerEvalContext(dataset: FcsDataset, ctx: EvalContext): void {
  datasetEvalContexts.set(dataset, ctx);
}

export function resolveEvalContext(
  dataset: FcsDataset,
  explicit?: EvalContext,
): EvalContext | undefined {
  const registered = datasetEvalContexts.get(dataset);
  if (!explicit) return registered;
  if (!registered) return explicit;
  return {
    compensationMatrices: explicit.compensationMatrices ?? registered.compensationMatrices,
    unmixingModels: explicit.unmixingModels ?? registered.unmixingModels,
    uncompensatedDataset: explicit.uncompensatedDataset ?? registered.uncompensatedDataset,
  };
}
