import assert from 'node:assert/strict';

import { adaptProjectForExport } from '../../src/export/adapter';
import { exportMinecraftJavaBlock } from '../../src/export/targets/javaBlock/exporter';
import { exportMinecraftBedrock } from '../../src/export/targets/bedrock/exporter';
import { readExportAdapterInput } from '../../src/project/exportInput';
import type { ProjectDocument } from '../../src/model';
import { exportProject } from './fixture';

const project = exportProject();

const jsonFile = (bundle: ReturnType<typeof exportMinecraftJavaBlock>, path: string): any => {
  const file = bundle.files.find((candidate) => candidate.path === path);
  assert.ok(file && file.kind === 'json', `missing ${path}`);
  return JSON.parse(file.text);
};

const javaBundle = (document: ProjectDocument, options: Record<string, unknown> = {}) =>
  exportMinecraftJavaBlock(
    adaptProjectForExport(document, {
      target: 'java_block',
      namespace: 'minecraft',
      modelPath: 'stone',
      ...options,
    } as Parameters<typeof adaptProjectForExport>[1]),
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
    adaptProjectForExport(emissive, { target: 'bedrock', namespace: 'ashfox', modelPath: 'wolf' }),
    project.build,
  );
  assert.ok(
    bedrock.findings.some(
      (d) => d.code === 'format.render_mode_dropped' && d.severity === 'warning',
    ),
    'Bedrock must report the dropped emissive render mode.',
  );
}

console.log(
  'java block: parent/display, item definitions, floor anchor, texture folder, block id, emissive ok',
);
