//! Host-driven inventory, crafting and radial presentation. Route input through
//! InputFocus first. No workflow advances simulation or edits host quantities.
use super::{
    focus::{FocusRoute, InputFocus},
    grid::*,
};
use std::{collections::VecDeque, f64::consts::TAU};

/// One sector, clockwise from twelve o'clock.
pub struct RadialSector {
    /// Host action.
    pub action: String,
    /// Disabled sectors can be highlighted but never committed.
    pub enabled: bool,
}
struct Hold {
    device: String,
    start: u64,
    sector: Option<usize>,
}
/// One hold on an existing HUD or modal. Escape cancels the gesture in place.
pub struct HoldSelector {
    action: String,
    threshold: u64,
    dead_zone: f64,
    hysteresis: f64,
    hold: Option<Hold>,
}
/// Current paint and single release effect.
#[derive(Default, Debug)]
pub struct RadialStep {
    /// Show the ring.
    pub open: bool,
    /// Tap or enabled sector.
    pub action: Option<String>,
}
impl HoldSelector {
    /// Hold duration in host ticks, dead zone in input units, hysteresis in radians.
    pub fn new(action: &str, threshold: u64, dead_zone: f64, hysteresis: f64) -> Self {
        Self {
            action: action.into(),
            threshold,
            dead_zone,
            hysteresis,
            hold: None,
        }
    }
    /// Highlight index including disabled sectors.
    pub fn selected(&self) -> Option<usize> {
        self.hold.as_ref()?.sector
    }
    /// Feed routed edges immediately, then sample each tick (including blur).
    /// Pointer offsets, stick or digital axes use screen coordinates.
    pub fn update(
        &mut self,
        focus: &mut InputFocus,
        now: u64,
        [x, y]: [f64; 2],
        sectors: &[RadialSector],
        route: Option<&FocusRoute>,
    ) -> RadialStep {
        let event = route.map(|r| &r.event);
        if let Some(e) = event
            && e.action == self.action
            && e.phase == Phase::Press
            && focus.capture(&e.device, Some(&e.action))
        {
            self.hold = Some(Hold {
                device: e.device.clone(),
                start: now,
                sector: None,
            });
        }
        let Some(h) = &mut self.hold else {
            return RadialStep::default();
        };
        let release = event.is_some_and(|e| {
            e.device == h.device && e.action == self.action && e.phase == Phase::Release
        });
        if !release && focus.pointer_owner() != Some(&h.device) {
            self.hold = None;
            return RadialStep::default();
        }
        let open = now.saturating_sub(h.start) >= self.threshold;
        if open {
            let n = sectors.len();
            if n == 0 || !x.is_finite() || !y.is_finite() || x.hypot(y) <= self.dead_zone {
                h.sector = None;
            } else {
                let width = TAU / n as f64;
                let angle = x.atan2(-y);
                let keep = h.sector.is_some_and(|i| {
                    let d = angle - i as f64 * width;
                    i < n && d.sin().atan2(d.cos()).abs() <= width / 2. + self.hysteresis
                });
                if !keep {
                    h.sector = Some(
                        ((angle / width + 0.5).floor() as isize).rem_euclid(n as isize) as usize,
                    )
                }
            }
        }
        if !release {
            return RadialStep { open, action: None };
        }
        let action = if open {
            h.sector
                .map(|i| &sectors[i])
                .filter(|s| s.enabled)
                .map(|s| s.action.clone())
        } else {
            Some(self.action.clone())
        };
        self.hold = None;
        RadialStep {
            open: false,
            action,
        }
    }
}

/// Authoritative ingredient row.
pub struct Ingredient {
    /// Host item.
    pub id: String,
    /// Per craft.
    pub units: u32,
    /// Free stock, excluding reservations.
    pub available: u32,
    /// Already committed to other work.
    pub reserved: u32,
}
impl Ingredient {
    /// Deficit at the selected batch size.
    pub fn missing(&self, count: u32) -> u64 {
        (u64::from(self.units) * u64::from(count)).saturating_sub(self.available.into())
    }
}
/// Host recipe list entry.
pub struct CraftRecipe {
    /// Stable identity.
    pub id: String,
    /// Authorized batch sizes.
    pub counts: Vec<u32>,
    /// Live materials.
    pub inputs: Vec<Ingredient>,
}
/// Host-ordered job. Retain completed rows until removed by the host.
pub struct CraftJob {
    /// Unique job identity.
    pub id: String,
    /// Recipe identity.
    pub recipe: String,
    /// Scheduled start.
    pub start: u64,
    /// Scheduled completion.
    pub finish: u64,
    /// Permission to withdraw.
    pub cancellable: bool,
}
impl CraftJob {
    /// Time left in the job, excluding waiting time. Use the host's simulation clock.
    pub fn remaining(&self, now: u64) -> u64 {
        self.finish.saturating_sub(now.max(self.start))
    }
    /// Presentation only. Never creates items.
    pub fn progress(&self, now: u64) -> f64 {
        let left = self.remaining(now);
        if left == 0 {
            1.
        } else {
            1. - left as f64 / (self.finish - self.start) as f64
        }
    }
    /// Disable locally once the deadline passes. The host settles races.
    pub fn can_cancel(&self, now: u64) -> bool {
        self.cancellable && self.remaining(now) > 0
    }
}
/// Latest committed workstation state.
pub struct Workstation {
    /// Station's revisioned queue slot.
    pub endpoint: Endpoint,
    /// Available recipe list.
    pub recipes: Vec<CraftRecipe>,
    /// In host order.
    pub jobs: Vec<CraftJob>,
}
/// Station mutation.
#[derive(serde::Serialize, Debug)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum CraftCommand {
    /// Request a batch.
    Enqueue {
        /// Recipe identity.
        recipe: String,
        /// Authorized quantity.
        count: u32,
    },
    /// Request withdrawal.
    Cancel {
        /// Stable job identity.
        job: String,
    },
}
/// Station effects on the host transaction channel.
#[derive(serde::Serialize, Debug)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum CraftRequest {
    /// Validate against the committed station.
    Commit {
        /// Session-issued identity.
        #[serde(flatten)]
        transaction: Transaction,
        /// Requested change.
        command: CraftCommand,
    },
    /// Read back a missing answer without resubmitting.
    Reconcile(Transaction),
}
/// Keep this lane across close and reopen.
pub struct CraftQueue {
    view: String,
    next: u64,
    pending: Option<(Transaction, bool)>,
}
impl CraftQueue {
    /// Use a distinct session identity.
    pub fn new(view: &str) -> Self {
        Self {
            view: view.into(),
            next: 1,
            pending: None,
        }
    }
    /// Disable mutation controls until the decision arrives.
    pub fn pending(&self) -> bool {
        self.pending.is_some()
    }
    /// Issue one permitted action from a routed activation.
    pub fn request(
        &mut self,
        station: &Workstation,
        now: u64,
        command: CraftCommand,
    ) -> Option<CraftRequest> {
        let enabled = match &command {
            CraftCommand::Enqueue { recipe, count } => {
                *count > 0
                    && station
                        .recipes
                        .iter()
                        .any(|r| r.id == *recipe && r.counts.contains(count))
            }
            CraftCommand::Cancel { job } => station
                .jobs
                .iter()
                .any(|j| j.id == *job && j.can_cancel(now)),
        };
        if self.pending() || !enabled {
            return None;
        }
        let e = &station.endpoint;
        let transaction = Transaction {
            view: self.view.clone(),
            request_id: self.next,
            resource: e.resource.clone(),
            generation: e.generation,
            slot: e.slot.clone(),
            expected_revision: e.revision,
        };
        self.next += 1;
        self.pending = Some((transaction.clone(), false));
        Some(CraftRequest::Commit {
            transaction,
            command,
        })
    }
    /// Settled receipt or one read-back request. Ignore duplicates and unrelated decisions.
    pub fn resolve(&mut self, r: Receipt) -> (Option<Receipt>, Option<CraftRequest>) {
        if let Some((tx, reading)) = &mut self.pending
            && r.view == tx.view
            && r.request_id == tx.request_id
            && r.resource == tx.resource
            && r.generation == tx.generation
        {
            match r.status {
                Status::Unknown => {
                    if !*reading {
                        *reading = true;
                        return (None, Some(CraftRequest::Reconcile(tx.clone())));
                    }
                }
                Status::Pending => {}
                _ => {
                    self.pending = None;
                    return (Some(r), None);
                }
            }
        }
        (None, None)
    }
}

/// Stable search and category projection before laying out the two panes.
/// Supply host-localized search keys and ranks. Equal ranks retain host order.
pub fn visible_slots<'a>(
    slots: &'a [Slot],
    describe: impl Fn(&Slot) -> (&str, &str, i64),
    search: &str,
    category: Option<&str>,
) -> Vec<&'a Slot> {
    let term = search.to_lowercase();
    let mut rows = slots
        .iter()
        .filter_map(|s| {
            let (name, group, rank) = describe(s);
            (category.is_none_or(|c| c == group) && name.to_lowercase().contains(&term))
                .then_some((rank, s))
        })
        .collect::<Vec<_>>();
    rows.sort_by_key(|r| r.0);
    rows.into_iter().map(|(_, s)| s).collect()
}
/// Storage identity independent of its revision.
#[derive(Clone, PartialEq, Eq)]
pub struct ContainerId {
    /// Resource key.
    pub resource: String,
    /// Host lifetime.
    pub generation: u64,
}
impl ContainerId {
    fn owns(&self, s: &Slot) -> bool {
        self.resource == s.endpoint.resource && self.generation == s.endpoint.generation
    }
}
/// Reason a stack remains visible.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub enum TakeReason {
    /// No more room.
    Capacity,
    /// No authorized quick route.
    Unavailable,
    /// Replaced or changed.
    Stale,
    /// Host rejection.
    Refused,
    /// Host cancellation.
    Cancelled,
}
/// Outcome of a single grid transfer within the explicit scope.
#[derive(Debug, serde::Serialize)]
pub struct TakeOutcome {
    /// Source ID.
    pub id: String,
    /// Confirmed units.
    pub moved: u32,
    /// Original units not moved by this request.
    pub remaining: u32,
    /// Explanation for leftovers.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<TakeReason>,
}
struct PairSlot {
    id: String,
    endpoint: Endpoint,
    stack: Option<String>,
    quantity: u32,
}
impl From<&Slot> for PairSlot {
    fn from(s: &Slot) -> Self {
        Self {
            id: s.id.clone(),
            endpoint: s.endpoint.clone(),
            stack: s.stack.clone(),
            quantity: s.quantity,
        }
    }
}
impl PairSlot {
    fn matches(&self, s: &Slot) -> bool {
        let e = &self.endpoint;
        s.id == self.id
            && s.endpoint.resource == e.resource
            && s.endpoint.generation == e.generation
            && s.endpoint.slot == e.slot
    }
    fn outcome(self, moved: u32, reason: Option<TakeReason>) -> TakeOutcome {
        TakeOutcome {
            id: self.id,
            moved,
            remaining: self.quantity - moved,
            reason,
        }
    }
}
/// One shared grid spanning both panes, with at most one outstanding transfer.
pub struct ContainerPair {
    grid: SlotGrid,
    bag: ContainerId,
    chest: ContainerId,
    selected: Option<PairSlot>,
    queue: VecDeque<PairSlot>,
    pending: Option<(PairSlot, u32)>,
    held: bool,
    awaiting: bool,
    last: Option<u64>,
    edge: u64,
    active: bool,
    closed: bool,
    focus: Option<String>,
    view: String,
    /// Per-source outcomes retained until the next bulk gesture.
    pub outcomes: Vec<TakeOutcome>,
}
impl ContainerPair {
    /// Use distinct view identities on each opening.
    pub fn new(view: &str, bag: ContainerId, chest: ContainerId) -> Self {
        Self {
            grid: SlotGrid::new(view),
            bag,
            chest,
            selected: None,
            queue: VecDeque::new(),
            pending: None,
            held: false,
            awaiting: false,
            last: None,
            edge: 0,
            active: true,
            closed: false,
            focus: None,
            view: view.into(),
            outcomes: vec![],
        }
    }
    /// Reopen after draining decisions. The remembered slot survives layout changes.
    pub fn reopen(&mut self, view: &str) -> bool {
        if !self.closed || self.awaiting || view == self.view {
            return false;
        }
        self.grid = SlotGrid::new(view);
        self.view = view.into();
        self.closed = false;
        self.active = true;
        self.last = None;
        true
    }
    /// Withdraw the surface and release its modal when true.
    pub fn closed(&self) -> bool {
        self.closed
    }
    /// Bulk gesture in progress.
    pub fn busy(&self) -> bool {
        self.pending.is_some() || !self.queue.is_empty()
    }
    fn next(&mut self, f: &mut Frame) -> Option<PairSlot> {
        let item = self.queue.pop_front()?;
        let targets = f
            .snapshot
            .iter()
            .filter(|s| s.enabled && self.bag.owns(s))
            .map(|s| s.id.clone())
            .collect::<Vec<_>>();
        let Some(slot) = f
            .snapshot
            .iter_mut()
            .find(|s| item.matches(s) && item.stack == s.stack && item.quantity == s.quantity)
        else {
            self.outcomes.push(item.outcome(0, Some(TakeReason::Stale)));
            return None;
        };
        slot.routes.retain(|r| targets.contains(&r.id));
        if !slot.enabled
            || !slot
                .routes
                .iter()
                .any(|r| r.quick && r.operation != Operation::Swap)
        {
            self.outcomes
                .push(item.outcome(0, Some(TakeReason::Unavailable)));
            return None;
        }
        Some(item)
    }
    fn settle(&mut self, out: &Step, source: Option<PairSlot>) {
        if let Some(slot) = source {
            if let Some(Request::Commit {
                command: Command::Transfer { legs },
                ..
            }) = out.requests.first()
            {
                self.pending = Some((slot, legs.iter().map(|l| l.quantity).sum()));
            } else {
                self.outcomes
                    .push(slot.outcome(0, Some(TakeReason::Capacity)))
            }
        }
        if let Some(r) = out.results.first()
            && let Some((slot, amount)) = self.pending.take()
        {
            let (moved, reason) = match r.status {
                Status::Accepted => (
                    amount,
                    (amount < slot.quantity).then_some(TakeReason::Capacity),
                ),
                Status::Stale => (0, Some(TakeReason::Stale)),
                Status::Cancelled => (0, Some(TakeReason::Cancelled)),
                _ => (0, Some(TakeReason::Refused)),
            };
            self.outcomes.push(slot.outcome(moved, reason));
        }
    }
    /// Supply a fresh frame of routed events, both grids and refreshed snapshots
    /// with receipts. Pass None for lost permission, range or lifetime. A take
    /// gesture names the exact eligible chest slots, once, on activation.
    pub fn step<'a>(
        &mut self,
        f: &'a mut Frame,
        access: Option<&ContainerId>,
        take: Option<&[String]>,
    ) -> Step<'a> {
        if access != Some(&self.chest) || f.events.iter().any(|e| matches!(e, Event::Dispose)) {
            self.closed = true;
            self.queue.clear();
        }
        if let Some(scope) = take
            && !self.closed
            && !self.busy()
            && !self.held
            && !self.awaiting
        {
            self.outcomes.clear();
            self.queue = f
                .snapshot
                .iter()
                .filter(|s| {
                    s.stack.is_some()
                        && s.quantity > 0
                        && self.chest.owns(s)
                        && scope.contains(&s.id)
                })
                .map(PairSlot::from)
                .collect();
        }
        let bulk = self.busy();
        let restore = f
            .snapshot
            .iter()
            .find(|s| s.enabled && self.selected.as_ref().is_some_and(|m| m.matches(s)))
            .map(|s| s.id.clone());
        let events = std::mem::take(&mut f.events);
        if self.closed {
            f.events.push(Event::Dispose)
        } else if let Some(control) = restore.clone()
            && self.focus.as_ref() != Some(&control)
        {
            f.events.push(Event::Focus { control })
        }
        for mut e in events {
            match &mut e {
                Event::Action(a) if self.last.is_some_and(|last| last >= a.edge) => continue,
                Event::Action(a) => {
                    self.last = Some(a.edge);
                    if bulk {
                        continue;
                    }
                    a.edge = self.edge;
                    self.edge += 1
                }
                Event::Blur => self.active = false,
                Event::Resume => self.active = true,
                _ => {}
            }
            f.events.push(e)
        }
        let source = if self.pending.is_none()
            && self.active
            && !f
                .events
                .iter()
                .any(|e| matches!(e, Event::Blur | Event::Push { .. }))
        {
            self.next(f)
        } else {
            None
        };
        if let Some(item) = &source {
            f.bindings = vec![Binding {
                action: "quick".into(),
                command: Intent::Quick,
            }];
            f.events.push(Event::Focus {
                control: item.id.clone(),
            });
            f.events.push(Event::Action(Action {
                action: "quick".into(),
                device: "bulk".into(),
                point: None,
                phase: Phase::Activate,
                edge: self.edge,
            }));
            self.edge += 1;
            if let Some(control) = restore {
                f.events.push(Event::Focus { control })
            }
        }
        let out = self.grid.step(f);
        self.focus.clone_from(&out.focus);
        if !bulk && let Some(id) = &out.focus {
            self.selected = f.snapshot.iter().find(|s| s.id == *id).map(PairSlot::from);
        }
        self.held = out.ghost.is_some();
        self.awaiting = !out.requests.is_empty() || (self.awaiting && out.results.is_empty());
        self.settle(&out, source);
        out
    }
}
