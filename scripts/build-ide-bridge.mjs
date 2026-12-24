#!/usr/bin/env node
/**
 * Packages `ide-bridge/` into a standard VS Code / Antigravity IDE `.vsix` archive
 * at `dist/ide-bridge/agy-hub-bridge.vsix` without requiring external `vsce`.
 */

import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const BRIDGE_SRC = path.join(ROOT_DIR, 'ide-bridge');
const OUT_DIR = path.join(ROOT_DIR, 'dist', 'ide-bridge');
const OUT_VSIX = path.join(OUT_DIR, 'agy-hub-bridge.vsix');

const CONTENT_TYPES_XML = `<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension=".json" ContentType="application/json" />
  <Default Extension=".js" ContentType="application/javascript" />
  <Default Extension=".vsixmanifest" ContentType="text/xml" />
</Types>
`;

function renderManifest(pkg) {
  return `<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">
  <Metadata>
    <Identity Language="en-US" Id="${pkg.name}" Version="${pkg.version}" Publisher="${pkg.publisher}" />
    <DisplayName>${pkg.displayName}</DisplayName>
    <Description xml:space="preserve">${pkg.description}</Description>
    <Tags>antigravity,agy-hub</Tags>
    <Categories>Other</Categories>
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="${pkg.engines.vscode}" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionDependencies" Value="" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionPack" Value="" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value="ui,workspace" />
    </Properties>
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code" />
  </Installation>
  <Dependencies />
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />
  </Assets>
</PackageManifest>
`;
}

async function main() {
  const pkgRaw = await fs.readFile(path.join(BRIDGE_SRC, 'package.json'), 'utf8');
  const pkg = JSON.parse(pkgRaw);
  const extJs = await fs.readFile(path.join(BRIDGE_SRC, 'extension.js'), 'utf8');

  const stageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-hub-vsix-'));
  try {
    const extDir = path.join(stageDir, 'extension');
    await fs.mkdir(extDir, { recursive: true });
    await fs.writeFile(path.join(stageDir, '[Content_Types].xml'), CONTENT_TYPES_XML, 'utf8');
    await fs.writeFile(path.join(stageDir, 'extension.vsixmanifest'), renderManifest(pkg), 'utf8');
    await fs.writeFile(path.join(extDir, 'package.json'), pkgRaw, 'utf8');
    await fs.writeFile(path.join(extDir, 'extension.js'), extJs, 'utf8');

    await fs.mkdir(OUT_DIR, { recursive: true });
    await fs.rm(OUT_VSIX, { force: true });

    execFileSync(
      'zip',
      ['-q', '-r', OUT_VSIX, '[Content_Types].xml', 'extension.vsixmanifest', 'extension'],
      { cwd: stageDir }
    );

    const st = await fs.stat(OUT_VSIX);
    console.log(`[build:bridge] Built ${path.relative(ROOT_DIR, OUT_VSIX)} (${(st.size / 1024).toFixed(1)} KB)`);
  } finally {
    await fs.rm(stageDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
