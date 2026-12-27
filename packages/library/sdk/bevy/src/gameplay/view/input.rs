use bevy::prelude::*;
use std::collections::BTreeMap;

/// Physical code to logical action. Use KeyW, Mouse0..2, MouseX/Y, Wheel,
/// PadSouth, PadLeftStickX etc. Positive stick Y points up.
pub struct PlayerBinding {
    /// Device code.
    pub control: String,
    /// Game-defined logical action.
    pub action: String,
    /// Signed gain.
    pub scale: f64,
    /// Symmetric dead zone before rescaling.
    pub dead_zone: f64,
}

/// One logical transition, including short taps between ticks.
#[derive(PartialEq, Debug)]
pub struct PlayerEdge {
    /// Action name.
    pub action: String,
    /// True on press.
    pub pressed: bool,
}

/// Install as a resource for the local player or keep independent lanes for replay.
#[derive(Resource, Default)]
pub struct PlayerInput {
    /// Last active physical binding, ignoring releases and repeated pad polls.
    pub using_pad: bool,
    bindings: BTreeMap<String, (PlayerBinding, f64)>,
    axes: BTreeMap<String, f64>,
    deltas: BTreeMap<String, f64>,
    edges: Vec<PlayerEdge>,
}
impl PlayerInput {
    /// Flatten active contexts in descending priority. First binding wins per control.
    pub fn bind(&mut self, bindings: impl IntoIterator<Item = PlayerBinding>) {
        self.clear();
        self.bindings.clear();
        for b in bindings {
            self.bindings.entry(b.control.clone()).or_insert((b, 0.));
        }
    }
    /// Discard held inputs and unconsumed transitions.
    pub fn clear(&mut self) {
        for (_, v) in self.bindings.values_mut() {
            *v = 0.;
        }
        self.axes.clear();
        self.deltas.clear();
        self.edges.clear();
    }
    /// Current signed value, stable across fixed steps.
    pub fn axis(&self, action: &str) -> f64 {
        self.axes.get(action).copied().unwrap_or_default()
    }
    /// Logical input from a replay or NPC.
    pub fn inject(&mut self, action: &str, value: f64) {
        let next = if value.is_finite() {
            value.clamp(-1., 1.)
        } else {
            0.
        };
        let pressed = next != 0.;
        if pressed != (self.axis(action) != 0.) {
            self.edges.push(PlayerEdge {
                action: action.into(),
                pressed,
            });
        }
        self.axes.insert(action.into(), next);
    }
    /// Drain once at a fixed boundary.
    pub fn drain(&mut self) -> impl Iterator<Item = PlayerEdge> + '_ {
        self.edges.drain(..)
    }
    /// Feed a physical sample, including zero on release.
    pub fn sample(&mut self, control: &str, value: f64) {
        let Some((b, v)) = self.bindings.get_mut(control) else {
            return;
        };
        let zone = b.dead_zone;
        let previous = *v;
        *v = if value.abs() > zone && zone < 1. {
            value.signum() * (value.abs() - zone) / (1. - zone) * b.scale
        } else {
            0.
        };
        if *v != 0. && previous != *v {
            self.using_pad = control.starts_with("Pad");
        }
        let action = b.action.clone();
        let sum = self
            .bindings
            .values()
            .filter(|(b, _)| b.action == action)
            .map(|(_, v)| v)
            .sum();
        self.inject(&action, sum);
    }
    /// Accumulate a relative action between presentation frames.
    pub fn impulse(&mut self, action: &str, delta: f64) {
        if delta.is_finite() {
            *self.deltas.entry(action.into()).or_default() += delta
        }
    }
    /// Consume relative input once, even with no fixed ticks.
    pub fn take(&mut self, action: &str) -> f64 {
        self.deltas.remove(action).unwrap_or_default()
    }
    #[cfg(feature = "client")]
    fn motion(&mut self, control: &str, value: f32) {
        if let Some((b, _)) = self.bindings.get(control) {
            if value != 0. {
                self.using_pad = false;
            }
            self.impulse(&b.action.clone(), value as f64 * b.scale)
        }
    }
}

#[cfg(feature = "client")]
mod devices {
    use super::*;
    use bevy::{
        input::{
            gamepad::GamepadEvent,
            keyboard::KeyboardInput,
            mouse::{MouseButtonInput, MouseMotion, MouseWheel},
        },
        window::WindowFocused,
    };
    /// Add after InputPlugin and WindowPlugin. Games provide the controller backend
    /// (for example bevy/bevy_gilrs). Set CursorOptions.grab_mode
    /// to Locked from a user gesture and None to release.
    pub struct PlayerInputPlugin;
    impl Plugin for PlayerInputPlugin {
        fn build(&self, app: &mut App) {
            app.init_resource::<PlayerInput>().add_systems(
                PreUpdate,
                (keyboard, mouse, pad, reset)
                    .chain()
                    .after(bevy::input::InputSystems),
            );
        }
    }
    fn keyboard(mut input: ResMut<PlayerInput>, mut keys: MessageReader<KeyboardInput>) {
        for key in keys.read().filter(|k| !k.repeat) {
            input.sample(
                &format!("{:?}", key.key_code),
                u8::from(key.state.is_pressed()).into(),
            )
        }
    }
    fn mouse(
        mut input: ResMut<PlayerInput>,
        mut buttons: MessageReader<MouseButtonInput>,
        mut movement: MessageReader<MouseMotion>,
        mut wheel: MessageReader<MouseWheel>,
    ) {
        for b in buttons.read() {
            let key = match b.button {
                MouseButton::Left => "Mouse0",
                MouseButton::Middle => "Mouse1",
                MouseButton::Right => "Mouse2",
                _ => continue,
            };
            input.sample(key, u8::from(b.state.is_pressed()).into());
        }
        for m in movement.read() {
            input.motion("MouseX", m.delta.x);
            input.motion("MouseY", m.delta.y)
        }
        for w in wheel.read() {
            input.motion("Wheel", -w.y)
        }
    }
    fn pad(mut input: ResMut<PlayerInput>, mut events: MessageReader<GamepadEvent>) {
        for e in events.read() {
            match e {
                GamepadEvent::Axis(a) => input.sample(&format!("Pad{:?}", a.axis), a.value.into()),
                GamepadEvent::Button(b) => {
                    input.sample(&format!("Pad{:?}", b.button), b.value.into())
                }
                GamepadEvent::Connection(c) if c.disconnected() => input.clear(),
                _ => {}
            }
        }
    }
    // Releasing the grab can start a held cursor gesture. Keep its release
    // edge in the physical lane. InputFocus fences gameplay on transitions.
    fn reset(mut input: ResMut<PlayerInput>, mut focus: MessageReader<WindowFocused>) {
        if focus.read().any(|e| !e.focused) {
            input.clear();
        }
    }
}
#[cfg(feature = "client")]
pub use devices::PlayerInputPlugin;
