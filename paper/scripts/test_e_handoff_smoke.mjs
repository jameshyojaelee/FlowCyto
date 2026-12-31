#!/usr/bin/env node
/**
 * Test E — Dogfooding `osi-handoff-v2` to FigSmith Smoke Check:
 * 1) Migrates FlowKit 8_color_ICS.wsp to a FlowCyto workspace and runs
 *    `flowcyto plot --format osi-handoff-v2 --to-app figsmith` on
 *    `101_DEN084Y5_15_E01_008_clean.fcs` with a real migrated `.wsp` gate.
 * 2) Runs `flowcyto plot --format osi-handoff-v2 --to-app figsmith` on
 *    Cytek Aurora `Tube_005.fcs` (Zenodo 23235346).
 * 3) Inspects every emitted file in `$FLOWCYTO_PAPER_DATA/phase1/handoff_smoke/`,
 *    verifies schemaVersion, toApp, digest field presence/format, independently recomputes SHA-256
 *    of the clean SVG payload and source FCS file, and validates SVG XML via Python `lxml.etree`.
 */
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DATA_ROOT = process.env.FLOWCYTO_PAPER_DATA || path.join(os.tmpdir(), 'flowcyto-paper-data');
const NODE_BIN = process.env.NODE_BIN || process.execPath;
const PY_BIN = process.env.PYTHON_BIN || path.join(DATA_ROOT, 'envs', 'py-ref', 'bin', 'python');
const CLI_JS = path.resolve(SCRIPT_DIR, '../../packages/cli/dist/index.js');

const PHASE1_DIR = path.join(DATA_ROOT, 'phase1');
const SMOKE_DIR = path.join(PHASE1_DIR, 'handoff_smoke');
fs.mkdirSync(SMOKE_DIR, { recursive: true });

const ICS_WSP = path.join(
  DATA_ROOT,
  'raw',
  'track3_wsp',
  'flowkit',
  'extracted',
  'FlowKit-f2159043b6a56e527d4baacf97490caf8354618e',
  'data',
  '8_color_data_set',
  '8_color_ICS.wsp',
);
const ICS_FCS = path.join(
  DATA_ROOT,
  'raw',
  'track3_wsp',
  'flowkit',
  'extracted',
  'FlowKit-f2159043b6a56e527d4baacf97490caf8354618e',
  'data',
  '8_color_data_set',
  'fcs_files',
  '101_DEN084Y5_15_E01_008_clean.fcs',
);
const AURORA_FCS = path.join(
  DATA_ROOT,
  'raw',
  'track4_spectral',
  'zenodo_23235346',
  'extracted',
  'tumor_total_panel',
  'tumor_total_panel',
  'unmixed',
  'Tube_005.fcs',
);

const SHA256_LOWER_RE = /^[0-9a-f]{64}$/;

function sha256File(fp) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(fp));
  return hash.digest('hex');
}

function sha256Bytes(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function validateSvgWithLxml(svgPath) {
  const pyCode = `
import json, sys, lxml.etree as ET
p = sys.argv[1]
try:
    parser = ET.XMLParser(resolve_entities=False, no_network=True, huge_tree=True)
    tree = ET.parse(p, parser)
    root = tree.getroot()
    tag = ET.QName(root).localname
    ns = ET.QName(root).namespace
    has_script = any(ET.QName(el).localname.lower() == "script" for el in root.iter())
    has_foreign = any(ET.QName(el).localname.lower() == "foreignobject" for el in root.iter())
    el_count = sum(1 for _ in root.iter())
    print(json.dumps({
        "xml_well_formed": True,
        "root_local_name": tag,
        "root_namespace": ns,
        "element_count": el_count,
        "has_script_tag": has_script,
        "has_foreignObject": has_foreign,
        "width": root.attrib.get("width"),
        "height": root.attrib.get("height"),
        "viewBox": root.attrib.get("viewBox"),
        "error": None,
    }))
except Exception as e:
    print(json.dumps({"xml_well_formed": False, "error": f"{type(e).__name__}: {e}"}))
`;
  const out = execFileSync(PY_BIN, ['-c', pyCode, svgPath], { encoding: 'utf8' });
  return JSON.parse(out.trim());
}

function listTree(dir) {
  const files = [];
  function walk(d) {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, ent.name);
      if (ent.isDirectory()) {
        walk(full);
      } else {
        files.push({
          rel_path: path.relative(dir, full),
          abs_path: full,
          bytes: fs.statSync(full).size,
        });
      }
    }
  }
  walk(dir);
  files.sort((a, b) => a.rel_path.localeCompare(b.rel_path));
  return files;
}

function inspectBundleCase(caseName, cliArgs, outDir, fcsPath) {
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  const t0 = Date.now();
  const stdout = execFileSync(NODE_BIN, [CLI_JS, ...cliArgs], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  const elapsedMs = Date.now() - t0;

  const cliJson = JSON.parse(stdout);
  const env = cliJson.envelope;
  const bundleDir = path.join(outDir, env.handoffId);
  const emittedFiles = listTree(bundleDir);

  const envelopePath = path.join(bundleDir, 'envelope.json');
  const manifestPath = path.join(bundleDir, 'manifest.json');
  const payloadPath = path.join(bundleDir, 'payload', env.fileName);

  const envelopeText = fs.readFileSync(envelopePath, 'utf8');
  const envelopeParsed = JSON.parse(envelopeText);
  const payloadBytes = fs.readFileSync(payloadPath);

  const recomputedPayloadSha256 = sha256Bytes(payloadBytes);
  const recomputedEnvelopeSha256 = sha256Bytes(Buffer.from(envelopeText, 'utf8'));
  const recomputedSourceFcsSha256 = sha256File(fcsPath);

  const svgValidation = validateSvgWithLxml(payloadPath);

  // Check both explicit requested field names AND actual OSI v2 envelope field names
  const prov = envelopeParsed.provenance ?? {};
  const fieldsCheck = {
    schemaVersion: envelopeParsed.schemaVersion ?? null,
    schemaVersion_ok: envelopeParsed.schemaVersion === 'osi-handoff-v2',
    toApp: envelopeParsed.toApp ?? null,
    toApp_ok: envelopeParsed.toApp === 'figsmith',
    fromApp: envelopeParsed.fromApp ?? null,
    payloadContract: envelopeParsed.payloadContract ?? null,
    mimeType: envelopeParsed.mimeType ?? null,
    handoffId: envelopeParsed.handoffId ?? null,
    fileName: envelopeParsed.fileName ?? null,
    sizeBytes_matches_disk: envelopeParsed.sizeBytes === payloadBytes.length,
    manifest_json_exists: fs.existsSync(manifestPath),
    envelope_json_exists: fs.existsSync(envelopePath),
    top_level_keys: Object.keys(envelopeParsed),
    provenance_keys: Object.keys(prov),
    cleanSha256: envelopeParsed.cleanSha256 ?? null,
    cleanSha256_valid_hex64: typeof envelopeParsed.cleanSha256 === 'string' && SHA256_LOWER_RE.test(envelopeParsed.cleanSha256),
    cleanSha256_matches_recomputed_payload: envelopeParsed.cleanSha256 === recomputedPayloadSha256,
    rawSha256: envelopeParsed.rawSha256 ?? null,
    rawSha256_valid_hex64: typeof envelopeParsed.rawSha256 === 'string' && SHA256_LOWER_RE.test(envelopeParsed.rawSha256),
    rawSha256_matches_cleanSha256: envelopeParsed.rawSha256 === envelopeParsed.cleanSha256,
    recomputed_payload_sha256: recomputedPayloadSha256,
    cli_envelopeSha256_matches_file: cliJson.envelopeSha256 === recomputedEnvelopeSha256,
    // Check requested provenance/digest names verbatim AND OSI v2 canonical equivalents
    recipeSha256_top_level: envelopeParsed.recipeSha256 ?? null,
    provenance_reproScriptSha256: prov.reproScriptSha256 ?? null,
    provenance_reproScriptSha256_valid_hex64:
      typeof prov.reproScriptSha256 === 'string' && SHA256_LOWER_RE.test(prov.reproScriptSha256),
    sourceDataSha256_top_level: envelopeParsed.sourceDataSha256 ?? null,
    provenance_sourceSha256: prov.sourceSha256 ?? null,
    provenance_sourceSha256_valid_hex64:
      typeof prov.sourceSha256 === 'string' && SHA256_LOWER_RE.test(prov.sourceSha256),
    provenance_rawInputSha256s: prov.rawInputSha256s ?? null,
    rawInputSha256s_contains_exact_fcs_sha256:
      Array.isArray(prov.rawInputSha256s) && prov.rawInputSha256s.includes(recomputedSourceFcsSha256),
    recomputed_source_fcs_sha256: recomputedSourceFcsSha256,
    styleContract: envelopeParsed.styleContract ?? null,
    calibration: envelopeParsed.calibration ?? null,
  };

  return {
    case_name: caseName,
    elapsed_ms: elapsedMs,
    fcs_path: fcsPath,
    bundle_dir: bundleDir,
    emitted_files: emittedFiles,
    fields_check: fieldsCheck,
    svg_validation: svgValidation,
    envelope_full: envelopeParsed,
  };
}

// Step 1: Migrate FlowKit 8_color_ICS.wsp -> FlowCyto workspace
const migratedWsPath = path.join(SMOKE_DIR, 'ics_migrated.flowcyto.json');
const migrateOut = execFileSync(
  NODE_BIN,
  [CLI_JS, 'migrate', ICS_WSP, '--out', migratedWsPath, '--json'],
  { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 },
);
const migrateJson = JSON.parse(migrateOut);
const wsData = JSON.parse(fs.readFileSync(migratedWsPath, 'utf8'));
// Pick a real migrated gate (prefer CD3+ or Singlets or first non-boolean gate)
const chosenGate =
  wsData.gates.find((g) => /cd3/i.test(g.name) && g.type !== 'boolean') ??
  wsData.gates.find((g) => /singlet|lymph/i.test(g.name) && g.type !== 'boolean') ??
  wsData.gates[0];

console.log(
  `Migrated 8_color_ICS.wsp: ${wsData.gates.length} gates; selected gate "${chosenGate.name}" (id=${chosenGate.id}, x=${chosenGate.xChannel}, y=${chosenGate.yChannel ?? 'none'})`,
);

// Step 2: Run plot --format osi-handoff-v2 --to-app figsmith on Case 1 (FlowKit ICS + migrated gate)
const icsOutDir = path.join(SMOKE_DIR, 'flowkit_ics_bundle');
const icsPlotArgs = [
  'plot',
  ICS_FCS,
  '--workspace',
  migratedWsPath,
  '--gate',
  chosenGate.id,
  '--x',
  chosenGate.xChannel,
  ...(chosenGate.yChannel ? ['--y', chosenGate.yChannel] : []),
  '--format',
  'osi-handoff-v2',
  '--to-app',
  'figsmith',
  '--out-dir',
  icsOutDir,
  '--json',
];
const case1 = inspectBundleCase('flowkit_ics_migrated_wsp', icsPlotArgs, icsOutDir, ICS_FCS);

// Step 3: Run plot --format osi-handoff-v2 --to-app figsmith on Case 2 (Cytek Aurora Tube_005.fcs)
const auroraOutDir = path.join(SMOKE_DIR, 'aurora_tube005_bundle');
const auroraPlotArgs = [
  'plot',
  AURORA_FCS,
  '--x',
  'FSC-A',
  '--y',
  'SSC-A',
  '--format',
  'osi-handoff-v2',
  '--to-app',
  'figsmith',
  '--out-dir',
  auroraOutDir,
  '--json',
];
const case2 = inspectBundleCase('aurora_tube005_unmixed', auroraPlotArgs, auroraOutDir, AURORA_FCS);

const out = {
  generated_at_utc: new Date().toISOString(),
  migrated_workspace: {
    source_wsp: ICS_WSP,
    workspace_path: migratedWsPath,
    gate_count: wsData.gates.length,
    selected_gate: {
      id: chosenGate.id,
      name: chosenGate.name,
      type: chosenGate.type,
      xChannel: chosenGate.xChannel,
      yChannel: chosenGate.yChannel ?? null,
    },
    migrate_cli_summary: migrateJson,
  },
  cases: [case1, case2],
};

const outPath = path.join(PHASE1_DIR, 'test_e_results.json');
fs.writeFileSync(outPath, JSON.stringify(out, null, 2));
console.log(`Wrote Test E results to ${outPath}`);
for (const c of [case1, case2]) {
  console.log(`\n=== ${c.case_name} (${c.elapsed_ms} ms) ===`);
  console.log(JSON.stringify({ fields_check: c.fields_check, svg_validation: c.svg_validation, emitted_files: c.emitted_files.map(f => `${f.rel_path} (${f.bytes}B)`) }, null, 2));
}
