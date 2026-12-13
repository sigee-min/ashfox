# Godot 4 ambient acceptance

Use the generated SDK and compiled showcase bundles on the reference device
with Forward+, VSync disabled, no frame limiter, and the same viewport, camera,
stage, weather and streamed chunks as each Three.js reference. Record the
Godot build, GPU driver, resolution and world bundle revision with the results.

Load each world with `runtime.load_world(path, tier)`, register its chunks
including height and GLB bytes, then call
`world.configure_world_atmosphere(sun, environment, sky_shader)`.
Apply the reference stage and weather via `set_time_stage` and `set_weather`.
Call `world.update_atmosphere(delta)` once per frame to advance the wetness
controller, then `runtime.update(delta, camera)` for the light pool and effects.
Use `world.ambient_stats()` for submitted particle counts and bucket draws.
A volume dispatch records a submitted integration and composite pair.

Copy the adjacent `ambient.gd` to the test project as `res://ambient.gd`.
From the loaded scene, run this for each settled view with an existing writable
output directory, keeping the update loop running throughout.

```gdscript
var probe = preload("res://ambient.gd")
if not await probe.capture(world, camera, tier, view, directory):
    push_error("Ambient acceptance failed for " + view)
    get_tree().quit(1)
```

- Run B2 (ambient emitter mix), B3 (depth intersections and moving lights),
  B4 (fog shafts and halos), and B5 (precipitation across a roof boundary).
  Run rain and snow into separate directories. Use a fresh load per capture.
- Repeat the densest view on ultra, high, balanced and mobile. Check the JSON
  peak counts against the emitted tier table. Verify no mobile volume dispatch
  and no mobile splashes. Dispose each world between runs.
- Require at least 60 FPS on high in each of the four reference showcase
  worlds after 120 warmup frames over 600 measured frames. Keep each PNG and
  JSON alongside the matching Three.js capture and list visual differences,
  especially shafts near screen edges where visibility uses resolved depth.
  Missing frames, shader errors, skipped runs and missing pairs leave acceptance
  unverified under [#1169](https://github.com/sigee-min/ashfox/issues/1169).
