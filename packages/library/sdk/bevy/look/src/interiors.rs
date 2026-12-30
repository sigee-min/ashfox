//! Light transport for a placed structure. Grid coordinates stay local until the
//! placement and floating origin have been resolved by Bevy.

use crate::{
    AshfoxLookPlan, AshfoxLookRegistry, RoomSurfaces, parse_hex_srgb, render::AshfoxLookCamera,
    srgb_bytes_to_linear,
};
use ashfox_bevy_foundation::regional::RoomOpeningRecord;
/// Fractional cover in room sixteenths. The authored record stays unchanged.
#[derive(Clone, Debug)]
pub struct Aperture {
    /// Area of the uncovered union.
    pub clear_area: f64,
    /// Static and projected blockers.
    pub blockers: Vec<[f64; 6]>,
}
fn effective_opening(op: &RoomOpeningRecord, boxes: &[[f64; 6]]) -> Aperture {
    let u = if op.outward[0] == 0 { 0 } else { 2 };
    let rect = op.rect.map(f64::from);
    let mut blockers: Vec<_> = op.blockers.iter().map(|b| b.map(f64::from)).collect();
    blockers.extend(
        boxes
            .iter()
            .copied()
            .filter(|b| (0..3).all(|i| b[i] < rect[i + 3] && b[i + 3] > rect[i])),
    );
    let mut edges = vec![rect[u], rect[u + 3]];
    let mut by_y = Vec::new();
    for b in &blockers {
        edges.extend([b[u], b[u + 3]]);
        by_y.push(b);
    }
    edges.sort_by(f64::total_cmp);
    by_y.sort_by(|a, b| a[1].total_cmp(&b[1]));
    let mut clear_area = 0.;
    for pair in edges.windows(2) {
        let (x, end) = (pair[0], pair[1]);
        if x < rect[u] || end > rect[u + 3] {
            continue;
        }
        let mut y = rect[1];
        for b in &by_y {
            if b[u] > x || b[u + 3] < end {
                continue;
            }
            clear_area += (end - x) * (b[1].min(rect[4]) - y).max(0.);
            y = y.max(b[4]);
        }
        clear_area += (end - x) * (rect[4] - y).max(0.);
    }
    Aperture {
        clear_area,
        blockers,
    }
}

use ashfox_bevy_foundation::{
    AssetKey,
    regional::{Box16, OpeningKind, RegionalInterior, RegionalLight, StructureRoomRecord},
};
use bevy::{
    asset::{Assets, Handle, RenderAssetUsages},
    camera::Exposure,
    ecs::{
        change_detection::{DetectChanges, DetectChangesMut, Ref},
        component::Component,
        entity::Entity,
        system::{Commands, Query, ResMut, SystemParam},
    },
    image::Image,
    math::{Vec3, Vec4},
    mesh::MeshTag,
    platform::collections::HashMap,
    render::render_resource::{Extent3d, TextureDimension, TextureFormat},
    time::Time,
    transform::components::GlobalTransform,
};
use bevy::{
    color::{Alpha, LinearRgba},
    pbr::MeshMaterial3d,
};
use std::f32::consts::PI;
use std::sync::Arc;

/// One building placement. Its emitters can be switched independently, even
/// when the same archetype stands several times in the same tile.
#[derive(Component, Clone)]
pub struct RoomLighting {
    /// Look owning this instance.
    pub key: AssetKey,
    /// Only a furnished building writes receiver cells.
    pub furnished: bool,
    rooms: Arc<[StructureRoomRecord]>,
    apertures: HashMap<String, HashMap<String, Aperture>>,
    pose_revision: u64,
    lamps: Arc<[RegionalLight]>,
    cells: Arc<[Option<FixtureCell>]>,
    scales: Vec<(f32, f32)>,
    overrides: HashMap<String, bool>,
    edited: bool,
    pivot: Vec3,
    origin: Vec3,
    scale: f32,
}

struct FixtureCell {
    center: Vec3,
    emits: bool,
    excludes: bool,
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
            rooms: Arc::from(interior.rooms.as_slice()),
            cells: Arc::default(),
            scales: vec![(0., 1.); interior.rooms.len()],
            apertures: Default::default(),
            pose_revision: 0,
            furnished: true,
            pivot: Vec3::ZERO,
            overrides: HashMap::default(),
            edited: false,
            lamps: lights
                .iter()
                .filter(|l| l.room.is_some())
                .cloned()
                .collect(),
            origin: Vec3::from_array(interior.origin.map(|x| x as f32)),
            scale,
        }
    }
    /// The exterior transform is based at the model origin, not its placement anchor.
    pub fn exterior(
        mut self,
        [x, z]: [f64; 2],
        targets: impl Iterator<Item = Option<([i32; 3], bool, bool)>>,
    ) -> Self {
        self.cells = targets
            .map(|t| {
                t.map(|(cell, emits, excludes)| FixtureCell {
                    center: self.origin + Vec3::from_array(cell.map(|n| n as f32 + 0.5)),
                    emits,
                    excludes,
                })
            })
            .collect();
        self.pivot = Vec3::new(x as f32, 0., z as f32);
        self.furnished = false;
        self
    }

    pub(crate) fn backing(&self, id: &str, building: Entity) -> Option<Backing> {
        let room = self
            .rooms
            .iter()
            .position(|r| r.id.rsplit('/').next() == Some(id))?;
        Some(Backing {
            building,
            room,
            revision: None,
        })
    }

    /// Set one authored switch. Returns false when this placement has no such source.
    pub fn set_emitter(&mut self, id: &str, on: bool) -> bool {
        let Some(e) = self
            .rooms
            .iter()
            .flat_map(|r| &r.emitters)
            .find(|e| e.id == id)
        else {
            return false;
        };
        self.edited = true;
        if on == e.default_on {
            self.overrides.remove(id);
        } else {
            self.overrides.insert(e.id.clone(), on);
        }
        true
    }

    /// Only changes from the authored state need to survive tile eviction.
    pub fn take_edits(&mut self) -> Option<&HashMap<String, bool>> {
        std::mem::take(&mut self.edited).then_some(&self.overrides)
    }

    /// Apply the state of the same placement from another tile level.
    pub fn restore(&mut self, switches: &HashMap<String, bool>) {
        self.overrides.clone_from(switches);
    }

    /// Recompute room power only if installed wattage changes. Off lamps still consume their share.
    pub fn install_lights(&mut self, mut lamps: Vec<RegionalLight>, off: &[usize]) {
        for (room, cache) in self.rooms.iter().zip(&mut self.scales) {
            let included = |l: &RegionalLight| {
                l.room.as_ref() == Some(&room.id)
                    && (l.members.is_empty() || room.emitters.iter().any(|e| e.id == l.id))
            };
            let total = lamps
                .iter()
                .filter(|l| included(l))
                .map(|l| l.intensity)
                .sum::<f32>();
            if total != cache.0 {
                let [a, b, c] =
                    [0, 1, 2].map(|i| ((room.clear[i + 3] - room.clear[i]) as f64 / 16.).max(1.));
                let radius = a * b * c / (a * b + a * c + b * c);
                *cache = (
                    total,
                    if total > 0. {
                        (28. * radius * radius / f64::from(total)).min(1.) as f32
                    } else {
                        1.
                    },
                );
            }
            for lamp in lamps.iter_mut().filter(|l| included(l)) {
                lamp.intensity *= cache.1;
            }
        }
        for &i in off {
            lamps[i].intensity = 0.;
        }
        self.lamps = lamps.into();
    }

    /// Replace the linked apertures on this placement only.
    pub fn update_openings(&mut self, boxes: &[[f64; 6]]) {
        self.pose_revision += 1;
        for room in self.rooms.iter() {
            for op in room.openings.iter().filter(|o| o.kind == OpeningKind::Door) {
                let aperture = effective_opening(op, boxes);
                self.apertures
                    .entry(room.id.clone())
                    .or_default()
                    .insert(op.id.clone(), aperture);
            }
        }
    }
    fn aperture(&self, room: &StructureRoomRecord, o: &RoomOpeningRecord) -> Option<&Aperture> {
        self.apertures.get(&room.id)?.get(&o.id)
    }
    fn clear(&self, room: &StructureRoomRecord, o: &RoomOpeningRecord) -> f32 {
        self.aperture(room, o)
            .map_or(o.clear_area as f32, |a| a.clear_area as f32)
    }
    fn bounds(&self, at: &GlobalTransform, b: Box16) -> [Vec3; 2] {
        self.project(at, b.map(f64::from))
    }
    fn project(&self, at: &GlobalTransform, b: [f64; 6]) -> [Vec3; 2] {
        let [x, y, z, u, v, w] = b.map(|c| c as f32 / 16.);
        // The room dimensions already include the scale of the structure root.
        let pose = at.to_isometry();
        let [a, b] = [Vec3::new(x, y, z), Vec3::new(u, v, w)]
            .map(|p| pose * ((self.pivot + self.origin + p) * self.scale));
        [a.min(b), a.max(b)]
    }

    fn fixture(&self, target: usize) -> Option<&RegionalLight> {
        self.lamps
            .iter()
            .find(|l| l.members.iter().any(|m| m.target == target))
    }

    /// Mesh and joint bindings keep the immutable target across lamp removals.
    pub fn source(&self, target: usize) -> Option<usize> {
        self.fixture(target).map(|_| target)
    }

    /// The lamp and its controlled parts share the same switch.
    pub fn powered(&self, target: usize) -> bool {
        self.fixture(target).is_some_and(|l| self.on(l))
    }

    fn on(&self, l: &RegionalLight) -> bool {
        l.radius > 0.
            && l.intensity > 0.
            && self.rooms.iter().any(|room| {
                l.room.as_ref() == Some(&room.id)
                    && self.overrides.get(&l.id).copied().unwrap_or_else(|| {
                        !room.emitters.iter().any(|e| e.id == l.id && !e.default_on)
                    })
            })
    }

    fn lamps<'a>(
        &'a self,
        room: &'a StructureRoomRecord,
        at: &'a GlobalTransform,
    ) -> impl Iterator<Item = (Vec3, Vec3, &'a RegionalLight)> {
        self.lamps
            .iter()
            .filter(move |l| l.room.as_ref() == Some(&room.id))
            .filter_map(move |l| self.lit(l, at).map(|(point, power)| (point, power, l)))
    }

    fn lit(&self, l: &RegionalLight, at: &GlobalTransform) -> Option<(Vec3, Vec3)> {
        if !self.on(l) {
            return None;
        }
        let rgb = crate::lamp_chromaticity(srgb_bytes_to_linear(
            parse_hex_srgb(&l.color, "light.color").ok()?,
        ));
        let point = at.to_isometry()
            * ((self.pivot + Vec3::from_array(l.position.map(|x| x as f32))) * self.scale);
        Some((point, Vec3::from_array(rgb) * l.intensity))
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
            .filter(|o| self.clear(room, o) > 0. && o.beyond == "exterior")
        {
            let [a, b] = self.bounds(at, o.rect);
            let ray = (a + b) * 0.5 - point;
            let normal = at.rotation() * Vec3::from_array(o.outward.map(|x| x as f32));
            let area = self.clear(room, o) * self.scale * self.scale / 256.;
            flux += sky(plan)
                * transmission(&o.kind)
                * normal.dot(ray.normalize_or_zero()).max(0.)
                * area
                / (area + ray.length_squared());
        }
        for (p, power, l) in self.lamps(room, at) {
            let d2 = p.distance_squared(point);
            flux += power * (1. - (d2 / l.radius.powi(2)).powi(2)).max(0.).powi(2) / d2.max(0.01);
        }
        flux * Vec3::from_array(plan.environment.ground_bounce_linear) / std::f32::consts::PI
    }

    fn radiance(
        &self,
        room: &StructureRoomRecord,
        at: &GlobalTransform,
        plan: &AshfoxLookPlan,
    ) -> Vec3 {
        let [min, max] = self.bounds(at, room.clear);
        let mut surfaces = RoomSurfaces::new(max - min);
        let mut incoming = Vec3::ZERO;
        let ground = Vec3::from_array(plan.environment.ground_bounce_linear);
        let diffuse = sky(plan) * PI * (Vec3::ONE + ground);
        let sun = plan.sun.direction_to_sun.as_vec3();
        // Project the beam onto the floor, bounded by the incident aperture flux.
        let slope = (sun.y / sun.x.hypot(sun.z)).clamp(0., 1.);
        let direct = Vec3::from_array(plan.sun.linear_rgb)
            * plan.sun.illuminance_lux
            * (ground + Vec3::splat(slope));
        for o in room.openings.iter().filter(|o| self.clear(room, o) > 0.) {
            let area = self.clear(room, o) * self.scale * self.scale / 256.;
            let normal = at.rotation() * Vec3::from_array(o.outward.map(|x| x as f32));
            if normal.y < 0. {
                surfaces.floor -= area;
            } else {
                surfaces.enclosure -= area;
            }
            if o.beyond == "exterior" {
                incoming +=
                    (diffuse + direct * normal.dot(sun).max(0.)) * (area * transmission(&o.kind));
            }
        }
        // Sample the resident bounce directly below each lamp. The isotropic
        // 4π and Lambertian 1/π cancel. Only gain minus one is indirect.
        let power: Vec3 = self
            .lamps(room, at)
            .map(|(point, power, lamp)| {
                let d2 = (point.y - min.y).max(0.).powi(2);
                let distance = d2.max(0.04);
                let cutoff = (1. - (distance / lamp.radius.powi(2)).powi(2)).max(0.);
                let falloff = cutoff * cutoff / distance;
                power * (4. * falloff * d2 / (surfaces.area + 4. * PI * d2))
            })
            .sum();
        // The opening sees wall return. Sum subsequent diffuse returns.
        let rho = surfaces.reflectance();
        let gain = rho / (1. - rho);
        let lamps = power * RoomSurfaces::WALL_REFLECTANCE;
        (lamps + incoming / (PI * surfaces.area)) * gain
    }

    // One leading cell per powered source, in lamp order. A cluster still
    // switches all its emitting faces, but only the lead houses the light.
    // Signed unit values drive UV1. Zero is unbound and two is caster-only.
    fn write_lamps(
        &self,
        room: &StructureRoomRecord,
        at: &GlobalTransform,
        rows: &mut Vec<Vec4>,
    ) -> (usize, Vec3) {
        let mut flux = Vec3::ZERO;
        let mut lights = Vec::new();
        let pose = at.to_isometry();
        let mut surfaces = Vec::new();
        for lamp in self
            .lamps
            .iter()
            .filter(|l| l.room.as_ref() == Some(&room.id))
        {
            let lit = self.lit(lamp, at);
            let mut lead = Vec4::ZERO;
            for member in &lamp.members {
                let Some(Some(cell)) = self.cells.get(member.target) else {
                    continue;
                };
                let center = pose * ((self.pivot + cell.center) * self.scale);
                if lit.is_some() && member.id == lamp.id && cell.excludes {
                    lead = center.extend(if cell.emits { 1. } else { 2. });
                } else if cell.emits {
                    surfaces.push(center.extend(if lit.is_some() { 1. } else { -1. }));
                }
            }
            if let Some((point, power)) = lit {
                flux += power * (4. * PI);
                rows.push(lead);
                lights.extend([point.extend(lamp.radius), power.extend(lamp.flicker)]);
            }
        }
        rows.extend(surfaces);
        let first = rows.len();
        rows.extend(lights);
        (first, flux)
    }

    fn write(
        &self,
        at: &GlobalTransform,
        plan: &AshfoxLookPlan,
        rows: &mut Vec<Vec4>,
        base: f32,
    ) -> [Vec4; 2] {
        // One skip range per placement. These bounds only cull candidates.
        let start = rows.len();
        let mut low = Vec3::INFINITY;
        let mut high = Vec3::NEG_INFINITY;
        for room in self.rooms.iter() {
            let [min, max] = self.bounds(at, room.clear);
            low = low.min(min);
            high = high.max(max);
            let mut receiver = Receiver::new(rows, min, max);
            let mut surfaces = RoomSurfaces::new(max - min);
            let mut incoming = Vec3::ZERO;
            write_runs(rows, &room.occluders, |b| self.bounds(at, b), false);
            // The upper room sees only the steps intersecting its floor.
            for owner in self.rooms.iter() {
                for o in &owner.openings {
                    let Some(treads) = &o.treads else { continue };
                    let lower = owner.id == room.id;
                    if !lower && o.beyond != room.id {
                        continue;
                    }
                    let mut flight: Vec<_> = treads
                        .iter()
                        .filter(|t| lower || t[4] > o.rect[1])
                        .map(|&t| self.bounds(at, t))
                        .collect();
                    flight.sort_unstable_by(|a, b| a[0].y.total_cmp(&b[0].y));
                    write_runs(rows, &flight, |step| step, true);
                }
            }
            receiver.portals = rows.len();
            // Stairs are recorded on the lower side only.
            for owner in self.rooms.iter() {
                for o in &owner.openings {
                    let reverse = owner.id != room.id;
                    if self.clear(owner, o) <= 0.
                        || (reverse && (o.kind != OpeningKind::Stair || o.beyond != room.id))
                    {
                        continue;
                    }
                    let other = if reverse { &owner.id } else { &o.beyond };
                    let [a, b] = self.bounds(at, o.rect);
                    let dir = at.rotation() * Vec3::from_array(o.outward.map(|x| x as f32));
                    let normal = if reverse { -dir } else { dir };
                    let area = self.clear(owner, o) * self.scale * self.scale / 256.;
                    if normal.y < 0. {
                        surfaces.floor -= area;
                    } else {
                        surfaces.enclosure -= area;
                    }
                    let outside = other == "exterior";
                    let tr = transmission(&o.kind);
                    let radiance = if outside {
                        // Flux at the aperture plane. The direct beam also has to
                        // pass the wall reveal and the native shadow map.
                        let cos = normal.dot(plan.sun.direction_to_sun.as_vec3()).max(0.);
                        incoming += Vec3::from_array(plan.sun.linear_rgb)
                            * (plan.sun.illuminance_lux * tr * cos * area);
                        sky(plan) * tr
                    } else {
                        let Some(next) = self.rooms.iter().find(|r| &r.id == other) else {
                            continue;
                        };
                        self.incident(next, at, (a + b) * 0.5, plan)
                    };
                    low = low.min(a);
                    high = high.max(b);
                    incoming += radiance * (area * PI);
                    let recesses = o
                        .recesses
                        .as_deref()
                        .filter(|_| reverse)
                        .unwrap_or_default();
                    rows.extend([
                        a.extend(area),
                        b.extend(
                            self.aperture(owner, o)
                                .map_or(o.blockers.len(), |a| a.blockers.len())
                                as f32,
                        ),
                        normal.round().extend(if outside { tr } else { 0. }),
                        // Only linked stairs have recesses. Exterior openings use
                        // that lane for the fixed leaf or pane plane.
                        radiance.extend(if outside {
                            o.reveal_split
                        } else {
                            recesses.len() as f32
                        }),
                    ]);
                    let aperture = self.aperture(owner, o);
                    let fixed = o
                        .blockers
                        .iter()
                        .filter(|_| aperture.is_none())
                        .chain(recesses)
                        .map(|b| b.map(f64::from));
                    for block in aperture
                        .into_iter()
                        .flat_map(|a| a.blockers.iter().copied())
                        .chain(fixed)
                    {
                        let [lo, hi] = self.project(at, block);
                        low = low.min(lo);
                        high = high.max(hi);
                        rows.extend([lo.extend(0.), hi.extend(0.)]);
                    }
                }
            }
            let cells = rows.len();
            let (first, flux) = self.write_lamps(room, at, rows);
            let indirect = incoming / (surfaces.area * PI);
            receiver.finish(
                rows,
                plan,
                base,
                (cells, first, self.scale * 0.5),
                surfaces.diffuse(flux),
                indirect,
            );
        }
        [
            low.extend(base + start as f32),
            high.extend(base + rows.len() as f32),
        ]
    }
}

// One shared skip tree per run, independent of lamp count. A negative
// skip spans partitions. Positive skips enter a height-sorted flight.
fn write_runs<T: Copy>(
    rows: &mut Vec<Vec4>,
    blocks: &[T],
    bounds: impl Fn(T) -> [Vec3; 2] + Copy,
    flight: bool,
) -> [Vec3; 2] {
    let start = rows.len();
    let grouped = blocks.len() > 4;
    let header = grouped || (flight && !blocks.is_empty());
    if header {
        rows.extend([Vec4::ZERO; 2]);
    }
    let mut min = Vec3::INFINITY;
    let mut max = Vec3::NEG_INFINITY;
    if grouped {
        for band in blocks.chunks(blocks.len().div_ceil(4)) {
            let [lo, hi] = write_runs(rows, band, bounds, flight);
            min = min.min(lo);
            max = max.max(hi);
        }
    } else {
        for &block in blocks {
            let [lo, hi] = bounds(block);
            min = min.min(lo);
            max = max.max(hi);
            rows.extend([lo.extend(0.), hi.extend(0.)]);
        }
    }
    if header {
        let skip = (rows.len() - start - 2) as f32;
        rows[start] = min.extend(if flight { skip } else { -skip });
        rows[start + 1] = max.extend(0.);
    }
    [min, max]
}

// The same receiver header precedes occluders, portals and lamps for both
// placed rooms and standalone sealed boxes.
struct Receiver {
    start: usize,
    portals: usize,
}

impl Receiver {
    fn new(rows: &mut Vec<Vec4>, min: Vec3, max: Vec3) -> Self {
        let start = rows.len();
        rows.extend([min.extend(0.), max.extend(0.), Vec4::ZERO, Vec4::ZERO]);
        Self {
            start,
            portals: rows.len(),
        }
    }

    fn finish(
        self,
        rows: &mut [Vec4],
        plan: &AshfoxLookPlan,
        base: f32,
        (cells, first, half): (usize, usize, f32),
        (gain, illuminance): (f32, f32),
        indirect: Vec3,
    ) {
        let albedo = Vec3::from_array(plan.environment.ground_bounce_linear) * gain;
        rows[self.start].w = base + rows.len() as f32;
        rows[self.start + 1].w = base + self.portals as f32;
        // The first pass is direct. Only subsequent room returns light a shadow.
        rows[self.start + 2] = Vec4::new(gain - 1., base + cells as f32, half, base + first as f32);
        rows[self.start + 3] = (indirect * albedo).extend(illuminance);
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
    Vec3::from_array(plan.sky.hemi_sky_linear) * (plan.sky.hemi_intensity / PI)
}

/// Primitive-local target indices in UV1 address this placement's lamp states.
#[derive(Component)]
pub struct FixtureSurface {
    /// Placed owner of the room lights.
    pub building: Entity,
    /// Lamp slots in the order used by this primitive.
    pub sources: Vec<Option<usize>>,
}

#[derive(Default)]
struct Field {
    revision: u64,
    placements: Vec<(Entity, u64, usize)>,
    end: usize,
    rows: Vec<Vec4>,
    image: Option<Handle<Image>>,
}

#[derive(Default, bevy::prelude::Resource)]
pub(crate) struct RoomWrites(std::sync::Mutex<Vec<RoomWrite>>);
type RoomWrite = (Handle<Image>, usize, Vec<u8>);

const ROOM_WIDTH: usize = 256;
const TEXEL_BYTES: usize = size_of::<Vec4>();

fn room_bytes(rows: &[Vec4], texels: usize) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(texels * TEXEL_BYTES);
    bytes.extend(
        rows.iter()
            .flat_map(|v| v.to_array())
            .flat_map(f32::to_ne_bytes),
    );
    bytes.resize(texels * TEXEL_BYTES, 0);
    bytes
}

pub(crate) fn upload_rooms(
    writes: bevy::render::Extract<bevy::prelude::Res<RoomWrites>>,
    images: bevy::prelude::Res<
        bevy::render::render_asset::RenderAssets<bevy::render::texture::GpuImage>,
    >,
    queue: bevy::prelude::Res<bevy::render::renderer::RenderQueue>,
) {
    use bevy::render::render_resource::TexelCopyBufferLayout;
    for (handle, mut offset, bytes) in writes.0.lock().unwrap().drain(..) {
        let Some(image) = images.get(handle.id()) else {
            continue;
        };
        let mut data = bytes.as_slice();
        while !data.is_empty() {
            let width = (ROOM_WIDTH - offset % ROOM_WIDTH).min(data.len() / TEXEL_BYTES);
            let mut target = image.texture.as_image_copy();
            target.origin.x = (offset % ROOM_WIDTH) as u32;
            target.origin.y = (offset / ROOM_WIDTH) as u32;
            let (line, rest) = data.split_at(width * TEXEL_BYTES);
            queue.write_texture(
                target,
                line,
                TexelCopyBufferLayout::default(),
                Extent3d {
                    width: width as u32,
                    ..Default::default()
                },
            );
            offset += width;
            data = rest;
        }
    }
}

impl Field {
    fn patch(
        &mut self,
        i: usize,
        rooms: &RoomLighting,
        at: &GlobalTransform,
        plan: &AshfoxLookPlan,
        writes: &mut Vec<RoomWrite>,
    ) -> bool {
        let start = self.rows[i * 2].w as usize;
        let mut data = Vec::new();
        let bounds = rooms.write(at, plan, &mut data, start as f32);
        let end = start + data.len();
        // An added lamp or a newly exposed aperture can grow this receiver.
        // Repack the field before publishing any partial writes in that case.
        if end > self.placements[i].2 {
            return false;
        }
        self.placements[i].1 = rooms.pose_revision;
        self.rows[start..end].copy_from_slice(&data);
        self.rows[2 * i..2 * i + 2].copy_from_slice(&bounds);
        for (offset, rows) in [(2 * i, bounds.as_slice()), (start, data.as_slice())] {
            let bytes = room_bytes(rows, rows.len());
            writes.push((self.image.clone().unwrap(), offset, bytes));
        }
        true
    }

    fn upload(&mut self, images: &mut Assets<Image>) {
        if self.rows.is_empty() {
            self.image = None;
            return;
        }
        let height = self.rows.len().div_ceil(ROOM_WIDTH);
        let image = Image::new(
            Extent3d {
                width: ROOM_WIDTH as u32,
                height: height as u32,
                depth_or_array_layers: 1,
            },
            TextureDimension::D2,
            room_bytes(&self.rows, ROOM_WIDTH * height),
            TextureFormat::Rgba32Float,
            RenderAssetUsages::RENDER_WORLD,
        );
        // Keep the binding valid while Bevy prepares the replacement receiver data.
        let handle = self.image.get_or_insert_with(|| images.reserve_handle());
        images.insert(handle.id(), image).expect("live room image");
    }

    fn meter(&self, eye: Vec3) -> Option<(MeteredRoom, f32)> {
        let first = self.rows.first()?.w as usize;
        for i in (0..first).step_by(2) {
            let mut row = self.rows[i].w as usize;
            let mut index = 0;
            while row < self.rows[i + 1].w as usize {
                let min = self.rows[row];
                if eye.cmpge(min.truncate()).all() && eye.cmplt(self.rows[row + 1].truncate()).all()
                {
                    let room = match self.placements.get(i / 2) {
                        Some(&(entity, _, _)) => MeteredRoom::Placed(entity, index),
                        None => MeteredRoom::Standalone(i / 2 - self.placements.len()),
                    };
                    return Some((room, self.rows[row + 3].w));
                }
                row = min.w as usize;
                index += 1;
            }
        }
        None
    }
}

/// Dark limit of the current look at an eye under committed terrain.
#[derive(Component)]
pub struct ShelteredEye(pub f32);

#[derive(Component, Default, PartialEq)]
pub(crate) enum MeteredRoom {
    #[default]
    Outside,
    Sheltered,
    Placed(Entity, usize),
    Standalone(usize),
}

type RoomCamera = (
    Ref<'static, AshfoxLookCamera>,
    &'static GlobalTransform,
    &'static mut Exposure,
    Option<&'static ShelteredEye>,
    Option<&'static ashfox_bevy_foundation::regional::acoustics::Observation>,
    Option<&'static mut MeteredRoom>,
);

/// Weight of the distant radiance over the resident view. Kept separate
/// from RoomLighting so camera motion does not invalidate the receiver field.
#[derive(Component)]
pub struct WindowOpacity(pub f32);

/// A translucent window receiver driven by the placed room.
#[derive(Component)]
pub struct Backing {
    building: Entity,
    room: usize,
    revision: Option<u64>,
}

#[derive(SystemParam)]
pub(crate) struct RoomBindings<'w, 's> {
    opacity: Query<'w, 's, Ref<'static, WindowOpacity>>,
    panes: Query<
        'w,
        's,
        (
            &'static mut Backing,
            &'static MeshMaterial3d<crate::post::AshfoxAirMaterial>,
        ),
    >,
    materials: ResMut<'w, Assets<crate::post::AshfoxAirMaterial>>,
    surfaces: Query<'w, 's, (Entity, &'static FixtureSurface, Option<&'static MeshTag>)>,
    added: Query<'w, 's, (), bevy::ecs::query::Added<FixtureSurface>>,
    pub(crate) fields: ResMut<'w, RoomFields>,
    placements: Query<
        'w,
        's,
        (
            Entity,
            Ref<'static, RoomLighting>,
            Ref<'static, GlobalTransform>,
        ),
    >,
    writes: bevy::prelude::ResMut<'w, RoomWrites>,
    images: ResMut<'w, Assets<Image>>,
    cameras: Query<'w, 's, RoomCamera>,
    points: Query<
        'w,
        's,
        (
            &'static crate::render::AshfoxLookPointLight,
            &'static bevy::light::PointLight,
            &'static GlobalTransform,
        ),
    >,
    commands: Commands<'w, 's>,
}

/// Shared room records read by static and editable materials.
#[derive(Default, bevy::prelude::Resource)]
pub struct RoomFields(HashMap<AssetKey, Field>);

/// Updates the room records after placement transforms are final.
#[derive(Debug, Clone, PartialEq, Eq, Hash, bevy::prelude::SystemSet)]
pub struct SyncRoomFields;

impl RoomFields {
    /// The receiver range and texture for one active look.
    pub fn binding(&self, key: &AssetKey) -> (u32, Option<Handle<Image>>) {
        let Some(field) = self.0.get(key) else {
            return (0, None);
        };
        (field.end as u32, field.image.clone())
    }
}

impl RoomBindings<'_, '_> {
    pub(crate) fn sync(&mut self, registry: &AshfoxLookRegistry, time: Option<&Time>) {
        for (mut pane, material) in &mut self.panes {
            let Ok((_, building, at)) = self.placements.get(pane.building) else {
                continue;
            };
            let Some(plan) = registry.get(&building.key) else {
                continue;
            };
            let opacity = self.opacity.get(pane.building).ok();
            let relight =
                pane.revision != Some(plan.revision) || building.is_changed() || at.is_changed();
            if !relight && !opacity.as_ref().is_some_and(|alpha| alpha.is_changed()) {
                continue;
            }
            if let Some(mut mat) = self.materials.get_mut(&material.0) {
                mat.base
                    .base_color
                    .set_alpha(opacity.map_or(1., |alpha| alpha.0));
                if !relight {
                    continue;
                }
                let rgb = building.radiance(&building.rooms[pane.room], &at, plan);
                mat.base.emissive = LinearRgba::new(rgb.x, rgb.y, rgb.z, 1.);
                pane.revision = Some(plan.revision);
            }
        }
        self.fields.0.retain(|key, _| registry.get(key).is_some());
        for (plan, rooms) in registry.plans.values() {
            let field = self.fields.0.entry(plan.source_key.clone()).or_default();
            let placed = self
                .placements
                .iter()
                .filter(|(_, r, _)| r.furnished && r.key == plan.source_key);
            let count = placed.clone().count();
            let mut pending = Vec::new();
            if self.added.is_empty()
                && field.revision == plan.revision
                && field.placements.len() == count
                && placed.clone().enumerate().all(|(i, (id, r, t))| {
                    let (prior, revision, _) = field.placements[i];
                    if prior != id || t.is_changed() {
                        return false;
                    }
                    !r.is_changed()
                        || (!r.edited
                            && revision != r.pose_revision
                            && field.patch(i, &r, &t, plan, &mut pending))
                })
            {
                if !pending.is_empty() {
                    self.writes.0.get_mut().unwrap().extend(pending);
                }
                continue;
            }
            {
                field.placements.clear();
                field.rows.clear();
                // Contiguous bounds let the GPU reject a placement without
                // following dependent offsets through the room records.
                field.rows.resize(2 * (count + rooms.len()), Vec4::ZERO);
                for (index, (id, rooms, at)) in placed.enumerate() {
                    let bounds = rooms.write(&at, plan, &mut field.rows, 0.);
                    field.rows[index * 2..index * 2 + 2].copy_from_slice(&bounds);
                    field
                        .placements
                        .push((id, rooms.pose_revision, field.rows.len()));
                }
                for (index, room) in rooms.iter().enumerate() {
                    let index = (count + index) * 2;
                    field.rows[index] = room.min.extend(field.rows.len() as f32);
                    let receiver = Receiver::new(&mut field.rows, room.min, room.max);
                    let first = field.rows.len();
                    field.rows.extend_from_slice(&room.lamps);
                    receiver.finish(
                        &mut field.rows,
                        plan,
                        0.,
                        (first, first, 0.),
                        (room.gain, room.illuminance),
                        Vec3::ZERO,
                    );
                    field.rows[index + 1] = room.max.extend(field.rows.len() as f32);
                }
                // Append the per-instance emission mask after the receiver records.
                // Zero leaves ordinary emission alone, negative is off, positive is on.
                field.end = field.rows.len();
                for (entity, surface, tag) in &self.surfaces {
                    let Ok((_, owner, _)) = self.placements.get(surface.building) else {
                        continue;
                    };
                    if owner.key != plan.source_key {
                        continue;
                    }
                    let offset = if owner.furnished {
                        let first = field.rows.len() as u32;
                        for slots in surface.sources.chunks(4) {
                            let mut row = Vec4::ZERO;
                            for (i, slot) in slots.iter().enumerate() {
                                if let Some(source) = slot {
                                    row[i] = if owner.powered(*source) { 1. } else { -1. };
                                }
                            }
                            field.rows.push(row);
                        }
                        first
                    } else {
                        0
                    };
                    if tag.is_none_or(|t| t.value != offset) {
                        self.commands.entity(entity).insert(MeshTag::new(offset));
                    }
                }
                field.revision = plan.revision;

                field.upload(&mut self.images);
            }
        }
        for (cam, at, mut ev, sheltered, sample, metered) in &mut self.cameras {
            let room = self
                .fields
                .0
                .get(&cam.key)
                .and_then(|f| f.meter(at.translation()));
            let (identity, meter) = if let Some((id, lux)) = room {
                (id, Some(lux))
            } else if sheltered.is_some() || sample.is_some_and(|s| s.field.sky < 1.) {
                let lux = self
                    .points
                    .iter()
                    .filter(|(source, _, _)| source.key == cam.key)
                    .map(|(_, light, pos)| {
                        let d2 = pos.translation().distance_squared(at.translation());
                        let cosine = (1. - (d2 / light.range.powi(2)).powi(2)).max(0.).powi(2);
                        light.intensity * cosine / (4. * PI * d2.max(0.01))
                    })
                    .sum();
                (MeteredRoom::Sheltered, Some(lux))
            } else {
                (MeteredRoom::Outside, None)
            };
            if let Some(mut metered) = metered {
                metered.set_if_neq(identity);
            }
            let Some(plan) = registry.get(&cam.key) else {
                continue;
            };
            let exposure = plan.exposure;
            let target = meter.map_or(exposure.ev100, |lux| {
                let lux = sample.map_or(lux, |eye| {
                    // Sky access estimates the share of daylight-lit surfaces, even in shade.
                    // Add diffuse and projected direct illuminance before converting lux to EV.
                    let horizontal = plan.sky.hemi_intensity
                        + plan.sun.illuminance_lux * plan.sun.direction_to_sun.y.max(0.) as f32;
                    lux + horizontal * eye.field.sky as f32 + 1.2 * PI * eye.field.block as f32
                });
                let [lo, hi] = exposure.limits;
                let lo = sheltered.map_or(lo, |limit| {
                    crate::exposure_ev_to_ev100(exposure.exposure_ev, limit.0)
                });
                let local = ((lux / (1.2 * PI)).log2() - exposure.exposure_ev as f32).clamp(lo, hi);
                let openness = sample.map_or(0., |s| s.room.openness as f32);
                local + (exposure.ev100 - local) * openness
            });
            let dt = time.map_or(0., Time::delta_secs);
            if ev.ev100 == target {
                continue;
            }
            // Start a new binding or camera cut at its own meter reading.
            if cam.is_changed() || ev.is_changed() || sample.is_some_and(|s| s.reset) {
                ev.ev100 = target;
            } else {
                // Higher EV100 reduces light. Adapt to bright rooms faster.
                let speed = if target > ev.ev100 { 4. } else { 2. };
                ev.ev100 += (target - ev.ev100) * (1. - (-dt * speed).exp());
            }
        }
    }
}
