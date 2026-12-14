import { assertWorldPng } from './worldframe';
import { treeSource, kitSource } from '../../../../../packages/engine-core/tests/support/stamps';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveWorkspaceImport } from '../../../../../packages/engine-core/src/project/directory/closure';
import { testPropWorkspace } from '../../../../../packages/engine-core/tests/support/propbundle';
import { prepare, sealObservation } from '../../../src/observe/prepare';
import { startWorldAssetServer } from '../../../src/observe/worldServer';
import { runCli, runCliAsync } from './clispawn';

const props = testPropWorkspace(['chicken', 'flock_bird']);
// Standalone model imports must use normalized ./ paths without parent segments.
const standalonePropPaths = new Map(
  props.files.map(({ path: sourcePath }) => [
    sourcePath,
    `assets/models/${path.posix.basename(sourcePath)}`,
  ]),
);
assert.equal(new Set(standalonePropPaths.values()).size, props.files.length);
export const GREENVALE_PROP_FILES = [...standalonePropPaths.values()].map((file) =>
  path.posix.relative('assets', file),
);
const propImports = props.entries.map(({ name, path: entryPath }) => {
  const relative = path.posix.relative('assets/worlds', standalonePropPaths.get(entryPath)!);
  return `  import "${relative}" as ${name};`;
});

const WORLD_FIXTURE = `ashfox 1
world greenvale {

  import "../structures/tavern.ashfox" as tavern;
${propImports.join('\n')}
  import "../structures/trees/scots_pine.ashfox" as scots_pine;
  import "../structures/civil/bridge_arch.ashfox" as bridge_arch;
  import "../structures/civil/bridge_timber.ashfox" as bridge_timber;
  terrain {
    size = 128u;
    chunk_size = 64u;
    streaming = true;
    sea_level = 0;
    ocean_floor = -16;
    seed = 7;
    erosion { hydraulic = 0.45; thermal = 0.3; }
    hydrology { rivers = 2; lakes = true; }
  }
  preview perspective {
    camera = perspective;
    azimuth = 25;
    elevation = 30;
    zoom = 1.1;
    width = 320;
    height = 200;
  }
  preview rear {
    camera = perspective;
    azimuth = 205;
    elevation = 30;
    zoom = 1.1;
    width = 320;
    height = 200;
  }
  preview top_wide {
    camera = top;
    width = 320;
    height = 200;
  }
  preview front_view {
    camera = front;
    width = 160;
    height = 100;
  }
  preview back_view {
    camera = back;
    width = 160;
    height = 100;
  }
  preview trans_view {
    camera = perspective;
    background = transparent;
    width = 160;
    height = 100;
    weather = rain;
    wetness = 0.6;
    rain = 0.8;
  }
  region valley {
    landform = alpine_valley;
    at = (0, 0);
    radius = 58;
    elevation = 64;
    climate = temperate;
    blend = 14;
  }
  settlement town {
    at = (-20, 16);
    radius = 14;
    safe_zone = 18;
    flatten { blend = 8; }
    plan = main_street;
    center = none;
    dressing = low;
    infill = false;
    buildings {
      tavern as north_inn { offset = (0.5, 0, 0.5); facing = south; }
    }
  }
  road king_road {
    from = town;
    to = (26, -18);
    width = 4;
    max_slope = 0.28;
    surface = cobble;
  }
  bridge valley_arch {
    on = king_road;
    at = (-35.4, -35.5);
    span = 12;
    width = 4;
    style = arch;
  }
  scatter pines {
    asset = scots_pine;
    biome = [temperate_forest, temperate_grass];
    density = 0.08;
    min_spacing = 8;
    avoid = [settlements, roads, water, cliffs];
  }
}`;

const writeGreenvaleProps = (temp: string): void => {
  for (const file of props.files) {
    const localPath = standalonePropPaths.get(file.path)!;
    const destination = path.join(temp, localPath);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    // The standalone snapshot resolves relative imports with no package manifest.
    const source = file.source.replace(/(\bimport\s+)"([^"]+)"/g, (statement, prefix, spec) => {
      const target = resolveWorkspaceImport(props.packages, file.path, spec, true);
      const localTarget = target && standalonePropPaths.get(target);
      if (!localTarget) return statement;
      return `${prefix}"./${path.posix.basename(localTarget)}"`;
    });
    fs.writeFileSync(destination, source);
  }
};

/**
 * Writes the greenvale world, its tavern and its imported fixture assets under `temp`;
 * returns the world source path.
 */
export const writeGreenvaleWorkspace = (temp: string): string => {
  const worldPath = path.join(temp, 'assets/worlds/greenvale.ashfox');
  fs.mkdirSync(path.dirname(worldPath), { recursive: true });
  fs.writeFileSync(worldPath, WORLD_FIXTURE, 'utf8');
  const tavernPath = path.join(temp, 'assets/structures/tavern.ashfox');
  fs.mkdirSync(path.dirname(tavernPath), { recursive: true });
  fs.writeFileSync(
    tavernPath,
    'ashfox 1\nstructure tavern {\n  import "std/structure/arch/medieval" as arch;\n  size = (9b, 6b, 7b);\n  data_version = 3955;\n' +
      '  palette { stone = "minecraft:stone_bricks"; }\n' +
      '  box { from = (0b, 0b, 0b); to = (8b, 0b, 6b); block = stone; }\n' +
      '  place arch.StoneArchway { at = (1b, 1b, 1b); }\n}\n',
    'utf8',
  );
  for (const asset of [
    'structures/trees/scots_pine.ashfox',
    'structures/civil/bridge_arch.ashfox',
    'structures/civil/bridge_timber.ashfox',
  ]) {
    const target = path.join(temp, 'assets', asset);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const name = path.basename(asset, '.ashfox');
    const source =
      name === 'scots_pine'
        ? treeSource(name)
            .replace(
              'traits { tags = [tree]; }',
              'import "std/structure/tree/palette" as wood; traits { tags = [tree]; }',
            )
            .replace('"minecraft:conifer_leaves"', 'wood.Spruce.leaves')
        : kitSource(name);
    fs.writeFileSync(target, source);
  }
  writeGreenvaleProps(temp);
  return worldPath;
};

export const isPngBytes = (bytes: Buffer): boolean =>
  bytes.length > 8 &&
  bytes[0] === 0x89 &&
  bytes[1] === 0x50 &&
  bytes[2] === 0x4e &&
  bytes[3] === 0x47;

export const verifyWorldServerStructures = async (worldPath: string): Promise<void> => {
  const snapshot = sealObservation({ file: worldPath });
  const prepared = prepare(snapshot);
  assert.equal(prepared.product?.kind, 'world');
  const server = await startWorldAssetServer(prepared.product.world, prepared.product.bundle, {
    sourcePath: prepared.product.sourcePath,
    files: prepared.files,
    workspace: snapshot.config,
  });
  try {
    assert.ok(server.structures.tavern, 'expected settlement structure URL for tavern');
    const manifestUrl = new URL(server.manifestUrl);
    const unauthOrigin = `${manifestUrl.protocol}//${manifestUrl.host}`;
    const unauthNull = await fetch(`${unauthOrigin}/${prepared.product.bundle.manifestPath}`, {
      headers: { origin: 'null' },
    });
    assert.equal(unauthNull.status, 403);
    assert.equal(unauthNull.headers.get('access-control-allow-origin'), null);

    const viewerManifest = await fetch(server.manifestUrl, {
      headers: { origin: 'null' },
    });
    assert.equal(viewerManifest.status, 200);
    assert.equal(viewerManifest.headers.get('access-control-allow-origin'), 'null');

    const res = await fetch(server.structures.tavern);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('access-control-allow-origin'), null);
    const glb = Buffer.from(await res.arrayBuffer());
    assert.equal(glb.toString('utf8', 0, 4), 'glTF');
  } finally {
    await server.close();
  }
};

/**
 * Renders one greenvale preview `view` through the CLI and asserts a PNG of its declared
 * size. Each world render test file renders a single view, so it stays one bounded unit.
 */
export const checkGreenvaleRender = (view: string, width: number, height: number): void => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), `ashfox-greenvale-${view}-`));
  try {
    const worldPath = writeGreenvaleWorkspace(temp);
    const out = path.join(temp, `${view}.png`);
    const res = runCli('render', worldPath, '--view', view, '--output', out);
    assert.equal(res.status, 0, res.stdout + res.stderr);
    const png = fs.readFileSync(out);
    assertWorldPng(png, width, height, view);
    assert.ok(isPngBytes(png), `${view} renders a PNG`);
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [width, height], view);
    console.log(`world ${view} render cli test ok`);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
};

/**
 * Renders two greenvale preview views concurrently through the CLI, asserts both are PNGs
 * of the declared size, and asserts the two frames are distinct.
 */
export const checkGreenvaleRenderPair = async (
  firstView: string,
  secondView: string,
  width: number,
  height: number,
): Promise<void> => {
  const temp = fs.mkdtempSync(
    path.join(os.tmpdir(), `ashfox-greenvale-${firstView}-${secondView}-`),
  );
  try {
    const worldPath = writeGreenvaleWorkspace(temp);
    const firstOut = path.join(temp, `${firstView}.png`);
    const secondOut = path.join(temp, `${secondView}.png`);
    const [firstRes, secondRes] = await Promise.all([
      runCliAsync('render', worldPath, '--view', firstView, '--output', firstOut),
      runCliAsync('render', worldPath, '--view', secondView, '--output', secondOut),
    ]);
    assert.equal(firstRes.status, 0, firstRes.stdout + firstRes.stderr);
    assert.equal(secondRes.status, 0, secondRes.stdout + secondRes.stderr);
    const firstPng = fs.readFileSync(firstOut);
    const secondPng = fs.readFileSync(secondOut);
    assertWorldPng(firstPng, width, height, firstView);
    assertWorldPng(secondPng, width, height, secondView);
    assert.ok(isPngBytes(firstPng), `${firstView} renders a PNG`);
    assert.ok(isPngBytes(secondPng), `${secondView} renders a PNG`);
    assert.deepEqual(
      [firstPng.readUInt32BE(16), firstPng.readUInt32BE(20)],
      [width, height],
      firstView,
    );
    assert.deepEqual(
      [secondPng.readUInt32BE(16), secondPng.readUInt32BE(20)],
      [width, height],
      secondView,
    );
    assert.notEqual(
      firstPng.equals(secondPng),
      true,
      `${firstView} and ${secondView} must render distinct frames`,
    );
    console.log(`world ${firstView} != ${secondView} render cli test ok`);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
};
