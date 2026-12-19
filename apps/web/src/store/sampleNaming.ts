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
    description: 'Uses disk filename; falls back to Tube / Specimen / $SMNO / $SRC when filename is numeric.',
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
    description: 'TUBE NAME keyword (BD FACSDiva, CytoFLEX, Cytek, Attune, Sony).',
  },
  {
    id: 'specimen_tube',
    label: 'Specimen · Tube',
    description: 'Combines SPECIMEN / GROUP NAME and TUBE NAME keywords.',
  },
  {
    id: 'smno',
    label: 'Sample ID ($SMNO)',
    description: '$SMNO, SAMPLE ID, SAMPLE NAME, or Beckman @SAMPLEID1 keyword.',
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
    description: 'Combine any FCS keywords with {KEYWORD} tokens (e.g. {SPECIMEN NAME} · {TUBE NAME}).',
  },
];

const VALID_MODES = new Set<SampleNameMode>(SAMPLE_NAME_MODES.map((m) => m.id));

const PRIORITY_KEYWORDS = [
  'FILENAME',
  '$FIL',
  'TUBE NAME',
  'TUBE_NAME',
  'SPECIMEN NAME',
  'SPECIMEN_NAME',
  'GROUP NAME',
  'GROUPNAME',
  '$SMNO',
  'SAMPLE ID',
  'SAMPLE_ID',
  'SAMPLE NAME',
  'SAMPLE_NAME',
  '@SAMPLEID1',
  '@SAMPLEID2',
  'SAMPLE',
  '$SRC',
  'WELL ID',
  '$WELLID',
  'WELL_ID',
  'WELL NAME',
  'EXPERIMENT NAME',
  'PLATE NAME',
  'PATIENT ID',
  '$DATE',
  '$BTIM',
  '$CYT',
  '$INST',
  '$OP',
];

const IGNORED_KEYWORD_RE =
  /^(?:\$P\d+|P\d+(?:DISPLAY|BS|MS)$|\$(?:BEGIN|END)(?:ANALYSIS|DATA|STEXT)$|\$(?:BYTEORD|DATATYPE|MODE|NEXTDATA|PAR|TOT|SPILL|SPILLOVER|TIMESTEP|UNICODE|ABRT|LOST|TR|GATING|SYS)$|SPILL(?:OVER)?$|APPLY COMPENSATION|AUTOBS|CST\b|LASER|WINDOW EXTENSION|FSC ASF|THRESHOLD|EXPORT TIME|GUID$|CYTNUM$|CREATOR$)/i;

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

export function stripFileName(raw: string, keepExtension = false): string {
  const base = raw.split(/[\\/]/).at(-1)?.trim() ?? '';
  if (!base) return '';
  return keepExtension ? base : base.replace(/\.(fcs|lmd)$/i, '');
}

/**
 * Detect instrument-generated numeric IDs, timestamps (including ISO-8601),
 * or UUID/hex hashes (e.g. "142857", "00001_002", "20260412T143005Z", "a1b2c3d4-...").
 */
export function isOpaqueSampleName(name: string): boolean {
  const s = stripFileName(name, false).trim();
  if (!s || /^untitled$/i.test(s)) return true;
  if (/^[\d\s._\-+#()]+$/.test(s)) return true;
  if (/^\d{4}[-_.]?\d{2}[-_.]?\d{2}[T _-]\d{2}[:\-_.]?\d{2}(?:[:\-_.]?\d{2})?(?:[._-]\d+)?Z?$/i.test(s)) {
    return true;
  }
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s)) return true;
  if (/^(?=.*\d)[0-9a-f]{16,}$/i.test(s)) return true;
  return false;
}

function applyTrimAffixes(value: string, config?: SampleNameConfig): string {
  let out = value;
  const keepExt = !!config?.keepExtension;
  const extMatch = keepExt ? out.match(/\.(fcs|lmd)$/i) : null;
  const ext = extMatch ? extMatch[0] : '';
  const suffix = config?.stripSuffix;
  const suffixIncludesExt = !!(suffix && /\.(fcs|lmd)$/i.test(suffix));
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
    return getKeywordCI(kw, token) ?? '';
  });

  return rendered
    .replace(/\s*[·|]\s*(?=[·|])/g, ' ')
    .replace(/^[\s·\-_/|,;:]+/, '')
    .replace(/[\s·\-_/|,;:]+$/, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function resolveSmartKeyword(keywords: Record<string, string>): string | undefined {
  const specimen = getKeywordCI(keywords, ...SPECIMEN_KEYS);
  const tube = getKeywordCI(keywords, ...TUBE_KEYS);
  if (specimen && tube && specimen.toLowerCase() !== tube.toLowerCase()) {
    if (!isOpaqueSampleName(specimen) || !isOpaqueSampleName(tube)) {
      return `${specimen} · ${tube}`;
    }
  }
  const candidates = [
    tube,
    specimen,
    getKeywordCI(keywords, ...SAMPLE_ID_KEYS),
    getKeywordCI(keywords, '$SMNO'),
    getKeywordCI(keywords, '$SRC', 'SOURCE'),
    getKeywordCI(keywords, ...WELL_KEYS),
  ];
  for (const cand of candidates) {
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
    const withExt = keepExt && !/\.(fcs|lmd)$/i.test(pretty) ? `${pretty}.fcs` : pretty;
    return applyTrimAffixes(withExt, cfg) || withExt || 'Untitled';
  }

  const kw = sample.raw.keywords;
  const srcExt = sample.fileName?.match(/\.(fcs|lmd)$/i)?.[0] ?? '.fcs';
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
          resolved = keepExt && !/\.(fcs|lmd)$/i.test(meta) ? `${meta}${srcExt}` : meta;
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
    case 'tube':
      resolved =
        getKeywordCI(kw, ...TUBE_KEYS) ??
        getKeywordCI(kw, '$SMNO', ...SAMPLE_ID_KEYS) ??
        fallback;
      break;
    case 'specimen_tube': {
      const spec = getKeywordCI(kw, ...SPECIMEN_KEYS);
      const tube = getKeywordCI(kw, ...TUBE_KEYS);
      if (spec && tube && spec.toLowerCase() !== tube.toLowerCase()) {
        resolved = `${spec} · ${tube}`;
      } else {
        resolved = tube ?? spec ?? fallback;
      }
      break;
    }
    case 'smno':
      resolved = getKeywordCI(kw, '$SMNO', ...SAMPLE_ID_KEYS) ?? fallback;
      break;
    case 'src':
      resolved = getKeywordCI(kw, '$SRC', 'SOURCE') ?? fallback;
      break;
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
    for (const [k, rawVal] of Object.entries(s.raw.keywords)) {
      const key = k.trim();
      const val = rawVal?.trim();
      if (!key || !val || val.length > 80) continue;
      if (IGNORED_KEYWORD_RE.test(key)) continue;
      const lower = key.toLowerCase();
      const existing = byLower.get(lower);
      if (existing) {
        existing.count++;
      } else {
        byLower.set(lower, { key, count: 1, example: val });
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
