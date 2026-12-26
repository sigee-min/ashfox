use super::{Clip, LoopPolicy, Marker, Result, SpriteAtlas, SpritePlayer, invalid, present};
use serde::Deserialize;
use std::collections::BTreeMap;

/// Paint order within a control. Only one of the first four states is active.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "lowercase")]
pub enum SpriteState {
    /// Resting pose.
    Idle,
    /// Pointer over.
    Hover,
    /// Captured pointer.
    Pressed,
    /// Input disabled.
    Disabled,
    /// Silently sampled amount.
    Value,
    /// Selection overlay.
    Selected,
    /// Check mark.
    Checked,
    /// Focus overlay.
    Focused,
    /// Activation effect.
    Activate,
    /// Cancellation effect.
    Cancel,
}
use SpriteState::*;

/// A state clip and optional introductory one-shot.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Binding {
    /// Host state.
    pub state: SpriteState,
    /// Packed transition clip.
    #[serde(default, deserialize_with = "present")]
    pub enter: Option<String>,
}

/// Host input snapshot. Use physical hit coordinates for touch, independent of hover.
#[derive(Clone, Copy, Debug, PartialEq, Deserialize)]
#[serde(default)]
pub struct SpriteInput {
    /// False cancels capture.
    pub enabled: bool,
    /// Mouse or pen over the control.
    pub hover: bool,
    /// Capturing pointer inside the hit region. Defaults to hover.
    pub inside: Option<bool>,
    /// Keyboard or controller focus.
    pub focused: bool,
    /// Selected overlay.
    pub selected: bool,
    /// Checked overlay.
    pub checked: bool,
    /// Normalized slider or meter reading.
    pub value: f64,
}
impl Default for SpriteInput {
    fn default() -> Self {
        Self {
            enabled: true,
            hover: false,
            inside: None,
            focused: false,
            selected: false,
            checked: false,
            value: 0.,
        }
    }
}
/// Edges from Bevy pointer observers or focused input. Route only the capturing
/// pointer's release. Send Cancel on capture loss, window blur or hide.
#[derive(Clone, Copy, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SpriteEdge {
    /// Primary pointer down.
    Press,
    /// Primary pointer up.
    Release,
    /// Focused key or gamepad button just pressed.
    Activate,
    /// Capture lost.
    Cancel,
}
impl From<bevy::input::ButtonState> for SpriteEdge {
    fn from(state: bevy::input::ButtonState) -> Self {
        if state.is_pressed() {
            Self::Press
        } else {
            Self::Release
        }
    }
}
/// Gameplay edge. Clip markers never produce actions.
#[derive(Clone, Copy, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SpriteAction {
    /// Successful release or focused activation.
    Activate,
    /// Abandoned capture.
    Cancel,
}

/// One resolved host update.
#[derive(Debug)]
pub struct SpriteResponse {
    /// Retain pointer capture until false.
    pub captured: bool,
    /// At most one gameplay edge.
    pub action: Option<SpriteAction>,
    /// Base state.
    pub base: SpriteState,
    input: SpriteInput,
}
impl SpriteInput {
    /// Resolve one host edge or flag change without touching a timeline.
    pub fn resolve(self, mut captured: bool, edge: Option<SpriteEdge>) -> Result<SpriteResponse> {
        if !(0.0..=1.0).contains(&self.value) {
            return Err(invalid("invalid sprite value"));
        }
        let inside = self.inside.unwrap_or(self.hover);
        let mut action = None;
        if !self.enabled || edge == Some(SpriteEdge::Cancel) {
            action = captured.then_some(SpriteAction::Cancel);
            captured = false;
        } else {
            match edge {
                Some(SpriteEdge::Release) if captured => {
                    captured = false;
                    action = Some(if inside {
                        SpriteAction::Activate
                    } else {
                        SpriteAction::Cancel
                    });
                }
                Some(SpriteEdge::Press) if inside => captured = true,
                Some(SpriteEdge::Activate) if !captured => action = Some(SpriteAction::Activate),
                _ => {}
            }
        }
        let base = if !self.enabled {
            Disabled
        } else if captured {
            Pressed
        } else if self.hover {
            Hover
        } else {
            Idle
        };
        Ok(SpriteResponse {
            captured,
            action,
            base,
            input: self,
        })
    }
}
impl SpriteResponse {
    /// Host states before binding fallback.
    pub fn states(&self) -> impl Iterator<Item = SpriteState> {
        [
            Some(self.base),
            self.input.selected.then_some(Selected),
            self.input.checked.then_some(Checked),
            (self.input.enabled && self.input.focused).then_some(Focused),
        ]
        .into_iter()
        .flatten()
    }
}

impl SpriteAtlas {
    pub(super) fn validate_bindings(&self) -> Result<()> {
        let mut controls = BTreeMap::new();
        for clip in self.clips.values() {
            let Some(b) = &clip.bind else { continue };
            let mask = controls.entry(&clip.sprite).or_insert(0u16);
            let bit = 1 << b.state as u8;
            if *mask & bit != 0
                || (matches!(b.state, Value | Activate | Cancel)
                    && (!matches!(clip.policy, LoopPolicy::Once) || b.enter.is_some()))
                || b.enter.as_ref().is_some_and(|id| {
                    self.clips.get(id).is_none_or(|c| {
                        c.sprite != clip.sprite
                            || c.bind.is_some()
                            || !matches!(c.policy, LoopPolicy::Once)
                    })
                })
            {
                return Err(invalid("invalid sprite binding"));
            }
            *mask |= bit;
        }
        let mut regions = BTreeMap::new();
        for f in self
            .sprites
            .values()
            .filter(|f| controls.contains_key(&f.sprite))
        {
            let mut hits = f
                .hitboxes
                .iter()
                .filter(|h| matches!(h.kind, super::HitboxKind::Hit));
            let region = (&f.nine_slice, &f.layout, hits.next().map(|h| &h.rect));
            if hits.next().is_some()
                || regions
                    .insert(&f.sprite, region)
                    .is_some_and(|old| old != region)
            {
                return Err(invalid("unstable sprite control geometry"));
            }
        }
        Ok(())
    }
    /// Create once per instance and rebuild on atlas replacement. No image handles retained.
    pub fn control(&self, owner: &str) -> Result<SpriteControl> {
        let mut tracks = Vec::new();
        for (id, c) in &self.clips {
            if c.sprite == owner
                && let Some(b) = &c.bind
            {
                let enter = b.enter.as_ref().and_then(|name| self.clips.get(name));
                let frame_capacity = c
                    .frames
                    .iter()
                    .chain(enter.into_iter().flat_map(|e| &e.frames))
                    .map(|step| step.frame.len())
                    .max()
                    .unwrap_or_default();
                tracks.push(Track {
                    state: b.state,
                    id: id.clone(),
                    player: SpritePlayer::with_capacity(
                        id.len().max(b.enter.as_ref().map_or(0, String::len)),
                    ),
                    frame: String::with_capacity(frame_capacity),
                    running: false,
                });
            }
        }
        if tracks.is_empty() {
            return Err(invalid("unknown sprite control"));
        }
        tracks.sort_unstable_by_key(|t| t.state);
        Ok(SpriteControl {
            tracks,
            captured: false,
            last: None,
            animating: false,
        })
    }
}

struct Track {
    state: SpriteState,
    id: String,
    player: SpritePlayer,
    frame: String,
    running: bool,
}
/// Host-driven layered playback. Update on input changes and while animating.
/// Despawning this component drops all cursors without subscriptions.
#[derive(bevy::prelude::Component)]
pub struct SpriteControl {
    tracks: Vec<Track>,
    captured: bool,
    last: Option<SpriteInput>,
    animating: bool,
}
impl SpriteControl {
    /// Whether the host should retain the pressing pointer.
    pub fn captured(&self) -> bool {
        self.captured
    }
    /// Ordered active poses for dedicated Sprite entities, back to front.
    pub fn layers(&self) -> impl Iterator<Item = (SpriteState, &str)> {
        self.tracks
            .iter()
            .filter(|t| !t.frame.is_empty())
            .map(|t| (t.state, t.frame.as_str()))
    }
    /// True if a future tick can change a pose or emit a marker.
    pub fn animating(&self) -> bool {
        self.animating
    }
    /// Elapsed time since the previous sample. New states start at zero.
    /// Returns the gameplay edge and whether the visible layer list changed.
    /// Feed mouse button state with `Some(event.state.into())`. For the captured
    /// touch ID map Started, Ended and Canceled to Press, Release and Cancel.
    /// For a focused control pass one Activate on `keys.just_pressed(KeyCode::Enter)`
    /// or `pad.just_pressed(GamepadButton::South)`. Do not also route pointer clicks.
    pub fn update(
        &mut self,
        atlas: &SpriteAtlas,
        input: SpriteInput,
        edge: Option<SpriteEdge>,
        seconds: f64,
        mut marker: impl FnMut(&Marker),
    ) -> Result<(Option<SpriteAction>, bool)> {
        if !seconds.is_finite() || seconds < 0. {
            return Err(invalid("invalid control time"));
        }
        if edge.is_none() && self.last == Some(input) && !self.animating() {
            return Ok((None, false));
        }
        let mut r = input.resolve(self.captured, edge)?;
        self.captured = r.captured;
        if !self.tracks.iter().any(|t| t.state == r.base) {
            r.base = Idle;
        }
        let mut changed = false;
        for t in &mut self.tracks {
            let action = matches!(t.state, Activate | Cancel);
            let start_action = input.enabled
                && matches!(
                    (r.action, t.state),
                    (Some(SpriteAction::Activate), Activate) | (Some(SpriteAction::Cancel), Cancel)
                );
            let active = match t.state {
                Activate | Cancel => {
                    input.enabled && (start_action || (r.action.is_none() && t.running))
                }
                Value => true,
                _ => r.states().any(|s| s == t.state),
            };
            if !active {
                changed |= !t.frame.is_empty();
                t.frame.clear();
                t.running = false;
                continue;
            }
            let start = t.frame.is_empty() || start_action;
            if !start
                && !t.running
                && (t.state != Value || self.last.is_some_and(|i| i.value == input.value))
            {
                continue;
            }
            let clip = atlas
                .clips
                .get(&t.id)
                .ok_or_else(|| invalid("stale sprite control"))?;
            let enter = clip.bind.as_ref().and_then(|b| b.enter.as_deref());
            let pose = if t.state == Value {
                if start {
                    t.player.select(&t.id);
                }
                t.player.seek(atlas, input.value * clip.duration())?
            } else if start {
                t.player.play(atlas, enter.unwrap_or(&t.id))?
            } else {
                let entering = t.player.clip_id() != t.id;
                let remaining = if entering {
                    t.player.remaining(atlas)?
                } else {
                    0.
                };
                let current = t.player.advance(atlas, seconds, 1.)?;
                if current.stopped && entering {
                    current.events.for_each(&mut marker);
                    t.player.play(atlas, &t.id)?.events.for_each(&mut marker);
                    t.player.advance(atlas, (seconds - remaining).max(0.), 1.)?
                } else {
                    current
                }
            };
            pose.events.for_each(&mut marker);
            t.running = t.state != Value
                && !pose.stopped
                && (action
                    || t.player.clip_id() != t.id
                    || clip.frames.len() > 1
                    || !clip.events.is_empty());
            let next = if action && pose.stopped {
                ""
            } else {
                pose.frame
            };
            if next != t.frame {
                t.frame.clear();
                t.frame.push_str(next);
                changed = true
            }
        }
        self.animating = self.tracks.iter().any(|t| t.running);
        self.last = Some(input);
        Ok((r.action, changed))
    }
}
impl Clip {
    pub(super) fn duration(&self) -> f64 {
        *self.ends.last().unwrap() as f64
    }
}
