//! Verified terrain texture-array leases, remapping, budgets, and optional native Bevy GPU binding.
//!
//! By default this module is renderer-free (matching `ashfox-bevy-streaming`). Enable the
//! `render` feature to construct native Bevy 0.20.1 `Image` (`TextureViewDimension::D2Array`)
//! assets and `StandardMaterial` handles directly from validated terrain array slots.

use ashfox_bevy_foundation::{
    Ktx2HeaderInfo, TerrainArraySlotId, TerrainArraysDescriptor, WORLD_DELIVERY_MAX_FILE_BYTES,
    WORLD_TERRAIN_ARRAYS_FILE, WorldDeliveryError, WorldDeliveryReader,
    parse_terrain_arrays_descriptor, validate_ktx2_header,
};
use std::collections::HashMap;
use std::sync::atomic::AtomicBool;

/// Bounded byte budget governing terrain array staging and retained residency.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TerrainArrayBudget {
    /// Maximum aggregate bytes retained across all leased KTX2 array slots.
    pub max_retained_bytes: u64,
    /// Maximum bytes allowed for any single slot payload.
    pub max_slot_bytes: u64,
}

impl Default for TerrainArrayBudget {
    fn default() -> Self {
        Self {
            max_retained_bytes: WORLD_DELIVERY_MAX_FILE_BYTES,
            max_slot_bytes: WORLD_DELIVERY_MAX_FILE_BYTES,
        }
    }
}

/// Snapshot telemetry for [`TerrainArrayManager`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TerrainArrayStats {
    /// Validated descriptor generation digest.
    pub generation: String,
    /// Active lease holders across all slots.
    pub active_leases: usize,
    /// Number of currently retained slots.
    pub active_slots: usize,
    /// Currently retained bytes.
    pub retained_bytes: u64,
    /// Peak retained bytes observed.
    pub peak_retained_bytes: u64,
    /// Total slot buffers revoked on release or dispose.
    pub revoked_slots: u64,
}

struct ResidentSlot {
    header: Ktx2HeaderInfo,
    bytes: Vec<u8>,
    holders: usize,
}

/// Durable, generation-bound manager for terrain KTX2 array slots and layer remapping.
///
/// Reuses `WorldDeliveryReader` verification and evicts slot byte buffers immediately
/// when their last lease releases while retaining the validated descriptor for reload.
pub struct TerrainArrayManager {
    descriptor: TerrainArraysDescriptor,
    layer_lookup: HashMap<u32, u32>,
    budget: TerrainArrayBudget,
    slots: HashMap<TerrainArraySlotId, ResidentSlot>,
    retained_bytes: u64,
    peak_retained_bytes: u64,
    active_leases: usize,
    revoked_slots: u64,
}

impl TerrainArrayManager {
    /// Loads and validates `terrain-arrays.json` through `delivery` and constructs a manager.
    pub fn open(
        delivery: &mut WorldDeliveryReader,
        read_bytes: impl FnMut(&str) -> Result<Vec<u8>, WorldDeliveryError>,
        budget: TerrainArrayBudget,
        expected_generation: Option<&str>,
        cancelled: Option<&AtomicBool>,
    ) -> Result<Self, WorldDeliveryError> {
        delivery.acquire_lease(WORLD_TERRAIN_ARRAYS_FILE, read_bytes, cancelled)?;
        let parsed = {
            let bytes = delivery
                .leased_bytes(WORLD_TERRAIN_ARRAYS_FILE)
                .ok_or(WorldDeliveryError::Cancelled)?;
            parse_terrain_arrays_descriptor(bytes, expected_generation)
        };
        delivery.release_lease(WORLD_TERRAIN_ARRAYS_FILE);
        Ok(Self::from_descriptor(parsed?, budget))
    }

    /// Constructs a manager from an already validated [`TerrainArraysDescriptor`].
    pub fn from_descriptor(
        descriptor: TerrainArraysDescriptor,
        budget: TerrainArrayBudget,
    ) -> Self {
        let layer_lookup = descriptor
            .layer_map
            .iter()
            .enumerate()
            .map(|(packed, &src)| (src, packed as u32))
            .collect();
        Self {
            descriptor,
            layer_lookup,
            budget,
            slots: HashMap::new(),
            retained_bytes: 0,
            peak_retained_bytes: 0,
            active_leases: 0,
            revoked_slots: 0,
        }
    }

    /// Returns the validated descriptor (durable reload source).
    pub fn descriptor(&self) -> &TerrainArraysDescriptor {
        &self.descriptor
    }

    /// Maps a logical source atlas slot index to its compact array layer index.
    pub fn remap_layer(&self, source_slot: u32) -> Option<u32> {
        self.layer_lookup.get(&source_slot).copied()
    }

    /// Returns a snapshot of residency and lease metrics.
    pub fn stats(&self) -> TerrainArrayStats {
        TerrainArrayStats {
            generation: self.descriptor.generation.clone(),
            active_leases: self.active_leases,
            active_slots: self.slots.len(),
            retained_bytes: self.retained_bytes,
            peak_retained_bytes: self.peak_retained_bytes,
            revoked_slots: self.revoked_slots,
        }
    }

    /// Acquires a verified lease for `slot_id`, validating its KTX2 header and byte budget.
    pub fn acquire_slot(
        &mut self,
        delivery: &mut WorldDeliveryReader,
        slot_id: TerrainArraySlotId,
        read_bytes: impl FnMut(&str) -> Result<Vec<u8>, WorldDeliveryError>,
        cancelled: Option<&AtomicBool>,
    ) -> Result<usize, WorldDeliveryError> {
        if let Some(slot) = self.slots.get_mut(&slot_id) {
            slot.holders += 1;
            self.active_leases += 1;
            return Ok(slot.holders);
        }
        let rec = self
            .descriptor
            .slots
            .iter()
            .find(|s| s.id == slot_id)
            .cloned()
            .ok_or_else(|| WorldDeliveryError::NotFound(slot_id.as_str().to_owned()))?;
        if rec.size > self.budget.max_slot_bytes
            || self.retained_bytes.saturating_add(rec.size) > self.budget.max_retained_bytes
        {
            return Err(WorldDeliveryError::BudgetExceeded(format!(
                "terrain array slot {} exceeds budget",
                slot_id.as_str()
            )));
        }
        delivery.acquire_lease(&rec.path, read_bytes, cancelled)?;
        let validated = {
            let raw = delivery
                .leased_bytes(&rec.path)
                .ok_or(WorldDeliveryError::Cancelled)?;
            validate_ktx2_header(
                raw,
                self.descriptor.tile_px,
                self.descriptor.layer_count,
                self.descriptor.mip_levels,
            )
            .map(|header| (header, raw.to_vec()))
        };
        delivery.release_lease(&rec.path);
        let (header, bytes) = validated?;
        let len = bytes.len() as u64;
        self.retained_bytes = self.retained_bytes.saturating_add(len);
        self.peak_retained_bytes = self.peak_retained_bytes.max(self.retained_bytes);
        self.active_leases += 1;
        self.slots.insert(
            slot_id,
            ResidentSlot {
                header,
                bytes,
                holders: 1,
            },
        );
        Ok(1)
    }

    /// Borrows verified KTX2 bytes and header metadata for an actively leased slot.
    pub fn leased_slot(&self, slot_id: TerrainArraySlotId) -> Option<(Ktx2HeaderInfo, &[u8])> {
        self.slots
            .get(&slot_id)
            .filter(|s| s.holders > 0)
            .map(|s| (s.header, s.bytes.as_slice()))
    }

    /// Releases one lease holder for `slot_id`; frees bytes when holders hit zero.
    pub fn release_slot(&mut self, slot_id: TerrainArraySlotId) {
        let mut evict = false;
        if let Some(slot) = self.slots.get_mut(&slot_id)
            && slot.holders > 0
        {
            slot.holders -= 1;
            self.active_leases -= 1;
            evict = slot.holders == 0;
        }
        if evict && let Some(removed) = self.slots.remove(&slot_id) {
            self.retained_bytes = self
                .retained_bytes
                .saturating_sub(removed.bytes.len() as u64);
            self.revoked_slots += 1;
        }
    }

    /// Releases and revokes all retained slot buffers while keeping the descriptor durable.
    pub fn dispose(&mut self) {
        for (_, removed) in self.slots.drain() {
            self.retained_bytes = self
                .retained_bytes
                .saturating_sub(removed.bytes.len() as u64);
            self.revoked_slots += 1;
        }
        self.active_leases = 0;
    }
}

#[cfg(feature = "render")]
pub mod render {
    //! Native Bevy 0.20.1 `Image` (`D2Array`), KTX2 decoding (`ktx2` + `basis-universal` +
    //! `zstd_rust`), and `MaterialExtension` bindings for terrain arrays.

    use super::{TerrainArrayBudget, TerrainArrayManager};
    use ashfox_bevy_foundation::{
        AshfoxWorldPhase, TerrainArraySlotId, TerrainArraysDescriptor, WORLD_DELIVERY_FILE,
        WORLD_TERRAIN_ARRAYS_FILE, WorldDeliveryError, WorldDeliveryLimits, WorldDeliveryReader,
        parse_world_delivery,
    };
    use ashfox_bevy_look::render::{AshfoxHorizonClipBounds, AshfoxLookSceneRoot};
    use ashfox_bevy_look::wet_material::{
        AshfoxWetParams, AshfoxWetnessState, build_wet_kernel_wgsl,
    };
    use ashfox_bevy_look::AshfoxLookRegistry;
    use bevy::app::{App, Update};
    use bevy::asset::io::AssetSourceId;
    use bevy::asset::{Asset, AssetServer, Assets, Handle, RenderAssetUsages, uuid_handle};
    use bevy::color::Color;
    use bevy::ecs::entity::Entity;
    use bevy::ecs::hierarchy::Children;
    use bevy::ecs::resource::Resource;
    use bevy::ecs::system::{Commands, Query, Res, ResMut};
    use bevy::gltf::{GltfAssetLabel, GltfMaterialExtras, GltfMaterialName};
    use bevy::image::{
        CompressedImageFormats, Image, ImageAddressMode, ImageFilterMode, ImageSampler,
        ImageSamplerDescriptor, ktx2_buffer_to_image,
    };
    use bevy::log::{error, info};
    use bevy::math::UVec4;
    use bevy::pbr::{
        ExtendedMaterial, MaterialExtension, MaterialPlugin, MeshMaterial3d, StandardMaterial,
    };
    use bevy::reflect::TypePath;
    use bevy::render::render_resource::{
        AsBindGroup, Extent3d, ShaderType, TextureDimension, TextureFormat, TextureViewDescriptor,
        TextureViewDimension,
    };
    use bevy::render::renderer::RenderDevice;
    use bevy::shader::{Shader, ShaderRef};
    use bevy::state::state_scoped::DespawnOnExit;
    use bevy::tasks::block_on;
    use bevy::time::Time;
    use bevy::world_serialization::{WorldAsset, WorldAssetRoot};
    use serde_json::Value;
    use std::collections::HashMap;
    use std::path::Path;

    const TERRAIN_ARRAY_SHADER_HANDLE: Handle<Shader> =
        uuid_handle!("9c47f5d2-8e1a-4b63-91f2-3e7b5a14d801");
    const TERRAIN_ARRAY_PREPASS_SHADER_HANDLE: Handle<Shader> =
        uuid_handle!("9c47f5d2-8e1a-4b63-91f2-3e7b5a14d802");
    const TERRAIN_MATERIAL_NAME: &str = "world_voxel_terrain_pbr";
    const LEAF_MATERIAL_NAME: &str = "world_leaf_block";
    const SCATTER_MATERIAL_NAME: &str = "world_scatter";
    const SCATTER_EMISSIVE_MATERIAL_NAME: &str = "world_scatter_emissive";
    const MODE_TERRAIN: u32 = 0;
    const MODE_LEAF: u32 = 1;
    const MODE_SCATTER: u32 = 2;
    const MODE_SCATTER_EMISSIVE: u32 = 3;

    const TERRAIN_CREVICE_WGSL: &str = include_str!("terrain_crevice.wgsl");

    const TERRAIN_ARRAY_HEADER: &str = r#"
import bevy_pbr::render::{
    forward_io::{VertexOutput, FragmentOutput},
    mesh_view_bindings::{view, lights},
    pbr_fragment::pbr_input_from_standard_material,
    pbr_functions::{alpha_discard, apply_pbr_lighting, main_pass_post_lighting_processing},
    pbr_types::STANDARD_MATERIAL_FLAGS_UNLIT_BIT,
};
"#;

    const TERRAIN_ARRAY_COMMON_WGSL: &str = r#"
struct TerrainArrayParams {
    layer_count: u32,
    mode: u32,
    grid_cols: u32,
    grid_rows: u32,
    emissive_gain: f32,
    _pad0: u32,
    _pad1: u32,
    _pad2: u32,
    remap: array<vec4<u32>, 64>,
    // Packed per source layer: porosity u8 | (puddleAffinity u8 << 8) | (wet << 16) | (hasBasin << 17).
    layer_meta: array<vec4<u32>, 64>,
};

@group(3) @binding(100) var<uniform> terrain_params: TerrainArrayParams;
@group(3) @binding(101) var terrain_base_arr: texture_2d_array<f32>;
@group(3) @binding(102) var terrain_sampler: sampler;
@group(3) @binding(103) var terrain_mr_arr: texture_2d_array<f32>;
@group(3) @binding(104) var terrain_normal_arr: texture_2d_array<f32>;
@group(3) @binding(105) var<uniform> wet_params: AshfoxWetParams;

// Direct uniform indexing avoids passing 1 KiB `array<vec4<u32>, 64>` by value (breaks Metal alpha discard).
fn remap_layer(src: u32) -> i32 {
    let clamped = min(src, 255u);
    let vec_val = terrain_params.remap[clamped / 4u];
    let lane = clamped % 4u;
    var packed = vec_val.x;
    if lane == 1u {
        packed = vec_val.y;
    } else if lane == 2u {
        packed = vec_val.z;
    } else if lane == 3u {
        packed = vec_val.w;
    }
    return i32(min(packed, max(terrain_params.layer_count, 1u) - 1u));
}

fn read_layer_meta(src: u32) -> u32 {
    let clamped = min(src, 255u);
    let vec_val = terrain_params.layer_meta[clamped / 4u];
    let lane = clamped % 4u;
    var packed = vec_val.x;
    if lane == 1u {
        packed = vec_val.y;
    } else if lane == 2u {
        packed = vec_val.z;
    } else if lane == 3u {
        packed = vec_val.w;
    }
    return packed;
}

fn sample_leaf_base(local_uv: vec2<f32>, layer: i32, scaled_uv: vec2<f32>) -> vec4<f32> {
    let tile_sz = vec2<f32>(textureDimensions(terrain_base_arr, 0));
    let px = scaled_uv * tile_sz;
    let footprint = max(length(dpdx(px)), length(dpdy(px)));
    let lod = min(log2(max(footprint, 1.0)), 4.0);
    let lo = floor(lod);
    let a = textureSampleLevel(terrain_base_arr, terrain_sampler, local_uv, layer, lo);
    let b = textureSampleLevel(terrain_base_arr, terrain_sampler, local_uv, layer, ceil(lod));
    let coverage = mix(a.a, b.a, lod - lo);
    let rgb = mix(a.rgb * a.a, b.rgb * b.a, lod - lo);
    return vec4<f32>(rgb / max(coverage, 0.00001), coverage);
}
"#;

    const TERRAIN_ARRAY_PREPASS_HEADER: &str = r#"
import bevy_pbr::{
    prepass::io::VertexOutput,
    render::{
        mesh_bindings::mesh,
        pbr_bindings,
        pbr_prepass_functions::prepass_alpha_discard,
    },
};
@if(PREPASS_FRAGMENT)
import bevy_pbr::prepass::io::FragmentOutput;
@if(BINDLESS)
import bevy_pbr::render::pbr_bindings::material_indices;
"#;

    const TERRAIN_ARRAY_PREPASS_BODY: &str = r#"
fn terrain_prepass_discard(in: VertexOutput) {
    @if(MAY_DISCARD) {
        @if(BINDLESS) {
            let slot = mesh[in.instance_index].material_and_lightmap_bind_group_slot & 0xffffu;
            let mat = pbr_bindings::material_array[material_indices[slot].material];
            let base_color = mat.base_color;
            let flags = mat.flags;
            let alpha_cutoff = mat.alpha_cutoff;
        } @else {
            let base_color = pbr_bindings::material.base_color;
            let flags = pbr_bindings::material.flags;
            let alpha_cutoff = pbr_bindings::material.alpha_cutoff;
        }
        if terrain_params.mode == 1u {
            let grid = vec2<f32>(
                f32(max(terrain_params.grid_cols, 1u)),
                f32(max(terrain_params.grid_rows, 1u)),
            );
            var atlas_uv = vec2<f32>(0.0);
            @if(VERTEX_UVS_A) {
                atlas_uv = in.uv;
            }
            let scaled = atlas_uv * grid;
            let cell = clamp(floor(scaled), vec2<f32>(0.0), grid - vec2<f32>(1.0));
            let local_uv = scaled - cell;
            let layer = remap_layer(u32(dot(cell, vec2<f32>(1.0, grid.x)) + 0.5));
            let leaf_base = sample_leaf_base(local_uv, layer, scaled);
            prepass_alpha_discard(flags, alpha_cutoff, base_color * leaf_base);
        }
    }
}

@if(PREPASS_FRAGMENT)
@fragment
fn fragment(in: VertexOutput) -> FragmentOutput {
    terrain_prepass_discard(in);
    var out: FragmentOutput;
    @if(UNCLIPPED_DEPTH_ORTHO_EMULATION)
    out.frag_depth = in.unclipped_depth;
    return out;
}

@if(!PREPASS_FRAGMENT)
@fragment
fn fragment(in: VertexOutput) {
    terrain_prepass_discard(in);
}
"#;

    const TERRAIN_ARRAY_BODY: &str = r#"
struct TerrainChannels {
    base: vec4<f32>,
    roughness: f32,
    metallic: f32,
    ao: f32,
    height: f32,
    basin: f32,
    normal_t: vec3<f32>,
};

// Single channel-unpacking entry point so changing array packing updates one function.
fn sample_terrain_channels(
    uv: vec2<f32>,
    layer: i32,
    ddx_uv: vec2<f32>,
    ddy_uv: vec2<f32>,
) -> TerrainChannels {
    let base = textureSampleGrad(terrain_base_arr, terrain_sampler, uv, layer, ddx_uv, ddy_uv);
    let mr = textureSampleGrad(terrain_mr_arr, terrain_sampler, uv, layer, ddx_uv, ddy_uv);
    let norm = textureSampleGrad(terrain_normal_arr, terrain_sampler, uv, layer, ddx_uv, ddy_uv);
    return TerrainChannels(
        base,
        clamp(mr.g, 0.04, 1.0),
        mr.b,
        clamp(mr.r, 0.0, 1.0),
        clamp(mr.a, 0.0, 1.0),
        clamp(norm.a, 0.0, 1.0),
        norm.xyz * 2.0 - vec3<f32>(1.0),
    );
}

@fragment
fn fragment(
    in: VertexOutput,
    @builtin(front_facing) is_front: bool,
) -> FragmentOutput {
    var pbr_input = pbr_input_from_standard_material(in, is_front);
    let wn = normalize(in.world_normal);
    var surf_height = 0.5;
    var surf_basin = 0.0;
    var surf_ao = 1.0;
    var vert_ao = 1.0;
    var sky_access = 1.0;
    var sky_exposure = 1.0;
    var layer_porosity = wet_params.porosity;
    var layer_affinity = 0.0;
    var layer_has_basin = 0.0;
    var layer_is_wet = 1.0;
    var wet_eligible = false;

    if terrain_params.mode == 0u {
        let an = abs(wn);
        var t_vec: vec3<f32>;
        var b_vec: vec3<f32>;
        if an.y >= an.x && an.y >= an.z {
            t_vec = vec3<f32>(1.0, 0.0, 0.0);
            b_vec = vec3<f32>(0.0, 0.0, 1.0);
        } else if an.x >= an.z {
            let sx = select(1.0, -1.0, wn.x >= 0.0);
            t_vec = vec3<f32>(0.0, 0.0, sx);
            b_vec = vec3<f32>(0.0, -1.0, 0.0);
        } else {
            let sz = select(-1.0, 1.0, wn.z >= 0.0);
            t_vec = vec3<f32>(sz, 0.0, 0.0);
            b_vec = vec3<f32>(0.0, -1.0, 0.0);
        }
        let uv = vec2<f32>(dot(in.world_position.xyz, t_vec), dot(in.world_position.xyz, b_vec));
        var src_layer = 0u;
        @if(VERTEX_UVS_B) {
            src_layer = u32(floor(in.uv_b.y * 255.0 + 0.5));
            vert_ao = clamp(in.uv_b.x, 0.0, 1.0);
        }
        @if(VERTEX_COLORS) {
            // `foundation/src/glb.rs` aliases `_SKY_EDGE` (VEC4 U8 norm) as `COLOR_0` on terrain.
            sky_access = clamp(in.color.x, 0.03, 1.0);
            sky_exposure = clamp(in.color.y, 0.0, 1.0);
        }
        let lmeta = read_layer_meta(src_layer);
        layer_porosity = f32(lmeta & 255u) / 255.0;
        layer_affinity = f32((lmeta >> 8u) & 255u) / 255.0;
        layer_is_wet = select(0.0, 1.0, (lmeta & 65536u) != 0u);
        layer_has_basin = select(0.0, 1.0, (lmeta & 131072u) != 0u);
        let s = sample_terrain_channels(uv, remap_layer(src_layer), dpdx(uv), dpdy(uv));
        let crevice = ashfoxCreviceFactor(s.ao, s.height);
        let joint_dirt = ashfoxCreviceDirt(crevice);
        pbr_input.material.base_color = vec4<f32>(s.base.rgb * joint_dirt.x, s.base.a);
        pbr_input.material.base_color = alpha_discard(
            pbr_input.material.flags,
            pbr_input.material.alpha_cutoff,
            pbr_input.material.base_color,
        );
        pbr_input.material.perceptual_roughness = clamp(s.roughness + joint_dirt.y, 0.04, 0.98);
        pbr_input.material.metallic = s.metallic;
        pbr_input.material.clearcoat = 0.0;
        pbr_input.diffuse_occlusion = vec3<f32>(vert_ao * s.ao);
        // `normalMap.ts` encodes OpenGL tangent space (+Y = image up = -v); `b_vec` follows +v.
        pbr_input.N = normalize(t_vec * s.normal_t.x - b_vec * s.normal_t.y + wn * max(s.normal_t.z, 0.001));
        surf_height = s.height;
        surf_basin = s.basin;
        surf_ao = s.ao;
        wet_eligible = layer_is_wet > 0.5;
    } else {
        let grid = vec2<f32>(
            f32(max(terrain_params.grid_cols, 1u)),
            f32(max(terrain_params.grid_rows, 1u)),
        );
        var atlas_uv = vec2<f32>(0.0);
        @if(VERTEX_UVS_A) {
            atlas_uv = in.uv;
        }
        let scaled = atlas_uv * grid;
        let cell = clamp(floor(scaled), vec2<f32>(0.0), grid - vec2<f32>(1.0));
        let local_uv = scaled - cell;
        let src_layer = u32(dot(cell, vec2<f32>(1.0, grid.x)) + 0.5);
        let layer = remap_layer(src_layer);
        let s = sample_terrain_channels(local_uv, layer, dpdx(scaled), dpdy(scaled));
        if terrain_params.mode == 1u {
            let leaf_base = sample_leaf_base(local_uv, layer, scaled);
            pbr_input.material.base_color *= leaf_base;
            pbr_input.material.base_color = alpha_discard(
                pbr_input.material.flags,
                pbr_input.material.alpha_cutoff,
                pbr_input.material.base_color,
            );
            pbr_input.material.perceptual_roughness = clamp(
                pbr_input.material.perceptual_roughness * s.roughness,
                0.04,
                1.0,
            );
            var leaf_occ = 0.85;
            @if(VERTEX_COLORS) {
                let raw_occ = max(dot(in.color.rgb, vec3<f32>(0.3333333)), 0.0);
                leaf_occ = clamp(pow(max(raw_occ, 0.000001), 0.45454545), 0.0, 1.0);
            }
            pbr_input.diffuse_occlusion = vec3<f32>(s.ao * mix(0.24, 0.92, leaf_occ * leaf_occ));
            pbr_input.specular_occlusion = mix(0.04, 0.16, leaf_occ);
        } else {
            pbr_input.material.base_color *= s.base;
            pbr_input.material.base_color = alpha_discard(
                pbr_input.material.flags,
                pbr_input.material.alpha_cutoff,
                pbr_input.material.base_color,
            );
            pbr_input.material.perceptual_roughness = clamp(
                pbr_input.material.perceptual_roughness * s.roughness,
                0.04,
                1.0,
            );
            pbr_input.material.metallic *= s.metallic;
            @if(VERTEX_TANGENTS) {
                let t_vec = normalize(in.world_tangent.xyz);
                let b_vec = normalize(cross(wn, t_vec)) * in.world_tangent.w;
                pbr_input.N = normalize(t_vec * s.normal_t.x + b_vec * s.normal_t.y + wn * max(s.normal_t.z, 0.001));
            }
            if terrain_params.mode == 3u {
                var v_tint = vec3<f32>(1.0);
                @if(VERTEX_COLORS) {
                    v_tint = max(in.color.rgb, vec3<f32>(0.0));
                }
                // Alpha = 0.0 keeps authored HDR lamp emissive independent of `view.exposure`.
                pbr_input.material.emissive = vec4<f32>(
                    pbr_input.material.emissive.rgb * s.base.rgb * v_tint * terrain_params.emissive_gain,
                    0.0,
                );
            } else {
                surf_height = s.height;
                surf_basin = s.basin;
                wet_eligible = true;
            }
        }
    }

    var wet_pool = 0.0;
    let view_dir = normalize(view.world_position - in.world_position.xyz);
    if wet_eligible {
        var layer_wp = wet_params;
        if terrain_params.mode == 0u {
            // Gate rain strictly by `_SKY_EDGE.y` shelter (cutoff 0.02 matching `WETNESS_TUNING.skyExposureDryCutoff`).
            let rain_mask = select(
                0.0,
                clamp(wet_params.surface_wetness, 0.0, 1.0) * ashfox_wet_smoothstep(0.02, 1.0, sky_exposure),
                wet_params.surface_wetness > 0.0 && sky_exposure > 0.02,
            );
            layer_wp.surface_wetness = rain_mask;
            layer_wp.porosity = layer_porosity;
            layer_wp.surf_affinity = layer_affinity;
            layer_wp.has_basin = layer_has_basin;
        }
        let wet_res = ashfox_eval_wet_surface(
            pbr_input.material.base_color.rgb,
            pbr_input.material.perceptual_roughness,
            pbr_input.material.metallic,
            0.0,
            pbr_input.material.clearcoat_perceptual_roughness,
            pbr_input.N,
            wn,
            in.world_position.xyz,
            surf_height,
            layer_wp,
        );
        let aff_gate = select(1.0, ashfox_wet_smoothstep(0.35, 0.65, clamp(layer_affinity, 0.0, 1.0)), terrain_params.mode == 0u);
        let basin_gate = select(1.0, layer_has_basin, terrain_params.mode == 0u);
        let joint_pool = basin_gate
            * aff_gate
            * ashfox_wet_smoothstep(0.15, 0.85, surf_basin)
            * ashfoxCreviceWater(layer_wp.surface_wetness, surf_ao, surf_height)
            * clamp(layer_wp.puddle_coverage, 0.0, 1.0)
            * ashfox_wet_smoothstep(0.84, 0.96, max(wn.y, 0.0));
        wet_pool = max(wet_res.pool_mask, joint_pool);
        pbr_input.material.base_color = vec4<f32>(wet_res.base_color, pbr_input.material.base_color.a);
        pbr_input.material.perceptual_roughness = min(
            wet_res.perceptual_roughness,
            mix(wet_res.perceptual_roughness, ASHFOX_WET_POOL_ROUGHNESS, joint_pool),
        );
        pbr_input.material.clearcoat = max(wet_res.clearcoat, joint_pool);
        pbr_input.material.clearcoat_perceptual_roughness = mix(
            wet_res.clearcoat_roughness,
            ASHFOX_WET_POOL_ROUGHNESS,
            joint_pool,
        );
        var wet_n = wet_res.normal;
        if joint_pool > wet_res.pool_mask {
            let pn = ashfox_wet_pool_normal(
                in.world_position.xz,
                layer_wp.ripple_time,
                layer_wp.rain_intensity,
            );
            wet_n = normalize(mix(wet_n, pn, joint_pool));
        }
        pbr_input.N = wet_n;
        @if(STANDARD_MATERIAL_CLEARCOAT) {
            pbr_input.clearcoat_N = wet_n;
        }
    }

    if terrain_params.mode == 0u {
        // Keep raw per-texel AO for micro-shadow, cavity diffuse, and specular occlusion so wet joints stay dark.
        var sun_nl = 1.0;
        if lights.n_directional_lights > 0u {
            sun_nl = max(dot(pbr_input.N, lights.directional_lights[0].direction_to_light), 0.0);
        }
        let micro_vis = ashfoxMicroShadow(sun_nl, surf_ao);
        let joint_ao = ashfoxPomCavityAmbient(surf_ao, surf_height, micro_vis);
        pbr_input.diffuse_occlusion = vec3<f32>(vert_ao * joint_ao * sky_access);
        pbr_input.specular_occlusion = ashfoxSpecularOcclusion(
            max(dot(pbr_input.N, view_dir), 0.0),
            surf_ao,
            pbr_input.material.perceptual_roughness,
        ) * sky_access;
    }

    var out: FragmentOutput;
    if (pbr_input.material.flags & STANDARD_MATERIAL_FLAGS_UNLIT_BIT) == 0u {
        out.color = apply_pbr_lighting(pbr_input);
    } else {
        out.color = pbr_input.material.base_color;
    }
    let _unused_wet_pool = wet_pool;
    out.color = main_pass_post_lighting_processing(pbr_input, out.color);
    return out;
}
"#;

    fn build_terrain_array_shader() -> Shader {
        let source = format!(
            "{TERRAIN_ARRAY_HEADER}\n{TERRAIN_CREVICE_WGSL}\n{}\n{TERRAIN_ARRAY_COMMON_WGSL}\n{TERRAIN_ARRAY_BODY}",
            build_wet_kernel_wgsl()
        );
        Shader::from_wesl(source, "ashfox_terrain_array.wesl")
    }

    fn build_terrain_array_prepass_shader() -> Shader {
        let source = format!(
            "{TERRAIN_ARRAY_PREPASS_HEADER}\n{}\n{TERRAIN_ARRAY_COMMON_WGSL}\n{TERRAIN_ARRAY_PREPASS_BODY}",
            build_wet_kernel_wgsl()
        );
        Shader::from_wesl(source, "ashfox_terrain_array_prepass.wesl")
    }

    /// GPU uniform payload for [`AshfoxTerrainArrayExtension`].
    #[derive(Clone, Debug, ShaderType)]
    pub struct TerrainArrayParams {
        /// Number of packed layers in every terrain `D2Array` texture.
        pub layer_count: u32,
        /// Material sampling mode (`0` terrain, `1` leaf block, `2` scatter, `3` scatter emissive).
        pub mode: u32,
        /// Packed atlas column count.
        pub grid_cols: u32,
        /// Packed atlas row count.
        pub grid_rows: u32,
        /// Emissive multiplier for `world_scatter_emissive`.
        pub emissive_gain: f32,
        /// Struct padding.
        pub _pad0: u32,
        /// Struct padding.
        pub _pad1: u32,
        /// Struct padding keeping `remap` 16-byte aligned.
        pub _pad2: u32,
        /// Compact lookup table mapping logical source atlas slots `0..255` to packed array layers.
        pub remap: [UVec4; 64],
        /// Packed per-layer wetness metadata (`porosity | affinity<<8 | wet<<16 | has_basin<<17`).
        pub layer_meta: [UVec4; 64],
    }

    fn default_layer_meta() -> [UVec4; 64] {
        // Default: porosity = 0.0, affinity = 0.0, wet = 1, has_basin = 0 (strictly matte until extras arrive).
        [UVec4::splat(1u32 << 16); 64]
    }

    fn pack_layer_meta(extras: Option<&GltfMaterialExtras>) -> Option<[UVec4; 64]> {
        let v = serde_json::from_str::<Value>(extras?.value.as_str()).ok()?;
        let ta = v.get("ashfoxTerrainArray")?;
        let has_basin = ta
            .get("hasBasinPotential")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let layers = ta.get("layers")?.as_array()?;
        let mut flat = [1u32 << 16; 256];
        for (i, l) in layers.iter().take(256).enumerate() {
            let por = l
                .get("porosity")
                .and_then(Value::as_f64)
                .map_or(0.0, |x| x.clamp(0.0, 1.0));
            let aff = l
                .get("puddleAffinity")
                .and_then(Value::as_f64)
                .map_or(0.0, |x| x.clamp(0.0, 1.0));
            let wet = l.get("wet").and_then(Value::as_bool).unwrap_or(true);
            let por_u8 = (por * 255.0).round() as u32;
            let aff_u8 = (aff * 255.0).round() as u32;
            flat[i] = por_u8
                | (aff_u8 << 8)
                | if wet { 1u32 << 16 } else { 0u32 }
                | if has_basin { 1u32 << 17 } else { 0u32 };
        }
        let mut out = [UVec4::ZERO; 64];
        for i in 0..64 {
            out[i] = UVec4::new(
                flat[i * 4],
                flat[i * 4 + 1],
                flat[i * 4 + 2],
                flat[i * 4 + 3],
            );
        }
        Some(out)
    }

    impl TerrainArrayParams {
        /// Packs a descriptor `layer_map` into GPU uniform vectors.
        pub fn from_layer_map(layer_map: &[u32], layer_count: u32) -> Self {
            Self::with_mode(layer_map, layer_count, MODE_TERRAIN, 1, 1, 0.0)
        }

        /// Packs a descriptor `layer_map` and material sampling mode into GPU uniform vectors.
        pub fn with_mode(
            layer_map: &[u32],
            layer_count: u32,
            mode: u32,
            grid_cols: u32,
            grid_rows: u32,
            emissive_gain: f32,
        ) -> Self {
            let mut flat = [0u32; 256];
            for (packed, &src) in layer_map.iter().enumerate() {
                if (src as usize) < flat.len() {
                    flat[src as usize] = packed as u32;
                }
            }
            let mut remap = [UVec4::ZERO; 64];
            for i in 0..64 {
                remap[i] = UVec4::new(
                    flat[i * 4],
                    flat[i * 4 + 1],
                    flat[i * 4 + 2],
                    flat[i * 4 + 3],
                );
            }
            Self {
                layer_count,
                mode,
                grid_cols,
                grid_rows,
                emissive_gain,
                _pad0: 0,
                _pad1: 0,
                _pad2: 0,
                remap,
                layer_meta: default_layer_meta(),
            }
        }
    }

    /// Bevy 0.20.1 `MaterialExtension` binding all three KTX2 `D2Array` terrain channels.
    #[derive(Asset, AsBindGroup, TypePath, Clone, Debug)]
    pub struct AshfoxTerrainArrayExtension {
        /// Layer count, mode, and source-to-packed layer remap table.
        #[uniform(100)]
        pub params: TerrainArrayParams,
        /// sRGB base color + cutout alpha `D2Array` image.
        #[texture(101, dimension = "2d_array")]
        #[sampler(102)]
        pub base: Handle<Image>,
        /// Linear AO / roughness / metallic / height `D2Array` image.
        #[texture(103, dimension = "2d_array")]
        pub mr: Handle<Image>,
        /// Linear tangent-space normal + basin potential `D2Array` image.
        #[texture(104, dimension = "2d_array")]
        pub normal: Handle<Image>,
        /// Live wetness, Lekner-Dorf darkening, and macro puddle parameters from `wet.wgsl`.
        #[uniform(105)]
        pub wet: AshfoxWetParams,
    }

    impl MaterialExtension for AshfoxTerrainArrayExtension {
        fn fragment_shader() -> ShaderRef {
            TERRAIN_ARRAY_SHADER_HANDLE.clone().into()
        }

        fn prepass_fragment_shader() -> ShaderRef {
            TERRAIN_ARRAY_PREPASS_SHADER_HANDLE.clone().into()
        }
    }

    /// Extended PBR material used by default whenever `terrain-arrays.json` is present.
    pub type AshfoxTerrainArrayMaterial =
        ExtendedMaterial<StandardMaterial, AshfoxTerrainArrayExtension>;

    /// Native Bevy GPU handles for the three bound terrain array slots.
    #[derive(Resource, Clone, Debug)]
    pub struct TerrainArrayHandles {
        /// sRGB base color + alpha cutout `D2Array` image handle.
        pub base: Handle<Image>,
        /// Linear AO / Roughness / Metallic / Height `D2Array` image handle.
        pub mr: Handle<Image>,
        /// Linear tangent-space normal + basin potential `D2Array` image handle.
        pub normal: Handle<Image>,
        /// Native material handle referencing the bound terrain arrays.
        pub material: Handle<StandardMaterial>,
        /// Extended array material handle replacing `world_voxel_terrain_pbr`.
        pub array_material: Option<Handle<AshfoxTerrainArrayMaterial>>,
        /// Selected compressed GPU texture format (`ASTC_4x4` or `BC7`).
        pub format_name: String,
        /// Array layer count stored in every slot image.
        pub layer_count: u32,
        /// Full mip level count stored in every slot image.
        pub mip_level_count: u32,
    }

    /// Selects the required compressed target on Metal/desktop (`ASTC 4x4` preferred, else `BC7`).
    pub fn select_terrain_compressed_format(
        supported: CompressedImageFormats,
    ) -> Result<(CompressedImageFormats, &'static str), String> {
        if supported.contains(CompressedImageFormats::ASTC_LDR) {
            return Ok((CompressedImageFormats::ASTC_LDR, "ASTC_4x4"));
        }
        if supported.contains(CompressedImageFormats::BC) {
            return Ok((CompressedImageFormats::BC, "BC7"));
        }
        Err(format!(
            "Terrain arrays require ASTC_LDR or BC7 GPU support, got {supported:?}"
        ))
    }

    /// Decodes a Zstd-supercompressed UASTC KTX2 2D-array using Bevy 0.20.1's own loader.
    pub fn decode_terrain_ktx2_image(
        bytes: &[u8],
        supported: CompressedImageFormats,
        is_srgb: bool,
    ) -> Result<(Image, &'static str), String> {
        let (target_flag, format_name) = select_terrain_compressed_format(supported)?;
        let mut image = ktx2_buffer_to_image(bytes, target_flag, is_srgb)
            .map_err(|err| format!("Failed decoding terrain KTX2 array ({format_name}): {err}"))?;
        let is_d2_array = image
            .texture_view_descriptor
            .as_ref()
            .and_then(|v| v.dimension)
            == Some(TextureViewDimension::D2Array);
        if !is_d2_array {
            return Err("Decoded terrain KTX2 image is not a D2Array".to_owned());
        }
        image.sampler = ImageSampler::Descriptor(ImageSamplerDescriptor {
            address_mode_u: ImageAddressMode::Repeat,
            address_mode_v: ImageAddressMode::Repeat,
            mag_filter: ImageFilterMode::Linear,
            min_filter: ImageFilterMode::Linear,
            mipmap_filter: ImageFilterMode::Linear,
            anisotropy_clamp: 8,
            ..Default::default()
        });
        image.asset_usage = RenderAssetUsages::RENDER_WORLD;
        Ok((image, format_name))
    }

    /// Builds a native Bevy 0.20.1 `TextureViewDimension::D2Array` image from aligned mip bytes.
    pub fn build_terrain_array_image(
        tile_px: u32,
        layer_count: u32,
        mip_level_count: u32,
        format: TextureFormat,
        data: Vec<u8>,
    ) -> Image {
        let mut image = Image::new(
            Extent3d {
                width: tile_px,
                height: tile_px,
                depth_or_array_layers: layer_count,
            },
            TextureDimension::D2,
            data,
            format,
            RenderAssetUsages::RENDER_WORLD,
        );
        image.texture_descriptor.mip_level_count = mip_level_count;
        image.texture_view_descriptor = Some(TextureViewDescriptor {
            dimension: Some(TextureViewDimension::D2Array),
            array_layer_count: Some(layer_count),
            mip_level_count: Some(mip_level_count),
            ..Default::default()
        });
        image
    }

    /// Aligned RGBA mip-chain buffers for all three terrain array slots.
    #[derive(Clone, Debug)]
    pub struct TerrainArrayMipData {
        /// sRGB base color + alpha cutout mip bytes.
        pub base: Vec<u8>,
        /// Linear AO / Roughness / Metallic / Height mip bytes.
        pub mr: Vec<u8>,
        /// Linear tangent-space normal + basin potential mip bytes.
        pub normal: Vec<u8>,
    }

    /// Registers native `D2Array` images and a `StandardMaterial` bound to them.
    pub fn create_terrain_array_handles(
        images: &mut Assets<Image>,
        materials: &mut Assets<StandardMaterial>,
        tile_px: u32,
        layer_count: u32,
        mip_level_count: u32,
        mips: TerrainArrayMipData,
    ) -> TerrainArrayHandles {
        let base = images.add(build_terrain_array_image(
            tile_px,
            layer_count,
            mip_level_count,
            TextureFormat::Rgba8UnormSrgb,
            mips.base,
        ));
        let mr = images.add(build_terrain_array_image(
            tile_px,
            layer_count,
            mip_level_count,
            TextureFormat::Rgba8Unorm,
            mips.mr,
        ));
        let normal = images.add(build_terrain_array_image(
            tile_px,
            layer_count,
            mip_level_count,
            TextureFormat::Rgba8Unorm,
            mips.normal,
        ));
        let material = materials.add(StandardMaterial {
            base_color: Color::WHITE,
            base_color_texture: Some(base.clone()),
            metallic_roughness_texture: Some(mr.clone()),
            normal_map_texture: Some(normal.clone()),
            metallic: 1.0,
            perceptual_roughness: 1.0,
            ..Default::default()
        });
        TerrainArrayHandles {
            base,
            mr,
            normal,
            material,
            array_material: None,
            format_name: "RGBA8".to_owned(),
            layer_count,
            mip_level_count,
        }
    }

    use bevy::material::AlphaMode;

    /// Readable load state of the auto-bound terrain arrays (never panics or falls back to PNG).
    #[derive(Resource, Clone, Debug, Default, PartialEq, Eq)]
    pub enum TerrainArrayLoadState {
        /// Waiting for `RenderDevice` and asset inspection.
        #[default]
        Pending,
        /// No `terrain-arrays.json` descriptor is declared for this world.
        Absent,
        /// All three KTX2 `D2Array` slots loaded, verified, and bound.
        Ready {
            /// Selected GPU texture format (`ASTC_4x4` or `BC7`).
            format_name: String,
            /// Layer count stored in each array.
            layer_count: u32,
            /// Mip level count stored in each array.
            mip_level_count: u32,
        },
        /// Descriptor or KTX2 slot verification/decoding failed; app stays alive without PNG fallback.
        Failed(String),
    }

    type MaterialCacheKey = (u32, u32, bool, u8, u32);

    fn alpha_mode_key(mode: AlphaMode) -> (u8, u32) {
        match mode {
            AlphaMode::Opaque => (0, 0),
            AlphaMode::Mask(c) => (1, c.to_bits()),
            AlphaMode::Blend => (2, 0),
            AlphaMode::Premultiplied => (3, 0),
            AlphaMode::Add => (4, 0),
            AlphaMode::Multiply => (5, 0),
            AlphaMode::AlphaToCoverage => (6, 0),
        }
    }

    fn material_mode_for_name(name: &str) -> Option<u32> {
        match name {
            TERRAIN_MATERIAL_NAME => Some(MODE_TERRAIN),
            LEAF_MATERIAL_NAME => Some(MODE_LEAF),
            SCATTER_MATERIAL_NAME => Some(MODE_SCATTER),
            SCATTER_EMISSIVE_MATERIAL_NAME => Some(MODE_SCATTER_EMISSIVE),
            _ => None,
        }
    }

    fn parse_lamp_glow_gains(extras: Option<&GltfMaterialExtras>) -> Option<[f32; 4]> {
        let v = serde_json::from_str::<Value>(extras?.value.as_str()).ok()?;
        let g = v.get("ashfoxLampGlow")?;
        let pick = |k: &str| {
            g.get(k)
                .and_then(Value::as_f64)
                .filter(|&s| s >= 0.0 && s.is_finite())
                .map(|s| s as f32)
        };
        Some([
            pick("noon")?,
            pick("dawn")?,
            pick("golden_hour")?,
            pick("night")?,
        ])
    }

    fn lamp_glow_for_plan(gains: [f32; 4], emission_level: f32) -> f32 {
        // Match Three.js `worldLights.ts`: `lamp.night * schedule.emissionLevel`.
        gains[3] * emission_level
    }

    #[derive(Resource, Default)]
    struct TerrainArrayProbe {
        initialized: bool,
        bound_meshes: usize,
        array_material: Option<Handle<AshfoxTerrainArrayMaterial>>,
        base: Option<Handle<Image>>,
        mr: Option<Handle<Image>>,
        normal: Option<Handle<Image>>,
        layer_map: Vec<u32>,
        layer_count: u32,
        source_cols: u32,
        source_rows: u32,
        format_name: Option<String>,
        cached_mats: HashMap<MaterialCacheKey, Handle<AshfoxTerrainArrayMaterial>>,
        layer_meta: Option<[UVec4; 64]>,
        emissive_gains: HashMap<Handle<AshfoxTerrainArrayMaterial>, [f32; 4]>,
    }

    fn read_asset_bytes(asset_server: &AssetServer, rel: &str) -> Result<Vec<u8>, String> {
        let source = asset_server
            .get_source(AssetSourceId::Default)
            .map_err(|err| format!("Missing default asset source: {err}"))?;
        let reader = source.reader();
        block_on(async {
            let mut r = reader
                .read(Path::new(rel))
                .await
                .map_err(|err| format!("Failed reading '{rel}': {err:?}"))?;
            let mut out = Vec::new();
            r.read_to_end(&mut out)
                .await
                .map_err(|err| format!("Failed draining '{rel}': {err}"))?;
            Ok(out)
        })
    }

    fn join_world_rel(world_dir: &str, rel: &str) -> String {
        if world_dir.is_empty() {
            rel.to_owned()
        } else {
            format!("{world_dir}/{rel}")
        }
    }

    fn delivery_references_terrain_arrays(bytes: &[u8]) -> bool {
        let Ok(val) = serde_json::from_slice::<Value>(bytes) else {
            return false;
        };
        val.get("files")
            .and_then(Value::as_array)
            .is_some_and(|files| {
                files.iter().any(|f| {
                    f.get("path").and_then(Value::as_str) == Some(WORLD_TERRAIN_ARRAYS_FILE)
                })
            })
    }

    /// Readable load state of the auto-bound `world_horizon.glb` ring and far water.
    #[derive(Resource, Clone, Debug, Default, PartialEq, Eq)]
    pub enum HorizonLoadState {
        /// Waiting for `AshfoxLookRegistry` and `AssetServer` to inspect `.world.json`.
        #[default]
        Pending,
        /// No `horizonFile` is declared in this world manifest.
        Absent,
        /// `world_horizon.glb` has been spawned, clipped to playable bounds, and bound.
        Ready {
            /// Relative asset path of the loaded horizon GLB.
            path: String,
        },
    }

    #[derive(Resource, Default)]
    struct HorizonProbe {
        spawned: bool,
        entity: Option<Entity>,
        path: Option<String>,
    }

    fn find_world_meta_json(asset_server: &AssetServer) -> Option<(String, Value)> {
        let manifest_bytes = read_asset_bytes(asset_server, "manifest.json").ok()?;
        let manifest: Value = serde_json::from_slice(&manifest_bytes).ok()?;
        let assets = manifest.get("assets")?.as_array()?;
        let world = assets
            .iter()
            .find(|a| a.get("kind").and_then(Value::as_str) == Some("world"))?;
        let meta = world.get("meta")?.as_str()?;
        let dir = Path::new(meta)
            .parent()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_default();
        let meta_bytes = read_asset_bytes(asset_server, meta).ok()?;
        let meta_json: Value = serde_json::from_slice(&meta_bytes).ok()?;
        Some((dir, meta_json))
    }

    fn horizon_clip_bounds_from_world(meta: &Value) -> Option<AshfoxHorizonClipBounds> {
        if let Some(pb) = meta.get("playableBounds")
            && let (Some(min), Some(max)) = (
                pb.get("min").and_then(Value::as_array),
                pb.get("max").and_then(Value::as_array),
            )
            && let (Some(min_x), Some(min_z), Some(max_x), Some(max_z)) = (
                min.first().and_then(Value::as_f64),
                min.get(2).and_then(Value::as_f64),
                max.first().and_then(Value::as_f64),
                max.get(2).and_then(Value::as_f64),
            )
            && min_x.is_finite()
            && min_z.is_finite()
            && max_x.is_finite()
            && max_z.is_finite()
            && max_x > min_x
            && max_z > min_z
        {
            return Some(AshfoxHorizonClipBounds {
                min_x: min_x as f32,
                max_x: max_x as f32,
                min_z: min_z as f32,
                max_z: max_z as f32,
            });
        }
        let size = meta.get("size").and_then(Value::as_f64)?;
        (size.is_finite() && size > 0.0)
            .then(|| AshfoxHorizonClipBounds::from_world_size(size as f32))
    }

    fn find_terrain_arrays_world_dir(asset_server: &AssetServer) -> Option<String> {
        let has_in_dir = |dir: &str| {
            let desc_rel = join_world_rel(dir, WORLD_TERRAIN_ARRAYS_FILE);
            if read_asset_bytes(asset_server, &desc_rel).is_ok() {
                return true;
            }
            let dlv_rel = join_world_rel(dir, WORLD_DELIVERY_FILE);
            read_asset_bytes(asset_server, &dlv_rel)
                .ok()
                .is_some_and(|b| delivery_references_terrain_arrays(&b))
        };
        if has_in_dir("") {
            return Some(String::new());
        }
        let (dir, _) = find_world_meta_json(asset_server)?;
        has_in_dir(&dir).then_some(dir)
    }

    fn auto_bind_world_horizon_system(
        mut commands: Commands,
        asset_server: Option<Res<AssetServer>>,
        registry: Option<Res<AshfoxLookRegistry>>,
        children: Query<&Children>,
        mut probe: ResMut<HorizonProbe>,
        mut load_state: ResMut<HorizonLoadState>,
    ) {
        if let Some(ent) = probe.entity {
            if matches!(*load_state, HorizonLoadState::Pending)
                && children.get(ent).is_ok_and(|c| !c.is_empty())
                && let Some(path) = probe.path.clone()
            {
                *load_state = HorizonLoadState::Ready { path };
            }
            return;
        }
        if probe.spawned {
            return;
        }
        let (Some(asset_server), Some(registry)) = (asset_server, registry) else {
            return;
        };
        let Some(plan) = registry.values().next() else {
            return;
        };
        let key = &plan.source_key;
        probe.spawned = true;
        let Some((world_dir, meta)) = find_world_meta_json(&asset_server) else {
            *load_state = HorizonLoadState::Absent;
            return;
        };
        let Some(horizon_file) = meta.get("horizonFile").and_then(Value::as_str) else {
            *load_state = HorizonLoadState::Absent;
            return;
        };
        if horizon_file.is_empty() {
            *load_state = HorizonLoadState::Absent;
            return;
        }
        if let Some(bounds) = horizon_clip_bounds_from_world(&meta) {
            commands.insert_resource(bounds);
        }
        let rel = join_world_rel(&world_dir, horizon_file);
        let handle: Handle<WorldAsset> =
            asset_server.load(GltfAssetLabel::Scene(0).from_asset(rel.clone()));
        let ent = commands
            .spawn((
                WorldAssetRoot(handle),
                AshfoxLookSceneRoot { key: key.clone() },
                DespawnOnExit(AshfoxWorldPhase::Active),
            ))
            .id();
        info!("[ashfox-bevy] spawned world horizon '{rel}'");
        probe.entity = Some(ent);
        probe.path = Some(rel);
    }

    /// Decoded terrain array descriptor and `[base, mr, normal]` image handles with format tags.
    pub type LoadedTerrainArraySlots =
        (TerrainArraysDescriptor, [(Handle<Image>, &'static str); 3]);

    /// Loads, verifies (including hosted multipart `.part-NNN.bin`), and decodes all three terrain
    /// array slots through [`WorldDeliveryReader`] and [`TerrainArrayManager`].
    pub fn load_terrain_array_slots_via_delivery(
        mut read_rel: impl FnMut(&str) -> Result<Vec<u8>, String>,
        supported: CompressedImageFormats,
        images: &mut Assets<Image>,
    ) -> Result<LoadedTerrainArraySlots, String> {
        let mut read_world =
            |rel: &str| read_rel(rel).map_err(|e| WorldDeliveryError::Io(std::io::Error::other(e)));
        let limits = WorldDeliveryLimits::default();
        let dlv_bytes = read_world(WORLD_DELIVERY_FILE)
            .map_err(|e| format!("Failed reading {WORLD_DELIVERY_FILE}: {e}"))?;
        let manifest = parse_world_delivery(&dlv_bytes, None, None, None, &limits)
            .map_err(|e| format!("Invalid {WORLD_DELIVERY_FILE}: {e}"))?;
        let mut delivery = WorldDeliveryReader::new(manifest, limits);
        let mut manager = TerrainArrayManager::open(
            &mut delivery,
            &mut read_world,
            TerrainArrayBudget::default(),
            None,
            None,
        )
        .map_err(|e| format!("Invalid {WORLD_TERRAIN_ARRAYS_FILE}: {e}"))?;
        let desc = manager.descriptor().clone();
        let slot_ids = [
            TerrainArraySlotId::Base,
            TerrainArraySlotId::Mr,
            TerrainArraySlotId::Normal,
        ];
        let mut decoded = Vec::with_capacity(3);
        for slot_id in slot_ids {
            let slot =
                desc.slots.iter().find(|s| s.id == slot_id).ok_or_else(|| {
                    format!("terrain-arrays.json missing slot {}", slot_id.as_str())
                })?;
            manager
                .acquire_slot(&mut delivery, slot_id, &mut read_world, None)
                .map_err(|e| format!("Failed loading terrain slot {}: {e}", slot.path))?;
            let result = manager
                .leased_slot(slot_id)
                .ok_or_else(|| format!("Missing leased bytes for {}", slot.path))
                .and_then(|(_, bytes)| decode_terrain_ktx2_image(bytes, supported, slot.srgb));
            manager.release_slot(slot_id);
            let (img, fmt) =
                result.map_err(|e| format!("Failed decoding terrain slot {}: {e}", slot.path))?;
            decoded.push((images.add(img), fmt));
        }
        let slots: [(Handle<Image>, &'static str); 3] = decoded
            .try_into()
            .map_err(|_| "Unexpected terrain slot count".to_owned())?;
        Ok((desc, slots))
    }

    #[allow(clippy::too_many_arguments)]
    fn auto_bind_terrain_arrays_system(
        mut commands: Commands,
        asset_server: Option<Res<AssetServer>>,
        render_device: Option<Res<RenderDevice>>,
        images: Option<ResMut<Assets<Image>>>,
        std_mats: Option<ResMut<Assets<StandardMaterial>>>,
        array_mats: Option<ResMut<Assets<AshfoxTerrainArrayMaterial>>>,
        shaders: Option<ResMut<Assets<Shader>>>,
        mut probe: ResMut<TerrainArrayProbe>,
        mut load_state: ResMut<TerrainArrayLoadState>,
        registry: Option<Res<AshfoxLookRegistry>>,
        terrain_meshes: Query<(
            Entity,
            &GltfMaterialName,
            Option<&GltfMaterialExtras>,
            &MeshMaterial3d<StandardMaterial>,
        )>,
    ) {
        let (
            Some(asset_server),
            Some(mut images),
            Some(mut std_mats),
            Some(mut array_mats),
            Some(mut shaders),
        ) = (asset_server, images, std_mats, array_mats, shaders)
        else {
            return;
        };
        if !probe.initialized {
            let Some(render_device) = render_device else {
                return;
            };
            probe.initialized = true;
            if !shaders.contains(&TERRAIN_ARRAY_SHADER_HANDLE)
                && let Err(err) =
                    shaders.insert(&TERRAIN_ARRAY_SHADER_HANDLE, build_terrain_array_shader())
            {
                let msg = format!("Failed registering terrain array WESL shader: {err}");
                error!("[ashfox-bevy] {msg}");
                *load_state = TerrainArrayLoadState::Failed(msg);
                return;
            }
            if !shaders.contains(&TERRAIN_ARRAY_PREPASS_SHADER_HANDLE)
                && let Err(err) = shaders.insert(
                    &TERRAIN_ARRAY_PREPASS_SHADER_HANDLE,
                    build_terrain_array_prepass_shader(),
                )
            {
                let msg = format!("Failed registering terrain array prepass WESL shader: {err}");
                error!("[ashfox-bevy] {msg}");
                *load_state = TerrainArrayLoadState::Failed(msg);
                return;
            }
            let Some(world_dir) = find_terrain_arrays_world_dir(&asset_server) else {
                *load_state = TerrainArrayLoadState::Absent;
                return;
            };
            let supported = CompressedImageFormats::from_features(render_device.features());
            let loaded = load_terrain_array_slots_via_delivery(
                |rel| read_asset_bytes(&asset_server, &join_world_rel(&world_dir, rel)),
                supported,
                &mut images,
            );
            let (desc, [(base, fmt_b), (mr, fmt_m), (normal, fmt_n)]) = match loaded {
                Ok(ok) => ok,
                Err(msg) => {
                    error!("[ashfox-bevy] terrain arrays load failed: {msg}");
                    *load_state = TerrainArrayLoadState::Failed(msg);
                    return;
                }
            };
            let default_std = StandardMaterial {
                base_color: Color::WHITE,
                metallic: 1.0,
                perceptual_roughness: 1.0,
                // Enable `STANDARD_MATERIAL_CLEARCOAT` shader def; fragment zeroes it on dry/low-affinity layers.
                clearcoat: 1.0,
                clearcoat_perceptual_roughness: 0.16,
                ..Default::default()
            };
            let array_mat = array_mats.add(ExtendedMaterial {
                base: default_std.clone(),
                extension: AshfoxTerrainArrayExtension {
                    params: TerrainArrayParams::from_layer_map(&desc.layer_map, desc.layer_count),
                    base: base.clone(),
                    mr: mr.clone(),
                    normal: normal.clone(),
                    wet: AshfoxWetParams::default(),
                },
            });
            let fallback_std = std_mats.add(default_std);
            info!(
                "[ashfox-bevy] terrain arrays loaded: format={fmt_b}/{fmt_m}/{fmt_n} layers={} mips={} tile_px={}",
                desc.layer_count, desc.mip_levels, desc.tile_px
            );
            commands.insert_resource(TerrainArrayHandles {
                base: base.clone(),
                mr: mr.clone(),
                normal: normal.clone(),
                material: fallback_std,
                array_material: Some(array_mat.clone()),
                format_name: fmt_b.to_owned(),
                layer_count: desc.layer_count,
                mip_level_count: desc.mip_levels,
            });
            *load_state = TerrainArrayLoadState::Ready {
                format_name: fmt_b.to_owned(),
                layer_count: desc.layer_count,
                mip_level_count: desc.mip_levels,
            };
            probe.array_material = Some(array_mat.clone());
            probe.base = Some(base);
            probe.mr = Some(mr);
            probe.normal = Some(normal);
            probe.layer_map = desc.layer_map;
            probe.layer_count = desc.layer_count;
            probe.source_cols = desc.source_cols;
            probe.source_rows = desc.source_rows;
            probe.format_name = Some(fmt_b.to_owned());
            probe
                .cached_mats
                .insert((MODE_TERRAIN, 0.0f32.to_bits(), false, 0, 0), array_mat);
        }

        let (Some(base), Some(mr), Some(normal)) =
            (probe.base.clone(), probe.mr.clone(), probe.normal.clone())
        else {
            return;
        };
        for (entity, mat_name, extras, std_handle) in &terrain_meshes {
            let Some(mode) = material_mode_for_name(&mat_name.0) else {
                continue;
            };
            if mode == MODE_TERRAIN
                && probe.layer_meta.is_none()
                && let Some(meta) = pack_layer_meta(extras)
            {
                probe.layer_meta = Some(meta);
                for h in probe.cached_mats.values() {
                    if let Some(mut m) = array_mats.get_mut(h)
                        && m.extension.params.mode == MODE_TERRAIN
                    {
                        m.extension.params.layer_meta = meta;
                    }
                }
            }
            let stage_gains = (mode == MODE_SCATTER_EMISSIVE)
                .then(|| parse_lamp_glow_gains(extras))
                .flatten();
            let emission_level = registry
                .as_ref()
                .and_then(|r| r.values().next())
                .map_or(0.0, |p| p.emissive.emission_level);
            let emissive_gain =
                stage_gains.map_or(0.0, |g| lamp_glow_for_plan(g, emission_level));
            let mut base_mat =
                std_mats
                    .get(&std_handle.0)
                    .cloned()
                    .unwrap_or_else(|| StandardMaterial {
                        base_color: Color::WHITE,
                        metallic: 1.0,
                        perceptual_roughness: 1.0,
                        ..Default::default()
                    });
            base_mat.base_color_texture = None;
            base_mat.metallic_roughness_texture = None;
            base_mat.normal_map_texture = None;
            base_mat.occlusion_texture = None;
            base_mat.emissive_texture = None;
            if mode == MODE_TERRAIN {
                base_mat.base_color = Color::WHITE;
                base_mat.metallic = 1.0;
                base_mat.perceptual_roughness = 1.0;
                base_mat.clearcoat = 1.0;
                base_mat.clearcoat_perceptual_roughness = 0.16;
            } else if mode == MODE_SCATTER_EMISSIVE {
                // Restore authored unit emissive factor in case `on_world_instance_ready` zeroed it at noon.
                base_mat.emissive = bevy::color::LinearRgba::WHITE;
            }
            let (ak, ab) = alpha_mode_key(base_mat.alpha_mode);
            let cache_key = (mode, emissive_gain.to_bits(), base_mat.double_sided, ak, ab);
            let mat = if let Some(cached) = probe.cached_mats.get(&cache_key) {
                cached.clone()
            } else {
                let mut params = TerrainArrayParams::with_mode(
                    &probe.layer_map,
                    probe.layer_count,
                    mode,
                    probe.source_cols,
                    probe.source_rows,
                    emissive_gain,
                );
                if mode == MODE_TERRAIN
                    && let Some(meta) = probe.layer_meta
                {
                    params.layer_meta = meta;
                }
                let created = array_mats.add(ExtendedMaterial {
                    base: base_mat,
                    extension: AshfoxTerrainArrayExtension {
                        params,
                        base: base.clone(),
                        mr: mr.clone(),
                        normal: normal.clone(),
                        wet: AshfoxWetParams::default(),
                    },
                });
                probe.cached_mats.insert(cache_key, created.clone());
                if let Some(gains) = stage_gains {
                    probe.emissive_gains.insert(created.clone(), gains);
                }
                created
            };
            commands
                .entity(entity)
                .remove::<MeshMaterial3d<StandardMaterial>>()
                .insert(MeshMaterial3d(mat));
            probe.bound_meshes += 1;
        }
    }

    fn sync_terrain_array_wetness_system(
        probe: Res<TerrainArrayProbe>,
        wetness: Option<Res<AshfoxWetnessState>>,
        registry: Option<Res<AshfoxLookRegistry>>,
        time: Option<Res<Time>>,
        mut array_mats: Option<ResMut<Assets<AshfoxTerrainArrayMaterial>>>,
    ) {
        let Some(ref mut mats) = array_mats else {
            return;
        };
        if probe.cached_mats.is_empty() {
            return;
        }
        let t = time.map_or(0.0, |t| t.elapsed_secs());
        let wet = wetness.map_or_else(AshfoxWetnessState::default, |w| *w);
        let plan = registry.as_ref().and_then(|r| r.values().next());
        for handle in probe.cached_mats.values() {
            if let Some(mut mat) = mats.get_mut(handle) {
                if let Some(p) = plan {
                    mat.extension.wet.apply_state(p, wet, t);
                    if let Some(&gains) = probe.emissive_gains.get(handle) {
                        mat.extension.params.emissive_gain =
                            lamp_glow_for_plan(gains, p.emissive.emission_level);
                    }
                } else {
                    mat.extension.wet.surface_wetness = wet.surface_wetness.clamp(0.0, 1.0);
                    mat.extension.wet.rain_intensity = wet.rain_intensity.clamp(0.0, 1.0);
                    mat.extension.wet.puddle_coverage = wet.puddle_coverage.clamp(0.0, 1.0);
                    mat.extension.wet.ripple_time = t * wet.ripple_rate.max(0.0);
                    mat.extension.wet.storm = mat.extension.wet.rain_intensity;
                }
            }
        }
    }

    /// Registers the terrain array resource and auto-binder during plugin `build`.
    ///
    /// `MaterialPlugin` is wired in [`finish_terrain_array_render`] so it works even when
    /// `AshfoxPlugins` is added before `RenderPlugin` and `PbrPlugin`.
    pub fn register_terrain_array_render(app: &mut App) {
        app.init_resource::<TerrainArrayProbe>()
            .init_resource::<TerrainArrayLoadState>()
            .init_resource::<HorizonProbe>()
            .init_resource::<HorizonLoadState>()
            .add_systems(
                Update,
                (
                    auto_bind_terrain_arrays_system,
                    auto_bind_world_horizon_system,
                    sync_terrain_array_wetness_system,
                ),
            );
    }

    /// Registers `MaterialPlugin` and the embedded WESL shader once `RenderApp` exists.
    pub fn finish_terrain_array_render(app: &mut App) {
        if let Some(mut shaders) = app.world_mut().get_resource_mut::<Assets<Shader>>() {
            if !shaders.contains(&TERRAIN_ARRAY_SHADER_HANDLE)
                && let Err(err) =
                    shaders.insert(&TERRAIN_ARRAY_SHADER_HANDLE, build_terrain_array_shader())
            {
                error!("[ashfox-bevy] Failed registering terrain array WESL shader: {err}");
            }
            if !shaders.contains(&TERRAIN_ARRAY_PREPASS_SHADER_HANDLE)
                && let Err(err) = shaders.insert(
                    &TERRAIN_ARRAY_PREPASS_SHADER_HANDLE,
                    build_terrain_array_prepass_shader(),
                )
            {
                error!("[ashfox-bevy] Failed registering terrain array prepass WESL shader: {err}");
            }
        }
        if app.get_sub_app(bevy::render::RenderApp).is_some()
            && !app.is_plugin_added::<MaterialPlugin<AshfoxTerrainArrayMaterial>>()
        {
            bevy::app::Plugin::build(
                &MaterialPlugin::<AshfoxTerrainArrayMaterial>::default(),
                app,
            );
            bevy::app::Plugin::finish(
                &bevy::render::erased_render_asset::ErasedRenderAssetPlugin::<
                    MeshMaterial3d<AshfoxTerrainArrayMaterial>,
                >::default(),
                app,
            );
        }
    }
}
