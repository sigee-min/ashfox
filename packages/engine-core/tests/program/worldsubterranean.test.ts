import { testStructureCatalog } from '../support/look';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as THREE from 'three';
import {
  compileStructureUnits,
  generateAllRuntimeSdks,
  generateRuntimeSdk,
  parseStructureSource,
  type StructureSourceUnit,
} from '../../src';
import { parseWorldSource, WorldInputError } from '../../src/project/world';
import { evaluateWorldAudit } from '../../src/audit/world/evaluate';
import { sampleGridBilinear } from '../../src/compiler/world/terrain';
import { buildChunkBoxColliders } from '../../src/export/targets/gltf/world/worldColliders';
import { buildWorldGltfBundle } from '../../src/export/targets/gltf/world/worldGltf';
import { buildVoxelRegionMesh } from '../../src/export/targets/gltf/world/worldMesh';
import { fillDownsampledColumnScratch } from '../../src/export/targets/gltf/world/worldPyramid';
import { ensureChunkColumnScratch } from '../../src/export/targets/gltf/world/worldColumns';
import { computePointSkyAccess } from '../../src/export/targets/gltf/world/worldSkyLight';
import { collectMergedCaveAndBasementIntervals } from '../../src/export/targets/gltf/world/worldSubCuts';
import { compileTestWorld } from '../support/world';
import {
  BASEMENT_SRC,
  BASEMENT_WORLD,
  CENOTE_AND_PROFILES_WORLD,
  compileStrictThree,
  REPO_ROOT,
  THROUGH_WORLD,
} from '../support/subworld';
import { gameWireFixture, type RuntimeManifestFixture } from '../support/gamewire';
import { compileWithStdLook } from '../support/look';
const testGrammarAndProfiles = (): void => {
  assert.throws(
    () =>
      parseWorldSource(
        `ashfox 1\nworld bad_legacy {\n terrain { size = 64u; chunk_size = 64u; }\n cave c { entrance = (0,0); path = [(8,0)]; radius = 3; kind = cavern; }\n}`,
        'legacy.ashfox',
      ),
    (err) => err instanceof WorldInputError,
    'legacy cave kind property must be rejected',
  );
  assert.throws(
    () =>
      compileTestWorld(
        parseWorldSource(
          `ashfox 1\nworld bad_gate {\n terrain { size = 64u; chunk_size = 64u; }\n cave c { entrance = (0,0); path = [(8,0)]; radius = 3; profile = dungeon_gate; }\n}`,
          'bad_gate.ashfox',
        ),
      ),
    /Unknown cave_profile record dungeon_gate/,
    'dungeon_gate profile must be retired',
  );
  const unit = parseWorldSource(CENOTE_AND_PROFILES_WORLD, 'sub_profiles.ashfox');
  assert.deepEqual(
    unit.caves.map((c) => c.profile),
    ['karst_cavern', 'timbered_mine', 'bored_tunnel'],
  );
  assert.equal(unit.caves[0]!.chambers[0]!.skylight, 3.5);
  assert.equal(unit.caves[0]!.waterLevel, 10);
};
const testThroughTunnelOverburdenAndLod = (): void => {
  const prod = compileTestWorld(parseWorldSource(THROUGH_WORLD, 'sub_corridor.ashfox'));
  const cave = prod.caves[0]!;
  assert.equal(cave.profile, 'masonry_vault');
  assert.equal(cave.connectRoads, true);
  assert.ok(cave.chambers.length === 1 && cave.chambers[0]!.skylight === 3);
  assert.ok(cave.segments.some((s) => s.branchId === 'north_spur'));
  assert.ok(
    (prod.worldState.subterraneanLights?.length ?? 0) > 0,
    'subterraneanLights exported 24/7',
  );
  // Coupling 1: LOD1 & LOD2 preserve open portal/skylight columns instead of sealing shut.
  const lod1 = ensureChunkColumnScratch(null, 16 * 16);
  fillDownsampledColumnScratch(
    prod,
    -32,
    -16,
    2,
    16,
    { mode: 'ceilMax', layerM: 1, baseStepM: 1 },
    lod1,
  );
  const portalIdx = Math.floor((0 - -16) / 2) * 16 + Math.floor((-22 - -32) / 2);
  assert.ok((lod1.flags[portalIdx]! & 1) !== 0, 'LOD1 must preserve cavePortalMask flag');
  const portalCeil = cave.portals[0]!.position[1] + cave.height;
  assert.ok(
    portalCeil - lod1.heights[portalIdx]! >= 2.5,
    `LOD1 portal opening (${portalCeil - lod1.heights[portalIdx]!}m) must be >= 2.5m`,
  );
  const lod2 = ensureChunkColumnScratch(null, 8 * 8);
  fillDownsampledColumnScratch(
    prod,
    -32,
    -16,
    4,
    8,
    { mode: 'ceilMax', layerM: 1, baseStepM: 1 },
    lod2,
  );
  const portalIdx2 = Math.floor((0 - -16) / 4) * 8 + Math.floor((-22 - -32) / 4);
  assert.ok(
    (lod2.flags[portalIdx2]! & 1) !== 0 && portalCeil - lod2.heights[portalIdx2]! >= 2.5,
    `LOD2 portal opening (${portalCeil - lod2.heights[portalIdx2]!}m) must remain >= 2.5m`,
  );
  // Coupling 4: road routes through tunnel + emits profile-matched portal collars & colliders.
  assert.ok(
    prod.navGraph.edges.some((e) => e.kind === 'cave'),
    'navGraph must contain cave tunnel edges',
  );
  const caveReg = buildVoxelRegionMesh(prod, -64, -64, 128, 1);
  assert.ok(caveReg.terrain.indices.length > 0, 'emits unified voxel cave portals and terrain');
  const caveLayers = new Set<number>();
  for (let i = 1; i < (caveReg.terrain.uv1?.length ?? 0); i += 2) {
    caveLayers.add(Math.round(caveReg.terrain.uv1![i]! * 255));
  }
  assert.ok(
    Array.from(caveLayers).some((l) => l >= 44),
    'emits stone/moss/lantern architectural details inside cave volume',
  );
  // Coupling 6: scatter trees excluded from portal aprons & skylight openings.
  for (const sc of prod.scatters) {
    for (const op of cave.openings) {
      const d = Math.hypot(sc.position[0] - op.position[0], sc.position[2] - op.position[2]);
      assert.ok(d >= op.radius + 1.5, `scatter ${sc.asset} placed too close (${d}m) to opening`);
    }
  }
  // Coupling 3 & 7: vaulted ceiling curve, _SKY_ACCESS attenuation & 2D greedy sub mesh.
  const edgeCut = collectMergedCaveAndBasementIntervals(prod, 10, 3.4, 1)[0];
  const centerCut = collectMergedCaveAndBasementIntervals(prod, 10, 0, 1)[0];
  assert.ok(centerCut && edgeCut, 'tunnel cross-section must carve center and edge');
  assert.ok(
    centerCut[1] > edgeCut[1],
    `vaulted crown (${centerCut[1]}) must arch higher than haunch (${edgeCut[1]})`,
  );
  assert.equal(computePointSkyAccess(prod, -22, 12, 0), 1.0, 'at portal d=0 => skyAccess=1');
  assert.equal(computePointSkyAccess(prod, 0, 19, 0), 1.0, 'at skylight d=0 => skyAccess=1');
  const underSky = computePointSkyAccess(prod, 0, 12, 0, true);
  assert.ok(underSky > 0.6 && underSky < 0.8, `7m below 3m skylight: ${underSky}`);
  const d11 = computePointSkyAccess(prod, 0, 12, -14, true);
  assert.ok(d11 < 0.7 && d11 >= 0.03, `optical attenuation decays underground: got ${d11}`);
  const farDark = computePointSkyAccess(prod, 80, 12, 80, true);
  assert.equal(farDark, 0.03, 'far subterranean clamps to 0.03');
  const reg = buildVoxelRegionMesh(prod, -64, -64, 64, 1);
  assert.ok(reg.terrain.indices.length > 0, 'chunk with cave emits vaulted terrain+sub mesh');
  assert.ok(
    reg.terrain.skyAccess?.some((v) => v < 0.999),
    'subterranean vertices carry attenuated _SKY_ACCESS stream',
  );
  const uniqAo = new Set(Array.from(reg.terrain.uv1 ?? []).filter((_, i) => i % 2 === 0));
  assert.ok(uniqAo.size >= 2, '3D voxel AO produces multi-level shading rather than constant cap');
  // Boundary-derived cave wall colliders must never block carved tunnel centerlines.
  const cColliders = [
    ...buildChunkBoxColliders(prod, -64, -64, [], []),
    ...buildChunkBoxColliders(prod, 0, -64, [], []),
  ];
  const wallColliders = cColliders.filter((b) => b.kind === 'cave_wall');
  assert.ok(wallColliders.length > 0, 'emits boundary cave_wall colliders');
  for (const s of cave.segments) {
    const [sx, sy, sz] = [s.center[0], s.floorY + 1.0, s.center[2]];
    const blocked = wallColliders.some(
      (b) =>
        sx > b.min[0] &&
        sx < b.max[0] &&
        sy > b.min[1] &&
        sy < b.max[1] &&
        sz > b.min[2] &&
        sz < b.max[2],
    );
    assert.equal(blocked, false, `cave_wall blocked corridor centerline at (${sx},${sy},${sz})`);
  }
};

const testRiverOverburdenCenoteAndProfiles = (): void => {
  const src = `ashfox 1
world sub_river_guard {
  terrain { size = 128u; chunk_size = 64u; sea_level = 0; seed = 33; hydrology { rivers = 2; lakes = true; } }
  region plateau { landform = continent; at = (0, 0); radius = 62; elevation = 30; climate = temperate; blend = 10; }
  cave shallow_sub {
    profile = karst_cavern;
    entrance = (-36, 26, 0);
    exit = (36, 26, 0);
    path = [(-12, 29, 0), (0, 29, 0), (12, 29, 0)];
    radius = 3.5;
    water_level = 8;
    lighting = crystal;
    chamber cenote { at = (0, 20, 0); size = (7, 10, 7); skylight = 3.0; pillars = natural; }
  }
}`;
  const prod = compileTestWorld(parseWorldSource(src, 'sub_river_guard.ashfox'));
  const cave = prod.caves[0]!;
  // Coupling 2: anywhere outside openings, ceilingY <= surfaceBedY - 3.0m!
  const hf = prod.heightfield;
  for (const seg of cave.segments) {
    const nearOpening = cave.openings.some((op) => {
      const thresh = op.kind === 'portal' ? Math.max(5.5, op.radius * 1.85) : op.radius + 1.0;
      return Math.hypot(seg.center[0] - op.position[0], seg.center[2] - op.position[2]) <= thresh;
    });
    if (nearOpening) continue;
    const bedY = sampleGridBilinear(hf.heights, hf.gridSize, hf.size, seg.center[0], seg.center[2]);
    assert.ok(
      seg.ceilingY <= bedY - 2.99,
      `overburden violated at (${seg.center[0]}, ${seg.center[2]}): ceil=${seg.ceilingY} > bed=${bedY}-3`,
    );
  }
  const profProd = compileTestWorld(
    parseWorldSource(CENOTE_AND_PROFILES_WORLD, 'sub_profiles.ashfox'),
  );
  assert.ok(
    profProd.caves[0]!.chambers[0]!.waterLevel !== undefined &&
      profProd.caves[1]!.profile === 'timbered_mine',
  );
  const caveLights =
    profProd.worldState.subterraneanLights?.filter((l) => l.sourceKind === 'cave') ?? [];
  assert.ok(
    caveLights.some((l) => l.color === '#ff9d47') && caveLights.some((l) => l.color === '#e6f2ff'),
    'mine torch (#ff9d47) and bored_tunnel strip (#e6f2ff) fixtures exported',
  );
  for (const { id, position, enclosure } of caveLights) {
    assert.ok(
      enclosure &&
        position.every((v, axis) => v >= enclosure.min[axis]! && v <= enclosure.max[axis]!),
      `${id} encloses the cave stretch it lights`,
    );
  }
  const bundle = buildWorldGltfBundle(profProd);
  const subChunk = bundle.chunks.find((c) => c.meta.subBinPath);
  assert.ok(subChunk && subChunk.subBinBytes, 'cave chunks emit sparse .sub.bin sidecars');
  const b = subChunk.subBinBytes;
  assert.equal(String.fromCharCode(b[0]!, b[1]!, b[2]!, b[3]!), 'ASUB');
};

const testBasementExcavationCoupling = (): void => {
  const sUnit = parseStructureSource(BASEMENT_SRC, 'keep_cellar.ashfox');
  const keepProduct = compileStructureUnits(
    testStructureCatalog,
    'keep_cellar.ashfox',
    new Map<string, StructureSourceUnit>([['keep_cellar.ashfox', sUnit]]),
    {},
    (_o, spec) => spec,
  );
  assert.ok((keepProduct.grid.originY ?? 0) < 0, 'structure supports negative basement originY');
  const subVols = keepProduct.playableMeta.subterraneanVolumes ?? [];
  assert.ok(subVols.length > 0, 'exports subterraneanVolumes');
  const subSockets = keepProduct.playableMeta.sockets.filter((s) => s.subterranean);
  assert.ok(subSockets.length > 0, 'exports subterranean socket flag');

  const worldUnit = parseWorldSource(BASEMENT_WORLD, 'cellar_keep.ashfox');
  const prod = compileWithStdLook(worldUnit, {
    structures: new Map([
      [
        'keep_cellar',
        {
          id: 'keep_cellar',
          size: [12, 10, 12],
          subterraneanVolumes: subVols.map((v) => ({ id: v.id, min: v.min, max: v.max })),
          subterraneanSockets: subSockets.map((s) => ({
            id: s.id,
            position: s.position,
            normal: [
              s.normal === 'east' ? 1 : s.normal === 'west' ? -1 : 0,
              0,
              s.normal === 'south' ? 1 : s.normal === 'north' ? -1 : 0,
            ] as const,
          })),
        },
      ],
    ]),
    file: 'cellar_keep.ashfox',
  });
  const placements = prod.settlements.flatMap((s) => s.placements);
  assert.ok(placements.some((p) => (p.subterraneanVolumes?.length ?? 0) > 0));
  const mesh = buildVoxelRegionMesh(prod, -32, -32, 64, 1);
  assert.ok(mesh.terrain.indices.length > 0, 'basement void meshed via sub intervals');
  assert.ok(
    mesh.terrain.skyAccess?.some((v) => v < 0.999),
    'basement + docked tunnel vertices emit attenuated _SKY_ACCESS',
  );
};

const testThreeUnityGodotSdkQueries = async (): Promise<void> => {
  const prod = compileTestWorld(parseWorldSource(THROUGH_WORLD, 'sub_corridor.ashfox'));
  const bundle = buildWorldGltfBundle(prod);
  const audit = evaluateWorldAudit(prod, bundle);
  assert.equal(audit.passed, true, JSON.stringify(audit.hardGates));

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-sub-sdk-'));
  try {
    const meta = `assets/${prod.id}/${prod.id}.world.json`;
    const manifest: RuntimeManifestFixture = {
      assets: [{ id: `world.${prod.id}`, kind: 'world', meta }],
    };
    const assetIds = manifest.assets.map((a) => a.id);
    const threeCode = generateRuntimeSdk('three', assetIds)[0]!.content;
    const jsCode = compileStrictThree(threeCode, tempDir);
    const mod = { exports: {} as Record<string, unknown> };
    const repoRequire = createRequire(path.join(REPO_ROOT, 'package.json'));
    new Function('exports', 'require', 'module', jsCode)(mod.exports, repoRequire, mod);

    const mockFiles = new Map<string, Uint8Array | string>([
      [`assets/${prod.id}/${prod.id}.world.json`, bundle.manifestJson],
      [`assets/${prod.id}/world_horizon.glb`, bundle.horizonGlbBytes],
    ]);
    for (const ch of bundle.chunks) {
      mockFiles.set(`assets/${prod.id}/${ch.glbPath}`, ch.glbBytes);
      mockFiles.set(`assets/${prod.id}/${ch.navBinPath}`, ch.navBinBytes);
      mockFiles.set(`assets/${prod.id}/${ch.heightBinPath}`, ch.heightBinBytes);
      if (ch.subBinPath && ch.subBinBytes) {
        mockFiles.set(`assets/${prod.id}/${ch.subBinPath}`, ch.subBinBytes);
      }
    }
    const mockFetch = async (url: string): Promise<Response> => {
      const val = mockFiles.get(url.split('?')[0]!);
      if (val === undefined) return new Response(null, { status: 404 });
      const bytes = typeof val === 'string' ? Buffer.from(val, 'utf8') : Buffer.from(val);
      return new Response(bytes, { status: 200 });
    };
    const mockLoader = {
      loadAsync: async (url: string) => {
        const clean = url.split('?')[0]!;
        const g = new THREE.Group();
        if (clean.endsWith('world_horizon.glb')) {
          const pos: number[] = [];
          const idx: number[] = [];
          for (const [x0, z0] of [
            [-64, -64],
            [0, -64],
            [-64, 0],
            [0, 0],
          ] as const) {
            const b = pos.length / 3;
            pos.push(
              x0 + 1,
              0,
              z0 + 1,
              x0 + 63,
              0,
              z0 + 1,
              x0 + 63,
              0,
              z0 + 63,
              x0 + 1,
              0,
              z0 + 63,
            );
            idx.push(b, b + 2, b + 1, b, b + 3, b + 2);
          }
          const geom = new THREE.BufferGeometry();
          geom.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
          geom.setIndex(idx);
          g.add(new THREE.Mesh(geom, new THREE.MeshBasicMaterial()));
          return { scene: g, animations: [] };
        }
        const m = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial());
        m.name = `${path.basename(clean, '.glb')}_LOD0`;
        g.add(m);
        return { scene: g, animations: [] };
      },
    };
    const rt = (
      mod.exports.createAshfoxRuntime as (o: Record<string, unknown>) => {
        loadWorld: (u: string) => Promise<{
          loadChunk: (cx: number, cz: number) => Promise<unknown>;
          heightAt: (wx: number, wz: number, refY?: number) => number | undefined;
          sampleVerticalSpanAt: (
            wx: number,
            wz: number,
            refY: number,
          ) =>
            | {
                floorY: number;
                ceilingY: number;
                subterranean: boolean;
                skyAccess: number;
              }
            | undefined;
          isWalkableAt: (wx: number, wz: number, refY?: number) => boolean | undefined;
          findPath: (
            a: readonly [number, number] | readonly [number, number, number],
            b: readonly [number, number] | readonly [number, number, number],
          ) => {
            found: boolean;
            waypoints: readonly (readonly [number, number, number])[];
          };
          getActiveSubterraneanLights: () => readonly unknown[];
          dispose: () => void;
        }>;
        dispose: () => void;
      }
    )({
      scene: new THREE.Scene(),
      manifest: gameWireFixture(manifest.assets),
      loader: mockLoader,
      fetchFn: mockFetch,
    });

    const world = await rt.loadWorld(`world.${prod.id}`);
    await Promise.all([
      world.loadChunk(0, 0),
      world.loadChunk(1, 0),
      world.loadChunk(0, 1),
      world.loadChunk(1, 1),
    ]);
    const surfY = world.heightAt(10, 0);
    const subSpan = world.sampleVerticalSpanAt(10, 0, 12.2);
    const subY = world.heightAt(10, 0, 12.2);
    assert.ok(surfY !== undefined && subSpan?.subterranean === true);
    assert.ok(subY !== undefined && subY < surfY - 2, `subY=${subY} < surfY=${surfY}`);
    assert.ok(subSpan.ceilingY > subSpan.floorY + 2.5);
    assert.equal(world.isWalkableAt(10, 0, 12.2), true, 'tunnel floor near refY is walkable');
    assert.ok(world.getActiveSubterraneanLights().length > 0, 'sub lights active during daytime');
    const route = world.findPath([-36, 12, 0], [36, 12, 0]);
    assert.equal(route.found, true);
    const branchRoute = world.findPath([-22, 12, 0], [0, 12, -14]);
    assert.equal(branchRoute.found, true, '3D findPath routes into north_spur branch');
    assert.ok(
      branchRoute.waypoints.some((w) => w[2] < -10),
      'branch route reaches spur end',
    );
    world.dispose();
    rt.dispose();

    const all = generateAllRuntimeSdks(assetIds);
    const unityCs = all.unity.find((f) => f.fileName === 'AshfoxRuntime.cs')!.content;
    const unityWater = all.unity.find((f) => f.fileName === 'AshfoxWorldWater.shader')!.content;
    assert.ok(unityCs.includes('SampleVerticalSpanAt') && unityCs.includes('HeightAt('));
    assert.ok(unityCs.includes('GetActiveSubterraneanLights'));
    assert.ok(unityCs.includes('vSkyAccess'));
    assert.ok(unityWater.includes('ashfoxWaterReflectionAccess(vSkyAccess)'));

    const godotGd = all.godot.find((f) => f.fileName === 'ashfox_runtime.gd')!.content;
    const godotWater = all.godot.find((f) => f.fileName === 'ashfox_world_water.gdshader')!.content;
    assert.ok(godotGd.includes('sample_vertical_span_at') && godotGd.includes('height_at'));
    assert.ok(godotGd.includes('get_active_subterranean_lights'));
    assert.ok(godotGd.includes('v_sky_access'));
    assert.ok(godotWater.includes('ashfoxWaterReflectionAccess(v_sky_access)'));
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
};

const testStackedSubterraneanCaps = (): void => {
  const src = `ashfox 1
world stacked_caves {
  terrain { size = 64u; chunk_size = 64u; seed = 9; hydrology { rivers = 0; lakes = false; } }
  region plateau { landform = continent; at = (0, 0); radius = 64; elevation = 52; climate = temperate; blend = 0; }
  cave lower_bore { profile = bored_tunnel; entrance = (-24, 2, 0); exit = (24, 2, 0); path = [(0, 2, 0)]; radius = 3; height = 4; }
  cave upper_vault { profile = masonry_vault; entrance = (0, 12, -24); exit = (0, 12, 24); path = [(0, 12, 0)]; radius = 3; height = 4; }
}`;
  const prod = compileTestWorld(parseWorldSource(src, 'stacked.ashfox'));
  const capReg = buildVoxelRegionMesh(prod, -8, -8, 16, 1);
  const capBuf = capReg.terrain;
  const ys: number[] = [];
  for (let i = 0; i < capBuf.indices.length; i += 3) {
    const ia = capBuf.indices[i]! * 3;
    const ib = capBuf.indices[i + 1]! * 3;
    const ic = capBuf.indices[i + 2]! * 3;
    const minX = Math.min(capBuf.positions[ia]!, capBuf.positions[ib]!, capBuf.positions[ic]!);
    const maxX = Math.max(capBuf.positions[ia]!, capBuf.positions[ib]!, capBuf.positions[ic]!);
    const minZ = Math.min(
      capBuf.positions[ia + 2]!,
      capBuf.positions[ib + 2]!,
      capBuf.positions[ic + 2]!,
    );
    const maxZ = Math.max(
      capBuf.positions[ia + 2]!,
      capBuf.positions[ib + 2]!,
      capBuf.positions[ic + 2]!,
    );
    if (minX <= 0 && maxX >= 0 && minZ <= 0 && maxZ >= 0) ys.push(capBuf.positions[ia + 1]!);
  }
  assert.ok(
    ys.some((y) => y >= 1 && y <= 3) && ys.some((y) => y >= 5 && y <= 7),
    'emits lower cave caps',
  );
  assert.ok(
    ys.some((y) => y >= 11 && y <= 13) && ys.some((y) => y >= 15 && y <= 17),
    'emits upper crossing cave caps',
  );
};

const runAll = async (): Promise<void> => {
  testGrammarAndProfiles();
  testThroughTunnelOverburdenAndLod();
  testRiverOverburdenCenoteAndProfiles();
  testBasementExcavationCoupling();
  testStackedSubterraneanCaps();
  await testThreeUnityGodotSdkQueries();
};

const pending = runAll();
(
  globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] }
).__ashfoxEngineTestPromises?.push(pending);
