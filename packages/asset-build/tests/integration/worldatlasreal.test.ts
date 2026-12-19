'use strict';
import assert from 'node:assert/strict';
import path from 'node:path';
import { compileNodeBundle, readGameAssetManifest, readSnapshot } from '@ashfox/asset-build';
import { parseGlb } from '../../src/packs/game/glbCodec';
import { packSharedWorldPropAtlasInPlace } from '../../src/packs/game/worldAtlas';
import { finalizeGlbTarget, type PropRewriteTarget } from '../../src/packs/game/worldRewrite';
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
  const rawGlbs = bundle.artifacts.filter(
    (a) => a.path.endsWith('.glb') && !a.path.startsWith('assets/world_props_pack/'),
  );
  const props: PropRewriteTarget[] = [];
  rawGlbs.forEach((file, fileIndex) => {
    const parsed = parseGlb(file.bytes);
    if (!parsed || parsed.gltf.skins?.length || parsed.gltf.animations?.length) return;
    props.push({ fileIndex, path: file.path, gltf: parsed.gltf, binChunk: parsed.binChunk });
  });
  const { sharedTextures, stats } = packSharedWorldPropAtlasInPlace(
    props,
    rawGlbs.map((f) => f.path),
  );
  assert.ok(stats.propsPacked >= 2 && stats.texturesMerged >= 2);
  const packAtlas = packFiles.find((f) => f.path === 'shared/world_props_atlas.png')!;
  const directAtlas = sharedTextures.find((f) => f.path === 'shared/world_props_atlas.png')!;
  assert.deepEqual(Buffer.from(packAtlas.bytes), Buffer.from(directAtlas.bytes));
  const rewritten = rawGlbs.map((file, idx) => {
    const prop = props.find((p) => p.fileIndex === idx);
    return prop?.dirty ? { path: prop.path, bytes: finalizeGlbTarget(prop) } : file;
  });
  await validateAllGlbs([...rewritten, ...sharedTextures]);
  console.log(
    `world prop atlas ok: ${stats.propsPacked} real props merged ${stats.texturesMerged} textures into ${stats.atlasWidth}x${stats.atlasHeight} shared/world_props_atlas.png (materials ${stats.materialsBefore} -> ${stats.materialsAfter}, gltf-validator 0 errors/warnings)`,
  );
}).catch((err) => (console.error(err), (process.exitCode = 1)));
