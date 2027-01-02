//! Bounded native queries. One immutable tree per logical leaf, independent of draw residency.
use super::*;
use ashfox_voxel_core::{Bounds, World};

use std::{
    borrow::Cow,
    sync::{Arc, LazyLock},
};

type SharedHit = Hit<Arc<str>, Arc<Surface>>;

/// One answer borrows the frame scratch and pins its generation until released.
pub struct SpatialAnswer<'a> {
    /// All inspected products belong to this revision.
    pub revision: &'a RegionalRevision,
    /// `truncated` with no hits means exhausted work or scratch, or unrepresentable contact velocity.
    pub status: &'static str,
    /// Nearest results in canonical order. Only `miss` certifies free space.
    pub hits: &'a [SharedHit],
    /// Broad-phase features considered, including rejected candidates.
    pub candidates: usize,
}

/// A vertical probe's contact with one connected owner.
pub struct MediumSample {
    /// Dry, surface or submerged.
    pub state: &'static str,
    /// Fraction inside the selected volume.
    pub weight: f64,
    /// Selected volume, independent of the leaf-local index.
    pub medium: Option<Arc<MediumInterval>>,
    /// Exit precedes enter when switching owners.
    pub events: Vec<(&'static str, Arc<MediumInterval>)>,
}

/// Charge one unit per call, layer, cell, BVH node and candidate.
/// Aligned contacts cost four units. Box casts reserve a support scan, six
/// planes, edge traversal and witness clipping. Other hulls reserve expanded vertices,
/// pairs for supporting planes and, for rounded probes, edge and vertex tests.
#[derive(Clone, Copy)]
pub struct SpatialBudget {
    /// Work for one call.
    pub call: usize,
    /// Work across all callers, replenished in First.
    pub frame: usize,
    /// Maximum retained results, reserved per reader.
    pub contacts: usize,
}
impl Default for SpatialBudget {
    fn default() -> Self {
        Self {
            call: 8192,
            frame: 1 << 22,
            contacts: 16,
        }
    }
}

#[path = "read.rs"]
mod read;
pub use read::*;

/// Leaves that one [`SpatialWorld::sweep`] may cross.
pub const SWEEP_LEAVES: i64 = 16;

/// First contact of [`SpatialWorld::sweep`].
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct SweepContact {
    /// Fraction of the displacement.
    pub time: f64,
    /// Outward face, zero for a body at rest inside.
    pub normal: [i8; 3],
}

#[derive(Clone)]
struct Feature<P = Vec<V>> {
    min: V,
    max: V,
    points: P,
    edges: Cow<'static, [Edge]>,
    canonical: bool,
    aligned: bool,
    /// Stops a body that moves by [`SpatialWorld::sweep`].
    solid: bool,
    frame: Frame,
    hit: SharedHit,
}
impl Feature {
    /// Where a moving box meets the bounds of this part. Faces are open, so a touch along one is free.
    fn meet(&self, [min, max]: [V; 2], delta: V) -> Option<SweepContact> {
        // The gap before each face, negative while the body is past it.
        let gaps = [self.min - max, min - self.max];
        let (mut enter, mut leave) = (f64::NEG_INFINITY, f64::INFINITY);
        let (mut shallow, mut normal, mut exit) = (f64::NEG_INFINITY, [0; 3], [0; 3]);
        for axis in 0..3 {
            for (side, out) in [-1_i8, 1].into_iter().enumerate() {
                let (gap, speed) = (gaps[side][axis], -delta[axis] * f64::from(out));
                if gap > shallow {
                    shallow = gap;
                    exit = [0; 3];
                    exit[axis] = out;
                }
                if speed > 0. && gap / speed > enter {
                    enter = gap / speed;
                    normal = [0; 3];
                    normal[axis] = out;
                } else if speed < 0. {
                    leave = leave.min(gap / speed);
                } else if speed == 0. && gap >= 0. {
                    return None;
                }
            }
        }
        if shallow < 0. {
            // Inside: free along and out of the nearest face, stopped against it.
            let deeper = delta.dot(V::from(exit.map(f64::from))) < 0.;
            return (deeper || delta == V::ZERO).then_some(SweepContact {
                time: 0.,
                normal: if deeper { exit } else { [0; 3] },
            });
        }
        (enter >= 0. && enter <= 1. && enter < leave).then_some(SweepContact {
            time: enter,
            normal,
        })
    }
    fn place(&mut self, frame: Frame, motion: impl Into<RigidVelocity>, seconds: f64) -> bool {
        let motion = motion.into();
        // Empty bounds exclude the part from the tree until a valid refit.
        self.min = V::INFINITY;
        self.max = V::NEG_INFINITY;
        if !motion.linear.is_finite()
            || !motion.angular_velocity.is_finite()
            || !motion.pivot.is_finite()
        {
            return false;
        }
        let velocity = motion.linear;
        self.frame = frame;
        self.hit.velocity = velocity;
        let delta = velocity * seconds;
        // Only boxes in canonical corner order can use opposite corners
        // as bounds. Recheck the basis after every moving-frame refit.
        let mut axes = frame
            .basis
            .map(|axis| V::from(axis).cmpne(V::ZERO).bitmask());
        axes.sort_unstable();
        self.aligned = axes == [1, 2, 4] && self.canonical;
        for &p in &self.points {
            let point = frame.point(p);
            self.min = self.min.min(point);
            self.max = self.max.max(point);
        }
        self.min += delta.min(V::ZERO);
        self.max += delta.max(V::ZERO);
        true
    }
}
#[derive(Clone)]
struct Node {
    min: V,
    max: V,
    // End of the subtree in preorder. Leaf buckets address a contiguous feature range.
    end: usize,
    range: std::ops::Range<usize>,
}
#[derive(Default, Clone)]
struct Tree {
    features: Vec<Feature>,
    nodes: Vec<Node>,
}
impl Tree {
    fn build(&mut self, range: std::ops::Range<usize>) {
        let items = &mut self.features[range.clone()];
        if items.is_empty() {
            return;
        }
        let min = items.iter().fold(V::INFINITY, |a, b| a.min(b.min));
        let max = items.iter().fold(V::NEG_INFINITY, |a, b| a.max(b.max));
        let at = self.nodes.len();
        self.nodes.push(Node {
            min,
            max,
            end: at + 1,
            range: 0..0,
        });
        if items.len() <= 4 {
            self.nodes[at].range = range;
            return;
        }
        // Deep terrain columns often share the same floor. Split on centroid
        // spread so a long vertical probe does not visit every column.
        let (lo, hi) = items
            .iter()
            .fold((V::INFINITY, V::NEG_INFINITY), |(lo, hi), f| {
                let c = f.min + f.max;
                (lo.min(c), hi.max(c))
            });
        let axis = (hi - lo).max_position();
        let mid = items.len() / 2;
        let center = |f: &Feature| f.min[axis] + f.max[axis];
        items.select_nth_unstable_by(mid, |a, b| center(a).total_cmp(&center(b)));
        let split = range.start + mid;
        self.build(range.start..split);
        self.build(split..range.end);
        self.nodes[at].end = self.nodes.len();
    }

    fn sweep(
        &self,
        [min, max]: [V; 2],
        delta: V,
        keep: impl Fn(&Feature) -> bool,
        first: &mut Option<SweepContact>,
    ) {
        let (low, high) = (min + delta.min(V::ZERO), max + delta.max(V::ZERO));
        let mut i = 0;
        while let Some(node) = self.nodes.get(i) {
            if node.min.cmpgt(high).any() || node.max.cmplt(low).any() {
                i = node.end;
                continue;
            }
            i += 1;
            for feature in &self.features[node.range.clone()] {
                if feature.solid
                    && let Some(hit) = feature.meet([min, max], delta)
                    && first.is_none_or(|old| hit.time < old.time)
                    && keep(feature)
                {
                    *first = Some(hit);
                }
            }
        }
    }

    fn insert(
        &mut self,
        e: &Instance<'_>,
        scale: f64,
        seconds: f64,
        velocity: impl Fn(Option<&str>) -> V,
    ) {
        let entity: Arc<str> = e.id.as_str().into();
        e.features(scale, |index, layer, surface, key, points| {
            let frame = e.frame(key);
            let velocity = velocity(key);
            let hit = Hit {
                id: serde_json::json!([e.id, index]).to_string().into(),
                entity: entity.clone(),
                frame: key.map(Arc::from),
                layer,
                medium: e.body.medium(index, scale),
                interval: [0.; 2],
                surface: Arc::new(surface),
                point: V::ZERO,
                normal: V::ZERO,
                distance: 0.,
                fraction: 0.,
                start_overlap: false,
                velocity,
            };
            static BOX_EDGES: LazyLock<Vec<Edge>> =
                LazyLock::new(|| topology(&corners(V::ZERO, V::ONE)));
            let solid = e.solid && !matches!(hit.layer, Layer::Water | Layer::Trigger);
            let canonical = points.len() == 8 && points == corners(points[0], points[7]);
            let mut feature = Feature {
                min: V::ZERO,
                max: V::ZERO,
                canonical,
                edges: if canonical {
                    Cow::Borrowed(&BOX_EDGES)
                } else {
                    Cow::Owned(topology(&points))
                },
                points,
                aligned: false,
                solid,
                frame,
                hit,
            };
            feature.place(frame, velocity, seconds);
            self.features.push(feature);
        });
    }
}

/// Non-cloneable work credit. Split in logical order before dispatch, then
/// join after all readers finish. Dropping a share forfeits its unused work.
pub struct SpatialAllowance {
    owner: Arc<()>,
    frame: u64,
    remaining: usize,
}
impl SpatialAllowance {
    /// Work still available to this batch.
    pub fn remaining(&self) -> usize {
        self.remaining
    }

    /// Reserve up to the requested work from this allowance.
    pub fn split(&mut self, requested: usize) -> Self {
        let remaining = requested.min(self.remaining);
        self.remaining -= remaining;
        Self {
            owner: self.owner.clone(),
            frame: self.frame,
            remaining,
        }
    }

    /// Consume a finished share. Foreign or expired shares cannot fund this frame.
    pub fn join(&mut self, share: Self) -> bool {
        if !share.belongs_to(&self.owner, self.frame) {
            return false;
        }
        self.remaining += share.remaining;
        true
    }

    fn belongs_to(&self, owner: &Arc<()>, frame: u64) -> bool {
        self.frame == frame && Arc::ptr_eq(&self.owner, owner)
    }
}

/// Reusable storage for one active reader. Default reserves the largest legal
/// contact cap for systems that can outlive a world. See [`SpatialWorld::scratch`].
pub struct SpatialScratch {
    vertices: Vec<Vertex>,
    hits: Vec<SharedHit>,
    truncated: bool,
    candidates: usize,
    remaining: usize,
    limit: usize,
}
impl Default for SpatialScratch {
    fn default() -> Self {
        Self::new(MAX_CONTACTS)
    }
}
const MAX_CONTACTS: usize = 256;
impl SpatialScratch {
    fn new(contacts: usize) -> Self {
        Self {
            vertices: Vec::new(),
            hits: Vec::with_capacity(contacts),
            truncated: false,
            candidates: 0,
            remaining: 0,
            limit: 0,
        }
    }

    fn charge(&mut self, cost: usize) -> Option<()> {
        if self.remaining < cost {
            self.remaining = 0;
            return None;
        }
        self.remaining -= cost;
        Some(())
    }
    fn visit(
        &mut self,
        tree: &Tree,
        q: &SpatialQuery,
        cast: &Cast,
        seconds: f64,
        overrides: Option<&HashSet<String>>,
        detached: Option<&std::collections::BTreeSet<String>>,
    ) -> Option<()> {
        let overlaps = |lo: V, hi: V| lo.cmple(cast.max).all() && hi.cmpge(cast.min).all();
        let mut i = 0;
        while let Some(node) = tree.nodes.get(i) {
            self.charge(1)?;
            if !overlaps(node.min, node.max) {
                i = node.end;
                continue;
            }
            i += 1;
            for feature in &tree.features[node.range.clone()] {
                self.charge(1)?;
                self.candidates += 1;
                let hit = &feature.hit;
                if !overlaps(feature.min, feature.max)
                    || q.exclude.as_deref() == Some(&hit.entity)
                    || detached.is_some_and(|ids|ids.contains(hit.entity.as_ref()))|| overrides.is_some_and(|ids| ids.contains(hit.entity.as_ref()))
                    || q.layers.as_ref().is_some_and(|l| !l.contains(&hit.layer))
                    || matches!(q.path, Path::Ground { .. })
                        && matches!(hit.layer, Layer::Water | Layer::Trigger)
                    // Adjacent leaves share placements at a seam. Never charge
                    // a second convex sweep for a contact already retained.
                    || self.hits.iter().any(|h| h.id == hit.id)
                {
                    continue;
                }
                self.contact(feature, q, cast, seconds)?;
            }
        }
        Some(())
    }
    fn contact(
        &mut self,
        f: &Feature<impl AsRef<[V]>>,
        q: &SpatialQuery,
        cast: &Cast,
        seconds: f64,
    ) -> Option<()> {
        let origin = V::from(q.origin);
        let shift = if cast.travel > 0. && matches!(q.path, Path::Cast { .. }) {
            f.hit.velocity * seconds
        } else {
            V::ZERO
        };
        let mut relative = *cast;
        if shift != V::ZERO {
            let path = cast.direction * cast.travel - shift;
            relative.travel = path.length();
            relative.direction = path.normalize_or(cast.direction);
        }
        let points = f.points.as_ref();
        let mut frame = f.frame;
        frame.pos = (V::from(frame.pos) - origin).into();
        let axial = cast.count != 2 || cast.offsets[0].cmpne(V::ZERO).bitmask().count_ones() <= 1;
        let contact = if f.aligned && axial {
            self.charge(4)?;
            let a = frame.point(points[0]);
            let b = frame.point(points[7]);
            box_contact(a.min(b), a.max(b), &relative)
        } else if matches!(q.probe, Probe::Box { .. }) {
            let edges = &f.edges;
            // Six axial planes and a transformed bounds scan. Per edge:
            // four transforms, two incident faces, three silhouette tests,
            // then two transforms and three slabs for the witness.
            self.charge(6 + points.len() + 14 * edges.len())?;
            convex_box(
                points,
                edges,
                DMat3::from_cols_array_2d(&frame.basis),
                frame.pos.into(),
                &relative,
            )
        } else {
            let n = points.len().checked_mul(cast.count)?;
            let cost = n.checked_mul(n.checked_add(1)?)?;
            self.charge(if cast.radius > 0. { cost } else { cost / 2 })?;
            // Only grow reusable scratch for an expansion paid for by this call.
            self.vertices
                .try_reserve_exact(n.saturating_sub(self.vertices.len()))
                .ok()?;
            hull(
                points.iter().map(|p| frame.point(*p)),
                &relative,
                &mut self.vertices,
            )
        };
        let Some(c) = contact else {
            return Some(());
        };
        if matches!(q.path, Path::Ground { .. }) && c.normal.y <= 0. {
            return Some(());
        }
        let mut hit = f.hit.clone();
        hit.interval = [f.min.y, f.max.y];
        hit.fraction = if relative.travel == 0. {
            0.
        } else {
            c.distance / relative.travel
        };
        hit.distance = if shift == V::ZERO {
            c.distance
        } else {
            hit.fraction * cast.travel
        };
        hit.point = origin + c.point + shift * hit.fraction;
        hit.normal = c.normal;
        hit.start_overlap = c.distance == 0.;
        let i = self.hits.partition_point(|h| {
            h.distance
                .total_cmp(&hit.distance)
                .then_with(|| h.id.encode_utf16().cmp(hit.id.encode_utf16()))
                .is_lt()
        });
        if self.hits.len() == self.limit {
            self.truncated = true;
            if i == self.limit {
                return Some(());
            }
            self.hits.pop();
        }
        self.hits.insert(i, hit);
        Some(())
    }
}

/// Token for exactly one load attempt. A cancelled or replaced attempt cannot publish.
#[derive(Clone)]
pub struct SpatialTicket {
    tile: TileKey,
    attempt: Arc<()>,
    side: f64,
    revision: RegionalRevision,
    scale: f64,
}
/// Fully indexed logical leaf, ready to publish at a deferred command boundary.
pub struct SpatialLeaf {
    ticket: SpatialTicket,
    tree: Tree,
    rooms: BTreeMap<String, crate::RegionalPlacement>,
}
impl SpatialTicket {
    /// Block span in metres.
    pub fn side(&self) -> f64 {
        self.side
    }
    /// Address to read.
    pub fn tile(&self) -> TileKey {
        self.tile
    }
    /// Snapshot to read.
    pub fn revision(&self) -> &RegionalRevision {
        &self.revision
    }
    /// Build off-thread from a complete `spatial_leaf` result.
    pub fn prepare(&self, items: &[Instance<'_>]) -> SpatialLeaf {
        let mut tree = Tree::default();
        for e in items {
            tree.insert(e, self.scale, 0., |_| V::ZERO);
        }
        // The compiler supplies neighbouring placement owners, including many objects
        // that never reach this tile. Keep closed boundaries for tangency at seams.
        let x = f64::from(self.tile.x) * self.side;
        let z = f64::from(self.tile.z) * self.side;
        tree.features.retain(|f| {
            f.min.x <= x + self.side && f.min.z <= z + self.side && f.max.x >= x && f.max.z >= z
        });
        tree.features.shrink_to_fit();
        tree.build(0..tree.features.len());
        SpatialLeaf {
            ticket: self.clone(),
            rooms: items
                .iter()
                .filter_map(|e| e.placement.as_ref().map(|p| (e.id.clone(), p.clone())))
                .collect(),
            tree,
        }
    }
}

/// Live block cuboid in absolute metres, with its stable placement or ground owner.
pub struct VoxelBox<'a> {
    /// Runtime placement or world-scoped tile key.
    pub owner: &'a str,
    /// Placement-local block and cuboid ordinal.
    pub cell: [i32; 3],
    /// Index within this cell's physical state.
    pub part: usize,
    /// Terrain texture layer or structure material.
    pub surface: &'a Arc<Surface>,
    /// Terrain or structure.
    pub layer: Layer,
    /// Absolute low corner.
    pub min: V,
    /// Absolute high corner.
    pub max: V,
}
/// The regional stream supplies live cells while static leaves own props, decks and doors.
pub trait SpatialVoxels: Send + Sync {
    /// Owners detached from the committed simulation, including their static parts.
    /// Standalone terrain readers have no placement owners.
    fn detached(&self) -> Arc<std::collections::BTreeSet<String>> {
        Arc::default()
    }
    /// Visit intersecting solids within the reader's remaining work allowance.
    /// The callback tightens the stop fraction. Return cost and the first unknown
    /// fraction, or infinity when the requested contacts are complete.
    fn visit(
        &self,
        bounds: [V; 2],
        displacement: V,
        movement: bool,
        limit: usize,
        stop: f64,
        visit: &mut dyn FnMut(VoxelBox) -> Option<f64>,
    ) -> Option<(usize, f64)>;
}

pub struct SpatialWorld {
    layers: SpatialLayers,
    epoch: u64,
    revision: RegionalRevision,
    scale: f64,
    side: f64,
    budget: SpatialBudget,
    owner: Arc<()>,
    frame: u64,
    pins: Arc<std::sync::atomic::AtomicUsize>,
    leaves: Arc<BTreeMap<TileKey, Arc<SpatialLeaf>>>,
    pending: BTreeMap<TileKey, Arc<()>>,
    voxels: Option<Arc<dyn SpatialVoxels>>,
    moving: Arc<Tree>,
    rotations: Arc<BTreeMap<Arc<str>, RigidVelocity>>,
    overrides: Arc<HashSet<String>>,
    seconds: f64,
}

/// One rigid root sampled in absolute world coordinates.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct RigidVelocity {
    /// Root translation in metres per second. Only this term affects linear sweeps.
    pub linear: V,
    /// World-space angular velocity in radians per second.
    pub angular_velocity: V,
    /// Absolute root position in metres, including for contacts on child frames.
    pub pivot: V,
}
impl RigidVelocity {
    /// World velocity in metres per second at the final absolute contact point.
    pub fn velocity_at(self, point: V) -> V {
        self.linear + self.angular_velocity.cross(point - self.pivot)
    }
}
impl From<V> for RigidVelocity {
    fn from(linear: V) -> Self {
        Self {
            linear,
            ..Self::default()
        }
    }
}

impl SpatialWorld {
    /// Bind the immutable generation's cell reader before publishing the first leaf.
    pub fn bind_voxels(&mut self, source: Arc<dyn SpatialVoxels>) {
        self.voxels = Some(source);
    }
    /// Advance cell queries without disturbing already sampled moving parts.
    pub fn publish_voxels(&mut self, revision: &RegionalRevision) {
        self.revision.revision = revision.revision;
        self.epoch = self.epoch.wrapping_add(1);
        self.pending.clear();
    }
    /// Start a new epoch with no known leaves. Use the header's block and tile sizes.
    /// Returns the world and its initial allowance, or an error for invalid dimensions or budgets.
    pub fn new(
        revision: RegionalRevision,
        block_meters: f64,
        tile_blocks: u32,
        budget: SpatialBudget,
        layers: SpatialLayers,
    ) -> Result<(Self, SpatialAllowance), RegionalError> {
        let side = block_meters * f64::from(tile_blocks);
        if !side.is_finite()
            || side <= 0.
            || budget.frame == 0
            || budget.call == 0
            || !(1..=MAX_CONTACTS).contains(&budget.contacts)
        {
            return fail("invalid spatial dimensions or budget");
        }
        let world = Self {
            layers,
            epoch: 0,
            revision,
            scale: block_meters / 16.,

            side,
            budget,
            owner: Arc::new(()),
            frame: 0,
            pins: Arc::default(),
            leaves: Arc::default(),
            pending: BTreeMap::new(),
            voxels: None,
            moving: Arc::default(),
            rotations: Arc::default(),
            overrides: Arc::default(),
            seconds: 0.,
        };
        let credit = world.allowance();
        Ok((world, credit))
    }

    /// Begin a new work interval. Invalidates outstanding shares.
    pub fn next_frame(&mut self) -> SpatialAllowance {
        self.frame += 1;
        self.allowance()
    }
    fn allowance(&self) -> SpatialAllowance {
        SpatialAllowance {
            owner: self.owner.clone(),
            frame: self.frame,
            remaining: self.budget.frame,
        }
    }

    /// Preallocate one reader for this world's contact cap.
    pub fn scratch(&self) -> SpatialScratch {
        SpatialScratch::new(self.budget.contacts)
    }

    /// Sample a point or vertical segment. Unavailable leaves do not produce transitions.
    pub fn medium_at(
        &self,
        origin: V,
        height: f64,
        previous: Option<&Arc<MediumInterval>>,
        scratch: &mut SpatialScratch,
        allowance: &mut SpatialAllowance,
    ) -> Option<MediumSample> {
        let q = SpatialQuery {
            origin: origin.into(),
            probe: Probe::Point,
            path: if height == 0. {
                Path::Overlap
            } else {
                Path::Cast {
                    direction: V::Y.into(),
                    travel: height,
                }
            },
            layers: Some(vec![Layer::Water, Layer::Terrain, Layer::Structure]),
            exclude: None,
            limit: self.budget.contacts,
        };
        let answer = self.query(&q, scratch, allowance);
        if !matches!(answer.status, "hit" | "miss") {
            return None;
        }
        let mut solids: Vec<_> = answer
            .hits
            .iter()
            .filter(|h| h.medium.is_none())
            .map(|h| h.interval)
            .collect();
        solids.sort_unstable_by(|a, b| a[0].total_cmp(&b[0]));
        let mut medium: Option<Arc<MediumInterval>> = None;
        let mut weight = 0.;
        for run in answer.hits.iter().filter_map(|hit| hit.medium.as_ref()) {
            let mut start = origin.y.max(run.low);
            let end = (origin.y + height).min(run.high);
            let mut depth = 0.;
            for &[lo, hi] in &solids {
                if hi <= start || lo > end {
                    continue;
                }
                depth += (lo - start).max(0.);
                start = hi;
            }
            depth += (end - start).max(0.);
            if depth == 0. && (start > end || height > 0. && end > origin.y) {
                continue;
            }
            let fraction = if height == 0. {
                if origin.y < run.high { 1. } else { 0. }
            } else {
                (depth / height).min(1.)
            };
            if fraction > weight
                || (fraction == weight
                    && medium
                        .as_ref()
                        .is_none_or(|other| run.medium.id < other.medium.id))
            {
                medium = Some(run.clone());
                weight = fraction;
            }
        }
        let mut events = Vec::new();
        let same = previous.map(|r| &r.medium.id) == medium.as_ref().map(|r| &r.medium.id);
        if let Some(old) = previous
            && !same
        {
            events.push(("exit", old.clone()));
        }
        if let Some(next) = &medium {
            events.push((if same { "stay" } else { "enter" }, next.clone()));
        }
        let state = if medium.is_none() {
            "dry"
        } else if weight >= 1. {
            "submerged"
        } else {
            "surface"
        };
        Some(MediumSample {
            medium,
            weight,
            state,
            events,
        })
    }

    /// Query cache key for membership, revision, poses and contact velocities.
    pub fn epoch(&self) -> u64 {
        self.epoch
    }

    /// Current product identity.
    pub fn revision(&self) -> &RegionalRevision {
        &self.revision
    }
    /// Begin or supersede one load without removing the existing committed leaf.
    pub fn request(&mut self, tile: TileKey) -> SpatialTicket {
        let attempt = Arc::new(());
        self.pending.insert(tile, attempt.clone());
        SpatialTicket {
            tile,
            attempt,
            side: self.side,
            revision: self.revision.clone(),
            scale: self.scale,
        }
    }
    /// Release a pending read without disturbing a later request.
    pub fn cancel(&mut self, ticket: &SpatialTicket) -> bool {
        if ticket.revision != self.revision
            || !self
                .pending
                .get(&ticket.tile)
                .is_some_and(|p| Arc::ptr_eq(p, &ticket.attempt))
        {
            return false;
        }
        self.pending.remove(&ticket.tile);
        true
    }
    /// Publish one complete `spatial_leaf` result. Missing input must stay unavailable.
    pub fn publish(&mut self, leaf: SpatialLeaf) -> bool {
        let tile = leaf.ticket.tile;
        if !self.cancel(&leaf.ticket) || tile.level != 0 {
            return false;
        }
        self.epoch += 1;
        self.evict(tile);
        Arc::make_mut(&mut self.leaves).insert(tile, Arc::new(leaf));
        true
    }
    pub fn acoustic_space<'a>(
        &self,
        p: V,
        id: &str,
        header: &'a crate::RegionalHeader,
    ) -> Option<&'a str> {
        let tile = TileKey::new(
            0,
            (p.x / self.side).floor() as i32,
            (p.z / self.side).floor() as i32,
        );
        let placement = self.leaves.get(&tile)?.rooms.get(id)?;
        Some(&room_record(placement, header, p)?.acoustic_space)
    }
    /// Release a logical leaf and all pending reads. Render eviction does not call this.
    pub fn evict(&mut self, tile: TileKey) {
        self.pending.remove(&tile);
        if Arc::make_mut(&mut self.leaves).remove(&tile).is_some() {
            self.epoch += 1;
        }
    }
    /// Replace the complete set of moving instances from the current authoritative pose.
    /// Positive casts follow each part's linear motion over `seconds`. Overlap and support sample now.
    pub fn pose<'a>(
        &mut self,
        items: impl IntoIterator<Item = &'a Instance<'a>>,
        seconds: f64,
        velocity: impl Fn(&str, Option<&str>) -> V,
    ) {
        let mut tree = Tree::default();
        let overrides = Arc::make_mut(&mut self.overrides);
        overrides.clear();
        Arc::make_mut(&mut self.rotations).clear();
        for e in items {
            overrides.insert(e.id.clone());
            tree.insert(e, self.scale, seconds, |key| velocity(&e.id, key));
        }
        tree.build(0..tree.features.len());
        self.epoch += 1;
        self.moving = Arc::new(tree);
        self.seconds = seconds;
    }
    /// Update existing parts in place each simulation step. Supply the world transform and
    /// linear velocity per part or one rigid root velocity shared by all its parts.
    /// Non-finite motion leaves the part inactive until corrected. Call `pose` on membership changes.
    pub fn refit<M: Into<RigidVelocity>>(
        &mut self,
        seconds: f64,
        sample: impl Fn(&str, Option<&str>) -> (Frame, M),
    ) {
        let mut changed = self.seconds != seconds;
        self.seconds = seconds;
        let moving = Arc::make_mut(&mut self.moving);
        let rotations = Arc::make_mut(&mut self.rotations);
        for feature in &mut moving.features {
            let (frame, motion) = sample(&feature.hit.entity, feature.hit.frame.as_deref());
            let motion = motion.into();
            let was_active = feature.min != V::INFINITY;
            let moved = feature.frame.pos != frame.pos
                || feature.frame.basis != frame.basis
                || feature.hit.velocity != motion.linear;
            let active = feature.place(frame, motion, seconds);
            changed |= was_active != active || (active && moved);
            let entity = &feature.hit.entity;
            if active && motion.angular_velocity != V::ZERO {
                changed |= rotations.insert(entity.clone(), motion) != Some(motion);
            } else if !rotations.is_empty() {
                changed |= rotations.remove(entity).is_some();
            }
        }
        if changed {
            self.epoch += 1;
        }
        // Reuse the existing preorder layout. Children immediately follow their parent.
        let nodes = &mut moving.nodes;
        for i in (0..nodes.len()).rev() {
            let range = nodes[i].range.clone();
            let (min, max) = if range.is_empty() {
                let a = &nodes[i + 1];
                let b = &nodes[a.end];
                (a.min.min(b.min), a.max.max(b.max))
            } else {
                moving.features[range]
                    .iter()
                    .fold((V::INFINITY, V::NEG_INFINITY), |(lo, hi), f| {
                        (lo.min(f.min), hi.max(f.max))
                    })
            };
            nodes[i].min = min;
            nodes[i].max = max;
        }
    }
    /// The first contact of a moving box, or of a ray when its bounds are one point, with the
    /// cells of `cells` and with the boxes of every placement that has none. In blocks, by the
    /// rules of [`World::sweep`]. At equal times the cells answer. `cells` may be a later edit
    /// of the same generation. A box that holds the start lets the body leave by its nearest
    /// face, and never go deeper. Ground that is not loaded is an error.
    ///
    /// It spends no allowance. The step budget of `cells` bounds the cells, and the boxes cost the
    /// leaves under the swept bounds times the boxes met in each. More than [`SWEEP_LEAVES`]
    /// leaves or a number that is not finite is refused before any box is read.
    pub fn sweep(
        &self,
        cells: &World<'_>,
        body: Bounds,
        delta: [f64; 3],
        mask: u32,
    ) -> Result<Option<SweepContact>, RegionalError> {
        let max = (body.min != body.max).then_some(body.max);
        let mut first = cells
            .cast(body.min, max, delta, mask, |_| true)
            .map_err(|e| RegionalError::Unavailable(format!("cells: {e:?}")))?
            .map(|hit| SweepContact {
                time: hit.time,
                normal: hit.normal,
            });
        if mask == 0 {
            return Ok(first);
        }
        let meters = self.scale * 16.;
        let (min, max) = (V::from(body.min) * meters, V::from(body.max) * meters);
        let delta = V::from(delta) * meters;
        let (low, high) = (min + delta.min(V::ZERO), max + delta.max(V::ZERO));
        let tile = |p: V| (p / self.side).floor().as_ivec3();
        let (from, to) = (tile(low), tile(high));
        let wide = |axis: usize| i64::from(to[axis]) - i64::from(from[axis]) + 1;
        if wide(0).saturating_mul(wide(2)) > SWEEP_LEAVES {
            return fail("sweep crosses too many leaves");
        }
        for key in (from.z..=to.z).flat_map(|z| (from.x..=to.x).map(move |x| TileKey::new(0, x, z)))
        {
            let leaf = self
                .leaves
                .get(&key)
                .ok_or_else(|| RegionalError::Unavailable(format!("boxes of {key:?}")))?;
            let still = |f: &Feature| !self.overrides.contains(f.hit.entity.as_ref());
            leaf.tree.sweep([min, max], delta, still, &mut first);
        }
        self.moving.sweep([min, max], delta, |_| true, &mut first);
        Ok(first)
    }
    /// Cast a point, sphere (zero axis), capsule or box, overlap, or find ground.
    /// Coordinates are absolute f64 metres and never shift with the renderer.
    /// A foreign or stale allowance is invalid and spends no work.
    pub fn query<'a>(
        &'a self,
        q: &SpatialQuery,
        s: &'a mut SpatialScratch,
        allowance: &mut SpatialAllowance,
    ) -> SpatialAnswer<'a> {
        s.hits.clear();
        s.candidates = 0;
        s.truncated = false;
        let allowed = allowance.remaining.min(self.budget.call);
        s.remaining = allowed;
        let status = (|| {
            if !allowance.belongs_to(&self.owner, self.frame) {
                return Some("invalid");
            }
            s.charge(1 + q.layers.as_ref().map_or(0, Vec::len))?;
            let Some(cast) = q.prepare(&self.layers) else {
                return Some("invalid");
            };
            s.limit = q.limit.min(self.budget.contacts);
            if s.limit > s.hits.capacity() {
                return None;
            }
            let Some((lo, hi)) = cast.tiles(self.side) else {
                return Some("unknown");
            };
            let cells = || {
                (lo.z as i32..=hi.z as i32)
                    .flat_map(|z| (lo.x as i32..=hi.x as i32).map(move |x| TileKey::new(0, x, z)))
            };
            for key in cells() {
                s.charge(1)?;
                if !self.leaves.contains_key(&key) {
                    return Some("unknown");
                }
            }
            let detached = self.voxels.as_ref().map(|v| v.detached());
            for key in cells() {
                let tree = &self.leaves[&key];
                s.visit(
                    &tree.tree,
                    q,
                    &cast,
                    0.,
                    Some(&self.overrides),
                    detached.as_deref(),
                )?;
            }
            s.visit(
                &self.moving,
                q,
                &cast,
                self.seconds,
                None,
                detached.as_deref(),
            )?;
            // The live voxel reader only owns solid terrain and structures.
            if let Some(voxels) = &self.voxels
                && q.layers.as_ref().is_none_or(|layers| {
                    layers
                        .iter()
                        .any(|l| matches!(l, Layer::Terrain | Layer::Structure))
                })
            {
                let stop = |s: &SpatialScratch| {
                    if q.limit == 1 || s.truncated {
                        s.hits.last().map_or(f64::INFINITY, |h| h.fraction)
                    } else {
                        f64::INFINITY
                    }
                };
                let (cost, unknown) = voxels.visit(
                    [cast.min, cast.max],
                    cast.direction * cast.travel,
                    !matches!(q.probe, Probe::Point),
                    s.remaining,
                    stop(s),
                    &mut |b| {
                        if q.exclude.as_deref() == Some(b.owner)
                            || q.layers.as_ref().is_some_and(|l| !l.contains(&b.layer))
                        {
                            return Some(stop(s));
                        }
                        s.candidates += 1;
                        let hit = Hit {
                            id: format!("{}:{:?}:{}", b.owner, b.cell, b.part).into(),
                            entity: b.owner.into(),
                            frame: None,
                            layer: b.layer,
                            medium: None,
                            interval: [0.; 2],
                            surface: b.surface.clone(),
                            point: V::ZERO,
                            normal: V::ZERO,
                            distance: 0.,
                            fraction: 0.,
                            start_overlap: false,
                            velocity: V::ZERO,
                        };
                        let feature = Feature {
                            min: b.min,
                            max: b.max,
                            points: corners(b.min, b.max),
                            canonical: true,
                            edges: Cow::Borrowed(&[]),
                            aligned: true,
                            solid: false,
                            frame: Frame::IDENTITY,
                            hit,
                        };
                        s.contact(&feature, q, &cast, 0.)?;
                        Some(stop(s))
                    },
                )?;
                s.charge(cost)?;
                if unknown <= 1. {
                    s.hits.retain(|h| h.fraction < unknown);
                    if s.hits.is_empty() {
                        return Some("unknown");
                    }
                    s.truncated = true;
                }
                if q.limit == 1 {
                    s.truncated = false;
                }
            }
            if !self.rotations.is_empty() {
                for hit in &mut s.hits {
                    if let Some(motion) = self.rotations.get(&hit.entity) {
                        hit.velocity = motion.velocity_at(hit.point);
                        if !hit.velocity.is_finite() {
                            return None;
                        }
                    }
                }
            }
            Some(if s.truncated {
                "truncated"
            } else if s.hits.is_empty() {
                "miss"
            } else {
                "hit"
            })
        })();
        allowance.remaining -= allowed - s.remaining;
        if matches!(status, Some("unknown") | None) {
            s.hits.clear();
        }
        SpatialAnswer {
            revision: &self.revision,
            status: status.unwrap_or("truncated"),
            hits: &s.hits,
            candidates: s.candidates,
        }
    }
}
