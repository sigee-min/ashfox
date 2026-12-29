//! Resident and short-lived native lights share the look's point budget.
use crate::{
    AshfoxLookRegistry,
    render::{AshfoxLookCamera, AshfoxLookPointLight},
};
use ashfox_bevy_foundation::regional::{RegionalBox, RegionalLight};
use ashfox_bevy_foundation::{AssetKey, assets::game::impact::Flash};
use bevy::camera::primitives::{Frustum, Sphere};
use bevy::ecs::{lifecycle::HookContext, world::DeferredWorld};
use bevy::light::cluster::{ClusterConfig, ClusterFarZMode};
use bevy::platform::collections::HashMap;
use bevy::prelude::*;

const LIGHT_RANGE_M: f32 = 84.;

/// A placement shared across tile levels, or an edited block under its resident root.
#[derive(Clone, PartialEq, Eq)]
pub enum LightInstance {
    /// World generation and immutable placement name.
    Placement(u64, std::sync::Arc<str>),
    /// Absolute block coordinates within the root.
    Cell(Entity, [i32; 3]),
}

/// A physical fixture in the resident generation and its immutable archetype.
#[derive(Clone, PartialEq, Eq)]
pub struct LightOwnerId(pub LightInstance, pub usize);

/// Sources in tile space. Only roots with active lamps carry this component.
#[derive(Component)]
pub struct RegionalLamps {
    /// Owning look.
    pub key: AssetKey,
    /// Local position, caster identity, shared photometry and terrain cover.
    pub heads: Vec<(Vec3, LightOwnerId, std::sync::Arc<RegionalLamp>, bool)>,
}

/// Shared definition for one head.
pub struct RegionalLamp {
    /// Linear colour and native cutoff, before applying the stage gain.
    pub point: PointLight,
    /// Relative selection priority in the native point pool.
    pub weight: f64,
    /// Authored flicker fraction.
    pub flicker: f32,
}

impl RegionalLamp {
    /// Builds the tile-owned source for an outdoor placement.
    pub fn outdoor(light: &RegionalLight) -> Option<Self> {
        let srgb = crate::parse_hex_srgb(&light.color, "light.color").ok()?;
        if light.room.is_some()
            || light.enclosure.is_some()
            || light.intensity <= 0.0
            || light.radius <= 0.0
        {
            return None;
        }
        let [r, g, b] = crate::lamp_chromaticity(crate::srgb_bytes_to_linear(srgb));
        let point = PointLight {
            color: Color::linear_rgb(r, g, b),
            intensity: light.intensity * 4. * std::f32::consts::PI,
            shadow_maps_enabled: light.shadow.unwrap_or(true),
            range: light.radius,
            radius: 0.0,
            ..Default::default()
        };
        Some(Self {
            point,
            weight: light.appearance.weight,
            flicker: light.flicker,
        })
    }
}

#[derive(Clone, Copy)]
struct Pulse {
    id: u64,
    at: Vec3,
    color: Color,
    range: f32,
    power: f32,
    score: f32,
    age: f32,
    duration: f32,
}

/// Attach to the look camera. Submit delivered occurrences before LookBind.
/// Time is simulation time, so pausing does not consume the decay.
#[derive(Component, Default)]
#[require(ClusterConfig)]
#[component(on_discard = release_clusters)]
pub struct AshfoxImpactLights {
    fixed_depth: bool,
    world: Option<AssetKey>,
    pulses: Vec<Pulse>,
    eye: Vec3,
}

fn cluster_depth(config: &mut ClusterConfig) -> Option<&mut ClusterFarZMode> {
    match config {
        ClusterConfig::FixedZ { z_config, .. } | ClusterConfig::XYZ { z_config, .. } => {
            Some(&mut z_config.far_z_mode)
        }
        _ => None,
    }
}

fn release_clusters(mut world: DeferredWorld, ctx: HookContext) {
    if world
        .get::<AshfoxImpactLights>(ctx.entity)
        .is_some_and(|i| i.fixed_depth)
        && let Some(mut config) = world.get_mut::<ClusterConfig>(ctx.entity)
        && let Some(mode) = cluster_depth(&mut config)
        && matches!(mode, ClusterFarZMode::Constant(LIGHT_RANGE_M))
    {
        *mode = ClusterFarZMode::MaxClusterableObjectRange;
    }
}

/// Spatial part of a delivered occurrence and its resolved response.
pub struct ImpactLight<'a> {
    /// Host occurrence handle, including generation.
    pub id: u64,
    /// Matrix band selected by the resolver.
    pub flash: &'a Flash,
    /// Resolved contact in metres.
    pub point: Vec3,
    /// Unit normal toward free space.
    pub normal: Vec3,
    /// Linear event intensity.
    pub intensity: f32,
}

impl AshfoxImpactLights {
    /// Submit one resolved flash. Use a distinct occurrence id for each hit.
    /// Point, outward unit normal and nearby opaque voxel bounds use the same metre frame.
    pub fn play(&mut self, hit: ImpactLight<'_>, ticks_per_second: f32, solids: &[RegionalBox]) {
        let ImpactLight {
            id,
            flash,
            point,
            normal,
            intensity,
        } = hit;
        if ticks_per_second <= 0. || intensity <= 0. || self.pulses.iter().any(|p| p.id == id) {
            return;
        }
        let at = point + normal * 0.25;
        let mut range = 3f32;
        for solid in solids {
            let min = Vec3::from_array(solid.min.map(|n| n as f32));
            let max = Vec3::from_array(solid.max.map(|n| n as f32));
            let distance = at.distance(at.clamp(min, max));
            if distance == 0. {
                return;
            }
            range = range.min(distance + (max - min).min_element());
        }
        let power = flash.lumens as f32 * intensity;
        let [r, g, b] = crate::lamp_chromaticity(flash.color.map(|v| v as f32));
        // Only LookBind knows this frame's eye. Rank the batch there.
        self.pulses.push(Pulse {
            id,
            at,
            range,
            power,
            score: 0.,
            color: Color::linear_rgb(r, g, b),
            age: -1.,
            duration: (flash.ticks as f32 / ticks_per_second).clamp(0.08, 0.2),
        });
    }

    /// Retire an occurrence before the next render.
    pub fn cancel(&mut self, id: u64) {
        self.pulses.retain(|p| p.id != id);
    }

    /// Retire every occurrence on seek or teleport.
    pub fn clear(&mut self) {
        self.pulses.clear();
    }

    pub(crate) fn unbind(&mut self) {
        self.clear();
        self.world = None;
    }

    fn advance(&mut self, key: &AssetKey, eye: Vec3, dt: f32, pool: &mut Pool) {
        if self.world.as_ref() != Some(key) {
            if self.world.is_some() {
                self.clear();
            }
            self.world = Some(key.clone());
        }
        let jumped = self.eye.distance_squared(eye) > LIGHT_RANGE_M * LIGHT_RANGE_M;
        self.eye = eye;
        let mut live = [None; 2];
        for mut p in self.pulses.drain(..) {
            if p.age >= 0. && jumped {
                continue;
            }
            p.age = if p.age < 0. { 0. } else { p.age + dt };
            if p.age + 1e-7 < p.duration {
                p.score = p.power / (1. + p.at.distance_squared(eye));
                select_pulse(&mut live, p);
            }
        }
        for p in live.into_iter().flatten() {
            self.pulses.push(p);
            select_pulse(&mut pool.pulses, p);
        }
    }
}

// Both the submitting view and the world keep the two strongest distinct hits.
// Break equal scores by occurrence id so camera iteration cannot pick the winner.
fn select_pulse(slots: &mut [Option<Pulse>; 2], hit: Pulse) {
    let stronger = |a: Pulse, b: Pulse| {
        a.score
            .total_cmp(&b.score)
            .then_with(|| b.id.cmp(&a.id))
            .is_gt()
    };
    let index = slots
        .iter()
        .position(|p| p.is_some_and(|p| p.id == hit.id))
        .or_else(|| slots.iter().position(Option::is_none))
        .unwrap_or(1);
    if slots[index].is_none_or(|p| stronger(hit, p)) {
        slots[index] = Some(hit);
        if slots[1].is_some_and(|b| slots[0].is_none_or(|a| stronger(b, a))) {
            slots.swap(0, 1);
        }
    }
}

/// Mesh range belonging to one emitting placement.
#[derive(Component, Clone)]
pub struct FixtureCaster(pub LightOwnerId);

struct Source {
    fixture: Option<LightOwnerId>,
    at: Vec3,
    rank: f64,
    weight: f64,
    point: PointLight,
}

#[derive(Default)]
struct Pool {
    slots: Vec<Entity>,
    lights: Vec<Source>,
    views: Vec<(Vec3, Option<Frustum>)>,
    pulses: [Option<Pulse>; 2],
    warm: bool,
}

#[derive(Default, Resource)]
pub(crate) struct PointPools(HashMap<AssetKey, Pool>);

// Keep the geometry in directional shadows and in every other light's cube.
pub(crate) fn remove_self_casters(
    pools: Res<PointPools>,
    mut cubes: Query<&mut bevy::camera::visibility::CubemapVisibleEntities>,
    casters: Query<&FixtureCaster>,
) {
    for pool in pools.0.values() {
        for (&slot, source) in pool.slots.iter().zip(&pool.lights) {
            if source.point.shadow_maps_enabled
                && let Some(owner) = &source.fixture
                && let Ok(mut cube) = cubes.get_mut(slot)
            {
                for face in cube.iter_mut() {
                    face.entities
                        .retain(|e| !casters.get(*e).is_ok_and(|c| &c.0 == owner));
                }
            }
        }
    }
}

impl Pool {
    fn residents(
        &mut self,
        key: &AssetKey,
        plan: &crate::AshfoxLookPlan,
        seconds: f32,
        poses: &TransformHelper,
        lamps: &Query<(&RegionalLamps, Entity, &InheritedVisibility)>,
    ) {
        let lights = &mut self.lights;
        lights.clear();
        // Use the brightest adaptation to prioritize projected reach. No
        // camera-distance cutoff can prove that a visible receiver is dark.
        let exposure = 2_f32.powf(-plan.exposure.limits[0]) / 1.2;
        let mut admit = |fixture, at: Vec3, mut point: PointLight, weight: f64, flicker: f32| {
            let range = point.range;
            // Prefer sources whose full range intersects a visible receiver.
            let sphere = Sphere {
                center: at.into(),
                radius: range,
            };
            let peak = point.intensity * exposure / (4. * std::f32::consts::PI);
            let distance = self
                .views
                .iter()
                .filter(|(_, f)| {
                    f.as_ref()
                        .is_none_or(|f| f.intersects_sphere(&sphere, true))
                })
                .map(|(eye, _)| eye.distance_squared(at))
                .fold(f32::INFINITY, f32::min);
            // Subtract logs so division by even the smallest positive weight stays ordered.
            let reach = (peak * 255.).min(range * range);
            let rank = (f64::from(distance) / f64::from(reach)).log2() - weight.log2();
            if flicker > 0. {
                let phase = seconds * 7. + at.x + at.z * 3.;
                let waver = 0.5 + 0.25 * (phase.sin() + (phase * 2.3).sin());
                point.intensity *= 1. - flicker * waver;
            }
            lights.push(Source {
                fixture,
                at,
                rank,
                weight,
                point,
            });
        };
        for l in &plan.lights {
            if l.intensity_lumens <= 0. || l.enclosure.is_some() {
                continue;
            }
            let at = Vec3::from_array(l.position);
            let [r, g, b] = l.color_linear;
            admit(
                None,
                at,
                PointLight {
                    color: Color::linear_rgb(r, g, b),
                    intensity: l.intensity_lumens,
                    range: l.range_m,
                    radius: 0.,
                    shadow_maps_enabled: l.shadows_enabled,
                    ..default()
                },
                l.weight,
                0.,
            );
        }
        for (tile, root, visible) in lamps {
            if &tile.key != key || !visible.get() {
                continue;
            }
            let Ok(pose) = poses.compute_global_transform(root) else {
                continue;
            };
            for (offset, fixture, lamp, sheltered) in &tile.heads {
                let gain = if *sheltered {
                    1.
                } else {
                    plan.emissive.emission_level
                };
                if gain <= 0. {
                    continue;
                }
                let mut point = lamp.point;
                point.intensity *= gain;
                admit(
                    Some(fixture.clone()),
                    pose.transform_point(*offset),
                    point,
                    lamp.weight,
                    lamp.flicker,
                );
            }
        }
        // Adjacent weights can have identical logarithms. Keep the exact weight for ties.
        lights.sort_unstable_by(|a, b| {
            a.rank
                .total_cmp(&b.rank)
                .then_with(|| b.weight.total_cmp(&a.weight))
        });
        // Keep eligible shadow owners at the front, ahead of the impact reserve.
        let limit = plan.max_point_lights;
        let mut shadows = 0;
        for index in 0..lights.len() {
            if !lights[index].point.shadow_maps_enabled {
                continue;
            }
            if shadows < plan.shadowed_point_lights {
                lights[shadows..=index].rotate_right(1);
                shadows += 1;
            } else {
                lights[index].point.shadow_maps_enabled = false;
            }
        }
        lights.truncate((limit - 2.min(limit / 8)).max(shadows.min(limit)));
    }
}

type LightCamera = (
    &'static AshfoxLookCamera,
    Entity,
    Option<&'static Projection>,
    Option<&'static Frustum>,
    Option<&'static mut AshfoxImpactLights>,
    Option<&'static mut ClusterConfig>,
);
type NativePoint = (
    &'static mut PointLight,
    &'static mut Transform,
    &'static mut Visibility,
);

pub(crate) fn sync_look_point_lights(
    registry: Res<AshfoxLookRegistry>,
    mut cameras: Query<LightCamera, Without<AshfoxLookPointLight>>,
    lamps: Query<(&RegionalLamps, Entity, &InheritedVisibility)>,
    mut poses: ParamSet<(
        TransformHelper,
        Query<NativePoint, With<AshfoxLookPointLight>>,
    )>,
    mut pools: ResMut<PointPools>,
    time: Option<Res<Time>>,
    mut commands: Commands,
) {
    for pool in pools.0.values_mut() {
        pool.views.clear();
        pool.pulses.fill(None);
        pool.warm = false;
    }
    let dt = time.as_ref().map_or(0., |t| t.delta_secs());
    for (camera, entity, projection, frustum, impacts, clusters) in &mut cameras {
        let key = &camera.key;
        if registry.get(key).is_none() {
            if let Some(mut i) = impacts {
                i.unbind();
            }
            continue;
        }
        let (_, pool) = pools
            .0
            .raw_entry_mut()
            .from_key(key)
            .or_insert_with(|| (key.clone(), Pool::default()));
        // LookBind precedes propagation. Marker-only views have no transform.
        let pose = poses
            .p0()
            .compute_global_transform(entity)
            .unwrap_or_default();
        let eye = pose.translation();
        let frustum = projection
            .map(|p| p.compute_frustum(&pose))
            .or_else(|| frustum.copied());
        pool.views.push((eye, frustum));
        if let Some(mut i) = impacts {
            // Auto depth uses the preceding frame. In daylight a short pulse can be
            // the only light, collapsing far onto the first slice and log(far/near)
            // to zero. Bind a stable depth range without changing the cluster count.
            if !i.fixed_depth
                && let Some(mut config) = clusters
                && let Some(mode) = cluster_depth(&mut config)
                && matches!(mode, ClusterFarZMode::MaxClusterableObjectRange)
            {
                *mode = ClusterFarZMode::Constant(LIGHT_RANGE_M);
                i.fixed_depth = true;
            }
            pool.warm = true;
            i.advance(key, eye, dt, pool);
        }
    }

    pools.0.retain(|key, pool| {
        let Some(plan) = registry.get(key).filter(|_| !pool.views.is_empty()) else {
            for e in pool.slots.drain(..) {
                commands.entity(e).despawn();
            }
            return false;
        };
        pool.residents(
            key,
            plan,
            time.as_ref().map_or(0., |t| t.elapsed_secs()),
            &poses.p0(),
            &lamps,
        );
        let warm = (pool.lights.len() + if pool.warm { 2 } else { 0 }).min(plan.max_point_lights);
        let available = plan
            .max_point_lights
            .saturating_sub(pool.lights.len().max(plan.shadowed_point_lights));
        for p in pool.pulses.iter().flatten().take(available) {
            pool.lights.push(Source {
                fixture: None,
                at: p.at,
                rank: 0.,
                weight: 1.,
                point: PointLight {
                    color: p.color,
                    range: p.range,
                    intensity: p.power * (1. - p.age / p.duration).powi(2),
                    radius: 0.,
                    ..default()
                },
            });
        }
        let mut points = poses.p1();
        for (index, &e) in pool.slots.iter().enumerate() {
            let Ok((mut point, mut transform, mut visibility)) = points.get_mut(e) else {
                continue;
            };
            if let Some(l) = pool.lights.get(index) {
                *point = l.point;
                transform.translation = l.at;
                *visibility = Visibility::Inherited;
            } else if *visibility != Visibility::Hidden {
                point.intensity = 0.;
                point.shadow_maps_enabled = false;
                *visibility = Visibility::Hidden;
            }
        }
        for index in pool.slots.len()..warm {
            let (point, at, visible) = pool.lights.get(index).map_or(
                (
                    PointLight {
                        intensity: 0.,
                        ..default()
                    },
                    Vec3::ZERO,
                    Visibility::Hidden,
                ),
                |l| (l.point, l.at, Visibility::Inherited),
            );
            pool.slots.push(
                commands
                    .spawn((
                        point,
                        Transform::from_translation(at),
                        visible,
                        AshfoxLookPointLight { key: key.clone() },
                    ))
                    .id(),
            );
        }
        true
    });
}
