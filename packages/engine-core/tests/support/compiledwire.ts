import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { compileNodeBundle, readGameAssetManifest, readSnapshot } from '../../../asset-build/src';
import type { ManifestCase } from './gamecases';

const REPO = path.resolve(__dirname, '../../../..');
const SOURCES = [
  { kind: 'models', name: 'tideline_heron', format: 'glb', id: 'bird.heron' },
  { kind: 'sprites', name: 'stitched_panel', format: 'png', id: 'ui.panel' },
  { kind: 'structures', name: 'kiln_hall', format: 'glb', id: 'structure.kiln' },
  { kind: 'sounds', name: 'leaf_steps', format: 'wav', id: 'sfx.steps' },
  { kind: 'sounds', name: 'wind_tunnel', format: 'wav', id: 'sfx.wind' },
] as const;

const configuration = () => ({
  format: 'ashfox-workspace',
  version: 2,
  name: 'game-wire-conformance',
  packages: [
    {
      name: 'quay',
      root: 'assets/module/quay',
      manifest: {
        format: 'ashfox-package',
        version: 1,
        entries: [],
        modules: [{ subpath: './quay', path: 'quay.ashfox' }],
        dependencies: [],
      },
    },
    ...[...new Set(SOURCES.map((s) => s.kind))].map((kind) => ({
      name: kind,
      root: `assets/${kind}`,
      manifest: {
        format: 'ashfox-package',
        version: 1,
        entries: SOURCES.filter((s) => s.kind === kind).map((s) => ({
          name: s.name,
          path: `${s.name}.ashfox`,
        })),
        modules: [],
        dependencies: [],
      },
    })),
  ],
  include: ['assets/**/*.ashfox'],
  ignore: [],
  build: { directory: 'dist/build' },
  exports: SOURCES.map((s) => ({
    name: s.name,
    entry: { packageName: s.kind, entryName: s.name },
    format: s.format,
    directory: `dist/${s.name}`,
  })),
  packs: ['wav', 'ogg'].map((audio) => ({
    name: `wire_${audio}`,
    format: 'game_assets',
    directory: `dist/${audio}`,
    archive: false,
    audio,
    unitsPerMeter: 16,
    pixelsPerUnit: 16,
    spriteFilter: 'nearest',
    assets: SOURCES.map((s) => ({ id: s.id, source: s.name, path: `${s.kind}/${s.name}` })),
  })),
});

/** Compile real authoring sources and both pack codecs; no hand-built manifest is the positive oracle. */
export const compiledManifests = async (): Promise<readonly ManifestCase[]> => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-wire-'));
  try {
    const module = 'assets/module/quay/quay.ashfox';
    fs.cpSync(path.join(REPO, 'docs/showcase', module), path.join(root, module));
    for (const s of SOURCES) {
      const rel = `assets/${s.kind}/${s.name}.ashfox`;
      const dest = path.join(root, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(path.join(REPO, 'docs/showcase', rel), dest);
    }
    const config = path.join(root, '.ashfoxworkspace');
    fs.writeFileSync(config, JSON.stringify(configuration()));
    const bundle = await compileNodeBundle(readSnapshot(config), 'game-wire-test', undefined, {
      noCache: true,
    });
    return ['wav', 'ogg'].map((audio) => {
      const file = bundle.artifacts.find(
        (a) => a.path === `assets/wire_${audio}/game-assets/assets.json`,
      );
      assert.ok(file, `Compiler did not produce ${audio} assets.json`);
      const json = new TextDecoder().decode(file.bytes);
      const manifest = readGameAssetManifest(JSON.parse(json));
      assert.deepEqual(
        new Set(manifest.assets.map((asset) => asset.id)),
        new Set(SOURCES.map((s) => s.id)),
      );
      const wind = manifest.assets.find((asset) => asset.id === 'sfx.wind');
      assert.ok(wind?.kind === 'sound' && wind.variants.length > 0);
      assert.ok(
        wind.variants.every((variant) => variant.playback.kind === 'loop' && variant.stream),
      );
      return {
        label: `compiler-generated ${audio} pack`,
        json,
      };
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
};
