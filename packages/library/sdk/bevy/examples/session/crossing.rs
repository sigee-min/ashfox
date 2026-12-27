//! Walk, use, equip and drive using the delivered world and model manifest.
use super::*;
#[path = "host.rs"]
mod host;
use ashfox_bevy::{
    foundation::{
        assets::game::{GameAssetEntry, GameSolid, GameSpace, SpaceRole},
        regional::{
            RegionalRevision,
            spatial::{Frame, SpatialBody},
        },
    },
    gameplay::{
        debug::*,
        entities::{EntityAction, EntityCollider, EntityCommand, EntityStep},
    },
};
use std::sync::Arc;

#[derive(Deserialize)]
pub(super) struct Config {
    player: String,
    weapon: String,
    vehicle: String,
    hand: String,
    muzzle: String,
    walk: String,
    sit: String,
    aim: String,
    draw: String,
    release: String,
    wall: Vec<[i32; 3]>,
    material: String,
    feet: [f64; 3],
    pickup: [f64; 3],
    target: [f64; 3],
    cart: [f64; 3],
}
#[derive(Resource)]
struct Route {
    data: Harbor,
    manifest: Handle<AshfoxGameManifest>,
    roots: Option<[Entity; 4]>,
    motor: CapsuleControl,
    motion: CapsuleMotion,
    tick: u64,
    walking: bool,
    aiming: bool,
    loaded: bool,
    impact: Option<(u64, V, V)>,
    inspect: bool,
    previous: Option<Frame>,
    ride: Option<Driver>,
    wall: host::Wall,
    path: u64,
    saved: Option<Vec<u8>>,
    replay: bool,
    debug: GameplayDebug,
    scratch: SpatialScratch,
}
struct Driver {
    seat: GameSpace,
    bone: Frame,
    joints: BTreeMap<String, Entity>,
    solids: Vec<GameSolid>,
    riding: bool,
}
impl MountHost for Driver {
    fn active(&self, _: &AshfoxInstance) -> bool {
        true
    }
    fn port(&self, _: &AshfoxInstance, id: &str) -> Option<MountPort<'_>> {
        (self.seat.id == id).then_some(MountPort {
            space: &self.seat,
            bone: self.bone,
            driver: true,
        })
    }
    fn authorize(&self, _: MountOperation, _: &AshfoxInstance, _: &MountPort) -> bool {
        true
    }
    fn control(&mut self, _: &AshfoxInstance, carrier: Option<&AshfoxInstance>) {
        self.riding = carrier.is_some()
    }
    fn recover(&mut self, _: &AshfoxInstance, _: MountRelease) {
        self.riding = false
    }
}
pub(super) fn install(app: &mut App, data: Harbor) {
    let motion = CapsuleMotion::new(data.crossing.feet.into());
    let profile = CapsuleConfig {
        height: 1.94,
        radius: 0.24,
        step_height: 1.1,
        min_ground_y: 0.7,
        gravity: 18.,
        jump_speed: 5.,
        water_drag: 2.,
        buoyancy: 1.2,
    };
    let motor = CapsuleControl::new(profile, Some("viewer".into()));
    let [x, y, z] = data.crossing.wall[0].map(f64::from);
    let nav = Navigation::new(
        NavigationWindow {
            min: V::new(x + 0.5, y - 1.5, z - 0.5),
            top: y + 1.,
            pitch: 0.5,
            width: 1,
            depth: 5,
        },
        profile,
    );
    app.insert_resource(nav);
    app.init_resource::<Combat>()
        .insert_resource(Route {
            data,
            motion,
            motor,
            tick: 0,
            walking: false,
            aiming: false,
            loaded: false,
            impact: None,
            inspect: false,
            previous: None,
            ride: None,
            wall: default(),
            path: 0,
            saved: env::var_os("ASHFOX_CHECKPOINT").and_then(|path| std::fs::read(path).ok()),
            replay: false,
            debug: default(),
            scratch: default(),
            manifest: default(),
            roots: None,
        })
        .add_systems(Startup, start_route)
        .add_systems(Update, load)
        .add_systems(
            FixedUpdate,
            step.before(EntityStep::Commands)
                .run_if(resource_exists::<SpatialWorld>),
        );
}
fn start_route(
    mut commands: Commands,
    mut route: ResMut<Route>,
    mut look: ResMut<AshfoxRegionalLook>,
    server: Res<AssetServer>,
) {
    commands.set_state(AshfoxWorldPhase::Active);
    look.stage = Some(LookStage::Noon);
    route.manifest = server.load("crossing/manifest.json");
    let eye = V::from(route.data.crossing.feet) + V::new(2.8, 3.1, 4.2);
    commands.spawn((
        Camera3d::default(),
        bevy::core_pipeline::tonemapping::Tonemapping::AcesFitted,
        AshfoxLookCamera {
            key: look.key.clone(),
        },
        FloatingOriginObserver,
        GridCell::default(),
        CellLocalOffset(eye),
        Transform::from_translation(eye.as_vec3()),
    ));
    commands.spawn((
        DirectionalLight {
            shadow_maps_enabled: true,
            ..default()
        },
        AshfoxLookSun {
            key: look.key.clone(),
        },
    ));
    commands.insert_resource(AshfoxRegionalWorld {
        key: AssetKey::new("fantasy_harbor").unwrap(),
        current: "current.json".into(),
        sha256: None,
    });
}
fn load(
    mut commands: Commands,
    mut route: ResMut<Route>,
    server: Res<AssetServer>,
    mut map: ResMut<AshfoxInstanceMap>,
    packs: Res<Assets<AshfoxGameManifest>>,
) {
    if route.roots.is_some() {
        return;
    }
    let Some(pack) = packs.get(&route.manifest) else {
        return;
    };
    let c = &route.data.crossing;
    let mut driver = None;
    let roots = [
        ("viewer", &c.player, c.feet),
        ("weapon", &c.weapon, c.pickup),
        ("target", &c.player, c.target),
        ("carrier", &c.vehicle, c.cart),
    ]
    .map(|(key, asset, p)| {
        let (path, shape) = pack
            .assets
            .iter()
            .find_map(|row| match row {
                GameAssetEntry::Model {
                    id,
                    model,
                    colliders,
                    ..
                } if id.as_str() == asset => Some((model, colliders)),
                _ => None,
            })
            .expect("Missing route model");
        let e = spawn_gltf_instance(
            &mut commands,
            &server,
            &mut map,
            AssetKey::new(key).unwrap(),
            format!("quay://crossing/{path}"),
            0,
        );
        commands
            .entity(e)
            .insert(Transform::from_translation(V::from(p).as_vec3()));
        if key == "carrier" {
            let shape = shape.as_ref().expect("Missing carrier collision");
            let seat = shape
                .spaces
                .iter()
                .find(|s| matches!(s.role, SpaceRole::Seat))
                .expect("Missing seat")
                .clone();
            driver = Some(Driver {
                seat,
                bone: Frame::IDENTITY,
                joints: default(),
                solids: shape.colliders.clone(),
                riding: false,
            });
        }
        e
    });
    route.ride = driver;
    route.roots = Some(roots);
}
fn frame(w: &World, e: Entity) -> Option<Frame> {
    Some(world_frame(*w.get::<GlobalTransform>(e)?))
}
fn world_frame(transform: GlobalTransform) -> Frame {
    let t = transform.affine();
    Frame {
        pos: t.translation.as_dvec3().into(),
        basis: t.matrix3.to_cols_array_2d().map(|a| a.map(f64::from)),
    }
}
impl Driver {
    // Rigid GLB nodes have no animation target. Bind their published rest frames once.
    fn bind(&mut self, w: &mut World, cart: Entity) -> Option<()> {
        if !self.joints.is_empty() {
            return Some(());
        }
        let parent = *w.get::<GlobalTransform>(cart)?;
        let mut nodes = w.query::<&Children>();
        let names: BTreeMap<_, _> = nodes
            .query(w)
            .iter_descendants(cart)
            .filter_map(|e| Some((w.get::<Name>(e)?.as_str().to_owned(), e)))
            .collect();
        let mut frames = BTreeMap::new();
        let mut joints = BTreeMap::new();
        let bones = self.solids.iter().map(|solid| match solid {
            GameSolid::Box { bone, .. } | GameSolid::Convex { bone, .. } => bone,
        });
        for key in bones.chain(std::iter::once(&self.seat.bone)) {
            let entity = *names.get(key)?;
            let local = w.get::<GlobalTransform>(entity)?.reparented_to(&parent);
            frames.insert(key.clone(), world_frame(local.into()));
            joints.insert(key.clone(), entity);
        }
        w.entity_mut(cart).insert(EntityCollider {
            body: Arc::new(SpatialBody {
                frames,
                solids: std::mem::take(&mut self.solids),
                sockets: vec![self.seat.clone()],
                boxes: vec![],
                ports: vec![],
            }),
            velocity: V::ZERO,
        });
        self.joints = joints;
        Some(())
    }
}
fn socket(w: &mut World, e: Entity, name: &str) -> Option<Frame> {
    w.get::<AshfoxSocketAttachment>(e)?;
    let anchor = w.get::<AshfoxSocketMap>(e)?.cue_target(name).ok()?;
    // The root has moved since the previous fixed pose was published.
    w.run_system_cached_with(
        |In(id), transforms: bevy::transform::helper::TransformHelper| {
            transforms
                .compute_global_transform(id)
                .ok()
                .map(world_frame)
        },
        anchor,
    )
    .ok()?
}
fn command(w: &mut World, id: &AshfoxInstance, c: EntityCommand) {
    w.resource_mut::<AshfoxInstanceMap>().command(id, c)
}
fn key(w: &mut World, k: KeyCode) -> bool {
    w.resource_mut::<ButtonInput<KeyCode>>()
        .clear_just_pressed(k)
}
fn step(w: &mut World) {
    w.resource_scope(|w, mut route: Mut<Route>| {
        let Some(roots) = route.roots else { return };
        let Some(ids) = roots
            .iter()
            .map(|&e| w.get::<AshfoxInstance>(e).cloned())
            .collect::<Option<Vec<_>>>()
        else {
            return;
        };
        if !ids
            .iter()
            .all(|i| w.resource::<AshfoxInstanceMap>().is_ready(&i.key))
        {
            return;
        }
        let mut query = w.query_filtered::<Entity, With<Camera3d>>();
        let Some(camera) = query.iter(w).next() else {
            return;
        };
        w.resource_scope(|w, mut spatial: Mut<SpatialWorld>| {
            w.resource_scope(|w, mut allowance: Mut<SpatialAllowance>| {
                let mut scratch = std::mem::take(&mut route.scratch);
                route.advance(w, &mut spatial, &mut scratch, &mut allowance, &ids, camera);
                route.scratch = scratch;
            });
        });
    });
}
impl Route {
    fn advance(
        &mut self,
        w: &mut World,
        space: &mut SpatialWorld,
        scratch: &mut SpatialScratch,
        credit: &mut SpatialAllowance,
        ids: &[AshfoxInstance],
        camera: Entity,
    ) {
        let [player, weapon, _, cart] = self.roots.unwrap();
        let Some(driver) = self.ride.as_mut() else {
            return;
        };
        let Some(bone) = driver
            .bind(w, cart)
            .and_then(|_| frame(w, driver.joints[&driver.seat.bone]))
        else {
            return;
        };
        let edit = !driver.riding && key(w, KeyCode::KeyX);
        // Keep all the example's bodies still until publication rechecks occupancy.
        if self.wall.update(
            w,
            &self.data.crossing,
            space.revision(),
            self.motion.position,
            edit,
        ) {
            return;
        }
        driver.bone = bone;
        let start = frame(w, player).unwrap();
        let keys = w.resource::<ButtonInput<KeyCode>>();
        let axis = |a, b| f64::from(i32::from(keys.pressed(a)) - i32::from(keys.pressed(b)));
        let v = V::new(
            axis(KeyCode::KeyD, KeyCode::KeyA),
            0.,
            axis(KeyCode::KeyS, KeyCode::KeyW),
        )
        .normalize_or_zero()
            * 2.8;
        self.tick += 1;
        let mut reader = SpatialReader {
            world: space,
            scratch,
            allowance: credit,
        };
        let mut nav = w.resource_mut::<Navigation>();
        if nav.route(self.path, None).status() == NavigationStatus::Stale {
            let [x, y, z] = self.data.crossing.wall[0].map(f64::from);
            self.path = nav.request(
                V::new(x + 0.5, y, z - 0.5),
                Some(V::new(x + 0.5, y - 1., z + 1.5)),
            );
        }
        nav.advance(&mut reader, 12, Some(&[]));
        let mut root = V::from(start.pos);
        if key(w, KeyCode::KeyB) {
            let was_riding = driver.riding;
            let mut mounts = w.resource_mut::<Mounts>();
            if driver.riding {
                let above = V::from(driver.bone.pos) + V::new(1.6, 0.5, -0.7);
                if let Some(exit) = mounts.dismount(
                    driver,
                    &mut reader,
                    &ids[0],
                    &[MountLanding {
                        above,
                        drop: 2.5,
                        water: false,
                    }],
                ) {
                    self.motion = CapsuleMotion::new(exit.frame.pos.into());
                    self.motion.velocity = exit.velocity;
                }
            } else {
                let rider = MountBody {
                    instance: ids[0].clone(),
                    role: SpaceRole::Seat,
                    size: driver.seat.load.into(),
                    offset: V::new(0., -8.61646 / 16., 0.),
                    capsule: Some((0.24, 1.94)),
                    probes: vec![
                        MountProbe::Capsule {
                            center: V::Y * 1.25,
                            axis: V::Y * 0.45,
                            radius: 0.24,
                        },
                        MountProbe::Box {
                            center: V::new(0., 0.65, -0.27),
                            half: V::new(0.25, 0.11, 0.27),
                        },
                    ],
                };
                if let Some(token) =
                    mounts.reserve(driver, rider, ids[3].clone(), driver.seat.id.clone())
                    && let Some(seat) = mounts.board(
                        driver,
                        &mut reader,
                        MountRequest {
                            token,
                            start,
                            reach: 2.5,
                            tick: self.tick,
                        },
                    )
                {
                    root = seat.pos.into();
                }
            }
            if was_riding != driver.riding {
                let action = if driver.riding {
                    EntityCommand::Play(EntityAction::new(&self.data.crossing.sit))
                } else {
                    EntityCommand::Cancel
                };
                command(w, &ids[0], action);
                self.walking = false;
            } else {
                warn!("Check boarding reach, seat capacity and exit clearance");
            }
        }
        if driver.riding {
            let mut displacement = V::ZERO;
            let mut mounts = w.resource_mut::<Mounts>();
            mounts.drive(
                driver,
                &ids[0],
                MountInput {
                    steering: 0.,
                    brake: 0.,
                    propulsion: -v.z,
                },
                |_, input| displacement = V::NEG_Z * input.propulsion / 50.,
            );
            driver.bone.pos = (V::from(driver.bone.pos) + displacement).into();
            if let Some(next) = mounts.follow(driver, &mut reader, &ids[0], self.tick, 0.02) {
                root = next.pos.into();
                w.get_mut::<Transform>(cart).unwrap().translation += displacement.as_vec3();
            }
        } else {
            self.motor.step(
                &mut reader,
                self.tick,
                &mut self.motion,
                default(),
                CapsuleTravel::Host(v),
                0.02,
            );
            root = self.motion.position;
            if v != V::ZERO {
                self.motion.yaw_radians = (-v.x).atan2(-v.z)
            }
            if self.walking != (v != V::ZERO) {
                self.walking = !self.walking;
                command(
                    w,
                    &ids[0],
                    if self.walking {
                        EntityCommand::Play(EntityAction::new(&self.data.crossing.walk))
                    } else {
                        EntityCommand::Cancel
                    },
                );
            }
        }
        let rot = Quat::from_rotation_y(if driver.riding {
            0.
        } else {
            self.motion.yaw_radians as f32
        });
        let mut pose = Transform::from_translation(root.as_vec3()).with_rotation(rot);
        if key(w, KeyCode::KeyF)
            && root.distance(w.get::<Transform>(weapon).unwrap().translation.as_dvec3()) <= 2.
            && w.get::<ChildOf>(weapon).is_none()
        {
            command(
                w,
                &ids[1],
                EntityCommand::Equip(
                    ids[0].clone(),
                    SocketId::new(&self.data.crossing.hand).unwrap(),
                ),
            );
        }
        self.interact(
            w,
            space,
            scratch,
            credit,
            &ids[0],
            pose.forward().as_dvec3(),
        );
        if !self.ride.as_ref().unwrap().riding {
            root = self.motion.position;
            pose.translation = root.as_vec3();
            pose.rotation = Quat::from_rotation_y(self.motion.yaw_radians as f32);
        }
        *w.get_mut::<Transform>(player).unwrap() = pose;
        let mut focus = root + V::Y;
        let eye = if self.ride.as_ref().unwrap().riding || root.z > 0. {
            focus.x -= 0.6;
            if self.ride.as_ref().unwrap().riding {
                focus.y -= 0.7;
                focus.z += 0.6;
            }
            focus + V::new(4.8, 2.1, 4.6)
        } else if w.resource::<ButtonInput<KeyCode>>().pressed(KeyCode::KeyZ) {
            let target = self.roots.unwrap()[2];
            focus = focus.lerp(V::from(frame(w, target).unwrap().pos) + V::Y, 0.45);
            focus + V::new(-0.4, 3.8, 3.6)
        } else {
            focus.y += 0.35;
            focus + V::new(-1.2, 1.6, 4.4)
        };
        w.get_mut::<CellLocalOffset>(camera).unwrap().0 = eye;
        *w.get_mut::<Transform>(camera).unwrap() =
            Transform::from_translation(eye.as_vec3()).looking_at(focus.as_vec3(), Vec3::Y);
        let forward = pose.forward().as_dvec3();
        self.fight(
            w,
            &mut SpatialReader {
                world: space,
                scratch,
                allowance: credit,
            },
            ids,
            forward,
        );
    }
}

struct Checkpoint<'a> {
    revision: &'a RegionalRevision,
    initial: BTreeMap<String, DeltaEntity>,
    data: &'a Harbor,
}
impl DeltaBase for Checkpoint<'_> {
    fn revision(&self) -> &RegionalRevision {
        self.revision
    }
    fn entities(&self) -> &BTreeMap<String, DeltaEntity> {
        &self.initial
    }
    fn cell(&self, c: &DeltaCell) -> bool {
        self.data.crossing.wall.contains(&c.cell)
            && c.before.as_ref() == Some(&self.data.crossing.material)
            && c.after.is_none()
    }
    fn entity(&self, row: &DeltaEntity, _: Option<&DeltaEntity>) -> bool {
        row.id == "viewer"
            && row.asset == self.data.crossing.player
            && row.motion.is_some()
            && row.link.is_none()
            && row.action.is_none()
    }
    fn interaction(&self, i: &DeltaInteraction) -> bool {
        i.id == self.data.leaf && (0.0..=90.).contains(&i.value)
    }
    fn window(&self, _: &DeltaWindow, _: &DeltaEntity) -> bool {
        false
    }
}
impl Route {
    fn interact(
        &mut self,
        w: &mut World,
        space: &mut SpatialWorld,
        scratch: &mut SpatialScratch,
        credit: &mut SpatialAllowance,
        actor: &AshfoxInstance,
        forward: V,
    ) {
        let d = &self.data;
        let target = AshfoxInstance {
            key: AssetKey::new(d.leaf.clone()).unwrap(),
            owner: 4,
        };
        let targets = [Interactable {
            target: target.clone(),
            point: d.door.into(),
            prompt: "Open".into(),
            exclusive: false,
            occupied: false,
            passage: None,
            leaf: Some(InteractionLeaf {
                placement: d.placement.clone(),
                id: d.leaf.clone(),
                pivot: d.pivot.into(),
                axis: V::Y,
                motion: LeafMotion::Hinge,
                initial: 0.,
                closed: 0.,
                open: 90.,
                step: 4.,
                obstruction: Obstruction::Reverse,
            }),
        }];
        let free = !self.ride.as_ref().unwrap().riding;
        let center = self.motion.position + V::Y * 0.97;
        let command = key(w, KeyCode::KeyE).then(|| InteractionCommand {
            actor: actor.clone(),
            expected_revision: w
                .resource::<Interactions>()
                .state(&target)
                .map_or(0, |s| s.revision),
            target,
            sequence: self.tick,
            action: InteractionAction::Use,
        });
        w.resource_mut::<Interactions>().step(
            space,
            scratch,
            credit,
            InteractionStep {
                tick: self.tick,
                views: &[InteractionView {
                    actor: actor.clone(),
                    eye: self.motion.position + V::Y * 1.5,
                    forward,
                    reach: d.reach,
                    min_cosine: 0.5,
                }],
                targets: &targets,
                bodies: &[InteractionBody {
                    from: center - self.motion.actual,
                    to: center,
                    axis: V::Y * 0.73,
                    radius: 0.24,
                }],
                commands: command.as_slice(),
                permit: &|_| free,
            },
        );
        if !free
            || w.get::<AshfoxSocketAttachment>(self.roots.unwrap()[1])
                .is_none()
        {
            return;
        }
        let r = space.revision();
        if key(w, KeyCode::KeyK)
            && let Some((interactions, sequences)) =
                w.resource::<Interactions>().settled(std::iter::once(actor))
        {
            self.saved = DeltaDocument {
                world: r.world.clone(),
                base_digest: r.base_digest.clone(),
                revision: r.revision,
                tick: self.tick,
                period: 0.02,
                cells: self
                    .wall
                    .blocks
                    .as_ref()
                    .map_or_else(Vec::new, DeltaBlocks::cells),
                removed: vec![],
                interactions,
                sequences,
                windows: vec![],
                entities: vec![DeltaEntity {
                    id: actor.key.as_str().into(),
                    asset: d.crossing.player.clone(),
                    frame: Frame {
                        pos: self.motion.position.into(),
                        basis: bevy::math::DMat3::from_rotation_y(self.motion.yaw_radians)
                            .to_cols_array_2d(),
                    },
                    motion: Some(DeltaMotion {
                        velocity: self.motion.velocity.into(),
                        yaw: self.motion.yaw_radians,
                    }),
                    link: None,
                    action: None,
                }],
            }
            .serialize()
            .ok();
            if let (Some(path), Some(bytes)) = (env::var_os("ASHFOX_CHECKPOINT"), &self.saved)
                && let Err(error) = std::fs::write(path, bytes)
            {
                warn!("Checkpoint write failed: {error}");
            }
        }
        let replaying = std::mem::take(&mut self.replay);
        if (key(w, KeyCode::KeyL) || replaying)
            && let Some(saved) = &self.saved
        {
            let mut expected = r.clone();
            expected.revision = 1;
            // A fresh world can replay this scene's single opening batch.
            let mut base = Checkpoint {
                revision: r,
                initial: default(),
                data: d,
            };
            let Ok(doc) = DeltaDocument::validate(saved, &base) else {
                if r.revision == 0 && !replaying {
                    base.revision = &expected;
                    if let Ok(doc) = DeltaDocument::validate(saved, &base)
                        && doc.cells.len() == d.crossing.wall.len()
                    {
                        self.replay =
                            self.wall
                                .update(w, &d.crossing, r, self.motion.position, true);
                        return;
                    }
                }
                warn!("Checkpoint does not match this world revision");
                return;
            };
            let mut restored = Interactions::default();
            let actors = BTreeMap::from([(actor.key.as_str().into(), actor.clone())]);
            if restored
                .hydrate(space, scratch, credit, &targets, &actors, &doc)
                .is_none()
            {
                return;
            }
            self.wall.blocks = DeltaBlocks::new(space.revision().clone(), Some(&doc)).ok();
            let row = &doc.entities[0];
            let motor = row.motion.as_ref().unwrap();
            self.motion = CapsuleMotion::new(row.frame.pos.into());
            self.motion.yaw_radians = motor.yaw;
            self.motion.velocity = motor.velocity.into();
            self.previous = None;
            w.insert_resource(restored);
        }
    }
    fn fight(
        &mut self,
        w: &mut World,
        reader: &mut SpatialReader,
        ids: &[AshfoxInstance],
        forward: V,
    ) {
        let [_, weapon, target, cart] = self.roots.unwrap();
        let c = &self.data.crossing;
        if key(w, KeyCode::KeyG) {
            self.inspect = !self.inspect;
            if self.inspect {
                info!("Support {:?}", self.motion.ground_id);
            }
        }
        let current = socket(w, weapon, &c.muzzle);
        let aim = current.is_some()
            && !self.ride.as_ref().unwrap().riding
            && w.resource::<ButtonInput<KeyCode>>().pressed(KeyCode::KeyZ);
        if aim && !self.aiming {
            self.loaded = true;
            command(w, &ids[0], EntityCommand::Play(EntityAction::new(&c.aim)));
            command(w, &ids[1], EntityCommand::Play(EntityAction::new(&c.draw)))
        } else if !aim && self.aiming && !self.walking && !self.ride.as_ref().unwrap().riding {
            command(w, &ids[0], EntityCommand::Cancel);
        }
        self.aiming = aim;
        let attack = current.map(|current| CombatSphere {
            previous: self.previous.unwrap_or(current),
            current,
            offset: V::ZERO,
            radius: 0.035,
        });
        self.previous = current;
        let target_frame = frame(w, target).unwrap();
        let hurt = HurtVolume {
            sphere: CombatSphere {
                previous: target_frame,
                current: target_frame,
                offset: V::Y * 1.1,
                radius: 0.45,
            },
            region: "target".into(),
            surface: Arc::new(ashfox_bevy::foundation::regional::spatial::Surface::Name(
                c.player.clone(),
            )),
            blocking: false,
        };
        let direction = current
            .and_then(|muzzle| {
                (target_frame.point(hurt.sphere.offset) - V::from(muzzle.pos)).try_normalize()
            })
            .filter(|d| aim && forward.dot(*d) >= 0.9)
            .unwrap_or(forward);
        let bodies = [
            CombatBody {
                instance: &ids[0],
                equipment: &[],
                attacks: attack.as_slice(),
                hurt: &[],
            },
            CombatBody {
                instance: &ids[2],
                equipment: &[],
                attacks: &[],
                hurt: std::slice::from_ref(&hurt),
            },
        ];
        let start = (self.tick - 1) as f64 / 50.;
        let end = self.tick as f64 / 50.;
        if aim
            && self.loaded
            && key(w, KeyCode::Space)
            && let Some(muzzle) = current
        {
            self.loaded = false;
            command(
                w,
                &ids[1],
                EntityCommand::Play(EntityAction::new(&c.release)),
            );
            w.resource_mut::<Combat>().cue(
                CombatCue {
                    instance: ids[0].clone(),
                    generation: ids[0].owner,
                    cycle: self.tick,
                    event_id: c.release.clone().into(),
                    semantic: CueSemantic::ProjectileRelease,
                    edge: CueEdge::Point,
                    time: start,
                    end_seconds: end,
                },
                Some(CombatShot::Ray(muzzle.pos.into(), direction * 20., 0.)),
                false,
            );
        }
        if self.impact.is_some_and(|(until, ..)| self.tick >= until) {
            command(w, &ids[2], EntityCommand::Cancel);
            self.impact = None;
        }
        let mut hit = None;
        let mut struck = false;
        w.resource_mut::<Combat>()
            .step(start, end, &bodies, Some(reader), |h| {
                info!("Hit {} at {:?}", h.region, h.point);
                struck = h
                    .target
                    .as_ref()
                    .is_some_and(|target| target.key == ids[2].key && target.owner == ids[2].owner);
                hit = Some((h.region.clone(), h.point, h.normal));
                false
            });
        if struck && let Some((_, point, normal)) = &hit {
            command(w, &ids[2], EntityCommand::Play(EntityAction::new(&c.aim)));
            self.impact = Some((self.tick + 20, *point, *normal));
        } else if let Some((_, point, normal)) = self.impact {
            hit.get_or_insert((hurt.region.clone(), point, normal));
        }
        if !self.inspect {
            self.debug.dispose(w);
            return;
        }
        let support = self
            .motion
            .ground_id
            .as_deref()
            .filter(|_| !self.ride.as_ref().unwrap().riding);
        let cast = SpatialQuery {
            origin: current.unwrap_or(Frame::IDENTITY).pos,
            probe: Probe::Point,
            path: Path::Cast {
                direction: direction.into(),
                travel: 20.,
            },
            limit: 4,
            layers: None,
            exclude: None,
        };
        let view = GameplayInspection {
            layers: &[
                DebugLayer::Contacts,
                DebugLayer::Attacks,
                DebugLayer::Hurt,
                DebugLayer::Sweeps,
                DebugLayer::Sockets,
                DebugLayer::Solids,
                DebugLayer::Dirty,
                DebugLayer::Links,
            ],
            selection: None,
            revision: reader.world.revision(),
            observer: self.motion.position,
            origin: V::ZERO,
            distance: 12.,
            visits: 96,
            segments: 1200,
        };
        let solids: Vec<_> = w
            .get::<EntityCollider>(cart)
            .into_iter()
            .flat_map(|c| c.body.solids.iter())
            .enumerate()
            .take(view.visits)
            .filter_map(|(i, part)| {
                let GameSolid::Box { bone, min, max } = part else {
                    return None;
                };
                let id = serde_json::json!([ids[3].key.as_str(), i]).to_string();
                Some((
                    id,
                    frame(w, self.ride.as_ref()?.joints[bone])?,
                    V::from(*min),
                    V::from(*max),
                ))
            })
            .collect();
        let route = w.resource::<Navigation>().route(self.path, None);
        let [x, y, z] = c.wall[0].map(f64::from);
        let wall = reader.world.query(
            &SpatialQuery {
                origin: [x + 0.5, y + 0.5, z + 1.5],
                probe: Probe::Point,
                path: Path::Cast {
                    direction: [0., 0., -1.],
                    travel: 1.5,
                },
                limit: 1,
                layers: None,
                exclude: None,
            },
            reader.scratch,
            reader.allowance,
        );
        self.debug.update(w, Some(&view), || {
            let mut out = vec![("target", GameplaySample::Hurt(hurt.sphere))];
            if let Some(hit) = wall.hits.first() {
                out.push((
                    hit.id.as_ref(),
                    GameplaySample::Contact(hit.point, hit.normal),
                ));
            }
            if let Some(receipt) = &self.wall.receipt {
                for i in 0..receipt.0.changes.len() {
                    out.push((
                        receipt.0.command_id.as_str(),
                        GameplaySample::Dirty(receipt, i, 1.),
                    ));
                }
            }
            for pair in route.points().windows(2) {
                out.push(("wall", GameplaySample::Link(pair[0], pair[1])));
            }
            if let Some(id) = support {
                out.push((
                    id,
                    GameplaySample::Contact(self.motion.position, self.motion.ground_normal),
                ))
            }
            if let Some((id, p, n)) = &hit {
                out.push((id.as_ref(), GameplaySample::Contact(*p, *n)))
            }
            if let Some(s) = attack {
                out.push((&c.muzzle, GameplaySample::Socket(s.current)));
                out.push((&c.release, GameplaySample::Attack(s)));
                if aim && self.loaded {
                    out.push((&c.release, GameplaySample::Sweep(&cast)))
                }
            }
            out.into_iter().chain(
                solids
                    .iter()
                    .map(|(id, f, min, max)| (id.as_str(), GameplaySample::Solid(*f, *min, *max))),
            )
        });
    }
}
