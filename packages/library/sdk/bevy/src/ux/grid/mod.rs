//! Revisioned inventory gestures for a host-driven fixed update.
//! Feed mapped input edges in order. Apply commits atomically in the host and
//! keep stepping after disposal until the outstanding decision drains.
mod types;
pub use types::*;

#[derive(Clone)]
struct Pending {
    tx: Transaction,
    command: Command,
    reconciling: bool,
}
type Focus = (String, Endpoint);

/// Transient state for one view lifetime. Never stores an inventory.
#[derive(Clone, bevy::prelude::Resource)]
pub struct SlotGrid {
    view: String,
    tick: Option<u64>,
    edge: Option<u64>,
    next: u64,
    focus: Option<Focus>,
    stack: Vec<Option<Focus>>,
    pointer: Option<(String, [f64; 2])>,
    capture: Option<Capture>,
    held: Option<Held>,
    pending: Option<Pending>,
    blurred: bool,
    disposed: bool,
}
impl Frame {
    fn logical(&self, [x, y]: [f64; 2]) -> [f64; 2] {
        let v = &self.viewport;
        [(x - v.insets[0]) / v.scale, (y - v.insets[1]) / v.scale]
    }
    fn size(&self) -> [f64; 2] {
        let v = &self.viewport;
        let [w, h] = self.logical([v.width - v.insets[2], v.height - v.insets[3]]);
        [w.max(0.), h.max(0.)]
    }
    fn slot(&self, id: &str) -> Option<&Slot> {
        self.snapshot.iter().find(|s| s.id == id && s.enabled)
    }
    fn live(&self, focus: &Option<Focus>) -> Option<&Slot> {
        let (id, e) = focus.as_ref()?;
        self.slot(id).filter(|s| e.matches(&s.endpoint))
    }
    fn hit(&self, point: [f64; 2]) -> Option<&Slot> {
        let [x, y] = self.logical(point);
        let [w, h] = self.size();
        if x < 0. || y < 0. || x >= w || y >= h {
            return None;
        }
        self.snapshot.iter().rev().find(|s| {
            let [u, v, w, h] = s.bounds;
            x >= u && y >= v && x < u + w && y < v + h
        })
    }
    fn choice(&self, intent: Intent) -> Option<&Slot> {
        let n = self.hotbar.len() as i64;
        let index = match intent {
            Intent::Number(i @ 1..=9) => usize::from(i - 1),
            Intent::Wheel(d) if !self.scrolling && d != 0 && n > 0 => {
                let start = self
                    .hotbar
                    .iter()
                    .position(|id| self.snapshot.iter().any(|s| s.id == *id && s.selected))
                    .map_or(if d > 0 { -1 } else { 0 }, |i| i as i64);
                (start + i64::from(d)).rem_euclid(n) as usize
            }
            _ => return None,
        };
        self.slot(self.hotbar.get(index)?).filter(|s| !s.selected)
    }
    fn plan(&self, source: &Slot, mut amount: u32, target: Option<&Slot>) -> Vec<Leg> {
        let mut legs = Vec::new();
        for op in [Operation::Merge, Operation::Move, Operation::Swap] {
            for route in source.routes.iter().filter(|r| {
                r.operation == op
                    && target.map_or(r.quick && op != Operation::Swap, |s| s.id == r.id)
            }) {
                let Some(s) = self.slot(&route.id) else {
                    continue;
                };
                if s.id == source.id || (op == Operation::Move) != (s.quantity == 0) {
                    continue;
                }
                let quantity = if op == Operation::Swap {
                    if amount != source.quantity
                        || amount > s.capacity
                        || s.quantity > source.capacity
                    {
                        continue;
                    }
                    amount
                } else {
                    amount.min(s.capacity.saturating_sub(s.quantity))
                };
                if quantity == 0 {
                    continue;
                }
                legs.push(Leg {
                    endpoint: s.endpoint.clone(),
                    operation: op,
                    quantity,
                });
                amount -= quantity;
                if amount == 0 {
                    return legs;
                }
            }
        }
        legs
    }
    fn cards(&self, s: &Slot, [x, y]: [f64; 2]) -> Vec<Card> {
        let Some([w, h]) = self.card else {
            return vec![];
        };
        let [width, height] = self.size();
        let n = if s.comparison.is_some() { 2. } else { 1. };
        let vertical = w * n > width && h * n <= height;
        let (cols, rows) = if vertical { (1., n) } else { (n, 1.) };
        let (w, h) = (w.min(width / cols), h.min(height / rows));
        let fit = |p: f64, span: f64, limit: f64| {
            if p + span <= limit { p } else { p - span }
                .min(limit - span)
                .max(0.)
        };
        let (x, y) = (fit(x, w * cols, width), fit(y, h * rows, height));
        std::iter::once(&s.id)
            .chain(&s.comparison)
            .enumerate()
            .map(|(i, id)| Card {
                id: id.clone(),
                bounds: [
                    x + if vertical { 0. } else { w * i as f64 },
                    y + if vertical { h * i as f64 } else { 0. },
                    w,
                    h,
                ],
            })
            .collect()
    }
}

impl SlotGrid {
    /// Allocate a distinct view ID for each opening.
    pub fn new(view: impl Into<String>) -> Self {
        Self {
            view: view.into(),
            tick: None,
            edge: None,
            next: 1,
            focus: None,
            stack: vec![],
            pointer: None,
            capture: None,
            held: None,
            pending: None,
            blurred: false,
            disposed: false,
        }
    }
    fn source<'a>(&self, f: &'a Frame) -> Option<&'a Slot> {
        let h = self.held.as_ref()?;
        f.slot(&h.id)
            .filter(|s| s.endpoint.matches(&h.endpoint) && s.stack.as_ref() == Some(&h.stack))
    }
    fn cancel(&mut self, out: &mut Step) {
        if let Some(owner) = self.capture.take() {
            out.captures.push(Change::Cancel(owner))
        }
        self.held = None;
    }
    fn submit(&mut self, s: &Slot, command: Command, out: &mut Step) {
        let e = &s.endpoint;
        let tx = Transaction {
            view: self.view.clone(),
            request_id: self.next,
            resource: e.resource.clone(),
            generation: e.generation,
            slot: e.slot.clone(),
            expected_revision: e.revision,
        };
        self.next += 1;
        out.requests.push(Request::Commit {
            transaction: tx.clone(),
            command: command.clone(),
        });
        self.pending = Some(Pending {
            tx,
            command,
            reconciling: false,
        });
    }
    fn resolve(&mut self, f: &Frame, r: &Receipt, out: &mut Step) {
        let Some(p) = &mut self.pending else { return };
        let tx = &p.tx;
        if r.view != tx.view
            || r.request_id != tx.request_id
            || r.resource != tx.resource
            || r.generation != tx.generation
        {
            return;
        }
        match r.status {
            Status::Unknown => {
                if !p.reconciling {
                    out.requests.push(Request::Reconcile(tx.clone()));
                    p.reconciling = true
                }
                return;
            }
            Status::Pending => return,
            _ => {}
        }
        out.results.push(r.clone());
        let p = self.pending.take().unwrap();
        let source = self.source(f);
        if let (Status::Accepted, Some(s), Some(mut h), Command::Transfer { legs }) =
            (r.status, source, self.held.take(), p.command)
        {
            h.quantity -= legs[0].quantity;
            if s.endpoint.revision > p.tx.expected_revision
                && h.quantity > 0
                && h.quantity <= s.quantity
            {
                h.endpoint = s.endpoint.clone();
                self.held = Some(h);
            }
        }
    }
    fn release(&mut self, out: &mut Step) {
        if let Some(owner) = self.capture.take() {
            out.captures.push(Change::Release(owner));
        }
    }
    fn gesture(
        &mut self,
        f: &Frame,
        a: &Action,
        intent: Intent,
        target: Option<&Slot>,
        out: &mut Step,
    ) {
        if a.phase == Phase::Cancel {
            return self.cancel(out);
        }
        if self.capture.is_some() != (a.phase == Phase::Release) {
            return;
        }
        let Some(t) = target.filter(|s| s.enabled) else {
            return self.cancel(out);
        };
        self.focus = Some((t.id.clone(), t.endpoint.clone()));
        let drag = self.capture.is_some();
        if self.capture.as_ref().is_some_and(|o| o.id == t.id) {
            return self.release(out);
        }
        let quick = matches!(intent, Intent::Quick);
        let secondary = matches!(intent, Intent::Secondary);
        let (source, legs) = if let Some(h) = &self.held {
            let Some(s) = self.source(f) else {
                return self.cancel(out);
            };
            if s.id == t.id || quick {
                return self.cancel(out);
            }
            (
                s,
                f.plan(s, if !drag && secondary { 1 } else { h.quantity }, Some(t)),
            )
        } else {
            let Some(stack) = &t.stack else { return };
            if t.quantity == 0 {
                return;
            }
            if !quick {
                self.held = Some(Held {
                    id: t.id.clone(),
                    endpoint: t.endpoint.clone(),
                    stack: stack.clone(),
                    quantity: if secondary {
                        t.quantity.div_ceil(2)
                    } else {
                        t.quantity
                    },
                    device: a.device.clone(),
                });
                if a.phase == Phase::Press {
                    let owner = Capture {
                        id: t.id.clone(),
                        endpoint: t.endpoint.clone(),
                        device: a.device.clone(),
                        action: a.action.clone(),
                    };
                    out.captures.push(Change::Take(owner.clone()));
                    self.capture = Some(owner);
                }
                return;
            }
            (t, f.plan(t, t.quantity, None))
        };
        if legs.is_empty() {
            return self.cancel(out);
        }
        self.release(out);
        self.submit(source, Command::Transfer { legs }, out);
    }
    fn action(&mut self, f: &Frame, a: &Action, out: &mut Step) {
        if self.edge.is_some_and(|e| e >= a.edge) {
            return;
        }
        self.edge = Some(a.edge);
        if self.blurred {
            return;
        }
        let target = a.point.map_or_else(|| f.live(&self.focus), |p| f.hit(p));
        let intent = f
            .bindings
            .iter()
            .find(|b| b.action == a.action)
            .map(|b| b.command);
        let choice = matches!(intent, Some(Intent::Number(_) | Intent::Wheel(_)));
        if self.capture.is_none()
            && (intent.is_none() || (!choice && target.is_none() && self.held.is_none()))
        {
            return;
        }
        out.consumed.push(a.action.clone());
        if self.capture.as_ref().is_some_and(|o| o.device != a.device) {
            return;
        }
        if matches!(intent, Some(Intent::Cancel)) {
            return self.cancel(out);
        }
        if let Some(o) = &self.capture {
            if o.action != a.action {
                return;
            }
            if choice || intent.is_none() {
                return self.cancel(out);
            }
        }
        let Some(intent) = intent else { return };
        if self.pending.is_some() {
            return;
        }
        if choice {
            if self.held.is_none()
                && matches!(a.phase, Phase::Activate | Phase::Press)
                && let Some(s) = f.choice(intent)
            {
                self.submit(s, Command::Select, out)
            }
            return;
        }
        self.pointer = a.point.map(|p| (a.device.clone(), p));
        self.gesture(f, a, intent, target, out)
    }
    fn route(&mut self, f: &Frame, e: &Event, out: &mut Step) {
        match e {
            Event::Result(r) => self.resolve(f, r, out),
            _ if self.disposed => {}
            Event::Action(a) => self.action(f, a, out),
            Event::Blur | Event::Dispose => {
                self.cancel(out);
                self.pointer = None;
                self.blurred = true;
                if matches!(e, Event::Dispose) {
                    self.disposed = true;
                    self.focus = None;
                    self.stack.clear()
                }
            }
            Event::Resume => self.blurred = false,
            _ if self.blurred => {}
            Event::Move { device, point } => {
                if self.capture.as_ref().is_none_or(|o| o.device == *device) {
                    self.pointer = Some((device.clone(), *point))
                }
            }
            Event::Disconnect { device } => {
                if self.held.as_ref().is_some_and(|h| h.device == *device) {
                    self.cancel(out)
                }
                if self.pointer.as_ref().is_some_and(|(d, _)| d == device) {
                    self.pointer = None
                }
            }
            Event::Focus { control } | Event::Push { control } => {
                if matches!(e, Event::Focus { .. }) {
                    self.pointer = None
                }
                if let Some(s) = f.slot(control) {
                    if matches!(e, Event::Push { .. }) {
                        self.stack.push(self.focus.take());
                        self.cancel(out)
                    } else if self.capture.is_some() {
                        self.cancel(out)
                    }
                    self.focus = Some((s.id.clone(), s.endpoint.clone()))
                }
            }
            Event::Pop => {
                self.cancel(out);
                if let Some(saved) = self.stack.pop() {
                    self.focus = f.live(&saved).map(|s| (s.id.clone(), s.endpoint.clone()))
                }
            }
        }
    }
    /// Consume ordered events once. Panics on non-increasing ticks or invalid scale.
    pub fn step<'a>(&mut self, f: &'a Frame) -> Step<'a> {
        assert!(self.tick.is_none_or(|t| f.tick > t));
        assert!(f.viewport.scale.is_finite() && f.viewport.scale > 0.);
        self.tick = Some(f.tick);
        let mut out = Step {
            size: f.size(),
            reduced_motion: f.reduced_motion,
            ..Default::default()
        };
        if f.live(&self.focus).is_none() {
            self.focus = None
        }
        if self.pending.is_none()
            && self
                .held
                .as_ref()
                .is_some_and(|h| self.source(f).is_none_or(|s| s.endpoint != h.endpoint))
        {
            self.cancel(&mut out)
        }
        for e in &f.events {
            self.route(f, e, &mut out)
        }
        if self.disposed {
            return out;
        }
        let focus = if self.blurred {
            None
        } else {
            f.live(&self.focus)
        };
        out.focus = focus.map(|s| s.id.clone());
        let hover = self.pointer.as_ref().and_then(|(_, p)| f.hit(*p));
        let target = if self.pointer.is_some() { hover } else { focus };
        out.anchor = self
            .pointer
            .as_ref()
            .map(|(_, p)| f.logical(*p))
            .or_else(|| {
                focus.map(|s| {
                    let [x, y, w, h] = s.bounds;
                    [x + w / 2., y + h / 2.]
                })
            });
        out.ghost = self.held.clone().filter(|h| {
            self.source(f)
                .is_some_and(|s| s.endpoint == h.endpoint && s.quantity >= h.quantity)
        });
        if out.ghost.is_none()
            && let (Some(t), Some(p)) = (target.filter(|s| s.enabled), out.anchor)
        {
            out.cards = f.cards(t, p)
        }
        let choice = self
            .pending
            .as_ref()
            .filter(|p| matches!(p.command, Command::Select))
            .and_then(|p| {
                f.snapshot.iter().find(|s| {
                    s.enabled
                        && s.endpoint.slot == p.tx.slot
                        && s.endpoint.resource == p.tx.resource
                        && s.endpoint.generation == p.tx.generation
                        && s.endpoint.revision == p.tx.expected_revision
                        && f.hotbar.contains(&s.id)
                })
            });
        for s in &f.snapshot {
            let mut states = vec![];
            if s.enabled && hover.is_some_and(|c| c.id == s.id) {
                states.push(State::Hover)
            }
            if self.capture.as_ref().is_some_and(|o| o.id == s.id) {
                states.push(State::Pressed)
            }
            if focus.is_some_and(|c| c.id == s.id) {
                states.push(State::Focused)
            }
            let mut selected = s.selected;
            if let Some(p) = &self.pending {
                let same = p.tx.resource == s.endpoint.resource
                    && p.tx.generation == s.endpoint.generation;
                if same {
                    states.push(State::Pending)
                }
                if let Some(t) = choice
                    && f.hotbar.contains(&s.id)
                {
                    selected = s.id == t.id;
                }
            }
            let quantity = s.quantity
                - out
                    .ghost
                    .as_ref()
                    .filter(|h| h.id == s.id)
                    .map_or(0, |h| h.quantity);
            out.controls.push(Control {
                slot: s,
                quantity,
                selected,
                states,
            });
        }
        out
    }
}

#[test]
fn replay_grid() {
    use serde_json::{Value, from_value, json, to_value};
    let data: Value = serde_json::from_str(include_str!("traces.json")).unwrap();
    let mut grid = SlotGrid::new("grid");
    for (tick, row) in data["steps"].as_array().unwrap().iter().enumerate() {
        let mut frame = data["frame"].clone();
        frame["events"] = row["events"].clone();
        frame["snapshot"] = data["snapshots"][row["snapshot"].as_str().unwrap()]
            .as_array()
            .unwrap()
            .iter()
            .map(|id| data["slots"][id.as_str().unwrap()].clone())
            .collect();
        frame["scrolling"] = json!(row["scrolling"] == true);
        frame["tick"] = json!(tick);
        let f: Frame = from_value(frame).unwrap();
        let step = grid.step(&f);
        let held = step.ghost.map_or(0, |g| g.quantity);
        assert_eq!(
            held + step.controls.iter().map(|s| s.quantity).sum::<u32>(),
            f.snapshot.iter().map(|s| s.quantity).sum::<u32>()
        );
        let captures = step
            .captures
            .iter()
            .map(|c| to_value(c).unwrap()["kind"].clone())
            .collect::<Vec<_>>();
        let results = step.results.iter().map(|r| r.status).collect::<Vec<_>>();
        let selected = step
            .controls
            .iter()
            .find(|s| s.selected)
            .map(|s| &s.slot.id);
        assert_eq!(
            json!([
                held,
                step.requests,
                step.consumed,
                captures,
                selected,
                results
            ]),
            row["expected"],
            "tick {tick}"
        );
        if let Some(cards) = row.get("cards") {
            assert_eq!(
                json!(step.cards.iter().map(|c| c.bounds).collect::<Vec<_>>()),
                *cards
            );
        }
    }
}
