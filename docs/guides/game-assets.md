# Engine-neutral game assets

Minecraft resource packs are one delivery target. General voxel and low-poly
games use `packs[].format: game_assets`, which emits GLB models, PNG sprites,
WAV or OGG sound variants, and an engine-neutral `manifest.json` runtime manifest.
A game addresses assets by configured IDs instead of guessing build paths.

The same `.ashfox` sources and named `exports` can feed several game packs and
Minecraft packs in one atomic build. This does not introduce another source
language or couple the source compiler to a particular game engine.

## Color, material, and host capability requirements

Ordinary game-pack assets (models, structures, sprites, tiles, and sounds) are standard glTF 2.0/GLB, PNG, and WAV/OGG files indexed by `manifest.json`. Any compatible glTF 2.0, PNG, or WAV/OGG reader can open them without the Ashfox SDK. Streamed worlds (a `current.json` and the generation it names) use the retained SDK runtime harness.

Author albedo in sRGB and preserve nearest-neighbor filtering on pixel-art albedo textures. Cubic geometry, PBR metallic-roughness/occlusion/emissive channels, alpha cutout/blend modes, skins, and animation clips are preserved in standard glTF 2.0 form. Host engines own tone mapping, display transfer (single sRGB output), and any optional post-processing:

- **Three.js**: forward WebGL2 rendering with `NeutralToneMapping` and `SRGBColorSpace` output.
- **Bevy 0.20.1**: native client (`--features client`) using `register_ashfox_glb_source` ahead of `AssetPlugin`, with the shared AgX display transform, additive HDR bloom, 40 m clear-air aerial fog, physical sky/clouds, `Exposure`, and wet-surface/puddle/water/glass materials bound by `AshfoxLookPlugin`.
- **Other engines**: load the standard glTF 2.0/GLB, PNG, and WAV/OGG files directly with an importer that supports the required extensions below.

Both SDKs identify glass by `extras.ashfoxPane` on the GLB material. Renaming a material leaves its shader unchanged. A pane blends once at every distance. Until the interior loads, `extras.ashfoxBackingRoom` links the backing to its room so its windows respond to daylight and active lamps.

### Required glTF extensions and host capability limits

Every model, structure, and VFX GLB declares its required extensions in `extensionsRequired` and in the `manifest.json` `requiredExtensions` array:

- `KHR_mesh_quantization`: vertex positions, normals, and UVs are quantized to compact integer types (`SHORT`/`UNSIGNED_SHORT`/`BYTE`). Hosts must support quantized accessors (supported by Three.js `GLTFLoader`, the Bevy 0.20.1 SDK via `register_ashfox_glb_source`, and other glTF 2.0 importers that implement `KHR_mesh_quantization`).
- `EXT_meshopt_compression`: geometry buffers are Meshopt-compressed. Hosts must enable a Meshopt decoder (e.g. `MeshoptDecoder` in Three.js, `register_ashfox_glb_source` in the Bevy 0.20.1 SDK, or a `meshoptimizer` decoder in other glTF 2.0 importers).

Hosts without `KHR_mesh_quantization` or `EXT_meshopt_compression` support cannot decode Ashfox GLBs. Lit painterly surfaces vary the albedo of unprotected ramps; occlusion stays in ORM; explicit PBR settings take precedence over whole chart tokens such as `steel`.

## Configuration

Download [the showcase project](/downloads/showcase.zip) and extract it, or inspect
`docs/showcase/.ashfoxworkspace` for a complete multi-domain showcase configuration.
Its pack declaration is:

```json
{
  "name": "voxel_game",
  "format": "game_assets",
  "directory": "dist/voxel_game",
  "archive": true,
  "audio": "wav",
  "unitsPerMeter": 1,
  "pixelsPerUnit": 16,
  "spriteFilter": "nearest",
  "assets": [
    { "id": "models.tideline_heron", "source": "tideline_heron", "path": "models/tideline_heron" },
    { "id": "sprites.wayfinder_dial", "source": "wayfinder_dial", "path": "sprites/wayfinder_dial" },
    { "id": "sounds.glass_chime", "source": "glass_chime", "path": "sounds/glass_chime" }
  ]
}
```

All fields shown are required. `source` is an export name; `id` is the runtime
asset ID; `path` is a relative directory inside the package. IDs must be unique
within the package. File/directory conflicts and duplicate emitted paths fail,
even when the bytes match. Paths cannot escape the package or occupy the reserved
`manifest.json` path. Bindings accept only `glb`, `png`, and `wav` source exports.
Minecraft-specific file trees are not interpreted as generic models.

Set `audio` to a single string (`wav` or `ogg`) and `spriteFilter` to a single string
(`nearest` or `linear`). Arrays are invalid even when they contain one choice.

`audio: wav` needs no external encoder. `audio: ogg` converts bound sounds through
the built-in WebAssembly OGG Vorbis encoder with no external tools required. A pack with no sounds
never invokes audio encoding. The original WAV exports remain available separately.
The package always emits a folder; `archive: true` adds a stable ZIP containing
exactly that folder's files, with `manifest.json` at the archive root.

## GLB encoding and import settings

Every model, structure, and VFX GLB uses canonical binary compression (quantized
vertex attributes and Meshopt compression) with embedded textures, meshes,
materials, skins, and animation clips in a single `.glb` file. Static scene
assets need no idle animation; geometry, texture coverage, and any authored
animation are still validated. Actor-specific Minecraft targets retain their idle
requirement.

A GLB export declaration specifies the entry and output directory:

```json
{
  "name": "tideline_heron",
  "entry": { "packageName": "models", "entryName": "tideline_heron" },
  "format": "glb",
  "directory": "dist/models"
}
```

The runtime manifest records the GLB's `requiredExtensions` (`KHR_mesh_quantization`
and `EXT_meshopt_compression`).

Every model and structure GLB is measured against its runtime performance budget
(draw calls, triangles, bytes and LOD ratios). Any GLB over budget fails the
build with a `quality.gate` error naming the exceeded metrics and suggested fixes.

GLB geometry follows the existing glTF exporter: one source `u` is encoded as
1/16 meter. The model's `coordinateSystem: gltf2` describes the encoded basis.
Let the receiving engine's GLB importer handle its axis/handedness conversion.
`unitsPerMeter` is an import hint for the game, not an extra baked transform; apply
it once if your importer does not already handle that conversion.
For example, use 1 for one engine unit per meter or 100 for centimeter-based units.

Sprite metadata carries canvas dimensions and `pixelsPerUnit`. At 16 pixels per
unit, a 16-pixel sprite is one game unit wide. Atlas textures always use nearest
sampling. The `spriteFilter` hint applies to separately delivered images.

## Runtime manifest

The returned pack destination contains:

```text
game-assets/
  manifest.json
  models/tideline_heron/tideline_heron.glb
  sprites/atlas.png
  sprites/atlas.json
  sounds/glass_chime/<variant>.wav
voxel_game.zip
```

`manifest.json` has `format: ashfox-game-assets`, `version: 1`, and `assets` ordered
by ID. Every file path is relative to the folder containing that manifest.
When a pack bundles two or more GLB assets, identical embedded PNG textures are
deduplicated by SHA-256 content hash into `textures/<hash12>.png` (recorded in
`sharedTextures` in `manifest.json`), and each GLB references the shared PNG via
relative URI with orphaned image bytes stripped from its binary chunk. Single-GLB
packs keep textures embedded inside the GLB for standalone drop-in use.
There are no absolute paths, compiler receipts or Minecraft registration files
inside the game folder. Build receipts remain in the canonical build bundle.

| Asset kind  | Runtime fields                                                                                                                                                                                                                                                                                                                                                                                                        |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `model`     | `model` file path, glTF coordinate convention, `unitsPerMeter`, required extensions, action names, `clipId` values and durations, model `colliders` (solid parts, rest bounds and usable spaces), and optional `crowd` (`settings { crowd = true; }` `.bat.bin`/`.bat.json` paths + clip row metadata)                                                                                                                                     |
| `structure` | `model` file path, `meta` (`.structure.json`), `colliders`, `unitsPerBlock`, required extensions, `size`, zone/light/interactable counts                                                                                                                                                                                                                                                                              |
| `sprite`    | Canvas `width`, `height` and `pixelsPerUnit`. The atlas holds frame geometry. Separate images carry `image`, `filter` and optional `nineSlice` margins.                                                                                                                                                                                                                                                              |
| `sound`     | codec and named variants with file paths, `frames`, `durationSeconds`, `sampleRate`, `channels`, `playback`, gapless OGG loop bounds (`loopStartSample`, `loopEndSample`), and `stream` (loops and variants of 6 s or longer stream; short one-shots preload into memory). In a `wav` pack built with a Vorbis encoder available, streamed variants are transcoded to `.ogg` and carry a variant-level `codec: "ogg"` |
| `vfx`       | `model` file path, `vfxSpec` (`.vfx.json`), required extensions, `loop` (`once` or `loop`) and `durationSeconds` copied from the compiled spec, so runtimes retire `once` effects at their end and keep `loop` effects until stopped                                                                                                                                                                                  |
| `world`     | `meta` (`current.json`); the generation it names stands beside it under `generations/`, and its index lists every other file with its digest                                                                                                                                                                                                                                                                          |

For a seat or cargo bay, put a locator inside the component bone that carries its floor.
For example, on the wheeled vehicle’s `body` bone, use
`locator bay { role = "cargo"; frame = "cargo"; capacity = (10u, 8u, 12u); load = (8u, 6u, 8u); entry = (0u, 12u, 0u); exit = (0u, 12u, 0u); }`.
Use one rig socket or anchor on that joint, or give the floor centre with bone-local
`at` and optional `rotate`. The compiler checks the empty capacity and every point
under the load footprint. Interior walls are the solid faces bordering this empty
space, with normals pointing into it. A space adds no material.

For `role = "seat"`, entry and exit give boarding and dismount candidates. Both
roles use outward offsets along one socket axis. The route rises by optional
`lift`, then follows the offset through the opening. Entry reverses that route.
The full load must clear the model along each approach. For a lid or gate,
specify the verified pose with e.g. `clip = "slide_open"; time = 1s;`.
Without a clip the compiler checks rest. Recheck access against the current
pose and surroundings before boarding or unloading.

Read `actor.colliders?.spaces` in Three.js or `GameAssetEntry::Model`’s
`colliders` in Bevy. Apply the current `bone` transform to each local
`box` (min/max) or `convex` (vertex hull). Use `aabb` for broad rejection at
rest only. Socket coordinates are metres. Reflect X when `mirror` is set,
rotate by XYZ degrees, translate by `origin`, then apply the bone transform.

### Parallel Bevy spatial queries

`SpatialWorld::new` returns the world and its initial `SpatialAllowance`. Insert the world on the client or headless server. The SDK's `SpatialPlugin` replaces the allowance resource in `First`. All fixed steps in that frame share it. A serial system takes `Res<SpatialWorld>`, `Local<SpatialScratch>` and `ResMut<SpatialAllowance>`. Pass these borrows as a `gameplay::SpatialReader` to the movement, mounting, combat and camera examples.

For parallel reads, order batches by stable game ID and queries by simulation order. Preallocate one `world.scratch()` per simultaneous reader. Reserve credit before dispatch, independently of the pool size. For example, two equally weighted batches can share the remaining work as follows.

```rust
let revision = world.pin()?;
let world = &*revision;
let total = frame.remaining();
let first = frame.split(total.div_ceil(2));
let second = frame.split(total / 2);
let unused = AsyncComputeTaskPool::get().scope(|scope| {
    for ((queries, scratch), mut share) in batches.into_iter().zip([first, second]) {
        scope.spawn(async move {
            for q in queries {
                let answer = world.query(q, scratch, &mut share);
                consume(answer);
            }
            share
        });
    }
});
for share in unused {
    assert!(frame.join(share));
}
```

Keep the revision guard through the join. Edits, pose refits, origin shifts and leaf eviction can proceed while the tasks read the captured state. Drop the guard to return its reservation. For voxel casts and routes, `AshfoxRegionalState::pin_voxels()` retains both the resident tables and their exact cell revision. Consume hits before reusing scratch. Only `miss` certifies clear space. A stale or foreign share returns `invalid`, and insufficient work or scratch returns `truncated`.

### Build and load a hollow model

Start with a floor. Fit separate boards around its edges and give the rim
its own thickness. Each box has a textured inner face. Leave the centre
empty all the way to the opening. A solid lid needs a clear pose before
you can lift cargo through it. For example, the standard `spruce_chest`
admits its load in its held `open` state. The latch limits the route near
the hinge, so the loading point sits toward the front.

Save this as `travel_flask.ashfox`. It reuses the standard vessel’s foot,
floor, walls, neck and cargo frame. The body has a 2u × 2u interior,
but only a 1u × 1u load can pass through the neck.

```ashfox
ashfox 1
model travel_flask {
  import "std/model/rig/rigid" as rigid;
  import "std/model/prop/vessel" as vessel;
  import "std/asset/furniture/decor_finishes" as finishes;
  settings { density = 16; forward = north; profile = prop; }
  skeleton = rigid.RigidRoot;
  use flask : vessel.HandledJugBase {
    frame = rigid.RigidRig;
    skin = finishes.HandledJugFinish;
  }
  use shell : vessel.HandledVessel {
    height = 5u; depth = 3u; shoulder = 3u;
    hardware = vessel.GripFinish;
    frame = rigid.RigidRig;
    skin = finishes.HandledJugFinish;
  }
}
```

To try the standard vehicles, export `std/asset/folk/villager` and
`std/asset/furniture/linen_stack` alongside the vehicle. Use the full
space ID in the manifest. Attach each model to the named bone and apply
its local frame every time the pose changes. One authoring unit is 1/16 m.

| Model | Space | Placement |
| --- | --- | --- |
| `freight_cart` | `body/body/tailgate` | Lift `std/asset/prop/cart_tailgate` by 12u and detach it before using the rear opening. |
| `freight_cart` | `body/body/bed` | Slide the 4u × 3u × 4u linen stack from +20u on local Z to the floor centre. Refit the gate after loading. |
| `sailing_boat` | `body/root/well` | Approach from +14u on local Z at 8.5u above the floor, then lower the stack between the ribs. |
| `freight_cart` and `sailing_boat` | `body/body/driver` and `body/root/bow_seat` | Play the villager’s `sit` clip. Move the model root down 8.6165u from the seat frame and approach from +18u on local X. The boat frame already turns the rider toward the bow. |

The seat load describes the supported part of the rider. The villager’s
hips are 11u above its root. With the legs bent 80°, the thighs touch the
front edge of the 4u-deep board when the hips are 2.3835u above it.
Check the projecting feet, head and arms against the moving geometry too.

Use the same bottom-centred placement for stationary containers. To remove
a load, reverse its approach. To operate an installed block, use `applyEdits` in Three.js or
`apply_edits` in Bevy. Write the new state code at the same cell with the
same block ID and facing. A committed state change delivers the directed
edge’s sound and VFX cues once in declaration order. Loading and restoring
apply the held pose silently.

Choose the asset that matches the scene.

| Ready for use | Loadable shell | Separate load |
| --- | --- | --- |
| `linen_basket` | `empty_basket` | `linen_stack` |
| `fruit_bowl` | `empty_bowl` | `fruit` |
| `hammer_tray` | `empty_tray` | `smiths_hammer` |
| `barrel` | `open_barrel` | `linen_stack` |
| `spruce_crate` | `open_crate` | `linen_stack` |

Only the loadable shells expose cargo frames. The ready-made assets include
their contents or lids. The water in `quench_trough`, `washstand` and
`yard_farm.Trough` is a plane with no collision volume. Their cargo frames
remain usable below the waterline.

### Sprite atlas

A game pack with sprites writes one PNG and one JSON file under `sprites/`.
Follow `manifest.json` → `spriteAtlas.image` and `spriteAtlas.manifest` for the
paths and hashes. Each sprite asset has an empty `files` list because the atlas
owns the files. To deliver individual still images, pass `packAtlases: false` to
`compileGamePack`. Clips require the atlas. The build fails if decoded canvases
exceed 2048 × 2048 pixels in total or the padded frames cannot fit one atlas.

The `ashfox-sprite-atlas` document has two tables.

- `sprites` maps frame IDs to spatial data. A still uses its game asset ID and has
  no clip. Other local names are qualified with the asset ID and `#`, for
  example `actor#hold`. Each frame names its owning `sprite` and gives the
  original `width`, `height`, `pivot`, named `sockets` and `hitboxes` of kind
  `hit`, `hurt` or `solid`.
- `clips` maps clip IDs to an owning `sprite`, positive whole `ticksPerSecond`,
  `loop` policy (`once` or `loop`), ordered `frames` and `events`. Each step
  references a `frame` with a positive whole `duration`. Each event has a
  `name` and a whole tick `offset` from zero up to, but excluding, the total
  duration. Ties keep their source order.

All source coordinates measure pixel edges from the top left, right and down
positive. Rectangles `{x,y,w,h}` exclude the far edges. Copy the atlas rectangle
`packed` to `trim` on the original canvas. Equal crops share storage. A blank hold
has neither rectangle and takes time without drawing. A frame with `nineSlice`
keeps the entire canvas and its fixed left, right, top and bottom margins.

Place the pivot at the entity origin. For example, with a pivot at (8, 12) and
16 pixels per unit, a socket at (8, 1) is 0.6875 units above the origin. Trim
never moves the socket. For exact pixels, align **canvas edges** to screen pixels
and use a whole number of screen pixels per source pixel. The SDKs derive UVs
from the packed edges, use nearest sampling without mipmaps and exclude the
two extruded texels around each slot.

In Three.js, call `await runtime.loadSpriteAtlas(signal)` once. Reuse a material
with `map: atlas.texture` and `transparent: true`. Use `atlas.frame(id)` as the mesh
geometry at the pivot. It returns `undefined` for a blank hold. Dispose the
geometries, material and shared texture when finished.

In Bevy with the client feature and `AshfoxAssetsPlugin`, load
`asset_server.load::<SpriteAtlas>("game-assets/manifest.json")`. Keep the
handle while using the atlas. Spawn the `(Sprite, Anchor)` from `atlas.frame(id)`
at the pivot when present. All sprites share one image handle. Use
`sourceToWorld` or `source_to_world` for sockets and box corners.

Models and structures both publish `asset.colliders`. Its `colliders` list holds
physical boxes or convex hulls in local metres, with the same right-handed axes as
the GLB and +Y up. An empty list means no solid, even with a nonzero visual
`aabb`. Apply the named model bone transform or the identity frame `root` of a
structure, then the placement rotation and translation once. A structure has
one metre per block, with X and Z centred on the footprint and Y measured from
the pad. Read entry cells and floor levels from `meta.navigation`.

Use `SpatialBody` for moving instances. Grid cells already provide committed
collision and picks. Registering the same object again produces duplicate contacts.
Rig hit zones are separate from physical solids.

## Build a mixed infected pack

Use `ashfox library std eject asset/folk/infected/drifter` and repeat for `clutcher`, `breacher` and `lurker`. Include the ejected models as entries in the game pack above. Use the file stems as asset IDs. For a smaller pack keep just the bindings you need in each model’s `motions` list. All four use BipedRig with empty hands.

With a Three.js runtime and world, step the following example manually. The host supplies a stable 32-bit seed per spawn. The high three bits after multiplication give shamble, skulk, sprint and crawl weights of 3, 2, 2 and 1. Seeds 2, 4, 3 and 8 pick those four gaits in order. Stagger spawn times within each gait. In a live game let the runtime own the clock and resolve collision inside `consume`. Keep the previous facing until the displacement has been applied.

```js
function gait(seed) {
  const slot = Math.imul(seed, 0x9e3779b1) >>> 29;
  return slot < 3 ? 'shamble' : slot < 5 ? 'skulk' : slot < 7 ? 'sprint_frenzy' : 'crawl';
}

async function spawnInfected(id, seed, x) {
  const actor = await runtime.spawn(id, { world });
  actor.root.position.x = x;
  const active = new Set();
  actor.onCue('*', ({ name, cue }) => {
    if (cue.edge === 'open') active.add(name);
    if (cue.edge === 'close') active.delete(name);
    console.log(seed, name, cue.edge);
  });
  function start(action, base) {
    actor.stop();
    active.clear();
    const opts = { transitionDuration: 0 };
    if (base) actor.play(base, { ...opts, layer: 'base' });
    const moves = ['shamble', 'skulk', 'sprint_frenzy', 'crawl', 'charge', 'pounce', 'knockback'];
    const travel = moves.includes(action)
      ? { mode: 'extract', consume: ({ translation }) => {
          actor.root.position.add(new THREE.Vector3(...translation).applyQuaternion(actor.root.quaternion));
        } }
      : undefined;
    actor.play(action, { ...opts, layer: base ? 'upper' : 'full', travel });
  }
  if (id === 'drifter') start(gait(seed));
  return { actor, start, active };
}

const crowd = await Promise.all([2, 4, 3, 8].map((seed, i) => spawnInfected('drifter', seed, 2 * i)));
const claw = await spawnInfected('clutcher', 11, -2);
claw.start('swipe_right', 'cut_pivot');
const caller = await spawnInfected('breacher', 12, -4);
caller.start('expel');
for (let i = 0; i < 36; i++) {
  for (const { actor } of [...crowd, claw, caller]) actor.update(1 / 30);
}
```

At 30 fps expect one `rake` opening at frame 9, its close at 11 and one `spit` at 15. The host tests contact once per target during an open interval and creates a projectile only on `spit`. Read the table in local frames with exclusive ends. Start full-body clips alone. Queue changes until cue delivery finishes. Wait for completion or an open `recover` window before returning to movement. Forced stops such as stun or collision discard remaining travel and future cues. Clear outstanding contacts on interruption. Play `barricade_hit` only on a confirmed bash. Include the movement sounds from `std/sound` in your workspace for audible steps, swings and cries.

| Model and host input | Expected response | Crowd playback |
| --- | --- | --- |
| Drifter approaching on level ground | Loop `shamble`, `skulk` or `sprint_frenzy` over 45, 32 or 17 frames with two steps per cycle. Switch at a plant. | BAT |
| Drifter entering a low passage | `crawl` travels 0.5 m in 36 frames. `left_support` holds the left hand and right foot for the first half, then `right_support` holds the other diagonal. | BAT on level ground |
| Clutcher in reach | Pair `swipe_right` with `cut_pivot`, `swipe_left` with `return_pivot` or `bite` with `lunge` as above. Check `rake` 9–11, `hook` 8–10 or `snap` 10–14. | Individual pairs |
| Clutcher at a barrier | Play `barricade_bash` over `cleave_plant`. It opens `bash` at 15 and closes at 17. Replay for another swing. | Individual |
| Clutcher taking damage | Play `hit_head`, `hit_arm` or `hit_torso` on upper over `walk` on base. Expect `flinch`. Use `stagger` for a heavy hit. After `knockdown` expect `ground`, then start `getup` in its window and resume after `plant`. | Individual hits. BAT for walk, stagger, knockdown and getup separately |
| Breacher preparing a leap | Hold `pounce_ready` at frame 13 or leave during `abort`. Start `pounce` from the hold. Extract 2 m, check `pounce_hit` 15–19 and land on `ground` at 18. Stopping at 12 gives 1.2 m and no hit. | BAT for the wind-up. Individual leap |
| Breacher rushing or repelled | `charge` requests 1.5 m with `ram` 11–18. On a wall reject travel, stop and start `stagger`. For a shove play `knockback` for 0.75 m backward and expect `ground` at 9. | Individual |
| Breacher at range | `expel` releases once. `scream` opens `alarm` 16–26 for a single area check. | Individual |
| Terminal hit | On clutcher choose `death_front` or `death_back`. On breacher use `death_side` with `ground` at 16. Hold the final pose until removal. | BAT |
| Compact lurker | Use the same rules for `walk`, `skulk`, `sprint_frenzy`, `hit_head` and `death_back`. | BAT except the layered hit |

BAT means a bone animation texture can supply the pose independently. The host still tracks phase, travel and events. Switch to an individual actor for uneven supports, targeting or equipment. Keep the crawl on the supplied proportions. In Bevy, use `spawn_gltf_instance` for fixed-step playback. A full-body action marked `hold_on_last_frame` keeps its final pose until replacement, cancellation or removal. For moving actions, enable `extract_travel` and consume `EntityPose.travel` once per fixed step.

## Runtime budgets and LOD tiers

Exported GLB assets target strict runtime budgets across draw calls, triangles,
file size, and 3-tier LOD (`*_LOD0`, `*_LOD1`, `*_LOD2` with `ashfoxTier`/`ashfoxLod`):

| Asset tier  | Draw calls              | Triangles (LOD0) | GLB size    | LOD1 triangle ratio | LOD2 draw calls |
| ----------- | ----------------------- | ---------------- | ----------- | ------------------- | --------------- |
| `creature`  | `<= 4` (`<= 3` skinned) | `<= 1,500`       | `<= 320 KB` | `<= 55%`            | `1`             |
| `prop`      | `<= 4` (`<= 2` skinned) | `<= 2,000`       | `<= 192 KB` | `<= 65%`            | `1`             |
| `structure` | `<= 18`                 | `<= 55,000`      | `<= 6 MB`   | `<= 25%`            | `1`             |

Every entry also has `id` and `files` with exact byte lengths and SHA-256 hashes.
Sound duration is derived from the authoritative delivered `frames` count at
48,000 Hz. Readers require `round(durationSeconds * sampleRate) == frames`
(positive half-frame ties round up) and expose `frames / sampleRate`, not the
parsed decimal value. For OGG, decoding may add or remove a small encoder-padding
interval, checked by the encoding adapter.

A web game can resolve the file to hand to its own GLB loader as follows:

```js
const manifestUrl = new URL('./game-assets/manifest.json', document.baseURI);
const response = await fetch(manifestUrl);
if (!response.ok) throw new Error(`Asset manifest: HTTP ${response.status}`);
const manifest = await response.json();
if (manifest.format !== 'ashfox-game-assets' || manifest.version !== 1) {
  throw new Error('Unsupported asset manifest');
}
const tideline_heron = manifest.assets.find(asset => asset.id === 'models.tideline_heron');
if (!tideline_heron || tideline_heron.kind !== 'model') throw new Error('Missing tideline_heron model');
const glbUrl = new URL(tideline_heron.model, manifestUrl);
// Match the action by name, then play the GLB animation identified by clipId.
const fishingClipId = tideline_heron.clips.find(action => action.name === 'fish')?.clipId;
```

For a complete loader that displays models, plays animation, shows an item and
plays sound, follow [the web-game example](web-game.md).

## Verification and boundaries

```sh
npx --no-install ashfox build .ashfoxworkspace --json
npx --no-install ashfox check dist/build
```

Use the returned pack directory, or unpack its ZIP into your game’s asset
folder. Read `manifest.json`, resolve IDs, and configure your importer using the
metadata above. Verify the canonical build before copying; keep the selected
bundle fixed for the entire game build. See [automation](automation.md).

The package contains render/audio assets and import metadata. It does not generate
voxel chunk storage, terrain meshing, collision bodies, gameplay definitions,
engine prefabs/scenes, or an engine-specific runtime loader. A receiving engine
still needs its supported GLB/PNG/audio import path. Rendering in a particular
engine has not been certified by the format tests.
