use crate::cues::crossings;
use crate::*;
use bevy::animation::{AnimationPlayer, RepeatAnimation, graph::AnimationNodeIndex};
use bevy::ecs::{component::Component, entity::Entity};
use bevy::platform::collections::HashMap;
use serde::Deserialize;
use std::sync::Arc;

const MAX_LOOP_WRAPS: u64 = 1_000_000;

#[derive(Clone, Debug, Deserialize)]
pub(crate) struct PaintChoice {
    pub(crate) mask: u32,
    pub(crate) value: u32,
}

pub(crate) type PaintTracks = HashMap<String, Vec<(PaintChoice, Vec<(f32, bool)>)>>;

#[derive(Clone, Debug)]
pub(crate) struct PaintPlayback {
    pub(crate) tracks: Arc<PaintTracks>,
    pub(crate) ambient: Option<PlaybackCursor>,
    pub(crate) offset: f64,
}

impl PaintPlayback {
    pub(crate) fn advance(&mut self, dt: f32) {
        if let Some(a) = &mut self.ambient
            && let Some((cycle, time)) = a.next(dt)
        {
            a.cycle = cycle;
            a.time = time;
        }
    }

    pub(crate) fn select(&self, cursor: &PlaybackCursor, mut word: u32) -> u32 {
        if let Some(tracks) = self.tracks.get(cursor.clip_id.as_ref()) {
            for (choice, keys) in tracks {
                if choice.mask & cursor.paint_mask == 0 {
                    continue;
                }
                let end = keys.partition_point(|(t, _)| *t <= cursor.seconds());
                if end > 0 && keys[end - 1].1 {
                    word = (word & !choice.mask) | choice.value;
                }
            }
        }
        word
    }

    pub(crate) fn initial(&self) -> u32 {
        self.ambient.as_ref().map_or(0, |a| self.select(a, 0))
    }
}

/// Portable action clock shared by graph and crowd playback.
#[derive(Clone, Debug)]
pub struct PlaybackCursor {
    pub(crate) paint: Option<Box<PaintPlayback>>,
    pub(crate) paint_mask: u32,
    pub(crate) layer: ActorLayer,
    pub(crate) cues: Arc<[Arc<CueRecord>]>,
    pub(crate) clip_id: Arc<str>,
    pub(crate) generation: u64,
    pub(crate) pending: Vec<AshfoxAnimationCue>,
    pub(crate) time: f64,
    pub(crate) duration: f32,
    pub(crate) cycle: u64,
    pub(crate) mode: ClipMode,
    pub(crate) time_scale: f32,
    pub(crate) owns_cues: bool,
    pub(crate) travel: Option<Arc<TravelCurve>>,
    pub(crate) delta: Option<LocalTravel>,
    pub(crate) individual: bool,
}

impl Default for PlaybackCursor {
    fn default() -> Self {
        Self {
            paint: None,
            paint_mask: u32::MAX,
            layer: ActorLayer::FULL,
            cues: Arc::default(),
            clip_id: Arc::default(),
            generation: 0,
            pending: Vec::new(),
            time: 0.0,
            duration: 0.0,
            cycle: 0,
            mode: ClipMode::Once,
            time_scale: 1.0,
            owns_cues: false,
            travel: None,
            delta: None,
            individual: false,
        }
    }
}

impl PlaybackCursor {
    /// Consume any outstanding motion, including motion from the previous representation.
    pub fn take_travel(&mut self) -> Option<LocalTravel> {
        self.delta.take()
    }

    /// Number of complete cycles before the current sample.
    pub fn cycle(&self) -> u64 {
        self.cycle
    }

    /// Packed atlas selection for the native instance buffer.
    pub fn paint_word(&self) -> u32 {
        self.paint
            .as_ref()
            .map_or(0, |p| p.select(self, p.initial()))
    }

    /// Advance a detached action without instantiating a graph or evaluating joints.
    pub fn advance(&mut self, entity: Entity, dt: f32, out: &mut Vec<AshfoxAnimationCue>) {
        if dt > 0.
            && dt.is_finite()
            && let Some(next) = self.next(dt)
        {
            if let Some(p) = &mut self.paint {
                p.advance(dt);
            }
            self.collect(next, true);
            self.flush(entity, out);
        }
    }

    /// Close outstanding windows when removing a crowd member.
    pub fn cancel(mut self, entity: Entity, out: &mut Vec<AshfoxAnimationCue>) {
        self.interrupt();
        self.flush(entity, out);
    }

    /// Seconds into the current cycle.
    pub fn seconds(&self) -> f32 {
        self.time as f32
    }

    pub(crate) fn configure_play(
        &mut self,
        mode: ClipMode,
        time_scale: f32,
        cycle: u64,
        time: f32,
        generation: u64,
        travel: Option<Arc<TravelCurve>>,
    ) {
        self.mode = mode;
        self.time_scale = time_scale;
        self.cycle = cycle;
        self.time = f64::from(time);
        self.generation = generation;
        self.travel = travel;
    }

    pub(crate) fn next(&self, dt: f32) -> Option<(u64, f64)> {
        let d = f64::from(self.duration);
        if d == 0. {
            return Some((0, 0.));
        }
        let delta = f64::from(dt) * f64::from(self.time_scale);
        if delta > f64::from(f32::MAX) {
            return None;
        }
        let total = self.time + delta;
        let (wraps, time) = evaluation::local_time(total, d, self.mode == ClipMode::Loop).ok()?;
        if wraps > MAX_LOOP_WRAPS {
            return None;
        }
        Some((self.cycle.checked_add(wraps)?, self.snap(time)))
    }

    // Bevy reports whole nanoseconds and samples f32 clips. Reconcile sub-ULP
    // drift at a boundary on the same clock used by travel and pose sampling.
    fn snap(&self, time: f64) -> f64 {
        let duration = f64::from(self.duration);
        let phase = time / duration;
        let next = self.cues.partition_point(|c| c.phase <= phase);
        match self.cues.get(next) {
            Some(c) if phase > 0. && c.phase - phase <= f64::from(f32::EPSILON) * c.phase => {
                c.phase * duration
            }
            _ => time,
        }
    }

    pub(crate) fn start(&self) -> LayerStart {
        LayerStart(
            self.cycle,
            self.time,
            f64::from(self.duration),
            f64::from(self.time_scale),
        )
    }

    pub(crate) fn collect(&mut self, (cycle, time): (u64, f64), enabled: bool) {
        if self.duration == 0. {
            return;
        }
        if enabled {
            if !self.owns_cues {
                self.deliver(Some(self.position()), true)
            }
            self.deliver(Some((cycle, time / f64::from(self.duration))), false);
        } else {
            self.interrupt()
        }
        if enabled && let Some(curve) = &self.travel {
            let (old, from) = self.position();
            if (old != cycle || self.time != time)
                && let Some(delta) = curve.delta(from, cycle - old, time / f64::from(self.duration))
            {
                LocalTravel::accumulate(&mut self.delta, delta);
            }
        }
        self.time = time;
        self.cycle = cycle;
    }

    pub(crate) fn position(&self) -> (u64, f64) {
        let phase = if self.duration > 0. {
            self.time / f64::from(self.duration)
        } else {
            0.
        };
        (self.cycle, phase)
    }

    pub(crate) fn interrupt(&mut self) {
        if self.owns_cues {
            self.deliver(None, false);
        }
    }

    pub(crate) fn flush(&mut self, entity: Entity, out: &mut Vec<AshfoxAnimationCue>) {
        for mut event in self.pending.drain(..) {
            event.instance = entity;
            out.push(event);
        }
    }

    pub(crate) fn deliver(&mut self, to: Option<(u64, f64)>, seek: bool) {
        let from = self.owns_cues.then(|| self.position());
        self.owns_cues = to.is_some();
        crossings(&self.cues, from, to, seek, |crossing| {
            let cue = &self.cues[crossing.index];
            let phase = if crossing.reason.is_some() {
                to.or(from).unwrap().1
            } else {
                cue.phase
            };
            self.pending.push(AshfoxAnimationCue {
                instance: Entity::PLACEHOLDER,
                generation: self.generation,
                cue: CuePosition {
                    clip: self.clip_id.clone(),
                    cycle: crossing.cycle,
                    edge: crossing.edge,
                },
                record: cue.clone(),
                reason: crossing.reason,
                layer: self.layer,
                phase,
                time: (phase * f64::from(self.duration)) as f32,
                target: None,
                world_position: None,
                world_transform: None,
            });
        });
    }
}

#[derive(Clone, Copy, Debug, Default)]
pub(crate) struct LayerStart(u64, f64, f64, f64);

impl LayerStart {
    pub(crate) fn time(self, cue: &AshfoxAnimationCue) -> (f64, bool, CueEdge) {
        (
            ((cue.cue.cycle.saturating_sub(self.0) as f64 + cue.phase) * self.2 - self.1) / self.3,
            cue.phase == 0.,
            cue.cue.edge,
        )
    }
}

#[derive(Clone, Copy, Debug, Default)]
pub(crate) struct Ramp {
    pub(crate) elapsed: f32,
    pub(crate) duration: f32,
}

impl Ramp {
    fn reset(&mut self, duration: f32) {
        self.elapsed = 0.0;
        self.duration = duration;
    }

    fn advance(&mut self, dt: f32) -> Option<(f32, bool)> {
        if self.duration <= 0.0 || self.elapsed >= self.duration {
            return None;
        }
        self.elapsed = (self.elapsed + dt).min(self.duration);
        let finished = self.elapsed >= self.duration;
        let t = self.elapsed / self.duration;
        if finished {
            self.duration = 0.0;
        }
        Some((t, finished))
    }
}

#[derive(Clone, Debug, Default)]
pub(crate) struct LayerSlot {
    pub(crate) seeked: bool,
    pub(crate) cursor: PlaybackCursor,
    pub(crate) selection: Option<Vec<String>>,
    pub(crate) outgoing_selection: Option<Vec<String>>,
    pub(crate) clip_name: Option<String>,
    pub(crate) active_node: Option<AnimationNodeIndex>,
    pub(crate) slot_index: usize,
    pub(crate) outgoing_name: Option<String>,
    pub(crate) outgoing_node: Option<AnimationNodeIndex>,
    pub(crate) purpose: Option<MotionPurpose>,
    pub(crate) weight: f32,
    weight_from: f32,
    pub(crate) weight_to: f32,
    weight_ramp: Ramp,
    pub(crate) fade_ramp: Ramp,
    in_weight: f32,
    out_weight: f32,
    out_start_weight: f32,
    out_scale: f32,
    out_scale_from: f32,
    pub(crate) stop_when_weight_zero: bool,
}

impl LayerSlot {
    pub(crate) fn new(layer: ActorLayer) -> Self {
        Self {
            cursor: PlaybackCursor {
                layer,
                ..Default::default()
            },
            ..Default::default()
        }
    }

    pub(crate) fn clear(&mut self, player: &mut AnimationPlayer) {
        if let Some(node) = self.active_node.take() {
            player.stop(node);
        }
        if let Some(node) = self.outgoing_node.take() {
            player.stop(node);
        }
        self.cursor.interrupt();
        let (layer, slot_index) = (self.cursor.layer, self.slot_index);
        let pending = std::mem::take(&mut self.cursor.pending);
        *self = Self::new(layer);
        self.slot_index = slot_index;
        self.cursor.pending = pending;
    }

    pub(crate) fn set_weight_target(&mut self, weight: f32, duration: f32, stop: bool) {
        self.weight_from = self.weight;
        self.out_scale_from = self.out_scale;
        self.weight_to = weight;
        self.weight_ramp.reset(duration);
        self.stop_when_weight_zero = stop;
        if duration == 0.0 {
            self.weight = weight;
            self.out_scale = weight;
        }
    }

    pub(crate) fn begin_transition(
        &mut self,
        crossfade: bool,
        transition_duration: f32,
        weight: f32,
        player: &mut AnimationPlayer,
    ) {
        let (incoming, outgoing) = self.contributions();
        if let Some(old_out) = self.outgoing_node.take() {
            player.stop(old_out);
        }
        if crossfade {
            self.outgoing_node = self.active_node.take();
            self.outgoing_name = self.clip_name.take();
            self.outgoing_selection = self.selection.take();
            self.out_start_weight = (incoming + outgoing).clamp(0.0, 1.0);
            self.out_weight = self.out_start_weight;
            self.in_weight = 0.0;
        } else {
            if let Some(old_in) = self.active_node.take() {
                player.stop(old_in);
            }
            self.outgoing_name = None;
            self.outgoing_selection = None;
            self.out_start_weight = 0.0;
            self.out_weight = 0.0;
            self.in_weight = if transition_duration > 0.0 { 0.0 } else { 1.0 };
        }
        self.fade_ramp.reset(transition_duration);
        self.weight = weight;
        self.weight_from = weight;
        self.weight_to = weight;
        self.out_scale = 1.0;
        self.out_scale_from = 1.0;
        self.weight_ramp.reset(0.0);
        self.stop_when_weight_zero = false;
    }

    pub(crate) fn activate_node(
        &mut self,
        node: AnimationNodeIndex,
        slot_index: usize,
        looping: bool,
        time_scale: f32,
        next_time: f32,
        player: &mut AnimationPlayer,
    ) {
        let anim = player.start(node);
        anim.set_repeat(if looping {
            RepeatAnimation::Forever
        } else {
            RepeatAnimation::Never
        });
        anim.set_speed(time_scale);
        anim.seek_to(next_time);
        anim.pause();
        self.slot_index = slot_index;
        self.active_node = Some(node);
    }

    pub(crate) fn advance_fade(&mut self, dt: f32, player: &mut AnimationPlayer) {
        if let Some((t, finished)) = self.weight_ramp.advance(dt) {
            if finished {
                self.weight = self.weight_to;
                self.out_scale = self.weight_to;
                if self.stop_when_weight_zero && self.weight == 0.0 {
                    self.clear(player);
                }
            } else {
                self.weight = self.weight_from + (self.weight_to - self.weight_from) * t;
                self.out_scale = self.out_scale_from + (self.weight_to - self.out_scale_from) * t;
            }
        }
        if let Some((t, finished)) = self.fade_ramp.advance(dt) {
            if finished {
                self.in_weight = 1.0;
                self.out_weight = 0.0;
                self.out_start_weight = 0.0;
                if let Some(out) = self.outgoing_node.take() {
                    player.stop(out);
                }
                self.outgoing_selection = None;
                self.outgoing_name = None;
            } else {
                self.in_weight = t;
                self.out_weight = self.out_start_weight * (1.0 - t);
            }
        }
    }

    pub(crate) fn owns_full_body(&self) -> bool {
        self.active_node.is_some() && self.weight > 0. && !self.stop_when_weight_zero
    }

    pub(crate) fn contributions(&self) -> (f32, f32) {
        let incoming = if self.active_node.is_some() {
            self.weight * self.in_weight
        } else {
            0.0
        };
        let outgoing = if self.outgoing_node.is_some() {
            self.out_weight * self.out_scale
        } else {
            0.0
        };
        (incoming, outgoing)
    }

    pub(crate) fn apply_player_state(&self, player: &mut AnimationPlayer, scale: f32) {
        let (incoming, outgoing) = self.contributions();

        if let Some(node) = self.active_node
            && let Some(anim) = player.animation_mut(node)
        {
            anim.set_weight(incoming * scale);
            anim.seek_to(self.cursor.time as f32);
            anim.pause();
        }
        if let Some(node) = self.outgoing_node
            && let Some(anim) = player.animation_mut(node)
        {
            anim.set_weight(outgoing * scale);
            anim.pause();
        }
    }
}

/// Host control of a regional actor. A missing request leaves locomotion to the world.
/// Read motion once after animation, then resolve collision in the host.
#[derive(Component, Default)]
pub struct CrowdMember {
    archetype: usize,
    /// Keep the individual player mounted even for a batchable action.
    pub individual: bool,
    request: Option<CrowdAction>,
    revision: u64,
    motion: Option<LocalTravel>,
}

/// An action selected once at the host boundary, independent of render distance.
pub struct CrowdAction {
    /// Selected action binding.
    pub action: String,
    /// Stable host variation seed.
    pub seed: u32,
    /// Initial offset in clip seconds.
    pub phase: f32,
    /// Dynamic contacts need the individual player before the first sample.
    pub contacts: bool,
    /// Native actor playback parameters.
    pub options: PlayOptions,
}

impl CrowdMember {
    /// Bind the member to a generation-local index in the regional header.
    pub fn new(archetype: usize) -> Self {
        Self {
            archetype,
            ..Default::default()
        }
    }

    /// The pack archetype supplying actions, skeleton and materials.
    pub fn archetype(&self) -> usize {
        self.archetype
    }

    /// Select one authored binding and request a cut on the next simulation tick.
    pub fn play(
        &mut self,
        variants: &[&str],
        seed: u32,
        phase: f32,
        contacts: bool,
        options: PlayOptions,
    ) -> Result<(), AnimationError> {
        if variants.is_empty() || !options.valid_offset(phase) {
            return Err(AnimationError::Binding(
                "Invalid crowd selection, phase or rate".into(),
            ));
        }
        let index = seed.wrapping_mul(0x9e3779b1) as usize % variants.len();
        self.request = Some(CrowdAction {
            action: variants[index].to_owned(),
            seed,
            phase,
            contacts,
            options,
        });
        self.revision += 1;
        Ok(())
    }

    /// Return control to ordinary placement behaviour.
    pub fn release(&mut self) {
        self.request = None;
        self.revision += 1;
    }

    /// Current host request and its play identity.
    pub fn request(&self) -> (u64, Option<&CrowdAction>) {
        (self.revision, self.request.as_ref())
    }

    /// Add a movement step in the prior local frame.
    pub fn accumulate(&mut self, step: LocalTravel) {
        LocalTravel::accumulate(&mut self.motion, step);
    }

    /// Take all motion since the previous consumption.
    pub fn take_travel(&mut self) -> Option<LocalTravel> {
        self.motion.take()
    }
}
