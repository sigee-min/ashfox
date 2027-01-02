import assert from 'node:assert/strict';
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { buildRegionalWorld, regionalSourceOf } from '../../../asset-build/src/node/regionalBuild';
import { openWorkspace } from '../../src/compiler/directory/packWorkspace';
import { readSnapshot } from '../../../asset-build/src/node/snapshot';
import { publishRegional } from '../../../asset-build/src/bundle/regional/publish';
import * as delivery from '../../src/export/targets/gltf/world/regional';
import { cachedTiles, regionalCache } from '../../../asset-build/src/node/regionalCache';
import { createDiskCache } from '../../../asset-build/src/node/diskCache';
import { regionalTile } from '../../src/compiler/world/regional';
import { normalizeTerrain } from '../../src/compiler/world/regions';
import { buildContext } from '../../src/export/targets/gltf/world/regional/context';
import { exteriorOf, inBounds } from '../../src/export/targets/gltf/world/regional/exterior';
import { cutLeaf, sliceOf } from '../../src/export/targets/gltf/world/regional/leafInput';
import { registerTest } from '../support/pending';
import { virtualLibraryLogicalPath } from '../../src/project/stdlib/resolve';
import {
  COMPACT,
  COMPACT_KIT,
  deliveryWorld,
  readIndex,
} from '../../../sdk/tests/support/regionaldelivery';
import { workspace } from '../support/regionalbuild';
import { withDelivery } from '../support/regionalfaces';
import { regionalWorkspaceConfig } from '../../../sdk/tests/support/regionalworld';
import { loadStdLibsCached } from '../support/stdlibs';
import { readRegionalScene } from '../../../library/sdk/spec/regionalIndex';

/** Two worlds of one workspace share a pack; one of them names its own water. */
const ownWater = () =>
  withDelivery(async (root) => {
    const names = ['bay', 'coast'];
    mkdirSync(join(root, 'a'));
    const write = (name: string, text: string) => writeFileSync(join(root, 'a', name), text);
    const modules = ['kit', 'own'].map((name) => ({
      subpath: `./${name}`,
      path: `${name}.ashfox`,
    }));
    const entries = names.map((name) => ({ name, path: `${name}.ashfox` }));
    writeFileSync(join(root, '.ashfoxworkspace'), regionalWorkspaceConfig(modules, entries));
    write(
      'kit.ashfox',
      `ashfox 1 module kit { import "std/world/surface/terrain" as ground;
    export terrain land { base = 7m; relief = 0m; sea = 4m; top = ground.GrassTopSurface; } }`,
    );
    // The last pool is lava.
    const pools = ['ocean', 'lake', 'river', 'pond; preset = magma'].map(
      (body, i) => `volume v${i} { op = fill; body = ${body};
      low = (${8 * i - 16}b, 7b, 0b); high = (${8 * i - 12}b, 8b, 4b); }`,
    );
    const world = (name: string, extra = '') =>
      write(
        `${name}.ashfox`,
        `ashfox 1 world ${name} { import "./kit.ashfox" as k; ${extra}
      seed = 1; block = 1m; eye_above = 32m; travel = (64m, 64m); projection_scale = 1;
      terrain ground { preset = k.land; size = (64m, 64m); ${pools.join(' ')} }
      preview gate { at = (24m, 30m, 24m); target = (0m, 8m, 0m); } }`,
      );
    const std = loadStdLibsCached().get('std/core/water/presets')!;
    const own = (foam: number) =>
      std.replace(/foam_strength = [\d.]+;/g, `foam_strength = ${foam};`);
    write('own.ashfox', own(0.123));
    world('bay');
    const named = (from: string, field = 'water = own;') => `import "${from}" as own; ${field}`;
    world('coast', named('./own.ashfox'));
    const build = async (name: string, noCache = false) => {
      const snapshot = readSnapshot(join(root, `a/${name}.ashfox`));
      const built = await buildRegionalWorld(snapshot, 'test', undefined, { noCache });
      const { path } = readIndex(built.directory).header.scene;
      // The reader of the Three.js SDK.
      const { water } = readRegionalScene(readFileSync(join(built.directory, path)));
      return { generation: built.generation, foam: water.map((body) => body.foamStrength) };
    };
    const coast = await build('coast');
    const bay = await build('bay');
    assert.deepEqual(coast.foam, [0.123, 0.123, 0.123, 0.123]);
    assert.ok(!bay.foam.includes(0.123));
    // The other order, each world alone, without the cache.
    assert.deepEqual([await build('bay', true), await build('coast', true)], [bay, coast]);
    write('own.ashfox', own(0.321));
    assert.deepEqual(await build('bay'), bay);
    const edited = await build('coast');
    assert.notEqual(edited.generation, coast.generation);
    assert.deepEqual(edited.foam, [0.321, 0.321, 0.321, 0.321]);
    for (const [extra, source, reason] of [
      [named('./own.ashfox', 'water = sea;'), std, /world\.water names .*sea/],
      [named('./gone.ashfox'), std, /missing-source".*gone.*"line":1/],
      [named('p/hidden'), std, /p\/hidden/],
      [named('./kit.ashfox'), std, /water derivation rules/],
      [named('./own.ashfox'), std.replace('clarity', 'murk'), /murk/],
      [named('./own.ashfox'), std.replace('derive = [', 'derive = [lake, lake, '), /lake/],
      [named('./own.ashfox'), std.replace('derive = [ocean];', ''), /derives ocean/],
    ] as const) {
      write('own.ashfox', source);
      world('coast', extra);
      await assert.rejects(build('coast'), (error: Error & { diagnostics?: unknown }) => {
        const told = error.message + JSON.stringify(error.diagnostics);
        return reason.test(told);
      });
    }
  });

/** A map that says which keys were asked of it; to walk it is to read all of it. */
const spied = <V>(map: ReadonlyMap<string, V>, asked: (key: string) => void) =>
  new (class extends Map<string, V> {
    override get size() {
      return map.size;
    }
    override get = (key: string) => (asked(key), map.get(key));
    override [Symbol.iterator] = () => (asked('*'), map[Symbol.iterator]());
  })();

/** Cutting and building a finest tile reads nothing that its name does not hold. */
const reaches = () =>
  withDelivery(async (root) => {
    const { world } = deliveryWorld(COMPACT, COMPACT_KIT);
    const { plan, scene } = world;
    const { context } = buildContext(world.input, plan, world.surfaces, scene.file.atmosphere);
    const read = new Set<string>();
    const note = (name: string) => (key: string) => read.add(`${name} ${key}`);
    const watch = <T extends object>(value: T, name: string, maps: Partial<T>) =>
      new Proxy(value, {
        get: (target, property) => (
          read.add(`${name} ${String(property)}`),
          Reflect.get(property in maps ? maps : target, property)
        ),
      });
    const { field } = plan;
    const bounds = normalizeTerrain(plan.terrain);
    const side = bounds.tileBlocks;
    const tileOf = (cell: string) =>
      cell
        .split(',')
        .map((at) => Math.floor(Number(at) / side))
        .join(',');
    const seen = watch(plan, 'plan', {
      tiles: spied(plan.tiles, note('slice')),
      field: watch(field, 'graded', {
        tiles: spied(field.tiles, note('field')),
        protectedRock: spied(field.protectedRock, note('slice')),
        water: spied(field.water, (cell) => read.add(`field ${tileOf(cell)}`)),
      }),
    });
    const reach = delivery.leafReach(plan);
    const files = delivery.contextReach(context);
    const exterior = exteriorOf(seen, context);
    const solids = spied(context.solids, note('solid'));
    for (let tz = bounds.minTz - 1; tz <= bounds.maxTz; tz += 1) {
      for (let tx = bounds.minTx - 1; tx <= bounds.maxTx; tx += 1) {
        read.clear();
        const slice = (x: number, z: number) =>
          inBounds(bounds, 0, x, z)
            ? sliceOf(regionalTile(seen, { tx: x, tz: z }), context)
            : exterior.slice(x, z);
        const input = cutLeaf([tx, tz], slice, context);
        delivery.runRegionalJob({ kind: 'leaf', input }, { ...context, solids });
        const held = new Set([
          ...reach.partsOf(tx, tz).map(({ name }) => name),
          ...Object.keys(reach.everywhere).flatMap((key) => [`plan ${key}`, `graded ${key}`]),
          ...[...reach.packsOf(tx, tz), ...files.anywhere].map((id) => `solid ${id}`),
          ...['tiles', 'field'].map((key) => `plan ${key}`),
          ...['tiles', 'water', 'protectedRock'].map((key) => `graded ${key}`),
        ]);
        assert.deepEqual(
          [...read].filter((item) => !held.has(item)),
          [],
          `tile ${tx},${tz}`,
        );
      }
    }
    // A tile's only graded row, and its removal, both change what a diagonal neighbour reads.
    const parts = (tiles: typeof field.tiles) =>
      JSON.stringify(
        delivery
          .leafReach({ ...plan, field: { ...field, tiles } })
          .partsOf(1, 1)
          .map(({ read }) => read()),
        (_, value: unknown) => (value instanceof Map ? [...value] : value),
      );
    assert.notEqual(parts(new Map([['0,0', new Map([[0, 5]])]])), parts(new Map()));

    // A parent is kept by its rim, its children in order and what every tile shares.
    let built = 0;
    const pool = {
      size: 1,
      close: async () => {},
      run: async () => {
        built += 1;
        const tile = {
          columns: {},
          lights: [],
          sidecars: [],
          errorTicks: 0,
          glb: new Uint8Array(1),
        };
        return tile as never;
      },
    };
    const kept = createDiskCache(root, 'test', { cacheDir: join(realpathSync(root), 'parents') });
    const ask = async (rim: number, order: number[], sun = context.sun) => {
      const tiles = cachedTiles(regionalCache(kept), { ...context, sun }, plan, pool);
      const children = order.map((at) => ({ columns: { at }, lights: [], errorTicks: 0 }));
      const job = { kind: 'parent', level: 1, x: 0, z: 0, rim: { rim }, children };
      await tiles.run(job as never);
      return built;
    };
    const dim = { ...context.sun, rgb: [0, 0, 0] as const };
    assert.deepEqual(
      [
        await ask(0, [1, 2]),
        await ask(0, [1, 2]),
        await ask(1, [1, 2]),
        await ask(0, [2, 1]),
        await ask(0, [1, 2], dim),
      ],
      [1, 1, 2, 3, 4],
    );
  });

/** A compiled structure is kept until something its compile reads changes. */
const solves = () =>
  withDelivery(async (dir) => {
    const root = realpathSync(dir);
    mkdirSync(join(root, 'a'));
    const write = (name: string, text: string) =>
      writeFileSync(join(root, `a/${name}.ashfox`), text);
    const names = ['a', 'b', 'm1', 'm2', 'm3'];
    const modules = names.map((name) => ({ subpath: `./${name}`, path: `${name}.ashfox` }));
    writeFileSync(join(root, '.ashfoxworkspace'), regionalWorkspaceConfig(modules, []));
    const prefab = (module: string, imports: string, body: string) =>
      write(
        module,
        `ashfox 1 module ${module} { ${imports}
          export prefab Post { ${body} } }`,
      );
    const shared = (block: string) =>
      prefab(
        'm3',
        `import "std/structure/block/solids" as solids; palette { top = solids.block_${block}; }`,
        'set { at = (0b, 0b, 0b); block = top; }',
      );
    const house = (name: string, imports: string, places: string, height = 2) =>
      write(
        name,
        `ashfox 1 structure ${name} { import "std/structure/block/solids" as solids; ${imports}
          size = (3b, 5b, 3b); palette { wall = solids.block_oak_planks; }
          box { from = (0b, 0b, 0b); to = (2b, ${height}b, 2b); block = wall; } ${places} }`,
      );
    const both = ['m1', 'm2'].map((m) => `import "./${m}.ashfox" as ${m};`).join(' ');
    const places = ['m1', 'm2']
      .map((m, at) => `place ${m}.Post { at = (${2 * at}b, 4b, 0b); rotate = 0; }`)
      .join(' ');
    for (const m of ['m1', 'm2'])
      prefab(m, 'import "./m3.ashfox" as s;', 'place s.Post { at = (0b, 0b, 0b); rotate = 0; }');
    shared('bricks');
    house('a', both, places);
    house('b', '', '');
    const cache = createDiskCache(root, 'test', { cacheDir: join(root, 'kept') });
    const compiled = () => {
      const { solved, stats } = regionalCache(cache);
      const snapshot = readSnapshot(join(root, '.ashfoxworkspace'));
      const source = regionalSourceOf(snapshot, 'a/a.ashfox');
      const { gridOf } = openWorkspace({ ...source, solved });
      for (const name of ['a', 'b']) gridOf(`a/${name}.ashfox`);
      return [stats.structure.misses, stats.structure.hits];
    };
    assert.deepEqual(compiled(), [2, 0]);
    assert.deepEqual(compiled(), [0, 2]);
    shared('stone_bricks');
    assert.deepEqual(compiled(), [1, 1], 'a module behind two imports');
    house('b', '', '', 3);
    assert.deepEqual(compiled(), [1, 1], 'a parameter');
    house('a', both, places, 3);
    assert.deepEqual(compiled(), [1, 1], 'its own size');
    for (const name of readdirSync(cache.directory)) {
      const file = join(cache.directory, name);
      writeFileSync(file, readFileSync(file).subarray(0, statSync(file).size - 1));
    }
    assert.deepEqual(compiled(), [2, 0], 'cut entries');
  });

registerTest(
  withDelivery(async (root) => {
    // The same fireplace is installed in the hall and available for new placements.
    const placeable = [virtualLibraryLogicalPath('std/asset/furniture/fireplace')];
    const { world } = deliveryWorld(COMPACT, COMPACT_KIT);
    const shared = await publishRegional(root, delivery.writeRegional({ ...world, placeable }));
    const { archetypes } = readIndex(shared.directory).header;
    assert.equal(archetypes.filter(({ id }) => id === 'fireplace').length, 1);
  })
    .then(ownWater)
    .then(reaches)
    .then(solves)
    .then(() => workspace('reuse')),
);
