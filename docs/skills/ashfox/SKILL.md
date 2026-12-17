---
name: ashfox
description: Create, refine, animate, and review voxel game assets as native .ashfox source with the Ashfox CLI. Use for model, texture, sound and game delivery work, not for changes to the Ashfox implementation.
---

# Ashfox

Start each UTF-8 `.ashfox` file with `ashfox 1` and one outer unit. Removed spellings are errors. Keep sources under `assets/{models,sprites,vfx,sounds,structures,worlds,module}/` (outputs in `build/`). The installed CLI is the single offline authority—do not guess syntax or copy boilerplate; query `ashfox docs` and `ashfox library`.

## CLI Router

```sh
npx --no-install ashfox doctor --json                        # Check runtime, Chrome, OGG, and capabilities
npx --no-install ashfox docs                                  # List canonical topics
npx --no-install ashfox docs <topic>                          # agent|grammar|model|rig|surface|animation|vfx|sprite|sound|structure|world|hooks|sdk
npx --no-install ashfox library std search <query> [--domain <d>] [--kind <k>] [--limit <n>] # Search std/* modules by keyword/export/kind
npx --no-install ashfox library std list [prefix]             # Browse built-in "std/*" modules (core|model|sprite|vfx|sound|structure)
npx --no-install ashfox library std show <module>             # Inspect module exports & params; import via `import "std/..." as alias;`
npx --no-install ashfox library std eject <module> [--to dir] # Copy std module into assets/module/ to customize
npx --no-install ashfox check <input>                         # Validate, inspect IDs, and audit (0 Hard Gate failures, score >= 75, target >= 85)
npx --no-install ashfox render <source> --view <name> --output <file> # Render declared preview sheet/still/GIF
npx --no-install ashfox dev <input>                           # Live watch server + Three.js viewer + click-to-inspect
npx --no-install ashfox build <input> [--json] [--sdk three|unity|godot]  # Build GLB/PNG/WAV/OGG/NBT/hooks/packs/SDK
```

## Rules

1. Run `ashfox doctor` first; if missing, follow `https://ashfox.io/docs/guides/install/`.
2. For grammar, run `ashfox docs schema --card <kind>` and pair it with one complete example of that kind. List declarations with `ashfox docs schema --json` and read fields and a compiling example with `ashfox docs schema <name> --json`. Follow with `ashfox docs grammar` and `ashfox docs <topic>`.
3. Prefer `import "std/..."` over duplicating rigs, palettes, materials, VFX, sounds, interiors, or hook schemas.
4. Run `ashfox check <input> --json`. Apply each file’s non-overlapping `fix.replacement` edits in descending `fix.span` order. Use `expected` for field names, choices and units. Recheck after each round and consult the declaration if errors remain after two rounds. Inspect `ashfox render` views (or `ashfox dev`) and built audio, and verify `ashfox build` outputs before reporting completion.
5. Follow right-handed rotations (`forward = north (-Z)`): `+X` pitches `-Z` parts up, hanging `-Y` limbs forward, and `+Y` torso/neck back; `-X` pitches `+Y` torso/neck forward (hunch/lunge). For Z roll on `-Y` hanging limbs/struts, `+Z` swings toward `+X` (tilts `-X`/left-side struts inward) and `-Z` swings toward `-X` (tilts `-X`/left-side struts outward; `mirror_x` flips the sign on `+X`). Seat angled struts inside both endpoints (`>= 0.25u` overlap) to counter cosine foreshortening (`L * (1 - cos θ)`). Set `mirror = antiphase;` or `mirror = sync;` explicitly on symmetric `layer`s—omitting it keeps single-limb tracks independent.
6. Design SFX across 4 balanced bands: Sub/Body (`35–250 Hz` foundation via `material`, `brown` noise, or `eq { low = ...; }`), Mid Character (`250 Hz–2.5 kHz` tonal/formant body without `1–3 kHz` honk), Controlled Transient (`2.5–6 kHz` crisp attack with `lowpass` / `eq { mid = ...; }` preventing narrowband screech), and Air (`6–12 kHz` natural sheen keeping `>12 kHz` ultrasonic energy low). Use `filter : lowpass` or `eq` before heavy `drive`/`fm`/`granular` spark voices, and keep `whoosh` `thickness >= 0.12` (or pair with a body voice) so `spectral_cleanliness` passes cleanly.
7. Openable/lidded containers MUST build their interior cavity from a recessed floor + 4 walls (never a single solid `cube hull` that blocks or clips the open interior).
8. `expression_slot` coordinates on socketed heads MUST account for `bone_world_origin + head_component_skull_origin` (and `u_axis` / `lateral_pair` span) so all 4 corners project cleanly onto the skull (`<= 0.5u` margin, zero overhang), matching any skull pitch/rotation. Author cutout face charts (`material = cutout;`) with a `coverage = binary` contract and `mask { … }` shapes covering only opaque eye/brow/mouth pixels (no rectangular background patch). Keep the iris fixed across intermediate charts and use `at 1s..1.04s = shut via (lowered, half, slit) close 0.084s reopen 0.156s stagger 0.009s;` in the slot timeline. Vary rest intervals and use zero stagger for a single panel.
9. Follow the **Canonical Hand-Grip Contract** for handheld weapons/tools/staves: origin `(0u, 0u, 0u)` = palm grip center intersecting the handle/grip solid geometry, `-Z` = aim/barrel/blade/staff-head forward, `+Y` = dorsal up (sight, bow top limb, guard top), `+X` = right. Align `BipedRig` character hand sockets (`main_hand` at palm center under `right_hand` / `weapon` child bone, `off_hand` under `left_hand`) and author weapon-aware rest/motion arm & `weapon` joint poses (`rest_relative = true`) so weapons/staves point forward (`dir.z <= +0.20`) and clear of torso, head, pauldrons, and legs across all keyframes (`handheld_grip_alignment` hard gate).
10. Follow the **Hollow Vehicle Cabin & A-Pillar Door Hinge Contract** for vehicles declaring `seat_*` anchors, `SeatMount` sockets, or `role = door` joints: build cabins as hollow structural shells (floor pan, firewall, A/B pillars, rear bulkhead, roof) with open head/chest clearance above every seat (`seat_cavity_clearance` hard gate), and place `door_l`/`door_r` `parent_origin` hinges at the exact front A-pillar outer corner (`x = ±cab_half_width`, `y = door_bottom`, `z = door_front_edge`) so flush doors touch their hinge pivot and swing outward without clipping cab walls or fenders (`door_hinge_flush` hard gate).
11. Set `crowd = true;` (and optional `crowd_fps = 30;` in `1..120`) inside a rigged model's `settings { ... }` when building hordes/crowds: Ashfox bakes a deterministic RGBA16F 3x4 affine Bone Animation Texture (`<name>.bat.bin` + `<name>.bat.json`) wired into `manifest.json` and 3-engine `createCrowd()` SDKs with zero byte overhead on models omitting it.
12. Author worlds under `assets/worlds/*.ashfox` (with `terrain { edge = landlocked | ocean; }`, explicit `clouds`, `valley_mist`, `bridge`, `cave`, `poi`, `landmark`, `zone` encounters, optional `region` shaping knobs `coastal_plain`/`coast_warp`/`ruggedness` in `[0, 1]`; worlds `import` only the relative structure sources their settlement `buildings { ... }` blocks instantiate, whose declared `size` is the footprint) to emit per-block pure-voxel `ℤ³` terrain chunks, `world_horizon.glb`, optional `world_canopy.glb`, `.nav.bin` walkability, and `loadWorld()` SDK handles across Three.js, Unity, and Godot.
13. Run `scripts/sync.py` without `--install` to check skill updates; pass `--install` only when the user asks.
