import assert from 'node:assert/strict';
import type { WorldProduct } from '../../src/compiler/world/contract';
import { attachStructureLods } from '../../src/export/targets/gltf/lod/lodEmit';
import { buildStructureGltf } from '../../src/export/targets/gltf/structure/structureGltf';
import { BLOOM_PIXEL_SPRITES } from '../../src/export/targets/gltf/world/worldFloraBlooms';
import { FOLIAGE_PIXEL_SPRITES } from '../../src/export/targets/gltf/world/worldFloraPixels';
import {
  FLORA_ATLAS_PX,
  FLORA_CELL_IDS,
  FLORA_SPRITE_GRID,
  FLORA_UPSCALE,
  floraCellUvRect,
} from '../../src/export/targets/gltf/world/worldFloraTex';
import { buildWorldGltfBundle } from '../../src/export/targets/gltf/world/worldGltf';
import {
  RING_METRES_PER_BLOCK_M,
  worldLodDistances,
} from '../../src/export/targets/gltf/world/worldLodRing';
import { buildVoxelRegionMesh } from '../../src/export/targets/gltf/world/worldMesh';
import { parseWorldSource } from '../../src/project/world';
import { sliceShowcaseWorkspaceCached } from '../support/showcasecache';
import { compileTestWorld } from '../support/world';

interface ParsedGlbDoc {
  extensionsUsed?: string[];
  nodes: {
    name?: string;
    mesh?: number;
    children?: number[];
    extras?: {
      ashfoxTier?: number;
      ashfoxRole?: string;
      ashfoxCastShadow?: boolean;
      cullDistanceM?: number;
      ashfoxLod?: { distances?: number[]; sphere?: number[]; hysteresis?: number };
    };
  }[];
  meshes: {
    name?: string;
    primitives: {
      attributes: Record<string, number>;
      indices?: number;
      material?: number;
    }[];
    extras?: { ashfoxRole?: string; ashfoxCastShadow?: boolean };
  }[];
  accessors: {
    bufferView: number;
    componentType: number;
    normalized?: boolean;
    count: number;
    type: string;
  }[];
  bufferViews: { byteStride?: number }[];
}

const parseGlbJson = (glb: Uint8Array): ParsedGlbDoc => {
  const dv = new DataView(glb.buffer, glb.byteOffset, glb.byteLength);
  const jsonLen = dv.getUint32(12, true);
  return JSON.parse(
    Buffer.from(glb.buffer, glb.byteOffset + 20, jsonLen).toString('utf8'),
  ) as ParsedGlbDoc;
};

const verifyChunkDoc = (doc: ParsedGlbDoc): boolean => {
  assert.ok(!doc.extensionsUsed?.includes('MSFT_lod'), 'MSFT_lod must be absent');
  assert.ok(!doc.extensionsUsed?.includes('KHR_materials_ior'), 'KHR_materials_ior must be absent');
  const root = doc.nodes[0]!;
  const rootChildren = root.children ?? [];
  const lodChildren = rootChildren.filter(
    (idx) => doc.nodes[idx]!.extras?.ashfoxTier !== undefined,
  );
  assert.equal(lodChildren.length, 3, 'root has direct [LOD0, LOD1, LOD2] children');
  assert.equal(root.extras?.ashfoxLod?.hysteresis, 0.15);
  assert.equal(root.extras?.ashfoxLod?.sphere?.length, 4);
  assert.deepEqual(root.extras?.ashfoxLod?.distances, [0, 40, 80]);

  for (let t = 0; t < 3; t += 1) {
    const lodNode = doc.nodes[lodChildren[t]!]!;
    assert.equal(lodNode.extras?.ashfoxTier, t);
    assert.equal(lodNode.extras?.ashfoxRole, 'terrain');
    assert.equal(lodNode.extras?.ashfoxCastShadow, t < 2);
    const mesh = doc.meshes[lodNode.mesh!]!;
    const prim = mesh.primitives[0]!;
    assert.equal(prim.attributes.TANGENT, undefined, 'chunk terrain drops TANGENT');
    const uv1Acc = doc.accessors[prim.attributes.TEXCOORD_1!]!;
    const posAcc = doc.accessors[prim.attributes.POSITION!]!;
    assert.equal(uv1Acc.componentType, 5123);
    assert.equal(uv1Acc.normalized, true);
    assert.equal(uv1Acc.bufferView, posAcc.bufferView);
    assert.equal(doc.bufferViews[posAcc.bufferView]!.byteStride, 20);
  }
  return verifyChunkRolesAndFlora(doc);
};

const verifyChunkRolesAndFlora = (doc: ParsedGlbDoc): boolean => {
  let checkedFlora = false;
  for (const n of doc.nodes) {
    const role = n.extras?.ashfoxRole;
    if (role === 'water' || role === 'flora_ground' || role === 'leaf_shell') {
      assert.equal(n.extras?.ashfoxCastShadow, false);
    }
    if (n.name?.endsWith('_flora') && n.mesh !== undefined) {
      const fp = doc.meshes[n.mesh]!.primitives[0]!;
      const posCount = doc.accessors[fp.attributes.POSITION!]!.count;
      const idxCount = doc.accessors[fp.indices!]!.count;
      assert.equal(posCount % 4, 0, 'ground _flora uses 4-vertex quad cards');
      assert.equal(idxCount, (posCount / 4) * 6, 'ground _flora uses 2 tris (6 indices) per quad');
      assert.equal(n.extras?.ashfoxRole, 'flora_ground');
      assert.equal(n.extras?.cullDistanceM, 132);
      assert.ok(
        doc.nodes[0]!.children?.includes(doc.nodes.indexOf(n)),
        'ground _flora is a chunk-root sibling independent of 48m LOD0 cutoff',
      );
      checkedFlora = true;
    }
  }
  return checkedFlora;
};

const verifyChunkCanonicalLayout = (): void => {
  const src = `ashfox 1
world canonical_demo {
  terrain { size = 128u; chunk_size = 64u; seed = 11; sea_level = 0; ocean_floor = -16; hydrology { rivers = 1; lakes = true; } }
  region meadow { landform = continent; at = (0, 0); radius = 56; elevation = 8; climate = temperate; }
}`;
  const product = compileTestWorld(parseWorldSource(src, 'canonical_demo.ashfox'));
  assert.equal(RING_METRES_PER_BLOCK_M, 40);
  assert.deepEqual(worldLodDistances(product.heightfield), [0, 40, 80]);

  const bundle = buildWorldGltfBundle(product);
  assert.ok(bundle.chunks.length > 0);
  let checkedFlora = false;
  for (const chunk of bundle.chunks) {
    if (verifyChunkDoc(parseGlbJson(chunk.glbBytes))) checkedFlora = true;
  }
  assert.ok(checkedFlora, 'verified ground _flora 4-vertex quad card layout');

  const hDoc = parseGlbJson(bundle.horizonGlbBytes);
  assert.ok(!hDoc.extensionsUsed?.includes('KHR_materials_ior'));
  assert.equal(hDoc.nodes[0]!.extras?.ashfoxRole, 'horizon');
  assert.equal(hDoc.nodes[0]!.extras?.ashfoxCastShadow, false);
};

const verifyStructureRoles = (): void => {
  const core = sliceShowcaseWorkspaceCached({ structures: ['alpine_snag'] });
  const sProd = core.products.find(
    (p) => p.kind === 'structure' && p.entry.entryName === 'alpine_snag',
  );
  assert.ok(sProd && sProd.kind === 'structure');
  const compiled = attachStructureLods(
    buildStructureGltf(sProd.structure).compiled,
    sProd.structure,
  );
  const root = compiled.document.nodes[0]!;
  const tierNodes = (root.children ?? [])
    .map((idx) => compiled.document.nodes[idx]!)
    .filter((n) => n.extras?.ashfoxTier !== undefined);
  assert.deepEqual(
    tierNodes.map((n) => n.extras?.ashfoxTier),
    [0, 1, 2],
  );
  assert.equal(root.extras?.ashfoxLod?.hysteresis, 0.15);
  const roles = compiled.document.nodes.map((n) => n.extras?.ashfoxRole).filter(Boolean);
  assert.ok(roles.includes('structure_shell'));
};

const FLAT_PLATEAU_WORLD = `ashfox 1
world canyon_flat {
  terrain { size = 64u; chunk_size = 64u; seed = 7; sea_level = -8; ocean_floor = -16; }
  region plateau { landform = continent; at = (0, 0); radius = 32; elevation = 12; climate = arid; }
}`;

const minFloorAo = (mesh: ReturnType<typeof buildVoxelRegionMesh>): number => {
  let min = 1;
  const uv1 = mesh.terrain.uv1!;
  for (let i = 0; i < mesh.terrain.positions.length; i += 3) {
    const [x, y, z] = [
      mesh.terrain.positions[i]!,
      mesh.terrain.positions[i + 1]!,
      mesh.terrain.positions[i + 2]!,
    ];
    if (Math.abs(x) < 1.5 && Math.abs(z) < 8 && Math.abs(y - 12) < 0.2) {
      min = Math.min(min, uv1[(i / 3) * 2]!);
    }
  }
  return min;
};

const makeFlatProduct = (base: WorldProduct, floorY: number): WorldProduct => ({
  ...base,
  heightfield: {
    ...base.heightfield,
    heights: new Float32Array(base.heightfield.heights.length).fill(floorY),
  },
});

const verifyCanyonMultiScaleAo = (baseProduct: WorldProduct): void => {
  const flatProduct = makeFlatProduct(baseProduct, 12);
  const gs = flatProduct.heightfield.gridSize;
  const walledHeights = new Float32Array(flatProduct.heightfield.heights);
  for (let z = 0; z < gs; z += 1) {
    for (let x = 0; x < gs; x += 1) {
      const wx = -32 + (x / (gs - 1)) * 64;
      walledHeights[z * gs + x] = Math.abs(wx) >= 3 && Math.abs(wx) <= 10 ? 22 : 12;
    }
  }
  const canyonProduct: WorldProduct = {
    ...flatProduct,
    heightfield: { ...flatProduct.heightfield, heights: walledHeights },
  };
  const openAo = minFloorAo(buildVoxelRegionMesh(flatProduct, -32, -32, 64, 1));
  const canyonAo = minFloorAo(buildVoxelRegionMesh(canyonProduct, -32, -32, 64, 1));
  assert.ok(canyonAo < openAo - 0.12, `canyon AO (${canyonAo}) must darken vs open (${openAo})`);
};

const verifyBuriedFootprintCulling = (baseProduct: WorldProduct): void => {
  const flatProduct = makeFlatProduct(baseProduct, 12);
  const sealedProduct: WorldProduct = {
    ...flatProduct,
    settlements: [
      {
        name: 'seal_town',
        at: [0, 0],
        radius: 20,
        safeZone: 20,
        padElevation: 12,
        placements: [
          {
            settlement: 'seal_town',
            structure: 'box_hall',
            alias: 'sealed_hall',
            position: [0, 12, 0],
            facingDeg: 0,
            footprint: [16, 16],
            padElevation: 12,
            maxClearanceDelta: 1,
          },
          {
            settlement: 'seal_town',
            structure: 'cellar_hall',
            alias: 'cellar_hall',
            position: [20, 12, 20],
            facingDeg: 0,
            footprint: [8, 8],
            padElevation: 12,
            maxClearanceDelta: 1,
            subterraneanVolumes: [
              {
                alias: 'cellar_hall',
                center: [20, 20],
                facingDeg: 0,
                halfExtents: [4, 4],
                minY: 6,
                maxY: 12,
              },
            ],
          },
        ],
      },
    ],
  };
  const culledMesh = buildVoxelRegionMesh(sealedProduct, -32, -32, 64, 1);
  let [sealedHits, cellarHits] = [0, 0];
  for (let i = 0; i < culledMesh.terrain.indices.length; i += 3) {
    const [a, b, c] = [
      culledMesh.terrain.indices[i]! * 3,
      culledMesh.terrain.indices[i + 1]! * 3,
      culledMesh.terrain.indices[i + 2]! * 3,
    ];
    const cx =
      (culledMesh.terrain.positions[a]! +
        culledMesh.terrain.positions[b]! +
        culledMesh.terrain.positions[c]!) /
      3;
    const cz =
      (culledMesh.terrain.positions[a + 2]! +
        culledMesh.terrain.positions[b + 2]! +
        culledMesh.terrain.positions[c + 2]!) /
      3;
    if (Math.abs(cx) < 5 && Math.abs(cz) < 5) sealedHits += 1;
    if (Math.abs(cx - 20) < 2 && Math.abs(cz - 20) < 2) cellarHits += 1;
  }
  assert.equal(sealedHits, 0, 'buried terrain >=1m inside sealed building must be culled');
  assert.ok(cellarHits > 0, 'building with basement excavation must NOT cull terrain');
};

const allSprites = { ...FOLIAGE_PIXEL_SPRITES, ...BLOOM_PIXEL_SPRITES };
const expectedCellUv = (FLORA_SPRITE_GRID * FLORA_UPSCALE) / FLORA_ATLAS_PX;
for (const id of FLORA_CELL_IDS) {
  const sprite = allSprites[id];
  assert.equal(sprite.rows.length, FLORA_SPRITE_GRID, `${id} has 16 rows`);
  const [u0, v0, u1, v1] = floraCellUvRect(id);
  assert.ok(Math.abs(u1 - u0 - expectedCellUv) < 0.002, `${id} uniform U cell span`);
  assert.ok(Math.abs(v1 - v0 - expectedCellUv) < 0.002, `${id} uniform V cell span`);
}
const flatProduct = compileTestWorld(parseWorldSource(FLAT_PLATEAU_WORLD, 'canyon_flat.ashfox'));
verifyChunkCanonicalLayout();
verifyStructureRoles();
verifyCanyonMultiScaleAo(flatProduct);
verifyBuriedFootprintCulling(flatProduct);
console.log('worldglb5x: canonical scene-graph, 20B VBO, multi-scale AO, and culling verified');
