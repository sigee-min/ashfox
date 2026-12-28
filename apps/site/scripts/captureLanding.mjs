// Takes every still of the landing page with the public CLI and writes the record that the page
// reads: npm run build:cli && node apps/site/scripts/captureLanding.mjs [part of a shot name ...]
// It needs no network. The same CLI, sources, renderer and browser give the same files.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
require('../../../scripts/tests/tsRegister.js').register();
const { ChromeRenderer } = require('../../cli/src/observe/chrome.ts');

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const sourceRoot = 'docs/showcase/assets';
const outputRoot = path.join(repoRoot, 'apps/site/public/landing');
const recordPath = path.join(outputRoot, 'capture.json');
const cliPath = 'apps/cli/dist/ashfox.cjs';

const HARBOR = 'worlds/fantasy_harbor.ashfox';
const QUALITY = 0.82;
// Day is the light of the world itself. The others are released look presets, unchanged. The world has
// no dusk stage, so dusk is its night, exposed three stops longer: without that the released night
// is black from this camera.
const TIMES = {
  day: { light: '', ev: 0 },
  low: { light: 'stage = golden_hour; look = golden_hour;', ev: 0 },
  dusk: { light: 'stage = night; look = moonlit_lantern;', ev: 3 },
};
const metres = (point) => `(${point.map((value) => `${value}m`).join(', ')})`;
const harborShot = ({ at, target, fov, size, widths }, { light, ev }) => ({
  source: HARBOR,
  widths,
  size,
  pose: [at, target],
  preview: `camera = perspective; at = ${metres(at)}; target = ${metres(target)}; camera { fov = ${fov}; ev_compensation = ${ev}; } ${light} weather = clear;`,
});
// The 3D view has a lens of 46 degrees, so the wide still and the 3D view show the same picture.
const HARBOR_CAMERAS = {
  wide: {
    at: [-50, 15, 60],
    target: [6, 20.5, 18],
    fov: 45,
    size: [2048, 1024],
  },
  phone: {
    at: [-46, 14, 64],
    target: [14, 16.5, 34],
    fov: 40,
    size: [1080, 960],
  },
};
const HARBOR_WIDTHS = { wide: [960, 1440, 2048], phone: [480, 780, 1080] };
const SHOTS = {
  ...Object.fromEntries(
    Object.entries(HARBOR_CAMERAS).flatMap(([camera, spec]) =>
      Object.entries(TIMES).map(([time, light]) => [
        `harbor-${camera}-${time}`,
        harborShot({ ...spec, widths: HARBOR_WIDTHS[camera] }, light),
      ]),
    ),
  ),
  // The outside is one of the stills in public/assets-previews; this is its camera, cut open.
  'structure-interior': {
    size: [1280, 960],
    widths: [1280],
    source: 'structures/tidal_observatory.ashfox',
    preview: 'azimuth = 36; elevation = 40; cutaway = 4; zoom = 1.45;',
  },
};

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const git = (...args) => execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8' }).trim();
const cli = (...args) =>
  execFileSync(process.execPath, [path.join(repoRoot, cliPath), ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
  });
const viewName = (name) => `landing_${name.replaceAll('-', '_')}`;

/** One digest over every source a shot can import. */
const digestSources = async () => {
  const files = (await readdir(path.join(repoRoot, sourceRoot), { recursive: true }))
    .filter((file) => file.endsWith('.ashfox'))
    .sort();
  const parts = await Promise.all(
    files.map(
      async (file) => `${file} ${sha256(await readFile(path.join(repoRoot, sourceRoot, file)))}`,
    ),
  );
  return sha256(parts.join('\n'));
};

/** Renders all shots of one source in a copy that declares them as ordinary preview views. */
const renderSource = async (workRoot, source, shots) => {
  const file = path.join(workRoot, 'assets', source);
  const text = (await readFile(file, 'utf8')).trimEnd();
  const views = shots.map(
    ([name, { preview, size }]) =>
      `  preview ${viewName(name)} { ${preview} size = (${size.join(', ')}); }\n`,
  );
  await writeFile(file, `${text.slice(0, -1)}${views.join('')}}\n`);
  const output = path.join(workRoot, 'png');
  // Several views in one command are for worlds only.
  const batches = source === HARBOR ? [shots] : shots.map((shot) => [shot]);
  for (const batch of batches) {
    const target = batch.length > 1 ? output : path.join(output, `${viewName(batch[0][0])}.png`);
    cli(
      'render',
      file,
      ...batch.flatMap(([name]) => ['--view', viewName(name)]),
      '--output',
      target,
    );
  }
  return output;
};

const encodeInPage = async (base64, widths, quality) => {
  const png = await (await fetch(`data:image/png;base64,${base64}`)).blob();
  const encoded = {};
  for (const width of widths) {
    const full = await createImageBitmap(png);
    const height = Math.round((full.height * width) / full.width);
    const canvas = Object.assign(document.createElement('canvas'), {
      width,
      height,
    });
    const context = canvas.getContext('2d', { willReadFrequently: true });
    context.imageSmoothingQuality = 'high';
    context.drawImage(full, 0, 0, width, height);
    encoded[width] = canvas.toDataURL('image/webp', quality).split(',')[1];
  }
  return encoded;
};

const wanted = process.argv.slice(2);
const selected = Object.entries(SHOTS).filter(
  ([name]) => wanted.length === 0 || wanted.some((part) => name.includes(part)),
);
if (selected.length === 0) throw new Error(`No shot matches ${wanted.join(', ')}`);
const previous =
  selected.length === Object.keys(SHOTS).length
    ? {}
    : JSON.parse(await readFile(recordPath, 'utf8')).shots;

const workRoot = await mkdtemp(path.join(tmpdir(), 'ashfox-landing-'));
const chrome = new ChromeRenderer({ observerBundle: null });
try {
  await cp(path.join(repoRoot, sourceRoot), path.join(workRoot, 'assets'), {
    recursive: true,
  });
  // It declares the library that the sources import.
  await cp(
    path.join(repoRoot, path.dirname(sourceRoot), '.ashfoxworkspace'),
    path.join(workRoot, '.ashfoxworkspace'),
  );
  await Promise.all(
    [outputRoot, path.join(workRoot, 'png')].map((dir) => mkdir(dir, { recursive: true })),
  );
  const shots = { ...previous };
  const bySource = Map.groupBy(selected, ([, shot]) => shot.source);
  for (const [source, group] of bySource) {
    const pngRoot = await renderSource(workRoot, source, group);
    for (const [name, { preview, size, widths, pose }] of group) {
      const png = await readFile(path.join(pngRoot, `${viewName(name)}.png`));
      const encoded = await chrome.withPage((page) =>
        page.evaluate(
          `(${encodeInPage})(${JSON.stringify(png.toString('base64'))}, ${JSON.stringify(widths)}, ${QUALITY})`,
        ),
      );
      const files = {};
      for (const width of widths) {
        const bytes = Buffer.from(encoded[width], 'base64');
        await writeFile(path.join(outputRoot, `${name}-${width}.webp`), bytes);
        files[width] = { bytes: bytes.length, sha256: sha256(bytes) };
      }
      shots[name] = {
        source: `${sourceRoot}/${source}`,
        preview,
        command: `ashfox render ${path.basename(source)} --view ${viewName(name)} --output ${viewName(name)}.png`,
        size,
        pose,
        png: sha256(png),
        files,
      };
      console.log(
        name,
        Object.values(files)
          .map(({ bytes }) => `${Math.round(bytes / 1000)} KB`)
          .join(', '),
      );
    }
  }
  const record = {
    cli: {
      version: cli('--version').trim(),
      revision: git('log', '-1', '--format=%H', '--', 'apps/cli', 'packages'),
      sha256: sha256(await readFile(path.join(repoRoot, cliPath))),
    },
    renderer: process.env.ASHFOX_CHROME_ANGLE || 'swiftshader',
    browser: await chrome.withPage((page) =>
      page.evaluate('navigator.userAgent.match(/Chrome\\/[\\d.]+/)[0]'),
    ),
    encoding: { type: 'image/webp', quality: QUALITY },
    sources: await digestSources(),
    shots: Object.fromEntries(Object.keys(SHOTS).map((name) => [name, shots[name]])),
  };
  await writeFile(recordPath, `${JSON.stringify(record, null, 2)}\n`);
} finally {
  await chrome.close();
  await rm(workRoot, { recursive: true, force: true });
}
