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

| Target | Emitted files | Runtime focus |
| --- | --- | --- |
| `three` | `ashfox-three.ts` | `GLTFLoader` + `MeshoptDecoder`, `MSFT_lod` -> `THREE.LOD`, `KHR_materials_unlit` & `ashfoxBlendMode` -> one shared straight-alpha blend table (`additive` -> `THREE.AdditiveBlending`, `blend`/`premul` -> `THREE.NormalBlending`), `.hooks.json` anchors & colliders, frame-accurate `ashfoxCues` (`vfx` pooling, pooled WebAudio 3D `PositionalAudio` w/ `loopStartSample`/`loopEndSample` and media-element streaming for `stream` variants, `onCue` world position), per-URL glTF template cache with skeleton-safe clones sharing geometry/materials/textures, `spawnInstanced()` & GPU-BAT `createCrowd()` instanced crowds, `getStats()` |
| `unity` | `AshfoxRuntime.cs`, `AshfoxAssetActor.cs` | `MonoBehaviour` manifest/hooks/VFX loader, `.vfx.json` blend modes applied to VFX prefab materials on `RegisterVfxPrefab` (`_SrcBlend`/`_DstBlend`), `CapsuleCollider`/`BoxCollider` attachment, VFX object pool, `AudioSource` 3D playback, `AnimationEvent` cue bridge, `CreateCrowd()` (`AshfoxCrowdBatch` RGBAHalf BAT instancing + `CrowdSkinShaderSource`) |
| `godot` | `ashfox_runtime.gd`, `ashfox_actor.gd` | Godot 4 `Node3D` wrapper with `AnimationPlayer`, `.vfx.json` blend modes applied to pooled VFX materials (`BLEND_MODE_ADD`/`MIX`, unshaded), `Marker3D` anchors, `CollisionShape3D`, `AudioStreamPlayer3D` (`LOOPSTART`/`LOOPLENGTH`), `cue_triggered` signal, and `create_crowd()` (`MultiMeshInstance3D` + RGBA16F BAT shader) |

## Three.js quickstart

```ts
import * as THREE from 'three';
import { createAshfoxRuntime } from './dist/build/sdk/ashfox-three';

const runtime = createAshfoxRuntime({
  scene,
  audioListener,
  manifestUrl: './dist/game/game-assets/assets.json',
});

const goblin = await runtime.spawn('creature.goblin_raider', { position: [4, 0, -2] });
goblin.onCue('melee_hitbox', (cue) => {
  applyDamageCone(cue.worldPosition, cue.data);
});
goblin.play('flame_cleave');

// Inside your frame loop:
runtime.update(dt);
```

- `actor.anchors` and `actor.getAnchor(id)` resolve `anchor_<id>` scene nodes or `.hooks.json` anchors.
- `actor.colliders` exposes the fitted `capsule` or `box` collider set from `.hooks.json` or `assets.json`.
- `actor.getHitZone(collider)` resolves the matching `hitzone` metadata (`id`, `bone`, `multiplier`, `tag`) for bone-bound critical/headshot hit detection.
- `actor.setDamageState(state)` (`"intact" | "damaged" | "destroyed"`) swaps damage-state nodes/variants and emits the `"damage_state"` event cue.
- `runtime.update(dt, cameraOrPos?)` advances actor animation mixers with distance-based LOD throttling (LOD0 every frame, LOD1 every 2nd frame, LOD2 every 4th frame, culled skips skinning) while always advancing cue timers on true `dt`.
- `actor.equip(socket, assetId)` (`null` to unequip) attaches or replaces gear on a declared model socket anchor across Three.js, Unity (`Equip`), and Godot (`equip`).
- `actor.lod` exposes the `THREE.LOD` group when `MSFT_lod` tiers (`*_LOD0`, `*_LOD1`, `*_LOD2`) are present.
- `runtime.createCrowd(id, maxCount)` (Three.js), `runtime.CreateCrowd(...)` (Unity), and `runtime.create_crowd(...)` (Godot) render animated crowds in a single GPU-instanced batch per mesh using baked `<name>.bat.bin` + `<name>.bat.json` Bone Animation Textures (`settings { crowd = true; }`) with per-instance clip, phase, loop, and speed (`play(index, clip, ...)`).
- `runtime.spawnVfx(id, anchor)` (Three.js) resolves a game-pack `kind: "vfx"` entry (`id` or `vfx.<id>`), returns a handle with `stop()`, retires `once` effects at their `durationSeconds` and keeps `loop` effects alive until stopped or their owning actor is disposed. Motion `vfx` cues and damage-state `breakVfx` use the same path. An id with no `kind: "vfx"` entry is reported through `onDiagnostic` (an uncaught error when no handler is set) and draws nothing.
- `runtime.loadWorld(idOrUrl)` (Three.js), `runtime.LoadWorldFromJson(...)` / `LoadWorldFromStreamingAssets(...)` (Unity), and `runtime.load_world(...)` (Godot) mount compiled `world_horizon.glb` + optional `world_canopy.glb`, stream `chunks/c_x_z.glb` + `.nav.bin` / `.height.bin` around cameras via `streamAround` / `ChunksInRadius` / `chunks_in_radius`, drive time-of-day/weather state (`setTimeStage`, `setWeather`, `getActiveNightLights`), query `findPath` / `isWalkableAt` navigation and `zonesAt` / `rollEncounter`, and dispose chunks cleanly on `dispose()`.

## Unity C# integration

```csharp
using Ashfox.Runtime;
using UnityEngine;

public class EncounterSpawner : MonoBehaviour
{
    public AshfoxRuntime runtime;
    public GameObject goblinPrefab;

    void Start()
    {
        runtime.LoadManifestFromStreamingAssets("assets.json");
        var actor = runtime.Spawn("creature.goblin_raider", goblinPrefab, new Vector3(4, 0, -2), Quaternion.identity);
        actor.OnCue += cue => Debug.Log($"Cue {cue.name} at {cue.worldPosition}");
        actor.Play("flame_cleave");
    }
}
```

## Godot 4 GDScript integration

```gdscript
extends Node3D

@onready var runtime := AshfoxRuntime.new()

func _ready() -> void:
	add_child(runtime)
	runtime.load_manifest("res://game-assets/assets.json")
	var goblin := runtime.spawn("creature.goblin_raider", preload("res://goblin.tscn"), Vector3(4, 0, -2))
	goblin.cue_triggered.connect(func(cue_name, world_pos, payload): print(cue_name, world_pos, payload))
	goblin.play("flame_cleave")
```
