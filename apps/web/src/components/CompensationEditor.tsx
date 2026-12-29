import { useState, useRef, useEffect } from 'react';
import { paint } from './plots/CytoPlot';
import {
  buildCompensationMatrix,
  type CompensationMatrix,
  defaultTransformForChannel,
  resolveChannelIndex,
} from '@flowcyto/cyto-core';
import { getState } from '../store/windowManager';
import { useStudio } from '../store/workspaceStore';
import { run, useResult } from '../store/compute';
import { HelpTip, num } from './UI';
import type { jobs } from '../workers/engine';

export function CompensationEditor() {
  const s = useStudio(),
    { study } = s;
  const embeddedModel = !study.model ? s.sample.raw.spectralModel : undefined;
  const model = study.model ?? embeddedModel;
  const [spread, toggle] = useState(false);
  let comp: CompensationMatrix | undefined = study.comp;
  let compError: string | undefined;
  if (!model && !comp && s.sample.raw.spillover) {
    try {
      comp = buildCompensationMatrix(s.sample.raw.spillover);
    } catch (e) {
      compError = e instanceof Error ? e.message : String(e);
    }
  }
  const rawSpillover = !model && !comp && compError ? s.sample.raw.spillover : undefined;
  const hasSingleStainControls = study.samples.some((sm) => sm.role === 'single_stain');
  const hasAfSignature = Boolean(
    model &&
      (model.includeAutofluorescence ||
        model.autofluorescenceSignature?.length === model.detectors.length ||
        (model.autofluorescenceSignatures && model.autofluorescenceSignatures.length > 0)),
  );
  const canToggleAf = Boolean(model && (hasSingleStainControls || hasAfSignature));
  const ssm = useResult(
    async () => (spread && comp ? (comp.ssm ?? (await run('ssm', study, comp))) : undefined),
    [study, spread],
  );
  const update = (action: Parameters<typeof jobs.correct>[1]) =>
    s.task(async () => {
      const origin = study;
      const next = await run('correct', origin, action);
      if (getState().study !== origin) return;
      s.setStudy(next);
      s.notify('Recomputed from raw events');
    });
  const [pair, setPair] = useState<string[]>(() => comp?.channels.slice(0, 2) ?? []);
  useEffect(() => {
    if (comp?.channels?.length && (!pair.length || !pair.every((ch) => comp.channels.includes(ch)))) {
      setPair(comp.channels.slice(0, 2));
    }
  }, [comp?.channels.join('|')]);
  const rows = model?.detectors ?? comp?.channels ?? rawSpillover?.channels,
    cols = model?.endmembers ?? comp?.channels ?? rawSpillover?.channels;
  const values = model?.signatures ?? (spread ? ssm.value : (comp?.spillover ?? rawSpillover?.matrix));
  const edit = (i: number, j: number, value: string) => {
    if (!value.trim() || !Number.isFinite(Number(value)) || !values) return;
    const matrix = values.map((r) => [...r]);
    matrix[i][j] = Number(value);
    if (model) update({ ...model, signatures: matrix });
    else if (comp) update({ ...comp, spillover: matrix });
    else if (rawSpillover) {
      update({
        id: 'comp_manual_' + Date.now(),
        name: 'Edited Spillover',
        channels: [...rawSpillover.channels],
        spillover: matrix,
        inverse: matrix,
        conditionNumber: 1,
      });
    }
  };
  const resetToIdentity = () => {
    const ch = comp?.channels ?? rawSpillover?.channels;
    if (!ch) return;
    const eye = ch.map((_, i) => ch.map((__, j) => (i === j ? 1 : 0)));
    update({
      id: 'comp_identity_' + Date.now(),
      name: 'Identity Compensation',
      channels: [...ch],
      spillover: eye,
      inverse: eye,
      conditionNumber: 1,
    });
  };
  return (
    <div className="page">
      <div className="row spread">
        <div>
          <div className="row" style={{ gap: 6 }}>
            <h1>{model ? 'Spectral unmixing' : 'Compensation'}</h1>
            <HelpTip
              align="left"
              label={model ? 'Spectral unmixing' : 'Spillover & SSM'}
              text={
                model
                  ? 'Compare OLS, WLS, and NNLS spectral unmixing solvers with optional Autofluorescence (AF) extraction.'
                  : 'Edit spillover coefficients directly, auto-compute from single-stain + unstained controls, and inspect the Spillover Spreading Matrix (SSM).'
              }
            />
          </div>
          <p className="tabSubtitle">
            {model
              ? 'Switch OLS/WLS/NNLS spectral solvers, toggle Autofluorescence extraction, or inspect detector signatures.'
              : 'Review or edit fluorescence spillover, auto-compute from single-stain controls, and inspect spreading error (SSM).'}
          </p>
        </div>
        {rows && (
          <button className="primary" data-testid="auto-compensate" onClick={() => update('auto')}>
            Auto-Compute from Controls
          </button>
        )}
      </div>
      {!rows || !cols ? (
        <p>
          No matrix is attached to this sample. Open the PBMC or Aurora fixture, or import a compatible
          compensation matrix.
        </p>
      ) : (
        <>
          <div className="row wrap">
            {model ? (
              <>
                {(['ols', 'wls', 'nnls'] as const).map((solver) => (
                  <button
                    key={solver}
                    data-testid={'solver-' + solver}
                    className={solver === model.method ? 'active' : ''}
                    onClick={() => update({ ...model, method: solver })}
                  >
                    {solver.toUpperCase()}
                  </button>
                ))}
                <label
                  title={
                    canToggleAf
                      ? 'Include or exclude Autofluorescence signature during spectral unmixing'
                      : 'Autofluorescence extraction requires single-stain + unstained controls or an embedded AF signature'
                  }
                >
                  <input
                    data-testid="af-toggle"
                    type="checkbox"
                    disabled={!canToggleAf}
                    checked={model.includeAutofluorescence}
                    onChange={(e) => update({ af: e.target.checked, solver: model.method })}
                  />
                  Autofluorescence Extraction
                </label>
                {embeddedModel && !study.model && (
                  <button className="primary" onClick={() => update(embeddedModel)}>
                    Apply embedded spectral model
                  </button>
                )}
                <code>
                  Mean RMS residual{' '}
                  {Number.isFinite(s.sample.residual) ? num(s.sample.residual!, 2) : 'n/a'}
                </code>
              </>
            ) : (
              <>
                <button className={!spread ? 'active' : ''} onClick={() => toggle(false)}>
                  Spillover
                </button>
                <button
                  data-testid="ssm"
                  className={spread ? 'active' : ''}
                  disabled={!comp}
                  onClick={() => toggle(true)}
                >
                  Spillover Spreading Matrix (SSM)
                </button>
                {!study.comp && comp && <button onClick={() => update(comp)}>Apply embedded matrix</button>}
                {compError && (
                  <button data-testid="reset-identity" onClick={resetToIdentity}>
                    Reset to Identity
                  </button>
                )}
              </>
            )}
            <code>
              Condition number {model || comp ? num((model ?? comp)!.conditionNumber, 2) : 'Singular'}
            </code>
          </div>
          {compError && (
            <p className="warn" role="alert" data-testid="comp-error">
              Embedded spillover matrix is invalid or singular ({compError}). Edit values below or reset to
              identity.
            </p>
          )}
          {!model && comp && comp.channels.length > 1 && (
            <Preview key={comp.channels.join('|')} comp={comp} pair={pair} set={setPair} />
          )}
          <div className={'matrixLayout ' + (model ? 'spectral' : '')}>
            <section className="card blockPanel">
              <h2>{model ? 'Reference signatures' : spread ? 'Spread' : 'Spillover coefficients'}</h2>
              <p>
                {model ? 'Detector × endmember' : 'Source × detector'} ·{' '}
                {spread ? 'read only' : 'edit a cell and press Enter to recompute'}
              </p>
              <div className="tableScroll">
                {ssm.error ?? (
                  <table className="matrix">
                    <thead>
                      <tr>
                        <th />
                        {cols.map((k) => (
                          <th key={k}>{k === 'Autofluorescence' ? 'AF' : k}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {values?.map((row, i) => (
                        <tr key={i}>
                          <th>{rows[i]}</th>
                          {row.map((val, j) => (
                            <td
                              key={j}
                              onClick={() => {
                                if (!model && comp && rows[i] !== cols[j] && comp.channels.includes(rows[i]) && comp.channels.includes(cols[j])) {
                                  setPair([rows[i], cols[j]]);
                                }
                              }}
                              style={{
                                background:
                                  'color-mix(in srgb, var(--ink) ' +
                                  Math.min(28, 2 + Math.sqrt(Math.abs(val)) * 26) +
                                  '%, transparent)',
                              }}
                            >
                              {spread ? (
                                num(val, 3)
                              ) : (
                                <input
                                  aria-label={rows[i] + ' to ' + cols[j]}
                                  key={val}
                                  defaultValue={+val.toFixed(5)}
                                  onKeyDown={(e) => {
                                    if (e.key === 'Enter') e.currentTarget.blur();
                                  }}
                                  onBlur={(e) => {
                                    const a = e.target.value;
                                    e.target.value = String(+val.toFixed(5));
                                    if (a !== e.target.value) edit(i, j, a);
                                  }}
                                />
                              )}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            </section>
            {model && (() => {
              const detectorCount = rows.length;
              const svgWidth = detectorCount > 24 ? 720 : 420;
              const svgHeight = 300;
              const padLeft = 20;
              const padRight = 20;
              const plotW = svgWidth - padLeft - padRight;
              const xAt = (i: number) =>
                detectorCount <= 1 ? svgWidth / 2 : padLeft + (i / (detectorCount - 1)) * plotW;
              let maxSig = 1;
              for (const row of model.signatures) {
                for (const val of row) {
                  if (Number.isFinite(val) && val > maxSig) maxSig = val;
                }
              }
              const yAt = (val: number) => {
                const norm = Number.isFinite(val) ? Math.max(-0.05, Math.min(1.05, val / maxSig)) : 0;
                return 257 - 231 * norm;
              };
              const labelStep = Math.max(1, Math.ceil(detectorCount / 16));
              return (
                <section className="card blockPanel">
                  <h2>
                    Emission signatures ({detectorCount} detectors × {cols.length} endmembers)
                  </h2>
                  <svg viewBox={`0 0 ${svgWidth} ${svgHeight}`} width="100%">
                    {cols.map((k, j) => (
                      <polyline
                        key={k}
                        fill="none"
                        stroke={spectralColor(j)}
                        strokeWidth={detectorCount > 32 ? '1.8' : '2.5'}
                        points={model.signatures
                          .map((r, i) => [xAt(i).toFixed(1), yAt(r[j]).toFixed(1)].join(','))
                          .join(' ')}
                      />
                    ))}
                    {rows.map((k, i) => {
                      const showLabel =
                        i % labelStep === 0 || (i === detectorCount - 1 && detectorCount - 1 - Math.floor((detectorCount - 1) / labelStep) * labelStep >= Math.ceil(labelStep / 2));
                      if (!showLabel) return null;
                      return (
                        <text
                          key={k}
                          x={xAt(i)}
                          y="279"
                          fontSize="9"
                          textAnchor="middle"
                          fill="currentColor"
                        >
                          {k.split('-')[0].split(' ')[0]}
                        </text>
                      );
                    })}
                  </svg>
                  <div className="row wrap">
                    {cols.map((k, j) => (
                      <b key={k} style={{ color: spectralColor(j) }}>
                        {k}
                      </b>
                    ))}
                  </div>
                </section>
              );
            })()}
          </div>
        </>
      )}
    </div>
  );
}
const SPECTRAL_COLORS = [
  '#0072b2',
  '#d55e00',
  '#009e73',
  '#cc79a7',
  '#e69f00',
  '#56b4e9',
  '#8b68ad',
  '#b57025',
  '#c5516a',
  '#37836d',
  '#66a61e',
  '#636363',
];
export const spectralColor = (index: number) => SPECTRAL_COLORS[index % SPECTRAL_COLORS.length];
function Preview({
  comp,
  pair,
  set,
}: {
  comp: CompensationMatrix;
  pair: string[];
  set: (pair: string[]) => void;
}) {
  const s = useStudio(),
    ds = s.sample.raw;
  const activePair = pair.length === 2 ? pair : comp.channels.slice(0, 2);
  const [x, y] = activePair;
  const transform = (n: string) =>
    defaultTransformForChannel(ds.channels[resolveChannelIndex(ds, n)] ?? ds.channels[0], ds.modality);
  const view = { x, y, tx: transform(x), ty: transform(y), type: 'density' as const };
  const a = useRef<HTMLCanvasElement>(null),
    b = useRef<HTMLCanvasElement>(null);
  const { value, error } = useResult(
    () => run('preview', ds, comp, view, s.root),
    [ds, JSON.stringify(comp.spillover), x, y, s.root],
  );
  useEffect(() => {
    if (value && a.current && b.current) {
      paint(a.current, value[0], s.lut, view, s.light);
      paint(b.current, value[1], s.lut, view, s.light);
    }
  }, [value, s.lut, s.light]);
  return (
    <section className="card blockPanel previewPair" data-testid="comp-preview">
      <div>
        <h2>Compensation preview</h2>
        <p>
          {s.sample.name} · {s.exclude ? 'QC retained' : 'All events'}
        </p>
        {['X', 'Y'].map((axis, i) => (
          <label key={axis}>
            {axis}
            <select
              aria-label={'Preview ' + axis}
              value={activePair[i]}
              onChange={(e) =>
                set(activePair.map((v, j) => (j === i ? e.target.value : v === e.target.value ? activePair[i] : v)))
              }
            >
              {comp.channels.map((c) => (
                <option key={c}>{c}</option>
              ))}
            </select>
          </label>
        ))}
      </div>
      {error ?? (
        <>
          <figure>
            Before
            <canvas aria-label="Before compensation" ref={a} />
          </figure>
          <figure>
            After
            <canvas aria-label="After compensation" ref={b} />
          </figure>
        </>
      )}
    </section>
  );
}
