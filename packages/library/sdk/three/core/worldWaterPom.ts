import {
  atlasSurface,
  bindAtlasLayers,
  bindWorldAtlas,
  terrainPhysicalMaterial,
  hasAtlasBounds,
  installPomMaterialHook,
  pomUniforms,
  unbindAtlasPom,
} from './atlasPom';
import { bindPomTier, refreshPomTier, type BindWorldPomOptions } from './worldPomTier';
import * as THREE from 'three';
import { isAdditiveMaterial } from './glbPrepare';
import type { LookQualitySpec } from '../../spec/look';
import { validPomDepth } from '../../spec/surface';
import { setArraySurface, type ArraySurface } from './arraySurface';
import { MAX_ASHFOX_SURFACE_LAYERS, threeAdapter } from './adapter';
import { collectRootMeshes } from './helpers';
import type { WaterTuningSpec } from '../../spec/water';
import type { packTerrainSurfaceLayerUniforms } from './worldSurface';
import { packTerrainLayerEmission, type AshfoxTerrainEmissiveLayer } from './worldWaterMath';

interface AshfoxTerrainArrayBundle {
  readonly pomDepthM: readonly number[];
  readonly base: THREE.Texture;
  readonly ormh: THREE.Texture;
  readonly normal: THREE.Texture;
  readonly uvScale: number;
  readonly emissiveLayers: readonly AshfoxTerrainEmissiveLayer[];
  readonly response: Float32Array;
  readonly surfaceLayers: ReturnType<typeof packTerrainSurfaceLayerUniforms>;
}

const materialBundles = new WeakMap<THREE.Material, AshfoxTerrainArrayBundle>();

export interface ArrayMaterialBinding {
  readonly bundle: AshfoxTerrainArrayBundle;
  /** What a material of this array is compiled with. */
  readonly defines: Record<string, number | string>;
  readonly surface: ArraySurface;
}

/** The array materials of a root, by the name their `ashfoxArray` extra gives. */
const arrayMaterials = new WeakMap<THREE.Object3D, Map<string, ArrayMaterialBinding>>();

/** Makes materials whose extras name `name` sample these arrays below `worldRoot`. */
export function registerArrayMaterials(
  worldRoot: THREE.Object3D,
  name: string,
  binding: ArrayMaterialBinding,
): void {
  const named = arrayMaterials.get(worldRoot) ?? new Map<string, ArrayMaterialBinding>();
  arrayMaterials.set(worldRoot, named.set(name, binding));
}

function patchTerrainProgram(
  shader: Pick<
    THREE.WebGLProgramParametersWithUniforms,
    'uniforms' | 'vertexShader' | 'fragmentShader'
  >,
  bundle: AshfoxTerrainArrayBundle,
  settings: {
    waterTuning: WaterTuningSpec;
    quality: LookQualitySpec;
    sunElevation: { value: number };
  },
): void {
  const { waterTuning, quality } = settings;
  const depth = new Float32Array(Math.ceil(MAX_ASHFOX_SURFACE_LAYERS / 4) * 4);
  depth.set(bundle.pomDepthM);
  const surfaceLayers = bundle.surfaceLayers;
  Object.assign(shader.uniforms, {
    uAshfoxTerrainBaseArr: { value: bundle.base },
    uAshfoxTerrainOrmhArr: { value: bundle.ormh },
    uAshfoxTerrainNormArr: { value: bundle.normal },
    uAshfoxHasOrmhArr: { value: 1 },
    uAshfoxHasNormArr: { value: 1 },
    uAshfoxPomDepth: { value: depth },
    ...pomUniforms(settings, bundle.response),
    uAshfoxTerrainUvScale: { value: bundle.uvScale },
    uAshfoxLayerEmission: {
      value: packTerrainLayerEmission(bundle.emissiveLayers, bundle.pomDepthM.length),
    },
    uAshfoxSurfaceLayers: { value: surfaceLayers.packed },
    uAshfoxSurfaceClasses: { value: surfaceLayers.optics },
    normalScale: { value: new THREE.Vector2(1, 1) },
  });
  const patched = threeAdapter().shaders.patchTerrainArray(
    shader.vertexShader,
    shader.fragmentShader,
    waterTuning,
    quality,
    surfaceLayers.families,
  );
  shader.vertexShader = patched.vertexShader;
  // The maps are arrays, which three knows nothing of: open its map and normal branches here.
  shader.fragmentShader =
    '#define ASHFOX_TERRAIN_NORM_ARR\n' +
    '#ifndef USE_NORMALMAP_TANGENTSPACE\nuniform vec2 normalScale;\n#endif\n' +
    patched.fragmentShader
      .replace('#ifdef USE_MAP', '#if 1')
      .replaceAll(
        '#ifdef USE_NORMALMAP_TANGENTSPACE',
        '#if defined(USE_NORMALMAP_TANGENTSPACE) || defined(ASHFOX_TERRAIN_NORM_ARR)',
      );
}

function isPomExcludedNode(obj: THREE.Object3D): boolean {
  for (let cur: THREE.Object3D | null = obj; cur; cur = cur.parent) {
    if ((cur.userData as { ashfoxRole?: unknown } | undefined)?.ashfoxRole === 'horizon')
      return true;
  }
  return false;
}

function installTerrainBundleHooks(
  physical: THREE.MeshStandardMaterial,
  worldRoot: THREE.Object3D | null,
  bundle: AshfoxTerrainArrayBundle,
  options: BindWorldPomOptions | undefined,
): void {
  const program = bindPomTier(worldRoot, physical, options);
  physical.userData.__ashfoxPomBound = true;
  materialBundles.set(physical, bundle);
  installPomMaterialHook(
    physical,
    () => program.tag() + bundle.surfaceLayers.key,
    (shader) => patchTerrainProgram(shader, bundle, program),
  );
}

function bindNamedArray(
  std: THREE.MeshStandardMaterial,
  worldRoot: THREE.Object3D | null,
  options: BindWorldPomOptions | undefined,
): THREE.Material {
  if (refreshPomTier(worldRoot, std, options)) return std;
  const bound = materialBundles.get(std);
  if (bound) {
    installTerrainBundleHooks(std, worldRoot, bound, options);
    return std;
  }
  // A clone of a bound material carries its program; patching that again would not compile.
  if (std.userData.__ashfoxPomBound) return std;
  const name: string = std.userData.ashfoxArray;
  const held = worldRoot && arrayMaterials.get(worldRoot)?.get(name);
  if (!held) throw new Error(`Regional world: no ${name} array for the material ${std.name}`);
  const physical = terrainPhysicalMaterial(std);
  physical.defines = { ...physical.defines, ...held.defines };
  setArraySurface(physical, held.surface);
  installTerrainBundleHooks(physical, worldRoot, held.bundle, options);
  return physical;
}

/** Binds atlas relief, named arrays and physical surface optics, excluding horizon nodes. */
export function bindWorldRootPom(
  root: THREE.Object3D,
  worldRoot: THREE.Object3D | null = root,
  options?: BindWorldPomOptions,
  meshes?: readonly THREE.Mesh[],
): void {
  const atlas = new Set<THREE.Material>();
  const terrain = new Set<THREE.Material>();
  const pomMeshes = new Set<THREE.Mesh>();
  const excluded = new Set<THREE.Material>();
  for (const mesh of meshes ?? collectRootMeshes(root)) {
    const isExcl = isPomExcludedNode(mesh);
    for (const mat of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
      if (!mat) continue;
      if (isExcl) {
        excluded.add(mat);
        continue;
      }
      if (isAdditiveMaterial(mat)) continue;
      const surface = atlasSurface(mat);
      const isTerrain = Boolean(mat.userData.ashfoxArray);
      if (!isTerrain && (!validPomDepth(mat.userData.pomDepthM) || !hasAtlasBounds(mesh))) {
        unbindAtlasPom(mat);
        excluded.add(mat);
        continue;
      }
      if (surface) bindAtlasLayers(mesh, surface);
      (isTerrain ? terrain : atlas).add(mat);
      pomMeshes.add(mesh);
    }
  }
  const replacements = new Map<THREE.Material, THREE.Material>();
  for (const mat of atlas) {
    const source = excluded.has(mat) ? mat.clone() : mat;
    const target = atlasSurface(source)
      ? terrainPhysicalMaterial(source as THREE.MeshStandardMaterial)
      : source;
    if (target !== mat) replacements.set(mat, target);
    bindWorldAtlas(target, root, worldRoot, options);
  }
  for (const mat of terrain) {
    const physical = bindNamedArray(mat as THREE.MeshStandardMaterial, worldRoot, options);
    if (physical !== mat) replacements.set(mat, physical);
  }
  if (!replacements.size) return;
  for (const mesh of pomMeshes) {
    const source = mesh.material;
    if (Array.isArray(source)) {
      const bounded = hasAtlasBounds(mesh);
      const rep = (mat: THREE.Material) =>
        bounded || terrain.has(mat) ? replacements.get(mat) : undefined;
      if (source.some(rep)) mesh.material = source.map((mat) => rep(mat) ?? mat);
    } else {
      const next = replacements.get(source);
      if (next) mesh.material = next;
    }
  }
  for (const mat of replacements.keys()) if (!excluded.has(mat)) mat.dispose();
}
