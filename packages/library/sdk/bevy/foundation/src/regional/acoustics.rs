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
}
/// Listener measurement with no direct-path attenuation.
#[derive(Clone, Debug, Default)]
pub struct RoomState {
    /// Fraction of six known casts.
    pub confidence: f64,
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
        let mut known = 0.;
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
                    known += 1.;
                }
                continue;
            };
            known += 1.;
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
            confidence: known / 6.,
            openness: if known > 0. { 1. - hits / known } else { 0. },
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
        }
        Ok(serde_json::from_slice::<Scene>(scene)?.soundscape.acoustics)
    }
}
