import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { fixtures, type Fixture, type Sample } from '../store/model';
import { MOD_KEY, useStudio, viewFor } from '../store/workspaceStore';
import { Icon, num, pct } from './UI';

const ROLE_CYCLE: Sample['role'][] = ['sample', 'fmo', 'unstained', 'single_stain'];

export function WorkspaceTree() {
  const s = useStudio(),
    { study, index, gates } = s;
  const [controls, setControls] = useState(false);
  const [editingSampleIdx, setEditingSampleIdx] = useState<number | null>(null);
  const [draftName, setDraftName] = useState('');
  const cancelRenameRef = useRef(false);
  useEffect(() => {
    setEditingSampleIdx(null);
  }, [study.fixture, study.samples.length]);
  const group = study.samples.filter((x) => x.role === 'sample');
  const isLocal = study.fixture === 'local';
  const showControls = controls || group.length === 0;

  const startRename = (sampleIndex: number, currentName: string) => {
    cancelRenameRef.current = false;
    setEditingSampleIdx(sampleIndex);
    setDraftName(currentName);
  };
  const commitRename = (sampleIndex: number) => {
    if (cancelRenameRef.current) {
      cancelRenameRef.current = false;
      setEditingSampleIdx(null);
      return;
    }
    const target = study.samples[sampleIndex];
    setEditingSampleIdx(null);
    if (!target) return;
    const trimmed = draftName.trim();
    if (!trimmed) {
      if (target.customName) s.renameSample(sampleIndex, '');
      return;
    }
    if (trimmed !== target.name) {
      s.renameSample(sampleIndex, trimmed);
    }
  };
  const rows = (id: string | null, level = 0): React.ReactNode =>
    gates
      .filter((g) => g.parentId === id)
      .map((g) => (
        <div
          key={g.id}
          style={{ '--depth': Math.max(0, level - 1) } as CSSProperties}
        >
          <button
            className={'population ' + (s.gateId === g.id ? 'active' : '')}
            aria-current={s.gateId === g.id ? 'true' : undefined}
            style={{ paddingLeft: 8 + Math.min(5, level) * 8 }}
            title={g.name + ' · ' + num(s.count(g.id)) + ' events · Double-click to open'}
            data-testid={'gate-' + g.id}
            onMouseEnter={() => s.setHoveredGateId(g.id)}
            onMouseLeave={() => s.setHoveredGateId(null)}
            onDoubleClick={() => s.openPlot(g.id, viewFor(s.data, g), s.index)}
            onClick={() => {
              s.select(g.id);
              s.setTab('canvas');
            }}
          >
            <Icon name={g.type === 'boolean' ? 'layers' : g.type} size={13} />
            <span
              className="truncate"
              style={g.color ? { borderLeft: '2.5px solid ' + g.color, paddingLeft: 5 } : undefined}
            >
              {g.name}
            </span>
            <code>{pct(s.count(g.id), s.count(id))}</code>
          </button>
          {rows(g.id, level + 1)}
        </div>
      ));
  return (
    <aside>
      <div className="workspace-head">
        <div className="row spread">
          <h3>Workspace{s.dirty ? ' •' : ''}</h3>
          <span className={'badge ' + (isLocal ? 'badgeLocal' : '')}>
            {isLocal ? 'My Project' : 'Demo'}
          </span>
        </div>
        <select
          className="fixtureSelect"
          data-testid="fixture-switcher"
          aria-label="Workspace or Demo Dataset"
          value={study.fixture}
          onChange={(e) => s.load(e.target.value as Fixture)}
        >
          {isLocal && (
            <optgroup label="Current Project">
              <option value="local">Local Project ({study.samples.length} files)</option>
            </optgroup>
          )}
          <optgroup label="Built-in Demo Datasets">
            {Object.entries(fixtures).map(([k, v]) => (
              <option value={k} key={k}>
                {v}
              </option>
            ))}
          </optgroup>
        </select>
        <div className="wsActionRow">
          <button
            type="button"
            className="wsActionBtn primaryTint"
            data-testid="import-migrate"
            title={`Start a new workspace or open local FCS, LMD, ACS, WSP, XIT, or .flowcyto files (${MOD_KEY}O)`}
            onClick={() => s.openImport('replace')}
          >
            <Icon name="import" size={13} /> Open / New
          </button>
          <button
            type="button"
            className="wsActionBtn"
            data-testid="sidebar-save"
            title={
              s.savedLocation
                ? `Save to ${s.savedLocation.path ?? s.savedLocation.name} (${MOD_KEY}S)`
                : `Save current workspace — choose folder & filename (${MOD_KEY}S)`
            }
            onClick={() => void s.saveWorkspaceFile(false)}
          >
            <Icon name="save" size={13} /> Save
          </button>
          <button
            type="button"
            className="wsActionBtn wsSaveAsBtn"
            data-testid="sidebar-save-as"
            title={`Save As… — choose folder & filename (⇧${MOD_KEY}S)`}
            onClick={() => void s.saveWorkspaceFile(true)}
          >
            As…
          </button>
        </div>
        {s.savedLocation && (
          <div
            className="wsSavedHint"
            data-testid="sidebar-saved-location"
            title={s.savedLocation.path ?? s.savedLocation.name}
          >
            <Icon name="file" size={11} />
            <span>{s.savedLocation.name}</span>
          </div>
        )}
      </div>
      <div className="sidebarScroll">
        <div className="samples">
          <div className="row spread">
            <div className="row" style={{ gap: 6 }}>
              <h3>Samples</h3>
              <span className="smallText">{study.samples.length}</span>
            </div>
            <div className="row" style={{ gap: 4 }}>
              <button
                type="button"
                className="flat addSampleBtn"
                data-testid="customize-sample-names-btn"
                title="Customize how .fcs sample names display (File Name, FCS keywords, prefix trim, or custom labels)"
                onClick={() => s.setDialog('sample-names')}
              >
                <Icon name="edit" size={11} /> Names
              </button>
              <button
                type="button"
                className="flat addSampleBtn"
                data-testid="add-samples-btn"
                title={
                  isLocal
                    ? 'Add .fcs / .lmd samples to this workspace'
                    : 'Switch to your own files first — starts a fresh local project'
                }
                onClick={() => s.openImport(isLocal ? 'append' : 'replace')}
              >
                <Icon name="plus" size={12} /> Add
              </button>
            </div>
          </div>
          {['sample', 'control'].map((kind) => {
            const control = kind === 'control',
              n = control ? study.samples.length - group.length : group.length;
            if (!n) return null;
            return (
              <div key={kind}>
                {control && (
                  <button
                    className="flat groupRow"
                    aria-expanded={showControls}
                    onClick={() => setControls(!showControls)}
                  >
                    <Icon name={showControls ? 'down' : 'right'} size={13} />
                    <Icon name="folder" size={13} />
                    Controls <code>{n}</code>
                  </button>
                )}
                {(!control || showControls) &&
                  study.samples.map(
                    (a, i) =>
                      control === (a.role !== 'sample') && (
                        <div className="sampleRowWrap" key={i}>
                          {editingSampleIdx === i ? (
                            <div className={'sample sampleEditing ' + (index === i ? 'active' : '')}>
                              <span
                                role="img"
                                className={'qcDot ' + (a.qc.passed ? 'good' : 'warn')}
                                aria-label={a.qc.passed ? 'QC PASS' : 'QC WARN'}
                              />
                              <input
                                autoFocus
                                type="text"
                                className="sampleRenameInput"
                                data-testid={'rename-sample-input-' + i}
                                aria-label={'Rename sample ' + a.name}
                                value={draftName}
                                placeholder={a.fileName ?? a.raw.sampleName}
                                onFocus={(e) => e.currentTarget.select()}
                                onChange={(e) => setDraftName(e.target.value)}
                                onBlur={() => commitRename(i)}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter') {
                                    e.preventDefault();
                                    commitRename(i);
                                  } else if (e.key === 'Escape') {
                                    e.preventDefault();
                                    cancelRenameRef.current = true;
                                    setEditingSampleIdx(null);
                                  }
                                }}
                              />
                            </div>
                          ) : (
                            <>
                              <button
                                title={[
                                  a.name,
                                  a.fileName && a.fileName !== a.name ? `File: ${a.fileName}` : null,
                                  a.raw.sampleName !== a.name && a.raw.sampleName !== a.fileName
                                    ? `$FIL: ${a.raw.sampleName}`
                                    : null,
                                  'QC ' + (a.qc.passed ? 'PASS' : 'WARN'),
                                ]
                                  .filter(Boolean)
                                  .join(' · ')}
                                data-testid={'sample-' + i}
                                aria-current={index === i ? 'true' : undefined}
                                className={'sample ' + (index === i ? 'active' : '')}
                                onClick={() => s.change(study, i)}
                                onDoubleClick={() => s.openPlot('root', undefined, i)}
                                onKeyDown={(e) => {
                                  if (e.key === 'F2') {
                                    e.preventDefault();
                                    startRename(i, a.name);
                                  }
                                }}
                              >
                                <span
                                  role="img"
                                  className={'qcDot ' + (a.qc.passed ? 'good' : 'warn')}
                                  aria-label={a.qc.passed ? 'QC PASS' : 'QC WARN'}
                                />
                                <div className="min-w-0 flex-1">
                                  <div className="truncate">{a.name}</div>
                                  <div className="smallText">
                                    <span>{a.role === 'sample' ? a.data.modality : a.role.replace('_', ' ')}</span>{' '}
                                    · {num(a.data.eventCount)}
                                  </div>
                                </div>
                              </button>
                              <div className="sampleRowActions">
                                <button
                                  type="button"
                                  className="flat sampleRenameBtn"
                                  data-testid={'rename-sample-' + i}
                                  aria-label={'Rename ' + a.name}
                                  title="Rename sample display label (F2)"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    startRename(i, a.name);
                                  }}
                                >
                                  <Icon name="edit" size={11} />
                                </button>
                                {isLocal && (
                                  <>
                                    <button
                                      type="button"
                                      className="flat sampleRoleBtn"
                                      aria-label={'Change role for ' + a.name}
                                      title={
                                        'Role: ' +
                                        a.role.replace('_', ' ') +
                                        ' · Click to cycle (Sample / FMO / Unstained / Single stain)'
                                      }
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        const nextRole =
                                          ROLE_CYCLE[(ROLE_CYCLE.indexOf(a.role) + 1) % ROLE_CYCLE.length];
                                        s.setSampleRole(i, nextRole);
                                      }}
                                    >
                                      {a.role === 'sample'
                                        ? 'S'
                                        : a.role === 'fmo'
                                          ? 'F'
                                          : a.role === 'unstained'
                                            ? 'U'
                                            : 'C'}
                                    </button>
                                    {study.samples.length > 1 && (
                                      <button
                                        type="button"
                                        className="flat sampleRemoveBtn"
                                        aria-label={'Remove ' + a.name}
                                        title={'Remove ' + a.name}
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          s.removeSample(i);
                                        }}
                                      >
                                        <Icon name="close" size={11} />
                                      </button>
                                    )}
                                  </>
                                )}
                              </div>
                            </>
                          )}
                        </div>
                      ),
                  )}
              </div>
            );
          })}
          <button
            type="button"
            className="dropHintBtn"
            onClick={() => s.openImport(isLocal ? 'append' : 'replace')}
          >
            <Icon name="import" size={12} />
            <span>Drop .fcs, .lmd, .wsp, .xit, or .flowcyto anywhere</span>
          </button>
        </div>
        <div className="populations">
          <div className="row spread">
            <h3>Populations</h3>
            <span className="smallText">% Parent</span>
          </div>
          <button
            onDoubleClick={() => s.openPlot('root')}
            aria-current={s.gateId === 'root' ? 'true' : undefined}
            className={'population ' + (s.gateId === 'root' ? 'active' : '')}
            onMouseEnter={() => s.setHoveredGateId(null)}
            onClick={() => {
              s.select('root');
              s.setTab('canvas');
            }}
          >
            <Icon name="layers" size={13} />
            All Events<code>{num(s.count())}</code>
          </button>
          {rows(null)}
          {!gates.length && (
            <p className="smallText emptyPopHint">
              Draw a gate on the plot or click Auto-Gate to start gating.
            </p>
          )}
        </div>
      </div>
      <div className="sidebarFoot">
        <button
          className="flat w-full applyGroupBtn"
          disabled={!gates.length || group.length < 2}
          title={
            group.length < 2
              ? 'Need at least 2 biological samples to apply gates across a group'
              : 'Copy active sample gates to all other biological samples (replaces existing gates on those samples)'
          }
          data-testid="apply-group"
          onClick={s.batch}
        >
          <Icon name="tree" size={14} />
          Apply Gates to Group
        </button>
      </div>
    </aside>
  );
}
