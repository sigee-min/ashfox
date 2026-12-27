//! Call Combat::cue for each EntityCue in EntityStep::Dispatch, then Combat::step
//! once per fixed interval after pose publication. Keep absolute metres across
//! origin changes. Damage, filtering and projectile penetration belong to the game.
use super::SpatialReader;
use crate::{
    AshfoxInstance,
    animation::{CueEdge, CueSemantic},
    foundation::regional::spatial::{Frame, Layer, Path, Probe, SpatialQuery, Surface},
};
use ashfox_bevy::gameplay::entities::EntityCue;
use bevy::{
    math::{DMat3, DQuat, DVec3 as V, Vec2},
    prelude::Resource,
};
use std::{collections::HashSet, sync::Arc};
mod sweep;
use sweep::*;

/// One sphere along a weapon or over an authored region. Provide consecutive
/// rigid poses with resolved root and support motion. Split turns >= π upstream.
#[derive(Clone, Copy)]
pub struct CombatSphere {
    /// Previous absolute bone or socket frame.
    pub previous: Frame,
    /// Current absolute frame.
    pub current: Frame,
    /// Local metres.
    pub offset: V,
    /// World metres.
    pub radius: f64,
}
/// A posed hurt region or blocking volume.
pub struct HurtVolume {
    /// Shape in bone space.
    pub sphere: CombatSphere,
    /// Stable authored zone.
    pub region: Arc<str>,
    /// Material name or layer.
    pub surface: Arc<Surface>,
    /// Stops a swing.
    pub blocking: bool,
}
/// Supply every resident participant, including those without attack shapes.
/// Posed volumes replace movement colliders during combat.
pub struct CombatBody<'a> {
    /// Stable entity generation.
    pub instance: &'a AshfoxInstance,
    /// Spatial identifiers of attached gear.
    pub equipment: &'a [&'a str],
    /// Active weapon shapes.
    pub attacks: &'a [CombatSphere],
    /// Posed target regions.
    pub hurt: &'a [HurtVolume],
}
/// A ray is instantaneous. A projectile follows constant acceleration in m/s².
#[derive(Clone, Copy)]
pub enum CombatShot {
    /// Origin, displacement and radius in metres.
    Ray(V, V, f64),
    /// Origin, initial velocity, gravity, radius and lifetime in seconds.
    Ballistic(V, V, V, f64, f64),
}
/// Shared identity and timing from an existing fixed-step boundary.
#[derive(Clone)]
pub struct CombatCue {
    /// Source.
    pub instance: AshfoxInstance,
    /// Play generation.
    pub generation: u64,
    /// Loop index.
    pub cycle: u64,
    /// Clip-local window.
    pub event_id: Arc<str>,
    /// HitWindow, IFrame or ProjectileRelease.
    pub semantic: CueSemantic,
    /// Inclusive opening or exclusive close.
    pub edge: CueEdge,
    /// Absolute crossing seconds.
    pub time: f64,
    /// End of delivering step, for replay rejection.
    pub end_seconds: f64,
}
impl CombatCue {
    /// Map clip seconds through the current cycle start at normal speed.
    pub fn from_entity(c: &EntityCue, cycle_start: f64) -> Self {
        let e = &c.event;
        let [start, end] = c.interval;
        Self {
            instance: c.instance.clone(),
            generation: e.generation,
            cycle: e.cue.cycle,
            event_id: e.event_id.as_str().into(),
            semantic: e.semantic,
            edge: e.cue.edge,
            time: if e.reason.is_some() {
                start
            } else {
                (cycle_start + f64::from(e.time)).clamp(start, end)
            },
            end_seconds: end,
        }
    }
}
/// Ordered observation. The host owns all consequences.
pub struct CombatContact {
    /// Source action.
    pub action: CombatCue,
    /// Absolute seconds.
    pub time: f64,
    /// Distance on an instantaneous ray, zero for timed contacts.
    pub distance: f64,
    /// World witness.
    pub point: V,
    /// Outward unit vector.
    pub normal: V,
    /// Absent on spatial geometry.
    pub target: Option<AshfoxInstance>,
    /// Hurt region or spatial feature.
    pub region: Arc<str>,
    /// Original material.
    pub surface: Arc<Surface>,
    /// Impact response lookup.
    pub material_key: String,
    /// Obstructs a melee swing.
    pub blocking: bool,
    /// IFrame active at contact.
    pub immune: bool,
}
struct Window {
    cue: CombatCue,
    end: f64,
    shot: Option<CombatShot>,
    repeat: bool,
    seen: HashSet<Result<u64, Arc<str>>>,
    stopped: bool,
}
impl Window {
    fn ray(&self) -> bool {
        matches!(self.shot, Some(CombatShot::Ray(..)))
    }
    fn matches(&self, c: &CombatCue) -> bool {
        let a = &self.cue;
        (a.instance.owner, a.generation, a.cycle, &a.event_id)
            == (c.instance.owner, c.generation, c.cycle, &c.event_id)
    }
}
struct Candidate {
    window: usize,
    volume: usize,
    hit: CombatContact,
}
/// Fixed-step combat state. No work or heap traffic without live windows.
#[derive(Resource)]
pub struct Combat {
    windows: Vec<Window>,
    candidates: Vec<Candidate>,
    through: f64,
    /// Maximum combined chord error in metres.
    pub tolerance: f64,
    /// Maximum subdivisions per shape and fixed tick.
    pub max_steps: usize,
    /// Host mapping to audio and visual response keys.
    pub material: fn(&Surface) -> String,
}
impl Default for Combat {
    fn default() -> Self {
        Self {
            windows: vec![],
            candidates: vec![],
            through: f64::NEG_INFINITY,
            tolerance: 0.0001,
            max_steps: 128,
            material: |s| match s {
                Surface::Name(n) => n.clone(),
                Surface::Index(i) => i.to_string(),
            },
        }
    }
}
impl Combat {
    /// Capture after contact publication, mapping runtime targets back to stable IDs.
    pub fn settled(
        &self,
        end: f64,
        bindings: &crate::DeltaBindings,
    ) -> Option<Vec<crate::DeltaWindow>> {
        use crate::{DeltaKind, DeltaProjectile, DeltaWindow};
        if self.through != end && (!self.windows.is_empty() || self.through.is_finite()) {
            return None;
        }
        let ids: std::collections::BTreeMap<_, _> = bindings
            .actors
            .iter()
            .map(|(id, a)| (a.owner, id))
            .collect();
        let mut rows = Vec::new();
        for w in &self.windows {
            if w.stopped || w.cue.time > end || w.end <= end {
                return None;
            }
            let kind = match w.cue.semantic {
                CueSemantic::HitWindow => DeltaKind::HitWindow,
                CueSemantic::IFrame => DeltaKind::IFrame,
                CueSemantic::ProjectileRelease => DeltaKind::ProjectileRelease,
                _ => return None,
            };
            let projectile = match w.shot {
                Some(CombatShot::Ballistic(o, v, g, radius, lifetime)) => Some(DeltaProjectile {
                    origin: o.into(),
                    velocity: v.into(),
                    gravity: g.into(),
                    radius,
                    lifetime,
                }),
                Some(CombatShot::Ray(..)) => return None,
                None => None,
            };
            let mut targets = Vec::new();
            let mut features = Vec::new();
            for hit in &w.seen {
                match hit {
                    Ok(owner) => {
                        if let Some(id) = ids.get(owner) {
                            targets.push(id.to_string())
                        }
                    }
                    Err(name) => features.push(name.to_string()),
                }
            }
            rows.push(DeltaWindow {
                id: w.cue.instance.key.to_string(),
                event: w.cue.event_id.to_string(),
                cycle: w.cue.cycle,
                kind,
                start: w.cue.time,
                repeat: w.repeat,
                targets,
                features,
                projectile,
            });
        }
        Some(rows)
    }

    /// Restore open intervals and prior contacts without replaying releases.
    pub fn hydrate(
        &mut self,
        doc: &crate::DeltaDocument,
        bindings: &crate::DeltaBindings,
    ) -> Option<()> {
        use crate::DeltaKind;
        if !self.windows.is_empty() || self.through.is_finite() {
            return None;
        }
        let end = doc.tick as f64 * doc.period;
        for w in &doc.windows {
            let shot = w.projectile.as_ref().map(|p| {
                CombatShot::Ballistic(
                    p.origin.into(),
                    p.velocity.into(),
                    p.gravity.into(),
                    p.radius,
                    p.lifetime,
                )
            });
            let semantic = match w.kind {
                DeltaKind::HitWindow => CueSemantic::HitWindow,
                DeltaKind::IFrame => CueSemantic::IFrame,
                DeltaKind::ProjectileRelease => CueSemantic::ProjectileRelease,
            };
            let cue = CombatCue {
                instance: bindings.actors.get(&w.id)?.clone(),
                generation: if shot.is_some() {
                    0
                } else {
                    *bindings.plays.get(&w.id)?
                },
                cycle: w.cycle,
                event_id: w.event.as_str().into(),
                semantic,
                edge: if shot.is_some() {
                    CueEdge::Point
                } else {
                    CueEdge::Open
                },
                time: w.start,
                end_seconds: end,
            };
            let mut seen: HashSet<_> = w
                .features
                .iter()
                .map(|s| Err(Arc::from(s.as_str())))
                .collect();
            for id in &w.targets {
                seen.insert(Ok(bindings.actors.get(id)?.owner));
            }
            self.windows.push(Window {
                cue,
                end: w
                    .projectile
                    .as_ref()
                    .map_or(f64::INFINITY, |p| w.start + p.lifetime),
                shot,
                repeat: w.repeat,
                seen,
                stopped: false,
            });
        }
        self.through = end;
        Some(())
    }
    /// Pass a shot only at release. Repeat permits one contact per target per tick.
    pub fn cue(&mut self, c: CombatCue, shot: Option<CombatShot>, repeat: bool) {
        if c.end_seconds <= self.through {
            return;
        }
        let shot = match c.semantic {
            CueSemantic::ProjectileRelease if c.edge == CueEdge::Point && shot.is_some() => shot,
            CueSemantic::HitWindow | CueSemantic::IFrame => None,
            _ => return,
        };
        if let Some(w) = self.windows.iter_mut().find(|w| w.matches(&c)) {
            if c.edge == CueEdge::Close {
                w.end = w.end.min(c.time)
            }
            return;
        }
        if shot.is_none() && c.edge != CueEdge::Open {
            return;
        }
        let end = match shot {
            Some(CombatShot::Ballistic(_, _, _, _, life)) => c.time + life,
            _ => f64::INFINITY,
        };
        self.windows.push(Window {
            cue: c,
            end,
            shot,
            repeat,
            seen: HashSet::new(),
            stopped: false,
        });
    }
    /// Return true from visit to continue a shot. False from step means incomplete
    /// work and no published contacts. Retry the same interval after restoring budget.
    pub fn step(
        &mut self,
        start: f64,
        end: f64,
        bodies: &[CombatBody],
        world: Option<&mut SpatialReader<'_>>,
        mut visit: impl FnMut(&CombatContact) -> bool,
    ) -> bool {
        if end <= self.through {
            return true;
        }
        if end <= start
            || !(end - start).is_finite()
            || self.tolerance <= 0.
            || !self.tolerance.is_finite()
            || self.max_steps == 0
        {
            return false;
        }
        if self.windows.is_empty() {
            self.through = end;
            return true;
        }
        self.candidates.clear();
        let mut batch = Batch::new(start, end, bodies, world, self);
        for (index, w) in self.windows.iter().enumerate() {
            if w.cue.semantic == CueSemantic::IFrame || w.cue.time > end {
                continue;
            }
            if let Some(body) = bodies
                .iter()
                .find(|b| b.instance.owner == w.cue.instance.owner)
                && !batch.sweep(index, w, body, &mut self.candidates)
            {
                return false;
            }
        }
        self.candidates.sort_by(order);
        for candidate in &mut self.candidates {
            let h = &mut candidate.hit;
            let w = &self.windows[candidate.window];
            if w.stopped || h.time >= w.end {
                continue;
            }
            h.immune = h.target.as_ref().is_some_and(|t| {
                self.windows.iter().any(|i| {
                    i.cue.semantic == CueSemantic::IFrame
                        && i.cue.instance.owner == t.owner
                        && i.cue.time <= h.time
                        && h.time < i.end
                })
            });
            let w = &mut self.windows[candidate.window];
            if !w.seen.insert(
                h.target
                    .as_ref()
                    .map(|t| t.owner)
                    .ok_or_else(|| h.region.clone()),
            ) {
                if w.shot.is_none() && h.blocking {
                    w.stopped = true;
                }
                continue;
            }
            let proceed = visit(h);
            w.stopped = if w.shot.is_some() {
                !proceed
            } else {
                h.blocking
            };
        }
        self.through = end;
        self.windows.retain_mut(|w| {
            if w.repeat {
                w.seen.clear()
            }
            !w.stopped
                && w.end > end
                && !w.ray()
                && bodies
                    .iter()
                    .any(|b| b.instance.owner == w.cue.instance.owner)
        });
        true
    }
}

/// Opt in with hitstop and a user shake gain in [0,1]. Pass fixed tick plus overstep.
pub fn sample_impact(
    hit: &ashfox_bevy::impact::ImpactPlayback,
    now: f64,
    hitstop: bool,
    shake: f64,
    reduced_motion: bool,
) -> (f32, Vec2) {
    let age = (now - hit.tick as f64) / hit.hz;
    let scale =
        if hitstop && hit.intensity > 0. && (0. ..(hit.stop / hit.hz).min(0.09)).contains(&age) {
            0.
        } else {
            1.
        };
    let mut offset = Vec2::ZERO;
    if let Some((amplitude, ticks)) = hit.shake
        && !reduced_motion
        && shake.is_finite()
        && (0. ..(ticks / hit.hz).min(0.2)).contains(&age)
    {
        let t = age / (ticks / hit.hz).min(0.2);
        let power = amplitude.min(0.035) * hit.intensity * shake.clamp(0., 1.) * (1. - t).powi(2);
        let sign = if hit.seed & 1 == 1 { 1. } else { -1. };
        offset = Vec2::new(
            (sign * (t * 11.).cos() * power) as f32,
            ((t * 16.).cos() * power * 0.55) as f32,
        );
    }
    (scale, offset)
}
