import { useEffect, useRef, useState } from 'react';
import {
  generateAxisTicks,
  resolveChannelIndex,
  type BooleanGateNode,
  type GateNode,
  type TransformSpec,
} from '@flowcyto/cyto-core';
import { useStudio } from '../store/workspaceStore';
import { num } from './UI';

export function isValidTransform(spec: TransformSpec): boolean {
  try {
    if (spec.type === 'linear') {
      const min = spec.min ?? 0;
      const max = spec.max ?? 262144;
      if (!Number.isFinite(min) || !Number.isFinite(max) || !(min < max)) return false;
    } else if (spec.type === 'log10') {
      const minD = spec.minDecade ?? 0;
      const maxD = spec.maxDecade ?? 5;
      if (!Number.isFinite(minD) || !Number.isFinite(maxD) || !(minD < maxD)) return false;
    } else if (spec.type === 'arcsinh') {
      const min = spec.min ?? -5;
      const max = spec.max ?? 262144;
      if (
        !Number.isFinite(spec.cofactor) ||
        !(spec.cofactor > 0) ||
        !Number.isFinite(min) ||
        !Number.isFinite(max) ||
        !(min < max)
      )
        return false;
    } else if (spec.type === 'logicle' || spec.type === 'hyperlog') {
      const { T, W, M, A } = spec;
      const isHyperlog = spec.type === 'hyperlog';
      const minWOk = isHyperlog ? W > 0 : W >= 0;
      if (
        !Number.isFinite(T) ||
        !(T > 0) ||
        T > 1e12 ||
        !Number.isFinite(M) ||
        !(M > 0) ||
        !Number.isFinite(W) ||
        !minWOk ||
        !Number.isFinite(A)
      )
        return false;
      if (isHyperlog) {
        if (2 * W > M + 1e-9) return false;
        if (A < -W - 1e-9 || A > M - 2 * W + 1e-9) return false;
      } else {
        if (!(2 * W < M - 1e-6)) return false;
        if (A < -W - 1e-9 || A > M - 2 * W - 1e-6) return false;
      }
      if ((M + A) * Math.LN10 > 350) return false;
    }
    generateAxisTicks(spec);
    return true;
  } catch {
    return false;
  }
}

function useOutsideClose(ref: React.RefObject<HTMLDetailsElement | null>) {
  useEffect(() => {
    const onPointerDown = (e: PointerEvent) => {
      const el = ref.current;
      if (!el || !el.open) return;
      if (!(e.target instanceof Node) || !el.contains(e.target)) {
        el.open = false;
      }
    };
    window.addEventListener('pointerdown', onPointerDown);
    return () => window.removeEventListener('pointerdown', onPointerDown);
  }, [ref]);
}

export function AxisScale({ axis, disabled = false }: { axis: 'x' | 'y'; disabled?: boolean }) {
  const { view, data, setView } = useStudio();
  const detailsRef = useRef<HTMLDetailsElement>(null);
  const abortedRef = useRef(false);
  const draggingSliderRef = useRef(false);
  useOutsideClose(detailsRef);

  const key = axis === 'x' ? 'tx' : 'ty',
    spec = view[key],
    label = axis.toUpperCase();
  const rawRange = data.channels[resolveChannelIndex(data, view[axis])]?.range;
  const range = Number.isFinite(rawRange) && rawRange > 0 ? rawRange : 262144;

  const apply = (value: TransformSpec, drag = false) => {
    if (!isValidTransform(value)) return false;
    setView({ ...view, [key]: value }, drag, true);
    return true;
  };
  const choices: Record<TransformSpec['type'], TransformSpec> = {
    linear: { type: 'linear', min: 0, max: range },
    log10: { type: 'log10', minDecade: 0, maxDecade: Math.max(1, Number(Math.log10(range).toFixed(2))) },
    logicle: { type: 'logicle', W: 0.5, T: range, M: 4.5, A: 0 },
    hyperlog: { type: 'hyperlog', W: 0.5, T: range, M: 4.5, A: 0 },
    arcsinh: { type: 'arcsinh', cofactor: 5, min: -5, max: range },
  };
  function field(name: string, value: number, min?: number, max?: number) {
    return (
      <label>
        {name}
        <input
          key={name + value}
          aria-label={label + ' ' + name}
          type="number"
          step="any"
          min={min}
          max={max}
          defaultValue={value}
          onKeyDown={(e) => {
            if (e.key === 'Enter') e.currentTarget.blur();
            else if (e.key === 'Escape') {
              abortedRef.current = true;
              e.currentTarget.value = String(value);
              e.preventDefault();
              e.stopPropagation();
              if (detailsRef.current) detailsRef.current.open = false;
              e.currentTarget.blur();
            }
          }}
          onBlur={(e) => {
            if (abortedRef.current) {
              abortedRef.current = false;
              e.target.value = String(value);
              return;
            }
            const nextVal = e.target.valueAsNumber;
            if (
              e.target.value &&
              e.target.validity.valid &&
              Number.isFinite(nextVal) &&
              apply({ ...spec, [name]: nextVal })
            ) {
              return;
            }
            e.target.value = String(value);
          }}
        />
      </label>
    );
  }
  function rangeField(
    name: string,
    value: number,
    min: number,
    sliderMax: number,
    step: number,
    inputMax?: number,
  ) {
    const safeMax = Math.max(min + step, sliderMax);
    const clampedSlider = Math.min(safeMax, Math.max(min, value));
    return (
      <label className="scaleRow">
        <span>{name}</span>
        <div className="row" style={{ gap: 6 }}>
          <input
            aria-label={label + ' ' + name + ' slider'}
            type="range"
            min={min}
            max={safeMax}
            step={step}
            value={clampedSlider}
            onPointerDown={() => {
              draggingSliderRef.current = true;
            }}
            onChange={(e) => {
              const nextVal = e.target.valueAsNumber;
              if (Number.isFinite(nextVal)) apply({ ...spec, [name]: nextVal }, draggingSliderRef.current);
            }}
            onPointerUp={() => {
              if (draggingSliderRef.current) {
                draggingSliderRef.current = false;
                apply(spec, false);
              }
            }}
            onBlur={() => {
              if (draggingSliderRef.current) {
                draggingSliderRef.current = false;
                apply(spec, false);
              }
            }}
          />
          <input
            key={name + value}
            aria-label={label + ' ' + name}
            type="number"
            step="any"
            min={min}
            max={inputMax}
            defaultValue={value}
            onKeyDown={(e) => {
              if (e.key === 'Enter') e.currentTarget.blur();
              else if (e.key === 'Escape') {
                abortedRef.current = true;
                e.currentTarget.value = String(value);
                e.preventDefault();
                e.stopPropagation();
                if (detailsRef.current) detailsRef.current.open = false;
                e.currentTarget.blur();
              }
            }}
            onBlur={(e) => {
              if (abortedRef.current) {
                abortedRef.current = false;
                e.target.value = String(value);
                return;
              }
              const nextVal = e.target.valueAsNumber;
              if (
                e.target.value &&
                e.target.validity.valid &&
                Number.isFinite(nextVal) &&
                apply({ ...spec, [name]: nextVal })
              ) {
                return;
              }
              e.target.value = String(value);
            }}
          />
        </div>
      </label>
    );
  }
  const shortLabel = {
    linear: 'Lin',
    log10: 'Log',
    logicle: 'Logicle',
    hyperlog: 'Hyperlog',
    arcsinh: 'Asinh',
  }[spec.type];
  const maxLogicleW =
    spec.type === 'hyperlog'
      ? Math.max(0.01, Math.floor(Math.min(spec.M / 2, (spec.M - spec.A) / 2) * 100) / 100)
      : spec.type === 'logicle'
        ? Math.max(0.05, Math.floor((Math.min(spec.M / 2, (spec.M - spec.A) / 2) - 0.05) * 100) / 100)
        : 1;
  return (
    <details
      ref={detailsRef}
      className={'flyout scaleFlyout' + (disabled ? ' disabled' : '')}
      name="studio-popover"
      onToggle={(e) => {
        if (disabled && e.currentTarget.open) e.currentTarget.open = false;
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          e.currentTarget.open = false;
        }
      }}
    >
      <summary
        aria-label={label + ' scale'}
        aria-disabled={disabled || undefined}
        data-testid={'scale-' + axis}
        title={disabled ? 'Y scale unused on 1D plots' : label + ' transform · ' + spec.type}
        onClick={(e) => {
          if (disabled) e.preventDefault();
        }}
      >
        {shortLabel}
      </summary>
      <div className="card">
        <label>
          {label} scale
          <select
            aria-label={label + ' transform'}
            data-testid={axis === 'x' ? 'transform-select' : 'transform-y'}
            value={spec.type}
            onChange={(e) => apply(choices[e.target.value as TransformSpec['type']])}
          >
            <option value="linear">Linear</option>
            <option value="log10">Log10</option>
            <option value="logicle">Logicle</option>
            <option value="hyperlog">Hyperlog</option>
            <option value="arcsinh">Arcsinh</option>
          </select>
        </label>
        {(spec.type === 'logicle' || spec.type === 'hyperlog') && (
          <>
            {rangeField(
              'W',
              spec.W,
              Math.max(spec.type === 'hyperlog' ? 0.01 : 0, -spec.A),
              maxLogicleW,
              spec.type === 'hyperlog' ? 0.01 : 0.05,
              maxLogicleW,
            )}
            {field('T', spec.T, 1e-8, 1e12)}
            {field(
              'M',
              spec.M,
              Math.max(0.5, Number((2 * spec.W + (spec.type === 'hyperlog' ? 0 : 0.1)).toFixed(4))),
              12,
            )}
            {field(
              'A',
              spec.A,
              -spec.W,
              Math.max(
                -spec.W,
                Number((spec.M - 2 * spec.W - (spec.type === 'hyperlog' ? 0 : 0.05)).toFixed(4)),
              ),
            )}
          </>
        )}
        {spec.type === 'arcsinh' && (
          <>
            {rangeField('cofactor', spec.cofactor, 1, 5000, 1, 1e6)}
            {field('min', spec.min ?? -5)}
            {field('max', spec.max ?? range)}
          </>
        )}
        {spec.type === 'linear' && (
          <>
            {field('min', spec.min ?? 0)}
            {field('max', spec.max ?? range)}
          </>
        )}
        {spec.type === 'log10' && (
          <>
            {field('minDecade', spec.minDecade ?? 0, -2, (spec.maxDecade ?? 5) - 0.5)}
            {field('maxDecade', spec.maxDecade ?? Math.max(1, Number(Math.log10(range).toFixed(2))), (spec.minDecade ?? 0) + 0.5, 12)}
          </>
        )}
      </div>
    </details>
  );
}

export function GateInspector() {
  const s = useStudio(),
    { gate, gates } = s;
  const detailsRef = useRef<HTMLDetailsElement>(null);
  const colorInputRef = useRef<HTMLInputElement>(null);
  const colorBeforeRef = useRef<GateNode[] | null>(null);
  const latestGateRef = useRef(gate);
  latestGateRef.current = gate;
  const renameAbortedRef = useRef(false);
  useOutsideClose(detailsRef);

  const [op, setOp] = useState<BooleanGateNode['op']>('AND');
  const [refs, setRefs] = useState<string[]>(gate ? [gate.id] : []);
  const [boolParent, setBoolParent] = useState<string>('auto');

  useEffect(() => {
    if (!detailsRef.current?.open) {
      setRefs(gate ? [gate.id] : []);
      setBoolParent('auto');
    }
  }, [gate?.id]);

  useEffect(() => {
    setRefs((prev) => {
      const next = prev.filter((id) => gates.some((g) => g.id === id));
      return next.length === prev.length ? prev : next;
    });
  }, [gates]);

  useEffect(() => {
    const el = colorInputRef.current;
    if (!el) return;
    const onNativeChange = () => {
      const before = colorBeforeRef.current;
      const g = latestGateRef.current;
      if (before && g) {
        colorBeforeRef.current = null;
        s.edit({ ...g, color: el.value }, true, before);
      }
    };
    el.addEventListener('change', onNativeChange);
    return () => el.removeEventListener('change', onNativeChange);
  }, [gate?.id]);

  const validRefs = refs.filter((id) => gates.some((g) => g.id === id));
  const defaultColor = s.light ? '#be123c' : '#fb7185';
  const colorValue = gate?.color && /^#[0-9a-fA-F]{6}$/.test(gate.color) ? gate.color : defaultColor;

  const commitPendingColor = (nextHex?: string) => {
    const before = colorBeforeRef.current;
    if (before && gate) {
      colorBeforeRef.current = null;
      s.edit({ ...gate, color: nextHex ?? gate.color ?? defaultColor }, true, before);
    }
  };

  if (!gates.length) return null;
  return (
    <details
      ref={detailsRef}
      className="flyout inspector"
      name="studio-popover"
      onToggle={(e) => {
        if (e.currentTarget.open && gate && !validRefs.length) {
          setRefs([gate.id]);
        }
        if (!e.currentTarget.open) commitPendingColor();
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          e.currentTarget.open = false;
        }
      }}
    >
      <summary aria-label="Gate inspector" data-testid="gate-inspector">
        Inspect
      </summary>
      <div className="card">
        {gate && (
          <>
            <div className="row">
              <input
                aria-label="Rename gate"
                key={gate.id + ':' + gate.name}
                defaultValue={gate.name}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') e.currentTarget.blur();
                  else if (e.key === 'Escape') {
                    renameAbortedRef.current = true;
                    e.currentTarget.value = gate.name;
                    e.preventDefault();
                    e.stopPropagation();
                    if (detailsRef.current) detailsRef.current.open = false;
                    e.currentTarget.blur();
                  }
                }}
                onBlur={(e) => {
                  if (renameAbortedRef.current) {
                    renameAbortedRef.current = false;
                    e.target.value = gate.name;
                    return;
                  }
                  const name = e.target.value.trim();
                  if (name && name !== gate.name) s.edit({ ...gate, name }, true, gates);
                  else e.target.value = gate.name;
                }}
              />
              <input
                ref={colorInputRef}
                type="color"
                aria-label="Gate color"
                value={colorValue}
                onPointerDown={() => {
                  if (!colorBeforeRef.current) colorBeforeRef.current = gates;
                }}
                onFocus={() => {
                  if (!colorBeforeRef.current) colorBeforeRef.current = gates;
                }}
                onChange={(e) => {
                  const before = colorBeforeRef.current ?? gates;
                  colorBeforeRef.current = before;
                  s.edit({ ...gate, color: e.target.value }, false, before);
                }}
                onBlur={(e) => commitPendingColor(e.target.value)}
              />
            </div>
            {gate.metadata?.confidence !== undefined && (
              <code title="Uncalibrated heuristic average of channel separation scores (not a statistical probability)">
                {num(100 * gate.metadata.confidence, 1)}% heuristic separation score
              </code>
            )}
            {gate.metadata?.rationale && <p>{gate.metadata.rationale}</p>}
            {gate.type === 'polygon' && <p>Shift-click an edge to insert. Alt-click a vertex to remove.</p>}
            {gate.type === 'quadrant' && <p>Moving or deleting affects the linked quadrants.</p>}
          </>
        )}
        <label>
          Boolean gate
          <select
            aria-label="Boolean operation"
            value={op}
            onChange={(e) => setOp(e.target.value as typeof op)}
          >
            {['AND', 'OR', 'NOT'].map((o) => (
              <option key={o}>{o}</option>
            ))}
          </select>
        </label>
        <label>
          Parent
          <select
            aria-label="Boolean parent population"
            value={boolParent}
            onChange={(e) => setBoolParent(e.target.value)}
          >
            <option value="auto">Auto (shared parent)</option>
            <option value="root">All Events</option>
            {gates
              .filter((g) => !validRefs.includes(g.id))
              .map((g) => (
                <option key={g.id} value={g.id}>
                  {g.name}
                </option>
              ))}
          </select>
        </label>
        <div className="gateChoices">
          {gates.map((g) => (
            <label key={g.id}>
              <input
                type="checkbox"
                checked={validRefs.includes(g.id)}
                onChange={(e) =>
                  setRefs(e.target.checked ? [...validRefs, g.id] : validRefs.filter((r) => r !== g.id))
                }
              />
              {g.name}
            </label>
          ))}
        </div>
        <button
          disabled={validRefs.length < (op === 'NOT' ? 1 : 2)}
          onClick={(e) => {
            const matched = validRefs
              .map((id) => gates.find((g) => g.id === id))
              .filter((g): g is NonNullable<typeof g> => !!g);
            if (matched.length < (op === 'NOT' ? 1 : 2)) return;
            const names = matched.map((g) => g.name);
            const firstParent = matched[0].parentId ?? null;
            const sharedParent = matched.every((g) => (g.parentId ?? null) === firstParent) ? firstParent : null;
            const resolvedParent =
              boolParent === 'auto' ? sharedParent : boolParent === 'root' ? null : boolParent;
            s.add({
              id: 'boolean_' + Date.now(),
              type: 'boolean',
              parentId: resolvedParent,
              op,
              refs: matched.map((g) => g.id),
              name: op === 'NOT' ? 'NOT (' + names.join(' OR ') + ')' : names.join(' ' + op + ' '),
            });
            e.currentTarget.closest('details')!.open = false;
          }}
        >
          Create Boolean gate
        </button>
      </div>
    </details>
  );
}
