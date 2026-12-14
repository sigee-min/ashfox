import * as THREE from 'three';

import { FLORA_CELL_IDS } from '../../../../../packages/engine-core/src/project/directory/worldFlora';
import { floraCellUvRect } from '../../../../../packages/engine-core/src/export/targets/gltf/world/worldFloraTex';
import { requireArrayBinding } from '../../../../../scripts/tests/terrainArray';

type Rect = readonly [number, number, number, number];
type RectLookup = (u: number, v: number) => Rect | undefined;

const EPSILON = 0.00003;

const contains = ([left, top, right, bottom]: Rect, u: number, v: number): boolean =>
  u >= left - EPSILON && u <= right + EPSILON && v >= top - EPSILON && v <= bottom + EPSILON;

const floraRects = FLORA_CELL_IDS.map(floraCellUvRect);

const terrainRect =
  (cols: number, rows: number): RectLookup =>
  (u, v) => {
    const column = Math.floor(u * cols);
    const row = Math.floor(v * rows);
    return [column / cols, row / rows, (column + 1) / cols, (row + 1) / rows];
  };

const packedTextures = (terrainRect: RectLookup): Readonly<Record<string, RectLookup>> => ({
  terrain_base: terrainRect,
  terrain_cutout: terrainRect,
  terrain_mr: terrainRect,
  terrain_normal: terrainRect,
  flora_base: (u, v) => floraRects.find((rect) => contains(rect, u, v)),
});

const verifyPackedTriangles = (
  mesh: THREE.Mesh,
  texture: THREE.Texture,
  lookup: RectLookup,
): void => {
  const attributes = ['uv', 'uv1', 'uv2', 'uv3'];
  const uv = mesh.geometry.getAttribute(attributes[texture.channel]!);
  if (!uv) throw new Error(`${mesh.name} is missing packed texture UVs`);
  const indices = mesh.geometry.index;
  const count = indices?.count ?? uv.count;
  texture.updateMatrix();
  const corners = Array.from({ length: 3 }, () => new THREE.Vector2());
  for (let offset = 0; offset < count; offset += 3) {
    for (let i = 0; i < 3; i += 1) {
      const index = indices?.getX(offset + i) ?? offset + i;
      corners[i]!.set(uv.getX(index), uv.getY(index)).applyMatrix3(texture.matrix);
    }
    const centerU = (corners[0]!.x + corners[1]!.x + corners[2]!.x) / 3;
    const centerV = (corners[0]!.y + corners[1]!.y + corners[2]!.y) / 3;
    const tile = lookup(centerU, centerV);
    if (!tile || corners.some(({ x, y }) => !contains(tile, x, y))) {
      throw new Error(`${mesh.name} triangle ${offset / 3} crosses ${texture.name} atlas tiles`);
    }
  }
};

const verifyTerrain = (mesh: THREE.Mesh, material: THREE.MeshStandardMaterial): void => {
  if (material.map?.repeat.lengthSq() !== 0) {
    throw new Error(`${mesh.name} lacks array UVs or exposes its raw atlas in the fallback`);
  }
  // Inspect hidden LOD variants too, including their real POM, aerial and CSM hook composition.
  const shader = {
    ...THREE.ShaderLib.standard,
    uniforms: {},
  } as Parameters<THREE.Material['onBeforeCompile']>[0];
  material.onBeforeCompile(shader, {} as THREE.WebGLRenderer);
  requireArrayBinding(shader, mesh.name);
  const compile = material.onBeforeCompile;
  material.onBeforeCompile = function (program, renderer) {
    compile.call(this, program, renderer);
    requireArrayBinding(program, mesh.name);
  };
};

/** Actual observation resident materials must compose both shader owners and the CSM uniforms. */
const verifyNpcProgram = (mesh: THREE.Mesh): void => {
  if (!mesh.castShadow || !mesh.receiveShadow) throw new Error(`${mesh.name} is not shadow-bound`);
  for (const mat of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
    if (!mat.visible) continue;
    const shader = { ...THREE.ShaderLib.standard, uniforms: {} } as Parameters<
      THREE.Material['onBeforeCompile']
    >[0];
    mat.onBeforeCompile(shader, {} as THREE.WebGLRenderer);
    if (
      !shader.uniforms.uBatTex ||
      !shader.vertexShader.includes('ashfoxSkinPos(position)') ||
      !shader.uniforms.uAerialFogDensity ||
      !shader.uniforms.CSM_cascades
    ) {
      throw new Error(`${mesh.name} has not chained BAT, aerial and CSM material hooks`);
    }
  }
};

function isParticleBucket(node: THREE.Mesh): boolean {
  if (node.parent?.name !== 'ashfoxWorldParticles') return false;
  if (node.castShadow)
    throw new Error(`${node.name} particle billboards must not cast bind-pose shadows`);
  return true;
}

export const auditWorldAtlas = (root: THREE.Object3D): void => {
  let grid: { cols: number; rows: number } | undefined;
  root.traverse((node) => {
    if (!(node instanceof THREE.Mesh)) return;
    for (const material of Array.isArray(node.material) ? node.material : [node.material]) {
      const array = material.userData.ashfoxTerrainArray;
      if (array && !array.rects) grid = array;
    }
  });
  if (!grid) throw new Error('Missing world atlas layout');
  const lookups = packedTextures(terrainRect(grid.cols, grid.rows));
  const terrainMaterials = new Set<THREE.Material>();
  const tiers = new Set<number>();
  let packedMeshes = 0;
  let horizon = false;
  let interiors = false;
  const lifeMeshes = new Set<string>();
  let particleBuckets = 0;
  let npcCrowds = 0;
  root.traverse((node) => {
    if (node.userData.ashfoxRole === 'interior_props') interiors = true;
    if (!(node instanceof THREE.Mesh)) return;
    if (node.userData.ashfoxRole === 'life_npc') {
      npcCrowds += 1;
      verifyNpcProgram(node);
    }
    if (isParticleBucket(node)) particleBuckets += 1;
    if (node.parent?.parent?.name === 'ashfoxWorldLife' && node.customDepthMaterial) {
      lifeMeshes.add(node.name);
      verifyNpcProgram(node);
    }
    if (node.userData.ashfoxRole === 'horizon' || node.material.name === 'world_horizon') {
      horizon = true;
    }
    for (const material of Array.isArray(node.material) ? node.material : [node.material]) {
      if (!(material instanceof THREE.MeshStandardMaterial)) continue;
      const array = material.userData.ashfoxTerrainArray;
      if (array?.rects) {
        // Structure sheets carry explicit shelf rectangles instead of a terrain grid.
        const rects: Rect[] = array.rects.map(([x, y, w, h]: Rect) => [x, y, x + w, y + h]);
        if (!material.map) throw new Error(`${node.name} lacks its structure atlas`);
        verifyPackedTriangles(node, material.map, (u, v) =>
          rects.find((rect) => contains(rect, u, v)),
        );
        continue;
      }
      if (array) {
        if (!node.geometry.hasAttribute('uv1'))
          throw new Error(`${node.name} lacks the array layer stream`);
        tiers.add(node.userData.ashfoxTier ?? node.parent?.userData.ashfoxTier);
        if (!terrainMaterials.has(material)) verifyTerrain(node, material);
        terrainMaterials.add(material);
        continue;
      }
      for (const texture of [material.map, material.roughnessMap, material.normalMap]) {
        const lookup = texture && lookups[texture.name];
        if (!texture || !lookup) continue;
        verifyPackedTriangles(node, texture, lookup);
        packedMeshes += 1;
      }
    }
  });
  if (!lifeMeshes.has('ashfoxWorldBirds')) {
    throw new Error('District is missing its ashfoxWorldBirds life mesh');
  }
  if (particleBuckets === 0 || particleBuckets > 8) {
    throw new Error(`District ambient particle buckets out of range (${particleBuckets})`);
  }
  if (!npcCrowds) throw new Error('District residents render no imported NPC crowd');
  if (!['chicken', 'sheep', 'cow'].some((kind) => lifeMeshes.has(`ashfoxWorldLife_${kind}`))) {
    throw new Error('District is missing its animal life meshes');
  }
  if (![0, 1, 2].every((tier) => tiers.has(tier)) || !packedMeshes || !horizon || !interiors) {
    throw new Error(
      `Incomplete District atlas audit (tiers ${[...tiers]}, packed ${packedMeshes}, horizon ${horizon}, interiors ${interiors})`,
    );
  }
};
