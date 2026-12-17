'use strict';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  compileNodeBundle,
  packSharedWorldPropAtlas,
  readGameAssetManifest,
  readSnapshot,
} from '@ashfox/asset-build';

import { testModelWorkspace } from '../../../../packages/engine-core/tests/support/propbundle';
const validator = require('gltf-validator');

const validateAll = async (files: readonly { path: string; bytes: Uint8Array }[]) => {
  const byPath = new Map(files.map((f) => [f.path, f.bytes]));
  for (const f of files.filter((x) => x.path.endsWith('.glb'))) {
    const base = path.posix.dirname(f.path);
    const res = await validator.validateBytes(f.bytes, {
      externalResourceFunction: async (uri: string) =>
        byPath.get(path.posix.normalize(path.posix.join(base, uri)))!,
    });
    assert.equal(
      res.issues.numErrors + res.issues.numWarnings,
      0,
      `${f.path}: ${JSON.stringify(res.issues)}`,
    );
  }
};

const main = async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-worldatlas-'));
  try {
    const project = path.join(temp, 'project');
    const cfg = path.join(project, '.ashfoxworkspace');
    const propNames = [
      'village_lantern',
      'modern_streetlight',
      'war_banner',
      'town_signpost',
      'parked_sedan',
      'village_well',
    ];
    const { packages, files } = testModelWorkspace(propNames, true);
    for (const file of files) {
      const target = path.join(project, file.path);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, file.source);
    }
    const ws = {
      format: 'ashfox-workspace',
      version: 1,
      name: 'world-atlas-real',
      packages,
      include: ['assets/**/*.ashfox'],
      ignore: [],
      build: { directory: 'dist/build' },
      exports: propNames.map((n) => ({
        name: n,
        entry: { packageName: 'models', entryName: n },
        format: 'glb',
        directory: `dist/${n}`,
      })),
      packs: [
        {
          name: 'world_props_pack',
          format: 'game_assets',
          directory: 'dist/game',
          archive: false,
          audio: 'wav',
          unitsPerMeter: 1,
          pixelsPerUnit: 16,
          spriteFilter: 'nearest',
          assets: propNames.map((n) => ({ id: `prop.${n}`, source: n, path: `models/${n}` })),
        },
      ],
    };
    fs.writeFileSync(cfg, JSON.stringify(ws));
    const bundle = await compileNodeBundle(readSnapshot(cfg), 'test-toolchain', undefined, {
      noCache: true,
    });
    const pfx = 'assets/world_props_pack/game-assets/';
    const packFiles = bundle.artifacts
      .filter((a) => a.path.startsWith(pfx))
      .map((a) => ({ path: a.path.slice(pfx.length), bytes: a.bytes }));
    const manifest = readGameAssetManifest(
      JSON.parse(
        Buffer.from(packFiles.find((f) => f.path === 'manifest.json')!.bytes).toString('utf8'),
      ),
    );
    assert.ok(
      (manifest.sharedTextures ?? []).some((t) => t.path === 'shared/world_props_atlas.png'),
    );
    await validateAll(packFiles);
    const realPacked = packSharedWorldPropAtlas(
      bundle.artifacts.filter(
        (a) => a.path.endsWith('.glb') && !a.path.startsWith('assets/world_props_pack/'),
      ),
    );
    assert.ok(realPacked.stats.propsPacked >= 2 && realPacked.stats.texturesMerged >= 2);
    await validateAll([...realPacked.files, ...realPacked.sharedTextures]);
    console.log(
      `world prop atlas ok: ${realPacked.stats.propsPacked} real props merged ${realPacked.stats.texturesMerged} textures into ${realPacked.stats.atlasWidth}x${realPacked.stats.atlasHeight} shared/world_props_atlas.png (materials ${realPacked.stats.materialsBefore} -> ${realPacked.stats.materialsAfter}, gltf-validator 0 errors/warnings)`,
    );
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
};

main().catch((err) => (console.error(err), (process.exitCode = 1)));
