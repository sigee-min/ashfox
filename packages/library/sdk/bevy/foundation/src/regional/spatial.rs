//! Pure f64 reader and reference queries for regional spatial sections.
//! No renderer, mesh readback or simulation clock is involved.
use super::{RegionalError, RegionalRevision, TileKey, index::fail};
use crate::assets::game::{GameSolid, GameSpace};
use bevy::math::{DMat3, DVec3 as V};
use serde::Deserialize;
use std::collections::{BTreeMap, HashSet};

mod leaves;
pub use leaves::*;
mod world;
pub use world::*;

type Point = [f64; 3];

/// A sampled affine frame in metres, with column-major basis.
#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Frame {
    /// World or parent-local origin.
    pub pos: Point,
    /// Columns of the local linear transform.
    pub basis: [Point; 3],
}
impl Frame {
    /// Identity frame, for an unplaced body.
    pub const IDENTITY: Self = Self {
        pos: [0.; 3],
        basis: [[1., 0., 0.], [0., 1., 0.], [0., 0., 1.]],
    };
    fn yaw(pos: V, degrees: f64) -> Self {
        let (mut s, mut c) = degrees.to_radians().sin_cos();
        if degrees % 90. == 0. {
            s = s.round();
            c = c.round();
        }
        Self {
            pos: pos.into(),
            basis: [[c, 0., -s], [0., 1., 0.], [s, 0., c]],
        }
    }
    /// Transform a local point, preserving scale and shear.
    pub fn point(self, p: V) -> V {
        V::from(self.pos) + DMat3::from_cols_array_2d(&self.basis) * p
    }
    /// Compose the same local frame for solids and sockets.
    pub fn compose(self, local: Self) -> Self {
        let linear = DMat3::from_cols_array_2d(&self.basis);
        Self {
            pos: self.point(local.pos.into()).into(),
            basis: local.basis.map(|v| (linear * V::from(v)).into()),
        }
    }
}

/// Canonical collision and sensor layers.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Layer {
    /// Finished grade.
    Terrain,
    /// Bridge deck.
    Bridge,
    /// Built matter.
    Structure,
    /// Leaf with a hinge.
    Door,
    /// Authored model part.
    Model,
    /// Fluid volume.
    Water,
    /// Sensor volume.
    Trigger,
}

/// Material or terrain layer / water kind.
#[derive(Debug, Clone, Deserialize)]
#[serde(untagged)]
pub enum Surface {
    /// Material name or bone.
    Name(String),
    /// Array layer or water kind.
    Index(#[serde(deserialize_with = "surface_index")] u32),
}

// JSON numbers such as 1.0 and 1e0 have the same value as 1 in JavaScript.
fn surface_index<'de, D: serde::Deserializer<'de>>(input: D) -> Result<u32, D::Error> {
    let value = f64::deserialize(input)?;
    let index = value as u32;
    if f64::from(index) == value {
        Ok(index)
    } else {
        Err(serde::de::Error::custom("invalid surface index"))
    }
}

/// Local bounds in sixteenths of a block, with an optional frame.
#[derive(Debug, Clone, Deserialize)]
pub struct SpatialBox(
    pub Layer,
    pub Surface,
    pub f64,
    pub f64,
    pub f64,
    pub f64,
    pub f64,
    pub f64,
    #[serde(default)] pub Option<String>,
);

/// An authored structure port.
#[derive(Debug, Deserialize)]
pub struct Port {
    /// Socket identity.
    pub id: String,
    /// Hook schema.
    pub schema: String,
    /// Local metres.
    pub position: Point,
    /// Authored cardinal direction.
    pub normal: String,
}

/// A finest tile or one shared archetype.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SpatialBody {
    /// Merged cells, doors, water and sensors.
    pub boxes: Vec<SpatialBox>,
    /// Rest frames by hinge or bone.
    pub frames: BTreeMap<String, Frame>,
    /// Physical parts in bone space.
    pub solids: Vec<GameSolid>,
    /// Access and load sockets.
    pub sockets: Vec<GameSpace>,
    /// Structure connections.
    pub ports: Vec<Port>,
}

/// Decode one verified spatial range or spatial.json archetype file.
pub fn read_spatial(bytes: &[u8]) -> Result<SpatialBody, RegionalError> {
    let b: SpatialBody = serde_json::from_slice(bytes)?;
    let valid = |lo: Point, hi: Point| V::from(lo).cmplt(hi.into()).all();
    let has = |k: &String| b.frames.contains_key(k);
    if !b
        .boxes
        .iter()
        .all(|SpatialBox(_, surface, x, y, z, u, v, w, key)| {
            !matches!(surface, Surface::Name(name) if name.is_empty())
                && valid([*x, *y, *z], [*u, *v, *w])
                && key.as_ref().is_none_or(has)
        })
        || !b.solids.iter().all(|s| match s {
            GameSolid::Box { bone, min, max } => has(bone) && valid(*min, *max),
            GameSolid::Convex { bone, vertices } => has(bone) && vertices.len() >= 4,
        })
        || !GameSpace::valid_list(&b.sockets)
        || !b.sockets.iter().all(|s| has(&s.bone))
        || !b.ports.iter().all(|p| {
            !p.id.is_empty()
                && !p.schema.is_empty()
                && matches!(p.normal.as_str(), "north" | "south" | "east" | "west")
        })
    {
        return fail("invalid spatial body");
    }
    Ok(b)
}

/// Placement and sampled poses of one committed step. Poses override local rest frames in world metres.
pub struct Instance<'a> {
    /// Stable placement or world-scoped chunk key.
    pub id: String,
    /// Shared immutable geometry.
    pub body: &'a SpatialBody,
    /// Placement frame.
    pub root: Frame,
    /// World frames sampled at this step.
    pub poses: BTreeMap<String, Frame>,
    placement: Option<super::RegionalPlacement>,
    leaves: Option<(usize, std::sync::Arc<StructureLeaves>)>,
}
impl<'a> Instance<'a> {
    /// Bind shared rest geometry to a placement before sampling moving frames.
    pub fn new(id: String, body: &'a SpatialBody, root: Frame) -> Self {
        Self {
            id,
            body,
            root,
            poses: BTreeMap::new(),
            placement: None,
            leaves: None,
        }
    }
    /// Apply one pose to a bone or hinge. None means the root.
    pub fn frame(&self, key: Option<&str>) -> Frame {
        key.map_or(self.root, |k| {
            self.poses
                .get(k)
                .copied()
                .unwrap_or_else(|| self.root.compose(self.body.frames[k]))
        })
    }
    /// Each socket in the same pose as its parent solid.
    pub fn sockets(&self) -> impl Iterator<Item = (&GameSpace, V)> {
        self.body
            .sockets
            .iter()
            .map(|s| (s, self.frame(Some(&s.bone)).point(s.origin.into())))
    }
}

/// Closed probe centered at the query origin.
#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Probe {
    /// Ray or point overlap.
    Point,
    /// Axis-aligned box.
    Box {
        /// Positive half extents.
        half: Point,
    },
    /// Sphere when axis is zero.
    Capsule {
        /// Centre to segment endpoint.
        axis: Point,
        /// Radius in metres.
        radius: f64,
    },
}
/// Path of the probe centre.
#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Path {
    /// Zero travel.
    Overlap,
    /// Downward support.
    Ground {
        /// Maximum drop in metres.
        travel: f64,
    },
    /// Linear sweep.
    Cast {
        /// Unit vector.
        direction: Point,
        /// Maximum distance in metres.
        travel: f64,
    },
}
/// Query in the shared vector format.
#[derive(Deserialize)]
pub struct SpatialQuery {
    /// Centre at start in metres.
    pub origin: Point,
    /// Shape to sweep.
    pub probe: Probe,
    /// Motion of the centre.
    pub path: Path,
    /// Positive result cap.
    pub limit: usize,
    /// Include only these layers.
    pub layers: Option<Vec<Layer>>,
    /// Ignore this entity.
    pub exclude: Option<String>,
}
/// First contact on one feature. Zero distance includes initial overlap and tangency.
#[derive(Debug, Clone)]
pub struct Hit<S = String, M = Surface> {
    /// Opaque feature identity within the revision.
    pub id: S,
    /// Stable entity.
    pub entity: S,
    /// Frame name, if the feature moves.
    pub frame: Option<S>,
    /// Collision layer.
    pub layer: Layer,
    /// Material or fluid identity.
    pub surface: M,
    /// World-space contact point.
    pub point: V,
    /// Outward unit normal.
    pub normal: V,
    /// Metres travelled.
    pub distance: f64,
    /// Travel divided by requested distance.
    pub fraction: f64,
    /// Closed initial overlap, including tangency.
    pub start_overlap: bool,
    /// Velocity at contact in metres per second.
    pub velocity: V,
}
/// Complete result, including the snapshot on failure.
pub struct SpatialResult {
    /// Revision of every inspected chunk.
    pub revision: RegionalRevision,
    /// hit, truncated, miss, unknown or invalid.
    pub status: &'static str,
    /// Ordered by distance then UTF-16 feature id.
    pub hits: Vec<Hit>,
}

fn corners(lo: V, hi: V) -> [V; 8] {
    std::array::from_fn(|n| {
        V::new(
            if n & 1 == 1 { hi.x } else { lo.x },
            if n & 2 == 2 { hi.y } else { lo.y },
            if n & 4 == 4 { hi.z } else { lo.z },
        )
    })
}
#[derive(Clone, Copy)]
struct Cast {
    direction: V,
    travel: f64,
    radius: f64,
    offsets: [V; 8],
    count: usize,
    min: V,
    max: V,
}
impl SpatialQuery {
    fn prepare(&self) -> Option<Cast> {
        let (direction, travel) = match self.path {
            Path::Overlap => (V::NEG_Y, 0.),
            Path::Ground { travel } => (V::NEG_Y, travel),
            Path::Cast { direction, travel } => (V::from(direction), travel),
        };
        if self.limit == 0
            || !direction.is_finite()
            || !travel.is_finite()
            || travel < 0.
            || (direction.length() - 1.).abs() > 1e-12
        {
            return None;
        }
        let mut offsets = [V::ZERO; 8];
        let (count, radius, extent) = match self.probe {
            Probe::Point => (1, 0., V::ZERO),
            Probe::Box { half }
                if V::from(half).is_finite() && V::from(half).min_element() > 0. =>
            {
                let h = V::from(half);
                offsets = corners(-h, h);
                (8, 0., h)
            }
            Probe::Capsule { axis, radius } if radius > 0. => {
                let a = V::from(axis);
                offsets[0] = a;
                offsets[1] = -a;
                (
                    if a == V::ZERO { 1 } else { 2 },
                    radius,
                    a.abs() + V::splat(radius),
                )
            }
            _ => return None,
        };
        let start = V::from(self.origin);
        let end = start + direction * travel;
        let min = start.min(end) - extent;
        let max = start.max(end) + extent;
        (min.is_finite() && max.is_finite()).then_some(Cast {
            direction,
            travel,
            offsets,
            count,
            radius,
            min,
            max,
        })
    }
}

#[derive(Clone, Copy)]
struct Vertex {
    p: V,
    point: V,
}
#[derive(Clone, Copy)]
struct Contact {
    distance: f64,
    normal: V,
    point: V,
    depth: f64,
}
fn better(best: &mut Option<Contact>, hit: Contact) {
    let rank = |h: Contact| {
        (
            h.distance,
            if h.distance == 0. { h.depth.abs() } else { 0. },
            h.normal.to_array(),
        )
    };
    if best.is_none_or(|b| rank(hit) < rank(b)) {
        *best = Some(hit)
    }
}

fn entry(off: V, vel: V, r: f64) -> Option<f64> {
    let speed = vel.length_squared();
    if speed == 0. {
        return None;
    }
    let closest = off.dot(vel) / speed;
    let gap = (off - vel * closest).length();
    if closest < 0. || gap > r {
        return None;
    }
    Some(closest - ((r - gap) * (r + gap) / speed).sqrt())
}

fn rounded(a: Vertex, b: Vertex, cast: &Cast) -> Option<Contact> {
    let edge = b.p - a.p;
    let project = |v: V| {
        if edge == V::ZERO {
            0.
        } else {
            v.dot(edge) / edge.length_squared()
        }
    };
    let reject = |v: V| v - edge * project(v);
    let off = reject(a.p);
    let vel = reject(cast.direction);
    let r = cast.radius;
    let distance = if off.length() <= r {
        0.
    } else {
        entry(off, vel, r)?.max(0.)
    };
    if distance > cast.travel {
        return None;
    }
    let center = cast.direction * distance;
    let u = project(center - a.p);
    if !(0. ..=1.).contains(&u) {
        return None;
    }
    let p = a.p + edge * u;
    Some(Contact {
        distance,
        normal: (center - p).normalize_or(V::X),
        point: a.point + (b.point - a.point) * u,
        depth: p.length(),
    })
}

const EPS: f64 = 1e-12;
fn support(vertices: &[Vertex], a: V, cross: V) -> Option<V> {
    let n = cross.try_normalize()?;
    let (mut pos, mut neg) = (false, false);
    for v in vertices {
        let side = n.dot(v.p - a);
        pos |= side > EPS;
        neg |= side < -EPS;
        if pos && neg {
            return None;
        }
    }
    (pos != neg).then_some(if pos { -n } else { n })
}

// Exhaustive reference: supporting planes, edge cylinders, then vertex spheres.
// Preserve the solid witness while expanding by the moving segment or box.
fn hull(
    points: impl Iterator<Item = V>,
    cast: &Cast,
    vertices: &mut Vec<Vertex>,
) -> Option<Contact> {
    vertices.clear();
    vertices.extend(points.flat_map(|point| {
        cast.offsets[..cast.count]
            .iter()
            .map(move |&offset| Vertex {
                p: point + offset,
                point,
            })
    }));
    let (mut inside, mut inner, mut outer) = (true, None, None);
    for (i, &a) in vertices.iter().enumerate() {
        for (j, &b) in vertices.iter().enumerate().skip(i + 1) {
            for &c in &vertices[j + 1..] {
                let cross = (b.p - a.p).cross(c.p - a.p);
                let Some(normal) = support(vertices, a.p, cross) else {
                    continue;
                };
                let depth = normal.dot(a.p);
                inside &= depth >= 0.;
                let speed = -normal.dot(cast.direction);
                let gap = -depth - cast.radius;
                if gap > 0. && speed <= 0. {
                    return None;
                }
                let distance = if gap > 0. { gap / speed } else { 0. };
                if distance > cast.travel {
                    return None;
                }
                let center = cast.direction * distance;
                let delta = center + normal * (depth - normal.dot(center)) - a.p;
                let u = delta.cross(c.p - a.p).dot(cross) / cross.length_squared();
                let v = (b.p - a.p).cross(delta).dot(cross) / cross.length_squared();
                if u < -EPS || v < -EPS || u + v > 1. + EPS {
                    continue;
                }
                let point = a.point + (b.point - a.point) * u + (c.point - a.point) * v;
                better(
                    if depth >= 0. { &mut inner } else { &mut outer },
                    Contact {
                        distance,
                        normal,
                        point,
                        depth,
                    },
                );
            }
        }
    }
    if inside {
        return inner;
    }
    if cast.radius > 0. {
        for (i, &a) in vertices.iter().enumerate() {
            for &b in &vertices[i..] {
                if let Some(hit) = rounded(a, b, cast) {
                    better(&mut outer, hit)
                }
            }
        }
    }
    outer
}

impl Instance<'_> {
    fn features(
        &self,
        scale: f64,
        mut visit: impl FnMut(usize, Layer, Surface, Option<&str>, Vec<V>),
    ) {
        for (i, SpatialBox(l, s, x, y, z, u, v, w, key)) in self.body.boxes.iter().enumerate() {
            visit(
                i,
                *l,
                s.clone(),
                key.as_deref(),
                corners(V::new(*x, *y, *z) * scale, V::new(*u, *v, *w) * scale).to_vec(),
            );
        }
        for (i, solid) in self.body.solids.iter().enumerate() {
            let (bone, points) = match solid {
                GameSolid::Box { bone, min, max } => {
                    (bone, corners((*min).into(), (*max).into()).to_vec())
                }
                GameSolid::Convex { bone, vertices } => {
                    (bone, vertices.iter().copied().map(V::from).collect())
                }
            };
            visit(
                self.body.boxes.len() + i,
                Layer::Model,
                Surface::Name(bone.clone()),
                Some(bone),
                points,
            );
        }
    }
}

impl SpatialQuery {
    fn inspect(&self, e: &Instance<'_>, cast: &Cast, scale: f64, hits: &mut Vec<Hit>) {
        let ground = matches!(self.path, Path::Ground { .. });
        let origin = V::from(self.origin);
        let mut visit = |index: usize,
                         layer: Layer,
                         surface: Surface,
                         key: Option<&str>,
                         mut points: Vec<V>| {
            if ground && matches!(layer, Layer::Water | Layer::Trigger)
                || self.layers.as_ref().is_some_and(|l| !l.contains(&layer))
            {
                return;
            }
            let mut frame = e.frame(key);
            frame.pos = (V::from(frame.pos) - origin).into();
            for p in &mut points {
                *p = frame.point(*p)
            }
            if (0..3).any(|i| {
                points.iter().all(|p| p[i] < cast.min[i] - origin[i])
                    || points.iter().all(|p| p[i] > cast.max[i] - origin[i])
            }) {
                return;
            }
            let Some(contact) = hull(points.into_iter(), cast, &mut Vec::new()) else {
                return;
            };
            if ground && contact.normal.y <= 0. {
                return;
            }
            let distance = contact.distance;
            hits.push(Hit {
                id: serde_json::json!([e.id, index]).to_string(),
                entity: e.id.to_owned(),
                frame: key.map(str::to_owned),
                layer,
                surface,
                point: origin + contact.point,
                normal: contact.normal,
                distance,
                fraction: if cast.travel == 0. {
                    0.
                } else {
                    distance / cast.travel
                },
                velocity: V::ZERO,
                start_overlap: distance == 0.,
            });
        };
        e.features(scale, &mut visit);
    }

    /// Read closed swept bounds, including both sides of negative seams. Unknown
    /// takes precedence over every hit. Supply contact velocity from the same step.
    pub fn query<'a>(
        &self,
        revision: &RegionalRevision,
        block_meters: f64,
        tile_blocks: u32,
        chunk: impl Fn(&str) -> Option<&'a [Instance<'a>]>,
        velocity: impl Fn(&Hit) -> V,
    ) -> SpatialResult {
        let result = |status, hits| SpatialResult {
            revision: revision.clone(),
            status,
            hits,
        };
        let Some(cast) = self.prepare() else {
            return result("invalid", vec![]);
        };
        let side = block_meters * f64::from(tile_blocks);
        let Some((lo, hi)) = cast.tiles(side) else {
            return result("unknown", vec![]);
        };
        let mut seen = HashSet::new();
        let mut hits = vec![];
        for z in lo.z as i32..=hi.z as i32 {
            for x in lo.x as i32..=hi.x as i32 {
                let key = TileKey::new(0, x, z).chunk_key(&revision.world);
                let Some(items) = chunk(&key) else {
                    return result("unknown", vec![]);
                };
                for entity in items {
                    if self.exclude.as_deref() != Some(entity.id.as_str())
                        && seen.insert(entity.id.as_str())
                    {
                        self.inspect(entity, &cast, block_meters / 16., &mut hits);
                    }
                }
            }
        }
        hits.sort_by(|a, b| {
            a.distance
                .total_cmp(&b.distance)
                .then_with(|| a.id.encode_utf16().cmp(b.id.encode_utf16()))
        });
        let status = if hits.len() > self.limit {
            "truncated"
        } else if hits.is_empty() {
            "miss"
        } else {
            "hit"
        };
        hits.truncate(self.limit);
        for h in &mut hits {
            h.velocity = velocity(h)
        }
        result(status, hits)
    }
}

/// Same placement neighbourhood as the compiler. Missing geometry or placement
/// ranges make this leaf unavailable. Pass empty slices for known empty lists.
pub fn spatial_leaf<'a>(
    revision: &RegionalRevision,
    tile: TileKey,
    header: &super::RegionalHeader,
    terrain: &'a SpatialBody,
    placements: impl Fn(&str) -> Option<&'a [super::RegionalPlacement]>,
    body_of: impl Fn(usize) -> Option<&'a SpatialBody>,
) -> Option<Vec<Instance<'a>>> {
    let meters = header.block_meters;
    let span = meters * f64::from(header.tile_blocks);
    let b = &header.bounds;
    if tile.level != 0
        || tile.x < b.min_tx
        || tile.x >= b.max_tx
        || tile.z < b.min_tz
        || tile.z >= b.max_tz
    {
        return None;
    }
    let origin = V::new(f64::from(tile.x) * span, 0., f64::from(tile.z) * span);
    let mut out = vec![Instance::new(
        tile.chunk_key(&revision.world),
        terrain,
        Frame::yaw(origin, 0.),
    )];
    let mut templates = BTreeMap::new();
    let mut add = |id: String,
                   index: usize,
                   anchor: Frame,
                   placement: Option<&super::RegionalPlacement>|
     -> Option<()> {
        let [x, z] = header.archetypes.get(index)?.pivot;
        let root = Frame {
            pos: anchor.point(V::new(-x, 0., -z) * meters).into(),
            ..anchor
        };
        let mut item = Instance::new(id, body_of(index)?, root);
        if header.archetypes[index]
            .interior
            .as_ref()
            .is_some_and(|i| !i.rooms.is_empty())
        {
            item.placement = placement.cloned();
        }
        let specs = &header.archetypes[index].leaves;
        if !specs.is_empty() {
            let template = templates.entry(index).or_insert_with(|| {
                StructureLeaves::bind(specs, item.body).map(std::sync::Arc::new)
            });
            item.leaves = Some((index, template.clone()?));
        }
        out.push(item);
        Some(())
    };
    for neighbour in spatial_owners(tile, header) {
        for p in placements(&neighbour.chunk_key(&revision.world))? {
            let anchor = Frame::yaw(
                V::new(p.x, f64::from(p.y) * 0.5, p.z) * meters,
                90. * f64::from(p.turn),
            );
            add(p.id.clone(), p.archetype, anchor, Some(p))?;
            if let Some(inside) = &header.archetypes[p.archetype].interior {
                for (i, prop) in inside.props.iter().enumerate() {
                    let frame = Frame::yaw(V::from(prop.position) * meters, prop.rotation);
                    add(
                        serde_json::json!([p.id, i]).to_string(),
                        prop.archetype,
                        anchor.compose(frame),
                        None,
                    )?;
                }
            }
        }
    }
    Some(out)
}

/// Half-open authored room and floor containing the point, in placement space.
pub fn spatial_room<'a>(
    p: &super::RegionalPlacement,
    header: &'a super::RegionalHeader,
    point: V,
) -> Option<(&'a str, &'a str)> {
    let room = room_record(p, header, point)?;
    Some((&room.id, room.id.rsplit_once('/')?.0))
}
fn room_record<'a>(
    p: &super::RegionalPlacement,
    header: &'a super::RegionalHeader,
    point: V,
) -> Option<&'a super::StructureRoomRecord> {
    let inside = header.archetypes.get(p.archetype)?.interior.as_ref()?;
    let local = point / header.block_meters - V::new(p.x, f64::from(p.y) * 0.5, p.z);
    let at =
        (Frame::yaw(V::ZERO, -90. * f64::from(p.turn)).point(local) - V::from(inside.origin)) * 16.;
    inside.rooms.iter().find(|r| {
        (0..3).all(|i| at[i] >= f64::from(r.clear[i]) && at[i] < f64::from(r.clear[i + 3]))
    })
}

impl Cast {
    fn tiles(&self, side: f64) -> Option<(V, V)> {
        let lo = (self.min / side).ceil() - V::ONE;
        let hi = (self.max / side).floor();
        let size = hi - lo + V::ONE;
        if !side.is_finite()
            || side <= 0.
            || size.x * size.z > 4096.
            || [lo.x, lo.z, hi.x, hi.z]
                .iter()
                .any(|&v| !(f64::from(i32::MIN)..=f64::from(i32::MAX)).contains(&v))
        {
            return None;
        }
        Some((lo, hi))
    }
}

/// Placement owners whose rotated extent could intersect this leaf.
pub fn spatial_owners(
    tile: TileKey,
    header: &super::RegionalHeader,
) -> impl Iterator<Item = TileKey> {
    let mut reach = 1;
    for a in &header.archetypes {
        let (Some(parts), Some(room)) = (&a.fragments, &a.interior) else {
            continue;
        };
        for f in parts.exterior.iter().chain(&parts.interior) {
            for axis in [0, 2] {
                let distance = (room.origin[axis] + f64::from(f.min[axis]))
                    .abs()
                    .max((room.origin[axis] + f64::from(f.max[axis])).abs());
                reach = reach.max((distance / f64::from(header.tile_blocks)).ceil() as i32);
            }
        }
    }
    neighbourhood(tile, header.bounds, reach)
}
/// Collision queries retain a one-leaf margin independent of owner distance.
pub fn spatial_neighbours(
    tile: TileKey,
    header: &super::RegionalHeader,
) -> impl Iterator<Item = TileKey> {
    neighbourhood(tile, header.bounds, 1)
}
fn neighbourhood(tile: TileKey, b: super::RegionalBounds, r: i32) -> impl Iterator<Item = TileKey> {
    let end = r.saturating_add(1);
    (tile.z.saturating_sub(r).max(b.min_tz)..tile.z.saturating_add(end).min(b.max_tz)).flat_map(
        move |z| {
            (tile.x.saturating_sub(r).max(b.min_tx)..tile.x.saturating_add(end).min(b.max_tx))
                .map(move |x| TileKey::new(0, x, z))
        },
    )
}
