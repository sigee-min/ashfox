import './groupedcamera';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { buildRegionalWorld, readSnapshot } from '@ashfox/asset-build';
import { readRenderControls } from '@ashfox/render-core/observation/contract';
import {
  exportSpec,
  pkgSpec,
  withTempDir,
  workspaceConfig,
  writeFiles,
} from '../../../../packages/asset-build/tests/integration/support/workspace';
import { CLI_BIN, commandOutput } from './support/observecheck';
import { inspect } from '../../src/observe/inspect';
import { prepareObservation, readObservationFileSnapshot } from '../../src/observe/prepare';
import { resolveWorldViewCamera } from '../../src/observe/worldView';

const KIT = `ashfox 1 module kit { import "std/world/surface/terrain" as ground;
  export terrain land { base = 7m; relief = 2m; sea = 0m; top = ground.GrassTopSurface; } }`;
const WORLD = `ashfox 1 world coves { import "./kit.ashfox" as k; seed = 7; block = 1m;
  eye_above = 32m; travel = (192m, 128m); projection_scale = 76;
  terrain ground { preset = k.land; size = (192m, 128m); }
  preview lifted { camera = perspective; at = (40m, 30m, 50m); target = (0m, 8m, 0m); size = (96, 64); camera { ev_compensation = 0.25; } }
  preview map { camera = top; size = (96, 64); }
}`;
/** The workspace of the one world, with the modules its package declares. */
const workspace = (...modules: string[]) =>
  JSON.stringify(
    workspaceConfig(
      'coves',
      [
        pkgSpec(
          'worlds',
          'assets/worlds',
          ['coves'],
          modules.map((name) => ({ subpath: `./${name}`, path: `${name}.ashfox` })),
        ),
      ],
      { exports: [exportSpec('world', 'worlds', 'coves', 'glb')] },
    ),
  );
const FILES = {
  '.ashfoxworkspace': workspace('kit'),
  'assets/worlds/kit.ashfox': KIT,
  'assets/worlds/coves.ashfox': WORLD,
};

// The refusal rows build their world six times and read no pixel: the ground beyond the bounds is
// left out.
const UNSEEN = WORLD.replace('projection_scale = 76', 'projection_scale = 1').replace(
  ' size = (96, 64); camera {',
  ' camera {',
);

/** The corners of the world, on the screen of a capture camera. */
const framed = (
  { min, max }: { readonly min: readonly number[]; readonly max: readonly number[] },
  { camPos, lookAt, resolvedCamera }: ReturnType<typeof resolveWorldViewCamera>,
  aspect: number,
): THREE.Vector3[] => {
  // The far plane of the runtime: six times the longer side of the world.
  const far = 6 * Math.max(max[0]! - min[0]!, max[2]! - min[2]!);
  const camera = new THREE.PerspectiveCamera(resolvedCamera.fov, aspect, 0.25, far);
  camera.position.set(...camPos);
  camera.lookAt(...lookAt);
  camera.updateMatrixWorld(true);
  return [min[0]!, max[0]!].flatMap((x) =>
    [min[2]!, max[2]!].map((z) => new THREE.Vector3(x, max[1]!, z).project(camera)),
  );
};

const run = async (root: string): Promise<void> => {
  writeFiles(root, FILES);
  const file = path.join(root, 'assets/worlds/coves.ashfox');
  const snapshot = readObservationFileSnapshot(file);
  const views = ['default', 'lifted', 'map'] as const;
  await assert.rejects(prepareObservation(snapshot, { previewViews: ['default', 'nope'] }), {
    code: 'observe.view',
  });

  // An observation publishes exactly what a build of the world writes.
  const asset = structuredClone(await prepareObservation(snapshot, { previewViews: views }));
  const { files, facts, selections } = asset.worldView!;
  const built = await buildRegionalWorld(readSnapshot(file), 'worldshot', undefined, {
    noCache: true,
  });
  const output = path.resolve(built.directory, '../..');
  for (const [name, bytes] of files) {
    assert.ok(fs.readFileSync(path.join(output, name)).equals(bytes), name);
  }
  assert.equal(facts.generation, built.generation);
  const { stats } = (await inspect(asset)) as { stats: typeof facts };
  assert.equal(stats.generation, built.generation);
  const { min, max } = stats.extent;
  assert.deepEqual([min[0], min[2], max[0], max[2]], [-128, -64, 128, 64]);
  // Eight tiles inside the bounds and the bare ring around them.
  assert.ok(stats.levels[0]!.tiles === 32 && stats.levels[0]!.triangles > 0);
  assert.ok(stats.sectionBytes.mesh! > 0 && stats.arrays.terrain!.layers > 0);

  // Named views carry the authored lens; a capture override changes them and not the world.
  const exposure = (name: string, prepared = selections) =>
    prepared.get(name)!.view.resolvedCamera!.exposure.targetEv;
  assert.equal(exposure('lifted'), exposure('default') + 0.25);
  const overridden = await prepareObservation(snapshot, {
    previewViews: ['lifted'],
    controls: readRenderControls({ cameraSet: ['ev=-0.5'] }),
  });
  assert.notEqual(exposure('lifted', overridden.worldView!.selections), exposure('lifted'));
  assert.equal(overridden.worldView!.facts.generation, built.generation);

  // The top view holds the whole area in a wide and a tall picture; the orbit stands above all.
  for (const [width, height] of [
    [96, 64],
    [64, 96],
  ] as const) {
    const top = { ...selections.get('map')!.view, width, height };
    const camera = resolveWorldViewCamera(facts.extent, top);
    for (const { x, y, z } of framed(facts.extent, camera, width / height)) {
      assert.ok(Math.abs(x) <= 1 && Math.abs(y) <= 1 && z < 1, `${x}, ${y}, ${z}`);
    }
  }
  const orbit = resolveWorldViewCamera(facts.extent, selections.get('default')!.view);
  assert.ok(orbit.camPos[1] > facts.extent.max[1]);

  // A limit passed by, here the draws of one tile: exit 3, and no pointer is named or moved. The
  // workspace is what the showcase build compiles, the file is what an author builds.
  const names = [...Array(17).keys()];
  const crowded: Record<string, string> = {
    '.ashfoxworkspace': workspace('kit', ...names.map((n) => `p${n}`)),
    'assets/worlds/kit.ashfox': `${KIT.slice(0, -1)} ${names
      .map((n) => `export prop p${n} = "./p${n}.ashfox";`)
      .join(' ')} }`,
    'assets/worlds/coves.ashfox': `${UNSEEN.slice(0, -1)} zone camp { on = ground; scale = small;
      density = 0.4; size = (24b, 24b); at = (16b, 16b); frame = terrain; }
      ${names.map((n) => `populate p${n} { in = camp; use = k.p${n}; count = 1; }`).join(' ')} }`,
  };
  for (const n of names)
    crowded[`assets/worlds/p${n}.ashfox`] = `ashfox 1 structure p${n} {
      import "std/structure/block/solids" as solids; size = (1b, 1b, 1b);
      palette { one = solids.block_oak_planks; } set { at = (0b, 0b, 0b); block = one; } }`;
  const build = async (target: string) => {
    const out = await commandOutput(['build', target, '--json'], { executable: CLI_BIN });
    return { status: out.status, ...JSON.parse(String(out.stdout)) };
  };
  const pointers = (under: string) =>
    fs
      .readdirSync(under, { recursive: true, encoding: 'utf8' })
      .filter((name) => name.endsWith('current.json'))
      .sort()
      .map((name) => `${name} ${fs.readFileSync(path.join(under, name), 'utf8')}`);
  // Each target has its own directories, so that both run at once.
  const refuses = async (target: string, at: number): Promise<void> => {
    const [built, fresh] = ['built', 'fresh'].map((name) =>
      path.join(root, `${name}-${at}`, target),
    );
    const [held, empty] = [built!, fresh!].map((file) => file.slice(0, -target.length));
    const open = { ...FILES, 'assets/worlds/coves.ashfox': UNSEEN };
    writeFiles(held!, open);
    const made = await build(built!);
    assert.equal(made.status, 0, JSON.stringify(made));
    const before = pointers(held!);
    assert.ok(before.length > 0, target);
    writeFiles(held!, crowded);
    writeFiles(empty!, { ...open, ...crowded });
    for (const file of [built!, fresh!]) {
      const refused = await build(file);
      assert.equal(refused.status, 3, JSON.stringify(refused));
      assert.equal(refused.diagnostics[0].code, 'quality.gate');
      assert.match(refused.diagnostics[0].message, /draws \d+ times/);
    }
    assert.deepEqual(pointers(held!), before);
    assert.deepEqual(pointers(empty!), []);
    for (const directory of [held!, empty!]) fs.rmSync(directory, { recursive: true });
  };
  await Promise.all(['.ashfoxworkspace', 'assets/worlds/coves.ashfox'].map(refuses));
};

withTempDir('ashfox-worldshot-', run).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
