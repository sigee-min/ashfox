//! Optional visual bindings for Bevy 0.20.1 (`render` feature).
//!
//! Owns all `Visibility`, camera, light, atmosphere, tonemapping, glTF, and PBR
//! (`StandardMaterial`) dependencies. Never mutates shared host materials, cameras,
//! or lights outside an explicitly marked Ashfox instance.

use std::cell::LazyCell;

use crate::atmosphere::{SkyTable, build_sky_cubemap_images};
use crate::glass_material::{
    AshfoxGlassExtension, AshfoxGlassMaterial, AshfoxGlassParams, GLASS_EXT_SHADER_HANDLE,
    build_glass_extension_shader,
};
use crate::layers::{
    AshfoxLayerArrays, LayeredLook, layered_look, layered_material, samples_arrays,
};
use crate::materials::{
    GLASS_IOR, GLASS_PANE_ALPHA, GLASS_ROUGHNESS, bevy_reflectance_from_ior,
    calibrate_named_material,
};
use crate::post::{AshfoxAerialAgxSettings, install_post_plugin};
use crate::water_material::{
    AshfoxWaterExtension, AshfoxWaterMaterial, AshfoxWaterParams, WATER_EXT_SHADER_HANDLE,
    build_water_extension_shader,
};
use crate::wet_material::{
    AshfoxWetExtension, AshfoxWetMaterial, AshfoxWetParams, AshfoxWetnessState,
    WET_EXT_SHADER_HANDLE, build_wet_extension_shader,
};
use crate::{
    AERIAL_CLEAR_AIR_M, AshfoxLookPlan, AshfoxLookRegistry, EnvironmentEnergySource,
    LookDiagnostic, TonemappingPlan,
};
use ashfox_bevy_foundation::{AshfoxSet, AssetKey};
use bevy::app::{App, Plugin, Update};
use bevy::asset::{AssetApp, AssetId, Assets, Handle};
use bevy::camera::{Camera, ClearColorConfig, Exposure, visibility::Visibility};
use bevy::color::{Color, LinearRgba};
use bevy::core_pipeline::prepass::DepthPrepass;
use bevy::core_pipeline::tonemapping::Tonemapping;
use bevy::ecs::{
    component::Component,
    entity::Entity,
    hierarchy::Children,
    lifecycle::Remove,
    name::Name,
    observer::On,
    query::{Has, With},
    resource::Resource,
    schedule::IntoScheduleConfigs,
    system::{Commands, EntityCommands, Query, Res, ResMut},
};
use bevy::gltf::{Gltf, GltfExtras, GltfMaterial, GltfMaterialExtras, GltfMaterialName};
use bevy::image::Image;
use bevy::light::{
    Atmosphere, AtmosphereEnvironmentMapLight, DirectionalLight, EnvironmentMapLight,
    GlobalAmbientLight, NotShadowCaster, PointLight,
};
use bevy::material::AlphaMode;
use bevy::math::{Mat4, Quat, Vec3, Vec4};
use bevy::mesh::{Indices, Mesh, Mesh3d, VertexAttributeValues};
use bevy::pbr::gltf::standard_material_from_gltf_material;
use bevy::pbr::{
    DistanceFog, Material, MaterialPlugin, MeshMaterial3d, ScreenSpaceTransmission,
    ScreenSpaceTransmissionQuality, StandardMaterial,
};
use bevy::platform::collections::{HashMap, HashSet};
use bevy::post_process::bloom::{Bloom, BloomCompositeMode, BloomPrefilter};
use bevy::render::RenderApp;
use bevy::render::erased_render_asset::ErasedRenderAssetPlugin;
use bevy::render::render_resource::Face;
use bevy::time::Time;
use bevy::transform::components::Transform;
use bevy::world_serialization::{WorldAssetRoot, WorldInstanceReady};

/// Marks a local point light managed by [`AshfoxLookPlugin`].
#[derive(Component, Debug, Clone)]
pub struct AshfoxLookPointLight {
    /// Typed world asset identity owning this light.
    pub key: AssetKey,
}

/// Marks a camera owned by an Ashfox world instance.
#[derive(Component, Debug, Clone)]
pub struct AshfoxLookCamera {
    /// Typed world asset identity matching [`AshfoxLookRegistry`].
    pub key: AssetKey,
}

/// Optional caller-owned cubemaps for [`EnvironmentEnergySource::EnvironmentMap`].
#[derive(Component, Debug, Clone, Default)]
pub struct AshfoxLookEnvironmentMaps {
    /// Diffuse irradiance cubemap handle.
    pub diffuse: Option<Handle<Image>>,
    /// Specular prefiltered cubemap handle.
    pub specular: Option<Handle<Image>>,
}

/// Marks a directional sun/moon light owned by an Ashfox world instance.
#[derive(Component, Debug, Clone)]
pub struct AshfoxLookSun {
    /// Typed world asset identity matching [`AshfoxLookRegistry`].
    pub key: AssetKey,
}

/// Marks a `WorldAssetRoot` hierarchy managed by an Ashfox look instance.
#[derive(Component, Debug, Clone)]
#[require(Visibility)]
pub struct AshfoxLookSceneRoot {
    /// Typed world asset identity matching [`AshfoxLookRegistry`].
    pub key: AssetKey,
}

/// References a native [`GltfMaterial`] to convert and bind on `WorldInstanceReady`.
#[derive(Component, Debug, Clone)]
pub struct AshfoxGltfMaterialSource(pub Handle<GltfMaterial>);

/// Marker applied to mesh entities whose [`MeshMaterial3d<StandardMaterial>`] is Ashfox-owned.
#[derive(Component, Debug, Clone, Copy)]
pub struct AshfoxBoundMaterial;

/// Marker applied to water mesh entities bound to [`AshfoxWaterMaterial`].
#[derive(Component, Debug, Clone)]
pub struct AshfoxBoundWaterMaterial {
    /// Typed world asset identity matching [`AshfoxLookRegistry`].
    pub key: AssetKey,
}

/// Marker applied to window glass mesh entities bound to [`AshfoxGlassMaterial`].
#[derive(Component, Debug, Clone)]
pub struct AshfoxBoundGlassMaterial {
    /// Typed world asset identity matching [`AshfoxLookRegistry`].
    pub key: AssetKey,
}

/// Marker applied to solid opaque mesh entities bound to [`AshfoxWetMaterial`].
#[derive(Component, Debug, Clone)]
pub struct AshfoxBoundWetMaterial {
    /// Typed world asset identity matching [`AshfoxLookRegistry`].
    pub key: AssetKey,
}

/// Surface material class routed to one dedicated `MaterialExtension`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AshfoxSurfaceClass {
    /// Liquid water and cascades (`water.wgsl`).
    Water,
    /// Single dielectric glass pane (`glass.wgsl`).
    Glass,
    /// Solid wettable opaque material (`wet.wgsl`).
    WetSolid,
    /// Standard PBR fallback (cutout foliage, unnamed host materials, transparent non-glass).
    Standard,
}

/// Optional playable-region XZ cutout applied to `world_horizon` and horizon water meshes
/// (matching Three.js `bindHorizonTiles` so coarse horizon proxy boxes never overlap loaded chunks).
#[derive(Resource, Clone, Copy, Debug, PartialEq)]
pub struct AshfoxHorizonClipBounds {
    /// Minimum playable world X (m).
    pub min_x: f32,
    /// Maximum playable world X (m).
    pub max_x: f32,
    /// Minimum playable world Z (m).
    pub min_z: f32,
    /// Maximum playable world Z (m).
    pub max_z: f32,
}

impl AshfoxHorizonClipBounds {
    /// Builds symmetric playable bounds from world edge size in meters (`[-size/2, +size/2]`).
    pub fn from_world_size(size_m: f32) -> Self {
        let h = size_m.max(0.0) * 0.5;
        Self {
            min_x: -h,
            max_x: h,
            min_z: -h,
            max_z: h,
        }
    }

    fn contains_xz(&self, x: f32, z: f32) -> bool {
        x > self.min_x && x < self.max_x && z > self.min_z && z < self.max_z
    }
}

fn clip_horizon_mesh_in_place(
    mesh: &mut Mesh,
    world_xf: Mat4,
    bounds: AshfoxHorizonClipBounds,
) -> usize {
    let Some(VertexAttributeValues::Float32x3(positions)) =
        mesh.attribute(Mesh::ATTRIBUTE_POSITION)
    else {
        return 0;
    };
    let world_xz = |idx: usize| -> Option<(f32, f32)> {
        let p = positions.get(idx)?;
        let wp = world_xf.transform_point3(Vec3::from_array(*p));
        Some((wp.x, wp.z))
    };
    let mut removed = 0usize;
    let new_indices = match mesh.indices() {
        Some(Indices::U32(idx)) => {
            let mut kept = Vec::with_capacity(idx.len());
            for tri in idx.as_chunks::<3>().0 {
                let (Some((x0, z0)), Some((x1, z1)), Some((x2, z2))) = (
                    world_xz(tri[0] as usize),
                    world_xz(tri[1] as usize),
                    world_xz(tri[2] as usize),
                ) else {
                    continue;
                };
                if bounds.contains_xz((x0 + x1 + x2) / 3.0, (z0 + z1 + z2) / 3.0) {
                    removed += 1;
                } else {
                    kept.extend_from_slice(tri);
                }
            }
            Some(Indices::U32(kept))
        }
        Some(Indices::U16(idx)) => {
            let mut kept = Vec::with_capacity(idx.len());
            for tri in idx.as_chunks::<3>().0 {
                let (Some((x0, z0)), Some((x1, z1)), Some((x2, z2))) = (
                    world_xz(tri[0] as usize),
                    world_xz(tri[1] as usize),
                    world_xz(tri[2] as usize),
                ) else {
                    continue;
                };
                if bounds.contains_xz((x0 + x1 + x2) / 3.0, (z0 + z1 + z2) / 3.0) {
                    removed += 1;
                } else {
                    kept.extend_from_slice(tri);
                }
            }
            Some(Indices::U16(kept))
        }
        None => None,
    };
    if removed > 0
        && let Some(idx) = new_indices
    {
        mesh.insert_indices(idx);
    }
    removed
}

/// Classifies a glTF material name and alpha mode into its canonical Bevy material extension class.
pub fn classify_surface_class(name: &str, alpha_mode: AlphaMode) -> AshfoxSurfaceClass {
    if name == "world_water" || name == "world_water_cascade" {
        return AshfoxSurfaceClass::Water;
    }
    if name.starts_with("world_window_glass") || name.starts_with("world_window_distant") {
        return AshfoxSurfaceClass::Glass;
    }
    if !name.is_empty()
        && alpha_mode == AlphaMode::Opaque
        && name != "world_voxel_terrain_pbr"
        && name != "world_leaf_block"
        && name != "world_horizon"
        && !name.starts_with("world_scatter")
    {
        return AshfoxSurfaceClass::WetSolid;
    }
    AshfoxSurfaceClass::Standard
}

#[derive(Component, Debug, Clone, Copy)]
struct LastAppliedRevision(u64);

#[derive(Component, Debug, Clone, PartialEq, Eq)]
struct LastCameraBinding {
    key: AssetKey,
    revision: u64,
    env_maps: (Option<AssetId<Image>>, Option<AssetId<Image>>),
}

#[derive(Resource, Default)]
struct LookRenderConfig {
    manage_global_ambient: bool,
}

/// Handles to the canonical Ashfox water, glass, and wet-surface shader assets.
#[derive(Resource, Debug, Clone)]
pub struct AshfoxLookShaders {
    /// Handle to `water.wgsl` extension shader.
    pub water: Handle<bevy::shader::Shader>,
    /// Handle to `glass.wgsl` extension shader.
    pub glass: Handle<bevy::shader::Shader>,
    /// Handle to `wet.wgsl` extension shader.
    pub wet: Handle<bevy::shader::Shader>,
}

/// Diagnostics emitted during runtime binding (such as missing environment maps).
#[derive(Resource, Debug, Default, Clone)]
pub struct AshfoxLookDiagnostics {
    /// Collected diagnostics.
    pub entries: Vec<LookDiagnostic>,
}

impl AshfoxLookDiagnostics {
    fn push_once(&mut self, entry: LookDiagnostic) {
        if !self.entries.contains(&entry) {
            self.entries.push(entry);
        }
    }
}

const NO_SHADOW_ROLES: &[&str] = &[
    "water",
    "flora_ground",
    "horizon",
    "sky",
    "vfx",
    "canopy_mist",
];
const NO_SHADOW_MATERIALS: &[&str] = &[
    "world_water",
    "world_water_cascade",
    "world_flora_mask",
    "world_sky",
    "world_canopy",
    "world_horizon",
];

fn parse_node_extras_flags(
    extras: Option<&GltfExtras>,
) -> (Option<u64>, Option<bool>, Option<String>) {
    let Some(raw) = extras.map(|e| e.value.as_str()) else {
        return (None, None, None);
    };
    let Ok(v) = serde_json::from_str::<serde_json::Value>(raw) else {
        return (None, None, None);
    };
    let tier = v.get("ashfoxTier").and_then(serde_json::Value::as_u64);
    let cast = v
        .get("ashfoxCastShadow")
        .and_then(serde_json::Value::as_bool);
    let role = v
        .get("ashfoxRole")
        .and_then(serde_json::Value::as_str)
        .map(ToOwned::to_owned);
    (tier, cast, role)
}

fn name_is_coarse_lod(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    for tag in ["_lod1", "_lod2"] {
        if lower.ends_with(tag)
            || lower.contains(&format!("{tag}_"))
            || lower.contains(&format!("{tag}."))
        {
            return true;
        }
    }
    false
}

/// Measurable counters proving handle reuse, change-only updates, and cleanup.
#[derive(Resource, Debug, Default, Clone, PartialEq, Eq)]
pub struct AshfoxLookRenderStats {
    /// New instance-owned `StandardMaterial` assets created.
    pub materials_created: usize,
    /// Existing cached `StandardMaterial` handles reused without cloning.
    pub materials_reused: usize,
    /// Cached `StandardMaterial` assets mutated in place after a plan change.
    pub materials_updated: usize,
    /// Cached `StandardMaterial` handles removed during instance cleanup.
    pub materials_removed: usize,
    /// Camera component sync writes executed.
    pub camera_syncs: usize,
    /// Sun light sync writes executed.
    pub sun_syncs: usize,
    /// `WorldInstanceReady` events processed.
    pub readiness_events: usize,
    /// Entities skipped because their applied plan revision matched.
    pub skipped_unchanged: usize,
}

struct CachedMaterial {
    handle: Handle<StandardMaterial>,
    base_emissive: LinearRgba,
    stage_gains: Option<[f32; 4]>,
    last_gain: f32,
}

#[derive(Hash, PartialEq, Eq, Clone)]
enum MaterialCacheKey {
    Gltf(AssetKey, AssetId<GltfMaterial>),
    Standard(AssetKey, AssetId<StandardMaterial>),
    Layered(AssetKey, LayeredLook),
}

impl MaterialCacheKey {
    fn key(&self) -> &AssetKey {
        match self {
            Self::Gltf(k, _) | Self::Standard(k, _) | Self::Layered(k, _) => k,
        }
    }
}

/// A water material belongs to one body of one world, not to the chunk file that drew it.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct WaterCacheKey {
    world: AssetKey,
    body_index: usize,
    /// `world_water` is double sided; its cascade sheets are not.
    surface: bool,
}

impl WaterCacheKey {
    /// The body is the `water[]` record named by the glTF material extras; a mesh that names none
    /// has no key.
    fn new(world: &AssetKey, extras: Option<&GltfMaterialExtras>, material: &str) -> Option<Self> {
        let v: serde_json::Value = serde_json::from_str(extras?.value.as_str()).ok()?;
        let body = v.get("ashfoxWater")?.get("bodyIndex")?.as_u64()?;
        Some(Self {
            world: world.clone(),
            body_index: body as usize,
            surface: material == "world_water",
        })
    }
}

/// A water mesh as its scene names it.
struct WaterMesh<'a> {
    entity: EntityCommands<'a>,
    world: &'a AssetKey,
    extras: Option<&'a GltfMaterialExtras>,
    material: &'a str,
}

struct CachedGlass {
    handle: Handle<AshfoxGlassMaterial>,
    base_emissive: LinearRgba,
    unlit: bool,
}

/// Instance-scoped cache of owned `StandardMaterial`, `AshfoxWaterMaterial`,
/// `AshfoxGlassMaterial`, `AshfoxWetMaterial`, and sky cubemap handles.
#[derive(Resource, Default)]
pub struct AshfoxMaterialCache {
    materials: HashMap<MaterialCacheKey, CachedMaterial>,
    water_materials: HashMap<WaterCacheKey, Handle<AshfoxWaterMaterial>>,
    glass_materials: HashMap<MaterialCacheKey, CachedGlass>,
    wet_materials: HashMap<MaterialCacheKey, Handle<AshfoxWetMaterial>>,
    owned_std_ids: HashSet<AssetId<StandardMaterial>>,
    sky_cubemaps: HashMap<AssetKey, (Handle<Image>, Handle<Image>, u64)>,
    light_revs: HashMap<AssetKey, (u64, Vec3, Vec<Entity>)>,
}

impl AshfoxMaterialCache {
    /// Returns the number of cached `StandardMaterial` entries.
    pub fn material_count(&self) -> usize {
        self.materials.len()
    }

    /// Returns the number of cached `AshfoxWaterMaterial` entries.
    pub fn water_material_count(&self) -> usize {
        self.water_materials.len()
    }

    /// Returns the number of cached `AshfoxGlassMaterial` entries.
    pub fn glass_material_count(&self) -> usize {
        self.glass_materials.len()
    }

    /// Returns the number of cached `AshfoxWetMaterial` entries.
    pub fn wet_material_count(&self) -> usize {
        self.wet_materials.len()
    }

    fn get_or_insert_material(
        &mut self,
        cache_key: MaterialCacheKey,
        gain: f32,
        std_materials: &mut Assets<StandardMaterial>,
        stats: &mut AshfoxLookRenderStats,
        build: impl FnOnce(&Assets<StandardMaterial>) -> Option<StandardMaterial>,
        name: &str,
    ) -> Option<Handle<StandardMaterial>> {
        if let Some(entry) = self.materials.get_mut(&cache_key) {
            stats.materials_reused += 1;
            apply_gain_if_changed(entry, gain, std_materials, stats);
            return Some(entry.handle.clone());
        }
        let mut std_mat = build(std_materials)?;
        calibrate_named_material(&mut std_mat, name);
        let base_emissive = std_mat.emissive;
        std_mat.emissive = scale_emissive(base_emissive, gain);
        let handle = std_materials.add(std_mat);
        self.owned_std_ids.insert(handle.id());
        self.materials.insert(
            cache_key,
            CachedMaterial {
                handle: handle.clone(),
                base_emissive,
                stage_gains: None,
                last_gain: gain,
            },
        );
        stats.materials_created += 1;
        Some(handle)
    }

    #[allow(clippy::too_many_arguments)]
    fn get_or_insert_gltf_named(
        &mut self,
        key: &AssetKey,
        src_handle: &Handle<GltfMaterial>,
        gltf_materials: &Assets<GltfMaterial>,
        std_materials: &mut Assets<StandardMaterial>,
        gain: f32,
        stats: &mut AshfoxLookRenderStats,
        name: &str,
    ) -> Option<Handle<StandardMaterial>> {
        self.get_or_insert_material(
            MaterialCacheKey::Gltf(key.clone(), src_handle.id()),
            gain,
            std_materials,
            stats,
            |_| {
                gltf_materials
                    .get(src_handle)
                    .map(standard_material_from_gltf_material)
            },
            name,
        )
    }

    /// Gives a water mesh the material of its authored body. Without that record the mesh keeps no
    /// material, so nothing draws it, and the diagnostics say so.
    fn bind_water(
        &mut self,
        mut mesh: WaterMesh,
        water_materials: &mut Assets<AshfoxWaterMaterial>,
        plan: &AshfoxLookPlan,
        stats: &mut AshfoxLookRenderStats,
        diagnostics: &mut AshfoxLookDiagnostics,
        build: impl FnOnce() -> Option<StandardMaterial>,
    ) {
        let world = mesh.world;
        let found = WaterCacheKey::new(world, mesh.extras, mesh.material)
            .and_then(|key| Some((plan.water.get(key.body_index)?, key)));
        let Some((body, cache_key)) = found else {
            mesh.entity.remove::<MeshMaterial3d<StandardMaterial>>();
            diagnostics.push_once(LookDiagnostic::MissingWaterInput {
                key: world.clone(),
                missing_depth: false,
                missing_transmission: false,
                missing_body: true,
            });
            return;
        };
        let handle = if let Some(handle) = self.water_materials.get(&cache_key) {
            stats.materials_reused += 1;
            handle.clone()
        } else {
            let Some(mut base) = build() else {
                return;
            };
            base.normal_map_texture = None;
            base.double_sided = cache_key.surface;
            base.cull_mode = if cache_key.surface {
                None
            } else {
                Some(Face::Back)
            };
            let mut params = AshfoxWaterParams::default();
            params.apply_plan(plan, 0.0, 0.0);
            params.apply_body(body);
            let handle = water_materials.add(AshfoxWaterExtension::material(base, params));
            self.water_materials.insert(cache_key, handle.clone());
            stats.materials_created += 1;
            handle
        };
        mesh.entity
            .remove::<MeshMaterial3d<StandardMaterial>>()
            .insert((
                MeshMaterial3d(handle),
                AshfoxBoundWaterMaterial { key: world.clone() },
                NotShadowCaster,
            ));
    }

    #[allow(clippy::too_many_arguments)]
    fn get_or_insert_glass(
        &mut self,
        cache_key: MaterialCacheKey,
        glass_materials: &mut Assets<AshfoxGlassMaterial>,
        plan: &AshfoxLookPlan,
        name: &str,
        rain: f32,
        stats: &mut AshfoxLookRenderStats,
        build: impl FnOnce() -> Option<StandardMaterial>,
    ) -> Option<Handle<AshfoxGlassMaterial>> {
        if let Some(entry) = self.glass_materials.get(&cache_key) {
            stats.materials_reused += 1;
            return Some(entry.handle.clone());
        }
        let mut base = build()?;
        let unlit = name.ends_with("_unlit");
        let base_emissive = if unlit {
            LinearRgba::BLACK
        } else {
            base.emissive
        };
        let lin = base.base_color.to_linear();
        base.base_color = Color::LinearRgba(LinearRgba::new(
            lin.red,
            lin.green,
            lin.blue,
            GLASS_PANE_ALPHA as f32,
        ));
        base.metallic = 0.0;
        base.perceptual_roughness = GLASS_ROUGHNESS as f32;
        base.ior = GLASS_IOR as f32;
        base.reflectance = bevy_reflectance_from_ior(GLASS_IOR).unwrap_or(0.5);
        base.alpha_mode = AlphaMode::Premultiplied;
        base.emissive = scale_emissive(base_emissive, plan.emissive.stage_gain);
        let mut params = AshfoxGlassParams {
            tint_linear: Vec3::new(lin.red.max(0.01), lin.green.max(0.01), lin.blue.max(0.01)),
            emissive_linear: Vec3::new(base.emissive.red, base.emissive.green, base.emissive.blue),
            roughness: GLASS_ROUGHNESS as f32,
            ..Default::default()
        };
        params.apply_plan(plan, rain);
        let handle = glass_materials.add(AshfoxGlassMaterial {
            base,
            extension: AshfoxGlassExtension { params },
        });
        self.glass_materials.insert(
            cache_key,
            CachedGlass {
                handle: handle.clone(),
                base_emissive,
                unlit,
            },
        );
        stats.materials_created += 1;
        Some(handle)
    }

    #[allow(clippy::too_many_arguments)]
    fn get_or_insert_wet(
        &mut self,
        cache_key: MaterialCacheKey,
        wet_materials: &mut Assets<AshfoxWetMaterial>,
        plan: &AshfoxLookPlan,
        wet: AshfoxWetnessState,
        name: &str,
        stats: &mut AshfoxLookRenderStats,
        build: impl FnOnce() -> Option<StandardMaterial>,
    ) -> Option<Handle<AshfoxWetMaterial>> {
        if let Some(handle) = self.wet_materials.get(&cache_key) {
            stats.materials_reused += 1;
            return Some(handle.clone());
        }
        let mut base = build()?;
        calibrate_named_material(&mut base, name);
        let mut params = AshfoxWetParams::default();
        params.apply_state(plan, wet, 0.0);
        let handle = wet_materials.add(AshfoxWetMaterial {
            base,
            extension: AshfoxWetExtension {
                params,
                ..Default::default()
            },
        });
        self.wet_materials.insert(cache_key, handle.clone());
        stats.materials_created += 1;
        Some(handle)
    }

    fn get_or_insert_layered(
        &mut self,
        cache_key: MaterialCacheKey,
        wet_materials: &mut Assets<AshfoxWetMaterial>,
        stats: &mut AshfoxLookRenderStats,
        build: impl FnOnce() -> AshfoxWetMaterial,
    ) -> Handle<AshfoxWetMaterial> {
        if let Some(handle) = self.wet_materials.get(&cache_key) {
            stats.materials_reused += 1;
            return handle.clone();
        }
        let handle = wet_materials.add(build());
        self.wet_materials.insert(cache_key, handle.clone());
        stats.materials_created += 1;
        handle
    }

    fn get_or_clone_standard(
        &mut self,
        key: &AssetKey,
        src_handle: &Handle<StandardMaterial>,
        std_materials: &mut Assets<StandardMaterial>,
        gain: f32,
        stats: &mut AshfoxLookRenderStats,
    ) -> Option<Handle<StandardMaterial>> {
        if self.owned_std_ids.contains(&src_handle.id()) {
            stats.materials_reused += 1;
            if let Some(entry) = self
                .materials
                .values_mut()
                .find(|e| e.handle.id() == src_handle.id())
            {
                apply_gain_if_changed(entry, gain, std_materials, stats);
            }
            return Some(src_handle.clone());
        }
        // Clone instead of mutating shared host material assets.
        self.get_or_insert_material(
            MaterialCacheKey::Standard(key.clone(), src_handle.id()),
            gain,
            std_materials,
            stats,
            |mats| mats.get(src_handle).cloned(),
            "",
        )
    }

    fn release_materials_for_key(&mut self, key: &AssetKey, stats: &mut AshfoxLookRenderStats) {
        let mut removed = 0;
        self.materials.retain(|ck, entry| {
            if ck.key() == key {
                self.owned_std_ids.remove(&entry.handle.id());
                removed += 1;
                false
            } else {
                true
            }
        });
        self.water_materials.retain(|wk, _| {
            if &wk.world == key {
                removed += 1;
                false
            } else {
                true
            }
        });
        self.glass_materials.retain(|gk, _| {
            if gk.key() == key {
                removed += 1;
                false
            } else {
                true
            }
        });
        self.wet_materials.retain(|sk, _| {
            if sk.key() == key {
                removed += 1;
                false
            } else {
                true
            }
        });
        stats.materials_removed += removed;
    }

    fn ensure_sky_cubemaps(
        &mut self,
        key: &AssetKey,
        plan: &AshfoxLookPlan,
        sky: &LazyCell<SkyTable, impl FnOnce() -> SkyTable>,
        images: &mut Assets<Image>,
    ) -> (Handle<Image>, Handle<Image>) {
        if let Some((diff, spec, rev)) = self.sky_cubemaps.get_mut(key) {
            if *rev != plan.revision {
                let (d_img, s_img) = build_sky_cubemap_images(sky, 64, 16);
                let _ = images.insert(diff.id(), d_img);
                let _ = images.insert(spec.id(), s_img);
                *rev = plan.revision;
            }
            return (diff.clone(), spec.clone());
        }
        let (d_img, s_img) = build_sky_cubemap_images(sky, 64, 16);
        let diff = images.add(d_img);
        let spec = images.add(s_img);
        self.sky_cubemaps
            .insert(key.clone(), (diff.clone(), spec.clone(), plan.revision));
        (diff, spec)
    }
}

fn parse_window_glow_extras(extras: Option<&GltfMaterialExtras>) -> Option<LinearRgba> {
    let raw = extras?.value.as_str();
    let v: serde_json::Value = serde_json::from_str(raw).ok()?;
    let arr = v.get("ashfoxWindowGlow")?.as_array()?;
    if arr.len() != 3 {
        return None;
    }
    let r = arr[0].as_f64()? as f32;
    let g = arr[1].as_f64()? as f32;
    let b = arr[2].as_f64()? as f32;
    // Alpha = 0.0 keeps authored emissive radiance independent of `view.exposure` (see pbr_functions.wesl:832).
    Some(LinearRgba::new(r, g, b, 0.0))
}

fn parse_lamp_glow_extras(extras: Option<&GltfMaterialExtras>) -> Option<[f32; 4]> {
    let v: serde_json::Value = serde_json::from_str(extras?.value.as_str()).ok()?;
    let g = v.get("ashfoxLampGlow")?;
    Some([
        g.get("noon")?.as_f64()? as f32,
        g.get("dawn")?.as_f64()? as f32,
        g.get("golden_hour")?.as_f64()? as f32,
        g.get("night")?.as_f64()? as f32,
    ])
}

fn material_gain_for_plan(stage_gains: Option<[f32; 4]>, plan: &AshfoxLookPlan) -> f32 {
    match stage_gains {
        // Match Three.js `worldLights.ts`: `lamp.night * schedule.emissionLevel`.
        Some(gains) => gains[3] * plan.emissive.emission_level,
        None => plan.emissive.stage_gain,
    }
}

fn scale_emissive(base: LinearRgba, gain: f32) -> LinearRgba {
    if gain <= 0.0 || (base.red == 0.0 && base.green == 0.0 && base.blue == 0.0) {
        LinearRgba::BLACK
    } else {
        // Alpha = 0.0 so Bevy's `mix(1.0, view.exposure, emissive.a)` preserves authored HDR emissive luminance.
        LinearRgba::new(base.red * gain, base.green * gain, base.blue * gain, 0.0)
    }
}

fn apply_gain_if_changed(
    entry: &mut CachedMaterial,
    new_gain: f32,
    std_materials: &mut Assets<StandardMaterial>,
    stats: &mut AshfoxLookRenderStats,
) {
    if (entry.last_gain - new_gain).abs() <= f32::EPSILON {
        return;
    }
    if let Some(mut mat) = std_materials.get_mut(&entry.handle) {
        mat.emissive = scale_emissive(entry.base_emissive, new_gain);
        entry.last_gain = new_gain;
        stats.materials_updated += 1;
    }
}

/// Converts every material in a loaded [`Gltf`] into cached, instance-owned [`StandardMaterial`]s.
pub fn resolve_gltf_materials(
    key: &AssetKey,
    gltf: &Gltf,
    gltf_materials: &Assets<GltfMaterial>,
    std_materials: &mut Assets<StandardMaterial>,
    cache: &mut AshfoxMaterialCache,
    plan: &AshfoxLookPlan,
    stats: &mut AshfoxLookRenderStats,
) -> Vec<Handle<StandardMaterial>> {
    gltf.materials
        .iter()
        .filter_map(|h| {
            cache.get_or_insert_gltf_named(
                key,
                h,
                gltf_materials,
                std_materials,
                plan.emissive.stage_gain,
                stats,
                "",
            )
        })
        .collect()
}

pub(crate) fn install_render_plugin(app: &mut App, manage_global_ambient: bool) {
    install_post_plugin(app);
    if !app.world().contains_resource::<Assets<StandardMaterial>>() {
        app.init_asset::<StandardMaterial>();
    }
    if !app
        .world()
        .contains_resource::<Assets<AshfoxWaterMaterial>>()
    {
        app.init_asset::<AshfoxWaterMaterial>();
    }
    if !app
        .world()
        .contains_resource::<Assets<AshfoxGlassMaterial>>()
    {
        app.init_asset::<AshfoxGlassMaterial>();
    }
    if !app.world().contains_resource::<Assets<AshfoxWetMaterial>>() {
        app.init_asset::<AshfoxWetMaterial>();
    }
    if !app.world().contains_resource::<Assets<Image>>() {
        app.init_asset::<Image>();
    }
    if !app.world().contains_resource::<Assets<GltfMaterial>>() {
        app.init_asset::<GltfMaterial>();
    }
    if !app.world().contains_resource::<Assets<Gltf>>() {
        app.init_asset::<Gltf>();
    }
    if !app
        .world()
        .contains_resource::<Assets<bevy::shader::Shader>>()
    {
        app.init_asset::<bevy::shader::Shader>();
    }
    let water = WATER_EXT_SHADER_HANDLE.clone();
    let glass = GLASS_EXT_SHADER_HANDLE.clone();
    let wet = WET_EXT_SHADER_HANDLE.clone();
    app.insert_resource(AshfoxLookShaders { water, glass, wet })
        .insert_resource(LookRenderConfig {
            manage_global_ambient,
        })
        .init_resource::<AshfoxWetnessState>()
        .init_resource::<AshfoxMaterialCache>()
        .init_resource::<AshfoxLookDiagnostics>()
        .init_resource::<AshfoxLookRenderStats>()
        .add_systems(
            Update,
            (
                sync_look_cameras,
                check_water_inputs,
                sync_look_suns,
                sync_look_point_lights,
                sync_material_emissive,
                sync_water_materials,
                sync_glass_materials,
                sync_wet_materials,
                sync_sky_time.after(sync_look_cameras),
            )
                .in_set(AshfoxSet::LookBind),
        )
        .add_observer(on_world_instance_ready)
        .add_observer(on_look_root_removed)
        .add_observer(on_look_camera_removed)
        .add_observer(on_look_sun_removed);
}

fn register_material_plugin<M: Material>(app: &mut App)
where
    M::Data: PartialEq + Eq + std::hash::Hash + Clone,
{
    if !app.is_plugin_added::<MaterialPlugin<M>>() {
        Plugin::build(&MaterialPlugin::<M>::default(), app);
        Plugin::finish(
            &ErasedRenderAssetPlugin::<MeshMaterial3d<M>>::default(),
            app,
        );
    }
}

pub(crate) fn finish_render_plugin(app: &mut App) {
    if let Some(mut shaders) = app
        .world_mut()
        .get_resource_mut::<Assets<bevy::shader::Shader>>()
    {
        for (h, build) in [
            (
                &WATER_EXT_SHADER_HANDLE,
                build_water_extension_shader as fn() -> _,
            ),
            (&GLASS_EXT_SHADER_HANDLE, build_glass_extension_shader),
            (&WET_EXT_SHADER_HANDLE, build_wet_extension_shader),
            (
                &crate::wet_material::WET_PREPASS_SHADER_HANDLE,
                crate::wet_material::build_wet_prepass_shader,
            ),
        ] {
            if !shaders.contains(h) {
                let _ = shaders.insert(h.id(), build());
            }
        }
    }
    if app.get_sub_app(RenderApp).is_none() {
        return;
    }
    register_material_plugin::<AshfoxWaterMaterial>(app);
    register_material_plugin::<AshfoxGlassMaterial>(app);
    register_material_plugin::<AshfoxWetMaterial>(app);
}

#[allow(clippy::too_many_arguments, clippy::type_complexity)]
fn sync_look_cameras(
    registry: Res<AshfoxLookRegistry>,
    config: Res<LookRenderConfig>,
    mut images: ResMut<Assets<Image>>,
    mut cache: ResMut<AshfoxMaterialCache>,
    mut diagnostics: ResMut<AshfoxLookDiagnostics>,
    mut stats: ResMut<AshfoxLookRenderStats>,
    mut cameras: Query<(
        Entity,
        &AshfoxLookCamera,
        Option<&LastCameraBinding>,
        Option<&AshfoxLookEnvironmentMaps>,
        Option<&mut Camera>,
    )>,
    mut commands: Commands,
) {
    let mut managed_any = false;
    for (entity, marker, last_binding, env_maps, cam_opt) in &mut cameras {
        let Some(plan) = registry.get(&marker.key) else {
            continue;
        };
        managed_any = true;
        let (diffuse, specular) = if matches!(
            plan.environment.source,
            EnvironmentEnergySource::EnvironmentMap { .. }
        ) {
            (
                env_maps.and_then(|m| m.diffuse.clone()),
                env_maps.and_then(|m| m.specular.clone()),
            )
        } else {
            (None, None)
        };
        let binding = LastCameraBinding {
            key: marker.key.clone(),
            revision: plan.revision,
            env_maps: (
                diffuse.as_ref().map(Handle::id),
                specular.as_ref().map(Handle::id),
            ),
        };
        if last_binding == Some(&binding) {
            stats.skipped_unchanged += 1;
            continue;
        }
        let plan_unchanged =
            last_binding.is_some_and(|b| b.key == binding.key && b.revision == binding.revision);
        let mut cmd = commands.entity(entity);
        // Integrated only when this binding needs it, and once for the pass and the cubemaps.
        let sky = LazyCell::new(|| SkyTable::new(&plan.sky));
        if !plan_unchanged {
            if let Some(mut cam) = cam_opt {
                cam.clear_color = ClearColorConfig::Custom(Color::BLACK);
            }
            let tonemapping = match plan.tonemapping {
                TonemappingPlan::AgX => Tonemapping::None,
            };
            let [r, g, b] = plan.fog.color_linear;
            let s = &plan.sky;
            let fog_settings = AshfoxAerialAgxSettings {
                fog_color: Vec4::new(r, g, b, if plan.fog.enabled { 1.0 } else { 0.0 }),
                fog_params: Vec4::new(
                    plan.fog.density,
                    plan.fog.height_falloff,
                    plan.fog.mist_altitude,
                    plan.fog.mist_density,
                ),
                // `view.exposure` is already applied by Bevy PBR; sky/fog share the same linear units.
                view_params: Vec4::new(0.0, AERIAL_CLEAR_AIR_M, 1.0, 1.0),
                sky_sun_dir: Vec4::new(s.sun_dir[0], s.sun_dir[1], s.sun_dir[2], s.mie_halo),
                sky_sun_color: Vec4::new(
                    s.sun_color[0],
                    s.sun_color[1],
                    s.sun_color[2],
                    s.alpenglow,
                ),
                sky_zenith: Vec4::new(
                    s.zenith_linear[0],
                    s.zenith_linear[1],
                    s.zenith_linear[2],
                    s.rain_haze,
                ),
                sky_horizon: Vec4::new(
                    s.horizon_linear[0],
                    s.horizon_linear[1],
                    s.horizon_linear[2],
                    s.cloud_coverage,
                ),
                sky_haze: Vec4::new(
                    s.haze_linear[0],
                    s.haze_linear[1],
                    s.haze_linear[2],
                    s.cloud_density,
                ),
                sky_ground: Vec4::new(
                    s.ground_linear[0],
                    s.ground_linear[1],
                    s.ground_linear[2],
                    s.cloud_contrast,
                ),
                sky_extra: Vec4::new(s.cloud_altitude, 1.0, s.daylight, 0.0),
                sky_table: sky.texels().map(Vec4::from_array),
                grade_params: Vec4::new(
                    plan.grade.saturation,
                    plan.grade.shadow_fade,
                    plan.grade.highlight_fade,
                    plan.grade.contrast,
                ),
            };
            let bloom = Bloom {
                intensity: plan.bloom.intensity,
                low_frequency_boost: plan.bloom.low_frequency_boost,
                low_frequency_boost_curvature: plan.bloom.low_frequency_boost_curvature,
                high_pass_frequency: plan.bloom.high_pass_frequency,
                prefilter: BloomPrefilter {
                    threshold: plan.bloom.threshold,
                    threshold_softness: (plan.bloom.knee / plan.bloom.threshold.max(1e-4))
                        .clamp(0.0, 1.0),
                },
                composite_mode: BloomCompositeMode::Additive,
                ..Default::default()
            };
            cmd.remove::<(DistanceFog, Atmosphere, AtmosphereEnvironmentMapLight)>()
                .insert((
                    Exposure {
                        ev100: plan.exposure.ev100,
                    },
                    tonemapping,
                    DepthPrepass,
                    fog_settings,
                    bloom,
                ))
                // One copy of the opaque scene for water to read; water samples it sharp, so no
                // blur taps run and the lowest quality is enough. A host's own setting stays.
                .insert_if_new(ScreenSpaceTransmission {
                    steps: 1,
                    quality: ScreenSpaceTransmissionQuality::Low,
                });
        }
        cmd.insert(binding);
        // Single exclusive source of diffuse/specular environment energy.
        match plan.environment.source {
            EnvironmentEnergySource::AtmosphereIbl { .. } => {
                let (diffuse_map, specular_map) =
                    cache.ensure_sky_cubemaps(&marker.key, plan, &sky, &mut images);
                // Cancel Bevy's `view.exposure` multiply so cubemap radiance lands 1:1 with Three.js.
                let inv_exp = if plan.exposure.linear_scale > 1e-6 {
                    1.0 / plan.exposure.linear_scale
                } else {
                    1.0
                };
                cmd.remove::<AtmosphereEnvironmentMapLight>()
                    .insert(EnvironmentMapLight {
                        diffuse_map,
                        specular_map,
                        intensity: inv_exp,
                        rotation: Quat::IDENTITY,
                        affects_lightmapped_mesh_diffuse: false,
                    });
            }
            EnvironmentEnergySource::EnvironmentMap { .. } => {
                cmd.remove::<AtmosphereEnvironmentMapLight>();
                match (diffuse, specular) {
                    (Some(diffuse_map), Some(specular_map)) => {
                        cmd.insert(EnvironmentMapLight {
                            diffuse_map,
                            specular_map,
                            intensity: plan.environment.intensity_cd_m2,
                            rotation: Quat::IDENTITY,
                            affects_lightmapped_mesh_diffuse: false,
                        });
                    }
                    (d, s) => {
                        cmd.remove::<EnvironmentMapLight>();
                        diagnostics
                            .entries
                            .push(LookDiagnostic::MissingEnvironmentMap {
                                key: marker.key.clone(),
                                missing_diffuse: d.is_none(),
                                missing_specular: s.is_none(),
                            });
                    }
                }
            }
            EnvironmentEnergySource::None => {
                cmd.remove::<(AtmosphereEnvironmentMapLight, EnvironmentMapLight)>();
            }
        }
        stats.camera_syncs += 1;
    }
    if managed_any && config.manage_global_ambient {
        // Avoid double-counting diffuse ambient energy alongside the exclusive IBL source.
        commands.insert_resource(GlobalAmbientLight::NONE);
    }
}

/// A bound camera that lacks an input of water shows none; this says which input it is.
/// What water needs of a camera that is bound to it.
type WaterCameraInputs = (
    &'static AshfoxLookCamera,
    Has<DepthPrepass>,
    Option<&'static ScreenSpaceTransmission>,
);

fn check_water_inputs(
    cameras: Query<WaterCameraInputs, With<LastCameraBinding>>,
    mut diagnostics: ResMut<AshfoxLookDiagnostics>,
) {
    for (marker, depth, transmission) in &cameras {
        let missing_transmission = transmission.is_none_or(|t| t.steps == 0);
        if depth && !missing_transmission {
            continue;
        }
        diagnostics.push_once(LookDiagnostic::MissingWaterInput {
            key: marker.key.clone(),
            missing_depth: !depth,
            missing_transmission,
            missing_body: false,
        });
    }
}

fn sync_look_point_lights(
    registry: Res<AshfoxLookRegistry>,
    cameras: Query<(&AshfoxLookCamera, Option<&Transform>)>,
    mut cache: ResMut<AshfoxMaterialCache>,
    mut commands: Commands,
) {
    let mut active_keys: HashMap<AssetKey, Vec3> = HashMap::new();
    for (cam, tf) in &cameras {
        active_keys
            .entry(cam.key.clone())
            .or_insert_with(|| tf.map_or(Vec3::ZERO, |t| t.translation));
    }
    for (key, cam_pos) in active_keys {
        let Some(plan) = registry.get(&key) else {
            continue;
        };
        let needs_sync = cache.light_revs.get(&key).is_none_or(|(rev, prev_pos, _)| {
            *rev != plan.revision || cam_pos.distance_squared(*prev_pos) > 16.0
        });
        if !needs_sync {
            continue;
        }
        if let Some((_, _, prev)) = cache.light_revs.remove(&key) {
            for e in prev {
                commands.entity(e).despawn();
            }
        }
        if plan.lights.is_empty() {
            cache
                .light_revs
                .insert(key, (plan.revision, cam_pos, Vec::new()));
            continue;
        }
        let mut ranked: Vec<_> = plan
            .lights
            .iter()
            .filter(|l| l.intensity_lumens > 0.0)
            .map(|l| {
                let d2 = Vec3::from_array(l.position).distance_squared(cam_pos);
                (!l.outdoor, d2, l)
            })
            .collect();
        ranked.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.total_cmp(&b.1)));
        let mut spawned = Vec::new();
        let mut shadows_used = 0usize;
        for (_, _, l) in ranked.into_iter().take(plan.max_point_lights) {
            let shadow = l.shadows_enabled && shadows_used < plan.shadowed_point_lights;
            if shadow {
                shadows_used += 1;
            }
            let [r, g, b] = l.color_linear;
            let ent = commands
                .spawn((
                    PointLight {
                        color: Color::linear_rgb(r, g, b),
                        intensity: l.intensity_lumens,
                        range: l.range_m,
                        radius: 0.0,
                        shadow_maps_enabled: shadow,
                        ..Default::default()
                    },
                    Transform::from_translation(Vec3::from_array(l.position)),
                    AshfoxLookPointLight { key: key.clone() },
                ))
                .id();
            spawned.push(ent);
        }
        cache
            .light_revs
            .insert(key, (plan.revision, cam_pos, spawned));
    }
}

fn sync_look_suns(
    registry: Res<AshfoxLookRegistry>,
    mut stats: ResMut<AshfoxLookRenderStats>,
    mut suns: Query<(
        Entity,
        &AshfoxLookSun,
        Option<&LastAppliedRevision>,
        &mut DirectionalLight,
        &mut Transform,
    )>,
    mut commands: Commands,
) {
    for (entity, marker, last_rev, mut light, mut transform) in &mut suns {
        let Some(plan) = registry.get(&marker.key) else {
            continue;
        };
        if last_rev.is_some_and(|r| r.0 == plan.revision) {
            stats.skipped_unchanged += 1;
            continue;
        }
        let [r, g, b] = plan.sun.linear_rgb;
        light.color = Color::linear_rgb(r, g, b);
        light.illuminance = plan.sun.illuminance_lux;
        light.shadow_maps_enabled = plan.sun.shadows_enabled;
        let forward = plan.sun.light_forward.as_vec3();
        let up = if forward.y.abs() > 0.99 {
            Vec3::Z
        } else {
            Vec3::Y
        };
        *transform = Transform::IDENTITY.looking_to(forward, up);
        commands
            .entity(entity)
            .insert(LastAppliedRevision(plan.revision));
        stats.sun_syncs += 1;
    }
}

fn sync_material_emissive(
    registry: Res<AshfoxLookRegistry>,
    mut std_materials: ResMut<Assets<StandardMaterial>>,
    mut cache: ResMut<AshfoxMaterialCache>,
    mut stats: ResMut<AshfoxLookRenderStats>,
) {
    for (ck, entry) in &mut cache.materials {
        if let Some(plan) = registry.get(ck.key()) {
            let gain = material_gain_for_plan(entry.stage_gains, plan);
            apply_gain_if_changed(entry, gain, &mut std_materials, &mut stats);
        }
    }
}

/// The clouds drift with the app's clock; binding a plan states the sky at time zero.
fn sync_sky_time(time: Option<Res<Time>>, mut cameras: Query<&mut AshfoxAerialAgxSettings>) {
    let t = time.map_or(0.0, |t| t.elapsed_secs());
    for mut settings in &mut cameras {
        settings.sky_extra.w = t;
    }
}

fn sync_water_materials(
    registry: Res<AshfoxLookRegistry>,
    time: Option<Res<Time>>,
    wetness: Option<Res<AshfoxWetnessState>>,
    mut water_materials: ResMut<Assets<AshfoxWaterMaterial>>,
    cache: Res<AshfoxMaterialCache>,
) {
    let t = time.map_or(0.0, |t| t.elapsed_secs());
    let rain = wetness.map_or(0.0, |w| w.rain_intensity);
    for (ck, handle) in &cache.water_materials {
        let Some(plan) = registry.get(&ck.world) else {
            continue;
        };
        if let Some(mut mat) = water_materials.get_mut(handle) {
            mat.extension.params.apply_plan(plan, t, rain);
            if let Some(body) = plan.water.get(ck.body_index) {
                mat.extension.params.apply_body(body);
            }
        }
    }
}

fn sync_glass_materials(
    registry: Res<AshfoxLookRegistry>,
    wetness: Option<Res<AshfoxWetnessState>>,
    mut glass_materials: ResMut<Assets<AshfoxGlassMaterial>>,
    cache: Res<AshfoxMaterialCache>,
) {
    let rain = wetness.map_or(0.0, |w| w.rain_intensity);
    for (ck, entry) in &cache.glass_materials {
        let Some(plan) = registry.get(ck.key()) else {
            continue;
        };
        if let Some(mut mat) = glass_materials.get_mut(&entry.handle) {
            let em = if entry.unlit {
                LinearRgba::BLACK
            } else {
                scale_emissive(entry.base_emissive, plan.emissive.stage_gain)
            };
            mat.base.emissive = em;
            mat.extension.params.emissive_linear = Vec3::new(em.red, em.green, em.blue);
            mat.extension.params.apply_plan(plan, rain);
        }
    }
}

fn sync_wet_materials(
    registry: Res<AshfoxLookRegistry>,
    time: Option<Res<Time>>,
    wetness: Option<Res<AshfoxWetnessState>>,
    mut wet_materials: ResMut<Assets<AshfoxWetMaterial>>,
    cache: Res<AshfoxMaterialCache>,
) {
    let t = time.map_or(0.0, |t| t.elapsed_secs());
    let wet = wetness.map_or_else(AshfoxWetnessState::default, |w| *w);
    for (ck, handle) in &cache.wet_materials {
        let Some(plan) = registry.get(ck.key()) else {
            continue;
        };
        if let Some(mut mat) = wet_materials.get_mut(handle) {
            mat.extension.params.apply_state(plan, wet, t);
            mat.extension.layers.glow_gain = plan.emissive.stage_gain;
        }
    }
}

#[allow(clippy::too_many_arguments, clippy::type_complexity)]
fn on_world_instance_ready(
    ready: On<WorldInstanceReady>,
    registry: Res<AshfoxLookRegistry>,
    wetness: Option<Res<AshfoxWetnessState>>,
    horizon_clip: Option<Res<AshfoxHorizonClipBounds>>,
    roots: Query<(&AshfoxLookSceneRoot, Option<&AshfoxLayerArrays>), With<WorldAssetRoot>>,
    nodes: Query<(
        Option<&Children>,
        Option<&Name>,
        Option<&GltfExtras>,
        Option<&AshfoxGltfMaterialSource>,
        Option<&GltfMaterialName>,
        Option<&MeshMaterial3d<StandardMaterial>>,
        Option<&GltfMaterialExtras>,
        Option<&Mesh3d>,
        Option<&Transform>,
    )>,
    mut meshes: Option<ResMut<Assets<Mesh>>>,
    gltf_materials: Res<Assets<GltfMaterial>>,
    mut std_materials: ResMut<Assets<StandardMaterial>>,
    mut water_materials: ResMut<Assets<AshfoxWaterMaterial>>,
    mut glass_materials: ResMut<Assets<AshfoxGlassMaterial>>,
    mut wet_materials: ResMut<Assets<AshfoxWetMaterial>>,
    mut cache: ResMut<AshfoxMaterialCache>,
    mut stats: ResMut<AshfoxLookRenderStats>,
    mut diagnostics: ResMut<AshfoxLookDiagnostics>,
    mut commands: Commands,
) {
    let Ok((root, arrays)) = roots.get(ready.entity) else {
        return;
    };
    let Some(plan) = registry.get(&root.key) else {
        return;
    };
    stats.readiness_events += 1;
    let gain = plan.emissive.stage_gain;
    let wet = wetness.map_or_else(AshfoxWetnessState::default, |w| *w);
    // Stack carries (entity, inherited_cast_shadow, inherited_tier, inherited_no_shadow_role, inherited_is_horizon, parent_world_mat).
    let mut stack: Vec<(Entity, Option<bool>, Option<u64>, bool, bool, Mat4)> =
        vec![(ready.entity, None, None, false, false, Mat4::IDENTITY)];
    while let Some((entity, parent_cast, parent_tier, parent_no_role, parent_horizon, parent_mat)) =
        stack.pop()
    {
        let Ok((
            children,
            name_opt,
            node_extra_opt,
            gltf_src_opt,
            mat_name_opt,
            mat_comp_opt,
            mat_extra_opt,
            mesh_opt,
            xf_opt,
        )) = nodes.get(entity)
        else {
            continue;
        };
        let world_mat = parent_mat * xf_opt.map_or(Mat4::IDENTITY, Transform::to_matrix);
        let name = name_opt.map(|n| n.as_str()).unwrap_or("");
        let (own_tier, own_cast, own_role) = parse_node_extras_flags(node_extra_opt);
        let eff_tier = own_tier.or(parent_tier);
        let eff_cast = own_cast.or(parent_cast);
        let is_horizon =
            parent_horizon || own_role.as_deref() == Some("horizon") || name.contains("_horizon");
        let eff_no_role = parent_no_role
            || own_role
                .as_deref()
                .is_some_and(|r| NO_SHADOW_ROLES.contains(&r));
        let is_coarse_lod = eff_tier.is_some_and(|t| t >= 1) || name_is_coarse_lod(name);
        if is_coarse_lod {
            commands
                .entity(entity)
                .insert((Visibility::Hidden, NotShadowCaster));
            // Skip material binding and descendants for hidden coarse LOD tiers.
            continue;
        }
        let mat_name = mat_name_opt.map(|n| n.0.as_str()).unwrap_or("");
        if (is_horizon || mat_name == "world_horizon")
            && let Some(bounds) = horizon_clip.as_deref()
            && let Some(mesh3d) = mesh_opt
            && let Some(ref mut mesh_assets) = meshes
            && let Some(src_mesh) = mesh_assets.get(&mesh3d.0)
        {
            let mut cloned = src_mesh.clone();
            if clip_horizon_mesh_in_place(&mut cloned, world_mat, *bounds) > 0 {
                let new_handle = mesh_assets.add(cloned);
                commands.entity(entity).insert(Mesh3d(new_handle));
            }
        }
        let alpha_for_shadow = if let Some(src) = gltf_src_opt {
            gltf_materials
                .get(&src.0)
                .map_or(AlphaMode::Opaque, |g| g.alpha_mode)
        } else if let Some(mc) = mat_comp_opt {
            std_materials
                .get(&mc.0)
                .map_or(AlphaMode::Opaque, |m| m.alpha_mode)
        } else {
            AlphaMode::Opaque
        };
        let suppress_shadow = eff_cast == Some(false)
            || eff_no_role
            || eff_tier == Some(2)
            || NO_SHADOW_MATERIALS.contains(&mat_name)
            || matches!(
                alpha_for_shadow,
                AlphaMode::Blend | AlphaMode::Premultiplied
            );
        if suppress_shadow {
            commands.entity(entity).insert(NotShadowCaster);
        }
        if let Some(arrays) = arrays.filter(|_| samples_arrays(mat_extra_opt)) {
            let source = match gltf_src_opt {
                Some(src) => gltf_materials
                    .get(&src.0)
                    .map(standard_material_from_gltf_material),
                None => mat_comp_opt.and_then(|m| std_materials.get(&m.0).cloned()),
            };
            if let Some(base) = source {
                let ck = MaterialCacheKey::Layered(root.key.clone(), layered_look(&base, arrays));
                let handle =
                    cache.get_or_insert_layered(ck, &mut wet_materials, &mut stats, || {
                        let mut params = AshfoxWetParams::default();
                        params.apply_state(plan, wet, 0.0);
                        layered_material(base, arrays, params, plan.emissive.stage_gain)
                    });
                commands
                    .entity(entity)
                    .remove::<MeshMaterial3d<StandardMaterial>>()
                    .insert((
                        MeshMaterial3d(handle),
                        AshfoxBoundWetMaterial {
                            key: root.key.clone(),
                        },
                    ));
            }
        } else if let Some(src) = gltf_src_opt {
            let alpha = alpha_for_shadow;
            let cls = classify_surface_class(mat_name, alpha);
            let ck = MaterialCacheKey::Gltf(root.key.clone(), src.0.id());
            let build = || {
                gltf_materials
                    .get(&src.0)
                    .map(standard_material_from_gltf_material)
            };
            match cls {
                AshfoxSurfaceClass::Water => cache.bind_water(
                    WaterMesh {
                        entity: commands.entity(entity),
                        world: &root.key,
                        extras: mat_extra_opt,
                        material: mat_name,
                    },
                    &mut water_materials,
                    plan,
                    &mut stats,
                    &mut diagnostics,
                    build,
                ),
                AshfoxSurfaceClass::Glass => {
                    if let Some(h) = cache.get_or_insert_glass(
                        ck,
                        &mut glass_materials,
                        plan,
                        mat_name,
                        wet.rain_intensity,
                        &mut stats,
                        build,
                    ) {
                        commands
                            .entity(entity)
                            .remove::<MeshMaterial3d<StandardMaterial>>()
                            .insert((
                                MeshMaterial3d(h),
                                AshfoxBoundGlassMaterial {
                                    key: root.key.clone(),
                                },
                                NotShadowCaster,
                            ));
                    }
                }
                AshfoxSurfaceClass::WetSolid => {
                    if let Some(h) = cache.get_or_insert_wet(
                        ck,
                        &mut wet_materials,
                        plan,
                        wet,
                        mat_name,
                        &mut stats,
                        build,
                    ) {
                        commands
                            .entity(entity)
                            .remove::<MeshMaterial3d<StandardMaterial>>()
                            .insert((
                                MeshMaterial3d(h),
                                AshfoxBoundWetMaterial {
                                    key: root.key.clone(),
                                },
                            ));
                    }
                }
                AshfoxSurfaceClass::Standard => {
                    if let Some(h) = cache.get_or_insert_gltf_named(
                        &root.key,
                        &src.0,
                        &gltf_materials,
                        &mut std_materials,
                        gain,
                        &mut stats,
                        mat_name,
                    ) {
                        commands
                            .entity(entity)
                            .insert((MeshMaterial3d(h), AshfoxBoundMaterial));
                    }
                }
            }
        } else if let Some(mat_comp) = mat_comp_opt {
            let alpha = alpha_for_shadow;
            let cls = classify_surface_class(mat_name, alpha);
            let ck = MaterialCacheKey::Standard(root.key.clone(), mat_comp.0.id());
            let build = || std_materials.get(&mat_comp.0).cloned();
            let window_glow = parse_window_glow_extras(mat_extra_opt);
            let lamp_glow = parse_lamp_glow_extras(mat_extra_opt);
            match cls {
                AshfoxSurfaceClass::Water => cache.bind_water(
                    WaterMesh {
                        entity: commands.entity(entity),
                        world: &root.key,
                        extras: mat_extra_opt,
                        material: mat_name,
                    },
                    &mut water_materials,
                    plan,
                    &mut stats,
                    &mut diagnostics,
                    build,
                ),
                AshfoxSurfaceClass::Glass => {
                    if let Some(h) = cache.get_or_insert_glass(
                        ck.clone(),
                        &mut glass_materials,
                        plan,
                        mat_name,
                        wet.rain_intensity,
                        &mut stats,
                        build,
                    ) {
                        if let Some(glow) = window_glow
                            && let Some(entry) = cache.glass_materials.get_mut(&ck)
                            && !entry.unlit
                            && let Some(mut mat) = glass_materials.get_mut(&entry.handle)
                        {
                            entry.base_emissive = glow;
                            let em = scale_emissive(glow, gain);
                            mat.base.emissive = em;
                            mat.extension.params.emissive_linear =
                                Vec3::new(em.red, em.green, em.blue);
                        }
                        commands
                            .entity(entity)
                            .remove::<MeshMaterial3d<StandardMaterial>>()
                            .insert((
                                MeshMaterial3d(h),
                                AshfoxBoundGlassMaterial {
                                    key: root.key.clone(),
                                },
                                NotShadowCaster,
                            ));
                    }
                }
                AshfoxSurfaceClass::WetSolid => {
                    if let Some(h) = cache.get_or_insert_wet(
                        ck,
                        &mut wet_materials,
                        plan,
                        wet,
                        mat_name,
                        &mut stats,
                        build,
                    ) {
                        commands
                            .entity(entity)
                            .remove::<MeshMaterial3d<StandardMaterial>>()
                            .insert((
                                MeshMaterial3d(h),
                                AshfoxBoundWetMaterial {
                                    key: root.key.clone(),
                                },
                            ));
                    }
                }
                AshfoxSurfaceClass::Standard => {
                    if let Some(h) = cache.get_or_clone_standard(
                        &root.key,
                        &mat_comp.0,
                        &mut std_materials,
                        gain,
                        &mut stats,
                    ) {
                        if (window_glow.is_some() || lamp_glow.is_some())
                            && let Some(entry) = cache
                                .materials
                                .values_mut()
                                .find(|e| e.handle.id() == h.id())
                        {
                            if let Some(glow) = window_glow {
                                entry.base_emissive = glow;
                            }
                            if lamp_glow.is_some() {
                                entry.stage_gains = lamp_glow;
                            }
                            entry.last_gain = f32::NAN;
                            let mat_gain = material_gain_for_plan(entry.stage_gains, plan);
                            apply_gain_if_changed(entry, mat_gain, &mut std_materials, &mut stats);
                        }
                        if h.id() != mat_comp.0.id() {
                            commands
                                .entity(entity)
                                .insert((MeshMaterial3d(h), AshfoxBoundMaterial));
                        }
                    }
                }
            }
        }
        if let Some(children) = children {
            for &child in children.iter() {
                stack.push((
                    child,
                    eff_cast,
                    eff_tier,
                    eff_no_role,
                    is_horizon,
                    world_mat,
                ));
            }
        }
    }
}

fn take_last_key<C: Component>(
    entity: Entity,
    query: &Query<(Entity, &C)>,
    key_of: impl Fn(&C) -> &AssetKey,
) -> Option<AssetKey> {
    let key = key_of(query.get(entity).ok()?.1);
    (!query.iter().any(|(e, c)| e != entity && key_of(c) == key)).then(|| key.clone())
}

fn on_look_root_removed(
    removed: On<Remove<AshfoxLookSceneRoot>>,
    roots: Query<(Entity, &AshfoxLookSceneRoot)>,
    mut cache: ResMut<AshfoxMaterialCache>,
    mut stats: ResMut<AshfoxLookRenderStats>,
) {
    if let Some(key) = take_last_key(removed.entity, &roots, |r| &r.key) {
        cache.release_materials_for_key(&key, &mut stats);
    }
}

fn on_look_camera_removed(
    removed: On<Remove<AshfoxLookCamera>>,
    cameras: Query<(Entity, &AshfoxLookCamera)>,
    mut cache: ResMut<AshfoxMaterialCache>,
    mut commands: Commands,
) {
    // Applied binding state belongs to one continuous marker attachment.
    commands
        .entity(removed.entity)
        .try_remove::<LastCameraBinding>();
    if let Some(key) = take_last_key(removed.entity, &cameras, |c| &c.key) {
        cache.sky_cubemaps.remove(&key);
        if let Some((_, _, ents)) = cache.light_revs.remove(&key) {
            for e in ents {
                commands.entity(e).despawn();
            }
        }
    }
}

fn on_look_sun_removed(removed: On<Remove<AshfoxLookSun>>, mut commands: Commands) {
    commands
        .entity(removed.entity)
        .try_remove::<LastAppliedRevision>();
}
