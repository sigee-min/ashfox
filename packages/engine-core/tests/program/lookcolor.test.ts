import { lookSpec, INDEX_SOURCE, INDEX_PATH } from '../support/defaults';
import assert from 'node:assert/strict';
import { readResolvedLook } from '../../../../packages/library/sdk/spec/lookWire';
import { readWorldManifest } from '../../../../packages/library/sdk/spec/worldManifest';
import { resolveWorldAtmoStage } from '../../../../packages/library/sdk/three/core/worldAtmoMath';
import { resolveLook } from '../../src/compiler/look/resolve';
import { deriveTimeStages } from '../../src/compiler/world/atmoLook';
import { buildWorldManifestJson } from '../../src/export/targets/gltf/world/worldChunk';
import { virtualLibraryLogicalPath } from '../../src/project/stdlib/resolve';
import { parseWorldSource, WorldInputError } from '../../src/project/world';
import { STD_LOOK_LIBRARY, compileWithStdLook } from '../support/look';

const file = 'probe.ashfox';
const moduleFile = virtualLibraryLogicalPath(lookSpec);
const preset = STD_LOOK_LIBRARY.get(lookSpec)!;
const world = (override: string) => `ashfox 1
world probe {
  look { preset = sunlit_voxel; ${override} }
  terrain { size = 64u; chunk_size = 64u; seed = 5; hydrology { rivers = 0; lakes = false; } }
  region core { landform = continent; at = (0, 0); radius = 24; elevation = 12; climate = temperate; }
}`;
const design = (value: string) =>
  preset.replace('fog_color: color = #cfe4f7;', `fog_color: color = ${value};`);
const inline = (value: string) => world(`fog_color = ${value};`);
const resolve = (source: string, module: string) =>
  resolveLook(parseWorldSource(source, file).look, file, (lookup) =>
    lookup === INDEX_PATH ? INDEX_SOURCE : module,
  ).look;

for (const value of ['#ff0000', '#FF0000ff', '"#Ff0000"', '"#ff0000Ff"']) {
  for (const look of [resolve(world(''), design(value)), resolve(inline(value), preset)]) {
    const decoded = readResolvedLook(JSON.parse(JSON.stringify(look)));
    assert.equal(decoded.fog.color, '#ff0000');
    const stage = resolveWorldAtmoStage({
      defaultStage: decoded.anchorStage,
      timeStages: deriveTimeStages(decoded),
    });
    assert.equal(stage.horizonColor, '#cfe4f7');
    assert.equal(stage.fogColor, '#f0494f');
  }
}
const zenith = (value: string) => preset.replace('#3f78c8', value);
assert.deepEqual(resolve(world(''), zenith('"#01aB23FF"')).sky.zenithRgb, [1, 171, 35]);

const reject = (source: string, module: string, value: string, owner: string) => {
  assert.throws(
    () => resolve(source, module),
    (error: unknown) => {
      assert.ok(error instanceof WorldInputError);
      assert.equal(error.detail.file, owner);
      assert.match(error.detail.expected, /opaque/);
      const span = error.detail.span!;
      assert.equal(
        (owner === file ? source : module).slice(span.start.offset, span.end.offset),
        value,
      );
      return true;
    },
  );
};
for (const value of ['#123456fe', '"#12345600"', '"#12345g"']) {
  reject(inline(value), preset, value, file);
  reject(inline('#ffffff'), design(value), value, moduleFile);
  reject(world(''), zenith(value), value, moduleFile);
}

const product = compileWithStdLook(parseWorldSource(inline('#FF0000FF'), file));
const manifest = readWorldManifest(JSON.parse(buildWorldManifestJson(product, [], false, [])));
assert.equal(manifest.atmosphere?.fogColor, '#ff0000');
for (const color of ['#ff0000ff', 'ff0000', '#abc', '#zz0000', '']) {
  const { look } = product;
  assert.throws(() => readResolvedLook({ ...look, fog: { ...look.fog, color } }), /look.fog.color/);
  assert.throws(
    () =>
      readWorldManifest({
        ...manifest,
        atmosphere: { ...manifest.atmosphere, fogColor: color },
      }),
    /atmosphere.fogColor/,
  );
  for (const key of ['skyColor', 'horizonColor', 'fogColor']) {
    const worldState = { timeStages: [{ stage: 'noon', [key]: color }] };
    assert.throws(() => readWorldManifest({ ...manifest, worldState }), /timeStages/);
    assert.throws(() => resolveWorldAtmoStage(worldState), /#RRGGBB/);
  }
}
