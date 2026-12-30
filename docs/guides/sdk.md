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
| `three` | `ashfox-three.ts`, `ashfox-simulation.mjs`, `ashfox-simulation.d.mts`, `examples/`, `ashfox-voxel.wasm`, `basis_transcoder.js`, `basis_transcoder.wasm`, `THIRD_PARTY_NOTICES.basis-transcoder.md`                                      | `GLTFLoader` + `MeshoptDecoder`, LODs, hooks, cues, pooled 3D audio and VFX, GPU-BAT crowds, streamed worlds, atmosphere, post pipeline, `getStats()` |
| `bevy`  | `bevy/` workspace (`Cargo.toml`, `Cargo.lock`, `src/lib.rs`, `src/hooks.rs`, `foundation/`, `streaming/`, `look/`, `animation/`, `examples/`) | `AshfoxPlugins` for Bevy `=0.20.1`, headless server default profile, optional `client` feature with GLB normalization and native look bindings        |

### Three.js

Import `ashfox-three.ts` from `<build.directory>/sdk/`. It has no external runtime dependency beyond `three`. Serve `ashfox-voxel.wasm`, `basis_transcoder.js` and `basis_transcoder.wasm` beside the JavaScript module that contains the SDK.

For standalone reads in Node or a browser, import `installSimulationModule`, `SpatialWorld` and `querySpatial` from `ashfox-simulation.mjs`. Call `installSimulationModule(module)` once per execution context with the compiled `ashfox-voxel.wasm` before querying or sampling a rig. The Three.js loader installs the same module automatically. A read before installation throws an initialization error. A valid query over unloaded terrain returns `unknown`.

Use `world.pin()` to keep one spatial revision across edits and eviction. Copy contacts before the next call on that reader and call `release()` when done. For parallel work, pass one dedicated MessagePort per Worker to `SimulationWorkers` and the other end to `serveSimulation` in the Worker. The host supplies the worker budget and owns termination. Workers receive the compiled module and acknowledge each revision before reading it. Submit `reader.workers()`, `runtime.pinQueries()` or `pinRig(glb, zones)` with the matching input columns to `run`. Release these handles after submission. Results follow input order even when workers finish out of order.

The default pool shares CPU permits with regional geometry jobs. Pass a smaller `SimulationBudget` to cap a pool. A busy pool refuses work before dispatch. Batch results use these consecutive rows.

| Input | Output per request |
| --- | --- |
| `ray`, `sweep` | Material or status, tile and XYZ cell, time fraction and XYZ normal |
| `route` | Path length or status followed by up to `steps` groups of tile and XYZ cell, starting at the origin |
| `contacts` | Status and count followed by up to `limit` groups of distance, XYZ point and XYZ normal |
| `pose`, `hitzones` | Ten local TRS floats per joint, then sixteen model matrix floats per joint. Hitzones append sixteen world matrix floats per zone |

Spatial rows use Float64 and poses use Float32. A miss is zero. Unavailable data returns `-8`, invalid contact input returns `-7` and truncated output returns `-5`. For contacts, provide three shape values per request. Use zeroes for points, half extents for boxes, or a capsule half axis with a positive radius.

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

Serve the published world’s `current.json` and `generations/` beside your page. This camera looks down a street in `fantasy_harbor`. Choose a position and target in your own world.

```ts
import * as THREE from 'three';
import { createAshfoxRuntime } from './dist/build/sdk/ashfox-three';

const renderer = new THREE.WebGLRenderer();
renderer.shadowMap.enabled = true;
renderer.setSize(1280, 720);
document.body.appendChild(renderer.domElement);
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(45, 1280 / 720, 0.05, 1500);
camera.position.set(6, 7.5, 2);
camera.lookAt(14, 8, -6);
camera.updateMatrixWorld();

const runtime = createAshfoxRuntime({ scene, renderer, camera });
const world = await runtime.loadWorld('./current.json');
let previous = performance.now();
renderer.setAnimationLoop((now) => {
  const dt = (now - previous) / 1000;
  previous = now;
  runtime.update(dt, camera);
  world.update(dt, camera);
  world.render(camera);
});
```

Shadow maps cost extra rendering passes and GPU memory. To leave shadows off, keep `renderer.shadowMap.enabled` false. Ashfox reports requested shadows once per affected world through `onDiagnostic` or a Three.js warning and leaves the host setting alone. The `lighting.shadowLights` limit applies only to point lights. Even the mobile tier uses a sun cascade with the atmosphere enabled.

Unzip the showcase’s `voxel_game.zip` into a `voxel_game/` folder beside the page. Replace the `runtime` and `world` declarations above with this block and keep the same render loop. The heron fishes until your game calls `await heron.setDamageState('damaged')`, which cues it to rest.

```ts
const runtime = createAshfoxRuntime({
  scene,
  renderer,
  camera,
  manifestUrl: './voxel_game/manifest.json',
});
const world = await runtime.loadWorld('./current.json');
const heron = await runtime.spawn('models.tideline_heron', { world, position: [9, 6, -1] });
heron.onCue('damage_state', ({ data }) => {
  if (data.state === 'damaged') heron.play('idle');
});
heron.play('fish');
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

Use sprites, nine-slice panels, skins, tokens and animations directly in your game. Optional `examples/` code handles input, HUD, movement, combat and saves. Import `ashfox-three.ts` or depend on `bevy/`. Only the Bevy example manifest configures windows and gamepads.

Export `fantasy_harbor`. Copy the [Quay build](sprites.md#play-the-quay-screen) directory `dist/game` to `ux` beside `current.json` and `generations/`. Both applications use the Quay spacing tokens and bitmap body font with its Korean fallback. The world supplies the chest, collision shapes and sounds.

- **Three.js** — Import `playHarbor` from the installed `examples/session.ts`. In an empty element at least 480 × 300 pixels, call `const stop = await playHarbor(element, new URL('/harbor/', location.href), new URL('./examples/harbor.json', import.meta.url))`. Call `stop()` before remounting.
- **Bevy** — In the installed `bevy/` directory run `ASHFOX_REAL_EXPORT_DIR=/absolute/harbor cargo run --locked --manifest-path examples/Cargo.toml --features audio`. Set `ASHFOX_SCENARIO` to select a different scenario. To play at night, set `ASHFOX_STAGE=night` or pass `'night'` as the fourth browser argument.

1. Press **1** for the empty site and **P** to install a chest. Press **E** to open, **D** to deposit one item and **E** to close. Save with **S**, remove with **X** and reload with **L**. Open and press **F** to retrieve.
2. Save while open, then remove and reload. The lid stays open without repeating the sound. **P** replaces a chest and **X** writes air. Both return the contents to the bag only after success. Try the same sequence at **2**, the prebuilt loft chest.
3. **O** writes the two door cells together. Each half has its own address. The application chooses both cells explicitly.

Set `chest` in `harbor.json` to the block name in your world, such as `spruce_chest`. To place it at a site `(x, y, z)`, pick the support below it. Use grid coordinates in this one-metre world and floating-point ray coordinates in Rust.

```ts
const hit = world.pickBlock([x + 0.5, y + 0.95, z + 0.5], [0, -1.95, 0]);
const blockId = world.blockId(name);
if (hit && blockId && hit.cell[1] === y - 1) {
  const result = world.applyEdits(world.revision, [
    { cell: [hit.cell[0], y, hit.cell[2]], blockId, facing: 2, state: 0 },
  ]);
  if ('failure' in result) throw new Error(result.failure);
}
```

```rust
use ashfox_bevy::{AshfoxRegionalState, RegionalVoxels};

let state = world.resource::<AshfoxRegionalState>();
let base = state.revision().unwrap().clone();
let id = state.voxels(|w| w.block_id(name)).flatten().unwrap();
if let Some(mut hit) = state.pick_block([x + 0.5, y + 0.95, z + 0.5], [0., -1.95, 0.]).unwrap()
    && hit.cell[1] == y as i32 - 1
{
    hit.cell[1] += 1;
    hit.value.block_id = id;
    hit.value.facing = 2;
    hit.value.state = 0;
    world.apply_edits(&base, &[hit], &[]).unwrap();
}
```

To toggle a picked chest, change only `hit.state ^ 1` in Three.js or use `hit.value.state ^= 1` in Bevy and submit the hit at the current revision. The application owns the bag and the contents by coordinate within this world. A rejected edit changes neither. Equal cell values cannot tell you whether an item survived replacement. Keep loose drops as actors.

Each session keeps one in-memory slot pairing a copy of the inventory with `world.save()` bytes. On load, publish the copy only after `world.restore` succeeds. For durable storage, persist both together and keep inventory outside AFXD.

For a larger game, the optional `examples/session.ts` also exports `PlayerInput`, `InputFocus`, `TextEntry`, `Feedback`, `HoldSelector`, `ContainerPair` and `CraftQueue`. Their Bevy counterparts live in the example’s `view` and `ux` modules.

## Save and restore a play session

Keep `ashfox-voxel.wasm` beside `ashfox-three.ts`. Look up a definition with `world.blockId(name)`. Write its ID, facing (0–3) and declared state code at a signed block coordinate. Write three zeroes to remove a block. Each cell appears once in a batch, which can cross brick and tile borders. To operate both halves of a door, include both cells explicitly. Pass occupant bounds in world metres to prevent placing solids inside them. A refusal leaves the revision unchanged and sends no event.

The first line of `index.jsonl` is the regional index header. Its optional `authoredLayers` array lists the distinct names from authored boxes in every `spatial.json` in ASCII order. The compiler omits the field when there are none. Names match `[A-Za-z_][A-Za-z0-9_]*` and cannot be `terrain`, `bridge`, `structure`, `door`, `model`, `water` or `trigger`. Both SDKs reject an undeclared query name as `invalid` before checking tile residency. A name used only in another tile is valid and returns `miss` in a loaded area with no matching contact.

Use the same verified regional index in both engines. For a full AFXD v2 save, supply `DeltaBase` with the world ID, index digest, saved revision, initial actors and checks for cells, assets, action cues, sockets and interactions. The application owns storage.

```ts
import { serializeDelta, validateDelta, voxelProjection, withVoxelCut } from './ashfox-three';

const stop = world.onRevision((revision) => console.log(revision.revision));
const result = world.applyEdits(world.revision, [
  { cell: [-1, 1, 0], blockId: 0, facing: 0, state: 0 },
], occupants);
if ('failure' in result) console.warn(result.failure);
stop();

const full = validateDelta(bytes, base);
const restored = world.restore(world.revision, voxelProjection(full), occupants);
if ('failure' in restored) throw new Error(restored.failure);
await storage.put(slot, serializeDelta(withVoxelCut(full, world.save())));
```

The world accepts only the voxel projection. Its empty application lists, tick 0 and period 1 carry no game state. Restore it in an isolated instance before binding actors and equipment. Keep the live instance until every binding succeeds. See `examples/gameplay/delta.ts`.

In Bevy import `RegionalVoxels` and use `apply_edits`, `save` and `restore` on the world. Observe `VoxelRevision` for accepted changes. Use `DeltaDocument::voxel_projection` and `with_voxel_cut` as in `examples/delta.rs`.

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
- Call `world.setWorldTime(seconds, origin)` to sample elapsed seconds from a key ID. Omit the origin to use the scene anchor. Seek within a key with `world.setTimeStage(id, fraction)`. `world.setWeather(preset)` selects the weather. `world.getActiveNightLights()` lists active fixtures.
- `world.setWetness(partial)`, `world.getWetness()`, and `world.queryWetExposureAt(wx, wy, wz)` manage rain wetness. Static scatter samples its exported origin plus 0.5 m in world-local Y.
- `createAshfoxWorldAtmosphere` drives the sky dome, clouds, Rayleigh/Mie scattering, and CSM. `createPostGraph` runs the post-processing pipeline.
- Point shadows cap dirty cube-face renders per frame by quality tier (`mobile` 0, `balanced` 2, `high` 3, `ultra` 6). Static faces are reused until casters move, stream, or change LOD. Call `world.update(dt, camera)` once per frame before rendering.

### Bevy 0.20.1

- `plan_world_look_from_json` builds an `AshfoxLookPlan` for an authored key ID. Store active plans in `AshfoxLookRegistry`. `AshfoxRegionalLook.seconds` measures elapsed time from `stage`, which defaults to the scene anchor. With `audio`, insert `AshfoxSounds` for the pack and a `SpatialListener` to hear the active soundscape.
- Tag owned entities with `AshfoxLookCamera`, `AshfoxLookSun`, `AshfoxLookSceneRoot`, and optional `AshfoxLookEnvironmentMaps`.
- With the `render` feature (enabled by `client`), `AshfoxLookPlugin` binds `DirectionalLight`, physical sky/clouds with height fog starting at the authored clear distance (40 m by default), shared AgX display transform, additive HDR bloom, `Exposure`, emissive scaling on Ashfox-owned materials, wet-surface/puddle/water/glass extensions, and exclusive camera IBL (`AtmosphereIbl` or caller-owned cubemaps).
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
- A world keeps the renderer supplied to `loadWorld` or inherited from the runtime. Call `world.attachAtmosphere()` to use that renderer or `world.attachAtmosphere(renderer, camera)` to change cameras on it. Passing another renderer throws immediately and leaves the world unchanged. Open a new world on that renderer instead.
- Tiles load and leave with the camera given to `world.update(dt, camera)`. `world.streamAround(cameraOrPos)` resolves once the view from there stands; `world.shownTiles()`, `world.onTile(listener)` and `world.stats()` report what is drawn.
- Query `world.findPath`, `world.isWalkableAt`, `world.heightAt` and `world.sampleVerticalSpanAt` over the loaded finest ground.
- `world.dispose()` unloads every tile and releases GPU resources.

### Bevy 0.20.1

- `AshfoxAssetsPlugin` registers async `AssetLoader`s for `manifest.json` and `current.json` and tracks states via `AshfoxAssetTracker` (`Pending`, `Ready`, `Failed`, `Cancelled`).
- `AshfoxOriginPlugin` rebases floating origins with `GridCell` and `f64` `CellLocalOffset`.
- `AshfoxRegionalPlugin` streams tiles around the observer. Use `AshfoxRegionalGround` to query height, walkability and underground spans where the finest tiles are visible.
- Exiting `AshfoxWorldPhase::Active` despawns `DespawnOnExit(AshfoxWorldPhase::Active)` entities, clears `AshfoxInstanceMap`, bumps `AshfoxChangeQueue`'s generation, and drops pending streaming work.

## Limits

### Rendering profiles

A pack can export a named rendering profile. Select it with `quality = kit.dusk;` in a world that imports the pack as `kit`.

```ashfox
ashfox 1
module profiles {
  export design dusk : quality_profile {
    base = high; gi = balanced; sampling = ultra;
    clear_air = 2m; bloom_energy = 0.6; art_policy = warning;
  }
}
```

The base supplies omitted `look`, `post`, `gi` and `sampling` groups. Bloom accepts linear `bloom_onset`, `bloom_knee` and `bloom_energy`. Omit `art_policy` to skip stock nonmetal, visibility and luminance targets. Use `warning` to publish findings in `world.quality.warnings` and `AshfoxLookPlan.quality.warnings`, or `error` to stop publication. Physical bounds always apply.

### Three.js

A host quality override replaces all four groups. Compare the scene's `quality` with the handle's `effectiveQuality`. The GI producer's `getRayDiagnostics()` reports `requestedTier`, effective `tier` and `capReason` when the device limits tracing.

Stock budgets come from `STOCK_QUALITY`.

| Tier       | CSM cascades | Max point lights | Shadowed point lights | Point shadow faces/frame | Ambient particles | Weather particles |
| ---------- | ------------ | ---------------- | --------------------- | ------------------------ | ----------------- | ----------------- |
| `ultra`    | 4            | 32               | 2                     | 6                        | 65,536            | 16,384            |
| `high`     | 3            | 24               | 2                     | 3                        | 32,768            | 8,192             |
| `balanced` | 2            | 16               | 1                     | 2                        | 16,384            | 4,096             |
| `mobile`   | 1            | 8                | 0                     | 0                        | 4,096             | 1,024             |

- Build crowd assets and SDKs together. The BAT stores joint transforms. GLB STEP tracks select baked atlas coordinates per instance.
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
