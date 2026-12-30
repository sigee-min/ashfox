//! Request lifecycle tracking with separated owner lifetime and reload generations.
//!
//! [`AshfoxAssetTracker`] is the single owner of [`AshfoxAssetState`] and reload generation
//! numbers. [`AshfoxAssetRequest`] carries only an immutable `owner` lifetime token assigned
//! when the request claimed its key, so reloading a key advances its generation without breaking
//! state-scoped cleanup, and removing a superseded owner cannot cancel its replacement.

use crate::AssetKey;
use bevy::asset::{
    Asset, AssetEvent, AssetLoadFailedEvent, AssetPath, AssetServer, Handle, LoadState,
    RecursiveDependencyLoadState, UntypedAssetId, UntypedAssetLoadFailedEvent, UntypedHandle,
};
use bevy::ecs::component::Component;
use bevy::ecs::event::Event;
use bevy::ecs::lifecycle::Remove;
use bevy::ecs::message::MessageReader;
use bevy::ecs::observer::On;
use bevy::ecs::resource::Resource;
use bevy::ecs::system::{Commands, Query, Res, ResMut};
use bevy::platform::collections::{HashMap, HashSet};

/// Structured lifecycle state of a tracked asynchronous Ashfox asset request.
#[derive(Component, Debug, Clone, PartialEq, Eq)]
pub enum AshfoxAssetState {
    /// Load or reload is in flight for `generation`.
    Pending {
        /// Monotonic generation owned by [`AshfoxAssetTracker`].
        generation: u64,
    },
    /// Asset and all recursive dependencies loaded cleanly.
    Ready {
        /// Generation that reached ready state.
        generation: u64,
    },
    /// Load or dependency validation failed closed.
    Failed {
        /// Generation that failed.
        generation: u64,
        /// Structured diagnostic message.
        reason: String,
    },
    /// Request was explicitly cancelled or its owning entity exited.
    Cancelled {
        /// Generation that was cancelled.
        generation: u64,
    },
}

impl AshfoxAssetState {
    fn settled(generation: u64, result: Result<(), String>) -> Self {
        match result {
            Ok(()) => Self::Ready { generation },
            Err(reason) => Self::Failed { generation, reason },
        }
    }
}

/// Entity binding to a tracked asset request.
///
/// Carries only the immutable `owner` lifetime token; [`AshfoxAssetTracker`] is the sole
/// authority for reload generations and [`AshfoxAssetState`] (no stale `Pending(0)` component).
#[derive(Component, Debug, Clone)]
pub struct AshfoxAssetRequest<A: Asset> {
    /// Logical asset identifier.
    pub key: AssetKey,
    /// Active Bevy strong handle.
    pub handle: Handle<A>,
    /// Immutable owner lifetime token assigned by [`AshfoxAssetTracker::request`].
    pub owner: u64,
}

/// Observer [`Event`] triggered whenever a tracked asset transitions state.
#[derive(Event, Debug, Clone, PartialEq, Eq)]
pub struct AshfoxAssetStatusEvent {
    /// Logical asset identifier.
    pub key: AssetKey,
    /// Canonical asset path string.
    pub path: String,
    /// New structured state.
    pub state: AshfoxAssetState,
}

struct TrackedEntry {
    path: String,
    owner: u64,
    handle: Option<UntypedHandle>,
    state: AshfoxAssetState,
    reload_queued: bool,
}

/// Event-driven tracker for async manifest and regional generation requests with serialized concurrent reloads.
///
/// Reloads are coalesced behind any in-flight load on the same key so an older response can
/// never overwrite or settle a newer generation. Cached handles settle immediately on request
/// and emit their [`AshfoxAssetStatusEvent`] during the next [`crate::AshfoxSet::AssetSync`].
#[derive(Resource, Default)]
pub struct AshfoxAssetTracker {
    next_owner: u64,
    next_generation: u64,
    entries: HashMap<AssetKey, TrackedEntry>,
    by_id: HashMap<UntypedAssetId, Vec<AssetKey>>,
    pending: HashSet<AssetKey>,
    deferred_events: Vec<AshfoxAssetStatusEvent>,
}

impl AshfoxAssetTracker {
    fn alloc_owner(&mut self) -> u64 {
        self.next_owner = self.next_owner.wrapping_add(1);
        self.next_owner
    }

    fn alloc_generation(&mut self) -> u64 {
        self.next_generation = self.next_generation.wrapping_add(1);
        self.next_generation
    }

    fn detach_id(&mut self, id: UntypedAssetId, key: &AssetKey) {
        if let Some(keys) = self.by_id.get_mut(&id) {
            keys.retain(|k| k != key);
            if keys.is_empty() {
                self.by_id.remove(&id);
            }
        }
    }

    fn load_result(server: &AssetServer, id: UntypedAssetId) -> Option<Result<(), String>> {
        match server.get_recursive_dependency_load_state(id) {
            Some(RecursiveDependencyLoadState::Loaded) => Some(Ok(())),
            Some(RecursiveDependencyLoadState::Failed(err)) => Some(Err(err.to_string())),
            _ => match server.get_load_state(id) {
                Some(LoadState::Failed(err)) => Some(Err(err.to_string())),
                _ => None,
            },
        }
    }

    /// Starts (or replaces with a new owner lifetime and generation) an async typed load.
    ///
    /// Already-loaded or already-failed cached handles settle immediately without waiting for
    /// another Bevy [`AssetEvent`], and emit their status event in the next `AssetSync` pass.
    pub fn request<A: Asset>(
        &mut self,
        asset_server: &AssetServer,
        key: AssetKey,
        path: impl Into<AssetPath<'static>>,
    ) -> AshfoxAssetRequest<A> {
        let asset_path: AssetPath<'static> = path.into();
        let path_str = asset_path.to_string();
        let owner = self.alloc_owner();
        let generation = self.alloc_generation();
        if let Some(prev) = self.entries.get(&key)
            && let Some(ref h) = prev.handle
        {
            self.detach_id(h.id(), &key);
        }
        let handle = asset_server.load::<A>(asset_path);
        let id = handle.id().untyped();
        self.by_id.entry(id).or_default().push(key.clone());

        let state = match Self::load_result(asset_server, id) {
            Some(result) => {
                let settled = AshfoxAssetState::settled(generation, result);
                self.pending.remove(&key);
                self.deferred_events.push(AshfoxAssetStatusEvent {
                    key: key.clone(),
                    path: path_str.clone(),
                    state: settled.clone(),
                });
                settled
            }
            None => {
                self.pending.insert(key.clone());
                AshfoxAssetState::Pending { generation }
            }
        };

        self.entries.insert(
            key.clone(),
            TrackedEntry {
                path: path_str,
                owner,
                handle: Some(handle.clone().untyped()),
                state,
                reload_queued: false,
            },
        );
        AshfoxAssetRequest { key, handle, owner }
    }

    /// Triggers a reload of an active key, keeping its owner lifetime intact.
    ///
    /// If a load or reload is already in flight, queues a follow-up reload so the newest
    /// contents always run last and supersede earlier completions.
    pub fn reload(&mut self, asset_server: &AssetServer, key: &AssetKey) -> Option<u64> {
        let generation = self.alloc_generation();
        let entry = self.entries.get_mut(key)?;
        entry.handle.as_ref()?;
        entry.reload_queued = matches!(entry.state, AshfoxAssetState::Pending { .. });
        entry.state = AshfoxAssetState::Pending { generation };
        self.pending.insert(key.clone());
        if !entry.reload_queued {
            asset_server.reload(entry.path.clone());
        }
        Some(generation)
    }

    /// Cancels an active request, releasing its strong handle so late completions are ignored.
    pub fn cancel(&mut self, key: &AssetKey, commands: &mut Commands) -> bool {
        if self
            .entries
            .get(key)
            .is_none_or(|e| matches!(e.state, AshfoxAssetState::Cancelled { .. }))
        {
            return false;
        }
        let generation = self.alloc_generation();
        let Some(entry) = self.entries.get_mut(key) else {
            return false;
        };
        let old_id = entry.handle.take().map(|h| h.id());
        entry.state = AshfoxAssetState::Cancelled { generation };
        entry.reload_queued = false;
        self.pending.remove(key);
        let path = entry.path.clone();
        if let Some(id) = old_id {
            self.detach_id(id, key);
        }
        commands.trigger(AshfoxAssetStatusEvent {
            key: key.clone(),
            path,
            state: AshfoxAssetState::Cancelled { generation },
        });
        true
    }

    fn cancel_for_owner(&mut self, key: &AssetKey, owner: u64, commands: &mut Commands) -> bool {
        if self.entries.get(key).is_some_and(|e| e.owner == owner) {
            self.cancel(key, commands)
        } else {
            false
        }
    }

    /// Returns the current structured state of `key`, if tracked.
    pub fn state(&self, key: &AssetKey) -> Option<&AshfoxAssetState> {
        self.entries.get(key).map(|e| &e.state)
    }

    /// Returns the active strong handle for `key`, if not cancelled.
    pub fn handle<A: Asset>(&self, key: &AssetKey) -> Option<Handle<A>> {
        self.entries
            .get(key)?
            .handle
            .as_ref()?
            .clone()
            .try_typed::<A>()
            .ok()
    }

    fn complete(
        &mut self,
        id: UntypedAssetId,
        failure: Option<String>,
        server: &AssetServer,
        commands: &mut Commands,
    ) {
        let Some(keys) = self.by_id.get(&id) else {
            return;
        };
        for key in keys {
            let Some(entry) = self.entries.get_mut(key) else {
                continue;
            };
            let AshfoxAssetState::Pending { generation } = entry.state else {
                continue;
            };
            if std::mem::take(&mut entry.reload_queued) {
                server.reload(entry.path.clone());
                continue;
            }
            let Some(result) = failure
                .as_ref()
                .map(|reason| Err(reason.clone()))
                .or_else(|| Self::load_result(server, id))
            else {
                continue;
            };
            entry.state = AshfoxAssetState::settled(generation, result);
            self.pending.remove(key);
            commands.trigger(AshfoxAssetStatusEvent {
                key: key.clone(),
                path: entry.path.clone(),
                state: entry.state.clone(),
            });
        }
    }

    fn recheck_pending_failures(&mut self, server: &AssetServer, commands: &mut Commands) {
        let pending_ids: Vec<UntypedAssetId> = self
            .pending
            .iter()
            .filter_map(|key| self.entries.get(key)?.handle.as_ref().map(|h| h.id()))
            .collect();
        for id in pending_ids {
            if let Some(Err(reason)) = Self::load_result(server, id) {
                self.complete(id, Some(reason), server, commands);
            }
        }
    }
}

pub(super) fn flush_deferred_events(
    mut tracker: ResMut<AshfoxAssetTracker>,
    mut commands: Commands,
) {
    let events = std::mem::take(&mut tracker.deferred_events);
    for ev in events {
        if tracker
            .entries
            .get(&ev.key)
            .is_some_and(|e| e.state == ev.state)
        {
            commands.trigger(ev);
        }
    }
}

pub(super) fn sync_untyped_failures(
    mut failures: MessageReader<UntypedAssetLoadFailedEvent>,
    server: Res<AssetServer>,
    mut tracker: ResMut<AshfoxAssetTracker>,
    mut commands: Commands,
) {
    if failures.read().next().is_some() {
        tracker.recheck_pending_failures(&server, &mut commands);
    }
}

pub(super) fn sync_asset_events<A: Asset>(
    mut events: MessageReader<AssetEvent<A>>,
    mut failures: MessageReader<AssetLoadFailedEvent<A>>,
    server: Res<AssetServer>,
    mut tracker: ResMut<AshfoxAssetTracker>,
    mut commands: Commands,
) {
    for ev in events.read() {
        if let AssetEvent::LoadedWithDependencies { id } = ev {
            tracker.complete(id.untyped(), None, &server, &mut commands);
        }
    }
    for fail in failures.read() {
        tracker.complete(
            fail.id.untyped(),
            Some(fail.error.to_string()),
            &server,
            &mut commands,
        );
    }
}

pub(super) fn on_request_removed<A: Asset>(
    removed: On<Remove<AshfoxAssetRequest<A>>>,
    mut tracker: ResMut<AshfoxAssetTracker>,
    requests: Query<&AshfoxAssetRequest<A>>,
    mut commands: Commands,
) {
    let Ok(req) = requests.get(removed.entity) else {
        return;
    };
    tracker.cancel_for_owner(&req.key, req.owner, &mut commands);
}
