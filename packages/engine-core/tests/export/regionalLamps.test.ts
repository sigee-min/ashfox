import assert from 'node:assert/strict';
import { buildStructureGlbBytes, compileStructureUnits, parseStructureSource } from '../../src';
import { closedHalves } from '../../src/compiler/structure/mesh/occluder';
import { resolveGridState } from '../../src/compiler/structure/tiles';
import { LIGHT_SOLID } from '../../src/lighting/voxelLight';
import { decodePrimitive, parseGlb, readAccessorBytes } from '../support/glb';
import { testStructureCatalog } from '../support/look';
import { registerTest } from '../support/pending';

/** A ring of roof stairs, `inset` blocks in from the walls, each rising toward the middle. */
const ring = (inset: number): string => {
  const [a, b, y] = [1 + inset, 9 - inset, 4 + inset];
  return [
    ['south', a, a, b, a],
    ['north', a, b, b, b],
    ['east', a, a + 1, a, b - 1],
    ['west', b, a + 1, b, b - 1],
  ]
    .map(
      ([side, x0, z0, x1, z1]) =>
        `box { from = (${x0}b, ${y}b, ${z0}b); to = (${x1}b, ${y}b, ${z1}b); block = ${side}; }`,
    )
    .join('\n');
};
const stair = (side: string) => `${side} = oak_stairs(facing = ${side}, half = bottom);`;
const PALETTE = {
  wall: 'stone_bricks',
  lamp: 'glowstone',
  glass: 'glass',
  open: 'oak_door(facing = north, half = lower, hinge = left, open = true)',
  top: 'oak_door(facing = north, half = upper, hinge = left, open = true)',
};
/** A sealed room with one lamp under a stair roof; `extra` changes it. */
const room = (extra: string) => {
  const body = `
  box { from = (0b, 0b, 0b); to = (10b, 0b, 10b); block = wall; }
  box { from = (1b, 1b, 1b); to = (9b, 3b, 1b); block = wall; }
  box { from = (1b, 1b, 9b); to = (9b, 3b, 9b); block = wall; }
  box { from = (1b, 1b, 2b); to = (1b, 3b, 8b); block = wall; }
  box { from = (9b, 1b, 2b); to = (9b, 3b, 8b); block = wall; }
  ${[0, 1, 2, 3].map(ring).join('\n')}
  set { at = (5b, 8b, 5b); block = wall; }
  set { at = (5b, 2b, 5b); block = lamp; }
  ${extra}`;
  const used = Object.entries(PALETTE)
    .filter(([key]) => body.includes(`block = ${key};`))
    .map(([key, block]) => `${key} = ${block};`);
  const stairs = ['south', 'north', 'east', 'west'].map(stair);
  return `ashfox 1\nstructure lamp_room { size = (11b, 9b, 11b);
  palette { ${[...used, ...stairs].join(' ')} } ${body} }`;
};

const build = (source: string): Uint8Array => {
  const units = new Map([['room.ashfox', parseStructureSource(source, 'room.ashfox')]]);
  const made = compileStructureUnits(testStructureCatalog, 'room.ashfox', units, {}, (_o, s) => s);
  return buildStructureGlbBytes(made, { includeLods: false });
};

interface Vertex {
  readonly at: readonly number[];
  readonly normal: readonly number[];
  readonly block: number;
}

const verticesOf = (glb: Uint8Array): Vertex[] => {
  const { doc, bin } = parseGlb(glb);
  return doc.nodes.flatMap((node) =>
    (node.mesh === undefined ? [] : doc.meshes[node.mesh]!.primitives).flatMap((primitive, at) => {
      const { positions, normals } = decodePrimitive(doc, bin, node, at);
      const light = readAccessorBytes(doc, bin, primitive.attributes._LIGHT_ST!);
      return Array.from({ length: positions.length / 3 }, (_, i) => ({
        at: [...positions.subarray(i * 3, i * 3 + 3)],
        normal: [...normals.subarray(i * 3, i * 3 + 3)],
        block: light[i * 4 + 1]!,
      }));
    }),
  );
};

/** Past the walls, on their outer face or on top of the roof. */
const outside = ({ at: [x, y, z], normal: [nx, ny, nz] }: Vertex): boolean =>
  [x!, z!].some((v, i) => Math.abs(v) > 4.6 || (Math.abs(v) > 4.4 && v * [nx!, nz!][i]! > 0.5)) ||
  (ny! > 0.5 && y! > 4.2);

const OCCLUDERS: readonly (readonly [string, boolean, string])[] = [
  ['a sealed room', false, ''],
  ['a window', true, 'set { at = (5b, 2b, 1b); block = glass; }'],
  [
    'an open door',
    true,
    'set { at = (5b, 1b, 1b); block = open; } set { at = (5b, 2b, 1b); block = top; }',
  ],
];

const run = async (): Promise<void> => {
  // Half a cell at a time: an opaque slab fills its half, a cut-out one holds it and stops nothing.
  const block = { block: 'oak_slab', properties: { type: 'bottom' } };
  const slab = resolveGridState(testStructureCatalog.blocks, block);
  const cut = { ...slab, descriptor: { ...slab.descriptor, layer: 'cutout' as const } };
  const halves = (closed: number) => [
    { holds: true, closed },
    { holds: false, closed: 0 },
  ];
  assert.deepEqual(closedHalves(slab), halves(LIGHT_SOLID), 'an opaque slab');
  assert.deepEqual(closedHalves(cut), halves(0), 'a cut-out slab');
  for (const [name, escapes, extra] of OCCLUDERS) {
    const vertices = verticesOf(build(room(extra)));
    assert.ok(
      vertices.some((v) => !outside(v) && v.block > 0),
      `${name} is dark inside`,
    );
    const lit = vertices.filter((v) => outside(v) && v.block > 0);
    assert.equal(lit.length > 0, escapes, `${name}: ${lit.length} lit outside`);
  }
};

registerTest(run());
