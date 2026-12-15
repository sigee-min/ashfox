import assert from 'node:assert/strict';
import { compileProjectBundleResolved, openAssetProject } from '../../src';
import { compileDirectoryWorkspace } from '../support/camera';
import { adaptProjectForExport } from '../../src/export/adapter';
import { validateExportTarget } from '../../src/export/pipeline/validate';

import { buildGltf } from '../../src/export/targets/gltf/gltfDocument';
import { gltfWorldFaces, minecraftWorldFaces } from '../support/bakeoracle';

// Per-face Minecraft UVs follow the same east/west and up/down assignment as the box-UV layout:
// geometry X mirrors canonical X, so canonical east is Minecraft west. A disabled face forces
// per-face UVs; the glTF faces are the oracle.
const wsConfig = JSON.stringify({
  format: 'ashfox-workspace',
  version: 1,
  name: 'face_uv',
  packages: [
    {
      name: 'demo',
      root: 'assets/models',
      manifest: {
        format: 'ashfox-package',
        version: 1,
        dependencies: [],
        entries: [{ name: 'main', path: 'main.ashfox' }],
        modules: [],
      },
    },
  ],
  include: ['assets/**/*.ashfox'],
  ignore: [],
  build: { directory: 'dist/build' },
  exports: [],
});
const F = 'frame { x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); }';
const source = `ashfox 1
model main {
  resource R : rig_contract {
    handedness = right;
    ${F}
    joint root { parent = none; role = root; ${F} channels = rotation; mirror = none; }
  }
  skeleton S : R { bind root { parent_origin = (0u, 10u, 0u); ${F} } }
  resource Skin : surface_contract { chart base { layout = box; coverage = opaque; } chart lid { layout = box; coverage = opaque; } material = opaque; }
  surface coat: Skin {
    material = opaque;
    texture tex { background = bg; background_alpha = 255; palette { bg = #202020; metal = (#505860, #78828c, #a0aab4); } chart base { layout = box; fill = metal; } chart lid { layout = box; fill = metal; } }
  }
  component Body {
    requires rig skeleton: R;
    requires surface skin: Skin;
    bind bone root to skeleton.root;
    geometry { bone root {
      cube base { at = (-2u, 10u, -1u); size = (4u, 3u, 2u); pivot = (-2u, 10u, -1u); rotate = (0deg, 22.5deg, 0deg); surface = skin.base; face north { enabled = false; } }
      cube lid { at = (-1u, 13u, -1u); size = (3u, 1u, 2u); surface = skin.lid; face south { enabled = false; } }
    } }
  }
  settings { density = 16; forward = north; profile = prop; }
  skeleton = S;
  use body : Body { skeleton = R; skin = coat; }
}`;

const compiled = compileDirectoryWorkspace(wsConfig, [
  { path: 'assets/models/main.ashfox', source },
]);
assert.equal(compiled.ok, true, compiled.ok ? '' : JSON.stringify(compiled.diagnostics));
if (!compiled.ok) throw new Error('fixture failed');
const prod = compiled.products[0]!;
if (prod.kind !== 'model') throw new Error('fixture must be a model');
const opened = openAssetProject({
  workspace: prod.workspace,
  entry: prod.entry,
  identity: { id: 'main', revision: 'r1', createdAt: '2026-01-01T00:00:00.000Z' },
});
if (!opened.ok) throw new Error('fixture failed to open');
const project = opened.project;
const doc = project.document;
for (const id of ['root/base', 'root/lid']) {
  const node = Object.values(doc.scene.nodes).find((n) => n.id.endsWith(id));
  assert.ok(node?.kind === 'cube' && !node.boxUv, `${id} is per-face`);
}

const glbTarget = { target: 'glb', modelPath: 'main' } as const;
const gltf = buildGltf(
  validateExportTarget(adaptProjectForExport(doc, glbTarget), {
    profileId: 'gltf.2',
    errorMessage: 'glTF fixture failed validation.',
  }).document,
);
const texture = [
  doc.settings.textureResolution.width,
  doc.settings.textureResolution.height,
] as const;
const canonicalFaces = gltfWorldFaces(
  gltf.document as unknown as Parameters<typeof gltfWorldFaces>[0],
  gltf.binary,
  texture,
  1 / 16,
);
assert.equal(canonicalFaces.length, 10);
const pending = (async () => {
  for (const target of ['bedrock', 'geckolib5'] as const) {
    const files = (
      await compileProjectBundleResolved(
        project,
        {
          target,
          namespace: 'demo',
          modelPath: 'main',
        },
        { resolveBlob: async () => null },
      )
    ).files;
    const geo = files.find((file) => file.path.endsWith('.geo.json'));
    assert.ok(geo && 'text' in geo && typeof geo.text === 'string');
    assert.deepEqual(
      minecraftWorldFaces(JSON.parse(geo.text)['minecraft:geometry'][0].bones),
      canonicalFaces,
      `${target} per-face UVs must keep every face's texel rect and orientation`,
    );
  }
})();
const bucket = (globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] })
  .__ashfoxEngineTestPromises;
if (Array.isArray(bucket)) bucket.push(pending);
