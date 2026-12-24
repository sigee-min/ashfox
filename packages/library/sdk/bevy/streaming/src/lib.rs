//! Renderer-free Bevy 0.20.1 tiered world streaming and neutral collision metadata.
//!
//! Excludes `bevy_render` and `bevy_pbr`. Reuses `ashfox-bevy-foundation`'s typed identities,
//! [`AshfoxSet`] frame ordering, [`GridCell`] floating origin, and [`AshfoxWorldPhase`] cleanup.
//!
//! - [`AshfoxStreamingPlugin`]: diffs [`WorldGrid`] from [`AshfoxStreamingAnchor`] changes,
//!   streams `Unloaded -> Horizon -> Coarse -> Full` with hysteresis, handle reuse, async horizon
//!   derivation, bounded queues/bytes/handles/CPU/children, generation tokens, and exactly-one
//!   [`AshfoxChunkLoaded`] / [`AshfoxChunkUnloaded`] transition events.
//! - [`AshfoxCollisionPlugin`]: independently selectable neutral cell-local height/nav/sub and
//!   interaction metadata binding with no physics dependency.

pub mod collision;
pub mod grid;
pub mod regional;
pub mod terrain;

#[cfg(feature = "render")]
pub use terrain::render::{
    HorizonLoadState, TerrainArrayHandles, TerrainArrayLoadState, TerrainArrayMipData,
    build_terrain_array_image, create_terrain_array_handles, load_terrain_array_slots_via_delivery,
};
pub use terrain::{TerrainArrayBudget, TerrainArrayManager, TerrainArrayStats};

pub use collision::{
    AshfoxCollisionPlugin, BoxColliderKind, ChunkBoxCollider, ChunkCollisionIndex,
    ChunkCollisionInput, ChunkCollisionKey, ChunkHeightField, ChunkInteractionMeta, ChunkNavGrid,
    ChunkSubSpans, CollisionError, SubSpanRecord, VerticalSpan, bind_chunk_collision,
    query_box_colliders_at, query_height_at, query_subterranean_factor, query_walkable_at,
    sample_vertical_span, unbind_chunk_collision,
};
use grid::TierDescriptor;
pub use grid::{
    AdmissionDecision, AdmissionRejection, AdmissionWait, AnchorSnapshot, AshfoxStreamingAnchor,
    AshfoxStreamingConfig, ChunkTier, StreamingConfigError, TierRadii, WorkPriority,
    WorldChunkDescriptor, WorldGrid, check_admission,
};

use ashfox_bevy_foundation::{
    AshfoxOriginConfig, AshfoxSet, AshfoxWorldPhase, CellLocalOffset, ChunkCoord,
    FloatingOriginRoot, GridCell, OriginAnchor, configure_ashfox_sets, normalize_cell_local,
};
use bevy::app::{App, Plugin, Update};
use bevy::asset::io::Reader;
use bevy::asset::{
    Asset, AssetApp, AssetLoader, AssetServer, Assets, Handle, LoadContext, LoadState,
};
use bevy::ecs::change_detection::DetectChanges;
use bevy::ecs::component::Component;
use bevy::ecs::entity::Entity;
use bevy::ecs::event::Event;
use bevy::ecs::hierarchy::ChildOf;
use bevy::ecs::lifecycle::RemovedComponents;
use bevy::ecs::query::{Added, Changed, Or, With};
use bevy::ecs::resource::Resource;
use bevy::ecs::schedule::IntoScheduleConfigs;
use bevy::ecs::system::{Commands, Query, Res, ResMut};
use bevy::math::DVec3;
use bevy::reflect::TypePath;
use bevy::state::app::{AppExtStates, StatesPlugin};
use bevy::state::condition::in_state;
use bevy::state::state::OnExit;
use bevy::state::state_scoped::DespawnOnExit;
use bevy::tasks::{AsyncComputeTaskPool, Task, block_on, poll_once};
use bevy::transform::components::Transform;
use std::collections::{BTreeMap, HashMap, VecDeque};
use std::time::Instant;
use thiserror::Error;

const GLB_MAGIC: u32 = 0x4654_6C67;
const GLB_VERSION: u32 = 2;
const GLB_CHUNK_JSON: u32 = 0x4E4F_534A;
const MAX_FRAME_SAMPLES: usize = 4096;

/// Raw chunk/HLOD payload loaded asynchronously off-thread without claiming bare extensions.
#[derive(Asset, TypePath, Clone, Debug)]
pub struct AshfoxRawChunkAsset {
    /// Real byte length read from the asset source.
    pub byte_length: u64,
    /// Number of distinct exported LOD groups detected in GLB JSON (`>= 1`).
    pub lod_group_count: u8,
    /// Raw bytes retained for optional downstream consumers (e.g., collision/GLB inspection).
    pub bytes: Vec<u8>,
}

/// Loader error for [`AshfoxRawChunkAssetLoader`].
#[derive(Debug, Error)]
pub enum RawChunkLoadError {
    /// Underlying async reader error.
    #[error("failed reading chunk bytes: {0}")]
    Io(#[from] std::io::Error),
}

/// Async loader registered without extensions so it never collides with `bevy_gltf`.
#[derive(Default, TypePath)]
pub struct AshfoxRawChunkAssetLoader;

impl AssetLoader for AshfoxRawChunkAssetLoader {
    type Asset = AshfoxRawChunkAsset;
    type Settings = ();
    type Error = RawChunkLoadError;

    async fn load(
        &self,
        reader: &mut dyn Reader,
        _settings: &Self::Settings,
        _load_context: &mut LoadContext<'_>,
    ) -> Result<Self::Asset, Self::Error> {
        let mut bytes = Vec::new();
        reader.read_to_end(&mut bytes).await?;
        let lod_group_count = inspect_glb_lod_groups(&bytes);
        Ok(AshfoxRawChunkAsset {
            byte_length: bytes.len() as u64,
            lod_group_count,
            bytes,
        })
    }

    fn extensions(&self) -> &[&str] {
        &[]
    }
}

pub(crate) fn center_cell_local(center: DVec3, cell_size_m: f64) -> (GridCell, CellLocalOffset) {
    let (cell, local) = normalize_cell_local(GridCell::default(), center, cell_size_m)
        .unwrap_or((GridCell::default(), DVec3::ZERO));
    (cell, CellLocalOffset(local))
}

pub(crate) fn init_world_phase(app: &mut App) {
    if !app.is_plugin_added::<StatesPlugin>() {
        app.add_plugins(StatesPlugin);
    }
    app.init_state::<AshfoxWorldPhase>()
        .init_resource::<AshfoxOriginConfig>();
}

fn inspect_glb_lod_groups(bytes: &[u8]) -> u8 {
    let u32_at = |o: usize| -> Option<u32> {
        Some(u32::from_le_bytes(bytes.get(o..o + 4)?.try_into().ok()?))
    };
    let (Some(magic), Some(version), Some(json_len), Some(chunk_type)) =
        (u32_at(0), u32_at(4), u32_at(12), u32_at(16))
    else {
        return 1;
    };
    let Some(end) = 20usize.checked_add(json_len as usize) else {
        return 1;
    };
    if magic != GLB_MAGIC || version != GLB_VERSION || chunk_type != GLB_CHUNK_JSON {
        return 1;
    }
    let Some(Ok(root)) = bytes
        .get(20..end)
        .map(serde_json::from_slice::<serde_json::Value>)
    else {
        return 1;
    };
    let mut distinct = std::collections::HashSet::new();
    for node in root
        .get("nodes")
        .and_then(serde_json::Value::as_array)
        .into_iter()
        .flatten()
    {
        if let Some(name) = node.get("name").and_then(serde_json::Value::as_str) {
            let lower = name.to_ascii_lowercase();
            for tag in ["lod0", "lod1", "lod2", "lod_0", "lod_1", "lod_2", "hlod"] {
                if lower.contains(tag) {
                    distinct.insert(tag.replace('_', ""));
                }
            }
        }
        if let Some(levels) = node
            .get("extras")
            .and_then(|e| e.get("ashfoxLod"))
            .and_then(|l| l.get("levels"))
            .and_then(serde_json::Value::as_array)
        {
            return levels.len().clamp(1, u8::MAX as usize) as u8;
        }
    }
    distinct.len().clamp(1, u8::MAX as usize) as u8
}

/// Bounded horizon representation derived asynchronously when no independent proxy file exists.
#[derive(Clone, Debug, PartialEq)]
pub struct HorizonProxy {
    /// Owning chunk coordinate.
    pub coord: ChunkCoord,
    /// Mean elevation in meters.
    pub mean_elevation_m: f32,
    /// Skirt drop in meters preventing horizon seam cracks.
    pub skirt_height_m: f32,
    /// Corner vertices `[x, y, z]` of the simplified horizon quad.
    pub quad_vertices: [[f32; 3]; 4],
    /// Memory footprint of the derived proxy representation.
    pub byte_size: u64,
}

fn derive_horizon_proxy(coord: ChunkCoord, min: DVec3, max: DVec3) -> HorizonProxy {
    let mean_y = ((min.y + max.y) * 0.5) as f32;
    let skirt = ((max.y - min.y) * 0.25).clamp(1.0, 16.0) as f32;
    let half_x = ((max.x - min.x) * 0.5) as f32;
    let half_z = ((max.z - min.z) * 0.5) as f32;
    HorizonProxy {
        coord,
        mean_elevation_m: mean_y,
        skirt_height_m: skirt,
        quad_vertices: [
            [-half_x, mean_y, -half_z],
            [half_x, mean_y, -half_z],
            [half_x, mean_y, half_z],
            [-half_x, mean_y, half_z],
        ],
        byte_size: std::mem::size_of::<HorizonProxy>() as u64,
    }
}

/// Marker component on streamed chunk root entities (runtime-only, never persisted).
#[derive(Component, Clone, Copy, Debug)]
#[require(GridCell, CellLocalOffset, Transform, FloatingOriginRoot)]
pub struct AshfoxChunkResidency {
    /// Stable world chunk coordinate.
    pub coord: ChunkCoord,
    /// Currently resident tier (never [`ChunkTier::Unloaded`] on a live entity).
    pub tier: ChunkTier,
    /// Generation token that produced this residency.
    pub generation: u64,
    /// `true` when this tier reused a shared asset handle with another tier.
    pub shared_handle: bool,
    /// Number of exported LOD groups discovered in the bound asset (`>= 1`).
    pub lod_group_count: u8,
}

/// Marker component on child entities spawned via budgeted split instantiation.
#[derive(Component, Clone, Copy, Debug)]
#[require(Transform)]
pub struct AshfoxChunkChild {
    /// Owning chunk coordinate.
    pub coord: ChunkCoord,
    /// Child slot index within `0..expected_children`.
    pub slot: u32,
}

/// Reason a resident chunk transitioned back to [`ChunkTier::Unloaded`].
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum UnloadReason {
    /// Chunk moved outside all anchor leave radii.
    Evicted,
    /// Chunk was explicitly cancelled before remaining resident.
    Cancelled,
    /// World session exited `AshfoxWorldPhase::Active`.
    StateExit,
    /// Load failure prevented retaining residency.
    Failed,
}

/// Observer [`Event`] emitted exactly once per transition to a non-unloaded [`ChunkTier`].
#[derive(Event, Clone, Copy, Debug, PartialEq, Eq)]
pub struct AshfoxChunkLoaded {
    /// Transitioning chunk coordinate.
    pub coord: ChunkCoord,
    /// Newly resident tier.
    pub tier: ChunkTier,
    /// Previous resident tier (`Unloaded` on first mount).
    pub previous_tier: ChunkTier,
    /// Generation token committed.
    pub generation: u64,
    /// `true` when an existing cached handle satisfied the load without new I/O.
    pub reused_handle: bool,
    /// Real I/O byte cost charged (`0` when handle was reused or proxy was derived).
    pub io_bytes: u64,
}

/// Observer [`Event`] emitted exactly once per transition from a resident tier to `Unloaded`.
#[derive(Event, Clone, Copy, Debug, PartialEq, Eq)]
pub struct AshfoxChunkUnloaded {
    /// Evicted chunk coordinate.
    pub coord: ChunkCoord,
    /// Tier that was previously resident.
    pub previous_tier: ChunkTier,
    /// Generation token of the unloaded residency.
    pub generation: u64,
    /// Why the chunk unloaded.
    pub reason: UnloadReason,
}

/// Observer [`Event`] emitted when admission rejects impossible or invalid work.
#[derive(Event, Clone, Copy, Debug, PartialEq, Eq)]
pub struct AshfoxChunkRejected {
    /// Rejected chunk coordinate.
    pub coord: ChunkCoord,
    /// Requested target tier.
    pub tier: ChunkTier,
    /// Generation token of the rejected request.
    pub generation: u64,
    /// Declared reservation bytes that failed admission.
    pub reserved_bytes: u64,
    /// Configured `max_in_flight_bytes` at rejection time.
    pub max_in_flight_bytes: u64,
    /// Why admission rejected the request.
    pub reason: AdmissionRejection,
}

/// Telemetry recorded by [`AshfoxStreamingPlugin`] across frames.
#[derive(Resource, Default, Clone, Debug)]
pub struct AshfoxStreamingMetrics {
    /// Total update ticks executed while streaming.
    pub frame_count: u64,
    /// Maximum chunk spawns/swaps applied in a single frame.
    pub max_spawns_per_frame: usize,
    /// Maximum chunk despawns applied in a single frame.
    pub max_despawns_per_frame: usize,
    /// Maximum child ops (create/remove) applied in a single frame.
    pub max_child_ops_per_frame: usize,
    /// Peak concurrent in-flight load/proxy jobs.
    pub peak_in_flight_jobs: usize,
    /// Peak estimated bytes reserved by concurrent in-flight jobs (distinct from observed asset bytes).
    pub peak_reserved_bytes: u64,
    /// Peak cached handles retained simultaneously.
    pub peak_cached_handles: usize,
    /// Peak queued request count.
    pub peak_queue_depth: usize,
    /// Cumulative observed asset I/O bytes loaded (excluding reused handles, proxies, and reservations).
    pub total_io_bytes: u64,
    /// Number of tier loads that reused an existing cached handle.
    pub handle_reuses: u64,
    /// Late or obsolete generation completions ignored.
    pub stale_completions_dropped: u64,
    /// Number of failed chunk loads observed.
    pub failed_loads: u64,
    /// Number of requests rejected at admission for zero or oversized estimates.
    pub rejected_requests: u64,
    /// Number of in-flight cancellations executed.
    pub cancellations: u64,
    /// Total [`AshfoxChunkLoaded`] events emitted.
    pub loaded_events: u64,
    /// Total [`AshfoxChunkUnloaded`] events emitted.
    pub unloaded_events: u64,
    /// Maximum frames any request waited before dispatch.
    pub max_wait_frames_observed: u32,
    /// First frame index and tier that became usable.
    pub first_usable_tier: Option<(u64, ChunkTier)>,
    /// Bounded ring of per-frame streaming update durations in microseconds.
    pub update_times_us: VecDeque<u64>,
}

impl AshfoxStreamingMetrics {
    fn record_frame_us(&mut self, us: u64) {
        if self.update_times_us.len() >= MAX_FRAME_SAMPLES {
            self.update_times_us.pop_front();
        }
        self.update_times_us.push_back(us);
    }

    fn percentile(&self, p: f64) -> u64 {
        if self.update_times_us.is_empty() {
            return 0;
        }
        let mut sorted: Vec<u64> = self.update_times_us.iter().copied().collect();
        sorted.sort_unstable();
        let idx = ((sorted.len() as f64 - 1.0) * p).round() as usize;
        sorted[idx.min(sorted.len() - 1)]
    }

    /// 95th percentile streaming update time in microseconds.
    pub fn p95_update_us(&self) -> u64 {
        self.percentile(0.95)
    }

    /// 99th percentile streaming update time in microseconds.
    pub fn p99_update_us(&self) -> u64 {
        self.percentile(0.99)
    }

    /// Worst recorded streaming update time in microseconds.
    pub fn worst_update_us(&self) -> u64 {
        self.update_times_us.iter().copied().max().unwrap_or(0)
    }
}

struct CachedHandle {
    handle: Handle<AshfoxRawChunkAsset>,
    ref_count: usize,
    last_used_frame: u64,
    io_bytes_charged: bool,
    real_byte_length: u64,
    lod_group_count: u8,
}

enum ActiveJob {
    Asset {
        path: String,
        handle: Handle<AshfoxRawChunkAsset>,
        reused_handle: bool,
    },
    DerivedHorizon {
        task: Task<HorizonProxy>,
    },
}

struct InFlightJob {
    tier: ChunkTier,
    generation: u64,
    descriptor: TierDescriptor,
    reserved_bytes: u64,
    kind: ActiveJob,
}

struct ReadyLoad {
    coord: ChunkCoord,
    tier: ChunkTier,
    generation: u64,
    descriptor: TierDescriptor,
    path: Option<String>,
    reused_handle: bool,
    io_bytes: u64,
    lod_group_count: u8,
    horizon_proxy: Option<HorizonProxy>,
    expected_children: usize,
    spawned_children: usize,
    root_entity: Option<Entity>,
    pending_children: Vec<Entity>,
}

struct QueuedRequest {
    coord: ChunkCoord,
    tier: ChunkTier,
    generation: u64,
    descriptor: TierDescriptor,
    score: f64,
    distance_m: f64,
    enqueued_frame: u64,
}

impl QueuedRequest {
    fn waited_frames(&self, tick: u64) -> u32 {
        tick.saturating_sub(self.enqueued_frame)
            .min(u64::from(u32::MAX)) as u32
    }

    fn priority(&self, tick: u64, max_wait: u32) -> WorkPriority {
        let waited_frames = self.waited_frames(tick);
        WorkPriority {
            starved: waited_frames >= max_wait,
            waited_frames,
            score: self.score,
            distance_m: self.distance_m,
            coord: self.coord,
            tier: self.tier,
            generation: self.generation,
        }
    }
}

struct PendingDespawn {
    coord: ChunkCoord,
    entity: Option<Entity>,
    children_remaining: Vec<Entity>,
    reason: UnloadReason,
}

struct ChunkSlot {
    desired_tier: ChunkTier,
    resident_tier: ChunkTier,
    resident_gen: u64,
    resident_desc: Option<TierDescriptor>,
    resident_path: Option<String>,
    active_gen: u64,
    active_desc: Option<TierDescriptor>,
    entity: Option<Entity>,
    child_entities: Vec<Entity>,
    retry_attempts: u32,
    retry_after_tick: u64,
    horizon_proxy: Option<HorizonProxy>,
    rejected: Option<(ChunkTier, AdmissionRejection)>,
}

impl ChunkSlot {
    fn new() -> Self {
        Self {
            desired_tier: ChunkTier::Unloaded,
            resident_tier: ChunkTier::Unloaded,
            resident_gen: 0,
            resident_desc: None,
            resident_path: None,
            active_gen: 0,
            active_desc: None,
            entity: None,
            child_entities: Vec::new(),
            retry_attempts: 0,
            retry_after_tick: 0,
            horizon_proxy: None,
            rejected: None,
        }
    }

    fn matches_complete_resident(&self, tier: ChunkTier, desc: &TierDescriptor) -> bool {
        self.resident_tier == tier
            && self.resident_desc.as_ref() == Some(desc)
            && self.entity.is_some()
            && self.child_entities.len() == desc.expected_children
    }
}

/// Runtime-only streaming coordinator keyed by stable [`ChunkCoord`].
#[derive(Resource, Default)]
pub struct AshfoxStreamingState {
    next_gen: u64,
    current_tick: u64,
    in_flight_bytes: u64,
    needs_diff: bool,
    slots: BTreeMap<ChunkCoord, ChunkSlot>,
    queue: Vec<QueuedRequest>,
    in_flight: HashMap<ChunkCoord, InFlightJob>,
    ready: VecDeque<ReadyLoad>,
    pending_despawns: VecDeque<PendingDespawn>,
    handle_cache: HashMap<String, CachedHandle>,
}

impl AshfoxStreamingState {
    fn alloc_gen(&mut self) -> u64 {
        self.next_gen = self.next_gen.wrapping_add(1);
        self.next_gen
    }

    fn is_current(
        &self,
        coord: ChunkCoord,
        generation: u64,
        tier: ChunkTier,
        descriptor: &TierDescriptor,
    ) -> bool {
        self.slots.get(&coord).is_some_and(|s| {
            s.active_gen == generation
                && s.desired_tier == tier
                && s.active_desc.as_ref() == Some(descriptor)
        })
    }

    /// Returns currently resident tier for `coord`.
    pub fn resident_tier(&self, coord: ChunkCoord) -> ChunkTier {
        self.slots
            .get(&coord)
            .map_or(ChunkTier::Unloaded, |s| s.resident_tier)
    }

    /// Returns currently desired tier for `coord`.
    pub fn desired_tier(&self, coord: ChunkCoord) -> ChunkTier {
        self.slots
            .get(&coord)
            .map_or(ChunkTier::Unloaded, |s| s.desired_tier)
    }

    /// Returns the number of chunks currently in flight.
    pub fn in_flight_count(&self) -> usize {
        self.in_flight.len()
    }

    /// Returns the number of currently queued requests.
    pub fn queue_depth(&self) -> usize {
        self.queue.len()
    }

    /// Returns the number of cached handles.
    pub fn cached_handle_count(&self) -> usize {
        self.handle_cache.len()
    }

    /// Returns the aggregate bytes reserved by in-flight jobs.
    pub fn in_flight_bytes(&self) -> u64 {
        self.in_flight_bytes
    }

    fn release_reservation(&mut self, reserved_bytes: u64) {
        self.in_flight_bytes = self
            .in_flight_bytes
            .checked_sub(reserved_bytes)
            .expect("in-flight byte reservation underflow");
    }

    /// Returns the admission rejection reason recorded for `coord`, if any.
    pub fn rejected_reason(&self, coord: ChunkCoord) -> Option<AdmissionRejection> {
        self.slots.get(&coord)?.rejected.map(|(_, r)| r)
    }

    /// Returns the derived [`HorizonProxy`] for `coord`, if present.
    pub fn horizon_proxy(&self, coord: ChunkCoord) -> Option<&HorizonProxy> {
        self.slots.get(&coord)?.horizon_proxy.as_ref()
    }

    /// Marks the grid dirty so the next `StreamDiff` re-evaluates all chunks.
    pub fn mark_dirty(&mut self) {
        self.needs_diff = true;
    }

    /// Cancels any active/queued load for `coord` and advances its generation token.
    pub fn cancel_chunk(
        &mut self,
        coord: ChunkCoord,
        metrics: &mut AshfoxStreamingMetrics,
    ) -> bool {
        let new_gen = self.alloc_gen();
        let Some(slot) = self.slots.get_mut(&coord) else {
            return false;
        };
        slot.active_gen = new_gen;
        slot.active_desc = None;
        let slot_entity = slot.entity;
        let had_queue = self.queue.iter().any(|q| q.coord == coord);
        self.queue.retain(|q| q.coord != coord);
        let mut had_ready = false;
        let mut kept_ready = VecDeque::with_capacity(self.ready.len());
        while let Some(r) = self.ready.pop_front() {
            if r.coord == coord {
                had_ready = true;
                release_opt_handle(&mut self.handle_cache, r.path.as_deref());
                let despawn_root = r.root_entity.filter(|&ent| Some(ent) != slot_entity);
                if despawn_root.is_some() || !r.pending_children.is_empty() {
                    self.pending_despawns.push_back(PendingDespawn {
                        coord,
                        entity: despawn_root,
                        children_remaining: r.pending_children,
                        reason: UnloadReason::Cancelled,
                    });
                }
            } else {
                kept_ready.push_back(r);
            }
        }
        self.ready = kept_ready;
        let had_flight = if let Some(job) = self.in_flight.remove(&coord) {
            self.release_reservation(job.reserved_bytes);
            if let ActiveJob::Asset { ref path, .. } = job.kind {
                release_cached_handle(&mut self.handle_cache, path);
            }
            true
        } else {
            false
        };
        if had_queue || had_ready || had_flight {
            metrics.cancellations += 1;
            true
        } else {
            false
        }
    }

    /// Injects a completed/stale check failure or completion scenario cleanly via generation tokens.
    pub fn active_generation(&self, coord: ChunkCoord) -> Option<u64> {
        self.slots.get(&coord).map(|s| s.active_gen)
    }
}

fn release_cached_handle(cache: &mut HashMap<String, CachedHandle>, path: &str) {
    if let Some(entry) = cache.get_mut(path) {
        entry.ref_count = entry.ref_count.saturating_sub(1);
    }
}

fn release_failed_handle(cache: &mut HashMap<String, CachedHandle>, path: &str) {
    release_cached_handle(cache, path);
    if cache
        .get(path)
        .is_some_and(|e| e.ref_count == 0 && !e.io_bytes_charged)
    {
        cache.remove(path);
    }
}

fn release_opt_handle(cache: &mut HashMap<String, CachedHandle>, path: Option<&str>) {
    if let Some(p) = path {
        release_cached_handle(cache, p);
    }
}

fn evict_handle_cache_to_cap(cache: &mut HashMap<String, CachedHandle>, max_cached: usize) {
    while cache.len() > max_cached {
        let victim = cache
            .iter()
            .filter(|(_, e)| e.ref_count == 0)
            .min_by(|(ka, a), (kb, b)| {
                a.last_used_frame
                    .cmp(&b.last_used_frame)
                    .then_with(|| ka.cmp(kb))
            })
            .map(|(k, _)| k.clone());
        let Some(key) = victim else {
            break;
        };
        cache.remove(&key);
    }
}

type AnchorChangedQuery<'w, 's> = Query<
    'w,
    's,
    Entity,
    (
        With<AshfoxStreamingAnchor>,
        Or<(
            Added<AshfoxStreamingAnchor>,
            Changed<AshfoxStreamingAnchor>,
            Changed<GridCell>,
            Changed<CellLocalOffset>,
            Changed<Transform>,
        )>,
    ),
>;

fn matches_grid(
    grid: &WorldGrid,
    coord: ChunkCoord,
    tier: ChunkTier,
    descriptor: &TierDescriptor,
) -> bool {
    grid.get(coord)
        .and_then(|d| d.tier_descriptor(tier))
        .as_ref()
        == Some(descriptor)
}

fn request_unload(
    state: &mut AshfoxStreamingState,
    metrics: &mut AshfoxStreamingMetrics,
    coord: ChunkCoord,
) {
    if let Some(slot) = state.slots.get_mut(&coord) {
        slot.desired_tier = ChunkTier::Unloaded;
        slot.active_desc = None;
        slot.rejected = None;
        slot.retry_attempts = 0;
        slot.retry_after_tick = 0;
    }
    let _ = state.cancel_chunk(coord, metrics);
    let slot_entity = state.slots.get(&coord).and_then(|s| s.entity);
    let already_queued = state
        .pending_despawns
        .iter()
        .any(|p| p.coord == coord && p.entity.is_some() && p.entity == slot_entity);
    if let Some(slot) = state.slots.get_mut(&coord)
        && slot.resident_tier != ChunkTier::Unloaded
        && let Some(entity) = slot.entity
        && !already_queued
    {
        let children = std::mem::take(&mut slot.child_entities);
        state.pending_despawns.push_back(PendingDespawn {
            coord,
            entity: Some(entity),
            children_remaining: children,
            reason: UnloadReason::Evicted,
        });
    }
}

#[allow(clippy::too_many_arguments)]
fn stream_diff_system(
    grid: Res<WorldGrid>,
    config: Res<AshfoxStreamingConfig>,
    origin_config: Res<AshfoxOriginConfig>,
    origin_anchor: Res<OriginAnchor>,
    anchors: Query<(&GridCell, &CellLocalOffset, &AshfoxStreamingAnchor)>,
    changed_anchors: AnchorChangedQuery<'_, '_>,
    mut removed_anchors: RemovedComponents<AshfoxStreamingAnchor>,
    mut state: ResMut<AshfoxStreamingState>,
    mut metrics: ResMut<AshfoxStreamingMetrics>,
) {
    state.current_tick = state.current_tick.wrapping_add(1);
    let tick = state.current_tick;
    let has_retry_due = state.slots.values().any(|s| {
        s.desired_tier != ChunkTier::Unloaded
            && s.active_desc
                .as_ref()
                .is_some_and(|d| !s.matches_complete_resident(s.desired_tier, d))
            && s.retry_after_tick <= tick
            && s.retry_after_tick > 0
    });
    let dirty = state.needs_diff
        || grid.is_changed()
        || config.is_changed()
        || origin_anchor.is_changed()
        || !changed_anchors.is_empty()
        || removed_anchors.read().next().is_some()
        || has_retry_due;
    if !dirty {
        return;
    }
    state.needs_diff = false;
    if config.validate().is_err() {
        return;
    }
    if config.is_changed() {
        for slot in state.slots.values_mut() {
            slot.rejected = None;
        }
    }

    let snaps: Vec<AnchorSnapshot> = anchors
        .iter()
        .map(|(c, l, a)| AnchorSnapshot::from_components(*c, *l, a))
        .collect();
    let cell_size = origin_config.cell_size_m;

    let state = &mut *state;
    if grid.is_changed() {
        let retired: Vec<ChunkCoord> = state
            .slots
            .keys()
            .copied()
            .filter(|c| grid.get(*c).is_none())
            .collect();
        for coord in retired {
            request_unload(state, &mut metrics, coord);
            let has_pending = state
                .pending_despawns
                .iter()
                .any(|p| p.coord == coord && p.entity.is_some());
            if !has_pending
                && state
                    .slots
                    .get(&coord)
                    .is_some_and(|s| s.resident_tier == ChunkTier::Unloaded && s.entity.is_none())
            {
                state.slots.remove(&coord);
            }
        }
    }
    let coords: Vec<ChunkCoord> = grid.iter().map(|(&c, _)| c).collect();
    for coord in coords {
        let Some(desc) = grid.get(coord) else {
            continue;
        };
        let prev_desired = state
            .slots
            .get(&coord)
            .map_or(ChunkTier::Unloaded, |s| s.desired_tier);
        let (next_desired, dist_m, score) =
            grid.evaluate_chunk(desc, prev_desired, &snaps, &config, cell_size);
        let slot = state.slots.entry(coord).or_insert_with(ChunkSlot::new);
        let desired_changed = next_desired != slot.desired_tier;

        if next_desired == ChunkTier::Unloaded {
            if desired_changed {
                request_unload(state, &mut metrics, coord);
            }
            continue;
        }

        let eff_desc = desc.tier_descriptor(next_desired).expect("active tier");
        // Restore a pending eviction only while every original child is still intact.
        let slot_entity = state.slots.get(&coord).and_then(|s| s.entity);
        let mut eviction_pending = false;
        if let Some(pos) = state
            .pending_despawns
            .iter()
            .position(|p| p.coord == coord && p.entity.is_some() && p.entity == slot_entity)
        {
            let remaining = state.pending_despawns[pos].children_remaining.len();
            let intact = state.slots.get(&coord).is_some_and(|s| {
                s.resident_tier != ChunkTier::Unloaded
                    && s.resident_desc
                        .as_ref()
                        .is_some_and(|d| d.expected_children == remaining)
            });
            if intact {
                if let Some(restored) = state.pending_despawns.remove(pos)
                    && let Some(slot) = state.slots.get_mut(&coord)
                {
                    slot.child_entities = restored.children_remaining;
                }
            } else {
                eviction_pending = true;
            }
        }

        let slot = state.slots.get_mut(&coord).expect("slot present");
        let target_changed = desired_changed || slot.active_desc.as_ref() != Some(&eff_desc);
        let resident_complete =
            !eviction_pending && slot.matches_complete_resident(next_desired, &eff_desc);
        slot.desired_tier = next_desired;
        if target_changed {
            slot.rejected = None;
            slot.retry_attempts = 0;
            slot.retry_after_tick = 0;
        }
        if resident_complete {
            if target_changed {
                let _ = state.cancel_chunk(coord, &mut metrics);
                if let Some(slot) = state.slots.get_mut(&coord) {
                    slot.active_gen = slot.resident_gen;
                    slot.active_desc = Some(eff_desc);
                }
            }
            continue;
        }
        if slot.rejected.is_some_and(|(tier, _)| tier == next_desired) {
            continue;
        }
        if slot.retry_after_tick > tick {
            continue;
        }
        // Refresh priority on existing identical queued request instead of duplicating it.
        if let Some(q) = state
            .queue
            .iter_mut()
            .find(|q| q.coord == coord && q.tier == next_desired && q.descriptor == eff_desc)
        {
            q.score = score;
            q.distance_m = dist_m;
            continue;
        }
        if state
            .in_flight
            .get(&coord)
            .is_some_and(|j| j.tier == next_desired && j.descriptor == eff_desc)
            || state
                .ready
                .iter()
                .any(|r| r.coord == coord && r.tier == next_desired && r.descriptor == eff_desc)
        {
            continue;
        }
        // Supersede older tier or descriptor target with a new generation token.
        let _ = state.cancel_chunk(coord, &mut metrics);
        let generation = state.alloc_gen();
        if let Some(slot) = state.slots.get_mut(&coord) {
            slot.active_gen = generation;
            slot.active_desc = Some(eff_desc.clone());
            slot.retry_after_tick = 0;
        }
        state.queue.push(QueuedRequest {
            coord,
            tier: next_desired,
            generation,
            descriptor: eff_desc,
            score,
            distance_m: dist_m,
            enqueued_frame: tick,
        });
    }
    metrics.peak_queue_depth = metrics.peak_queue_depth.max(state.queue.len());
}

#[allow(clippy::too_many_arguments)]
fn dispatch_and_budget_system(
    grid: Res<WorldGrid>,
    config: Res<AshfoxStreamingConfig>,
    origin_config: Res<AshfoxOriginConfig>,
    asset_server: Res<AssetServer>,
    raw_assets: Res<Assets<AshfoxRawChunkAsset>>,
    mut state: ResMut<AshfoxStreamingState>,
    mut metrics: ResMut<AshfoxStreamingMetrics>,
    mut commands: Commands,
) {
    let start = Instant::now();
    let tick = state.current_tick;
    metrics.frame_count += 1;

    let state = &mut *state;
    // 1. Poll in-flight asset & async horizon proxy jobs (never block).
    let finished_coords: Vec<ChunkCoord> = state.in_flight.keys().copied().collect();
    for coord in finished_coords {
        let outcome = match state.in_flight.get_mut(&coord).map(|j| &mut j.kind) {
            Some(ActiveJob::Asset {
                handle,
                path,
                reused_handle,
            }) => match asset_server.get_load_state(handle.id()) {
                Some(LoadState::Loaded) => {
                    let asset = raw_assets.get(handle.id());
                    let bytes = asset.map_or(0, |a| a.byte_length);
                    let lods = asset.map_or(1, |a| a.lod_group_count);
                    Some(Ok((Some(path.clone()), *reused_handle, bytes, lods, None)))
                }
                Some(LoadState::Failed(_)) => Some(Err(path.clone())),
                _ => None,
            },
            Some(ActiveJob::DerivedHorizon { task }) => block_on(poll_once(task))
                .map(|proxy| Ok((None, false, proxy.byte_size, 1, Some(proxy)))),
            None => None,
        };
        let Some(result) = outcome else {
            continue;
        };
        let Some(job) = state.in_flight.remove(&coord) else {
            continue;
        };
        state.release_reservation(job.reserved_bytes);
        if !state.is_current(coord, job.generation, job.tier, &job.descriptor)
            || !matches_grid(&grid, coord, job.tier, &job.descriptor)
        {
            if let ActiveJob::Asset { ref path, .. } = job.kind {
                if result.is_err() {
                    release_failed_handle(&mut state.handle_cache, path);
                } else {
                    release_cached_handle(&mut state.handle_cache, path);
                }
            }
            metrics.stale_completions_dropped += 1;
            continue;
        }
        match result {
            Ok((path_opt, reused_handle, real_bytes, lod_groups, proxy_opt)) => {
                let mut io_bytes = 0;
                if let Some(ref path) = path_opt
                    && let Some(entry) = state.handle_cache.get_mut(path)
                {
                    entry.real_byte_length = real_bytes;
                    entry.lod_group_count = lod_groups;
                    entry.last_used_frame = tick;
                    if !entry.io_bytes_charged {
                        entry.io_bytes_charged = true;
                        io_bytes = real_bytes;
                    }
                }
                if reused_handle {
                    metrics.handle_reuses += 1;
                }
                metrics.total_io_bytes += io_bytes;
                let expected_children = job.descriptor.expected_children;
                if let Some(slot) = state.slots.get_mut(&coord) {
                    slot.retry_attempts = 0;
                    slot.retry_after_tick = 0;
                }
                state.ready.push_back(ReadyLoad {
                    coord,
                    tier: job.tier,
                    generation: job.generation,
                    descriptor: job.descriptor,
                    path: path_opt,
                    reused_handle,
                    io_bytes,
                    lod_group_count: lod_groups,
                    horizon_proxy: proxy_opt,
                    expected_children,
                    spawned_children: 0,
                    root_entity: None,
                    pending_children: Vec::new(),
                });
            }
            Err(path) => {
                release_failed_handle(&mut state.handle_cache, &path);
                metrics.failed_loads += 1;
                if let Some(slot) = state.slots.get_mut(&coord) {
                    slot.retry_attempts = slot.retry_attempts.saturating_add(1);
                    let shift = slot.retry_attempts.saturating_sub(1).min(16);
                    let delay = config
                        .retry_base_ticks
                        .saturating_mul(1u32 << shift)
                        .min(config.retry_max_ticks);
                    slot.retry_after_tick = tick.saturating_add(u64::from(delay));
                }
            }
        }
    }

    // 2. Dispatch queued jobs honoring bounded starvation, job cap, and byte cap.
    if !state.queue.is_empty() && config.validate().is_ok() {
        let max_wait = config.max_starvation_frames;
        state.queue.sort_by(|a, b| {
            a.priority(tick, max_wait)
                .cmp_order(&b.priority(tick, max_wait))
        });
        let mut kept = Vec::new();
        let mut byte_starved_pending = false;
        for req in std::mem::take(&mut state.queue) {
            if !state.is_current(req.coord, req.generation, req.tier, &req.descriptor)
                || !matches_grid(&grid, req.coord, req.tier, &req.descriptor)
            {
                metrics.stale_completions_dropped += 1;
                continue;
            }
            let Some(desc) = grid.get(req.coord) else {
                continue;
            };
            let prio = req.priority(tick, max_wait);
            let reserve = req.descriptor.bytes;
            let next_in_flight_bytes = match check_admission(
                state.in_flight.len(),
                state.in_flight_bytes,
                reserve,
                &config,
            ) {
                AdmissionDecision::Admit {
                    next_in_flight_bytes,
                } => {
                    if byte_starved_pending {
                        kept.push(req);
                        continue;
                    }
                    next_in_flight_bytes
                }
                AdmissionDecision::Wait(wait) => {
                    if prio.starved && wait == AdmissionWait::ByteCap {
                        byte_starved_pending = true;
                    }
                    kept.push(req);
                    continue;
                }
                AdmissionDecision::Reject(reason) => {
                    if let Some(slot) = state.slots.get_mut(&req.coord) {
                        slot.rejected = Some((req.tier, reason));
                    }
                    metrics.rejected_requests += 1;
                    commands.trigger(AshfoxChunkRejected {
                        coord: req.coord,
                        tier: req.tier,
                        generation: req.generation,
                        reserved_bytes: reserve,
                        max_in_flight_bytes: config.max_in_flight_bytes,
                        reason,
                    });
                    continue;
                }
            };
            metrics.max_wait_frames_observed = metrics
                .max_wait_frames_observed
                .max(req.waited_frames(tick));
            let job_kind = match desc.path_for(req.tier) {
                Some(asset_path) => {
                    let key = asset_path.to_string();
                    let (handle, reused) = if let Some(cached) = state.handle_cache.get_mut(&key) {
                        cached.ref_count += 1;
                        cached.last_used_frame = tick;
                        (cached.handle.clone(), true)
                    } else {
                        let handle = asset_server.load::<AshfoxRawChunkAsset>(asset_path.clone());
                        state.handle_cache.insert(
                            key.clone(),
                            CachedHandle {
                                handle: handle.clone(),
                                ref_count: 1,
                                last_used_frame: tick,
                                io_bytes_charged: false,
                                real_byte_length: 0,
                                lod_group_count: 1,
                            },
                        );
                        (handle, false)
                    };
                    ActiveJob::Asset {
                        path: key,
                        handle,
                        reused_handle: reused,
                    }
                }
                None => {
                    let (coord, min, max) = (desc.coord, desc.bounds_min, desc.bounds_max);
                    let task = AsyncComputeTaskPool::get()
                        .spawn(async move { derive_horizon_proxy(coord, min, max) });
                    ActiveJob::DerivedHorizon { task }
                }
            };
            state.in_flight_bytes = next_in_flight_bytes;
            state.in_flight.insert(
                req.coord,
                InFlightJob {
                    tier: req.tier,
                    generation: req.generation,
                    descriptor: req.descriptor,
                    reserved_bytes: reserve,
                    kind: job_kind,
                },
            );
        }
        state.queue = kept;
    }
    metrics.peak_in_flight_jobs = metrics.peak_in_flight_jobs.max(state.in_flight.len());
    metrics.peak_reserved_bytes = metrics.peak_reserved_bytes.max(state.in_flight_bytes);
    metrics.peak_queue_depth = metrics.peak_queue_depth.max(state.queue.len());

    let has_budget = || start.elapsed().as_micros() as u64 <= config.frame_cpu_budget_us;

    // 3. Budgeted despawns and child teardowns.
    let mut despawns_done = 0usize;
    let mut child_ops_done = 0usize;
    while despawns_done < config.max_despawns_per_frame && has_budget() {
        let Some(mut pd) = state.pending_despawns.pop_front() else {
            break;
        };
        while !pd.children_remaining.is_empty() && child_ops_done < config.max_child_ops_per_frame {
            if let Some(child) = pd.children_remaining.pop() {
                commands.entity(child).despawn();
                child_ops_done += 1;
            }
        }
        if !pd.children_remaining.is_empty() {
            state.pending_despawns.push_front(pd);
            break;
        }
        let Some(pd_entity) = pd.entity else {
            continue;
        };
        commands.entity(pd_entity).despawn();
        despawns_done += 1;
        if let Some(slot) = state.slots.get_mut(&pd.coord)
            && slot.entity == Some(pd_entity)
        {
            if let Some(prev_path) = slot.resident_path.take() {
                release_cached_handle(&mut state.handle_cache, &prev_path);
            }
            if slot.resident_tier != ChunkTier::Unloaded {
                let prev_tier = slot.resident_tier;
                let prev_gen = slot.resident_gen;
                slot.resident_tier = ChunkTier::Unloaded;
                slot.resident_gen = 0;
                slot.resident_desc = None;
                slot.entity = None;
                slot.horizon_proxy = None;
                metrics.unloaded_events += 1;
                commands.trigger(AshfoxChunkUnloaded {
                    coord: pd.coord,
                    previous_tier: prev_tier,
                    generation: prev_gen,
                    reason: pd.reason,
                });
            }
            if grid.get(pd.coord).is_none() {
                state.slots.remove(&pd.coord);
            }
        }
    }

    // 4. Budgeted root spawns/swaps and split child instantiation.
    let mut spawns_done = 0usize;
    let mut deferred_ready = VecDeque::new();
    while let Some(mut item) = state.ready.pop_front() {
        if !state.is_current(item.coord, item.generation, item.tier, &item.descriptor)
            || !matches_grid(&grid, item.coord, item.tier, &item.descriptor)
        {
            release_opt_handle(&mut state.handle_cache, item.path.as_deref());
            let slot_ent = state.slots.get(&item.coord).and_then(|s| s.entity);
            if let Some(ent) = item.root_entity
                && Some(ent) != slot_ent
            {
                commands.entity(ent).despawn();
            } else {
                for ch in item.pending_children {
                    commands.entity(ch).despawn();
                }
            }
            metrics.stale_completions_dropped += 1;
            continue;
        }
        if !has_budget() {
            deferred_ready.push_back(item);
            break;
        }
        // Finish any in-progress root teardown before reconstructing this coordinate.
        if state
            .pending_despawns
            .iter()
            .any(|p| p.coord == item.coord && p.entity.is_some())
        {
            deferred_ready.push_back(item);
            continue;
        }
        let Some(desc) = grid.get(item.coord) else {
            continue;
        };
        let (cell, local) = center_cell_local(desc.center(), origin_config.cell_size_m);
        let residency = AshfoxChunkResidency {
            coord: item.coord,
            tier: item.tier,
            generation: item.generation,
            shared_handle: item.reused_handle,
            lod_group_count: item.lod_group_count,
        };
        if item.root_entity.is_none() {
            if spawns_done >= config.max_spawns_per_frame {
                deferred_ready.push_back(item);
                continue;
            }
            let existing = state.slots.get(&item.coord).and_then(|s| s.entity);
            let root = existing.unwrap_or_else(|| {
                commands
                    .spawn((
                        residency,
                        cell,
                        local,
                        DespawnOnExit(AshfoxWorldPhase::Active),
                    ))
                    .id()
            });
            item.root_entity = Some(root);
            spawns_done += 1;
        }

        let root = item.root_entity.expect("root assigned");
        let existing_children = state
            .slots
            .get(&item.coord)
            .map_or(0, |s| s.child_entities.len());
        item.spawned_children = item.spawned_children.max(existing_children);
        while item.spawned_children < item.expected_children
            && child_ops_done < config.max_child_ops_per_frame
            && has_budget()
        {
            let child = commands
                .spawn((
                    AshfoxChunkChild {
                        coord: item.coord,
                        slot: item.spawned_children as u32,
                    },
                    ChildOf(root),
                    DespawnOnExit(AshfoxWorldPhase::Active),
                ))
                .id();
            item.pending_children.push(child);
            item.spawned_children += 1;
            child_ops_done += 1;
        }

        if item.spawned_children < item.expected_children {
            deferred_ready.push_front(item);
            break;
        }

        // Commit residency swap atomically once root and split children are ready.
        commands.entity(root).insert((residency, cell, local));
        let mut excess_children = Vec::new();
        let (prev_tier, prev_gen) = if let Some(slot) = state.slots.get_mut(&item.coord) {
            let prev = (slot.resident_tier, slot.resident_gen);
            if let Some(old_path) = std::mem::replace(&mut slot.resident_path, item.path.clone()) {
                release_cached_handle(&mut state.handle_cache, &old_path);
            }
            slot.child_entities.extend(item.pending_children);
            if slot.child_entities.len() > item.descriptor.expected_children {
                excess_children = slot
                    .child_entities
                    .split_off(item.descriptor.expected_children);
            }
            slot.resident_tier = item.tier;
            slot.resident_gen = item.generation;
            slot.resident_desc = Some(item.descriptor);
            slot.entity = Some(root);
            slot.horizon_proxy = item.horizon_proxy;
            prev
        } else {
            (ChunkTier::Unloaded, 0)
        };
        if !excess_children.is_empty() {
            state.pending_despawns.push_back(PendingDespawn {
                coord: item.coord,
                entity: None,
                children_remaining: excess_children,
                reason: UnloadReason::Cancelled,
            });
        }
        if prev_tier != item.tier || prev_gen != item.generation {
            if metrics.first_usable_tier.is_none() {
                metrics.first_usable_tier = Some((tick, item.tier));
            }
            metrics.loaded_events += 1;
            commands.trigger(AshfoxChunkLoaded {
                coord: item.coord,
                tier: item.tier,
                previous_tier: prev_tier,
                generation: item.generation,
                reused_handle: item.reused_handle,
                io_bytes: item.io_bytes,
            });
        }
    }
    while let Some(rem) = deferred_ready.pop_front() {
        state.ready.push_back(rem);
    }

    evict_handle_cache_to_cap(&mut state.handle_cache, config.max_cached_handles);
    metrics.max_spawns_per_frame = metrics.max_spawns_per_frame.max(spawns_done);
    metrics.max_despawns_per_frame = metrics.max_despawns_per_frame.max(despawns_done);
    metrics.max_child_ops_per_frame = metrics.max_child_ops_per_frame.max(child_ops_done);
    metrics.peak_cached_handles = metrics.peak_cached_handles.max(state.handle_cache.len());
    metrics.record_frame_us(start.elapsed().as_micros() as u64);
}

fn cleanup_streaming_on_exit(
    mut state: ResMut<AshfoxStreamingState>,
    mut metrics: ResMut<AshfoxStreamingMetrics>,
    mut commands: Commands,
) {
    let mut despawned = std::collections::HashSet::new();
    let mut despawn_once = |commands: &mut Commands, e: Entity| {
        if despawned.insert(e) {
            commands.entity(e).despawn();
        }
    };
    let unload_items: Vec<(ChunkCoord, ChunkTier, u64, Option<Entity>)> = state
        .slots
        .iter()
        .filter(|(_, s)| s.resident_tier != ChunkTier::Unloaded)
        .map(|(&c, s)| (c, s.resident_tier, s.resident_gen, s.entity))
        .collect();
    for (coord, prev_tier, prev_gen, ent) in unload_items {
        if let Some(e) = ent {
            despawn_once(&mut commands, e);
        }
        metrics.unloaded_events += 1;
        commands.trigger(AshfoxChunkUnloaded {
            coord,
            previous_tier: prev_tier,
            generation: prev_gen,
            reason: UnloadReason::StateExit,
        });
    }
    for pd in state.pending_despawns.drain(..) {
        if let Some(ent) = pd.entity {
            despawn_once(&mut commands, ent);
        }
        for ch in pd.children_remaining {
            despawn_once(&mut commands, ch);
        }
    }
    for r in state.ready.drain(..) {
        if let Some(ent) = r.root_entity {
            despawn_once(&mut commands, ent);
        }
    }
    state.queue.clear();
    state.in_flight.clear();
    state.in_flight_bytes = 0;
    state.handle_cache.clear();
    state.slots.clear();
    state.needs_diff = true;
}

/// Renderer-free Bevy 0.20.1 plugin for tiered, budget-capped world chunk streaming.
///
/// Works headlessly with `MinimalPlugins` and `AssetPlugin`.
#[derive(Default)]
pub struct AshfoxStreamingPlugin;

impl Plugin for AshfoxStreamingPlugin {
    fn build(&self, app: &mut App) {
        init_world_phase(app);
        app.init_resource::<OriginAnchor>()
            .init_resource::<AshfoxStreamingConfig>()
            .init_resource::<WorldGrid>()
            .init_resource::<AshfoxStreamingState>()
            .init_resource::<AshfoxStreamingMetrics>()
            .init_asset::<AshfoxRawChunkAsset>()
            .register_asset_loader(AshfoxRawChunkAssetLoader);
        configure_ashfox_sets(app);
        app.add_systems(
            Update,
            stream_diff_system
                .in_set(AshfoxSet::StreamDiff)
                .run_if(in_state(AshfoxWorldPhase::Active)),
        )
        .add_systems(
            Update,
            dispatch_and_budget_system
                .in_set(AshfoxSet::SpawnBudget)
                .run_if(in_state(AshfoxWorldPhase::Active)),
        )
        .add_systems(OnExit(AshfoxWorldPhase::Active), cleanup_streaming_on_exit);
        #[cfg(feature = "render")]
        terrain::render::register_terrain_array_render(app);
    }

    #[cfg(feature = "render")]
    fn finish(&self, app: &mut App) {
        terrain::render::finish_terrain_array_render(app);
    }
}
