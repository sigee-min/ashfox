//! Fixed-step traversal in absolute metres. Use a Navigation per spatial world and
//! capsule profile. After publishing poses and residency, advance once before
//! movement. Request a goal with None for a shared field and Some(start) for A*.
//! Obtain a route per assignment and pass it to NavigationAgent::follow.
//! Cancel unused handles. A released search does not revoke materialized paths.
mod steering;
mod terrain;
use crate::{CapsuleConfig, SpatialReader};
use bevy::{math::DVec3 as V, prelude::Resource};
use std::{
    cmp::Reverse,
    collections::{BinaryHeap, HashMap, HashSet, VecDeque},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
};
pub use steering::*;
use terrain::Terrain;

/// Finite sampling region in world metres.
#[derive(Clone, Copy)]
pub struct NavigationWindow {
    /// First cell centre at the lowest sampled altitude.
    pub min: V,
    /// Highest sampled altitude.
    pub top: f64,
    /// Horizontal sample interval. Use at most one tread.
    pub pitch: f64,
    /// Number of columns along X.
    pub width: usize,
    /// Number of columns along Z.
    pub depth: usize,
}
/// World bounds covering previous and new geometry or residency.
pub struct NavigationChange {
    /// Inclusive lower corner.
    pub min: V,
    /// Inclusive upper corner.
    pub max: V,
}
/// Result of a request at the current fixed step.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum NavigationStatus {
    /// Complete route.
    Path,
    /// Strictly closer along the horizontal grid.
    Partial,
    /// Work, spatial credit or residency missing.
    Pending,
    /// Exhausted within the window.
    Unreachable,
    /// Invalidated or cancelled.
    Stale,
}
use NavigationStatus::*;
/// A materialized route tracks only the columns it uses.
#[derive(Clone)]
pub struct NavigationRoute {
    status: NavigationStatus,
    points: Arc<[V]>,
    live: Arc<[Arc<AtomicBool>]>,
}
impl NavigationRoute {
    fn empty(status: NavigationStatus) -> Self {
        Self {
            status,
            points: Arc::default(),
            live: Arc::default(),
        }
    }
    /// Recheck after publishing changes, before consuming points.
    pub fn status(&self) -> NavigationStatus {
        if self.live.iter().all(|v| v.load(Ordering::Acquire)) {
            self.status
        } else {
            Stale
        }
    }
    /// Feet in metres, including both endpoints.
    pub fn points(&self) -> &[V] {
        &self.points
    }
    /// Number of cardinal steps.
    pub fn cost(&self) -> usize {
        self.points.len().saturating_sub(1)
    }
}
#[derive(Default)]
struct Search {
    goal: V,
    start: Option<V>,
    target: Option<usize>,
    best: Option<usize>,
    touched: HashSet<usize>,
    closed: HashSet<usize>,
    seen: HashMap<usize, (usize, Option<usize>)>,
    heap: BinaryHeap<Reverse<(usize, usize, usize)>>,
    missing: bool,
    done: bool,
}
impl Search {
    fn distance(&self, t: &Terrain, k: usize) -> usize {
        if self.start.is_none() {
            return 0;
        }
        let a = k / 16;
        let b = t.locate(self.goal).unwrap();
        let w = t.grid.width;
        (a % w).abs_diff(b % w) + (a / w).abs_diff(b / w)
    }
    fn push(&mut self, t: &Terrain, k: usize, cost: usize, parent: Option<usize>) {
        self.seen.insert(k, (cost, parent));
        self.heap
            .push(Reverse((cost + self.distance(t, k), k, cost)));
    }
    fn read(&mut self, t: &mut Terrain, w: &mut SpatialReader<'_>, cell: usize) -> bool {
        self.touched.insert(cell);
        match t.read(w, cell) {
            Ok(()) => true,
            Err("unknown") => {
                self.missing = true;
                true
            }
            Err(_) => false,
        }
    }
    fn seed(&mut self, t: &mut Terrain, w: &mut SpatialReader<'_>) {
        let a = self.start.unwrap_or(self.goal);
        let (Some(b), Some(c)) = (t.locate(self.goal), t.locate(a)) else {
            self.done = true;
            return;
        };
        if !self.read(t, w, c) || !self.read(t, w, b) {
            return;
        }
        self.target = t.nearest(b, self.goal.y);
        if let Some(k) = t.nearest(c, a.y) {
            self.push(t, k, 0, None);
        } else {
            self.done = true;
        }
    }
    fn visit(
        &mut self,
        t: &mut Terrain,
        w: &mut SpatialReader<'_>,
        k: usize,
        cell: usize,
        cost: usize,
    ) -> bool {
        if !self.read(t, w, cell) {
            return false;
        }
        let count = t.columns.get(&cell).map_or(0, |c| c.points.len());
        for other in cell * 16..cell * 16 + count {
            if self.seen.get(&other).is_some_and(|row| row.0 <= cost) {
                continue;
            }
            let (a, b) = if self.start.is_some() {
                (k, other)
            } else {
                (other, k)
            };
            match t.link(w, a, b) {
                Ok(true) => self.push(t, other, cost, Some(k)),
                Ok(false) => (),
                Err("unknown") => self.missing = true,
                Err(_) => return false,
            }
        }
        true
    }
    fn expand(&mut self, t: &mut Terrain, w: &mut SpatialReader<'_>) {
        let Some(entry @ Reverse((_, k, cost))) = self.heap.pop() else {
            self.seed(t, w);
            return;
        };
        if self.seen[&k].0 == cost {
            if self.start.is_some() && Some(k) == self.target {
                self.done = true;
                self.best = Some(k);
                return;
            }
            let width = t.grid.width;
            let x = (k / 16 % width) as isize;
            let z = (k / 16 / width) as isize;
            for (u, v) in [(x, z - 1), (x - 1, z), (x + 1, z), (x, z + 1)] {
                if let Some(c) = t.cell(u, v)
                    && !self.visit(t, w, k, c, cost + 1)
                {
                    self.heap.push(entry);
                    return;
                }
            }
            self.closed.insert(k);
            if self
                .best
                .is_none_or(|b| self.distance(t, k) < self.distance(t, b))
            {
                self.best = Some(k);
            }
        }
        self.done = self.heap.is_empty();
    }
    fn path(&self, t: &Terrain, status: NavigationStatus, mut k: usize) -> NavigationRoute {
        let mut points = Vec::new();
        let mut live = Vec::new();
        loop {
            points.push(t.point(k));
            live.push(t.columns[&(k / 16)].live.clone());
            let Some(parent) = self.seen[&k].1 else {
                break;
            };
            k = parent;
        }
        if self.start.is_some() {
            points.reverse();
        }
        NavigationRoute {
            status,
            points: points.into(),
            live: live.into(),
        }
    }
}

/// Cached directed motor sweeps, individual searches and shared reverse fields.
#[derive(Resource)]
pub struct Navigation {
    terrain: Terrain,
    jobs: HashMap<u64, Search>,
    queue: VecDeque<u64>,
    serial: u64,
    epoch: Option<u64>,
}
impl Navigation {
    /// Use the same profile as the actors.
    pub fn new(grid: NavigationWindow, config: CapsuleConfig) -> Self {
        Self {
            terrain: Terrain::new(grid, config),
            jobs: HashMap::new(),
            queue: VecDeque::new(),
            serial: 0,
            epoch: None,
        }
    }
    /// Omit start for one reverse field shared by many actors.
    pub fn request(&mut self, goal: V, start: Option<V>) -> u64 {
        self.serial += 1;
        self.jobs.insert(
            self.serial,
            Search {
                goal,
                start,
                ..Default::default()
            },
        );
        self.queue.push_back(self.serial);
        self.serial
    }
    /// Stop search and release its cache.
    pub fn cancel(&mut self, key: u64) -> bool {
        self.jobs.remove(&key).is_some()
    }
    pub(super) fn edited(&mut self, epoch: u64, changes: &[NavigationChange]) {
        self.terrain.invalidate(Some(changes), &mut self.jobs);
        self.epoch = Some(epoch);
    }

    /// One unit seeds a search or visits one span and four adjacent columns.
    /// Supply the complete dirty list on epoch changes, empty for unrelated poses.
    /// Omission invalidates all sampled columns.
    pub fn advance(
        &mut self,
        w: &mut SpatialReader<'_>,
        budget: usize,
        changes: Option<&[NavigationChange]>,
    ) -> usize {
        let epoch = w.world.epoch();
        if self.epoch.is_some_and(|old| old != epoch) {
            self.terrain.invalidate(changes, &mut self.jobs);
        }
        self.epoch = Some(epoch);
        let mut work = 0;
        while work < budget {
            let Some(key) = self.queue.pop_front() else {
                break;
            };
            if let Some(s) = self.jobs.get_mut(&key) {
                s.expand(&mut self.terrain, w);
                if !s.done {
                    self.queue.push_back(key);
                }
            }
            work += 1;
        }
        work
    }
    /// Resolve a settled field sample from the requested foot point, or read an individual route.
    pub fn route(&self, key: u64, from: Option<V>) -> NavigationRoute {
        let Some(s) = self.jobs.get(&key) else {
            return NavigationRoute::empty(Stale);
        };
        let t = &self.terrain;
        if s.start.is_none()
            && let Some(p) = from
            && let Some(k) = t.locate(p).and_then(|c| t.nearest(c, p.y))
            && s.closed.contains(&k)
        {
            return s.path(t, Path, k);
        }
        if s.done
            && s.start.is_some()
            && let Some(k) = s.best
        {
            if Some(k) == s.target {
                return s.path(t, Path, k);
            }
            if s.seen[&k].0 > 0 {
                return s.path(t, Partial, k);
            }
        }
        NavigationRoute::empty(if s.done && !s.missing {
            Unreachable
        } else {
            Pending
        })
    }
}
