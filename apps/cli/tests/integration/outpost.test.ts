import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Mesh, Object3D, InstancedMesh } from 'three';
import {
  assertUnityEntryKeys,
  createFileLoader,
  fileFetch,
  loadThreeSdk,
  THREE,
  unityFields,
  withRealPack,
} from './support/sdkreal';
import { writeFiles } from './support/observecheck';

const root = path.resolve(__dirname, './support/fixtures/harbor');
const sources = fs
  .readdirSync(root, { recursive: true, encoding: 'utf8' })
  .filter((file) => file.endsWith('.ashfox'))
  .sort()
  .map((file) => ({ file, source: fs.readFileSync(path.join(root, file), 'utf8') }));

const identities = new Set<string>();
const counts = new Map<string, number>();
for (const { source } of sources) {
  const unit = /^ashfox 1\s+(model|world|structure|sprite) (\w+)/.exec(source);
  if (unit) identities.add(unit[2]!);
  for (const [, , schema] of source.matchAll(/export design (\w+)\s*:\s*(\w+)/g)) {
    counts.set(schema!, (counts.get(schema!) ?? 0) + 1);
  }
  for (const [, id, label] of source.matchAll(/export \w+ (\w+)|(?:label|tiles) = \[?(\w+)/g))
    identities.add((id ?? label)!);
  assert.doesNotMatch(source, /\bminecraft\b/);
}
const EXPECTED_COUNTS = {
  settlement_theme: 1,
  road_profile: 1,
  dressing_kit: 2,
  biome: 1,
  flora: 5,
  tree_species: 1,
  room_program: 2,
  arrangement: 1,
  resident: 2,
  vehicle: 1,
  ambience_preset: 1,
  weather_preset: 1,
  look_preset: 1,
  asset_ref: 6,
};
for (const [key, count] of Object.entries(EXPECTED_COUNTS))
  assert.equal(counts.get(key), count, key);

type Entry = { kind: string; id: string; meta: string; model: string; files: { path: string }[] };
type Identity = (text: string) => string;

const workspace = (replace: Identity) => {
  const files = sources.map(({ file, source }) => ({
    file: replace(file),
    source: replace(source),
  }));
  const config = replace(fs.readFileSync(path.join(root, '.ashfoxworkspace'), 'utf8'));
  const targets: { name: string; entry: { packageName: string } }[] = JSON.parse(config).exports;
  return {
    assets: targets.map(({ name, entry }) => {
      const kind = entry.packageName.slice(0, -1);
      return { kind, id: kind + '.' + name, source: name, path: entry.packageName + '/' + name };
    }),
    materialize(dir: string) {
      writeFiles(dir, {
        ...Object.fromEntries(files.map(({ file, source }) => [file, source])),
        '.ashfoxworkspace': config,
      });
      return path.join(dir, '.ashfoxworkspace');
    },
  };
};

// Greedy voxel meshing can split a planar wall at different material seams.
// Cancel shared edges per oriented plane. Signed endpoints along each axis
// also cancel an extra subdivision on a straight edge, preserving holes.
type Point = readonly number[];
const surfaceSignature = (mesh: Mesh) => {
  const position = mesh.geometry.getAttribute('position');
  const indices = mesh.geometry.index;
  const points = Array.from({ length: position.count }, (_, i) => [
    position.getX(i),
    position.getY(i),
    position.getZ(i),
  ]);
  const point = (i: number) => points[indices ? indices.getX(i) : i]!;
  const edges = new Map<string, number>();
  const add = (key: string, delta: number) => {
    const count = (edges.get(key) ?? 0) + delta;
    if (count) edges.set(key, count);
    else edges.delete(key);
  };
  const edge = (plane: string, a: Point, b: Point) => {
    const axis = a.findIndex((v, i) => v !== b[i]);
    if (axis < 0) return;
    if (a.every((v, i) => i === axis || v === b[i])) {
      add(plane + ':' + axis + ':' + a, 1);
      add(plane + ':' + axis + ':' + b, -1);
    } else {
      const forward = a[axis]! < b[axis]!;
      add(plane + ':' + (forward ? [a, b] : [b, a]).join(';'), forward ? 1 : -1);
    }
  };
  for (let i = 0; i < (indices?.count ?? position.count); i += 3) {
    const a = point(i),
      b = point(i + 1),
      c = point(i + 2);
    const axis = a.findIndex((v, j) => v === b[j] && v === c[j]);
    if (axis < 0) {
      add(
        [
          [a, b, c],
          [b, c, a],
          [c, a, b],
        ]
          .map((face) => face.join(';'))
          .sort()[0]!,
        1,
      );
      continue;
    }
    const u = (axis + 1) % 3,
      v = (axis + 2) % 3;
    const normal = (b[u]! - a[u]!) * (c[v]! - a[v]!) - (b[v]! - a[v]!) * (c[u]! - a[u]!);
    const plane = axis + ':' + Math.sign(normal);
    edge(plane, a, b);
    edge(plane, b, c);
    edge(plane, c, a);
  }
  return [...edges]
    .map(([key, count]) => key + '=' + count)
    .sort()
    .join('|');
};

// Compare decoded mesh data, including node and instance transforms. File order,
// node names, atlas indices and JSON metadata can change with the identifiers.
const sceneHash = (scene: Object3D, file: string) => {
  scene.updateMatrixWorld(true);
  const meshes: string[] = [];
  scene.traverse((node: Object3D) => {
    const mesh = node as Mesh;
    if (!mesh.isMesh) return;
    const hash = createHash('sha256').update(JSON.stringify(mesh.matrixWorld.elements));
    const signature = surfaceSignature(mesh);
    assert.ok(signature, file);
    hash.update(signature);
    if ('instanceMatrix' in node) {
      const instances = node as InstancedMesh;
      assert.ok(instances.count > 0, file);
      const matrices = Array.from({ length: instances.count }, (_, i) =>
        instances.instanceMatrix.array.slice(16 * i, 16 * i + 16).join(','),
      );
      hash.update(matrices.sort().join('|'));
    }
    meshes.push(hash.digest('hex'));
  });
  assert.ok(meshes.length, file);
  return createHash('sha256').update(meshes.sort().join(',')).digest('hex');
};
const geometry = async (dir: string, files: string[], reverse: Identity) => {
  const loader = createFileLoader();
  loader.setMeshoptDecoder(
    require('three/examples/jsm/libs/meshopt_decoder.module.js').MeshoptDecoder,
  );
  const hashes: string[] = [];
  const textures = new Map<string, string[]>();
  for (const file of files.filter((p) => p.endsWith('.glb'))) {
    const { scene, parser } = await loader.loadAsync(path.join(dir, file));
    for (const image of parser.json.images ?? []) {
      if (!image.uri) continue;
      const target = path.posix.join(path.posix.dirname(file), image.uri);
      assert.ok(files.includes(target), target);
      if (target.startsWith('textures/')) {
        const slots = textures.get(target) ?? [];
        slots.push(reverse(file));
        textures.set(target, slots);
      }
    }
    const hash = sceneHash(scene, file);
    hashes.push(reverse(file) + ':' + hash);
    if (reverse(file) === 'structures/beacon_hall/beacon_hall.glb') {
      scene.position.x += 1;
      assert.notEqual(
        sceneHash(scene, file),
        hash,
        'moving the beacon_hall must change its geometry',
      );
    }
  }
  // Shared PNG paths are hashes of atlas bytes. Identify each by all of its
  // consumers, preserving reference multiplicity and sharing across GLBs.
  const inventory = files.map((file) => {
    if (!file.startsWith('textures/')) return reverse(file);
    const digest = createHash('sha256')
      .update(fs.readFileSync(path.join(dir, file)))
      .digest('hex');
    assert.equal(file, 'textures/' + digest.slice(0, 12) + '.png');
    const slots = textures.get(file);
    assert.ok(slots, file);
    return 'textures/' + slots.sort().join('|');
  });
  return { files: inventory.sort(), geometry: hashes.sort() };
};

const inventory = (entries: Entry[], reverse: Identity) =>
  entries
    .map(({ kind, id, model, meta, files }) => ({
      kind,
      id: reverse(id),
      model: model && reverse(model),
      meta: meta && reverse(meta),
      files: files.map((f) => reverse(f.path)).sort(),
    }))
    .sort((a, b) => a.id.localeCompare(b.id));

const assertFlock = (flocks: { model?: string }[], replace: Identity) =>
  assert.deepEqual(
    flocks.map((f) => f.model),
    [replace('gull_drone')],
  );

const verify = async (replace: Identity, reverse: Identity) => {
  const project = workspace(replace);
  let result:
    | (Awaited<ReturnType<typeof geometry>> & {
        assets: ReturnType<typeof inventory>;
        structure: unknown;
      })
    | undefined;
  await withRealPack(project, async (dir, sdk, manifest) => {
    const entries: Entry[] = manifest.assets;
    const files = fs
      .readdirSync(dir, { recursive: true, encoding: 'utf8' })
      .filter((file) => fs.statSync(path.join(dir, file)).isFile());
    assert.equal(entries.filter((e) => e.kind === 'model').length, 10);
    for (const asset of project.assets) {
      const entry = entries.find((e) => e.id === asset.id);
      assert.equal(entry?.kind, asset.kind, asset.id);
      if (asset.kind !== 'world')
        assert.equal(entry?.model, asset.path + '/' + asset.source + '.glb');
    }
    for (const entry of entries)
      for (const file of entry.files) assert.ok(files.includes(file.path), file.path);
    const cs = fs.readFileSync(path.join(sdk, 'AshfoxRuntime.cs'), 'utf8');
    const gd = fs.readFileSync(path.join(sdk, 'ashfox_runtime.gd'), 'utf8');
    const fields = unityFields(cs, 'AshfoxAssetEntry');
    for (const entry of entries) assertUnityEntryKeys(fields, entry.kind, { ...entry });
    const meta = (kind: string) =>
      JSON.parse(
        fs.readFileSync(path.join(dir, entries.find((e) => e.kind === kind)!.meta), 'utf8'),
      );
    const world = meta('world');
    const structure = meta('structure');
    assert.equal(structure.interiors.length, 2);
    for (const room of structure.interiors) {
      assert.equal(
        room.hooks.filter((hook: { kind: string }) => hook.kind === 'station').length,
        3,
        room.room_id,
      );
    }
    const worldDir = 'worlds/' + replace('beacon_cove') + '/';
    for (const name of [
      'chunks/c_0_0',
      'chunks/c_0_1',
      'chunks/c_1_0',
      'chunks/c_1_1',
      'world_horizon',
      'npcs/harbor_medic',
      'npcs/harbor_pilot',
      'npcs/dock_skiff',
      'npcs/gull_drone',
    ]) {
      assert.ok(files.includes(worldDir + replace(name) + '.glb'), name);
    }
    const manifestFields = unityFields(cs, 'AshfoxWorldManifest');
    const wire = JSON.parse(gd.match(/const MANIFEST := (\{.*\})/)![1]!);
    for (const [key, rule] of Object.entries(wire)) {
      if (!Array.isArray(rule) || !rule[1]) continue;
      assert.ok(key in world, key);
      assert.ok(cs.includes('("' + key + '", "' + rule[0] + '", true,'), key);
    }
    for (const key of manifestFields) {
      if (key === 'canopyFile' && wire[key][1] === false) continue;
      assert.ok(key in world, key);
    }
    for (const [, key] of gd.matchAll(/manifest\.get\("(\w+)"/g)) assert.ok(key! in world, key);
    assert.match(gd, /AshfoxGameWire\.manifest_error\(parsed\)/);
    const flocks = world.worldState.life.flocks;
    assertFlock(flocks, replace);
    assert.throws(
      () =>
        assertFlock(
          flocks.map(() => ({})),
          replace,
        ),
      assert.AssertionError,
    );
    assert.deepEqual(
      [...world.worldState.life.residentModels].sort(),
      ['harbor_medic', 'harbor_pilot'].map(replace).sort(),
    );
    assert.ok(
      world.worldState.life.vehicles.some(
        (v: { model: string }) => v.model === replace('dock_skiff'),
      ),
    );
    assert.ok(
      world.worldState.weatherPresets.some(
        (v: { preset: string }) => v.preset === replace('seamist'),
      ),
    );
    assert.ok(entries.some((e) => e.id === 'ambience/signal/' + replace('tide_hum')));
    const runtime = loadThreeSdk(sdk)({
      scene: new THREE.Scene(),
      manifestUrl: path.join(dir, 'manifest.json'),
      fetchFn: fileFetch,
      loader: createFileLoader(),
    });
    try {
      const loaded = await runtime.loadWorld(replace('beacon_cove'));
      assert.equal(loaded.manifest.chunks.length, 4);
      assert.ok(loaded.horizon.children.length);
      for (const entry of entries.filter((e) => e.kind === 'model' || e.kind === 'structure')) {
        const actor = await runtime.spawn(entry.id, { world: loaded });
        assert.ok(actor, entry.id);
        actor.dispose();
      }
      loaded.dispose();
    } finally {
      runtime.dispose();
    }
    result = {
      ...(await geometry(dir, files, reverse)),
      assets: inventory(entries, reverse),
      structure: JSON.parse(reverse(JSON.stringify(structure))),
    };
  });
  assert.ok(result);
  return result;
};

const substitute =
  (names: Map<string, string>): Identity =>
  (text) =>
    text.replace(/\b\w+\b/g, (id) => names.get(id) ?? id);

const run = async () => {
  const original = await verify(String, String);
  const names = new Map([...identities].map((id) => [id, 'x' + randomBytes(8).toString('hex')]));
  const reverse = new Map([...names].map(([k, v]) => [v, k]));
  assert.equal(reverse.size, identities.size);
  const renamed = await verify(substitute(names), substitute(reverse));
  assert.deepEqual(renamed, original);
  console.log('Harbor fixture original and rename matched', {
    identities: names.size,
    files: original.files.length,
    assets: original.assets.length,
    glbs: original.geometry.length,
  });
};
run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
