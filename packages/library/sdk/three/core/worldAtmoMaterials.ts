import * as THREE from 'three';
import { isAdditiveMaterial } from './glbPrepare';
import { WORLD_LIGHT_ST_ATTRIBUTE, WORLD_SKY_EDGE_ATTRIBUTE } from '../../spec/lightBake';
import { threeAdapter, type ThreeCsm } from './adapter';
import { installVariantHooks } from './atlasPom';
import { splitAerialMaterialState, type AshfoxAerialMaterialState } from './helpers';
import type { AshfoxWetnessUniforms } from './worldTypes';
import type { AshfoxEntityWetExposureRef } from './worldWetExposure';

const ENV_MAP_TERRAIN = 0.85;
const ENV_MAP_DEFAULT = 0.85;
const LIGHT_BAKE_ATTR = WORLD_LIGHT_ST_ATTRIBUTE.toLowerCase();
const SKY_EDGE_ATTR = WORLD_SKY_EDGE_ATTRIBUTE.toLowerCase();
const SHADOW_CAST_ROLES = new Set([
  'structure_shell',
  'scatter_solid',
  'terrain_lod0',
  'terrain_lod1',
]);
const NO_SHADOW_ROLES = new Set(['water', 'flora_ground', 'horizon', 'sky', 'vfx', 'canopy_mist']);
const NO_SHADOW_MATERIALS = new Set([
  'world_water',
  'world_water_cascade',
  'world_flora_mask',
  'world_sky',
  'world_canopy',
  'world_horizon',
]);

type WetExposureMode = 'none' | 'attr' | 'scatter' | 'inst' | 'dyn';

const WET_MODE_DEFINES: readonly (readonly [Exclude<WetExposureMode, 'none'>, string])[] = [
  ['attr', 'ASHFOX_HAS_SKY_EXPOSURE'],
  ['scatter', 'ASHFOX_SCATTER_SKY_EXPOSURE'],
  ['inst', 'ASHFOX_HAS_INST_WET_EXPOSURE'],
  ['dyn', 'ASHFOX_DYNAMIC_WET_EXPOSURE'],
];

const setDefine = (defines: Record<string, unknown>, key: string, on: boolean): void => {
  if (on) defines[key] = 1;
  else delete defines[key];
};

function applySkyDefines(
  defines: Record<string, unknown>,
  hasSky: boolean,
  hasBake: boolean,
  wetMode: WetExposureMode,
): void {
  setDefine(defines, 'ASHFOX_HAS_SKY_ACCESS', hasSky);
  setDefine(defines, 'ASHFOX_HAS_LIGHT_BAKE', hasBake);
  for (const [mode, key] of WET_MODE_DEFINES) setDefine(defines, key, mode === wetMode);
}

interface AerialMaterialState extends AshfoxAerialMaterialState {
  __ashfoxCsm?: ThreeCsm | null;
  __ashfoxEntityWetExposureRef?: AshfoxEntityWetExposureRef;
}

// CSM.setupMaterial() keeps a strong map entry (material + compiled uniforms) until the CSM
// itself is disposed; drop it when the material goes away so disposed crowds never accumulate.
function releaseAerialCsm(event: { target: THREE.Material }): void {
  const mat = event.target;
  (mat.userData as AerialMaterialState).__ashfoxCsm?.shaders.delete(mat);
}

const sameSampler = (
  a: THREE.Texture | null | undefined,
  b: THREE.Texture | null | undefined,
): boolean => {
  if (!a || !b) return false;
  if (a === b) return true;
  if (
    a.source !== b.source ||
    a.channel !== b.channel ||
    a.wrapS !== b.wrapS ||
    a.wrapT !== b.wrapT ||
    a.flipY !== b.flipY ||
    a.minFilter !== b.minFilter ||
    a.magFilter !== b.magFilter ||
    a.colorSpace !== b.colorSpace ||
    a.matrixAutoUpdate !== b.matrixAutoUpdate ||
    a.rotation !== b.rotation
  ) {
    return false;
  }
  return (
    a.offset.equals(b.offset) &&
    a.repeat.equals(b.repeat) &&
    a.center.equals(b.center) &&
    (a.matrixAutoUpdate || a.matrix.equals(b.matrix))
  );
};

// ORM channels and emissive color can share their source atlas. Keep the native
// UVs and texture decoding, but bind each identical image only once.
const samplerPairs = [
  ['metalnessmap', 'metalnessMap', 'roughnessMap'],
  ['aomap', 'aoMap', 'roughnessMap'],
  ['emissivemap', 'emissiveMap', 'map'],
] as const;

const samplerKey = (std: THREE.MeshStandardMaterial): string =>
  samplerPairs.map(([, a, b]) => Number(sameSampler(std[a], std[b]))).join('');

function mergeSharedSamplers(
  std: THREE.MeshStandardMaterial,
  shader: THREE.WebGLProgramParametersWithUniforms,
): void {
  for (const [chunk, name, shared] of samplerPairs) {
    if (!sameSampler(std[name], std[shared])) continue;
    shader.fragmentShader = shader.fragmentShader.replace(
      `#include <${chunk}_pars_fragment>`,
      THREE.ShaderChunk[`${chunk}_pars_fragment`].replace(
        `uniform sampler2D ${name};`,
        `\n#define ${name} ${shared}\n`,
      ),
    );
  }
}

function aerialMaterialState(mat: THREE.Material) {
  const state = mat.userData as AerialMaterialState;
  if (!state.__ashfoxBaseCompile) {
    const base = threeAdapter().materialHooks.read(mat);
    state.__ashfoxBaseCompile = base.compile;
    state.__ashfoxBaseKey = base.cacheKey;
  }
  return state;
}

function usesUnlitWaterPath(mat: THREE.Material) {
  return mat instanceof THREE.MeshBasicMaterial
    ? mat.transparent
    : (mat as THREE.MeshStandardMaterial).isMeshStandardMaterial && isAdditiveMaterial(mat);
}

// Backing-room radiance and additive meshes bypass lit aerial shading.
// Give them the same camera path before output encoding and blending.
function bindUnlitWaterPath(mat: THREE.Material, aerial: object) {
  const { materialHooks, shaders } = threeAdapter();
  const state = aerialMaterialState(mat);
  const additive = isAdditiveMaterial(mat);
  materialHooks.install(mat, {
    cacheKey: () => `${state.__ashfoxBaseKey?.call(mat)}|medium:${additive}`,
    compile(shader, renderer) {
      state.__ashfoxBaseCompile?.call(mat, shader, renderer);
      Object.assign(shader.uniforms, aerial);
      shader.vertexShader =
        'varying vec3 vWaterView;\n' +
        shader.vertexShader.replace(
          '#include <project_vertex>',
          '#include <project_vertex>\nvWaterView = mvPosition.xyz;',
        );
      shader.fragmentShader =
        shaders.aerial.waterMedium +
        'varying vec3 vWaterView;\n' +
        shader.fragmentShader
          .replace(
            '#include <opaque_fragment>',
            `#include <opaque_fragment>
          if (uAshfoxUnderwater > 0.0 && !uAshfoxWaterCapture)
            gl_FragColor.rgb = ashfoxWaterPath(gl_FragColor.rgb, length(vWaterView), ${additive ? '0.0' : '1.0'});`,
          )
          .replace(
            '#include <fog_fragment>',
            'if (uAshfoxUnderwater == 0.0) {\n#include <fog_fragment>\n}',
          );
    },
  });
}

function bindAerialWorldMaterial(
  mat: THREE.Material,
  csm: ThreeCsm | null,
  uniforms: {
    readonly aerial: object;
    readonly wetness: AshfoxWetnessUniforms;
    readonly bake: object;
  },
  usePcss: boolean,
): void {
  const std = mat as THREE.MeshStandardMaterial;
  if (usesUnlitWaterPath(mat)) return bindUnlitWaterPath(mat, uniforms.aerial);
  if (
    !std?.isMeshStandardMaterial ||
    std.name === 'world_water' ||
    std.name === 'world_water_cascade'
  )
    return;
  const ud = aerialMaterialState(std);
  const hooks = threeAdapter().materialHooks;
  const scatter = std.userData.ashfoxScatterGrid;
  const sig = `${usePcss ? 'pcss' : 'pcf'}|${std.defines?.ASHFOX_HAS_LIGHT_BAKE ? 'bake' : 'nobake'}`;
  if (
    ud.__ashfoxAerialBound &&
    ud.__ashfoxCsm === csm &&
    ud.__ashfoxAerialSig === sig &&
    (!csm || csm.shaders.has(std))
  )
    return;
  if (ud.__ashfoxCsm !== csm) ud.__ashfoxCsm?.shaders.delete(std);
  const baseCompile = ud.__ashfoxBaseCompile;
  const baseKey = ud.__ashfoxBaseKey;
  const entityRef = ud.__ashfoxEntityWetExposureRef;
  if (csm) {
    csm.setupMaterial(std);
    std.addEventListener('dispose', releaseAerialCsm);
  }
  if (usePcss) std.defines = { ...std.defines, ASHFOX_CSM_PCSS: 1 };
  else if (std.defines) delete std.defines.ASHFOX_CSM_PCSS;
  const csmCompile = csm ? hooks.read(std).compile : undefined;
  hooks.install(std, {
    cacheKey: () =>
      `${baseKey ? baseKey.call(std) : ''}|wet:${WET_MODE_DEFINES.find(([, key]) => std.defines?.[key])?.[0] ?? 'none'}|samplers:${samplerKey(std)}|${csm ? 'csm' : ''}${std.defines?.ASHFOX_CSM_PCSS ? '|pcss' : ''}|${std.defines?.ASHFOX_HAS_SKY_ACCESS ? 'sky' : 'nosky'}${std.defines?.ASHFOX_HAS_LIGHT_BAKE ? '|lightbake' : ''}|aerial${scatter ? JSON.stringify(scatter) : ''}`,
    compile: (shader, r) => {
      if (baseCompile && baseCompile !== csmCompile) baseCompile.call(std, shader, r);
      if (csmCompile) csmCompile.call(std, shader, r);
      const shaders = threeAdapter().shaders;
      if (scatter) shaders.patchScatterGrid(shader, scatter);
      Object.assign(shader.uniforms, uniforms.aerial, uniforms.wetness);
      shader.uniforms.uAshfoxOpenAir = {
        get value() {
          return !!std.userData.__ashfoxOpenAir;
        },
      };
      if (entityRef) shader.uniforms.uAshfoxEntitySkyExposure = entityRef;
      const aerial = shaders.aerial;
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', `#include <common>\n${aerial.vertPars}`)
        .replace('#include <worldpos_vertex>', aerial.vertBody);
      // Array surfaces already carry the film for worlds without atmosphere.
      // Keep its declarations ahead of both consumers exactly once.
      shader.fragmentShader = shader.fragmentShader
        .replace(aerial.surfaceFilm, '')
        .replace('#include <common>', `#include <common>\n${aerial.fragPars}`)
        .replace(
          '#include <lights_fragment_begin>',
          `totalEmissiveRadiance *= uAshfoxRoomLight.x;\n${aerial.wetnessBody}\n#include <lights_fragment_begin>`,
        )
        .replace('#include <aomap_fragment>', aerial.lightsBody)
        // Physical sky radiance is linear HDR. Composite before the common tone map
        // and output encoding, rather than treating it as already encoded fog color.
        .replace('#include <opaque_fragment>', `#include <opaque_fragment>\n${aerial.fragBody}`)
        .replace('#include <fog_fragment>', '');
      const sb = shaders.shadowBake;
      if (usePcss) {
        shader.fragmentShader = shader.fragmentShader.replace(
          '#include <shadowmap_pars_fragment>',
          `#include <shadowmap_pars_fragment>\n${sb.pcssPars}`,
        );
      }
      if (!std.defines?.ASHFOX_HAS_LIGHT_BAKE) {
        mergeSharedSamplers(std, shader);
        return;
      }
      Object.assign(shader.uniforms, uniforms.bake);
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', `#include <common>\n${sb.bakeVertPars}`)
        .replace('#include <worldpos_vertex>', `#include <worldpos_vertex>\n${sb.bakeVertBody}`);
      shader.fragmentShader = shader.fragmentShader
        .replace(
          '#include <common>',
          `#include <common>\n${shaders.lightBakeHeader()}${sb.bakeFragPars}`,
        )
        .replace(
          '#include <lights_fragment_begin>',
          `\n${sb.bakeFragBody}\n#include <lights_fragment_begin>`,
        );
      mergeSharedSamplers(std, shader);
    },
  });
  ud.__ashfoxAerialBound = true;
  ud.__ashfoxAerialSig = sig;
  ud.__ashfoxCsm = csm;
  std.needsUpdate = true;
}

function cloneSkyAccessMaterial(
  source: THREE.MeshStandardMaterial,
  hasSky: boolean,
  hasBake: boolean,
  wetMode: WetExposureMode,
  entityRef?: AshfoxEntityWetExposureRef,
) {
  const original = source.userData;
  const { state, baseData } = splitAerialMaterialState(original);
  // Three serializes userData when cloning; never serialize the live CSM or its shaders.
  source.userData = baseData;
  let clone: THREE.MeshStandardMaterial;
  try {
    clone = source.clone();
  } finally {
    source.userData = original;
  }
  clone.userData = entityRef ? { ...baseData, __ashfoxEntityWetExposureRef: entityRef } : baseData;
  const authored = threeAdapter().materialHooks.read(source);
  installVariantHooks(source, clone, {
    compile: state.__ashfoxBaseCompile ?? authored.compile,
    cacheKey: state.__ashfoxBaseKey ?? authored.cacheKey,
  });
  clone.defines = { ...source.defines };
  applySkyDefines(clone.defines, hasSky, hasBake, wetMode);
  return clone;
}

function resolveMeshCastShadow(mesh: THREE.Mesh, mats: readonly THREE.Material[]): boolean {
  if (
    mats.some(
      (m) =>
        m &&
        (isAdditiveMaterial(m) ||
          (m.transparent && (m.opacity < 0.95 || m.depthWrite === false)) ||
          NO_SHADOW_MATERIALS.has(m.name)),
    )
  )
    return false;
  let castFlag: boolean | undefined;
  let role: string | undefined;
  let tier: number | undefined;
  for (let cur: THREE.Object3D | null = mesh; cur; cur = cur.parent) {
    const ud = cur.userData as {
      __ashfoxNoCastShadow?: boolean;
      ashfoxCastShadow?: unknown;
      ashfoxRole?: unknown;
      ashfoxTier?: unknown;
    };
    if (ud.__ashfoxNoCastShadow) return false;
    if (castFlag === undefined && typeof ud.ashfoxCastShadow === 'boolean')
      castFlag = ud.ashfoxCastShadow;
    if (role === undefined && typeof ud.ashfoxRole === 'string') role = ud.ashfoxRole;
    if (tier === undefined && typeof ud.ashfoxTier === 'number') tier = ud.ashfoxTier;
  }
  if (typeof castFlag === 'boolean') return castFlag;
  if (role !== undefined) {
    return (
      !NO_SHADOW_ROLES.has(role) &&
      (role === 'terrain' || role === 'leaf_block' || SHADOW_CAST_ROLES.has(role)) &&
      tier !== 2
    );
  }
  return tier !== 2;
}

export function createWorldMaterialStore(
  aerial: object,
  wetness: AshfoxWetnessUniforms,
  bake: object,
) {
  const uniforms = { aerial, wetness, bake };
  const assignedSig = new Map<THREE.Material, string>();
  const variants = new Map<
    THREE.Material,
    { readonly source: THREE.Material; readonly sig: string; readonly owners: Set<THREE.Object3D> }
  >();
  const sources = new Map<
    THREE.Material,
    { readonly bySig: Map<string, THREE.Material>; readonly onDispose: () => void }
  >();
  const roots = new Map<
    THREE.Object3D,
    { readonly meshes: Set<THREE.Mesh>; readonly variants: Set<THREE.Material> }
  >();
  const track = (ownerRoot: THREE.Object3D, mesh: THREE.Mesh, variant: THREE.Material): void => {
    variants.get(variant)?.owners.add(ownerRoot);
    let rootEntry = roots.get(ownerRoot);
    if (!rootEntry) {
      rootEntry = { meshes: new Set(), variants: new Set() };
      roots.set(ownerRoot, rootEntry);
    }
    rootEntry.variants.add(variant);
    rootEntry.meshes.add(mesh);
  };
  const updateMeshMaterials = (
    mesh: THREE.Mesh,
    fn: (mat: THREE.Material) => THREE.Material,
  ): THREE.Material[] => {
    const raw = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    const out = raw.map(fn);
    if (out.some((mat, i) => mat !== raw[i]))
      mesh.material = Array.isArray(mesh.material) ? out : out[0]!;
    return out;
  };
  const restore = (mesh: THREE.Mesh): void => {
    updateMeshMaterials(mesh, (mat) => variants.get(mat)?.source ?? mat);
  };
  const watchSource = (source: THREE.Material) => {
    let entry = sources.get(source);
    if (entry) return entry;
    const onDispose = (): void => {
      assignedSig.delete(source);
      sources.delete(source);
    };
    entry = { bySig: new Map(), onDispose };
    source.addEventListener('dispose', onDispose);
    sources.set(source, entry);
    return entry;
  };
  const resolveVariants = (mesh: THREE.Mesh, ownerRoot: THREE.Object3D): THREE.Material[] => {
    const hasSky = Boolean(mesh.geometry?.getAttribute(SKY_EDGE_ATTR));
    const hasBake = Boolean(mesh.geometry?.getAttribute(LIGHT_BAKE_ATTR));
    const entityRef = (
      mesh.userData as { __ashfoxEntityWetExposureRef?: AshfoxEntityWetExposureRef } | undefined
    )?.__ashfoxEntityWetExposureRef;
    const record = (source: THREE.Material, sig: string, clone: THREE.Material) => {
      variants.set(clone, { source, sig, owners: new Set() });
      assignedSig.set(clone, sig);
      return clone;
    };
    return updateMeshMaterials(mesh, (m) => {
      const std = m as THREE.MeshStandardMaterial;
      if (!m || !std.isMeshStandardMaterial) return m;
      const wetMode: WetExposureMode = mesh.geometry?.getAttribute('aAshfoxWetExposure')
        ? 'inst'
        : entityRef
          ? 'dyn'
          : hasSky
            ? 'attr'
            : (std.name === 'world_scatter' || std.name === 'world_scatter_emissive') &&
                mesh.geometry?.getAttribute('uv1')
              ? 'scatter'
              : 'none';
      const sig = `${hasSky ? 1 : 0}|${hasBake ? 1 : 0}|${wetMode}`;
      const info = variants.get(m);
      const source = (info?.source ?? m) as THREE.MeshStandardMaterial;
      let next: THREE.Material | undefined;
      if (wetMode === 'dyn' && entityRef) {
        next =
          info &&
          (std.userData as AerialMaterialState).__ashfoxEntityWetExposureRef === entityRef &&
          assignedSig.get(m) === sig
            ? m
            : record(
                source,
                sig,
                cloneSkyAccessMaterial(source, hasSky, hasBake, 'dyn', entityRef),
              );
      } else if (assignedSig.get(m) === sig) {
        next = m;
      } else if (
        source === m &&
        !assignedSig.has(m) &&
        !(std.userData as AerialMaterialState).__ashfoxAerialBound
      ) {
        std.defines = { ...std.defines };
        applySkyDefines(std.defines, hasSky, hasBake, wetMode);
        assignedSig.set(m, sig);
        watchSource(m);
        return m;
      } else {
        const { bySig } = watchSource(source);
        next = bySig.get(sig);
        if (!next) {
          next = record(source, sig, cloneSkyAccessMaterial(source, hasSky, hasBake, wetMode));
          bySig.set(sig, next);
        }
      }
      if (variants.has(next)) track(ownerRoot, mesh, next);
      return next;
    });
  };
  return {
    prepareMesh(
      mesh: THREE.Mesh,
      ownerRoot: THREE.Object3D,
      csm: ThreeCsm | null,
      usePcss: boolean,
      bound: Set<THREE.Material>,
    ): void {
      const mats = resolveVariants(mesh, ownerRoot);
      mesh.castShadow = resolveMeshCastShadow(mesh, mats);
      mesh.receiveShadow = !mats.some(isAdditiveMaterial);
      for (const m of mats) {
        if (!m) continue;
        const std = m as THREE.MeshStandardMaterial;
        if ('envMapIntensity' in std) {
          std.envMapIntensity = /terrain|road/i.test(std.name) ? ENV_MAP_TERRAIN : ENV_MAP_DEFAULT;
        }
        if (bound.has(m)) continue;
        bound.add(m);
        bindAerialWorldMaterial(m, csm, uniforms, usePcss);
      }
    },
    releaseRoot(ownerRoot: THREE.Object3D): void {
      const rootEntry = roots.get(ownerRoot);
      if (!rootEntry) return;
      roots.delete(ownerRoot);
      for (const mesh of rootEntry.meshes) restore(mesh);
      for (const mat of rootEntry.variants) {
        const info = variants.get(mat);
        if (!info) continue;
        info.owners.delete(ownerRoot);
        if (info.owners.size > 0) continue;
        variants.delete(mat);
        assignedSig.delete(mat);
        const bySig = sources.get(info.source)?.bySig;
        if (bySig?.get(info.sig) === mat) bySig.delete(info.sig);
        mat.dispose();
      }
    },
    syncEmissive(): void {
      for (const [mat, info] of variants) {
        const src = info.source as THREE.MeshStandardMaterial;
        const dst = mat as THREE.MeshStandardMaterial;
        if (!src.isMeshStandardMaterial || !dst.isMeshStandardMaterial) continue;
        dst.emissive.copy(src.emissive);
        dst.emissiveIntensity = src.emissiveIntensity;
      }
    },
    dispose(): void {
      for (const { meshes } of roots.values()) for (const mesh of meshes) restore(mesh);
      for (const [source, { onDispose }] of sources)
        source.removeEventListener('dispose', onDispose);
      for (const mat of [...variants.keys()]) mat.dispose();
      roots.clear();
      sources.clear();
      assignedSig.clear();
      variants.clear();
    },
  };
}
