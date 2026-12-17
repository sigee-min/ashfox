import { registerTest } from '../support/pending';
import { fullLandUse } from '../../src/compiler/world/landUseView';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { decodePngBytesRgba } from '../../src';
import { voxelAt } from '../../src/compiler/structure/spatial';
import { structureFrameOffset } from '../../src/compiler/structure/spatial';
import type { WorldProduct } from '../../src/compiler/world/contract';
import { kitReferences } from '../../src/compiler/world/dressing/kits';
import { zoneItems } from '../../src/compiler/world/dressing/selection';
import { solveSite } from '../../src/compiler/world/dressing/solveSite';
import { isPointInPlacement, placementLocalOffset } from '../../src/compiler/world/footprint';
import { isFloraHardExcludedLandUse } from '../../src/compiler/world/landUse';
import { missingDoorSteps } from '../../src/compiler/world/village/facade';
import type { PropPose } from '../../src/compiler/world/village/propSite';
import { district } from '../support/district';
import { makeCtx } from '../support/dressing';
import { testWorldAmbient } from '../support/look';
import { WorldInputError } from '../../src/project/world';
import {
  buildWorldGltfBundle,
  type WorldGltfBundle,
} from '../../src/export/targets/gltf/world/worldGltf';
import { compileWorkspaceSprite } from '../../src/compiler/directory/models';
import {
  createFloraAtlasBuilder,
  floraCellUvRect,
} from '../../src/export/targets/gltf/world/floraAtlas';

const buildFloraAtlasPng = createFloraAtlasBuilder(compileWorkspaceSprite);
import {
  columnGridIndex,
  isWetColumn,
  lodColumnCentre,
  sampleVoxelColumnWater,
  worldLod0ColumnGrid,
} from '../../src/export/targets/gltf/world/worldColumns';
import { parseWorldSource } from '../../src/project/world';
import { compileTestWorld } from '../support/world';
import { decodePrimitive, parseGlb } from './blockglb';

const validator = require('gltf-validator') as {
  validateBytes: (
    bytes: Uint8Array,
    options?: {
      externalResourceFunction: (uri: string) => Promise<Uint8Array>;
    },
  ) => Promise<{
    issues: { numErrors: number; numWarnings: number; messages: unknown[] };
  }>;
};

const decodePngRgba = (png: Uint8Array) => {
  const dec = decodePngBytesRgba(png);
  assert.ok(dec, 'valid PNG bytes');
  return dec;
};

const worldSource = (sunElev: string, sunAzim: string): string => `ashfox 1
world flora_ao_probe {
  import "../structures/tavern.ashfox" as tavern;
  terrain { size = 128u; chunk_size = 64u; streaming = true; sea_level = 0; ocean_floor = -16; seed = 23; erosion { hydraulic = 0.5; thermal = 0.35; } hydrology { rivers = 3; lakes = true; } }
  look { preset = golden_hour; sun_elevation = ${sunElev}; sun_azimuth = ${sunAzim}; }
  region meadow { landform = basin; at = (-18, 12); radius = 78; elevation = 26; climate = temperate; blend = 16; }
  region highland { landform = ridged_spire; at = (32, -26); radius = 38; elevation = 58; climate = tundra; blend = 12; }
  settlement hamlet { at = (-26, 22); radius = 16; safe_zone = 20; flatten { blend = 10; } plan = main_street; center = none; dressing = low; infill = false; buildings { use inn : tavern { offset = (0, 0, 0); facing = south; } } }
  road trade_road { from = hamlet; to = (36, 20); width = 5; max_slope = 0.3; surface = cobble; }
}`;

const validateAllChunks = async (bundle: WorldGltfBundle, label: string): Promise<void> => {
  const files = new Map(bundle.textures.map((t) => [t.path, t.bytes]));
  for (const chunk of bundle.chunks) {
    const rep = await validator.validateBytes(chunk.glbBytes, {
      externalResourceFunction: async (uri) => files.get(`chunks/${uri}`) ?? new Uint8Array(),
    });
    assert.equal(
      rep.issues.numErrors,
      0,
      `${label} ${chunk.glbPath}: ${JSON.stringify(rep.issues.messages)}`,
    );
    assert.equal(
      rep.issues.numWarnings,
      0,
      `${label} ${chunk.glbPath}: ${JSON.stringify(rep.issues.messages)}`,
    );
  }
};

const verifyTextures = (bundle: WorldGltfBundle): void => {
  const aoTex = bundle.textures.find((t) => t.path === 'chunks/textures/terrain_ao_lut.png');
  const floraTex = bundle.textures.find((t) => t.path === 'chunks/textures/flora_base.png');
  assert.ok(aoTex && floraTex, 'bundle ships terrain_ao_lut.png and flora_base.png');
  const aoImg = decodePngRgba(aoTex.bytes);
  assert.equal(aoImg.width, 16);
  assert.equal(aoImg.height, 4);
  for (let x = 1; x < aoImg.width; x += 1) {
    assert.ok(
      aoImg.rgba[x * 4]! > aoImg.rgba[(x - 1) * 4]!,
      'AO LUT R channel ramps monotonically',
    );
  }
  assert.equal(aoImg.rgba[0], 0);
  assert.equal(aoImg.rgba[(aoImg.width - 1) * 4], 255);

  assert.equal(
    Buffer.compare(floraTex.bytes, buildFloraAtlasPng().bytes),
    0,
    'bundle ships the default compiled flora atlas (see floraatlas.test.ts)',
  );
};

const verifyFloraAndAo = (product: WorldProduct, bundle: WorldGltfBundle): void => {
  const hf = product.heightfield;
  const [ru0, rv0, ru1, rv1] = floraCellUvRect('cattail_reeds_upper');
  let floraCount = 0;
  let yardFloraCount = 0;
  let reedHits = 0;
  let singleCrossQuads = 0;
  let doubleStackQuads = 0;
  let flowerbedQuads = 0;
  let minTerrainUv1 = 1;
  let maxTerrainUv1 = 0;
  const seamMap = new Map<string, number>();

  for (const chunk of bundle.chunks) {
    const { doc, bin } = parseGlb(chunk.glbBytes);
    const terrainMat = doc.materials!.find((m) => m.name === 'world_voxel_terrain_pbr');
    assert.ok(terrainMat?.occlusionTexture, `${chunk.glbPath} terrain has occlusionTexture`);
    assert.equal(terrainMat.occlusionTexture.texCoord, 1);
    assert.equal(terrainMat.occlusionTexture.strength, 0.65);
    const occTex = doc.textures![terrainMat.occlusionTexture.index]!;
    assert.equal(doc.images![occTex.source!]?.uri, 'textures/terrain_ao_lut.png');
    assert.equal(doc.samplers![occTex.sampler!]?.wrapS, 33071);
    assert.equal(doc.samplers![occTex.sampler!]?.magFilter, 9729);

    const lod0 = doc.nodes.find((n) => n.name === `c_${chunk.cx}_${chunk.cz}_LOD0`)!;
    const lod0Prim = doc.meshes[lod0.mesh!]!.primitives[0]!;
    assert.ok(lod0Prim.attributes.TEXCOORD_1 !== undefined, 'LOD0 terrain carries TEXCOORD_1');
    assert.equal(lod0Prim.attributes.COLOR_0, undefined, 'LOD0 terrain carries no COLOR_0');
    const tMesh = decodePrimitive(doc, bin, lod0, 0);
    const tPos = tMesh.positions;
    const tNrm = tMesh.normals;
    const tUv1 = tMesh.uv1;
    for (let i = 0; i < tUv1.length / 2; i += 1) {
      const u = tUv1[i * 2]!;
      minTerrainUv1 = Math.min(minTerrainUv1, u);
      maxTerrainUv1 = Math.max(maxTerrainUv1, u);
      if (
        tNrm[i * 3 + 1]! > 0.9 &&
        (Math.abs(tPos[i * 3]!) < 1e-3 || Math.abs(tPos[i * 3 + 2]!) < 1e-3)
      ) {
        const key = `${Math.round(tPos[i * 3]!)}:${Math.round(tPos[i * 3 + 1]!)}:${Math.round(tPos[i * 3 + 2]!)}`;
        const prev = seamMap.get(key);
        if (prev === undefined) seamMap.set(key, u);
        else
          assert.ok(Math.abs(prev - u) < 1e-5, `chunk seam AO mismatch at ${key}: ${prev} vs ${u}`);
      }
    }

    for (const lod of [1, 2]) {
      const lodNode = doc.nodes.find((n) => n.name === `c_${chunk.cx}_${chunk.cz}_LOD${lod}`)!;
      const kids = (lodNode.children ?? []).map((idx) => doc.nodes[idx]!.name ?? '');
      assert.equal(
        kids.some((k) => k.endsWith('_flora')),
        false,
        `LOD${lod} must have no flora child`,
      );
    }

    const floraNode = doc.nodes.find((n) => n.name === `c_${chunk.cx}_${chunk.cz}_LOD0_flora`);
    if (!floraNode) continue;
    const floraNodeIdx = doc.nodes.indexOf(floraNode);
    assert.ok(
      doc.nodes[0]!.children?.includes(floraNodeIdx),
      'flora is a chunk-root sibling independent of 48m LOD0 cutoff',
    );
    assert.equal(
      lod0.children?.includes(floraNodeIdx) ?? false,
      false,
      'flora is not nested inside LOD0',
    );
    const floraMesh = doc.meshes[floraNode.mesh!]!;
    const floraPrim = floraMesh.primitives[0]!;
    const floraMat = doc.materials![floraPrim.material!]!;
    assert.equal(floraMat.name, 'world_flora_mask');
    assert.equal(floraMat.alphaMode, 'MASK');
    assert.equal(floraMat.alphaCutoff, 0.5);
    assert.equal(floraMat.doubleSided, true);
    assert.equal(floraMat.extras?.ashfoxFlora?.windSway, true);
    const floraTexRef = doc.textures![floraMat.pbrMetallicRoughness!.baseColorTexture!.index!]!;
    assert.equal(
      doc.samplers![floraTexRef.sampler!]?.magFilter,
      9728,
      'flora atlas sampler uses NEAREST magFilter',
    );
    assert.ok(floraPrim.attributes.COLOR_0 !== undefined, 'flora carries linear COLOR_0 tint');

    const fMesh = decodePrimitive(
      doc,
      bin,
      { ...floraNode, translation: lod0.translation, scale: lod0.scale },
      0,
    );
    const fPos = fMesh.positions;
    const fNrm = fMesh.normals;
    const fUv = fMesh.uvs;
    const fUv1 = fMesh.uv1;
    const stepM = worldLod0ColumnGrid(hf).step;
    const landUse = fullLandUse(product.landUse);
    const cellQuadCounts = new Map<string, number>();
    for (let i = 0; i < fPos.length / 3; i += 4) {
      const cx = (fPos[i * 3]! + fPos[(i + 1) * 3]! + fPos[(i + 2) * 3]! + fPos[(i + 3) * 3]!) / 4;
      const cz =
        (fPos[i * 3 + 2]! +
          fPos[(i + 1) * 3 + 2]! +
          fPos[(i + 2) * 3 + 2]! +
          fPos[(i + 3) * 3 + 2]!) /
        4;
      const cKey = `${Math.floor(cx)}:${Math.floor(cz)}`;
      cellQuadCounts.set(cKey, (cellQuadCounts.get(cKey) ?? 0) + 1);
      const ySpan =
        Math.max(
          fPos[i * 3 + 1]!,
          fPos[(i + 1) * 3 + 1]!,
          fPos[(i + 2) * 3 + 1]!,
          fPos[(i + 3) * 3 + 1]!,
        ) -
        Math.min(
          fPos[i * 3 + 1]!,
          fPos[(i + 1) * 3 + 1]!,
          fPos[(i + 2) * 3 + 1]!,
          fPos[(i + 3) * 3 + 1]!,
        );
      if (ySpan < 0.05) {
        flowerbedQuads += 1;
        assert.equal(fUv1[i * 2 + 1], 0, 'flowerbed quad has tVert = 0');
      } else {
        assert.ok(Math.abs(ySpan - stepM) < 0.03, `upright 1:1 quad height=${ySpan}`);
        const cardH = Math.floor(fUv1[i * 2]!) / 64;
        if (cardH > 1.5) doubleStackQuads += 1;
        else singleCrossQuads += 1;
      }
    }
    for (const [cKey, qCount] of cellQuadCounts) {
      assert.ok(
        qCount === 1 || qCount === 2 || qCount === 4,
        `1 block = max 1 plant at ${cKey} (got ${qCount} quads)`,
      );
    }
    for (let i = 0; i < fPos.length / 3; i += 1) {
      const [wx, wy, wz] = [fPos[i * 3]!, fPos[i * 3 + 1]!, fPos[i * 3 + 2]!];
      const [nx, ny, nz] = [fNrm[i * 3]!, fNrm[i * 3 + 1]!, fNrm[i * 3 + 2]!];
      assert.ok(Math.abs(Math.hypot(nx, ny, nz) - 1) < 0.015, 'flora normal unit length');
      assert.ok(ny >= 0.96, `flora normal upward-biased spherical (got ny=${ny})`);
      const lu = landUse.sample(wx, wz);
      assert.equal(
        isFloraHardExcludedLandUse(lu),
        false,
        `flora inside hard-excluded zone (${lu}) at (${wx}, ${wz})`,
      );
      if (lu === 'village_yard') yardFloraCount += 1;
      const cx = lodColumnCentre(hf, wx, stepM);
      const cz = lodColumnCentre(hf, wz, stepM);
      const gIdx = columnGridIndex(hf, cx, cz);
      assert.ok(hf.roadMask[gIdx]! < 0.22, `flora on road at (${wx}, ${wz})`);
      const col = sampleVoxelColumnWater(product, cx, cz);
      assert.equal(
        isWetColumn(col.height, col.waterLevel),
        false,
        `flora underwater at (${wx}, ${wz})`,
      );
      assert.ok(wy > hf.seaLevel - 0.1, `flora below sea level at (${wx}, ${wz})`);
      for (const s of product.settlements) {
        for (const pl of s.placements) {
          assert.equal(
            isPointInPlacement(pl, wx, wz, 0.5),
            false,
            `flora inside placement ${pl.alias}`,
          );
        }
      }
      const fu = fUv[i * 2]!;
      const fv = fUv[i * 2 + 1]!;
      if (fu >= ru0 - 1e-4 && fu <= ru1 + 1e-4 && fv >= rv0 - 1e-4 && fv <= rv1 + 1e-4)
        reedHits += 1;
      floraCount += 1;
    }
  }

  assert.ok(floraCount > 100, `expected ground flora vertices, got ${floraCount}`);
  assert.ok(yardFloraCount > 0, 'expected unpaved village_yard flora plants');
  assert.ok(reedHits > 0, 'expected riverbank cattail reeds upper half near water');
  assert.ok(
    singleCrossQuads > 0 && doubleStackQuads > 0 && flowerbedQuads > 0,
    `expected cross/double/flowerbed forms (cross=${singleCrossQuads}, double=${doubleStackQuads}, bed=${flowerbedQuads})`,
  );
  assert.ok(
    minTerrainUv1 < 0.85 && maxTerrainUv1 > 0.95,
    `expected AO variation (${minTerrainUv1}..${maxTerrainUv1})`,
  );
  assert.ok(seamMap.size > 10, 'checked terrain AO equality across chunk seams');
};

const run = async (): Promise<void> => {
  const product = compileTestWorld(
    parseWorldSource(worldSource('18deg', '220deg'), 'flora_ao.ashfox'),
  );
  const bundle = buildWorldGltfBundle(product);
  verifyTextures(bundle);
  await validateAllChunks(bundle, 'default');
  verifyFloraAndAo(product, bundle);

  // Disabled settings: floraDensity = 0 removes flora nodes; aoStrength = 0 disables occlusion strength.
  const disabledBundle = buildWorldGltfBundle(product, {
    world: { floraDensity: 0, aoStrength: 0 },
  });
  await validateAllChunks(disabledBundle, 'disabled');
  for (const chunk of disabledBundle.chunks) {
    const { doc } = parseGlb(chunk.glbBytes);
    assert.equal(
      doc.nodes.some((n) => n.name?.endsWith('_flora')),
      false,
      'floraDensity=0 emits no flora',
    );
    assert.equal(
      doc.materials!.some((m) => m.name === 'world_flora_mask'),
      false,
    );
    const tMat = doc.materials!.find((m) => m.name === 'world_voxel_terrain_pbr')!;
    assert.equal(tMat.occlusionTexture?.strength, 0, 'aoStrength=0 sets occlusion strength to 0');
  }

  // G6 check: sun angle never mutates exported GLB bytes (while baked isotropic skylight does).
  const relit = compileTestWorld(
    parseWorldSource(worldSource('55deg', '45deg'), 'flora_ao.ashfox'),
  );
  const relitBundle = buildWorldGltfBundle(relit);
  const sha = (b: Uint8Array) => crypto.createHash('sha256').update(b).digest('hex');
  for (let i = 0; i < bundle.chunks.length; i += 1) {
    assert.equal(
      sha(bundle.chunks[i]!.glbBytes),
      sha(relitBundle.chunks[i]!.glbBytes),
      'G6 chunk invariance',
    );
  }
  assert.equal(
    sha(bundle.horizonGlbBytes),
    sha(relitBundle.horizonGlbBytes),
    'G6 horizon invariance',
  );

  // Direct compileTestWorld sanity check with elevated floraDensity & aoStrength.
  const direct = compileTestWorld(
    parseWorldSource(worldSource('24deg', '180deg'), 'direct.ashfox'),
  );
  assert.ok(
    buildWorldGltfBundle(direct, {
      world: { floraDensity: 1.5, aoStrength: 0.85 },
    }).chunks.length > 0,
  );
  console.log('worldflora: corner AO, wet-band, cliff strata, and 2.5D ground flora verified');
};

registerTest(run());

// Scatter scale validation, dressing kits/site solver & crossroads village craft checks.
{
  const wScale = (scale?: string) =>
    `ashfox 1\nworld scatter_scale { terrain { size = 128u; chunk_size = 64u; } scatter trees { asset = oak_tree; ${scale === undefined ? '' : `scale = ${scale};`} } }`;
  for (const [scale, range] of [
    [undefined, [0.85, 1.15]],
    ['1.5', [1.5, 1.5]],
    ['(0.5, 1.5)', [0.5, 1.5]],
    ['(1, 1)', [1, 1]],
  ] as const) {
    assert.deepEqual(
      parseWorldSource(wScale(scale), 'scatter_scale.ashfox').scatters[0]?.scaleRange,
      range,
    );
  }
  const ovf = '9'.repeat(310);
  for (const [scale, loc, exp] of [
    ['0', '0', 'positive scale'],
    ['(0, 1)', '0', 'positive scale minimum'],
    ['(1, 0)', '0', 'positive scale maximum'],
    ['(-1, 1)', '-1', 'positive scale minimum'],
    ['(1, -1)', '-1', 'positive scale maximum'],
    ['(NaN, 1)', 'NaN', 'finite numeric literal'],
    [`(1, ${ovf})`, ovf, 'positive scale maximum'],
    ['(1.5, 0.5)', '(1.5, 0.5)', 'scale minimum <= maximum'],
    ['(1, 2, 3)', '(1, 2, 3)', 'scale (min, max) tuple'],
  ] as const) {
    const src = wScale(scale);
    assert.throws(
      () => parseWorldSource(src, 'scatter_scale.ashfox'),
      (e: unknown) => {
        assert.ok(e instanceof WorldInputError && e.detail.expected === exp);
        const d = e.diagnostics[0]!;
        assert.ok(
          d.code === 'world.syntax' &&
            d.file === 'scatter_scale.ashfox' &&
            src.slice(d.location!.span!.start.offset, d.location!.span!.end.offset) === loc,
        );
        return true;
      },
    );
  }

  const kitSrc =
    'ashfox 1\nmodule kits { export design Supply : dressing_kit { zone = yard; when = { tags = { any = [dwelling]; }; tier = (1, 3); }; items = [{ query = { all = [crates]; }; at = wall; spacing = 2.5m; chance = 0.4; }, { asset = village_woodpile; at = corner; count = (0, 1); }]; budget = { per_site = 1; }; } export design Local : dressing_theme { kits = [Supply]; } }';
  const readKit = (text: string) =>
    testWorldAmbient('local.ashfox', new Map([['library/std/world/dressing/kits.ashfox', text]]));
  const { kits } = readKit(kitSrc),
    { env, village } = makeCtx();
  const site = {
    env: { ...env, kits },
    village: { ...village, theme: { ...village.theme, dressing: [...kits.keys()] } },
  };
  const items = zoneItems(site, 'yard', ['dwelling']);
  assert.deepEqual(
    [items.length, items[0]!.asset, items[0]!.spacing, items[0]!.count],
    [1, 'village_crates', 2.5, [1, 1]],
  );
  assert.deepEqual(zoneItems(site, 'yard', ['workshop']), []);
  assert.deepEqual(
    zoneItems({ ...site, village: { ...site.village, tier: 'metropolis' } }, 'yard', ['dwelling']),
    [],
  );
  assert.deepEqual([...kitReferences(kits).fixtures], ['village_crates', 'village_woodpile']);
  for (const [b, a, rx] of [
    ['[Supply]', '[Supply, Supply]', /Repeated dressing kit/],
    ['(0, 1)', '(2, 1)', /Invalid dressing range/],
    ['[crates]', '[no_inventory]', /no matching fixture/],
    ['at = wall;', 'at = wall; mount = span;', /span mounts/],
    ['query =', 'asset = village_crates; query =', /one asset or query/],
  ] as const) {
    assert.throws(() => readKit(kitSrc.replace(b, a)), rx);
  }
  const [req] = zoneItems(
    {
      ...site,
      env: {
        ...env,
        kits: readKit(
          kitSrc.replace('chance = 0.4', 'count = (4, 4)').replace('per_site = 1', 'per_site = 3'),
        ).kits,
      },
    },
    'yard',
    ['dwelling'],
  );
  assert.deepEqual(req!.count, [3, 3]);
  const accepted: number[] = [],
    cells = [0, 1, 2, 3.5, 5, 6, 9].map((x) => ({ at: [x, 0] as const, facingDeg: 90 }));
  assert.equal(
    solveSite(req!)(
      cells,
      (avail) => {
        for (const p of avail) {
          if (p.at[0] === 0) continue;
          accepted.push(p.at[0]);
          return p;
        }
        return null;
      },
      Infinity,
    ),
    3,
  );
  assert.deepEqual(accepted, [1, 3.5, 6]);
  const group = solveSite(req!),
    first = (poses: Iterable<PropPose>) => poses[Symbol.iterator]().next().value ?? null;
  assert.deepEqual(
    [
      group(cells.slice(0, 3), first, Infinity),
      group(cells.slice(2), first, Infinity),
      group(cells.slice(-1), first),
    ],
    [1, 2, 0],
  );

  const w = district('crossroads'),
    millbank = w.settlements.find((s) => s.name === 'millbank')!,
    vil = millbank.village!;
  const ofKind = (k: string) => vil.props.filter((p) => p.kind === k);
  for (const [role, asset] of Object.entries({
    inn: 'sign_tavern',
    forge: 'sign_forge',
    shop: 'sign_shop',
  })) {
    const b = millbank.placements.find((p) => p.building?.tags.includes(role))!;
    const sign = vil.props.find((p) => p.id === `shop_sign_${b.alias}`)!;
    assert.ok(sign.asset === asset && sign.facingDeg === b.facingDeg);
    const grid = w.structures![b.structure]!.grid!,
      [ox, , oz] = structureFrameOffset(grid),
      [lx, lz] = placementLocalOffset(b, sign.position[0], sign.position[2]);
    const [x, front] = [Math.floor(lx - ox), Math.round(lz - 0.5 - oz)];
    assert.ok(voxelAt(grid, x, 3, front - 1) > 0 && voxelAt(grid, x, 3, front) < 1);
  }
  const treads = (w.civilBlocks ?? []).filter((b) => b.kind === 'staircase' && b.shape === 'stair');
  let raised = 0;
  for (const p of millbank.placements) {
    const c = missingDoorSteps(w.structures![p.structure]!),
      steps = treads.filter((b) => b.ownerId === `millbank.${p.alias}`);
    assert.equal(steps.length, c.length);
    for (const b of steps) {
      assert.equal(b.y, p.padElevation);
      const [lx, lz] = placementLocalOffset(p, b.x + 0.5, b.z + 0.5);
      assert.ok(c.some(([x, z]) => Math.hypot(x - lx, z - lz) < 0.01));
      const climb = { 0: [0, -1], 90: [1, 0], 180: [0, 1], 270: [-1, 0] }[b.facing]!;
      assert.ok(placementLocalOffset(p, b.x + 0.5 + climb[0]!, b.z + 0.5 + climb[1]!)[1] < lz);
    }
    raised += c.length;
  }
  assert.ok(raised >= 5);
  const stalls = ofKind('market_stall').map((p) => p.asset);
  assert.ok(
    stalls.length >= 3 &&
      new Set(stalls).size === stalls.length &&
      ofKind('notice_board').length === 1,
  );
  assert.ok(
    ['orchard_tree', 'blossom_maple'].includes(vil.props.find((p) => p.id === 'tree_plaza')!.asset),
  );
  for (const kind of ['herb_pots', 'laundry', 'wheelbarrow', 'hitching_rail', 'bush', 'hedge'])
    assert.ok(ofKind(kind).length > 0, kind);
  assert.ok(
    ofKind('hitching_rail').some((p) =>
      p.id.includes(`_${millbank.placements.find((x) => x.alias === 'lot_lodge')!.alias}_`),
    ),
  );
}
