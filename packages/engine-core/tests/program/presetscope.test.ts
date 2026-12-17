import assert from 'node:assert/strict';
import { resolveWorldAmbient } from '../../src/compiler/world/ambientDesign';
import { resolveWorldAmbience } from '../../src/compiler/world/ambienceDesign';
import { resolveWorldWaterModule } from '../../src/compiler/world/waterLook';
import { createRecordScope, type RecordModuleCache } from '../../src/project/stdlib/records';
import { standardPath } from '../../src/project/stdlib/defaults';
import { virtualLibraryLogicalPath } from '../../src/project/stdlib/resolve';
import { ambientSpec, ambienceSpec, waterSpec, INDEX_PATH } from '../support/defaults';
import { STD_LOOK_LIBRARY } from '../support/look';

const entry = 'scene.ashfox';
const sources = new Map(
  [...STD_LOOK_LIBRARY].map(([spec, text]) => [virtualLibraryLogicalPath(spec), text]),
);
const read = (path: string) => sources.get(path);
const audio = virtualLibraryLogicalPath(ambienceSpec);
const vfx = virtualLibraryLogicalPath(ambientSpec);
const water = virtualLibraryLogicalPath(waterSpec);
const fixtures = standardPath(read, 'fixtures');
const assets = [
  standardPath(read, 'habitats'),
  fixtures,
  ...['dressing', 'flora', 'natural', 'trees'].map((ns) => standardPath(read, ns)),
];
const paths = [audio, vfx, water, standardPath(read, 'themes'), ...assets];
const scope = createRecordScope(paths, read);
const json = (value: unknown) => JSON.stringify(value);
const standalone = () => {
  const reads = new Set<string>();
  const lookup = (path: string) => {
    reads.add(path);
    return read(path);
  };
  const effects = resolveWorldAmbient(entry, lookup);
  assert.deepEqual([...reads], [INDEX_PATH, vfx, ...assets]);
  // Compare compiled selectors by behavior across the authored site tags.
  const snapshot = ({ modulePath, ambient: { kits, ...ambient } }: typeof effects) => {
    const tags = scope.records
      .all('dressing_kit')
      .flatMap(({ value }) => Object.values(value.when?.tags ?? {}).flat());
    const sites = [[], ...[...new Set(tags)].map((tag) => [tag])];
    const selectors = [...kits].map(([id, { match, ...rule }]) => [
      id,
      { ...rule, matches: sites.map(match) },
    ]);
    return { modulePath, ambient, selectors };
  };
  assert.deepEqual(snapshot(effects), snapshot(resolveWorldAmbient(entry, read, scope)));
  const sound = resolveWorldAmbience(entry, read);
  assert.deepEqual(sound, resolveWorldAmbience(entry, read, scope));
  assert.deepEqual(sound, resolveWorldAmbience('pack.world', read, paths.values()));
  const optics = resolveWorldWaterModule(entry, read);
  for (const input of [scope, createRecordScope([audio], read)]) {
    const other = resolveWorldWaterModule(entry, read, input);
    assert.deepEqual(other.water.presets, optics.water.presets);
    assert.deepEqual(other.water.rules, optics.water.rules);
  }
  for (const value of [sound.ambience, effects.ambient, optics.water]) {
    assert.ok(Object.isFrozen(value));
    assert.ok(Object.isFrozen(value.presets));
  }
  for (const rules of [sound.ambience.propRules, effects.ambient.propRules]) {
    assert.ok(Object.isFrozen(rules));
    for (const list of Object.values(rules))
      assert.ok(Object.isFrozen(list) && list.every(Object.isFrozen));
  }
};
standalone();

const workspace = (gain: number) => {
  const cache: RecordModuleCache = new Map();
  const local = 'sounds.ashfox';
  const files = new Map([
    [fixtures, read(fixtures)!],
    [audio, read(audio)!.replace('gain = 0.65;', `gain = ${gain};`)],
    [
      local,
      `ashfox 1
 module sounds {
 import "std/sound/ambient/nature" as local;
 export design DawnChorus : ambience_preset { layers = [{sound = local.river_current; gain = ${gain}; radius = (1,10); stages = [day];}]; }
 export design Chorus : ambience_rule {when = {biome = {none = [uninhabited];};};preset = DawnChorus;}
 export design Beds : ambience_rules {rules = [Chorus];}
 }`,
    ],
  ]);
  const lookup = (path: string) => files.get(path) ?? read(path);
  const owner = { file: entry, imports: [{ alias: 'sounds', path: './sounds.ashfox' }] };
  const cold = createRecordScope(files.keys(), lookup, undefined, cache, owner);
  return () => {
    const warm = createRecordScope(
      [local, audio, fixtures, local],
      () => assert.fail('warm scope reparsed'),
      undefined,
      cache,
      owner,
    );
    for (const path of files.keys()) assert.equal(warm.module(path), cold.module(path));
    const { ambience } = resolveWorldAmbience(entry, lookup, warm, 'sounds.Beds');
    const layer = ambience.presets.dawn_chorus!.layers[0]!;
    assert.equal(layer.moduleSpecifier, 'std/sound/ambient/nature');
    assert.equal(layer.gain, gain);
    assert.equal(ambience.presets.river_flow!.layers[0]!.gain, gain);
    assert.equal(ambience.selections.at(-1)?.file, local);
    const pack = resolveWorldAmbience('pack.world', lookup, files.keys()).ambience;
    assert.equal(json(pack.presets), json(ambience.presets));
    assert.ok(pack.selections.every((s) => s.file !== local));
    assert.equal(json(pack), json(resolveWorldAmbience(entry, lookup, cold).ambience));
    return json(ambience);
  };
};
const a = workspace(0.25),
  b = workspace(0.75);
const first = a(),
  second = b();
assert.notEqual(first, second);
assert.equal(a(), first);
assert.equal(b(), second);

for (const [path, resolve] of [
  [audio, resolveWorldAmbience],
  [vfx, resolveWorldAmbient],
  [water, resolveWorldWaterModule],
] as const) {
  assert.throws(
    () => resolve(entry, (p) => (p === path ? undefined : read(p))),
    /workspace .* module/,
  );
}
const replace = (path: string, before: string, after: string) => (p: string) =>
  p === path ? read(p)!.replace(before, after) : read(p);
for (const [path, resolve, offset, area] of [
  [audio, resolveWorldAmbience, '0,0.6,0', 'plaza_crowd'],
  [vfx, resolveWorldAmbient, '0,0.65,0', 'sun_dust'],
] as const) {
  assert.throws(() => resolve(entry, replace(path, offset, '1,bad,3')), /finite vec3 offset/);
  assert.throws(
    () => resolve(entry, replace(path, 'village_hearth: string', 'absent_prop: string')),
    /fixture asset/,
  );
  assert.throws(
    () => resolve(entry, replace(path, area + ':day,dusk', area + ':all')),
    /stage token/,
  );
}
assert.throws(
  () => resolveWorldAmbient(entry, replace(vfx, 'sun_dust:day,dusk', 'sun_dust:dawn')),
  /stage token/,
);
assert.throws(
  () => resolveWorldAmbience(entry, replace(audio, '0,0.6,0', '0,,0')),
  /finite vec3 offset/,
);
assert.equal(
  resolveWorldAmbience(entry, replace(audio, 'plaza_crowd:day,dusk', 'plaza_crowd:dawn')).ambience
    .areaKindRules.plaza![0]!.stageMask,
  1,
);
