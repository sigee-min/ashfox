//! Generation-scoped seats and cargo. Run in FixedUpdate against the movement
//! snapshot. Publish the returned root once in place of the free motor.
//!
//! The runtime installs the Mounts resource. In EntityStep::Movement, call
//! maintain after lifecycle changes and drive before proposing carrier motion.
//! Bind a port to its GameSpace and Instance::frame(Some(&space.bone)).
//! For example, reserve a load with mounts.reserve(&host, body, carrier, id).
//! Pass its token, current root, reach in metres and fixed tick in MountRequest
//! to mounts.load(&mut host, &mut reader, request) with a SpatialReader. Cancel before committing
//! if the approach is interrupted. Each attempt consumes its token.
//!
//! Remove CapsuleMotor while mounted. Apply the accepted absolute root relative
//! to the current origin. A failed follow rejects the carrier proposal. Use view
//! for the presentation copy. Restore the motor with the release velocity as
//! an impulse after dismount. Keep colliders bound throughout.
use super::SpatialReader;
use crate::AshfoxInstance;
use ashfox_bevy::foundation::{
    assets::game::{GameSpace, SpaceRole},
    regional::spatial::{Frame, Layer, Path, Probe, SpatialQuery},
};
use bevy::{
    math::{DMat3 as M, DQuat, DVec3 as V, EulerRot},
    prelude::Resource,
};
use std::collections::BTreeMap;

/// An authored space and the current absolute frame of its parent bone.
pub struct MountPort<'a> {
    /// Verified locator.
    pub space: &'a GameSpace,
    /// Current parent pose in absolute metres.
    pub bone: Frame,
    /// Designates a driving seat.
    pub driver: bool,
}
/// Actor-local envelope of the occupied pose in metres.
#[derive(Clone)]
pub enum MountProbe {
    /// Freight envelope.
    Box {
        /// Local centre.
        center: V,
        /// Positive half sizes.
        half: V,
    },
    /// Limb, torso or sphere.
    Capsule {
        /// Local centre.
        center: V,
        /// From centre to a cap centre.
        axis: V,
        /// Cap radius in metres.
        radius: f64,
    },
}
/// Supported dimensions and projecting body parts.
#[derive(Clone)]
pub struct MountBody {
    /// Live actor or load.
    pub instance: AshfoxInstance,
    /// Required port kind.
    pub role: SpaceRole,
    /// Supported volume in socket axes.
    pub size: V,
    /// Upright free motor dimensions (radius, height) for a rider.
    pub capsule: Option<(f64, f64)>,
    /// Root relative to the bottom centre.
    pub offset: V,
    /// Complete occupied envelope.
    pub probes: Vec<MountProbe>,
}
/// Absolute foot target with a downward support cast.
pub struct MountLanding {
    /// Start of the vertical cast.
    pub above: V,
    /// Maximum drop in metres.
    pub drop: f64,
    /// Water surface is eligible or was selected.
    pub water: bool,
}
/// World-space root and inherited chord velocity in m/s.
#[derive(Clone)]
pub struct MountRelease {
    /// Accepted root pose.
    pub frame: Frame,
    /// Inherited velocity.
    pub velocity: V,
    /// Landing feature, absent during recovery.
    pub support: Option<String>,
    /// True on a water landing.
    pub water: bool,
}
/// Host-defined input axes mapped by game rules to forces.
#[derive(Clone, Copy)]
pub struct MountInput {
    /// Turning input.
    pub steering: f64,
    /// Braking input.
    pub brake: f64,
    /// Forward or reverse input.
    pub propulsion: f64,
}
/// Host authority decisions.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum MountOperation {
    /// Enter a seat.
    Board,
    /// Insert freight.
    Load,
    /// Move between two ports.
    Transfer,
    /// Remove freight.
    Unload,
    /// Return to free movement.
    Dismount,
}
/// Sample one committed revision. Control hands steering, brake, propulsion
/// and camera focus over together. Recover holds the last clear pose until safe.
pub trait MountHost {
    /// Check residency and generation.
    fn active(&self, actor: &AshfoxInstance) -> bool;
    /// Read the current locator and bone pose.
    fn port(&self, carrier: &AshfoxInstance, id: &str) -> Option<MountPort<'_>>;
    /// Validate game permissions at commit.
    fn authorize(&self, action: MountOperation, actor: &AshfoxInstance, port: &MountPort) -> bool;
    /// Route controls and camera, or restore free movement.
    fn control(&mut self, actor: &AshfoxInstance, carrier: Option<&AshfoxInstance>);
    /// Retain ownership while finding a safe landing.
    fn recover(&mut self, actor: &AshfoxInstance, last: MountRelease);
}
fn same(a: &AshfoxInstance, b: &AshfoxInstance) -> bool {
    a.key == b.key && a.owner == b.owner
}
fn linear(f: Frame) -> M {
    M::from_cols_array_2d(&f.basis)
}
impl MountPort<'_> {
    fn socket(&self) -> Frame {
        let s = self.space;
        let [x, y, z] = s.rotation.map(f64::to_radians);
        let mut basis = M::from_quat(DQuat::from_euler(EulerRot::XYZ, x, y, z));
        if s.mirror {
            basis.x_axis *= -1.;
        }
        self.bone.compose(Frame {
            pos: s.origin,
            basis: basis.to_cols_array_2d(),
        })
    }
    fn root(socket: Frame, b: &MountBody) -> Frame {
        Frame {
            pos: socket.point(b.offset).into(),
            ..socket
        }
    }
    fn route(&self, body: &MountBody, out: bool) -> [Frame; 3] {
        let f = self.socket();
        let lifted = body.offset + V::Y * self.space.lift;
        let side = if out {
            self.space.exit
        } else {
            self.space.entry
        };
        [body.offset, lifted, lifted + V::from(side)].map(|p| Frame {
            pos: f.point(p).into(),
            ..f
        })
    }
}
struct Landing {
    velocity: V,
    pos: V,
    entity: String,
    id: String,
    water: bool,
}
impl MountBody {
    fn query(&self, origin: V, probe: Probe, path: Path, water: bool) -> SpatialQuery {
        let mut layers = vec![
            Layer::Model,
            Layer::Terrain,
            Layer::Bridge,
            Layer::Structure,
            Layer::Door,
        ];
        if water {
            layers.push(Layer::Water);
        }
        SpatialQuery {
            origin: origin.into(),
            probe,
            path,
            layers: Some(layers),
            limit: 16,
            exclude: Some(self.instance.key.as_str().to_owned()),
        }
    }
    fn contact(
        &self,
        w: &mut SpatialReader<'_>,
        origin: V,
        travel: f64,
        water: bool,
    ) -> Option<Landing> {
        let q = self.query(
            origin,
            Probe::Point,
            Path::Cast {
                direction: [0., -1., 0.],
                travel,
            },
            water,
        );
        let answer = w.world.query(&q, w.scratch, w.allowance);
        let h = answer.hits.first()?;
        if answer.status != "hit" || h.start_overlap || h.normal.y < 0.7 {
            return None;
        }
        Some(Landing {
            velocity: h.velocity,
            pos: h.point,
            entity: h.entity.to_string(),
            id: h.id.to_string(),
            water: matches!(h.layer, Layer::Water),
        })
    }
    fn support(
        &self,
        w: &mut SpatialReader<'_>,
        socket: Frame,
        carrier: &AshfoxInstance,
    ) -> Option<Landing> {
        let p = V::from(socket.pos);
        self.contact(w, p + V::Y * 0.002, 0.004, false)
            .filter(|h| h.entity == carrier.key.as_str() && (h.pos.y - p.y).abs() < 0.0001)
    }
    fn walking(&self, w: &mut SpatialReader<'_>, start: V, end: V) -> bool {
        if matches!(self.role, SpaceRole::Cargo) {
            return true;
        }
        let Some((radius, height)) = self.capsule else {
            return false;
        };
        if !(radius > 0. && height >= 2. * radius) {
            return false;
        }
        let probe = Probe::Capsule {
            axis: (V::Y * (height / 2. - radius)).into(),
            radius: radius - 1e-7,
        };
        self.free(w, start + V::Y * height / 2., end - start, probe, None)
    }
    fn free(
        &self,
        w: &mut SpatialReader<'_>,
        origin: V,
        delta: V,
        probe: Probe,
        support: Option<&str>,
    ) -> bool {
        let travel = delta.length();
        let path = if travel == 0. {
            Path::Overlap
        } else {
            Path::Cast {
                direction: (delta / travel).into(),
                travel,
            }
        };
        let result = w.world.query(
            &self.query(origin, probe, path, false),
            w.scratch,
            w.allowance,
        );
        result.status == "miss"
            || (result.status == "hit"
                && result.hits.iter().all(|h| Some(h.id.as_ref()) == support))
    }
    fn sweep(
        &self,
        w: &mut SpatialReader<'_>,
        from: Frame,
        to: Frame,
        support: Option<&str>,
    ) -> bool {
        let a = linear(from);
        let b = linear(to);
        self.probes.iter().all(|shape| {
            // Spatial casts are closed. Keep tangential sliding along a floor free.
            let (center, probe) = match *shape {
                MountProbe::Box { center, half } => {
                    let extent = (a.abs() * half).max(b.abs() * half) - V::splat(1e-7);
                    (
                        center,
                        Probe::Box {
                            half: extent.into(),
                        },
                    )
                }
                MountProbe::Capsule {
                    center,
                    axis,
                    radius,
                } => {
                    let extra = (a * axis).distance(b * axis);
                    (
                        center,
                        Probe::Capsule {
                            axis: (a * axis).into(),
                            radius: radius + extra - 1e-7,
                        },
                    )
                }
            };
            let origin = from.point(center);
            let delta = to.point(center) - origin;
            self.free(w, origin, delta, probe, support)
        })
    }
    fn clear(&self, w: &mut SpatialReader<'_>, path: &[Frame]) -> bool {
        path.windows(2).all(|p| self.sweep(w, p[0], p[1], None))
    }
}
struct Claim {
    body: MountBody,
    carrier: AshfoxInstance,
    id: String,
}
impl Claim {
    fn live<'a>(&self, h: &'a impl MountHost) -> Option<MountPort<'a>> {
        if !h.active(&self.body.instance) || !h.active(&self.carrier) {
            return None;
        }
        h.port(&self.carrier, &self.id)
            .filter(|p| p.space.id == self.id)
    }
    fn matches(&self, carrier: &AshfoxInstance, id: &str) -> bool {
        same(&self.carrier, carrier) && self.id == id
    }
}
struct Ride {
    claim: Claim,
    driver: bool,
    last: MountRelease,
    tick: u64,
}
/// Current port state.
pub enum MountOccupancy<'a> {
    /// Available.
    Free,
    /// One pending commit.
    Reserved(&'a AshfoxInstance),
    /// One seated actor or load.
    Occupied(&'a AshfoxInstance),
}
/// Ordered fixed-step storage. Call maintain after lifecycle commands.
#[derive(Resource, Default)]
pub struct Mounts {
    serial: u64,
    pending: BTreeMap<u64, Claim>,
    rides: BTreeMap<String, Ride>,
}
/// Fixed-step request for boarding, loading and transferring.
pub struct MountRequest {
    /// Returned by reserve.
    pub token: u64,
    /// Current free root. Transfers use their source socket.
    pub start: Frame,
    /// Maximum approach distance in metres.
    pub reach: f64,
    /// Simulation step.
    pub tick: u64,
}
impl Mounts {
    /// Enumerate only committed links. Pending reservations make the cut busy.
    pub fn settled(&self, h: &impl MountHost) -> Option<BTreeMap<String, crate::DeltaLink>> {
        if !self.pending.is_empty() {
            return None;
        }
        self.rides
            .iter()
            .map(|(id, r)| {
                r.claim.live(h)?;
                Some((
                    id.clone(),
                    crate::DeltaLink {
                        parent: r.claim.carrier.key.to_string(),
                        socket: r.claim.id.clone(),
                        role: match r.claim.body.role {
                            SpaceRole::Seat => crate::DeltaRole::Seat,
                            SpaceRole::Cargo => crate::DeltaRole::Cargo,
                        },
                        velocity: r.last.velocity.into(),
                    },
                ))
            })
            .collect()
    }

    /// Check final occupancy on an isolated world without replaying the approach.
    pub fn restore_ride(
        &mut self,
        h: &mut impl MountHost,
        w: &mut SpatialReader<'_>,
        body: MountBody,
        carrier: AshfoxInstance,
        link: &crate::DeltaLink,
        tick: u64,
    ) -> Option<Frame> {
        let c = Claim {
            body,
            carrier,
            id: link.socket.clone(),
        };
        let p = c.live(h)?;
        let seat = matches!(c.body.role, SpaceRole::Seat);
        let role = if seat {
            crate::DeltaRole::Seat
        } else {
            crate::DeltaRole::Cargo
        };
        if c.carrier.key.as_str() != link.parent
            || link.role != role
            || self.ride(&c.body.instance).is_some()
            || !self.available(&p, &c)
        {
            return None;
        }
        let socket = p.socket();
        let support = c.body.support(w, socket, &c.carrier)?;
        let frame = MountPort::root(socket, &c.body);
        if !c.body.sweep(w, frame, frame, Some(&support.id)) {
            return None;
        }
        let driver = seat && p.driver;
        if driver {
            h.control(&c.body.instance, Some(&c.carrier))
        }
        let last = MountRelease {
            frame,
            velocity: link.velocity.into(),
            support: None,
            water: false,
        };
        self.rides.insert(
            c.body.instance.key.to_string(),
            Ride {
                claim: c,
                driver,
                last,
                tick,
            },
        );
        Some(frame)
    }
    /// Inspect a port in this generation.
    pub fn query(
        &self,
        h: &impl MountHost,
        carrier: &AshfoxInstance,
        id: &str,
    ) -> Option<MountOccupancy<'_>> {
        if let Some(r) = self.rides.values().find(|r| r.claim.matches(carrier, id)) {
            return Some(MountOccupancy::Occupied(&r.claim.body.instance));
        }
        if let Some(r) = self.pending.values().find(|r| r.matches(carrier, id)) {
            return Some(MountOccupancy::Reserved(&r.body.instance));
        }
        (h.active(carrier) && h.port(carrier, id).is_some()).then_some(MountOccupancy::Free)
    }
    /// The first command in fixed-step order owns this reservation.
    pub fn reserve(
        &mut self,
        h: &impl MountHost,
        body: MountBody,
        carrier: AshfoxInstance,
        id: String,
    ) -> Option<u64> {
        if (self.rides.contains_key(body.instance.key.as_str())
            && self.ride(&body.instance).is_none())
            || body.instance.key == carrier.key
            || !matches!(self.query(h, &carrier, &id), Some(MountOccupancy::Free))
            || self
                .pending
                .values()
                .any(|r| r.body.instance.key == body.instance.key)
        {
            return None;
        }
        let claim = Claim { body, carrier, id };
        claim.live(h)?;
        self.serial = self.serial.checked_add(1)?;
        self.pending.insert(self.serial, claim);
        Some(self.serial)
    }
    /// Release an uncommitted claim.
    pub fn cancel(&mut self, token: u64) -> bool {
        self.pending.remove(&token).is_some()
    }
    fn ride(&self, a: &AshfoxInstance) -> Option<&Ride> {
        self.rides
            .get(a.key.as_str())
            .filter(|r| same(&r.claim.body.instance, a))
    }
    /// Route one input sample only to the current driver generation.
    pub fn drive(
        &self,
        h: &impl MountHost,
        a: &AshfoxInstance,
        input: MountInput,
        apply: impl FnOnce(&AshfoxInstance, MountInput),
    ) -> bool {
        let Some(r) = self.ride(a) else { return false };
        if !r.driver
            || !r.claim.live(h).is_some_and(|p| p.driver)
            || !(input.steering + input.brake + input.propulsion).is_finite()
        {
            return false;
        }
        apply(&r.claim.carrier, input);
        true
    }
    /// Drop stale claims. Recover still-active occupants after carrier loss.
    pub fn maintain(&mut self, h: &mut impl MountHost) {
        self.pending.retain(|_, r| r.live(h).is_some());
        self.rides.retain(|_, r| {
            if r.claim.live(h).is_some() {
                return true;
            }
            let a = &r.claim.body.instance;
            if r.driver {
                h.control(a, None)
            }
            if h.active(a) {
                h.recover(a, r.last.clone())
            }
            false
        });
    }
    fn available(&self, p: &MountPort, c: &Claim) -> bool {
        let b = &c.body;
        if b.probes.is_empty()
            || std::mem::discriminant(&p.space.role) != std::mem::discriminant(&b.role)
            || !b.size.cmpgt(V::ZERO).all()
            || !b.size.cmple(p.space.capacity.into()).all()
        {
            return false;
        }
        for r in self.rides.values() {
            if r.claim.matches(&c.carrier, &c.id)
                || (r.driver
                    && p.driver
                    && same(&r.claim.carrier, &c.carrier)
                    && r.claim.body.instance.key != b.instance.key)
            {
                return false;
            }
        }
        let mut link = self.ride(&c.carrier);
        while let Some(r) = link {
            if r.claim.carrier.key == b.instance.key {
                return false;
            }
            link = self.ride(&r.claim.carrier);
        }
        true
    }
    fn commit(
        &mut self,
        h: &mut impl MountHost,
        w: &mut SpatialReader<'_>,
        q: MountRequest,
        action: MountOperation,
    ) -> Option<Frame> {
        let c = self.pending.remove(&q.token)?;
        let p = c.live(h)?;
        let b = &c.body;
        let a = &b.instance;
        let old = self.ride(a);
        if !self.available(&p, &c) || old.is_some() != (action == MountOperation::Transfer) {
            return None;
        }
        let seat = matches!(b.role, SpaceRole::Seat);
        if action != MountOperation::Transfer && seat != (action == MountOperation::Board) {
            return None;
        }
        let support = b.support(w, p.socket(), &c.carrier)?;
        if !h.authorize(action, a, &p) {
            return None;
        }
        let [frame, lift, entry] = p.route(b, false);
        let start = if let Some(r) = old {
            let source = r.claim.live(h)?;
            if q.tick < r.tick
                || matches!(r.claim.body.role, SpaceRole::Seat) != seat
                || !h.authorize(action, a, &source)
            {
                return None;
            }
            let path = source.route(&r.claim.body, true);
            if !b.sweep(w, r.last.frame, path[0], None) || !b.clear(w, &path) {
                return None;
            }
            path[2]
        } else {
            if !b.walking(w, q.start.pos.into(), entry.pos.into()) {
                return None;
            }
            q.start
        };
        if !q.reach.is_finite()
            || V::from(start.pos).distance(entry.pos.into()) > q.reach
            || !b.clear(w, &[start, entry, lift, frame])
        {
            return None;
        }
        let driver = seat && p.driver;
        let handoff = if driver {
            !old.is_some_and(|r| r.driver && same(&r.claim.carrier, &c.carrier))
        } else {
            old.is_some_and(|r| r.driver)
        };
        let key = a.key.as_str().to_owned();
        let last = MountRelease {
            frame,
            velocity: support.velocity,
            support: None,
            water: false,
        };
        if handoff {
            h.control(a, driver.then_some(&c.carrier))
        }
        self.rides.insert(
            key,
            Ride {
                claim: c,
                driver,
                last,
                tick: q.tick,
            },
        );
        Some(frame)
    }
    /// Commit a rider at the current seat.
    pub fn board(
        &mut self,
        h: &mut impl MountHost,
        w: &mut SpatialReader<'_>,
        q: MountRequest,
    ) -> Option<Frame> {
        self.commit(h, w, q, MountOperation::Board)
    }
    /// Commit freight at its supported bottom centre.
    pub fn load(
        &mut self,
        h: &mut impl MountHost,
        w: &mut SpatialReader<'_>,
        q: MountRequest,
    ) -> Option<Frame> {
        self.commit(h, w, q, MountOperation::Load)
    }
    /// Change ports only if both routes are clear.
    pub fn transfer(
        &mut self,
        h: &mut impl MountHost,
        w: &mut SpatialReader<'_>,
        q: MountRequest,
    ) -> Option<Frame> {
        self.commit(h, w, q, MountOperation::Transfer)
    }
    /// Resolve a presentation copy from the interpolated parent bone.
    pub fn view(&self, h: &impl MountHost, a: &AshfoxInstance, bone: Frame) -> Option<Frame> {
        let r = self.ride(a)?;
        let mut p = r.claim.live(h)?;
        p.bone = bone;
        Some(MountPort::root(p.socket(), &r.claim.body))
    }
    /// Sample once per tick. Reject the carrier proposal too if obstructed.
    pub fn follow(
        &mut self,
        h: &impl MountHost,
        w: &mut SpatialReader<'_>,
        a: &AshfoxInstance,
        tick: u64,
        dt: f64,
    ) -> Option<Frame> {
        let r = self.rides.get_mut(a.key.as_str())?;
        if !same(a, &r.claim.body.instance) || tick < r.tick || dt <= 0. || !dt.is_finite() {
            return None;
        }
        let p = r.claim.live(h)?;
        if tick == r.tick {
            return Some(r.last.frame);
        }
        let b = &r.claim.body;
        let socket = p.socket();
        let support = b.support(w, socket, &r.claim.carrier)?;
        let frame = MountPort::root(socket, b);
        // A rising floor can overlap the old pose. No other feature is exempt.
        if !b.sweep(w, r.last.frame, frame, Some(&support.id)) {
            return None;
        }
        r.last.velocity = (V::from(frame.pos) - V::from(r.last.frame.pos)) / dt;
        r.last.frame = frame;
        r.tick = tick;
        Some(frame)
    }
    fn leave(
        &mut self,
        h: &mut impl MountHost,
        w: &mut SpatialReader<'_>,
        a: &AshfoxInstance,
        choices: &[MountLanding],
        action: MountOperation,
    ) -> Option<MountRelease> {
        let r = self.ride(a)?;
        let p = r.claim.live(h)?;
        let b = &r.claim.body;
        if matches!(b.role, SpaceRole::Seat) != (action == MountOperation::Dismount)
            || !h.authorize(action, a, &p)
        {
            return None;
        }
        let route = p.route(b, true);
        if !b.sweep(w, r.last.frame, route[0], None) || !b.clear(w, &route) {
            return None;
        }
        for choice in choices {
            let Some(hit) = b.contact(w, choice.above, choice.drop, choice.water) else {
                continue;
            };
            if hit.entity == r.claim.carrier.key.as_str() {
                continue;
            }
            if !b.walking(w, route[2].pos.into(), choice.above)
                || !b.walking(w, choice.above, hit.pos)
            {
                continue;
            }
            let mut frame = Frame {
                pos: hit.pos.into(),
                ..r.last.frame
            };
            if matches!(b.role, SpaceRole::Seat) {
                let z = (V::from(frame.basis[2]) * V::new(1., 0., 1.)).normalize_or_zero();
                frame.basis = [V::Y.cross(z).into(), V::Y.into(), z.into()];
            }
            if !b.clear(
                w,
                &[
                    route[2],
                    Frame {
                        pos: choice.above.into(),
                        ..frame
                    },
                    frame,
                ],
            ) {
                continue;
            }
            let result = MountRelease {
                frame,
                velocity: r.last.velocity,
                support: Some(hit.id),
                water: hit.water,
            };
            if r.driver {
                h.control(a, None)
            }
            self.rides.remove(a.key.as_str());
            return Some(result);
        }
        None
    }
    /// Try landings in order, keeping ownership if all are blocked.
    pub fn dismount(
        &mut self,
        h: &mut impl MountHost,
        w: &mut SpatialReader<'_>,
        a: &AshfoxInstance,
        choices: &[MountLanding],
    ) -> Option<MountRelease> {
        self.leave(h, w, a, choices, MountOperation::Dismount)
    }
    /// Unload onto the first clear support.
    pub fn unload(
        &mut self,
        h: &mut impl MountHost,
        w: &mut SpatialReader<'_>,
        a: &AshfoxInstance,
        choices: &[MountLanding],
    ) -> Option<MountRelease> {
        self.leave(h, w, a, choices, MountOperation::Unload)
    }
}
