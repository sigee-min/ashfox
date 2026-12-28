//! Harbor trading post. Run with --manifest-path examples/Cargo.toml and ASHFOX_REAL_EXPORT_DIR set.
mod image_node;
use ashfox_bevy::{
    foundation::{
        assets::game::{
            sprite::{SpriteDraw, SpriteView},
            ui::{BitmapRun, Face},
        },
        regional::spatial::{
            Path, Probe, SpatialAllowance, SpatialQuery, SpatialScratch, SpatialWorld,
        },
    },
    *,
};
pub mod delta;
use delta::DeltaBindings;
pub mod combat;
pub mod control;
pub mod interact;
pub mod mount;
pub mod navigation;
use combat::*;
use control::*;
use interact::*;
use mount::*;
#[cfg(test)]
use navigation::*;
pub mod ux;
pub mod view;
use bevy::{
    input::keyboard::KeyboardInput,
    math::DVec3 as V,
    prelude::*,
    window::{CursorOptions, Ime},
};
use serde::Deserialize;
use std::{
    collections::{BTreeMap, VecDeque},
    env,
};
use ux::{
    feedback::*,
    focus::*,
    grid::{
        self, Command, Event as Edge, Operation, Phase, Receipt, Request, Status, Transaction,
        Viewport,
    },
    workflows::*,
    world::*,
};
use view::*;

type Hint = (String, String, i32, i32, i32);

#[derive(Deserialize)]
struct Harbor {
    eye: [f64; 3],
    pitch: f64,
    reach: f64,
    notices: Notices,
    close: [i32; 4],
    #[serde(rename = "keysShown")]
    keys_shown: BTreeMap<String, [String; 2]>,
    hints: BTreeMap<String, Vec<Hint>>,
    wheel: Vec<(String, i32, i32)>,
    turns: u8,
    door: [f64; 3],
    panels: Vec<[i32; 3]>,
    cell: [i32; 3],
    title: String,
    bank: Vec<String>,
    keys: BTreeMap<String, String>,
    art: BTreeMap<String, String>,
    cost: u32,
    delay: u64,
    grid: grid::Frame,
}
#[derive(Deserialize)]
struct Notices {
    ticks: u64,
    order: [Notice; 2],
}
#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Notice {
    Pickup,
    Damage,
}
struct Order {
    due: u64,
    tx: Transaction,
    transfer: Option<Command>,
}
struct TradingPost {
    data: Harbor,
    pair: ContainerPair,
    queue: CraftQueue,
    chest: ContainerId,
    pending: VecDeque<Order>,
    open: bool,
    index: usize,
    craft: bool,
    built: bool,
    placed: bool,
    gathered: bool,
    message: String,
    held: Option<u32>,
    quantities: Vec<u32>,
}
impl TradingPost {
    fn new(data: Harbor) -> Self {
        let id = |name: &str| ContainerId {
            resource: name.into(),
            generation: 1,
        };
        let chest = id("chest");
        Self {
            data,
            pair: ContainerPair::new("stores", id("bag"), chest.clone()),
            queue: CraftQueue::new("bench"),
            chest,
            pending: default(),
            open: false,
            index: 0,
            craft: false,
            built: false,
            placed: false,
            gathered: false,
            message: String::new(),
            held: None,
            quantities: vec![],
        }
    }
    fn select(&mut self, index: usize) {
        let grid = &mut self.data.grid;
        self.index = index % grid.snapshot.len();
        grid.events.push(Edge::Focus {
            control: grid.snapshot[self.index].id.clone(),
        });
    }
    fn change(&mut self, i: usize, delta: i64) {
        let s = &mut self.data.grid.snapshot[i];
        s.quantity = (i64::from(s.quantity) + delta) as u32;
        s.stack = (s.quantity > 0).then(|| s.id.clone());
        s.endpoint.revision += 1;
    }
    fn approve(&mut self, order: &Order) -> Status {
        let tx = &order.tx;
        let slots = &self.data.grid.snapshot;
        let Some(command) = &order.transfer else {
            if tx.expected_revision != slots[1].endpoint.revision {
                return Status::Stale;
            }
            if self.built || slots[3].quantity == 0 || slots[1].quantity < self.data.cost {
                return Status::Refused;
            }
            self.change(1, -i64::from(self.data.cost));
            self.built = true;
            return Status::Accepted;
        };
        let Command::Transfer { legs } = command else {
            return Status::Refused;
        };
        let [leg] = legs.as_slice() else {
            return Status::Refused;
        };
        let i = if tx.slot == slots[0].id { 0 } else { 2 };
        let (from, to) = (&slots[i], &slots[i + 1]);
        if tx.resource != from.endpoint.resource
            || tx.generation != from.endpoint.generation
            || tx.expected_revision != from.endpoint.revision
            || leg.endpoint.revision != to.endpoint.revision
        {
            return Status::Stale;
        }
        if tx.slot != from.id
            || leg.endpoint != to.endpoint
            || leg.quantity > from.quantity
            || leg.quantity > to.capacity - to.quantity
        {
            return Status::Refused;
        }
        self.change(i, -i64::from(leg.quantity));
        self.change(i + 1, i64::from(leg.quantity));
        Status::Accepted
    }
    fn step(&mut self, tick: u64) {
        while self.pending.front().is_some_and(|o| o.due <= tick) {
            let order = self.pending.pop_front().unwrap();
            let status = self.approve(&order);
            self.message = match status {
                Status::Accepted => "Order filled",
                Status::Refused => "Equip the key and collect six coins",
                _ => "Stock changed",
            }
            .into();
            let tx = order.tx;
            let receipt = Receipt {
                view: tx.view,
                request_id: tx.request_id,
                resource: tx.resource,
                generation: tx.generation,
                status,
            };
            if order.transfer.is_some() {
                self.data.grid.events.push(Edge::Result(receipt))
            } else {
                self.queue.resolve(receipt);
            }
        }
        let frame = &mut self.data.grid;
        frame.tick = tick;
        for pair in frame.snapshot.chunks_exact_mut(2) {
            pair[0].routes[0].operation = if pair[1].quantity > 0 {
                Operation::Merge
            } else {
                Operation::Move
            };
        }
        let due = tick + self.data.delay;
        let step = self
            .pair
            .step(frame, self.open.then_some(&self.chest), None);
        self.held = step.ghost.map(|h| h.quantity);
        self.quantities.clear();
        for (i, c) in step.controls.iter().enumerate() {
            self.quantities.push(c.quantity);
            if Some(&c.slot.id) == step.focus.as_ref() {
                self.index = i
            }
        }
        for request in step.requests {
            if let Request::Commit {
                transaction,
                command,
            } = request
            {
                self.pending.push_back(Order {
                    due,
                    tx: transaction,
                    transfer: Some(command),
                });
            }
        }
        frame.events.clear();
        if !std::mem::take(&mut self.craft) {
            return;
        }
        let wallet = &frame.snapshot[1];
        let station = Workstation {
            endpoint: grid::Endpoint {
                resource: "bench".into(),
                slot: "queue".into(),
                ..wallet.endpoint.clone()
            },
            jobs: vec![],
            recipes: vec![CraftRecipe {
                id: "crate".into(),
                counts: vec![1],
                inputs: vec![Ingredient {
                    id: "coin".into(),
                    units: self.data.cost,
                    available: wallet.quantity,
                    reserved: 0,
                }],
            }],
        };
        if let Some(CraftRequest::Commit { transaction, .. }) = self.queue.request(
            &station,
            tick,
            CraftCommand::Enqueue {
                recipe: "crate".into(),
                count: 1,
            },
        ) {
            self.pending.push_back(Order {
                due,
                tx: transaction,
                transfer: None,
            });
        }
    }
}
#[derive(Resource)]
struct Session {
    host: TradingPost,
    entry: TextEntry,
    wheel: HoldSelector,
    bank: Vec<RadialSector>,
    prompt: WorldPrompt,
    feedback: Feedback,
    tick: u64,
    time: u64,
    sequence: u64,
    mode: String,
    verb: String,
    pending: Option<WorldUse>,
    ring: bool,
    yaw: f64,
    pitch: f64,
    notice_end: u64,
    pad: bool,
    ui: Handle<UiProduct>,
    proposal: Option<WorldPlacement>,
    scratch: SpatialScratch,
}
impl Session {
    fn route(
        &mut self,
        f: &mut InputFocus,
        mut r: FocusRoute,
        point: Option<[f64; 2]>,
        direction: [f64; 2],
    ) {
        let action = r.event.action.as_str();
        let press = r.event.phase == Phase::Press;
        let host = &mut self.host;
        if press && action == "chat" {
            self.notice_end = 0;
        }
        if r.owner == "chat" {
            let edit = match action {
                "chat" => Some(Edit::Submit),
                "erase" => Some(Edit::Backspace),
                "delete" => Some(Edit::Delete),
                "left" => Some(Edit::Left(false)),
                "right" => Some(Edit::Right(false)),
                "up" => Some(Edit::Previous),
                "down" => Some(Edit::Next),
                _ => None,
            };
            if let Some(intent) = self.entry.route(f, &r, edit) {
                host.message = intent.text
            }
            return;
        }
        if r.effect == Effect::Pop {
            if r.owner == "stores" {
                host.open = false
            }
            if r.owner == "pause" && host.open {
                host.data.grid.events.push(Edge::Resume)
            }
            return;
        }
        if r.owner == "pause" {
            return;
        }
        if press && action == "pause" {
            f.push(InputLayer::new(LayerKind::Pause, "pause"));
            if host.open {
                host.data.grid.events.push(Edge::Blur)
            }
            return;
        }
        if r.owner == "stores" {
            if press {
                match action {
                    "craft" => host.craft = true,
                    "left" => host.select(host.index + host.data.grid.snapshot.len() - 1),
                    "right" => host.select(host.index + 1),
                    _ => {}
                }
            }
            if press
                && action == "click"
                && let Some([x, y]) = point
            {
                let v = &host.data.grid.viewport;
                let [l, t, w, h] = host.data.close.map(f64::from);
                if (l..l + w).contains(&((x - v.insets[0]) / v.scale))
                    && (t..t + h).contains(&((y - v.insets[1]) / v.scale))
                {
                    f.update(&Edge::Pop);
                    host.open = false;
                    return;
                }
            }
            if matches!(action, "click" | "split") {
                r.event.point = point
            }
            host.data.grid.events.push(Edge::Action(r.event));
            return;
        }
        if let Some(choice) = self
            .wheel
            .update(f, self.tick, direction, &self.bank, Some(&r))
            .action
            .filter(|v| v != "wheel")
        {
            host.message = if choice == "Inspect" {
                format!(
                    "{} coins - {}",
                    host.data.grid.snapshot[1].quantity,
                    if host.built {
                        "Crate ready"
                    } else {
                        "No crate"
                    }
                )
            } else {
                choice.clone()
            };
            self.mode = choice
        }
        if !press || !f.playing() {
            return;
        }
        if action == "chat" {
            self.entry.open(f, TextMode::Chat, "");
        }
        if matches!(action, "use" | "click")
            && self.prompt.commit(f, |request| {
                self.pending = Some(request);
                InteractionStatus::Accepted
            }) == InteractionStatus::Denied
        {
            host.message = "Craft a crate before placing it".into()
        }
    }
    fn accept(&mut self, verb: &str, focus: &mut InputFocus) {
        let host = &mut self.host;
        match verb {
            "Open" => {
                host.message.clear();
                host.open = true;
                host.pair.reopen(&format!("stores{}", self.sequence - 1));
                host.select(host.index);
                focus.push(InputLayer::new(LayerKind::Modal, "stores"));
            }
            "Place" => {
                host.placed = true; // Bind the durable block edit here.
                host.message = "Crate placed".into();
            }
            _ => {
                host.gathered = true;
                host.placed = false;
                self.notice_end = self.time + host.data.notices.ticks;
                self.verb.clear();
                self.mode = "Stow".into();
                host.change(1, 1);
                self.feedback.pickup(self.tick * 2, self.time, "Coin", 1);
                self.feedback
                    .hit(self.tick * 2 + 1, self.time, [1., 0.], 0.4);
                host.message = "Gathered".into();
            }
        }
    }
    fn interact(
        &mut self,
        focus: &mut InputFocus,
        world: &mut SpatialWorld,
        credit: &mut SpatialAllowance,
        logic: &mut Interactions,
        commands: &mut Commands,
        forward: V,
    ) {
        let data = &self.host.data;
        let place = self.mode == "Place" && !self.host.placed && !self.host.gathered;
        let gather = (self.mode == "Gather" || self.host.placed) && !self.host.gathered;
        let verb = if place {
            "Place"
        } else if gather {
            "Gather"
        } else {
            "Open"
        };
        let id = |name: &str| AshfoxInstance {
            key: AssetKey::new(name).unwrap(),
            owner: 1,
        };
        let [x, y, z] = data.cell.map(f64::from);
        let mut check = |probe, path| {
            world
                .query(
                    &SpatialQuery {
                        origin: [x + 0.5, y + 0.51, z + 0.5],
                        probe,
                        path,
                        limit: 1,
                        layers: None,
                        exclude: None,
                    },
                    &mut self.scratch,
                    credit,
                )
                .status
        };
        let valid = place
            && self.host.built
            && check(
                Probe::Box {
                    half: [0.48, 0.49, 0.48],
                },
                Path::Overlap,
            ) == "miss"
            && check(
                Probe::Point,
                Path::Cast {
                    direction: [0., -1., 0.],
                    travel: 0.55,
                },
            ) == "hit";
        let placement = place.then_some(WorldPlacement {
            cell: data.cell,
            turns: data.turns,
            verdict: if valid {
                PlacementVerdict::Valid
            } else {
                PlacementVerdict::Denied
            },
        });
        let targets = [Interactable {
            target: id(verb),
            point: if place || gather {
                V::new(x + 0.5, y + 1., z + 0.5)
            } else {
                data.door.into()
            },
            prompt: verb.into(),
            exclusive: false,
            occupied: false,
            passage: None,
        }];
        let views = [InteractionView {
            actor: id("viewer"),
            eye: data.eye.into(),
            forward,
            reach: data.reach,
            min_cosine: 0.65,
        }];
        let pending = self.pending.take();
        let requests = pending
            .as_ref()
            .map_or(&[][..], |p| std::slice::from_ref(&p.command));
        let permit = |_: &InteractionCommand| {
            pending
                .as_ref()
                .is_none_or(|p| p.placement.is_none() || valid)
        };
        let step = || InteractionStep {
            tick: self.tick,
            views: &views,
            targets: &targets,
            commands: requests,
            permit: &permit,
        };
        let result = logic
            .step(world, &mut self.scratch, credit, step())
            .unwrap();
        let action = WorldAction {
            glyph: &data.keys_shown["use"][usize::from(self.pad)],
            verb,
            pressed: false,
            progress: None,
            placement,
        };
        let shown = self.prompt.present(
            focus,
            logic,
            &step(),
            result
                .focus
                .iter()
                .find(|f| f.phase != InteractionPhase::Exit),
            self.sequence + u64::from(pending.is_some()),
            action,
        );
        self.proposal = shown.as_ref().and_then(|v| v.placement);
        self.verb = shown
            .filter(|_| self.time >= self.notice_end)
            .map_or("", |v| v.verb)
            .into();
        if let Some(r) = result.results.first() {
            self.sequence += 1;
            if r.status == InteractionStatus::Accepted {
                if verb == "Open" {
                    let panels = data.panels.clone();
                    commands.queue(move |world: &mut World| {
                        let state = world.resource::<AshfoxRegionalState>();
                        let Some(base) = state.revision().cloned() else {
                            return;
                        };
                        let edits: Vec<_> = panels
                            .into_iter()
                            .filter_map(|cell| {
                                let [x, y, z] = cell.map(f64::from);
                                let mut hit = state
                                    .pick_block([x + 0.5, y + 0.5, z + 1.], [0., 0., -1.])
                                    .ok()??;
                                hit.value.state = 1;
                                (hit.cell == cell).then_some(hit)
                            })
                            .collect();
                        if !edits.is_empty() {
                            let _ = world.apply_edits(&base, &edits, &[]);
                        }
                    });
                }
                self.accept(verb, focus)
            } else {
                self.host.message = "Access denied".into()
            }
        }
    }
}

#[derive(Component)]
struct Crate;
fn start(
    mut commands: Commands,
    mut look: ResMut<AshfoxRegionalLook>,
    mut game: ResMut<Session>,
    mut input: ResMut<PlayerInput>,
    server: Res<AssetServer>,
    mut instances: ResMut<AshfoxInstanceMap>,
) {
    commands.set_state(AshfoxWorldPhase::Active);
    look.stage = Some(if env::var("ASHFOX_STAGE").as_deref() == Ok("night") {
        LookStage::Night
    } else {
        LookStage::Noon
    });
    let key = look.key.clone();
    let data = &game.host.data;
    input.bind(data.keys.iter().map(|(control, action)| PlayerBinding {
        control: control.clone(),
        action: action.clone(),
        scale: 1.,
        dead_zone: if control.starts_with("Pad") { 0.18 } else { 0. },
    }));
    let eye = V::from(data.eye);
    commands.spawn((
        Camera3d::default(),
        AshfoxLookCamera { key: key.clone() },
        FloatingOriginObserver,
        GridCell::default(),
        CellLocalOffset(eye),
        Transform::from_translation(eye.as_vec3()),
        bevy::core_pipeline::tonemapping::Tonemapping::AcesFitted,
    ));
    commands.spawn((
        DirectionalLight {
            shadow_maps_enabled: true,
            ..default()
        },
        AshfoxLookSun { key },
    ));
    commands.insert_resource(AshfoxRegionalWorld {
        blocks: Default::default(),
        key: AssetKey::new("harbor").unwrap(),
        current: "current.json".into(),
        sha256: None,
    });
    let prop = WorldPlacement {
        cell: data.cell,
        turns: data.turns,
        verdict: PlacementVerdict::Valid,
    };
    let root = spawn_gltf_instance(
        &mut commands,
        &server,
        &mut instances,
        AssetKey::new("crate").unwrap(),
        "quay://ux/models/spruce_chest/spruce_chest.glb",
        0,
    );
    commands
        .entity(root)
        .insert((Crate, placement_pose(prop, 1.), Visibility::Hidden));
    game.ui = server.load("ux/manifest.json");
}
fn text_input(
    mut game: ResMut<Session>,
    mut focus: ResMut<InputFocus>,
    mut keys: MessageReader<KeyboardInput>,
    mut ime: MessageReader<Ime>,
    mut changes: MessageReader<bevy::window::WindowFocused>,
) {
    let focus = &mut *focus;
    let Session { entry, host, .. } = &mut *game;
    for change in changes.read() {
        let edge = if change.focused {
            Edge::Resume
        } else {
            Edge::Blur
        };
        focus.update(&edge);
        host.data.grid.events.push(edge);
    }
    for e in ime.read() {
        entry.ime(focus, e)
    }
    for k in keys.read().filter(|k| k.state.is_pressed()) {
        if let Some(text) = k.text.as_deref().filter(|t| !t.contains(char::is_control)) {
            entry.insert(focus, text)
        }
    }
}
fn advance(
    mut game: ResMut<Session>,
    (mut input, mut focus): (ResMut<PlayerInput>, ResMut<InputFocus>),
    mut window: Single<(&mut Window, &mut CursorOptions)>,
    mut camera: Single<(&mut Transform, &mut Projection), With<Camera3d>>,
    mut world: ResMut<SpatialWorld>,
    mut credit: ResMut<SpatialAllowance>,
    mut logic: ResMut<Interactions>,
    mut commands: Commands,
) {
    let g = &mut *game;
    let (window, cursor) = &mut *window;
    let [width, height] = window.physical_size().as_dvec2().to_array();
    let scale = (width / 320.).min(height / 180.).floor().max(1.);
    let x = ((width / scale - 320.) / 2.).floor() * scale;
    let y = ((height / scale - 180.) / 2.).floor() * scale;
    g.host.data.grid.viewport = Viewport {
        width,
        height,
        scale,
        insets: [x, y, x, y],
    };
    let point = window
        .physical_cursor_position()
        .map(|p| p.as_dvec2().to_array());
    let mut direction = [
        input.axis("right") - input.axis("left") + input.axis("stickX"),
        input.axis("down") - input.axis("up") - input.axis("stickY"),
    ];
    if direction == [0., 0.]
        && let Some([x, y]) = point
    {
        direction = [
            (x - width / 2.) / scale / 48.,
            (y - height / 2.) / scale / 48.,
        ]
    }
    g.tick += 1;
    g.pad = input.using_pad;

    focus.drain(&mut input, "local", |f, r| g.route(f, r, point, direction));
    g.entry.finish_frame(&mut focus);
    g.ring = g
        .wheel
        .update(&mut focus, g.tick, direction, &g.bank, None)
        .open;
    let [dx, dy] = focus.finish_frame(&mut input, ["x", "y"]);
    g.yaw -= dx * 0.002 + focus.axis(&input, "stickX") * 0.04;
    g.pitch = (g.pitch - dy * 0.002 + focus.axis(&input, "stickY") * 0.04).clamp(-1.45, 1.45);
    if focus.target() != Some("pause") {
        g.time += 1
    }
    let (pose, projection) = &mut *camera;
    pose.rotation = Quat::from_euler(EulerRot::YXZ, g.yaw as f32, g.pitch as f32, 0.);
    if let Projection::Perspective(p) = &mut **projection {
        p.fov = if focus.aiming { 40_f32 } else { 62_f32 }.to_radians()
    }

    g.host.step(g.tick);
    g.interact(
        &mut focus,
        &mut world,
        &mut credit,
        &mut logic,
        &mut commands,
        pose.forward().as_dvec3(),
    );
    window.ime_enabled = g.entry.active(&focus);
    window.ime_position = Vec2::new((x + 40. * scale) as f32, (y + 166. * scale) as f32);
    focus.sync_cursor(window, cursor);
}
fn preview(
    game: Res<Session>,
    mut root: Single<(Entity, &mut Visibility), With<Crate>>,
    children: Query<&Children>,
    meshes: Query<&MeshMaterial3d<StandardMaterial>>,
    mut materials: ResMut<Assets<StandardMaterial>>,
) {
    let placed = game.host.placed;
    let (id, visibility) = &mut *root;
    if !placed && game.proposal.is_none() {
        visibility.set_if_neq(Visibility::Hidden);
        return;
    }
    visibility.set_if_neq(Visibility::Visible);
    let glow = if placed {
        Color::BLACK
    } else if game
        .proposal
        .is_some_and(|p| p.verdict == PlacementVerdict::Valid)
    {
        Color::srgb_u8(18, 104, 92)
    } else {
        Color::srgb_u8(140, 23, 23)
    };
    for handle in meshes.iter_many(children.iter_descendants(*id)).flatten() {
        if let Some(mut mat) = materials.get_mut(&handle.0)
            && mat.emissive != LinearRgba::from(glow)
        {
            mat.emissive = glow.into();
            mat.base_color.set_alpha(if placed { 1. } else { 0.6 });
            mat.alpha_mode = if placed {
                AlphaMode::Opaque
            } else {
                AlphaMode::Blend
            };
        }
    }
}
fn close(
    mut game: ResMut<Session>,
    mut focus: ResMut<InputFocus>,
    mut exit: MessageReader<AppExit>,
    mut input: ResMut<PlayerInput>,
    mut windows: Query<(&mut Window, &mut CursorOptions)>,
) {
    if exit.read().next().is_none() {
        return;
    }
    let focus = &mut *focus;
    let Session {
        entry, feedback, ..
    } = &mut *game;
    entry.dispose(focus);
    feedback.dispose();
    focus.update(&Edge::Dispose);
    input.clear();
    for (mut window, mut cursor) in &mut windows {
        window.ime_enabled = false;
        focus.sync_cursor(&mut window, &mut cursor)
    }
}
fn main() {
    let data: Harbor = serde_json::from_str(
        &std::fs::read_to_string(
            env::var("ASHFOX_SCENARIO").unwrap_or_else(|_| "examples/harbor.json".into()),
        )
        .unwrap(),
    )
    .unwrap();
    let bank = data
        .bank
        .iter()
        .map(|action| RadialSector {
            action: action.clone(),
            enabled: true,
        })
        .collect();
    let mut focus = InputFocus::new("back", "aim", AimMode::Hold);
    let mut hud = InputLayer::new(LayerKind::Hud, "hud");
    hud.dismissible = false;
    hud.actions = ["pause", "wheel", "chat", "click", "use"]
        .map(String::from)
        .to_vec();
    focus.push(hud);
    let session = Session {
        pitch: data.pitch,
        host: TradingPost::new(data),
        entry: TextEntry::new("chat"),
        wheel: HoldSelector::new("wheel", 8, 0.25, 0.08),
        bank,
        prompt: default(),
        feedback: Feedback::new(50),
        tick: 0,
        time: 0,
        sequence: 1,
        mode: "Stow".into(),
        verb: String::new(),
        pending: None,
        ring: false,
        yaw: 0.,
        notice_end: 0,
        pad: false,
        ui: default(),
        proposal: None,
        scratch: default(),
    };
    let mut app = App::new();
    let root = env::var("ASHFOX_REAL_EXPORT_DIR").unwrap();
    register_ashfox_glb_source(&mut app, "quay", &root, GlbDecodeLimits::default());
    app.add_plugins(
        DefaultPlugins
            .set(AssetPlugin {
                file_path: root,
                ..default()
            })
            .set(WindowPlugin {
                primary_window: Some(Window {
                    title: "Harbor".into(),
                    resolution: bevy::window::WindowResolution::new(1280, 720)
                        .with_scale_factor_override(1.),
                    ..default()
                }),
                ..default()
            }),
    );
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    app.add_plugins(bevy_gilrs::GilrsPlugin);
    control::install(&mut app);
    app.init_resource::<Mounts>()
        .init_resource::<Interactions>();
    app.add_plugins((AshfoxPlugins, PlayerInputPlugin))
        .insert_resource(AshfoxRegionalConfig {
            // Allow the debug build to stage the full Harbor atlas on a busy host.
            timeout: std::time::Duration::from_secs(180),
            ..default()
        })
        .add_observer(|failure: On<AshfoxRegionalWorldFailed>| {
            panic!("Harbor failed to load: {}", failure.message)
        })
        .insert_resource(focus)
        .insert_resource(session)
        .insert_resource(Time::<Fixed>::from_hz(50.))
        .add_systems(Last, close)
        .add_systems(Startup, start)
        .add_systems(PreUpdate, text_input)
        .add_systems(FixedUpdate, advance.run_if(resource_exists::<SpatialWorld>))
        .add_systems(
            Update,
            (preview, draw).run_if(resource_exists::<SpatialWorld>),
        )
        .run();
}
#[derive(PartialEq)]
enum Part {
    Art(String),
    Label(String, bool),
}
#[derive(PartialEq)]
struct Row {
    part: Part,
    bounds: [i32; 4],
}
#[derive(Default)]
struct Overlay {
    rows: Vec<Row>,
    live: Vec<(Row, Entity)>,
    layout: [i32; 3],
    widths: BTreeMap<String, i32>,
}
struct OverlayFrame<'a> {
    rows: &'a mut Vec<Row>,
    widths: &'a mut BTreeMap<String, i32>,
    face: &'a Face,
    pad: usize,
    gap: i32,
    key_padding: i32,
}
fn measure<'a>(face: &'a Face, text: &str) -> BitmapRun<'a> {
    face.measure(text).unwrap_or_else(|error| {
        warn!("{error}");
        face.measure(&error.to_string()).unwrap()
    })
}
impl OverlayFrame<'_> {
    fn art(&mut self, id: &str, x: i32, y: i32, w: i32, h: i32) {
        self.rows.push(Row {
            part: Part::Art(id.into()),
            bounds: [x, y, w, h],
        })
    }
    fn label(&mut self, text: impl Into<String>, cx: i32, y: i32, w: i32, gold: bool) {
        self.rows.push(Row {
            part: Part::Label(text.into(), gold),
            bounds: [cx - w / 2, y, w, 13],
        })
    }
    fn ribbon(&mut self, text: impl Into<String>, cx: i32, y: i32, w: i32, gold: bool) {
        self.art("ribbon", cx - w / 2, y, w, 24);
        self.label(text, cx, y + 6, w - 10, gold)
    }
    fn hint_width(&mut self, text: &str) -> i32 {
        if let Some(&width) = self.widths.get(text) {
            return width;
        }
        let width = measure(self.face, text).width as i32;
        self.widths.insert(text.into(), width);
        width
    }
    fn hint(&mut self, key: &str, word: &str, x: i32, y: i32, w: i32) {
        let cap = self.hint_width(key) + 2 * self.key_padding;
        let width = self.hint_width(word);
        let left = x + (w - cap - self.gap - width).div_euclid(2);
        self.art("cap", left, y, cap, 16);
        self.label(key, left + cap / 2, y + 2, cap, true);
        self.label(word, left + cap + self.gap + width / 2, y + 2, width, false);
    }
    fn hints(&mut self, data: &Harbor, id: &str) {
        for (action, word, x, y, w) in &data.hints[id] {
            self.hint(&data.keys_shown[action][self.pad], word, *x, *y, *w)
        }
    }
    fn inventory(&mut self, h: &TradingPost) {
        self.art("panel", 12, 6, 296, 168);
        self.art("title", 30, 14, 240, 24);
        self.label(&h.data.title, 150, 20, 224, true);
        let [x, y, w, height] = h.data.close;
        self.art("close", x, y, w, height);
        for (i, (slot, n)) in h.data.grid.snapshot.iter().zip(&h.quantities).enumerate() {
            let [x, y, ..] = slot.bounds.map(|v| v as i32);
            self.label(
                ["Till", "Purse", "Locker", "Hand"][i],
                x + 18,
                y - 14,
                58,
                false,
            );
            self.art(if i == h.index { "chosen" } else { "slot" }, x, y, 36, 36);
            if i == h.index {
                self.art("focus", x, y, 36, 36)
            }
            if *n > 0 {
                self.art(if i < 2 { "coin" } else { "tool" }, x + 10, y + 6, 16, 16)
            }
            self.label(n.to_string(), x + 18, y + 21, 28, true);
        }
        let status = if let Some(n) = h.held {
            format!("Holding {n} - Select destination")
        } else if !h.pending.is_empty() {
            "Waiting for confirmation".into()
        } else {
            h.message.clone()
        };
        if status.is_empty() {
            self.hints(&h.data, "take")
        } else {
            self.label(status, 160, 98, 276, false)
        }
        self.art("ribbon", 34, 115, 252, 24);
        self.hints(&h.data, if h.built { "ready" } else { "craft" });
        if !h.built {
            self.label(format!("Key + {} coins", h.data.cost), 210, 121, 114, true);
        }
        self.hints(&h.data, "stores");
    }
    fn radial(&mut self, g: &Session) {
        let selected = g.wheel.selected();
        for (i, (role, x, y)) in g.host.data.wheel.iter().enumerate() {
            if selected.is_some_and(|index| index * 2 == i) {
                self.art(&format!("{role}Lit"), *x, *y, 64, 64)
            } else {
                self.art(role, *x, *y, 64, 64)
            }
        }
        if selected.is_none() {
            self.art("centre", 148, 78, 24, 24);
        }
        for (i, sector) in g.bank.iter().enumerate() {
            self.art(
                &sector.action,
                [152, 205, 152, 99][i],
                [29, 82, 135, 82][i],
                16,
                [16, 16, 18, 16][i],
            )
        }
        if let Some(i) = selected {
            self.ribbon(&g.bank[i].action, 160, 78, 64, true)
        }
    }
    fn paint(&mut self, g: &mut Session, focus: &InputFocus) {
        let host = &g.host;
        if focus.target() == Some("pause") {
            self.art("ribbon", 56, 78, 208, 24);
            self.label("Paused", 107, 84, 74, true);
            self.hints(&host.data, "pause")
        } else if host.open {
            self.inventory(host)
        } else if g.entry.active(focus) {
            let (line, caret, _) = g.entry.line();
            let range = g.entry.visible(238., |v| v.chars().count() as f32 * 6.);
            let pre = g.entry.preedit().0;
            self.ribbon(
                format!(
                    "{}{pre}|{}",
                    &line[range.start..caret],
                    &line[caret..range.end]
                ),
                160,
                148,
                260,
                false,
            );
        } else if g.ring {
            self.radial(g)
        } else if focus.playing() {
            self.art("aim", 152, 82, 16, 16);
            if !g.verb.is_empty() {
                let y = if g.verb == "Open" { 106 } else { 42 };
                self.art("ribbon", 112, y, 96, 24);
                self.hint(
                    &host.data.keys_shown["use"][self.pad],
                    &g.verb,
                    130,
                    y + 4,
                    62,
                )
            }
            if g.verb.is_empty() || g.verb == "Open" || g.verb == "Place" && !host.built {
                self.art("ribbon", 26, 148, 268, 24);
                if host.message.is_empty() {
                    self.hints(&host.data, "hud")
                } else {
                    self.label(&host.message, 160, 154, 248, false)
                }
            }
            if g.time >= g.notice_end {
                return;
            }
            let cues = g.feedback.present(&FeedbackFrame {
                tick: g.time,
                yaw: g.yaw,
                status: vec![],
                health: 80.,
                threshold: 20.,
                viewport: Viewport {
                    width: 320.,
                    height: 184.,
                    scale: 1.,
                    insets: [0.; 4],
                },
                reduced_motion: false,
                high_contrast: false,
                opacity: None,
            });
            for kind in &host.data.notices.order {
                match kind {
                    Notice::Pickup => {
                        for p in &cues.pickups {
                            let y = p.bounds.y as i32;
                            self.art("ribbon", 218, y + 6, 88, 24);
                            self.art("coin", 228, y + 10, 16, 16);
                            self.label(format!("+{} {}", p.stack, p.id), 270, y + 12, 50, true);
                        }
                    }
                    Notice::Damage => {
                        for hit in &cues.hits {
                            let x = hit.x.round() as i32 - 14;
                            let y = hit.y.round() as i32 - 9;
                            self.art("minus", x, y, 10, 18);
                            self.art("one", x + 10, y, 8, 18);
                            self.art("two", x + 18, y, 10, 18);
                        }
                    }
                }
            }
        }
    }
}
fn draw(
    mut game: ResMut<Session>,
    focus: Res<InputFocus>,
    products: Res<Assets<UiProduct>>,
    mut ui: Local<Overlay>,
    mut commands: Commands,
) {
    let Some(product) = products.get(&game.ui) else {
        return;
    };
    let assets = product.0.as_ref().expect("Quay UI");
    let atlas = &assets.atlas;
    let ui = &mut *ui;
    let face = &assets.tokens.fonts["body"];
    let spacing = &assets.tokens.themes[&assets.tokens.default_theme].spacing;
    OverlayFrame {
        rows: &mut ui.rows,
        widths: &mut ui.widths,
        face,
        pad: usize::from(game.pad),
        gap: spacing["gap"] as i32,
        key_padding: spacing["key_padding"] as i32,
    }
    .paint(&mut game, &focus);
    let v = &game.host.data.grid.viewport;
    let layout = [v.insets[0] as i32, v.insets[1] as i32, v.scale as i32];
    let [left, top, s] = layout;
    let n = ui.rows.len();
    for (i, row) in ui.rows.drain(..).enumerate() {
        if ui.layout == layout && ui.live.get(i).is_some_and(|r| r.0 == row) {
            continue;
        }
        let [x, y, w, h] = row.bounds;
        let node = Node {
            position_type: PositionType::Absolute,
            left: px((left + x * s) as f32),
            top: px((top + y * s) as f32),
            width: px((w * s) as f32),
            height: px((h * s) as f32),
            overflow: Overflow::clip(),
            ..default()
        };
        let z = GlobalZIndex(i as i32);
        let entity = match &row.part {
            Part::Art(role) => {
                let view = SpriteView {
                    origin: IVec2::new(left + x * s, top + y * s),
                    size: UVec2::new(w as u32, h as u32),
                    scale: s as u32,
                    clip: None,
                    layer: i as i16,
                };
                let Some(SpriteDraw::Sprite(sprite, pose)) =
                    view.draw(atlas, &game.host.data.art[role]).unwrap()
                else {
                    panic!("expected visible sprite or stretch panel")
                };
                commands
                    .spawn((image_node::panel_node(sprite, pose), z))
                    .id()
            }
            Part::Label(text, gold) => {
                let color = if *gold {
                    Color::srgb_u8(244, 213, 138)
                } else {
                    Color::srgb_u8(244, 240, 227)
                };
                let run = measure(face, text);
                let origin = Vec2::new(((w * s - run.width as i32 * s) / 2) as f32, 0.);
                let glyphs = assets.draw(&run, origin, s as u32, color, None).unwrap();
                commands
                    .spawn((node, z))
                    .with_children(|parent| {
                        for (sprite, at) in glyphs {
                            parent.spawn(image_node::image_node(sprite, at));
                        }
                    })
                    .id()
            }
        };
        if let Some(old) = ui.live.get_mut(i) {
            commands.entity(old.1).despawn();
            *old = (row, entity)
        } else {
            ui.live.push((row, entity))
        }
    }
    ui.layout = layout;
    while ui.live.len() > n {
        commands.entity(ui.live.pop().unwrap().1).despawn();
    }
}

#[test]
fn capsule_travel() {
    use ashfox_bevy::foundation::regional::{spatial::*, *};
    use ashfox_bevy::{
        AshfoxInstanceMap as IM,
        animation::{AshfoxSocketMap, LocalTravel},
        gameplay::entities::{
            EntityCollider,
            EntityCommand::{Place, Ready},
            EntityPose, EntityStep,
        },
    };
    use bevy::math::DVec3;
    use serde_json::{Value, from_str, from_value};
    let data: Value = from_str(include_str!("../../spec/regionalVectors.json")).unwrap();
    let mut s = data["spatial"].clone();
    s["body"]["boxes"] = data["control"]["boxes"].clone();
    let b = read_spatial(s["body"].to_string().as_bytes()).unwrap();
    let (mut w, mut allowance) = SpatialWorld::new(
        from_value(s["revision"].clone()).unwrap(),
        1.,
        64,
        Default::default(),
    )
    .unwrap();
    let profile = CapsuleConfig {
        height: 1.75,
        radius: 0.25,
        step_height: 0.5,
        min_ground_y: 0.7,
        gravity: 10.,
        jump_speed: 4.,
        water_drag: 2.,
        buoyancy: 1.5,
    };
    let min = DVec3::new(0.5, 0., 0.5);
    let goal = min + 2. * DVec3::X;
    let grid = NavigationWindow {
        min,
        top: 4.,
        pitch: 1.,
        width: 5,
        depth: 1,
    };
    let mut stacked = Navigation::new(NavigationWindow { top: 51., ..grid }, profile);
    for (count, status) in [
        (17, NavigationStatus::Pending),
        (16, NavigationStatus::Path),
        (0, NavigationStatus::Unreachable),
    ] {
        s["body"]["boxes"] = (0..count)
            .map(|i| serde_json::json!(["terrain", 2, 0, i * 48 - 8, 0, 80, i * 48, 16]))
            .collect();
        let floors = read_spatial(s["body"].to_string().as_bytes()).unwrap();
        let tile = w.request(TileKey::new(0, 0, 0));
        assert!(w.publish(tile.prepare(&[Instance::new("e".into(), &floors, Frame::IDENTITY)])));
        let mut sample = SpatialReader {
            world: &w,
            scratch: &mut w.scratch(),
            allowance: &mut allowance,
        };
        stacked.advance(&mut sample, 0, None);
        let key = stacked.request(goal, Some(min));
        stacked.advance(&mut sample, 100, None);
        assert_eq!(stacked.route(key, None).status(), status);
    }
    let tile = w.request(TileKey::new(0, 0, 0));
    assert!(w.publish(tile.prepare(&[Instance::new("e".into(), &b, Frame::IDENTITY)])));
    let mut reader = SpatialReader {
        world: &w,
        scratch: &mut w.scratch(),
        allowance: &mut allowance,
    };
    let mut nav = Navigation::new(grid, profile);
    let field = nav.request(goal, None);
    let single = nav.request(goal, Some(min));
    let beyond = nav.request(goal + 2. * DVec3::X, Some(min));
    nav.advance(&mut reader, 1, None);
    assert_eq!(nav.route(single, None).status(), NavigationStatus::Pending);
    nav.advance(&mut reader, 20, None);
    let route = nav.route(field, Some(min));
    assert_eq!(route.status(), NavigationStatus::Path);
    assert_eq!(route.points(), &[min, DVec3::new(1.5, 0.5, 0.5), goal]);
    assert_eq!(nav.route(single, None).points(), route.points());
    assert_eq!(nav.route(beyond, None).status(), NavigationStatus::Partial);
    let mut combat = Combat::default();
    let scout = AshfoxInstance {
        key: AssetKey::new("scout").unwrap(),
        owner: 1,
    };
    let release = CombatCue {
        instance: scout.clone(),
        generation: 1,
        cycle: 0,
        event_id: "fire".into(),
        semantic: CueSemantic::ProjectileRelease,
        edge: CueEdge::Point,
        time: 0.25,
        end_seconds: 1.,
    };
    let shot = CombatShot::Ballistic(
        DVec3::new(1., 1., 0.5),
        DVec3::X * 2000.,
        DVec3::NEG_Y * 10.,
        0.02,
        0.01,
    );
    let actor = CombatBody {
        instance: &scout,
        equipment: &[],
        attacks: &[],
        hurt: &[],
    };
    combat.cue(release, Some(shot), false);
    let mut hits = vec![];
    assert!(combat.step(0., 1., &[actor], Some(&mut reader), |h| {
        hits.push((h.time, h.normal));
        false
    }));
    assert_eq!(hits.len(), 1);
    assert!((hits[0].0 - 0.25099).abs() < 1e-7);
    assert_eq!(hits[0].1, DVec3::NEG_X);
    let mut input = PlayerInput::default();
    input.inject("jump", 1.);
    input.inject("jump", 1.);
    assert_eq!(input.drain().count(), 1);
    assert_eq!(input.drain().count(), 0);
    use ux::{focus::*, grid::Event};
    let mut focus = InputFocus::new("back", "aim", AimMode::Hold);
    for key in ["aim", "bag", "fire", "back", "back"] {
        input.inject(key, 1.);
        input.inject(key, 0.);
    }
    let mut owners = vec![];
    focus.drain(&mut input, "player", |f, r| {
        if r.event.phase != ux::grid::Phase::Press {
            return;
        }
        owners.push(r.owner);
        match r.event.action.as_str() {
            "aim" => assert!(f.aiming),
            "bag" => {
                f.push(InputLayer::new(LayerKind::Modal, "bag"));
                f.update(&Event::Focus {
                    control: "slot".into(),
                });
            }
            "fire" => {
                f.push(InputLayer::new(LayerKind::Text, "name"));
            }
            "back" if f.cursor() => assert_eq!(f.target(), Some("slot")),
            _ => {}
        }
    });
    assert_eq!(owners, ["gameplay", "gameplay", "bag", "name", "bag"]);
    assert!(focus.playing() && !focus.aiming);
    use ux::{
        grid::Frame as GridFrame,
        workflows::{ContainerId, ContainerPair, TakeReason},
    };
    let grid_data: serde_json::Value =
        serde_json::from_str(include_str!("ux/grid/traces.json")).unwrap();
    let mut frame = grid_data["frame"].clone();
    let slots = &grid_data["slots"];
    frame["snapshot"] = serde_json::json!([slots["a-start"], slots["b-start"]]);
    let id = |r: &str| ContainerId {
        resource: r.into(),
        generation: 1,
    };
    let chest = id("chest");
    let harbor: serde_json::Value = serde_json::from_str(include_str!("harbor.json")).unwrap();
    let mut stores = ContainerPair::new("quay", id("bag"), chest.clone());
    for (tick, control, action) in [(1, "stock", "secondary"), (2, "bag", "primary")] {
        let mut f: GridFrame = serde_json::from_value(harbor["grid"].clone()).unwrap();
        f.tick = tick;
        f.viewport.scale = tick as f64;
        f.events = serde_json::from_value(serde_json::json!([
            {"kind":"focus","control":control},
            {"kind":"action","device":"local","edge":tick,"action":action,"phase":"activate"}
        ]))
        .unwrap();
        let step = stores.step(&mut f, Some(&chest), None);
        assert_eq!(step.consumed, [action]);
        assert_eq!(step.focus.as_deref(), Some(control));
        if tick == 1 {
            assert_eq!(step.ghost.unwrap().quantity, 4);
        } else {
            let order = serde_json::json!(step.requests);
            assert_eq!(order[0]["requestId"], 1);
            assert_eq!(order[0]["command"]["legs"][0]["quantity"], 4);
            assert_eq!(order[0]["command"]["legs"][0]["endpoint"]["slot"], "bag");
        }
    }
    let mut pair = ContainerPair::new("pair", id("bag"), chest.clone());
    for tick in 0..3 {
        frame["tick"] = serde_json::json!(tick);
        frame["events"] = serde_json::json!([]);
        if tick == 1 {
            frame["snapshot"][0]["quantity"] = serde_json::json!(8);
            frame["snapshot"][1]["quantity"] = serde_json::json!(3);
            frame["events"] = serde_json::json!([{"kind":"result","view":"pair","resource":"chest","generation":1,"requestId":1,"status":"accepted"}]);
        }
        let mut f: GridFrame = serde_json::from_value(frame.clone()).unwrap();
        let step = pair.step(
            &mut f,
            (tick != 2).then_some(&chest),
            (tick == 0).then_some(&["b".into()]),
        );
        assert_eq!(step.requests.len(), usize::from(tick == 0));
    }
    assert!(pair.closed());
    let outcome = &pair.outcomes[0];
    assert_eq!(
        (outcome.moved, outcome.remaining, outcome.reason),
        (3, 3, Some(TakeReason::Capacity))
    );
    use ux::feedback::*;
    let mut hud = Feedback::new(50);
    for id in [2, 1, 2] {
        hud.pickup(id, 0, "ore", 1)
    }
    let mut frame: FeedbackFrame = serde_json::from_value(serde_json::json!({
        "tick":1,"yaw":0,"health":1,"threshold":0.2,
        "viewport":{"width":320,"height":480,"scale":1,"insets":[8,12,8,16]},
        "status":[{"id":"air","stack":1,"priority":2,"expires":2}]
    }))
    .unwrap();
    hud.hit(3, 0, [-1., 1.], 1.);
    let first = hud.present(&frame);
    assert_eq!((first.pickups[0].stack, first.status.len()), (2, 1));
    frame.tick = 2;
    frame.yaw = std::f64::consts::PI;
    let turned = hud.present(&frame);
    assert!(turned.status.is_empty() && first.hits[0].x < 160. && turned.hits[0].x > 160.);
    let mut entry = TextEntry::new("chat");
    input.inject("walk", 1.);
    focus.drain(&mut input, "player", |_, _| {});
    entry.open(&mut focus, TextMode::Chat, "항");
    {
        let window = Entity::PLACEHOLDER;
        entry.ime(
            &mut focus,
            &bevy::window::Ime::Commit {
                window,
                value: "구".into(),
            },
        );
        input.inject("send", 1.);
        input.inject("send", 0.);
        focus.drain(&mut input, "player", |f, r| {
            assert!(entry.route(f, &r, Some(Edit::Submit)).is_none());
        });
        entry.finish_frame(&mut focus);
    }
    entry.insert(&focus, "👩‍🚀");
    for (key, edit) in [
        ("erase", Edit::Backspace),
        ("send", Edit::Submit),
        ("recall", Edit::Previous),
    ] {
        input.inject(key, 1.);
        input.inject(key, 0.);
        let mut command = Some(edit);
        focus.drain(&mut input, "player", |f, r| {
            if let Some(intent) = entry.route(f, &r, command.take()) {
                assert_eq!(intent.text, "항구");
                entry.open(f, TextMode::Chat, "");
            }
        });
    }
    assert_eq!(entry.line().0, "항구");
    entry.dispose(&mut focus);
    assert_eq!(focus.axis(&input, "walk"), 0.);
    let mut view = GameplayView::new(
        "scout".into(),
        ViewLimits {
            min_pitch: -1.5,
            max_pitch: 1.5,
            min_distance: 1.,
            max_distance: 8.,
            head_radius: 0.5,
        },
    );
    let mut frame = ViewFrame {
        mode: GameplayMode::Shoulder,
        pivot: DVec3::new(1., 1., 0.5),
        eye: None,
        yaw: std::f64::consts::FRAC_PI_2,
        pitch: 0.,
        distance: 4.,
        shoulder: 0.,
        aim: 0.,
        fov: 60.,
        aim_fov: 40.,
        cursor: None,
        target: None,
        cut: false,
    };
    for cut in [true, false] {
        let pose = view.update(&mut reader, frame, 0.02, 0.1, 2.).unwrap();
        assert_eq!(pose.camera_cut, cut);
        assert!((2.8..2.84).contains(&pose.position.x));
    }
    frame.mode = GameplayMode::Overhead;
    let pose = view.update(&mut reader, frame, 0.02, 0.1, 2.).unwrap();
    assert!(pose.occluded && (pose.position.x - 5.).abs() < 1e-9);
    let epoch = reader.world.epoch();
    let mut motion = CapsuleMotion::new(DVec3::new(0.5, 30., 0.5));
    let mut control = CapsuleControl::new(profile, None);
    for v in [DVec3::X * 0.6, DVec3::NEG_Y * 6000.] {
        control.step(
            &mut reader,
            epoch,
            &mut motion,
            Default::default(),
            CapsuleTravel::Host(v),
            1. / 60.,
        );
        assert_eq!(motion.status, "ok");
    }
    assert_eq!(reader.world.epoch(), epoch);
    assert!(motion.position.distance(DVec3::new(0.51, 0., 0.5)) < 1e-9);
    assert!(motion.rejected.y < 0. && motion.ground_id.is_some());
    let mut interactions = Interactions::default();
    let target = AshfoxInstance {
        key: AssetKey::new("token").unwrap(),
        owner: 1,
    };
    let cmd = InteractionCommand {
        actor: scout.clone(),
        target: target.clone(),
        sequence: 1,
        expected_revision: 0,
        action: InteractionAction::Use,
    };
    let mut scratch = w.scratch();
    let events = interactions
        .step(
            &mut w,
            &mut scratch,
            &mut allowance,
            InteractionStep {
                tick: 1,
                views: &[InteractionView {
                    actor: scout.clone(),
                    eye: frame.pivot,
                    forward: DVec3::X,
                    reach: 2.,
                    min_cosine: 0.9,
                }],
                targets: &[Interactable {
                    target,
                    point: frame.pivot + DVec3::X,
                    prompt: "Take".into(),
                    occupied: false,
                    exclusive: true,
                    passage: None,
                }],
                commands: &[cmd.clone(), cmd],
                permit: &|_| true,
            },
        )
        .unwrap();
    assert_eq!(events.results[0].status, InteractionStatus::Accepted);
    assert_eq!(events.results[1].status, InteractionStatus::Stale);
    let mut app = build_server_app(AssetPlugin::default());
    app.insert_resource(w).update();
    let w = app.world_mut();
    let mut body = b;
    body.boxes.clear();
    body.solids.truncate(1);
    body.frames.insert("shell".into(), Frame::IDENTITY);
    let body = std::sync::Arc::new(body);
    let host = w.spawn(Transform::from_xyz(0., 4., 4.)).id();
    let joint = w
        .spawn((Transform::from_xyz(1., 0., 0.), ChildOf(host)))
        .id();
    let child = w.spawn((Transform::IDENTITY, ChildOf(joint))).id();
    let mut sockets = AshfoxSocketMap::new();
    sockets.insert(SocketId::new("shell").unwrap(), joint);
    w.entity_mut(host).insert(sockets);
    let [parent, _] = [("host", host), ("child", child)].map(|(name, id)| {
        w.entity_mut(id).insert(EntityCollider {
            body: body.clone(),
            velocity: DVec3::ZERO,
        });
        let mut map = w.resource_mut::<IM>();
        let instance = map.adopt(AssetKey::new(name).unwrap(), id);
        map.command(&instance, Ready);
        instance
    });
    w.run_schedule(FixedUpdate);
    let epoch = w.resource::<SpatialWorld>().epoch();
    w.get_mut::<Transform>(joint).unwrap().translation.x = 2.;
    let moved = Transform::from_xyz(10., 4., 4.)
        .with_rotation(Quat::from_rotation_y(std::f32::consts::FRAC_PI_2));
    w.resource_mut::<IM>().command(&parent, Place(moved));
    let mut q: SpatialQuery = from_value(s["cases"][8]["query"].clone()).unwrap();
    q.layers = None;
    let inspect = move |world: Res<SpatialWorld>, mut credit: ResMut<SpatialAllowance>| {
        let mut scratch = world.scratch();
        for (origin, count) in [([1.5, 4.5, 4.0625], 0), ([10.0625, 4.5, 1.5], 2)] {
            q.origin = origin;
            let got = world.query(&q, &mut scratch, &mut credit);
            assert_eq!(got.hits.len(), count, "{origin:?}");
            assert_eq!(got.status, if count == 0 { "miss" } else { "hit" });
        }
        assert!(world.epoch() > epoch);
    };
    app.add_systems(
        FixedUpdate,
        inspect.in_set(EntityStep::Movement).run_if(run_once),
    );
    let w = app.world_mut();
    w.run_schedule(FixedUpdate);
    let pose = w.get::<EntityPose>(child).unwrap();
    assert!(pose.current.translation.distance(Vec3::new(10., 4., 2.)) < 1e-5);
    control::install(&mut app);
    let w = app.world_mut();
    let root = w.spawn(Transform::from_xyz(0.5, 0., 0.5)).id();
    let mut map = w.resource_mut::<IM>();
    let scout = map.adopt(AssetKey::new("scout").unwrap(), root);
    map.command(&scout, Ready);
    let motor = CapsuleMotor::new(profile, &scout);
    w.entity_mut(root).insert(motor);
    w.run_schedule(FixedUpdate);
    let trace: Vec<[f64; 4]> = from_value(data["control"]["trace"].clone()).unwrap();
    for [dx, x, y, id] in trace {
        w.get_mut::<EntityPose>(root).unwrap().travel = Some(LocalTravel {
            translation: DVec3::X * dx,
            radians: 0.,
        });
        w.run_schedule(FixedUpdate);
        let r = w.get::<CapsuleMotor>(root).unwrap().motion().unwrap();
        assert!(w.get::<EntityPose>(root).unwrap().travel.is_none());
        assert_eq!(
            w.get::<Transform>(root).unwrap().translation,
            r.position.as_vec3()
        );
        assert!(r.position.distance(DVec3::new(x, y, 0.5)) < 1e-9);
        assert!((r.actual.x + r.rejected.x - dx).abs() < 1e-9);
        assert_eq!(r.ground_id.as_deref().unwrap(), format!(r#"["e",{id}]"#));
        assert_eq!(r.status, if dx == 100. { "unknown" } else { "ok" });
    }
    use impact::{Contact, ImpactPlayback, Impacts, PlayImpact, play_impact};
    let matrix: ImpactMatrix = serde_json::from_str(r#"{"budgets":{},"bindings":[{"weapon":"blade","surface":"stone","bands":[{"speed":4,"sounds":null,"effect":null,"flash":null,"hitstopTicks":2,"shake":{"amplitude":0.02,"ticks":3}}]}]}"#).unwrap();
    w.resource_mut::<Impacts>().matrix = w.resource_mut::<Assets<ImpactMatrix>>().add(matrix);
    let tick = w.resource::<gameplay::entities::EntityTick>().0;
    let strike = PlayImpact {
        emitter: root,
        event_id: "tip".into(),
        occurrence: 0,
        cue: None,
        tick,
        point: Vec3::ZERO,
        normal: Vec3::Y,
        target: None,
        contact: Contact {
            weapon: "blade".into(),
            surface: "stone".into(),
            speed: 4.,
            intensity: 1.,
            seed: 7,
            slack: 2,
        },
    };
    let id = play_impact(w, strike).unwrap();
    w.run_schedule(Update);
    let hit = w.get::<ImpactPlayback>(id).unwrap();
    let sample = |dt, reduced| sample_impact(hit, tick as f64 + dt, true, 1., reduced);
    assert_eq!(sample(0., true), (0., Vec2::ZERO));
    assert!(sample(0., false).1.length() > 0.);
    assert_eq!(sample(3., false), (1., Vec2::ZERO));
}
