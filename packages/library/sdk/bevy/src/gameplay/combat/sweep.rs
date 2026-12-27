use super::*;
use std::cmp::Ordering;

pub(super) fn order(a: &Candidate, b: &Candidate) -> Ordering {
    let (x, y) = (&a.hit, &b.hit);
    let key = |h: &CombatContact| (h.action.instance.owner, h.action.generation, h.action.cycle);
    let target = |h: &CombatContact| h.target.as_ref().map_or(0, |t| t.owner);
    x.time
        .total_cmp(&y.time)
        .then(x.distance.total_cmp(&y.distance))
        .then(y.blocking.cmp(&x.blocking))
        .then(key(x).cmp(&key(y)))
        .then_with(|| {
            x.action
                .event_id
                .encode_utf16()
                .cmp(y.action.event_id.encode_utf16())
        })
        .then(target(x).cmp(&target(y)))
        .then_with(|| x.region.encode_utf16().cmp(y.region.encode_utf16()))
        .then(a.volume.cmp(&b.volume))
}

struct Motion {
    p: V,
    v: V,
    g: V,
    offset: V,
    a: DQuat,
    b: DQuat,
    radius: f64,
    curvature: f64,
}
impl Motion {
    fn pose(s: &CombatSphere) -> Self {
        let rotation =
            |f: Frame| DQuat::from_mat3(&DMat3::from_cols_array_2d(&f.basis)).normalize();
        let (a, b) = (rotation(s.previous), rotation(s.current));
        let p = V::from(s.previous.pos);
        Self {
            p,
            v: V::from(s.current.pos) - p,
            g: V::ZERO,
            offset: s.offset,
            a,
            b,
            radius: s.radius,
            curvature: s.offset.length() * (2. * a.dot(b).abs().min(1.).acos()).powi(2),
        }
    }
    fn flight(shot: CombatShot, age: f64, period: f64) -> Self {
        let (p, v, g, radius) = match shot {
            CombatShot::Ray(p, v, r) => (p, v, V::ZERO, r),
            CombatShot::Ballistic(p, v, g, r, _) => (
                p + v * age + g * (age * age / 2.),
                (v + g * age) * period,
                g * period * period,
                r,
            ),
        };
        Self {
            p,
            v,
            g,
            radius,
            a: DQuat::IDENTITY,
            b: DQuat::IDENTITY,
            offset: V::ZERO,
            curvature: g.length(),
        }
    }
    fn at(&self, t: f64) -> V {
        self.p + self.v * t + self.g * (t * t / 2.) + self.a.slerp(self.b, t) * self.offset
    }
}

// Closest approach in the moving target frame avoids cancellation at high speed.
fn entry(a: V, b: V, c: V, d: V, r: f64) -> Option<(f64, V, V)> {
    let delta = a - c;
    let velocity = b - d - delta;
    let u = if delta.length_squared() <= r * r {
        0.
    } else {
        let speed = velocity.length();
        if speed == 0. {
            return None;
        }
        let dir = velocity / speed;
        let along = -delta.dot(dir);
        let miss = (delta + dir * along).length();
        if along < 0. || miss > r {
            return None;
        }
        ((along - ((r - miss) * (r + miss)).sqrt()) / speed).max(0.)
    };
    let center = c.lerp(d, u);
    let normal = (a.lerp(b, u) - center).normalize_or((-velocity).normalize_or(V::X));
    (u <= 1.).then_some((u, center, normal))
}

struct Target<'a> {
    instance: &'a AshfoxInstance,
    zone: &'a HurtVolume,
    motion: Motion,
}
struct Segment<'a> {
    index: usize,
    w: &'a Window,
    volume: usize,
    a: V,
    b: V,
    r: f64,
    lo: f64,
    hi: f64,
}
pub(super) struct Batch<'a, 'w> {
    start: f64,
    period: f64,
    world: Option<&'a mut SpatialReader<'w>>,
    targets: Vec<Target<'a>>,
    excluded: HashSet<&'a str>,
    turn: f64,
    tolerance: f64,
    max_steps: usize,
    material: fn(&Surface) -> String,
}
impl<'a, 'w> Batch<'a, 'w> {
    pub(super) fn new(
        start: f64,
        end: f64,
        bodies: &[CombatBody<'a>],
        world: Option<&'a mut SpatialReader<'w>>,
        c: &Combat,
    ) -> Self {
        let mut targets = vec![];
        let mut excluded = HashSet::new();
        let mut turn = 0_f64;
        for body in bodies {
            excluded.insert(body.instance.key.as_str());
            excluded.extend(body.equipment.iter().copied());
            for zone in body.hurt {
                let motion = Motion::pose(&zone.sphere);
                turn = turn.max(motion.curvature);
                targets.push(Target {
                    instance: body.instance,
                    zone,
                    motion,
                });
            }
        }
        Self {
            start,
            period: end - start,
            world,
            targets,
            excluded,
            turn,
            tolerance: c.tolerance,
            max_steps: c.max_steps,
            material: c.material,
        }
    }
    pub(super) fn sweep(
        &mut self,
        index: usize,
        w: &Window,
        body: &CombatBody,
        out: &mut Vec<Candidate>,
    ) -> bool {
        let (from, to, turn) = if w.ray() {
            (0., 1., 0.)
        } else {
            (
                ((w.cue.time - self.start) / self.period).max(0.),
                ((w.end - self.start) / self.period).min(1.),
                self.turn,
            )
        };
        if to < from || w.end <= self.start {
            return true;
        }
        let shot = w
            .shot
            .map(|s| Motion::flight(s, self.start - w.cue.time, self.period));
        let attacks = if shot.is_some() { &[] } else { body.attacks };
        for (volume, m) in shot
            .into_iter()
            .chain(attacks.iter().map(Motion::pose))
            .enumerate()
        {
            // Linear interpolation error is bounded by max |p''| dt² / 8.
            let n = ((to - from) * ((m.curvature + turn) / (8. * self.tolerance)).sqrt())
                .ceil()
                .max(1.);
            if n > self.max_steps as f64 || !m.radius.is_finite() || m.radius < 0. {
                return false;
            }
            for i in 0..n as usize {
                let lo = from + (to - from) * i as f64 / n;
                let hi = from + (to - from) * (i + 1) as f64 / n;
                let s = Segment {
                    index,
                    w,
                    volume,
                    a: m.at(lo),
                    b: m.at(hi),
                    r: m.radius + m.curvature * (hi - lo).powi(2) / 8.,
                    lo,
                    hi,
                };
                if !s.a.is_finite() || !s.b.is_finite() || !self.solids(&s, out) {
                    return false;
                }
                for target in &self.targets {
                    self.moving(&s, target, out)
                }
            }
        }
        true
    }
    fn moving(&self, s: &Segment, t: &Target, out: &mut Vec<Candidate>) {
        if s.w.cue.instance.owner == t.instance.owner {
            return;
        }
        let (lo, hi) = if s.w.ray() {
            let at = (s.w.cue.time - self.start) / self.period;
            (at, at)
        } else {
            (s.lo, s.hi)
        };
        let m = &t.motion;
        let r = s.r + m.radius + m.curvature * (hi - lo).powi(2) / 8.;
        let Some((u, center, normal)) = entry(s.a, s.b, m.at(lo), m.at(hi), r) else {
            return;
        };
        let (time, distance) = s.moment(self.start, self.period, u);
        out.push(Candidate {
            window: s.index,
            volume: s.volume,
            hit: CombatContact {
                action: s.w.cue.clone(),
                time,
                distance,
                target: Some(t.instance.clone()),
                point: center + normal * m.radius,
                normal,
                region: t.zone.region.clone(),
                surface: t.zone.surface.clone(),
                material_key: (self.material)(&t.zone.surface),
                blocking: t.zone.blocking,
                immune: false,
            },
        });
    }
    fn solids(&mut self, s: &Segment, out: &mut Vec<Candidate>) -> bool {
        let Some(reader) = self.world.as_deref_mut() else {
            return true;
        };
        let v = s.b - s.a;
        let travel = v.length();
        let result = reader.world.query(
            &SpatialQuery {
                origin: s.a.into(),
                probe: if s.r > 0. {
                    Probe::Capsule {
                        axis: [0.; 3],
                        radius: s.r,
                    }
                } else {
                    Probe::Point
                },
                path: if travel > 0. {
                    Path::Cast {
                        direction: (v / travel).into(),
                        travel,
                    }
                } else {
                    Path::Overlap
                },
                layers: Some(vec![
                    Layer::Terrain,
                    Layer::Bridge,
                    Layer::Structure,
                    Layer::Door,
                    Layer::Model,
                ]),
                exclude: Some(s.w.cue.instance.key.as_str().to_owned()),
                limit: 16,
            },
            reader.scratch,
            reader.allowance,
        );
        if !matches!(result.status, "hit" | "miss") {
            return false;
        }
        for h in result.hits {
            if self.excluded.contains(h.entity.as_ref()) {
                continue;
            }
            let (time, distance) = s.moment(self.start, self.period, h.fraction);
            out.push(Candidate {
                window: s.index,
                volume: s.volume,
                hit: CombatContact {
                    action: s.w.cue.clone(),
                    time,
                    distance,
                    point: h.point,
                    normal: h.normal,
                    target: None,
                    region: h.id.clone(),
                    surface: h.surface.clone(),
                    material_key: (self.material)(&h.surface),
                    blocking: true,
                    immune: false,
                },
            });
        }
        true
    }
}
impl Segment<'_> {
    fn moment(&self, start: f64, period: f64, u: f64) -> (f64, f64) {
        if self.w.ray() {
            (self.w.cue.time, self.a.distance(self.b) * u)
        } else {
            (start + period * (self.lo + (self.hi - self.lo) * u), 0.)
        }
    }
}
