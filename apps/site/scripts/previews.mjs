// Renders the stills in public/assets-previews/ again: offline, and only through the public CLI.
// Each source is copied and gets one more declared `preview still` block; nothing is retouched.
// Usage: npm run build:cli && npm --workspace @ashfox/site run previews -- [asset id ...]
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { previewHref, PREVIEW_SIZES } from '../src/studio/previews.js';

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const publicDir = path.join(repoRoot, 'apps/site/public');
const recordFile = path.join(publicDir, 'assets-previews/previews.json');
const showcase = 'docs/showcase';
const cli = 'apps/cli/dist/ashfox.cjs';
const { ASSET_CATALOG } = require('../../../scripts/landing/catalog.js');
const { DOMAIN_IDS, is3dDomain } = require('../../../scripts/landing/domains.js');

const QUALITY = 0.82;
const kinds = DOMAIN_IDS.filter(is3dDomain).join('|');
const KIND_VIEWS = {
  model: 'azimuth = 36; elevation = 18; zoom = 1.15;',
  structure: 'azimuth = 36; elevation = 22; zoom = 1.12;',
  vfx: 'azimuth = 26; elevation = 27;',
};
// Worlds need their own camera. Long or tall bodies must fit the phone's square stage.
const VIEWS = {
  __proto__: null,
  fantasy_harbor:
    'camera = perspective; at = (92m, 34m, 96m); target = (-2m, 12m, 6m); camera { fov = 56; } stage = golden_hour; weather = clear;',
  watershed_frontier:
    'camera = perspective; at = (19m, 24m, -57m); target = (-9m, 26m, -77m); camera { fov = 68; } stage = golden_hour; weather = clear;',
  climbing_gecko: 'azimuth = 52; elevation = 30; zoom = 0.74;',
  gliding_ray: 'azimuth = 36; elevation = 30; zoom = 1.15;',
  orchard_automaton: 'azimuth = 36; elevation = 18;',
  port_sailor: 'azimuth = 36; elevation = 14;',
};

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const git = (...args) => execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8' }).trim();
const [width, height] = PREVIEW_SIZES.poster;

/** Finds the 3D entry of a source; sprites, tiles and sounds have none and need no still. */
const readEntry = ({ id, sourcePath }) => {
  const source = readFileSync(path.join(repoRoot, sourcePath), 'utf8');
  const match = new RegExp(`^\\s*(${kinds})\\s+${id}\\s*\\{`, 'mu').exec(source);
  return (
    match && {
      source,
      kind: match[1],
      bodyStart: match.index + match[0].length,
    }
  );
};

/** Adds the view after the entry's imports, which must stay first in their block. */
const withStillView = ({ source, bodyStart }, view) => {
  const importLine = /(?:\s|\/\/[^\n]*\n)*import\s[^;]*;/uy;
  let at = bodyStart;
  for (importLine.lastIndex = at; importLine.test(source);) at = importLine.lastIndex;
  const block = `\n  preview still { ${view} size = (${width}, ${height}); }\n`;
  return source.slice(0, at) + block + source.slice(at);
};

const encode = (page, png, size) =>
  page.evaluate(`(async () => {
    const image = await createImageBitmap(await (await fetch('data:image/png;base64,${png}')).blob(),
      { resizeWidth: ${size[0]}, resizeHeight: ${size[1]}, resizeQuality: 'high' });
    const canvas = Object.assign(document.createElement('canvas'), { width: ${size[0]}, height: ${size[1]} });
    canvas.getContext('2d').drawImage(image, 0, 0);
    return canvas.toDataURL('image/webp', ${QUALITY}).split(',')[1];
  })()`);

const only = new Set(process.argv.slice(2));
const jobs = [];
for (const entry of ASSET_CATALOG) {
  if (only.size && !only.has(entry.id)) continue;
  const found = readEntry(entry);
  if (!found) continue;
  // An effect is shown at its brightest moment.
  const time = entry.peakTimeSec ? `time = ${entry.peakTimeSec}s; ` : '';
  const framing = VIEWS[entry.id] ?? KIND_VIEWS[found.kind];
  if (!framing) throw new Error(`Missing still view for ${entry.id}`);
  jobs.push({ entry, found, view: time + framing });
}
const missing = [...only].filter((id) => !jobs.some(({ entry }) => entry.id === id));
if (missing.length) throw new Error(`No 3D asset is called ${missing.join(', ')}`);

require('../../../scripts/tests/tsRegister.js').register();
const { ChromeRenderer } = require('../../cli/src/observe/chrome.ts');
const workspace = mkdtempSync(path.join(os.tmpdir(), 'ashfox-previews-'));
const chrome = new ChromeRenderer({ observerBundle: null });
const rendered = [];
const stills = only.size ? JSON.parse(readFileSync(recordFile, 'utf8')).stills : {};

try {
  cpSync(path.join(repoRoot, showcase), workspace, { recursive: true });
  mkdirSync(path.dirname(recordFile), { recursive: true });
  const renderNext = async () => {
    for (let job; (job = jobs.shift());) {
      const { entry, found, view } = job;
      const input = path.join(workspace, path.relative(showcase, entry.sourcePath));
      const output = path.join(workspace, `${entry.id}.png`);
      writeFileSync(input, withStillView(found, view));
      const args = [
        path.join(repoRoot, cli),
        'render',
        input,
        '--view',
        'still',
        '--output',
        output,
      ];
      await promisify(execFile)(process.execPath, args, { cwd: workspace });
      rendered.push({ entry, output });
      stills[entry.id] = {
        source: entry.sourcePath,
        sourceDigest: sha256(found.source),
        view,
        files: {},
      };
      console.log(`rendered ${entry.id}`);
    }
  };
  await Promise.all([renderNext(), renderNext(), renderNext()]);
  await chrome.withPage(async (page) => {
    for (const { entry, output } of rendered) {
      const png = readFileSync(output).toString('base64');
      for (const [kind, size] of Object.entries(PREVIEW_SIZES)) {
        const href = previewHref(entry, kind);
        const bytes = Buffer.from(await encode(page, png, size), 'base64');
        writeFileSync(path.join(publicDir, href), bytes);
        stills[entry.id].files[href] = sha256(bytes);
      }
    }
  });
} finally {
  await chrome.close();
  rmSync(workspace, { recursive: true, force: true });
}

const record = {
  revision: git('log', '-1', '--format=%H', '--', showcase, 'packages', 'apps/cli'),
  command: 'ashfox render <source> --view still --output <id>.png',
  capture: { size: [width, height], format: 'webp', quality: QUALITY },
  stills: Object.fromEntries(Object.entries(stills).sort(([a], [b]) => (a < b ? -1 : 1))),
};
writeFileSync(recordFile, `${JSON.stringify(record, null, 2)}\n`);
