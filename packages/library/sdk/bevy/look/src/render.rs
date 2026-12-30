//! Optional visual bindings for Bevy 0.20.1 (`render` feature).
//!
//! Owns all `Visibility`, camera, light, atmosphere, tonemapping, glTF, and PBR
//! (`StandardMaterial`) dependencies. Never mutates shared host materials, cameras,
//! or lights outside an explicitly marked Ashfox instance.

use ashfox_bevy_foundation::regional::acoustics::Observation;
use std::cell::LazyCell;
use std::sync::Mutex;

use crate::atmosphere::{SkyTable, build_sky_cubemap_images, write_sky_cubemap};
use crate::glass_material::{
    AshfoxGlassExtension, AshfoxGlassMaterial, AshfoxGlassParams, GLASS_EXT_SHADER_HANDLE,
    build_glass_extension_shader,
};
use crate::layers::{AshfoxLayerArrays, LayeredLook, layered_look, layered_material};
use crate::materials::{
    GLASS_IOR, GLASS_PANE_ALPHA, GLASS_ROUGHNESS, bevy_reflectance_from_ior,
    calibrate_standard_material,
};
use crate::post::{AshfoxAerialAgxSettings, AshfoxAirMaterial, CameraMedium, install_post_plugin};
use crate::water_material::{
    AshfoxWaterExtension, AshfoxWaterMaterial, AshfoxWaterParams, WATER_EXT_SHADER_HANDLE,
    build_water_extension_shader,
};
use crate::wet_material::{
    AshfoxWetExtension, AshfoxWetMaterial, AshfoxWetParams, AshfoxWetnessState,
    WET_EXT_SHADER_HANDLE, build_wet_extension_shader,
};
use crate::{
    AshfoxLookPlan, AshfoxLookRegistry, EnvironmentEnergySource, LookDiagnostic, TonemappingPlan,
};
use ashfox_bevy_foundation::{AshfoxSet, AssetKey};
use bevy::anti_alias::smaa::{Smaa, SmaaPlugin};
use bevy::app::{App, Plugin, Update};
use bevy::asset::{AssetApp, AssetId, Assets, Handle};
use bevy::camera::{
    Camera, ClearColorConfig, Exposure,
    visibility::{Visibility, VisibilitySystems, VisibleEntities},
};
use bevy::color::{Color, LinearRgba};
use bevy::core_pipeline::prepass::{DeferredPrepass, DepthPrepass};
use bevy::core_pipeline::tonemapping::{DebandDither, Tonemapping};
use bevy::ecs::{
    component::Component,
    entity::Entity,
    hierarchy::Children,
    lifecycle::Remove,
    observer::On,
    query::{Has, With},
    resource::Resource,
    schedule::IntoScheduleConfigs,
    system::{Commands, EntityCommands, Query, Res, ResMut},
};
use bevy::gltf::{Gltf, GltfExtras, GltfMaterial, GltfMaterialExtras};
use bevy::image::Image;
use bevy::light::{
    Atmosphere, AtmosphereEnvironmentMapLight, DirectionalLight, EnvironmentMapLight,
    GlobalAmbientLight, NotShadowCaster,
};
use bevy::material::AlphaMode;
use bevy::math::{Quat, Vec3, Vec4};
use bevy::pbr::gltf::standard_material_from_gltf_material;
use bevy::pbr::{
    DistanceFog, Material, MaterialPlugin, MeshMaterial3d, ScreenSpaceAmbientOcclusion,
    ScreenSpaceTransmission, ScreenSpaceTransmissionQuality, StandardMaterial,
};
use bevy::platform::collections::{HashMap, HashSet};
use bevy::post_process::bloom::{Bloom, BloomCompositeMode, BloomPrefilter};
use bevy::render::RenderApp;
use bevy::render::erased_render_asset::ErasedRenderAssetPlugin;
use bevy::render::occlusion_culling::OcclusionCulling;
use bevy::render::render_resource::Face;
use bevy::render::view::{Msaa, NoIndirectDrawing};
use bevy::render::{Extract, render_asset::RenderAssets, renderer::RenderQueue, texture::GpuImage};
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

/// Marker applied to solid mesh entities bound to [`AshfoxWetMaterial`].
#[derive(Component, Debug, Clone)]
pub struct AshfoxBoundWetMaterial {
    /// Typed world asset identity matching [`AshfoxLookRegistry`].
    pub key: AssetKey,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "snake_case")]
enum PlantRole {
    LeafBlock,
    FloraGround,
    ScatterSolid,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "lowercase")]
enum ArrayBinding {
    Terrain,
    Archetype,
}

/// Material capabilities shared by scene, tile and cluster loading.
#[derive(Default, serde::Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct MaterialExtras {
    ashfox_role: Option<PlantRole>,
    ashfox_pane: Option<bool>,
    ashfox_backing_room: Option<String>,
    ashfox_water: Option<WaterInput>,
    ashfox_array: Option<ArrayBinding>,
    #[serde(flatten)]
    flora: crate::layers::Flora,
    ashfox_emission_only: Option<EmissionOnly>,
}

#[derive(serde::Deserialize)]
struct WaterInput {
    #[serde(rename = "bodyIndex")]
    body_index: Option<usize>,
}

enum Surface<'a> {
    Water(Option<usize>),
    Glass,
    Layered(&'a AshfoxLayerArrays, bevy::math::Vec4),
    WetSolid(Option<EmissionOnly>),
    Standard,
}

impl MaterialExtras {
    /// Refuse ambiguous shader inputs before installing any native material.
    pub fn checked(self, alpha: AlphaMode) -> Option<Self> {
        let bindings = [
            self.ashfox_pane.is_some(),
            self.ashfox_water.is_some(),
            self.ashfox_array.is_some(),
            self.ashfox_backing_room.is_some(),
            self.ashfox_emission_only.is_some(),
        ];
        let count = bindings.into_iter().filter(|v| *v).count();
        if count > 1
            || self.ashfox_pane == Some(false)
            || ((self.ashfox_pane.is_some() || self.ashfox_water.is_some())
                && alpha != AlphaMode::Blend)
            || (self.ashfox_role.is_none() && self.flora.present())
            || (self.ashfox_role.is_some()
                && count != 0
                && !matches!(self.ashfox_array, Some(ArrayBinding::Archetype)))
            || (matches!(
                self.ashfox_role,
                Some(PlantRole::LeafBlock | PlantRole::FloraGround)
            ) && !matches!(alpha, AlphaMode::Mask(_)))
        {
            return None;
        }
        Some(self)
    }

    /// True for the ground of a tile, false for its water.
    pub fn tile_ground(&self) -> Option<bool> {
        if matches!(self.ashfox_array, Some(ArrayBinding::Terrain)) {
            Some(true)
        } else {
            self.ashfox_water.as_ref().map(|_| false)
        }
    }

    /// Wind, scattering and emission of an instanced cluster.
    pub fn cluster(&self) -> (bevy::math::Vec4, f32) {
        (
            self.flora.params(),
            self.ashfox_emission_only.as_ref().map_or(0., |e| e.gain),
        )
    }

    fn surface(
        self,
        alpha: AlphaMode,
        vegetation: bool,
        arrays: Option<&AshfoxLayerArrays>,
    ) -> Surface<'_> {
        if self.ashfox_pane.is_some() {
            Surface::Glass
        } else if let Some(water) = self.ashfox_water {
            Surface::Water(water.body_index)
        } else if let Some(arrays) =
            arrays.filter(|_| matches!(self.ashfox_array, Some(ArrayBinding::Archetype)))
        {
            Surface::Layered(arrays, self.flora.params())
        } else if !vegetation
            && self.ashfox_role.is_none()
            && self.ashfox_array.is_none()
            && matches!(alpha, AlphaMode::Opaque | AlphaMode::Mask(_))
        {
            Surface::WetSolid(self.ashfox_emission_only)
        } else {
            Surface::Standard
        }
    }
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

const NO_SHADOW_ROLES: &[&str] = &["water", "flora_ground", "sky", "vfx", "canopy_mist"];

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

/// A water material belongs to one body of one world.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct WaterCacheKey {
    world: AssetKey,
    body_index: Option<usize>,
    /// Surface sheets are double sided, cascades are single sided.
    surface: bool,
}

impl WaterCacheKey {
    fn resolve<'a>(&self, registry: &'a AshfoxLookRegistry) -> Option<(&'a AshfoxLookPlan, usize)> {
        let plan = registry.get(&self.world)?;
        let index = self.body_index?;
        plan.water.get(index)?;
        Some((plan, index))
    }
}

/// The scene slot survives detachment. Only an initially absent body needs its source retained.
#[derive(Component)]
struct WaterMesh {
    key: WaterCacheKey,
    pending: Option<Box<StandardMaterial>>,
}

struct WaterBinding<'a> {
    entity: EntityCommands<'a>,
    mesh: &'a mut WaterMesh,
    bound: bool,
}

struct CachedSurface<M: bevy::asset::Asset> {
    handle: Handle<M>,
    base_emissive: LinearRgba,
}

/// Instance-scoped cache of owned `StandardMaterial`, `AshfoxWaterMaterial`,
/// `AshfoxGlassMaterial`, `AshfoxWetMaterial`, and sky cubemap handles.
#[derive(Resource, Default)]
pub struct AshfoxMaterialCache {
    materials: HashMap<MaterialCacheKey, CachedMaterial>,
    water_materials: HashMap<WaterCacheKey, Handle<AshfoxWaterMaterial>>,
    glass_materials: HashMap<MaterialCacheKey, CachedSurface<AshfoxGlassMaterial>>,
    blended: HashMap<MaterialCacheKey, CachedSurface<AshfoxAirMaterial>>,
    wet_materials: HashMap<MaterialCacheKey, Handle<AshfoxWetMaterial>>,
    owned_std_ids: HashSet<AssetId<StandardMaterial>>,
    sky_cubemaps: HashMap<AssetKey, SkyCubemaps>,
}

/// The diffuse and specular sky maps of one look key. The handles stay for as long as the key
/// is bound; a newer plan only replaces their texels.
struct SkyCubemaps {
    diffuse: Handle<Image>,
    specular: Handle<Image>,
    revision: u64,
    /// Texels of a newer plan, taken at the next extraction.
    pending: Mutex<Option<(Vec<u8>, Vec<u8>)>>,
}

#[derive(serde::Deserialize)]
struct EmissionOnly {
    gain: f32,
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
    ) -> Option<Handle<StandardMaterial>> {
        if let Some(entry) = self.materials.get_mut(&cache_key) {
            stats.materials_reused += 1;
            apply_gain_if_changed(entry, gain, std_materials, stats);
            return Some(entry.handle.clone());
        }
        let mut std_mat = build(std_materials)?;
        std_mat.emissive_exposure_weight = 1.;
        calibrate_standard_material(&mut std_mat);
        let base_emissive = std_mat.emissive;
        std_mat.emissive = scale_emissive(base_emissive, gain);
        let handle = std_materials.add(std_mat);
        self.owned_std_ids.insert(handle.id());
        self.materials.insert(
            cache_key,
            CachedMaterial {
                handle: handle.clone(),
                base_emissive,
                last_gain: gain,
            },
        );
        stats.materials_created += 1;
        Some(handle)
    }

    fn get_or_insert_gltf(
        &mut self,
        key: &AssetKey,
        src_handle: &Handle<GltfMaterial>,
        gltf_materials: &Assets<GltfMaterial>,
        std_materials: &mut Assets<StandardMaterial>,
        gain: f32,
        stats: &mut AshfoxLookRenderStats,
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
        )
    }

    fn bind_water(
        &mut self,
        WaterBinding {
            mut entity,
            mesh,
            bound,
        }: WaterBinding,
        water_materials: &mut Assets<AshfoxWaterMaterial>,
        registry: &AshfoxLookRegistry,
        stats: &mut AshfoxLookRenderStats,
        diagnostics: &mut AshfoxLookDiagnostics,
    ) {
        let key = &mesh.key;
        let Some((plan, index)) = key.resolve(registry) else {
            if bound {
                entity.remove::<(
                    MeshMaterial3d<AshfoxWaterMaterial>,
                    AshfoxBoundWaterMaterial,
                )>();
            }
            diagnostics.push_once(LookDiagnostic::MissingWaterInput {
                key: key.world.clone(),
                missing_depth: false,
                missing_transmission: false,
                missing_body: true,
            });
            return;
        };
        if bound {
            return;
        }
        let source = mesh.pending.take();
        let handle = if let Some(handle) = self.water_materials.get(key) {
            stats.materials_reused += 1;
            handle.clone()
        } else {
            let Some(mut base) = source.map(|base| *base) else {
                return;
            };
            base.normal_map_texture = None;
            base.double_sided = key.surface;
            base.cull_mode = if key.surface { None } else { Some(Face::Back) };
            let mut params = AshfoxWaterParams::default();
            params.apply_plan(plan, 0.0, 0.0);
            params.body_index = index as u32;
            let handle = water_materials.add(AshfoxWaterExtension::material(base, params));
            self.water_materials.insert(key.clone(), handle.clone());
            stats.materials_created += 1;
            handle
        };
        entity.insert((
            MeshMaterial3d(handle),
            AshfoxBoundWaterMaterial {
                key: key.world.clone(),
            },
            NotShadowCaster,
        ));
    }

    fn get_or_insert_glass(
        &mut self,
        cache_key: MaterialCacheKey,
        glass_materials: &mut Assets<AshfoxGlassMaterial>,
        plan: &AshfoxLookPlan,
        stats: &mut AshfoxLookRenderStats,
        build: impl FnOnce() -> Option<StandardMaterial>,
    ) -> Option<Handle<AshfoxGlassMaterial>> {
        if let Some(entry) = self.glass_materials.get(&cache_key) {
            stats.materials_reused += 1;
            return Some(entry.handle.clone());
        }
        let mut base = build()?;
        base.emissive_exposure_weight = 1.;
        let base_emissive = base.emissive;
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
        let params = AshfoxGlassParams {
            tint_linear: Vec3::new(lin.red.max(0.01), lin.green.max(0.01), lin.blue.max(0.01)),
            emissive_linear: Vec3::new(base.emissive.red, base.emissive.green, base.emissive.blue),
            roughness: GLASS_ROUGHNESS as f32,
            ..Default::default()
        };
        let handle = glass_materials.add(AshfoxGlassMaterial {
            base: AshfoxAirMaterial {
                base,
                extension: Default::default(),
            },
            extension: AshfoxGlassExtension { params },
        });
        self.glass_materials.insert(
            cache_key,
            CachedSurface {
                handle: handle.clone(),
                base_emissive,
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
        emission: Option<EmissionOnly>,
        stats: &mut AshfoxLookRenderStats,
        build: impl FnOnce() -> Option<StandardMaterial>,
    ) -> Option<Handle<AshfoxWetMaterial>> {
        if let Some(handle) = self.wet_materials.get(&cache_key) {
            stats.materials_reused += 1;
            return Some(handle.clone());
        }
        let mut base = build()?;
        base.emissive_exposure_weight = 1.;
        calibrate_standard_material(&mut base);
        let mut layers = crate::wet_material::AshfoxLayerParams::default();
        if let Some(only) = emission {
            // A switch can cut these faces from the depth and shadow passes as well.
            if base.alpha_mode == AlphaMode::Opaque {
                base.alpha_mode = AlphaMode::Mask(0.);
            }
            layers.emission_gain = only.gain;
        }
        let mut params = AshfoxWetParams::default();
        params.apply_state(plan, wet, 0.0);
        let handle = wet_materials.add(AshfoxWetMaterial {
            base,
            extension: AshfoxWetExtension {
                params,
                layers,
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
        )
    }

    /// Move existing scene materials to a newly bound array without replacing mesh handles.
    pub fn rebind_array(&mut self, old: AssetId<Image>, new: AssetId<Image>) {
        let mut moved = Vec::new();
        self.wet_materials.retain(|key, handle| {
            if let MaterialCacheKey::Layered(world, look) = key
                && look.array == old
            {
                let mut look = look.clone();
                look.array = new;
                moved.push((
                    MaterialCacheKey::Layered(world.clone(), look),
                    handle.clone(),
                ));
                return false;
            }
            true
        });
        self.wet_materials.extend(moved);
    }

    fn release_materials_for_key(
        &mut self,
        key: &AssetKey,
        array: Option<AssetId<Image>>,
        stats: &mut AshfoxLookRenderStats,
    ) {
        let mut removed = 0;
        self.wet_materials.retain(|sk, _| {
            if sk.key() == key
                && array.is_none_or(
                    |id| matches!(sk,MaterialCacheKey::Layered(_,look) if look.array==id),
                )
            {
                removed += 1;
                false
            } else {
                true
            }
        });
        if array.is_some() {
            stats.materials_removed += removed;
            return;
        }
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
        removed += self.blended.len();
        self.blended.retain(|ck, _| ck.key() != key);
        removed -= self.blended.len();
        self.glass_materials.retain(|gk, _| {
            if gk.key() == key {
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
        let build = || build_sky_cubemap_images(sky, 64, 16);
        let maps = self
            .sky_cubemaps
            .entry(key.clone())
            .and_modify(|maps| {
                if maps.revision != plan.revision {
                    let (diffuse, specular) = build();
                    maps.pending = Mutex::new(diffuse.data.zip(specular.data));
                    maps.revision = plan.revision;
                }
            })
            .or_insert_with(|| {
                let (diffuse, specular) = build();
                SkyCubemaps {
                    diffuse: images.add(diffuse),
                    specular: images.add(specular),
                    revision: plan.revision,
                    pending: Mutex::default(),
                }
            });
        (maps.diffuse.clone(), maps.specular.clone())
    }
}

/// Writes a newer sky into the textures that cameras already hold. A new image is dropped from
/// the light probes until its upload, and Bevy's upload into an existing texture stops at the
/// first mip.
fn upload_sky_cubemaps(
    cache: Extract<Res<AshfoxMaterialCache>>,
    images: Res<RenderAssets<GpuImage>>,
    queue: Res<RenderQueue>,
) {
    for maps in cache.sky_cubemaps.values() {
        let (Some(diffuse), Some(specular)) =
            (images.get(&maps.diffuse), images.get(&maps.specular))
        else {
            continue;
        };
        if let Some((d, s)) = maps.pending.lock().unwrap().take() {
            write_sky_cubemap(&queue, &diffuse.texture, &d);
            write_sky_cubemap(&queue, &specular.texture, &s);
        }
    }
}

fn scale_emissive(base: LinearRgba, gain: f32) -> LinearRgba {
    if gain <= 0.0 || (base.red == 0.0 && base.green == 0.0 && base.blue == 0.0) {
        LinearRgba::BLACK
    } else {
        LinearRgba::new(base.red * gain, base.green * gain, base.blue * gain, 1.0)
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
            cache.get_or_insert_gltf(
                key,
                h,
                gltf_materials,
                std_materials,
                plan.emissive.stage_gain,
                stats,
            )
        })
        .collect()
}

pub(crate) fn install_render_plugin(app: &mut App, manage_global_ambient: bool) {
    app.init_resource::<crate::interiors::RoomWrites>()
        .init_resource::<crate::interiors::RoomFields>();
    install_post_plugin(app);
    if app.get_sub_app(RenderApp).is_some() && !app.is_plugin_added::<SmaaPlugin>() {
        app.add_plugins(SmaaPlugin);
    }
    app.add_observer(
        |added: On<bevy::ecs::lifecycle::Add<AshfoxLookCamera>>, mut commands: Commands| {
            commands.entity(added.entity).insert((
                Tonemapping::None,
                DebandDither::Disabled,
                // Keep the mesh and prepass keys stable as room exposure changes.
                Msaa::Off,
            ));
        },
    );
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
    if !app.world().contains_resource::<Assets<AshfoxAirMaterial>>() {
        app.init_asset::<AshfoxAirMaterial>();
    }
    let water = WATER_EXT_SHADER_HANDLE.clone();
    let glass = GLASS_EXT_SHADER_HANDLE.clone();
    let wet = WET_EXT_SHADER_HANDLE.clone();
    app.insert_resource(AshfoxLookShaders { water, glass, wet })
        .insert_resource(LookRenderConfig {
            manage_global_ambient,
        })
        .init_resource::<crate::impact_lights::PointPools>()
        .init_resource::<AshfoxMaterialCache>()
        .init_resource::<AshfoxLookDiagnostics>()
        .init_resource::<AshfoxLookRenderStats>()
        .add_systems(
            Update,
            (
                sync_look_cameras,
                check_water_inputs,
                sync_look_suns,
                crate::impact_lights::sync_look_point_lights,
                sync_material_emissive,
                sync_water_meshes.run_if(bevy::prelude::resource_changed::<AshfoxLookRegistry>),
                sync_water_materials.after(sync_water_meshes),
                sync_glass_materials.run_if(bevy::prelude::resource_changed::<AshfoxLookRegistry>),
                sync_sky_time.after(sync_look_cameras),
            )
                .in_set(AshfoxSet::LookBind),
        )
        .add_systems(
            bevy::app::PostUpdate,
            sync_occlusion.after(VisibilitySystems::CheckVisibility),
        )
        .add_systems(
            bevy::app::PostUpdate,
            crate::impact_lights::remove_self_casters
                .after(bevy::light::SimulationLightSystems::CheckLightVisibility),
        )
        .add_systems(
            bevy::app::PostUpdate,
            (sync_wet_materials, sync_camera_medium)
                .in_set(crate::interiors::SyncRoomFields)
                .after(bevy::transform::TransformSystems::Propagate)
                .before(bevy::asset::AssetEventSystems),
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
            (&crate::post::AIR_SHADER, crate::post::standard_shader),
            (&WET_EXT_SHADER_HANDLE, build_wet_extension_shader),
            (
                &crate::wet_material::FLORA_VERTEX,
                crate::wet_material::build_flora_vertex,
            ),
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
    app.sub_app_mut(RenderApp).add_systems(
        bevy::render::ExtractSchedule,
        (crate::interiors::upload_rooms, upload_sky_cubemaps),
    );
    register_material_plugin::<AshfoxWaterMaterial>(app);
    register_material_plugin::<AshfoxGlassMaterial>(app);
    register_material_plugin::<AshfoxAirMaterial>(app);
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
        Option<&mut bevy::camera::Camera3d>,
    )>,
    mut commands: Commands,
) {
    let mut managed_any = false;
    for (entity, marker, last_binding, env_maps, cam_opt, camera_3d) in &mut cameras {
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
        if let Some(mut camera) = camera_3d {
            use bevy::render::render_resource::TextureUsages;
            let usage = TextureUsages::from(camera.depth_texture_usages);
            if !usage.contains(TextureUsages::TEXTURE_BINDING) {
                camera.depth_texture_usages = (usage | TextureUsages::TEXTURE_BINDING).into();
            }
        }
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
                view_params: Vec4::new(0.0, plan.fog.clear_air_m, 1.0, 1.0),
                planet: s.planet.uniforms(),
                sky_sun_dir: Vec4::new(s.sun_dir[0], s.sun_dir[1], s.sun_dir[2], s.mie_halo),
                direct_normal: Vec3::from_array(s.direct_normal).extend(0.),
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
                sky_mean: Vec4::new(
                    s.diffuse_mean[0],
                    s.diffuse_mean[1],
                    s.diffuse_mean[2],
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
            // Bevy PBR has already applied view.exposure to the HDR attachment.
            let preset = plan.quality.sampling.settings().reconstruction;
            let quality_level = plan.quality.gi.settings().occlusion;
            cmd.insert((
                Smaa { preset },
                ScreenSpaceAmbientOcclusion {
                    quality_level,
                    radius: 0.38,
                    ..Default::default()
                },
            ));
            let bloom = plan.quality.bloom;
            if bloom.energy > 0. {
                let knee = bloom.knee.max(0.);
                let threshold = (bloom.onset.max(0.) + knee).min(f32::MAX);
                cmd.insert(Bloom {
                    intensity: bloom.energy,
                    max_mip_dimension: plan.quality.post.settings().bloom_size,
                    low_frequency_boost: 0.,
                    prefilter: BloomPrefilter {
                        threshold,
                        threshold_softness: if threshold > 0. {
                            knee.min(threshold) / threshold
                        } else {
                            0.
                        },
                    },
                    composite_mode: BloomCompositeMode::Additive,
                    ..Default::default()
                });
            } else {
                cmd.remove::<Bloom>();
            }
            cmd.remove::<(DistanceFog, Atmosphere, AtmosphereEnvironmentMapLight)>()
                .insert((
                    Exposure {
                        ev100: plan.exposure.ev100,
                    },
                    tonemapping,
                    DepthPrepass,
                    fog_settings,
                ))
                // One copy of the opaque scene for water to read; water samples it sharp, so no
                // blur taps run and the lowest quality is enough. A host's own setting stays.
                .insert_if_new(ScreenSpaceTransmission {
                    steps: 1,
                    quality: ScreenSpaceTransmissionQuality::Low,
                });
        }
        cmd.insert(binding);
        cmd.remove::<crate::post::SkyProbe>();
        // Single exclusive source of diffuse/specular environment energy.
        match plan.environment.source {
            EnvironmentEnergySource::AtmosphereIbl { .. } => {
                let (diffuse_map, specular_map) =
                    cache.ensure_sky_cubemaps(&marker.key, plan, &sky, &mut images);
                cmd.insert(crate::post::SkyProbe(specular_map.clone()))
                    .remove::<AtmosphereEnvironmentMapLight>()
                    .insert(EnvironmentMapLight {
                        diffuse_map,
                        specular_map,
                        intensity: 1.,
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

// Hosts can change the prepass or indirect drawing without changing the look revision.
type OcclusionInputs = (
    Entity,
    &'static VisibleEntities,
    &'static Msaa,
    Has<bevy::camera::Camera3d>,
    Has<DepthPrepass>,
    Has<DeferredPrepass>,
    Has<NoIndirectDrawing>,
    Has<OcclusionCulling>,
);

fn sync_occlusion(
    cameras: Query<OcclusionInputs, With<LastCameraBinding>>,
    mut commands: Commands,
) {
    // Reserve the fixed pyramid and late prepass for at least four 64-mesh
    // workgroups. Bevy checks device support during camera extraction.
    let meshes = std::any::TypeId::of::<bevy::mesh::Mesh3d>();
    for (entity, visible, msaa, scene, depth, deferred, direct, enabled) in &cameras {
        let eligible = scene
            && depth
            && !deferred
            && !direct
            && *msaa == Msaa::Off
            && visible.len(meshes) >= 256;
        if eligible && !enabled {
            commands.entity(entity).insert(OcclusionCulling);
        } else if !eligible && enabled {
            commands.entity(entity).remove::<OcclusionCulling>();
        }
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
            apply_gain_if_changed(
                entry,
                plan.emissive.stage_gain,
                &mut std_materials,
                &mut stats,
            );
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

// Probe after transform propagation so a cut or a parent crossing the surface
// changes the participating medium on the same frame.
fn sync_camera_medium(
    registry: Res<AshfoxLookRegistry>,
    mut cameras: Query<(
        &mut CameraMedium,
        &AshfoxLookCamera,
        Option<&Observation>,
        &mut AshfoxAerialAgxSettings,
    )>,
) {
    for (mut medium, camera, sample, mut air) in &mut cameras {
        *medium = CameraMedium::default();
        let Some(plan) = registry.get(&camera.key) else {
            continue;
        };
        let openness = sample.map_or(1., |s| s.room.openness as f32);
        air.fog_params.x = plan.fog.density * openness;
        air.fog_params.w = plan.fog.mist_density * openness;
        air.sky_zenith.w = plan.sky.rain_haze * openness;
        if let Some(body) = sample
            .and_then(|s| s.body)
            .and_then(|id| plan.water.get(id))
        {
            medium.extinction = Vec3::from_array(body.extinction_per_meter).extend(1.);
            medium.albedo = Vec3::from_array(body.scatter_albedo);
            medium.emission = Vec3::from_array(body.emission);
            medium.sky = sample.map_or(1., |s| s.field.sky as f32);
        }
    }
}

fn sync_water_meshes(
    registry: Res<AshfoxLookRegistry>,
    mut meshes: Query<(
        Entity,
        &mut WaterMesh,
        Has<MeshMaterial3d<AshfoxWaterMaterial>>,
    )>,
    mut cache: ResMut<AshfoxMaterialCache>,
    mut materials: ResMut<Assets<AshfoxWaterMaterial>>,
    mut stats: ResMut<AshfoxLookRenderStats>,
    mut diagnostics: ResMut<AshfoxLookDiagnostics>,
    mut commands: Commands,
) {
    for (entity, mut mesh, bound) in &mut meshes {
        cache.bind_water(
            WaterBinding {
                entity: commands.entity(entity),
                mesh: &mut mesh,
                bound,
            },
            &mut materials,
            &registry,
            &mut stats,
            &mut diagnostics,
        );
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

    for (ck, handle) in &cache.water_materials {
        let Some((plan, index)) = ck.resolve(&registry) else {
            continue;
        };
        if let Some(mut mat) = water_materials.get_mut(handle) {
            let wet = wetness
                .as_deref()
                .copied()
                .unwrap_or_else(|| AshfoxWetnessState::from_plan(plan));
            let params = &mut mat.extension.params;
            params.apply_plan(plan, t, wet.rain_intensity);
            params.ripple_rate = wet.ripple_rate;
            params.ripple_phase = t * wet.ripple_rate;
            mat.base.perceptual_roughness = params.bodies[index].roughness;
        }
    }
}

fn sync_glass_materials(
    registry: Res<AshfoxLookRegistry>,
    mut glass_materials: ResMut<Assets<AshfoxGlassMaterial>>,
    mut blended: ResMut<Assets<AshfoxAirMaterial>>,
    cache: Res<AshfoxMaterialCache>,
) {
    for (ck, entry) in &cache.blended {
        if let Some(plan) = registry.get(ck.key())
            && let Some(mut mat) = blended.get_mut(&entry.handle)
        {
            mat.base.emissive = scale_emissive(entry.base_emissive, plan.emissive.stage_gain);
        }
    }
    for (ck, entry) in &cache.glass_materials {
        let Some(plan) = registry.get(ck.key()) else {
            continue;
        };
        if let Some(mut mat) = glass_materials.get_mut(&entry.handle) {
            let em = scale_emissive(entry.base_emissive, plan.emissive.stage_gain);
            mat.base.base.emissive = em;
            mat.extension.params.emissive_linear = Vec3::new(em.red, em.green, em.blue);
        }
    }
}

fn sync_wet_materials(
    mut rooms: crate::interiors::RoomBindings,
    registry: Res<AshfoxLookRegistry>,
    time: Option<Res<Time>>,
    wetness: Option<Res<AshfoxWetnessState>>,
    mut wet_materials: ResMut<Assets<AshfoxWetMaterial>>,
    cache: Res<AshfoxMaterialCache>,
) {
    let t = time.as_ref().map_or(0.0, |t| t.elapsed_secs());
    rooms.sync(&registry, time.as_deref());
    for (ck, handle) in &cache.wet_materials {
        let Some(plan) = registry.get(ck.key()) else {
            continue;
        };
        if let Some(mut mat) = wet_materials.get_mut(handle) {
            let wet = wetness
                .as_deref()
                .copied()
                .unwrap_or_else(|| AshfoxWetnessState::from_plan(plan));
            let current = &mat.extension;
            let mut params = current.params;
            params.apply_state(plan, wet, if wet.rain_intensity > 0. { t } else { 0. });
            let gain = plan.emissive.stage_gain;
            let (end, image) = rooms.fields.binding(ck.key());
            // Dereferencing AssetMut mutably queues a full material rebuild, including layer tables.
            if current.params != params
                || current.layers.glow_gain != gain
                || current.layers.room_end != end
                || current.rooms != image
            {
                let extension = &mut mat.extension;
                extension.params = params;
                extension.layers.glow_gain = gain;
                extension.layers.room_end = end;
                extension.rooms = image;
            }
        }
    }
}

#[allow(clippy::too_many_arguments, clippy::type_complexity)]
fn on_world_instance_ready(
    ready: On<WorldInstanceReady>,
    registry: Res<AshfoxLookRegistry>,
    wetness: Option<Res<AshfoxWetnessState>>,
    roots: Query<
        (
            &AshfoxLookSceneRoot,
            Option<&AshfoxLayerArrays>,
            Option<&crate::interiors::RoomLighting>,
        ),
        With<WorldAssetRoot>,
    >,
    nodes: Query<(
        Option<&Children>,
        Option<&GltfExtras>,
        Option<&AshfoxGltfMaterialSource>,
        Option<&MeshMaterial3d<StandardMaterial>>,
        Option<&GltfMaterialExtras>,
    )>,
    gltf_materials: Res<Assets<GltfMaterial>>,
    mut std_materials: ResMut<Assets<StandardMaterial>>,
    mut water_materials: ResMut<Assets<AshfoxWaterMaterial>>,
    mut glass_materials: ResMut<Assets<AshfoxGlassMaterial>>,
    mut blended: ResMut<Assets<AshfoxAirMaterial>>,
    mut wet_materials: ResMut<Assets<AshfoxWetMaterial>>,
    mut cache: ResMut<AshfoxMaterialCache>,
    mut stats: ResMut<AshfoxLookRenderStats>,
    mut diagnostics: ResMut<AshfoxLookDiagnostics>,
    mut commands: Commands,
) {
    let Ok((root, arrays, building)) = roots.get(ready.entity) else {
        return;
    };
    let plan = registry.get(&root.key);
    if plan.is_some() {
        stats.readiness_events += 1;
    }
    let wet = wetness.map_or_else(
        || plan.map(AshfoxWetnessState::from_plan).unwrap_or_default(),
        |w| *w,
    );
    let mut stack = vec![(ready.entity, None, false, false)];
    while let Some((entity, parent_cast, parent_no_role, parent_vegetation)) = stack.pop() {
        let Ok((children, node_extra_opt, gltf_src_opt, mat_comp_opt, mat_extra_opt)) =
            nodes.get(entity)
        else {
            continue;
        };
        let (own_tier, own_cast, own_role) = parse_node_extras_flags(node_extra_opt);
        let eff_cast = own_cast.or(parent_cast);
        let eff_no_role = parent_no_role
            || own_role
                .as_deref()
                .is_some_and(|r| NO_SHADOW_ROLES.contains(&r));
        let vegetation = parent_vegetation
            || matches!(
                own_role.as_deref(),
                Some("leaf_block" | "flora_ground" | "scatter_solid")
            );
        if own_tier.is_some_and(|t| t >= 1) {
            commands
                .entity(entity)
                .insert((Visibility::Hidden, NotShadowCaster));
            // Skip material binding and descendants for hidden coarse LOD tiers.
            continue;
        }
        if let Some(children) = children {
            for &child in children.iter() {
                stack.push((child, eff_cast, eff_no_role, vegetation));
            }
        }
        let Some(plan) = plan else { continue };
        let gain = plan.emissive.stage_gain;
        let (ck, alpha, double_sided) = if let Some(src) = gltf_src_opt {
            let Some(m) = gltf_materials.get(&src.0) else {
                continue;
            };
            (
                MaterialCacheKey::Gltf(root.key.clone(), src.0.id()),
                m.alpha_mode,
                m.double_sided,
            )
        } else if let Some(src) = mat_comp_opt {
            let Some(m) = std_materials.get(&src.0) else {
                continue;
            };
            (
                MaterialCacheKey::Standard(root.key.clone(), src.0.id()),
                m.alpha_mode,
                m.double_sided,
            )
        } else {
            continue;
        };
        let Some(extras) = mat_extra_opt
            .map(|e| serde_json::from_str::<MaterialExtras>(&e.value))
            .transpose()
            .ok()
            .and_then(|e| e.unwrap_or_default().checked(alpha))
        else {
            commands
                .entity(entity)
                .remove::<MeshMaterial3d<StandardMaterial>>();
            continue;
        };
        let suppress_shadow = eff_cast == Some(false)
            || eff_no_role
            || matches!(alpha, AlphaMode::Blend | AlphaMode::Premultiplied);
        if suppress_shadow {
            commands.entity(entity).insert(NotShadowCaster);
        }
        if let Some(pane) =
            building.and_then(|b| b.backing(extras.ashfox_backing_room.as_deref()?, ready.entity))
        {
            let handle = blended.add(AshfoxAirMaterial {
                extension: Default::default(),
                base: StandardMaterial {
                    // Bevy multiplies emissive light by base alpha in the PBR pass.
                    // Composite that result once, before the glass.
                    base_color: Color::BLACK,
                    alpha_mode: AlphaMode::Premultiplied,
                    depth_bias: -1.,
                    reflectance: 0.,
                    emissive_exposure_weight: 1.,
                    ..Default::default()
                },
            });
            commands
                .entity(entity)
                .remove::<MeshMaterial3d<StandardMaterial>>()
                .insert((MeshMaterial3d(handle), AshfoxBoundMaterial, pane));
            continue;
        }
        let build = || match gltf_src_opt {
            Some(src) => gltf_materials
                .get(&src.0)
                .map(standard_material_from_gltf_material),
            None => mat_comp_opt.and_then(|m| std_materials.get(&m.0).cloned()),
        };
        match extras.surface(alpha, vegetation, arrays) {
            Surface::Layered(arrays, flora) => {
                if let Some(base) = build() {
                    let ck = MaterialCacheKey::Layered(
                        root.key.clone(),
                        layered_look(&base, arrays, flora),
                    );
                    let handle =
                        cache.get_or_insert_layered(ck, &mut wet_materials, &mut stats, || {
                            let mut params = AshfoxWetParams::default();
                            params.apply_state(plan, wet, 0.0);
                            layered_material(base, arrays, params, plan.emissive.stage_gain, flora)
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
            }
            Surface::Water(body_index) => {
                let key = WaterCacheKey {
                    world: root.key.clone(),
                    body_index,
                    surface: double_sided,
                };
                let mut target = commands.entity(entity);
                target.remove::<MeshMaterial3d<StandardMaterial>>();
                let pending = if body_index.is_some() && !cache.water_materials.contains_key(&key) {
                    build().map(Box::new)
                } else {
                    None
                };
                let mut mesh = WaterMesh { key, pending };
                cache.bind_water(
                    WaterBinding {
                        entity: target.reborrow(),
                        mesh: &mut mesh,
                        bound: false,
                    },
                    &mut water_materials,
                    &registry,
                    &mut stats,
                    &mut diagnostics,
                );
                target.insert(mesh);
            }
            Surface::Glass => {
                if let Some(h) =
                    cache.get_or_insert_glass(ck, &mut glass_materials, plan, &mut stats, build)
                {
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
            Surface::WetSolid(emission) => {
                if let Some(h) = cache.get_or_insert_wet(
                    ck,
                    &mut wet_materials,
                    plan,
                    wet,
                    emission,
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
            Surface::Standard
                if matches!(
                    alpha,
                    AlphaMode::Blend | AlphaMode::Premultiplied | AlphaMode::Add
                ) =>
            {
                let entry = match cache.blended.entry(ck) {
                    bevy::platform::collections::hash_map::Entry::Occupied(entry) => {
                        stats.materials_reused += 1;
                        entry.into_mut()
                    }
                    bevy::platform::collections::hash_map::Entry::Vacant(entry) => {
                        let Some(mut base) = build() else { continue };
                        base.emissive_exposure_weight = 1.;
                        calibrate_standard_material(&mut base);
                        let base_emissive = base.emissive;
                        base.emissive = scale_emissive(base_emissive, gain);
                        stats.materials_created += 1;
                        entry.insert(CachedSurface {
                            handle: blended.add(AshfoxAirMaterial {
                                base,
                                extension: Default::default(),
                            }),
                            base_emissive,
                        })
                    }
                };
                commands
                    .entity(entity)
                    .remove::<MeshMaterial3d<StandardMaterial>>()
                    .insert((MeshMaterial3d(entry.handle.clone()), AshfoxBoundMaterial));
            }
            Surface::Standard => {
                let handle = if let Some(src) = gltf_src_opt {
                    cache.get_or_insert_gltf(
                        &root.key,
                        &src.0,
                        &gltf_materials,
                        &mut std_materials,
                        gain,
                        &mut stats,
                    )
                } else {
                    mat_comp_opt.and_then(|src| {
                        cache.get_or_clone_standard(
                            &root.key,
                            &src.0,
                            &mut std_materials,
                            gain,
                            &mut stats,
                        )
                    })
                };
                if let Some(h) = handle {
                    commands
                        .entity(entity)
                        .insert((MeshMaterial3d(h), AshfoxBoundMaterial));
                }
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
    arrays: Query<&AshfoxLayerArrays>,
    mut cache: ResMut<AshfoxMaterialCache>,
    mut stats: ResMut<AshfoxLookRenderStats>,
) {
    if let Some(key) = take_last_key(removed.entity, &roots, |r| &r.key) {
        cache.release_materials_for_key(&key, None, &mut stats);
    } else if let Ok((_, root)) = roots.get(removed.entity)
        && let Ok(array) = arrays.get(removed.entity)
        && !roots.iter().any(|(id, other)| {
            id != removed.entity
                && other.key == root.key
                && arrays.get(id).is_ok_and(|a| a.base == array.base)
        })
    {
        cache.release_materials_for_key(&root.key, Some(array.base.id()), &mut stats);
    }
}

fn on_look_camera_removed(
    removed: On<Remove<AshfoxLookCamera>>,
    mut impacts: Query<&mut crate::impact_lights::AshfoxImpactLights>,
    cameras: Query<(Entity, &AshfoxLookCamera)>,
    mut cache: ResMut<AshfoxMaterialCache>,
    mut commands: Commands,
) {
    // Applied binding state belongs to one continuous marker attachment.
    commands
        .entity(removed.entity)
        .try_remove::<(LastCameraBinding, OcclusionCulling)>();
    if let Some(key) = take_last_key(removed.entity, &cameras, |c| &c.key) {
        cache.sky_cubemaps.remove(&key);
    }
    if let Ok(mut lights) = impacts.get_mut(removed.entity) {
        lights.unbind();
    }
}

fn on_look_sun_removed(removed: On<Remove<AshfoxLookSun>>, mut commands: Commands) {
    commands
        .entity(removed.entity)
        .try_remove::<LastAppliedRevision>();
}
