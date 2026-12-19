import { describe, expect, it } from 'vitest';
import { generatePbmcStarterBundle } from '@flowcyto/cyto-data';
import {
  applyCompensation,
  buildCompensationMatrix,
  computeRecipeFingerprint,
  createEmptyWorkspace,
  executeCytoTool,
  parseFcs,
  parseGatingMl,
  proposeGatingStrategy,
  sha256Hex,
  verifyGatingReproducibility,
  type CytoToolContext,
  type GateNode,
} from '../src/index.js';

describe('deterministic gating reproducibility verification', () => {
  it('matches NIST FIPS 180-4 SHA-256 test vectors exactly', () => {
    expect(sha256Hex('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(sha256Hex('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
    expect(sha256Hex('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq')).toBe(
      '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1',
    );
  });

  it('assigns deterministic fallback IDs to Gating-ML gates lacking a gating:id attribute', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<gating:Gating-ML xmlns:gating="http://www.isac-net.org/std/Gating-ML/v2.0/gating" xmlns:data-type="http://www.isac-net.org/std/Gating-ML/v2.0/datatypes">
  <gating:RectangleGate>
    <gating:dimension gating:min="10000" gating:max="200000">
      <data-type:fcs-dimension data-type:name="FSC-A" />
    </gating:dimension>
  </gating:RectangleGate>
</gating:Gating-ML>`;
    const first = parseGatingMl(xml);
    const second = parseGatingMl(xml);
    expect(first.gates).toHaveLength(1);
    expect(first.gates[0].id).toMatch(/^gate_[0-9a-f]{8}$/);
    expect(first.gates[0].id).toBe(second.gates[0].id);
  });

  it('produces timestamp/order-invariant recipeSha256 and verifies 0-event drift across repeats, JSON, and Gating-ML 2.0', () => {
    const bundle = generatePbmcStarterBundle(1500);
    const rawBytes = bundle.files['PBMC_Healthy_Donor1.fcs'];
    const rawDs = parseFcs(rawBytes);
    const comp = buildCompensationMatrix(rawDs.spillover!, 'comp_pbmc', 'PBMC Comp');
    const compDs = applyCompensation(rawDs, comp);
    const proposed = proposeGatingStrategy(compDs).map((p) => p.gate);

    // Add an extra ellipse and boolean gate to stress all 6 gate primitives through Gating-ML + JSON roundtrips
    const extraGates: GateNode[] = [
      ...proposed,
      {
        id: 'custom_ellipse',
        name: 'Scatter Ellipse',
        parentId: null,
        type: 'ellipse',
        xChannel: 'FSC-A',
        yChannel: 'SSC-A',
        cx: 100000,
        cy: 60000,
        rx: 45000,
        ry: 35000,
        angleRad: 0.25,
        coordinateSpace: 'raw',
      },
      {
        id: 'custom_bool',
        name: 'Cells AND Ellipse',
        parentId: null,
        type: 'boolean',
        op: 'AND',
        refs: [proposed[0].id, 'custom_ellipse'],
      },
    ];

    const res = verifyGatingReproducibility({
      dataset: compDs,
      rawDataset: rawDs,
      gates: extraGates,
      compensation: comp,
      fileBytes: rawBytes,
      repeats: 3,
    });

    expect(res.passed).toBe(true);
    expect(res.fileSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(res.datasetSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(res.recipeSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(res.checks.deterministicRepeat.passed).toBe(true);
    expect(res.checks.deterministicRepeat.maxEventDrift).toBe(0);
    expect(res.checks.workspaceJsonRoundtrip.passed).toBe(true);
    expect(res.checks.workspaceJsonRoundtrip.maxEventDrift).toBe(0);
    expect(res.checks.gatingMlRoundtrip.passed).toBe(true);
    expect(res.checks.gatingMlRoundtrip.maxEventDrift).toBe(0);
    expect(res.populations).toHaveLength(extraGates.length);

    // Recipe fingerprint must be invariant to gate array order and cosmetic metadata
    const reordered = [...extraGates].reverse().map((g) => ({ ...g, color: '#ff00aa' }));
    expect(computeRecipeFingerprint({ gates: reordered, compensation: comp })).toBe(res.recipeSha256);

    // Execute via unified CytoTool registry as well
    const ws = createEmptyWorkspace('Verify Tool Test');
    ws.gates = extraGates;
    ws.compensationMatrices = [comp];
    const ctx: CytoToolContext = {
      datasets: new Map([['healthy', compDs]]),
      activeSampleId: 'healthy',
      workspace: ws,
    };
    const toolRes = executeCytoTool('verify_reproducibility', { sampleId: 'healthy', repeats: 2 }, ctx) as any;
    expect(toolRes.passed).toBe(true);
    expect(toolRes.recipeSha256).toBe(res.recipeSha256);
  });
});
