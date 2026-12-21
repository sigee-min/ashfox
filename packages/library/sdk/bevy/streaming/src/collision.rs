//! Independently selectable neutral collision and interaction metadata binding (no physics).
//!
//! Decodes canonical Ashfox sidecars (`.height.bin`, `.nav.bin`, `.sub.bin` `ASUB` v1) and
//! `AshfoxChunkMeta` interaction/box-collider records into typed cell-local ECS components.

use ashfox_bevy_foundation::{
    AshfoxChunkMeta, AshfoxOriginConfig, AshfoxWorldPhase, CellLocalOffset, ChunkCoord, GridCell,
    WorldHeightBinFormat, normalize_cell_local,
};
use bevy::app::{App, Plugin};
use bevy::ecs::component::Component;
use bevy::ecs::entity::Entity;
use bevy::ecs::resource::Resource;
use bevy::ecs::system::Commands;
use bevy::ecs::world::World;
use bevy::math::DVec3;
use bevy::state::app::{AppExtStates, StatesPlugin};
use bevy::state::state::OnExit;
use bevy::transform::components::Transform;
use serde_json::Value;
use std::collections::HashMap;
use thiserror::Error;

const ASUB_MAGIC: &[u8; 4] = b"ASUB";
const ASUB_HEADER_BYTES: usize = 12;
const ASUB_VERSION: u16 = 1;
const ASUB_RECORD_BYTES: usize = 12;
const ASUB_FLAG_WALKABLE: u8 = 1;
const ASUB_FLAG_PORTAL: u8 = 2;
const ASUB_FLAG_ROAD: u8 = 4;
const MIN_HEADROOM_M: f64 = 1.5;

/// Fail-closed error decoding collision sidecars or metadata.
#[derive(Debug, Error, Clone, PartialEq)]
pub enum CollisionError {
    /// Sidecar byte length, magic, or version did not match the canonical contract.
    #[error("invalid {kind} sidecar: {reason}")]
    InvalidSidecar {
        /// Sidecar category (`height`, `nav`, `sub`, or `boxColliders`).
        kind: &'static str,
        /// Diagnostic reason.
        reason: String,
    },
}

fn bad(kind: &'static str, reason: impl Into<String>) -> CollisionError {
    CollisionError::InvalidSidecar {
        kind,
        reason: reason.into(),
    }
}

/// Box collider category matching `AshfoxWorldBoxCollider.kind`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum BoxColliderKind {
    /// Building or wall structure.
    Structure,
    /// Overhanging ledge or roof.
    Overhang,
    /// Rock boulder.
    Boulder,
    /// Bridge deck or span.
    Bridge,
    /// Tree trunk.
    Trunk,
}

/// Typed axis-aligned box collider bound to a chunk's metadata.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ChunkBoxCollider {
    /// World-meter minimum corner `[x, y, z]`.
    pub min: [f64; 3],
    /// World-meter maximum corner `[x, y, z]`.
    pub max: [f64; 3],
    /// Collider semantic category.
    pub kind: BoxColliderKind,
}

impl ChunkBoxCollider {
    /// Returns `true` when `point` lies inside or on the collider bounds.
    pub fn contains(&self, point: DVec3) -> bool {
        point.x >= self.min[0]
            && point.x <= self.max[0]
            && point.y >= self.min[1]
            && point.y <= self.max[1]
            && point.z >= self.min[2]
            && point.z <= self.max[2]
    }
}

/// One decoded subterranean vertical span record from `ASUB` v1 `.sub.bin`.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct SubSpanRecord {
    /// Row-major cell index (`z * sub_res + x`).
    pub cell_idx: u16,
    /// Walkable surface flag.
    pub walkable: bool,
    /// Cave portal flag.
    pub portal: bool,
    /// Road surface flag.
    pub road: bool,
    /// Normalized sky exposure in `[0.0, 1.0]`.
    pub sky_access: f32,
    /// Floor elevation in meters.
    pub floor_y: f32,
    /// Ceiling elevation in meters.
    pub ceiling_y: f32,
}

/// Result of sampling surface or subterranean vertical space at `(x, z, ref_y)`.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct VerticalSpan {
    /// Floor elevation in meters.
    pub floor_y: f64,
    /// Ceiling elevation in meters (`f64::INFINITY` on open surface).
    pub ceiling_y: f64,
    /// `true` if the sample landed inside a subterranean `ASUB` span.
    pub subterranean: bool,
    /// Sky exposure in `[0.0, 1.0]`.
    pub sky_access: f64,
}

/// Stable deduplication key for a chunk's neutral collision entity (never a raw `Entity`).
#[derive(Component, Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[require(GridCell, CellLocalOffset, Transform)]
pub struct ChunkCollisionKey {
    /// Owning chunk coordinate.
    pub coord: ChunkCoord,
    /// Monotonic bind revision incremented on every replacement/reload.
    pub revision: u64,
}

/// Typed cell-local decoded `.height.bin` (`column_top_u16`) surface heightfield.
#[derive(Component, Clone, Debug)]
#[require(GridCell, CellLocalOffset, Transform)]
pub struct ChunkHeightField {
    /// Owning chunk coordinate.
    pub coord: ChunkCoord,
    /// World-meter chunk minimum `(x, z)`.
    pub origin_xz: [f64; 2],
    /// Chunk span in meters.
    pub chunk_size_m: f64,
    /// Grid samples per axis.
    pub samples_per_axis: u32,
    /// Spacing between adjacent samples in meters.
    pub spacing: f64,
    /// Row-major (`z` outer) decoded column-top heights in meters.
    pub heights: Vec<f32>,
}

impl ChunkHeightField {
    /// Decodes a canonical little-endian `column_top_u16` `.height.bin` buffer.
    pub fn decode(
        coord: ChunkCoord,
        origin_xz: [f64; 2],
        chunk_size_m: f64,
        bytes: &[u8],
        fmt: &WorldHeightBinFormat,
    ) -> Result<Self, CollisionError> {
        if fmt.layout != "column_top_u16"
            || fmt.samples_per_axis == 0
            || !fmt.spacing.is_finite()
            || fmt.spacing <= 0.0
            || !fmt.decode_min.is_finite()
            || !fmt.decode_max.is_finite()
            || fmt.decode_max <= fmt.decode_min
        {
            return Err(bad("height", "invalid heightBin format contract"));
        }
        let count = (fmt.samples_per_axis as usize)
            .checked_mul(fmt.samples_per_axis as usize)
            .ok_or_else(|| bad("height", "samples_per_axis overflow"))?;
        let expected = count
            .checked_mul(2)
            .ok_or_else(|| bad("height", "byte length overflow"))?;
        if bytes.len() != expected {
            return Err(bad(
                "height",
                format!("expected {expected} bytes, got {}", bytes.len()),
            ));
        }
        let span = fmt.decode_max - fmt.decode_min;
        let mut heights = Vec::with_capacity(count);
        for pair in bytes.as_chunks::<2>().0 {
            let v = u16::from_le_bytes(*pair);
            heights.push((fmt.decode_min + (f64::from(v) / 65535.0) * span) as f32);
        }
        Ok(Self {
            coord,
            origin_xz,
            chunk_size_m,
            samples_per_axis: fmt.samples_per_axis,
            spacing: fmt.spacing,
            heights,
        })
    }

    /// Bilinearly samples column-top surface height matching `worldSubQuery.ts`.
    pub fn sample_surface(&self, wx: f64, wz: f64) -> f64 {
        let max_i = self.samples_per_axis.saturating_sub(1) as f64;
        let fx = (wx - self.origin_xz[0]) / self.spacing - 0.5;
        let fz = (wz - self.origin_xz[1]) / self.spacing - 0.5;
        let x0 = fx.floor().clamp(0.0, max_i) as usize;
        let z0 = fz.floor().clamp(0.0, max_i) as usize;
        let x1 = (x0 + 1).min(self.samples_per_axis as usize - 1);
        let z1 = (z0 + 1).min(self.samples_per_axis as usize - 1);
        let tx = (fx - x0 as f64).clamp(0.0, 1.0);
        let tz = (fz - z0 as f64).clamp(0.0, 1.0);
        let s = self.samples_per_axis as usize;
        let h00 = f64::from(self.heights[z0 * s + x0]);
        let h10 = f64::from(self.heights[z0 * s + x1]);
        let h01 = f64::from(self.heights[z1 * s + x0]);
        let h11 = f64::from(self.heights[z1 * s + x1]);
        (h00 * (1.0 - tx) + h10 * tx) * (1.0 - tz) + (h01 * (1.0 - tx) + h11 * tx) * tz
    }
}

/// Typed cell-local walkability bitmask decoded from `.nav.bin`.
#[derive(Component, Clone, Debug)]
#[require(GridCell, CellLocalOffset, Transform)]
pub struct ChunkNavGrid {
    /// Owning chunk coordinate.
    pub coord: ChunkCoord,
    /// World-meter chunk minimum `(x, z)`.
    pub origin_xz: [f64; 2],
    /// Chunk span in meters.
    pub chunk_size_m: f64,
    /// Grid resolution per axis.
    pub nav_res: u32,
    /// Packed walkability bits (row-major, LSB-first).
    pub bits: Vec<u8>,
}

impl ChunkNavGrid {
    /// Validates and constructs a walkability grid from `.nav.bin` bytes.
    pub fn decode(
        coord: ChunkCoord,
        origin_xz: [f64; 2],
        chunk_size_m: f64,
        nav_res: u32,
        bytes: &[u8],
    ) -> Result<Self, CollisionError> {
        if nav_res == 0 {
            return Err(bad("nav", "nav_res must be > 0"));
        }
        let cells = (nav_res as usize)
            .checked_mul(nav_res as usize)
            .ok_or_else(|| bad("nav", "nav_res overflow"))?;
        let expected = cells.div_ceil(8);
        if bytes.len() != expected {
            return Err(bad(
                "nav",
                format!("expected {expected} bytes, got {}", bytes.len()),
            ));
        }
        Ok(Self {
            coord,
            origin_xz,
            chunk_size_m,
            nav_res,
            bits: bytes.to_vec(),
        })
    }

    /// Queries walkability at world `(wx, wz)` matching `worldSubQuery.ts`.
    pub fn is_walkable(&self, wx: f64, wz: f64) -> bool {
        let bit = cell_index(wx, wz, self.origin_xz, self.chunk_size_m, self.nav_res);
        ((self.bits[bit >> 3] >> (bit & 7)) & 1) == 1
    }
}

/// Typed cell-local subterranean vertical spans decoded from `ASUB` v1 `.sub.bin`.
#[derive(Component, Clone, Debug)]
#[require(GridCell, CellLocalOffset, Transform)]
pub struct ChunkSubSpans {
    /// Owning chunk coordinate.
    pub coord: ChunkCoord,
    /// World-meter chunk minimum `(x, z)`.
    pub origin_xz: [f64; 2],
    /// Chunk span in meters.
    pub chunk_size_m: f64,
    /// Grid resolution per axis.
    pub sub_res: u16,
    /// Sparse map from row-major cell index to subterranean span records.
    pub by_cell: HashMap<u16, Vec<SubSpanRecord>>,
}

impl ChunkSubSpans {
    /// Decodes a canonical `ASUB` v1 `.sub.bin` buffer.
    pub fn decode(
        coord: ChunkCoord,
        origin_xz: [f64; 2],
        chunk_size_m: f64,
        bytes: &[u8],
    ) -> Result<Self, CollisionError> {
        if bytes.len() < ASUB_HEADER_BYTES || &bytes[0..4] != ASUB_MAGIC {
            return Err(bad("sub", "missing ASUB magic or truncated header"));
        }
        let version = u16::from_le_bytes([bytes[4], bytes[5]]);
        let sub_res = u16::from_le_bytes([bytes[6], bytes[7]]);
        let count = u32::from_le_bytes([bytes[8], bytes[9], bytes[10], bytes[11]]) as usize;
        if version != ASUB_VERSION || sub_res == 0 {
            return Err(bad("sub", "unsupported ASUB version or zero sub_res"));
        }
        let required = count
            .checked_mul(ASUB_RECORD_BYTES)
            .and_then(|n| n.checked_add(ASUB_HEADER_BYTES))
            .ok_or_else(|| bad("sub", "record byte length overflow"))?;
        if bytes.len() < required {
            return Err(bad(
                "sub",
                format!("expected at least {required} bytes, got {}", bytes.len()),
            ));
        }
        let mut by_cell: HashMap<u16, Vec<SubSpanRecord>> = HashMap::new();
        for i in 0..count {
            let o = ASUB_HEADER_BYTES + i * ASUB_RECORD_BYTES;
            let cell_idx = u16::from_le_bytes([bytes[o], bytes[o + 1]]);
            let flags = bytes[o + 2];
            let sky = bytes[o + 3];
            let floor_y =
                f32::from_le_bytes([bytes[o + 4], bytes[o + 5], bytes[o + 6], bytes[o + 7]]);
            let ceiling_y =
                f32::from_le_bytes([bytes[o + 8], bytes[o + 9], bytes[o + 10], bytes[o + 11]]);
            if !floor_y.is_finite() || !ceiling_y.is_finite() {
                return Err(bad("sub", "non-finite floor_y or ceiling_y"));
            }
            by_cell.entry(cell_idx).or_default().push(SubSpanRecord {
                cell_idx,
                walkable: (flags & ASUB_FLAG_WALKABLE) != 0,
                portal: (flags & ASUB_FLAG_PORTAL) != 0,
                road: (flags & ASUB_FLAG_ROAD) != 0,
                sky_access: f32::from(sky) / 255.0,
                floor_y,
                ceiling_y,
            });
        }
        Ok(Self {
            coord,
            origin_xz,
            chunk_size_m,
            sub_res,
            by_cell,
        })
    }

    fn pick_local(
        &self,
        wx: f64,
        wz: f64,
        ref_y: f64,
        surface_y: Option<f64>,
        require_walkable: bool,
    ) -> Option<SubSpanRecord> {
        let idx = cell_index(
            wx,
            wz,
            self.origin_xz,
            self.chunk_size_m,
            u32::from(self.sub_res),
        ) as u16;
        let records = self.by_cell.get(&idx)?;
        let mut best: Option<SubSpanRecord> = None;
        let mut best_score = f64::INFINITY;
        for &r in records {
            let floor = f64::from(r.floor_y);
            let ceil = f64::from(r.ceiling_y);
            if ceil - floor < MIN_HEADROOM_M {
                continue;
            }
            if require_walkable && !r.walkable {
                continue;
            }
            let inside = ref_y >= floor - 0.8 && ref_y <= ceil + 0.35;
            let score = if inside { 0.0 } else { 1000.0 } + (floor - ref_y).abs();
            if score < best_score {
                best_score = score;
                best = Some(r);
            }
        }
        let chosen = best?;
        let inside_sub =
            ref_y >= f64::from(chosen.floor_y) - 0.8 && ref_y <= f64::from(chosen.ceiling_y) - 0.3;
        let closer_sub = surface_y
            .is_none_or(|sy| (f64::from(chosen.floor_y) - ref_y).abs() <= (sy - ref_y).abs());
        (inside_sub || closer_sub).then_some(chosen)
    }
}

/// Typed cell-local interaction and box-collider metadata extracted from [`AshfoxChunkMeta`].
#[derive(Component, Clone, Debug)]
#[require(GridCell, CellLocalOffset, Transform)]
pub struct ChunkInteractionMeta {
    /// Owning chunk coordinate.
    pub coord: ChunkCoord,
    /// Settlement identifiers intersecting this chunk.
    pub settlements: Vec<String>,
    /// Zone identifiers intersecting this chunk.
    pub zone_ids: Vec<String>,
    /// Number of points of interest inside this chunk.
    pub poi_count: u32,
    /// Number of bridges inside this chunk.
    pub bridge_count: u32,
    /// Number of cave entrances inside this chunk.
    pub cave_count: u32,
    /// Number of landmarks inside this chunk.
    pub landmark_count: u32,
    /// Validated axis-aligned box colliders.
    pub box_colliders: Vec<ChunkBoxCollider>,
}

impl ChunkInteractionMeta {
    /// Strictly parses interaction metadata and `boxColliders` from [`AshfoxChunkMeta`].
    pub fn from_chunk_meta(meta: &AshfoxChunkMeta) -> Result<Self, CollisionError> {
        let mut box_colliders = Vec::new();
        if let Some(ref raw_list) = meta.box_colliders {
            box_colliders.reserve(raw_list.len());
            for (i, raw) in raw_list.iter().enumerate() {
                box_colliders.push(parse_box_collider(raw, i)?);
            }
        }
        Ok(Self {
            coord: meta.coord(),
            settlements: meta.settlements.clone(),
            zone_ids: meta.zone_ids.clone(),
            poi_count: meta.poi_count,
            bridge_count: meta.bridge_count,
            cave_count: meta.cave_count,
            landmark_count: meta.landmark_count,
            box_colliders,
        })
    }
}

fn parse_vec3(v: Option<&Value>, label: &str) -> Result<[f64; 3], CollisionError> {
    let arr = v
        .and_then(Value::as_array)
        .filter(|a| a.len() == 3)
        .ok_or_else(|| bad("boxColliders", format!("{label} must be a 3-element array")))?;
    let mut out = [0.0_f64; 3];
    for (axis, item) in arr.iter().enumerate() {
        let n = item
            .as_f64()
            .filter(|x| x.is_finite())
            .ok_or_else(|| bad("boxColliders", format!("{label}[{axis}] must be finite")))?;
        out[axis] = n;
    }
    Ok(out)
}

fn parse_box_collider(raw: &Value, index: usize) -> Result<ChunkBoxCollider, CollisionError> {
    let obj = raw
        .as_object()
        .ok_or_else(|| bad("boxColliders", format!("entry[{index}] must be an object")))?;
    let min = parse_vec3(obj.get("min"), &format!("entry[{index}].min"))?;
    let max = parse_vec3(obj.get("max"), &format!("entry[{index}].max"))?;
    for axis in 0..3 {
        if max[axis] < min[axis] {
            return Err(bad(
                "boxColliders",
                format!("entry[{index}] has inverted bounds on axis {axis}"),
            ));
        }
    }
    let kind = match obj.get("kind").and_then(Value::as_str) {
        Some("structure") => BoxColliderKind::Structure,
        Some("overhang") => BoxColliderKind::Overhang,
        Some("boulder") => BoxColliderKind::Boulder,
        Some("bridge") => BoxColliderKind::Bridge,
        Some("trunk") => BoxColliderKind::Trunk,
        other => {
            return Err(bad(
                "boxColliders",
                format!("entry[{index}] has invalid kind {other:?}"),
            ));
        }
    };
    Ok(ChunkBoxCollider { min, max, kind })
}

fn cell_index(wx: f64, wz: f64, origin_xz: [f64; 2], chunk_size_m: f64, res: u32) -> usize {
    let max_i = res.saturating_sub(1) as f64;
    let ix = (((wx - origin_xz[0]) / chunk_size_m) * f64::from(res))
        .floor()
        .clamp(0.0, max_i) as usize;
    let iz = (((wz - origin_xz[1]) / chunk_size_m) * f64::from(res))
        .floor()
        .clamp(0.0, max_i) as usize;
    iz * res as usize + ix
}

/// Runtime-only index enforcing at most one neutral collision entity per [`ChunkCoord`].
#[derive(Resource, Default)]
pub struct ChunkCollisionIndex {
    next_revision: u64,
    by_coord: HashMap<ChunkCoord, Entity>,
}

impl ChunkCollisionIndex {
    /// Looks up the active collision entity for `coord`, if bound.
    pub fn entity(&self, coord: ChunkCoord) -> Option<Entity> {
        self.by_coord.get(&coord).copied()
    }

    /// Returns the number of chunks with bound collision metadata.
    pub fn len(&self) -> usize {
        self.by_coord.len()
    }

    /// Returns `true` when no collision metadata is bound.
    pub fn is_empty(&self) -> bool {
        self.by_coord.is_empty()
    }
}

/// Optional sidecar payload bundle for binding one chunk's neutral collision metadata.
pub struct ChunkCollisionInput<'a> {
    /// Chunk coordinate.
    pub coord: ChunkCoord,
    /// World-meter chunk minimum `(x, z)`.
    pub origin_xz: [f64; 2],
    /// Chunk span in meters.
    pub chunk_size_m: f64,
    /// Validated chunk metadata sidecar.
    pub meta: &'a AshfoxChunkMeta,
    /// Optional `.height.bin` bytes and decode format.
    pub height: Option<(&'a [u8], &'a WorldHeightBinFormat)>,
    /// Optional `.nav.bin` bytes.
    pub nav_bytes: Option<&'a [u8]>,
    /// Optional `.sub.bin` (`ASUB` v1) bytes.
    pub sub_bytes: Option<&'a [u8]>,
}

/// Binds or replaces typed cell-local collision metadata for one chunk without duplicates.
pub fn bind_chunk_collision(
    world: &mut World,
    input: ChunkCollisionInput<'_>,
) -> Result<Entity, CollisionError> {
    let interaction = ChunkInteractionMeta::from_chunk_meta(input.meta)?;
    let height = match input.height {
        Some((bytes, fmt)) => Some(ChunkHeightField::decode(
            input.coord,
            input.origin_xz,
            input.chunk_size_m,
            bytes,
            fmt,
        )?),
        None => None,
    };
    let nav = match input.nav_bytes {
        Some(bytes) => Some(ChunkNavGrid::decode(
            input.coord,
            input.origin_xz,
            input.chunk_size_m,
            input.meta.nav_res,
            bytes,
        )?),
        None => None,
    };
    let sub = match input.sub_bytes {
        Some(bytes) => Some(ChunkSubSpans::decode(
            input.coord,
            input.origin_xz,
            input.chunk_size_m,
            bytes,
        )?),
        None => None,
    };
    let cell_size = world
        .get_resource::<AshfoxOriginConfig>()
        .copied()
        .unwrap_or_default()
        .cell_size_m;
    let center = DVec3::new(
        input.origin_xz[0] + input.chunk_size_m * 0.5,
        (input.meta.height_min + input.meta.height_max) * 0.5,
        input.origin_xz[1] + input.chunk_size_m * 0.5,
    );
    let (cell, local) = normalize_cell_local(GridCell::default(), center, cell_size)
        .unwrap_or((GridCell::default(), DVec3::ZERO));

    let (existing, revision) = {
        let mut idx = world.resource_mut::<ChunkCollisionIndex>();
        idx.next_revision = idx.next_revision.wrapping_add(1);
        (idx.by_coord.get(&input.coord).copied(), idx.next_revision)
    };
    // Update existing entity in place so reloads/tier swaps never create duplicate colliders.
    let entity = if let Some(ent) = existing
        && world.get_entity(ent).is_ok()
    {
        let mut e = world.entity_mut(ent);
        e.remove::<(ChunkHeightField, ChunkNavGrid, ChunkSubSpans)>();
        e.insert((
            ChunkCollisionKey {
                coord: input.coord,
                revision,
            },
            cell,
            CellLocalOffset(local),
            interaction,
        ));
        ent
    } else {
        world
            .spawn((
                ChunkCollisionKey {
                    coord: input.coord,
                    revision,
                },
                cell,
                CellLocalOffset(local),
                interaction,
            ))
            .id()
    };
    let mut e = world.entity_mut(entity);
    if let Some(h) = height {
        e.insert(h);
    }
    if let Some(n) = nav {
        e.insert(n);
    }
    if let Some(s) = sub {
        e.insert(s);
    }
    world
        .resource_mut::<ChunkCollisionIndex>()
        .by_coord
        .insert(input.coord, entity);
    Ok(entity)
}

/// Removes bound collision metadata for `coord`, returning `true` if an entry existed.
pub fn unbind_chunk_collision(world: &mut World, coord: ChunkCoord) -> bool {
    let Some(ent) = world
        .resource_mut::<ChunkCollisionIndex>()
        .by_coord
        .remove(&coord)
    else {
        return false;
    };
    if world.get_entity(ent).is_ok() {
        world.despawn(ent);
    }
    true
}

/// Headless spatial height query matching `worldSubQuery.ts::queryChunkHeightAt`.
pub fn query_height_at(
    world: &World,
    coord: ChunkCoord,
    wx: f64,
    wz: f64,
    ref_y: Option<f64>,
) -> Option<f64> {
    let ent = world.get_resource::<ChunkCollisionIndex>()?.entity(coord)?;
    let surface = world
        .get::<ChunkHeightField>(ent)
        .map(|h| h.sample_surface(wx, wz));
    match ref_y {
        None => surface,
        Some(ry) => sample_vertical_span(world, coord, wx, wz, ry, true).map(|s| s.floor_y),
    }
}

/// Headless walkability query matching `worldSubQuery.ts::queryChunkWalkableAt`.
pub fn query_walkable_at(
    world: &World,
    coord: ChunkCoord,
    wx: f64,
    wz: f64,
    ref_y: Option<f64>,
) -> Option<bool> {
    let ent = world.get_resource::<ChunkCollisionIndex>()?.entity(coord)?;
    if let Some(ry) = ref_y {
        let surface = world
            .get::<ChunkHeightField>(ent)
            .map(|h| h.sample_surface(wx, wz));
        if let Some(sub) = world
            .get::<ChunkSubSpans>(ent)
            .and_then(|s| s.pick_local(wx, wz, ry, surface, false))
        {
            return Some(sub.walkable);
        }
    }
    world
        .get::<ChunkNavGrid>(ent)
        .map(|n| n.is_walkable(wx, wz))
}

/// Headless vertical span query matching `worldSubQuery.ts::sampleSubVerticalSpanAt`.
pub fn sample_vertical_span(
    world: &World,
    coord: ChunkCoord,
    wx: f64,
    wz: f64,
    ref_y: f64,
    require_walkable: bool,
) -> Option<VerticalSpan> {
    let ent = world.get_resource::<ChunkCollisionIndex>()?.entity(coord)?;
    let surface = world
        .get::<ChunkHeightField>(ent)
        .map(|h| h.sample_surface(wx, wz));
    if let Some(sub) = world
        .get::<ChunkSubSpans>(ent)
        .and_then(|s| s.pick_local(wx, wz, ref_y, surface, require_walkable))
    {
        return Some(VerticalSpan {
            floor_y: f64::from(sub.floor_y),
            ceiling_y: f64::from(sub.ceiling_y),
            subterranean: true,
            sky_access: f64::from(sub.sky_access),
        });
    }
    surface.map(|floor_y| VerticalSpan {
        floor_y,
        ceiling_y: f64::INFINITY,
        subterranean: false,
        sky_access: 1.0,
    })
}

/// Returns `[0, 1]` subterranean factor matching `computeSubterraneanCameraFactor`.
pub fn query_subterranean_factor(world: &World, coord: ChunkCoord, x: f64, y: f64, z: f64) -> f64 {
    let Some(ent) = world
        .get_resource::<ChunkCollisionIndex>()
        .and_then(|i| i.entity(coord))
    else {
        return 0.0;
    };
    let surface = world
        .get::<ChunkHeightField>(ent)
        .map(|h| h.sample_surface(x, z));
    let Some(sub) = world
        .get::<ChunkSubSpans>(ent)
        .and_then(|s| s.pick_local(x, z, y, surface, false))
    else {
        return 0.0;
    };
    if y > f64::from(sub.ceiling_y) + 0.5 {
        return 0.0;
    }
    (1.0 - f64::from(sub.sky_access)).clamp(0.0, 1.0)
}

/// Returns all box colliders on `coord` containing `point`.
pub fn query_box_colliders_at(
    world: &World,
    coord: ChunkCoord,
    point: DVec3,
) -> Vec<ChunkBoxCollider> {
    let Some(ent) = world
        .get_resource::<ChunkCollisionIndex>()
        .and_then(|i| i.entity(coord))
    else {
        return Vec::new();
    };
    let Some(meta) = world.get::<ChunkInteractionMeta>(ent) else {
        return Vec::new();
    };
    meta.box_colliders
        .iter()
        .copied()
        .filter(|b| b.contains(point))
        .collect()
}

fn cleanup_collision_on_exit(
    mut commands: Commands,
    mut index: bevy::ecs::system::ResMut<ChunkCollisionIndex>,
) {
    for (_, ent) in index.by_coord.drain() {
        commands.entity(ent).despawn();
    }
}

fn unbind_on_chunk_unloaded(
    ev: bevy::ecs::observer::On<crate::AshfoxChunkUnloaded>,
    mut index: bevy::ecs::system::ResMut<ChunkCollisionIndex>,
    mut commands: Commands,
) {
    if let Some(ent) = index.by_coord.remove(&ev.coord) {
        commands.entity(ent).despawn();
    }
}

/// Independently selectable plugin for neutral cell-local collision and interaction metadata.
///
/// Requires no physics crate, renderer, or window, and works with or without `AshfoxStreamingPlugin`.
#[derive(Default)]
pub struct AshfoxCollisionPlugin;

impl Plugin for AshfoxCollisionPlugin {
    fn build(&self, app: &mut App) {
        if !app.is_plugin_added::<StatesPlugin>() {
            app.add_plugins(StatesPlugin);
        }
        app.init_state::<AshfoxWorldPhase>()
            .init_resource::<AshfoxOriginConfig>()
            .init_resource::<ChunkCollisionIndex>()
            .add_systems(OnExit(AshfoxWorldPhase::Active), cleanup_collision_on_exit)
            .add_observer(unbind_on_chunk_unloaded);
    }
}
