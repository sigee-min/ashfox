import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { prepare, sealObservation } from '../../src/observe/prepare';
import { startWorldAssetServer } from '../../src/observe/worldServer';

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(__dirname, '../../../..');
const CLI = path.join(REPO_ROOT, 'apps/cli/dist/ashfox.cjs');

const runCli = (...args: string[]) =>
  spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    timeout: 240000,
    maxBuffer: 32 * 1024 * 1024,
  });

const runCliAsync = async (...args: string[]) => {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI, ...args], {
      encoding: 'utf8',
      timeout: 240000,
      maxBuffer: 32 * 1024 * 1024,
    });
    return { status: 0, stdout, stderr };
  } catch (error) {
    const err = error as { status?: number | null; stdout?: string; stderr?: string };
    return { status: err.status ?? 1, stdout: err.stdout ?? '', stderr: err.stderr ?? '' };
  }
};

const runJson = (...args: string[]) => {
  const res = runCli(...args);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  return JSON.parse(res.stdout);
};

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

const isPngBytes = (bytes: Buffer): boolean =>
  bytes.length > 8 &&
  bytes[0] === 0x89 &&
  bytes[1] === 0x50 &&
  bytes[2] === 0x4e &&
  bytes[3] === 0x47;

const verifyWorldServerStructures = async (worldPath: string): Promise<void> => {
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

const runTests = async (): Promise<void> => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-world-cli-'));
  try {
    const docsRes = runJson('docs', 'world', '--json');
    assert.equal(docsRes.ok, true);
    assert.equal(docsRes.result.topic, 'world');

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

    const checkRes = runJson('check', worldPath, '--json', '--no-cache');
    assert.equal(checkRes.ok, true);
    assert.equal(checkRes.result.kind, 'world');
    assert.equal(checkRes.result.stats.chunks, 4);
    assert.equal(checkRes.result.audit.passed, true);

    const topPng = path.join(temp, 'top.png');
    const wideTopPng = path.join(temp, 'top-wide.png');
    const frontPng = path.join(temp, 'front.png');
    const backPng = path.join(temp, 'back.png');
    const perspPng = path.join(temp, 'persp.png');
    const rearPng = path.join(temp, 'rear.png');
    const r1 = runCli('render', worldPath, '--output', topPng);
    assert.equal(r1.status, 0, r1.stdout + r1.stderr);
    const transPng = path.join(temp, 'trans.png');
    const [r1w, r1f, r1b] = await Promise.all([
      runCliAsync('render', worldPath, '--view', 'top_wide', '--output', wideTopPng),
      runCliAsync('render', worldPath, '--view', 'front_view', '--output', frontPng),
      runCliAsync('render', worldPath, '--view', 'back_view', '--output', backPng),
    ]);
    const [r1t, r2, r3] = await Promise.all([
      runCliAsync('render', worldPath, '--view', 'trans_view', '--output', transPng),
      runCliAsync('render', worldPath, '--view', 'perspective', '--output', perspPng),
      runCliAsync('render', worldPath, '--view', 'rear', '--output', rearPng),
    ]);
    assert.equal(r1w.status, 0, r1w.stdout + r1w.stderr);
    assert.equal(r1f.status, 0, r1f.stdout + r1f.stderr);
    assert.equal(r1b.status, 0, r1b.stdout + r1b.stderr);
    assert.equal(r1t.status, 0, r1t.stdout + r1t.stderr);
    assert.ok(isPngBytes(fs.readFileSync(transPng)));
    assert.equal(r2.status, 0, r2.stdout + r2.stderr);
    assert.equal(r3.status, 0, r3.stdout + r3.stderr);
    assert.ok(isPngBytes(fs.readFileSync(topPng)));
    const wideTopBytes = fs.readFileSync(wideTopPng);
    const frontBytes = fs.readFileSync(frontPng);
    const backBytes = fs.readFileSync(backPng);
    assert.ok(isPngBytes(wideTopBytes));
    assert.ok(isPngBytes(frontBytes) && isPngBytes(backBytes));
    assert.notEqual(frontBytes.equals(backBytes), true);
    assert.equal(wideTopBytes.readUInt32BE(16), 320);
    assert.equal(wideTopBytes.readUInt32BE(20), 200);
    const perspBytes = fs.readFileSync(perspPng);
    const rearBytes = fs.readFileSync(rearPng);
    assert.ok(isPngBytes(perspBytes));
    assert.ok(isPngBytes(rearBytes));
    assert.notEqual(perspBytes.equals(rearBytes), true);

    const buildRes = runJson('build', worldPath, '--json', '--no-cache');
    assert.equal(buildRes.ok, true);
    const buildDir = path.join(temp, 'assets/dist/greenvale/build');
    const verifyRes = runJson('check', buildDir, '--json');
    assert.equal(verifyRes.ok, true);
    const exportDir = buildRes.result.exports[0].directory;
    assert.ok(fs.existsSync(path.join(exportDir, 'greenvale.world.json')));
    assert.ok(fs.existsSync(path.join(exportDir, 'world_horizon.glb')));
    assert.ok(fs.existsSync(path.join(exportDir, 'chunks/c_0_0.glb')));
    assert.ok(fs.existsSync(path.join(exportDir, 'chunks/c_0_0.height.bin')));
    assert.ok(fs.existsSync(path.join(exportDir, 'chunks/c_0_0.nav.bin')));
    assert.ok(fs.existsSync(path.join(exportDir, 'chunks/c_0_0.meta.json')));

    const warm1 = runJson('build', worldPath, '--json');
    const warm2 = runJson('build', worldPath, '--json');
    assert.equal(warm1.ok, true);
    assert.equal(warm2.ok, true);
    assert.equal(warm2.result.bundleHash, buildRes.result.bundleHash);

    const canopyWorldPath = path.join(temp, 'assets/worlds/mist_sky.ashfox');
    fs.writeFileSync(
      canopyWorldPath,
      `ashfox 1
world mist_sky {
  terrain { size = 64u; chunk_size = 64u; seed = 5; }
  atmosphere { preset = golden_hour; valley_mist { altitude = 18; density = 0.35; } }
  region peak { landform = continent; at = (0, 0); radius = 32; elevation = 18; climate = temperate; }
}`,
      'utf8',
    );
    const canopyRes = runJson('build', canopyWorldPath, '--json', '--no-cache');
    assert.equal(canopyRes.ok, true);
    const canopyDir = canopyRes.result.exports[0].directory;
    const canopyManifest = JSON.parse(
      fs.readFileSync(path.join(canopyDir, 'mist_sky.world.json'), 'utf8'),
    ) as { canopyFile?: string };
    assert.equal(canopyManifest.canopyFile, 'world_canopy.glb');
    assert.ok(fs.existsSync(path.join(canopyDir, 'world_canopy.glb')));

    const badGifPath = path.join(temp, 'assets/worlds/bad-gif.ashfox');
    fs.writeFileSync(
      badGifPath,
      `ashfox 1
world bad_gif {
  terrain { size = 64u; chunk_size = 64u; seed = 1; }
  preview anim { kind = gif; camera = perspective; }
  region core { landform = continent; at = (0, 0); radius = 32; elevation = 12; climate = temperate; }
}`,
      'utf8',
    );
    const badGifRes = runCli('check', badGifPath, '--json', '--no-cache');
    assert.notEqual(badGifRes.status, 0);
    assert.match(badGifRes.stdout + badGifRes.stderr, /gif/i);

    const badCamPath = path.join(temp, 'assets/worlds/bad-cam.ashfox');
    fs.writeFileSync(
      badCamPath,
      `ashfox 1
world bad_cam {
  terrain { size = 64u; chunk_size = 64u; seed = 1; }
  preview under { camera = bottom; }
  region core { landform = continent; at = (0, 0); radius = 32; elevation = 12; climate = temperate; }
}`,
      'utf8',
    );
    const badCamRes = runCli('check', badCamPath, '--json', '--no-cache');
    assert.notEqual(badCamRes.status, 0);
    assert.match(badCamRes.stdout + badCamRes.stderr, /bottom/i);

    const badBgPath = path.join(temp, 'assets/worlds/bad-bg.ashfox');
    fs.writeFileSync(
      badBgPath,
      `ashfox 1\nworld bad_bg { terrain { size = 64u; chunk_size = 64u; seed = 1; } preview chk { background = checker; } region core { landform = continent; at = (0, 0); radius = 32; elevation = 12; climate = temperate; } }`,
      'utf8',
    );
    const badBgRes = runCli('check', badBgPath, '--json', '--no-cache');
    assert.notEqual(badBgRes.status, 0);
    assert.match(badBgRes.stdout + badBgRes.stderr, /checker/i);

    const badWetPath = path.join(temp, 'assets/worlds/bad-wet.ashfox');
    fs.writeFileSync(
      badWetPath,
      `ashfox 1\nworld bad_wet { terrain { size = 64u; chunk_size = 64u; seed = 1; } preview soaked { weather = rain; wetness = 1.5; } region core { landform = continent; at = (0, 0); radius = 32; elevation = 12; climate = temperate; } }`,
      'utf8',
    );
    const badWetRes = runCli('check', badWetPath, '--json', '--no-cache');
    assert.notEqual(badWetRes.status, 0);
    assert.match(badWetRes.stdout + badWetRes.stderr, /wetness out of range/);

    const worldSdkRes = runJson('build', worldPath, '--sdk', 'three,unity,godot', '--json');
    assert.equal(worldSdkRes.ok, true);
    const sdkFiles = worldSdkRes.result.sdk as string[];
    assert.ok(sdkFiles.some((f) => f.endsWith('ashfox-three.ts')));
    assert.ok(sdkFiles.some((f) => f.endsWith('AshfoxRuntime.cs')));
    assert.ok(sdkFiles.some((f) => f.endsWith('ashfox_runtime.gd')));
    const threeSdkFile = sdkFiles.find((f) => f.endsWith('ashfox-three.ts'))!;
    assert.match(fs.readFileSync(threeSdkFile, 'utf8'), /loadWorld\(/);
    await verifyWorldServerStructures(worldPath);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
};

runTests()
  .then(() => {
    console.log('world cli tests ok');
  })
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
