import assert from 'node:assert/strict';
import { emitVfxGlb } from '../../src/export/targets/gltf/vfx/vfxGltf';
import { generateRuntimeSdk } from '../../src/sdk';
import { VFX_RUNTIME_BLEND } from '../../../../packages/library/sdk/spec/vfx';
import { compileVfxRecipe } from '../../src/vfx/compile';
import type {
  VfxBakedBurst,
  VfxBlendMode,
  VfxEmitterSpec,
  VfxParticleTrack,
} from '../../src/vfx/contract';
import { evalScalarLifeCurve } from '../../src/vfx/particleCurves';
import { vfxClipSpans, vfxParticleLifeAt, type VfxParticleClip } from '../../src/vfx/particleLife';
import { simulateVoxelBurst } from '../../src/vfx/particles';
import { stdVfxPalette } from '../support/vfxpalette';
import { compileShowcaseVfxRecipesCached } from '../support/showcasecache';
import { emitVfxRuntimeSpec } from '../../src/vfx/specEmit';
import { synthesizeVfxTexture } from '../../src/vfx/textures';

// #R2-16/#R2-28: texels are straight alpha for every blend mode; alpha is applied exactly once.
const texture = (blendMode: VfxBlendMode) =>
  synthesizeVfxTexture(
    { kind: 'radial_flare', width: 32, height: 32, blendMode, seed: 7 },
    stdVfxPalette('EmberSolar'),
  );
const straight = texture('blend');
const additive = texture('additive');
assert.deepEqual(Object.keys(VFX_RUNTIME_BLEND).sort(), ['additive', 'blend']);
let softTexel = -1;
for (let i = 0; i < straight.rgba.length; i += 4) {
  assert.equal(additive.rgba[i], straight.rgba[i], 'additive color must stay straight');
  const a = straight.rgba[i + 3]! / 255;
  const expected = Math.round(Math.pow(a, 0.72) * 255);
  // Both sides quantize coverage to 8 bits; ^0.72 amplifies that step near zero.
  const tolerance = straight.rgba[i + 3]! < 16 ? 8 : 2;
  assert.ok(
    Math.abs(additive.rgba[i + 3]! - expected) <= tolerance,
    'additive glow lives in alpha',
  );
  if (softTexel < 0 && straight.rgba[i + 3]! > 100 && straight.rgba[i + 3]! < 155) softTexel = i;
}
assert.ok(softTexel >= 0, 'fixture needs a ~50% alpha texel');
// Composite that texel over black with the shared runtime blend state (SrcAlpha, dst factor).
const composite = (rgba: Uint8Array, i: number, mode: VfxBlendMode): number => {
  const src = rgba[i]! / 255;
  const alpha = rgba[i + 3]! / 255;
  const dst = 0;
  const dstFactor = VFX_RUNTIME_BLEND[mode].unityDst === 'One' ? 1 : 1 - alpha;
  return src * alpha + dst * dstFactor;
};
const coverage = straight.rgba[softTexel + 3]! / 255;
const color = straight.rgba[softTexel]! / 255;
assert.ok(Math.abs(composite(straight.rgba, softTexel, 'blend') - color * coverage) < 1 / 255);
assert.ok(
  Math.abs(composite(additive.rgba, softTexel, 'additive') - color * coverage ** 0.72) < 2 / 255,
);
for (const blend of Object.values(VFX_RUNTIME_BLEND)) {
  assert.ok(blend.three === 'AdditiveBlending' || blend.three === 'NormalBlending');
}

// #R2-17: every SDK maps every blend mode from the one table, onto the glTF material names.
const three = generateRuntimeSdk('three')[0]!.content;
const godot = generateRuntimeSdk('godot')[0]!.content;
const unity = generateRuntimeSdk('unity')[0]!.content;
assert.ok(!three.includes('premultipliedAlpha = true'), 'three SDK must not re-multiply alpha');
// Three inlines the canonical spec table verbatim and resolves blending only through it.
const threeBlendTable = /export const VFX_RUNTIME_BLEND\b[\s\S]*?\n {2}\}\);/.exec(three)?.[0];
assert.ok(threeBlendTable, 'three SDK inlines the canonical VFX_RUNTIME_BLEND table');
assert.ok(three.includes('THREE_BLENDING_BY_NAME[blend.three]'), 'three resolves via the table');
assert.ok(!three.includes('ASHFOX_VFX_BLEND_MODES'), 'three keeps no second blend mapping');
for (const [mode, blend] of Object.entries(VFX_RUNTIME_BLEND)) {
  assert.match(
    threeBlendTable,
    new RegExp(`\\b${mode}: Object\\.freeze\\(\\{\\s*three: '${blend.three}',`),
    `three maps ${mode}`,
  );
  assert.ok(godot.includes(`"${mode}": BaseMaterial3D.${blend.godot}`), `godot maps ${mode}`);
  assert.ok(
    unity.includes(
      `case "${mode}": blend = (int)UnityEngine.Rendering.BlendMode.${blend.unityDst};`,
    ),
    `unity maps ${mode}`,
  );
}
assert.ok(godot.includes('_instantiate_vfx(vfx_id, scene_res)'), 'godot pool applies blend');
assert.ok(godot.includes('apply_vfx_materials(vfx_id, node)'));
assert.ok(unity.includes('EffectDraw.BindEffects(instance, spec)'));
assert.ok(unity.includes('TryResolveVfxDstBlend(layer.blendMode, out int dst)'));
assert.ok(unity.includes('mat.SetInt("_DstBlend", dst)'));
const SHOWCASE_VFX = compileShowcaseVfxRecipesCached();
const compiled = compileVfxRecipe(SHOWCASE_VFX.spore_bloom);
const spec = emitVfxRuntimeSpec(compiled);
const glb = emitVfxGlb(compiled);
const jsonLen = new DataView(glb.buffer, glb.byteOffset, 16).getUint32(12, true);
const gltf = JSON.parse(new TextDecoder().decode(glb.subarray(20, 20 + jsonLen))) as {
  materials: { name: string; extras?: { ashfoxBlendMode?: string } }[];
};
const layers = [
  ...spec.elements.map((el) => ({ name: `vfx_${el.id}`, blendMode: el.blendMode })),
  ...spec.bursts.map((b) => ({ name: `vfx_burst_${b.id}`, blendMode: b.blendMode })),
];
assert.ok(layers.length > 1);
for (const layer of layers) {
  const mats = gltf.materials.filter((m) => m.name === layer.name);
  assert.ok(mats.length > 0, `glTF material ${layer.name} must exist for SDK blend lookup`);
  for (const m of mats) assert.equal(m.extras?.ashfoxBlendMode, layer.blendMode);
}

// #R2-24 / #R2-27: size-over-life survives export at the authored life; births honour `at`.
const sampleLinear = (track: VfxParticleTrack['position'], t: number): number => {
  const { times, values } = track;
  for (let i = 0; i < times.length - 1; i += 1) {
    if (t <= times[i + 1]!) {
      assert.equal(track.interpolation, 'LINEAR');
      const u = (t - times[i]!) / Math.max(1e-9, times[i + 1]! - times[i]!);
      return values[i]![0] + (values[i + 1]![0] - values[i]![0]) * u;
    }
  }
  return values[values.length - 1]![0];
};
/** Every live instant shows the authored curve at (t - birth) / life (to 120 Hz sampling + RDP). */
const assertAuthoredLife = (burst: VfxBakedBurst, spec: VfxEmitterSpec, clip: VfxParticleClip) => {
  for (const tr of burst.tracks) {
    const life = tr.deathTime - tr.birthTime;
    assert.ok(life >= spec.lifeMin - 1e-9 && life <= spec.lifeMax + 1e-9, 'authored life kept');
    for (const [start, end] of vfxClipSpans(tr.birthTime, tr.deathTime, clip)) {
      for (let k = 1; k < 8; k += 1) {
        const t = start + ((end - start) * k) / 8;
        if (t - start < 0.005 || end - t < 0.005) continue;
        const u = vfxParticleLifeAt(tr, t, clip);
        assert.ok(u !== undefined, 'alive inside its clip span');
        const authored = Math.max(0.001, evalScalarLifeCurve(spec.sizeOverLife, u));
        assert.ok(
          Math.abs(sampleLinear(tr.scale, t) - authored) < 0.04,
          `${spec.id}#${tr.particleIndex} size at u=${u.toFixed(3)} follows the authored curve`,
        );
      }
    }
  }
};
const emitter: VfxEmitterSpec = {
  id: 'timing',
  startTime: 0.2,
  endTime: 2.2,
  seed: 11,
  count: 32,
  shape: 'point',
  particle: 'puff',
  speedMin: 0,
  speedMax: 0,
  lifeMin: 0.6,
  lifeMax: 0.6,
  gravity: 0,
  drag: 0,
  sizeOverLife: [
    { t: 0, value: 1 },
    { t: 1, value: 0 },
  ],
  colorOverLife: ['core'],
};
const onceClip: VfxParticleClip = { durationSeconds: 3, loop: 'once' };
const burst = simulateVoxelBurst(emitter, stdVfxPalette('EmberSolar'), onceClip);
assertAuthoredLife(burst, emitter, onceClip);
for (const tr of burst.tracks) {
  assert.equal(sampleLinear(tr.scale, Math.max(0, tr.birthTime - 0.01)), 0, 'hidden before birth');
  assert.equal(sampleLinear(tr.scale, Math.min(3, tr.deathTime + 0.01)), 0, 'hidden after death');
  assert.ok(tr.birthTime >= emitter.startTime && tr.birthTime <= emitter.endTime);
}
const births = burst.tracks.map((tr) => tr.birthTime).sort((a, b) => a - b);
const slice = (emitter.endTime - emitter.startTime) / emitter.count;
assert.ok(births[births.length - 1]! > emitter.endTime - slice, 'births reach the window end');
for (let i = 1; i < births.length; i += 1) {
  assert.ok(births[i]! - births[i - 1]! < 2 * slice + 1e-9, 'emission is continuous');
}

// A late-window life is cut by a `once` clip end, not squeezed: half a grow-then-shrink life
// stays half grown. Every showcase preset keeps its authored lives the same way.
const growShrink: VfxEmitterSpec = {
  ...emitter,
  id: 'smoke_like',
  startTime: 0,
  endTime: 2.4,
  count: 26,
  lifeMin: 0.9,
  lifeMax: 1.6,
  sizeOverLife: [
    { t: 0, value: 0.2 },
    { t: 0.5, value: 1.4 },
    { t: 1, value: 0 },
  ],
};
const cutClip: VfxParticleClip = { durationSeconds: 2.4, loop: 'once' };
const cutBurst = simulateVoxelBurst(growShrink, stdVfxPalette('EmberSolar'), cutClip);
assertAuthoredLife(cutBurst, growShrink, cutClip);
assert.ok(cutBurst.tracks.some((tr) => tr.deathTime > cutClip.durationSeconds));
const loopProbe = {
  ...SHOWCASE_VFX.prismatic_ripple,
  loop: 'loop' as const,
  emitters: SHOWCASE_VFX.prismatic_ripple.emitters.map((e) => ({
    ...e,
    startTime: 0.7,
    endTime: 1.19,
  })),
};
for (const [name, recipe] of Object.entries({ ...SHOWCASE_VFX, loopProbe })) {
  const compiledPreset = compileVfxRecipe(recipe);
  compiledPreset.particleBursts.forEach((b, i) => {
    assertAuthoredLife(b, recipe.emitters[i]!, compiledPreset);
  });
  if (recipe.loop !== 'loop') continue;
  // The seam is continuous: the same particles, at the same size, either side of it.
  const tracks = compiledPreset.particleBursts.flatMap((b) => b.tracks);
  const end = compiledPreset.durationSeconds;
  const alive = (t: number) =>
    tracks.filter((tr) => vfxParticleLifeAt(tr, t, compiledPreset) !== undefined).length;
  assert.ok(alive(end - 1e-4) > 0, `${name} has particles alive at the seam`);
  assert.equal(alive(1e-4), alive(end - 1e-4), `${name} loop seam keeps its live particles`);
  for (const tr of tracks.filter((t) => t.deathTime > end)) {
    assert.ok(Math.abs(sampleLinear(tr.scale, 0) - sampleLinear(tr.scale, end)) < 1e-9);
  }
}

// A looping life must end before its own next birth; the compiler refuses one that would not.
assert.throws(
  () =>
    compileVfxRecipe({
      ...loopProbe,
      emitters: [{ ...emitter, lifeMin: 1.3, lifeMax: 1.3, endTime: 1 }],
    }),
  /emitters\[0\]\.life must be a max life no longer than the looping clip/,
);
assert.throws(
  () => compileVfxRecipe({ ...SHOWCASE_VFX.spore_bloom, emitters: [emitter] }),
  /emitters\[0\]\.at must be an emission window/,
);
