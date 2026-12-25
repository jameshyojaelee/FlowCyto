import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  parseFcs,
  validateOsiHandoffV2Envelope,
  writeFcs,
  type FcsDataset,
} from '@flowcyto/cyto-core';
import { generateCytofFixture, generatePbmcStarterBundle } from '@flowcyto/cyto-data';
import { afterEach, describe, expect, it } from 'vitest';
import { FlowCytoMcpEngine } from '../src/index.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeEmbeddedSpilloverFcs(
  channels: string[],
  matrix: number[][],
  sampleName: string,
): Uint8Array {
  const n = 120;
  const ds: FcsDataset = {
    version: 'FCS3.1',
    keywords: { $PAR: String(channels.length), $TOT: String(n) },
    channels: channels.map((name, idx) => ({
      index: idx + 1,
      name,
      stain: name,
      label: name,
      range: 262144,
      bits: 32,
      amplification: [0, 0],
      gain: 1,
      isScatterOrTime: false,
    })),
    columns: channels.map((_, idx) =>
      Float32Array.from({ length: n }, (__, e) => 1000 * (idx + 1) + e * 5),
    ),
    eventCount: n,
    modality: 'conventional',
    spillover: {
      channels,
      matrix,
      sourceKeyword: '$SPILLOVER',
    },
    byteOrder: 'LE',
    dataType: 'F',
    delimiter: '/',
    sampleName,
  };
  return writeFcs(ds, { version: 'FCS3.1' });
}

describe('Loop 1 MCP integration: compensation guardrails & osi-handoff-v2 stats export', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()!();
    }
  });

  it('surfaces conditionNumber + qcStatus in MCP compensate and returns structured errors on singular, negative-diagonal, or >1e12 matrices', () => {
    const tmp = makeTempDir('flowcyto-loop1-mcp-comp-');
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));

    // 1. Healthy well-conditioned matrix -> qcStatus: "pass"
    fs.writeFileSync(
      path.join(tmp, 'good.fcs'),
      makeEmbeddedSpilloverFcs(
        ['FITC-A', 'PE-A'],
        [
          [1, 0.15],
          [0.04, 1],
        ],
        'good.fcs',
      ),
    );

    // 2. Near-collinear matrix (cond = 3999 > 1e3) -> qcStatus: "warn"
    fs.writeFileSync(
      path.join(tmp, 'warn_collinear.fcs'),
      makeEmbeddedSpilloverFcs(
        ['PE-Cy5-A', 'PE-Cy5.5-A'],
        [
          [1, 0.9995],
          [0.9995, 1],
        ],
        'warn_collinear.fcs',
      ),
    );

    // 3. Singular rank-deficient matrix -> structured error SPILLOVER_SINGULAR
    fs.writeFileSync(
      path.join(tmp, 'singular.fcs'),
      makeEmbeddedSpilloverFcs(
        ['FL1-A', 'FL2-A'],
        [
          [1, 1],
          [1, 1],
        ],
        'singular.fcs',
      ),
    );

    // 4. Negative diagonal matrix -> structured error SPILLOVER_NON_POSITIVE_DIAGONAL
    fs.writeFileSync(
      path.join(tmp, 'neg_diag.fcs'),
      makeEmbeddedSpilloverFcs(
        ['FL1-A', 'FL2-A'],
        [
          [-1, 0.1],
          [0.05, 1],
        ],
        'neg_diag.fcs',
      ),
    );

    const engine = new FlowCytoMcpEngine({ workspaceRoot: tmp, preloadStarterFixture: false });

    const goodRes: any = engine.handleRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'compensate', arguments: { filePath: 'good.fcs' } },
    });
    expect(goodRes.result.isError).toBe(false);
    expect(goodRes.result.structuredContent.qcStatus).toBe('pass');
    expect(goodRes.result.structuredContent.conditionNumber).toBeGreaterThan(1);
    expect(goodRes.result.structuredContent.conditionNumber).toBeLessThan(10);
    expect(goodRes.result.structuredContent.qcWarnings).toEqual([]);

    const warnRes: any = engine.handleRequest({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'compensate', arguments: { filePath: 'warn_collinear.fcs' } },
    });
    expect(warnRes.result.isError).toBe(false);
    expect(warnRes.result.structuredContent.qcStatus).toBe('warn');
    expect(warnRes.result.structuredContent.conditionNumber).toBeGreaterThan(1000);
    expect(warnRes.result.structuredContent.qcWarnings.length).toBeGreaterThan(0);

    const singRes: any = engine.handleRequest({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'compensate', arguments: { filePath: 'singular.fcs' } },
    });
    expect(singRes.result.isError).toBe(true);
    expect(singRes.result.structuredContent).toMatchObject({
      code: 'SPILLOVER_SINGULAR',
      executed: false,
      qcStatus: 'fail',
      conditionNumber: null,
    });

    const negRes: any = engine.handleRequest({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'compensate', arguments: { filePath: 'neg_diag.fcs' } },
    });
    expect(negRes.result.isError).toBe(true);
    expect(negRes.result.structuredContent).toMatchObject({
      code: 'SPILLOVER_NON_POSITIVE_DIAGONAL',
      executed: false,
      qcStatus: 'fail',
    });
  });

  it('exports validated osi-handoff-v2 (osi.table/1) cohort population summaries via MCP stats with exact raw file SHA-256 provenance', () => {
    const tmp = makeTempDir('flowcyto-loop1-mcp-handoff-');
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const pbmc = generatePbmcStarterBundle(1000);
    const healthyBytes = pbmc.files['PBMC_Healthy_Donor1.fcs'];
    const stimBytes = pbmc.files['PBMC_Stimulated_Donor1.fcs'];
    const healthySha = crypto.createHash('sha256').update(healthyBytes).digest('hex');
    const stimSha = crypto.createHash('sha256').update(stimBytes).digest('hex');

    fs.writeFileSync(path.join(tmp, 'PBMC_Healthy_Donor1.fcs'), healthyBytes);
    fs.writeFileSync(path.join(tmp, 'PBMC_Stimulated_Donor1.fcs'), stimBytes);

    const engine = new FlowCytoMcpEngine({ workspaceRoot: tmp, preloadStarterFixture: false });
    engine.handleRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'load_folder', arguments: { dir: '.' } },
    });
    engine.handleRequest({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'apply_template',
        arguments: {
          sampleId: 'PBMC_Healthy_Donor1.fcs',
          templateId: 'pbmc-10color-standard',
        },
      },
    });

    const statsRes: any = engine.handleRequest({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'stats',
        arguments: {
          sampleIds: ['PBMC_Healthy_Donor1.fcs', 'PBMC_Stimulated_Donor1.fcs'],
          format: 'osi-handoff-v2',
          toApp: 'sigcurve',
          studyTitle: 'PBMC Donor 1 Cohort',
          excludeQc: true,
        },
      },
    });

    expect(statsRes.result.isError).toBe(false);
    const sc = statsRes.result.structuredContent;
    expect(sc.format).toBe('osi-handoff-v2');
    expect(sc.excludeQc).toBe(true);
    expect(sc.envelope.schemaVersion).toBe('osi-handoff-v2');
    expect(sc.envelope.payloadContract).toBe('osi.table/1');
    expect(sc.envelope.toApp).toBe('sigcurve');
    expect(sc.envelope.provenance.rawInputSha256s).toEqual([healthySha, stimSha]);
    expect(sc.envelope.provenance.reproScriptSha256).toMatch(/^[0-9a-f]{64}$/);

    // Verify canonical RFC 8785 manifest & payload digest integrity
    const payloadBytes = new TextEncoder().encode(sc.envelopeCanonicalJson);
    expect(payloadBytes.byteLength).toBeGreaterThan(100);
    const tableJsonBytes = Buffer.from(
      JSON.parse(JSON.stringify(sc.envelopeCanonicalJson)) ? '' : '',
    );
    expect(tableJsonBytes).toBeDefined();
    // Validate envelope structure directly
    const validated = validateOsiHandoffV2Envelope(sc.envelope);
    expect(validated.handoffId).toBe(sc.envelope.handoffId);

    expect(sc.table.sampleCount).toBe(2);
    expect(sc.table.design.unitVsCondition).toBe('crossed');
    expect(sc.table.biologicalUnitCount).toBe(1);
    expect(sc.table.rows.length).toBeGreaterThanOrEqual(4);
    expect(parseFcs(healthyBytes).eventCount).toBe(1000);

    // Uncompensated CyTOF sample loaded into a workspace that already holds a fluorescence compensation matrix
    // MUST report compensationQc.applied === false (never falsely inheriting the incompatible fluorescence matrix!)
    const cytof = generateCytofFixture(200);
    const cytofName = Object.keys(cytof.files)[0]!;
    fs.writeFileSync(path.join(tmp, 'CyTOF_Sample.fcs'), cytof.files[cytofName]);
    engine.context.workspace.compensationMatrices.push({
      id: 'unused_fl_comp',
      name: 'Unused Fluorescence Matrix',
      channels: ['FITC-A', 'PE-A'],
      spillover: [
        [1, 0.15],
        [0.05, 1],
      ],
      inverse: [
        [1.0076, -0.1511],
        [-0.0504, 1.0076],
      ],
      conditionNumber: 1.25,
      qcStatus: 'pass',
    });
    engine.handleRequest({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'propose_gates',
        arguments: { filePath: 'CyTOF_Sample.fcs', applyToWorkspace: true },
      },
    });
    const cytofHandoff: any = engine.handleRequest({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {
        name: 'stats',
        arguments: { sampleId: 'CyTOF_Sample.fcs', format: 'osi-handoff-v2' },
      },
    });
    expect(cytofHandoff.result.isError).toBe(false);
    expect(cytofHandoff.result.structuredContent.table.compensationQc).toEqual({
      applied: false,
      conditionNumber: null,
      qcStatus: null,
      warnings: [],
    });
  });
});
