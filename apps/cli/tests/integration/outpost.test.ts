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

const root = path.resolve(__dirname, '../../../../docs/showcase/outpost');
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
  for (const [, id, schema] of source.matchAll(/export design (\w+)\s*:\s*(\w+)/g)) {
    identities.add(id!);
    counts.set(schema!, (counts.get(schema!) ?? 0) + 1);
  }
  for (const [, id] of source.matchAll(
    /export (?:design|voice|surface|resource|skeleton|style) (\w+)/g,
  ))
    identities.add(id!);
  assert.doesNotMatch(source, /\bminecraft\b/);
}
for (const [key, count] of Object.entries({
  settlement_theme: 1,
  road_profile: 1,
  dressing_kit: 2,
  biome: 1,
  flora: 5,
  tree_species: 1,
  room_program: 2,
  arrangement: 1,
  block: 3,
  resident: 2,
  vehicle: 1,
  ambience_preset: 1,
  weather_preset: 1,
  look_preset: 1,
  asset_ref: 6,
}))
  assert.equal(counts.get(key), count, key);

type Entry = { kind: string; id: string; meta: string; model: string };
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
      for (const { file, source } of files) {
        const target = path.join(dir, file);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, source);
      }
      const cfg = path.join(dir, '.ashfoxworkspace');
      fs.writeFileSync(cfg, config);
      return cfg;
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
const geometry = async (dir: string) => {
  const loader = createFileLoader();
  loader.setMeshoptDecoder(
    require('three/examples/jsm/libs/meshopt_decoder.module.js').MeshoptDecoder,
  );
  const hashes: string[] = [];
  for (const file of fs
    .readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .filter((p) => p.endsWith('.glb'))) {
    const { scene } = await loader.loadAsync(path.join(dir, file));
    scene.updateMatrixWorld(true);
    const meshes: string[] = [];
    scene.traverse((node: Object3D) => {
      const mesh = node as Mesh;
      if (!mesh.isMesh) return;
      const hash = createHash('sha256').update(JSON.stringify(mesh.matrixWorld.elements));
      hash.update(surfaceSignature(mesh));
      if ('instanceMatrix' in node) {
        const instances = node as InstancedMesh;
        const matrices = Array.from({ length: instances.count }, (_, i) =>
          instances.instanceMatrix.array.slice(16 * i, 16 * i + 16).join(','),
        );
        hash.update(matrices.sort().join('|'));
      }
      meshes.push(hash.digest('hex'));
    });
    assert.ok(meshes.length, file);
    hashes.push(
      path.basename(file) +
        ':' +
        createHash('sha256').update(meshes.sort().join(',')).digest('hex'),
    );
  }
  for (const name of ['c_0_0', 'c_0_1', 'c_1_0', 'c_1_1', 'world_horizon'])
    assert.ok(
      hashes.some((hash) => hash.startsWith(name + '.glb:')),
      name,
    );
  return hashes.sort();
};

const verify = async (replace: Identity) => {
  let hashes: string[] = [];
  await withRealPack(workspace(replace), async (dir, sdk, manifest) => {
    const entries: Entry[] = manifest.assets;
    const cs = fs.readFileSync(path.join(sdk, 'AshfoxRuntime.cs'), 'utf8');
    const gd = fs.readFileSync(path.join(sdk, 'ashfox_runtime.gd'), 'utf8');
    const fields = unityFields(cs, 'AshfoxAssetEntry');
    for (const entry of entries) assertUnityEntryKeys(fields, entry.kind, { ...entry });
    const meta = (kind: string) =>
      JSON.parse(
        fs.readFileSync(path.join(dir, entries.find((e) => e.kind === kind)!.meta), 'utf8'),
      );
    const world = meta('world');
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
    assert.deepEqual(
      world.worldState.life.flocks.map((f: { model: string }) => f.model),
      [replace('survey_drone')],
    );
    assert.equal(meta('structure').interiors.length, 2);
    assert.deepEqual(
      [...world.worldState.life.residentModels].sort(),
      ['field_medic', 'probe_pilot'].map(replace).sort(),
    );
    assert.ok(
      world.worldState.life.vehicles.some(
        (v: { model: string }) => v.model === replace('ion_sled'),
      ),
    );
    assert.ok(
      world.worldState.weatherPresets.some((v: { preset: string }) => v.preset === 'dustveil'),
    );
    assert.ok(entries.some((e) => e.id === 'ambience/signal/' + replace('oscillator')));
    const runtime = loadThreeSdk(sdk)({
      scene: new THREE.Scene(),
      manifestUrl: path.join(dir, 'assets.json'),
      fetchFn: fileFetch,
      loader: createFileLoader(),
    });
    try {
      const loaded = await runtime.loadWorld(replace('kepler_relay'));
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
    hashes = await geometry(dir);
  });
  return hashes;
};

const run = async () => {
  const original = await verify((text) => text);
  const names = new Map([...identities].map((id) => [id, 'x' + randomBytes(8).toString('hex')]));
  const renamed = await verify((text) => text.replace(/\b\w+\b/g, (id) => names.get(id) ?? id));
  const reverse = new Map([...names].map(([k, v]) => [v, k]));
  assert.deepEqual(
    renamed.map((file) => file.replace(/^\w+/, (id) => reverse.get(id) ?? id)).sort(),
    original,
  );
};
run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
