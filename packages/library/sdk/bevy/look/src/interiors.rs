//! Light transport for a placed structure. Grid coordinates stay local until the
//! placement and floating origin have been resolved by Bevy.

use crate::{
    AshfoxLookPlan, AshfoxLookRegistry, BASE_EXPOSURE_LINEAR_SCALE, linear_rgb_to_luma,
    parse_hex_srgb, render::AshfoxLookCamera, srgb_bytes_to_linear,
};
use ashfox_bevy_foundation::{
    AssetKey,
    regional::{Box16, OpeningKind, RegionalInterior, RegionalLight, StructureRoomRecord},
};
use bevy::{
    asset::{Assets, Handle, RenderAssetUsages},
    camera::Exposure,
    core_pipeline::prepass::NormalPrepass,
    ecs::{
        change_detection::{DetectChanges, Ref},
        component::Component,
        entity::Entity,
        system::{Commands, Local, Query, ResMut, SystemParam},
    },
    image::Image,
    math::{Vec3, Vec4},
    pbr::{ScreenSpaceAmbientOcclusion, ScreenSpaceAmbientOcclusionQualityLevel},
    platform::collections::HashMap,
    render::{
        render_resource::{Extent3d, TextureDimension, TextureFormat},
        view::Msaa,
    },
    time::Time,
    transform::components::GlobalTransform,
};
use std::f32::consts::PI;

/// One furnished placement. Its emitters can be switched independently, even
/// when the same archetype stands several times in the same tile.
#[derive(Component)]
pub struct RoomLighting {
    /// Look owning this instance.
    pub key: AssetKey,
    rooms: Vec<StructureRoomRecord>,
    lamps: Vec<RegionalLight>,
    origin: Vec3,
    scale: f32,
}

impl RoomLighting {
    /// Capture only the light-bearing part of a regional interior.
    pub fn new(
        key: AssetKey,
        interior: &RegionalInterior,
        lights: &[RegionalLight],
        scale: f32,
    ) -> Self {
        Self {
            key,
            rooms: interior.rooms.clone(),
            lamps: lights
                .iter()
                .filter(|l| l.room.is_some())
                .cloned()
                .collect(),
            origin: Vec3::from_array(interior.origin.map(|x| x as f32)),
            scale,
        }
    }
    /// Set one authored switch. Returns false when this placement has no such source.
    pub fn set_emitter(&mut self, id: &str, on: bool) -> bool {
        let Some(e) = self
            .rooms
            .iter_mut()
            .flat_map(|r| &mut r.emitters)
            .find(|e| e.id == id)
        else {
            return false;
        };
        e.default_on = on;
        true
    }

    fn bounds(&self, at: &GlobalTransform, b: Box16) -> [Vec3; 2] {
        let [x, y, z, u, v, w] = b.map(|c| c as f32 / 16.);
        let [a, b] = [Vec3::new(x, y, z), Vec3::new(u, v, w)]
            .map(|p| at.transform_point((self.origin + p) * self.scale));
        [a.min(b), a.max(b)]
    }

    fn lamps<'a>(
        &'a self,
        room: &'a StructureRoomRecord,
        plan: &'a AshfoxLookPlan,
        at: &'a GlobalTransform,
    ) -> impl Iterator<Item = (Vec3, Vec3, &'a RegionalLight)> {
        self.lamps.iter().filter_map(move |l| {
            if l.room.as_ref() != Some(&room.id)
                || !room.emitters.iter().any(|e| e.id == l.id && e.default_on)
                || l.radius <= 0.
                || l.intensity <= 0.
            {
                return None;
            }
            let rgb = srgb_bytes_to_linear(parse_hex_srgb(&l.color, "light.color").ok()?);
            let level = plan.emissive.candela(l.when);
            let power = Vec3::from_array(rgb) * (level * l.intensity);
            let point =
                at.transform_point(Vec3::from_array(l.position.map(|x| x as f32)) * self.scale);
            (level > 0.).then_some((point, power, l))
        })
    }

    /// Incident radiance at the mouth of a connecting door or stair. Only the
    /// neighbor's real exterior openings and lit sources contribute this bounce.
    fn incident(
        &self,
        room: &StructureRoomRecord,
        at: &GlobalTransform,
        point: Vec3,
        plan: &AshfoxLookPlan,
    ) -> Vec3 {
        let mut flux = Vec3::ZERO;
        for o in room
            .openings
            .iter()
            .filter(|o| o.transmits && o.beyond == "exterior")
        {
            let [a, b] = self.bounds(at, o.rect);
            let ray = (a + b) * 0.5 - point;
            let normal = at.rotation() * Vec3::from_array(o.outward.map(|x| x as f32));
            let area = o.clear_area as f32 * self.scale * self.scale / 256.;
            flux += sky(plan)
                * transmission(&o.kind)
                * normal.dot(ray.normalize_or_zero()).max(0.)
                * area
                / (area + ray.length_squared());
        }
        for (p, power, l) in self.lamps(room, plan, at) {
            let d2 = p.distance_squared(point);
            flux += power * (1. - (d2 / l.radius.powi(2)).powi(2)).max(0.).powi(2) / d2.max(0.01);
        }
        flux * Vec3::from_array(plan.environment.ground_bounce_linear) / std::f32::consts::PI
    }

    fn write(&self, at: &GlobalTransform, plan: &AshfoxLookPlan, rows: &mut Vec<Vec4>) {
        for room in &self.rooms {
            let [min, max] = self.bounds(at, room.clear);
            let mut receiver = Receiver::new(rows, min, max);
            for &b in &room.occluders {
                rows.extend(self.bounds(at, b).map(|p| p.extend(0.)));
            }
            receiver.portals = rows.len();
            // Stairs are recorded on the lower side only.
            for owner in &self.rooms {
                for o in &owner.openings {
                    let reverse = owner.id != room.id;
                    if !o.transmits
                        || (reverse && (o.kind != OpeningKind::Stair || o.beyond != room.id))
                    {
                        continue;
                    }
                    let other = if reverse { &owner.id } else { &o.beyond };
                    let [a, b] = self.bounds(at, o.rect);
                    let dir = at.rotation() * Vec3::from_array(o.outward.map(|x| x as f32));
                    let normal = if reverse { -dir } else { dir };
                    let area = o.clear_area as f32 * self.scale * self.scale / 256.;
                    if normal.y < 0. {
                        receiver.floor -= area;
                    } else {
                        receiver.enclosure -= area;
                    }
                    let outside = other == "exterior";
                    let tr = transmission(&o.kind);
                    let radiance = if outside {
                        // Flux at the aperture plane. The direct beam also has to
                        // pass the wall reveal and the native shadow map.
                        let cos = normal.dot(plan.sun.direction_to_sun.as_vec3()).max(0.);
                        receiver.incoming += Vec3::from_array(plan.sun.linear_rgb)
                            * (plan.sun.illuminance_lux * tr * cos * area);
                        receiver.flux += sky(plan) * (tr * PI * area);
                        sky(plan) * tr
                    } else {
                        let Some(next) = self.rooms.iter().find(|r| &r.id == other) else {
                            continue;
                        };
                        self.incident(next, at, (a + b) * 0.5, plan)
                    };
                    receiver.incoming += radiance * (area * PI);
                    rows.extend([
                        a.extend(area),
                        b.extend(o.blockers.len() as f32),
                        normal.round().extend(if outside { tr } else { 0. }),
                        radiance.extend(0.),
                    ]);
                    for &block in &o.blockers {
                        rows.extend(self.bounds(at, block).map(|p| p.extend(0.)));
                    }
                }
            }
            let lamps = self
                .lamps(room, plan, at)
                .map(|(point, power, l)| (point.extend(l.radius), power.extend(l.flicker)));
            receiver.finish(rows, plan, lamps);
        }
    }
}

// The same receiver header precedes occluders, portals and lamps for both
// placed rooms and standalone sealed boxes.
struct Receiver {
    start: usize,
    portals: usize,
    surfaces: f32,
    floor: f32,
    enclosure: f32,
    incoming: Vec3,
    flux: Vec3,
}

impl Receiver {
    fn new(rows: &mut Vec<Vec4>, min: Vec3, max: Vec3) -> Self {
        let size = max - min;
        let surfaces = 2. * (size.x * size.y + size.z * (size.x + size.y));
        let floor = size.x * size.z;
        let start = rows.len();
        rows.extend([min.extend(0.), max.extend(0.), Vec4::ZERO, Vec4::ZERO]);
        Self {
            start,
            portals: rows.len(),
            surfaces,
            floor,
            enclosure: surfaces - floor,
            incoming: Vec3::ZERO,
            flux: Vec3::ZERO,
        }
    }

    fn finish(
        mut self,
        rows: &mut Vec<Vec4>,
        plan: &AshfoxLookPlan,
        lamps: impl Iterator<Item = (Vec4, Vec4)>,
    ) {
        let first = rows.len();
        // Meter diffuse sky and switched lights, excluding the sun patch.
        for (lamp, power) in lamps {
            self.flux += power.truncate() * (4. * PI);
            rows.extend([lamp, power]);
        }
        // Openings let flux escape. Sum repeated diffuse returns using
        // plaster walls/ceilings and a timber floor.
        let reflectance =
            (0.45 * self.enclosure.max(0.) + 0.30 * self.floor.max(0.)) / self.surfaces;
        let gain = (1. - reflectance).recip();
        let albedo = Vec3::from_array(plan.environment.ground_bounce_linear) * gain;
        let illuminance = linear_rgb_to_luma(self.flux.to_array()) * gain / self.surfaces;
        let indirect = self.incoming / (self.surfaces * PI);
        rows[self.start].w = rows.len() as f32;
        rows[self.start + 1].w = self.portals as f32;
        rows[self.start + 2] = albedo.extend(first as f32);
        rows[self.start + 3] = indirect.extend(illuminance);
    }
}

fn transmission(kind: &OpeningKind) -> f32 {
    // Two air/glass interfaces at normal incidence, IOR 1.5.
    if matches!(kind, OpeningKind::Window | OpeningKind::BayWindow) {
        0.96 * 0.96
    } else {
        1.
    }
}

fn sky(plan: &AshfoxLookPlan) -> Vec3 {
    // A diffuse hemisphere has irradiance PI times its radiance.
    Vec3::from_array(plan.sky.hemi_sky_linear)
        * (plan.sky.hemi_intensity / (PI * BASE_EXPOSURE_LINEAR_SCALE))
}

#[derive(Default)]
struct Field {
    revision: u64,
    placements: usize,
    rows: Vec<Vec4>,
    image: Option<Handle<Image>>,
}

impl Field {
    // A manifest can put several lamps in the same sealed volume. Keep a
    // single record even while the stage has all of its sources switched off.
    fn enclosures(&mut self, plan: &AshfoxLookPlan) {
        for (index, lamp) in plan.lights.iter().enumerate() {
            let Some(b) = lamp.enclosure else { continue };
            if plan.lights[..index].iter().any(|l| l.enclosure == Some(b)) {
                continue;
            }
            let [min, max] = [b.min, b.max].map(|v| Vec3::from_array(v.map(|x| x as f32)));
            let receiver = Receiver::new(&mut self.rows, min, max);
            let lamps = plan.lights[index..]
                .iter()
                .filter(|l| l.enclosure == Some(b) && l.intensity_lumens > 0. && l.range_m > 0.)
                .map(|l| {
                    let power = Vec3::from_array(l.color_linear) * (l.intensity_lumens / (4. * PI));
                    (
                        Vec3::from_array(l.position).extend(l.range_m),
                        power.extend(l.flicker),
                    )
                });
            receiver.finish(&mut self.rows, plan, lamps);
        }
    }

    fn upload(&mut self, images: &mut Assets<Image>) {
        if self.rows.is_empty() {
            self.image = None;
            return;
        }
        let width = 256;
        let height = self.rows.len().div_ceil(width);
        let mut data = Vec::with_capacity(width * height * 16);
        for v in &self.rows {
            for channel in v.to_array() {
                data.extend(channel.to_ne_bytes());
            }
        }
        data.resize(width * height * 16, 0);
        let image = Image::new(
            Extent3d {
                width: width as u32,
                height: height as u32,
                depth_or_array_layers: 1,
            },
            TextureDimension::D2,
            data,
            TextureFormat::Rgba32Float,
            RenderAssetUsages::RENDER_WORLD,
        );
        self.image = Some(images.add(image));
    }

    fn meter(&self, eye: Vec3) -> Option<f32> {
        let mut row = 0;
        while row < self.rows.len() {
            let min = self.rows[row];
            if eye.cmpge(min.truncate()).all() && eye.cmplt(self.rows[row + 1].truncate()).all() {
                return Some(self.rows[row + 3].w);
            }
            row = min.w as usize;
        }
        None
    }
}

type RoomCamera = (
    Entity,
    &'static AshfoxLookCamera,
    &'static GlobalTransform,
    &'static mut Exposure,
    Option<&'static ScreenSpaceAmbientOcclusion>,
    &'static Msaa,
    bevy::ecs::query::Has<NormalPrepass>,
    Option<&'static PreviousMsaa>,
);

#[derive(SystemParam)]
pub(crate) struct RoomBindings<'w, 's> {
    fields: Local<'s, HashMap<AssetKey, Field>>,
    placements: Query<'w, 's, (Ref<'static, RoomLighting>, Ref<'static, GlobalTransform>)>,
    images: ResMut<'w, Assets<Image>>,
    cameras: Query<'w, 's, RoomCamera>,
    commands: Commands<'w, 's>,
}

impl RoomBindings<'_, '_> {
    pub(crate) fn binding(&self, key: &AssetKey) -> (u32, Option<Handle<Image>>) {
        let field = &self.fields[key];
        (field.rows.len() as u32, field.image.clone())
    }

    pub(crate) fn sync(&mut self, registry: &AshfoxLookRegistry, time: Option<&Time>) {
        self.fields.retain(|key, _| registry.get(key).is_some());
        for plan in registry.values() {
            let field = self.fields.entry(plan.source_key.clone()).or_default();
            let placed = self
                .placements
                .iter()
                .filter(|(r, _)| r.key == plan.source_key);
            let count = placed.clone().count();
            if field.revision != plan.revision
                || field.placements != count
                || placed
                    .clone()
                    .any(|(r, t)| r.is_changed() || t.is_changed())
            {
                field.rows.clear();
                for (rooms, at) in placed {
                    rooms.write(&at, plan, &mut field.rows);
                }
                field.enclosures(plan);
                field.revision = plan.revision;
                field.placements = count;
                field.upload(&mut self.images);
            }
        }
        for (entity, cam, at, mut ev, ao, msaa, normals, previous) in &mut self.cameras {
            let meter = self
                .fields
                .get(&cam.key)
                .and_then(|f| f.meter(at.translation()));
            let inside = meter.is_some();
            if !inside && let Some(old) = previous {
                old.restore(&mut self.commands, entity);
            }
            let Some(plan) = registry.get(&cam.key) else {
                continue;
            };
            // Lambertian irradiance is PI times radiance. Keep four stops
            // of latitude for the outdoor detail seen through the glass.
            let shift = meter.map_or(0., |lux| {
                -(lux * BASE_EXPOSURE_LINEAR_SCALE / PI)
                    .log2()
                    .clamp(-4., 0.)
            });
            let target = plan.exposure.ev100 - shift;
            let dt = time.map_or(0., Time::delta_secs);
            if ev.ev100 != target {
                ev.ev100 += (target - ev.ev100) * (1. - (-dt * 4.).exp());
            }
            if inside && ao.is_none() && previous.is_none() {
                self.commands.entity(entity).insert((
                    Msaa::Off,
                    ScreenSpaceAmbientOcclusion {
                        quality_level: ScreenSpaceAmbientOcclusionQualityLevel::Medium,
                        radius: 0.38,
                        ..Default::default()
                    },
                    PreviousMsaa(*msaa, normals),
                ));
            }
        }
    }
}

#[derive(Component)]
pub(crate) struct PreviousMsaa(Msaa, bool);

impl PreviousMsaa {
    pub(crate) fn restore(&self, commands: &mut Commands, entity: Entity) {
        let mut camera = commands.entity(entity);
        camera
            .try_remove::<(Self, ScreenSpaceAmbientOcclusion)>()
            .try_insert(self.0);
        if !self.1 {
            camera.try_remove::<NormalPrepass>();
        }
    }
}
