//! Harbor trading post. Run with --features session and ASHFOX_REAL_EXPORT_DIR set.
use ashfox_bevy::{
    foundation::{
        assets::game::sprite::{SpriteDraw, SpriteView},
        regional::{
            LeafMotion, TileKey,
            spatial::{
                Path, Probe, SpatialAllowance, SpatialBudget, SpatialQuery, SpatialScratch,
                SpatialWorld,
            },
        },
    },
    ux::{
        feedback::*,
        focus::*,
        grid::{
            self, Command, Event as Edge, Operation, Phase, Receipt, Request, Status, Transaction,
            Viewport,
        },
        workflows::*,
        world::*,
    },
    *,
};
use bevy::{
    input::keyboard::KeyboardInput,
    math::DVec3 as V,
    prelude::*,
    sprite::SpriteImageMode,
    ui::widget::NodeImageMode,
    window::{CursorOptions, Ime},
};
use serde::Deserialize;
use std::{
    collections::{BTreeMap, VecDeque},
    env,
};

#[derive(Deserialize)]
struct Harbor {
    eye: [f64; 3],
    door: [f64; 3],
    cell: [i32; 3],
    pivot: [f64; 3],
    placement: String,
    leaf: String,
    title: String,
    bank: Vec<String>,
    keys: BTreeMap<String, String>,
    art: BTreeMap<String, String>,
    cost: u32,
    delay: u64,
    grid: grid::Frame,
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
    atlas: Handle<SpriteAtlas>,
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
                    "{} coins   /   {}",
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
        forward: V,
    ) {
        let data = &self.host.data;
        let place = self.mode == "Place" && !self.host.placed;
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
            turns: 0,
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
            leaf: (verb == "Open").then(|| InteractionLeaf {
                placement: data.placement.clone(),
                id: data.leaf.clone(),
                pivot: data.pivot.into(),
                axis: V::Y,
                motion: LeafMotion::Hinge,
                initial: 0.,
                closed: 0.,
                open: 90.,
                step: 90.,
                obstruction: Obstruction::Reverse,
            }),
        }];
        let views = [InteractionView {
            actor: id("viewer"),
            eye: data.eye.into(),
            forward,
            reach: 5.,
            min_cosine: 0.65,
        }];
        let pending = self.pending.take();
        let commands = pending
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
            bodies: &[],
            commands,
            permit: &permit,
        };
        let result = logic
            .step(world, &mut self.scratch, credit, step())
            .unwrap();
        let action = WorldAction {
            glyph: "E",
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
        self.verb = shown.map_or("", |v| v.verb).into();
        if let Some(r) = result.results.first() {
            self.sequence += 1;
            if r.status == InteractionStatus::Accepted {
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
    mut meshes: ResMut<Assets<Mesh>>,
    mut materials: ResMut<Assets<StandardMaterial>>,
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
        key: AssetKey::new("harbor").unwrap(),
        current: "current.json".into(),
        sha256: None,
    });
    let cube = Mesh::from(Cuboid::default()).translated_by(Vec3::Y * 0.5);
    let material = materials.add(StandardMaterial {
        perceptual_roughness: 0.86,
        alpha_mode: AlphaMode::Blend,
        ..default()
    });
    let prop = WorldPlacement {
        cell: data.cell,
        turns: 0,
        verdict: PlacementVerdict::Valid,
    };
    commands.spawn((
        Crate,
        placement_ghost(meshes.add(cube), material, prop, 1.),
        Visibility::Hidden,
    ));
    game.atlas = server.load("ux/manifest.json");
}
fn load(mut commands: Commands, mut state: ResMut<AshfoxRegionalState>, mut game: ResMut<Session>) {
    assert!(state.error().is_none(), "{:?}", state.error());
    let Some(index) = state.index() else { return };
    let h = &index.header;
    let (meters, side) = (h.block_meters, h.tile_blocks);
    state.enable_edits(16, 64_000_000).unwrap();
    let (mut world, credit) = SpatialWorld::new(
        state.revision().unwrap().clone(),
        meters,
        side,
        SpatialBudget::default(),
    )
    .unwrap();
    let ticket = world.request(TileKey::new(0, 0, -1));
    let leaf = bevy::tasks::block_on(state.read_spatial_leaf(&ticket).unwrap()).unwrap();
    assert!(world.publish(leaf));
    game.scratch = world.scratch();
    commands.insert_resource(world);
    commands.insert_resource(credit);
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
        pose.forward().as_dvec3(),
    );
    window.ime_enabled = g.entry.active(&focus);
    window.ime_position = Vec2::new((x + 40. * scale) as f32, (y + 166. * scale) as f32);
    focus.sync_cursor(window, cursor);
}
fn preview(
    game: Res<Session>,
    mut cube: Single<(&MeshMaterial3d<StandardMaterial>, &mut Visibility), With<Crate>>,
    mut materials: ResMut<Assets<StandardMaterial>>,
) {
    let (handle, visibility) = &mut *cube;
    let color = if game.host.placed {
        Color::srgb(0.69, 0.54, 0.33)
    } else if let Some(p) = game.proposal {
        if p.verdict == PlacementVerdict::Valid {
            Color::srgba(0.26, 0.85, 0.74, 0.6)
        } else {
            Color::srgba(1., 0.34, 0.34, 0.6)
        }
    } else {
        visibility.set_if_neq(Visibility::Hidden);
        return;
    };
    visibility.set_if_neq(Visibility::Visible);
    let mut mat = materials.get_mut(&handle.0).unwrap();
    if mat.base_color != color {
        mat.base_color = color;
        mat.emissive = LinearRgba::from(color) * if game.host.placed { 0.15 } else { 0.5 }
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
        pitch: -0.38,
        atlas: default(),
        proposal: None,
        scratch: default(),
    };
    App::new()
        .add_plugins(
            DefaultPlugins
                .set(AssetPlugin {
                    file_path: env::var("ASHFOX_REAL_EXPORT_DIR").unwrap(),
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
        )
        .add_plugins((AshfoxPlugins, PlayerInputPlugin))
        .insert_resource(focus)
        .insert_resource(session)
        .insert_resource(Time::<Fixed>::from_hz(50.))
        .add_systems(Last, close)
        .add_systems(Startup, start)
        .add_systems(PreUpdate, text_input)
        .add_systems(Update, load.run_if(not(resource_exists::<SpatialWorld>)))
        .add_systems(FixedUpdate, advance.run_if(resource_exists::<SpatialWorld>))
        .add_systems(
            Update,
            (preview, draw).run_if(resource_exists::<SpatialWorld>),
        )
        .run();
}
#[derive(PartialEq)]
enum Part {
    Art(&'static str),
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
}
impl Overlay {
    fn art(&mut self, id: &'static str, x: i32, y: i32, w: i32, h: i32) {
        self.rows.push(Row {
            part: Part::Art(id),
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
    fn inventory(&mut self, h: &TradingPost) {
        self.art("panel", 12, 10, 296, 160);
        self.label(&h.data.title, 160, 22, 272, true);
        for (i, (s, n)) in h.data.grid.snapshot.iter().zip(&h.quantities).enumerate() {
            let [x, y, ..] = s.bounds.map(|v| v as i32);
            self.label(
                ["Till", "Purse", "Locker", "Hand"][i],
                x + 18,
                y - 14,
                58,
                false,
            );
            self.art("slot", x, y, 36, 36);
            if i == h.index {
                self.art("focus", x, y, 36, 36)
            }
            if *n > 0 {
                self.art(if i < 2 { "wood" } else { "tool" }, x + 10, y + 7, 16, 16)
            }
            self.label(n.to_string(), x + 18, y + 21, 28, true);
        }
        let status = if let Some(n) = h.held {
            format!("Holding {n}   /   Select destination")
        } else if !h.pending.is_empty() {
            "Waiting for confirmation".into()
        } else if h.message.is_empty() {
            "Arrows to move   /   Space to take".into()
        } else {
            h.message.clone()
        };
        self.label(status, 160, 98, 276, false);
        self.ribbon(
            if h.built {
                "Crate ready   /   Esc then hold R".into()
            } else {
                format!("C   Craft crate   /   Key + {} coins", h.data.cost)
            },
            160,
            116,
            238,
            true,
        );
        self.label(
            "F  Split     Q  Quick move     Esc  Close",
            160,
            146,
            274,
            false,
        );
    }
    fn paint(&mut self, g: &mut Session, focus: &InputFocus) {
        let host = &g.host;
        if focus.target() == Some("pause") {
            self.ribbon("Paused   /   Esc to resume", 160, 78, 220, true)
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
            for (i, sector) in g.bank.iter().enumerate() {
                let selected = g.wheel.selected() == Some(i);
                let mark = if selected { "> " } else { "" };
                self.ribbon(
                    format!("{mark}{}", sector.action),
                    [160, 242, 160, 78][i],
                    [28, 78, 128, 78][i],
                    78,
                    selected,
                )
            }
            self.art("aim", 152, 82, 16, 16);
        } else if focus.playing() {
            self.art("aim", 152, 82, 16, 16);
            if !g.verb.is_empty() {
                self.ribbon(
                    format!("E   {}", g.verb),
                    160,
                    if g.verb == "Open" { 106 } else { 48 },
                    106,
                    true,
                )
            }
            if g.verb.is_empty() || g.verb == "Open" || g.verb == "Place" && !host.built {
                self.ribbon(
                    if host.message.is_empty() {
                        "R  Tools    P  Pause    Enter  Chat"
                    } else {
                        &host.message
                    },
                    160,
                    148,
                    260,
                    false,
                )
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
            for p in cues.pickups {
                self.ribbon(
                    format!("+{}  {}", p.stack, p.id),
                    262,
                    p.bounds.y as i32 + 6,
                    100,
                    true,
                )
            }
            for hit in cues.hits {
                self.ribbon(
                    "-12",
                    hit.x.round() as i32,
                    hit.y.round() as i32 - 12,
                    42,
                    true,
                )
            }
        }
    }
}
fn draw(
    mut game: ResMut<Session>,
    focus: Res<InputFocus>,
    atlases: Res<Assets<SpriteAtlas>>,
    mut ui: Local<Overlay>,
    mut commands: Commands,
) {
    let Some(atlas) = atlases.get(&game.atlas) else {
        return;
    };
    ui.paint(&mut game, &focus);
    let ui = &mut *ui;
    let v = &game.host.data.grid.viewport;
    let layout = [v.insets[0] as i32, v.insets[1] as i32, v.scale as i32];
    let [left, top, s] = layout;
    let n = ui.rows.len();
    for (i, row) in ui.rows.drain(..).enumerate() {
        if ui.layout == layout && ui.live.get(i).is_some_and(|r| r.0 == row) {
            continue;
        }
        let [x, y, w, h] = row.bounds;
        let mut node = Node {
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
                    view.draw(atlas, &game.host.data.art[*role]).unwrap()
                else {
                    panic!("expected visible sprite or stretch panel")
                };
                let size = sprite.custom_size.unwrap();
                node.left = px(pose.translation.x - size.x / 2.);
                node.top = px(-pose.translation.y - size.y / 2.);
                node.width = px(size.x);
                node.height = px(size.y);
                let image_mode = match sprite.image_mode {
                    SpriteImageMode::Sliced(slice) => NodeImageMode::Sliced(slice),
                    _ => NodeImageMode::Stretch,
                };
                commands
                    .spawn((
                        node,
                        z,
                        ImageNode {
                            image: sprite.image,
                            rect: sprite.rect,
                            image_mode,
                            ..default()
                        },
                    ))
                    .id()
            }
            Part::Label(text, gold) => {
                let color = if *gold {
                    Color::srgb_u8(244, 213, 138)
                } else {
                    Color::srgb_u8(244, 240, 227)
                };
                commands
                    .spawn((
                        node,
                        z,
                        Text::new(text),
                        TextFont::from_font_size(
                            ((s * 10) as f32)
                                .min((w * s) as f32 / (text.chars().count().max(1) as f32 * 0.62))
                                .floor(),
                        ),
                        TextColor(color),
                        TextLayout::justify(Justify::Center),
                    ))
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
