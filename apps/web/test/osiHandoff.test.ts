import { describe, expect, it } from 'vitest';
import type { PopulationStats, SampleMetadataRow } from '@flowcyto/cyto-core';
import {
  buildSigCurveHandoff,
  OSI_HANDOFF_PROTOCOL,
  sendHandoffToSigCurve,
  sendSvgPanelHandoffToFigSmith,
} from '../src/store/sigcurveHandoff';
import {
  sanitizeOsiBridgeLabel,
  type OsiCreateHandoffInput,
  type OsiHostContext,
} from '../src/store/desktop';

describe('OSI v2 Handoff & Host Context (P0-FC-8)', () => {
  const sampleStats: Array<{
    sampleId: string;
    sampleName: string;
    role: string;
    qcPassed: boolean;
    stats: PopulationStats[];
  }> = [
    {
      sampleId: 'Healthy_Donor1.fcs',
      sampleName: 'Healthy Donor 1',
      role: 'sample',
      qcPassed: true,
      stats: [
        {
          gateId: 'cd3',
          gateName: 'CD3+ T cells',
          parentId: 'live',
          count: 420,
          parentCount: 1000,
          totalCount: 1200,
          pctParent: 42.0,
          pctTotal: 35.0,
          estimable: true,
          maskDigest: 'a'.repeat(64),
          channels: {
            'FITC-A': {
              channel: 'FITC-A',
              stain: 'CD3',
              mean: 5200,
              gMFI: 4800,
              median: 5100,
              sd: 600,
              rSD: 550,
              cv: 11.5,
              rCV: 10.8,
              p5: 3200,
              p25: 4500,
              p75: 5900,
              p95: 6800,
            },
          },
        },
        {
          gateId: 'empty_child',
          gateName: 'Zero-parent leaf',
          parentId: 'empty_parent',
          count: 0,
          parentCount: 0,
          totalCount: 1200,
          pctParent: null,
          pctTotal: 0,
          estimable: false,
          maskDigest: 'b'.repeat(64),
          channels: {},
        },
      ],
    },
    {
      sampleId: 'Stimulated_Donor1.fcs',
      sampleName: 'Stimulated Donor 1',
      role: 'sample',
      qcPassed: true,
      stats: [
        {
          gateId: 'cd3',
          gateName: 'CD3+ T cells',
          parentId: 'live',
          count: 680,
          parentCount: 1000,
          totalCount: 1200,
          pctParent: 68.0,
          pctTotal: 56.67,
          estimable: true,
          maskDigest: 'c'.repeat(64),
          channels: {
            'FITC-A': {
              channel: 'FITC-A',
              stain: 'CD3',
              mean: 8400,
              gMFI: 8100,
              median: 8300,
              sd: 700,
              rSD: 620,
              cv: 8.3,
              rCV: 7.5,
              p5: 6100,
              p25: 7600,
              p75: 9000,
              p95: 9800,
            },
          },
        },
      ],
    },
  ];

  const groupTable = {
    headers: ['Sample', 'CD3+ T cells % Parent', 'CD3+ T cells MFI (FITC-A)'],
    rows: [
      ['Healthy Donor 1', 42.0, 5200],
      ['Stimulated Donor 1', 68.0, 8400],
    ],
  };

  it('emits SigCurve-strict osi-handoff-v2 payload with design.v1, UUIDv4 handoffId, and inferred_from_filename when unconfirmed', () => {
    const payload = buildSigCurveHandoff({
      handoffId: '12345678-1234-4234-8234-1234567890ab',
      studyTitle: 'PBMC Study',
      metricChannel: 'FITC-A',
      groupTable,
      sampleStats,
      workspaceId: 'ws-123',
      qcFilterApplied: true,
    });

    expect(payload.protocol).toBe(OSI_HANDOFF_PROTOCOL);
    expect(payload.sourceApp).toBe('flowcyto');
    expect(payload.payloadContract).toBe('osi.table/1');
    expect(Object.hasOwn(payload, 'legacyProtocol')).toBe(false);
    expect(Object.hasOwn(payload, 'populationSnapshots')).toBe(false);
    expect(payload.design.schemaVersion).toBe('design.v1');
    expect(payload.design.source).toBe('inferred_from_filename');
    expect(Object.hasOwn(payload.design, 'confirmedByUser')).toBe(false);
    expect(payload.design.samples).toHaveLength(2);
    expect(payload.design.samples[0].condition).toBe('Healthy');
    expect(payload.design.samples[0].role).toBe('test');
    expect(payload.design.samples[1].condition).toBe('Stimulated');
    expect(payload.sampleMetadata).toHaveLength(2);
    expect(payload.sampleMetadata![0].qcPassed).toBe(true);
    expect(payload.conditionAssignments?.every((ca) => !Object.hasOwn(ca, 'source'))).toBe(true);
    expect(payload.provenance.runId).toBe('ws-123:qc-filtered');
    expect(Object.hasOwn(payload.provenance, 'workspaceId')).toBe(false);
    expect(Object.hasOwn(payload.provenance, 'qcFilterApplied')).toBe(false);
  });

  it('tags design.source as user_confirmed and unitVsCondition as crossed when paired donor sampleMetadata is provided', () => {
    const sampleMetadata: SampleMetadataRow[] = [
      { sampleId: 'Healthy_Donor1.fcs', sampleName: 'Healthy Donor 1', condition: 'Control', donor: 'D1', batch: 'B1' },
      { sampleId: 'Stimulated_Donor1.fcs', sampleName: 'Stimulated Donor 1', condition: 'Treated', donor: 'D1', batch: 'B1' },
    ];
    const payload = buildSigCurveHandoff({
      handoffId: '12345678-1234-4234-8234-1234567890ac',
      studyTitle: 'PBMC Study',
      metricChannel: 'FITC-A',
      groupTable,
      sampleMetadata,
      sampleStats,
      qcFilterApplied: false,
    });

    expect(payload.design.source).toBe('user_confirmed');
    expect(payload.design.experimentalUnit).toBe('donor');
    expect(payload.design.unitVsCondition).toBe('crossed');
    expect(payload.design.samples[0]).toMatchObject({
      condition: 'Control',
      batch: 'B1',
      unitId: 'D1',
      role: 'test',
    });
    expect(Object.hasOwn(payload.design.samples[0], 'donor')).toBe(false);
    expect(payload.sampleMetadata![0]).toMatchObject({
      condition: 'Control',
      donor: 'D1',
      batch: 'B1',
      unitId: 'D1',
    });
    expect(payload.design.samples[1].condition).toBe('Treated');
  });

  it('generalizes OsiHostContext platform across desktop and mobile OS targets', () => {
    const platforms: Array<OsiHostContext['platform']> = ['macos', 'windows', 'linux', 'ios', 'ipados'];
    expect(platforms).toHaveLength(5);
  });

  it('P1-3 & P2-2: links technical replicate tubes via technicalRepOf and keeps sampleId consistent across rowTitles, design.samples, and sampleMetadata', () => {
    const repMetadata: SampleMetadataRow[] = [
      { sampleId: 'tube1.fcs', sampleName: 'Donor1_Ctrl', condition: 'Control', donor: 'D1' },
      { sampleId: 'tube2.fcs', sampleName: 'Donor1_Ctrl', condition: 'Control', donor: 'D1' },
      { sampleId: 'tube3.fcs', sampleName: 'Donor2_Ctrl', condition: 'Control', donor: 'D2' },
    ];
    const repStats = [
      { ...sampleStats[0], sampleId: 'tube1.fcs', sampleName: 'Donor1_Ctrl' },
      { ...sampleStats[0], sampleId: 'tube2.fcs', sampleName: 'Donor1_Ctrl' },
      { ...sampleStats[1], sampleId: 'tube3.fcs', sampleName: 'Donor2_Ctrl' },
    ];
    const repTable = {
      headers: ['Sample', 'CD3+ T cells % Parent'],
      rows: [
        ['Donor1_Ctrl', 41.8],
        ['Donor1_Ctrl', 42.2],
        ['Donor2_Ctrl', 39.5],
      ],
    };

    const payload = buildSigCurveHandoff({
      handoffId: '12345678-1234-4234-8234-1234567890ad',
      studyTitle: 'Tech Rep Study',
      metricChannel: 'FITC-A',
      groupTable: repTable,
      sampleMetadata: repMetadata,
      sampleStats: repStats,
    });

    expect(payload.sourceApp).toBe('flowcyto');
    const rowTitles = payload.tables[0].rowTitles;
    expect(new Set(rowTitles).size).toBe(3);
    expect(payload.design.samples.map((s) => s.sampleId)).toEqual(rowTitles);
    expect(payload.sampleMetadata!.map((s) => s.sampleId)).toEqual(rowTitles);
    expect(payload.conditionAssignments!.map((s) => s.sampleName)).toEqual(rowTitles);

    // Second replicate tube of (D1, Control) links technicalRepOf -> first tube's canonical sampleId
    expect(payload.design.samples[0].technicalRepOf).toBeUndefined();
    expect(payload.design.samples[1].technicalRepOf).toBe(payload.design.samples[0].sampleId);
    expect(payload.sampleMetadata![1].technicalRepOf).toBe(payload.design.samples[0].sampleId);
    expect(payload.design.samples[2].technicalRepOf).toBeUndefined();
  });

  it('P0-4 & P1-4: forwards top-level OSI v2 provenance/contract fields and NFC path-sanitized labels to plugin:osi-platform|create_handoff for both SigCurve and FigSmith', async () => {
    const capturedCalls: Array<{ cmd: string; args?: Record<string, unknown> }> = [];
    const openedStudios: Array<{ slug: string; options?: { handoffId?: string } }> = [];
    const prevWin = (globalThis as { window?: unknown }).window;

    (globalThis as { window?: unknown }).window = {
      __OSI_HOST__: {
        schemaVersion: 1,
        hostVersion: '2.0.0',
        platform: 'macos',
        studioSlug: 'flowcyto',
        vaultRoot: '/vault',
        safeAreaInsets: { top: 0, right: 0, bottom: 0, left: 0 },
        applePencilConnected: false,
        returnToHub: () => {},
        openStudio: async (slug: string, options?: { handoffId?: string }) => {
          openedStudios.push({ slug, options });
        },
      } satisfies OsiHostContext,
      __TAURI_INTERNALS__: {
        invoke: async (cmd: string, args?: Record<string, unknown>) => {
          capturedCalls.push({ cmd, args });
          if (cmd === 'plugin:osi-platform|create_handoff') {
            return {
              handoffId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
              fromStudio: 'flowcyto',
              toStudio: 'sigcurve',
              mimeType: 'application/json',
              label: 'ok',
              fileName: 'ok.json',
              filePath: 'Handoff/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
              createdAtIso: '2026-12-25T00:00:00Z',
            };
          }
          return { ok: true };
        },
      },
    };

    try {
      const rawSha = '1'.repeat(64);
      const recipeSha = '2'.repeat(64);
      // Title containing NFD combining accent + chained "/file:secret" path token
      const dirtyTitle = `Cafe\u0301 /file:secret ~/lab/study`;
      expect(sanitizeOsiBridgeLabel(dirtyTitle)).toBe('Caf\u00e9 secret lab/study');

      const sigPayload = buildSigCurveHandoff({
        handoffId: '12345678-1234-4234-8234-1234567890ae',
        studyTitle: dirtyTitle,
        metricChannel: 'FITC-A',
        groupTable,
        sampleStats,
        workspaceId: 'ws-77',
        recipeSha256: recipeSha,
        rawInputSha256s: [rawSha],
      });

      const sigRes = await sendHandoffToSigCurve(sigPayload);
      expect(sigRes.transport).toBe('osi-handoff');

      const sigCreate = capturedCalls.find(
        (c) =>
          c.cmd === 'plugin:osi-platform|create_handoff' &&
          (c.args?.input as OsiCreateHandoffInput | undefined)?.toStudio === 'sigcurve',
      );
      const sigInput = sigCreate?.args?.input as OsiCreateHandoffInput;
      expect(sigInput).toBeDefined();
      expect(sigInput.payloadContract).toBe('osi.table/1');
      expect(sigInput.sourceSha256).toBe(rawSha);
      expect(sigInput.rawInputSha256s).toEqual([rawSha]);
      expect(sigInput.recipeSha256).toBe(recipeSha);
      expect(sigInput.runId).toBe('ws-77');
      expect(sigInput.label).toBe('Caf\u00e9 secret lab/study');
      expect(sigInput.label.normalize('NFC')).toBe(sigInput.label);

      // FigSmith SVG panel handoff (P1-4)
      const figRes = await sendSvgPanelHandoffToFigSmith({
        svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 80"><text x="10" y="30"><tspan>CD4+</tspan> <tspan>58.2%</tspan></text></svg>',
        label: '/Users/alice/CD4 Panel',
        rawInputSha256s: [rawSha],
        recipeSha256: recipeSha,
        runId: 'ws-77',
      });
      expect(figRes.transport).toBe('osi-handoff');
      expect(figRes.cleanSvg).toContain('<tspan>CD4+</tspan> <tspan>58.2%</tspan>');

      const figCreate = capturedCalls.find(
        (c) =>
          c.cmd === 'plugin:osi-platform|create_handoff' &&
          (c.args?.input as OsiCreateHandoffInput | undefined)?.toStudio === 'figsmith',
      );
      const figInput = figCreate?.args?.input as OsiCreateHandoffInput;
      expect(figInput).toBeDefined();
      expect(figInput.payloadContract).toBe('osi.panel.svg/1');
      expect(figInput.cleanSha256).toMatch(/^[0-9a-f]{64}$/);
      expect(figInput.sourceSha256).toBe(rawSha);
      expect(figInput.rawInputSha256s).toEqual([rawSha]);
      expect(figInput.recipeSha256).toBe(recipeSha);
      expect(figInput.label).toBe('Users/alice/CD4 Panel');
      expect(openedStudios.map((o) => o.slug)).toEqual(['sigcurve', 'figsmith']);
    } finally {
      if (prevWin === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = prevWin;
      }
    }
  });

  it('Loop 13 P0-1 & P2-1: excludes qcPassed:false and role:excluded from conditionAssignments and preserves sub-0.0001% rare precision', () => {
    const rarePct = 0.00004;
    const mrdGroupTable = {
      headers: ['Sample', 'MRD Blasts % Parent', 'MRD Blasts MFI (FITC-A)'],
      rows: [
        ['Healthy Donor 1', rarePct, 1200.123456],
        ['Treated Donor 2', 0.0002, 2400.5],
        ['Treated Donor 3', 0.00015, 1800.25],
        ['Treated Donor 4', 0.0001, 1500.75],
      ],
    };
    const payload = buildSigCurveHandoff({
      handoffId: '12345678-1234-4234-8234-1234567890af',
      studyTitle: 'MRD Cohort',
      metricChannel: 'FITC-A',
      groupTable: mrdGroupTable,
      workspaceId: 'ws-mrd-13',
      sampleStats: [
        {
          sampleId: 'Healthy_D1.fcs',
          sampleName: 'Healthy Donor 1',
          role: 'sample',
          qcPassed: true,
          stats: [
            {
              gateId: 'mrd',
              gateName: 'MRD Blasts',
              parentId: 'live',
              count: 4,
              parentCount: 10_000_000,
              totalCount: 10_000_000,
              pctParent: rarePct,
              pctTotal: rarePct,
              estimable: true,
              maskDigest: '1'.repeat(64),
              channels: {},
            },
          ],
        },
        {
          sampleId: 'Treated_D2_QC_Fail.fcs',
          sampleName: 'Treated Donor 2',
          role: 'sample',
          qcPassed: false,
          stats: [
            {
              gateId: 'mrd',
              gateName: 'MRD Blasts',
              parentId: 'live',
              count: 20,
              parentCount: 10_000_000,
              totalCount: 10_000_000,
              pctParent: 0.0002,
              pctTotal: 0.0002,
              estimable: true,
              maskDigest: '2'.repeat(64),
              channels: {},
            },
          ],
        },
        {
          sampleId: 'Treated_D3_Manual_Excl.fcs',
          sampleName: 'Treated Donor 3',
          role: 'excluded',
          qcPassed: true,
          stats: [
            {
              gateId: 'mrd',
              gateName: 'MRD Blasts',
              parentId: 'live',
              count: 15,
              parentCount: 10_000_000,
              totalCount: 10_000_000,
              pctParent: 0.00015,
              pctTotal: 0.00015,
              estimable: true,
              maskDigest: '3'.repeat(64),
              channels: {},
            },
          ],
        },
        {
          sampleId: 'Treated_D4.fcs',
          sampleName: 'Treated Donor 4',
          role: 'sample',
          qcPassed: true,
          stats: [
            {
              gateId: 'mrd',
              gateName: 'MRD Blasts',
              parentId: 'live',
              count: 10,
              parentCount: 10_000_000,
              totalCount: 10_000_000,
              pctParent: 0.0001,
              pctTotal: 0.0001,
              estimable: true,
              maskDigest: '4'.repeat(64),
              channels: {},
            },
          ],
        },
      ],
      sampleMetadata: [
        { sampleId: 'Healthy_D1.fcs', sampleName: 'Healthy Donor 1', condition: 'Healthy', donor: 'D1', qcPassed: true },
        { sampleId: 'Treated_D2_QC_Fail.fcs', sampleName: 'Treated Donor 2', condition: 'Treated', donor: 'D2', qcPassed: false },
        { sampleId: 'Treated_D3_Manual_Excl.fcs', sampleName: 'Treated Donor 3', condition: 'Treated', donor: 'D3', role: 'excluded' },
        { sampleId: 'Treated_D4.fcs', sampleName: 'Treated Donor 4', condition: 'Treated', donor: 'D4', qcPassed: true },
      ],
    });

    // P2-1: rare-event 0.00004% must NOT round to 0
    const pctTable = payload.tables.find((t) => t.id === 'fc-pct-parent');
    expect(pctTable?.columns[0].values[0]).toBe(rarePct);

    // P0-1: QC-failed and explicitly excluded samples must be marked excluded in design & metadata
    // and omitted from conditionAssignments
    const qcFailDesign = payload.design.samples.find((s) => s.sampleId === 'Treated Donor 2');
    expect(qcFailDesign?.role).toBe('excluded');
    expect(qcFailDesign?.exclusionReason).toBe('qc_failed');
    const exclDesign = payload.design.samples.find((s) => s.sampleId === 'Treated Donor 3');
    expect(exclDesign?.role).toBe('excluded');

    const qcFailMeta = payload.sampleMetadata?.find((m) => m.sampleId === 'Treated Donor 2');
    expect(qcFailMeta?.qcPassed).toBe(false);
    expect(qcFailMeta?.role).toBe('excluded');

    const assignedNames = (payload.conditionAssignments ?? []).map((a) => a.sampleName);
    expect(assignedNames).toContain('Healthy Donor 1');
    expect(assignedNames).toContain('Treated Donor 4');
    expect(assignedNames).not.toContain('Treated Donor 2');
    expect(assignedNames).not.toContain('Treated Donor 3');
  });
});
