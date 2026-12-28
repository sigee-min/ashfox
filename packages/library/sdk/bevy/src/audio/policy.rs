//! Admission follows sdk/spec/impact.ts. Decode completion never advances a bag.
use bevy::prelude::*;
use std::collections::HashMap;

/// Mixer buses, in the order used by the bus settings array.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Deserialize)]
pub enum Bus {
    /// General sound effects.
    #[default]
    SFX,
    /// Hits, which key the other buses' ducking.
    Impact,
    /// Movement and contact sounds.
    Foley,
    /// Listener-relative UI.
    UI,
    /// Environmental beds.
    Ambience,
}

/// Per-category voice ceiling and linear levels.
#[derive(Clone, Copy, Debug)]
pub struct BusSettings {
    /// Maximum simultaneous voices, including loads.
    pub limit: usize,
    /// Linear trim.
    pub gain: f32,
    /// Gain multiplier while an impact plays.
    pub duck: f32,
}

impl Default for BusSettings {
    fn default() -> Self {
        Self {
            limit: 24,
            gain: 1.,
            duck: 1.,
        }
    }
}

/// Sound layer from a resolved impact or an animation cue binding.
#[derive(Clone, Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Layer {
    /// Manifest asset id or unqualified sound name.
    pub sound: String,
    /// Explicit manifest variant id, otherwise draw without replacement.
    pub variant: Option<String>,
    /// Destination bus.
    pub category: Bus,
    /// Linear level, including any response interpolation.
    pub gain: f32,
    /// Pitch offset in cents.
    pub cents: f32,
    /// Minimum simulation ticks between admissions on this emitter.
    pub cooldown_ticks: u64,
    /// Higher priorities displace lower ones.
    pub priority: i32,
    /// Per-emitter, sound and bus ceiling.
    pub concurrency: usize,
}

impl Layer {
    /// Play an unmodified SFX cue.
    pub fn new(sound: impl Into<String>) -> Self {
        Self {
            sound: sound.into(),
            variant: None,
            category: Bus::SFX,
            gain: 1.,
            cents: 0.,
            cooldown_ticks: 0,
            priority: 0,
            concurrency: 24,
        }
    }
}

/// Outcome of a sound occurrence. A stolen entity is retired before playback.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Admission {
    /// Manifest-order variant index and optional displaced voice.
    Play {
        /// Selected variant.
        variant: usize,
        /// Previously active voice.
        steal: Option<Entity>,
    },
    /// The emitter recently played this sound.
    Cooldown,
    /// A full pool retained its voices.
    Refused,
    /// Unknown sound or variant.
    Missing,
}

#[derive(Default)]
struct Bag {
    variants: Vec<String>,
    last: Option<usize>,
    remaining: Vec<usize>,
    host_tick: Option<u64>,
    impact_tick: Option<(u64, u64)>,
}

impl Bag {
    fn draw<'a>(
        &mut self,
        variants: impl ExactSizeIterator<Item = &'a str> + Clone,
        mut seed: u32,
        explicit: Option<usize>,
    ) -> usize {
        // Positions belong to one manifest order. Cooldown belongs to the sound.
        if self
            .variants
            .iter()
            .map(String::as_str)
            .ne(variants.clone())
        {
            self.variants = variants.map(str::to_owned).collect();
            self.remaining.clear();
            self.last = None;
        }
        let selected = if let Some(slot) = explicit {
            self.remaining.retain(|i| *i != slot);
            slot
        } else {
            if self.remaining.is_empty() {
                let count = self.variants.len();
                self.remaining.extend(0..count);
                for i in (1..count).rev() {
                    seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
                    self.remaining.swap(i, seed as usize % (i + 1));
                }
            }
            if self.remaining.len() > 1 && self.remaining.first() == self.last.as_ref() {
                self.remaining.swap(0, 1);
            }
            self.remaining.remove(0)
        };
        self.last = Some(selected);
        selected
    }
}

/// Voice identity and rank in simulation time. Entity generations scope emitter history.
#[derive(Debug, Clone)]
pub struct Voice {
    /// Unique voice entity.
    pub id: Entity,
    /// Owning instance.
    pub emitter: Entity,
    /// Requested sound policy.
    pub layer: Layer,
    /// Occurrence tick.
    pub tick: u64,
    /// Current distance in metres.
    pub distance: f32,
}

impl Voice {
    fn rank(&self, other: &Self) -> std::cmp::Ordering {
        self.layer
            .priority
            .cmp(&other.layer.priority)
            .then_with(|| other.distance.total_cmp(&self.distance))
            .then(self.tick.cmp(&other.tick))
    }
}

/// Device-independent, admission-ordered voice state.
#[derive(Resource)]
pub struct VoicePool {
    /// Overall ceiling including loads.
    pub limit: usize,
    /// Index by `Bus as usize`.
    pub buses: [BusSettings; 5],
    pub(super) active: Vec<Voice>,
    history: HashMap<Entity, HashMap<String, Bag>>,
}

impl Default for VoicePool {
    fn default() -> Self {
        let mut buses = [BusSettings::default(); 5];
        // Match the native SDK bus ceilings within the ultra look tier.
        buses[Bus::Foley as usize].limit = 12;
        buses[Bus::UI as usize].limit = 8;
        buses[Bus::Ambience as usize].limit = 48;
        buses[Bus::Ambience as usize].duck = 0.48;
        Self {
            limit: 48,
            buses,
            active: Vec::new(),
            history: HashMap::new(),
        }
    }
}

impl VoicePool {
    /// Active voices, including admitted loads.
    pub fn voices(&self) -> &[Voice] {
        &self.active
    }
    /// Release a voice, retaining cooldown and shuffle history.
    pub fn release(&mut self, id: Entity) {
        self.active.retain(|v| v.id != id);
    }
    /// Forget a retired instance and its voices.
    pub fn cancel(&mut self, emitter: Entity) {
        self.active.retain(|v| v.emitter != emitter);
        self.history.remove(&emitter);
    }
    #[cfg(feature = "audio")]
    pub(super) fn prune(&mut self, alive: impl Fn(Entity) -> bool) {
        self.history.retain(|e, _| alive(*e));
        self.active.retain(|v| alive(v.emitter) && alive(v.id));
    }
    /// Commit once in occurrence order against the current ordered variant list.
    pub fn admit(&mut self, next: Voice, variants: &[&str], seed: u32) -> Admission {
        self.admit_scoped(next, variants.iter().copied(), seed, None, usize::MAX)
    }
    pub(super) fn admit_scoped<'a>(
        &mut self,
        next: Voice,
        variants: impl ExactSizeIterator<Item = &'a str> + Clone,
        seed: u32,
        epoch: Option<u64>,
        ceiling: usize,
    ) -> Admission {
        let layer = &next.layer;
        let explicit = match layer.variant.as_deref() {
            Some(name) => match variants.clone().position(|id| id == name) {
                Some(i) => Some(i),
                None => return Admission::Missing,
            },
            None if variants.len() == 0 => return Admission::Missing,
            None => None,
        };
        let bag = self
            .history
            .entry(next.emitter)
            .or_default()
            .entry(layer.sound.clone())
            .or_default();
        let previous = match epoch {
            None => bag.host_tick,
            Some(epoch) => bag
                .impact_tick
                .filter(|(e, _)| *e == epoch)
                .map(|(_, tick)| tick),
        };
        if previous.is_some_and(|t| next.tick < t || next.tick - t < layer.cooldown_ticks) {
            return Admission::Cooldown;
        }
        let category_limit = self.buses[layer.category as usize].limit.min(ceiling);
        if self.limit.min(category_limit).min(layer.concurrency) == 0 {
            return Admission::Refused;
        }
        let category = self
            .active
            .iter()
            .filter(|v| v.layer.category == layer.category);
        let local = category
            .clone()
            .filter(|v| v.emitter == next.emitter && v.layer.sound == layer.sound);
        let victim = if local.clone().count() >= layer.concurrency {
            local.min_by(|a, b| a.rank(b))
        } else if category.clone().count() >= category_limit {
            category.min_by(|a, b| a.rank(b))
        } else if self.active.len() >= self.limit {
            self.active.iter().min_by(|a, b| a.rank(b))
        } else {
            None
        };
        if victim.is_some_and(|v| next.rank(v).is_lt()) {
            return Admission::Refused;
        }
        let steal = victim.map(|v| v.id);
        match epoch {
            None => bag.host_tick = Some(next.tick),
            Some(epoch) => bag.impact_tick = Some((epoch, next.tick)),
        }
        let variant = bag.draw(variants, seed, explicit);
        if let Some(id) = steal {
            self.release(id);
        }
        self.active.push(next);
        Admission::Play { variant, steal }
    }
}

/// Simulation-clock decision for a live occurrence. Only Wait may be retried.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Delivery {
    /// In the future, paused, or still loading.
    Wait,
    /// Ready within the inclusive window.
    Play,
    /// Discard without emitting a late sound.
    Expired,
}

/// Check at dispatch and again on load completion.
pub fn delivery(tick: u64, deadline: u64, now: u64, ready: bool) -> Delivery {
    if now > deadline {
        Delivery::Expired
    } else if now < tick || !ready {
        Delivery::Wait
    } else {
        Delivery::Play
    }
}
