---
name: ashfox
description: Create, refine, animate, and review voxel game assets as native .ashfox source with the Ashfox CLI. Use for model, texture, sound and game delivery work, not for changes to the Ashfox implementation.
---

# Ashfox

Author game assets as native `ashfox 1` `.ashfox` files under `assets/{models,sprites,vfx,sounds,structures,worlds,module}/` (outputs in `build/`). The installed CLI is the single offline authority—do not guess syntax or copy boilerplate; query `ashfox docs` and `ashfox library`.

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
npx --no-install ashfox build <input> [--json] [--bindings ts|cs|gd]  # Build GLB/PNG/WAV/OGG/NBT/hooks/packs
```

## Rules

1. Run `ashfox doctor` first; if missing, follow `https://ashfox.io/docs/guides/install/`.
2. Before writing unfamiliar syntax, run `ashfox docs grammar` and `ashfox docs <topic>`.
3. Prefer `import "std/..."` over duplicating rigs, palettes, materials, VFX, sounds, interiors, or hook schemas.
4. Always run `ashfox check`, inspect `ashfox render` views (or `ashfox dev`) and built audio, and verify `ashfox build` outputs before reporting completion.
5. Follow right-handed rotations (`forward = north (-Z)`): `+X` pitches `-Z` parts up, hanging `-Y` limbs forward, and `+Y` torso/neck back; `-X` pitches `+Y` torso/neck forward (hunch/lunge). For Z roll on `-Y` hanging limbs/struts, `+Z` swings toward `+X` (tilts `-X`/left-side struts inward) and `-Z` swings toward `-X` (tilts `-X`/left-side struts outward; `mirror_x` flips the sign on `+X`). Seat angled struts inside both endpoints (`>= 0.25u` overlap) to counter cosine foreshortening (`L * (1 - cos θ)`). Set `mirror = antiphase;` or `mirror = sync;` (`mirrorMode`) explicitly on symmetric `layer`s—omitting it keeps single-limb tracks independent.
6. Design SFX across 4 balanced bands: Sub/Body (`35–250 Hz` foundation via `modal_plate`, `brown` noise, or `eq { low = ...; }`), Mid Character (`250 Hz–2.5 kHz` tonal/formant body without `1–3 kHz` honk), Controlled Transient (`2.5–6 kHz` crisp attack with `lowpass` / `eq { mid = ...; }` preventing narrowband screech), and Air (`6–12 kHz` natural sheen keeping `>12 kHz` ultrasonic energy low). Use `filter : lowpass` or `eq` before heavy `drive`/`fm`/`granular` spark voices, and keep `aero_whoosh` `thickness >= 0.12` (or pair with a body voice) so `spectral_cleanliness` passes cleanly.
7. Openable/lidded containers MUST build their interior cavity from a recessed floor + 4 walls (never a single solid `cube hull` that blocks or clips the open interior).
8. `expression_slot` coordinates on socketed heads MUST account for `bone_world_origin + head_component_skull_origin` (and `u_axis` / `lateral_pair` span) so all 4 corners project cleanly onto the skull (`<= 0.5u` margin, zero overhang), matching any skull pitch/rotation. Author cutout face charts (`material = cutout;`) with explicit `coverage = binary` bitmasks covering only opaque eye/brow/mouth pixels (no rectangular background patch), align `blink` stamps as `1px` dark lower-lid rows in the exact `neutral` eye X-columns, and keep idle loops to a brief `0.12s` `neutral` -> `blink` -> `neutral` (reserving `alert`/`fierce`/`snarl`/`happy` for combat/action clips).
9. Follow the **Canonical Hand-Grip Contract** for handheld weapons/tools: origin `(0u, 0u, 0u)` = palm grip center intersecting the handle/grip solid geometry, `-Z` = aim/barrel/blade forward, `+Y` = dorsal up (sight, bow top limb, guard top), `+X` = right. Align character hand sockets (`grip`/`mount`) to the palm center and author weapon-aware rest/motion arm & `weapon` joint poses so weapons point clear of torso, head, pauldrons, and legs across all keyframes (`handheld_grip_alignment` hard gate).
10. Follow the **Hollow Vehicle Cabin & A-Pillar Door Hinge Contract** for vehicles declaring `seat_*` anchors, `SeatMount` sockets, or `role = door` joints: build cabins as hollow structural shells (floor pan, firewall, A/B pillars, rear bulkhead, roof) with open head/chest clearance above every seat (`seat_cavity_clearance` hard gate), and place `door_l`/`door_r` `parent_origin` hinges at the exact front A-pillar outer corner (`x = ±cab_half_width`, `y = door_bottom`, `z = door_front_edge`) so flush doors touch their hinge pivot and swing outward without clipping cab walls or fenders (`door_hinge_flush` hard gate).
11. Follow the **Two-Handed Shouldered Firearm & 3-Socket FPS Rig Contracts**:
   - **3rd-Person Biped Firearms**: Use `std/model/motion/firearm` (`biped_rifle_idle`, `biped_rifle_walk`, `biped_rifle_aim`) or pose `torso` bladed (`~-18deg` Y) with counter-turned `head`, right shoulder pocket seating the `stock_butt`, and `left_arm` reaching across to cradle the firearm's `foregrip`/`handguard` (`two_handed_firearm_grip` hard gate). Modular `firearm_kit` receivers (`AssaultRifle`, `SubmachineGun`, `Sidearm`, `PumpShotgun`) expose `mag_well` (`fps.MagMount`) and `bolt_slot` (`fps.BoltMount`) so `RifleMag`/`SmgMag`/`SidearmMag` and `RifleBolt`/`SmgBolt`/`SidearmSlide`/`ShotgunPump` attach cleanly in 3rd-person too.
   - **1st-Person 3-Socket FPS Rig (`FpsArmsRig` + `FpsArmsBody`)**: Mount modular weapons via `arms.weapon_socket -> wpn.mount` (`WeaponMount`), `arms.mag_socket -> mag.mount` (`MagMount` driven by `mag` joint), and `arms.bolt_socket -> bolt.mount` (`BoltMount` driven by `bolt` joint). Keep `hand_l` coupled to the foregrip during `idle_ready`/`ads_aim`/`fire_recoil`/`melee_bash`, and drive smooth 5-beat `reload_mag` / `reload_sidearm` choreography where `hand_l` tracks `mag` down/up and racks `bolt` (`fps_rig_choreography` hard gate).
12. Set `crowd = true;` (and optional `crowd_fps = 30;` in `1..120`) inside a rigged model's `settings { ... }` when building hordes/crowds: Ashfox bakes a deterministic RGBA16F 3x4 affine Bone Animation Texture (`<name>.bat.bin` + `<name>.bat.json`) wired into `assets.json` and 3-engine `createCrowd()` SDKs with zero byte overhead on models omitting it.
13. Author worlds under `assets/worlds/*.ashfox` (with `terrain { edge = landlocked | ocean; }`, explicit `clouds`, `valley_mist`, `bridge`, `cave`, `poi`, `landmark`, `zone` encounters, optional `region` shaping knobs `coastal_plain`/`coast_warp`/`ruggedness` in `[0, 1]`; worlds `import` only the relative structure sources their settlement `place` statements instantiate, whose declared `size` is the footprint) to emit greedy-meshed voxel terrain chunks, `world_horizon.glb`, optional `world_canopy.glb`, `.nav.bin` walkability, and `loadWorld()` SDK handles across Three.js, Unity, and Godot.
14. Run `scripts/sync.py` without `--install` to check skill updates; pass `--install` only when the user asks.
