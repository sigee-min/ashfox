import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync } from 'node:fs';
import { rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { publishRegional } from '../../../asset-build/src/bundle/regional/publish';
import { verifyGeneration } from '../../../asset-build/src/bundle/regional/verify';
import { createWorldGate } from '../../../asset-build/src/bundle/regional/gate';
import * as spec from '../../../library/sdk/spec/regionalIndex';
import * as regional from '../../src/compiler/world/regional';
import { normalizeTerrain } from '../../src/compiler/world/regions';
import { sampleBaseTicks } from '../../src/compiler/world/regions/catchment';
import { encodeGlbContainer, parseGlbContainer } from '../../src/export/targets/gltf/mesh/glb';
import { checkRegionalGround } from '../../src/export/targets/gltf/world/regional/check';
import { cutLeaf, sliceOf } from '../../src/export/targets/gltf/world/regional/leafInput';
import { exteriorOf } from '../../src/export/targets/gltf/world/regional/exterior';
import * as delivery from '../../src/export/targets/gltf/world/regional';
import { decodePrimitive, parseGlb, readAccessor } from '../support/glb';
import { registerTest } from '../support/pending';
import { BANDED, cube, poolOf, NEAR, deliveryWorld, ready } from '../support/regionaldelivery';

/** Each hard limit of a finished regional world refuses bytes that pass it by (#3720). */
type Edit = (bytes: Buffer) => Uint8Array;
const inGlb = (edit: (gltf: any, ground: any) => void): Edit => {
  return (bytes) => {
    const { gltf, binChunk } = parseGlbContainer<any>(bytes)!;
    edit(gltf, gltf.meshes[0].primitives[0]);
    return encodeGlbContainer(gltf, binChunk!);
  };
};
const heights = (by: (at: number) => number): Edit => {
  return (bytes) => {
    const next = Buffer.from(bytes);
    for (let at = 0; at < next.length / 2; at += 1) {
      next.writeInt16LE(next.readInt16LE(at * 2) + by(at), at * 2);
    }
    return next;
  };
};
const named = (bytes: Uint8Array) => ({
  bytes: bytes.length,
  sha256: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
});
/** One section of a tile, or a whole model file, changed and named again in the index. */
const tamper = (directory: string, path: string, section: string, edit: Edit): void => {
  const index = join(directory, spec.REGIONAL_INDEX_FILE);
  const lines = readFileSync(index, 'utf8').split('\n');
  const at = lines.findIndex((line) => line.includes(`"${path}"`));
  const record = JSON.parse(lines[at]!);
  let next = readFileSync(join(directory, path));
  if (record.sections) {
    let offset = 0;
    const parts = Object.entries<spec.RegionalRange>(record.sections).map(([name, range]) => {
      const old = next.subarray(range.offset, range.offset + range.length);
      const part = name === section ? edit(old) : old;
      const { bytes: length, sha256 } = named(part);
      record.sections[name] = { offset, length, sha256 };
      offset += length;
      return part;
    });
    next = Buffer.concat(parts);
    Object.assign(record.pack, named(next));
  } else {
    next = Buffer.from(edit(next));
    const files = record.archetypes.flatMap((a: spec.RegionalArchetype) => a.files);
    for (const file of files) if (file.path === path) Object.assign(file, named(next));
  }
  lines[at] = JSON.stringify(record);
  writeFileSync(join(directory, path), next);
  writeFileSync(index, lines.join('\n'));
};
/** Each hard limit of a finished world refuses bytes that pass it by. */
const limits = async (published: string, root: string): Promise<void> => {
  const read = readFileSync(join(published, spec.REGIONAL_INDEX_FILE), 'utf8');
  const { header, tiles } = spec.readRegionalIndex(read);
  const fileOf = (kind: string, role: string) =>
    header.archetypes.find(({ id }) => id === kind)!.files.find((file) => file.role === role)!.path;
  const model = fileOf('kit.post', 'exterior.glb');
  const tile = 'tiles/0_0_0.pack';
  const placed = 'tiles/0_-2_-1.pack';
  const { mesh, height, nav } = tiles.get(spec.regionalTileKey(0, 0, 0))!.sections;
  const higher = heights(() => 1);
  const pack = readFileSync(join(published, tile));
  const raised = higher(pack.subarray(height!.offset, height!.offset + height!.length));
  const offGround = new RegExp(
    String.raw`feet stand off .*node=tile_0_0_0 tick=-?\d+ levels=\[\[-?\d+,true\].* ` +
      `mesh=${mesh!.sha256} height=${named(raised).sha256} nav=${nav!.sha256}`,
  );
  const cubes =
    (count: number): Edit =>
    (bytes) => {
      const archetype = header.archetypes.findIndex((a) => !a.interior && !a.batch);
      const held = JSON.parse(bytes.toString());
      const cube = (_: unknown, i: number) => ({ ...held[0], id: `prop:${i}`, archetype });
      return Buffer.from(JSON.stringify(held.concat(Array.from({ length: count }, cube))));
    };
  const rows: readonly (readonly [RegExp, string, string, Edit])[] = [
    [
      /kit.hall has invalid bricks/,
      fileOf('kit.hall', 'exterior.glb'),
      '',
      inGlb((g) => (g.meshes[0].extras.ashfoxTrim = named(pack).sha256.slice(7))),
    ],
    [
      /wall|level faces|without a top/,
      tile,
      'mesh',
      inGlb((g, p) => {
        g.accessors[p.indices].count -= 6;
      }),
    ],
    [
      /turned away/,
      tile,
      'mesh',
      inGlb((g, p) => (g.accessors[p.attributes.NORMAL].componentType += 1)),
    ],
    [/one ground and one water/, tile, 'mesh', inGlb((g, p) => g.meshes[0].primitives.push(p))],
    [
      /262144 vertices/,
      tile,
      'mesh',
      inGlb((g, p) => (g.accessors[p.attributes.POSITION].count = 262145)),
    ],
    [
      /float32/,
      tile,
      'mesh',
      inGlb((g, p) => (g.accessors[p.attributes.POSITION].componentType = 5126)),
    ],
    [
      /conflicting material capabilities/,
      fileOf('kit.hall', 'exterior.glb'),
      '',
      inGlb((g) => {
        const pane = g.materials.find((m: { alphaMode?: string }) => m.alphaMode === 'BLEND');
        pane.extras.ashfoxArray = 'archetype';
      }),
    ],
    [/not quantized/, tile, 'mesh', inGlb((g) => (g.extensionsUsed = []))],
    [/not meshopt/, tile, 'mesh', inGlb((g) => (g.extensionsUsed = ['KHR_mesh_quantization']))],
    ...['exterior.glb', 'interior.glb'].map(
      (role) =>
        [
          /float32/,
          fileOf('kit.hall', role),
          '',
          inGlb((g, p) => (g.accessors[p.attributes.TEXCOORD_0].componentType = 5126)),
        ] as const,
    ),
    [/draws 17 times/, placed, 'placements', cubes(14)],
    [/spike/, tile, 'height', heights((at) => (at === 0 ? 1000 : 0))],
    [offGround, tile, 'height', higher],
    [/over 2097152 bytes/, tile, 'nav', (b) => Buffer.concat([b, Buffer.alloc(2 ** 21)])],
    [
      /inconsistent prop runs/,
      model,
      '',
      inGlb((g, p) => (g.meshes[0].primitives = Array(17).fill(p))),
    ],
  ];
  const changed = (path: string, section: string, edit: Edit): string => {
    const copy = mkdtempSync(join(root, 'limit-'));
    cpSync(published, copy, { recursive: true });
    tamper(copy, path, section, edit);
    return copy;
  };
  const nameOf = (directory: string) =>
    named(readFileSync(join(directory, spec.REGIONAL_INDEX_FILE))).sha256.slice('sha256:'.length);
  const brick = tiles.get(spec.regionalTileKey(0, 0, 0))!.voxels!.packs[0]!;
  const range = brick.ranges[0]!;
  const index = join(published, spec.REGIONAL_INDEX_FILE);
  for (const invalid of [
    { ...range, offset: 1 },
    { ...range, sha256: named(pack).sha256 },
  ]) {
    const altered = read.replace(
      JSON.stringify(brick),
      JSON.stringify({ ...brick, ranges: [invalid, ...brick.ranges.slice(1)] }),
    );
    writeFileSync(index, altered);
    try {
      await assert.rejects(
        verifyGeneration(published, { generation: nameOf(published) }),
        /brick range/,
      );
    } finally {
      writeFileSync(index, read);
    }
  }
  const edge = changed(placed, 'placements', cubes(13));
  await verifyGeneration(edge, { generation: nameOf(edge) });
  for (const [message, path, section, edit] of rows) {
    const copy = changed(path, section, edit);
    const refused = { code: 'quality.gate', message };
    await assert.rejects(
      verifyGeneration(copy, { generation: nameOf(copy) }),
      refused,
      `${message}`,
    );
    // Its bytes agree with its index: only the gate, which is left out here, finds the fault.
    await verifyGeneration(copy, { generation: nameOf(copy) }, null);
  }
  await assert.rejects(
    verifyGeneration(published, { generation: nameOf(published) }, async (tasks) =>
      tasks.map((_, at) => ({ kind: 'check-regional-ground', result: { floor: at && 1 } })),
    ),
    { code: 'quality.gate', message: /another floor/ },
  );
  // A tile and its line changed together pass every digest and every limit, but not the name.
  const unfit = changed(tile, 'nav', (bytes) => Buffer.alloc(bytes.length));
  await assert.rejects(
    verifyGeneration(unfit, { generation: nameOf(published) }),
    /not the one its generation names/,
  );
  await assert.rejects(
    verifyGeneration(unfit, { generation: nameOf(published) }, null),
    /not the one its generation names/,
  );
  await verifyGeneration(unfit, { generation: nameOf(unfit) });
};
/**
 * A ring tile beyond the border at level 9, the first where half a tile is more half blocks than
 * int16 holds: it passes the gate, and every column is drawn on ground the ring read for it.
 */
const wideTile = (plan: regional.RegionalPlan, context: delivery.RegionalContext): void => {
  const terrain = normalizeTerrain(plan.terrain);
  const [side, cell, bm] = [terrain.tileBlocks, 2 ** 9, terrain.blockMeters];
  const ring = exteriorOf(plan, context, 2 * side * cell);
  const input = { ...cutLeaf([4, 4], ring.slice, context, new Set()), bare: false };
  const floorTick = context.floorTick | 1;
  const { ground, pad } = input.columns;
  for (let z = 0; z < side; z++) {
    const start = (z + pad) * (side + 2 * pad) + pad;
    ground.fill(floorTick, start, start + side);
  }
  const leaf = delivery.runRegionalJob({ kind: 'leaf', input }, { ...context, floorTick });
  assert.deepEqual(leaf.voxels!.directory.bricks, []);
  // The same grass covers half-steps down to a cliff. Only the cliff exposes subsoil.
  for (let i = 0; i < ground.length; i++) {
    const x = (i % (side + 2 * pad)) - pad;
    ground[i] = x < 10 ? 34 - x - Math.max(0, x - 5) : 10;
  }
  const grass = context.ground.skins[context.ground.rock]![0]!;
  input.columns.surface.fill(grass.top);
  input.columns.lip.fill(grass.side);
  input.columns.rock.fill(context.layers.bridge);
  const slope = delivery.runRegionalJob({ kind: 'leaf', input }, context);
  // The first column spans y = -17 through 16, including the two partial end bricks.
  const { directory, slices } = delivery.runRegionalJob(
    { kind: 'leaf', input: { ...input, tx: -1, tz: -1 } },
    { ...context, floorTick: -33 },
  ).voxels!;
  const occupied = directory.bricks.flatMap(({ at: [x, y, z], grid }) =>
    x === -side / 16 && z === -side / 16
      ? Array.from({ length: 16 }, (_, i) => i)
          .filter((i) => slices[grid]![32 * i]! & 1)
          .map((i) => 16 * y + i)
      : [],
  );
  assert.deepEqual(
    occupied,
    Array.from({ length: 34 }, (_, i) => i - 17),
  );
  // One half-block of soil must reach both editable terrain and bounced light.
  const soil = delivery.runRegionalJob(
    { kind: 'leaf', input },
    { ...context, ground: { ...context.ground, soilDepthTicks: 1 } },
  );
  assert.notDeepEqual(slope.voxels, soil.voxels);
  for (const role of ['ray']) {
    const bytes = (tile: typeof slope) => tile.sidecars.find((s) => s.role === role)!.bytes;
    assert.ok(!Buffer.from(bytes(slope)).equals(bytes(soil)), role);
  }
  const rim = ring.rimOf(1, 0, 0);
  const parent = delivery.runRegionalJob(
    { kind: 'parent', level: 1, x: 0, z: 0, children: Array(4).fill(slope), rim },
    context,
  );
  const parsed = parseGlb(parent.glb);
  const mesh = decodePrimitive(parsed.doc, parsed.bin, parsed.doc.nodes[0]!, 0);
  const layers = (x: number) =>
    new Set(
      Array.from(mesh.indices).flatMap((i) =>
        mesh.positions[3 * i] === x && mesh.normals[3 * i] === 1
          ? [Math.round(mesh.uv1[2 * i + 1]! * 255)]
          : [],
      ),
    );
  const start = pad * (side + 2 * pad) + pad;
  assert.deepEqual(layers(4), new Set([input.columns.surface[start + 3]]));
  assert.deepEqual(layers(6), layers(4));
  assert.deepEqual(layers(10), new Set([input.columns.lip[start + 9], context.layers.bridge]));
  // A tall cut in each kind of ground. Read the delivered wall and editable materials.
  const base = regional.regionalTile(plan, { tx: 0, tz: 0 });
  const cliff = regional.exteriorTile(plan, base.terrain);
  const { ids, skins, soil: dirt, rock } = context.ground;
  const top = plan.ground.surfaceOf.top,
    paving = ids.indexOf('kit.gravel');
  const sideOf = (id: number) => skins[id]![0]!.side;
  const face = { paving: ids[paving]!, material: 0 };
  const rows = [
    ['rock', rock, rock, rock],
    ['top', top, dirt, rock],
    ['built', paving, paving, rock],
    ['top', top, paving, paving],
  ] as const;
  cliff.terrain.waterKind.fill(0);
  cliff.heights.fill(10);
  const contacts: regional.ContactCell[] = [],
    streets: regional.GroundCell[] = [];
  for (const [j, [role, surface]] of rows.entries()) {
    const x = 4 * j + 1;
    for (const z of [2, 3])
      for (const u of [x - 1, x]) {
        const i = z * side + u;
        cliff.heights[i] = 32;
        cliff.columns.role[i] = regional.GROUND_ROLES.indexOf(role);
        cliff.columns.surface[i] = surface;
        const cell = { x: u, z, y: 32 };
        if (j === 3) contacts.push({ ...cell, bearing: true, face });
        if (role === 'built')
          streets.push({ ...cell, ...face, surface: 'street', shape: 'block', facing: null });
      }
  }
  const slice = sliceOf({ ...cliff, ground: streets, contacts }, context);
  const cutInput = cutLeaf([0, 0], () => slice, context, new Set());
  for (const soilDepthTicks of [0, 4]) {
    const ctx = { ...context, ground: { ...context.ground, soilDepthTicks } };
    const child = delivery.runRegionalJob({ kind: 'leaf', input: cutInput }, ctx);
    const coarse = delivery.runRegionalJob(
      { kind: 'parent', level: 1, x: 0, z: 0, children: Array(4).fill(child), rim },
      ctx,
    );
    for (const { glb } of [child, coarse]) {
      const { doc, bin } = parseGlb(glb);
      const m = decodePrimitive(doc, bin, doc.nodes[0]!, 0);
      for (const [j, [role, , band, deep]] of rows.entries()) {
        const wall = new Map<number, number>();
        for (let k = 0; k < m.indices.length; k += 6) {
          const v = m.indices[k]!;
          if (m.positions[3 * v] !== 4 * j + 2 || m.normals[3 * v] !== 1) continue;
          const ys = Array.from(m.indices.slice(k, k + 6), (i) => m.positions[3 * i + 1]!);
          for (let y = Math.min(...ys); y < Math.max(...ys); y++)
            wall.set(y, Math.round(m.uv1[2 * v + 1]! * 255));
        }
        assert.deepEqual(
          [wall.get(14), wall.get(13), wall.get(12)],
          [soilDepthTicks ? band : deep, soilDepthTicks ? band : deep, deep].map(sideOf),
          role,
        );
      }
    }
  }
  // A deep floor also puts the border walls beyond one integer UV span.
  const { glb } = delivery.runRegionalJob(ring.jobOf(9, 1, 1), { ...context, floorTick: -912 });
  const header = { archetypes: [] } as unknown as spec.RegionalHeader;
  const tile = { pack: { path: 'wide' }, sections: { mesh: { offset: 0, length: glb.length } } };
  createWorldGate(header, () => glb)(tile as unknown as spec.RegionalTileRecord, glb, undefined);
  const closed = checkRegionalGround({ mesh: glb, side, cell });
  assert.ok('floor' in closed, JSON.stringify(closed));
  const { doc, bin } = parseGlb(glb);
  const uv = doc.meshes[0]!.primitives[0]!.attributes.TEXCOORD_0!;
  assert.equal(doc.accessors[uv]!.normalized ?? false, false, 'ground UVs use integer units');
  const { positions, indices, uvs } = decodePrimitive(doc, bin, doc.nodes[0]!, 0);
  const tops = new Map<string, number>();
  const lips = new Set<number>();
  for (let at = 0; at < indices.length; at += 6) {
    const corners = [...indices.subarray(at, at + 6)];
    const face = [0, 1, 2].map((axis) => corners.map((corner) => positions[corner * 3 + axis]!));
    const [low, high] = [face.map((v) => Math.min(...v)), face.map((v) => Math.max(...v))];
    const u = corners.map((corner) => uvs[corner * 2]! / 256);
    assert.ok(Math.max(...u) > 0 && u.every((value) => value % 32 === 0));
    if (low[1] !== high[1]) {
      const v = corners.map((corner) => uvs[corner * 2 + 1]! / 256);
      assert.equal(Math.max(...v) - Math.min(...v), high[1]! - low[1]!);
      if (high[1]! - low[1]! === bm) {
        lips.add(high[1]! % 1);
        assert.equal(Math.min(...v), 0, 'surface side starts at its own top');
      }
      if (high[1]! - low[1]! > 32) assert.ok(Number.isInteger((Math.max(...v) + low[1]!) / 32));
      continue;
    }
    for (let x = low[0]! / bm; x < high[0]! / bm; x += cell) {
      for (let z = low[2]! / bm; z < high[2]! / bm; z += cell) {
        tops.set(`${x},${z}`, Math.max(tops.get(`${x},${z}`) ?? -Infinity, (low[1]! * 2) / bm));
      }
    }
  }
  assert.ok(lips.has(0.5) && lips.has(0));
  assert.equal(tops.size, side * side, 'a column without its ground');
  const sea = terrain.seaLevelTicks;
  for (const [key, y] of tops) {
    const [u, v] = key.split(',').map(Number) as [number, number];
    // Four reads to a column, half a column apart, each in the middle of its step.
    const reads = [1, 3].flatMap((i) =>
      [1, 3].map((j) => {
        const [x, z] = [u + (i * cell) / 4, v + (j * cell) / 4];
        return sampleBaseTicks(x, z, plan.seed, terrain, [], cell);
      }),
    );
    const read = reads.some((b) => [b, Math.min(b, sea - 1), Math.max(b, sea)].includes(y));
    assert.ok(read, `other ground at ${key}: ${y} of ${reads}`);
  }
};

const run = async (): Promise<void> => {
  await ready();
  const { plan, world } = deliveryWorld(NEAR, BANDED);
  const root = mkdtempSync(join(tmpdir(), 'ashfox-gate-'));
  try {
    let context: delivery.RegionalContext | undefined;
    const counted = (given: delivery.RegionalContext) => poolOf(Infinity)((context = given));
    const sizes = new Map<string, number>();
    const binary = new Uint8Array(new Int16Array([0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0]).buffer);
    const propOf = async (file: string) => {
      if (sizes.size === 3) return world.propOf(file);
      const size = [2044, 2048, 2052][sizes.size]!;
      sizes.set(file, size);
      const model = cube(1);
      const { gltf } = parseGlbContainer<any>(model.files[0]!.bytes)!;
      gltf.materials = [];
      gltf.buffers = [{ byteLength: binary.length }];
      gltf.bufferViews = [
        { buffer: 0, byteOffset: 0, byteLength: binary.length, byteStride: 8, target: 34962 },
      ];
      Object.assign(gltf.accessors[0], { count: 3, bufferView: 0, max: [1, 1, 0] });
      gltf.nodes[0].name = '';
      gltf.nodes[0].name = 'é'.repeat((size - encodeGlbContainer(gltf, binary).length) / 2);
      model.files[0]!.bytes = encodeGlbContainer(gltf, binary);
      assert.equal(model.files[0]!.bytes.length, size);
      return model;
    };
    const published = delivery.writeRegional({ ...world, propOf, poolOf: counted });
    const first = await publishRegional(root, published);
    assert.equal(sizes.size, 3);
    const { header } = spec.readRegionalIndex(
      readFileSync(join(first.directory, spec.REGIONAL_INDEX_FILE), 'utf8'),
    );
    for (const [id, size] of sizes) {
      const file = header.archetypes.find((a) => a.id === id)!.files[0]!;
      const { doc, bin } = parseGlb(readFileSync(join(first.directory, file.path)));
      assert.equal(!!doc.extensionsRequired?.includes('EXT_meshopt_compression'), size >= 2048);
      assert.equal(!!doc.bufferViews[0]!.extensions?.EXT_meshopt_compression, size >= 2048);
      assert.deepEqual([...readAccessor(doc, bin, 0)], [0, 0, 0, 1, 0, 0, 0, 1, 0]);
    }
    await limits(first.directory, root);
    wideTile(plan, { ...context!, ground: { ...context!.ground, soilDepthTicks: 0 } });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

registerTest(run());
