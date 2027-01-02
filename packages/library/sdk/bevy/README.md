# `ashfox-bevy`

Unified Bevy `=0.20.1` workspace composing the independent Ashfox SDK crates into one locked
dependency graph with a renderer-free server profile and an optional native client.

## Regional placements

Insert `AshfoxRegionalWorlds::of(key, entry)` for one world. To approach another,
call `request` with a second `RegionalRequest`. The key identifies the placement even
when both use the same files. Reusing a key replaces only that generation. Set
`GridPlacement.blocks` in local blocks and `turns` in positive quarter turns about Y.
The SDK rotates first, then translates. Cameras stay in presentation space.

Read `state.get(&key)` for each placement's readiness, error and displayed generation.
Call `select(&key)` to request the query frame. Wait until `state.key()` reports that
key before releasing the previous placement. Convert absolute metres with
`state.local(point)` before querying the selected ground or spatial world.
For camera-relative input use `SpatialWorld::world_point` once instead. Tile events
carry both placement and generation, including departures.

The first active scene supplies the shared sky throughout an overlap and after
handover. The host controls the stage and elapsed seconds through `AshfoxRegionalLook`.
Removing the last request clears the scene plan.

## Plugin Group & Profiles

`AshfoxPlugins` registers each domain exactly once (no empty plugins):

1. `AshfoxAssetsPlugin` — async `AssetLoader`s for `manifest.json`, `current.json`
2. `AshfoxOriginPlugin` — `GridCell` + `f64` `CellLocalOffset` floating-origin rebasing
3. `AshfoxRegionalPlugin` — streams tiles around the floating origin observer and exposes ground queries through `AshfoxRegionalGround`
4. `AshfoxLookPlugin::new()` — validated diurnal look plans (`render` feature binds native Bevy lighting/materials)
5. `AshfoxAnimationPlugin` — shared `AnimationGraph` cache, masked layers, deterministic cues, and socket sync
6. `AshfoxRuntimePlugin` — `PostUpdate` pose/transform ordering, `AshfoxInstanceMap`, deduplicated `AshfoxChangeQueue`, and state-exit cleanup

| Profile | Features | Includes `bevy_render`/`bevy_pbr`/`meshopt-pure`? |
| --- | --- | --- |
| Server (`MinimalPlugins` + `AssetPlugin`) | default / `--no-default-features` | No |
| Native Client | `--features client` | Yes (`ashfox-bevy-foundation/client`, `ashfox-bevy-look/render`, glTF, PBR, Atmosphere, Metal/wgpu) |

> Load `current.json` and `manifest.json` through the ordinary asset source. The game asset loader
> verifies original GLB bytes before decoding effects and checking switch bindings. For direct
> GLB loads, call `register_ashfox_glb_source` with a separate source name before adding
> `AssetPlugin` so CLI GLBs normalize asynchronously ahead of `bevy_gltf`. Add `AshfoxPlugins`
> after `AssetPlugin` and before `CorePipelinePlugin` / `PbrPlugin` so `ashfox-bevy-look`'s
> `init_asset::<Image>()` does not reset `TonemappingLuts` placeholders created by
> `CorePipelinePlugin`.

Host-created Bevy `StandardMaterial` surfaces use native shading, so wrap blended surfaces in `ashfox_bevy_look::post::AshfoxAirMaterial` to receive Ashfox height fog at their own depth.

## Schedule Order

In `Update`, explicit `ApplyDeferred` barriers separate every stage so deferred spawns commit
before downstream systems run:

`AssetSync -> OriginShift -> StreamDiff -> SpawnBudget -> LookBind -> AnimationSync -> SocketSync`

In `PostUpdate`, `AshfoxRuntimePlugin` chains:

`AnimationSystems -> TransformSystems::Propagate -> AshfoxPostSet::SocketConsumers`

Consumers reading posed bone `GlobalTransform`s or socket attachments should schedule in
`AshfoxPostSet::SocketConsumers`.

## Host Lifecycle & GLB Instantiation

- Enter `AshfoxWorldPhase::Active` before spawning world instances or streaming tiles.
- Under `client`, `spawn_gltf_instance` loads `GltfAssetLabel::Scene(index).from_asset(path)` via
  `AssetServer` into `WorldAssetRoot`, tracks the authored `AssetKey -> Entity` mapping in
  `AshfoxInstanceMap` (never persisting raw `Entity` IDs), and observes `WorldInstanceReady` to
  emit `AshfoxInstanceReady`.
- Replacing an existing `AssetKey` despawns the superseded entity; monotonic owner tokens prevent
  the old entity's `Remove<AshfoxInstance>` observer from clearing the replacement entry.
- `AshfoxChangeQueue` deduplicates `(generation, key, label)` entries and dispatches
  `AshfoxChangeDispatched` exactly once in `AshfoxSet::SpawnBudget`.
- Exiting `AshfoxWorldPhase::Active` despawns entities tagged with
  `DespawnOnExit(AshfoxWorldPhase::Active)`, clears `AshfoxInstanceMap`, bumps
  `AshfoxChangeQueue`'s generation, and discards pending streaming/load work for clean restart.

## Playing layered actions

Use the action aliases selected in the exported GLB. For example, bind the walking
stride as `walk` and the upper-body bow draw as `draw`. With the `client` feature,
spawn the model with `spawn_gltf_instance` and start playback on `AshfoxInstanceReady`.
A replacement under the same key gets its own controller. Resolve sockets on the new
entity each time.

```rust
use ashfox_bevy::{animation::*, AshfoxInstanceReady, AshfoxSet};
use bevy::{animation::AnimationPlayer, prelude::*};

fn ready(
    event: On<AshfoxInstanceReady>,
    cache: Res<AshfoxGraphCache>,
    mut actors: Query<(&mut AshfoxAnimationActor, &mut AnimationPlayer)>,
) -> bevy::ecs::error::Result {
    let Ok((mut actor, mut player)) = actors.get_mut(event.entity) else {
        return Ok(());
    };
    let schema = &cache.get(actor.graph_key()).unwrap().schema;
    for (action, id) in [("walk", "base"), ("draw", "upper")] {
        let Some(layer) = schema.layer(id) else { continue };
        let options = PlayOptions {
            layer,
            extract_travel: id == "base",
            ..default()
        };
        actor.play(action, options, &cache, &mut player)?;
    }
    actor.controls.aim = Vec2::new(10., 3.);
    actor.controls.grip = true;
    Ok(())
}

fn move_actor(mut actors: Query<(&mut AshfoxAnimationActor, &mut Transform)>) {
    for (mut actor, mut root) in &mut actors {
        if let Some(delta) = actor.take_travel() {
            let facing = root.rotation;
            root.translation += facing * delta.translation.as_vec3();
            root.rotate_local_y(delta.radians as f32);
        }
    }
}

fn install(app: &mut App) {
    app.add_observer(ready)
        .add_systems(Update, move_actor.after(AshfoxSet::AnimationSync));
}
```

Scope the observer to the selected actor when spawning multiple rigs. Give the
equipment scene an `AshfoxSocketAttachment` with the actor as `host`, its chosen
grip `socket` and the mount offset as `local_transform`. Play any moving item
action on the item's player. A support anchor engages the opposite free hand
during the union of authored `grip_window` intervals, or throughout playback
when no intervals exist. Remove the attachment to detach the item. Only rigid,
opposite two-bone arms are supported. Targets outside reach clamp to the arm's
reach and a solution outside joint limits leaves the sampled arm unchanged.

Send intent before `AshfoxSet::AnimationSync`. Playback defaults to in-place.
Extraction requires a compiled trajectory on Base or Full. Consume one local
delta in that update, resolve collision and apply the accepted movement. Discard
the delta on teleport. Seeking rebases the next interval without moving the root.
The plugin advances the controller even off camera. For manual simulation only,
pass a reusable cue vector to `advance` and clear it between ticks.

Full-body plays take priority over all partial layers. A higher `priority` wins,
the latest wins ties, and death ends live control. Use `PlayOptions::allow` to
retain individual controls on Full. Aim and independent look use yaw and
pitch in degrees. Create `Reaction::new(joint, reference, sample)` once per
affected joint, push it to `controls.reactions.entry("recoil".into()).or_default()`, and vary
`weight` from zero to one. Each frame starts from the native sample, applies
aim followed by reactions in ID order, and solves the support arm against the posed
equipment before transform propagation.

Observe `AshfoxAnimationCue` for the instance, generation, clip, cycle, edge,
event ID, normalized `phase`, payload and final `world_transform`. Read
`cue.edge` for the delivered edge, including reconciliation. The immutable
`record` describes the authored boundary. A seek reconciles windows without
replaying points. Replacing or stopping an action inside the observer suppresses
its remaining crossings and closes observed windows. The host owns gameplay,
including projectile creation, damage, inventory and collision.

## Budgets & Supported Channels

- **Streaming (`AshfoxRegionalConfig::budget`)**: up to six concurrent reads (8 MiB), two uploads per step (2 MiB), and 128 MiB for resident tiles and interiors.
- **Look channels**: directional sun/moon (`DirectionalLight`), planetary atmosphere
  (`Atmosphere` / `ScatteringMedium`), exponential fog (`DistanceFog`), camera exposure
  (`Exposure`), `Tonemapping::AcesFitted`, emissive scaling on owned `StandardMaterial`s, and
  exclusive camera IBL (`AtmosphereIbl` or caller-owned `EnvironmentMap`).
- **Cloud shade**: each `AshfoxLookSun` under a cloud deck carries a `DirectionalLightTexture` of the
  sky's own cloud transmittance, rewritten by one 512 x 512 compute pass a frame, so every lit
  surface takes it on top of the shadow map. It needs the adapter's texture binding arrays.
- **Diagnostics**: `AshfoxAssetTracker` reports structured `Pending/Ready/Failed/Cancelled`
  transitions; `AshfoxLookPlan::diagnostics` and `AshfoxLookDiagnostics` report missing atmosphere,
  stage fallbacks, missing environment maps, and unsupported fields: without `render`, `clouds`,
  `valleyMist`, `alpenglow`, and `mieHalo` (with `render`, `aerial_agx.wgsl` draws all four;
  `mieHalo` also reddens the low-sun plan). The plan retains the authored weather. Inserting an
  `AshfoxWetnessState` overrides its surface response, including explicit zero values. `grade` (`saturation`, `shadowFade`, `highlightFade`,
  `contrast`; neutral defaults `1`, `0`, `0`, `1`) is mapped right after AgX in `aerial_agx.wgsl`
  via shared `filmGrade.core.glsl`.

## Commands

```sh
cargo check --workspace --all-targets --all-features --locked
cargo test --workspace --locked
cargo check --no-default-features --locked
cargo clippy --workspace --all-targets --all-features -- -D warnings
cargo tree --no-default-features -e features | grep -E 'bevy_render|bevy_pbr|bevy_gltf|meshopt' # empty
cargo run --example headless
ASHFOX_REAL_EXPORT_DIR=/path/to/pack cargo test -p ashfox-bevy-foundation --features client --test foundation glb::real_cli_export_glb --locked -- --ignored --nocapture
ASHFOX_REAL_EXPORT_DIR=/path/to/pack cargo test --features client --test conformance client_gltf_label_helper_and_exit_cleanup --locked -- --nocapture
ASHFOX_REAL_EXPORT_DIR=/path/to/pack ASHFOX_CAPTURE_DIR=/tmp/ashfox-std-3444 \
  cargo run --features client --example world
```
