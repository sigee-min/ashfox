import assert from 'node:assert/strict';

import { compileProjectBundleResolved } from '../../src';
import { adaptProjectForExport } from '../../src/export/adapter';
import { validateExportTarget } from '../../src/export/pipeline/validate';
import { exportMinecraftBedrock } from '../../src/export/targets/bedrock/exporter';
import { buildGltf } from '../../src/export/targets/gltf/gltfDocument';
import { exportMinecraftJavaBlock } from '../../src/export/targets/javaBlock/pack';
import { readExportAdapterInput } from '../../src/project/exportInput';
import type { ProjectDocument } from '../../src/model';
import { gltfWorldFaces, minecraftWorldFaces } from '../support/bakeoracle';
import { registerTest } from '../support/pending';
import { exportProject } from './fixture';

const project = exportProject();

const jsonFile = (bundle: ReturnType<typeof exportMinecraftJavaBlock>, path: string): any => {
  const file = bundle.files.find((candidate) => candidate.path === path);
  assert.ok(file && file.kind === 'json', `missing ${path}`);
  return JSON.parse(file.text);
};

const javaBundle = (document: ProjectDocument, options: Record<string, unknown> = {}) =>
  exportMinecraftJavaBlock(
    document,
    {
      target: 'java_block',
      namespace: 'minecraft',
      modelPath: 'stone',
      ...options,
    } as Parameters<typeof adaptProjectForExport>[1],
    project.build,
  );

// #R5-4/#R5-10: default parent supplies display transforms; parent/guiLight/AO are authorable.
{
  const bundle = javaBundle(project.document);
  const model = jsonFile(bundle, 'assets/minecraft/models/block/stone.json');
  assert.equal(model.parent, 'minecraft:block/block');
  assert.equal('gui_light' in model, false);
  assert.equal('ambientocclusion' in model, false);
  const custom = jsonFile(
    javaBundle(project.document, {
      parent: 'minecraft:block/cube',
      guiLight: 'front',
      ambientOcclusion: false,
    }),
    'assets/minecraft/models/block/stone.json',
  );
  assert.equal(custom.parent, 'minecraft:block/cube');
  assert.equal(custom.gui_light, 'front');
  assert.equal(custom.ambientocclusion, false);
  assert.throws(
    () =>
      readExportAdapterInput({
        target: 'java_block',
        namespace: 'demo',
        modelPath: 'x',
        parent: 'block/block',
      }),
    /exportAdapter\.parent/u,
  );
  assert.throws(
    () =>
      readExportAdapterInput({
        target: 'bedrock',
        namespace: 'demo',
        modelPath: 'x',
        parent: 'a:b',
      }),
    /exportAdapter\.parent/u,
  );
  // Block items emit only the canonical 1.21.11 item definition (no legacy models/item duplicate).
  assert.equal(
    bundle.files.some((f) => f.path === 'assets/minecraft/models/item/stone.json'),
    false,
  );
  assert.deepEqual(jsonFile(bundle, 'assets/minecraft/items/stone.json'), {
    model: { type: 'minecraft:model', model: 'minecraft:block/stone' },
  });
  assert.ok(bundle.entrypoints.includes('assets/minecraft/items/stone.json'));
}

// #R5-9: fixed x/z +8, y +0 anchor keeps a 4px-tall model on the floor.
{
  const model = jsonFile(javaBundle(project.document), 'assets/minecraft/models/block/stone.json');
  assert.deepEqual(model.elements[0].from, [6, 0, 6]);
  assert.deepEqual(model.elements[0].to, [10, 4, 10]);
}

// #R5-11: generated textures live under an ashfox-owned folder, never block/<vanilla id>.
{
  const bundle = javaBundle(project.document);
  const model = jsonFile(bundle, 'assets/minecraft/models/block/stone.json');
  assert.equal(model.textures.base, 'minecraft:block/ashfox/stone');
  assert.ok(
    bundle.files.some((f) => f.path === 'assets/minecraft/textures/block/ashfox/stone.png'),
  );
  assert.equal(
    bundle.files.some((f) => f.path === 'assets/minecraft/textures/block/stone.png'),
    false,
  );
}

// #R5-14: the block id is the blockstate name; a block/ or item/ prefix is rejected.
for (const modelPath of ['block/rune_bricks', 'item/rune_bricks']) {
  assert.throws(
    () => readExportAdapterInput({ target: 'java_block', namespace: 'ashfox', modelPath }),
    /block id path without a block\/ or item\/ prefix/u,
  );
}
assert.equal(
  readExportAdapterInput({ target: 'bedrock', namespace: 'ashfox', modelPath: 'block/x' })
    .modelPath,
  'block/x',
);

// #R5-13/#R5-31: emissive lowers to Java light_emission; actor targets diagnose the drop.
{
  const emissive: ProjectDocument = {
    ...project.document,
    textures: Object.fromEntries(
      Object.entries(project.document.textures).map(([id, texture]) => [
        id,
        { ...texture, renderMode: 'emissive' as const },
      ]),
    ),
  };
  const bundle = javaBundle(emissive);
  const model = jsonFile(bundle, 'assets/minecraft/models/block/stone.json');
  assert.equal(model.elements[0].light_emission, 15);
  const plain = jsonFile(javaBundle(project.document), 'assets/minecraft/models/block/stone.json');
  assert.equal('light_emission' in plain.elements[0], false);
  const bedrock = exportMinecraftBedrock(
    emissive,
    { target: 'bedrock', namespace: 'ashfox', modelPath: 'wolf' },
    project.build,
  );
  assert.ok(
    bedrock.findings.some(
      (d) => d.code === 'format.render_mode_dropped' && d.severity === 'warning',
    ),
    'Bedrock must report the dropped emissive render mode.',
  );
}

// Per-face Minecraft UVs follow the same east/west and up/down assignment as box-UV (glTF oracle).
const testPerFaceUvParity = async (): Promise<void> => {
  const F = 'frame { x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); }';
  const uvProject = exportProject(
    `ashfox 1
model wolf {
  resource R : rig_contract { handedness = right; ${F} joint root { parent = none; role = root; ${F} channels = rotation; mirror = none; } }
  skeleton S : R { bind root { parent_origin = (0u, 10u, 0u); ${F} } }
  resource Skin : surface_contract { chart base { layout = box; coverage = opaque; } chart lid { layout = box; coverage = opaque; } material = opaque; }
  surface coat: Skin { material = opaque; texture tex { background = bg; background_alpha = 255; palette { bg = #202020; metal = (#505860, #78828c, #a0aab4); } chart base { layout = box; fill = metal; } chart lid { layout = box; fill = metal; } } }
  component Body {
    requires rig skeleton: R; requires surface skin: Skin;
    bind bone root to skeleton.root;
    geometry { bone root {
      cube base { at = (-2u, 10u, -1u); size = (4u, 3u, 2u); pivot = (-2u, 10u, -1u); rotate = (0deg, 22.5deg, 0deg); surface = skin.base; face north { enabled = false; } }
      cube lid { at = (-1u, 13u, -1u); size = (3u, 1u, 2u); surface = skin.lid; face south { enabled = false; } }
    } }
  }
  settings { density = 16; forward = north; profile = prop; }
  skeleton = S;
  use body : Body { skeleton = R; skin = coat; }
}`,
    'face-uv-parity',
  );
  const doc = uvProject.document;
  for (const id of ['root/base', 'root/lid']) {
    const node = Object.values(doc.scene.nodes).find((n) => n.id.endsWith(id));
    assert.ok(node?.kind === 'cube' && !node.boxUv, `${id} is per-face`);
  }
  const gltf = buildGltf(
    validateExportTarget(
      doc,
      { target: 'glb', modelPath: 'main' },
      { profileId: 'gltf.2', errorMessage: 'glTF fixture failed validation.' },
    ).validation.document,
  );
  const canonicalFaces = gltfWorldFaces(
    gltf.document as unknown as Parameters<typeof gltfWorldFaces>[0],
    gltf.binary,
    [doc.settings.textureResolution.width, doc.settings.textureResolution.height],
    1 / 16,
  );
  assert.equal(canonicalFaces.length, 10);
  for (const target of ['bedrock', 'geckolib5'] as const) {
    const files = (
      await compileProjectBundleResolved(
        uvProject,
        { target, namespace: 'demo', modelPath: 'main' },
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
};

registerTest(testPerFaceUvParity());
console.log(
  'java block: parent/display, item definitions, floor anchor, texture folder, block id, emissive, face UV parity ok',
);
