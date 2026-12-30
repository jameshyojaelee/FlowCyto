import { sanitizeLegacyGateNode, type GateNode, type QuadrantGateNode } from '@flowcyto/cyto-core';

export function linked(a: GateNode, b: GateNode) {
  return (
    a.type === 'quadrant' &&
    b.type === 'quadrant' &&
    a.parentId === b.parentId &&
    a.xChannel === b.xChannel &&
    a.yChannel === b.yChannel
  );
}

export function replaceGate(before: GateNode[], next: GateNode): GateNode[] {
  const cleanNext = sanitizeLegacyGateNode(next);
  return before.map((g) => {
    if (g.id === cleanNext.id) return cleanNext;
    if (cleanNext.type !== 'quadrant' || !linked(g, cleanNext)) return g;
    const { cx, cy, coordinateSpace, xTransform, yTransform } = cleanNext;
    return { ...g, cx, cy, coordinateSpace, xTransform, yTransform };
  });
}

// A bridge edit may contain just one quadrant. Apply the same constraints as
// an on-canvas edit without changing IDs referenced by other gates.
export function mergeGates(before: GateNode[], incoming: GateNode[]) {
  const cleanIncoming = incoming.map((g) => sanitizeLegacyGateNode(g));
  const ids = new Set(cleanIncoming.map((g) => g.id));
  let merged = [...before.filter((g) => !ids.has(g.id)), ...cleanIncoming];
  for (const next of cleanIncoming) {
    if (next.type !== 'quadrant') continue;
    if (
      merged.some(
        (g) => g.id !== next.id && g.type === 'quadrant' && linked(g, next) && g.region === next.region,
      )
    )
      throw Error('A linked ' + next.region + ' already exists. Edit its existing ID.');
    merged = replaceGate(merged, next);
  }
  return merged;
}
export function partition(g: QuadrantGateNode): QuadrantGateNode[] {
  return (['Q1', 'Q2', 'Q3', 'Q4'] as const).map((region) => ({
    ...g,
    region,
    id: g.id + '_' + region,
    name: 'Quadrant ' + region,
  }));
}

// Allocate tenths by largest remainder. Never hide a missing or overlapping population.
export function quadrantLabels(gates: GateNode[], selected: GateNode, count: (id?: string | null) => number) {
  const siblings = gates.filter((g) => linked(g, selected));
  const n = count(selected.parentId);
  const values = siblings.map((g) => ({
    g,
    exact: (count(g.id) * 1000) / n,
    tenths: Math.floor((count(g.id) * 1000) / n),
  }));
  if (n && siblings.length === 4 && siblings.reduce((a, g) => a + count(g.id), 0) === n) {
    const remaining = 1000 - values.reduce((a, v) => a + v.tenths, 0);
    [...values]
      .sort((a, b) => b.exact - b.tenths - (a.exact - a.tenths))
      .slice(0, remaining)
      .forEach((v) => v.tenths++);
  } else values.forEach((v) => (v.tenths = Math.round(v.exact)));
  return values.map(({ g, tenths }) => ({ g, label: n ? (tenths / 10).toFixed(1) + '%' : '—' }));
}
