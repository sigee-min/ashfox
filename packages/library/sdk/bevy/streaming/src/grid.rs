//! World grid, tiered enter/leave hysteresis, multi-anchor union, and deterministic scheduling.

use ashfox_bevy_foundation::{
    AshfoxWorldManifest, AssetKey, CellLocalOffset, ChunkCoord, GridCell, WorldChunkFileKind,
};
use bevy::asset::AssetPath;
use bevy::ecs::component::Component;
use bevy::ecs::resource::Resource;
use bevy::math::{DVec3, Vec3};
use bevy::transform::components::Transform;
use std::collections::BTreeMap;
use thiserror::Error;

/// Ordered residency tier for a streamed world chunk.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum ChunkTier {
    /// Not mounted in the world.
    #[default]
    Unloaded = 0,
    /// Far HLOD proxy or asynchronously derived horizon quad.
    Horizon = 1,
    /// Coarse exported LOD tier.
    Coarse = 2,
    /// Full-detail exported LOD tier.
    Full = 3,
}

impl ChunkTier {
    /// All non-unloaded tiers in ascending detail order.
    pub const ACTIVE: [Self; 3] = [Self::Horizon, Self::Coarse, Self::Full];

    /// Index into `[Horizon, Coarse, Full]` arrays, or `None` when [`Self::Unloaded`].
    pub const fn active_index(self) -> Option<usize> {
        match self {
            Self::Unloaded => None,
            Self::Horizon => Some(0),
            Self::Coarse => Some(1),
            Self::Full => Some(2),
        }
    }
}

/// Separate enter and leave radii (in meters) implementing a hysteresis deadband for one tier.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct TierRadii {
    /// Maximum distance from any anchor to promote into this tier.
    pub enter_m: f64,
    /// Minimum distance from all anchors required to demote out of this tier (`> enter_m`).
    pub leave_m: f64,
}

impl TierRadii {
    /// Validates and constructs a hysteresis ring.
    pub const fn new(enter_m: f64, leave_m: f64) -> Self {
        Self { enter_m, leave_m }
    }
}

/// Error returned on invalid streaming configuration or world grid metadata.
#[derive(Debug, Error, Clone, PartialEq)]
pub enum StreamingConfigError {
    /// A radius or dimension was non-finite or violated ordering invariants.
    #[error("invalid streaming configuration: {0}")]
    Invalid(String),
}

/// Global budgets, hysteresis rings, and starvation bounds for `AshfoxStreamingPlugin`.
#[derive(Resource, Clone, Debug, PartialEq)]
pub struct AshfoxStreamingConfig {
    /// Hysteresis rings indexed by `[Horizon, Coarse, Full]`.
    pub tier_radii: [TierRadii; 3],
    /// Maximum concurrent async asset/proxy jobs in flight.
    pub max_in_flight_jobs: usize,
    /// Maximum aggregate bytes reserved by in-flight loads.
    pub max_in_flight_bytes: u64,
    /// Maximum cached asset handles retained in the streaming cache.
    pub max_cached_handles: usize,
    /// Maximum chunk root mounts/swaps applied per frame.
    pub max_spawns_per_frame: usize,
    /// Maximum chunk root despawns applied per frame.
    pub max_despawns_per_frame: usize,
    /// Maximum child entity instantiation/teardown ops applied per frame.
    pub max_child_ops_per_frame: usize,
    /// Soft CPU budget in microseconds for apply work per frame.
    pub frame_cpu_budget_us: u64,
    /// Maximum frames a pending request may wait before starving-prevention promotion.
    pub max_starvation_frames: u32,
    /// Forward view-cone priority reduction in `[0, 0.9]`, matching `worldSchedule.ts`.
    pub forward_cone_bias: f64,
    /// Initial retry backoff in update ticks after a failed chunk load.
    pub retry_base_ticks: u32,
    /// Maximum retry backoff in update ticks.
    pub retry_max_ticks: u32,
}

impl Default for AshfoxStreamingConfig {
    fn default() -> Self {
        Self {
            tier_radii: [
                TierRadii::new(512.0, 640.0),
                TierRadii::new(256.0, 320.0),
                TierRadii::new(128.0, 160.0),
            ],
            max_in_flight_jobs: 4,
            max_in_flight_bytes: 32 * 1024 * 1024,
            max_cached_handles: 64,
            max_spawns_per_frame: 2,
            max_despawns_per_frame: 4,
            max_child_ops_per_frame: 8,
            frame_cpu_budget_us: 2_500,
            max_starvation_frames: 16,
            forward_cone_bias: 0.35,
            retry_base_ticks: 4,
            retry_max_ticks: 64,
        }
    }
}

impl AshfoxStreamingConfig {
    /// Validates radii ordering and positive budget bounds.
    pub fn validate(&self) -> Result<(), StreamingConfigError> {
        for (i, r) in self.tier_radii.iter().enumerate() {
            if !r.enter_m.is_finite() || !r.leave_m.is_finite() || r.enter_m < 0.0 {
                return Err(StreamingConfigError::Invalid(format!(
                    "tier_radii[{i}] must be finite and non-negative"
                )));
            }
            if r.leave_m <= r.enter_m {
                return Err(StreamingConfigError::Invalid(format!(
                    "tier_radii[{i}] leave_m ({}) must exceed enter_m ({})",
                    r.leave_m, r.enter_m
                )));
            }
        }
        let [h, c, f] = self.tier_radii;
        for (name, [fv, cv, hv]) in [
            ("enter", [f.enter_m, c.enter_m, h.enter_m]),
            ("leave", [f.leave_m, c.leave_m, h.leave_m]),
        ] {
            if !(fv <= cv && cv <= hv) {
                return Err(StreamingConfigError::Invalid(format!(
                    "tier {name} radii must satisfy Full <= Coarse <= Horizon"
                )));
            }
        }
        let caps = [
            self.max_in_flight_jobs as u64,
            self.max_in_flight_bytes,
            self.max_cached_handles as u64,
            self.max_spawns_per_frame as u64,
            self.max_despawns_per_frame as u64,
            self.max_child_ops_per_frame as u64,
            self.frame_cpu_budget_us,
        ];
        if caps.contains(&0) {
            return Err(StreamingConfigError::Invalid(
                "all streaming caps and CPU budget must be > 0".into(),
            ));
        }
        if !self.forward_cone_bias.is_finite()
            || self.forward_cone_bias < 0.0
            || self.forward_cone_bias > 0.9
        {
            return Err(StreamingConfigError::Invalid(
                "forward_cone_bias must be in [0.0, 0.9]".into(),
            ));
        }
        if self.retry_base_ticks == 0 || self.retry_max_ticks < self.retry_base_ticks {
            return Err(StreamingConfigError::Invalid(
                "retry backoff requires 1 <= retry_base_ticks <= retry_max_ticks".into(),
            ));
        }
        Ok(())
    }
}

/// Spatial streaming anchor (camera or player). Multiple anchors are unioned together.
///
/// Canonical world position is `(GridCell, CellLocalOffset)` matching `ashfox-bevy-foundation`;
/// `Transform` is required so spatial anchors always live on transformable entities.
#[derive(Component, Clone, Copy, Debug)]
#[require(GridCell, CellLocalOffset, Transform)]
pub struct AshfoxStreamingAnchor {
    /// Optional XZ/3D forward direction used for view-cone priority bias (`Vec3::ZERO` = omni).
    pub forward: Vec3,
    /// Relative priority weight (`> 0`); larger values bias scheduling toward this anchor.
    pub priority_weight: f32,
    /// Multiplier applied to tier enter/leave radii (`> 0`).
    pub radius_scale: f32,
}

impl Default for AshfoxStreamingAnchor {
    fn default() -> Self {
        Self {
            forward: Vec3::ZERO,
            priority_weight: 1.0,
            radius_scale: 1.0,
        }
    }
}

/// Immutable snapshot of one [`AshfoxStreamingAnchor`] for deterministic grid diffing.
#[derive(Clone, Copy, Debug)]
pub struct AnchorSnapshot {
    /// Canonical grid cell.
    pub cell: GridCell,
    /// Double-precision cell-local offset in meters.
    pub local: DVec3,
    /// Normalized XZ forward direction (zero if omnidirectional).
    pub forward_xz: [f64; 2],
    /// Positive radius multiplier.
    pub radius_scale: f64,
    /// Positive priority weight.
    pub priority_weight: f64,
}

impl AnchorSnapshot {
    /// Captures a sanitized snapshot from an anchor component and its canonical cell/offset.
    pub fn from_components(
        cell: GridCell,
        local: CellLocalOffset,
        anchor: &AshfoxStreamingAnchor,
    ) -> Self {
        let fx = f64::from(anchor.forward.x);
        let fz = f64::from(anchor.forward.z);
        let len = (fx * fx + fz * fz).sqrt();
        let forward_xz = if len.is_finite() && len > 1e-4 {
            [fx / len, fz / len]
        } else {
            [0.0, 0.0]
        };
        let pos_or_1 = |v: f32| {
            let v = f64::from(v);
            if v.is_finite() && v > 0.0 { v } else { 1.0 }
        };
        Self {
            cell,
            local: local.0,
            forward_xz,
            radius_scale: pos_or_1(anchor.radius_scale),
            priority_weight: pos_or_1(anchor.priority_weight),
        }
    }
}

/// Static descriptor of one world chunk inside [`WorldGrid`].
#[derive(Clone, Debug)]
pub struct WorldChunkDescriptor {
    /// Stable integer chunk coordinate.
    pub coord: ChunkCoord,
    /// Owning world identifier.
    pub world_id: AssetKey,
    /// World-meter AABB minimum.
    pub bounds_min: DVec3,
    /// World-meter AABB maximum.
    pub bounds_max: DVec3,
    /// Exported geometric errors for `[LOD0, LOD1, LOD2]`.
    pub lod_errors: [f64; 3],
    /// Exported switch distances for `[LOD0, LOD1, LOD2]`.
    pub lod_distances: [f64; 3],
    /// Manifest-relative paths per active tier `[Horizon, Coarse, Full]`.
    ///
    /// When `Horizon` is `None`, the runtime derives a bounded horizon proxy asynchronously.
    /// When `Coarse` and `Full` share the same path, the handle is reused and I/O is charged once.
    pub level_paths: [Option<AssetPath<'static>>; 3],
    /// Expected byte reservation per active tier `[Horizon, Coarse, Full]`.
    pub level_bytes: [u64; 3],
    /// Number of child entities instantiated to mount this chunk (split across frame budgets).
    pub expected_children: usize,
}

/// Canonical content snapshot for one active tier used to detect descriptor replacement.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct TierDescriptor {
    pub(crate) world_id: AssetKey,
    pub(crate) bounds_min_bits: [u64; 3],
    pub(crate) bounds_max_bits: [u64; 3],
    pub(crate) path: Option<AssetPath<'static>>,
    pub(crate) bytes: u64,
    pub(crate) expected_children: usize,
}

impl WorldChunkDescriptor {
    /// Returns the world-meter center of the chunk bounds.
    pub fn center(&self) -> DVec3 {
        (self.bounds_min + self.bounds_max) * 0.5
    }

    /// Returns the asset path for an active tier, if backed by an exported file.
    pub fn path_for(&self, tier: ChunkTier) -> Option<&AssetPath<'static>> {
        self.level_paths[tier.active_index()?].as_ref()
    }

    /// Returns the reserved byte estimate for an active tier.
    pub fn bytes_for(&self, tier: ChunkTier) -> u64 {
        tier.active_index().map_or(0, |idx| self.level_bytes[idx])
    }

    /// Returns the effective descriptor snapshot for an active tier.
    pub(crate) fn tier_descriptor(&self, tier: ChunkTier) -> Option<TierDescriptor> {
        let idx = tier.active_index()?;
        let norm_bits = |v: DVec3| {
            v.to_array().map(|x| {
                if x == 0.0 {
                    0.0f64.to_bits()
                } else {
                    x.to_bits()
                }
            })
        };
        Some(TierDescriptor {
            world_id: self.world_id.clone(),
            bounds_min_bits: norm_bits(self.bounds_min),
            bounds_max_bits: norm_bits(self.bounds_max),
            path: self.level_paths[idx].clone(),
            bytes: self.level_bytes[idx],
            expected_children: self.expected_children,
        })
    }
}

/// Deterministic chunk grid keyed by stable [`ChunkCoord`] (never persisted raw `Entity` IDs).
#[derive(Resource, Clone, Debug, Default)]
pub struct WorldGrid {
    /// Owning world identifier, if initialized from a manifest.
    pub world_id: Option<AssetKey>,
    /// Total world span in meters.
    pub world_size_m: f64,
    /// Edge length of one chunk in meters.
    pub chunk_size_m: f64,
    /// Number of chunks along each axis.
    pub chunks_per_axis: u32,
    /// Sorted chunk descriptors for deterministic diff iteration and tie breaking.
    chunks: BTreeMap<ChunkCoord, WorldChunkDescriptor>,
}

impl WorldGrid {
    /// Builds a [`WorldGrid`] from a validated [`AshfoxWorldManifest`].
    ///
    /// Assumes shared per-chunk GLB unless callers override individual `level_paths`, and sets
    /// `Horizon` to the manifest's `horizon_path` if present (otherwise derived asynchronously).
    pub fn from_world_manifest(
        manifest: &AshfoxWorldManifest,
        estimated_glb_bytes: u64,
        expected_children: usize,
    ) -> Result<Self, StreamingConfigError> {
        if [manifest.size, manifest.chunk_size]
            .iter()
            .any(|&v| !v.is_finite() || v <= 0.0)
        {
            return Err(StreamingConfigError::Invalid(
                "world manifest dimensions must be finite and positive".into(),
            ));
        }
        if estimated_glb_bytes == 0 {
            return Err(StreamingConfigError::Invalid(
                "estimated_glb_bytes must be > 0".into(),
            ));
        }
        let origin = -manifest.size * 0.5;
        let mut grid = Self {
            world_id: Some(manifest.id.clone()),
            world_size_m: manifest.size,
            chunk_size_m: manifest.chunk_size,
            chunks_per_axis: manifest.chunks_per_axis,
            chunks: BTreeMap::new(),
        };
        for &coord in &manifest.chunks {
            let min_x = origin + f64::from(coord.cx) * manifest.chunk_size;
            let min_z = origin + f64::from(coord.cz) * manifest.chunk_size;
            let glb = manifest
                .chunk_file_path(coord, WorldChunkFileKind::Glb)
                .map_err(|e| StreamingConfigError::Invalid(e.to_string()))?;
            let desc = WorldChunkDescriptor {
                coord,
                world_id: manifest.id.clone(),
                bounds_min: DVec3::new(min_x, manifest.height_min, min_z),
                bounds_max: DVec3::new(
                    min_x + manifest.chunk_size,
                    manifest.height_max,
                    min_z + manifest.chunk_size,
                ),
                lod_errors: [0.0, 0.5, 1.0],
                lod_distances: [
                    manifest.chunk_size,
                    manifest.chunk_size * 2.0,
                    manifest.chunk_size * 4.0,
                ],
                level_paths: [manifest.horizon_path.clone(), Some(glb.clone()), Some(glb)],
                level_bytes: [
                    if manifest.horizon_path.is_some() {
                        estimated_glb_bytes.div_ceil(4)
                    } else {
                        1024
                    },
                    estimated_glb_bytes,
                    estimated_glb_bytes,
                ],
                expected_children,
            };
            grid.register_chunk(desc);
        }
        Ok(grid)
    }

    /// Inserts or replaces a chunk descriptor keyed by its stable [`ChunkCoord`].
    pub fn register_chunk(&mut self, desc: WorldChunkDescriptor) {
        self.chunks.insert(desc.coord, desc);
    }

    /// Looks up a chunk descriptor by coordinate.
    pub fn get(&self, coord: ChunkCoord) -> Option<&WorldChunkDescriptor> {
        self.chunks.get(&coord)
    }

    /// Returns an iterator over all chunks in deterministic [`ChunkCoord`] order.
    pub fn iter(&self) -> impl Iterator<Item = (&ChunkCoord, &WorldChunkDescriptor)> {
        self.chunks.iter()
    }

    /// Returns total registered chunk count.
    pub fn len(&self) -> usize {
        self.chunks.len()
    }

    /// Returns `true` when no chunks are registered.
    pub fn is_empty(&self) -> bool {
        self.chunks.is_empty()
    }

    /// Evaluates unioned desired tier, minimum distance, and best priority score across anchors.
    pub fn evaluate_chunk(
        &self,
        desc: &WorldChunkDescriptor,
        current_desired: ChunkTier,
        anchors: &[AnchorSnapshot],
        config: &AshfoxStreamingConfig,
        cell_size_m: f64,
    ) -> (ChunkTier, f64, f64) {
        if anchors.is_empty() {
            return (ChunkTier::Unloaded, f64::INFINITY, f64::INFINITY);
        }
        let mut best_tier = ChunkTier::Unloaded;
        let mut min_dist = f64::INFINITY;
        let mut best_score = f64::INFINITY;
        let center = desc.center();
        for anchor in anchors {
            // Subtract cell-scaled origin in f64 before subtracting local offset to avoid cancellation.
            let ax = f64::from(anchor.cell.0.x) * cell_size_m;
            let az = f64::from(anchor.cell.0.z) * cell_size_m;
            let dx_box = (desc.bounds_min.x - ax - anchor.local.x)
                .max(0.0)
                .max(anchor.local.x - (desc.bounds_max.x - ax));
            let dz_box = (desc.bounds_min.z - az - anchor.local.z)
                .max(0.0)
                .max(anchor.local.z - (desc.bounds_max.z - az));
            let dist = dx_box.hypot(dz_box);
            if dist < min_dist {
                min_dist = dist;
            }
            let cx_rel = (center.x - ax) - anchor.local.x;
            let cz_rel = (center.z - az) - anchor.local.z;
            let c_len = cx_rel.hypot(cz_rel);
            let dot = if c_len > 1e-4 {
                (cx_rel * anchor.forward_xz[0] + cz_rel * anchor.forward_xz[1]) / c_len
            } else {
                0.0
            };
            let cone = if dot > 0.0 {
                1.0 - config.forward_cone_bias * dot
            } else {
                1.0
            };
            let score = (dist * cone) / anchor.priority_weight;
            if score < best_score {
                best_score = score;
            }
            let candidate = select_tier_with_hysteresis(
                current_desired,
                dist,
                anchor.radius_scale,
                &config.tier_radii,
            );
            if candidate > best_tier {
                best_tier = candidate;
            }
        }
        (best_tier, min_dist, best_score)
    }
}

fn select_tier_with_hysteresis(
    current: ChunkTier,
    dist_m: f64,
    radius_scale: f64,
    radii: &[TierRadii; 3],
) -> ChunkTier {
    // Check from finest (Full) to coarsest (Horizon); keep current tier inside leave deadband.
    for tier in [ChunkTier::Full, ChunkTier::Coarse, ChunkTier::Horizon] {
        let idx = tier.active_index().expect("active tier");
        let ring = radii[idx];
        let threshold = if current >= tier {
            ring.leave_m * radius_scale
        } else {
            ring.enter_m * radius_scale
        };
        if dist_m <= threshold {
            return tier;
        }
    }
    ChunkTier::Unloaded
}

/// Reason a valid request is temporarily deferred by current load.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum AdmissionWait {
    /// `in_flight_jobs >= max_in_flight_jobs`.
    JobCap,
    /// Aggregate reservation would exceed `max_in_flight_bytes` or overflow `u64`.
    ByteCap,
}

/// Reason a request is rejected at admission until grid or config changes.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum AdmissionRejection {
    /// Active tier declared a zero-byte reservation for byte-consuming work.
    ZeroEstimate,
    /// Single request reservation exceeded `max_in_flight_bytes`.
    ExceedsCap,
}

/// Checked admission result for one queued chunk load or derived proxy job.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AdmissionDecision {
    /// Request fits both caps; carries the checked aggregate reserved bytes.
    Admit {
        /// Aggregate in-flight reserved bytes after admitting this request.
        next_in_flight_bytes: u64,
    },
    /// Valid request is deferred due to temporary pressure.
    Wait(AdmissionWait),
    /// Request is invalid or impossible under the current config cap.
    Reject(AdmissionRejection),
}

/// Evaluates whether a byte-consuming job can be admitted without overflow or cap bypass.
pub fn check_admission(
    in_flight_jobs: usize,
    in_flight_bytes: u64,
    reserve_bytes: u64,
    config: &AshfoxStreamingConfig,
) -> AdmissionDecision {
    if reserve_bytes == 0 {
        return AdmissionDecision::Reject(AdmissionRejection::ZeroEstimate);
    }
    if reserve_bytes > config.max_in_flight_bytes {
        return AdmissionDecision::Reject(AdmissionRejection::ExceedsCap);
    }
    if in_flight_jobs >= config.max_in_flight_jobs {
        return AdmissionDecision::Wait(AdmissionWait::JobCap);
    }
    match in_flight_bytes.checked_add(reserve_bytes) {
        Some(next_in_flight_bytes) if next_in_flight_bytes <= config.max_in_flight_bytes => {
            AdmissionDecision::Admit {
                next_in_flight_bytes,
            }
        }
        Some(_) | None => AdmissionDecision::Wait(AdmissionWait::ByteCap),
    }
}

/// Priority-queue ordering key with bounded starvation and deterministic tie breaking.
#[derive(Clone, Copy, Debug)]
pub struct WorkPriority {
    /// Whether this request exceeded `max_starvation_frames`.
    pub starved: bool,
    /// Number of update frames this request has waited.
    pub waited_frames: u32,
    /// View-cone and weight adjusted priority score (lower runs first).
    pub score: f64,
    /// Minimum Euclidean distance across anchors (lower runs first).
    pub distance_m: f64,
    /// Stable chunk coordinate tie breaker.
    pub coord: ChunkCoord,
    /// Target tier tie breaker.
    pub tier: ChunkTier,
    /// Monotonic generation token tie breaker.
    pub generation: u64,
}

impl WorkPriority {
    /// Total deterministic comparison where `Ordering::Less` means dispatch earlier.
    pub fn cmp_order(&self, other: &Self) -> std::cmp::Ordering {
        use std::cmp::Ordering;
        // Starved requests always preempt non-starved requests; oldest wait wins.
        match (self.starved, other.starved) {
            (true, false) => return Ordering::Less,
            (false, true) => return Ordering::Greater,
            (true, true) => {
                let wait_cmp = other.waited_frames.cmp(&self.waited_frames);
                if wait_cmp != Ordering::Equal {
                    return wait_cmp;
                }
            }
            (false, false) => {}
        }
        self.score
            .total_cmp(&other.score)
            .then_with(|| self.distance_m.total_cmp(&other.distance_m))
            .then_with(|| self.coord.cmp(&other.coord))
            .then_with(|| self.tier.cmp(&other.tier))
            .then_with(|| self.generation.cmp(&other.generation))
    }
}
