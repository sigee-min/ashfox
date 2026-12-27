use serde::{Deserialize, Serialize};

/// A committed storage location, independent of display order.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
pub struct Endpoint {
    /// Host resource identity.
    pub resource: String,
    /// Resource lifetime.
    pub generation: u64,
    /// Stable local address.
    pub slot: String,
    /// Committed version.
    pub revision: u64,
}
impl Endpoint {
    pub(super) fn matches(&self, other: &Self) -> bool {
        self.resource == other.resource
            && self.generation == other.generation
            && self.slot == other.slot
    }
}
/// Host-authorized operation.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Operation {
    /// Combine compatible stacks.
    Merge,
    /// Deposit in an empty slot.
    Move,
    /// Exchange entire stacks.
    Swap,
}
/// One permitted destination in host order.
#[derive(Clone, Debug, Deserialize)]
pub struct Route {
    /// Destination control.
    pub id: String,
    /// Permitted transfer.
    pub operation: Operation,
    /// Eligible for automatic routing.
    #[serde(default)]
    pub quick: bool,
}
/// Host snapshot and skin inputs for one cell.
#[derive(Clone, Debug, Deserialize)]
pub struct Slot {
    /// Unique control identity.
    pub id: String,
    /// Stable resource address.
    pub endpoint: Endpoint,
    /// Logical x, y, width and height.
    pub bounds: [f64; 4],
    /// Interaction permission.
    pub enabled: bool,
    /// Committed hotbar choice.
    #[serde(default)]
    pub selected: bool,
    /// Stable identity until stack replacement.
    pub stack: Option<String>,
    /// Committed units.
    pub quantity: u32,
    /// Maximum units.
    pub capacity: u32,
    /// Remaining durability fraction.
    pub durability: Option<f64>,
    /// Clockwise fraction from twelve o'clock.
    pub cooldown: Option<f64>,
    /// Host skin key.
    pub tier: Option<String>,
    /// Unique permitted destinations in priority order.
    #[serde(default)]
    pub routes: Vec<Route>,
    /// Optional second card identity.
    pub comparison: Option<String>,
}
/// Semantic input independent of device.
#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Intent {
    /// Pick or place the whole held amount.
    Primary,
    /// Pick a rounded-up half or offer one.
    Secondary,
    /// Automatically fill partial then empty destinations.
    Quick,
    /// Clear transient presentation.
    Cancel,
    /// One-based hotbar position.
    Number(u8),
    /// Signed hotbar steps.
    Wheel(i32),
}
/// Remappable host action.
#[derive(Debug, Deserialize)]
pub struct Binding {
    /// Host action ID.
    pub action: String,
    /// Mapped intent.
    pub command: Intent,
}
/// Edge within a gesture.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Phase {
    /// Begin capture.
    Press,
    /// End capture.
    Release,
    /// Capture lost.
    Cancel,
    /// Atomic activation, including focused input.
    Activate,
}
/// Host decision.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Status {
    /// Committed.
    Accepted,
    /// Host declined.
    Refused,
    /// Revision mismatch.
    Stale,
    /// Still in progress.
    Pending,
    /// Withdrawn.
    Cancelled,
    /// Reconcile once before retry.
    Unknown,
}
/// Receipt identity and outcome.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Receipt {
    /// View lifetime.
    pub view: String,
    /// Monotonic request identity.
    pub request_id: u64,
    /// Primary resource.
    pub resource: String,
    /// Primary lifetime.
    pub generation: u64,
    /// Host decision.
    pub status: Status,
}
/// Ordered device edge.
#[derive(Debug, Deserialize)]
pub struct Action {
    /// Monotonic edge number shared across devices.
    pub edge: u64,
    /// Host binding ID.
    pub action: String,
    /// Input owner.
    pub device: String,
    /// Gesture phase.
    pub phase: Phase,
    /// Viewport pixels or focused activation.
    pub point: Option<[f64; 2]>,
}
/// Ordered session events.
#[derive(Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Event {
    /// Device edge.
    Action(Action),
    /// Host response.
    Result(Receipt),
    /// Update pointer location.
    Move {
        /// Pointer identity.
        device: String,
        /// Viewport pixels.
        point: [f64; 2],
    },
    /// Lost device.
    Disconnect {
        /// Device identity.
        device: String,
    },
    /// Set focus.
    Focus {
        /// Control identity.
        control: String,
    },
    /// Save focus.
    Push {
        /// Control identity.
        control: String,
    },
    /// Restore focus.
    Pop,
    /// Suspend input.
    Blur,
    /// Resume input.
    Resume,
    /// Close while draining outstanding decisions.
    Dispose,
}
/// Physical viewport.
#[derive(Debug, Deserialize)]
pub struct Viewport {
    /// Pixel width.
    pub width: f64,
    /// Pixel height.
    pub height: f64,
    /// Pixels per logical unit.
    pub scale: f64,
    /// Left, top, right, bottom.
    pub insets: [f64; 4],
}
/// One committed host frame.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Frame {
    /// Strictly increasing step.
    pub tick: u64,
    /// Controls in paint order.
    pub snapshot: Vec<Slot>,
    /// Safe area.
    pub viewport: Viewport,
    /// Ordered edges and receipts.
    pub events: Vec<Event>,
    /// One mapping per action.
    pub bindings: Vec<Binding>,
    /// Ordered control IDs.
    pub hotbar: Vec<String>,
    /// Wheel belongs to the scrolling layer.
    #[serde(default)]
    pub scrolling: bool,
    /// Logical size per comparison card.
    pub card: Option<[f64; 2]>,
    /// Skin preference.
    #[serde(default)]
    pub reduced_motion: bool,
}
/// One destination of an atomic transfer.
#[derive(Clone, Debug, Serialize)]
pub struct Leg {
    /// Checked together with the source.
    pub endpoint: Endpoint,
    /// Host-permitted operation.
    pub operation: Operation,
    /// Units offered.
    pub quantity: u32,
}
/// Atomic mutation.
#[derive(Clone, Debug, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Command {
    /// Select the addressed hotbar slot.
    Select,
    /// Apply all legs or none.
    Transfer {
        /// Ordered destinations.
        legs: Vec<Leg>,
    },
}
/// Identity shared by commit and read-only reconciliation.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Transaction {
    /// View lifetime.
    pub view: String,
    /// Monotonic request number.
    pub request_id: u64,
    /// Source resource.
    pub resource: String,
    /// Source lifetime.
    pub generation: u64,
    /// Source address.
    pub slot: String,
    /// Source version.
    pub expected_revision: u64,
}
/// Effects for the host.
#[derive(Clone, Debug, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Request {
    /// Validate all revisions atomically.
    Commit {
        /// Primary identity.
        #[serde(flatten)]
        transaction: Transaction,
        /// Requested operation.
        command: Command,
    },
    /// Read the outcome without reapplying a mutation.
    Reconcile(Transaction),
}
/// Count-bearing presentation only.
#[derive(Clone, Debug, Serialize)]
pub struct Held {
    /// Source control.
    pub id: String,
    /// Source version.
    pub endpoint: Endpoint,
    /// Stack identity.
    pub stack: String,
    /// Units withheld from the painted source.
    pub quantity: u32,
    /// Input owner.
    pub device: String,
}
/// Pointer ownership.
#[derive(Clone, Debug, Serialize)]
pub struct Capture {
    /// Source control.
    pub id: String,
    /// Captured version.
    pub endpoint: Endpoint,
    /// Owning device.
    pub device: String,
    /// Initiating action.
    pub action: String,
}
/// Native capture change.
#[derive(Debug, Serialize)]
#[serde(tag = "kind", content = "owner", rename_all = "camelCase")]
pub enum Change {
    /// Acquire.
    Take(Capture),
    /// Release on completion.
    Release(Capture),
    /// Release without submitting.
    Cancel(Capture),
}
/// Sprite control state.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum State {
    /// Pointer over.
    Hover,
    /// Captured.
    Pressed,
    /// Focus target.
    Focused,
    /// Awaiting host.
    Pending,
}
/// Render inputs referencing the committed skin data.
#[derive(Debug)]
pub struct Control<'a> {
    /// Source skin and layout.
    pub slot: &'a Slot,
    /// Display count after reserving the ghost.
    pub quantity: u32,
    /// Includes pending selection.
    pub selected: bool,
    /// Ordered transient states.
    pub states: Vec<State>,
}
/// One measured card.
#[derive(Debug, Serialize)]
pub struct Card {
    /// Host content key.
    pub id: String,
    /// Logical safe-area bounds.
    pub bounds: [f64; 4],
}
/// Output of a single fixed step.
#[derive(Debug, Default)]
pub struct Step<'a> {
    /// Handled action IDs.
    pub consumed: Vec<String>,
    /// Pointer ownership changes.
    pub captures: Vec<Change>,
    /// Ordered host effects.
    pub requests: Vec<Request>,
    /// Settled receipts.
    pub results: Vec<Receipt>,
    /// Logical viewport size.
    pub size: [f64; 2],
    /// Skin preference.
    pub reduced_motion: bool,
    /// Current focus.
    pub focus: Option<String>,
    /// Slot presentation in paint order.
    pub controls: Vec<Control<'a>>,
    /// Reserved stack.
    pub ghost: Option<Held>,
    /// Pointer or focused center.
    pub anchor: Option<[f64; 2]>,
    /// Tooltip and comparison.
    pub cards: Vec<Card>,
}
