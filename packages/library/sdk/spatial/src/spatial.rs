//! Pure f64 reader and reference queries for regional spatial sections.
//! No renderer, mesh readback or simulation clock is involved.
use super::{RegionalError, RegionalRevision, TileKey, index::records::fail};
use crate::game::{GameSolid, GameSpace};
use glam::{DMat3, DVec3 as V};
use serde::Deserialize;
use std::{
    collections::{BTreeMap, HashSet},
    sync::Arc,
};

use ashfox_voxel_core::contact::{
    Cast, Edge, Vertex, box_contact, convex_box, corners, hull, topology,
};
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
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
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
    /// Category declared by name on the spatial box.
    Authored(Arc<str>),
}
impl Layer {
    fn valid(&self) -> bool {
        let Self::Authored(name) = self else {
            return true;
        };
        !name.is_empty()
            && name
                .bytes()
                .enumerate()
                .all(|(i, c)| c == b'_' || c.is_ascii_alphabetic() || i > 0 && c.is_ascii_digit())
            && !matches!(
                name.as_ref(),
                "terrain" | "bridge" | "structure" | "door" | "model" | "water" | "trigger"
            )
    }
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

/// One connected medium represented in a finest terrain leaf.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SpatialMedium {
    /// Stable across leaves.
    pub id: String,
    /// Scene optics slot.
    pub body: u32,
    /// Absolute half-block ticks.
    pub surface: i32,
    /// Flow axis, or zero for a still pool.
    pub direction: [i8; 3],
    /// Authored host response.
    #[serde(deserialize_with = "Option::deserialize")]
    pub effect: Option<String>,
    /// Receiving owner or open boundary.
    #[serde(deserialize_with = "Option::deserialize")]
    pub outlet: Option<String>,
}

/// Validated declarations shared by all readers of a regional header.
#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(try_from = "Vec<Arc<str>>")]
pub struct SpatialLayers(Arc<HashSet<Arc<str>>>);

impl TryFrom<Vec<Arc<str>>> for SpatialLayers {
    type Error = &'static str;

    fn try_from(names: Vec<Arc<str>>) -> Result<Self, Self::Error> {
        if names.is_empty()
            || names.windows(2).any(|pair| pair[0] >= pair[1])
            || names
                .iter()
                .any(|name| !Layer::Authored(name.clone()).valid())
        {
            return Err("invalid authoredLayers");
        }
        Ok(Self(Arc::new(names.into_iter().collect())))
    }
}

/// A finest tile or one shared archetype.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SpatialBody {
    /// Required on terrain, absent on archetypes.
    pub media: Option<Vec<SpatialMedium>>,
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

impl SpatialBody {
    /// Heap storage of the leaf-local medium table.
    pub fn media_bytes(&self) -> usize {
        self.media.as_ref().map_or(0, |rows| {
            rows.capacity() * size_of::<SpatialMedium>()
                + rows
                    .iter()
                    .map(|m| {
                        m.id.capacity()
                            + m.effect.as_ref().map_or(0, String::capacity)
                            + m.outlet.as_ref().map_or(0, String::capacity)
                    })
                    .sum::<usize>()
        })
    }

    fn medium(&self, index: usize, scale: f64) -> Option<Arc<MediumInterval>> {
        let SpatialBox(Layer::Water, Surface::Index(slot), _, low, _, _, high, _, _) =
            self.boxes.get(index)?
        else {
            return None;
        };
        Some(Arc::new(MediumInterval {
            medium: self.media.as_ref()?.get(*slot as usize)?.clone(),
            low: low * scale,
            high: high * scale,
        }))
    }
}

/// Water contact bounds in world metres.
#[derive(Debug, Clone)]
pub struct MediumInterval {
    /// Stable identity and physical response.
    pub medium: SpatialMedium,
    /// Bottom.
    pub low: f64,
    /// Top, exclusive for immersion.
    pub high: f64,
}

/// Decode one verified spatial range or spatial.json archetype file.
pub fn read_spatial(bytes: &[u8]) -> Result<SpatialBody, RegionalError> {
    let b: SpatialBody = serde_json::from_slice(bytes)?;
    let valid = |lo: Point, hi: Point| V::from(lo).cmplt(hi.into()).all();
    let has = |k: &String| b.frames.contains_key(k);
    if b.media.is_none() && b.boxes.iter().any(|b| b.0 == Layer::Water) {
        return fail("missing terrain media");
    }
    if let Some(rows) = &b.media
        && (rows.iter().any(|m| {
            m.id.is_empty()
                || m.body >= 8
                || m.surface.unsigned_abs() > 32767
                || m.direction.iter().map(|x| i32::from(*x).abs()).sum::<i32>() > 1
                || m.effect.as_ref().is_some_and(String::is_empty)
                || m.outlet
                    .as_ref()
                    .is_some_and(|id| id.is_empty() || id == &m.id)
        }) || b.boxes.iter().any(|b| {
            if b.0 != Layer::Water {
                return false;
            }
            let Surface::Index(slot) = b.1 else {
                return true;
            };
            rows.get(slot as usize)
                .is_none_or(|row| b.6 > f64::from(row.surface) * 8.)
        }))
    {
        return fail("invalid terrain medium");
    }
    if !b
        .boxes
        .iter()
        .all(|SpatialBox(layer, surface, x, y, z, u, v, w, key)| {
            layer.valid()
                && !matches!(surface, Surface::Name(name) if name.is_empty())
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
    /// Its boxes alone stop a moving body: it has no cells, and no host moves it.
    pub solid: bool,
    placement: Option<super::RegionalPlacement>,
}
impl<'a> Instance<'a> {
    /// Bind shared rest geometry to a placement before sampling moving frames.
    pub fn new(id: String, body: &'a SpatialBody, root: Frame) -> Self {
        Self {
            id,
            body,
            root,
            poses: BTreeMap::new(),
            solid: false,
            placement: None,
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
#[derive(Clone, Copy, Deserialize)]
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
#[derive(Clone, Copy, Deserialize)]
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
    /// Resolved terrain medium with the local table index dereferenced.
    pub medium: Option<Arc<MediumInterval>>,
    /// Vertical bounds in world metres for clipping medium probes.
    pub interval: [f64; 2],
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

impl SpatialQuery {
    fn prepare(&self, layers: &SpatialLayers) -> Option<Cast> {
        let (direction, travel) = match self.path {
            Path::Overlap => (V::NEG_Y, 0.),
            Path::Ground { travel } => (V::NEG_Y, travel),
            Path::Cast { direction, travel } => (V::from(direction), travel),
        };
        if self.limit == 0
            || self
                .layers
                .iter()
                .flatten()
                .any(|l| matches!(l, Layer::Authored(name) if !layers.0.contains(name)))
        {
            return None;
        }
        let (shape, radius) = match self.probe {
            Probe::Point => (V::ZERO, 0.),
            Probe::Box { half } if V::from(half).min_element() > 0. => (V::from(half), 0.),
            Probe::Capsule { axis, radius } if radius > 0. => (V::from(axis), radius),
            _ => return None,
        };
        Cast::prepare(self.origin.into(), direction, travel, shape, radius)
    }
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
                l.clone(),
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
            let interval = points
                .iter()
                .fold([f64::INFINITY, f64::NEG_INFINITY], |[lo, hi], p| {
                    [lo.min(p.y + origin.y), hi.max(p.y + origin.y)]
                });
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
                medium: e.body.medium(index, scale),
                interval,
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
        layers: &SpatialLayers,
        chunk: impl Fn(&str) -> Option<&'a [Instance<'a>]>,
        velocity: impl Fn(&Hit) -> V,
    ) -> SpatialResult {
        let result = |status, hits| SpatialResult {
            revision: revision.clone(),
            status,
            hits,
        };
        let Some(cast) = self.prepare(layers) else {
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
    terrain.media.as_ref()?;
    let meters = header.block_meters;
    let span = meters * f64::from(header.tile_blocks);
    if !header.bounds.contains(tile) {
        return None;
    }
    let origin = V::new(f64::from(tile.x) * span, 0., f64::from(tile.z) * span);
    let mut out = vec![Instance::new(
        tile.chunk_key(&revision.world),
        terrain,
        Frame::yaw(origin, 0.),
    )];
    for neighbour in spatial_owners(tile, header) {
        for placement in placements(&neighbour.chunk_key(&revision.world))? {
            let index = placement.archetype;
            let archetype = header.archetypes.get(index)?;
            let anchor = Frame::yaw(
                V::new(placement.x, f64::from(placement.y) * 0.5, placement.z) * meters,
                90. * f64::from(placement.turn),
            );
            let [x, z] = archetype.pivot;
            let root = Frame {
                pos: anchor.point(V::new(-x, 0., -z) * meters).into(),
                ..anchor
            };
            let mut item = Instance::new(placement.id.clone(), body_of(index)?, root);
            item.solid = archetype.voxels.is_none() && archetype.behaviour.is_none();
            if archetype
                .interior
                .as_ref()
                .is_some_and(|i| !i.rooms.is_empty())
            {
                item.placement = Some(placement.clone());
            }
            out.push(item);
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

/// A support root in absolute metres, identified in one published revision.
#[derive(Clone, Copy)]
pub struct SupportSample<'a> {
    pub revision: &'a RegionalRevision,
    pub id: &'a str,
    pub frame: Frame,
}

/// Static is an explicit assertion. A missing moving endpoint is never inferred.
pub enum SupportMotion<'a> {
    Static(SupportSample<'a>),
    Sampled([Option<SupportSample<'a>>; 2]),
}

impl SpatialWorld {
    /// Transform the same support-local point at two host-selected instants.
    /// A stale endpoint, a missing endpoint and a non-rigid pose fail separately.
    pub fn support_points(
        &self,
        local: V,
        motion: SupportMotion<'_>,
    ) -> Result<[V; 2], RegionalError> {
        let [a, b] = match motion {
            SupportMotion::Static(sample) => [sample; 2],
            SupportMotion::Sampled([Some(a), Some(b)]) => [a, b],
            SupportMotion::Sampled(_) => {
                return Err(RegionalError::Unavailable("support sample".into()));
            }
        };
        if a.revision != self.revision() || b.revision != self.revision() {
            return Err(RegionalError::Stale("support sample".into()));
        }
        if a.id.is_empty() || a.id != b.id {
            return fail("inconsistent support identity");
        }
        let point = |frame: Frame| {
            let basis = DMat3::from_cols_array_2d(&frame.basis);
            let p = frame.point(local);
            if !p.is_finite()
                || !basis.is_finite()
                || basis.determinant() <= 0.
                || !(basis.transpose() * basis).abs_diff_eq(DMat3::IDENTITY, 1e-6)
            {
                return fail("invalid rigid support");
            }
            Ok(p)
        };
        Ok([point(a.frame)?, point(b.frame)?])
    }
}

impl super::RegionalBounds {
    /// Only authored finest leaves carry simulation data. Outer skirts are mesh only.
    pub fn contains(&self, tile: TileKey) -> bool {
        tile.level == 0
            && (self.min_tx..self.max_tx).contains(&tile.x)
            && (self.min_tz..self.max_tz).contains(&tile.z)
    }
}
