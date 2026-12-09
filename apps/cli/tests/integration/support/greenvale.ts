import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { prepare, sealObservation } from '../../../src/observe/prepare';
import { startWorldAssetServer } from '../../../src/observe/worldServer';
import { runCli } from './clispawn';

const REPO_ROOT = path.resolve(__dirname, '../../../../..');

const WORLD_FIXTURE = `ashfox 1
world greenvale {
  import "../structures/tavern.ashfox" as tavern;
  import "../structures/trees/scots_pine.ashfox" as scots_pine;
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
    reflections = puddle_env;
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
      tavern as north_inn { offset = (0, 0, 0); facing = south; }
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

/**
 * Writes the greenvale world, its tavern and the showcase scots_pine it imports under `temp`;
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
  const pinePath = path.join(temp, 'assets/structures/trees/scots_pine.ashfox');
  fs.mkdirSync(path.dirname(pinePath), { recursive: true });
  fs.copyFileSync(
    path.join(REPO_ROOT, 'showcase/assets/structures/trees/scots_pine.ashfox'),
    pinePath,
  );
  return worldPath;
};

export const isPngBytes = (bytes: Buffer): boolean =>
  bytes.length > 8 &&
  bytes[0] === 0x89 &&
  bytes[1] === 0x50 &&
  bytes[2] === 0x4e &&
  bytes[3] === 0x47;

export const verifyWorldServerStructures = async (worldPath: string): Promise<void> => {
  const prepared = prepare(sealObservation({ file: worldPath }));
  assert.equal(prepared.product?.kind, 'world');
  const server = await startWorldAssetServer(
    prepared.product.world,
    prepared.product.bundle,
    prepared.product.sourcePath,
    prepared.files,
  );
  try {
    assert.ok(server.structures.tavern, 'expected settlement structure URL for tavern');
    const manifestUrl = new URL(server.manifestUrl);
    const unauthOrigin = `${manifestUrl.protocol}//${manifestUrl.host}`;
    const unauthNull = await fetch(`${unauthOrigin}/${prepared.product.bundle.manifestPath}`, {
      headers: { origin: 'null' },
    });
    assert.equal(unauthNull.status, 403);
    assert.equal(unauthNull.headers.get('access-control-allow-origin'), null);

    const viewerManifest = await fetch(server.manifestUrl, { headers: { origin: 'null' } });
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
    assert.ok(isPngBytes(png), `${view} renders a PNG`);
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [width, height], view);
    console.log(`world ${view} render cli test ok`);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
};
