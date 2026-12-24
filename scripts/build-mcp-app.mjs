#!/usr/bin/env node
/**
 * Builds AGY Hub's single-file Antigravity MCP App (`dist/mcp/app.html`).
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

const APP_SRC_DIR = path.join(ROOT_DIR, 'src', 'mcp-app');
const CLIENT_ENTRY = path.join(APP_SRC_DIR, 'client.ts');
const STYLES_PATH = path.join(APP_SRC_DIR, 'styles.css');
const TEMPLATE_PATH = path.join(APP_SRC_DIR, 'template.html');
const OUT_FILE = path.join(ROOT_DIR, 'dist', 'mcp', 'app.html');
const MAX_BUNDLE_BYTES = 750 * 1024;

const strictMode = process.argv.includes('--strict');

async function exists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

function escapeInlineScript(js) {
  return js.replace(/<\/script/gi, '<\\/script');
}

function escapeInlineStyle(css) {
  return css.replace(/<\/style/gi, '<\\/style');
}

async function buildMcpApp() {
  if (!(await exists(CLIENT_ENTRY))) {
    const msg = `[build:app] ${path.relative(ROOT_DIR, CLIENT_ENTRY)} not found; skipping.`;
    if (strictMode) throw new Error(msg);
    console.warn(msg);
    return;
  }

  const [hasTemplate, hasStyles] = await Promise.all([
    exists(TEMPLATE_PATH),
    exists(STYLES_PATH),
  ]);

  if (!hasTemplate) {
    throw new Error(`Missing required template: ${path.relative(ROOT_DIR, TEMPLATE_PATH)}`);
  }

  const [templateHtml, rawCss, bundleResult] = await Promise.all([
    fs.readFile(TEMPLATE_PATH, 'utf8'),
    hasStyles ? fs.readFile(STYLES_PATH, 'utf8') : Promise.resolve(''),
    esbuild.build({
      entryPoints: [CLIENT_ENTRY],
      bundle: true,
      format: 'iife',
      platform: 'browser',
      target: ['es2022', 'chrome114', 'safari16', 'firefox115'],
      minify: true,
      sourcemap: false,
      legalComments: 'none',
      write: false,
      define: { 'process.env.NODE_ENV': '"production"' },
    }),
  ]);

  const output = bundleResult.outputFiles?.[0];
  if (!output) throw new Error('[build:app] esbuild produced no output bundle.');

  let minifiedCss = rawCss;
  if (rawCss.trim()) {
    const cssTransform = await esbuild.transform(rawCss, {
      loader: 'css',
      minify: true,
      target: ['chrome114', 'safari16', 'firefox115'],
    });
    minifiedCss = cssTransform.code.trim();
  }

  let html = templateHtml
    .replace('<!-- __AGY_HUB_CSS__ -->', () => `<style>${escapeInlineStyle(minifiedCss)}</style>`)
    .replace('<!-- __AGY_HUB_JS__ -->', () => `<script>${escapeInlineScript(output.text.trim())}</script>`);

  const byteLength = Buffer.byteLength(html, 'utf8');
  if (byteLength >= MAX_BUNDLE_BYTES) {
    throw new Error(`Bundle dist/mcp/app.html is ${(byteLength / 1024).toFixed(1)} KB (>750 KB limit).`);
  }

  await fs.mkdir(path.dirname(OUT_FILE), { recursive: true });
  await fs.writeFile(OUT_FILE, html, 'utf8');
  console.log(`[build:app] Built ${path.relative(ROOT_DIR, OUT_FILE)} (${(byteLength / 1024).toFixed(1)} KB)`);
}

buildMcpApp().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
