import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as spec from '../../../library/sdk/spec/regionalIndex';
import { ASUB_WIRE } from '../../../library/sdk/spec/worldWire';
import * as regional from '../../src/compiler/world/regional';
import { decodePrimitive, parseGlb, readAccessor } from './glb';
import { built, ready } from './regionaldelivery';

// Each axis is queried on several borders. Keep its extent and the first corner.
type Face = { min: number; max: number; low: number; high: number; first: number }[];
const covers = (face: Face, axis: number, at: number) => {
  const { low, high } = face[axis]!;
  return low <= at && at < high;
};
const range = (face: Face, axis: number): number[] => {
  const { low, high } = face[axis]!;
  return Array.from({ length: high - low }, (_, i) => low + i);
};
// Both ground queries address block columns, including every column of each coarse cell.
const addGround = (set: Set<string>, faces: Face[], wide: number) => {
  const step = 2 * wide;
  const start = (low: number) => Math.ceil(low / step) * step;
  for (const face of faces) {
    const x = face[0]!,
      y = face[1]!,
      z = face[2]!;
    if (y.low !== y.high) continue;
    for (let u = start(x.low); u < x.high; u += step)
      for (let v = start(z.low); v < z.high; v += step) set.add(`${u}/${v}/${y.first}`);
  }
};
/**
 * Each planned thing is delivered once; borders are closed once and split at the neighbour.
 * Read the water of each wet tile by the indices of its vertices.
 */
export const checkDelivery = (directory: string, plan: regional.RegionalPlan) => {
  const text = readFileSync(join(directory, spec.REGIONAL_INDEX_FILE), 'utf8');
  const { header, tiles } = spec.readRegionalIndex(text);
  const file = readFileSync(join(directory, header.scene.path));
  const scene = spec.readRegionalScene(file);
  const [a, b] = scene.water;
  for (const water of [
    [a, { ...b, id: a!.id }],
    [{ ...a, foamColor: [0, 1] }],
    [{ ...a, flowSpeedMps: undefined }],
    [{ ...a, waveClock: 1e100 }],
    [{ ...a, extra: 0 }],
  ])
    assert.throws(() => spec.readRegionalScene(Buffer.from(JSON.stringify({ ...scene, water }))));
  const corners = new Map<string, number[]>();
  const wet = new Map<string, string>();
  const { minTx, minTz, maxTx, maxTz } = header.bounds;
  const delivered: string[] = [];
  const byTile = new Map<string, spec.RegionalPlacement[]>();
  // On a shared border, each half-metre cell is exposed once or held back on both sides.
  const cells = new Map<string, Map<number, number>>();
  /** Half-metre squares of the finest level faces, `x/z/y`. */
  const level = new Set<string>();
  const halls: spec.RegionalPlacement[] = [];
  const cellars: number[][] = [];
  let lowest = Infinity;
  const planned = Array.from({ length: (maxTx - minTx) * (maxTz - minTz) }, (_, i) => {
    const tile = { tx: minTx + (i % (maxTx - minTx)), tz: minTz + Math.floor(i / (maxTx - minTx)) };
    return regional.regionalTile(plan, tile);
  });
  const land = new Map<string, number>();
  for (const { terrain: t, heights } of planned)
    heights.forEach((y, i) =>
      land.set(`${t.minX + (i % t.tileBlocks)},${t.minZ + Math.floor(i / t.tileBlocks)}`, y),
    );
  for (const [key, tile] of tiles) {
    const pack = readFileSync(join(directory, tile.pack.path));
    const cut = (name: string) =>
      pack.subarray(tile.sections[name]!.offset).subarray(0, tile.sections[name]!.length);
    const json = tile.sections.placements ? cut('placements').toString() : '[]';
    const placed = JSON.parse(json) as spec.RegionalPlacement[];
    if (!tile.level) {
      delivered.push(...placed.map(({ id }) => id));
      halls.push(...placed.filter((p) => header.archetypes[p.archetype]!.id === 'kit.hall'));
    }
    const { doc, bin } = parseGlb(cut('mesh'));
    assert.equal(doc.nodes[0]!.name, `tile_${tile.level}_${tile.x}_${tile.z}`);
    const { positions, indices } = decodePrimitive(doc, bin, doc.nodes[0]!, 0);
    const primitives = doc.meshes?.[0]?.primitives ?? [];
    const water = primitives.filter((p) => doc.materials![p.material!]!.extras?.ashfoxWater);
    assert.ok(water.length <= 1 && primitives.length - water.length <= 1, `${key}: draws`);
    for (const primitive of water) {
      const { material } = primitive;
      assert.equal(doc.materials![material!]!.extras!.ashfoxWater!.bodyIndex, undefined);
      const mesh = decodePrimitive(doc, bin, doc.nodes[0]!, primitives.indexOf(primitive));
      for (const name of ['_WATER_DEPTH', '_WATER_CASCADE'] as const)
        assert.equal(doc.accessors![primitive.attributes[name]!]!.count, mesh.positions.length / 3);
      const named = [...mesh.indices].map((vertex) =>
        Math.floor(mesh.uv1![vertex * 2 + 1]! * spec.REGIONAL_WATER_BODY_SCALE + 0.5),
      );
      assert.ok(
        named.every((body, i) => body === named[i - (i % 3)]),
        `${key}: a face of two bodies`,
      );
      {
        const field = (id: number) => readAccessor(doc, bin, id, new Map());
        const depth = field(primitive.attributes._WATER_DEPTH!);
        const cascade = field(primitive.attributes._WATER_CASCADE!);
        mesh.indices.forEach((v, i) => {
          if (mesh.normals[v * 3 + 1]! <= 0) return;
          const point = [...mesh.positions.slice(v * 3, v * 3 + 3)].map((n) => Math.round(n * 2));
          const id = [tile.level, named[i], ...point].join();
          const values = [
            depth[v]!,
            mesh.uv1![v * 2]!,
            mesh.uvs[v * 2]!,
            ...cascade.slice(v * 3, v * 3 + 3),
          ];
          if (corners.has(id)) assert.deepEqual(values, corners.get(id), id);
          corners.set(id, values);
          const next = mesh.indices[i % 3 === 2 ? i - 2 : i + 1]!;
          for (const axis of [0, 2]) {
            const step = mesh.positions[3 * v + axis]! - mesh.positions[3 * next + axis]!;
            assert.ok(
              Math.abs(step) <= header.blockMeters * 2 ** tile.level + 0.001,
              `${key}: unsupported wave edge ${step}`,
            );
          }
        });
      }
      // The coast states sea = 4m: no tile, fine or coarse, draws the sea above it.
      const risen = mesh.indices.filter(
        (vertex, i) =>
          scene.water[named[i]!]!.kind === 'ocean' && mesh.positions[vertex * 3 + 1]! > 4.25,
      );
      assert.equal(risen.length, 0, `${key}: the sea stands above its level`);
      const kinds = [...new Set(named)].map((body) => scene.water[body]!.kind);
      wet.set(key, kinds.sort().join());
    }
    byTile.set(key, placed);
    // Six indices to a face of the voxel grid, in the order the index list holds them.
    const faces = Array.from({ length: indices.length / 6 }, (_, i) => {
      return [0, 1, 2].map((axis) => {
        const at = (j: number) => positions[indices[i * 6 + j]! * 3 + axis]!;
        let min = at(0),
          max = min;
        for (let j = 1; j < 6; j++) {
          const value = at(j);
          min = Math.min(min, value);
          max = Math.max(max, value);
        }
        return {
          min,
          max,
          low: Math.round(min * 2),
          high: Math.round(max * 2),
          first: Math.round(at(0) * 2),
        };
      });
    });
    // Feet by the meshes a runtime draws: ground and cellar floors lie on a level face.
    if (tile.sections.height) {
      addGround(level, faces, 1);
      const height = cut('height');
      const side = header.tileBlocks;
      const bytes = cut('bricks');
      const start = 4 + bytes.readUInt32LE();
      const directory: spec.RegionalVoxelDirectory = JSON.parse(bytes.toString('utf8', 4, start));
      const grids = new Map(
        directory.bricks.map(({ at, grid }) => [
          at.join(),
          start + directory.lengths.slice(0, grid).reduce((n, v) => n + v, 0),
        ]),
      );
      const column = (cell: number) =>
        [tile.x * side + (cell % side), tile.z * side + Math.floor(cell / side)] as const;
      const on = ([x, z]: readonly [number, number], y: number) =>
        level.has(`${2 * x}/${2 * z}/${y}`);
      const sub = tile.sections.sub ? cut('sub') : pack.subarray(0, 0);
      const dug = new Set<number>();
      for (let at = ASUB_WIRE.headerBytes; at < sub.length; at += ASUB_WIRE.recordBytes) {
        const cell = sub.readUInt16LE(at + ASUB_WIRE.cellOff);
        const floor = sub.readFloatLE(at + ASUB_WIRE.floorOff) * 2;
        const top = sub.readFloatLE(at + ASUB_WIRE.ceilingOff) * 2;
        const inside = Array.from({ length: top - floor - 1 }, (_, i) => floor + 1 + i);
        const clear = top - floor >= 4 && !inside.some((y) => on(column(cell), y));
        assert.ok(on(column(cell), floor) && clear, `no standing room in ${key} at ${cell}`);
        const lit = sub.readUInt8(at + ASUB_WIRE.skyOff);
        assert.ok(lit <= 8, `the cellar at ${column(cell)} in ${key} sees ${lit} of the sky`);
        cellars.push([...column(cell), top]);
        dug.add(cell);
      }
      for (let cell = 0; cell < side * side; cell += 1) {
        const y = height.readInt16LE(cell * 2);
        const planned = land.get(String(column(cell)));
        const [wx, wz] = column(cell);
        if (!dug.has(cell) && [wx, wz].some((v) => v % side === 0 || (v + 1) % side === 0)) {
          for (const wy of [Math.floor((y - 1) / 2), Math.ceil(y / 2)]) {
            const grid = grids.get([wx >> 4, wy >> 4, wz >> 4].join());
            const i = (wx & 15) + 16 * (wz & 15) + 256 * (wy & 15);
            assert.equal(
              grid === undefined ? 0 : (bytes[grid + (i >> 3)]! >> (i & 7)) & 1,
              Number(wy * 2 < y && wy * 2 + 2 > header.floorTick),
            );
          }
        }
        assert.ok(dug.has(cell) || y === planned, `other ground in ${key} at ${cell}`);
        assert.ok(dug.has(cell) || on(column(cell), y), `no ground in ${key} at ${cell}`);
        lowest = Math.min(lowest, y);
      }
    }
    // Coarse levels too: the ground drawn lies within the planned ground it covers.
    const [side, wide] = [header.tileBlocks, 2 ** tile.level];
    const out = (at: number, min: number, max: number) => at < min * side || at >= max * side;
    const overlaps = (at: number, min: number, max: number) =>
      at * wide < max && (at + 1) * wide > min;
    if (tile.level && overlaps(tile.x, minTx, maxTx) && overlaps(tile.z, minTz, maxTz)) {
      const flat = new Set<string>();
      addGround(flat, faces, wide);
      for (let cell = 0; cell < side * side; cell += 1) {
        const u = (tile.x * side + (cell % side)) * wide;
        const v = (tile.z * side + Math.floor(cell / side)) * wide;
        if (out(u, minTx, maxTx) || out(v, minTz, maxTz)) continue;
        const columns = Array.from(
          { length: wide * wide },
          (_, i) => `${u + (i % wide)},${v + Math.floor(i / wide)}`,
        );
        const under = columns.flatMap((at) => land.get(at) ?? []);
        const low = Math.min(...under);
        const stands = Array.from({ length: Math.max(...under) - low + 1 }, (_, i) => low + i);
        const drawn = !under.length || stands.some((y) => flat.has(`${2 * u}/${2 * v}/${y}`));
        assert.ok(drawn, `no planned ground in ${key} at ${u}, ${v}`);
      }
    }
    const span = header.tileBlocks * 2 ** tile.level * header.blockMeters;
    let drawn = tile.closing.east.first;
    spec.REGIONAL_SIDES.forEach((name, side) => {
      const [axis, end] = [side & 2, 1 - (side & 1)];
      const plane = (axis ? tile.z : tile.x) * span + end * span;
      const onPlane = (f: Face) => {
        const { min, max } = f[axis]!;
        return Math.abs(min - plane) < 0.1 && Math.abs(max - plane) < 0.1;
      };
      const { first, count } = tile.closing[name];
      const held = faces.slice(first / 6, (first + count) / 6);
      const placed = first === drawn && held.every(onPlane) && (!count || !tile.level);
      assert.ok(placed, `closing walls out of place at ${name} of ${key}`);
      drawn += count;
      const walls = faces.filter(onPlane);
      const floored = walls.filter((w) => covers(w, 1, header.floorTick));
      const shut = new Set(floored.flatMap((w) => range(w, 2 - axis)));
      const inward = Math.round((plane + (end ? -1 : 1) * (span / header.tileBlocks / 2)) * 2);
      const beside = faces.filter((f) => covers(f, axis, inward));
      const open = beside.flatMap((f) => range(f, 2 - axis)).filter((u) => !shut.has(u));
      assert.deepEqual(open, [], `open border at ${name} of ${key}`);
      const beyond = [tile.x, tile.z];
      beyond[axis / 2]! += end ? 1 : -1;
      // Beside a coarser tile the wall of one side shows alone.
      for (const wall of !tile.level && tiles.has(`0/${beyond.join('/')}`) ? walls : []) {
        const holds = held.includes(wall);
        for (const u of range(wall, 2 - axis)) {
          const at = `${axis}/${wall[axis]!.first}/${u}`;
          const column = cells.get(at) ?? new Map<number, number>();
          cells.set(at, column);
          for (let y = wall[1]!.low; y < wall[1]!.high; y++) {
            const previous = column.get(y);
            if (previous !== undefined) assert.ok(holds && previous === 1, `${at}/${y} overlaps`);
            column.set(y, holds ? (previous ?? 0) + 1 : 0);
          }
        }
      }
    });
    assert.equal(drawn, indices.length, 'the closing walls end the index list');
  }
  let closed = false;
  for (const [at, column] of cells) {
    for (const [y, holds] of column) {
      assert.notEqual(holds, 1, `${at}/${y} is not cut as it should`);
      if (holds === 2) closed = true;
    }
  }
  assert.ok(closed, 'no closing wall');
  // A parent holds every placement of its children.
  for (const [key, { level, x, z }] of [...tiles].filter(([, tile]) => tile.level)) {
    const under = [0, 1, 2, 3].flatMap((c) => {
      const child = spec.regionalTileKey(level - 1, 2 * x + (c & 1), 2 * z + (c >> 1));
      return byTile.get(child) ?? [];
    });
    under.sort((a, b) => (a.id < b.id ? -1 : 1));
    assert.deepEqual(byTile.get(key), under, `placements of ${key}`);
  }
  const ids = planned.flatMap((tile) => [...tile.structures, ...tile.objects].map(({ id }) => id));
  assert.deepEqual(delivered.sort(), ids.sort(), 'delivered ids');
  const lamps = header.archetypes.flatMap((a) => (a.lights ?? []).map((l) => `${a.id} ${l.when}`));
  const lit = ['kit.hall interior', 'kit.hall night', 'kit.post night'];
  assert.deepEqual([...new Set(lamps)].sort(), lit, 'lamps');
  const floored = [...tiles.values()].some((t) => t.sections.sub);
  assert.ok(header.rootLevel && floored, 'no parent or cellar floor');
  // Four children or none, and the ends cover the roots once, far enough past the bounds.
  const ends = [...tiles.values()].filter((t) => !t.children);
  assert.ok([...tiles.values()].every((t) => !t.children || t.children === 15));
  const covered = ends.reduce((sum, t) => sum + 4 ** t.level, 0);
  assert.equal(covered, 4 * 4 ** header.rootLevel, 'the roots are not covered once');
  const hemmed = [...tiles.values()].filter((t) => !t.level && t.neighbours === 255);
  const within = hemmed.filter((t) => t.x >= minTx && t.x < maxTx && t.z >= minTz && t.z < maxTz);
  assert.equal(within.length, (maxTx - minTx) * (maxTz - minTz), 'the bounds meet a parent');
  // 96 m of travel and 107 pixels per unit over a rise of 52 m reach 5660 m, so level 7.
  assert.equal(header.rootLevel, 7, 'the ground does not end where the coverage says');
  assert.ok(lowest < 0, 'no ground below zero');
  // Each hall has its cellar under its own ground, at a whole or a half block.
  for (const p of halls) {
    const own = cellars.some(([x, z, top]) => Math.hypot(x! - p.x, z! - p.z) < 8 && top === p.y);
    assert.ok(own, `no cellar under the hall at ${p.x},${p.y / 2},${p.z}`);
  }
  checkWater(wet, scene);
  return { header, tiles, halls, text };
};

const checkWater = (wet: Map<string, string>, scene: spec.RegionalScene) => {
  // Every body of the scene has water that names it: this coast has a sea, a lake and a stream.
  const bodies = [...wet.values()];
  const shown = new Set(bodies.flatMap((kinds) => kinds.split(',')));
  assert.deepEqual([...shown].sort(), ['lake', 'ocean', 'river']);
  assert.ok(scene.water.length <= spec.REGIONAL_WATER_BODY_CAPACITY);
  assert.ok(
    bodies.some((kinds) => kinds.includes(',')),
    'no draw holds two bodies',
  );
  // Both body orders must give this same complete map. Rows run west to east from the north.
  const kinds: Record<string, string> = {
    O: 'ocean',
    L: 'lake',
    R: 'ocean,river',
    A: 'lake,ocean,river',
    B: 'lake,ocean',
  };
  const expected = new Map<string, string>();
  const levels = [
    'O....OOO O....... OOO..... OOOOOOO. .OROOOO. .OLL.O.. OOOO.O.O OOOO...O',
    'O.OO OOOO OAOO OOOO',
    'OOOO OOOO OAOO OOOO',
    'OOOO OOOO OAOO OOOO',
    'OOOO OOOO OBOO OOOO',
    'OOOO OOOO OBOO OOOO',
    'OOOO OOOO OBOO OOOO',
    'OO OO',
  ];
  levels.forEach((grid, level) => {
    const rows = grid.split(' ');
    const mid = rows.length / 2;
    rows.forEach((row, z) =>
      [...row].forEach((body, x) => {
        if (body !== '.') expected.set(spec.regionalTileKey(level, x - mid, z - mid), kinds[body]!);
      }),
    );
  });
  assert.deepEqual(wet, expected);
};
export const insides = (
  directory: string,
  text = readFileSync(join(directory, spec.REGIONAL_INDEX_FILE), 'utf8'),
  header = spec.readRegionalIndex(text).header,
): readonly spec.RegionalArchetype[] => {
  const hall = header.archetypes.find(({ id }) => id === 'kit.hall')!;
  const roles = hall.files.map(({ role }) => role);
  assert.deepEqual(roles, ['exterior.glb', 'interior.glb', 'spatial.json', 'bricks.bin']);
  const bytes = readFileSync(join(directory, hall.files.at(-1)!.path));
  const brick: spec.RegionalVoxelDirectory = JSON.parse(
    bytes.toString('utf8', 4, 4 + bytes.readUInt32LE()),
  );
  assert.equal(brick.anchors!.length, hall.interior!.props.length);
  assert.ok(brick.anchors!.every((a) => a.loss === 'detach'));
  assert.ok(brick.collisions.some((c) => c.boxes.some((b) => b.to[1] < 16)));
  const { doc } = parseGlb(readFileSync(join(directory, hall.files[0]!.path)));
  const panes = doc.materials!.filter((m) => m.alphaMode === 'BLEND');
  assert.equal(panes.length, 1);
  assert.ok(!panes[0]!.pbrMetallicRoughness?.baseColorTexture);
  assert.equal(panes[0]!.extras?.ashfoxPane, true);
  assert.ok(doc.materials!.some((m) => m.extras?.ashfoxBackingRoom === 'gallery'));
  const { props } = hall.interior!;
  const [x, z] = hall.pivot;
  assert.deepEqual(
    props.map(({ position }) => position.join()).sort(),
    built.props.map(({ position: [px, py, pz] }) => [px - x, py, pz - z].join()).sort(),
  );
  const models = [...new Set(props.map((prop) => prop.archetype))];
  assert.equal(models.length, 2, 'one archetype for one model');
  const [named, none] = [models[0], header.archetypes.length].map((at) => `"archetype":${at}`);
  assert.throws(() => spec.readRegionalIndex(text.replace(named!, none!)), /names no archetype/);
  return models.map((at) => header.archetypes[at]!);
};

export const withDelivery = async (check: (root: string) => Promise<void>) => {
  await ready();
  const root = mkdtempSync(join(tmpdir(), 'ashfox-regional-'));
  try {
    await check(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};
