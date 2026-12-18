'use strict';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  compileNodeBundle,
  packSharedWorldPropAtlas,
  readGameAssetManifest,
  readSnapshot,
} from '@ashfox/asset-build';
import { testModelWorkspace } from '../../../../packages/engine-core/tests/support/propbundle';
import { validateAllGlbs } from './support/worldatlas';
import {
  exportSpec,
  gamePackSpec,
  withTempDir,
  workspaceConfig,
  writeWorkspace,
} from './support/workspace';

withTempDir('ashfox-worldatlas-', async (temp) => {
  const propNames = [
    'village_lantern',
    'modern_streetlight',
    'war_banner',
    'town_signpost',
    'parked_sedan',
    'village_well',
  ];
  const { packages, files } = testModelWorkspace(propNames, true);
  const cfg = writeWorkspace(
    path.join(temp, 'project'),
    workspaceConfig('world-atlas-real', packages, {
      exports: propNames.map((n) => exportSpec(n, 'models', n, 'glb')),
      packs: [
        gamePackSpec(
          'world_props_pack',
          propNames.map((n) => ({ id: `prop.${n}`, source: n, path: `models/${n}` })),
        ),
      ],
    }),
    Object.fromEntries(files.map((f) => [f.path, f.source])),
  );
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
  assert.ok((manifest.sharedTextures ?? []).some((t) => t.path === 'shared/world_props_atlas.png'));
  await validateAllGlbs(packFiles);
  const realPacked = packSharedWorldPropAtlas(
    bundle.artifacts.filter(
      (a) => a.path.endsWith('.glb') && !a.path.startsWith('assets/world_props_pack/'),
    ),
  );
  assert.ok(realPacked.stats.propsPacked >= 2 && realPacked.stats.texturesMerged >= 2);
  await validateAllGlbs([...realPacked.files, ...realPacked.sharedTextures]);
  console.log(
    `world prop atlas ok: ${realPacked.stats.propsPacked} real props merged ${realPacked.stats.texturesMerged} textures into ${realPacked.stats.atlasWidth}x${realPacked.stats.atlasHeight} shared/world_props_atlas.png (materials ${realPacked.stats.materialsBefore} -> ${realPacked.stats.materialsAfter}, gltf-validator 0 errors/warnings)`,
  );
}).catch((err) => (console.error(err), (process.exitCode = 1)));
