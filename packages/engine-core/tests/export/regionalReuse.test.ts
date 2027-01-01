import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildRegionalWorld } from '../../../asset-build/src/node/regionalBuild';
import { readSnapshot } from '../../../asset-build/src/node/snapshot';
import { publishRegional } from '../../../asset-build/src/bundle/regional/publish';
import * as delivery from '../../src/export/targets/gltf/world/regional';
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
    .then(() => workspace('reuse')),
);
