import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { publishRegional } from '../../../asset-build/src/bundle/regional/publish';
import { verifyGeneration } from '../../../asset-build/src/bundle/regional/verify';
import { readAsubSubData } from '../../../library/sdk/spec/worldWire';
import * as spec from '../../../library/sdk/spec/regionalIndex';
import * as regional from '../../src/compiler/world/regional';
import { buildCatchmentSummary, normalizeTerrain } from '../../src/compiler/world/regions';
import { sampleBaseTicks } from '../../src/compiler/world/regions/catchment';
import { encodeGlbContainer, parseGlbContainer } from '../../src/export/targets/gltf/mesh/glb';
import { checkRegionalGround } from '../../src/export/targets/gltf/world/regional/check';
import { cutLeaf } from '../../src/export/targets/gltf/world/regional/leafInput';
import { exteriorOf } from '../../src/export/targets/gltf/world/regional/exterior';
import * as delivery from '../../src/export/targets/gltf/world/regional';
import { decodePrimitive, parseGlb, readAccessor } from '../support/glb';
import { registerTest } from '../support/pending';
import * as rd from '../../../sdk/tests/support/regionaldelivery';
import { withDelivery } from '../support/regionalfaces';

/** Each hard limit of a finished regional world refuses bytes that pass it by (#3720). */
type Edit = (bytes: Buffer) => Uint8Array;
const inGlb =
  (edit: (gltf: any, ground: any) => void): Edit =>
  (bytes) => {
    const { gltf, binChunk } = parseGlbContainer<any>(bytes)!;
    edit(gltf, gltf.meshes[0].primitives[0]);
    return encodeGlbContainer(gltf, binChunk!);
  };
const heights =
  (by: (at: number) => number): Edit =>
  (bytes) => {
    const next = Buffer.from(bytes);
    for (let at = 0; at < next.length / 2; at += 1)
      next.writeInt16LE(next.readInt16LE(at * 2) + by(at), at * 2);
    return next;
  };
const named = (bytes: Uint8Array) => ({
  bytes: bytes.length,
  sha256: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
});
/** One section of a tile, or a whole model file, changed and named again in the index. */
const tamper = (
  directory: string,
  path: string,
  section: string,
  edit: Edit,
  offset: number,
): void => {
  const index = join(directory, spec.REGIONAL_INDEX_FILE);
  const lines = readFileSync(index, 'utf8').split('\n');
  const at = lines.findIndex(
    (line) =>
      line.includes(`"${path}"`) &&
      (!section || JSON.parse(line).sections?.[section]?.offset === offset),
  );
  const record = JSON.parse(lines[at]!);
  let next = readFileSync(join(directory, path));
  if (record.sections) {
    const range = record.sections[section];
    const part = edit(next.subarray(offset, offset + range.length));
    if (section === 'placements')
      record.placements = JSON.parse(Buffer.from(part).toString()).length;
    const delta = part.length - range.length;
    next = Buffer.concat([next.subarray(0, offset), part, next.subarray(offset + range.length)]);
    const digest = named(next);
    Object.assign(range, { length: part.length, sha256: named(part).sha256 });
    lines.forEach((line, i) => {
      if (!line.includes(`"${path}"`)) return;
      const row = i === at ? record : JSON.parse(line);
      for (const { file, ranges } of [
        { file: row.pack, ranges: Object.values(row.sections) },
        ...(row.voxels?.packs ?? []),
      ]) {
        if (file.path !== path) continue;
        Object.assign(file, digest);
        for (const r of ranges) if (r.offset > offset) r.offset += delta;
      }
      lines[i] = JSON.stringify(row);
    });
  } else {
    next = Buffer.from(edit(next));
    const files = record.archetypes.flatMap((a: spec.RegionalArchetype) => [
      ...a.files,
      ...Object.values(a.fragments ?? {})
        .flat()
        .map((f) => f.file),
    ]);
    for (const file of files) if (file.path === path) Object.assign(file, named(next));
  }
  lines[at] = JSON.stringify(record);
  writeFileSync(join(directory, path), next);
  writeFileSync(index, lines.join('\n'));
};
/** Each hard limit of a finished world refuses bytes that pass it by. */
const limits = async (published: string, root: string): Promise<void> => {
  const { text: read, header, tiles } = rd.readIndex(published);
  assert.throws(
    () => spec.readRegionalHeader(JSON.stringify({ ...header, tileBlocks: 8, blockMeters: 8 })),
    /tileBlocks/,
  );
  const fileOf = (kind: string, role: keyof spec.RegionalFragments) =>
    header.archetypes.find(({ id }) => id === kind)!.fragments![role][0]!.file.path;
  const model = fileOf('kit.post', 'distant');
  const tile0 = tiles.get(spec.regionalTileKey(0, 0, 0))!;
  const tile = tile0.pack.path;
  const { mesh, nav } = tile0.sections;
  const home = [...tiles.values()].find(
    (t) => !t.level && rd.placementsOf(published, t).some((p) => p.id.startsWith('lot:')),
  )!;
  const placed = home.pack.path;
  const homePlacements = rd.placementsOf(published, home);
  const entry = homePlacements.find((p) => p.id.startsWith('lot:'))!;
  const side = header.tileBlocks;
  const cell = Math.floor(entry.x - home.x * side) + side * Math.floor(entry.z - home.z * side);
  const data = readFileSync(join(published, placed));
  assert.equal(rd.tileSection(data, home, 'nav')[cell >> 3]! & (1 << (cell % 8)), 0);
  const higher = heights(() => 1);
  const pack = readFileSync(join(published, tile));
  const supports = readAsubSubData(
    rd.tileSection(pack, tile0, 'sub'),
    (_, _flags, _sky, floor, ceiling) => [floor, ceiling],
  );
  assert.deepEqual(supports?.byCell.get(0)?.at(-1), [51 * header.blockMeters, Infinity]);
  const raised = higher(rd.tileSection(pack, tile0, 'height'));
  const offGround = new RegExp(
    String.raw`feet stand off .*node=tile_0_0_0 tick=-?\d+ levels=\[\[-?\d+,true\].* ` +
      `mesh=${mesh!.sha256} height=${named(raised).sha256} nav=${nav!.sha256}`,
  );
  const baseDraws =
    parseGlb(rd.tileSection(data, home, 'mesh')).doc.meshes![0]!.primitives.length +
    Number(Object.values(home.closing).some((s) => s.count > 0)) +
    Number(homePlacements.some((p) => !p.id.startsWith('lot:')));
  const cubes =
    (count: number): Edit =>
    (bytes) => {
      const archetype = header.archetypes.findIndex((a) => !a.interior && !a.batch);
      const held = JSON.parse(bytes.toString());
      const cube = (_: unknown, i: number) => ({ ...held[0], id: `prop:${i}`, archetype });
      return Buffer.from(JSON.stringify(held.concat(Array.from({ length: count }, cube))));
    };
  const rows: readonly (readonly [RegExp, string, string, Edit])[] = [
    // A mesh missing the underside requested by the spans, then a stray floating shelf.
    ...[false, true].map(
      (stray) =>
        [
          /span/,
          tile,
          'spatial',
          (bytes: Buffer) => {
            const body = JSON.parse(bytes.toString());
            if (stray) body.boxes = body.boxes.filter((b: number[]) => b[3] !== 800);
            else body.boxes.find((b: string[]) => b[0] === 'terrain')[3] += 8;
            return Buffer.from(JSON.stringify(body));
          },
        ] as const,
    ),
    [
      /kit.hall has invalid bricks/,
      fileOf('kit.hall', 'exterior'),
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
      fileOf('kit.hall', 'exterior'),
      '',
      inGlb((g) => {
        const pane = g.materials.find((m: { alphaMode?: string }) => m.alphaMode === 'BLEND');
        pane.extras.ashfoxArray = 'archetype';
      }),
    ],
    [/not quantized/, tile, 'mesh', inGlb((g) => (g.extensionsUsed = []))],
    [/not meshopt/, tile, 'mesh', inGlb((g) => (g.extensionsUsed = ['KHR_mesh_quantization']))],
    ...(['exterior', 'interior'] as const).map(
      (role) =>
        [
          /float32/,
          fileOf('kit.hall', role),
          '',
          inGlb((g, p) => (g.accessors[p.attributes.TEXCOORD_0].componentType = 5126)),
        ] as const,
    ),
    ...[undefined, 0, 2].map(
      (count) =>
        [
          /invalid support/,
          placed,
          'placements',
          (bytes: Buffer) => {
            const rows = JSON.parse(bytes.toString());
            const cells = Array(count ?? 0).fill(['', -1, 0, 0]);
            rows[0].support = count === undefined ? undefined : { mode: 'contact', cells };
            return Buffer.from(JSON.stringify(rows));
          },
        ] as const,
    ),
    [/draws 17 times/, placed, 'placements', cubes(17 - baseDraws)],
    [/spike/, tile, 'height', heights((at) => (at === 0 ? 1000 : 0))],
    [offGround, tile, 'height', higher],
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
    tamper(
      copy,
      path,
      section,
      edit,
      (section === 'placements' ? home : tile0).sections[section]?.offset ?? 0,
    );
    return copy;
  };
  const nameOf = (directory: string) =>
    named(readFileSync(join(directory, spec.REGIONAL_INDEX_FILE))).sha256.slice('sha256:'.length);
  const brick = tile0.voxels!.packs[0]!;
  const range = brick.ranges[0]!;
  const file = header.archetypes.find((a) => a.id === 'kit.hall')!.fragments!.exterior[0]!.file;
  const index = join(published, spec.REGIONAL_INDEX_FILE);
  for (const [before, after, error] of [
    [
      brick,
      { ...brick, ranges: [{ ...range, offset: 1 }, ...brick.ranges.slice(1)] },
      /brick range|container range/,
    ],
    [
      brick,
      { ...brick, ranges: [{ ...range, sha256: named(pack).sha256 }, ...brick.ranges.slice(1)] },
      /brick range/,
    ],
    [mesh!, { ...mesh!, offset: Number.MAX_SAFE_INTEGER }, /past its pack|range/],
    [nav!, { ...nav!, offset: mesh!.offset }, /range/],
    [file, { ...file, bytes: file.bytes + 1 }, /holds .* bytes/],
    [file, { ...file, sha256: named(pack).sha256 }, /digest/],
  ] as const) {
    writeFileSync(index, read.replace(JSON.stringify(before), JSON.stringify(after)));
    try {
      await assert.rejects(verifyGeneration(published, { generation: nameOf(published) }), error);
    } finally {
      writeFileSync(index, read);
    }
  }
  const edge = changed(placed, 'placements', cubes(16 - baseDraws));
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
  for (const gate of [undefined, null] as const) {
    await assert.rejects(
      verifyGeneration(unfit, { generation: nameOf(published) }, gate),
      /not the one its generation names/,
    );
  }
  await verifyGeneration(unfit, { generation: nameOf(unfit) });
};
/**
 * A ring tile beyond the border at level 9, the first where half a tile is more half blocks than
 * int16 holds: it passes the gate, and every column is drawn on ground the ring read for it.
 */
const wideTile = (plan: regional.RegionalPlan, context: delivery.RegionalContext): void => {
  {
    const terrain = {
      ...plan.terrain,
      widthMeters: 384,
      depthMeters: 384,
      blockMeters: 0.5,
      seaLevelMeters: 0,
      baseElevationMeters: 10,
      reliefMeters: 0,
      landforms: [],
    };
    const summary = buildCatchmentSummary(plan.seed, normalizeTerrain(terrain), []);
    const flat = exteriorOf({ ...plan, terrain, summary }, context);
    const input = cutLeaf([-2, -4], flat.slice, context);
    const tile = delivery.runRegionalJob(
      { kind: 'leaf', input },
      { ...context, blockMeters: 0.5, floorTick: 8 },
    );
    assert.ok(
      'floor' in checkRegionalGround({ mesh: tile.glb, side: input.columns.side, cell: 1 }),
      'joined quads retain their triangle pairs',
    );
  }
  // Noise is filtered out at this scale. A ridge on the rim exposes both lip heights.
  const rim = { xMeters: 32768, zMeters: 49152, radiusMeters: 8192 };
  const ridge = { ...rim, kind: 'ridge' as const, deltaMeters: 0.5 };
  const spec = { ...plan.terrain, landforms: [ridge] };
  const terrain = normalizeTerrain(spec);
  const [side, cell, bm] = [terrain.tileBlocks, 2 ** 9, terrain.blockMeters];
  const floor = -912;
  const ring = exteriorOf({ ...plan, terrain: spec, field: { ...plan.field, floor } }, context);
  // A cliff with one half-block of soil and partial bricks at both ends.
  const input = { ...cutLeaf([0, 0], ring.slice, context), bare: false };
  const { ground, pad, lip, soil, rock, surface } = input.columns;
  const { skins } = context.ground;
  const grass = skins[plan.ground.domain.surfaceOf.rock]![0]!;
  surface.fill(grass.top);
  lip.fill(grass.side);
  soil.fill(skins[plan.ground.domain.surfaceOf.soil]![0]!.side);
  rock.fill(context.layers.bridge);
  for (let i = 0; i < ground.length; i++) ground[i] = (i % (side + 2 * pad)) - pad < 4 ? 33 : 10;
  const ctx = { ...context, floorTick: -33 };
  input.columns.soilDepth.fill(0);
  const bare = delivery.runRegionalJob({ kind: 'leaf', input }, ctx);
  input.columns.soilDepth.fill(1);
  const leaf = delivery.runRegionalJob({ kind: 'leaf', input }, ctx);
  const { directory, slices } = leaf.voxels!;
  const occupied = directory.bricks.flatMap(({ at: [x, y, z], grid }) =>
    x === 0 && z === 0
      ? Array.from({ length: 16 }, (_, i) => i)
          .filter((i) => slices[grid]![32 * i]! & 1)
          .map((i) => 16 * y + i)
      : [],
  );
  assert.deepEqual(
    occupied,
    Array.from({ length: 34 }, (_, i) => i - 17),
  );
  assert.notDeepEqual(directory.materials, bare.voxels!.directory.materials);
  const ray = (tile: typeof leaf) => tile.sidecars.find((s) => s.role === 'ray')!.bytes;
  assert.ok(!Buffer.from(ray(leaf)).equals(ray(bare)), 'half-block soil in ray data');
  const parent = delivery.runRegionalJob(
    {
      kind: 'parent',
      level: 1,
      x: 0,
      z: 0,
      children: Array(4).fill(leaf),
      rim: ring.rimOf(1, 0, 0),
    },
    ctx,
  );
  for (const tile of [leaf, parent]) {
    const parsed = parseGlb(tile.glb);
    const m = decodePrimitive(parsed.doc, parsed.bin, parsed.doc.nodes[0]!, 0);
    const wall = new Map<number, number>();
    for (let k = 0; k < m.indices.length; k += 6) {
      const v = m.indices[k]!;
      if (m.positions[3 * v] !== 4 || m.normals[3 * v] !== 1) continue;
      const ys = Array.from(m.indices.slice(k, k + 6), (i) => m.positions[3 * i + 1]! * 2);
      for (let y = Math.min(...ys); y < Math.max(...ys); y++)
        wall.set(y, Math.round(m.uv1[2 * v + 1]! * 255));
    }
    assert.deepEqual(
      [wall.get(32), wall.get(30), wall.get(29)],
      [grass.side, soil[0], context.layers.bridge],
    );
  }
  const { glb } = delivery.runRegionalJob(ring.jobOf(9, 1, 1), { ...context, floorTick: floor });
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

registerTest(
  withDelivery(async (root) => {
    // Keep sixteen blocks under terrain and a solid base under deeper cuts.
    for (const [centres, floor, volume = ''] of [
      [[0], -34],
      [Array.from({ length: 10 }, (_, i) => i * 9 - 41), -34],
      [[-4, 4], -34],
      [[0, 3], -40],
      [[0, 0], -50],
      [[0], -41, 'volume pit { op = subtract; low = (0b, -20b, 0b); high = (1b, 2b, 1b); }'],
    ] as const) {
      const cuts = centres.map(
        (x, i) => `landform b${i} { kind = basin; at = (${x}m, 0m); radius = 4m; delta = 8m; }`,
      );
      const { world } = rd.deliveryWorld(
        rd.COMPACT.replace(/; }\s+zone core[^]*preview/, `; ${volume} } preview`),
        rd.KIT.replace(/landform bay [^}]+}/, cuts.join(' ')).replace(
          'relief = 10m',
          'relief = 0m',
        ),
      );
      const out = await publishRegional(root, delivery.writeRegional(world));
      assert.equal(rd.readIndex(out.directory).header.floorTick, floor);
    }
    const { plan, world } = rd.deliveryWorld(
      rd.COMPACT.replace(
        'size = (96m, 96m); }',
        'size = (96m, 96m); volume shelf { op = union; low = (0b, 50b, 0b); high = (2b, 51b, 2b); } }',
      ),
      rd.BANDED.replace(/landform bay [^}]+}/, ''),
    );
    let context: delivery.RegionalContext | undefined;
    const counted = (given: delivery.RegionalContext) => rd.poolOf(Infinity)((context = given));
    const sizes = new Map<string, number>();
    const binary = new Uint8Array(new Int16Array([0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0]).buffer);
    const gltf = {
      asset: { version: '2.0' },
      extensionsUsed: ['KHR_mesh_quantization'],
      scenes: [{ nodes: [0] }],
      nodes: [{ mesh: 0, name: '' }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
      materials: [],
      buffers: [{ byteLength: binary.length }],
      bufferViews: [
        { buffer: 0, byteOffset: 0, byteLength: binary.length, byteStride: 8, target: 34962 },
      ],
      accessors: [
        {
          componentType: 5122,
          count: 3,
          type: 'VEC3',
          bufferView: 0,
          min: [0, 0, 0],
          max: [1, 1, 0],
        },
      ],
    };
    const propOf = async (file: string) => {
      if (sizes.size === 3) return world.propOf(file);
      const size = [2044, 2048, 2052][sizes.size]!;
      const { block } = await world.propOf(file);
      sizes.set(block!.id, size);
      gltf.nodes[0]!.name = '';
      gltf.nodes[0]!.name = 'é'.repeat((size - encodeGlbContainer(gltf, binary).length) / 2);
      const bytes = encodeGlbContainer(gltf, binary);
      assert.equal(bytes.length, size);
      return { targets: [], files: [{ role: 'exterior.glb', bytes }], block };
    };
    const published = delivery.writeRegional({ ...world, propOf, poolOf: counted });
    const first = await publishRegional(root, published);
    assert.equal(sizes.size, 3);
    const { header } = rd.readIndex(first.directory);
    for (const [id, size] of sizes) {
      const file = header.archetypes.find((a) => a.id === id)!.files[0]!;
      const { doc, bin } = parseGlb(readFileSync(join(first.directory, file.path)));
      assert.equal(!!doc.extensionsRequired?.includes('EXT_meshopt_compression'), size >= 2048);
      assert.equal(!!doc.bufferViews[0]!.extensions?.EXT_meshopt_compression, size >= 2048);
      assert.deepEqual([...readAccessor(doc, bin, 0)], [0, 0, 0, 1, 0, 0, 0, 1, 0]);
    }
    await limits(first.directory, root);
    wideTile(plan, { ...context!, waterKinds: [...new Set([...context!.waterKinds, 1])] });
  }),
);
