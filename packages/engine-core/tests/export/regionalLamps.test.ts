import assert from 'node:assert/strict';
import { compileStructureUnits, parseStructureSource } from '../../src';
import * as gltf from '../../src/export/targets/gltf/structure/structureGltf';
import { decodePrimitive, glbDecoderReady, parseGlb, readAccessorBytes } from '../support/glb';
import { testStructureCatalog } from '../support/look';
import { registerTest } from '../support/pending';

const compile = (body: string) => {
  const parsed = parseStructureSource(`ashfox 1\nstructure s { ${body} }`, 's.ashfox');
  const units = new Map([['s.ashfox', parsed]]);
  return compileStructureUnits(testStructureCatalog, 's.ashfox', units, {}, (_o, s) => s);
};
/** A sealed room with one lamp under a ceiling of stairs; glass and a door stand by outside. */
const SEALED = `size = (11b, 6b, 11b);
  palette { w = stone_bricks; l = glowstone; g = glass; s = oak_stairs(facing = south, half = bottom);
    o = oak_door(facing = north, half = lower, hinge = left, open = true);
    u = oak_door(facing = north, half = upper, hinge = left, open = true); }
  box { from = (0b, 0b, 0b); to = (10b, 0b, 10b); block = w; }
  walls { from = (1b, 1b, 1b); to = (9b, 3b, 9b); block = w; }
  box { from = (1b, 4b, 1b); to = (9b, 4b, 9b); block = s; }
  set { at = (5b, 2b, 5b); block = l; } set { at = (0b, 1b, 0b); block = g; }
  set { at = (10b, 1b, 0b); block = o; } set { at = (10b, 2b, 0b); block = u; }`;
const OCCLUDERS: readonly (readonly [string, boolean, string])[] = [
  ['a sealed room', false, ''],
  ['a window', true, 'set { at = (5b, 2b, 1b); block = g; }'],
  ['a door', true, 'set { at = (5b, 1b, 1b); block = o; } set { at = (5b, 2b, 1b); block = u; }'],
];
/** Glass rooms in a row, each lighting the others, and a lamp in the open. */
const rooms = (lit: readonly boolean[]): string => {
  const each = (made: (x: number, i: number) => string) =>
    lit.map((_, i) => made(6 * i + 1, i)).join(' ');
  return `size = (${6 * lit.length + 3}b, 5b, 7b); palette { w = stone_bricks; l = glowstone; g = glass; v = oak_leaves; }
    floor f { at = 0b; height = 4b; ${each(
      (x, i) =>
        `room r${i} { from = (${x}b, 1b); size = (5b, 5b); floor = w; wall = g; ceiling = w; }`,
    )} } ${each((x, i) => `set { at = (${x + 2}b, 1b, 3b); block = ${lit[i] ? 'l' : 'w'}; }`)}
    set { at = (${6 * lit.length + 2}b, 0b, 3b); block = l; } box { from = (8b, 0b, 0b); to = (11b, 3b, 0b); block = v; }`;
};
/** Outdoor light and the light of each room the file names, at every vertex of every mesh. */
const verticesOf = (glb: Uint8Array) => {
  const { doc, bin } = parseGlb(glb);
  const groups = doc.nodes.flatMap((node) => Object(node.extras).ashfoxLamps ?? []);
  return doc.nodes.flatMap((node) =>
    (node.mesh === undefined ? [] : doc.meshes[node.mesh]!.primitives).flatMap((primitive, at) => {
      const { positions, normals } = decodePrimitive(doc, bin, node, at);
      const [light, ...lamps] = ['_LIGHT_ST', '_LAMP_0', '_LAMP_1'].flatMap((name) => {
        const accessor = primitive.attributes[name];
        return accessor === undefined ? [] : [readAccessorBytes(doc, bin, accessor)];
      });
      return Array.from({ length: positions.length / 3 }, (_, i) => {
        const [p, n] = [positions, normals].map((all) => [...all.subarray(i * 3, i * 3 + 3)]);
        const on: Record<string, number> = {};
        for (const pairs of lamps) {
          for (const half of [i * 4, i * 4 + 2]) {
            if (pairs[half + 1]) on[groups[pairs[half]!]!] = pairs[half + 1]!;
          }
        }
        const key = [...p!, ...n!].map((v) => Math.round(v * 100)).join();
        return { key, p: p!, n: n!, out: light![i * 4 + 1]!, on };
      });
    }),
  );
};
const exterior = (body: string) =>
  verticesOf(gltf.buildStructureGlbParts(compile(body), { includeLods: false }).exterior);
const bake = (...lit: boolean[]) => new Map(exterior(rooms(lit)).map((v) => [v.key, v]));
const run = async (): Promise<void> => {
  for (const [name, escapes, extra] of OCCLUDERS) {
    const vertices = exterior(SEALED + extra);
    // Past the walls: on their outer face, or above the ceiling.
    const lit = vertices.filter(
      ({ p: [x, y, z], n: [nx, ny, nz], out }) =>
        out > 0 && (x! * nx! > 4.4 || z! * nz! > 4.4 || (ny! > 0.5 && y! > 4.2)),
    );
    assert.equal(lit.length > 0, escapes, `${name}: ${lit.length} lit outside`);
    assert.ok(Math.max(...vertices.map(({ out }) => out)) > 0, name);
  }
  const [all, one, none] = [bake(true, true), bake(true, false), bake(false, false)];
  for (const [key, { out, on }] of all) {
    const [other, dark] = [one.get(key), none.get(key)];
    if (dark) assert.deepEqual([dark.out, dark.on], [out, {}], `all off at ${key}`);
    if (other) assert.deepEqual([other.out, other.on.r0], [out, on.r0], `r1 off at ${key}`);
  }
  const both = [...all.values()].filter(({ on }) => on.r0! > 0 && on.r1! > 0);
  assert.ok(both.length > 0, 'no overlap');
  const four = compile(rooms([true, true, true, true]));
  const pairs = (glb: Uint8Array) => verticesOf(glb).map(({ p, n, ...v }) => JSON.stringify(v));
  const packed = await gltf.exportStructureGlbParts(four);
  const plain = gltf.buildStructureGlbParts(four);
  assert.deepEqual(pairs(packed.exterior).sort(), pairs(plain.exterior).sort());
  const levels = parseGlb(plain.exterior).doc.meshes.flatMap((mesh) => mesh.primitives);
  assert.ok(
    levels.every((p) => '_LAMP_1' in p.attributes),
    'level',
  );
  const five = compile(rooms([true, true, true, true, true]));
  assert.throws(() => gltf.buildStructureGlbParts(five), /structure "s" at .*: 5 lamp groups/);
};

registerTest(glbDecoderReady.then(run));
