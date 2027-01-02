//! Decides which tiles of a regional world are loaded, drawn and dropped.
//!
//! The stream holds no asset and no entity: a step answers what the host has to do, and the host
//! reports what arrived. Guarantees:
//! - The first cover spans the ring and view. Background tiles fill only uncovered space. A tile gives way to its
//!   children, or tiles to their ancestor, only when all that replaces them is ready, in one step.
//! - A request that is no longer wanted is released and its late result is dropped.
//! - A failed tile stays visible through what covers it and is tried again, later each time.
//! - Requests, bytes in flight, uploads per step and resident bytes are bounded.

use ashfox_bevy_foundation::regional::{
    RegionalIndex, RegionalRoots, RegionalTileRecord, TileKey, regional_fine_slack,
    select_regional_tiles,
};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::sync::{
    Arc,
    atomic::{AtomicU64, Ordering::Relaxed},
};
use std::time::Duration;

const RETRY_BASE: Duration = Duration::from_secs(1);
const RETRY_MAX: Duration = Duration::from_secs(30);

/// Bounds on the work and memory of a stream.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RegionalBudget {
    /// Tiles read at once.
    pub requests: usize,
    /// Bytes read at once; one tile is always admitted.
    pub request_bytes: u64,
    /// Tiles uploaded in one step.
    pub uploads: usize,
    /// Bytes uploaded in one step, checked before each tile.
    pub upload_bytes: u64,
    /// Bytes of uploaded tiles, arrays and interiors. While moving, refinements leave
    /// a quarter free for the next cover. Nearby interiors take priority over refinements.
    pub resident_bytes: u64,
}

impl RegionalBudget {
    pub(super) fn deduct(&mut self, stream: &RegionalStream) {
        let stats = stream.tile_stats();

        self.requests = self.requests.saturating_sub(stats.loading);
        self.request_bytes = self
            .request_bytes
            .saturating_sub(stats.request_bytes + stats.staging_bytes);
    }
    pub(super) fn spend(&mut self, stream: &RegionalStream) {
        self.uploads = self.uploads.saturating_sub(stream.uploads);
        self.upload_bytes = self.upload_bytes.saturating_sub(stream.uploaded_bytes);
    }
}

/// What a stream holds now.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct RegionalStreamStats {
    /// Array allocations, including candidates and allocations awaiting a GPU fence.
    pub array_bytes: u64,
    /// Array payload bytes sent to the GPU since opening this world.
    pub array_upload_bytes: u64,
    /// Live editable pages including the halo.
    pub voxel_pages: usize,
    /// Bytes allocated in the editable GPU page banks.
    pub voxel_gpu_bytes: u64,
    /// Largest batch of page writes submitted together.
    pub voxel_upload_peak: u64,
    /// Tiles on screen.
    pub shown: usize,
    /// Largest bound in physical pixels, absent without a verified projection.
    pub way_error_pixels: Option<f64>,
    /// Shown tiles that do not meet the one-pixel bound.
    pub way_tiles_over_limit: usize,
    /// The applied camera can present its cover.
    pub ready_for_view: bool,
    /// The prospective view has its complete cover held.
    pub prepared: bool,
    /// The requested cover or refinement cannot fit. See `last_error` for the next tile and cost.
    pub budget_blocked: bool,
    /// Ordinary detail and any affordable advance coverage have settled.
    pub settled: bool,
    /// Uploaded tiles the GPU has taken, shown or cached.
    pub ready: usize,
    /// Tiles queued or being read.
    pub loading: usize,
    /// Wanted tiles and nearby interiors whose last load failed.
    pub failed: usize,
    /// Message of the latest failure.
    pub last_error: Option<String>,
    /// Bytes reserved for queued and active tile reads.
    pub request_bytes: u64,
    /// Distinct dependency reads and decodes pending for this generation.
    pub dependencies: usize,
    /// Decoded tiles awaiting upload and bytes reserved by active dependency work.
    pub staging_bytes: u64,
    /// Shared encoded and decoded payloads, including reservations.
    pub dependency_bytes: u64,
    /// Bytes of uploaded tiles and of what else is held.
    pub resident_bytes: u64,
    /// Tile reads started since opening this generation.
    pub tile_requests: u64,
    /// Total tile bytes submitted by this generation.
    pub tile_upload_bytes: u64,
    /// Tiles uploaded by the last step.
    pub uploads: usize,
}

/// What the host does after a step, in the order of the fields.
#[derive(Debug, Default)]
pub struct RegionalStep {
    /// Drop everything held for these tiles: the read, the result or the uploaded parts.
    pub release: Vec<TileKey>,
    /// Upload these loaded tiles, hidden, and report [`RegionalStream::ready`].
    pub upload: Vec<TileKey>,
    /// Take these off the screen.
    pub hide: Vec<TileKey>,
    /// Put these on the screen.
    pub show: Vec<TileKey>,
    /// Read these and report [`RegionalStream::loaded`] with the same ticket.
    pub request: Vec<(TileKey, u64)>,
}

#[derive(Debug, Clone, Copy)]
struct Retry {
    failures: u32,
    at: Duration,
}

#[derive(Debug, Clone, Copy)]
enum Phase {
    Failed(Retry),
    /// A released refinement waits for space before it is read again.
    Evicted {
        resident: u64,
    },
    Loading {
        bytes: u64,
        ticket: u64,
        retry: Option<Retry>,
    },
    Loaded {
        resident: u64,
    },
    Uploaded {
        resident: u64,
        ready: bool,
        used: u64,
    },
}

#[derive(Debug, Clone, Copy)]
enum Blocked {
    Upload(TileKey, u64),
    Resident(TileKey, u128),
}

/// The tile state of one world.
#[derive(Debug)]
pub struct RegionalStream {
    index: Arc<RegionalIndex>,
    budget: RegionalBudget,
    ceiling: RegionalBudget,
    uploaded_bytes: u64,
    tile_requests: u64,
    tile_upload_bytes: u64,
    nodes: HashMap<TileKey, Phase>,
    shown: BTreeSet<TileKey>,
    roots: HashSet<TileKey>,
    pub(super) entry: HashSet<TileKey>,
    pub(super) hold: bool,
    ring: HashSet<TileKey>,
    age: HashMap<TileKey, u64>,
    admissions: u64,
    pixels: HashMap<TileKey, f64>,
    preparation: Option<HashSet<TileKey>>,
    pub(crate) projected: bool,
    pub(crate) bounded: bool,
    pub(crate) query_only: bool,
    pub(crate) apply: bool,
    blocked: Option<Blocked>,
    eyes: Vec<[i64; 2]>,
    moving: bool,
    pub(super) progressed: bool,
    margin: bool,
    target: HashSet<TileKey>,
    /// Every tile with a target below it.
    above: HashSet<TileKey>,
    wanted: Vec<TileKey>,
    clock: u64,
    /// Uploaded tiles, texture arrays and held interiors share one account.
    resident: u64,
    combined: Arc<AtomicU64>,
    /// A room can evict a hidden tile between steps.
    release: Vec<TileKey>,
    uploads: usize,
    last_error: Option<String>,
}

impl Drop for RegionalStream {
    fn drop(&mut self) {
        self.combined.fetch_sub(self.resident, Relaxed);
    }
}
impl RegionalStream {
    pub(super) fn share(&mut self, counter: Arc<AtomicU64>) {
        self.combined = counter;
    }
    fn capacity(&self) -> u64 {
        self.budget
            .resident_bytes
            .saturating_sub(self.combined.load(Relaxed) - self.resident)
    }
    fn charge(&mut self, bytes: u64) {
        self.combined.fetch_add(bytes, Relaxed);
        self.resident += bytes;
    }
    pub(super) fn allow(&mut self, budget: RegionalBudget) {
        self.budget = budget;
        self.uploads = 0;
        self.uploaded_bytes = 0;
    }
    /// A stream that wants the roots until it is told where the eye is.
    pub fn new(index: Arc<RegionalIndex>, budget: RegionalBudget) -> Self {
        // Until a view arrives, only exact edges are proven.
        let roots: HashSet<_> = Self::select(&index, [0, 0], 0, false, false, |_| f64::INFINITY)
            .into_iter()
            .collect();
        Self {
            index,
            budget,
            ceiling: budget,
            uploaded_bytes: 0,
            tile_requests: 0,
            tile_upload_bytes: 0,
            nodes: HashMap::new(),
            shown: BTreeSet::new(),
            target: roots.clone(),
            roots,
            entry: Default::default(),
            hold: false,
            ring: Default::default(),
            age: Default::default(),
            admissions: 0,
            pixels: HashMap::new(),
            preparation: None,
            projected: false,
            bounded: false,
            query_only: false,
            apply: false,
            blocked: None,
            eyes: Vec::new(),
            moving: false,
            progressed: false,
            margin: true,
            above: HashSet::new(),
            wanted: Vec::new(),
            clock: 0,
            resident: 0,
            combined: Arc::default(),
            release: Vec::new(),
            uploads: 0,
            last_error: None,
        }
    }

    pub(super) fn no_views(&self) -> bool {
        self.eyes.is_empty()
    }
    // A region's horizon skirt can extend far into the next region. Split the
    // edge of a shared presentation along the exact authored tile boundary.
    fn clip(index: &RegionalIndex, key: TileKey, out: &mut Vec<TileKey>) {
        let b = index.header.bounds;
        let size = 1i64 << key.level;
        let x = i64::from(key.x) * size;
        let z = i64::from(key.z) * size;
        let [a, c, u, v] = [b.min_tx, b.min_tz, b.max_tx, b.max_tz].map(i64::from);
        if x >= u || x + size <= a || z >= v || z + size <= c {
            return;
        }
        if x >= a && x + size <= u && z >= c && z + size <= v {
            out.push(key);
        } else {
            for child in key.children(index.tiles[&key].children) {
                Self::clip(index, child, out);
            }
        }
    }
    fn select(
        index: &RegionalIndex,
        eye: [i64; 2],
        reach: u32,
        query_only: bool,
        bounded: bool,
        scale: impl Fn(&RegionalTileRecord) -> f64,
    ) -> Vec<TileKey> {
        let header = &index.header;
        let start = RegionalRoots {
            tile_blocks: header.tile_blocks,
            root_level: header.root_level,
            roots: &header.roots,
        };
        let record = |key| index.tiles.get(&key);
        let node = |key| {
            record(key).map(|t| {
                (
                    t.children,
                    t.error_ticks,
                    if query_only {
                        0
                    } else {
                        t.way_edge_error_blocks
                    },
                )
            })
        };
        let keys =
            select_regional_tiles(start, node, eye, reach, |key| scale(record(key).unwrap()));
        if !bounded {
            return keys;
        }
        let mut out = Vec::new();
        for key in keys {
            Self::clip(index, key, &mut out);
        }
        out
    }

    /// How near the finest `tile` is to giving way, in blocks of travel.
    #[cfg(feature = "render")]
    pub(crate) fn fine_slack(
        &self,
        tile: TileKey,
        eye: [f64; 2],
        reach: u32,
        scale: impl Fn(&RegionalTileRecord) -> f64,
    ) -> f64 {
        let header = &self.index.header;
        let start = RegionalRoots {
            tile_blocks: header.tile_blocks,
            root_level: header.root_level,
            roots: &header.roots,
        };
        let record = |key| self.index.tiles.get(&key);
        let node = |key| record(key).map(|t| (t.children, t.error_ticks, t.way_edge_error_blocks));
        regional_fine_slack(start, node, tile, eye, reach, |key| {
            scale(record(key).unwrap())
        })
    }

    /// Pick the finest requested level per branch across all client views.
    pub fn retarget(
        &mut self,
        eyes: &[[i64; 2]],
        reach: u32,
        scale: impl Fn(&RegionalTileRecord) -> f64,
    ) {
        self.moving = !self.eyes.is_empty() && self.eyes != eyes;
        self.eyes.clear();
        self.eyes.extend_from_slice(eyes);
        let select = |reach, multiplier: f64| {
            let mut keys = HashSet::new();
            for &eye in eyes {
                keys.extend(Self::select(
                    &self.index,
                    eye,
                    reach,
                    self.query_only,
                    self.bounded,
                    |tile| scale(tile) * multiplier,
                ));
            }
            if eyes.len() > 1 {
                for mut key in keys.clone() {
                    while key.level < self.index.header.root_level {
                        key = key.parent();
                        keys.remove(&key);
                    }
                }
            }
            keys
        };
        self.roots = select(0, 1.);
        self.pixels.clear();
        for &key in &self.shown {
            let tile = &self.index.tiles[&key];
            if tile.way_edge_error_blocks > 0 {
                self.pixels
                    .insert(key, scale(tile) * f64::from(tile.way_edge_error_blocks));
            }
        }
        let ahead = self.margin && self.preparation.is_none() && !self.recovering();
        let next = select(reach, if ahead { 2. } else { 1. });
        self.above.clear();
        for mut key in next.iter().copied() {
            while key.level < self.index.header.root_level {
                key = key.parent();
                self.above.insert(key);
            }
        }
        for &key in self
            .roots
            .iter()
            .chain(&next)
            .chain(&self.above)
            .chain(self.preparation.iter().flatten())
        {
            let tile = &self.index.tiles[&key];
            if tile.way_edge_error_blocks > 0 {
                self.pixels
                    .entry(key)
                    .or_insert_with(|| scale(tile) * f64::from(tile.way_edge_error_blocks));
            }
        }
        self.target = next;
    }

    /// The ring prioritizes existing view coverage. Collision still reads every
    /// exact leaf, but must not override the renderer's distance and way selection.
    pub(super) fn focus(
        &mut self,
        ring: impl Iterator<Item = TileKey>,
        visible: impl Fn(&RegionalTileRecord) -> bool,
    ) {
        self.ring = ring
            .map(|leaf| {
                self.ancestor(leaf, |p| self.target.contains(&p))
                    .unwrap_or(leaf)
            })
            .collect();
        for &key in &self.ring {
            while let Some(parent) = self.ancestor(key, |p| self.roots.contains(&p)) {
                self.roots.remove(&parent);
                self.roots.extend(self.refinement(parent));
            }
        }
        self.entry = self
            .roots
            .iter()
            .copied()
            .filter(|k| self.ring.contains(k) || visible(self.record(*k)))
            .collect();
    }

    fn moving_limit(bytes: u64) -> u64 {
        bytes - bytes / 4
    }

    #[cfg(feature = "render")]
    pub(super) fn can_keep_slices(&self, held: usize, wanted: usize) -> bool {
        self.resident <= Self::moving_limit(self.budget.resident_bytes)
            && wanted as u64 >= Self::moving_limit(held as u64)
    }

    #[cfg(feature = "render")]
    pub(super) fn filling_cover(&self) -> bool {
        self.shown.is_empty()
            && self
                .nodes
                .values()
                .any(|phase| matches!(phase, Phase::Loading { .. }))
    }

    #[cfg(feature = "render")]
    pub(crate) fn reserve_array(&mut self, bytes: u64) -> Result<(), String> {
        if bytes > self.capacity().saturating_sub(self.resident) {
            return Err(format!(
                "Regional texture array needs {} bytes, budget allows {} bytes",
                u128::from(self.resident) + u128::from(bytes),
                self.budget.resident_bytes
            ));
        }
        self.charge(bytes);
        self.progressed = true;
        Ok(())
    }

    pub(super) fn required(&self, key: TileKey) -> bool {
        self.entry.contains(&key)
    }

    // A partial set of siblings leaves the rest of the branch uncovered.
    fn covered_below(&self, key: TileKey) -> bool {
        if self.shown.contains(&key) {
            return true;
        }
        let mask = self.record(key).children;
        key.level != 0 && mask != 0 && key.children(mask).all(|child| self.covered_below(child))
    }

    fn covered(&self, key: TileKey) -> bool {
        self.covered_below(key) || self.ancestor(key, |up| self.shown.contains(&up)).is_some()
    }

    fn uncovered(&self) -> Vec<TileKey> {
        // Fill visible holes at the minimum cut before asking for detail there.
        self.entry
            .union(&self.target)
            .copied()
            .filter(|&key| {
                !self.covered(key) && self.ancestor(key, |up| self.entry.contains(&up)).is_none()
            })
            .collect()
    }

    pub(crate) fn record(&self, key: TileKey) -> &RegionalTileRecord {
        &self.index.tiles[&key]
    }

    /// Hold a complete cover for a prospective projection in this generation.
    #[cfg(feature = "render")]
    pub(crate) fn prepare(
        &mut self,
        eye: [i64; 2],
        reach: u32,
        scale: impl Fn(&RegionalTileRecord) -> f64,
    ) {
        self.preparation = Some(
            Self::select(&self.index, eye, reach, false, self.bounded, scale)
                .into_iter()
                .collect(),
        );
        self.apply = false;
    }

    /// Release the prospective cover and its outstanding requests.
    pub(crate) fn cancel_preparation(&mut self) {
        self.preparation = None;
        self.apply = false;
    }

    fn exceeds(&self, key: TileKey) -> bool {
        !self.query_only
            && self.record(key).way_edge_error_blocks != 0
            && !self.pixels.get(&key).is_some_and(|&value| value <= 1.)
    }

    fn recovering(&self) -> bool {
        self.shown.iter().any(|&key| self.exceeds(key))
    }

    // A parent and child need not have the same height range. Verify each
    // intermediate replacement even when its parent was within one pixel.
    fn refinement(&self, key: TileKey) -> Vec<TileKey> {
        let mut out = Vec::new();
        for child in key.children(self.record(key).children) {
            if self.exceeds(child) {
                out.extend(self.refinement(child));
            } else if self.bounded {
                Self::clip(&self.index, child, &mut out);
            } else {
                out.push(child);
            }
        }
        out
    }

    /// The nearest tile above `key` that `is` accepts.
    fn ancestor(&self, mut key: TileKey, is: impl Fn(TileKey) -> bool) -> Option<TileKey> {
        while key.level < self.index.header.root_level {
            key = key.parent();
            if is(key) {
                return Some(key);
            }
        }
        None
    }

    /// The tiles whose readiness allows the next swap.
    fn wants(&self) -> HashSet<TileKey> {
        if self.shown.is_empty() {
            return if self.entry.is_empty() {
                self.roots.clone()
            } else {
                self.entry.clone()
            };
        }
        // Only the host can apply a view ahead of its cover. During recovery
        // keep each old tile until all its required children are ready.
        let recovering = self.recovering();
        if !recovering && let Some(keys) = &self.preparation {
            return keys.clone();
        }
        let mut keys: HashSet<_> = self.uncovered().into_iter().collect();
        for &key in &self.shown {
            if recovering && !self.exceeds(key) {
                continue;
            }
            if recovering || self.above.contains(&key) {
                keys.extend(self.refinement(key));
            } else if !self.target.contains(&key) {
                keys.extend(self.ancestor(key, |up| self.target.contains(&up)));
            }
        }
        // Staged detail from the previous view can fill the read queue. Until the
        // new cover arrives, keep only swaps at or above the minimum cut.
        if !recovering && !self.cover_present() {
            keys.retain(|&key| self.ancestor(key, |up| self.roots.contains(&up)).is_none());
        }
        keys
    }

    fn cover_present(&self) -> bool {
        self.ring.iter().all(|k| self.shown.contains(k))
            && self.entry.iter().all(|&key| self.covered(key))
    }

    pub(super) fn coverage(&self) -> std::collections::BTreeSet<TileKey> {
        self.target
            .iter()
            .chain(&self.shown)
            .chain(self.preparation.iter().flatten())
            .copied()
            .chain(self.wants())
            .filter(|&key| self.record(key).voxels.is_some())
            .collect()
    }

    fn is_ready(&self, key: TileKey) -> bool {
        matches!(
            self.nodes.get(&key),
            Some(Phase::Uploaded { ready: true, .. })
        )
    }

    fn set_shown(&mut self, key: TileKey, visible: bool, step: &mut RegionalStep) {
        self.clock += 1;
        if let Some(Phase::Uploaded { used, .. }) = self.nodes.get_mut(&key) {
            *used = self.clock;
        }
        if visible {
            self.shown.insert(key);
            step.show.push(key);
        } else {
            self.shown.remove(&key);
            step.hide.push(key);
        }
    }

    fn coarsen(&mut self, to: TileKey, step: &mut RegionalStep) {
        if self.record(to).children != 0 {
            for old in self.shown.clone() {
                if self.ancestor(old, |up| up == to).is_some() {
                    self.set_shown(old, false, step);
                }
            }
        }
        self.set_shown(to, true, step);
    }

    fn swap(&mut self, keep: &HashSet<TileKey>, step: &mut RegionalStep) {
        if self.shown.is_empty() {
            if !self.hold && keep.iter().all(|&key| self.is_ready(key)) {
                for &key in keep {
                    self.set_shown(key, true, step);
                }
            }
            return;
        }
        let recovering = self.recovering();
        if self.preparation.is_some() && !recovering {
            return;
        }
        // A changed minimum may need space occupied by stationary detail. Return
        // one branch to its pinned cover before evicting its children next step.
        if let Some(Blocked::Resident(missing, _)) = self.blocked
            && self.preparation.is_none()
            && self
                .ancestor(missing, |up| self.roots.contains(&up))
                .is_none()
            && let Some(root) = self.shown.iter().find_map(|&shown| {
                self.ancestor(shown, |up| self.roots.contains(&up) && self.is_ready(up))
            })
        {
            self.coarsen(root, step);
            return;
        }
        // A newly admitted parent cannot also leave in the same presentation.
        let previous: Vec<_> = self.shown().collect();
        if self.bounded {
            for &key in &previous {
                if !self.above.contains(&key)
                    && !self.target.contains(&key)
                    && self.ancestor(key, |p| self.target.contains(&p)).is_none()
                {
                    self.set_shown(key, false, step);
                }
            }
        }
        for key in self.uncovered() {
            if self.is_ready(key) {
                self.coarsen(key, step);
            }
        }
        for key in previous {
            if !self.shown.contains(&key) || (recovering && !self.exceeds(key)) {
                continue;
            }
            if recovering || self.above.contains(&key) {
                let children: Vec<_> = self.refinement(key);
                if children.iter().all(|&child| self.is_ready(child)) {
                    self.set_shown(key, false, step);
                    children
                        .into_iter()
                        .for_each(|c| self.set_shown(c, true, step));
                }
            } else if !self.target.contains(&key) {
                let up = self.ancestor(key, |up| self.target.contains(&up));
                let Some(to) = up.filter(|&to| self.is_ready(to)) else {
                    continue;
                };
                self.coarsen(to, step);
            }
        }
    }

    /// Forgets the read, result or upload of a tile; a failed one is remembered for its retry.
    fn drop_tile(&mut self, key: TileKey) {
        let Some(phase) = self.nodes.get_mut(&key) else {
            return;
        };
        match *phase {
            Phase::Failed(_) => return,
            Phase::Evicted { .. } => {
                self.nodes.remove(&key);
                return;
            }
            Phase::Loading {
                retry: Some(retry), ..
            } => *phase = Phase::Failed(retry),
            Phase::Loading { .. } | Phase::Loaded { .. } => {
                self.nodes.remove(&key);
            }
            Phase::Uploaded { resident, .. } => {
                *phase = Phase::Evicted { resident };
                self.free(resident);
            }
        }
        self.release.push(key);
    }

    /// A tile whose last load failed and that is not in memory.
    fn has_failed(&self, key: TileKey) -> bool {
        matches!(
            self.nodes.get(&key),
            Some(Phase::Failed(_) | Phase::Loading { retry: Some(_), .. })
        )
    }

    /// The wanted tiles as they take memory. Those that coarsen come first, as they free it; then
    /// the children of one tile stay together, so a tight budget completes one swap after another
    /// instead of holding parts of many. Children of which one failed cannot swap and come last,
    /// so they give their room up. True where a tile refines what is on screen.
    fn upload_order(&self) -> Vec<(bool, TileKey)> {
        let parent = |key| {
            self.ancestor(key, |up| self.shown.contains(&up))
                .or_else(|| self.ancestor(key, |_| true))
        };
        let mut nearest = HashMap::new();
        let mut blocked = HashSet::new();
        for (at, &key) in self.wanted.iter().enumerate() {
            nearest.entry(parent(key)).or_insert(at);
            if self.has_failed(key) {
                blocked.insert(parent(key));
            }
        }
        let ordinary = self.preparation.is_none() && !self.recovering();
        let on_screen = |key| {
            ordinary
                && self.ancestor(key, |up| self.shown.contains(&up)).is_some()
                && self.ancestor(key, |up| self.roots.contains(&up)).is_some()
        };
        let mut order: Vec<_> = self.wanted.iter().map(|&k| (on_screen(k), k)).collect();
        order.sort_by_key(|&(refines, key)| {
            let set = parent(key);
            (refines, blocked.contains(&set), nearest[&set])
        });
        order
    }

    fn pinned(&self, key: &TileKey) -> bool {
        self.roots.contains(key)
            || self.shown.contains(key)
            || self
                .preparation
                .as_ref()
                .is_some_and(|keys| keys.contains(key))
    }

    /// Releases one hidden tile: the unwanted one shown least recently, else the last of the
    /// wanted ones `behind` the tile that needs the room. False when there is none.
    fn evict(&mut self, keep: &HashSet<TileKey>, behind: &[(bool, TileKey)]) -> bool {
        let spare = |key: &TileKey, phase: &Phase| match phase {
            Phase::Uploaded { used, .. } if !self.pinned(key) => Some((*used, *key)),
            _ => None,
        };
        let victim = self
            .nodes
            .iter()
            .filter(|(key, _)| !keep.contains(key))
            .filter_map(|(key, phase)| spare(key, phase))
            .min()
            .or_else(|| {
                behind
                    .iter()
                    .rev()
                    .find_map(|(_, key)| spare(key, self.nodes.get(key)?))
            })
            .map(|(_, key)| key);
        if let Some(key) = victim {
            self.drop_tile(key);
        }
        victim.is_some()
    }

    fn make_room(
        &mut self,
        bytes: u64,
        reserve: bool,
        keep: &HashSet<TileKey>,
        behind: &[(bool, TileKey)],
    ) -> bool {
        let mut limit = self.capacity();
        if reserve {
            limit = Self::moving_limit(limit);
        }
        if bytes > limit {
            return false;
        }
        while self.resident > limit - bytes {
            if !self.evict(keep, behind) {
                return false;
            }
        }
        true
    }

    fn upload(&mut self, keep: &HashSet<TileKey>, flush: bool, step: &mut RegionalStep) {
        let mut bytes = 0;
        self.uploads = 0;
        let order = self.upload_order();
        for (at, &(refines, key)) in order.iter().enumerate() {
            let phase = self.nodes.get(&key).copied();
            let Some(Phase::Loaded { resident } | Phase::Evicted { resident }) = phase else {
                continue;
            };
            // Entry and still frames can drain several tiles, but no individual
            // transfer may exceed the limit, even during a drain.
            if resident > self.ceiling.upload_bytes {
                self.blocked = Some(Blocked::Upload(key, resident));
                return;
            }
            let full = self.uploads >= self.budget.uploads
                || resident > self.budget.upload_bytes.saturating_sub(bytes);
            if !flush && full {
                break;
            }
            let reserve = refines && self.moving;
            if !self.make_room(resident, reserve, keep, &order[at + 1..]) {
                if refines && self.margin {
                    self.margin = false;
                } else if !reserve {
                    self.blocked = Some(Blocked::Resident(
                        key,
                        u128::from(self.resident) + u128::from(resident),
                    ));
                }
                return;
            }
            if matches!(phase, Some(Phase::Evicted { .. })) {
                self.nodes.remove(&key);
                return;
            }
            self.clock += 1;
            self.nodes.insert(
                key,
                Phase::Uploaded {
                    resident,
                    ready: false,
                    used: self.clock,
                },
            );
            self.charge(resident);
            bytes += resident;
            self.uploaded_bytes = bytes;
            self.tile_upload_bytes += resident;
            self.uploads += 1;
            step.upload.push(key);
        }
    }

    /// One frame of work. `request_bytes` is what reading a tile costs, `rank` orders the wanted
    /// tiles, nearest first. `flush` lifts the upload bounds, for a still picture.
    pub fn step<R: PartialOrd>(
        &mut self,
        now: Duration,
        flush: bool,
        request_bytes: impl Fn(&RegionalTileRecord) -> u64,
        rank: impl Fn(&RegionalTileRecord) -> R,
    ) -> RegionalStep {
        let mut step = RegionalStep::default();
        self.blocked = None;
        if self.target.is_empty() {
            self.cancel_preparation();
            for key in self.shown.clone() {
                self.set_shown(key, false, &mut step);
            }
            for key in self.nodes.keys().copied().collect::<Vec<_>>() {
                self.drop_tile(key);
            }
            step.release = std::mem::take(&mut self.release);
            return step;
        }
        if self.apply {
            if let Some(staged) = self.preparation.take()
                && staged
                    .iter()
                    .all(|&key| !self.exceeds(key) && self.is_ready(key))
            {
                for key in self.shown.clone() {
                    if !staged.contains(&key) {
                        self.set_shown(key, false, &mut step);
                    }
                }
                for key in staged {
                    if !self.shown.contains(&key) {
                        self.set_shown(key, true, &mut step);
                    }
                }
            }
            self.cancel_preparation();
        }
        let keep = self.wants();
        let mut wanted: Vec<_> = keep.iter().map(|&k| (rank(self.record(k)), k)).collect();
        self.age.retain(|key, _| keep.contains(key));
        for &key in &keep {
            self.age.entry(key).or_insert(self.admissions);
        }
        // Only admission opportunities count. A turn does not reset a surviving request.
        let priority = |key: &TileKey| {
            let since = self.age[key];
            let overdue = self.admissions - since >= self.budget.requests as u64 * 2;
            (
                !self.ring.contains(key),
                !self.entry.contains(key),
                !overdue,
                if overdue { since } else { 0 },
            )
        };
        wanted.sort_by(|a, b| {
            priority(&a.1)
                .cmp(&priority(&b.1))
                .then_with(|| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal))
                .then(a.1.cmp(&b.1))
        });
        self.wanted = wanted.into_iter().map(|(_, key)| key).collect();
        let stale: Vec<_> = self
            .nodes
            .iter()
            .filter(|(key, node)| {
                // Release the old cover only on the step after its complete swap.
                !keep.contains(key)
                    && (!matches!(node, Phase::Uploaded { .. }) || !self.pinned(key))
            })
            .map(|(key, _)| *key)
            .collect();
        for key in stale {
            self.drop_tile(key);
        }
        self.upload(&keep, flush, &mut step);
        self.moving = false;
        self.swap(&keep, &mut step);
        // A pending swap may release its parent. Report only a stable obstruction.
        if matches!(self.blocked, Some(Blocked::Resident(..)))
            && (!step.show.is_empty()
                || self.wanted.iter().any(|k| {
                    matches!(
                        self.nodes.get(k),
                        None | Some(Phase::Loading { .. } | Phase::Uploaded { ready: false, .. })
                    )
                }))
        {
            self.blocked = None;
        }
        // The renderer's source dispatches the next queued read on completion, within
        // both limits. Queue the first cover by bytes so it need not wait for another frame.
        let queue_entry = flush && self.shown.is_empty() && !self.entry.is_empty();
        // Keep backpressure on reads while a paced upload queue drains.
        let mut pending = self.tile_stats();
        for &key in &self.wanted {
            let retry = match self.nodes.get(&key) {
                None => None,
                Some(Phase::Failed(retry)) if now >= retry.at => Some(*retry),
                _ => continue,
            };
            let size = request_bytes(self.record(key));
            let over = size
                > self
                    .budget
                    .request_bytes
                    .saturating_sub(pending.request_bytes)
                    .saturating_sub(pending.staging_bytes);
            if (!queue_entry && pending.loading >= self.budget.requests)
                || ((pending.loading > 0
                    || pending.staging_bytes > 0
                    || self.budget.request_bytes < self.ceiling.request_bytes)
                    && over)
            {
                break;
            }
            self.clock += 1;
            let ticket = self.clock;
            self.nodes.insert(
                key,
                Phase::Loading {
                    bytes: size,
                    ticket,
                    retry,
                },
            );
            pending.loading += 1;
            pending.request_bytes += size;
            self.admissions += 1;
            self.age.remove(&key);
            self.tile_requests += 1;
            step.request.push((key, ticket));
        }
        step.release = std::mem::take(&mut self.release);
        step
    }

    fn tile_stats(&self) -> RegionalStreamStats {
        let mut stats = RegionalStreamStats::default();
        for phase in self.nodes.values() {
            match phase {
                Phase::Loading { bytes, .. } => {
                    stats.loading += 1;
                    stats.request_bytes += bytes;
                }
                Phase::Loaded { resident } => stats.staging_bytes += resident,
                Phase::Uploaded { ready: true, .. } => stats.ready += 1,
                _ => {}
            }
        }
        stats
    }

    /// The result of a request: the bytes the tile will hold once uploaded, or why it failed.
    /// Returns false for a result that is no longer wanted.
    pub fn loaded(
        &mut self,
        now: Duration,
        (key, ticket): (TileKey, u64),
        result: Result<u64, String>,
    ) -> bool {
        let Some(phase) = self.nodes.get_mut(&key) else {
            return false;
        };
        let retry = match *phase {
            Phase::Loading {
                ticket: active,
                retry,
                ..
            } if active == ticket => retry,
            _ => return false,
        };
        *phase = match result {
            Ok(resident) => {
                self.progressed = true;
                Phase::Loaded { resident }
            }
            Err(message) => {
                let failures = retry.map_or(1, |r| r.failures + 1);
                let wait = RETRY_BASE * 2u32.saturating_pow(failures - 1);
                self.last_error = Some(message);
                Phase::Failed(Retry {
                    failures,
                    at: now + wait.min(RETRY_MAX),
                })
            }
        };
        true
    }

    /// The GPU has taken everything an uploaded tile draws.
    pub fn ready(&mut self, key: TileKey) {
        if let Some(Phase::Uploaded { ready, .. }) = self.nodes.get_mut(&key) {
            self.progressed |= !*ready;
            *ready = true;
        }
    }

    /// Reserves an interior before hidden refinements, without touching the visible cover.
    pub fn hold(&mut self, bytes: u64) -> bool {
        let order = self.upload_order();
        let keep = self.wanted.iter().copied().collect();
        let first = order.partition_point(|&(refines, _)| !refines);
        if !self.make_room(bytes, true, &keep, &order[first..]) {
            return false;
        }
        self.charge(bytes);
        true
    }

    /// Gives back what [`Self::hold`] took.
    pub fn free(&mut self, bytes: u64) {
        self.combined.fetch_sub(bytes, Relaxed);
        self.resident -= bytes;
    }

    /// The tiles on screen, in order.
    pub fn shown(&self) -> impl Iterator<Item = TileKey> + use<'_> {
        self.shown.iter().copied()
    }

    /// Whether a tile is on screen.
    pub fn is_shown(&self, key: TileKey) -> bool {
        self.shown.contains(&key)
    }

    pub(super) fn budget_error(&self) -> Option<String> {
        match self.blocked {
            Some(Blocked::Upload(key, needed)) => Some(format!(
                "Regional tile {key:?} needs {needed} bytes in one upload, budget allows {} bytes",
                self.budget.upload_bytes
            )),
            Some(Blocked::Resident(key, needed)) => Some(format!(
                "Regional tile {key:?} needs {needed} bytes resident, budget allows {} bytes",
                self.budget.resident_bytes
            )),
            None => None,
        }
    }

    /// What the stream holds.
    pub fn stats(&self) -> RegionalStreamStats {
        let errors = self
            .shown
            .iter()
            .filter_map(|key| self.pixels.get(key).copied());
        let max = errors.clone().fold(0., f64::max);
        let over = errors.filter(|&px| px > 1.).count();
        let failed = self.wanted.iter().filter(|&&k| self.has_failed(k)).count();
        let verified = self.projected && max.is_finite();
        RegionalStreamStats {
            way_error_pixels: verified.then_some(max),
            way_tiles_over_limit: over,
            ready_for_view: verified
                && !self.shown.is_empty()
                && self.cover_present()
                && over == 0
                && failed == 0
                && self.blocked.is_none(),
            prepared: self
                .preparation
                .as_ref()
                .is_some_and(|keys| keys.iter().all(|&k| self.is_ready(k))),
            budget_blocked: self.blocked.is_some(),
            settled: self.shown.len() == self.target.len()
                && self.shown.iter().all(|key| self.target.contains(key)),
            shown: self.shown.len(),
            failed,
            last_error: self.budget_error().or_else(|| self.last_error.clone()),
            resident_bytes: self.resident,
            uploads: self.uploads,
            tile_requests: self.tile_requests,
            tile_upload_bytes: self.tile_upload_bytes,
            ..self.tile_stats()
        }
    }
}
