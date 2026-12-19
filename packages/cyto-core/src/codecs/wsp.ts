import type {
  BooleanGateNode,
  GateNode,
  SpilloverMatrixData,
  TransformSpec,
  WorkspaceGroup,
} from '../types.js';
import {
  fasinhAToMin,
  fasinhCofactorToM,
  fasinhMinToA,
  fasinhMToCofactor,
  logicleWToFlowJoWidth,
  normalizeLogicleParams,
  parseGatingMlGateNode,
  serializeGatingMlGate,
} from './gatingml.js';
import {
  escapeXml,
  findChild,
  findChildren,
  findDescendants,
  getAttr,
  parseXml,
  type XmlNode,
} from './xml.js';

export interface WspSampleEntry {
  sampleId: string;
  name: string;
  uri: string;
  groupId?: string;
  spilloverMatrixId?: string;
  gates: GateNode[];
  spillover?: SpilloverMatrixData;
  transforms: Record<string, TransformSpec>;
}

export interface WspWorkspaceData {
  version: string;
  samples: WspSampleEntry[];
  /** Groups parsed from FlowJo <Groups>/<GroupNode> */
  groups?: WorkspaceGroup[];
  /** Convenience flattened gates from primary populated sample */
  gates: GateNode[];
  /** Convenience spillover matrices discovered in workspace */
  spilloverMatrices: Array<{ id: string; name: string; spillover: SpilloverMatrixData }>;
  transforms: Record<string, TransformSpec>;
  /** Non-fatal migration/parsing advisories */
  warnings?: string[];
}

function serializeSpilloverMatrixXml(
  id: string,
  name: string,
  spill: SpilloverMatrixData,
  indent = '      ',
): string {
  const rows: string[] = [];
  for (let r = 0; r < spill.channels.length; r++) {
    const ch = escapeXml(spill.channels[r]);
    const coeffs = spill.channels
      .map(
        (det, c) =>
          `${indent}    <transforms:coefficient data-type:parameter="${escapeXml(det)}" transforms:value="${spill.matrix[r][c]}"/>`,
      )
      .join('\n');
    rows.push(
      `${indent}  <transforms:spillover data-type:parameter="${ch}">\n${coeffs}\n${indent}  </transforms:spillover>`,
    );
  }
  return `${indent}<transforms:spilloverMatrix spectral="0" prefix="Comp-" name="${escapeXml(name)}" editable="1" id="${escapeXml(id)}">
${indent}  <data-type:parameters>
${spill.channels.map((c) => `${indent}    <data-type:parameter data-type:name="${escapeXml(c)}"/>`).join('\n')}
${indent}  </data-type:parameters>
${rows.join('\n')}
${indent}</transforms:spilloverMatrix>`;
}

function serializeWspTransforms(
  transforms: Record<string, TransformSpec>,
  indent = '      ',
): string {
  const entries = Object.entries(transforms);
  if (entries.length === 0) return '';
  const items = entries.map(([ch, spec]) => {
    const paramXml = `<data-type:parameter data-type:name="${escapeXml(ch)}"/>`;
    switch (spec.type) {
      case 'logicle': {
        const widthBasis = logicleWToFlowJoWidth(spec.T, spec.W, spec.M);
        return `${indent}  <transforms:biex transforms:length="256" transforms:maxRange="${spec.T}" transforms:neg="${spec.A}" transforms:width="${widthBasis}" transforms:pos="${spec.M}">${paramXml}</transforms:biex>`;
      }
      case 'arcsinh': {
        const T = spec.max ?? 10000;
        const M = fasinhCofactorToM(T, spec.cofactor);
        const A = fasinhMinToA(spec.cofactor, spec.min);
        return `${indent}  <transforms:fasinh transforms:T="${T}" transforms:M="${M}" transforms:A="${A}">${paramXml}</transforms:fasinh>`;
      }
      case 'linear':
        return `${indent}  <transforms:linear transforms:minRange="${spec.min ?? 0}" transforms:maxRange="${spec.max ?? 262144}">${paramXml}</transforms:linear>`;
      case 'log10': {
        const minDec = spec.minDecade ?? 0;
        const maxDec = spec.maxDecade ?? 5.5;
        const offset = Math.pow(10, minDec);
        return `${indent}  <transforms:log transforms:offset="${offset}" transforms:decades="${maxDec - minDec}">${paramXml}</transforms:log>`;
      }
    }
  });
  return `${indent}<Transformations>\n${items.join('\n')}\n${indent}</Transformations>`;
}

function validateAcyclicParents(gates: readonly GateNode[]): void {
  const byId = new Map<string, GateNode>();
  for (const g of gates) {
    byId.set(g.id, g);
  }
  const state = new Map<string, 1 | 2>(); // 1 = visiting, 2 = visited
  for (const g of gates) {
    let cur: GateNode | undefined = g;
    const trail: string[] = [];
    while (cur) {
      const st = state.get(cur.id);
      if (st === 1) {
        throw new Error(`Cannot serialize cyclic gate hierarchy in writeWsp: cycle involving "${cur.id}"`);
      }
      if (st === 2) break;
      state.set(cur.id, 1);
      trail.push(cur.id);
      cur = cur.parentId ? byId.get(cur.parentId) : undefined;
    }
    for (const id of trail) state.set(id, 2);
  }
}

function renderPopulationTree(
  gates: readonly GateNode[],
  parentId: string | null,
  indent: string,
  visited: Set<string>,
  knownIds: Set<string>,
  transforms?: Record<string, TransformSpec>,
): string {
  const children = gates.filter((g) => {
    if (visited.has(g.id)) return false;
    const normParent = !g.parentId || g.parentId === 'root' ? null : g.parentId;
    if (parentId === null) {
      // Include root gates AND orphan gates whose parentId does not exist in `gates`
      return normParent === null || !knownIds.has(normParent);
    }
    return normParent === parentId;
  });
  if (children.length === 0) return '';
  const blocks = children.map((g) => {
    visited.add(g.id);
    const sub = renderPopulationTree(gates, g.id, indent + '    ', visited, knownIds, transforms);
    const subXml = sub ? `\n${indent}  <Subpopulations>\n${sub}\n${indent}  </Subpopulations>` : '';
    const gateInner = serializeGatingMlGate(g, indent + '    ', { transforms, mode: 'wsp' });
    return `${indent}<Population name="${escapeXml(g.name)}" annotation="" owningGroup="" expanded="1" sortPriority="10">
${indent}  <Graph smoothing="0" backColor="#ffffff" foreColor="#000000" type="Pseudocolor" fast="1"/>
${indent}  <Gate gating:id="${escapeXml(g.id)}"${g.parentId ? ` gating:parent_id="${escapeXml(g.parentId)}"` : ''}>
${gateInner}
${indent}  </Gate>${subXml}
${indent}</Population>`;
  });
  return blocks.join('\n');
}

/**
 * Serialize samples, gates, spillover matrices, and transforms into a FlowJo-compatible `.wsp` XML file.
 * Display-space gates are inverse-transformed to raw FCS coordinates whenever channel transforms are provided.
 */
export function writeWsp(options: {
  samples: Array<{
    sampleId?: string;
    name: string;
    uri?: string;
    gates: readonly GateNode[];
    spillover?: SpilloverMatrixData;
    transforms?: Record<string, TransformSpec>;
  }>;
}): string {
  const sampleBlocks = options.samples.map((s, idx) => {
    const sid = s.sampleId ?? String(idx + 1);
    const uri = s.uri ?? `file:///${s.name}`;
    const spillXml = s.spillover
      ? serializeSpilloverMatrixXml(`comp_${sid}`, `${s.name} Matrix`, s.spillover, '      ')
      : '';
    const txXml = s.transforms ? serializeWspTransforms(s.transforms, '      ') : '';
    validateAcyclicParents(s.gates);
    const knownIds = new Set(s.gates.map((g) => g.id));
    const popTree = renderPopulationTree(
      s.gates,
      null,
      '          ',
      new Set<string>(),
      knownIds,
      s.transforms,
    );
    const subpops = popTree ? `\n        <Subpopulations>\n${popTree}\n        </Subpopulations>` : '';

    return `    <Sample>
      <DataSet uri="${escapeXml(uri)}" sampleID="${escapeXml(sid)}"/>
${spillXml}
${txXml}
      <SampleNode name="${escapeXml(s.name)}" sampleID="${escapeXml(sid)}" expanded="1">${subpops}
      </SampleNode>
    </Sample>`;
  });

  const modDate = new Date().toISOString();
  return `<?xml version="1.0" encoding="UTF-8"?>
<Workspace version="20.0" modDate="${escapeXml(modDate)}" flowJoVersion="10.10.0"
  xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
  xmlns:gating="http://www.isac-net.org/std/Gating-ML/v2.0/gating"
  xmlns:transforms="http://www.isac-net.org/std/Gating-ML/v2.0/transformations"
  xmlns:data-type="http://www.isac-net.org/std/Gating-ML/v2.0/datatypes"
  xmlns:flowcyto="https://flowcyto.org/ns/1.0">
  <SampleList>
${sampleBlocks.join('\n')}
  </SampleList>
</Workspace>
`;
}

/**
 * Parse a FlowJo v9 <CompensationMatrix> element (<Channel name="..."><ChannelValue name="..." value="..."/>).
 */
export function parseFlowJoV9CompensationMatrixNode(node: XmlNode): {
  id: string;
  name: string;
  spillover: SpilloverMatrixData;
} | undefined {
  const name = getAttr(node, 'name') ?? getAttr(node, 'id') ?? 'fj9_comp';
  const id = getAttr(node, 'id') ?? name;
  const channelNodes = findChildren(node, 'Channel');
  if (channelNodes.length === 0) return undefined;

  const channels: string[] = [];
  for (const chNode of channelNodes) {
    const chName = (getAttr(chNode, 'name') ?? '').trim();
    if (chName) channels.push(chName);
  }
  if (channels.length === 0) return undefined;

  const colIndex = new Map(channels.map((c, i) => [c, i]));
  const n = channels.length;
  const matrix: number[][] = Array.from({ length: n }, (_, r) =>
    Array.from({ length: n }, (_, c) => (r === c ? 1 : 0)),
  );

  channelNodes.forEach((chNode, rIdx) => {
    if (rIdx >= n) return;
    for (const valNode of findChildren(chNode, 'ChannelValue')) {
      const target = (getAttr(valNode, 'name') ?? '').trim();
      const rawVal = Number.parseFloat(getAttr(valNode, 'value') ?? '0');
      const cIdx = colIndex.get(target);
      if (cIdx !== undefined && Number.isFinite(rawVal)) {
        matrix[rIdx][cIdx] = rawVal;
      }
    }
  });

  return {
    id,
    name,
    spillover: { channels, matrix, sourceKeyword: 'imported' },
  };
}

function parseSpilloverMatrixNode(node: XmlNode): {
  id: string;
  name: string;
  spillover: SpilloverMatrixData;
} | undefined {
  const id = getAttr(node, 'id') ?? 'wsp_comp';
  const name = getAttr(node, 'name') ?? id;
  const rows = findChildren(node, 'spillover');
  if (rows.length === 0) return undefined;

  const channels = rows.map((r) => getAttr(r, 'parameter') ?? '');
  const colIndex = new Map(channels.map((c, i) => [c, i]));
  const n = channels.length;
  const matrix: number[][] = Array.from({ length: n }, (_, r) =>
    Array.from({ length: n }, (_, c) => (r === c ? 1 : 0)),
  );

  rows.forEach((rowNode, rIdx) => {
    for (const coeff of findChildren(rowNode, 'coefficient')) {
      const param = getAttr(coeff, 'parameter') ?? '';
      const val = Number.parseFloat(getAttr(coeff, 'value') ?? '0');
      const cIdx = colIndex.get(param);
      if (cIdx !== undefined && Number.isFinite(val)) {
        matrix[rIdx][cIdx] = val;
      }
    }
  });

  return {
    id,
    name,
    spillover: { channels, matrix, sourceKeyword: 'imported' },
  };
}

function parseWspTransforms(txRoot: XmlNode | undefined): Record<string, TransformSpec> {
  const out: Record<string, TransformSpec> = Object.create(null);
  if (!txRoot) return out;

  for (const child of txRoot.children) {
    const paramNode = findChild(child, 'parameter');
    const ch = paramNode ? getAttr(paramNode, 'name') ?? '' : '';
    if (!ch) continue;
    const tag = child.localName.toLowerCase();
    if (tag === 'biex' || tag === 'logicle') {
      const norm = normalizeLogicleParams(
        Number.parseFloat(getAttr(child, 'maxRange') ?? getAttr(child, 'T') ?? '262144'),
        Number.parseFloat(getAttr(child, 'width') ?? getAttr(child, 'W') ?? '0.5'),
        Number.parseFloat(getAttr(child, 'pos') ?? getAttr(child, 'M') ?? '4.5'),
        Number.parseFloat(getAttr(child, 'neg') ?? getAttr(child, 'A') ?? '0'),
      );
      out[ch] = {
        type: 'logicle',
        ...norm,
      };
    } else if (tag === 'fasinh' || tag === 'arcsinh') {
      const rawT = Number.parseFloat(getAttr(child, 'T') ?? '10000');
      const T = Number.isFinite(rawT) && rawT > 0 ? rawT : 10000;
      const rawA = Number.parseFloat(getAttr(child, 'A') ?? '0');
      const A = Number.isFinite(rawA) && rawA >= 0 ? rawA : 0;
      const explicitCf = getAttr(child, 'cofactor');
      const rawM = getAttr(child, 'M');
      let cofactor: number;
      if (explicitCf !== undefined) {
        const rawCf = Number.parseFloat(explicitCf);
        cofactor = Number.isFinite(rawCf) && rawCf > 0 ? rawCf : 5;
      } else if (rawM !== undefined) {
        const parsedM = Number.parseFloat(rawM);
        const M = Number.isFinite(parsedM) && parsedM > 0 ? parsedM : 4.5;
        cofactor = fasinhMToCofactor(T, M);
      } else {
        cofactor = 5;
      }
      const safeCf = Number.isFinite(cofactor) && cofactor > 0 ? cofactor : 5;
      out[ch] = {
        type: 'arcsinh',
        cofactor: safeCf,
        min: fasinhAToMin(safeCf, A),
        max: T,
      };
    } else if (tag === 'linear' || tag === 'flin') {
      const minRangeAttr = getAttr(child, 'minRange');
      const aAttr = getAttr(child, 'A');
      let min = 0;
      if (minRangeAttr !== undefined) {
        const rawMin = Number.parseFloat(minRangeAttr);
        min = Number.isFinite(rawMin) ? rawMin : 0;
      } else if (aAttr !== undefined) {
        // Gating-ML 2.0 flin uses x_min = -A
        const rawA = Number.parseFloat(aAttr);
        min = Number.isFinite(rawA) ? (rawA === 0 ? 0 : -rawA) : 0;
      }
      const rawMax = Number.parseFloat(getAttr(child, 'maxRange') ?? getAttr(child, 'T') ?? '262144');
      const max = Number.isFinite(rawMax) && rawMax > min ? rawMax : Math.max(min + 1, 262144);
      const gainAttr = getAttr(child, 'gain');
      const parsedGain = gainAttr !== undefined ? Number.parseFloat(gainAttr) : NaN;
      const gain = Number.isFinite(parsedGain) && parsedGain > 0 ? parsedGain : undefined;
      out[ch] = {
        type: 'linear',
        min,
        max,
        ...(gain !== undefined ? { gain } : {}),
      };
    } else if (tag === 'log' || tag === 'flog') {
      const rawTAttr = getAttr(child, 'T');
      if (
        rawTAttr !== undefined ||
        (tag === 'flog' && getAttr(child, 'offset') === undefined && getAttr(child, 'decades') === undefined)
      ) {
        const rawT = Number.parseFloat(rawTAttr ?? '262144');
        const T = Number.isFinite(rawT) && rawT > 0 ? rawT : 262144;
        const rawM = Number.parseFloat(getAttr(child, 'M') ?? getAttr(child, 'decades') ?? '4.5');
        const M = Number.isFinite(rawM) && rawM > 0 ? rawM : 4.5;
        const maxD = Math.log10(T);
        out[ch] = {
          type: 'log10',
          minDecade: maxD - M,
          maxDecade: maxD,
        };
      } else {
        // FlowJo <transforms:log offset="1" decades="4.5"> stores linear floor offset (e.g. 1 = 10^0, 10 = 10^1)
        const rawOffset = Number.parseFloat(getAttr(child, 'offset') ?? '1');
        const minDecade = Number.isFinite(rawOffset) && rawOffset > 0 ? Math.log10(rawOffset) : 0;
        const rawDecades = Number.parseFloat(getAttr(child, 'decades') ?? getAttr(child, 'M') ?? '4.5');
        const decades = Number.isFinite(rawDecades) && rawDecades > 0 ? rawDecades : 4.5;
        out[ch] = {
          type: 'log10',
          minDecade,
          maxDecade: minDecade + decades,
        };
      }
    }
  }
  return out;
}

interface PopulationParseContext {
  out: GateNode[];
  usedIds: Set<string>;
  pathToId: Map<string, string>;
  nameToId: Map<string, string>;
  nameCounts: Map<string, number>;
  innerIdAlias: Map<string, string>;
  pendingBoolNodes: Array<{ gate: BooleanGateNode; rawRefs: string[]; parentPath: string }>;
  transforms?: Record<string, TransformSpec>;
  warnings?: string[];
  unsupportedV9Tags?: Set<string>;
}

function registerName(ctx: PopulationParseContext, name: string, id: string): void {
  const prevCount = ctx.nameCounts.get(name) ?? 0;
  ctx.nameCounts.set(name, prevCount + 1);
  if (prevCount === 0) {
    ctx.nameToId.set(name, id);
  }
}

function ensureUniqueGateId(baseId: string, usedIds: Set<string>): string {
  if (!usedIds.has(baseId)) {
    usedIds.add(baseId);
    return baseId;
  }
  let n = 2;
  while (usedIds.has(`${baseId}_${n}`)) n++;
  const unique = `${baseId}_${n}`;
  usedIds.add(unique);
  return unique;
}

function normalizeRelativePath(parentPath: string, rawPath: string): string {
  const segs = rawPath.startsWith('/')
    ? []
    : parentPath
      ? parentPath.split('/').filter(Boolean)
      : [];
  for (const part of rawPath.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      segs.pop();
    } else {
      segs.push(part);
    }
  }
  return segs.join('/');
}

function validateWspGateGraph(gates: readonly GateNode[]): void {
  const byId = new Map<string, GateNode>();
  for (const g of gates) {
    byId.set(g.id, g);
  }
  // Ensure every boolean gate has valid non-empty references pointing to existing gates
  for (const g of gates) {
    if (g.type === 'boolean') {
      if (g.refs.length === 0) {
        throw new Error(`Invalid WSP boolean gate "${g.name}" (${g.id}): missing references`);
      }
      for (const ref of g.refs) {
        if (ref === g.id) {
          throw new Error(`Cycle detected in WSP boolean gate "${g.name}" (${g.id}): self-reference`);
        }
        if (!byId.has(ref)) {
          throw new Error(
            `Invalid WSP boolean gate "${g.name}" (${g.id}): references unknown gate "${ref}"`,
          );
        }
      }
    }
  }

  // Detect any cycle across parentId + boolean refs using 3-color DFS
  const color = new Map<string, 1 | 2>(); // 1 = visiting, 2 = done
  const visit = (id: string) => {
    const c = color.get(id);
    if (c === 1) {
      throw new Error(`Cycle detected in WSP gate graph involving "${id}"`);
    }
    if (c === 2) return;
    color.set(id, 1);
    const g = byId.get(id);
    if (g) {
      if (g.parentId && byId.has(g.parentId)) visit(g.parentId);
      if (g.type === 'boolean') {
        for (const ref of g.refs) visit(ref);
      }
    }
    color.set(id, 2);
  };
  for (const g of gates) {
    visit(g.id);
  }
}

function tryParseFlowJoV9Gate(
  popNode: XmlNode,
  parentGateId: string | null,
  popName: string,
  ctx: PopulationParseContext,
): GateNode[] | undefined {
  // Check for direct FlowJo v9 gate elements under <Population> (without <Gate> wrapper)
  // or legacy v9 elements inside <Gate>
  const gateWrap = findChild(popNode, 'Gate');
  const searchNodes = gateWrap ? [gateWrap, popNode] : [popNode];

  const extractV9Axes = (el: XmlNode): [string, string] => {
    let xCh =
      getAttr(el, 'xAxisName') ??
      getAttr(el, 'xParam') ??
      getAttr(popNode, 'xAxisName') ??
      '';
    let yCh =
      getAttr(el, 'yAxisName') ??
      getAttr(el, 'yParam') ??
      getAttr(popNode, 'yAxisName') ??
      '';
    if (!xCh || !yCh) {
      for (const desc of el.children) {
        if (!xCh) xCh = getAttr(desc, 'xAxisName') ?? getAttr(desc, 'xParam') ?? '';
        if (!yCh) yCh = getAttr(desc, 'yAxisName') ?? getAttr(desc, 'yParam') ?? '';
      }
    }
    if (!xCh || !yCh) {
      const graphEl = findChild(el, 'Graph') ?? findChild(popNode, 'Graph');
      if (graphEl) {
        const axes = findChildren(graphEl, 'Axis');
        if (!xCh && axes[0]) xCh = getAttr(axes[0], 'name') ?? '';
        if (!yCh && axes[1]) yCh = getAttr(axes[1], 'name') ?? '';
      }
    }
    if (!xCh || !yCh) {
      const paramNames = findChild(el, 'ParameterNames') ?? findChild(popNode, 'ParameterNames');
      if (paramNames) {
        const strs = findDescendants(paramNames, 'String')
          .map((s) => s.text.trim())
          .filter(Boolean);
        if (!xCh && strs[0]) xCh = strs[0];
        if (!yCh && strs[1]) yCh = strs[1];
      }
    }
    if (!xCh || !yCh) {
      const dims = findChildren(el, 'dimension');
      if (!xCh && dims[0]) {
        const fd = findChild(dims[0], 'fcs-dimension') ?? findChild(dims[0], 'parameter');
        xCh = (fd ? getAttr(fd, 'name') : getAttr(dims[0], 'name')) ?? '';
      }
      if (!yCh && dims[1]) {
        const fd = findChild(dims[1], 'fcs-dimension') ?? findChild(dims[1], 'parameter');
        yCh = (fd ? getAttr(fd, 'name') : getAttr(dims[1], 'name')) ?? '';
      }
    }
    return [xCh.trim(), yCh.trim()];
  };

  for (const container of searchNodes) {
    // 1. FlowJo v9 <PolygonGate> / <Polygon>
    const polyEl = findChild(container, 'PolygonGate') ?? findChild(container, 'Polygon');
    if (polyEl) {
      const [xCh, yCh] = extractV9Axes(polyEl);
      const vertexNodes = [
        ...findChildren(polyEl, 'Vertex'),
        ...findDescendants(polyEl, 'Vertex'),
      ];
      // Deduplicate vertex nodes while preserving order
      const seenVerts = new Set<XmlNode>();
      const vertices: Array<[number, number]> = [];
      for (const vn of vertexNodes) {
        if (seenVerts.has(vn)) continue;
        seenVerts.add(vn);
        const xAttr = getAttr(vn, 'x');
        const yAttr = getAttr(vn, 'y');
        if (xAttr !== undefined && yAttr !== undefined) {
          const x = Number.parseFloat(xAttr);
          const y = Number.parseFloat(yAttr);
          if (Number.isFinite(x) && Number.isFinite(y)) vertices.push([x, y]);
        } else {
          const coords = findChildren(vn, 'Coordinate');
          if (coords.length >= 2) {
            const x = Number.parseFloat(getAttr(coords[0], 'value') ?? '');
            const y = Number.parseFloat(getAttr(coords[1], 'value') ?? '');
            if (Number.isFinite(x) && Number.isFinite(y)) vertices.push([x, y]);
          }
        }
      }
      if (xCh && yCh && vertices.length >= 3) {
        const id = ensureUniqueGateId(
          getAttr(polyEl, 'id') ?? getAttr(popNode, 'id') ?? `fj9_poly_${ctx.out.length + 1}`,
          ctx.usedIds,
        );
        return [
          {
            id,
            name: popName,
            parentId: parentGateId,
            type: 'polygon',
            xChannel: xCh,
            yChannel: yCh,
            vertices,
            coordinateSpace: 'raw',
            metadata: { proposedBy: 'wsp' },
          },
        ];
      }
      ctx.unsupportedV9Tags?.add(polyEl.localName);
      return [];
    }

    // 2. FlowJo v9 <Range> / <RangeGate>
    const rangeEl = findChild(container, 'Range') ?? findChild(container, 'RangeGate');
    if (rangeEl) {
      const [xCh] = extractV9Axes(rangeEl);
      const minRaw = getAttr(rangeEl, 'min') ?? getAttr(rangeEl, 'low');
      const maxRaw = getAttr(rangeEl, 'max') ?? getAttr(rangeEl, 'high');
      const min = minRaw !== undefined ? Number.parseFloat(minRaw) : -Infinity;
      const max = maxRaw !== undefined ? Number.parseFloat(maxRaw) : Infinity;
      if (xCh && !Number.isNaN(min) && !Number.isNaN(max) && (minRaw !== undefined || maxRaw !== undefined)) {
        const id = ensureUniqueGateId(
          getAttr(rangeEl, 'id') ?? getAttr(popNode, 'id') ?? `fj9_range_${ctx.out.length + 1}`,
          ctx.usedIds,
        );
        return [
          {
            id,
            name: popName,
            parentId: parentGateId,
            type: 'range',
            xChannel: xCh,
            min: Math.min(min, max),
            max: Math.max(min, max),
            coordinateSpace: 'raw',
            metadata: { proposedBy: 'wsp' },
          },
        ];
      }
      ctx.unsupportedV9Tags?.add(rangeEl.localName);
      return [];
    }

    // 3. FlowJo v9 <Rect> / <Rectangle> / <RectangleGate> (attribute-based)
    const rectEl = findChild(container, 'Rect') ?? findChild(container, 'Rectangle');
    if (rectEl) {
      const [xCh, yCh] = extractV9Axes(rectEl);
      const xMin = Number.parseFloat(getAttr(rectEl, 'left') ?? getAttr(rectEl, 'xMin') ?? '');
      const xMax = Number.parseFloat(getAttr(rectEl, 'right') ?? getAttr(rectEl, 'xMax') ?? '');
      const yMin = Number.parseFloat(getAttr(rectEl, 'bottom') ?? getAttr(rectEl, 'yMin') ?? '');
      const yMax = Number.parseFloat(getAttr(rectEl, 'top') ?? getAttr(rectEl, 'yMax') ?? '');
      if (xCh && yCh && Number.isFinite(xMin) && Number.isFinite(xMax) && Number.isFinite(yMin) && Number.isFinite(yMax)) {
        const id = ensureUniqueGateId(
          getAttr(rectEl, 'id') ?? getAttr(popNode, 'id') ?? `fj9_rect_${ctx.out.length + 1}`,
          ctx.usedIds,
        );
        return [
          {
            id,
            name: popName,
            parentId: parentGateId,
            type: 'rectangle',
            xChannel: xCh,
            yChannel: yCh,
            xMin: Math.min(xMin, xMax),
            xMax: Math.max(xMin, xMax),
            yMin: Math.min(yMin, yMax),
            yMax: Math.max(yMin, yMax),
            coordinateSpace: 'raw',
            metadata: { proposedBy: 'wsp' },
          },
        ];
      }
      ctx.unsupportedV9Tags?.add(rectEl.localName);
      return [];
    }

    // 4. FlowJo v9 <Ellipse> / <EllipseGate>
    const ellEl = findChild(container, 'Ellipse') ?? findChild(container, 'EllipseGate');
    if (ellEl) {
      const [xCh, yCh] = extractV9Axes(ellEl);
      const cx = Number.parseFloat(getAttr(ellEl, 'centerX') ?? getAttr(ellEl, 'x') ?? '');
      const cy = Number.parseFloat(getAttr(ellEl, 'centerY') ?? getAttr(ellEl, 'y') ?? '');
      const rx = Number.parseFloat(getAttr(ellEl, 'radiusX') ?? getAttr(ellEl, 'a') ?? '');
      const ry = Number.parseFloat(getAttr(ellEl, 'radiusY') ?? getAttr(ellEl, 'b') ?? '');
      const angleDeg = Number.parseFloat(getAttr(ellEl, 'angle') ?? '0');
      if (xCh && yCh && Number.isFinite(cx) && Number.isFinite(cy) && Number.isFinite(rx) && Number.isFinite(ry) && rx > 0 && ry > 0) {
        const id = ensureUniqueGateId(
          getAttr(ellEl, 'id') ?? getAttr(popNode, 'id') ?? `fj9_ell_${ctx.out.length + 1}`,
          ctx.usedIds,
        );
        return [
          {
            id,
            name: popName,
            parentId: parentGateId,
            type: 'ellipse',
            xChannel: xCh,
            yChannel: yCh,
            cx,
            cy,
            rx,
            ry,
            angleRad: Number.isFinite(angleDeg) ? (angleDeg * Math.PI) / 180 : 0,
            coordinateSpace: 'raw',
            metadata: { proposedBy: 'wsp' },
          },
        ];
      }
      ctx.unsupportedV9Tags?.add(ellEl.localName);
      return [];
    }

    // 5. FlowJo v9 <QuadGate> / <SpiderQuad>
    const quadEl = findChild(container, 'QuadGate') ?? findChild(container, 'SpiderQuad');
    if (quadEl) {
      ctx.unsupportedV9Tags?.add(quadEl.localName);
      return [];
    }
  }

  return undefined;
}

function collectPopulations(
  parentNode: XmlNode,
  parentGateId: string | null,
  parentPath: string,
  ctx: PopulationParseContext,
): void {
  const sub = findChild(parentNode, 'Subpopulations');
  // Support both FlowJo v10 (<Subpopulations><Population>) and FlowJo v9 (direct <Population> children)
  const popContainers: XmlNode[] = [];
  if (sub) popContainers.push(...sub.children);
  for (const ch of parentNode.children) {
    if (
      ch.localName === 'Population' ||
      ch.localName === 'CurlyQuad' ||
      ch.localName === 'AndNode' ||
      ch.localName === 'OrNode' ||
      ch.localName === 'NotNode'
    ) {
      popContainers.push(ch);
    }
  }
  if (popContainers.length === 0) return;

  for (const child of popContainers) {
    const local = child.localName;
    if (local === 'Population' || local === 'CurlyQuad') {
      const popName = getAttr(child, 'name') ?? (local === 'CurlyQuad' ? 'CurlyQuad' : 'Population');
      const curPath = parentPath ? `${parentPath}/${popName}` : popName;
      const gateWrap = findChild(child, 'Gate');
      let thisGateId: string | null = parentGateId;

      const hasCurlyQuadGeometry =
        local === 'CurlyQuad' &&
        (findChildren(child, 'divider').length > 0 ||
          findChildren(child, 'vertex').length > 0 ||
          getAttr(child, 'x') !== undefined ||
          getAttr(child, 'cx') !== undefined ||
          getAttr(child, 'xPosition') !== undefined ||
          findChildren(child, 'dimension').length >= 2);

      const inner = gateWrap
        ? gateWrap.children.find((c) =>
            [
              'PolygonGate',
              'RectangleGate',
              'EllipsoidGate',
              'QuadrantGate',
              'CurlyQuad',
              'BooleanGate',
            ].includes(c.localName),
          )
        : hasCurlyQuadGeometry
          ? child
          : undefined;

      if (inner) {
        const wrapId = gateWrap ? getAttr(gateWrap, 'id') : getAttr(child, 'id');
        const innerOrigId = getAttr(inner, 'id');
        const wrapInverted =
          (gateWrap ? getAttr(gateWrap, 'eventsInside') === '0' : false) ||
          getAttr(child, 'eventsInside') === '0';
        const hasGatingMlDims =
          inner.localName === 'BooleanGate' ||
          findChildren(inner, 'dimension').length > 0 ||
          findChildren(inner, 'divider').length > 0 ||
          findChildren(inner, 'vertex').length > 0;

        let parsed: GateNode[];
        if (hasGatingMlDims) {
          parsed = parseGatingMlGateNode(
            inner,
            wrapId,
            parentGateId,
            popName,
            ctx.transforms,
            wrapInverted,
            { fromWsp: true },
          );
        } else {
          // FlowJo v9 gate element inside <Gate> (e.g. <PolygonGate><Polygon><Vertex .../>)
          parsed = tryParseFlowJoV9Gate(child, parentGateId, popName, ctx) ?? [];
        }
        // Track remapped IDs inside this parsed batch (important for eventsInside="0" & nested boolean helpers)
        const localRename = new Map<string, string>();
        for (const g of parsed) {
          const prevId = g.id;
          const uniqueId = ensureUniqueGateId(g.id, ctx.usedIds);
          if (uniqueId !== prevId) {
            localRename.set(prevId, uniqueId);
            g.id = uniqueId;
          }
          if (g.type === 'boolean') {
            g.refs = g.refs.map((r) => localRename.get(r) ?? r);
          }
          g.metadata = { ...g.metadata, proposedBy: 'wsp' };
          ctx.out.push(g);
        }

        const lastParsed = parsed[parsed.length - 1];
        const isInvertedBatch =
          parsed.length >= 2 &&
          lastParsed !== undefined &&
          lastParsed.type === 'boolean' &&
          lastParsed.op === 'NOT' &&
          parsed[0].id.endsWith('__inner');

        const isNestedBoolBatch =
          parsed.length >= 2 &&
          parsed.every((g) => g.type === 'boolean') &&
          parsed[0].id.includes('__sub_');

        if (parsed.length === 1 || isInvertedBatch || isNestedBoolBatch) {
          const primaryGate = parsed[parsed.length - 1];
          thisGateId = primaryGate.id;
          ctx.pathToId.set(curPath, primaryGate.id);
          registerName(ctx, primaryGate.name, primaryGate.id);
          if (popName !== primaryGate.name) {
            registerName(ctx, popName, primaryGate.id);
          }
          if (innerOrigId && innerOrigId !== primaryGate.id) {
            ctx.innerIdAlias.set(innerOrigId, primaryGate.id);
          }
          for (const g of parsed) {
            if (g.type === 'boolean') {
              ctx.pendingBoolNodes.push({ gate: g, rawRefs: [...g.refs], parentPath });
            }
          }
        } else {
          // Multi-quadrant QuadrantGate: keep distinct paths per quadrant instead of clobbering
          for (const g of parsed) {
            const qPath = `${curPath}/${g.name}`;
            ctx.pathToId.set(qPath, g.id);
            if (g.type === 'quadrant') {
              ctx.pathToId.set(`${curPath}/${g.region}`, g.id);
            }
            registerName(ctx, g.name, g.id);
          }
          if (parsed.length > 0) {
            thisGateId = parsed[0].id;
            ctx.pathToId.set(curPath, parsed[0].id);
          }
        }
      } else if (local === 'Population') {
        // FlowJo v9 direct gate elements under <Population> (no <Gate> wrapper)
        const v9Parsed = tryParseFlowJoV9Gate(child, parentGateId, popName, ctx);
        if (v9Parsed && v9Parsed.length > 0) {
          for (const g of v9Parsed) {
            ctx.out.push(g);
          }
          const primaryGate = v9Parsed[v9Parsed.length - 1];
          thisGateId = primaryGate.id;
          ctx.pathToId.set(curPath, primaryGate.id);
          registerName(ctx, primaryGate.name, primaryGate.id);
        }
      }

      collectPopulations(child, thisGateId, curPath, ctx);
    } else if (local === 'AndNode' || local === 'OrNode' || local === 'NotNode') {
      const op: BooleanGateNode['op'] =
        local === 'AndNode' ? 'AND' : local === 'OrNode' ? 'OR' : 'NOT';
      const popName = getAttr(child, 'name') ?? `${op} Gate`;
      const curPath = parentPath ? `${parentPath}/${popName}` : popName;
      const gateWrap = findChild(child, 'Gate');
      const baseGateId =
        getAttr(child, 'id') ??
        (gateWrap ? getAttr(gateWrap, 'id') : undefined) ??
        `wsp_${op.toLowerCase()}_${ctx.out.length + 1}`;
      const gateId = ensureUniqueGateId(baseGateId, ctx.usedIds);

      const rawRefs: string[] = [];
      const depsNode = findChild(child, 'Dependents');
      if (depsNode) {
        for (const dep of findChildren(depsNode, 'Dependent')) {
          const ref = getAttr(dep, 'ref') ?? getAttr(dep, 'name') ?? '';
          if (ref.trim()) rawRefs.push(ref.trim());
        }
      }
      // Also support nested <Gate><BooleanGate> refs if present
      if (rawRefs.length === 0 && gateWrap) {
        const innerBool = findChild(gateWrap, 'BooleanGate');
        if (innerBool) {
          const parsed = parseGatingMlGateNode(innerBool, gateId, parentGateId, popName, ctx.transforms);
          const rootBool = parsed[parsed.length - 1];
          if (rootBool && rootBool.type === 'boolean') {
            for (let i = 0; i < parsed.length - 1; i++) {
              const h = parsed[i];
              h.id = ensureUniqueGateId(h.id, ctx.usedIds);
              h.metadata = { ...h.metadata, proposedBy: 'wsp' };
              ctx.out.push(h);
              if (h.type === 'boolean') {
                ctx.pendingBoolNodes.push({ gate: h, rawRefs: [...h.refs], parentPath });
              }
            }
            rawRefs.push(...rootBool.refs);
          }
        }
      }

      const boolGate: BooleanGateNode = {
        id: gateId,
        name: popName,
        parentId: parentGateId,
        type: 'boolean',
        op,
        refs: [...rawRefs],
        coordinateSpace: 'raw',
        metadata: { proposedBy: 'wsp' },
      };
      ctx.out.push(boolGate);
      ctx.pathToId.set(curPath, gateId);
      registerName(ctx, popName, gateId);
      ctx.pendingBoolNodes.push({ gate: boolGate, rawRefs, parentPath });

      collectPopulations(child, gateId, curPath, ctx);
    }
  }
}

function resolveBooleanRefs(
  sampleName: string,
  gates: readonly GateNode[],
  ctx: PopulationParseContext,
): void {
  const idSet = new Set(gates.map((g) => g.id));
  const samplePrefix = `${sampleName}/`;
  const sampleBase = sampleName.replace(/\.fcs$/i, '');
  const sampleBasePrefix = `${sampleBase}/`;

  for (const { gate, rawRefs, parentPath } of ctx.pendingBoolNodes) {
    gate.refs = rawRefs.map((raw) => {
      if (idSet.has(raw)) return raw;
      const aliased = ctx.innerIdAlias.get(raw);
      if (aliased && idSet.has(aliased)) return aliased;

      let cleanPath = raw.replace(/^\/+/, '');
      if (sampleName && cleanPath.startsWith(samplePrefix)) {
        cleanPath = cleanPath.slice(samplePrefix.length);
      } else if (sampleBase && cleanPath.startsWith(sampleBasePrefix)) {
        cleanPath = cleanPath.slice(sampleBasePrefix.length);
      }

      // 1. Relative path resolution against boolean node's parentPath (e.g. "../IFNg+")
      if (cleanPath.includes('..') || cleanPath.startsWith('./')) {
        const resolvedRel = normalizeRelativePath(parentPath, cleanPath);
        const byRel = ctx.pathToId.get(resolvedRel);
        if (byRel) return byRel;
      }

      // 2. Exact full path match
      const byPath = ctx.pathToId.get(cleanPath);
      if (byPath) return byPath;

      // 3. Sibling-relative path match inside parentPath
      if (parentPath && !cleanPath.includes('/')) {
        const sibling = ctx.pathToId.get(`${parentPath}/${cleanPath}`);
        if (sibling) return sibling;
      }

      // 4. Unambiguous name fallback (only when unique to prevent silent cross-lineage misbinding!)
      if (ctx.nameCounts.get(cleanPath) === 1) {
        const exactUnique = ctx.nameToId.get(cleanPath);
        if (exactUnique) return exactUnique;
      }
      const lastSeg = cleanPath.split('/').pop() ?? cleanPath;
      if (!cleanPath.includes('/') && ctx.nameCounts.get(lastSeg) === 1) {
        const segUnique = ctx.nameToId.get(lastSeg);
        if (segUnique) return segUnique;
      }
      return raw;
    });
  }
}

/**
 * Parse a FlowJo `.wsp` XML workspace into FlowCyto gates, groups, samples, spillover matrices, and transforms.
 */
export function parseWsp(xml: string): WspWorkspaceData {
  const root = parseXml(xml);
  const version = getAttr(root, 'version') ?? '20.0';
  const samples: WspSampleEntry[] = [];
  const spilloverMatrices: Array<{ id: string; name: string; spillover: SpilloverMatrixData }> = [];
  const matrixSigToId = new Map<string, string>();
  const usedMatrixIds = new Set<string>();
  const warnings: string[] = [];

  const registerSpilloverMatrix = (
    parsed: { id: string; name: string; spillover: SpilloverMatrixData },
    disambigSuffix?: string,
  ): string => {
    const sig = JSON.stringify({
      channels: parsed.spillover.channels,
      matrix: parsed.spillover.matrix,
    });
    const existingSameContent = matrixSigToId.get(sig);
    if (existingSameContent) {
      return existingSameContent;
    }
    let finalId = parsed.id || 'wsp_comp';
    if (usedMatrixIds.has(finalId)) {
      const candidate = disambigSuffix ? `${finalId}_${disambigSuffix}` : `${finalId}_${usedMatrixIds.size + 1}`;
      let unique = candidate;
      let idx = 2;
      while (usedMatrixIds.has(unique)) {
        unique = `${candidate}_${idx++}`;
      }
      finalId = unique;
    }
    usedMatrixIds.add(finalId);
    matrixSigToId.set(sig, finalId);
    spilloverMatrices.push({
      id: finalId,
      name: parsed.name,
      spillover: parsed.spillover,
    });
    return finalId;
  };

  // Capture top-level workspace spillover matrices (FlowJo v10 <Matrices> & FlowJo v9 <CompensationMatrices>)
  const matricesNode = findChild(root, 'Matrices');
  if (matricesNode) {
    for (const matNode of findDescendants(matricesNode, 'spilloverMatrix')) {
      const parsed = parseSpilloverMatrixNode(matNode);
      if (parsed) registerSpilloverMatrix(parsed);
    }
  }
  for (const v9MatNode of findDescendants(root, 'CompensationMatrix')) {
    const parsed = parseFlowJoV9CompensationMatrixNode(v9MatNode);
    if (parsed) registerSpilloverMatrix(parsed);
  }
  const unsupportedV9Tags = new Set<string>();
  const isFlowJoV9 =
    version === '2.0' ||
    /^9\./.test(getAttr(root, 'flowJoVersion') ?? '') ||
    findDescendants(root, 'CompensationMatrix').length > 0;

  // Parse FlowJo <Groups>/<GroupNode> membership and group-level template gates
  const groups: WorkspaceGroup[] = [];
  const sampleToGroupId = new Map<string, string>();
  const groupGatesMap = new Map<string, GateNode[]>();
  const groupsNode = findChild(root, 'Groups');
  if (groupsNode) {
    const groupNodes = findChildren(groupsNode, 'GroupNode');
    const palette = ['#0ea5e9', '#10b981', '#f59e0b', '#8b5cf6', '#ef4444', '#ec4899'];
    groupNodes.forEach((gn, gIdx) => {
      const gName = getAttr(gn, 'name') ?? `Group ${gIdx + 1}`;
      const gId = getAttr(gn, 'groupID') ?? `wsp_group_${gIdx + 1}`;
      const gColor = getAttr(gn, 'color') ?? palette[gIdx % palette.length];
      groups.push({ id: gId, name: gName, color: gColor });

      const groupInner = findChild(gn, 'Group');
      const refsContainer = groupInner ? findChild(groupInner, 'SampleRefs') : findChild(gn, 'SampleRefs');
      if (refsContainer) {
        for (const sRef of findChildren(refsContainer, 'SampleRef')) {
          const sid = getAttr(sRef, 'sampleID');
          if (sid && (!sampleToGroupId.has(sid) || gName.toLowerCase() !== 'all samples')) {
            sampleToGroupId.set(sid, gId);
          }
        }
      }

      // Extract group-level gates if present
      const subParent = findChild(gn, 'Subpopulations') ? gn : groupInner;
      if (subParent && findChild(subParent, 'Subpopulations')) {
        const gGates: GateNode[] = [];
        const gCtx: PopulationParseContext = {
          out: gGates,
          usedIds: new Set(),
          pathToId: new Map(),
          nameToId: new Map(),
          nameCounts: new Map(),
          innerIdAlias: new Map(),
          pendingBoolNodes: [],
        };
        collectPopulations(subParent, null, '', gCtx);
        resolveBooleanRefs(gName, gGates, gCtx);
        if (gGates.length > 0) {
          validateWspGateGraph(gGates);
          groupGatesMap.set(gId, gGates);
        }
      }
    });
  }

  const sampleList = findChild(root, 'SampleList');
  const sampleNodes = sampleList ? findChildren(sampleList, 'Sample') : findDescendants(root, 'Sample');

  for (let i = 0; i < sampleNodes.length; i++) {
    const sNode = sampleNodes[i];
    const dataSet = findChild(sNode, 'DataSet');
    const sampleNode = findChild(sNode, 'SampleNode');
    const sampleId =
      (sampleNode && getAttr(sampleNode, 'sampleID')) ??
      (dataSet && getAttr(dataSet, 'sampleID')) ??
      String(i + 1);
    const name =
      (sampleNode && getAttr(sampleNode, 'name')) ??
      (dataSet && getAttr(dataSet, 'uri')?.split('/').pop()) ??
      `Sample_${i + 1}`;
    const uri = (dataSet && getAttr(dataSet, 'uri')) ?? name;

    const spillNode = findChild(sNode, 'spilloverMatrix');
    const v9SpillNode = !spillNode ? findChild(sNode, 'CompensationMatrix') : undefined;
    const parsedSpill = spillNode
      ? parseSpilloverMatrixNode(spillNode)
      : v9SpillNode
        ? parseFlowJoV9CompensationMatrixNode(v9SpillNode)
        : undefined;
    const spilloverMatrixId = parsedSpill ? registerSpilloverMatrix(parsedSpill, sampleId) : undefined;
    const txNode = findChild(sNode, 'Transformations');
    const transforms = parseWspTransforms(txNode);

    // Extract FlowJo sample $TIMESTEP keyword and FlowJo <transforms:linear gain="..."> on Time.
    // FlowJo stores Time gates & Time linear axes scaled by linear.gain (or $TIMESTEP fallback).
    const keywordsNode = findChild(sNode, 'Keywords');
    let sampleTimestep: number | undefined;
    if (keywordsNode) {
      for (const kw of findChildren(keywordsNode, 'Keyword')) {
        const kwName = (getAttr(kw, 'name') ?? '').trim().toUpperCase();
        if (kwName === '$TIMESTEP') {
          const val = Number.parseFloat(getAttr(kw, 'value') ?? '');
          if (Number.isFinite(val) && val > 0 && val !== 1) sampleTimestep = val;
          break;
        }
      }
    }
    let timeLinearGain: number | undefined;
    for (const [k, tx] of Object.entries(transforms)) {
      if (/^(?:time|hdr-?t)$/i.test(k.trim()) && tx.type === 'linear' && tx.gain !== undefined && tx.gain > 0 && tx.gain !== 1) {
        timeLinearGain = tx.gain;
        break;
      }
    }
    const effectiveTimeScale = timeLinearGain ?? sampleTimestep;
    if (effectiveTimeScale) {
      const inv = 1 / effectiveTimeScale;
      for (const [k, tx] of Object.entries(transforms)) {
        if (/^(?:time|hdr-?t)$/i.test(k.trim()) && tx.type === 'linear') {
          transforms[k] = {
            ...tx,
            min: tx.min !== undefined ? tx.min * inv : tx.min,
            max: tx.max !== undefined ? tx.max * inv : tx.max,
          };
        }
      }
    }

    const gates: GateNode[] = [];
    const popRoot = sampleNode ?? sNode;
    if (popRoot) {
      const ctx: PopulationParseContext = {
        out: gates,
        usedIds: new Set(),
        pathToId: new Map(),
        nameToId: new Map(),
        nameCounts: new Map(),
        innerIdAlias: new Map(),
        pendingBoolNodes: [],
        transforms,
        warnings,
        unsupportedV9Tags,
      };
      collectPopulations(popRoot, null, '', ctx);
      resolveBooleanRefs(name, gates, ctx);
      validateWspGateGraph(gates);
    }

    const rescaleTimeAxisGates = (list: GateNode[], ts: number | undefined): GateNode[] => {
      if (!ts || !(ts > 0) || ts === 1) return list;
      const isTime = (ch: string) => /^(?:time|hdr-?t)$/i.test(ch.trim());
      const inv = 1 / ts;
      const scaleFinite = (v: number) => (Number.isFinite(v) ? v * inv : v);
      return list.map((g) => {
        if (g.type === 'boolean' || (g.coordinateSpace ?? 'raw') !== 'raw') return g;
        if (g.type === 'range') {
          return isTime(g.xChannel) ? { ...g, min: scaleFinite(g.min), max: scaleFinite(g.max) } : g;
        }
        const sx = isTime(g.xChannel);
        const sy = isTime(g.yChannel);
        if (!sx && !sy) return g;
        if (g.type === 'rectangle') {
          return {
            ...g,
            xMin: sx ? scaleFinite(g.xMin) : g.xMin,
            xMax: sx ? scaleFinite(g.xMax) : g.xMax,
            yMin: sy ? scaleFinite(g.yMin) : g.yMin,
            yMax: sy ? scaleFinite(g.yMax) : g.yMax,
          };
        }
        if (g.type === 'polygon') {
          return {
            ...g,
            vertices: g.vertices.map(([vx, vy]): [number, number] => [
              sx ? scaleFinite(vx) : vx,
              sy ? scaleFinite(vy) : vy,
            ]),
          };
        }
        if (g.type === 'quadrant') {
          return { ...g, cx: sx ? scaleFinite(g.cx) : g.cx, cy: sy ? scaleFinite(g.cy) : g.cy };
        }
        return g;
      });
    };

    const groupId = sampleToGroupId.get(sampleId);
    const rawEffectiveGates =
      gates.length > 0 ? gates : groupId && groupGatesMap.has(groupId) ? groupGatesMap.get(groupId)! : gates;
    const effectiveGates = rescaleTimeAxisGates(rawEffectiveGates, effectiveTimeScale);

    samples.push({
      sampleId,
      name,
      uri,
      ...(groupId ? { groupId } : {}),
      ...(spilloverMatrixId ? { spilloverMatrixId } : {}),
      gates: effectiveGates,
      spillover: parsedSpill?.spillover,
      transforms,
    });
  }

  // Catch any standalone spilloverMatrix outside <Matrices> and direct <Sample> children
  for (const matNode of findDescendants(root, 'spilloverMatrix')) {
    const parsed = parseSpilloverMatrixNode(matNode);
    if (parsed) registerSpilloverMatrix(parsed);
  }

  // Select primary gates from first populated sample (not blindly samples[0], which may be an unstained control)
  const primarySampleWithGates = samples.find((s) => s.gates.length > 0);
  let primaryGates: GateNode[] = primarySampleWithGates?.gates ?? [];
  if (primaryGates.length === 0) {
    const firstGroupGates = groupGatesMap.values().next().value;
    if (firstGroupGates) primaryGates = firstGroupGates;
  }
  if (samples.length > 1 && samples[0].gates.length === 0 && primarySampleWithGates) {
    warnings.push(
      `Sample 0 ("${samples[0].name}") has 0 gates; defaulted workspace gates to "${primarySampleWithGates.name}" (${primarySampleWithGates.gates.length} gates).`,
    );
  }

  // Build primary transforms (null-prototype) preferring primary populated sample and merging missing channels
  const primaryTransforms: Record<string, TransformSpec> = Object.create(null);
  const txSourceOrder = primarySampleWithGates
    ? [primarySampleWithGates, ...samples.filter((s) => s !== primarySampleWithGates)]
    : samples;
  for (const s of txSourceOrder) {
    for (const [k, v] of Object.entries(s.transforms)) {
      if (!Object.prototype.hasOwnProperty.call(primaryTransforms, k)) {
        primaryTransforms[k] = v;
      }
    }
  }

  if (isFlowJoV9) {
    if (unsupportedV9Tags.size > 0) {
      warnings.push(
        `FlowJo v9 XML workspace contains unsupported legacy gate construct(s): ${Array.from(unsupportedV9Tags).sort().join(', ')}.`,
      );
    }
    if (findDescendants(root, 'CalibrationTable').length > 0) {
      warnings.push(
        'FlowJo v9 XML <CalibrationTable> transforms are not fully supported; gates imported in raw coordinates.',
      );
    }
    const popCountInXml = findDescendants(root, 'Population').length;
    if (popCountInXml > 0 && primaryGates.length === 0 && unsupportedV9Tags.size === 0) {
      warnings.push(
        `FlowJo v9 XML workspace (version="${version}") contains ${popCountInXml} <Population> element(s) whose gate geometry could not be imported.`,
      );
    }
  }

  return {
    version,
    samples,
    ...(groups.length > 0 ? { groups } : {}),
    gates: primaryGates,
    spilloverMatrices,
    transforms: primaryTransforms,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}
