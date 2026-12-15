import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { readDirectoryWorkspace, isDirectorySource } from '../../src';
import { SpriteInputError } from '../../src/project/sprite/contract';

const file = path.resolve(__dirname, '../../../../docs/showcase/.ashfoxworkspace');
const original = JSON.parse(fs.readFileSync(file, 'utf8'));
original.exports.push({
  name: 'clockwork_tram_java_block',
  entry: { packageName: 'models', entryName: 'clockwork_tram' },
  format: 'java_block',
  namespace: 'ashfox',
  modelPath: 'clockwork_tram',
  directory: 'dist/java_blocks/clockwork_tram',
});
original.packs.push({
  name: 'showcase_pack',
  format: 'minecraft_java',
  directory: 'dist/pack',
  minecraftVersion: '26.2',
  metadata: {
    format: 'range',
    minFormat: [88, 0],
    maxFormat: [88, 0],
    description: 'Ashfox showcase items, blocks and positional sounds',
  },
  itemDefinitions: 'modern',
  archive: true,
  icon: 'wayfinder_dial',
  models: ['clockwork_tram_java_block'],
  items: [
    { source: 'wayfinder_dial', id: 'ashfox:wayfinder_dial', parent: 'handheld' },
    { source: 'seed_pouch', id: 'ashfox:seed_pouch', parent: 'generated' },
  ],
  sounds: [
    {
      source: 'ferry_bell',
      id: 'ashfox:harbor.ferry_bell',
      replace: true,
      subtitle: null,
      volume: 1,
      pitch: 1,
      stream: false,
      channels: 'mono',
      variants: 'all',
    },
  ],
});
const accepted = readDirectoryWorkspace(JSON.stringify(original));
const javaPack = accepted.packs?.find((p) => p.format === 'minecraft_java');
const javaPackIndex = original.packs.findIndex(
  (p: { format: string }) => p.format === 'minecraft_java',
);
assert.ok(javaPack?.format === 'minecraft_java');
if (javaPack?.format !== 'minecraft_java') throw new Error('Expected Java pack');
assert.equal(javaPack.metadata.format, 'range');
assert.equal(isDirectorySource(accepted, 'dist/pack/accidental.ashfox'), false);
assert.ok(Object.isFrozen(javaPack.sounds));
for (const [field, value] of Object.entries({
  name: 'wayfinder_dial',
  directory: 'dist/sprites/wayfinder_dial',
  format: 'bedrock',
  unknown: true,
  models: ['wayfinder_dial'],
  icon: 'leaf_steps',
  itemDefinitions: 'legacy',
  archive: 'yes',
  minecraftVersion: '',
})) {
  const config = structuredClone(original);
  config.packs[javaPackIndex][field] = value;
  assert.throws(() => readDirectoryWorkspace(JSON.stringify(config)), Error, field);
}
for (const metadata of [
  { format: 'range', description: 'test', minFormat: [89, 0], maxFormat: [88, 0] },
  { format: 'range', description: 'test', minFormat: [-1, 0], maxFormat: [88, 0] },
  { format: 'legacy', description: 'test', packFormat: 34 },
]) {
  const config = structuredClone(original);
  config.packs[javaPackIndex].metadata = metadata;
  assert.throws(() => readDirectoryWorkspace(JSON.stringify(config)));
}
for (const [field, value] of Object.entries({
  source: 'moss_brick',
  id: 'demo:../escape',
  volume: 2,
  pitch: 0,
  variants: [],
  replace: 'true',
  extra: false,
})) {
  const config = structuredClone(original);
  config.packs[javaPackIndex].sounds[0][field] = value;
  assert.throws(() => readDirectoryWorkspace(JSON.stringify(config)), Error, field);
}
const duplicate = structuredClone(original);
duplicate.packs[javaPackIndex].items.push(duplicate.packs[javaPackIndex].items[0]);
assert.throws(() => readDirectoryWorkspace(JSON.stringify(duplicate)));
console.log(
  'pack declarations: closed fields, references, formats, safe resources, output ownership and configurable profiles ok',
);
const game = structuredClone(original);
const gamePackIndex = game.packs.findIndex((p: { format: string }) => p.format === 'game_assets');
assert.equal(
  readDirectoryWorkspace(JSON.stringify(game)).packs?.[gamePackIndex]?.format,
  'game_assets',
);
const rejectsPackField = (config: unknown, pointer: string): void => {
  assert.throws(
    () => readDirectoryWorkspace(JSON.stringify(config)),
    (error: unknown) =>
      error instanceof SpriteInputError &&
      error.detail.code === 'workspace.config' &&
      error.detail.pointer === pointer,
  );
};
// A one-element array stringifies to its only entry, including through nested arrays.
for (const [field, choices] of Object.entries({
  audio: ['wav', 'ogg'],
  spriteFilter: ['nearest', 'linear'],
})) {
  for (const choice of choices) {
    const config = structuredClone(game);
    config.packs[gamePackIndex][field] = choice;
    assert.doesNotThrow(() => readDirectoryWorkspace(JSON.stringify(config)));
    config.packs[gamePackIndex][field] = [choice];
    rejectsPackField(config, `/packs/${gamePackIndex}/${field}`);
  }
}
for (const parent of ['generated', 'handheld']) {
  const config = structuredClone(game);
  config.packs[javaPackIndex].items[0].parent = [[parent]];
  rejectsPackField(config, `/packs/${javaPackIndex}/items/0/parent`);
}
for (const [field, value] of Object.entries({
  unitsPerMeter: 0,
  pixelsPerUnit: -1,
  spriteFilter: 'guess',
  audio: 'mp3',
  assets: [],
  minecraftVersion: 'extra',
})) {
  const changed = structuredClone(game);
  changed.packs[gamePackIndex][field] = value;
  assert.throws(() => readDirectoryWorkspace(JSON.stringify(changed)), Error, field);
}
for (const [field, value] of Object.entries({
  source: 'missing',
  path: '../escape',
  id: 'Bad ID',
  extra: true,
})) {
  const changed = structuredClone(game);
  changed.packs[gamePackIndex].assets[0][field] = value;
  assert.throws(() => readDirectoryWorkspace(JSON.stringify(changed)), Error, field);
}
const invalidEncoding = structuredClone(game);
invalidEncoding.exports[0].encoding = 'optimized';
assert.throws(() => readDirectoryWorkspace(JSON.stringify(invalidEncoding)));
