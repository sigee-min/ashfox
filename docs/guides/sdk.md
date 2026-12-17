# Runtime SDKs (`--sdk three|unity|godot`)

Ashfox can emit zero-dependency engine runtime wrappers alongside your compiled build outputs so your game can load models, LODs, `.hooks.json` anchors, physics colliders, additive VFX, gapless looping audio, and animation cues with one import.

## Generate SDK files

Pass `--sdk` to `ashfox build` (comma-separated or repeated):

```sh
npx --no-install ashfox build .ashfoxworkspace --sdk three --json
npx --no-install ashfox build .ashfoxworkspace --sdk three,unity,godot --json
```

Or declare `sdk` in `.ashfoxworkspace` (defaults to `[]`):

```json
{
  "sdk": ["three", "godot"]
}
```

Generated files are written deterministically to `<build.directory>/sdk/`:

| Target  | Emitted files                                                                                                        | Runtime focus                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------- | -------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `three` | `ashfox-three.ts`                                                                                                    | `GLTFLoader` + `MeshoptDecoder`, `ashfoxTier`/`ashfoxLod` -> `THREE.LOD`, `KHR_materials_unlit` & `ashfoxBlendMode` -> one shared straight-alpha blend table (`additive` -> `THREE.AdditiveBlending`, `blend`/`premul` -> `THREE.NormalBlending`), `.hooks.json` anchors & colliders, frame-accurate `ashfoxCues` (`vfx` pooling, pooled WebAudio 3D `PositionalAudio` w/ `loopStartSample`/`loopEndSample` and media-element streaming for `stream` variants, `onCue` world position), per-URL glTF template cache with skeleton-safe clones sharing geometry/materials/textures, `spawnInstanced()` & GPU-BAT `createCrowd()` instanced crowds, outdoor sky/cloud/Rayleigh-Mie/CSM atmosphere + direct-FBO ACES/bloom/vignette post pipeline (`createAshfoxWorldAtmosphere`, `createAshfoxWorldPost`), `getStats()` |
| `unity` | `AshfoxRuntime.cs`, `AshfoxAssetActor.cs`, `AshfoxWorldWater.shader`, `AshfoxWorldSky.shader`, `AshfoxCamera.shader` | `MonoBehaviour` manifest/hooks/VFX loader, `.vfx.json` blend modes applied to VFX prefab materials on `RegisterVfxPrefab` (`_SrcBlend`/`_DstBlend`), `CapsuleCollider`/`BoxCollider` attachment in Unity space (`AshfoxGltfSpace`), spec-timed VFX pool (`RegisterVfxPrefab`, `StopVfx`), `AudioSource` 3D playback, GLB clip-extras cue and loop playback (`RegisterModelGlb`), `CreateCrowd()` (`AshfoxCrowdBatch` RGBAHalf BAT instancing + `CrowdSkinShaderSource`), `ConfigureWorldAtmosphere` / `ConfigureWorldPostVolume` (sky dome, cumulus clouds, CSM, Trilight GI, URP ACES/Bloom/Vignette)                                                                                                                                                                                                                |
| `godot` | `ashfox_runtime.gd`, `ashfox_actor.gd`, `ashfox_world_water.gdshader`, `ashfox_world_sky.gdshader`                   | Godot 4 `Node3D` wrapper with `AnimationPlayer` driven by GLB clip extras (`register_model_glb`), `.vfx.json` blend modes applied to pooled VFX materials (`BLEND_MODE_ADD`/`MIX`, unshaded), GLB `anchor_` nodes, bone-following hitzone `Area3D`s, `CollisionShape3D`, spec-timed VFX pool (`register_vfx_scene`, `stop_vfx`), `AudioStreamPlayer3D` (`LOOPSTART`/`LOOPLENGTH`), `cue_triggered` signal, `create_crowd()` (`MultiMeshInstance3D` + RGBA16F BAT shader), and `configure_world_atmosphere` (sky/cumulus clouds, tiered CSM, height fog, SSAO/SSIL, glow, ACES `WorldEnvironment`)                                                                                                                                                                                                                     |

## Three.js quickstart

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
- `actor.colliders` exposes the fitted `capsule` or `box` collider set from `.hooks.json` or `manifest.json`.
- `actor.getHitZone(collider)` resolves the matching `hitzone` metadata (`id`, `bone`, `multiplier`, `tag`) for bone-bound critical/headshot hit detection.
- `actor.setDamageState(state)` (`"intact" | "damaged" | "destroyed"`) swaps damage-state nodes/variants and emits the `"damage_state"` event cue. If the requested variant is the original model, the actor mounts it again.
- `runtime.update(dt, cameraOrPos?)` advances actor animation mixers with distance-based LOD throttling (LOD0 every frame, LOD1 every 2nd frame, LOD2 every 4th frame, culled skips skinning) while always advancing cue timers on true `dt`.
- `actor.equip(socket, assetId)` (`null` to unequip) attaches or replaces gear on a declared model socket anchor across Three.js, Unity (`Equip`), and Godot (`equip`).
- `actor.lod` exposes the `THREE.LOD` group when canonical `ashfoxTier` tiers (`0`, `1`, `2`) are present.
- Rebuild crowd assets and SDKs together. BAT schema version 2 stores panel switches in a base-256 directory. Version 1 assets must be re-exported before loading.
- `runtime.createCrowd(id, maxCount, { world })` (Three.js), `runtime.CreateCrowd(...)` (Unity), and `runtime.create_crowd(...)` (Godot) render animated crowds in a single GPU-instanced batch per mesh using baked `<name>.bat.bin` + `<name>.bat.json` Bone Animation Textures (`settings { crowd = true; }`) with per-instance clip, phase, loop, and speed (`play(index, clip, ...)`). In Three.js the instanced meshes cast BAT-animated shadows (skinned `customDepthMaterial`/`customDistanceMaterial`), keep any authored `onBeforeCompile` hook and world aerial haze chained under a distinct program cache key, accept a subtle per-instance tint with `setInstanceColor(index, r, g, b)` (each channel clamped to `0.72..1`; cut-out face decals stay untinted per material group, and a multi-material mesh splits into one instanced mesh per distinct cut-out input so each keeps its own shadow alpha and tint), and release every GPU resource on `dispose()`.
- `runtime.spawnVfx(id, anchor)` (Three.js) resolves a game-pack `kind: "vfx"` entry (`id` or `vfx.<id>`), returns a handle with `stop()`, retires `once` effects at their `durationSeconds` and keeps `loop` effects alive until stopped or their owning actor is disposed. Motion `vfx` cues and damage-state `breakVfx` use the same path. An id with no `kind: "vfx"` entry is reported through `onDiagnostic` (an uncaught error when no handler is set) and draws nothing.
- `runtime.loadWorld(idOrUrl)` (Three.js), `runtime.LoadWorldFromJson(...)` / `LoadWorldFromStreamingAssets(...)` (Unity), and `runtime.load_world(...)` (Godot) mount compiled `world_horizon.glb` + optional `world_canopy.glb`, stream `chunks/c_x_z.glb` + `.nav.bin` / `.height.bin` around cameras via `streamAround` / `ChunksInRadius` / `chunks_in_radius`, drive time-of-day/weather state (`setTimeStage`, `setWeather`, `getActiveNightLights`), query `findPath` / `isWalkableAt` navigation and `zonesAt` / `rollEncounter`, and dispose chunks cleanly on `dispose()`.

- Rain wetness belongs to the world that owns the actor or equipment. Native glTF PBR material variants retain authored textures, emission, alpha cutoff and culling; a Godot custom actor shader must expose material uniform `uAshfoxSurfaceWetness` and either a material or instance uniform `entity_sky_exposure` to participate. Unsupported custom shaders are left untouched and diagnosed.
- Static scatter samples its exported instance origin plus 0.5 m in world-local Y using the same collider/subterranean roof query as dynamic entities. It adds no per-instance GLB data; the adapters rebuild the exposure buffer when a chunk streams in. Unity submits the owning world's wetness and the appropriate scatter LOD separately for every rendering camera, including cameras without the MainCamera tag.

## Engine contract

All three SDKs follow the same rules, so one asset behaves the same in every engine:

- **Anchors and hitzones**: the exported GLB nodes are the only placement authority. The exporter writes `anchor_<id>` and `hitzone_<id>` under their bone with the bone-local pose `inverse(boneWorld) * modelSpacePose`; a hitzone node keeps model axes at rest, so `size` is in model axes. The `.hooks.json` `position`, `center` and `localCenter` values are model-space metadata, never a placement fallback. An anchor or hitzone declared in `.hooks.json` without its GLB node is reported as an error (`has no GLB node`) and is not synthesized.
- **Animation cues and loop mode**: each clip's glTF `extras` (`ashfoxLoop`, `ashfoxDurationSeconds`, `ashfoxCues`) is the only authority. Three.js reads it through `GLTFLoader`; glTF importers in Unity and Godot drop extras, so register the same `.glb` bytes with `RegisterModelGlb(assetId, bytes)` (Unity, for example a `TextAsset` `.bytes` copy or `StreamingAssets`) or `register_model_glb(asset_id, path)` (Godot; keep the `.glb` in the export's non-resource files). The actor's playhead then fires `vfx`, `sound` and `event` cues, loops `loop` clips and poses the animation. `Play` without registered metadata logs an error.
- **VFX lifetime**: register each VFX with its `.vfx.json` spec (`RegisterVfxPrefab(id, prefab, spec)` / `register_vfx_scene(id, scene, spec)`). Spawned instances restart their clip, `once` instances return to the pool after `durationSeconds`, and `loop` instances live until `StopVfx` / `stop_vfx`.
- **Unity coordinates**: glTFast and UnityGLTF import glTF by negating X. `AshfoxGltfSpace` applies the same rule to every position read from `manifest.json`, `.hooks.json` and `.world.json`: world queries take and return Unity-space positions, while raw manifest arrays such as night-light `position` stay in glTF space.

**Three.js and Godot world point shadows** the quality tier limits dirty cube-face renders per frame (mobile
0, balanced 2, high 3, ultra 6). Static faces are reused; moving or streamed/LOD-changed casters
invalidate only the faces their old or new bounds intersect within the light radius. Newly
activated cubes are prioritized and their shadows fade in once all six faces have rendered. Call the world update once
per frame before rendering. Unity adoption remains staged.

### Trees and foliage

Use v1 `limb` with `mid` and `end_radius` for a bent, tapering trunk. Start each fork
on a parent limb. Logs follow the local growth direction unless you specify an
axis. The `std/structure/tree/anatomy` module provides root flares and fork prefabs.
For other palettes use the same limb operations with your own bark and leaf blocks.
Overlap several offset `canopy` layers and vary `density` and `hollow` for gaps.
Use the seeded `bark` texture layer for grooves and branch scars.
Keep an unobstructed stem above grade when placing a tree near a path.

Import world foliage PNGs as uncompressed sRGB with straight alpha, linear alpha
coverage and box-filtered mipmaps. Preserve RGB under zero alpha. Disable importer
edge dilation, premultiplication and automatic atlas repacking. The compiler fills
each transparent texel from its nearest covered neighbour within the same slot.
The SDK blends coverage between levels 0–4 at texel centres. Coarser footprints
would cross slot boundaries. Ground cards collapse from 95 to 130 metres.
Both cards and leaf shells use a 0.5 cutoff and receive shadows without casting
them. Use the native blade and petal shading without an outline for clean edges.

## Unity C# integration

Add the generated `AshfoxVolumeFeature` to the Unity 6 URP renderer and include `AshfoxSsr.shader` in the build. Enable camera depth and opaque textures. The SDK binds each GLB water surface to its manifest record. Use `SetQuality` to select reflection quality. Mobile disables screen-space reflections.

```csharp
using Ashfox.Runtime;
using UnityEngine;

public class EncounterSpawner : MonoBehaviour
{
    public AshfoxRuntime runtime;
    public GameObject heronPrefab;
    public TextAsset heronGlb; // heron.glb copied as heron.bytes

    void Start()
    {
        runtime.LoadManifestFromStreamingAssets("manifest.json");
        runtime.RegisterModelGlb("models.tideline_heron", heronGlb.bytes);
        var world = runtime.LoadWorldFromStreamingAssets("world/valley.world.json");
        var actor = runtime.Spawn("models.tideline_heron", heronPrefab, world, new Vector3(4, 0, -2), Quaternion.identity);
        actor.OnCue += cue => Debug.Log($"Cue {cue.name} at {cue.worldPosition}");
        actor.Play("fish");
    }
}
```

## Godot 4 GDScript integration

Pass the tier to `runtime.load_world(path, "high")` before registering geometry.
The default is `balanced`. Call `world.configure_world_atmosphere(sun, environment, sky_shader)`
with the generated sky shader and a Forward+ viewport. The world supplies `atmosphere`.
For a GLB preview, call `world.apply_glb_look(bytes)` first to select `extras.ashfox.look`.
Invalid records leave the active look unchanged. Call `runtime.update(delta, camera)` once per frame.

Forward+ uses the selected tier for screen-space reflections before glow and grading.
Mobile skips this pass. Leave Environment SSR disabled. Remove calls to
`configure_planar_reflection` and `update_planar_reflection` and omit `reflectionTier` from
wetness updates. Advance animation with `world.update_water(delta)` and call
`world.update_underwater_optics(camera)` for waterline transitions.
The runtime binds one material per resolved `water[]` body, including streamed cascades.
Use `set_water_material` with a ShaderMaterial to supply a template for those bindings.

Pass original GLB bytes to `register_chunk` or `register_structure`. The importer preserves
`_SKY_EDGE.y` exposure in CUSTOM0, reserves CUSTOM1/2 for water, and stores water impact and sky access in CUSTOM3.xy. Lit solid surfaces copy raw `_LIGHT_ST`
to CUSTOM3. The vertex shader unpacks bounce tint from x before interpolation. The y component
drives block light, including interior lamps. Supply the terrain material's `ashfoxTerrainArray`
and base, ORMH and normal textures to `world.bind_terrain_atlases`. The runtime binds layer depths
and tier step counts to current and newly streamed terrain. Mobile disables relief and SSAO/SSIL.

```gdscript
extends Node3D

@onready var runtime := AshfoxRuntime.new()

func _ready() -> void:
	add_child(runtime)
	runtime.load_manifest("res://game-assets/manifest.json")
	runtime.register_model_glb("models.tideline_heron", "res://heron.glb")
	var world := runtime.load_world("res://game-assets/world/valley.world.json")
	var heron := runtime.spawn("models.tideline_heron", preload("res://heron.tscn"), world, Vector3(4, 0, -2))
	heron.cue_triggered.connect(func(cue_name, world_pos, payload): print(cue_name, world_pos, payload))
	heron.play("fish")
```
