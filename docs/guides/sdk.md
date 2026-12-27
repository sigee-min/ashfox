# Runtime SDKs (`--sdk three|bevy`)

Ashfox emits runtime wrappers for Three.js and Bevy 0.20.1 alongside your compiled build outputs. Other engines load the standard glTF 2.0/GLB, PNG, and WAV/OGG files directly.

## Install

Pass `--sdk` to `ashfox build` (comma-separated or repeated):

```sh
npx --no-install ashfox build .ashfoxworkspace --sdk three --json
npx --no-install ashfox build .ashfoxworkspace --sdk bevy --json
npx --no-install ashfox build .ashfoxworkspace --sdk three,bevy --json
```

Or declare `sdk` in `.ashfoxworkspace` (defaults to `[]`):

```json
{
  "sdk": ["three", "bevy"]
}
```

Generated files are written deterministically to `<build.directory>/sdk/`:

| Target  | Emitted files                                                                                                                                     | Runtime focus                                                                                                                                         |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `three` | `ashfox-three.ts`, `session.ts`, `harbor.json`, `basis_transcoder.js`, `basis_transcoder.wasm`, `THIRD_PARTY_NOTICES.basis-transcoder.md`                                      | `GLTFLoader` + `MeshoptDecoder`, LODs, hooks, cues, pooled 3D audio and VFX, GPU-BAT crowds, streamed worlds, atmosphere, post pipeline, `getStats()` |
| `bevy`  | `bevy/` workspace (`Cargo.toml`, `Cargo.lock`, `src/lib.rs`, `src/hooks.rs`, `foundation/`, `streaming/`, `look/`, `animation/`, `examples/*.rs`) | `AshfoxPlugins` for Bevy `=0.20.1`, headless server default profile, optional `client` feature with GLB normalization and native look bindings        |

### Three.js

Import `ashfox-three.ts` from `<build.directory>/sdk/`. It has no external runtime dependency beyond `three`. Serve `basis_transcoder.js` and `basis_transcoder.wasm` beside your app when loading a world with KTX2 textures.

### Bevy 0.20.1

The emitted `bevy/` directory is a standalone Cargo workspace targeting Rust `1.97.1` and `bevy = "=0.20.1"`. It registers six domain plugins through `AshfoxPlugins`: `AshfoxAssetsPlugin`, `AshfoxOriginPlugin`, `AshfoxRegionalPlugin`, `AshfoxLookPlugin::new()`, `AshfoxAnimationPlugin`, and `AshfoxRuntimePlugin`.

| Profile | Features                   | Includes `bevy_render` / `bevy_pbr` / `bevy_gltf` / `meshopt` |
| ------- | -------------------------- | ------------------------------------------------------------- |
| Server  | default / `--no-default-features` | No                                                            |
| Client  | `--features client`        | Yes (`ashfox-bevy-foundation/client`, `ashfox-bevy-look/render`, `ashfox-bevy-streaming/render`) |

Add the `audio` feature to play sounds, for example `--features client,audio`. On Linux it links ALSA, so install the development package first, `libasound2-dev` on Debian and Ubuntu.

For the native client profile, call `register_ashfox_glb_source` before adding `AssetPlugin`. Add `AshfoxPlugins` after `AssetPlugin` and before `CorePipelinePlugin` / `PbrPlugin` so `ashfox-bevy-look`'s `init_asset::<Image>()` does not reset `TonemappingLuts` placeholders.

## First world

### Three.js

```ts
import * as THREE from 'three';
import { createAshfoxRuntime } from './dist/build/sdk/ashfox-three';

const runtime = createAshfoxRuntime({
  scene,
  audioListener,
  manifestUrl: './dist/game/game-assets/manifest.json',
});

const world = await runtime.loadWorld('world.valley');
const heron = await runtime.spawn('models.tideline_heron', { world, position: [4, 0, -2] });
heron.onCue('splash', (cue) => {
  applyDamageCone(cue.worldPosition, cue.data);
});
heron.play('fish');

// Inside your frame loop:
runtime.update(dt);
```

- `actor.anchors` and `actor.getAnchor(id)` resolve the GLB `anchor_<id>` nodes (see [Engine contract](#engine-contract)).
- `actor.colliders` reads the model’s solid parts and optional `spaces` from [the game manifest](game-assets.md).
- `actor.getHitZone(collider)` resolves the matching `hitzone` metadata (`id`, `bone`, `multiplier`, `tag`).
- `actor.setDamageState(state)` (`"intact" | "damaged" | "destroyed"`) swaps damage-state variants and emits the `"damage_state"` event cue.
- `actor.equip(socket, assetId)` (`null` to unequip) attaches or replaces gear on a declared socket anchor.
- `actor.lod` exposes the `THREE.LOD` group when canonical `ashfoxTier` tiers (`0`, `1`, `2`) are present.
- `runtime.update(dt, cameraOrPos?)` advances animation mixers with distance-based LOD throttling while always advancing cue timers on true `dt`.
- `runtime.createCrowd(id, maxCount, { world })` renders baked `<name>.bat.bin` + `<name>.bat.json` crowds (`settings { crowd = true; }`) in one GPU-instanced batch per mesh with `play(index, clip, ...)` and `setInstanceColor(index, r, g, b)`.
- For a one-shot sword trail pass `blade: { tip, heel, color, cut: 0 }` in the third argument of `spawnVfx`. Use the two live socket objects and a linear Three.js color. Increment `cut` on each seek, pose cut or teleport. Bevy reads `AshfoxEffect.blade = Some((tip, heel))`, `blade_color` and `cut` after transform propagation. The last tenth of a second follows the blade even off camera.
- For an impact mark use world attachment, a contact anchor, the outward axis normal and `receiver: { object, min, max }` (Bevy `Some((entity, min, max))`). Supply the struck solid box in world coordinates, confined to its exposed face. Invalidate the owner when replacing the face. The mark clips to complete sixteenth-block pixels. It appears when the last flash ends, or immediately if there is no flash. From then it lasts one effect duration and fades over the final third. Use a ring layer for an expanding, depth-tested wave.
- `runtime.spawnVfx(id, anchor)` resolves a `kind: "vfx"` entry and returns a handle with `stop()`.

### Bevy 0.20.1

Run the headless server profile or the native client example from the emitted `bevy/` workspace:

```sh
cargo check --no-default-features --locked
cargo run --example headless --locked
ASHFOX_REAL_EXPORT_DIR=/path/to/pack ASHFOX_CAPTURE_DIR=/tmp/ashfox-world \
  cargo run --features client --example world --locked
```

In the headless profile, `build_server_app(asset_plugin)` wires `MinimalPlugins`, `AssetPlugin`, and `AshfoxPlugins`. In the client profile, register the normalizing GLB source before `AssetPlugin`, enter `AshfoxWorldPhase::Active`, and spawn scenes with `spawn_gltf_instance`:

```rust
register_ashfox_glb_source(
    &mut app,
    AssetSourceId::Default,
    &export_dir,
    GlbDecodeLimits::default(),
);
app.add_plugins((
    MinimalPlugins,
    AssetPlugin {
        file_path: export_dir.to_string_lossy().into_owned(),
        ..Default::default()
    },
    bevy::world_serialization::WorldSerializationPlugin,
    AshfoxPlugins,
    RenderPlugin::default(),
    ImagePlugin::default(),
    MeshPlugin,
    bevy::camera::CameraPlugin,
    LightPlugin,
    CorePipelinePlugin,
    GltfPlugin::default(),
    PbrPlugin::default(),
));
// Enter AshfoxWorldPhase::Active before spawning:
let entity = spawn_gltf_instance(
    &mut commands,
    &asset_server,
    &mut instances,
    AssetKey::new("heron")?,
    "models/tideline_heron/tideline_heron.glb",
    0,
);
```

- `spawn_gltf_instance` loads `GltfAssetLabel::Scene(index).from_asset(path)` into `WorldAssetRoot`, tracks `AssetKey -> Entity` in `AshfoxInstanceMap`, and emits `AshfoxInstanceReady`.
- Replacing an existing `AssetKey` despawns the previous entity safely using monotonic owner tokens.
- `AshfoxAnimationPlugin` shares `AnimationGraph` handles through `AshfoxGraphCache`, supports `SkeletonSchema::layer`, emits `AshfoxAnimationCue`, and syncs sockets in `AshfoxSet::SocketSync`.
- `AshfoxChangeQueue` deduplicates `(generation, key, label)` changes and emits `AshfoxChangeDispatched` once in `AshfoxSet::SpawnBudget`.

## Play the Harbor session

Export `fantasy_harbor`. Beside its `current.json` and `generations/`, put the [Quay build](sprites.md#play-the-quay-screen) directory `dist/game` under the name `ux`. Keep the Quay pack’s `ux/manifest.json`, `ux/sprites/` and `ux/models/spruce_chest/` together. Both examples read the same `harbor.json` scenario.

- **Three.js** — Import `playHarbor` from the emitted `session.ts`. Give an empty, relatively positioned element at least 320 × 180 CSS pixels. Call `const stop = await playHarbor(element, new URL('/harbor/', location.href), new URL('./harbor.json', import.meta.url))` with the served directory URL ending in a slash. Click to capture the pointer. Click again after leaving a menu or regaining focus if capture needs a fresh gesture.
- **Bevy** — From the emitted `bevy/` directory run `ASHFOX_REAL_EXPORT_DIR=/absolute/harbor cargo run --locked --features session --example session`. Set `ASHFOX_SCENARIO` to use a different scenario file. Set `ASHFOX_STAGE=night` for night, or pass `'night'` as the fourth browser argument. On Linux, enable Bevy’s `bevy_gilrs` feature in the host game and install the libudev development package, or supply Bevy gamepad events through another backend. Install system fonts covering the languages used in labels.

1. Aim at the door with the mouse or right stick. Press E or the south button to open the stores. Try C before collecting supplies to see a refusal.
2. Press F or the north button over the coins to take half. Move right and press Space or the west button to deposit them. Return left and press Q or the right bumper to move the rest. Move the key to the hand with two clicks. Press C or the left bumper to craft with six coins.
3. Press P or Start over the open inventory, switch away and return, then use Escape or the east button to close each layer. Hold R or the left trigger, point up and release to preview placement. Use E twice to place and gather. Enter opens chat and sends the typed message. Hold Z or the right trigger to aim again.

Drain the player input once per fixed step. Only the focused layer handles each event. The host waits `delay` ticks for orders and reconciles command IDs with the next slot snapshot. Bind durable placement at `host.placed = true` in each accepted placement branch. The example keeps that block only for the session. Call `stop()` before mounting again to release the loop, input, atlas and world. Close and relaunch the native app to start with fresh state.

For a second skin, copy the sprite sources referenced in `art` into a user pack with the same spruce chest model. Prefix every sprite ID with `tide_`, recolour the material ramps and rebuild the nearest-filtered pack as `ux`. Change the `art` values in your scenario to match, keeping the state suffixes (for example `tide_slot#focused`). Change `title` to try a long translated heading. The input bindings and session code stay the same.

## Walk, shoot and drive in Harbor

Use the same exported Harbor world as above. Build a nearest-filtered [game pack](game-assets.md) with the three model sources `std/asset/folk/arcana/pathfinder`, `std/asset/prop/shortbow` and `std/asset/prop/freight_cart`. Use their final names as asset IDs. In the exported copy of Pathfinder, import `"std/model/motion/humanoid/tasks"` as `tasks` and add `sit = tasks.straight_sit` to the motion list. Put the pack’s entire `game-assets` directory beside `current.json` as `crossing`. This route reads the model manifest directly and needs no shop atlas.

- In Three.js, import `playCrossing(parent, root, scenario, host)` from the emitted `session.ts`. Use the first three arguments and stop function from `playHarbor`. Supply one [block host](cli.md#local-block-edits) connection per player. In Node open `openBlockHost` on the authored world. Forward `prepare(command)`, `confirm(receipt)` and `discard(command, reason)` asynchronously, transporting binary ranges as `Uint8Array`. Close the host on `close()`.
- In Bevy, put the installed `ashfox` on PATH and run `ASHFOX_WORLD_SOURCE=assets/worlds/fantasy_harbor.ashfox ASHFOX_CROSSING=1 ASHFOX_REAL_EXPORT_DIR=/absolute/harbor cargo run --locked --features session --example session`. Resolve the source path from the launch directory. Set `ASHFOX_CHECKPOINT` to a dedicated save file to keep the checkpoint across launches.

Walk with WASD. Face the door and press E to move the leaf. Approach the bow and press F to equip it. Face the target, hold Z and press Space to fire. On a hit the target raises its arms for 0.4 seconds. The inspector keeps the contact normal visible during that reaction. Press G to inspect the live geometry. Approach the cart on its entry side, press B to board, drive with W or S and press B again to get off. After leaving the seat, press K to save a checkpoint, walk away, press L to restore and continue walking. Save on foot with the weapon equipped and the door at rest.

A missing world cell cannot certify a clear path. Wait for residency and retry. If a cast reports truncation, narrow the query or increase the spatial allowance. A denied boarding attempt leaves the player on foot. Check the seat capacity, approach clearance and support under the socket. A blocked exit keeps the rider attached. Move the vehicle to a clear landing and retry.

For another pack, change the model IDs, hand socket, projectile anchor, clip names and starting positions under `crossing` in `harbor.json`. Supply a carrier with posed collision and a seat. Match the free capsule and seated probes to the rider. Keep the placement and leaf IDs tied to the actual world export.

**Wall edit** — Walk into the wall left of the door to check that it blocks you. Turn inspection on with G and press X to remove the three `crossing.wall` cells. Wait for publication. The blue route should cross the orange dirty cells. Walk inside with W and back out with S. Save with K, move away and restore with L. Check the foot position, door, opening and dirty revision against the save. To replay the first cut on a fresh world, reopen the same browser origin and profile or relaunch Bevy with the checkpoint file, equip the weapon again and press L. Stand clear and press X to rebuild the wall. Walking and the route should stop at it again.

Match the world name, index digest and session generation to the host. Move clear on an occupancy refusal. Check tile residency and the host byte budget on loading or capacity failures. If confirmation fails, verify the host state against the published receipt before retrying.

### Inspect one fixed step

Create `new GameplayDebug(scene)` in Three.js or store `gameplay::debug::GameplayDebug::default()` on the Bevy client. After publishing poses, call `debug.update(view, read)` or `debug.update(world, Some(&view), read)` in an exclusive Bevy system. Return a lazy sequence of `GameplaySample` records, paired with their IDs in Rust. Borrow only the current step. Consume query hits before reusing query scratch.

Select layers independently. Use `solids` for posed boxes or convex edges, `contacts` for normals, `sweeps` for queries, `sockets` for bone axes, `seats` and `entries` for bottom-centred clearance frames, `attacks` and `hurt` for consecutive combat poses, `links` for adjacent path points, `steering` for one second of velocity and `dirty` for a receipt, change index and block scale. Dirty cells appear only at the published revision. Rust uses the corresponding `DebugLayer` variants.

Set `revision`, absolute `observer`, render `origin`, clipping `distance` in metres and positive `visits` and `segments` limits. Omit `selection` to see all identities. Otherwise supply exact feature, socket, region or command IDs. A reached limit sets `truncated`. Pass an empty layer set or disable with `undefined` or `None` to skip the reader and release the batch. Call `dispose()` or `dispose(world)` on exit. Counters report records visited, visible segments, submitted batches and vertex payload bytes.

## Save and restore a play session

Use the same verified regional index in both engines. Bind `base` to the world ID, index digest and expected edit revision from the host. Supply the initial actor map and pure checks for cells, assets, action cues, socket capacity and interaction targets. Keep storage in the game.

Call `blocks.begin()` before preparing edits. Pass only successful receipts to `blocks.committed` and release rejected attempts with `blocks.cancelled()`. Capture after fixed dispatch. Retry a busy cut after pending commands, reservations and leaf motion settle.

```ts
const session = new DeltaSession(game, (g) =>
  captureDelta(base, g.blocks, {
    ...g,
    tick: g.sim.tick,
    period: g.sim.period,
    entities: g.sim.settled(g.assetFor, g.motors),
  }),
);
const bytes = DeltaSession.serialize(session.snapshot(base));
await storage.put(slot, bytes);
const saved = await storage.get(slot);
DeltaSession.validate(saved, base);
const previous = await session.restore(saved, base, openIsolatedGame);
previous.dispose();
```

`openIsolatedGame` opens a fresh instance of that base. Its candidate publishes each batch through the regional edit API, loads the actors, then resolves equipment, seats and cargo. Finish by hydrating interactions and combat with the new handles and seeding `new DeltaBlocks(world.revision, document)`. Dispose of failed candidates in `discard`. Read `session.current` after the swap.

In Bevy implement `DeltaCandidate` on the session owner. Use `DeltaDocument::capture` from `read`, `DeltaBindings` for new roots and sockets, and `BlockTransaction::stage` for the isolated world. Call `snapshot(&base)?.serialize()?` after dispatch and `restore(&bytes, &base, open_isolated_game)?` at an exclusive boundary. The previous session is returned on success.

## Shoot and cast on the move

Select models from `std/asset/folk/arcana/` in a [game pack](game-assets.md).
Use the file stems as asset IDs. The archer needs both `pathfinder` and
`field_bow`, with the right hand free. `magus` includes a staff. `invoker`
uses empty hands. Select just the bindings you need in each model’s `motions`
list. Include the referenced sounds and effects in the pack under their cue names.

This Three.js example uses a manually stepped runtime, a world and the `THREE` namespace. Advance each
actor once per tick. Its equipment advances automatically.

```js
const archer = await runtime.spawn('pathfinder', { world });
const bow = await archer.equip('off_hand', 'field_bow');
const mage = await runtime.spawn('magus', { world });
const caster = await runtime.spawn('invoker', { world });
const play = (actor, id, layer = 'upper') =>
  actor.play(id, { layer, transitionDuration: 0 });
function frames(actor, count) {
  for (let i = 0; i < count; i++) actor.update(1 / 30);
}
function shoot(id, count) {
  play(bow, id, 'full');
  play(archer, id);
  frames(archer, count);
}
const shots = [];
const axis = new THREE.Vector3();
archer.onCue('arrow', ({ worldPosition, data }) => {
  const direction = bow.anchors[data.direction_socket].getWorldDirection(axis).negate();
  shots.push({ origin: worldPosition, direction: direction.toArray() });
});
play(archer, 'walk', 'base');
shoot('nock', 27);
shoot('draw', 20);
shoot('aim_hold', 42);
shoot('release', 17);

const edges = [];
mage.onCue('arcane_pulse', e => edges.push([e.cue.edge, e.reason]));
play(mage, 'idle', 'base');
play(mage, 'staff_windup');
frames(mage, 15);
play(mage, 'channel_loop');
frames(mage, 120);
play(mage, 'staff_exit');
frames(mage, 22);
play(mage, 'hammer_plant', 'base');
play(mage, 'area_burst');
frames(mage, 41);

play(caster, 'idle', 'base');
play(caster, 'heal');
frames(caster, 34);
play(caster, 'buff');
frames(caster, 105);
caster.stopLayer('upper');
play(caster, 'summon');
frames(caster, 40);
```

Expect `take_arrow`, `nocked` and one `arrow` projectile at the posed nock.
Use the bow’s local −Z for direction even when a shorter arm turns the wrist. Use `idle`, `crouch` or `crouch_walk` instead of
`walk` without changing the upper sequence. For travel, apply the
[base layer’s extracted displacement](animation.md) through host collision.
Keep a fixed step of 1/30 s or smaller through release. Return to `bow_idle`
after recovery or start another nock in the `nock` window. To cancel at full
draw, replace release with `shoot('cancel_draw', 24)`. The arrow remains
nocked and no shot fires. During draw, start both cancel clips and seek
both layers to 0.65 minus elapsed draw seconds. Redraw from there after
the let-down. Interrupt an early reach in its `cancel` window with `bow_idle`.

The staff channel opens `arcane_pulse` three times. It closes at both loop
seams and once with `interrupt` on exit. Use the same ownership rule for
`buff_aura` and the bare-hand sequence `windup` → `channel` → `exit_channel`.
Start a sustained effect on the event’s open edge and stop that instance
on every close, including interruption. Key handles by actor, generation
and event ID. Follow `weapon_tip` for the staff and `cast_point` for the palm.

Play `staff_cast` or `cast` directly for a charged `bolt` projectile. The
slam needs the paired standing plant on level ground. Expect one `ground`
impact on frame 22. Query the `area` window through frame 25, hitting each
target once. The hand sequence reports `heal_target`, three `buff_aura`
open/close pairs and `summon_target`. Use `cancel` windows for voluntary
interrupts. The host selects spells, validates targets, pays costs and
creates projectiles or summoned actors.

## Light and weather

### Three.js

- `loadWorld(idOrUrl, { lighting: { maxLights, shadowLights }, quality })` configures the camera-proximity light pool and quality tier (`ultra`, `high`, `balanced`, `mobile`).
- `world.setTimeStage(stage)` and `world.setWeather(preset)` switch time-of-day (`dawn`, `noon`, `golden_hour`, `night`) and weather presets; `world.getActiveNightLights()` returns active night fixtures.
- `world.setWetness(partial)`, `world.getWetness()`, and `world.queryWetExposureAt(wx, wy, wz)` manage rain wetness. Static scatter samples its exported origin plus 0.5 m in world-local Y.
- `createAshfoxWorldAtmosphere` drives the sky dome, clouds, Rayleigh/Mie scattering, and CSM. `createPostGraph` runs the post-processing pipeline.
- Point shadows cap dirty cube-face renders per frame by quality tier (`mobile` 0, `balanced` 2, `high` 3, `ultra` 6). Static faces are reused until casters move, stream, or change LOD. Call `world.update(dt, camera)` once per frame before rendering.

### Bevy 0.20.1

- `plan_world_look_from_json` builds a validated `AshfoxLookPlan` from regional scene bytes for any `LookStage` (`Dawn`, `Noon`, `GoldenHour`, `Night`). Store active plans in `AshfoxLookRegistry`.
- Tag owned entities with `AshfoxLookCamera`, `AshfoxLookSun`, `AshfoxLookSceneRoot`, and optional `AshfoxLookEnvironmentMaps`.
- With the `render` feature (enabled by `client`), `AshfoxLookPlugin` binds `DirectionalLight`, physical sky/clouds with 40 m clear-air height aerial fog, shared AgX display transform, additive HDR bloom, `Exposure`, emissive scaling on Ashfox-owned materials, wet-surface/puddle/water/glass extensions, and exclusive camera IBL (`AtmosphereIbl` or caller-owned cubemaps).
- Water reads the scene behind it through Bevy's screen-space transmission, so a camera needs `DepthPrepass` and `ScreenSpaceTransmission`. The plugin adds both to every `AshfoxLookCamera` and keeps a `ScreenSpaceTransmission` you set yourself. A camera without them draws no water; for a tagged camera `AshfoxLookDiagnostics` reports `MissingWaterInput`. Water optics come from the world's `water[]` record that each water mesh names (`bodyIndex`); a mesh without one is not drawn and is reported the same way.

### Relief and rain on voxel surfaces

The terrain and structure arrays use sRGB base colour. Their linear ORMH bytes encode occlusion, perceptual roughness, metal fraction and height in [0, 1]. White reaches the face. Black lies one `relief_depth` below it. Normal RGB uses tangent space with +Y toward image up, opposite the increasing image row. Alpha stores depth below the tile mean relative to the deepest depression. A flat tile has zero depression. Mips average linear data within a layer, renormalize normals and add lost normal variance to GGX roughness using Toksvig filtering.

| Surface setting | Range and precedence |
| --- | --- |
| `relief_depth` | 0–0.05 m, overrides texture relief. Zero disables displacement and pooling. |
| `relief_steps` | Integer 0–32, default 32. Three.js caps the march at 0, 12, 20 or 32 steps by quality from mobile through ultra. |
| `relief_fade_start`, `relief_fade_end` | 0–1024 m, default 16 and 32. The end is a hard limit even if the start is later. |
| `patch_scale`, `fill_threshold` | 0–1024 m and 0–1, default 4.5 m and 0.36. Zero scale gives uniform rain coverage. Higher thresholds shrink patches. |
| `porosity`, `wet_darkening` | 0–1. Porosity overrides the material class. Darkening defaults to 1. |
| `wet_roughness_floor`, `wall_coating` | 0–1, default 0.04 and 0.48. Coating controls the vertical film. Only upward faces collect water. |

Enable `flags.wet` and set weather `wetness` and `puddle_level` in [0, 1]. An explicit level of zero leaves only a film. When omitted in a weather preset, the level follows the wetness curve. Shelter limits both responses. The 32-step device ceiling and distance fade bound the ray march without changing block geometry.

## Streaming

### Three.js

- `runtime.loadWorld(idOrUrl)` loads a published world by its manifest id or the URL of its `current.json`, and resolves once the view from its start stands.
- Tiles load and leave with the camera given to `world.update(dt, camera)`. `world.streamAround(cameraOrPos)` resolves once the view from there stands; `world.shownTiles()`, `world.onTile(listener)` and `world.stats()` report what is drawn.
- Query `world.findPath`, `world.isWalkableAt`, `world.heightAt` and `world.sampleVerticalSpanAt` over the loaded finest ground.
- `world.dispose()` unloads every tile and releases GPU resources.

### Bevy 0.20.1

- `AshfoxAssetsPlugin` registers async `AssetLoader`s for `manifest.json` and `current.json` and tracks states via `AshfoxAssetTracker` (`Pending`, `Ready`, `Failed`, `Cancelled`).
- `AshfoxOriginPlugin` rebases floating origins with `GridCell` and `f64` `CellLocalOffset`.
- `AshfoxRegionalPlugin` streams tiles around the observer. Use `AshfoxRegionalGround` to query height, walkability and underground spans where the finest tiles are visible.
- Exiting `AshfoxWorldPhase::Active` despawns `DespawnOnExit(AshfoxWorldPhase::Active)` entities, clears `AshfoxInstanceMap`, bumps `AshfoxChangeQueue`'s generation, and drops pending streaming work.

## Limits

### Three.js

Quality-tier budgets are defined once in `LOOK_QUALITY_TIERS`:

| Tier       | CSM cascades | Max point lights | Shadowed point lights | Point shadow faces/frame | Ambient particles | Weather particles |
| ---------- | ------------ | ---------------- | --------------------- | ------------------------ | ----------------- | ----------------- |
| `ultra`    | 4            | 32               | 2                     | 6                        | 65,536            | 16,384            |
| `high`     | 3            | 24               | 2                     | 3                        | 32,768            | 8,192             |
| `balanced` | 2            | 16               | 1                     | 2                        | 16,384            | 4,096             |
| `mobile`   | 1            | 8                | 0                     | 0                        | 4,096             | 1,024             |

- Rebuild crowd assets and SDKs together. BAT schema version 2 stores panel switches in a base-256 directory; version 1 assets must be re-exported.
- An unresolved `spawnVfx(id, anchor)` ID is reported through `onDiagnostic` (or thrown when no handler is set) and draws nothing.
- World terrain edge highlights, connected borders, and contact weathering run on `balanced`, `high`, and `ultra`; `mobile` skips them.

### Bevy 0.20.1

`AshfoxRegionalConfig` defaults to six concurrent reads (8 MiB), two uploads per step (2 MiB), and 128 MiB for resident tiles and interiors.

Default `GlbDecodeLimits` bounds: `64 MiB` raw GLB input, `32 MiB` JSON chunk, `64 MiB` single buffer view, `256 MiB` total decoded bytes, `65,536` bufferViews, and `65,536` accessors.

`AshfoxLookPlan::diagnostics` and `AshfoxLookDiagnostics` report missing atmosphere, stage fallbacks, missing environment maps, and unsupported fields. Without `render`, they report `clouds`, `valleyMist`, `alpenglow`, and `mieHalo` (with `render`, `aerial_agx.wgsl` draws all four; `mieHalo` also reddens the low-sun plan). The plan retains initial weather. An explicit `AshfoxWetnessState` resource overrides it, including zeros. Both SDKs map `grade` (`saturation`, `shadowFade`, `highlightFade`, `contrast`; neutral defaults `1`, `0`, `0`, `1`) immediately after AgX via the shared `filmGrade.core.glsl` kernel; legacy `grade_warm`/`grade_cool` split-toning has been removed. The Bevy SDK does not include built-in `spawnVfx`, `createCrowd`, or point-shadow cube budgeting.

## Engine contract

Both SDKs follow the same asset rules so one export behaves consistently across runtimes:

- **Anchors and hitzones**: the exported GLB nodes are the only placement authority. The exporter writes `anchor_<id>` and `hitzone_<id>` under their bone with the bone-local pose `inverse(boneWorld) * modelSpacePose`; a hitzone node keeps model axes at rest, so `size` is in model axes. `.hooks.json` positions are model-space metadata, never a placement fallback. An anchor or hitzone declared in `.hooks.json` without its GLB node is reported as an error (`has no GLB node`) and is not synthesized.
- **Animation cues and loop mode**: each clip's glTF `extras` (`ashfoxLoop`, `ashfoxDurationSeconds`, `ashfoxCues`) is the only authority. Three.js reads it through `GLTFLoader`; Bevy 0.20.1 preserves `extras` through `register_ashfox_glb_source` / `normalize_glb`.
- **VFX lifetime**: in Three.js, `once` effects retire at `durationSeconds` and `loop` effects remain active until `stop()` or owning actor disposal.

### Trees and foliage

Use v1 `limb` with `mid` and `end_radius` for a bent, tapering trunk. Start each fork on a parent limb. Logs follow the local growth direction unless you specify an axis. The `std/structure/tree/anatomy` module provides root flares and fork prefabs. For other palettes use the same limb operations with your own bark and leaf blocks. Overlap several offset `canopy` layers and vary `density` and `hollow` for gaps. Use the seeded `bark` texture layer for grooves and branch scars. Keep an unobstructed stem above grade when placing a tree near a path.
