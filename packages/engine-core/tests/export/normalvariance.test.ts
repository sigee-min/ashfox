import assert from 'node:assert/strict';
import { clampByte, linearChannelToSrgb, srgbChannelToLinear } from '@ashfox/internal-contracts';
import { bakeNormalVarianceMipChain as bake } from '../../src/exports/atlas';
import { buildTerrainMipChain } from '../../src/export/targets/gltf/world/terrainLayers';

const u8 = (...v: number[]) => Uint8Array.from(v);
const rep = (n: number, p: number[]) => Uint8Array.from({ length: n * 4 }, (_, i) => p[i & 3]!);
const px = (b: Uint8Array, q = 0) => [...b.subarray(q, q + 4)];
const s2l = (v: number) => srgbChannelToLinear(v / 255);
const l2s = (v: number) => clampByte(linearChannelToSrgb(v) * 255);
const nrm = (x: number, y: number, z: number) => {
  const k = 127 / (Math.hypot(x, y, z) || 1);
  return [clampByte(x * k + 128), clampByte(y * k + 128), clampByte(z * k + 128), 255];
};
const lv = (w: number, h: number, n: Uint8Array, o: Uint8Array, c?: Uint8Array) =>
  bake({ width: w, height: h, normal: n, orm: o, baseColor: c }).layers[0]!.levels;
const eq = (m: { normal: Uint8Array; orm: Uint8Array; baseColor?: Uint8Array }, ...e: number[][]) =>
  assert.deepEqual([px(m.normal), px(m.orm), ...(e[2] ? [px(m.baseColor!)] : [])], e);
const [f0, o0, c0] = [
  [128, 128, 255, 210],
  [20, 60, 180, 240],
  [80, 140, 200, 255],
];
const [w, h] = [5, 3];
const [n, o, c] = [0, 1, 2].map(() => new Uint8Array(w * h * 4));
for (let i = 0; i < w * h; i += 1) {
  n!.set(nrm(Math.sin(i * 1.7), Math.cos(i * 2.3), 0.7), i * 4);
  o!.set([(i * 37) % 256, 30 + ((i * 29) % 200), (i * 53) % 256, (i * 71) % 256], i * 4);
  c!.set([(i * 41) % 256, (i * 67) % 256, (i * 97) % 256, i % 5 ? 255 : 0], i * 4);
}
const ls = lv(w, h, n!, o!, c);
assert.deepEqual([ls[0]!.normal, ls[0]!.orm, ls[0]!.baseColor], [n, o, c]);
assert.deepEqual([ls.at(-1)!.width, ls.at(-1)!.height], [1, 1]);
for (const m of ls.slice(1)) {
  const s = 1 << m.level;
  for (let y = 0; y < m.height; y += 1) {
    for (let x = 0; x < m.width; x += 1) {
      const a = new Float64Array(14);
      for (let by = y * s; by < Math.min(h, (y + 1) * s); by += 1) {
        for (let bx = x * s; bx < Math.min(w, (x + 1) * s); bx += 1) {
          const p = (by * w + bx) * 4;
          const wt = c![p + 3]!;
          [a[8], a[9], a[10]] = [a[8]! + n![p + 3]!, a[9]! + wt, a[10]! + 1];
          if (!wt) continue;
          const [rx, ry, rz] = [n![p]! - 128, n![p + 1]! - 128, n![p + 2]! - 128];
          const k = wt / (Math.hypot(rx, ry, rz) || 1);
          [a[0], a[1], a[2], a[3]] = [a[0]! + rx * k, a[1]! + ry * k, a[2]! + rz * k, a[3]! + wt];
          [a[4], a[5]] = [a[4]! + wt * o![p]!, a[5]! + wt * (o![p + 1]! / 255) ** 4];
          [a[6], a[7]] = [a[6]! + wt * o![p + 2]!, a[7]! + wt * o![p + 3]!];
          for (let j = 0; j < 3; j += 1) a[11 + j]! += wt * s2l(c![p + j]!);
        }
      }
      const [q, ab, sw] = [(y * m.width + x) * 4, clampByte(a[8]! / a[10]!), a[3]!];
      if (!sw) continue;
      const [sl, ba] = [Math.hypot(a[0]!, a[1]!, a[2]!), a[5]! / sw];
      const rL = Math.min(1, sl / sw);
      const v = 2 * (1 - rL) * (1 - ba);
      const en = sl > 1e-12 * sw ? nrm(a[0]!, a[1]!, a[2]!) : [128, 128, 255];
      const eo = [a[4]! / sw, ((rL * ba + v) / (rL + v)) ** 0.25 * 255, a[6]! / sw, a[7]! / sw];
      assert.deepEqual(px(m.normal, q), [en[0], en[1], en[2], ab]);
      assert.deepEqual(px(m.orm, q), eo.map(clampByte));
      const ec = [l2s(a[11]! / sw), l2s(a[12]! / sw), l2s(a[13]! / sw), clampByte(a[9]! / a[10]!)];
      assert.deepEqual(px(m.baseColor!, q), ec);
    }
  }
}
assert.equal(bake({ width: 1, height: 1, normal: u8(...f0), orm: u8(...o0) }).peakScratchBytes, 0);
eq(lv(4, 4, rep(16, f0), rep(16, o0), rep(16, c0)).at(-1)!, f0, o0, c0);
eq(
  lv(2, 1, rep(2, f0), rep(2, o0), u8(0, 0, 0, 255, 255, 255, 255, 255))[1]!,
  f0,
  o0,
  [188, 188, 188, 255],
);
const cut = [u8(...f0, 255, 128, 128, 255), u8(...o0, 0, 255, 255, 0), u8(...c0, 0, 0, 0, 0)];
eq(lv(2, 1, cut[0]!, cut[1]!, cut[2]!)[1]!, [128, 128, 255, 233], o0, [80, 140, 200, 128]);
const opp = (x: number) => lv(2, 1, u8(255, 128, 128, 255, x, 128, 128, 255), rep(2, o0))[1]!;
for (const x of [1, 0]) eq(opp(x), [128, 128, 255, 255], [20, 255, 180, 240]);
const rs = [0, 10, 25, 45, 70, 90].map((d) => {
  const t = (d * Math.PI) / 180;
  const pn = u8(...nrm(Math.sin(t), 0, Math.cos(t)), ...nrm(-Math.sin(t), 0, Math.cos(t)));
  return lv(2, 1, pn, rep(2, o0))[1]!.orm[1]!;
});
assert.ok(rs.every((r, i) => !i || r > rs[i - 1]!));
const n4 = Uint8Array.from({ length: 64 }, (_, i) => [i % 8 < 4 ? 190 : 66, 128, 236, 255][i & 3]!);
assert.equal(lv(4, 4, n4, rep(16, o0))[1]!.orm[1], lv(4, 4, n4, rep(16, o0))[2]!.orm[1]);
const g = (p: number[]) =>
  Uint8Array.from({ length: 128 }, (_, i) => {
    const [x, y] = [(i >> 2) % 8, i >> 5];
    const gut = x % 4 === 0 || x % 4 === 3 || y === 0 || y === 3;
    return (gut ? [255, 0, 255, 0] : x >= 4 ? [90, 200, 255, 80] : p)[i & 3]!;
  });
const t = { width: 8, height: 4, tileWidth: 2, tileHeight: 2, gutterPx: 1 };
const tL = bake({ ...t, normal: g(f0), orm: g(o0), baseColor: g(c0) }).layers[0]!.levels.at(-1)!;
eq(tL, f0, o0, c0);
const bad = { normal: rep(4, f0), orm: rep(4, o0) };
assert.throws(() => bake({ ...bad, width: 0, height: 2 }), RangeError);
assert.throws(() => bake({ ...bad, width: 3, height: 2, tileWidth: 2, tileHeight: 2 }), RangeError);
assert.throws(() => bake({ ...bad, width: 2, height: 2, layerCount: 2 }), RangeError);

type Mode = Parameters<typeof buildTerrainMipChain>[3];
const ramp = (n: number) => Array.from({ length: n }, (_, i) => [i * 4, i * 8, i * 16, 255 - i]);

// Rule, mode, width, height, RGBA texels, then the bytes of every level below the first.
const rows: [string, Mode, number, number, number[], ...number[][]][] = [
  ['alpha weight', 'srgb', 2, 1, [255, 0, 0, 255, 0, 0, 255, 85], [225, 0, 137, 170]],
  // The alpha of this block rounds down when the second and third texel swap.
  [
    'tap order',
    'srgb',
    2,
    2,
    [132, 142, 134, 230, 148, 211, 131, 22, 112, 76, 12, 255, 197, 226, 180, 91],
    [138, 143, 115, 150],
  ],
  ['transparent colour', 'srgb', 2, 1, [255, 0, 0, 0, 0, 255, 0, 0], [188, 188, 0, 0]],
  ['half rounds up', 'linear', 2, 1, [0, 1, 2, 254, 1, 2, 2, 255], [1, 2, 2, 255]],
  ['unit length', 'normal', 2, 1, [255, 128, 128, 10, 128, 255, 128, 21], [218, 218, 128, 16]],
  ['opposing normals', 'normal', 2, 1, [255, 128, 0, 9, 0, 127, 255, 9], [128, 128, 255, 9]],
  [
    'level order',
    'linear',
    4,
    2,
    ramp(8).flat(),
    [10, 20, 40, 253, 18, 36, 72, 251],
    [14, 28, 56, 252],
  ],
  ['odd edge', 'linear', 3, 3, ramp(9).flat(), [8, 16, 32, 253]],
  ['one column', 'linear', 1, 3, ramp(3).flat(), [2, 4, 8, 255]],
  ['one row', 'linear', 3, 1, ramp(3).flat(), [2, 4, 8, 255]],
];
for (const [rule, mode, width, height, texels, ...below] of rows) {
  const source = Uint8Array.from(texels);
  const levels = buildTerrainMipChain(source, width, height, mode);
  assert.deepEqual(
    levels.map(({ data }) => [...data]),
    [texels, ...below],
    rule,
  );
  assert.deepEqual([...source], texels, `${rule}: input changed`);
  assert.notEqual(levels[0]!.data.buffer, source.buffer, `${rule}: input shared`);
}
assert.throws(() => buildTerrainMipChain(new Uint8Array(15), 2, 2, 'linear'), RangeError);
console.log('normalvariance ok');
