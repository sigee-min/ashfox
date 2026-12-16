import assert from 'node:assert/strict';
import { emitVfxGlb } from '../../src/export/targets/gltf/vfx/vfxGltf';
import { parseVfxSource } from '../../src/project/vfx/source';
import { compileVfxRecipe } from '../../src/vfx/compile';
import { evalScalarLifeCurve } from '../../src/vfx/particleCurves';

// The evaluator owns easing: ease_in_out is smoothstep.
const smooth = evalScalarLifeCurve(
  [
    { t: 0, value: 0 },
    { t: 1, value: 1, easing: 'ease_in_out' },
  ],
  0.25,
);
assert.ok(Math.abs(smooth - 0.15625) < 1e-9, `ease_in_out(0.25) = ${smooth}`);

const source = (easing: string) => `ashfox 1
vfx ease_fx {
  duration = 1s; fps = 30; loop = once;
  palette { core = #fff7d6; mid = #ff8a24; edge = #b8250e; smoke = #3d2824; }
  element ring : slash_arc { time = 0s..1s; radius = 4u..8u; scale = 0.2 -> 1.6 ${easing}; alpha = 1 -> 0; }
}`;

interface GlbJson {
  readonly nodes: readonly { readonly name?: string }[];
  readonly accessors: readonly {
    readonly bufferView: number;
    readonly byteOffset?: number;
    readonly count: number;
  }[];
  readonly bufferViews: readonly { readonly byteOffset?: number }[];
  readonly animations: readonly {
    readonly channels: readonly {
      readonly sampler: number;
      readonly target: { readonly node: number; readonly path: string };
    }[];
    readonly samplers: readonly {
      readonly input: number;
      readonly output: number;
    }[];
  }[];
}

const readGlb = (glb: Uint8Array): { json: GlbJson; bin: DataView } => {
  const view = new DataView(glb.buffer, glb.byteOffset, glb.byteLength);
  const jsonLen = view.getUint32(12, true);
  const json = JSON.parse(Buffer.from(glb.subarray(20, 20 + jsonLen)).toString('utf8')) as GlbJson;
  const binStart = 20 + jsonLen + 8;
  return { json, bin: new DataView(glb.buffer, glb.byteOffset + binStart) };
};

const floats = (json: GlbJson, bin: DataView, idx: number, width: number): number[] => {
  const acc = json.accessors[idx]!;
  const start = (json.bufferViews[acc.bufferView]!.byteOffset ?? 0) + (acc.byteOffset ?? 0);
  return Array.from({ length: acc.count * width }, (_, i) => bin.getFloat32(start + i * 4, true));
};

/** Linear glTF sampling of the exported scale track, as any runtime plays it. */
const exportedScaleAt = (glb: Uint8Array, nodeName: string, time: number): number => {
  const { json, bin } = readGlb(glb);
  const node = json.nodes.findIndex((n) => n.name?.includes(nodeName));
  for (const anim of json.animations) {
    const ch = anim.channels.find((c) => c.target.node === node && c.target.path === 'scale');
    if (!ch) continue;
    const sampler = anim.samplers[ch.sampler]!;
    const times = floats(json, bin, sampler.input, 1);
    const values = floats(json, bin, sampler.output, 3);
    const i = times.findIndex((t) => t >= time);
    if (i <= 0) return values[Math.max(0, i) * 3]!;
    const f = (time - times[i - 1]!) / (times[i]! - times[i - 1]!);
    return values[(i - 1) * 3]! + (values[i * 3]! - values[(i - 1) * 3]!) * f;
  }
  throw new Error(`no scale track for ${nodeName}`);
};

for (const easing of ['ease_in_out', 'ease_out', 'snap']) {
  const compiled = compileVfxRecipe(parseVfxSource(source(easing), 'ease_fx.ashfox').recipe!);
  const el = compiled.elements[0]!;
  const glb = emitVfxGlb(compiled);
  for (const u of [0.25, 0.5, 0.8]) {
    const time = el.startTime + u * (el.endTime - el.startTime);
    const preview = evalScalarLifeCurve(el.scaleCurve, u);
    const exported = exportedScaleAt(glb, el.id, time);
    assert.ok(
      Math.abs(preview - exported) < 0.02,
      `${easing} scale at u=${u}: preview ${preview} vs export ${exported}`,
    );
  }
}

console.log('vfx easing preview/export parity ok');
