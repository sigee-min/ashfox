import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { build, type BuildOptions } from "esbuild";
import { decodePngBytesRgba } from "@ashfox/engine-core";
import { DEFAULT_VIEW } from "@ashfox/render-core/observation/contract";
import { ChromeRenderer } from "../../src/observe/chrome";
import { prepareObservation, sealObservation } from "../../src/observe/prepare";
import { startWorldAssetServer } from "../../src/observe/worldServer";
import { resolveWorldViewCamera } from "../../src/observe/worldView";
import { runCli } from "./support/clispawn";
import { WORLD } from "./support/multiviewworld";

const { SDK_TEXT_LOADERS } =
  require("../../../../scripts/shared/sdkLibrary") as {
    readonly SDK_TEXT_LOADERS: BuildOptions["loader"];
  };

const WATER_WORLD = `ashfox 1
world multiview_water_probe {
  terrain {
    size = 64u;
    chunk_size = 32u;
    chunk_quads = 4;
    seed = 11;
    edge = ocean;
    sea_level = 6;
    hydrology { rivers = 0; lakes = false; }
  }
  preview water_opaque {
    camera = perspective;
    position = (32, 18, 44);
    target = (0, 6, 0);
    width = 96;
    height = 64;
  }
  preview water_transparent {
    camera = perspective;
    position = (-28, 16, 40);
    target = (4, 6, -4);
    camera { fov = 52; }
    width = 96;
    height = 64;
    background = transparent;
  }
  region island {
    landform = island;
    at = (0, 0);
    radius = 14;
    elevation = 10;
    climate = temperate;
  }
}
`;

const checkWaterOpaqueToTransparentParity = (
  waterWorld: string,
  root: string,
): void => {
  const output = path.join(root, "water-views");
  const multi = runCli(
    "render",
    waterWorld,
    "--view",
    "water_opaque",
    "--view",
    "water_transparent",
    "--output",
    output,
  );
  assert.equal(multi.status, 0, multi.stdout + multi.stderr);
  const singlePath = path.join(root, "water_transparent_single.png");
  const single = runCli(
    "render",
    waterWorld,
    "--view",
    "water_transparent",
    "--output",
    singlePath,
  );
  assert.equal(single.status, 0, single.stdout + single.stderr);
  const manyBytes = fs.readFileSync(path.join(output, "water_transparent.png"));
  const singleBytes = fs.readFileSync(singlePath);
  const decoded = decodePngBytesRgba(manyBytes);
  assert.ok(decoded, "water_transparent renders a decodable PNG");
  assert.ok(
    decoded.rgba.some((_, i) => i % 4 === 3 && decoded.rgba[i]! < 255),
    "water_transparent keeps transparent sky pixels",
  );
  assert.ok(
    decoded.rgba.some((_, i) => i % 4 === 3 && decoded.rgba[i]! > 0),
    "water_transparent keeps visible foreground water/terrain pixels",
  );
  assert.equal(
    Buffer.compare(manyBytes, singleBytes),
    0,
    "opaque-to-transparent water PNG parity with changed camera",
  );
};

const checkHarnessRegressions = async (
  world: string,
  waterWorld: string,
): Promise<void> => {
  const bundled = await build({
    entryPoints: [path.join(__dirname, "support/worldharness.ts")],
    bundle: true,
    platform: "browser",
    format: "iife",
    globalName: "WorldTextureTest",
    loader: SDK_TEXT_LOADERS,
    write: false,
  });
  const globals = globalThis as typeof globalThis & {
    ASHFOX_OBSERVER_BUNDLE?: string;
  };
  const previousBundle = globals.ASHFOX_OBSERVER_BUNDLE;
  const browser = new ChromeRenderer();
  const waterPrepared = await prepareObservation(
    sealObservation({ file: waterWorld }),
    {
      previewViews: ["water_opaque"],
    },
  );
  const dryPrepared = await prepareObservation(
    sealObservation({ file: world }),
    {
      previewViews: ["east"],
    },
  );
  assert.ok(waterPrepared.worldView && dryPrepared.worldView);
  const waterServer = await startWorldAssetServer(
    waterPrepared.worldView.world,
    waterPrepared.worldView.bundles.get("water_opaque")!,
    {
      sourcePath: waterPrepared.worldView.sourcePath,
      files: waterPrepared.files,
      workspace: waterPrepared.worldView.workspace,
    },
    new Set(),
  );
  const dryServer = await startWorldAssetServer(
    dryPrepared.worldView.world,
    dryPrepared.worldView.bundles.get("east")!,
    {
      sourcePath: dryPrepared.worldView.sourcePath,
      files: dryPrepared.files,
      workspace: dryPrepared.worldView.workspace,
    },
    new Set(),
  );
  try {
    globals.ASHFOX_OBSERVER_BUNDLE = bundled.outputFiles[0]!.text;
    await browser.start();
    const result = (await browser.evaluate(
      "WorldTextureTest.verifyFoggedRainTransparentSrgb()",
    )) as {
      readonly foregroundPixels: number;
      readonly fogShiftMax: number;
      readonly maxChannelDelta: number;
    };
    assert.ok(
      result.foregroundPixels > 50,
      "fogged rain reference has visible foreground pixels",
    );
    assert.ok(
      result.fogShiftMax >= 15,
      `expected active fog color shift, got ${result.fogShiftMax}`,
    );
    assert.ok(
      result.maxChannelDelta <= 1,
      `ObservationOutput fogged transparent rain diverged from native sRGB by ${result.maxChannelDelta}`,
    );

    const waterElev = (await browser.evaluate(
      "WorldTextureTest.verifyNearbyWaterElevationParity()",
    )) as {
      readonly waterYA: number;
      readonly waterYBReused: number;
      readonly waterYBFresh: number;
      readonly maxChannelDelta: number;
    };
    assert.ok(
      Math.abs(waterElev.waterYA - 0) < 1e-4,
      `expected first water plane at 0.0, got ${waterElev.waterYA}`,
    );
    assert.ok(
      Math.abs(waterElev.waterYBFresh - 0.1) < 1e-4,
      `expected second water plane at 0.1, got ${waterElev.waterYBFresh}`,
    );
    assert.ok(
      Math.abs(waterElev.waterYBReused - waterElev.waterYBFresh) < 1e-5,
      `invalidateReflection retained stale lastWaterY: reused=${waterElev.waterYBReused}, fresh=${waterElev.waterYBFresh}`,
    );
    assert.equal(
      waterElev.maxChannelDelta,
      0,
      `nearby water elevation reflection diverged by ${waterElev.maxChannelDelta}`,
    );

    const waterCam1 = resolveWorldViewCamera(waterPrepared.worldView.world, {
      ...DEFAULT_VIEW,
      camera: "perspective",
      position: [32, 18, 44],
      target: [0, 6, 0],
      width: 96,
      height: 64,
    });
    const waterCam2 = resolveWorldViewCamera(waterPrepared.worldView.world, {
      ...DEFAULT_VIEW,
      camera: "perspective",
      position: [-28, 16, 40],
      target: [4, 6, -4],
      width: 96,
      height: 64,
    });
    const dryCam = resolveWorldViewCamera(dryPrepared.worldView.world, {
      ...DEFAULT_VIEW,
      camera: "perspective",
      position: [40, 32, 64],
      target: [0, 4, 0],
      width: 96,
      height: 64,
    });
    const clearLook = {
      weather: "clear",
      wetness: 0,
      rain: 0,
      reflections: "off",
    } as const;
    const p1 = {
      manifestUrl: waterServer.manifestUrl,
      structures: waterServer.structures,
      camPos: waterCam1.camPos,
      lookAt: waterCam1.lookAt,
      look: clearLook,
      transparent: false,
    };
    const p2 = {
      manifestUrl: waterServer.manifestUrl,
      structures: waterServer.structures,
      camPos: waterCam2.camPos,
      lookAt: waterCam2.lookAt,
      look: clearLook,
      transparent: true,
    };
    const pOther = {
      manifestUrl: dryServer.manifestUrl,
      structures: dryServer.structures,
      camPos: dryCam.camPos,
      lookAt: dryCam.lookAt,
      look: clearLook,
      transparent: false,
    };
    const disposal = (await browser.evaluate(
      `WorldTextureTest.verifyWaterScopeTextureDisposal(${JSON.stringify(p1)}, ${JSON.stringify(p2)}, ${JSON.stringify(pOther)})`,
    )) as {
      readonly hasRipple: boolean;
      readonly disposedDuringReuse: number;
      readonly disposedAfterScopeChange: number;
    };
    assert.equal(
      disposal.hasRipple,
      true,
      "water world must borrow an exported ripple normalMap",
    );
    assert.equal(
      disposal.disposedDuringReuse,
      0,
      "ordinary multi-view capture must not dispose the borrowed ripple texture",
    );
    assert.equal(
      disposal.disposedAfterScopeChange,
      1,
      "replacing a water-containing scope must dispose the borrowed ripple texture",
    );
  } finally {
    if (previousBundle === undefined) delete globals.ASHFOX_OBSERVER_BUNDLE;
    else globals.ASHFOX_OBSERVER_BUNDLE = previousBundle;
    await browser.close();
    await waterServer.close();
    await dryServer.close();
  }
};

const runTests = async (): Promise<void> => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ashfox-worldreuse-"));
  try {
    const world = path.join(root, "multiview_probe.ashfox");
    const waterWorld = path.join(root, "multiview_water_probe.ashfox");
    fs.writeFileSync(world, WORLD);
    fs.writeFileSync(waterWorld, WATER_WORLD);
    await checkHarnessRegressions(world, waterWorld);
    checkWaterOpaqueToTransparentParity(waterWorld, root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
};

runTests()
  .then(() => console.log("world render reuse regression test ok"))
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
