# `ashfox-bevy`

Unified Bevy `=0.20.1` workspace composing the independent Ashfox SDK crates into one locked
dependency graph with a renderer-free server profile and an optional native client.

## Plugin Group & Profiles

`AshfoxPlugins` registers each domain exactly once (no empty plugins):

1. `AshfoxAssetsPlugin` — async `AssetLoader`s for `manifest.json`, `.world.json`, `.meta.json`
2. `AshfoxOriginPlugin` — `GridCell` + `f64` `CellLocalOffset` floating-origin rebasing
3. `AshfoxStreamingPlugin` — tiered `Horizon -> Coarse -> Full` chunk streaming with hysteresis
4. `AshfoxCollisionPlugin` — neutral cell-local height/nav/sub and box-collider queries
5. `AshfoxLookPlugin::new()` — validated diurnal look plans (`render` feature binds native Bevy lighting/materials)
6. `AshfoxAnimationPlugin` — shared `AnimationGraph` cache, masked layers, deterministic cues, and socket sync
7. `AshfoxRuntimePlugin` — `PostUpdate` pose/transform ordering, `AshfoxInstanceMap`, deduplicated `AshfoxChangeQueue`, and state-exit cleanup

| Profile | Features | Includes `bevy_render`/`bevy_pbr`/`meshopt-pure`? |
| --- | --- | --- |
| Server (`MinimalPlugins` + `AssetPlugin`) | default / `--no-default-features` | No |
| Native Client | `--features client` | Yes (`ashfox-bevy-foundation/client`, `ashfox-bevy-look/render`, glTF, PBR, Atmosphere, Metal/wgpu) |

> **Client plugin ordering note:** call `register_ashfox_glb_source` before adding `AssetPlugin`
> so original Ashfox CLI GLBs (`EXT_meshopt_compression`, `KHR_mesh_quantization`,
> `KHR_texture_transform`) normalize asynchronously ahead of `bevy_gltf`, and add `AshfoxPlugins`
> after `AssetPlugin` and before `CorePipelinePlugin` / `PbrPlugin` so `ashfox-bevy-look`'s
> `init_asset::<Image>()` does not reset `TonemappingLuts` placeholders created by
> `CorePipelinePlugin`.

## Schedule Order

In `Update`, explicit `ApplyDeferred` barriers separate every stage so deferred spawns commit
before downstream systems run:

`AssetSync -> OriginShift -> StreamDiff -> SpawnBudget -> LookBind -> AnimationSync -> SocketSync`

In `PostUpdate`, `AshfoxRuntimePlugin` chains:

`AnimationSystems -> TransformSystems::Propagate -> AshfoxPostSet::SocketConsumers`

Consumers reading posed bone `GlobalTransform`s or socket attachments should schedule in
`AshfoxPostSet::SocketConsumers`.

## Host Lifecycle & GLB Instantiation

- Enter `AshfoxWorldPhase::Active` before spawning world instances or streaming chunks.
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

## Budgets & Supported Channels

- **Streaming (`AshfoxStreamingConfig`)**: `max_in_flight_jobs` (4), `max_in_flight_bytes` (32 MiB),
  `max_cached_handles` (64), `max_spawns_per_frame` (2), `max_despawns_per_frame` (4),
  `max_child_ops_per_frame` (8), `frame_cpu_budget_us` (2500 us), `max_starvation_frames` (16).
- **Look channels**: directional sun/moon (`DirectionalLight`), planetary atmosphere
  (`Atmosphere` / `ScatteringMedium`), exponential fog (`DistanceFog`), camera exposure
  (`Exposure`), `Tonemapping::AcesFitted`, emissive scaling on owned `StandardMaterial`s, and
  exclusive camera IBL (`AtmosphereIbl` or caller-owned `EnvironmentMap`).
- **Diagnostics**: `AshfoxAssetTracker` reports structured `Pending/Ready/Failed/Cancelled`
  transitions; `AshfoxLookPlan::diagnostics` and `AshfoxLookDiagnostics` report missing atmosphere,
  stage fallbacks, missing environment maps, and unsupported fields: without `render`, `clouds`,
  `valleyMist`, `alpenglow`, and `mieHalo` (with `render`, `aerial_agx.wgsl` draws all four;
  `mieHalo` also reddens the low-sun plan); in all profiles, `weather` (manifest
  `wetness`/`puddleLevel`/`rippleRate` are not copied into `AshfoxLookPlan`; with `render` enabled,
  set `AshfoxWetnessState` directly). `grade` (`saturation`, `shadowFade`, `highlightFade`,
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
ASHFOX_REAL_EXPORT_DIR=/path/to/pack cargo test -p ashfox-bevy-foundation --features client --test glb real_cli_export_glb --locked -- --ignored --nocapture
ASHFOX_REAL_EXPORT_DIR=/path/to/pack cargo test --features client --test conformance client_gltf_label_helper_and_exit_cleanup --locked -- --nocapture
ASHFOX_REAL_EXPORT_DIR=/path/to/pack ASHFOX_CAPTURE_DIR=/tmp/ashfox-std-3444 \
  cargo run --features client --example world
```
