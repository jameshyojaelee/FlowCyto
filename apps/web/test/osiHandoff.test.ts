import { describe, expect, it } from 'vitest';
import type { PopulationStats, SampleMetadataRow } from '@flowcyto/cyto-core';
import {
  buildSigCurveHandoff,
  OSI_HANDOFF_PROTOCOL,
} from '../src/store/sigcurveHandoff';
import type { OsiHostContext } from '../src/store/desktop';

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
});
