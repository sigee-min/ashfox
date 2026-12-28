//! Bounded native queries. One immutable tree per logical leaf, independent of draw residency.
use super::*;

use crate::{AshfoxOriginConfig, AshfoxSet, OriginAnchor};
use bevy::prelude::{
    App, Commands, First, IntoScheduleConfigs, Plugin, Res, ResMut, Resource, Update,
};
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

// A directed edge and the opposite vertex on each incident triangle.
// Grow the local hull once at insertion. Visible faces cancel their shared
// edges, leaving only the horizon to join to the new point.
type Edge = [usize; 4];
fn topology(points: &[V]) -> Vec<Edge> {
    let a = points[0];
    let farthest = |score: &dyn Fn(V) -> f64| {
        (1..points.len())
            .max_by(|&i, &j| score(points[i] - a).total_cmp(&score(points[j] - a)))
            .unwrap()
    };
    let b = farthest(&V::length_squared);
    let ab = points[b] - a;
    let c = farthest(&|p| ab.cross(p).length_squared());
    let Some(normal) = ab.cross(points[c] - a).try_normalize() else {
        let end = (0..points.len())
            .min_by(|&i, &j| ab.dot(points[i]).total_cmp(&ab.dot(points[j])))
            .unwrap();
        return vec![[end, b, end, b]];
    };
    // Seed a volume before processing coplanar vertices. For a flat input,
    // discard the temporary apex and keep both sides of the base.
    let d = farthest(&|p| normal.dot(p).abs());
    let flat = normal.dot(points[d] - a).abs() <= EPS;
    let first = if flat { points.len() } else { d };
    let vertex = |i: usize| {
        if i == points.len() {
            a + normal
        } else {
            points[i]
        }
    };
    let mut faces = vec![[0, b, c], [0, c, b]];
    let mut edges = BTreeMap::new();
    let sides = |[i, j, k]: [usize; 3]| [(i, j, k), (j, k, i), (k, i, j)];
    for index in std::iter::once(first).chain(0..points.len()) {
        let p = vertex(index);
        faces.retain(|&face| {
            let [u, v, w] = face.map(vertex);
            let n = (v - u).cross(w - u);
            if n.dot(p - u) <= EPS * n.length() {
                return true;
            }
            for (i, j, _) in sides(face) {
                if edges.remove(&(j, i)).is_none() {
                    edges.insert((i, j), index);
                }
            }
            false
        });
        faces.extend(edges.keys().map(|&(i, j)| [i, j, index]));
        edges.clear();
    }
    if flat {
        faces.retain(|f| !f.contains(&first));
        for i in 0..faces.len() {
            let [a, b, c] = faces[i];
            faces.push([a, c, b]);
        }
    }
    let mut hull = Vec::with_capacity(faces.len() * 3 / 2);
    for (i, j, k) in faces.into_iter().flat_map(sides) {
        if let Some(l) = edges.remove(&(j, i)) {
            hull.push([i, j, k, l]);
        } else {
            edges.insert((i, j), k);
        }
    }
    hull
}

// Clip the centre line against the faces of the Minkowski sum. Besides
// the two sets of face normals, only silhouette edges can supply a plane
// when the solid is extruded along a box axis.
fn convex_box(points: &[V], edges: &[Edge], frame: Frame, cast: &Cast) -> Option<Contact> {
    let half = cast.offsets[0].abs();
    let point = |i: usize| frame.point(points[i]);
    let mut near = f64::NEG_INFINITY;
    let mut far = cast.travel;
    let mut inner = None;
    let mut normal = V::ZERO;
    let mut plane = |n: V, p: V| {
        let depth = n.dot(p) + n.abs().dot(half);
        let speed = n.dot(cast.direction);
        if depth >= 0. {
            better(
                &mut inner,
                Contact {
                    distance: 0.,
                    normal: n,
                    point: V::ZERO,
                    depth,
                },
            );
        } else if speed >= 0. {
            return None;
        }
        if speed < 0. {
            let t = depth / speed;
            if t > near || t == near && n.to_array() < normal.to_array() {
                near = t;
                normal = n;
            }
        } else if speed > 0. {
            far = far.min(depth / speed);
        }
        (near <= far).then_some(())
    };
    let (mut lo, mut hi) = (V::INFINITY, V::NEG_INFINITY);
    for &p in points {
        let p = frame.point(p);
        lo = lo.min(p);
        hi = hi.max(p);
    }
    for axis in V::AXES {
        plane(-axis, lo)?;
        plane(axis, hi)?;
    }
    let winding = DMat3::from_cols_array_2d(&frame.basis)
        .determinant()
        .signum();
    for &[i, j, k, l] in edges {
        let a = point(i);
        let edge = point(j) - a;
        let left = edge.cross(point(k) - a);
        let right = (point(l) - a).cross(edge);
        // Visit each outward triangle once, at its least index.
        if i < j
            && i < k
            && let Some(n) = left.try_normalize()
        {
            plane(n * winding, a)?;
        }
        if j < i
            && j < l
            && let Some(n) = right.try_normalize()
        {
            plane(n * winding, a)?;
        }
        for axis in V::AXES {
            let side = left.dot(axis);
            if side * right.dot(axis) < 0. {
                plane(edge.cross(axis).normalize() * side.signum(), a)?;
            } else if k == i
                && l == j
                && let Some(n) = edge.cross(axis).try_normalize()
            {
                plane(n, a)?;
                plane(-n, a)?;
            }
        }
    }
    let mut hit = if near > 0. {
        Contact {
            distance: near,
            normal,
            point: V::ZERO,
            depth: 0.,
        }
    } else {
        inner?
    };
    let center = cast.direction * hit.distance + hit.normal * hit.depth;
    // At contact either a solid edge intersects the box or the supporting
    // box feature lies entirely in a solid face. Recover a solid witness.
    hit.point = center
        - V::select(
            hit.normal.cmpeq(V::ZERO),
            V::ZERO,
            hit.normal.signum() * half,
        );
    for &[i, j, _, _] in edges {
        let a = point(i);
        let delta = point(j) - a;
        let gap = center - a;
        if let Some((start, end, _)) = slab(gap - half, gap + half, delta, 1., EPS) {
            hit.point = a + delta * ((start + end) * 0.5);
            break;
        }
    }
    Some(hit)
}

struct Feature<P = Vec<V>> {
    min: V,
    max: V,
    points: P,
    edges: Cow<'static, [Edge]>,
    canonical: bool,
    aligned: bool,
    frame: Frame,
    hit: SharedHit,
}
impl Feature {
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
struct Node {
    min: V,
    max: V,
    // End of the subtree in preorder. Leaf buckets address a contiguous feature range.
    end: usize,
    range: std::ops::Range<usize>,
}
#[derive(Default)]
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
                frame,
                hit,
            };
            feature.place(frame, velocity, seconds);
            self.features.push(feature);
        });
    }
}

// Sweep the probe centre against the expanded solid, then return the witness
// on the original solid. All bounds here are relative to the query origin.
fn box_contact(min: V, max: V, cast: &Cast) -> Option<Contact> {
    let extent = cast.offsets[0].abs();
    let (lo, hi) = (min - extent, max + extent);
    let nearest = V::ZERO.clamp(lo, hi);
    let gap = nearest.length();
    let mut hit = if gap == 0. {
        let mut best = None;
        for i in 0..3 {
            for (face, sign) in [(lo[i], -1.), (hi[i], 1.)] {
                let axis = V::AXES[i];
                better(
                    &mut best,
                    Contact {
                        distance: 0.,
                        point: axis * face,
                        normal: axis * sign,
                        depth: face.abs(),
                    },
                );
            }
        }
        best?
    } else if gap <= cast.radius {
        Contact {
            distance: 0.,
            point: nearest,
            normal: -nearest / gap,
            depth: gap,
        }
    } else if cast.travel == 0. {
        return None;
    } else if cast.radius > 0. {
        rounded_box(lo, hi, cast)?
    } else {
        let (distance, _, normal) = slab(lo, hi, cast.direction, cast.travel, 0.)?;
        Contact {
            distance,
            normal,
            point: cast.direction * distance,
            depth: 0.,
        }
    };
    hit.point = hit.point.clamp(min, max);
    Some(hit)
}

fn slab(lo: V, hi: V, direction: V, mut far: f64, tolerance: f64) -> Option<(f64, f64, V)> {
    let mut distance = f64::NEG_INFINITY;
    let mut normal = V::ZERO;
    for i in 0..3 {
        let v = direction[i];
        if v == 0. {
            if lo[i] > tolerance || hi[i] < -tolerance {
                return None;
            }
            continue;
        }
        let (a, b) = (lo[i] / v, hi[i] / v);
        let entry = a.min(b);
        far = far.min(a.max(b));
        let n = V::AXES[i] * -v.signum();
        if entry > distance || entry == distance && n.to_array() < normal.to_array() {
            distance = entry;
            normal = n;
        }
    }
    let start = distance.max(0.);
    (start <= far + tolerance).then_some((start, far, normal))
}

// Between slab crossings the clamped axes are constant, so squared
// distance to the expanded box is a single quadratic on each interval.
fn rounded_box(lo: V, hi: V, cast: &Cast) -> Option<Contact> {
    let mut cuts = [0.; 8];
    let mut count = 1;
    let dir = cast.direction;
    for i in 0..3 {
        if dir[i] != 0. {
            for t in [lo[i] / dir[i], hi[i] / dir[i]] {
                if t > 0. && t < cast.travel {
                    cuts[count] = t;
                    count += 1;
                }
            }
        }
    }
    cuts[count] = cast.travel;
    cuts[..=count].sort_unstable_by(f64::total_cmp);
    for &[a, b] in cuts[..=count].array_windows() {
        let mid = dir * (a + (b - a) * 0.5);
        let bound = mid.clamp(lo, hi);
        let outside = mid.cmpne(bound);
        let Some(t) = entry(
            V::select(outside, bound, V::ZERO),
            V::select(outside, dir, V::ZERO),
            cast.radius,
        ) else {
            continue;
        };
        if t < 0. || t < a - EPS || t > b + EPS {
            continue;
        }
        let distance = t.clamp(a, b);
        let center = dir * distance;
        let point = center.clamp(lo, hi);
        return Some(Contact {
            distance,
            point,
            normal: (center - point).normalize(),
            depth: 0.,
        });
    }
    None
}

/// Non-cloneable work credit. Split in logical order before dispatch, then
/// join after all readers finish. Dropping a share forfeits its unused work.
#[derive(Resource)]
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
        voxels: Option<&dyn SpatialVoxels>,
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
                    || voxels.is_some_and(|v|!v.attached(&hit.entity))
                    || q.exclude.as_deref() == Some(&hit.entity)
                    || overrides.is_some_and(|ids| ids.contains(hit.entity.as_ref()))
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
            convex_box(points, edges, frame, &relative)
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
    rooms: BTreeMap<String, crate::regional::RegionalPlacement>,
    structures: BTreeMap<String, DoorTree>,
}
struct DoorTree {
    archetype: usize,
    root: Frame,
    rest: Arc<StructureLeaves>,
    tree: Tree,
}
impl DoorTree {
    fn pose(&mut self, state: &StructureLeaves, meters: f64) {
        for f in &mut self.tree.features {
            let leaf = &state.frames[f.hit.frame.as_deref().unwrap()];
            f.place(self.root.compose(leaf.local(meters)), V::ZERO, 0.);
        }
        self.tree.nodes.clear();
        self.tree.build(0..self.tree.features.len());
    }
}
struct PlacedLeaves {
    archetype: usize,
    revision: u64,
    cells: std::collections::BTreeSet<TileKey>,
    state: Arc<StructureLeaves>,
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
        let mut structures = BTreeMap::new();
        for e in items {
            let first = tree.features.len();
            tree.insert(e, self.scale, 0., |_| V::ZERO);
            if let Some((archetype, rest)) = &e.leaves {
                let mut doors = Tree::default();
                for i in (first..tree.features.len()).rev() {
                    if tree.features[i]
                        .hit
                        .frame
                        .as_deref()
                        .is_some_and(|id| rest.frames.contains_key(id))
                    {
                        doors.features.push(tree.features.swap_remove(i));
                    }
                }
                structures.insert(
                    e.id.clone(),
                    DoorTree {
                        root: e.root,
                        archetype: *archetype,
                        rest: rest.clone(),
                        tree: doors,
                    },
                );
            }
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
            structures,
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
    /// A model attached to a removed support has no contacts.
    fn attached(&self, entity: &str) -> bool;
}

/// Logical collision residency. Insert as a resource on either client or server.
/// Use `Commands::queue` in StreamDiff to publish loads before SpawnBudget.
/// Hold `Res<SpatialWorld>` until all batches join, before any exclusive writes.
#[derive(Resource)]
pub struct SpatialWorld {
    epoch: u64,
    revision: RegionalRevision,
    scale: f64,
    side: f64,
    origin: V,
    budget: SpatialBudget,
    owner: Arc<()>,
    frame: u64,
    leaves: BTreeMap<TileKey, SpatialLeaf>,
    structures: BTreeMap<String, PlacedLeaves>,
    pending: BTreeMap<TileKey, Arc<()>>,
    voxels: Option<Arc<dyn SpatialVoxels>>,
    moving: Tree,
    rotations: BTreeMap<Arc<str>, RigidVelocity>,
    overrides: HashSet<String>,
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
            epoch: 0,
            revision,
            scale: block_meters / 16.,
            origin: V::ZERO,
            side,
            budget,
            owner: Arc::new(()),
            frame: 0,
            leaves: BTreeMap::new(),
            structures: BTreeMap::new(),
            pending: BTreeMap::new(),
            voxels: None,
            moving: Tree::default(),
            rotations: BTreeMap::new(),
            overrides: HashSet::new(),
            seconds: 0.,
        };
        let credit = world.allowance();
        Ok((world, credit))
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
    pub fn publish(&mut self, mut leaf: SpatialLeaf) -> bool {
        let tile = leaf.ticket.tile;
        if !self.cancel(&leaf.ticket) || tile.level != 0 {
            return false;
        }
        self.epoch += 1;
        self.evict(tile);
        for (id, doors) in &mut leaf.structures {
            let held = self
                .structures
                .entry(id.clone())
                .or_insert_with(|| PlacedLeaves {
                    archetype: doors.archetype,
                    revision: 0,
                    cells: Default::default(),
                    state: doors.rest.clone(),
                });
            if held.archetype != doors.archetype {
                held.archetype = doors.archetype;
                held.state = doors.rest.clone();
                held.revision += 1;
            }
            held.cells.insert(tile);
            doors.pose(&held.state, self.scale * 16.);
        }
        self.leaves.insert(tile, leaf);
        true
    }
    pub(in crate::regional) fn acoustic_space<'a>(
        &self,
        p: V,
        id: &str,
        header: &'a crate::regional::RegionalHeader,
    ) -> Option<&'a str> {
        let tile = TileKey::new(
            0,
            (p.x / self.side).floor() as i32,
            (p.z / self.side).floor() as i32,
        );
        let placement = self.leaves.get(&tile)?.rooms.get(id)?;
        Some(&room_record(placement, header, p)?.acoustic_space)
    }
    /// Convert a local probe or pose after OriginShift to absolute metres.
    pub fn world_point(&self, local: V) -> V {
        self.origin + local
    }
    /// Release a logical leaf and all pending reads. Render eviction does not call this.
    pub fn evict(&mut self, tile: TileKey) {
        self.pending.remove(&tile);
        if let Some(leaf) = self.leaves.remove(&tile) {
            for id in leaf.structures.keys() {
                let held = self.structures.get_mut(id).unwrap();
                held.cells.remove(&tile);
                if held.cells.is_empty() {
                    held.revision += 1;
                }
            }
            self.epoch += 1;
        }
    }
    /// Immediately after a successful swap, invalidate its exact dependency set together.
    /// Placement revision for a live logical resident.
    pub fn leaf_revision(&self, id: &str) -> Option<u64> {
        let held = self.structures.get(id)?;
        (!held.cells.is_empty()).then_some(held.revision)
    }
    /// Poses persist across render and logical eviction in this world generation.
    pub fn structure_leaves(&self, id: &str, archetype: usize) -> Option<(u64, &StructureLeaves)> {
        self.structures
            .get(id)
            .filter(|s| s.archetype == archetype)
            .map(|s| (s.revision, s.state.as_ref()))
    }
    /// Publish before the native transform and lighting systems run this step.
    pub fn pose_leaf(&mut self, pose: StructurePose<'_>) -> Option<u64> {
        if pose.generation != self.revision.generation
            || self.leaf_revision(pose.placement) != Some(pose.expected_revision)
            || !(pose.value as f32).is_finite()
        {
            return None;
        }
        let held = self.structures.get_mut(pose.placement)?;
        if !held.state.frames.contains_key(pose.leaf) {
            return None;
        }
        Arc::make_mut(&mut held.state).sample(pose.leaf, pose.value, self.scale * 16.)?;
        for key in &held.cells {
            self.leaves
                .get_mut(key)
                .unwrap()
                .structures
                .get_mut(pose.placement)
                .unwrap()
                .pose(&held.state, self.scale * 16.);
        }
        held.revision += 1;
        self.epoch += 1;
        Some(held.revision)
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
        self.overrides.clear();
        self.rotations.clear();
        for e in items {
            self.overrides.insert(e.id.clone());
            tree.insert(e, self.scale, seconds, |key| velocity(&e.id, key));
        }
        tree.build(0..tree.features.len());
        self.epoch += 1;
        self.moving = tree;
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
        for feature in &mut self.moving.features {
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
                changed |= self.rotations.insert(entity.clone(), motion) != Some(motion);
            } else if !self.rotations.is_empty() {
                changed |= self.rotations.remove(entity).is_some();
            }
        }
        if changed {
            self.epoch += 1;
        }
        // Reuse the existing preorder layout. Children immediately follow their parent.
        let nodes = &mut self.moving.nodes;
        for i in (0..nodes.len()).rev() {
            let range = nodes[i].range.clone();
            let (min, max) = if range.is_empty() {
                let a = &nodes[i + 1];
                let b = &nodes[a.end];
                (a.min.min(b.min), a.max.max(b.max))
            } else {
                self.moving.features[range]
                    .iter()
                    .fold((V::INFINITY, V::NEG_INFINITY), |(lo, hi), f| {
                        (lo.min(f.min), hi.max(f.max))
                    })
            };
            nodes[i].min = min;
            nodes[i].max = max;
        }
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
            let Some(cast) = q.prepare() else {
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
            for key in cells() {
                let tree = &self.leaves[&key];
                s.visit(
                    &tree.tree,
                    q,
                    &cast,
                    0.,
                    Some(&self.overrides),
                    self.voxels.as_deref(),
                )?;
                for doors in tree.structures.values() {
                    s.visit(
                        &doors.tree,
                        q,
                        &cast,
                        0.,
                        Some(&self.overrides),
                        self.voxels.as_deref(),
                    )?;
                }
            }
            s.visit(
                &self.moving,
                q,
                &cast,
                self.seconds,
                None,
                self.voxels.as_deref(),
            )?;
            if let Some(voxels) = &self.voxels {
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

/// Replenish a shared frame budget on both server and client.
pub struct SpatialPlugin;
impl Plugin for SpatialPlugin {
    fn build(&self, app: &mut App) {
        app.add_systems(
            First,
            |world: Option<ResMut<SpatialWorld>>, mut commands: Commands| {
                if let Some(mut world) = world {
                    world.frame += 1;
                    commands.insert_resource(world.allowance());
                }
            },
        );
        app.add_systems(
            Update,
            sync_origin
                .after(AshfoxSet::OriginShift)
                .before(AshfoxSet::StreamDiff),
        );
    }
}
fn sync_origin(
    anchor: Option<Res<OriginAnchor>>,
    config: Option<Res<AshfoxOriginConfig>>,
    world: Option<ResMut<SpatialWorld>>,
) {
    if let (Some(anchor), Some(config), Some(mut world)) = (anchor, config, world) {
        world.origin = anchor.cell.0.as_dvec3() * config.cell_size_m;
    }
}
