use crate::*;
use ashfox_bevy_foundation::AssetKey;
use bevy::animation::graph::{AnimationGraph, AnimationGraphHandle, AnimationNodeIndex};
use bevy::platform::collections::{HashMap, HashSet};
use bevy::prelude::{Assets, Handle, Resource};
use std::sync::Arc;

#[derive(Clone, Debug)]
pub(crate) struct ClipMeta {
    pub(crate) mode: ClipMode,
    pub(crate) purpose: Option<MotionPurpose>,
    pub(crate) target_joints: Vec<String>,
    pub(crate) cues: Arc<[Arc<CueRecord>]>,
    pub(crate) travel: Option<Arc<TravelCurve>>,
}

/// Cache key identifying one immutable shared [`AnimationGraph`] instance.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GraphCacheKey {
    /// Rig archetype asset key.
    pub archetype: AssetKey,
    pub(crate) masks: Arc<[PoseMask]>,
    fingerprint: Arc<str>,
    clip_set: Arc<str>,
}

impl std::hash::Hash for GraphCacheKey {
    fn hash<H: std::hash::Hasher>(&self, state: &mut H) {
        self.fingerprint.hash(state)
    }
}

impl GraphCacheKey {
    pub(crate) fn unknown(&self) -> AnimationError {
        AnimationError::UnknownArchetype {
            archetype: self.archetype.as_str().to_owned(),
            clip_set: self.clip_set.to_string(),
        }
    }

    pub(crate) fn new(archetype: AssetKey, schema: &SkeletonSchema, pose: &evaluation::Rig) -> Self {
        let bytes = serde_json::to_vec(&(&pose.joints, &pose.clips, &schema.paint_masks)).unwrap();
        Self {
            archetype,
            masks: schema.masks.iter().map(|(m, _)| m.clone()).collect(),
            fingerprint: ashfox_bevy_foundation::assets::sha256_hex(&bytes).into(),
            clip_set: pose
                .clips
                .iter()
                .map(|c| c.name.as_str())
                .collect::<Vec<_>>()
                .join(", ")
                .into(),
        }
    }
}

/// Shared immutable animation graph metadata owned by [`AshfoxGraphCache`].
#[derive(Clone, Debug)]
pub struct SharedActorGraph {
    pub(crate) pose: Arc<evaluation::Rig>,
    /// Shared handle cloned across every actor using this archetype and clip set.
    pub handle: Handle<AnimationGraph>,
    /// Validated skeleton mask schema.
    pub schema: SkeletonSchema,
    nodes: HashMap<(ActorLayer, usize, usize), AnimationNodeIndex>,
    pub(crate) collapse: Vec<String>,
    clips: Vec<ClipMeta>,
    actions: HashMap<String, usize>,
    ref_count: usize,
}

impl SharedActorGraph {
    /// Read the same rig used for live playback without accessing a scene.
    pub fn rig(&self) -> &evaluation::Rig {
        &self.pose
    }

    /// Returns the number of live actors referencing this shared graph.
    pub fn ref_count(&self) -> usize {
        self.ref_count
    }

    /// Returns the graph node index for `(layer, clip_name, slot)`.
    pub fn node_index(
        &self,
        layer: ActorLayer,
        clip_name: &str,
        slot: usize,
    ) -> Option<AnimationNodeIndex> {
        let idx = *self.actions.get(clip_name)?;
        self.nodes.get(&(layer, idx, slot)).copied()
    }

    pub(crate) fn clip_index(&self, action: &str) -> Option<usize> {
        self.actions.get(action).copied()
    }

    pub(crate) fn resolve_action(&self, action: &str) -> Option<(usize, &str, f32, &ClipMeta)> {
        let idx = self.clip_index(action)?;
        let clip = &self.pose.clips[idx];
        Some((idx, clip.name.as_str(), clip.duration as f32, &self.clips[idx]))
    }

    pub(crate) fn node_for_index(
        &self,
        layer: ActorLayer,
        clip_index: usize,
        slot: usize,
    ) -> Option<AnimationNodeIndex> {
        self.nodes.get(&(layer, clip_index, slot)).copied()
    }
}

/// Resource owning one immutable `Handle<AnimationGraph>` per `(archetype, clip_set)`.
#[derive(Resource, Default)]
pub struct AshfoxGraphCache {
    graphs: HashMap<GraphCacheKey, SharedActorGraph>,
}

impl AshfoxGraphCache {
    /// Registers or reuses a shared graph and returns the key for spawning actors.
    pub fn register_archetype(
        &mut self,
        archetype: AssetKey,
        schema: SkeletonSchema,
        clips: Vec<ClipSpec>,
        graph_assets: &mut Assets<AnimationGraph>,
    ) -> Result<GraphCacheKey, AnimationError> {
        let mut pose =
            evaluation::Rig::from_joints(schema.joints.iter().map(|j| j.binding.id.clone()))
                .map_err(AnimationError::Binding)?;
        for (i, j) in schema.joints.iter().enumerate() {
            let joint = &mut pose.joints[i];
            joint.rest = j.rest;
            if let Some(parent) = &j.binding.parent_id {
                joint.parent = Some(
                    *pose
                        .bindings
                        .get(parent)
                        .filter(|&&p| p < i)
                        .ok_or_else(|| AnimationError::Binding("invalid parent order".into()))?,
                );
            }
        }
        for c in &clips {
            pose.clips.push(evaluation::Clip {
                name: c.id.clone(),
                extras: serde_json::Value::Null,
                duration: c.duration.into(),
                looping: c.mode == ClipMode::Loop,
                actions: c.actions.clone(),
                tracks: c.tracks.clone(),
                paint: vec![],
            });
        }
        let key = GraphCacheKey::new(archetype, &schema, &pose);
        self.register(key, || (schema, clips, Arc::new(pose)), graph_assets)
    }

    pub(crate) fn register(
        &mut self,
        key: GraphCacheKey,
        inputs: impl FnOnce() -> (SkeletonSchema, Vec<ClipSpec>, Arc<evaluation::Rig>),
        graph_assets: &mut Assets<AnimationGraph>,
    ) -> Result<GraphCacheKey, AnimationError> {
        if let Some((existing, _)) = self.graphs.get_key_value(&key) {
            return Ok(existing.clone());
        }
        let (schema, clips, pose) = inputs();
        debug_assert_eq!(pose.clips.len(), clips.len());
        let mut graph = AnimationGraph::new();
        let mut nodes = HashMap::new();
        let mut collapse = Vec::new();
        let mut clip_meta = Vec::with_capacity(clips.len());
        let mut clip_ids = HashSet::with_capacity(clips.len());
        let mut actions = HashMap::new();
        for (idx, clip) in clips.into_iter().enumerate() {
            if clip.actions.is_empty()
                || clip.id.is_empty()
                || !clip_ids.insert(pose.clips[idx].name.as_str())
            {
                return Err(AnimationError::Binding(format!("invalid clip {}", clip.id)));
            }
            for action in &clip.actions {
                if action.is_empty() || actions.insert(action.clone(), idx).is_some() {
                    return Err(AnimationError::Binding(format!("invalid action {action}")));
                }
            }
            if !clip.duration.is_finite()
                || clip.duration < 0.0
                || clip
                    .travel
                    .as_ref()
                    .is_some_and(|t| t.duration_seconds() as f32 != clip.duration)
            {
                return Err(AnimationError::InvalidDuration {
                    value: clip.duration,
                    layer: ActorLayer::FULL,
                });
            }
            for layer in schema.layers() {
                if !schema.applies_to_layer(layer, &clip.target_joints, None) {
                    continue;
                }
                for slot in 0..2 {
                    let node = graph.add_blend(1.0, graph.root);
                    nodes.insert((layer, idx, slot), node);
                }
            }
            if !clip.cues.is_empty()
                && (clip.duration <= 0.0
                    || clip.cues.iter().any(|c| !(0.0..=1.0).contains(&c.phase))
                    || !clip
                        .cues
                        .is_sorted_by(|a, b| (a.phase, a.edge) <= (b.phase, b.edge)))
            {
                return Err(AnimationError::Binding(format!(
                    "invalid cue timeline {}",
                    clip.id
                )));
            }
            if clip.purpose == Some(MotionPurpose::Collapse) {
                collapse.push(clip.actions[0].clone());
            }
            clip_meta.push(ClipMeta {
                mode: clip.mode,
                purpose: clip.purpose,
                target_joints: clip.target_joints,
                cues: clip.cues.into_iter().map(Arc::new).collect(),
                travel: clip.travel,
            });
        }
        drop(clip_ids);
        let handle = graph_assets.add(graph);
        self.graphs.insert(
            key.clone(),
            SharedActorGraph {
                pose,
                handle,
                schema,
                nodes,
                collapse,
                clips: clip_meta,
                actions,
                ref_count: 0,
            },
        );
        Ok(key)
    }

    /// Returns a shared graph entry by key.
    pub fn get(&self, key: &GraphCacheKey) -> Option<&SharedActorGraph> {
        self.graphs.get(key)
    }

    /// Increments the active actor count for `key` and returns its handle.
    pub fn acquire(
        &mut self,
        key: &GraphCacheKey,
    ) -> Result<Handle<AnimationGraph>, AnimationError> {
        let entry = self.graphs.get_mut(key).ok_or_else(|| key.unknown())?;
        entry.ref_count += 1;
        Ok(entry.handle.clone())
    }

    /// Decrements the active actor count for `key`.
    pub fn release(&mut self, key: &GraphCacheKey) {
        if let Some(entry) = self.graphs.get_mut(key) {
            entry.ref_count = entry.ref_count.saturating_sub(1);
        }
    }

    #[cfg(feature = "client")]
    pub(crate) fn remove_if_unused(&mut self, key: &GraphCacheKey) {
        if self.graphs.get(key).is_some_and(|g| g.ref_count == 0) {
            self.graphs.remove(key);
        }
    }

    /// Drops cached graphs with zero active actors, returning the number removed.
    pub fn release_unused(&mut self, graph_assets: &mut Assets<AnimationGraph>) -> usize {
        let drop_keys: Vec<GraphCacheKey> = self
            .graphs
            .iter()
            .filter(|(_, v)| v.ref_count == 0)
            .map(|(k, _)| k.clone())
            .collect();
        for key in &drop_keys {
            if let Some(entry) = self.graphs.remove(key) {
                graph_assets.remove(&entry.handle);
            }
        }
        drop_keys.len()
    }

    /// Returns true when no shared graphs are cached.
    pub fn is_empty(&self) -> bool {
        self.graphs.is_empty()
    }
}

/// Convenience helper returning the canonical `Handle<AnimationGraph>` component bundle
/// for spawning an actor attached to a cached shared graph.
pub fn shared_actor_graph_handle(
    cache: &mut AshfoxGraphCache,
    key: &GraphCacheKey,
) -> Result<AnimationGraphHandle, AnimationError> {
    cache.acquire(key).map(AnimationGraphHandle)
}
