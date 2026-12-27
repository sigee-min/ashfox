use super::*;
use crate::foundation::regional::spatial::{Layer, Path, Probe, SpatialQuery};
use crate::{CapsuleControl, CapsuleIntent, CapsuleMotion, CapsuleTravel};
use std::sync::atomic::{AtomicBool, Ordering};

pub(super) struct Column {
    pub points: Vec<V>,
    pub live: Arc<AtomicBool>,
}
pub(super) struct Terrain {
    pub grid: NavigationWindow,
    pub columns: HashMap<usize, Column>,
    links: HashMap<(usize, usize), bool>,
    config: CapsuleConfig,
    control: CapsuleControl,
    ray: SpatialQuery,
}
impl Terrain {
    pub fn new(grid: NavigationWindow, config: CapsuleConfig) -> Self {
        assert!(
            grid.width > 0
                && grid.depth > 0
                && grid.width.saturating_mul(grid.depth) <= 0x7ffffff
                && grid.pitch > 0.
                && grid.top > grid.min.y
                && grid.min.is_finite()
                && grid.pitch.is_finite()
                && grid.top.is_finite()
        );
        Self {
            grid,
            columns: HashMap::new(),
            links: HashMap::new(),
            config,
            control: CapsuleControl::new(config, None),
            ray: SpatialQuery {
                origin: [0.; 3],
                probe: Probe::Point,
                path: Path::Ground {
                    travel: grid.top - grid.min.y,
                },
                limit: 16,
                layers: Some(vec![
                    Layer::Terrain,
                    Layer::Bridge,
                    Layer::Structure,
                    Layer::Door,
                    Layer::Model,
                ]),
                exclude: None,
            },
        }
    }
    pub fn cell(&self, x: isize, z: isize) -> Option<usize> {
        let g = self.grid;
        if x < 0 || z < 0 || x >= g.width as isize || z >= g.depth as isize {
            return None;
        }
        Some(z as usize * g.width + x as usize)
    }
    pub fn locate(&self, p: V) -> Option<usize> {
        if !p.is_finite() {
            return None;
        }
        let offset = (p - self.grid.min) / self.grid.pitch + V::splat(0.5);
        self.cell(offset.x.floor() as isize, offset.z.floor() as isize)
    }
    fn centre(&self, c: usize) -> V {
        let g = self.grid;
        V::new(
            g.min.x + (c % g.width) as f64 * g.pitch,
            g.top,
            g.min.z + (c / g.width) as f64 * g.pitch,
        )
    }
    pub fn nearest(&self, c: usize, y: f64) -> Option<usize> {
        let mut gap = self.config.step_height + 1e-6;
        let mut best = None;
        for (i, p) in self.columns.get(&c)?.points.iter().enumerate() {
            let d = (p.y - y).abs();
            if d <= gap {
                gap = d;
                best = Some(c * 16 + i);
            }
        }
        best
    }
    pub fn point(&self, k: usize) -> V {
        self.columns[&(k / 16)].points[k % 16]
    }
    fn probe(
        &mut self,
        w: &mut SpatialReader<'_>,
        p: V,
        delta: V,
    ) -> Result<Option<V>, &'static str> {
        let mut motion = CapsuleMotion::new(p);
        self.control.step(
            w,
            w.world.epoch(),
            &mut motion,
            CapsuleIntent::default(),
            CapsuleTravel::Host(delta * 50.),
            0.02,
        );
        match motion.status {
            "ok" if motion.mode == "grounded" => Ok(Some(motion.position)),
            "ok" | "blocked" => Ok(None),
            status => Err(status),
        }
    }
    pub fn read(&mut self, w: &mut SpatialReader<'_>, cell: usize) -> Result<(), &'static str> {
        if self.columns.contains_key(&cell) {
            return Ok(());
        }
        let origin = self.centre(cell);
        self.ray.origin = origin.into();
        let result = w.world.query(&self.ray, w.scratch, w.allowance);
        if !matches!(result.status, "hit" | "miss") && result.hits.is_empty() {
            return Err(result.status);
        }
        let mut heights = Vec::<f64>::new();
        for h in result.hits {
            if h.normal.y < self.config.min_ground_y {
                continue;
            }
            let y = origin.y - h.distance + self.config.radius * (1. / h.normal.y - 1.);
            if !heights.iter().any(|a| (*a - y).abs() < 1e-6) {
                heights.push(y);
            }
        }
        let mut points = Vec::new();
        let half = self.config.height / 2.;
        let radius = self.config.radius;
        let mut clearance = SpatialQuery {
            origin: [0.; 3],
            probe: Probe::Capsule {
                axis: [0., half - radius, 0.],
                radius,
            },
            path: Path::Cast {
                direction: [0., -1., 0.],
                travel: 2e-6,
            },
            layers: self.ray.layers.clone(),
            limit: 16,
            exclude: None,
        };
        for y in heights {
            clearance.origin = origin.with_y(y + half + 1e-6).into();
            let r = w.world.query(&clearance, w.scratch, w.allowance);
            if r.status == "truncated" && !r.hits.is_empty() {
                continue;
            }
            if !matches!(r.status, "hit" | "miss") {
                return Err(r.status);
            }
            if let Some(floor) = r.hits.first()
                && !floor.start_overlap
                && floor.normal.y >= self.config.min_ground_y
            {
                points.push(origin.with_y(y));
            }
        }
        self.columns.insert(
            cell,
            Column {
                points,
                live: Arc::new(AtomicBool::new(true)),
            },
        );
        Ok(())
    }
    pub fn link(
        &mut self,
        w: &mut SpatialReader<'_>,
        a: usize,
        b: usize,
    ) -> Result<bool, &'static str> {
        if let Some(ok) = self.links.get(&(a, b)) {
            return Ok(*ok);
        }
        let p = self.point(a);
        let q = self.point(b);
        if (q.y - p.y).abs() > self.config.step_height + 1e-6 {
            return Ok(false);
        }
        let ok = self
            .probe(w, p, (q - p).with_y(0.))?
            .is_some_and(|s| s.distance(q) < 1e-6);
        self.links.insert((a, b), ok);
        Ok(ok)
    }
    pub fn invalidate(
        &mut self,
        changes: Option<&[NavigationChange]>,
        jobs: &mut HashMap<u64, Search>,
    ) {
        if changes.is_some_and(<[NavigationChange]>::is_empty) {
            return;
        }
        let margin = self.config.radius + self.grid.pitch;
        let affected = |cell: usize| {
            let p = self.centre(cell);
            changes.is_none_or(|rows| {
                rows.iter().any(|r| {
                    p.x >= r.min.x - margin
                        && p.x <= r.max.x + margin
                        && p.z >= r.min.z - margin
                        && p.z <= r.max.z + margin
                })
            })
        };
        jobs.retain(|_, s| !s.touched.iter().any(|c| affected(*c)));
        let dirty: Vec<_> = self
            .columns
            .keys()
            .copied()
            .filter(|c| affected(*c))
            .collect();
        for c in dirty {
            self.columns
                .remove(&c)
                .unwrap()
                .live
                .store(false, Ordering::Release);
        }
        self.links.retain(|(a, b), _| {
            self.columns.contains_key(&(a / 16)) && self.columns.contains_key(&(b / 16))
        });
    }
}
