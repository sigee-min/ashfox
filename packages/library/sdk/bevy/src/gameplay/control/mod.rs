//! Upright f64 capsule motion against one frozen spatial snapshot.
//! Supply pose/refit with a zero prediction horizon. Advance the epoch when
//! residency, revision, transforms, velocities or actor placement change.
use super::SpatialReader;
use ashfox_bevy_animation::LocalTravel;
use ashfox_bevy_foundation::regional::spatial::{
    Hit, Layer, Path, Probe, SpatialAllowance, SpatialQuery, SpatialScratch, SpatialWorld, Surface,
};
use bevy::math::DVec3 as V;
use std::sync::Arc;

type Contact = Hit<Arc<str>, Arc<Surface>>;
const EPS: f64 = 1e-9;

/// Dimensions and forces in world metres and seconds.
#[derive(Clone, Copy)]
pub struct CapsuleConfig {
    /// Total height, including end caps.
    pub height: f64,
    /// Radius of both hemispheres.
    pub radius: f64,
    /// Maximum ascent and snap distance.
    pub step_height: f64,
    /// Cosine of the steepest walkable slope.
    pub min_ground_y: f64,
    /// Downward acceleration in m/s².
    pub gravity: f64,
    /// Takeoff speed in m/s.
    pub jump_speed: f64,
    /// Drag per second at full immersion.
    pub water_drag: f64,
    /// Fraction of gravity cancelled at full immersion.
    pub buoyancy: f64,
}

/// Exactly one proposal per fixed interval.
#[derive(Clone, Copy)]
pub enum CapsuleTravel {
    /// Host velocity in m/s.
    Host(V),
    /// Extracted travel in metres.
    Root(LocalTravel),
}

/// Commands that expire at the end of this step.
#[derive(Default, Clone, Copy)]
pub struct CapsuleIntent<'a> {
    /// Jump from a walkable support.
    pub jump: bool,
    /// Velocity change in m/s.
    pub impulse: V,
    /// Matching feature and exact support chord for rotation, replacing linear carry.
    pub support: Option<(&'a str, V)>,
}

/// Simulation state at the capsule foot.
pub struct CapsuleMotion {
    /// World metres.
    pub position: V,
    /// Previous local frame for root translation, positive yaw turns +Z toward +X.
    pub yaw_radians: f64,
    /// Force-driven m/s, excluding host and root travel.
    pub velocity: V,
    /// Supporting feature in this revision.
    pub ground_id: Option<Arc<str>>,
    /// Upward normal or zero.
    pub ground_normal: V,
    /// Vertical fraction below the canonical waterline.
    pub immersion: f64,
    /// Grounded, airborne or swimming.
    pub mode: &'static str,
    /// Applied displacement in metres, including carry and recovery.
    pub actual: V,
    /// Proposed minus actual, never banked.
    pub rejected: V,
    /// Last opposing feature.
    pub contact_id: Option<Arc<str>>,
    /// Ok, blocked, invalid, truncated or unknown.
    pub status: &'static str,
    settled_epoch: Option<u64>,
}
impl CapsuleMotion {
    /// Spawn with no momentum.
    pub fn new(position: V) -> Self {
        Self {
            position,
            yaw_radians: 0.,
            velocity: V::ZERO,
            ground_id: None,
            ground_normal: V::ZERO,
            immersion: 0.,
            mode: "airborne",
            actual: V::ZERO,
            rejected: V::ZERO,
            contact_id: None,
            status: "ok",
            settled_epoch: None,
        }
    }
}

/// Reusable query storage for one sequential lane.
pub struct CapsuleControl {
    config: CapsuleConfig,
    capsule: SpatialQuery,
    point: SpatialQuery,
    water: SpatialQuery,
}

type Checked<T> = Result<T, &'static str>;
fn query<'a>(reader: &'a mut SpatialReader<'_>, q: &SpatialQuery) -> Checked<&'a [Contact]> {
    let answer = reader.world.query(q, reader.scratch, reader.allowance);
    match answer.status {
        "hit" | "miss" => Ok(answer.hits),
        status => Err(status),
    }
}
fn cast(
    q: &mut SpatialQuery,
    world: &mut SpatialReader<'_>,
    start: V,
    dir: V,
    travel: f64,
) -> Checked<Option<Contact>> {
    q.origin = start.into();
    q.path = Path::Cast {
        direction: dir.into(),
        travel,
    };
    // Resolve coplanar contacts in ordinal feature order across f64 solvers.
    let mut best: Option<&Contact> = None;
    let mut end = f64::INFINITY;
    for h in query(world, q)? {
        if h.distance > end {
            break;
        }
        if !matches!(q.probe, Probe::Point) && h.normal.dot(dir) >= -EPS / travel.max(1.) {
            continue;
        }
        if best.is_none() {
            end = h.distance + 1e-12;
        }
        if best.is_none_or(|b| h.id.encode_utf16().cmp(b.id.encode_utf16()).is_lt()) {
            best = Some(h)
        }
    }
    Ok(best.cloned())
}
impl CapsuleControl {
    /// Allocate once with an optional actor exclusion.
    pub fn new(c: CapsuleConfig, exclude: Option<String>) -> Self {
        assert!(
            c.radius > 0.
                && c.height >= 2. * c.radius
                && c.step_height >= 0.
                && c.min_ground_y > 0.
                && c.min_ground_y <= 1.
                && c.gravity >= 0.
                && c.jump_speed >= 0.
                && c.water_drag >= 0.
                && c.buoyancy >= 0.
                && (c.height
                    + c.step_height
                    + c.gravity
                    + c.jump_speed
                    + c.water_drag
                    + c.buoyancy)
                    .is_finite()
        );
        let solids = vec![
            Layer::Terrain,
            Layer::Bridge,
            Layer::Structure,
            Layer::Door,
            Layer::Model,
        ];
        let make = |probe, layers| SpatialQuery {
            origin: [0.; 3],
            probe,
            path: Path::Overlap,
            layers: Some(layers),
            limit: 16,
            exclude: exclude.clone(),
        };
        Self {
            config: c,
            capsule: make(
                Probe::Capsule {
                    axis: [0., c.height / 2. - c.radius, 0.],
                    radius: c.radius,
                },
                solids.clone(),
            ),
            point: make(Probe::Point, solids),
            water: make(Probe::Point, vec![Layer::Water]),
        }
    }
    fn sweep(
        &mut self,
        w: &mut SpatialReader<'_>,
        p: V,
        dir: V,
        d: f64,
    ) -> Checked<Option<Contact>> {
        cast(
            &mut self.capsule,
            w,
            p + V::Y * (self.config.height / 2.),
            dir,
            d,
        )
    }
    fn wet(&mut self, w: &mut SpatialReader<'_>, p: V) -> Checked<f64> {
        let h = self.config.height;
        Ok(cast(&mut self.water, w, p + V::Y * h, V::NEG_Y, h)?
            .map_or(0., |hit| 1. - hit.distance / h))
    }
    fn recover(&mut self, w: &mut SpatialReader<'_>, mut p: V) -> Checked<V> {
        let half = self.config.height / 2.;
        let r = self.config.radius;
        for _ in 0..5 {
            self.capsule.origin = (p + V::Y * half).into();
            self.capsule.path = Path::Overlap;
            let (mut depth, mut normal) = (EPS, V::ZERO);
            for h in query(w, &self.capsule)? {
                let n = h.normal;
                let d = r + (half - r) * n.y.abs() + (h.point - p).dot(n) - half * n.y;
                if d > depth {
                    depth = d;
                    normal = n;
                }
            }
            if depth == EPS {
                return Ok(p);
            }
            p += normal * depth;
        }
        Err("blocked")
    }
    // Distinguish a tread lip from a steep slope at the original solid witness.
    fn support(&mut self, w: &mut SpatialReader<'_>, h: Contact) -> Checked<Option<Contact>> {
        if h.normal.y >= self.config.min_ground_y {
            return Ok(Some(h));
        }
        if h.normal.y <= EPS || self.config.step_height == 0. {
            return Ok(None);
        }
        Ok(cast(
            &mut self.point,
            w,
            h.point + (V::Y - h.normal.with_y(0.)) * (EPS * 8.),
            V::NEG_Y,
            EPS * 16.,
        )?
        .filter(|top| top.id == h.id && top.normal.y >= self.config.min_ground_y))
    }
    fn rise(&mut self, w: &mut SpatialReader<'_>, p: V, dir: V, left: V) -> Checked<Option<V>> {
        let lift = self.config.step_height;
        if lift == 0. || self.sweep(w, p, V::Y, lift)?.is_some() {
            return Ok(None);
        }
        let raised = p + V::Y * lift;
        if self.sweep(w, raised, dir, left.length())?.is_some() {
            return Ok(None);
        }
        let end = raised + left;
        if let Some(hit) = self.sweep(w, end, V::NEG_Y, lift + EPS)? {
            let drop = hit.distance;
            if self.support(w, hit)?.is_some() {
                return Ok(Some(end - V::Y * drop));
            }
        }
        Ok(None)
    }
    // Keep downhill slide without converting drive into a climb on steep faces.
    fn clip(&self, motion: &mut V, n: V) {
        let limit = motion.y.max(0.);
        *motion -= n * motion.dot(n).min(0.);
        if n.y > 0. && n.y < self.config.min_ground_y && motion.y > limit {
            let correction = (motion.y - limit) * n.y / (n.x * n.x + n.z * n.z);
            *motion = (*motion + n * correction).with_y(limit);
        }
    }
    fn slide(
        &mut self,
        w: &mut SpatialReader<'_>,
        mut p: V,
        v: &mut V,
        mut left: V,
        walk: bool,
    ) -> Checked<(V, Option<Arc<str>>)> {
        let mut first = V::ZERO;
        let mut contact = None;
        for i in 0..4 {
            if left.length_squared() <= EPS * EPS {
                break;
            }
            let dir = left.normalize();
            let Some(hit) = self.sweep(w, p, dir, left.length())? else {
                return Ok((p + left, contact));
            };
            contact = Some(hit.id);
            if i == 0
                && walk
                && let Some(end) = self.rise(w, p, dir, left)?
            {
                return Ok((end, contact));
            }
            p += dir * hit.distance;
            left -= dir * hit.distance;
            let n = hit.normal;
            self.clip(v, n);
            self.clip(&mut left, n);
            if i == 0 {
                first = n
            } else if left.dot(first) < 0. {
                let crease = first.cross(n).normalize_or_zero();
                left = crease * left.dot(crease);
            }
        }
        Ok((p, contact))
    }
    fn advance(
        &mut self,
        w: &mut SpatialReader<'_>,
        epoch: u64,
        s: &mut CapsuleMotion,
        intent: CapsuleIntent,
        dt: f64,
    ) -> Checked<()> {
        let c = self.config;
        let settled = s.settled_epoch.take() == Some(epoch)
            && !intent.jump
            && intent.impulse == V::ZERO
            && intent.support.is_none();
        if settled && s.rejected == V::ZERO {
            s.settled_epoch = Some(epoch);
            return Ok(());
        }
        let mut p = s.position;
        let mut v = s.velocity;
        let mut carry = V::ZERO;
        let walking = if settled {
            s.rejected *= 1. / (1. + c.water_drag * s.immersion * dt);
            true
        } else {
            p = self.recover(w, s.position)?;
            let wet = self.wet(w, p)?;
            let floor = self.sweep(w, p, V::NEG_Y, EPS)?;
            let ground = match floor {
                Some(h) => self.support(w, h)?,
                None => None,
            };
            if let Some(h) = &ground {
                carry = intent
                    .support
                    .filter(|(id, _)| *id == h.id.as_ref())
                    .map_or(h.velocity * dt, |(_, d)| d);
                v.y = if intent.jump {
                    c.jump_speed
                } else {
                    v.y.max(0.)
                };
            }
            v += intent.impulse;
            let force = c.gravity * (wet * c.buoyancy - 1.);
            if ground.is_none() || v.y > 0. || force > 0. {
                v.y += dt * force;
            }
            let drag = 1. / (1. + c.water_drag * wet * dt);
            v *= drag;
            s.rejected = s.rejected * drag + v * dt + carry;
            ground.is_some()
        };
        if !s.rejected.length_squared().is_finite() {
            s.rejected = V::ZERO;
            return Err("invalid");
        }
        let walk = walking && s.rejected.y == 0. && v.y == 0.;
        let contact;
        (p, contact) = self.slide(w, p, &mut v, s.rejected, walk)?;
        let drop = if walk { c.step_height + EPS } else { EPS };
        let mut support = None;
        if let Some(h) = self.sweep(w, p, V::NEG_Y, drop)? {
            let distance = h.distance;
            support = self.support(w, h)?;
            if support.is_some() {
                p.y -= distance;
                v.y = v.y.max(0.)
            }
        }
        s.immersion = self.wet(w, p)?;
        s.contact_id = contact;
        s.ground_normal = support.as_ref().map_or(V::ZERO, |h| h.normal);
        let stationary = support.as_ref().is_some_and(|h| h.velocity == V::ZERO);
        s.ground_id = support.map(|h| h.id);
        s.mode = if s.ground_id.is_some() {
            "grounded"
        } else if s.immersion > 0. {
            "swimming"
        } else {
            "airborne"
        };
        s.velocity = v;
        s.actual = p - s.position;
        s.position = p;
        s.rejected -= s.actual;
        if stationary && v == V::ZERO && carry == V::ZERO && s.immersion * c.buoyancy <= 1. {
            s.settled_epoch = Some(epoch)
        }
        Ok(())
    }
    /// Advance in place. Any incomplete query preserves the prior pose and momentum.
    pub fn step<'a>(
        &mut self,
        w: &mut SpatialReader<'_>,
        epoch: u64,
        s: &'a mut CapsuleMotion,
        intent: CapsuleIntent,
        travel: CapsuleTravel,
        dt: f64,
    ) -> &'a CapsuleMotion {
        s.contact_id = None;
        s.status = "ok";
        s.actual = V::ZERO;
        s.rejected = V::ZERO;
        if !dt.is_finite() || dt <= 0. {
            s.status = "invalid";
            return s;
        }
        let mut yaw = s.yaw_radians;
        s.rejected = match travel {
            CapsuleTravel::Host(v) => v * dt,
            CapsuleTravel::Root(d) => {
                let (sin, cos) = yaw.sin_cos();
                yaw += d.radians;
                let t = d.translation;
                V::new(cos * t.x + sin * t.z, t.y, cos * t.z - sin * t.x)
            }
        };
        if !yaw.is_finite() {
            s.status = "invalid";
            s.rejected = V::ZERO;
        } else if let Err(status) = self.advance(w, epoch, s, intent, dt) {
            s.status = status
        } else {
            s.yaw_radians = yaw;
        }
        s
    }
}

use super::entities::{EntityPose, EntityStep};
use crate::{AshfoxInstance, AshfoxOriginConfig, OriginAnchor};
use bevy::prelude::*;

/// Attach to a free instance root. Write input before EntityStep::Movement.
/// Extracted root travel replaces host velocity for that interval.
#[derive(Component)]
pub struct CapsuleMotor {
    /// World velocity in m/s, retained until changed.
    pub velocity: V,
    /// Take off once.
    pub jump: bool,
    /// One velocity change in m/s.
    pub impulse: V,
    /// One exact support chord in metres, keyed by the supporting feature.
    pub support: Option<(Arc<str>, V)>,
    control: CapsuleControl,
    motion: Option<CapsuleMotion>,
    rotation: Option<Quat>,
}

impl CapsuleMotor {
    /// Bind query exclusion to this instance's collider.
    pub fn new(config: CapsuleConfig, instance: &AshfoxInstance) -> Self {
        Self {
            velocity: V::ZERO,
            jump: false,
            impulse: V::ZERO,
            support: None,
            control: CapsuleControl::new(config, Some(instance.key.as_str().to_owned())),
            motion: None,
            rotation: None,
        }
    }
    /// Seed persistent forces before the candidate world's first collision step.
    pub fn resume_motion(&mut self, position: V, rotation: Quat, saved: &crate::DeltaMotion) {
        self.reset();
        let mut motion = CapsuleMotion::new(position);
        motion.velocity = saved.velocity.into();
        motion.yaw_radians = saved.yaw;
        self.rotation = Some(rotation);
        self.motion = Some(motion);
    }
    /// Last committed fixed step, including rejected motion and query status.
    pub fn motion(&self) -> Option<&CapsuleMotion> {
        self.motion.as_ref()
    }
    pub(super) fn reset(&mut self) {
        self.motion = None;
        self.rotation = None;
        self.velocity = V::ZERO;
        self.jump = false;
        self.impulse = V::ZERO;
        self.support = None;
    }
}

fn move_capsules(
    time: Res<Time<Fixed>>,
    world: Option<Res<SpatialWorld>>,
    allowance: Option<ResMut<SpatialAllowance>>,
    mut scratch: Local<SpatialScratch>,
    anchor: Res<OriginAnchor>,
    config: Res<AshfoxOriginConfig>,
    mut roots: Query<(&mut EntityPose, &mut Transform, &mut CapsuleMotor)>,
) {
    let (Some(world), Some(mut allowance)) = (world, allowance) else {
        return;
    };
    let epoch = world.epoch();
    let origin = anchor.cell.0.as_dvec3() * config.cell_size_m;
    for (mut pose, mut transform, mut motor) in &mut roots {
        if !pose.movable {
            continue;
        }
        let m = &mut *motor;
        let prev = pose.previous;
        let state = m
            .motion
            .get_or_insert_with(|| CapsuleMotion::new(origin + prev.translation.as_dvec3()));
        // Keep f64 simulation coordinates across f32 presentation updates.
        if (state.position - origin).as_vec3() != prev.translation {
            state.position = origin + prev.translation.as_dvec3();
            state.settled_epoch = None;
        }
        if m.rotation != Some(prev.rotation) {
            let facing = prev.rotation.as_dquat().normalize() * V::Z;
            state.yaw_radians = facing.x.atan2(facing.z);
            m.rotation = Some(prev.rotation);
        }
        let yaw = state.yaw_radians;
        let support = m.support.take();
        let intent = CapsuleIntent {
            jump: std::mem::take(&mut m.jump),
            impulse: std::mem::take(&mut m.impulse),
            support: support.as_ref().map(|(id, delta)| (id.as_ref(), *delta)),
        };
        let travel = pose
            .travel
            .take()
            .map_or(CapsuleTravel::Host(m.velocity), CapsuleTravel::Root);
        m.control.step(
            &mut SpatialReader {
                world: &world,
                scratch: &mut scratch,
                allowance: &mut allowance,
            },
            epoch,
            state,
            intent,
            travel,
            time.timestep().as_secs_f64(),
        );
        if state.status == "ok" {
            let mut next = prev;
            next.translation = (state.position - origin).as_vec3();
            next.rotate_y((state.yaw_radians - yaw) as f32);
            m.rotation = Some(next.rotation);
            transform.set_if_neq(next);
        }
    }
}
pub(crate) fn install(app: &mut App) {
    app.add_systems(FixedUpdate, move_capsules.in_set(EntityStep::Movement));
}
