import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  actorFiles,
  streetConfig,
} from '../../../../../packages/engine-core/tests/support/streetModels';
import { testModelWorkspace } from '../../../../../packages/engine-core/tests/support/propbundle';
import { WORLD_VEHICLE_MODELS } from '../../../../../packages/engine-core/tests/support/propmodel';
import { readBlock } from '../../../../../packages/engine-core/tests/support/highrise';
import { STUB_SIZES } from '../../../../../packages/engine-core/tests/support/towerproxy';
import { streetFile } from './worldgates';
import { captureWorldFrames, declaredWorldShot, type WorldShot } from './worldcapture';

import { decodePngBytesRgba, type WorldGltfBundle, type WorldProduct } from '@ashfox/engine-core';
import { readWorldManifest } from '../../../../../packages/library/sdk/spec/worldManifest';
import {
  bindHorizonTiles,
  LifeWalker,
} from '../../../../../packages/library/sdk/three/adapters/v185';
import { testTreePackage } from '../../../../../packages/engine-core/tests/support/trees';
import {
  plazaAreaM2,
  treeCanopyAreaM2,
  villageTreeSpaceOf,
} from '../../../../../packages/engine-core/src/compiler/world/village/villageTrees';
import { createFileLoader } from './sdkreal';
import { MeshoptDecoder } from 'meshoptimizer';
import { type Mesh, type Group, PerspectiveCamera, Vector3 } from 'three';
import { displayLuma } from './nightgrade';

// Median grade at station 4 is 13.11 m. The two axis views share a 1.7 m eye.
const axis = 'at = (-96, 14.81, -30); target = (0, 19, -30);';
const preview = (name: string, stage: string, pose: string, fov = 62) =>
  `preview ${name} { camera = perspective; ${pose} camera { fov = ${fov}; } stage = ${stage}; weather = clear; size = (720, 450); }`;
const day = 'boulevard_day_axis',
  night = 'boulevard_night_axis',
  walk = 'sidewalk_eye',
  plaza = 'village_plaza_trees';
const previews = [
  preview(day, 'noon', axis),
  preview(night, 'night', axis),
  // Station 28 on the walk band, 11.19 m grade plus 0.18 m curb and 1.7 m eye.
  preview(walk, 'golden_hour', 'at = (-72,13.07,-9.55); target = (0,7.6,-54);', 48),
];
// Assemble the same module variants as highrise.boulevardProbe on the first boulevard.
const wall =
  'streetwall { podiums = [concourse, foyer]; variants = [storey.inset, storey.center, storey.outset]; crown = attic; floors = (20, 40); }';
const cbdFile = (root: string, dressed: boolean) => {
  const name = 'cbd_boulevard';
  const source = fs.readFileSync(
    path.resolve(
      __dirname,
      '../../../../../packages/engine-core/tests/support/cbd_boulevard.ashfox',
    ),
    'utf8',
  );
  const models = testModelWorkspace([...Object.values(WORLD_VEHICLE_MODELS), 'flock_bird']);
  const people = ['npc_commuter_casual', 'npc_commuter_coat', 'npc_commuter_suit'].map((name) => ({
    name,
    path: name + '.ashfox',
  }));
  const buildings = (dressed ? Object.keys(STUB_SIZES) : []).map((id) => {
    const file = 'assets/structures/blocks/' + id + '.ashfox';
    const source = readBlock(file);
    assert.ok(source);
    return {
      path: file,
      // Scope each local palette key to its module. The four isolated highrise fixtures
      // otherwise duplicate an inline palette in a single workspace. Block states stay identical.
      source: source.replace(/\bstone\b/g, id + '_stone'),
      id,
    };
  });
  const imports = [
    ...buildings,
    ...models.entries.filter((e) => e.name === 'flock_bird').map((e) => ({ ...e, id: e.name })),
  ]
    .map((b) => `import "../${b.path.slice(7)}" as ${b.id};`)
    .join('\n');
  const entry = 'assets/worlds/' + name + '.ashfox';
  const composed = source
    .replace('{', '{\n' + imports + '\n')
    .replace(/boulevard \w+ \{/, previews.join('\n') + '\n$&\n' + (dressed ? wall : ''));
  const files = [
    ...models.files,
    ...actorFiles(people),
    ...buildings,
    { path: entry, source: composed },
  ];
  for (const file of files) {
    const dest = path.join(root, file.path);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, file.source);
  }
  fs.writeFileSync(
    path.join(root, '.ashfoxworkspace'),
    JSON.stringify(streetConfig(name, models.cfg, people, buildings)),
  );
  return path.join(root, entry);
};
const districtFile = () => {
  const file = streetFile('district');
  const root = path.resolve(path.dirname(file), '../..');
  // The district declares this scatter import but its village package omits the module.
  const tree = testTreePackage(['english_oak']);
  const oak = tree.files[0]!;
  fs.writeFileSync(path.join(root, oak.path), oak.source);
  const cfg = path.join(root, '.ashfoxworkspace');
  const config = JSON.parse(fs.readFileSync(cfg, 'utf8'));
  const structures = config.packages.find((p: { root: string }) => p.root === tree.package.root);
  structures.manifest.modules.push(...tree.package.manifest.modules);
  fs.writeFileSync(cfg, JSON.stringify(config));
  const v = preview(plaza, 'noon', 'at = (0, 35, 6); target = (-9, 36, -18);');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/}\s*$/, v + '\n}'));
  return file;
};

// Load the emitted horizon independently of the still. Only the tower mesh carries
// scheduled window glow, so terrain and water cannot satisfy this assertion.
const proxyHandoff = async (root: string, bundle: WorldGltfBundle) => {
  const manifest = readWorldManifest(JSON.parse(bundle.manifestJson));
  const file = path.join(root, 'horizon.glb');
  fs.writeFileSync(file, bundle.horizonGlbBytes);
  const loader = createFileLoader();
  loader.setMeshoptDecoder(MeshoptDecoder);
  const { scene }: { scene: Group } = await loader.loadAsync(file);
  const towers: Mesh[] = [];
  scene.traverse((o) => {
    const mesh = o as Mesh;
    if (mesh.isMesh && !Array.isArray(mesh.material) && mesh.material.userData.ashfoxWindowGlow)
      towers.push(mesh);
  });
  assert.equal(towers.length, 1);
  const tower = towers[0]!;
  const tiles = bindHorizonTiles(scene, manifest);
  const keys = manifest.chunks.map((c) => c.cx + '_' + c.cz);
  const visible = (loaded: string[]) => {
    tiles.refresh(new Set(loaded));
    return tower.geometry.drawRange.count;
  };
  try {
    const total = visible([]);
    assert.ok(total > 0 && total === tower.geometry.index?.count);
    const loaded = visible(keys);
    assert.equal(loaded, 0);
    const counts = keys.map((key) => visible(keys.filter((k) => k !== key)));
    assert.equal(
      counts.reduce((a, b) => a + b, 0),
      total,
    );
    const restored = visible([]);
    assert.equal(restored, total);
    return { keys, counts, total, loaded, restored };
  } finally {
    tiles.dispose();
  }
};
const decode = (frame: Buffer) => {
  const image = decodePngBytesRgba(frame);
  assert.ok(image);
  assert.deepEqual([image.width, image.height], [720, 450]);
  return image.rgba;
};
type Pixels = ReturnType<typeof decode>;
const count = (
  p: Pixels,
  x0: number,
  x1: number,
  y0: number,
  y1: number,
  match: (r: number, g: number, b: number, i: number) => boolean,
) => {
  let n = 0;
  for (let y = Math.max(0, y0); y < Math.min(450, y1); y++)
    for (let x = Math.max(0, x0); x < Math.min(720, x1); x++) {
      const i = (y * 720 + x) * 4;
      if (match(p[i]!, p[i + 1]!, p[i + 2]!, i)) n++;
    }
  return n;
};
const cameraFor = (shot: WorldShot) => {
  const camera = new PerspectiveCamera(
    shot.resolvedCamera.fov,
    shot.width / shot.height,
    0.1,
    1000,
  );
  camera.position.set(...shot.camPos);
  camera.lookAt(...shot.lookAt);
  camera.updateMatrixWorld();
  return (v: Vector3) => {
    const p = v.clone().project(camera);
    return {
      x: Math.round(((p.x + 1) * shot.width) / 2),
      y: Math.round(((1 - p.y) * shot.height) / 2),
      visible: Math.abs(p.z) < 1 && Math.abs(p.x) < 1 && Math.abs(p.y) < 1,
    };
  };
};
// Reproduce the first observation tick and project the fixture actors (18 units at 16/m).
// Require distinct teal costume pixels that disappear in the identical no-life frame.
const sidewalk = (frame: Pixels, control: Pixels, world: WorldProduct, shot: WorldShot) => {
  const project = cameraFor(shot);
  const seen = new Set<number>();
  let figures = 0;
  for (const resident of world.worldState.life!.residents) {
    const walker = new LifeWalker(resident.id, resident.trade, resident.loops, resident.speedMps);
    walker.step({ dt: 1, stage: 'golden_hour', snap: true });
    const foot = project(walker.visualPosition);
    if (!walker.present || !foot.visible) continue;
    const top = project(walker.visualPosition.clone().add(new Vector3(0, 1.125, 0)));
    const height = foot.y - top.y;
    if (height < 6) continue;
    const half = Math.ceil(height * 0.22);
    const changed = count(frame, top.x - half, top.x + half + 1, top.y, foot.y, (r, g, b, i) => {
      if (seen.has(i) || g < r + 8 || b < r + 8 || Math.abs(r - control[i]!) < 24) return false;
      seen.add(i);
      return true;
    });

    if (changed >= Math.max(4, height * height * 0.035)) figures++;
  }
  const canopy =
    count(frame, 0, 720, 0, 200, (r, g, b) => g > 95 && r >= g && r < 1.45 * g && b < 0.45 * g) /
    (720 * 200);
  return { canopy, figures };
};
// Cool panes sit directly above a warm sill. Sky and mountain haze lack this edge.
const glass = (frame: Pixels) => (r: number, g: number, b: number, i: number) => {
  if (g - r < 12 || g - r > 20 || b - g < 3 || b - g > 18 || b >= 130 || g <= 57) return false;
  for (let row = 1; row <= 5; row++) {
    const below = i + row * 720 * 4;
    if (frame[below]! > frame[below + 2]! + 8) return true;
  }
  return false;
};
// Sample both walls above the horizon (y=241). The inner strips bordering the
// sky gap are the far towers. Require glazing in every strip, not just on average.
const facades = (frame: Pixels) => {
  const bands = [
    [205, 275],
    [275, 295],
    [295, 312],
    [408, 425],
    [425, 445],
    [445, 515],
    [530, 620],
  ] as const;
  return bands.map(([a, b]) => count(frame, a, b, 10, 190, glass(frame)) / ((b - a) * 180));
};
// Standard deviation of display luma on paired near, middle and far tower faces.
const depth = (frame: Pixels) =>
  [
    [0, 130, 535, 620],
    [208, 270, 450, 512],
    [286, 311, 409, 434],
  ].map(([a, b, c, d]) => {
    let sum = 0,
      squares = 0,
      n = 0;
    for (const [x, y] of [
      [a, b],
      [c, d],
    ])
      count(frame, x!, y!, 10, 190, (r, g, b) => {
        const l = displayLuma(r, g, b);
        sum += l;
        squares += l * l;
        n++;
        return true;
      });
    return Math.sqrt(squares / n - (sum / n) ** 2);
  });
const lightMetrics = (dayFrame: Pixels, frame: Pixels, world: WorldProduct, shot: WorldShot) => {
  const project = cameraFor(shot);
  let lamps = 0;
  for (const light of world.worldState.nightLights) {
    if (light.fixture !== 'street_lamp' || Math.abs(light.position[2] - shot.camPos[2]) > 20)
      continue;
    const { visible, x, y } = project(new Vector3(...light.position));
    if (!visible) continue;
    const bright = count(
      frame,
      x - 4,
      x + 5,
      y - 4,
      y + 5,
      (r, g, b) => r > 145 && g > 165 && b > 165,
    );

    if (bright >= 2) lamps++;
  }
  const isPane = glass(dayFrame);
  // Measure warm night output only where the matched noon frame resolves actual glazing.
  const windows = [
    [205, 312],
    [408, 620],
  ].map(([a, b]) =>
    count(
      dayFrame,
      a!,
      b!,
      10,
      190,
      (r, g, b, i) =>
        isPane(r, g, b, i) &&
        frame[i]! > 58 &&
        frame[i + 1]! > 34 &&
        frame[i]! > frame[i + 2]! + 20,
    ),
  );
  return { lamps, windows };
};
// Compare the physical crown fraction and the orchard crown crop separately.
const villageMetrics = (frame: Pixels, world: WorldProduct) => {
  const settlement = world.settlements[0]!;
  const village = settlement.village!;
  const band = settlement.theme!.plaza_trees.coverage;
  const area = village.props
    .filter((p) => villageTreeSpaceOf(p.id) === 'plaza')
    .reduce((a, p) => a + treeCanopyAreaM2(world.growth, p.asset), 0);
  const coverage = Math.min(1, area / plazaAreaM2(village.plazaRadius));
  const canopy =
    count(frame, 190, 440, 70, 220, (r, g, b) => g > r + 18 && g > b + 10) / (250 * 150);
  return { band, coverage, canopy };
};

let directory: string;
const artifacts = () => {
  if (!directory) {
    const output = process.env.ASHFOX_CAPTURE_EVIDENCE ?? os.tmpdir();
    fs.mkdirSync(output, { recursive: true });
    directory = fs.mkdtempSync(path.join(output, 'ashfox-cbd-'));
  }
  return directory;
};
const save = (name: string, frame: Buffer) => {
  fs.writeFileSync(path.join(artifacts(), name + '.png'), frame);
  return decode(frame);
};
const report = (name: string, metrics: object) => {
  const json = JSON.stringify(metrics);
  fs.writeFileSync(path.join(artifacts(), name + '.json'), json + '\n');
  console.log(name, json);
};
const temporaryCbd = async <T>(
  dressed: boolean,
  run: (file: string, root: string) => Promise<T>,
) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-boulevard-'));
  try {
    const file = cbdFile(root, dressed);
    fs.copyFileSync(file, path.join(artifacts(), dressed ? 'composed.ashfox' : 'control.ashfox'));
    return await run(file, root);
  } finally {
    fs.rmSync(root, { force: true, recursive: true });
  }
};
const verifyGlass = (coverage: number[]) =>
  assert.ok(
    coverage.every((n) => n > 0.005),
    'glazed streetwall on both sides',
  );
export const captureAxes = async () =>
  temporaryCbd(true, async (file, root) => {
    console.log('CBD capture evidence', artifacts());
    let world!: WorldProduct, bundle!: WorldGltfBundle, shot!: WorldShot;
    const frames = await captureWorldFrames(
      file,
      (p) => {
        world = p.worldView!.world;
        bundle = p.worldView!.bundles.get(day)!;
        shot = declaredWorldShot(p, night);
        const noon = declaredWorldShot(p, day);
        assert.equal(noon.stage, 'noon');
        assert.equal(shot.stage, 'night');
        assert.equal(noon.resolvedCamera.fov, shot.resolvedCamera.fov);
        assert.deepEqual(noon.camPos, shot.camPos);
        assert.deepEqual(noon.lookAt, shot.lookAt);
        return [noon, shot];
      },
      { sharedViews: [day, night] },
    );
    const towers = world.settlements.flatMap((s) => s.placements).filter((p) => p.stack);
    assert.ok(towers.length > 0);
    const proxies = await proxyHandoff(root, bundle);
    const daylight = save(day, frames[0]!);
    const lighting = lightMetrics(daylight, save(night, frames[1]!), world, shot);
    const coverage = facades(daylight);
    const contrast = depth(daylight);
    report(day, { coverage, contrast, towers: towers.length, proxies });
    report(night, lighting);
    return { lighting, coverage, contrast };
  });
export const testDayAxis = async ({
  coverage,
  contrast,
}: Awaited<ReturnType<typeof captureAxes>>) => {
  verifyGlass(coverage);
  assert.ok(
    contrast[0]! > contrast[1]! + 0.5 && contrast[1]! > contrast[2]! + 0.5,
    'aerial contrast must decrease toward the vanishing point',
  );
  await temporaryCbd(false, async (file) => {
    const frames = await captureWorldFrames(file, (p) => [declaredWorldShot(p, day)], {
      sharedViews: [day],
    });
    const bare = facades(save('bare', frames[0]!));
    report('bare', { coverage: bare });
    assert.throws(() => verifyGlass(bare), /glazed streetwall/);
  });
};
export const testNightAxis = ({ lighting }: Awaited<ReturnType<typeof captureAxes>>) => {
  assert.ok(lighting.lamps >= 2, 'lit streetlamp heads');
  assert.ok(
    lighting.windows.every((n) => n >= 60),
    'lit panes on both sides',
  );
};
export const testSidewalk = async () =>
  temporaryCbd(true, async (file) => {
    let world!: WorldProduct, shot!: WorldShot;
    const frames = await captureWorldFrames(
      file,
      (p) => {
        world = p.worldView!.world;
        shot = declaredWorldShot(p, walk);
        assert.equal(shot.stage, 'golden_hour');
        return [shot, { ...shot, withoutLife: true }];
      },
      { sharedViews: [walk] },
    );
    const metrics = sidewalk(save(walk, frames[0]!), save('without_life', frames[1]!), world, shot);
    report(walk, metrics);
    assert.ok(metrics.canopy >= 0.04, 'upper band street foliage');
    assert.ok(metrics.figures >= 8, 'visible sidewalk commuters');
  });
export const testVillagePlaza = async () => {
  let world!: WorldProduct;
  const frames = await captureWorldFrames(
    districtFile(),
    (p) => {
      world = p.worldView!.world;
      return [declaredWorldShot(p, plaza)];
    },
    { sharedViews: [plaza] },
  );
  const metrics = villageMetrics(save(plaza, frames[0]!), world);
  report(plaza, metrics);
  const { coverage, band, canopy } = metrics;
  assert.ok(coverage >= band[0] && coverage <= band[1], 'plaza crown area');
  assert.ok(canopy >= band[0] && canopy <= band[1], 'visible plaza foliage');
};
