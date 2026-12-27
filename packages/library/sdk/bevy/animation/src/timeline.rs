use super::CueKind;
use serde::{Deserialize, Serialize};
use std::sync::Arc;

/// The meaning of the event, independent of its delivery resource.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CueSemantic {
    /// Generic host-defined event.
    Event,
    /// A scheduled limb touchdown.
    Footstep,
    /// A collision or strike.
    Impact,
    /// An authored hit pause.
    Hitstop,
    /// A damaging interval.
    HitWindow,
    /// Support hand engagement.
    GripWindow,
    /// An interruptible interval.
    CancelWindow,
    /// An invulnerability interval.
    IFrame,
    /// A visual effect.
    VfxTrigger,
    /// An audio resource.
    SoundCue,
    /// A projectile may be released.
    ProjectileRelease,
    /// A round may be inserted.
    ReloadInsert,
}

/// Values allowed in an authored payload.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum CueValue {
    /// A text value.
    Text(String),
    /// A finite number.
    Number(f64),
    /// A boolean.
    Flag(bool),
}

/// Scalar fields supplied by the author.
pub type CuePayload = std::collections::BTreeMap<String, CueValue>;

/// One normalized boundary in animation extras.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CueRecord {
    /// Clip-local occurrence identity. Both ends of a window share this ID.
    pub event_id: String,
    /// Normalized clip position, including the exact endpoint.
    pub phase: f64,
    /// Boundary kind.
    pub edge: CueEdge,
    /// Delivery category.
    pub kind: CueKind,
    /// Resource name or authored channel.
    pub name: String,
    /// Gameplay meaning.
    pub semantic: CueSemantic,
    /// Foot identity from the contact schedule.
    pub foot: Option<String>,
    /// Optional actor-local anchor, socket or joint.
    pub anchor: Option<String>,
    /// Host data.
    #[serde(default)]
    pub payload: CuePayload,
}

/// The clip-local part of a delivery identity.
#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct CuePosition {
    /// Canonical clip identity, shared between its action aliases.
    pub clip: Arc<str>,
    /// Zero-based cycle of this play.
    pub cycle: u64,
    /// Delivered edge.
    pub edge: CueEdge,
}

/// The order at a tied phase is close, open, point.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CueEdge {
    /// Exclusive end of a window.
    Close,
    /// Inclusive start of a window.
    Open,
    /// Instantaneous occurrence.
    Point,
}

/// Why a window changed outside normal forward playback.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CueReason {
    /// Seek, phase transfer or regained authority.
    Seek,
    /// Stop, replacement or loss of authority.
    Interrupt,
}

/// One delivery from an ordered, immutable list of clip boundaries.
pub struct Crossing {
    /// Index of the boundary supplying the event data.
    pub index: usize,
    /// Owning playback cycle.
    pub cycle: u64,
    /// Boundary delivered to the observer.
    pub edge: CueEdge,
    /// Present only for reconciliation.
    pub reason: Option<CueReason>,
}

type Position = (u64, f64);

fn active(cues: &[Arc<CueRecord>], index: usize, at: Option<Position>) -> bool {
    let cue = &cues[index];
    at.is_some_and(|(_, phase)| {
        cue.phase <= phase
            && !cues[index + 1..]
                .iter()
                .take_while(|c| c.phase <= phase)
                .any(|c| c.edge == CueEdge::Close && c.event_id == cue.event_id)
    })
}

/// Cross (old, new] in forward order, including zero on entry. None means inactive.
/// Seeking changes only window ownership, even across cycles.
pub fn crossings(
    cues: &[Arc<CueRecord>],
    from: Option<Position>,
    to: Option<Position>,
    seek: bool,
    mut emit: impl FnMut(Crossing),
) {
    if cues.is_empty() || from == to {
        return;
    }
    if let Some((last, end)) = to
        && !seek
    {
        let (first, start) = from.unwrap_or((0, -1.0));
        assert!(
            (first, start) <= (last, end),
            "Reverse playback is unsupported"
        );
        for cycle in first..=last {
            for (index, cue) in cues.iter().enumerate() {
                if cycle == first && cue.phase <= start {
                    continue;
                }
                if cycle == last && cue.phase > end {
                    break;
                }
                emit(Crossing {
                    index,
                    cycle,
                    edge: cue.edge,
                    reason: None,
                });
            }
        }
        return;
    }
    let same_cycle = from.map(|p| p.0) == to.map(|p| p.0);
    let reason = Some(if to.is_some() {
        CueReason::Seek
    } else {
        CueReason::Interrupt
    });
    for (at, edge, owned, other) in [
        (from, CueEdge::Close, from, to),
        (to, CueEdge::Open, to, from),
    ] {
        if let Some((cycle, _)) = at {
            for (index, cue) in cues.iter().enumerate() {
                if cue.edge == CueEdge::Open
                    && active(cues, index, owned)
                    && (!same_cycle || !active(cues, index, other))
                {
                    emit(Crossing {
                        index,
                        cycle,
                        edge,
                        reason,
                    });
                }
            }
        }
    }
}
