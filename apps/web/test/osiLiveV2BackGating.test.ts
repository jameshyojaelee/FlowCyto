import crypto from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import * as c from '@flowcyto/cyto-core';
import type { GateNode } from '@flowcyto/cyto-core';
import {
  CanvasWsBridge,
  pushOsiLiveV2Envelope,
  pushWsBridgeEvent,
} from '../../../packages/mcp-server/src/ws-bridge.js';
import type { Study } from '../src/store/model';
import {
  assertLoopbackOsiUrl,
  buildFlowCytoGateSelectionV2,
  buildGatePath,
  canonicalJson,
  DEFAULT_PIXELOGY_WS_URL,
  extractOsiLiveV2Envelope,
  ingestPixelogyCellsIntoStudy,
  isLoopbackOsiUrl,
  OSI_LIVE_V2_APPS,
  OSI_LIVE_V2_PORTS,
  OSI_LIVE_V2_PROTOCOL,
  OsiLiveError,
  OsiReplayGuard,
  PixelogyBackGatingController,
  PixelogyPushChunkAssembler,
  signOsiEnvelope,
  verifyOsiEnvelope,
  type FlowCytoGateSelectionV2,
  type FlowCytoPushCellsV2,
  type OsiSignedEnvelopeV2,
} from '../src/store/osiLiveV2';

const SHARED_SECRET = 'pixelogy-flowcyto-osi-live-v2-hmac-secret-32b';
const IMAGE_SHA256 = 'e'.repeat(64);

function makeSamplePushCellsPayload(
  overrides: Partial<FlowCytoPushCellsV2> = {},
): FlowCytoPushCellsV2 {
  // 6 multiplex IF cells:
  // cell 1001: Singlet (Area=100), CD3=8000, CD8=9200 (CD3+ CD8+ cytotoxic T cell)
  // cell 1002: Singlet (Area=110), CD3=7500, CD8=8800 (CD3+ CD8+ cytotoxic T cell)
  // cell 1003: Singlet (Area=95),  CD3=8200, CD8=350  (CD3+ CD8- helper T cell)
  // cell 1004: Singlet (Area=105), CD3=400,  CD8=250  (CD3- non-T cell)
  // cell 1005: Doublet (Area=420), CD3=9500, CD8=9100 (excluded by Singlets gate)
  // cell 1006: Singlet (Area=115), CD3=7900, CD8=7400 (CD3+ CD8+ cytotoxic T cell)
  return {
    kind: 'flowcyto.push_cells.v2',
    studyId: 'study-tonsil-mif-01',
    imageId: 'tonsil_slide_01_roi_a',
    imageSha256: IMAGE_SHA256,
    pixelSizeUm: 0.325,
    imageWidthPx: 2048,
    imageHeightPx: 1536,
    channelNames: ['DAPI_Area', 'CD3', 'CD8'],
    featureNames: ['CellArea_px', 'CD3_mean', 'CD8_mean'],
    cellIds: [1001, 1002, 1003, 1004, 1005, 1006],
    centroidsPx: [
      [100, 200],
      [140, 220],
      [500, 600],
      [900, 400],
      [1200, 800],
      [160, 240],
    ],
    areasPx: [100, 110, 95, 105, 420, 115],
    matrix: [
      [100, 8000, 9200],
      [110, 7500, 8800],
      [95, 8200, 350],
      [105, 400, 250],
      [420, 9500, 9100],
      [115, 7900, 7400],
    ],
    chunkIndex: 0,
    totalChunks: 1,
    ...overrides,
  };
}

function makeEmptyStudy(): Study {
  return {
    fixture: 'local',
    samples: [],
    workspace: c.createEmptyWorkspace('Test Workspace'),
  };
}

describe('osi-live-v2 Loopback Enforcement, Peer Allowlist & HMAC-SHA256', () => {
  it('matches Pixelogy canonical port mapping and 6-app OSI peer allowlist', () => {
    expect(OSI_LIVE_V2_PROTOCOL).toBe('osi-live-v2');
    expect(OSI_LIVE_V2_PORTS.flowcyto).toBe(47831);
    expect(OSI_LIVE_V2_PORTS.sigcurve).toBe(47841);
    expect(OSI_LIVE_V2_PORTS.pixelogy).toBe(47851);
    expect(OSI_LIVE_V2_PORTS.pstash).toBe(47861);
    expect(OSI_LIVE_V2_PORTS.figsmith).toBe(47871);
    expect(OSI_LIVE_V2_PORTS['openscienceinfra-ios']).toBe(47881);
    expect(OSI_LIVE_V2_APPS).toEqual([
      'pixelogy',
      'flowcyto',
      'pstash',
      'figsmith',
      'sigcurve',
      'openscienceinfra-ios',
    ]);
  });

  it('strictly enforces loopback-only URLs and rejects bypass encodings & external hosts', () => {
    const allowed = [
      'ws://127.0.0.1:47831',
      'ws://127.0.0.1:47851/osi-live-v2',
      'wss://localhost:47851',
      'ws://[::1]:47851',
      'http://127.0.0.1:47831/health',
      'https://localhost:47851',
    ];
    for (const url of allowed) {
      expect(isLoopbackOsiUrl(url), `expected allowed: ${url}`).toBe(true);
    }

    const rejected = [
      '',
      'ws://0.0.0.0:47851',
      'ws://192.168.1.42:47851',
      'ws://10.0.0.8:47851',
      'ws://evil.example:47851',
      'ws://localhost.evil.com:47851',
      'ws://0177.0.0.1:47851',
      'ws://2130706433:47851',
      'ws://127.1:47851',
      'ws://localhost.:47851',
      'ws://[::ffff:127.0.0.1]:47851',
      'ws://user:pass@127.0.0.1:47851',
      'ws://127.0.0.1:0',
      'ws://127.0.0.1:70000',
      'ftp://127.0.0.1:47851',
      'file:///etc/passwd',
      'ws://127.0.0.1:47851\r\nX-Inject: 1',
    ];
    for (const url of rejected) {
      expect(isLoopbackOsiUrl(url), `expected rejected: ${url}`).toBe(false);
      expect(() => assertLoopbackOsiUrl(url)).toThrowError(OsiLiveError);
    }
  });

  it('signs and verifies envelopes with wire-identical RFC 8785 HMAC-SHA256 matching Pixelogy', async () => {
    const payload = makeSamplePushCellsPayload();
    const sentAtIso = '2026-06-01T12:00:00.000Z';
    const nowMs = Date.parse('2026-06-01T12:00:10.000Z');
    const nonce = 'test_nonce_pixelogy_0123456789';

    const signed = await signOsiEnvelope(
      {
        sourceApp: 'pixelogy',
        targetApp: 'flowcyto',
        envelopeId: 'osi_vector_1',
        sentAtIso,
        nonce,
        payload,
      },
      SHARED_SECRET,
    );

    // Independently recompute HMAC-SHA256 with node:crypto over `osi-live-v2\n${canonicalJson(unsigned)}`
    const { hmacAlg: _a, hmacSha256: _h, ...unsigned } = signed;
    const expectedHex = crypto
      .createHmac('sha256', Buffer.from(SHARED_SECRET, 'utf8'))
      .update(`${OSI_LIVE_V2_PROTOCOL}\n${canonicalJson(unsigned)}`, 'utf8')
      .digest('hex');
    expect(signed.hmacSha256).toBe(expectedHex);

    const replayGuard = new OsiReplayGuard();
    const verified = await verifyOsiEnvelope<FlowCytoPushCellsV2>(signed, SHARED_SECRET, {
      replayGuard,
      nowMs,
      expectedSourceApp: 'pixelogy',
      expectedTargetApp: 'flowcyto',
      originUrl: 'ws://127.0.0.1:47851',
    });
    expect(verified.valid).toBe(true);
    expect(verified.envelope.payload.imageSha256).toBe(IMAGE_SHA256);
    expect(replayGuard.hasSeen('pixelogy', nonce, nowMs)).toBe(true);
  });

  it('rejects tampered payloads, wrong secrets, replays, expired timestamps, non-OSI peers, and non-loopback origins', async () => {
    const payload = makeSamplePushCellsPayload();
    const sentAtIso = '2026-06-01T12:00:00.000Z';
    const nowMs = Date.parse('2026-06-01T12:00:05.000Z');
    const replayGuard = new OsiReplayGuard();

    const signed = await signOsiEnvelope(
      {
        sourceApp: 'pixelogy',
        targetApp: 'flowcyto',
        sentAtIso,
        nonce: 'unique_nonce_0123456789abcdef',
        payload,
      },
      SHARED_SECRET,
    );

    // 1. Weak secret (< 16 bytes) rejected
    await expect(
      signOsiEnvelope(
        { sourceApp: 'pixelogy', targetApp: 'flowcyto', payload },
        'too-short',
      ),
    ).rejects.toMatchObject({ code: 'OSI_WEAK_SECRET' });

    // 2. Tampered payload rejected BEFORE recording nonce (cannot poison replay cache)
    const tampered = {
      ...signed,
      payload: { ...signed.payload, studyId: 'tampered-study-id' },
    };
    await expect(
      verifyOsiEnvelope(tampered, SHARED_SECRET, { replayGuard, nowMs }),
    ).rejects.toMatchObject({ code: 'OSI_INVALID_SIGNATURE' });
    expect(replayGuard.size).toBe(0);

    // 3. Wrong secret rejected
    await expect(
      verifyOsiEnvelope(signed, 'different-secret-at-least-16-bytes', { replayGuard, nowMs }),
    ).rejects.toMatchObject({ code: 'OSI_INVALID_SIGNATURE' });

    // 4. Non-loopback origin rejected
    await expect(
      verifyOsiEnvelope(signed, SHARED_SECRET, {
        replayGuard,
        nowMs,
        originUrl: 'ws://192.168.1.99:47851',
      }),
    ).rejects.toMatchObject({ code: 'OSI_NON_LOOPBACK_HOST' });

    // 5. Valid original verifies once, then exact replay is rejected
    await expect(
      verifyOsiEnvelope(signed, SHARED_SECRET, { replayGuard, nowMs }),
    ).resolves.toMatchObject({ valid: true });
    await expect(
      verifyOsiEnvelope(signed, SHARED_SECRET, { replayGuard, nowMs }),
    ).rejects.toMatchObject({ code: 'OSI_REPLAY_DETECTED' });

    // 6. Expired envelope rejected (> 5 min)
    await expect(
      verifyOsiEnvelope(signed, SHARED_SECRET, {
        nowMs: Date.parse('2026-06-01T12:10:00.000Z'),
      }),
    ).rejects.toMatchObject({ code: 'OSI_EXPIRED_ENVELOPE' });

    // 7. Future timestamp rejected (> 30s skew)
    await expect(
      verifyOsiEnvelope(signed, SHARED_SECRET, {
        nowMs: Date.parse('2026-06-01T11:58:00.000Z'),
      }),
    ).rejects.toMatchObject({ code: 'OSI_FUTURE_TIMESTAMP' });

    // 8. Non-OSI peer and self-reflection rejected
    const roguePeer = { ...signed, sourceApp: 'rogue-third-party' };
    await expect(
      verifyOsiEnvelope(roguePeer, SHARED_SECRET, { nowMs }),
    ).rejects.toMatchObject({ code: 'OSI_INVALID_ENVELOPE' });

    await expect(
      signOsiEnvelope(
        { sourceApp: 'flowcyto', targetApp: 'flowcyto', payload },
        SHARED_SECRET,
      ),
    ).rejects.toMatchObject({ code: 'OSI_APP_MISMATCH' });
  });
});

describe('Bidirectional Pixelogy <-> FlowCyto Spatial Back-Gating Loop (osi-live-v2)', () => {
  it('ingests single-chunk and multi-chunk FlowCytoPushCellsV2 into FlowCyto workspace with exact cellId & physical coordinate provenance', async () => {
    const full = makeSamplePushCellsPayload();
    const chunk0: FlowCytoPushCellsV2 = {
      ...full,
      cellIds: full.cellIds.slice(0, 3),
      centroidsPx: full.centroidsPx.slice(0, 3),
      areasPx: full.areasPx!.slice(0, 3),
      matrix: full.matrix.slice(0, 3),
      chunkIndex: 0,
      totalChunks: 2,
    };
    const chunk1: FlowCytoPushCellsV2 = {
      ...full,
      cellIds: full.cellIds.slice(3),
      centroidsPx: full.centroidsPx.slice(3),
      areasPx: full.areasPx!.slice(3),
      matrix: full.matrix.slice(3),
      chunkIndex: 1,
      totalChunks: 2,
    };

    const controller = new PixelogyBackGatingController({
      hmacSecret: SHARED_SECRET,
      pixelogyWsUrl: DEFAULT_PIXELOGY_WS_URL,
      sender: () => {},
    });

    const env0 = await signOsiEnvelope(
      { sourceApp: 'pixelogy', targetApp: 'flowcyto', payload: chunk0 },
      SHARED_SECRET,
    );
    const env1 = await signOsiEnvelope(
      { sourceApp: 'pixelogy', targetApp: 'flowcyto', payload: chunk1 },
      SHARED_SECRET,
    );

    const res0 = await controller.ingestPushCellsEnvelope(env0, {
      originUrl: 'ws://127.0.0.1:47851',
    });
    expect(res0.complete).toBe(false);
    expect(res0.receivedChunks).toBe(1);
    expect(res0.totalChunks).toBe(2);

    const res1 = await controller.ingestPushCellsEnvelope(env1, {
      originUrl: 'ws://127.0.0.1:47851',
    });
    expect(res1.complete).toBe(true);
    expect(res1.merged).toBeDefined();
    expect(res1.merged!.cellIds).toEqual([1001, 1002, 1003, 1004, 1005, 1006]);

    // Reject duplicate cellId across chunks
    const dupAssembler = new PixelogyPushChunkAssembler();
    dupAssembler.pushChunk(chunk0);
    expect(() =>
      dupAssembler.pushChunk({
        ...chunk1,
        cellIds: [1001, 1005, 1006],
      }),
    ).toThrowError(OsiLiveError);

    // Ingest merged payload into FlowCyto Study
    const { study, sampleIndex, sample } = ingestPixelogyCellsIntoStudy(
      makeEmptyStudy(),
      res1.merged!,
    );
    expect(sampleIndex).toBe(0);
    expect(study.samples).toHaveLength(1);
    expect(sample.data.eventCount).toBe(6);
    expect(sample.data.keywords.$SRC).toBe('Pixelogy');
    expect(sample.data.keywords.OSI_IMAGE_SHA256).toBe(IMAGE_SHA256);
    expect(sample.pixelogySource?.pixelSizeUm).toBe(0.325);
    expect(Array.from(sample.pixelogySource!.cellIds)).toEqual([1001, 1002, 1003, 1004, 1005, 1006]);

    const cd3Idx = c.resolveChannelIndex(sample.data, 'CD3_mean');
    const spatialXIdx = c.resolveChannelIndex(sample.data, 'Spatial_X_um');
    expect(cd3Idx).toBeGreaterThanOrEqual(0);
    expect(spatialXIdx).toBeGreaterThanOrEqual(0);
    expect(sample.data.columns[cd3Idx]![0]).toBe(8000);
    expect(sample.data.columns[spatialXIdx]![0]).toBeCloseTo(100 * 0.325, 4);
  });

  it('emits signed outbound FlowCytoGateSelectionV2 back to Pixelogy :47851 on hierarchical gate drawing & updates', async () => {
    const pushPayload = makeSamplePushCellsPayload();
    const { sample } = ingestPixelogyCellsIntoStudy(makeEmptyStudy(), pushPayload);

    // Hierarchical gating tree in raw intensity coordinates:
    // Singlets (CellArea_px <= 200) -> CD3+ T cells (CD3_mean >= 2000) -> CD8+ Cytotoxic (CD8_mean >= 5000)
    const gates: GateNode[] = [
      {
        id: 'g_singlets',
        name: 'Singlets',
        parentId: null,
        type: 'range',
        xChannel: 'CellArea_px',
        min: 50,
        max: 200,
        coordinateSpace: 'raw',
        color: '#56B4E9',
      },
      {
        id: 'g_cd3',
        name: 'CD3+ T cells',
        parentId: 'g_singlets',
        type: 'rectangle',
        xChannel: 'CD3_mean',
        yChannel: 'CD8_mean',
        xMin: 2000,
        xMax: 15000,
        yMin: 0,
        yMax: 15000,
        coordinateSpace: 'raw',
        color: '#009E73',
      },
      {
        id: 'g_cd8',
        name: 'CD8+ Cytotoxic',
        parentId: 'g_cd3',
        type: 'rectangle',
        xChannel: 'CD3_mean',
        yChannel: 'CD8_mean',
        xMin: 2000,
        xMax: 15000,
        yMin: 5000,
        yMax: 15000,
        coordinateSpace: 'raw',
        color: '#D55E00',
      },
    ];

    expect(buildGatePath(gates, 'g_cd8')).toEqual([
      'Singlets',
      'CD3+ T cells',
      'CD8+ Cytotoxic',
    ]);

    const sentFrames: Array<{
      targetUrl: string;
      envelope: OsiSignedEnvelopeV2<FlowCytoGateSelectionV2>;
    }> = [];

    const controller = new PixelogyBackGatingController({
      hmacSecret: SHARED_SECRET,
      pixelogyWsUrl: DEFAULT_PIXELOGY_WS_URL,
      sender: (targetUrl, envelope) => {
        sentFrames.push({ targetUrl, envelope });
      },
    });

    // 1. Emit dragging update for CD8+ Cytotoxic leaf gate
    const dragEnv = await controller.emitGateSelection({
      sample,
      gates,
      gateId: 'g_cd8',
      interactionState: 'dragging',
    });

    expect(sentFrames).toHaveLength(1);
    expect(sentFrames[0]!.targetUrl).toBe('ws://127.0.0.1:47851');
    expect(dragEnv.protocol).toBe('osi-live-v2');
    expect(dragEnv.sourceApp).toBe('flowcyto');
    expect(dragEnv.targetApp).toBe('pixelogy');
    expect(dragEnv.messageType).toBe('flowcyto.gate_selection.v2');
    expect(dragEnv.payload.imageId).toBe(pushPayload.imageId);
    expect(dragEnv.payload.imageSha256).toBe(IMAGE_SHA256);
    expect(dragEnv.payload.gateId).toBe('g_cd8');
    expect(dragEnv.payload.gatePath).toEqual(['Singlets', 'CD3+ T cells', 'CD8+ Cytotoxic']);
    // Doublet cell 1005 is excluded by Singlets; helper cell 1003 & CD3- cell 1004 excluded -> [1001, 1002, 1006]
    expect(dragEnv.payload.selectedCellIds).toEqual([1001, 1002, 1006]);
    expect(dragEnv.payload.colorHex).toBe('#D55E00');
    expect(dragEnv.payload.interactionState).toBe('dragging');
    expect(dragEnv.payload.seq).toBe(0);
    expect(dragEnv.payload.stats.totalEvents).toBe(6);
    expect(dragEnv.payload.stats.gatedEvents).toBe(3);
    expect(dragEnv.payload.stats.pctOfTotal).toBe(50);
    // Parent CD3+ T cells has 4 events (1001, 1002, 1003, 1006) -> 3/4 = 75%
    expect(dragEnv.payload.stats.pctOfParent).toBe(75);
    expect(dragEnv.payload.stats.medianByChannel.CD3_mean).toBe(7900);
    expect(dragEnv.payload.stats.medianByChannel.CD8_mean).toBe(8800);

    // 2. User adjusts CD8 threshold higher (committed) -> monotonic seq = 1, only [1001, 1002] selected
    const updatedGates: GateNode[] = gates.map((g) =>
      g.id === 'g_cd8' && g.type === 'rectangle' ? { ...g, yMin: 8000 } : g,
    );
    const commitEnv = await controller.emitGateSelection({
      sample,
      gates: updatedGates,
      gateId: 'g_cd8',
      interactionState: 'committed',
    });
    expect(commitEnv.payload.seq).toBe(1);
    expect(commitEnv.payload.interactionState).toBe('committed');
    expect(commitEnv.payload.selectedCellIds).toEqual([1001, 1002]);
    expect(commitEnv.payload.stats.gatedEvents).toBe(2);
    expect(commitEnv.payload.stats.pctOfParent).toBe(50);

    // 3. Receiver-side (Pixelogy) verification accepts both envelopes and blocks replay
    const pixelogyReplayGuard = new OsiReplayGuard();
    const verifiedDrag = await verifyOsiEnvelope<FlowCytoGateSelectionV2>(
      dragEnv,
      SHARED_SECRET,
      {
        replayGuard: pixelogyReplayGuard,
        expectedSourceApp: 'flowcyto',
        expectedTargetApp: 'pixelogy',
        originUrl: 'ws://127.0.0.1:47831',
      },
    );
    expect(verifiedDrag.valid).toBe(true);
    const verifiedCommit = await verifyOsiEnvelope<FlowCytoGateSelectionV2>(
      commitEnv,
      SHARED_SECRET,
      {
        replayGuard: pixelogyReplayGuard,
        expectedSourceApp: 'flowcyto',
        expectedTargetApp: 'pixelogy',
        originUrl: 'ws://127.0.0.1:47831',
      },
    );
    expect(verifiedCommit.valid).toBe(true);

    // 4. Non-loopback target override is strictly refused
    await expect(
      controller.emitGateSelection({
        sample,
        gates,
        gateId: 'g_cd8',
        targetUrl: 'ws://remote-lab.example:47851',
      }),
    ).rejects.toMatchObject({ code: 'OSI_NON_LOOPBACK_HOST' });

    // 5. Direct helper rejects non-Pixelogy sample
    const plainSample = { ...sample, pixelogySource: undefined };
    expect(() =>
      buildFlowCytoGateSelectionV2({
        sample: plainSample,
        gates,
        gateId: 'g_cd8',
        seq: 0,
      }),
    ).toThrowError(OsiLiveError);
  });

  it('unwraps both bare and bridge-wrapped osi-live-v2 messages', async () => {
    const env = await signOsiEnvelope(
      {
        sourceApp: 'pixelogy',
        targetApp: 'flowcyto',
        payload: makeSamplePushCellsPayload(),
      },
      SHARED_SECRET,
    );
    expect(extractOsiLiveV2Envelope(env)).toEqual(env);
    expect(extractOsiLiveV2Envelope({ type: 'osi-live-v2', payload: env })).toEqual(env);
    expect(extractOsiLiveV2Envelope({ type: 'gate:propose', payload: {} })).toBeNull();
  });
});

describe('CanvasWsBridge osi-live-v2 Forwarding & Backwards Compatibility', () => {
  const bridges: CanvasWsBridge[] = [];

  afterEach(async () => {
    while (bridges.length > 0) {
      const b = bridges.pop()!;
      await b.stop();
    }
  });

  it('verifies & forwards signed osi-live-v2 frames, rejects tampered/replayed frames, and preserves osi-handoff-v2 & sigcurve-handoff-v1', async () => {
    const received: Array<{ type: string; payload?: unknown }> = [];
    const bridge = new CanvasWsBridge({
      port: 0,
      osiLiveV2Secret: SHARED_SECRET,
      onMessage: (msg) => received.push({ type: msg.type, payload: msg.payload }),
    });
    bridges.push(bridge);
    const port = await bridge.start();

    const signedPush = await signOsiEnvelope(
      {
        sourceApp: 'pixelogy',
        targetApp: 'flowcyto',
        payload: makeSamplePushCellsPayload(),
      },
      SHARED_SECRET,
    );

    // 1. Valid signed osi-live-v2 frame succeeds
    const pushRes = await pushOsiLiveV2Envelope(signedPush, {
      host: '127.0.0.1',
      port,
      token: bridge.token,
    });
    expect(pushRes.ok).toBe(true);
    expect(pushRes.ack?.event).toBe('osi-live-v2');
    expect(received.some((r) => r.type === 'osi-live-v2')).toBe(true);

    // 2. Replayed osi-live-v2 frame is rejected by bridge
    const replayRes = await pushOsiLiveV2Envelope(signedPush, {
      host: '127.0.0.1',
      port,
      token: bridge.token,
    });
    expect(replayRes.ok).toBe(false);
    expect(replayRes.error).toMatch(/replay/i);

    // 3. Tampered osi-live-v2 frame is rejected by bridge
    const tampered = {
      ...signedPush,
      nonce: 'tampered_nonce_0123456789abcd',
    };
    const tamperRes = await pushOsiLiveV2Envelope(tampered, {
      host: '127.0.0.1',
      port,
      token: bridge.token,
    });
    expect(tamperRes.ok).toBe(false);
    expect(tamperRes.error).toMatch(/HMAC|signature/i);

    // 4. Non-loopback URL is strictly refused by pushOsiLiveV2Envelope
    await expect(
      pushOsiLiveV2Envelope(signedPush, {
        wsUrl: 'ws://evil.example:47851',
        token: bridge.token,
      }),
    ).rejects.toThrow(/non-loopback/i);

    // 5. Backwards compatibility: osi-handoff-v2 and sigcurve-handoff-v1 still pass through cleanly
    const handoffV2Res = await pushWsBridgeEvent(
      {
        type: 'osi-handoff-v2',
        payload: {
          protocol: 'osi-handoff-v2',
          legacyProtocol: 'sigcurve-handoff-v1',
          handoffId: 'fc-compat-v2',
        },
      },
      { host: '127.0.0.1', port, token: bridge.token },
    );
    expect(handoffV2Res.ok).toBe(true);
    expect(handoffV2Res.ack?.event).toBe('osi-handoff-v2');

    const legacyV1Res = await pushWsBridgeEvent(
      {
        type: 'sigcurve-handoff-v1',
        payload: {
          protocol: 'sigcurve-handoff-v1',
          handoffId: 'fc-compat-v1',
        },
      },
      { host: '127.0.0.1', port, token: bridge.token },
    );
    expect(legacyV1Res.ok).toBe(true);
    expect(legacyV1Res.ack?.event).toBe('sigcurve-handoff-v1');
  });
});
