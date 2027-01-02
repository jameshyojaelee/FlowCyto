import { buildSpectralUnmixingModel } from '../compensation.js';
import { forwardTransformValue, LogicleScale } from '../transforms.js';
import type {
  BooleanGateNode,
  GateNode,
  SpectralUnmixingModel,
  SpilloverMatrixData,
  TransformSpec,
  WorkspaceGroup,
} from '../types.js';
import {
  covarianceToEllipse,
  ellipseToCovariance,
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
  eventCount?: number;
  spilloverMatrixId?: string;
  unmixingModelId?: string;
  gates: GateNode[];
  spillover?: SpilloverMatrixData;
  unmixingModel?: SpectralUnmixingModel;
  transforms: Record<string, TransformSpec>;
}

export interface WspWorkspaceData {
  version: string;
  samples: WspSampleEntry[];
  /** Groups parsed from FlowJo <Groups>/<GroupNode> */
  groups?: WorkspaceGroup[];
  /** Convenience flattened gates from primary populated sample */
  gates: GateNode[];
  /** Convenience square spillover matrices discovered in workspace */
  spilloverMatrices: Array<{ id: string; name: string; spillover: SpilloverMatrixData }>;
  /** Rectangular spectral unmixing models discovered in workspace (e.g. 7 x 78 S8 matrices) */
  unmixingModels?: SpectralUnmixingModel[];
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

const WSP_COMP_PREFIX_RE = /^(?:FJComp[-_]|Comp[-_]|Unmixed[-_])/i;

interface WspCompContext {
  spilloverChannels: ReadonlySet<string>;
  spilloverChannelsLower: ReadonlySet<string>;
  compPrefix: string;
  compMatrixId: string;
}

function buildWspCompContext(
  sid: string,
  spillover: SpilloverMatrixData | undefined,
): WspCompContext | undefined {
  if (!spillover || spillover.channels.length === 0) return undefined;
  const compPrefix = 'Comp-';
  const spilloverChannels = new Set<string>();
  const spilloverChannelsLower = new Set<string>();
  for (const rawCh of spillover.channels) {
    const stripped = rawCh.trim().replace(WSP_COMP_PREFIX_RE, '');
    if (!stripped) continue;
    spilloverChannels.add(stripped);
    spilloverChannelsLower.add(stripped.toLowerCase());
  }
  if (spilloverChannels.size === 0) return undefined;
  return {
    spilloverChannels,
    spilloverChannelsLower,
    compPrefix,
    compMatrixId: `comp_${sid}`,
  };
}

function serializeWspTransformItem(ch: string, spec: TransformSpec, indent: string): string {
  const paramXml = `<data-type:parameter data-type:name="${escapeXml(ch)}"/>`;
  switch (spec.type) {
    case 'logicle': {
      const widthBasis = logicleWToFlowJoWidth(spec.T, spec.W, spec.M);
      return `${indent}  <transforms:biex transforms:length="256" transforms:maxRange="${spec.T}" transforms:neg="${spec.A}" transforms:width="${widthBasis}" transforms:pos="${spec.M}">${paramXml}</transforms:biex>`;
    }
    case 'hyperlog': {
      return `${indent}  <transforms:hyperlog transforms:T="${spec.T}" transforms:W="${spec.W}" transforms:M="${spec.M}" transforms:A="${spec.A}">${paramXml}</transforms:hyperlog>`;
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
}

function serializeWspTransforms(
  transforms: Record<string, TransformSpec>,
  indent = '      ',
  compContext?: WspCompContext,
): string {
  const entries = Object.entries(transforms);
  if (entries.length === 0) return '';
  const items: string[] = [];
  const emitted = new Set<string>();
  const hasExplicitKey = (k: string): boolean => Object.prototype.hasOwnProperty.call(transforms, k);
  for (const [ch, spec] of entries) {
    if (!emitted.has(ch)) {
      items.push(serializeWspTransformItem(ch, spec, indent));
      emitted.add(ch);
    }
    if (compContext) {
      const trimmed = ch.trim();
      const alreadyPrefixed =
        trimmed.startsWith(compContext.compPrefix) || WSP_COMP_PREFIX_RE.test(trimmed);
      if (
        !alreadyPrefixed &&
        (compContext.spilloverChannels.has(trimmed) ||
          compContext.spilloverChannelsLower.has(trimmed.toLowerCase()))
      ) {
        const compName = `${compContext.compPrefix}${trimmed}`;
        if (!emitted.has(compName) && !hasExplicitKey(compName)) {
          items.push(serializeWspTransformItem(compName, spec, indent));
          emitted.add(compName);
        }
      }
    }
  }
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
  compContext?: WspCompContext,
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
    const sub = renderPopulationTree(
      gates,
      g.id,
      indent + '    ',
      visited,
      knownIds,
      transforms,
      compContext,
    );
    const subXml = sub ? `\n${indent}  <Subpopulations>\n${sub}\n${indent}  </Subpopulations>` : '';
    const gateInner = serializeGatingMlGate(g, indent + '    ', {
      transforms,
      mode: 'wsp',
      ...(compContext
        ? {
            wspCompPrefix: compContext.compPrefix,
            wspCompChannels: compContext.spilloverChannels,
            wspCompMatrixId: compContext.compMatrixId,
          }
        : {}),
    });
    const eventsInsideAttr = g.complement === true ? ' eventsInside="0"' : '';
    return `${indent}<Population name="${escapeXml(g.name)}" annotation="" owningGroup="" expanded="1" sortPriority="10">
${indent}  <Graph smoothing="0" backColor="#ffffff" foreColor="#000000" type="Pseudocolor" fast="1"/>
${indent}  <Gate gating:id="${escapeXml(g.id)}"${g.parentId ? ` gating:parent_id="${escapeXml(g.parentId)}"` : ''}${eventsInsideAttr}>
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
    const compContext = buildWspCompContext(sid, s.spillover);
    const spillXml = s.spillover
      ? serializeSpilloverMatrixXml(
          compContext?.compMatrixId ?? `comp_${sid}`,
          `${s.name} Matrix`,
          s.spillover,
          '      ',
        )
      : '';
    const txXml = s.transforms ? serializeWspTransforms(s.transforms, '      ', compContext) : '';
    validateAcyclicParents(s.gates);
    const knownIds = new Set(s.gates.map((g) => g.id));
    const popTree = renderPopulationTree(
      s.gates,
      null,
      '          ',
      new Set<string>(),
      knownIds,
      s.transforms,
      compContext,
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

  const validChannels: Array<{ node: XmlNode; name: string }> = [];
  for (const chNode of channelNodes) {
    const chName = (getAttr(chNode, 'name') ?? '').trim();
    if (chName) validChannels.push({ node: chNode, name: chName });
  }
  const channels = validChannels.map((c) => c.name);
  if (channels.length === 0) return undefined;

  const colIndex = new Map(channels.map((c, i) => [c, i]));
  const n = channels.length;
  const matrix: number[][] = Array.from({ length: n }, (_, r) =>
    Array.from({ length: n }, (_, c) => (r === c ? 1 : 0)),
  );

  validChannels.forEach(({ node: chNode }, rIdx) => {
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

type ParsedWspMatrixNode =
  | {
      kind: 'spillover';
      id: string;
      name: string;
      prefix?: string;
      suffix?: string;
      spillover: SpilloverMatrixData;
    }
  | {
      kind: 'spectral';
      id: string;
      name: string;
      prefix?: string;
      suffix?: string;
      spectralModel: SpectralUnmixingModel;
    };

function parseSpectralMethodAttr(raw?: string): 'ols' | 'wls' | 'nnls' {
  const upper = (raw ?? '').trim().toUpperCase();
  if (upper === 'WLS' || upper.includes('WLS')) return 'wls';
  if (upper === 'NNLS' || upper.includes('NNLS')) return 'nnls';
  return 'ols';
}

function parseSpilloverMatrixNode(node: XmlNode): ParsedWspMatrixNode | undefined {
  const id = getAttr(node, 'id') ?? 'wsp_comp';
  const name = getAttr(node, 'name') ?? id;
  const prefix = getAttr(node, 'prefix') ?? 'Comp-';
  const suffix = getAttr(node, 'suffix') ?? '';
  const rows = findChildren(node, 'spillover');
  if (rows.length === 0) return undefined;

  // Map optional <data-type:parameters>/<data-type:parameter name="..." userProvidedCompInfix="..."/>
  const paramInfixMap = new Map<string, string>();
  const paramsNode = findChild(node, 'parameters');
  if (paramsNode) {
    for (const pNode of findChildren(paramsNode, 'parameter')) {
      const pName = (getAttr(pNode, 'name') ?? '').trim();
      const infix = (getAttr(pNode, 'userProvidedCompInfix') ?? '').trim();
      if (pName && infix) paramInfixMap.set(pName, infix);
    }
  }

  const rowParams = rows.map((r) => (getAttr(r, 'parameter') ?? '').trim());
  const detectors: string[] = [];
  const detectorIndex = new Map<string, number>();

  for (let rIdx = 0; rIdx < rows.length; rIdx++) {
    const rowNode = rows[rIdx];
    const seenInRow = new Set<string>();
    for (const coeff of findChildren(rowNode, 'coefficient')) {
      const param = (getAttr(coeff, 'parameter') ?? '').trim();
      if (!param) continue;
      if (seenInRow.has(param)) {
        throw new Error(
          `Duplicate detector coefficient "${param}" in <spilloverMatrix> row "${rowParams[rIdx] || rIdx}"`,
        );
      }
      seenInRow.add(param);
      if (!detectorIndex.has(param)) {
        detectorIndex.set(param, detectors.length);
        detectors.push(param);
      }
    }
  }

  const rowSet = new Set(rowParams);
  const sameSquareChannelSet =
    detectors.length === rowParams.length &&
    rowParams.length > 0 &&
    detectors.every((d) => rowSet.has(d));

  const spectralAttr = (getAttr(node, 'spectral') ?? '').trim().toLowerCase();
  const isSpectralFlag = spectralAttr === '1' || spectralAttr === 'true';
  const isRectangular =
    detectors.length > rowParams.length ||
    (!sameSquareChannelSet && detectors.length >= rowParams.length && detectors.length > 0);

  if (isRectangular || (isSpectralFlag && detectors.length >= rowParams.length && detectors.length > 0)) {
    // Prefer userProvidedCompInfix (e.g. BD FACSDiscover S8 marker/Autofluorescence labels) when present
    const rawLabels = rows.map((r, idx) => {
      const rowParam = rowParams[idx];
      const infix = (getAttr(r, 'userProvidedCompInfix') ?? paramInfixMap.get(rowParam) ?? '').trim();
      return infix || rowParam || `Endmember_${idx + 1}`;
    });
    // Disambiguate any duplicate endmember labels cleanly
    const seenLabels = new Map<string, number>();
    const endmembers = rawLabels.map((lbl) => {
      const count = seenLabels.get(lbl) ?? 0;
      seenLabels.set(lbl, count + 1);
      return count === 0 ? lbl : `${lbl}_${count + 1}`;
    });

    const D = detectors.length;
    const F = endmembers.length;
    const signatures: number[][] = Array.from({ length: D }, () => new Array<number>(F).fill(0));
    rows.forEach((rowNode, fIdx) => {
      for (const coeff of findChildren(rowNode, 'coefficient')) {
        const param = (getAttr(coeff, 'parameter') ?? '').trim();
        const val = Number.parseFloat(getAttr(coeff, 'value') ?? '0');
        const dIdx = detectorIndex.get(param);
        if (dIdx !== undefined && Number.isFinite(val)) {
          signatures[dIdx][fIdx] = val;
        }
      }
    });

    const method = parseSpectralMethodAttr(getAttr(node, 'weightOptAlgorithmType'));
    const spectralModel = buildSpectralUnmixingModel({
      id,
      name,
      detectors,
      endmembers,
      signatures,
      method,
    });
    return { kind: 'spectral', id, name, prefix, suffix, spectralModel };
  }

  const channels = rowParams;
  const colIndex = new Map(channels.map((c, i) => [c, i]));
  const n = channels.length;
  const matrix: number[][] = Array.from({ length: n }, (_, r) =>
    Array.from({ length: n }, (_, c) => (r === c ? 1 : 0)),
  );

  rows.forEach((rowNode, rIdx) => {
    for (const coeff of findChildren(rowNode, 'coefficient')) {
      const param = (getAttr(coeff, 'parameter') ?? '').trim();
      const val = Number.parseFloat(getAttr(coeff, 'value') ?? '0');
      const cIdx = colIndex.get(param);
      if (cIdx !== undefined && Number.isFinite(val)) {
        matrix[rIdx][cIdx] = val;
      }
    }
  });

  return {
    kind: 'spillover',
    id,
    name,
    prefix,
    suffix,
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
    } else if (tag === 'hyperlog') {
      const norm = normalizeLogicleParams(
        Number.parseFloat(getAttr(child, 'T') ?? getAttr(child, 'maxRange') ?? '262144'),
        Number.parseFloat(getAttr(child, 'W') ?? getAttr(child, 'width') ?? '0.5'),
        Number.parseFloat(getAttr(child, 'M') ?? getAttr(child, 'pos') ?? '4.5'),
        Number.parseFloat(getAttr(child, 'A') ?? getAttr(child, 'neg') ?? '0'),
      );
      const safeW = norm.W > 0 ? norm.W : Math.min(0.5, norm.M / 2);
      const safeA = Math.max(-safeW, Math.min(norm.M - 2 * safeW, norm.A));
      out[ch] = {
        type: 'hyperlog',
        T: norm.T,
        W: safeW,
        M: norm.M,
        A: safeA,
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
  compensationRef?: string;
  warnings?: string[];
  unsupportedV9Tags?: Set<string>;
}

function normalizeFlowJoV9ChannelName(raw: string): { name: string; isCompensated: boolean } {
  const trimmed = raw.trim();
  if (trimmed.length >= 3 && trimmed.startsWith('<') && trimmed.endsWith('>')) {
    return { name: trimmed.slice(1, -1).trim(), isCompensated: true };
  }
  return { name: trimmed, isCompensated: false };
}

function isFlowJoV9Negated(node: XmlNode | undefined): boolean {
  if (!node) return false;
  const neg = (getAttr(node, 'negated') ?? '').trim().toLowerCase();
  if (neg === '1' || neg === 'true') return true;
  const evIn = (getAttr(node, 'eventsInside') ?? '').trim();
  return evIn === '0';
}

/**
 * Convert FlowJo v9 biexponential parameters (`biexponentialDecades`, `biexponentialNegDecades`,
 * `biexponentialWidth`, `maxRange`) into FlowCyto's exact Logicle TransformSpec.
 * Per FlowJo v9/CytoML calibration tables: W = log10(-widthBasis) / 2.
 */
function normalizeFlowJoV9BiexParams(
  maxRange: number,
  widthBasis: number,
  posDecades: number,
  negDecades: number,
): Extract<TransformSpec, { type: 'logicle' }> {
  const T = Number.isFinite(maxRange) && maxRange > 0 ? maxRange : 262144;
  const M = Math.max(1e-9, Math.min(150, Number.isFinite(posDecades) && posDecades > 0 ? posDecades : 4.5));
  const maxW = Math.max(0, M / 2 - 1e-6);
  let W: number;
  if (!Number.isFinite(widthBasis)) {
    W = Math.min(0.5, maxW);
  } else if (widthBasis < 0) {
    const absW = Math.abs(widthBasis);
    W = absW > 1 ? Math.max(0, Math.min(maxW, Math.log10(absW) / 2)) : 0;
  } else {
    W = Math.max(0, Math.min(maxW, widthBasis));
  }
  const minA = W === 0 ? 0 : -W;
  const maxA = Math.max(minA, Math.min(M - 2 * W, 150 - M));
  const A = Math.max(minA, Math.min(maxA, Number.isFinite(negDecades) ? negDecades : 0));
  return { type: 'logicle', T, W, M, A };
}

interface FlowJoV9CalibrationRegistry {
  /** Keyed by "<CompMatrixName>|<ChannelName>" (exact comp+channel) */
  byMatrixAndChannel: Map<string, TransformSpec>;
  /** Keyed by "<ChannelName>" (unqualified channel table) */
  byChannel: Map<string, TransformSpec>;
  /** Fallback default biexponential transform (InputParameterTransform or <Preferences>) */
  defaultBiex?: TransformSpec;
}

/**
 * Fit exact Logicle (T, W, M, A) parameters directly from a FlowJo v9 `<CalibrationTables><Table>`
 * CSV lookup table (`idx,rawVal,...`, typically 4097 points) when the table omits parametric
 * `biexponentialDecades`/`biexponentialWidth` attributes (e.g., FlowJo v9.2 `A2004Analysis.xml`).
 */
function inferLogicleFromCalibrationTableText(text: string): TransformSpec | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  const rawTokens = trimmed.split(/[\s,]+/);
  const pairs: Array<[number, number]> = [];
  for (let i = 0; i + 1 < rawTokens.length; i += 2) {
    const idx = Number.parseFloat(rawTokens[i]);
    const val = Number.parseFloat(rawTokens[i + 1]);
    if (Number.isFinite(idx) && Number.isFinite(val)) {
      pairs.push([idx, val]);
    }
  }
  if (pairs.length < 16) return undefined;
  const maxIdx = pairs[pairs.length - 1][0];
  const T = pairs[pairs.length - 1][1];
  const minVal = pairs[0][1];
  if (!(maxIdx > 0) || !(T > 0)) return undefined;

  // Estimate M from the upper exponential regime [0.75 * maxIdx, maxIdx]
  let loPair = pairs[Math.floor(pairs.length * 0.75)];
  for (let i = Math.floor(pairs.length * 0.75); i < pairs.length - 1; i++) {
    if (pairs[i][1] > 0) {
      loPair = pairs[i];
      break;
    }
  }
  const hiPair = pairs[pairs.length - 1];
  const dFrac = (hiPair[0] - loPair[0]) / maxIdx;
  let M = 4.5;
  if (loPair[1] > 0 && hiPair[1] > loPair[1] && dFrac > 0.05) {
    const estM = (Math.log10(hiPair[1]) - Math.log10(loPair[1])) / dFrac;
    if (Number.isFinite(estM) && estM >= 1 && estM <= 12) {
      M = estM;
    }
  }

  // Locate zero crossing idx0 where val(idx0) === 0 -> x1 = (W + A) / M
  let zeroIdx = 0;
  let foundZero = false;
  for (let i = 0; i + 1 < pairs.length; i++) {
    const v0 = pairs[i][1];
    const v1 = pairs[i + 1][1];
    if (v0 <= 0 && v1 >= 0) {
      const span = v1 - v0;
      const frac = span > 0 ? -v0 / span : 0;
      zeroIdx = pairs[i][0] + frac * (pairs[i + 1][0] - pairs[i][0]);
      foundZero = true;
      break;
    }
  }
  if (!foundZero || zeroIdx <= 0) {
    return { type: 'logicle', T, W: 0, M, A: 0 };
  }

  const x1 = zeroIdx / maxIdx;
  const sumWA = x1 * M;
  const maxW = Math.max(0, M / 2 - 1e-6);
  let W = Math.max(0, Math.min(maxW, sumWA));
  let A = Math.max(0, Math.min(M - 2 * W, sumWA - W));

  // If minVal < 0 and A=0 doesn't match minVal closely, bisect W with A = sumWA - W
  if (minVal < 0 && sumWA > 0 && sumWA < M) {
    try {
      const invAtA0 = new LogicleScale({ T, W, M, A }).inverse(0);
      if (Math.abs(invAtA0 - minVal) > Math.max(1, 0.05 * Math.abs(minVal))) {
        let loW = 1e-4;
        let hiW = Math.min(maxW, sumWA);
        for (let iter = 0; iter < 32; iter++) {
          const midW = 0.5 * (loW + hiW);
          const midA = Math.max(-midW, Math.min(M - 2 * midW, sumWA - midW));
          const midInv0 = new LogicleScale({ T, W: midW, M, A: midA }).inverse(0);
          // Larger W moves inverse(0) toward more negative values at fixed sumWA? Check direction:
          if (midInv0 > minVal) {
            hiW = midW;
          } else {
            loW = midW;
          }
        }
        const candW = 0.5 * (loW + hiW);
        const candA = Math.max(-candW, Math.min(M - 2 * candW, sumWA - candW));
        const candErr = Math.abs(new LogicleScale({ T, W: candW, M, A: candA }).inverse(0) - minVal);
        if (candErr < Math.abs(invAtA0 - minVal)) {
          W = candW;
          A = candA;
        }
      }
    } catch {
      // Keep direct zero-crossing fit
    }
  }
  return { type: 'logicle', T, W, M, A };
}

function parseFlowJoV9CalibrationTables(root: XmlNode): FlowJoV9CalibrationRegistry {
  const byMatrixAndChannel = new Map<string, TransformSpec>();
  const byChannel = new Map<string, TransformSpec>();
  let defaultBiex: TransformSpec | undefined;

  const calTablesNode = findChild(root, 'CalibrationTables');
  if (calTablesNode) {
    for (const tableNode of findChildren(calTablesNode, 'Table')) {
      const tName = (getAttr(tableNode, 'name') ?? '').trim();
      const posAttr = getAttr(tableNode, 'biexponentialDecades');
      const wbAttr = getAttr(tableNode, 'biexponentialWidth');
      const pos = posAttr !== undefined ? Number.parseFloat(posAttr) : NaN;
      const neg = Number.parseFloat(getAttr(tableNode, 'biexponentialNegDecades') ?? '0');
      const wb = wbAttr !== undefined ? Number.parseFloat(wbAttr) : NaN;

      let spec: TransformSpec | undefined;
      // When parametric attributes are missing or zeroed out (e.g., FlowJo v9.2 CalibrationTables LUTs),
      // derive exact Logicle (T, W, M, A) directly from the 4096-point calibration table values.
      const hasParametricAttrs =
        Number.isFinite(pos) && pos > 0 && Number.isFinite(wb) && wb !== 0;
      if (hasParametricAttrs) {
        let maxRange = 262144;
        const trimmedText = tableNode.text.trim();
        if (trimmedText.length > 0) {
          const lastComma = trimmedText.lastIndexOf(',');
          const lastVal = Number.parseFloat(
            lastComma >= 0 ? trimmedText.slice(lastComma + 1).trim() : trimmedText,
          );
          if (Number.isFinite(lastVal) && lastVal > 0) {
            maxRange = lastVal;
          }
        }
        spec = normalizeFlowJoV9BiexParams(maxRange, wb, pos, neg);
      } else {
        spec = inferLogicleFromCalibrationTableText(tableNode.text);
        if (!spec && Number.isFinite(pos) && Number.isFinite(wb)) {
          spec = normalizeFlowJoV9BiexParams(262144, wb, pos, neg);
        }
      }
      if (!spec) continue;

      // Parse "<CompMatrixName> <<ChannelName>>" (e.g. "C2 T-cell CYTlyo <B710-A>")
      const matChMatch = /^(.*?)\s*<([^<>]+)>$/.exec(tName);
      if (matChMatch) {
        const matName = matChMatch[1].trim();
        const chName = matChMatch[2].trim();
        if (matName && chName) {
          byMatrixAndChannel.set(`${matName}|${chName}`, spec);
        } else if (chName) {
          byChannel.set(chName, spec);
        }
      } else if (/^InputParameterTransform/i.test(tName)) {
        if (!defaultBiex) defaultBiex = spec;
      } else if (tName) {
        byChannel.set(tName, spec);
      }
    }
  }

  // Fallback to workspace <Preferences> custom biexponential defaults if present
  if (!defaultBiex) {
    const prefsNode = findChild(root, 'Preferences');
    if (prefsNode) {
      const posAttr =
        getAttr(prefsNode, 'DT_32BitCustomDecades') ?? getAttr(prefsNode, 'DT_32BitFPDecades');
      const wbAttr = getAttr(prefsNode, 'DT_32BitCustomWidth');
      if (posAttr !== undefined && wbAttr !== undefined) {
        const pos = Number.parseFloat(posAttr);
        const neg = Number.parseFloat(
          getAttr(prefsNode, 'DT_32BitCustomExtra') ?? getAttr(prefsNode, 'DT_32BitFPExtra') ?? '0',
        );
        const wb = Number.parseFloat(wbAttr);
        if (Number.isFinite(pos) && Number.isFinite(wb)) {
          defaultBiex = normalizeFlowJoV9BiexParams(262144, wb, pos, neg);
        }
      }
    }
  }

  return { byMatrixAndChannel, byChannel, defaultBiex };
}

function buildFlowJoV9SampleTransforms(
  sNode: XmlNode,
  compMatrixName: string | undefined,
  registry: FlowJoV9CalibrationRegistry,
  existingTransforms: Record<string, TransformSpec>,
): Record<string, TransformSpec> {
  const out: Record<string, TransformSpec> = Object.create(null);
  for (const [k, v] of Object.entries(existingTransforms)) {
    out[k] = v;
  }

  const lookupBiex = (chName: string, fallbackMax: number): TransformSpec | undefined => {
    if (compMatrixName) {
      const exact = registry.byMatrixAndChannel.get(`${compMatrixName}|${chName}`);
      if (exact) return exact;
    }
    const direct = registry.byChannel.get(chName);
    if (direct) return direct;
    if (registry.defaultBiex) {
      if (registry.defaultBiex.type === 'logicle' && fallbackMax > 0 && fallbackMax !== 262144) {
        return { ...registry.defaultBiex, T: fallbackMax };
      }
      return registry.defaultBiex;
    }
    return undefined;
  };

  for (const paramNode of findChildren(sNode, 'Parameter')) {
    const rawName = (getAttr(paramNode, 'name') ?? '').trim();
    if (!rawName) continue;
    const { name: chName } = normalizeFlowJoV9ChannelName(rawName);
    if (!chName || Object.prototype.hasOwnProperty.call(out, chName)) continue;

    const logAttr = (getAttr(paramNode, 'log') ?? '0').trim();
    const lowVal = Number.parseFloat(getAttr(paramNode, 'lowValue') ?? '0');
    const highVal = Number.parseFloat(getAttr(paramNode, 'highValue') ?? '262144');
    const safeMin = Number.isFinite(lowVal) ? lowVal : 0;
    const safeMax = Number.isFinite(highVal) && highVal > safeMin ? highVal : Math.max(safeMin + 1, 262144);

    if (logAttr === '1' || logAttr.toLowerCase() === 'true') {
      const biex = lookupBiex(chName, safeMax);
      if (biex) {
        out[chName] = biex;
      }
    } else {
      out[chName] = { type: 'linear', min: safeMin, max: safeMax };
    }
  }

  // Also register any matrix-specific CalibrationTables for channels not listed in <Parameter>
  if (compMatrixName) {
    const prefix = `${compMatrixName}|`;
    for (const [key, spec] of registry.byMatrixAndChannel.entries()) {
      if (key.startsWith(prefix)) {
        const chName = key.slice(prefix.length);
        if (chName && !Object.prototype.hasOwnProperty.call(out, chName)) {
          out[chName] = spec;
        }
      }
    }
  }

  return out;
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

  const extractV9Axes = (el: XmlNode, parentGateEl?: XmlNode): [string, string] => {
    let xCh =
      getAttr(el, 'xAxisName') ??
      getAttr(el, 'xParam') ??
      (parentGateEl ? getAttr(parentGateEl, 'xAxisName') ?? getAttr(parentGateEl, 'xParam') : undefined) ??
      getAttr(popNode, 'xAxisName') ??
      '';
    let yCh =
      getAttr(el, 'yAxisName') ??
      getAttr(el, 'yParam') ??
      (parentGateEl ? getAttr(parentGateEl, 'yAxisName') ?? getAttr(parentGateEl, 'yParam') : undefined) ??
      getAttr(popNode, 'yAxisName') ??
      '';
    if (!xCh || !yCh) {
      for (const desc of el.children) {
        if (!xCh) xCh = getAttr(desc, 'xAxisName') ?? getAttr(desc, 'xParam') ?? '';
        if (!yCh) yCh = getAttr(desc, 'yAxisName') ?? getAttr(desc, 'yParam') ?? '';
      }
    }
    if (!xCh || !yCh) {
      const paramNames =
        findChild(el, 'ParameterNames') ??
        (parentGateEl ? findChild(parentGateEl, 'ParameterNames') : undefined) ??
        findChild(popNode, 'ParameterNames');
      if (paramNames) {
        const strs = findDescendants(paramNames, 'String')
          .map((s) => s.text.trim())
          .filter(Boolean);
        if (!xCh && strs[0]) xCh = strs[0];
        if (!yCh && strs[1]) yCh = strs[1];
      }
    }
    if (!xCh || !yCh) {
      const graphEl =
        findChild(el, 'Graph') ??
        (parentGateEl ? findChild(parentGateEl, 'Graph') : undefined) ??
        findChild(popNode, 'Graph');
      if (graphEl) {
        const axes = findChildren(graphEl, 'Axis');
        if (!xCh && axes[0]) xCh = getAttr(axes[0], 'name') ?? '';
        if (!yCh && axes[1]) yCh = getAttr(axes[1], 'name') ?? '';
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

  const extractV9Vertices = (node: XmlNode): Array<[number, number]> => {
    const vertexNodes = [...findChildren(node, 'Vertex'), ...findDescendants(node, 'Vertex')];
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
    return vertices;
  };

  const lookupSampleTx = (chName: string): TransformSpec | undefined => {
    if (!ctx.transforms) return undefined;
    if (Object.prototype.hasOwnProperty.call(ctx.transforms, chName)) return ctx.transforms[chName];
    return undefined;
  };

  const isAxisAlignedRect4 = (verts: readonly [number, number][]): {
    xMin: number;
    xMax: number;
    yMin: number;
    yMax: number;
  } | null => {
    if (verts.length !== 4) return null;
    const xs = verts.map((v) => v[0]);
    const ys = verts.map((v) => v[1]);
    const xMin = Math.min(...xs);
    const xMax = Math.max(...xs);
    const yMin = Math.min(...ys);
    const yMax = Math.max(...ys);
    const xTol = Math.max(1e-6, (xMax - xMin) * 1e-6);
    const yTol = Math.max(1e-6, (yMax - yMin) * 1e-6);
    for (const [vx, vy] of verts) {
      const onX = Math.abs(vx - xMin) <= xTol || Math.abs(vx - xMax) <= xTol;
      const onY = Math.abs(vy - yMin) <= yTol || Math.abs(vy - yMax) <= yTol;
      if (!onX || !onY) return null;
    }
    return { xMin, xMax, yMin, yMax };
  };

  const buildV9EllipseFromAntipodalVertices = (
    verts: readonly [number, number][],
    xCh: string,
    yCh: string,
    id: string,
    negated: boolean,
    compRef: string | undefined,
  ): GateNode | null => {
    if (verts.length !== 4) return null;
    const xTx = lookupSampleTx(xCh);
    const yTx = lookupSampleTx(yCh);
    const useDisplay =
      (xTx !== undefined && xTx.type !== 'linear') ||
      (yTx !== undefined && yTx.type !== 'linear');

    const effXTx: TransformSpec | undefined = useDisplay
      ? (xTx ?? { type: 'linear', min: 0, max: 262144 })
      : undefined;
    const effYTx: TransformSpec | undefined = useDisplay
      ? (yTx ?? { type: 'linear', min: 0, max: 262144 })
      : undefined;

    const pts: Array<[number, number]> = verts.map(([vx, vy]) => [
      effXTx ? forwardTransformValue(vx, effXTx) : vx,
      effYTx ? forwardTransformValue(vy, effYTx) : vy,
    ]);
    if (pts.some(([px, py]) => !Number.isFinite(px) || !Number.isFinite(py))) return null;

    // FlowJo v9 stores 4 axis endpoints (either antipodal pairs (p0,p1),(p2,p3) OR cyclic order (p0,p1,p2,p3)).
    // Identify the true antipodal axis pairing by finding the pairing whose two midpoints coincide
    // and yields a positive-definite quadratic form C = a*a^T + b*b^T.
    const pairings: ReadonlyArray<readonly [[number, number], [number, number]]> = [
      [[0, 1], [2, 3]],
      [[0, 2], [1, 3]],
      [[0, 3], [1, 2]],
    ];
    let bestC: { cx: number; cy: number; c00: number; c01: number; c11: number; midErr: number } | null = null;
    for (const [[i0, i1], [i2, i3]] of pairings) {
      const m1x = 0.5 * (pts[i0][0] + pts[i1][0]);
      const m1y = 0.5 * (pts[i0][1] + pts[i1][1]);
      const m2x = 0.5 * (pts[i2][0] + pts[i3][0]);
      const m2y = 0.5 * (pts[i2][1] + pts[i3][1]);
      const ax = 0.5 * (pts[i1][0] - pts[i0][0]);
      const ay = 0.5 * (pts[i1][1] - pts[i0][1]);
      const bx = 0.5 * (pts[i3][0] - pts[i2][0]);
      const by = 0.5 * (pts[i3][1] - pts[i2][1]);
      const c00 = ax * ax + bx * bx;
      const c01 = ax * ay + bx * by;
      const c11 = ay * ay + by * by;
      const det = c00 * c11 - c01 * c01;
      if (!(c00 > 0) || !(c11 > 0) || !(det > 1e-24 * c00 * c11)) continue;
      const midErr = Math.hypot(m1x - m2x, m1y - m2y);
      if (!bestC || midErr < bestC.midErr) {
        bestC = {
          cx: 0.5 * (m1x + m2x),
          cy: 0.5 * (m1y + m2y),
          c00,
          c01,
          c11,
          midErr,
        };
      }
    }
    if (!bestC) return null;

    const { rx, ry, angleRad } = covarianceToEllipse(bestC.c00, bestC.c01, bestC.c11, 1);
    return {
      id,
      name: popName,
      parentId: parentGateId,
      type: 'ellipse',
      xChannel: xCh,
      yChannel: yCh,
      cx: bestC.cx,
      cy: bestC.cy,
      rx,
      ry,
      angleRad,
      coordinateSpace: useDisplay ? 'display' : 'raw',
      ...(effXTx ? { xTransform: effXTx } : {}),
      ...(effYTx ? { yTransform: effYTx } : {}),
      ...(negated ? { complement: true } : {}),
      ...(compRef ? { compensationRef: compRef } : {}),
      metadata: { proposedBy: 'wsp' },
    };
  };

  const extractV9RangeBounds = (
    el: XmlNode,
  ): { min: number; max: number } | null => {
    const minRaw = getAttr(el, 'min') ?? getAttr(el, 'low');
    const maxRaw = getAttr(el, 'max') ?? getAttr(el, 'high');
    if (minRaw !== undefined || maxRaw !== undefined) {
      const min = minRaw !== undefined ? Number.parseFloat(minRaw) : -Infinity;
      const max = maxRaw !== undefined ? Number.parseFloat(maxRaw) : Infinity;
      if (!Number.isNaN(min) && !Number.isNaN(max)) {
        return { min: Math.min(min, max), max: Math.max(min, max) };
      }
    }
    // FlowJo v9 histogram <Range> stores endpoints inside <Polygon><Vertex x="..." y="..."/>
    const verts = extractV9Vertices(el);
    if (verts.length >= 2) {
      const xs = verts.map((v) => v[0]);
      return { min: Math.min(...xs), max: Math.max(...xs) };
    }
    // Fallback for x-only <Vertex x="..."/>
    const xOnly: number[] = [];
    for (const vn of [...findChildren(el, 'Vertex'), ...findDescendants(el, 'Vertex')]) {
      const xAttr = getAttr(vn, 'x');
      if (xAttr !== undefined) {
        const xv = Number.parseFloat(xAttr);
        if (Number.isFinite(xv)) xOnly.push(xv);
      }
    }
    if (xOnly.length >= 2) {
      return { min: Math.min(...xOnly), max: Math.max(...xOnly) };
    }
    return null;
  };

  for (const container of searchNodes) {
    // 1. FlowJo v9 <PolygonGate> wrapper (contains <Range>, <Ellipse>, <PolyRect>, or <Polygon>) OR direct <PolyRect>/<Polygon>
    const polyGateEl = findChild(container, 'PolygonGate');
    const directPolyRectEl = !polyGateEl ? findChild(container, 'PolyRect') : undefined;
    const directPolyEl = !polyGateEl && !directPolyRectEl ? findChild(container, 'Polygon') : undefined;
    const polyRoot = polyGateEl ?? directPolyRectEl ?? directPolyEl;

    if (polyRoot) {
      const innerRange = polyGateEl
        ? (findChild(polyGateEl, 'Range') ?? findChild(polyGateEl, 'RangeGate'))
        : undefined;
      if (innerRange) {
        const [rawXCh] = extractV9Axes(innerRange, polyGateEl);
        const normX = normalizeFlowJoV9ChannelName(rawXCh);
        const xCh = normX.name;
        const negated =
          isFlowJoV9Negated(popNode) ||
          isFlowJoV9Negated(gateWrap) ||
          isFlowJoV9Negated(polyGateEl) ||
          isFlowJoV9Negated(innerRange);
        const compRef = normX.isCompensated ? (ctx.compensationRef ?? 'FCS') : undefined;
        const bounds = extractV9RangeBounds(innerRange);
        if (xCh && bounds) {
          const id = ensureUniqueGateId(
            getAttr(innerRange, 'id') ??
              (polyGateEl ? getAttr(polyGateEl, 'id') : undefined) ??
              getAttr(popNode, 'id') ??
              `fj9_range_${ctx.out.length + 1}`,
            ctx.usedIds,
          );
          return [
            {
              id,
              name: popName,
              parentId: parentGateId,
              type: 'range',
              xChannel: xCh,
              min: bounds.min,
              max: bounds.max,
              coordinateSpace: 'raw',
              ...(negated ? { complement: true } : {}),
              ...(compRef ? { compensationRef: compRef } : {}),
              metadata: { proposedBy: 'wsp' },
            },
          ];
        }
        ctx.unsupportedV9Tags?.add(innerRange.localName);
        return [];
      }

      const innerEllipse = polyGateEl ? findChild(polyGateEl, 'Ellipse') : undefined;
      const innerPolyRect = polyGateEl ? findChild(polyGateEl, 'PolyRect') : directPolyRectEl;
      const innerPoly = polyGateEl ? findChild(polyGateEl, 'Polygon') : directPolyEl;
      const shapeEl = innerEllipse ?? innerPolyRect ?? innerPoly ?? polyRoot;

      const negated =
        isFlowJoV9Negated(popNode) ||
        isFlowJoV9Negated(gateWrap) ||
        isFlowJoV9Negated(polyGateEl) ||
        isFlowJoV9Negated(shapeEl);

      const [rawXCh, rawYCh] = extractV9Axes(shapeEl, polyGateEl);
      const normX = normalizeFlowJoV9ChannelName(rawXCh);
      const normY = normalizeFlowJoV9ChannelName(rawYCh);
      const xCh = normX.name;
      const yCh = normY.name;
      const compRef =
        normX.isCompensated || normY.isCompensated
          ? (ctx.compensationRef ?? 'FCS')
          : undefined;
      const vertices = extractV9Vertices(shapeEl);

      // 1a. FlowJo v9 <PolygonGate><Ellipse><Polygon> (4 antipodal ellipse endpoints)
      if (innerEllipse && xCh && yCh && vertices.length === 4) {
        const id = ensureUniqueGateId(
          getAttr(innerEllipse, 'id') ??
            getAttr(polyRoot, 'id') ??
            getAttr(popNode, 'id') ??
            `fj9_ell_${ctx.out.length + 1}`,
          ctx.usedIds,
        );
        const ellGate = buildV9EllipseFromAntipodalVertices(
          vertices,
          xCh,
          yCh,
          id,
          negated,
          compRef,
        );
        if (ellGate) return [ellGate];
      }

      // 1b. FlowJo v9 <PolyRect> axis-aligned rectangle (monotone-transform invariant in raw space)
      if (innerPolyRect && xCh && yCh && vertices.length === 4) {
        const rectBounds = isAxisAlignedRect4(vertices);
        if (rectBounds) {
          const id = ensureUniqueGateId(
            getAttr(innerPolyRect, 'id') ??
              getAttr(polyRoot, 'id') ??
              getAttr(popNode, 'id') ??
              `fj9_rect_${ctx.out.length + 1}`,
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
              xMin: rectBounds.xMin,
              xMax: rectBounds.xMax,
              yMin: rectBounds.yMin,
              yMax: rectBounds.yMax,
              coordinateSpace: 'raw',
              ...(negated ? { complement: true } : {}),
              ...(compRef ? { compensationRef: compRef } : {}),
              metadata: { proposedBy: 'wsp' },
            },
          ];
        }
      }

      // 1c. General FlowJo v9 <Polygon> (display-space if nonlinear axis transform is present, else raw)
      if (xCh && yCh && vertices.length >= 3) {
        const id = ensureUniqueGateId(
          getAttr(shapeEl, 'id') ??
            getAttr(polyRoot, 'id') ??
            getAttr(popNode, 'id') ??
            `fj9_poly_${ctx.out.length + 1}`,
          ctx.usedIds,
        );
        const xTx = lookupSampleTx(xCh);
        const yTx = lookupSampleTx(yCh);
        const useDisplay =
          (xTx !== undefined && xTx.type !== 'linear') ||
          (yTx !== undefined && yTx.type !== 'linear');

        if (useDisplay) {
          const effXTx: TransformSpec = xTx ?? { type: 'linear', min: 0, max: 262144 };
          const effYTx: TransformSpec = yTx ?? { type: 'linear', min: 0, max: 262144 };
          const dispVerts: Array<[number, number]> = vertices.map(([vx, vy]) => [
            forwardTransformValue(vx, effXTx),
            forwardTransformValue(vy, effYTx),
          ]);
          if (dispVerts.every(([px, py]) => Number.isFinite(px) && Number.isFinite(py))) {
            return [
              {
                id,
                name: popName,
                parentId: parentGateId,
                type: 'polygon',
                xChannel: xCh,
                yChannel: yCh,
                vertices: dispVerts,
                coordinateSpace: 'display',
                xTransform: effXTx,
                yTransform: effYTx,
                ...(negated ? { complement: true } : {}),
                ...(compRef ? { compensationRef: compRef } : {}),
                metadata: { proposedBy: 'wsp' },
              },
            ];
          }
        }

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
            ...(negated ? { complement: true } : {}),
            ...(compRef ? { compensationRef: compRef } : {}),
            metadata: { proposedBy: 'wsp' },
          },
        ];
      }
      ctx.unsupportedV9Tags?.add(polyRoot.localName);
      return [];
    }

    // 2. FlowJo v9 <Range> / <RangeGate>
    const rangeEl = findChild(container, 'Range') ?? findChild(container, 'RangeGate');
    if (rangeEl) {
      const [rawXCh] = extractV9Axes(rangeEl);
      const normX = normalizeFlowJoV9ChannelName(rawXCh);
      const xCh = normX.name;
      const negated =
        isFlowJoV9Negated(popNode) || isFlowJoV9Negated(gateWrap) || isFlowJoV9Negated(rangeEl);
      const compRef = normX.isCompensated ? (ctx.compensationRef ?? 'FCS') : undefined;
      const bounds = extractV9RangeBounds(rangeEl);
      if (xCh && bounds) {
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
            min: bounds.min,
            max: bounds.max,
            coordinateSpace: 'raw',
            ...(negated ? { complement: true } : {}),
            ...(compRef ? { compensationRef: compRef } : {}),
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
      const [rawXCh, rawYCh] = extractV9Axes(rectEl);
      const normX = normalizeFlowJoV9ChannelName(rawXCh);
      const normY = normalizeFlowJoV9ChannelName(rawYCh);
      const xCh = normX.name;
      const yCh = normY.name;
      const negated =
        isFlowJoV9Negated(popNode) || isFlowJoV9Negated(gateWrap) || isFlowJoV9Negated(rectEl);
      const compRef =
        normX.isCompensated || normY.isCompensated ? (ctx.compensationRef ?? 'FCS') : undefined;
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
            ...(negated ? { complement: true } : {}),
            ...(compRef ? { compensationRef: compRef } : {}),
            metadata: { proposedBy: 'wsp' },
          },
        ];
      }
      ctx.unsupportedV9Tags?.add(rectEl.localName);
      return [];
    }

    // 4. FlowJo v9 <Ellipse> / <EllipseGate> (antipodal 4-vertex OR attribute-based)
    const ellEl = findChild(container, 'Ellipse') ?? findChild(container, 'EllipseGate');
    if (ellEl) {
      const [rawXCh, rawYCh] = extractV9Axes(ellEl);
      const normX = normalizeFlowJoV9ChannelName(rawXCh);
      const normY = normalizeFlowJoV9ChannelName(rawYCh);
      const xCh = normX.name;
      const yCh = normY.name;
      const negated =
        isFlowJoV9Negated(popNode) || isFlowJoV9Negated(gateWrap) || isFlowJoV9Negated(ellEl);
      const compRef =
        normX.isCompensated || normY.isCompensated ? (ctx.compensationRef ?? 'FCS') : undefined;
      const vertices = extractV9Vertices(ellEl);
      if (xCh && yCh && vertices.length === 4) {
        const id = ensureUniqueGateId(
          getAttr(ellEl, 'id') ?? getAttr(popNode, 'id') ?? `fj9_ell_${ctx.out.length + 1}`,
          ctx.usedIds,
        );
        const ellGate = buildV9EllipseFromAntipodalVertices(
          vertices,
          xCh,
          yCh,
          id,
          negated,
          compRef,
        );
        if (ellGate) return [ellGate];
      }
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
            ...(negated ? { complement: true } : {}),
            ...(compRef ? { compensationRef: compRef } : {}),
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
          inner.localName === 'CurlyQuad' ||
          findChildren(inner, 'dimension').length > 0 ||
          findChildren(inner, 'divider').length > 0 ||
          findChildren(inner, 'vertex').some((v) => findChildren(v, 'coordinate').length > 0);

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
        // Inspect batch classification BEFORE ensureUniqueGateId renames helper IDs (e.g. __inner -> __inner_2)
        const origFirstId = parsed[0]?.id ?? '';
        const lastOrigParsed = parsed[parsed.length - 1];
        const isInvertedBatch =
          parsed.length >= 2 &&
          lastOrigParsed !== undefined &&
          lastOrigParsed.type === 'boolean' &&
          lastOrigParsed.op === 'NOT' &&
          (wrapInverted || origFirstId.endsWith('__inner'));

        const isNestedBoolBatch =
          parsed.length >= 2 &&
          parsed.every((g) => g.type === 'boolean') &&
          (inner.localName === 'BooleanGate' ||
            origFirstId.includes('__sub_') ||
            origFirstId.includes('__comp_'));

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
  const unmixingModels: SpectralUnmixingModel[] = [];
  const matrixSigToId = new Map<string, string>();
  const usedMatrixIds = new Set<string>();
  const unmixSigToId = new Map<string, string>();
  const usedUnmixIds = new Set<string>();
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

  const registerUnmixingModel = (
    model: SpectralUnmixingModel,
    disambigSuffix?: string,
  ): string => {
    const sig = JSON.stringify({
      detectors: model.detectors,
      endmembers: model.endmembers,
      signatures: model.signatures,
      method: model.method,
    });
    const existingSameContent = unmixSigToId.get(sig);
    if (existingSameContent) {
      return existingSameContent;
    }
    let finalId = model.id || 'wsp_spectral';
    if (usedUnmixIds.has(finalId)) {
      const candidate = disambigSuffix
        ? `${finalId}_${disambigSuffix}`
        : `${finalId}_${usedUnmixIds.size + 1}`;
      let unique = candidate;
      let idx = 2;
      while (usedUnmixIds.has(unique)) {
        unique = `${candidate}_${idx++}`;
      }
      finalId = unique;
    }
    usedUnmixIds.add(finalId);
    unmixSigToId.set(sig, finalId);
    unmixingModels.push({
      ...model,
      id: finalId,
    });
    return finalId;
  };

  // Capture top-level workspace spillover & spectral matrices (FlowJo v10 <Matrices> & FlowJo v9 <CompensationMatrices>)
  const matricesNode = findChild(root, 'Matrices');
  if (matricesNode) {
    for (const matNode of findDescendants(matricesNode, 'spilloverMatrix')) {
      const parsed = parseSpilloverMatrixNode(matNode);
      if (!parsed) continue;
      if (parsed.kind === 'spectral') {
        registerUnmixingModel(parsed.spectralModel);
      } else {
        registerSpilloverMatrix(parsed);
      }
    }
  }
  const v9RootCompEntries: Array<{
    registeredId: string;
    name: string;
    spillover: SpilloverMatrixData;
  }> = [];
  const v9CompMatricesNode = findChild(root, 'CompensationMatrices');
  const v9MatrixNodes = v9CompMatricesNode
    ? findChildren(v9CompMatricesNode, 'CompensationMatrix')
    : findDescendants(root, 'CompensationMatrix');
  for (const v9MatNode of v9MatrixNodes) {
    const parsed = parseFlowJoV9CompensationMatrixNode(v9MatNode);
    if (parsed) {
      const registeredId = registerSpilloverMatrix(parsed);
      v9RootCompEntries.push({
        registeredId,
        name: parsed.name,
        spillover: parsed.spillover,
      });
    }
  }
  const unsupportedV9Tags = new Set<string>();
  const isFlowJoV9 =
    version === '2.0' ||
    /^9\./.test(getAttr(root, 'flowJoVersion') ?? '') ||
    v9RootCompEntries.length > 0 ||
    findChild(root, 'CalibrationTables') !== undefined;
  const v9CalibrationRegistry = isFlowJoV9
    ? parseFlowJoV9CalibrationTables(root)
    : undefined;

  // Parse FlowJo <Groups>/<GroupNode> membership and group-level template gates
  const groups: WorkspaceGroup[] = [];
  const sampleToGroupIds = new Map<string, string[]>();
  const groupNameById = new Map<string, string>();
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
      groupNameById.set(gId, gName);

      const groupInner = findChild(gn, 'Group');
      const refsContainer = groupInner ? findChild(groupInner, 'SampleRefs') : findChild(gn, 'SampleRefs');
      if (refsContainer) {
        for (const sRef of findChildren(refsContainer, 'SampleRef')) {
          const sid = getAttr(sRef, 'sampleID');
          if (sid) {
            const list = sampleToGroupIds.get(sid) ?? [];
            if (!list.includes(gId)) list.push(gId);
            sampleToGroupIds.set(sid, list);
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
  const usedSampleIds = new Set<string>();

  for (let i = 0; i < sampleNodes.length; i++) {
    const sNode = sampleNodes[i];
    const dataSet = findChild(sNode, 'DataSet');
    const sampleNode = findChild(sNode, 'SampleNode');
    const rawSampleId =
      (sampleNode && getAttr(sampleNode, 'sampleID')) ??
      (dataSet && getAttr(dataSet, 'sampleID')) ??
      String(i + 1);
    let sampleId = rawSampleId;
    if (usedSampleIds.has(sampleId)) {
      let suffixIdx = 2;
      while (usedSampleIds.has(`${rawSampleId}_${suffixIdx}`)) suffixIdx++;
      sampleId = `${rawSampleId}_${suffixIdx}`;
    }
    usedSampleIds.add(sampleId);

    // Extract FlowJo sample keywords ($TIMESTEP, FJ_CompMatrixName, $FIL) first so FlowJo v9
    // sample naming, compensation matrices & calibration tables resolve before parsing sample gates.
    const keywordsNode = findChild(sNode, 'Keywords');
    let sampleTimestep: number | undefined;
    let fjCompMatrixName: string | undefined;
    let sampleFilKeyword: string | undefined;
    if (keywordsNode) {
      for (const kw of findChildren(keywordsNode, 'Keyword')) {
        const kwName = (getAttr(kw, 'name') ?? '').trim();
        const kwUpper = kwName.toUpperCase();
        if (kwUpper === '$TIMESTEP') {
          const val = Number.parseFloat(getAttr(kw, 'value') ?? '');
          if (Number.isFinite(val) && val > 0 && val !== 1) sampleTimestep = val;
        } else if (kwUpper === 'FJ_COMPMATRIXNAME') {
          const val = (getAttr(kw, 'value') ?? '').trim();
          if (val) fjCompMatrixName = val;
        } else if (kwUpper === '$FIL') {
          const val = (getAttr(kw, 'value') ?? '').trim();
          if (val) sampleFilKeyword = val;
        }
      }
    }

    const rawSampleNodeName = sampleNode ? (getAttr(sampleNode, 'name') ?? '').trim() : '';
    const uriBasename = dataSet ? (getAttr(dataSet, 'uri')?.split('/').pop() ?? '').trim() : '';
    const preferFilOverTruncated =
      Boolean(sampleFilKeyword) &&
      (!rawSampleNodeName ||
        (sampleFilKeyword!.length > rawSampleNodeName.length &&
          sampleFilKeyword!.toLowerCase().startsWith(rawSampleNodeName.toLowerCase())) ||
        (isFlowJoV9 && !rawSampleNodeName.toLowerCase().endsWith('.fcs')));
    const name =
      (preferFilOverTruncated ? sampleFilKeyword : undefined) ||
      rawSampleNodeName ||
      uriBasename ||
      sampleFilKeyword ||
      `Sample_${i + 1}`;
    const uri = (dataSet && getAttr(dataSet, 'uri')) ?? name;
    const rawSampleCount = sampleNode ? Number.parseInt(getAttr(sampleNode, 'count') ?? '', 10) : NaN;
    const eventCount = Number.isSafeInteger(rawSampleCount) && rawSampleCount >= 0 ? rawSampleCount : undefined;

    const spillNode = findChild(sNode, 'spilloverMatrix');
    const v9SpillNode = !spillNode ? findChild(sNode, 'CompensationMatrix') : undefined;
    const parsedMatrix: ParsedWspMatrixNode | undefined = spillNode
      ? parseSpilloverMatrixNode(spillNode)
      : v9SpillNode
        ? (() => {
            const v9 = parseFlowJoV9CompensationMatrixNode(v9SpillNode);
            return v9 ? ({ kind: 'spillover', ...v9 } as ParsedWspMatrixNode) : undefined;
          })()
        : undefined;
    const sampleCompPrefix = parsedMatrix?.prefix;
    const sampleCompSuffix = parsedMatrix?.suffix;
    let parsedSpill: { id: string; name: string; spillover: SpilloverMatrixData } | undefined =
      parsedMatrix?.kind === 'spillover' ? parsedMatrix : undefined;
    const parsedSpectral: SpectralUnmixingModel | undefined =
      parsedMatrix?.kind === 'spectral' ? parsedMatrix.spectralModel : undefined;
    let spilloverMatrixId = parsedSpill ? registerSpilloverMatrix(parsedSpill, sampleId) : undefined;
    const unmixingModelId = parsedSpectral
      ? registerUnmixingModel(parsedSpectral, sampleId)
      : undefined;
    let resolvedCompMatrixName = parsedSpill?.name ?? parsedSpectral?.name ?? fjCompMatrixName;

    // Resolve FlowJo v9 root <CompensationMatrices> binding via FJ_CompMatrixName or 1-based compensationID
    if (!spilloverMatrixId && v9RootCompEntries.length > 0) {
      let matchedEntry = fjCompMatrixName
        ? v9RootCompEntries.find((e) => e.name === fjCompMatrixName)
        : undefined;
      if (!matchedEntry) {
        const compIdAttr = (getAttr(sNode, 'compensationID') ?? '').trim();
        if (compIdAttr) {
          matchedEntry = v9RootCompEntries.find(
            (e) => e.registeredId === compIdAttr || e.name === compIdAttr,
          );
          if (!matchedEntry && /^\d+$/.test(compIdAttr)) {
            const idx1 = Number.parseInt(compIdAttr, 10);
            if (idx1 >= 1 && idx1 <= v9RootCompEntries.length) {
              matchedEntry = v9RootCompEntries[idx1 - 1];
            }
          }
        }
      }
      if (matchedEntry) {
        spilloverMatrixId = matchedEntry.registeredId;
        parsedSpill = {
          id: matchedEntry.registeredId,
          name: matchedEntry.name,
          spillover: matchedEntry.spillover,
        };
        resolvedCompMatrixName = matchedEntry.name;
      }
    }

    const txNode = findChild(sNode, 'Transformations');
    const parsedV10Transforms = parseWspTransforms(txNode);
    const transforms =
      isFlowJoV9 && v9CalibrationRegistry
        ? buildFlowJoV9SampleTransforms(
            sNode,
            resolvedCompMatrixName,
            v9CalibrationRegistry,
            parsedV10Transforms,
          )
        : parsedV10Transforms;

    let timeLinearGain: number | undefined;
    for (const [k, tx] of Object.entries(transforms)) {
      if (/^(?:time|hdr-?t)$/i.test(k.trim()) && tx.type === 'linear' && tx.gain !== undefined && tx.gain > 0 && tx.gain !== 1) {
        timeLinearGain = tx.gain;
        break;
      }
    }
    const effectiveTimeScale = timeLinearGain ?? sampleTimestep;
    // Keep Time transforms in gate-coordinate units (seconds, with `gain` stripped) DURING
    // collectPopulations so display-space polygon vertices in seconds project accurately to [0, 1],
    // then rescale both transforms and raw gate coordinates to raw FCS ticks afterward (no gain^2).
    const parseTransforms: Record<string, TransformSpec> = Object.create(null);
    for (const [k, tx] of Object.entries(transforms)) {
      if (effectiveTimeScale && /^(?:time|hdr-?t)$/i.test(k.trim()) && tx.type === 'linear') {
        const { gain: _dropGain, ...txNoGain } = tx;
        parseTransforms[k] = txNoGain;
      } else {
        parseTransforms[k] = tx;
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
        transforms: parseTransforms,
        compensationRef: spilloverMatrixId,
        warnings,
        unsupportedV9Tags,
      };
      collectPopulations(popRoot, null, '', ctx);
      resolveBooleanRefs(name, gates, ctx);
      validateWspGateGraph(gates);
    }

    // Now convert Time linear transforms from seconds to raw FCS ticks (with `gain` removed so
    // forwardTransformValue never applies gain twice!).
    const tickTimeTransforms = new Map<string, TransformSpec>();
    if (effectiveTimeScale) {
      const inv = 1 / effectiveTimeScale;
      for (const [k, tx] of Object.entries(transforms)) {
        if (/^(?:time|hdr-?t)$/i.test(k.trim()) && tx.type === 'linear') {
          const { gain: _dropGain, ...txNoGain } = tx;
          const rescaled: TransformSpec = {
            ...txNoGain,
            min: tx.min !== undefined ? tx.min * inv : tx.min,
            max: tx.max !== undefined ? tx.max * inv : tx.max,
          };
          transforms[k] = rescaled;
          tickTimeTransforms.set(k.trim().toLowerCase(), rescaled);
        }
      }
    }

    const rescaleTimeAxisGates = (list: GateNode[], ts: number | undefined): GateNode[] => {
      if (!ts || !(ts > 0) || ts === 1) return list;
      const isTime = (ch: string) => /^(?:time|hdr-?t)$/i.test(ch.trim());
      const lookupTickTx = (ch: string, origTx?: TransformSpec): TransformSpec | undefined => {
        const found = tickTimeTransforms.get(ch.trim().toLowerCase());
        if (found) return found;
        if (origTx && origTx.type === 'linear') {
          const { gain: _dropGain, ...noGain } = origTx;
          return {
            ...noGain,
            min: origTx.min !== undefined ? origTx.min * (1 / ts) : origTx.min,
            max: origTx.max !== undefined ? origTx.max * (1 / ts) : origTx.max,
          };
        }
        return origTx;
      };
      const inv = 1 / ts;
      const scaleFinite = (v: number) => (Number.isFinite(v) ? v * inv : v);
      return list.map((g) => {
        if (g.type === 'boolean') return g;
        const isRawSpace = (g.coordinateSpace ?? 'raw') === 'raw';
        if (g.type === 'range') {
          if (!isTime(g.xChannel)) return g;
          if (!isRawSpace) {
            return { ...g, xTransform: lookupTickTx(g.xChannel, g.xTransform) };
          }
          return { ...g, min: scaleFinite(g.min), max: scaleFinite(g.max) };
        }
        const sx = isTime(g.xChannel);
        const sy = isTime(g.yChannel);
        if (!sx && !sy) return g;
        if (!isRawSpace) {
          return {
            ...g,
            ...(sx ? { xTransform: lookupTickTx(g.xChannel, g.xTransform) } : {}),
            ...(sy ? { yTransform: lookupTickTx(g.yChannel, g.yTransform) } : {}),
          };
        }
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
        if (g.type === 'ellipse') {
          const factorX = sx ? inv : 1;
          const factorY = sy ? inv : 1;
          const [[c00, c01], [, c11]] = ellipseToCovariance(g.rx, g.ry, g.angleRad);
          const { rx, ry, angleRad } = covarianceToEllipse(
            factorX * factorX * c00,
            factorX * factorY * c01,
            factorY * factorY * c11,
            1,
          );
          return {
            ...g,
            cx: sx ? scaleFinite(g.cx) : g.cx,
            cy: sy ? scaleFinite(g.cy) : g.cy,
            rx,
            ry,
            angleRad,
          };
        }
        return g;
      });
    };

    // Preserve FlowJo v10 per-dimension compensation semantics encoded by channel prefix
    // (e.g. Comp-PE-A vs uncompensated PE-A, or custom spilloverMatrix prefix/suffix).
    const applyV10PrefixCompRefs = (
      list: GateNode[],
      compId: string | undefined,
      prefix: string | undefined,
      suffix: string | undefined,
    ): GateNode[] => {
      if (isFlowJoV9 || !compId) return list;
      const isPrefixed = (ch: string): boolean => {
        const t = ch.trim();
        if (/^(?:FJComp[-_]|Comp[-_]|Unmixed[-_])/i.test(t)) return true;
        if (prefix && prefix.length > 0 && t.startsWith(prefix)) {
          return !suffix || t.endsWith(suffix);
        }
        return false;
      };
      const dimCompFor = (ch: string, existing?: string): string => {
        if (existing) return existing;
        return isPrefixed(ch) ? compId : 'uncompensated';
      };
      return list.map((g) => {
        if (g.type === 'boolean') return g;
        if (g.compensationRef || g.xCompensationRef || g.yCompensationRef) return g;
        if (g.type === 'range') {
          return { ...g, compensationRef: dimCompFor(g.xChannel) };
        }
        const xRef = dimCompFor(g.xChannel);
        const yRef = dimCompFor(g.yChannel);
        if (xRef === yRef) {
          return { ...g, compensationRef: xRef };
        }
        return {
          ...g,
          compensationRef: xRef !== 'uncompensated' ? xRef : yRef,
          xCompensationRef: xRef,
          yCompensationRef: yRef,
        };
      });
    };

    const candidateGroupIds = sampleToGroupIds.get(rawSampleId) ?? sampleToGroupIds.get(sampleId) ?? [];
    const nonAllGroups = candidateGroupIds.filter(
      (gid) => (groupNameById.get(gid) ?? '').toLowerCase() !== 'all samples',
    );
    const orderedGroups = nonAllGroups.length > 0 ? nonAllGroups : candidateGroupIds;
    const groupWithGates = orderedGroups.find((gid) => (groupGatesMap.get(gid)?.length ?? 0) > 0);
    const groupId = groupWithGates ?? orderedGroups[orderedGroups.length - 1];
    let rawEffectiveGates: GateNode[];
    if (gates.length > 0) {
      rawEffectiveGates = gates;
    } else if (groupWithGates) {
      // Merge template gates from all groups this sample belongs to that define gates (deduped by ID)
      const merged: GateNode[] = [];
      const seenGateIds = new Set<string>();
      for (const gid of orderedGroups) {
        const gList = groupGatesMap.get(gid);
        if (!gList) continue;
        for (const g of gList) {
          if (!seenGateIds.has(g.id)) {
            seenGateIds.add(g.id);
            merged.push(g);
          }
        }
      }
      rawEffectiveGates = merged;
    } else {
      rawEffectiveGates = gates;
    }
    const compAnnotatedGates = applyV10PrefixCompRefs(
      rawEffectiveGates,
      spilloverMatrixId ?? unmixingModelId,
      sampleCompPrefix,
      sampleCompSuffix,
    );
    const effectiveGates = rescaleTimeAxisGates(compAnnotatedGates, effectiveTimeScale);

    samples.push({
      sampleId,
      name,
      uri,
      ...(groupId ? { groupId } : {}),
      ...(eventCount !== undefined ? { eventCount } : {}),
      ...(spilloverMatrixId ? { spilloverMatrixId } : {}),
      ...(unmixingModelId ? { unmixingModelId } : {}),
      gates: effectiveGates,
      spillover: parsedSpill?.spillover,
      ...(parsedSpectral ? { unmixingModel: parsedSpectral } : {}),
      transforms,
    });
  }

  // Catch any standalone spilloverMatrix outside <Matrices> and direct <Sample> children
  for (const matNode of findDescendants(root, 'spilloverMatrix')) {
    const parsed = parseSpilloverMatrixNode(matNode);
    if (!parsed) continue;
    if (parsed.kind === 'spectral') {
      registerUnmixingModel(parsed.spectralModel);
    } else {
      registerSpilloverMatrix(parsed);
    }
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
    ...(unmixingModels.length > 0 ? { unmixingModels } : {}),
    transforms: primaryTransforms,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}
