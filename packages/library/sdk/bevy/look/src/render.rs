//! Optional visual bindings for Bevy 0.20.1 (`render` feature).
//!
//! Owns all `Visibility`, camera, light, atmosphere, tonemapping, glTF, and PBR
//! (`StandardMaterial`) dependencies. Never mutates shared host materials, cameras,
//! or lights outside an explicitly marked Ashfox instance.

use crate::{
    AshfoxLookPlan, AshfoxLookRegistry, EnvironmentEnergySource, LookDiagnostic, TonemappingPlan,
};
use ashfox_bevy_foundation::{AshfoxSet, AssetKey};
use bevy::app::{App, Update};
use bevy::asset::{AssetApp, AssetId, Assets, Handle};
use bevy::camera::Exposure;
use bevy::camera::visibility::Visibility;
use bevy::color::{Color, LinearRgba};
use bevy::core_pipeline::tonemapping::Tonemapping;
use bevy::ecs::component::Component;
use bevy::ecs::entity::Entity;
use bevy::ecs::hierarchy::Children;
use bevy::ecs::lifecycle::Remove;
use bevy::ecs::observer::On;
use bevy::ecs::query::With;
use bevy::ecs::resource::Resource;
use bevy::ecs::schedule::IntoScheduleConfigs;
use bevy::ecs::system::{Commands, Query, Res, ResMut};
use bevy::gltf::{Gltf, GltfMaterial};
use bevy::image::Image;
use bevy::light::atmosphere::ScatteringMedium;
use bevy::light::{
    Atmosphere, AtmosphereEnvironmentMapLight, DirectionalLight, EnvironmentMapLight,
    GlobalAmbientLight,
};
use bevy::math::{Quat, UVec2, Vec3};
use bevy::pbr::gltf::standard_material_from_gltf_material;
use bevy::pbr::{DistanceFog, FogFalloff, MeshMaterial3d, StandardMaterial};
use bevy::platform::collections::{HashMap, HashSet};
use bevy::transform::components::Transform;
use bevy::world_serialization::{WorldAssetRoot, WorldInstanceReady};

/// Marks a camera owned by an Ashfox world instance.
///
/// Cameras without this component are never modified by `AshfoxLookPlugin`.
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
///
/// Lights without this component are never modified by `AshfoxLookPlugin`.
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

/// References a native [`GltfMaterial`] to convert and bind as an instance-owned
/// [`StandardMaterial`] when its owning `WorldInstanceReady` fires.
#[derive(Component, Debug, Clone)]
pub struct AshfoxGltfMaterialSource(pub Handle<GltfMaterial>);

/// Marker applied to mesh entities whose [`MeshMaterial3d<StandardMaterial>`] is
/// owned and cached by Ashfox.
#[derive(Component, Debug, Clone, Copy)]
pub struct AshfoxBoundMaterial;

#[derive(Component, Debug, Clone, Copy)]
struct LastAppliedRevision(u64);

#[derive(Resource, Default)]
struct LookRenderConfig {
    manage_global_ambient: bool,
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

/// Instance-scoped cache of owned `StandardMaterial` and `ScatteringMedium` handles.
#[derive(Resource, Default)]
pub struct AshfoxMaterialCache {
    materials: HashMap<MaterialCacheKey, CachedMaterial>,
    owned_std_ids: HashSet<AssetId<StandardMaterial>>,
    mediums: HashMap<AssetKey, (Handle<ScatteringMedium>, u64)>,
}

impl AshfoxMaterialCache {
    /// Returns the number of cached `StandardMaterial` entries.
    pub fn material_count(&self) -> usize {
        self.materials.len()
    }

    /// Returns the number of cached `ScatteringMedium` entries.
    pub fn medium_count(&self) -> usize {
        self.mediums.len()
    }

    /// Returns the cached `ScatteringMedium` handle for `key`, if any.
    pub fn medium_handle(&self, key: &AssetKey) -> Option<&Handle<ScatteringMedium>> {
        self.mediums.get(key).map(|(h, _)| h)
    }

    fn get_or_insert_gltf(
        &mut self,
        key: &AssetKey,
        src_handle: &Handle<GltfMaterial>,
        gltf_materials: &Assets<GltfMaterial>,
        std_materials: &mut Assets<StandardMaterial>,
        plan: &AshfoxLookPlan,
        stats: &mut AshfoxLookRenderStats,
    ) -> Option<Handle<StandardMaterial>> {
        let cache_key = MaterialCacheKey::Gltf(key.clone(), src_handle.id());
        if let Some(entry) = self.materials.get_mut(&cache_key) {
            stats.materials_reused += 1;
            apply_gain_if_changed(entry, plan.emissive.stage_gain, std_materials, stats);
            return Some(entry.handle.clone());
        }
        let gltf_mat = gltf_materials.get(src_handle)?;
        let mut std_mat = standard_material_from_gltf_material(gltf_mat);
        let base_emissive = std_mat.emissive;
        std_mat.emissive = scale_emissive(base_emissive, plan.emissive.stage_gain);
        let handle = std_materials.add(std_mat);
        self.owned_std_ids.insert(handle.id());
        self.materials.insert(
            cache_key,
            CachedMaterial {
                handle: handle.clone(),
                base_emissive,
                last_gain: plan.emissive.stage_gain,
            },
        );
        stats.materials_created += 1;
        Some(handle)
    }

    fn get_or_clone_standard(
        &mut self,
        key: &AssetKey,
        src_handle: &Handle<StandardMaterial>,
        std_materials: &mut Assets<StandardMaterial>,
        plan: &AshfoxLookPlan,
        stats: &mut AshfoxLookRenderStats,
    ) -> Option<Handle<StandardMaterial>> {
        if self.owned_std_ids.contains(&src_handle.id()) {
            // Already owned by Ashfox; update only if gain changed without duplicating.
            stats.materials_reused += 1;
            for entry in self.materials.values_mut() {
                if entry.handle.id() == src_handle.id() {
                    apply_gain_if_changed(entry, plan.emissive.stage_gain, std_materials, stats);
                    break;
                }
            }
            return Some(src_handle.clone());
        }
        let cache_key = MaterialCacheKey::Standard(key.clone(), src_handle.id());
        if let Some(entry) = self.materials.get_mut(&cache_key) {
            stats.materials_reused += 1;
            apply_gain_if_changed(entry, plan.emissive.stage_gain, std_materials, stats);
            return Some(entry.handle.clone());
        }
        // Clone instead of mutating shared host material assets.
        let mut cloned = std_materials.get(src_handle)?.clone();
        let base_emissive = cloned.emissive;
        cloned.emissive = scale_emissive(base_emissive, plan.emissive.stage_gain);
        let handle = std_materials.add(cloned);
        self.owned_std_ids.insert(handle.id());
        self.materials.insert(
            cache_key,
            CachedMaterial {
                handle: handle.clone(),
                base_emissive,
                last_gain: plan.emissive.stage_gain,
            },
        );
        stats.materials_created += 1;
        Some(handle)
    }

    fn update_gain_for_key(
        &mut self,
        key: &AssetKey,
        stage_gain: f32,
        std_materials: &mut Assets<StandardMaterial>,
        stats: &mut AshfoxLookRenderStats,
    ) {
        for (ck, entry) in &mut self.materials {
            if ck.key() == key {
                apply_gain_if_changed(entry, stage_gain, std_materials, stats);
            }
        }
    }

    fn release_materials_for_key(
        &mut self,
        key: &AssetKey,
        stats: &mut AshfoxLookRenderStats,
    ) -> usize {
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
        stats.materials_removed += removed;
        removed
    }

    fn release_medium_for_key(
        &mut self,
        key: &AssetKey,
        stats: &mut AshfoxLookRenderStats,
    ) -> bool {
        if self.mediums.remove(key).is_some() {
            stats.mediums_removed += 1;
            true
        } else {
            false
        }
    }

    fn ensure_medium(
        &mut self,
        key: &AssetKey,
        plan: &AshfoxLookPlan,
        mediums: &mut Assets<ScatteringMedium>,
        stats: &mut AshfoxLookRenderStats,
    ) -> Handle<ScatteringMedium> {
        if let Some((handle, rev)) = self.mediums.get_mut(key) {
            if *rev != plan.revision {
                let updated = ScatteringMedium::earth(256, 256)
                    .with_density_multiplier(plan.atmosphere.scattering_density_scale);
                let _ = mediums.insert(handle.id(), updated);
                *rev = plan.revision;
                stats.mediums_updated += 1;
            }
            return handle.clone();
        }
        let handle = mediums.add(
            ScatteringMedium::earth(256, 256)
                .with_density_multiplier(plan.atmosphere.scattering_density_scale),
        );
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

/// Converts every material inside a loaded [`Gltf`] asset into cached, instance-owned
/// [`StandardMaterial`] handles using Bevy's native `standard_material_from_gltf_material`.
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
            cache.get_or_insert_gltf(key, h, gltf_materials, std_materials, plan, stats)
        })
        .collect()
}

pub(crate) fn install_render_plugin(app: &mut App, manage_global_ambient: bool) {
    app.init_asset::<StandardMaterial>()
        .init_asset::<ScatteringMedium>()
        .init_asset::<Image>()
        .init_asset::<GltfMaterial>()
        .init_asset::<Gltf>()
        .insert_resource(LookRenderConfig {
            manage_global_ambient,
        })
        .init_resource::<AshfoxMaterialCache>()
        .init_resource::<AshfoxLookDiagnostics>()
        .init_resource::<AshfoxLookRenderStats>()
        .add_systems(
            Update,
            (sync_look_cameras, sync_look_suns, sync_material_emissive).in_set(AshfoxSet::LookBind),
        )
        .add_observer(on_world_instance_ready)
        .add_observer(on_look_root_removed)
        .add_observer(on_look_camera_removed);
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
        Option<&LastAppliedRevision>,
        Option<&AshfoxLookEnvironmentMaps>,
    )>,
    mut commands: Commands,
) {
    let mut managed_any = false;
    for (entity, marker, last_rev, env_maps) in &cameras {
        let Some(plan) = registry.get(&marker.key) else {
            continue;
        };
        managed_any = true;
        if last_rev.is_some_and(|r| r.0 == plan.revision) {
            stats.skipped_unchanged += 1;
            continue;
        }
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
        let exposure = Exposure {
            ev100: plan.exposure.ev100,
        };
        let mut entity_cmd = commands.entity(entity);
        entity_cmd.insert((
            atmo,
            exposure,
            tonemapping,
            LastAppliedRevision(plan.revision),
        ));
        if plan.fog.enabled {
            let [r, g, b] = plan.fog.color_linear;
            entity_cmd.insert(DistanceFog {
                color: Color::linear_rgb(r, g, b),
                directional_light_color: Color::NONE,
                directional_light_exponent: 8.0,
                falloff: FogFalloff::Exponential {
                    density: plan.fog.density,
                },
            });
        } else {
            entity_cmd.remove::<DistanceFog>();
        }
        // Single exclusive source of diffuse/specular environment energy.
        match plan.environment.source {
            EnvironmentEnergySource::AtmosphereIbl { size } => {
                entity_cmd.remove::<EnvironmentMapLight>();
                entity_cmd.insert(AtmosphereEnvironmentMapLight {
                    intensity: plan.environment.intensity_cd_m2,
                    affects_lightmapped_mesh_diffuse: false,
                    size: UVec2::splat(size),
                });
            }
            EnvironmentEnergySource::EnvironmentMap { .. } => {
                entity_cmd.remove::<AtmosphereEnvironmentMapLight>();
                let diffuse = env_maps.and_then(|m| m.diffuse.clone());
                let specular = env_maps.and_then(|m| m.specular.clone());
                match (diffuse, specular) {
                    (Some(diffuse_map), Some(specular_map)) => {
                        entity_cmd.insert(EnvironmentMapLight {
                            diffuse_map,
                            specular_map,
                            intensity: plan.environment.intensity_cd_m2,
                            rotation: Quat::IDENTITY,
                            affects_lightmapped_mesh_diffuse: false,
                        });
                    }
                    (d, s) => {
                        entity_cmd.remove::<EnvironmentMapLight>();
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
                entity_cmd.remove::<AtmosphereEnvironmentMapLight>();
                entity_cmd.remove::<EnvironmentMapLight>();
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
    let keys: Vec<AssetKey> = cache
        .materials
        .keys()
        .map(MaterialCacheKey::key)
        .cloned()
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();
    for key in keys {
        if let Some(plan) = registry.get(&key) {
            cache.update_gain_for_key(
                &key,
                plan.emissive.stage_gain,
                &mut std_materials,
                &mut stats,
            );
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn on_world_instance_ready(
    ready: On<WorldInstanceReady>,
    registry: Res<AshfoxLookRegistry>,
    roots: Query<&AshfoxLookSceneRoot, With<WorldAssetRoot>>,
    children_q: Query<&Children>,
    gltf_sources: Query<&AshfoxGltfMaterialSource>,
    std_meshes: Query<&MeshMaterial3d<StandardMaterial>>,
    gltf_materials: Res<Assets<GltfMaterial>>,
    mut std_materials: ResMut<Assets<StandardMaterial>>,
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
    // Bounded DFS over only this instance's hierarchy (never polls all loaded entities).
    let mut stack = vec![ready.entity];
    while let Some(entity) = stack.pop() {
        if let Ok(src) = gltf_sources.get(entity) {
            if let Some(handle) = cache.get_or_insert_gltf(
                &root.key,
                &src.0,
                &gltf_materials,
                &mut std_materials,
                plan,
                &mut stats,
            ) {
                commands
                    .entity(entity)
                    .insert((MeshMaterial3d(handle), AshfoxBoundMaterial));
            }
        } else if let Ok(mat_comp) = std_meshes.get(entity)
            && let Some(handle) = cache.get_or_clone_standard(
                &root.key,
                &mat_comp.0,
                &mut std_materials,
                plan,
                &mut stats,
            )
            && handle.id() != mat_comp.0.id()
        {
            commands
                .entity(entity)
                .insert((MeshMaterial3d(handle), AshfoxBoundMaterial));
        }
        if let Ok(children) = children_q.get(entity) {
            for child in children.iter() {
                stack.push(*child);
            }
        }
    }
}

fn on_look_root_removed(
    removed: On<Remove<AshfoxLookSceneRoot>>,
    roots: Query<(Entity, &AshfoxLookSceneRoot)>,
    mut cache: ResMut<AshfoxMaterialCache>,
    mut stats: ResMut<AshfoxLookRenderStats>,
) {
    let Ok((_, root)) = roots.get(removed.entity) else {
        return;
    };
    let still_used = roots
        .iter()
        .any(|(e, r)| e != removed.entity && r.key == root.key);
    if !still_used {
        cache.release_materials_for_key(&root.key, &mut stats);
    }
}

fn on_look_camera_removed(
    removed: On<Remove<AshfoxLookCamera>>,
    cameras: Query<(Entity, &AshfoxLookCamera)>,
    mut cache: ResMut<AshfoxMaterialCache>,
    mut stats: ResMut<AshfoxLookRenderStats>,
) {
    let Ok((_, cam)) = cameras.get(removed.entity) else {
        return;
    };
    let still_used = cameras
        .iter()
        .any(|(e, c)| e != removed.entity && c.key == cam.key);
    if !still_used {
        cache.release_medium_for_key(&cam.key, &mut stats);
    }
}
