//! Harbor stores. One session owns a world, inventory and one in-memory save slot.
mod image_node;
use ashfox_bevy::{
    foundation::assets::game::sprite::{SpriteDraw, SpriteView},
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
use bevy::{math::DVec3 as V, prelude::*};
use serde::Deserialize;
use std::{collections::BTreeMap, env};
use view::*;

#[derive(Deserialize)]
struct Site {
    eye: [f64; 3],
    cell: [i32; 3],
    facing: u8,
}
impl Site {
    fn pose(&self) -> Transform {
        Transform::from_translation(V::from(self.eye).as_vec3()).looking_at(
            IVec3::from(self.cell).as_vec3() + Vec3::new(0.5, 0.43, 0.5),
            Vec3::Y,
        )
    }
    fn pick(&self, state: &AshfoxRegionalState) -> Option<DeltaCell> {
        let [x, y, z] = self.cell.map(f64::from);
        state
            .pick_block([x + 0.5, y + 0.95, z + 0.5], [0., -1.95, 0.])
            .ok()?
    }
}
#[derive(Deserialize)]
struct Harbor {
    chest: String,
    sites: [Site; 2],
    panels: [[i32; 3]; 2],
    bag: u32,
    art: BTreeMap<String, String>,
}
#[derive(Clone)]
struct Inventory {
    bag: u32,
    contents: BTreeMap<[i32; 3], u32>,
}
#[derive(Resource)]
struct Session {
    data: Harbor,
    site: usize,
    ui: Handle<UiProduct>,
    inventory: Inventory,
    slot: Option<(Vec<u8>, Inventory)>,
    message: &'static str,
}
fn door(world: &mut World, panels: [[i32; 3]; 2]) -> Option<&'static str> {
    let state = world.resource::<AshfoxRegionalState>();
    let base = state.revision()?.clone();
    let mut edits = Vec::new();
    for cell in panels {
        let [x, y, z] = cell.map(f64::from);
        // Trace across the doorway and along the wall for the swung panel.
        let mut hit = match state
            .pick_block([x + 0.5, y + 0.5, z + 0.999], [0., 0., -0.998])
            .ok()?
        {
            Some(hit) => hit,
            None => state
                .pick_block([x + 0.999, y + 0.5, z + 0.5], [-0.998, 0., 0.])
                .ok()??,
        };
        if hit.cell != cell {
            return None;
        }
        hit.value.state ^= 1;
        edits.push(hit);
    }
    world.apply_edits(&base, &edits, &[]).ok()?;
    Some("Door changed")
}
impl Session {
    fn view(&self) -> &Site {
        &self.data.sites[self.site]
    }
    fn id(&self, state: &AshfoxRegionalState) -> Option<u16> {
        state.voxels(|w| w.block_id(&self.data.chest))?
    }
    fn act(&mut self, world: &mut World, key: KeyCode) -> Option<&'static str> {
        use KeyCode::*;
        let state = world.resource::<AshfoxRegionalState>();
        let base = state.revision()?.clone();
        match key {
            KeyS => {
                self.slot = Some((world.save().ok()?, self.inventory.clone()));
                return Some("Saved");
            }
            KeyL => {
                let (bytes, inventory) = self.slot.as_ref()?;
                world.restore(&base, bytes, &[]).ok()?;
                self.inventory = inventory.clone();
                return Some("Restored");
            }
            KeyO => return door(world, self.data.panels),
            _ => {}
        }
        let id = self.id(state)?;
        let site = self.view();
        let mut hit = site.pick(state)?;
        let chest = hit.value.block_id == id && hit.cell[1] == site.cell[1];
        if matches!(key, KeyP | KeyX) {
            let remove = key == KeyX;
            if !chest {
                if remove || hit.cell[1] + 1 != site.cell[1] {
                    return Some("No free site");
                }
                hit.cell[1] += 1;
            }
            hit.value = default();
            if !remove {
                hit.value.block_id = id;
                hit.value.facing = site.facing;
            }
            let cell = hit.cell;
            world.apply_edits(&base, &[hit], &[]).ok()?;
            // A replacement starts empty even if the installed triple is identical.
            self.inventory.bag += self.inventory.contents.remove(&cell).unwrap_or_default();
            return Some(if remove { "Removed" } else { "Installed" });
        }
        if !chest {
            return Some("Place a chest");
        }
        if key == KeyE {
            hit.value.state ^= 1;
            world.apply_edits(&base, &[hit], &[]).ok()?;
            return Some("");
        }
        if hit.value.state & 1 == 0 {
            return Some("Open first");
        }
        let Inventory { bag, contents } = &mut self.inventory;
        let count = contents.entry(hit.cell).or_default();
        match key {
            KeyD if *bag > 0 => {
                *bag -= 1;
                *count += 1;
                Some("Deposited")
            }
            KeyF if *count > 0 => {
                *bag += 1;
                *count -= 1;
                Some("Retrieved")
            }
            _ => Some("Empty"),
        }
    }
    fn labels(&self, state: &AshfoxRegionalState) -> [String; 3] {
        let open = self
            .view()
            .pick(state)
            .filter(|hit| Some(hit.value.block_id) == self.id(state) && hit.value.state & 1 != 0);
        let item = if let Some(hit) = &open {
            format!(
                "Chest {}",
                self.inventory
                    .contents
                    .get(&hit.cell)
                    .copied()
                    .unwrap_or_default()
            )
        } else {
            format!("Bag {}", self.inventory.bag)
        };
        [
            format!(
                "항구 장비   /   {}   /   {item}   {}",
                self.data.chest, self.message
            )
            .trim_end()
            .into(),
            if open.is_some() {
                "E Close    D Deposit    F Retrieve"
            } else {
                "P Install    E Open    X Remove"
            }
            .into(),
            "1 2 Site    O Door    S Save    L Load".into(),
        ]
    }
}
fn input(
    keys: Res<ButtonInput<KeyCode>>,
    mut commands: Commands,
    mut game: ResMut<Session>,
    mut camera: Single<(&mut Transform, &mut CellLocalOffset), With<Camera3d>>,
) {
    use KeyCode::*;
    for &key in keys.get_just_pressed() {
        match key {
            Digit1 | Digit2 => {
                game.site = usize::from(key == Digit2);
                game.message = "";
                let site = game.view();
                *camera.0 = site.pose();
                camera.1.0 = V::from(site.eye);
            }
            KeyP | KeyX | KeyE | KeyD | KeyF | KeyS | KeyL | KeyO => {
                commands.queue(move |world: &mut World| {
                    world.resource_scope(|world, mut game: Mut<Session>| {
                        game.message = game.act(world, key).unwrap_or("Edit refused");
                    });
                })
            }
            _ => {}
        }
    }
}
fn start(
    mut commands: Commands,
    mut look: ResMut<AshfoxRegionalLook>,
    mut game: ResMut<Session>,
    server: Res<AssetServer>,
) {
    commands.set_state(AshfoxWorldPhase::Active);
    look.stage = Some(if env::var("ASHFOX_STAGE").as_deref() == Ok("night") {
        LookStage::Night
    } else {
        LookStage::Noon
    });
    let key = look.key.clone();
    let site = game.view();
    commands.spawn((
        Camera3d::default(),
        #[cfg(feature = "audio")]
        SpatialListener::new(0.2),
        AshfoxLookCamera { key: key.clone() },
        FloatingOriginObserver,
        GridCell::default(),
        CellLocalOffset(V::from(site.eye)),
        site.pose(),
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
        blocks: default(),
        key: AssetKey::new("harbor").unwrap(),
        current: "current.json".into(),
        sha256: None,
    });
    game.ui = server.load("ux/manifest.json");
}
fn main() {
    let data: Harbor = serde_json::from_str(
        &std::fs::read_to_string(
            env::var("ASHFOX_SCENARIO").unwrap_or_else(|_| "examples/harbor.json".into()),
        )
        .unwrap(),
    )
    .unwrap();
    let inventory = Inventory {
        bag: data.bag,
        contents: default(),
    };
    let mut app = App::new();
    control::install(&mut app);
    app.add_plugins(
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
    );
    app.add_plugins(AshfoxPlugins)
        .insert_resource(AshfoxRegionalConfig {
            timeout: std::time::Duration::from_secs(180),
            ..default()
        })
        .add_observer(|failure: On<AshfoxRegionalWorldFailed>| {
            panic!("Harbor failed to load: {}", failure.message)
        })
        .insert_resource(Session {
            data,
            inventory,
            site: 0,
            slot: None,
            ui: default(),
            message: "",
        })
        .add_systems(Startup, start)
        .add_systems(Update, (input, draw).chain())
        .run();
}
fn draw(
    game: Res<Session>,
    state: Res<AshfoxRegionalState>,
    window: Single<&Window>,
    products: Res<Assets<UiProduct>>,
    mut last: Local<([String; 3], UVec2, Vec<Entity>)>,
    mut commands: Commands,
) {
    let Some(product) = products.get(&game.ui) else {
        return;
    };
    let size = window.physical_size();
    let lines = game.labels(&state);
    if last.0 == lines && last.1 == size {
        return;
    }
    for e in last.2.drain(..) {
        commands.entity(e).despawn();
    }
    let assets = product.0.as_ref().expect("Quay UI");
    let face = &assets.tokens.fonts["body"];
    let gap = assets.tokens.themes[&assets.tokens.default_theme].spacing["gap"] as i32;
    let scale = (size.x / 560).min(size.y / 340).max(1);
    let rows = (size.y / scale) as i32;
    let center = (size.x / (2 * scale)) as i32;
    let s = scale as i32;
    for (i, text) in lines.iter().enumerate() {
        let run = face.measure(text).unwrap();
        let y = [gap, rows - 54 - gap, rows - 26 - gap][i];
        let half = (run.width as i32 + 1) / 2 + 12;
        let origin = IVec2::new((center - half) * s, y * s);
        let view = SpriteView {
            origin,
            size: UVec2::new(2 * half as u32, 24),
            scale,
            clip: None,
            layer: 0,
        };
        let Some(SpriteDraw::Sprite(sprite, pose)) =
            view.draw(&assets.atlas, &game.data.art["ribbon"]).unwrap()
        else {
            continue;
        };
        last.2.push(
            commands
                .spawn((image_node::panel_node(sprite, pose), GlobalZIndex(0)))
                .id(),
        );
        let color = if i == 0 {
            Color::srgb_u8(244, 213, 138)
        } else {
            Color::srgb_u8(244, 240, 227)
        };
        let at = (origin + IVec2::new(12, 6) * s).as_vec2();
        for (glyph, pos) in assets.draw(&run, at, scale, color, None).unwrap() {
            last.2.push(
                commands
                    .spawn((image_node::image_node(glyph, pos), GlobalZIndex(1)))
                    .id(),
            );
        }
    }
    last.0 = lines;
    last.1 = size;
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
    let mut stores = ContainerPair::new("quay", id("bag"), chest.clone());
    for (tick, control, action) in [(1, "b", "part"), (2, "a", "take")] {
        frame["tick"] = serde_json::json!(tick);
        frame["events"] = serde_json::json!([
            {"kind":"focus","control":control},
            {"kind":"action","device":"local","edge":tick,"action":action,"phase":"activate"}
        ]);
        let mut f: GridFrame = serde_json::from_value(frame.clone()).unwrap();
        f.viewport.scale = tick as f64;
        let step = stores.step(&mut f, Some(&chest), None);
        assert_eq!(step.consumed, [action]);
        assert_eq!(step.focus.as_deref(), Some(control));
        if tick == 1 {
            assert_eq!(step.ghost.unwrap().quantity, 3);
        } else {
            let order = serde_json::json!(step.requests);
            assert_eq!(order[0]["requestId"], 1);
            assert_eq!(order[0]["command"]["legs"][0]["quantity"], 3);
            assert_eq!(order[0]["command"]["legs"][0]["endpoint"]["slot"], "a");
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
