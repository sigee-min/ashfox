//! Optional visual bindings for Bevy 0.20.1 (`render` feature).
//!
//! Owns all `Visibility`, camera, light, atmosphere, tonemapping, glTF, and PBR
//! (`StandardMaterial`) dependencies. Never mutates shared host materials, cameras,
//! or lights outside an explicitly marked Ashfox instance.

use crate::glass_material::{
    AshfoxGlassExtension, AshfoxGlassMaterial, AshfoxGlassParams, GLASS_EXT_SHADER_HANDLE,
    build_glass_extension_shader,
};
use crate::materials::{
    GLASS_IOR, GLASS_PANE_ALPHA, GLASS_ROUGHNESS, WATER_IOR, bevy_reflectance_from_ior,
    calibrate_named_material,
};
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
use bevy::app::{App, Plugin, Update};
use bevy::asset::{AssetApp, AssetId, Assets, Handle};
use bevy::camera::{Exposure, visibility::Visibility};
use bevy::color::{Color, LinearRgba};
use bevy::core_pipeline::prepass::DepthPrepass;
use bevy::core_pipeline::tonemapping::Tonemapping;
use bevy::ecs::{
    component::Component,
    entity::Entity,
    hierarchy::Children,
    lifecycle::Remove,
    observer::On,
    query::With,
    resource::Resource,
    schedule::IntoScheduleConfigs,
    system::{Commands, Query, Res, ResMut},
};
use bevy::gltf::{Gltf, GltfMaterial, GltfMaterialName};
use bevy::image::Image;
use bevy::light::atmosphere::ScatteringMedium;
use bevy::light::{
    Atmosphere, AtmosphereEnvironmentMapLight, DirectionalLight, EnvironmentMapLight,
    GlobalAmbientLight,
};
use bevy::material::AlphaMode;
use bevy::math::{Quat, UVec2, Vec3};
use bevy::pbr::gltf::standard_material_from_gltf_material;
use bevy::pbr::{
    DistanceFog, FogFalloff, Material, MaterialPlugin, MeshMaterial3d, StandardMaterial,
};
use bevy::platform::collections::{HashMap, HashSet};
use bevy::render::RenderApp;
use bevy::render::erased_render_asset::ErasedRenderAssetPlugin;
use bevy::render::render_resource::Face;
use bevy::time::Time;
use bevy::transform::components::Transform;
use bevy::world_serialization::{WorldAssetRoot, WorldInstanceReady};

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
    /// New `ScatteringMedium` assets created.
    pub mediums_created: usize,
    /// Existing `ScatteringMedium` assets mutated after a plan change.
    pub mediums_updated: usize,
    /// Cached `ScatteringMedium` handles removed during cleanup.
    pub mediums_removed: usize,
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
}

impl MaterialCacheKey {
    fn key(&self) -> &AssetKey {
        match self {
            Self::Gltf(k, _) | Self::Standard(k, _) => k,
        }
    }
}

struct CachedGlass {
    handle: Handle<AshfoxGlassMaterial>,
    base_emissive: LinearRgba,
    unlit: bool,
}

/// Instance-scoped cache of owned `StandardMaterial`, `AshfoxWaterMaterial`,
/// `AshfoxGlassMaterial`, `AshfoxWetMaterial`, and `ScatteringMedium` handles.
#[derive(Resource, Default)]
pub struct AshfoxMaterialCache {
    materials: HashMap<MaterialCacheKey, CachedMaterial>,
    water_materials: HashMap<MaterialCacheKey, Handle<AshfoxWaterMaterial>>,
    glass_materials: HashMap<MaterialCacheKey, CachedGlass>,
    wet_materials: HashMap<MaterialCacheKey, Handle<AshfoxWetMaterial>>,
    owned_std_ids: HashSet<AssetId<StandardMaterial>>,
    mediums: HashMap<AssetKey, (Handle<ScatteringMedium>, u64)>,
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

    /// Returns the number of cached `ScatteringMedium` entries.
    pub fn medium_count(&self) -> usize {
        self.mediums.len()
    }

    /// Returns the cached `ScatteringMedium` handle for `key`, if any.
    pub fn medium_handle(&self, key: &AssetKey) -> Option<&Handle<ScatteringMedium>> {
        self.mediums.get(key).map(|(h, _)| h)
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

    fn get_or_insert_water(
        &mut self,
        cache_key: MaterialCacheKey,
        water_materials: &mut Assets<AshfoxWaterMaterial>,
        plan: &AshfoxLookPlan,
        name: &str,
        stats: &mut AshfoxLookRenderStats,
        build: impl FnOnce() -> Option<StandardMaterial>,
    ) -> Option<Handle<AshfoxWaterMaterial>> {
        if let Some(handle) = self.water_materials.get(&cache_key) {
            stats.materials_reused += 1;
            return Some(handle.clone());
        }
        let mut base = build()?;
        base.normal_map_texture = None;
        base.metallic = 0.0;
        base.ior = WATER_IOR as f32;
        base.perceptual_roughness = base.perceptual_roughness.min(0.06);
        base.alpha_mode = AlphaMode::Blend;
        base.double_sided = name == "world_water";
        base.cull_mode = if name == "world_water" {
            None
        } else {
            Some(Face::Back)
        };
        let mut params = AshfoxWaterParams::default();
        params.apply_plan(plan, 0.0, 0.0);
        let handle = water_materials.add(AshfoxWaterMaterial {
            base,
            extension: AshfoxWaterExtension { params },
        });
        self.water_materials.insert(cache_key, handle.clone());
        stats.materials_created += 1;
        Some(handle)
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
            extension: AshfoxWetExtension { params },
        });
        self.wet_materials.insert(cache_key, handle.clone());
        stats.materials_created += 1;
        Some(handle)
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
            if wk.key() == key {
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

    fn ensure_medium(
        &mut self,
        key: &AssetKey,
        plan: &AshfoxLookPlan,
        mediums: &mut Assets<ScatteringMedium>,
        stats: &mut AshfoxLookRenderStats,
    ) -> Handle<ScatteringMedium> {
        let make = || {
            ScatteringMedium::earth(256, 256)
                .with_density_multiplier(plan.atmosphere.scattering_density_scale)
        };
        if let Some((handle, rev)) = self.mediums.get_mut(key) {
            if *rev != plan.revision {
                let _ = mediums.insert(handle.id(), make());
                *rev = plan.revision;
                stats.mediums_updated += 1;
            }
            return handle.clone();
        }
        let handle = mediums.add(make());
        self.mediums
            .insert(key.clone(), (handle.clone(), plan.revision));
        stats.mediums_created += 1;
        handle
    }
}

fn scale_emissive(base: LinearRgba, gain: f32) -> LinearRgba {
    if gain <= 0.0 || (base.red == 0.0 && base.green == 0.0 && base.blue == 0.0) {
        LinearRgba::BLACK
    } else {
        LinearRgba::rgb(base.red * gain, base.green * gain, base.blue * gain)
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
    if !app.world().contains_resource::<Assets<ScatteringMedium>>() {
        app.init_asset::<ScatteringMedium>();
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
                sync_look_suns,
                sync_material_emissive,
                sync_water_materials,
                sync_glass_materials,
                sync_wet_materials,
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

#[allow(clippy::too_many_arguments)]
fn sync_look_cameras(
    registry: Res<AshfoxLookRegistry>,
    config: Res<LookRenderConfig>,
    mut mediums: ResMut<Assets<ScatteringMedium>>,
    mut cache: ResMut<AshfoxMaterialCache>,
    mut diagnostics: ResMut<AshfoxLookDiagnostics>,
    mut stats: ResMut<AshfoxLookRenderStats>,
    cameras: Query<(
        Entity,
        &AshfoxLookCamera,
        Option<&LastCameraBinding>,
        Option<&AshfoxLookEnvironmentMaps>,
    )>,
    mut commands: Commands,
) {
    let mut managed_any = false;
    for (entity, marker, last_binding, env_maps) in &cameras {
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
        if !plan_unchanged {
            let medium = cache.ensure_medium(&marker.key, plan, &mut mediums, &mut stats);
            let atmo = Atmosphere {
                inner_radius: plan.atmosphere.inner_radius_m,
                outer_radius: plan.atmosphere.outer_radius_m,
                ground_albedo: plan.atmosphere.ground_albedo,
                medium,
            };
            let tonemapping = match plan.tonemapping {
                TonemappingPlan::AcesFitted => Tonemapping::AcesFitted,
            };
            cmd.insert((
                atmo,
                DepthPrepass,
                Exposure {
                    ev100: plan.exposure.ev100,
                },
                tonemapping,
            ));
            if plan.fog.enabled {
                let [r, g, b] = plan.fog.color_linear;
                cmd.insert(DistanceFog {
                    color: Color::linear_rgb(r, g, b),
                    directional_light_color: Color::NONE,
                    directional_light_exponent: 8.0,
                    falloff: FogFalloff::Exponential {
                        density: plan.fog.density,
                    },
                });
            } else {
                cmd.remove::<DistanceFog>();
            }
        }
        cmd.insert(binding);
        // Single exclusive source of diffuse/specular environment energy.
        match plan.environment.source {
            EnvironmentEnergySource::AtmosphereIbl { size } => {
                cmd.remove::<EnvironmentMapLight>()
                    .insert(AtmosphereEnvironmentMapLight {
                        intensity: plan.environment.intensity_cd_m2,
                        affects_lightmapped_mesh_diffuse: false,
                        size: UVec2::splat(size),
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
        let Some(plan) = registry.get(ck.key()) else {
            continue;
        };
        if let Some(mut mat) = water_materials.get_mut(handle) {
            mat.extension.params.apply_plan(plan, t, rain);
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
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn on_world_instance_ready(
    ready: On<WorldInstanceReady>,
    registry: Res<AshfoxLookRegistry>,
    wetness: Option<Res<AshfoxWetnessState>>,
    roots: Query<&AshfoxLookSceneRoot, With<WorldAssetRoot>>,
    children_q: Query<&Children>,
    gltf_sources: Query<&AshfoxGltfMaterialSource>,
    mat_names: Query<&GltfMaterialName>,
    std_meshes: Query<&MeshMaterial3d<StandardMaterial>>,
    gltf_materials: Res<Assets<GltfMaterial>>,
    mut std_materials: ResMut<Assets<StandardMaterial>>,
    mut water_materials: ResMut<Assets<AshfoxWaterMaterial>>,
    mut glass_materials: ResMut<Assets<AshfoxGlassMaterial>>,
    mut wet_materials: ResMut<Assets<AshfoxWetMaterial>>,
    mut cache: ResMut<AshfoxMaterialCache>,
    mut stats: ResMut<AshfoxLookRenderStats>,
    mut commands: Commands,
) {
    let Ok(root) = roots.get(ready.entity) else {
        return;
    };
    let Some(plan) = registry.get(&root.key) else {
        return;
    };
    stats.readiness_events += 1;
    let gain = plan.emissive.stage_gain;
    let wet = wetness.map_or_else(AshfoxWetnessState::default, |w| *w);
    let mut stack = vec![ready.entity];
    while let Some(entity) = stack.pop() {
        let mat_name = mat_names.get(entity).map(|n| n.0.as_str()).unwrap_or("");
        if let Ok(src) = gltf_sources.get(entity) {
            let alpha = gltf_materials
                .get(&src.0)
                .map_or(AlphaMode::Opaque, |g| g.alpha_mode);
            let cls = classify_surface_class(mat_name, alpha);
            let ck = MaterialCacheKey::Gltf(root.key.clone(), src.0.id());
            let build = || {
                gltf_materials
                    .get(&src.0)
                    .map(standard_material_from_gltf_material)
            };
            match cls {
                AshfoxSurfaceClass::Water => {
                    if let Some(h) = cache.get_or_insert_water(
                        ck,
                        &mut water_materials,
                        plan,
                        mat_name,
                        &mut stats,
                        build,
                    ) {
                        commands
                            .entity(entity)
                            .remove::<MeshMaterial3d<StandardMaterial>>()
                            .insert((
                                MeshMaterial3d(h),
                                AshfoxBoundWaterMaterial {
                                    key: root.key.clone(),
                                },
                            ));
                    }
                }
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
        } else if let Ok(mat_comp) = std_meshes.get(entity) {
            let alpha = std_materials
                .get(&mat_comp.0)
                .map_or(AlphaMode::Opaque, |m| m.alpha_mode);
            let cls = classify_surface_class(mat_name, alpha);
            let ck = MaterialCacheKey::Standard(root.key.clone(), mat_comp.0.id());
            let build = || std_materials.get(&mat_comp.0).cloned();
            match cls {
                AshfoxSurfaceClass::Water => {
                    if let Some(h) = cache.get_or_insert_water(
                        ck,
                        &mut water_materials,
                        plan,
                        mat_name,
                        &mut stats,
                        build,
                    ) {
                        commands
                            .entity(entity)
                            .remove::<MeshMaterial3d<StandardMaterial>>()
                            .insert((
                                MeshMaterial3d(h),
                                AshfoxBoundWaterMaterial {
                                    key: root.key.clone(),
                                },
                            ));
                    }
                }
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
                    ) && h.id() != mat_comp.0.id()
                    {
                        commands
                            .entity(entity)
                            .insert((MeshMaterial3d(h), AshfoxBoundMaterial));
                    }
                }
            }
        }
        if let Ok(children) = children_q.get(entity) {
            stack.extend(children.iter().copied());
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
    mut stats: ResMut<AshfoxLookRenderStats>,
    mut commands: Commands,
) {
    // Applied binding state belongs to one continuous marker attachment.
    commands
        .entity(removed.entity)
        .try_remove::<LastCameraBinding>();
    if let Some(key) = take_last_key(removed.entity, &cameras, |c| &c.key)
        && cache.mediums.remove(&key).is_some()
    {
        stats.mediums_removed += 1;
    }
}

fn on_look_sun_removed(removed: On<Remove<AshfoxLookSun>>, mut commands: Commands) {
    commands
        .entity(removed.entity)
        .try_remove::<LastAppliedRevision>();
}
