import { columnRows, setColumnRow } from '../../src/compiler/world/regions/columnRows';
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
import { openSource, regionalWorkspaceConfig } from '../../../sdk/tests/support/regionalworld';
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
      `ashfox 1 module kit {
    export design ink : surface_texture { size = 16px; seed = 1; ramp = [#557744, #668855];
      layers = [{ kernel = fbm; scale = 4; }]; roughness = { base = 0.9; }; }
    export design top : surface { tiles = [top]; texture = ink; flags = { natural = true; }; }
    export terrain land { base = 7m; relief = 0m; sea = 4m; top = top; } }`,
    );
    // The last pool is lava.
    const pools = ['ocean', 'lake', 'river', 'pond; preset = magma'].map(
      (body, i) => `volume v${i} { op = fill; body = ${body};
      low = (${4 * i - 8}b, 7b, 0b); high = (${4 * i - 6}b, 8b, 2b); }`,
    );
    const worldText = (name: string, extra = '') =>
      `ashfox 1 world ${name} { import "./kit.ashfox" as k; ${extra}
      seed = 1; block = 1m; eye_above = 32m; travel = (16m, 16m); projection_scale = 0.25;
      terrain ground { preset = k.land; size = (16m, 16m); ${pools.join(' ')} }
      preview gate { at = (8m, 16m, 8m); target = (0m, 8m, 0m); } }`;
    const world = (name: string, extra = '') => write(`${name}.ashfox`, worldText(name, extra));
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
    // Without the cache, bay still matches its cached build after coast.
    assert.deepEqual(await build('bay', true), bay);
    write('own.ashfox', own(0.321));
    assert.deepEqual(await build('bay'), bay);
    const edited = await build('coast');
    assert.notEqual(edited.generation, coast.generation);
    assert.deepEqual(edited.foam, [0.321, 0.321, 0.321, 0.321]);
    const base = regionalSourceOf(readSnapshot(join(root, 'a/coast.ashfox')), 'a/coast.ashfox');
    const kept = base.files.filter((f) => f.path !== 'a/own.ashfox' && f.path !== 'a/coast.ashfox');
    const open = (source: string, extra: string) =>
      openSource({
        ...base,
        files: [
          ...kept,
          { path: 'a/own.ashfox', source },
          { path: 'a/coast.ashfox', source: worldText('coast', extra) },
        ],
      }).layOut();
    for (const [extra, source, reason] of [
      [named('./own.ashfox', 'water = sea;'), std, /world\.water names .*sea/],
      [named('./gone.ashfox'), std, /missing-source".*gone.*"line":1/],
      [named('p/hidden'), std, /p\/hidden/],
      [named('./kit.ashfox'), std, /water derivation rules/],
      [named('./own.ashfox'), std.replace('clarity', 'murk'), /murk/],
      [named('./own.ashfox'), std.replace('derive = [', 'derive = [lake, lake, '), /lake/],
      [named('./own.ashfox'), std.replace('derive = [ocean];', ''), /derives ocean/],
    ] as const) {
      assert.throws(
        () => open(source, extra),
        (error: Error & { diagnostics?: unknown }) =>
          reason.test(error.message + JSON.stringify(error.diagnostics)),
      );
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
    const seen = watch(plan, 'plan', {
      tiles: spied(plan.tiles, note('slice')),
      field: watch(field, 'graded', {
        tiles: watch(field.tiles, 'wet', { pages: spied(field.tiles.pages, note('field')) }),
        protectedRock: spied(field.protectedRock, note('slice')),
        water: watch(field.water, 'wet', {
          pages: spied(field.water.pages, note('field')),
        }),
      }),
    });
    const reach = delivery.leafReach(plan);
    const files = delivery.contextReach(context);
    const exterior = exteriorOf(seen, context);
    const solids = spied(context.solids, note('solid'));
    const kinds = new Set<string>();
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
          ...['side', 'rows', 'ids', 'pages'].map((key) => `wet ${key}`),
        ]);
        for (const item of read) kinds.add(item.split(' ')[0]!);
        assert.deepEqual(
          [...read].filter((item) => !held.has(item)),
          [],
          `tile ${tx},${tz}`,
        );
      }
    }
    // Every kind of read was seen, so none of them passes for lack of looking.
    assert.deepEqual([...kinds].sort(), ['field', 'graded', 'plan', 'slice', 'solid', 'wet']);
    // A tile's only graded row, and its removal, both change what a diagonal neighbour reads.
    const parts = (tiles: typeof field.tiles) =>
      JSON.stringify(
        delivery
          .leafReach({ ...plan, field: { ...field, tiles } })
          .partsOf(1, 1)
          .map(({ read }) => read()),
        (_, value: unknown) => (value instanceof Map ? [...value] : value),
      );
    const graded = columnRows<number>(side);
    setColumnRow(graded, 0, 0, 5);
    assert.notEqual(parts(graded), parts(columnRows(side)));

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
    const ask = async (rim: number, order: readonly number[], sun = context.sun) => {
      const tiles = cachedTiles(regionalCache(kept), { ...context, sun }, plan, pool);
      const children = order.map((at) => ({ columns: { at }, lights: [], errorTicks: 0 }));
      const job = { kind: 'parent', level: 1, x: 0, z: 0, rim: { rim }, children };
      await tiles.run(job as never);
      return built;
    };
    const dim = { ...context.sun, rgb: [0, 0, 0] as const };
    // Each row: a parent's rim, child order and shared light, and the parents built so far.
    for (const [rim, order, sun, count] of [
      [0, [1, 2], context.sun, 1],
      [0, [1, 2], context.sun, 1],
      [1, [1, 2], context.sun, 2],
      [0, [2, 1], context.sun, 3],
      [0, [1, 2], dim, 4],
    ] as const)
      assert.equal(await ask(rim, order, sun), count, `${rim} ${order}`);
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
    const solids = 'import "std/structure/block/solids" as solids;';
    const prefab = (module: string, imports: string, block: string) =>
      write(module, `ashfox 1 module ${module} { ${imports} export prefab Post { ${block} } }`);
    const post = 'set { at = (0b, 0b, 0b); block = top; }';
    const shared = (block: string) =>
      prefab('m3', `${solids} palette { top = solids.block_${block}; }`, post);
    const house = (name: string, imports: string, places: string, height = 2) =>
      write(
        name,
        `ashfox 1 structure ${name} { ${solids} ${imports} size = (3b, 5b, 3b);
          palette { wall = solids.block_oak_planks; }
          box { from = (0b, 0b, 0b); to = (2b, ${height}b, 2b); block = wall; } ${places} }`,
      );
    const at = (m: string, x: number, y: number) =>
      `place ${m}.Post { at = (${x}b, ${y}b, 0b); rotate = 0; }`;
    for (const m of ['m1', 'm2']) prefab(m, 'import "./m3.ashfox" as s;', at('s', 0, 0));
    shared('bricks');
    const both = 'import "./m1.ashfox" as m1; import "./m2.ashfox" as m2;';
    house('a', both, at('m1', 0, 4) + at('m2', 2, 4));
    house('b', '', '');
    const cache = createDiskCache(root, 'test', { cacheDir: join(root, 'kept') });
    const cut = () => {
      for (const name of readdirSync(cache.directory)) {
        const file = join(cache.directory, name);
        writeFileSync(file, readFileSync(file).subarray(0, statSync(file).size - 1));
      }
    };
    const base = regionalSourceOf(readSnapshot(join(root, '.ashfoxworkspace')), 'a/a.ashfox');
    const clean: ReturnType<ReturnType<typeof openWorkspace>['gridOf']>[] = [];
    // Each row: an edit, how many structures it compiles again, and which clean grids changed.
    for (const [row, edit, again, dirty] of [
      ['cold', () => {}, 2, [0, 1]],
      ['unchanged', () => {}, 0, []],
      ['a material in a module behind two imports', () => shared('stone_bricks'), 1, [0]],
      ['a parameter', () => house('b', '', '', 3), 1, [1]],
      ['cut entries', cut, 2, []],
    ] as const) {
      edit();
      const source = { ...base, files: readSnapshot(join(root, '.ashfoxworkspace')).files };
      const { solved, stats } = regionalCache(cache);
      const cached = openWorkspace({ ...source, solved });
      const kept = ['a', 'b'].map((name) => cached.gridOf(`a/${name}.ashfox`));
      if (dirty.length) {
        const fresh = openWorkspace({ ...source, solved: undefined });
        for (const index of dirty) clean[index] = fresh.gridOf(`a/${index ? 'b' : 'a'}.ashfox`);
      }
      assert.deepEqual([stats.structure.misses, kept], [again, clean], row);
    }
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
