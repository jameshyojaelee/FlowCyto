import type { jobs } from '../workers/engine';
import { useState } from 'react';
import * as c from '@flowcyto/cyto-core';
import { useStudio } from '../store/workspaceStore';
import { run, useResult } from '../store/compute';

import { Channel, Icon, num, save } from './UI';
import {
  buildSigCurveHandoff,
  sendHandoffToSigCurve,
  stableHandoffId,
} from '../store/sigcurveHandoff';

const syncedHandoffIds = new Set<string>();

const headers = [
  'Population',
  'Count',
  '% Parent',
  '% Total',
  'MFI',
  'gMFI',
  'Median',
  'rSD',
  'CV%',
  'rCV%',
  'Stain Index',
];
type Result = ReturnType<typeof jobs.stats>;
function Assays({ cycle: a, proliferation: b, beads }: Result) {
  if (a || b)
    return (
      <div className={'grid gap-3 assayFit ' + (a && b ? 'grid-cols-2' : 'grid-cols-1')}>
        {a && (
          <section className="card blockPanel">
            <h2>Cell-Cycle DNA Fit (Watson-Pragmatic Model)</h2>
            <p>
              {a.dnaChannel} · Fitted fractions: G0/G1 {num(a.pctG0G1, 1)}% · S {num(a.pctS, 1)}% · G2/M{' '}
              {num(a.pctG2M, 1)}%
            </p>
            <svg viewBox="0 0 480 170" role="img" aria-label="Cell-cycle DNA intensity histogram and model fit">
              {(['observed', 'fitted', 'g0g1', 's', 'g2m'] as const).map((key, i) => {
                const max = Math.max(...a.fitCurve.map((p) => Math.max(p.observed, p.fitted)), 1);
                return (
                  <polyline
                    key={key}
                    fill="none"
                    stroke={['#85858e', '#5475ad', '#37836d', '#b57025', '#8b68ad'][i]}
                    strokeWidth="2"
                    points={a.fitCurve
                      .map((p, j) => [(j * 480) / a.fitCurve.length, 164 - (p[key] * 155) / max].join(','))
                      .join(' ')}
                  />
                );
              })}
            </svg>
            <p>
              X: DNA intensity · Y: relative count · Observed (gray) · Fit (blue) · G0/G1 (green) · S (amber) ·
              G2/M (purple) · G2/G1 {num(a.g2g1Ratio, 2)} · CV G1 {num(a.cvG1, 2)}% · Model fractions differ from
              hard 1D gate boundaries.
            </p>
          </section>
        )}
        {b && (
          <section className="card blockPanel">
            <h2>CFSE Proliferation Generations</h2>
            <p>
              {b.dyeChannel} · Division index {num(b.divisionIndex, 2)} · Proliferation index{' '}
              {num(b.proliferationIndex, 2)} · {num(b.percentDivided, 1)}% precursor-weighted divided (bars show
              fitted event fraction per generation, distinct from raw CFSE-low gate %)
            </p>
            {b.generations.map((g) => {
              const maxFrac = Math.max(...b.generations.map((q) => q.fraction), 1e-6);
              return (
                <div className="barRow" key={g.generation}>
                  G{g.generation}
                  <div className="microBar" role="progressbar" aria-valuenow={g.fraction} aria-valuemax={maxFrac}>
                    <i style={{ width: Math.min(100, (g.fraction / maxFrac) * 100) + '%' }} />
                  </div>
                  <code>{num(100 * g.fraction, 1)}%</code>
                </div>
              );
            })}
          </section>
        )}
      </div>
    );
  if (beads)
    return (
      <section className="card blockPanel">
        <h2>Multiplex Cytokine Bead Assay</h2>
        <p className="smallText">
          Relative PE bars normalized to highest analyte median (
          {num(Math.max(...beads.analytes.map((x) => x.peMedian), 1))} RFU).
        </p>
        <table>
          <thead>
            <tr>
              <th>Analyte</th>
              <th>Events</th>
              <th>APC median</th>
              <th>PE median</th>
              <th>PE gMFI</th>
              <th>PE median intensity</th>
            </tr>
          </thead>
          <tbody>
            {beads.analytes.map((a) => (
              <tr key={a.id}>
                <th>{a.name}</th>
                <td>{a.count}</td>
                <td>{num(a.apcMedian)}</td>
                <td>{num(a.peMedian)}</td>
                <td>{num(a.peGMFI)}</td>
                <td>
                  {(() => {
                    const maxPe = Math.max(...beads.analytes.map((x) => x.peMedian), 1);
                    return (
                      <div className="microBar" role="progressbar" aria-valuenow={a.peMedian} aria-valuemax={maxPe}>
                        <i style={{ width: Math.min(100, (a.peMedian / maxPe) * 100) + '%' }} />
                      </div>
                    );
                  })()}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    );
  return null;
}
export function StatsAndAssaysView() {
  const s = useStudio(),
    { data, gates, study, root } = s;
  const [channel, set] = useState(s.view.x);
  const activeChannel = data.channels.some((ch) => ch.name === channel)
    ? channel
    : (data.channels[0]?.name ?? s.view.x);
  const [sort, order] = useState({ i: -1, d: 1 });
  const { value, error } = useResult(
    () => run('stats', data, gates, activeChannel, root, study.workspace.transforms),
    [data, gates, activeChannel, root, study.workspace.transforms],
  );
  const rows = value?.rows ?? [];
  const table = rows.map((r) => {
    const m = r.channels[activeChannel];
    return [
      r.gateName,
      r.count,
      r.pctParent,
      r.pctTotal,
      m?.mean ?? NaN,
      m?.gMFI ?? NaN,
      m?.median ?? NaN,
      m?.rSD ?? NaN,
      m?.cv ?? NaN,
      m?.rCV ?? NaN,
      r.stain,
    ];
  });
  if (sort.i >= 0)
    table.sort(
      (a, b) =>
        sort.d * (sort.i ? Number(a[sort.i]) - Number(b[sort.i]) : String(a[0]).localeCompare(String(b[0]))),
    );
  const [batch, toggle] = useState(false);
  const [sigcurveBusy, setSigcurveBusy] = useState(false);
  const group = useResult(
    async () => (batch ? run('groupStats', study.samples, activeChannel, s.exclude) : undefined),
    [batch, study.samples, activeChannel, s.exclude],
  );
  const bioSampleIds = study.samples
    .filter((x) => x.role === 'sample')
    .map((x) => x.eventKey ?? x.raw.sampleName);
  const handoffId = stableHandoffId(
    study.workspace.id,
    study.fixture,
    bioSampleIds.length ? bioSampleIds : [s.sample.eventKey ?? s.sample.raw.sampleName],
  );
  const [hasSyncedSigCurve, setHasSyncedSigCurve] = useState(() => syncedHandoffIds.has(handoffId));
  const alreadySynced = hasSyncedSigCurve || syncedHandoffIds.has(handoffId);

  const sendToSigCurve = async () => {
    if (sigcurveBusy) return;
    setSigcurveBusy(true);
    try {
      const groupTable = group.value ?? (await run('groupStats', study.samples, activeChannel, s.exclude));
      let pzfxXml: string | undefined;
      try {
        pzfxXml = await run('batchExport', groupTable, 'prism');
      } catch {
        pzfxXml = undefined;
      }
      const payload = buildSigCurveHandoff({
        handoffId,
        studyTitle: study.workspace.name || (study.fixture === 'local' ? 'FlowCyto Study' : study.fixture),
        metricChannel: activeChannel,
        groupTable,
        pzfxXml,
      });
      const res = await sendHandoffToSigCurve(payload);
      syncedHandoffIds.add(handoffId);
      setHasSyncedSigCurve(true);
      const msgByTransport: Record<string, string> = {
        'desktop-ws': 'Synced live to SigCurve Desktop',
        'desktop-launch': 'Launched SigCurve Desktop with workspace tables',
        'web-broadcast': 'Synced live to open SigCurve tab',
        'web-hash': 'Opened workspace tables in SigCurve Web Studio',
      };
      s.notify(msgByTransport[res.transport] ?? 'Sent workspace tables to SigCurve');
    } catch (e) {
      s.notify('Could not send to SigCurve: ' + (e instanceof Error ? e.message : String(e)), 'error');
    } finally {
      setSigcurveBusy(false);
    }
  };
  const wsp = () =>
    c.writeWsp({
      samples: [
        {
          name: s.sample.raw.sampleName,
          gates,
          spillover: study.comp
            ? { channels: study.comp.channels, matrix: study.comp.spillover }
            : s.sample.raw.spillover,
          transforms: study.workspace.transforms,
        },
      ],
    });
  const exports = {
    'Tidy CSV': async () => {
      await save('populations.csv', await run('csv', data, rows, activeChannel, s.sample.name), 'text/csv');
    },
    'GraphPad Prism': async () => {
      await save(
        'populations.pzfx',
        c.exportPrismPzfx([
          { groupName: 'Samples', samples: [{ sampleName: s.sample.name, stats: rows }] },
        ]),
        'application/xml',
      );
    },
    'Python AnnData / FlowKit': async () => {
      await save('flowcyto-python.zip', await run('python', data, s.sample.raw, wsp()), 'application/zip');
    },
    'R flowCore': async () => {
      await save(
        'flowCore.R',
        c.exportRFlowCoreScript(data, {
          fcsFileName: (s.sample.fileName ?? s.sample.raw.sampleName).replace(/[^a-zA-Z0-9_. -]/g, '_'),
        }),
        'text/plain',
      );
    },
    'FlowJo .wsp': async () => {
      await save('workspace.wsp', wsp(), 'application/xml');
    },
    'Gating-ML 2.0': async () => {
      await save('gates.xml', c.writeGatingMl(gates, study.workspace.transforms), 'application/xml');
    },
    '.flowcyto.json': async () => {
      await s.saveWorkspaceFile(true);
    },
  };
  return (
    <div className="page">
      <div className="row spread wrap">
        <div>
          <h1>Stats & Assays</h1>
          <p className="tabSubtitle">
            Population counts, % Parent, and MFI/rSD with 1-click export to GraphPad Prism (.pzfx), FlowJo (.wsp), R/Python scripts, and Notion ELN.
          </p>
        </div>
        <button aria-pressed={batch} className={batch ? 'active' : ''} onClick={() => toggle(!batch)}>
          Batch Group Table
        </button>
        <Channel ds={data} value={activeChannel} onChange={set} axis="Marker" />
      </div>
      {batch ? (
        <section className="card blockPanel">
          <div className="row wrap">
            <h2>Group · {s.exclude ? 'QC retained' : 'All events'}</h2>
            <button
              type="button"
              className="primary"
              data-testid="send-to-sigcurve-batch"
              disabled={!group.value || sigcurveBusy}
              title={
                alreadySynced
                  ? 'Live-update SigCurve tables in-place while preserving plot styles and significance brackets'
                  : 'Send % Parent and MFI tables directly to SigCurve for publication-ready statistics & plots'
              }
              onClick={() => void sendToSigCurve()}
            >
              {alreadySynced ? 'Sync to SigCurve ↻' : 'Send to SigCurve →'}
            </button>
            {(['csv', 'prism'] as const).map((format) => (
              <button
                key={format}
                disabled={!group.value}
                onClick={() =>
                  s.task(async () => {
                    await save(
                      'group.' + (format === 'csv' ? 'csv' : 'pzfx'),
                      await run('batchExport', group.value!, format),
                      format === 'csv' ? 'text/csv' : 'application/xml',
                    );
                  })
                }
              >
                {format === 'csv' ? 'Export group CSV' : 'Export group Prism'}
              </button>
            ))}
          </div>
          <p>
            Populations align by gate ID. Missing gates, markers and undefined statistics are blank in
            exports.
          </p>
          {group.value ? (
            <div className="tableScroll">
              <table data-testid="batch-table">
                <thead>
                  <tr>
                    {group.value.headers.map((h, i) => (
                      <th key={i}>{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {group.value.rows.map((row, i) => (
                    <tr key={i}>
                      {row.map((v, j) => (
                        <td key={j}>{typeof v === 'number' ? num(v, 2) : v}</td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            (group.error ?? 'Computing group…')
          )}
        </section>
      ) : (
        <>
          <div className="row wrap">
            <button
              type="button"
              className="primary"
              data-testid="send-to-sigcurve"
              disabled={!value || sigcurveBusy}
              title={
                alreadySynced
                  ? 'Live-update SigCurve tables in-place while preserving plot styles and significance brackets'
                  : 'Send % Parent and MFI tables directly to SigCurve for publication-ready statistics & plots'
              }
              onClick={() => void sendToSigCurve()}
            >
              {alreadySynced ? 'Sync to SigCurve ↻' : 'Send to SigCurve →'}
            </button>
            {Object.entries(exports).map(([k, fn]) => {
              const scopeTitle: Record<string, string> = {
                'Tidy CSV': 'Export all population stats (% Parent, MFI, rSD) for the active sample with displayed QC filter',
                'GraphPad Prism': 'Export % Parent table (.pzfx) for the active sample · Use Batch Group Table for multi-sample Prism',
                'Python AnnData / FlowKit': 'Download ZIP with compensated/raw .fcs, .wsp, and runnable Python script for active sample',
                'R flowCore': 'Download runnable R flowCore script referencing the active sample FCS',
                'FlowJo .wsp': 'Export FlowJo XML workspace for active sample gates + FCS filename reference',
                'Gating-ML 2.0': 'Export ISAC Gating-ML 2.0 XML gates + transforms',
                '.flowcyto.json': 'Save full FlowCyto workspace (all samples, gates, transforms, layouts)',
              };
              return (
                <button key={k} title={scopeTitle[k]} disabled={!value} onClick={() => s.task(fn)}>
                  {k}
                </button>
              );
            })}
            <button data-testid="export-notion" onClick={() => s.setDialog('notion')}>
              <Icon name="export" size={14} />
              Notion Report
            </button>
          </div>
          <p className="smallText">
            Export scope: <strong>CSV / Prism</strong> export active sample (% Parent &amp; MFI,{' '}
            {s.exclude ? 'QC-filtered' : 'all events'}) · <strong>FlowJo .wsp</strong> exports active sample gates
            + FCS reference · Switch to <strong>Batch Group Table</strong> for multi-sample CSV/Prism tables.
          </p>
          {value ? (
            <>
              <Assays {...value} />
              <section className="card blockPanel">
                <h2>
                  {s.sample.name} · {num(s.count())} events
                </h2>
                <p>
                  Stain index uses the rest of each parent as the negative reference. CSV and Prism use the
                  displayed QC filter. Event and workspace exports retain all events.
                </p>
                <div className="tableScroll">
                  <table data-testid="stats-table">
                    <thead>
                      <tr>
                        {headers.map((name, i) => (
                          <th key={i}>
                            <button
                              className="flat"
                              onClick={() => order({ i, d: sort.i === i ? -sort.d : 1 })}
                            >
                              {name}
                              {i === sort.i ? (sort.d > 0 ? ' ↑' : ' ↓') : ''}
                            </button>
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {table.map((row, i) => (
                        <tr key={i}>
                          {row.map((v, j) => (
                            <td key={j}>{typeof v === 'string' ? v : num(v, j === 1 ? 0 : 2)}</td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>
            </>
          ) : (
            (error ?? 'Computing statistics…')
          )}
        </>
      )}
    </div>
  );
}
