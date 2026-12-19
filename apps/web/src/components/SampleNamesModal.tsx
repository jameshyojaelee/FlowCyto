import { useMemo, useState } from 'react';
import { useStudio } from '../store/workspaceStore';
import type { SampleNameConfig, SampleNameMode } from '../store/model';
import {
  DEFAULT_SAMPLE_NAME_CONFIG,
  SAMPLE_NAME_MODES,
  getKeywordCI,
  listDisplayableKeywords,
  resolveSampleName,
  stripFileName,
} from '../store/sampleNaming';
import { Icon, Modal } from './UI';

export function SampleNamesModal({ close }: { close: () => void }) {
  const s = useStudio();
  const isLocal = s.study.fixture === 'local';
  const initialConfig: SampleNameConfig = s.study.sampleNaming ?? DEFAULT_SAMPLE_NAME_CONFIG;

  const keywords = useMemo(() => listDisplayableKeywords(s.study.samples), [s.study.samples]);
  const defaultTemplate = useMemo(() => {
    const findKey = (...candidates: string[]) =>
      candidates
        .map((cand) => keywords.find((kw) => kw.key.toLowerCase() === cand.toLowerCase())?.key)
        .find(Boolean);
    const specKey = findKey('SPECIMEN NAME', 'SPECIMEN_NAME', 'GROUPNAME', 'GROUP NAME', '$SRC');
    const tubeKey = findKey('TUBE NAME', 'TUBENAME', 'TUBE_NAME', '$SMNO', 'SAMPLE ID', '@SAMPLEID1', '$CELLS');
    if (specKey && tubeKey && specKey.toLowerCase() !== tubeKey.toLowerCase()) {
      return `{${specKey}} · {${tubeKey}}`;
    }
    if (tubeKey) return `{${tubeKey}}`;
    if (specKey) return `{${specKey}}`;
    return '{$SRC} · {TUBE NAME}';
  }, [keywords]);

  const [mode, setMode] = useState<SampleNameMode>(initialConfig.mode);
  const [template, setTemplate] = useState(initialConfig.template ?? defaultTemplate);
  const [savedTemplate, setSavedTemplate] = useState<string | undefined>(initialConfig.template);
  const [keepExtension, setKeepExtension] = useState(!!initialConfig.keepExtension);
  const [stripPrefix, setStripPrefix] = useState(initialConfig.stripPrefix ?? '');
  const [stripSuffix, setStripSuffix] = useState(initialConfig.stripSuffix ?? '');
  const [showAllKeywords, setShowAllKeywords] = useState(false);
  const [overrides, setOverrides] = useState<Record<number, string>>(() => {
    const map: Record<number, string> = {};
    s.study.samples.forEach((sample, i) => {
      if (sample.customName) map[i] = sample.customName;
    });
    return map;
  });

  const draftConfig: SampleNameConfig = useMemo(
    () => ({
      mode,
      template: mode === 'template' ? template : savedTemplate,
      keepExtension: keepExtension || undefined,
      stripPrefix: stripPrefix || undefined,
      stripSuffix: stripSuffix || undefined,
    }),
    [mode, template, savedTemplate, keepExtension, stripPrefix, stripSuffix],
  );

  const visibleKeywords = showAllKeywords ? keywords : keywords.slice(0, 18);

  const previews = useMemo(
    () =>
      s.study.samples.map((sample, i) => {
        const ruleName = resolveSampleName({ ...sample, customName: undefined }, draftConfig, isLocal);
        const manual = overrides[i]?.trim();
        return {
          sample,
          ruleName,
          finalName: manual || ruleName,
          hasOverride: !!manual,
        };
      }),
    [s.study.samples, draftConfig, isLocal, overrides],
  );

  const duplicateNames = useMemo(() => {
    const counts = new Map<string, number>();
    for (const p of previews) {
      counts.set(p.finalName, (counts.get(p.finalName) ?? 0) + 1);
    }
    return new Set(Array.from(counts.entries()).filter(([, c]) => c > 1).map(([name]) => name));
  }, [previews]);

  const insertToken = (key: string) => {
    const token = `{${key}}`;
    if (mode !== 'template') {
      setMode('template');
      setTemplate(token);
      setSavedTemplate(token);
      return;
    }
    setTemplate((prev) => {
      const trimmed = prev.trim();
      const next = !trimmed ? token : trimmed.includes(token) ? prev : `${trimmed} · ${token}`;
      setSavedTemplate(next);
      return next;
    });
  };

  const apply = () => {
    const normalizedOverrides: Record<number, string | undefined> = {};
    s.study.samples.forEach((_, i) => {
      const val = overrides[i]?.trim();
      normalizedOverrides[i] = val ? val : undefined;
    });
    s.setSampleNaming(draftConfig, normalizedOverrides);
    s.notify('Updated sample display names');
    close();
  };

  const resetAll = () => {
    setMode('auto');
    setTemplate(defaultTemplate);
    setSavedTemplate(undefined);
    setKeepExtension(false);
    setStripPrefix('');
    setStripSuffix('');
    setOverrides({});
  };

  const activeModeMeta = SAMPLE_NAME_MODES.find((m) => m.id === mode);

  return (
    <Modal id="sample-names-modal" title="Sample Display Names" close={close}>
      <div className="sampleNamesBody">
        <p className="importLead">
          Choose how .fcs sample labels appear across the sidebar, plots, statistics, and exports—or type a custom
          name for any individual tube below. Original file headers remain untouched.
        </p>

        <div className="sampleNamesControls">
          <label className="sampleNamesField">
            <span>Display source</span>
            <select
              data-testid="sample-name-mode"
              aria-label="Sample display name source"
              value={mode}
              onChange={(e) => setMode(e.target.value as SampleNameMode)}
            >
              {SAMPLE_NAME_MODES.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label}
                </option>
              ))}
            </select>
          </label>
          <label className="sampleNamesCheck">
            <input
              type="checkbox"
              data-testid="sample-name-keep-ext"
              checked={keepExtension}
              onChange={(e) => setKeepExtension(e.target.checked)}
            />
            <span>Keep .fcs extension</span>
          </label>
        </div>

        {activeModeMeta && <p className="smallText">{activeModeMeta.description}</p>}

        {mode === 'template' && (
          <label className="sampleNamesField">
            <span>Template pattern</span>
            <input
              type="text"
              data-testid="sample-name-template"
              aria-label="Sample name template"
              placeholder={`e.g. ${defaultTemplate}`}
              value={template}
              onChange={(e) => {
                setTemplate(e.target.value);
                setSavedTemplate(e.target.value);
              }}
            />
          </label>
        )}

        {keywords.length > 0 && (
          <div className="sampleNamesKeywords">
            <div className="row spread">
              <span className="smallText">
                <strong>Detected FCS keywords</strong> (click to use in Custom Template)
              </span>
              <div className="row" style={{ gap: 6 }}>
                <span className="smallText">{keywords.length} fields</span>
                {keywords.length > 18 && (
                  <button
                    type="button"
                    className="flat addSampleBtn"
                    onClick={() => setShowAllKeywords((v) => !v)}
                  >
                    {showAllKeywords ? 'Show fewer' : `Show all ${keywords.length}`}
                  </button>
                )}
              </div>
            </div>
            <div className="keywordChipList" data-testid="fcs-keyword-chips">
              {visibleKeywords.map((kw) => (
                <button
                  key={kw.key}
                  type="button"
                  className="keywordChip"
                  title={`${kw.key} (in ${kw.count}/${s.study.samples.length} samples) · e.g. "${kw.example}"`}
                  onClick={() => insertToken(kw.key)}
                >
                  <code>{kw.key}</code>
                  <span className="truncate">{kw.example}</span>
                </button>
              ))}
            </div>
          </div>
        )}

        <div className="sampleNamesAffixes">
          <label className="sampleNamesField">
            <span>Strip common prefix</span>
            <input
              type="text"
              data-testid="sample-name-strip-prefix"
              placeholder="e.g. Specimen_001_"
              value={stripPrefix}
              onChange={(e) => setStripPrefix(e.target.value)}
            />
          </label>
          <label className="sampleNamesField">
            <span>Strip common suffix</span>
            <input
              type="text"
              data-testid="sample-name-strip-suffix"
              placeholder="e.g. _001"
              value={stripSuffix}
              onChange={(e) => setStripSuffix(e.target.value)}
            />
          </label>
        </div>

        {duplicateNames.size > 0 && (
          <p className="warn smallText" role="status" data-testid="sample-names-dup-warn">
            {duplicateNames.size === 1
              ? `Multiple samples share the label "${Array.from(duplicateNames)[0]}".`
              : `${duplicateNames.size} display labels are shared by multiple samples.`}{' '}
            Add another keyword token (like <code>{'{WELL ID}'}</code> or <code>{'{TUBE NAME}'}</code>) or enter a
            Custom Override below to distinguish them.
          </p>
        )}

        <div className="sampleNamesTableWrap">
          <table className="sampleNamesTable" data-testid="sample-names-preview-table">
            <thead>
              <tr>
                <th>Source File / $FIL</th>
                <th>Display Preview</th>
                <th>Custom Override</th>
              </tr>
            </thead>
            <tbody>
              {previews.map(({ sample, finalName, hasOverride }, i) => {
                const filRaw = getKeywordCI(sample.raw.keywords, '$FIL') ?? sample.raw.sampleName;
                const fil = stripFileName(filRaw, true) || filRaw;
                const showFilDiff = sample.fileName && sample.fileName !== fil;
                const isDup = duplicateNames.has(finalName);
                return (
                  <tr key={i}>
                    <td>
                      <div className="sampleSourceMain truncate" title={sample.fileName ?? fil}>
                        {sample.fileName ?? fil}
                      </div>
                      {showFilDiff && (
                        <div className="smallText truncate" title={`$FIL: ${fil}`}>
                          $FIL: {fil}
                        </div>
                      )}
                    </td>
                    <td>
                      <div className="samplePreviewCell" data-testid={`sample-preview-${i}`} title={finalName}>
                        <span className="truncate">{finalName}</span>
                        {hasOverride && <span className="sampleCustomTag">custom</span>}
                        {isDup && <span className="sampleDupTag">duplicate</span>}
                      </div>
                    </td>
                    <td>
                      <div className="sampleOverrideRow">
                        <input
                          type="text"
                          data-testid={`sample-override-${i}`}
                          aria-label={`Custom name for ${sample.fileName ?? fil}`}
                          placeholder="Optional override…"
                          value={overrides[i] ?? ''}
                          onChange={(e) =>
                            setOverrides((prev) => ({
                              ...prev,
                              [i]: e.target.value,
                            }))
                          }
                        />
                        {hasOverride && (
                          <button
                            type="button"
                            className="flat iconOnly"
                            title="Revert to rule"
                            aria-label={`Reset display name for row ${i + 1}`}
                            onClick={() =>
                              setOverrides((prev) => {
                                const next = { ...prev };
                                delete next[i];
                                return next;
                              })
                            }
                          >
                            <Icon name="close" size={12} />
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        <div className="row spread">
          <button type="button" onClick={resetAll} data-testid="sample-names-reset">
            Reset defaults
          </button>
          <div className="row" style={{ gap: 8 }}>
            <button type="button" onClick={close}>
              Cancel
            </button>
            <button type="button" className="primary" data-testid="sample-names-apply" onClick={apply}>
              Apply Names
            </button>
          </div>
        </div>
      </div>
    </Modal>
  );
}
