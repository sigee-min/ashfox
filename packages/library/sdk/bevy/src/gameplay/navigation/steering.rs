use super::{NavigationRoute, NavigationStatus, V};
use crate::{CapsuleConfig, CapsuleMotion, CapsuleMotor};
use bevy::prelude::*;

#[derive(Clone, Copy, Default)]
struct Sample {
    position: V,
    actual: V,
    target: Option<V>,
    contact: bool,
    next: Option<usize>,
}
/// Attach to a CapsuleMotor root. The stable slot belongs to the game's crowd.
#[derive(Component)]
pub struct NavigationAgent {
    slot: usize,
    path: Option<NavigationRoute>,
    cursor: usize,
    speed: f64,
}
impl NavigationAgent {
    /// Unique crowd transform index below 512.
    pub fn new(slot: usize) -> Self {
        assert!(slot < 512);
        Self {
            slot,
            path: None,
            cursor: 0,
            speed: 0.,
        }
    }
    /// Assign a path once. Speed is in metres per second.
    pub fn follow(&mut self, path: NavigationRoute, speed: f64) {
        assert!(speed.is_finite() && speed >= 0.);
        self.path = Some(path);
        self.speed = speed;
        self.cursor = 0;
    }
    /// Drop the route before recycling this slot.
    pub fn stop(&mut self) {
        self.path = None;
    }
    fn target(&mut self, motion: &CapsuleMotion, config: CapsuleConfig) -> Option<V> {
        let path = self.path.as_ref()?;
        if motion.status != "ok" || path.status() == NavigationStatus::Stale {
            return None;
        }
        // Rounding a mid-edge replan back to the previous centre must not
        // reverse into the following agent on this same validated link.
        if self.cursor == 0
            && let [a, b, ..] = path.points()
        {
            let offset = (motion.position - *a).with_y(0.);
            let edge = (*b - *a).with_y(0.);
            let along = offset.dot(edge);
            if along > 0. && along <= edge.length_squared() && offset.cross(edge).y.abs() < 1e-8 {
                self.cursor = 1;
            }
        }
        while let Some(q) = path.points().get(self.cursor) {
            let delta = *q - motion.position;
            if delta.y.abs() > config.step_height + 1e-5 {
                return None;
            }
            if delta.x.abs() + delta.z.abs() > 1e-5 {
                return Some(*q);
            }
            self.cursor += 1;
        }
        None
    }
    /// Desired velocity in world metres per second. Read after gathering all samples.
    pub fn velocity(&self, grid: &NavigationCrowd, dt: f64) -> V {
        let Some(s) = grid.samples[self.slot] else {
            return V::ZERO;
        };
        let Some(target) = s.target else {
            return V::ZERO;
        };
        if !dt.is_finite() || dt <= 0. {
            return V::ZERO;
        }
        let flat = (target - s.position).with_y(0.);
        let distance = flat.length();
        let dir = flat / distance;
        let mut speed = self.speed.min(distance / dt).min(grid.config.radius / dt);
        if !s.contact {
            speed = speed.min(s.actual.dot(dir).max(0.) / dt + dt * 40.);
        }
        dir * grid.limit(self.slot, s, dir, dt, speed)
    }
}
fn bucket(x: i32, z: i32) -> usize {
    ((x.wrapping_mul(73856093) ^ z.wrapping_mul(19349663)) & 2047) as usize
}
/// Fixed-capacity spatial hash. Gather in slot order, then steer independently.
#[derive(Resource)]
pub struct NavigationCrowd {
    config: CapsuleConfig,
    heads: Vec<Option<usize>>,
    samples: Vec<Option<Sample>>,
}
impl NavigationCrowd {
    /// One resource per shared motor profile.
    pub fn new(config: CapsuleConfig) -> Self {
        assert!(config.radius > 0.);
        Self {
            config,
            heads: vec![None; 2048],
            samples: vec![None; 512],
        }
    }
    /// Begin gathering actual movement for this tick.
    pub fn clear(&mut self) {
        self.samples.fill(None);
    }
    /// Sample stationary obstacles too. Omitted slots receive zero velocity.
    pub fn sample(&mut self, agent: &mut NavigationAgent, motion: &CapsuleMotion) {
        let slot = agent.slot;
        assert!(self.samples[slot].is_none(), "Duplicate navigation slot");
        self.samples[slot] = Some(Sample {
            position: motion.position,
            actual: motion.actual,
            target: agent.target(motion, self.config),
            contact: motion.contact_id.is_some(),
            next: None,
        });
    }
    fn cell(&self, p: V) -> (i32, i32) {
        let q = (p / (self.config.radius * 6.)).floor();
        (q.x as i32, q.z as i32)
    }
    /// Freeze neighbours for parallel velocity reads.
    pub fn index(&mut self) {
        self.heads.fill(None);
        for i in (0..self.samples.len()).rev() {
            if let Some(mut s) = self.samples[i] {
                let (x, z) = self.cell(s.position);
                s.next = self.heads[bucket(x, z)].replace(i);
                self.samples[i] = Some(s);
            }
        }
    }
    fn gap(&self, i: usize, j: usize, a: Sample, b: Sample, dir: V) -> f64 {
        let delta = b.position - a.position;
        let along = delta.dot(dir);
        let side = delta.x * dir.z - delta.z * dir.x;
        let diameter = self.config.radius * 2.;
        if delta.y.abs() >= self.config.height {
            return f64::INFINITY;
        }
        // Reserve the merge by approach distance, then stable crowd slot.
        if let (Some(q), Some(r)) = (a.target, b.target)
            && q.x == r.x
            && q.z == r.z
        {
            let da = (q - a.position).with_y(0.).length();
            let db = (q - b.position).with_y(0.).length();
            if da > db + 1e-6 || ((da - db).abs() <= 1e-6 && i > j) {
                return (da - diameter).max(0.);
            }
        }
        if along <= 1e-6 || side.abs() >= diameter - 1e-6 {
            return f64::INFINITY;
        }
        (along - (diameter * diameter - side * side).sqrt()).max(0.)
    }
    fn limit(&self, i: usize, s: Sample, dir: V, dt: f64, mut speed: f64) -> f64 {
        let (u, v) = self.cell(s.position);
        for x in u.saturating_sub(1)..=u.saturating_add(1) {
            for z in v.saturating_sub(1)..=v.saturating_add(1) {
                let mut head = self.heads[bucket(x, z)];
                for _ in 0..16 {
                    let Some(j) = head else {
                        break;
                    };
                    let other = self.samples[j].unwrap();
                    if j != i {
                        speed = speed.min(self.gap(i, j, s, other, dir) / dt);
                    }
                    head = other.next;
                }
            }
        }
        speed
    }
}

/// Register in FixedUpdate after advancing Navigation and before EntityStep::Movement.
/// The read-only snapshot permits Bevy's compute pool to split the steering query.
/// A game with custom control can use NavigationAgent::velocity directly instead.
pub fn steer_navigation(
    time: Res<Time<Fixed>>,
    mut grid: ResMut<NavigationCrowd>,
    mut actors: Query<(&mut NavigationAgent, &mut CapsuleMotor)>,
) {
    grid.clear();
    for (mut agent, motor) in &mut actors {
        if let Some(m) = motor.motion() {
            grid.sample(&mut agent, m);
        }
    }
    grid.index();
    let dt = time.timestep().as_secs_f64();
    actors
        .par_iter_mut()
        .for_each(|(agent, mut motor)| motor.velocity = agent.velocity(&grid, dt));
}
