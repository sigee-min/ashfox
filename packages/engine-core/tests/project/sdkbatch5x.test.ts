import assert from 'node:assert/strict';
import { generateAllRuntimeSdks, type SdkManifestInput } from '../../src';

const MANIFEST: SdkManifestInput = {
  name: 'batch5x',
  assets: [
    { id: 'world.demo', kind: 'world', path: 'worlds/demo.world.json', model: 'world_horizon.glb' },
  ],
};

const sdks = generateAllRuntimeSdks(MANIFEST);
const cs = sdks.unity.find((f) => f.fileName === 'AshfoxRuntime.cs')!.content;
const gd = sdks.godot.find((f) => f.fileName === 'ashfox_runtime.gd')!.content;

// 1. Unity v6: 100% SRP Batcher & GPU Instancing + 2-cascade 145m CSM + 512px frustum-gated reflection
assert.equal(cs.includes('SetPropertyBlock'), false, 'Unity must have 0 SetPropertyBlock calls');
assert.equal(cs.includes('GetPropertyBlock'), false, 'Unity must have 0 GetPropertyBlock calls');
assert.equal(cs.includes('_floraPropBlock'), false, 'Unity must delete _floraPropBlock');
assert.match(cs, /Shader\.SetGlobalFloat\("_AshfoxFloraTime"/);
assert.match(cs, /Shader\.SetGlobalFloat\("_AshfoxWaterTime"/);
assert.match(cs, /enableInstancing\s*=\s*true/);
assert.match(cs, /QualitySettings\.shadowCascades\s*=\s*2;/);
assert.match(cs, /QualitySettings\.shadowDistance\s*=\s*145f;/);
assert.match(cs, /reflMaxResolutionPx\s*=\s*AshfoxWorldBatch\.ReflMaxResolutionPx/);
assert.match(cs, /ReflMaxResolutionPx\s*=\s*512;/);
assert.match(cs, /GeometryUtility\.TestPlanesAABB\(/);
assert.match(cs, /QualitySettings\.lodBias\s*=/);
assert.match(cs, /QualitySettings\.maximumLODLevel\s*=/);

// 2. Unity v6: Universal LOD0/1/2 LODGroup + ShadowCastingMode.Off + 24m interior cull + Cloud LUT
assert.match(cs, /RingMetresPerBlockM\s*=\s*40f/);
assert.match(cs, /0\.42f,\s*0\.16f,\s*0\.0f/);
assert.match(cs, /AddComponent<LODGroup>\(\)/);
assert.match(cs, /lg\.SetLODs\(lods\)/);
assert.match(cs, /lg\.RecalculateBounds\(\)/);
assert.match(cs, /IsUnderLodTier\([\s\S]*2\)[\s\S]*ShadowCastingMode\.Off/);
assert.match(cs, /IsUnderRole\([\s\S]*"horizon"\)[\s\S]*ShadowCastingMode\.Off/);
assert.match(cs, /IsUnderRole\([\s\S]*"interior_props"\)[\s\S]*ShadowCastingMode\.Off/);
assert.match(cs, /world_flora_mask[\s\S]*ShadowCastingMode\.Off/);
assert.match(cs, /world_leaf_block[\s\S]*ShadowCastingMode\.Off/);
assert.equal(
  cs.includes('IsUnderNamedSuffix'),
  false,
  'Unity must not guess via IsUnderNamedSuffix',
);
assert.equal(
  cs.includes('StartsWith("world_flora")'),
  false,
  'Unity must use exact canonical flora material names',
);
assert.equal(
  gd.includes('begins_with("world_flora")'),
  false,
  'Godot must use exact canonical flora material names',
);
assert.match(cs, /ashfoxTier/);
assert.match(cs, /ashfoxRole/);
assert.match(cs, /ashfoxCastShadow/);
assert.match(cs, /AttachNodeMetaFromGlb\(GameObject root, byte\[\] glb\)/);
assert.match(cs, /AttachNodeMetaFromGltfJson\(GameObject root, string json\)/);
assert.match(cs, /AddComponent<AshfoxNodeMeta>\(\)/);
assert.match(cs, /public static int AttachGlbNodeMeta\(GameObject root, byte\[\] glb\)/);
assert.match(cs, /RegisterChunk\([^)]*byte\[\] glb = null\)/);
assert.match(cs, /ConfigureStaticHierarchy\(GameObject root, byte\[\] glb = null\)/);
assert.match(cs, /StampNodeMeta\(horizonGo\.transform, "horizon"\)/);
assert.match(gd, /ashfoxTier/);
assert.match(gd, /ashfoxRole/);
assert.match(gd, /ashfoxCastShadow/);
assert.match(cs, /InteriorCullDistanceM\s*=\s*64f/);
assert.match(cs, /FloraCullDistanceM\s*=\s*132f/);
assert.match(cs, /!IsGroundFloraRenderer\(/);
assert.match(cs, /UpdateInteriorPropCulling\(/);
assert.match(cs, /BuildCloudLutTexture\(/);
assert.match(cs, /CloudLutSize\s*=\s*256/);
assert.match(cs, /Shader\.SetGlobalTexture\("_CloudLut"/);

// 3. Unity v6: Settlement batching & <=48m / >64m collider ring
assert.match(cs, /RegisterSettlementStructures\(/);
assert.match(cs, /ShareTemplateMeshes\(/);
assert.match(cs, /ColliderAttachRadiusM\s*=\s*48f/);
assert.match(cs, /ColliderDetachRadiusM\s*=\s*64f/);
assert.match(cs, /public void UpdateColliderRing\(Vector3 focus\)/);
const csRegisterChunk = cs.slice(
  cs.indexOf('public void RegisterChunk('),
  cs.indexOf('public void UpdateColliderRing('),
);
assert.match(csRegisterChunk, /_hasColliderFocus/);
assert.match(csRegisterChunk, /!_hasColliderFocus \|\|/);
assert.match(csRegisterChunk, /Camera\.main/);
assert.match(csRegisterChunk, /AttachChunkColliders\(/);
assert.match(csRegisterChunk, /AttachLodGroups\(/);
assert.match(cs, /cameraPosition \?\? \(Camera\.main != null/);

// 4. Godot v4: visibility_range LOD0/1/2 + MultiMeshInstance3D settlements + 2-split 145m CSM + 512px reflection
assert.match(gd, /const LOD0_END_M: float = 48\.0/);
assert.match(gd, /const LOD1_END_M: float = 128\.0/);
assert.match(gd, /const INTERIOR_CULL_DIST_M: float = 64\.0/);
assert.match(gd, /const FLORA_CULL_DIST_M: float = 132\.0/);
assert.match(gd, /if is_ground_flora:\n[\s\S]*gi\.visibility_range_end = FLORA_CULL_DIST_M/);
assert.match(gd, /gi\.visibility_range_begin = 0\.0/);
assert.match(gd, /gi\.visibility_range_end = LOD0_END_M if \(has_t1 or has_t2\) else 0\.0/);
assert.match(gd, /gi\.visibility_range_begin = LOD0_END_M/);
assert.match(gd, /gi\.visibility_range_end = LOD1_END_M if has_t2 else 0\.0/);
assert.match(gd, /if tier < 0:\n[\s\S]*gi\.visibility_range_end = 0\.0/);
assert.match(gd, /VISIBILITY_RANGE_FADE_DISABLED/);
assert.match(gd, /SHADOW_PARALLEL_2_SPLITS/);
assert.match(gd, /directional_shadow_max_distance\s*=\s*145\.0/);
assert.match(gd, /const REFL_MAX_RES_PX: int = 512/);
assert.match(gd, /mesh_lod_threshold\s*=\s*4\.0/);
assert.match(gd, /is_position_in_frustum\(/);
assert.match(gd, /MultiMeshInstance3D\.new\(\)/);
assert.match(gd, /extract_interior_parts\(/);
assert.equal(/build_structure_multimesh_batches/.test(gd), false);
assert.match(gd, /build_cloud_lut_texture\(/);
assert.match(gd, /set_shader_parameter\("cloud_lut"/);

// 5. Godot v4: <=48.0m / >64.0m collider ring & syntax hygiene
assert.match(gd, /const COLLIDER_RADIUS_M: float = 48\.0/);
assert.match(gd, /const COLLIDER_DETACH_RADIUS_M: float = 64\.0/);
assert.match(gd, /func update_collider_ring\(focus: Vector3\) -> void:/);
const gdRegisterChunk = gd.slice(
  gd.indexOf('func register_chunk('),
  gd.indexOf('func update_collider_ring('),
);
assert.match(gdRegisterChunk, /_has_collider_focus/);
assert.match(gdRegisterChunk, /not _has_collider_focus or/);
assert.match(gdRegisterChunk, /get_camera_3d\(\)/);
assert.match(gdRegisterChunk, /_attach_chunk_colliders\(/);
assert.match(gdRegisterChunk, /apply_lod_visibility_ranges\(/);

assert.equal((cs.match(/\{/g) ?? []).length, (cs.match(/\}/g) ?? []).length, 'balanced C# braces');
for (const line of gd.split('\n')) {
  assert.doesNotMatch(line, /^\t* +\S/, `tab-only indent in GDScript: ${line}`);
}

console.log('sdkbatch5x: Unity v6 + Godot v4 LOD/batching/collider ring parity verified');
