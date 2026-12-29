use crate::cues::{dispatch_cues, interrupted};
use crate::cursor::{LayerSlot, LayerStart, PaintPlayback};
use crate::pose;
use crate::schema::{check_non_negative, check_weight, select_travel};
use crate::*;
use bevy::animation::AnimationPlayer;
use bevy::ecs::lifecycle::Discard;
use bevy::prelude::{
    App, Commands, Component, DetectChangesMut, Entity, FixedUpdate, GlobalTransform,
    IntoScheduleConfigs, On, Query, Res, ResMut, SystemSet, Time, Transform, TransformHelper, With,
    Without,
};
use std::sync::Arc;

/// Per-entity masked actor animation controller paired with a shared `AnimationGraphHandle`.
#[derive(Component, Debug)]
#[require(Transform)]
pub struct AshfoxAnimationActor {
    pub(crate) frames: Vec<(Entity, evaluation::Mat4)>,
    pub(crate) paint: Option<Box<PaintPlayback>>,
    generation: u64,
    pub(crate) graph_key: GraphCacheKey,
    pub(crate) lifecycle: ActorLifecycleState,
    /// Slot 0 is `ActorLayer::FULL`; `1..` match `graph_key.masks`.
    pub(crate) slots: Vec<LayerSlot>,
    starts: Vec<(LayerStart, (u64, f64))>,
    delta: Option<LocalTravel>,
    pub(crate) observed: Vec<AshfoxAnimationCue>,
    /// Live pose inputs for this instance.
    pub controls: PoseControls,
    priority: i32,
    pub(crate) allow: LiveChannels,
}

impl AshfoxAnimationActor {
    /// Creates a new actor controller bound to `graph_key`.
    ///
    /// Call [`AshfoxGraphCache::acquire`] when spawning so handle lifetimes remain tracked.
    pub fn new(graph_key: GraphCacheKey) -> Self {
        let masks = graph_key.masks.len();
        Self {
            paint: None,
            frames: Vec::new(),
            starts: vec![(LayerStart::default(), (0, 0.0)); masks],
            slots: (0..=masks).map(|i| LayerSlot::new(ActorLayer(i))).collect(),
            graph_key,
            generation: 0,
            lifecycle: ActorLifecycleState::Alive,
            delta: None,
            observed: Vec::new(),
            controls: PoseControls::default(),
            priority: 0,
            allow: LiveChannels::default(),
        }
    }

    /// Returns the shared graph cache key bound to this actor.
    pub fn graph_key(&self) -> &GraphCacheKey {
        &self.graph_key
    }

    /// Returns the current lifecycle state.
    pub fn lifecycle_state(&self) -> ActorLifecycleState {
        self.lifecycle
    }

    fn clear_layer_effects(&mut self, layer: ActorLayer, clear_overlays: bool) {
        if layer == ActorLayer::FULL || self.slots[layer.0].cursor.travel.is_some() {
            self.delta = None;
        }
        if clear_overlays && layer == ActorLayer::FULL {
            self.controls.clear_overlays();
        }
    }

    pub(crate) fn mask_scale(&self, layer: ActorLayer) -> f32 {
        if layer == ActorLayer::FULL {
            1.
        } else {
            f32::from_bits(self.graph_key.masks[layer.0 - 1].weight) * (1. - self.full_override())
        }
    }

    fn full_override(&self) -> f32 {
        let (incoming, outgoing) = self.slots[0].contributions();
        (incoming + outgoing).clamp(0.0, 1.0)
    }

    fn sync_player_weights(&self, player: &mut AnimationPlayer) {
        for slot in &self.slots {
            slot.apply_player_state(player, self.mask_scale(slot.cursor.layer));
        }
    }

    /// Starts a regional action on the first layer covering every target. An initial offset
    /// skips past cues without replaying them. Subsequent strides retain their phase.
    pub fn follow(
        &mut self,
        previous: Option<&str>,
        (action, clip): (&str, &str),
        (phase, options): (f32, Option<&PlayOptions>),
        cache: &AshfoxGraphCache,
        player: &mut AnimationPlayer,
    ) -> Result<(), AnimationError> {
        if self.lifecycle != ActorLifecycleState::Alive {
            return Ok(());
        }
        let graph = cache
            .get(&self.graph_key)
            .ok_or_else(|| self.graph_key.unknown())?;
        let Some((_, _, _, meta)) = graph
            .resolve_action(action)
            .filter(|(_, id, _, _)| *id == clip)
        else {
            return Err(AnimationError::Binding(format!(
                "action '{action}' does not bind '{clip}'"
            )));
        };
        let layer = graph
            .schema
            .automatic_layer(&meta.target_joints)
            .ok_or_else(|| AnimationError::Binding(format!("unbound joints in '{action}'")))?;
        if let Some(old) = previous {
            for other in graph.schema.layers() {
                if other != layer && self.slots[other.0].clip_name.as_deref() == Some(old) {
                    self.stop_layer(other, 0., player)?;
                }
            }
        }
        let offset = ((previous.is_none() || options.is_some()) && phase.is_finite() && phase > 0.)
            .then_some(phase);
        self.start_clip(
            action,
            PlayOptions {
                layer,
                ..options.cloned().unwrap_or_default()
            },
            cache,
            player,
            offset,
        )
    }

    /// Current atlas choice. Incoming STEP samples have exclusive ownership
    /// of their slots from the start of a transition.
    pub fn paint_word(&self) -> Option<u32> {
        let p = self.paint.as_ref()?;
        let mut word = p.initial();
        for slot in self.slots[1..].iter().chain([&self.slots[0]]) {
            if slot.active_node.is_some() && slot.weight > 0. {
                word = p.select(&slot.cursor, word);
            }
        }
        Some(word)
    }

    /// Resume a single regional action on the existing graph without replaying its boundary.
    pub fn resume_action(
        &mut self,
        action: &str,
        mut cursor: PlaybackCursor,
        player: &mut AnimationPlayer,
    ) {
        let layer = cursor.layer;
        let slot = &self.slots[layer.0];
        if slot.clip_name.as_deref() != Some(action) || slot.cursor.clip_id != cursor.clip_id {
            return;
        }
        // A batch already dispatched these opens. Restore ownership silently
        // so the individual can close them even if interrupted on its first tick.
        if cursor.owns_cues {
            cursor.owns_cues = false;
            cursor.deliver(Some(cursor.position()), true);
            self.observed.append(&mut cursor.pending);
        }
        self.paint = cursor.paint.take();
        self.delta = cursor.take_travel();
        self.generation = cursor.generation;
        self.slots[layer.0].cursor = cursor;
        self.sync_player_weights(player);
    }

    /// Move the sole unblended action out before retiring the graph. Its open
    /// windows now belong to the batch, so graph removal must not close them.
    pub fn crowd_cursor(&mut self, action: &str) -> Option<PlaybackCursor> {
        if self.lifecycle != ActorLifecycleState::Alive || self.controls.grip {
            return None;
        }
        let mut active = self
            .slots
            .iter()
            .filter(|s| s.active_node.is_some() || s.outgoing_node.is_some());
        let s = active.next()?;
        if active.next().is_some()
            || s.clip_name.as_deref() != Some(action)
            || s.outgoing_node.is_some()
            || s.cursor.individual
            || !s.cursor.pending.is_empty()
            || s.weight != 1.
            || s.weight_to != 1.
            || s.stop_when_weight_zero
        {
            return None;
        }
        let layer = s.cursor.layer;
        drop(active);
        self.observed.clear();
        let slot = &mut self.slots[layer.0];
        slot.clip_name = None;
        let mut cursor = std::mem::replace(
            &mut slot.cursor,
            PlaybackCursor {
                layer,
                ..Default::default()
            },
        );
        cursor.paint = self.paint.take();
        cursor.delta = self.delta.take();
        Some(cursor)
    }

    /// Validates inputs fail-closed before starting or crossfading `clip_name` on `opts.layer`.
    pub fn play(
        &mut self,
        clip_name: &str,
        opts: PlayOptions,
        cache: &AshfoxGraphCache,
        player: &mut AnimationPlayer,
    ) -> Result<(), AnimationError> {
        if self.lifecycle != ActorLifecycleState::Alive {
            return Err(AnimationError::InvalidState {
                state: self.lifecycle,
            });
        }
        self.start_clip(clip_name, opts, cache, player, None)
    }

    fn start_clip(
        &mut self,
        clip_name: &str,
        opts: PlayOptions,
        cache: &AshfoxGraphCache,
        player: &mut AnimationPlayer,
        offset: Option<f32>,
    ) -> Result<(), AnimationError> {
        let layer = opts.layer;
        check_non_negative(opts.transition_duration, layer)?;
        if !opts.time_scale.is_finite() || opts.time_scale <= 0.0 {
            return Err(AnimationError::InvalidTimeScale {
                value: opts.time_scale,
                layer,
            });
        }
        check_weight(opts.weight, layer)?;
        let graph = cache
            .get(&self.graph_key)
            .ok_or_else(|| self.graph_key.unknown())?;
        let (clip_idx, id, duration, meta) =
            graph
                .resolve_action(clip_name)
                .ok_or_else(|| AnimationError::MissingClip {
                    clip: clip_name.to_owned(),
                    layer,
                })?;
        graph.schema.validate_clip_targets(
            clip_name,
            &meta.target_joints,
            layer,
            opts.mask.as_deref(),
        )?;
        let travel = select_travel(
            opts.extract_travel,
            &meta.travel,
            "Extraction requires an authored travel curve",
        )?;
        if layer == ActorLayer::FULL
            && self.slots[0].owns_full_body()
            && opts.priority < self.priority
        {
            return Ok(());
        }
        let mode = opts.clip_mode(meta.mode);
        let looping = mode == ClipMode::Loop;
        let purpose = opts.purpose.or(meta.purpose);
        let slot_ref = &self.slots[layer.0];
        let should_phase_match = opts.phase_match
            && slot_ref.active_node.is_some()
            && slot_ref.cursor.mode == ClipMode::Loop
            && looping
            && slot_ref.cursor.duration > 0.0
            && duration > 0.0
            && !slot_ref.stop_when_weight_zero
            && slot_ref.purpose.is_some_and(MotionPurpose::is_stride)
            && purpose.is_some_and(MotionPurpose::is_stride);
        let (cycle, next_time) = if let Some(time) = offset {
            mode.offset(time, duration, layer)?
        } else if should_phase_match {
            (
                0,
                (slot_ref.cursor.time / f64::from(slot_ref.cursor.duration) * f64::from(duration))
                    as f32,
            )
        } else {
            (0, 0.0)
        };
        let crossfade = opts.transition_duration > 0.0 && slot_ref.active_node.is_some();
        let next_slot_index = if crossfade {
            1 - slot_ref.slot_index
        } else {
            slot_ref.slot_index
        };
        let node = graph
            .node_for_index(layer, clip_idx, next_slot_index)
            .ok_or_else(|| AnimationError::MissingClip {
                clip: clip_name.to_owned(),
                layer,
            })?;

        let clear_overlays = self.slots[layer.0].active_node.is_some();
        if layer == ActorLayer::FULL {
            self.priority = opts.priority;
            self.allow.clone_from(&opts.allow);
        }
        self.clear_layer_effects(layer, clear_overlays);
        self.generation += 1;
        let generation = self.generation;
        let owns = if layer == ActorLayer::FULL {
            opts.weight > 0.
        } else {
            !self.slots[0].owns_full_body()
        };
        if owns && layer == ActorLayer::FULL {
            for slot in &mut self.slots[1..] {
                slot.cursor.interrupt();
            }
        }

        let paint_mask = graph.schema.paint_mask(layer, opts.mask.as_deref());
        let slot = &mut self.slots[layer.0];
        slot.begin_transition(crossfade, opts.transition_duration, opts.weight, player);
        slot.activate_node(
            node,
            next_slot_index,
            looping,
            opts.time_scale,
            next_time,
            player,
        );
        slot.cursor.interrupt();
        slot.seeked = false;
        slot.clip_name = Some(clip_name.to_owned());
        slot.purpose = purpose;
        slot.cursor.cues = meta.cues.clone();
        slot.cursor.individual = opts.mask.is_some() || opts.allow.grip;
        slot.cursor.paint_mask = paint_mask;
        slot.selection = opts.mask;
        slot.cursor.pending.reserve(slot.cursor.cues.len());
        slot.cursor.duration = duration.max(0.0);
        slot.cursor.clip_id = Arc::from(id);
        slot.cursor
            .configure_play(mode, opts.time_scale, cycle, next_time, generation, travel);
        if owns {
            slot.cursor.deliver(
                Some(slot.cursor.position()),
                should_phase_match || offset.is_some(),
            );
        }
        self.sync_player_weights(player);
        Ok(())
    }

    /// Sets an independent layer weight (with optional fade duration) without stopping other layers.
    pub fn set_layer_weight(
        &mut self,
        layer: ActorLayer,
        weight: f32,
        transition_duration: f32,
        player: &mut AnimationPlayer,
    ) -> Result<(), AnimationError> {
        check_non_negative(transition_duration, layer)?;
        check_weight(weight, layer)?;
        self.slots[layer.0].set_weight_target(weight, transition_duration, false);
        self.sync_player_weights(player);
        Ok(())
    }

    /// Stops or fades out one layer without affecting the others.
    pub fn stop_layer(
        &mut self,
        layer: ActorLayer,
        transition_duration: f32,
        player: &mut AnimationPlayer,
    ) -> Result<(), AnimationError> {
        check_non_negative(transition_duration, layer)?;
        self.clear_layer_effects(layer, true);
        let slot = &mut self.slots[layer.0];
        slot.cursor.interrupt();
        if transition_duration == 0.0 {
            slot.clear(player);
        } else {
            slot.set_weight_target(0.0, transition_duration, true);
        }
        self.sync_player_weights(player);
        Ok(())
    }

    /// Exact local seconds, loop and number of delivered boundaries in this loop.
    /// Read after fixed dispatch. An absent or unsettled action has no cut.
    pub fn action_position(&self) -> Option<(f64, u64, usize)> {
        let full = &self.slots[0];
        let c = &full.cursor;
        (full.active_node.is_some() && c.pending.is_empty() && c.owns_cues).then(|| {
            (
                c.time,
                c.cycle,
                c.cues.partition_point(|e| e.phase <= c.position().1),
            )
        })
    }

    /// On a freshly played full action, replace entry cues with the windows
    /// owned at the saved cut. Returns the new local play generation.
    pub fn resume_position(
        &mut self,
        (time, cycle, consumed): (f64, u64, usize),
        player: &mut AnimationPlayer,
    ) -> Option<u64> {
        let full = &mut self.slots[0];
        let c = &mut full.cursor;
        let duration = f64::from(c.duration);
        if full.active_node.is_none()
            || !c.owns_cues
            || !(0.0..=duration).contains(&time)
            || duration == 0.
            || (c.mode != ClipMode::Loop && cycle != 0)
            || (c.mode == ClipMode::Loop && time == duration)
            || c.cues.partition_point(|e| e.phase <= time / duration) != consumed
        {
            return None;
        }
        c.time = time;
        c.cycle = cycle;
        c.pending.clear();
        c.owns_cues = false;
        c.deliver(Some(c.position()), true);
        self.observed.retain(|e| e.layer != ActorLayer::FULL);
        self.observed.append(&mut c.pending);
        self.delta = None;
        let generation = c.generation;
        self.sync_player_weights(player);
        Some(generation)
    }

    /// Seek in seconds, reconciling active windows without replaying points.
    pub fn seek_layer(
        &mut self,
        layer: ActorLayer,
        seconds: f32,
        player: &mut AnimationPlayer,
    ) -> Result<(), AnimationError> {
        check_non_negative(seconds, layer)?;
        let slot = &mut self.slots[layer.0];
        if slot.active_node.is_none() || slot.cursor.duration <= 0. {
            return Ok(());
        }
        let (cycle, time) = slot
            .cursor
            .mode
            .offset(seconds, slot.cursor.duration, layer)?;
        if slot.cursor.owns_cues {
            slot.seeked = true;
            slot.cursor.deliver(
                Some((cycle, f64::from(time) / f64::from(slot.cursor.duration))),
                true,
            );
        }
        slot.cursor.cycle = cycle;
        slot.cursor.time = f64::from(time);
        if let Some(p) = &mut self.paint
            && let Some(a) = &mut p.ambient
        {
            a.time = p.offset;
            a.cycle = 0;
            p.advance(seconds);
        }
        self.clear_layer_effects(layer, false);
        self.sync_player_weights(player);
        Ok(())
    }

    pub(crate) fn has_seek(&self) -> bool {
        self.slots.iter().any(|slot| slot.seeked)
    }

    // A callback can seek before the remaining crossings reach observers. Reconcile
    // against delivered windows, not the interval end already reached by the clock.
    pub(crate) fn reconcile_seeks(&mut self, id: Entity, queue: &mut Vec<AshfoxAnimationCue>) {
        let (full, layers) = self.slots.split_first_mut().unwrap();
        for slot in layers.iter_mut().chain([full]) {
            if !std::mem::take(&mut slot.seeked) || !slot.cursor.owns_cues {
                continue;
            }
            let c = &mut slot.cursor;
            let generation = c.generation;
            let layer = c.layer;
            queue.retain(|e| e.instance != id || e.layer != layer || e.generation != generation);
            c.pending.retain(|e| e.generation != generation);
            let begin = queue.len();
            c.owns_cues = false;
            c.deliver(Some(c.position()), true);
            for open in self
                .observed
                .iter()
                .filter(|e| e.layer == layer && e.generation == generation)
            {
                if let Some(i) = c
                    .pending
                    .iter()
                    .position(|e| e.same_window(generation, open.cue.cycle, &open.event_id))
                {
                    c.pending.remove(i);
                } else {
                    let mut close = open.clone();
                    close.target = None;
                    close.cue.edge = CueEdge::Close;
                    close.reason = Some(CueReason::Seek);
                    close.phase = c.position().1;
                    close.time = c.seconds();
                    queue.push(close);
                }
            }
            c.flush(id, queue);
            queue[begin..].reverse();
        }
    }

    /// Stop all layers, closing owned windows once.
    pub fn stop(&mut self, player: &mut AnimationPlayer) {
        self.controls.clear_overlays();
        self.delta = None;
        for slot in &mut self.slots {
            slot.clear(player);
        }
    }

    /// Transitions into `Dying`, clears partial layers, and starts the death clip on `Full`.
    pub fn die(
        &mut self,
        clip_name: Option<&str>,
        transition_duration: f32,
        cache: &AshfoxGraphCache,
        player: &mut AnimationPlayer,
    ) -> Result<(), AnimationError> {
        if self.lifecycle != ActorLifecycleState::Alive {
            return Ok(());
        }
        check_non_negative(transition_duration, ActorLayer::FULL)?;
        let name = match (
            clip_name,
            cache.get(&self.graph_key).map(|g| g.collapse.as_slice()),
        ) {
            (Some(action), _) => Some(action),
            (None, Some([action])) => Some(action.as_str()),
            (None, None | Some([])) => None,
            _ => return Err(AnimationError::Binding("Specify a collapse action".into())),
        };
        if let Some(name) = name {
            self.start_clip(
                name,
                PlayOptions {
                    layer: ActorLayer::FULL,
                    looping: Some(false),
                    priority: i32::MAX,
                    transition_duration,
                    ..PlayOptions::default()
                },
                cache,
                player,
                None,
            )?;
            self.lifecycle = ActorLifecycleState::Dying;
        } else {
            self.slots[0].clear(player);
            self.lifecycle = ActorLifecycleState::Dead;
        }
        self.controls.clear_overlays();
        self.delta = None;
        for slot in &mut self.slots[1..] {
            slot.clear(player);
        }
        Ok(())
    }

    /// Returns a snapshot of `layer`'s clock, clip, fade, and effective weight state.
    pub fn layer_state(&self, layer: ActorLayer) -> LayerState {
        let slot = &self.slots[layer.0];
        let scale = self.mask_scale(layer);
        let (incoming, _) = slot.contributions();
        LayerState {
            layer,
            clip: slot.clip_name.clone(),
            outgoing_clip: slot.outgoing_name.clone(),
            time: slot.cursor.time as f32,
            duration: slot.cursor.duration,
            cycle: slot.cursor.cycle,
            looping: slot.cursor.mode == ClipMode::Loop,
            time_scale: slot.cursor.time_scale,
            weight: slot.weight,
            effective_weight: incoming * scale,
            fade_elapsed: slot.fade_ramp.elapsed,
            fade_duration: slot.fade_ramp.duration,
            cue_authority: CueAuthority::Incoming,
        }
    }

    /// Consume this tick's displacement once. Discard it when teleporting.
    pub fn take_travel(&mut self) -> Option<LocalTravel> {
        self.delta.take()
    }

    /// Advance a manually driven simulation, appending to caller-owned storage.
    /// The plugin already advances actors paired with an animation player.
    pub fn advance(
        &mut self,
        entity: Entity,
        dt: f32,
        player: &mut AnimationPlayer,
        out: &mut Vec<AshfoxAnimationCue>,
    ) {
        let (full_slot, layers) = self.slots.split_first_mut().unwrap();
        for slot in layers.iter_mut().chain([&mut *full_slot]) {
            slot.seeked = false;
            slot.cursor.flush(entity, out);
        }
        if !dt.is_finite() || dt <= 0.0 || self.lifecycle == ActorLifecycleState::Dead {
            return;
        }
        let Some(full) = full_slot.cursor.next(dt) else {
            return;
        };
        for (slot, entry) in layers.iter().zip(&mut self.starts) {
            let Some(next) = slot.cursor.next(dt) else {
                return;
            };
            *entry = (slot.cursor.start(), next);
        }
        if let Some(p) = &mut self.paint {
            p.advance(dt);
        }
        full_slot.advance_fade(dt, player);
        let owns = full_slot.owns_full_body();
        full_slot.cursor.collect(full, owns);
        full_slot.cursor.flush(entity, out);
        let mut delta = full_slot.cursor.take_travel().filter(|_| owns);
        let begin = out.len();
        for (i, slot) in layers.iter_mut().enumerate() {
            let (start, next) = self.starts[i];
            slot.advance_fade(dt, player);
            let active = !owns && !slot.stop_when_weight_zero;
            slot.cursor.collect(next, active);
            if let Some(d) = slot.cursor.take_travel()
                && active
                && slot.weight > 0.
            {
                delta = Some(d)
            }
            for mut cue in slot.cursor.pending.drain(..) {
                cue.instance = entity;
                let t = start.time(&cue);
                let index =
                    out[begin..].partition_point(|c| self.starts[c.layer.0 - 1].0.time(c) <= t);
                out.insert(begin + index, cue);
            }
        }
        if let Some(d) = delta {
            LocalTravel::accumulate(&mut self.delta, d);
        }
        self.sync_player_weights(player);

        let full_slot = &self.slots[0];
        if self.lifecycle == ActorLifecycleState::Dying
            && (full_slot.active_node.is_none()
                || (full_slot.cursor.duration > 0.0
                    && full_slot.cursor.time >= f64::from(full_slot.cursor.duration)))
        {
            self.lifecycle = ActorLifecycleState::Dead;
        }
    }

    /// Advance into the shared native dispatch queue without a second cursor.
    pub fn advance_fixed(
        &mut self,
        id: Entity,
        dt: f32,
        player: &mut AnimationPlayer,
        queue: &mut PendingCues,
    ) -> bool {
        self.advance(id, dt, player, &mut queue.0);
        let full = &self.slots[0];
        full.active_node.is_some()
            && full.cursor.mode == ClipMode::Once
            && full.cursor.time >= f64::from(full.cursor.duration)
    }

    /// Close observed effects while retaining the authored cursor for re-entry.
    pub fn suspend(&mut self, id: Entity) -> impl Iterator<Item = AshfoxAnimationCue> + '_ {
        let full = &self.slots[0].cursor;
        self.observed.drain(..).map(move |cue| {
            let mut cue = interrupted(cue, id);
            if cue.layer == ActorLayer::FULL && full.duration > 0. {
                cue.time = full.time as f32;
                cue.phase = full.time / f64::from(full.duration);
            }
            cue
        })
    }
}

/// The gameplay schedule owns this clock, including on suspended instances.
#[derive(Component, Default)]
pub struct FixedActor;

/// Sample the paused graph, live controls and hierarchy after fixed movement.
#[derive(SystemSet, Debug, Clone, PartialEq, Eq, Hash)]
pub struct FixedPose;

/// Publish queued player crossings after fixed collision.
#[derive(SystemSet, Debug, Clone, PartialEq, Eq, Hash)]
pub struct FixedCues;

type FrameRoot = (
    Entity,
    Option<&'static AshfoxSocketMap>,
    Option<&'static AshfoxAnimationActor>,
);

// Full-scene propagation belongs to PostUpdate. Resolve only gameplay frames
// during catch-up, including equipment attached below another animated root.
fn fixed_frames(
    roots: Query<FrameRoot, With<FixedActor>>,
    helper: TransformHelper,
    mut globals: Query<&mut GlobalTransform>,
) {
    let mut write = |id, frame| {
        if let Ok(mut current) = globals.get_mut(id) {
            current.set_if_neq(frame);
        }
    };
    for (id, map, actor) in &roots {
        let Ok(root) = helper.compute_global_transform(id) else {
            continue;
        };
        write(id, root);
        if let Some(actor) = actor.filter(|a| !a.frames.is_empty()) {
            for &(node, matrix) in &actor.frames {
                write(node, root * GlobalTransform::from(matrix));
            }
        } else if let Some(map) = map {
            for &node in map.joints.values().chain(map.sockets.values()) {
                if let Ok(frame) = helper.compute_global_transform(node) {
                    write(node, frame)
                }
            }
        }
    }
}

/// Register the fixed pose and dispatch sets on a gameplay app with TransformPlugin.
pub fn install_fixed(app: &mut App) {
    app.add_systems(
        FixedUpdate,
        (pose::sample::<true>, fixed_frames)
            .chain()
            .in_set(FixedPose)
            .run_if(|actors: Query<(), With<FixedActor>>| !actors.is_empty()),
    )
    .add_systems(FixedUpdate, dispatch_cues.in_set(FixedCues));
}

pub(crate) fn sync_actor_animations(
    time: Res<Time>,
    mut pending: ResMut<PendingCues>,
    mut actors: Query<
        (
            Entity,
            &mut AshfoxAnimationActor,
            &mut AnimationPlayer,
            Option<&mut CrowdMember>,
        ),
        Without<FixedActor>,
    >,
) {
    for (entity, mut actor, mut player, member) in &mut actors {
        actor.advance(entity, time.delta_secs(), &mut player, &mut pending.0);
        if let Some(mut member) = member
            && let Some(delta) = actor.take_travel()
        {
            member.accumulate(delta);
        }
    }
}

pub(crate) fn on_actor_removed(
    removed: On<Discard<AshfoxAnimationActor>>,
    mut commands: Commands,
    mut pending: ResMut<PendingCues>,
    actors: Query<&AshfoxAnimationActor>,
    #[cfg(feature = "client")] scenes: Query<(), With<crate::gltf::ActorScene>>,
    mut cache: ResMut<AshfoxGraphCache>,
) {
    if let Ok(actor) = actors.get(removed.entity) {
        pending.clear_actor(removed.entity);
        for cue in &actor.observed {
            commands.trigger(interrupted(cue.clone(), removed.entity));
        }
        cache.release(actor.graph_key());
        #[cfg(feature = "client")]
        if scenes.contains(removed.entity) {
            cache.remove_if_unused(actor.graph_key());
        }
    }
}
