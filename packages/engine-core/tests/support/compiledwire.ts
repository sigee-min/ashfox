import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { compileNodeBundle, readGameAssetManifest, readSnapshot } from '../../../asset-build/src';
import type { ManifestCase } from './gamecases';

const REPO = path.resolve(__dirname, '../../../..');
const copySources = (root: string) => {
  const source = (kind: string, name: string, format: string, id: string) => {
    const rel = `assets/${kind}/${name}.ashfox`;
    const dest = path.join(root, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(path.join(REPO, 'docs/showcase', rel), dest);
    return { kind, name, format, id };
  };
  return [
    source('models', 'tideline_heron', 'glb', 'bird.heron'),
    source('sprites', 'stitched_panel', 'png', 'ui.panel'),
    source('structures', 'kiln_hall', 'glb', 'structure.kiln'),
    source('sounds', 'leaf_steps', 'wav', 'sfx.steps'),
    source('sounds', 'wind_tunnel', 'wav', 'sfx.wind'),
  ];
};

const configuration = (sources: ReturnType<typeof copySources>) => ({
  format: 'ashfox-workspace',
  version: 1,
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
    ...[...new Set(sources.map((s) => s.kind))].map((kind) => ({
      name: kind,
      root: `assets/${kind}`,
      manifest: {
        format: 'ashfox-package',
        version: 1,
        entries: sources
          .filter((s) => s.kind === kind)
          .map((s) => ({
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
  exports: sources.map((s) => ({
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
    assets: sources.map((s) => ({ id: s.id, source: s.name, path: `${s.kind}/${s.name}` })),
  })),
});

/** Compile real authoring sources and both pack codecs; no hand-built manifest is the positive oracle. */
export const compiledManifests = async (): Promise<readonly ManifestCase[]> => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-wire-'));
  try {
    const module = 'assets/module/quay/quay.ashfox';
    fs.cpSync(path.join(REPO, 'docs/showcase', module), path.join(root, module));
    const sources = copySources(root);
    const config = path.join(root, '.ashfoxworkspace');
    fs.writeFileSync(config, JSON.stringify(configuration(sources)));
    const bundle = await compileNodeBundle(readSnapshot(config), 'game-wire-test', undefined, {
      noCache: true,
    });
    return ['wav', 'ogg'].map((audio) => {
      const file = bundle.artifacts.find(
        (a) => a.path === `assets/wire_${audio}/game-assets/manifest.json`,
      );
      assert.ok(file, `Compiler did not produce ${audio} manifest.json`);
      const json = new TextDecoder().decode(file.bytes);
      const manifest = readGameAssetManifest(JSON.parse(json));
      assert.deepEqual(
        new Set(manifest.assets.map((asset) => asset.id)),
        new Set(sources.map((s) => s.id)),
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
