import type { Sample, SampleNameConfig, SampleNameMode } from './model';

export const DEFAULT_SAMPLE_NAME_CONFIG: SampleNameConfig = { mode: 'auto' };

export const SAMPLE_NAME_MODES: ReadonlyArray<{
  id: SampleNameMode;
  label: string;
  description: string;
}> = [
  {
    id: 'auto',
    label: 'Smart Auto',
    description: 'Uses disk filename; falls back to Tube / Specimen ($SRC) / $SMNO / $CELLS when filename is numeric or boilerplate.',
  },
  {
    id: 'filename',
    label: 'File Name',
    description: 'Exact .fcs / .lmd filename from disk.',
  },
  {
    id: 'fil',
    label: 'FCS $FIL Header',
    description: 'Internal $FIL keyword embedded inside the FCS file.',
  },
  {
    id: 'tube',
    label: 'Tube Name',
    description: 'TUBE NAME / TUBENAME keyword (BD FACSDiva, CytoFLEX, Cytek, Attune, Sony).',
  },
  {
    id: 'specimen_tube',
    label: 'Specimen · Tube',
    description: 'Combines SPECIMEN / GROUP NAME / $SRC and TUBE NAME keywords.',
  },
  {
    id: 'smno',
    label: 'Sample ID ($SMNO)',
    description: '$SMNO, SAMPLE ID, SAMPLE NAME, or Beckman @SAMPLEID1/@SAMPLEID2 keyword.',
  },
  {
    id: 'src',
    label: 'Source ($SRC)',
    description: '$SRC specimen source keyword.',
  },
  {
    id: 'well',
    label: 'Well ID',
    description: 'WELL ID / $WELLID / WELL NAME plate well keyword.',
  },
  {
    id: 'template',
    label: 'Custom Template',
    description: 'Combine any FCS keywords with {KEYWORD} tokens (e.g. {$SRC} · {TUBE NAME}).',
  },
];

const VALID_MODES = new Set<SampleNameMode>(SAMPLE_NAME_MODES.map((m) => m.id));

const PRIORITY_KEYWORDS = [
  'FILENAME',
  '$FIL',
  'TUBE NAME',
  'TUBE_NAME',
  'TUBENAME',
  'SPECIMEN NAME',
  'SPECIMEN_NAME',
  'SPECIMENNAME',
  'GROUP NAME',
  'GROUP_NAME',
  'GROUPNAME',
  '$SRC',
  '$SMNO',
  'SAMPLE ID',
  'SAMPLE_ID',
  'SAMPLEID',
  'SAMPLE NAME',
  'SAMPLE_NAME',
  'SAMPLENAME',
  '@SAMPLEID1',
  '@SAMPLEID2',
  '#SAMPLE',
  '$CELLS',
  'SAMPLE',
  'WELL ID',
  '$WELLID',
  'WELL_ID',
  'WELL NAME',
  '$PLATENAME',
  'PLATE NAME',
  'EXPERIMENT NAME',
  '$PROJ',
  '@TESTNAME',
  '@TUBENO',
  'PATIENT ID',
  '$LOCATIONID',
  '$DATE',
  '$BTIM',
  '$CYT',
  '$INST',
  '$OP',
];

const IGNORED_KEYWORD_RE =
  /^(?:\$P\d+|P\d+(?:DISPLAY|BS|MS|[A-Z0-9_]*)$|\$(?:BEGIN|END)(?:ANALYSIS|DATA|STEXT)$|\$(?:BYTEORD|DATATYPE|MODE|NEXTDATA|PAR|TOT|SPILL|SPILLOVER|TIMESTEP|UNICODE|ABRT|LOST|TR|GATING|SYS)$|\$DFC\d+TO\d+$|SPILL(?:OVER)?$|APPLY COMPENSATION|AUTOBS|CST\b|LASER|WINDOW EXTENSION|FSC ASF|THRESHOLD|EXPORT TIME|GUID$|CYTNUM$|CREATOR$|BD\$|CELLQUEST|flowCore_|FCSversion$|transformation$|originalGUID$|CH\d+[A-Z0-9_]*$|COMP(?:_|\d|[A-Z0-9_]*$)|AHCOMP|CGID$|CGNM$|TBID$|USRCTOT$|FILVER$|CYTEXPERT|SORTSTATS$|@(?!SAMPLEID|TESTNAME|TUBENO|PANEL|COMMENT|WORKLIST|RACK|POS|PATIENT)|#(?!SAMPLE(?:[\s_-]*(?:ID|NAME))?$)|\d+$)/i;

const SPECIMEN_KEYS = ['SPECIMEN NAME', 'SPECIMEN_NAME', 'SPECIMENNAME', 'GROUP NAME', 'GROUP_NAME', 'GROUPNAME'];
const TUBE_KEYS = ['TUBE NAME', 'TUBE_NAME', 'TUBENAME', '$TUBE'];
const SAMPLE_ID_KEYS = [
  'SAMPLE ID',
  'SAMPLE_ID',
  'SAMPLEID',
  'SAMPLE NAME',
  'SAMPLE_NAME',
  'SAMPLENAME',
  '@SAMPLEID1',
  '@SAMPLEID2',
  '@SAMPLEID3',
  '@SAMPLEID4',
  'SAMPLE',
  '#SAMPLE',
  'FJ_SAMPLE_ID',
];
const WELL_KEYS = ['WELL ID', '$WELLID', 'WELL_ID', 'WELLID', 'WELL NAME', 'WELLNAME', 'WELL', 'PLATE WELL'];

const CYTOMETER_EXT_RE = /\.(?:fcs|lmd|mqd|[A-H]\d{2})$/i;
const PURE_PUNCT_OR_DIGITS_RE = /^[\d\s._\-+#(),;:|/\\]+$/;
const BOILERPLATE_VALUE_RE =
  /^(?:untitled|n\/?a|none|null|unknown|unassigned|default(?:\s+(?:patient\s+(?:id|name)|sample|specimen|tube|group))?)$/i;
const GENERIC_GROUP_OR_TUBE_RE =
  /^(?:group[\s_-]*\d*|plate[\s_-]*\d+|specimen[\s_-]*\d+|tube[\s_-]*\d+|compensation)$/i;
const BARE_WELL_RE = /^[A-H](?:0?[1-9]|1[0-2])$/i;
const ISO_TS_RE =
  /^\d{4}[-_.]?\d{2}[-_.]?\d{2}[T _-]\d{2}[:\-_.]?\d{2}(?:[:\-_.]?\d{2})?(?:[._-]\d+)?Z?$/i;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:[\s._-]*\d+|\s*\(\d+\))?$/i;
const HEX_HASH_RE = /^(?=.*\d)[0-9a-f]{16,}(?:[._-]\d+)?$/i;

export function getKeywordCI(
  keywords: Record<string, string>,
  ...names: string[]
): string | undefined {
  for (const target of names) {
    if (Object.hasOwn(keywords, target)) {
      const val = keywords[target]?.trim();
      if (val) return val;
    }
    const lower = target.toLowerCase();
    for (const [k, v] of Object.entries(keywords)) {
      if (k.toLowerCase() === lower) {
        const val = v?.trim();
        if (val) return val;
      }
    }
  }
  return undefined;
}

function getFirstNonOpaqueKeyword(
  keywords: Record<string, string>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const val = getKeywordCI(keywords, key);
    if (val && !isOpaqueSampleName(val)) return val;
  }
  return undefined;
}

function isHardJunkValue(raw: string): boolean {
  const s = raw.trim();
  if (!s) return true;
  if (PURE_PUNCT_OR_DIGITS_RE.test(s)) return true;
  if (BOILERPLATE_VALUE_RE.test(s)) return true;
  return false;
}

export function stripFileName(raw: string, keepExtension = false): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const base = trimmed.split(/[\\/]/).at(-1)?.trim() ?? '';
  if (!base) return '';
  return keepExtension ? base : base.replace(CYTOMETER_EXT_RE, '');
}

/**
 * Detect instrument-generated numeric IDs, timestamps (including ISO-8601),
 * UUID/hex hashes (with optional suffix), generic boilerplate placeholders,
 * bare plate wells, and non-.fcs/.lmd cytometer extensions (.B08, .mqd, .F06).
 */
export function isOpaqueSampleName(name: string): boolean {
  const rawTrimmed = name.trim();
  if (!rawTrimmed) return true;
  if (BOILERPLATE_VALUE_RE.test(rawTrimmed)) return true;
  const s = stripFileName(rawTrimmed, false).trim();
  if (!s) return true;
  if (BOILERPLATE_VALUE_RE.test(s)) return true;
  if (PURE_PUNCT_OR_DIGITS_RE.test(s)) return true;
  if (GENERIC_GROUP_OR_TUBE_RE.test(s)) return true;
  if (BARE_WELL_RE.test(s)) return true;
  if (ISO_TS_RE.test(s)) return true;
  if (UUID_RE.test(s)) return true;
  if (HEX_HASH_RE.test(s)) return true;
  return false;
}

function applyTrimAffixes(value: string, config?: SampleNameConfig): string {
  let out = value;
  const keepExt = !!config?.keepExtension;
  const extMatch = keepExt ? out.match(CYTOMETER_EXT_RE) : null;
  const ext = extMatch ? extMatch[0] : '';
  const suffix = config?.stripSuffix;
  const suffixIncludesExt = !!(suffix && CYTOMETER_EXT_RE.test(suffix));
  if (ext && !suffixIncludesExt) {
    out = out.slice(0, out.length - ext.length);
  }

  const prefix = config?.stripPrefix;
  if (prefix && out.startsWith(prefix)) {
    const trimmed = out.slice(prefix.length).trim();
    if (trimmed) out = trimmed;
  }
  if (suffix && out.endsWith(suffix)) {
    const trimmed = out.slice(0, out.length - suffix.length).trim();
    if (trimmed) out = trimmed;
  }
  return ext && !suffixIncludesExt ? `${out}${ext}` : out;
}

function resolveSpecimenValue(keywords: Record<string, string>): string | undefined {
  const explicit = getFirstNonOpaqueKeyword(keywords, SPECIMEN_KEYS);
  if (explicit) return explicit;
  const src = getKeywordCI(keywords, '$SRC', 'SOURCE');
  if (src && !isOpaqueSampleName(src)) return src;
  return getKeywordCI(keywords, ...SPECIMEN_KEYS);
}

function renderTemplate(
  template: string,
  sample: Pick<Sample, 'raw' | 'fileName'>,
  keepExtension: boolean,
): string {
  const kw = sample.raw.keywords;
  const fileRaw = sample.fileName ?? sample.raw.sampleName;
  const rendered = template.replace(/\{([^{}]+)\}/g, (_, rawToken: string) => {
    const token = rawToken.trim();
    const upper = token.toUpperCase();
    if (upper === 'FILENAME' || upper === 'FILE NAME') {
      return stripFileName(fileRaw, keepExtension);
    }
    if (upper === 'FILENAME_EXT') {
      return stripFileName(fileRaw, true);
    }
    if (upper === '$FIL' || upper === 'FIL') {
      const fil = getKeywordCI(kw, '$FIL') ?? sample.raw.sampleName;
      return stripFileName(fil, keepExtension);
    }
    if (upper === 'SPECIMEN NAME' || upper === 'SPECIMEN_NAME' || upper === 'SPECIMENNAME') {
      return resolveSpecimenValue(kw) ?? '';
    }
    const val = getKeywordCI(kw, token) ?? '';
    return /^[a-zA-Z]:\\|^\\\\|^\/[^\s/]+\//.test(val) ? stripFileName(val, keepExtension) : val;
  });

  return rendered
    .replace(/\s*[·|]\s*(?=[·|])/g, ' ')
    .replace(/^[\s·\-_/|,;:]+/, '')
    .replace(/[\s·\-_/|,;:]+$/, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function resolveSmartKeyword(keywords: Record<string, string>): string | undefined {
  const explicitSpec = getKeywordCI(keywords, ...SPECIMEN_KEYS);
  const srcVal = getKeywordCI(keywords, '$SRC', 'SOURCE');
  const specimen =
    (explicitSpec && !isOpaqueSampleName(explicitSpec) ? explicitSpec : undefined) ??
    (srcVal && !isOpaqueSampleName(srcVal) ? srcVal : undefined) ??
    explicitSpec;
  const tube = getKeywordCI(keywords, ...TUBE_KEYS);
  if (specimen && tube && specimen.toLowerCase() !== tube.toLowerCase()) {
    const specOk = !isOpaqueSampleName(specimen);
    const tubeOk = !isOpaqueSampleName(tube);
    if (specOk && tubeOk) {
      return `${specimen} · ${tube}`;
    }
    if (specOk && !isHardJunkValue(tube)) {
      return `${specimen} · ${tube}`;
    }
    if (specOk) {
      return specimen;
    }
    if (tubeOk) {
      return tube;
    }
  }

  const orderedCandidates: Array<string | undefined> = [
    tube,
    explicitSpec,
    ...SAMPLE_ID_KEYS.map((k) => getKeywordCI(keywords, k)),
    getKeywordCI(keywords, '$SMNO'),
    getKeywordCI(keywords, '$CELLS'),
    srcVal,
    ...WELL_KEYS.map((k) => getKeywordCI(keywords, k)),
  ];
  for (const cand of orderedCandidates) {
    if (cand && !isOpaqueSampleName(cand)) return cand;
  }
  return undefined;
}

export function resolveSampleName(
  sample: Pick<Sample, 'raw' | 'fileName' | 'customName'>,
  config: SampleNameConfig | undefined,
  isLocal: boolean,
): string {
  const manual = sample.customName?.trim();
  if (manual) return manual;

  const cfg = config ?? DEFAULT_SAMPLE_NAME_CONFIG;
  const keepExt = !!cfg.keepExtension;

  if (!isLocal && cfg.mode === 'auto') {
    const base = stripFileName(sample.raw.sampleName, false);
    const pretty = base.replace(/^PBMC_/, '').replaceAll('_', ' ').replace('Donor1', 'Donor 1') || 'Untitled';
    const withExt = keepExt && !CYTOMETER_EXT_RE.test(pretty) ? `${pretty}.fcs` : pretty;
    return applyTrimAffixes(withExt, cfg) || withExt || 'Untitled';
  }

  const kw = sample.raw.keywords;
  const srcExt = sample.fileName?.match(CYTOMETER_EXT_RE)?.[0] ?? '.fcs';
  const diskName = sample.fileName ? stripFileName(sample.fileName, keepExt) : '';
  const filRaw = getKeywordCI(kw, '$FIL') ?? sample.raw.sampleName;
  const filName = stripFileName(filRaw, keepExt);
  const fallback = diskName || filName || 'Untitled';

  let resolved = '';
  switch (cfg.mode) {
    case 'auto': {
      if (diskName && !isOpaqueSampleName(diskName)) {
        resolved = diskName;
      } else {
        const meta = resolveSmartKeyword(kw);
        if (meta) {
          resolved = keepExt && !CYTOMETER_EXT_RE.test(meta) ? `${meta}${srcExt}` : meta;
        } else if (filName && !isOpaqueSampleName(filName)) {
          resolved = filName;
        } else {
          resolved = fallback;
        }
      }
      break;
    }
    case 'filename':
      resolved = fallback;
      break;
    case 'fil':
      resolved = filName || fallback;
      break;
    case 'tube': {
      resolved =
        getFirstNonOpaqueKeyword(kw, TUBE_KEYS) ??
        getFirstNonOpaqueKeyword(kw, ['$SMNO', ...SAMPLE_ID_KEYS]) ??
        getKeywordCI(kw, ...TUBE_KEYS) ??
        getKeywordCI(kw, '$SMNO', ...SAMPLE_ID_KEYS) ??
        fallback;
      break;
    }
    case 'specimen_tube': {
      const spec = resolveSpecimenValue(kw);
      const rawTube = getKeywordCI(kw, ...TUBE_KEYS);
      const tube = rawTube && !isHardJunkValue(rawTube) ? rawTube : undefined;
      if (spec && tube && spec.toLowerCase() !== tube.toLowerCase()) {
        resolved = `${spec} · ${tube}`;
      } else {
        resolved = (spec && !isOpaqueSampleName(spec) ? spec : undefined) ?? tube ?? spec ?? fallback;
      }
      break;
    }
    case 'smno': {
      resolved =
        getFirstNonOpaqueKeyword(kw, ['$SMNO', ...SAMPLE_ID_KEYS]) ??
        getKeywordCI(kw, '$SMNO', ...SAMPLE_ID_KEYS) ??
        fallback;
      break;
    }
    case 'src': {
      const src = getKeywordCI(kw, '$SRC', 'SOURCE');
      resolved = src && !isHardJunkValue(src) ? src : fallback;
      break;
    }
    case 'well':
      resolved = getKeywordCI(kw, ...WELL_KEYS) ?? fallback;
      break;
    case 'template': {
      const tpl = cfg.template?.trim() || '{FILENAME}';
      resolved = renderTemplate(tpl, sample, keepExt) || fallback;
      break;
    }
  }

  return applyTrimAffixes(resolved.trim(), cfg) || fallback || 'Untitled';
}

export function applySampleNaming(
  samples: Sample[],
  config: SampleNameConfig | undefined,
  isLocal: boolean,
): Sample[] {
  return samples.map((s) => {
    const nextName = resolveSampleName(s, config, isLocal);
    return nextName === s.name ? s : { ...s, name: nextName };
  });
}

export interface DiscoveredKeyword {
  key: string;
  count: number;
  example: string;
}

export function listDisplayableKeywords(
  samples: ReadonlyArray<Pick<Sample, 'raw' | 'fileName'>>,
): DiscoveredKeyword[] {
  const byLower = new Map<string, { key: string; count: number; example: string }>();

  const firstFile = samples.find((s) => s.fileName || s.raw.sampleName);
  if (firstFile) {
    byLower.set('filename', {
      key: 'FILENAME',
      count: samples.length,
      example: stripFileName(firstFile.fileName ?? firstFile.raw.sampleName, false),
    });
  }

  for (const s of samples) {
    const seenInSample = new Set<string>();
    for (const [k, rawVal] of Object.entries(s.raw.keywords)) {
      const key = k.trim();
      const val = rawVal?.trim();
      if (!key || !val || val.length > 200) continue;
      if (/[\r\n\t]|<\/?[a-z]/i.test(val) || /[<>]/.test(key)) continue;
      if (IGNORED_KEYWORD_RE.test(key)) continue;
      const lower = key.toLowerCase();
      // Avoid double-counting synthetic FILENAME with embedded flowCore FILENAME keyword
      if (lower === 'filename') continue;
      if (seenInSample.has(lower)) continue;
      seenInSample.add(lower);
      const displayExample =
        lower === '$fil' || /^[a-zA-Z]:\\|^\\\\|^\/[^\s/]+\//.test(val)
          ? stripFileName(val, true)
          : val;
      const existing = byLower.get(lower);
      if (existing) {
        existing.count++;
      } else {
        byLower.set(lower, { key, count: 1, example: displayExample });
      }
    }
  }

  const priorityIndex = (k: string) => {
    const idx = PRIORITY_KEYWORDS.findIndex((p) => p.toLowerCase() === k.toLowerCase());
    return idx >= 0 ? idx : 1000;
  };

  return Array.from(byLower.values()).sort((a, b) => {
    const pa = priorityIndex(a.key);
    const pb = priorityIndex(b.key);
    if (pa !== pb) return pa - pb;
    return a.key.localeCompare(b.key);
  });
}

export function parseSampleNameConfig(raw: unknown): SampleNameConfig | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  const mode = typeof obj.mode === 'string' && VALID_MODES.has(obj.mode as SampleNameMode)
    ? (obj.mode as SampleNameMode)
    : undefined;
  if (!mode) return undefined;
  return {
    mode,
    template: typeof obj.template === 'string' ? obj.template : undefined,
    keepExtension: typeof obj.keepExtension === 'boolean' ? obj.keepExtension : undefined,
    stripPrefix: typeof obj.stripPrefix === 'string' ? obj.stripPrefix : undefined,
    stripSuffix: typeof obj.stripSuffix === 'string' ? obj.stripSuffix : undefined,
  };
}

// ---------------------------------------------------------------------------
// Shared experimental condition & donor inference across Stats, High-Dim, and Reports
// ---------------------------------------------------------------------------
const conditionWord = (pattern: string) =>
  new RegExp('(?:^|[^a-z])(?:' + pattern + ')(?![a-z])', 'i');

// Baselines and negated treatments come strictly before active treatments so
// Non-Stimulated, Un-Stimulated, Non-Treated, DMSO_Treated, Vehicle_Treated,
// Patient_01_Healthy, Wild_Type, and Placebo are never inverted into active arms.
export const CONDITION_RULES: ReadonlyArray<{ label: string; baseline: boolean; match: RegExp }> = [
  {
    label: 'Control',
    baseline: true,
    match: conditionWord(
      '(?:un|non)[\\s_-]?(?:stim(?:ulated)?|treated)|control|ctrl|mock|baseline|placebo|wt|wild[\\s_-]?type',
    ),
  },
  {
    label: 'Vehicle',
    baseline: true,
    match: conditionWord('vehicle|veh|dmso'),
  },
  {
    label: 'Healthy',
    baseline: true,
    match: conditionWord('healthy|normal|hc'),
  },
  {
    label: 'Stimulated',
    baseline: false,
    match: conditionWord('stim(?:ulated)?|activated'),
  },
  {
    label: 'Treated',
    baseline: false,
    match: conditionWord('treated|treatment|drug|dose|tx|compound|inhibitor'),
  },
  {
    label: 'Disease',
    baseline: false,
    match: conditionWord('diseased?|tumou?r|cancer|infected|inflamed|case'),
  },
];

export function inferConditionFromText(text: string, fallback = 'Unassigned'): string {
  const cleaned = text.replace(/\.(fcs|lmd)$/i, '');
  return CONDITION_RULES.find((rule) => rule.match.test(cleaned))?.label ?? fallback;
}

export function isBaselineCondition(condition: string): boolean {
  return CONDITION_RULES.find((rule) => rule.match.test(condition))?.baseline ?? false;
}
