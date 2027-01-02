//! Metres, seconds, hertz and linear gain. Mirrors spec/acoustics.ts.
use super::spatial::{
    Layer, Path, Probe, SpatialAllowance, SpatialQuery, SpatialScratch, SpatialWorld, Surface,
};
use bevy::math::DVec3;
use serde::Deserialize;
use std::collections::BTreeMap;

#[derive(Deserialize)]
struct Boundary {
    absorption: [f64; 3],
    reflection: [f64; 3],
    profile: Option<String>,
}
#[derive(Deserialize)]
struct Zone {
    min: [f64; 3],
    max: [f64; 3],
    fade: f64,
    profile: String,
}
#[derive(Deserialize)]
struct Profile {
    impulse: String,
    rt60: Option<f64>,
    damping: Option<f64>,
    send: Option<f64>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Impulse {
    er_gain: f64,
    fdn_gain: f64,
    width: f64,
}
/// Acoustic data from a regional scene, already ordered by priority and id.
#[derive(Deserialize, Default)]
pub struct RoomProgram {
    surfaces: BTreeMap<String, Boundary>,
    profiles: BTreeMap<String, Profile>,
    zones: Vec<Zone>,
    impulses: BTreeMap<String, Impulse>,
    #[serde(skip)]
    water_reach: f64,
}
/// Listener measurement with no direct-path attenuation.
#[derive(Clone, Debug, Default)]
pub struct RoomState {
    /// Origin of the last complete measurement, retained through gaps.
    pub measured_at: Option<DVec3>,
    /// Escape fraction of known casts.
    pub openness: f64,
    /// Opposing spans in metres.
    pub size: [f64; 3],
    /// Round trips in seconds.
    pub reflections: [f64; 6],
    /// Decay to minus sixty dB in seconds.
    pub rt60: f64,
    /// High-frequency cutoff in hertz.
    pub damping: f64,
    /// Linear wet gain.
    pub send: f64,
    /// Selected impulse asset.
    pub impulse: String,
    /// Early gain, diffuse gain and stereo width from the selected impulse program.
    pub response: [f64; 3],
}
impl RoomState {
    fn outdoors() -> Self {
        Self {
            openness: 1.,
            ..Self::default()
        }
    }

    fn apply(&mut self, profile: Option<&Profile>, w: f64) {
        let Some(p) = profile.filter(|_| w > 0.) else {
            return;
        };
        if w >= 0.5 {
            self.impulse.clone_from(&p.impulse);
        }
        for (a, b) in [
            (&mut self.rt60, p.rt60),
            (&mut self.damping, p.damping),
            (&mut self.send, p.send),
        ] {
            if let Some(b) = b {
                *a += (b - *a) * w;
            }
        }
    }
    /// Smooth only scalar controls. A change of impulse is crossfaded by the mixer.
    pub fn smooth(&mut self, old: &Self, dt: f64) {
        let w = (-dt / 0.12).exp();
        for (a, b) in [
            (&mut self.rt60, old.rt60),
            (&mut self.damping, old.damping),
            (&mut self.send, old.send),
            (&mut self.openness, old.openness),
        ]
        .into_iter()
        .chain(self.size.iter_mut().zip(old.size))
        .chain(self.reflections.iter_mut().zip(old.reflections))
        .chain(self.response.iter_mut().zip(old.response))
        {
            *a += (b - *a) * w;
        }
    }
}
/// Committed light and precipitation at the observer in world coordinates.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct LocalField {
    /// Unobstructed vertical path for rain.
    pub rain: bool,
    /// Diffuse sky irradiance fraction.
    pub sky: f64,
    /// Local emissive channel.
    pub block: f64,
}

impl LocalField {
    /// Open air when no complete reading is available.
    pub const OUTDOORS: Self = Self {
        rain: true,
        sky: 1.,
        block: 0.,
    };
}

/// A single environmental observation, shared by co-located eyes and ears.
#[derive(bevy::prelude::Component, Clone)]
pub struct Observation {
    /// World-space metres.
    pub at: DVec3,
    /// Committed geometry supplying this observation.
    pub revision: super::RegionalRevision,
    /// Precipitation and light.
    pub field: LocalField,
    /// Sky and block light on the surfaces around the observer, for exposure.
    pub lit: [f64; 2],
    /// Connected liquid at the observer.
    pub body: Option<usize>,
    /// Distance to reachable surface water in metres.
    pub water: f64,
    /// Local return.
    pub room: RoomState,
    /// Invalidate temporal consumers on cuts.
    pub reset: bool,
}
impl Observation {
    fn outdoors(&mut self) {
        self.field = LocalField::OUTDOORS;
        self.lit = [1., 0.];
        self.room = RoomState::outdoors();
    }

    /// Smooth continuous controls only. Contact, rain and water ownership are discrete.
    pub fn blend(&mut self, previous: Option<&Self>, dt: f64) {
        let Some(old) = previous.filter(|o| o.at.distance(self.at) <= 8.) else {
            return;
        };
        if self.room.measured_at.is_none() {
            let [a, b] = [&old.revision, &self.revision];
            self.reset = a != b || old.room.measured_at.is_some();
            if (&a.world, &a.base_digest, a.generation) == (&b.world, &b.base_digest, b.generation)
                && old
                    .room
                    .measured_at
                    .is_some_and(|p| p.distance(self.at) <= 8.)
            {
                self.field = old.field;
                self.lit = old.lit;
                self.room = old.room.clone();
                self.reset = false;
            }
        } else if old.room.measured_at.is_some() && old.revision == self.revision && dt > 0. {
            self.reset = false;
            self.room.smooth(&old.room, dt);
            let w = (-dt / 0.12).exp();
            self.field.sky += (old.field.sky - self.field.sky) * w;
            self.field.block += (old.field.block - self.field.block) * w;
            for (a, b) in self.lit.iter_mut().zip(old.lit) {
                *a += (b - *a) * w;
            }
        }
    }
    /// A cut severs all temporal links with the previous position.
    pub fn matches(&self, world: &SpatialWorld, at: DVec3) -> bool {
        &self.revision == world.revision() && self.at.distance(at) <= 8.
    }
}

/// One reader reuses both the world scratch and the cast descriptor.
pub struct RoomProbe {
    query: SpatialQuery,
    scratch: SpatialScratch,
}
impl RoomProbe {
    /// Retains no geometry.
    pub fn new(world: &SpatialWorld) -> Self {
        Self {
            query: SpatialQuery {
                origin: [0.; 3],
                probe: Probe::Point,
                path: Path::Overlap,
                limit: 1,
                layers: Some(vec![
                    Layer::Terrain,
                    Layer::Bridge,
                    Layer::Structure,
                    Layer::Door,
                    Layer::Model,
                ]),
                exclude: None,
            },
            scratch: world.scratch(),
        }
    }
    /// Cast to just before the emitter. Missing data is distinct from a clear path.
    pub fn obstructed(
        &mut self,
        world: &SpatialWorld,
        credit: &mut SpatialAllowance,
        ear: DVec3,
        source: DVec3,
    ) -> Option<bool> {
        let v = source - ear;
        if v.length() <= 0.1 {
            return Some(false);
        }
        self.query.origin = ear.into();
        self.query.path = Path::Cast {
            direction: v.normalize().into(),
            travel: (v.length() - 0.08).min(24.),
        };
        let r = world.query(&self.query, &mut self.scratch, credit);
        if !r.hits.is_empty() {
            Some(true)
        } else {
            (r.status == "miss").then_some(false)
        }
    }
    fn connected_water(
        &mut self,
        world: &SpatialWorld,
        credit: &mut SpatialAllowance,
        at: DVec3,
        reach: f64,
    ) -> f64 {
        if reach <= 0. {
            return f64::INFINITY;
        }
        let query = SpatialQuery {
            origin: at.into(),
            probe: Probe::Capsule {
                axis: [0.; 3],
                radius: reach,
            },
            path: Path::Overlap,
            layers: Some(vec![Layer::Water]),
            limit: 16,
            exclude: None,
        };
        let answer = world.query(&query, &mut self.scratch, credit);
        let nearest = answer
            .hits
            .iter()
            .map(|h| {
                if h.medium
                    .as_ref()
                    .is_some_and(|m| m.medium.direction[1] != 0)
                {
                    h.point
                } else {
                    h.point.with_y(h.interval[1])
                }
            })
            .min_by(|a, b| at.distance_squared(*a).total_cmp(&at.distance_squared(*b)));
        if let Some(p) = nearest
            && at.distance(p) <= reach
            && self.obstructed(world, credit, at, p) == Some(false)
        {
            return at.distance(p);
        }
        f64::INFINITY
    }

    /// An observation whose exposure light is read from the surfaces around `at`.
    /// Blend after caching to keep held readings out of the measurement cache.
    pub fn observe_light(
        &mut self,
        world: &SpatialWorld,
        credit: &mut SpatialAllowance,
        at: DVec3,
        program: &RoomProgram,
        header: Option<&super::RegionalHeader>,
        light: impl Fn(DVec3) -> Option<LocalField>,
    ) -> Observation {
        let mut sample = self.observe(world, credit, at, program, header, light(at));
        if !(sample.field.rain && sample.field.sky >= 1.) {
            match self.surface_light(world, credit, at, light) {
                Some(Some(lit)) => sample.lit = lit,
                Some(None) => {}
                None => sample.outdoors(),
            }
        }
        sample
    }

    /// Mean committed sky and block light on the surfaces around `at`, weighted by the
    /// area each of fourteen casts stands for. None where a surface has no matching
    /// light, Some(None) where no surface is within reach.
    fn surface_light(
        &mut self,
        world: &SpatialWorld,
        credit: &mut SpatialAllowance,
        at: DVec3,
        light: impl Fn(DVec3) -> Option<LocalField>,
    ) -> Option<Option<[f64; 2]>> {
        let (mut area, mut sum) = (0., [0.; 2]);
        // Six axes and eight corners.
        for i in 0..14 {
            let direction = if i < 6 {
                let mut axis = DVec3::ZERO;
                axis[i / 2] = if i % 2 == 0 { 1. } else { -1. };
                axis
            } else {
                let side = |bit: usize| if (i - 6) & bit != 0 { 1. } else { -1. };
                DVec3::new(side(1), side(2), side(4)).normalize()
            };
            self.query.origin = at.into();
            self.query.path = Path::Cast {
                direction: direction.into(),
                travel: 8.,
            };
            let answer = world.query(&self.query, &mut self.scratch, credit);
            if answer.status == "miss" {
                continue;
            }
            let hit = answer.hits.first()?;
            // The air just before the contact holds the light that reaches the surface.
            let found = light(at + direction * (hit.distance - 0.01).max(0.))?;
            let weight = hit.distance * hit.distance;
            area += weight;
            sum[0] += found.sky * weight;
            sum[1] += found.block * weight;
        }
        Some((area > 0.).then(|| sum.map(|v| v / area)))
    }

    /// Six axial casts, one medium query and at most two water queries.
    pub fn observe(
        &mut self,
        world: &SpatialWorld,
        credit: &mut SpatialAllowance,
        at: DVec3,
        program: &RoomProgram,
        header: Option<&super::RegionalHeader>,
        field: Option<LocalField>,
    ) -> Observation {
        let body = world
            .medium_at(at, 0., None, &mut self.scratch, credit)
            .filter(|s| s.weight > 0.)
            .and_then(|s| s.medium)
            .map(|m| m.medium.body as usize);
        let water = if body.is_some() {
            0.
        } else {
            self.connected_water(world, credit, at, program.water_reach)
        };
        let mut room = field.map_or_else(RoomState::outdoors, |_| {
            self.measure(world, credit, at, program, header)
        });
        let field = field
            .filter(|_| room.measured_at.is_some())
            .unwrap_or(LocalField::OUTDOORS);
        room.openness = room.openness.max(field.sky);
        Observation {
            at,
            revision: world.revision().clone(),
            field,
            lit: [field.sky, field.block],
            body,
            water,
            room,
            reset: true,
        }
    }

    /// Sample one revision. An incomplete result must never replace a complete room as open.
    pub fn measure(
        &mut self,
        world: &SpatialWorld,
        credit: &mut SpatialAllowance,
        ear: DVec3,
        program: &RoomProgram,
        header: Option<&super::RegionalHeader>,
    ) -> RoomState {
        self.query.origin = ear.into();
        let mut hits: f64 = 0.;
        let mut energy = [0.; 3];
        let mut room = None;
        let mut profile = None;
        let mut rays = [24.; 6];
        for (i, d) in rays.iter_mut().enumerate() {
            let mut direction = [0.; 3];
            direction[i / 2] = if i % 2 == 0 { 1. } else { -1. };
            self.query.path = Path::Cast {
                direction,
                travel: 24.,
            };
            let answer = world.query(&self.query, &mut self.scratch, credit);
            let Some(h) = answer.hits.first() else {
                if answer.status == "miss" {
                    continue;
                }
                return RoomState::outdoors();
            };
            hits += 1.;
            *d = h.distance;
            room = room.or_else(|| world.acoustic_space(ear, &h.entity, header?));
            let boundary = match h.surface.as_ref() {
                Surface::Name(name) => program.surfaces.get(name),
                Surface::Index(n) => program.surfaces.get(&n.to_string()),
            };
            profile = profile.or_else(|| boundary.and_then(|b| b.profile.as_ref()));
            for (j, value) in energy.iter_mut().enumerate() {
                *value += boundary.map_or(0.58, |b| (b.reflection[j] + 1. - b.absorption[j]) * 0.5);
            }
        }
        let size: [f64; 3] = std::array::from_fn(|i| (rays[i * 2] + rays[i * 2 + 1]).max(0.5));
        let span = size.iter().product::<f64>().cbrt();
        let enclosed = ((hits - 2.) / 4.).clamp(0., 1.) * if rays[2] == 24. { 0.25 } else { 1. };
        let reflect = (energy[0] + 2. * energy[1]) / (3. * hits.max(1.));
        let mut state = RoomState {
            measured_at: Some(ear),
            openness: 1. - hits / 6.,
            size,
            reflections: rays.map(|d| (2. * d / 343.).max(0.002)),
            rt60: (0.06 + enclosed * span * 0.024 / (1. - reflect).max(0.12)).min(2.),
            damping: 800. + energy[2] / hits.max(1.) * 12000.,
            send: enclosed * (0.12 + 0.31 * reflect),
            impulse: String::new(),
            response: [0.5, 0.6, 1.],
        };
        if matches!(room, Some("open" | "outdoor")) {
            state.send = 0.;
        } else if enclosed > 0. {
            if let Some(space) = room {
                profile = program.surfaces.get(space).and_then(|b| b.profile.as_ref());
            }
            state.apply(profile.and_then(|p| program.profiles.get(p)), 1.);
        }
        for z in program.zones.iter().take(64) {
            let depth = (0..3).fold(z.fade, |d, i| {
                d.min(ear[i] - z.min[i]).min(z.max[i] - ear[i])
            });
            state.apply(program.profiles.get(&z.profile), depth / z.fade);
        }
        if let Some(ir) = program.impulses.get(&state.impulse) {
            state.response = [ir.er_gain, ir.fdn_gain, ir.width];
        }
        state
    }
}
impl RoomProgram {
    /// Read the acoustic section without retaining the rest of the scene.
    pub fn read(scene: &[u8]) -> Result<Self, serde_json::Error> {
        #[derive(Deserialize)]
        struct Scene {
            soundscape: Soundscape,
        }
        #[derive(Deserialize)]
        struct Soundscape {
            acoustics: RoomProgram,
            #[serde(default)]
            rules: Vec<Rule>,
        }
        #[derive(Deserialize)]
        struct Rule {
            #[serde(rename = "nearWaterMeters")]
            reach: Option<f64>,
        }
        let Soundscape {
            mut acoustics,
            rules,
        } = serde_json::from_slice::<Scene>(scene)?.soundscape;
        acoustics.water_reach = rules.iter().filter_map(|r| r.reach).fold(0., f64::max);
        Ok(acoustics)
    }
}
