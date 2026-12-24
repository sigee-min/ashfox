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
const FILES = {
  '.ashfoxworkspace': JSON.stringify(
    workspaceConfig(
      'coves',
      [pkgSpec('worlds', 'assets/worlds', ['coves'], [{ subpath: './kit', path: 'kit.ashfox' }])],
      { exports: [exportSpec('world', 'worlds', 'coves', 'glb')] },
    ),
  ),
  'assets/worlds/kit.ashfox': KIT,
  'assets/worlds/coves.ashfox': WORLD,
};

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
};

withTempDir('ashfox-worldshot-', run).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
