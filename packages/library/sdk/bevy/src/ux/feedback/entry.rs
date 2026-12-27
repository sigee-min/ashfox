use super::super::{
    focus::{Effect, FocusRoute, InputFocus, InputLayer, LayerKind},
    grid::{Event, Phase},
};
use std::ops::Range;
use unicode_segmentation::UnicodeSegmentation;

/// Host-selected destination. No command parsing takes place here.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TextMode {
    /// Send to host chat.
    Chat,
    /// Send to host console.
    Command,
}
/// Emitted once on a confirmed nonempty submit.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TextIntent {
    /// Host destination.
    pub kind: TextMode,
    /// Committed text.
    pub text: String,
}
/// Remappable editing actions from the existing input lane.
pub enum Edit {
    /// Confirm the line.
    Submit,
    /// Recall an older entry.
    Previous,
    /// Restore a newer entry or the draft.
    Next,
    /// Move one cluster, extending selection if requested.
    Left(bool),
    /// Move one cluster, extending selection if requested.
    Right(bool),
    /// Select the entire line.
    SelectAll,
    /// Erase selection or the previous cluster.
    Backspace,
    /// Erase selection or the next cluster.
    Delete,
}
/// A single native edit field. Forward window text and IME messages only for
/// this view, then routed actions, then finish_frame once per input batch.
pub struct TextEntry {
    control: String,
    mode: Option<TextMode>,
    history: Vec<TextIntent>,
    index: usize,
    draft: String,
    text: String,
    anchor: usize,
    caret: usize,
    preedit: String,
    cursor: Option<(usize, usize)>,
    ended: bool,
    disposed: bool,
}
impl TextEntry {
    /// Stable control identity shared by chat and commands.
    pub fn new(control: &str) -> Self {
        Self {
            control: control.into(),
            mode: None,
            history: vec![],
            index: 0,
            draft: String::new(),
            text: String::new(),
            anchor: 0,
            caret: 0,
            preedit: String::new(),
            cursor: None,
            ended: false,
            disposed: false,
        }
    }
    /// Open a text layer. Enable the host window's IME while active.
    pub fn open(&mut self, f: &mut InputFocus, kind: TextMode, draft: &str) -> bool {
        if self.disposed
            || self.mode.is_some()
            || !f.push(InputLayer::new(LayerKind::Text, &self.control))
        {
            return false;
        }
        self.mode = Some(kind);
        self.index = self.history.len();
        self.set(draft.into());
        true
    }
    /// Whether to show the field and accept window messages.
    pub fn active(&self, f: &InputFocus) -> bool {
        self.mode.is_some() && f.target() == Some(&self.control)
    }
    fn set(&mut self, text: String) {
        self.caret = text.len();
        self.anchor = self.caret;
        self.text = text;
    }
    /// Committed line, caret and selection in UTF-8 bytes.
    pub fn line(&self) -> (&str, usize, Range<usize>) {
        (&self.text, self.caret, self.selection())
    }
    fn selection(&self) -> Range<usize> {
        self.anchor.min(self.caret)..self.anchor.max(self.caret)
    }
    /// Visible slice containing the caret. Supply the host font's width measure.
    pub fn visible(&self, width: f32, measure: impl Fn(&str) -> f32) -> Range<usize> {
        let mut range = self.caret..self.caret;
        for (i, _) in self.text[..self.caret].grapheme_indices(true).rev() {
            if measure(&self.text[i..self.caret]) > width {
                break;
            }
            range.start = i;
        }
        for g in self.text[self.caret..].graphemes(true) {
            if measure(&self.text[range.start..range.end + g.len()]) > width {
                break;
            }
            range.end += g.len();
        }
        range
    }
    /// Replace the selection with committed window text.
    pub fn insert(&mut self, f: &InputFocus, value: &str) {
        if self.active(f) && !f.composing && !value.is_empty() {
            self.replace(value)
        }
    }
    fn replace(&mut self, value: &str) {
        let range = self.selection();
        let end = range.start + value.len();
        self.text.replace_range(range, value);
        self.caret = self
            .text
            .grapheme_indices(true)
            .map(|(i, _)| i)
            .find(|&i| i >= end)
            .unwrap_or(self.text.len());
        self.anchor = self.caret;
    }
    /// Uncommitted replacement and platform byte selection for the text renderer.
    pub fn preedit(&self) -> (&str, Option<(usize, usize)>) {
        (&self.preedit, self.cursor)
    }
    /// Forward Bevy's ordered winit IME events. Hold composition through the
    /// current input batch so the confirming Enter cannot submit.
    #[cfg(feature = "client")]
    pub fn ime(&mut self, f: &mut InputFocus, event: &bevy::window::Ime) {
        use bevy::window::Ime;
        if !self.active(f) {
            return;
        }
        match event {
            Ime::Preedit { value, cursor, .. } => {
                self.preedit.clone_from(value);
                self.cursor = *cursor;
                self.ended = value.is_empty();
                f.composing = true;
            }
            Ime::Commit { value, .. } => {
                if !value.is_empty() {
                    self.replace(value)
                }
                self.clear_preedit();
                self.ended = true;
                f.composing = true;
            }
            Ime::Disabled { .. } => {
                self.clear_preedit();
                self.ended = true;
            }
            Ime::Enabled { .. } => {}
        }
    }
    fn clear_preedit(&mut self) {
        self.preedit.clear();
        self.cursor = None;
        self.ended = false;
    }
    /// After draining edges, release the composition fence and clear hidden preedit.
    pub fn finish_frame(&mut self, f: &mut InputFocus) {
        if !self.active(f) || !f.composing {
            self.clear_preedit()
        } else if self.ended {
            self.clear_preedit();
            f.composing = false;
        }
    }
    fn close(&mut self) {
        self.mode = None;
        self.set(String::new());
        self.draft.clear();
        self.clear_preedit();
    }
    fn recall(&mut self, kind: TextMode, previous: bool) {
        if self.index == self.history.len() {
            self.draft.clone_from(&self.text)
        }
        let mut i = self.index;
        loop {
            if previous {
                let Some(prev) = i.checked_sub(1) else { return };
                i = prev;
            } else if i < self.history.len() {
                i += 1;
            } else {
                return;
            }
            if self.history.get(i).is_none_or(|e| e.kind == kind) {
                break;
            }
        }
        self.index = i;
        self.set(
            self.history
                .get(i)
                .map(|e| &e.text)
                .unwrap_or(&self.draft)
                .clone(),
        );
    }
    fn adjacent(&self, left: bool) -> usize {
        if left {
            self.text[..self.caret]
                .grapheme_indices(true)
                .next_back()
                .map_or(0, |(i, _)| i)
        } else {
            self.caret
                + self.text[self.caret..]
                    .graphemes(true)
                    .next()
                    .map_or(0, str::len)
        }
    }
    /// Forward pop and composition effects even without a mapped edit.
    pub fn route(
        &mut self,
        f: &mut InputFocus,
        r: &FocusRoute,
        edit: Option<Edit>,
    ) -> Option<TextIntent> {
        let kind = self.mode?;
        if r.owner != self.control {
            return None;
        }
        match r.effect {
            Effect::Pop => {
                self.close();
                return None;
            }
            Effect::Composition => {
                self.clear_preedit();
                return None;
            }
            Effect::Gesture => return None,
            Effect::Action => {}
        }
        if !self.active(f)
            || f.composing
            || !matches!(r.event.phase, Phase::Press | Phase::Activate)
        {
            return None;
        }
        let action = edit?;
        match action {
            Edit::Submit => {
                if self.text.trim().is_empty() {
                    return None;
                }
                let intent = TextIntent {
                    kind,
                    text: std::mem::take(&mut self.text),
                };
                self.history.push(intent.clone());
                if self.history.len() > 32 {
                    self.history.remove(0);
                }
                f.update(&Event::Pop);
                self.close();
                return Some(intent);
            }
            Edit::Previous | Edit::Next => self.recall(kind, matches!(action, Edit::Previous)),
            Edit::SelectAll => {
                self.anchor = 0;
                self.caret = self.text.len();
            }
            Edit::Left(extend) | Edit::Right(extend) => {
                let left = matches!(action, Edit::Left(_));
                self.caret = if extend || self.anchor == self.caret {
                    self.adjacent(left)
                } else if left {
                    self.selection().start
                } else {
                    self.selection().end
                };
                if !extend {
                    self.anchor = self.caret
                }
            }
            Edit::Backspace | Edit::Delete => {
                if self.anchor == self.caret {
                    self.anchor = self.adjacent(matches!(action, Edit::Backspace))
                }
                self.replace("");
            }
        }
        None
    }
    /// Retire this field and its history. Dispose the view stack on teardown.
    pub fn dispose(&mut self, f: &mut InputFocus) {
        if self.active(f) {
            f.update(&Event::Pop)
        }
        self.close();
        self.disposed = true;
        self.history.clear();
    }
}
