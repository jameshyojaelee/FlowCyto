#!/usr/bin/env node
/**
 * Build FlowCyto's self-contained iOS/iPadOS Studio Module into apps/web/dist-ios/
 * conforming to OpenScienceInfra-iOS STUDIO_CONTRACT.md (v1).
 */
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const WEB_DIR = path.join(ROOT, 'apps', 'web');
const DIST_IOS = path.join(WEB_DIR, 'dist-ios');

const webPkg = JSON.parse(fs.readFileSync(path.join(WEB_DIR, 'package.json'), 'utf8'));

// 1. Ensure shared core packages are built
execSync('npm run build -w @flowcyto/cyto-data && npm run build -w @flowcyto/cyto-core', {
  cwd: ROOT,
  stdio: 'inherit',
});

// 2. Build Vite frontend to apps/web/dist-ios/ with base="./" and VITE_OSI_MOBILE=1
fs.rmSync(DIST_IOS, { recursive: true, force: true });
execSync('npx vite build --base ./ --outDir dist-ios', {
  cwd: WEB_DIR,
  stdio: 'inherit',
  env: {
    ...process.env,
    VITE_OSI_MOBILE: '1',
  },
});

// 3. Omit desktop-only download/guide portals from the IPA bundle
for (const omit of ['download', 'guide', 'docs']) {
  const target = path.join(DIST_IOS, omit);
  if (fs.existsSync(target)) {
    fs.rmSync(target, { recursive: true, force: true });
  }
}

// 4. Emit icon.svg
fs.copyFileSync(
  path.join(WEB_DIR, 'public', 'flowcyto-icon.svg'),
  path.join(DIST_IOS, 'icon.svg'),
);

// 5. Emit studio.manifest.json (v1)
const manifest = {
  schemaVersion: 1,
  slug: 'flowcyto',
  name: 'FlowCyto',
  version: webPkg.version || '0.1.15',
  discipline: 'biology',
  tagline: 'Flow, spectral & mass cytometry analysis, gating & unmixing',
  replaces: 'FlowJo & FCS Express',
  accentHex: '#38bdf8',
  icon: 'icon.svg',
  entry: 'index.html',
  pluginName: 'flowcyto',
  supportedExtensions: ['fcs', 'lmd', 'acs', 'wsp', 'xit', 'xml', 'flowcyto'],
  handoffIn: ['application/vnd.flowcyto.workspace+json'],
  handoffOut: [
    'application/x-prism-pzfx',
    'application/vnd.sigcurve.handoff+json',
    'image/svg+xml',
    'application/pdf',
    'text/csv',
  ],
  minRamMb: 256,
  supportsApplePencil: true,
  requiresCamera: false,
  requiresVideoExport: false,
  odrPacks: [],
};

fs.writeFileSync(
  path.join(DIST_IOS, 'studio.manifest.json'),
  JSON.stringify(manifest, null, 2) + '\n',
);

console.log(`Built FlowCyto iOS Studio Module -> ${DIST_IOS}`);
