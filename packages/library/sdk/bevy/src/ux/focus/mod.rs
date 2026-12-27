//! One focus stack per view. Keep PlayerInput bound, drain before movement and
//! finish relative input once per presentation. Hosts retain their camera and clock.
use super::grid::{Action, Event, Phase};
use crate::PlayerInput;
use std::collections::BTreeMap;

/// Default ascending priorities.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LayerKind {
    /// Transparent except for explicitly consumed actions.
    Hud = 1,
    /// Inventory or dialog.
    Modal,
    /// Selection gesture.
    Radial,
    /// Text entry or console.
    Text,
    /// Host controls simulation pause independently.
    Pause,
}
/// One host-owned UI scope.
pub struct InputLayer {
    /// Capture policy.
    pub kind: LayerKind,
    /// Stable identity and initial focus.
    pub control: String,
    /// Equal priorities nest.
    pub priority: i32,
    /// May go back.
    pub dismissible: bool,
    /// Consumed HUD actions. Exclusive layers consume all actions.
    pub actions: Vec<String>,
}
impl InputLayer {
    /// Default policy for this layer.
    pub fn new(kind: LayerKind, control: &str) -> Self {
        Self {
            kind,
            control: control.into(),
            priority: kind as i32,
            dismissible: true,
            actions: vec![],
        }
    }
}
/// Aim binding behaviour.
#[derive(PartialEq, Eq)]
pub enum AimMode {
    /// While pressed.
    Hold,
    /// Until next press or capture change.
    Toggle,
}
/// Exactly one result per consumed edge.
#[derive(Debug, PartialEq, Eq)]
pub enum Effect {
    /// Deliver the action to the owner.
    Action,
    /// Cancel IME composition.
    Composition,
    /// Cancel the active pointer gesture.
    Gesture,
    /// The owner was dismissed.
    Pop,
}
/// One routed session action.
pub struct FocusRoute {
    /// Layer control or gameplay.
    pub owner: String,
    /// Original ordered edge.
    pub event: Action,
    /// Host notification.
    pub effect: Effect,
}
/// Transient view state. Use the same device ID for a combined player lane.
#[derive(bevy::prelude::Resource)]
pub struct InputFocus {
    back: String,
    aim: String,
    mode: AimMode,
    layers: Vec<(InputLayer, String)>,
    edge: Option<u64>,
    held: BTreeMap<(String, String), bool>,
    base_target: Option<String>,
    suspended: bool,
    disposed: bool,
    fence: bool,
    pointer: Option<(String, Option<String>)>,
    /// Set from the host IME state.
    pub composing: bool,
    /// Feed into the existing view.
    pub aiming: bool,
    #[cfg(feature = "client")]
    saved: Option<bevy::prelude::Vec2>,
    #[cfg(feature = "client")]
    grabbed: bool,
}
impl InputFocus {
    /// Bind logical action names, independent of physical controls.
    pub fn new(back: &str, aim: &str, mode: AimMode) -> Self {
        Self {
            back: back.into(),
            aim: aim.into(),
            mode,
            layers: vec![],
            edge: None,
            held: BTreeMap::new(),
            base_target: None,
            pointer: None,
            suspended: false,
            disposed: false,
            fence: false,
            composing: false,
            aiming: false,
            #[cfg(feature = "client")]
            saved: None,
            #[cfg(feature = "client")]
            grabbed: false,
        }
    }
    /// Focus restored from the underlying layer.
    pub fn target(&self) -> Option<&str> {
        self.layers
            .last()
            .map(|(_, t)| t.as_str())
            .or(self.base_target.as_deref())
    }
    /// Absolute pointer requested.
    pub fn cursor(&self) -> bool {
        self.pointer.is_some() || self.layers.iter().any(|(l, _)| l.kind != LayerKind::Hud)
    }
    /// Gameplay owns unclaimed actions.
    pub fn playing(&self) -> bool {
        !self.cursor() && !self.suspended && !self.disposed
    }
    /// Active gesture owner.
    pub fn pointer_owner(&self) -> Option<&str> {
        self.pointer.as_ref().map(|(d, _)| d.as_str())
    }
    /// Take an exclusive gesture.
    pub fn capture(&mut self, device: &str, action: Option<&str>) -> bool {
        if self.layers.is_empty() || self.suspended || self.disposed || self.pointer.is_some() {
            return false;
        }
        self.pointer = Some((device.into(), action.map(str::to_owned)));
        self.aiming = false;
        self.fence = true;
        true
    }
    fn reset(&mut self) {
        for v in self.held.values_mut() {
            *v = false;
        }
        self.pointer = None;
        self.composing = false;
        self.aiming = false;
        self.fence = true;
    }
    /// Refuse duplicate and lower priority overlays.
    pub fn push(&mut self, layer: InputLayer) -> bool {
        if self.disposed
            || layer.control == "gameplay"
            || self.layers.iter().any(|(l, _)| l.control == layer.control)
            || self
                .layers
                .last()
                .is_some_and(|(l, _)| l.priority > layer.priority)
        {
            return false;
        }
        let target = layer.control.clone();
        self.layers.push((layer, target));
        self.reset();
        true
    }
    /// Forward focus and lifecycle changes in session order.
    pub fn update(&mut self, event: &Event) {
        if self.disposed {
            return;
        }
        match event {
            Event::Push { control } => {
                self.push(InputLayer::new(LayerKind::Modal, control));
            }
            Event::Focus { control } => {
                if let Some((_, target)) = self.layers.last_mut() {
                    target.clone_from(control)
                } else {
                    self.base_target = Some(control.clone())
                }
            }
            Event::Pop => {
                if self.layers.pop().is_some() {
                    self.reset()
                }
            }
            Event::Blur => {
                self.suspended = true;
                self.reset()
            }
            Event::Resume => self.suspended = false,
            Event::Disconnect { .. } => self.reset(),
            Event::Dispose => {
                self.disposed = true;
                self.layers.clear();
                self.base_target = None;
                self.held.clear();
                self.reset()
            }
            _ => {}
        }
    }
    fn cancel(&mut self) -> Effect {
        if std::mem::take(&mut self.composing) {
            return Effect::Composition;
        }
        if self.pointer.take().is_some() {
            self.reset();
            return Effect::Gesture;
        }
        if self.layers.last().is_some_and(|(l, _)| l.dismissible) {
            self.update(&Event::Pop);
            return Effect::Pop;
        }
        Effect::Action
    }
    fn owner(&self, action: &str) -> &str {
        if self.pointer.is_some()
            && let Some((layer, _)) = self.layers.last()
        {
            return &layer.control;
        }
        self.layers
            .iter()
            .rev()
            .find(|(l, _)| {
                l.kind != LayerKind::Hud
                    || l.actions.iter().any(|a| a == action)
                    || action == self.back
            })
            .map_or("gameplay", |(l, _)| &l.control)
    }
    fn active(&self, action: &str) -> bool {
        self.held
            .iter()
            .any(|((_, a), active)| *active && a == action)
    }
    /// Route one common session edge. Replayed sequence numbers are inert.
    pub fn route(&mut self, event: Action) -> Option<FocusRoute> {
        if self.edge.is_some_and(|last| event.edge <= last) || self.disposed {
            return None;
        }
        self.edge = Some(event.edge);
        let owner = self.owner(&event.action).to_owned();
        let key = (event.device.clone(), event.action.clone());
        let mut effect = Effect::Action;
        if matches!(event.phase, Phase::Release | Phase::Cancel) {
            let active = self.held.remove(&key);
            if self.pointer.as_ref().is_some_and(|(d, a)| {
                d == &event.device
                    && (event.phase == Phase::Cancel
                        || (event.action != self.back
                            && a.as_ref().is_none_or(|v| v == &event.action)))
            }) {
                self.reset()
            }
            if !active? {
                return None;
            }
            if event.action == self.aim && self.mode == AimMode::Hold {
                self.aiming = self.playing() && self.active(&self.aim)
            }
        } else {
            let blocked = self.suspended
                || self
                    .pointer_owner()
                    .is_some_and(|d| d != event.device && event.action != self.back);
            if event.phase == Phase::Press {
                if self.held.contains_key(&key) {
                    return None;
                }
                self.held.insert(key, !blocked && event.action != self.back);
            }
            if blocked {
                return None;
            }
            if event.action == self.back {
                effect = self.cancel()
            } else if owner == "gameplay" && event.action == self.aim {
                self.aiming = match self.mode {
                    AimMode::Hold => event.phase == Phase::Press,
                    AimMode::Toggle => !self.aiming,
                };
            }
        }
        Some(FocusRoute {
            owner,
            event,
            effect,
        })
    }
    /// Consume each edge before routing the next one, including within a tick.
    pub fn drain(
        &mut self,
        input: &mut PlayerInput,
        device: &str,
        mut consume: impl FnMut(&mut Self, FocusRoute),
    ) {
        for e in input.drain() {
            let event = Action {
                edge: self.edge.map_or(0, |last| last.saturating_add(1)),
                device: device.into(),
                action: e.action,
                point: None,
                phase: if e.pressed {
                    Phase::Press
                } else {
                    Phase::Release
                },
            };
            if let Some(r) = self.route(event) {
                consume(self, r)
            }
        }
        // Device resets may clear the lane without emitting releases.
        let mut lost = false;
        self.held.retain(|(d, a), active| {
            let keep = d != device || input.axis(a) != 0.;
            lost |= !keep && *active;
            keep
        });
        if lost {
            self.reset()
        }
    }
    /// Only presses accepted in the current context drive gameplay.
    pub fn axis(&self, input: &PlayerInput, action: &str) -> f64 {
        if self.playing() && self.owner(action) == "gameplay" && self.active(action) {
            input.axis(action)
        } else {
            0.
        }
    }
    /// Consume every configured relative action, dropping transition frames.
    pub fn finish_frame<const N: usize>(
        &mut self,
        input: &mut PlayerInput,
        actions: [&str; N],
    ) -> [f64; N] {
        let fence = std::mem::take(&mut self.fence);
        actions.map(|a| {
            let value = input.take(a);
            if self.playing() && !fence && self.owner(a) == "gameplay" {
                value
            } else {
                0.
            }
        })
    }
    /// Call after routing and on disposal. Resume from focus loss explicitly.
    #[cfg(feature = "client")]
    pub fn sync_cursor(
        &mut self,
        window: &mut bevy::window::Window,
        cursor: &mut bevy::window::CursorOptions,
    ) {
        use bevy::window::CursorGrabMode;
        if !window.focused || (self.grabbed && cursor.grab_mode == CursorGrabMode::None) {
            self.update(&Event::Blur)
        }
        let lock = self.playing();
        if lock != self.grabbed {
            if lock {
                self.saved = window.cursor_position()
            } else if let Some(p) = self.saved.take() {
                window.set_cursor_position(Some(p))
            }
            self.grabbed = lock;
            self.fence = true;
        }
        cursor.visible = !lock;
        cursor.grab_mode = if lock {
            CursorGrabMode::Locked
        } else {
            CursorGrabMode::None
        };
    }
}
